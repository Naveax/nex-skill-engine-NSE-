/**
 * V12 WP422-WP436: virtual intelligence runtime.
 * Logical agents are separate from physical model sessions; physical sessions materialize lazily
 * only when real inference is required. Includes task-affinity scheduling, shared immutable/CAS
 * context + copy-on-write overlays, singleflight, incremental initialization reuse, lazy tool/MCP
 * loading, lightweight worker path selection, micro-task fusion and adaptive task granularity.
 * Deterministic engine; production flags default OFF.
 */
import { createHash } from "node:crypto";

export type LogicalExecutionState = "LOGICAL_CREATED" | "WAITING" | "DETERMINISTIC_DONE" | "MATERIALIZED" | "VERIFIED" | "FAILED" | "CANCELLED" | "REUSED";
export interface LogicalAgent {
  id: string;
  role: "ROOT_MASTER" | "DOMAIN_MASTER" | "SUB_MASTER" | "WORKER" | "VERIFIER" | "REPAIR_WORKER" | "INTEGRATOR";
  parentId: string | null;
  masterId: string | null;
  taskId: string;
  capabilities: string[];
  contextRefs: string[];
  artifactRefs: string[];
  verificationPolicy: "none" | "deterministic" | "independent_verifier" | "hidden_verifier";
  executionState: LogicalExecutionState;
  physicalSessionID: string | null;
  model?: string;
  deterministicResult?: unknown;
  createdAt: number;
  lineage: string[];
}
export interface PhysicalSlotBackend {
  createSession(input: { agentId: string; taskId: string; model: string; workspace: string }): Promise<{ sessionID: string }>;
}
export interface MaterializationInput {
  cacheHit: boolean;
  deterministicOpSupported: boolean;
  duplicateOf?: string | null;
  artifactReusable: boolean;
  requirementSatisfied: boolean;
  pureScheduling: boolean;
  dependencyNotification: boolean;
  deterministicVerification: boolean;
  needsInference: boolean;
}
export interface MaterializationDecision { materialize: boolean; reason: string; avoidanceType: string | null }
export type AvoidanceType = "verified_cache_hit" | "deterministic_operation" | "duplicate_subscription" | "artifact_reuse" | "requirement_satisfied" | "pure_scheduling" | "dependency_notification" | "deterministic_verification";

/** Decide without opening a physical session. Order is deterministic-first, then dedup/reuse, inference last. */
export function decideMaterialization(input: MaterializationInput): MaterializationDecision {
  if (input.cacheHit) return { materialize: false, reason: "verified cache hit with validity match", avoidanceType: "verified_cache_hit" };
  if (input.deterministicOpSupported) return { materialize: false, reason: "deterministic operation supported locally", avoidanceType: "deterministic_operation" };
  if (input.duplicateOf) return { materialize: false, reason: `duplicate task subscription; attach to existing logical/result ${input.duplicateOf}`, avoidanceType: "duplicate_subscription" };
  if (input.requirementSatisfied) return { materialize: false, reason: "requirement already satisfied", avoidanceType: "requirement_satisfied" };
  if (input.artifactReusable) return { materialize: false, reason: "verified artifact reuse", avoidanceType: "artifact_reuse" };
  if (input.pureScheduling) return { materialize: false, reason: "pure scheduling handled deterministically", avoidanceType: "pure_scheduling" };
  if (input.dependencyNotification) return { materialize: false, reason: "dependency notification handled deterministically", avoidanceType: "dependency_notification" };
  if (input.deterministicVerification) return { materialize: false, reason: "deterministic verification needs no model session", avoidanceType: "deterministic_verification" };
  if (!input.needsInference) return { materialize: false, reason: "no inference required", avoidanceType: "pure_scheduling" };
  return { materialize: true, reason: "real model inference required; physical session may materialize within slot capacity", avoidanceType: null };
}

