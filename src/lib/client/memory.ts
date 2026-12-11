"use client";

import { useSyncExternalStore } from "react";

/**
 * Memory across sessions: each brand's last findings are kept in this browser
 * and sent with the next scan, so the agent can say what's new, re-check known
 * threats, and skip re-filing reports. No account or database needed for the demo.
 */

export interface PriorFinding {
  domain: string;
  riskLevel: "critical" | "high" | "medium" | "low";
  riskScore: number;
  category: string;
  checkedAt: string;
  actionTaken?: string;
}

export interface CaseRecord {
  brand: { domain: string; name?: string; officialDomains: string[]; keywords: string[] };
  updatedAt: string;
  overallRisk: string;
  summary: string;
  findings: PriorFinding[];
}

const KEY = "squatscout.cases.v1";

export function loadCases(): Record<string, CaseRecord> {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function saveCase(rec: CaseRecord) {
  try {
    const all = loadCases();
    all[rec.brand.domain] = rec;
    localStorage.setItem(KEY, JSON.stringify(all));
    notify();
  } catch {
    /* storage unavailable (private mode): memory is best-effort */
  }
}

export function deleteCase(domain: string) {
  try {
    const all = loadCases();
    delete all[domain];
    localStorage.setItem(KEY, JSON.stringify(all));
    notify();
  } catch {
    /* ignore */
  }
}

// React binding: re-renders when cases change (also across tabs via the storage event).
let cachedRaw: string | null = null;
let cached: Record<string, CaseRecord> = {};
const EMPTY: Record<string, CaseRecord> = {};

function snapshot(): Record<string, CaseRecord> {
  let raw = "{}";
  try {
    raw = localStorage.getItem(KEY) || "{}";
  } catch {
    /* ignore */
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    try {
      cached = JSON.parse(raw);
    } catch {
      cached = {};
    }
  }
  return cached;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  window.addEventListener("storage", cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}

export function useCases(): Record<string, CaseRecord> {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}
