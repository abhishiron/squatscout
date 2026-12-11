import { parse } from "tldts";
import { z } from "zod";

/**
 * Domain parsing + validation. Everything that enters the system as a "domain"
 * goes through here first, so tools never see URLs, IPs, paths or junk.
 */

const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

export function normalizeDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, ""); // strip scheme
  s = s.split(/[/?#]/)[0] ?? ""; // strip path/query
  s = s.replace(/:\d+$/, ""); // strip port
  s = s.replace(/^www\./, "");
  s = s.replace(/\.$/, "");
  if (!HOSTNAME_RE.test(s)) return null;
  const p = parse(s);
  if (p.isIp || !p.domain || !p.publicSuffix || !p.isIcann) return null;
  return s;
}

export interface DomainParts {
  /** registrable domain, e.g. razorpay.co.in */
  domain: string;
  /** the label the brand owns, e.g. razorpay */
  label: string;
  /** public suffix, e.g. co.in */
  suffix: string;
}

export function splitDomain(domain: string): DomainParts {
  const p = parse(domain);
  if (!p.domain || !p.publicSuffix || !p.domainWithoutSuffix) {
    throw new Error(`Not a registrable domain: ${domain}`);
  }
  return { domain: p.domain, label: p.domainWithoutSuffix, suffix: p.publicSuffix };
}

/** Zod schema that accepts messy input ("https://www.Foo.com/x") and outputs a clean domain. */
export const DomainSchema = z
  .string()
  .min(3)
  .max(253)
  .transform((v, ctx) => {
    const d = normalizeDomain(v);
    if (!d) {
      ctx.addIssue({ code: "custom", message: `"${v}" is not a valid public domain name` });
      return z.NEVER;
    }
    return d;
  });

/** Plain-string version for tool schemas exposed to the model (JSON-schema friendly). */
export const DomainStringSchema = z
  .string()
  .min(3)
  .max(253)
  .describe("A bare domain name such as example.com (no scheme, no path)");
