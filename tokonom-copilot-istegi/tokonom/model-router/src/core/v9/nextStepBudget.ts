/**
 * TV9-R-1225 W04/W05/W10/W11: task-boundary decisions built on the V9 policy functions.
 * - Integer micro-units only (BigInt exact ceil; sub-unit fractions carried, never dropped).
 * - V8 quality threshold first; full acceptance requires separate acceptance + delivery + no
 *   open mandatory items (two green tests alone never stop optional turns).
 * - Output budget reserves are protected; low budget splits at safe points or holds (no partial
 *   patch / silent truncation).
 * - Input, cache read/write, expected output + reasoning (no double count when included in
 *   output), verified template, local verification and failed-recovery probability are priced in
 *   the same unit; missing price stays null/unknown and authorizes no new paid work.
 * - Retry guard: same error fingerprint + unchanged revision + no progress never repeats the same
 *   paid attempt; new revision is re-evaluated; lost ACK never double-sends; failed jobs included
 *   in total cost.
 */
import { budget, nextStep, type V9BudgetResult, type V9BudgetState, type V9NextStep, type V9NextStepState } from "./policy.ts";

const nat = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function ceilDivBig(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
}
function safeBigToNumber(v: bigint): number | null {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
}

// ---------------------------------------------------------------------------
// W10 pre-work cost estimation in integer micro-units (micro-USD, no float money)
// ---------------------------------------------------------------------------
export interface V9PriceMicro {
  provider: string;
  currency: "micro-USD";
  verified: boolean;
  inputMicroPerMTok: number;
  cacheReadMicroPerMTok: number;
  cacheWriteMicroPerMTok: number;
  outputMicroPerMTok: number;
}
export interface V9CostEstimateInput {
  prices?: V9PriceMicro | null;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Provider-reported/output token count; when reasoningIncludedInOutput=true it already includes reasoning. */
  outputTokens?: number;
  reasoningTokens?: number;
  reasoningIncludedInOutput?: boolean;
  templateFixedMicro?: number;
  verificationMicro?: number;
  recoveryProbabilityNum?: number;
  recoveryProbabilityDen?: number;
  recoveryBaseMicro?: number;
}
export interface V9CostEstimate {
  known: boolean;
  currency: "micro-USD";
  totalMicro: number | null;
  components: {
    inputMicro: number | null;
    cacheReadMicro: number | null;
    cacheWriteMicro: number | null;
    outputMicro: number | null;
    reasoningMicro: number | null;
    localTemplateMicro: number | null;
    verificationMicro: number | null;
    recoveryMicro: number | null;
    modelMicro: number | null;
  };
  billedOutputTokens: number | null;
  reasoningDoubleCountPrevented: boolean;
  ceilRoundedOnce: boolean;
  remainderNumerator: number | null;
  unknownFields: string[];
  advisoryOnly: true;
  spendingAuthorized: false;
  fallbackIncluded: true;
}

/**
 * Project one option's full task cost (including failed-recovery/fallback cost) in integer
 * micro-units. Every provided option (model vs verified local) must include its own fallback cost
 * in `recoveryBaseMicro`; missing/invalid price data yields known=false and null totals.
 */
