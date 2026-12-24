import type { NextFunction, Request, Response } from 'express';
import { DomainError, SeatsUnavailableError, ShedRejectedError } from '../domain/errors.js';
import { isInfrastructureTimeout } from '../infra/withRetry.js';
import { bump } from '../infra/metrics.js';

export function errorMapper(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof SeatsUnavailableError) {
    bump('seatConflicts');
    res.status(409).json({ error: err.code, message: err.message, seatIds: err.seatIds });
    return;
  }
  if (err instanceof ShedRejectedError) {
    bump('shedRejections');
    res.setHeader('Retry-After', '1');
    res.status(503).json({ error: err.code, message: err.message, seatIds: err.seatIds, shed: true });
    return;
  }
  if (err instanceof DomainError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  // Infrastructure pressure is 503 + Retry-After, never 409. Conflating the two was
  // how v1 would have told a user a free seat was taken during a lock wait.
  if (isInfrastructureTimeout(err)) {
    bump('infraTimeouts');
    res.setHeader('Retry-After', '1');
    res.status(503).json({
      error: 'SERVICE_BUSY',
      message: 'The service is under load and could not complete the request in time. Retry shortly.',
      pgCode: (err as { code?: string }).code ?? null,
    });
    return;
  }

  const tagged = err as { code?: string; status?: number; message?: string };
  if (tagged?.status && tagged?.code) {
    res.status(tagged.status).json({ error: tagged.code, message: tagged.message });
    return;
  }
  console.error('[unhandled]', err);
  res.status(500).json({ error: 'INTERNAL', message: 'Unexpected error' });
}

export const asyncRoute =
  <T extends Request>(fn: (req: T, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req as T, res).catch(next);
