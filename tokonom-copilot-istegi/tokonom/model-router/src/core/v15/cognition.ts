/**
 * V15 cognition layer WP550-WP556, WP563-WP566: neuro-symbolic solvers, constraint propagation,
 * adaptive solution search, information-gain routing, cognitive checkpointing, hierarchical skill
 * composition, skill discovery, topology planning, cross-organization bus, saturation detection,
 * and V15CognitiveRuntime composing V14 FastSlowPathRuntime / V13 kernel (no duplicate kernel).
 */
import {
  ExecutionKernel, createProofCarryingArtifact, validateProofArtifact, hashTextV13, artifactTreeHashV13,
  type ExecutionRequest, type ArtifactBundleV13, type KernelBackend, type ProofCarryingArtifact,
} from "../v13/kernel.ts";
import {
  FastSlowPathRuntime, type V14ExecuteOptions, type V14ExecutionResult,
  type ExperienceEntryV14, type KnowledgeEntryV14,
} from "../v14/runtime.ts";
import { synthesizeDslProgram, buildPropertyVerifier, runDslProgram, type DslOp } from "../v14/procedural.ts";
import {
  StrategyRegistry, selectStrategy, MetaStrategyOptimizer, classifyCognitiveFailure,
  type StrategyRecordV15, type StrategyApproach, type FailureTypeV15,
} from "./strategy.ts";

// ---------------- WP550 Neuro-symbolic execution ----------------
export interface SolverLimits { maxSteps: number; maxMs: number }
export interface SolverResult { ok: boolean; output?: unknown; evidence: string; iterations: number; resourceUse: { steps: number; ms: number } }
export interface DeterministicSolverV15 {
  id: string; kind: string;
  applicability(input: Record<string, any>): { applicable: boolean; reason: string };
  estimatedSteps(input: Record<string, any>): number;
  solve(input: Record<string, any>, limits: SolverLimits): Promise<SolverResult> | SolverResult;
}
export function dslOpsToPython(ops: DslOp[], functionName = "normalize", argName = "text", targetFile = "solution.py"): { files: Record<string, string>; evidence: string } {
  const lines: string[] = [`def ${functionName}(${argName}):`, `    s = ${argName}`];
  for (const op of ops) {
    if (op === "trim") lines.push("    s = s.strip()");
    else if (op === "upper") lines.push("    s = s.upper()");
    else if (op === "lower") lines.push("    s = s.lower()");
    else if (op === "reverse") lines.push("    s = s[::-1]");
    else if (op === "collapse_spaces") lines.push("    s = \" \".join(s.split())");
    else if (op === "dedupe_words") lines.push("    s = \" \".join(dict.fromkeys(s.split()))");
  }
  lines.push("    return s");
  return { files: { [targetFile]: lines.join("\n") + "\n" }, evidence: `generated Python from DSL ops [${ops.join(",")}]` };
}
export function createDslStringSolver(): DeterministicSolverV15 {
  return {
    id: "solver_dsl_string_v1", kind: "dsl_string",
    applicability: (input) => input.kind === "dsl_string" && Array.isArray(input.examples) && input.examples.length > 0 ? { applicable: true, reason: "dsl_string examples provided" } : { applicable: false, reason: "requires kind=dsl_string and examples" },
    estimatedSteps: (input) => Math.pow((input.allowedOps ?? ["trim", "upper", "lower", "reverse", "collapse_spaces", "dedupe_words"]).length, Math.min(3, input.maxLength ?? 3)),
    solve: (input, limits) => {
      const t0 = Date.now(); const rawCases = Array.isArray(input.propertyTests) && input.propertyTests.length ? input.propertyTests : input.examples;
      const propertyCases = rawCases.map((t: any) => ({ input: String(t.input), expected: String(t.expected ?? t.output) }));
      const syn = synthesizeDslProgram({ examples: input.examples, allowedOps: input.allowedOps, maxLength: input.maxLength ?? 3, maxCandidates: Math.max(1, Math.min(5000, limits.maxSteps)), verifier: (ops) => buildPropertyVerifier(ops, propertyCases) });
      const ms = Date.now() - t0;
      if (!syn.found || !syn.ops) return { ok: false, evidence: syn.reason, iterations: syn.candidatesChecked, resourceUse: { steps: syn.candidatesChecked, ms } };
      const gen = dslOpsToPython(syn.ops, String(input.functionName ?? "normalize"), String(input.argName ?? "text"), String(input.targetFile ?? "solution.py"));
      return { ok: true, output: { ops: syn.ops, files: gen.files }, evidence: `${syn.verificationEvidence}; ${gen.evidence}`, iterations: syn.candidatesChecked, resourceUse: { steps: syn.candidatesChecked, ms } };
    },
  };
}
export function createSmallSatSolver(): DeterministicSolverV15 {
  return {
    id: "solver_small_sat_v1", kind: "sat",
    applicability: (input) => input.kind === "sat" && Array.isArray(input.clauses) && Array.isArray(input.variables) ? { applicable: true, reason: "small SAT instance provided" } : { applicable: false, reason: "requires kind=sat, variables and clauses (arrays of literal strings)" },
    estimatedSteps: (input) => Math.pow(2, Math.min(20, (input.variables?.length ?? 0))),
    solve: (input, limits) => {
      const t0 = Date.now(); const vars: string[] = input.variables; const clauses: string[][] = input.clauses; const n = vars.length;
      if (n > 20) return { ok: false, evidence: "SAT variables exceed bounded exhaustive limit", iterations: 0, resourceUse: { steps: 0, ms: 0 } };
      const total = 1 << n; let steps = 0; const litVal = (lit: string, mask: number) => { const neg = lit.startsWith("!"); const name = neg ? lit.slice(1) : lit; const idx = vars.indexOf(name); if (idx < 0) throw new Error(`unknown SAT variable ${name}`); const v = ((mask >> idx) & 1) === 1; return neg ? !v : v; };
      for (let mask = 0; mask < total && steps < limits.maxSteps; mask++) {
        steps++; if (Date.now() - t0 > limits.maxMs) break;
        let sat = true; for (const c of clauses) { if (!c.some((l) => litVal(l, mask))) { sat = false; break; } }
        if (sat) { const assignment: Record<string, boolean> = {}; vars.forEach((v, i) => assignment[v] = ((mask >> i) & 1) === 1); return { ok: true, output: assignment, evidence: `exhaustive SAT assignment verified (clauses=${clauses.length}, checked=${steps})`, iterations: steps, resourceUse: { steps, ms: Date.now() - t0 } }; }
      }
      return { ok: false, evidence: `no satisfying assignment found within ${steps} steps (bounds total=${total}, maxSteps=${limits.maxSteps})`, iterations: steps, resourceUse: { steps, ms: Date.now() - t0 } };
    },
  };
}
export function createGraphToposortSolver(): DeterministicSolverV15 {
  return {
    id: "solver_graph_toposort_v1", kind: "graph",
    applicability: (input) => input.kind === "graph" && Array.isArray(input.nodes) && Array.isArray(input.edges) ? { applicable: true, reason: "graph nodes/edges provided" } : { applicable: false, reason: "requires kind=graph, nodes, edges" },
    estimatedSteps: (input) => (input.nodes?.length ?? 0) + (input.edges?.length ?? 0),
    solve: (input) => {
      const t0 = Date.now(); const nodes: string[] = input.nodes; const edges: Array<{ from: string; to: string }> = input.edges; const indeg = new Map<string, number>(nodes.map((n) => [n, 0])); const adj = new Map<string, string[]>(nodes.map((n) => [n, []])); const steps = { n: 0 };
      for (const e of edges) { if (!indeg.has(e.from) || !indeg.has(e.to)) return { ok: false, evidence: `unknown graph node in edge ${e.from}->${e.to}`, iterations: 0, resourceUse: { steps: 0, ms: Date.now() - t0 } }; adj.get(e.from)!.push(e.to); indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1); }
      const q = nodes.filter((n) => indeg.get(n) === 0).sort(); const order: string[] = [];
      while (q.length) { const cur = q.shift()!; order.push(cur); steps.n++; for (const nx of adj.get(cur)!) { indeg.set(nx, (indeg.get(nx) ?? 0) - 1); if (indeg.get(nx) === 0) { q.push(nx); q.sort(); } } }
      if (order.length !== nodes.length) return { ok: false, evidence: "cycle detected; no topological order", iterations: steps.n, resourceUse: { steps: steps.n, ms: Date.now() - t0 } };
      return { ok: true, output: order, evidence: `topological order computed and verified for ${nodes.length} nodes`, iterations: steps.n, resourceUse: { steps: steps.n, ms: Date.now() - t0 } };
    },
  };
}
export function createLinearEquationSolver(): DeterministicSolverV15 {
  return {
    id: "solver_linear_equation_v1", kind: "linear_equation",
    applicability: (input) => input.kind === "linear_equation" && [input.a, input.b, input.c].every((x: any) => typeof x === "number") ? { applicable: true, reason: "linear equation ax+b=c provided" } : { applicable: false, reason: "requires kind=linear_equation and numeric a,b,c" },
    estimatedSteps: () => 1,
    solve: (input) => {
      const { a, b, c } = input; if (a === 0) return { ok: false, evidence: "degenerate a=0 equation", iterations: 1, resourceUse: { steps: 1, ms: 0 } };
      const x = (c - b) / a; const check = Math.abs(a * x + b - c) < 1e-12;
      return check ? { ok: true, output: { x }, evidence: `substitution verified ${a}*${x}+${b}=${c}`, iterations: 1, resourceUse: { steps: 1, ms: 0 } } : { ok: false, evidence: "substitution check failed", iterations: 1, resourceUse: { steps: 1, ms: 0 } };
    },
  };
}
export interface NeuroSymbolicRunResult { used: boolean; solverId?: string; output?: unknown; evidence?: string; iterations?: number; resourceUse?: { steps: number; ms: number }; attempts: Array<{ solverId: string; outcome: "solved"|"not_applicable"|"budget_exceeded"|"unsolved"|"verification_rejected"|"error"; detail: string }>; reason: string }
export class NeuroSymbolicRouter {
  readonly solvers: DeterministicSolverV15[];
  readonly metrics = { invocations: 0, solved: 0, verificationRejected: 0, notApplicable: 0, budgetExceeded: 0 };
  constructor(solvers?: DeterministicSolverV15[]) { this.solvers = solvers ?? [createDslStringSolver(), createSmallSatSolver(), createGraphToposortSolver(), createLinearEquationSolver()]; }
  async run(input: Record<string, any>, opts: { maxSteps?: number; maxMs?: number; allowedSolvers?: string[]; verify?: (solverId: string, output: unknown) => Promise<{ ok: boolean; evidence: string }> | { ok: boolean; evidence: string } } = {}): Promise<NeuroSymbolicRunResult> {
    this.metrics.invocations++; const maxSteps = opts.maxSteps ?? 5000; const maxMs = opts.maxMs ?? 2000; const attempts: NeuroSymbolicRunResult["attempts"] = []; const tStart = Date.now();
    for (const solver of this.solvers) {
      if (opts.allowedSolvers && !opts.allowedSolvers.includes(solver.id)) continue;
      const app = solver.applicability(input); if (!app.applicable) { attempts.push({ solverId: solver.id, outcome: "not_applicable", detail: app.reason }); this.metrics.notApplicable++; continue; }
      const est = solver.estimatedSteps(input); if (est > maxSteps) { attempts.push({ solverId: solver.id, outcome: "budget_exceeded", detail: `estimated steps ${est} > maxSteps ${maxSteps}` }); this.metrics.budgetExceeded++; continue; }
      if (Date.now() - tStart > maxMs) { attempts.push({ solverId: solver.id, outcome: "budget_exceeded", detail: `maxMs ${maxMs} exhausted` }); this.metrics.budgetExceeded++; break; }
      let res: SolverResult; try { res = await solver.solve(input, { maxSteps, maxMs: Math.max(1, maxMs - (Date.now() - tStart)) }); } catch (e: any) { attempts.push({ solverId: solver.id, outcome: "error", detail: String(e?.message ?? e) }); continue; }
      if (!res.ok) { attempts.push({ solverId: solver.id, outcome: "unsolved", detail: res.evidence }); continue; }
      if (opts.verify) { const v = await opts.verify(solver.id, res.output); if (!v.ok) { attempts.push({ solverId: solver.id, outcome: "verification_rejected", detail: v.evidence.slice(0, 240) }); this.metrics.verificationRejected++; continue; } this.metrics.solved++; return { used: true, solverId: solver.id, output: res.output, evidence: `${res.evidence} | independent verification: ${v.evidence}`, iterations: res.iterations, resourceUse: res.resourceUse, attempts, reason: "deterministic solver output verified; no model call needed" }; }
      this.metrics.solved++; return { used: true, solverId: solver.id, output: res.output, evidence: res.evidence, iterations: res.iterations, resourceUse: res.resourceUse, attempts, reason: "deterministic solver solved within resource limits" };
    }
    return { used: false, attempts, reason: "no applicable deterministic solver produced verified output within resource limits" };
  }
}

