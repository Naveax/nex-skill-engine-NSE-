/**
 * TV4-R-1225 E56: matched V4 vs control comparison, single-feature ablation, winner combination,
 * feature-extraction comparison and decision gates (technical vs economic separate).
 */
import { createHash } from "node:crypto";

export interface TaskOutcomeV4 { taskId: string; passed: boolean; criticalPassed?: boolean; modeledCostUsd?: number | null; calls?: number; retries?: number; queueMs?: number | null; verificationTurns?: number; }
export interface ArmInputV4 { name: string; results: TaskOutcomeV4[]; features?: Record<string, number | string | boolean | null>; syntheticOnly?: boolean; realBillingKnown?: boolean; }

function pairedStats(control: TaskOutcomeV4[], candidate: TaskOutcomeV4[]): any {
  const ctrl = new Map(control.map((r) => [r.taskId, r])); const pairs = candidate.filter((r) => ctrl.has(r.taskId));
  if (pairs.length === 0) return { n: 0, passDiff: null, ci95: null, lower95: null, criticalFailuresControl: control.filter((r) => r.criticalPassed === false).length, criticalFailuresCandidate: candidate.filter((r) => r.criticalPassed === false).length };
  let cPass = 0, candPass = 0, bothPass = 0, cOnly = 0, candOnly = 0, neither = 0;
  for (const r of pairs) { const c = ctrl.get(r.taskId)!; const cOk = c.passed === true, rOk = r.passed === true; if (cOk) cPass++; if (rOk) candPass++; if (cOk && rOk) bothPass++; else if (cOk && !rOk) cOnly++; else if (!cOk && rOk) candOnly++; else neither++; }
  const n = pairs.length; const diff = (candPass - cPass) / n;
  const p10 = cOnly / n, p01 = candOnly / n;
  const variance = Math.max(0, (p10 + p01 - Math.pow(p10 - p01, 2)) / n);
  const se = Math.sqrt(variance);
  const lower = Math.max(-1, diff - 1.96 * se); const upper = Math.min(1, diff + 1.96 * se);
  return { n, cPass, candPass, bothPass, cOnly, candOnly, neither, passDiff: Number(diff.toFixed(6)), ci95: [Number(lower.toFixed(6)), Number(upper.toFixed(6))], lower95: Number(lower.toFixed(6)), method: "paired_wald_normal_approx" };
}

export function extractComparisonFeatures(arm: ArmInputV4): Record<string, any> {
  const results = arm.results ?? []; const n = results.length || 1;
  const passed = results.filter((r) => r.passed === true).length; const criticalFailures = results.filter((r) => r.criticalPassed === false).length;
  const modeledCost = results.reduce((s, r) => s + (typeof r.modeledCostUsd === "number" && Number.isFinite(r.modeledCostUsd) ? r.modeledCostUsd : 0), 0);
  const calls = results.reduce((s, r) => s + (Number(r.calls ?? 0) || 0), 0); const retries = results.reduce((s, r) => s + (Number(r.retries ?? 0) || 0), 0);
  const queue = results.map((r) => r.queueMs).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  const p95 = queue.length ? queue[Math.min(queue.length - 1, Math.ceil(0.95 * queue.length) - 1)] : null;
  return { tasks: results.length, passRate: Number((passed / n).toFixed(6)), passed, criticalFailures, calls, retries, queueP95Ms: p95, modeledCostUsd: Number(modeledCost.toFixed(8)), costPerAcceptedModeledUsd: passed > 0 ? Number((modeledCost / passed).toFixed(8)) : null, explicitFeatures: arm.features ?? null, featureDigest: createHash("sha256").update(JSON.stringify(arm.features ?? null)).digest("hex").slice(0, 16) };
}

