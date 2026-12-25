/**
 * V10 self-organizing master society + event-driven orchestration (WP160-WP190).
 * Zero-busy-wait event queue, hibernation, global work stealing, pool reuse, checkpoint/resume,
 * immune system, society recruitment/splitting/merging/specialists/cross-hierarchy help,
 * agent virtualization and logical-agent stress (100k logical agents = engine simulation only).
 */

export interface EventItem<T = unknown> { time: number; priority: number; seq: number; type: string; payload: T }
/** Min-heap event queue ordered by (time, priority, seq). No polling/sleeping. */
export class EventQueue<T = unknown> {
  private heap: EventItem<T>[] = [];
  private seq = 0;
  private maxSize = 0;
  get size(): number { return this.heap.length; }
  get peakSize(): number { return this.maxSize; }
  push(time: number, type: string, payload: T, priority = 0): void {
    this.maxSize = Math.max(this.maxSize, this.heap.length + 1);
    const item: EventItem<T> = { time, priority, seq: ++this.seq, type, payload };
    this.heap.push(item);
    this.bubbleUp(this.heap.length - 1);
  }
  peek(): EventItem<T> | undefined { return this.heap[0]; }
  pop(): EventItem<T> | undefined {
    if (!this.heap.length) return undefined;
    const top = this.heap[0];
    const last = this.heap.pop()!;
    if (this.heap.length) { this.heap[0] = last; this.sinkDown(0); }
    return top;
  }
  private less(a: EventItem<T>, b: EventItem<T>): boolean { return a.time < b.time || (a.time === b.time && (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq))); }
  private bubbleUp(i: number): void { while (i > 0) { const p = (i - 1) >> 1; if (!this.less(this.heap[i], this.heap[p])) break; [this.heap[i], this.heap[p]] = [this.heap[p], this.heap[i]]; i = p; } }
  private sinkDown(i: number): void { const n = this.heap.length; while (true) { let l = 2 * i + 1, r = l + 1, m = i; if (l < n && this.less(this.heap[l], this.heap[m])) m = l; if (r < n && this.less(this.heap[r], this.heap[m])) m = r; if (m === i) break; [this.heap[i], this.heap[m]] = [this.heap[m], this.heap[i]]; i = m; } }
  clear(): void { this.heap = []; }
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0xffffffff; };
}

export interface SocietyStressOptions { logicalAgents: number; concurrency: number; seed?: number; durationPerAgent?: number; chaosRate?: number; masterQueues?: number; checkpointEvery?: number; maxEvents?: number }
export interface SocietyStressResult {
  logicalAgents: number; concurrency: number; completed: number; failed: number; requeued: number; quarantined: number; cancelled: number;
  peakActive: number; peakQueue: number; hibernatedEvents: number; workSteals: number; checkpoints: number; eventsProcessed: number; virtualTime: number; wallMs: number;
  success: boolean; note: string;
}

/**
 * Event-driven logical-agent society stress simulation. No artificial cap on logical agents;
 * concurrency is the actual active-worker limit. Zero busy waiting: all transitions are events.
 */