// ---------------- WP551 Constraint propagation ----------------
export interface ConstraintV15 { id: string; category: "security" | "memory_safety" | "concurrency" | "api_contract" | "general"; variables: string[]; test: (assignment: Record<string, any>) => boolean; priority?: number }
const CATEGORY_PRIORITY: Record<ConstraintV15["category"], number> = { security: 4, memory_safety: 3, concurrency: 2.5, api_contract: 2, general: 1 };
export class ConstraintPropagator {
  readonly constraints: ConstraintV15[];
  constructor(constraints: ConstraintV15[]) { this.constraints = [...constraints].sort((a, b) => (b.priority ?? CATEGORY_PRIORITY[b.category]) - (a.priority ?? CATEGORY_PRIORITY[a.category])); }
  static checkCandidate(candidate: Record<string, any>, constraints: ConstraintV15[]): { valid: boolean; violated: string[] } {
    const violated: string[] = []; for (const c of [...constraints].sort((a, b) => CATEGORY_PRIORITY[b.category] - CATEGORY_PRIORITY[a.category])) { try { if (!c.test(candidate)) violated.push(c.id); } catch { violated.push(c.id); } }
    return { valid: violated.length === 0, violated };
  }
  private support(constraint: ConstraintV15, varName: string, value: unknown, domains: Record<string, any[]>): boolean {
    const others = constraint.variables.filter((v) => v !== varName); const rec = (idx: number, assign: Record<string, any>): boolean => {
      if (idx >= others.length) return constraint.test({ ...assign, [varName]: value });
      const v = others[idx]; const dom = domains[v] ?? [];
      for (const val of dom) { assign[v] = val; if (rec(idx + 1, assign)) { delete assign[v]; return true; } } delete assign[v]; return false;
    };
    return rec(0, {});
  }
  propagate(initial: Record<string, any[]>): { domains: Record<string, any[]>; pruned: Record<string, any[]>; steps: number; fixedPoint: boolean; unsatisfiable: boolean } {
    const domains: Record<string, any[]> = Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, [...v]])); const pruned: Record<string, any[]> = {}; let steps = 0; let fixedPoint = false; let unsatisfiable = false;
    for (let iter = 0; iter < 50; iter++) {
      let changed = false;
      for (const c of this.constraints) {
        for (const v of c.variables) {
          if (!domains[v]) continue; const kept: any[] = [];
          for (const val of domains[v]) { steps++; if (this.support(c, v, val, domains)) kept.push(val); }
          if (kept.length !== domains[v].length) { const removed = domains[v].filter((x) => !kept.includes(x)); pruned[v] = [...(pruned[v] ?? []), ...removed]; domains[v] = kept; changed = true; }
          if (domains[v].length === 0) { unsatisfiable = true; fixedPoint = true; break; }
        }
        if (unsatisfiable) break;
      }
      if (unsatisfiable) break; if (!changed) { fixedPoint = true; break; }
    }
    return { domains, pruned, steps, fixedPoint, unsatisfiable };
  }
  filterCandidates(candidates: Array<Record<string, any>>, knownValid: Array<Record<string, any>> = []): { valid: Array<Record<string, any>>; rejected: Array<{ candidate: Record<string, any>; violated: string[] }>; falseEliminations: number; falseEliminationRate: number; total: number; validKnownTotal: number; criticalConstraintsApplied: string[] } {
    const valid: Array<Record<string, any>> = []; const rejected: Array<{ candidate: Record<string, any>; violated: string[] }> = [];
    for (const c of candidates) { const r = ConstraintPropagator.checkCandidate(c, this.constraints); if (r.valid) valid.push(c); else rejected.push({ candidate: c, violated: r.violated }); }
    const falseEliminations = knownValid.filter((v) => !ConstraintPropagator.checkCandidate(v, this.constraints).valid).length;
    return { valid, rejected, falseEliminations, falseEliminationRate: knownValid.length ? Number((falseEliminations / knownValid.length).toFixed(4)) : 0, total: candidates.length, validKnownTotal: knownValid.length, criticalConstraintsApplied: this.constraints.filter((c) => c.category !== "general").map((c) => `${c.category}:${c.id}`) };
  }
}

