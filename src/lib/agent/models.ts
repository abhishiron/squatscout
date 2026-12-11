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

export function getModels() {
  return {
    agent: resolveModel(process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL),
    fast: resolveModel(process.env.FAST_MODEL || DEFAULT_FAST_MODEL),
  };
}
