import type { InvariantResult, PendingState, Stats } from '../types.ts';

interface Props {
  results: InvariantResult[];
  pending: PendingState[];
  allOk: boolean;
  recoverySlaSeconds: number;
  checkedAt: string;
}

/**
 * Two kinds of row, deliberately not mixed.
 *
 * A VIOLATION means the books do not balance and never will on their own. A PENDING
 * item means bounded work is still in flight. They used to look identical here, and
 * F-14 was exactly that confusion: a refund that had been decided but not yet carried
 * out turned the board red while nothing was wrong.
 */
export function InvariantPanel({ results, pending, allOk, recoverySlaSeconds, checkedAt }: Props) {
  const inFlight = pending.reduce((n, p) => n + p.count, 0);
  return (
    <div className="panel">
      <div className="panel-head">
        <h3>Invariants</h3>
        <span className={`badge ${allOk ? 'ok' : 'bad'}`}>{allOk ? 'ALL HOLD' : 'VIOLATED'}</span>
        {inFlight > 0 && <span className="badge warn">{inFlight} in flight</span>}
        <span className="hint mono">{checkedAt}</span>
      </div>

      <ul className="inv">
        {results.map((r) => (
          <li key={r.id} className={r.ok ? 'ok' : 'bad'}>
            <span className="inv-id">{r.id}</span>
            <span className="inv-title">{r.title}</span>
            <span className="inv-count">{r.ok ? '0' : r.violations}</span>
          </li>
        ))}
      </ul>

      <div className="pending-block">
        <div className="pending-head">
          In flight — expected, not violations
          <span className="hint">escalates after {recoverySlaSeconds}s (I8 / I9)</span>
        </div>
        <ul className="inv pending">
          {pending.map((p) => (
            <li key={p.id} className={p.count === 0 ? 'idle' : 'busy'}>
              <span className="inv-id">{p.id}</span>
              <span className="inv-title">{p.title}</span>
              <span className="inv-count">
                {p.count}{p.count > 0 && p.oldestSeconds > 0 ? ` · ${p.oldestSeconds}s` : ''}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const showName = (s: Stats) => (s.scope.kind === 'show' ? 'this show' : 'all shows');

/**
 * Inventory and money for the SELECTED SHOW; process counters for the whole backend.
 * The two are visually separated because a seat count and a deadlock count are not
 * comparable quantities and a single grid of numbers invites reading them as one.
 */
export function StatsPanel({ stats }: { stats: Stats | null }) {
  if (!stats) return <div className="panel"><h3>Metrics</h3><p className="hint">loading…</p></div>;
  const p = stats.payments;
  const g = stats.global;
  const money = (paise: number) => `\u20B9${(paise / 100).toLocaleString('en-IN')}`;

  return (
    <div className="panel">
      <div className="panel-head">
        <h3>Metrics</h3>
        <span className="badge info">scope: {showName(stats)}</span>
      </div>

      <div className="metric-rows">
        <div className="metric-row">
          <span className="metric-label">Seats</span>
          <span className="stat"><b>{stats.available}</b><i>free</i></span>
          <span className="stat"><b>{stats.held}</b><i>held</i></span>
          <span className="stat"><b>{stats.booked}</b><i>booked</i></span>
          <span className="stat"><b>{stats.bookings}</b><i>bookings</i></span>
        </div>

        <div className="metric-row">
          <span className="metric-label">Payments</span>
          <span className="stat"><b>{p.succeeded}</b><i>settled</i></span>
          <span className="stat"><b>{p.failed}</b><i>declined</i></span>
          <span className={`stat ${p.unresolved ? 'pend' : ''}`}><b>{p.unresolved}</b><i>unresolved</i></span>
          <span className={`stat ${p.refundPending ? 'pend' : ''}`}><b>{p.refundPending}</b><i>refunding</i></span>
          <span className="stat"><b>{p.refunded}</b><i>refunded</i></span>
          <span className="stat wide"><b>{money(p.netPaise)}</b><i>net held</i></span>
        </div>
      </div>

      <div className="metric-rows global">
        <div className="metric-row">
          <span className="metric-label">Backend <i>(all shows)</i></span>
          <span className={`stat ${g.recoveredPayments ? 'good' : ''}`}>
            <b>{g.recoveredPayments}</b><i>recovered</i></span>
          <span className="stat"><b>{g.refundsExecuted}</b><i>compensated</i></span>
          <span className="stat"><b>{g.seatConflicts}</b><i>conflicts</i></span>
          <span className="stat"><b>{g.deadlocks}</b><i>deadlocks</i></span>
          <span className="stat"><b>{g.retries}</b><i>retries</i></span>
          <span className={`stat ${g.retriesExhausted ? 'pend' : ''}`}>
            <b>{g.retriesExhausted}</b><i>exhausted</i></span>
          <span className="stat"><b>{g.shedRejections}</b><i>shed 503</i></span>
          <span className="stat"><b>{g.infraTimeouts}</b><i>timeouts</i></span>
        </div>
        <div className="metric-row">
          <span className="metric-label">Pool</span>
          <span className="stat"><b>{g.pool.size}</b><i>conns</i></span>
          <span className="stat"><b>{g.pool.queued}</b><i>queued</i></span>
          <span className="stat"><b>{g.pool.waits}</b><i>waits</i></span>
          <span className="stat"><b>{g.pool.avgWaitMs}ms</b><i>avg wait</i></span>
          <span className="stat"><b>{g.pool.maxWaitMs}ms</b><i>max wait</i></span>
          <span className="stat wide">
            <b className={g.redisDown ? 'warn-text' : ''}>{g.shedder}{g.redisDown ? ' (down)' : ''}</b>
            <i>shedder</i></span>
        </div>
      </div>

      <p className="hint tiny">
        Deadlocks and retries are counted where they happen. A non-zero deadlock count is
        normal under contention and is retried, bounded — the system does not claim to be
        deadlock-free, only that deadlocks are detected, retried and never surfaced as a
        wrong answer. “Exhausted” is how often that bound was reached.
      </p>
    </div>
  );
}
