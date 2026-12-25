/**
 * V21 WP909/WP910/WP912/WP913: optimization interaction engine, marginal savings, budget ladder.
 * Savings are only combined conservatively: non-complementary/overlapping/negative interactions
 * are never added together; projections stay labeled MODELED_PROXY, never actual billing.
 */
import { classifyOptimizationPair, type OptimizationCategory } from "../v20/economics.ts";

export interface OptimizationEffect {
  id: string; category: OptimizationCategory; savingPctOfBaseline: number; modifiesCachedPrefix?: boolean | null;
  evidenceStatus: "MEASURED_LOCAL_OR_FREE" | "MODELED_PROXY" | "NOT_MEASURED"; note?: string;
}
export interface CombinedOptimizationResult {
  schema: "v21.optimizationInteractions.v1"; baselinePct: 100; naiveAdditiveSumPct: number; combinedReductionPct: number | null; doubleCountAvoidedPct: number;
  groups: Array<{ ids: string[]; effectiveSavingPct: number; reason: string }>; pairs: Array<{ a: string; b: string; compatibility: string; reason: string }>;
  status: "MEASURED_PARTIAL" | "MODELED_PROXY" | "NOT_MEASURED"; assumptions: string[]; note: string;
}

export function combineOptimizationEffects(effects: OptimizationEffect[]): CombinedOptimizationResult {
  if (!effects.length) return { schema: "v21.optimizationInteractions.v1", baselinePct: 100, naiveAdditiveSumPct: 0, combinedReductionPct: null, doubleCountAvoidedPct: 0, groups: [], pairs: [], status: "NOT_MEASURED", assumptions: [], note: "no measured effects" };
  const pairs: Array<{ a: string; b: string; compatibility: string; reason: string }> = [];
  const parent = new Map<string, string>(); effects.forEach((e) => parent.set(e.id, e.id));
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; while (parent.get(x) !== x) { const nx = parent.get(x)!; parent.set(x, r); x = nx; } return r; };
  const union = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (let i = 0; i < effects.length; i++) for (let j = i + 1; j < effects.length; j++) {
    const a = effects[i]!, b = effects[j]!; const p = classifyOptimizationPair({ id: a.id, category: a.category, modifiesCachedPrefix: a.modifiesCachedPrefix }, { id: b.id, category: b.category, modifiesCachedPrefix: b.modifiesCachedPrefix });
    pairs.push({ a: a.id, b: b.id, compatibility: p.compatibility, reason: p.reason });
    if (p.compatibility !== "COMPLEMENTARY") union(a.id, b.id);
  }
  const byRoot = new Map<string, OptimizationEffect[]>(); for (const e of effects) { const r = find(e.id); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r)!.push(e); }
  const groups = Array.from(byRoot.values()).map((g) => {
    const effective = Math.max(...g.map((e) => Math.max(0, Math.min(100, e.savingPctOfBaseline))));
    const hasNonComplementary = g.length > 1;
    return { ids: g.map((e) => e.id), effectiveSavingPct: Number(effective.toFixed(4)), reason: hasNonComplementary ? "non-complementary/overlapping/unknown pair grouped conservatively (max not sum)" : "independent group" };
  });
  const remaining = groups.reduce((acc, g) => acc * (1 - g.effectiveSavingPct / 100), 1);
  const combined = Number(((1 - remaining) * 100).toFixed(4));
  const naive = Number(effects.reduce((a, e) => a + Math.max(0, Math.min(100, e.savingPctOfBaseline)), 0).toFixed(4));
  const allMeasured = effects.every((e) => e.evidenceStatus === "MEASURED_LOCAL_OR_FREE");
  const anyMeasured = effects.some((e) => e.evidenceStatus !== "NOT_MEASURED");
  return {
    schema: "v21.optimizationInteractions.v1", baselinePct: 100, naiveAdditiveSumPct: naive, combinedReductionPct: combined, doubleCountAvoidedPct: Number(Math.max(0, naive - combined).toFixed(4)),
    groups, pairs, status: !anyMeasured ? "NOT_MEASURED" : allMeasured ? "MEASURED_PARTIAL" : "MODELED_PROXY",
    assumptions: ["Effects operate on the same baseline and are applied multiplicatively only across independent groups.", "Pairs that are overlapping, mutually exclusive, negative or unknown are grouped by max single effect; savings are never summed directly.", "Pilot/lab percentages are not whole-workload actual billing reductions."],
    note: "Conservative interaction combiner; double counting avoided but some complementary savings may be under-counted until measured by ablation.",
  };
}

