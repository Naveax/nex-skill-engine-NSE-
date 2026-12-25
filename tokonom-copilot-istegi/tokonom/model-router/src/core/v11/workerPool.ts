/**
 * V11 WP388/WP389: persistent free worker pool lifecycle + adaptive prewarm policy.
 * Safety invariants: task-bound sessions; cross-task reuse is refused unless the backend explicitly
 * supports verified context reset; reuse is only allowed for same-task continuation where prior
 * context is intentional. If reuse gives no measured benefit or reset is unavailable, sessions are
 * terminated and recreated cleanly. Production router is untouched; flags default OFF.
 */
export type WorkerLifecycle = "CREATED" | "WARMING" | "READY" | "RESERVED" | "EXECUTING" | "VERIFYING" | "RESETTING" | "QUARANTINED" | "TERMINATED";

export interface PoolWorker {
  id: string;
  sessionID: string;
  state: WorkerLifecycle;
  taskId: string | null;
  model: string;
  workspace: string;
  createdAt: number;
  stateHistory: Array<{ at: number; from: WorkerLifecycle | null; to: WorkerLifecycle; reason: string }>;
  turns: number;
  reuseCount: number;
  lastError?: string;
}

export interface PoolBackend {
  create(input: { model: string; workspace: string; title: string }): Promise<{ sessionID: string }>;
  prompt(sessionID: string, text: string, opts?: { continuation?: boolean }): Promise<{ ok: boolean; error?: string }>;
  verify?(sessionID: string, taskId: string): Promise<{ ok: boolean; detail?: string }>;
  delete(sessionID: string): Promise<void>;
  /** True only if backend can fully clear conversation/instructions/tool state for safe cross-task reuse. */
  supportsVerifiedReset(): boolean;
  resetContext?(sessionID: string): Promise<void>;
}

export interface WorkerPoolOptions {
  backend: PoolBackend;
  model: string;
  maxWarm?: number;
  /** Allow same-task continuation reuse (default true). Cross-task reuse requires backend verified reset. */
  allowSameTaskReuse?: boolean;
  now?: () => number;
}

export interface PoolMetrics {
  created: number;
  terminated: number;
  reusedWithinTask: number;
  freshSessions: number;
  crossTaskReuseBlocked: number;
  resets: number;
  quarantined: number;
  prewarmed: number;
  prewarmDiscarded: number;
  active: number;
  ready: number;
}

export class PersistentWorkerPool {
  private workers = new Map<string, PoolWorker>();
  private ready: string[] = [];
  private counter = 0;
  readonly metrics: PoolMetrics = { created: 0, terminated: 0, reusedWithinTask: 0, freshSessions: 0, crossTaskReuseBlocked: 0, resets: 0, quarantined: 0, prewarmed: 0, prewarmDiscarded: 0, active: 0, ready: 0 };
  private backend: PoolBackend;
  private model: string;
  private maxWarm: number;
  private allowSameTaskReuse: boolean;
  private now: () => number;

  constructor(opts: WorkerPoolOptions) {
    this.backend = opts.backend;
    this.model = opts.model;
    this.maxWarm = Math.max(0, opts.maxWarm ?? 0);
    this.allowSameTaskReuse = opts.allowSameTaskReuse ?? true;
    this.now = opts.now ?? Date.now;
  }

  private transition(w: PoolWorker, to: WorkerLifecycle, reason: string): void {
    const from = w.state;
    if (from === to) return;
    w.state = to;
    w.stateHistory.push({ at: this.now(), from, to, reason });
    this.refreshCounters();
  }
  private refreshCounters(): void {
    const ws = Array.from(this.workers.values());
    this.metrics.active = ws.filter((w) => ["CREATED", "WARMING", "READY", "RESERVED", "EXECUTING", "VERIFYING", "RESETTING"].includes(w.state)).length;
    this.metrics.ready = ws.filter((w) => w.state === "READY").length;
  }
  private newId(): string { return `v11w_${++this.counter}_${Date.now().toString(36)}`; }

