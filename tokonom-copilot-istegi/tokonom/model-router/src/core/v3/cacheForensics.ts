/**
 * TV3-R-1225 measurement forensics: cache-spike fingerprints (E23), stable session header (E24),
 * warm-vs-summarize threshold (E25), output/reasoning billing separation, free trial gate (E35),
 * helper-call provenance (E34), time-window pricing (E36), model-switch transition cost (E41).
 * No raw prompt text is stored; null/unknown values are never guessed as zero.
 */
import { createHash } from "node:crypto";

export const CACHE_FORENSICS_SCHEMA = "tv3.cacheForensics.v1" as const;
export const MICRO_USD = 1_000_000;

export function sha256Hex(text: string): string { return createHash("sha256").update(text).digest("hex"); }
export function projectFingerprint(projectSalt: string, kind: string, value: string, len = 16): string {
  return sha256Hex(`${projectSalt}|${kind}|${value}`).slice(0, len);
}
export type BlockType = "system" | "tools" | "instructions" | "history" | "tool_output" | "user" | "assistant" | "metadata" | "other";
const BLOCK_TYPES: readonly BlockType[] = ["system", "tools", "instructions", "history", "tool_output", "user", "assistant", "metadata", "other"];
export function normalizeBlockType(raw: unknown): BlockType {
  const s = String(raw ?? "").toLowerCase(); return (BLOCK_TYPES as readonly string[]).includes(s) ? s as BlockType : "other";
}
export interface CacheBlockInput { type?: string; text?: string; json?: unknown; }
export interface CacheRequestRecord {
  requestId: string; sessionFingerprint: string; schemaFingerprint: string; backendFingerprint: string | null; modelId: string | null;
  blockCount: number; blocks: Array<{ index: number; type: BlockType; fingerprint: string; length: number }>;
  headerPreserved: boolean | null; firstDivergence: null | { index: number; kind: "first_request" | "block_type_changed" | "fingerprint_changed" | "schema_changed" | "block_count_changed"; previousType: BlockType | null; currentType: BlockType | null };
  unknownCause: string | null; atMs: number;
}
export interface CacheRecorderOptions { projectSalt: string; maxRecords?: number; now?: () => number; }

