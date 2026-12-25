/**
 * TV4-R-1225 E50/E51/E52: architect/implementer separation, risk-based independent review,
 * and dynamic task budget with mandatory verification reserve. No model calls.
 */
export const CRITICAL_SCOPE_TAGS = ["budget", "auth", "identity", "isolation", "persistent_data", "policy", "permissions"] as const;

export interface WorkflowDecisionInput {
  taskType: "simple_line_fix" | "narrow_bug" | "multi_module_interface" | "critical_change";
  fileCount?: number; independentModules?: number; sharedInterface?: boolean; readyTests?: boolean;
  architectCostUnits?: number; perImplementerCostUnits?: number; directImplementerCostUnits?: number;
}
export function decideWorkflowPlan(input: WorkflowDecisionInput): any {
  const files = Math.max(0, Number(input?.fileCount ?? 1)); const modules = Math.max(1, Number(input?.independentModules ?? 1));
  const archCost = Number.isFinite(Number(input?.architectCostUnits)) ? Number(input.architectCostUnits) : 1;
  const implCost = Number.isFinite(Number(input?.perImplementerCostUnits)) ? Number(input.perImplementerCostUnits) : 1;
  const directCost = Number.isFinite(Number(input?.directImplementerCostUnits)) ? Number(input.directImplementerCostUnits) : implCost;
  const readyTests = input?.readyTests === true; const sharedInterface = input?.sharedInterface === true;
  if (input?.taskType === "simple_line_fix" && files <= 1 && !sharedInterface && readyTests) {
    return {
      schema: "tv4.workflowDecision.v1", mode: "direct_implementer", architectTurnRequired: false, architectPlanProducedOnce: false,
      unnecessaryArchitectTurn: false, unnecessarySubmodelTurn: false, implementerTurns: 1, estimatedTurns: 1, totalCostUnits: directCost,
      planArtifacts: [], interfaceCompatibilityTestRequired: false, existingReadyTestUsed: true, subtaskCostsIncluded: true,
      reason: "SIMPLE_ONE_LINE_FIX_READY_TEST_NO_ARCHITECT_OR_SUBMODEL_TURN",
    };
  }
  if (input?.taskType === "multi_module_interface" || modules >= 2 && sharedInterface) {
    const subtaskCosts = Array.from({ length: modules }, () => implCost);
    return {
      schema: "tv4.workflowDecision.v1", mode: "architect_then_implementers", architectTurnRequired: true, architectPlanProducedOnce: true,
      architectPlanReuse: "single_plan_for_all_modules", architectTurnCount: 1, implementerTurns: modules, estimatedTurns: 1 + modules,
      totalCostUnits: Number((archCost + subtaskCosts.reduce((a, b) => a + b, 0)).toFixed(6)),
      costBreakdown: { architectCostUnits: archCost, subtaskCostsUnits: subtaskCosts, totalArchitectPlusSubtaskUnits: Number((archCost + modules * implCost).toFixed(6)) },
      planArtifacts: ["interface_contract", "interface_compatibility_tests", "subtask_scope_and_acceptance"], interfaceCompatibilityTestRequired: true,
      subtaskContextMinimal: true, subtaskCostsIncluded: true, unnecessaryArchitectTurn: false,
      reason: "SHARED_INTERFACE_AMORTIZES_SINGLE_ARCHITECT_PLAN",
    };
  }
  const critical = input?.taskType === "critical_change";
  return {
    schema: "tv4.workflowDecision.v1", mode: critical ? "capable_model_plus_independent_review" : "direct_implementer",
    architectTurnRequired: critical, architectPlanProducedOnce: critical, architectTurnCount: critical ? 1 : 0,
    implementerTurns: 1, estimatedTurns: critical ? 2 : 1, totalCostUnits: critical ? archCost + implCost : directCost,
    planArtifacts: critical ? ["change_contract", "acceptance_tests"] : [], interfaceCompatibilityTestRequired: false,
    subtaskCostsIncluded: true, unnecessarySubmodelTurn: false,
    reason: critical ? "CRITICAL_CHANGE_REQUIRES_CAPABLE_MODEL_AND_REVIEW" : "NARROW_TASK_DIRECT_PATH",
  };
}

