/**
 * V15 WP546-WP549, WP557-WP562, WP569: strategy memory, strategy selection, representation
 * compiler, analogical reasoning, failure classification, uncertainty calibration, active
 * learning, curriculum, strategy distillation, meta-strategy optimization.
 * Composes V14 experience/procedure concepts; no model weight training claims.
 */
import { createHash } from "node:crypto";
import { hashTextV13 } from "../v13/kernel.ts";

// ---------------- WP546 Strategy memory ----------------
export interface StrategyRecordV15 {
  id: string; version: string; status: "candidate" | "verified" | "deprecated";
  applicableProblemStructure: string; preconditions: string[]; requiredKnowledge: string[];
  decompositionMethod: string; reasoningMethod: string; toolRequirements: string[];
  verificationMethod: string; expectedCostUsd: number; expectedLatencyMs: number; failureProbability: number;
  knownCounterexamples: string[]; securityScope: string;
  provenance: { source: string; evidenceIds: string[]; license: string; createdAt: number; verifiedAt?: number; verificationEvidence?: string };
  applicability?: { requiresProcedure?: boolean; requiresSolver?: boolean; problemFamilies?: string[] };
  generalization?: { independentSuccesses: number; falseApplicability: number; note: string };
  reuseCount?: number; failureCount?: number;
}
export function validateStrategySchema(s: Partial<StrategyRecordV15>): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const k of ["id", "version", "applicableProblemStructure", "decompositionMethod", "reasoningMethod", "verificationMethod", "securityScope"] as const) if (typeof s[k] !== "string" || !String(s[k]).trim()) errors.push(k);
  for (const k of ["preconditions", "requiredKnowledge", "toolRequirements", "knownCounterexamples"] as const) if (!Array.isArray(s[k])) errors.push(k);
  if (typeof s.expectedCostUsd !== "number" || s.expectedCostUsd < 0) errors.push("expectedCostUsd");
  if (typeof s.expectedLatencyMs !== "number" || s.expectedLatencyMs < 0) errors.push("expectedLatencyMs");
  if (typeof s.failureProbability !== "number" || s.failureProbability < 0 || s.failureProbability > 1) errors.push("failureProbability");
  if (!s.provenance || !s.provenance.source || !s.provenance.license || !Array.isArray(s.provenance.evidenceIds) || !s.provenance.evidenceIds.length) errors.push("provenance");
  return { valid: errors.length === 0, errors };
}
export class StrategyRegistry {
  private strategies = new Map<string, StrategyRecordV15>();
  private history: Array<{ at: number; id: string; action: string; detail: string }> = [];
  readonly stats = { registered: 0, rejected: 0, promoted: 0, uses: 0, verifiedOutcomes: 0, failedOutcomes: 0 };
  register(s: StrategyRecordV15): { ok: boolean; reason: string } {
    const v = validateStrategySchema(s); if (!v.valid) { this.stats.rejected++; return { ok: false, reason: `invalid strategy schema: ${v.errors.join(",")}` }; }
    if (s.status !== "verified") { this.stats.rejected++; return { ok: false, reason: "only verified strategies may enter the strategy registry" }; }
    if (!s.provenance.verificationEvidence?.trim()) { this.stats.rejected++; return { ok: false, reason: "missing verification evidence" }; }
    if (new Set(s.provenance.evidenceIds).size < 2) { this.stats.rejected++; return { ok: false, reason: "broad strategy requires at least 2 independent evidence IDs (single success is not enough)" }; }
    if (this.strategies.has(s.id)) { this.stats.rejected++; return { ok: false, reason: `strategy exists: ${s.id}` }; }
    this.strategies.set(s.id, { ...s, reuseCount: 0, failureCount: 0 }); this.stats.registered++;
    this.history.push({ at: Date.now(), id: s.id, action: "register", detail: `v${s.version} evidence=${s.provenance.evidenceIds.length}` });
    return { ok: true, reason: "verified strategy registered" };
  }
  promote(candidate: StrategyRecordV15, evidence: { ok: boolean; evidence: string }): { ok: boolean; strategy?: StrategyRecordV15; reason: string } {
    if (!evidence.ok || !evidence.evidence.trim()) { this.stats.rejected++; return { ok: false, reason: "verification evidence missing/failed" }; }
    if (new Set(candidate.provenance.evidenceIds).size < 2) { this.stats.rejected++; return { ok: false, reason: "cannot generalize strategy from a single success; need >=2 independent evidence IDs" }; }
    const s: StrategyRecordV15 = { ...candidate, status: "verified", provenance: { ...candidate.provenance, verifiedAt: Date.now(), verificationEvidence: evidence.evidence } };
    const r = this.register(s); if (r.ok) { this.stats.promoted++; return { ok: true, strategy: s, reason: r.reason }; }
    return { ok: false, reason: r.reason };
  }
  get(id: string): StrategyRecordV15 | undefined { return this.strategies.get(id); }
  list(): StrategyRecordV15[] { return Array.from(this.strategies.values()); }
  recordOutcome(id: string, verified: boolean): void { const s = this.strategies.get(id); if (!s) return; this.stats.uses++; if (verified) { this.stats.verifiedOutcomes++; s.reuseCount = (s.reuseCount ?? 0) + 1; } else { this.stats.failedOutcomes++; s.failureCount = (s.failureCount ?? 0) + 1; } }
  deprecate(id: string, reason: string): boolean { const s = this.strategies.get(id); if (!s) return false; s.status = "deprecated"; this.history.push({ at: Date.now(), id, action: "deprecate", detail: reason }); return true; }
  auditLog() { return [...this.history]; }
}

