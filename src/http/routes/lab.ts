import { Router } from 'express';
import { pool, poolStats } from '../../infra/pool.js';
import { container } from '../container.js';
import { asyncRoute } from '../errorMapper.js';
import { RedisShedder, isRedisDown } from '../../adapters/redis/RedisShedder.js';
import { NoopShedder } from '../../adapters/redis/NoopShedder.js';
import { allowedFrom, HoldStatus } from '../../domain/holdStateMachine.js';

/**
 * Simulation Lab endpoints.
 *
 * These exist so the frontend can DEMONSTRATE the architecture rather than assert it:
 * check the four invariants live, flip the shedder off, dial the payment failure rate.
 *
 * They are mounted only when LAB_ENABLED !== 'false'. In a real deployment you would
 * leave them off — they are observability and chaos controls, not product surface.
 */
export const labRouter = Router();

/** The four global invariants, evaluated live. Every one must return zero rows. */
const INVARIANTS: readonly { id: string; title: string; sql: string }[] = [
  {
    id: 'I1',
    title: 'No seat is claimed by more than one hold',
    sql: `SELECT show_id::text, seat_id::text, COUNT(*)::int AS claims
            FROM seat_hold_items GROUP BY show_id, seat_id HAVING COUNT(*) > 1`,
  },
  {
    id: 'I2',
    title: 'Every booking has a CONFIRMED hold',
    sql: `SELECT b.id::text AS booking_id, h.status::text
            FROM bookings b JOIN seat_holds h ON h.id = b.hold_id
           WHERE h.status <> 'CONFIRMED'`,
  },
  {
    id: 'I3',
    title: 'No seat claim belongs to a released or expired hold (no leaked inventory)',
    sql: `SELECT i.seat_id::text, h.status::text
            FROM seat_hold_items i JOIN seat_holds h ON h.id = i.hold_id
           WHERE h.status IN ('RELEASED','EXPIRED')`,
  },
  {
    id: 'I4',
    title: 'No successful payment without a booking (no money kept for nothing)',
    sql: `SELECT p.id::text AS payment_id, p.hold_id::text
            FROM payment_attempts p LEFT JOIN bookings b ON b.hold_id = p.hold_id
           WHERE p.status = 'SUCCEEDED' AND b.id IS NULL`,
  },
];

labRouter.get('/invariants', asyncRoute(async (_req, res) => {
  const results = [];
  for (const inv of INVARIANTS) {
    const r = await pool.query(inv.sql);
    results.push({
      id: inv.id,
      title: inv.title,
      violations: r.rowCount ?? 0,
      ok: (r.rowCount ?? 0) === 0,
      sample: r.rows.slice(0, 5),
    });
  }
  res.json({ allOk: results.every((r) => r.ok), results });
}));

/** Live counts for the dashboard. */
labRouter.get('/stats', asyncRoute(async (_req, res) => {
  const q = await pool.query<{
    seats: number; available: number; held: number; booked: number;
    holds_active: number; bookings: number; payments_ok: number; payments_failed: number;
  }>(`
    SELECT
      (SELECT COUNT(*)::int FROM seats) AS seats,
      (SELECT COUNT(*)::int FROM seat_holds WHERE status IN ('HELD','PAYMENT_PENDING') AND expires_at > NOW()) AS holds_active,
      (SELECT COUNT(*)::int FROM bookings) AS bookings,
      (SELECT COUNT(*)::int FROM payment_attempts WHERE status='SUCCEEDED') AS payments_ok,
      (SELECT COUNT(*)::int FROM payment_attempts WHERE status='FAILED') AS payments_failed,
      (SELECT COUNT(*)::int FROM seat_hold_items i JOIN seat_holds h ON h.id=i.hold_id
         WHERE h.status='CONFIRMED') AS booked,
      (SELECT COUNT(*)::int FROM seat_hold_items i JOIN seat_holds h ON h.id=i.hold_id
         WHERE h.status IN ('HELD','PAYMENT_PENDING') AND h.expires_at > NOW()) AS held,
      0 AS available`);

  const row = q.rows[0]!;
  res.json({
    seats: row.seats,
    held: row.held,
    booked: row.booked,
    available: row.seats - row.held - row.booked,
    activeHolds: row.holds_active,
    bookings: row.bookings,
    paymentsSucceeded: row.payments_ok,
    paymentsFailed: row.payments_failed,
    pool: {
      waits: poolStats.waits,
      avgWaitMs: poolStats.waits ? +(poolStats.totalWaitMs / poolStats.waits).toFixed(2) : 0,
      maxWaitMs: poolStats.maxWaitMs,
      size: pool.totalCount, idle: pool.idleCount, queued: pool.waitingCount,
    },
  });
}));

