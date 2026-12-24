import type { SeatView } from '../types.ts';

interface Props {
  seats: SeatView[];
  selected: Set<string>;
  flashing: Set<string>;
  onToggle: (seat: SeatView) => void;
}

export function SeatMap({ seats, selected, flashing, onToggle }: Props) {
  const rows = new Map<string, SeatView[]>();
  for (const s of seats) {
    const b = rows.get(s.row);
    if (b) b.push(s); else rows.set(s.row, [s]);
  }

  return (
    <div>
      <div className="screen" />
      <div className="screen-label">SCREEN</div>
      <div className="seat-rows">
        {[...rows.entries()].map(([row, rowSeats]) => (
          <div className="seat-row" key={row}>
            <span className="rowlab">{row}</span>
            {rowSeats.sort((a, b) => a.number - b.number).map((s) => {
              const visual = s.state === 'HELD' && s.heldByMe ? 'MINE' : s.state;
              const cls = [
                'seat', visual, s.seatClass,
                selected.has(s.id) ? 'SELECTED' : '',
                flashing.has(s.id) ? 'flash' : '',
              ].filter(Boolean).join(' ');
              return (
                <button
                  key={s.id}
                  className={cls}
                  disabled={s.state === 'BOOKED' || (s.state === 'HELD' && !s.heldByMe)}
                  title={`${s.label} · ${s.seatClass} · ${s.state}` +
                         (s.secondsRemaining ? ` · ${s.secondsRemaining}s left` : '')}
                  onClick={() => onToggle(s)}
                >
                  {s.number}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <div className="legend">
        <span><i style={{ background: 'var(--avail)', border: '1px solid var(--avail-b)' }} />Available</span>
        <span><i style={{ background: 'var(--mine)', border: '1px solid var(--mine-b)' }} />Held by you</span>
        <span><i style={{ background: 'var(--held)', border: '1px solid var(--held-b)' }} />Held by someone else</span>
        <span><i style={{ background: 'var(--booked)', border: '1px solid var(--booked-b)' }} />Booked</span>
        <span className="terminal">· thicker underline = PREMIUM / RECLINER</span>
      </div>
    </div>
  );
}
