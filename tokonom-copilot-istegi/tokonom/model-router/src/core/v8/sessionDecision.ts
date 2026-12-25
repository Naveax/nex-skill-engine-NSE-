/**
 * TV8-R-1225: provider-cost-aware session boundary decision and guarded one-time session transfer.
 * Builds sessionPlan costs from provider-specific prices, observed cache behavior, summary/reread,
 * lost-quality and retry costs. Missing price/probability => keep. Transfer only at a complete
 * boundary in isolated tests through an officially supported client adapter; verify then move
 * ownership once, keep old session recoverable, roll back on failure. No OpenCode DB writes.
 */
import { sessionPlan, type SessionAction } from "./policy.ts";

export interface ProviderTokenPrices {
  currency: string;
  /** Same account/currency unit per token (e.g. micro-USD per token). */
  cacheHitPerToken: number;
  cacheMissPerToken: number;
  outputPerToken: number;
  verified: boolean;
  provider: string;
}

export interface SessionDecisionFacts {
  authorized: boolean;
  boundaryComplete: boolean;
  idle: boolean;
  recoverable: boolean;
  revisionVerified: boolean;
  unsettled: boolean;
  qualityVerified: boolean;
  historyTokens: number;
  capsuleTokens: number;
  remainingTurns: number;
  prices: ProviderTokenPrices | null;
  observedCacheMissRate?: number | null;
  coldProbability?: number | null;
  summaryTokens?: number;
  rereadTokens?: number;
  rereadCacheHitRate?: number;
  lostQualityProbability?: number;
  lostQualityCost?: number;
  retryProbability?: number;
  retryCost?: number;
}

export interface SessionCostBreakdown {
  keepCost: number | null;
  freshCost: number | null;
  grossSaved: number | null;
  margin: 0.15;
  overheadComponents: { summaryGeneration: number; reread: number | null; lostQualityExpected: number | null; retryExpected: number | null };
  unit: string | null;
}

export interface SessionDecision {
  schema: "tv8.sessionDecision.v1";
  action: SessionAction;
  reason: string;
  engineAction: SessionAction;
  planInput: Record<string, unknown> | null;
  breakdown: SessionCostBreakdown;
  costEvidence: "known" | "unknown";
  historyOnlyThreshold: false;
  rawContentStored: false;
}

/**
 * Convert provider prices given per million tokens in one currency to the same-currency unit per
 * token, or return null when price/currency evidence is missing/unverified.
 */
export function pricesPerMillionToPerToken(input: {
  provider: string;
  currency: string;
  cacheHitPerMillion: number | null | undefined;
  cacheMissPerMillion: number | null | undefined;
  outputPerMillion: number | null | undefined;
  verified: boolean;
}): ProviderTokenPrices | null {
  if (!input || input.verified !== true || !input.currency || !input.provider) return null;
  const hit = input.cacheHitPerMillion, miss = input.cacheMissPerMillion, out = input.outputPerMillion;
  if (typeof hit !== "number" || typeof miss !== "number" || typeof out !== "number" || ![hit, miss, out].every((x) => Number.isFinite(x) && x >= 0) || miss === 0 || hit > miss) return null;
  // USD per million tokens -> micro-USD per token has the same numeric value; generic units use direct scaling by 1e-6 if not micro.
  const scale = /micro/i.test(input.currency) ? 1 : 1e-6;
  return { provider: input.provider, currency: input.currency, cacheHitPerToken: hit * scale, cacheMissPerToken: miss * scale, outputPerToken: out * scale, verified: true };
}

