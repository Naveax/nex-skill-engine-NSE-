/**
 * TV9-R-1225 W08/W12: scoped read-only shared analysis + V8-benefit feature governance.
 * - Fingerprint from project, permission scope, worktree, dirty content digest, tool/template
 *   versions and normalized read-only request (canonicalized, never raw content).
 * - Local single-owner + waiter coalescing: concurrent identical requests compute once; different
 *   permissions/revisions stay isolated; opaque digests only.
 * - Unknown remote job after network loss: never a second write; explicit reconcile required.
 * - Local-only evidence verification; no notification/identity claim accepted as evidence.
 * - Per-feature benefit via V8 comparePairs; immediate disable on safety/quality loss;
 *   persistent economic regression quarantines only the costly feature; no auto activation from
 *   insufficient samples; V8 rollback/off/shadow preserved.
 */
import { createHash } from "node:crypto";
import { comparePairs, type ComparePairRow, type ComparePairsResult } from "../v8/policy.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nat = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const REF_RE = /^sha256:[a-f0-9]{64}$/;

export interface V9AnalysisFingerprintInput {
  projectId: string;
  permissionScope: string;
  worktreeDigest: string;
  dirtyContentDigest: string;
  toolVersion: string;
  templateVersion: string;
  normalizedRequest: unknown;
}
export interface V9AnalysisFingerprint {
  ok: true;
  fingerprint: string;
  requestDigest: string;
  keyMaterial: {
    projectId: string; permissionScope: string; worktreeDigest: string; dirtyContentDigest: string;
    toolVersion: string; templateVersion: string;
  };
  readOnly: true;
}

function canonicalize(v: unknown, depth = 0): unknown {
  if (depth > 8) throw new Error("request_too_deep");
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("non_finite_number"); return v; }
  if (Array.isArray(v)) {
    if (v.length > 128) throw new Error("request_array_too_long");
    return v.map((x) => canonicalize(x, depth + 1));
  }
  if (isObj(v)) {
    const keys = Object.keys(v).sort();
    if (keys.length > 128) throw new Error("request_object_too_large");
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (k.length > 64) throw new Error("request_key_too_long");
      out[k] = canonicalize(v[k], depth + 1);
    }
    return out;
  }
  throw new Error("request_value_not_serializable");
}

/** Deterministic scoped fingerprint; canonicalized normalized request digest (no raw content). */
export function computeV9AnalysisFingerprint(input: V9AnalysisFingerprintInput): V9AnalysisFingerprint {
  if (!isObj(input)) throw new TypeError("V9 analysis fingerprint input required");
  for (const k of ["projectId", "permissionScope", "worktreeDigest", "dirtyContentDigest", "toolVersion", "templateVersion"] as const) {
    if (typeof input[k] !== "string" || !input[k].trim() || input[k].length > 200) throw new TypeError("V9 analysis fingerprint field invalid: " + k);
  }
  let requestDigest: string;
  try {
    requestDigest = sha("tv9/analysis-request/v1 " + JSON.stringify(canonicalize(input.normalizedRequest)));
  } catch {
    throw new TypeError("V9 analysis normalizedRequest invalid");
  }
  const keyMaterial = {
    projectId: input.projectId, permissionScope: input.permissionScope, worktreeDigest: input.worktreeDigest,
    dirtyContentDigest: input.dirtyContentDigest, toolVersion: input.toolVersion, templateVersion: input.templateVersion,
  };
  const fingerprint = sha("tv9/analysis/v1 " + JSON.stringify({ ...keyMaterial, requestDigest }));
  return { ok: true, fingerprint, requestDigest, keyMaterial, readOnly: true };
}

export interface V9AnalysisRequest extends V9AnalysisFingerprintInput {
  revision: number;
  analysisId?: string;
  readOnly?: boolean;
}
export interface V9AnalysisResult {
  ok: true;
  fingerprint: string;
  revision: number;
  scope: string;
  digest: string;
  evidenceRef?: string;
  shared: boolean;
  computes: 1 | 0;
  cacheHit: boolean;
  rawContentReturned: false;
  ownerToken?: string;
}

