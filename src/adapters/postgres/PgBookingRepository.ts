import { pool } from '../../infra/pool.js';
import { Money } from '../../domain/money.js';
import { asBookingId, asHoldId, asSeatId, asUserId } from '../../domain/ids.js';
import type { BookingId, HoldId, UserId } from '../../domain/ids.js';
import type { Booking } from '../../domain/booking.js';
import type { SeatHold } from '../../domain/hold.js';
import type { BookingRepository, Tx } from '../../ports/repositories.js';

interface BookingRow {
  id: string; hold_id: string; user_id: string;
  amount_paise: number; confirmed_at: Date; seat_ids: string[] | null;
}

const toBooking = (r: BookingRow): Booking => ({
  id: asBookingId(r.id),
  holdId: asHoldId(r.hold_id),
  userId: asUserId(r.user_id),
  seatIds: (r.seat_ids ?? []).map(asSeatId),
  amount: Money.fromPaise(r.amount_paise),
  confirmedAt: r.confirmed_at,
});

const SELECT = `
  SELECT b.*, COALESCE(ARRAY_AGG(i.seat_id) FILTER (WHERE i.seat_id IS NOT NULL), '{}') AS seat_ids
    FROM bookings b
    LEFT JOIN seat_hold_items i ON i.hold_id = b.hold_id`;

export class PgBookingRepository implements BookingRepository {
  async create(hold: SeatHold, tx: Tx): Promise<Booking> {
    const res = await tx.query<BookingRow>(
      `INSERT INTO bookings (hold_id, user_id, amount_paise)
       VALUES ($1, $2, $3)
       RETURNING *, NULL::uuid[] AS seat_ids`,
      [hold.id, hold.userId, hold.amount.paise],
    );
    return toBooking({ ...res.rows[0]!, seat_ids: [...hold.seatIds] });
  }

  async findByHold(holdId: HoldId, tx?: Tx): Promise<Booking | null> {
    const q = tx ?? pool;
    const res = await q.query<BookingRow>(`${SELECT} WHERE b.hold_id = $1 GROUP BY b.id`, [holdId]);
    return res.rows[0] ? toBooking(res.rows[0]) : null;
  }

  async findById(id: BookingId): Promise<Booking | null> {
    const res = await pool.query<BookingRow>(`${SELECT} WHERE b.id = $1 GROUP BY b.id`, [id]);
    return res.rows[0] ? toBooking(res.rows[0]) : null;
  }

  async listForUser(userId: UserId): Promise<readonly Booking[]> {
    const res = await pool.query<BookingRow>(
      `${SELECT} WHERE b.user_id = $1 GROUP BY b.id ORDER BY b.confirmed_at DESC`, [userId]);
    return res.rows.map(toBooking);
  }
}