// ---------------- WP552 Adaptive solution search ----------------
export interface AdaptiveSearchPlan { approach: "best_first" | "beam_search" | "bounded_tree" | "branch_and_bound" | "counterexample_guided"; beamWidth: number; maxNodes: number; estimatedModelCalls: number; estimatedLatencyMs: number; estimatedVerificationCost: number; budgetFeasible: boolean; reason: string }
export function planAdaptiveSolutionSearch(input: { branchingFactor: number; maxDepth: number; estimatedCandidateMs: number; estimatedVerifyMs: number; budgetMs: number; budgetCalls: number; verificationFailureEvidence?: boolean; useModelCandidates?: boolean; estimatedCallsPerCandidate?: number }): AdaptiveSearchPlan {
  const b = Math.max(1, input.branchingFactor); const d = Math.max(1, input.maxDepth); const fullNodes = Math.pow(b, d); const timePerNode = input.estimatedCandidateMs + input.estimatedVerifyMs;
  const maxByTime = Math.max(1, Math.floor(input.budgetMs / Math.max(1, timePerNode))); const maxByCalls = input.useModelCandidates ? Math.max(1, Math.floor(input.budgetCalls / Math.max(1, input.estimatedCallsPerCandidate ?? 1)) + 1) : maxByTime;
  const maxNodes = Math.max(1, Math.min(fullNodes, maxByTime, maxByCalls));
  let approach: AdaptiveSearchPlan["approach"] = "best_first"; let beamWidth = 1;
  if (fullNodes <= maxNodes && fullNodes <= 32) { approach = "bounded_tree"; beamWidth = b; }
  else if (input.verificationFailureEvidence) { approach = "counterexample_guided"; beamWidth = Math.max(1, Math.min(4, b)); }
  else if (b <= 3 && d >= 4) { approach = "branch_and_bound"; beamWidth = 1; }
  else if (b >= 4) { approach = "beam_search"; beamWidth = Math.max(2, Math.min(4, maxNodes)); }
  const nodesUsed = approach === "beam_search" ? Math.max(1, Math.floor(maxNodes / Math.max(1, d))) * Math.min(beamWidth, maxNodes) : Math.min(fullNodes, maxNodes);
  const modelCalls = input.useModelCandidates ? nodesUsed * (input.estimatedCallsPerCandidate ?? 1) : 0;
  return { approach, beamWidth, maxNodes: nodesUsed, estimatedModelCalls: modelCalls, estimatedLatencyMs: Math.round(nodesUsed * timePerNode), estimatedVerificationCost: Math.round(nodesUsed * input.estimatedVerifyMs), budgetFeasible: modelCalls <= input.budgetCalls && nodesUsed * timePerNode <= input.budgetMs, reason: `branching=${b}, depth=${d}, fullNodes=${fullNodes}, maxByTime=${maxByTime}, maxByCalls=${maxByCalls} -> ${approach} nodes=${nodesUsed}; search explicitly bounded by real resource/provider budget` };
}
export interface BoundedSearchOptions<T> { root: T; expand: (state: T) => Promise<Array<{ state: T; cost: number }>> | Array<{ state: T; cost: number }>; score: (state: T) => number; isGoal: (state: T) => boolean; maxNodes: number; maxMs: number; verify?: (state: T) => Promise<boolean> | boolean }
export async function runBoundedBestFirstSearch<T>(opts: BoundedSearchOptions<T>): Promise<{ found: boolean; solution?: T; nodesExpanded: number; verifications: number; wallMs: number; stoppedReason: string; visitedOrder: string[] }> {
  const t0 = Date.now(); const queue: Array<{ state: T; score: number; id: number }> = [{ state: opts.root, score: opts.score(opts.root), id: 0 }]; let nextId = 1, expanded = 0, verifications = 0; const order: string[] = [];
  while (queue.length) {
    if (expanded >= opts.maxNodes) return { found: false, nodesExpanded: expanded, verifications, wallMs: Date.now() - t0, stoppedReason: `maxNodes ${opts.maxNodes} reached without verified goal`, visitedOrder: order };
    if (Date.now() - t0 > opts.maxMs) return { found: false, nodesExpanded: expanded, verifications, wallMs: Date.now() - t0, stoppedReason: `maxMs ${opts.maxMs} reached`, visitedOrder: order };
    queue.sort((a, b) => b.score - a.score || a.id - b.id); const cur = queue.shift()!; expanded++; order.push(`node${cur.id}:${cur.score.toFixed(2)}`);
    if (opts.isGoal(cur.state)) { if (opts.verify) { verifications++; const ok = await opts.verify(cur.state); if (ok) return { found: true, solution: cur.state, nodesExpanded: expanded, verifications, wallMs: Date.now() - t0, stoppedReason: "verified goal found", visitedOrder: order }; } else return { found: true, solution: cur.state, nodesExpanded: expanded, verifications, wallMs: Date.now() - t0, stoppedReason: "goal found", visitedOrder: order }; }
    const children = await opts.expand(cur.state); for (const child of children) queue.push({ state: child.state, score: opts.score(child.state) - child.cost, id: nextId++ });
  }
  return { found: false, nodesExpanded: expanded, verifications, wallMs: Date.now() - t0, stoppedReason: "search space exhausted", visitedOrder: order };
}

// ---------------- WP553 Information gain routing ----------------
export interface QuestionCandidateV15 { id?: string; question: string; topic: string; subject?: string; uncertainty: number; experts: Array<{ id: string; expertise: number; costUsd: number; latencyMs: number; verificationDifficulty: number }>; minInfoGain?: number }
export interface InfoRouteResultV15 { decision: "knowledge_graph" | "ask_expert" | "skip"; expertId?: string; expectedInfoGain: number; reason: string; modelCalls: number; knownAnswer?: unknown; deduped?: boolean }
export class InformationGainRouter {
  private answered = new Map<string, { answer: unknown; source: string }>();
  readonly metrics = { routedKnowledge: 0, routedExpert: 0, skipped: 0, deduped: 0 };
  constructor(private knowledge?: { query: (f: any) => KnowledgeEntryV14[] }) {}
  route(q: QuestionCandidateV15, opts: { securityScope?: string; maxCostUsd?: number } = {}): InfoRouteResultV15 {
    const key = `${q.topic}::${q.subject ?? ""}::${q.question.trim().toLowerCase()}`;
    if (this.answered.has(key)) { this.metrics.deduped++; const a = this.answered.get(key)!; const known = a.source === "knowledge_graph"; return { decision: known ? "knowledge_graph" : "ask_expert", expectedInfoGain: 0, reason: `duplicate question already answered via ${a.source}; no new model call`, modelCalls: 0, knownAnswer: a.answer, deduped: true }; }
    if (this.knowledge) { let rows: KnowledgeEntryV14[] = []; try { rows = this.knowledge.query({ subject: q.subject, validOnly: true, ...(opts.securityScope ? { securityScope: opts.securityScope } : {}) }); } catch { rows = []; }
      const byTopic = rows.filter((r) => !q.subject || r.subject === q.subject || r.tags.includes(q.topic)); const hit = byTopic.find((r) => r.kind === "verified_fact" || r.kind === "invariant" || r.kind === "constraint" || r.kind === "procedure") ?? byTopic[0];
      if (hit) { this.answered.set(key, { answer: hit.payload, source: "knowledge_graph" }); this.metrics.routedKnowledge++; return { decision: "knowledge_graph", expectedInfoGain: 0.1, reason: `answer already in verified knowledge graph (${hit.kind}:${hit.id}); do not ask a model`, modelCalls: 0, knownAnswer: hit.payload }; }
    }
    if (q.uncertainty < 0.05) { this.metrics.skipped++; return { decision: "skip", expectedInfoGain: 0, reason: "uncertainty too low; answer cost not justified", modelCalls: 0 }; }
    const ranked = q.experts.map((e) => { const gainUncertainty = Math.max(0, Math.min(1, q.uncertainty)) * Math.max(0, Math.min(1, e.expertise)); const costPenalty = (e.costUsd * 5 + e.latencyMs / 60000 + e.verificationDifficulty * 0.05); const expectedInfoGain = Number(Math.max(0, gainUncertainty - costPenalty).toFixed(4)); return { e, expectedInfoGain }; }).filter((x) => x.e.costUsd <= (opts.maxCostUsd ?? Infinity)).sort((a, b) => b.expectedInfoGain - a.expectedInfoGain || a.e.latencyMs - b.e.latencyMs);
    const best = ranked[0]; const min = q.minInfoGain ?? 0.05;
    if (!best || best.expectedInfoGain < min) { this.metrics.skipped++; return { decision: "skip", expectedInfoGain: best?.expectedInfoGain ?? 0, reason: `best expected information gain ${best?.expectedInfoGain ?? 0} below threshold ${min}; skip question`, modelCalls: 0 }; }
    this.answered.set(key, { answer: `pending_expert:${best.e.id}`, source: "expert" }); this.metrics.routedExpert++;
    return { decision: "ask_expert", expertId: best.e.id, expectedInfoGain: best.expectedInfoGain, reason: `highest expected information gain per cost/latency among ${ranked.length} expert(s)`, modelCalls: 1 };
  }
  markAnswered(question: QuestionCandidateV15, answer: unknown, source: "knowledge_graph" | "expert" = "expert"): void { this.answered.set(`${question.topic}::${question.subject ?? ""}::${question.question.trim().toLowerCase()}`, { answer, source }); }
}

