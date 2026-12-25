/**
 * V22 WP935-WP938: NEX MultiChat cost accounting and paid-API displacement metrics.
 * Strictly separates incremental paid API cost, existing subscription, additional subscription,
 * estimated browser token usage, actual provider usage and local resource cost. A browser task is
 * NEVER automatically counted as an equivalent paid API saving; displacement requires an equivalent
 * verified workload baseline with actual/equivalent dollar cost.
 */
export type NotMeasured = "NOT_MEASURED";
export interface NexCallAccountingInput {
  requestId: string; provider: string; model: string; browserModel: boolean; startedAt: number; wallMs: number; verifiedSuccess: boolean;
  usageEstimated?: boolean | null; estimatedPromptTokens?: number | null; estimatedCompletionTokens?: number | null;
  actualProviderUsageAvailable?: boolean; actualPromptTokens?: number | null; actualCompletionTokens?: number | null;
  incrementalPaidApiCostUsd?: number; additionalSubscriptionCostUsd?: number | null; localResourceCostUsd?: number | null;
  cancellation?: "none" | "cancelled" | "timeout" | "uncertain";
}
export interface NexCallAccounting {
  requestId: string; provider: string; model: string; browserModel: boolean; verifiedSuccess: boolean; wallMs: number; cancellation: string;
  incrementalPaidApiCostUsd: number; existingSubscriptionCost: NotMeasured | number; additionalSubscriptionCost: NotMeasured | number; localResourceCost: NotMeasured | number;
  estimatedBrowserTokenUsage: { promptTokens: number | null; completionTokens: number | null; estimated: boolean | null };
  actualProviderUsage: { available: boolean; promptTokens: number | null; completionTokens: number | null };
  browserRequestEqualsPaidApiSaving: false; note: string;
}
const validNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
export function accountNexCall(input: NexCallAccountingInput): NexCallAccounting {
  const actualAvailable = input.actualProviderUsageAvailable === true && validNum(input.actualPromptTokens ?? null) && validNum(input.actualCompletionTokens ?? null);
  return {
    requestId: input.requestId, provider: input.provider, model: input.model, browserModel: input.browserModel, verifiedSuccess: input.verifiedSuccess, wallMs: Math.max(0, input.wallMs), cancellation: input.cancellation ?? "none",
    incrementalPaidApiCostUsd: validNum(input.incrementalPaidApiCostUsd) ? input.incrementalPaidApiCostUsd : 0,
    existingSubscriptionCost: "NOT_MEASURED",
    additionalSubscriptionCost: validNum(input.additionalSubscriptionCostUsd ?? null) ? input.additionalSubscriptionCostUsd! : "NOT_MEASURED",
    localResourceCost: validNum(input.localResourceCostUsd ?? null) ? input.localResourceCostUsd! : "NOT_MEASURED",
    estimatedBrowserTokenUsage: { promptTokens: validNum(input.estimatedPromptTokens ?? null) ? input.estimatedPromptTokens! : null, completionTokens: validNum(input.estimatedCompletionTokens ?? null) ? input.estimatedCompletionTokens! : null, estimated: input.usageEstimated === true ? true : input.usageEstimated === false ? false : null },
    actualProviderUsage: { available: actualAvailable, promptTokens: actualAvailable ? input.actualPromptTokens! : null, completionTokens: actualAvailable ? input.actualCompletionTokens! : null },
    browserRequestEqualsPaidApiSaving: false,
    note: "NEX browser request is not automatically equivalent to paid API saving; subscription/local costs may be NOT_MEASURED; estimated browser usage is not actual provider usage.",
  };
}
export interface NexCostSummary { schema: "v22.nexCostSummary.v1"; calls: number; verifiedSuccessfulTasks: number; failedOrCancelled: number; incrementalPaidApiCostUsd: number; existingSubscriptionCost: NotMeasured; additionalSubscriptionCost: NotMeasured; localResourceCost: NotMeasured; estimatedBrowserPromptTokens: number | null; estimatedBrowserCompletionTokens: number | null; actualProviderUsageAvailable: boolean; paidApiSavingsClaimedUsd: null; note: string }
export function summarizeNexCost(entries: NexCallAccounting[]): NexCostSummary {
  const estPrompt = entries.map((e) => e.estimatedBrowserTokenUsage.promptTokens).filter(validNum); const estComp = entries.map((e) => e.estimatedBrowserTokenUsage.completionTokens).filter(validNum);
  return {
    schema: "v22.nexCostSummary.v1", calls: entries.length, verifiedSuccessfulTasks: entries.filter((e) => e.verifiedSuccess).length, failedOrCancelled: entries.filter((e) => !e.verifiedSuccess || e.cancellation !== "none").length,
    incrementalPaidApiCostUsd: Number(entries.reduce((a, e) => a + e.incrementalPaidApiCostUsd, 0).toFixed(8)), existingSubscriptionCost: "NOT_MEASURED", additionalSubscriptionCost: "NOT_MEASURED", localResourceCost: "NOT_MEASURED",
    estimatedBrowserPromptTokens: estPrompt.length ? estPrompt.reduce((a, b) => a + b, 0) : null, estimatedBrowserCompletionTokens: estComp.length ? estComp.reduce((a, b) => a + b, 0) : null,
    actualProviderUsageAvailable: entries.some((e) => e.actualProviderUsage.available),
    paidApiSavingsClaimedUsd: null, note: "Only incremental paid API cost is directly observable (0 for NEX browser calls); subscription/local costs and actual provider token usage NOT_MEASURED; no paid API savings claimed without equivalent baseline.",
  };
}

