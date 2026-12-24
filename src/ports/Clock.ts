/** Injected everywhere time is read, so expiry tests are deterministic, not sleep-based. */
export interface Clock {
  now(): Date;
}