/** Local single-owner/waiter coalescing coordinator (no network, opaque digests only). */
export class V9AnalysisCoordinator {
  private readonly inflight = new Map<string, Promise<{ digest: string; evidenceRef?: string }>>();
  private readonly cache = new Map<string, { digest: string; evidenceRef?: string }>();
  private readonly maxCache: number;
  private readonly now: () => number;
  readonly counters = {
    requests: 0, ownerComputes: 0, sharedConsumers: 0, cacheHits: 0, distinctKeys: 0, failedComputes: 0,
    rawContentRejected: 0, nonReadOnlyRejected: 0, byPermissionScoped: 0,
  };
  constructor(opts: { maxCache?: number; now?: () => number } = {}) {
    this.maxCache = nat(opts.maxCache) ? Math.min(2000, Math.max(1, opts.maxCache)) : 200;
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
  }

  keyOf(req: V9AnalysisRequest): { key: string; fingerprint: string; scope: string } {
    const fp = computeV9AnalysisFingerprint(req);
    return { key: `${fp.fingerprint}|rev:${req.revision}`, fingerprint: fp.fingerprint, scope: fp.keyMaterial.permissionScope };
  }

  async analyze(req: V9AnalysisRequest, compute: (ctx: { fingerprint: string; revision: number; scope: string }) => Promise<{ digest: string; evidenceRef?: string }> | { digest: string; evidenceRef?: string }): Promise<V9AnalysisResult | { ok: false; code: string }> {
    this.counters.requests += 1;
    if (!isObj(req)) return { ok: false, code: "invalid_request" };
    if (req.readOnly === false) { this.counters.nonReadOnlyRejected += 1; return { ok: false, code: "read_only_request_required" }; }
    if (typeof req.revision !== "number" || !Number.isSafeInteger(req.revision) || req.revision < 1) return { ok: false, code: "invalid_revision" };
    if (typeof compute !== "function") return { ok: false, code: "compute_callback_required" };
    let key: string, fingerprint: string, scope: string;
    try { const k = this.keyOf(req); key = k.key; fingerprint = k.fingerprint; scope = k.scope; } catch { this.counters.rawContentRejected += 1; return { ok: false, code: "fingerprint_input_rejected" }; }
    const cached = this.cache.get(key);
    if (cached) {
      this.counters.cacheHits += 1;
      return { ok: true, fingerprint, revision: req.revision, scope, digest: cached.digest, ...(cached.evidenceRef ? { evidenceRef: cached.evidenceRef } : {}), shared: false, computes: 0, cacheHit: true, rawContentReturned: false };
    }
    const existing = this.inflight.get(key);
    if (existing) {
      this.counters.sharedConsumers += 1;
      try {
        const r = await existing;
        return { ok: true, fingerprint, revision: req.revision, scope, digest: r.digest, ...(r.evidenceRef ? { evidenceRef: r.evidenceRef } : {}), shared: true, computes: 0, cacheHit: false, rawContentReturned: false };
      } catch {
        return { ok: false, code: "shared_compute_failed" };
      }
    }
    this.counters.distinctKeys += 1;
    this.counters.ownerComputes += 1;
    const flight = (async () => {
      const res = await compute({ fingerprint, revision: req.revision, scope });
      if (!isObj(res)) throw new Error("compute_result_invalid");
      const digest = res.digest;
      if (typeof digest !== "string" || !DIGEST_RE.test(digest)) throw new Error("compute_digest_invalid");
      const evidenceRef = res.evidenceRef;
      if (evidenceRef !== undefined && (typeof evidenceRef !== "string" || !REF_RE.test(evidenceRef))) throw new Error("compute_evidence_ref_invalid");
      // Only opaque fields are accepted from compute; raw content keys are never stored.
      if (Object.keys(res).some((k) => ["raw", "code", "content", "text"].includes(k.toLowerCase()))) throw new Error("raw_compute_result_rejected");
      return { digest, ...(evidenceRef ? { evidenceRef } : {}) };
    })();
    this.inflight.set(key, flight);
    try {
      const r = await flight;
      if (this.cache.size >= this.maxCache) { const first = this.cache.keys().next().value; if (typeof first === "string") this.cache.delete(first); }
      this.cache.set(key, r);
      return { ok: true, fingerprint, revision: req.revision, scope, digest: r.digest, ...(r.evidenceRef ? { evidenceRef: r.evidenceRef } : {}), shared: false, computes: 1, cacheHit: false, rawContentReturned: false };
    } catch {
      this.counters.failedComputes += 1;
      return { ok: false, code: "compute_failed" };
    } finally {
      this.inflight.delete(key);
    }
  }

