import { splitDomain } from "./normalize";

/**
 * Lookalike (typosquat) candidate generator, dnstwist-style, written from scratch.
 * Pure function: no I/O, fully unit-testable.
 */

export type Technique =
  | "omission"
  | "repetition"
  | "transposition"
  | "replacement"
  | "insertion"
  | "homoglyph"
  | "hyphenation"
  | "vowel-swap"
  | "tld-swap"
  | "combosquat";

export interface Candidate {
  domain: string;
  technique: Technique;
}

// QWERTY neighbours: the typos people actually make.
const KEYBOARD: Record<string, string> = {
  q: "wa", w: "qeas", e: "wrsd", r: "etdf", t: "ryfg", y: "tugh", u: "yihj", i: "uojk", o: "ipkl", p: "ol",
  a: "qwsz", s: "awedxz", d: "serfcx", f: "drtgvc", g: "ftyhbv", h: "gyujnb", j: "huikmn", k: "jiolm", l: "kop",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk",
  "1": "2q", "2": "13w", "3": "24e", "4": "35r", "5": "46t", "6": "57y", "7": "68u", "8": "79i", "9": "80o", "0": "9p",
};

// ASCII-only visual confusables (IDN homoglyphs are out of scope, see README).
const HOMOGLYPHS: Array<[string, string]> = [
  ["m", "rn"], ["rn", "m"], ["w", "vv"], ["vv", "w"], ["d", "cl"], ["cl", "d"],
  ["l", "1"], ["1", "l"], ["i", "1"], ["i", "l"], ["l", "i"], ["o", "0"], ["0", "o"],
  ["e", "3"], ["a", "4"], ["s", "5"], ["g", "q"], ["q", "g"], ["b", "6"], ["u", "v"], ["v", "u"],
];

const VOWELS = "aeiou";

const ALT_TLDS = ["com", "net", "org", "co", "in", "io", "app", "online", "site", "shop", "xyz", "info", "biz", "co.in", "store", "live", "support"];

// Keywords phishers bolt onto brand names (paypal-login.com, secure-hdfc.net ...)
export const SENSITIVE_KEYWORDS = ["login", "secure", "verify", "support", "help", "pay", "account", "app", "official", "update", "kyc", "wallet", "auth", "signin", "care", "refund"];

// Rough prior for "how likely is this technique to be used maliciously" (used for ordering).
const TECHNIQUE_PRIORITY: Record<Technique, number> = {
  combosquat: 10,
  homoglyph: 9,
  "tld-swap": 8,
  omission: 7,
  transposition: 7,
  replacement: 6,
  repetition: 6,
  hyphenation: 5,
  insertion: 4,
  "vowel-swap": 3,
};

function* labelVariants(label: string): Generator<[string, Technique]> {
  const n = label.length;
  for (let i = 0; i < n; i++) {
    yield [label.slice(0, i) + label.slice(i + 1), "omission"];
    yield [label.slice(0, i) + label[i] + label.slice(i), "repetition"];
    if (i < n - 1 && label[i] !== label[i + 1]) {
      yield [label.slice(0, i) + label[i + 1] + label[i] + label.slice(i + 2), "transposition"];
    }
    for (const k of KEYBOARD[label[i]] ?? "") {
      yield [label.slice(0, i) + k + label.slice(i + 1), "replacement"];
      yield [label.slice(0, i) + k + label.slice(i), "insertion"];
    }
    if (VOWELS.includes(label[i])) {
      for (const v of VOWELS) if (v !== label[i]) yield [label.slice(0, i) + v + label.slice(i + 1), "vowel-swap"];
    }
    if (i > 0 && label[i - 1] !== "-" && label[i] !== "-") {
      yield [label.slice(0, i) + "-" + label.slice(i), "hyphenation"];
    }
  }
  for (const [from, to] of HOMOGLYPHS) {
    let idx = label.indexOf(from);
    while (idx !== -1) {
      yield [label.slice(0, idx) + to + label.slice(idx + from.length), "homoglyph"];
      idx = label.indexOf(from, idx + 1);
    }
  }
}