// ---------------- WP547 Strategy selection ----------------
export interface StrategySelectionContext {
  availableKnowledge: string[]; contextCoverage: number; verificationDifficulty: number; securityRisk: number;
  modelCapability: number; solverAvailable: boolean; procedureApplicable: boolean; problemFamily?: string;
}
export interface StrategyScore { strategyId: string; expectedVerifiedSuccess: number; expectedCostToVerifiedUsd: number; expectedTimeToVerifiedMs: number; generalization: number; score: number; eligible: boolean; reason: string }
export function selectStrategy(candidates: StrategyRecordV15[], ctx: StrategySelectionContext): { selected: StrategyRecordV15 | null; ranking: StrategyScore[]; deterministic: true; modelCallForSelection: false; reason: string } {
  const ranking: StrategyScore[] = candidates.filter((s) => s.status === "verified").map((s) => {
    let eligible = true; const why: string[] = [];
    if (s.securityScope !== "any" && !s.securityScope) eligible = false;
    if (s.applicability?.requiresSolver && !ctx.solverAvailable) { eligible = false; why.push("solver unavailable"); }
    if (s.applicability?.requiresProcedure && !ctx.procedureApplicable) { eligible = false; why.push("no applicable verified procedure"); }
    if (s.applicability?.problemFamilies && ctx.problemFamily && !s.applicability.problemFamilies.includes(ctx.problemFamily)) { eligible = false; why.push("problem family mismatch"); }
    const knowledgeCoverage = s.requiredKnowledge.length ? s.requiredKnowledge.filter((k) => ctx.availableKnowledge.includes(k)).length / s.requiredKnowledge.length : 1;
    const generalization = s.generalization ? Math.max(0, s.generalization.independentSuccesses / (s.generalization.independentSuccesses + s.generalization.falseApplicability + 1)) : 0.5;
    const contextFactor = Math.max(0.05, Math.min(1, ctx.contextCoverage)) * knowledgeCoverage;
    const riskPenalty = s.verificationMethod.toLowerCase().includes("fresh") ? 0 : ctx.securityRisk * 0.05;
    const p = Math.max(0.01, Math.min(0.99, (1 - s.failureProbability) * contextFactor * (0.6 + 0.4 * generalization) * (0.7 + 0.3 * Math.max(0, Math.min(1, ctx.modelCapability))) - riskPenalty));
    const expectedCostToVerifiedUsd = Number((s.expectedCostUsd / p).toFixed(6));
    const expectedTimeToVerifiedMs = Math.round(s.expectedLatencyMs / p);
    const verificationPenalty = ctx.verificationDifficulty * 0.03;
    const score = Number((p * 2 - expectedCostToVerifiedUsd * 10 - expectedTimeToVerifiedMs / 60000 - verificationPenalty).toFixed(4));
    return { strategyId: s.id, expectedVerifiedSuccess: Number(p.toFixed(4)), expectedCostToVerifiedUsd, expectedTimeToVerifiedMs, generalization: Number(generalization.toFixed(4)), score, eligible, reason: `p_verified=${p.toFixed(3)}, knowledgeCoverage=${knowledgeCoverage.toFixed(2)}, generalization=${generalization.toFixed(2)}, costToVerified=$${expectedCostToVerifiedUsd}, timeToVerified=${expectedTimeToVerifiedMs}ms${why.length ? "; ineligible: " + why.join(",") : ""}` };
  }).sort((a, b) => (Number(b.eligible) - Number(a.eligible)) || b.score - a.score);
  const top = ranking.find((r) => r.eligible) ?? null;
  return { selected: top ? candidates.find((s) => s.id === top.strategyId) ?? null : null, ranking, deterministic: true, modelCallForSelection: false, reason: top ? `deterministic selection: ${top.strategyId} (${top.reason})` : "no eligible verified strategy; fallback to cognitive fast path order without model call for selection" };
}

