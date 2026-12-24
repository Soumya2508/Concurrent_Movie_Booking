/**
 * G — the five Group D scenarios that had NO executable test (requirement 1.2)
 *
 * The earlier report of "D-suite 12/12" counted tests in a file, not coverage of
 * D-1..D-26. D-8, D-9, D-10, D-21 and D-24 were specified and never exercised.
 *
 *   D-8   reconciler racing an in-flight confirm      -> one booking, one charge
 *   D-9   two reconcilers running concurrently        -> no double effect
 *   D-10  refund takes effect, response lost          -> exactly one refund, net 0
 *   D-21  capture recovered before reservation expiry -> booking WITHOUT a client retry
 *   D-24  payment waits on a lock across expiry       -> compensation, never confirmation
 */
import pg from 'pg';
const C=()=>new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
const db=C(); await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b)=>{const r=await fetch(B+p,{method:'POST'===m?'POST':m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0;
const ok=(id,n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${id.padEnd(5)} ${n.padEnd(54)} ${d}`); c?pass++:fail++;};

const ledger=async()=>{
  const r=await db.query(`SELECT state, COUNT(*)::int n, COALESCE(SUM(captured_paise),0)::int cap
                            FROM gateway_ledger GROUP BY state`);
  const g=s=>r.rows.find(x=>x.state===s);
  return {charged:g('CHARGED')?.n??0, refunded:g('REFUNDED')?.n??0,
          processing:g('PROCESSING')?.n??0, declined:g('DECLINED')?.n??0,
          net:(g('CHARGED')?.cap??0)};
};
const count=async(q,p=[])=>(await db.query(q,p)).rows[0].n;
const bookings=()=>count(`SELECT COUNT(*)::int n FROM bookings`);
const attempts=()=>count(`SELECT COUNT(*)::int n FROM payment_attempts`);

async function freshHold(ttl){
  const {b:shows}=await j('GET','/api/shows');
  const show=shows.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3);
  const {b:seats}=await j('GET',`/api/shows/${show.id}/seats`);
  const seat=seats.find(s=>s.state==='AVAILABLE');
  const u=U();
  const body={showId:show.id,userId:u,seatIds:[seat.id]};
  if(ttl) body.ttlSeconds=ttl;
  const h=await j('POST','/api/holds',body);
  if(h.s!==201) throw new Error(`hold failed ${h.s} ${JSON.stringify(h.b)}`);
  return {...h.b, userId:u, showId:show.id, seatId:seat.id};
}
const reset=async()=>{ await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{declineRate:0,lostResponseRate:0,refundLostResponseRate:0,
    minLatencyMs:20,maxLatencyMs:80,gatewayUnavailable:false}); };

// ── D-8 reconciler racing an in-flight confirm ──────────────────────────────
// The charge is slow, so the HTTP worker is inside its resolve while a reconcile runs.
await reset();
await j('POST','/api/lab/config',{minLatencyMs:1200,maxLatencyMs:1200});
{
  const h=await freshHold();
  const pay=j('POST',`/api/holds/${h.holdId}/pay`,{userId:h.userId});
  await sleep(300);
  // Hammer reconciliation while the worker is mid-charge.
  const recs=await Promise.all([0,0,0,0].map(()=>j('POST','/api/lab/reconcile?staleAfterSeconds=0')));
  const p=await pay;
  await sleep(1500);
  await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
  const L=await ledger();
  ok('D-8','reconciler racing an in-flight confirm',
     await bookings()===1 && L.charged===1 && L.refunded===0 && await attempts()===1,
     `pay=${p.s} bookings=${await bookings()} charged=${L.charged} refunds=${L.refunded} attempts=${await attempts()}`);
}

// ── D-9 two reconcilers concurrently ────────────────────────────────────────
await reset();
// A slow charge leaves the attempt INITIATED and the ledger PROCESSING for a real
// window. An earlier version used only lostResponseRate and the HTTP worker recovered
// in-process, so the reconcilers raced NOTHING and the test passed vacuously — the
// premise is asserted below before the race is run.
await j('POST','/api/lab/config',{minLatencyMs:2500,maxLatencyMs:2500});
{
  const h=await freshHold();
  const pay=j('POST',`/api/holds/${h.holdId}/pay`,{userId:h.userId}).catch(()=>({s:0}));
  await sleep(600);
  const unresolvedBefore=await count(`SELECT COUNT(*)::int n FROM payment_attempts WHERE status='INITIATED'`);
  const processingBefore=await count(`SELECT COUNT(*)::int n FROM gateway_ledger WHERE state='PROCESSING'`);
  await sleep(2200);                                 // settle_at now in the past
  const recs=await Promise.all(Array.from({length:6},()=>j('POST','/api/lab/reconcile?staleAfterSeconds=0')));
  const p=await pay;
  await sleep(300);
  const L=await ledger();
  const confirmed=recs.reduce((n,r)=>n+(r.b?.confirmed??0),0);
  ok('D-9','six concurrent reconcilers produce one booking and one charge',
     unresolvedBefore===1 && processingBefore===1 &&
     await bookings()===1 && L.charged===1 && L.refunded===0 && await attempts()===1 && confirmed<=1,
     `premise: INITIATED=${unresolvedBefore} PROCESSING=${processingBefore} | ` +
     `bookings=${await bookings()} charged=${L.charged} attempts=${await attempts()} sum(confirmed)=${confirmed} pay=${p.s}`);
}

// ── D-10 refund takes effect, response is lost ──────────────────────────────
// Force compensation by letting the reservation die under a captured payment, then make
// the refund throw AFTER it has taken effect. A naive retry would refund twice.
await reset();
await j('POST','/api/lab/config',{lostResponseRate:1,refundLostResponseRate:1,minLatencyMs:20,maxLatencyMs:40});
// NOTE: a plain short ttlSeconds does NOT work here — starting a payment extends the
// active deadline by the payment window, so the reservation is still alive when the
// charge lands. The deadline has to be killed WHILE the charge is in flight, which is
// how D-2 constructs the same situation.
{
  const h=await freshHold();
  await j('POST','/api/lab/config',{minLatencyMs:600,maxLatencyMs:650});
  const pay=j('POST',`/api/holds/${h.holdId}/pay`,{userId:h.userId}).catch(()=>({s:0}));
  await sleep(150);
  await db.query(`UPDATE seat_holds SET expires_at=clock_timestamp()-interval '1 s' WHERE id=$1`,[h.holdId]);
  const p=await pay;
  // The compensation decision is committed; the refund threw after taking effect.
  const decided=await count(`SELECT COUNT(*)::int n FROM payment_attempts WHERE refund_required_at IS NOT NULL`);
  for (let i=0;i<5;i++){ await j('POST','/api/lab/reconcile?staleAfterSeconds=0'); await sleep(150); }
  const L=await ledger();
  const refundedRows=await count(`SELECT COUNT(*)::int n FROM payment_attempts WHERE refunded_at IS NOT NULL`);
  ok('D-10','refund effect survives a lost response; never refunded twice',
     decided===1 && L.refunded===1 && L.net===0 && await bookings()===0 && refundedRows===1,
     `pay=${p.s} compensationDecided=${decided} refunded=${L.refunded} net=${L.net} ` +
     `bookings=${await bookings()} recordedLocally=${refundedRows}`);
}

// ── D-21 recovery before reservation expiry, with NO client retry ───────────
// The client makes exactly ONE HTTP call for the whole lifecycle. Requirement 1.6.
await reset();
await j('POST','/api/lab/config',{lostResponseRate:1,minLatencyMs:20,maxLatencyMs:40});
{
  const h=await freshHold(120);                     // comfortably inside its window
  let clientCalls=0;
  clientCalls++; const only=await j('POST',`/api/holds/${h.holdId}/pay`,{userId:h.userId});
  const bookedImmediately=await bookings();
  // No further client action of ANY kind. The background reconciler runs on its own
  // interval (the server for this suite is started with RECONCILE_INTERVAL_MS=1500).
  let booked=0;
  for (let i=0;i<20 && booked===0;i++){ await sleep(500); booked=await bookings(); }
  const L=await ledger();
  const st=await j('GET',`/api/holds/${h.holdId}`);
  ok('D-21','capture recovered before expiry with no client retry',
     booked===1 && L.charged===1 && L.refunded===0 && clientCalls===1 && st.b.status==='CONFIRMED',
     `clientCalls=${clientCalls} firstResponse=${only.s} immediate=${bookedImmediately} booked=${booked} status=${st.b.status}`);
}

// ── D-24 payment waits on a lock across reservation expiry ──────────────────
// Another session holds the hold row. The payment transaction blocks there, and the
// reservation deadline passes WHILE it waits. On acquiring the lock it must re-check
// against the wall clock and compensate — confirming would book an expired reservation.
await reset();
await j('POST','/api/lab/config',{minLatencyMs:20,maxLatencyMs:40});
// Blocking seat_holds BEFORE the transition only produces a refusal with no charge —
// correct, but it never reaches the post-capture decision this scenario is about. To
// make the payment transaction wait where it matters, the money has to be captured
// first and the lock taken on the ATTEMPT row, which TX-C acquires before the hold.
{
  const h=await freshHold();
  await j('POST','/api/lab/config',{minLatencyMs:1500,maxLatencyMs:1500});
  const pay=j('POST',`/api/holds/${h.holdId}/pay`,{userId:h.userId}).catch(()=>({s:0}));

  // Wait for TX-B to commit the attempt, then lock that row from another session.
  let attemptId=null;
  for (let i=0;i<30 && !attemptId;i++){
    const r=await db.query(`SELECT id FROM payment_attempts WHERE hold_id=$1`,[h.holdId]);
    attemptId=r.rows[0]?.id; if(!attemptId) await sleep(100);
  }
  const blocker=C(); await blocker.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT * FROM payment_attempts WHERE id=$1 FOR UPDATE',[attemptId]);

  // The charge completes and TX-C now blocks on that row. Kill the reservation while
  // it waits, so expiry happens strictly DURING the lock wait.
  await sleep(1800);
  const blockedWaiting=await count(
    `SELECT COUNT(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND state='active'`);
  await db.query(`UPDATE seat_holds SET expires_at=clock_timestamp()-interval '1 s' WHERE id=$1`,[h.holdId]);
  const captured=await count(`SELECT COUNT(*)::int n FROM gateway_ledger WHERE state='CHARGED'`);
  await blocker.query('COMMIT'); await blocker.end();

  const p=await pay;
  for (let i=0;i<5;i++){ await j('POST','/api/lab/reconcile?staleAfterSeconds=0'); await sleep(200); }
  const L=await ledger();
  const b=await bookings();
  ok('D-24','a payment blocked across expiry compensates, never confirms',
     captured===1 && blockedWaiting>=1 && b===0 && L.net===0 && L.refunded===1,
     `premise: captured=${captured} lockWaiters=${blockedWaiting} | ` +
     `pay=${p.s} bookings=${b} refunded=${L.refunded} net=${L.net}`);
}

// Final: nothing above may have left a hard violation behind.
const {b:inv}=await j('GET','/api/lab/invariants?recoverySlaSeconds=30');
ok('G-inv','no hard invariant violated across all five scenarios',
   inv.allOk, `allOk=${inv.allOk} pendingTotal=${inv.pendingTotal} ` +
   (inv.allOk?'':inv.results.filter(r=>!r.ok).map(r=>`${r.id}=${r.violations}`).join(' ')));

await db.end();
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail?1:0);
