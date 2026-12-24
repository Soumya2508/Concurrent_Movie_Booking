import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

/**
 * DESTRUCTIVE, DEVELOPMENT ONLY. Drops every table.
 *
 * Deliberately awkward: it must be asked for by name AND carry --yes. No boot path,
 * no test helper and no docker compose command reaches this file, which is what makes
 * "an ordinary restart preserves data" a property of the system rather than a promise.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.argv.includes('--yes')) {
  console.error(
    'Refusing to drop the database.\n' +
      '  This permanently deletes every booking, reservation, payment attempt and\n' +
      '  ledger row. It cannot be undone.\n' +
      '  Re-run as:  npm run db:reset -- --yes',
  );
  await pool.end();
  process.exit(1);
}

const counts = await pool
  .query<Record<string, string>>(
    `SELECT (SELECT count(*) FROM bookings) AS bookings,
            (SELECT count(*) FROM payment_attempts) AS attempts`,
  )
  .catch(() => ({ rows: [null] }) as never);
if (counts.rows[0]) {
  console.log(`dropping: ${counts.rows[0].bookings} bookings, ${counts.rows[0].attempts} payment attempts`);
}

await pool.query(readFileSync(path.resolve(__dirname, '../../db/reset.sql'), 'utf8'));
console.log('✓ database dropped — run `npm run migrate && npm run seed` to rebuild');
await pool.end();
