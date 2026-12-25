/**
 * V9 WP05: adaptive quality recovery chains + surgical vs full paid escalation planning.
 * Free deterministic/quality repairs come first; paid escalation is verifier-gated and
 * surgical (failing checks only) before any full re-solve. All costs are list-price proxies.
 */

export type RecoveryStepKind =
  | "deterministic_error_analysis"
  | "better_context"
  | "higher_reasoning"
  | "alternate_free_specialist"
  | "decomposition"
  | "test_guided_repair"
  | "independent_free_verifier"
  | "paid_surgical_patch"
  | "paid_full_resolve";

export interface RecoveryCandidate { modelKey: string; pSuccess: number; expectedAttemptCostUsd: number }

export interface RecoveryChainInput {
  category: string;
  difficulty: number;
  taskId?: string;
  freeCandidates?: Array<{ modelKey: string; pSuccess: number; expectedCostUsd?: number }>;
  paidCandidates?: RecoveryCandidate[];
  failureEvidence?: {
    failingChecks?: string[];
    changedFiles?: string[];
    freeAttempts?: number;
    verifierOutput?: string;
    hasDeterministicFailure?: boolean;
  };
  paidBudgetUsd?: number;
  maxFreeRepairs?: number;
  maxPaidAttempts?: number;
  /** Fraction of a full paid attempt's token cost estimated for a surgical patch (default 0.45). */
  surgicalCostFraction?: number;
  strategy?: "surgical-first" | "full-only" | "free-only";
}

export interface RecoveryStep {
  order: number;
  kind: RecoveryStepKind;
  tier: "free" | "paid";
  modelKey: string | null;
  description: string;
  scope: "task" | "failing_checks_only" | "context_only" | "verification_only" | "whole_solution";
  estimatedStepCostUsd: number;
  pSuccessAfterStep: number;
  pReachStep: number;
  expectedCostContributionUsd: number;
  verificationRequired: boolean;
  rationale: string;
}

export interface SurgicalEscalationPlan {
  enabled: boolean;
  paidModelKey: string | null;
  scope: "failing_checks_only";
  failingChecks: string[];
  changedFiles: string[];
  maxPaidAttempts: number;
  paidBudgetUsd: number;
  incrementalPaidCostUsd: number;
  fullResolveCostUsd: number;
  expectedCostSavingPct: number | null;
  guardrails: string[];
  rationale: string[];
}

export interface RecoveryChainResult {
  taskId: string | null;
  category: string;
  difficulty: number;
  strategy: string;
  steps: RecoveryStep[];
  expectedTotalCostUsd: number;
  pCompletionSuccess: number;
  expectedFreeSteps: number;
  expectedPaidSteps: number;
  surgicalPlan: SurgicalEscalationPlan;
  fullResolveComparison: {
    paidModelKey: string | null;
    fullResolveStepCostUsd: number;
    expectedTotalCostUsd: number;
    pCompletionSuccess: number;
    incrementalCostUsd: number;
  };
  notes: string[];
}

function clamp01(p: number): number { return Math.max(0.01, Math.min(0.99, p)); }

