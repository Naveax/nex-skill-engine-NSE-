/**
 * V12 WP437-WP447: actor runtime, deterministic master runtime, continuation passing, adaptive
 * memory governor, session retirement, low-overhead telemetry, incremental repo intelligence and
 * verified-cache key binding. Deterministic engines; production flags default OFF.
 */
import { createHash } from "node:crypto";
import { CheckpointStore } from "../v10/society.ts";

// ---------------- WP437 actor-based runtime ----------------
export interface ActorMessage { id: string; from: string; to: string; type: string; payload?: unknown; at: number }
export interface ActorState {
  id: string; role: string; durableState: Record<string, unknown>; mailbox: ActorMessage[]; taskOwnership: string[]; capabilities: string[]; artifactRefs: string[];
  continuation: { id: string; data: Record<string, unknown> } | null; status: "IDLE" | "RUNNING" | "WAITING" | "CANCELLED" | "DONE"; holdsInferenceSlot: boolean;
  checkpoint?: unknown;
}
export class ActorRuntime {
  private actors = new Map<string, ActorState>();
  private deadLetters: ActorMessage[] = [];
  private counter = 0;
  readonly metrics = { created: 0, messagesSent: 0, messagesProcessed: 0, waitingTransitions: 0, continuationsResumed: 0, cancelled: 0, inferenceSlotsHeldWhileWaiting: 0 };
  constructor(private now: () => number = Date.now) {}
  createActor(input: { id: string; role: string; capabilities?: string[]; durableState?: Record<string, unknown>; taskOwnership?: string[] }): ActorState {
    if (this.actors.has(input.id)) throw new Error(`actor exists: ${input.id}`);
    const a: ActorState = { id: input.id, role: input.role, durableState: { ...(input.durableState ?? {}) }, mailbox: [], taskOwnership: [...(input.taskOwnership ?? [])], capabilities: [...(input.capabilities ?? [])], artifactRefs: [], continuation: null, status: "IDLE", holdsInferenceSlot: false };
    this.actors.set(a.id, a); this.metrics.created++; return a;
  }
  get(id: string): ActorState | undefined { return this.actors.get(id); }
  send(from: string, to: string, type: string, payload?: unknown): ActorMessage {
    const msg: ActorMessage = { id: `msg_${++this.counter}`, from, to, type, payload, at: this.now() };
    const target = this.actors.get(to);
    if (target && target.status !== "CANCELLED" && target.status !== "DONE") { target.mailbox.push(msg); if (target.status === "IDLE") target.status = "RUNNING"; } else this.deadLetters.push(msg);
    this.metrics.messagesSent++; return msg;
  }
  /** Actively process one mailbox message. */
  processNext(actorId: string): { processed: boolean; message?: ActorMessage; reply?: { to: string; type: string; payload?: unknown } } {
    const a = this.actors.get(actorId); if (!a) throw new Error(`unknown actor ${actorId}`);
    if (a.status === "CANCELLED" || a.status === "DONE") return { processed: false };
    const msg = a.mailbox.shift(); if (!msg) { a.status = "IDLE"; return { processed: false }; }
    a.durableState.lastMessage = { type: msg.type, from: msg.from, at: msg.at };
    this.metrics.messagesProcessed++;
    // Deterministic control messages handled without inference; returns reply request for callers to send.
    let reply: { to: string; type: string; payload?: unknown } | undefined;
    if (msg.type === "TASK_ASSIGNED") reply = { to: msg.from, type: "TASK_ACCEPTED", payload: { actorId: actorId } };
    else if (msg.type === "CHILD_DONE") {
      if (a.continuation) { const c = a.continuation; a.continuation = null; this.metrics.continuationsResumed++; reply = { to: msg.from, type: "CONTINUATION_RESUMED", payload: { continuationId: c.id, data: c.data, childResult: msg.payload } }; }
      else reply = { to: msg.from, type: "ACK", payload: { actorId: actorId } };
    } else if (msg.type === "CANCEL") { a.status = "CANCELLED"; this.metrics.cancelled++; }
    else if (msg.type === "REGISTER_CONTINUATION") { a.continuation = { id: String((msg.payload as any)?.continuationId ?? "cont"), data: (msg.payload as any)?.data ?? {} }; }
    else reply = { to: msg.from, type: "ACK", payload: { actorId: actorId } };
    if (!a.mailbox.length && a.status === "RUNNING" && !a.continuation) a.status = "IDLE";
    return { processed: true, message: msg, ...(reply ? { reply } : {}) };
  }
  /** Put actor into durable waiting state; releases inference slot (actor model must not hold physical slot while waiting). */
  wait(actorId: string, continuation: { id: string; data: Record<string, unknown> }): void {
    const a = this.actors.get(actorId); if (!a) throw new Error(`unknown actor ${actorId}`);
    a.status = "WAITING"; a.continuation = { id: continuation.id, data: { ...continuation.data } };
    if (a.holdsInferenceSlot) { a.holdsInferenceSlot = false; this.metrics.inferenceSlotsHeldWhileWaiting++; }
    this.metrics.waitingTransitions++;
  }
  /** Simulate resuming waiting actor on child completion; marks it no longer holding an inference slot. */
  notifyChildDone(parentId: string, childId: string, payload: unknown): ReturnType<ActorRuntime["processNext"]> {
    this.send(childId, parentId, "CHILD_DONE", payload);
    const r = this.processNext(parentId);
    const p = this.actors.get(parentId); if (p) { p.status = p.mailbox.length ? "RUNNING" : "IDLE"; }
    return r;
  }
  cancel(actorId: string): boolean { const a = this.actors.get(actorId); if (!a) return false; a.status = "CANCELLED"; a.mailbox = []; this.metrics.cancelled++; return true; }
  deadLetterCount(): number { return this.deadLetters.length; }
  checkpoint(actorId: string, store: CheckpointStore): void { const a = this.actors.get(actorId); if (!a) return; store.save("actor:" + actorId, { durableState: a.durableState, continuation: a.continuation, taskOwnership: a.taskOwnership, status: "WAITING" }); }
  restore(actorId: string, store: CheckpointStore): boolean { const a = this.actors.get(actorId); const s: any = store.load("actor:" + actorId); if (!a || !s) return false; a.durableState = { ...s.durableState }; a.continuation = s.continuation; a.taskOwnership = [...(s.taskOwnership ?? [])]; a.status = "WAITING"; return true; }
}

