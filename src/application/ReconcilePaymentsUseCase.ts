import { pool } from '../infra/pool.js';
import type { PaymentGateway } from '../ports/PaymentGateway.js';

/**
 * Crash recovery for the one window a saga cannot make atomic: the process dies
 * after the gateway charged but before TX2a recorded anything. The attempt is left
 * INITIATED with no booking, so the safe action is to refund and mark it FAILED.
 *
 * Without this, invariant I4 is only true while nothing crashes.
 */
export class ReconcilePaymentsUseCase {
  constructor(private readonly gateway: PaymentGateway, private readonly staleAfterSeconds = 120) {}

  async execute(): Promise<number> {
    const stale = await pool.query<{ provider_ref: string }>(
      `SELECT p.provider_ref
         FROM payment_attempts p
         LEFT JOIN bookings b ON b.hold_id = p.hold_id
        WHERE p.status = 'INITIATED'
          AND b.id IS NULL
          AND p.created_at < NOW() - make_interval(secs => $1)`,
      [this.staleAfterSeconds],
    );

    for (const row of stale.rows) {
      await this.gateway.refund(row.provider_ref).catch(() => {});
      await pool.query(
        `UPDATE payment_attempts SET status='FAILED', settled_at=NOW()
          WHERE provider_ref=$1 AND status='INITIATED'`, [row.provider_ref]);
    }
    return stale.rowCount ?? 0;
  }
}