export interface MarginalAblationInput { baselineMetric: number | null | undefined; withMechanismMetric: number | null | undefined; unit: "usd" | "tokens" | "ms"; lowerIsBetter?: boolean }
export function marginalSaving(input: MarginalAblationInput): { marginalSaving: number | null; marginalPct: number | null; verdict: "POSITIVE" | "ZERO" | "NEGATIVE" | "NOT_MEASURED"; status: "MODELED_PROXY" | "UNKNOWN"; note: string } {
  const fn = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!fn(input.baselineMetric) || !fn(input.withMechanismMetric)) return { marginalSaving: null, marginalPct: null, verdict: "NOT_MEASURED", status: "UNKNOWN", note: "metric missing; cannot infer marginal saving" };
  const delta = input.baselineMetric - input.withMechanismMetric; const pct = input.baselineMetric > 0 ? Number(((delta / input.baselineMetric) * 100).toFixed(4)) : null;
  return { marginalSaving: Number(delta.toFixed(10)), marginalPct: pct, verdict: delta > 0 ? "POSITIVE" : delta < 0 ? "NEGATIVE" : "ZERO", status: "MODELED_PROXY", note: "marginal ablation delta from provided metrics; labels actual vs proxy must be checked by caller" };
}

export interface BudgetTierResult { tierUsd: number; actualMonthlyBilledUsd: number | null; actualMeetsTier: boolean | null; actualStatus: "MEASURED_30D" | "NOT_MEASURED" | "PARTIAL_NOT_MONTHLY_INVOICE"; modeledMonthlyProjectionUsd: number | null; modeledMeetsTier: boolean | null; projectionLabel: "MODELED_PROXY" | "NONE"; policy: string }
export interface BudgetLadderInput { tiersUsd?: number[]; baselineReportedMonthlyUsd: number; modeledReductionPct?: number | null; actualMonthlyBilledUsd?: number | null; actualDaysObserved?: number }
export const BUDGET_LADDER_TIERS_USD = [100, 50, 25, 10, 5, 3, 1, 0.5, 0.1];

export function evaluateBudgetLadder(input: BudgetLadderInput): { schema: "v21.costTargets.v1"; baselineReportedMonthlyUsd: number; actualMonthlyBilledUsd: number | null; actualDaysObserved: number | null; tiers: BudgetTierResult[]; achievedTier: number | null; note: string } {
  const tiers = (input.tiersUsd?.length ? input.tiersUsd : BUDGET_LADDER_TIERS_USD).map((tier) => {
    const actual30 = typeof input.actualMonthlyBilledUsd === "number" && Number.isFinite(input.actualMonthlyBilledUsd) && (input.actualDaysObserved ?? 0) >= 30 ? input.actualMonthlyBilledUsd : null;
    const modelProj = typeof input.modeledReductionPct === "number" && Number.isFinite(input.modeledReductionPct) && input.modeledReductionPct >= 0 && input.modeledReductionPct <= 100 ? Number((input.baselineReportedMonthlyUsd * (1 - input.modeledReductionPct / 100)).toFixed(4)) : null;
    const actualStatus: BudgetTierResult["actualStatus"] = actual30 !== null ? "MEASURED_30D" : (typeof input.actualMonthlyBilledUsd === "number" && input.actualDaysObserved !== undefined && input.actualDaysObserved > 0) ? "PARTIAL_NOT_MONTHLY_INVOICE" : "NOT_MEASURED";
    return { tierUsd: tier, actualMonthlyBilledUsd: actual30, actualMeetsTier: actual30 !== null ? actual30 <= tier : null, actualStatus, modeledMonthlyProjectionUsd: modelProj, modeledMeetsTier: modelProj !== null ? modelProj <= tier : null, projectionLabel: modelProj !== null ? "MODELED_PROXY" as const : "NONE" as const, policy: "When tier budget exhausted: block unauthorized paid calls; continue with free/local capacity; unfinished tasks reported not hidden." };
  });
  const measuredTiers = tiers.filter((t) => t.actualMeetsTier === true).map((t) => t.tierUsd);
  return { schema: "v21.costTargets.v1", baselineReportedMonthlyUsd: input.baselineReportedMonthlyUsd, actualMonthlyBilledUsd: typeof input.actualMonthlyBilledUsd === "number" ? input.actualMonthlyBilledUsd : null, actualDaysObserved: input.actualDaysObserved ?? null, tiers, achievedTier: measuredTiers.length ? Math.min(...measuredTiers) : null, note: "Actual tier achievement requires 30-day actual invoice evidence; modeled projections are NOT achieved targets; budget exhaustion never authorizes paid calls." };
}