export function evaluateV4Decision(input: { candidate: ArmInputV4; control: ArmInputV4; criticalAcceptancePassed: boolean; realBillingKnown?: boolean; syntheticOnly?: boolean }): any {
  const candidate = input.candidate; const control = input.control;
  const stats = pairedStats(control.results, candidate.results);
  const cFeature = extractComparisonFeatures(candidate); const ctrlFeature = extractComparisonFeatures(control);
  const candidateModeledCost = cFeature.modeledCostUsd; const controlModeledCost = ctrlFeature.modeledCostUsd;
  const criticalFailuresCandidate = cFeature.criticalFailures + (input.criticalAcceptancePassed === true ? 0 : 1);
  const theyMatch = input.criticalAcceptancePassed === true && criticalFailuresCandidate === 0;
  const economicKnown = input.realBillingKnown === true && input.syntheticOnly !== true;
  let decision: string; let reason: string; let technicalStatus: string; let economicStatus: string;
  if (!theyMatch) { decision = "REJECT"; technicalStatus = "REJECT_CRITICAL_ACCEPTANCE_FAILED"; reason = "CRITICAL_ACCEPTANCE_FAILED_COST_ADVANTAGE_DOES_NOT_MASK_QUALITY_LOSS"; }
  else if (stats.n > 0 && stats.lower95 !== null && stats.lower95 < -0.02) { decision = "REJECT"; technicalStatus = "REJECT_QUALITY_CI_LOWER_BELOW_MINUS_2PP"; reason = "QUALITY_NON_INFERIORITY_FAILED"; }
  else if (!economicKnown) { decision = "OPT_IN_TECHNICAL_ONLY_ECONOMIC_INCONCLUSIVE"; technicalStatus = "TECHNICAL_PASS_FIXTURE"; reason = "REAL_BILLING_AND_REAL_WORKLOAD_UNKNOWN"; }
  else { decision = candidateModeledCost <= controlModeledCost ? "KEEP_ELIGIBLE" : "REJECT"; technicalStatus = "TECHNICAL_PASS"; reason = candidateModeledCost <= controlModeledCost ? "QUALITY_HELD_AND_REAL_COST_LOWER" : "NO_COST_ADVANTAGE"; }
  economicStatus = economicKnown ? "KNOWN_FROM_REAL_BILLING" : "UNKNOWN";
  return {
    schema: "tv4.evaluationGate.v1", decision, reason, technicalStatus, economicStatus,
    criticalAcceptancePassed: input.criticalAcceptancePassed === true,
    criticalFailuresCandidate, costAdvantageDoesNotMaskQualityLoss: !theyMatch,
    models: { control: ctrlFeature, candidate: cFeature, paired: stats, modeledCostDeltaUsd: Number((candidateModeledCost - controlModeledCost).toFixed(8)), modeledOnly: true },
    realSavings: economicKnown ? "MEASURED_FROM_REAL_BILLING" : "UNKNOWN",
    syntheticOnly: input.syntheticOnly !== false, actualBilling: economicKnown ? "PROVIDED_VERIFIED" : "UNKNOWN",
    note: "technical/fixture result is separate from real economic result; no real savings percentage claimed when billing is UNKNOWN",
  };
}

export function featureAblationComparison(input: { winnerResults: TaskOutcomeV4[]; ablatedArms: Record<string, TaskOutcomeV4[]>; winnerName?: string }): any {
  const base = extractComparisonFeatures({ name: input.winnerName ?? "winning_combination", results: input.winnerResults });
  const rows = Object.entries(input.ablatedArms ?? {}).map(([feature, results]) => {
    const ablated = extractComparisonFeatures({ name: "without_" + feature, results });
    const stats = pairedStats(results, input.winnerResults); // ablated is control; winner is candidate
    return { featureRemoved: feature, ablated: ablated, pairedWinnerVsAblated: stats, qualityDeltaPass: stats.passDiff, criticalFailuresAfterRemoval: ablated.criticalFailures, note: "incremental effect measured by removing this feature from winner; effects are not additive and not double-counted" };
  });
  return { schema: "tv4.featureAblation.v1", winner: base, rows, comparison: "winner combination vs single-feature ablation", additiveDoubleCounting: false };
}