/** E23: project-scoped fingerprint ordering; first divergence and unknown cause kept separate, no raw text. */
export class CacheSpikeRecorder {
  readonly projectSalt: string; private maxRecords: number; private now: () => number; private records: CacheRequestRecord[] = [];
  private lastBySession = new Map<string, CacheRequestRecord>();
  constructor(opts: CacheRecorderOptions) {
    if (!opts || !opts.projectSalt) throw new Error("projectSalt required");
    this.projectSalt = opts.projectSalt; this.maxRecords = Math.max(1, Math.floor(Number(opts.maxRecords ?? 200))); this.now = opts.now ?? Date.now;
  }
  record(req: { requestId: string; sessionId: string; blocks: CacheBlockInput[]; schemaVersion?: string; backendLabel?: string | null; modelId?: string | null; headerPresent?: boolean }): CacheRequestRecord {
    const sessionFp = projectFingerprint(this.projectSalt, "session", String(req.sessionId ?? ""), 16);
    const schemaFp = projectFingerprint(this.projectSalt, "schema", String(req.schemaVersion ?? "v1"), 16);
    const backendFp = req.backendLabel ? projectFingerprint(this.projectSalt, "backend", String(req.backendLabel), 16) : null;
    const blocks = (Array.isArray(req.blocks) ? req.blocks : []).map((b, index) => {
      const type = normalizeBlockType(b?.type);
      const payload = b && b.text !== undefined ? `t:${String(b.text)}` : `j:${JSON.stringify(b?.json ?? null)}`;
      const fp = projectFingerprint(this.projectSalt, `block:${type}`, payload, 16);
      const length = b && b.text !== undefined ? String(b.text).length : JSON.stringify(b?.json ?? null).length;
      return { index, type, fingerprint: fp, length };
    });
    const prev = this.lastBySession.get(sessionFp) ?? null;
    let firstDivergence: CacheRequestRecord["firstDivergence"] = null;
    if (!prev) firstDivergence = { index: 0, kind: "first_request", previousType: null, currentType: blocks[0]?.type ?? null };
    else if (prev.schemaFingerprint !== schemaFp) firstDivergence = { index: 0, kind: "schema_changed", previousType: null, currentType: null };
    else {
      const n = Math.max(prev.blocks.length, blocks.length);
      for (let i = 0; i < n; i++) {
        const a = prev.blocks[i]; const b = blocks[i];
        if (!a && b) { firstDivergence = { index: i, kind: "block_count_changed", previousType: null, currentType: b.type }; break; }
        if (a && !b) { firstDivergence = { index: i, kind: "block_count_changed", previousType: a.type, currentType: null }; break; }
        if (a && b && a.type !== b.type) { firstDivergence = { index: i, kind: "block_type_changed", previousType: a.type, currentType: b.type }; break; }
        if (a && b && a.fingerprint !== b.fingerprint) { firstDivergence = { index: i, kind: "fingerprint_changed", previousType: a.type, currentType: b.type }; break; }
      }
    }
    const rec: CacheRequestRecord = {
      requestId: String(req.requestId ?? ""), sessionFingerprint: sessionFp, schemaFingerprint: schemaFp, backendFingerprint: backendFp, modelId: req.modelId ? String(req.modelId) : null,
      blockCount: blocks.length, blocks, headerPreserved: typeof req.headerPresent === "boolean" ? req.headerPresent : null, firstDivergence,
      unknownCause: "UNRECORDED_HISTORICAL_CAUSE_SEPARATE_FROM_OBSERVED_DIVERGENCE", atMs: this.now(),
    };
    this.records.push(rec); this.lastBySession.set(sessionFp, rec);
    if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
    return rec;
  }
  summary(): any {
    const divergenceCounts: Record<string, number> = {}; const firstTypes: Record<string, number> = {}; const schemaChanges: string[] = []; let unknownCount = 0;
    for (const r of this.records) {
      if (r.firstDivergence) {
        const k = `${r.firstDivergence.kind}:${r.firstDivergence.currentType ?? r.firstDivergence.previousType ?? "none"}`;
        divergenceCounts[k] = (divergenceCounts[k] ?? 0) + 1;
        if (r.firstDivergence.currentType) firstTypes[r.firstDivergence.currentType] = (firstTypes[r.firstDivergence.currentType] ?? 0) + 1;
      } else divergenceCounts["same_prefix_no_divergence"] = (divergenceCounts["same_prefix_no_divergence"] ?? 0) + 1;
      if (r.firstDivergence?.kind === "schema_changed") schemaChanges.push(r.requestId);
      if (r.unknownCause) unknownCount++;
    }
    return {
      schema: "tv3.cacheSpikeSummary.v1", rawTextStored: false, projectScopedFingerprints: true, records: this.records.length,
      divergenceCounts, firstDivergentBlockTypes: firstTypes, schemaChangeRequestIds: schemaChanges, unknownHistoricalCauseCount: unknownCount,
      backendFingerprintsSeen: Array.from(new Set(this.records.map((r) => r.backendFingerprint).filter(Boolean))),
      headerPreservedCount: this.records.filter((r) => r.headerPreserved === true).length, headerMissingCount: this.records.filter((r) => r.headerPreserved === false).length,
      recordsView: this.records,
    };
  }
  reset(): void { this.records = []; this.lastBySession.clear(); }
}

