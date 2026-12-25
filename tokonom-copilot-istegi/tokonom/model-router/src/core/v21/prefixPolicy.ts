/**
 * V21 WP894-WP896: prefix stability auditor, prefix-safe compression policy and cache-affinity
 * routing guard. Reuses existing V20 stable serialization/cache decision + V9 cacheIntelligence.
 * No provider calls are made here; all dollar values are list-price proxies unless explicitly actual.
 */
import { stableHash, stableSerialize } from "../v20/stableSerialization.ts";
import { decideCacheStableCompression } from "../v20/contextOptimizer.ts";
import { estimateTokens } from "../compressionStore.ts";
import { cacheAwareSwitchDecision, type CachePricing } from "../cacheIntelligence.ts";

export type PrefixSegmentKind = "cached_prefix" | "dynamic_metadata" | "new_tool_output" | "one_time_retrieval" | "cold_document" | "user_message";
export interface PrefixVolatilityFinding { path: string; kind: "iso_timestamp" | "date" | "uuid" | "long_random_hex" | "dynamic_marker"; sample: string }

const VOLATILE_PATTERNS: Array<[PrefixVolatilityFinding["kind"], RegExp]> = [
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i],
  ["iso_timestamp", /\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/],
  ["date", /\b20\d\d-\d\d-\d\d\b/],
  ["long_random_hex", /\b[0-9a-f]{24,}\b/i],
  ["dynamic_marker", /\b(?:request[_-]?id|trace[_-]?id|timestamp|nonce|uuid|correlation[_-]?id)\s*[:=]\s*\S+/i],
];

function walkStrings(value: unknown, path: string, out: Array<{ path: string; text: string }>): void {
  if (typeof value === "string") { out.push({ path, text: value }); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => walkStrings(v, `${path}[${i}]`, out)); return; }
  if (value && typeof value === "object") { for (const [k, v] of Object.entries(value)) walkStrings(v, path ? `${path}.${k}` : k, out); }
}

export function auditPrefixStability(payload: { system?: string | null; tools?: unknown[]; history?: unknown[]; dynamicMetadata?: unknown }): {
  stable: boolean; findings: PrefixVolatilityFinding[]; stablePrefixHash: string; fullPayloadHash: string; stablePrefixBytes: number; dynamicMetadataExcludedFromPrefix: boolean; recommendations: string[];
} {
  const stableParts = { system: payload.system ?? null, tools: payload.tools ?? [], history: payload.history ?? [] };
  const strings: Array<{ path: string; text: string }> = []; walkStrings(stableParts, "", strings);
  const findings: PrefixVolatilityFinding[] = [];
  for (const { path, text } of strings) {
    for (const [kind, re] of VOLATILE_PATTERNS) {
      const m = text.match(re); if (m) findings.push({ path: path || "root", kind, sample: String(m[0]).slice(0, 32) });
    }
  }
  const stablePrefix = stableSerialize(stableParts); const fullPayload = stableSerialize({ ...stableParts, dynamicMetadata: payload.dynamicMetadata ?? null });
  const recommendations: string[] = [];
  if (findings.length) recommendations.push("Move volatile fields (timestamps/UUIDs/request ids) to trailing dynamic metadata, not into system/tools/history prefix.");
  recommendations.push("Serialize system/tools/history with stable key ordering (stableSerialize) and append history only.");
  if (payload.dynamicMetadata !== undefined) recommendations.push("Keep dynamicMetadata isolated after the cached prefix (V21 audit assumes excluded from stable prefix hash).");
  return { stable: findings.length === 0, findings, stablePrefixHash: stableHash(stableParts), fullPayloadHash: stableHash({ ...stableParts, dynamicMetadata: payload.dynamicMetadata ?? null }), stablePrefixBytes: Buffer.byteLength(stablePrefix, "utf8"), dynamicMetadataExcludedFromPrefix: true, recommendations };
}

