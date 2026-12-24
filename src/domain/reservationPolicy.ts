import { ValidationError } from './errors.js';
import type { SeatId } from './ids.js';
import type { Show } from './show.js';

/**
 * Business rules for making a reservation, in ONE place.
 *
 * These are invariants of the business, not of the HTTP transport, so they live in the
 * domain and are enforced by the use case. Putting them in the route would mean the
 * Simulation Lab, a test, a future CLI or a background job could each bypass them —
 * which is exactly how F-07 happened: the route derived `quantity` from the client,
 * the use case validated that derived number, and the allocation strategy then ignored
 * it and claimed every id in the array.
 */
export const MAX_SEATS_PER_RESERVATION = 10;
export const MIN_HOLD_SECONDS = 1;
export const MAX_HOLD_SECONDS = 1_800;

/** No new hold may start within this window of the show beginning. */
export const BOOKING_CUTOFF_MINUTES = 15;

/** Which part of the lifecycle is asking. Each has a different time rule. */
export type BookingPhase = 'HOLD' | 'PAYMENT_START' | 'PAYMENT_COMPLETE';

/** How many seats the caller is asking for, however they asked. */
export function assertRequestedSeatCount(count: number): void {
  if (!Number.isInteger(count)) {
    throw new ValidationError('Seat count must be a whole number');
  }
  if (count < 1 || count > MAX_SEATS_PER_RESERVATION) {
    throw new ValidationError(
      `A reservation must cover between 1 and ${MAX_SEATS_PER_RESERVATION} seats, got ${count}`);
  }
}

/**
 * Duplicates are REJECTED, not silently de-duplicated: `[A1, A1]` means the caller's
 * intent is unclear — two tickets for one seat is impossible — and quietly collapsing
 * it to one seat would charge for one while the client believes it bought two.
 */
export function assertNoDuplicateSeats(seatIds: readonly SeatId[]): void {
  const seen = new Set<string>();
  for (const id of seatIds) {
    if (seen.has(id)) throw new ValidationError(`Seat ${id} appears more than once in the request`);
    seen.add(id);
  }
}

/**
 * Defence in depth, applied AFTER allocation. The strategy decides which seats; this
 * asserts the strategy obeyed the cap whatever route the caller took. This is the
 * check that would have caught F-07 on its own.
 */
export function assertAllocationWithinCap(
  chosen: readonly SeatId[], requested: number,
): void {
  if (chosen.length > MAX_SEATS_PER_RESERVATION) {
    throw new ValidationError(
      `Allocation produced ${chosen.length} seats, above the limit of ${MAX_SEATS_PER_RESERVATION}`);
  }
  if (chosen.length !== requested) {
    throw new ValidationError(
      `Allocation produced ${chosen.length} seats but ${requested} were requested`);
  }
}

/**
 * Customers never choose their own hold duration — an unbounded TTL is a free
 * denial-of-inventory (F-09). An override is honoured only where the caller is the
 * Simulation Lab or a test, and even then it is clamped.
 */
export function resolveHoldTtlSeconds(
  requested: unknown, serverDefault: number, overrideAllowed: boolean,
): number {
  if (!overrideAllowed || requested === undefined || requested === null) return serverDefault;

  const n = typeof requested === 'number' ? requested : Number(requested);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new ValidationError('ttlSeconds must be a whole number of seconds');
  }
  if (n < MIN_HOLD_SECONDS || n > MAX_HOLD_SECONDS) {
    throw new ValidationError(
      `ttlSeconds must be between ${MIN_HOLD_SECONDS} and ${MAX_HOLD_SECONDS}`);
  }
  return n;
}

/**
 * Booking cutoff (F-08). Three different rules, because the money has moved by the
 * time the third one is asked:
 *
 *   HOLD             — refuse within BOOKING_CUTOFF_MINUTES of the start.
 *   PAYMENT_START    — refuse once the show has actually started. A hold taken before
 *                      the cutoff may still be paid for during the final minutes.
 *   PAYMENT_COMPLETE — ALWAYS ALLOWED. The charge is already in flight; refusing here
 *                      would take the customer's money and give them nothing, which is
 *                      a worse outcome than admitting someone to a film that just began.
 *
 * This is an application-level pre-check for a clear error message. The authoritative
 * check is in SQL inside the hold transaction, so a concurrent clock crossing cannot
 * slip through the gap between reading and writing.
 */
export function assertShowBookable(show: Show, now: Date, phase: BookingPhase): void {
  if (phase === 'PAYMENT_COMPLETE') return;

  const cutoffMs = phase === 'HOLD' ? BOOKING_CUTOFF_MINUTES * 60_000 : 0;
  if (show.startsAt.getTime() - cutoffMs <= now.getTime()) {
    throw new ValidationError(
      phase === 'HOLD'
        ? `Bookings close ${BOOKING_CUTOFF_MINUTES} minutes before the show starts`
        : 'This show has already started');
  }
}