/** E24: stable opaque session header, same conversation stable, different conversations distinct, loss detectable. */
export const SESSION_HEADER_NAME = "x-opencode-session";
export function deriveSessionHeader(sessionId: string, projectSalt: string): string {
  if (!sessionId || !projectSalt) throw new Error("sessionId and projectSalt required");
  return "oc-sess-" + projectFingerprint(projectSalt, "session-header", sessionId, 24);
}
export function buildSessionHeaders(sessionId: string, projectSalt: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, [SESSION_HEADER_NAME]: deriveSessionHeader(sessionId, projectSalt) };
}
export function propagateSessionHeaders(current: Record<string, string>, opts: { dropHeader?: boolean } = {}): Record<string, string> {
  const next: Record<string, string> = {}; for (const [k, v] of Object.entries(current ?? {})) { if (k.toLowerCase() === SESSION_HEADER_NAME && opts.dropHeader) continue; next[k.toLowerCase()] = v; }
  return next;
}
export function verifySessionHeaderPreserved(originalHeaders: Record<string, string>, receivedHeaders: Record<string, string>): { preserved: boolean; code: string; expectedFingerprint: string | null; receivedFingerprint: string | null } {
  const pick = (h: Record<string, string>) => { for (const [k, v] of Object.entries(h ?? {})) if (k.toLowerCase() === SESSION_HEADER_NAME) return String(v); return null; };
  const a = pick(originalHeaders); const b = pick(receivedHeaders);
  if (!a) return { preserved: false, code: "SESSION_HEADER_ABSENT_AT_SOURCE", expectedFingerprint: null, receivedFingerprint: b ? sha256Hex(b).slice(0, 12) : null };
  if (!b) return { preserved: false, code: "SESSION_HEADER_LOST_IN_TRANSIT", expectedFingerprint: sha256Hex(a).slice(0, 12), receivedFingerprint: null };
  if (a !== b) return { preserved: false, code: "SESSION_HEADER_CHANGED", expectedFingerprint: sha256Hex(a).slice(0, 12), receivedFingerprint: sha256Hex(b).slice(0, 12) };
  return { preserved: true, code: "SESSION_HEADER_PRESERVED", expectedFingerprint: sha256Hex(a).slice(0, 12), receivedFingerprint: sha256Hex(b).slice(0, 12) };
}

