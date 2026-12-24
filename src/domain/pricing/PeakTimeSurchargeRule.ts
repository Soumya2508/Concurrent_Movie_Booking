import { Money } from '../money.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';

/** +15% on evening shows and all weekend shows, charged on the running subtotal. */
export class PeakTimeSurchargeRule implements PricingRule {
  readonly label = 'Peak surcharge';
  constructor(private readonly rate = 0.15) {}

  apply(ctx: PricingContext, runningTotal: Money): readonly PriceComponent[] {
    const d = ctx.show.startsAt;
    const isEvening = d.getHours() >= 18;
    const isWeekend = d.getDay() === 0 || d.getDay() === 6;
    if (!isEvening && !isWeekend) return [];

    const reason = isEvening && isWeekend ? 'weekend evening' : isEvening ? 'evening' : 'weekend';
    return [{
      label: `${this.label} (${reason}, +${Math.round(this.rate * 100)}%)`,
      amount: runningTotal.multiply(this.rate),
    }];
  }
}
