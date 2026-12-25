/**
 * V27 cost policy/ledger composition: strictly separates actual billed, list-price proxy, estimated usage,
 * existing/additional subscription, local resource cost, verified/failed tasks, repair cost, paid fallback and
 * unknown usage. Paid fallback is default-deny; targets are achieved only with actual/equivalent evidence.
 */
import { buildDisplacementReport, type DisplacementBenchmarkInput, type DisplacementReport } from "../v22/nexCost.ts";

export type CostStatus = "NOT_MEASURED" | number;
export interface CostLedgerEntry {
  requestId: string; route: "deterministic" | "exact_reuse" | "procedure" | "free_native" | "nex_web" | "paid_api" | "local_model";
  taskId?: string | null; verifiedSuccess: boolean; failed?: boolean; repaired?: boolean; repairOf?: string | null; fallback?: boolean;
  actualPaidApiCostUsd: CostStatus; listPriceProxyUsd: CostStatus; estimatedTokens?: { prompt: number | null; completion: number | null } | null;
  existingSubscriptionUsd: CostStatus; additionalSubscriptionUsd: CostStatus; localResourceUsd: CostStatus; unknownUsage: boolean;
  wallMs: number; evidenceRef: string;
}
export interface CostSummaryV23 {
  schema: "v23.costSummary.v1"; calls: number; verifiedCompletedTasks: number; failedTasks: number; repairedTasks: number; paidFallbackCalls: number;
  actualPaidApiCostUsd: CostStatus; listPriceProxyUsd: number; estimatedPromptTokens: number | null; estimatedCompletionTokens: number | null;
  existingSubscriptionUsd: CostStatus; additionalSubscriptionUsd: CostStatus; localResourceUsd: CostStatus; unknownUsageCalls: number;
  repairCostUsd: CostStatus; paidFallbackCostUsd: CostStatus; avoidedPaidCalls: number;
  note: string;
}
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
export function summarizeCostLedgerV23(entries: CostLedgerEntry[]): CostSummaryV23 {
  const actualValues = entries.map((e) => e.actualPaidApiCostUsd).filter(isNum); const actualKnown = actualValues.length > 0 && entries.every((e) => isNum(e.actualPaidApiCostUsd));
  const listSum = entries.reduce((a, e) => a + (isNum(e.listPriceProxyUsd) ? e.listPriceProxyUsd : 0), 0);
  const estPrompt = entries.map((e) => e.estimatedTokens?.prompt).filter(isNum); const estComp = entries.map((e) => e.estimatedTokens?.completion).filter(isNum);
  const subKnown = (sel: (e: CostLedgerEntry) => CostStatus) => { const vals = entries.map(sel); return vals.length > 0 && vals.every(isNum) ? Number(vals.reduce((a, b) => a + (b as number), 0).toFixed(8)) : "NOT_MEASURED" as const; };
  const repairEntries = entries.filter((e) => e.repaired === true); const fallbackEntries = entries.filter((e) => e.fallback === true && e.route === "paid_api");
  const repairCost = repairEntries.length === 0 ? 0 : (repairEntries.every((e) => isNum(e.actualPaidApiCostUsd)) ? Number(repairEntries.reduce((a, e) => a + (e.actualPaidApiCostUsd as number), 0).toFixed(8)) : "NOT_MEASURED");
  const fallbackCost = fallbackEntries.length === 0 ? 0 : (fallbackEntries.every((e) => isNum(e.actualPaidApiCostUsd)) ? Number(fallbackEntries.reduce((a, e) => a + (e.actualPaidApiCostUsd as number), 0).toFixed(8)) : "NOT_MEASURED");
  return {
    schema: "v23.costSummary.v1", calls: entries.length, verifiedCompletedTasks: entries.filter((e) => e.verifiedSuccess).length, failedTasks: entries.filter((e) => e.failed === true || !e.verifiedSuccess).length,
    repairedTasks: repairEntries.length, paidFallbackCalls: fallbackEntries.length, actualPaidApiCostUsd: actualKnown ? Number(actualValues.reduce((a, b) => a + b, 0).toFixed(8)) : "NOT_MEASURED",
    listPriceProxyUsd: Number(listSum.toFixed(8)), estimatedPromptTokens: estPrompt.length ? estPrompt.reduce((a, b) => a + b, 0) : null, estimatedCompletionTokens: estComp.length ? estComp.reduce((a, b) => a + b, 0) : null,
    existingSubscriptionUsd: subKnown((e) => e.existingSubscriptionUsd), additionalSubscriptionUsd: subKnown((e) => e.additionalSubscriptionUsd), localResourceUsd: subKnown((e) => e.localResourceUsd),
    unknownUsageCalls: entries.filter((e) => e.unknownUsage).length, repairCostUsd: repairCost, paidFallbackCostUsd: fallbackCost, avoidedPaidCalls: entries.filter((e) => ["deterministic", "exact_reuse", "procedure", "free_native", "nex_web", "local_model"].includes(e.route) && e.verifiedSuccess).length,
    note: "Actual paid API cost is reported only when every entry has actual billed value; NEX/free browser requests are never auto-counted as paid-API savings. Subscription/local resource costs remain NOT_MEASURED unless explicitly provided. Failed/repair/fallback tasks are retained, not hidden.",
  };
}

