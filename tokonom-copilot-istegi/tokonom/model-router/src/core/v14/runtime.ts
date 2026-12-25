/**
 * V14 runtime mechanisms WP512, WP517-WP518, WP520-WP533: all compose V13 ExecutionKernel /
 * VerifiedComputationGraph / ProcedureRegistry / CounterexampleMemory. No duplicate execution kernel.
 */
import {
  ExecutionKernel, createProofCarryingArtifact, validateProofArtifact, hashTextV13,
  type ExecutionRequest, type ExecutionResult, type ArtifactBundleV13, type KernelBackend, type ModelCallRecordV13,
  type VerifiedComputationGraph, type ProofCarryingArtifact,
} from "../v13/kernel.ts";
import { VirtualAgentRuntime, type LogicalAgent } from "../v12/virtualRuntime.ts";
import {
  ProcedureRegistry, CounterexampleMemory, synthesizeVirtualDtorProcedure, synthesizeExactAllowlistProcedure,
  type ProcedureContext, type ProcedureV14, type VerifiedDiffFile,
} from "./procedural.ts";

// ---------------- WP512 Experience replay ----------------
export interface ExperienceEntryV14 {
  id: string; taskId: string; kind: "model_success" | "model_failure" | "procedure_reuse" | "cache_reuse";
  family: string; language?: string; split: "train" | "holdout" | "unseen" | "test"; success: boolean; verified: boolean;
  artifactHash?: string; procedureId?: string; model?: string;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number }; wallMs: number; listCostUsd: number; modelCalls: number;
  failureSignature?: string; contractHash: string; repoRevision: string; environmentFingerprint: string; securityScope: string;
  files: string[]; symbols: string[]; semanticTags: string[]; createdAt: number;
}
export interface ExperienceQuery { family?: string; language?: string; contractHash?: string; repoRevision?: string; environmentFingerprint?: string; securityScope: string; files: string[]; symbols: string[]; semanticTags: string[]; failureSignature?: string }
export interface ExperienceMatch { entry: ExperienceEntryV14; semanticSimilarity: number; structuralSimilarity: number; contractCompatible: boolean; environmentCompatible: boolean; repoRevisionCompatible: boolean; score: number; reason: string }
function jaccard(a: string[], b: string[]): number { const A = new Set(a), B = new Set(b); if (!A.size && !B.size) return 1; let inter = 0; for (const x of A) if (B.has(x)) inter++; return inter / Math.max(1, new Set([...a, ...b]).size); }
export class ExperienceReplayIndex {
  private successes: ExperienceEntryV14[] = [];
  private failures: ExperienceEntryV14[] = [];
  readonly metrics = { added: 0, failuresAdded: 0, rejectedHoldoutLeak: 0, rejectedUnverifiedSuccess: 0, queries: 0, successRetrievals: 0, failureRetrievals: 0 };
  add(entry: ExperienceEntryV14): { ok: boolean; reason: string } {
    if (entry.split !== "train") { this.metrics.rejectedHoldoutLeak++; return { ok: false, reason: `leakage guard: ${entry.split} task experiences cannot enter the learning dataset` }; }
    if (!entry.verified || !entry.success) {
      if (!entry.failureSignature) { this.metrics.rejectedUnverifiedSuccess++; return { ok: false, reason: "unverified/failed experience requires a failure signature for the separate failure index" }; }
      if (!this.failures.some((e) => e.id === entry.id)) { this.failures.push(entry); this.metrics.failuresAdded++; }
      return { ok: true, reason: "recorded in failure experience index (never as success)" };
    }
    if (this.successes.some((e) => e.id === entry.id)) return { ok: false, reason: "duplicate experience id" };
    this.successes.push(entry); this.metrics.added++; return { ok: true, reason: "verified train experience indexed" };
  }
  private score(e: ExperienceEntryV14, q: ExperienceQuery, failureMode: boolean): ExperienceMatch {
    const semanticSimilarity = Number(jaccard([...e.semanticTags, ...e.symbols], [...q.semanticTags, ...q.symbols]).toFixed(4));
    const structuralSimilarity = Number(jaccard([...e.files, e.language ?? "", e.family], [...q.files, q.language ?? "", q.family ?? ""]).toFixed(4));
    const contractCompatible = !q.contractHash || e.contractHash === q.contractHash;
    const environmentCompatible = e.environmentFingerprint === q.environmentFingerprint;
    const repoRevisionCompatible = e.repoRevision === q.repoRevision;
    const familyMatch = !q.family || e.family === q.family;
    const failureSigMatch = failureMode && !!q.failureSignature && e.failureSignature === q.failureSignature;
    const score = (e.securityScope === q.securityScope ? 0.2 : -10) + (familyMatch ? 0.25 : 0) + semanticSimilarity * 0.2 + structuralSimilarity * 0.15 + (contractCompatible ? 0.1 : 0) + (environmentCompatible ? 0.05 : 0) + (repoRevisionCompatible ? 0.05 : 0) + (failureSigMatch ? 0.25 : 0);
    const reason = `family=${familyMatch}, semantic=${semanticSimilarity}, structural=${structuralSimilarity}, contract=${contractCompatible}, env=${environmentCompatible}, revision=${repoRevisionCompatible}${failureMode ? `, failureSig=${failureSigMatch}` : ""}`;
    return { entry: e, semanticSimilarity, structuralSimilarity, contractCompatible, environmentCompatible, repoRevisionCompatible, score: Number(score.toFixed(4)), reason };
  }
  retrieveSuccesses(q: ExperienceQuery, limit = 5): ExperienceMatch[] {
    this.metrics.queries++;
    const out = this.successes.filter((e) => e.securityScope === q.securityScope && (!q.family || e.family === q.family)).map((e) => this.score(e, q, false)).filter((m) => m.score > 0.25).sort((a, b) => b.score - a.score).slice(0, limit);
    if (out.length) this.metrics.successRetrievals++; return out;
  }
  retrieveFailures(q: ExperienceQuery, limit = 5): ExperienceMatch[] {
    this.metrics.queries++;
    const out = this.failures.filter((e) => e.securityScope === q.securityScope && (!q.family || e.family === q.family) && (!q.failureSignature || e.failureSignature === q.failureSignature)).map((e) => this.score(e, q, true)).filter((m) => m.score > 0.3).sort((a, b) => b.score - a.score).slice(0, limit);
    if (out.length) this.metrics.failureRetrievals++; return out;
  }
  listSuccesses(): ExperienceEntryV14[] { return [...this.successes]; }
  listFailures(): ExperienceEntryV14[] { return [...this.failures]; }
  snapshot() { return { successes: this.successes.length, failures: this.failures.length, metrics: { ...this.metrics } }; }
}

