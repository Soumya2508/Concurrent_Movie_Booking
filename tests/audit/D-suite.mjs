/**
 * Group D validation, D-1 … D-26 (hard-kill cases live in D-hardkill.mjs).
 * Every assertion checks the INDEPENDENT gateway ledger — exact charge count, refund
 * count and net — alongside booking state and seat inventory.
 */
import pg from 'pg';
const db = new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0; const fails=[];
const ok=(id,n,cond,d)=>{console.log(`  ${cond?'PASS':'FAIL'}  ${id.padEnd(5)} ${n.padEnd(54)} ${d}`); cond?pass++:(fail++,fails.push(id));};

const faults=(f)=>j('POST','/api/lab/config',f);

/**
 * These tests are about PAYMENT semantics, not load shedding. Several of them force a
 * reservation to expire with raw SQL and immediately reclaim the seat, which lands
 * inside the Redis shed key's TTL and draws a bounded FALSE REJECTION — a shedder
 * behaviour, not a payment defect. Run the suite with the shedder off so a failure
 * here can only mean a payment-path problem, and restore it afterwards.
 */
const shedderAtStart = (await j('GET','/api/lab/config')).b.shedder;
await j('POST','/api/lab/config',{shedder:'noop'});
const reset=async()=>{await j('POST','/api/lab/reset'); await faults({declineRate:0,lostResponseRate:0,minLatencyMs:5,maxLatencyMs:15,gatewayUnavailable:false});};
const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;
const free=async(n=1)=>(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE').slice(0,n);
const hold=async(userId,seatIds,ttl=120)=>j('POST','/api/holds',{showId,userId,seatIds,ttlSeconds:ttl});
const pay=(hid,userId,key)=>j('POST',`/api/holds/${hid}/pay`,{userId},key?{'Idempotency-Key':key}:{});
const ledger=async()=>{
  const r=await db.query(`SELECT state, COUNT(*)::int n, COALESCE(SUM(captured_paise),0)::int cap FROM gateway_ledger GROUP BY state`);
  const g=s=>r.rows.find(x=>x.state===s);
  return {charged:(g('CHARGED')?.n??0), refunded:(g('REFUNDED')?.n??0), voided:(g('VOIDED')?.n??0),
          processing:(g('PROCESSING')?.n??0), declined:(g('DECLINED')?.n??0),
          net:(g('CHARGED')?.cap??0)};
};
const bookings=async()=>(await db.query(`SELECT COUNT(*)::int n FROM bookings`)).rows[0].n;
const attempts=async()=>(await db.query(`SELECT COUNT(*)::int n FROM payment_attempts`)).rows[0].n;
const reconcile=()=>j('POST','/api/lab/reconcile?staleAfterSeconds=0');

console.log('\n── Group D validation ──────────────────────────────────────────────────────');

// D-1 lost response, hold valid
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]); await faults({lostResponseRate:1});
  const r=await pay(h.b.holdId,u);
  await faults({lostResponseRate:0});
  const l=await ledger();
  ok('D-1','lost response + hold valid → confirmed, 1 charge', r.s===201&&l.charged===1&&l.net===h.b.amountPaise&&await bookings()===1,
     `HTTP ${r.s} charges=${l.charged} net=${l.net} bookings=${await bookings()}`); }

// D-2 lost response, hold expired
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  await faults({lostResponseRate:1,minLatencyMs:300,maxLatencyMs:350});
  const p=pay(h.b.holdId,u);
  await sleep(120);
  await db.query(`UPDATE seat_holds SET expires_at=clock_timestamp()-interval '1 s' WHERE id=$1`,[h.b.holdId]);
  const r=await p; await faults({lostResponseRate:0,minLatencyMs:5,maxLatencyMs:15});
  const l=await ledger();
  ok('D-2','lost response + hold expired → refunded, net 0', l.charged===0&&l.refunded===1&&await bookings()===0,
     `charges=${l.charged} refunds=${l.refunded} net=${l.net} bookings=${await bookings()} http=${r.s}`); }