// ---------------- WP548 Problem representation compiler ----------------
export interface ProblemSpecV15 { problemId: string; objective: string; files?: Record<string, string>; constraints: string[]; invariants: string[]; tests: Array<{ input: string; expected: string }>; dependencies?: Array<{ from: string; to: string }>; symbols: string[]; counterexamples?: string[]; structuredHint?: unknown }
export type RepresentationKindV15 = "natural_language" | "dependency_graph" | "constraint_system" | "state_machine" | "data_flow_graph" | "ast_transformation" | "symbolic_expression" | "test_contract" | "counterexample" | "typed_ir";
export interface CompiledRepresentationV15 { kind: RepresentationKindV15; payload: unknown; factsCovered: string[]; semanticLoss: number; efficiencyScore: number; reason: string }
export function compileProblemRepresentations(spec: ProblemSpecV15): { problemId: string; representations: CompiledRepresentationV15[]; selected: CompiledRepresentationV15; semanticLoss: number; lossByKind: Record<string, number>; note: string } {
  const facts: string[] = ["objective"];
  spec.constraints.forEach((c, i) => facts.push(`constraint:${i}:${c}`));
  spec.invariants.forEach((c, i) => facts.push(`invariant:${i}:${c}`));
  spec.tests.forEach((t, i) => facts.push(`test:${i}:${t.input}=>${t.expected}`));
  (spec.dependencies ?? []).forEach((d, i) => facts.push(`dependency:${i}:${d.from}->${d.to}`));
  spec.symbols.forEach((s) => facts.push(`symbol:${s}`));
  (spec.counterexamples ?? []).forEach((c, i) => facts.push(`counterexample:${i}:${c}`));
  const has = (prefix: string) => facts.filter((f) => f.startsWith(prefix));
  const filesList = Object.keys(spec.files ?? {});
  const mk = (kind: RepresentationKindV15, covered: string[], payload: unknown, efficiencyScore: number, reason: string): CompiledRepresentationV15 => ({ kind, payload, factsCovered: Array.from(new Set(covered)), semanticLoss: Number((1 - new Set(covered).size / Math.max(1, facts.length)).toFixed(4)), efficiencyScore, reason });
  const reps: CompiledRepresentationV15[] = [
    mk("natural_language", ["objective", ...has("constraint:"), ...has("symbol:")], { text: spec.objective }, 0.45, "human readable but loses structured tests/dependencies unless also provided"),
    mk("dependency_graph", ["objective", ...has("dependency:"), ...has("symbol:"), ...filesList.map((f) => `dependency:0:${f}`)], { nodes: spec.symbols, edges: spec.dependencies ?? [] }, 0.7, "best for graph/reachability reasoning"),
    mk("constraint_system", ["objective", ...has("constraint:"), ...has("invariant:"), ...has("symbol:")], { constraints: spec.constraints, invariants: spec.invariants, symbols: spec.symbols }, 0.85, "best for constraint propagation/solver-first execution"),
    mk("state_machine", ["objective", ...has("constraint:"), ...has("test:")], { states: ["init", "applied", "verified"], transitions: [{ from: "init", to: "applied", on: "transform" }, { from: "applied", to: "verified", on: "pass" }] }, 0.6, "useful for sequential workflows"),
    mk("data_flow_graph", ["objective", ...has("dependency:"), ...filesList.map((f) => `dependency:0:${f}`)], { flows: spec.dependencies ?? [], files: filesList }, 0.65, "best for incremental/dataflow"),
    mk("ast_transformation", ["objective", ...has("symbol:"), ...filesList.map((f) => `dependency:0:${f}`)], { symbols: spec.symbols, files: filesList }, 0.7, "best for source transformation tasks"),
    mk("symbolic_expression", ["objective", ...has("constraint:"), ...has("invariant:"), ...has("test:"), ...has("symbol:")], { constraints: spec.constraints, invariants: spec.invariants, tests: spec.tests, symbols: spec.symbols }, 0.92, "fully lossless for solver-verifiable specs with tests/constraints"),
    mk("test_contract", ["objective", ...has("test:"), ...has("invariant:"), ...has("symbol:")], { tests: spec.tests, invariants: spec.invariants }, 0.88, "best when tests define acceptance"),
    mk("counterexample", ["objective", ...has("counterexample:")], { counterexamples: spec.counterexamples ?? [] }, 0.4, "only useful for failure-focused repair"),
    mk("typed_ir", facts.slice(), { problemId: spec.problemId, objective: spec.objective, constraints: spec.constraints, invariants: spec.invariants, tests: spec.tests, dependencies: spec.dependencies ?? [], symbols: spec.symbols, counterexamples: spec.counterexamples ?? [], files: filesList }, 0.8, "lossless canonical intermediate representation"),
  ];
  // Symbolic expression covers all facts except counterexamples/dependencies/files; add typed_ir full. Score = efficiency - 1.5*loss.
  for (const r of reps) r.efficiencyScore = Number((r.efficiencyScore - 1.5 * r.semanticLoss).toFixed(4));
  const selected = [...reps].sort((a, b) => b.efficiencyScore - a.efficiencyScore)[0];
  const lossByKind: Record<string, number> = Object.fromEntries(reps.map((r) => [r.kind, r.semanticLoss]));
  return { problemId: spec.problemId, representations: reps, selected, semanticLoss: selected.semanticLoss, lossByKind, note: "Semantic loss = fraction of objective/constraints/invariants/tests/dependencies/symbols/counterexamples not represented; lossless representation is always available (typed_ir). Downstream selection balances efficiency and measured loss." };
}

