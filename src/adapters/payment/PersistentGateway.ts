import { pool } from '../../infra/pool.js';
import { Money } from '../../domain/money.js';
import type { GatewayState, GatewayStatus, PaymentGateway } from '../../ports/PaymentGateway.js';

export interface GatewayFaults {
  /** Probability a charge is planned to decline. */
  declineRate: number;
  minLatencyMs: number;
  maxLatencyMs: number;
  /** Probability the call throws AFTER the charge was durably accepted (lost response). */
  lostResponseRate: number;
  /** Probability a REFUND takes effect and then throws (D-10). The money is back but
   *  the caller never learns it, so recovery must re-check the gateway, not re-refund. */
  refundLostResponseRate: number;
  /** When true every call reports UNAVAILABLE without touching the ledger. */
  unavailable: boolean;
}

interface LedgerRow {
  provider_ref: string; state: GatewayState; amount_paise: number;
  captured_paise: number | null; planned_outcome: 'CHARGED' | 'DECLINED' | null;
  settle_at: Date | null;
}

export class GatewayUnavailableError extends Error {
  readonly code = 'GATEWAY_UNAVAILABLE';
  constructor() { super('Payment gateway is unreachable'); }
}
export class LostResponseError extends Error {
  readonly code = 'GATEWAY_LOST_RESPONSE';
  constructor() { super('Gateway accepted the request but the response was lost'); }
}

/**
 * A SIMULATED gateway that behaves like an independent external system.
 *
 * Every write goes through `pool` on its own connection, never a caller's transaction,
 * so a booking rollback cannot erase a charge.
 *
 * RECOVERABILITY. Accepting a charge durably records `planned_outcome` and `settle_at`
 * in the same statement that creates the row. Settlement is then a pure function of the
 * row and the clock — `settleDue()` completes any operation whose time has come, so an
 * interrupted charge resolves even if the process that started it was killed. Nothing
 * about the outcome lives in worker memory.
 */
export class PersistentGateway implements PaymentGateway {
  readonly name = 'persistent-simulated';

  constructor(public faults: GatewayFaults = {
    declineRate: 0, minLatencyMs: 20, maxLatencyMs: 80, lostResponseRate: 0,
    refundLostResponseRate: 0, unavailable: false,
  }) {}

  static refFor(holdId: string, attemptNo: number): string {
    return `pay_${holdId}_${attemptNo}`;
  }

  private row(r: LedgerRow | undefined): GatewayStatus {
    if (!r) return { state: 'NOT_FOUND', capturedPaise: null };
    return { state: r.state, capturedPaise: r.captured_paise };
  }

  /**
   * Completes every PROCESSING operation whose settle_at has passed. Idempotent, safe to
   * call from anywhere, and the reason a hard kill mid-charge is recoverable.
   */
  async settleDue(): Promise<number> {
    const r = await pool.query(
      `UPDATE gateway_ledger
          SET state          = planned_outcome,
              captured_paise = CASE WHEN planned_outcome = 'CHARGED' THEN amount_paise END,
              settled_at     = clock_timestamp()
        WHERE state = 'PROCESSING'
          AND settle_at <= clock_timestamp()
          AND planned_outcome IS NOT NULL`);
    return r.rowCount ?? 0;
  }

  async charge(providerRef: string, amount: Money): Promise<GatewayStatus> {
    if (this.faults.unavailable) throw new GatewayUnavailableError();

    const span = Math.max(0, this.faults.maxLatencyMs - this.faults.minLatencyMs);
    const latency = Math.round(this.faults.minLatencyMs + Math.random() * span);
    const planned = Math.random() < this.faults.declineRate ? 'DECLINED' : 'CHARGED';

    // CAS: whoever inserts owns the operation. The planned outcome and its due time are
    // committed HERE, before any waiting, which is what makes the operation recoverable.
    const ins = await pool.query<LedgerRow>(
      `INSERT INTO gateway_ledger (provider_ref, state, amount_paise, planned_outcome, settle_at)
       VALUES ($1, 'PROCESSING', $2, $3, clock_timestamp() + make_interval(secs => $4))
       ON CONFLICT (provider_ref) DO NOTHING
       RETURNING *`,
      [providerRef, amount.paise, planned, latency / 1000],
    );

    if (!ins.rowCount) {
      // Someone else owns it. Settle it if due, then report the current state.
      await this.settleDue();
      return this.status(providerRef);
    }

    await new Promise((r) => setTimeout(r, latency));
    await this.settleDue();

    // The response can be lost AFTER the effect is durable — the window that makes
    // "unknown outcome" different from "failure".
    if (Math.random() < this.faults.lostResponseRate) throw new LostResponseError();
    return this.status(providerRef);
  }

  /**
   * Closes a reference so it can never charge. Succeeds only on a ref the gateway has
   * never seen; the same ON CONFLICT DO NOTHING insert as charge(), so exactly one of
   * the two can win a never-touched ref.
   */
  async void(providerRef: string): Promise<GatewayStatus> {
    if (this.faults.unavailable) throw new GatewayUnavailableError();
    const ins = await pool.query<LedgerRow>(
      `INSERT INTO gateway_ledger (provider_ref, state, amount_paise)
       VALUES ($1, 'VOIDED', 0)
       ON CONFLICT (provider_ref) DO NOTHING
       RETURNING *`, [providerRef]);
    if (ins.rowCount) return { state: 'VOIDED', capturedPaise: null };
    await this.settleDue();
    return this.status(providerRef);
  }

  async status(providerRef: string): Promise<GatewayStatus> {
    if (this.faults.unavailable) throw new GatewayUnavailableError();
    await this.settleDue();
    const r = await pool.query<LedgerRow>(
      `SELECT * FROM gateway_ledger WHERE provider_ref = $1`, [providerRef]);
    return this.row(r.rows[0]);
  }

  async refund(providerRef: string): Promise<GatewayStatus> {
    if (this.faults.unavailable) throw new GatewayUnavailableError();
    await this.settleDue();
    await pool.query(
      `UPDATE gateway_ledger SET state='REFUNDED', refunded_at = clock_timestamp()
        WHERE provider_ref = $1 AND state = 'CHARGED'`, [providerRef]);
    // The refund is durable BEFORE this point, so a lost response here leaves the money
    // already returned. A caller that treats the throw as "refund failed" and retries
    // must not refund twice — the UPDATE's `state='CHARGED'` guard is what prevents it.
    if (Math.random() < this.faults.refundLostResponseRate) throw new LostResponseError();
    return this.status(providerRef);
  }

  /** Independent audit of money movement, used by the tests. */
  static async ledger(): Promise<{ charges: number; refunds: number; netPaise: number; voided: number }> {
    const r = await pool.query<{ state: string; n: string; captured: string }>(
      `SELECT state, COUNT(*)::text n, COALESCE(SUM(captured_paise),0)::text captured
         FROM gateway_ledger GROUP BY state`);
    const n = (s: string) => Number(r.rows.find((x) => x.state === s)?.n ?? 0);
    const cap = (s: string) => Number(r.rows.find((x) => x.state === s)?.captured ?? 0);
    return {
      charges: n('CHARGED') + n('REFUNDED'),
      refunds: n('REFUNDED'),
      voided: n('VOIDED'),
      netPaise: cap('CHARGED'),
    };
  }
}
