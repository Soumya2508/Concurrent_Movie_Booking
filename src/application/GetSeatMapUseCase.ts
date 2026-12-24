import type { ShowId, UserId } from '../domain/ids.js';
import type { Clock } from '../ports/Clock.js';
import type { SeatMapEntry, ShowRepository } from '../ports/repositories.js';
import type { PgShowRepository } from '../adapters/postgres/PgShowRepository.js';

export class GetSeatMapUseCase {
  constructor(private readonly shows: ShowRepository, private readonly clock: Clock) {}

  async execute(showId: ShowId, userId?: UserId): Promise<readonly SeatMapEntry[]> {
    // One query for the whole map (see PgShowRepository.seatMap).
    return (this.shows as PgShowRepository).seatMap(showId, this.clock.now(), userId);
  }
}