export function estimateV9TaskCost(input: V9CostEstimateInput): V9CostEstimate {
  const s = isObj(input) ? input : {};
  const unknown: string[] = [];
  const prices = isObj(s.prices) ? s.prices : null;
  const priceOk = !!prices && prices.verified === true && prices.currency === "micro-USD" &&
    typeof prices.provider === "string" && prices.provider.length > 0 && prices.provider.length <= 80 &&
    nat(prices.inputMicroPerMTok) && nat(prices.cacheReadMicroPerMTok) && nat(prices.cacheWriteMicroPerMTok) && nat(prices.outputMicroPerMTok);
  if (!priceOk) unknown.push("prices_missing_or_unverified");
  const tokenFields = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"] as const;
  const tokens: Record<(typeof tokenFields)[number], number> = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  for (const k of tokenFields) {
    const v = s[k];
    if (v === undefined) continue;
    if (!nat(v) || v > 1_000_000_000_000) unknown.push(`${k}_invalid`);
    else tokens[k] = v;
  }
  const templateFixedMicro = s.templateFixedMicro === undefined ? 0 : s.templateFixedMicro;
  const verificationMicro = s.verificationMicro === undefined ? 0 : s.verificationMicro;
  if (!nat(templateFixedMicro)) unknown.push("templateFixedMicro_invalid");
  if (!nat(verificationMicro)) unknown.push("verificationMicro_invalid");
  const included = s.reasoningIncludedInOutput === true;
  let recoveryMicro: number | null = 0;
  const hasRecProb = s.recoveryProbabilityNum !== undefined || s.recoveryProbabilityDen !== undefined;
  const hasRecBase = s.recoveryBaseMicro !== undefined;
  if (hasRecProb || hasRecBase) {
    if (!nat(s.recoveryProbabilityNum) || !nat(s.recoveryProbabilityDen) || (s.recoveryProbabilityDen as number) < 1 ||
      (s.recoveryProbabilityNum as number) > (s.recoveryProbabilityDen as number) || !nat(s.recoveryBaseMicro)) {
      unknown.push("recovery_probability_or_cost_invalid");
      recoveryMicro = null;
    } else {
      const r = safeBigToNumber(ceilDivBig(BigInt(s.recoveryBaseMicro as number) * BigInt(s.recoveryProbabilityNum as number), BigInt(s.recoveryProbabilityDen as number)));
      if (r === null) { unknown.push("recovery_cost_overflow"); recoveryMicro = null; } else recoveryMicro = r;
    }
  }
  if (unknown.length > 0 || !priceOk || !prices) {
    return {
      known: false, currency: "micro-USD", totalMicro: null,
      components: { inputMicro: null, cacheReadMicro: null, cacheWriteMicro: null, outputMicro: null, reasoningMicro: null, localTemplateMicro: null, verificationMicro: null, recoveryMicro: null, modelMicro: null },
      billedOutputTokens: null, reasoningDoubleCountPrevented: included, ceilRoundedOnce: true, remainderNumerator: null,
      unknownFields: [...new Set(unknown)], advisoryOnly: true, spendingAuthorized: false, fallbackIncluded: true,
    };
  }
  // Token components: exact rational numerator in units of micro-USD * 1e6 (integer math only).
  const price = prices as unknown as V9PriceMicro;
  const inNum = BigInt(tokens.inputTokens) * BigInt(price.inputMicroPerMTok);
  const crNum = BigInt(tokens.cacheReadTokens) * BigInt(price.cacheReadMicroPerMTok);
  const cwNum = BigInt(tokens.cacheWriteTokens) * BigInt(price.cacheWriteMicroPerMTok);
  const outNum = BigInt(tokens.outputTokens) * BigInt(price.outputMicroPerMTok);
  const reasoningBilledTokens = included ? 0 : tokens.reasoningTokens; // included => already inside outputTokens
  const reasNum = BigInt(reasoningBilledTokens) * BigInt(price.outputMicroPerMTok);
  const totalNum = inNum + crNum + cwNum + outNum + reasNum;
  const M = 1_000_000n;
  const micro = (n: bigint): number | null => safeBigToNumber(ceilDivBig(n, M));
  // Total token cost rounded once (ceil), preserving fractional sub-unit remainders across buckets.
  const modelMicro = micro(totalNum);
  const inputMicro = micro(inNum), cacheReadMicro = micro(crNum), cacheWriteMicro = micro(cwNum), outputMicro = micro(outNum), reasoningMicro = micro(reasNum);
  const remainder = safeBigToNumber(totalNum % M);
  if ([modelMicro, inputMicro, cacheReadMicro, cacheWriteMicro, outputMicro, reasoningMicro, remainder].some((x) => x === null) || recoveryMicro === null) {
    return {
      known: false, currency: "micro-USD", totalMicro: null,
      components: { inputMicro: null, cacheReadMicro: null, cacheWriteMicro: null, outputMicro: null, reasoningMicro: null, localTemplateMicro: null, verificationMicro: null, recoveryMicro: null, modelMicro: null },
      billedOutputTokens: null, reasoningDoubleCountPrevented: included, ceilRoundedOnce: true, remainderNumerator: null,
      unknownFields: ["cost_overflow"], advisoryOnly: true, spendingAuthorized: false, fallbackIncluded: true,
    };
  }
  const totalBig = BigInt(modelMicro as number) + BigInt(templateFixedMicro as number) + BigInt(verificationMicro as number) + BigInt(recoveryMicro);
  const totalMicro = safeBigToNumber(totalBig);
  if (totalMicro === null) {
    return {
      known: false, currency: "micro-USD", totalMicro: null,
      components: { inputMicro: null, cacheReadMicro: null, cacheWriteMicro: null, outputMicro: null, reasoningMicro: null, localTemplateMicro: null, verificationMicro: null, recoveryMicro: null, modelMicro: null },
      billedOutputTokens: null, reasoningDoubleCountPrevented: included, ceilRoundedOnce: true, remainderNumerator: null,
      unknownFields: ["cost_overflow"], advisoryOnly: true, spendingAuthorized: false, fallbackIncluded: true,
    };
  }
  return {
    known: true, currency: "micro-USD", totalMicro,
    components: {
      inputMicro: inputMicro as number, cacheReadMicro: cacheReadMicro as number, cacheWriteMicro: cacheWriteMicro as number,
      outputMicro: outputMicro as number, reasoningMicro: reasoningMicro as number,
      localTemplateMicro: templateFixedMicro as number, verificationMicro: verificationMicro as number, recoveryMicro, modelMicro: modelMicro as number,
    },
    billedOutputTokens: tokens.outputTokens + reasoningBilledTokens,
    reasoningDoubleCountPrevented: included, ceilRoundedOnce: true, remainderNumerator: remainder,
    unknownFields: [], advisoryOnly: true, spendingAuthorized: false, fallbackIncluded: true,
  };
}

