import { withTransaction } from '../infra/pool.js';
import { withRetry } from '../infra/withRetry.js';
import { PricingEngine } from '../domain/pricing/PricingEngine.js';
import { BestAvailableContiguousStrategy } from '../domain/allocation/BestAvailableContiguousStrategy.js';
import { ExplicitSeatStrategy } from '../domain/allocation/ExplicitSeatStrategy.js';
import { NoAllocationError, SeatsUnavailableError, ShedRejectedError, ValidationError } from '../domain/errors.js';
import {
  assertAllocationWithinCap, assertNoDuplicateSeats, assertRequestedSeatCount,
  assertShowBookable, BOOKING_CUTOFF_MINUTES,
} from '../domain/reservationPolicy.js';
import type { Coupon } from '../domain/pricing/PricingRule.js';
import type { SeatHold } from '../domain/hold.js';
import type { Seat } from '../domain/seat.js';
import type { SeatId, ShowId, UserId } from '../domain/ids.js';
import type { Clock } from '../ports/Clock.js';
import type { SeatLockShedder } from '../ports/SeatLockShedder.js';
import type { EventBus } from '../ports/EventBus.js';
import type { HoldRepository, ShowRepository } from '../ports/repositories.js';

export interface HoldSeatsCommand {
  readonly showId: ShowId;
  readonly userId: UserId;
  readonly quantity: number;
  readonly explicitSeats?: readonly SeatId[];
  readonly preferContiguous: boolean;
  readonly coupon?: Coupon;
  readonly ttlSeconds: number;
}

export class HoldSeatsUseCase {
  constructor(
    private readonly shows: ShowRepository,
    private readonly holds: HoldRepository,
    private readonly shedder: SeatLockShedder,
    private readonly clock: Clock,
    private readonly events: EventBus,
    private readonly pricing: PricingEngine = PricingEngine.standard(),
  ) {}

  private readonly catalogue = new Map<string, readonly Seat[]>();
  private readonly layouts = new Map<string, { rowOrder: string[]; seatsPerRow: number }>();

  private async seatCatalogue(showId: ShowId): Promise<readonly Seat[]> {
    const hit = this.catalogue.get(showId);
    if (hit) return hit;
    const seats = await this.shows.allSeats(showId);
    this.catalogue.set(showId, seats);
    return seats;
  }

  private layoutOf(showId: ShowId, allSeats: readonly Seat[]) {
    const hit = this.layouts.get(showId);
    if (hit) return hit;
    const layout = {
      rowOrder: [...new Set(allSeats.map((s) => s.position.row))].sort(),
      seatsPerRow: Math.max(...allSeats.map((s) => s.position.number), 1),
    };
    this.layouts.set(showId, layout);
    return layout;
  }

  async execute(cmd: HoldSeatsCommand): Promise<{ hold: SeatHold; quote: unknown; shed: boolean }> {
    // ---- business invariants, enforced here so EVERY caller gets them ----------
    // The number the caller is really asking for is the length of its explicit list
    // when it gave one — never the `quantity` field, which F-07 showed can disagree.
    const requestedCount = cmd.explicitSeats?.length ?? cmd.quantity;
    assertRequestedSeatCount(requestedCount);
    if (cmd.explicitSeats?.length) assertNoDuplicateSeats(cmd.explicitSeats);

    const show = await this.shows.findShow(cmd.showId);
    if (!show) throw new ValidationError('Unknown show');

    const now = this.clock.now();
    // Friendly pre-check; the binding check is in SQL inside the transaction below.
    assertShowBookable(show, now, 'HOLD');

    // ---- LOAD SHEDDING, FIRST ----------------------------------------------
    // When the caller named its seats we already know the contended keys, so shed
    // here — BEFORE the availability query, the pricing chain and the DB round trip.
    // Shedding after that work would still be correct but would have shed nothing
    // that mattered: the cost is in the work, not in the insert.
    if (cmd.explicitSeats?.length) {
      const admittedEarly = await this.shedder.tryClaim(
        cmd.showId, cmd.explicitSeats, cmd.userId, cmd.ttlSeconds * 1000);
      // F-16: admission refusal, not a conflict. 503 + Retry-After, never 409.
      if (!admittedEarly) throw new ShedRejectedError([...cmd.explicitSeats]);
    }

    // ---- choose seats (pure domain, outside the transaction) ----------------
    // The seat LIST is immutable for a show (only its claims change), so it is
    // cached per process. Availability is never cached — that is the live part.
    const allSeats = await this.seatCatalogue(cmd.showId);
    const available = await this.shows.availableSeats(cmd.showId, now);
    const { rowOrder, seatsPerRow } = this.layoutOf(cmd.showId, allSeats);

    const strategy = cmd.explicitSeats?.length
      ? new ExplicitSeatStrategy()
      : new BestAvailableContiguousStrategy(rowOrder, seatsPerRow);

    const chosen = strategy.allocate(available, {
      showId: cmd.showId,
      quantity: requestedCount,
      explicitSeats: cmd.explicitSeats,
      preferContiguous: cmd.preferContiguous,
    });
    if (!chosen) throw new NoAllocationError(requestedCount);

    // Defence in depth: assert the STRATEGY obeyed the cap. A strategy that ignores
    // `quantity` — as ExplicitSeatStrategy does by design — cannot leak past this.
    assertAllocationWithinCap(chosen, requestedCount);

    const chosenSeats = allSeats.filter((s) => chosen.includes(s.id));
    const quote = this.pricing.price({ show, seats: chosenSeats, coupon: cmd.coupon, at: now });

    // Auto-allocation only learns its seat ids here, so this is the earliest point
    // at which it can shed. The explicit-seat path already shed above and must NOT
    // shed again — it would see its own key and reject itself.
    if (!cmd.explicitSeats?.length) {
      const admitted = await this.shedder.tryClaim(
        cmd.showId, chosen, cmd.userId, cmd.ttlSeconds * 1000);
      if (!admitted) throw new ShedRejectedError([...chosen]);
    }

    try {
      // ---- THE AUTHORITY ----------------------------------------------------
      const hold = await withRetry(() =>
        withTransaction((tx) =>
          this.holds.createHold({
            showId: cmd.showId,
            userId: cmd.userId,
            seatIds: chosen,
            amount: quote.total,
            quoteJson: {
              total: quote.total.paise,
              components: quote.components.map((c) => ({ label: c.label, paise: c.amount.paise })),
            },
            ttlSeconds: cmd.ttlSeconds,
            cutoffMinutes: BOOKING_CUTOFF_MINUTES,
          }, tx),
        ),
      );

      await this.events.publish({ type: 'SEATS_HELD', showId: cmd.showId, seatIds: [...chosen] });
      return { hold, quote, shed: false };
    } catch (err) {
      // Postgres rejected us, so give the shed keys back immediately rather than
      // making the next user wait out the TTL.
      await this.shedder.release(cmd.showId, chosen, cmd.userId);
      throw err;
    }
  }
}
