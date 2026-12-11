import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { DomainSchema } from "@/lib/domain/normalize";
import { defaultDeps } from "@/lib/net/http";
import { getModels } from "@/lib/agent/models";
import { makeClassifier } from "@/lib/agent/agent";
import { MAX_INVESTIGATIONS } from "@/lib/agent/prompt";
import { CheckInput, checkTool, CtInput, ctTool, GenerateInput, generateTool, InvestigateInput, investigateTool, type ToolEnv } from "@/lib/tools/core";
import { rateLimit } from "@/lib/guards/ratelimit";

/**
 * MCP server: exposes SquatScout's *read-only* investigation tools so any MCP
 * client (Claude Desktop, Cursor, MCP Inspector, other agents) can use them.
 * Same implementations as the in-app agent (src/lib/tools/core.ts).
 *
 * file_takedown_report is intentionally NOT exposed: consequential actions stay
 * behind this app's own human-approval flow and server-side policy.
 */

export const maxDuration = 120;

const BrandArg = z.object({
  brand_domain: DomainSchema.describe("The official domain of the brand being protected, e.g. razorpay.com"),
  official_domains: z.array(DomainSchema).max(10).default([]).describe("Other domains the brand owns (never flagged)"),
});

function envFor(args: z.infer<typeof BrandArg>): ToolEnv {
  let classifier = null;
  try {
    classifier = makeClassifier(getModels().fast, undefined);
  } catch {
    classifier = null; // no key configured: tools still work with rule-based classification
  }
  return {
    deps: defaultDeps,
    brand: { domain: args.brand_domain, officialDomains: args.official_domains, keywords: [] },
    classifier,
    budget: { investigationsLeft: MAX_INVESTIGATIONS },
  };
}

const asText = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "generate_lookalikes",
      {
        title: "Generate lookalike domains",
        description: "Generate prioritised typosquat/homoglyph/TLD-swap/combosquat candidates for a brand domain. No network calls.",
        inputSchema: BrandArg.extend(GenerateInput.shape),
      },
      async (args) => asText(await generateTool(envFor(args), args)),
    );
    server.registerTool(
      "search_certificate_logs",
      {
        title: "Search Certificate Transparency logs",
        description: "Find recently issued TLS certificates for domains containing the brand name (crt.sh).",
        inputSchema: BrandArg.extend(CtInput.shape),
      },
      async (args) => asText(await ctTool(envFor(args), args)),
    );
    server.registerTool(
      "check_registrations",
      {
        title: "Check domain registrations",
        description: "DNS check (DoH) for which domains are registered and whether they have web (A) or mail (MX) records. Max 80.",
        inputSchema: BrandArg.extend(CheckInput.shape),
      },
      async (args) => asText(await checkTool(envFor(args), args)),
    );
    server.registerTool(
      "investigate_domain",
      {
        title: "Investigate a suspect domain",
        description: "RDAP registration data, safe website inspection, classification and an explainable 0-100 risk score for one domain.",
        inputSchema: BrandArg.extend(InvestigateInput.shape),
      },
      async (args) => asText(await investigateTool(envFor(args), args)),
    );
  },
  { serverInfo: { name: "squatscout", version: "1.0.0" } },
);

async function guarded(req: Request) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const rl = rateLimit(`mcp:${ip}`, 60, 60_000);
  if (!rl.ok) return Response.json({ error: "rate limited" }, { status: 429 });
  return handler(req);
}

export { guarded as GET, guarded as POST };
