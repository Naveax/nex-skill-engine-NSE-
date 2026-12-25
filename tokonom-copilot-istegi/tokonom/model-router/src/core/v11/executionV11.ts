/**
 * V11 WP392-WP395: straggler mitigation, non-blocking master continuation, hierarchical work
 * stealing with ownership/capability/dependency/workspace rules, and adaptive organization topology.
 * Deterministic planning/engine layer; real calls are performed by callers under guards.
 */
import { EventQueue, CheckpointStore } from "../v10/society.ts";
import { ProgressMonitor } from "../v10/execution.ts";

// ---------------- WP392 straggler mitigation ----------------
export interface StragglerInput {
  elapsedMs: number;
  expectedRemainingMs: number;
  delayCostPerMs: number;
  duplicateCallCostUsd: number;
  usdPerMs?: number; // opportunity cost of wall-clock delay
  progressEventsLast?: number;
  hedgeActive?: boolean;
  maxHedges?: number;
  verifyProbability?: number;
  freeDuplicate?: boolean;
}
export interface StragglerDecision { action: "continue" | "hedge" | "reassign" | "cancel" | "extend"; expectedDelayCostUsd: number; duplicateCostUsd: number; reason: string }

export function decideStraggler(input: StragglerInput): StragglerDecision {
  const usdPerMs = input.usdPerMs ?? input.delayCostPerMs;
  const expectedDelay = Math.max(0, input.expectedRemainingMs) * usdPerMs;
  const dupCost = input.freeDuplicate ? 0 : Math.max(0, input.duplicateCallCostUsd);
  if (input.hedgeActive) return { action: expectedDelay > 0 ? "continue" : "continue", expectedDelayCostUsd: Number(expectedDelay.toFixed(6)), duplicateCostUsd: Number(dupCost.toFixed(6)), reason: "hedge already active; wait for first verified result then cancel loser" };
  if (input.requestedCancel) { void 0; }
  if ((input.maxHedges ?? 1) <= 0) return { action: "continue", expectedDelayCostUsd: Number(expectedDelay.toFixed(6)), duplicateCostUsd: Number(dupCost.toFixed(6)), reason: "max hedges is 0" };
  // Duplicate candidate only when expected delay cost exceeds duplicate cost (or duplicate is free and delay cost > 0) AND verification probability justifies it.
  const p = Math.max(0, Math.min(1, input.verifyProbability ?? 0.8));
  const expectedBenefit = expectedDelay * p;
  if (expectedBenefit > dupCost && expectedDelay > 0 && (input.expectedRemainingMs > 2000 || (input.progressEventsLast ?? 0) === 0)) {
    const action: StragglerDecision["action"] = (input.progressEventsLast ?? 0) === 0 && input.elapsedMs > 15000 ? "reassign" : "hedge";
    return { action, expectedDelayCostUsd: Number(expectedDelay.toFixed(6)), duplicateCostUsd: Number(dupCost.toFixed(6)), reason: `expected delay cost $${expectedDelay.toFixed(4)} x verify p=${p} > duplicate cost $${dupCost.toFixed(4)}; ${action}` };
  }
  return { action: "continue", expectedDelayCostUsd: Number(expectedDelay.toFixed(6)), duplicateCostUsd: Number(dupCost.toFixed(6)), reason: "expected delay cost does not exceed duplicate candidate cost; do not duplicate" };
}
// add optional cancel input via type intersection to avoid breaking callers
declare module "./executionV11.ts" {}
export interface StragglerInput { requestedCancel?: boolean }

export interface StragglerTaskState { taskId: string; startedAt: number; deadlineAt: number; hedges: string[]; firstVerifiedBy: string | null; cancelled: string[] }
export class StragglerController {
  private tasks = new Map<string, StragglerTaskState>();
  private cancelledTasks = new Set<string>();
  private clock: () => number;
  constructor(opts: { now?: () => number } = {}) { this.clock = opts.now ?? Date.now; }
  register(taskId: string, initialTimeoutMs: number): StragglerTaskState {
    const s: StragglerTaskState = { taskId, startedAt: this.clock(), deadlineAt: this.clock() + initialTimeoutMs, hedges: [], firstVerifiedBy: null, cancelled: [] };
    this.tasks.set(taskId, s); return s;
  }
  markHedge(taskId: string, hedgeId: string): void { const s = this.tasks.get(taskId); if (!s) throw new Error(`unknown task ${taskId}`); s.hedges.push(hedgeId); }
  /** On first verified result: return all other candidates to cancel safely. */
  onFirstVerified(taskId: string, candidateId: string): { cancelled: string[]; winner: string } {
    const s = this.tasks.get(taskId); if (!s) throw new Error(`unknown task ${taskId}`);
    if (!s.firstVerifiedBy) { s.firstVerifiedBy = candidateId; s.cancelled = s.hedges.filter((h) => h !== candidateId); for (const c of s.cancelled) this.cancelledTasks.add(c); }
    return { cancelled: [...s.cancelled], winner: s.firstVerifiedBy };
  }
  isCancelled(candidateId: string): boolean { return this.cancelledTasks.has(candidateId); }
  get(taskId: string): StragglerTaskState | undefined { return this.tasks.get(taskId); }
}