  async createWorker(input: { workspace: string; taskId?: string | null; prewarm?: boolean }): Promise<PoolWorker> {
    const id = this.newId();
    const worker: PoolWorker = { id, sessionID: "", state: "CREATED", taskId: input.taskId ?? null, model: this.model, workspace: input.workspace, createdAt: this.now(), stateHistory: [{ at: this.now(), from: null, to: "CREATED", reason: input.prewarm ? "prewarm-created" : "task-created" }], turns: 0, reuseCount: 0 };
    this.workers.set(id, worker);
    this.transition(worker, "WARMING", "creating backend session");
    try {
      const res = await this.backend.create({ model: this.model, workspace: input.workspace, title: `v11:${id}:${input.taskId ?? "prewarm"}` });
      worker.sessionID = res.sessionID;
      this.metrics.created++;
      if (input.prewarm) { this.metrics.prewarmed++; worker.stateHistory.push({ at: this.now(), from: "WARMING", to: "READY", reason: "prewarmed idle; cold session" }); worker.state = "READY"; this.ready.push(id); this.refreshCounters(); }
      else this.transition(worker, "READY", "session created");
      return worker;
    } catch (e: any) {
      worker.lastError = String(e?.message ?? e);
      this.transition(worker, "QUARANTINED", `create failed: ${worker.lastError}`);
      throw e;
    }
  }

  /** Acquire a worker for a task: same-task reuse when safe; cross-task only with verified reset, else fresh creation. */
  async acquire(taskId: string, workspace: string): Promise<{ worker: PoolWorker; reused: boolean; reason: string }> {
    // Same-task continuation reuse: find an existing non-terminated worker bound to this task in READY state.
    if (this.allowSameTaskReuse) {
      const existing = Array.from(this.workers.values()).find((w) => w.taskId === taskId && w.state === "READY" && w.turns > 0);
      if (existing) {
        this.transition(existing, "RESERVED", `same-task continuation reuse for ${taskId}`);
        existing.reuseCount++;
        this.metrics.reusedWithinTask++;
        return { worker: existing, reused: true, reason: "same-task continuation: prior context is intentional" };
      }
    }
    // Prewarmed idle worker is unbound; binding it to a new task would leave no history (cold session), so it is safe.
    while (this.ready.length) {
      const wid = this.ready.shift()!;
      const w = this.workers.get(wid);
      if (!w || w.state !== "READY") continue;
      if (w.taskId !== null && w.taskId !== taskId) {
        // Cross-task reuse attempted: refuse unless verified reset is supported.
        if (!this.backend.supportsVerifiedReset()) {
          this.metrics.crossTaskReuseBlocked++;
          await this.recycle(w, "cross-task reuse blocked: backend lacks verified context reset");
          continue;
        }
        this.transition(w, "RESETTING", "cross-task verified reset");
        await this.backend.resetContext!(w.sessionID);
        this.metrics.resets++;
        w.taskId = taskId; w.turns = 0; w.reuseCount++;
        this.transition(w, "READY", "reset verified");
        this.transition(w, "RESERVED", `reserved for ${taskId} after verified reset`);
        this.metrics.reusedWithinTask++;
        return { worker: w, reused: true, reason: "cross-task reuse after verified reset" };
      }
      w.taskId = taskId;
      this.transition(w, "RESERVED", `prewarmed cold session bound to ${taskId}`);
      return { worker: w, reused: false, reason: "prewarmed cold session (no prior task context)" };
    }
    this.metrics.freshSessions++;
    const w = await this.createWorker({ workspace, taskId });
    this.transition(w, "RESERVED", `reserved for ${taskId}`);
    return { worker: w, reused: false, reason: "fresh session created (createSession latency is low; prompt admission dominates)" };
  }

