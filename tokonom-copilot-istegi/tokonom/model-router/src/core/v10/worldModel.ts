/**
 * V10 world model + intelligence compiler + neuro-symbolic/CEGIS layer (WP111-WP149, WP235+).
 * Deterministic, provenance-preserving knowledge and compilation; no hidden model calls.
 */
import { createHash } from "node:crypto";

export type EvidenceClassV10 = "measured" | "verified" | "modeled" | "projected" | "theoretical" | "not_measured";

export interface Provenance {
  source: string;
  evidenceClass: EvidenceClassV10;
  confidence: number; // 0..1
  at: number;
  realCallId?: string;
  notes?: string;
}

export interface WorldFact {
  id: string;
  subject: string;
  predicate: string;
  value: unknown;
  provenance: Provenance;
  status: "active" | "contradicted" | "superseded" | "invalidated";
  supersedes?: string;
}

export interface WorldAssertionResult {
  fact: WorldFact;
  accepted: boolean;
  contradictionWith?: WorldFact;
  reason: string;
}

export class WorldModel {
  private facts = new Map<string, WorldFact>();
  private counter = 0;
  constructor(private now: () => number = Date.now) {}

  assertFact(input: { subject: string; predicate: string; value: unknown; provenance: Provenance }): WorldAssertionResult {
    if (!input.subject || !input.predicate) throw new Error("subject and predicate are required");
    const existing = Array.from(this.facts.values()).filter((f) => f.status === "active" && f.subject === input.subject && f.predicate === input.predicate);
    const conflict = existing.find((f) => JSON.stringify(f.value) !== JSON.stringify(input.value));
    const fact: WorldFact = {
      id: `fact_${++this.counter}`, subject: input.subject, predicate: input.predicate, value: input.value,
      provenance: { ...input.provenance, at: input.provenance.at ?? this.now() },
      status: conflict ? "contradicted" : "active",
    };
    this.facts.set(fact.id, fact);
    if (conflict) return { fact, accepted: false, contradictionWith: conflict, reason: `contradicts ${conflict.id} (${String(conflict.value)} vs ${String(input.value)})` };
    return { fact, accepted: true, reason: "accepted" };
  }

  /** Replace a contradicted/superseded fact with stronger provenance (records full lineage). */
  supersede(oldId: string, input: { subject: string; predicate: string; value: unknown; provenance: Provenance }): WorldAssertionResult {
    const old = this.facts.get(oldId);
    if (!old) throw new Error(`unknown fact: ${oldId}`);
    old.status = "superseded";
    const res = this.assertFact(input);
    res.fact.supersedes = oldId;
    return res;
  }

  resolveContradiction(id: string, resolution: "invalidate" | "supersede", newFact?: { subject: string; predicate: string; value: unknown; provenance: Provenance }): WorldFact {
    const fact = this.facts.get(id);
    if (!fact) throw new Error(`unknown fact: ${id}`);
    if (resolution === "invalidate") { fact.status = "invalidated"; return fact; }
    if (!newFact) throw new Error("newFact required for supersede resolution");
    fact.status = "superseded";
    const res = this.assertFact({ ...newFact, subject: newFact.subject ?? fact.subject, predicate: newFact.predicate ?? fact.predicate });
    return res.fact;
  }

  invalidate(id: string): boolean {
    const f = this.facts.get(id);
    if (!f) return false;
    f.status = "invalidated";
    return true;
  }

  query(filter: { subject?: string; predicate?: string; status?: WorldFact["status"]; minConfidence?: number } = {}): WorldFact[] {
    return Array.from(this.facts.values()).filter((f) =>
      (filter.subject === undefined || f.subject === filter.subject) &&
      (filter.predicate === undefined || f.predicate === filter.predicate) &&
      (filter.status === undefined || f.status === filter.status) &&
      (filter.minConfidence === undefined || f.provenance.confidence >= filter.minConfidence));
  }

  get(id: string): WorldFact | undefined { return this.facts.get(id); }
  contradictions(): Array<{ active: WorldFact; contradicted: WorldFact }> {
    const out: Array<{ active: WorldFact; contradicted: WorldFact }> = [];
    for (const c of this.facts.values()) {
      if (c.status !== "contradicted") continue;
      const active = Array.from(this.facts.values()).find((f) => f.status === "active" && f.subject === c.subject && f.predicate === c.predicate && JSON.stringify(f.value) !== JSON.stringify(c.value));
      if (active) out.push({ active, contradicted: c });
    }
    return out;
  }
  snapshot() {
    const byClass: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    for (const f of this.facts.values()) {
      byClass[f.provenance.evidenceClass] = (byClass[f.provenance.evidenceClass] ?? 0) + 1;
      byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
    }
    return { facts: Array.from(this.facts.values()), byClass, byStatus, contradictions: this.contradictions().length };
  }
}

