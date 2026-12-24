import { pool } from '../../infra/pool.js';
import { Money } from '../../domain/money.js';
import { SeatClass } from '../../domain/seat.js';
import type { Seat } from '../../domain/seat.js';
import type { Show } from '../../domain/show.js';
import { asHoldId, asSeatId, asShowId } from '../../domain/ids.js';
import type { ShowId, UserId } from '../../domain/ids.js';
import type { SeatMapEntry, ShowRepository, Tx } from '../../ports/repositories.js';

interface SeatRow { id: string; row_label: string; seat_number: number; seat_class: string; }
interface ShowRow {
  id: string; movie_name: string; theatre_name: string; starts_at: Date; base_price_paise: number;
}

const toSeat = (r: SeatRow): Seat => ({
  id: asSeatId(r.id),
  position: { row: r.row_label, number: r.seat_number },
  seatClass: r.seat_class as SeatClass,
});

const toShow = (r: ShowRow): Show => ({
  id: asShowId(r.id),
  movieName: r.movie_name,
  theatreName: r.theatre_name,
  startsAt: r.starts_at,
  basePrice: Money.fromPaise(r.base_price_paise),
});

export class PgShowRepository implements ShowRepository {
  async listShows(): Promise<readonly Show[]> {
    const res = await pool.query<ShowRow>(`SELECT * FROM shows ORDER BY starts_at`);
    return res.rows.map(toShow);
  }

  async findShow(id: ShowId): Promise<Show | null> {
    const res = await pool.query<ShowRow>(`SELECT * FROM shows WHERE id = $1`, [id]);
    return res.rows[0] ? toShow(res.rows[0]) : null;
  }

  async allSeats(showId: ShowId): Promise<readonly Seat[]> {
    const res = await pool.query<SeatRow>(
      `SELECT id, row_label, seat_number, seat_class FROM seats
        WHERE show_id = $1 ORDER BY row_label, seat_number`, [showId]);
    return res.rows.map(toSeat);
  }

  /**
   * Availability is DERIVED, never stored. A seat is free when no live claim points
   * at it — "live" meaning the owning hold is CONFIRMED, or active and unexpired.
   * Because this is a predicate rather than a status column, an expired hold frees
   * its seats the moment the clock passes, with no actor required.
   */
  async availableSeats(showId: ShowId, _now: Date, tx?: Tx): Promise<readonly Seat[]> {
    const q = tx ?? pool;
    const res = await q.query<SeatRow>(
      `SELECT s.id, s.row_label, s.seat_number, s.seat_class
         FROM seats s
        WHERE s.show_id = $1
          AND NOT EXISTS (
                SELECT 1
                  FROM seat_hold_items i
                  JOIN seat_holds h ON h.id = i.hold_id
                 WHERE i.seat_id = s.id
                   AND (h.status = 'CONFIRMED'
                        OR (h.status IN ('HELD','PAYMENT_PENDING') AND h.expires_at > clock_timestamp())))
        ORDER BY s.row_label, s.seat_number`,
      [showId],
    );
    return res.rows.map(toSeat);
  }

  /**
   * One query for the whole map. v1 made one sequential Redis round trip PER held
   * seat on this endpoint, which the UI polls — that was the real source of its
   * 182ms p50, not lock contention.
   */
  async seatMap(showId: ShowId, _now: Date, userId?: UserId): Promise<readonly SeatMapEntry[]> {
    const res = await pool.query<SeatRow & {
      hold_id: string | null; hold_status: string | null;
      hold_user: string | null; seconds_remaining: number | null;
    }>(
      `SELECT s.id, s.row_label, s.seat_number, s.seat_class,
              h.id AS hold_id, h.status AS hold_status, h.user_id AS hold_user,
              CASE WHEN h.expires_at IS NULL THEN NULL
                   ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (h.expires_at - clock_timestamp()))))::int
              END AS seconds_remaining
         FROM seats s
         LEFT JOIN seat_hold_items i ON i.seat_id = s.id
         LEFT JOIN seat_holds h
                ON h.id = i.hold_id
               AND (h.status = 'CONFIRMED'
                    OR (h.status IN ('HELD','PAYMENT_PENDING') AND h.expires_at > clock_timestamp()))
        WHERE s.show_id = $1
        ORDER BY s.row_label, s.seat_number`,
      [showId],
    );

    return res.rows.map((r) => {
      const seat = toSeat(r);
      if (!r.hold_status) return { seat, state: 'AVAILABLE' as const };
      if (r.hold_status === 'CONFIRMED') return { seat, state: 'BOOKED' as const };
      return {
        seat,
        state: 'HELD' as const,
        heldByMe: userId ? r.hold_user === userId : false,
        holdId: r.hold_id ? asHoldId(r.hold_id) : undefined,
        secondsRemaining: r.seconds_remaining ?? undefined,
      };
    });
  }
}