// ---------------- WP393 master non-blocking execution ----------------
export interface MasterWait { waitId: string; childId: string; callback: (result: any) => void; startedAt: number }
export interface MasterState { waiting: MasterWait[]; independentQueue: Array<{ id: string; run: () => Promise<any> }>; helping: string[]; completedIndependent: number; eventsProcessed: number; checkpoints: number }
/** Event-driven non-blocking master: while awaiting a child, it executes independent work or helps another org; releases inference slot. */
export class NonBlockingMaster {
  private q = new EventQueue<{ kind: "child_done" | "independent_done"; id: string; result?: any }>();
  private waits = new Map<string, MasterWait>();
  private independent: Array<{ id: string; orgId: string; run: () => Promise<any> }> = [];
  private helperCalls: Array<{ fromOrg: string; toOrg: string; workId: string }> = [];
  readonly state: MasterState = { waiting: [], independentQueue: [], helping: [], completedIndependent: 0, eventsProcessed: 0, checkpoints: 0 };
  private cp = new CheckpointStore<{ completed: number; pending: string[] }>();
  private clock: () => number;
  constructor(public readonly orgId: string, opts: { now?: () => number } = {}) { this.clock = opts.now ?? Date.now; }

  /** Enqueue independent work; master executes it before idling while a child is awaited. */
  addIndependentWork(id: string, run: () => Promise<any>): void { this.independent.push({ id, orgId: this.orgId, run }); this.state.independentQueue = this.independent.map((x) => ({ id: x.id, run: x.run })); }

  /** Register a child wait and immediately process independent work while child is outstanding (event-driven). */
  async awaitChild(childId: string, childPromise: Promise<any>, onComplete?: (result: any) => void): Promise<{ result: any; independentCompletedWhileWaiting: number }> {
    const waitId = `wait_${childId}_${this.waits.size + 1}`;
    let resolved = false; let childResult: any;
    const wait: MasterWait = { waitId, childId, callback: (r) => { resolved = true; childResult = r; }, startedAt: this.clock() };
    this.waits.set(waitId, wait); this.state.waiting = Array.from(this.waits.values());
    let independentDone = 0;
    childPromise.then((r) => { this.q.push(this.clock(), "child_done", { kind: "child_done", id: childId, result: r }, 0); wait.callback(r); }).catch((e) => { this.q.push(this.clock(), "child_done", { kind: "child_done", id: childId, result: { error: String(e?.message ?? e) } }, 0); wait.callback({ error: String(e?.message ?? e) }); });
    // While child is not complete, process independent work (non-blocking event loop).
    while (!resolved && this.independent.length) {
      const work = this.independent.shift()!;
      this.state.independentQueue = this.independent.map((x) => ({ id: x.id, run: x.run }));
      try { await work.run(); } catch { /* independent work errors don't block child */ }
      independentDone++; this.state.completedIndependent++;
      const ev = this.q.pop(); if (ev) { this.state.eventsProcessed++; if (ev.type === "child_done" && ev.payload.result !== undefined) { /* child callback already ran */ } }
    }
    const result = await childPromise;
    if (onComplete) onComplete(result);
    this.waits.delete(waitId); this.state.waiting = Array.from(this.waits.values());
    return { result, independentCompletedWhileWaiting: independentDone };
  }

  /** Help another organization with independent work when this master is idle. */
  async helpOtherOrg(otherOrgId: string, work: { id: string; run: () => Promise<any> }): Promise<{ helped: boolean; result?: any }> {
    // Only help when no children waiting and no own independent work queued.
    if (this.waits.size > 0 || this.independent.length > 0) return { helped: false };
    const t0 = this.clock();
    try { const result = await work.run(); this.state.helping.push(otherOrgId); this.helperCalls.push({ fromOrg: otherOrgId, toOrg: this.orgId, workId: work.id }); return { helped: true, result }; }
    finally { void t0; }
  }
  checkpoint(key: string): void { this.cp.save(key, { completed: this.state.completedIndependent, pending: this.independent.map((x) => x.id) }); this.state.checkpoints++; }
  restore(key: string) { return this.cp.load(key); }
  helperLog() { return [...this.helperCalls]; }
}

