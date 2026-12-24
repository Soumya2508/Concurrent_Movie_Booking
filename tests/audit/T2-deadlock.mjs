import pg from 'pg';
const { Client } = pg;
const CFG = { host:'/tmp', port:5432, user:'movies', password:'movies123', database:'movie_booking' };
const conn = async () => { const c=new Client(CFG); await c.connect(); await c.query(`SET lock_timeout='800ms'`); return c; };

const root = new Client(CFG); await root.connect();
const { rows:[show] } = await root.query(`SELECT id FROM shows LIMIT 1`);
const { rows:seats } = await root.query(
  `SELECT id FROM seats WHERE show_id=$1 ORDER BY row_label, seat_number LIMIT 3`, [show.id]);
const ids = seats.map(s=>s.id);

const STMT = `INSERT INTO seat_hold_items (hold_id, show_id, seat_id)
              SELECT $1, $2, s FROM unnest($3::uuid[]) AS s`;

const mkHold = async (c) => (await c.query(
  `INSERT INTO seat_holds (show_id,user_id,status,amount_paise,expires_at,reservation_expires_at)
   VALUES ($1, gen_random_uuid(), 'HELD', 100, clock_timestamp()+interval '120 s', clock_timestamp()+interval '120 s') RETURNING id`,
  [show.id])).rows[0].id;

/** Both transactions HOLD their locks until BOTH inserts have settled.
 *  lock_timeout guarantees the loser fails rather than hanging forever. */
async function trial(arrs) {
  await root.query(`TRUNCATE seat_hold_items, seat_holds CASCADE`);
  const cs = await Promise.all(arrs.map(() => conn()));
  await Promise.all(cs.map(c => c.query('BEGIN')));
  const hs = await Promise.all(cs.map(c => mkHold(c)));

  const r = await Promise.all(cs.map((c,i) =>
    c.query(STMT, [hs[i], show.id, arrs[i]]).then(()=>'ok').catch(e=>e.code ?? 'ERR')));

  await Promise.all(cs.map(c => c.query('ROLLBACK').catch(()=>{})));
  await Promise.all(cs.map(c => c.end()));
  return r;
}

async function suite(label, arrs, trials) {
  const tally = {};
  for (let i=0;i<trials;i++) for (const c of await trial(arrs)) tally[c]=(tally[c]??0)+1;
  console.log(`${label}\n   ${JSON.stringify(tally)}`);
}

const [A1,A2,A3] = ids;
console.log('\n=== 2 transactions, overlapping 2-seat sets ===');
await suite('REVERSED order  [A1,A2] vs [A2,A1]', [[A1,A2],[A2,A1]], 25);
await suite('SORTED order    [A1,A2] vs [A1,A2]', [[A1,A2].sort(),[A1,A2].sort()], 25);

console.log('\n=== 3 transactions, cyclic overlap (A-B, B-C, C-A) ===');
await suite('UNSORTED cycle', [[A1,A2],[A2,A3],[A3,A1]], 25);
await suite('SORTED cycle  ', [[A1,A2].sort(),[A2,A3].sort(),[A3,A1].sort()], 25);

await root.end();
console.log('\nlegend: ok=succeeded  23505=unique_violation(clean 409)  40P01=deadlock_detected  55P03=lock_timeout');