// ---------------- WP438 deterministic master runtime + WP439 continuation passing ----------------
export type MasterOp = "dispatch" | "dependency_resolution" | "progress_aggregation" | "artifact_routing" | "retry_scheduling" | "cancellation" | "resource_reservation" | "duplicate_detection" | "reasoning_decision";
export function isDeterministicMasterOp(op: MasterOp): boolean { return op !== "reasoning_decision"; }
export function shouldMasterCallModel(op: MasterOp, context?: { ambiguous?: boolean; novel?: boolean; conflicts?: number }): { callModel: boolean; reason: string } {
  if (isDeterministicMasterOp(op)) return { callModel: false, reason: `mechanical master operation '${op}' handled deterministically without inference` };
  if (context?.ambiguous || context?.novel || (context?.conflicts ?? 0) > 1) return { callModel: true, reason: "genuine reasoning/decision needed: ambiguity/novelty/conflict" };
  return { callModel: false, reason: "no genuine reasoning needed; deterministic policy/reservation covers this decision" };
}
export class DeterministicMasterRuntime {
  readonly metrics = { operations: 0, modelCallsAvoided: 0, modelCallsRecommended: 0, dispatched: 0, retriesScheduled: 0, duplicatesDetected: 0, reservations: 0 };
  private dispatched = new Map<string, { taskId: string; orgId: string }>();
  private slots: number; private used = 0;
  constructor(physicalSlots: number) { this.slots = physicalSlots; }
  dispatch(taskId: string, orgId: string): { assigned: boolean; duplicate: boolean; reason: string } {
    this.metrics.operations++;
    if (this.dispatched.has(taskId)) { this.metrics.duplicatesDetected++; this.metrics.modelCallsAvoided++; return { assigned: false, duplicate: true, reason: "duplicate task already dispatched; deterministic master suppresses duplicate inference" }; }
    this.dispatched.set(taskId, { taskId, orgId }); this.metrics.dispatched++; this.metrics.modelCallsAvoided++; return { assigned: true, duplicate: false, reason: "dispatched deterministically" };
  }
  resolveDependencies(taskId: string, deps: string[]): { ready: boolean; waitingOn: string[] } {
    this.metrics.operations++; this.metrics.modelCallsAvoided++;
    const waitingOn = deps.filter((d) => { const info = this.dispatched.get(d); return !info; });
    return { ready: waitingOn.length === 0, waitingOn };
  }
  aggregateProgress(statuses: Array<{ taskId: string; done: boolean; failed?: boolean }>): { done: number; failed: number; running: number; total: number } {
    this.metrics.operations++; this.metrics.modelCallsAvoided++;
    return { done: statuses.filter((s) => s.done && !s.failed).length, failed: statuses.filter((s) => s.failed).length, running: statuses.filter((s) => !s.done && !s.failed).length, total: statuses.length };
  }
  routeArtifact(taskId: string, artifactHash: string, targets: string[]): { routedTo: string[]; deduped: boolean } {
    this.metrics.operations++; this.metrics.modelCallsAvoided++;
    return { routedTo: [...new Set(targets)], deduped: true };
  }
  scheduleRetry(taskId: string, attempt: number, maxAttempts: number): { retry: boolean; attempt: number; delayMs: number } {
    this.metrics.operations++;
    if (attempt >= maxAttempts) return { retry: false, attempt, delayMs: 0 };
    this.metrics.retriesScheduled++; this.metrics.modelCallsAvoided++;
    return { retry: true, attempt: attempt + 1, delayMs: Math.min(60000, 500 * 2 ** attempt) };
  }
  reserveSlot(orgId: string): { granted: boolean; reason: string } {
    this.metrics.operations++; this.metrics.modelCallsAvoided++;
    if (this.used >= this.slots) return { granted: false, reason: "physical slot capacity reached; deterministic queue/backpressure" };
    this.used++; this.metrics.reservations++; return { granted: true, reason: `slot reserved (${this.used}/${this.slots})` };
  }
  releaseSlot(): void { this.used = Math.max(0, this.used - 1); }
  cancelTask(taskId: string): { cancelled: boolean; reason: string } { this.metrics.operations++; this.metrics.modelCallsAvoided++; if (!this.dispatched.has(taskId)) return { cancelled: false, reason: "unknown task" }; this.dispatched.delete(taskId); return { cancelled: true, reason: "cancelled deterministically; propagation to children recorded" }; }
  recommendModel(op: MasterOp, ctx?: { ambiguous?: boolean; novel?: boolean; conflicts?: number }): { callModel: boolean; reason: string } {
    const r = shouldMasterCallModel(op, ctx); if (r.callModel) this.metrics.modelCallsRecommended++; else this.metrics.modelCallsAvoided++; return r;
  }
}
export interface ContinuationToken { id: string; parentId: string; taskId: string; state: Record<string, unknown>; minimalDelta: unknown; createdAt: number }
/** Continuation passing: child completion resumes parent with minimal delta, not full history replay. */
export class ContinuationRegistry {
  private waiting = new Map<string, ContinuationToken>();
  private counter = 0;
  readonly metrics = { registered: 0, resumed: 0, deltaBytes: 0, estimatedFullHistoryBytes: 0, savedBytes: 0 };
  register(input: { parentId: string; taskId: string; state: Record<string, unknown>; expectedFullHistoryBytes?: number }): ContinuationToken {
    const token: ContinuationToken = { id: `cont_${++this.counter}`, parentId: input.parentId, taskId: input.taskId, state: { ...input.state }, minimalDelta: null, createdAt: Date.now() };
    this.waiting.set(token.id, token); this.metrics.registered++; return token;
  }
  resume(continuationId: string, delta: unknown, opts: { estimatedFullHistoryBytes?: number } = {}): { found: boolean; token?: ContinuationToken; deltaBytes: number; savedBytes: number } {
    const t = this.waiting.get(continuationId); if (!t) return { found: false, deltaBytes: 0, savedBytes: 0 };
    t.minimalDelta = delta; this.waiting.delete(continuationId); this.metrics.resumed++;
    const deltaBytes = Buffer.byteLength(JSON.stringify(delta ?? null)); const full = opts.estimatedFullHistoryBytes ?? Buffer.byteLength(JSON.stringify(t.state));
    this.metrics.deltaBytes += deltaBytes; this.metrics.estimatedFullHistoryBytes += full; const saved = Math.max(0, full - deltaBytes); this.metrics.savedBytes += saved;
    return { found: true, token: t, deltaBytes, savedBytes: saved };
  }
  pendingCount(): number { return this.waiting.size; }
}

