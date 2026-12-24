import { Router } from 'express';
import { pool, poolStats } from '../../infra/pool.js';
import { container } from '../container.js';
import { asyncRoute } from '../errorMapper.js';
import { RedisShedder, isRedisDown } from '../../adapters/redis/RedisShedder.js';
import { NoopShedder } from '../../adapters/redis/NoopShedder.js';
import { allowedFrom, HoldStatus } from '../../domain/holdStateMachine.js';
import { PersistentGateway } from '../../adapters/payment/PersistentGateway.js';
import { counters, resetCounters } from '../../infra/metrics.js';

/**
 * Simulation Lab endpoints.
 *
 * These exist so the frontend can DEMONSTRATE the architecture rather than assert it:
 * check the four invariants live, flip the shedder off, dial the payment failure rate.
 *
 * They are mounted only when LAB_ENABLED !== 'false'. In a real deployment you would
 * leave them off — they are observability and chaos controls, not product surface.
 */
export const labRouter = Router();

/** The four global invariants, evaluated live. Every one must return zero rows. */
const INVARIANTS: readonly { id: string; title: string; sql: string; parameterised?: boolean }[] = [
  {
    id: 'I1',
    title: 'No seat is claimed by more than one hold',
    sql: `SELECT show_id::text, seat_id::text, COUNT(*)::int AS claims
            FROM seat_hold_items GROUP BY show_id, seat_id HAVING COUNT(*) > 1`,
  },
  {
    id: 'I2',
    title: 'Every booking has a CONFIRMED hold',
    sql: `SELECT b.id::text AS booking_id, h.status::text
            FROM bookings b JOIN seat_holds h ON h.id = b.hold_id
           WHERE h.status <> 'CONFIRMED'`,
  },
  {
    id: 'I3',
    title: 'No seat claim belongs to a released or expired hold (no leaked inventory)',
    sql: `SELECT i.seat_id::text, h.status::text
            FROM seat_hold_items i JOIN seat_holds h ON h.id = i.hold_id
           WHERE h.status IN ('RELEASED','EXPIRED')`,
  },
  {
    id: 'I4',
    title: 'No money is kept without a booking and without a refund decision',
    // F-14. This used to read `refunded_at IS NULL`, which flagged a refund that was
    // merely IN PROGRESS. Between the compensation decision committing and the external
    // refund completing, an attempt is SUCCEEDED with no booking and no refunded_at —
    // correct, recoverable, in-flight state, reported as a hard violation. A SIGKILL in
    // that window (D-19) put the dashboard in a red state while nothing was wrong.
    //
    // The real invariant is about money with NO plan to return it. Once
    // refund_required_at is committed, the money is owed back and the outcome is
    // guaranteed by the reconciler, so it belongs in `pending` — and if it stays there
    // past the recovery window, I8 escalates it to a genuine violation.
    sql: `SELECT p.id::text AS payment_id, p.hold_id::text, p.captured_paise
            FROM payment_attempts p LEFT JOIN bookings b ON b.hold_id = p.hold_id
           WHERE p.status = 'SUCCEEDED'
             AND p.refund_required_at IS NULL
             AND b.id IS NULL`,
  },
  {
    id: 'I5',
    title: 'A confirmed booking is never refunded',
    sql: `SELECT b.id::text AS booking_id
            FROM bookings b JOIN payment_attempts p ON p.hold_id = b.hold_id
           WHERE p.refund_required_at IS NOT NULL`,
  },
  {
    id: 'I6',
    title: 'Gateway and application agree on every captured amount',
    // F-17. This used to say `IS DISTINCT FROM`, which makes NULL ≠ 28320 — so in the
    // window between the gateway settling to CHARGED and the application writing the
    // amount back, an attempt with nothing recorded yet read as a DISAGREEMENT. The
    // randomized harness caught it: run 252 of 300 reported an I6 violation while the
    // final state was perfectly consistent.
    //
    // Disagreement means two recorded numbers that differ. "Not written yet" is the
    // in-flight state P1 already reports, and I9 escalates it if it persists.
    sql: `SELECT p.provider_ref, p.captured_paise, g.captured_paise AS gateway_paise
            FROM payment_attempts p JOIN gateway_ledger g ON g.provider_ref = p.provider_ref
           WHERE g.state = 'CHARGED'
             AND p.captured_paise IS NOT NULL
             AND p.captured_paise <> g.captured_paise`,
  },
  {
    id: 'I7',
    title: 'Refunds never exceed captures',
    sql: `SELECT 1 FROM (
            SELECT COUNT(*) FILTER (WHERE state='REFUNDED') AS refunds,
                   COUNT(*) FILTER (WHERE state IN ('CHARGED','REFUNDED')) AS captures
              FROM gateway_ledger) x WHERE x.refunds > x.captures`,
  },
  // ── The two below are the PERMANENT form of a transient state. A pending item is
  // normal; a pending item that has outlived the recovery window is a real problem,
  // because recovery is supposed to be bounded. $1 is the window in seconds.
  {
    id: 'I8',
    title: 'Every recorded refund decision is carried out within the recovery window',
    sql: `SELECT p.id::text AS payment_id, p.refund_reason,
                 EXTRACT(EPOCH FROM clock_timestamp() - p.refund_required_at)::int AS pending_seconds
            FROM payment_attempts p
           WHERE p.refund_required_at IS NOT NULL AND p.refunded_at IS NULL
             AND p.refund_required_at < clock_timestamp() - make_interval(secs => $1)`,
    parameterised: true,
  },
  {
    id: 'I9',
    title: 'Every payment reaches a definite outcome within the recovery window',
    sql: `SELECT p.id::text AS payment_id, p.provider_ref,
                 EXTRACT(EPOCH FROM clock_timestamp() - p.created_at)::int AS unresolved_seconds
            FROM payment_attempts p
           WHERE p.status = 'INITIATED'
             AND p.created_at < clock_timestamp() - make_interval(secs => $1)`,
    parameterised: true,
  },
];

