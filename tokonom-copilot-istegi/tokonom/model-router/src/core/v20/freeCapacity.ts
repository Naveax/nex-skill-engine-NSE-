/**
 * V20 WP851/WP861-WP870/WP887: verified pricing helpers + free-capacity classification.
 * Pricing is from official DeepSeek docs retrieved 2026-12-24 (api-docs.deepseek.com/quick_start/pricing).
 * Model name is not trusted: free capacity is classified by verified catalog price fields only.
 * Unknown prices/tokens never become zero; actual billing is never inferred.
 */

export const DEEPSEEK_PRICING = {
  modelId: "deepseek-flash",
  modelVersion: "DeepSeek-V4.1-Flash-1214",
  currency: "USD",
  unit: "per 1M tokens",
  sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/",
  retrievedAt: "2026-12-24",
  effectiveNote: "Model version updated 2026-12-14; pricing unchanged per official changelog/pricing page. Prices may change; verify before paid use.",
  offPeak: { cacheHitPerMillionUsd: 0.003, cacheMissPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  peak: { cacheHitPerMillionUsd: 0.006, cacheMissPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
  peakHours: { utc: "01:00-04:00 and 06:00-10:00", days: "Monday-Friday", exclusions: "Chinese public holidays (calendar not embedded; caller must treat holiday edge as unknown)", allOtherHours: "off-peak including weekends and full Chinese public holidays" },
  batchApi: "NOT_DOCUMENTED",
  exportApi: "NOT_DOCUMENTED (per-request usage + /user/balance documented; no usage/invoice export endpoint documented)",
  contextCaching: { enabledByDefault: true, usageFields: ["prompt_cache_hit_tokens", "prompt_cache_miss_tokens"], bestEffort: true, sourceUrl: "https://api-docs.deepseek.com/guides/kv_cache/" },
  legacyRepoProxyConstants: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cacheReadPerMillionUsd: 0.003 },
} as const;

export interface OfficialPricingSnapshot {
  modelId: string; modelVersion: string; currency: "USD"; unit: "per 1M tokens"; sourceUrl: string; retrievedAt: string;
  period: "off-peak" | "peak"; rates: { cacheHitPerMillionUsd: number; cacheMissPerMillionUsd: number; outputPerMillionUsd: number };
  holidayCalendarEvaluated: false; batchApi: string;
}

/** Deterministic peak/off-peak window (UTC Mon-Fri 01:00-04:00, 06:00-10:00); excludes weekends; CN holidays UNKNOWN. */
export function deepseekPeriodAt(timestampMs: number): { period: "off-peak" | "peak"; holidayEdgeUnknown: true; utc: string; weekday: string } {
  const d = new Date(timestampMs); const day = d.getUTCDay(); const hour = d.getUTCHours();
  const weekdayName = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day] ?? "Unknown";
  const isWeekday = day >= 1 && day <= 5; const inPeakWindow = hour >= 1 && hour < 4 || hour >= 6 && hour < 10;
  return { period: isWeekday && inPeakWindow ? "peak" : "off-peak", holidayEdgeUnknown: true, utc: d.toISOString(), weekday: weekdayName };
}

export function deepseekPricingAt(timestampMs: number): OfficialPricingSnapshot {
  const p = deepseekPeriodAt(timestampMs);
  return { modelId: DEEPSEEK_PRICING.modelId, modelVersion: DEEPSEEK_PRICING.modelVersion, currency: "USD", unit: DEEPSEEK_PRICING.unit, sourceUrl: DEEPSEEK_PRICING.sourceUrl, retrievedAt: DEEPSEEK_PRICING.retrievedAt, period: p.period, rates: { ...(p.period === "peak" ? DEEPSEEK_PRICING.peak : DEEPSEEK_PRICING.offPeak) }, holidayCalendarEvaluated: false, batchApi: DEEPSEEK_PRICING.batchApi };
}

export interface DeepSeekCostInput { cacheHitTokens?: number | null; cacheMissTokens?: number | null; outputTokens?: number | null; timestampMs?: number; period?: "off-peak" | "peak" }