export interface VirtualRuntimeMetrics {
  logicalAgentsCreated: number; physicalSessionsCreated: number; materializationsAvoided: number; avoidedByType: Record<string, number>;
  peakPhysicalSlots: number; activePhysicalSlots: number; physicalSessionsRetired: number; deterministicCompleted: number; duplicateAttachments: number;
  noArtificialLogicalAgentCap: true;
}
export class VirtualAgentRuntime {
  private agents = new Map<string, LogicalAgent>();
  private physical = new Map<string, { agentId: string; taskId: string; sessionID: string; model: string; state: "ACTIVE" | "IDLE" | "RETIRED" }>();
  private taskDedup = new Map<string, string>();
  private counter = 0;
  readonly metrics: VirtualRuntimeMetrics = { logicalAgentsCreated: 0, physicalSessionsCreated: 0, materializationsAvoided: 0, avoidedByType: {}, peakPhysicalSlots: 0, activePhysicalSlots: 0, physicalSessionsRetired: 0, deterministicCompleted: 0, duplicateAttachments: 0, noArtificialLogicalAgentCap: true };
  constructor(private backend: PhysicalSlotBackend, private opts: { maxPhysicalSlots: number; now?: () => number }) {}
  private now() { return (this.opts.now ?? Date.now)(); }

  /** Create a logical agent with zero physical sessions. No arbitrary cap on logical agent count. */
  createLogicalAgent(input: Omit<LogicalAgent, "executionState" | "physicalSessionID" | "createdAt" | "lineage"> & { duplicateKey?: string }): LogicalAgent {
    const parent = input.parentId ? this.agents.get(input.parentId) : undefined;
    const lineage = parent ? [...parent.lineage, input.id] : [input.id];
    const agent: LogicalAgent = { ...input, executionState: "LOGICAL_CREATED", physicalSessionID: null, createdAt: this.now(), lineage };
    this.agents.set(agent.id, agent);
    this.metrics.logicalAgentsCreated++;
    if (input.duplicateKey && this.taskDedup.has(input.duplicateKey) && this.taskDedup.get(input.duplicateKey) !== agent.id) {
      const target = this.taskDedup.get(input.duplicateKey)!;
      agent.executionState = "REUSED"; agent.physicalSessionID = null;
      (agent as any).duplicateOf = target;
      this.metrics.duplicateAttachments++;
      this.metrics.materializationsAvoided++;
      this.metrics.avoidedByType.duplicate_subscription = (this.metrics.avoidedByType.duplicate_subscription ?? 0) + 1;
    } else if (input.duplicateKey) this.taskDedup.set(input.duplicateKey, agent.id);
    return agent;
  }
  get(id: string): LogicalAgent | undefined { return this.agents.get(id); }
  listLogical(): LogicalAgent[] { return Array.from(this.agents.values()); }
  listPhysical() { return Array.from(this.physical.values()); }

  /** Apply lazy materialization: deterministic/dedup/cache paths stay virtual; only inference materializes a session. */
  async materializeAgent(agent: LogicalAgent, input: MaterializationInput & { model?: string; workspace?: string }, deterministicResult?: unknown): Promise<{ materialized: boolean; decision: MaterializationDecision; sessionID?: string }> {
    const decision = decideMaterialization(input);
    if (!decision.materialize) {
      agent.executionState = decision.avoidanceType === "duplicate_subscription" ? "REUSED" : "DETERMINISTIC_DONE";
      agent.deterministicResult = deterministicResult;
      this.metrics.materializationsAvoided++;
      const key = decision.avoidanceType ?? "other";
      this.metrics.avoidedByType[key] = (this.metrics.avoidedByType[key] ?? 0) + 1;
      if (decision.avoidanceType !== "duplicate_subscription") this.metrics.deterministicCompleted++;
      return { materialized: false, decision };
    }
    // Physical slot mapping: never exceed real slot capacity; logical agents wait.
    if (this.physical.size >= this.opts.maxPhysicalSlots) {
      agent.executionState = "WAITING";
      throw new Error(`physical slot capacity ${this.opts.maxPhysicalSlots} reached; logical agent ${agent.id} waits (logical agents remain virtual)`);
    }
    const model = input.model ?? agent.model ?? "free/unspecified";
    const workspace = input.workspace ?? ".";
    const res = await this.backend.createSession({ agentId: agent.id, taskId: agent.taskId, model, workspace });
    agent.model = model; agent.physicalSessionID = res.sessionID; agent.executionState = "MATERIALIZED";
    this.physical.set(agent.id, { agentId: agent.id, taskId: agent.taskId, sessionID: res.sessionID, model, state: "ACTIVE" });
    this.metrics.physicalSessionsCreated++;
    this.metrics.activePhysicalSlots = this.physical.size;
    this.metrics.peakPhysicalSlots = Math.max(this.metrics.peakPhysicalSlots, this.physical.size);
    return { materialized: true, decision, sessionID: res.sessionID };
  }
  /** Idle physical session (agent waiting does not hold inference slot). */
  markWaiting(agentId: string): void { const p = this.physical.get(agentId); if (p) p.state = "IDLE"; else { const a = this.agents.get(agentId); if (a) a.executionState = "WAITING"; } }
  retirePhysical(agentId: string, reason = "session retirement policy"): boolean {
    const p = this.physical.get(agentId); if (!p) return false;
    p.state = "RETIRED"; this.physical.delete(agentId); this.metrics.physicalSessionsRetired++; this.metrics.activePhysicalSlots = this.physical.size;
    const a = this.agents.get(agentId); if (a) { a.physicalSessionID = null; a.executionState = "VERIFIED"; (a as any).retiredReason = reason; }
    return true;
  }
  finishAgent(agentId: string, success: boolean): void { const a = this.agents.get(agentId); if (a) a.executionState = success ? "VERIFIED" : "FAILED"; }