// ---------------- WP524-WP526 Collective knowledge graph ----------------
export type KnowledgeKindV14 = "verified_fact" | "procedure" | "constraint" | "invariant" | "counterexample" | "successful_plan" | "failed_plan" | "model_capability" | "runtime_measurement";
export interface KnowledgeEntryV14 {
  id: string; kind: KnowledgeKindV14; subject: string; canonicalKey: string; payload: unknown;
  provenance: { source: string; evidenceClass: "verified" | "measured"; confidence: number; at: number };
  validity: { repoRevision?: string; securityScope: string; environment?: string; model?: string; invalidatedAt?: number; invalidationReason?: string };
  critical: boolean; tags: string[];
}
export class CollectiveKnowledgeGraph {
  private entries = new Map<string, KnowledgeEntryV14>();
  private counter = 0; private history: Array<{ at: number; id: string; action: string; detail: string }> = [];
  readonly metrics = { asserted: 0, rejectedUnverifiedClaim: 0, deduped: 0, invalidatedTargeted: 0, queries: 0, loadedEntries: 0, loadedBytes: 0, fullBytes: 0 };
  assert(e: Omit<KnowledgeEntryV14, "id"> & { id?: string }): { ok: boolean; id?: string; deduped?: boolean; reason: string } {
    if (!e.provenance || !["verified", "measured"].includes(e.provenance.evidenceClass) || !e.provenance.source) { this.metrics.rejectedUnverifiedClaim++; return { ok: false, reason: "unverified agent claim rejected: knowledge requires verified/measured provenance" }; }
    if (!e.validity?.securityScope || !e.canonicalKey || !e.kind || !e.subject) { this.metrics.rejectedUnverifiedClaim++; return { ok: false, reason: "missing canonical key/subject/kind/security scope" }; }
    const key = `${e.kind}::${e.canonicalKey}::${e.validity.securityScope}`;
    const existing = this.entries.get(key);
    if (existing && !existing.validity.invalidatedAt) { this.metrics.deduped++; return { ok: true, id: existing.id, deduped: true, reason: "duplicate canonical knowledge deduplicated" }; }
    const id = e.id ?? `k_${++this.counter}`;
    const entry: KnowledgeEntryV14 = { ...e, id };
    this.entries.set(key, entry); this.metrics.asserted++; this.metrics.fullBytes = Buffer.byteLength(JSON.stringify(this.entriesArray()));
    this.history.push({ at: Date.now(), id, action: "assert", detail: `${entry.kind}:${entry.subject}` });
    return { ok: true, id, reason: "verified knowledge asserted" };
  }
  private entriesArray(): KnowledgeEntryV14[] { return Array.from(this.entries.values()); }
  query(filter: { kind?: KnowledgeKindV14; subject?: string; critical?: boolean; tag?: string; validOnly?: boolean; repoRevision?: string; securityScope?: string }): KnowledgeEntryV14[] {
    this.metrics.queries++;
    const out = this.entriesArray().filter((e) => (!filter.kind || e.kind === filter.kind) && (!filter.subject || e.subject === filter.subject) && (filter.critical === undefined || e.critical === filter.critical) && (!filter.tag || e.tags.includes(filter.tag)) && (!filter.repoRevision || !e.validity.repoRevision || e.validity.repoRevision === filter.repoRevision) && (!filter.securityScope || e.validity.securityScope === filter.securityScope) && (!filter.validOnly || !e.validity.invalidatedAt));
    this.metrics.loadedEntries += out.length; this.metrics.loadedBytes += Buffer.byteLength(JSON.stringify(out));
    return out;
  }
  /** Query-driven task load: loads only matching subset, never the whole graph. */
  loadForTask(q: { securityScope: string; repoRevision?: string; kinds?: KnowledgeKindV14[]; familyTag?: string }): { entries: KnowledgeEntryV14[]; bytes: number; fullBytes: number; ratio: number; note: string } {
    const all = this.entriesArray().filter((e) => !e.validity.invalidatedAt);
    const subset = all.filter((e) => e.validity.securityScope === q.securityScope && (!q.repoRevision || !e.validity.repoRevision || e.validity.repoRevision === q.repoRevision) && (!q.kinds || q.kinds.includes(e.kind)) && (!q.familyTag || e.tags.includes(q.familyTag) || e.kind === "invariant" || e.kind === "constraint"));
    const bytes = Buffer.byteLength(JSON.stringify(subset)); const fullBytes = Buffer.byteLength(JSON.stringify(all));
    this.metrics.loadedEntries += subset.length; this.metrics.loadedBytes += bytes;
    return { entries: subset, bytes, fullBytes, ratio: fullBytes ? Number((bytes / fullBytes).toFixed(4)) : 0, note: "query-driven subset; critical invariants/constraints for the task scope are always included" };
  }
  /** Targeted invalidation preserving historical records. */
  invalidate(filter: { repoRevision?: string; model?: string; environment?: string; securityScope?: string; kind?: KnowledgeKindV14; subject?: string; reason: string }): string[] {
    const out: string[] = [];
    for (const e of this.entries.values()) {
      if (e.validity.invalidatedAt) continue;
      const match = (filter.repoRevision !== undefined && e.validity.repoRevision === filter.repoRevision)
        || (filter.model !== undefined && e.validity.model === filter.model)
        || (filter.environment !== undefined && e.validity.environment === filter.environment)
        || (filter.securityScope !== undefined && e.validity.securityScope !== filter.securityScope)
        || (filter.kind !== undefined && e.kind === filter.kind && e.validity.securityScope !== undefined && (!filter.subject || e.subject === filter.subject));
      if (match) { e.validity.invalidatedAt = Date.now(); e.validity.invalidationReason = filter.reason; out.push(e.id); this.metrics.invalidatedTargeted++; }
    }
    if (out.length) this.history.push({ at: Date.now(), id: out.join(","), action: "invalidate", detail: filter.reason });
    return out;
  }
  compress(): { before: number; after: number; droppedDuplicates: number; criticalPreserved: boolean; note: string } {
    const before = this.entries.size; const seen = new Set<string>(); let dropped = 0;
    const keyOf = (e: KnowledgeEntryV14) => `${e.kind}::${e.canonicalKey}::${e.validity.securityScope}`;
    const criticalKeysBefore = this.entriesArray().filter((e) => !e.validity.invalidatedAt && (e.critical || e.kind === "invariant" || e.kind === "constraint" || e.tags.includes("security"))).map(keyOf);
    for (const [key, e] of Array.from(this.entries.entries())) {
      const canon = keyOf(e);
      if (seen.has(canon)) { this.entries.delete(key); dropped++; } else seen.add(canon);
      if (e.kind === "invariant" || e.kind === "constraint" || e.tags.includes("security")) e.critical = true;
    }
    const activeKeys = new Set(this.entriesArray().filter((e) => !e.validity.invalidatedAt).map(keyOf));
    const criticalPreserved = criticalKeysBefore.every((k) => activeKeys.has(k));
    return { before, after: this.entries.size, droppedDuplicates: dropped, criticalPreserved, note: "canonical dedupe + structural key; critical invariants/security entries are never dropped" };
  }
  all(): KnowledgeEntryV14[] { return this.entriesArray(); }
  activeCount(): number { return this.entriesArray().filter((e) => !e.validity.invalidatedAt).length; }
  audit(): Array<{ at: number; id: string; action: string; detail: string }> { return [...this.history]; }
  snapshot() { return { total: this.entries.size, active: this.activeCount(), critical: this.entriesArray().filter((e) => e.critical && !e.validity.invalidatedAt).length, metrics: { ...this.metrics }, history: this.history.length }; }
}

