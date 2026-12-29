import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream, type ModelMessage, type ToolApprovalResponse } from "ai";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createInvestigationAgent } from "@/lib/agent/agent";
import { MAX_STEPS } from "@/lib/agent/prompt";
import type { TraceEvent } from "@/lib/agent/schemas";
import { fakeInternet } from "./fixtures/fake-internet";

/**
 * Agent-loop tests with a scripted model. These check the *harness* (approval
 * policy, HITL, report validation, step budget, tracing), not model quality.
 * Model quality is covered by `npm run eval` against a real model.
 */

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};
let n = 0;
const call = (toolName: string, input: unknown) => ({ type: "tool-call" as const, toolCallId: `c${++n}`, toolName, input: JSON.stringify(input) });
const step = (...content: Array<ReturnType<typeof call> | { type: "text"; text: string }>) => ({
  content,
  finishReason: { unified: content.some((c) => c.type === "tool-call") ? ("tool-calls" as const) : ("stop" as const), raw: undefined },
  usage,
  warnings: [],
});

const brand = { domain: "acmepay.com", name: "AcmePay", officialDomains: [], keywords: [] };

const goodReport = (overrides: Record<string, unknown> = {}) => ({
  summary: "One critical phishing domain targets AcmePay customers; a takedown was filed. One lookalike is a defensive redirect.",
  overallRisk: "critical",
  coverage: { candidatesGenerated: 20, candidatesChecked: 3, registeredFound: 2, investigated: 2, certificateLogsUsed: true },
  findings: [
    { domain: "acmepay-login.com", riskScore: 50, riskLevel: "high", category: "phishing", keyEvidence: ["password form"], recommendedAction: "takedown", actionStatus: "report_filed", isNew: true },
    { domain: "acmepay.net", riskScore: 3, riskLevel: "low", category: "defensive_redirect", keyEvidence: ["redirects to official"], recommendedAction: "ignore", isNew: true },
  ],
  nextSteps: ["Monitor weekly"],
  ...overrides,
});

const classifierModel = () =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify({ category: "phishing", confidence: 0.92, rationale: "Credential form posing as AcmePay.", impersonationSignals: ["login form"] }) }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
  });

