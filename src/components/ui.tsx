import type { InferUITools } from "ai";
import type { SquatTools } from "@/lib/agent/agent";

export type Tools = InferUITools<SquatTools>;
export type Out<K extends keyof Tools> = Tools[K]["output"];
export type In<K extends keyof Tools> = Tools[K]["input"];
export type Level = "critical" | "high" | "medium" | "low";

const LEVEL_STYLE: Record<Level, string> = {
  critical: "bg-crit text-white",
  high: "bg-high text-white",
  medium: "bg-med-soft text-med",
  low: "bg-low-soft text-low",
};

export function RiskBadge({ level, score }: { level: Level; score?: number }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-[5px] px-2 py-0.5 text-[13px] font-semibold ${LEVEL_STYLE[level]}`}>
      {level[0].toUpperCase() + level.slice(1)}
      {score !== undefined && <span className="font-normal tabular-nums opacity-90">{score}</span>}
    </span>
  );
}

export const CATEGORY_LABEL: Record<string, string> = {
  phishing: "Phishing",
  brand_impersonation: "Impersonation",
  parked: "Parked page",
  for_sale: "For sale",
  unrelated_business: "Unrelated business",
  defensive_redirect: "Redirects to you",
  unreachable: "No website",
  unknown: "Unclear",
};

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-muted" role="status">
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-rule border-t-signal motion-reduce:animate-none" />
      {label && <span>{label}</span>}
    </span>
  );
}

export function Button({
  variant = "primary",
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "quiet" | "danger" }) {
  const v = {
    primary: "bg-signal text-white hover:bg-[#1b3ab8] disabled:bg-rule disabled:text-muted",
    quiet: "bg-transparent text-ink border border-rule hover:border-ink disabled:text-muted",
    danger: "bg-crit text-white hover:bg-[#a52226]",
  }[variant];
  return <button {...props} className={`rounded-md px-3.5 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed ${v} ${className}`} />;
}
