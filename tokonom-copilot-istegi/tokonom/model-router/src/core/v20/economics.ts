/**
 * V20 WP867/WP868/WP876/WP877: cost-aware routing expectation helpers, break-even analysis,
 * optimization compatibility classification. Pure accounting/proxy; never claims actual billing.
 */

export type MetricLabel = "MEASURED" | "MODELED_PROXY" | "PARTIAL" | "BLOCKED" | "NOT_MEASURED" | "FAILED";

export interface ExpectedTaskCostInput {
  cacheHitTokensPerAttempt: number; cacheMissTokensPerAttempt: number; outputTokensPerAttempt: number;
  pricing: { cacheHitPerMillionUsd: number; cacheMissPerMillionUsd: number; outputPerMillionUsd: number };
  expectedSuccessProb: number;
  expectedRepairCalls?: number;
  repairCostUsdPerCall?: number;
  verificationCostUsd?: number;
  localComputeCostUsd?: number;
  subscriptionFixedCostUsd?: number;
}
export interface ExpectedTaskCostResult {
  status: "MODELED_PROXY" | "UNKNOWN";
  expectedAttempts: number | null;
  perAttemptListCostUsd: number | null;
  incrementalApiCostUsd: number | null;
  repairCostUsd: number | null;
  verificationCostUsd: number | null;
  localComputeCostUsd: number | null;
  totalIncrementalCostUsd: number | null;
  subscriptionFixedCostUsd: number | null;
  actualBilling: "NOT_MEASURED";
  reason: string;
}

function fn(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v) && v >= 0; }

/**
 * Expected incremental cost = per-attempt API list cost * (1/pSuccess) + expected repair + verification + local compute.
 * Subscription fixed cost is reported separately and never merged into incremental API cost.
 */
export function expectedTaskCostUsd(input: ExpectedTaskCostInput): ExpectedTaskCostResult {
  const unknown = (reason: string): ExpectedTaskCostResult => ({ status: "UNKNOWN", expectedAttempts: null, perAttemptListCostUsd: null, incrementalApiCostUsd: null, repairCostUsd: null, verificationCostUsd: null, localComputeCostUsd: null, totalIncrementalCostUsd: null, subscriptionFixedCostUsd: null, actualBilling: "NOT_MEASURED", reason });
  if (!input || !input.pricing) return unknown("pricing missing");
  const p = input.pricing;
  if (!fn(p.cacheHitPerMillionUsd) || !fn(p.cacheMissPerMillionUsd) || !fn(p.outputPerMillionUsd)) return unknown("pricing unknown/invalid");
  if (!fn(input.cacheHitTokensPerAttempt) || !fn(input.cacheMissTokensPerAttempt) || !fn(input.outputTokensPerAttempt)) return unknown("token counts unknown");
  if (!fn(input.expectedSuccessProb) || input.expectedSuccessProb <= 0 || input.expectedSuccessProb > 1) return unknown("expectedSuccessProb must be in (0,1]");
  const repairCalls = input.expectedRepairCalls ?? 0; const repairPer = input.repairCostUsdPerCall ?? 0;
  const verification = input.verificationCostUsd ?? 0; const local = input.localComputeCostUsd ?? 0; const subscription = input.subscriptionFixedCostUsd ?? 0;
  if (!fn(repairCalls) || !fn(repairPer) || !fn(verification) || !fn(local) || !fn(subscription)) return unknown("cost component invalid");
  const attempts = 1 / input.expectedSuccessProb;
  const perAttempt = (input.cacheHitTokensPerAttempt * p.cacheHitPerMillionUsd + input.cacheMissTokensPerAttempt * p.cacheMissPerMillionUsd + input.outputTokensPerAttempt * p.outputPerMillionUsd) / 1_000_000;
  const api = perAttempt * attempts; const repair = repairCalls * repairPer;
  const total = api + repair + verification + local;
  return {
    status: "MODELED_PROXY", expectedAttempts: Number(attempts.toFixed(6)), perAttemptListCostUsd: Number(perAttempt.toFixed(10)),
    incrementalApiCostUsd: Number(api.toFixed(10)), repairCostUsd: Number(repair.toFixed(10)), verificationCostUsd: Number(verification.toFixed(10)),
    localComputeCostUsd: Number(local.toFixed(10)), totalIncrementalCostUsd: Number(total.toFixed(10)), subscriptionFixedCostUsd: Number(subscription.toFixed(10)),
    actualBilling: "NOT_MEASURED", reason: "list-price proxy accounting; subscription fixed cost separate; actual billing not measured",
  };
}

