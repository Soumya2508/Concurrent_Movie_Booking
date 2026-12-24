/**
 * H — REDIS AS A GENUINELY OPTIONAL COMPONENT (requirement 2)
 *
 * Swapping to the no-op adapter is NOT a Redis failure — it is a configuration change
 * made by a cooperative process. This suite stops the real redis-server process and
 * keeps booking. If losing Redis changed any outcome, it would not be a load shedder.
 *
 *   H-1  the default configuration opens no Redis connection at all
 *   H-2  with Redis enabled, bookings still succeed (baseline)
 *   H-3  Redis KILLED mid-flight: bookings continue, correctness unchanged
 *   H-4  one seat contested by many while Redis is dead: exactly one winner
 *   H-5  Redis restarted: the shedder resumes without intervention
 *   H-6  a stale shed key never blocks a seat that Postgres says is free
 *   H-7  measured benefit, stated honestly
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
const run=promisify(execFile);
const db=new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b)=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0;
const ok=(id,n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${id.padEnd(4)} ${n.padEnd(56)} ${d}`); c?pass++:fail++;};

const redisUp   =async()=>{ try{ const r=await run('redis-cli',['ping']); return r.stdout.trim()==='PONG'; }catch{ return false; } };
const killRedis =async()=>{ try{ await run('pkill',['-9','-f','redis-server']); }catch{} 
                            for(let i=0;i<20;i++){ if(!await redisUp()) return true; await sleep(200);} return false; };
const startRedis=async()=>{ try{ await run('redis-server',['--daemonize','yes','--save','','--appendonly','no']); }catch{}
                            for(let i=0;i<30;i++){ if(await redisUp()) return true; await sleep(200);} return false; };

async function freeSeats(n){
  const {b:shows}=await j('GET','/api/shows');
  const show=shows.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3);
  const {b:seats}=await j('GET',`/api/shows/${show.id}/seats`);
  return {showId:show.id, seats:seats.filter(s=>s.state==='AVAILABLE').slice(0,n)};
}
async function bookOne(){
  const {showId,seats}=await freeSeats(1);
  if(!seats.length) return {s:0};
  const u=U();
  const h=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id]});
  if(h.s!==201) return {s:h.s};
  return await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u});
}
const bookings=async()=>(await db.query('SELECT COUNT(*)::int n FROM bookings')).rows[0].n;
const hardViolations=async()=>{
  const {b}=await j('GET','/api/lab/invariants?recoverySlaSeconds=30');
  return {allOk:b.allOk, bad:b.results.filter(r=>!r.ok).map(r=>`${r.id}=${r.violations}`).join(' ')};
};

// ── H-1 default configuration touches no Redis ──────────────────────────────
// The server under test is started with SHEDDER=redis, so this is checked against the
// shipped default separately: a fresh process with no SHEDDER set must stay away.
{
  const out=await run('node',['--input-type=module','-e',`
    process.env.SHEDDER='';delete process.env.SHEDDER;
    process.env.DB_HOST='/tmp';process.env.DB_PORT='5432';process.env.DB_USER='movies';
    process.env.DB_PASSWORD='movies123';process.env.DB_NAME='movie_booking';
    const {config}=await import('./src/infra/config.ts');
    const {redisEverUsed}=await import('./src/adapters/redis/RedisShedder.ts');
    const {container}=await import('./src/http/container.ts');
    console.log(JSON.stringify({shedder:config.shedder,name:container.shedder.name,used:redisEverUsed()}));
    process.exit(0);`],
    {cwd:process.cwd(), env:{...process.env, NODE_OPTIONS:'--import tsx'}}).catch(e=>({stdout:e.stdout||'',stderr:e.stderr||''}));
  const line=(out.stdout||'').trim().split('\n').filter(l=>l.startsWith('{')).pop();
  const r=line?JSON.parse(line):null;
  ok('H-1','the default configuration opens no Redis connection',
     !!r && r.shedder==='noop' && r.name==='noop' && r.used===false,
     r?`SHEDDER default=${r.shedder} adapter=${r.name} connectionOpened=${r.used}`:`could not probe: ${(out.stderr||'').slice(0,120)}`);
}

// ── H-2 baseline with Redis enabled ─────────────────────────────────────────
await j('POST','/api/lab/reset');
await j('POST','/api/lab/config',{shedder:'redis'});
ok('H-2','with Redis enabled, a booking succeeds',(await bookOne()).s===201 && await bookings()>=1,
   `redis=${await redisUp()?'up':'down'} bookings=${await bookings()}`);

// ── H-3 kill the real server process ────────────────────────────────────────
const killed=await killRedis();
await sleep(600);                                  // let ioredis notice
const afterKill=await bookOne();
const v3=await hardViolations();
ok('H-3','Redis killed mid-flight: bookings continue, nothing violated',
   killed && afterKill.s===201 && v3.allOk,
   `redisKilled=${killed} pay=${afterKill.s} allOk=${v3.allOk} ${v3.bad}`);

// ── H-4 contention for ONE seat while Redis is dead ─────────────────────────
{
  const {showId,seats}=await freeSeats(1);
  const N=40;
  const res=await Promise.all(Array.from({length:N},()=>{
    const u=U();
    return j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id]});
  }));
  const won=res.filter(r=>r.s===201).length;
  const conflict=res.filter(r=>r.s===409).length;
  const errors=res.filter(r=>r.s>=500).length;
  ok('H-4','one seat, 40 racers, Redis dead: exactly one winner',
     won===1 && errors===0 && conflict===N-1,
     `winners=${won} conflicts=${conflict} 5xx=${errors} (Postgres alone is the authority)`);
}

// ── H-5 restart ─────────────────────────────────────────────────────────────
const restarted=await startRedis();
await sleep(1500);                                 // ioredis retryStrategy reconnects
const afterRestart=await bookOne();
const {b:cfg}=await j('GET','/api/lab/config');
ok('H-5','Redis restarted: the shedder resumes with no intervention',
   restarted && afterRestart.s===201 && cfg.redisDown===false,
   `restarted=${restarted} pay=${afterRestart.s} redisDown=${cfg.redisDown}`);

// ── H-6 a stale shed key must never block a free seat ───────────────────────
{
  const {showId,seats}=await freeSeats(1);
  // Plant a shed key for a seat Postgres considers free, as an abandoned claim would.
  await run('redis-cli',['SET',`shed:${showId}:${seats[0].id}`,'ghost','PX','4000']);
  const u=U();
  const first=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id]});
  // Measure BEFORE the retry: the retry itself legitimately creates a claim, and an
  // earlier version of this check read the count afterwards and blamed the shedder.
  const claimed=(await db.query(
    `SELECT COUNT(*)::int n FROM seat_hold_items WHERE seat_id=$1`,[seats[0].id])).rows[0].n;
  await sleep(4200);                               // key expires
  const after=await j('POST','/api/holds',{showId,userId:U(),seatIds:[seats[0].id]});
  // F-16: the shedder refuses ADMISSION; it does not know the seat is taken. Reporting
  // 409 SEATS_UNAVAILABLE for a seat Postgres considers free is a lie, and this seat is
  // provably free — nothing holds it in the database.
  ok('H-6','a shed rejection is 503 + Retry-After, never a false 409',
     first.s===503 && first.b?.error==='SERVICE_BUSY' && claimed===0 && after.s===201,
     `whileKeyHeld=${first.s} ${first.b?.error} dbClaims=${claimed} afterExpiry=${after.s}`);
}

// ── H-7 measured benefit ────────────────────────────────────────────────────
{
  const measure=async(mode)=>{
    await j('POST','/api/lab/reset');
    await j('POST','/api/lab/config',{shedder:mode});
    const {showId,seats}=await freeSeats(1);
    const t0=performance.now();
    const res=await Promise.all(Array.from({length:60},()=>
      j('POST','/api/holds',{showId,userId:U(),seatIds:[seats[0].id]})));
    return {ms:Math.round(performance.now()-t0),
            winners:res.filter(r=>r.s===201).length,
            shed:res.filter(r=>r.s===503).length,
            conflict:res.filter(r=>r.s===409).length,
            // 503 SERVICE_BUSY is a deliberate admission decision, NOT a server error.
            errors:res.filter(r=>r.s>=500 && r.s!==503).length};
  };
  const noop=await measure('noop'), redis=await measure('redis');
  const delta=noop.ms?Math.round((noop.ms-redis.ms)/noop.ms*100):0;
  ok('H-7','both modes are correct; the difference is throughput and error shape',
     noop.winners===1 && redis.winners===1 && !noop.errors && !redis.errors,
     `60-way: postgres-only ${noop.ms}ms (409s=${noop.conflict}, shed=${noop.shed}) | ` +
     `shedder ${redis.ms}ms (409s=${redis.conflict}, shed=${redis.shed}) | ${delta>0?'-':'+'}${Math.abs(delta)}%`);
}

await j('POST','/api/lab/config',{shedder:'noop'});
await db.end();
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail?1:0);