// ---------------- WP521 Metacognitive routing ----------------
export interface MetacognitiveSignals {
  difficulty: number; /** 1..5 */ historicalSuccessRate?: number; historicalSamples?: number;
  contextCoverage: number; /** 0..1 */ toolErrors: number; verificationFailures: number;
  contradictoryArtifacts: number; reasoningInstability: number; /** 0..1 */ repeatedAttempts: number; risk?: number; /** 0..4 */
}
export function estimateFailureProbability(s: MetacognitiveSignals): { failureProbability: number; signalsUsed: Record<string, number>; confidence: "low" | "medium" | "high" } {
  const diff = Math.max(1, Math.min(5, s.difficulty));
  const hist = s.historicalSuccessRate === undefined ? 0.5 : Math.max(0, Math.min(1, s.historicalSuccessRate));
  const sig: Record<string, number> = {
    difficulty: (diff - 1) / 4, lowHistoricalSuccess: 1 - hist, lowContextCoverage: 1 - Math.max(0, Math.min(1, s.contextCoverage)),
    toolErrors: Math.min(1, s.toolErrors / 3), verificationFailures: Math.min(1, s.verificationFailures / 2), contradictoryArtifacts: Math.min(1, s.contradictoryArtifacts / 2),
    reasoningInstability: Math.max(0, Math.min(1, s.reasoningInstability)), repeatedAttempts: Math.min(1, s.repeatedAttempts / 3),
  };
  const logit = -2.0 + 1.6 * sig.difficulty + 1.3 * sig.lowHistoricalSuccess + 1.4 * sig.lowContextCoverage + 0.9 * sig.toolErrors + 1.5 * sig.verificationFailures + 0.8 * sig.contradictoryArtifacts + 1.1 * sig.reasoningInstability + 1.0 * sig.repeatedAttempts;
  const p = 1 / (1 + Math.exp(-logit));
  const samples = s.historicalSamples ?? 0;
  return { failureProbability: Number(Math.max(0.01, Math.min(0.99, p)).toFixed(4)), signalsUsed: Object.fromEntries(Object.entries(sig).map(([k, v]) => [k, Number(v.toFixed(4))])), confidence: samples >= 20 ? "high" : samples >= 5 ? "medium" : "low" };
}
export function recommendMetacognitiveRoute(s: MetacognitiveSignals, p: number): { route: "fast_specialist" | "collective" | "adversarial_verify" | "repair_then_retry"; effort: "low" | "high"; contextAction: "minimal" | "expand"; verificationDepth: number; reason: string } {
  if (s.verificationFailures > 0 || s.repeatedAttempts > 0) return { route: "repair_then_retry", effort: "high", contextAction: "expand", verificationDepth: 3, reason: `attempt/verification failures signal (p=${p}); repair with failing evidence and expand context` };
  if (s.risk !== undefined && s.risk >= 3) return { route: "adversarial_verify", effort: "high", contextAction: "expand", verificationDepth: 4, reason: `high risk=${s.risk} (p=${p}); adversarial independent verification` };
  if (p >= 0.32 || s.difficulty >= 4 || s.contextCoverage < 0.5) return { route: "collective", effort: "high", contextAction: "expand", verificationDepth: 3, reason: `elevated failure probability p=${p}, difficulty=${s.difficulty}, contextCoverage=${s.contextCoverage}` };
  return { route: "fast_specialist", effort: "low", contextAction: "minimal", verificationDepth: 1, reason: `low failure probability p=${p}; cheapest sufficient free specialist path` };
}
export function calibrateMetacognition(outcomes: Array<{ predicted: number; actualFailure: boolean }>, bins = 5): { brier: number; ece: number; n: number; bins: Array<{ lo: number; hi: number; n: number; predictedMean: number; actualRate: number }>; note: string } {
  if (!outcomes.length) return { brier: 0, ece: 0, n: 0, bins: [], note: "no calibration outcomes (NOT_MEASURED)" };
  const brier = outcomes.reduce((a, o) => a + (o.predicted - (o.actualFailure ? 1 : 0)) ** 2, 0) / outcomes.length;
  const bk: Array<{ lo: number; hi: number; n: number; predictedMean: number; actualRate: number }> = [];
  let ece = 0;
  for (let i = 0; i < bins; i++) { const lo = i / bins, hi = (i + 1) / bins; const g = outcomes.filter((o) => o.predicted >= lo && (i === bins - 1 ? o.predicted <= hi : o.predicted < hi)); if (!g.length) continue; const pm = g.reduce((a, o) => a + o.predicted, 0) / g.length; const ar = g.filter((o) => o.actualFailure).length / g.length; ece += (g.length / outcomes.length) * Math.abs(pm - ar); bk.push({ lo, hi, n: g.length, predictedMean: Number(pm.toFixed(4)), actualRate: Number(ar.toFixed(4)) }); }
  return { brier: Number(brier.toFixed(4)), ece: Number(ece.toFixed(4)), n: outcomes.length, bins: bk, note: "calibration must be measured on independent holdout; in-sample calibration is not generalization evidence" };
}

// ---------------- WP522 Adaptive computation budget ----------------
export interface AdaptiveBudgetInput { difficulty: number; risk: number; successProbability?: number; freeModelAvailable: boolean; paidAllowed: boolean; remainingTokens: number; remainingWallMs: number; expectedValueUsd?: number; costPerCallUsd?: number; previousFailures?: number; estimatedCallMs?: number }
export interface ComputationBudgetV14 { mode: "fast" | "standard" | "collective" | "slow_adversarial"; maxModelCalls: number; effort: "low" | "high"; verificationDepth: number; allowCollective: boolean; allowRepair: boolean; speculativeBranches: number; expectedNetBenefitUsd: number; justification: string }
export function planAdaptiveComputationBudget(input: AdaptiveBudgetInput): ComputationBudgetV14 {
  const diff = Math.max(1, Math.min(5, input.difficulty)); const risk = Math.max(0, Math.min(4, input.risk)); const p = input.successProbability ?? 0.65; const failures = input.previousFailures ?? 0;
  const estCallMs = input.estimatedCallMs ?? 15000; const callCost = input.costPerCallUsd ?? 0; const expectedValue = (input.expectedValueUsd ?? 0.02) * p;
  const affordableCalls = Math.max(1, Math.min(Math.floor(input.remainingWallMs / Math.max(1, estCallMs)), Math.floor(input.remainingTokens / 4000)));
  let wanted = diff <= 2 && risk <= 1 ? 1 : diff >= 4 || risk >= 3 ? 4 : 2;
  wanted += Math.min(2, failures);
  if (!input.freeModelAvailable) wanted = Math.min(wanted, input.paidAllowed ? 1 : 0);
  let calls = Math.max(0, Math.min(wanted, affordableCalls));
  const cost = calls * callCost; const net = expectedValue - cost;
  if (calls > 1 && callCost > 0 && net < 0) { calls = 0; } // too expensive: not justified by expected value
  const mode: ComputationBudgetV14["mode"] = calls <= 1 && risk <= 1 && diff <= 2 ? "fast" : risk >= 3 ? "slow_adversarial" : calls >= 2 ? "collective" : "standard";
  const verificationDepth = mode === "slow_adversarial" ? 4 : mode === "collective" ? 2 : 1;
  return { mode, maxModelCalls: calls, effort: (diff >= 4 || risk >= 3 || failures > 0) ? "high" : "low", verificationDepth, allowCollective: calls >= 2, allowRepair: failures > 0 || calls >= 2, speculativeBranches: risk >= 3 && calls >= 3 ? 1 : 0, expectedNetBenefitUsd: Number(net.toFixed(6)), justification: `difficulty=${diff}, risk=${risk}, p=${p}, failures=${failures}, free=${input.freeModelAvailable}, affordableCalls=${affordableCalls}, wanted=${wanted} -> calls=${calls} mode=${mode}; no arbitrary agent cap, budget-driven` };
}

// ---------------- WP523 Recursive experience organizations ----------------
export interface ExperienceOrgPlan { rootId: string; agents: Array<{ id: string; role: string; parentId: string | null; task: string; masterOf: string[] }>; physicalSessions: number; modelCalls: number; independentVerificationRequired: true; note: string }
export class RecursiveExperienceOrganization {
  readonly runtime: VirtualAgentRuntime;
  readonly metrics = { logicalAgents: 0, subMasters: 0, workers: 0, physicalSessions: 0, modelCalls: 0 };
  constructor(now: () => number = Date.now) { this.runtime = new VirtualAgentRuntime({ async createSession() { throw new Error("experience organization planning never materializes sessions"); } }, { maxPhysicalSlots: 1, now }); }
  buildPlan(opts: { taskFamily: string; includeRoles?: string[]; maxWorkersPerRole?: number } ): ExperienceOrgPlan {
    const roles = opts.includeRoles ?? ["procedure_extraction", "generalization", "counterexample_discovery", "security_review", "benchmark", "integration_verification"];
    const root = this.runtime.createLogicalAgent({ id: `root:${opts.taskFamily}`, role: "ROOT_MASTER", parentId: null, masterId: null, taskId: opts.taskFamily, capabilities: ["plan", "evidence_aggregate", "spawn_submaster"], contextRefs: [], artifactRefs: [], verificationPolicy: "independent_verifier" });
    this.metrics.logicalAgents++;
    const agents: ExperienceOrgPlan["agents"] = [{ id: root.id, role: root.role, parentId: null, task: "coordinate experience compilation and independent verification", masterOf: [] }];
    for (const role of roles) {
      const sub = this.spawnSubMaster(root.id, role, opts.taskFamily);
      agents.push({ id: sub.id, role: sub.role, parentId: root.id, task: role, masterOf: [] });
      const workerCount = Math.max(1, opts.maxWorkersPerRole ?? 1);
      for (let i = 0; i < workerCount; i++) {
        const wid = `${sub.id}:worker:${i + 1}`;
        this.runtime.createLogicalAgent({ id: wid, role: "WORKER", parentId: sub.id, masterId: sub.id, taskId: opts.taskFamily, capabilities: [role], contextRefs: [], artifactRefs: [], verificationPolicy: "independent_verifier" });
        this.metrics.logicalAgents++; this.metrics.workers++; agents.push({ id: wid, role: "WORKER", parentId: sub.id, task: role, masterOf: [] });
      }
    }
    this.metrics.subMasters = roles.length;
    return { rootId: root.id, agents, physicalSessions: 0, modelCalls: 0, independentVerificationRequired: true, note: "Recursive logical organization only (no arbitrary logical-agent cap, no physical sessions created); every claim must pass independent verification; model consensus is not evidence." };
  }
  spawnSubMaster(parentId: string, role: string, taskId: string): LogicalAgent {
    const id = `${parentId}:sub:${role}:${this.metrics.subMasters + 1}`;
    const a = this.runtime.createLogicalAgent({ id, role: "SUB_MASTER", parentId, masterId: parentId, taskId, capabilities: ["plan", "spawn_worker", "spawn_submaster", role], contextRefs: [], artifactRefs: [], verificationPolicy: "independent_verifier" });
    this.metrics.logicalAgents++; this.metrics.subMasters++; return a;
  }
}

