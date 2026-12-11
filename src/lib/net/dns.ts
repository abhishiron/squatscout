import { fetchWithTimeout, NetDeps, TTLCache, ToolNetworkError } from "./http";

/**
 * DNS over HTTPS (Cloudflare, falling back to Google). Works from serverless
 * runtimes where raw UDP DNS isn't an option, and needs no API key.
 *
 * Status 0 = NOERROR (name exists), 3 = NXDOMAIN (not registered / no such name).
 */

const RESOLVERS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

export type RecordType = "A" | "AAAA" | "MX" | "NS" | "TXT";

export interface DnsAnswer {
  status: number;
  answers: string[];
}

const cache = new TTLCache<DnsAnswer>(10 * 60 * 1000);

export async function resolve(deps: NetDeps, name: string, type: RecordType, signal?: AbortSignal): Promise<DnsAnswer> {
  const key = `${name}|${type}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let lastErr: unknown;
  for (const base of RESOLVERS) {
    try {
      const res = await fetchWithTimeout(deps, `${base}?name=${encodeURIComponent(name)}&type=${type}`, {
        headers: { accept: "application/dns-json" },
        timeoutMs: 4000,
        signal,
      });
      if (!res.ok) throw new ToolNetworkError(`DoH ${res.status}`, "http");
      const json = (await res.json()) as { Status: number; Answer?: Array<{ type: number; data: string }> };
      const typeNum = { A: 1, NS: 2, MX: 15, TXT: 16, AAAA: 28 }[type];
      const out: DnsAnswer = {
        status: json.Status,
        answers: (json.Answer ?? []).filter((a) => a.type === typeNum).map((a) => a.data.replace(/\.$/, "")),
      };
      cache.set(key, out);
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export interface RegistrationProbe {
  domain: string;
  registered: boolean;
  /** resolves to at least one IPv4 address (i.e. can host a site) */
  hasWebsite: boolean;
  /** has MX records (i.e. can send/receive phishing email) */
  hasMail: boolean;
  ips: string[];
  mx: string[];
  error?: string;
}

export async function probeRegistration(deps: NetDeps, domain: string, signal?: AbortSignal): Promise<RegistrationProbe> {
  try {
    const ns = await resolve(deps, domain, "NS", signal);
    if (ns.status === 3) {
      return { domain, registered: false, hasWebsite: false, hasMail: false, ips: [], mx: [] };
    }
    const [a, mx] = await Promise.all([resolve(deps, domain, "A", signal), resolve(deps, domain, "MX", signal)]);
    const mxHosts = mx.answers.map((m) => m.split(" ").pop() ?? m).filter((h) => h && h !== ".");
    return {
      domain,
      registered: true,
      hasWebsite: a.answers.length > 0,
      hasMail: mxHosts.length > 0,
      ips: a.answers.slice(0, 4),
      mx: mxHosts.slice(0, 3),
    };
  } catch (err) {
    return { domain, registered: false, hasWebsite: false, hasMail: false, ips: [], mx: [], error: (err as Error).message };
  }
}