/** E25/billing: never double-charge reasoning without verified output/reasoning mapping. */
export type OutputReasoningMapping = "verified_includes_reasoning" | "verified_excludes_reasoning" | "unverified";
export interface TokenCostInput {
  inputUncached: number | null; cacheRead: number | null; output: number | null; reasoning: number | null;
  pricing: { inputPerMillionUsd: number; cacheReadPerMillionUsd: number; outputPerMillionUsd: number; reasoningPerMillionUsd?: number | null };
  outputReasoningMapping: OutputReasoningMapping; billingSource: string;
}
export function computeTokenCost(input: TokenCostInput): any {
  const p = input.pricing;
  if (!p || !Number.isFinite(p.inputPerMillionUsd) || !Number.isFinite(p.cacheReadPerMillionUsd) || !Number.isFinite(p.outputPerMillionUsd) || p.inputPerMillionUsd < 0 || p.cacheReadPerMillionUsd < 0 || p.outputPerMillionUsd < 0) return { status: "UNKNOWN_PRICING", usd: null, billingSource: input.billingSource };
  if (input.outputReasoningMapping !== "verified_includes_reasoning" && input.outputReasoningMapping !== "verified_excludes_reasoning") {
    return { status: "UNKNOWN_OUTPUT_REASONING_MAPPING", usd: null, doubleChargeRisk: true, note: "do not add reasoning to output separately until provider mapping is verified", billingSource: input.billingSource };
  }
  if (input.inputUncached === null || input.cacheRead === null || input.output === null) return { status: "UNKNOWN_TOKEN_COUNT_NULL", usd: null, billingSource: input.billingSource };
  if (input.outputReasoningMapping === "verified_excludes_reasoning" && (input.reasoning === null || p.reasoningPerMillionUsd === null || p.reasoningPerMillionUsd === undefined)) {
    return { status: "UNKNOWN_REASONING_COUNT_OR_PRICE", usd: null, billingSource: input.billingSource };
  }
  const inputCost = (input.inputUncached * p.inputPerMillionUsd) / MICRO_USD;
  const cacheCost = (input.cacheRead * p.cacheReadPerMillionUsd) / MICRO_USD;
  const outputCost = (input.output * p.outputPerMillionUsd) / MICRO_USD;
  const reasoningAdd = input.outputReasoningMapping === "verified_excludes_reasoning" && input.reasoning !== null ? (input.reasoning * (p.reasoningPerMillionUsd ?? p.outputPerMillionUsd)) / MICRO_USD : 0;
  const usd = Number((inputCost + cacheCost + outputCost + reasoningAdd).toFixed(10));
  return {
    status: "KNOWN_MODELED_FROM_VERIFIED_MAPPING", usd, billingSource: input.billingSource,
    breakdownUsd: { inputUncached: Number(inputCost.toFixed(10)), cacheRead: Number(cacheCost.toFixed(10)), output: Number(outputCost.toFixed(10)), reasoningIncludedInOutput: input.outputReasoningMapping === "verified_includes_reasoning" ? input.output : 0, reasoningBilledSeparately: input.outputReasoningMapping === "verified_excludes_reasoning" ? input.reasoning ?? 0 : 0 },
    note: "modeled cost; actual provider invoice still required for real billing",
  };
}
export function auditLocalReasoningExceedsOutput(rows: Array<{ output: number | null; reasoning: number | null }>): { rows: number; missing: number; reasoningGreaterThanOutput: number; maxReasoningMinusOutput: number | null; mappingConclusion: string } {
  let missing = 0, greater = 0, max = null as number | null;
  for (const r of rows) {
    if (r.output === null || r.reasoning === null) { missing++; continue; }
    if (r.reasoning > r.output) { greater++; const d = r.reasoning - r.output; if (max === null || d > max) max = d; }
  }
  return { rows: rows.length, missing, reasoningGreaterThanOutput: greater, maxReasoningMinusOutput: max, mappingConclusion: greater > 0 ? "LOCAL_REASONING_EXCEEDS_OUTPUT_DO_NOT_ADD_REASONING_TO_OUTPUT_ASSUMPTION_VERIFIED: false" : "NO_LOCAL_CONTRADICTION_OBSERVED_MAPPING_STILL_REQUIRES_PROVIDER_VERIFICATION" };
}
/** E25: warm history vs summarize break-even with warmth probability, re-read, output, and future price schedule. */
export interface WarmSummarizeInput {
  pricing: { inputPerMillionUsd: number; cacheReadPerMillionUsd: number; outputPerMillionUsd: number };
  remainingTurns: number; warmTokens: number; shortTokensAfterSummary: number;
  summaryOutputTokens?: number; warmProbability?: number; rereadTokens?: number;
  shortCorrectionTurns?: number; longCorrectionTurns?: number; priceMultiplierByTurn?: number[]; maxSearchTurns?: number;
}
export function evaluateWarmVsSummarize(input: WarmSummarizeInput): any {
  const p = input.pricing; const M = 1_000_000;
  if (!p || !Number.isFinite(p.inputPerMillionUsd) || !Number.isFinite(p.cacheReadPerMillionUsd) || !Number.isFinite(p.outputPerMillionUsd) || p.inputPerMillionUsd < 0 || p.cacheReadPerMillionUsd < 0 || p.outputPerMillionUsd < 0) return { ok: false, code: "INVALID_PRICING" };
  if (!Number.isFinite(input.warmTokens) || input.warmTokens < 0 || !Number.isFinite(input.shortTokensAfterSummary) || input.shortTokensAfterSummary < 0) return { ok: false, code: "INVALID_TOKENS" };
  if (!Number.isInteger(input.remainingTurns) || input.remainingTurns < 1) return { ok: false, code: "INVALID_REMAINING_TURNS" };
  const warmProb = input.warmProbability === undefined ? 1 : Number(input.warmProbability);
  if (!Number.isFinite(warmProb) || warmProb < 0 || warmProb > 1) return { ok: false, code: "INVALID_WARM_PROBABILITY" };
  const summaryOut = Math.max(0, Number(input.summaryOutputTokens ?? 0)); const reread = Math.max(0, Number(input.rereadTokens ?? 0));
  const shortCorr = Math.max(0, Math.floor(Number(input.shortCorrectionTurns ?? 0))); const longCorr = Math.max(0, Math.floor(Number(input.longCorrectionTurns ?? 0)));
  const schedule = Array.isArray(input.priceMultiplierByTurn) && input.priceMultiplierByTurn.length ? input.priceMultiplierByTurn.map((x) => Number.isFinite(x) && x >= 0 ? Number(x) : 1) : null;
  const mult = (i: number) => schedule ? (i < schedule.length ? schedule[i]! : 1) : 1;
  const longTurn = (i: number) => ((warmProb * input.warmTokens * p.cacheReadPerMillionUsd + (1 - warmProb) * input.warmTokens * p.inputPerMillionUsd) / M) * mult(i);
  const shortBaseTurn = (i: number) => ((warmProb * input.shortTokensAfterSummary * p.cacheReadPerMillionUsd + (1 - warmProb) * input.shortTokensAfterSummary * p.inputPerMillionUsd) / M) * mult(i);
  const shortFirstTurn = () => ((input.shortTokensAfterSummary * p.inputPerMillionUsd + summaryOut * p.outputPerMillionUsd) / M) * mult(0);
  const totals = (turns: number) => {
    let longCost = 0, shortCost = 0;
    for (let i = 0; i < turns; i++) { longCost += longTurn(i); shortCost += i === 0 ? shortFirstTurn() : shortBaseTurn(i); }
    for (let i = 0; i < longCorr; i++) longCost += longTurn(turns + i);
    for (let i = 0; i < shortCorr; i++) shortCost += shortBaseTurn(turns + i);
    if (reread > 0) shortCost += (reread * p.inputPerMillionUsd / M) * mult(0);
    return { longWarmHistoryUsd: Number(longCost.toFixed(10)), summarizeShortUsd: Number(shortCost.toFixed(10)) };
  };
  const atRemaining = totals(input.remainingTurns);
  const maxTurns = Math.max(input.remainingTurns, Math.floor(Number(input.maxSearchTurns ?? 200)));
  let breakEvenTurns: number | null = null;
  for (let t = 1; t <= maxTurns; t++) { const c = totals(t); if (c.summarizeShortUsd < c.longWarmHistoryUsd) { breakEvenTurns = t; break; } }
  const cheaper = atRemaining.summarizeShortUsd < atRemaining.longWarmHistoryUsd ? "summarize" : atRemaining.longWarmHistoryUsd < atRemaining.summarizeShortUsd ? "keep_warm_history" : "tie";
  return {
    ok: true, schema: "tv3.warmSummarizeDecision.v1",
    remainingTurns: input.remainingTurns, costs: atRemaining, recommendation: cheaper, breakEvenTurns,
    assumption: { warmProbability: warmProb, summaryOutputTokens: summaryOut, rereadTokens: reread, shortCorrectionTurns: shortCorr, longCorrectionTurns: longCorr, priceMultiplierByTurn: schedule },
    priceChangeHandled: schedule !== null, note: "modeled price compare only; apply the active price schedule per turn and never assume a temporary discount is permanent; actual billing UNKNOWN",
  };
}

