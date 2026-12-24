import type { SeatLockShedder } from '../../ports/SeatLockShedder.js';

/**
 * No Redis at all. The ENTIRE test suite must pass with this swapped in — that is
 * the executable proof that Redis is not on the correctness path.
 */
export class NoopShedder implements SeatLockShedder {
  readonly name = 'noop';
  async tryClaim(): Promise<boolean> { return true; }  // eslint-disable-line
  async release(): Promise<void> { /* nothing to release */ }
}