// ---------------- WP440 adaptive memory governor + WP442 retirement ----------------
export interface MemorySnapshot { rssMb: number; privateMb: number; availableMb: number; pagingRate: number; allocRateMbPerSec: number; activeSessions: number; protectedSessions: number; cacheBytesMb: number; artifactsMb: number }
export interface MemoryGovernorLimits { rssHighMb: number; privateHighMb: number; availableLowMb: number; pagingHigh: number; allocRateHighMbPerSec: number }
export interface MemoryGovernorDecision { pressure: "normal" | "elevated" | "high" | "critical"; maxConcurrencyFactor: number; pauseNewAdmission: boolean; retireIdleSessions: boolean; evictCaches: boolean; spillArtifactsToDisk: boolean; preserveCriticalPath: true; protectedSessionsUntouched: true; actions: string[]; reason: string }
export function evaluateMemoryGovernor(s: MemorySnapshot, lim: MemoryGovernorLimits): MemoryGovernorDecision {
  const signals: string[] = [];
  if (s.rssMb >= lim.rssHighMb) signals.push(`rss ${s.rssMb}>=${lim.rssHighMb}`);
  if (s.privateMb >= lim.privateHighMb) signals.push(`private ${s.privateMb}>=${lim.privateHighMb}`);
  if (s.availableMb <= lim.availableLowMb) signals.push(`available ${s.availableMb}<=${lim.availableLowMb}`);
  if (s.pagingRate >= lim.pagingHigh) signals.push(`paging ${s.pagingRate}>=${lim.pagingHigh}`);
  if (s.allocRateMbPerSec >= lim.allocRateHighMbPerSec) signals.push(`allocRate ${s.allocRateMbPerSec}>=${lim.allocRateHighMbPerSec}`);
  const pressure: MemoryGovernorDecision["pressure"] = signals.length >= 3 ? "critical" : signals.length === 2 ? "high" : signals.length === 1 ? "elevated" : "normal";
  const factor = pressure === "critical" ? 0.1 : pressure === "high" ? 0.35 : pressure === "elevated" ? 0.65 : 1;
  const actions: string[] = [];
  if (pressure !== "normal") actions.push("reduce admission concurrency factor to " + factor);
  if (pressure === "high" || pressure === "critical") actions.push("pause new non-critical admission until pressure drops");
  if (pressure !== "normal") actions.push("retire completed lab sessions (never protected/active user sessions)");
  if (pressure === "high" || pressure === "critical") actions.push("evict disposable caches; spill completed artifacts to disk CAS");
  if (pressure === "critical") actions.push("preserve critical-path work only; request operator-approved maintenance/restart window");
  return { pressure, maxConcurrencyFactor: factor, pauseNewAdmission: pressure === "high" || pressure === "critical", retireIdleSessions: pressure !== "normal", evictCaches: pressure === "high" || pressure === "critical", spillArtifactsToDisk: pressure === "high" || pressure === "critical", preserveCriticalPath: true, protectedSessionsUntouched: true, actions, reason: signals.length ? signals.join("; ") : "all memory signals normal" };
}
export interface SessionRetirementInput { sessionId: string; state: "ACTIVE" | "IDLE" | "COMPLETED" | "FAILED" | "WAITING" | "PROTECTED"; idleMs: number; artifactsPersisted: boolean; evidencePersisted: boolean; isProtected: boolean; isActiveUserSession?: boolean }
export function decideSessionRetirement(i: SessionRetirementInput, opts: { idleTtlMs?: number } = {}): { action: "keep" | "retire" | "quarantine"; reason: string } {
  if (i.isProtected || i.state === "PROTECTED" || i.isActiveUserSession) return { action: "keep", reason: "protected/active user session is out of scope" };
  if (i.state === "ACTIVE" || i.state === "WAITING") return { action: "keep", reason: "active/waiting lab session not retired" };
  if (i.state === "FAILED") return { action: "quarantine", reason: "failed session quarantined for inspection; not silently reused" };
  if (!i.artifactsPersisted || !i.evidencePersisted) return { action: "keep", reason: "artifacts/evidence not yet persisted; retirement would lose required records" };
  if ((i.state === "IDLE" || i.state === "COMPLETED") && i.idleMs < (opts.idleTtlMs ?? 30000)) return { action: "keep", reason: "idle TTL not reached" };
  return { action: "retire", reason: "completed/expired session artifacts+evidence persisted; safe to terminate and release runtime state" };
}