export function buildRecoveryChain(input: RecoveryChainInput): RecoveryChainResult {
  const strategy = input.strategy ?? "surgical-first";
  const maxFree = Math.max(0, input.maxFreeRepairs ?? 4);
  const maxPaid = Math.max(0, input.maxPaidAttempts ?? 1);
  const surgicalFraction = Math.max(0.1, Math.min(1, input.surgicalCostFraction ?? 0.45));
  const failingChecks = input.failureEvidence?.failingChecks?.length ? [...input.failureEvidence.failingChecks] : [];
  const changedFiles = input.failureEvidence?.changedFiles?.length ? [...input.failureEvidence.changedFiles] : [];
  const free = [...(input.freeCandidates ?? [])].sort((a, b) => b.pSuccess - a.pSuccess);
  const paid = [...(input.paidCandidates ?? [])].sort((a, b) => (b.pSuccess / Math.max(1e-6, b.expectedAttemptCostUsd)) - (a.pSuccess / Math.max(1e-6, a.expectedAttemptCostUsd)));
  const difficulty = Number(input.difficulty ?? 2);
  const steps: RecoveryStep[] = [];
  // Residual failure probability after each step: P(all attempts so far failed).
  let residual = 1;
  let order = 0;
  const addStep = (kind: RecoveryStepKind, tier: "free" | "paid", modelKey: string | null, p: number, cost: number, scope: RecoveryStep["scope"], description: string, rationale: string, verificationRequired: boolean) => {
    order += 1;
    const pNorm = clamp01(p);
    const pReach = residual;
    residual = residual * (1 - pNorm);
    steps.push({
      order, kind, tier, modelKey, description, scope,
      estimatedStepCostUsd: Number(cost.toFixed(6)),
      pSuccessAfterStep: Number(pNorm.toFixed(4)),
      pReachStep: Number(pReach.toFixed(4)),
      expectedCostContributionUsd: Number((pReach * cost).toFixed(6)),
      verificationRequired, rationale,
    });
  };

  // 0. Deterministic error analysis is always free and cheap.
  addStep("deterministic_error_analysis", "free", null, 0.1, 0, "whole_solution",
    "Parse verifier failure signature deterministically (no LLM call) and classify error class",
    "failure analysis narrows the repair target before spending any model call", false);

  if (strategy !== "full-only") {
    // 1. Better context: only useful when evidence suggests missing context or failing checks exist.
    if (order <= maxFree + 1) {
      addStep("better_context", "free", free[0]?.modelKey ?? null, difficulty >= 3 ? 0.22 : 0.16, 0, "context_only",
        "Retrieve only files/symbols referenced by failing checks and retry with a minimal handoff packet",
        "context errors dominate multi-file tasks; targeted retrieval is free and preserves budget", true);
    }
    // 2. Higher reasoning (free catalog variants only; no paid call implied).
    if (input.failureEvidence?.freeAttempts !== 0 && steps.length <= maxFree + 1) {
      addStep("higher_reasoning", "free", free[0]?.modelKey ?? null, difficulty >= 3 ? 0.2 : 0.12, 0, "task",
        "Retry with the highest supported free reasoning variant (only if a variant exists in the live catalog)",
        "reasoning-insufficiency failures are recoverable without paid escalation when a free high/max variant exists", true);
    }
    // 3. Alternate free specialist (different model family; stochastic independence).
    const alt = free[1] ?? free[0];
    if (alt && steps.length <= maxFree + 1) {
      addStep("alternate_free_specialist", "free", alt.modelKey, clamp01(alt.pSuccess), 0, "task",
        `Retry with alternate free specialist ${alt.modelKey} (verifier-gated)`,
        "free specialist diversity provides independent solution draws at $0 list-price cost", true);
    }
    // 4. Decomposition (only for high difficulty or multiple failing checks).
    if (difficulty >= 2 && steps.length <= maxFree + 2) {
      addStep("decomposition", "free", free[0]?.modelKey ?? null, difficulty >= 3 ? 0.24 : 0.15, 0, "failing_checks_only",
        "Split the task into failing-check subgoals and solve each with a free worker",
        "smaller subgoals reduce context and reasoning load per call", true);
    }
    // 5. Test-guided repair on free model.
    if (steps.length <= maxFree + 2) {
      addStep("test_guided_repair", "free", free[0]?.modelKey ?? null, failingChecks.length ? 0.3 : 0.2, 0, "failing_checks_only",
        "Repair prompt containing exact failing check output and a constraint not to rewrite passing code",
        "verifier-guided repair avoids full re-solves and keeps passing behavior intact", true);
    }
    // 6. Independent free verifier before any paid escalation.
    addStep("independent_free_verifier", "free", null, 0.06, 0, "verification_only",
      "Independent free verifier checks the current patch and produces a structured accept/reject verdict",
      "never pay for escalation while an independent free check can confirm whether the task is already solved", false);
  }

  // Paid escalation candidates.
  const bestPaid = paid[0] ?? null;
  const fullCost = bestPaid?.expectedAttemptCostUsd ?? 0;
  const paidBudget = Math.max(0, input.paidBudgetUsd ?? fullCost);
  const surgicalCost = Number((fullCost * surgicalFraction).toFixed(6));
  const allowPaid = strategy !== "free-only" && bestPaid && maxPaid > 0 && paidBudget > 0 && surgicalCost <= paidBudget + 1e-9;
  if (allowPaid && bestPaid) {
    if (strategy === "surgical-first") {
      addStep("paid_surgical_patch", "paid", bestPaid.modelKey, clamp01(Math.min(0.8, bestPaid.pSuccess * 0.9 + 0.05)), surgicalCost, "failing_checks_only",
        `Paid surgical patch by ${bestPaid.modelKey}: fix only failing checks/files using verifier evidence`,
        "partial escalation: failing-check scope estimates ~" + Math.round(surgicalFraction * 100) + "% of a full solve cost", true);
    }
    addStep("paid_full_resolve", "paid", bestPaid.modelKey, clamp01(bestPaid.pSuccess), fullCost, "whole_solution",
      `Paid full re-solve by ${bestPaid.modelKey} only if earlier steps failed`,
      "last resort: full task re-solve with the strongest paid candidate", true);
  }

  const expectedTotalCostUsd = steps.reduce((a, s) => a + s.expectedCostContributionUsd, 0);
  const pCompletionSuccess = clamp01(1 - residual);
  const expectedFreeSteps = steps.filter((s) => s.tier === "free").reduce((a, s) => a + s.pReachStep, 0);
  const expectedPaidSteps = steps.filter((s) => s.tier === "paid").reduce((a, s) => a + s.pReachStep, 0);

  // Show what a full-only plan would cost/achieve for comparison (free chain, then full paid resolve only).
  let residualFull = 1;
  let costFull = 0;
  let paidReachFull = 0;
  for (const s of steps) {
    if (s.tier === "free") residualFull *= 1 - s.pSuccessAfterStep;
  }
  if (strategy !== "free-only" && bestPaid && maxPaid > 0) {
    paidReachFull = residualFull;
    costFull += paidReachFull * fullCost;
    residualFull *= 1 - clamp01(bestPaid.pSuccess);
  }
  const surgicalEnabled = steps.some((s) => s.kind === "paid_surgical_patch");
  const incrementalPaidCost = surgicalEnabled ? surgicalCost + residual * fullCost : fullCost;
  const costSavingPct = fullCost > 0 && surgicalEnabled ? Number((((fullCost - surgicalCost) / fullCost) * 100).toFixed(1)) : null;

  const surgicalPlan: SurgicalEscalationPlan = {
    enabled: !!surgicalEnabled,
    paidModelKey: surgicalEnabled ? bestPaid?.modelKey ?? null : null,
    scope: "failing_checks_only",
    failingChecks: failingChecks.length ? failingChecks : ["hidden verifier failure output (captured at runtime)"],
    changedFiles,
    maxPaidAttempts: surgicalEnabled ? Math.min(1, maxPaid) : 0,
    paidBudgetUsd: paidBudget,
    incrementalPaidCostUsd: Number(incrementalPaidCost.toFixed(6)),
    fullResolveCostUsd: Number(fullCost.toFixed(6)),
    expectedCostSavingPct: costSavingPct,
    guardrails: [
      "require verifier evidence before paid call",
      "send only failing-check output + relevant diff hunks (bounded prompt)",
      "never rewrite files unrelated to failing checks",
      "stop after one paid attempt per plan (bounded budget)",
      "record paid call rationale and cost in ledger even if it fails",
    ],
    rationale: [
      "surgical scope targets failing checks only; expected partial token cost is a modeled fraction of a full attempt, not a guarantee",
      "full re-solve remains the fallback when surgical patch fails and budget allows",
    ],
  };
  const notes: string[] = [
    "All costs are list-price proxies; free steps cost $0 list-price but still consume provider quota/latency and may fail operationally.",
    "pSuccess values for free repair steps are heuristic priors (not measured per-step effects); they must be validated on holdout before promotion.",
    surgicalEnabled ? `Surgical patch modeled at ${Math.round(surgicalFraction * 100)}% of full attempt cost ($${surgicalCost} vs $${fullCost}).` : "No surgical paid step enabled (free-only, no paid candidate, budget cap, or full-only strategy).",
    "Incremental vs full escalation is measured in campaigns from per-phase tokens/cost; this planner only produces the predeclared comparison plan.",
  ];

  return {
    taskId: input.taskId ?? null, category: input.category, difficulty, strategy,
    steps, expectedTotalCostUsd: Number(expectedTotalCostUsd.toFixed(6)), pCompletionSuccess: Number(pCompletionSuccess.toFixed(4)),
    expectedFreeSteps: Number(expectedFreeSteps.toFixed(2)), expectedPaidSteps: Number(expectedPaidSteps.toFixed(2)),
    surgicalPlan,
    fullResolveComparison: {
      paidModelKey: bestPaid?.modelKey ?? null,
      fullResolveStepCostUsd: Number(fullCost.toFixed(6)),
      expectedTotalCostUsd: Number(costFull.toFixed(6)),
      pCompletionSuccess: clamp01(1 - residualFull),
      incrementalCostUsd: Number((paidReachFull * fullCost).toFixed(6)),
    },
    notes,
  };
}

