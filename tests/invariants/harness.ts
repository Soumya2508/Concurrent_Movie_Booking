/**
 * Property-based concurrency harness.
 *
 * A scripted scenario proves one behaviour under one interleaving. This generates
 * RANDOM operation sequences, runs them concurrently against the real stack, and
 * asserts the four global invariants after every single run. Every run is driven by
 * a seeded PRNG, so any failure is reproducible from the seed it prints.
 *
 *   npx tsx tests/invariants/harness.ts [runs] [seed]
 */
import { bookableShowId, call, invariants, resetWorld, seats, setChaos, uuid, percentile } from '../helpers.ts';

/** mulberry32 — small, fast, deterministic. */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op = 'HOLD_ONE' | 'HOLD_MANY' | 'HOLD_AUTO' | 'RELEASE' | 'PAY' | 'PAY_DUPLICATE' | 'ABANDON';

const OPS: readonly Op[] = [
  'HOLD_ONE', 'HOLD_ONE', 'HOLD_MANY', 'HOLD_AUTO',
  'RELEASE', 'PAY', 'PAY', 'PAY_DUPLICATE', 'ABANDON',
];

interface LiveHold { holdId: string; userId: string; key: string; }

const RUNS = Number(process.argv[2] ?? 300);
const SEED = Number(process.argv[3] ?? 0xC0FFEE);

const tally: Record<string, number> = {};
const bump = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };

async function main() {
  // Never shows[0] — see tests/helpers.ts bookableShowId().
  const showId = await bookableShowId();
  const allSeats = await seats(showId);

  // Deliberately tiny seat pool: maximum contention per request.
  const POOL = allSeats.slice(0, 8).map((s) => s.id);

  console.log(`\nInvariant harness — ${RUNS} runs, seed 0x${SEED.toString(16).toUpperCase()}, ` +
              `seat pool ${POOL.length}\n`);

  const rand = rng(SEED);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

  let violations = 0;
  let doubleBookings = 0;
  const latencies: number[] = [];
  const t0 = Date.now();

  for (let run = 1; run <= RUNS; run++) {
    // Reset periodically so state does not simply saturate into "everything booked".
    if (run % 10 === 1) {
      await resetWorld();
      await setChaos({
        declineRate: +(rand() * 0.4).toFixed(2),
        minLatencyMs: 1,
        maxLatencyMs: 1 + Math.floor(rand() * 40),
        lostResponseRate: +(rand() * 0.2).toFixed(2),
      });
    }

    // ---- PHASE A: create holds concurrently --------------------------------
    // Holds must exist before pay/release can target them. Running both phases in
    // one Promise.all (the first version of this harness) meant the payment ops
    // always saw an empty list, so invariant I4 was never actually exercised.
    const live: LiveHold[] = [];
    const concurrency = 4 + Math.floor(rand() * 8);

    const holdPlan: Op[] = Array.from({ length: concurrency },
      () => pick(['HOLD_ONE', 'HOLD_ONE', 'HOLD_MANY', 'HOLD_AUTO', 'ABANDON'] as const));

    await Promise.all(holdPlan.map(async () => {
      const userId = uuid();
      const op = pick(['HOLD_ONE', 'HOLD_ONE', 'HOLD_MANY', 'HOLD_AUTO', 'ABANDON'] as const);
      try {
        let body: Record<string, unknown>;
        if (op === 'HOLD_MANY') {
          const n = 2 + Math.floor(rand() * 3);
          body = { showId, userId, seatIds: [...new Set(Array.from({ length: n }, () => pick(POOL)))],
                   ttlSeconds: 2 + Math.floor(rand() * 4) };
        } else if (op === 'HOLD_AUTO') {
          body = { showId, userId, quantity: 1 + Math.floor(rand() * 3),
                   preferContiguous: rand() > 0.5 };
        } else if (op === 'ABANDON') {
          body = { showId, userId, seatIds: [pick(POOL)], ttlSeconds: 1 };
        } else {
          body = { showId, userId, seatIds: [pick(POOL)], ttlSeconds: 2 + Math.floor(rand() * 4) };
        }
        const r = await call<{ holdId: string }>('POST', '/api/holds', body);
        latencies.push(r.ms);
        bump(`${op}:${r.status}`);
        // An ABANDON hold is deliberately left to expire untouched.
        if (r.status === 201 && op !== 'ABANDON') {
          live.push({ holdId: r.body.holdId, userId, key: `k-${uuid()}` });
        }
      } catch (e) {
        bump(`EXCEPTION:${(e as Error).message.slice(0, 40)}`);
      }
    }));

    // ---- PHASE B: operate on those live holds, concurrently -----------------
    await Promise.all(live.map(async (h) => {
      const op = pick(['PAY', 'PAY', 'PAY_DUPLICATE', 'RELEASE', 'NOTHING'] as const);
      try {
        if (op === 'RELEASE') {
          const r = await call('DELETE', `/api/holds/${h.holdId}?userId=${h.userId}`);
          bump(`RELEASE:${r.status}`);
        } else if (op === 'PAY') {
          const r = await call('POST', `/api/holds/${h.holdId}/pay`,
            { userId: h.userId }, { 'Idempotency-Key': h.key });
          latencies.push(r.ms);
          bump(`PAY:${r.status}`);
        } else if (op === 'PAY_DUPLICATE') {
          // The same key fired twice at once: the classic double-charge attempt.
          const both = await Promise.all([
            call('POST', `/api/holds/${h.holdId}/pay`, { userId: h.userId },
              { 'Idempotency-Key': h.key }),
            call('POST', `/api/holds/${h.holdId}/pay`, { userId: h.userId },
              { 'Idempotency-Key': h.key }),
          ]);
          for (const r of both) bump(`PAY_DUP:${r.status}`);
          const ids = new Set(both.map((r) => (r.body as { bookingId?: string })?.bookingId)
                                  .filter(Boolean));
          if (ids.size > 1) { bump('FATAL:DOUBLE_BOOKING_FROM_DUP_KEY'); doubleBookings++; }
        }
      } catch (e) {
        bump(`EXCEPTION:${(e as Error).message.slice(0, 40)}`);
      }
    }));

    // Let some holds lapse, then force the hygiene paths to run on some runs.
    if (run % 7 === 0) {
      await new Promise((r) => setTimeout(r, 1100));
      await call('POST', '/api/lab/sweep');
    }

    const inv = await invariants();
    if (!inv.allOk) {
      violations++;
      console.error(`\n  ✗ RUN ${run} VIOLATED INVARIANTS (reproduce: seed 0x${SEED.toString(16)}, run ${run})`);
      for (const r of inv.results.filter((x) => !x.ok)) {
        console.error(`     ${r.id} ${r.title} — ${r.violations} violation(s)`);
      }
      break;
    }

    if (run % 50 === 0) process.stdout.write(`  ${run}/${RUNS} runs, 0 violations\n`);
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n${'─'.repeat(64)}`);
  console.log(`runs            : ${RUNS}`);
  console.log(`violations      : ${violations}`);
  console.log(`double bookings : ${doubleBookings}`);
  console.log(`wall clock      : ${elapsed}s`);
  console.log(`request latency : p50=${percentile(latencies, 0.5)}ms ` +
              `p95=${percentile(latencies, 0.95)}ms p99=${percentile(latencies, 0.99)}ms ` +
              `(n=${latencies.length})`);
  console.log(`outcomes        :`);
  for (const [k, v] of Object.entries(tally).sort()) console.log(`   ${k.padEnd(22)} ${v}`);
  console.log('─'.repeat(64));

  if (violations > 0 || doubleBookings > 0) process.exit(1);
  console.log(`✓ ${RUNS} randomized concurrent runs, 0 invariant violations\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