export type IROpV10 = "noop_check" | "cache_lookup" | "deterministic" | "retrieve_context" | "free_call" | "verify" | "repair" | "paid_escalate" | "integrate";
export interface IRNodeV10 { id: string; op: IROpV10; deps: string[]; budgetTokens: number; guard?: string; description: string }
export interface IntelligenceTaskInput {
  taskId: string;
  prompt: string;
  category?: string;
  difficulty?: number;
  deterministicOp?: string;
  hasVerifiedSolution?: boolean;
  knownNegative?: boolean;
  requiresContext?: boolean;
  freeModels?: string[];
  risk?: number;
  budgetTokens?: number;
  allowPaid?: boolean;
}
export interface CompiledPlanV10 {
  taskId: string;
  irVersion: "v10.ir.1";
  nodes: IRNodeV10[];
  eliminated: string[];
  order: string[];
  projected: { modelCalls: number; freeCalls: number; paidCallsMax: number; retrieveOps: number; verifyOps: number; budgetTokens: number };
  explanation: string[];
}

export class IntelligenceCompiler {
  compile(input: IntelligenceTaskInput): CompiledPlanV10 {
    const nodes: IRNodeV10[] = [];
    const eliminated: string[] = [];
    const explanation: string[] = [];
    const budget = Math.max(0, input.budgetTokens ?? 8000);
    let id = 0;
    const add = (op: IROpV10, deps: string[], budgetTokens: number, description: string, guard?: string): string => {
      const nid = `n${++id}_${op}`;
      nodes.push({ id: nid, op, deps, budgetTokens, description, ...(guard ? { guard } : {}) });
      return nid;
    };
    // Deterministic-first compilation.
    let last: string | null = add("noop_check", [], Math.min(200, budget), "detect unchanged workspace / duplicate request");
    if (input.hasVerifiedSolution) {
      const cache = add("cache_lookup", [last], Math.min(300, budget), "verified/semantic solution cache lookup");
      add("integrate", [cache], 200, "return verified cached artifact", "if cache_hit");
      eliminated.push("free_call", "verify", "repair (verified cache hit expected)", "paid_escalate");
      explanation.push("Verified/semantic solution available: compile to cache reuse and skip model/verification calls.");
      return this.finish(input.taskId, nodes, eliminated, explanation, budget);
    }
    last = add("cache_lookup", [last], Math.min(300, budget), "verified solution + negative knowledge check");
    if (input.knownNegative) {
      add("free_call", [last], budget, "skip known-failing model/attempt; choose alternate provider/model", "negative_knowledge_hit");
      explanation.push("Known negative knowledge present: compiler routes around known failure signature.");
    }
    if (input.deterministicOp) {
      const det = add("deterministic", [last], Math.min(500, budget), `deterministic synthesis: ${input.deterministicOp}`, "if deterministic_supported");
      last = add("verify", [det], Math.min(400, budget), "verify deterministic output locally", "if deterministic_used");
      eliminated.push("free_call", "paid_escalate");
      explanation.push("Deterministic operation detected: compiled to local synthesis + local verification.");
      return this.finish(input.taskId, nodes, eliminated, explanation, budget);
    }
    if (input.requiresContext) {
      const ctx = add("retrieve_context", [last], Math.min(1200, Math.floor(budget * 0.2)), "symbol-level lazy context retrieval with cache-aware prefix");
      last = ctx;
    }
    const freeModels = input.freeModels?.length ? input.freeModels : ["free-primary"];
    let freeDeps: string[] = [last];
    const freeBudget = Math.max(200, Math.floor(budget * (input.allowPaid ? 0.55 : 0.7)));
    const freeNode = add("free_call", freeDeps, freeBudget, `free cascade: ${freeModels.join(" -> ")}`, "free_only; circuit_breaker");
    last = add("verify", [freeNode], Math.min(800, Math.floor(budget * 0.15)), "independent verifier / hidden checks");
    const repair = add("repair", [last], Math.min(800, Math.floor(budget * 0.15)), "free surgical repair on failing checks only", "if verify_failed and free_available");
    const verified = add("integrate", [last, repair], 200, "deliver verified artifact", "if verify_passed");
    if (input.allowPaid) {
      add("paid_escalate", [repair], Math.min(1000, Math.floor(budget * 0.2)), "paid surgical micro-escalation (guard: free exhausted + verifier evidence + budget/reserve)", "if free_failed and paid_guard_allows");
      explanation.push("Paid escalation is NOT executed unconditionally: guarded node requires free exhaustion, failing verifier evidence, explicit allowPaid, and quota/reserve checks.");
    } else {
      eliminated.push("paid_escalate");
      explanation.push("Paid escalation node eliminated: allowPaid=false (free-only).");
    }
    explanation.push(`Compiled ${nodes.length} IR nodes; deterministic/cache checks precede model calls; free calls=${input.allowPaid ? "guarded" : "only"}.`);
    void verified;
    return this.finish(input.taskId, nodes, eliminated, explanation, budget);
  }
  private finish(taskId: string, nodes: IRNodeV10[], eliminated: string[], explanation: string[], budget: number): CompiledPlanV10 {
    const ids = new Set(nodes.map((n) => n.id));
    const order: string[] = [];
    const done = new Set<string>();
    const visit = (n: IRNodeV10) => { if (done.has(n.id)) return; for (const d of n.deps) { const dn = nodes.find((x) => x.id === d); if (dn && ids.has(d)) visit(dn); } done.add(n.id); order.push(n.id); };
    for (const n of nodes) visit(n);
    const freeCalls = nodes.filter((n) => n.op === "free_call").length;
    const paidCallsMax = nodes.filter((n) => n.op === "paid_escalate").length;
    const retrieveOps = nodes.filter((n) => n.op === "retrieve_context").length;
    const verifyOps = nodes.filter((n) => n.op === "verify").length;
    return { taskId, irVersion: "v10.ir.1", nodes, eliminated, order, projected: { modelCalls: freeCalls + paidCallsMax, freeCalls, paidCallsMax, retrieveOps, verifyOps, budgetTokens: budget }, explanation };
  }
}

