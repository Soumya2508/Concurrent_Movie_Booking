/**
 * Postgres aborts transactions under genuine concurrency:
 *   40001 serialization_failure, 40P01 deadlock_detected.
 * These are NORMAL under load and the application MUST retry them. v1 had no retry
 * loop, so this class of error surfaced to users as a 500.
 */
import { bump } from './metrics.js';

const RETRYABLE = new Set(['40001', '40P01']);

export const isRetryable = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && RETRYABLE.has(String((err as { code?: string }).code));

/**
 * GROUP C SAFETY RULE — withRetry re-executes `fn` from the top. Therefore `fn` must
 * contain ONLY database work. An external effect inside it (charging a gateway,
 * sending mail) would be replayed on every retry, and a deadlock would silently
 * become a double charge.
 *
 * The payment saga obeys this by construction: `gateway.charge()` runs between TX-B
 * and TX-C with no transaction open and no retry wrapper around it. Audited at
 * PaymentService — every withRetry block there contains only SQL.
 */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = String((err as { code?: string }).code);
      if (code === '40P01') bump('deadlocks');
      if (code === '40001') bump('serializationFailures');
      if (!isRetryable(err) || i === attempts - 1) {
        // Bounded, and the bound is visible: exhaustion is counted, not hidden.
        if (isRetryable(err)) bump('retriesExhausted');
        throw err;
      }
      bump('retries');
      const backoff = 2 ** i * 10 + Math.random() * 15; // jittered
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}

/** 23505 unique_violation — under contention this is the NORMAL path, not an error. */
export const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';

export const constraintOf = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null ? (err as { constraint?: string }).constraint : undefined;

/**
 * Infrastructure trouble, NOT a seat conflict. These must never be reported as 409:
 * a 409 tells the client "someone else has that seat", which is a lie that would send
 * a user hunting for another seat when the real answer is "try again shortly".
 *
 *   55P03 lock_not_available  — lock_timeout expired
 *   57014 query_canceled      — statement_timeout expired
 *   53300 too_many_connections
 *   08006 / 08003             — connection failure / does not exist
 */
const INFRA_CODES = new Set(['55P03', '57014', '53300', '08006', '08003']);

export const isInfrastructureTimeout = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: string; message?: string };
  if (e.code && INFRA_CODES.has(e.code)) return true;
  // node-postgres reports pool acquisition timeout as a plain Error.
  return typeof e.message === 'string' && e.message.includes('timeout exceeded when trying to connect');
};
