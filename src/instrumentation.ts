/**
 * Observability bootstrap (Next.js calls register() once per server instance).
 *
 * Always on: structured JSON logs + the in-app trace panel (data-trace stream parts).
 * Optional: if LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are set, every LLM call,
 * tool execution, token count and latency is exported to Langfuse via OpenTelemetry.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (!process.env.LANGFUSE_PUBLIC_KEY || !process.env.LANGFUSE_SECRET_KEY) return;

  const [{ registerOTel }, { LangfuseSpanProcessor }, { LangfuseVercelAiSdkIntegration }, { registerTelemetry }] = await Promise.all([
    import("@vercel/otel"),
    import("@langfuse/otel"),
    import("@langfuse/vercel-ai-sdk"),
    import("ai"),
  ]);

  registerOTel({ serviceName: "squatscout", spanProcessors: [new LangfuseSpanProcessor()] });
  registerTelemetry(new LangfuseVercelAiSdkIntegration());
  console.log(JSON.stringify({ event: "observability.langfuse_enabled" }));
}