/** Build a policy budget input from two projected full-cost options (both include fallback cost). */
export function buildV9BudgetFromEstimates(input: {
  remaining: number; reserve: number; perToken: number; minOut: number; maxOut: number;
  localEstimate: V9CostEstimate; modelEstimate: V9CostEstimate; verifiedTemplate?: boolean;
}): { budgetInput: V9BudgetState | null; reason: string } {
  if (!isObj(input) || !input.localEstimate?.known || !input.modelEstimate?.known || input.localEstimate.totalMicro === null || input.modelEstimate.totalMicro === null) {
    return { budgetInput: null, reason: "cost_estimate_unknown" };
  }
  const budgetInput: V9BudgetState = {
    remaining: input.remaining, reserve: input.reserve, inputCost: 0, fixedLocal: input.localEstimate.totalMicro,
    modelCost: input.modelEstimate.totalMicro, perToken: input.perToken, minOut: input.minOut, maxOut: input.maxOut,
    verifiedTemplate: input.verifiedTemplate === true,
  };
  return { budgetInput, reason: "ok" };
}

// ---------------------------------------------------------------------------
// W05 output budget allocation: reserve first, safe split or hold, never partial patch
// ---------------------------------------------------------------------------
export interface V9OutputNeeds { responseTokens?: number; patchTokens?: number; evidenceTokens?: number }
export interface V9OutputChunk { index: number; responseTokens: number; patchTokens: number; evidenceTokens: number; totalTokens: number; safeBoundary: true }
export interface V9OutputPlan {
  action: "local" | "hold" | "review";
  reason: string;
  cap: number | null;
  fits: boolean;
  minOut: number | null;
  requiredTotalTokens: number;
  chunks: V9OutputChunk[];
  partialPatchAllowed: false;
  silentTruncation: false;
  budget: V9BudgetResult;
  advisoryOnly: true;
  spendingAuthorized: false;
}

