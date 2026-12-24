import { Money } from '../money.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';

export class BasePriceRule implements PricingRule {
  readonly label = 'Base price';
  apply(ctx: PricingContext): readonly PriceComponent[] {
    const amount = ctx.show.basePrice.multiply(ctx.seats.length);
    return [{ label: `${this.label} (${ctx.seats.length} \u00D7 ${ctx.show.basePrice})`, amount }];
  }
}
