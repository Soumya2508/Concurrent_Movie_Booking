/**
 * F — TRANSIENT vs PERMANENT financial state (requirement 1.3)
 *
 * F-14: I4 read `refunded_at IS NULL`, so a refund that had been DECIDED but not yet
 * carried out — the exact state a SIGKILL in D-19 leaves behind — was reported as a
 * hard invariant violation. Recoverable in-flight work turned the board red.
 *
 *   F-1  a refund in progress is PENDING, not a violation
 *   F-2  an unresolved payment is PENDING, not a violation
 *   F-3  money kept with NO refund decision is still a hard violation (I4 still bites)
 *   F-4  a refund stuck past the recovery window escalates to a violation (I8)
 *   F-5  a payment unresolved past the recovery window escalates to a violation (I9)
 *   F-6  once recovery completes, pending drains to zero and nothing is violated
 *   F-7  an amount not yet written back is pending, not a disagreement (F-17)
 *   F-8  an amount that genuinely differs IS a violation
 */
import pg from 'pg';
const db=new pg.Client({host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'});
await db.connect();
const B='http://localhost:3000';
const j=async(m,p,b)=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
let pass=0,fail=0;
const ok=(id,n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${id.padEnd(4)} ${n.padEnd(60)} ${d}`); c?pass++:fail++;};
const inv=async(sla)=>(await j('GET',`/api/lab/invariants${sla!==undefined?`?recoverySlaSeconds=${sla}`:''}`)).b;
const v=(r,id)=>r.results.find(x=>x.id===id).violations;
const pend=(r,id)=>r.pending.find(x=>x.id===id);

async function freshHold(){
  const {b:shows}=await j('GET','/api/shows');
  const show=shows.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3);
  const {b:seats}=await j('GET',`/api/shows/${show.id}/seats`);
  const seat=seats.find(s=>s.state==='AVAILABLE');
  const u=U();
  const h=await j('POST','/api/holds',{showId:show.id,userId:u,seatIds:[seat.id]});
  if(h.s!==201) throw new Error(`hold failed ${h.s} ${JSON.stringify(h.b)}`);
  return {...h.b, userId:u};          // the OWNER must pay; a fresh uuid is rejected
}
/** Build the post-compensation / pre-refund state directly, with an adjustable age. */
async function refundInProgress(ageSeconds=0){
  const h=await freshHold();
  const ref=`pay_${h.holdId}_1`;
  await db.query(`INSERT INTO gateway_ledger (provider_ref,state,amount_paise,captured_paise,planned_outcome,settled_at)
                  VALUES ($1,'CHARGED',$2,$2,'CHARGED',clock_timestamp())`,[ref,h.amountPaise]);
  await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise,captured_paise,
                    settled_at,refund_required_at,refund_reason)
                  VALUES ($1,$2,1,'SUCCEEDED',$3,$3,clock_timestamp(),
                          clock_timestamp() - make_interval(secs => $4),'reservation no longer confirmable')`,
                 [h.holdId,ref,h.amountPaise,ageSeconds]);
  await db.query(`UPDATE seat_holds SET status='RELEASED' WHERE id=$1`,[h.holdId]);
  await db.query(`DELETE FROM seat_hold_items WHERE hold_id=$1`,[h.holdId]);
  return h;
}

// ── F-1 refund in progress ──────────────────────────────────────────────────
await j('POST','/api/lab/reset');
await refundInProgress(0);
let r=await inv();
ok('F-1','a refund in progress is pending, not a violation',
   r.allOk && v(r,'I4')===0 && pend(r,'P2').count===1,
   `allOk=${r.allOk} I4=${v(r,'I4')} P2.count=${pend(r,'P2').count}`);

// ── F-2 unresolved payment ──────────────────────────────────────────────────
await j('POST','/api/lab/reset');
await j('POST','/api/lab/config',{minLatencyMs:5000,maxLatencyMs:5000});
const h2=await freshHold();
j('POST',`/api/holds/${h2.holdId}/pay`,{userId:h2.userId}).catch(()=>{});
await new Promise(s=>setTimeout(s,1200));
r=await inv();
if(pend(r,'P1').count===0) console.log('    (diagnostic) no attempt in flight — check the hold owner');
ok('F-2','an unresolved payment is pending, not a violation',
   r.allOk && pend(r,'P1').count===1 && pend(r,'P3').count===1,
   `allOk=${r.allOk} P1=${pend(r,'P1').count} P3=${pend(r,'P3').count}`);
await new Promise(s=>setTimeout(s,4500));
await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
await j('POST','/api/lab/config',{minLatencyMs:20,maxLatencyMs:80});

// ── F-3 the real violation still bites ──────────────────────────────────────
await j('POST','/api/lab/reset');
const h3=await freshHold();
const ref3=`pay_${h3.holdId}_1`;
await db.query(`INSERT INTO gateway_ledger (provider_ref,state,amount_paise,captured_paise,planned_outcome,settled_at)
                VALUES ($1,'CHARGED',$2,$2,'CHARGED',clock_timestamp())`,[ref3,h3.amountPaise]);
await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise,captured_paise,settled_at)
                VALUES ($1,$2,1,'SUCCEEDED',$3,$3,clock_timestamp())`,[h3.holdId,ref3,h3.amountPaise]);
await db.query(`UPDATE seat_holds SET status='RELEASED' WHERE id=$1`,[h3.holdId]);
await db.query(`DELETE FROM seat_hold_items WHERE hold_id=$1`,[h3.holdId]);
r=await inv();
ok('F-3','money kept with no refund decision is still a hard violation',
   !r.allOk && v(r,'I4')===1, `allOk=${r.allOk} I4=${v(r,'I4')} sample=${JSON.stringify(r.results.find(x=>x.id==='I4').sample[0])}`);

// ── F-4 stuck refund escalates ──────────────────────────────────────────────
await j('POST','/api/lab/reset');
await refundInProgress(600);                       // decided ten minutes ago
const within=await inv(3600);                      // window one hour  -> still pending
const beyond=await inv(60);                        // window one minute -> stuck
ok('F-4','a refund stuck past the recovery window becomes a violation',
   within.allOk && v(within,'I8')===0 && !beyond.allOk && v(beyond,'I8')===1,
   `within: I8=${v(within,'I8')} allOk=${within.allOk} | beyond: I8=${v(beyond,'I8')} allOk=${beyond.allOk}`);

// ── F-5 stuck payment escalates ─────────────────────────────────────────────
await j('POST','/api/lab/reset');
const h5=await freshHold();
await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise,created_at)
                VALUES ($1,$2,1,'INITIATED',$3, clock_timestamp() - make_interval(secs => 600))`,
               [h5.holdId,`pay_${h5.holdId}_1`,h5.amountPaise]);