  /** Bind logical organization to physical inference slots given provider/hardware capacity (not a logical agent cap). */
  planSlotMapping(logicalAgentIds: string[], physicalCapacity: number): { slots: number; logical: number; batches: string[][]; note: string } {
    if (!(physicalCapacity >= 1)) throw new Error("physicalCapacity must be >= 1");
    const logical = logicalAgentIds.length; const batches: string[][] = [];
    for (let i = 0; i < logical; i += physicalCapacity) batches.push(logicalAgentIds.slice(i, i + physicalCapacity));
    return { slots: physicalCapacity, logical, batches, note: "logical agents are scheduled over bounded physical inference slots; logical count is never treated as concurrent API calls" };
  }
}

// ---------------- WP425 task-affinity scheduler ----------------
export interface AffinityScope { taskLineage: string; repoRevision: string; permissionScope: string; model: string; contextVersion: string; instructionsHash: string; dataClassification: "public" | "synthetic" | "private" | "sensitive" }
export interface AffinityDecision { reuse: boolean; reason: string; mismatches: string[] }
export function canReuseSessionForTask(previous: AffinityScope, next: AffinityScope): AffinityDecision {
  const mismatches: string[] = [];
  if (previous.taskLineage !== next.taskLineage) mismatches.push("taskLineage");
  if (previous.repoRevision !== next.repoRevision) mismatches.push("repoRevision");
  if (previous.permissionScope !== next.permissionScope) mismatches.push("permissionScope");
  if (previous.model !== next.model) mismatches.push("model");
  if (previous.contextVersion !== next.contextVersion) mismatches.push("contextVersion");
  if (previous.instructionsHash !== next.instructionsHash) mismatches.push("instructionsHash");
  if (previous.dataClassification !== next.dataClassification) mismatches.push("dataClassification");
  return { reuse: mismatches.length === 0, mismatches, reason: mismatches.length === 0 ? "affinity match within same task lineage and security scope" : `refuse reuse: ${mismatches.join(", ")} mismatch; independent/fresh session required` };
}
export class TaskAffinityScheduler {
  private sessions = new Map<string, { sessionId: string; scope: AffinityScope; taskIds: Set<string> }>();
  private assignments: Array<{ taskId: string; sessionId: string; reused: boolean; reason: string }> = [];
  register(sessionId: string, scope: AffinityScope, initialTaskId: string): void { this.sessions.set(sessionId, { sessionId, scope, taskIds: new Set([initialTaskId]) }); }
  schedule(taskId: string, scope: AffinityScope): { sessionId: string | null; reused: boolean; reason: string; mismatches: string[] } {
    for (const s of this.sessions.values()) {
      const d = canReuseSessionForTask(s.scope, scope);
      if (d.reuse) { s.taskIds.add(taskId); this.assignments.push({ taskId, sessionId: s.sessionId, reused: true, reason: d.reason }); return { sessionId: s.sessionId, reused: true, reason: d.reason, mismatches: [] }; }
    }
    // No compatible session: caller must create a fresh session (not bound here); record refusal reason for closest candidate.
    const closest = Array.from(this.sessions.values())[0];
    const mism = closest ? canReuseSessionForTask(closest.scope, scope).mismatches : ["no existing session"];
    this.assignments.push({ taskId, sessionId: "", reused: false, reason: `no affinity match (${mism.join(",")}); fresh session required` });
    return { sessionId: null, reused: false, reason: `no affinity match; fresh session required`, mismatches: mism };
  }
  log() { return [...this.assignments]; }
  sessionTaskCount(sessionId: string): number { return this.sessions.get(sessionId)?.taskIds.size ?? 0; }
}

