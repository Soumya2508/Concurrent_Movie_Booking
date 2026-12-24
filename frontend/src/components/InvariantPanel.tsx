import type { InvariantResult, Stats } from '../types.ts';

export function InvariantPanel({ results, allOk, checkedAt }:
  { results: InvariantResult[]; allOk: boolean; checkedAt: string }) {
  return (
    <div className="panel">
      <h3>
        Global invariants{' '}
        <span className={`badge ${allOk ? 'ok' : 'bad'}`}>{allOk ? 'ALL HOLD' : 'VIOLATED'}</span>
      </h3>
      <p className="hint">
        Checked against live Postgres, not cached. Every one must return zero rows —
        after every burst, every simulation, every crash.
      </p>
      {results.map((r) => (
        <div className="inv" key={r.id}>
          <span className={`dot ${r.ok ? 'ok' : 'bad'}`} />
          <span className="t">
            <span className="id">{r.id}</span>&nbsp; {r.title}
            {!r.ok && <> &nbsp;<span className="badge bad">{r.violations}</span></>}
          </span>
        </div>
      ))}
      <div style={{ color: 'var(--dim)', fontSize: 11, marginTop: 10 }}>last checked {checkedAt}</div>
    </div>
  );
}

export function StatsPanel({ stats }: { stats: Stats | null }) {
  if (!stats) return <div className="panel"><h3>Live state</h3><p className="hint">loading…</p></div>;
  return (
    <div className="panel">
      <h3>Live state</h3>
      <div className="kv">
        <span className="k">Seats total</span><span className="v">{stats.seats}</span>
        <span className="k">Available</span><span className="v" style={{ color: 'var(--ok)' }}>{stats.available}</span>
        <span className="k">Held</span><span className="v" style={{ color: 'var(--warn)' }}>{stats.held}</span>
        <span className="k">Booked</span><span className="v" style={{ color: 'var(--accent)' }}>{stats.booked}</span>
        <span className="k">Bookings</span><span className="v">{stats.bookings}</span>
        <span className="k">Payments ok / failed</span>
        <span className="v">{stats.paymentsSucceeded} / {stats.paymentsFailed}</span>
      </div>
      <h3 style={{ marginTop: 16 }}>Connection pool</h3>
      <p className="hint">
        Pool wait is reported separately from request latency, so queueing can be told
        apart from lock contention.
      </p>
      <div className="kv">
        <span className="k">Size / idle / queued</span>
        <span className="v">{stats.pool.size} / {stats.pool.idle} / {stats.pool.queued}</span>
        <span className="k">Avg wait</span><span className="v">{stats.pool.avgWaitMs} ms</span>
        <span className="k">Max wait</span><span className="v">{stats.pool.maxWaitMs} ms</span>
      </div>
    </div>
  );
}