/** E36: verified price windows, campaign expiry, speed premium and scheduling for latency-tolerant work. */
export interface PriceWindow { label: string; startUtc: string; endUtc: string; priceMultiplier: number; verified: boolean; campaignEndsAt?: string | null; }
export interface TimeWindowInput {
  nowUtc: string; jobUrgency: "urgent" | "latency_tolerant"; scheduleWindowMinutes: number;
  standardPriceMultiplier: number; standardPriceVerified: boolean; verifiedPriceWindows: PriceWindow[];
  fastTierMultiplier?: number; fastTierRequiredByDeadline?: boolean;
}
export function evaluateTimeWindow(input: TimeWindowInput): any {
  const t = Date.parse(input.nowUtc);
  if (!Number.isFinite(t)) return { ok: false, code: "INVALID_NOW_UTC" };
  const standard = { multiplier: input.standardPriceMultiplier, verified: input.standardPriceVerified === true, label: "standard" };
  const winMs = Math.max(0, Number(input.scheduleWindowMinutes) || 0) * 60_000;
  const deadline = t + winMs;
  const windows = (Array.isArray(input.verifiedPriceWindows) ? input.verifiedPriceWindows : []).map((w) => {
    const s = Date.parse(w.startUtc), e = Date.parse(w.endUtc), c = w.campaignEndsAt ? Date.parse(w.campaignEndsAt) : null;
    const valid = w.verified === true && Number.isFinite(s) && Number.isFinite(e) && e > s && Number.isFinite(Number(w.priceMultiplier)) && Number(w.priceMultiplier) >= 0;
    const effectiveEnd = c !== null && Number.isFinite(c) ? Math.min(e, c) : e;
    return { ...w, startMs: s, endMs: effectiveEnd, rawEndMs: e, campaignExpired: c !== null && Number.isFinite(c) && c <= t, valid };
  }).filter((w) => w.valid);
  const active = windows.filter((w) => w.startMs <= t && t < w.endMs);
  const bestActive = active.slice().sort((a, b) => a.priceMultiplier - b.priceMultiplier)[0] ?? null;
  const future = windows.filter((w) => w.startMs > t && w.startMs <= deadline).sort((a, b) => a.priceMultiplier - b.priceMultiplier || a.startMs - b.startMs);
  const bestFuture = future[0] ?? null;
  if (!standard.verified) return { ok: false, code: "STANDARD_PRICE_NOT_VERIFIED", note: "unverified price cannot be used as fallback" };
  const fastMult = input.fastTierMultiplier === undefined ? null : Number(input.fastTierMultiplier);
  const tier = input.jobUrgency === "urgent" || input.fastTierRequiredByDeadline ? "fast_required" : "standard_sufficient";
  if (input.jobUrgency === "urgent") {
    const mult = bestActive ? Math.min(standard.multiplier, bestActive.priceMultiplier) : standard.multiplier;
    return { ok: true, decision: "RUN_NOW_URGENT", selectedMultiplier: mult, selectedWindow: bestActive && bestActive.priceMultiplier < standard.multiplier ? bestActive.label : "standard", effectiveTierMultiplier: tier === "fast_required" && fastMult !== null ? fastMult : 1, fastTierMultiplier: fastMult, standardPriceVerified: true, note: "do not delay urgent work merely to wait for a discount" };
  }
  const candidateMult = bestFuture && bestFuture.priceMultiplier < standard.multiplier ? bestFuture.priceMultiplier : (bestActive && bestActive.priceMultiplier < standard.multiplier ? bestActive.priceMultiplier : null);
  if (candidateMult !== null && candidateMult < standard.multiplier) {
    const startAt = bestActive && bestActive.priceMultiplier <= (bestFuture?.priceMultiplier ?? Infinity) ? input.nowUtc : new Date(bestFuture!.startMs).toISOString();
    return { ok: true, decision: startAt === input.nowUtc ? "RUN_NOW_VERIFIED_LOWER_WINDOW" : "WAIT_FOR_VERIFIED_LOWER_WINDOW", scheduledStartUtc: startAt, selectedMultiplier: candidateMult, selectedWindow: startAt === input.nowUtc ? (bestActive?.label ?? "active") : bestFuture!.label, effectiveTierMultiplier: 1, fastTierMultiplier: fastMult, standardPriceVerified: true, promoNotPermanent: true, note: "campaign expiry and verified windows applied; discount not assumed beyond campaign end" };
  }
  return { ok: true, decision: "RUN_NOW_STANDARD_NO_VERIFIED_DISCOUNT", scheduledStartUtc: input.nowUtc, selectedMultiplier: standard.multiplier, selectedWindow: "standard", effectiveTierMultiplier: 1, fastTierMultiplier: fastMult, standardPriceVerified: true, campaignExpiredWindowsIgnored: windows.filter((w) => w.campaignExpired).length, note: "latency-tolerant work uses standard tier; no verified lower window available inside budget" };
}

