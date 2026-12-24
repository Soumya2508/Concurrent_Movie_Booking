const json = async <T,>(res: Response): Promise<T> => {
  const text = await res.text();
  try { return (text ? JSON.parse(text) : null) as T; } catch { return text as T; }
};

export async function req<T>(
  method: string, path: string, body?: unknown, headers: Record<string, string> = {},
): Promise<{ status: number; body: T; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await json<T>(res), ms: performance.now() - t0 };
}

export const uuid = () =>
  (crypto.randomUUID?.() ??
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    }));

export const rupees = (paise: number) =>
  `\u20B9${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
