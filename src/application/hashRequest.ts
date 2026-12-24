import { createHash } from 'node:crypto';

/** Stable hash of the request body, so a reused idempotency key with a different
 *  payload is rejected instead of silently replaying the wrong response. */
export function hashRequest(payload: unknown): string {
  const stable = JSON.stringify(payload, Object.keys(payload as object).sort());
  return createHash('sha256').update(stable).digest('hex').slice(0, 32);
}
