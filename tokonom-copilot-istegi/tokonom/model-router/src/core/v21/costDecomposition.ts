/**
 * V21 WP893/WP914: actual cost component decomposition and billing/quality reconciliation.
 * Never invents token distribution or cost split: missing/empty data yields NOT_MEASURED / UNKNOWN.
 * Actual billed API cost, list-price proxy, subscription fixed cost and local operating cost are
 * kept strictly separate.
 */

export const COST_COMPONENTS = ["cacheHitInput", "cacheMissInput", "output", "reasoning", "retry", "repair", "verification", "agentCommunication", "toolRelated"] as const;
export type CostComponent = (typeof COST_COMPONENTS)[number];

export interface UsageCostRecord {
  id: string; timestamp: string | number; provider?: string; model?: string; taskId?: string;
  cacheHitTokens?: number | null; cacheMissTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null;
  retryTokens?: number | null; repairTokens?: number | null; verificationTokens?: number | null; agentCommunicationTokens?: number | null; toolTokens?: number | null;
  componentCostUsd?: Partial<Record<CostComponent, number | null>> | null;
  billedCostUsd?: number | null; listPriceProxyUsd?: number | null; subscriptionCostUsd?: number | null; localOperatingCostUsd?: number | null;
  completed?: boolean; verifiedSuccess?: boolean; failed?: boolean; deferred?: boolean; humanIntervention?: boolean;
  executionPath?: "paid" | "free" | "local" | "zero_call" | "unknown";
}

export interface CostDecompositionResult {
  schema: "v21.costDecomposition.v1"; status: "MEASURED_ACTUAL_COMPONENT_COST" | "ACTUAL_TOTAL_ONLY_COMPONENT_BREAKDOWN_UNKNOWN" | "TOKEN_AND_PROXY_ONLY" | "NOT_MEASURED";
  recordCount: number; tokenCounts: Record<"cacheHitInput" | "cacheMissInput" | "output" | "reasoning" | "retry" | "repair" | "verification" | "agentCommunication" | "toolRelated", number | null> | null;
  componentsUsd: Record<CostComponent, number | null> | null; largestCostComponent: { component: CostComponent; usd: number; sharePct: number } | null;
  actualBilledTotalUsd: number | null; listPriceProxyTotalUsd: number | null; note: string;
}

function fn(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v) && v >= 0; }
function sumField(records: UsageCostRecord[], field: keyof UsageCostRecord): number | null { const vals = records.map((r) => (r as any)[field]).filter((v) => v !== undefined && v !== null); if (vals.length === 0) return null; if (!vals.every(fn)) return null; return Number(vals.reduce((a: number, b: number) => a + b, 0).toFixed(6)); }

export function decomposeActualCosts(records: UsageCostRecord[]): CostDecompositionResult {
  const emptyTokens = Object.fromEntries(COST_COMPONENTS.map((c) => [c, null])) as unknown as NonNullable<CostDecompositionResult["tokenCounts"]>;
  if (!Array.isArray(records) || records.length === 0) return { schema: "v21.costDecomposition.v1", status: "NOT_MEASURED", recordCount: 0, tokenCounts: null, componentsUsd: null, largestCostComponent: null, actualBilledTotalUsd: null, listPriceProxyTotalUsd: null, note: "no usage/billing records provided; token distribution and cost components NOT_MEASURED (not fabricated)" };
  const tokenFields: Array<[keyof UsageCostRecord, keyof NonNullable<CostDecompositionResult["tokenCounts"]>]> = [["cacheHitTokens", "cacheHitInput"], ["cacheMissTokens", "cacheMissInput"], ["outputTokens", "output"], ["reasoningTokens", "reasoning"], ["retryTokens", "retry"], ["repairTokens", "repair"], ["verificationTokens", "verification"], ["agentCommunicationTokens", "agentCommunication"], ["toolTokens", "toolRelated"]];
  const tokens = { ...emptyTokens };
  for (const [src, dst] of tokenFields) { const s = sumField(records, src); (tokens as any)[dst] = s; }
  const billedVals = records.map((r) => r.billedCostUsd).filter((v) => v !== undefined && v !== null);
  const actualTotal = billedVals.length === records.length && billedVals.every(fn) ? Number(billedVals.reduce((a: number, b: number) => a + b, 0).toFixed(6)) : null;
  const proxyVals = records.map((r) => r.listPriceProxyUsd).filter((v) => v !== undefined && v !== null);
  const proxyTotal = proxyVals.length > 0 && proxyVals.every(fn) ? Number(proxyVals.reduce((a: number, b: number) => a + b, 0).toFixed(6)) : null;
  const allHaveComponents = records.every((r) => r.componentCostUsd && COST_COMPONENTS.every((c) => fn(r.componentCostUsd![c])));
  if (allHaveComponents) {
    const comps = Object.fromEntries(COST_COMPONENTS.map((c) => [c, Number(records.reduce((a, r) => a + Number(r.componentCostUsd![c]), 0).toFixed(6))])) as unknown as Record<CostComponent, number>;
    const total = Object.values(comps).reduce((a, b) => a + b, 0); let largest: CostComponent = "cacheMissInput";
    for (const c of COST_COMPONENTS) if (comps[c] > comps[largest]) largest = c;
    return { schema: "v21.costDecomposition.v1", status: "MEASURED_ACTUAL_COMPONENT_COST", recordCount: records.length, tokenCounts: tokens, componentsUsd: comps, largestCostComponent: { component: largest, usd: comps[largest], sharePct: total > 0 ? Number(((comps[largest] / total) * 100).toFixed(2)) : 0 }, actualBilledTotalUsd: actualTotal, listPriceProxyTotalUsd: proxyTotal, note: "componentCostUsd summed as provided; actual/lisk proxies kept separate" };
  }
  if (actualTotal !== null) return { schema: "v21.costDecomposition.v1", status: "ACTUAL_TOTAL_ONLY_COMPONENT_BREAKDOWN_UNKNOWN", recordCount: records.length, tokenCounts: tokens, componentsUsd: null, largestCostComponent: null, actualBilledTotalUsd: actualTotal, listPriceProxyTotalUsd: proxyTotal, note: "actual billed total available but provider/usage did not supply per-component billed cost breakdown; largest component NOT_MEASURED (not fabricated)" };
  return { schema: "v21.costDecomposition.v1", status: "TOKEN_AND_PROXY_ONLY", recordCount: records.length, tokenCounts: tokens, componentsUsd: null, largestCostComponent: null, actualBilledTotalUsd: null, listPriceProxyTotalUsd: proxyTotal, note: "token totals/proxy only; actual component cost split NOT_MEASURED" };
}

