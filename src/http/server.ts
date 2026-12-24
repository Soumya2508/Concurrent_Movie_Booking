import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { config } from '../infra/config.js';
import { pool } from '../infra/pool.js';
import { container } from './container.js';
import { errorMapper } from './errorMapper.js';
import { showsRouter } from './routes/shows.js';
import { holdsRouter } from './routes/holds.js';
import { labRouter } from './routes/lab.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', shedder: container.shedder.name, time: new Date().toISOString() });
  } catch (e) {
    res.status(503).json({ status: 'degraded', error: (e as Error).message });
  }
});

app.use('/api/shows', showsRouter);
app.use('/api/holds', holdsRouter);
if (process.env.LAB_ENABLED !== 'false') app.use('/api/lab', labRouter);

// Serve the BUILT frontend. v1 pointed at the Vite source directory, so the served
// index.html referenced /src/main.tsx and the deployment could never have worked.
const frontendDist = path.resolve(__dirname, '../../frontend/dist');
app.use(express.static(frontendDist));
app.get(/^(?!\/api|\/health).*/, (_req, res) => {
  res.sendFile(path.join(frontendDist, 'index.html'), (err) => {
    if (err) res.status(404).json({ error: 'NOT_FOUND' });
  });
});

app.use(errorMapper);

if (process.env.NODE_ENV !== 'test') {
  // HYGIENE ONLY. Correctness does not depend on this interval running —
  // expiry is a predicate on every read, and contending writers reclaim stale holds.
  setInterval(() => {
    container.holds.sweepExpired(new Date()).catch((e) => console.error('[sweep]', e.message));
    container.reconcile.execute().catch((e) => console.error('[reconcile]', e.message));
  }, config.sweepIntervalMs).unref();

  // Payment reconciliation runs far more often than hygiene: a captured payment must
  // be recovered BEFORE its reservation protection lapses, not after.
  setInterval(() => {
    container.reconcile.execute().catch((e) => console.error('[reconcile]', e.message));
  }, config.reconcileIntervalMs).unref();

  app.listen(config.port, () => {
    console.log(`▶ listening on http://localhost:${config.port}  (shedder: ${container.shedder.name})`);
  });
}
