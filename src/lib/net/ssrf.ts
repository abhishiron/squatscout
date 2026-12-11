import { resolve } from "./dns";
import { NetDeps, ToolNetworkError } from "./http";
import { normalizeDomain } from "../domain/normalize";

/**
 * SSRF guard for the website-inspection tool. The agent decides which domains
 * to visit, and those domains are attacker-controlled by definition (they are
 * suspected phishing sites), so we must never let one point us at internal
 * infrastructure (169.254.169.254, 10.x, localhost, ...).
 */

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isPrivateIPv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // fail closed on anything we can't parse
  return BLOCKED_V4.some(([base, bits]) => {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

/** Throws unless `url` is http(s) on the default port and its host resolves only to public IPv4s. */
export async function assertPublicHttpUrl(deps: NetDeps, url: string, signal?: AbortSignal): Promise<URL> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ToolNetworkError(`Invalid URL: ${url}`, "blocked");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolNetworkError(`Blocked scheme ${u.protocol}`, "blocked");
  if (u.port && u.port !== "80" && u.port !== "443") throw new ToolNetworkError(`Blocked port ${u.port}`, "blocked");
  if (u.username || u.password) throw new ToolNetworkError("Blocked credentials in URL", "blocked");
  const host = normalizeDomain(u.hostname) ? u.hostname.toLowerCase() : null;
  if (!host) throw new ToolNetworkError(`Blocked non-public host ${u.hostname}`, "blocked");
  const a = await resolve(deps, host, "A", signal);
  if (a.answers.length === 0) throw new ToolNetworkError(`${host} has no A record`, "network");
  const bad = a.answers.find(isPrivateIPv4);
  if (bad) throw new ToolNetworkError(`Blocked: ${host} resolves to private address ${bad}`, "blocked");
  return u;
}
