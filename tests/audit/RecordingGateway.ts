import { randomUUID } from 'node:crypto';
import { pool } from '../../src/infra/pool.js';
import type { PaymentGateway, PaymentOutcome, PaymentRequest } from '../../src/ports/PaymentGateway.js';

/**
 * TEST-ONLY. A fake gateway with a DURABLE ledger.
 *
 * The production MockPaymentGateway keeps nothing, so a backend restart erases all
 * evidence of money movement — which makes crash-recovery testing meaningless. This
 * one writes every charge and refund to Postgres, so we can ask the only question
 * that matters after a crash: how much was the customer ACTUALLY charged?
 */
export class RecordingGateway implements PaymentGateway {
  readonly name = 'recording';
  constructor(public failNext = false) {}
  static newRef(): string { return `pay_${randomUUID()}`; }

  async charge(req: PaymentRequest): Promise<PaymentOutcome> {
    if (this.failNext) {
      await pool.query(`INSERT INTO gateway_ledger (provider_ref,kind,amount_paise) VALUES ($1,'DECLINE',$2)`,
        [req.providerRef, req.amount.paise]);
      return { status: 'FAILED', providerRef: req.providerRef, reason: 'card_declined' };
    }
    // A real gateway dedupes on ITS OWN idempotency key. Does ours give it a stable one?
    await pool.query(`INSERT INTO gateway_ledger (provider_ref,kind,amount_paise) VALUES ($1,'CHARGE',$2)`,
      [req.providerRef, req.amount.paise]);
    return { status: 'SUCCEEDED', providerRef: req.providerRef };
  }

  async refund(providerRef: string): Promise<void> {
    await pool.query(`INSERT INTO gateway_ledger (provider_ref,kind,amount_paise)
      SELECT $1,'REFUND',COALESCE((SELECT amount_paise FROM gateway_ledger
        WHERE provider_ref=$1 AND kind='CHARGE' LIMIT 1),0)`, [providerRef]);
  }

  static async net(): Promise<{ charges: number; refunds: number; netPaise: number }> {
    const r = await pool.query<{ kind: string; n: string; total: string }>(
      `SELECT kind, COUNT(*)::text n, COALESCE(SUM(amount_paise),0)::text total
         FROM gateway_ledger GROUP BY kind`);
    const by = (k: string) => r.rows.find(x => x.kind === k);
    const charges = Number(by('CHARGE')?.n ?? 0);
    const refunds = Number(by('REFUND')?.n ?? 0);
    const net = Number(by('CHARGE')?.total ?? 0) - Number(by('REFUND')?.total ?? 0);
    return { charges, refunds, netPaise: net };
  }
  static async reset(): Promise<void> { await pool.query(`TRUNCATE gateway_ledger`); }
}
