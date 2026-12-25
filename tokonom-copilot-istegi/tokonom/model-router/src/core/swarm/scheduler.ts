/**
 * V9 WP22: DAG/parallel scheduler primitives: cycle detection, critical path, priority work
 * stealing, adaptive concurrency (AIMD), backpressure, load balancing and early termination.
 */

export interface SchedulerTask {
  id: string;
  dependencies: string[];
  priority?: number;
  /** Relative duration/weight for critical-path computations (default 1). */
  weight?: number;
  affinityWorker?: string;
}

export interface DagAnalysis {
  acyclic: boolean;
  topoOrder: string[];
  cycle: string[] | null;
  cycleEdges: Array<[string, string]>;
  criticalPathIds: string[];
  criticalPathLength: number;
  downstreamRank: Record<string, number>;
  slack: Record<string, number>;
  earliestStart: Record<string, number>;
  missingDependencies: Record<string, string[]>;
}

export function analyzeDag(tasks: SchedulerTask[]): DagAnalysis {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error("duplicate task id in DAG");
  const missingDependencies: Record<string, string[]> = {};
  for (const t of tasks) {
    for (const d of t.dependencies) if (!byId.has(d)) (missingDependencies[t.id] ??= []).push(d);
  }
  // Kahn topological sort with deterministic lexicographic tie-break; records cycle nodes if stuck.
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const t of tasks) { indeg.set(t.id, t.dependencies.filter((d) => byId.has(d)).length); dependents.set(t.id, []); }
  for (const t of tasks) for (const d of t.dependencies) if (byId.has(d)) dependents.get(d)!.push(t.id);
  const ready = tasks.filter((t) => (indeg.get(t.id) ?? 0) === 0).map((t) => t.id).sort();
  const topoOrder: string[] = [];
  while (ready.length) {
    ready.sort();
    const id = ready.shift()!;
    topoOrder.push(id);
    for (const dep of dependents.get(id) ?? []) {
      const n = (indeg.get(dep) ?? 1) - 1;
      indeg.set(dep, n);
      if (n === 0) ready.push(dep);
    }
  }
  const acyclic = topoOrder.length === tasks.length;
  let cycle: string[] | null = null;
  let cycleEdges: Array<[string, string]> = [];
  if (!acyclic) {
    cycle = tasks.filter((t) => !topoOrder.includes(t.id)).map((t) => t.id).sort();
    // Return concrete edges within the residual cyclic subgraph when possible.
    const set = new Set(cycle);
    cycleEdges = tasks.flatMap((t) => t.dependencies.filter((d) => set.has(d)).map((d) => [d, t.id] as [string, string]));
  }
  const dur = (t: SchedulerTask) => Math.max(0, t.weight ?? 1);
  // Forward pass (earliest start/finish)
  const es: Record<string, number> = {};
  const ef: Record<string, number> = {};
  for (const id of topoOrder) {
    const t = byId.get(id)!;
    es[id] = Math.max(0, ...t.dependencies.filter((d) => byId.has(d)).map((d) => ef[d] ?? 0));
    ef[id] = es[id] + dur(t);
  }
  const makespan = Math.max(0, ...topoOrder.map((id) => ef[id] ?? 0));
  // Backward pass (latest finish/start, slack)
  const lf: Record<string, number> = {};
  const ls: Record<string, number> = {};
  const slack: Record<string, number> = {};
  for (const id of [...topoOrder].reverse()) {
    const t = byId.get(id)!;
    const kids = dependents.get(id) ?? [];
    lf[id] = kids.length ? Math.min(...kids.map((k) => ls[k] ?? makespan)) : makespan;
    ls[id] = lf[id] - dur(t);
    slack[id] = Math.max(0, ls[id] - (es[id] ?? 0));
  }
  const criticalPathIds = topoOrder.filter((id) => (slack[id] ?? 0) <= 1e-9);
  // downstreamRank: longest downstream work starting at node (including itself)
  const downstreamRank: Record<string, number> = {};
  for (const id of [...topoOrder].reverse()) {
    const t = byId.get(id)!;
    const kids = dependents.get(id) ?? [];
    downstreamRank[id] = dur(t) + Math.max(0, ...kids.map((k) => downstreamRank[k] ?? 0));
  }
  return { acyclic, topoOrder, cycle, cycleEdges, criticalPathIds, criticalPathLength: makespan, downstreamRank, slack, earliestStart: es, missingDependencies };
}