// ---------------- WP554 Cognitive checkpointing ----------------
export type CheckpointKindV15 = "verified_requirements" | "confirmed_constraints" | "validated_architecture" | "passing_partial" | "known_failing_invariant" | "verified_dependency_analysis" | "verified_solution";
export interface CognitiveCheckpointV15 { id: string; taskId: string; kind: CheckpointKindV15; revision: string; sourceFingerprint: string; artifactHash: string; artifact: ArtifactBundleV13; verificationEvidence: string; createdAt: number; externallyObservableOnly: true }
export class CognitiveCheckpointStore {
  private checkpoints = new Map<string, CognitiveCheckpointV15[]>();
  metrics = { saved: 0, rejected: 0, restored: 0, invalidated: 0, staleRejected: 0 };
  constructor(private now: () => number = Date.now) {}
  static sourceFingerprint(inputHashes: Record<string, string>, permissionScope: string, verificationContract: string): string { const canon = Object.fromEntries(Object.entries(inputHashes).sort(([a], [b]) => a.localeCompare(b))); return hashTextV13(JSON.stringify({ inputHashes: canon, permissionScope, verificationContract })); }
  save(cp: Omit<CognitiveCheckpointV15, "id" | "createdAt" | "externallyObservableOnly">): { ok: boolean; id?: string; reason: string } {
    if (!cp.taskId || !cp.revision || !cp.sourceFingerprint || !cp.verificationEvidence?.trim() || !cp.artifact) { this.metrics.rejected++; return { ok: false, reason: "checkpoint requires task/revision/fingerprint/verified externally observable artifact/evidence" }; }
    const canonicalHash = artifactTreeHashV13(cp.artifact); if (canonicalHash !== cp.artifactHash || cp.artifactHash !== (cp.artifact.treeHash || canonicalHash)) { this.metrics.rejected++; return { ok: false, reason: "artifact hash mismatch; refusing to checkpoint unverified/tampered artifact" }; }
    const entry: CognitiveCheckpointV15 = { ...cp, id: `ckpt_${this.metrics.saved + 1}`, createdAt: this.now(), externallyObservableOnly: true };
    const arr = this.checkpoints.get(cp.taskId) ?? []; arr.push(entry); this.checkpoints.set(cp.taskId, arr); this.metrics.saved++; return { ok: true, id: entry.id, reason: "verified milestone checkpoint saved (no hidden reasoning state)" };
  }
  latestValid(taskId: string, revision: string, sourceFingerprint: string): CognitiveCheckpointV15 | null {
    const arr = this.checkpoints.get(taskId) ?? []; for (let i = arr.length - 1; i >= 0; i--) { const cp = arr[i]; if (cp.revision === revision && cp.sourceFingerprint === sourceFingerprint) { this.metrics.restored++; return cp; } this.metrics.staleRejected++; } return null;
  }
  invalidate(taskId: string, reason: string): number { const arr = this.checkpoints.get(taskId) ?? []; const n = arr.length; arr.length = 0; if (n) this.metrics.invalidated += n; return n; }
  list(taskId?: string): CognitiveCheckpointV15[] { return taskId ? [...(this.checkpoints.get(taskId) ?? [])] : Array.from(this.checkpoints.values()).flat(); }
}

// ---------------- WP555 Hierarchical skill composition ----------------
export interface ComposableSkillV15 { id: string; version: string; inputs: Array<{ name: string; type: string }>; outputs: Array<{ name: string; type: string }>; preconditions: string[]; postconditions: string[]; permissions: string[]; failureBehavior: "abort" | "rollback" | "retry"; verified: boolean; verificationEvidence: string }
export interface SkillCompositionGoal { requiredInputTypes: string[]; requiredOutputTypes: string[]; initialFacts: string[]; requiredPermissions: string[]; integrationVerifier: (order: string[]) => Promise<{ ok: boolean; detail: string }> | { ok: boolean; detail: string } }
export async function composeVerifiedSkills(skills: ComposableSkillV15[], goal: SkillCompositionGoal): Promise<{ composed: boolean; order?: string[]; reason: string; evidence: string; integrationVerified: boolean; perSkillVerified: boolean }> {
  if (!skills.length) return { composed: false, reason: "no skills provided", evidence: "composition rejected: empty", integrationVerified: false, perSkillVerified: false };
  if (skills.some((s) => !s.verified || !s.verificationEvidence.trim())) return { composed: false, reason: "component skill not individually verified", evidence: "composition rejected: unverified skill", integrationVerified: false, perSkillVerified: false };
  const allowedPerms = new Set(goal.requiredPermissions); const permBad = skills.filter((s) => s.permissions.some((p) => !allowedPerms.has(p))); if (permBad.length) return { composed: false, reason: `permission incompatibility: ${permBad.map((s) => `${s.id}:${s.permissions.join(",")}`).join("; ")}`, evidence: "composition rejected: permissions", integrationVerified: false, perSkillVerified: true };
  // Greedy chaining on types + facts; outputs must cover required output types, inputs must start from required input types.
  let availableTypes = new Set(goal.requiredInputTypes); let facts = new Set(goal.initialFacts); const remaining = [...skills]; const order: string[] = [];
  while (remaining.length) {
    const idx = remaining.findIndex((s) => s.inputs.every((i) => availableTypes.has(i.type)) && s.preconditions.every((p) => facts.has(p) || p.startsWith("input:")));
    if (idx < 0) break;
    const s = remaining.splice(idx, 1)[0]; order.push(s.id); s.outputs.forEach((o) => availableTypes.add(o.type)); s.postconditions.forEach((p) => facts.add(p));
  }
  if (remaining.length) return { composed: false, reason: `incompatible/unordered skills: ${remaining.map((s) => s.id).join(",")} (type/precondition mismatch)`, evidence: "composition rejected: dependency/type/precondition mismatch", integrationVerified: false, perSkillVerified: true };
  if (!goal.requiredOutputTypes.every((t) => availableTypes.has(t))) return { composed: false, reason: `required output types missing: ${goal.requiredOutputTypes.filter((t) => !availableTypes.has(t)).join(",")}`, evidence: "composition rejected: missing outputs", integrationVerified: false, perSkillVerified: true };
  const integration = await goal.integrationVerifier(order); if (!integration.ok) return { composed: false, reason: `integration verification failed: ${integration.detail}`, evidence: `composition rejected: ${integration.detail}`, integrationVerified: false, perSkillVerified: true };
  return { composed: true, order, reason: "inputs/outputs/preconditions/permissions compatible; every skill verified; integration verified (individual success not assumed)", evidence: integration.detail, integrationVerified: true, perSkillVerified: true };
}

