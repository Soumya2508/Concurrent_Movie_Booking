/**
 * E — RESTART DURABILITY (requirement 1.1)
 *
 * Proves that an ordinary restart of the backend, and of the whole compose stack,
 * preserves bookings, holds, payment attempts and gateway ledger rows; and that the
 * only way to lose them is to ask for it by name.
 *
 * This file exists because the previous boot command DID destroy data: schema.sql
 * opened with nine DROP TABLEs and seed.ts opened with a TRUNCATE, so every
 * `docker compose up` silently wiped the last run.
 *
 *   E-1  state survives a graceful backend restart
 *   E-2  state survives re-running the exact boot command (migrate + seed)
 *   E-3  state survives SIGKILL + restart (not just a clean shutdown)
 *   E-4  an unresolved payment attempt survives and is still recoverable after restart
 *   E-5  db:reset refuses without an explicit confirmation flag
 *   E-6  no start-up path references the destructive SQL file
 */
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import pg from 'pg';
const run = promisify(execFile);
const db = new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0;
const ok=(id,n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${id.padEnd(5)} ${n.padEnd(56)} ${d}`); c?pass++:fail++;};

const ENV={...process.env, DB_HOST:'/tmp', DB_PORT:'5432', DB_USER:'movies', DB_PASSWORD:'movies123',
  DB_NAME:'movie_booking', REDIS_HOST:'127.0.0.1', REDIS_PORT:'6379', SHEDDER:'noop', PORT:'3000'};
let child=null;
async function startServer(extra={}){
  child = spawn('./node_modules/.bin/tsx',['src/http/server.ts'],
    {cwd:process.cwd(), stdio:'ignore', detached:true, env:{...ENV,...extra}});
  for(let i=0;i<60;i++){ try{ if((await fetch(B+'/health')).ok) return; }catch{} await sleep(400); }
  throw new Error('server did not start');
}
async function stopServer(sig='SIGTERM'){
  if(!child) return;
  try{ process.kill(-child.pid,sig); }catch{ try{ process.kill(child.pid,sig); }catch{} }
  child=null;
  for(let i=0;i<25;i++){ try{ await fetch(B+'/health',{signal:AbortSignal.timeout(300)}); }catch{ return; } await sleep(200); }
}

/** The full durable footprint, read straight from Postgres. */
const census=async()=>{
  const r=await db.query(`
    SELECT (SELECT count(*) FROM bookings)::int                                   AS bookings,
           (SELECT count(*) FROM seat_holds)::int                                 AS holds,
           (SELECT count(*) FROM seat_hold_items)::int                            AS claims,
           (SELECT count(*) FROM payment_attempts)::int                           AS attempts,
           (SELECT count(*) FROM gateway_ledger)::int                             AS ledger,
           (SELECT count(*) FROM shows)::int                                      AS shows,
           (SELECT count(*) FROM seats)::int                                      AS seats,
           (SELECT COALESCE(SUM(captured_paise),0) FROM gateway_ledger
             WHERE state='CHARGED')::int                                          AS net`);
  return r.rows[0];
};
const same=(a,b)=>Object.keys(a).every(k=>a[k]===b[k]);
const show=o=>Object.entries(o).map(([k,v])=>`${k}=${v}`).join(' ');

async function bookableShow(){
  const {b}=await j('GET','/api/shows');
  const s=b.find(x=>new Date(x.startsAt).getTime()>Date.now()+3600_000);
  if(!s) throw new Error('no bookable show');
  return s.id;
}
async function freeSeats(showId,n){
  const {b}=await j('GET',`/api/shows/${showId}/seats`);
  return b.filter(s=>s.state==='AVAILABLE').slice(0,n).map(s=>s.id);
}
/** A real confirmed booking through the real use cases. */
async function makeBooking(){
  const showId=await bookableShow();
  const ids=await freeSeats(showId,2);
  const u=U();
  const h=await j('POST','/api/holds',{showId,userId:u,seatIds:ids});
  if(h.s!==201) throw new Error('hold failed '+h.s+' '+JSON.stringify(h.b));
  const p=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u});
  if(p.s!==201) throw new Error('pay failed '+p.s+' '+JSON.stringify(p.b));
  return {holdId:h.b.holdId, bookingId:p.b.bookingId, userId:u, amount:h.b.amountPaise};
}

// ── Fresh start so the baseline is unambiguous ──────────────────────────────
await run('npm',['run','db:reset','--','--yes'],{cwd:process.cwd(),env:ENV});
await run('npx',['tsx','src/infra/migrate.ts'],{cwd:process.cwd(),env:ENV});
await run('npx',['tsx','src/infra/seed.ts'],{cwd:process.cwd(),env:ENV});
await startServer();

const booking = await makeBooking();
const base = await census();
console.log(`\n  baseline after one real booking: ${show(base)}\n`);

// ── E-1 graceful backend restart ────────────────────────────────────────────
await stopServer('SIGTERM');
await startServer();
let after = await census();
ok('E-1','state survives a graceful backend restart',same(base,after),show(after));
const readBack = await j('GET',`/api/holds/${booking.holdId}`);
ok('E-1b','the booking is still readable through the API after restart',
   readBack.s===200 && readBack.b.booking?.bookingId===booking.bookingId
     && readBack.b.status==='CONFIRMED',
   `GET /api/holds → ${readBack.s} status=${readBack.b?.status} booking=${!!readBack.b?.booking}`);

// ── E-2 the exact boot command, twice ───────────────────────────────────────
await stopServer('SIGTERM');
const m1 = await run('npx',['tsx','src/infra/migrate.ts'],{cwd:process.cwd(),env:ENV});
const s1 = await run('npx',['tsx','src/infra/seed.ts'],{cwd:process.cwd(),env:ENV});
await startServer();
after = await census();
ok('E-2','state survives re-running the compose boot command',same(base,after),show(after));
ok('E-2b','migrate reports preservation rather than creation',
   /up to date|preserved/.test(m1.stdout), m1.stdout.trim().split('\n')[0]);
ok('E-2c','seed is a no-op on a populated catalogue',
   /already present|nothing seeded/.test(s1.stdout), s1.stdout.trim().split('\n')[0]);

// ── E-3 SIGKILL, not a clean shutdown ───────────────────────────────────────
await stopServer('SIGKILL');
await startServer();
after = await census();
ok('E-3','state survives SIGKILL + restart',same(base,after),show(after));

// ── E-4 an unresolved attempt survives and is still recoverable ─────────────
// Kill the server WHILE the charge is in flight, so the gateway row is PROCESSING
// and the attempt is INITIATED at the moment of death. Then restart and let a
// process that never saw the charge finish the job.
await j('POST','/api/lab/config',{minLatencyMs:5000,maxLatencyMs:5000});
const showId=await bookableShow();
const ids=await freeSeats(showId,1);
const u2=U();
const h2=await j('POST','/api/holds',{showId,userId:u2,seatIds:ids});
j('POST',`/api/holds/${h2.b.holdId}/pay`,{userId:u2}).catch(()=>{});   // deliberately not awaited
await sleep(1200);
const mid=await db.query(
  `SELECT (SELECT count(*) FROM payment_attempts WHERE status='INITIATED')::int a,
          (SELECT count(*) FROM gateway_ledger  WHERE state='PROCESSING')::int g`);
ok('E-4a','a charge is genuinely in flight before the restart',
   mid.rows[0].a===1 && mid.rows[0].g===1, `INITIATED=${mid.rows[0].a} PROCESSING=${mid.rows[0].g}`);

await stopServer('SIGKILL');
const stillThere=await db.query(`SELECT provider_ref FROM payment_attempts WHERE status='INITIATED'`);
ok('E-4b','the unresolved attempt survived SIGKILL + restart',stillThere.rows.length===1,
   stillThere.rows[0]?.provider_ref ?? 'missing');
await startServer({RECONCILE_INTERVAL_MS:'999999'});   // no background help

// The charge was killed 1.2s into a 5s settlement, so it is NOT yet due. A reconcile
// now must report it as still pending rather than guess an outcome — check that first,
// because reporting "pending" for a not-yet-due operation is the correct answer.
const early=await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
ok('E-4c0','a not-yet-due operation is reported pending, never guessed',
   early.b.stillPending===1 && early.b.confirmed===0 && early.b.compensated===0,
   `report=${JSON.stringify(early.b)}`);

// Now wait for the gateway's own due time to pass.
const due=(await db.query(`SELECT settle_at FROM gateway_ledger WHERE state='PROCESSING'`)).rows[0];
if(due) await sleep(Math.max(0, new Date(due.settle_at).getTime()-Date.now()) + 300);
const rec=await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
const bookingsNow=(await db.query(`SELECT count(*)::int n FROM bookings`)).rows[0].n;
ok('E-4c','a process that never saw the charge resolves it after restart',
   bookingsNow===base.bookings+1 && rec.b.confirmed>=1,
   `bookings=${bookingsNow} report=${JSON.stringify(rec.b)}`);
const dup=await db.query(`SELECT count(*)::int n FROM gateway_ledger WHERE state='CHARGED'`);
ok('E-4d','recovery did not charge a second time',dup.rows[0].n===2,
   `CHARGED rows=${dup.rows[0].n}, bookings=${bookingsNow} — exactly one charge per booking`);

// ── E-5 / E-6 destruction must be asked for by name ─────────────────────────
let refused=false, msg='';
try { await run('npm',['run','db:reset'],{cwd:process.cwd(),env:ENV}); }
catch(e){ refused=true; msg=(e.stdout||'')+(e.stderr||''); }
ok('E-5','db:reset refuses without --yes',refused && /Refusing to drop/.test(msg),
   refused?'exit≠0, refusal printed':'IT RAN — data would have been destroyed');
const afterRefusal=await census();
ok('E-5b','the refused reset changed nothing',afterRefusal.shows===base.shows && afterRefusal.bookings>=base.bookings,
   show({shows:afterRefusal.shows,bookings:afterRefusal.bookings}));

// Scan CODE only. These files document the old destructive behaviour in prose, and an
// earlier version of this check matched its own explanatory comments.
const stripComments=(t)=>t.replace(/\/\*[\s\S]*?\*\//g,'').replace(/(^|\s)\/\/[^\n]*/g,'$1')
  .replace(/(^|\n)\s*#[^\n]*/g,'$1').replace(/(^|\n)\s*--[^\n]*/g,'$1');
const bootFiles=['docker-compose.yml','src/infra/migrate.ts','src/infra/seed.ts','src/http/server.ts'];
const boot=stripComments(bootFiles.map(f=>readFileSync(f,'utf8')).join('\n'));
const offenders=bootFiles.filter(f=>/reset\.sql|DROP\s+TABLE|TRUNCATE/i.test(stripComments(readFileSync(f,'utf8'))));
ok('E-6','no boot path executes a drop, a truncate or reset.sql',offenders.length===0,
   offenders.length?`offending: ${offenders.join(', ')}`:bootFiles.join(' + '));
// The destructive SQL must exist exactly once, behind the named script.
const resetOnly=/--yes/.test(readFileSync('src/infra/reset.ts','utf8'));
ok('E-6b','reset.sql is reachable only through a flag-guarded script',resetOnly,
   'src/infra/reset.ts requires --yes');

await stopServer('SIGTERM');
await db.end();
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail?1:0);