export interface EscalationDecision {
  escalate: boolean;
  action: "continue_free" | "surgical_paid_patch" | "full_paid_resolve" | "stop_blocked";
  reasons: string[];
}

/** Deterministic gate deciding whether to escalate after free attempts (must be backed by verifier evidence). */
export function decideEscalation(input: {
  freeAttempts: number; maxFreeAttempts?: number; verifiedFailure: boolean; verifierEvidencePresent: boolean;
  predictedFreeNextSuccess?: number; predictedPaidSurgicalSuccess?: number; predictedPaidFullSuccess?: number;
  remainingPaidBudgetUsd?: number; surgicalCostUsd?: number; fullCostUsd?: number; hasSurgicalPlan?: boolean;
}): EscalationDecision {
  const reasons: string[] = [];
  const maxFree = input.maxFreeAttempts ?? 4;
  if (!input.verifiedFailure) return { escalate: false, action: "continue_free", reasons: ["no verified failure: never escalate without verifier evidence"] };
  if (!input.verifierEvidencePresent) return { escalate: false, action: "stop_blocked", reasons: ["verified failure exists but no machine-readable verifier evidence was captured: block escalation"] };
  if (input.freeAttempts < maxFree) {
    const freeNext = input.predictedFreeNextSuccess ?? 0.3;
    const paidFirst = input.predictedPaidSurgicalSuccess ?? input.predictedPaidFullSuccess ?? 0;
    if (freeNext >= 0.28 || freeNext >= paidFirst - 0.25) {
      reasons.push(`free attempts ${input.freeAttempts}/${maxFree}; predicted free next success ${freeNext} still competitive`);
      return { escalate: false, action: "continue_free", reasons };
    }
    reasons.push(`free next success ${freeNext} much lower than paid (${paidFirst}) and free attempts remain`);
  }
  const budget = input.remainingPaidBudgetUsd ?? 0;
  if (input.hasSurgicalPlan !== false && (input.surgicalCostUsd ?? Infinity) <= budget) {
    reasons.push(`verified failure after ${input.freeAttempts} free attempts; surgical paid patch fits budget ($${input.surgicalCostUsd} <= $${budget})`);
    return { escalate: true, action: "surgical_paid_patch", reasons };
  }
  if ((input.fullCostUsd ?? Infinity) <= budget) {
    reasons.push(`surgical paid patch unavailable or over budget; full resolve fits remaining budget ($${input.fullCostUsd} <= $${budget})`);
    return { escalate: true, action: "full_paid_resolve", reasons };
  }
  reasons.push("no paid escalation fits remaining budget; keep checkpoint and stop");
  return { escalate: false, action: "stop_blocked", reasons };
}

