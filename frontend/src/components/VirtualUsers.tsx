import { useEffect, useRef, useState } from 'react';
import { req, uuid } from '../api.ts';
import type { SeatView } from '../types.ts';

interface Props {
  showId: string;
  seatsRef: React.MutableRefObject<SeatView[]>;
  log: (msg: string, cls?: string) => void;
}

/**
 * Autonomous virtual users. Each one browses, holds, then either pays or walks away,
 * so expiry, abandonment and the payment saga are all visible on the live seat map
 * rather than only in a test log.
 */
export function VirtualUsers({ showId, seatsRef, log }: Props) {
  const [count, setCount] = useState(6);
  const [abandonRate, setAbandonRate] = useState(35);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState({ booked: 0, abandoned: 0, lost: 0 });
  const stop = useRef(false);

  useEffect(() => () => { stop.current = true; }, []);

  async function oneUser(userId: string) {
    while (!stop.current) {
      await sleep(400 + Math.random() * 1800);
      if (stop.current) return;

      const free = seatsRef.current.filter((s) => s.state === 'AVAILABLE');
      if (!free.length) { await sleep(1200); continue; }

      const want = 1 + Math.floor(Math.random() * 3);
      const picked = shuffle(free).slice(0, want).map((s) => s.id);

      const hold = await req<{ holdId: string }>('POST', '/api/holds', {
        showId, userId, seatIds: picked, ttlSeconds: 12,
      });
      if (hold.status !== 201) {
        setDone((d) => ({ ...d, lost: d.lost + 1 }));
        continue;
      }

      // Think time, then pay or abandon.
      await sleep(900 + Math.random() * 2600);
      if (stop.current) return;

      if (Math.random() * 100 < abandonRate) {
        setDone((d) => ({ ...d, abandoned: d.abandoned + 1 }));
        log(`user ${userId.slice(0, 4)} abandoned ${picked.length} seat(s) — will expire`, 'l-dim');
        continue;   // deliberately NOT released: lets lazy expiry do the work
      }

      const pay = await req<{ bookingId: string }>(
        'POST', `/api/holds/${hold.body.holdId}/pay`,
        { userId }, { 'Idempotency-Key': `vu-${uuid()}` });

      if (pay.status === 201) {
        setDone((d) => ({ ...d, booked: d.booked + 1 }));
        log(`user ${userId.slice(0, 4)} booked ${picked.length} seat(s)`, 'l-ok');
      } else {
        setDone((d) => ({ ...d, lost: d.lost + 1 }));
        log(`user ${userId.slice(0, 4)} payment failed (${pay.status})`, 'l-warn');
      }
    }
  }

  function start() {
    stop.current = false; setRunning(true); setDone({ booked: 0, abandoned: 0, lost: 0 });
    log(`spawning ${count} autonomous users (${abandonRate}% abandon)`, 'l-info');
    for (let i = 0; i < count; i++) void oneUser(uuid());
  }
  function halt() { stop.current = true; setRunning(false); log('virtual users stopped', 'l-dim'); }

  return (
    <div className="panel">
      <h3>Autonomous virtual users</h3>
      <p className="hint">
        Each user browses, holds 1–3 seats, then pays or walks away. Abandoned holds are
        never released explicitly — watch them free themselves on the map when their
        12-second deadline passes. That is lazy expiry, with no sweeper involved.
      </p>
      <label className="field">
        <span>Users — {count}</span>
        <input type="range" min={1} max={30} value={count} disabled={running}
               onChange={(e) => setCount(+e.target.value)} />
      </label>
      <label className="field">
        <span>Abandon rate — {abandonRate}%</span>
        <input type="range" min={0} max={100} step={5} value={abandonRate}
               onChange={(e) => setAbandonRate(+e.target.value)} />
      </label>
      <div className="row">
        {running
          ? <button className="danger" onClick={halt}>Stop</button>
          : <button className="primary" onClick={start}>Start traffic</button>}
        <span className="badge ok">{done.booked} booked</span>
        <span className="badge warn">{done.abandoned} abandoned</span>
        <span className="badge">{done.lost} lost race</span>
      </div>
    </div>
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shuffle = <T,>(xs: T[]): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