// ---------------- WP556 Automated skill discovery ----------------
export interface TraceEventV15 { at: number; taskId: string; taskFamily: string; operation: string; kind: "model_call" | "tool_call" | "deterministic_step" | "verification" | "reuse" | "failure"; wallMs: number; tokens?: number; verified: boolean; costUsd?: number; securitySensitive?: boolean }
export interface SkillDiscoveryCandidateV15 { id: string; family: string; operationSequence: string[]; observedRepetitions: number; potentialAvoidedCalls: number; potentialLatencySavingMs: number; implementationCostMs: number; verificationCostMs: number; generalizationPotential: number; securityRisk: "low" | "medium" | "high"; netBenefitMs: number; decision: "produce_candidate" | "reject"; reason: string }
export function discoverSkillsFromTraces(events: TraceEventV15[], opts: { minRepetition?: number; minNetBenefitMs?: number; maxSecurityRisk?: "low" | "medium"; maxImplementationCostMs?: number } = {}): { candidates: SkillDiscoveryCandidateV15[]; rejected: SkillDiscoveryCandidateV15[]; note: string } {
  const minRep = opts.minRepetition ?? 2; const minNet = opts.minNetBenefitMs ?? 100; const maxRisk = opts.maxSecurityRisk ?? "medium"; const maxImpl = opts.maxImplementationCostMs ?? 120000;
  const riskRank = { low: 0, medium: 1, high: 2 } as const;
  const byTask = new Map<string, TraceEventV15[]>(); for (const e of events) { const arr = byTask.get(e.taskId) ?? []; arr.push(e); byTask.set(e.taskId, arr); }
  const groups = new Map<string, { family: string; ops: string[]; modelCalls: number; wallMs: number; tokens: number; sensitive: boolean; tasks: string[] }>();
  for (const [taskId, evs] of byTask) {
    const sorted = evs.sort((a, b) => a.at - b.at); if (!sorted.some((e) => e.verified)) continue;
    const seq = sorted.filter((e) => e.kind !== "failure").map((e) => e.operation); const key = `${sorted[0].taskFamily}::${seq.join("->")}`; const g = groups.get(key) ?? { family: sorted[0].taskFamily, ops: seq, modelCalls: 0, wallMs: 0, tokens: 0, sensitive: false, tasks: [] };
    g.modelCalls += sorted.filter((e) => e.kind === "model_call").length; g.wallMs += sorted.reduce((a, e) => a + e.wallMs, 0); g.tokens += sorted.reduce((a, e) => a + (e.tokens ?? 0), 0); g.sensitive = g.sensitive || sorted.some((e) => e.securitySensitive || ["shell", "network", "exec", "delete"].some((k) => e.operation.includes(k))); g.tasks.push(taskId); groups.set(key, g);
  }
  const all: SkillDiscoveryCandidateV15[] = [];
  for (const [key, g] of groups) {
    const reps = g.tasks.length; const avgWall = g.wallMs / Math.max(1, reps); const potentialAvoidedCalls = Math.max(0, reps - 1) * (g.modelCalls / Math.max(1, reps)) * (g.modelCalls ? 1 : 0);
    const potentialLatencySavingMs = Math.round(Math.max(0, reps - 1) * Math.max(0, avgWall - 300)); // deterministic skill still incurs verification cost
    const implementationCostMs = 2000 + g.ops.length * 500; const verificationCostMs = 1500;
    const gen = Math.min(1, g.ops.length / 6); const securityRisk = g.sensitive ? "high" : g.ops.some((o) => /verify|test/.test(o)) ? "low" : "medium";
    const netBenefitMs = Math.round(potentialLatencySavingMs - implementationCostMs - verificationCostMs);
    const observedRepetitions = reps;
    let decision: SkillDiscoveryCandidateV15["decision"] = "produce_candidate"; let reason = "repeated verified trace with positive net benefit and acceptable security risk";
    if (reps < minRep) { decision = "reject"; reason = `observed ${reps} < minRepetition ${minRep}`; }
    else if (riskRank[securityRisk] > riskRank[maxRisk]) { decision = "reject"; reason = `security risk ${securityRisk} exceeds max ${maxRisk}`; }
    else if (implementationCostMs > maxImpl) { decision = "reject"; reason = "implementation cost exceeds bound"; }
    else if (netBenefitMs < minNet) { decision = "reject"; reason = `net benefit ${netBenefitMs}ms below threshold ${minNet}ms`; }
    all.push({ id: `skillcand_${hashTextV13(key).slice(0, 10)}`, family: g.family, operationSequence: g.ops, observedRepetitions: reps, potentialAvoidedCalls: Number(potentialAvoidedCalls.toFixed(2)), potentialLatencySavingMs, implementationCostMs, verificationCostMs, generalizationPotential: gen, securityRisk, netBenefitMs, decision, reason });
  }
  return { candidates: all.filter((c) => c.decision === "produce_candidate"), rejected: all.filter((c) => c.decision === "reject"), note: "Skill candidates are produced only with repeated verified traces and positive measured net benefit; risky ops rejected; candidates still require full skill validation gates before execution." };
}

// ---------------- WP563 Adaptive recursive cognition topology ----------------
export type TopologyKindV15 = "single_expert" | "solver_verifier" | "parallel_independent_experts" | "recursive_decomposition" | "adversarial_organization" | "symbolic_solver_organization" | "counterexample_repair_organization" | "hierarchical_multi_master";
export interface TopologyPlanV15 { topology: TopologyKindV15; members: Array<{ role: string; purpose: string; canBeMaster: boolean; canSpawnSubMaster: boolean }>; logicalAgentCount: number; expectedCalls: number; rationale: string; moreAgentsIsNotSmarter: true }
export function chooseCognitiveTopology(input: { complexity: 1 | 2 | 3 | 4 | 5; uncertainty: number; risk: number; decomposable: boolean; solverAvailable: boolean; verificationDifficulty: number; previousFailures?: number; freeCapacity?: number; budgetCalls: number; critical?: boolean }): TopologyPlanV15 {
  const mk = (topology: TopologyKindV15, roles: Array<[string, string]>, calls: number, rationale: string): TopologyPlanV15 => ({ topology, members: roles.map(([role, purpose]) => ({ role, purpose, canBeMaster: role !== "VERIFIER", canSpawnSubMaster: role === "ROOT_MASTER" || role === "SUB_MASTER" || role === "WORKER" })), logicalAgentCount: roles.length, expectedCalls: Math.min(calls, Math.max(0, input.budgetCalls)), rationale, moreAgentsIsNotSmarter: true });
  if (input.solverAvailable && input.complexity <= 3) return mk("symbolic_solver_organization", [["SOLVER", "deterministic solver"], ["VERIFIER", "independent hidden verifier"]], 0, "deterministic solver applicable within budget: avoid model calls; verification required");
  if (input.previousFailures && input.previousFailures > 0) return mk("counterexample_repair_organization", [["REPAIR_WORKER", "minimal counterexample repair"], ["VERIFIER", "fresh verification"]], 1, "prior failure: repair from minimal counterexample instead of blind retry");
  if (input.risk >= 3 && (input.uncertainty >= 0.45 || input.critical)) return mk("adversarial_organization", [["SOLVER", "primary solve"], ["ADVERSARY", "counterexample/adversarial review"], ["VERIFIER", "independent verification"]], 2, "high risk/uncertainty: adversarial + independent verification");
  if (input.decomposable && input.complexity >= 4) return mk(input.complexity === 5 ? "hierarchical_multi_master" : "recursive_decomposition", input.complexity === 5 ? [["ROOT_MASTER", "plan + integrate"], ["SUB_MASTER", "subproblem decomposition"], ["WORKER", "implement"], ["VERIFIER", "integration verification"]] : [["MASTER", "decompose"], ["WORKER", "subproblem"], ["VERIFIER", "verify"]], Math.min(4, Math.max(2, input.complexity - 2)), "large decomposable task: recursive decomposition with integration verification");
  if (input.uncertainty >= 0.5 && (input.freeCapacity ?? 2) >= 2) return mk("parallel_independent_experts", [["EXPERT_A", "independent solution"], ["EXPERT_B", "independent alternate"], ["VERIFIER", "select/verify"]], 2, "moderate-high uncertainty: parallel independent alternatives cancel on first verified");
  if (input.verificationDifficulty >= 2) return mk("solver_verifier", [["SOLVER", "solve"], ["VERIFIER", "independent verification"]], 1, "verification difficulty demands independent verifier but not broad organization");
  return mk("single_expert", [["WORKER", "single expert"]], 1, "low complexity/risk/uncertainty: single expert with minimal sufficient verification; do not spawn unnecessary agents");
}

