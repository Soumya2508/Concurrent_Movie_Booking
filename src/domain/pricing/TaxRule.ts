import { Money } from '../money.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';

/** GST on the post-discount subtotal. MUST be the last rule in the chain. */
export class TaxRule implements PricingRule {
  readonly label = 'GST';
  constructor(private readonly rate = 0.18) {}

  apply(_ctx: PricingContext, runningTotal: Money): readonly PriceComponent[] {
    if (runningTotal.isZero()) return [];
    return [{
      label: `${this.label} (${Math.round(this.rate * 100)}%)`,
      amount: runningTotal.multiply(this.rate),
    }];
  }
}