export function runSocietyStress(opts: SocietyStressOptions): SocietyStressResult {
  const total = Math.max(0, Math.floor(opts.logicalAgents));
  const concurrency = Math.max(1, Math.floor(opts.concurrency));
  const masters = Math.max(1, opts.masterQueues ?? Math.min(8, concurrency));
  const duration = opts.durationPerAgent ?? 1;
  const chaosRate = opts.chaosRate ?? 0;
  const rand = seededRand(opts.seed ?? 12345);
  const maxEvents = opts.maxEvents ?? total * 5 + 1000;
  const q = new EventQueue<{ id: number; master: number; attempt: number }>();
  const activeByMaster = new Array<number>(masters).fill(0);
  let active = 0, peakActive = 0, completed = 0, failed = 0, requeued = 0, quarantined = 0, cancelled = 0;
  let workSteals = 0, events = 0, checkpoints = 0, virtualTime = 0;
  const started = Date.now();
  const checkpointStore = new CheckpointStore<{ active: number; completed: number; requeued: number }>();
  let launched = 0;
  const scheduleAttempt = (time: number, payload: { id: number; master: number; attempt: number }) => {
    const failedChance = chaosRate > 0 && rand() < chaosRate;
    const finishAt = time + duration * (0.5 + rand() * 0.5);
    q.push(finishAt, failedChance ? "FAIL" : "FINISH", payload, 0);
  };
  // Event-driven dispatch: start a logical agent only when an execution slot is available.
  const dispatch = (time: number) => {
    while (active < concurrency && launched < total) {
      const id = launched++;
      let master = id % masters;
      if (masters > 1 && activeByMaster.length > 1) {
        // Simulate work stealing when the assigned master is busier than another idle master.
        const least = activeByMaster.indexOf(Math.min(...activeByMaster));
        if (activeByMaster[master] > activeByMaster[least] + 1) { master = least; workSteals++; }
      }
      active++; peakActive = Math.max(peakActive, active); activeByMaster[master]++;
      scheduleAttempt(time, { id, master, attempt: 0 });
    }
  };
  dispatch(0);
  const hibernated = Math.max(0, total - Math.min(total, concurrency));
  while (q.size && events < maxEvents) {
    const ev = q.pop()!;
    events++;
    virtualTime = ev.time;
    if (ev.type === "FINISH") {
      active = Math.max(0, active - 1); activeByMaster[ev.payload.master] = Math.max(0, activeByMaster[ev.payload.master] - 1);
      completed++;
      if (opts.checkpointEvery && completed % opts.checkpointEvery === 0) { checkpointStore.save("society", { active, completed, requeued }); checkpoints++; }
      dispatch(ev.time);
    } else if (ev.type === "FAIL") {
      requeued++;
      if (ev.payload.attempt < 2) {
        // Retry in the same slot with event-driven backoff (no polling loop).
        const master = (ev.payload.master + 1) % masters;
        activeByMaster[ev.payload.master] = Math.max(0, activeByMaster[ev.payload.master] - 1);
        activeByMaster[master]++;
        scheduleAttempt(ev.time + 0.05, { id: ev.payload.id, master, attempt: ev.payload.attempt + 1 });
      } else {
        active = Math.max(0, active - 1); activeByMaster[ev.payload.master] = Math.max(0, activeByMaster[ev.payload.master] - 1);
        failed++; quarantined++;
        dispatch(ev.time);
      }
    } else if (ev.type === "CANCEL") {
      cancelled++;
    }
  }
  // If event budget exhausted, count remaining unfinished agents as failed (honest partial accounting).
  const unfinished = Math.max(0, total - completed - failed);
  failed += unfinished;
  const result: SocietyStressResult = {
    logicalAgents: total, concurrency, completed, failed, requeued, quarantined, cancelled,
    peakActive, peakQueue: q.peakSize, hibernatedEvents: hibernated, workSteals, checkpoints, eventsProcessed: events,
    virtualTime: Number(virtualTime.toFixed(3)), wallMs: Date.now() - started,
    success: completed + failed === total && (total === 0 || completed > 0) && peakActive <= concurrency,
    note: "Engine simulation of logical agents with event-driven scheduling; NOT real model calls. Logical agent count is not actual concurrency (peakActive = observed concurrency). HibernatedEvents counts queued logical agents waiting for a slot.",
  };
  return result;
}

export class CheckpointStore<T = unknown> {
  private store = new Map<string, { value: T; at: number }>();
  constructor(private now: () => number = Date.now) {}
  save(key: string, value: T): void { this.store.set(key, { value: structuredClone(value), at: this.now() }); }
  load(key: string): T | null { const e = this.store.get(key); return e ? structuredClone(e.value) : null; }
  list(): Array<{ key: string; at: number }> { return Array.from(this.store.entries()).map(([key, v]) => ({ key, at: v.at })); }
}

