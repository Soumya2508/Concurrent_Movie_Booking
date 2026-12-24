import { pool } from '../../infra/pool.js';
import { Money } from '../../domain/money.js';
import { asHoldId } from '../../domain/ids.js';
import type { HoldId } from '../../domain/ids.js';
import type { PaymentRepository, Tx } from '../../ports/repositories.js';

export class PgPaymentRepository implements PaymentRepository {
  async recordAttempt(holdId: HoldId, providerRef: string, amount: Money, tx: Tx): Promise<void> {
    // UNIQUE(provider_ref) + DO NOTHING makes a duplicate gateway callback a no-op.
    await tx.query(
      `INSERT INTO payment_attempts (hold_id, provider_ref, status, amount_paise)
       VALUES ($1, $2, 'INITIATED', $3)
       ON CONFLICT (provider_ref) DO NOTHING`,
      [holdId, providerRef, amount.paise],
    );
  }

  async settle(providerRef: string, status: 'SUCCEEDED' | 'FAILED', tx?: Tx): Promise<void> {
    const q = tx ?? pool;
    await q.query(
      `UPDATE payment_attempts
          SET status = $2, settled_at = NOW()
        WHERE provider_ref = $1 AND status = 'INITIATED'`,
      [providerRef, status],
    );
  }

  async findByRef(providerRef: string): Promise<{ holdId: HoldId; status: string } | null> {
    const res = await pool.query<{ hold_id: string; status: string }>(
      `SELECT hold_id, status FROM payment_attempts WHERE provider_ref = $1`, [providerRef]);
    const r = res.rows[0];
    return r ? { holdId: asHoldId(r.hold_id), status: r.status } : null;
  }
}
