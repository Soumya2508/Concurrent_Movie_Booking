/**
 * GROUP B verification.
 *  1. Session timeouts are actually applied to pooled connections.
 *  2. A deliberately blocked request FAILS IN BOUNDED TIME instead of hanging.
 *  3. That failure is reported as 503 SERVICE_BUSY, not 409 (which would mean
 *     "someone has that seat" — a lie during a lock wait).
 */
import pg from 'pg';
const CFG={host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'};
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const t0=Date.now();const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const tx=await r.text();let v=null;try{v=tx?JSON.parse(tx):null}catch{v=tx}return{s:r.status,b:v,ms:Date.now()-t0}};
const U=()=>crypto.randomUUID();
let pass=0,fail=0;
const check=(n,ok,d)=>{console.log(`  ${ok?'PASS':'FAIL'}  ${n.padEnd(54)} ${d}`); ok?pass++:fail++;};

console.log('\n1. Session timeouts on POOLED connections (as the app sees them)');
const shown=(await j('GET','/api/lab/pg-settings')).b;
if(shown && shown.lock_timeout){
  check('lock_timeout set', shown.lock_timeout!=='0', shown.lock_timeout);
  check('statement_timeout set', shown.statement_timeout!=='0', shown.statement_timeout);
  check('idle_in_transaction_session_timeout set', shown.idle_in_transaction_session_timeout!=='0', shown.idle_in_transaction_session_timeout);
} else { console.log('  (no /api/lab/pg-settings endpoint; checking via a held lock instead)'); }

console.log('\n2. A blocked hold fails in BOUNDED time, as 503 not 409');
await j('POST','/api/lab/reset');
const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;
const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
const seat=seats[0].id;

// Hold the unique-index lock from outside the app and never commit.
const blocker=new pg.Client(CFG); await blocker.connect();
await blocker.query('BEGIN');
const h=await blocker.query(`INSERT INTO seat_holds (show_id,user_id,status,amount_paise,expires_at,reservation_expires_at)
  VALUES ($1,gen_random_uuid(),'HELD',100,clock_timestamp()+interval '300 s',clock_timestamp()+interval '300 s') RETURNING id`,[showId]);
await blocker.query(`INSERT INTO seat_hold_items (hold_id,show_id,seat_id) VALUES ($1,$2,$3)`,
  [h.rows[0].id, showId, seat]);
console.log('  (external transaction now holds the lock on that seat, uncommitted)');

const r=await j('POST','/api/holds',{showId,userId:U(),seatIds:[seat]});
check('request terminated (did not hang)', r.ms < 20000, `${r.ms}ms`);
check('bounded by lock_timeout (~5s)', r.ms >= 4000 && r.ms < 12000, `${r.ms}ms`);
check('reported as 503 SERVICE_BUSY, not 409', r.s===503 && r.b?.error==='SERVICE_BUSY',
  `HTTP ${r.s} ${r.b?.error} pg=${r.b?.pgCode??'-'}`);

await blocker.query('ROLLBACK'); await blocker.end();

console.log('\n3. Service still healthy afterwards (no leaked connections)');
const health=await j('GET','/health');
const stats=(await j('GET','/api/lab/stats')).b;
check('health ok', health.s===200, `HTTP ${health.s}`);
// Pool figures are process-wide, so they live under `global`, not beside the
// show-scoped inventory counts.
const pool=stats.global.pool;
check('pool not saturated', pool.queued===0, `size=${pool.size} idle=${pool.idle} queued=${pool.queued}`);
const after=await j('POST','/api/holds',{showId,userId:U(),seatIds:[seat]});
check('the seat is bookable once the blocker releases', after.s===201, `HTTP ${after.s}`);

console.log(`\n  ${pass} pass, ${fail} fail`);
process.exit(fail?1:0);
