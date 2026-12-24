import pg from 'pg';
const CFG={host:'/tmp',port:5432,user:'movies',password:'movies123',database:'movie_booking'};
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const t0=Date.now();const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const tx=await r.text();let v=null;try{v=tx?JSON.parse(tx):null}catch{v=tx}return{s:r.status,b:v,ms:Date.now()-t0}};
const U=()=>crypto.randomUUID(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const db=new pg.Client(CFG); await db.connect();
const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;
const freeSeats=async()=>(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');

console.log('\nWHY CHECK 5 FAILED — does a DECLINED payment keep the extended deadline?');
{
  await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{failureRate:1,minLatencyMs:1,maxLatencyMs:5});
  const s=await freeSeats(); const A=U();
  const h=await j('POST','/api/holds',{showId,userId:A,seatIds:[s[0].id],ttlSeconds:20});
  const before=await db.query(`SELECT status, expires_at FROM seat_holds WHERE id=$1`,[h.b.holdId]);
  const pay=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`x-${U()}`});
  const after=await db.query(`SELECT status, expires_at FROM seat_holds WHERE id=$1`,[h.b.holdId]);
  const d0=new Date(before.rows[0].expires_at), d1=new Date(after.rows[0].expires_at);
  console.log(`  hold TTL requested      : 20s`);
  console.log(`  expires_at before pay   : ${d0.toISOString()}`);
  console.log(`  payment result          : HTTP ${pay.s} ${pay.b?.error}`);
  console.log(`  status after decline    : ${after.rows[0].status}`);
  console.log(`  expires_at after decline: ${d1.toISOString()}`);
  console.log(`  >>> deadline EXTENDED BY ${Math.round((d1-d0)/1000)}s and NOT restored on decline`);
  console.log(`      A declined payment therefore buys ~10 minutes of inventory for free.`);
}

console.log('\nCHECK 5 (corrected) — FK RESTRICT vs cleanup, with the extension accounted for');
{
  await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{failureRate:1,minLatencyMs:1,maxLatencyMs:5});
  const s=await freeSeats(); const A=U();
  const h=await j('POST','/api/holds',{showId,userId:A,seatIds:[s[0].id],ttlSeconds:20});
  await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`y-${U()}`});
  const att=await db.query(`SELECT COUNT(*)::int n FROM payment_attempts WHERE hold_id=$1`,[h.b.holdId]);
  // Force genuine expiry rather than waiting out the extension.
  await db.query(`UPDATE seat_holds SET expires_at=NOW()-interval '1 s' WHERE id=$1`,[h.b.holdId]);
  const sw=await j('POST','/api/lab/sweep');
  const st=await db.query(`SELECT status FROM seat_holds WHERE id=$1`,[h.b.holdId]);
  const items=await db.query(`SELECT COUNT(*)::int n FROM seat_hold_items WHERE hold_id=$1`,[h.b.holdId]);
  const kept=await db.query(`SELECT COUNT(*)::int n FROM payment_attempts WHERE hold_id=$1`,[h.b.holdId]);
  const reclaim=await j('POST','/api/holds',{showId,userId:U(),seatIds:[s[0].id]});
  console.log(`  payment_attempt attached   : ${att.rows[0].n}`);
  console.log(`  sweeper result             : ${JSON.stringify(sw.b)}`);
  console.log(`  hold status / claim rows   : ${st.rows[0].status} / ${items.rows[0].n}`);
  console.log(`  financial record retained  : ${kept.rows[0].n}`);
  console.log(`  seat reclaimable           : HTTP ${reclaim.s}`);
  const ok = st.rows[0].status==='EXPIRED' && items.rows[0].n===0 && kept.rows[0].n>0 && reclaim.s===201;
  console.log(`  >>> ${ok?'PASS — RESTRICT does NOT break cleanup':'FAIL'}`);
}

console.log('\nCHECK 3 (corrected) — pool GENUINELY exhausted (blockers > pool size of 20)');
{
  await j('POST','/api/lab/reset');
  const s=await freeSeats();
  const blocker=new pg.Client(CFG); await blocker.connect();
  await blocker.query('BEGIN');
  const h=await blocker.query(`INSERT INTO seat_holds (show_id,user_id,status,amount_paise,expires_at,reservation_expires_at)
    VALUES ($1,gen_random_uuid(),'HELD',100,clock_timestamp()+interval '300 s',clock_timestamp()+interval '300 s') RETURNING id`,[showId]);
  await blocker.query(`INSERT INTO seat_hold_items (hold_id,show_id,seat_id) VALUES ($1,$2,$3)`,
    [h.rows[0].id, showId, s[0].id]);

  const N=40;                      // double the pool
  const contended=Array.from({length:N},()=>j('POST','/api/holds',{showId,userId:U(),seatIds:[s[0].id]}));
  await sleep(500);
  const t0=Date.now();
  const unrelated=await Promise.all(Array.from({length:8},(_,i)=>
    j('POST','/api/holds',{showId,userId:U(),seatIds:[s[20+i].id]})));
  const unrelatedWall=Date.now()-t0;
  const cRes=await Promise.all(contended);
  await blocker.query('ROLLBACK'); await blocker.end();

  const codes={}; for(const r of cRes){const k=`${r.s}${r.b?.error?' '+r.b.error:''}`;codes[k]=(codes[k]??0)+1;}
  const uOk=unrelated.filter(r=>r.s===201).length;
  const uMax=Math.max(...unrelated.map(r=>r.ms));
  const cMax=Math.max(...cRes.map(r=>r.ms));
  console.log(`  ${N} contended requests  : ${JSON.stringify(codes)}  max ${cMax}ms`);
  console.log(`  8 UNRELATED requests    : ${uOk}/8 succeeded, max ${uMax}ms, wall ${unrelatedWall}ms`);
  console.log(`  >>> ${uOk===8 ? 'unrelated traffic survived full pool pressure' : 'UNRELATED TRAFFIC STARVED'}`);
  console.log(`  >>> worst-case request duration observed: ${Math.max(cMax,uMax)}ms`);
  console.log(`      (bound = pool acquire 5000ms + lock wait 5000ms; no single overall deadline exists)`);
  const health=await j('GET','/health');
  console.log(`  service health after    : HTTP ${health.s}`);
}
await db.end();
