// Every card renders one of three explicit states, so a slow or failing source never blanks the page.
export type Loaded<T> = { state: "ok"; data: T; at: number } | { state: "empty"; reason: string; at: number } | { state: "error"; error: string; at: number };

export const ok = <T>(data: T): Loaded<T> => ({ state: "ok", data, at: Date.now() });
export const empty = <T>(reason: string): Loaded<T> => ({ state: "empty", reason, at: Date.now() });
export const failed = <T>(e: unknown): Loaded<T> => ({ state: "error", error: errorText(e), at: Date.now() });

export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split("\n")[0]!.slice(0, 200);
}

export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

/** Tiny per-process cache: identical reads within `ttlMs` share one upstream call (free-tier RPC friendly). */
const cache = new Map<string, { until: number; value: Promise<unknown> }>();
export function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
  const value = load();
  cache.set(key, { until: Date.now() + ttlMs, value });
  value.catch(() => cache.delete(key)); // never cache failures
  return value;
}
