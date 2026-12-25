/**
 * V11 WP390: asynchronous admission pipeline separating session creation from inference execution.
 * Bounded queue + backpressure + adaptive batch dispatch + failure isolation (one create/prompt
 * failure never stops the organization) + backpressure metrics + cancellation.
 * Caller supplies backend; no real calls are made by this module itself.
 */
export interface AdmissionJob<T = unknown> {
  id: string;
  taskId: string;
  orgId?: string;
  workspace: string;
  payload: T;
  priority?: number;
  submittedAt: number;
  state: "queued" | "admitting" | "admitted" | "executing" | "done" | "failed" | "cancelled";
  sessionID?: string;
  error?: string;
  attempts: number;
  timings: { queueWaitMs?: number; admissionMs?: number; executionMs?: number; totalMs?: number };
}

export interface AdmissionBackend<T = unknown> {
  createSession(job: AdmissionJob<T>): Promise<{ sessionID: string }>;
  execute(job: AdmissionJob<T>, sessionID: string): Promise<{ ok: boolean; result?: unknown; error?: string; verified?: boolean }>;
  cancel?(sessionID: string): Promise<void>;
  deleteSession?(sessionID: string): Promise<void>;
}

export interface PipelineOptions {
  creationConcurrency?: number;
  executionConcurrency?: number;
  maxQueue?: number;
  maxBatch?: number;
  /** Backpressure: reject or block submissions when queue is full; "wait" awaits capacity. */
  backpressure?: "wait" | "reject";
  now?: () => number;
  onEvent?: (event: { at: number; type: string; jobId?: string; detail?: string }) => void;
}

export interface PipelineMetrics {
  submitted: number; completed: number; failed: number; cancelled: number; rejectedBackpressure: number; creationFailures: number; executionFailures: number;
  peakQueue: number; peakAdmitting: number; peakExecuting: number; batchDispatches: number; queueWaitAvgMs: number; admissionAvgMs: number; executionAvgMs: number;
  masterWaitEventsWhileBusy: number;
}

export class AsyncAdmissionPipeline {
  private queue: Array<AdmissionJob> = [];
  private jobs = new Map<string, AdmissionJob>();
  private waiters: Array<{ resolve: (job: AdmissionJob) => void; reject: (e: Error) => void }> = [];
  private admitting = 0; private executing = 0; private inFlight = new Map<string, { job: AdmissionJob; phase: "admitting" | "executing"; promise: Promise<void> }>();
  private now: () => number;
  private opts: Required<Omit<PipelineOptions, "now" | "onEvent">> & { onEvent?: PipelineOptions["onEvent"] };
  readonly metrics: PipelineMetrics = { submitted: 0, completed: 0, failed: 0, cancelled: 0, rejectedBackpressure: 0, creationFailures: 0, executionFailures: 0, peakQueue: 0, peakAdmitting: 0, peakExecuting: 0, batchDispatches: 0, queueWaitAvgMs: 0, admissionAvgMs: 0, executionAvgMs: 0, masterWaitEventsWhileBusy: 0 };
  private sums = { queue: 0, admission: 0, execution: 0, queueN: 0, admissionN: 0, executionN: 0 };
  private cancelled = new Set<string>();

  constructor(private backend: AdmissionBackend, opts: PipelineOptions = {}) {
    this.opts = { creationConcurrency: opts.creationConcurrency ?? 4, executionConcurrency: opts.executionConcurrency ?? 4, maxQueue: opts.maxQueue ?? 64, maxBatch: opts.maxBatch ?? 4, backpressure: opts.backpressure ?? "wait", onEvent: opts.onEvent };
    this.now = opts.now ?? Date.now;
  }
  private event(type: string, jobId?: string, detail?: string) { this.opts.onEvent?.({ at: this.now(), type, jobId, detail }); }

  get queueDepth(): number { return this.queue.length; }
  get activeAdmitting(): number { return this.admitting; }
  get activeExecuting(): number { return this.executing; }

