import { pool } from './pool.js';
import { SeatClass } from '../domain/seat.js';

const MOVIES = [
  { name: 'Inception',        theatre: 'IMAX Screen 1',    base: 28000 },
  { name: 'Interstellar',     theatre: 'Dolby Atmos Hall', base: 24000 },
  { name: 'Dune: Part Two',   theatre: 'Premium Lounge',   base: 32000 },
];

const ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const SEATS_PER_ROW = 12;

/** Front rows regular, middle premium, back two recliner — gives the pricing chain
 *  and the allocation scorer something real to work with. */
function classFor(row: string): SeatClass {
  const i = ROWS.indexOf(row);
  if (i >= ROWS.length - 2) return SeatClass.RECLINER;
  if (i >= 3) return SeatClass.PREMIUM;
  return SeatClass.REGULAR;
}

await pool.query('TRUNCATE payment_attempts, idempotency_keys, bookings, seat_hold_items, seat_holds, seats, shows CASCADE');

const now = new Date();
for (const [idx, m] of MOVIES.entries()) {
  // Alternate evening/matinee so the peak-surcharge rule is visibly exercised.
  const startsAt = new Date(now);
  startsAt.setDate(now.getDate() + 1);
  startsAt.setHours(idx % 2 === 0 ? 19 : 14, 30, 0, 0);

  const show = await pool.query<{ id: string }>(
    `INSERT INTO shows (movie_name, theatre_name, starts_at, base_price_paise)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [m.name, m.theatre, startsAt, m.base],
  );
  const showId = show.rows[0]!.id;

  const rowsArr: string[] = [];
  const numsArr: number[] = [];
  const clsArr: string[] = [];
  for (const row of ROWS) {
    for (let n = 1; n <= SEATS_PER_ROW; n++) {
      rowsArr.push(row); numsArr.push(n); clsArr.push(classFor(row));
    }
  }
  await pool.query(
    `INSERT INTO seats (show_id, row_label, seat_number, seat_class)
     SELECT $1, r, n, c FROM unnest($2::text[], $3::int[], $4::text[]) AS t(r, n, c)`,
    [showId, rowsArr, numsArr, clsArr],
  );
  console.log(`✓ ${m.name} — ${ROWS.length * SEATS_PER_ROW} seats`);
}

await pool.end();