const VALID_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface GenerateOptions {
  maxCandidates?: number;
  keywords?: string[];
}

export interface GenerateResult {
  original: string;
  totalGenerated: number;
  byTechnique: Partial<Record<Technique, number>>;
  candidates: Candidate[];
}

export function generateLookalikes(domain: string, opts: GenerateOptions = {}): GenerateResult {
  const { label, suffix, domain: original } = splitDomain(domain);
  const max = opts.maxCandidates ?? 80;
  const seen = new Map<string, Technique>();

  const add = (d: string, t: Technique) => {
    if (d === original || seen.has(d)) return;
    seen.set(d, t);
  };

  for (const [v, t] of labelVariants(label)) {
    if (v.length >= 2 && VALID_LABEL.test(v)) add(`${v}.${suffix}`, t);
  }
  for (const tld of ALT_TLDS) if (tld !== suffix) add(`${label}.${tld}`, "tld-swap");
  const keywords = [...new Set([...(opts.keywords ?? []), ...SENSITIVE_KEYWORDS])];
  for (const kw of keywords) {
    const k = kw.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!k) continue;
    for (const d of [`${label}-${k}.${suffix}`, `${label}${k}.${suffix}`, `${k}-${label}.${suffix}`]) {
      const l = d.slice(0, d.length - suffix.length - 1);
      if (VALID_LABEL.test(l)) add(d, "combosquat");
    }
  }

  const all: Candidate[] = [...seen.entries()].map(([d, t]) => ({ domain: d, technique: t }));
  const byTechnique: Partial<Record<Technique, number>> = {};
  for (const c of all) byTechnique[c.technique] = (byTechnique[c.technique] ?? 0) + 1;

  // Order: technique prior, then a round-robin so one technique can't crowd out the rest.
  const buckets = new Map<Technique, Candidate[]>();
  for (const c of all) {
    const b = buckets.get(c.technique) ?? [];
    b.push(c);
    buckets.set(c.technique, b);
  }
  const order = [...buckets.keys()].sort((a, b) => TECHNIQUE_PRIORITY[b] - TECHNIQUE_PRIORITY[a]);
  const picked: Candidate[] = [];
  let progressed = true;
  while (picked.length < max && progressed) {
    progressed = false;
    for (const t of order) {
      const next = buckets.get(t)!.shift();
      if (next) {
        picked.push(next);
        progressed = true;
        if (picked.length >= max) break;
      }
    }
  }

  return { original, totalGenerated: all.length, byTechnique, candidates: picked };
}

// Fake shops copy a brand's store under brand + shopping word, often on a shop-style ending.
export const STORE_WORDS = ["shop", "store", "outlet", "sale", "sell", "wear", "apparel", "official", "online", "clothing", "shoes", "usa", "uk", "us", "hq", "merch", "mode", "deals", "clearance", "fashion", "discount", "buy", "india"];
const STORE_TLDS = ["shop", "store", "com"];

/** Brand + shopping word on shop-style endings, e.g. acmewear.shop. Pure function, no I/O. */
export function storeCandidates(domain: string, extraWords: string[] = []): string[] {
  const { label, domain: original } = splitDomain(domain);
  const words = [...extraWords.map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean), ...STORE_WORDS];
  const out = new Set<string>();
  for (const tld of STORE_TLDS) for (const w of words) if (VALID_LABEL.test(label + w)) out.add(`${label}${w}.${tld}`);
  out.delete(original);
  return [...out];
}

/** Classic Levenshtein, used for similarity evidence. */
export function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

/** Best-effort technique detection for domains that came from somewhere else (e.g. CT logs). */
export function inferTechnique(candidate: string, brandDomain: string): Technique | "unrelated" {
  const brand = splitDomain(brandDomain);
  let c;
  try {
    c = splitDomain(candidate);
  } catch {
    return "unrelated";
  }
  if (c.label === brand.label && c.suffix !== brand.suffix) return "tld-swap";
  if (c.label.includes(brand.label)) return "combosquat";
  const d = editDistance(c.label, brand.label);
  if (d <= 2) return "replacement";
  return "unrelated";
}
