/**
 * V10 predictive/speculative + critical-path + hedged/adaptive-timeout + progress-aware execution
 * (WP111-WP128). Deterministic planning primitives; caller performs real calls with guards.
 */

export interface ExecutionTask { id: string; durationMs: number; deps: string[]; value?: number; costUsd?: number }
export interface CriticalPathResult { order: string[]; criticalPath: string[]; totalDurationMs: number; earliestStart: Record<string, number>; earliestFinish: Record<string, number>; slackMs: Record<string, number>; parallelizableBatches: string[][] }

export function computeCriticalPath(tasks: ExecutionTask[]): CriticalPathResult {
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) throw new Error("duplicate task id");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    if (!(t.durationMs >= 0)) throw new Error(`negative duration for ${t.id}`);
    for (const d of t.deps) if (!byId.has(d)) throw new Error(`unknown dependency ${d} for ${t.id}`);
  }
  // Kahn topological order
  const indeg = new Map(tasks.map((t) => [t.id, t.deps.length]));
  const adj = new Map<string, string[]>(tasks.map((t) => [t.id, []]));
  for (const t of tasks) for (const d of t.deps) adj.get(d)!.push(t.id);
  const order: string[] = [];
  const q = tasks.filter((t) => t.deps.length === 0).map((t) => t.id).sort();
  while (q.length) {
    const id = q.shift()!;
    order.push(id);
    for (const n of adj.get(id)!) { indeg.set(n, indeg.get(n)! - 1); if (indeg.get(n) === 0) { q.push(n); q.sort(); } }
  }
  if (order.length !== tasks.length) throw new Error("cycle detected in task DAG");
  const earliestStart: Record<string, number> = {}; const earliestFinish: Record<string, number> = {};
  for (const id of order) {
    const t = byId.get(id)!;
    const st = t.deps.reduce((m, d) => Math.max(m, earliestFinish[d] ?? 0), 0);
    earliestStart[id] = st; earliestFinish[id] = st + t.durationMs;
  }
  const total = Math.max(0, ...Object.values(earliestFinish));
  // Latest finish by reverse pass for slack.
  const latestFinish: Record<string, number> = {};
  for (const id of [...order].reverse()) {
    const t = byId.get(id)!;
    const children = adj.get(id)!;
    latestFinish[id] = children.length ? Math.min(...children.map((c) => (latestFinish[c] ?? total) - (byId.get(c)?.durationMs ?? 0))) : total;
  }
  const slackMs: Record<string, number> = {};
  for (const id of order) slackMs[id] = Math.max(0, latestFinish[id] - earliestFinish[id]);
  // Reconstruct one critical path via predecessors with zero slack.
  const critical = tasks.filter((t) => slackMs[t.id] <= 1e-9).map((t) => t.id);
  // Critical path sequence: follow dependencies/children with zero slack.
  const critSet = new Set(critical);
  const startCrit = critical.find((id) => (byId.get(id)!.deps.filter((d) => critSet.has(d)).length === 0));
  const criticalPath: string[] = [];
  if (startCrit) {
    let cur: string | undefined = startCrit;
    while (cur) { criticalPath.push(cur); const next: string | undefined = adj.get(cur)!.find((c) => critSet.has(c)); cur = next; }
  }
  // Parallelizable batches by earliest start time.
  const byStart = new Map<number, string[]>();
  for (const id of order) { const s = earliestStart[id]; byStart.set(s, [...(byStart.get(s) ?? []), id]); }
  const batches = Array.from(byStart.entries()).sort((a, b) => a[0] - b[0]).map(([, ids]) => ids.sort());
  return { order, criticalPath, totalDurationMs: total, earliestStart, earliestFinish, slackMs, parallelizableBatches: batches };
}

export interface SpeculationInput { predictedSuccess: number; verifiedValueUsd: number; estimatedCostUsd: number; budgetRemainingUsd: number; maxSpeculations: number; speculationsUsed: number; freeAlternativeAvailable?: boolean }
export interface SpeculationDecision { speculate: boolean; expectedValueUsd: number; reason: string; mode: "free_parallel" | "paid_hedge" | "none" }