describe("investigation agent (scripted model)", () => {
  it("runs plan → tools → HITL pause → approved action → validated report", async () => {
    const trace: TraceEvent[] = [];
    const agentModel = new MockLanguageModelV4({
      doGenerate: [
        step({ type: "text", text: "Generating candidates and checking CT logs." }, call("generate_lookalikes", { maxCandidates: 20 }), call("search_certificate_logs", {})),
        step(call("check_registrations", { domains: ["acmepay-login.com", "acmepay.net", "acmpay.com"] })),
        step(call("investigate_domain", { domain: "acmepay-login.com", technique: "combosquat" }), call("investigate_domain", { domain: "acmepay.net", technique: "tld-swap" })),
        // One legit takedown, one that policy must auto-deny (defensive redirect, low risk)
        step(call("file_takedown_report", { domain: "acmepay-login.com", reason: "Credential phishing page impersonating AcmePay." }), call("file_takedown_report", { domain: "acmepay.net", reason: "Lookalike TLD of the brand domain." })),
        // --- after approval ---
        step(call("submit_report", goodReport({ findings: [...goodReport().findings, { domain: "made-up.com", riskScore: 90, riskLevel: "critical", category: "phishing", keyEvidence: ["x"], recommendedAction: "takedown", isNew: true }] }))),
        step(call("submit_report", goodReport())),
      ],
    });

    const agent = createInvestigationAgent(
      { brand, priorFindings: [] },
      { agentModel: { model: agentModel, id: "mock:agent" }, fastModel: { model: classifierModel(), id: "mock:fast" }, net: fakeInternet(), emit: (e) => trace.push(e) },
    );

    // Turn 1: runs until the takedown needs a human.
    const messages: ModelMessage[] = [{ role: "user", content: "Investigate acmepay.com" }];
    const r1 = await agent.generate({ messages });
    messages.push(...r1.responseMessages);

    const approvals = r1.content.filter((p) => p.type === "tool-approval-request");
    const manual = approvals.filter((p) => !p.isAutomatic);
    const automatic = approvals.filter((p) => p.isAutomatic);
    expect(manual).toHaveLength(1);
    expect(manual[0].toolCall.input).toMatchObject({ domain: "acmepay-login.com" });
    expect(automatic).toHaveLength(1); // policy denied the defensive redirect without bothering the human

    // The phishing domain's evidence is in the history and scored critical by code, not by the model.
    const inv = r1.content.find((p) => p.type === "tool-result" && p.toolName === "investigate_domain" && (p.output as { domain: string }).domain === "acmepay-login.com");
    expect((inv as { output: { risk: { level: string } } }).output.risk.level).toBe("critical");

    // Turn 2: human approves → tool executes → report (first one rejected for a hallucinated domain) → accepted.
    const response: ToolApprovalResponse = { type: "tool-approval-response", approvalId: manual[0].approvalId, approved: true };
    messages.push({ role: "tool", content: [response] });
    const r2 = await agent.generate({ messages });

    // The approved call executes at the start of turn 2, before the first model step.
    const filedPart = r2.responseMessages
      .flatMap((m) => (m.role === "tool" ? m.content : []))
      .find((p) => p.type === "tool-result" && p.toolName === "file_takedown_report");
    const filed = filedPart?.type === "tool-result" && filedPart.output.type === "json" ? { output: filedPart.output.value } : undefined;
    expect(filed).toBeDefined();
    expect((filed as { output: { intendedRecipient: string; status: string } }).output).toMatchObject({ intendedRecipient: "abuse@cheapnames.example", status: "prepared" });

    const errors = r2.steps.flatMap((s) => s.content).filter((p) => p.type === "tool-error");
    expect(errors.some((e) => /never investigated: made-up.com/.test(String((e as { error: Error }).error?.message)))).toBe(true);

    const accepted = r2.steps.at(-1)!.content.find((p) => p.type === "tool-result" && p.toolName === "submit_report") as
      | { output: { report: { findings: Array<{ domain: string; riskScore: number; riskLevel: string }>; overallRisk: string }; corrections: string[] } }
      | undefined;
    expect(accepted).toBeDefined();
    // Server corrected the model's under-stated score for the phishing domain.
    expect(accepted!.output.report.findings[0].domain).toBe("acmepay-login.com");
    expect(accepted!.output.report.findings[0].riskLevel).toBe("critical");
    expect(accepted!.output.report.overallRisk).toBe("critical");
    expect(accepted!.output.corrections.length).toBeGreaterThan(0);

    // Observability: every LLM step and tool execution was traced, including the classifier's own calls.
    expect(trace.filter((t) => t.kind === "llm" && t.label.startsWith("agent step")).length).toBeGreaterThanOrEqual(6);
    expect(trace.some((t) => t.kind === "llm" && t.label === "classify_website")).toBe(true);
    expect(trace.filter((t) => t.kind === "tool").length).toBeGreaterThanOrEqual(8);
  });

  it("forces a report instead of looping forever", async () => {
    const trace: TraceEvent[] = [];
    // A model that would call generate_lookalikes forever...
    const loopy = new MockLanguageModelV4({
      doGenerate: async (opts) => {
        const forced = opts.toolChoice?.type === "tool" && opts.toolChoice.toolName === "submit_report";
        return forced
          ? step(call("submit_report", { ...goodReport(), findings: [], overallRisk: "low" }))
          : step(call("generate_lookalikes", { maxCandidates: 10 }));
      },
    });
    const agent = createInvestigationAgent(
      { brand, priorFindings: [] },
      { agentModel: { model: loopy, id: "mock:loopy" }, fastModel: null, net: fakeInternet(), emit: (e) => trace.push(e) },
    );
    const r = await agent.generate({ prompt: "go" });
    expect(r.steps.length).toBeLessThanOrEqual(MAX_STEPS);
    expect(r.steps.at(-1)!.content.some((p) => p.type === "tool-result" && p.toolName === "submit_report")).toBe(true);
    expect(trace.some((t) => t.kind === "guardrail" && t.label === "step-budget")).toBe(true);
  });

  it("policy blocks takedowns of uninvestigated or official domains", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        step(call("file_takedown_report", { domain: "acmepay.com", reason: "Testing the policy guard here." }), call("file_takedown_report", { domain: "acmepay-login.com", reason: "Not investigated yet at all." })),
        step({ type: "text", text: "Both were denied." }),
      ],
    });
    const agent = createInvestigationAgent({ brand, priorFindings: [] }, { agentModel: { model, id: "m" }, fastModel: null, net: fakeInternet() });
    const r = await agent.generate({ prompt: "go" });
    const reqs = r.steps.flatMap((s) => s.content).filter((p) => p.type === "tool-approval-request");
    expect(reqs).toHaveLength(2);
    expect(reqs.every((p) => p.isAutomatic)).toBe(true);
    const denied = r.steps.flatMap((s) => s.content).filter((p) => p.type === "tool-result" && p.toolName === "file_takedown_report");
    expect(denied).toHaveLength(0); // nothing executed
  });

  it("retries a step when the provider sends 503 mid-stream (Gemini 'high demand')", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks:
            ++calls === 1
              ? [{ type: "stream-start", warnings: [] }, { type: "error", error: { message: "This model is currently experiencing high demand.", code: 503, status: "UNAVAILABLE" } }]
              : [
                  { type: "stream-start", warnings: [] },
                  { type: "text-start", id: "t" },
                  { type: "text-delta", id: "t", delta: "recovered" },
                  { type: "text-end", id: "t" },
                  { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
                ],
        }),
      }),
    });
    const agent = createInvestigationAgent({ brand, priorFindings: [] }, { agentModel: { model, id: "m" }, fastModel: null, net: fakeInternet() });
    const r = await agent.stream({ prompt: "go" });
    expect(await r.text).toBe("recovered");
    expect(calls).toBe(2);
  });
});
