import { Money } from '../domain/money.js';
import type { HoldId } from '../domain/ids.js';

export interface PaymentRequest {
  readonly holdId: HoldId;
  readonly amount: Money;
  /** Stable per attempt; the gateway echoes it so duplicate callbacks collapse. */
  readonly providerRef: string;
}

export type PaymentOutcome =
  | { readonly status: 'SUCCEEDED'; readonly providerRef: string }
  | { readonly status: 'FAILED'; readonly providerRef: string; readonly reason: string };

export interface PaymentGateway {
  readonly name: string;
  charge(req: PaymentRequest): Promise<PaymentOutcome>;
  /** Compensation leg: used when money was taken but the booking could not be confirmed. */
  refund(providerRef: string): Promise<void>;
}
