import type { PoolClient } from 'pg';
import type { Booking } from '../domain/booking.js';
import type { SeatHold } from '../domain/hold.js';
import type { Seat } from '../domain/seat.js';
import type { Show } from '../domain/show.js';
import type { BookingId, HoldId, SeatId, ShowId, UserId } from '../domain/ids.js';
import { HoldStatus } from '../domain/holdStateMachine.js';
import { Money } from '../domain/money.js';

/** A unit of work. Every multi-statement invariant runs inside one of these. */
export type Tx = PoolClient;

export interface ShowRepository {
  listShows(): Promise<readonly Show[]>;
  findShow(id: ShowId): Promise<Show | null>;
  allSeats(showId: ShowId): Promise<readonly Seat[]>;
  /** Seats with no active, unexpired claim. Derived — seats have no status column. */
  availableSeats(showId: ShowId, now: Date, tx?: Tx): Promise<readonly Seat[]>;
  seatMap(showId: ShowId, now: Date): Promise<readonly SeatMapEntry[]>;
}

export interface SeatMapEntry {
  readonly seat: Seat;
  readonly state: 'AVAILABLE' | 'HELD' | 'BOOKED';
  readonly heldByMe?: boolean;
  readonly holdId?: HoldId;
  readonly secondsRemaining?: number;
}

export interface CreateHoldInput {
  readonly showId: ShowId;
  readonly userId: UserId;
  readonly seatIds: readonly SeatId[];
  readonly amount: Money;
  readonly quoteJson: unknown;
  readonly ttlSeconds: number;
  /** Minutes before show start after which no new hold may be created (F-08). */
  readonly cutoffMinutes: number;
}

export interface HoldRepository {
  /** Expires stale holds touching these seats, then claims them all-or-nothing. */
  createHold(input: CreateHoldInput, tx: Tx): Promise<SeatHold>;
  findHold(id: HoldId, tx?: Tx): Promise<SeatHold | null>;
  /** Atomic transition: carries `AND status = expectedFrom`. 0 rows => lost the race. */
  transition(
    id: HoldId, from: HoldStatus, to: HoldStatus,
    opts: { readonly extendToSeconds?: number; readonly requireUnexpired?: boolean },
    tx: Tx,
  ): Promise<SeatHold | null>;
  /** Drops seat claims for a hold. Called when a hold ends negatively. */
  dropClaims(id: HoldId, tx: Tx): Promise<void>;
  /** Hygiene only — NOT required for correctness. */
  sweepExpired(now: Date): Promise<number>;
  activeHoldsForUser(showId: ShowId, userId: UserId, now: Date): Promise<readonly SeatHold[]>;
}

export interface BookingRepository {
  create(hold: SeatHold, tx: Tx): Promise<Booking>;
  findByHold(holdId: HoldId, tx?: Tx): Promise<Booking | null>;
  findById(id: BookingId): Promise<Booking | null>;
  listForUser(userId: UserId): Promise<readonly Booking[]>;
}

export interface PaymentRepository {
  recordAttempt(holdId: HoldId, providerRef: string, amount: Money, tx: Tx): Promise<void>;
  settle(providerRef: string, status: 'SUCCEEDED' | 'FAILED', tx?: Tx): Promise<void>;
  findByRef(providerRef: string): Promise<{ holdId: HoldId; status: string } | null>;
}

export interface IdempotencyStore {
  /**
   * @returns {replay: response} when this key already COMPLETED,
   *          {inFlight: true} when another request owns it right now,
   *          {acquired: true} when the caller may proceed.
   */
  begin(key: string, requestHash: string): Promise<
    | { readonly kind: 'ACQUIRED' }
    | { readonly kind: 'REPLAY'; readonly response: unknown }
    | { readonly kind: 'IN_FLIGHT' }
    | { readonly kind: 'HASH_MISMATCH' }
  >;
  complete(key: string, response: unknown, tx: Tx): Promise<void>;
  /** Transient failure: leave NO trace, so a retry re-executes. This is the v1 fix. */
  abandon(key: string): Promise<void>;
}