/**
 * TRANSIENT STATES. Expected, bounded, in-flight work — never a violation.
 *
 * The distinction matters for reading the dashboard honestly: "a payment is being
 * worked out" and "the books do not balance" look similar in a row count and are
 * completely different conditions. Anything here that outlives the recovery window is
 * escalated by I8/I9 above, so nothing can hide in this list indefinitely.
 */
const PENDING: readonly { id: string; title: string; sql: string }[] = [
  {
    id: 'P1',
    title: 'Payments awaiting a definite outcome',
    sql: `SELECT COUNT(*)::int AS count,
                 COALESCE(MAX(EXTRACT(EPOCH FROM clock_timestamp() - created_at))::int, 0) AS oldest_seconds
            FROM payment_attempts WHERE status = 'INITIATED'`,
  },
  {
    id: 'P2',
    title: 'Refunds decided, awaiting execution at the gateway',
    sql: `SELECT COUNT(*)::int AS count,
                 COALESCE(MAX(EXTRACT(EPOCH FROM clock_timestamp() - refund_required_at))::int, 0) AS oldest_seconds
            FROM payment_attempts WHERE refund_required_at IS NOT NULL AND refunded_at IS NULL`,
  },
  {
    id: 'P3',
    title: 'Gateway operations not yet settled',
    sql: `SELECT COUNT(*)::int AS count,
                 COALESCE(MAX(EXTRACT(EPOCH FROM clock_timestamp() - created_at))::int, 0) AS oldest_seconds
            FROM gateway_ledger WHERE state = 'PROCESSING'`,
  },
];

/** How long recovery is allowed to take before a pending item becomes a violation. */
const RECOVERY_SLA_SECONDS = Number(process.env.RECOVERY_SLA_SECONDS ?? 120);

labRouter.get('/invariants', asyncRoute(async (req, res) => {
  // Tests shorten the window to make "stuck" reachable without waiting two minutes.
  const slaRaw = Number(req.query.recoverySlaSeconds);
  const sla = Number.isFinite(slaRaw) && slaRaw >= 0 ? slaRaw : RECOVERY_SLA_SECONDS;

  const results = [];
  for (const inv of INVARIANTS) {
    const r = inv.parameterised ? await pool.query(inv.sql, [sla]) : await pool.query(inv.sql);
    results.push({
      id: inv.id,
      title: inv.title,
      violations: r.rowCount ?? 0,
      ok: (r.rowCount ?? 0) === 0,
      sample: r.rows.slice(0, 5),
    });
  }

  const pending = [];
  for (const p of PENDING) {
    const row = (await pool.query<{ count: number; oldest_seconds: number }>(p.sql)).rows[0]!;
    pending.push({ id: p.id, title: p.title, count: row.count, oldestSeconds: row.oldest_seconds });
  }

  res.json({
    // allOk covers HARD invariants only. In-flight work must not turn the board red.
    allOk: results.every((r) => r.ok),
    results,
    pending,
    pendingTotal: pending.reduce((n, p) => n + p.count, 0),
    recoverySlaSeconds: sla,
  });
}));

