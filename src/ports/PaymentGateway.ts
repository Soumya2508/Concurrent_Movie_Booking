import { Money } from '../domain/money.js';

/**
 * What the gateway says about a reference. These are NOT interchangeable:
 *
 *   NOT_FOUND    no charge has been submitted YET. It is NOT a failure, and it never
 *                licenses marking an attempt FAILED — the original worker may still
 *                be about to charge. Either resume the same ref, or VOID it first.
 *   PROCESSING   accepted, outcome not yet due. Leave unresolved.
 *   CHARGED      money captured. Resolve by confirming or compensating.
 *   DECLINED     definitive. No future charge is possible on this ref.
 *   VOIDED       we closed it. A later charge on this ref is refused.
 *   REFUNDED     captured then compensated.
 *   UNAVAILABLE  the gateway could not be reached. Says nothing. Leave unresolved.
 */
export type GatewayState =
  | 'NOT_FOUND' | 'PROCESSING' | 'CHARGED' | 'DECLINED' | 'VOIDED' | 'REFUNDED' | 'UNAVAILABLE';

export interface GatewayStatus {
  readonly state: GatewayState;
  /** What the gateway says it actually captured. Only meaningful for CHARGED/REFUNDED. */
  readonly capturedPaise: number | null;
}

/** Only these two mean "this reference can never produce a charge". */
export const isDefinitivelyDead = (s: GatewayState): boolean =>
  s === 'DECLINED' || s === 'VOIDED';

export interface PaymentGateway {
  readonly name: string;
  /** Idempotent on providerRef. A repeat returns the existing outcome, never a second charge. */
  charge(providerRef: string, amount: Money): Promise<GatewayStatus>;
  /** Succeeds ONLY on a reference the gateway has never seen. Atomic against charge(). */
  void(providerRef: string): Promise<GatewayStatus>;
  status(providerRef: string): Promise<GatewayStatus>;
  /** Idempotent. Only a CHARGED reference can be refunded. */
  refund(providerRef: string): Promise<GatewayStatus>;
}