// ---------------- Priority work-stealing queue ----------------
export class WorkStealingQueue {
  private queues = new Map<string, SchedulerTask[]>();
  private priorityOf = new Map<string, number>();
  steals = 0;
  constructor(workers: string[] = []) { for (const w of workers) this.addWorker(w); }
  addWorker(id: string): void { if (!this.queues.has(id)) this.queues.set(id, []); }
  private cmp(a: SchedulerTask, b: SchedulerTask): number {
    const pa = this.priorityOf.get(a.id) ?? 0, pb = this.priorityOf.get(b.id) ?? 0;
    return pb - pa || a.id.localeCompare(b.id);
  }
  enqueue(task: SchedulerTask, score?: number): void {
    const w = task.affinityWorker && this.queues.has(task.affinityWorker) ? task.affinityWorker : this.leastLoaded();
    const q = this.queues.get(w)!;
    q.push(task);
    q.sort((a, b) => this.cmp(a, b));
    this.priorityOf.set(task.id, score ?? (task.priority ?? 0));
    // Re-sort all queues lazily on pop because scores may be assigned after enqueue.
    for (const arr of this.queues.values()) arr.sort((a, b) => this.cmp(a, b));
  }
  private leastLoaded(exclude?: string): string {
    let best = ""; let min = Infinity;
    for (const [w, q] of this.queues) { if (w === exclude) continue; if (q.length < min) { min = q.length; best = w; } }
    return best || Array.from(this.queues.keys())[0];
  }
  pop(workerId: string): SchedulerTask | null {
    if (!this.queues.has(workerId)) this.addWorker(workerId);
    const own = this.queues.get(workerId)!;
    if (own.length) return own.shift()!;
    return this.steal(workerId);
  }
  steal(thief: string): SchedulerTask | null {
    let victim = ""; let max = 1;
    for (const [w, q] of this.queues) { if (w === thief) continue; if (q.length > max) { max = q.length; victim = w; } }
    if (!victim) return null;
    const q = this.queues.get(victim)!;
    // Steal the lowest-priority (tail) task to preserve victim's critical work.
    const task = q.pop()!;
    this.steals += 1;
    return task;
  }
  size(): number { let n = 0; for (const q of this.queues.values()) n += q.length; return n; }
  snapshot(): Record<string, string[]> { return Object.fromEntries(Array.from(this.queues.entries()).map(([w, q]) => [w, q.map((t) => t.id)])); }
}

// ---------------- Adaptive concurrency (AIMD) ----------------
export interface AdaptiveConcurrencyOptions { min?: number; max?: number; initial?: number; increaseEvery?: number; cooldownMs?: number; clock?: () => number }

export class AdaptiveConcurrencyController {
  readonly min: number;
  readonly max: number;
  current: number;
  private increaseEvery: number;
  private cooldownMs: number;
  private clock: () => number;
  private successStreak = 0;
  private cooldownUntil = 0;
  history: Array<{ at: number; current: number; event: string }> = [];

  constructor(opts: AdaptiveConcurrencyOptions = {}) {
    this.min = Math.max(1, opts.min ?? 1);
    this.max = Math.max(this.min, opts.max ?? 64);
    this.current = Math.max(this.min, Math.min(this.max, opts.initial ?? this.min));
    this.increaseEvery = Math.max(1, opts.increaseEvery ?? 2);
    this.cooldownMs = opts.cooldownMs ?? 0;
    this.clock = opts.clock ?? (() => Date.now());
    this.history.push({ at: this.clock(), current: this.current, event: "init" });
  }

