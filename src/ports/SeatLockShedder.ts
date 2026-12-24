import type { SeatId, ShowId, UserId } from '../domain/ids.js';

/**
 * A LOAD SHEDDER, not a lock.
 *
 * `tryClaim` returning true grants NOTHING — Postgres still decides. Its only job is
 * to reject obviously-contended requests in ~0.2ms so they never consume one of the
 * 20 database connections. Any error inside an implementation MUST be swallowed and
 * reported as `true` (let it through to Postgres), never as a failure that blocks a
 * booking. A NoopShedder must pass the entire test suite.
 */
export interface SeatLockShedder {
  readonly name: string;
  /**
   * @param claimTtlMs how long the hold this shadows will live. The shed key MUST NOT
   * outlive it: a key that survives its hold rejects a seat that is genuinely free.
   * That is a false rejection rather than a double booking — which is exactly the
   * failure mode you want a non-authoritative component to have — but still a bug.
   */
  tryClaim(
    showId: ShowId, seatIds: readonly SeatId[], userId: UserId, claimTtlMs: number,
  ): Promise<boolean>;
  release(showId: ShowId, seatIds: readonly SeatId[], userId: UserId): Promise<void>;
}