/** E35: temporary free same-model trial gate. No live trial; unverified identity/price/data/paid fallback blocks. */
export function evaluateFreeModelTrial(input: {
  requestedModelId: string; actualBackendModelId: string | null; freePriceIdentityVerified: boolean; expectedBackendIdentityMatches: boolean;
  dataClassificationAllowed: boolean; paidFallbackDisabled: boolean; unexpectedPaidPathObserved?: boolean; actualBillingSource?: string | null;
}): any {
  const checks = {
    identityMatches: input.expectedBackendIdentityMatches === true && input.actualBackendModelId !== null && String(input.actualBackendModelId) === String(input.requestedModelId),
    freePriceVerified: input.freePriceIdentityVerified === true,
    dataTransferAllowed: input.dataClassificationAllowed === true,
    paidFallbackDisabled: input.paidFallbackDisabled === true,
    noUnexpectedPaidPath: input.unexpectedPaidPathObserved !== true && (!input.actualBillingSource || /free|allowance|zero/i.test(String(input.actualBillingSource))),
  };
  const blockers: string[] = [];
  if (!checks.identityMatches) blockers.push("FREE_ID_OR_ACTUAL_BACKEND_UNVERIFIED");
  if (!checks.freePriceVerified) blockers.push("FREE_PRICE_NOT_VERIFIED");
  if (!checks.dataTransferAllowed) blockers.push("DATA_CLASSIFICATION_NOT_ALLOWED");
  if (!checks.paidFallbackDisabled) blockers.push("PAID_FALLBACK_NOT_DISABLED");
  if (!checks.noUnexpectedPaidPath) blockers.push("UNEXPECTED_PAID_PATH_OR_BILLING_SOURCE");
  return { ok: blockers.length === 0, allowed: blockers.length === 0, schema: "tv3.freeModelTrialGate.v1", checks, blockers, code: blockers[0] ?? "FREE_TRIAL_GATE_PASSED_MODELED_ONLY", liveTrialRun: false, note: "gate result only; no live model trial, no raw prompt sent" };
}

