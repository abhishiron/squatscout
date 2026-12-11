import type { ModelMessage } from "ai";
import type { InvestigationResult } from "../tools/core";

/**
 * Reads back what the agent has *actually verified* in this conversation, by
 * scanning tool results in the message history. Used by the approval policy
 * and the report validator so the model can't act on, or report, a domain it
 * never investigated.
 */
export function collectInvestigations(messages: ModelMessage[]): Map<string, InvestigationResult> {
  const out = new Map<string, InvestigationResult>();
  for (const m of messages) {
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type !== "tool-result" || part.toolName !== "investigate_domain") continue;
      if (part.output.type !== "json") continue;
      const v = part.output.value as unknown as InvestigationResult;
      if (v && typeof v === "object" && typeof v.domain === "string" && v.risk) out.set(v.domain, v);
    }
  }
  return out;
}

export function collectToolOutputs<T = unknown>(messages: ModelMessage[], toolName: string): T[] {
  const out: T[] = [];
  for (const m of messages) {
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "tool-result" && part.toolName === toolName && part.output.type === "json") {
        out.push(part.output.value as T);
      }
    }
  }
  return out;
}
