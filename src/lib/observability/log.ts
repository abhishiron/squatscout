/**
 * Structured JSON logs (one line per event). Vercel's log viewer and any log
 * drain can filter on `event` and `runId`. Langfuse tracing (when configured
 * in instrumentation.ts) captures the same LLM/tool spans with full payloads.
 */
export function log(event: string, data: Record<string, unknown> = {}) {
  if (process.env.NODE_ENV === "test") return;
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}