// ---------------- WP427/WP428 shared immutable context + copy-on-write ----------------
export interface ImmutableContextEntry { hash: string; scopeKey: string; kind: "repo_structure" | "architecture_graph" | "verified_interface" | "tool_schema" | "dependency_graph" | "policy" | "other"; content: string; bytes: number; refs: number; createdAt: number }
export interface ContextScope { repoRevision: string; path: string }
export function contextHash(scope: ContextScope, content: string): string { return createHash("sha256").update(`${scope.repoRevision}\n${scope.path}\n${content}`).digest("hex"); }
export class SharedImmutableContextStore {
  private entries = new Map<string, ImmutableContextEntry>();
  private byScope = new Map<string, string>();
  metrics = { puts: 0, deduped: 0, hits: 0, misses: 0, uniqueBytes: 0, logicalBytes: 0, savedBytes: 0 };
  scopeKey(scope: ContextScope) { return `${scope.repoRevision}::${scope.path}`; }
  put(scope: ContextScope, content: string, kind: ImmutableContextEntry["kind"] = "other"): ImmutableContextEntry {
    const hash = contextHash(scope, content); const bytes = Buffer.byteLength(content); const sk = this.scopeKey(scope);
    this.metrics.puts++; this.metrics.logicalBytes += bytes;
    const existing = this.entries.get(hash);
    if (existing) { existing.refs++; this.byScope.set(sk, hash); this.metrics.deduped++; this.metrics.savedBytes += bytes; return existing; }
    const entry: ImmutableContextEntry = { hash, scopeKey: sk, kind, content, bytes, refs: 1, createdAt: Date.now() };
    this.entries.set(hash, entry); this.byScope.set(sk, hash); this.metrics.uniqueBytes += bytes; return entry;
  }
  /** Lookup requires exact repo revision + path; stale revision returns null (never reuses stale repository facts). */
  get(scope: ContextScope): ImmutableContextEntry | null {
    const h = this.byScope.get(this.scopeKey(scope)); if (!h) { this.metrics.misses++; return null; }
    const e = this.entries.get(h); if (!e || e.scopeKey !== this.scopeKey(scope)) { this.metrics.misses++; return null; }
    this.metrics.hits++; return e;
  }
  entry(hash: string): ImmutableContextEntry | null { return this.entries.get(hash) ?? null; }
  // COW overlay: base immutable entry hash + task-specific overlay keys; writes never mutate base.
  createOverlay(baseHash: string): CopyOnWriteContextOverlay | null { const base = this.entries.get(baseHash); return base ? new CopyOnWriteContextOverlay(base) : null; }
}
export class CopyOnWriteContextOverlay {
  private overlay = new Map<string, string | null>();
  constructor(readonly base: ImmutableContextEntry) {}
  read(key: string): string | null {
    if (this.overlay.has(key)) return this.overlay.get(key) ?? null;
    if (key === this.base.scopeKey || key === this.base.hash) return this.base.content;
    return null;
  }
  write(key: string, value: string): void { this.overlay.set(key, value); }
  delete(key: string): void { this.overlay.set(key, null); }
  materialize(): { baseHash: string; changes: Record<string, string | null>; entries: Record<string, string | null> } {
    const changes = Object.fromEntries(this.overlay.entries());
    return { baseHash: this.base.hash, changes, entries: { [this.base.hash]: this.base.content, ...changes } };
  }
  serializationBytes(): number { return Buffer.byteLength(JSON.stringify(Object.fromEntries(this.overlay.entries()))); }
  isolationCheck(): { baseUnchanged: boolean; keys: string[] } { return { baseUnchanged: this.base.content === this.base.content && this.base.hash === contextHash({ repoRevision: this.base.scopeKey.split("::")[0], path: this.base.scopeKey.split("::").slice(1).join("::") }, this.base.content), keys: Array.from(this.overlay.keys()) }; }
}