export function breakEvenMonths(implementationCostUsd: number, monthlyNetSavingUsd: number): { months: number | null; status: "MODELED_PROXY" | "UNKNOWN"; note: string } {
  if (!fn(implementationCostUsd) || !fn(monthlyNetSavingUsd)) return { months: null, status: "UNKNOWN", note: "implementation cost or monthly saving unknown" };
  if (monthlyNetSavingUsd <= 0) return { months: null, status: "MODELED_PROXY", note: "no positive monthly net saving; never breaks even" };
  return { months: Number((implementationCostUsd / monthlyNetSavingUsd).toFixed(4)), status: "MODELED_PROXY", note: "linear payback proxy; maintenance/resource costs must be included in net saving" };
}

export type OptimizationCategory = "compression" | "cache-prefix" | "retrieval" | "reasoning" | "verification" | "serialization" | "output-projection" | "routing" | "budget" | "tool-batching" | "observation-masking";
export type CompatibilityClass = "COMPLEMENTARY" | "OVERLAPPING" | "MUTUALLY_EXCLUSIVE" | "NEGATIVE_INTERACTION" | "UNKNOWN";
export interface OptimizationDescriptor { id: string; category: OptimizationCategory; modifiesCachedPrefix?: boolean | null }

/** WP876: conservative pairwise compatibility classification (never guesses compatibility). */
export function classifyOptimizationPair(a: OptimizationDescriptor, b: OptimizationDescriptor): { a: string; b: string; compatibility: CompatibilityClass; reason: string } {
  if (!a || !b || a.id === b.id) return { a: a?.id ?? "?", b: b?.id ?? "?", compatibility: "UNKNOWN", reason: "invalid/identical pair" };
  const cats = new Set([a.category, b.category]);
  if (a.category === "cache-prefix" && b.category === "compression" || b.category === "cache-prefix" && a.category === "compression") {
    const comp = a.category === "compression" ? a : b;
    if (comp.modifiesCachedPrefix === true) return { a: a.id, b: b.id, compatibility: "NEGATIVE_INTERACTION", reason: "compression modifies warm cached prefix and can destroy cache hits" };
    if (comp.modifiesCachedPrefix === false) return { a: a.id, b: b.id, compatibility: "COMPLEMENTARY", reason: "compression limited to uncached content preserves cached prefix" };
    return { a: a.id, b: b.id, compatibility: "UNKNOWN", reason: "compression cache-prefix effect not declared" };
  }
  if (a.category === "serialization" && b.category === "cache-prefix" || b.category === "serialization" && a.category === "cache-prefix") return { a: a.id, b: b.id, compatibility: "COMPLEMENTARY", reason: "stable serialization supports cache-prefix stability" };
  if (a.category === "output-projection" && b.category === "compression" || b.category === "output-projection" && a.category === "compression") return { a: a.id, b: b.id, compatibility: "OVERLAPPING", reason: "both reduce tool-output token footprint; measure combined ablation" };
  if (a.category === "retrieval" && (b.category === "compression" || b.category === "output-projection") || b.category === "retrieval" && (a.category === "compression" || a.category === "output-projection")) return { a: a.id, b: b.id, compatibility: "COMPLEMENTARY", reason: "retrieval and local output reduction operate on different layers" };
  if (a.category === "verification" && b.category === "reasoning" || b.category === "verification" && a.category === "reasoning") return { a: a.id, b: b.id, compatibility: "COMPLEMENTARY", reason: "cheaper deterministic verification preserves quality floor while reducing reasoning calls" };
  if (a.category === "budget" || b.category === "budget") return { a: a.id, b: b.id, compatibility: "COMPLEMENTARY", reason: "budget guard gates spend independently of token optimizers" };
  if (cats.size === 1) return { a: a.id, b: b.id, compatibility: "OVERLAPPING", reason: `same category (${a.category}); avoid duplicate production-path mechanisms` };
  return { a: a.id, b: b.id, compatibility: "UNKNOWN", reason: "interaction not established; measure with ablation before combining" };
}

export function buildPairwiseCompatibility(items: OptimizationDescriptor[]): Array<{ a: string; b: string; compatibility: CompatibilityClass; reason: string }> {
  const out: Array<{ a: string; b: string; compatibility: CompatibilityClass; reason: string }> = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) out.push(classifyOptimizationPair(items[i]!, items[j]!));
  return out;
}
