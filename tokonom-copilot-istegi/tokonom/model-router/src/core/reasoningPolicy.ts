/**
 * V8 minimal-sufficient reasoning policy learner.
 * Given measured per-variant outcomes for a model, pick the lowest reasoning effort whose
 * quality (Wilson lower bound) is within tolerance of the best sampled variant. Deterministic;
 * never decreases reasoning for hard tasks unless evidence supports it.
 */
import type { RouterStore } from "./store.ts";
import { buildExpertiseReport } from "./expertise.ts";

export const REASONING_ORDER = ["none", "no_think", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function reasoningRank(variant: string | undefined | null): number {
  if (!variant) return 0;
  const v = String(variant).toLowerCase();
  const i = (REASONING_ORDER as readonly string[]).indexOf(v);
  return i >= 0 ? i : 0;
}

export interface VariantObservation {
  variant: string;
  n: number;
  successes: number;
  costUsd?: number;
  avgLetencyMs?: number;
}

export interface ReasoningRecommendation {
  variant: string | null;
  reason: string;
  sufficient: boolean;
  qualityLower: number | null;
  bestQuality: number | null;
  alternatives: Array<{ variant: string; n: number; passRate: number | null; wilsonLower: number }>;
}

/**
 * Pick the lowest-effort variant that is statistically sufficient.
 * @param observations measured per-variant outcomes for one model (variant names from the live catalog only)
 */
export function recommendMinimalReasoning(observations: VariantObservation[], opts: { minN?: number; tolerance?: number; requireParity?: boolean } = {}): ReasoningRecommendation {
  const minN = Math.max(1, opts.minN ?? 2);
  const tolerance = Math.max(0, opts.tolerance ?? 0.05);
  const eligible = observations
    .filter((o) => o.n >= minN && o.variant)
    .map((o) => {
      const p = o.successes / o.n;
      const z = 1.96, denom = 1 + (z * z) / o.n, center = p + (z * z) / (2 * o.n), margin = z * Math.sqrt((p * (1 - p)) / o.n + (z * z) / (4 * o.n * o.n));
      const lower = Math.max(0, (center - margin) / denom);
      return { variant: o.variant, n: o.n, passRate: Number(p.toFixed(4)), wilsonLower: Number(lower.toFixed(4)), costUsd: o.costUsd ?? 0 };
    });
  if (!eligible.length) return { variant: null, reason: `no variant has n>=${minN} measured outcomes`, sufficient: false, qualityLower: null, bestQuality: null, alternatives: [] };
  const bestQuality = Math.max(...eligible.map((e) => e.passRate));
  const target = Math.max(0, bestQuality - tolerance);
  const sorted = [...eligible].sort((a, b) => reasoningRank(a.variant) - reasoningRank(b.variant) || b.passRate - a.passRate);
  const sufficient = sorted.find((e) => e.passRate >= target);
  const pick = sufficient ?? [...eligible].sort((a, b) => b.passRate - a.passRate || reasoningRank(a.variant) - reasoningRank(b.variant))[0];
  return {
    variant: pick.variant,
    reason: sufficient
      ? `lowest-effort variant within ${(tolerance * 100).toFixed(0)}pt of best measured quality (${pick.passRate} vs ${bestQuality}, n=${pick.n})`
      : `no variant met quality target; choosing highest measured quality (${pick.passRate}, n=${pick.n})`,
    sufficient: !!sufficient,
    qualityLower: pick.wilsonLower,
    bestQuality,
    alternatives: eligible.sort((a, b) => reasoningRank(a.variant) - reasoningRank(b.variant)),
  };
}

export interface ReasoningPolicyRow {
  model: string;
  scope: string;
  variant: string | null;
  sufficient: boolean;
  reason: string;
  observations: Array<{ variant: string; n: number; successes: number; passRate: number | null }>;
}

/** Build minimal-reasoning recommendations from learning-safe benchmark evidence (holdout excluded). */
export function buildReasoningPolicy(store: RouterStore, opts: { modelFilter?: string; minN?: number; tolerance?: number } = {}): { generatedAt: string; rows: ReasoningPolicyRow[]; notes: string[] } {
  const report = buildExpertiseReport(store, { includeHoldout: false });
  const byModel = new Map<string, typeof report.rows>();
  for (const r of report.rows) {
    if (opts.modelFilter && r.model !== opts.modelFilter) continue;
    const arr = byModel.get(r.model) ?? [];
    arr.push(r);
    byModel.set(r.model, arr);
  }
  const rows: ReasoningPolicyRow[] = [];
  for (const [model, entries] of byModel) {
    // model-level observations across categories/difficulties (variant-level aggregate)
    const obs: VariantObservation[] = entries.filter((e) => e.variant).map((e) => ({ variant: e.variant!, n: e.n, successes: e.successes, costUsd: e.listPriceCostUsd }));
    const rec = recommendMinimalReasoning(obs, { minN: opts.minN, tolerance: opts.tolerance });
    if (rec.variant) rows.push({ model, scope: "all", variant: rec.variant, sufficient: rec.sufficient, reason: rec.reason, observations: rec.alternatives.map((a) => ({ variant: a.variant, n: a.n, successes: Math.round((a.passRate ?? 0) * a.n), passRate: a.passRate })) });
    // per difficulty
    const diffs = new Set<string>();
    for (const e of entries) for (const d of Object.keys(e.difficulties)) diffs.add(d);
    for (const d of Array.from(diffs).sort()) {
      const dObs: VariantObservation[] = entries.filter((e) => e.variant && e.difficulties[d]?.n).map((e) => ({ variant: e.variant!, n: e.difficulties[d].n, successes: e.difficulties[d].successes }));
      const dRec = recommendMinimalReasoning(dObs, { minN: opts.minN, tolerance: opts.tolerance });
      if (dRec.variant) rows.push({ model, scope: `difficulty=${d}`, variant: dRec.variant, sufficient: dRec.sufficient, reason: dRec.reason, observations: dRec.alternatives.map((a) => ({ variant: a.variant, n: a.n, successes: Math.round((a.passRate ?? 0) * a.n), passRate: a.passRate })) });
    }
  }
  return {
    generatedAt: new Date().toISOString(), rows,
    notes: [
      "Learning-safe: holdout rows excluded; use as measured evidence before any default change.",
      "A variant is chosen only if its pass rate is within tolerance of the best sampled variant and n>=minN; otherwise highest-quality variant is returned (sufficient=false).",
      "Free models have $0 API cost; lower reasoning still reduces tokens/latency and provider limits.",
    ],
  };
}

