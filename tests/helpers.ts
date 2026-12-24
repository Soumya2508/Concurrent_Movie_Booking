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

export async function firstShowId(): Promise<string> {
  const { body } = await call<{ id: string }[]>('GET', '/api/shows');
  return body[0]!.id;
}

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