export interface QueueJob { id: string; master: string; priority: number; payload?: unknown }
/** Global work-stealing scheduler with hibernation, cancellation, checkpoints and AIMD concurrency. */
export class GlobalWorkStealingScheduler {
  private queues = new Map<string, QueueJob[]>();
  private canceled = new Set<string>();
  private hibernated = new Set<string>();
  private checkpoints = new CheckpointStore<{ queues: Record<string, QueueJob[]>; concurrency: number }>();
  concurrency: number;
  metrics = { steals: 0, completed: 0, cancelled: 0, hibernations: 0, auroraHops: 0 };
  constructor(private opts: { minConcurrency?: number; maxConcurrency?: number; now?: () => number } = {}) { this.concurrency = opts.minConcurrency ?? 1; }
  registerMaster(master: string): void { if (!this.queues.has(master)) this.queues.set(master, []); }
  submit(master: string, job: QueueJob): void {
    if (!this.queues.has(master)) this.queues.set(master, []);
    const q = this.queues.get(master)!;
    q.push(job);
    q.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    this.hibernated.delete(master);
  }
  cancel(id: string): boolean { if (this.canceled.has(id)) return false; this.canceled.add(id); return true; }
  isCanceled(id: string): boolean { return this.canceled.has(id); }
  size(): number { return Array.from(this.queues.values()).reduce((a, q) => a + q.length, 0); }
  /** Next task from master's queue, or steal from the busiest other master. */
  next(master: string): QueueJob | null {
    const own = this.queues.get(master) ?? [];
    while (own.length && this.canceled.has(own[0].id)) { own.shift(); this.metrics.cancelled++; }
    if (own.length) return own.shift()!;
    let best: { master: string; load: number } | null = null;
    for (const [m, q] of this.queues.entries()) if (m !== master && q.length > (best?.load ?? 0)) best = { master: m, load: q.length };
    if (!best) { this.hibernated.add(master); this.metrics.hibernations++; return null; }
    const q = this.queues.get(best.master)!;
    while (q.length && this.canceled.has(q[0].id)) { q.shift(); this.metrics.cancelled++; }
    if (!q.length) return null;
    this.metrics.steals++;
    this.hibernated.delete(master);
    return q.shift()!;
  }
  onOutcome(success: boolean): void {
    if (success) { this.metrics.completed++; this.concurrency = Math.min(this.opts.maxConcurrency ?? 32, this.concurrency + 1); }
    else this.concurrency = Math.max(this.opts.minConcurrency ?? 1, Math.floor(this.concurrency / 2));
  }
  checkpoint(key: string): void {
    const queues: Record<string, QueueJob[]> = {};
    for (const [m, q] of this.queues.entries()) queues[m] = q.map((j) => ({ ...j }));
    this.checkpoints.save(key, { queues, concurrency: this.concurrency });
  }
  restore(key: string): boolean {
    const snap = this.checkpoints.load(key);
    if (!snap) return false;
    this.queues = new Map(Object.entries(snap.queues).map(([m, q]) => [m, q.map((j) => ({ ...j }))]));
    this.concurrency = snap.concurrency;
    return true;
  }
  isHibernated(master: string): boolean { return this.hibernated.has(master); }
}

export interface ImmuneObservation { agentId: string; model: string; taskSignature: string; success: boolean; errorClass?: string; at?: number }
/** Immune system: detect anomalous failure clusters, quarantine components, request rollback. */
export class ImmuneSystem {
  private observations: ImmuneObservation[] = [];
  private quarantine = new Map<string, { reason: string; at: number }>();
  constructor(private opts: { windowSize?: number; threshold?: number; now?: () => number } = {}) {}
  private now() { return (this.opts.now ?? Date.now)(); }
  observe(obs: ImmuneObservation): { triggered: boolean; quarantined?: string; reason?: string } {
    this.observations.push({ ...obs, at: obs.at ?? this.now() });
    if (this.observations.length > 10000) this.observations.splice(0, this.observations.length - 10000);
    const windowSize = this.opts.windowSize ?? 10;
    const threshold = this.opts.threshold ?? 0.6;
    const recent = this.observations.slice(-windowSize);
    if (recent.length < Math.min(5, windowSize)) return { triggered: false };
    const failed = recent.filter((o) => !o.success);
    if (failed.length / recent.length < threshold) return { triggered: false };
    const counts = new Map<string, number>();
    for (const f of failed) {
      if (f.errorClass) counts.set(`error:${f.errorClass}`, (counts.get(`error:${f.errorClass}`) ?? 0) + 1);
      counts.set(`model:${f.model}`, (counts.get(`model:${f.model}`) ?? 0) + 1);
      counts.set(`agent:${f.agentId}`, (counts.get(`agent:${f.agentId}`) ?? 0) + 1);
    }
    const top = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0];
    if (!top) return { triggered: false };
    const reason = `failure cluster ${top[1]}/${recent.length} in last window`;
    this.quarantine.set(top[0], { reason, at: this.now() });
    return { triggered: true, quarantined: top[0], reason };
  }
  isQuarantined(key: string): boolean { return this.quarantine.has(key); }
  list(): Array<{ key: string; reason: string; at: number }> { return Array.from(this.quarantine.entries()).map(([key, v]) => ({ key, ...v })); }
  reset(key?: string): void { if (key) this.quarantine.delete(key); else this.quarantine.clear(); }
}