// ---------------- WP564 Cross-organization intelligence ----------------
export interface OrgIdentityV15 { orgId: string; securityScope: string; dataClassification: "public" | "synthetic" | "private" | "sensitive"; permissions: string[]; lineage: string[] }
export interface TypedQuestionV15 { id?: string; text: string; topic: string; subject?: string; classification: OrgIdentityV15["dataClassification"]; requiredPermission?: string }
export interface TypedAnswerV15 { questionId: string; answer: unknown; evidence: string; fromOrg: string; verified: boolean }
export class CrossOrgBus {
  private questions = new Map<string, { question: TypedQuestionV15; from: OrgIdentityV15; to: OrgIdentityV15; answer?: TypedAnswerV15; dedupeKey: string }>();
  private byDedupe = new Map<string, string>(); private counter = 0;
  readonly metrics = { questions: 0, answeredFromKnowledge: 0, answeredByOrg: 0, denied: 0, deduped: 0, sharedArtifacts: 0, deniedShares: 0 };
  ask(from: OrgIdentityV15, to: OrgIdentityV15, question: TypedQuestionV15, knowledge?: { query: (f: any) => KnowledgeEntryV14[] }): { ok: boolean; status: "denied" | "answered_knowledge_graph" | "question_sent"; questionId?: string; answer?: TypedAnswerV15; deduped?: boolean; reason: string } {
    this.metrics.questions++;
    const classRank = { public: 0, synthetic: 1, private: 2, sensitive: 3 } as const;
    if (from.orgId === to.orgId && false) { /* self allowed */ }
    if (question.classification === "private" || question.classification === "sensitive") { if (from.orgId !== to.orgId || from.securityScope !== to.securityScope) { this.metrics.denied++; return { ok: false, status: "denied", reason: "private/sensitive question cannot cross organization boundary without identical org/scope" }; } }
    if (question.requiredPermission && !from.permissions.includes(question.requiredPermission)) { this.metrics.denied++; return { ok: false, status: "denied", reason: `source org lacks permission ${question.requiredPermission}` }; }
    if (classRank[question.classification] > classRank[to.dataClassification] && from.orgId !== to.orgId) { this.metrics.denied++; return { ok: false, status: "denied", reason: `target org classification ${to.dataClassification} cannot receive ${question.classification} question` }; }
    const dedupeKey = `${question.topic}::${question.subject ?? ""}::${question.text.trim().toLowerCase()}::${question.classification}`;
    const priorId = this.byDedupe.get(dedupeKey); if (priorId) { const prior = this.questions.get(priorId)!; this.metrics.deduped++; return { ok: true, status: prior.answer ? "answered_knowledge_graph" : "question_sent", questionId: priorId, answer: prior.answer, deduped: true, reason: "duplicate question prevented; reusing existing question/answer record" }; }
    if (knowledge) { const rows = knowledge.query({ subject: question.subject, validOnly: true, securityScope: from.securityScope }); const hit = rows.find((r) => ["verified_fact", "invariant", "constraint", "procedure"].includes(r.kind) && (!question.subject || r.subject === question.subject || r.tags.includes(question.topic)));
      if (hit) { const id = `q_${++this.counter}`; const answer: TypedAnswerV15 = { questionId: id, answer: hit.payload, evidence: `knowledge_graph:${hit.id}`, fromOrg: "knowledge_graph", verified: true }; this.questions.set(id, { question, from, to, answer, dedupeKey }); this.byDedupe.set(dedupeKey, id); this.metrics.answeredFromKnowledge++; return { ok: true, status: "answered_knowledge_graph", questionId: id, answer, reason: "answered from verified collective knowledge graph; no model or cross-org call" }; }
    }
    const id = `q_${++this.counter}`; this.questions.set(id, { question, from, to, dedupeKey }); this.byDedupe.set(dedupeKey, id);
    return { ok: true, status: "question_sent", questionId: id, reason: "typed QUESTION queued to target organization; lineage and permissions preserved" };
  }
  answer(toOrg: OrgIdentityV15, questionId: string, answer: unknown, evidence: string): { ok: boolean; reason: string } {
    const q = this.questions.get(questionId); if (!q) return { ok: false, reason: "unknown question" }; if (q.to.orgId !== toOrg.orgId) return { ok: false, reason: "only target organization may answer" };
    if (!evidence?.trim()) return { ok: false, reason: "answer requires verification evidence" };
    q.answer = { questionId, answer, evidence, fromOrg: toOrg.orgId, verified: true }; this.metrics.answeredByOrg++; return { ok: true, reason: "typed ANSWER recorded with verification evidence" };
  }
  shareArtifact(from: OrgIdentityV15, to: OrgIdentityV15, artifactHash: string, classification: TypedQuestionV15["classification"]): { allowed: boolean; reason: string } {
    if (from.orgId === to.orgId) return { allowed: true, reason: "same organization" };
    if ((classification === "private" || classification === "sensitive") || from.securityScope !== to.securityScope) { this.metrics.deniedShares++; return { allowed: false, reason: "artifact share denied: classification/security scope incompatible across organizations" }; }
    this.metrics.sharedArtifacts++; return { allowed: true, reason: "artifact hash shared with provenance/lineage metadata only" };
  }
  listQuestions(): Array<{ id: string; text: string; answer?: TypedAnswerV15 }> { return Array.from(this.questions.entries()).map(([id, v]) => ({ id, text: v.question.text, answer: v.answer })); }
}

// ---------------- WP565 Computation saturation detection ----------------
export interface SaturationRoundV15 { round: number; verified: boolean; successProbability?: number; infoGain: number; latencyMs: number; resourceCost: number; modelCalls: number; errorCorrelation?: number; verificationImprovement?: number }
export class SaturationDetector {
  evaluate(rounds: SaturationRoundV15[], opts: { minInfoGain?: number; minSuccessGain?: number; maxRounds?: number; maxLatencyMs?: number; maxResourceCost?: number; errorCorrelationThreshold?: number } = {}): { decision: "stop_proven_success" | "stop_saturated" | "stop_budget" | "continue"; reason: string; marginal: { infoGain: number; latencyMs: number; resourceCost: number; successGain: number; errorCorrelation: number; verificationImprovement: number }; roundsEvaluated: number } {
    const minInfo = opts.minInfoGain ?? 0.05; const minSuccess = opts.minSuccessGain ?? 0.03; const maxRounds = opts.maxRounds ?? 6; const corrThr = opts.errorCorrelationThreshold ?? 0.6;
    if (!rounds.length) return { decision: "continue", reason: "no rounds yet", marginal: { infoGain: 0, latencyMs: 0, resourceCost: 0, successGain: 0, errorCorrelation: 0, verificationImprovement: 0 }, roundsEvaluated: 0 };
    if (rounds.some((r) => r.verified)) { const r = rounds.find((x) => x.verified)!; return { decision: "stop_proven_success", reason: `success proven at round ${r.round}; do not produce extra computation`, marginal: { infoGain: r.infoGain, latencyMs: r.latencyMs, resourceCost: r.resourceCost, successGain: 0, errorCorrelation: r.errorCorrelation ?? 0, verificationImprovement: r.verificationImprovement ?? 0 }, roundsEvaluated: rounds.length }; }
    const totalLatency = rounds.reduce((a, r) => a + r.latencyMs, 0); const totalResource = rounds.reduce((a, r) => a + r.resourceCost, 0);
    if (rounds.length >= maxRounds || (opts.maxLatencyMs !== undefined && totalLatency >= opts.maxLatencyMs) || (opts.maxResourceCost !== undefined && totalResource >= opts.maxResourceCost)) return { decision: "stop_budget", reason: `round/latency/resource budget reached (rounds=${rounds.length}/${maxRounds}, latency=${totalLatency}ms, resource=${totalResource})`, marginal: { infoGain: rounds[rounds.length - 1].infoGain, latencyMs: rounds[rounds.length - 1].latencyMs, resourceCost: rounds[rounds.length - 1].resourceCost, successGain: 0, errorCorrelation: rounds[rounds.length - 1].errorCorrelation ?? 0, verificationImprovement: rounds[rounds.length - 1].verificationImprovement ?? 0 }, roundsEvaluated: rounds.length };
    const last = rounds[rounds.length - 1]; const prev = rounds.length > 1 ? rounds[rounds.length - 2] : null;
    const successGain = prev && prev.successProbability !== undefined && last.successProbability !== undefined ? last.successProbability - prev.successProbability : (last.successProbability ?? 0);
    const corr = last.errorCorrelation ?? 0; const verImp = last.verificationImprovement ?? 0;
    if (prev && last.infoGain <= minInfo && successGain <= minSuccess && verImp <= 0.02) return { decision: "stop_saturated", reason: `marginal information gain ${last.infoGain} <= ${minInfo}, success gain ${successGain.toFixed(3)} <= ${minSuccess}, verification improvement ${verImp} <= 0.02: computation saturated`, marginal: { infoGain: last.infoGain, latencyMs: last.latencyMs, resourceCost: last.resourceCost, successGain, errorCorrelation: corr, verificationImprovement: verImp }, roundsEvaluated: rounds.length };
    if (prev && corr >= corrThr && last.infoGain <= minInfo * 2) return { decision: "stop_saturated", reason: `error correlation ${corr} >= ${corrThr} with low information gain ${last.infoGain}: additional similar calls likely redundant`, marginal: { infoGain: last.infoGain, latencyMs: last.latencyMs, resourceCost: last.resourceCost, successGain, errorCorrelation: corr, verificationImprovement: verImp }, roundsEvaluated: rounds.length };
    return { decision: "continue", reason: `marginal info gain ${last.infoGain} and success gain ${successGain.toFixed(3)} justify another bounded round`, marginal: { infoGain: last.infoGain, latencyMs: last.latencyMs, resourceCost: last.resourceCost, successGain, errorCorrelation: corr, verificationImprovement: verImp }, roundsEvaluated: rounds.length };
  }
}

