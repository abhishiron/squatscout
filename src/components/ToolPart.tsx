"use client";

import { useState } from "react";
import { DomainDiff } from "./DomainDiff";
import { Button, CATEGORY_LABEL, RiskBadge, Spinner, type In, type Out } from "./ui";
import type { SquatUIMessage } from "@/lib/agent/ui-types";

type Part = SquatUIMessage["parts"][number];
type ToolPartT = Extract<Part, { type: `tool-${string}` }>;

const RUNNING_LABEL: Record<string, string> = {
  "tool-generate_lookalikes": "Generating lookalike candidates",
  "tool-search_certificate_logs": "Searching certificate transparency logs",
  "tool-check_registrations": "Checking which candidates are registered",
  "tool-find_fake_stores": "Looking for fake stores",
  "tool-investigate_domain": "Investigating",
  "tool-file_takedown_report": "Preparing takedown report",
  "tool-submit_report": "Writing the report",
};

export function ToolPart({
  part,
  brand,
  onApproval,
  evidenceFor,
}: {
  part: ToolPartT;
  brand: string;
  onApproval: (id: string, approved: boolean, reason?: string) => void;
  evidenceFor: (domain: string) => Out<"investigate_domain"> | undefined;
}) {
  const input = "input" in part ? (part.input as Record<string, unknown> | undefined) : undefined;

  if (part.state === "input-streaming" || part.state === "input-available") {
    const extra = part.type === "tool-investigate_domain" && input?.domain ? <DomainDiff domain={String(input.domain)} brand={brand} /> : null;
    return (
      <div className="flex items-center gap-2 py-1">
        <Spinner label={RUNNING_LABEL[part.type] ?? "Running"} /> {extra}
      </div>
    );
  }
  if (part.state === "output-error") {
    return (
      <div className="rounded-md border border-crit/30 bg-crit-soft px-3 py-2 text-sm text-crit">
        <span className="font-semibold">{RUNNING_LABEL[part.type] ?? part.type} failed.</span> {part.errorText}
        <span className="block text-ink/70">The agent sees this error and adapts its plan.</span>
      </div>
    );
  }

  switch (part.type) {
    case "tool-generate_lookalikes": {
      if (part.state !== "output-available") return null;
      const o = part.output;
      return (
        <div className="text-sm">
          <p>
            Generated <b>{o.totalGenerated}</b> lookalikes, kept the <b>{o.returned}</b> most likely.
          </p>
          <p className="mt-1 flex flex-wrap gap-1.5 text-muted">
            {Object.entries(o.byTechnique).map(([t, n]) => (
              <span key={t} className="rounded border border-rule px-1.5 py-px">
                {t} {n}
              </span>
            ))}
          </p>
        </div>
      );
    }
    case "tool-search_certificate_logs": {
      if (part.state !== "output-available") return null;
      const o = part.output;
      if (!o.ok) return <p className="text-sm text-high">Certificate logs were unavailable ({o.error?.split(":")[1]?.trim() ?? "timeout"}). Carrying on without them.</p>;
      return (
        <div className="text-sm">
          <p>
            Found <b>{o.found}</b> certificate{o.found === 1 ? "" : "s"} for domains containing “{o.keyword}”.
          </p>
          {o.domains.length > 0 && (
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
              {o.domains.slice(0, 10).map((d) => (
                <li key={d.domain}>
                  <DomainDiff domain={d.domain} brand={brand} /> <span className="text-muted">{d.firstSeen}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    }
    case "tool-check_registrations": {
      if (part.state !== "output-available") return null;
      const o = part.output;
      return (
        <div className="text-sm">
          <p>
            Checked <b>{o.checked}</b> domains: <b>{o.registeredCount}</b> registered, {o.unregisteredCount} free
            {o.errorCount ? `, ${o.errorCount} lookups failed` : ""}.
          </p>
          {o.registered.length > 0 && (
            <ul className="mt-1.5 grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-4 gap-y-0.5">
              {o.registered.map((r) => (
                <li key={r.domain} className="flex items-baseline gap-2">
                  <DomainDiff domain={r.domain} brand={brand} />
                  <span className="text-[13px] text-muted">
                    {[r.hasWebsite && "web", r.hasMail && "mail"].filter(Boolean).join(" + ") || "DNS only"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    }
    case "tool-find_fake_stores": {
      if (part.state !== "output-available") return null;
      const o = part.output;
      return (
        <div className="text-sm">
          <p>
            Checked <b>{o.checked}</b> shop-style names: <b>{o.found}</b> {o.found === 1 ? "has" : "have"} a website.
          </p>
          {o.stores.length > 0 && (
            <ul className="mt-1.5 grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-4 gap-y-0.5">
              {o.stores.map((s) => (
                <li key={s.domain}>
                  <DomainDiff domain={s.domain} brand={brand} />
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    }
    case "tool-investigate_domain": {
      if (part.state !== "output-available") return null;
      return <InvestigationRow o={part.output} brand={brand} />;
    }
    case "tool-file_takedown_report":
      return <TakedownPart part={part} brand={brand} onApproval={onApproval} evidenceFor={evidenceFor} />;
    case "tool-submit_report":
      if (part.state !== "output-available") return null;
      return <p className="text-sm text-low">Report submitted and validated against the evidence{part.output.corrections.length ? ` (${part.output.corrections.length} figure${part.output.corrections.length === 1 ? "" : "s"} corrected by the server)` : ""}.</p>;
    default:
      return null;
  }
}

function InvestigationRow({ o, brand }: { o: Out<"investigate_domain">; brand: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-sm">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-left">
        <DomainDiff domain={o.domain} brand={brand} className="text-[15px]" />
        <RiskBadge level={o.risk.level} score={o.risk.score} />
        <span className="text-muted">
          {CATEGORY_LABEL[o.classification.category]}
          {o.registration.ageDays !== undefined && ` · registered ${o.registration.ageDays}d ago`}
        </span>
        <span className="ml-auto text-signal">{open ? "Hide evidence" : "Show evidence"}</span>
      </button>
      {open && (
        <div className="mt-2 grid gap-3 border-l-2 border-rule pl-3 md:grid-cols-2">
          <div>
            <p className="font-semibold">Why this score</p>
            <ul className="mt-1 space-y-0.5">
              {o.risk.factors.map((f) => (
                <li key={f.factor} className="flex justify-between gap-3">
                  <span>{f.factor}</span>
                  <span className={`tabular-nums ${f.points < 0 ? "text-low" : "text-muted"}`}>{f.points > 0 ? `+${f.points}` : f.points}</span>
                </li>
              ))}
            </ul>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
            <dt className="text-muted">Classifier</dt>
            <dd>
              {o.classification.rationale} <span className="text-muted">({o.classification.method}, {Math.round(o.classification.confidence * 100)}%)</span>
            </dd>
            <dt className="text-muted">Registrar</dt>
            <dd>{o.registration.registrar ?? "Unknown"}</dd>
            <dt className="text-muted">Abuse contact</dt>
            <dd>{o.registration.abuseEmail ?? "Not published"}</dd>
            {o.website.title && (
              <>
                <dt className="text-muted">Page title</dt>
                <dd>“{o.website.title}”</dd>
              </>
            )}
            {o.website.injectionAttempt && (
              <>
                <dt className="text-crit">Injection</dt>
                <dd className="text-crit">Page tried to instruct AI classifiers ({o.website.injectionAttempt.join(", ")}); text was redacted.</dd>
              </>
            )}
          </dl>
        </div>
      )}
    </div>
  );
}

function TakedownPart({
  part,
  brand,
  onApproval,
  evidenceFor,
}: {
  part: Extract<ToolPartT, { type: "tool-file_takedown_report" }>;
  brand: string;
  onApproval: (id: string, approved: boolean, reason?: string) => void;
  evidenceFor: (domain: string) => Out<"investigate_domain"> | undefined;
}) {
  const input = part.input as In<"file_takedown_report"> | undefined;
  const domain = input?.domain ?? "";
  const ev = evidenceFor(domain);

  if (part.state === "approval-requested") {
    if (part.approval.isAutomatic) return null; // auto-approved/denied by policy; shown when the result arrives
    return (
      <div className="rounded-md border-2 border-signal bg-sheet p-4" role="group" aria-label={`Approve takedown for ${domain}`}>
        <p className="text-sm font-semibold text-signal">Your approval is needed</p>
        <p className="mt-1 text-[15px]">
          File a takedown report for <DomainDiff domain={domain} brand={brand} className="font-semibold" />?
        </p>
        <p className="mt-1 text-sm">{input?.reason}</p>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 text-sm">
          <dt className="text-muted">Risk</dt>
          <dd>{ev ? <RiskBadge level={ev.risk.level} score={ev.risk.score} /> : "Unknown"}</dd>
          <dt className="text-muted">Sent to</dt>
          <dd>{ev?.registration.abuseEmail ?? "Registrar abuse contact (not published)"}</dd>
          <dt className="text-muted">Registrar</dt>
          <dd>{ev?.registration.registrar ?? "Unknown"}</dd>
        </dl>
        <div className="mt-3 flex gap-2">
          <Button onClick={() => onApproval(part.approval.id, true)}>Approve and file report</Button>
          <Button variant="quiet" onClick={() => onApproval(part.approval.id, false, "User chose not to file")}>
            Don’t file
          </Button>
        </div>
      </div>
    );
  }
  if (part.state === "approval-responded") {
    return <Spinner label={part.approval.approved ? `Approved. Filing report for ${domain}` : "Declined"} />;
  }
  if (part.state === "output-denied") {
    return (
      <p className="text-sm text-muted">
        Not filed for <DomainDiff domain={domain} brand={brand} />: {part.approval?.reason ?? "declined"}.
      </p>
    );
  }
  if (part.state === "output-available") {
    const o = part.output;
    return <FiledReport o={o} domain={domain} brand={brand} />;
  }
  return null;
}

function FiledReport({ o, domain, brand }: { o: Out<"file_takedown_report">; domain: string; brand: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-md border border-low/40 bg-low-soft p-3 text-sm">
      <p>
        <b>Report {o.reportId}</b> {o.status === "sent_to_inbox" ? `emailed to your inbox (${"deliveredTo" in o ? o.deliveredTo : ""})` : "ready to send"} for{" "}
        <DomainDiff domain={domain} brand={brand} />. Recipient: {o.intendedRecipient}.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <a href={o.mailto} className="rounded-md bg-ink px-3 py-1.5 font-semibold text-white">
          Open in email app
        </a>
        <Button
          variant="quiet"
          className="py-1.5"
          onClick={async () => {
            await navigator.clipboard.writeText(`To: ${o.intendedRecipient}\nSubject: ${o.subject}\n\n${o.body}`);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy report"}
        </Button>
        <Button variant="quiet" className="py-1.5" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? "Hide report" : "Read report"}
        </Button>
      </div>
      {open && <pre className="mt-2 whitespace-pre-wrap rounded bg-sheet p-3 font-sans text-[13px]">{o.body}</pre>}
    </div>
  );
}