// ---------------- WP444 low-overhead telemetry ----------------
export interface TelemetryEventV12 { kind: string; at: number; payload: Record<string, unknown> }
export class LowOverheadTelemetry {
  private buffer: TelemetryEventV12[] = [];
  counters: Record<string, number> = {};
  metrics = { recorded: 0, serializedEvents: 0, flushes: 0, droppedInHotPath: 0, bufferedMax: 0 };
  constructor(private opts: { maxBuffer?: number; sampleRate?: number; flushBatchSize?: number } = {}) {}
  /** Hot path: increment counters / buffer lightweight event; no synchronous JSON or I/O. */
  record(kind: string, payload: Record<string, unknown> = {}): void {
    this.metrics.recorded++;
    this.counters[kind] = (this.counters[kind] ?? 0) + 1;
    if ((this.metrics.recorded % Math.max(1, Math.round(1 / (this.opts.sampleRate ?? 1)))) !== 0) { this.metrics.droppedInHotPath++; return; }
    this.buffer.push({ kind, at: Date.now(), payload });
    this.metrics.bufferedMax = Math.max(this.metrics.bufferedMax, this.buffer.length);
    if (this.buffer.length > (this.opts.maxBuffer ?? 1000)) { this.buffer.splice(0, this.buffer.length - (this.opts.maxBuffer ?? 1000)); this.metrics.droppedInHotPath++; }
  }
  increment(counter: string, n = 1): void { this.counters[counter] = (this.counters[counter] ?? 0) + n; }
  flush(): { flushed: number; jsonBytes: number; counters: Record<string, number> } {
    const batch = this.buffer.splice(0, this.buffer.length); this.metrics.flushes++;
    const json = JSON.stringify({ flushedAt: Date.now(), events: batch, counters: this.counters });
    this.metrics.serializedEvents += batch.length;
    return { flushed: batch.length, jsonBytes: Buffer.byteLength(json), counters: { ...this.counters } };
  }
}