export function estimateDeepSeekCostUsd(input: DeepSeekCostInput): { usd: number | null; status: "MODELED_PROXY" | "UNKNOWN"; period: "off-peak" | "peak" | null; rates: { cacheHitPerMillionUsd: number; cacheMissPerMillionUsd: number; outputPerMillionUsd: number } | null; reason: string } {
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!valid(input.cacheHitTokens) || !valid(input.cacheMissTokens) || !valid(input.outputTokens)) return { usd: null, status: "UNKNOWN", period: null, rates: null, reason: "token counts unknown; unknown is never treated as zero" };
  const snap = input.period ? { ...deepseekPricingAt(input.timestampMs ?? Date.now()), period: input.period, rates: input.period === "peak" ? { ...DEEPSEEK_PRICING.peak } : { ...DEEPSEEK_PRICING.offPeak } } : deepseekPricingAt(input.timestampMs ?? Date.now());
  const usd = (input.cacheHitTokens * snap.rates.cacheHitPerMillionUsd + input.cacheMissTokens * snap.rates.cacheMissPerMillionUsd + input.outputTokens * snap.rates.outputPerMillionUsd) / 1_000_000;
  return { usd: Number(usd.toFixed(10)), status: "MODELED_PROXY", period: snap.period, rates: snap.rates, reason: `official list price ${snap.period} (${DEEPSEEK_PRICING.sourceUrl}); not actual billing` };
}

export interface CatalogModelLike {
  providerId?: string; actualModelId?: string; modelId?: string; enabled?: boolean; availability?: string;
  pricing?: { inputPerMillion?: number | null; outputPerMillion?: number | null; cacheReadPerMillion?: number | null; source?: string } | null;
}
export interface FreeCapacityModel { providerId: string; modelId: string; pricing: { inputPerMillion: number | null; outputPerMillion: number | null; cacheReadPerMillion: number | null; source: string } | null; tags: string[] }
export interface FreeCapacityReport {
  schema: "v20.freeCapacityReport.v1"; generatedAt: number; pricingBasis: "verified_catalog_price_fields_only";
  totalModels: number; verifiedFreeModels: FreeCapacityModel[]; paidPricedModels: FreeCapacityModel[]; unknownPricedModels: FreeCapacityModel[];
  providers: Array<{ providerId: string; freeModels: number; paidModels: number; unknownModels: number }>;
  capacityLimits: { rpm: "UNKNOWN"; tpm: "UNKNOWN"; dailyQuota: "UNKNOWN"; monthlyQuota: "UNKNOWN"; concurrency: "UNKNOWN"; resetTime: "UNKNOWN"; note: string };
  sustainableCapacity: "NOT_MEASURED"; note: string;
}

function normPricing(m: CatalogModelLike): FreeCapacityModel["pricing"] {
  const p = m.pricing; if (!p) return null;
  return { inputPerMillion: typeof p.inputPerMillion === "number" ? p.inputPerMillion : null, outputPerMillion: typeof p.outputPerMillion === "number" ? p.outputPerMillion : null, cacheReadPerMillion: typeof p.cacheReadPerMillion === "number" ? p.cacheReadPerMillion : null, source: String(p.source ?? "unknown") };
}

