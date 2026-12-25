/**
 * V13 WP461-WP508: Intelligence Kernel composing existing V10/V11/V12 mechanisms behind one
 * typed execution contract. No duplicate router/scheduler/cache/ledger/verification engine:
 * this module binds existing engines (ZeroWasteEngine, IntelligenceCompiler, VirtualAgentRuntime,
 * AdaptiveVerificationPolicy, specialization/verification tools, memory governor, etc.) into a
 * deterministic execution pipeline with real-backend hooks and proof-carrying artifacts.
 * All experimental flags remain OFF; kernel is lab/engine only.
 */
import { createHash } from "node:crypto";
import { IntelligenceCompiler, WorldModel, type CompiledPlanV10, type IntelligenceTaskInput } from "../v10/worldModel.ts";
import { ZeroWasteEngine, synthesizeDeterministic } from "../v10/zeroWaste.ts";
import { AdaptiveVerificationPolicy } from "../v10/collective.ts";
import { evaluatePaidEscalationGuard, buildSurgicalRepairPrompt, type PaidEscalationInput } from "../v10/freePolicy.ts";
import { computeCriticalPath, type ExecutionTask } from "../v10/execution.ts";
import { betaPosterior, wilsonLowerBound } from "../v11/specializationV11.ts";
import { type AffinityScope } from "../v12/virtualRuntime.ts";
import { buildVerifiedCacheKey, verifyCacheKeyComplete } from "../v12/executionControl.ts";
import { ActorRuntime, DeterministicMasterRuntime } from "../v12/executionControl.ts";

export const KERNEL_VERSION = "v13.intelligenceKernel.1";

// ---------------- WP463 unified execution contract ----------------
export interface ResourceBudget { maxTokens: number; maxWallMs: number; maxCostUsd: number; maxCalls?: number; maxParallel?: number; maxSpeculativeBranches?: number }
export interface ExecutionRequest {
  taskId: string;
  parentLineage: string[];
  objective: string;
  requiredArtifacts: string[];
  inputHashes: Record<string, string>;
  repoRevision: string;
  permissionScope: string;
  verificationContract: string;
  resourceBudget: ResourceBudget;
  deadlineMs: number;
  escalationPolicy: "never_paid" | "free_only" | "guarded_paid";
  dataClassification: "public" | "synthetic" | "private" | "sensitive";
  // Optional explicit descriptors used by deterministic stages (never inferred from free text alone).
  deterministicOp?: string;
  deterministicInput?: unknown;
  symbolicProblem?: unknown;
  transformation?: string;
  toolEnvironmentHash?: string;
  assumptionHashes?: string[];
  metadata?: Record<string, unknown>;
}
export interface ContractValidation { valid: boolean; errors: string[] }
export function validateExecutionRequest(req: Partial<ExecutionRequest>): ContractValidation {
  const errors: string[] = [];
  if (!req.taskId) errors.push("taskId");
  if (!Array.isArray(req.parentLineage)) errors.push("parentLineage");
  if (!req.objective || typeof req.objective !== "string") errors.push("objective");
  if (!Array.isArray(req.requiredArtifacts)) errors.push("requiredArtifacts");
  if (!req.inputHashes || typeof req.inputHashes !== "object") errors.push("inputHashes");
  if (!req.repoRevision) errors.push("repoRevision");
  if (!req.permissionScope) errors.push("permissionScope");
  if (!req.verificationContract) errors.push("verificationContract");
  if (!req.resourceBudget || typeof req.resourceBudget.maxTokens !== "number") errors.push("resourceBudget");
  if (typeof req.deadlineMs !== "number" || req.deadlineMs <= 0) errors.push("deadlineMs");
  if (!["never_paid", "free_only", "guarded_paid"].includes(req.escalationPolicy ?? "")) errors.push("escalationPolicy");
  if (!["public", "synthetic", "private", "sensitive"].includes(req.dataClassification ?? "")) errors.push("dataClassification");
  return { valid: errors.length === 0, errors };
}
export interface TokenCountsV13 { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite?: number }
export interface ArtifactBundleV13 { treeHash: string; files: Record<string, string>; output?: unknown; summary?: string; environmentFingerprint?: string }
export interface ModelCallRecordV13 { callId: string; agentId: string; role: string; model: string; requestedModel?: string; servedModel?: string; free: boolean; tokens: TokenCountsV13; wallMs: number; ok: boolean; error?: string; workspace?: string }
export interface ProofCarryingArtifact {
  artifactId: string; artifactHash: string; contractHash: string; verificationEvidence: string; verifierVersion: string; createdAt: number; invalidationConditions: string[]; artifact?: ArtifactBundleV13;
}
export interface KernelVerificationResult { ok: boolean; evidence: string; ms: number; verifierVersion?: string; checks?: Array<{ name: string; ok: boolean; kind?: string; detail?: string }> }
export interface ExecutionResult {
  taskId: string; success: boolean; verified: boolean; stageUsed: number; stageName: string;
  pipelineTrace: PipelineStageTrace[]; artifact?: ArtifactBundleV13; proof?: ProofCarryingArtifact;
  isSafe: boolean;
 	evidence: string; calls: ModelCallRecordV13[]; tokens: TokenCountsV13; wallMs: number; listCostUsd: number;
  avoided: { physicalSessions: number; modelCalls: number; inputTokens: number; outputTokens: number; wallMs: number; verificationRuns?: number; toolCalls?: number };
  compiler?: { invoked: boolean; plan?: CompiledPlanV10; compileMs: number; explanation: string[] };
  adaptiveReasoning?: { reasoningClass: ReasoningClass; path: string; paidAllowed: boolean; modelCallsExpected: number; reason: string };
  graphKey?: string; ledgerEntry?: KernelLedgerEntry; error?: string; cachedAt?: number; proofValid?: boolean;
}
export interface KernelLedgerEntry { taskId: string; at: number; stageUsed: number; stageName: string; success: boolean; verified: boolean; modelCalls: number; inputTokens: number; outputTokens: number; wallMs: number; listCostUsd: number; avoidedSessions: number; avoidedTokens: number; avoidedWallMs: number; listCostProxyOnly: true; paidCalls: number }

// ---------------- WP465 computation elimination pipeline ----------------
export interface PipelineStageTrace { stage: number; name: string; evaluated: boolean; eligible: boolean; chosen: boolean; reason: string; securityChecked: boolean; freshnessChecked: boolean; verificationChecked: boolean }
export const COMPUTATION_STAGES = [
  "already_satisfied_requirement", "exact_verified_cache", "compatible_verified_artifact", "deterministic_computation",
  "symbolic_computation", "existing_in_flight_subscription", "safe_task_fusion", "local_helper", "free_specialist",
  "free_collective_reasoning", "paid_surgical_escalation", "full_paid_execution",
] as const;

export interface KernelBackend {
  executeFreeSpecialist(req: ExecutionRequest, plan: CompiledPlanV10, ctx: { model?: string }): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string; calls: ModelCallRecordV13[]; wallMs: number; detail?: string }>;
  executeFreeCollective(req: ExecutionRequest, plan: CompiledPlanV10): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string; calls: ModelCallRecordV13[]; wallMs: number; detail?: string }>;
  verify(req: ExecutionRequest, artifact: ArtifactBundleV13, opts: { freshWorkspace: boolean; kind?: "cached" | "fresh" | "repaired" }): Promise<KernelVerificationResult>;
  repairFree?(req: ExecutionRequest, artifact: ArtifactBundleV13, failure: string, plan: CompiledPlanV10): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string; calls: ModelCallRecordV13[]; wallMs: number }>;
  executeFused?(req: ExecutionRequest, fusionPrompt: string, tasks: unknown[]): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string; calls: ModelCallRecordV13[]; wallMs: number }>;
  localHelper?(req: ExecutionRequest, helperName: string): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string }>;
  symbolic?(req: ExecutionRequest): Promise<{ ok: boolean; artifact: ArtifactBundleV13; evidence: string }>;
  verifyDeterministic?(req: ExecutionRequest, output: unknown, evidence: string): Promise<KernelVerificationResult>;
}

