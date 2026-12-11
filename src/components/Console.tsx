"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SquatUIMessage } from "@/lib/agent/ui-types";
import { deleteCase, loadCases, saveCase, useCases, type CaseRecord } from "@/lib/client/memory";
import { DomainDiff } from "./DomainDiff";
import { ToolPart } from "./ToolPart";
import { Button, CATEGORY_LABEL, RiskBadge, Spinner, type Out } from "./ui";

type Brand = { domain: string; name?: string; officialDomains: string[]; keywords: string[]; notes?: string };

const EXAMPLES = ["razorpay.com", "zerodha.com", "swiggy.com", "paypal.com"];

function cleanDomainInput(v: string) {
  return v.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
}
const splitList = (v: string) => v.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

// The brand travels with every request, including the automatic resend after an approval,
// so it lives at module scope next to the transport rather than in component state.
const session: { brand: Brand | null } = { brand: null };
const transport = new DefaultChatTransport<SquatUIMessage>({
  api: "/api/agent",
  body: () => {
    const b = session.brand;
    const prior = b ? (loadCases()[b.domain]?.findings ?? []) : [];
    return { brand: b, priorFindings: prior };
  },
});

export function Console() {
  const [brand, setBrand] = useState<Brand | null>(null);
  const cases = useCases();
  const savedReportRef = useRef<string | null>(null);

  const { messages, sendMessage, status, stop, error, regenerate, clearError, addToolApprovalResponse, setMessages } = useChat<SquatUIMessage>({
    transport,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    experimental_throttle: 60,
  });

  const busy = status === "submitted" || status === "streaming";
  const assistantParts = useMemo(() => messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts), [messages]);

  // Derived run state
  const investigations = useMemo(() => {
    const map = new Map<string, Out<"investigate_domain">>();
    for (const p of assistantParts) if (p.type === "tool-investigate_domain" && p.state === "output-available") map.set(p.output.domain, p.output);
    return map;
  }, [assistantParts]);
  const report = useMemo(() => {
    for (let i = assistantParts.length - 1; i >= 0; i--) {
      const p = assistantParts[i];
      if (p.type === "tool-submit_report" && p.state === "output-available") return p.output.report;
    }
    return null;
  }, [assistantParts]);
  const filed = useMemo(() => {
    const s = new Map<string, string>();
    for (const p of assistantParts) {
      if (p.type !== "tool-file_takedown_report") continue;
      const d = (p.input as { domain?: string } | undefined)?.domain;
      if (!d) continue;
      if (p.state === "output-available") s.set(d, "report filed");
      if (p.state === "output-denied") s.set(d, "not filed");
    }
    return s;
  }, [assistantParts]);
  const pendingApprovals = assistantParts.filter((p) => p.type === "tool-file_takedown_report" && p.state === "approval-requested" && !p.approval.isAutomatic).length;
  const traces = assistantParts.filter((p) => p.type === "data-trace").map((p) => p.data);
  const lastMeta = [...messages].reverse().find((m) => m.role === "assistant")?.metadata;

  // Memory: persist the accepted report once per run.
  useEffect(() => {
    if (!report || !brand) return;
    const sig = JSON.stringify(report.findings.map((f) => [f.domain, f.riskScore]));
    if (savedReportRef.current === sig) return;
    savedReportRef.current = sig;
    const today = new Date().toISOString().slice(0, 10);
    const rec: CaseRecord = {
      brand: { domain: cleanDomainInput(brand.domain), name: brand.name, officialDomains: brand.officialDomains, keywords: brand.keywords },
      updatedAt: new Date().toISOString(),
      overallRisk: report.overallRisk,
      summary: report.summary,
      findings: report.findings.map((f) => ({
        domain: f.domain,
        riskLevel: f.riskLevel,
        riskScore: f.riskScore,
        category: f.category,
        checkedAt: today,
        actionTaken: filed.get(f.domain) ?? (f.actionStatus !== "not_requested" ? f.actionStatus.replace("_", " ") : undefined),
      })),
    };
    saveCase(rec);
  }, [report, brand, filed]);

  function start(b: Brand) {
    const clean = { ...b, domain: cleanDomainInput(b.domain) };
    session.brand = clean;
    savedReportRef.current = null;
    setBrand(clean);
    setMessages([]);
    clearError();
    const prior = loadCases()[clean.domain];
    sendMessage({
      text: prior
        ? `Re-scan ${clean.domain} for lookalike domains. Compare with the previous scan from ${prior.updatedAt.slice(0, 10)}.`
        : `Find lookalike domains impersonating ${clean.domain}, assess them, and prepare takedowns for real threats.`,
    });
  }

  const brandDomain = brand ? cleanDomainInput(brand.domain) : "";

  return (
    <div className="mx-auto grid max-w-[1480px] gap-6 px-4 py-5 lg:grid-cols-[320px_minmax(0,1fr)] lg:px-6 xl:grid-cols-[320px_minmax(0,1fr)_280px]">
      <aside className="space-y-6 lg:sticky lg:top-5 lg:self-start">
        <header>
          <h1 className="text-[22px] font-bold leading-tight">SquatScout</h1>
          <p className="mt-1 text-sm text-muted">Finds websites pretending to be your brand, proves it, and drafts the takedown. You approve every report.</p>
        </header>
        <BrandForm key={brand?.domain ?? "new"} disabled={busy} onStart={start} initial={brand} />
        <CaseHistory
          cases={cases}
          onOpen={(c) => start({ ...c.brand })}
          onDelete={deleteCase}
          disabled={busy}
        />
      </aside>

      <main className={`min-w-0 space-y-6 ${brand ? "" : "xl:col-span-2"}`} aria-live="polite">
        {!brand ? (
          <EmptyState onPick={(d) => start({ domain: d, officialDomains: [], keywords: [] })} />
        ) : (
          <>
            <RunHeader
              brand={brandDomain}
              status={status}
              hasReport={!!report}
              pendingApprovals={pendingApprovals}
              onStop={stop}
              onResume={() => sendMessage({ text: "Continue the investigation from where you stopped, then submit the report." })}
              stepsDone={traces.filter((t) => t.kind === "llm" && t.step).length}
            />

            {error && (
              <ErrorBanner
                error={error}
                onRetry={() => {
                  clearError();
                  regenerate();
                }}
              />
            )}

            <Findings brand={brandDomain} report={report} live={[...investigations.values()]} filed={filed} busy={busy} />

            <section aria-labelledby="log-h">
              <h2 id="log-h" className="mb-2 text-[17px] font-semibold">
                What the agent did
              </h2>
              <StepLog
                messages={messages}
                brand={brandDomain}
                busy={busy}
                evidenceFor={(d) => investigations.get(d)}
                onApproval={(id, approved, reason) => addToolApprovalResponse({ id, approved, reason })}
              />
            </section>
          </>
        )}
      </main>

      {brand && (
        <aside className="xl:sticky xl:top-5 xl:self-start">
          <TracePanel traces={traces} meta={lastMeta} busy={busy} />
        </aside>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function BrandForm({ onStart, disabled, initial }: { onStart: (b: Brand) => void; disabled: boolean; initial: Brand | null }) {
  const [domain, setDomain] = useState(initial?.domain ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [official, setOfficial] = useState(initial?.officialDomains.join(", ") ?? "");
  const [keywords, setKeywords] = useState(initial?.keywords.join(", ") ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [more, setMore] = useState(false);
  const valid = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(cleanDomainInput(domain));

  return (
    <form
      className="space-y-3 rounded-lg bg-sheet p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || disabled) return;
        onStart({ domain, name: name || undefined, officialDomains: splitList(official), keywords: splitList(keywords), notes: notes || undefined });
      }}
    >
      <label className="block">
        <span className="text-sm font-semibold">Your website</span>
        <input
          className="domain mt-1 w-full rounded-md border border-rule bg-paper/40 px-3 py-2 text-[16px] focus:border-signal focus:outline-none"
          placeholder="yourbrand.com"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <button type="button" className="text-sm text-signal" aria-expanded={more} onClick={() => setMore((v) => !v)}>
        {more ? "Fewer options" : "Add brand details (optional)"}
      </button>
      {more && (
        <div className="space-y-3">
          <Field label="Brand name" value={name} onChange={setName} placeholder="Razorpay" />
          <Field label="Other domains you own" value={official} onChange={setOfficial} placeholder="razorpay.in, rzp.io" hint="Never flagged as threats." domain />
          <Field label="Words scammers might add" value={keywords} onChange={setKeywords} placeholder="upi, kyc, refund" hint="Used for combos like brand-kyc.com." />
          <label className="block">
            <span className="text-sm font-semibold">Notes for the analyst</span>
            <textarea
              className="mt-1 w-full rounded-md border border-rule px-3 py-2 text-sm focus:border-signal focus:outline-none"
              rows={2}
              maxLength={500}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Customers reported fake refund pages last week."
            />
          </label>
        </div>
      )}
      <Button type="submit" disabled={!valid || disabled} className="w-full py-2.5">
        {disabled ? "Investigation running…" : "Start investigation"}
      </Button>
    </form>
  );
}

function Field({ label, value, onChange, placeholder, hint, domain }: { label: string; value: string; onChange: (v: string) => void; placeholder: string; hint?: string; domain?: boolean }) {
  return (
    <label className="block">
      <span className="text-sm font-semibold">{label}</span>
      <input
        className={`${domain ? "domain " : ""}mt-1 w-full rounded-md border border-rule px-3 py-1.5 text-sm focus:border-signal focus:outline-none`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
      />
      {hint && <span className="mt-0.5 block text-[13px] text-muted">{hint}</span>}
    </label>
  );
}

function CaseHistory({ cases, onOpen, onDelete, disabled }: { cases: Record<string, CaseRecord>; onOpen: (c: CaseRecord) => void; onDelete: (d: string) => void; disabled: boolean }) {
  const list = Object.values(cases).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <section aria-labelledby="hist-h">
      <h2 id="hist-h" className="text-sm font-semibold">
        Your brands
      </h2>
      {list.length === 0 ? (
        <p className="mt-1 text-sm text-muted">Past scans are saved in this browser. Re-scanning a brand shows what changed since last time.</p>
      ) : (
        <ul className="mt-1 divide-y divide-rule">
          {list.map((c) => {
            const threats = c.findings.filter((f) => f.riskLevel === "critical" || f.riskLevel === "high").length;
            return (
              <li key={c.brand.domain} className="flex items-center gap-2 py-2">
                <button disabled={disabled} onClick={() => onOpen(c)} className="min-w-0 flex-1 text-left disabled:opacity-50">
                  <span className="domain block truncate">{c.brand.domain}</span>
                  <span className="text-[13px] text-muted">
                    {threats} threat{threats === 1 ? "" : "s"}, scanned {c.updatedAt.slice(0, 10)}
                  </span>
                </button>
                <button onClick={() => onDelete(c.brand.domain)} className="text-[13px] text-muted hover:text-crit" aria-label={`Forget ${c.brand.domain}`}>
                  Forget
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function EmptyState({ onPick }: { onPick: (d: string) => void }) {
  const pairs: Array<[string, string]> = [
    ["paypal.com", "paypa1.com"],
    ["microsoft.com", "rnicrosoft.com"],
    ["hdfcbank.com", "hdfcbank-kyc.com"],
  ];
  return (
    <section className="rounded-lg bg-sheet px-6 py-10 md:px-10 md:py-12">
      <table className="text-[clamp(20px,3.2vw,38px)] leading-[1.25]">
        <thead>
          <tr className="text-left text-sm text-muted">
            <th className="pb-2 pr-8 font-normal">Your site</th>
            <th className="pb-2 font-normal">The scam site</th>
          </tr>
        </thead>
        <tbody>
          {pairs.map(([real, fake]) => (
            <tr key={fake}>
              <td className="domain whitespace-nowrap pr-8 text-muted">{real}</td>
              <td>
                <DomainDiff domain={fake} brand={real} className="font-semibold" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-10 max-w-[62ch] space-y-3 text-[16px]">
        <p>
          Scammers register addresses one letter away from yours, then use them for fake login pages, refund scams and invoice fraud. Brand-protection services that catch them cost more than most small businesses can spend.
        </p>
        <p>
          Enter your website on the left. The agent generates likely lookalikes, checks which exist, inspects the dangerous ones, scores each with the evidence shown, and drafts a takedown report for the registrar. Nothing is sent without your approval.
        </p>
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">Try one:</span>
        {EXAMPLES.map((d) => (
          <button key={d} onClick={() => onPick(d)} className="domain rounded-md border border-rule px-2.5 py-1 hover:border-signal hover:text-signal">
            {d}
          </button>
        ))}
      </div>
    </section>
  );
}

function RunHeader({
  brand,
  status,
  hasReport,
  pendingApprovals,
  onStop,
  onResume,
  stepsDone,
}: {
  brand: string;
  status: string;
  hasReport: boolean;
  pendingApprovals: number;
  onStop: () => void;
  onResume: () => void;
  stepsDone: number;
}) {
  const busy = status === "submitted" || status === "streaming";
  let line: React.ReactNode;
  if (busy) line = <Spinner label={status === "submitted" ? "Starting the agent" : `Working, step ${Math.max(stepsDone, 1)}`} />;
  else if (pendingApprovals) line = <span className="font-semibold text-signal">Waiting for your decision on {pendingApprovals} takedown report{pendingApprovals > 1 ? "s" : ""}</span>;
  else if (hasReport) line = <span className="text-low">Investigation complete</span>;
  else if (status === "error") line = <span className="text-crit">Stopped by an error</span>;
  else line = <span className="text-muted">Stopped before the report was finished</span>;

  return (
    <section className="flex flex-wrap items-end justify-between gap-4 border-b border-rule pb-4">
      <div className="min-w-0">
        <p className="text-sm text-muted">Protecting</p>
        <p className="domain truncate text-[clamp(28px,4vw,44px)] font-semibold leading-tight">{brand}</p>
        <p className="mt-1 text-sm">{line}</p>
      </div>
      <div className="flex gap-2">
        {busy && (
          <Button variant="danger" onClick={onStop}>
            Stop
          </Button>
        )}
        {!busy && !hasReport && !pendingApprovals && status !== "error" && (
          <Button variant="quiet" onClick={onResume}>
            Resume
          </Button>
        )}
      </div>
    </section>
  );
}

function ErrorBanner({ error, onRetry }: { error: Error; onRetry: () => void }) {
  let msg = error.message;
  try {
    const j = JSON.parse(msg);
    msg = [j.error, ...(j.issues ?? [])].filter(Boolean).join(" ");
  } catch {
    /* plain text */
  }
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-crit/30 bg-crit-soft px-4 py-3 text-sm">
      <span className="text-crit">{msg || "Something went wrong."}</span>
      <Button variant="quiet" className="bg-sheet" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function Findings({
  brand,
  report,
  live,
  filed,
  busy,
}: {
  brand: string;
  report: Out<"submit_report">["report"] | null;
  live: Out<"investigate_domain">[];
  filed: Map<string, string>;
  busy: boolean;
}) {
  const rows = report
    ? report.findings.map((f) => ({ domain: f.domain, level: f.riskLevel, score: f.riskScore, category: f.category, evidence: f.keyEvidence[0], action: f.recommendedAction, isNew: f.isNew }))
    : live
        .slice()
        .sort((a, b) => b.risk.score - a.risk.score)
        .map((o) => ({ domain: o.domain, level: o.risk.level, score: o.risk.score, category: o.classification.category, evidence: o.risk.factors[0]?.factor, action: undefined, isNew: undefined }));

  if (!rows.length && !report) {
    return busy ? null : null;
  }

  const ACTION: Record<string, string> = { takedown: "Take down", monitor: "Monitor", defensive_register: "Register it yourself", ignore: "No action" };

  return (
    <section aria-labelledby="find-h" className="rounded-lg bg-sheet p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="find-h" className="text-[17px] font-semibold">
          {report ? "Findings" : "Findings so far"}
        </h2>
        {report && <RiskBadge level={report.overallRisk} />}
      </div>
      {report && <p className="mt-2 max-w-[75ch] text-[15px]">{report.summary}</p>}
      {report && (
        <p className="mt-2 text-sm text-muted">
          {report.coverage.candidatesChecked} lookalikes checked, {report.coverage.registeredFound} registered, {report.coverage.investigated} investigated
          {report.coverage.certificateLogsUsed ? ", certificate logs searched" : ""}.
        </p>
      )}
      {rows.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-muted">
                <th className="py-2 pr-3 font-normal">Domain</th>
                <th className="py-2 pr-3 font-normal">Risk</th>
                <th className="py-2 pr-3 font-normal">What it is</th>
                <th className="py-2 pr-3 font-normal">Main evidence</th>
                {report && <th className="py-2 font-normal">Action</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.domain} className="border-b border-rule/60 align-top last:border-0">
                  <td className="py-2.5 pr-3">
                    <DomainDiff domain={r.domain} brand={brand} className="text-[15px]" />
                    {r.isNew === true && <span className="ml-2 text-[12px] font-semibold text-signal">new</span>}
                  </td>
                  <td className="py-2.5 pr-3">
                    <RiskBadge level={r.level} score={r.score} />
                  </td>
                  <td className="py-2.5 pr-3">{CATEGORY_LABEL[r.category] ?? r.category}</td>
                  <td className="py-2.5 pr-3 text-muted">{r.evidence}</td>
                  {report && (
                    <td className="py-2.5">
                      {r.action ? ACTION[r.action] : ""}
                      {filed.get(r.domain) && <span className="block text-[13px] text-muted">{filed.get(r.domain)}</span>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {report && report.nextSteps.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold">Next steps</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
            {report.nextSteps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function StepLog({
  messages,
  brand,
  busy,
  onApproval,
  evidenceFor,
}: {
  messages: SquatUIMessage[];
  brand: string;
  busy: boolean;
  onApproval: (id: string, approved: boolean, reason?: string) => void;
  evidenceFor: (d: string) => Out<"investigate_domain"> | undefined;
}) {
  // Agent steps are a real sequence, so they are numbered.
  type Step = { key: string; parts: SquatUIMessage["parts"] };
  const items: Array<{ kind: "user"; key: string; text: string } | ({ kind: "step" } & Step)> = [];
  for (const m of messages) {
    if (m.role === "user") {
      items.push({ kind: "user", key: m.id, text: m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") });
      continue;
    }
    let cur: Step | null = null;
    m.parts.forEach((p, i) => {
      if (p.type === "step-start" || !cur) {
        cur = { key: `${m.id}-${i}`, parts: [] };
        items.push({ kind: "step", ...cur });
      }
      if (p.type !== "step-start" && p.type !== "data-trace") cur.parts.push(p);
    });
  }
  const steps = items.filter((i) => i.kind === "step" && i.parts.length > 0);
  const lastStep = steps.at(-1);
  let n = 0;

  return (
    <ol className="space-y-0">
      {items.map((it) => {
        if (it.kind === "user") {
          return (
            <li key={it.key} className="border-l-2 border-rule py-2 pl-5 text-sm text-muted">
              You: {it.text}
            </li>
          );
        }
        if (!it.parts.length) return null;
        n++;
        const live = busy && it === lastStep;
        return (
          <li key={it.key} className="relative border-l-2 border-rule pb-4 pl-5 last:pb-0">
            <span
              className={`absolute -left-[11px] top-0.5 flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold ${live ? "is-live bg-signal text-white" : "bg-ink text-white"}`}
              aria-hidden
            >
              {n}
            </span>
            <div className="space-y-2">
              {it.parts.map((p, i) => {
                if (p.type === "text") return p.text.trim() ? <p key={i} className="text-[15px]">{p.text}</p> : null;
                if (p.type === "reasoning") return null;
                if (p.type.startsWith("tool-")) {
                  return <ToolPart key={i} part={p as Parameters<typeof ToolPart>[0]["part"]} brand={brand} onApproval={onApproval} evidenceFor={evidenceFor} />;
                }
                return null;
              })}
            </div>
          </li>
        );
      })}
      {busy && !lastStep && (
        <li className="border-l-2 border-rule pl-5">
          <Spinner label="Planning" />
        </li>
      )}
    </ol>
  );
}

function TracePanel({ traces, meta, busy }: { traces: Array<SquatUIMessage["parts"][number] extends infer P ? (P extends { type: "data-trace"; data: infer D } ? D : never) : never>; meta?: SquatUIMessage["metadata"]; busy: boolean }) {
  const llm = traces.filter((t) => t.kind === "llm");
  const tools = traces.filter((t) => t.kind === "tool");
  const guard = traces.filter((t) => t.kind === "guardrail");
  const inTok = llm.reduce((s, t) => s + (t.kind === "llm" ? t.inputTokens : 0), 0);
  const outTok = llm.reduce((s, t) => s + (t.kind === "llm" ? t.outputTokens : 0), 0);
  const byModel = new Map<string, number>();
  for (const t of llm) if (t.kind === "llm") byModel.set(t.model, (byModel.get(t.model) ?? 0) + 1);
  const [open, setOpen] = useState(false);

  return (
    <section aria-labelledby="trace-h" className="rounded-lg border border-rule p-4 text-sm">
      <div className="flex items-baseline justify-between">
        <h2 id="trace-h" className="font-semibold">
          Trace
        </h2>
        {meta?.runId && <span className="text-[13px] text-muted">run {meta.runId}</span>}
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-y-1">
        <dt className="text-muted">Model calls</dt>
        <dd className="text-right tabular-nums">{llm.length}</dd>
        <dt className="text-muted">Tool runs</dt>
        <dd className="text-right tabular-nums">{tools.length}</dd>
        <dt className="text-muted">Tokens in / out</dt>
        <dd className="text-right tabular-nums">
          {inTok.toLocaleString()} / {outTok.toLocaleString()}
        </dd>
        {meta?.startedAt && meta?.finishedAt && (
          <>
            <dt className="text-muted">Last turn</dt>
            <dd className="text-right tabular-nums">{((meta.finishedAt - meta.startedAt) / 1000).toFixed(1)}s</dd>
          </>
        )}
      </dl>
      {byModel.size > 0 && (
        <ul className="mt-2 space-y-0.5 border-t border-rule pt-2 text-[13px]">
          {[...byModel.entries()].map(([m, c]) => (
            <li key={m} className="flex justify-between gap-2">
              <span className="truncate text-muted">{m.split(":")[1] ?? m}</span>
              <span className="tabular-nums">{c}×</span>
            </li>
          ))}
        </ul>
      )}
      {guard.length > 0 && (
        <p className="mt-2 text-[13px] text-high">
          {guard.length} guardrail event{guard.length > 1 ? "s" : ""}: {guard.map((g) => (g.kind === "guardrail" ? g.detail : "")).join("; ")}
        </p>
      )}
      <button className="mt-3 text-signal" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? "Hide timeline" : "Show timeline"}
      </button>
      {open && (
        <ol className="mt-2 max-h-[420px] space-y-1 overflow-auto text-[13px]">
          {traces.map((t, i) => (
            <li key={i} className="flex justify-between gap-2 border-b border-rule/50 pb-1">
              <span className={t.kind === "tool" && !t.ok ? "text-crit" : ""}>
                {t.label}
                {t.kind === "llm" && <span className="text-muted"> {t.inputTokens}+{t.outputTokens} tok</span>}
              </span>
              <span className="shrink-0 tabular-nums text-muted">{"ms" in t ? `${Math.round(t.ms)}ms` : ""}</span>
            </li>
          ))}
          {busy && <li className="text-muted">…</li>}
        </ol>
      )}
    </section>
  );
}