function allocateChunks(needs: { response: number; patch: number; evidence: number }, cap: number, minOut: number): { ok: true; chunks: V9OutputChunk[] } | { ok: false; reason: string } {
  const total = needs.response + needs.patch + needs.evidence;
  if (total <= cap) return { ok: true, chunks: [{ index: 1, responseTokens: needs.response, patchTokens: needs.patch, evidenceTokens: needs.evidence, totalTokens: total, safeBoundary: true }] };
  // A code patch is atomic: never split mid-patch.
  if (needs.patch > cap) return { ok: false, reason: "patch_exceeds_cap_partial_patch_forbidden" };
  const chunks: V9OutputChunk[] = [];
  let r = needs.response, p = needs.patch, e = needs.evidence;
  // First chunk carries the whole patch plus as much response/evidence as fits.
  let room = cap - p;
  let takeR = Math.min(r, room); r -= takeR; room -= takeR;
  let takeE = Math.min(e, room); e -= takeE; room -= takeE;
  chunks.push({ index: 1, responseTokens: takeR, patchTokens: p, evidenceTokens: takeE, totalTokens: takeR + p + takeE, safeBoundary: true });
  p = 0;
  // Remaining response/evidence split across full-cap chunks at safe (non-code) boundaries.
  while (r > 0 || e > 0) {
    const takeR2 = Math.min(r, cap); r -= takeR2;
    const takeE2 = Math.min(e, cap - takeR2); e -= takeE2;
    const used = takeR2 + takeE2;
    chunks.push({ index: chunks.length + 1, responseTokens: takeR2, patchTokens: 0, evidenceTokens: takeE2, totalTokens: used, safeBoundary: true });
  }
  // Every chunk must be able to produce at least minOut tokens; rebalance tail if needed.
  const last = chunks[chunks.length - 1];
  if (last.totalTokens < minOut) {
    const deficit = minOut - last.totalTokens;
    const prev = chunks[chunks.length - 2];
    if (!prev || prev.totalTokens - deficit < minOut) return { ok: false, reason: "insufficient_for_safe_split_or_min_output" };
    // Move evidence (or response) tokens from previous chunk tail into last chunk.
    const fromE = Math.min(prev.evidenceTokens, deficit);
    prev.evidenceTokens -= fromE; last.evidenceTokens += fromE;
    const remain = deficit - fromE;
    if (remain > 0) { prev.responseTokens -= remain; last.responseTokens += remain; }
    prev.totalTokens -= deficit; last.totalTokens += deficit;
  }
  return { ok: true, chunks };
}

export function planV9OutputAllocation(input: {
  budgetInput: V9BudgetState;
  needs?: V9OutputNeeds;
  minOut?: number;
}): V9OutputPlan {
  const s: { budgetInput?: V9BudgetState; needs?: V9OutputNeeds; minOut?: number } = isObj(input) ? input as { budgetInput?: V9BudgetState; needs?: V9OutputNeeds; minOut?: number } : {};
  const b = budget(s.budgetInput);
  const n: V9OutputNeeds = isObj(s.needs) ? s.needs as V9OutputNeeds : {};
  const response = nat(n.responseTokens) ? n.responseTokens : 0;
  const patch = nat(n.patchTokens) ? n.patchTokens : 0;
  const evidence = nat(n.evidenceTokens) ? n.evidenceTokens : 0;
  const requiredTotal = response + patch + evidence;
  const minOut = nat(s.minOut) ? s.minOut as number : (nat(s.budgetInput?.minOut) ? (s.budgetInput as V9BudgetState).minOut as number : null);
  const base = { minOut, requiredTotalTokens: requiredTotal, chunks: [] as V9OutputChunk[], partialPatchAllowed: false as const, silentTruncation: false as const, budget: b, advisoryOnly: true as const, spendingAuthorized: false as const };
  if (b.action === "unknown") return { ...base, action: "hold", reason: "missing_price_evidence_no_new_paid_work", cap: null, fits: false };
  if (b.action === "local") return { ...base, action: "local", reason: "verified_local_template_cheaper_and_within_budget", cap: null, fits: true };
  if (b.action === "hold") return { ...base, action: "hold", reason: "budget_reserve_or_cap_below_min_output", cap: null, fits: false };
  const cap = b.cap;
  const minNeed = minOut ?? 0;
  if (cap < minNeed) return { ...base, action: "hold", reason: "cap_below_min_output", cap, fits: false };
  const alloc = allocateChunks({ response, patch, evidence }, cap, minNeed);
  if (!alloc.ok) return { ...base, action: "hold", reason: alloc.reason, cap, fits: false };
  return { ...base, action: "review", reason: alloc.chunks.length > 1 ? "safe_split_within_output_cap" : "fits_within_output_cap", cap, fits: true, chunks: alloc.chunks };
}

