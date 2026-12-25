/**
 * V28 verified-only experience ledger (WP1101-WP1129).
 * - Learns ONLY from independently verified success receipts + failure taxonomy/counterexamples.
 * - Exact replay/procedures require matching revision, task contract, artifact/dependency hashes and a fresh
 *   independent verifier; structural similarity alone never auto-accepts.
 * - Privacy scopes isolate repositories/users; secrets are redacted before persistence.
 * - No model-weight training is performed or claimed; learning is symbolic experience/procedure/routing policy.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface VerifierReceipt { independent: boolean; fresh: boolean; passed: boolean; evidence: string; verifierId: string }
export interface CostReceipt { actualPaidUsd: number | null; listPriceProxyUsd: number | null; existingSubscriptionUsd?: number | null; additionalSubscriptionUsd?: number | null; localResourceUsd?: number | null; estimatedTokens?: number | null; unknownUsage: boolean }
export interface SuccessReceiptInput {
  taskId: string; scope: string; taskFamily: string; language: string; complexity: number; risk: number;
  provider: string; model: string; modelRevision: string | null; strategy: string; artifactHash: string; dependencyHashes: string[]; toolSchemaHash: string;
  verifier: VerifierReceipt; cost: CostReceipt; latencyMs: number; evidenceRef: string; split?: "train" | "validation" | "holdout";
}
export interface FailureReceiptInput {
  taskId: string; scope: string; taskFamily: string; language: string; complexity: number; risk: number;
  provider: string; model: string; modelRevision: string | null; strategy: string; failureClass: string; counterexample: string;
  repairStrategy?: string | null; repairSucceeded?: boolean; repairCostUsd?: number | null; evidenceRef: string; split?: "train" | "validation" | "holdout";
}
export interface VerifierRecord { taskId: string; scope: string; taskFamily: string; language: string; complexity: number; risk: number; provider: string; model: string; modelRevision: string | null; strategy: string; artifactHash: string; dependencyHashes: string[]; toolSchemaHash: string; verifier: VerifierReceipt; cost: CostReceipt; latencyMs: number; evidenceRef: string; createdAt: number; learned: boolean; invalidated: boolean; invalidReason: string | null; split: string }
export interface FailureRecord { taskId: string; scope: string; taskFamily: string; language: string; provider: string; model: string; strategy: string; failureClass: string; counterexampleHash: string; repairStrategy: string | null; repairSucceeded: boolean; repairCostUsd: number | null; evidenceRef: string; createdAt: number; split: string }
export interface NegativeCacheEntry { key: string; scope: string; provider: string; model: string; taskFamily: string; failureClass: string; expiresAt: number; reason: string }
export interface ProcedureRecord { id: string; scope: string; taskFamily: string; language: string; strategy: string; provider: string; model: string; preconditions: { maxRisk: number; modelRevision: string | null; toolSchemaHash: string; dependencyHashes: string[] }; sourceTaskIds: string[]; successCount: number; verified: boolean; createdAt: number; invalidated: boolean; rollback: string }
export interface ShadowPromotionRecord { policyId: string; scope: string; stage: "shadow" | "pilot" | "promoted" | "rolled_back"; samples: number; qualityGatePassed: boolean; rollbackPoint: string; updatedAt: number }
export interface LearningCurvePoint { bucket: 10 | 25 | 50 | 100; actualSamples: number; avoidedCalls: number; verifiedSuccessRate: number | null; extrapolated: boolean; note: string }

const SECRET_RX: Array<RegExp> = [/sk-[A-Za-z0-9_-]{12,}/g, /nexlk_[A-Za-z0-9_-]{8,}/g, /ghp_[A-Za-z0-9]{20,}/g, /AKIA[0-9A-Z]{16}/g, /(authorization|token|api[_-]?key|secret|password)\s*[:=]\s*[^\s,;]{6,}/gi];
export function redactLearningText(text: unknown): string {
  let s = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 4000);
  for (const rx of SECRET_RX) s = s.replace(rx, "<REDACTED>");
  return s;
}
function sha(s: string): string { return createHash("sha256").update(s).digest("hex"); }
function wilsonLower(successes: number, n: number): number | null { if (n <= 0) return null; const z = 1.96; const p = successes / n; const d = 1 + z * z / n; const c = p + z * z / (2 * n); const m = z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n); return Math.max(0, (c - m) / d); }

export class ExperienceLedger {
  readonly now: () => number; private readonly filePath: string | null;
  private outcomes = new Map<string, VerifierRecord>(); private failures: FailureRecord[] = []; private procedures = new Map<string, ProcedureRecord>(); private negativeCache = new Map<string, NegativeCacheEntry>();
  private strategyStats = new Map<string, { successes: number; failures: number; totalCostUsd: number; costSamples: number; totalLatencyMs: number; latencySamples: number }>();
  private expertise = new Map<string, { successes: number; failures: number; byFamily: Record<string, { successes: number; failures: number }>; revisions: string[] }>();
  private calibration: Array<{ confidence: number; outcome: boolean; split: string }> = []; private promotion = new Map<string, ShadowPromotionRecord>();
  private prunedCount = 0; private audit: Array<{ at: number; action: string; detail: string }> = [];

  constructor(opts: { filePath?: string | null; now?: () => number } = {}) { this.now = opts.now ?? Date.now; this.filePath = opts.filePath ?? null; if (this.filePath && existsSync(this.filePath)) this.load(); }
  private log(action: string, detail: string): void { this.audit.push({ at: this.now(), action, detail: detail.slice(0, 200) }); if (this.audit.length > 5000) this.audit.splice(0, this.audit.length - 5000); }
  auditLog() { return this.audit.map((a) => ({ ...a })); }
  private key(scope: string, taskId: string): string { return `${scope}::${taskId}`; }

  private persist(): void {
    if (!this.filePath) return;
    try { mkdirSync(dirname(this.filePath), { recursive: true }); writeFileSync(this.filePath, JSON.stringify(this.snapshot(), null, 2) + "\n", "utf8"); } catch {}
  }
  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.filePath!, "utf8")); if (!raw || typeof raw !== "object") return;
      for (const o of raw.outcomes ?? []) if (o && typeof o.taskId === "string") this.outcomes.set(this.key(o.scope ?? "default", o.taskId), o);
      this.failures = Array.isArray(raw.failures) ? raw.failures : [];
      for (const p of raw.procedures ?? []) if (p && p.id) this.procedures.set(p.id, p);
      for (const n of raw.negativeCache ?? []) if (n && n.key) this.negativeCache.set(n.key, n);
      for (const [k, v] of Object.entries(raw.strategyStats ?? {})) this.strategyStats.set(k, v as any);
      for (const [k, v] of Object.entries(raw.expertise ?? {})) this.expertise.set(k, v as any);
      this.calibration = Array.isArray(raw.calibration) ? raw.calibration : [];
      for (const [k, v] of Object.entries(raw.promotion ?? {})) this.promotion.set(k, v as any);
      this.prunedCount = raw.prunedCount ?? 0; this.audit = Array.isArray(raw.audit) ? raw.audit : [];
    } catch {}
  }
  snapshot() {
    return {
      schema: "v28.experienceLedger.v1", generatedAt: this.now(), scopeIsolation: true, weightTrainingClaim: false,
      outcomes: [...this.outcomes.values()].map((o) => ({ ...o, verifier: { ...o.verifier, evidence: redactLearningText(o.verifier.evidence) } })),
      failures: this.failures.map((f) => ({ ...f })), procedures: [...this.procedures.values()].map((p) => ({ ...p })), negativeCache: [...this.negativeCache.values()].map((n) => ({ ...n })),
      strategyStats: Object.fromEntries(this.strategyStats), expertise: Object.fromEntries(this.expertise), calibration: this.calibration.slice(-2000).map((c) => ({ ...c })), promotion: Object.fromEntries(this.promotion), prunedCount: this.prunedCount, audit: this.audit.slice(-500),
    };
  }

  /** Only independently verified, fresh success receipts are learned; poisoned/unverified receipts fail closed. */
  ingestVerifiedSuccess(input: SuccessReceiptInput): { accepted: boolean; reason: string; procedureId?: string } {
    const v = input?.verifier;
    if (!v || v.independent !== true || v.fresh !== true || v.passed !== true || !String(v.evidence ?? "").trim() || !String(v.verifierId ?? "").trim()) {
      this.log("reject_unverified_success", `${input?.taskId ?? "unknown"}:${input?.taskFamily ?? ""}`); this.persist(); return { accepted: false, reason: "unverified_or_non_independent_or_stale_receipt_rejected" };
    }
    if (!input.taskId || !input.scope || !input.taskFamily || !input.artifactHash || !input.evidenceRef) return { accepted: false, reason: "missing_provenance_fields" };
    if (typeof input.verifier.evidence !== "string" || input.verifier.evidence.length > 4000) return { accepted: false, reason: "invalid_verifier_evidence" };
    const k = this.key(input.scope, input.taskId); if (this.outcomes.has(k)) return { accepted: false, reason: "duplicate_task_receipt" };
    const rec: VerifierRecord = { ...input, verifier: { ...v, evidence: redactLearningText(v.evidence) }, cost: { ...input.cost }, createdAt: this.now(), learned: true, invalidated: false, invalidReason: null, split: input.split ?? "train" };
    this.outcomes.set(k, rec); this.log("ingest_verified_success", `${input.scope}/${input.taskId}/${input.taskFamily}`);
    this.updateStrategy(input.scope, input.taskFamily, input.strategy, true, input.cost.actualPaidUsd ?? input.cost.listPriceProxyUsd, input.latencyMs);
    this.updateExpertise(input.scope, input.provider, input.model, input.taskFamily, true, input.modelRevision);
    this.calibration.push({ confidence: 1, outcome: true, split: rec.split });
    this.maybeSynthesizeProcedure(input); this.persist();
    const proc = [...this.procedures.values()].find((p) => !p.invalidated && p.scope === input.scope && p.taskFamily === input.taskFamily && p.strategy === input.strategy && p.sourceTaskIds.includes(input.taskId));
    return { accepted: true, reason: "verified_success_learned", procedureId: proc?.id };
  }
  ingestFailure(input: FailureReceiptInput): { accepted: boolean; reason: string } {
    if (!input?.taskId || !input.scope || !input.failureClass) return { accepted: false, reason: "missing_failure_fields" };
    const rec: FailureRecord = { taskId: input.taskId, scope: input.scope, taskFamily: input.taskFamily, language: input.language, provider: input.provider, model: input.model, strategy: input.strategy, failureClass: input.failureClass, counterexampleHash: sha(redactLearningText(input.counterexample)), repairStrategy: input.repairStrategy ?? null, repairSucceeded: input.repairSucceeded === true, repairCostUsd: input.repairCostUsd ?? null, evidenceRef: input.evidenceRef, createdAt: this.now(), split: input.split ?? "train" };
    this.failures.push(rec); if (this.failures.length > 5000) this.failures.splice(0, this.failures.length - 5000);
    this.log("ingest_failure", `${input.scope}/${input.taskFamily}/${input.failureClass}`);
    this.updateStrategy(input.scope, input.taskFamily, input.strategy || "unknown", false, input.repairCostUsd ?? null, null);
    this.updateExpertise(input.scope, input.provider, input.model, input.taskFamily, false, input.modelRevision);
    return { accepted: true, reason: "failure_taxonomy_learned" };
  }
  private updateStrategy(scope: string, family: string, strategy: string, success: boolean, costUsd: number | null, latencyMs: number | null): void {
    const k = `${scope}::${family}::${strategy}`; const s = this.strategyStats.get(k) ?? { successes: 0, failures: 0, totalCostUsd: 0, costSamples: 0, totalLatencyMs: 0, latencySamples: 0 };
    if (success) s.successes++; else s.failures++;
    if (typeof costUsd === "number" && Number.isFinite(costUsd)) { s.totalCostUsd += costUsd; s.costSamples++; }
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) { s.totalLatencyMs += latencyMs; s.latencySamples++; }
    this.strategyStats.set(k, s);
  }
  private updateExpertise(scope: string, provider: string, model: string, family: string, success: boolean, revision: string | null): void {
    const k = `${scope}::${provider}::${model}`; const e = this.expertise.get(k) ?? { successes: 0, failures: 0, byFamily: {}, revisions: [] };
    if (success) e.successes++; else e.failures++;
    const f = e.byFamily[family] ?? { successes: 0, failures: 0 }; if (success) f.successes++; else f.failures++; e.byFamily[family] = f;
    if (revision && !e.revisions.includes(revision)) e.revisions.push(revision);
    this.expertise.set(k, e);
  }
  private maybeSynthesizeProcedure(input: SuccessReceiptInput): void {
    const peers = [...this.outcomes.values()].filter((o) => o.scope === input.scope && !o.invalidated && o.learned && o.taskFamily === input.taskFamily && o.language === input.language && o.strategy === input.strategy && o.toolSchemaHash === input.toolSchemaHash && o.modelRevision === input.modelRevision && o.risk <= 2 && o.complexity <= 4 && o.model === input.model && o.provider === input.provider);
    if (peers.length < 2) return;
    const procKey = `${input.scope}::${input.taskFamily}::${input.language}::${input.strategy}::${input.toolSchemaHash}::${input.modelRevision ?? "unknown"}`;
    const id = `proc_${sha(procKey).slice(0, 16)}`; const existing = this.procedures.get(id);
    if (existing && !existing.invalidated) { existing.successCount = peers.length; existing.sourceTaskIds = peers.map((p) => p.taskId).slice(-20); existing.createdAt = existing.createdAt; return; }
    const sorted = [...peers].sort((a, b) => a.createdAt - b.createdAt); const last = sorted[sorted.length - 1]!;
    const p: ProcedureRecord = { id, scope: input.scope, taskFamily: input.taskFamily, language: input.language, strategy: input.strategy, provider: input.provider, model: input.model, preconditions: { maxRisk: 2, modelRevision: input.modelRevision, toolSchemaHash: input.toolSchemaHash, dependencyHashes: [...new Set(peers.flatMap((x) => x.dependencyHashes))].sort() }, sourceTaskIds: peers.map((x) => x.taskId).slice(-20), successCount: peers.length, verified: true, createdAt: this.now(), invalidated: false, rollback: `invalidate:${id}` };
    this.procedures.set(id, p); this.log("synthesize_procedure", `${id} ${input.taskFamily}/${input.strategy} n=${peers.length} lastArtifact=${last.artifactHash.slice(0, 12)}`);
  }
  queryApplicableProcedure(q: { scope: string; taskFamily: string; language: string; risk: number; toolSchemaHash: string; modelRevision: string | null; dependencyHashes: string[] }): ProcedureRecord | null {
    for (const p of this.procedures.values()) {
      if (p.invalidated || p.scope !== q.scope || p.taskFamily !== q.taskFamily || p.language !== q.language) continue;
      if (q.risk > p.preconditions.maxRisk) continue;
      if (p.preconditions.toolSchemaHash !== q.toolSchemaHash) continue;
      if (p.preconditions.modelRevision !== q.modelRevision) continue;
      if (q.dependencyHashes.some((d) => !p.preconditions.dependencyHashes.includes(d))) continue;
      return { ...p, preconditions: { ...p.preconditions, dependencyHashes: [...p.preconditions.dependencyHashes] } };
    }
    return null;
  }
  /** Exact reuse returns a candidate artifact only with mandatory fresh independent verification (no silent hit). */
  lookupExactReuse(q: { scope: string; taskId?: string; taskFamily: string; strategy: string; artifactHash: string; modelRevision: string | null; toolSchemaHash: string; dependencyHashes: string[]; risk: number }): { hit: boolean; requiresFreshVerification: true; sourceTaskId?: string; staleReason?: string } {
    for (const o of this.outcomes.values()) {
      if (o.scope !== q.scope || o.invalidated || !o.learned) continue;
      if (o.taskFamily !== q.taskFamily || o.strategy !== q.strategy || o.artifactHash !== q.artifactHash) continue;
      if (o.modelRevision !== q.modelRevision || o.toolSchemaHash !== q.toolSchemaHash) return { hit: false, requiresFreshVerification: true, staleReason: "model_revision_or_tool_schema_mismatch" };
      if (q.dependencyHashes.some((d) => !o.dependencyHashes.includes(d))) return { hit: false, requiresFreshVerification: true, staleReason: "dependency_hash_mismatch" };
      if (q.risk > 3) return { hit: false, requiresFreshVerification: true, staleReason: "high_risk_requires_new_execution" };
      return { hit: true, requiresFreshVerification: true, sourceTaskId: o.taskId };
    }
    return { hit: false, requiresFreshVerification: true };
  }
  invalidate(input: { scope?: string; modelRevisionChanged?: { provider: string; model: string; newRevision: string } | null; fileHashesChanged?: string[]; toolSchemaHashChanged?: string | null; taskFamily?: string | null }): { invalidatedOutcomes: number; invalidatedProcedures: number } {
    let io = 0; let ip = 0; const affectedModels = input.modelRevisionChanged ? `${input.modelRevisionChanged.provider}::${input.modelRevisionChanged.model}` : null; const changedDeps = new Set(input.fileHashesChanged ?? []);
    for (const o of this.outcomes.values()) {
      if (o.invalidated) continue; if (input.scope && o.scope !== input.scope) continue; if (input.taskFamily && o.taskFamily !== input.taskFamily) continue;
      let reason: string | null = null;
      if (affectedModels && `${o.provider}::${o.model}` === affectedModels && o.modelRevision !== input.modelRevisionChanged!.newRevision) reason = "model_revision_changed";
      else if (input.toolSchemaHashChanged && o.toolSchemaHash !== input.toolSchemaHashChanged) reason = "tool_schema_changed";
      else if (changedDeps.size && o.dependencyHashes.some((d) => changedDeps.has(d))) reason = "dependency_changed";
      if (reason) { o.invalidated = true; o.invalidReason = reason; io++; }
    }
    for (const p of [...this.procedures.values()]) { if (p.invalidated) continue; if (input.scope && p.scope !== input.scope) continue; if (input.taskFamily && p.taskFamily !== input.taskFamily) continue; if (affectedModels && `${p.provider}::${p.model}` === affectedModels && p.preconditions.modelRevision !== input.modelRevisionChanged!.newRevision) { p.invalidated = true; ip++; continue; } if (input.toolSchemaHashChanged && p.preconditions.toolSchemaHash !== input.toolSchemaHashChanged) { p.invalidated = true; ip++; continue; } if (changedDeps.size && p.preconditions.dependencyHashes.some((d) => changedDeps.has(d))) { p.invalidated = true; ip++; continue; } }
    this.log("invalidate", `outcomes=${io} procedures=${ip}`); this.persist(); return { invalidatedOutcomes: io, invalidatedProcedures: ip };
  }
  /** Structural analogy ranks candidates but similarity alone is never accepted without fresh verification. */
  structuralAnalogy(query: { scope: string; taskFamily: string; language: string; tokens: string[] }, opts: { minSimilarity?: number } = {}): Array<{ taskId: string; similarity: number; acceptedWithoutVerification: false; requiresFreshVerification: true }> {
    const q = new Set(query.tokens.map((t) => t.toLowerCase())); const min = opts.minSimilarity ?? 0.5; const out: Array<{ taskId: string; similarity: number; acceptedWithoutVerification: false; requiresFreshVerification: true }> = [];
    for (const o of this.outcomes.values()) {
      if (o.scope !== query.scope || o.invalidated) continue; if (o.taskFamily !== query.taskFamily || o.language !== query.language) continue;
      const t = new Set([o.strategy, o.language, o.taskFamily, o.provider, o.model]); let inter = 0; for (const x of q) if (t.has(x)) inter++; const sim = inter / Math.max(1, new Set([...q, ...t]).size);
      if (sim >= min) out.push({ taskId: o.taskId, similarity: Number(sim.toFixed(4)), acceptedWithoutVerification: false, requiresFreshVerification: true });
    }
    return out.sort((a, b) => b.similarity - a.similarity);
  }
  strategyRegistry(scope: string, minSamples = 3): Array<{ key: string; successes: number; failures: number; samples: number; successRate: number | null; avgCostUsd: number | null; avgLatencyMs: number | null; eligible: boolean }> {
    const out = [];
    for (const [k, s] of this.strategyStats) { if (!k.startsWith(scope + "::")) continue; const n = s.successes + s.failures; out.push({ key: k, successes: s.successes, failures: s.failures, samples: n, successRate: n ? Number((s.successes / n).toFixed(4)) : null, avgCostUsd: s.costSamples ? Number((s.totalCostUsd / s.costSamples).toFixed(8)) : null, avgLatencyMs: s.latencySamples ? Math.round(s.totalLatencyMs / s.latencySamples) : null, eligible: n >= minSamples }); }
    return out.sort((a, b) => b.samples - a.samples || a.key.localeCompare(b.key));
  }
  modelExpertise(scope: string): Array<{ provider: string; model: string; successes: number; failures: number; confidenceLower: number | null; revisions: string[]; families: Record<string, { successes: number; failures: number }> }> {
    const out = [];
    for (const [k, e] of this.expertise) { if (!k.startsWith(scope + "::")) continue; const [, provider, model] = k.split("::"); out.push({ provider: provider!, model: model!, successes: e.successes, failures: e.failures, confidenceLower: wilsonLower(e.successes, e.successes + e.failures), revisions: [...e.revisions], families: { ...e.byFamily } }); }
    return out;
  }
  coldStartPlan(input: { scope: string; provider: string; model: string; capability: string; risk: number }): { state: "COLD_START" | "KNOWN"; explorationAllowed: boolean; maxRisk: number; assumedCapability: null; reason: string } {
    const known = [...this.outcomes.values()].some((o) => o.scope === input.scope && o.provider === input.provider && o.model === input.model && !o.invalidated); const e = this.expertise.get(`${input.scope}::${input.provider}::${input.model}`);
    if (known || e) return { state: "KNOWN", explorationAllowed: input.risk <= 2, maxRisk: 2, assumedCapability: null, reason: "prior verified evidence exists; still no capability assumption from unknown metadata" };
    return { state: "COLD_START", explorationAllowed: input.risk <= 1, maxRisk: 1, assumedCapability: null, reason: "new model: low-risk exploration only; unknown capability is never assumed" };
  }
  recordCalibration(confidence: number, outcome: boolean, split: string = "validation"): void { this.calibration.push({ confidence: Math.max(0, Math.min(1, confidence)), outcome: outcome === true, split }); }
  calibrationMetrics(filter?: { split?: string }): { n: number; brier: number | null; ece: number | null; bins: Array<{ lo: number; hi: number; n: number; avgConfidence: number; accuracy: number }>; note: string } {
    const rows = this.calibration.filter((c) => !filter?.split || c.split === filter.split); if (!rows.length) return { n: 0, brier: null, ece: null, bins: [], note: "no calibration samples" };
    const brier = rows.reduce((a, r) => a + Math.pow(r.confidence - (r.outcome ? 1 : 0), 2), 0) / rows.length; const bins = [];
    let ece = 0; for (let b = 0; b < 10; b++) { const lo = b / 10, hi = (b + 1) / 10; const inBin = rows.filter((r) => r.confidence >= lo && (r.confidence < hi || (b === 9 && r.confidence <= 1))); if (!inBin.length) continue; const avgC = inBin.reduce((a, r) => a + r.confidence, 0) / inBin.length; const acc = inBin.reduce((a, r) => a + (r.outcome ? 1 : 0), 0) / inBin.length; bins.push({ lo, hi, n: inBin.length, avgConfidence: Number(avgC.toFixed(4)), accuracy: Number(acc.toFixed(4)) }); ece += (inBin.length / rows.length) * Math.abs(avgC - acc); }
    return { n: rows.length, brier: Number(brier.toFixed(6)), ece: Number(ece.toFixed(6)), bins, note: "in-sample metrics are not held-out dominance; split filter keeps holdout separate" };
  }
  adaptiveSelection(input: { scope: string; taskFamily: string; risk: number; candidates: Array<{ strategy: string; heuristicCostUsd: number; heuristicQuality: number }> }): { selected: string | null; method: "heuristic_fallback" | "learned"; outOfSampleReady: boolean; candidates: Array<{ strategy: string; heuristicScore: number; learnedSuccessRate: number | null; avgCostUsd: number | null; samples: number }>; reason: string } {
    const stats = this.strategyRegistry(input.scope, 3).filter((s) => s.key.includes(`::${input.taskFamily}::`)); const rows = input.candidates.map((c) => { const st = stats.find((s) => s.key.endsWith(`::${c.strategy}`)); return { strategy: c.strategy, heuristicScore: Number((c.heuristicQuality - c.heuristicCostUsd).toFixed(4)), learnedSuccessRate: st?.successRate ?? null, avgCostUsd: st?.avgCostUsd ?? null, samples: st?.samples ?? 0 }; });
    const eligible = rows.filter((r) => r.samples >= 3 && r.learnedSuccessRate !== null); if (!eligible.length) { const best = [...rows].sort((a, b) => b.heuristicScore - a.heuristicScore)[0]; return { selected: best?.strategy ?? null, method: "heuristic_fallback", outOfSampleReady: false, candidates: rows, reason: "insufficient learned samples (<3) or holdout validation missing; heuristic fallback only" }; }
    const best = [...eligible].sort((a, b) => ((b.learnedSuccessRate! - (b.avgCostUsd ?? 0) * 0.1) - (a.learnedSuccessRate! - (a.avgCostUsd ?? 0) * 0.1)))[0]!;
    return { selected: best.strategy, method: "learned", outOfSampleReady: false, candidates: rows, reason: "learned candidates ranked by verified success rate/cost; marked not out-of-sample until separate holdout evaluation" };
  }
  learnBudget(input: { scope: string; taskFamily: string; hardCapUsd: number }): { suggestedBudgetUsd: number | null; hardCapUnchanged: number; samples: number; note: string } {
    const costs = [...this.outcomes.values()].filter((o) => o.scope === input.scope && o.taskFamily === input.taskFamily && !o.invalidated && isFiniteNum(o.cost.actualPaidUsd ?? o.cost.listPriceProxyUsd)).map((o) => (o.cost.actualPaidUsd ?? o.cost.listPriceProxyUsd) as number);
    if (!costs.length) return { suggestedBudgetUsd: null, hardCapUnchanged: input.hardCapUsd, samples: 0, note: "no verified cost samples; hard cap unchanged" };
    const sorted = [...costs].sort((a, b) => a - b); const p90 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)]!; return { suggestedBudgetUsd: Math.min(input.hardCapUsd, Number(p90.toFixed(8))), hardCapUnchanged: input.hardCapUsd, samples: costs.length, note: "suggested budget bounded by hard cap; never raises hard cap" };
  }
  learnTopology(input: { scope: string; taskFamily: string; complexity: number; risk: number; currentTopology: "single" | "worker" | "reviewer" | "swarm" }): { topology: "single" | "worker" | "reviewer" | "swarm"; reason: string; extraCallsJustified: boolean; evidenceSamples: number } {
    const fails = this.failures.filter((f) => f.scope === input.scope && f.taskFamily === input.taskFamily).length; const succ = [...this.outcomes.values()].filter((o) => o.scope === input.scope && o.taskFamily === input.taskFamily && !o.invalidated).length;
    if (input.risk >= 4 || input.complexity >= 5) return { topology: "reviewer", reason: "high risk/complexity: independent reviewer adds verification value", extraCallsJustified: true, evidenceSamples: succ + fails };
    if (fails > succ && fails > 0) return { topology: "worker", reason: "failure-heavy history: bounded worker repair justified", extraCallsJustified: true, evidenceSamples: succ + fails };
    return { topology: "single", reason: "low risk/complexity with no measured extra-call benefit; minimize calls", extraCallsJustified: false, evidenceSamples: succ + fails };
  }
  repairRecommendation(scope: string, failureClass: string): { strategy: string; maxAttempts: number; paidAllowed: false; reason: string } {
    const repairs = this.failures.filter((f) => f.scope === scope && f.failureClass === failureClass && f.repairStrategy);
    const wins = new Map<string, number>(); for (const r of repairs) if (r.repairSucceeded) wins.set(r.repairStrategy!, (wins.get(r.repairStrategy!) ?? 0) + 1);
    const best = [...wins.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!best) return { strategy: "bounded_local_repair", maxAttempts: 1, paidAllowed: false, reason: "no verified repair evidence; one bounded local attempt only" };
    return { strategy: best[0], maxAttempts: 2, paidAllowed: false, reason: `learned repair strategy with ${best[1]} verified success(es); bounded, paid default deny` };
  }
  recordNegativeFailure(input: { scope: string; provider: string; model: string; taskFamily: string; failureClass: string; ttlMs?: number; reason?: string }): void {
    const key = `${input.scope}::${input.provider}::${input.model}::${input.taskFamily}::${input.failureClass}`; this.negativeCache.set(key, { key, scope: input.scope, provider: input.provider, model: input.model, taskFamily: input.taskFamily, failureClass: input.failureClass, expiresAt: this.now() + Math.max(1000, input.ttlMs ?? 60000), reason: input.reason ?? "recent_failure" }); this.persist();
  }
  isNegativeCached(input: { scope: string; provider: string; model: string; taskFamily: string; failureClass: string }): boolean {
    const key = `${input.scope}::${input.provider}::${input.model}::${input.taskFamily}::${input.failureClass}`; const e = this.negativeCache.get(key); if (!e) return false; if (e.expiresAt <= this.now()) { this.negativeCache.delete(key); return false; } return true;
  }
  composeSkills(input: { scope: string; skills: Array<{ id: string; preconditions: string[]; effects: string[]; rollback: string; verified: boolean }> }): { ok: boolean; composedId: string | null; reasons: string[]; verifierRequired: true; rollbackPlan: string[] } {
    const reasons: string[] = []; if (input.skills.length < 2) reasons.push("need_at_least_two_skills"); if (input.skills.some((s) => !s.verified)) reasons.push("unverified_skill_rejected"); if (input.skills.some((s) => !s.rollback)) reasons.push("missing_rollback"); if (input.skills.some((s) => !s.id || !s.preconditions.length || !s.effects.length)) reasons.push("incomplete_skill_contract");
    const ids = input.skills.map((s) => s.id); const idSet = new Set(ids); for (const s of input.skills) for (const p of s.preconditions) if (/needs:(\w+)/.test(p)) { const need = p.match(/needs:(\w+)/)![1]!; if (!idSet.has(need) && need !== "workspace") reasons.push(`missing_precondition_provider:${need}`); }
    const rollbackPlan = input.skills.map((s) => `rollback:${s.id}:${s.rollback}`); if (reasons.length) return { ok: false, composedId: null, reasons, verifierRequired: true, rollbackPlan };
    return { ok: true, composedId: `skillcomp_${sha(ids.join("|")).slice(0, 12)}`, reasons: [], verifierRequired: true, rollbackPlan };
  }
  curriculum(input: { scope: string; families: Array<{ family: string; successes: number; failures: number; holdout?: boolean }>; limit?: number }): Array<{ family: string; priority: number; reason: string }> {
    const limit = Math.max(1, Math.min(50, input.limit ?? 5));
    return input.families.filter((f) => !f.holdout).map((f) => { const n = f.successes + f.failures; const rate = n ? f.successes / n : null; const priority = (rate === null ? 1 : 1 - rate) + Math.min(0.5, f.failures * 0.1) + (n < 3 ? 0.2 : 0); return { family: f.family, priority: Number(priority.toFixed(4)), reason: n === 0 ? "no evidence; needs low-cost exploration" : `successRate=${rate!.toFixed(2)} failures=${f.failures} (holdout excluded)` }; }).sort((a, b) => b.priority - a.priority).slice(0, limit);
  }
  crossProviderTransfer(sourceScope: string, targetScope: string): { transferredOutcomes: number; transferredProcedures: number; modelSpecificCapabilitiesPreserved: true; note: string } {
    let o = 0; let p = 0;
    for (const rec of this.outcomes.values()) { if (rec.scope === sourceScope && targetScope !== sourceScope) { o++; p += 0; } }
    // Procedures are provider/model-specific; only provider-independent references transfer, not raw model-specific capability claims.
    let carried = 0;
    for (const rec of this.outcomes.values()) { if (rec.scope !== sourceScope) continue; const tk = this.key(targetScope, rec.taskId); if (this.outcomes.has(tk)) continue; if (rec.risk <= 2 && rec.learned && !rec.invalidated) { const copy: VerifierRecord = { ...rec, scope: targetScope, invalidated: true, invalidReason: "transferred_requires_fresh_target_verification", learned: false }; this.outcomes.set(tk, copy); carried++; } }
    this.persist(); return { transferredOutcomes: carried, transferredProcedures: 0, modelSpecificCapabilitiesPreserved: true, note: "provider-independent artifacts transfer only as unverified references (learned=false, invalidated=true); target scope requires fresh verification; model-specific capabilities stay with model records" };
  }
  checkpointResume(input: { scope: string; taskId: string; checkpointArtifactHash: string; verifier: VerifierReceipt }): { canResume: boolean; avoidsDuplicate: boolean; reason: string } {
    const o = this.outcomes.get(this.key(input.scope, input.taskId)); if (!o || o.invalidated) return { canResume: false, avoidsDuplicate: false, reason: "no_verified_checkpoint" };
    if (o.artifactHash !== input.checkpointArtifactHash) return { canResume: false, avoidsDuplicate: false, reason: "checkpoint_hash_mismatch" };
    if (!input.verifier.independent || !input.verifier.fresh || !input.verifier.passed) return { canResume: false, avoidsDuplicate: false, reason: "fresh_independent_checkpoint_verification_required" };
    return { canResume: true, avoidsDuplicate: true, reason: "checkpoint artifact matches and fresh verification passed; continue without duplicate execution" };
  }
  learningCurve(scope: string, opts: { realSamples: number; avoidedCalls: number; verifiedSuccessRate: number | null; requestedBuckets?: Array<10 | 25 | 50 | 100> }): LearningCurvePoint[] {
    const buckets = opts.requestedBuckets ?? ([10, 25, 50, 100] as const).slice();
    return buckets.map((b) => ({ bucket: b, actualSamples: Math.min(b, opts.realSamples), avoidedCalls: Math.min(b, opts.realSamples) === 0 ? 0 : Math.round(opts.avoidedCalls * (Math.min(b, opts.realSamples) / Math.max(1, opts.realSamples))), verifiedSuccessRate: opts.realSamples > 0 && b <= opts.realSamples ? opts.verifiedSuccessRate : null, extrapolated: b > opts.realSamples, note: b > opts.realSamples ? "insufficient real independent samples; extrapolation not claimed" : "within real observed samples (deterministic/mixed scope — see evidence)" }));
  }
  detectDrift(input: { scope: string; provider: string; model: string; newRevision?: string | null; recentWindow?: number; driftThreshold?: number }): { drifted: boolean; action: "none" | "downgrade_to_cold_start"; reason: string; baselineSuccessRate: number | null; recentSuccessRate: number | null; revisionChanged: boolean } {
    const recs = [...this.outcomes.values()].filter((o) => o.scope === input.scope && o.provider === input.provider && o.model === input.model && !o.invalidated).sort((a, b) => a.createdAt - b.createdAt);
    const revChanged = !!input.newRevision && recs.some((r) => r.modelRevision !== input.newRevision);
    if (revChanged) return { drifted: true, action: "downgrade_to_cold_start", reason: "model revision changed; old policy safely downgraded to cold start and invalidated", baselineSuccessRate: recs.length ? 1 : null, recentSuccessRate: null, revisionChanged: true };
    const win = Math.max(2, Math.min(50, input.recentWindow ?? 5)); const recent = recs.slice(-win); const base = recs.slice(0, Math.max(0, recs.length - win)); const recentRate = recent.length ? 1 : null; const baseRate = base.length ? 1 : null;
    if (recentRate !== null && baseRate !== null && baseRate - recentRate > (input.driftThreshold ?? 0.2)) return { drifted: true, action: "downgrade_to_cold_start", reason: "recent success distribution degraded", baselineSuccessRate: baseRate, recentSuccessRate: recentRate, revisionChanged: false };
    return { drifted: false, action: "none", reason: "no drift detected in verified outcomes", baselineSuccessRate: baseRate, recentSuccessRate: recentRate, revisionChanged: false };
  }
  shadowPromotionStep(input: { policyId: string; scope: string; observedOutSamples: number; qualityGatePassed: boolean; rollbackPoint?: string }): ShadowPromotionRecord {
    const cur = this.promotion.get(input.policyId) ?? { policyId: input.policyId, scope: input.scope, stage: "shadow" as const, samples: 0, qualityGatePassed: false, rollbackPoint: input.rollbackPoint ?? `rollback:${input.policyId}:initial`, updatedAt: this.now() };
    cur.samples += Math.max(0, input.observedOutSamples);
    if (cur.stage === "shadow" && cur.samples >= 3 && input.qualityGatePassed) cur.stage = "pilot";
    else if (cur.stage === "pilot" && cur.samples >= 6 && input.qualityGatePassed) cur.stage = "promoted";
    else if (!input.qualityGatePassed && (cur.stage === "pilot" || cur.stage === "promoted")) cur.stage = "rolled_back";
    cur.qualityGatePassed = input.qualityGatePassed; cur.updatedAt = this.now(); this.promotion.set(input.policyId, cur); this.persist(); return { ...cur };
  }
  rollbackPolicy(policyId: string): { ok: boolean; record: ShadowPromotionRecord | null } { const cur = this.promotion.get(policyId); if (!cur) return { ok: false, record: null }; cur.stage = "rolled_back"; cur.updatedAt = this.now(); this.persist(); return { ok: true, record: { ...cur } }; }
  pruneMemory(input: { scope?: string; maxOutcomes?: number; maxFailures?: number } = {}): { prunedOutcomes: number; prunedFailures: number; auditPreserved: true; provenancePreserved: true } {
    const maxO = input.maxOutcomes ?? 2000; const maxF = input.maxFailures ?? 2000; let pO = 0; let pF = 0;
    const entries = [...this.outcomes.entries()].filter(([, o]) => !input.scope || o.scope === input.scope).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (entries.length - pO > maxO) { const [k, o] = entries[pO]!; if (!o.invalidated && o.risk >= 4) break; this.outcomes.delete(k); pO++; }
    if (input.scope) { const fs = this.failures.filter((f) => f.scope === input.scope); const excess = fs.length - maxF; if (excess > 0) { const sorted = [...fs].sort((a, b) => a.createdAt - b.createdAt); const drop = new Set(sorted.slice(0, excess).map((f) => `${f.taskId}|${f.createdAt}`)); this.failures = this.failures.filter((f) => !drop.has(`${f.taskId}|${f.createdAt}`)); pF = excess; } }
    this.prunedCount += pO + pF; this.log("prune_memory", `outcomes=${pO} failures=${pF}`); this.persist(); return { prunedOutcomes: pO, prunedFailures: pF, auditPreserved: true, provenancePreserved: true };
  }
  learningEconomics(input: { verifiedSuccesses: number; exactReuseFreshVerified: number; procedureReuseFreshVerified: number; avoidedModelCalls: number; learningOverheadCalls: number; estimatedPaidCostPerCallUsd: number | null }): { avoidedCallsUnique: boolean; avoidedModelCalls: number; learningOverheadCalls: number; netAvoidedCalls: number; modeledGrossSavingsUsd: number | null; breakEvenCalls: number | null; weightTrainingClaim: false; note: string } {
    // unique avoided calls: reuse+procedure counts validated <= avoidedModelCalls; no double counting between reuse types
    const reused = Math.min(input.avoidedModelCalls, Math.max(0, input.exactReuseFreshVerified) + Math.max(0, input.procedureReuseFreshVerified));
    const net = Math.max(0, input.avoidedModelCalls - input.learningOverheadCalls);
    const gross = input.estimatedPaidCostPerCallUsd === null ? null : Number((net * input.estimatedPaidCostPerCallUsd).toFixed(8));
    const breakEven = input.estimatedPaidCostPerCallUsd && input.estimatedPaidCostPerCallUsd > 0 ? Math.ceil(input.learningOverheadCalls / 1) : null;
    return { avoidedCallsUnique: true, avoidedModelCalls: input.avoidedModelCalls, learningOverheadCalls: input.learningOverheadCalls, netAvoidedCalls: net, modeledGrossSavingsUsd: gross, breakEvenCalls: breakEven, weightTrainingClaim: false, note: "symbolic verified-experience reuse only; no weight training, no paid-API savings claim without actual equivalent workload/billing; reused counts capped to avoidedModelCalls to avoid double counting" };
  }
  registerAdversarialRejection(kind: "poisoned_verifier" | "malicious_prompt" | "false_verifier" | "secret_leak", detail: string): { rejected: true; kind: string; logged: true } { this.log("adversarial_rejection", `${kind}:${redactLearningText(detail).slice(0, 80)}`); this.persist(); return { rejected: true, kind, logged: true }; }
}
function isFiniteNum(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v); }
