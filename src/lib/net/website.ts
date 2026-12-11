import { fetchWithTimeout, NetDeps, TTLCache, ToolNetworkError } from "./http";
import { assertPublicHttpUrl } from "./ssrf";
import { redactInjection } from "../guards/injection";
import { splitDomain } from "../domain/normalize";

/**
 * Fetches a suspect website safely and turns it into *structured features*.
 * Raw HTML never leaves this module; only features + a short, redacted text
 * snippet do (and the snippet only goes to the classifier, never the agent).
 */

const MAX_BYTES = 400_000;
const MAX_REDIRECTS = 4;
const UA = "Mozilla/5.0 (compatible; SquatScout/1.0; brand-protection research; +https://github.com)";

export interface PageFeatures {
  reachable: boolean;
  requestedUrl: string;
  finalUrl?: string;
  finalHost?: string;
  httpStatus?: number;
  redirectChain: string[];
  redirectsToOfficial: boolean;
  title?: string;
  hasPasswordField: boolean;
  hasLoginForm: boolean;
  sensitiveInputs: string[];
  externalFormAction?: string;
  brandMentions: number;
  parkingSignals: string[];
  forSaleSignals: string[];
  textSnippet: string;
  injection: { detected: boolean; signals: string[] };
  error?: string;
}

const PARKING = [
  "parked free", "domain parking", "parkingcrew", "sedoparking", "bodis.com", "this domain is parked",
  "related searches", "above.com", "parklogic", "domain has expired", "cashparking", "hugedomains",
];
const FOR_SALE = [
  "domain is for sale", "buy this domain", "make an offer", "dan.com", "afternic", "sedo.com",
  "this domain may be for sale", "domain for sale", "inquire about this domain", "undeveloped.com",
];
const SENSITIVE_INPUT_RE = /(otp|cvv|cvc|card.?number|ccnum|pin|aadhaar|pan.?number|ssn|upi|net.?banking|account.?number)/i;

const cache = new TTLCache<PageFeatures>(30 * 60 * 1000);

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&[a-z]+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const buf = new Uint8Array(Math.min(total, MAX_BYTES));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.byteLength - off);
    buf.set(c.subarray(0, take), off);
    off += take;
    if (off >= buf.byteLength) break;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

export function extractFeatures(
  html: string,
  ctx: { brandLabel: string; brandName?: string; finalUrl: string },
): Omit<PageFeatures, "reachable" | "requestedUrl" | "redirectChain" | "redirectsToOfficial" | "httpStatus" | "finalHost" | "finalUrl"> {
  const lower = html.toLowerCase();
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim().slice(0, 140);
  const inputs = [...html.matchAll(/<input\b[^>]*>/gi)].map((m) => m[0]);
  const hasPasswordField = inputs.some((i) => /type\s*=\s*["']?password/i.test(i));
  const sensitiveInputs = [
    ...new Set(
      inputs
        .map((i) => i.match(/(?:name|id|placeholder)\s*=\s*["']([^"']+)["']/i)?.[1] ?? "")
        .filter((n) => SENSITIVE_INPUT_RE.test(n))
        .map((n) => n.slice(0, 40)),
    ),
  ].slice(0, 6);
  const forms = [...html.matchAll(/<form\b[^>]*>/gi)].map((m) => m[0]);
  const hasLoginForm =
    hasPasswordField || (forms.length > 0 && /(sign in|log ?in|login|verify your account)/i.test(stripHtml(html).slice(0, 4000)));
  let externalFormAction: string | undefined;
  for (const f of forms) {
    const action = f.match(/action\s*=\s*["']([^"']+)["']/i)?.[1];
    if (action && /^https?:\/\//i.test(action)) {
      try {
        const host = new URL(action).hostname;
        if (host !== new URL(ctx.finalUrl).hostname) externalFormAction = host;
      } catch {
        /* ignore malformed */
      }
    }
  }
  const text = stripHtml(html);
  const needles = [ctx.brandLabel, ctx.brandName].filter((n): n is string => !!n && n.length >= 3).map((n) => n.toLowerCase());
  const brandMentions = needles.reduce((acc, n) => acc + (text.toLowerCase().split(n).length - 1), 0);
  const parkingSignals = PARKING.filter((p) => lower.includes(p));
  const forSaleSignals = FOR_SALE.filter((p) => lower.includes(p));
  const { text: snippet, scan } = redactInjection(`${title ?? ""} | ${text}`.slice(0, 1500));
  return {
    title,
    hasPasswordField,
    hasLoginForm,
    sensitiveInputs,
    externalFormAction,
    brandMentions,
    parkingSignals,
    forSaleSignals,
    textSnippet: snippet,
    injection: scan,
  };
}

export async function inspectWebsite(
  deps: NetDeps,
  domain: string,
  brand: { domain: string; officialDomains: string[]; name?: string },
  signal?: AbortSignal,
): Promise<PageFeatures> {
  const key = `${domain}|${brand.domain}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const brandLabel = splitDomain(brand.domain).label;
  const official = new Set([brand.domain, ...brand.officialDomains].map((d) => d.toLowerCase()));
  const base: PageFeatures = {
    reachable: false,
    requestedUrl: `https://${domain}/`,
    redirectChain: [],
    redirectsToOfficial: false,
    hasPasswordField: false,
    hasLoginForm: false,
    sensitiveInputs: [],
    brandMentions: 0,
    parkingSignals: [],
    forSaleSignals: [],
    textSnippet: "",
    injection: { detected: false, signals: [] },
  };

  let lastError = "";
  for (const scheme of ["https", "http"]) {
    let url = `${scheme}://${domain}/`;
    const chain: string[] = [];
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const safe = await assertPublicHttpUrl(deps, url, signal); // re-validated on every hop
        const res = await fetchWithTimeout(deps, safe.toString(), {
          redirect: "manual",
          timeoutMs: 7000,
          signal,
          headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
        });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          url = new URL(res.headers.get("location")!, safe).toString();
          chain.push(url);
          continue;
        }
        const finalUrl = safe.toString();
        const finalHost = safe.hostname.replace(/^www\./, "");
        const ct = res.headers.get("content-type") ?? "";
        const html = ct.includes("html") || ct === "" ? await readCapped(res) : "";
        const redirectsToOfficial = [...official].some((o) => finalHost === o || finalHost.endsWith(`.${o}`));
        const out: PageFeatures = {
          ...base,
          ...extractFeatures(html, { brandLabel, brandName: brand.name, finalUrl }),
          reachable: true,
          requestedUrl: `${scheme}://${domain}/`,
          finalUrl,
          finalHost,
          httpStatus: res.status,
          redirectChain: chain,
          redirectsToOfficial,
        };
        cache.set(key, out);
        return out;
      }
      throw new ToolNetworkError("Too many redirects", "network");
    } catch (err) {
      lastError = (err as Error).message;
      if (err instanceof ToolNetworkError && err.kind === "blocked") break; // don't retry over http
    }
  }
  const out = { ...base, error: lastError || "unreachable" };
  cache.set(key, out);
  return out;
}
