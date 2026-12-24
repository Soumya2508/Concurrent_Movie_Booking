import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

/**
 * Applies db/schema.sql, which is idempotent and non-destructive. Safe to run on
 * every boot and safe to run twice. It never drops a table holding live data, so a
 * restart preserves bookings, reservations, payment attempts and ledger rows.
 *
 * To destroy data, run `npm run db:reset` — a separate, explicitly named operation.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const before = await pool
  .query<{ n: string }>(
    `SELECT count(*)::text AS n FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'bookings'`,
  )
  .then((r) => Number(r.rows[0]!.n) > 0);

// Row counts BEFORE, so the migration can prove it preserved what it found.
const census = async () =>
  before
    ? (
        await pool.query<Record<string, string>>(
          `SELECT (SELECT count(*) FROM bookings)         AS bookings,
                  (SELECT count(*) FROM seat_holds)       AS holds,
                  (SELECT count(*) FROM payment_attempts) AS attempts,
                  (SELECT count(*) FROM gateway_ledger)   AS ledger`,
        )
      ).rows[0]!
    : null;

const prior = await census();

await pool.query(readFileSync(path.resolve(__dirname, '../../db/schema.sql'), 'utf8'));

const now = await census();
console.log(before ? '✓ schema up to date (existing database preserved)' : '✓ schema created');
if (prior && now) {
  const kept = (k: string) => `${k}=${now[k]}${prior[k] === now[k] ? '' : ` (was ${prior[k]})`}`;
  console.log(`  ${['bookings', 'holds', 'attempts', 'ledger'].map(kept).join('  ')}`);
}
await pool.end();