  async promptAndVerify(worker: PoolWorker, taskId: string, text: string, opts: { continuation?: boolean; verify?: boolean } = {}): Promise<{ ok: boolean; verified: boolean; error?: string }> {
    if (worker.taskId !== taskId) throw new Error(`task contamination guard: worker bound to ${worker.taskId}, requested ${taskId}`);
    this.transition(worker, "EXECUTING", `prompt for ${taskId}`);
    const res = await this.backend.prompt(worker.sessionID, text, { continuation: opts.continuation ?? worker.turns > 0 });
    worker.turns++;
    if (!res.ok) {
      worker.lastError = res.error;
      this.transition(worker, "QUARANTINED", `prompt failed: ${res.error ?? "unknown"}`);
      this.metrics.quarantined++;
      return { ok: false, verified: false, error: res.error };
    }
    let verified = true;
    if (opts.verify && this.backend.verify) {
      this.transition(worker, "VERIFYING", "independent verification");
      const v = await this.backend.verify(worker.sessionID, taskId);
      verified = v.ok;
      if (!v.ok) { worker.lastError = v.detail ?? "verify_failed"; this.transition(worker, "QUARANTINED", `verify failed: ${worker.lastError}`); this.metrics.quarantined++; return { ok: true, verified: false, error: worker.lastError }; }
    }
    this.transition(worker, "READY", "execution completed; ready for same-task continuation or recycle");
    if (this.ready.includes(worker.id)) this.ready = this.ready.filter((x) => x !== worker.id);
    this.ready.push(worker.id);
    return { ok: true, verified };
  }

  /** Recycle worker after a task: terminate and clean; no cross-task context carried. */
  async recycle(worker: PoolWorker, reason = "task complete"): Promise<void> {
    if (worker.state === "TERMINATED") return;
    this.ready = this.ready.filter((x) => x !== worker.id);
    this.transition(worker, "RESETTING", reason);
    try { await this.backend.delete(worker.sessionID); } catch { /* backend cleanup best effort */ }
    this.transition(worker, "TERMINATED", "session deleted; no context retained");
    this.metrics.terminated++;
    if (this.workers.has(worker.id)) this.workers.delete(worker.id);
    this.refreshCounters();
  }

  async finishTask(taskId: string, opts: { keepReadyForRepair?: boolean; reason?: string } = {}): Promise<{ kept: number; terminated: number }> {
    const ws = Array.from(this.workers.values()).filter((w) => w.taskId === taskId && w.state !== "TERMINATED");
    let kept = 0, terminated = 0;
    for (const w of ws) {
      if (opts.keepReadyForRepair && w.state === "READY") { kept++; continue; }
      await this.recycle(w, opts.reason ?? "task finished");
      terminated++;
    }
    return { kept, terminated };
  }

  async quarantine(workerId: string, reason: string): Promise<void> {
    const w = this.workers.get(workerId);
    if (!w) return;
    this.ready = this.ready.filter((x) => x !== workerId);
    this.transition(w, "QUARANTINED", reason);
    this.metrics.quarantined++;
    await this.recycle(w, `quarantine cleanup: ${reason}`);
  }

  list(): PoolWorker[] { return Array.from(this.workers.values()); }
  snapshot(): { metrics: PoolMetrics; workers: Array<{ id: string; state: WorkerLifecycle; taskId: string | null; sessionID: string; turns: number; reuseCount: number }> } {
    this.refreshCounters();
    return { metrics: { ...this.metrics }, workers: this.list().map((w) => ({ id: w.id, state: w.state, taskId: w.taskId, sessionID: w.sessionID, turns: w.turns, reuseCount: w.reuseCount })) };
  }
}

