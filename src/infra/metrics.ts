/**
 * Process counters for the Simulation Lab. Observed facts only — every number here is
 * incremented at the place the thing actually happens, never derived or estimated.
 *
 * Reset by POST /api/lab/reset so a demo run reads cleanly. Deliberately plain: this is
 * a teaching dashboard, not a metrics pipeline.
 */
export interface Counters {
  /** 23505 on uniq_active_seat_claim — a real race lost on the seat index. */
  seatConflicts: number;
  /** 40P01 deadlock_detected, observed in withRetry. NOT a claim of deadlock freedom. */
  deadlocks: number;
  /** 40001 serialization_failure. */
  serializationFailures: number;
  /** Transactions retried after a retryable abort. */
  retries: number;
  /** Retries exhausted — surfaced to the caller rather than retried forever. */
  retriesExhausted: number;
  /** Requests refused admission by the load shedder (503, not 409). */
  shedRejections: number;
  /** Requests answered 503 because of lock/statement timeouts or pool exhaustion. */
  infraTimeouts: number;
  /** Payments resolved by reconciliation rather than by their own request. */
  recoveredPayments: number;
  /** Compensations carried out (money returned). */
  refundsExecuted: number;
}

export const counters: Counters = {
  seatConflicts: 0, deadlocks: 0, serializationFailures: 0, retries: 0,
  retriesExhausted: 0, shedRejections: 0, infraTimeouts: 0,
  recoveredPayments: 0, refundsExecuted: 0,
};

export const bump = (k: keyof Counters, by = 1): void => { counters[k] += by; };

export const resetCounters = (): void => {
  (Object.keys(counters) as (keyof Counters)[]).forEach((k) => { counters[k] = 0; });
};
