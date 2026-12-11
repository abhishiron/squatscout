/**
 * Fixed-window, in-memory rate limiter. Protects the shared LLM key on the
 * public demo from being drained by one visitor. Per serverless instance only,
 * which is good enough for a demo; production would use Redis/Upstash.
 */
const hits = new Map<string, { count: number; reset: number }>();

export function rateLimit(key: string, limit: number, windowMs: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  const e = hits.get(key);
  if (!e || e.reset < now) {
    hits.set(key, { count: 1, reset: now + windowMs });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    return { ok: true, retryAfterSec: 0 };
  }
  e.count++;
  return { ok: e.count <= limit, retryAfterSec: Math.ceil((e.reset - now) / 1000) };
}