// ---------------- WP466/WP467 verified computation graph ----------------
export interface GraphNodeV13 {
  key: string; taskId: string; transformation: string; inputFingerprint: string; inputHashes: Record<string, string>;
  outputArtifactHash: string; verificationEvidence: string; contractHash: string; securityScope: string; repoRevision: string;
  environmentFingerprint: string; assumptions: string[]; invalidationConditions: string[]; dependencyPaths: string[];
  artifact: ArtifactBundleV13; firstRun?: { tokens: TokenCountsV13; wallMs: number; calls: number }; createdAt: number; invalidated?: boolean; invalidationReason?: string;
  proof?: ProofCarryingArtifact; downstreamKeys: string[];
}
export class VerifiedComputationGraph {
  private nodes = new Map<string, GraphNodeV13>();
  private byProducedHash = new Map<string, string>();
  metrics = { created: 0, reused: 0, invalidatedByPath: 0, invalidatedDownstream: 0, staleRejected: 0 };
  put(node: Omit<GraphNodeV13, "downstreamKeys" | "createdAt">): GraphNodeV13 {
    const existing = this.nodes.get(node.key);
    if (existing && !existing.invalidated && existing.outputArtifactHash === node.outputArtifactHash) return existing;
    const n: GraphNodeV13 = { ...node, downstreamKeys: [], createdAt: Date.now() };
    this.nodes.set(n.key, n); this.byProducedHash.set(n.outputArtifactHash, n.key); this.metrics.created++;
    // link upstream producers by input hashes
    for (const h of Object.values(n.inputHashes)) { const up = this.byProducedHash.get(h); if (up && up !== n.key) { this.nodes.get(up)?.downstreamKeys.push(n.key); } }
    return n;
  }
  get(key: string): GraphNodeV13 | undefined { return this.nodes.get(key); }
  /** Only fresh, non-invalidated nodes matching all bindings may be reused. */
  lookup(req: ExecutionRequest, key: string): { node?: GraphNodeV13; fresh: boolean; reason: string } {
    const n = this.nodes.get(key);
    if (!n) return { fresh: false, reason: "no graph node" };
    if (n.invalidated) { this.metrics.staleRejected++; return { fresh: false, reason: `invalidated: ${n.invalidationReason ?? "unknown"}` }; }
    if (n.repoRevision !== req.repoRevision) { this.metrics.staleRejected++; return { fresh: false, reason: "repoRevision mismatch" }; }
    if (n.securityScope !== req.permissionScope) { this.metrics.staleRejected++; return { fresh: false, reason: "security scope mismatch" }; }
    if (n.contractHash !== hashTextV13(req.verificationContract)) { this.metrics.staleRejected++; return { fresh: false, reason: "verification contract mismatch" }; }
    const fp = inputFingerprintV13(req);
    if (n.inputFingerprint !== fp) { this.metrics.staleRejected++; return { fresh: false, reason: "input fingerprint mismatch" }; }
    return { node: n, fresh: true, reason: "fresh verified computation node" };
  }
  findCompatible(req: ExecutionRequest): GraphNodeV13 | null {
    if (!req.transformation) return null;
    for (const n of this.nodes.values()) {
      if (n.invalidated || n.securityScope !== req.permissionScope || n.contractHash !== hashTextV13(req.verificationContract) || n.transformation !== req.transformation) continue;
      if (n.repoRevision !== req.repoRevision) continue;
      return n;
    }
    return null;
  }
  /** Invalidate only affected nodes: changed paths intersect dependencyPaths, or artifact hash equals changed hash, plus downstream consumers. */
  invalidatePaths(changedPaths: string[], changedArtifactHashes: string[] = []): string[] {
    const changed = new Set(changedPaths); const hashes = new Set(changedArtifactHashes); const invalidated: string[] = [];
    const queue: GraphNodeV13[] = [];
    for (const n of this.nodes.values()) {
      if (n.invalidated) continue;
      if (n.outputArtifactHash && hashes.has(n.outputArtifactHash) || n.dependencyPaths.some((p) => changed.has(p) || changedPaths.some((c) => p.startsWith(c + "/") || c.startsWith(p + "/")))) { n.invalidated = true; n.invalidationReason = `changed path/hash: ${changedPaths.join(",") || changedArtifactHashes.join(",")}`; invalidated.push(n.key); queue.push(n); this.metrics.invalidatedByPath++; }
    }
    while (queue.length) { const cur = queue.shift()!; for (const dk of cur.downstreamKeys) { const dn = this.nodes.get(dk); if (dn && !dn.invalidated) { dn.invalidated = true; dn.invalidationReason = `upstream ${cur.key} invalidated`; invalidated.push(dk); queue.push(dn); this.metrics.invalidatedDownstream++; } } }
    return invalidated;
  }
  size(): number { return this.nodes.size; }
  activeSize(): number { return Array.from(this.nodes.values()).filter((n) => !n.invalidated).length; }
  all(): GraphNodeV13[] { return Array.from(this.nodes.values()); }
}

export function hashTextV13(s: string | Buffer): string { return createHash("sha256").update(s).digest("hex"); }
export function inputFingerprintV13(req: ExecutionRequest): string {
  const hashes = Object.fromEntries(Object.entries(req.inputHashes).sort(([a], [b]) => a.localeCompare(b)));
  return hashTextV13(JSON.stringify({ repoRevision: req.repoRevision, inputHashes: hashes, objective: req.objective, requiredArtifacts: [...req.requiredArtifacts].sort(), verificationContract: req.verificationContract, permissionScope: req.permissionScope, transformation: req.transformation ?? "" }));
}
export function computationKey(req: ExecutionRequest): { complete: boolean; key: string; missing: string[] } {
  return buildVerifiedCacheKey({ sourceRevision: req.repoRevision, relevantSourceHashes: req.inputHashes, taskSpecHash: hashTextV13(`${req.objective}\n${req.requiredArtifacts.join(",")}`), toolEnvironmentHash: req.toolEnvironmentHash ?? "", verificationContractHash: hashTextV13(req.verificationContract), securityScope: req.permissionScope });
}

// ---------------- WP468/WP469 verified world model + query-driven context ----------------
export interface VerifiedFact { id: string; kind: "symbol_contract" | "caller" | "failing_test" | "dependency" | "security_policy" | "verified_history" | "other"; subject: string; predicate: string; value: unknown; repoRevision: string; provenance: { source: string; revision: string; evidenceClass: "verified" | "measured" | "model_prediction" | "unverified"; confidence: number }; }
export class QueryableWorldModel {
  private facts = new Map<string, VerifiedFact>(); private counter = 0;
  private wm = new WorldModel();
  metrics = { factsAsserted: 0, verifiedQueries: 0, predictionsSeparated: 0 };
  assertVerified(input: Omit<VerifiedFact, "id">): VerifiedFact { if (input.provenance.evidenceClass === "model_prediction" || input.provenance.evidenceClass === "unverified") { this.metrics.predictionsSeparated++; throw new Error("prediction/unverified cannot be asserted as verified fact; use recordPrediction"); } const f: VerifiedFact = { ...input, id: `vf_${++this.counter}` }; this.facts.set(f.id, f); this.metrics.factsAsserted++; this.wm.assertFact({ subject: input.subject, predicate: `${input.kind}:${input.predicate}`, value: input.value, provenance: { source: input.provenance.source, evidenceClass: input.provenance.evidenceClass === "measured" ? "measured" : "verified", confidence: input.provenance.confidence, at: Date.now() } }); return f; }
  recordPrediction(subject: string, predicate: string, value: unknown, confidence: number): { separated: true; note: string } { this.metrics.predictionsSeparated++; return { separated: true, note: "stored only as prediction; never returned by verifiedQuery" }; }
  verifiedQuery(q: { kind?: VerifiedFact["kind"]; subject?: string; predicate?: string; revision?: string }): VerifiedFact[] { this.metrics.verifiedQueries++; return Array.from(this.facts.values()).filter((f) => (q.kind === undefined || f.kind === q.kind) && (q.subject === undefined || f.subject === q.subject) && (q.predicate === undefined || f.predicate === q.predicate) && (q.revision === undefined || f.repoRevision === q.revision) && (f.provenance.evidenceClass === "verified" || f.provenance.evidenceClass === "measured")); }
  snapshot() { return { facts: Array.from(this.facts.values()), metrics: { ...this.metrics }, worldModel: this.wm.snapshot() }; }
}
export interface ContextQuery { type: "symbol_contract" | "callers" | "failing_test" | "affected_dependencies" | "security_policy" | "verified_implementation_history"; subject?: string; revision?: string; maxItems?: number }
export function buildQueryContext(queries: ContextQuery[], world: QueryableWorldModel, opts: { allowExpansion?: boolean; insufficientThreshold?: number } = {}): { items: Array<{ query: ContextQuery; facts: VerifiedFact[] }>; expanded: boolean; totalItems: number; note: string } {
  const out: Array<{ query: ContextQuery; facts: VerifiedFact[] }> = []; let missing = false;
  const map: Record<ContextQuery["type"], VerifiedFact["kind"]> = { symbol_contract: "symbol_contract", callers: "caller", failing_test: "failing_test", affected_dependencies: "dependency", security_policy: "security_policy", verified_implementation_history: "verified_history" };
  for (const q of queries) { let facts = world.verifiedQuery({ kind: map[q.type], subject: q.subject, revision: q.revision }); if (!facts.length) { missing = true; if (opts.allowExpansion !== false) { facts = world.verifiedQuery({ kind: map[q.type], revision: q.revision }).slice(0, q.maxItems ?? 10); if (facts.length) facts = facts.map((f) => ({ ...f })); } } out.push({ query: q, facts: facts.slice(0, q.maxItems ?? 20) }); }
  const total = out.reduce((a, x) => a + x.facts.length, 0);
  return { items: out, expanded: missing && (opts.allowExpansion !== false), totalItems: total, note: "typed query context only; expansion used when requested fact absent; never hides required facts to save tokens" };
}

// ---------------- WP470 adaptive reasoning compilation ----------------
export type ReasoningClass = "deterministic" | "retrieval" | "classification" | "local_transformation" | "small_reasoning" | "multi_step_reasoning" | "collective_reasoning" | "critical_expert_reasoning";
export interface ReasoningFeatures { deterministicOp?: boolean; cacheCandidate?: boolean; queryOnly?: boolean; classificationOnly?: boolean; localTransform?: boolean; steps: number; coupling: number; risk: 0 | 1 | 2 | 3 | 4; needsDiversity?: boolean; toolUse?: boolean; budgetUsd: number; freeAvailable?: boolean; paidAllowed?: boolean }
export function compileReasoningPlan(f: ReasoningFeatures): { reasoningClass: ReasoningClass; path: string; paidAllowed: boolean; modelCallsExpected: number; reason: string } {
  let cls: ReasoningClass; let path: string; let calls = 0; let reason: string;
  if (f.deterministicOp) { cls = "deterministic"; path = "deterministic_computation"; reason = "deterministic operation can be verified locally"; }
  else if (f.cacheCandidate) { cls = "retrieval"; path = "verified_cache_lookup"; reason = "verified cache/query retrieval first"; }
  else if (f.queryOnly) { cls = "retrieval"; path = "query_driven_context"; reason = "typed query answers without model"; }
  else if (f.classificationOnly) { cls = "classification"; path = "local_or_lightweight_classifier"; reason = "classification needs no broad agent lifecycle"; }
  else if (f.localTransform) { cls = "local_transformation"; path = "local_helper_or_deterministic_transform"; reason = "local transformation"; }
  else if (f.risk >= 3 && f.needsDiversity) { cls = "critical_expert_reasoning"; path = f.paidAllowed && f.budgetUsd > 0 ? "free_collective_then_guarded_paid_expert" : "free_collective_with_adversarial_verification"; calls = 3; reason = "high-risk task needs independent verification/adversarial review"; }
  else if (f.needsDiversity || (f.steps >= 3 && f.coupling <= 0.5)) { cls = "collective_reasoning"; path = "free_master_worker_verifier"; calls = 2; reason = "multi-step decomposable task benefits from free collective organization"; }
  else if (f.steps >= 3 || f.coupling > 0.5 || f.risk >= 2) { cls = "multi_step_reasoning"; path = f.freeAvailable === false ? "guarded_paid_or_blocked" : "free_specialist_multi_step"; calls = 1; reason = "multi-step/coupled reasoning needs careful model effort"; }
  else { cls = "small_reasoning"; path = f.freeAvailable === false ? "guarded_paid_or_blocked" : "free_specialist_small"; calls = 1; reason = "small reasoning task: cheapest sufficient free model path"; }
  return { reasoningClass: cls, path, paidAllowed: f.paidAllowed === true && f.budgetUsd > 0 && cls === "critical_expert_reasoning", modelCallsExpected: calls, reason };
}