export interface BillingQualityReconciliation {
  schema: "v21.billingQualityReconciliation.v1"; status: "MEASURED_ACTUAL" | "PARTIAL" | "NOT_MEASURED";
  records: number; completedTasks: number | null; verifiedSuccessfulTasks: number | null; failedTasks: number | null; deferredTasks: number | null; humanInterventions: number | null;
  actualPaidApiCostUsd: number | null; listPriceProxyUsd: number | null; subscriptionFixedCostUsd: number | null; localOperatingCostUsd: number | null;
  costPerVerifiedSuccessActualApiUsd: number | null; costPerVerifiedSuccessListProxyUsd: number | null; paidFallbackRatePct: number | null; zeroCallRatePct: number | null; freeExecutionRatePct: number | null; cacheHitRatePct: number | null;
  note: string;
}
function countBool(records: UsageCostRecord[], field: keyof UsageCostRecord): number | null { if (!records.every((r) => typeof (r as any)[field] === "boolean")) return null; return records.filter((r) => (r as any)[field] === true).length; }
function totalSep(records: UsageCostRecord[], field: "billedCostUsd" | "listPriceProxyUsd" | "subscriptionCostUsd" | "localOperatingCostUsd"): number | null { const vals = records.map((r) => r[field]); if (vals.some((v) => v === undefined || v === null) || !vals.every(fn)) return null; return Number(vals.reduce((a: number, b: number) => a + (b as number), 0).toFixed(6)); }

export function reconcileBillingAndQuality(records: UsageCostRecord[]): BillingQualityReconciliation {
  const base: BillingQualityReconciliation = { schema: "v21.billingQualityReconciliation.v1", status: "NOT_MEASURED", records: 0, completedTasks: null, verifiedSuccessfulTasks: null, failedTasks: null, deferredTasks: null, humanInterventions: null, actualPaidApiCostUsd: null, listPriceProxyUsd: null, subscriptionFixedCostUsd: null, localOperatingCostUsd: null, costPerVerifiedSuccessActualApiUsd: null, costPerVerifiedSuccessListProxyUsd: null, paidFallbackRatePct: null, zeroCallRatePct: null, freeExecutionRatePct: null, cacheHitRatePct: null, note: "no records; actual billing/quality metrics NOT_MEASURED" };
  if (!Array.isArray(records) || records.length === 0) return base;
  const completed = countBool(records, "completed"); const verified = countBool(records, "verifiedSuccess"); const failed = countBool(records, "failed"); const deferred = countBool(records, "deferred"); const human = countBool(records, "humanIntervention");
  const actual = totalSep(records, "billedCostUsd"); const proxy = totalSep(records, "listPriceProxyUsd"); const sub = totalSep(records, "subscriptionCostUsd"); const local = totalSep(records, "localOperatingCostUsd");
  const paths = records.map((r) => r.executionPath ?? "unknown"); const pathKnown = paths.every((p) => p !== "unknown");
  const hit = sumField(records, "cacheHitTokens"); const miss = sumField(records, "cacheMissTokens");
  return {
    ...base, status: actual !== null && verified !== null ? "MEASURED_ACTUAL" : "PARTIAL", records: records.length, completedTasks: completed, verifiedSuccessfulTasks: verified, failedTasks: failed, deferredTasks: deferred, humanInterventions: human,
    actualPaidApiCostUsd: actual, listPriceProxyUsd: proxy, subscriptionFixedCostUsd: sub, localOperatingCostUsd: local,
    costPerVerifiedSuccessActualApiUsd: actual !== null && verified !== null && verified > 0 ? Number((actual / verified).toFixed(8)) : null,
    costPerVerifiedSuccessListProxyUsd: proxy !== null && verified !== null && verified > 0 ? Number((proxy / verified).toFixed(8)) : null,
    paidFallbackRatePct: pathKnown ? Number(((paths.filter((p) => p === "paid").length / records.length) * 100).toFixed(2)) : null,
    zeroCallRatePct: pathKnown ? Number(((paths.filter((p) => p === "zero_call").length / records.length) * 100).toFixed(2)) : null,
    freeExecutionRatePct: pathKnown ? Number(((paths.filter((p) => p === "free" || p === "local" || p === "zero_call").length / records.length) * 100).toFixed(2)) : null,
    cacheHitRatePct: hit !== null && miss !== null && hit + miss > 0 ? Number(((hit / (hit + miss)) * 100).toFixed(2)) : null,
    note: "actual paid API cost, list-price proxy, subscription fixed cost and local operating cost are kept separate; cost per verified success uses actual only when available; no monthly projection treated as invoice.",
  };
}
