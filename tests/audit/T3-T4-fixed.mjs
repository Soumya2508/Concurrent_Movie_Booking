import pg from 'pg';
import { createHash } from 'node:crypto';
const { Client } = pg;
const c = new Client({ host:'/tmp', port:5432, user:'movies', password:'movies123', database:'movie_booking' });
await c.connect();
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
// Mirror src/application/hashRequest.ts exactly.
const hashRequest=(p)=>createHash('sha256').update(JSON.stringify(p,Object.keys(p).sort())).digest('hex').slice(0,32);

const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;

console.log('=== TEST 4b (corrected) — stranded IN_PROGRESS, CORRECT request hash ===');
{
  await j('POST','/api/lab/reset');
  const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const u=U();
  const h=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id]});
  const KEY=`killed-${U()}`;
  const correct=hashRequest({holdId:h.b.holdId,userId:u});   // what the route actually computes
  await c.query(`INSERT INTO idempotency_keys (key,request_hash,status) VALUES ($1,$2,'IN_PROGRESS')`,[KEY,correct]);
  const r1=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u},{'Idempotency-Key':KEY});
  await new Promise(r=>setTimeout(r,500));
  const r2=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u},{'Idempotency-Key':KEY});
  await j('POST','/api/lab/sweep');
  const r3=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u},{'Idempotency-Key':KEY});
  const row=await c.query(`SELECT status,created_at FROM idempotency_keys WHERE key=$1`,[KEY]);
  console.log(`  retry 1: HTTP ${r1.s} ${r1.b?.error??''}`);
  console.log(`  retry 2: HTTP ${r2.s} ${r2.b?.error??''}`);
  console.log(`  retry 3 (after sweep+reconcile): HTTP ${r3.s} ${r3.b?.error??''}`);
  console.log(`  idempotency row still: ${row.rows[0]?.status ?? 'gone'}`);
  console.log(`  --> ${r3.s===409?'STRANDED: no TTL on IN_PROGRESS, sweeper does not touch it, no recovery path':'recovered'}`);
}

console.log('\n=== TEST 3 (corrected) — late payment after reallocation, shedder OFF ===');
{
  await j('POST','/api/lab/config',{shedder:'noop'});      // remove the false-rejection variable
  await j('POST','/api/lab/reset');
  const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const seat=seats[0].id; const A=U(), Bu=U();

  await j('POST','/api/lab/config',{failureRate:0,minLatencyMs:5000,maxLatencyMs:5200});
  const hA=await j('POST','/api/holds',{showId,userId:A,seatIds:[seat],ttlSeconds:60});
  const payA=j('POST',`/api/holds/${hA.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`t3-${U()}`});
  await new Promise(r=>setTimeout(r,700));
  // Simulate A stalling past even the extended PAYMENT_PENDING deadline.
  await c.query(`UPDATE seat_holds SET expires_at = NOW() - interval '1 second' WHERE id=$1`,[hA.b.holdId]);

  const hB=await j('POST','/api/holds',{showId,userId:Bu,seatIds:[seat]});
  await j('POST','/api/lab/config',{failureRate:0,minLatencyMs:1,maxLatencyMs:5});
  const payB=hB.s===201?await j('POST',`/api/holds/${hB.b.holdId}/pay`,{userId:Bu},{'Idempotency-Key':`t3b-${U()}`}):{s:'skipped'};
  const rA=await payA;

  const bk=await c.query(`SELECT COUNT(*)::int n FROM bookings b JOIN seat_hold_items i ON i.hold_id=b.hold_id WHERE i.seat_id=$1`,[seat]);
  const pa=await c.query(`SELECT status,COUNT(*)::int n FROM payment_attempts GROUP BY status`);
  console.log(`  B acquired the expired seat : HTTP ${hB.s}`);
  console.log(`  B confirmed                 : HTTP ${payB.s}`);
  console.log(`  A's late payment            : HTTP ${rA.s} ${rA.b?.error??''}`);
  console.log(`  bookings for that seat      : ${bk.rows[0].n}  ${bk.rows[0].n===1?'(correct: exactly one)':'(UNEXPECTED)'}`);
  console.log(`  payment attempts            : ${JSON.stringify(pa.rows)}`);
  const stale=pa.rows.find(r=>r.status==='INITIATED');
  console.log(`  --> B keeps the seat; A gets ${stale?`an INITIATED attempt needing reconciliation (${stale.n})`:'no stranded attempt'}`);
  await j('POST','/api/lab/config',{shedder:'redis'});
}
await c.end();