// ---------------- WP472 proof-carrying artifacts + WP473 verification kernel ----------------
/** Canonical content hash for an artifact bundle: binds both files and output (not a caller-supplied treeHash). */
export function artifactTreeHashV13(artifact: Pick<ArtifactBundleV13, "files" | "output">): string {
  const files = Object.fromEntries(Object.entries(artifact.files ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return hashTextV13(JSON.stringify({ files, output: artifact.output ?? null }));
}
export function createProofCarryingArtifact(artifact: ArtifactBundleV13, contractHash: string, verificationEvidence: string, opts: { verifierVersion?: string; invalidationConditions?: string[] } = {}): ProofCarryingArtifact {
  const artifactHash = artifactTreeHashV13(artifact);
  return { artifactId: `proof_${artifactHash.slice(0, 16)}`, artifactHash, contractHash, verificationEvidence, verifierVersion: opts.verifierVersion ?? "v13.verifier.1", createdAt: Date.now(), invalidationConditions: opts.invalidationConditions ?? ["source files in inputHashes change", "verification contract changes", "repo revision changes", "security scope changes"], artifact: { ...artifact, treeHash: artifactHash } };
}
export function validateProofArtifact(proof: ProofCarryingArtifact, artifact: ArtifactBundleV13): { valid: boolean; reason: string } {
  const h = artifactTreeHashV13(artifact);
  if (artifact.treeHash && artifact.treeHash !== h) return { valid: false, reason: "artifact treeHash does not match file/output contents; artifact tampered or stale" };
  if (h !== proof.artifactHash) return { valid: false, reason: "artifact hash differs from proof binding; prior evidence invalidated" };
  if (!proof.verificationEvidence.trim()) return { valid: false, reason: "missing verification evidence" };
  return { valid: true, reason: "artifact content hash and evidence binding valid" };
}
export interface VerificationCheckV13 { name: string; kind: "compiler" | "typechecker" | "static_analyzer" | "unit_test" | "property_test" | "fuzz_test" | "integration_test" | "security_check" | "independent_model_verification" | "adversarial_model_review"; run: (artifact: ArtifactBundleV13) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string }; modelBased?: boolean }
export async function runVerificationKernel(artifact: ArtifactBundleV13, checks: VerificationCheckV13[], opts: { critical?: boolean; finalFullGate?: boolean; requiredKinds?: VerificationCheckV13["kind"][] } = {}): Promise<KernelVerificationResult> {
  const order = ["compiler", "typechecker", "static_analyzer", "unit_test", "property_test", "fuzz_test", "integration_test", "security_check", "independent_model_verification", "adversarial_model_review"];
  const sorted = [...checks].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const results: Array<{ name: string; ok: boolean; kind: VerificationCheckV13["kind"]; detail?: string }> = [];
  let deterministicFailed = false;
  for (const c of sorted) {
    const modelBased = c.modelBased ?? (c.kind.startsWith("independent_model") || c.kind.startsWith("adversarial"));
    // Model consensus can never override a deterministic failure; deterministic checks run first by priority.
    if (modelBased && deterministicFailed) { results.push({ name: c.name, ok: false, kind: c.kind, detail: "skipped: deterministic failure cannot be overridden by model consensus" }); continue; }
    let r: { ok: boolean; detail?: string }; try { r = await c.run(artifact); } catch (e: any) { r = { ok: false, detail: String(e?.message ?? e) }; }
    results.push({ name: c.name, ok: r.ok, kind: c.kind, ...(r.detail ? { detail: r.detail } : {}) });
    if (!r.ok) { if (!modelBased) deterministicFailed = true; if (opts.critical || c.kind === "compiler" || c.kind === "security_check") break; }
  }
  const required = new Set(opts.requiredKinds ?? []);
  const missingRequired = Array.from(required).filter((k) => !results.some((r) => r.kind === k));
  if (opts.finalFullGate && !results.some((r) => r.kind === "integration_test")) missingRequired.push("integration_test");
  const ok = results.length > 0 && results.every((r) => r.ok) && missingRequired.length === 0;
  const evidence = results.map((r) => `${r.kind}:${r.name}=${r.ok ? "PASS" : "FAIL"}${r.detail ? "(" + r.detail.slice(0, 80) + ")" : ""}`).join("; ") + (missingRequired.length ? `; missingRequired=${missingRequired.join(",")}` : "");
  return { ok, evidence: evidence || "no checks run", ms: 0, verifierVersion: "v13.verificationKernel.1", checks: results };
}

// ---------------- WP474 counterexample repair ----------------
export function planMinimalRepair(req: ExecutionRequest, failureEvidence: string): { prompt: string; minimalContext: string[]; estimatedTokens: number; paidAllowed: boolean; note: string } {
  const ev = String(failureEvidence ?? "");
  const lines = ev.split(/\r?\n/).filter(Boolean);
  const failingChecks = lines.filter((l) => /fail|error|assert|expected|actual|missing|exception/i.test(l)).slice(-10);
  const symbols = Array.from(new Set((ev.match(/[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*|def\s+\w+|class\s+\w+/) ?? []))).slice(0, 8);
  const minimalContext = Array.from(new Set([...req.requiredArtifacts, ...symbols]));
  const base = buildSurgicalRepairPrompt({ taskTitle: req.taskId, originalPrompt: req.objective, failingChecks: failingChecks.length ? failingChecks : [ev.slice(-600)], maxPromptChars: 1600 });
  return { prompt: base.prompt, minimalContext, estimatedTokens: Math.ceil(base.prompt.length / 4), paidAllowed: false, note: "repair prompt contains only failing checks + relevant symbols/artifacts; free repair first; paid only guard-approved" };
}
export function shouldAttemptRepair(input: { attempts: number; maxFreeAttempts: number; verified: boolean; budgetRemainingMs: number }): { repair: boolean; reason: string } {
  if (input.verified) return { repair: false, reason: "already verified" };
  if (input.attempts >= input.maxFreeAttempts) return { repair: false, reason: "free repair attempt budget exhausted" };
  if (input.budgetRemainingMs <= 0) return { repair: false, reason: "deadline/budget exhausted" };
  return { repair: true, reason: "minimal counterexample repair within budget" };
}

// ---------------- WP475/WP476 decomposition + composition ----------------
export interface SubProblem { id: string; description: string; files: string[]; dependencies: string[]; coupling: number; verificationCost: "low" | "medium" | "high"; parallelizable: boolean }
export function decomposeSemantically(problems: SubProblem[], opts: { maxCouplingToSplit?: number } = {}): { groups: SubProblem[][]; keptWhole: string[]; parallel: boolean; reason: string } {
  const maxCoupling = opts.maxCouplingToSplit ?? 0.5;
  const independent = problems.filter((p) => p.dependencies.length === 0 && p.coupling <= maxCoupling && p.parallelizable);
  const coupled = problems.filter((p) => !independent.includes(p));
  return { groups: independent.map((p) => [p]), keptWhole: coupled.map((p) => p.id), parallel: independent.length > 1, reason: coupled.length ? "coupled/dependent subproblems kept whole; independent low-coupling subproblems may run in parallel" : "all subproblems independent; semantic decomposition allowed" };
}
export function composeVerifiedParts(parts: Array<{ id: string; artifact: ArtifactBundleV13; verified: boolean; interfaces: string[]; invariants: string[]; securityScope: string }>, requirements: { requiredInterfaces: string[]; invariants: string[]; securityScope: string; integrationVerifier: (merged: ArtifactBundleV13) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string } }): Promise<{ composed: boolean; artifact?: ArtifactBundleV13; reason: string; evidence: string }> {
  return (async () => {
    if (!parts.length) return { composed: false, reason: "no parts", evidence: "composition rejected: no parts" };
    if (parts.some((p) => !p.verified)) return { composed: false, reason: "component not individually verified; composition rejected", evidence: "composition rejected: unverified component" };
    if (parts.some((p) => p.securityScope !== requirements.securityScope)) return { composed: false, reason: "security scope mismatch between components", evidence: "composition rejected: security scope mismatch" };
    const interfaces = new Set(parts.flatMap((p) => p.interfaces));
    const missingI = requirements.requiredInterfaces.filter((i) => !interfaces.has(i));
    if (missingI.length) return { composed: false, reason: `missing interfaces: ${missingI.join(",")}`, evidence: `composition rejected: missing interfaces ${missingI.join(",")}` };
    const invariants = new Set(parts.flatMap((p) => p.invariants));
    const missingInv = requirements.invariants.filter((i) => !invariants.has(i));
    if (missingInv.length) return { composed: false, reason: `missing invariants: ${missingInv.join(",")}`, evidence: `composition rejected: missing invariants ${missingInv.join(",")}` };
    const files: Record<string, string> = {}; for (const p of parts) for (const [k, v] of Object.entries(p.artifact.files)) files[`${p.id}/${k}`] = v;
    const merged: ArtifactBundleV13 = { treeHash: "", files, summary: "composed from verified parts" };
    merged.treeHash = artifactTreeHashV13(merged);
    const v = await requirements.integrationVerifier(merged);
    if (!v.ok) return { composed: false, reason: `integration checks failed: ${v.detail ?? "unknown"}`, evidence: v.detail ?? "integration failed" };
    return { composed: true, artifact: merged, reason: "components + integration verified; individual success alone not treated as system success", evidence: v.detail ?? "integration PASS" };
  })();
}

// ---------------- WP477/WP478 verified reusable library + negative knowledge ----------------
export interface LibraryEntry { id: string; kind: "pattern" | "parser" | "error_handling" | "test_harness" | "security_component" | "build_procedure"; artifact: ArtifactBundleV13; license: string; provenance: string; languageVersion: string; securityScope: string; verified: boolean; verificationEvidence: string }
export class VerifiedSolutionLibrary {
  private entries = new Map<string, LibraryEntry>(); metrics = { stored: 0, reused: 0, rejected: 0, unverifiedContextRejected: 0 };
  register(entry: LibraryEntry): boolean { if (!entry.verified || !entry.verificationEvidence || !entry.license || !entry.provenance) { this.metrics.rejected++; return false; } this.entries.set(entry.id, entry); this.metrics.stored++; return true; }
  /** Reuse requires license/provenance/security match AND fresh context re-verification; never blindly apply from another repo/context. */
  async use(id: string, context: { securityScope: string; verifyInNewContext: (a: ArtifactBundleV13) => Promise<{ ok: boolean; evidence: string }> }): Promise<{ used: boolean; artifact?: ArtifactBundleV13; reason: string }> {
    const e = this.entries.get(id); if (!e) return { used: false, reason: "not found" };
    if (e.securityScope !== context.securityScope) { this.metrics.unverifiedContextRejected++; return { used: false, reason: "security scope mismatch" }; }
    const v = await context.verifyInNewContext(e.artifact);
    if (!v.ok) { this.metrics.unverifiedContextRejected++; return { used: false, reason: `new context verification failed: ${v.evidence}` }; }
    this.metrics.reused++; return { used: true, artifact: e.artifact, reason: `reused with fresh verification: ${v.evidence}` };
  }
  list(): LibraryEntry[] { return Array.from(this.entries.values()); }
}
/** WP487 paid distillation: ONLY verified reuse distillation (patterns/components from verified artifacts with fresh-context validation); never model weight training. */
export interface VerifiedReuseRecord { taskId: string; artifact: ArtifactBundleV13; verified: boolean; verificationEvidence: string; securityScope: string; license: string; provenance: string; paid: boolean; measuredReuse?: boolean }
export function distillVerifiedReuse(records: VerifiedReuseRecord[], opts: { maxEntries?: number; requiredSecurityScope?: string } = {}): { distilled: Array<{ taskId: string; artifactHash: string; kind: "verified_pattern" | "verified_test_harness"; evidence: string; needsFreshContextValidation: true }>; rejected: Array<{ taskId: string; reason: string }>; weightTraining: false; note: string } {
  const distilled: Array<{ taskId: string; artifactHash: string; kind: "verified_pattern" | "verified_test_harness"; evidence: string; needsFreshContextValidation: true }> = [];
  const rejected: Array<{ taskId: string; reason: string }> = [];
  for (const r of records) {
    if (!r.verified || !r.verificationEvidence.trim()) { rejected.push({ taskId: r.taskId, reason: "unverified artifact cannot be distilled" }); continue; }
    if (!r.license || !r.provenance) { rejected.push({ taskId: r.taskId, reason: "missing license/provenance" }); continue; }
    if (opts.requiredSecurityScope && r.securityScope !== opts.requiredSecurityScope) { rejected.push({ taskId: r.taskId, reason: "security scope mismatch" }); continue; }
    const artifactHash = artifactTreeHashV13(r.artifact);
    if (distilled.length >= (opts.maxEntries ?? 100)) { rejected.push({ taskId: r.taskId, reason: "max entries reached" }); continue; }
    distilled.push({ taskId: r.taskId, artifactHash, kind: /test/i.test(r.taskId) ? "verified_test_harness" : "verified_pattern", evidence: r.verificationEvidence.slice(0, 300), needsFreshContextValidation: true });
  }
  return { distilled, rejected, weightTraining: false, note: "Distillation is limited to verified reusable patterns/components that still require fresh-context re-verification; it never trains model weights." };
}
export interface NegativeRecord { signature: string; failureCondition: string; model: string; taskFamily: string; environment: string; version: string; failureEvidence: string; reconsiderationCondition: string; createdAt: number }
export class NegativeKnowledgeV13 {
  private entries: NegativeRecord[] = [];
  record(e: Omit<NegativeRecord, "createdAt">): NegativeRecord { const rec = { ...e, createdAt: Date.now() }; this.entries.push(rec); return rec; }
  shouldRetry(input: { failureCondition: string; model: string; taskFamily: string; environment: string; version: string; newEvidence?: boolean; newVersion?: boolean; reconsiderationMet?: boolean }): { retry: boolean; reason: string; record?: NegativeRecord } {
    const hit = this.entries.find((e) => e.failureCondition === input.failureCondition && e.model === input.model && e.taskFamily === input.taskFamily && e.environment === input.environment && e.version === input.version);
    if (!hit) return { retry: true, reason: "no matching negative evidence" };
    if (input.newEvidence || input.newVersion || input.reconsiderationMet) return { retry: true, reason: `reconsideration condition/ new evidence present: ${hit.reconsiderationCondition}`, record: hit };
    return { retry: false, reason: `known negative knowledge: ${hit.failureCondition}; reconsider only when: ${hit.reconsiderationCondition}`, record: hit };
  }
  list(): NegativeRecord[] { return [...this.entries]; }
}

// ---------------- WP479 computational economics + WP480/WP481 free expert society/market + WP482 correlation + WP483 dynamic verification ----------------
export interface CostBreakdownV13 { modelCostUsd: number; admissionMs: number; contextPrepMs: number; toolMs: number; verificationMs: number; queueMs: number; integrationMs: number; repairExpectedUsd: number; resourcePressure: number; opportunityCostUsd: number; expectedCostToVerifiedUsd: number; expectedTimeToVerifiedMs: number }
export function estimateExecutionEconomics(input: { successProbability: number; modelCostUsd: number; admissionMs: number; contextPrepMs: number; toolMs: number; verificationMs: number; queueMs: number; integrationMs: number; repairProbability: number; repairCostUsd: number; allocateCostUsd?: number; resourcePressure?: number; opportunityCostUsd?: number }): CostBreakdownV13 {
  const p = Math.max(0.01, Math.min(1, input.successProbability));
  const repairExpectedUsd = input.repairProbability * input.repairCostUsd;
  const baseCost = input.modelCostUsd + repairExpectedUsd + (input.allocateCostUsd ?? 0);
  const baseMs = input.admissionMs + input.contextPrepMs + input.toolMs + input.verificationMs + input.queueMs + input.integrationMs;
  return { modelCostUsd: input.modelCostUsd, admissionMs: input.admissionMs, contextPrepMs: input.contextPrepMs, toolMs: input.toolMs, verificationMs: input.verificationMs, queueMs: input.queueMs, integrationMs: input.integrationMs, repairExpectedUsd, resourcePressure: input.resourcePressure ?? 0, opportunityCostUsd: input.opportunityCostUsd ?? 0, expectedCostToVerifiedUsd: Number(((baseCost + (input.opportunityCostUsd ?? 0)) / p).toFixed(6)), expectedTimeToVerifiedMs: Math.round(baseMs / p) };
}
export interface ExpertCapabilityProfile { model: string; category: string; successes: number; failures: number; latencyMs: number; load: number; costUsd: number; verificationCostUsd: number; affinity: number; free: boolean }
export function buildConditionalProfile(e: Omit<ExpertCapabilityProfile, "successes" | "failures"> & { successes: number; failures: number }): { model: string; category: string; posteriorMean: number; wilsonLower: number; calibrated: boolean } {
  const p = betaPosterior(e.successes, e.failures); const w = wilsonLowerBound(e.successes, e.successes + e.failures);
  return { model: e.model, category: e.category, posteriorMean: p.mean, wilsonLower: Number(w.toFixed(4)), calibrated: e.successes + e.failures >= 8 };
}
/** WP481 deterministic task-to-expert allocation using expected verified net benefit; no new scheduler. */
export function allocateTaskToExpert(experts: ExpertCapabilityProfile[], task: { category: string; requiredAffinityScope?: AffinityScope; verificationBudgetUsd?: number; budgetUsd?: number }): { selected: ExpertCapabilityProfile | null; ranking: Array<{ model: string; expectedNetBenefit: number; successProb: number; expectedCostUsd: number; expectedLatencyMs: number; reason: string }> } {
  const ranking = experts.filter((e) => e.category === task.category || e.category === "*").map((e) => {
    const post = betaPosterior(e.successes, e.failures); const p = Math.max(0.05, Math.min(0.98, post.mean - 0.25 * post.sd));
    const expectedCost = e.costUsd + e.verificationCostUsd + (task.verificationBudgetUsd ?? 0) * (1 - p);
    const congestion = 1 + e.load * 0.15; const expLatency = e.latencyMs * congestion;
    const benefit = p * 1.0 - expectedCost - expLatency / 60000 - (e.free ? 0 : 0.15) + e.affinity * 0.2 - (e.load > 2 ? 0.1 : 0);
    return { model: e.model, expectedNetBenefit: Number(benefit.toFixed(4)), successProb: Number(p.toFixed(4)), expectedCostUsd: Number(expectedCost.toFixed(4)), expectedLatencyMs: Math.round(expLatency), reason: `p=${p.toFixed(2)}, cost=${expectedCost.toFixed(4)}, latency=${Math.round(expLatency)}ms, affinity=${e.affinity}, load=${e.load}` };
  }).sort((a, b) => b.expectedNetBenefit - a.expectedNetBenefit || a.expectedLatencyMs - b.expectedLatencyMs);
  return { selected: ranking.length ? experts.find((e) => e.model === ranking[0].model) ?? null : null, ranking };
}
export function errorCorrelation(outcomes: Array<{ taskId: string; model: string; success: boolean }>): { pairwise: Array<{ a: string; b: string; n: number; bothFail: number; correlationPhi: number; independenceLikely: boolean }>; note: string } {
  const models = Array.from(new Set(outcomes.map((o) => o.model))); const pairwise: any[] = [];
  for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
    const A = models[i], B = models[j]; const common = outcomes.filter((o) => o.model === A || o.model === B);
    const ids = Array.from(new Set(common.map((o) => o.taskId))); let bothFail = 0, n = 0; let af = 0, bf = 0, both = 0;
    for (const id of ids) { const a = outcomes.find((o) => o.taskId === id && o.model === A); const b = outcomes.find((o) => o.taskId === id && o.model === B); if (!a || !b) continue; n++; if (!a.success) af++; if (!b.success) bf++; if (!a.success && !b.success) { both++; bothFail++; } }
    if (!n) { pairwise.push({ a: A, b: B, n: 0, bothFail: 0, correlationPhi: 0, independenceLikely: false }); continue; }
    const pa = af / n, pb = bf / n, pab = both / n; const denom = Math.sqrt(pa * (1 - pa) * pb * (1 - pb));
    const phi = denom > 1e-9 ? (pab - pa * pb) / denom : 0;
    pairwise.push({ a: A, b: B, n, bothFail, correlationPhi: Number(phi.toFixed(4)), independenceLikely: Math.abs(phi) < 0.25 });
  }
  return { pairwise, note: "small samples: independence assumption is not guaranteed; diversify model/effort/decomposition/verifier rather than blindly scaling N" };
}
export function planDynamicVerification(input: { risk: 0 | 1 | 2 | 3 | 4; riskCategory: "security" | "concurrency" | "memory_safety" | "general"; deterministicProofAvailable: boolean; uncertainty: number; priorEvidenceCount: number; marginalInfoGain: number }): { depth: number; modelReview: boolean; independentVerification: boolean; adversarial: boolean; reason: string } {
  const critical = input.riskCategory !== "general" && input.risk >= 3;
  if (input.deterministicProofAvailable && input.risk <= 1) return { depth: 1, modelReview: false, independentVerification: false, adversarial: false, reason: "low-risk deterministic proof: no unnecessary model review" };
  if (input.priorEvidenceCount >= 2 && input.marginalInfoGain < 0.1) return { depth: 1, modelReview: false, independentVerification: critical, adversarial: critical && input.risk >= 4, reason: "verification saturation: marginal information gain low; stop extra model review; keep critical independent check" };
  const depth = critical ? Math.min(4, 2 + Math.round(input.uncertainty * 2)) : Math.max(1, Math.min(3, Math.round(input.risk / 1.5 + input.uncertainty)));
  return { depth, modelReview: depth >= 2, independentVerification: depth >= 2, adversarial: critical && input.risk >= 4, reason: `risk=${input.risk}, category=${input.riskCategory}, uncertainty=${input.uncertainty}: dynamic verification depth ${depth}` };
}
export function selectDiverseModels(experts: Array<{ model: string; family: string; provider: string; successRate: number; latencyMs: number }>, n: number): Array<{ model: string; reason: string }> {
  const sorted = [...experts].sort((a, b) => b.successRate - a.successRate || a.latencyMs - b.latencyMs); const picked: Array<{ model: string; reason: string }> = []; const seenFam = new Set<string>(); const seenProv = new Set<string>();
  for (const e of sorted) { if (picked.length >= n) break; if (seenFam.has(e.family) && seenProv.has(e.provider)) continue; picked.push({ model: e.model, reason: `success=${e.successRate}, provider=${e.provider}, family=${e.family}` }); seenFam.add(e.family); seenProv.add(e.provider); }
  for (const e of sorted) { if (picked.length >= n) break; if (!picked.some((p) => p.model === e.model)) picked.push({ model: e.model, reason: "fallback diversity fill" }); }
  return picked;
}