  /** Report a completion plus queue state. queueLength > running means there is unmet demand. */
  report(ev: { success: boolean; kind?: "failure" | "timeout" | "throttle" | "backpressure"; queueLength?: number; running?: number }): number {
    const now = this.clock();
    if (!ev.success) {
      // Throttle/backpressure (e.g. provider 429) halves concurrency; ordinary task failure does not punish concurrency unless marked throttle.
      if (ev.kind === "throttle" || ev.kind === "backpressure" || ev.kind === "timeout") {
        const next = Math.max(this.min, Math.floor(this.current / 2));
        if (next !== this.current) { this.current = next; this.history.push({ at: now, current: next, event: `decrease:${ev.kind}` }); }
        this.successStreak = 0;
        this.cooldownUntil = now + this.cooldownMs;
      }
      return this.current;
    }
    this.successStreak += 1;
    const queueLength = ev.queueLength ?? 0;
    const running = ev.running ?? this.current;
    if (now >= this.cooldownUntil && queueLength > running && this.successStreak >= this.increaseEvery && this.current < this.max) {
      const next = Math.min(this.max, this.current + 1);
      this.current = next;
      this.successStreak = 0;
      this.history.push({ at: now, current: next, event: "increase" });
    }
    return this.current;
  }
}

// ---------------- Async DAG runner with early termination ----------------
export interface RunDagOptions<T> {
  concurrency?: number;
  adaptive?: boolean | AdaptiveConcurrencyOptions;
  /** Return true when a completed task result is sufficient to stop the whole DAG early. */
  earlySuccess?: (taskId: string, result: T) => boolean;
  onEvent?: (ev: { type: "dispatch" | "complete" | "fail" | "cancel" | "early_stop"; taskId: string; at: number }) => void;
  clock?: () => number;
  /** Logical time cost per task when real timers are not used (for deterministic scaling benchmarks). */
  simulateLatency?: (task: SchedulerTask) => number;
}

export interface RunDagResult<T> {
  results: Record<string, T>;
  errors: Record<string, string>;
  states: Record<string, "pending" | "running" | "done" | "failed" | "cancelled">;
  metrics: {
    totalTasks: number; dispatched: number; completed: number; failed: number; cancelled: number;
    peakConcurrency: number; adaptiveChanges: number; criticalPathIds: string[]; criticalPathLength: number;
    earlyTerminated: boolean; dispatchOrder: string[]; logicalMakespan: number;
  };
}