export function formatRecoveryChainText(plan: RecoveryChainResult): string {
  const lines: string[] = [];
  lines.push(`recovery chain (${plan.category} D${plan.difficulty}) | strategy=${plan.strategy} | pCompletion=${plan.pCompletionSuccess} | expected list cost=$${plan.expectedTotalCostUsd}`);
  for (const s of plan.steps) {
    lines.push(`${s.order}. [${s.tier}] ${s.kind}${s.modelKey ? " (" + s.modelKey + ")" : ""} | scope=${s.scope} | p=${s.pSuccessAfterStep} | reach=${s.pReachStep} | $${s.estimatedStepCostUsd} | exp contrib $${s.expectedCostContributionUsd}`);
  }
  lines.push(`surgical: ${plan.surgicalPlan.enabled ? "enabled" : "disabled"} | scope=${plan.surgicalPlan.scope} | maxPaidAttempts=${plan.surgicalPlan.maxPaidAttempts} | paidBudget=$${plan.surgicalPlan.paidBudgetUsd}`);
  if (plan.surgicalPlan.enabled) lines.push(`surgical incremental paid cost=$${plan.surgicalPlan.incrementalPaidCostUsd} vs full re-solve $${plan.surgicalPlan.fullResolveCostUsd} (modeled saving ${plan.surgicalPlan.expectedCostSavingPct ?? "n/a"}%)`);
  for (const n of plan.notes) lines.push(`note: ${n}`);
  return lines.join("\n");
}