  status() {
    return { ...this.counters, inflight: this.inflight.size, cacheEntries: this.cache.size, rawContentStored: false, networkSocketsOpened: 0 };
  }
}

/** Local evidence verification only; notifications and unverified claims never count. */
export function verifyV9LocalEvidence(evidence: unknown, required: { source: string; runId: string; commit: string }): { ok: boolean; code: string; reasons: string[]; localOnly: true } {
  const reasons: string[] = [];
  if (!isObj(evidence)) return { ok: false, code: "evidence_missing", reasons: ["not_object"], localOnly: true };
  if (!isObj(required) || typeof required.source !== "string" || typeof required.runId !== "string" || typeof required.commit !== "string") return { ok: false, code: "required_identity_invalid", reasons: ["required_identity_invalid"], localOnly: true };
  if (evidence.fromNotification === true) reasons.push("notification_cannot_supply_evidence");
  if (evidence.locallyVerified !== true) reasons.push("not_locally_verified");
  if (evidence.source !== required.source) reasons.push("source_mismatch");
  if (evidence.runId !== required.runId) reasons.push("runid_mismatch");
  if (evidence.commit !== required.commit) reasons.push("commit_mismatch");
  if (typeof evidence.digest !== "string" || !DIGEST_RE.test(evidence.digest)) reasons.push("digest_missing_or_invalid");
  const code = reasons.length === 0 ? "verified_local" : reasons[0];
  return { ok: reasons.length === 0, code, reasons, localOnly: true };
}

/**
 * Unknown remote job write gate: after network loss/ACK unknown, a second write is refused until
 * explicit reconciliation. `send` must never use live network in tests (injected local stub only).
 */
export class V9RemoteWriteGate {
  private readonly sent = new Set<string>();
  private readonly uncertain = new Set<string>();
  private readonly inflight = new Set<string>();
  readonly counters = { writesAllowed: 0, writesSucceeded: 0, ackUncertain: 0, duplicateWritePrevented: 0, reconciles: 0 };

  async write(key: string, send: (key: string) => Promise<unknown> | unknown): Promise<{ ok: boolean; code: string; key: string; duplicateWritePrevented?: boolean; reconcileRequired?: boolean }> {
    if (typeof key !== "string" || !ID_RE.test(key) || typeof send !== "function") return { ok: false, code: "invalid_remote_write_request", key: typeof key === "string" ? key.slice(0, 64) : "" };
    if (this.sent.has(key)) { this.counters.duplicateWritePrevented += 1; return { ok: false, code: "already_sent_no_second_write", key, duplicateWritePrevented: true }; }
    if (this.uncertain.has(key)) { this.counters.duplicateWritePrevented += 1; return { ok: false, code: "ack_unknown_no_second_write", key, duplicateWritePrevented: true, reconcileRequired: true }; }
    if (this.inflight.has(key)) { this.counters.duplicateWritePrevented += 1; return { ok: false, code: "in_flight_no_second_write", key, duplicateWritePrevented: true }; }
    this.inflight.add(key); this.counters.writesAllowed += 1;
    try {
      await send(key);
      this.sent.add(key); this.counters.writesSucceeded += 1;
      return { ok: true, code: "sent", key };
    } catch {
      this.uncertain.add(key); this.counters.ackUncertain += 1;
      return { ok: false, code: "ack_unknown_reconcile_required", key, duplicateWritePrevented: true, reconcileRequired: true };
    } finally {
      this.inflight.delete(key);
    }
  }
  reconcile(key: string, outcome: "applied" | "not_applied"): { ok: boolean; key?: string; code?: string } {
    if (typeof key !== "string" || !this.uncertain.has(key)) return { ok: false, code: "not_uncertain" };
    this.uncertain.delete(key); this.counters.reconciles += 1;
    if (outcome === "applied") { this.sent.add(key); return { ok: true, key, code: "reconciled_applied" }; }
    if (outcome === "not_applied") return { ok: true, key, code: "reconciled_not_applied_retry_allowed" };
    return { ok: false, code: "invalid_outcome" };
  }
  isUncertain(key: string): boolean { return this.uncertain.has(key); }
  isSent(key: string): boolean { return this.sent.has(key); }
}

