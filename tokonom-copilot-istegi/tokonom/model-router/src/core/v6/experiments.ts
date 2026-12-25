/**
 * TV6-R-1225: shared method library, adaptation and experiments M091-M100.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/experiments.mjs.
 */
import { createHash } from "node:crypto";

export function split(project: string | number, seed: string | number): "holdout" | "train" {
  return createHash("sha256").update(JSON.stringify([seed, project])).digest()[0] < 51 ? "holdout" : "train";
}

export function drift(a: number, b: number, limit: number): boolean {
  return a - b > limit;
}

export function ema(prev: number | null | undefined, value: number, alpha: number): number {
  return prev == null ? value : prev + (value - prev) * alpha;
}

export interface QuarantineEvent {
  reason?: string;
  validated?: boolean;
}

export function quarantine(events: readonly QuarantineEvent[], minFailures: number): boolean {
  return events.filter((x) => x.reason === "quality" && x.validated).length >= minFailures;
}

export interface HistoryRow {
  key: string;
  until: number;
  failed?: boolean;
}

export function novel(history: readonly HistoryRow[], key: string, now: number): boolean {
  return !history.some((x) => x.key === key && x.until > now && x.failed === true);
}

export interface TemplateRow {
  valid?: boolean;
  pattern?: string;
  task?: string;
}

export function template(rows: readonly TemplateRow[], min: number): string[] {
  const m = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.valid && r.pattern) {
      if (!m.has(r.pattern)) m.set(r.pattern, new Set());
      m.get(r.pattern)?.add(r.task ?? "");
    }
  }
  return [...m].filter((x) => x[1].size >= min).map((x) => x[0]);
}

export function outlier(xs: readonly number[]): number[] {
  const a = [...xs].sort((x, y) => x - y);
  if (a.length < 4) return [];
  const q = a[Math.ceil(a.length * 0.75) - 1] as number;
  const p = a[Math.ceil(a.length * 0.25) - 1] as number;
  return a.filter((x) => x > q + 1.5 * (q - p));
}

export interface ObservedAlternative {
  passed?: boolean;
  sameTask?: boolean;
  cost?: number | null;
}

export function regret(cost: number, observed: readonly ObservedAlternative[]): number | null {
  const ok = observed.filter((x) => x.passed && x.sameTask && typeof x.cost === "number" && Number.isFinite(x.cost)) as Array<ObservedAlternative & { cost: number }>;
  return ok.length ? cost - Math.min(...ok.map((x) => x.cost)) : null;
}

export function canary(criticalLoss: number, errorRate: number, baseError: number, p95Ratio: number): "rollback" | "observe" {
  return criticalLoss > 0 || errorRate > baseError + 0.02 || p95Ratio > 1.2 ? "rollback" : "observe";
}

export interface PriorityCandidate {
  id: string;
  safe: boolean;
  net: number;
  hours: number;
}

export function priority(candidates: readonly PriorityCandidate[]): string[] {
  return candidates
    .filter((x) => x.safe && x.net > 0 && x.hours > 0)
    .sort((a, b) => b.net / b.hours - a.net / a.hours)
    .map((x) => x.id);
}