/** Live counts for the dashboard. */
/**
 * Live counts for the dashboard.
 *
 * `?showId=` scopes the inventory and booking figures to ONE show; process counters
 * (deadlocks, retries, shed rejections) are inherently global and are always reported
 * under `global`, so the two can never be read as the same thing. The UI labels them
 * separately for the same reason.
 */
labRouter.get('/stats', asyncRoute(async (req, res) => {
  const showId = typeof req.query.showId === 'string' && req.query.showId ? req.query.showId : null;

  const scoped = await pool.query<{
    seats: number; held: number; booked: number; holds_active: number; bookings: number;
  }>(`
    SELECT
      (SELECT COUNT(*)::int FROM seats WHERE $1::uuid IS NULL OR show_id = $1::uuid) AS seats,
      (SELECT COUNT(*)::int FROM seat_holds
         WHERE status IN ('HELD','PAYMENT_PENDING') AND expires_at > clock_timestamp()
           AND ($1::uuid IS NULL OR show_id = $1::uuid)) AS holds_active,
      (SELECT COUNT(*)::int FROM bookings b JOIN seat_holds h ON h.id = b.hold_id
         WHERE $1::uuid IS NULL OR h.show_id = $1::uuid) AS bookings,
      (SELECT COUNT(*)::int FROM seat_hold_items i JOIN seat_holds h ON h.id = i.hold_id
         WHERE h.status = 'CONFIRMED' AND ($1::uuid IS NULL OR i.show_id = $1::uuid)) AS booked,
      (SELECT COUNT(*)::int FROM seat_hold_items i JOIN seat_holds h ON h.id = i.hold_id
         WHERE h.status IN ('HELD','PAYMENT_PENDING') AND h.expires_at > clock_timestamp()
           AND ($1::uuid IS NULL OR i.show_id = $1::uuid)) AS held`,
    [showId]);

  // Payment and money figures, scoped the same way.
  const pay = await pool.query<Record<string, string>>(`
    SELECT
      COUNT(*) FILTER (WHERE p.status='SUCCEEDED' AND p.refund_required_at IS NULL) AS succeeded,
      COUNT(*) FILTER (WHERE p.status='FAILED')                                     AS failed,
      COUNT(*) FILTER (WHERE p.status='INITIATED')                                  AS unresolved,
      COUNT(*) FILTER (WHERE p.refund_required_at IS NOT NULL AND p.refunded_at IS NULL) AS refund_pending,
      COUNT(*) FILTER (WHERE p.refunded_at IS NOT NULL)                             AS refunded,
      COALESCE(SUM(p.captured_paise) FILTER (WHERE p.refunded_at IS NULL), 0)       AS net_paise
      FROM payment_attempts p JOIN seat_holds h ON h.id = p.hold_id
     WHERE $1::uuid IS NULL OR h.show_id = $1::uuid`, [showId]);

  const s = scoped.rows[0]!;
  const p = pay.rows[0]!;
  const n = (k: string) => Number(p[k]);

  res.json({
    scope: showId ? { kind: 'show', showId } : { kind: 'global' },
    // ── inventory and bookings: scoped when showId is given ──
    seats: s.seats,
    held: s.held,
    booked: s.booked,
    available: s.seats - s.held - s.booked,
    activeHolds: s.holds_active,
    bookings: s.bookings,
    payments: {
      succeeded: n('succeeded'),
      failed: n('failed'),
      // In flight, NOT failures. The dashboard must not colour these red.
      unresolved: n('unresolved'),
      refundPending: n('refund_pending'),
      refunded: n('refunded'),
      netPaise: n('net_paise'),
    },
    // ── process-wide counters: never scoped, so never mistaken for show figures ──
    global: {
      ...counters,
      shedder: container.shedder.name,
      redisDown: isRedisDown(),
      pool: {
        waits: poolStats.waits,
        avgWaitMs: poolStats.waits ? +(poolStats.totalWaitMs / poolStats.waits).toFixed(2) : 0,
        maxWaitMs: poolStats.maxWaitMs,
        size: pool.totalCount, idle: pool.idleCount, queued: pool.waitingCount,
      },
    },
  });
}));

labRouter.get('/config', (_req, res) => {
  res.json({
    shedder: container.shedder.name,
    redisDown: isRedisDown(),
    payment: container.gateway.faults,
  });
});

