import type { SeatId } from './ids.js';

export enum SeatClass {
  REGULAR  = 'REGULAR',
  PREMIUM  = 'PREMIUM',
  RECLINER = 'RECLINER',
}

/** Multiplier applied to the show's base price. Lives with the enum it describes. */
export const SEAT_CLASS_MULTIPLIER: Readonly<Record<SeatClass, number>> = {
  [SeatClass.REGULAR]:  1.0,
  [SeatClass.PREMIUM]:  1.4,
  [SeatClass.RECLINER]: 1.8,
};

export interface SeatPosition {
  readonly row: string;
  readonly number: number;
}

export interface Seat {
  readonly id: SeatId;
  readonly position: SeatPosition;
  readonly seatClass: SeatClass;
}

export const seatLabel = (s: Seat): string => `${s.position.row}${s.position.number}`;