/** Current chaos configuration, for the control panel. */
labRouter.get('/config', (_req, res) => {
  res.json({
    shedder: container.shedder.name,
    redisDown: isRedisDown(),
    payment: container.gateway.cfg,
  });
});

/** Chaos controls. Everything here is reversible and affects no stored data. */
labRouter.post('/config', asyncRoute(async (req, res) => {
  const body = req.body ?? {};

  if (body.shedder === 'noop')  container.shedder = new NoopShedder();
  if (body.shedder === 'redis') container.shedder = new RedisShedder();

  const cfg = container.gateway.cfg;
  if (typeof body.failureRate === 'number') {
    cfg.failureRate = Math.min(1, Math.max(0, body.failureRate));
  }
  if (typeof body.minLatencyMs === 'number') cfg.minLatencyMs = Math.max(0, body.minLatencyMs);
  if (typeof body.maxLatencyMs === 'number') cfg.maxLatencyMs = Math.max(0, body.maxLatencyMs);
  if (typeof body.duplicateCallbackRate === 'number') {
    cfg.duplicateCallbackRate = Math.min(1, Math.max(0, body.duplicateCallbackRate));
  }

  res.json({ shedder: container.shedder.name, payment: cfg });
}));

/** The timeouts actually in force on a POOLED connection (Group B evidence). */
labRouter.get('/pg-settings', asyncRoute(async (_req, res) => {
  const r = await pool.query<{ name: string; setting: string }>(
    `SELECT name, setting FROM pg_settings
      WHERE name IN ('lock_timeout','statement_timeout','idle_in_transaction_session_timeout')`);
  res.json(Object.fromEntries(r.rows.map((x) => [x.name, x.setting])));
}));

/** The hold state machine, served to the UI so the diagram is generated from the real table. */
labRouter.get('/state-machine', (_req, res) => {
  res.json(Object.values(HoldStatus).map((s) => ({ state: s, allowedNext: allowedFrom(s) })));
});

/** Reset the world between simulation runs. Demo convenience, clearly destructive. */
labRouter.post('/reset', asyncRoute(async (_req, res) => {
  await pool.query(`TRUNCATE payment_attempts, idempotency_keys, bookings, seat_hold_items, seat_holds CASCADE`);
  // The shedder holds short-TTL keys that outlive a truncate. Clearing Postgres
  // alone would leave stale keys rejecting seats that are in fact free — a false
  // rejection, not a correctness bug, but it makes a reset mean what it says.
  const flushed = await RedisShedder.flushAll();
  poolStats.waits = 0; poolStats.totalWaitMs = 0; poolStats.maxWaitMs = 0;
  res.json({ ok: true, shedKeysFlushed: flushed });
}));

/** Force the hygiene sweeper + payment reconciliation to run now. */
labRouter.post('/sweep', asyncRoute(async (_req, res) => {
  const swept = await container.holds.sweepExpired(new Date());
  const reconciled = await container.reconcile.execute();
  res.json({ sweptHolds: swept, reconciledPayments: reconciled });
}));
