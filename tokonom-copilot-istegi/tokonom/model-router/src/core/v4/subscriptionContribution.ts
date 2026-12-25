/**
 * TV4-R-1225 E54: subscription contribution across two PCs. Fixed subscription fee is counted once total,
 * not per device. Removing the service is evaluated only from observed records; unobserved substitution/modeled
 * alternative stays separately labeled UNKNOWN; unused free allowance is never counted as cash savings.
 */
export interface SubscriptionContributionInput {
  fixedMonthlyUsd: number; devicesUsingSubscription: string[]; windowDays?: number;
  subscriptionTasks?: number | null;
  alternatives?: Array<{ routeId: string; observed: boolean; tasksServed?: number | null; successRate?: number | null; deadlineMetRate?: number | null; modeledCostUsd?: number | null; verifiedPaidCostUsd?: number | null; freeAllowanceUsd?: number | null }> | null;
  requiredTasks?: number | null;
}
export function evaluateSubscriptionContribution(input: SubscriptionContributionInput): any {
  const fee = Number(input?.fixedMonthlyUsd);
  if (!Number.isFinite(fee) || fee < 0) return { ok: false, code: "INVALID_FIXED_FEE" };
  const devices = Array.from(new Set((input?.devicesUsingSubscription ?? []).map((d) => String(d)).filter(Boolean)));
  const days = Number.isFinite(Number(input?.windowDays)) ? Number(input.windowDays) : 7;
  const fixedFeeCountedOnceUsd = fee; // same subscription is one economic scope, not multiplied by devices
  const alts = Array.isArray(input?.alternatives) ? input.alternatives : [];
  const observedAlts = alts.filter((a) => a && a.observed === true);
  const modeledAlts = alts.filter((a) => a && a.observed !== true && a.modeledCostUsd !== null && a.modeledCostUsd !== undefined);
  const requiredTasks = input?.requiredTasks ?? input?.subscriptionTasks ?? null;
  let substitutionStatus = "UNKNOWN_NO_OBSERVED_ALTERNATIVE";
  let jobsMissingFinalDeadline: number | null = null;
  let qualityPreserved: boolean | null = null;
  let capacityPreserved: boolean | null = null;
  let observedAlternativePaidCostUsd: number | null = null;
  let avoidedExtraPaidCostUsd: number | null = null;
  if (observedAlts.length > 0) {
    substitutionStatus = "OBSERVED";
    const rateSuccess = observedAlts.map((a) => a.successRate).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    const rateDeadline = observedAlts.map((a) => a.deadlineMetRate).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    const served = observedAlts.map((a) => a.tasksServed).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    qualityPreserved = rateSuccess.length === observedAlts.length ? rateSuccess.every((r) => r >= 0.99) : null;
    capacityPreserved = served.length === observedAlts.length && requiredTasks !== null ? served.reduce((a, b) => a + b, 0) >= requiredTasks : null;
    if (rateDeadline.length === observedAlts.length && requiredTasks !== null) {
      // If any observed alternative cannot meet deadlines for the same required tasks, count missed final-delivery jobs.
      jobsMissingFinalDeadline = observedAlts.reduce((missed, a) => missed + Math.max(0, Math.round((requiredTasks * (1 - Number(a.deadlineMetRate ?? 0))))), 0);
    }
    const verified = observedAlts.map((a) => a.verifiedPaidCostUsd).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (verified.length === observedAlts.length) {
      observedAlternativePaidCostUsd = Number(verified.reduce((a, b) => a + b, 0).toFixed(8));
      avoidedExtraPaidCostUsd = observedAlternativePaidCostUsd;
    }
  }
  const avoidedExceedsFixedFee = substitutionStatus === "OBSERVED" && qualityPreserved === true && capacityPreserved === true && avoidedExtraPaidCostUsd !== null ? avoidedExtraPaidCostUsd > fixedFeeCountedOnceUsd : null;
  return {
    schema: "tv4.subscriptionContribution.v1", ok: true, fixedSubscriptionUsd: fixedFeeCountedOnceUsd,
    devicesUsingSubscription: devices, deviceMultiplierAppliedToFixedFee: false, fixedFeeCountedOnce: true,
    windowDays: days, fixedFeeAllocationNote: "same subscription used by two computers is one fixed fee; per-device split not fabricated",
    subscriptionTasks: input.subscriptionTasks ?? null, substitutionStatus,
    observedAlternativeCount: observedAlts.length, modeledOnlyAlternativeCount: modeledAlts.length,
    qualityPreserved, capacityPreserved, jobsMissingFinalDeadline,
    observedAlternativePaidCostUsd, avoidedExtraPaidCostUsd,
    avoidedExtraPaidCostExceedsFixedSubscription: avoidedExceedsFixedFee,
    modeledAlternativeCostsUsd: modeledAlts.map((a) => Number(a.modeledCostUsd)),
    modeledAlternativeLabel: modeledAlts.length ? "MODELED_PROXY_NOT_BILLING" : null,
    unusedFreeAllowanceCountedAsCashSaving: false,
    unobservedSubstitution: "UNKNOWN",
    automaticSubscriptionAction: false,
    note: "No subscription action; estimates require observed alternative route data; actual billing remains UNKNOWN",
  };
}