// ---------------- WP531 Extreme free-first intelligence ----------------
export interface FreeFirstInput { difficulty: number; risk: number; uncertainty: number; freeModels: number; freeCapacity: number; budgetCalls: number; estimatedCallMs: number; budgetWallMs: number; needsDiversity?: boolean; critical?: boolean; previousFailures?: number; toolErrors?: number; predictedSuccess?: number }
export function planFreeFirstStrategies(input: FreeFirstInput): { strategies: Array<{ name: string; calls: number; reason: string }>; totalEstimatedCalls: number; estimatedWallMs: number; paidAllowed: false; stopConditions: string[]; reason: string } {
  const strategies: Array<{ name: string; calls: number; reason: string }> = [];
  const p = input.predictedSuccess ?? 0.65;
  if (input.difficulty >= 3 && input.uncertainty >= 0.4) strategies.push({ name: "independent_decomposition", calls: 2, reason: "decomposable difficult task benefits from independent decomposition" });
  if (input.freeModels >= 2 && input.uncertainty >= 0.45) strategies.push({ name: "cross_model_questioning", calls: 2, reason: "provider diversity across free models reduces correlated error" });
  if ((input.previousFailures ?? 0) > 0) strategies.push({ name: "counterexample_exchange", calls: 2, reason: "prior failure: exchange minimal counterexample between free solver and verifier" });
  if (input.previousFailures ?? 0) strategies.push({ name: "recursive_repair", calls: 1, reason: "repair from failing checks before fresh reasoning" });
  if (input.freeModels >= 2) strategies.push({ name: "expert_specialization", calls: 1, reason: "route to category-specialized free expert when available" });
  if ((input.critical || input.risk >= 3) && input.freeCapacity >= 2) strategies.push({ name: "adaptive_best_of_n", calls: 2, reason: "critical/high-risk task: adaptive free alternatives cancel on first verified" });
  if (input.risk >= 2 || input.needsDiversity) strategies.push({ name: "independent_verification", calls: 1, reason: "verified quality requires independent verification" });
  if (input.uncertainty >= 0.7) strategies.push({ name: "alternative_representation", calls: 1, reason: "high uncertainty: try alternative representation/plan" });
  if (input.needsDiversity || input.risk >= 3) strategies.push({ name: "solver_verifier_organization", calls: 2, reason: "solver-verifier free organization with independent hidden verification" });
  let total = strategies.reduce((a, s) => a + s.calls, 0);
  let selected = strategies;
  // Avoid unnecessary calls: free is not a reason to overspend time/operations; low difficulty/risk uses one specialist unless diversity requested.
  if (input.difficulty <= 2 && input.risk <= 1 && !input.needsDiversity && !(input.previousFailures ?? 0)) { selected = [{ name: "single_free_specialist", calls: 1, reason: "low difficulty/risk: minimum sufficient computation; extra free calls would add operational cost without expected benefit" }]; total = 1; }
  else if (total > input.budgetCalls) {
    // Greedy priority selection within the call budget; always keep the first (highest-priority) strategy even if it alone exceeds a tiny budget.
    const kept: typeof strategies = []; let used = 0;
    for (const st of strategies) { if (!kept.length || used + st.calls <= input.budgetCalls) { kept.push(st); used += st.calls; } }
    selected = kept; total = used;
  }
  const estimatedWallMs = total * input.estimatedCallMs;
  return { strategies: selected, totalEstimatedCalls: total, estimatedWallMs, paidAllowed: false, stopConditions: ["stop on independent hidden-verifier PASS", "cancel redundant alternatives on first verified result", "do not retry same failure signature without new evidence", "stay within budgetCalls/budgetWallMs"], reason: `free-first only (paid requires V13 guard); selected ${selected.length} strategies totaling ${total} estimated calls (${estimatedWallMs}ms), p=${p}, freeModels=${input.freeModels}` };
}

// ---------------- WP532 Paid expert knowledge amortization ----------------
export interface PaidKnowledgeExtraction { experienceId: string; family: string; procedure?: ProcedureV14; invariants: string[]; counterexamples: Array<{ invariant: string; reproducerHint: string }>; transformations: string[]; recoveryStrategies: string[]; artifactHash: string; securityScope: string; requiresFreshVerification: true; note: string }
export function extractPaidExpertKnowledge(input: { experienceId: string; family: string; artifact: ArtifactBundleV13; verificationEvidence: string; paidCall: boolean; license: string; securityScope: string; diffs?: VerifiedDiffFile[]; source?: string }): { extracted: PaidKnowledgeExtraction; reuseCandidateIds: string[]; note: string } {
  const invariantLines = String(input.verificationEvidence).split(/[\n;]+/).map((s) => s.trim()).filter((s) => /pass|assert|invariant|must|reject|require/i.test(s)).slice(0, 8);
  const transformations: string[] = []; let procedure: ProcedureV14 | undefined;
  if (input.diffs?.length) {
    const a = synthesizeVirtualDtorProcedure(input.diffs, { experienceIds: [input.experienceId], source: input.source ?? "paid_expert_experience", license: input.license });
    const b = synthesizeExactAllowlistProcedure(input.diffs, { experienceIds: [input.experienceId], source: input.source ?? "paid_expert_experience", license: input.license });
    if (a.ok) { procedure = a.procedure; transformations.push("cpp_virtual_destructor_template"); }
    if (b.ok) { procedure = procedure ?? b.procedure; transformations.push("python_exact_allowlist_template"); }
  }
  const extracted: PaidKnowledgeExtraction = {
    experienceId: input.experienceId, family: input.family, procedure: procedure ? { ...procedure, status: "candidate", provenance: { ...procedure.provenance, source: `paid_expert:${input.paidCall ? "paid" : "free"}`, experienceIds: [input.experienceId], license: input.license } } : undefined,
    invariants: invariantLines, counterexamples: invariantLines.filter((l) => /reject|fail|not|invalid/i.test(l)).map((l) => ({ invariant: l, reproducerHint: "derive minimal input from failing invariant" })), transformations, recoveryStrategies: ["apply verified corrective procedure only after preconditions", "run counterexample tests before accepting candidate"],
    artifactHash: input.artifact.treeHash, securityScope: input.securityScope, requiresFreshVerification: true,
    note: "Paid (or free) expert knowledge is extracted only from verified artifacts; every extracted item still requires fresh-context independent verification and is not model weight training. Real paid amortization impact NOT_MEASURED unless paid calls are authorized and independent reuse is measured.",
  };
  const reuseCandidateIds = [input.family + ":invariants", ...(procedure ? [procedure.id] : []), ...transformations];
  return { extracted, reuseCandidateIds, note: "Amortization requires independent future tasks; 0 paid calls in this run, so this is an engine-only extraction path." };
}