/** Speculate only when expected value exceeds cost and budget/max-speculation guards permit; free alternative preferred. */
export function decideSpeculation(input: SpeculationInput): SpeculationDecision {
  const p = Math.max(0, Math.min(1, input.predictedSuccess));
  const expectedValue = Number((p * input.verifiedValueUsd - input.estimatedCostUsd).toFixed(6));
  if (input.speculationsUsed >= input.maxSpeculations) return { speculate: false, expectedValueUsd: expectedValue, reason: "max speculations reached", mode: "none" };
  if (input.freeAlternativeAvailable) return { speculate: true, expectedValueUsd: expectedValue, reason: "free alternative available: speculative free candidate avoids paid latency/cost risk", mode: "free_parallel" };
  if (input.estimatedCostUsd > input.budgetRemainingUsd) return { speculate: false, expectedValueUsd: expectedValue, reason: "speculation would exceed remaining budget", mode: "none" };
  if (p < 0.55) return { speculate: false, expectedValueUsd: expectedValue, reason: "low predicted success probability; speculation not justified", mode: "none" };
  if (expectedValue <= 0) return { speculate: false, expectedValueUsd: expectedValue, reason: "negative expected value after cost", mode: "none" };
  return { speculate: true, expectedValueUsd: expectedValue, reason: "positive expected value within budget/speculation guards", mode: "paid_hedge" };
}

/** Predictive execution ordering of ready tasks by value/cost ratio then critical-path duration. */
export function predictiveOrder(readyTasks: ExecutionTask[], opts: { remainingMs?: number } = {}): ExecutionTask[] {
  return [...readyTasks].sort((a, b) => {
    const va = (a.value ?? 1) / Math.max(1, a.costUsd ?? 0.001) / Math.max(1, a.durationMs);
    const vb = (b.value ?? 1) / Math.max(1, b.costUsd ?? 0.001) / Math.max(1, b.durationMs);
    if (vb !== va) return vb - va;
    if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
    return a.id.localeCompare(b.id);
  });
}

export interface HedgeInput { estimatedMs: number; p95Ms: number; deadlineMs: number; maxHedged?: number; freeAlternativeAvailable: boolean; allowPaidHedge?: boolean; paidHedgeCostUsd?: number; budgetRemainingUsd?: number }
export interface HedgePlan { hedge: boolean; delayMs: number; cancelOnFirstVerified: true; racers: number; mode: "none" | "free_hedge" | "paid_hedge"; reason: string }
/** Hedged request planning: only fire backup when tail risk threatens deadline; cancel loser on first verified. */
export function planHedge(input: HedgeInput): HedgePlan {
  const maxHedged = Math.max(1, input.maxHedged ?? 2);
  const risk = input.p95Ms > input.deadlineMs || input.estimatedMs * 1.5 > input.deadlineMs;
  if (!risk) return { hedge: false, delayMs: 0, cancelOnFirstVerified: true, racers: 1, mode: "none", reason: "deadline is safely above tail latency; no hedge" };
  if (input.freeAlternativeAvailable) {
    const delayMs = Math.max(0, Math.round(input.deadlineMs * 0.35));
    return { hedge: true, delayMs, cancelOnFirstVerified: true, racers: Math.min(2, maxHedged), mode: "free_hedge", reason: "tail risk threatens deadline; launch free hedge after delay; cancel loser on first verified" };
  }
  if (!input.allowPaidHedge) return { hedge: false, delayMs: 0, cancelOnFirstVerified: true, racers: 1, mode: "none", reason: "tail risk exists but no free alternative and paid hedge not allowed" };
  if ((input.paidHedgeCostUsd ?? 0) > (input.budgetRemainingUsd ?? 0)) return { hedge: false, delayMs: 0, cancelOnFirstVerified: true, racers: 1, mode: "none", reason: "paid hedge would exceed budget" };
  return { hedge: true, delayMs: Math.max(0, Math.round(input.estimatedMs * 0.8)), cancelOnFirstVerified: true, racers: Math.min(2, maxHedged), mode: "paid_hedge", reason: "tail risk + explicit paid hedge budget guard; cancel loser on first verified" };
}