// ---------------------------------------------------------------------------
// W12 per-feature benefit via V8 comparePairs + immediate disable / quarantine / no auto activation
// ---------------------------------------------------------------------------
export interface V9FeatureBenefit {
  state: "unknown" | "review" | "rollback";
  compared: boolean;
  n?: number;
  change?: number;
  perWinA?: number;
  perWinB?: number;
  rollbackRequired: boolean;
  modeledOnly: false;
}
export function evaluateV9PerFeatureBenefits(features: unknown): {
  ok: boolean;
  results: Record<string, V9FeatureBenefit>;
  unknownFeatures: string[];
  comparedCount: number;
  rollbackFeatures: string[];
} {
  const out: Record<string, V9FeatureBenefit> = {};
  const unknownFeatures: string[] = [];
  const rollbackFeatures: string[] = [];
  if (!isObj(features)) return { ok: false, results: out, unknownFeatures, comparedCount: 0, rollbackFeatures };
  for (const feature of Object.keys(features).sort()) {
    if (!ID_RE.test(feature)) continue;
    const rows = features[feature];
    let r: ComparePairsResult;
    try { r = comparePairs(Array.isArray(rows) ? (rows as ComparePairRow[]) : null); } catch { r = { state: "unknown" }; }
    if (r.state === "unknown") {
      out[feature] = { state: "unknown", compared: false, rollbackRequired: false, modeledOnly: false };
      unknownFeatures.push(feature);
    } else {
      out[feature] = {
        state: r.state, compared: true, n: r.n, change: r.change, perWinA: r.perWinA, perWinB: r.perWinB,
        rollbackRequired: r.state === "rollback", modeledOnly: false,
      };
      if (r.state === "rollback") rollbackFeatures.push(feature);
    }
  }
  return { ok: true, results: out, unknownFeatures, comparedCount: Object.values(out).filter((x) => x.compared).length, rollbackFeatures };
}

