import { useEffect, useState } from 'react';
import { req } from '../api.ts';

/** Rendered from the server's real transition table, not a hand-drawn picture. */
export function StateMachineView() {
  const [states, setStates] = useState<{ state: string; allowedNext: string[] }[]>([]);
  useEffect(() => {
    void req<{ state: string; allowedNext: string[] }[]>('GET', '/api/lab/state-machine')
      .then((r) => setStates(r.body));
  }, []);

  return (
    <div className="panel">
      <h3>Hold lifecycle</h3>
      <p className="hint">
        Served from the domain's actual transition table. Every status write passes
        <code> assertTransition</code> and carries <code>AND status = &lt;from&gt;</code> in
        SQL, so an illegal or lost-race transition is impossible rather than unlikely.
      </p>
      <div className="sm-states">
        {states.map((s) => (
          <div className="sm-state" key={s.state}>
            <div className="n">{s.state}</div>
            <div className="arrows">
              {s.allowedNext.length ? `→ ${s.allowedNext.join(', ')}` : 'terminal'}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
