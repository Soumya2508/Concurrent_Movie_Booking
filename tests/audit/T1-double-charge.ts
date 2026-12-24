/**
 * AUDIT TEST 1 — "Customer charged twice despite idempotency"
 *
 * Exercises the use case DIRECTLY so we can inject a failure in the exact window
 * ChatGPT identified: the gateway has charged, but the application has not yet
 * recorded it. Then we retry with the SAME idempotency key and ask the gateway
 * ledger — not the application — how much the customer actually paid.
 */
import { pool } from '../../src/infra/pool.js';
import { PgShowRepository } from '../../src/adapters/postgres/PgShowRepository.js';
import { PgHoldRepository } from '../../src/adapters/postgres/PgHoldRepository.js';
import { PgBookingRepository } from '../../src/adapters/postgres/PgBookingRepository.js';
import { PgPaymentRepository } from '../../src/adapters/postgres/PgPaymentRepository.js';
import { PgIdempotencyStore } from '../../src/adapters/postgres/PgIdempotencyStore.js';
import { NoopShedder } from '../../src/adapters/redis/NoopShedder.js';
import { SystemClock } from '../../src/adapters/clock/SystemClock.js';
import { InMemoryEventBus } from '../../src/adapters/events/InMemoryEventBus.js';
import { HoldSeatsUseCase } from '../../src/application/HoldSeatsUseCase.js';
import { PayAndConfirmUseCase } from '../../src/application/PayAndConfirmUseCase.js';
import { ReconcilePaymentsUseCase } from '../../src/application/ReconcilePaymentsUseCase.js';
import { hashRequest } from '../../src/application/hashRequest.js';
import { asUserId } from '../../src/domain/ids.js';
import type { Tx } from '../../src/ports/repositories.js';
import type { HoldId } from '../../src/domain/ids.js';
import { Money } from '../../src/domain/money.js';
import { RecordingGateway } from './RecordingGateway.js';
import { randomUUID } from 'node:crypto';

const shows = new PgShowRepository();
const holds = new PgHoldRepository();
const bookings = new PgBookingRepository();
const idem = new PgIdempotencyStore();
const clock = new SystemClock();
const bus = new InMemoryEventBus();

/** A payments repo that fails `settle` the first time — i.e. the gateway charged,
 *  but we could not write that fact down. The crash window, simulated precisely. */
class FlakyPaymentRepo extends PgPaymentRepository {
  failSettleOnce = true;
  override async settle(ref: string, status: 'SUCCEEDED'|'FAILED', tx?: Tx): Promise<void> {
    if (this.failSettleOnce && status === 'SUCCEEDED') {
      this.failSettleOnce = false;
      throw new Error('simulated: lost connection after gateway charged');
    }
    return super.settle(ref, status, tx);
  }
}

async function main() {
  await pool.query(`TRUNCATE payment_attempts, idempotency_keys, bookings, seat_hold_items, seat_holds CASCADE`);
  await RecordingGateway.reset();

  const show = (await shows.listShows())[0]!;
  const userId = asUserId(randomUUID());
  const gateway = new RecordingGateway();
  const payments = new FlakyPaymentRepo();

  const holdUC = new HoldSeatsUseCase(shows, holds, new NoopShedder(), clock, bus);
  const payUC  = new PayAndConfirmUseCase(holds, bookings, payments, idem, gateway, clock, bus, 600);

  const { hold } = await holdUC.execute({
    showId: show.id, userId, quantity: 1, preferContiguous: false, ttlSeconds: 300,
  });
  console.log(`hold ${hold.id.slice(0,8)} for ${hold.amount}`);

  const KEY = `audit-key-${randomUUID()}`;
  const body = hashRequest({ holdId: hold.id, userId });

  // ---- Attempt 1: gateway charges, then recording fails -------------------
  let first = 'n/a';
  try { await payUC.execute(hold.id as HoldId, userId, KEY, body); first = 'succeeded'; }
  catch (e) { first = `threw: ${(e as Error).message.slice(0,50)}`; }
  const afterFirst = await RecordingGateway.net();
  console.log(`attempt 1 -> ${first}`);
  console.log(`   gateway ledger: charges=${afterFirst.charges} refunds=${afterFirst.refunds} net=${Money.fromPaise(afterFirst.netPaise)}`);

  const idemRow = await pool.query(`SELECT key,status FROM idempotency_keys WHERE key=$1`, [KEY]);
  console.log(`   idempotency row after failure: ${idemRow.rowCount ? JSON.stringify(idemRow.rows[0]) : 'DELETED (abandon)'}`);

  // ---- Attempt 2: the client retries with the SAME key ---------------------
  let second = 'n/a';
  try { const r = await payUC.execute(hold.id as HoldId, userId, KEY, body); second = `booking ${r.booking.id.slice(0,8)}`; }
  catch (e) { second = `threw: ${(e as Error).message.slice(0,50)}`; }
  const afterSecond = await RecordingGateway.net();
  console.log(`attempt 2 (same key) -> ${second}`);
  console.log(`   gateway ledger: charges=${afterSecond.charges} refunds=${afterSecond.refunds} net=${Money.fromPaise(afterSecond.netPaise)}`);

  const refs = await pool.query<{provider_ref:string;kind:string}>(`SELECT provider_ref,kind FROM gateway_ledger ORDER BY id`);
  console.log(`   distinct provider_refs at gateway: ${new Set(refs.rows.map(r=>r.provider_ref)).size}`);

  // ---- Does reconciliation clean it up? -----------------------------------
  const rec = new ReconcilePaymentsUseCase(gateway, 0);   // staleAfter = 0s
  const n = await rec.execute();
  const afterRec = await RecordingGateway.net();
  console.log(`reconciliation -> processed ${n} stale attempt(s)`);
  console.log(`   gateway ledger: charges=${afterRec.charges} refunds=${afterRec.refunds} net=${Money.fromPaise(afterRec.netPaise)}`);

  const bookingCount = (await pool.query(`SELECT COUNT(*)::int n FROM bookings`)).rows[0].n;
  console.log(`\nVERDICT`);
  console.log(`   bookings created : ${bookingCount}`);
  console.log(`   times charged    : ${afterRec.charges}`);
  console.log(`   times refunded   : ${afterRec.refunds}`);
  console.log(`   NET PAID BY CUSTOMER: ${Money.fromPaise(afterRec.netPaise)}  (expected: ${hold.amount} for 1 booking)`);
  console.log(`   ${afterRec.netPaise === hold.amount.paise ? 'OK — net charge matches the booking' : '*** DEFECT — net charge does not match ***'}`);
  await pool.end();
}
main().catch(e => { console.error(e); process.exit(1); });
