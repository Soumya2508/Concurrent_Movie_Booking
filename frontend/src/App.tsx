import { useCallback, useEffect, useRef, useState } from 'react';
import { req, rupees, uuid } from './api.ts';
import type {
  Booking, Hold, Invariants, LabConfig, SeatView, Show, Stats,
} from './types.ts';
import { SeatMap } from './components/SeatMap.tsx';
import { InvariantPanel, StatsPanel } from './components/InvariantPanel.tsx';
import { ScenarioRunner } from './components/ScenarioRunner.tsx';
import { ConcurrencyLab } from './components/ConcurrencyLab.tsx';
import { VirtualUsers } from './components/VirtualUsers.tsx';
import { ChaosPanel } from './components/ChaosPanel.tsx';
import { StateMachineView } from './components/StateMachineView.tsx';

type Tab = 'book' | 'lab';

export function App() {
  const [tab, setTab] = useState<Tab>('book');
  const [shows, setShows] = useState<Show[]>([]);
  const [showId, setShowId] = useState('');
  const [seats, setSeats] = useState<SeatView[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const [hold, setHold] = useState<Hold | null>(null);
  const [booking, setBooking] = useState<Booking | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [remaining, setRemaining] = useState(0);

  const [invariants, setInvariants] = useState<Invariants>(
    { allOk: true, results: [], pending: [], pendingTotal: 0, recoverySlaSeconds: 120 });
  const [checkedAt, setCheckedAt] = useState('—');
  const [stats, setStats] = useState<Stats | null>(null);
  const [cfg, setCfg] = useState<LabConfig | null>(null);
  const [lines, setLines] = useState<{ t: string; m: string; c: string }[]>([]);

  // Identity for this browser tab. A real deployment would use a signed session;
  // this is deliberately a plain per-tab id so two windows act as two people.
  const userId = useRef<string>(
    sessionStorage.getItem('uid') ?? (() => { const u = uuid(); sessionStorage.setItem('uid', u); return u; })(),
  ).current;

  const seatsRef = useRef<SeatView[]>([]);
  seatsRef.current = seats;

  const log = useCallback((m: string, c = 'l-dim') => {
    const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
    setLines((prev) => [...prev.slice(-180), { t, m, c }]);
  }, []);

  // ---- data loading -------------------------------------------------------
  const loadSeats = useCallback(async (id = showId) => {
    if (!id) return;
    const r = await req<SeatView[]>('GET', `/api/shows/${id}/seats?userId=${userId}`);
    if (r.status === 200 && Array.isArray(r.body)) setSeats(r.body);
  }, [showId, userId]);

  const loadInvariants = useCallback(async () => {
    const r = await req<Invariants>('GET', '/api/lab/invariants');
    if (r.body?.results) {
      setInvariants(r.body);
      setCheckedAt(new Date().toLocaleTimeString('en-GB', { hour12: false }));
    }
  }, []);

  const loadStats = useCallback(async () => {
    // Scoped to the selected show; process counters still arrive under `global`.
    const r = await req<Stats>('GET', `/api/lab/stats${showId ? `?showId=${showId}` : ''}`);
    if (r.status === 200) setStats(r.body);
  }, [showId]);   // the query is scoped, so the callback must follow the selection

  const loadCfg = useCallback(async () => {
    setCfg((await req<LabConfig>('GET', '/api/lab/config')).body);
  }, []);

  useEffect(() => {
    void (async () => {
      const r = await req<Show[]>('GET', '/api/shows');
      setShows(r.body ?? []);
      if (r.body?.length) setShowId(r.body[0]!.id);
      log('connected to backend', 'l-ok');
    })();
  }, [log]);

  useEffect(() => { void loadSeats(); void loadInvariants(); void loadStats(); void loadCfg(); },
    [showId, loadSeats, loadInvariants, loadStats, loadCfg]);

  // ---- SSE: the live seat map (replaces v1's 2s polling) -------------------
  useEffect(() => {
    if (!showId) return;
    const es = new EventSource(`/api/shows/${showId}/stream`);
    es.onmessage = (ev) => {
      try {
        const e = JSON.parse(ev.data) as { type: string; seatIds: string[] };
        setFlashing(new Set(e.seatIds));
        setTimeout(() => setFlashing(new Set()), 520);
        void loadSeats(showId);
      } catch { /* keep-alive comment */ }
    };
    es.onerror = () => { /* EventSource reconnects by itself */ };
    return () => es.close();
  }, [showId, loadSeats]);

  // Safety net refresh: SSE carries the events, this catches passive expiry,
  // which by design emits no event at all — nothing happens when a hold lapses.
  useEffect(() => {
    const t = setInterval(() => { void loadSeats(); void loadStats(); }, 3000);
    return () => clearInterval(t);
  }, [loadSeats, loadStats]);

  // Hold countdown
  useEffect(() => {
    if (!hold) { setRemaining(0); return; }
    const tick = () => setRemaining(
      Math.max(0, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [hold]);

  // ---- actions ------------------------------------------------------------
  /** One place to re-read the world after a scenario changes it. */
  const refreshAll = useCallback(() => {
    void loadSeats(); void loadInvariants(); void loadStats(); void loadCfg();
  }, [loadSeats, loadInvariants, loadStats, loadCfg]);

  function toggleSeat(seat: SeatView) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(seat.id)) next.delete(seat.id);
      else if (next.size < 10) next.add(seat.id);
      return next;
    });
  }

  async function doHold() {
    if (!selected.size) return;
    setBusy(true); setErr(''); setBooking(null);
    const r = await req<Hold & { error?: string; message?: string }>(
      'POST', '/api/holds', { showId, userId, seatIds: [...selected] });
    setBusy(false);

    if (r.status === 201) {
      setHold(r.body); setSelected(new Set());
      log(`held ${r.body.seatIds.length} seat(s) for ${rupees(r.body.amountPaise)}`, 'l-ok');
    } else {
      setErr(r.body?.message ?? r.body?.error ?? `HTTP ${r.status}`);
      log(`hold rejected: ${r.body?.error} (HTTP ${r.status})`, 'l-warn');
      void loadSeats();
    }
    void loadInvariants();
  }

  async function doPay() {
    if (!hold) return;
    setBusy(true); setErr('');
    // A STABLE key per hold: retrying this exact button press must never double-charge.
    const key = `pay-${hold.holdId}`;
    const r = await req<Booking & { error?: string; message?: string }>(
      'POST', `/api/holds/${hold.holdId}/pay`, { userId }, { 'Idempotency-Key': key });
    setBusy(false);

    if (r.status === 201 || r.status === 200) {
      setBooking(r.body); setHold(null);
      log(`booked ${r.body.seatIds.length} seat(s) — ${r.body.amount}` +
          (r.body.replayed ? ' (idempotent replay)' : ''), 'l-ok');
    } else {
      setErr(r.body?.message ?? r.body?.error ?? `HTTP ${r.status}`);
      log(`payment failed: ${r.body?.error} — retry with the same key is safe`, 'l-warn');
    }
    void loadSeats(); void loadInvariants(); void loadStats();
  }

  async function doRelease() {
    if (!hold) return;
    setBusy(true);
    await req('DELETE', `/api/holds/${hold.holdId}?userId=${userId}`);
    setBusy(false); setHold(null);
    log('hold released', 'l-dim');
    void loadSeats(); void loadInvariants();
  }

  async function doReset() {
    await req('POST', '/api/lab/reset');
    setHold(null); setBooking(null); setSelected(new Set()); setErr('');
    log('world reset — all holds, bookings and shed keys cleared', 'l-info');
    void loadSeats(); void loadInvariants(); void loadStats();
  }

  const show = shows.find((s) => s.id === showId);

  return (
    <div className="shell">
      <header className="top">
        <h1>Concurrent Movie Booking</h1>
        <span className="sub">
          PostgreSQL is the sole authority · Redis is an optional load shedder, off by
          default · invariants checked live
        </span>
        <div className="tabs">
          <button className={`tab ${tab === 'book' ? 'on' : ''}`} onClick={() => setTab('book')}>
            Booking
          </button>
          <button className={`tab ${tab === 'lab' ? 'on' : ''}`} onClick={() => setTab('lab')}>
            Simulation Lab
          </button>
        </div>
      </header>

      <div className="row" style={{ marginBottom: 16 }}>
        <label style={{ minWidth: 260 }}>
          <select value={showId} onChange={(e) => { setShowId(e.target.value); setHold(null); setBooking(null); }}>
            {shows.map((s) => (
              <option key={s.id} value={s.id}>
                {s.movieName} — {s.theatreName} — {new Date(s.startsAt).toLocaleString('en-GB',
                  { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
              </option>
            ))}
          </select>
        </label>
        {show && <span className="badge info">base {show.basePrice}</span>}
        {cfg && <span className={`badge ${cfg.shedder === 'redis' ? 'ok' : 'warn'}`}>
          shedder: {cfg.shedder}
        </span>}
        <span className={`badge ${invariants.allOk ? 'ok' : 'bad'}`}>
          invariants {invariants.allOk ? 'OK' : 'VIOLATED'}
        </span>
        <button className="ghost" onClick={doReset} style={{ marginLeft: 'auto' }}>Reset world</button>
      </div>

      {tab === 'book' ? (
        <div className="grid cols-2">
          <div className="panel">
            <h3>Seat map — live</h3>
            <p className="hint">
              Updates over Server-Sent Events. Open this page in a second window to see
              a seat grey out the moment someone else takes it.
            </p>
            <SeatMap seats={seats} selected={selected} flashing={flashing} onToggle={toggleSeat} />
          </div>

          <div className="stack">
            <div className="panel">
              <h3>Your booking</h3>
              {err && <div className="badge bad" style={{ marginBottom: 10 }}>{err}</div>}

              {!hold && !booking && (
                <>
                  <p className="hint">
                    Pick up to 10 seats. They are claimed in one statement — all of them
                    or none, never a partial set.
                  </p>
                  <div className="row">
                    <button className="primary" disabled={!selected.size || busy} onClick={doHold}>
                      Hold {selected.size || ''} seat{selected.size === 1 ? '' : 's'}
                    </button>
                    {selected.size > 0 && (
                      <button className="ghost" onClick={() => setSelected(new Set())}>Clear</button>
                    )}
                  </div>
                </>
              )}

              {hold && (
                <>
                  <div className="kv" style={{ marginBottom: 12 }}>
                    <span className="k">Status</span>
                    <span className="v"><span className="badge warn">{hold.status}</span></span>
                    <span className="k">Seats</span><span className="v">{hold.seatIds.length}</span>
                    <span className="k">Expires in</span>
                    <span className="v" style={{ color: remaining < 20 ? 'var(--bad)' : 'var(--warn)' }}>
                      {remaining}s
                    </span>
                  </div>
                  <table className="sm" style={{ marginBottom: 12 }}>
                    <thead><tr><th>Line item</th><th style={{ textAlign: 'right' }}>Amount</th></tr></thead>
                    <tbody>
                      {hold.quote.components.map((c, i) => (
                        <tr key={i}>
                          <td style={{ fontFamily: 'inherit' }}>{c.label}</td>
                          <td style={{ textAlign: 'right', color: c.paise < 0 ? 'var(--ok)' : undefined }}>
                            {rupees(c.paise)}
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td style={{ fontFamily: 'inherit', fontWeight: 600 }}>Total</td>
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>{hold.amount}</td>
                      </tr>
                    </tbody>
                  </table>
                  <div className="row">
                    <button className="primary" disabled={busy || remaining === 0} onClick={doPay}>
                      {busy ? 'charging…' : `Pay ${hold.amount}`}
                    </button>
                    <button className="ghost" disabled={busy} onClick={doRelease}>Release</button>
                  </div>
                  <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
                    Paying moves the hold to PAYMENT_PENDING and extends the deadline —
                    a seat is never cancelled while its charge is in flight.
                  </p>
                </>
              )}

              {booking && (
                <>
                  <div className="badge ok" style={{ marginBottom: 10 }}>CONFIRMED</div>
                  <div className="kv">
                    <span className="k">Booking</span>
                    <span className="v">{booking.bookingId.slice(0, 8)}…</span>
                    <span className="k">Seats</span><span className="v">{booking.seatIds.length}</span>
                    <span className="k">Paid</span><span className="v">{booking.amount}</span>
                  </div>
                  <div className="row" style={{ marginTop: 12 }}>
                    <button className="ghost" onClick={() => setBooking(null)}>Book more</button>
                  </div>
                </>
              )}
            </div>

            <StatsPanel stats={stats} />
            <ActivityLog lines={lines} />
          </div>
        </div>
      ) : (
        /* Two independently packed columns. A row-based grid stretched every row to
           its tallest panel, which left a large empty area under every short one. */
        <div className="lab-columns">
          <div className="stack">
            <ScenarioRunner showId={showId} seats={seats} log={log} onDone={refreshAll} />
            <ConcurrencyLab showId={showId} seats={seats} log={log} onDone={refreshAll} />
            <div className="panel">
              <div className="panel-head"><h3>Seat map — live</h3>
                <span className="hint">same endpoint the Booking tab reads</span></div>
              <SeatMap seats={seats} selected={new Set()} flashing={flashing} onToggle={() => {}} />
            </div>
            <ActivityLog lines={lines} />
          </div>

          <div className="stack">
            <InvariantPanel
              results={invariants.results}
              pending={invariants.pending}
              allOk={invariants.allOk}
              recoverySlaSeconds={invariants.recoverySlaSeconds}
              checkedAt={checkedAt}
            />
            <StatsPanel stats={stats} />
            <ChaosPanel log={log} onChange={() => { void loadCfg(); void loadInvariants(); }} />
            <VirtualUsers showId={showId} seatsRef={seatsRef} log={log} />
            <StateMachineView />
          </div>
        </div>
      )}
    </div>
  );
}

function ActivityLog({ lines }: { lines: { t: string; m: string; c: string }[] }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines]);
  return (
    <div className="panel">
      <h3>Activity</h3>
      <div className="log" ref={box}>
        {lines.length === 0 && <div className="l-dim">waiting…</div>}
        {lines.map((l, i) => (
          <div key={i}><span className="l-dim">{l.t}</span> <span className={l.c}>{l.m}</span></div>
        ))}
      </div>
    </div>
  );
}