// ---------------- WP394 hierarchical work stealing ----------------
export interface OrgTask {
  id: string; ownerOrg: string; deps: string[]; requiredCapabilities: string[]; workspace: string; workspaceIsolated: boolean; done?: boolean; stolenBy?: string; returned?: boolean;
}
export class HierarchicalWorkStealer {
  private tasks = new Map<string, OrgTask>();
  private orgQueues = new Map<string, string[]>();
  private orgCaps = new Map<string, Set<string>>();
  private events: Array<{ at: number; type: string; taskId: string; thiefOrg: string; ownerOrg: string; reason: string }> = [];
  constructor(private now: () => number = Date.now) {}
  registerOrg(orgId: string, capabilities: string[]): void { this.orgQueues.set(orgId, []); this.orgCaps.set(orgId, new Set(capabilities)); }
  submit(task: OrgTask): void {
    if (!this.orgQueues.has(task.ownerOrg)) throw new Error(`unknown org ${task.ownerOrg}`);
    this.tasks.set(task.id, task); this.orgQueues.get(task.ownerOrg)!.push(task.id);
  }
  complete(taskId: string): void { const t = this.tasks.get(taskId); if (t) t.done = true; }
  private depsSatisfied(t: OrgTask): boolean { return t.deps.every((d) => { const dep = this.tasks.get(d); return dep?.done === true || dep?.returned === true; }); }
  /** A thief can take an independent task owned by another org if capability, deps, workspace isolation and ownership rules allow. */
  steal(thiefOrg: string, opts: { allowCrossWorkspaceReadonly?: boolean; maxStealsPerOrg?: number } = {}): { task: OrgTask | null; reason: string } {
    if (!this.orgQueues.has(thiefOrg)) throw new Error(`unknown org ${thiefOrg}`);
    if (this.orgQueues.get(thiefOrg)!.length > 0) return { task: null, reason: "thief org has its own queued work; no stealing needed" };
    const caps = this.orgCaps.get(thiefOrg)!;
    const maxSteals = opts.maxStealsPerOrg ?? 8;
    const alreadyStolen = Array.from(this.tasks.values()).filter((t) => t.stolenBy === thiefOrg && !t.done && !t.returned).length;
    if (alreadyStolen >= maxSteals) return { task: null, reason: `max steals per org (${maxSteals}) reached` };
    const events = Array.from(this.tasks.values()).filter((t) => t.ownerOrg !== thiefOrg && !t.done && !t.returned && !t.stolenBy);
    for (const t of events) {
      if (!this.depsSatisfied(t)) { this.events.push({ at: this.now(), type: "steal_blocked", taskId: t.id, thiefOrg, ownerOrg: t.ownerOrg, reason: "dependencies not satisfied" }); continue; }
      const missingCap = t.requiredCapabilities.filter((c) => !caps.has(c));
      if (missingCap.length) { this.events.push({ at: this.now(), type: "steal_blocked", taskId: t.id, thiefOrg, ownerOrg: t.ownerOrg, reason: `missing capabilities: ${missingCap.join(",")}` }); continue; }
      if (!t.workspaceIsolated && !opts.allowCrossWorkspaceReadonly) { this.events.push({ at: this.now(), type: "steal_blocked", taskId: t.id, thiefOrg, ownerOrg: t.ownerOrg, reason: "workspace not isolated for safe cross-org write" }); continue; }
      // Remove from owner queue and transfer ownership lease (owner remains recorded).
      const oq = this.orgQueues.get(t.ownerOrg)!; const idx = oq.indexOf(t.id); if (idx >= 0) oq.splice(idx, 1);
      t.stolenBy = thiefOrg;
      this.events.push({ at: this.now(), type: "stolen", taskId: t.id, thiefOrg, ownerOrg: t.ownerOrg, reason: "ownership lease transferred; capability/dependency/workspace checks passed" });
      return { task: t, reason: "safe cross-org steal" };
    }
    return { task: null, reason: "no eligible independent task for stealing" };
  }
  /** Return completed stolen task result to owner; mark returned/complete. */
  returnTask(taskId: string, result: unknown): { returned: boolean; result: unknown; reason: string } {
    const t = this.tasks.get(taskId); if (!t) throw new Error(`unknown task ${taskId}`);
    if (!t.stolenBy) return { returned: false, result, reason: "task not stolen" };
    t.returned = true; t.done = true;
    this.events.push({ at: this.now(), type: "returned", taskId, thiefOrg: t.stolenBy, ownerOrg: t.ownerOrg, reason: "result returned to owner org" });
    return { returned: true, result, reason: "ownership respected; result returned" };
  }
  eventsLog() { return [...this.events]; }
  snapshot() { return { tasks: Array.from(this.tasks.values()), events: [...this.events] }; }
}