// ---------------- WP430 singleflight / WP431 incremental init / WP432 lazy tools ----------------
export class SingleFlight<K, V> {
  private inflight = new Map<K, Promise<V>>();
  metrics = { calls: 0, executions: 0, coalesced: 0 };
  async run(key: K, fn: () => Promise<V>): Promise<V> {
    this.metrics.calls++;
    const existing = this.inflight.get(key);
    if (existing) { this.metrics.coalesced++; return existing; }
    this.metrics.executions++;
    const p = (async () => { try { return await fn(); } finally { this.inflight.delete(key); } })();
    this.inflight.set(key, p); return p;
  }
}
export interface InitScope { configHash: string; toolMetadataHash: string; skillMetadataVersion: string; staticPolicyHash: string }
export class IncrementalInitializationCache {
  private cache = new Map<string, { value: unknown; scope: InitScope; key: string }>();
  metrics = { lookups: 0, hits: 0, misses: 0, invalidations: 0, reusedEntries: 0 };
  private key(s: InitScope) { return createHash("sha256").update(JSON.stringify([s.configHash, s.toolMetadataHash, s.skillMetadataVersion, s.staticPolicyHash])).digest("hex"); }
  get<T>(entryKey: string, scope: InitScope): T | null {
    this.metrics.lookups++; const ck = `${entryKey}:${this.key(scope)}`; const e = this.cache.get(ck);
    if (!e) { this.metrics.misses++; return null; }
    if (e.key !== this.key(scope) || JSON.stringify(e.scope) !== JSON.stringify(scope)) { this.cache.delete(ck); this.metrics.invalidations++; this.metrics.misses++; return null; }
    this.metrics.hits++; this.metrics.reusedEntries++; return e.value as T;
  }
  set(entryKey: string, scope: InitScope, value: unknown): void { this.cache.set(`${entryKey}:${this.key(scope)}`, { value, scope: { ...scope }, key: this.key(scope) }); }
  invalidateWhere(pred: (scope: InitScope) => boolean): number { let n = 0; for (const [k, v] of this.cache) if (pred(v.scope)) { this.cache.delete(k); n++; this.metrics.invalidations++; } return n; }
  size(): number { return this.cache.size; }
}
export interface ToolDefinition { name: string; requiredCapabilities: string[]; kind: "local" | "mcp"; load: () => Promise<string>; }
export class LazyToolRegistry {
  private tools = new Map<string, ToolDefinition>(); private loaded = new Map<string, Promise<string>>();
  metrics = { registered: 0, resolvedRequests: 0, loaded: 0, skippedNeverRequested: 0, permissionDenied: 0, mcpLoaded: 0 };
  register(t: ToolDefinition): void { this.tools.set(t.name, t); this.metrics.registered++; }
  /** Only requested tools that are permitted and actually needed get initialized; others remain lazy/unloaded. */
  async resolve(agentCapabilities: string[], requestedTools: string[]): Promise<{ loaded: string[]; denied: Array<{ tool: string; missing: string[] }>; skipped: number }> {
    const loaded: string[] = []; const denied: Array<{ tool: string; missing: string[] }> = [];
    const caps = new Set(agentCapabilities);
    for (const name of requestedTools) {
      this.metrics.resolvedRequests++;
      const td = this.tools.get(name); if (!td) { denied.push({ tool: name, missing: ["unknown_tool"] }); this.metrics.permissionDenied++; continue; }
      const missing = td.requiredCapabilities.filter((c) => !caps.has(c));
      if (missing.length) { denied.push({ tool: name, missing }); this.metrics.permissionDenied++; continue; }
      if (!this.loaded.has(name)) { this.loaded.set(name, td.load()); this.metrics.loaded++; if (td.kind === "mcp") this.metrics.mcpLoaded++; }
      await this.loaded.get(name); loaded.push(name);
    }
    this.metrics.skippedNeverRequested = Math.max(0, this.tools.size - this.loaded.size);
    return { loaded, denied, skipped: this.metrics.skippedNeverRequested };
  }
  isLoaded(name: string): boolean { return this.loaded.has(name); }
  loadedCount(): number { return this.loaded.size; }
}