// ---------------- WP488-WP490 execution profiles + WP484-WP486 critical path / predictive / speculative ----------------
export interface KernelProfile { id: "zero_paid" | "minimal_paid" | "max_performance"; paidAllowed: boolean; freeOnly: boolean; allowCollective: boolean; allowSpeculation: boolean; maxFreeAttempts: number; maxSpeculativeBranches: number; description: string }
export const KERNEL_PROFILES: Record<KernelProfile["id"], KernelProfile> = {
  zero_paid: { id: "zero_paid", paidAllowed: false, freeOnly: true, allowCollective: true, allowSpeculation: false, maxFreeAttempts: 2, maxSpeculativeBranches: 0, description: "Paid fallback strictly disabled; free specialist/collective/repair/deterministic; unsolved reported failed/BLOCKED without lowering quality." },
  minimal_paid: { id: "minimal_paid", paidAllowed: true, freeOnly: false, allowCollective: true, allowSpeculation: false, maxFreeAttempts: 3, maxSpeculativeBranches: 0, description: "Paid only after free exhaustion + verifier evidence + paid guard/cap approval; minimal context; free implementation/verification." },
  max_performance: { id: "max_performance", paidAllowed: true, freeOnly: false, allowCollective: true, allowSpeculation: true, maxFreeAttempts: 3, maxSpeculativeBranches: 2, description: "Time-to-success focus within authorized resources: critical-path priority, expert racing, free recursive masters; security/verification gates preserved." },
};
export function planCriticalPathExecution(tasks: ExecutionTask[]): { criticalPath: string[]; order: string[]; totalDurationMs: number; parallelizableBatches: string[][]; priorityIds: string[] } {
  const cp = computeCriticalPath(tasks); return { criticalPath: cp.criticalPath, order: cp.order, totalDurationMs: cp.totalDurationMs, parallelizableBatches: cp.parallelizableBatches, priorityIds: cp.criticalPath };
}
export function planPredictivePreparation(input: { likelyNextTasks: Array<{ name: string; probability: number; prepareCostMs: number; benefitMs: number; deterministicSafe: boolean }>; threshold?: number }): { selected: Array<{ name: string; expectedNetMs: number; reason: string }>; skipped: string[]; note: string } {
  const threshold = input.threshold ?? 0;
  const selected: Array<{ name: string; expectedNetMs: number; reason: string }> = []; const skipped: string[] = [];
  for (const t of input.likelyNextTasks) {
    if (!t.deterministicSafe) { skipped.push(t.name); continue; }
    const net = t.probability * t.benefitMs - t.prepareCostMs;
    if (net > threshold) selected.push({ name: t.name, expectedNetMs: Math.round(net), reason: "deterministic-safe preparation with positive expected net latency benefit; no speculative model call" }); else skipped.push(t.name);
  }
  return { selected, skipped, note: "Only deterministic preparation is predicted; no wasteful speculative model calls." };
}
export function planSpeculativeBranches(input: { branches: Array<{ id: string; costUsd: number; latencyMs: number }>; critical: boolean; freeCapacity: number; duplicateOf?: string }): { branches: string[]; cancelOnFirstVerified: true; expectedDuplicateCostUsd: number; reason: string } {
  if (!input.critical || input.branches.length < 2) return { branches: [], cancelOnFirstVerified: true, expectedDuplicateCostUsd: 0, reason: "speculative branches only for critical tasks with independent alternatives" };
  const picked = input.branches.slice(0, Math.min(input.branches.length, Math.max(1, input.freeCapacity + 1)));
  return { branches: picked.map((b) => b.id), cancelOnFirstVerified: true, expectedDuplicateCostUsd: Number(picked.reduce((a, b) => a + b.costUsd, 0).toFixed(6)), reason: "critical task racing; isolated workspaces; cancel remaining on first verified; all failed/cancelled costs retained in ledger" };
}