// ---------------- WP549 Analogical reasoning ----------------
export interface StructuralSignatureV15 { relations: string[]; invariants: string[]; contracts: string[]; typeKinds: string[]; fileTraits: string[] }
export function extractStructuralSignature(input: { files?: Record<string, string>; invariants?: string[]; contract?: string; structured?: string[] }): StructuralSignatureV15 {
  const rel = new Set<string>(); const typeKinds = new Set<string>(); const fileTraits = new Set<string>();
  for (const [file, content] of Object.entries(input.files ?? {})) {
    if (file.endsWith(".h") || file.endsWith(".hpp") || file.endsWith(".hxx")) fileTraits.add("cpp_header");
    if (file.endsWith(".py")) fileTraits.add("python_module");
    if (file.endsWith(".ts") || file.endsWith(".js")) fileTraits.add("js_ts_module");
    for (const m of content.matchAll(/class\s+(\w+)(?:\s*:\s*public\s+(\w+))?\s*\{([\s\S]*?)\};/g)) {
      rel.add("class_declaration");
      if (m[2]) rel.add("inheritance"); else rel.add("no_inheritance");
      if (/\bvirtual\b[^;{}]*=\s*0\s*;/.test(m[3])) rel.add("pure_virtual_method");
      if (/virtual\s+~\w+\s*\(/.test(m[3])) rel.add("virtual_destructor"); else rel.add("missing_virtual_destructor");
      const methods = Array.from(m[3].matchAll(/\b(?:virtual\s+)?[\w:<>]+\s+(\w+)\s*\(/g)).map((x) => x[1].replace(/^~/, "dtor_"));
      typeKinds.add(`method_count:${Math.min(5, methods.length)}`);
    }
    for (const m of content.matchAll(/def\s+(is_\w+_allowed)\s*\(([^,]+),\s*([^)]+)\)\s*:\s*([\s\S]*?)(?=^def\s|\Z)/gm)) {
      rel.add("python_function_def"); typeKinds.add("python_allowlist_contract_shape");
      if (/\.startswith\s*\(/.test(m[4])) rel.add("prefix_check_bug"); if (/\bin\b/.test(m[4])) rel.add("exact_membership"); if (/\*/s.test(m[4])) rel.add("wildcard_support");
    }
    for (const m of content.matchAll(/def\s+(\w+)\s*\(/g)) rel.add("python_function_def");
    if (/isinstance\s*\(/.test(content)) rel.add("runtime_type_checks");
  }
  const contracts = [hashTextV13(String(input.contract ?? "none")).slice(0, 12)];
  if (input.contract) rel.add("verification_contract_present");
  for (const inv of input.invariants ?? []) { const norm = inv.toLowerCase().replace(/[^a-z0-9 ]/g, "").split(/\s+/).filter((w) => w.length > 3).sort().join(" "); rel.add(`invariant_norm:${hashTextV13(norm).slice(0, 10)}`); }
  for (const s of input.structured ?? []) rel.add(`struct:${s}`);
  return { relations: Array.from(rel).sort(), invariants: (input.invariants ?? []).map((s) => hashTextV13(s.toLowerCase()).slice(0, 10)).sort(), contracts, typeKinds: Array.from(typeKinds).sort(), fileTraits: Array.from(fileTraits).sort() };
}
function jaccard(a: string[], b: string[]): number { const A = new Set(a), B = new Set(b); if (!A.size && !B.size) return 1; let i = 0; for (const x of A) if (B.has(x)) i++; return i / new Set([...a, ...b]).size; }
export function structuralSimilarity(a: StructuralSignatureV15, b: StructuralSignatureV15): { similarity: number; relationSimilarity: number; traitSimilarity: number; contractMatch: boolean; matchedRelations: string[]; note: string } {
  const rel = jaccard(a.relations, b.relations); const traits = jaccard([...a.typeKinds, ...a.fileTraits], [...b.typeKinds, ...b.fileTraits]); const contractMatch = a.contracts.some((c) => b.contracts.includes(c));
  return { similarity: Number((0.75 * rel + 0.2 * traits + (contractMatch ? 0.05 : 0)).toFixed(4)), relationSimilarity: Number(rel.toFixed(4)), traitSimilarity: Number(traits.toFixed(4)), contractMatch, matchedRelations: a.relations.filter((r) => b.relations.includes(r)), note: "name-independent structural comparison of invariants/contracts/relations/dependency shapes; identifiers are not used" };
}
export interface AnalogyCandidateV15 { id: string; signature: StructuralSignatureV15; payload?: unknown }
export function findStructuralAnalogies(query: StructuralSignatureV15, library: AnalogyCandidateV15[], opts: { minSimilarity?: number } = {}): Array<{ id: string; similarity: number; relationSimilarity: number; traitSimilarity: number; contractMatch: boolean; matchedRelations: string[]; accepted: boolean; reason: string }> {
  const min = opts.minSimilarity ?? 0.6;
  return library.map((c) => { const s = structuralSimilarity(query, c.signature); return { id: c.id, similarity: s.similarity, relationSimilarity: s.relationSimilarity, traitSimilarity: s.traitSimilarity, contractMatch: s.contractMatch, matchedRelations: s.matchedRelations, accepted: s.similarity >= min, reason: s.similarity >= min ? "structural analogy candidate; applicability must still be verified" : `below threshold (${s.similarity} < ${min})` }; }).sort((a, b) => b.similarity - a.similarity);
}
export async function validateAnalogicalTransfer(input: { sourceId: string; targetId: string; applicability: () => { applicable: boolean; reason: string }; execute: () => { ok: boolean; artifact?: unknown; detail: string }; verifyFresh: (artifact: any) => Promise<{ ok: boolean; evidence: string }> }): Promise<{ transferred: boolean; falseAnalogy: boolean; negativeTransfer: boolean; reason: string; evidence?: string }> {
  const app = input.applicability(); if (!app.applicable) return { transferred: false, falseAnalogy: false, negativeTransfer: false, reason: `analogy not applicable: ${app.reason}` };
  const ex = input.execute(); if (!ex.ok || !ex.artifact) return { transferred: false, falseAnalogy: false, negativeTransfer: true, reason: `applicability passed but transfer execution failed: ${ex.detail}` };
  const v = await input.verifyFresh(ex.artifact);
  if (!v.ok) return { transferred: false, falseAnalogy: true, negativeTransfer: true, reason: `fresh verification failed after transfer: ${v.evidence}`, evidence: v.evidence };
  return { transferred: true, falseAnalogy: false, negativeTransfer: false, reason: "analogical transfer verified in fresh context", evidence: v.evidence };
}

// ---------------- WP560 Cognitive failure classification ----------------
export type FailureTypeV15 = "knowledge_failure" | "representation_failure" | "decomposition_failure" | "reasoning_failure" | "context_failure" | "tool_failure" | "planning_failure" | "verification_failure" | "integration_failure" | "operational_failure" | "provider_failure";
export interface FailureInputV15 { error?: string; evidence?: string; stage?: string; exitCode?: number; timedOut?: boolean; httpStatus?: number; toolError?: boolean; contextMissing?: boolean; integration?: boolean; parseError?: boolean }
export function classifyCognitiveFailure(input: FailureInputV15): { type: FailureTypeV15; confidence: number; signals: string[]; recovery: { strategy: string; action: string; modelEscalationOnly: false; avoid: string } } {
  const text = `${input.error ?? ""} ${input.evidence ?? ""} ${input.stage ?? ""}`.toLowerCase(); const signals: string[] = [];
  const recovery: Record<FailureTypeV15, { strategy: string; action: string; avoid: string }> = {
    knowledge_failure: { strategy: "retrieval_or_procedure", action: "query knowledge graph / experience replay / synthesize missing procedure", avoid: "blindly retrying same model with higher reasoning" },
    representation_failure: { strategy: "representation_recompile", action: "re-encode problem as typed IR/test contract/constraint system and re-run synthesis", avoid: "re-prompting with more prose" },
    decomposition_failure: { strategy: "re_decompose", action: "recompute dependency graph and split into verified subproblems with integration verifier", avoid: "solving whole task in one unstructured pass" },
    reasoning_failure: { strategy: "alternative_strategy_or_collective", action: "switch strategy (symbolic-first/decomposition/counterexample-first) or free collective with independent verification", avoid: "uncritically repeating the same reasoning trace" },
    context_failure: { strategy: "context_expand_targeted", action: "retrieve missing symbols/tests/contracts via query-driven context", avoid: "dumping entire knowledge graph into prompt" },
    tool_failure: { strategy: "tool_fallback_or_repair", action: "retry with alternate permitted tool path or record capability failure", avoid: "re-modeling a deterministic tool error" },
    planning_failure: { strategy: "strategy_reselect", action: "re-select verified strategy/topology; create/verify procedure; allow safe slow path", avoid: "calling a model when no applicable strategy exists without plan" },
    verification_failure: { strategy: "counterexample_repair", action: "extract minimal counterexample, run targeted repair, re-verify in fresh workspace", avoid: "accepting model consensus over failing deterministic verifier" },
    integration_failure: { strategy: "composition_recheck", action: "validate interfaces/invariants/integration tests before merge", avoid: "treating individually passing parts as system success" },
    operational_failure: { strategy: "operational_backoff", action: "check process/resource/disk state and defer/rollback", avoid: "restarting active services without approval" },
    provider_failure: { strategy: "provider_circuit_breaker", action: "trip circuit breaker / switch to healthy free provider or defer", avoid: "paid fallback without guard/authorization" },
  };
  const pick = (type: FailureTypeV15, conf: number, sig: string) => { signals.push(sig); return { type, confidence: conf, signals, recovery: { ...recovery[type], modelEscalationOnly: false as const } }; };
  if (input.timedOut || input.httpStatus === 429 || input.httpStatus === 503 || /rate.?limit|quota|provider|go_active|econn|network|http 5\d\d/.test(text)) return pick("provider_failure", 0.9, "provider/timeout/rate-limit signal");
  if (input.toolError || /command not found|no such file|permission denied|sandbox|tool error|missing binary/.test(text)) return pick("tool_failure", 0.85, "tool/capability signal");
  if (input.contextMissing || /context|missing symbol|token limit|context window|not enough context/.test(text)) return pick("context_failure", 0.8, "context signal");
  if (input.integration || /integration|merge conflict|interface mismatch|incompatible/.test(text)) return pick("integration_failure", 0.85, "integration signal");
  if (/assert|hidden verifier|verification.fail|verification failed|expected .* got|test fail|invariant failed/.test(text)) return pick("verification_failure", 0.9, "verifier failure signal");
  if (/no applicable|precondition|strategy|plan|no procedure|deadline|budget/.test(text)) return pick("planning_failure", 0.78, "planning/precondition signal");
  if (input.parseError || /parse|syntax|serialize|deserialize|repr|format error/.test(text)) return pick("representation_failure", 0.8, "representation/parse signal");
  if (/unknown symbol|not found in knowledge|missing knowledge|unresolved reference|no entry/.test(text)) return pick("knowledge_failure", 0.75, "knowledge gap signal");
  if (/dependency|decompos|cycle|subtask|split/.test(text)) return pick("decomposition_failure", 0.7, "decomposition signal");
  if (/reasoning|contradict|instability|ambiguous|uncertain/.test(text)) return pick("reasoning_failure", 0.65, "reasoning signal");
  if (input.exitCode !== undefined || /disk|memory|enoent|crash|timeout process|storage/.test(text)) return pick("operational_failure", 0.7, "operational signal");
  return pick("reasoning_failure", 0.5, "default unclassified failure -> reasoning strategy switch");
}

// ---------------- WP559 Uncertainty calibration ----------------
export interface CalibrationSampleV15 { predictedFailure: number; actualFailure: boolean; category?: string; model?: string }
export interface CalibrationReportV15 { n: number; brier: number; ece: number; ci95Brier: { lower: number; upper: number; method: string }; reliability: Array<{ lo: number; hi: number; n: number; predictedMean: number; actualRate: number }>; note: string }
export function evaluateCalibration(samples: CalibrationSampleV15[], opts: { bins?: number; confidence?: number } = {}): { overall: CalibrationReportV15; byCategory: Record<string, CalibrationReportV15>; byModel: Record<string, CalibrationReportV15>; note: string } {
  const bins = Math.max(1, opts.bins ?? 5); const conf = opts.confidence ?? 0.95; const z = conf === 0.9 ? 1.645 : conf === 0.99 ? 2.576 : 1.96;
  const calc = (rows: CalibrationSampleV15[]): CalibrationReportV15 => {
    const n = rows.length; if (!n) return { n: 0, brier: 0, ece: 0, ci95Brier: { lower: 0, upper: 0, method: "n/a" }, reliability: [], note: "no samples" };
    const errs = rows.map((r) => (r.predictedFailure - (r.actualFailure ? 1 : 0)) ** 2); const brier = errs.reduce((a, b) => a + b, 0) / n; const mean = brier; const sd = Math.sqrt(errs.reduce((a, e) => a + (e - mean) ** 2, 0) / Math.max(1, n - 1));
    const reliability: CalibrationReportV15["reliability"] = []; let ece = 0;
    for (let i = 0; i < bins; i++) { const lo = i / bins, hi = (i + 1) / bins; const g = rows.filter((r) => Math.max(0, Math.min(1, r.predictedFailure)) >= lo && (i === bins - 1 ? Math.max(0, Math.min(1, r.predictedFailure)) <= hi : Math.max(0, Math.min(1, r.predictedFailure)) < hi)); if (!g.length) continue; const pm = g.reduce((a, r) => a + r.predictedFailure, 0) / g.length; const ar = g.filter((r) => r.actualFailure).length / g.length; ece += (g.length / n) * Math.abs(pm - ar); reliability.push({ lo, hi, n: g.length, predictedMean: Number(pm.toFixed(4)), actualRate: Number(ar.toFixed(4)) }); }
    return { n, brier: Number(brier.toFixed(4)), ece: Number(ece.toFixed(4)), ci95Brier: { lower: Number(Math.max(0, mean - z * sd / Math.sqrt(n)).toFixed(4)), upper: Number(Math.min(1, mean + z * sd / Math.sqrt(n)).toFixed(4)), method: `normal approx ${conf}` }, reliability, note: "calibration requires independent holdout; self-reported model confidence is never used as probability" };
  };
  const byCategory: Record<string, CalibrationReportV15> = {}; for (const c of Array.from(new Set(samples.map((s) => s.category).filter(Boolean) as string[]))) byCategory[c] = calc(samples.filter((s) => s.category === c));
  const byModel: Record<string, CalibrationReportV15> = {}; for (const m of Array.from(new Set(samples.map((s) => s.model).filter(Boolean) as string[]))) byModel[m] = calc(samples.filter((s) => s.model === m));
  return { overall: calc(samples), byCategory, byModel, note: "Calibration requires an independent holdout; Brier/reliability/CI/category-specific calibration; predictions are failure probabilities from measurable signals, not model self-confidence." };
}

// ---------------- WP557 Active learning ----------------
export interface ActiveLearningCandidateV15 { taskId: string; family: string; uncertainty: number; familyStrength: number; strategyConflict: number; calibrationError: number; safetyCritical: boolean; repeatedFailureCostUsd: number; alreadyMastered?: boolean; split: "train" | "holdout" | "test" | "independent_holdout" }
export function planActiveLearning(candidates: ActiveLearningCandidateV15[], opts: { budget?: number; minInfoValue?: number } = {}): { selected: Array<{ taskId: string; family: string; infoValue: number; reasons: string[]; split: "train" }>; rejected: Array<{ taskId: string; reason: string }>; holdoutProtected: string[]; note: string } {
  const budget = Math.max(0, opts.budget ?? 10); const minValue = opts.minInfoValue ?? 0.05; const selected: Array<{ taskId: string; family: string; infoValue: number; reasons: string[]; split: "train" }> = []; const rejected: Array<{ taskId: string; reason: string }> = []; const holdoutProtected: string[] = [];
  for (const c of candidates) {
    if (c.split !== "train") { holdoutProtected.push(c.taskId); rejected.push({ taskId: c.taskId, reason: `split=${c.split} protected from learning` }); continue; }
    if (c.alreadyMastered) { rejected.push({ taskId: c.taskId, reason: "already mastered easy task: no information gain" }); continue; }
    const infoValue = Number((0.25 * c.uncertainty + 0.2 * (1 - Math.max(0, Math.min(1, c.familyStrength))) + 0.15 * c.strategyConflict + 0.15 * c.calibrationError + (c.safetyCritical ? 0.2 : 0) + 0.05 * Math.min(1, c.repeatedFailureCostUsd / 0.05)).toFixed(4));
    const reasons: string[] = []; if (c.uncertainty > 0.5) reasons.push("high capability uncertainty"); if (c.familyStrength < 0.5) reasons.push("weak problem family"); if (c.strategyConflict > 0.4) reasons.push("conflicting strategy evidence"); if (c.calibrationError > 0.15) reasons.push("poorly calibrated predictions"); if (c.safetyCritical) reasons.push("critical safety category"); if (c.repeatedFailureCostUsd > 0.01) reasons.push("expensive repeated failures");
    if (infoValue < minValue) { rejected.push({ taskId: c.taskId, reason: `infoValue ${infoValue} below threshold ${minValue}` }); continue; }
    if (selected.length >= budget) { rejected.push({ taskId: c.taskId, reason: "active learning budget exhausted" }); continue; }
    selected.push({ taskId: c.taskId, family: c.family, infoValue, reasons, split: "train" });
  }
  selected.sort((a, b) => b.infoValue - a.infoValue);
  return { selected, rejected, holdoutProtected, note: "Active learning prioritizes informative development tasks; holdout/test splits are never selected; easy mastered tasks are not repeated for fake progress." };
}

// ---------------- WP558 Automated curriculum ----------------
export const CURRICULUM_LEVELS = ["basic", "intermediate", "advanced", "hard", "adversarial", "cross_domain", "long_horizon", "real_repository"] as const;
export type CurriculumLevel = typeof CURRICULUM_LEVELS[number];
export interface CurriculumTaskV15 { id: string; level: CurriculumLevel; family: string; goal: string; split: "development"; requiresAuthorization?: string; verification: string; estimatedModelCalls: number }
export function buildCurriculum(input: { family: string; weakness: number; maxTasksPerLevel?: number; realRepoAuthorized?: boolean }): { family: string; weaknessBand: "weak" | "moderate" | "strong"; levels: Array<{ level: CurriculumLevel; tasks: CurriculumTaskV15[] }>; note: string; orchestrationLevelOnly: true } {
  const max = Math.max(1, input.maxTasksPerLevel ?? 2); const weaknessBand = input.weakness >= 0.66 ? "weak" : input.weakness >= 0.33 ? "moderate" : "strong";
  const goals: Record<CurriculumLevel, string> = { basic: "single-file minimal fix with clear contract", intermediate: "multi-constraint fix with edge cases", advanced: "multi-file change with dependency reasoning", hard: "counterexample-driven repair under tight verifier", adversarial: "negative/boundary/misleading specification resistance", cross_domain: "transfer verified procedure across language/representation", long_horizon: "multi-milestone checkpointed task", real_repository: "end-to-end change in authorized real repository copy" };
  const levels = CURRICULUM_LEVELS.map((level) => ({ level, tasks: Array.from({ length: max }, (_, i) => ({ id: `cur:${input.family}:${level}:${i + 1}`, level, family: input.family, goal: goals[level], split: "development" as const, ...(level === "real_repository" ? { requiresAuthorization: input.realRepoAuthorized ? "authorized_repo_copy" : "NOT_MEASURED: requires authorized real repository copy" } : {}), verification: "fresh independent hidden verifier or integration test", estimatedModelCalls: level === "basic" ? 1 : level === "adversarial" || level === "real_repository" ? 4 : 2 })) }));
  return { family: input.family, weaknessBand, levels, note: "Development curriculum only; NEVER use curriculum tasks as final holdout. Reported as orchestration-level curriculum learning (no model weight changes).", orchestrationLevelOnly: true };
}

// ---------------- WP561 Strategy distillation ----------------
export interface VerifiedSuccessTraceV15 { experienceId: string; taskId: string; family: string; problemStructure: string[]; reasoningMethod: string; decompositionMethod: string; toolRequirements?: string[]; verificationMethod: string; toolCalls: number; modelCalls: number; tokens: number; wallMs: number; verificationEvidence: string; securityScope: string; counterexamples?: string[]; failureProbabilityEstimate?: number }
export function distillStrategyFromSuccesses(traces: VerifiedSuccessTraceV15[], opts: { id: string; version?: string; source: string; license?: string }): { ok: boolean; strategy?: StrategyRecordV15; reason: string } {
  if (traces.length < 2) return { ok: false, reason: "cannot generalize strategy from a single success; need >=2 independent verified experiences" };
  if (traces.some((t) => !t.verificationEvidence?.trim())) return { ok: false, reason: "all experiences must carry verification evidence" };
  if (new Set(traces.map((t) => t.experienceId)).size < 2) return { ok: false, reason: "evidence IDs must be independent" };
  const families = new Set(traces.map((t) => t.family)); if (families.size !== 1) return { ok: false, reason: "strategy distillation requires same family/structure evidence" };
  const scope = new Set(traces.map((t) => t.securityScope)); if (scope.size !== 1) return { ok: false, reason: "security scope mismatch across experiences" };
  const n = traces.length; const avgWall = Math.round(traces.reduce((a, t) => a + t.wallMs, 0) / n);
  const hasSolver = traces.some((t) => /solver|symbolic|deterministic/i.test(t.reasoningMethod));
  const hasProcedure = traces.some((t) => /procedure|reuse/i.test(t.reasoningMethod));
  const failures = traces.map((t) => t.failureProbabilityEstimate ?? (t.modelCalls === 0 ? 0.05 : 0.25));
  const avgFailure = Number((failures.reduce((a, b) => a + b, 0) / n).toFixed(4));
  const counterexamples = Array.from(new Set(traces.flatMap((t) => t.counterexamples ?? [])));
  const structure = Array.from(new Set(traces.flatMap((t) => t.problemStructure))).sort();
  const strategy: StrategyRecordV15 = {
    id: opts.id, version: opts.version ?? "1.0.0", status: "candidate",
    applicableProblemStructure: structure.join("; ") || "verified problem family",
    preconditions: ["verified evidence from >=2 independent experiences", "applicability/preconditions checked before reuse", "security scope matches"],
    requiredKnowledge: ["family contract", "known failure/counterexample list"], decompositionMethod: traces[0].decompositionMethod,
    reasoningMethod: traces[0].reasoningMethod, toolRequirements: Array.from(new Set(traces.flatMap((t) => t.toolRequirements ?? []))),
    verificationMethod: traces[0].verificationMethod, expectedCostUsd: 0, expectedLatencyMs: avgWall, failureProbability: avgFailure,
    knownCounterexamples: counterexamples, securityScope: traces[0].securityScope,
    provenance: { source: opts.source, evidenceIds: traces.map((t) => t.experienceId), license: opts.license ?? "internal-synthetic", createdAt: Date.now() },
    applicability: { ...(hasProcedure ? { requiresProcedure: true } : {}), ...(hasSolver ? { requiresSolver: true } : {}) },
    generalization: { independentSuccesses: n, falseApplicability: 0, note: "distilled from verified successes; must still pass strategy validation/fresh verification" },
  };
  const v = validateStrategySchema(strategy); if (!v.valid) return { ok: false, reason: `invalid distilled strategy: ${v.errors.join(",")}` };
  return { ok: true, strategy, reason: `distilled verified strategy candidate from ${n} independent experiences (no model weight distillation)` };
}

// ---------------- WP562 Meta-strategy optimization ----------------
export type StrategyApproach = "direct_solving" | "decomposition" | "retrieval_first" | "procedure_first" | "symbolic_first" | "test_first" | "counterexample_first" | "free_collective" | "paid_surgical";
export interface MetaStrategyOutcome { family: string; approach: StrategyApproach; verified: boolean; tokens: number; wallMs: number; costUsd: number }
export class MetaStrategyOptimizer {
  private stats = new Map<string, { n: number; verified: number; tokens: number; wallMs: number; costUsd: number }>();
  readonly note = "Per-family meta-strategy optimization from verified outcomes; no single global strategy and no model weight training.";
  record(o: MetaStrategyOutcome): void { const k = `${o.family}|${o.approach}`; const s = this.stats.get(k) ?? { n: 0, verified: 0, tokens: 0, wallMs: 0, costUsd: 0 }; s.n++; s.verified += o.verified ? 1 : 0; s.tokens += o.tokens; s.wallMs += o.wallMs; s.costUsd += o.costUsd; this.stats.set(k, s); }
  recommend(family: string, available: StrategyApproach[], opts: { maxAvWallMs?: number } = {}): { family: string; selected: StrategyApproach | null; ranking: Array<{ approach: StrategyApproach; n: number; successRate: number; avgTokens: number; avgWallMs: number; avgCostUsd: number; score: number }>; note: string } {
    const ranking = available.map((approach) => { const s = this.stats.get(`${family}|${approach}`) ?? { n: 0, verified: 0, tokens: 0, wallMs: 0, costUsd: 0 }; const successRate = (s.verified + 0.5) / (s.n + 1); const avgTokens = s.n ? s.tokens / s.n : 0; const avgWallMs = s.n ? s.wallMs / s.n : 0; const avgCostUsd = s.n ? s.costUsd / s.n : 0; const over = opts.maxAvWallMs && avgWallMs > opts.maxAvWallMs; const score = over ? -1 : successRate * 2 - avgTokens / 200000 - avgWallMs / 120000 - avgCostUsd * 10; return { approach, n: s.n, successRate: Number(successRate.toFixed(4)), avgTokens: Math.round(avgTokens), avgWallMs: Math.round(avgWallMs), avgCostUsd: Number(avgCostUsd.toFixed(6)), score: Number(score.toFixed(4)) }; }).sort((a, b) => b.score - a.score);
    return { family, selected: ranking[0]?.approach ?? null, ranking, note: this.note };
  }
  snapshot() { return { entries: Array.from(this.stats.entries()).map(([key, s]) => ({ key, ...s })), note: this.note }; }
}

export function strategyHash(s: StrategyRecordV15): string { return createHash("sha256").update(JSON.stringify({ id: s.id, version: s.version, structure: s.applicableProblemStructure, securityScope: s.securityScope })).digest("hex"); }
