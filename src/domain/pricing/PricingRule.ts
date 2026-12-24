import type { Seat } from '../seat.js';
import type { Show } from '../show.js';
import { Money } from '../money.js';

export interface PriceComponent {
  readonly label: string;
  readonly amount: Money;
}

export interface Coupon {
  readonly code: string;
  readonly percentOff?: number;
  readonly flatOff?: Money;
}

export interface PricingContext {
  readonly show: Show;
  readonly seats: readonly Seat[];
  readonly coupon?: Coupon;
  /** Injected, never Date.now() — so pricing tests are deterministic. */
  readonly at: Date;
}

/**
 * Chain of responsibility. Each rule sees the running total and emits zero or more
 * line items. ORDER IS PART OF THE CONTRACT (tax must come last).
 */
export interface PricingRule {
  readonly label: string;
  apply(ctx: PricingContext, runningTotal: Money): readonly PriceComponent[];
}