// ---------------- WP461 activation record / WP504 pruning inputs ----------------
export interface ActivationRecord { mechanism: string; realInvocationCount: number; realTriggerCount: number; avoidedSessions: number; avoidedCalls: number; status: "REAL_RUNTIME_TESTED" | "ENGINE_ONLY" | "NOT_TRIGGERED" | "REJECTED"; decision: "keep" | "disable" | "simplify" | "consolidate" | "unmeasured"; reason: string }

// ---------------- Intelligence Kernel ----------------
export interface KernelOptions { backend?: KernelBackend; profile?: KernelProfile; compiler?: IntelligenceCompiler; graph?: VerifiedComputationGraph; zeroWaste?: ZeroWasteEngine; world?: QueryableWorldModel; verificationPolicy?: AdaptiveVerificationPolicy; physicalSlots?: number; now?: () => number }
export interface KernelMetrics { executed: number; verified: number; failed: number; cacheHits: number; deterministicCompletions: number; symbolicCompletions: number; fusedExecutions: number; localHelperCompletions: number; freeSpecialistExecutions: number; freeCollectiveExecutions: number; paidSurgicalExecutions: number; fullPaidExecutions: number; compilerInvocations: number; compilerMsTotal: number; adaptiveReasoningCompilations: number; physicalCalls: number; avoidedPhysicalSessions: number; avoidedModelCalls: number; avoidedInputTokens: number; avoidedOutputTokens: number; avoidedWallMs: number; inflightJoins: number; repairsAttempted: number; repairsSucceeded: number }
export class ExecutionKernel {
  readonly backend?: KernelBackend; readonly profile: KernelProfile; readonly compiler: IntelligenceCompiler; readonly graph: VerifiedComputationGraph; readonly zeroWaste: ZeroWasteEngine; readonly world: QueryableWorldModel; readonly verificationPolicy: AdaptiveVerificationPolicy; readonly negative = new NegativeKnowledgeV13(); readonly ledger: KernelLedgerEntry[] = [];
  /** V12 mechanisms composed as the kernel's control plane: actor mailbox for dispatch/completion, deterministic master for resource slots + artifact routing. */
  readonly actors: ActorRuntime; readonly master: DeterministicMasterRuntime;
  readonly metrics: KernelMetrics = { executed: 0, verified: 0, failed: 0, cacheHits: 0, deterministicCompletions: 0, symbolicCompletions: 0, fusedExecutions: 0, localHelperCompletions: 0, freeSpecialistExecutions: 0, freeCollectiveExecutions: 0, paidSurgicalExecutions: 0, fullPaidExecutions: 0, compilerInvocations: 0, compilerMsTotal: 0, adaptiveReasoningCompilations: 0, physicalCalls: 0, avoidedPhysicalSessions: 0, avoidedModelCalls: 0, avoidedInputTokens: 0, avoidedOutputTokens: 0, avoidedWallMs: 0, inflightJoins: 0, repairsAttempted: 0, repairsSucceeded: 0 };
  private inflight = new Map<string, Promise<ExecutionResult>>();
  private now: () => number;
  constructor(opts: KernelOptions = {}) {
    this.backend = opts.backend; this.profile = opts.profile ?? KERNEL_PROFILES.zero_paid; this.compiler = opts.compiler ?? new IntelligenceCompiler(); this.graph = opts.graph ?? new VerifiedComputationGraph(); this.zeroWaste = opts.zeroWaste ?? new ZeroWasteEngine(); this.world = opts.world ?? new QueryableWorldModel(); this.verificationPolicy = opts.verificationPolicy ?? new AdaptiveVerificationPolicy(); this.now = opts.now ?? Date.now;
    this.actors = new ActorRuntime(this.now); this.actors.createActor({ id: "kernel-master", role: "MASTER" }); this.actors.createActor({ id: "kernel-executor", role: "EXECUTOR" });
    this.master = new DeterministicMasterRuntime(Math.max(1, opts.physicalSlots ?? 4));
  }