// ---------------------------------------------------------------------------
// W04 completion / acceptance + V8 quality gate first
// ---------------------------------------------------------------------------
export interface V9QualityGateInput { verified?: boolean; score?: number; minScore?: number }
export function passesV8QualityThreshold(q: V9QualityGateInput | null | undefined): { ok: boolean; reason: string; score: number | null; floor: number } {
  const floor = isObj(q) && typeof q.minScore === "number" && Number.isFinite(q.minScore) && q.minScore > 0 && q.minScore <= 1 ? q.minScore : 0.9;
  const score = isObj(q) && typeof q.score === "number" && Number.isFinite(q.score) ? q.score : null;
  if (!isObj(q) || q.verified !== true) return { ok: false, reason: "quality_not_verified", score, floor };
  if (score === null || score < 0 || score > 1) return { ok: false, reason: "quality_score_invalid", score, floor };
  if (score < floor) return { ok: false, reason: "quality_below_v8_threshold", score, floor };
  return { ok: true, reason: "quality_threshold_passed", score, floor };
}

export interface V9AcceptanceEvidence {
  allRequiredPassed?: boolean;
  independent?: boolean;
  current?: boolean;
  delivered?: boolean;
  deliveryVerified?: boolean;
  openItems?: number;
  testsOnly?: boolean;
  /** Two green tests alone never count as acceptance; included only to show they are insufficient. */
  greenTestCount?: number;
}
export interface V9TaskBoundaryInput {
  quality?: V9QualityGateInput;
  state?: V9NextStepState;
  acceptance?: V9AcceptanceEvidence;
  budgetInput?: V9BudgetState | null;
  paidWork?: boolean;
  priceKnown?: boolean;
}
export interface V9TaskBoundaryDecision {
  action: "hold" | "rollback-v8" | "replan" | "local" | "review" | "baseline" | "stop-optional";
  reason: string;
  nextStep: V9NextStep;
  qualityOk: boolean;
  qualityReason: string;
  acceptedEffective: boolean;
  testsOnlyRejected: boolean;
  stopOptionalAllowed: boolean;
  optionalTurnsOnly: true;
  budget: V9BudgetResult | null;
  cap: number | null;
  authorityOk: boolean;
  advisoryOnly: true;
  spendingAuthorized: false;
}

/**
 * Task-boundary decision: V8 quality threshold first, then policy nextStep (authority/regression/
 * acceptance), then budget using integer micro-units. A stop-optional is returned only for
 * optional continuation turns after full separate acceptance + delivery + zero open items.
 */
