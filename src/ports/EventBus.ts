import type { ShowId } from '../domain/ids.js';

export type SeatMapEvent =
  | { readonly type: 'SEATS_HELD';     readonly showId: ShowId; readonly seatIds: readonly string[] }
  | { readonly type: 'SEATS_RELEASED'; readonly showId: ShowId; readonly seatIds: readonly string[] }
  | { readonly type: 'SEATS_BOOKED';   readonly showId: ShowId; readonly seatIds: readonly string[] };

export interface EventBus {
  publish(event: SeatMapEvent): Promise<void>;
  subscribe(showId: ShowId, handler: (e: SeatMapEvent) => void): () => void;
}