const w5=await inv(3600), b5=await inv(60);
ok('F-5','a payment unresolved past the recovery window becomes a violation',
   w5.allOk && v(w5,'I9')===0 && !b5.allOk && v(b5,'I9')===1,
   `within: I9=${v(w5,'I9')} | beyond: I9=${v(b5,'I9')} oldest=${pend(b5,'P1').oldestSeconds}s`);

// ── F-6 real recovery drains pending to zero ────────────────────────────────
await j('POST','/api/lab/reset');
await j('POST','/api/lab/config',{lostResponseRate:1});
const h6=await freshHold();
const p6=await j('POST',`/api/holds/${h6.holdId}/pay`,{userId:h6.userId});
await j('POST','/api/lab/reconcile?staleAfterSeconds=0');
r=await inv();
await j('POST','/api/lab/config',{lostResponseRate:0});
ok('F-6','after recovery, pending drains to zero with nothing violated',
   r.allOk && r.pendingTotal===0,
   `pay=${p6.s} allOk=${r.allOk} pendingTotal=${r.pendingTotal} invariants=${r.results.length}`);

// ── F-7 / F-8 amount agreement: unwritten vs genuinely different (F-17) ─────
// The randomized harness found this: between the gateway settling and the application
// writing the captured amount back, I6 used IS DISTINCT FROM and read NULL as a
// mismatch. Run 252 of 300 failed while the final state was entirely consistent.
{
  await j('POST','/api/lab/reset');
  const h=await freshHold();
  const ref=`pay_${h.holdId}_1`;
  await db.query(`INSERT INTO gateway_ledger (provider_ref,state,amount_paise,captured_paise,planned_outcome,settled_at)
                  VALUES ($1,'CHARGED',$2,$2,'CHARGED',clock_timestamp())`,[ref,h.amountPaise]);
  await db.query(`INSERT INTO payment_attempts (hold_id,provider_ref,attempt_no,status,amount_paise)
                  VALUES ($1,$2,1,'INITIATED',$3)`,[h.holdId,ref,h.amountPaise]);
  let r=await inv();
  ok('F-7','an amount not yet written back is pending, not a disagreement',
     v(r,'I6')===0 && pend(r,'P1').count===1,
     `I6=${v(r,'I6')} P1=${pend(r,'P1').count} (application amount is still NULL)`);

  // Now make the two numbers genuinely differ. This must still be caught.
  await db.query(`UPDATE payment_attempts SET captured_paise=$2, status='SUCCEEDED' WHERE provider_ref=$1`,
                 [ref, h.amountPaise - 1]);
  r=await inv();
  ok('F-8','an amount that genuinely differs is still a violation',
     v(r,'I6')===1 && !r.allOk,
     `I6=${v(r,'I6')} sample=${JSON.stringify(r.results.find(x=>x.id==='I6').sample[0])}`);
}

await db.end();
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail?1:0);
