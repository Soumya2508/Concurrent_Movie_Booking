import { withTransaction, pool } from '../infra/pool.js';
import { withRetry } from '../infra/withRetry.js';
import { HoldStatus } from '../domain/holdStateMachine.js';
import {
  HoldNotFoundError, HoldNoLongerValidError, PaymentFailedError, ShowNotBookableError,
} from '../domain/errors.js';
import type { Booking } from '../domain/booking.js';
import type { HoldId, UserId } from '../domain/ids.js';
import type { Clock } from '../ports/Clock.js';
import type { EventBus } from '../ports/EventBus.js';
import type { PaymentGateway } from '../ports/PaymentGateway.js';
import type {
  BookingRepository, HoldRepository, IdempotencyStore, PaymentRepository,
} from '../ports/repositories.js';
import { MockPaymentGateway } from '../adapters/payment/MockPaymentGateway.js';

/**
 * The payment saga.
 *
 *   TX1   HELD -> PAYMENT_PENDING, deadline extended, attempt recorded INITIATED
 *   ----  charge the gateway. NO DB TRANSACTION IS OPEN HERE: a charge can take
 *         eight seconds and holding a connection across it would exhaust the pool.
 *   TX2a  success -> settle SUCCEEDED + PAYMENT_PENDING -> CONFIRMED + create booking,
 *         all atomic. If the hold expired meanwhile, the whole TX rolls back and we
 *         REFUND, which is what keeps invariant I4 true.
 *   TX2b  failure -> settle FAILED + PAYMENT_PENDING -> HELD so the user can retry
 *         on the remaining hold time.
 *
 * Why PAYMENT_PENDING exists at all: you cannot cancel a seat while a card charge is
 * in flight. v1's flat 120s would release a seat mid-challenge, and you would then
 * refund a customer for a seat someone else already owns.
 */
export class PayAndConfirmUseCase {
  constructor(
    private readonly holds: HoldRepository,
    private readonly bookings: BookingRepository,
    private readonly payments: PaymentRepository,
    private readonly idempotency: IdempotencyStore,
    private readonly gateway: PaymentGateway,
    private readonly clock: Clock,
    private readonly events: EventBus,
    private readonly paymentWindowSeconds: number,
  ) {}

  async execute(
    holdId: HoldId, userId: UserId, idempotencyKey: string, requestHash: string,
  ): Promise<{ booking: Booking; replayed: boolean }> {
    // ---- idempotency gate ---------------------------------------------------
    const gate = await this.idempotency.begin(idempotencyKey, requestHash);
    if (gate.kind === 'REPLAY') {
      const prior = gate.response as { bookingId: string };
      const booking = await this.bookings.findByHold(holdId);
      if (booking) return { booking, replayed: true };
      throw new HoldNoLongerValidError();
    }
    if (gate.kind === 'IN_FLIGHT') {
      throw Object.assign(new Error('A request with this key is already in flight'),
        { code: 'REQUEST_IN_FLIGHT', status: 409 });
    }
    if (gate.kind === 'HASH_MISMATCH') {
      throw Object.assign(new Error('Idempotency key reused with a different body'),
        { code: 'KEY_REUSED_WITH_DIFFERENT_BODY', status: 422 });
    }

    const providerRef = MockPaymentGateway.newRef();

    try {
      // ---- TX1 ---------------------------------------------------------------
      const pending = await withRetry(() => withTransaction(async (tx) => {
        const hold = await this.holds.findHold(holdId, tx);
        if (!hold || hold.userId !== userId) throw new HoldNotFoundError();

        // Already confirmed? Return the existing booking rather than charging twice.
        const existing = await this.bookings.findByHold(holdId, tx);
        if (existing) return { hold, booking: existing };

        // F-08 PAYMENT_START: a hold taken before the cutoff may still be paid during
        // the final minutes, but not once the show has actually begun. Enforced in the
        // same statement as the transition so the clock cannot cross in between.
        const startable = await tx.query(
          `SELECT 1 FROM shows s JOIN seat_holds h ON h.show_id = s.id
            WHERE h.id = $1 AND s.starts_at > NOW()`, [holdId]);
        if (!startable.rowCount) throw new ShowNotBookableError();

        const moved = await this.holds.transition(
          holdId, HoldStatus.HELD, HoldStatus.PAYMENT_PENDING,
          { extendToSeconds: this.paymentWindowSeconds, requireUnexpired: true }, tx);
        if (!moved) throw new HoldNoLongerValidError();

        await this.payments.recordAttempt(holdId, providerRef, moved.amount, tx);
        return { hold: moved, booking: null as Booking | null };
      }));

      if (pending.booking) {
        await this.finish(idempotencyKey, pending.booking);
        return { booking: pending.booking, replayed: true };
      }

      // ---- charge (no transaction open) --------------------------------------
      const outcome = await this.gateway.charge({
        holdId, amount: pending.hold.amount, providerRef,
      });

      if (outcome.status === 'FAILED') {
        // ---- TX2b: settle FAILED, hand the hold back so the user can retry -----
        await withTransaction(async (tx) => {
          await this.payments.settle(providerRef, 'FAILED', tx);
          await this.holds.transition(
            holdId, HoldStatus.PAYMENT_PENDING, HoldStatus.HELD,
            { requireUnexpired: false }, tx);
        });
        await this.idempotency.abandon(idempotencyKey); // transient — a retry must work
        throw new PaymentFailedError(outcome.reason);
      }

      // ---- TX2a: settle + confirm + book, atomically --------------------------
      const booking = await withRetry(() => withTransaction(async (tx) => {
        const confirmed = await this.holds.transition(
          holdId, HoldStatus.PAYMENT_PENDING, HoldStatus.CONFIRMED,
          { requireUnexpired: true }, tx);
        if (!confirmed) throw new HoldNoLongerValidError();

        await this.payments.settle(providerRef, 'SUCCEEDED', tx);
        const created = await this.bookings.create(confirmed, tx);
        await this.idempotency.complete(idempotencyKey, { bookingId: created.id }, tx);
        return created;
      }));

      await this.events.publish({
        type: 'SEATS_BOOKED', showId: pending.hold.showId,
        seatIds: [...pending.hold.seatIds],
      });
      return { booking, replayed: false };

    } catch (err) {
      // Money taken but no booking => COMPENSATE. This is what makes I4 hold.
      const attempt = await this.payments.findByRef(providerRef).catch(() => null);
      if (attempt && attempt.status === 'SUCCEEDED') {
        const booked = await this.bookings.findByHold(holdId).catch(() => null);
        if (!booked) {
          await this.gateway.refund(providerRef).catch(() => {});
          await pool.query(
            `UPDATE payment_attempts SET status='FAILED', settled_at=NOW() WHERE provider_ref=$1`,
            [providerRef]).catch(() => {});
        }
      }
      // Leave NO idempotency trace for a non-terminal failure.
      await this.idempotency.abandon(idempotencyKey).catch(() => {});
      throw err;
    }
  }

  private async finish(key: string, booking: Booking): Promise<void> {
    await withTransaction((tx) => this.idempotency.complete(key, { bookingId: booking.id }, tx));
  }
}
