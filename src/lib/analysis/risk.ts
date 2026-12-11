import type { Technique } from "../domain/permutations";
import type { RegistrationProbe } from "../net/dns";
import type { RdapInfo } from "../net/rdap";
import type { PageFeatures } from "../net/website";
import type { Classification } from "./classify";

/**
 * Deterministic, explainable risk score (0-100).
 *
 * Design decision: the LLM decides *what to investigate* and *what to do*,
 * but it never invents the number. Scores come only from tool-verified
 * evidence, and every point is attributed to a named factor, so an analyst
 * can see exactly why a domain is "critical".
 */

export type RiskLevel = "critical" | "high" | "medium" | "low";

export interface RiskFactor {
  factor: string;
  points: number;
}

export interface RiskAssessment {
  score: number;
  level: RiskLevel;
  factors: RiskFactor[];
}

const TECHNIQUE_POINTS: Partial<Record<Technique | "unrelated", number>> = {
  homoglyph: 18,
  combosquat: 15,
  omission: 14,
  transposition: 14,
  replacement: 12,
  repetition: 12,
  hyphenation: 10,
  "tld-swap": 10,
  insertion: 8,
  "vowel-swap": 6,
  unrelated: 0,
};

const CATEGORY_POINTS: Record<Classification["category"], number> = {
  phishing: 50,
  brand_impersonation: 38,
  unknown: 8,
  parked: 5,
  for_sale: 5,
  unreachable: 0,
  unrelated_business: -15,
  defensive_redirect: 0,
};

export function levelFor(score: number): RiskLevel {
  if (score >= 70) return "critical";
  if (score >= 45) return "high";
  if (score >= 25) return "medium";
  return "low";
}

export function scoreRisk(input: {
  technique: Technique | "unrelated";
  dns: Pick<RegistrationProbe, "registered" | "hasMail" | "hasWebsite">;
  rdap: Pick<RdapInfo, "ageDays" | "found">;
  page: Pick<PageFeatures, "hasPasswordField" | "sensitiveInputs" | "externalFormAction" | "brandMentions" | "injection">;
  classification: Pick<Classification, "category" | "confidence">;
  seenInCertificateLogs?: boolean;
}): RiskAssessment {
  const f: RiskFactor[] = [];
  const add = (factor: string, points: number) => points !== 0 && f.push({ factor, points });

  if (!input.dns.registered) return { score: 0, level: "low", factors: [{ factor: "Not registered", points: 0 }] };

  if (input.classification.category === "defensive_redirect") {
    return { score: 3, level: "low", factors: [{ factor: "Redirects to the official site (likely owned by the brand)", points: 3 }] };
  }

  add(`Lookalike technique: ${input.technique}`, TECHNIQUE_POINTS[input.technique] ?? 6);

  const age = input.rdap.ageDays;
  if (age !== undefined) {
    if (age <= 30) add(`Registered ${age} days ago`, 22);
    else if (age <= 180) add(`Registered ${age} days ago`, 12);
    else if (age > 365 * 5) add(`Registered over 5 years ago`, -5);
  }

  if (input.dns.hasMail) add("Has MX records (can send email as the lookalike)", 10);

  const cat = input.classification.category;
  const conf = input.classification.confidence;
  // Scale category weight by classifier confidence, so a shaky "phishing" call counts for less.
  add(`Website classified as ${cat} (${Math.round(conf * 100)}% confidence)`, Math.round(CATEGORY_POINTS[cat] * (0.5 + conf / 2)));

  if (input.page.hasPasswordField) add("Password field on page", 12);
  if (input.page.sensitiveInputs.length) add(`Sensitive inputs: ${input.page.sensitiveInputs.slice(0, 3).join(", ")}`, 10);
  if (input.page.externalFormAction) add(`Form posts to another host (${input.page.externalFormAction})`, 8);
  if (input.page.brandMentions > 0 && cat !== "unrelated_business") add(`Brand named ${input.page.brandMentions}x on page`, 6);
  if (input.page.injection.detected) add("Page contains instructions aimed at AI classifiers", 15);
  if (input.seenInCertificateLogs) add("Recent TLS certificate issued", 5);

  const score = Math.max(0, Math.min(100, f.reduce((s, x) => s + x.points, 0)));
  return { score, level: levelFor(score), factors: f.sort((a, b) => b.points - a.points) };
}
