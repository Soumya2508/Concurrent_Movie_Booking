import type { Seat } from '../seat.js';
import type { SeatId } from '../ids.js';
import type { AllocationRequest, SeatAllocationStrategy } from './SeatAllocationStrategy.js';

/** User picked exact seats: all of them must be available, or the whole request fails. */
export class ExplicitSeatStrategy implements SeatAllocationStrategy {
  readonly name = 'explicit';

  allocate(available: readonly Seat[], req: AllocationRequest): readonly SeatId[] | null {
    const wanted = req.explicitSeats ?? [];
    if (wanted.length === 0) return null;

    const availableIds = new Set<string>(available.map((s) => s.id));
    const allFree = wanted.every((id) => availableIds.has(id));
    return allFree ? [...wanted] as readonly SeatId[] : null;
  }
}
