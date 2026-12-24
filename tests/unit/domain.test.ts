import test from 'node:test';
import assert from 'node:assert/strict';
import { Money } from '../../src/domain/money.js';
import { SeatClass } from '../../src/domain/seat.js';
import { asSeatId, asShowId } from '../../src/domain/ids.js';
import {
  HoldStatus, assertTransition, canTransition, isTerminal, isActive,
} from '../../src/domain/holdStateMachine.js';
import { IllegalTransitionError } from '../../src/domain/errors.js';
import { PricingEngine } from '../../src/domain/pricing/PricingEngine.js';
import { BestAvailableContiguousStrategy }
  from '../../src/domain/allocation/BestAvailableContiguousStrategy.js';
import { ExplicitSeatStrategy } from '../../src/domain/allocation/ExplicitSeatStrategy.js';
import type { Seat } from '../../src/domain/seat.js';
import type { Show } from '../../src/domain/show.js';

// NOTE: this entire file runs with Postgres and Redis STOPPED. That is the point of
// keeping the domain layer free of I/O.

const seat = (row: string, n: number, cls = SeatClass.REGULAR): Seat =>
  ({ id: asSeatId(`${row}${n}`), position: { row, number: n }, seatClass: cls });

const rowOf = (row: string, nums: number[], cls = SeatClass.REGULAR) =>
  nums.map((n) => seat(row, n, cls));

test('Money: integer paise, rounds once, never negative after clamp', () => {
  assert.equal(Money.rupees(240).paise, 24000);
  assert.equal(Money.fromPaise(24000).multiply(1.4).paise, 33600);
  // 0.1 + 0.2 float trap: must not leak into money
  assert.equal(Money.rupees(0.1).add(Money.rupees(0.2)).paise, 30);
  assert.equal(Money.fromPaise(100).subtract(Money.fromPaise(500)).clampToZero().paise, 0);
  assert.throws(() => Money.fromPaise(10.5), /integer paise/);
  assert.equal(Money.fromPaise(118944).toString(), '\u20B91,189.44');
});

test('state machine: every legal edge, and nothing else', () => {
  assert.ok(canTransition(HoldStatus.HELD, HoldStatus.PAYMENT_PENDING));
  assert.ok(canTransition(HoldStatus.HELD, HoldStatus.RELEASED));
  assert.ok(canTransition(HoldStatus.HELD, HoldStatus.EXPIRED));
  assert.ok(canTransition(HoldStatus.PAYMENT_PENDING, HoldStatus.CONFIRMED));
  assert.ok(canTransition(HoldStatus.PAYMENT_PENDING, HoldStatus.HELD));

  // The bugs this table exists to make unwritable:
  assert.ok(!canTransition(HoldStatus.HELD, HoldStatus.CONFIRMED),   'no skipping payment');
  assert.ok(!canTransition(HoldStatus.CONFIRMED, HoldStatus.RELEASED), 'no un-booking');
  assert.ok(!canTransition(HoldStatus.EXPIRED, HoldStatus.HELD),     'no resurrection');
  assert.ok(!canTransition(HoldStatus.RELEASED, HoldStatus.CONFIRMED));

  assert.throws(() => assertTransition(HoldStatus.CONFIRMED, HoldStatus.RELEASED),
    IllegalTransitionError);

  for (const s of [HoldStatus.CONFIRMED, HoldStatus.RELEASED, HoldStatus.EXPIRED]) {
    assert.ok(isTerminal(s), `${s} must be terminal`);
  }
  assert.ok(isActive(HoldStatus.HELD) && isActive(HoldStatus.PAYMENT_PENDING));
});

test('contiguous allocation: picks adjacent seats and refuses to straddle a gap', () => {
  const strat = new BestAvailableContiguousStrategy(['A', 'B', 'C'], 10);
  const req = { showId: asShowId('s'), quantity: 3, preferContiguous: true };

  // Row B has 4,5,6 free; row A is gappy (1,2, then 5,6) so no run of 3 exists there.
  const available = [...rowOf('A', [1, 2, 5, 6]), ...rowOf('B', [4, 5, 6])];
  const got = strat.allocate(available, req)!;
  assert.ok(got, 'should find the run in row B');
  assert.deepEqual([...got], ['B4', 'B5', 'B6']);

  // Remove the middle seat: the window now straddles a claimed seat and must be rejected.
  const gappy = [...rowOf('A', [1, 2, 5, 6]), ...rowOf('B', [4, 6])];
  assert.equal(strat.allocate(gappy, req), null, 'must not return non-adjacent seats');
});

test('contiguous allocation: prefers the centre of the row', () => {
  const strat = new BestAvailableContiguousStrategy(['A'], 10);
  // Both ends free plus the middle; the middle pair should score highest.
  const available = rowOf('A', [1, 2, 5, 6, 9, 10]);
  const got = strat.allocate(available, { showId: asShowId('s'), quantity: 2, preferContiguous: true })!;
  assert.deepEqual([...got], ['A5', 'A6']);
});

test('explicit allocation is all-or-nothing', () => {
  const strat = new ExplicitSeatStrategy();
  const available = rowOf('A', [1, 2, 3]);
  const req = (ids: string[]) => ({
    showId: asShowId('s'), quantity: ids.length,
    explicitSeats: ids.map(asSeatId), preferContiguous: false,
  });
  assert.deepEqual([...strat.allocate(available, req(['A1', 'A3']))!], ['A1', 'A3']);
  assert.equal(strat.allocate(available, req(['A1', 'A9'])), null, 'one taken seat fails the lot');
});

test('pricing chain: ordered, itemised, tax last, discount floored', () => {
  const show: Show = {
    id: asShowId('s'), movieName: 'M', theatreName: 'T',
    startsAt: new Date('2026-06-10T19:30:00'),    // Wednesday EVENING -> peak applies
    basePrice: Money.rupees(200),
  };
  const seats = rowOf('G', [1, 2], SeatClass.RECLINER);   // 1.8x
  const quote = PricingEngine.standard().price({ show, seats, at: new Date() });

  const labels = quote.components.map((c) => c.label);
  assert.ok(labels[0]!.startsWith('Base price'), 'base must be first');
  assert.ok(labels.at(-1)!.startsWith('GST'), 'tax must be last');

  // 2 x 200 = 400 base; recliner uplift 0.8 x 200 x 2 = 320; subtotal 720;
  // peak +15% = 108 -> 828; GST 18% of 828 = 149.04 -> 977.04
  assert.equal(quote.total.paise, 97704, quote.components.map((c) => `${c.label}=${c.amount}`).join(' | '));

  // A discount larger than the bill must floor at zero, never go negative.
  const huge = PricingEngine.standard().price({
    show, seats, at: new Date(), coupon: { code: 'BIG', flatOff: Money.rupees(99999) },
  });
  assert.ok(!huge.total.isNegative(), 'total must never go negative');
});

test('pricing: matinee on a weekday carries no peak surcharge', () => {
  const show: Show = {
    id: asShowId('s'), movieName: 'M', theatreName: 'T',
    startsAt: new Date('2026-06-10T14:30:00'),   // Wednesday afternoon
    basePrice: Money.rupees(200),
  };
  const quote = PricingEngine.standard().price({
    show, seats: rowOf('A', [1]), at: new Date(),
  });
  assert.ok(!quote.components.some((c) => c.label.includes('Peak')), 'no peak off-peak');
  assert.equal(quote.total.paise, 23600);  // 200 + 18% GST
});