// ---------------- WP433-WP434 lightweight worker / direct adapter status ----------------
export type TaskKind = "classification" | "structured_extraction" | "small_review" | "error_categorization" | "minimal_patch" | "verification_reasoning" | "full_agent";
export function selectWorkerExecutionPath(kind: TaskKind, opts: { toolsRequired?: boolean; officialDirectProviderContract?: "none" | "documented" | "authorized" } = {}): { path: "lightweight_worker" | "full_opencode_agent"; directProvider: "BLOCKED" | "AVAILABLE_NOT_AUTHORIZED" | "AUTHORIZED_OFFICIAL_API"; reason: string } {
  const lightweight: TaskKind[] = ["classification", "structured_extraction", "small_review", "error_categorization", "verification_reasoning"];
  const direct = opts.officialDirectProviderContract === "authorized" ? "AUTHORIZED_OFFICIAL_API" : opts.officialDirectProviderContract === "documented" ? "AVAILABLE_NOT_AUTHORIZED" : "BLOCKED";
  if (lightweight.includes(kind) && !opts.toolsRequired) return { path: "lightweight_worker", directProvider: direct, reason: "no broad tool loop required; lightweight official API path acceptable; direct provider adapter status recorded" };
  if (kind === "minimal_patch" && !opts.toolsRequired) return { path: "lightweight_worker", directProvider: direct, reason: "minimal patch generation can use lightweight path without full agent lifecycle" };
  return { path: "full_opencode_agent", directProvider: direct, reason: "requires tool execution/agent lifecycle or direct provider access not authorized; use full OpenCode agent path" };
}

// ---------------- WP435-WP436 microtask fusion + adaptive granularity ----------------
export interface MicroTask { id: string; text: string; contextKey: string; permissionScope: string; verification: string; estimatedTokens: number }
export function planMicroTaskFusion(tasks: MicroTask[], opts: { maxGroupSize?: number; sameContextRequired?: boolean; samePermissionRequired?: boolean } = {}): { groups: Array<{ ids: string[]; fusedPrompt: string; subtaskVerifiers: string[] }>; unfused: string[]; callsSaved: number; note: string } {
  const maxGroup = Math.max(1, opts.maxGroupSize ?? 4);
  const by = new Map<string, MicroTask[]>();
  for (const t of tasks) { const k = `${opts.sameContextRequired === false ? "*" : t.contextKey}::${opts.samePermissionRequired === false ? "*" : t.permissionScope}`; by.set(k, [...(by.get(k) ?? []), t]); }
  const groups: Array<{ ids: string[]; fusedPrompt: string; subtaskVerifiers: string[] }> = []; const unfused: string[] = [];
  for (const [, list] of by) {
    for (let i = 0; i < list.length; i += maxGroup) {
      const chunk = list.slice(i, i + maxGroup);
      if (chunk.length === 1) { unfused.push(chunk[0].id); continue; }
      const fusedPrompt = ["Return a structured JSON array; one result object per subtask id; do not mix subtask answers.", ...chunk.map((t, idx) => `SUBTASK ${t.id}: ${t.text}`)].join("\n");
      groups.push({ ids: chunk.map((t) => t.id), fusedPrompt, subtaskVerifiers: chunk.map((t) => t.verification) });
    }
  }
  return { groups, unfused, callsSaved: groups.reduce((a, g) => a + (g.ids.length - 1), 0), note: "Each subtask result must be verified separately; fuse only same-context/same-permission small tasks; do not fuse large reasoning tasks." };
}
export interface GranularityFeatures { admissionOverheadMs: number; reasoningDifficulty: 1 | 2 | 3 | 4 | 5; contextOverlap: number; verificationCostMs: number; parallelismOpportunity: number; dependencyCoupling: number; taskSizeTokens: number }
export function chooseTaskGranularity(f: GranularityFeatures): { granularity: "fuse_microtasks" | "keep_single" | "split_large"; reason: string; expectedAdmissionSavingMs: number } {
  if (f.taskSizeTokens <= 500 && f.reasoningDifficulty <= 2 && f.contextOverlap >= 0.5 && f.admissionOverheadMs > f.verificationCostMs) return { granularity: "fuse_microtasks", reason: "small low-reasoning tasks with high context overlap: admission overhead dominates; fuse same-scope microtasks and verify separately", expectedAdmissionSavingMs: f.admissionOverheadMs };
  if (f.taskSizeTokens >= 4000 && f.parallelismOpportunity >= 3 && f.dependencyCoupling <= 0.4) return { granularity: "split_large", reason: "large independent task with parallel width: split to expose parallelism; keep integration verification", expectedAdmissionSavingMs: 0 };
  return { granularity: "keep_single", reason: "balance reasoning coherence vs admission/verification overhead; do not over-split or fuse dissimilar work", expectedAdmissionSavingMs: 0 };
}