  /** Submit a job; respects bounded queue + backpressure. Never throws for backend errors (returned in job). */
  async submit<T>(input: { id: string; taskId: string; orgId?: string; workspace: string; payload: T; priority?: number }): Promise<AdmissionJob<T>> {
    const job: AdmissionJob<T> = { id: input.id, taskId: input.taskId, ...(input.orgId ? { orgId: input.orgId } : {}), workspace: input.workspace, payload: input.payload, priority: input.priority ?? 0, submittedAt: this.now(), state: "queued", attempts: 0, timings: {} };
    this.metrics.submitted++;
    if (this.queue.length >= this.opts.maxQueue) {
      if (this.opts.backpressure === "reject") { this.metrics.rejectedBackpressure++; job.state = "failed"; job.error = "backpressure_queue_full"; this.metrics.failed++; this.event("backpressure_reject", job.id); return job; }
      this.event("backpressure_wait", job.id);
      await new Promise<void>((resolve) => { const check = () => { if (this.queue.length < this.opts.maxQueue) resolve(); else setTimeout(check, 5); }; check(); });
    }
    this.jobs.set(job.id, job);
    // Priority ordering: smaller priority number first, FIFO otherwise.
    this.queue.push(job);
    this.queue.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0) || a.submittedAt - b.submittedAt || a.id.localeCompare(b.id));
    this.metrics.peakQueue = Math.max(this.metrics.peakQueue, this.queue.length);
    this.pump();
    return job as AdmissionJob<T>;
  }

  /** Submit and await final outcome (convenience). Backend failures resolve to failed job, not rejection. */
  async runJob<T>(input: { id: string; taskId: string; orgId?: string; workspace: string; payload: T; priority?: number }): Promise<AdmissionJob<T>> {
    const job = await this.submit(input);
    this.jobs.set(job.id, job);
    // Wait until terminal state; event-driven promise waiter.
    while (!["done", "failed", "cancelled"].includes(job.state)) await new Promise<void>((resolve) => { const done = this.terminalWaiters.get(job.id); if (done) { done.push(resolve); } else this.terminalWaiters.set(job.id, [resolve]); });
    const list = this.terminalWaiters.get(job.id); if (list) { this.terminalWaiters.delete(job.id); for (const fn of list) fn(); }
    return job as AdmissionJob<T>;
  }
  private terminalWaiters = new Map<string, Array<() => void>>();
  private finish(job: AdmissionJob, state: "done" | "failed" | "cancelled", error?: string) { job.state = state; if (error) job.error = error; job.timings.totalMs = this.now() - job.submittedAt; if (state === "failed") this.metrics.failed++; this.jobs.set(job.id, job); this.event(state, job.id, error); const ws = this.terminalWaiters.get(job.id); if (ws) { for (const fn of ws) fn(); } }

  /** Pump dispatch: admit sessions up to creationConcurrency, then execute admitted sessions in batches. */
  private pump(): void {
    while (this.admitting < this.opts.creationConcurrency && this.queue.length) {
      const job = this.queue.shift()!;
      if (this.cancelled.has(job.id)) { this.finish(job, "cancelled", "cancelled_before_admission"); continue; }
      job.state = "admitting"; job.attempts++; this.admitting++; this.metrics.peakAdmitting = Math.max(this.metrics.peakAdmitting, this.admitting);
      job.timings.queueWaitMs = this.now() - job.submittedAt; this.sums.queue += job.timings.queueWaitMs; this.sums.queueN++;
      const p = (async () => {
        try {
          const t0 = this.now();
          const res = await this.backend.createSession(job);
          job.sessionID = res.sessionID;
          job.timings.admissionMs = this.now() - t0; this.sums.admission += job.timings.admissionMs; this.sums.admissionN++;
          job.state = "admitted";
          this.event("admitted", job.id);
        } catch (e: any) {
          job.timings.admissionMs = this.now() - (job.submittedAt + (job.timings.queueWaitMs ?? 0));
          this.metrics.creationFailures++;
          this.event("creation_failed", job.id, String(e?.message ?? e));
          this.inFlight.delete(job.id);
          this.finish(job, "failed", `create_failed: ${String(e?.message ?? e)}`);
          this.pump();
          return;
        } finally { this.admitting = Math.max(0, this.admitting - 1); }
        this.admitToReady(job);
        this.pump();
      })();
      this.inFlight.set(job.id, { job, phase: "admitting", promise: p });
    }
    this.dispatchAdmitted();
  }

  private admittedQueue: AdmissionJob[] = [];
  private admitToReady(job: AdmissionJob): void {
    if (this.cancelled.has(job.id)) { void this.cleanupSession(job); this.inFlight.delete(job.id); this.finish(job, "cancelled", "cancelled_after_admission"); return; }
    this.admittedQueue.push(job);
    this.dispatchAdmitted();
  }

  private dispatchAdmitted(): void {
    // Adaptive batch dispatch: take up to min(maxBatch, available execution slots) admitted jobs.
    const slots = Math.max(0, this.opts.executionConcurrency - this.executing);
    if (!slots || !this.admittedQueue.length) return;
    const n = Math.min(this.opts.maxBatch, slots, this.admittedQueue.length);
    const batch = this.admittedQueue.splice(0, n);
    this.metrics.batchDispatches++;
    for (const job of batch) {
      if (this.cancelled.has(job.id)) { void this.cleanupSession(job); this.inFlight.delete(job.id); this.finish(job, "cancelled", "cancelled_before_execution"); continue; }
      this.executing++; this.metrics.peakExecuting = Math.max(this.metrics.peakExecuting, this.executing);
      job.state = "executing";
      const p = (async () => {
        const t0 = this.now();
        try {
          const res = await this.backend.execute(job, job.sessionID!);
          job.timings.executionMs = this.now() - t0; this.sums.execution += job.timings.executionMs; this.sums.executionN++;
          if (res.ok) { (job as any).result = res.result; (job as any).verified = res.verified; this.metrics.completed++; this.finish(job, "done"); }
          else { this.metrics.executionFailures++; this.finish(job, "failed", `execute_failed: ${res.error ?? "unknown"}`); }
        } catch (e: any) {
          job.timings.executionMs = this.now() - t0; this.sums.execution += job.timings.executionMs; this.sums.executionN++;
          this.metrics.executionFailures++; this.finish(job, "failed", `execute_exception: ${String(e?.message ?? e)}`);
        } finally {
          this.executing--;
          await this.cleanupSession(job);
          this.inFlight.delete(job.id);
          this.dispatchAdmitted();
          this.pump();
          this.updateAverages();
        }
      })();
      this.inFlight.set(job.id, { job, phase: "executing", promise: p });
    }
  }
  private async cleanupSession(job: AdmissionJob): Promise<void> { if (job.sessionID && this.backend.deleteSession) { try { await this.backend.deleteSession(job.sessionID); } catch { /* best effort cleanup */ } } }
  private updateAverages(): void {
    this.metrics.queueWaitAvgMs = this.sums.queueN ? Math.round(this.sums.queue / this.sums.queueN) : 0;
    this.metrics.admissionAvgMs = this.sums.admissionN ? Math.round(this.sums.admission / this.sums.admissionN) : 0;
    this.metrics.executionAvgMs = this.sums.executionN ? Math.round(this.sums.execution / this.sums.executionN) : 0;
  }

  cancel(jobId: string): boolean {
    if (this.jobs.has(jobId) && ["done", "failed", "cancelled"].includes(this.jobs.get(jobId)!.state)) return false;
    this.cancelled.add(jobId);
    this.metrics.cancelled++;
    const qi = this.queue.findIndex((j) => j.id === jobId);
    if (qi >= 0) { const [j] = this.queue.splice(qi, 1); this.finish(j, "cancelled", "cancelled_in_queue"); }
    const ai = this.admittedQueue.findIndex((j) => j.id === jobId);
    if (ai >= 0) { const [j] = this.admittedQueue.splice(ai, 1); void this.cleanupSession(j); this.finish(j, "cancelled", "cancelled_admitted"); }
    return true;
  }

  /** Non-blocking master helper: while waiting for a child, run independent work; records productive wait events. */
  async masterAwaitWithWork<T>(child: Promise<T>, independentWork: Array<() => Promise<unknown>>): Promise<{ child: T; workCompleted: number }> {
    let workCompleted = 0; let done = false; const underlying = child.finally(() => { done = true; });
    const work = (async () => { while (!done && workCompleted < independentWork.length) { const job = independentWork[workCompleted]; try { await job(); } catch { /* independent work failure does not block child */ } workCompleted++; if (!done) this.metrics.masterWaitEventsWhileBusy++; } })();
    const value = await underlying;
    await work.catch(() => undefined);
    return { child: value, workCompleted };
  }

  /** Wait for all queued/active jobs to settle (drains); useful for tests and shutdown. */
  async drain(): Promise<void> {
    while (this.queue.length || this.admittedQueue.length || this.admitting > 0 || this.executing > 0 || this.inFlight.size > 0) {
      await Promise.all(Array.from(this.inFlight.values()).map((x) => x.promise.catch(() => undefined)));
      await new Promise((r) => setTimeout(r, 2));
    }
    this.updateAverages();
  }
  snapshot() { return { metrics: { ...this.metrics }, queueDepth: this.queue.length, admittedWaiting: this.admittedQueue.length, admitting: this.admitting, executing: this.executing }; }
}