// ---------------- WP517 Differential intelligence execution ----------------
export type DiffChangeKind = "source" | "dependency" | "contract" | "test" | "environment" | "security";
export interface DiffChangeEvent { kind: DiffChangeKind; paths?: string[]; hashes?: string[]; contractHash?: string; newSecurityScope?: string; newEnvironmentFingerprint?: string; detail?: string }
export function classifyChange(input: { path?: string; changeType?: string }): DiffChangeKind {
  const p = (input.path ?? "").toLowerCase(); const ct = (input.changeType ?? "").toLowerCase();
  if (ct.includes("security") || /security|policy|permission/.test(p)) return "security";
  if (ct.includes("contract") || /contract|schema|interface\.md/.test(p)) return "contract";
  if (ct.includes("environment") || /(^|\/)(\.env|dockerfile|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements.*\.txt|tsconfig\.json)$/.test(p)) return "environment";
  if (ct.includes("dependency") || /(^|\/)(package\.json|cargo\.toml|go\.mod|pyproject\.toml)$/.test(p)) return "dependency";
  if (ct.includes("test") || /(\.test\.|\.spec\.|(^|\/)tests?\/|verify\/)/.test(p)) return "test";
  return "source";
}
export function applyDifferentialChanges(graph: VerifiedComputationGraph, changes: DiffChangeEvent[]): { invalidated: string[]; byKind: Record<string, number>; staleNodes: number; reason: string } {
  const byKind: Record<string, number> = {}; const allInv = new Set<string>();
  const propagate = (start: string[]) => { const q = [...start]; while (q.length) { const k = q.shift()!; const n = graph.get(k); if (!n) continue; for (const d of n.downstreamKeys) { const dn = graph.get(d); if (dn && !dn.invalidated) { dn.invalidated = true; dn.invalidationReason = `upstream ${k} invalidated (differential)`; allInv.add(d); graph.metrics.invalidatedDownstream++; q.push(d); } } } };
  for (const ch of changes) {
    const invalidatedNow: string[] = [];
    if (ch.paths?.length || ch.hashes?.length) invalidatedNow.push(...graph.invalidatePaths(ch.paths ?? [], ch.hashes ?? []));
    const touched: string[] = [];
    for (const n of graph.all()) {
      if (n.invalidated) continue;
      let hit = false;
      if (ch.kind === "contract" && ch.contractHash !== undefined && n.contractHash !== ch.contractHash) hit = true;
      if (ch.kind === "security" && ch.newSecurityScope !== undefined && n.securityScope !== ch.newSecurityScope) hit = true;
      if (ch.kind === "environment" && ch.newEnvironmentFingerprint !== undefined && n.environmentFingerprint !== ch.newEnvironmentFingerprint) hit = true;
      if (hit) { n.invalidated = true; n.invalidationReason = `differential ${ch.kind} change: ${ch.detail ?? "binding changed"}`; invalidatedNow.push(n.key); touched.push(n.key); graph.metrics.invalidatedByPath++; }
    }
    if (touched.length) propagate(touched);
    for (const k of invalidatedNow) allInv.add(k);
    byKind[ch.kind] = (byKind[ch.kind] ?? 0) + invalidatedNow.length;
  }
  return { invalidated: Array.from(allInv), byKind, staleNodes: graph.all().filter((n) => n.invalidated).length, reason: "Differential invalidation is targeted by source/dependency/test path, contract hash, security scope, environment fingerprint, and propagates to downstream consumers; unaffected nodes remain reusable." };
}

// ---------------- WP518 Verified macro operations ----------------
export interface MacroStepV14 { id: string; capability: string; kind: "local" | "tool"; run: (ctx: Record<string, unknown>) => unknown | Promise<unknown>; rollback?: (ctx: Record<string, unknown>, result: unknown) => unknown | Promise<unknown> }
export interface MacroOperationV14 { id: string; name: string; version: string; steps: MacroStepV14[]; requiredCapabilities: string[]; transaction: boolean; audit: boolean; description: string }
export interface MacroRunResult { ok: boolean; macroId: string; results: Array<{ stepId: string; ok: boolean; result?: unknown; error?: string }>; audit: Array<{ at: number; stepId: string; capability: string; kind: string; event: string }>; wallMs: number; toolCallsExecuted: number; toolCallsSaved: number; cancelled: boolean; rolledBack: boolean; rollbacksRun: number; reason: string }
export class MacroRuntime {
  readonly metrics = { executions: 0, succeeded: 0, cancelled: 0, rolledBack: 0, toolCallsExecuted: 0, toolCallsSaved: 0, capabilityDenied: 0 };
  async execute(macro: MacroOperationV14, ctx: Record<string, unknown>, opts: { capabilities: string[]; cancelled?: () => boolean; baselineToolCalls?: number }): Promise<MacroRunResult> {
    this.metrics.executions++; const t0 = performance.now(); const audit: MacroRunResult["audit"] = []; const results: MacroRunResult["results"] = [];
    const missing = macro.requiredCapabilities.filter((c) => !opts.capabilities.includes(c));
    if (missing.length) { this.metrics.capabilityDenied++; return { ok: false, macroId: macro.id, results: [], audit, wallMs: Math.round(performance.now() - t0), toolCallsExecuted: 0, toolCallsSaved: 0, cancelled: false, rolledBack: false, rollbacksRun: 0, reason: `missing capabilities: ${missing.join(",")}` }; }
    let toolCalls = 0; const completed: Array<{ step: MacroStepV14; result: unknown }> = []; let cancelled = false; let error: string | undefined;
    for (const step of macro.steps) {
      if (opts.cancelled?.()) { cancelled = true; audit.push({ at: Date.now(), stepId: step.id, capability: step.capability, kind: step.kind, event: "cancelled_before_step" }); break; }
      try {
        const res = await step.run(ctx); toolCalls += step.kind === "tool" ? 1 : 0; completed.push({ step, result: res }); results.push({ stepId: step.id, ok: true, result: res });
        audit.push({ at: Date.now(), stepId: step.id, capability: step.capability, kind: step.kind, event: "step_completed" });
      } catch (e: any) { error = String(e?.message ?? e); results.push({ stepId: step.id, ok: false, error }); audit.push({ at: Date.now(), stepId: step.id, capability: step.capability, kind: step.kind, event: "step_failed" }); break; }
    }
    let rolledBack = false, rollbacksRun = 0;
    if ((cancelled || error) && macro.transaction) {
      for (const c of completed.reverse()) if (c.step.rollback) { try { await c.step.rollback(ctx, c.result); rollbacksRun++; } catch { /* recorded below */ } }
      rolledBack = rollbacksRun === completed.filter((c) => c.step.rollback).length; this.metrics.rolledBack++;
      if (audit.length) audit.push({ at: Date.now(), stepId: "*", capability: "*", kind: "local", event: `rollback_completed:${rollbacksRun}` });
      // Invalidate results of rolled-back steps in the returned result list
      for (const r of results) if (r.ok) { r.ok = false; r.error = "rolled back"; }
    }
    const baseline = opts.baselineToolCalls ?? macro.steps.length; const saved = Math.max(0, baseline - toolCalls);
    this.metrics.toolCallsExecuted += toolCalls; this.metrics.toolCallsSaved += saved;
    if (cancelled) this.metrics.cancelled++; const ok = !cancelled && !error; if (ok) this.metrics.succeeded++;
    return { ok, macroId: macro.id, results, audit, wallMs: Math.round(performance.now() - t0), toolCallsExecuted: toolCalls, toolCallsSaved: saved, cancelled, rolledBack, rollbacksRun, reason: ok ? "macro completed within capabilities and audit rules" : cancelled ? "cancelled; transaction rolled back" : `failed at step: ${error}` };
  }
}
export function buildDiagnosticMacro(): MacroOperationV14 {
  return {
    id: "macro_diagnose_failure_v1", name: "Retrieve symbols -> inspect deps -> targeted tests -> extract counterexample", version: "1.0.0", requiredCapabilities: ["read_symbols", "run_tests"], transaction: true, audit: true,
    description: "Collapses repeated diagnostic sequence into one audited macro operation with one targeted tool call.",
    steps: [
      { id: "retrieve_symbols", capability: "read_symbols", kind: "local", run: (ctx) => { const files = (ctx.files as Record<string, string>) ?? {}; return Object.keys(files).flatMap((f) => Array.from(files[f].matchAll(/\b(?:class|def)\s+(\w+)/g)).map((m) => `${f}:${m[1]}`)); }, rollback: () => undefined },
      { id: "inspect_dependencies", capability: "read_symbols", kind: "local", run: (ctx) => (ctx.dependencies as string[]) ?? [] },
      { id: "run_targeted_tests", capability: "run_tests", kind: "tool", run: (ctx) => { const runner = ctx.runTests as undefined | (() => unknown); if (typeof runner !== "function") throw new Error("runTests capability not provided"); return runner(); }, rollback: () => undefined },
      { id: "extract_counterexample", capability: "read_symbols", kind: "local", run: (ctx) => ({ signature: String(ctx.failureSignature ?? "unknown"), reproducer: ctx.failingInput ?? null }) },
    ],
  };
}

