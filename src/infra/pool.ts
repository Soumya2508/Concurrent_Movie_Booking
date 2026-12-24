import pg from 'pg';
import { config } from './config.js';

const { Pool, types } = pg;

// BIGINT (OID 20) arrives as a string by default; our amounts fit in a JS number safely.
types.setTypeParser(20, (v) => parseInt(v, 10));

export const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  max: config.db.max,
  idleTimeoutMillis: 30_000,
  // Bounded acquisition: a caller queues for at most this long, then fails fast
  // with a 503 instead of adding to an unbounded backlog.
  connectionTimeoutMillis: config.timeouts.poolAcquireMs,

  // Timeouts are passed as libpq startup options rather than issued as a SET from a
  // pool 'connect' handler. The handler approach raced the pool's own first query on
  // the same client ("client.query() when the client is already executing a query"),
  // and a connection could briefly serve traffic before its SET landed. As startup
  // options they are in force from the connection's very first statement.
  options:
    `-c lock_timeout=${config.timeouts.lockMs}` +
    ` -c statement_timeout=${config.timeouts.statementMs}` +
    ` -c idle_in_transaction_session_timeout=${config.timeouts.idleInTxMs}`,
});



pool.on('error', (err) => console.error('[pg] idle client error:', err.message));

/** Pool wait time, so queueing can be told apart from lock contention. v1 could not. */
export const poolStats = { waits: 0, totalWaitMs: 0, maxWaitMs: 0 };

export async function withTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const t0 = Date.now();
  const client = await pool.connect();
  const waited = Date.now() - t0;
  poolStats.waits++;
  poolStats.totalWaitMs += waited;
  poolStats.maxWaitMs = Math.max(poolStats.maxWaitMs, waited);

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
    throw err;
  } finally {
    client.release();
  }
}
