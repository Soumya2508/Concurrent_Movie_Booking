import { withTransaction } from '../infra/pool.js';
import { HoldStatus } from '../domain/holdStateMachine.js';
import { HoldNotFoundError, HoldNoLongerValidError } from '../domain/errors.js';
import type { HoldId, UserId } from '../domain/ids.js';
import type { EventBus } from '../ports/EventBus.js';
import type { SeatLockShedder } from '../ports/SeatLockShedder.js';
import type { HoldRepository } from '../ports/repositories.js';

export class ReleaseHoldUseCase {
  constructor(
    private readonly holds: HoldRepository,
    private readonly shedder: SeatLockShedder,
    private readonly events: EventBus,
  ) {}

  async execute(holdId: HoldId, userId: UserId): Promise<void> {
    const released = await withTransaction(async (tx) => {
      const hold = await this.holds.findHold(holdId, tx);
      if (!hold) throw new HoldNotFoundError();
      if (hold.userId !== userId) throw new HoldNotFoundError();

      // Only HELD can be released by the user. A hold already in payment must not
      // vanish from under an in-flight charge.
      const moved = await this.holds.transition(
        holdId, HoldStatus.HELD, HoldStatus.RELEASED, { requireUnexpired: false }, tx);
      if (!moved) throw new HoldNoLongerValidError();

      await this.holds.dropClaims(holdId, tx);
      return hold;
    });

    await this.shedder.release(released.showId, released.seatIds, userId);
    await this.events.publish({
      type: 'SEATS_RELEASED', showId: released.showId, seatIds: [...released.seatIds],
    });
  }
}