// ---------------- WP527 Orchestration learning + WP528 shadow policy tournament ----------------
export interface RouteContextV14 { taskFamily: string; difficulty: number; risk: number; mode: string }
export interface OutcomeRecordV14 { context: RouteContextV14; policyId: string; verified: boolean; tokens: number; wallMs: number; costUsd: number; modelCalls: number; procedureReuse?: boolean }
export class OrchestrationLearner {
  private stats = new Map<string, { n: number; verified: number; tokens: number; wallMs: number; costUsd: number }>();
  readonly note = "Orchestration-level learning only: updates route statistics from verified outcomes; does NOT train model weights.";
  record(o: OutcomeRecordV14): void {
    const key = `${o.context.taskFamily}|${o.context.mode}|${o.policyId}`; const s = this.stats.get(key) ?? { n: 0, verified: 0, tokens: 0, wallMs: 0, costUsd: 0 };
    s.n++; s.verified += o.verified ? 1 : 0; s.tokens += o.tokens; s.wallMs += o.wallMs; s.costUsd += o.costUsd; this.stats.set(key, s);
  }
  recommend(ctx: RouteContextV14, candidates: string[], opts: { maxAvgTokens?: number; maxAvgWallMs?: number } = {}): { selected: string; ranking: Array<{ policyId: string; n: number; successRate: number; avgTokens: number; avgWallMs: number; avgCostUsd: number; score: number }>; note: string } {
    const ranking = candidates.map((policyId) => {
      const s = this.stats.get(`${ctx.taskFamily}|${ctx.mode}|${policyId}`) ?? { n: 0, verified: 0, tokens: 0, wallMs: 0, costUsd: 0 };
      const successRate = (s.verified + 1) / (s.n + 2);
      const avgTokens = s.n ? s.tokens / s.n : 0, avgWallMs = s.n ? s.wallMs / s.n : 0, avgCostUsd = s.n ? s.costUsd / s.n : 0;
      const overBudget = (opts.maxAvgTokens && avgTokens > opts.maxAvgTokens) || (opts.maxAvgWallMs && avgWallMs > opts.maxAvgWallMs);
      const score = overBudget ? -1 : successRate * 2 - Math.min(0.5, avgTokens / 200000) - Math.min(0.5, avgWallMs / 120000) - avgCostUsd * 10;
      return { policyId, n: s.n, successRate: Number(successRate.toFixed(4)), avgTokens: Math.round(avgTokens), avgWallMs: Math.round(avgWallMs), avgCostUsd: Number(avgCostUsd.toFixed(6)), score: Number(score.toFixed(4)) };
    }).sort((a, b) => b.score - a.score);
    return { selected: ranking[0]?.policyId ?? candidates[0] ?? "none", ranking, note: this.note };
  }
  snapshot() { return { entries: Array.from(this.stats.entries()).map(([key, s]) => ({ key, ...s })), note: this.note }; }
}
export interface ShadowPolicyOutcomeV14 { taskId: string; policyId: string; verified: boolean; latencyMs: number; costUsd: number; reliable: boolean }
export function runShadowPolicyTournament(policies: Array<{ id: string; description: string; production?: boolean }>, outcomes: ShadowPolicyOutcomeV14[]): { valid: boolean; reason: string; policies: Array<{ policyId: string; n: number; quality: number; avgLatencyMs: number; avgCostUsd: number; reliability: number; pareto: boolean; dominates: string[]; dominatedBy: string[] }>; paretoFrontier: string[]; productionChanged: false; note: string } {
  const taskIdsByPolicy = new Map<string, Set<string>>();
  for (const p of policies) taskIdsByPolicy.set(p.id, new Set(outcomes.filter((o) => o.policyId === p.id).map((o) => o.taskId)));
  const base = taskIdsByPolicy.get(policies[0]?.id ?? ""); const sameTasks = policies.length >= 2 && !!base && base.size > 0 && policies.every((p) => { const s = taskIdsByPolicy.get(p.id)!; return s.size === base.size && Array.from(base).every((t) => s.has(t)); });
  if (!sameTasks) return { valid: false, reason: "shadow tournament requires every challenger to cover the identical independent task set", policies: [], paretoFrontier: [], productionChanged: false, note: "production policy is never changed automatically" };
  const rows = policies.map((p) => {
    const os = outcomes.filter((o) => o.policyId === p.id); const n = os.length;
    return { policyId: p.id, n, quality: Number((os.filter((o) => o.verified).length / n).toFixed(4)), avgLatencyMs: Math.round(os.reduce((a, o) => a + o.latencyMs, 0) / n), avgCostUsd: Number((os.reduce((a, o) => a + o.costUsd, 0) / n).toFixed(6)), reliability: Number((os.filter((o) => o.reliable).length / n).toFixed(4)), pareto: true, dominates: [] as string[], dominatedBy: [] as string[] };
  });
  const dominates = (a: typeof rows[0], b: typeof rows[0]) => a.quality >= b.quality && a.reliability >= b.reliability && a.avgLatencyMs <= b.avgLatencyMs && a.avgCostUsd <= b.avgCostUsd && (a.quality > b.quality || a.reliability > b.reliability || a.avgLatencyMs < b.avgLatencyMs || a.avgCostUsd < b.avgCostUsd);
  for (const a of rows) for (const b of rows) if (a.policyId !== b.policyId && dominates(a, b)) { a.dominates.push(b.policyId); b.dominatedBy.push(a.policyId); }
  for (const r of rows) r.pareto = r.dominatedBy.length === 0;
  return { valid: true, reason: "common task set verified; Pareto frontier computed on quality/latency/cost/reliability", policies: rows, paretoFrontier: rows.filter((r) => r.pareto).map((r) => r.policyId), productionChanged: false, note: "Shadow mode only; production policy remains unchanged and requires explicit approval." };
}

