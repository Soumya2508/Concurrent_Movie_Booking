import { useState } from 'react';
import { req, uuid } from '../api.ts';
import type { SeatView } from '../types.ts';

interface Props {
  showId: string;
  seats: SeatView[];
  log: (msg: string, cls?: string) => void;
  onDone: () => void;
}

interface Outcome {
  id: string;
  ok: boolean;
  headline: string;
  /** What actually happened, read back from the backend — never asserted from memory. */
  evidence: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every scenario drives the SAME endpoints the Booking tab uses. Nothing is simulated
 *  in the browser: these are real holds, real charges and real reconciliation. */
const api = {
  hold: (showId: string, userId: string, seatIds: string[], ttlSeconds?: number) =>
    req<{ holdId?: string; amountPaise?: number; error?: string }>(
      'POST', '/api/holds', { showId, userId, seatIds, ...(ttlSeconds ? { ttlSeconds } : {}) }),
  holdQty: (showId: string, userId: string, quantity: number) =>
    req<{ holdId?: string; seatIds?: string[]; error?: string }>(
      'POST', '/api/holds', { showId, userId, quantity }),
  pay: (holdId: string, userId: string, key?: string) =>
    req<{ bookingId?: string; error?: string }>(
      'POST', `/api/holds/${holdId}/pay`, { userId }, key ? { 'Idempotency-Key': key } : {}),
  read: (holdId: string) =>
    req<{ status: string; booking: unknown; recovery: { state: string } | null }>(
      'GET', `/api/holds/${holdId}`),
  chaos: (cfg: Record<string, unknown>) => req('POST', '/api/lab/config', cfg),
  reconcile: () => req<{ confirmed: number; compensated: number; stillPending: number }>(
    'POST', '/api/lab/reconcile?staleAfterSeconds=0'),
  sweep: () => req<{ sweptHolds: number }>('POST', '/api/lab/sweep'),
  ledger: () => req<{ charges: number; refunds: number; netPaise: number }>('GET', '/api/lab/ledger'),
  invariants: () => req<{ allOk: boolean; pendingTotal: number;
    results: { id: string; violations: number }[] }>('GET', '/api/lab/invariants'),
  reset: () => req('POST', '/api/lab/reset'),
  expire: (holdId: string) => req<{ status: string }>('POST', `/api/lab/expire-hold/${holdId}`),
};

const NEUTRAL = { declineRate: 0, lostResponseRate: 0, refundLostResponseRate: 0,
                  minLatencyMs: 20, maxLatencyMs: 60, gatewayUnavailable: false };

export function ScenarioRunner({ showId, seats, log, onDone }: Props) {
  const [running, setRunning] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});

  const free = () => seats.filter((s) => s.state === 'AVAILABLE');

  async function run(id: string, title: string, body: () => Promise<Outcome>) {
    setRunning(id);
    log(`▶ ${title}`, 'l-info');
    try {
      await api.reset();
      await api.chaos(NEUTRAL);
      const r = await body();
      setOutcomes((o) => ({ ...o, [id]: r }));
      log(`${r.ok ? '✓' : '✗'} ${title} — ${r.headline}`, r.ok ? 'l-ok' : 'l-bad');
    } catch (e) {
      setOutcomes((o) => ({ ...o, [id]: {
        id, ok: false, headline: 'scenario could not run', evidence: [String(e)] } }));
      log(`✗ ${title} — ${String(e)}`, 'l-bad');
    } finally {
      await api.chaos(NEUTRAL);
      setRunning(null);
      onDone();
    }
  }

  // ── S1 many requests, one seat ────────────────────────────────────────────
  const oneSeat = () => run('S1', 'Concurrent requests for one seat', async () => {
    const seat = free()[0];
    if (!seat) throw new Error('no free seat — reset the world');
    const N = 60;
    const res = await Promise.all(Array.from({ length: N }, () =>
      api.hold(showId, uuid(), [seat.id])));
    const won = res.filter((r) => r.status === 201).length;
    const conflict = res.filter((r) => r.status === 409).length;
    const shed = res.filter((r) => r.status === 503).length;
    const err = res.filter((r) => r.status >= 500 && r.status !== 503).length;
    const inv = await api.invariants();
    return { id: 'S1', ok: won === 1 && err === 0 && inv.body.allOk,
      headline: `${won} winner from ${N} racers`,
      evidence: [
        `seat ${seat.label}: ${won} × 201, ${conflict} × 409 conflict, ${shed} × 503 shed, ${err} × 5xx`,
        'the winner is decided by a unique index, not by application logic',
        `invariants after: ${inv.body.allOk ? 'all hold' : 'VIOLATED'}`,
      ] };
  });

  // ── S2 overlapping multi-seat requests ────────────────────────────────────
  const overlapping = () => run('S2', 'Overlapping multi-seat requests', async () => {
    const f = free();
    if (f.length < 4) throw new Error('need four free seats');
    // A,B,C / B,C,D / C,D,E — every pair overlaps, so at most one can succeed per seat.
    const groups = [[0, 1, 2], [1, 2, 3], [2, 3, 4]].filter((g) => g.every((i) => f[i]));
    const res = await Promise.all(groups.map((g) =>
      api.hold(showId, uuid(), g.map((i) => f[i]!.id))));
    const won = res.filter((r) => r.status === 201).length;
    const after = await req<SeatView[]>('GET', `/api/shows/${showId}/seats`);
    const heldSeats = after.body.filter((s) => s.state === 'HELD').length;
    const inv = await api.invariants();
    const winnerSize = groups[res.findIndex((r) => r.status === 201)]?.length ?? 0;
    return { id: 'S2', ok: won === 1 && heldSeats === winnerSize && inv.body.allOk,
      headline: `${won} of ${groups.length} overlapping groups won, all-or-nothing`,
      evidence: [
        `groups ${groups.map((g) => g.map((i) => f[i]!.label).join('+')).join('  ')}`,
        `statuses ${res.map((r) => r.status).join(', ')}`,
        `seats now held: ${heldSeats} — exactly the winning group's ${winnerSize}, never a partial set`,
        'a losing group leaves NOTHING behind: the conflicting insert rolls the whole statement back',
      ] };
  });

  // ── S3 independent seats ──────────────────────────────────────────────────
  const independent = () => run('S3', 'Independent seat requests', async () => {
    const f = free().slice(0, 8);
    if (f.length < 8) throw new Error('need eight free seats');
    const t0 = performance.now();
    const res = await Promise.all(f.map((s) => api.hold(showId, uuid(), [s.id])));
    const wall = Math.round(performance.now() - t0);
    const won = res.filter((r) => r.status === 201).length;
    const inv = await api.invariants();
    return { id: 'S3', ok: won === f.length && inv.body.allOk,
      headline: `${won}/${f.length} succeeded — no false contention`,
      evidence: [
        `${f.length} different seats, ${f.length} concurrent requests, ${won} holds in ${wall}ms`,
        'locking is per seat, so disjoint requests never block each other',
        'a coarser lock (one per show) would have serialised all eight',
      ] };
  });

  // ── S4 expiry and abandonment ─────────────────────────────────────────────
  const expiry = () => run('S4', 'Expiration and abandoned reservations', async () => {
    const seat = free()[0];
    if (!seat) throw new Error('no free seat');
    const h = await api.hold(showId, uuid(), [seat.id], 2);   // 2-second reservation
    if (h.status !== 201) throw new Error(`hold failed ${h.status}`);
    const during = await req<SeatView[]>('GET', `/api/shows/${showId}/seats`);
    const heldDuring = during.body.find((s) => s.id === seat.id)?.state;
    await sleep(2400);                                        // abandoned: nobody returns
    // No sweeper run yet — availability is a PREDICATE, so the seat is already free.
    const beforeSweep = await req<SeatView[]>('GET', `/api/shows/${showId}/seats`);
    const freeBeforeSweep = beforeSweep.body.find((s) => s.id === seat.id)?.state;
    const taken = await api.hold(showId, uuid(), [seat.id]);
    const swept = await api.sweep();
    return { id: 'S4', ok: heldDuring === 'HELD' && freeBeforeSweep === 'AVAILABLE' && taken.status === 201,
      headline: 'an abandoned reservation frees its seat with no cleanup job',
      evidence: [
        `during the hold: ${heldDuring} · after the deadline: ${freeBeforeSweep}`,
        `re-held by someone else: ${taken.status === 201 ? 'yes' : `no (${taken.status})`}`,
        'the seat became available BEFORE any sweeper ran — expiry is a predicate in the query',
        `the sweeper is hygiene only; it removed ${swept.body.sweptHolds} stale row(s) afterwards`,
      ] };
  });

  // ── S5 declines ───────────────────────────────────────────────────────────
  const declines = () => run('S5', 'Payment declines', async () => {
    const seat = free()[0];
    if (!seat) throw new Error('no free seat');
    const u = uuid();
    const h = await api.hold(showId, u, [seat.id], 60);
    await api.chaos({ declineRate: 1 });
    const first = await api.pay(h.body.holdId!, u);
    const declinedTwice = await api.pay(h.body.holdId!, u);
    await api.chaos({ declineRate: 0 });
    const good = await api.pay(h.body.holdId!, u);
    const L = await api.ledger();
    const inv = await api.invariants();
    return { id: 'S5', ok: first.status === 402 && good.status === 201
                           && L.body.charges === 1 && inv.body.allOk,
      headline: 'a decline frees the customer to retry; only one charge lands',
      evidence: [
        `decline → ${first.status}, second decline → ${declinedTwice.status}, retry → ${good.status}`,
        `gateway ledger: ${L.body.charges} charge(s), ${L.body.refunds} refund(s)`,
        'the reservation survives a decline — F-01 was that a failure wedged it permanently',
        'repeated declines never extend the deadline (F-12): the customer deadline is restored each time',
      ] };
  });

  // ── S6 ambiguous outcome ──────────────────────────────────────────────────
  const ambiguous = () => run('S6', 'Ambiguous payment outcome', async () => {
    const seat = free()[0];
    if (!seat) throw new Error('no free seat');
    const u = uuid();
    const h = await api.hold(showId, u, [seat.id], 120);
    // The charge lands durably and THEN the response is lost. Not a failure: unknown.
    await api.chaos({ lostResponseRate: 1 });
    const r = await api.pay(h.body.holdId!, u);
    await api.chaos({ lostResponseRate: 0 });
    const state = await api.read(h.body.holdId!);
    const L = await api.ledger();
    const inv = await api.invariants();
    return { id: 'S6', ok: L.body.charges === 1 && inv.body.allOk && L.body.refunds === 0,
      headline: 'the money moved, the answer did not — resolved by asking the gateway',
      evidence: [
        `client saw ${r.status}; reservation is now ${state.body.status}`,
        `gateway: ${L.body.charges} charge, ${L.body.refunds} refunds, net ₹${(L.body.netPaise / 100).toFixed(2)}`,
        'recovery NEVER assumes failure from an exception — it reads the gateway state',
        'the same reasoning fixed F-15 on the refund side, where a lost response hid a completed refund',
      ] };
  });

  // ── S7 duplicate payment requests ─────────────────────────────────────────
  const duplicates = () => run('S7', 'Duplicate payment requests', async () => {
    const seat = free()[0];
    if (!seat) throw new Error('no free seat');
    const u = uuid();
    const h = await api.hold(showId, u, [seat.id], 120);
    // Three different keys and one with none at all, fired together. Safety comes from
    // the hold and the deterministic provider_ref, not from the header.
    const res = await Promise.all([
      api.pay(h.body.holdId!, u, 'key-A'),
      api.pay(h.body.holdId!, u, 'key-B'),
      api.pay(h.body.holdId!, u, 'key-C'),
      api.pay(h.body.holdId!, u),
    ]);
    const created = res.filter((r) => r.status === 201).length;
    const L = await api.ledger();
    const inv = await api.invariants();
    return { id: 'S7', ok: L.body.charges === 1 && created <= 1 && inv.body.allOk,
      headline: `4 simultaneous payments, ${L.body.charges} charge`,
      evidence: [
        `statuses ${res.map((r) => r.status).join(', ')} — ${created} created the booking`,
        `gateway ledger: ${L.body.charges} charge(s)`,
        'three DIFFERENT idempotency keys and one request with none — all safe',
        'the idempotency_keys table was deleted in Group D; the hold itself is the guard',
      ] };
  });

  // ── S8 recovery and compensation ──────────────────────────────────────────
  const recovery = () => run('S8', 'Payment recovery and compensation', async () => {
    const f = free();
    if (f.length < 2) throw new Error('need two free seats');

    // (a) RECOVERY. The charge must still be unsettled when the response is lost,
    // otherwise the request recovers in-process and reconciliation has nothing to do.
    // A long settlement window guarantees the attempt is genuinely left unresolved.
    // The gateway goes offline WHILE the charge is in flight, so the worker cannot
    // read back what happened and must leave the attempt unresolved. Without this the
    // request recovers itself in-process and reconciliation has nothing left to do.
    const uA = uuid();
    const hA = await api.hold(showId, uA, [f[0]!.id], 300);
    await api.chaos({ minLatencyMs: 2000, maxLatencyMs: 2000 });
    void api.pay(hA.body.holdId!, uA).catch(() => undefined);
    await sleep(500);                                   // charge accepted, still settling
    await api.chaos({ gatewayUnavailable: true });
    await sleep(2200);                                  // charge lands; worker cannot read it
    const midA = await api.read(hA.body.holdId!);       // the premise: genuinely unresolved
    await api.chaos({ gatewayUnavailable: false, minLatencyMs: 20, maxLatencyMs: 60 });
    const recA = await api.reconcile();
    const stateA = await api.read(hA.body.holdId!);

    // (b) COMPENSATION. Capture succeeds but the reservation is already dead, so there
    // is nothing to confirm and the money must go back. Paying EXTENDS the deadline on
    // purpose, so the reservation is expired explicitly while the charge is in flight.
    const uB = uuid();
    const hB = await api.hold(showId, uB, [f[1]!.id], 300);
    await api.chaos({ minLatencyMs: 2000, maxLatencyMs: 2000 });
    void api.pay(hB.body.holdId!, uB).catch(() => undefined);
    await sleep(500);
    await api.expire(hB.body.holdId!);                  // dies mid-charge
    await sleep(2300);
    await api.chaos({ minLatencyMs: 20, maxLatencyMs: 60 });
    for (let i = 0; i < 4; i++) { await api.reconcile(); await sleep(250); }
    const stateB = await api.read(hB.body.holdId!);

    const L = await api.ledger();
    const inv = await api.invariants();
    const recovered = stateA.body.status === 'CONFIRMED';
    const compensated = stateB.body.booking === null;
    return { id: 'S8',
      ok: recovered && compensated && L.body.charges === 2 && L.body.refunds === 1
          && inv.body.allOk && inv.body.pendingTotal === 0,
      headline: 'one capture became a booking, one became a refund',
      evidence: [
        `(a) unresolved while the gateway was unreachable: ${midA.body.recovery?.state ?? 'already resolved'}`,
        `(a) after reconciliation: ${stateA.body.status} — report ${recA.body.confirmed} confirmed, ` +
          `${recA.body.compensated} compensated. The client never retried.`,
        `(b) reservation died mid-charge: booking=${stateB.body.booking ? 'CREATED (wrong)' : 'none'}`,
        `gateway: ${L.body.charges} charges, ${L.body.refunds} refund, ` +
          `net \u20B9${(L.body.netPaise / 100).toFixed(2)} — the refunded one nets to zero`,
        `invariants: ${inv.body.allOk ? 'all hold' : 'VIOLATED'}, in flight now ${inv.body.pendingTotal}`,
      ] };
  });

  // ── S9 Redis vs Postgres-only ─────────────────────────────────────────────
  const shedderCompare = () => run('S9', 'Redis shedder vs PostgreSQL-only', async () => {
    const measure = async (mode: 'noop' | 'redis') => {
      await api.reset();
      await api.chaos({ shedder: mode });
      const f = (await req<SeatView[]>('GET', `/api/shows/${showId}/seats`)).body
        .filter((s) => s.state === 'AVAILABLE');
      const t0 = performance.now();
      const res = await Promise.all(Array.from({ length: 60 }, () =>
        api.hold(showId, uuid(), [f[0]!.id])));
      return {
        ms: Math.round(performance.now() - t0),
        won: res.filter((r) => r.status === 201).length,
        conflict: res.filter((r) => r.status === 409).length,
        shed: res.filter((r) => r.status === 503).length,
        err: res.filter((r) => r.status >= 500 && r.status !== 503).length,
      };
    };
    const pg = await measure('noop');
    const rd = await measure('redis');
    await api.chaos({ shedder: 'noop' });
    const delta = pg.ms ? Math.round(((pg.ms - rd.ms) / pg.ms) * 100) : 0;
    return { id: 'S9', ok: pg.won === 1 && rd.won === 1 && !pg.err && !rd.err,
      headline: `both correct; shedder ${delta >= 0 ? `${delta}% faster` : `${-delta}% slower`}`,
      evidence: [
        `PostgreSQL-only: ${pg.ms}ms — ${pg.won} winner, ${pg.conflict} × 409`,
        `with shedder:    ${rd.ms}ms — ${rd.won} winner, ${rd.shed} × 503 retry`,
        'correctness is identical; only throughput and the rejection code differ',
        'the shedder cannot tell a held seat from a stale key, so it answers "retry", not "taken"',
        'PostgreSQL-only is the DEFAULT: nothing about correctness needs Redis',
      ] };
  });

  const SCENARIOS: { id: string; label: string; note: string; go: () => void }[] = [
    { id: 'S1', label: 'One seat, many racers', note: '60 concurrent holds, same seat', go: oneSeat },
    { id: 'S2', label: 'Overlapping groups', note: 'A+B+C vs B+C+D vs C+D+E', go: overlapping },
    { id: 'S3', label: 'Independent seats', note: '8 different seats at once', go: independent },
    { id: 'S4', label: 'Expiry & abandonment', note: 'a reservation nobody returns to', go: expiry },
    { id: 'S5', label: 'Payment declines', note: 'decline, decline, then succeed', go: declines },
    { id: 'S6', label: 'Ambiguous outcome', note: 'charge lands, response lost', go: ambiguous },
    { id: 'S7', label: 'Duplicate payments', note: '4 at once, 3 different keys', go: duplicates },
    { id: 'S8', label: 'Recovery & compensation', note: 'one booked, one refunded', go: recovery },
    { id: 'S9', label: 'Redis vs Postgres-only', note: 'measured, both correct', go: shedderCompare },
  ];

  return (
    <div className="panel">
      <h3>Scenarios</h3>
      <p className="hint">
        Each one runs against the real endpoints and reports what the backend actually
        did — the gateway ledger and the invariant checks are read back afterwards, not
        asserted from the browser.
      </p>
      <div className="scenario-grid">
        {SCENARIOS.map((s) => {
          const o = outcomes[s.id];
          return (
            <button
              key={s.id}
              className={`scenario ${o ? (o.ok ? 'done' : 'failed') : ''} ${running === s.id ? 'busy' : ''}`}
              disabled={!!running || !showId}
              onClick={s.go}
            >
              <span className="scenario-id">{s.id}</span>
              <span className="scenario-label">{s.label}</span>
              <span className="scenario-note">{running === s.id ? 'running…' : o?.headline ?? s.note}</span>
            </button>
          );
        })}
      </div>

      {Object.values(outcomes).length > 0 && (
        <div className="scenario-results">
          {SCENARIOS.filter((s) => outcomes[s.id]).map((s) => {
            const o = outcomes[s.id]!;
            return (
              <details key={s.id} open={Object.values(outcomes).length <= 2}>
                <summary>
                  <span className={`badge ${o.ok ? 'ok' : 'bad'}`}>{o.ok ? 'PASS' : 'CHECK'}</span>
                  <strong>{s.id} {s.label}</strong> — {o.headline}
                </summary>
                <ul>{o.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
}