/** E34: helper-call provenance; title/summary/auto-review/background counted separately; requires config evidence. */
export function summarizeHelperCalls(records: Array<{ id?: string; kind: string; tokensIn?: number | null; tokensOut?: number | null; modeledCostUsd?: number | null }>, configEvidence: { present: boolean; sha256?: string | null; sourcePath?: string | null; runtimeLoadedVerified?: boolean }): any {
  const kinds = ["main", "title", "summary", "auto_review", "background", "other"];
  const groups: Record<string, { calls: number; tokensIn: number | null; tokensOut: number | null; modeledCostUsd: number | null; unknownCostCalls: number }> = {};
  for (const k of kinds) groups[k] = { calls: 0, tokensIn: 0, tokensOut: 0, modeledCostUsd: 0, unknownCostCalls: 0 };
  for (const r of records ?? []) {
    const k = kinds.includes(String(r.kind)) ? String(r.kind) : "other"; const g = groups[k]!; g.calls += 1;
    if (typeof r.tokensIn === "number") g.tokensIn = (g.tokensIn ?? 0) + r.tokensIn; else g.tokensIn = null;
    if (typeof r.tokensOut === "number") g.tokensOut = (g.tokensOut ?? 0) + r.tokensOut; else g.tokensOut = null;
    if (typeof r.modeledCostUsd === "number" && Number.isFinite(r.modeledCostUsd)) g.modeledCostUsd = (g.modeledCostUsd ?? 0) + r.modeledCostUsd; else { g.modeledCostUsd = null; g.unknownCostCalls += 1; }
  }
  const configEvidenceStatus = configEvidence?.present !== true ? "MISSING_CONFIG_EVIDENCE" : configEvidence.runtimeLoadedVerified === true ? "CONFIG_EVIDENCE_RUNTIME_VERIFIED" : "CONFIG_FILE_PRESENT_RUNTIME_LOAD_NOT_VERIFIED";
  return { schema: "tv3.helperCallProvenance.v1", groups, configEvidence: { ...configEvidence, status: configEvidenceStatus }, helperCallsTotal: groups.title!.calls + groups.summary!.calls + groups.auto_review!.calls + groups.background!.calls, note: "helper calls counted separately from main; file evidence is not proof of runtime load" };
}

