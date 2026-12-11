/**
 * Small HTTP helpers shared by every network tool: timeouts, abort propagation,
 * and a tiny TTL cache so repeated lookups inside one run (or across warm
 * serverless invocations) don't hit DoH/RDAP twice.
 */

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface NetDeps {
  fetch: FetchLike;
}

export const defaultDeps: NetDeps = { fetch: (input, init) => fetch(input, init) };

export class ToolNetworkError extends Error {
  constructor(
    message: string,
    public readonly kind: "timeout" | "http" | "network" | "blocked" | "parse",
  ) {
    super(message);
    this.name = "ToolNetworkError";
  }
}

export async function fetchWithTimeout(
  deps: NetDeps,
  url: string,
  init: RequestInit & { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const { timeoutMs = 6000, signal, ...rest } = init;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await deps.fetch(url, { ...rest, signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted && !signal?.aborted) {
      throw new ToolNetworkError(`Timed out after ${timeoutMs}ms: ${new URL(url).host}`, "timeout");
    }
    throw new ToolNetworkError(`Network error for ${new URL(url).host}: ${(err as Error).message}`, "network");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Run async work over items with bounded concurrency (keeps us polite to public resolvers). */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export class TTLCache<V> {
  private store = new Map<string, { v: V; exp: number }>();
  constructor(
    private ttlMs: number,
    private max = 2000,
  ) {}
  get(k: string): V | undefined {
    const e = this.store.get(k);
    if (!e) return undefined;
    if (e.exp < Date.now()) {
      this.store.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V) {
    if (this.store.size >= this.max) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(k, { v, exp: Date.now() + this.ttlMs });
  }
}