// ---------------- WP566 V15 adaptive cognitive fast path runtime ----------------
export interface V15SolverHint { kind: "dsl_string"; examples: Array<{ input: string; output: string }>; propertyTests?: Array<{ input: string; output: string }>; allowedOps?: DslOp[]; maxLength?: number; targetFile?: string; functionName?: string; argName?: string }
export interface V15ExecuteOptions extends V14ExecuteOptions {
  solverHint?: V15SolverHint; solverBudgetMs?: number; solverMaxSteps?: number;
  strategyContext?: { availableKnowledge?: string[]; contextCoverage?: number; verificationDifficulty?: number; securityRisk?: number; modelCapability?: number; problemFamily?: string };
  checkpointKind?: CheckpointKindV15;
  recordStrategyOutcome?: boolean;
}
export interface V15ExecutionResult extends Omit<V14ExecutionResult, "path"> {
  path: string;
  v15: {
    pathV15: string; strategy?: { selectedId?: string; rankingCount: number; reason: string; modelCallsForSelection: 0 };
    solver?: { solverId: string; evidence: string; iterations?: number; resourceUse?: { steps: number; ms: number }; attempts: number };
    checkpoint?: { restored: boolean; saved: boolean; id?: string; staleRejected?: boolean };
    failure?: { type: FailureTypeV15; confidence: number; recovery: string; modelEscalationOnly: false };
    notes: string[];
  };
}
export interface V15RuntimeOptions {
  kernel: ExecutionKernel; backend?: KernelBackend;
  v14?: FastSlowPathRuntime;
  strategies?: StrategyRegistry;
  metaStrategy?: MetaStrategyOptimizer;
  checkpoints?: CognitiveCheckpointStore;
  solvers?: NeuroSymbolicRouter;
  now?: () => number;
}
export class V15CognitiveRuntime {
  readonly v14: FastSlowPathRuntime; readonly backend?: KernelBackend; readonly strategies: StrategyRegistry; readonly metaStrategy: MetaStrategyOptimizer;
  readonly checkpoints: CognitiveCheckpointStore; readonly solvers: NeuroSymbolicRouter; readonly now: () => number;
  readonly metrics = { executed: 0, fastCheckpoint: 0, fastProcedure: 0, fastSolver: 0, fastDeterministicOrCache: 0, slowSpecialist: 0, slowCollective: 0, failed: 0, solverInvocations: 0, solverSolved: 0, checkpointSaved: 0, failuresClassified: 0, strategySelected: 0 };
  constructor(opts: V15RuntimeOptions) {
    this.now = opts.now ?? Date.now; this.backend = opts.backend ?? opts.kernel.backend;
    this.v14 = opts.v14 ?? new FastSlowPathRuntime({ kernel: opts.kernel, backend: this.backend, now: this.now });
    this.strategies = opts.strategies ?? new StrategyRegistry(); this.metaStrategy = opts.metaStrategy ?? new MetaStrategyOptimizer();
    this.checkpoints = opts.checkpoints ?? new CognitiveCheckpointStore(this.now); this.solvers = opts.solvers ?? new NeuroSymbolicRouter();
  }
  async execute(req: ExecutionRequest, opts: V15ExecuteOptions = {}): Promise<V15ExecutionResult> {
    this.metrics.executed++; const t0 = performance.now(); const notes: string[] = [];
    const baseV15 = { pathV15: "failed", notes };
    const fp = CognitiveCheckpointStore.sourceFingerprint(req.inputHashes, req.permissionScope, req.verificationContract);
    try {
      // 1) Verified checkpoint resume (fresh verified again; no hidden reasoning state)
      if (this.backend?.verify) {
        const cp = this.checkpoints.latestValid(req.taskId, req.repoRevision, fp);
        if (cp) {
          const v = await this.backend.verify(req, cp.artifact, { freshWorkspace: true, kind: "cached" });
          if (v.ok) {
            const proof = createProofCarryingArtifact(cp.artifact, hashTextV13(req.verificationContract), `${v.evidence}; restored from verified checkpoint ${cp.id}`, { verifierVersion: "v15.checkpoint.verifier.1" });
            this.metrics.fastCheckpoint++;
            const res: V15ExecutionResult = { taskId: req.taskId, success: true, verified: validateProofArtifact(proof, cp.artifact).valid, path: "fast_checkpoint", stageName: "verified_checkpoint_resume", evidence: `verified checkpoint ${cp.id} resumed; ${v.evidence}`, artifact: cp.artifact, proof, proofValid: true, applicableProcedures: [], escalationUsed: false, replayMatches: [], failureMatches: [], counterexampleTestsRun: 0, calls: [], tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: Math.round(performance.now() - t0), listCostUsd: 0, avoided: { physicalSessions: 1, modelCalls: opts.counterfactual?.modelCalls ?? 0, inputTokens: opts.counterfactual?.inputTokens ?? 0, outputTokens: opts.counterfactual?.outputTokens ?? 0, wallMs: opts.counterfactual?.wallMs ?? 0 }, counterfactual: opts.counterfactual, v15: { pathV15: "fast_checkpoint", checkpoint: { restored: true, saved: false, id: cp.id }, notes: ["checkpoint stores only externally observable verified artifact/evidence; fresh hidden verifier re-run"] } };
            if (opts.learningSplit === "train") { /* checkpoint resume not duplicated into experience learning to avoid double counting */ }
            return res;
          }
          this.checkpoints.invalidate(req.taskId, "checkpoint failed fresh verification");
          notes.push("stale checkpoint invalidated after fresh verification failure");
        }
      }
      // 2) Deterministic strategy selection (never calls a model)
      let selectedStrategy: StrategyRecordV15 | null = null; let strategyMeta: V15ExecutionResult["v15"]["strategy"];
      if (this.strategies.list().length) {
        const ctx = { availableKnowledge: opts.strategyContext?.availableKnowledge ?? [opts.family ?? "general"], contextCoverage: opts.strategyContext?.contextCoverage ?? Number(req.metadata?.contextCoverage ?? 0.85), verificationDifficulty: opts.strategyContext?.verificationDifficulty ?? 1, securityRisk: opts.strategyContext?.securityRisk ?? Number(req.metadata?.risk ?? 1), modelCapability: opts.strategyContext?.modelCapability ?? 0.8, solverAvailable: !!opts.solverHint, procedureApplicable: !!opts.procedureContext && this.v14.procedures.list().some((p) => p.status === "verified" && p.securityScope === opts.procedureContext!.securityScope && p.applicability.predicate(opts.procedureContext!).applicable), problemFamily: opts.strategyContext?.problemFamily ?? opts.family };
        const sel = selectStrategy(this.strategies.list(), ctx); selectedStrategy = sel.selected; strategyMeta = { selectedId: sel.selected?.id, rankingCount: sel.ranking.length, reason: sel.reason, modelCallsForSelection: 0 };
        if (sel.selected) this.metrics.strategySelected++; notes.push(`strategy: ${sel.reason}`);
      }
      // 3) Neuro-symbolic deterministic solver fast path (before any model call)
      if (opts.solverHint) {
        this.metrics.solverInvocations++; const hint = opts.solverHint;
        const solverInput: Record<string, any> = { kind: hint.kind, examples: hint.examples, propertyTests: hint.propertyTests ?? hint.examples, allowedOps: hint.allowedOps, maxLength: hint.maxLength ?? 3, functionName: hint.functionName ?? "normalize", argName: hint.argName ?? "text", targetFile: hint.targetFile ?? "solution.py" };
        const run = await this.solvers.run(solverInput, { maxMs: opts.solverBudgetMs ?? 1500, maxSteps: opts.solverMaxSteps ?? 5000, verify: async (_sid, out: any) => {
          if (!out?.files || !this.backend?.verify) return { ok: true, evidence: "solver internal evidence (no external backend verifier attached)" };
          const artifact: ArtifactBundleV13 = { treeHash: "", files: out.files, output: { ops: out.ops }, summary: `solver output ${_sid}` }; artifact.treeHash = artifactTreeHashV13(artifact);
          const v = await this.backend.verify(req, artifact, { freshWorkspace: true, kind: "fresh" }); return { ok: v.ok, evidence: v.evidence };
        } });
        if (run.used && run.output) {
          const out: any = run.output; const files: Record<string, string> = out.files ?? {}; const artifact: ArtifactBundleV13 = { treeHash: "", files, output: out.ops ? { ops: out.ops } : out, summary: `deterministic solver ${run.solverId}` }; artifact.treeHash = artifactTreeHashV13(artifact);
          const proof = createProofCarryingArtifact(artifact, hashTextV13(req.verificationContract), run.evidence ?? "solver evidence", { verifierVersion: "v15.solver.verifier.1" });
          this.metrics.solverSolved++; this.metrics.fastSolver++;
          if (selectedStrategy) this.strategies.recordOutcome(selectedStrategy.id, true);
          // (strategy outcome/checkpoint recorded below)
          this.metaStrategy.record({ family: opts.family ?? "general", approach: "symbolic_first", verified: true, tokens: 0, wallMs: Math.round(performance.now() - t0), costUsd: 0 });
          // knowledge + checkpoint + optional train experience
          this.v14.knowledge.assert({ kind: "verified_fact", subject: req.taskId, canonicalKey: `solver_output:${req.taskId}:${artifact.treeHash}`, payload: { solverId: run.solverId, output: out.ops ?? out, evidence: run.evidence }, provenance: { source: "v15.cognitiveRuntime", evidenceClass: "verified", confidence: 1, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope, environment: req.toolEnvironmentHash }, critical: true, tags: ["verified", "solver", opts.family ?? "general"] });
          let saved = false, cid: string | undefined; const ck = this.checkpoints.save({ taskId: req.taskId, kind: opts.checkpointKind ?? "verified_solution", revision: req.repoRevision, sourceFingerprint: fp, artifactHash: artifact.treeHash, artifact, verificationEvidence: run.evidence ?? "solver verified" });
          if (ck.ok) { this.metrics.checkpointSaved++; saved = true; cid = ck.id; }
          const res: V15ExecutionResult = { taskId: req.taskId, success: true, verified: validateProofArtifact(proof, artifact).valid, path: "fast_deterministic_solver", stageName: "neuro_symbolic_solver", evidence: `solver ${run.solverId}: ${run.evidence}`, artifact, proof, proofValid: true, applicableProcedures: [], escalationUsed: false, replayMatches: [], failureMatches: [], counterexampleTestsRun: 0, calls: [], tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: Math.round(performance.now() - t0), listCostUsd: 0, avoided: { physicalSessions: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0 }, counterfactual: opts.counterfactual, experienceRecorded: false, v15: { pathV15: "fast_deterministic_solver", strategy: strategyMeta, solver: { solverId: run.solverId!, evidence: run.evidence ?? "", iterations: run.iterations, resourceUse: run.resourceUse, attempts: run.attempts.length }, checkpoint: { restored: false, saved, id: cid }, notes } };
          // record train experience through V14 replay using a minimal entry (solver experience)
          if (opts.learningSplit === "train") {
            const exp: ExperienceEntryV14 = { id: opts.experienceId ?? `exp_${req.taskId}_solver`, taskId: req.taskId, kind: "model_success", family: opts.family ?? "general", language: opts.taskLanguage, split: "train", success: true, verified: true, artifactHash: artifact.treeHash, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: res.wallMs, listCostUsd: 0, modelCalls: 0, contractHash: hashTextV13(req.verificationContract), repoRevision: req.repoRevision, environmentFingerprint: req.toolEnvironmentHash ?? "v15-lab", securityScope: req.permissionScope, files: Object.keys(files), symbols: [], semanticTags: [opts.family ?? "general", "solver"], createdAt: this.now() };
            const r = this.v14.replay.add(exp); if (r.ok) res.experienceRecorded = true;
          }
          return res;
        }
        notes.push(`solver not used: ${run.reason}`);
      }
      // 4) Delegate to V14 FastSlowPathRuntime (procedure / deterministic-cache / specialist / collective)
      const { solverHint, solverBudgetMs, solverMaxSteps, strategyContext, checkpointKind, recordStrategyOutcome, ...v14opts } = opts;
      const r = await this.v14.execute(req, v14opts as V14ExecuteOptions);
      const pathV15 = r.path === "fast_procedure" ? "fast_procedure" : r.path === "fast_deterministic_or_cache" ? "fast_deterministic_or_cache" : r.path === "slow_specialist" ? "slow_specialist" : r.path === "slow_collective" ? "slow_collective" : "failed";
      if (r.path === "fast_procedure") this.metrics.fastProcedure++; else if (r.path === "fast_deterministic_or_cache") this.metrics.fastDeterministicOrCache++; else if (r.path === "slow_specialist") this.metrics.slowSpecialist++; else if (r.path === "slow_collective") this.metrics.slowCollective++; else this.metrics.failed++;
      if (selectedStrategy) this.strategies.recordOutcome(selectedStrategy.id, r.success && r.verified);
      this.metaStrategy.record({ family: opts.family ?? "general", approach: r.path === "fast_procedure" ? "procedure_first" : r.path === "fast_deterministic_or_cache" ? "symbolic_first" : r.path === "slow_collective" ? "free_collective" : r.calls.some((c) => !c.free) ? "paid_surgical" : "direct_solving", verified: r.success && r.verified, tokens: r.tokens.input + r.tokens.output, wallMs: r.wallMs, costUsd: r.listCostUsd });
      let checkpointMeta: V15ExecutionResult["v15"]["checkpoint"] = { restored: false, saved: false };
      if (r.success && r.verified && r.artifact) {
        const ck = this.checkpoints.save({ taskId: req.taskId, kind: checkpointKind ?? "verified_solution", revision: req.repoRevision, sourceFingerprint: fp, artifactHash: r.artifact.treeHash, artifact: r.artifact, verificationEvidence: r.evidence || "verified by V14 runtime" });
        if (ck.ok) { this.metrics.checkpointSaved++; checkpointMeta = { restored: false, saved: true, id: ck.id }; }
      }
      let failure: V15ExecutionResult["v15"]["failure"];
      if (!r.success || !r.verified) {
        const fc = classifyCognitiveFailure({ error: r.error, evidence: r.evidence, stage: r.stageName, contextMissing: /context/i.test(r.error ?? "") });
        failure = { type: fc.type, confidence: fc.confidence, recovery: `${fc.recovery.strategy}: ${fc.recovery.action}`, modelEscalationOnly: false };
        this.metrics.failuresClassified++;
        this.v14.knowledge.assert({ kind: "failed_plan", subject: req.taskId, canonicalKey: `failure:${req.taskId}:${fc.type}:${hashTextV13(r.evidence ?? r.error ?? "").slice(0, 8)}`, payload: { failureType: fc.type, recovery: fc.recovery, error: r.error, evidence: r.evidence }, provenance: { source: "v15.cognitiveRuntime", evidenceClass: "measured", confidence: fc.confidence, at: this.now() }, validity: { repoRevision: req.repoRevision, securityScope: req.permissionScope, environment: req.toolEnvironmentHash }, critical: false, tags: ["failure", fc.type] });
      }
      const res: V15ExecutionResult = { ...r, path: r.path, v15: { pathV15, strategy: strategyMeta, checkpoint: checkpointMeta, failure, notes } };
      return res;
    } catch (e: any) {
      this.metrics.failed++;
      const fc = classifyCognitiveFailure({ error: String(e?.message ?? e), evidence: "runtime exception" });
      this.metrics.failuresClassified++;
      return { taskId: req.taskId, success: false, verified: false, path: "failed", stageName: "v15_runtime_exception", evidence: "", applicableProcedures: [], escalationUsed: false, replayMatches: [], failureMatches: [], counterexampleTestsRun: 0, calls: [], tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, wallMs: Math.round(performance.now() - t0), listCostUsd: 0, avoided: { physicalSessions: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0 }, error: String(e?.message ?? e).slice(0, 600), v15: { pathV15: "failed", failure: { type: fc.type, confidence: fc.confidence, recovery: `${fc.recovery.strategy}: ${fc.recovery.action}`, modelEscalationOnly: false }, notes } };
    }
  }
  snapshot() { return { metrics: { ...this.metrics }, v14: this.v14.snapshot(), strategies: { registered: this.strategies.stats.registered, uses: this.strategies.stats.uses }, checkpoints: { ...this.checkpoints.metrics }, solvers: { ...this.solvers.metrics }, metaStrategy: this.metaStrategy.snapshot() }; }
}