/** Finite-domain CSP solver (deterministic backtracking with forward checking). */
export interface CSPProblem { variables: Record<string, Array<string | number | boolean>>; constraints: Array<{ name: string; vars: string[]; check: (assignment: Record<string, unknown>) => boolean }> }
export function solveCSP(problem: CSPProblem, maxNodes = 100000): { solved: boolean; assignment?: Record<string, unknown>; nodes: number; reason: string } {
  const names = Object.keys(problem.variables).sort();
  const assignment: Record<string, unknown> = {};
  let nodes = 0;
  const consistent = (): boolean => {
    for (const c of problem.constraints) {
      if (c.vars.every((v) => v in assignment)) {
        try { if (!c.check({ ...assignment })) return false; } catch { return false; }
      }
    }
    return true;
  };
  const bt = (idx: number): boolean => {
    if (idx === names.length) return true;
    const name = names[idx];
    for (const val of problem.variables[name]) {
      if (++nodes > maxNodes) return false;
      assignment[name] = val;
      if (consistent() && bt(idx + 1)) return true;
    }
    delete assignment[name];
    return false;
  };
  const ok = bt(0);
  return ok ? { solved: true, assignment: { ...assignment }, nodes, reason: "solution found" } : { solved: false, nodes, reason: nodes > maxNodes ? "node budget exceeded" : "unsatisfiable" };
}

/** CEGIS loop: propose candidate(s) -> verify -> feed counterexample back -> iterate. */
export interface CEGISResult<C> { success: boolean; candidate?: C; rounds: number; trace: Array<{ round: number; candidate: C; passed: boolean; feedback?: string }>; reason: string }
export function runCEGIS<C>(opts: { propose: (round: number, feedback: string | null) => C | null; verify: (candidate: C) => { pass: boolean; feedback?: string }; maxRounds?: number }): CEGISResult<C> {
  const maxRounds = opts.maxRounds ?? 8;
  const trace: Array<{ round: number; candidate: C; passed: boolean; feedback?: string }> = [];
  let feedback: string | null = null;
  for (let r = 1; r <= maxRounds; r++) {
    const cand = opts.propose(r, feedback);
    if (cand === null) return { success: false, rounds: r, trace, reason: "proposer returned null" };
    const res = opts.verify(cand);
    trace.push({ round: r, candidate: cand, passed: res.pass, ...(res.feedback ? { feedback: res.feedback } : {}) });
    if (res.pass) return { success: true, candidate: cand, rounds: r, trace, reason: "candidate satisfies verifier" };
    feedback = res.feedback ?? "counterexample";
  }
  return { success: false, rounds: maxRounds, trace, reason: "max rounds exhausted with counterexamples" };
}

export function hashPlan(plan: CompiledPlanV10): string {
  return createHash("sha256").update(JSON.stringify({ taskId: plan.taskId, nodes: plan.nodes, order: plan.order })).digest("hex").slice(0, 24);
}