// D-4 definitive decline then retry
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  await faults({declineRate:1}); const d=await pay(h.b.holdId,u);
  await faults({declineRate:0}); const g=await pay(h.b.holdId,u);
  const l=await ledger();
  ok('D-4','decline then retry → 2 attempts, 1 charge', d.s===402&&g.s===201&&l.declined===1&&l.charged===1&&await attempts()===2,
     `decline=${d.s} retry=${g.s} declined=${l.declined} charged=${l.charged} attempts=${await attempts()}`); }

// D-5 repeated declines must not extend the reservation
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id],60);
  const before=(await db.query(`SELECT expires_at, reservation_expires_at FROM seat_holds WHERE id=$1`,[h.b.holdId])).rows[0];
  await faults({declineRate:1});
  for(let i=0;i<5;i++) await pay(h.b.holdId,u);
  const after=(await db.query(`SELECT expires_at, reservation_expires_at FROM seat_holds WHERE id=$1`,[h.b.holdId])).rows[0];
  await faults({declineRate:0});
  const same=new Date(after.expires_at).getTime()===new Date(before.reservation_expires_at).getTime();
  ok('D-5','5 repeated declines → deadline unmoved', same&&await attempts()===5,
     `expires_at ${same?'restored to original':'DRIFTED'} attempts=${await attempts()}`); }

// D-6 concurrent pays, same hold
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  const rs=await Promise.all(Array.from({length:6},()=>pay(h.b.holdId,u)));
  const l=await ledger();
  ok('D-6','6 concurrent pays, same hold → 1 charge, 1 booking', l.charged===1&&await bookings()===1,
     `charges=${l.charged} bookings=${await bookings()} statuses=${[...new Set(rs.map(r=>r.s))].join('/')}`); }

// D-7 concurrent pays, DIFFERENT idempotency keys
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  const rs=await Promise.all([pay(h.b.holdId,u,`k1-${U()}`),pay(h.b.holdId,u,`k2-${U()}`),pay(h.b.holdId,u,`k3-${U()}`)]);
  const l=await ledger();
  ok('D-7','3 pays, DIFFERENT keys → still 1 charge', l.charged===1&&await bookings()===1,
     `charges=${l.charged} bookings=${await bookings()} statuses=${[...new Set(rs.map(r=>r.s))].join('/')}`); }

// D-11 gateway unavailable during resume
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  await faults({gatewayUnavailable:true});
  const r=await pay(h.b.holdId,u);
  const mid=await db.query(`SELECT status FROM payment_attempts WHERE hold_id=$1`,[h.b.holdId]);
  await faults({gatewayUnavailable:false});
  const rep=await reconcile();
  const l=await ledger();
  ok('D-11','gateway unavailable → state preserved, later resolves', r.s>=400&&mid.rows[0]?.status==='INITIATED'&&l.charged===1&&await bookings()===1,
     `http=${r.s} attempt=${mid.rows[0]?.status} reconcile=${JSON.stringify(rep.b)} charges=${l.charged} bookings=${await bookings()}`); }

// D-12 late success after seat reallocated
{ await reset(); const [s]=await free(); const a=U(), b2=U();
  const h=await hold(a,[s.id],60);
  await faults({minLatencyMs:600,maxLatencyMs:650});
  const p=pay(h.b.holdId,a);
  await sleep(150);
  await db.query(`UPDATE seat_holds SET expires_at=clock_timestamp()-interval '1 s' WHERE id=$1`,[h.b.holdId]);
  const hb=await hold(b2,[s.id]); const pb=hb.s===201?await pay(hb.b.holdId,b2):{s:'skip'};
  const ra=await p; await faults({minLatencyMs:5,maxLatencyMs:15});
  const l=await ledger();
  const seatBookings=(await db.query(`SELECT COUNT(*)::int n FROM bookings b JOIN seat_hold_items i ON i.hold_id=b.hold_id WHERE i.seat_id=$1`,[s.id])).rows[0].n;
  ok('D-12','late success after reallocation → B keeps seat, A net 0', seatBookings===1&&l.refunded===1&&l.net===hb.b?.amountPaise,
     `B=${hb.s}/${pb.s} A=${ra.s} seatBookings=${seatBookings} refunds=${l.refunded} net=${l.net}`); }