export interface V9FeatureState {
  feature: string;
  enabled: boolean;
  state: "enabled" | "review" | "watch" | "quarantined" | "disabled" | "unknown";
  action: string;
  reason: string;
  rollbackToV8: boolean;
  otherFeaturesTouched: false;
  liveConfigTouched: false;
  consecutiveRegressions: number;
  comparedRows: number;
}
export class V9FeatureGate {
  private readonly states = new Map<string, V9FeatureState>();
  private readonly minSamples: number;
  private readonly quarantineAfter: number;
  constructor(opts: { minSamples?: number; quarantineAfter?: number } = {}) {
    this.minSamples = nat(opts.minSamples) && opts.minSamples > 0 ? opts.minSamples : 20;
    this.quarantineAfter = nat(opts.quarantineAfter) && opts.quarantineAfter > 0 ? opts.quarantineAfter : 2;
  }
  evaluate(feature: string, signals: { rows?: ComparePairRow[]; safetyLoss?: boolean; qualityLoss?: boolean; sampleCount?: number } = {}): V9FeatureState {
    if (typeof feature !== "string" || !ID_RE.test(feature)) throw new TypeError("invalid feature id");
    const prev = this.states.get(feature) ?? null;
    const mk = (patch: Partial<V9FeatureState>): V9FeatureState => {
      const s: V9FeatureState = {
        feature, enabled: prev?.enabled ?? false, state: prev?.state ?? "unknown", action: "hold", reason: "no_verdict",
        rollbackToV8: false, otherFeaturesTouched: false, liveConfigTouched: false,
        consecutiveRegressions: prev?.consecutiveRegressions ?? 0, comparedRows: prev?.comparedRows ?? 0, ...patch,
      };
      this.states.set(feature, s);
      return s;
    };
    if (signals.safetyLoss === true || signals.qualityLoss === true) {
      return mk({ enabled: false, state: "disabled", action: "disable", reason: signals.qualityLoss === true ? "quality_loss_immediate_disable" : "safety_loss_immediate_disable", rollbackToV8: true });
    }
    const rows = Array.isArray(signals.rows) ? signals.rows : [];
    let r: ComparePairsResult;
    try { r = comparePairs(rows); } catch { r = { state: "unknown" }; }
    if (r.state === "unknown") return mk({ enabled: false, state: "unknown", action: "hold_no_activation", reason: "insufficient_or_unknown_samples", comparedRows: rows.length });
    if (r.state === "rollback") {
      const count = (prev?.consecutiveRegressions ?? 0) + 1;
      if (count >= this.quarantineAfter) {
        return mk({ enabled: false, state: "quarantined", action: "quarantine", reason: "persistent_economic_regression", rollbackToV8: true, consecutiveRegressions: count, comparedRows: rows.length });
      }
      return mk({ enabled: false, state: "watch", action: "hold", reason: "economic_regression_window", rollbackToV8: false, consecutiveRegressions: count, comparedRows: rows.length });
    }
    // Positive/review: never auto-activate; require explicit manual activation with enough samples.
    return mk({ enabled: prev?.state === "enabled" ? prev.enabled : false, state: "review", action: "review", reason: "benefit_positive_manual_activation_required", consecutiveRegressions: 0, comparedRows: rows.length });
  }
  /** No automatic activation, especially from insufficient samples. */
  requestActivation(feature: string, opts: { sampleCount?: number; manualApproval?: boolean } = {}): { activated: boolean; code?: string; reason: string; liveConfigTouched: false } {
    const s = this.states.get(feature);
    if (!s) return { activated: false, code: "feature_not_evaluated", reason: "evaluate_first", liveConfigTouched: false };
    if (s.state === "disabled" || s.state === "quarantined") return { activated: false, code: "feature_disabled_or_quarantined", reason: s.reason, liveConfigTouched: false };
    if (s.state === "unknown" || s.state === "watch") return { activated: false, code: "insufficient_or_unknown_samples", reason: "no_auto_activation_without_settled_benefit_evidence", liveConfigTouched: false };
    const samples = nat(opts.sampleCount) ? opts.sampleCount : s.comparedRows;
    if ((samples as number) < this.minSamples) return { activated: false, code: "insufficient_samples", reason: "no_auto_activation_from_insufficient_samples", liveConfigTouched: false };
    if (opts.manualApproval !== true) return { activated: false, code: "manual_approval_required", reason: "no_auto_activation_requires_manual_approval", liveConfigTouched: false };
    this.states.set(feature, { ...s, enabled: true, state: "enabled", action: "enabled", reason: "manual_activation_with_sufficient_samples" });
    return { activated: true, reason: "manual_activation_with_sufficient_samples", liveConfigTouched: false };
  }
  rollbackToV8(): { action: "rollback-v8"; v9Mode: "off"; v8Preserved: true; liveConfigTouched: false; disabledFeatures: string[] } {
    const disabledFeatures: string[] = [];
    for (const [f, s] of this.states) { disabledFeatures.push(f); this.states.set(f, { ...s, enabled: false, state: "disabled", action: "rollback-v8", reason: "global_rollback_to_v8", rollbackToV8: true }); }
    return { action: "rollback-v8", v9Mode: "off", v8Preserved: true, liveConfigTouched: false, disabledFeatures: disabledFeatures.sort() };
  }
  getState(feature: string): V9FeatureState | null { return this.states.get(feature) ?? null; }
  snapshot(): Array<Pick<V9FeatureState, "feature" | "enabled" | "state" | "action" | "reason">> {
    return [...this.states.values()].sort((a, b) => (a.feature < b.feature ? -1 : 1)).map((s) => ({ feature: s.feature, enabled: s.enabled, state: s.state, action: s.action, reason: s.reason }));
  }
}
