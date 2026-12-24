import type { HoldId, SeatId, ShowId, UserId } from './ids.js';
import { Money } from './money.js';
import { HoldStatus, isActive } from './holdStateMachine.js';

export interface SeatHold {
  readonly id: HoldId;
  readonly showId: ShowId;
  readonly userId: UserId;
  readonly seatIds: readonly SeatId[];
  readonly status: HoldStatus;
  readonly amount: Money;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

/** A hold claims its seats only while active AND unexpired. Pure predicate, no clock of its own. */
export const holdIsLive = (h: SeatHold, now: Date): boolean =>
  isActive(h.status) && h.expiresAt.getTime() > now.getTime();

export const secondsRemaining = (h: SeatHold, now: Date): number =>
  Math.max(0, Math.ceil((h.expiresAt.getTime() - now.getTime()) / 1000));
