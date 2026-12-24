import { config } from '../infra/config.js';
import { PgShowRepository } from '../adapters/postgres/PgShowRepository.js';
import { PgHoldRepository } from '../adapters/postgres/PgHoldRepository.js';
import { PgBookingRepository } from '../adapters/postgres/PgBookingRepository.js';
import { PgPaymentRepository } from '../adapters/postgres/PgPaymentRepository.js';
import { RedisShedder } from '../adapters/redis/RedisShedder.js';
import { NoopShedder } from '../adapters/redis/NoopShedder.js';
import { PersistentGateway } from '../adapters/payment/PersistentGateway.js';
import { SystemClock } from '../adapters/clock/SystemClock.js';
import { InMemoryEventBus } from '../adapters/events/InMemoryEventBus.js';
import { HoldSeatsUseCase } from '../application/HoldSeatsUseCase.js';
import { ReleaseHoldUseCase } from '../application/ReleaseHoldUseCase.js';
import { PaymentService } from '../application/PaymentService.js';
import { GetSeatMapUseCase } from '../application/GetSeatMapUseCase.js';
import { ReconcileUseCase } from '../application/ReconcileUseCase.js';
import type { SeatLockShedder } from '../ports/SeatLockShedder.js';

/**
 * Composition root. The ONLY place concrete adapters are named — every use case
 * above this line depends on ports alone, which is what makes swapping Redis for a
 * no-op a one-line change rather than a refactor.
 */
function buildShedder(): SeatLockShedder {
  return config.shedder === 'noop' ? new NoopShedder() : new RedisShedder();
}

export class Container {
  readonly shows = new PgShowRepository();
  readonly holds = new PgHoldRepository();
  readonly bookings = new PgBookingRepository();
  readonly payments = new PgPaymentRepository();
  readonly clock = new SystemClock();
  readonly events = new InMemoryEventBus();
  readonly gateway = new PersistentGateway();

  /** Mutable so the demo can flip the shedder off at runtime and show nothing breaks. */
  shedder: SeatLockShedder = buildShedder();

  /** One long-lived instance: it owns the per-show seat-catalogue cache, which a
   *  per-request getter would throw away on every call. The shedder is read through
   *  a thunk so the lab can swap it at runtime without rebuilding the use case. */
  readonly holdSeats = new HoldSeatsUseCase(
    this.shows, this.holds,
    { name: 'delegating',
      tryClaim: (...a) => this.shedder.tryClaim(...a),
      release: (...a) => this.shedder.release(...a) },
    this.clock, this.events);
  get releaseHold() {
    return new ReleaseHoldUseCase(this.holds, this.shedder, this.events);
  }
  readonly paymentService = new PaymentService(
    this.holds, this.bookings, this.payments, this.shows,
    this.gateway, this.clock, this.events, config.paymentWindowSeconds);

  get seatMap()   { return new GetSeatMapUseCase(this.shows, this.clock); }
  readonly reconcile = new ReconcileUseCase(this.payments, this.paymentService, this.gateway);
}

export const container = new Container();
