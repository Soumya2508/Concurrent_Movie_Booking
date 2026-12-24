import pg from 'pg';
const { Client } = pg;
const c = new Client({ host:'/tmp', port:5432, user:'movies', password:'movies123', database:'movie_booking' });
await c.connect();
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
const rows=[];

let S1,S2;
/** EVERY test gets a clean world and fresh seats. The previous run's B-09 grabbed 25
 *  seats and starved the rest, turning 8 later tests into meaningless 400s. */
async function fresh(){
  await j('POST','/api/lab/reset');
  await j('POST','/api/lab/config',{failureRate:0,minLatencyMs:1,maxLatencyMs:5});
  const a=(await j('GET',`/api/shows/${S1}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const b=(await j('GET',`/api/shows/${S2}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  return {a,b};
}
async function test(id,cat,scenario,fn,sev){
  const {a,b}=await fresh();
  let actual='', verdict='FAIL';
  try{ const r=await fn(a,b,c); actual=r.actual; verdict=r.ok?'PASS':'FAIL'; }
  catch(e){ actual=`harness error: ${e.message.slice(0,40)}`; verdict='BLOCKED'; }
  rows.push({id,cat,scenario,actual,verdict,sev});
}
const hold=(body,h={})=>j('POST','/api/holds',body,h);

const shows=(await j('GET','/api/shows')).b;
S1=shows[0].id; S2=shows[1].id;

await test('B-01','identity','Hold against a nonexistent show',async(a)=>{
  const r=await hold({showId:U(),userId:U(),seatIds:[a[0].id]});
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s>=400&&r.s<500};},'P2');

await test('B-03','identity','Seat belonging to a DIFFERENT show',async(a,b)=>{
  const r=await hold({showId:S1,userId:U(),seatIds:[b[0].id]});
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s>=400};},'P1');

await test('B-04','identity','One request mixing seats from TWO shows',async(a,b)=>{
  const r=await hold({showId:S1,userId:U(),seatIds:[a[0].id,b[0].id]});
  return {actual:r.s===201?`201 held ${r.b.seatIds.length}`:`${r.s} ${r.b?.error}`, ok:r.s>=400};},'P1');

await test('B-05','identity','Book a show that started 3 DAYS AGO',async(a,b,db)=>{
  const p=await db.query(`INSERT INTO shows (movie_name,theatre_name,starts_at,base_price_paise)
    VALUES ('Old Film','Hall X', NOW() - interval '3 days', 20000) RETURNING id`);
  const pid=p.rows[0].id;
  await db.query(`INSERT INTO seats (show_id,row_label,seat_number,seat_class)
    SELECT $1,'A',g,'REGULAR' FROM generate_series(1,5) g`,[pid]);
  const ps=(await j('GET',`/api/shows/${pid}/seats`)).b;
  const r=await hold({showId:pid,userId:U(),seatIds:[ps[0].id]});
  let extra='';
  if(r.s===201){const pay=await j('POST',`/api/holds/${r.b.holdId}/pay`,{userId:U()},{'Idempotency-Key':U()});extra=`, pay=${pay.s}`;}
  await db.query(`DELETE FROM shows WHERE id=$1`,[pid]);
  return {actual:r.s===201?`201 HOLD CREATED on a finished show${extra}`:`${r.s} ${r.b?.error}`, ok:r.s>=400};},'P1');

await test('B-07','reservation','Duplicate seat id [X,X]',async(a)=>{
  const r=await hold({showId:S1,userId:U(),seatIds:[a[0].id,a[0].id]});
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s===400};},'P2');

await test('B-09','reservation','quantity=1 but 25 explicit seats',async(a)=>{
  const r=await hold({showId:S1,userId:U(),quantity:1,seatIds:a.slice(0,25).map(s=>s.id)});
  return {actual:r.s===201?`201 HELD ${r.b.seatIds.length} SEATS (cap is 10)`:`${r.s} ${r.b?.error}`, ok:r.s===400};},'P1');

await test('B-10','reservation','ttlSeconds = 1 year',async(a)=>{
  const r=await hold({showId:S1,userId:U(),seatIds:[a[0].id],ttlSeconds:31536000});
  return {actual:r.s===201?`201 expires ${String(r.b.expiresAt).slice(0,10)}`:`${r.s} ${r.b?.error}`, ok:r.s===400};},'P1');

await test('B-11','reservation','ttlSeconds = "abc"',async(a)=>{
  const r=await hold({showId:S1,userId:U(),seatIds:[a[0].id],ttlSeconds:'abc'});
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s===400};},'P2');

