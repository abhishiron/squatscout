import { z } from "zod";
import { DomainSchema } from "../domain/normalize";
import { CATEGORIES } from "../analysis/classify";

// ---------- request body (validated at the API boundary) ----------

export const BrandInputSchema = z.object({
  domain: DomainSchema,
  name: z.string().trim().max(60).optional(),
  officialDomains: z.array(DomainSchema).max(10).default([]),
  keywords: z
    .array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,20}$/, "keywords: letters, digits, hyphen"))
    .max(8)
    .default([]),
  notes: z.string().trim().max(500).optional(),
});
export type BrandInput = z.infer<typeof BrandInputSchema>;

/** Cross-session memory: what earlier runs found, stored in the browser and sent back. */
export const PriorFindingSchema = z.object({
  domain: z.string().max(253),
  riskLevel: z.enum(["critical", "high", "medium", "low"]),
  riskScore: z.number().min(0).max(100),
  category: z.string().max(40),
  checkedAt: z.string().max(30),
  actionTaken: z.string().max(40).optional(),
});

export const AgentRequestSchema = z.object({
  id: z.string().max(100).optional(),
  messages: z.array(z.unknown()).min(1).max(40),
  brand: BrandInputSchema,
  priorFindings: z.array(PriorFindingSchema).max(30).default([]),
});

// ---------- final structured report (validated output) ----------

export const FindingSchema = z.object({
  domain: z.string().describe("A domain you investigated with investigate_domain in this run."),
  riskScore: z.number().min(0).max(100).describe("Copy the score investigate_domain returned; the server re-checks it."),
  riskLevel: z.enum(["critical", "high", "medium", "low"]),
  category: z.enum(CATEGORIES),
  keyEvidence: z.array(z.string().max(160)).min(1).max(5),
  recommendedAction: z.enum(["takedown", "monitor", "defensive_register", "ignore"]),
  actionStatus: z.enum(["report_filed", "report_declined", "not_requested"]).default("not_requested"),
  isNew: z.boolean().describe("true if this domain was not in the previous findings for this brand."),
});

export const ReportSchema = z.object({
  summary: z.string().min(20).max(700).describe("2-4 sentence executive summary for a non-technical business owner."),
  overallRisk: z.enum(["critical", "high", "medium", "low"]),
  coverage: z.object({
    candidatesGenerated: z.number().int().min(0),
    candidatesChecked: z.number().int().min(0),
    registeredFound: z.number().int().min(0),
    investigated: z.number().int().min(0),
    certificateLogsUsed: z.boolean(),
  }),
  findings: z.array(FindingSchema).max(15),
  nextSteps: z.array(z.string().max(200)).min(1).max(5),
});
export type Report = z.infer<typeof ReportSchema>;

// ---------- streamed observability data ----------

export type TraceEvent =
  | {
      kind: "llm";
      label: string;
      model: string;
      step?: number;
      inputTokens: number;
      outputTokens: number;
      ms: number;
      finishReason?: string;
    }
  | { kind: "tool"; label: string; toolCallId: string; ms: number; ok: boolean; error?: string }
  | { kind: "guardrail"; label: string; detail: string }
  | { kind: "run"; label: string; detail: string };

export interface RunMetadata {
  runId: string;
  agentModel?: string;
  startedAt?: number;
  finishedAt?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  steps?: number;
}