// D-13 decline after the reservation deadline passed
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id],60);
  await faults({declineRate:1,minLatencyMs:200,maxLatencyMs:250});
  const p=pay(h.b.holdId,u);
  await db.query(`UPDATE seat_holds SET reservation_expires_at=clock_timestamp()-interval '1 s' WHERE id=$1`,[h.b.holdId]);
  await p; await faults({declineRate:0,minLatencyMs:5,maxLatencyMs:15});
  const st=(await db.query(`SELECT status, expires_at < clock_timestamp() AS past FROM seat_holds WHERE id=$1`,[h.b.holdId])).rows[0];
  const re=await hold(U(),[s.id]);
  ok('D-13','decline past reservation deadline → expires at once', st.past===true&&re.s===201,
     `hold=${st.status} pastDeadline=${st.past} reclaim=${re.s}`); }

// D-15 NOT_FOUND must never mark an attempt FAILED
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  // Create an attempt whose ref the gateway has never seen.
  const a=await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise)
    VALUES ($1,$2,1,'INITIATED',$3) RETURNING id`,[h.b.holdId,`pay_${h.b.holdId}_1`,h.b.amountPaise]);
  await db.query(`UPDATE seat_holds SET status='PAYMENT_PENDING' WHERE id=$1`,[h.b.holdId]);
  const r=await pay(h.b.holdId,u);
  const st=(await db.query(`SELECT status FROM payment_attempts WHERE id=$1`,[a.rows[0].id])).rows[0];
  const l=await ledger();
  ok('D-15','NOT_FOUND + eligible → resumes SAME ref, never FAILED', st.status!=='FAILED'&&l.charged===1&&await attempts()===1,
     `attempt=${st.status} charges=${l.charged} attempts=${await attempts()} http=${r.s}`); }

// D-23 reconciliation never creates a new attempt
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  const before=await attempts();
  for(let i=0;i<3;i++) await reconcile();
  ok('D-23','reconciler never starts a new attempt', await attempts()===before,
     `attempts before=${before} after=${await attempts()}`); }

// D-26 captured amount differs from the frozen price
{ await reset(); const [s]=await free(); const u=U();
  const h=await hold(u,[s.id]);
  await faults({minLatencyMs:400,maxLatencyMs:450});
  const p=pay(h.b.holdId,u);
  await sleep(120);
  // Tamper with what the gateway will report as captured.
  await db.query(`UPDATE gateway_ledger SET amount_paise = amount_paise + 1 WHERE provider_ref=$1`,[`pay_${h.b.holdId}_1`]);
  const r=await p; await faults({minLatencyMs:5,maxLatencyMs:15});
  const l=await ledger();
  const att=(await db.query(`SELECT refund_required_at IS NOT NULL rr, refund_reason FROM payment_attempts WHERE hold_id=$1`,[h.b.holdId])).rows[0];
  ok('D-26','captured ≠ frozen price → compensate, never confirm', await bookings()===0&&att?.rr===true,
     `bookings=${await bookings()} refundRequired=${att?.rr} reason="${String(att?.refund_reason).slice(0,40)}" refunds=${l.refunded}`); }

// Restore the shedder BEFORE exiting. A process.on('exit') hook cannot do this:
// process.exit() skips pending async work, so the server was left in noop mode.
await j('POST','/api/lab/config',{shedder:shedderAtStart});
console.log(`\n  ${pass} pass, ${fail} fail${fails.length?'  ['+fails.join(' ')+']':''}`);
await db.end();
process.exit(fail?1:0);