await test('B-12','reservation','Mixed available + held seats (partial claim?)',async(a,b,db)=>{
  const A=U(),Bu=U();
  await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const mixed=await hold({showId:S1,userId:Bu,seatIds:[a[0].id,a[1].id]});
  const leak=await db.query(`SELECT COUNT(*)::int n FROM seat_hold_items i JOIN seat_holds h ON h.id=i.hold_id
    WHERE i.seat_id=$1 AND h.user_id=$2`,[a[1].id,Bu]);
  return {actual:`${mixed.s}; partial rows=${leak.rows[0].n}`, ok:mixed.s===409&&leak.rows[0].n===0};},'P0');

await test('B-13','ownership','User B releases User A\'s hold',async(a)=>{
  const A=U(),Bu=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const r=await j('DELETE',`/api/holds/${h.b.holdId}?userId=${Bu}`);
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s>=400};},'P1');

await test('B-14','ownership','User B pays for User A\'s hold',async(a)=>{
  const A=U(),Bu=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const r=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:Bu},{'Idempotency-Key':`o-${U()}`});
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s>=400};},'P1');

await test('B-15','lifecycle','Release an already-released hold',async(a)=>{
  const A=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const r1=await j('DELETE',`/api/holds/${h.b.holdId}?userId=${A}`);
  const r2=await j('DELETE',`/api/holds/${h.b.holdId}?userId=${A}`);
  return {actual:`first ${r1.s}, second ${r2.s} ${r2.b?.error??''}`, ok:r1.s===204&&r2.s>=400};},'P3');

await test('B-16','lifecycle','Pay for a RELEASED hold',async(a)=>{
  const A=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  await j('DELETE',`/api/holds/${h.b.holdId}?userId=${A}`);
  const p=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`r-${U()}`});
  return {actual:`${p.s} ${p.b?.error??''}`, ok:p.s>=400};},'P1');

await test('B-17','lifecycle','Re-pay a booking with a DIFFERENT idempotency key',async(a,b,db)=>{
  const A=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const p1=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`k1-${U()}`});
  const p2=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`k2-${U()}`});
  const bk=await db.query(`SELECT COUNT(*)::int n FROM bookings WHERE hold_id=$1`,[h.b.holdId]);
  const ch=await db.query(`SELECT COUNT(*)::int n FROM payment_attempts WHERE hold_id=$1 AND status='SUCCEEDED'`,[h.b.holdId]);
  return {actual:`p1=${p1.s} p2=${p2.s} bookings=${bk.rows[0].n} charges=${ch.rows[0].n}`,
          ok:p1.s===201&&bk.rows[0].n===1&&ch.rows[0].n===1};},'P0');

await test('B-18','lifecycle','Release a CONFIRMED booking',async(a)=>{
  const A=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`c-${U()}`});
  const r=await j('DELETE',`/api/holds/${h.b.holdId}?userId=${A}`);
  return {actual:`${r.s} ${r.b?.error??''}`, ok:r.s>=400};},'P1');

await test('B-19','pricing','Client submits its own price fields',async(a)=>{
  const h=await hold({showId:S1,userId:U(),seatIds:[a[0].id],amountPaise:1,totalPaise:1,price:1});
  return {actual:`server charged ${h.b?.amountPaise} paise (client sent 1)`, ok:h.s===201&&h.b.amountPaise>1};},'P0');

await test('B-20','pricing','Show price x10 AFTER hold, then pay',async(a,b,db)=>{
  const A=U();
  const h=await hold({showId:S1,userId:A,seatIds:[a[0].id]});
  const held=h.b.amountPaise;
  await db.query(`UPDATE shows SET base_price_paise=base_price_paise*10 WHERE id=$1`,[S1]);
  await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:A},{'Idempotency-Key':`p-${U()}`});
  const bk=await db.query(`SELECT amount_paise FROM bookings WHERE hold_id=$1`,[h.b.holdId]);
  await db.query(`UPDATE shows SET base_price_paise=base_price_paise/10 WHERE id=$1`,[S1]);
  return {actual:`held ${held}, booked ${bk.rows[0]?.amount_paise}`, ok:Number(bk.rows[0]?.amount_paise)===Number(held)};},'P1');

const pad=(s,n)=>String(s).padEnd(n).slice(0,n);
console.log('\n'+pad('ID',6)+pad('CATEGORY',13)+pad('SCENARIO',48)+pad('ACTUAL',46)+pad('VERDICT',9)+'SEV');
console.log('-'.repeat(124));
for(const r of rows) console.log(pad(r.id,6)+pad(r.cat,13)+pad(r.scenario,48)+pad(r.actual,46)+pad(r.verdict,9)+r.sev);
const f=rows.filter(r=>r.verdict!=='PASS');
console.log('-'.repeat(124));
console.log(`${rows.length} tests | ${rows.length-f.length} PASS | ${f.length} FAIL/BLOCKED`);
if(f.length) console.log('FAILS: '+f.map(x=>`${x.id}(${x.sev})`).join(' '));
await c.end();