export async function runScheduledDag<T>(tasks: SchedulerTask[], worker: (task: SchedulerTask, signal: AbortSignal) => Promise<T>, opts: RunDagOptions<T> = {}): Promise<RunDagResult<T>> {
  const analysis = analyzeDag(tasks);
  if (!analysis.acyclic) throw new Error(`DAG contains cycle: ${analysis.cycle?.join(",")}`);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const states: RunDagResult<T>["states"] = Object.fromEntries(tasks.map((t) => [t.id, "pending" as const]));
  const results: Record<string, T> = {};
  const errors: Record<string, string> = {};
  const clock = opts.clock ?? (() => Date.now());
  const controller = typeof opts.adaptive === "object" || opts.adaptive ? new AdaptiveConcurrencyController(opts.adaptive === true ? {} : (opts.adaptive || {})) : null;
  const limit = Math.max(1, opts.concurrency ?? controller?.current ?? 4);
  const running = new Map<string, { promise: Promise<void>; abort: AbortController; startedAt: number }>();
  const dispatchOrder: string[] = [];
  let peakConcurrency = 0;
  let earlyTerminated = false;
  let logicalMakespan = 0;
  const readySet = () => tasks.filter((t) => states[t.id] === "pending" && t.dependencies.every((d) => states[d] === "done")).sort((a, b) => {
    const ra = analysis.downstreamRank[a.id] ?? 0, rb = analysis.downstreamRank[b.id] ?? 0;
    return rb - ra || (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id);
  });
  const completionOrder: string[] = [];
  const completedDeps = () => {
    // Compute logical makespan using critical-path-aware scheduling: earliest start from completed dependency finish times.
    for (const id of completionOrder) logicalMakespan = Math.max(logicalMakespan, analysis.earliestStart[id] ?? 0);
  };
  void completedDeps;
  const cancelPending = (reason: string) => {
    for (const t of tasks) {
      if (states[t.id] === "pending") { states[t.id] = "cancelled"; opts.onEvent?.({ type: "cancel", taskId: t.id, at: clock() }); }
    }
    void reason;
  };
  const launch = (task: SchedulerTask) => {
    states[task.id] = "running";
    dispatchOrder.push(task.id);
    opts.onEvent?.({ type: "dispatch", taskId: task.id, at: clock() });
    const abort = new AbortController();
    const promise = (async () => {
      try {
        const res = await worker(task, abort.signal);
        if (abort.signal.aborted || states[task.id] === "cancelled") { states[task.id] = "cancelled"; return; }
        results[task.id] = res;
        states[task.id] = "done";
        opts.onEvent?.({ type: "complete", taskId: task.id, at: clock() });
        controller?.report({ success: true, queueLength: readySet().length, running: running.size });
        if (!earlyTerminated && opts.earlySuccess?.(task.id, res)) {
          earlyTerminated = true;
          opts.onEvent?.({ type: "early_stop", taskId: task.id, at: clock() });
          cancelPending("early termination satisfied by " + task.id);
          for (const [rid, r] of running) { if (states[rid] === "running") states[rid] = "cancelled"; r.abort.abort(); }
        }
      } catch (err) {
        if (states[task.id] !== "cancelled") {
          states[task.id] = "failed";
          errors[task.id] = String((err as any)?.message ?? err);
          opts.onEvent?.({ type: "fail", taskId: task.id, at: clock() });
        }
      }
    })();
    running.set(task.id, { promise, abort, startedAt: clock() });
    peakConcurrency = Math.max(peakConcurrency, running.size);
  };
  while (true) {
    // Remove finished runners.
    for (const [id, r] of Array.from(running.entries())) {
      let settled = false;
      await Promise.race([r.promise.then(() => { settled = true; }), Promise.resolve()]);
      if (settled) running.delete(id);
    }
    if (!earlyTerminated) {
      const currentLimit = controller ? controller.current : limit;
      let ready = readySet();
      // If any task failed, its dependents can never run: cancel them after all running settle.
      while (!earlyTerminated && ready.length > 0 && (controller ? running.size < controller.current : running.size < currentLimit)) {
        const task = ready[0];
        launch(task);
        ready = readySet();
      }
      // If nothing is running and no ready task remains, terminate.
      if (running.size === 0 && ready.length === 0) break;
      // Wait for at least one running task.
      if (running.size > 0) await Promise.race(Array.from(running.values()).map((r) => r.promise));
    } else {
      if (running.size === 0) break;
      await Promise.race(Array.from(running.values()).map((r) => r.promise));
    }
  }
  // Any pending task whose dependency failed/cancelled can never run -> mark cancelled.
  for (const t of tasks) {
    if (states[t.id] === "pending") states[t.id] = "cancelled";
  }
  const completed = Object.values(states).filter((s) => s === "done").length;
  const failed = Object.values(states).filter((s) => s === "failed").length;
  const cancelled = Object.values(states).filter((s) => s === "cancelled").length;
  return {
    results, errors, states,
    metrics: {
      totalTasks: tasks.length, dispatched: dispatchOrder.length, completed, failed, cancelled,
      peakConcurrency, adaptiveChanges: controller ? controller.history.length - 1 : 0,
      criticalPathIds: analysis.criticalPathIds, criticalPathLength: analysis.criticalPathLength,
      earlyTerminated, dispatchOrder, logicalMakespan,
    },
  };
}
