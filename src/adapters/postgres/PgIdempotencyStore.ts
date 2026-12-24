import { pool } from '../../infra/pool.js';
import type { IdempotencyStore, Tx } from '../../ports/repositories.js';

/**
 * Three rules, all of which v1 violated:
 *
 *  1. Only TERMINAL SUCCESS is recorded. A transient failure deletes the row, so a
 *     correct client retry re-executes. v1 wrote 'FAILED' on any error — including a
 *     Redis timeout — which permanently burned the request id and told every
 *     subsequent retry REQUEST_ALREADY_PROCESSED while the seat was still held.
 *  2. request_hash is checked, so reusing a key with a different body is rejected
 *     rather than silently replaying the wrong response.
 *  3. complete() takes the caller's transaction, so the idempotency write commits
 *     atomically WITH the booking. v1 used a separate pool.query that could succeed
 *     or fail independently of the thing it was recording.
 */
export class PgIdempotencyStore implements IdempotencyStore {
  async begin(key: string, requestHash: string) {
    const inserted = await pool.query(
      `INSERT INTO idempotency_keys (key, request_hash, status)
       VALUES ($1, $2, 'IN_PROGRESS')
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, requestHash],
    );
    if (inserted.rowCount) return { kind: 'ACQUIRED' as const };

    const existing = await pool.query<{ status: string; request_hash: string; response: unknown }>(
      `SELECT status, request_hash, response FROM idempotency_keys WHERE key = $1`, [key]);
    const row = existing.rows[0];
    if (!row) return { kind: 'ACQUIRED' as const };          // raced with an abandon()

    if (row.request_hash !== requestHash) return { kind: 'HASH_MISMATCH' as const };
    if (row.status === 'COMPLETED') return { kind: 'REPLAY' as const, response: row.response };
    return { kind: 'IN_FLIGHT' as const };
  }

  async complete(key: string, response: unknown, tx: Tx): Promise<void> {
    await tx.query(
      `UPDATE idempotency_keys
          SET status = 'COMPLETED', response = $2::jsonb
        WHERE key = $1`,
      [key, JSON.stringify(response)],
    );
  }

  /** Leave no trace. THIS is the v1 fix. */
  async abandon(key: string): Promise<void> {
    await pool.query(
      `DELETE FROM idempotency_keys WHERE key = $1 AND status = 'IN_PROGRESS'`, [key]);
  }
}
