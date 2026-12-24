import type { Seat } from '../seat.js';
import type { SeatId } from '../ids.js';
import type { AllocationRequest, SeatAllocationStrategy } from './SeatAllocationStrategy.js';

interface ScoredWindow {
  readonly seatIds: readonly SeatId[];
  readonly score: number;
}

/**
 * "Give me N good seats together."
 *
 * Algorithm — one pass per row, O(S) overall where S = available seats:
 *   1. bucket available seats by row, sort each row by seat number
 *   2. slide a window of width N across each row; a window is valid only if its
 *      seat numbers are consecutive (no gap from already-claimed seats)
 *   3. score each valid window and keep the best
 *
 * Score favours seats near the centre of the row and rows near the middle of the hall,
 * which is what a cinema's own allocator optimises for.
 */
export class BestAvailableContiguousStrategy implements SeatAllocationStrategy {
  readonly name = 'best-available-contiguous';

  constructor(
    /** Rows in house order, front to back. Used to score row desirability. */
    private readonly rowOrder: readonly string[],
    private readonly seatsPerRow: number,
  ) {}

  allocate(available: readonly Seat[], req: AllocationRequest): readonly SeatId[] | null {
    const n = req.quantity;
    if (n <= 0) return null;

    const byRow = new Map<string, Seat[]>();
    for (const seat of available) {
      const bucket = byRow.get(seat.position.row);
      if (bucket) bucket.push(seat);
      else byRow.set(seat.position.row, [seat]);
    }

    let best: ScoredWindow | null = null;

    for (const [row, seatsRaw] of byRow) {
      const seats = [...seatsRaw].sort((a, b) => a.position.number - b.position.number);
      if (seats.length < n) continue;

      for (let i = 0; i + n <= seats.length; i++) {
        const first = seats[i]!;
        const last = seats[i + n - 1]!;

        // Consecutive iff the span equals the window width. This is what rejects
        // windows straddling an already-claimed seat.
        if (last.position.number - first.position.number !== n - 1) continue;

        const window = seats.slice(i, i + n);
        const score = this.score(row, window);
        if (!best || score > best.score) {
          best = { seatIds: window.map((s) => s.id), score };
        }
      }
    }

    if (best) return best.seatIds;

    // No contiguous block exists. If the caller insists on contiguity, fail;
    // otherwise fall back to any N seats so a large party is not blocked outright.
    if (req.preferContiguous) return null;
    return available.length >= n ? available.slice(0, n).map((s) => s.id) : null;
  }

  private score(row: string, window: readonly Seat[]): number {
    const rowCentre = (this.seatsPerRow + 1) / 2;
    const windowCentre =
      window.reduce((sum, s) => sum + s.position.number, 0) / window.length;
    const seatCentrality = -Math.abs(windowCentre - rowCentre) * 2;

    const idx = this.rowOrder.indexOf(row);
    const rowCentre2 = (this.rowOrder.length - 1) / 2;
    const rowCentrality = idx < 0 ? 0 : -Math.abs(idx - rowCentre2) * 3;

    return seatCentrality + rowCentrality;
  }
}