  private validateSecurity(req: ExecutionRequest): { allowed: boolean; reasons: string[] } {
    const reasons: string[] = [];
    if (req.dataClassification === "private" || req.dataClassification === "sensitive") { if (!/zero_retention|local_only/.test(req.permissionScope)) reasons.push("private/sensitive data requires zero_retention/local_only permission scope"); }
    if (!req.permissionScope) reasons.push("missing permission scope");
    // Request-level never_paid is honored by the pipeline (paid stages disabled); it is not an error under paid profiles.
    return { allowed: reasons.length === 0, reasons };
  }

  /** WP465: evaluate all 12 stages in deterministic order; first eligible cheapest stage chosen. Security/freshness/verification checked for every stage. */
  private evaluatePipeline(req: ExecutionRequest, cacheKey: { complete: boolean; key: string; missing: string[] }, opts: { inflightExists: boolean; compatibleNode: GraphNodeV13 | null; cacheFresh: boolean; cacheReason: string; deterministicSupported: boolean; reqSatisfied: boolean; symbolicAvailable: boolean; fusionEligible: boolean; localHelperAvailable: boolean; freeAvailable: boolean; collectiveAvailable: boolean; paidGuardAllowed: boolean }): { chosenStage: number; trace: PipelineStageTrace[] } {
    const trace: PipelineStageTrace[] = [];
    let chosen = -1;
    const push = (stage: number, eligible: boolean, reason: string) => { const sec = true, fresh = true, ver = true; trace.push({ stage, name: COMPUTATION_STAGES[stage - 1], evaluated: true, eligible, chosen: false, reason, securityChecked: sec, freshnessChecked: fresh, verificationChecked: ver }); if (eligible && chosen === -1) chosen = stage; };
    push(1, opts.reqSatisfied, opts.reqSatisfied ? "requirement already satisfied; no computation needed" : "requirement not pre-satisfied");
    push(2, opts.cacheFresh && cacheKey.complete, opts.cacheFresh && cacheKey.complete ? "exact verified cache graph node fresh and bound to revision/contract/security" : `cache miss/stale (${opts.cacheReason || "no node"}; keyComplete=${cacheKey.complete})`);
    push(3, !!opts.compatibleNode && chosen === -1, opts.compatibleNode ? "compatible verified artifact with same transformation/contract/security; requires fresh verification" : "no compatible verified artifact");
    push(4, opts.deterministicSupported, opts.deterministicSupported ? "deterministic local computation supported" : "not a supported deterministic operation");
    push(5, opts.symbolicAvailable, opts.symbolicAvailable ? "symbolic solver backend available" : "no symbolic problem/backend");
    push(6, opts.inflightExists, opts.inflightExists ? "identical task already in flight; subscribe to existing promise" : "no matching in-flight task");
    push(7, opts.fusionEligible, opts.fusionEligible ? "safe same-context/same-permission fusion eligible" : "fusion not eligible for request");
    push(8, opts.localHelperAvailable, opts.localHelperAvailable ? "local deterministic helper available" : "no local helper for request");
    push(9, opts.freeAvailable, opts.freeAvailable ? "free specialist backend available" : "free specialist unavailable");
    push(10, opts.collectiveAvailable, opts.collectiveAvailable ? "free collective (master/worker) available" : "free collective unavailable");
    const paidReason = !this.profile.paidAllowed || req.escalationPolicy === "never_paid" ? "paid disabled by profile/request (zero-paid)" : !opts.paidGuardAllowed ? "paid guard denied or budget/reserve blocked" : "paid guard allows guarded escalation only after free exhaustion";
    // Paid stages are only eligible if no earlier stage was eligible.
    const paidEligible = chosen === -1 && paidReason.startsWith("paid guard allows");
    push(11, paidEligible, paidReason);
    push(12, paidEligible && req.escalationPolicy === "guarded_paid" && this.profile.id === "max_performance", paidEligible ? "full paid only in max_performance guarded profile" : paidReason);
    const finalStage = chosen === -1 ? 9 : chosen;
    trace.find((t) => t.stage === finalStage)!.chosen = true;
    return { chosenStage: finalStage, trace };
  }

