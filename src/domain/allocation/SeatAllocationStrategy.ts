import type { Seat } from '../seat.js';
import type { SeatId, ShowId } from '../ids.js';

export interface AllocationRequest {
  readonly showId: ShowId;
  readonly quantity: number;
  /** Present when the user picked exact seats from the map. */
  readonly explicitSeats?: readonly SeatId[];
  /** When true, auto-allocation must return seats adjacent in one row. */
  readonly preferContiguous: boolean;
}

/**
 * Strategy pattern, justified: two genuinely different allocation POLICIES exist,
 * chosen at request time, and a third (no-orphan-seat enforcement) is an obvious
 * extension that would plug in without touching callers.
 */
export interface SeatAllocationStrategy {
  readonly name: string;
  /** @returns the chosen seat ids, or null when the request cannot be satisfied. */
  allocate(available: readonly Seat[], req: AllocationRequest): readonly SeatId[] | null;
}
