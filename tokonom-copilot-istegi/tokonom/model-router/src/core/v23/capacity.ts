/**
 * V26 WP1046-WP1057: deterministic client-side NEX capacity/queue/timeout/retry/circuit-breaker planner.
 * Composes over existing sidecar/gateway; does not replace the sidecar or controller. No browser calls here.
 */
export interface QueueTaskInput { id: string; priority?: number; submittedAt?: number; deadlineAt?: number | null; idempotencyKey?: string | null; providerHint?: string | null; sessionKey?: string | null }
export interface QueueTask extends QueueTaskInput { priority: number; submittedAt: number; deadlineAt: number | null; seq: number; effectivePriority?: number }
export interface CapacityGovernorOptions { maxConcurrent?: number; maxQueue?: number; agingMs?: number; agingBoostPerStep?: number; now?: () => number; resourceBudget?: { maxRssMb?: number | null; currentRssMb?: (() => number) | null } | null }
export interface SubmitResult { accepted: boolean; id: string; duplicate?: boolean; reason?: string; queueLength: number; active: number }

export class NexCapacityGovernor {
  readonly maxConcurrent: number; readonly maxQueue: number; readonly agingMs: number; readonly agingBoostPerStep: number;
  private readonly now: () => number; private queue: QueueTask[] = []; private active = new Map<string, { task: QueueTask; startedAt: number; firstResponseAt: number | null }>(); private seq = 0;
  private idempotency = new Map<string, string>(); private completed = 0; private failed = 0; private rejected = 0; private cancelled = 0; private totalWaitMs = 0; private totalRunMs = 0; private maxObservedQueue = 0; private latencies: number[] = [];
  private readonly resourceBudget: CapacityGovernorOptions["resourceBudget"];
  constructor(opts: CapacityGovernorOptions = {}) { this.maxConcurrent = Math.max(1, Math.min(64, opts.maxConcurrent ?? 4)); this.maxQueue = Math.max(1, Math.min(1000, opts.maxQueue ?? 32)); this.agingMs = Math.max(10, opts.agingMs ?? 1000); this.agingBoostPerStep = opts.agingBoostPerStep ?? 0.5; this.now = opts.now ?? Date.now; this.resourceBudget = opts.resourceBudget ?? null; }
  private resourcePressure(): string | null { const b = this.resourceBudget; if (!b || !b.maxRssMb || !b.currentRssMb) return null; try { const rss = b.currentRssMb(); if (rss > b.maxRssMb) return `rss_backpressure_${rss}mb_gt_${b.maxRssMb}mb`; } catch {} return null; }
  submit(input: QueueTaskInput): SubmitResult {
    if (!input || typeof input.id !== "string" || !input.id) return { accepted: false, id: "", reason: "invalid_id", queueLength: this.queue.length, active: this.active.size };
    if (this.active.has(input.id) || this.queue.some((q) => q.id === input.id)) return { accepted: false, id: input.id, duplicate: true, reason: "duplicate_id", queueLength: this.queue.length, active: this.active.size };
    if (input.idempotencyKey) { const prev = this.idempotency.get(input.idempotencyKey); if (prev) return { accepted: false, id: input.id, duplicate: true, reason: `idempotent_duplicate_of:${prev}`, queueLength: this.queue.length, active: this.active.size }; }
    const pressure = this.resourcePressure(); if (pressure) { this.rejected++; return { accepted: false, id: input.id, reason: pressure, queueLength: this.queue.length, active: this.active.size }; }
    if (this.queue.length >= this.maxQueue) { this.rejected++; return { accepted: false, id: input.id, reason: "backlog_limit_backpressure", queueLength: this.queue.length, active: this.active.size }; }
    const t = input.submittedAt ?? this.now();
    this.queue.push({ ...input, priority: Math.max(0, Math.min(9, input.priority ?? 5)), submittedAt: t, deadlineAt: input.deadlineAt ?? null, seq: ++this.seq });
    this.maxObservedQueue = Math.max(this.maxObservedQueue, this.queue.length);
    if (input.idempotencyKey) this.idempotency.set(input.idempotencyKey, input.id);
    return { accepted: true, id: input.id, queueLength: this.queue.length, active: this.active.size };
  }
  /** Pick the next task to run: priority + aging boost (anti-starvation), deadline urgency; deterministic FIFO tie-break. */
  private rank(task: QueueTask, now: number): number { const waited = Math.max(0, now - task.submittedAt); const aging = Math.floor(waited / this.agingMs) * this.agingBoostPerStep; const deadlineBoost = task.deadlineAt !== null ? (task.deadlineAt - now <= this.agingMs ? 5 : 0) : 0; return task.priority + aging + deadlineBoost; }
  nextTask(now = this.now()): QueueTask | null {
    if (this.active.size >= this.maxConcurrent || this.queue.length === 0) return null;
    if (this.resourcePressure()) return null;
    let best = 0; let bestScore = -Infinity;
    for (let i = 0; i < this.queue.length; i++) { const t = this.queue[i]!; t.effectivePriority = this.rank(t, now); const score = t.effectivePriority; if (score > bestScore || (score === bestScore && t.seq < this.queue[best]!.seq)) { bestScore = score; best = i; } }
    const [task] = this.queue.splice(best, 1); if (!task) return null;
    this.active.set(task.id, { task, startedAt: now, firstResponseAt: null }); this.totalWaitMs += Math.max(0, now - task.submittedAt);
    return task;
  }
  markFirstResponse(id: string, now = this.now()): boolean { const a = this.active.get(id); if (!a) return false; if (a.firstResponseAt === null) a.firstResponseAt = now; return true; }
  complete(id: string, outcome: { ok: boolean; now?: number }): boolean { const a = this.active.get(id); if (!a) return false; const now = outcome.now ?? this.now(); const dur = Math.max(0, now - a.startedAt); this.latencies.push(dur); this.totalRunMs += dur; this.active.delete(id); if (outcome.ok) this.completed++; else this.failed++; return true; }
  cancel(id: string, opts: { all?: boolean; confirm?: string } = {}): { cancelled: number; reason?: string } {
    if (opts.all) { if (opts.confirm !== "CANCEL_ALL") return { cancelled: 0, reason: "cancel_all_requires_explicit_confirmation" }; const n = this.queue.length; this.queue = []; this.cancelled += n; return { cancelled: n }; }
    const qIdx = this.queue.findIndex((t) => t.id === id); if (qIdx >= 0) { this.queue.splice(qIdx, 1); this.cancelled++; return { cancelled: 1 }; }
    if (this.active.delete(id)) { this.cancelled++; return { cancelled: 1 }; }
    return { cancelled: 0, reason: "task_not_found_no_cancel_all_fallback" };
  }
  snapshot(now = this.now()) {
    const p95 = this.latencies.length ? [...this.latencies].sort((a, b) => a - b)[Math.min(this.latencies.length - 1, Math.floor(this.latencies.length * 0.95))]! : null;
    return { pending: this.queue.length, active: this.active.size, maxConcurrent: this.maxConcurrent, maxQueue: this.maxQueue, maxObservedQueue: this.maxObservedQueue, completed: this.completed, failed: this.failed, rejected: this.rejected, cancelled: this.cancelled, avgWaitMs: this.completed + this.failed > 0 ? Math.round(this.totalWaitMs / (this.completed + this.failed)) : null, avgRunMs: this.latencies.length ? Math.round(this.totalRunMs / this.latencies.length) : null, p95RunMs: p95, backpressureActive: this.queue.length >= this.maxQueue || this.resourcePressure() !== null, queue: this.queue.map((t) => ({ id: t.id, priority: t.priority, effectivePriority: t.effectivePriority ?? this.rank(t, now), submittedAt: t.submittedAt, deadlineAt: t.deadlineAt })) };
  }
}
export function classifyTimeout(elapsedMs: number, input: { admissionTimeoutMs?: number; firstResponseTimeoutMs?: number; completionTimeoutMs?: number; disconnected?: boolean }): { timeoutClass: "admission_timeout" | "first_response_timeout" | "completion_timeout" | "disconnect" | "none"; bounded: boolean } {
  if (input.disconnected) return { timeoutClass: "disconnect", bounded: true };
  if (input.admissionTimeoutMs !== undefined && elapsedMs >= input.admissionTimeoutMs) return { timeoutClass: "admission_timeout", bounded: true };
  if (input.firstResponseTimeoutMs !== undefined && elapsedMs >= input.firstResponseTimeoutMs && (input.completionTimeoutMs === undefined || elapsedMs < input.completionTimeoutMs)) return { timeoutClass: "first_response_timeout", bounded: true };
  if (input.completionTimeoutMs !== undefined && elapsedMs >= input.completionTimeoutMs) return { timeoutClass: "completion_timeout", bounded: true };
  return { timeoutClass: "none", bounded: false };
}
export function decideRetry(error: { category?: string; code?: string; status?: number | null; uncertain?: boolean; cancelled?: boolean }, attempt: number, opts: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; jitter?: () => number } = {}): { retry: boolean; delayMs: number | null; reason: string } {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3); const category = String(error.category ?? ""); const code = String(error.code ?? "");
  if (error.cancelled || error.uncertain || /cancel|uncertain/i.test(category) || /cancel|uncertain/i.test(code)) return { retry: false, delayMs: null, reason: "never_retry_cancel_or_uncertain" };
  if (["quota_exhausted", "rate_limit", "auth", "unsupported", "invalid_request"].includes(category) || (error.status === 429) || (error.status === 401) || (error.status === 403)) return { retry: false, delayMs: null, reason: "no_retry_for_quota_auth_capability_or_invalid_request" };
  if (attempt >= maxAttempts) return { retry: false, delayMs: null, reason: "max_attempts_reached" };
  const transient = ["timeout", "unavailable", "not_found", "network", "server_error"].includes(category) || (typeof error.status === "number" && error.status >= 500 && error.status < 600) || /timeout|econn|unavailable|5\d\d/i.test(code);
  if (!transient) return { retry: false, delayMs: null, reason: "non_transient_error" };
  const base = opts.baseDelayMs ?? 100; const maxDelay = opts.maxDelayMs ?? 2000; const exp = Math.min(maxDelay, base * Math.pow(2, Math.max(0, attempt - 1))); const j = Math.max(0, Math.min(1, (opts.jitter ?? Math.random)())); const delayMs = Math.round(exp * (0.5 + 0.5 * j));
  return { retry: true, delayMs, reason: "bounded_transient_backoff_jitter" };
}
export class CircuitBreaker {
  private state: "closed" | "open" | "half_open" = "closed"; private failures = 0; private openedAt: number | null = null; private halfOpenProbeInFlight = false;
  readonly failureThreshold: number; readonly cooldownMs: number; private readonly now: () => number;
  constructor(opts: { failureThreshold?: number; cooldownMs?: number; now?: () => number } = {}) { this.failureThreshold = Math.max(1, opts.failureThreshold ?? 3); this.cooldownMs = Math.max(50, opts.cooldownMs ?? 1000); this.now = opts.now ?? Date.now; }
  recordSuccess(): void { this.failures = 0; this.state = "closed"; this.openedAt = null; this.halfOpenProbeInFlight = false; }
  recordFailure(category: string): void { if (category === "unsupported" || category === "invalid_request") return; this.failures++; if (this.state === "half_open") { this.state = "open"; this.openedAt = this.now(); this.halfOpenProbeInFlight = false; return; } if (this.failures >= this.failureThreshold) { this.state = "open"; this.openedAt = this.now(); } }
  allow(now = this.now()): { allowed: boolean; state: "closed" | "open" | "half_open"; reason: string } { if (this.state === "closed") return { allowed: true, state: "closed", reason: "closed" }; if (this.state === "open") { if (this.openedAt !== null && now - this.openedAt >= this.cooldownMs) { this.state = "half_open"; this.halfOpenProbeInFlight = true; return { allowed: true, state: "half_open", reason: "cooldown_elapsed_probe" }; } return { allowed: false, state: "open", reason: "cooldown_active" }; } if (this.halfOpenProbeInFlight) return { allowed: false, state: "half_open", reason: "probe_in_flight" }; this.halfOpenProbeInFlight = true; return { allowed: true, state: "half_open", reason: "probe_retry" }; }
  snapshot() { return { state: this.state, failures: this.failures, openedAt: this.openedAt }; }
}
export function forecastCapacity(input: { arrivalPerMin: number | null; servicePerMin: number | null; observedMaxConcurrent: number | null }): { status: "MODELED" | "NOT_MEASURED"; sustainablePerMin: number | null; utilization: number | null; burstAbsorption: number | null; verdict: "SUSTAINABLE" | "UNSTABLE" | "UNKNOWN"; note: string } {
  if (input.arrivalPerMin === null || input.servicePerMin === null || input.servicePerMin <= 0 || input.arrivalPerMin < 0) return { status: "NOT_MEASURED", sustainablePerMin: null, utilization: null, burstAbsorption: null, verdict: "UNKNOWN", note: "arrival/service rates required; do not extrapolate unlimited capacity from smoke tests" };
  const util = input.arrivalPerMin / input.servicePerMin; const verdict = util < 0.85 ? "SUSTAINABLE" : "UNSTABLE";
  return { status: "MODELED", sustainablePerMin: Math.floor(input.servicePerMin * 0.85), utilization: Number(util.toFixed(4)), burstAbsorption: input.observedMaxConcurrent, verdict, note: "MODELED from supplied rates, not measured capacity; observed concurrency reported separately" };
}
export function planConcurrencyRamp(input: { maxConfigured: number; safeObservedMax?: number | null }): number[] {
  const cap = Math.max(1, Math.min(8, input.maxConfigured)); const levels = [1, 2, 4].filter((n) => n <= cap); const safe = input.safeObservedMax ?? null; if (safe && safe >= 1) return levels.filter((n) => n <= safe * 2 || n === 1); return levels;
}
export function sessionAffinityKey(task: { rootTaskId?: string | null; sessionKey?: string | null; providerHint?: string | null }): { key: string; isolated: boolean; note: string } {
  if (task.sessionKey) return { key: `sess:${task.sessionKey}`, isolated: true, note: "explicit session affinity key; keep same provider session, no cross-task context sharing" };
  if (task.rootTaskId) return { key: `root:${task.rootTaskId}`, isolated: true, note: "derived from root task; continuation stays on same logical root" };
  return { key: "isolated:ephemeral", isolated: true, note: "no shared affinity; new isolated task" };
}
