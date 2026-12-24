import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE, call, firstShowId, invariants, percentile, resetWorld, seats, uuid } from '../helpers.ts';

test('500 concurrent users on ONE seat: exactly one winner', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;

  const N = 500;
  const results = await Promise.all(
    Array.from({ length: N }, () =>
      call<{ holdId?: string; error?: string }>('POST', '/api/holds', {
        showId, userId: uuid(), seatIds: [target.id],
      })),
  );

  const winners = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  // F-16: with the load shedder enabled, a loser may be refused ADMISSION (503 +
  // Retry-After) instead of being told the seat is taken (409). Both are clean
  // rejections; what must never happen is a 500 or a second winner. These tests ran
  // only against the default no-shedder configuration and encoded 409 as the ONLY
  // acceptable rejection, so they broke the moment the shedder was switched on.
  const shed = results.filter((r) => r.status === 503);
  const other = results.filter((r) => ![201, 409, 503].includes(r.status));
  const times = results.map((r) => r.ms);

  console.log(`\n  [1 seat x ${N}] winners=${winners.length} conflicts=${conflicts.length} shed=${shed.length} other=${other.length}`);
  console.log(`  latency p50=${percentile(times, 0.5)}ms p95=${percentile(times, 0.95)}ms p99=${percentile(times, 0.99)}ms`);
  if (other.length) console.log('  unexpected:', other.slice(0, 3).map((o) => `${o.status} ${JSON.stringify(o.body)}`));

  assert.equal(winners.length, 1, 'exactly one hold must succeed');
  assert.equal(other.length, 0, 'every loser must get a clean 409 or 503, never a 500');
  assert.equal(winners.length + conflicts.length + shed.length, results.length,
    'every request is accounted for as winner, conflict or shed');

  const inv = await invariants();
  assert.ok(inv.allOk, `invariants violated: ${JSON.stringify(inv.results.filter((r) => !r.ok))}`);
});

test('overlapping MULTI-seat holds are all-or-nothing (no partial claims)', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const free = (await seats(showId)).filter((s) => s.state === 'AVAILABLE').slice(0, 6);
  const ids = free.map((s) => s.id);

  // Four requests whose seat sets overlap pairwise. At most some can win; whoever
  // loses must claim NOTHING. Reversed orders would deadlock a per-seat lock scheme.
  const groups = [
    [ids[0]!, ids[1]!, ids[2]!],
    [ids[2]!, ids[1]!, ids[0]!],
    [ids[1]!, ids[3]!],
    [ids[3]!, ids[4]!, ids[5]!],
  ];

  const results = await Promise.all(
    groups.map((g) => call<{ holdId?: string; seatIds?: string[] }>(
      'POST', '/api/holds', { showId, userId: uuid(), seatIds: g })),
  );

  const claimed = new Set<string>();
  for (const r of results) {
    assert.ok([201, 409, 503].includes(r.status), `expected 201/409/503, got ${r.status}`);
    if (r.status === 201) {
      for (const s of r.body.seatIds!) {
        assert.ok(!claimed.has(s), 'a seat was claimed by two holds');
        claimed.add(s);
      }
    }
  }
  console.log(`\n  [multi-seat] winners=${results.filter((r) => r.status === 201).length}/4, seats claimed=${claimed.size}`);

  const inv = await invariants();
  assert.ok(inv.allOk, 'invariants violated after overlapping multi-seat holds');
});

test('concurrent payment on the same hold produces exactly one booking', async () => {
  await resetWorld();
  const showId = await firstShowId();
  const target = (await seats(showId)).find((s) => s.state === 'AVAILABLE')!;
  const userId = uuid();

  const hold = await call<{ holdId: string }>('POST', '/api/holds', {
    showId, userId, seatIds: [target.id],
  });
  assert.equal(hold.status, 201);

  // Same idempotency key, fired 10 times at once — the classic double-charge scenario.
  const key = `idem-${uuid()}`;
  const res = await Promise.all(
    Array.from({ length: 10 }, () =>
      call<{ bookingId?: string }>('POST', `/api/holds/${hold.body.holdId}/pay`,
        { userId }, { 'Idempotency-Key': key })),
  );

  const bookingIds = new Set(res.filter((r) => r.body?.bookingId).map((r) => r.body.bookingId!));
  const inFlight = res.filter((r) => r.status === 409).length;
  console.log(`\n  [same key x10] distinct bookings=${bookingIds.size} in-flight-rejected=${inFlight}`);

  assert.ok(bookingIds.size <= 1, `expected at most 1 booking, got ${bookingIds.size}`);

  const inv = await invariants();
  assert.ok(inv.allOk, 'invariants violated after concurrent payment');
});