export function evaluateSessionDecision(facts: SessionDecisionFacts): SessionDecision {
  const missing = (reason: string): SessionDecision => ({
    schema: "tv8.sessionDecision.v1", action: "keep", reason, engineAction: "keep", planInput: null,
    breakdown: { keepCost: null, freshCost: null, grossSaved: null, margin: 0.15, overheadComponents: { summaryGeneration: 0, reread: null, lostQualityExpected: null, retryExpected: null }, unit: facts.prices?.currency ?? null },
    costEvidence: "unknown", historyOnlyThreshold: false, rawContentStored: false,
  });
  if (!facts || facts.authorized !== true) return missing("session_not_authorized");
  if (!facts.prices || facts.prices.verified !== true || !Number.isFinite(facts.prices.cacheHitPerToken) || !Number.isFinite(facts.prices.cacheMissPerToken) || !Number.isFinite(facts.prices.outputPerToken) ||
    facts.prices.cacheMissPerToken <= 0 || facts.prices.cacheHitPerToken > facts.prices.cacheMissPerToken) return missing("missing_price_evidence");
  const coldFromObserved = typeof facts.observedCacheMissRate === "number" && Number.isFinite(facts.observedCacheMissRate) ? facts.observedCacheMissRate : null;
  const p = typeof facts.coldProbability === "number" && Number.isFinite(facts.coldProbability) ? facts.coldProbability : coldFromObserved;
  if (p === null || p === undefined || p < 0 || p > 1) return missing("missing_probability_evidence");
  const summaryTokens = Math.max(0, Math.floor(facts.summaryTokens ?? facts.capsuleTokens));
  const summaryGeneration = summaryTokens * facts.prices.outputPerToken;
  const rereadTokens = typeof facts.rereadTokens === "number" && facts.rereadTokens >= 0 ? facts.rereadTokens : 0;
  const hitRate = typeof facts.rereadCacheHitRate === "number" && facts.rereadCacheHitRate >= 0 && facts.rereadCacheHitRate <= 1 ? facts.rereadCacheHitRate : p <= 0.5 ? 1 : 0;
  const reread = rereadTokens * (hitRate * facts.prices.cacheHitPerToken + (1 - hitRate) * facts.prices.cacheMissPerToken);
  const qProb = typeof facts.lostQualityProbability === "number" && facts.lostQualityProbability >= 0 && facts.lostQualityProbability <= 1 ? facts.lostQualityProbability : 0;
  const qCost = typeof facts.lostQualityCost === "number" && facts.lostQualityCost >= 0 ? facts.lostQualityCost : 0;
  const lostQualityExpected = qProb * qCost;
  const rProb = typeof facts.retryProbability === "number" && facts.retryProbability >= 0 && facts.retryProbability <= 1 ? facts.retryProbability : 0;
  const rCost = typeof facts.retryCost === "number" && facts.retryCost >= 0 ? facts.retryCost : 0;
  const retryExpected = rProb * rCost;
  const overhead = summaryGeneration + reread + lostQualityExpected + retryExpected;
  const planInput = {
    authorized: true,
    boundary: facts.boundaryComplete === true,
    idle: facts.idle === true,
    complete: facts.boundaryComplete === true,
    recoverable: facts.recoverable === true,
    revisionVerified: facts.revisionVerified === true,
    unsettled: facts.unsettled === true,
    qualityVerified: facts.qualityVerified === true,
    history: facts.historyTokens,
    capsule: facts.capsuleTokens,
    turns: facts.remainingTurns,
    hit: facts.prices.cacheHitPerToken,
    miss: facts.prices.cacheMissPerToken,
    overhead,
    coldProbability: p,
  };
  const engine = sessionPlan(planInput);
  const keep = facts.historyTokens * ((facts.remainingTurns) * facts.prices.cacheHitPerToken + p * (facts.prices.cacheMissPerToken - facts.prices.cacheHitPerToken));
  const fresh = facts.capsuleTokens * (facts.prices.cacheMissPerToken + (facts.remainingTurns - 1) * facts.prices.cacheHitPerToken) + overhead;
  const known = Number.isFinite(keep) && Number.isFinite(fresh);
  let action: SessionAction = engine;
  let reason = engine === "propose-new" ? "fresh_cost_below_85pct_margin" : engine === "hold" ? "session_plan_hold" : "cost_or_boundary_unfavorable";
  if (engine === "propose-new" && !(p >= 0 && p <= 1 && facts.capsuleTokens > 0 && facts.capsuleTokens <= 30000 && facts.remainingTurns >= 1)) {
    action = "keep";
    reason = "invalid_plan_bounds";
  }
  if (!(facts.historyTokens > facts.capsuleTokens) || facts.capsuleTokens <= 0 || facts.remainingTurns < 1 || p < 0 || p > 1 || !known) {
    action = "keep";
    reason = "cost_evidence_incomplete_or_invalid";
  }
  return {
    schema: "tv8.sessionDecision.v1",
    action,
    reason,
    engineAction: engine,
    planInput,
    breakdown: {
      keepCost: known ? keep : null, freshCost: known ? fresh : null, grossSaved: known ? keep - fresh : null, margin: 0.15,
      overheadComponents: { summaryGeneration, reread, lostQualityExpected, retryExpected }, unit: facts.prices.currency,
    },
    costEvidence: known ? "known" : "unknown",
    historyOnlyThreshold: false,
    rawContentStored: false,
  };
}

