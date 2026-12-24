import { Money } from '../money.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';
import { BasePriceRule } from './BasePriceRule.js';
import { SeatClassMultiplierRule } from './SeatClassMultiplierRule.js';
import { PeakTimeSurchargeRule } from './PeakTimeSurchargeRule.js';
import { CouponDiscountRule } from './CouponDiscountRule.js';
import { TaxRule } from './TaxRule.js';

export interface Quote {
  readonly components: readonly PriceComponent[];
  readonly total: Money;
}

/**
 * Runs the rule chain in order, threading the running subtotal through each rule.
 * Returns an ITEMISED quote, not a bare number — the breakdown is shown to the user
 * and stored alongside the hold.
 */
export class PricingEngine {
  constructor(private readonly rules: readonly PricingRule[]) {}

  /** The production chain. Order matters: tax last, discount before tax. */
  static standard(): PricingEngine {
    return new PricingEngine([
      new BasePriceRule(),
      new SeatClassMultiplierRule(),
      new PeakTimeSurchargeRule(),
      new CouponDiscountRule(),
      new TaxRule(),
    ]);
  }

  price(ctx: PricingContext): Quote {
    const components: PriceComponent[] = [];
    let running = Money.ZERO;

    for (const rule of this.rules) {
      for (const c of rule.apply(ctx, running)) {
        components.push(c);
        running = running.add(c.amount);
      }
    }

    return { components, total: running.clampToZero() };
  }
}
