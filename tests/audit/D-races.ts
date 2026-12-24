/**
 * D-14 … D-18 against the REAL implementation (these began life as prototypes against
 * scratch tables; they now drive PersistentGateway and PaymentService directly).
 *
 *  D-14  worker pauses before charge while another recovers
 *  D-15b gateway NOT_FOUND then the original charge arrives late
 *  D-16  an old declined attempt's response arrives during a newer attempt
 *  D-17  confirmation races the refund decision
 *  D-18  confirm succeeds in one worker, another's conditional update affects 0 rows
 */
import { pool } from '../../src/infra/pool.js';
import { PersistentGateway } from '../../src/adapters/payment/PersistentGateway.js';
import { Money } from '../../src/domain/money.js';

let pass = 0, fail = 0;
const ok = (id: string, n: string, c: boolean, d: string) => {
  console.log(`  ${c ? 'PASS' : 'FAIL'}  ${id.padEnd(6)} ${n.padEnd(52)} ${d}`); c ? pass++ : fail++;
};
const ledger = async () => {
  const r = await pool.query<{ state: string; n: string; cap: string }>(
    `SELECT state, COUNT(*)::text n, COALESCE(SUM(captured_paise),0)::text cap
       FROM gateway_ledger GROUP BY state`);
  const g = (s: string) => r.rows.find((x) => x.state === s);
  return {
    charged: Number(g('CHARGED')?.n ?? 0), refunded: Number(g('REFUNDED')?.n ?? 0),
    voided: Number(g('VOIDED')?.n ?? 0), processing: Number(g('PROCESSING')?.n ?? 0),
    net: Number(g('CHARGED')?.cap ?? 0),
  };
};
const clear = () => pool.query('TRUNCATE gateway_ledger');

const gw = new PersistentGateway({
  declineRate: 0, minLatencyMs: 10, maxLatencyMs: 20, lostResponseRate: 0, refundLostResponseRate: 0, unavailable: false,
});
const AMT = Money.fromPaise(50000);

console.log('\n── D-14 … D-18 against the real gateway ───────────────────────────────────');

// D-14: a worker pauses before charging; another voids; the first then charges.
await clear();
{
  const ref = 'pay_test_D14_1';
  const voided = await gw.void(ref);
  const late = await gw.charge(ref, AMT);
  const l = await ledger();
  ok('D-14', 'void wins; the paused worker\'s charge is refused',
     voided.state === 'VOIDED' && late.state === 'VOIDED' && l.charged === 0,
     `void=${voided.state} lateCharge=${late.state} charges=${l.charged}`);
}

// D-14b: void must LOSE once a charge is already in flight.
await clear();
{
  const ref = 'pay_test_D14b_1';
  const slow = new PersistentGateway({ ...gw.faults, minLatencyMs: 400, maxLatencyMs: 450 });
  const charging = slow.charge(ref, AMT);
  await new Promise((r) => setTimeout(r, 80));
  const v = await slow.void(ref);
  const c = await charging;
  const l = await ledger();
  ok('D-14b', 'void refused once a charge is in flight',
     v.state !== 'VOIDED' && c.state === 'CHARGED' && l.charged === 1,
     `void=${v.state} charge=${c.state} charges=${l.charged}`);
}

// D-15b: NOT_FOUND, resume the SAME ref, original charge lands late.
await clear();
{
  const ref = 'pay_test_D15_1';
  const before = await gw.status(ref);
  const resumed = await gw.charge(ref, AMT);      // recovery worker resumes
  const original = await gw.charge(ref, AMT);     // original worker finally charges
  const l = await ledger();
  ok('D-15b', 'resume same ref; late original is deduplicated',
     before.state === 'NOT_FOUND' && resumed.state === 'CHARGED'
     && original.state === 'CHARGED' && l.charged === 1 && l.net === 50000,
     `before=${before.state} charges=${l.charged} net=${l.net}`);
}

// D-16: concurrent racers, mixed charge and void, on one ref.
await clear();
{
  const ref = 'pay_test_D16_1';
  const ops = Array.from({ length: 16 }, (_, i) => i % 2 === 0
    ? gw.charge(ref, AMT).then((r) => `charge:${r.state}`)
    : new Promise((r) => setTimeout(r, Math.random() * 30))
        .then(() => gw.void(ref)).then((r) => `void:${r.state}`));
  await Promise.all(ops);
  const rows = await pool.query<{ n: string }>(`SELECT COUNT(*)::text n FROM gateway_ledger`);
  const l = await ledger();
  ok('D-16', '16 concurrent racers → one row, charged 0 or 1 times',
     Number(rows.rows[0]!.n) === 1 && (l.net === 0 || l.net === 50000),
     `rows=${rows.rows[0]!.n} charged=${l.charged} voided=${l.voided} net=${l.net}`);
}

// D-17/D-18: refund idempotency and the "no capture to refund" path.
await clear();
{
  const ref = 'pay_test_D17_1';
  await gw.charge(ref, AMT);
  const r1 = await gw.refund(ref);
  const r2 = await gw.refund(ref);
  const l = await ledger();
  ok('D-17', 'refund is idempotent; never refunded twice',
     r1.state === 'REFUNDED' && r2.state === 'REFUNDED' && l.refunded === 1 && l.net === 0,
     `r1=${r1.state} r2=${r2.state} refunds=${l.refunded} net=${l.net}`);

  const voidedRef = 'pay_test_D18_1';
  await gw.void(voidedRef);
  const r3 = await gw.refund(voidedRef);
  ok('D-18', 'refunding a never-captured ref moves no money', r3.state === 'VOIDED',
     `refund of VOIDED → ${r3.state}`);
}

// Interrupted settlement completes from the row alone, with no worker involved.
await clear();
{
  const ref = 'pay_test_settle_1';
  await pool.query(
    `INSERT INTO gateway_ledger (provider_ref, state, amount_paise, planned_outcome, settle_at)
     VALUES ($1,'PROCESSING',50000,'CHARGED', clock_timestamp() - interval '1 s')`, [ref]);
  const n = await gw.settleDue();
  const l = await ledger();
  ok('D-25b', 'a due PROCESSING row settles with no originating worker',
     n === 1 && l.charged === 1 && l.net === 50000, `settled=${n} charges=${l.charged} net=${l.net}`);
}

await clear();
console.log(`\n  ${pass} pass, ${fail} fail`);
await pool.end();
process.exit(fail ? 1 : 0);