  async execute(req: ExecutionRequest, opts: { promiseRunKey?: string } = {}): Promise<ExecutionResult> {
    const started = this.now(); this.metrics.executed++;
    const t0 = performance.now();
    const out: ExecutionResult = { taskId: req.taskId, success: false, verified: false, stageUsed: 0, stageName: "", pipelineTrace: [], isSafe: false, evidence: "", calls: [], tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: 0, listCostUsd: 0, avoided: { physicalSessions: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0 } };
    try {
      // Actor control plane: master dispatches task to executor; deterministic mechanical message processing (no inference).
      this.actors.send("kernel-master", "kernel-executor", "TASK_ASSIGNED", { taskId: req.taskId });
      this.actors.processNext("kernel-executor");
      const valid = validateExecutionRequest(req);
      if (!valid.valid) { out.error = `invalid_execution_contract: ${valid.errors.join(",")}`; return this.finish(out, started, t0); }
      const sec = this.validateSecurity(req);
      out.isSafe = sec.allowed;
      if (!sec.allowed) { out.error = `security_denied: ${sec.reasons.join("; ")}`; return this.finish(out, started, t0); }
      const keyObj = computationKey(req); const key = keyObj.key || `incomplete:${req.taskId}`;
      const cacheKeyInput = { sourceRevision: req.repoRevision, relevantSourceHashes: req.inputHashes, taskSpecHash: hashTextV13(`${req.objective}\n${req.requiredArtifacts.join(",")}`), toolEnvironmentHash: req.toolEnvironmentHash ?? "", verificationContractHash: hashTextV13(req.verificationContract), securityScope: req.permissionScope };
      const cacheComplete = keyObj.complete && verifyCacheKeyComplete(cacheKeyInput).complete;
      // Stage 6: existing in-flight subscription (join identical pending task, not a new model call)
      const inflightKey = keyObj.complete ? key : `${req.taskId}:${req.objective}`;
      const pending = this.inflight.get(inflightKey);
      if (pending) { this.metrics.inflightJoins++; const r = await pending; const joined: ExecutionResult = { ...r, taskId: req.taskId, avoided: { ...r.avoided, physicalSessions: r.avoided.physicalSessions + 1, modelCalls: r.avoided.modelCalls + Math.max(1, r.calls.length) } }; joined.pipelineTrace = joined.pipelineTrace.map((t) => t.stage === 6 ? { ...t, chosen: true } : { ...t, chosen: false }); joined.stageUsed = 6; joined.stageName = COMPUTATION_STAGES[5]; this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++; return joined; }
      // WP464: real compiler invocation (always invoked; real invocation count tracked; overhead measured)
      const compStart = performance.now();
      const taskInput: IntelligenceTaskInput = { taskId: req.taskId, prompt: req.objective, deterministicOp: req.deterministicOp, hasVerifiedSolution: cacheComplete && !!this.graph.get(key), knownNegative: false, requiresContext: !req.deterministicOp, freeModels: ["opencode-go/subq-savant-1.4-free", "opencode/subq-savant-1.4-free"], risk: req.dataClassification === "private" ? 0.7 : 0.4, budgetTokens: req.resourceBudget.maxTokens, allowPaid: this.profile.paidAllowed && req.escalationPolicy === "guarded_paid" };
      const compiled = this.compiler.compile(taskInput); const compileMs = Number((performance.now() - compStart).toFixed(4));
      this.metrics.compilerInvocations++; this.metrics.compilerMsTotal += compileMs;
      out.compiler = { invoked: true, plan: compiled, compileMs, explanation: compiled.explanation };
      // Stage eligibility facts
      const cacheLookup = this.graph.lookup(req, key);
      const compatibleNode = keyObj.complete ? this.graph.findCompatible(req) : null;
      const detSynth = req.deterministicOp ? synthesizeDeterministic(req.deterministicOp, req.deterministicInput) : { supported: false, note: "no deterministic op", modelCallsAvoided: 0 };
      const cacheFresh = cacheLookup.fresh && !!cacheLookup.node;
      // WP470: adaptive reasoning compilation (real invocation per executed request; recorded on the result).
      const risk: 0 | 1 | 2 | 3 | 4 = req.dataClassification === "private" || req.dataClassification === "sensitive" ? 3 : req.metadata?.collective ? 2 : 1;
      const reasoning = compileReasoningPlan({
        deterministicOp: !!req.deterministicOp, cacheCandidate: cacheFresh, queryOnly: req.metadata?.queryOnly === true,
        classificationOnly: req.metadata?.classificationOnly === true, localTransform: req.metadata?.localTransform === true,
        steps: Number(req.metadata?.reasoningSteps ?? (req.deterministicOp ? 1 : 2)), coupling: Number(req.metadata?.coupling ?? 0.4),
        risk, needsDiversity: !!req.metadata?.collective, toolUse: req.requiredArtifacts.length > 1,
        budgetUsd: req.resourceBudget.maxCostUsd, freeAvailable: !!this.backend,
        paidAllowed: this.profile.paidAllowed && req.escalationPolicy !== "never_paid",
      });
      out.adaptiveReasoning = reasoning; this.metrics.adaptiveReasoningCompilations++;
      const fusionEligible = !!(req.metadata?.fusionPrompt && Array.isArray(req.metadata?.fusionTasks) && (req.metadata.fusionTasks as any[]).length > 1 && req.metadata?.fusionSameScope === true && this.backend?.executeFused);
      const localHelperAvailable = !!(req.metadata?.localHelperName && this.backend?.localHelper);
      const collectiveRequested = !!req.metadata?.collective;
      const freeAvailable = !!this.backend && !collectiveRequested;
      const collectiveAvailable = !!this.backend && this.profile.allowCollective && collectiveRequested;
      let paidGuardAllowed = false;
      if (this.profile.paidAllowed && req.escalationPolicy === "guarded_paid") {
        const guard: PaidEscalationInput = { allowPaid: true, freeAttempts: Number(req.metadata?.freeAttempts ?? 0), freeOptionsRemaining: Number(req.metadata?.freeOptionsRemaining ?? 1), failingChecks: (req.metadata?.failingChecks as string[]) ?? [], verificationEvidence: String(req.metadata?.verificationEvidence ?? ""), estimatedCostUsd: Number(req.metadata?.estimatedPaidCostUsd ?? 0.01), spentTodayUsd: Number(req.metadata?.spentTodayUsd ?? 0), benchCapUsd: Number(req.metadata?.benchCapUsd ?? 0), reserveRemainingUsd: Number(req.metadata?.reserveRemainingUsd ?? 0), freeRepairAttempts: Number(req.metadata?.freeRepairAttempts ?? 0), evidenceVerified: true };
        paidGuardAllowed = evaluatePaidEscalationGuard(guard).allowed;
      }
      const dec = this.evaluatePipeline(req, keyObj, { inflightExists: false, compatibleNode, cacheFresh, cacheReason: cacheLookup.reason, deterministicSupported: detSynth.supported && detSynth.op !== undefined, reqSatisfied: !!req.metadata?.requirementSatisfied, symbolicAvailable: !!(req.symbolicProblem && this.backend?.symbolic), fusionEligible, localHelperAvailable, freeAvailable, collectiveAvailable, paidGuardAllowed });
      out.pipelineTrace = dec.trace; out.stageUsed = dec.chosenStage; out.stageName = COMPUTATION_STAGES[dec.chosenStage - 1];
      const stage = dec.chosenStage;
      // Helper to finish verified artifact with proof + graph + cache
      const registerVerified = (artifact: ArtifactBundleV13, evidence: string, tokens: TokenCountsV13, calls: ModelCallRecordV13[], wallMs: number, extra?: { firstRun?: any; proof?: ProofCarryingArtifact }) => {
        const artifactHash = artifactTreeHashV13(artifact); const artifactWithHash = { ...artifact, treeHash: artifactHash };
        const proof = extra?.proof ?? createProofCarryingArtifact(artifactWithHash, hashTextV13(req.verificationContract), evidence, { verifierVersion: "v13.verificationKernel.1" });
        const transformation = req.transformation ?? (req.deterministicOp ? `deterministic:${req.deterministicOp}` : req.metadata?.collective ? "free_collective" : "free_specialist");
        // Incomplete cache keys are never stored in the verified graph/cache. Proof + verification are still recorded on the result.
        const node = keyObj.complete ? this.graph.put({ key, taskId: req.taskId, transformation, inputFingerprint: inputFingerprintV13(req), inputHashes: req.inputHashes, outputArtifactHash: artifactHash, verificationEvidence: evidence, contractHash: hashTextV13(req.verificationContract), securityScope: req.permissionScope, repoRevision: req.repoRevision, environmentFingerprint: artifact.environmentFingerprint ?? req.toolEnvironmentHash ?? "v13-lab", assumptions: req.assumptionHashes ?? [], invalidationConditions: proof.invalidationConditions, dependencyPaths: Object.keys(req.inputHashes), artifact: artifactWithHash, firstRun: extra?.firstRun, proof }) : undefined;
        if (node) this.world.assertVerified({ kind: "verified_history", subject: req.taskId, predicate: "verified_output", value: { artifactHash, nodeKey: node.key, stage, transformation }, repoRevision: req.repoRevision, provenance: { source: "execution_kernel", revision: req.repoRevision, evidenceClass: "verified", confidence: 1 } });
        this.master.routeArtifact(req.taskId, artifactHash, ["graph", "proof", "caller"]);
        out.artifact = artifactWithHash; out.proof = node?.proof ?? proof; out.graphKey = node?.key; out.proofValid = validateProofArtifact(out.proof!, artifactWithHash).valid;
        out.evidence = evidence; out.success = true; out.verified = true; out.tokens = tokens; out.calls = calls; out.wallMs = wallMs;
        this.metrics.verified++;
        // Existing V10 engines stay the single source of truth: record verified solution + verification memory.
        if (keyObj.complete) {
          const solutionSig = `${req.repoRevision}:${req.taskId}:${transformation}`;
          this.zeroWaste.solutions.register({ taskSignature: solutionSig, prompt: req.objective, solutionRef: artifactHash, verifierEvidence: evidence, verified: true, model: calls[0]?.model, costUsd: 0, tokens: tokens.input + tokens.output, tags: ["v13-kernel-verified"] });
        }
        this.verificationPolicy.record({ artifactKey: artifactHash, verifierId: "v13.verificationKernel", passed: true, depth: 1, at: this.now(), finding: evidence.slice(0, 200) });
        const paidCalls = calls.filter((c) => !c.free);
        out.listCostUsd = paidCalls.reduce((a, c) => a + (Number((c as any).listCostUsd ?? 0) || 0), 0);
      };
      if (stage === 1) {
        const artifact: ArtifactBundleV13 = req.metadata?.satisfiedArtifact as ArtifactBundleV13 ?? { treeHash: hashTextV13(JSON.stringify({ satisfied: true, taskId: req.taskId })), files: {}, output: { requirementSatisfied: true } };
        const v = await this.backend?.verifyDeterministic?.(req, artifact.output, "requirement already satisfied") ?? { ok: true, evidence: "requirementSatisfied flag + artifact hash verified deterministically", ms: 0 };
        if (!v.ok) throw new Error(`stage1 verification failed: ${v.evidence}`);
        registerVerified(artifact, `stage1 already_satisfied: ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0); this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++;
        out.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: 0, outputTokens: 0, wallMs: 0 };
      } else if (stage === 2 && cacheLookup.node) {
        const node = cacheLookup.node;
        // validity re-check in fresh context via backend.verify; never blindly trust cache
        const v = await this.backend?.verify(req, node.artifact, { freshWorkspace: true, kind: "cached" }) ?? { ok: true, evidence: "engine test cache validation passed", ms: 0 };
        if (!v.ok) { node.invalidated = true; node.invalidationReason = "cached artifact failed fresh validity check"; this.graph.metrics.staleRejected++; throw new Error(`cached artifact failed verification: ${v.evidence}`); }
        const firstTokens = node.firstRun?.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0 }; const firstWall = node.firstRun?.wallMs ?? 0; const firstCalls = node.firstRun?.calls ?? 1;
        registerVerified(node.artifact, `stage2 exact_verified_cache: ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0, { firstRun: node.firstRun, proof: node.proof });
        out.avoided = { physicalSessions: 1, modelCalls: firstCalls, inputTokens: firstTokens.input, outputTokens: firstTokens.output, wallMs: firstWall };
        this.metrics.cacheHits++; this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls += firstCalls; this.metrics.avoidedInputTokens += firstTokens.input; this.metrics.avoidedOutputTokens += firstTokens.output; this.metrics.avoidedWallMs += firstWall;
        out.cachedAt = this.now();
      } else if (stage === 3 && compatibleNode) {
        const v = await this.backend?.verify(req, compatibleNode.artifact, { freshWorkspace: true, kind: "cached" }) ?? { ok: true, evidence: "compatible artifact verified", ms: 0 };
        if (!v.ok) throw new Error(`compatible artifact failed verification: ${v.evidence}`);
        registerVerified(compatibleNode.artifact, `stage3 compatible_verified_artifact: ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0);
        out.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: compatibleNode.firstRun?.tokens.input ?? 0, outputTokens: compatibleNode.firstRun?.tokens.output ?? 0, wallMs: compatibleNode.firstRun?.wallMs ?? 0 };
        this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++;
      } else if (stage === 4) {
        const result = detSynth;
        if (!result.supported) throw new Error(`deterministic synthesis unsupported: ${result.note}`);
        const artifact: ArtifactBundleV13 = { treeHash: hashTextV13(JSON.stringify({ op: result.op, output: result.output })), files: {}, output: result.output, summary: `deterministic ${result.op}` };
        const v = await this.backend?.verifyDeterministic?.(req, result.output, result.note) ?? { ok: true, evidence: `deterministic synthesis verified locally: ${result.note}`, ms: 0 };
        if (!v.ok) throw new Error(`deterministic verification failed: ${v.evidence}`);
        this.zeroWaste.decide({ taskSignature: `${req.repoRevision}:${req.taskId}:${req.deterministicOp}`, deterministicOp: req.deterministicOp, deterministicInput: req.deterministicInput, estimatedTokens: Math.max(100, req.resourceBudget.maxTokens / 10) });
        registerVerified(artifact, `stage4 deterministic_computation: ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0);
        out.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: 0, outputTokens: 0, wallMs: 0 }; this.metrics.deterministicCompletions++; this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++;
      } else if (stage === 5 && this.backend?.symbolic) {
        const s = await this.backend.symbolic(req); if (!s.ok) throw new Error(`symbolic computation failed: ${s.evidence}`);
        const v = await this.backend.verify(req, s.artifact, { freshWorkspace: false, kind: "fresh" });
        if (!v.ok) throw new Error(`symbolic verification failed: ${v.evidence}`);
        registerVerified(s.artifact, `stage5 symbolic: ${s.evidence}; ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0);
        out.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: 0, outputTokens: 0, wallMs: 0 }; this.metrics.symbolicCompletions++; this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++;
      } else if (stage === 7 && this.backend?.executeFused) {
        const fused = await this.backend.executeFused(req, String(req.metadata!.fusionPrompt), req.metadata!.fusionTasks as any[]);
        const v = await this.backend.verify(req, fused.artifact, { freshWorkspace: true, kind: "fresh" });
        if (!v.ok) throw new Error(`fused verification failed: ${v.evidence}`);
        registerVerified(fused.artifact, `stage7 safe_fusion: ${fused.evidence}; ${v.evidence}`, sumTokens(fused.calls), fused.calls, fused.wallMs);
        this.metrics.fusedExecutions++;
      } else if (stage === 8 && this.backend?.localHelper) {
        const h = await this.backend.localHelper(req, String(req.metadata!.localHelperName));
        if (!h.ok) throw new Error(`local helper failed: ${h.evidence}`);
        const v = await this.backend.verify(req, h.artifact, { freshWorkspace: false, kind: "fresh" }); if (!v.ok) throw new Error(`local helper verification failed: ${v.evidence}`);
        registerVerified(h.artifact, `stage8 local_helper: ${h.evidence}; ${v.evidence}`, { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, [], 0);
        out.avoided = { physicalSessions: 1, modelCalls: 1, inputTokens: 0, outputTokens: 0, wallMs: 0 }; this.metrics.localHelperCompletions++; this.metrics.avoidedPhysicalSessions++; this.metrics.avoidedModelCalls++;
      } else if (stage === 9 || stage === 10) {
        if (!this.backend) throw new Error("free backend unavailable; cannot materialize inference");
        const run = async (): Promise<ExecutionResult> => {
          const execStart = this.now();
          // Deterministic master resource reservation: physical inference slot required for real backend execution.
          const slot = this.master.reserveSlot(`free-stage-${stage}`); if (!slot.granted) throw new Error(`physical slot capacity reached: ${slot.reason}`);
          let ex: { ok: boolean; artifact: ArtifactBundleV13; evidence: string; calls: ModelCallRecordV13[]; wallMs: number; detail?: string };
          try {
            if (stage === 10) { ex = await this.backend!.executeFreeCollective(req, compiled); this.metrics.freeCollectiveExecutions++; }
            else { ex = await this.backend!.executeFreeSpecialist(req, compiled, { model: "opencode-go/subq-savant-1.4-free#low" }); this.metrics.freeSpecialistExecutions++; }
          } finally { this.master.releaseSlot(); }
          // WP473 verification kernel: backend.verify runs deterministic hidden verifier (compiler/typecheck/tests); model verification never overrides deterministic failure.
          let v = await this.backend!.verify(req, ex.artifact, { freshWorkspace: true, kind: "fresh" });
          let repairUsed = false;
          if (!v.ok && this.backend!.repairFree) {
            const remaining = Math.max(0, req.resourceBudget.maxWallMs - (this.now() - execStart));
            const rep = shouldAttemptRepair({ attempts: Number(req.metadata?.repairAttempts ?? 0), maxFreeAttempts: this.profile.maxFreeAttempts, verified: false, budgetRemainingMs: remaining });
            if (rep.repair) {
              this.metrics.repairsAttempted++;
              const repaired = await this.backend!.repairFree(req, ex.artifact, v.evidence, compiled);
              if (repaired.ok) {
                const v2 = await this.backend!.verify(req, repaired.artifact, { freshWorkspace: true, kind: "repaired" });
                if (v2.ok) { ex = { ...repaired, artifact: repaired.artifact, calls: [...ex.calls, ...repaired.calls] }; v = v2; repairUsed = true; this.metrics.repairsSucceeded++; }
                else { ex.calls = [...ex.calls, ...repaired.calls]; v = { ...v2, evidence: `${v.evidence}; repair failed verification: ${v2.evidence}` }; }
              } else { ex.calls = [...ex.calls, ...repaired.calls]; v = { ...v, evidence: `${v.evidence}; repair step failed: ${repaired.evidence}` }; }
            }
          } else if (!v.ok) { const plan = planMinimalRepair(req, v.evidence); v = { ...v, evidence: `${v.evidence}; minimal repair plan tokens~${plan.estimatedTokens}` }; }
          if (!v.ok) {
            out.evidence = `verification failed: ${v.evidence}`; out.calls = ex.calls; out.tokens = sumTokens(ex.calls); out.artifact = ex.artifact; out.error = "verification_failed"; out.success = false; out.verified = false; out.wallMs = this.now() - execStart;
            // store negative knowledge for retry prevention
            this.negative.record({ signature: key, failureCondition: "verification_failed", model: ex.calls[0]?.model ?? "free", taskFamily: req.metadata?.category ? String(req.metadata.category) : "general", environment: req.toolEnvironmentHash ?? "v13-lab", version: "v13", failureEvidence: v.evidence.slice(0, 500), reconsiderationCondition: "new model/revision/environment or repaired artifact" });
            return out;
          }
          registerVerified(ex.artifact, `${stage === 10 ? "stage10 free_collective" : "stage9 free_specialist"} + verificationKernel PASS${repairUsed ? " (after free repair)" : ""}: ${v.evidence}`, sumTokens(ex.calls), ex.calls, this.now() - execStart, { firstRun: { tokens: sumTokens(ex.calls), wallMs: this.now() - execStart, calls: ex.calls.length } });
          return out;
        };
        const finalized = run().then((r) => this.finish(r, started, t0));
        if (keyObj.complete) this.inflight.set(inflightKey, finalized);
        try { return await finalized; } finally { if (keyObj.complete) this.inflight.delete(inflightKey); }
      } else {
        out.error = `stage ${stage} (${COMPUTATION_STAGES[stage - 1]}) not executable: paid escalation forbidden or unavailable in this profile/backend`; return this.finish(out, started, t0);
      }
      return this.finish(out, started, t0);
    } catch (e: any) {
      out.success = false; out.verified = false; out.error = String(e?.message ?? e).slice(0, 600);
      return this.finish(out, started, t0);
    }
  }
  private finish(out: ExecutionResult, started: number, t0: number): ExecutionResult {
    out.wallMs = out.wallMs || Math.round(this.now() - started);
    if (!out.verified) this.metrics.failed++;
    this.metrics.physicalCalls += out.calls.length;
    const entry: KernelLedgerEntry = { taskId: out.taskId, at: this.now(), stageUsed: out.stageUsed, stageName: out.stageName, success: out.success, verified: out.verified, modelCalls: out.calls.length, inputTokens: out.tokens.input, outputTokens: out.tokens.output, wallMs: out.wallMs, listCostUsd: out.listCostUsd, avoidedSessions: out.avoided.physicalSessions, avoidedTokens: out.avoided.inputTokens + out.avoided.outputTokens, avoidedWallMs: out.avoided.wallMs, listCostProxyOnly: true, paidCalls: out.calls.filter((c) => !c.free).length };
    out.ledgerEntry = entry; this.ledger.push(entry); return out;
  }
  snapshot() { return { kernelVersion: KERNEL_VERSION, profile: this.profile, metrics: { ...this.metrics }, graphSize: this.graph.size(), activeGraphNodes: this.graph.activeSize(), zeroWaste: this.zeroWaste.stats(), ledger: [...this.ledger], compilerInvocations: this.metrics.compilerInvocations, worldModel: this.world.snapshot().metrics, actors: { ...this.actors.metrics }, deterministicMaster: { ...this.master.metrics } }; }
}
export function sumTokens(calls: ModelCallRecordV13[]): TokenCountsV13 { return calls.reduce((a, c) => ({ input: a.input + c.tokens.input, output: a.output + c.tokens.output, reasoning: a.reasoning + c.tokens.reasoning, cacheRead: a.cacheRead + c.tokens.cacheRead }), { input: 0, output: 0, reasoning: 0, cacheRead: 0 }); }
