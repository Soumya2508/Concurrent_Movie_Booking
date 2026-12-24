import type { PoolClient } from 'pg';
import { pool } from '../../infra/pool.js';
import { asHoldId } from '../../domain/ids.js';
import type { HoldId } from '../../domain/ids.js';

export type AttemptStatus = 'INITIATED' | 'SUCCEEDED' | 'FAILED';

export interface PaymentAttempt {
  id: string;
  holdId: HoldId;
  providerRef: string;
  attemptNo: number;
  status: AttemptStatus;
  amountPaise: number;
  capturedPaise: number | null;
  refundRequiredAt: Date | null;
  refundReason: string | null;
  refundedAt: Date | null;
  createdAt: Date;
}

interface Row {
  id: string; hold_id: string; provider_ref: string; attempt_no: number;
  status: AttemptStatus; amount_paise: number; captured_paise: number | null;
  refund_required_at: Date | null; refund_reason: string | null;
  refunded_at: Date | null; created_at: Date;
}

const map = (r: Row): PaymentAttempt => ({
  id: r.id, holdId: asHoldId(r.hold_id), providerRef: r.provider_ref,
  attemptNo: r.attempt_no, status: r.status, amountPaise: r.amount_paise,
  capturedPaise: r.captured_paise, refundRequiredAt: r.refund_required_at,
  refundReason: r.refund_reason, refundedAt: r.refunded_at, createdAt: r.created_at,
});

export class PgPaymentRepository {
  async findById(id: string, tx?: PoolClient): Promise<PaymentAttempt | null> {
    const q = tx ?? pool;
    const r = await q.query<Row>(`SELECT * FROM payment_attempts WHERE id = $1`, [id]);
    return r.rows[0] ? map(r.rows[0]) : null;
  }

  /** The single unresolved attempt for a hold, if any. uniq_unresolved_attempt caps it at one. */
  async findUnresolved(holdId: HoldId, tx?: PoolClient): Promise<PaymentAttempt | null> {
    const q = tx ?? pool;
    const r = await q.query<Row>(
      `SELECT * FROM payment_attempts WHERE hold_id = $1 AND status = 'INITIATED'`, [holdId]);
    return r.rows[0] ? map(r.rows[0]) : null;
  }

  async listForHold(holdId: HoldId): Promise<readonly PaymentAttempt[]> {
    const r = await pool.query<Row>(
      `SELECT * FROM payment_attempts WHERE hold_id = $1 ORDER BY attempt_no`, [holdId]);
    return r.rows.map(map);
  }

  /** Locks the exact attempt. Every consequential decision takes this first. */
  async lock(id: string, tx: PoolClient): Promise<PaymentAttempt | null> {
    const r = await tx.query<Row>(`SELECT * FROM payment_attempts WHERE id = $1 FOR UPDATE`, [id]);
    return r.rows[0] ? map(r.rows[0]) : null;
  }

  /** Next attempt number for a hold. Only ever called when no unresolved attempt exists. */
  async nextAttemptNo(holdId: HoldId, tx: PoolClient): Promise<number> {
    const r = await tx.query<{ n: number }>(
      `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM payment_attempts WHERE hold_id = $1`,
      [holdId]);
    return r.rows[0]!.n;
  }

  async create(
    holdId: HoldId, providerRef: string, attemptNo: number, amountPaise: number, tx: PoolClient,
  ): Promise<PaymentAttempt> {
    const r = await tx.query<Row>(
      `INSERT INTO payment_attempts (hold_id, provider_ref, attempt_no, status, amount_paise)
       VALUES ($1, $2, $3, 'INITIATED', $4) RETURNING *`,
      [holdId, providerRef, attemptNo, amountPaise]);
    return map(r.rows[0]!);
  }

  /** @returns true only if THIS attempt was still INITIATED. Callers must check it. */
  async markSucceeded(id: string, capturedPaise: number, tx: PoolClient): Promise<boolean> {
    const r = await tx.query(
      `UPDATE payment_attempts
          SET status='SUCCEEDED', captured_paise=$2, settled_at=clock_timestamp()
        WHERE id=$1 AND status='INITIATED'`, [id, capturedPaise]);
    return (r.rowCount ?? 0) === 1;
  }

  async markFailed(id: string, tx: PoolClient): Promise<boolean> {
    const r = await tx.query(
      `UPDATE payment_attempts SET status='FAILED', settled_at=clock_timestamp()
        WHERE id=$1 AND status='INITIATED'`, [id]);
    return (r.rowCount ?? 0) === 1;
  }

  /** The durable compensation decision. Permanently forecloses confirming this attempt. */
  async markRefundRequired(
    id: string, capturedPaise: number | null, reason: string, tx: PoolClient,
  ): Promise<boolean> {
    const r = await tx.query(
      `UPDATE payment_attempts
          SET status='SUCCEEDED', captured_paise=COALESCE($2, captured_paise),
              settled_at=COALESCE(settled_at, clock_timestamp()),
              refund_required_at=clock_timestamp(), refund_reason=$3
        WHERE id=$1 AND refund_required_at IS NULL`, [id, capturedPaise, reason]);
    return (r.rowCount ?? 0) === 1;
  }

  /** Recorded ONLY after the gateway has verifiably refunded. */
  async markRefunded(id: string): Promise<boolean> {
    const r = await pool.query(
      `UPDATE payment_attempts SET refunded_at=clock_timestamp()
        WHERE id=$1 AND refund_required_at IS NOT NULL AND refunded_at IS NULL`, [id]);
    return (r.rowCount ?? 0) === 1;
  }

  /** Reconciler queue: unresolved charges, then outstanding compensations. */
  async findWork(staleAfterSeconds: number): Promise<readonly PaymentAttempt[]> {
    const r = await pool.query<Row>(
      `SELECT * FROM payment_attempts
        WHERE (status = 'INITIATED'
               AND created_at < clock_timestamp() - make_interval(secs => $1))
           OR (refund_required_at IS NOT NULL AND refunded_at IS NULL)
        ORDER BY created_at
        LIMIT 100`, [staleAfterSeconds]);
    return r.rows.map(map);
  }
}