export interface DurationSample { durationMs: number; success: boolean }
/** Adaptive timeout from historical successful durations at a target percentile with clamps. */
export function adaptiveTimeout(history: DurationSample[], opts: { targetSuccessRate?: number; minMs?: number; maxMs?: number; fallbackMs?: number } = {}): { timeoutMs: number; reason: string; samples: number } {
  const minMs = opts.minMs ?? 5000; const maxMs = opts.maxMs ?? 180000; const fallback = opts.fallbackMs ?? 30000;
  const successes = history.filter((h) => h.success).map((h) => h.durationMs).sort((a, b) => a - b);
  if (successes.length < 5) return { timeoutMs: Math.min(maxMs, Math.max(minMs, fallback)), reason: "insufficient history (<5 samples); using bounded fallback", samples: successes.length };
  const q = Math.min(0.99, Math.max(0.5, opts.targetSuccessRate ?? 0.9));
  const idx = Math.min(successes.length - 1, Math.ceil(q * successes.length) - 1);
  const t = Math.min(maxMs, Math.max(minMs, Math.round(successes[idx] * 1.2 + 1000)));
  return { timeoutMs: t, reason: `quantile ${q} of ${successes.length} successful durations * 1.2 + 1s, clamped [${minMs},${maxMs}]`, samples: successes.length };
}

export interface ProgressEvent { at: number; kind: "start" | "first_token" | "token" | "tool" | "idle" | "message" }
export interface ProgressEvaluation { action: "continue" | "extend" | "cancel"; deadlineAt: number; idleMs: number; progressEvents: number; reason: string }
/** Progress-aware execution monitor (event-driven checks; no busy waiting/polling inside). */
export class ProgressMonitor {
  private events: ProgressEvent[] = [];
  private startAt: number;
  private deadlineAt: number;
  constructor(private opts: { startedAt: number; initialTimeoutMs: number; idleTimeoutMs?: number; maxTimeoutMs?: number }) {
    this.startAt = opts.startedAt;
    this.deadlineAt = opts.startedAt + opts.initialTimeoutMs;
  }
  record(ev: ProgressEvent): void { this.events.push(ev); }
  evaluate(now: number): ProgressEvaluation {
    const lastProgressAt = this.events.length ? Math.max(...this.events.map((e) => e.at)) : this.startAt;
    const idleMs = Math.max(0, now - lastProgressAt);
    const idleTimeout = this.opts.idleTimeoutMs ?? 15000;
    const maxTimeout = this.opts.maxTimeoutMs ?? this.opts.initialTimeoutMs * 3;
    const progressCount = this.events.filter((e) => e.kind !== "idle").length;
    if (now >= this.startAt + maxTimeout) return { action: "cancel", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "hard max timeout reached" };
    if (idleMs >= idleTimeout && progressCount > 0) {
      // Progress observed earlier but stalled: extend once only if still below hard max.
      if (this.deadlineAt < now + idleTimeout && now + idleTimeout <= this.startAt + maxTimeout) {
        this.deadlineAt = Math.min(this.startAt + maxTimeout, now + idleTimeout);
        return { action: "extend", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "progress seen earlier; extended deadline within hard max timeout" };
      }
      return { action: "cancel", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "idle past idle timeout with progress stall" };
    }
    if (now >= this.deadlineAt) {
      if (progressCount >= 3 && now < this.startAt + maxTimeout) {
        this.deadlineAt = Math.min(this.startAt + maxTimeout, now + Math.max(5000, Math.round((this.deadlineAt - this.startAt) * 0.25)));
        return { action: "extend", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "active progress at deadline; bounded extension" };
      }
      return { action: "cancel", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "deadline reached without sufficient progress" };
    }
    return { action: "continue", deadlineAt: this.deadlineAt, idleMs, progressEvents: progressCount, reason: "within deadline and progressing/idle below threshold" };
  }
  recordedEvents(): ProgressEvent[] { return [...this.events]; }
}
