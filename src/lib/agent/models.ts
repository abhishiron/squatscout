import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

/**
 * Model routing.
 *
 *  AGENT_MODEL: orchestrator. Plans, picks tools, decides on takedowns. Needs reliable tool calling.
 *  FAST_MODEL:  website classifier. Many small structured calls, so it's the cheapest model that
 *               follows a schema. It's a different model, so on Gemini it also draws on a
 *               separate per-model rate-limit bucket.
 *
 * Spec format: "provider:model-id", e.g. "google:gemini-3.5-flash-lite", "groq:openai/gpt-oss-20b".
 */

export const DEFAULT_AGENT_MODEL = "google:gemini-3.5-flash-lite";
export const DEFAULT_FAST_MODEL = "google:gemini-3.1-flash-lite";

export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConfigError";
  }
}

export function resolveModel(spec: string): { model: LanguageModel; id: string } {
  const idx = spec.indexOf(":");
  if (idx < 1) throw new ModelConfigError(`Bad model spec "${spec}". Use provider:model.`);
  const provider = spec.slice(0, idx);
  const id = spec.slice(idx + 1);
  switch (provider) {
    case "google": {
      const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      if (!apiKey) throw new ModelConfigError("GOOGLE_GENERATIVE_AI_API_KEY is not set (get a free key at aistudio.google.com).");
      return { model: createGoogleGenerativeAI({ apiKey })(id), id: spec };
    }
    case "groq": {
      const apiKey = process.env.GROQ_API_KEY;
      if (!apiKey) throw new ModelConfigError("GROQ_API_KEY is not set.");
      return { model: createGroq({ apiKey })(id), id: spec };
    }
    case "openai": {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) throw new ModelConfigError("OPENAI_API_KEY is not set.");
      return { model: createOpenAI({ apiKey })(id), id: spec };
    }
    default:
      throw new ModelConfigError(`Unsupported provider "${provider}" (google | groq | openai).`);
  }
}

const PROVIDER_NAMES: Record<string, string> = { google: "Google Gemini", groq: "Groq", openai: "OpenAI" };

/** Errors shown to users: helpful, but never leak keys, stack traces or provider internals. */
export function friendlyError(error: unknown, modelSpec = ""): string {
  const msg = String((error as Error)?.message ?? error);
  const provider = PROVIDER_NAMES[modelSpec.split(":")[0]] ?? "The AI provider";
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (/429|rate.?limit|quota|RESOURCE_EXHAUSTED/i.test(msg)) return "The AI provider is rate-limiting requests (free tier). Wait a minute and press Retry.";
  // Upstream overload: say plainly it's the provider's outage, not this app, and show their own words.
  if (status === 503 || status === 529 || /high demand|overloaded/i.test(msg) || /\b503\b|UNAVAILABLE/.test(msg)) {
    return `${provider} is overloaded right now (503: ${msg.slice(0, 200)}). This is a temporary outage on ${provider}'s side, not a SquatScout bug. SquatScout already retried automatically; wait a minute and press Retry.`;
  }
  if (/api key|401|403|permission/i.test(msg)) return "The AI provider rejected the server's API key. Check the deployment configuration.";
  if (/abort/i.test(msg)) return "Run stopped.";
  if (/timeout|timed out/i.test(msg)) return "A step timed out. Press Retry to continue.";
  return "The agent hit an unexpected error. Press Retry; details are in the server logs.";
}

export function getModels() {
  return {
    agent: resolveModel(process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL),
    fast: resolveModel(process.env.FAST_MODEL || DEFAULT_FAST_MODEL),
  };
}
