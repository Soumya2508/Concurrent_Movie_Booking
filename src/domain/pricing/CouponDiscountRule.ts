import { Money } from '../money.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';

/** Negative component. Floors the discount so a coupon can never make the total negative. */
export class CouponDiscountRule implements PricingRule {
  readonly label = 'Discount';

  apply(ctx: PricingContext, runningTotal: Money): readonly PriceComponent[] {
    const c = ctx.coupon;
    if (!c) return [];

    let off = Money.ZERO;
    if (c.percentOff) off = runningTotal.multiply(c.percentOff / 100);
    else if (c.flatOff)  off = c.flatOff;

    if (off.isZero()) return [];
    if (off.paise > runningTotal.paise) off = runningTotal; // never below zero

    return [{ label: `${this.label} (${c.code})`, amount: Money.ZERO.subtract(off) }];
  }
}