export interface MasterPerf { id: string; domain: string; tasks: number; solved: number; costUsd: number; latencyMs: number; load: number }
/** Self-organizing master society: recruit/split/merge/specialists/cross-hierarchy help/virtualization. */
export class MasterSociety {
  private masters = new Map<string, MasterPerf>();
  private events: Array<{ at: number; action: string; detail: string }> = [];
  constructor(private now: () => number = Date.now) {}
  addMaster(id: string, domain: string): void { this.masters.set(id, { id, domain, tasks: 0, solved: 0, costUsd: 0, latencyMs: 0, load: 0 }); }
  record(id: string, outcome: { solved: boolean; costUsd: number; latencyMs: number }): void {
    const m = this.masters.get(id);
    if (!m) throw new Error(`unknown master: ${id}`);
    m.tasks++; if (outcome.solved) m.solved++; m.costUsd += outcome.costUsd; m.latencyMs += outcome.latencyMs; m.load = Math.max(0, m.load - 1);
  }
  assign(id: string): void { const m = this.masters.get(id); if (!m) throw new Error(`unknown master: ${id}`); m.load++; }
  score(m: MasterPerf): number { return (m.tasks ? m.solved / m.tasks : 0.5) * 100 - (m.tasks ? m.costUsd / m.tasks : 0) * 40 - (m.tasks ? m.latencyMs / m.tasks : 0) / 1000 - m.load * 2; }
  /** Recruit a specialist when a domain has overload or poor performance. */
  recruit(domain: string, reason = "specialist needed"): MasterPerf {
    const id = `master_${domain}_${this.masters.size + 1}`;
    this.addMaster(id, domain);
    this.events.push({ at: this.now(), action: "recruit", detail: `${id} for ${domain}: ${reason}` });
    return this.masters.get(id)!;
  }
  /** Split an overloaded master into two domains; returns new master ids. */
  split(masterId: string, newDomains: string[]): MasterPerf[] {
    const parent = this.masters.get(masterId);
    if (!parent) throw new Error(`unknown master: ${masterId}`);
    const created = newDomains.map((d) => this.recruit(d, `split from ${masterId}`));
    this.events.push({ at: this.now(), action: "split", detail: `${masterId} -> ${created.map((m) => m.id).join(", ")}` });
    return created;
  }
  /** Merge low-utilization masters of same domain into survivor with best score. */
  merge(masterIds: string[]): { survivor: string; archived: string[] } {
    if (masterIds.length < 2) throw new Error("need at least two masters to merge");
    const ms = masterIds.map((id) => this.masters.get(id));
    if (ms.some((m) => !m)) throw new Error("unknown master in merge");
    const sorted = [...ms as MasterPerf[]].sort((a, b) => this.score(b) - this.score(a));
    const survivor = sorted[0];
    const archived: string[] = [];
    for (const m of sorted.slice(1)) {
      survivor.tasks += m.tasks; survivor.solved += m.solved; survivor.costUsd += m.costUsd; survivor.latencyMs += m.latencyMs; survivor.load += m.load;
      this.masters.delete(m.id);
      archived.push(m.id);
    }
    this.events.push({ at: this.now(), action: "merge", detail: `${archived.join(", ")} -> ${survivor.id}` });
    return { survivor: survivor.id, archived };
  }
  /** Cross-hierarchy help: borrow idle master with best relevant score for a task. */
  requestHelp(requesterId: string, domain: string): { helper: string | null; reason: string } {
    const candidates = Array.from(this.masters.values()).filter((m) => m.id !== requesterId && m.load === 0).sort((a, b) => {
      const rel = Number(b.domain === domain) - Number(a.domain === domain);
      return rel !== 0 ? rel : this.score(b) - this.score(a);
    });
    if (!candidates.length) return { helper: null, reason: "no idle master available" };
    candidates[0].load++;
    this.events.push({ at: this.now(), action: "cross_hierarchy_help", detail: `${candidates[0].id} helps ${requesterId} on ${domain}` });
    return { helper: candidates[0].id, reason: "selected idle master by domain relevance and score" };
  }
  /** Virtualize logical agents across a pool without creating physical sessions. */
  virtualize(logicalCount: number, poolSize: number): { logicalAgents: number; physicalSlots: number; virtualPerSlot: number; agentIds: string[] } {
    const slots = Math.max(1, Math.floor(poolSize));
    const n = Math.max(0, Math.floor(logicalCount));
    const virtualPerSlot = Math.ceil(n / slots);
    return { logicalAgents: n, physicalSlots: slots, virtualPerSlot, agentIds: Array.from({ length: n }, (_, i) => `virtual_agent_${i + 1}`) };
  }
  snapshot() { return { masters: Array.from(this.masters.values()), events: [...this.events] }; }
  eventsLog() { return [...this.events]; }
}