/** Verify that history grew by append-only suffix (existing prefix units unchanged). */
export function verifyAppendOnlyPrefix(previous: unknown[], next: unknown[]): { appendOnly: boolean; preservedCount: number; mismatchIndex: number | null } {
  const n = Math.min(previous.length, next.length);
  for (let i = 0; i < n; i++) if (stableSerialize(previous[i]) !== stableSerialize(next[i])) return { appendOnly: false, preservedCount: i, mismatchIndex: i };
  return { appendOnly: next.length >= previous.length, preservedCount: n, mismatchIndex: null };
}

export interface PrefixCompressionInput {
  segment: PrefixSegmentKind; originalChars: number; savedChars: number; reversible: boolean; verifierPassed?: boolean | null;
  cachedPrefixTokens?: number; uncachedTokens?: number; remainingTurns?: number; pricing?: CachePricing | null;
  savedPrefixTokens?: number; savedUncachedTokens?: number;
}
export interface PrefixCompressionDecision {
  segment: PrefixSegmentKind; decision: "apply" | "apply_token_only" | "skip" | "reject_quality_guard" | "pricing_unknown";
  tokenSavingProxy: number; dollarSavingUsd: number | null; dollarSavingStatus: "MODELED_PROXY" | "UNKNOWN"; dollarBasis: string; reason: string;
}

export const SEGMENT_POLICIES: Record<PrefixSegmentKind, string> = {
  cached_prefix: "Never modify a warm cached prefix unless net list-price saving after cache loss is positive; otherwise keep prefix byte-stable.",
  dynamic_metadata: "Exclude volatile metadata from cached prefix; place at end/canonical dynamic block; never compress into prefix.",
  new_tool_output: "Compress/projection allowed with reversible reference or verifier; treat as uncached cold input.",
  one_time_retrieval: "Project/extract only needed fields with provenance reference; treat as uncached one-time input.",
  cold_document: "Deterministic compression/projection allowed if quality guard passes; savings are per-use, not cached-prefix claims.",
  user_message: "Do not alter user intent/requirements; only structural normalization if lossless and user-visible.",
};

export function evaluatePrefixSafeCompression(input: PrefixCompressionInput): PrefixCompressionDecision {
  const tokens = input.savedChars > 0 ? estimateTokens(input.savedChars) : 0;
  const base = { segment: input.segment, tokenSavingProxy: tokens, dollarBasis: "MODELED_PROXY (official list price, not billing)" };
  if (!input.reversible && input.verifierPassed !== true) return { ...base, decision: "reject_quality_guard", dollarSavingUsd: null, dollarSavingStatus: "UNKNOWN", reason: "no reversible original and no passed verifier; quality floor blocks compression" };
  if (input.segment === "dynamic_metadata") return { ...base, decision: "skip", dollarSavingUsd: 0, dollarSavingStatus: "MODELED_PROXY", reason: "dynamic metadata must be isolated outside cached prefix, not compressed into it" };
  if (input.savedChars <= 0) return { ...base, tokenSavingProxy: 0, decision: "skip", dollarSavingUsd: 0, dollarSavingStatus: "MODELED_PROXY", reason: "no token saving" };
  const p = input.pricing; const priceOk = !!p && Number.isFinite(p.inputPerMillionUsd) && p.inputPerMillionUsd >= 0 && Number.isFinite(p.cacheReadPerMillionUsd) && p.cacheReadPerMillionUsd >= 0;
  if (input.segment === "cached_prefix") {
    if (!priceOk) return { ...base, decision: "pricing_unknown", dollarSavingUsd: null, dollarSavingStatus: "UNKNOWN", reason: "cached prefix change requires known prompt+cache pricing; keep prefix stable" };
    const d = decideCacheStableCompression({ cachedPrefixTokens: input.cachedPrefixTokens ?? 0, uncachedTokens: input.uncachedTokens ?? 0, savedTokens: tokens, savedPrefixTokens: input.savedPrefixTokens, savedUncachedTokens: input.savedUncachedTokens, remainingTurns: input.remainingTurns ?? 1, pricing: p! });
    if (d.decision === "compress" && d.deltaUsd !== null && d.deltaUsd > 0) return { ...base, decision: "apply", dollarSavingUsd: d.deltaUsd, dollarSavingStatus: "MODELED_PROXY", reason: d.reason };
    return { ...base, decision: d.decision === "pricing_unknown" ? "pricing_unknown" : "skip", dollarSavingUsd: d.deltaUsd ?? null, dollarSavingStatus: d.decision === "pricing_unknown" ? "UNKNOWN" : "MODELED_PROXY", reason: d.reason };
  }
  if (!priceOk) return { ...base, decision: "apply_token_only", dollarSavingUsd: null, dollarSavingStatus: "UNKNOWN", reason: "pricing unknown: token-only reduction with reversible reference; no dollar claim" };
  const usd = (tokens * p!.inputPerMillionUsd) / 1_000_000;
  if (usd > 0) return { ...base, decision: "apply", dollarSavingUsd: Number(usd.toFixed(10)), dollarSavingStatus: "MODELED_PROXY", reason: `uncached ${input.segment} compression projected list-price saving $${usd} for this use` };
  return { ...base, decision: "apply_token_only", dollarSavingUsd: 0, dollarSavingStatus: "MODELED_PROXY", reason: "input list price is zero: token/quota reduction only, no dollar saving" };
}

