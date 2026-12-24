/**
 * F-13 regression. Proves the cutoff is re-evaluated AFTER seat locks are taken,
 * against the wall clock rather than the frozen transaction timestamp.
 *
 * Method: an external transaction holds the seat lock. Our hold transaction starts
 * while the show is still open, blocks on that lock, and the show crosses its cutoff
 * DURING the wait. With the old frozen-NOW() check it would have been admitted.
 */
import pg from 'pg';
import { pool, withTransaction } from '../../src/infra/pool.js';
import { PgHoldRepository } from '../../src/adapters/postgres/PgHoldRepository.js';
import { Money } from '../../src/domain/money.js';
import { asSeatId, asShowId, asUserId } from '../../src/domain/ids.js';
import { randomUUID } from 'node:crypto';

const holds = new PgHoldRepository();
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d: string) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${n.padEnd(58)} ${d}`); ok ? pass++ : fail++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Non-null after setup; the finally block guards its own use.
let showId!: ReturnType<typeof asShowId>;
try {
const show = await pool.query<{ id: string }>(
  `INSERT INTO shows (movie_name,theatre_name,starts_at,base_price_paise)
   VALUES ('Clock Probe','Hall C', clock_timestamp() + interval '16 minutes', 20000) RETURNING id`);
showId = asShowId(show.rows[0]!.id);
const seat = await pool.query<{ id: string }>(
  `INSERT INTO seats (show_id,row_label,seat_number,seat_class)
   VALUES ($1,'A',1,'REGULAR') RETURNING id`, [showId]);
const seatId = asSeatId(seat.rows[0]!.id);

console.log('\nF-13 — cutoff crossed WHILE waiting on the seat lock (cutoff = 15 min)');
console.log('  show starts in 16 min, so the hold is admissible at transaction start');

// External transaction takes the seat lock and holds it.
const blocker = new pg.Client({ host:'/tmp', port:5432, user:'movies', password:'movies123', database:'movie_booking' });
await blocker.connect();
await blocker.query('BEGIN');
const bh = await blocker.query<{ id: string }>(
  `INSERT INTO seat_holds (show_id,user_id,status,amount_paise,expires_at,reservation_expires_at)
   VALUES ($1,gen_random_uuid(),'HELD',100, clock_timestamp()+interval '300 s', clock_timestamp()+interval '300 s') RETURNING id`, [showId]);
await blocker.query(`INSERT INTO seat_hold_items (hold_id,show_id,seat_id) VALUES ($1,$2,$3)`,
  [bh.rows[0]!.id, showId, seatId]);

// Start our hold; it will block on the seat lock.
const attempt = withTransaction((tx) => holds.createHold({
  showId, userId: asUserId(randomUUID()), seatIds: [seatId],
  amount: Money.fromPaise(20000), quoteJson: null, ttlSeconds: 120, cutoffMinutes: 15,
}, tx)).then(() => 'created').catch((e: { code?: string }) => e.code ?? 'ERR');

await sleep(400);
// While it waits, move the show inside its cutoff (simulating time passing).
await pool.query(`UPDATE shows SET starts_at = clock_timestamp() + interval '5 minutes' WHERE id=$1`, [showId]);
await sleep(300);
await blocker.query('ROLLBACK');     // release the lock; our transaction proceeds
await blocker.end();

const result = await attempt;
check('cutoff re-checked after lock acquisition', result === 'SHOW_NOT_BOOKABLE',
  `repo returned: ${result}`);

const created = await pool.query(`SELECT COUNT(*)::int n FROM seat_hold_items WHERE show_id=$1`, [showId]);
check('no claim leaked from the rejected transaction', created.rows[0].n === 0, `${created.rows[0].n} claim rows`);

// Control: same path, show comfortably open — must still succeed.
await pool.query(`UPDATE shows SET starts_at = clock_timestamp() + interval '2 hours' WHERE id=$1`, [showId]);
const ok = await withTransaction((tx) => holds.createHold({
  showId, userId: asUserId(randomUUID()), seatIds: [seatId],
  amount: Money.fromPaise(20000), quoteJson: null, ttlSeconds: 120, cutoffMinutes: 15,
}, tx)).then(() => 'created').catch((e: { code?: string }) => e.code ?? 'ERR');
check('control: open show still bookable', ok === 'created', `repo returned: ${ok}`);

} finally {
  // ALWAYS clean up. A fixture show left behind sorts first by starts_at and hijacks
  // every later test that reaches for shows[0].
  if (showId) {
    await pool.query(`DELETE FROM seat_hold_items WHERE show_id=$1`, [showId]).catch(() => {});
    await pool.query(`DELETE FROM payment_attempts WHERE hold_id IN (SELECT id FROM seat_holds WHERE show_id=$1)`, [showId]).catch(() => {});
    await pool.query(`DELETE FROM seat_holds WHERE show_id=$1`, [showId]).catch(() => {});
    await pool.query(`DELETE FROM shows WHERE id=$1`, [showId]).catch(() => {});
  }
}
console.log(`\n  ${pass} pass, ${fail} fail`);
await pool.end();
process.exit(fail ? 1 : 0);