/** Classifies free models by verified zero price fields (same rule as gateway isZeroPricedModel). */
export function analyzeFreeCapacity(models: CatalogModelLike[], now = Date.now()): FreeCapacityReport {
  const free: FreeCapacityModel[] = []; const paid: FreeCapacityModel[] = []; const unknown: FreeCapacityModel[] = [];
  const byProvider = new Map<string, { providerId: string; freeModels: number; paidModels: number; unknownModels: number }>();
  for (const raw of models) {
    const providerId = String(raw.providerId ?? "unknown"); const modelId = String(raw.actualModelId ?? raw.modelId ?? "unknown"); const pricing = normPricing(raw);
    const entry: FreeCapacityModel = { providerId, modelId, pricing, tags: raw.enabled === false ? ["disabled"] : [] };
    if (!byProvider.has(providerId)) byProvider.set(providerId, { providerId, freeModels: 0, paidModels: 0, unknownModels: 0 });
    const bp = byProvider.get(providerId)!;
    const srcKnown = pricing !== null && pricing.source !== "unknown" && pricing.inputPerMillion !== null && pricing.outputPerMillion !== null;
    const zero = srcKnown && pricing!.inputPerMillion === 0 && pricing!.outputPerMillion === 0 && (pricing!.cacheReadPerMillion === null || pricing!.cacheReadPerMillion === 0);
    if (zero) { free.push(entry); bp.freeModels++; }
    else if (srcKnown && ((pricing!.inputPerMillion ?? 0) > 0 || (pricing!.outputPerMillion ?? 0) > 0 || (pricing!.cacheReadPerMillion ?? 0) > 0)) { paid.push(entry); bp.paidModels++; }
    else { unknown.push(entry); bp.unknownModels++; }
  }
  return {
    schema: "v20.freeCapacityReport.v1", generatedAt: now, pricingBasis: "verified_catalog_price_fields_only", totalModels: models.length,
    verifiedFreeModels: free, paidPricedModels: paid, unknownPricedModels: unknown, providers: Array.from(byProvider.values()).sort((a, b) => a.providerId.localeCompare(b.providerId)),
    capacityLimits: { rpm: "UNKNOWN", tpm: "UNKNOWN", dailyQuota: "UNKNOWN", monthlyQuota: "UNKNOWN", concurrency: "UNKNOWN", resetTime: "UNKNOWN", note: "provider rate/quota limits were not exposed by the catalog; no sustainable capacity or unlimited claim" },
    sustainableCapacity: "NOT_MEASURED",
    note: "Model name/flags are never trusted as price; zero-cost requires verified catalog input/output/cacheRead=0. Presence of free models does not prove sufficient capacity for a $1,100/month workload.",
  };
}

export const MONTHLY_COST_TARGETS = [
  { tier: "alpha", usd: 100 }, { tier: "beta", usd: 50 }, { tier: "stable", usd: 10 }, { tier: "advanced", usd: 5 }, { tier: "ultimate", usd: 1 },
  { tier: "intermediate_25", usd: 25 }, { tier: "intermediate_0_50", usd: 0.5 }, { tier: "intermediate_0_10", usd: 0.10 },
] as const;

export function projectedMonthlyFromReduction(reportedMonthlyUsd: number, reductionPct: number): { projectedMonthlyUsd: number | null; status: "MODELED_PROXY" | "UNKNOWN"; note: string } {
  if (!Number.isFinite(reportedMonthlyUsd) || reportedMonthlyUsd < 0 || !Number.isFinite(reductionPct) || reductionPct < 0 || reductionPct > 100) return { projectedMonthlyUsd: null, status: "UNKNOWN", note: "reported baseline/reduction invalid" };
  return { projectedMonthlyUsd: Number((reportedMonthlyUsd * (1 - reductionPct / 100)).toFixed(4)), status: "MODELED_PROXY", note: "linear projection from reported monthly baseline (not verified invoice) and measured token-reduction share; NOT actual billing" };
}

export function evaluateMonthlyTargets(projectedMonthlyUsd: number | null): Array<{ tier: string; targetUsd: number; status: "NOT_MEASURED" | "MODELED_PROXY_UNDER_TARGET" | "MODELED_PROXY_ABOVE_TARGET"; actualBillingStatus: "NOT_MEASURED" }> {
  return MONTHLY_COST_TARGETS.map((t) => ({ tier: t.tier, targetUsd: t.usd, status: projectedMonthlyUsd === null ? "NOT_MEASURED" : projectedMonthlyUsd < t.usd ? "MODELED_PROXY_UNDER_TARGET" : "MODELED_PROXY_ABOVE_TARGET", actualBillingStatus: "NOT_MEASURED" }));
}