export function decideV9TaskBoundary(input: V9TaskBoundaryInput): V9TaskBoundaryDecision {
  const s = isObj(input) ? input : ({} as V9TaskBoundaryInput);
  const state: V9NextStepState = isObj(s.state) ? s.state : {};
  const acc: V9AcceptanceEvidence = isObj(s.acceptance) ? s.acceptance : {};
  const q = passesV8QualityThreshold(s.quality as V9QualityGateInput | undefined);
  const authorityOk = state.authorized === true && state.settled === true;
  const acceptanceComplete = acc.allRequiredPassed === true && acc.independent === true && acc.current === true && acc.openItems === 0 &&
    acc.delivered === true && acc.deliveryVerified === true && acc.testsOnly !== true;
  const testsOnly = acc.testsOnly === true || state.testOnly === true;
  const twoGreenOnly = (acc.greenTestCount ?? 0) >= 2 && !acceptanceComplete;
  const acceptedEffective = state.accepted === true && acceptanceComplete && !testsOnly;
  const effectiveState: V9NextStepState = {
    ...state,
    accepted: acceptedEffective,
    independent: state.independent === true && acc.independent === true,
    current: state.current === true && acc.current === true,
    delivered: state.delivered === true && acc.delivered === true && acc.deliveryVerified === true,
    openItems: state.openItems === 0 && acc.openItems === 0 ? 0 : Math.max(1, typeof state.openItems === "number" ? state.openItems : 1, typeof acc.openItems === "number" ? acc.openItems : 1),
  };
  const step = nextStep(effectiveState);
  const base = {
    nextStep: step, qualityOk: q.ok, qualityReason: q.reason, acceptedEffective,
    testsOnlyRejected: (state.accepted === true || twoGreenOnly) && !acceptanceComplete,
    stopOptionalAllowed: false, optionalTurnsOnly: true as const, budget: null as V9BudgetResult | null, cap: null as number | null,
    authorityOk, advisoryOnly: true as const, spendingAuthorized: false as const,
  };
  if (!q.ok) return { ...base, action: "hold", reason: "v8_quality_gate_failed:" + q.reason, nextStep: "hold" };
  if (step === "rollback-v8") return { ...base, action: "rollback-v8", reason: "verified_regression_rollback_v8" };
  if (step === "stop-optional") return { ...base, action: "stop-optional", reason: "acceptance_and_delivery_complete_stop_optional_only", stopOptionalAllowed: true };
  if (step === "hold") {
    let reason = "next_step_hold";
    if (!authorityOk) reason = "authority_or_settlement_unverified";
    else if (state.regression === true) reason = "regression_unverified_hold";
    else if (typeof state.failures === "number" && typeof state.maxFailures === "number" && state.failures >= state.maxFailures) reason = "max_failures_reached";
    return { ...base, action: "hold", reason, nextStep: "hold" };
  }
  if (step === "replan") return { ...base, action: "replan", reason: "same_failure_no_progress_replan" };
  // Baseline continuation: evaluate price/budget if provided; missing price => no new paid work.
  if (isObj(s.budgetInput)) {
    const b = budget(s.budgetInput);
    base.budget = b;
    if (b.action === "unknown") return { ...base, action: "hold", reason: "missing_price_evidence_no_new_paid_work", nextStep: "baseline" };
    if (b.action === "hold") return { ...base, action: "hold", reason: "budget_hold_reserve_or_min_output", nextStep: "baseline" };
    if (b.action === "local") return { ...base, action: "local", reason: "verified_local_template_cheaper_within_budget", nextStep: "baseline" };
    return { ...base, action: "review", reason: "local_budget_cap_verified", nextStep: "baseline", cap: b.cap };
  }
  if (s.paidWork === true && s.priceKnown !== true) return { ...base, action: "hold", reason: "missing_price_evidence_no_new_paid_work", nextStep: "baseline" };
  return { ...base, action: "baseline", reason: twoGreenOnly ? "two_green_tests_insufficient_continue" : "baseline_v8_flow", nextStep: "baseline" };
}

// ---------------------------------------------------------------------------
// W11 bounded retry / lost ACK / failed-job cost accounting
// ---------------------------------------------------------------------------
export interface V9RetryDecisionInput {
  jobId: string;
  errorFingerprint?: string;
  revision?: number;
  progress?: boolean;
  maxAttemptsPerRevision?: number;
  alreadySent?: boolean;
  ackUncertain?: boolean;
}
export interface V9RetryDecision {
  ok: boolean;
  code?: string;
  action: "allow" | "replan" | "hold";
  allowRetry: boolean;
  reason: string;
  attempts: number;
  remaining: number;
  revision: number | null;
  newRevision: boolean;
  duplicateSendPrevented: boolean;
  reconcileRequired: boolean;
  stopsPaidRetry: boolean;
}