export interface RouteCandidate { route: CostLedgerEntry["route"]; available: boolean; verifiedQualityFloor?: boolean; estimatedListCostUsd?: number | null; calls?: number; reason?: string }
export interface RouteSelectionInput { candidates: RouteCandidate[]; constraints: { paidAuthorized?: boolean; budgetCapUsd?: number | null; freeOnly?: boolean; qualityFloorRequired?: boolean }; taskRisk?: number }
export interface RouteSelection { selected: CostLedgerEntry["route"] | "BLOCKED"; reason: string; ordered: string[]; paidFallbackPermitted: boolean; qualityFloorSatisfied: boolean }
const ROUTE_ORDER: CostLedgerEntry["route"][] = ["deterministic", "exact_reuse", "procedure", "free_native", "nex_web", "local_model", "paid_api"];
export function selectLowestSufficientRoute(input: RouteSelectionInput): RouteSelection {
  const c = input.constraints; const paidPermitted = c.freeOnly !== true && c.paidAuthorized === true && typeof c.budgetCapUsd === "number" && Number.isFinite(c.budgetCapUsd) && c.budgetCapUsd > 0;
  const needQuality = c.qualityFloorRequired !== false; const ordered: string[] = [];
  for (const route of ROUTE_ORDER) {
    const cand = input.candidates.find((x) => x.route === route && x.available === true);
    if (!cand) { ordered.push(`${route}:unavailable`); continue; }
    if (needQuality && cand.verifiedQualityFloor !== true) { ordered.push(`${route}:quality_floor_unverified`); continue; }
    if (route === "paid_api") {
      if (!paidPermitted) { ordered.push("paid_api:default_deny_no_explicit_budget_and_authorization"); continue; }
      if (cand.estimatedListCostUsd === null || cand.estimatedListCostUsd === undefined) { ordered.push("paid_api:unknown_price_denied"); continue; }
      if (cand.estimatedListCostUsd > (c.budgetCapUsd ?? 0)) { ordered.push("paid_api:exceeds_budget_cap"); continue; }
    }
    return { selected: route, reason: `selected lowest-cost verified-sufficient route ${route}`, ordered, paidFallbackPermitted: paidPermitted, qualityFloorSatisfied: true };
  }
  return { selected: "BLOCKED", reason: "no route satisfies availability, quality floor and paid-default-deny constraints", ordered, paidFallbackPermitted: paidPermitted, qualityFloorSatisfied: false };
}

export function planSurgicalFallback(input: { failedSubtask: string; fullTaskContextChars: number; minimalContext: string; allowedPaid: boolean; budgetCapUsd: number | null; estimatedCostUsd: number | null; qualityFloorMetByFree: boolean }): { allowed: boolean; reason: string; sendFullContext: false; subtask: string | null; minimalContextChars: number | null; estimatedCostUsd: number | null } {
  if (input.qualityFloorMetByFree) return { allowed: false, reason: "free/native route met quality floor; no paid fallback needed", sendFullContext: false, subtask: null, minimalContextChars: null, estimatedCostUsd: null };
  if (!input.allowedPaid) return { allowed: false, reason: "paid_default_deny: explicit paid authorization missing", sendFullContext: false, subtask: null, minimalContextChars: null, estimatedCostUsd: null };
  if (input.budgetCapUsd === null || !Number.isFinite(input.budgetCapUsd) || input.budgetCapUsd <= 0) return { allowed: false, reason: "paid_default_deny: finite budget cap required", sendFullContext: false, subtask: null, minimalContextChars: null, estimatedCostUsd: null };
  if (input.estimatedCostUsd === null || input.estimatedCostUsd > input.budgetCapUsd) return { allowed: false, reason: "paid_default_deny: unknown cost or exceeds cap", sendFullContext: false, subtask: null, minimalContextChars: null, estimatedCostUsd: null };
  if (input.minimalContext.length >= input.fullTaskContextChars) return { allowed: false, reason: "surgical_fallback_blocked: minimal context not smaller than full context", sendFullContext: false, subtask: null, minimalContextChars: input.minimalContext.length, estimatedCostUsd: input.estimatedCostUsd };
  return { allowed: true, reason: "surgical minimal-context paid fallback allowed for unresolved subtask only", sendFullContext: false, subtask: input.failedSubtask.slice(0, 500), minimalContextChars: input.minimalContext.length, estimatedCostUsd: input.estimatedCostUsd };
}

