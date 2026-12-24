import test from 'node:test';
import assert from 'node:assert/strict';
import { call, firstShowId, invariants, resetWorld, seats, setChaos, uuid } from '../helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('expired hold frees its seat with NO sweeper run (lazy expiry)', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;

  // 1-second hold. Nothing will run a sweeper during this test.
  const first = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId: uuid(), seatIds: [target.id], ttlSeconds: 1,
  });
  assert.equal(first.status, 201);

  // While live, a competitor is rejected.
  const blocked = await call('POST', '/api/holds', {
    showId, userId: uuid(), seatIds: [target.id],
  });
  // 409 "that seat is taken" without the shedder; 503 "retry shortly" with it, because
  // the shedder refuses admission and cannot know whether the seat is really held
  // (F-16). Either way the competitor is rejected and no second claim is created.
  assert.ok([409, 503].includes(blocked.status),
    `a live hold must block the competitor, got ${blocked.status}`);

  await sleep(1400);

  // The seat reads as free from the map WITHOUT any cleanup actor having run.
  const map = await seats(showId);
  assert.equal(map.find((s) => s.id === target.id)!.state, 'AVAILABLE',
    'expiry must be a predicate, not a scheduled job');

  // And a competitor can now claim it — the contending writer reclaims it itself.
  const second = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId: uuid(), seatIds: [target.id],
  });
  assert.equal(second.status, 201, 'the next writer must reclaim the stale hold');

  const inv = await invariants();
  assert.ok(inv.allOk, 'no leaked claims after lazy expiry');
});

test('a CONFIRMED hold is never swept, even long after expires_at', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;
  const userId = uuid();

  await setChaos({ declineRate: 0, minLatencyMs: 1, maxLatencyMs: 5 });
  const hold = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId, seatIds: [target.id], ttlSeconds: 1,
  });
  const pay = await call<{ bookingId: string }>(
    'POST', `/api/holds/${hold.body.holdId}/pay`, { userId },
    { 'Idempotency-Key': `k-${uuid()}` });
  assert.equal(pay.status, 201);

  await sleep(1400);
  // Force BOTH the sweeper and payment reconciliation to run.
  await call('POST', '/api/lab/sweep');

  const map = await seats(showId);
  assert.equal(map.find((s) => s.id === target.id)!.state, 'BOOKED',
    'a paid seat must survive the sweeper');

  const inv = await invariants();
  assert.ok(inv.allOk, JSON.stringify(inv.results.filter((r) => !r.ok)));
});

test('REGRESSION (v1 bug): a failed payment must NOT poison the idempotency key', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;
  const userId = uuid();

  const hold = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId, seatIds: [target.id],
  });
  const key = `retry-${uuid()}`;

  // Force the gateway to fail.
  await setChaos({ declineRate: 1, minLatencyMs: 1, maxLatencyMs: 5 });
  const failed = await call('POST', `/api/holds/${hold.body.holdId}/pay`,
    { userId }, { 'Idempotency-Key': key });
  assert.equal(failed.status, 402, 'payment should fail');

  // Now let it succeed and RETRY WITH THE SAME KEY. v1 answered
  // REQUEST_ALREADY_PROCESSED here, forever, while still holding the seat.
  await setChaos({ declineRate: 0, minLatencyMs: 1, maxLatencyMs: 5 });
  const retried = await call<{ bookingId: string }>(
    'POST', `/api/holds/${hold.body.holdId}/pay`, { userId }, { 'Idempotency-Key': key });

  assert.equal(retried.status, 201,
    `a retry after a transient failure must succeed, got ${retried.status} ${JSON.stringify(retried.body)}`);

  const inv = await invariants();
  assert.ok(inv.allOk, 'no money kept without a booking');
});

/**
 * REPLACES: "idempotency key reused with a DIFFERENT body is rejected, not replayed".
 *
 * That test asserted behaviour of the `idempotency_keys` table, which Group D removed
 * deliberately (see README "Payment API semantics" and audit F-04). The guarantee it
 * protected — a client cannot cause two charges — is now enforced on the RESOURCE
 * rather than on a client-supplied header, so this test asserts the stronger property:
 * different keys, no key at all, and concurrent requests all yield exactly one charge.
 */
test('different idempotency keys on one hold still produce exactly ONE charge', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;
  const userId = uuid();
  await setChaos({ declineRate: 0, minLatencyMs: 5, maxLatencyMs: 20, lostResponseRate: 0 });

  const hold = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId, seatIds: [target.id],
  });
  assert.equal(hold.status, 201);

  // Three different keys, plus one request with no key at all, fired together.
  const res = await Promise.all([
    call('POST', `/api/holds/${hold.body.holdId}/pay`, { userId }, { 'Idempotency-Key': `a-${uuid()}` }),
    call('POST', `/api/holds/${hold.body.holdId}/pay`, { userId }, { 'Idempotency-Key': `b-${uuid()}` }),
    call('POST', `/api/holds/${hold.body.holdId}/pay`, { userId }, { 'Idempotency-Key': `c-${uuid()}` }),
    call('POST', `/api/holds/${hold.body.holdId}/pay`, { userId }),
  ]);

  const { body: ledger } = await call<{ charges: number; refunds: number; netPaise: number }>(
    'GET', '/api/lab/ledger');
  const bookingIds = new Set(
    res.map((r) => (r.body as { bookingId?: string })?.bookingId).filter(Boolean));

  console.log(`\n  [4 pays, 3 distinct keys + 1 none] charges=${ledger.charges} ` +
              `bookings=${bookingIds.size} statuses=${[...new Set(res.map((r) => r.status))].join('/')}`);

  assert.equal(ledger.charges, 1, 'the gateway must record exactly one charge');
  assert.equal(ledger.refunds, 0, 'nothing to compensate');
  assert.equal(bookingIds.size, 1, 'exactly one booking');

  const inv = await invariants();
  assert.ok(inv.allOk, JSON.stringify(inv.results.filter((r) => !r.ok)));
});

test('a hold in PAYMENT_PENDING cannot be released out from under the charge', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;
  const userId = uuid();

  // Slow charge, so the hold sits in PAYMENT_PENDING while we try to release it.
  await setChaos({ declineRate: 0, minLatencyMs: 900, maxLatencyMs: 1000 });
  const hold = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId, seatIds: [target.id],
  });

  const paying = call('POST', `/api/holds/${hold.body.holdId}/pay`,
    { userId }, { 'Idempotency-Key': `k-${uuid()}` });
  await sleep(250);

  const release = await call('DELETE', `/api/holds/${hold.body.holdId}?userId=${userId}`);
  assert.equal(release.status, 409, 'must not cancel a seat mid-charge');

  const paid = await paying;
  assert.equal(paid.status, 201, 'the in-flight payment must still complete');

  await setChaos({ declineRate: 0.2, minLatencyMs: 80, maxLatencyMs: 400 });
  const inv = await invariants();
  assert.ok(inv.allOk, JSON.stringify(inv.results.filter((r) => !r.ok)));
});
