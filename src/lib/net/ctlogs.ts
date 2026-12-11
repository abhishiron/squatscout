import { fetchWithTimeout, NetDeps, TTLCache } from "./http";
import { normalizeDomain, splitDomain } from "../domain/normalize";

/**
 * Certificate Transparency search via crt.sh. Catches combosquats that no
 * permutation list would guess (e.g. "razorpay-kyc-update.online"), because
 * phishers need TLS certificates and every public cert is logged.
 *
 * crt.sh is free but slow and flaky, so this tool is expected to fail
 * sometimes; it returns { ok:false } and the agent carries on without it.
 */

export interface CtResult {
  ok: boolean;
  keyword: string;
  domains: Array<{ domain: string; firstSeen: string }>;
  error?: string;
}

const cache = new TTLCache<CtResult>(60 * 60 * 1000);

export async function searchCertificates(
  deps: NetDeps,
  brandDomain: string,
  opts: { limit?: number; officialDomains?: string[] } = {},
  signal?: AbortSignal,
): Promise<CtResult> {
  const { label } = splitDomain(brandDomain);
  const keyword = label;
  const hit = cache.get(keyword);
  if (hit) return hit;
  const official = new Set([brandDomain, ...(opts.officialDomains ?? [])]);
  try {
    const res = await fetchWithTimeout(deps, `https://crt.sh/?q=${encodeURIComponent(`%${keyword}%`)}&output=json&exclude=expired`, {
      timeoutMs: 15000,
      signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`crt.sh HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{ name_value: string; not_before: string }>;
    const seen = new Map<string, string>();
    for (const r of rows) {
      for (const raw of r.name_value.split("\n")) {
        const d = normalizeDomain(raw.replace(/^\*\./, ""));
        if (!d) continue;
        let reg: string;
        try {
          reg = splitDomain(d).domain;
        } catch {
          continue;
        }
        if (official.has(reg) || !reg.includes(keyword)) continue;
        const prev = seen.get(reg);
        if (!prev || r.not_before > prev) seen.set(reg, r.not_before);
      }
    }
    const domains = [...seen.entries()]
      .map(([domain, firstSeen]) => ({ domain, firstSeen: firstSeen.slice(0, 10) }))
      .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen))
      .slice(0, opts.limit ?? 25);
    const out = { ok: true, keyword, domains };
    cache.set(keyword, out);
    return out;
  } catch (err) {
    return { ok: false, keyword, domains: [], error: (err as Error).message };
  }
}
