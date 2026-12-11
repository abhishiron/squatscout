import { createAgentUIStream, createUIMessageStream, createUIMessageStreamResponse, type InferUIMessageChunk } from "ai";
import { createInvestigationAgent } from "@/lib/agent/agent";
import { getModels, ModelConfigError } from "@/lib/agent/models";
import { AgentRequestSchema, type RunMetadata, type TraceEvent } from "@/lib/agent/schemas";
import type { SquatUIMessage } from "@/lib/agent/ui-types";
import { scanForInjection } from "@/lib/guards/injection";
import { rateLimit } from "@/lib/guards/ratelimit";
import { log } from "@/lib/observability/log";

export const maxDuration = 300; // Vercel Hobby max with Fluid compute

function jsonError(status: number, error: string, extra: Record<string, unknown> = {}) {
  return Response.json({ error, ...extra }, { status });
}

export async function POST(req: Request) {
  const runId = crypto.randomUUID().slice(0, 8);
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";

  // 1. Rate limit (protects the shared demo key)
  const rl = rateLimit(`agent:${ip}`, Number(process.env.RATE_LIMIT_PER_10MIN || 12), 10 * 60 * 1000);
  if (!rl.ok) return jsonError(429, `Too many runs from your network. Try again in ${rl.retryAfterSec}s.`);

  // 2. Validate the request body at the boundary
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "Body must be JSON.");
  }
  const parsed = AgentRequestSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(400, "Invalid request.", { issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  }
  const { brand, priorFindings, messages } = parsed.data;

  // 3. Direct prompt-injection check on free-text user input
  const userTexts = [brand.notes ?? "", ...messages.flatMap(extractUserText)].join("\n");
  const inj = scanForInjection(userTexts, "user");
  if (inj.detected) {
    log("guardrail.injection_blocked", { runId, signals: inj.signals });
    return jsonError(400, "Your input looks like an instruction to the AI rather than brand context, so it was blocked.", { signals: inj.signals });
  }

  // 4. Models (fail fast with a readable message if keys are missing)
  let models;
  try {
    models = getModels();
  } catch (err) {
    if (err instanceof ModelConfigError) return jsonError(503, `Server not configured: ${err.message}`);
    throw err;
  }

  // Steps already taken in earlier turns of this run (e.g. before an approval pause), so the trace keeps counting.
  const stepOffset = (messages as Array<{ parts?: Array<{ type?: string; data?: { kind?: string; step?: number } }> }>)
    .flatMap((m) => m.parts ?? [])
    .reduce((mx, p) => (p.type === "data-trace" && p.data?.kind === "llm" && p.data.step ? Math.max(mx, p.data.step) : mx), 0);

  const startedAt = Date.now();
  let inTok = 0;
  let outTok = 0;
  let steps = 0;

  const stream = createUIMessageStream<SquatUIMessage>({
    // Both stream layers track message state; both need the history so an approval
    // continuation extends the existing assistant message.
    originalMessages: messages as SquatUIMessage[],
    execute: async ({ writer }) => {
      const emit = (e: TraceEvent) => {
        if (e.kind === "llm") {
          inTok += e.inputTokens;
          outTok += e.outputTokens;
          if (e.step) steps = Math.max(steps, e.step);
        }
        log(`trace.${e.kind}`, { runId, ...e });
        if (e.kind !== "run") writer.write({ type: "data-trace", data: { ...e, at: Date.now() } });
      };

      const agent = createInvestigationAgent(
        {
          brand: { domain: brand.domain, name: brand.name, officialDomains: brand.officialDomains, keywords: brand.keywords },
          notes: brand.notes,
          priorFindings,
        },
        { agentModel: models.agent, fastModel: models.fast, emit, stepOffset },
      );

      emit({ kind: "run", label: "run started", detail: `run ${runId} · brand ${brand.domain} · ${models.agent.id}` });

      const agentStream = await createAgentUIStream({
        agent,
        uiMessages: messages,
        // Continuations (after an approval) must extend the same assistant message, not start a new one.
        originalMessages: messages as SquatUIMessage[],
        abortSignal: req.signal, // "Stop" in the UI aborts the fetch, which aborts the LLM call and tools
        messageMetadata: ({ part }): RunMetadata | undefined => {
          if (part.type === "start") return { runId, agentModel: models.agent.id, startedAt };
          if (part.type === "finish")
            return { runId, agentModel: models.agent.id, startedAt, finishedAt: Date.now(), totalInputTokens: inTok, totalOutputTokens: outTok, steps };
          return undefined;
        },
        onError: (error) => {
          log("run.error", { runId, error: String((error as Error)?.message ?? error) });
          return friendlyError(error);
        },
      });
      writer.merge(agentStream as unknown as ReadableStream<InferUIMessageChunk<SquatUIMessage>>);
    },
    onError: (error) => friendlyError(error),
    onEnd: () => log("run.end", { runId, ms: Date.now() - startedAt, inTok, outTok, steps }),
  });

  return createUIMessageStreamResponse({ stream });
}

function extractUserText(m: unknown): string[] {
  const msg = m as { role?: string; parts?: Array<{ type?: string; text?: string }> };
  if (msg?.role !== "user" || !Array.isArray(msg.parts)) return [];
  return msg.parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text!.slice(0, 2000));
}

/** Errors shown to users: helpful, but never leak keys, stack traces or provider internals. */
function friendlyError(error: unknown): string {
  const msg = String((error as Error)?.message ?? error);
  if (/429|rate.?limit|quota|RESOURCE_EXHAUSTED/i.test(msg)) return "The AI provider is rate-limiting requests (free tier). Wait a minute and press Retry.";
  if (/api key|401|403|permission/i.test(msg)) return "The AI provider rejected the server's API key. Check the deployment configuration.";
  if (/abort/i.test(msg)) return "Run stopped.";
  if (/timeout|timed out/i.test(msg)) return "A step timed out. Press Retry to continue.";
  return "The agent hit an unexpected error. Press Retry; details are in the server logs.";
}
