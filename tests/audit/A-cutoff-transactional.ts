/**
 * Proves the F-08 cutoff is enforced INSIDE the hold transaction, not only by the
 * application pre-check. Calls the repository directly, bypassing the use case, which
 * is exactly what a different entry point (lab, CLI, job) would do.
 */
import { pool, withTransaction } from '../../src/infra/pool.js';
import { PgHoldRepository } from '../../src/adapters/postgres/PgHoldRepository.js';
import { Money } from '../../src/domain/money.js';
import { asSeatId, asShowId, asUserId } from '../../src/domain/ids.js';
import { BOOKING_CUTOFF_MINUTES } from '../../src/domain/reservationPolicy.js';
import { randomUUID } from 'node:crypto';

const holds = new PgHoldRepository();
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail: string) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(52)} ${detail}`);
  ok ? pass++ : fail++;
};

async function mkShow(offsetMinutes: number) {
  const s = await pool.query<{ id: string }>(
    `INSERT INTO shows (movie_name,theatre_name,starts_at,base_price_paise)
     VALUES ('Cutoff Probe','Hall Z', NOW() + make_interval(mins => $1), 20000) RETURNING id`,
    [offsetMinutes]);
  const showId = s.rows[0]!.id;
  const seat = await pool.query<{ id: string }>(
    `INSERT INTO seats (show_id,row_label,seat_number,seat_class)
     VALUES ($1,'A',1,'REGULAR') RETURNING id`, [showId]);
  return { showId: asShowId(showId), seatId: asSeatId(seat.rows[0]!.id) };
}

async function tryHold(showId: ReturnType<typeof asShowId>, seatId: ReturnType<typeof asSeatId>) {
  try {
    await withTransaction((tx) => holds.createHold({
      showId, userId: asUserId(randomUUID()), seatIds: [seatId],
      amount: Money.fromPaise(20000), quoteJson: null, ttlSeconds: 120,
      cutoffMinutes: BOOKING_CUTOFF_MINUTES,
    }, tx));
    return 'created';
  } catch (e) { return (e as { code?: string }).code ?? (e as Error).message.slice(0, 40); }
}

console.log(`\nF-08 transactional cutoff (BOOKING_CUTOFF_MINUTES = ${BOOKING_CUTOFF_MINUTES})`);
for (const [mins, label, shouldCreate] of [
  [-4320, 'show started 3 days ago', false],
  [-1,    'show started 1 minute ago', false],
  [5,     'show starts in 5 min (inside cutoff)', false],
  [14,    'show starts in 14 min (inside cutoff)', false],
  [16,    'show starts in 16 min (outside cutoff)', true],
  [1440,  'show starts tomorrow', true],
] as [number, string, boolean][]) {
  const { showId, seatId } = await mkShow(mins);
  const r = await tryHold(showId, seatId);
  check(label, shouldCreate ? r === 'created' : r === 'SHOW_NOT_BOOKABLE', `repo returned: ${r}`);
  await pool.query(`DELETE FROM seat_hold_items WHERE show_id=$1`, [showId]).catch(() => {});
  await pool.query(`DELETE FROM payment_attempts WHERE hold_id IN (SELECT id FROM seat_holds WHERE show_id=$1)`, [showId]).catch(() => {});
  await pool.query(`DELETE FROM seat_holds WHERE show_id=$1`, [showId]).catch(() => {});
  await pool.query(`DELETE FROM shows WHERE id=$1`, [showId]).catch(() => {});
}

console.log(`\n  ${pass} pass, ${fail} fail`);
await pool.end();
process.exit(fail ? 1 : 0);