export function assessChangeRisk(input: { changedLines?: number; files?: string[]; scopeTags?: string[] }): any {
  const tags = Array.from(new Set((input?.scopeTags ?? []).map((x) => String(x).toLowerCase())));
  const criticalHits = tags.filter((t) => (CRITICAL_SCOPE_TAGS as readonly string[]).includes(t));
  const lines = Math.max(0, Number(input?.changedLines ?? 0)); const fileCount = Array.isArray(input?.files) ? input.files.length : 0;
  const critical = criticalHits.length > 0;
  const high = !critical && (lines > 400 || fileCount > 8);
  const medium = !critical && !high && (lines > 80 || fileCount > 3 || tags.some((t) => ["concurrency", "migration", "external_api"].includes(t)));
  const level = critical ? "CRITICAL" : high ? "HIGH" : medium ? "MEDIUM" : "LOW";
  return {
    schema: "tv4.changeRisk.v1", riskLevel: level, criticalScopeDetected: critical, criticalScopeTags: criticalHits,
    requireIndependentReview: critical || high, independentReviewCanBeSkipped: !(critical || high),
    changedLines: lines, fileCount, redundantSecondReviewRemoved: !(critical || high) && level === "LOW",
    reason: critical ? "CRITICAL_SCOPE_PRESERVES_INDEPENDENT_REVIEW_EVEN_IF_DIFF_SMALL" : high ? "LARGE_OR_BROAD_CHANGE_REQUIRES_REVIEW" : "LOW_RISK_REVIEW_CAN_BE_AVOIDED",
  };
}

export function planDynamicTaskBudget(input: {
  capNanoUsd: number; reservedNanoUsd: number; developmentRequestedNanoUsd: number; mandatoryVerificationReserveNanoUsd: number; remainingSteps?: number;
}): any {
  const vals = [input?.capNanoUsd, input?.reservedNanoUsd, input?.developmentRequestedNanoUsd, input?.mandatoryVerificationReserveNanoUsd];
  if (!vals.every((v) => Number.isInteger(v) && v >= 0)) return { ok: false, code: "INVALID_BUDGET_INPUT" };
  const cap = input.capNanoUsd; const reserved = input.reservedNanoUsd; const dev = input.developmentRequestedNanoUsd; const verify = input.mandatoryVerificationReserveNanoUsd;
  const available = Math.max(0, cap - reserved);
  const required = dev + verify;
  const allowStart = reserved + dev + verify <= cap;
  const shortfall = Math.max(0, required - available);
  const after = allowStart ? cap - reserved - dev - verify : null;
  return {
    schema: "tv4.dynamicTaskBudget.v1", ok: true, capNanoUsd: cap, reservedNanoUsd: reserved, availableNanoUsd: available,
    developmentRequestedNanoUsd: dev, mandatoryVerificationReserveNanoUsd: verify, totalRequiredNanoUsd: required,
    allowPaidWorkStart: allowStart, code: allowStart ? "BUDGET_OK_VERIFICATION_RESERVED" : (available >= dev && available < required ? "VERIFICATION_RESERVE_INSUFFICIENT" : "BUDGET_INSUFFICIENT"),
    shortfallNanoUsd: shortfall, remainingAfterStartNanoUsd: after,
    verificationReserveLocked: true, checkpointRequired: true, workDropped: false,
    continuation: allowStart ? "execute next step; verification reserve remains locked" : "do not start new paid work; keep work at checkpoint and wait for budget/monthly rollover or explicit cap increase",
    waitReason: allowStart ? null : "insufficient budget for next development step plus mandatory verification reserve",
    remainingSteps: Number.isInteger(input?.remainingSteps) ? input.remainingSteps : null,
  };
}