export interface PrewarmInput {
  createP50Ms: number;
  createP95Ms: number;
  promptAdmissionP50Ms: number;
  promptAdmissionP95Ms: number;
  expectedTasksNextWindow: number;
  consentCapacityHeadroom: boolean;
  idleTtlMs?: number;
}
export interface PrewarmDecision {
  prewarm: boolean;
  count: number;
  expectedLatencySavedMsPerTask: number;
  reason: string;
  measuredCreateMs: number;
  measuredAdmissionMs: number;
}
/**
 * WP389 adaptive prewarm policy. Measured V11 data shows createSession is ~8-60ms (p95 <= ~0.76s at
 * c=128) while prompt admission is ~1s/session; pre-creating cold sessions therefore saves almost
 * no first-prompt latency and consumes memory. Prewarm only when create latency is a significant
 * fraction of admission latency and headroom is explicitly permitted.
 */
export function decidePrewarm(input: PrewarmInput): PrewarmDecision {
  const saved = Math.max(0, input.createP50Ms);
  const ratio = input.promptAdmissionP50Ms > 0 ? input.createP50Ms / input.promptAdmissionP50Ms : 0;
  if (!input.consentCapacityHeadroom) return { prewarm: false, count: 0, expectedLatencySavedMsPerTask: saved, reason: "no permitted capacity headroom; keep zero idle sessions", measuredCreateMs: input.createP50Ms, measuredAdmissionMs: input.promptAdmissionP50Ms };
  if (input.promptAdmissionP50Ms <= 0 || ratio < 0.25) return { prewarm: false, count: 0, expectedLatencySavedMsPerTask: saved, reason: `create latency is only ${(ratio * 100).toFixed(1)}% of prompt admission latency; prewarming cold sessions saves negligible first-prompt time and holds memory`, measuredCreateMs: input.createP50Ms, measuredAdmissionMs: input.promptAdmissionP50Ms };
  const count = Math.max(0, Math.min(8, Math.floor(input.expectedTasksNextWindow)));
  return { prewarm: count > 0, count, expectedLatencySavedMsPerTask: saved, reason: `create latency is ${(ratio * 100).toFixed(1)}% of admission latency; prewarm ${count} cold sessions within permitted headroom`, measuredCreateMs: input.createP50Ms, measuredAdmissionMs: input.promptAdmissionP50Ms };
}

/** Analyze real reuse-vs-fresh probe data; conservative adoption only if reuse provides measured net benefit and isolation is proven. */
export function decideReusePolicy(input: { sameTaskReusePromptP50Ms: number; firstPromptP50Ms: number; crossTaskContaminationObserved: boolean; verifiedResetAvailable: boolean; freshSuccessRate?: number; reuseSuccessRate?: number }): { enableSameTaskContinuation: boolean; enableCrossTaskReuse: boolean; reason: string; observedSpeedup: number | null } {
  const speedup = input.firstPromptP50Ms > 0 ? Number((input.firstPromptP50Ms / Math.max(1, input.sameTaskReusePromptP50Ms)).toFixed(2)) : null;
  const qualityOk = input.freshSuccessRate === undefined || input.reuseSuccessRate === undefined || input.reuseSuccessRate >= input.freshSuccessRate;
  const sameTask = speedup !== null && speedup >= 1.5 && qualityOk;
  const crossTask = sameTask && input.verifiedResetAvailable && !input.crossTaskContaminationObserved;
  return {
    enableSameTaskContinuation: sameTask,
    enableCrossTaskReuse: crossTask,
    observedSpeedup: speedup,
    reason: crossTask
      ? `same-task speedup ${speedup}x and verified reset available; cross-task reuse permitted only with verified reset`
      : input.crossTaskContaminationObserved
        ? `same-task continuation speedup ${speedup}x supported, but cross-task reuse carries context contamination and backend reset is ${input.verifiedResetAvailable ? "available only after explicit verification" : "unavailable"}; disable cross-task reuse`
        : `reuse does not show sufficient measured benefit (speedup=${speedup}) or quality is worse; keep fresh sessions`,
  };
}