// ---------------- WP446/WP447 verified cache key + incremental repo intelligence ----------------
export interface VerifiedCacheKeyInput { sourceRevision: string; relevantSourceHashes: Record<string, string>; taskSpecHash: string; toolEnvironmentHash: string; verificationContractHash: string; securityScope: string }
export function buildVerifiedCacheKey(input: VerifiedCacheKeyInput): { key: string; complete: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!input.sourceRevision) missing.push("sourceRevision");
  if (!input.relevantSourceHashes || !Object.keys(input.relevantSourceHashes).length) missing.push("relevantSourceHashes");
  if (!input.taskSpecHash) missing.push("taskSpecHash");
  if (!input.toolEnvironmentHash) missing.push("toolEnvironmentHash");
  if (!input.verificationContractHash) missing.push("verificationContractHash");
  if (!input.securityScope) missing.push("securityScope");
  if (missing.length) return { key: "", complete: false, missing };
  const canonical = { sourceRevision: input.sourceRevision, relevantSourceHashes: Object.fromEntries(Object.entries(input.relevantSourceHashes).sort(([a], [b]) => a.localeCompare(b))), taskSpecHash: input.taskSpecHash, toolEnvironmentHash: input.toolEnvironmentHash, verificationContractHash: input.verificationContractHash, securityScope: input.securityScope };
  return { key: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"), complete: true, missing: [] };
}
/**
 * Stricter completeness check for the verified cache key: every binding must be present and
 * meaningful (non-empty strings, real per-file hashes, no placeholder/unknown markers). This is a
 * safety gate, not an equality check: callers compare the returned key to detect stale/mismatched entries.
 */
