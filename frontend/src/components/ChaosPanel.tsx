import { useEffect, useState } from 'react';
import { req } from '../api.ts';
import type { LabConfig } from '../types.ts';

/**
 * Chaos controls. The headline is "Redis: OFF" — flip it and keep booking.
 * That is the architectural claim made testable in one click.
 */
export function ChaosPanel({ log, onChange }:
  { log: (m: string, c?: string) => void; onChange: () => void }) {
  const [cfg, setCfg] = useState<LabConfig | null>(null);

  const load = async () => setCfg((await req<LabConfig>('GET', '/api/lab/config')).body);
  useEffect(() => { void load(); }, []);

  async function patch(body: Record<string, unknown>, note: string, cls = 'l-info') {
    await req('POST', '/api/lab/config', body);
    await load(); onChange(); log(note, cls);
  }

  if (!cfg) return <div className="panel"><h3>Chaos controls</h3><p className="hint">loading…</p></div>;

  const redisOn = cfg.shedder === 'redis';

  return (
    <div className="panel">
      <h3>Chaos controls</h3>
      <p className="hint">
        Nothing here touches stored data. Turning Redis off swaps the shedder for a
        no-op at runtime — correctness is unchanged, only throughput under contention.
      </p>

      <div className="row" style={{ marginBottom: 14 }}>
        <button
          className={redisOn ? 'danger' : 'primary'}
          onClick={() => patch(
            { shedder: redisOn ? 'noop' : 'redis' },
            redisOn
              ? 'Redis shedder DISABLED — Postgres alone is now doing all the work'
              : 'Redis shedder re-enabled',
            redisOn ? 'l-warn' : 'l-ok')}
        >
          {redisOn ? 'Kill Redis shedder' : 'Restore Redis shedder'}
        </button>
        <span className={`badge ${redisOn ? 'ok' : 'warn'}`}>
          shedder: {cfg.shedder}
        </span>
        {cfg.redisDown && <span className="badge bad">redis unreachable</span>}
      </div>

      <label className="field">
        <span>Payment decline rate — {Math.round(cfg.payment.declineRate * 100)}%</span>
        <input type="range" min={0} max={100} step={5}
               value={Math.round(cfg.payment.declineRate * 100)}
               onChange={(e) => patch({ declineRate: +e.target.value / 100 },
                 `decline rate → ${e.target.value}%`)} />
      </label>

      <label className="field">
        <span>Lost response rate — {Math.round(cfg.payment.lostResponseRate * 100)}%</span>
        <input type="range" min={0} max={100} step={5}
               value={Math.round(cfg.payment.lostResponseRate * 100)}
               onChange={(e) => patch({ lostResponseRate: +e.target.value / 100 },
                 `lost-response rate → ${e.target.value}% — the charge lands, the answer does not`)} />
      </label>
      <p className="hint" style={{ marginTop: -4 }}>
        A lost response is the case that separates <em>unknown outcome</em> from{' '}
        <em>failure</em>. The money moved; the client never heard. Recovery must ask the
        gateway rather than assume.
      </p>

      <div className="row" style={{ marginBottom: 14 }}>
        <button
          className={cfg.payment.unavailable ? 'primary' : 'danger'}
          onClick={() => patch({ gatewayUnavailable: !cfg.payment.unavailable },
            cfg.payment.unavailable ? 'gateway restored' : 'gateway taken OFFLINE — payment state is preserved',
            cfg.payment.unavailable ? 'l-ok' : 'l-warn')}
        >
          {cfg.payment.unavailable ? 'Restore gateway' : 'Take gateway offline'}
        </button>
        {cfg.payment.unavailable && <span className="badge bad">gateway offline</span>}
      </div>

      <label className="field">
        <span>Gateway latency — {cfg.payment.minLatencyMs}–{cfg.payment.maxLatencyMs} ms</span>
        <input type="range" min={10} max={8000} step={50} value={cfg.payment.maxLatencyMs}
               onChange={(e) => patch(
                 { minLatencyMs: Math.max(10, +e.target.value - 200), maxLatencyMs: +e.target.value },
                 `gateway latency → up to ${e.target.value}ms`)} />
      </label>
      <p className="hint" style={{ marginTop: -4 }}>
        Push latency above a hold's TTL to exercise the case PAYMENT_PENDING exists for:
        a charge still in flight when the original deadline passes.
      </p>
    </div>
  );
}