/** Chaos controls. Everything here is reversible and affects no stored data. */
labRouter.post('/config', asyncRoute(async (req, res) => {
  const body = req.body ?? {};

  if (body.shedder === 'noop')  container.shedder = new NoopShedder();
  if (body.shedder === 'redis') container.shedder = new RedisShedder();

  const f = container.gateway.faults;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (typeof body.failureRate === 'number')      f.declineRate = clamp(body.failureRate);
  if (typeof body.declineRate === 'number')      f.declineRate = clamp(body.declineRate);
  if (typeof body.lostResponseRate === 'number') f.lostResponseRate = clamp(body.lostResponseRate);
  if (typeof body.refundLostResponseRate === 'number') f.refundLostResponseRate = clamp(body.refundLostResponseRate);
  if (typeof body.minLatencyMs === 'number')     f.minLatencyMs = Math.max(0, body.minLatencyMs);
  if (typeof body.maxLatencyMs === 'number')     f.maxLatencyMs = Math.max(0, body.maxLatencyMs);
  if (typeof body.gatewayUnavailable === 'boolean') f.unavailable = body.gatewayUnavailable;

  res.json({ shedder: container.shedder.name, payment: f });
}));

/** The timeouts actually in force on a POOLED connection (Group B evidence). */
labRouter.get('/pg-settings', asyncRoute(async (_req, res) => {
  const r = await pool.query<{ name: string; setting: string }>(
    `SELECT name, setting FROM pg_settings
      WHERE name IN ('lock_timeout','statement_timeout','idle_in_transaction_session_timeout')`);
  res.json(Object.fromEntries(r.rows.map((x) => [x.name, x.setting])));
}));

/** The hold state machine, served to the UI so the diagram is generated from the real table. */
labRouter.get('/state-machine', (_req, res) => {
  res.json(Object.values(HoldStatus).map((s) => ({ state: s, allowedNext: allowedFrom(s) })));
});

/** Reset the world between simulation runs. Demo convenience, clearly destructive. */
labRouter.post('/reset', asyncRoute(async (_req, res) => {
  await pool.query(`TRUNCATE gateway_ledger, payment_attempts, bookings, seat_hold_items, seat_holds CASCADE`);
  // The shedder holds short-TTL keys that outlive a truncate. Clearing Postgres
  // alone would leave stale keys rejecting seats that are in fact free — a false
  // rejection, not a correctness bug, but it makes a reset mean what it says.
  const flushed = await RedisShedder.flushAll();
  poolStats.waits = 0; poolStats.totalWaitMs = 0; poolStats.maxWaitMs = 0;
  resetCounters();
  res.json({ ok: true, shedKeysFlushed: flushed });
}));

/** Independent financial audit: exact charges, refunds and net from the gateway's
 *  own ledger, never from the application's view of what it thinks happened. */
labRouter.get('/ledger', asyncRoute(async (_req, res) => {
  res.json(await PersistentGateway.ledger());
}));

/** Run payment reconciliation on demand (tests drive this instead of waiting 20s). */
labRouter.post('/reconcile', asyncRoute(async (req, res) => {
  // Tests pass staleAfterSeconds=0 rather than waiting out the production threshold.
  const stale = req.query.staleAfterSeconds === undefined
    ? undefined : Number(req.query.staleAfterSeconds);
  res.json(await container.reconcile.execute(Number.isFinite(stale!) ? stale : undefined));
}));

/**
 * Expire a reservation NOW, as an abandoned one would expire on its own.
 *
 * The lab needs this because starting a payment deliberately extends the active
 * deadline by the payment window — a seat must not be cancelled under an in-flight
 * charge — so a short ttlSeconds is not enough to reach the compensation path from a
 * browser. The backend suites do the same thing with direct SQL.
 */
labRouter.post('/expire-hold/:holdId', asyncRoute(async (req, res) => {
  const r = await pool.query(
    `UPDATE seat_holds SET expires_at = clock_timestamp() - interval '1 second'
      WHERE id = $1 RETURNING status::text`, [req.params.holdId]);
  if (!r.rowCount) { res.status(404).json({ error: 'HOLD_NOT_FOUND' }); return; }
  res.json({ ok: true, status: r.rows[0]!.status });
}));

/** Force the hygiene sweeper + payment reconciliation to run now. */
labRouter.post('/sweep', asyncRoute(async (_req, res) => {
  const swept = await container.holds.sweepExpired(new Date());
  const reconciled = await container.reconcile.execute();
  res.json({ sweptHolds: swept, reconciledPayments: reconciled });
}));