export const DISPLACEMENT_TARGET_LADDER_PCT = [50, 75, 90, 95, 98, 99, 99.5, 99.9] as const;
export interface DisplacementBenchmarkInput {
  baselineKind?: "direct_deepseek_api_paid" | "other"; baselineEquivalentWorkloadFrozen?: boolean; baselineVerified?: boolean;
  baselinePaidApiCalls?: number | null; baselinePaidApiCostUsd?: number | null; baselineCompletedTasks?: number | null;
  nexCompletedVerifiedTasks?: number | null; nexPaidApiCalls?: number | null; nexActualPaidApiCostUsd?: number | null; nexAdditionalCostUsd?: number | null;
  actualBillingAvailable?: boolean;
}
export interface DisplacementTarget { targetPct: number; requestDisplacementPct: number | null; requestStatus: string; dollarDisplacementPct: number | null; dollarStatus: string }
export interface DisplacementReport {
  schema: "v22.displacementReport.v1"; status: "MEASURED_EQUIVALENT" | "NOT_MEASURED" | "BLOCKED";
  reason: string; requestDisplacement: { status: string; baselineRequests: number | null; observedRequests: number | null; displacementPct: number | null };
  dollarDisplacement: { status: string; baselineEquivalentCostUsd: number | null; observedActualPaidApiCostUsd: number | null; displacementPct: number | null };
  targets: DisplacementTarget[]; requestVsDollarSeparated: true; note: string;
}
export function buildDisplacementReport(input: DisplacementBenchmarkInput): DisplacementReport {
  const notMeasuredReason = input.baselineEquivalentWorkloadFrozen !== true || input.baselineVerified !== true || !validNum(input.baselinePaidApiCostUsd ?? null) || input.baselinePaidApiCostUsd === 0 || !input.actualBillingAvailable
    ? "baseline equivalent workload frozen/verified, baseline paid cost, and actual billing evidence required (no unauthorized paid baseline); request count and dollar cost displacement are NOT_MEASURED"
    : "equivalent workload baseline available";
  const measured = notMeasuredReason === "equivalent workload baseline available" && validNum(input.baselinePaidApiCalls ?? null) && validNum(input.nexPaidApiCalls ?? null) && validNum(input.nexActualPaidApiCostUsd ?? null) && validNum(input.nexCompletedVerifiedTasks ?? null) && input.nexCompletedVerifiedTasks === input.baselineCompletedTasks;
  if (!measured) {
    return {
      schema: "v22.displacementReport.v1", status: input.baselineEquivalentWorkloadFrozen || input.baselinePaidApiCostUsd ? "BLOCKED" : "NOT_MEASURED", reason: notMeasuredReason,
      requestDisplacement: { status: "NOT_MEASURED", baselineRequests: null, observedRequests: null, displacementPct: null },
      dollarDisplacement: { status: "NOT_MEASURED", baselineEquivalentCostUsd: null, observedActualPaidApiCostUsd: null, displacementPct: null },
      targets: DISPLACEMENT_TARGET_LADDER_PCT.map((t) => ({ targetPct: t, requestDisplacementPct: null, requestStatus: "NOT_MEASURED", dollarDisplacementPct: null, dollarStatus: "NOT_MEASURED" })),
      requestVsDollarSeparated: true, note: "A browser request is not automatically an avoided paid API call; both metrics remain NOT_MEASURED until an equivalent frozen verified workload + billing baseline exists.",
    };
  }
  const reqDisp = Number((((input.baselinePaidApiCalls! - input.nexPaidApiCalls!) / input.baselinePaidApiCalls!) * 100).toFixed(4));
  const dollarDisp = Number((((input.baselinePaidApiCostUsd! - input.nexActualPaidApiCostUsd!) / input.baselinePaidApiCostUsd!) * 100).toFixed(4));
  return {
    schema: "v22.displacementReport.v1", status: "MEASURED_EQUIVALENT", reason: measured ? "equivalent workload baseline + actual billing available" : "missing data",
    requestDisplacement: { status: "MEASURED", baselineRequests: input.baselinePaidApiCalls!, observedRequests: input.nexPaidApiCalls!, displacementPct: reqDisp },
    dollarDisplacement: { status: "MEASURED", baselineEquivalentCostUsd: input.baselinePaidApiCostUsd!, observedActualPaidApiCostUsd: input.nexActualPaidApiCostUsd!, displacementPct: dollarDisp },
    targets: DISPLACEMENT_TARGET_LADDER_PCT.map((t) => ({ targetPct: t, requestDisplacementPct: reqDisp, requestStatus: reqDisp >= t ? "MET" : "NOT_MET", dollarDisplacementPct: dollarDisp, dollarStatus: dollarDisp >= t ? "MET" : "NOT_MET" })),
    requestVsDollarSeparated: true, note: "Request count displacement and dollar cost displacement reported separately; both measured against verified equivalent frozen workload baseline.",
  };
}