// ---------------- WP520/533 Fast path / slow path runtime composing V13 ----------------
export interface V14ExecuteOptions {
  procedureContext?: ProcedureContext;
  family?: string;
  learningSplit?: "train" | "holdout" | "unseen" | "test";
  allowSlowEscalation?: boolean;
  disallowSlowFallback?: boolean;
  metacognitiveSignals?: Partial<MetacognitiveSignals>;
  counterfactual?: { modelCalls: number; inputTokens: number; outputTokens: number; wallMs: number; measuredFrom: string };
  failureSignature?: string;
  experienceId?: string;
  taskLanguage?: string;
  semanticTags?: string[];
}
export interface V14ExecutionResult {
  taskId: string; success: boolean; verified: boolean; path: "fast_procedure" | "fast_deterministic_or_cache" | "slow_specialist" | "slow_collective" | "failed";
  stageName: string; evidence: string; artifact?: ArtifactBundleV13; proof?: ProofCarryingArtifact; proofValid?: boolean;
  procedureId?: string; applicableProcedures: string[]; procedureVerificationEvidence?: string; escalationUsed: boolean;
  meta?: { failureProbability: number; confidence: string; route: string; effort: string; verificationDepth: number; reason: string };
  budget?: ComputationBudgetV14; replayMatches: string[]; failureMatches: string[]; counterexampleTestsRun: number;
  calls: ModelCallRecordV13[]; tokens: { input: number; output: number; reasoning: number; cacheRead: number }; wallMs: number; listCostUsd: number;
  avoided: { physicalSessions: number; modelCalls: number; inputTokens: number; outputTokens: number; wallMs: number };
  counterfactual?: V14ExecuteOptions["counterfactual"]; experienceRecorded?: boolean; kernelResult?: ExecutionResult; error?: string;
}
export interface V14RuntimeOptions {
  kernel: ExecutionKernel; backend?: KernelBackend; procedures?: ProcedureRegistry; counterexamples?: CounterexampleMemory;
  replay?: ExperienceReplayIndex; knowledge?: CollectiveKnowledgeGraph; metacognition?: typeof estimateFailureProbability;
  learner?: OrchestrationLearner; now?: () => number;
}
export class FastSlowPathRuntime {
  readonly kernel: ExecutionKernel; readonly backend?: KernelBackend; readonly procedures: ProcedureRegistry; readonly counterexamples: CounterexampleMemory;
  readonly replay: ExperienceReplayIndex; readonly knowledge: CollectiveKnowledgeGraph; readonly learner: OrchestrationLearner; readonly now: () => number;
  readonly metrics = { executed: 0, fastProcedure: 0, fastDeterministicOrCache: 0, slowSpecialist: 0, slowCollective: 0, escalated: 0, failed: 0, verified: 0, experiencesRecorded: 0, holdoutExperiencesRejected: 0, procedureApplications: 0, counterexampleTests: 0, knowledgeAsserted: 0 };
  constructor(opts: V14RuntimeOptions) {
    this.now = opts.now ?? Date.now;
    this.kernel = opts.kernel; this.backend = opts.backend ?? opts.kernel.backend; this.procedures = opts.procedures ?? new ProcedureRegistry(); this.counterexamples = opts.counterexamples ?? new CounterexampleMemory(this.now);
    this.replay = opts.replay ?? new ExperienceReplayIndex(); this.knowledge = opts.knowledge ?? new CollectiveKnowledgeGraph(); this.learner = opts.learner ?? new OrchestrationLearner();
  }
  private buildSignals(req: ExecutionRequest, opts: V14ExecuteOptions): MetacognitiveSignals {
    const hist = this.learner.snapshot().entries.filter((e) => e.key.startsWith(`${opts.family ?? req.metadata?.family ?? "general"}|`)).reduce((a, e) => ({ n: a.n + e.n, v: a.v + e.verified }), { n: 0, v: 0 });
    return { difficulty: Number(req.metadata?.difficulty ?? 2), risk: req.dataClassification === "private" || req.dataClassification === "sensitive" ? 3 : Number(req.metadata?.risk ?? 1), contextCoverage: Number(req.metadata?.contextCoverage ?? 0.85), toolErrors: Number(req.metadata?.toolErrors ?? 0), verificationFailures: Number(req.metadata?.verificationFailures ?? 0), contradictoryArtifacts: Number(req.metadata?.contradictoryArtifacts ?? 0), reasoningInstability: Number(req.metadata?.reasoningInstability ?? 0), repeatedAttempts: Number(req.metadata?.repeatedAttempts ?? 0), historicalSuccessRate: hist.n ? hist.v / hist.n : undefined, historicalSamples: hist.n, ...opts.metacognitiveSignals };
  }
  private recordExperience(req: ExecutionRequest, result: V14ExecutionResult, opts: V14ExecuteOptions): void {
    if (opts.learningSplit !== "train") return;
    const files = opts.procedureContext ? Object.keys(opts.procedureContext.files) : Object.keys(req.inputHashes);
    const symbols = opts.procedureContext ? Object.values(opts.procedureContext.files).flatMap((c) => Array.from(c.matchAll(/\b(?:class|def)\s+(\w+)/g)).map((m) => m[1])) : [];
    const entry: ExperienceEntryV14 = {
      id: opts.experienceId ?? `exp_${req.taskId}_${this.replay.metrics.added + this.replay.metrics.failuresAdded + 1}`, taskId: req.taskId,
      kind: result.success && result.path !== "fast_procedure" ? "model_success" : result.success ? "procedure_reuse" : "model_failure",
      family: opts.family ?? String(req.metadata?.family ?? "general"), language: opts.taskLanguage ?? opts.procedureContext?.language,
      split: "train", success: result.success, verified: result.verified, artifactHash: result.artifact?.treeHash, procedureId: result.procedureId,
      model: result.calls.find((c) => c.free)?.model, tokens: result.tokens, wallMs: result.wallMs, listCostUsd: result.listCostUsd, modelCalls: result.calls.length,
      failureSignature: result.success ? undefined : (opts.failureSignature ?? result.error ?? result.evidence.slice(0, 120)),
      contractHash: hashTextV13(req.verificationContract), repoRevision: req.repoRevision, environmentFingerprint: req.toolEnvironmentHash ?? "lab-v14",
      securityScope: req.permissionScope, files, symbols, semanticTags: opts.semanticTags ?? [opts.family ?? "general", opts.taskLanguage ?? "unknown"], createdAt: this.now(),
    };
    const r = this.replay.add(entry);
    if (r.ok) {
      this.metrics.experiencesRecorded++; result.experienceRecorded = true;
      const k = this.knowledge.assert({ kind: result.success ? "successful_plan" : "failed_plan", subject: entry.family, canonicalKey: `${entry.taskId}:${entry.id}`, payload: { path: result.path, procedureId: result.procedureId, tokens: result.tokens, wallMs: result.wallMs, evidence: result.evidence.slice(0, 200) }, provenance: { source: "v14.fastSlowPathRuntime", evidenceClass: result.verified ? "verified" : "measured", confidence: result.verified ? 1 : 0.5, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope, environment: req.toolEnvironmentHash }, critical: false, tags: [entry.family, result.path] });
      if (k.ok) this.metrics.knowledgeAsserted++;
      // WP519 counterexample memory on verified failures with sig
      if (!result.success) {
        const ce = this.counterexamples.record({ family: entry.family, violatedInvariant: req.verificationContract, failureSignature: entry.failureSignature ?? "unknown_failure", minimalReproducer: { taskId: req.taskId, inputHashes: req.inputHashes }, relevantModelStrategy: result.path, verificationEvidence: result.evidence || "hidden verifier FAIL evidence recorded", provenance: { source: "v14.experience", experienceId: entry.id, repoRevision: req.repoRevision }, securityScope: req.permissionScope });
        if (ce.ok) this.metrics.knowledgeAsserted++;
      }
    }
  }
  async execute(req: ExecutionRequest, opts: V14ExecuteOptions = {}): Promise<V14ExecutionResult> {
    this.metrics.executed++; const started = this.now(); const t0 = performance.now();
    const signals = this.buildSignals(req, opts); const est = estimateFailureProbability(signals); const recommendation = recommendMetacognitiveRoute(signals, est.failureProbability);
    const budget = planAdaptiveComputationBudget({ difficulty: signals.difficulty, risk: signals.risk ?? 1, successProbability: 1 - est.failureProbability, freeModelAvailable: !!this.backend, paidAllowed: this.kernel.profile.paidAllowed && req.escalationPolicy !== "never_paid", remainingTokens: req.resourceBudget.maxTokens, remainingWallMs: req.resourceBudget.maxWallMs, previousFailures: signals.repeatedAttempts });
    const base: V14ExecutionResult = { taskId: req.taskId, success: false, verified: false, path: "failed", stageName: "", evidence: "", applicableProcedures: [], escalationUsed: false, meta: { failureProbability: est.failureProbability, confidence: est.confidence, route: recommendation.route, effort: recommendation.effort, verificationDepth: recommendation.verificationDepth, reason: recommendation.reason }, budget, replayMatches: [], failureMatches: [], counterexampleTestsRun: 0, calls: [], tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: 0, listCostUsd: 0, avoided: { physicalSessions: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0 }, counterfactual: opts.counterfactual };
    try {
      // Replay retrieval (query-drives context; never injects holdout)
      if (opts.procedureContext) {
        const q: ExperienceQuery = { family: opts.family, language: opts.taskLanguage ?? opts.procedureContext.language, contractHash: hashTextV13(req.verificationContract), repoRevision: req.repoRevision, environmentFingerprint: req.toolEnvironmentHash ?? "lab-v14", securityScope: req.permissionScope, files: Object.keys(opts.procedureContext.files), symbols: Object.values(opts.procedureContext.files).flatMap((c) => Array.from(c.matchAll(/\b(?:class|def)\s+(\w+)/g)).map((m) => m[1])), semanticTags: opts.semanticTags ?? [opts.family ?? "general"] };
        base.replayMatches = this.replay.retrieveSuccesses(q, 3).map((m) => m.entry.id);
        base.failureMatches = this.replay.retrieveFailures({ ...q, failureSignature: opts.failureSignature }, 3).map((m) => m.entry.id);
      }
      // FAST PATH 1: verified procedures (applicability verified; fresh independent verification required)
      if (opts.procedureContext && this.backend?.verify) {
        const ctx = opts.procedureContext;
        const candidates = this.procedures.list().filter((p) => p.status === "verified" && p.securityScope === ctx.securityScope).map((p) => ({ p, app: p.applicability.predicate(ctx) })).filter((x) => x.app.applicable);
        base.applicableProcedures = candidates.map((x) => x.p.id);
        for (const { p } of candidates) {
          const applied = await this.procedures.apply(p.id, ctx, async (a) => { const v = await this.backend!.verify(req, a, { freshWorkspace: true, kind: "fresh" }); return { ok: v.ok, evidence: v.evidence }; });
          this.metrics.procedureApplications++;
          if (!applied.used || !applied.artifact) continue;
          const proof = createProofCarryingArtifact(applied.artifact, hashTextV13(req.verificationContract), applied.evidence ?? "procedure verified", { verifierVersion: "v14.procedure.verifier.1" });
          base.success = true; base.verified = validateProofArtifact(proof, applied.artifact).valid; base.path = "fast_procedure"; base.stageName = "fast_verified_procedure";
          base.artifact = applied.artifact; base.proof = proof; base.proofValid = base.verified; base.procedureId = p.id; base.procedureVerificationEvidence = applied.evidence;
          base.evidence = `procedure ${p.id} applied after applicability check; ${applied.evidence}`; base.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: opts.counterfactual?.inputTokens ?? 0, outputTokens: opts.counterfactual?.outputTokens ?? 0, wallMs: opts.counterfactual?.wallMs ?? 0 };
          base.wallMs = Math.round(performance.now() - t0); this.metrics.fastProcedure++; this.metrics.verified++;
          this.knowledge.assert({ kind: "runtime_measurement", subject: p.family, canonicalKey: `proc_reuse:${req.taskId}:${p.id}`, payload: { taskId: req.taskId, procedureId: p.id, modelCalls: 0, wallMs: base.wallMs, verification: applied.evidence }, provenance: { source: "v14.fastSlowPathRuntime", evidenceClass: "measured", confidence: 1, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope, environment: req.toolEnvironmentHash }, critical: false, tags: ["procedure_reuse", p.family] });
          this.recordExperience(req, base, opts); // only stored if learningSplit === "train"; unseen/holdout guarded
          this.learner.record({ context: { taskFamily: opts.family ?? String(req.metadata?.family ?? "general"), difficulty: signals.difficulty, risk: signals.risk ?? 1, mode: String(req.metadata?.mode ?? "standard") }, policyId: "fast_procedure", verified: true, tokens: 0, wallMs: base.wallMs, costUsd: 0, modelCalls: 0 });
          const kf = this.knowledge.assert({ kind: "verified_fact", subject: req.taskId, canonicalKey: `verified_procedure_output:${req.taskId}:${applied.artifact.treeHash}`, payload: { procedureId: p.id, artifactHash: applied.artifact.treeHash, evidence: applied.evidence }, provenance: { source: "v14.procedure", evidenceClass: "verified", confidence: 1, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope }, critical: true, tags: ["verified", "procedure"] });
          if (kf.ok) this.metrics.knowledgeAsserted++;
          return base;
        }
      }
      if (opts.disallowSlowFallback) {
        base.success = false; base.verified = false; base.path = "failed"; base.stageName = "no_applicable_verified_procedure"; base.error = "no applicable verified procedure; slow fallback disallowed for this evaluation";
        base.evidence = `applicable procedures: ${base.applicableProcedures.join(",") || "none"}; slow fallback disallowed`;
        base.wallMs = Math.round(performance.now() - t0); this.metrics.failed++; return base;
      }
      // FAST PATH 2 / SLOW PATH via existing V13 kernel (deterministic, cache, specialist, collective)
      // Counterexample pre-execution tests only if a candidate artifact exists? They run after kernel on produced artifact via hidden verifier; skip here.
      const kr = await this.kernel.execute(req);
      base.kernelResult = kr; base.calls = kr.calls; base.tokens = kr.tokens; base.wallMs = kr.wallMs; base.listCostUsd = kr.listCostUsd; base.evidence = kr.evidence; base.artifact = kr.artifact; base.proof = kr.proof; base.proofValid = kr.proofValid;
      if (kr.success && kr.verified && kr.artifact) {
        // WP519 pre-acceptance counterexample tests for this family (if any recorded)
        const fam = opts.family ?? String(req.metadata?.family ?? "general");
        const pre = await this.counterexamples.runPreExecutionTests(fam, kr.artifact, req.permissionScope);
        base.counterexampleTestsRun = pre.ran;
        if (!pre.ok) {
          base.success = false; base.verified = false; base.path = "failed"; base.stageName = kr.stageName; base.error = `counterexample pre-execution test failed: ${pre.failures.join("; ").slice(0, 500)}`;
          this.metrics.failed++; this.recordExperience(req, base, opts); return base;
        }
      }
      if (kr.success && kr.verified) {
        base.success = true; base.verified = true;
        if (kr.stageUsed <= 8) { base.path = "fast_deterministic_or_cache"; base.stageName = kr.stageName; this.metrics.fastDeterministicOrCache++; }
        else if (kr.stageUsed === 10) { base.path = "slow_collective"; base.stageName = kr.stageName; this.metrics.slowCollective++; }
        else { base.path = "slow_specialist"; base.stageName = kr.stageName; this.metrics.slowSpecialist++; }
        this.metrics.verified++;
        const kf = this.knowledge.assert({ kind: "verified_fact", subject: req.taskId, canonicalKey: `verified_kernel_output:${req.taskId}:${kr.artifact?.treeHash}`, payload: { stage: kr.stageName, hash: kr.graphKey, evidence: kr.evidence }, provenance: { source: "v14.fastSlowPathRuntime->v13.kernel", evidenceClass: "verified", confidence: 1, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope, environment: req.toolEnvironmentHash }, critical: true, tags: ["verified", "kernel"] });
        if (kf.ok) this.metrics.knowledgeAsserted++;
        this.recordExperience(req, base, opts);
        this.learner.record({ context: { taskFamily: opts.family ?? String(req.metadata?.family ?? "general"), difficulty: signals.difficulty, risk: signals.risk ?? 1, mode: String(req.metadata?.mode ?? "standard") }, policyId: base.path, verified: true, tokens: base.tokens.input + base.tokens.output, wallMs: base.wallMs, costUsd: base.listCostUsd, modelCalls: base.calls.length });
        return base;
      }
      // Safe slow-path escalation: fast specialist failed -> free collective (same V13 kernel, no duplicate kernel)
      const canEscalateBudget = budget.allowCollective || (req.resourceBudget.maxCalls ?? 0) >= 2;
      if (opts.allowSlowEscalation !== false && canEscalateBudget && !req.metadata?.collective && kr.stageUsed === 9 && this.backend) {
        const escReq: ExecutionRequest = { ...req, metadata: { ...(req.metadata ?? {}), collective: true, escalationFrom: "fast_specialist_failed" } };
        const esc = await this.kernel.execute(escReq);
        base.escalationUsed = true; base.kernelResult = esc; base.calls = [...kr.calls, ...esc.calls];
        base.tokens = { input: base.tokens.input + esc.tokens.input, output: base.tokens.output + esc.tokens.output, reasoning: base.tokens.reasoning + esc.tokens.reasoning, cacheRead: base.tokens.cacheRead + esc.tokens.cacheRead };
        base.wallMs += esc.wallMs; base.listCostUsd += esc.listCostUsd; base.evidence = kr.evidence + " | slow-path collective escalation: " + esc.evidence; base.artifact = esc.artifact; base.proof = esc.proof; base.proofValid = esc.proofValid;
        this.metrics.escalated++;
        if (esc.success && esc.verified) {
          base.success = true; base.verified = true; base.path = "slow_collective"; base.stageName = esc.stageName; this.metrics.slowCollective++; this.metrics.verified++;
          this.recordExperience(req, base, opts); return base;
        }
      }
      base.success = false; base.verified = false; base.path = "failed"; base.stageName = kr.stageName; base.error = kr.error ?? "verification_failed"; this.metrics.failed++;
      this.recordExperience(req, base, opts);
      return base;
    } catch (e: any) {
      base.success = false; base.verified = false; base.path = "failed"; base.error = String(e?.message ?? e).slice(0, 600); base.wallMs = Math.round(performance.now() - t0);
      this.metrics.failed++; return base;
    }
  }
  snapshot() { return { metrics: { ...this.metrics }, procedures: this.procedures.stats, counterexamples: { ...this.counterexamples.metrics }, replay: this.replay.snapshot(), knowledge: this.knowledge.snapshot(), learner: this.learner.snapshot() }; }
}
export function buildExperienceOrganizationPlan(family: string, includeRoles?: string[]): ExperienceOrgPlan { return new RecursiveExperienceOrganization().buildPlan({ taskFamily: family, includeRoles }); }
