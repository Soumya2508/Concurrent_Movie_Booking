import { randomUUID } from 'node:crypto';

export const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
export const uuid = () => randomUUID();

export interface Timed<T> { status: number; body: T; ms: number; }

export async function call<T = unknown>(
  method: string, path: string, body?: unknown, headers: Record<string, string> = {},
): Promise<Timed<T>> {
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ms = performance.now() - t0;
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed as T, ms };
}

export const percentile = (xs: number[], p: number): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return +(s[Math.min(s.length - 1, Math.floor(s.length * p))]!).toFixed(1);
};

/**
 * Pick a show that is comfortably inside its booking window.
 *
 * NEVER use shows[0]: `listShows()` orders by `starts_at`, so a past-dated or
 * near-start fixture show created by another test sorts FIRST and silently becomes
 * the show under test. That has now caused two rounds of false results.
 */
export async function bookableShowId(): Promise<string> {
  const { body } = await call<{ id: string; startsAt: string }[]>('GET', '/api/shows');
  const safe = body.find((s) => new Date(s.startsAt).getTime() > Date.now() + 60 * 60_000);
  if (!safe) throw new Error('no show is comfortably bookable; seed the database');
  return safe.id;
}

/** @deprecated use bookableShowId(); kept so older tests keep compiling. */
export const firstShowId = bookableShowId;

export async function seats(showId: string) {
  const { body } = await call<{ id: string; label: string; state: string }[]>(
    'GET', `/api/shows/${showId}/seats`);
  return body;
}

export const resetWorld = () => call('POST', '/api/lab/reset');

export async function invariants() {
  const { body } = await call<{
    allOk: boolean;
    results: { id: string; title: string; violations: number; ok: boolean }[];
  }>('GET', '/api/lab/invariants');
  return body;
}

export const setChaos = (cfg: Record<string, unknown>) => call('POST', '/api/lab/config', cfg);
