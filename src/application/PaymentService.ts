import { withTransaction, pool } from '../infra/pool.js';
import { Money } from '../domain/money.js';
import { withRetry } from '../infra/withRetry.js';
import { HoldStatus } from '../domain/holdStateMachine.js';
import {
  HoldNotFoundError, HoldNoLongerValidError, PaymentFailedError, ShowNotBookableError,
} from '../domain/errors.js';
import { assertShowBookable } from '../domain/reservationPolicy.js';
import type { Booking } from '../domain/booking.js';
import type { HoldId, UserId } from '../domain/ids.js';
import type { Clock } from '../ports/Clock.js';
import type { EventBus } from '../ports/EventBus.js';
import { isDefinitivelyDead } from '../ports/PaymentGateway.js';
import type { PaymentGateway } from '../ports/PaymentGateway.js';
import type { BookingRepository, HoldRepository, ShowRepository } from '../ports/repositories.js';
import { PersistentGateway } from '../adapters/payment/PersistentGateway.js';
import type { PaymentAttempt, PgPaymentRepository } from '../adapters/postgres/PgPaymentRepository.js';

export type Resolution =
  | { kind: 'CONFIRMED'; booking: Booking }
  | { kind: 'ALREADY_CONFIRMED'; booking: Booking }
  | { kind: 'DECLINED'; reason: string }
  | { kind: 'COMPENSATED'; reason: string }
  | { kind: 'REFUND_PENDING'; reason: string }
  | { kind: 'UNRESOLVED'; reason: string };

export class PaymentInFlightError extends Error {
  readonly code = 'PAYMENT_IN_PROGRESS'; readonly status = 409;
  constructor() { super('A payment for this reservation is still being processed'); }
}
export class GatewayUnreachableError extends Error {
  readonly code = 'GATEWAY_UNAVAILABLE'; readonly status = 503;
  constructor() { super('The payment provider is unreachable. The payment state is preserved.'); }
}

/**
 * LOCK ORDERING (reviewed across every path that writes payment or reservation state):
 *
 *   payment_attempts  →  seat_holds  →  seat_hold_items  →  bookings
 *
 * Payment paths always take the attempt row first. Non-payment paths (hold creation,
 * lazy expiry, the sweeper, release) never touch payment_attempts at all, and among
 * themselves always take seat_holds before seat_hold_items. There is therefore no
 * cycle between the two families.
 *
 * EVERY conditional update below has its row count checked, and no dependent mutation
 * runs when its prerequisite transition did not succeed.
 */
export class PaymentService {
  constructor(
    private readonly holds: HoldRepository,
    private readonly bookings: BookingRepository,
    private readonly attempts: PgPaymentRepository,
    private readonly shows: ShowRepository,
    private readonly gateway: PaymentGateway,
    private readonly clock: Clock,
    private readonly events: EventBus,
    private readonly paymentWindowSeconds: number,
  ) {}

  // ───────────────────────────── entry point ─────────────────────────────
  /** Client-driven. May START a new attempt; the reconciler never can. */
  async pay(holdId: HoldId, userId: UserId): Promise<Resolution> {
    const existingBooking = await this.bookings.findByHold(holdId);
    if (existingBooking) return { kind: 'ALREADY_CONFIRMED', booking: existingBooking };

    const hold = await this.holds.findHold(holdId);
    if (!hold || hold.userId !== userId) throw new HoldNotFoundError();

    const unresolved = await this.attempts.findUnresolved(holdId);
    if (unresolved) return this.resolveExistingAttempt(unresolved.id);

    return this.startAttempt(holdId, userId);
  }

  // ───────────────────────────── TX-B: start ─────────────────────────────
  private async startAttempt(holdId: HoldId, userId: UserId): Promise<Resolution> {
    const prepared = await withRetry(() => withTransaction(async (tx) => {
      // Eligibility is evaluated with clock_timestamp() AFTER the hold row is locked,
      // so a transaction that waited on a lock cannot admit a payment for a show that
      // started, or a reservation that lapsed, during the wait.
      const locked = await tx.query<{ id: string; starts_at: Date; expires_at: Date }>(
        `SELECT h.id, s.starts_at, h.expires_at
           FROM seat_holds h JOIN shows s ON s.id = h.show_id
          WHERE h.id = $1 FOR UPDATE OF h`, [holdId]);
      if (!locked.rowCount) throw new HoldNotFoundError();

      const open = await tx.query(
        `SELECT 1 FROM shows s JOIN seat_holds h ON h.show_id = s.id
          WHERE h.id = $1 AND s.starts_at > clock_timestamp()`, [holdId]);
      if (!open.rowCount) throw new ShowNotBookableError();

      const moved = await this.holds.transition(
        holdId, HoldStatus.HELD, HoldStatus.PAYMENT_PENDING,
        { extendToSeconds: this.paymentWindowSeconds, requireUnexpired: true }, tx);
      if (!moved) throw new HoldNoLongerValidError();   // prerequisite failed: stop here

      const attemptNo = await this.attempts.nextAttemptNo(holdId, tx);
      const ref = PersistentGateway.refFor(holdId, attemptNo);
      const attempt = await this.attempts.create(holdId, ref, attemptNo, moved.amount.paise, tx);
      return { attempt, hold: moved };
    }));

    return this.chargeAndResolve(prepared.attempt);
  }

