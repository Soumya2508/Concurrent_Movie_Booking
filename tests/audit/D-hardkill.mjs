/**
 * Hard-kill recovery. Uses SIGKILL, not a thrown exception — a catch block does not
 * run when the process no longer exists, which is precisely what F-04 was about.
 *
 * D-3   kill after the gateway committed PROCESSING but before settlement
 * D-19  kill after refund_required_at commits but before the external refund
 * D-25  a PROCESSING gateway operation survives termination and still settles
 */
import { spawn } from 'node:child_process';
import pg from 'pg';
const db = new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0;
const ok=(id,n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${id.padEnd(5)} ${n.padEnd(52)} ${d}`); c?pass++:fail++;};

let child=null;
/**
 * NOTE ON KILLING. `npx tsx` spawns a process TREE; killing the npx parent leaves the
 * real server running, and an earlier version of this test did exactly that — the
 * "killed" server quietly finished the booking itself and the result looked like
 * recovery. Spawn the tsx binary directly, detached, and kill the whole process group.
 */
async function startServer(){
  child = spawn('./node_modules/.bin/tsx',['src/http/server.ts'],{
    cwd:process.cwd(), stdio:'ignore', detached:true,
    env:{...process.env, DB_HOST:'/tmp', DB_PORT:'5432', DB_USER:'movies', DB_PASSWORD:'movies123',
         DB_NAME:'movie_booking', REDIS_HOST:'127.0.0.1', REDIS_PORT:'6379', SHEDDER:'noop', PORT:'3000',
         RECONCILE_INTERVAL_MS:'999999', SWEEP_INTERVAL_MS:'999999'}});  // no background help
  for(let i=0;i<60;i++){ try{ const r=await fetch(B+'/health'); if(r.ok) return; }catch{} await sleep(400); }
  throw new Error('server did not start');
}
function hardKill(){
  if(!child) return;
  try { process.kill(-child.pid,'SIGKILL'); } catch { try { process.kill(child.pid,'SIGKILL'); } catch {} }
  child=null;
}
/** Verify the kill actually worked before asserting anything about recovery. */
async function serverIsDown(){
  for(let i=0;i<10;i++){
    try { await fetch(B+'/health',{signal:AbortSignal.timeout(300)}); } catch { return true; }
    await sleep(200);
  }
  return false;
}
const ledger=async()=>{
  const r=await db.query(`SELECT state, COUNT(*)::int n, COALESCE(SUM(captured_paise),0)::int cap FROM gateway_ledger GROUP BY state`);
  const g=s=>r.rows.find(x=>x.state===s);
  return {charged:g('CHARGED')?.n??0, refunded:g('REFUNDED')?.n??0, processing:g('PROCESSING')?.n??0,
          declined:g('DECLINED')?.n??0, net:g('CHARGED')?.cap??0};
};
const bookings=async()=>(await db.query(`SELECT COUNT(*)::int n FROM bookings`)).rows[0].n;

console.log('\n── Hard-kill recovery (SIGKILL) ────────────────────────────────────────────');
await startServer();
const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;

// ── D-3 / D-25: kill between PROCESSING and settlement ────────────────────
{
  await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{declineRate:0,lostResponseRate:0,minLatencyMs:4000,maxLatencyMs:4200,gatewayUnavailable:false});
  const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const u=U();
  const h=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id],ttlSeconds:600});
  const holdId=h.b.holdId, price=h.b.amountPaise;

  j('POST',`/api/holds/${holdId}/pay`,{userId:u}).catch(()=>{});   // fire, do not await
  await sleep(900);                                                 // PROCESSING is committed
  const mid=await ledger();
  ok('D-25','gateway PROCESSING is durable before the kill', mid.processing===1, `processing=${mid.processing}`);

  hardKill();
  const down=await serverIsDown();
  ok('D-3','the server is genuinely dead (kill verified)', down, down?'health unreachable':'STILL SERVING — kill failed');
  await sleep(4500);     // settle_at passes while NOTHING is running
  const afterKill=await ledger();
  const attAfterKill=(await db.query(`SELECT status FROM payment_attempts WHERE hold_id=$1`,[holdId])).rows[0];
  ok('D-25','attempt stays unresolved across the kill', attAfterKill?.status==='INITIATED',
     `gateway=${JSON.stringify({p:afterKill.processing,c:afterKill.charged})} attempt=${attAfterKill?.status}`);

  await startServer();                                              // new process, no memory of it
  const rep=await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
  const fin=await ledger();
  const att=(await db.query(`SELECT status, captured_paise FROM payment_attempts WHERE hold_id=$1`,[holdId])).rows[0];
  ok('D-3','interrupted charge settles without the original worker',
     fin.processing===0&&(fin.charged===1||fin.declined===1), `processing=${fin.processing} charged=${fin.charged} declined=${fin.declined}`);
  ok('D-3','reconciler confirms the booking it paid for',
     fin.charged===1&&await bookings()===1&&fin.net===price,
     `bookings=${await bookings()} net=${fin.net} expected=${price} report=${JSON.stringify(rep.b)}`);
  ok('D-3','never charged twice', fin.charged+fin.refunded<=1, `charges=${fin.charged} refunds=${fin.refunded}`);
}

// ── D-19: kill after refund_required_at commits, before the external refund ──
{
  await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{declineRate:0,lostResponseRate:0,minLatencyMs:5,maxLatencyMs:15});
  const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const u=U();
  const h=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id],ttlSeconds:600});
  const holdId=h.b.holdId;

  // Drive to a captured-but-uncompensated state, then simulate the crash window by
  // committing the decision and killing before the refund call.
  await db.query(`UPDATE seat_holds SET status='PAYMENT_PENDING' WHERE id=$1`,[holdId]);
  const ref=`pay_${holdId}_1`;
  await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise,captured_paise,refund_required_at,refund_reason)
     VALUES ($1,$2,1,'SUCCEEDED',$3,$3,clock_timestamp(),'reservation no longer confirmable')`,[holdId,ref,h.b.amountPaise]);
  await db.query(`INSERT INTO gateway_ledger (provider_ref,state,amount_paise,captured_paise,settled_at)
     VALUES ($1,'CHARGED',$2,$2,clock_timestamp())`,[ref,h.b.amountPaise]);

  hardKill(); await serverIsDown(); await startServer();

  const before=await ledger();
  ok('D-19','outstanding compensation survives the kill', before.charged===1&&before.refunded===0,
     `charged=${before.charged} refunded=${before.refunded}`);

  const rep=await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
  const fin=await ledger();
  const att=(await db.query(`SELECT refunded_at IS NOT NULL done FROM payment_attempts WHERE hold_id=$1`,[holdId])).rows[0];
  ok('D-19','reconciler completes the refund after restart',
     fin.refunded===1&&fin.net===0&&att?.done===true,
     `refunds=${fin.refunded} net=${fin.net} recorded=${att?.done} report=${JSON.stringify(rep.b)}`);
  ok('D-22','unresolved refund was discoverable by reconciliation', (rep.b?.scanned??0)>=1, `scanned=${rep.b?.scanned}`);

  // D-20: refunding again must not double-refund.
  const again=await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
  const fin2=await ledger();
  ok('D-20','repeat reconciliation does not double-refund', fin2.refunded===1, `refunds=${fin2.refunded}`);
}

hardKill();
console.log(`\n  ${pass} pass, ${fail} fail`);
await db.end();
process.exit(fail?1:0);