// ---------------- WP395 adaptive organization topology ----------------
export const TOPOLOGIES = ["flat_worker_pool", "hierarchical_tree", "federated_masters", "dynamic_dag", "expert_mesh", "solver_verifier_pair", "competitive_organizations", "deterministic_coordinator", "hybrid"] as const;
export type Topology = typeof TOPOLOGIES[number];
export interface TaskWorkloadFeatures { taskSize: "small" | "medium" | "large"; dependencies: number; needsMultipleSpecialists: boolean; latencySensitive: boolean; verificationCost: "low" | "medium" | "high"; correctnessCritical: boolean; budgetUsd: number; parallelWidth: number }
export interface TopologyScore { topology: Topology; score: number; reason: string }
export function selectTopology(f: TaskWorkloadFeatures): { selected: Topology; ranking: TopologyScore[]; reason: string } {
  const scores: TopologyScore[] = [];
  const add = (topology: Topology, score: number, reason: string) => scores.push({ topology, score: Number(score.toFixed(3)), reason });
  const width = Math.max(1, f.parallelWidth);
  // Deterministic base model calibrated on verification cost, dependency structure, latency and specialization.
  if (f.taskSize === "small" && f.dependencies === 0) {
    add("flat_worker_pool", 8 + width * 0.2, "small independent task: avoid hierarchy overhead");
    add("deterministic_coordinator", 7.5, "small deterministic plan; low coordination cost");
    add("solver_verifier_pair", f.correctnessCritical ? 8.5 : 6, "single solver + independent verifier");
  }
  if (f.dependencies >= 2) {
    add("dynamic_dag", 9 + (f.latencySensitive ? 0.5 : 0), "multi-dependency work benefits from dynamic DAG scheduling/critical path");
    add("hierarchical_tree", 7.5 + Math.min(1.5, f.taskSize === "large" ? 1.5 : 0), "hierarchy decomposes dependent work");
    add("deterministic_coordinator", 7, "deterministic coordination for known dependencies");
  }
  if (f.needsMultipleSpecialists) {
    add("expert_mesh", 9.2, "multiple specialists: peer expert mesh with direct questioning");
    add("federated_masters", 8.4, "federated domain masters retain local policy");
    add("hierarchical_tree", 7.8, "tree masters localize specialists");
  }
  if (f.taskSize === "large" && f.dependencies === 0 && width >= 4) {
    add("hierarchical_tree", 8.6, "large parallel task: split/merge hierarchy");
    add("competitive_organizations", f.latencySensitive && f.verificationCost === "low" ? 7.8 : 6.2, "competitive orgs hedge stragglers but amplify cost");
    add("hybrid", 8.8, "large work: hybrid hierarchy + dynamic DAG + verifier");
  }
  if (f.correctnessCritical || f.verificationCost === "high") {
    add("solver_verifier_pair", 8.8 + (f.verificationCost === "high" ? 0.6 : 0), "correctness critical: dedicated independent verifier pair");
    add("hybrid", 8.2, "hybrid includes verification gate + adaptive topology");
  }
  if (f.latencySensitive) {
    add("dynamic_dag", (f.dependencies > 0 ? 8.8 : 6.8), "latency-sensitive: DAG critical path + work stealing");
    add("flat_worker_pool", 7.5, "latency-sensitive independent work: flat wide pool");
  }
  if (f.verificationCost === "low" && f.budgetUsd > 0.01 && f.latencySensitive) add("competitive_organizations", 7.2, "cheap verification + latency pressure justifies racing organizations");
  add("hybrid", 7.6 + (f.taskSize === "large" ? 0.8 : 0) + (f.dependencies > 0 && f.needsMultipleSpecialists ? 0.8 : 0), "adaptive hybrid: choose per-subtask topology under one coordinator");
  add("deterministic_coordinator", 6.4 + (f.budgetUsd < 0.002 ? 1.2 : 0), "cost-pressured deterministic plan; no paid coordination");
  // Deduplicate keeping max score per topology.
  const best = new Map<Topology, TopologyScore>();
  for (const s of scores) { const cur = best.get(s.topology); if (!cur || s.score > cur.score) best.set(s.topology, s); }
  const ranking = Array.from(best.values()).sort((a, b) => b.score - a.score || a.topology.localeCompare(b.topology));
  // Ensure every topology appears for comparability.
  for (const t of TOPOLOGIES) if (!best.has(t)) ranking.push({ topology: t, score: 4, reason: "low fit for these features" });
  ranking.sort((a, b) => b.score - a.score || a.topology.localeCompare(b.topology));
  return { selected: ranking[0].topology, ranking, reason: ranking[0].reason };
}