  // ─────────────────────── charge, then resolve ───────────────────────
  private async chargeAndResolve(attempt: PaymentAttempt): Promise<Resolution> {
    // The external call sits outside every transaction and outside withRetry: withRetry
    // re-executes its callback, so a deadlock retry would replay the charge.
    try {
      await this.gateway.charge(attempt.providerRef, Money.fromPaise(attempt.amountPaise));
    } catch {
      // Lost response or outage. The effect may or may not have landed; the attempt
      // stays INITIATED and is resolved from the gateway's own record below.
    }
    return this.resolveExistingAttempt(attempt.id);
  }

  // ─────────────── the shared resolver: client AND reconciler ───────────────
  /** Never starts a new attempt. Resolves an existing one against the gateway's record. */
  async resolveExistingAttempt(attemptId: string): Promise<Resolution> {
    const attempt = await this.attempts.findById(attemptId);
    if (!attempt) return { kind: 'UNRESOLVED', reason: 'attempt not found' };

    // Outstanding compensation always takes priority and can never be bypassed.
    if (attempt.refundRequiredAt && !attempt.refundedAt) {
      return this.executeRefund(attempt);
    }
    if (attempt.status === 'FAILED') {
      return { kind: 'DECLINED', reason: 'payment was declined' };
    }
    if (attempt.status === 'SUCCEEDED') {
      const b = await this.bookings.findByHold(attempt.holdId);
      return b ? { kind: 'ALREADY_CONFIRMED', booking: b }
               : { kind: 'COMPENSATED', reason: 'payment settled' };
    }

    let status;
    try { status = await this.gateway.status(attempt.providerRef); }
    catch { throw new GatewayUnreachableError(); }

    switch (status.state) {
      case 'CHARGED':
        return this.resolveCaptured(attempt, status.capturedPaise);

      case 'DECLINED':
      case 'VOIDED':
        return this.declineAttempt(attempt, status.state === 'VOIDED' ? 'voided' : 'declined');

      case 'PROCESSING':
      case 'UNAVAILABLE':
        throw new PaymentInFlightError();

      case 'NOT_FOUND': {
        // NOT_FOUND is NOT failure — the original worker may still charge this ref.
        const eligible = await this.reservationEligible(attempt.holdId);
        if (eligible) {
          // Resume the SAME ref. A later duplicate from the original worker is
          // deduplicated by the gateway, so the customer is charged at most once.
          try { await this.gateway.charge(attempt.providerRef, Money.fromPaise(attempt.amountPaise)); }
          catch { throw new PaymentInFlightError(); }
          const after = await this.gateway.status(attempt.providerRef);
          if (after.state === 'CHARGED') return this.resolveCaptured(attempt, after.capturedPaise);
          if (isDefinitivelyDead(after.state)) return this.declineAttempt(attempt, 'declined');
          throw new PaymentInFlightError();
        }
        // Not eligible: close the ref so it can NEVER charge, then and only then fail it.
        const voided = await this.gateway.void(attempt.providerRef);
        if (voided.state === 'VOIDED') return this.declineAttempt(attempt, 'voided');
        if (voided.state === 'CHARGED') return this.resolveCaptured(attempt, voided.capturedPaise);
        throw new PaymentInFlightError();
      }
      default:
        throw new PaymentInFlightError();
    }
  }

  private async reservationEligible(holdId: HoldId): Promise<boolean> {
    const r = await pool.query(
      `SELECT 1 FROM seat_holds h JOIN shows s ON s.id = h.show_id
        WHERE h.id = $1 AND h.status = 'PAYMENT_PENDING'
          AND h.expires_at > clock_timestamp()`, [holdId]);
    return (r.rowCount ?? 0) > 0;
  }