/** E41: model switch transition cost (cold start, lost cache, latency, retry/recovery); no near-score churn. */
export interface ModelSwitchInput {
  current: { id: string; qualityScore: number; costPerTurnUsd: number; latencyP50Ms: number; latencyP95Ms?: number };
  candidate: { id: string; qualityScore: number; costPerTurnUsd: number; latencyP50Ms: number; latencyP95Ms?: number; coldStartMs: number; cacheLossTokens: number; retryProbability: number; retryRecoveryCostUsd: number };
  remainingTurns: number; inputPerMillionUsd: number; cacheReadPerMillionUsd: number;
  latencyValueUsdPerMs?: number; nearScoreBand?: number; qualityTolerance?: number; minNetBenefitUsd?: number; coldStartUsd?: number;
}
export function evaluateModelSwitch(input: ModelSwitchInput): any {
  const c = input.current, n = input.candidate;
  if (!c || !n || !Number.isInteger(input.remainingTurns) || input.remainingTurns < 1) return { ok: false, code: "INVALID_SWITCH_INPUT" };
  if (![c.qualityScore, n.qualityScore, c.costPerTurnUsd, n.costPerTurnUsd, input.inputPerMillionUsd, input.cacheReadPerMillionUsd].every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0) || n.retryProbability < 0 || n.retryProbability > 1) return { ok: false, code: "INVALID_SWITCH_INPUT" };
  const nearBand = input.nearScoreBand ?? 0.02; const tolerance = input.qualityTolerance ?? 0.02; const latencyValue = input.latencyValueUsdPerMs ?? 0;
  const qualityDelta = n.qualityScore - c.qualityScore;
  const nearScores = Math.abs(qualityDelta) <= nearBand;
  const qualityAcceptable = n.qualityScore >= c.qualityScore - tolerance;
  const lostCachePremiumUsd = (Math.max(0, n.cacheLossTokens) * Math.max(0, input.inputPerMillionUsd - input.cacheReadPerMillionUsd)) / 1_000_000;
  const coldStartCostUsd = Number(input.coldStartUsd ?? 0) + (Math.max(0, n.coldStartMs) * latencyValue);
  const latencyDeltaMs = Math.max(0, n.latencyP50Ms - c.latencyP50Ms);
  const latencyCostUsd = latencyDeltaMs * latencyValue;
  const expectedRetryCostUsd = n.retryProbability * (Math.max(0, n.retryRecoveryCostUsd) + lostCachePremiumUsd);
  const transitionCostUsd = coldStartCostUsd + lostCachePremiumUsd + expectedRetryCostUsd;
  const perTurnSavingsUsd = (c.costPerTurnUsd - n.costPerTurnUsd) - latencyCostUsd;
  const grossSavingsUsd = perTurnSavingsUsd * input.remainingTurns;
  const netBenefitUsd = Number((grossSavingsUsd - transitionCostUsd).toFixed(10));
  const minBenefit = input.minNetBenefitUsd ?? 0;
  const blockers: string[] = [];
  if (!qualityAcceptable) blockers.push("QUALITY_BELOW_TOLERANCE");
  if (netBenefitUsd <= minBenefit) blockers.push("NET_BENEFIT_NOT_POSITIVE_AFTER_TRANSITION");
  if (nearScores && netBenefitUsd <= 0) blockers.push("NEAR_SCORE_CHURN_AVOIDED");
  const switchRecommended = blockers.length === 0;
  return {
    ok: true, schema: "tv3.modelSwitchDecision.v1", switchRecommended,
    decision: switchRecommended ? "SWITCH_AFTER_FULL_TRANSITION_COST" : (blockers[0] ?? "NO_SWITCH"),
    blockers, costs: {
      qualityDelta: Number(qualityDelta.toFixed(6)), nearScores, qualityAcceptable,
      lostCachePremiumUsd: Number(lostCachePremiumUsd.toFixed(10)), coldStartCostUsd: Number(coldStartCostUsd.toFixed(10)), expectedRetryCostUsd: Number(expectedRetryCostUsd.toFixed(10)),
      latencyDeltaMs, latencyCostPerTurnUsd: Number(latencyCostUsd.toFixed(10)), transitionCostUsd: Number(transitionCostUsd.toFixed(10)),
      perTurnSavingsUsd: Number(perTurnSavingsUsd.toFixed(10)), grossSavingsUsd: Number(grossSavingsUsd.toFixed(10)), netBenefitUsd,
    },
    note: "includes cold start, lost warm cache premium, latency delta and expected retry/recovery; near scores with non-positive net benefit do not switch; actual billing UNKNOWN",
  };
}