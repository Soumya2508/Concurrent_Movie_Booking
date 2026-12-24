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

/**
 * Payment attempts. Every mutation returns a boolean taken from rowCount, so a caller
 * that LOST a race (zero rows matched its guard) can abort instead of carrying on
 * against state someone else already changed. That is what makes the transactional
 * guards in PaymentService checkable rather than hopeful.
 *
 * There is no IdempotencyStore port any more. The table it fronted was removed in
 * Group D — it duplicated an answer the hold already gives, and that duplication WAS
 * F-04. See db/schema.sql for the rationale.
 */
export interface PaymentRepository {
  findById(id: string, tx?: Tx): Promise<PaymentAttempt | null>;
  /** The at-most-one INITIATED attempt for this hold (uniq_unresolved_attempt). */
  findUnresolved(holdId: HoldId, tx?: Tx): Promise<PaymentAttempt | null>;
  listForHold(holdId: HoldId): Promise<readonly PaymentAttempt[]>;
  /** SELECT ... FOR UPDATE on one attempt. First lock in the payment ordering. */
  lock(id: string, tx: Tx): Promise<PaymentAttempt | null>;
  nextAttemptNo(holdId: HoldId, tx: Tx): Promise<number>;
  create(holdId: HoldId, providerRef: string, attemptNo: number, amountPaise: number, tx: Tx): Promise<PaymentAttempt>;
  markSucceeded(id: string, capturedPaise: number, tx: Tx): Promise<boolean>;
  markFailed(id: string, tx: Tx): Promise<boolean>;
  /** The durable compensation DECISION. Commits before any external refund call. */
  markRefundRequired(id: string, capturedPaise: number | null, reason: string, tx: Tx): Promise<boolean>;
  /** Written only after the gateway verifiably reports REFUNDED. */
  markRefunded(id: string): Promise<boolean>;
  /** Reconciler queue: unresolved charges AND outstanding refunds. */
  findWork(staleAfterSeconds: number): Promise<readonly PaymentAttempt[]>;
}

export type AttemptStatus = 'INITIATED' | 'SUCCEEDED' | 'FAILED';

export interface PaymentAttempt {
  readonly id: string;
  readonly holdId: HoldId;
  readonly providerRef: string;
  readonly attemptNo: number;
  readonly status: AttemptStatus;
  readonly amountPaise: number;
  readonly capturedPaise: number | null;
  readonly refundRequiredAt: Date | null;
  readonly refundReason: string | null;
  readonly refundedAt: Date | null;
  readonly createdAt: Date;
}