export interface CacheAffinityRoutingInput {
  currentModel: string; candidateModel: string; currentPricing: CachePricing; candidatePricing?: CachePricing;
  warmPrefixTokens: number; remainingTurns: number; switchOverheadTokens?: number; expectedQualityGain: number; qualityThreshold?: number;
  securityConstraintOk: boolean; correctnessConstraintOk: boolean; hardBudgetOk: boolean;
}
export interface CacheAffinityRoutingDecision { route: "stay" | "switch" | "blocked_hard_constraint" | "unknown_pricing"; cacheLossUsd: number | null; estimatedCandidateCostDeltaUsd: number | null; qualityGain: number; reasons: string[] }

/** WP896: cache affinity can never override security/correctness/hard budget; nominal savings must beat cache loss. */
export function evaluateCacheAffinityRoute(input: CacheAffinityRoutingInput): CacheAffinityRoutingDecision {
  if (!input.securityConstraintOk || !input.correctnessConstraintOk || !input.hardBudgetOk) {
    const failed: string[] = [];
    if (!input.securityConstraintOk) failed.push("security_constraint_failed"); if (!input.correctnessConstraintOk) failed.push("correctness_constraint_failed"); if (!input.hardBudgetOk) failed.push("hard_budget_failed");
    return { route: "blocked_hard_constraint", cacheLossUsd: null, estimatedCandidateCostDeltaUsd: null, qualityGain: input.expectedQualityGain, reasons: failed };
  }
  const pOk = (p: CachePricing | undefined) => !!p && Number.isFinite(p.inputPerMillionUsd) && p.inputPerMillionUsd >= 0 && Number.isFinite(p.cacheReadPerMillionUsd) && p.cacheReadPerMillionUsd >= 0 && (p.cacheWritePerMillionUsd === undefined || (Number.isFinite(p.cacheWritePerMillionUsd) && p.cacheWritePerMillionUsd >= 0));
  if (!pOk(input.currentPricing) || (input.candidatePricing && !pOk(input.candidatePricing))) return { route: "unknown_pricing", cacheLossUsd: null, estimatedCandidateCostDeltaUsd: null, qualityGain: input.expectedQualityGain, reasons: ["pricing_unknown; do not switch on assumed cache savings"] };
  const d = cacheAwareSwitchDecision({ currentModel: input.currentModel, candidateModel: input.candidateModel, currentWarmPrefixTokens: input.warmPrefixTokens, remainingTurns: input.remainingTurns, currentPricing: input.currentPricing, candidatePricing: input.candidatePricing, switchOverheadTokens: input.switchOverheadTokens, expectedQualityGain: input.expectedQualityGain, qualityThreshold: input.qualityThreshold });
  return { route: d.switch ? "switch" : "stay", cacheLossUsd: d.estimatedCacheLossUsd ?? null, estimatedCandidateCostDeltaUsd: d.estimatedCandidateCostDeltaUsd ?? null, qualityGain: d.qualityGain ?? input.expectedQualityGain, reasons: d.reasons ?? [] };
}
