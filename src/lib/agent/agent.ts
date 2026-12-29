import { generateText, isStepCount, Output, StopCondition, tool, ToolLoopAgent, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import { CLASSIFIER_SYSTEM, ClassificationSchema, type LlmClassifier } from "../analysis/classify";
import { levelFor } from "../analysis/risk";
import { DomainStringSchema, normalizeDomain } from "../domain/normalize";
import { defaultDeps, type NetDeps } from "../net/http";
import {
  CheckInput,
  checkTool,
  composeTakedownEmail,
  CtInput,
  ctTool,
  GenerateInput,
  generateTool,
  InvestigateInput,
  investigateTool,
  StoresInput,
  storesTool,
  ToolInputError,
  type BrandContext,
  type ToolEnv,
} from "../tools/core";
import { collectInvestigations } from "./evidence";
import { buildInstructions, MAX_INVESTIGATIONS, MAX_STEPS, TAKEDOWN_MIN_SCORE } from "./prompt";
import { ReportSchema, type PriorFindingSchema, type TraceEvent } from "./schemas";
import { deliverReport } from "./delivery";

export interface AgentDeps {
  agentModel: { model: LanguageModel; id: string };
  fastModel: { model: LanguageModel; id: string } | null;
  net?: NetDeps;
  emit?: (e: TraceEvent) => void;
  /** steps taken in earlier turns of the same run, for continuous trace numbering */
  stepOffset?: number;
}

export interface AgentRunInput {
  brand: BrandContext;
  notes?: string;
  priorFindings: z.infer<typeof PriorFindingSchema>[];
}

/** Classifier on the FAST model: structured output, its own trace events, and its own timeout. */
export function makeClassifier(fast: AgentDeps["fastModel"], emit?: AgentDeps["emit"]): LlmClassifier | null {
  if (!fast) return null;
  return async (prompt, signal) => {
    const t0 = Date.now();
    const res = await generateText({
      model: fast.model,
      instructions: CLASSIFIER_SYSTEM,
      prompt,
      output: Output.object({ schema: ClassificationSchema }),
      temperature: 0,
      maxRetries: 2,
      abortSignal: signal,
      timeout: 20_000,
      telemetry: { functionId: "squatscout.classify-website" },
    });
    emit?.({
      kind: "llm",
      label: "classify_website",
      model: fast.id,
      inputTokens: res.usage.inputTokens ?? 0,
      outputTokens: res.usage.outputTokens ?? 0,
      ms: Date.now() - t0,
      finishReason: res.finishReason,
    });
    return ClassificationSchema.parse(res.output); // validate again: never trust structured output blindly
  };
}

export function createTools(env: ToolEnv) {
  return {
    generate_lookalikes: tool({
      description:
        "Generate prioritised lookalike domain candidates for the protected brand (typos, homoglyphs, TLD swaps, combosquats). Pure computation, no network.",
      inputSchema: GenerateInput,
      execute: (input) => generateTool(env, input),
    }),
    search_certificate_logs: tool({
      description:
        "Search public Certificate Transparency logs for recently issued TLS certificates on domains containing the brand name. Finds combosquats permutations miss. May be slow or unavailable.",
      inputSchema: CtInput,
      execute: (input, { abortSignal }) => ctTool(env, input, abortSignal),
    }),
    check_registrations: tool({
      description:
        "Check via DNS which candidate domains are registered, and whether they have a website (A record) or email (MX). Batch up to 80 domains per call.",
      inputSchema: CheckInput,
      execute: (input, { abortSignal }) => checkTool(env, input, abortSignal),
    }),
    find_fake_stores: tool({
      description:
        "Find live domains made of the brand plus a shopping word (wear, outlet, sale...) on .shop, .store and .com. Already DNS-checked: returned domains exist and have a website.",
      inputSchema: StoresInput,
      execute: (input, { abortSignal }) => storesTool(env, input, abortSignal),
    }),
    investigate_domain: tool({
      description: `Deep-check ONE registered domain: RDAP registration data (age, registrar, abuse contact), a safe website inspection, website classification, and a deterministic risk score with factors. Budget: ${MAX_INVESTIGATIONS} per run. Call several in parallel.`,
      inputSchema: InvestigateInput,
      execute: (input, { abortSignal }) => investigateTool(env, input, abortSignal),
    }),
    file_takedown_report: tool({
      description: `Send an abuse/takedown report for a domain to its registrar. CONSEQUENTIAL: requires human approval. Only for domains already investigated in this run with risk >= ${TAKEDOWN_MIN_SCORE} and category phishing or brand_impersonation.`,
      inputSchema: z.object({
        domain: DomainStringSchema,
        reason: z.string().min(10).max(300).describe("One-sentence justification shown to the approver and included in the report."),
      }),
      execute: async ({ domain, reason }, { messages }) => {
        const d = normalizeDomain(domain);
        const ev = d ? collectInvestigations(messages).get(d) : undefined;
        if (!ev) throw new ToolInputError(`${domain} has not been investigated in this run.`);
        const email = composeTakedownEmail(env.brand, ev, reason);
        return deliverReport(email, ev.domain);
      },
    }),
    submit_report: tool({
      description:
        "Submit the final structured investigation report. Call exactly once, at the end. The server validates every finding against investigation evidence.",
      inputSchema: ReportSchema,
      execute: async (report, { messages }) => {
        const verified = collectInvestigations(messages);
        const unverified = report.findings.filter((f) => !verified.has(normalizeDomain(f.domain) ?? f.domain));
        if (unverified.length) {
          // Thrown errors go back to the model as tool errors, so it can fix the report and resubmit.
          throw new ToolInputError(
            `Report rejected: these findings were never investigated: ${unverified.map((u) => u.domain).join(", ")}. Remove them or investigate them first.`,
          );
        }
        // The server, not the model, is the source of truth for numbers.
        const corrections: string[] = [];
        const findings = report.findings.map((f) => {
          const ev = verified.get(normalizeDomain(f.domain) ?? f.domain)!;
          const fixed = { ...f, riskScore: ev.risk.score, riskLevel: ev.risk.level, category: ev.classification.category };
          if (f.riskScore !== ev.risk.score || f.category !== ev.classification.category) {
            corrections.push(`${f.domain}: model said ${f.riskScore}/${f.category}, evidence says ${ev.risk.score}/${ev.classification.category}`);
          }
          return fixed;
        });
        findings.sort((a, b) => b.riskScore - a.riskScore);
        const overallRisk = findings.length ? levelFor(findings[0].riskScore) : "low";
        return { accepted: true as const, report: { ...report, findings, overallRisk }, corrections };
      },
    }),
  } satisfies ToolSet;
}

export type SquatTools = ReturnType<typeof createTools>;

/** Stop as soon as a report has been *accepted* (a rejected submit_report lets the model fix it). */
export const reportAccepted: StopCondition<SquatTools> = ({ steps }) =>
  steps.at(-1)?.content.some((p) => p.type === "tool-result" && p.toolName === "submit_report") ?? false;

export function createInvestigationAgent(run: AgentRunInput, deps: AgentDeps) {
  const env: ToolEnv = {
    deps: deps.net ?? defaultDeps,
    brand: run.brand,
    classifier: makeClassifier(deps.fastModel, deps.emit),
    budget: { investigationsLeft: MAX_INVESTIGATIONS },
  };
  const tools = createTools(env);
  const official = [run.brand.domain, ...run.brand.officialDomains];
  const stepStart = new Map<number, number>();

  return new ToolLoopAgent({
    model: deps.agentModel.model,
    instructions: buildInstructions(run.brand, run.notes, run.priorFindings),
    tools,
    temperature: 0.2,
    maxRetries: 3, // exponential backoff on 429/5xx, which free tiers hit often
    // Gemini sends "503 high demand" mid-stream, which maxRetries doesn't cover: rerun just the failed step (2s, 4s, 8s backoff).
    // shortcut: ToolLoopAgentSettings doesn't type streamRetries yet (ai 7.1.4) but forwards it to streamText; spread it in until the type catches up.
    ...{ streamRetries: 3 },
    stopWhen: [isStepCount(MAX_STEPS), reportAccepted],

    // Human-in-the-loop with a server-side policy in front of it.
    toolApproval: {
      file_takedown_report: ({ domain }, { messages }) => {
        const d = normalizeDomain(domain) ?? domain;
        if (official.some((o) => d === o || d.endsWith(`.${o}`))) {
          return { type: "denied", reason: "Policy: cannot file a takedown against one of the brand's own domains." };
        }
        const ev = collectInvestigations(messages).get(d);
        if (!ev) return { type: "denied", reason: "Policy: investigate the domain before requesting a takedown." };
        if (ev.risk.score < TAKEDOWN_MIN_SCORE) {
          return { type: "denied", reason: `Policy: risk ${ev.risk.score} is below the takedown threshold (${TAKEDOWN_MIN_SCORE}).` };
        }
        return "user-approval";
      },
    },
    // HMAC-binds approvals to this server, so a client can't forge an "approved" message.
    experimental_toolApprovalSecret: process.env.TOOL_APPROVAL_SECRET || undefined,

    // When the step budget is nearly spent, force a graceful finish instead of a hard cut-off.
    prepareStep: ({ stepNumber }) => {
      if (stepNumber >= MAX_STEPS - 2) {
        deps.emit?.({ kind: "guardrail", label: "step-budget", detail: `Step ${stepNumber + 1}/${MAX_STEPS}: forcing submit_report` });
        return { activeTools: ["submit_report"], toolChoice: { type: "tool", toolName: "submit_report" } };
      }
      return {};
    },

    onStepStart: ({ stepNumber }) => {
      stepStart.set(stepNumber, Date.now());
    },
    onStepEnd: ({ stepNumber, usage, finishReason }) => {
      deps.emit?.({
        kind: "llm",
        label: `agent step ${stepNumber + 1 + (deps.stepOffset ?? 0)}`,
        model: deps.agentModel.id,
        step: stepNumber + 1 + (deps.stepOffset ?? 0),
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        ms: Date.now() - (stepStart.get(stepNumber) ?? Date.now()),
        finishReason,
      });
    },
    onToolExecutionEnd: ({ toolCall, toolExecutionMs, toolOutput }) => {
      deps.emit?.({
        kind: "tool",
        label: toolCall.toolName,
        toolCallId: toolCall.toolCallId,
        ms: toolExecutionMs,
        ok: toolOutput.type === "tool-result",
        error: toolOutput.type === "tool-error" ? String((toolOutput.error as Error)?.message ?? toolOutput.error).slice(0, 200) : undefined,
      });
    },
  });
}
