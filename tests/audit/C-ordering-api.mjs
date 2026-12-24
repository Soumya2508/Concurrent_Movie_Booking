/** GROUP C at the API level: reversed multi-seat orders must no longer deadlock. */
const B='http://localhost:3000';
const j=async(m,p,b,h={})=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json',...h},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
const U=()=>crypto.randomUUID();
await j('POST','/api/lab/config',{shedder:'noop'});   // remove shedding so every request reaches PG
const showId=(await j('GET','/api/shows')).b.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;
const tally={};
const ROUNDS=40;
for(let i=0;i<ROUNDS;i++){
  await j('POST','/api/lab/reset');
  const free=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
  const [a,b,c]=free.slice(0,3).map(s=>s.id);
  const reqs=[[a,b],[b,a],[b,c],[c,a],[a,c,b]];
  const res=await Promise.all(reqs.map(ids=>j('POST','/api/holds',{showId,userId:U(),seatIds:ids})));
  for(const r of res){ const k=`${r.s}${r.b?.error?' '+r.b.error:''}`; tally[k]=(tally[k]??0)+1; }
  const inv=(await j('GET','/api/lab/invariants')).b;
  if(!inv.allOk){ console.log(`  INVARIANT VIOLATION at round ${i}`); process.exit(1); }
}
console.log(`\nGROUP C — ${ROUNDS} rounds x 5 overlapping reversed-order requests (${ROUNDS*5} total)`);
for(const [k,v] of Object.entries(tally).sort()) console.log(`   ${k.padEnd(28)} ${v}`);
const bad=Object.keys(tally).filter(k=>k.startsWith('5'));
console.log(`   invariants: all green across every round`);
console.log(`   ${bad.length? 'FAIL — 5xx responses: '+bad.join(', ') : 'PASS — no 5xx, no deadlock surfaced to any client'}`);
await j('POST','/api/lab/config',{shedder:'redis'});
process.exit(bad.length?1:0);