/**
 * Deterministic retry guard. First attempt for a job/revision is allowed; a repeat of the same
 * error fingerprint on the same revision without progress is refused; progress enables bounded
 * retries; a new revision resets evaluation; uncertain ACK / already-sent never re-sends.
 */
export class V9RetryGuard {
  private readonly records = new Map<string, { fingerprint: string; revision: number; attempts: number; stopped: boolean; progressSeen: boolean }>();
  private readonly uncertain = new Set<string>();
  private readonly sent = new Set<string>();
  private readonly now: () => number;
  constructor(opts: { now?: () => number } = {}) { this.now = typeof opts.now === "function" ? opts.now : Date.now; }

  decide(input: V9RetryDecisionInput): V9RetryDecision {
    const nowMs = Number(this.now());
    const fail = (code: string, reason: string, extra: Partial<V9RetryDecision> = {}): V9RetryDecision => ({
      ok: false, code, action: "hold", allowRetry: false, reason, attempts: extra.attempts ?? 0, remaining: 0,
      revision: extra.revision ?? null, newRevision: extra.newRevision ?? false, duplicateSendPrevented: extra.duplicateSendPrevented ?? false,
      reconcileRequired: extra.reconcileRequired ?? false, stopsPaidRetry: true,
    });
    if (!isObj(input) || typeof input.jobId !== "string" || !ID_RE.test(input.jobId)) return fail("invalid_job_id", "invalid_job_id");
    const jobId = input.jobId;
    const revision = nat(input.revision) ? input.revision : 0;
    const maxAttempts = nat(input.maxAttemptsPerRevision) && (input.maxAttemptsPerRevision as number) >= 1 ? Math.min(10, input.maxAttemptsPerRevision as number) : 3;
    const fingerprint = typeof input.errorFingerprint === "string" && input.errorFingerprint.trim() ? input.errorFingerprint.trim().slice(0, 128) : "unknown_failure";
    if (Number.isNaN(nowMs)) { /* deterministic counter only; clock not needed for decisions */ }
    if (input.alreadySent === true || this.sent.has(jobId)) {
      return fail("already_sent_no_duplicate_send", "already_sent_no_duplicate_send", { revision, duplicateSendPrevented: true });
    }
    if (input.ackUncertain === true || this.uncertain.has(jobId)) {
      this.uncertain.add(jobId);
      return fail("ack_uncertain_no_second_write", "ack_uncertain_reconcile_required", { revision, duplicateSendPrevented: true, reconcileRequired: true });
    }
    const prev = this.records.get(jobId) ?? null;
    if (prev && prev.revision !== revision) {
      // New revision: fresh evaluation; never treat old failures as current evidence.
      const rec = { fingerprint, revision, attempts: 1, stopped: false, progressSeen: input.progress === true };
      this.records.set(jobId, rec);
      return { ok: true, action: "allow", allowRetry: true, reason: "new_revision_new_evaluation", attempts: 1, remaining: maxAttempts - 1, revision, newRevision: true, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: false };
    }
    if (prev) {
      if (prev.stopped) {
        return { ok: true, action: "hold", allowRetry: false, reason: "previous_failure_stopped", attempts: prev.attempts, remaining: 0, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: true };
      }
      if (input.progress !== true) {
        // Same error fingerprint, unchanged revision, no progress => never repeat the same paid attempt.
        if (prev.fingerprint === fingerprint) {
          prev.stopped = true;
          return { ok: true, action: "hold", allowRetry: false, reason: "same_failure_same_revision_no_progress", attempts: prev.attempts, remaining: 0, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: true };
        }
        if (prev.stopped) {
          return { ok: true, action: "hold", allowRetry: false, reason: "previous_failure_stopped", attempts: prev.attempts, remaining: 0, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: true };
        }
      }
      if (prev.attempts >= maxAttempts) {
        prev.stopped = true;
        return { ok: true, action: "hold", allowRetry: false, reason: "retry_limit_reached", attempts: prev.attempts, remaining: 0, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: true };
      }
      const attempts = prev.attempts + 1;
      const rec = { fingerprint, revision, attempts, stopped: false, progressSeen: prev.progressSeen || input.progress === true };
      this.records.set(jobId, rec);
      return { ok: true, action: "replan", allowRetry: true, reason: "bounded_retry_with_progress", attempts, remaining: maxAttempts - attempts, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: false };
    }
    const rec = { fingerprint, revision, attempts: 1, stopped: false, progressSeen: input.progress === true };
    this.records.set(jobId, rec);
    return { ok: true, action: "allow", allowRetry: true, reason: "first_attempt", attempts: 1, remaining: maxAttempts - 1, revision, newRevision: false, duplicateSendPrevented: false, reconcileRequired: false, stopsPaidRetry: false };
  }

