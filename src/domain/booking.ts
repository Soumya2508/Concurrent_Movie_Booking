import type { BookingId, HoldId, SeatId, UserId } from './ids.js';
import { Money } from './money.js';

export interface Booking {
  readonly id: BookingId;
  readonly holdId: HoldId;
  readonly userId: UserId;
  readonly seatIds: readonly SeatId[];
  readonly amount: Money;
  readonly confirmedAt: Date;
}
