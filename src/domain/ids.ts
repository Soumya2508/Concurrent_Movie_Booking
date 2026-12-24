/** Branded primitives: makes "passed a seatId where a showId belongs" a COMPILE error. */
type Brand<T, B extends string> = T & { readonly __brand: B };

export type ShowId    = Brand<string, 'ShowId'>;
export type SeatId    = Brand<string, 'SeatId'>;
export type UserId    = Brand<string, 'UserId'>;
export type HoldId    = Brand<string, 'HoldId'>;
export type BookingId = Brand<string, 'BookingId'>;

export const asShowId    = (v: string): ShowId    => v as ShowId;
export const asSeatId    = (v: string): SeatId    => v as SeatId;
export const asUserId    = (v: string): UserId    => v as UserId;
export const asHoldId    = (v: string): HoldId    => v as HoldId;
export const asBookingId = (v: string): BookingId => v as BookingId;
