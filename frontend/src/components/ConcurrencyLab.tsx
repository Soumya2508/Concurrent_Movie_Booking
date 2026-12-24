import { useState } from 'react';
import { req, uuid } from '../api.ts';
import type { BurstRow, SeatView } from '../types.ts';

interface Props {
  showId: string;
  seats: SeatView[];
  onDone: (summary: string, ok: boolean) => void;
  log: (msg: string, cls?: string) => void;
}

/**
 * Fires N REAL concurrent POST /api/holds at the SAME seats and renders a waterfall
 * of every request. This is the demo: one green bar, N-1 grey bars, zero red.
 */
export function ConcurrencyLab({ showId, seats, onDone, log }: Props) {
  const [n, setN] = useState(200);
  const [seatCount, setSeatCount] = useState(1);
  const [rows, setRows] = useState<BurstRow[]>([]);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<{
    won: number; conflict: number; shed: number; error: number;
    p50: number; p95: number; p99: number; wall: number;
  } | null>(null);

  const available = seats.filter((s) => s.state === 'AVAILABLE');

  async function fire() {
    if (available.length < seatCount) { log('not enough free seats — reset first', 'l-warn'); return; }
    setRunning(true); setRows([]); setSummary(null);

    const target = available.slice(0, seatCount).map((s) => s.id);
    const labels = available.slice(0, seatCount).map((s) => s.label).join(', ');
    log(`firing ${n} concurrent holds at ${labels}`, 'l-info');

    const t0 = performance.now();
    const results = await Promise.all(
      Array.from({ length: n }, async (_, i): Promise<BurstRow> => {
        const start = performance.now();
        const r = await req<{ holdId?: string; error?: string }>(
          'POST', '/api/holds', { showId, userId: uuid(), seatIds: target });
        // 503 is the load shedder refusing ADMISSION (F-16) or an infrastructure
        // timeout — a deliberate "retry shortly", not a failure and not a conflict.
        const outcome: BurstRow['outcome'] =
          r.status === 201 ? 'WON'
          : r.status === 409 ? 'CONFLICT'
          : r.status === 503 ? 'SHED'
          : 'ERROR';
        return {
          i, startMs: start - t0, durationMs: r.ms, status: r.status, outcome,
          detail: r.body?.error ?? (r.body?.holdId ? 'hold created' : String(r.status)),
        };
      }),
    );
    const wall = performance.now() - t0;

    const ms = results.map((r) => r.durationMs).sort((a, b) => a - b);
    const pct = (p: number) => +(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] ?? 0).toFixed(1);
    const won = results.filter((r) => r.outcome === 'WON').length;
    const conflict = results.filter((r) => r.outcome === 'CONFLICT').length;
    const shed = results.filter((r) => r.outcome === 'SHED').length;
    const error = results.filter((r) => r.outcome === 'ERROR').length;

    setRows(results.sort((a, b) => a.startMs - b.startMs));
    setSummary({ won, conflict, shed, error, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), wall });
    setRunning(false);

    const ok = won === 1 && error === 0;
    log(`${n} requests → ${won} won, ${conflict} × 409, ${shed} × 503 shed, ${error} errors ` +
        `(p50 ${pct(0.5)}ms, p99 ${pct(0.99)}ms)`, ok ? 'l-ok' : 'l-bad');
    onDone(`${won} winner / ${conflict} conflict / ${shed} shed / ${error} error`, ok);
  }

  const maxEnd = Math.max(1, ...rows.map((r) => r.startMs + r.durationMs));

  return (
    <div className="panel">
      <h3>Concurrency burst</h3>
      <p className="hint">
        Fires N real HTTP requests simultaneously at the same seat(s). Exactly one must
        win; every loser must get a clean 409 (or a 503 “retry” when the load shedder is
        on) and never a 500. Each bar is one request — offset shows when it started,
        length shows how long it took.
      </p>

      <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <label className="field">
          <span>Concurrent users — {n}</span>
          <input type="range" min={2} max={500} step={2} value={n}
                 disabled={running} onChange={(e) => setN(+e.target.value)} />
        </label>
        <label className="field">
          <span>Seats each user wants — {seatCount}</span>
          <input type="range" min={1} max={5} value={seatCount}
                 disabled={running} onChange={(e) => setSeatCount(+e.target.value)} />
        </label>
      </div>

      <div className="row" style={{ marginBottom: 12 }}>
        <button className="primary" disabled={running} onClick={fire}>
          {running ? `firing ${n}…` : `Fire ${n} concurrent requests`}
        </button>
        {seatCount > 1 && (
          <span className="badge info">
            all-or-nothing across {seatCount} seats
          </span>
        )}
      </div>

      {summary && (
        <div className="row" style={{ marginBottom: 10, gap: 6 }}>
          <span className={`badge ${summary.won === 1 ? 'ok' : 'bad'}`}>{summary.won} won</span>
          <span className="badge info">{summary.conflict} × 409</span>
          {summary.shed > 0 && <span className="badge warn">{summary.shed} × 503 shed</span>}
          <span className={`badge ${summary.error === 0 ? 'ok' : 'bad'}`}>{summary.error} errors</span>
          <span className="badge warn">p50 {summary.p50}ms</span>
          <span className="badge warn">p99 {summary.p99}ms</span>
          <span className="badge">wall {summary.wall.toFixed(0)}ms</span>
        </div>
      )}

      {rows.length > 0 && (
        <div className="waterfall">
          {rows.map((r) => (
            <div className="wf-row" key={r.i}>
              <span className="idx">{r.i}</span>
              <span className="wf-track">
                <span className={`wf-bar ${r.outcome}`}
                      style={{ left: `${(r.startMs / maxEnd) * 100}%`,
                               width: `${Math.max(0.4, (r.durationMs / maxEnd) * 100)}%` }} />
              </span>
              <span className="ms">{r.durationMs.toFixed(0)}ms</span>
              <span className={`st ${r.outcome}`}>{r.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