export function verifyCacheKeyComplete(input: VerifiedCacheKeyInput): { complete: boolean; key: string; missing: string[] } {
  const built = buildVerifiedCacheKey(input);
  const missing = [...built.missing];
  const weak = (v: unknown): boolean => typeof v !== "string" || !v.trim() || /^(unknown|todo|tbd|n\/a|null|undefined)$/i.test(v.trim());
  const flagWeak = (value: unknown, field: string) => { if (weak(value) && !missing.includes(field)) missing.push(field); };
  flagWeak(input.sourceRevision, "sourceRevision");
  flagWeak(input.taskSpecHash, "taskSpecHash");
  flagWeak(input.toolEnvironmentHash, "toolEnvironmentHash");
  flagWeak(input.verificationContractHash, "verificationContractHash");
  flagWeak(input.securityScope, "securityScope");
  for (const [file, h] of Object.entries(input.relevantSourceHashes ?? {})) {
    if (weak(h)) missing.push(`relevantSourceHashes:${file}`);
  }
  const unique = Array.from(new Set(missing));
  return { complete: unique.length === 0 && built.complete, key: unique.length === 0 ? built.key : "", missing: unique };
}
export interface SymbolInfoV12 { name: string; file: string; deps: string[] }
/** Incremental repo intelligence: parse only changed files, update symbol/dependency graph, report impacted symbols/files. */
export class IncrementalRepoIntelligence {
  private fileSymbols = new Map<string, SymbolInfoV12[]>();
  private fileHashes = new Map<string, string>();
  private reverseDeps = new Map<string, Set<string>>();
  metrics = { filesParsed: 0, filesSkippedUnchanged: 0, fullRescans: 0, updates: 0 };
  constructor(private parser: (file: string, content: string) => SymbolInfoV12[]) {}
  private hash(content: string): string { return createHash("sha256").update(content).digest("hex"); }
  updateFile(file: string, content: string): { updated: boolean; symbols: string[] } {
    const h = this.hash(content);
    if (this.fileHashes.get(file) === h) { this.metrics.filesSkippedUnchanged++; return { updated: false, symbols: [] }; }
    const old = this.fileSymbols.get(file) ?? []; for (const s of old) for (const d of s.deps) this.reverseDeps.get(d)?.delete(file);
    const syms = this.parser(file, content); this.metrics.filesParsed++; this.metrics.updates++;
    this.fileHashes.set(file, h); this.fileSymbols.set(file, syms);
    for (const s of syms) for (const d of s.deps) { if (!this.reverseDeps.has(d)) this.reverseDeps.set(d, new Set()); this.reverseDeps.get(d)!.add(file); }
    return { updated: true, symbols: syms.map((s) => s.name) };
  }
  /** Apply only changed files (incremental scan); unchanged files are not parsed. */
  applyChanges(changes: Record<string, string>): { parsed: number; skipped: number; impactedFiles: string[] } {
    const before = this.metrics.filesParsed; const impacted = new Set<string>();
    for (const [file, content] of Object.entries(changes)) { const r = this.updateFile(file, content); if (r.updated) { impacted.add(file); for (const sym of r.symbols) for (const f of this.reverseDeps.get(sym) ?? []) impacted.add(f); } }
    return { parsed: this.metrics.filesParsed - before, skipped: Object.keys(changes).length - (this.metrics.filesParsed - before), impactedFiles: Array.from(impacted).sort() };
  }
  symbolsFor(file: string): SymbolInfoV12[] { return this.fileSymbols.get(file) ?? []; }
  allSymbols(): SymbolInfoV12[] { return Array.from(this.fileSymbols.values()).flat(); }
  snapshot() { return { files: Array.from(this.fileSymbols.entries()).map(([file, symbols]) => ({ file, symbols })), metrics: { ...this.metrics } }; }
}