  // ───────── TX-C: the single locked decision — confirm XOR compensate ─────────
  private async resolveCaptured(
    attempt: PaymentAttempt, capturedPaise: number | null,
  ): Promise<Resolution> {
    const decision = await withRetry(() => withTransaction(async (tx) => {
      const locked = await this.attempts.lock(attempt.id, tx);
      if (!locked) return { kind: 'UNRESOLVED' as const, reason: 'attempt vanished' };

      // Compensation already chosen: confirmation is permanently foreclosed.
      if (locked.refundRequiredAt) return { kind: 'REFUND_PENDING' as const, reason: locked.refundReason ?? 'compensating' };

      // Someone already confirmed. Zero rows from the update below would otherwise be
      // misread as "refund", which would refund a live booking.
      const already = await this.bookings.findByHold(attempt.holdId, tx);
      if (already) return { kind: 'ALREADY_CONFIRMED' as const, booking: already };

      const hold = await this.holds.findHold(attempt.holdId, tx);
      if (!hold) return { kind: 'UNRESOLVED' as const, reason: 'hold vanished' };

      // The captured amount comes from the GATEWAY, not from our own row.
      if (capturedPaise === null || capturedPaise !== hold.amount.paise) {
        const ok = await this.attempts.markRefundRequired(
          attempt.id, capturedPaise, `amount mismatch: captured ${capturedPaise}, expected ${hold.amount.paise}`, tx);
        return ok ? { kind: 'DECIDE_REFUND' as const, reason: 'amount mismatch' }
                  : { kind: 'REFUND_PENDING' as const, reason: 'amount mismatch' };
      }

      const confirmed = await this.holds.transition(
        attempt.holdId, HoldStatus.PAYMENT_PENDING, HoldStatus.CONFIRMED,
        { requireUnexpired: true }, tx);

      if (confirmed) {
        // Prerequisite succeeded, so the dependent mutations may run.
        const settled = await this.attempts.markSucceeded(attempt.id, capturedPaise, tx);
        if (!settled) return { kind: 'UNRESOLVED' as const, reason: 'attempt no longer initiated' };
        const booking = await this.bookings.create(confirmed, tx);
        return { kind: 'CONFIRMED' as const, booking, hold: confirmed };
      }

      // Could not confirm and no booking exists → compensation, recorded DURABLY here,
      // before any external refund call.
      const ok = await this.attempts.markRefundRequired(
        attempt.id, capturedPaise, 'reservation no longer confirmable', tx);
      return ok ? { kind: 'DECIDE_REFUND' as const, reason: 'reservation no longer confirmable' }
                : { kind: 'REFUND_PENDING' as const, reason: 'reservation no longer confirmable' };
    }));

    if (decision.kind === 'CONFIRMED') {
      await this.events.publish({
        type: 'SEATS_BOOKED', showId: decision.hold.showId,
        seatIds: [...decision.hold.seatIds],
      });
      return { kind: 'CONFIRMED', booking: decision.booking };
    }
    if (decision.kind === 'DECIDE_REFUND' || decision.kind === 'REFUND_PENDING') {
      const fresh = await this.attempts.findById(attempt.id);
      return fresh ? this.executeRefund(fresh) : { kind: 'UNRESOLVED', reason: decision.reason };
    }
    return decision as Resolution;
  }

  // ───────── post-decision: external refund, then record completion ─────────
  private async executeRefund(attempt: PaymentAttempt): Promise<Resolution> {
    if (attempt.refundedAt) return { kind: 'COMPENSATED', reason: attempt.refundReason ?? 'refunded' };
    try {
      const after = await this.gateway.refund(attempt.providerRef);
      // Completion is recorded ONLY on verified external success.
      if (after.state === 'REFUNDED') {
        await this.attempts.markRefunded(attempt.id);
        return { kind: 'COMPENSATED', reason: attempt.refundReason ?? 'refunded' };
      }
      if (after.state === 'VOIDED' || after.state === 'DECLINED') {
        await this.attempts.markRefunded(attempt.id);   // nothing was captured
        return { kind: 'COMPENSATED', reason: 'no capture to refund' };
      }
      return { kind: 'REFUND_PENDING', reason: attempt.refundReason ?? 'refund not yet confirmed' };
    } catch {
      // F-15. A throw here does NOT mean the refund failed: the refund takes effect
      // before the response is returned, so a lost response leaves the money already
      // back with nothing recorded locally. Assuming failure left refunded_at null
      // forever — P2 never drained and I8 eventually reported a permanent
      // inconsistency over money that had in fact been returned.
      //
      // This is the same mistake as treating gateway NOT_FOUND as a definitive
      // failure on the charge side: ASK the gateway, never infer from the exception.
      try {
        const actual = await this.gateway.status(attempt.providerRef);
        if (actual.state === 'REFUNDED' || actual.state === 'VOIDED' || actual.state === 'DECLINED') {
          await this.attempts.markRefunded(attempt.id);
          return { kind: 'COMPENSATED', reason: attempt.refundReason ?? 'refunded' };
        }
      } catch {
        // Gateway genuinely unreachable. Leave it pending for the reconciler.
      }
      return { kind: 'REFUND_PENDING', reason: 'refund outcome unknown; will re-check' };
    }
  }

  // ───────────────────────────── TX-D: decline ─────────────────────────────
  private async declineAttempt(attempt: PaymentAttempt, reason: string): Promise<Resolution> {
    await withRetry(() => withTransaction(async (tx) => {
      // Attempt FIRST. A stale operation from a superseded attempt matches zero rows
      // here and must not go on to touch the reservation.
      const failed = await this.attempts.markFailed(attempt.id, tx);
      if (!failed) return;

      // F-12: restore the immutable customer deadline rather than leaving the payment
      // extension in place, so repeated declines cannot accumulate protection.
      await tx.query(
        `UPDATE seat_holds
            SET status='HELD', expires_at = reservation_expires_at
          WHERE id=$1 AND status='PAYMENT_PENDING'`, [attempt.holdId]);
    }));
    return { kind: 'DECLINED', reason };
  }
}