export const MONTHLY_CAP_LADDER_USD = [100, 50, 25, 10, 5, 3, 1, 0.5, 0.1] as const;
export function evaluateMonthlyCapTier(input: { actualMonthlyBillingUsd: number | null; verifiedTaskParity: boolean; equivalentWorkloadFrozen: boolean; billingEvidenceAvailable: boolean }): { tier: number | null; status: "ACHIEVED" | "NOT_MEASURED" | "BLOCKED"; reason: string; capUnderButNotSuccess: boolean } {
  if (input.actualMonthlyBillingUsd === null || !input.billingEvidenceAvailable) return { tier: null, status: "NOT_MEASURED", reason: "actual monthly billing/usage evidence unavailable; cap under-run is not success", capUnderButNotSuccess: true };
  if (!input.equivalentWorkloadFrozen || !input.verifiedTaskParity) return { tier: null, status: "BLOCKED", reason: "billing exists but equivalent workload/verified task parity missing", capUnderButNotSuccess: true };
  const bill = input.actualMonthlyBillingUsd; let tier: number | null = null; for (const t of MONTHLY_CAP_LADDER_USD) if (bill <= t) tier = t;
  return { tier, status: "ACHIEVED", reason: tier === null ? "actual billing above all ladder tiers" : `actual billing <= $${tier}/month with equivalent workload and verified parity`, capUnderButNotSuccess: false };
}

export function evaluateCostTargets(input: { actualMonthlyBillingUsd: number | null; billingEvidenceAvailable: boolean; equivalentWorkloadFrozen: boolean; verifiedTaskParity: boolean; thirtyDayProof: boolean; qualityFloorMet: boolean; baselineMonthlyUsd?: number | null }): { status: "ACHIEVED" | "NOT_MEASURED" | "BLOCKED"; achievedTier: number | null; primaryBelow10: boolean | null; advancedBelow5: boolean | null; extremeBelow1: boolean | null; reason: string; note: string } {
  const note = "Targets are never inferred from list-price proxy, browser calls, or short smoke runs; only actual/equivalent 30-day proof with quality floor can set achievedTier.";
  if (!input.billingEvidenceAvailable || input.actualMonthlyBillingUsd === null) return { status: "NOT_MEASURED", achievedTier: null, primaryBelow10: null, advancedBelow5: null, extremeBelow1: null, reason: "actual monthly billing NOT_MEASURED", note };
  if (!input.equivalentWorkloadFrozen || !input.verifiedTaskParity || !input.thirtyDayProof || !input.qualityFloorMet) return { status: "BLOCKED", achievedTier: null, primaryBelow10: null, advancedBelow5: null, extremeBelow1: null, reason: "billing present but 30-day equivalent workload/parity/quality proof incomplete", note };
  const bill = input.actualMonthlyBillingUsd; const primary = bill < 10; const advanced = bill < 5; const extreme = bill < 1; const achievedTier = extreme ? 1 : advanced ? 5 : primary ? 10 : null;
  return { status: "ACHIEVED", achievedTier, primaryBelow10: primary, advancedBelow5: advanced, extremeBelow1: extreme, reason: `actual/equivalent 30-day proof: $${bill}/month`, note };
}

