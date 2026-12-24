import type { Clock } from '../../ports/Clock.js';

/** Deterministic time for expiry tests. No sleeps, no flakes. */
export class FakeClock implements Clock {
  constructor(private current: Date = new Date()) {}
  now(): Date { return new Date(this.current); }
  advance(ms: number): void { this.current = new Date(this.current.getTime() + ms); }
  set(d: Date): void { this.current = d; }
}
