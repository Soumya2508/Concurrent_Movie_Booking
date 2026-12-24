import { Money } from '../money.js';
import { SEAT_CLASS_MULTIPLIER, SeatClass } from '../seat.js';
import type { PriceComponent, PricingContext, PricingRule } from './PricingRule.js';

/** Charges the premium ABOVE base for upgraded seat classes, itemised per class. */
export class SeatClassMultiplierRule implements PricingRule {
  readonly label = 'Seat class';

  apply(ctx: PricingContext): readonly PriceComponent[] {
    const counts = new Map<SeatClass, number>();
    for (const s of ctx.seats) counts.set(s.seatClass, (counts.get(s.seatClass) ?? 0) + 1);

    const out: PriceComponent[] = [];
    for (const [cls, count] of counts) {
      const multiplier = SEAT_CLASS_MULTIPLIER[cls];
      if (multiplier === 1) continue;
      const uplift = ctx.show.basePrice.multiply(multiplier - 1).multiply(count);
      if (!uplift.isZero()) {
        out.push({ label: `${cls} upgrade \u00D7${count}`, amount: uplift });
      }
    }
    return out;
  }
}
