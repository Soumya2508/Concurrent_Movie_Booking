/**
 * I — API SURFACE SMOKE TEST
 *
 * Every endpoint the frontend and the test suites depend on must exist and answer.
 *
 * This file exists because a careless edit to lab.ts silently deleted FIVE routes
 * (GET/POST /config, /pg-settings, /reset, /state-machine). Nothing failed: the
 * typechecker was clean, the backend started, and the UI rendered — it just quietly
 * stopped being able to read its own configuration. A missing route is invisible
 * until something asks for it, so something must always ask.
 */
const B='http://localhost:3000';
const j=async(m,p,b)=>{const r=await fetch(B+p,{method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let v=null;try{v=t?JSON.parse(t):null}catch{v=t}return{s:r.status,b:v}};
let pass=0,fail=0;
const ok=(n,c,d)=>{console.log(`  ${c?'PASS':'FAIL'}  ${n.padEnd(52)} ${d}`); c?pass++:fail++;};

const shows=(await j('GET','/api/shows')).b;
const showId=shows.find(s=>new Date(s.startsAt).getTime()>Date.now()+3600e3).id;

const CASES=[
  ['GET  /health',                 ()=>j('GET','/health'),                       r=>r.s===200],
  ['GET  /api/shows',              ()=>j('GET','/api/shows'),                    r=>r.s===200&&Array.isArray(r.b)&&r.b.length>0],
  ['GET  /api/shows/:id/seats',    ()=>j('GET',`/api/shows/${showId}/seats`),    r=>r.s===200&&r.b.length>0],
  ['GET  /api/lab/config',         ()=>j('GET','/api/lab/config'),               r=>r.s===200&&typeof r.b.shedder==='string'&&'payment' in r.b],
  ['POST /api/lab/config',         ()=>j('POST','/api/lab/config',{declineRate:0}), r=>r.s===200&&'payment' in r.b],
  ['GET  /api/lab/invariants',     ()=>j('GET','/api/lab/invariants'),           r=>r.s===200&&r.b.results.length>=9&&Array.isArray(r.b.pending)],
  ['GET  /api/lab/stats (global)', ()=>j('GET','/api/lab/stats'),                r=>r.s===200&&r.b.scope.kind==='global'&&'global' in r.b],
  ['GET  /api/lab/stats (scoped)', ()=>j('GET',`/api/lab/stats?showId=${showId}`), r=>r.s===200&&r.b.scope.kind==='show'&&r.b.seats>0],
  ['GET  /api/lab/ledger',         ()=>j('GET','/api/lab/ledger'),               r=>r.s===200&&'charges' in r.b],
  ['GET  /api/lab/pg-settings',    ()=>j('GET','/api/lab/pg-settings'),          r=>r.s===200],
  ['GET  /api/lab/state-machine',  ()=>j('GET','/api/lab/state-machine'),        r=>r.s===200],
  ['POST /api/lab/reconcile',      ()=>j('POST','/api/lab/reconcile?staleAfterSeconds=0'), r=>r.s===200&&'scanned' in r.b],
  ['POST /api/lab/sweep',          ()=>j('POST','/api/lab/sweep'),               r=>r.s===200],
  ['POST /api/lab/reset',          ()=>j('POST','/api/lab/reset'),               r=>r.s===200],
];
for (const [name,call,check] of CASES){
  let r; try { r=await call(); } catch(e){ r={s:0,b:String(e)}; }
  ok(name, check(r), `→ ${r.s}`);
}

// The booking lifecycle endpoints, exercised in order.
const u=crypto.randomUUID();
const seats=(await j('GET',`/api/shows/${showId}/seats`)).b.filter(s=>s.state==='AVAILABLE');
const h=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[0].id]});
ok('POST /api/holds', h.s===201&&!!h.b.holdId, `→ ${h.s}`);
const rd=await j('GET',`/api/holds/${h.b.holdId}`);
ok('GET  /api/holds/:id', rd.s===200&&rd.b.status==='HELD'&&'recovery' in rd.b, `→ ${rd.s} status=${rd.b?.status}`);
const pay=await j('POST',`/api/holds/${h.b.holdId}/pay`,{userId:u});
ok('POST /api/holds/:id/pay', pay.s===201&&!!pay.b.bookingId, `→ ${pay.s}`);
const h2=await j('POST','/api/holds',{showId,userId:u,seatIds:[seats[1].id]});
const del=await j('DELETE',`/api/holds/${h2.b.holdId}?userId=${u}`);   // userId is a query param
ok('DELETE /api/holds/:id', del.s===200||del.s===204, `→ ${del.s}`);

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail?1:0);