export interface SessionBoundaryFacts {
  authorized: boolean;
  identityVerified: boolean;
  permissionOk: boolean;
  revisionVerified: boolean;
  complete: boolean;
  idle: boolean;
  recoverable: boolean;
  queueEmpty: boolean;
  pendingTools: readonly string[];
  unsettled: boolean;
}

export interface OfficialClientAdapter {
  name: string;
  supported: boolean;
  createTarget(input: { transferId: string; fromSession: string; toSession: string }): Promise<{ ok: boolean; handle?: string; code?: string }> | { ok: boolean; handle?: string; code?: string };
  moveOwnership(input: { transferId: string; fromSession: string; toSession: string; targetHandle: string }): Promise<{ ok: boolean; code?: string; uncertain?: boolean }> | { ok: boolean; code?: string; uncertain?: boolean };
  rollbackOwnership?(input: { transferId: string; fromSession: string; toSession: string; targetHandle: string }): Promise<{ ok: boolean; code?: string }> | { ok: boolean; code?: string };
}

export interface SessionTransferRecord {
  transferId: string;
  fromSession: string;
  toSession: string;
  state: "kept" | "target_created" | "moved" | "rolled_back" | "reconcile_required" | "failed";
  targetHandle: string | null;
  oldSessionRecoverable: true;
  ownershipTransfers: number;
  adapterName: string | null;
  code: string;
  dbWrites: 0;
}

/** Verify boundary + adapter; without an official adapter returns recommendation-only (no handoff). */
export function planSessionTransfer(input: {
  decision: SessionDecision;
  boundary: SessionBoundaryFacts;
  isolatedTest: boolean;
  adapter: OfficialClientAdapter | null;
  transferId: string;
  fromSession: string;
  toSession: string;
}): { ok: boolean; applied: false; action: SessionAction; reason: string; recommendationOnly: boolean; transfer: SessionTransferRecord } {
  const base: SessionTransferRecord = {
    transferId: input.transferId, fromSession: input.fromSession, toSession: input.toSession, state: "kept",
    targetHandle: null, oldSessionRecoverable: true, ownershipTransfers: 0, adapterName: input.adapter?.name ?? null, code: "NOT_TRANSFERRED", dbWrites: 0,
  };
  const b = input.boundary;
  const boundaryOk = !!b && b.authorized === true && b.identityVerified === true && b.permissionOk === true && b.revisionVerified === true &&
    b.complete === true && b.idle === true && b.recoverable === true && b.queueEmpty === true &&
    Array.isArray(b.pendingTools) && b.pendingTools.length === 0 && b.unsettled === false;
  if (input.decision.action !== "propose-new") {
    return { ok: true, applied: false, action: "keep", reason: input.decision.reason, recommendationOnly: false, transfer: { ...base, code: "DECISION_KEEP" } };
  }
  if (!boundaryOk) {
    return { ok: true, applied: false, action: "keep", reason: "boundary_or_trust_incomplete", recommendationOnly: false, transfer: { ...base, code: "BOUNDARY_REJECTED" } };
  }
  if (!input.isolatedTest) {
    return { ok: true, applied: false, action: "propose-new", reason: "transfer_requires_isolated_test", recommendationOnly: true, transfer: { ...base, code: "NOT_ISOLATED_TEST" } };
  }
  if (!input.adapter || input.adapter.supported !== true || typeof input.adapter.createTarget !== "function" || typeof input.adapter.moveOwnership !== "function") {
    return { ok: true, applied: false, action: "propose-new", reason: "client_adapter_unavailable", recommendationOnly: true, transfer: { ...base, code: "CLIENT_ADAPTER_UNAVAILABLE" } };
  }
  return { ok: true, applied: false, action: "propose-new", reason: "ready_to_transfer", recommendationOnly: false, transfer: { ...base, code: "READY" } };
}

