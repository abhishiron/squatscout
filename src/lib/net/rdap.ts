import { fetchWithTimeout, NetDeps, TTLCache, ToolNetworkError } from "./http";

/**
 * RDAP (the JSON successor to WHOIS). rdap.org bootstraps to the right registry.
 * Gives us: registration date (young domains are a strong phishing signal),
 * registrar, and the registrar's abuse contact (who to send the takedown to).
 */

export interface RdapInfo {
  domain: string;
  found: boolean;
  registeredAt?: string;
  expiresAt?: string;
  ageDays?: number;
  registrar?: string;
  abuseEmail?: string;
  status: string[];
  nameservers: string[];
  error?: string;
}

const cache = new TTLCache<RdapInfo>(6 * 60 * 60 * 1000);

type VCard = [string, Record<string, unknown>, string, string | string[]][];
interface RdapEntity {
  roles?: string[];
  vcardArray?: ["vcard", VCard];
  entities?: RdapEntity[];
}

function vcardField(entity: RdapEntity, field: string): string | undefined {
  const row = entity.vcardArray?.[1]?.find((r) => r[0] === field);
  const v = row?.[3];
  return Array.isArray(v) ? v.join(" ") : v || undefined;
}

function findEntity(entities: RdapEntity[] | undefined, role: string): RdapEntity | undefined {
  for (const e of entities ?? []) {
    if (e.roles?.includes(role)) return e;
    const nested = findEntity(e.entities, role);
    if (nested) return nested;
  }
  return undefined;
}

export function parseRdap(domain: string, json: Record<string, unknown>, now = Date.now()): RdapInfo {
  const events = (json.events as Array<{ eventAction: string; eventDate: string }> | undefined) ?? [];
  const registeredAt = events.find((e) => e.eventAction === "registration")?.eventDate;
  const expiresAt = events.find((e) => e.eventAction === "expiration")?.eventDate;
  const entities = json.entities as RdapEntity[] | undefined;
  const registrarEntity = findEntity(entities, "registrar");
  const abuseEntity = findEntity(registrarEntity?.entities, "abuse") ?? findEntity(entities, "abuse");
  const ageDays = registeredAt ? Math.floor((now - Date.parse(registeredAt)) / 86_400_000) : undefined;
  return {
    domain,
    found: true,
    registeredAt,
    expiresAt,
    ageDays: Number.isFinite(ageDays) ? ageDays : undefined,
    registrar: registrarEntity ? vcardField(registrarEntity, "fn") : undefined,
    abuseEmail: abuseEntity ? vcardField(abuseEntity, "email")?.replace(/^mailto:/, "") : undefined,
    status: ((json.status as string[]) ?? []).slice(0, 6),
    nameservers: ((json.nameservers as Array<{ ldhName?: string }>) ?? [])
      .map((n) => n.ldhName?.toLowerCase())
      .filter((n): n is string => !!n)
      .slice(0, 4),
  };
}

export async function lookupRdap(deps: NetDeps, domain: string, signal?: AbortSignal): Promise<RdapInfo> {
  const hit = cache.get(domain);
  if (hit) return hit;
  try {
    const res = await fetchWithTimeout(deps, `https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      headers: { accept: "application/rdap+json, application/json", "user-agent": "SquatScout/1.0" }, // rdap.org answers 403 to Node's default user agent
      timeoutMs: 8000,
      redirect: "follow",
      signal,
    });
    if (res.status === 404) {
      const out: RdapInfo = { domain, found: false, status: [], nameservers: [] };
      cache.set(domain, out);
      return out;
    }
    if (!res.ok) throw new ToolNetworkError(`RDAP HTTP ${res.status}`, "http");
    const out = parseRdap(domain, (await res.json()) as Record<string, unknown>);
    cache.set(domain, out);
    return out;
  } catch (err) {
    // Not cached: transient failures should be retryable.
    return { domain, found: false, status: [], nameservers: [], error: (err as Error).message };
  }
}