  markAckUncertain(jobId: string): { ok: boolean; reconcileRequired: boolean; duplicateSendPrevented: true } {
    if (typeof jobId !== "string" || !ID_RE.test(jobId)) return { ok: false, reconcileRequired: false, duplicateSendPrevented: true };
    this.uncertain.add(jobId);
    return { ok: true, reconcileRequired: true, duplicateSendPrevented: true };
  }
  /** Explicit reconciliation: `sent` permanently blocks resend; `not_sent` clears uncertainty. */
  reconcile(jobId: string, outcome: "sent" | "not_sent"): { ok: boolean; outcome?: "sent" | "not_sent"; allowRetry: boolean; code?: string } {
    if (typeof jobId !== "string" || !ID_RE.test(jobId) || !this.uncertain.has(jobId)) return { ok: false, allowRetry: false, code: "not_uncertain" };
    this.uncertain.delete(jobId);
    if (outcome === "sent") { this.sent.add(jobId); return { ok: true, outcome, allowRetry: false }; }
    if (outcome === "not_sent") return { ok: true, outcome, allowRetry: true };
    return { ok: false, allowRetry: false, code: "invalid_outcome" };
  }
  isUncertain(jobId: string): boolean { return this.uncertain.has(jobId); }
  isSent(jobId: string): boolean { return this.sent.has(jobId); }
}

/** Total cost including failed jobs; unknown cost never becomes zero. */
export function totalJobCostMicro(entries: unknown): {
  known: boolean; totalMicro: number | null; acceptedCount: number; failedCount: number; blockedCount: number;
  failedIncluded: true; costPerAcceptedJobMicro: number | null; unknownJobs: string[];
} {
  const list = Array.isArray(entries) ? entries : [];
  let total = 0n, accepted = 0, failed = 0, blocked = 0;
  const unknownJobs: string[] = [];
  for (const raw of list) {
    if (!isObj(raw)) { unknownJobs.push("invalid_entry"); continue; }
    const status = raw.status;
    const jobId = typeof raw.jobId === "string" ? raw.jobId : "unknown";
    if (status === "accepted") accepted += 1;
    else if (status === "failed") failed += 1;
    else if (status === "blocked") blocked += 1;
    else { unknownJobs.push(jobId); continue; }
    if (nat(raw.costMicro)) total += BigInt(raw.costMicro);
    else unknownJobs.push(jobId);
  }
  const totalSafe = unknownJobs.length ? null : safeBigToNumber(total);
  const per = totalSafe !== null && accepted > 0 ? safeBigToNumber(ceilDivBig(BigInt(totalSafe), BigInt(accepted))) : null;
  return { known: unknownJobs.length === 0 && totalSafe !== null, totalMicro: totalSafe, acceptedCount: accepted, failedCount: failed, blockedCount: blocked, failedIncluded: true, costPerAcceptedJobMicro: per, unknownJobs };
}