export function reconcileActualUsage(input: { ledgerEntryIds: string[]; providerUsageAvailable: boolean; providerUsageRecords?: Array<{ id: string; costUsd: number }> | null; period: "daily" | "weekly" }): { period: string; status: "RECONCILED" | "NOT_MEASURED" | "DISCREPANCY"; matched: number; missingFromProvider: string[]; unknownDifferences: number; note: string } {
  if (!input.providerUsageAvailable || !Array.isArray(input.providerUsageRecords)) return { period: input.period, status: "NOT_MEASURED", matched: 0, missingFromProvider: [], unknownDifferences: -1, note: "provider usage/billing export unavailable; ledger remains list-price/estimate proxy only" };
  const ids = new Set(input.providerUsageRecords.map((r) => r.id)); const missing = input.ledgerEntryIds.filter((id) => !ids.has(id)); const matched = input.ledgerEntryIds.length - missing.length; const unknownDifferences = Math.max(0, input.providerUsageRecords.length - input.ledgerEntryIds.length);
  return { period: input.period, status: missing.length || unknownDifferences ? "DISCREPANCY" : "RECONCILED", matched, missingFromProvider: missing, unknownDifferences, note: "provider and router ledger compared by request id; differences stay explicit" };
}

export function runCostSensitivity(assumptions: { baselineMonthlyUsd: number | null; assumedArrivalPerDay: number; assumedPaidFraction: number; assumedCacheSavingsPct: number; assumedFailureRatePct: number; assumedFallbackFraction: number; assumedPaidCostPerCallUsd: number }): { status: "MODELED_SCENARIO_ONLY"; note: string; scenarios: Array<{ name: string; modeledMonthlyPaidUsd: number | null; assumptions: Record<string, number | null> }> } {
  const note = "MODELED_SCENARIO_ONLY — assumptions are not measurements; no achieved tier or monthly savings claim.";
  const base = { ...assumptions };
  const calc = (a: typeof base) => { if (a.baselineMonthlyUsd === null) return null; const calls = a.assumedArrivalPerDay * 30; const paidCalls = calls * a.assumedPaidFraction * (1 + a.assumedFailureRatePct / 100) + calls * a.assumedFallbackFraction; return Number((paidCalls * a.assumedPaidCostPerCallUsd * (1 - a.assumedCacheSavingsPct / 100)).toFixed(4)); };
  const variants = [
    { name: "base_assumptions", a: base },
    { name: "failure_rate_doubles", a: { ...base, assumedFailureRatePct: base.assumedFailureRatePct * 2 } },
    { name: "fallback_fraction_doubles", a: { ...base, assumedFallbackFraction: Math.min(1, base.assumedFallbackFraction * 2) } },
    { name: "cache_savings_zero", a: { ...base, assumedCacheSavingsPct: 0 } },
    { name: "arrival_load_plus_50pct", a: { ...base, assumedArrivalPerDay: base.assumedArrivalPerDay * 1.5 } },
  ];
  return { status: "MODELED_SCENARIO_ONLY", note, scenarios: variants.map((v) => ({ name: v.name, modeledMonthlyPaidUsd: calc(v.a), assumptions: { baselineMonthlyUsd: v.a.baselineMonthlyUsd, assumedArrivalPerDay: v.a.assumedArrivalPerDay, assumedPaidFraction: v.a.assumedPaidFraction, assumedCacheSavingsPct: v.a.assumedCacheSavingsPct, assumedFailureRatePct: v.a.assumedFailureRatePct, assumedFallbackFraction: v.a.assumedFallbackFraction, assumedPaidCostPerCallUsd: v.a.assumedPaidCostPerCallUsd } })) };
}

export function buildV23Displacement(input: DisplacementBenchmarkInput): DisplacementReport { return buildDisplacementReport(input); }
export function selectLowestSufficientPolicy(input: { candidates: Array<{ profile: "economy" | "balanced" | "ultra" | "dynamic-hybrid"; verifiedQualityFloor: boolean; estimatedCostUsd: number | null; available: boolean; budgetCapUsd: number | null }> }): { selected: string | null; reason: string; rollbackAvailable: true } {
  const eligible = input.candidates.filter((c) => c.available && c.verifiedQualityFloor && c.estimatedCostUsd !== null && (c.budgetCapUsd ?? 0) >= (c.estimatedCostUsd ?? 0));
  if (!eligible.length) return { selected: null, reason: "no profile meets verified quality floor and budget cap; keep prior safe profile/rollback", rollbackAvailable: true };
  eligible.sort((a, b) => (a.estimatedCostUsd! - b.estimatedCostUsd!) || (a.profile === "economy" ? -1 : 0));
  return { selected: eligible[0]!.profile, reason: `lowest sufficient cost profile ${eligible[0]!.profile} within budget with verified quality floor`, rollbackAvailable: true };
}
