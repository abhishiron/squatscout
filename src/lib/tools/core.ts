import { z } from "zod";
import { DomainStringSchema, normalizeDomain, splitDomain } from "../domain/normalize";
import { generateLookalikes, inferTechnique, storeCandidates, Technique } from "../domain/permutations";
import { probeRegistration } from "../net/dns";
import { mapLimit, NetDeps } from "../net/http";
import { lookupRdap } from "../net/rdap";
import { inspectWebsite } from "../net/website";
import { searchCertificates } from "../net/ctlogs";
import { classifyWebsite, LlmClassifier } from "../analysis/classify";
import { scoreRisk } from "../analysis/risk";

/**
 * Framework-agnostic tool layer: the single source of truth for what each tool
 * does. The AI SDK agent (ai-tools.ts) and the MCP server (/api/mcp) are thin
 * adapters over these functions, so behaviour can't drift between them.
 */

export interface BrandContext {
  domain: string;
  name?: string;
  officialDomains: string[];
  keywords: string[];
}

export interface ToolEnv {
  deps: NetDeps;
  brand: BrandContext;
  classifier: LlmClassifier | null;
  /** per-run budget so a confused model can't fan out unbounded network work */
  budget: { investigationsLeft: number };
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

function cleanDomain(raw: string): string {
  const d = normalizeDomain(raw);
  if (!d) throw new ToolInputError(`"${raw}" is not a valid public domain`);
  return d;
}

function isOfficial(env: ToolEnv, domain: string): boolean {
  return [env.brand.domain, ...env.brand.officialDomains].some((o) => domain === o || domain.endsWith(`.${o}`));
}

// ---------- generate_lookalikes ----------
export const GenerateInput = z.object({
  maxCandidates: z.number().int().min(10).max(120).default(60).describe("How many candidates to return (prioritised)."),
  extraKeywords: z.array(z.string().max(20)).max(5).default([]).describe("Extra combosquat keywords relevant to this brand's industry."),
});
export async function generateTool(env: ToolEnv, input: z.input<typeof GenerateInput>) {
  const { maxCandidates, extraKeywords } = GenerateInput.parse(input);
  const r = generateLookalikes(env.brand.domain, { maxCandidates, keywords: [...env.brand.keywords, ...extraKeywords] });
  return {
    brandDomain: r.original,
    totalGenerated: r.totalGenerated,
    returned: r.candidates.length,
    byTechnique: r.byTechnique,
    candidates: r.candidates,
  };
}

// ---------- search_certificate_logs ----------
export const CtInput = z.object({
  limit: z.number().int().min(5).max(40).default(20),
});
export async function ctTool(env: ToolEnv, input: z.input<typeof CtInput>, signal?: AbortSignal) {
  const { limit } = CtInput.parse(input);
  const r = await searchCertificates(env.deps, env.brand.domain, { limit, officialDomains: env.brand.officialDomains }, signal);
  return {
    ok: r.ok,
    keyword: r.keyword,
    found: r.domains.length,
    domains: r.domains.map((d) => ({ ...d, technique: inferTechnique(d.domain, env.brand.domain) })),
    ...(r.error ? { error: `Certificate log search unavailable: ${r.error}. Continue without it.` } : {}),
  };
}

// ---------- check_registrations ----------
export const CheckInput = z.object({
  domains: z.array(DomainStringSchema).min(1).max(80).describe("Candidate domains to check (max 80 per call)."),
});
export async function checkTool(env: ToolEnv, input: z.input<typeof CheckInput>, signal?: AbortSignal) {
  const { domains } = CheckInput.parse(input);
  const clean = [...new Set(domains.map((d) => normalizeDomain(d)).filter((d): d is string => !!d && !isOfficial(env, d)))];
  const probes = await mapLimit(clean, 10, (d) => probeRegistration(env.deps, d, signal));
  const registered = probes.filter((p) => p.registered);
  const errors = probes.filter((p) => p.error);
  return {
    checked: probes.length,
    registeredCount: registered.length,
    unregisteredCount: probes.length - registered.length - errors.length,
    errorCount: errors.length,
    registered: registered.map((p) => ({ domain: p.domain, hasWebsite: p.hasWebsite, hasMail: p.hasMail })),
    ...(errors.length ? { failedLookups: errors.slice(0, 5).map((e) => e.domain) } : {}),
  };
}

// ---------- find_fake_stores ----------
export const StoresInput = z.object({
  extraWords: z.array(z.string().max(20)).max(5).default([]).describe("Extra product words for this brand, e.g. sneakers, towels."),
});
/** Generates and DNS-checks shop-style names in one go, so only domains that exist reach the model. */
export async function storesTool(env: ToolEnv, input: z.input<typeof StoresInput>, signal?: AbortSignal) {
  const { extraWords } = StoresInput.parse(input);
  const names = storeCandidates(env.brand.domain, extraWords).filter((d) => !isOfficial(env, d));
  const probes = await mapLimit(names, 10, (d) => probeRegistration(env.deps, d, signal));
  const live = probes.filter((p) => p.registered && p.hasWebsite);
  return {
    checked: probes.length,
    found: live.length,
    errorCount: probes.filter((p) => p.error).length,
    stores: live.map((p) => ({ domain: p.domain, hasMail: p.hasMail })),
  };
}

// ---------- investigate_domain ----------
export const InvestigateInput = z.object({
  domain: DomainStringSchema,
  technique: z
    .enum(["omission", "repetition", "transposition", "replacement", "insertion", "homoglyph", "hyphenation", "vowel-swap", "tld-swap", "combosquat"])
    .optional()
    .describe("Technique reported by generate_lookalikes, if known."),
  seenInCertificateLogs: z.boolean().optional(),
});

export type InvestigationResult = Awaited<ReturnType<typeof investigateTool>>;

export async function investigateTool(env: ToolEnv, input: z.input<typeof InvestigateInput>, signal?: AbortSignal) {
  const parsed = InvestigateInput.parse(input);
  const domain = cleanDomain(parsed.domain);
  if (isOfficial(env, domain)) throw new ToolInputError(`${domain} is one of the brand's official domains; nothing to investigate.`);
  if (env.budget.investigationsLeft <= 0) {
    throw new ToolInputError("Investigation budget for this run is used up. Summarise with what you have.");
  }
  env.budget.investigationsLeft--;

  const technique: Technique | "unrelated" = parsed.technique ?? inferTechnique(domain, env.brand.domain);
  const [dns, rdap, page] = await Promise.all([
    probeRegistration(env.deps, domain, signal),
    lookupRdap(env.deps, domain, signal),
    inspectWebsite(env.deps, domain, env.brand, signal),
  ]);
  const classification = dns.registered
    ? await classifyWebsite(domain, env.brand, page, env.classifier, signal)
    : { category: "unreachable" as const, confidence: 1, rationale: "Domain is not registered.", impersonationSignals: [], method: "rules" as const };
  const risk = scoreRisk({ technique, dns, rdap, page, classification, seenInCertificateLogs: parsed.seenInCertificateLogs });

  // Compact, structured evidence only. Raw page text never goes back to the orchestrator.
  return {
    domain,
    technique,
    registered: dns.registered,
    dns: { hasWebsite: dns.hasWebsite, hasMail: dns.hasMail, ips: dns.ips },
    registration: {
      found: rdap.found,
      registeredAt: rdap.registeredAt?.slice(0, 10),
      ageDays: rdap.ageDays,
      registrar: rdap.registrar,
      abuseEmail: rdap.abuseEmail,
      ...(rdap.error ? { error: rdap.error } : {}),
    },
    website: {
      reachable: page.reachable,
      finalHost: page.finalHost,
      httpStatus: page.httpStatus,
      title: page.title,
      hasPasswordField: page.hasPasswordField,
      sensitiveInputs: page.sensitiveInputs,
      externalFormAction: page.externalFormAction,
      brandMentions: page.brandMentions,
      injectionAttempt: page.injection.detected ? page.injection.signals : undefined,
      ...(page.error ? { error: page.error.slice(0, 120) } : {}),
    },
    classification: {
      category: classification.category,
      confidence: Number(classification.confidence.toFixed(2)),
      rationale: classification.rationale,
      method: classification.method,
    },
    risk,
    investigationsLeft: env.budget.investigationsLeft,
  };
}

/** Builds the abuse-report email from verified evidence (no model-written facts). */
export function composeTakedownEmail(
  brand: BrandContext,
  ev: Pick<InvestigationResult, "domain" | "risk" | "registration" | "website" | "classification">,
  reason: string,
) {
  const to = ev.registration.abuseEmail ?? "abuse@<registrar not found - check RDAP>";
  const subject = `Abuse report: ${ev.domain} impersonating ${brand.name ?? brand.domain}`;
  const evidence = [
    `Domain: ${ev.domain}`,
    ev.registration.registrar ? `Registrar: ${ev.registration.registrar}` : null,
    ev.registration.registeredAt ? `Registered: ${ev.registration.registeredAt}` : null,
    ev.website.finalHost ? `Website host: ${ev.website.finalHost}${ev.website.title ? ` ("${ev.website.title}")` : ""}` : null,
    `Assessment: ${ev.classification.category} (${Math.round(ev.classification.confidence * 100)}% confidence), risk ${ev.risk.score}/100`,
    ...ev.risk.factors.slice(0, 5).map((f) => `- ${f.factor}`),
  ].filter(Boolean);
  const body = [
    `Hello,`,
    ``,
    `I am writing on behalf of ${brand.name ?? brand.domain} (official site: https://${brand.domain}).`,
    `The domain ${ev.domain} appears to impersonate our brand. ${reason}`,
    ``,
    `Evidence collected automatically on ${new Date().toISOString().slice(0, 10)}:`,
    ...evidence,
    ``,
    `We request that you investigate and suspend this domain under your acceptable-use policy.`,
    `We can provide further evidence on request.`,
    ``,
    `Regards,`,
    `${brand.name ?? brand.domain} brand protection`,
  ].join("\n");
  return { to, subject, body };
}

export function registrableOf(domain: string): string {
  try {
    return splitDomain(domain).domain;
  } catch {
    return domain;
  }
}