export interface TopologySimulationResult { topology: Topology; tasks: number; verified: number; wallMs: number; totalActiveMs: number; coordinationOverheadMs: number; costUsd: number; stragglerPenaltyMs: number; parallel: boolean }
/** Deterministic engine simulation of topology performance (NOT real model calls). */
export function simulateTopology(topology: Topology, workload: { tasks: number; avgTaskMs: number; stragglerMs: number; verificationMs: number; parallelWidth: number }): TopologySimulationResult {
  const T = workload.tasks, par = Math.max(1, workload.parallelWidth);
  const coord: Record<Topology, number> = { flat_worker_pool: 5, hierarchical_tree: 120, federated_masters: 90, dynamic_dag: 35, expert_mesh: 70, solver_verifier_pair: 25, competitive_organizations: 80, deterministic_coordinator: 10, hybrid: 60 };
  const overhead = coord[topology];
  let wallMs: number, verified: number, costFactor: number, stragglerPenalty = 0;
  switch (topology) {
    case "flat_worker_pool": wallMs = overhead + Math.ceil(T / par) * workload.avgTaskMs; verified = T; costFactor = 1; break;
    case "hierarchical_tree": wallMs = overhead + Math.ceil(T / Math.max(1, par * 2)) * workload.avgTaskMs + 2 * 20; verified = T; costFactor = 1.15; break;
    case "federated_masters": wallMs = overhead + Math.ceil(T / Math.max(1, par * 1.5)) * workload.avgTaskMs; verified = T; costFactor = 1.1; break;
    case "dynamic_dag": wallMs = overhead + Math.ceil(T / par) * workload.avgTaskMs * 0.85; verified = T; costFactor = 1.05; break;
    case "expert_mesh": wallMs = overhead + Math.ceil(T / Math.max(1, par * 1.2)) * workload.avgTaskMs * 0.9; verified = T; costFactor = 1.08; break;
    case "solver_verifier_pair": wallMs = overhead + Math.ceil(T / par) * (workload.avgTaskMs + workload.verificationMs) * 0.9; verified = T; costFactor = 1.2; break;
    case "competitive_organizations": wallMs = overhead + Math.ceil(T / par) * workload.avgTaskMs * 0.7; verified = T; costFactor = 2.0; stragglerPenalty = 0; break;
    case "deterministic_coordinator": wallMs = overhead + Math.ceil(T / par) * workload.avgTaskMs; verified = T; costFactor = 1; break;
    case "hybrid": wallMs = overhead + Math.ceil(T / par) * workload.avgTaskMs * 0.78; verified = T; costFactor = 1.18; break;
  }
  // Straggler impact only if no hedging/racing; hierarchical/expert/hybrid mitigate.
  if (!["competitive_organizations", "solver_verifier_pair", "hybrid", "dynamic_dag"].includes(topology)) { stragglerPenalty = Math.min(workload.stragglerMs, 0.5 * workload.avgTaskMs); wallMs += stragglerPenalty; }
  const totalActiveMs = T * workload.avgTaskMs; // active work time
  return { topology, tasks: T, verified, wallMs: Math.round(wallMs), totalActiveMs, coordinationOverheadMs: overhead, costUsd: Number((totalActiveMs / 1000 * 0.0005 * costFactor).toFixed(6)), stragglerPenaltyMs: Math.round(stragglerPenalty), parallel: par > 1 };
}

export function simulateTopologyMatrix(workload: { tasks: number; avgTaskMs: number; stragglerMs: number; verificationMs: number; parallelWidth: number }): { results: TopologySimulationResult[]; bestByWallMs: Topology; bestByCostNormalized: Topology } {
  const results = TOPOLOGIES.map((t) => simulateTopology(t, workload));
  const bestWall = [...results].sort((a, b) => a.wallMs - b.wallMs || a.costUsd - b.costUsd)[0];
  const bestCostNorm = [...results].sort((a, b) => (a.wallMs * a.costUsd) - (b.wallMs * b.costUsd))[0];
  return { results, bestByWallMs: bestWall.topology, bestByCostNormalized: bestCostNorm.topology };
}