/** Verify, create target, then move ownership once. Idempotent per transferId; old session stays recoverable. */
export async function performVerifiedSessionTransfer(input: {
  decision: SessionDecision;
  boundary: SessionBoundaryFacts;
  isolatedTest: boolean;
  adapter: OfficialClientAdapter | null;
  transferId: string;
  fromSession: string;
  toSession: string;
  already?: Map<string, SessionTransferRecord>;
}): Promise<{ ok: boolean; applied: boolean; action: SessionAction; reason: string; recommendationOnly: boolean; transfer: SessionTransferRecord }> {
  const existing = input.already?.get(input.transferId);
  if (existing) return { ok: existing.state === "moved" || existing.state === "kept" || existing.state === "rolled_back" || existing.state === "reconcile_required", applied: existing.state === "moved", action: existing.state === "kept" ? "keep" : "propose-new", reason: "idempotent_existing_transfer", recommendationOnly: false, transfer: existing };
  const planned = planSessionTransfer(input);
  if (planned.transfer.code !== "READY" || !input.adapter) {
    input.already?.set(input.transferId, planned.transfer);
    return { ...planned, transfer: planned.transfer };
  }
  const rec: SessionTransferRecord = { ...planned.transfer, state: "kept" };
  const adapter = input.adapter;
  let target: { ok: boolean; handle?: string; code?: string };
  try {
    target = await adapter.createTarget({ transferId: input.transferId, fromSession: input.fromSession, toSession: input.toSession });
  } catch {
    target = { ok: false, code: "TARGET_CREATE_EXCEPTION" };
  }
  if (!target || target.ok !== true || typeof target.handle !== "string" || !target.handle) {
    const failed = { ...rec, state: "failed" as const, code: target?.code ?? "TARGET_CREATE_FAILED" };
    input.already?.set(input.transferId, failed);
    return { ok: false, applied: false, action: "keep", reason: failed.code, recommendationOnly: false, transfer: failed };
  }
  rec.targetHandle = target.handle;
  rec.state = "target_created";
  // Re-validate boundary/trust immediately before the single ownership move.
  const b = input.boundary;
  const stillValid = b.authorized === true && b.identityVerified === true && b.permissionOk === true && b.revisionVerified === true && b.complete === true && b.idle === true && b.recoverable === true && b.queueEmpty === true && b.pendingTools.length === 0 && b.unsettled === false;
  if (!stillValid) {
    const kept = { ...rec, state: "kept" as const, code: "TRUST_CHANGED_BEFORE_MOVE" };
    input.already?.set(input.transferId, kept);
    return { ok: true, applied: false, action: "keep", reason: kept.code, recommendationOnly: false, transfer: kept };
  }
  let move: { ok: boolean; code?: string; uncertain?: boolean };
  try {
    move = await adapter.moveOwnership({ transferId: input.transferId, fromSession: input.fromSession, toSession: input.toSession, targetHandle: target.handle });
  } catch {
    move = { ok: false, code: "MOVE_EXCEPTION", uncertain: true };
  }
  if (!move || move.ok !== true) {
    if (move?.uncertain === true) {
      const uncertain = { ...rec, state: "reconcile_required" as const, code: "MOVE_OUTCOME_UNCERTAIN_RECONCILE_BEFORE_RETRY", ownershipTransfers: 0 };
      input.already?.set(input.transferId, uncertain);
      return { ok: false, applied: false, action: "keep", reason: uncertain.code, recommendationOnly: false, transfer: uncertain };
    }
    let rolled = false;
    if (typeof adapter.rollbackOwnership === "function") {
      try { rolled = (await adapter.rollbackOwnership({ transferId: input.transferId, fromSession: input.fromSession, toSession: input.toSession, targetHandle: target.handle })).ok === true; } catch { rolled = false; }
    }
    const failed = { ...rec, state: rolled ? "rolled_back" as const : "failed" as const, code: move?.code ?? "MOVE_FAILED", oldSessionRecoverable: true as const, ownershipTransfers: 0 };
    input.already?.set(input.transferId, failed);
    return { ok: false, applied: false, action: "keep", reason: failed.code, recommendationOnly: false, transfer: failed };
  }
  rec.state = "moved";
  rec.code = "OWNERSHIP_MOVED_ONCE";
  rec.ownershipTransfers = 1;
  input.already?.set(input.transferId, rec);
  return { ok: true, applied: true, action: "propose-new", reason: rec.code, recommendationOnly: false, transfer: rec };
}
