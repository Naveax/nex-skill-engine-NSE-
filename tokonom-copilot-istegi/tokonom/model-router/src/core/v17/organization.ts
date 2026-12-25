/**
 * V17 native child-session bridge + recursive multi-master organization + live visibility.
 *
 * Composes existing OpenCode V2 session APIs and the V15/V14/V13 runtimes (no duplicate engine):
 *  - physical/native child sessions are created ONLY when real inference is required, through an
 *    explicit NativeSessionAdapter (OpenCode implementation uses parentID + actual model ref);
 *  - logical agents (coordinators/analysts without session) and explicitly simulated bench agents
 *    are recorded distinctly and never obtain a fabricated session id;
 *  - recursive MASTER -> SUB_MASTER -> WORKER organizations enforce inherited hard constraints
 *    (child cannot exceed parent budget/permissions/concurrency/scope);
 *  - typed bus (QUESTION/ANSWER/ARTIFACT/TASK_TRANSFER), shared resource pool/critical-path
 *    scheduling, checkpoint boundaries, interactive controls with audit trail, verification gates
 *    that no profile can bypass;
 *  - every real/unknown token/cost value is recorded without fabrication; missing usage stays null.
 */
import { randomUUID } from "node:crypto";
import type { OpenCodeService } from "../service.ts";
import type { ModelRef } from "../types.ts";
import {
  DynamicHybridController, PROFILE_CONTRACTS, UnknownProfileError, ConstraintViolationError,
  assertVerificationGate, evaluateVerificationGate, mergeChildConstraints, planProfileTransition, resolveProfileName,
  type CoreProfileId, type EffectivePolicy, type HybridDecision, type ProfileId, type TaskSignalsV17, type UserHardConstraints,
} from "./profiles.ts";

export const V17_ORGANIZATION_SCHEMA = "v17.organization.snapshot.1";

// ---------------- Native child session adapter ----------------

export interface NativePromptTokenCounts { input: number; output: number; reasoning: number; cacheRead: number }

export interface NativePromptResult {
  ok: boolean;
  outputText: string;
  finishReason: string | null;
  tokens: NativePromptTokenCounts | null;
  tokensKnown: boolean;
  listCostUsd: number | null;
  costKnown: boolean;
  servedModels: string[];
  assistantMessages: number;
  toolCalls: number;
  error?: string;
}

export interface NativeSessionAdapter {
  readonly kind: string;
  createSession(input: { title: string; parentSessionId?: string | null; workspace?: string | null; actualModel: string; metadata?: Record<string, unknown>; permissions?: string[] }): Promise<{ sessionId: string }>;
  promptSession(sessionId: string, text: string, opts: { metadata?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal }): Promise<NativePromptResult>;
  interruptSession?(sessionId: string): Promise<void>;
  deleteSession?(sessionId: string): Promise<boolean>;
  switchModel?(sessionId: string, actualModel: string): Promise<void>;
}

export function parseActualModelRef(ref: string): ModelRef {
  let rest = String(ref ?? "").trim();
  if (!rest) throw new Error("actual model ref is empty");
  let variant: string | undefined;
  const hash = rest.indexOf("#");
  if (hash >= 0) { variant = rest.slice(hash + 1) || undefined; rest = rest.slice(0, hash); }
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) throw new Error(`actual model ref must be provider/model: '${ref}'`);
  return { providerID: rest.slice(0, slash), id: rest.slice(slash + 1), ...(variant ? { variant } : {}) };
}

function extractNativeText(entries: any[]): string {
  const parts: string[] = [];
  for (const m of entries) {
    if (m?.type !== "assistant") continue;
    const content = m.content ?? m.parts ?? [];
    if (!Array.isArray(content)) continue;
    for (const p of content) if (p?.type === "text" && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("\n");
}

export interface PolicyPermissionRule { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/**
 * WP709 mapping from Model Router abstract policy permissions to OpenCode V2 Permission.Rule[]
 * ({action,resource,effect}; validated against /openapi.json on installed 2.6.6).
 * Rules are ordered as a fail-closed overlay: catch-all deny first, then explicit capability allows,
 * then specific protected-resource denies (OpenCode applies session rules on top of agent rules).
 */
export function policyPermissionsToOpenCodeRules(permissions: string[] | null | undefined): PolicyPermissionRule[] | undefined {
  if (permissions === null || permissions === undefined) return undefined;
  const p = new Set(permissions.map((x) => String(x).toLowerCase()));
  const canRead = p.has("read") || p.has("read-only") || p.has("readonly");
  const canWrite = p.has("write") || p.has("edit");
  const canExec = p.has("shell") || p.has("exec") || p.has("bash");
  const canNetwork = p.has("network") || p.has("webfetch") || p.has("web");
  const canDelegate = p.has("delegate") || p.has("task") || p.has("agents");
  const canSecrets = p.has("secrets") || p.has("read-secrets");
  const rules: PolicyPermissionRule[] = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "allow" },
  ];
  if (canRead) rules.push({ action: "read", resource: "*", effect: "allow" });
  if (canWrite) rules.push({ action: "edit", resource: "*", effect: "allow" }, { action: "write", resource: "*", effect: "allow" });
  if (canExec) rules.push({ action: "bash", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "allow" });
  if (canNetwork) rules.push({ action: "webfetch", resource: "*", effect: "allow" });
  if (canDelegate) rules.push({ action: "task", resource: "*", effect: "allow" });
  if (!canSecrets) {
    rules.push(
      { action: "read", resource: "*.env", effect: "deny" },
      { action: "read", resource: "*.env.*", effect: "deny" },
      { action: "read", resource: "*secret*", effect: "deny" },
      { action: "read", resource: "*credential*", effect: "deny" },
      { action: "read", resource: "*token*", effect: "deny" },
    );
  }
  // Read-only policy must also deny write/edit explicitly after the catch-all deny re-allow ordering.
  if (!canWrite) rules.push({ action: "edit", resource: "*", effect: "deny" }, { action: "write", resource: "*", effect: "deny" });
  if (!canExec) rules.push({ action: "bash", resource: "*", effect: "deny" }, { action: "shell", resource: "*", effect: "deny" });
  if (!canNetwork) rules.push({ action: "webfetch", resource: "*", effect: "deny" });
  return rules;
}

/** Real OpenCode V2 session API implementation: child sessions use explicit parentID + actual model ref. */
export class OpenCodeNativeSessionAdapter implements NativeSessionAdapter {
  readonly kind = "opencode-native";
  private readonly svc: OpenCodeService;
  private readonly pollIntervalMs: number;
  constructor(opts: { service: OpenCodeService; pollIntervalMs?: number }) { this.svc = opts.service; this.pollIntervalMs = opts.pollIntervalMs ?? 250; }

  async createSession(input: { title: string; parentSessionId?: string | null; workspace?: string | null; actualModel: string; metadata?: Record<string, unknown>; permissions?: string[] }): Promise<{ sessionId: string }> {
    const model = parseActualModelRef(input.actualModel);
    const body: any = {
      title: input.title,
      ...(input.parentSessionId ? { parentID: input.parentSessionId } : {}),
      agent: "build",
      model,
      location: input.workspace ? { directory: input.workspace } : undefined,
      ...(input.permissions ? { permissions: policyPermissionsToOpenCodeRules(input.permissions) } : {}),
      metadata: { v17: true, ...(input.permissions ? { policyPermissions: input.permissions } : {}), ...(input.metadata ?? {}) },
    };
    const res = await this.svc.createSession(body, 30000);
    const id = res?.data?.id ?? res?.id;
    if (!id) throw new Error("OpenCode createSession returned no session id");
    return { sessionId: String(id) };
  }

  async promptSession(sessionId: string, text: string, opts: { metadata?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<NativePromptResult> {
    const t0 = Date.now(); const timeoutMs = opts.timeoutMs ?? 120000;
    if (opts.signal?.aborted) return { ok: false, outputText: "", finishReason: "cancelled", tokens: null, tokensKnown: false, listCostUsd: null, costKnown: false, servedModels: [], assistantMessages: 0, toolCalls: 0, error: "cancelled before prompt" };
    try {
      await this.svc.promptSession(sessionId, text, { metadata: { v17: true, ...(opts.metadata ?? {}) } }, 15000);
      let ctx: any[] = []; let timedOut = false; let cancelled = false;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (opts.signal?.aborted) { cancelled = true; break; }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        if (opts.signal?.aborted) { cancelled = true; break; }
        try {
          const c = await this.svc.request<any>("GET", `/api/session/${encodeURIComponent(sessionId)}/context`, undefined, 8000).catch(() => null);
          const raw = c?.data ?? c; ctx = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
        } catch { /* keep polling */ }
        const assistant = ctx.filter((m: any) => m?.type === "assistant");
        const idle = ctx.find((m: any) => m?.type === "idle");
        let running = false;
        try { const act = await this.svc.listActive(4000); const map = act?.data ?? act ?? {}; running = !!map[sessionId]; } catch {}
        if (idle && (idle.outcome || "").length) break;
        if (!running && assistant.length > 0 && (assistant[assistant.length - 1]?.finish === "stop" || assistant[assistant.length - 1]?.finish === "tool-calls")) break;
      }
      if (Date.now() >= deadline) timedOut = true;
      if (cancelled) { try { await this.svc.interruptSession(sessionId, 4000); } catch {} }
      const assistant = ctx.filter((m: any) => m?.type === "assistant");
      const idle = ctx.find((m: any) => m?.type === "idle");
      let tokensKnown = false; const tokens: NativePromptTokenCounts = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
      let costKnown = false; let listCost = 0; let toolCalls = 0;
      const served = new Set<string>();
      for (const m of assistant) {
        if (m?.tokens && typeof m.tokens === "object") {
          tokensKnown = true;
          tokens.input += Number(m.tokens.input ?? 0); tokens.output += Number(m.tokens.output ?? 0);
          tokens.reasoning += Number(m.tokens.reasoning ?? 0); tokens.cacheRead += Number(m.tokens.cache?.read ?? m.tokens.cacheRead ?? 0);
        }
        if (typeof m?.cost === "number" && Number.isFinite(m.cost)) { costKnown = true; listCost += m.cost; }
        if (m?.model?.providerID && m?.model?.id) served.add(`${m.model.providerID}/${m.model.id}`);
        const content = Array.isArray(m?.content) ? m.content : [];
        for (const p of content) if (p?.type === "tool" || p?.type === "tool-invocation" || p?.type === "tool_call") toolCalls++;
      }
      const outputText = extractNativeText(ctx);
      const ok = !timedOut && !cancelled && assistant.length > 0 && idle?.outcome !== "failed";
      return {
        ok, outputText, finishReason: timedOut ? "timeout" : cancelled ? "cancelled" : (assistant[assistant.length - 1]?.finish ?? idle?.outcome ?? null),
        tokens: tokensKnown ? tokens : null, tokensKnown, listCostUsd: costKnown ? Number(listCost.toFixed(8)) : null, costKnown,
        servedModels: Array.from(served), assistantMessages: assistant.length, toolCalls,
        ...(ok ? {} : { error: timedOut ? "prompt timed out" : cancelled ? "prompt cancelled" : idle?.outcome ?? "no assistant response" }),
      };
    } catch (e: any) {
      return { ok: false, outputText: "", finishReason: "error", tokens: null, tokensKnown: false, listCostUsd: null, costKnown: false, servedModels: [], assistantMessages: 0, toolCalls: 0, error: String(e?.message ?? e).slice(0, 300) };
    }
  }

  async interruptSession(sessionId: string): Promise<void> { try { await this.svc.interruptSession(sessionId, 4000); } catch {} }
  async deleteSession(sessionId: string): Promise<boolean> { return this.svc.deleteSession(sessionId, 6000); }
  async switchModel(sessionId: string, actualModel: string): Promise<void> { await this.svc.switchModel(sessionId, parseActualModelRef(actualModel), 4000); }
}

// ---------------- Organization records ----------------

export type AgentRole = "MASTER" | "SUB_MASTER" | "WORKER" | "VERIFIER";
export type AgentStatus = "created" | "running" | "completed" | "failed" | "cancelled" | "unprovisioned";
export type ExecutionClass = "simulated" | "logical" | "native_session" | "external_session" | "unprovisioned";
export type VerificationStatus = "not_required" | "pending" | "passed" | "failed";
export type TaskStatus = "pending" | "running" | "completed" | "verified" | "failed" | "cancelled";
export type BusMessageType =
  | "QUESTION" | "ANSWER" | "ARTIFACT" | "TASK_TRANSFER"
  | "REQUEST_ARTIFACT" | "PROVIDE_ARTIFACT" | "REQUEST_SPECIALIST" | "REQUEST_VERIFICATION"
  | "REPORT_FAILURE" | "REPORT_SUCCESS" | "REQUEST_TASK_TRANSFER";

export interface AgentUsage {
  tokens: NativePromptTokenCounts | null;
  tokensKnown: boolean;
  listCostUsd: number | null;
  costKnown: boolean;
  servedModels: string[];
}

export interface AgentTransition { at: number; fromProfile: ProfileId; toProfile: ProfileId; scope: string; reason: string; checkpointId: string | null; userOverride: boolean; allowed: boolean; actualModelBefore: string | null; actualModelAfter: string | null }

export interface OrganizationAgentRecord {
  id: string;
  orgId: string;
  parentId: string | null;
  rootId: string;
  masterId: string | null;
  depth: number;
  role: AgentRole;
  title: string;
  taskId: string | null;
  taskText: string | null;
  executionClass: ExecutionClass;
  physical: boolean;
  simulated: boolean;
  logicalCoordinator: boolean;
  sessionId: string | null;
  ownedSession: boolean;
  parentSessionId: string | null;
  sessionOrigin: "none" | "created" | "external_root" | "unprovisioned";
  unprovisionedReason?: string;
  profileRequested: string;
  profileEffective: ProfileId;
  selectedProfile: CoreProfileId | "computer-use";
  hybrid: boolean;
  hybridReasons: string[];
  pinnedByUser: boolean;
  pinnedProfile: Exclude<ProfileId, "dynamic-hybrid"> | null;
  actualModel: string | null;
  actualProvider: string | null;
  reasoningEffort: string;
  workspace: string | null;
  status: AgentStatus;
  agentConstraints: UserHardConstraints;
  policy: EffectivePolicy;
  usage: AgentUsage;
  verification: { required: boolean; status: VerificationStatus; independent: boolean; evidence: string | null; verifierId: string | null; at: number | null };
  toolCalls: number;
  messages: number;
  files: string[];
  transitions: AgentTransition[];
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string | null;
  metadata?: Record<string, unknown>;
}

export interface OrganizationTaskRecord {
  id: string;
  orgId: string;
  title: string;
  description: string;
  assignedAgentId: string | null;
  status: TaskStatus;
  dependencies: string[];
  priority: number;
  estimatedDurationMs: number;
  onCriticalPath: boolean;
  checkpointId: string | null;
  verification: { status: VerificationStatus; evidence: string | null; independent: boolean; verifierId: string | null; at: number | null };
  attempts: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  evidence?: string | null;
  error?: string | null;
  artifacts?: string[];
}

export interface OrganizationRecord {
  id: string;
  title: string;
  objective: string;
  rootAgentId: string;
  rootSessionId: string | null;
  profileRequested: string;
  constraints: UserHardConstraints;
  policy: EffectivePolicy;
  status: "active" | "completed" | "cancelled" | "failed";
  createdAt: number;
  endedAt?: number;
  metadata?: Record<string, unknown>;
}

export interface BusMessageRecord {
  id: string; at: number; orgId: string; fromAgentId: string; toAgentId: string; fromProvider: string | null; toProvider: string | null; type: BusMessageType; payload: Record<string, unknown>; status: "delivered" | "rejected"; scope: string;
}

export interface AuditRecord { at: number; actor: string; action: string; target: string; detail: string; before?: unknown; after?: unknown; checkpointId?: string | null; authorized?: boolean }

export interface OrganizationEvent { seq: number; at: number; type: string; orgId?: string; agentId?: string; taskId?: string; data?: Record<string, unknown> }

export interface OrganizationOptions { nativeAdapter?: NativeSessionAdapter | null; controller?: DynamicHybridController; now?: () => number; maxEvents?: number }

export class OrganizationLimitError extends Error { constructor(m: string) { super(m); this.name = "OrganizationLimitError"; } }
export class OrganizationControlError extends Error { constructor(m: string) { super(m); this.name = "OrganizationControlError"; } }
export class VerificationFailureError extends Error { constructor(m: string) { super(m); this.name = "VerificationFailureError"; } }

/** Non-throwing clamp of an existing child constraint set under a new parent/org constraint set (used by authorized interactive updates). */
export function clampConstraintsToParent(parent: UserHardConstraints, child: UserHardConstraints): UserHardConstraints {
  const minDef = (a?: number | null, b?: number | null): number | null => {
    const vals = [a, b].filter((v): v is number => v !== null && v !== undefined);
    return vals.length ? Math.min(...vals) : null;
  };
  const out: UserHardConstraints = {};
  out.freeOnly = parent.freeOnly === true || child.freeOnly === true ? true : undefined;
  out.paidAuthorized = parent.paidAuthorized === true && child.paidAuthorized !== false ? true : undefined;
  if (out.freeOnly) out.paidAuthorized = undefined;
  out.budgetCapUsd = minDef(parent.budgetCapUsd, child.budgetCapUsd);
  out.deadlineMs = minDef(parent.deadlineMs, child.deadlineMs);
  out.securityScope = parent.securityScope ?? child.securityScope ?? null;
  const rank = { public: 0, synthetic: 1, private: 2, sensitive: 3 } as const;
  const cls = [parent.dataClassification, child.dataClassification].filter(Boolean) as Array<keyof typeof rank>;
  out.dataClassification = cls.length ? cls.reduce((a, b) => (rank[a] >= rank[b] ? a : b)) : null;
  if (parent.permissions) out.permissions = parent.permissions.filter((p) => !child.permissions || child.permissions.includes(p));
  else out.permissions = child.permissions ? [...child.permissions] : null;
  if (parent.allowedModels && child.allowedModels) { const inter = parent.allowedModels.filter((m) => child.allowedModels!.includes(m)); out.allowedModels = inter.length ? inter : [...parent.allowedModels]; }
  else out.allowedModels = parent.allowedModels ? [...parent.allowedModels] : (child.allowedModels ? [...child.allowedModels] : null);
  out.deniedModels = Array.from(new Set([...(parent.deniedModels ?? []), ...(child.deniedModels ?? [])]));
  out.maxConcurrency = minDef(parent.maxConcurrency, child.maxConcurrency);
  out.maxParallelCalls = minDef(parent.maxParallelCalls, child.maxParallelCalls);
  out.maxDepth = minDef(parent.maxDepth, child.maxDepth);
  out.maxAgents = minDef(parent.maxAgents, child.maxAgents);
  out.maxTokens = minDef(parent.maxTokens, child.maxTokens);
  return out;
}

type TaskExecResult = { ok: boolean; evidence?: string; tokens?: NativePromptTokenCounts | null; tokensKnown?: boolean; listCostUsd?: number | null; costKnown?: boolean; toolCalls?: number; files?: string[] };

// ---------------- Critical path (DAG longest path) ----------------

export function computeCriticalPath(tasks: Array<{ id: string; dependencies: string[]; estimatedDurationMs?: number }>): { path: string[]; totalDurationMs: number; order: string[]; cyclic: boolean; parallelBatches: string[][] } {
  const map = new Map(tasks.map((t) => [t.id, t]));
  const dur = (t: { estimatedDurationMs?: number }) => Math.max(1, Number.isFinite(t.estimatedDurationMs) ? Number(t.estimatedDurationMs) : 1);
  const indeg = new Map<string, number>(); const dependents = new Map<string, string[]>();
  for (const t of tasks) { indeg.set(t.id, 0); dependents.set(t.id, []); }
  for (const t of tasks) for (const d of t.dependencies) if (map.has(d)) { indeg.set(t.id, (indeg.get(t.id) ?? 0) + 1); dependents.get(d)!.push(t.id); }
  const queue = tasks.filter((t) => (indeg.get(t.id) ?? 0) === 0).map((t) => t.id);
  const order: string[] = []; const batches: string[][] = [];
  let frontier = [...queue];
  while (frontier.length) {
    batches.push([...frontier]);
    const next: string[] = [];
    for (const id of frontier) {
      order.push(id);
      for (const dep of dependents.get(id) ?? []) { const n = (indeg.get(dep) ?? 0) - 1; indeg.set(dep, n); if (n === 0) next.push(dep); }
    }
    frontier = next;
  }
  if (order.length !== tasks.length) return { path: [], totalDurationMs: 0, order, cyclic: true, parallelBatches: batches };
  const dist = new Map<string, number>(); const prev = new Map<string, string | null>();
  for (const id of order) {
    const t = map.get(id)!; let best = 0; let bestPrev: string | null = null;
    for (const d of t.dependencies) { if (!map.has(d)) continue; const cand = dist.get(d) ?? 0; if (cand > best) { best = cand; bestPrev = d; } }
    dist.set(id, best + dur(t)); prev.set(id, bestPrev);
  }
  let end: string | null = null; let bestTotal = 0;
  for (const [id, d] of dist) if (d > bestTotal) { bestTotal = d; end = id; }
  const path: string[] = [];
  let cur: string | null | undefined = end;
  while (cur) { path.push(cur); cur = prev.get(cur) ?? null; }
  path.reverse();
  return { path, totalDurationMs: bestTotal, order, cyclic: false, parallelBatches: batches };
}

// ---------------- Organization manager ----------------

interface InternalInFlightTask { controller: AbortController; done: Promise<void>; }

export class OrganizationManager {
  readonly controller: DynamicHybridController;
  readonly now: () => number;
  readonly nativeAdapter: NativeSessionAdapter | null;
  private readonly maxEvents: number;
  private orgs = new Map<string, OrganizationRecord>();
  private agents = new Map<string, OrganizationAgentRecord>();
  private tasks = new Map<string, OrganizationTaskRecord>();
  private messages: BusMessageRecord[] = [];
  private audits: AuditRecord[] = [];
  private events: OrganizationEvent[] = [];
  private listeners = new Set<(ev: OrganizationEvent) => void>();
  private seq = 0;
  private taskInFlight = new Map<string, InternalInFlightTask>();
  private agentAbort = new Map<string, AbortController>();
  private createdCount = 0;
  private deletedSessions = new Set<string>();
  private lastTaskDurations = new Map<string, number>();

  constructor(opts: OrganizationOptions = {}) {
    this.controller = opts.controller ?? new DynamicHybridController();
    this.now = opts.now ?? Date.now;
    this.nativeAdapter = opts.nativeAdapter ?? null;
    this.maxEvents = opts.maxEvents ?? 2000;
  }

  // ----- event/audit plumbing -----
  subscribe(listener: (ev: OrganizationEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  eventLog(sinceSeq = 0): OrganizationEvent[] { return this.events.filter((e) => e.seq > sinceSeq); }
  auditLog(): AuditRecord[] { return this.audits.map((a) => ({ ...a })); }
  private emit(type: string, refs: { orgId?: string; agentId?: string; taskId?: string; data?: Record<string, unknown> } = {}): OrganizationEvent {
    const ev: OrganizationEvent = { seq: ++this.seq, at: this.now(), type, ...refs };
    this.events.push(ev);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    for (const l of Array.from(this.listeners)) { try { l(ev); } catch { /* subscriber errors must not break state */ } }
    return ev;
  }
  private audit(entry: Omit<AuditRecord, "at">): AuditRecord { const rec: AuditRecord = { at: this.now(), ...entry }; this.audits.push(rec); return rec; }

  getAgent(id: string): OrganizationAgentRecord | undefined { return this.agents.get(id); }
  getTask(id: string): OrganizationTaskRecord | undefined { return this.tasks.get(id); }
  getOrganization(id: string): OrganizationRecord | undefined { return this.orgs.get(id); }
  listAgents(orgId?: string): OrganizationAgentRecord[] { return Array.from(this.agents.values()).filter((a) => !orgId || a.orgId === orgId); }
  listTasks(orgId?: string): OrganizationTaskRecord[] { return Array.from(this.tasks.values()).filter((t) => !orgId || t.orgId === orgId); }
  listMessages(): BusMessageRecord[] { return this.messages.map((m) => ({ ...m })); }

  private nextId(prefix: string): string { return `${prefix}_${this.now().toString(36)}_${(++this.createdCount).toString(36)}_${randomUUID().slice(0, 6)}`; }

  private effectiveActual(ref?: string | null, provider?: string | null): { actualModel: string | null; actualProvider: string | null } {
    if (!ref) return { actualModel: null, actualProvider: provider ?? null };
    const prov = provider ?? (ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : null);
    return { actualModel: ref, actualProvider: prov };
  }

  private resolveEffectiveDecision(orgRequested: string, constraints: UserHardConstraints, signals: TaskSignalsV17, pinned: Exclude<ProfileId, "dynamic-hybrid"> | null): HybridDecision {
    return this.controller.decide({ requestedProfile: orgRequested, constraints, signals, userPinnedProfile: pinned });
  }

  private makeAgentRecord(input: {
    org: OrganizationRecord; parent: OrganizationAgentRecord | null; role: AgentRole; title: string; taskId: string | null; taskText: string | null;
    decision: HybridDecision; agentConstraints: UserHardConstraints; actualModel: string | null; actualProvider: string | null;
    workspace: string | null; executionClass: ExecutionClass; sessionId: string | null; ownedSession: boolean; parentSessionId: string | null;
    sessionOrigin: OrganizationAgentRecord["sessionOrigin"]; unprovisionedReason?: string; pinnedByUser: boolean; pinnedProfile: Exclude<ProfileId, "dynamic-hybrid"> | null;
    reasoningEffort?: string; metadata?: Record<string, unknown>; requiresVerification: boolean;
  }): OrganizationAgentRecord {
    const at = this.now(); const id = this.nextId("agt"); const parent = input.parent;
    const rec: OrganizationAgentRecord = {
      id, orgId: input.org.id, parentId: parent?.id ?? null, rootId: input.org.rootAgentId, masterId: parent ? (parent.role === "MASTER" || parent.role === "SUB_MASTER" ? parent.id : parent.masterId) : null,
      depth: parent ? parent.depth + 1 : 0, role: input.role, title: input.title, taskId: input.taskId, taskText: input.taskText,
      executionClass: input.executionClass, physical: input.sessionId !== null, simulated: input.executionClass === "simulated",
      logicalCoordinator: input.executionClass === "logical", sessionId: input.sessionId, ownedSession: input.ownedSession, parentSessionId: input.parentSessionId,
      sessionOrigin: input.sessionOrigin, ...(input.unprovisionedReason ? { unprovisionedReason: input.unprovisionedReason } : {}),
      profileRequested: input.decision.requestedProfile, profileEffective: input.decision.effectiveProfile, selectedProfile: input.decision.selectedProfile,
      hybrid: input.decision.hybrid, hybridReasons: [...input.decision.reasons], pinnedByUser: input.pinnedByUser, pinnedProfile: input.pinnedProfile,
      actualModel: input.actualModel, actualProvider: input.actualProvider, reasoningEffort: input.reasoningEffort ?? input.decision.policy.reasoningEffort,
      workspace: input.workspace, status: input.executionClass === "unprovisioned" ? "unprovisioned" : "created",
      agentConstraints: input.agentConstraints, policy: input.decision.policy,
      usage: { tokens: null, tokensKnown: false, listCostUsd: null, costKnown: false, servedModels: [] },
      verification: { required: input.requiresVerification, status: input.requiresVerification ? "pending" : "not_required", independent: false, evidence: null, verifierId: null, at: null },
      toolCalls: 0, messages: 0, files: [], transitions: [], createdAt: at, updatedAt: at, metadata: input.metadata,
    };
    this.agents.set(id, rec);
    return rec;
  }

  async createOrganization(input: {
    title: string; objective?: string; profileRequested?: string; constraints?: UserHardConstraints; workspace?: string | null;
    rootSessionId?: string | null; rootActualModel?: string | null; rootReasoningEffort?: string; signals?: TaskSignalsV17;
    simulated?: boolean; logicalRoot?: boolean; metadata?: Record<string, unknown>; pinnedProfile?: Exclude<ProfileId, "dynamic-hybrid"> | null; rootTask?: string | null;
  }): Promise<OrganizationRecord> {
    const rawProfile = input.profileRequested ?? "dynamic-hybrid";
    try { resolveProfileName(rawProfile); } catch (e) { if (e instanceof UnknownProfileError) throw e; throw e; }
    const constraints = { ...(input.constraints ?? {}) };
    const signals: TaskSignalsV17 = { text: input.objective ?? input.rootTask ?? input.title, ...(input.signals ?? {}) };
    const decision = this.controller.decide({ requestedProfile: rawProfile, constraints, signals, userPinnedProfile: input.pinnedProfile ?? null });
    const orgId = this.nextId("org"); const at = this.now();
    const org: OrganizationRecord = {
      id: orgId, title: input.title, objective: input.objective ?? "", rootAgentId: "", rootSessionId: input.rootSessionId ?? null,
      profileRequested: decision.requestedProfile, constraints, policy: decision.policy, status: "active", createdAt: at, metadata: input.metadata,
    };
    const rootTitle = input.title;
    const simulated = input.simulated === true;
    const externalSession = !simulated && !!input.rootSessionId;
    const logicalRoot = simulated ? false : (externalSession ? false : (input.logicalRoot !== false));
    let executionClass: ExecutionClass;
    let sessionOrigin: OrganizationAgentRecord["sessionOrigin"];
    let unprovisionedReason: string | undefined;
    // Root creation with real inference requested but no external session/actual model: mark unprovisioned if physical asked.
    let rootSessionId: string | null = input.rootSessionId ?? null;
    let ownedSession = false;
    if (simulated) { executionClass = "simulated"; sessionOrigin = "none"; }
    else if (externalSession) { executionClass = "external_session"; sessionOrigin = "external_root"; }
    else if (input.rootActualModel && input.logicalRoot === false) {
      if (this.nativeAdapter) {
        try {
          const created = await this.nativeAdapter.createSession({ title: `root:${rootTitle}`, workspace: input.workspace ?? null, actualModel: input.rootActualModel, metadata: { orgId, role: "MASTER", root: true, profile: decision.effectiveProfile } });
          rootSessionId = created.sessionId; ownedSession = true; executionClass = "native_session"; sessionOrigin = "created";
        } catch (e: any) { executionClass = "unprovisioned"; sessionOrigin = "unprovisioned"; unprovisionedReason = `root native session creation failed: ${String(e?.message ?? e).slice(0, 200)}`; }
      } else { executionClass = "unprovisioned"; sessionOrigin = "unprovisioned"; unprovisionedReason = "native session adapter unavailable for real inference root"; }
    } else { executionClass = "logical"; sessionOrigin = "none"; }
    const am = this.effectiveActual(input.rootActualModel ?? null, null);
    const root = this.makeAgentRecord({
      org, parent: null, role: "MASTER", title: rootTitle, taskId: null, taskText: input.rootTask ?? input.objective ?? null,
      decision, agentConstraints: constraints, actualModel: am.actualModel, actualProvider: am.actualProvider, workspace: input.workspace ?? null,
      executionClass, sessionId: rootSessionId, ownedSession, parentSessionId: null, sessionOrigin, unprovisionedReason,
      pinnedByUser: !!input.pinnedProfile, pinnedProfile: input.pinnedProfile ?? null, reasoningEffort: input.rootReasoningEffort, metadata: { root: true, logicalRoot, ...(input.metadata ?? {}) },
      requiresVerification: false,
    });
    org.rootAgentId = root.id; root.rootId = root.id;
    this.orgs.set(orgId, org);
    this.emit("org.created", { orgId, agentId: root.id, data: { title: org.title, profileRequested: org.profileRequested, effectiveProfile: root.profileEffective, hybrid: root.hybrid, constraints: org.constraints } });
    this.audit({ actor: "system", action: "org.create", target: orgId, detail: `organization created (${root.executionClass}, profile ${root.profileEffective})`, after: { orgId, rootAgentId: root.id } });
    return org;
  }

  async createAgent(input: {
    orgId?: string; parentId?: string | null; role: AgentRole; title?: string; taskId?: string | null; taskText?: string | null;
    profileRequested?: string; constraints?: UserHardConstraints; actualModel?: string | null; actualProvider?: string | null;
    reasoningEffort?: string; workspace?: string | null; physical?: boolean; simulated?: boolean;
    pinnedProfile?: Exclude<ProfileId, "dynamic-hybrid"> | null; signals?: TaskSignalsV17; metadata?: Record<string, unknown>;
    requiresVerification?: boolean; permissions?: string[];
  }): Promise<OrganizationAgentRecord> {
    const parent = input.parentId ? this.agents.get(input.parentId) : undefined;
    const orgId = input.orgId ?? parent?.orgId;
    const org = orgId ? this.orgs.get(orgId) : undefined;
    if (!org) throw new OrganizationControlError("organization not found for agent creation");
    if (!parent) {
      if (org.status !== "active") throw new OrganizationControlError("organization is not active");
      // Allow a single root per organization; additional root-level agents attach under root.
      const root = this.agents.get(org.rootAgentId);
      if (!root) throw new OrganizationControlError("organization root missing");
      return this.createAgent({ ...input, orgId: org.id, parentId: root.id });
    }
    if (parent.orgId !== org.id) throw new OrganizationControlError("parent agent belongs to a different organization");
    if (org.status !== "active") throw new OrganizationControlError("organization is not active");
    const depth = parent.depth + 1;
    // Constraint + limit checks derive from root organization policy (children cannot exceed any ancestor).
    const root = this.agents.get(org.rootAgentId)!;
    const rootPolicy = root.policy;
    if (depth > rootPolicy.maxDepth) throw new OrganizationLimitError(`max organization depth ${rootPolicy.maxDepth} exceeded (attempted depth ${depth})`);
    const currentAgents = this.listAgents(org.id).length;
    if (currentAgents >= rootPolicy.maxAgents) throw new OrganizationLimitError(`max agents ${rootPolicy.maxAgents} reached for organization`);
    if ((org.constraints.freeOnly === true) && input.constraints?.paidAuthorized === true) throw new ConstraintViolationError("child cannot enable paid authorization under free-only organization");
    const merged = mergeChildConstraints(parent.agentConstraints, input.constraints ?? {});
    const signals: TaskSignalsV17 = { text: input.taskText ?? input.title ?? org.objective, phase: "agent", ...(input.signals ?? {}) };
    const requested = input.profileRequested ?? org.profileRequested;
    let resolved;
    try { resolved = resolveProfileName(requested); } catch (e) { if (e instanceof UnknownProfileError) throw e; throw e; }
    const pinnedProfile = input.pinnedProfile ?? parent.pinnedProfile ?? (org.profileRequested !== "dynamic-hybrid" ? null : null);
    const decision = this.resolveEffectiveDecision(requested, merged.constraints, signals, pinnedProfile);
    // Apply legacy alias modifiers (zero -> free-only) through controller? Controller resolveEffectivePolicy handles aliases inside decide via materializeProfilePolicy with modifiers when fixed; verify effective policy freeOnly respects alias.
    if (resolved.legacyAlias && resolved.modifiers.freeOnly && !decision.policy.freeOnly) {
      // Re-decide under tightened freeOnly constraint to honor folded legacy zero policy.
      const tightened = { ...merged.constraints, freeOnly: true };
      const d2 = this.controller.decide({ requestedProfile: requested, constraints: tightened, signals, userPinnedProfile: pinnedProfile });
      const rec = await this.spawnAgentRecord(org, parent, input, d2, tightened, depth, pinnedProfile);
      return rec;
    }
    return this.spawnAgentRecord(org, parent, input, decision, merged.constraints, depth, pinnedProfile);
  }

  private async spawnAgentRecord(org: OrganizationRecord, parent: OrganizationAgentRecord, input: Parameters<OrganizationManager["createAgent"]>[0], decision: HybridDecision, agentConstraints: UserHardConstraints, depth: number, pinnedProfile: Exclude<ProfileId, "dynamic-hybrid"> | null): Promise<OrganizationAgentRecord> {
    const simulated = input.simulated === true || parent.simulated === true;
    const am = this.effectiveActual(input.actualModel ?? null, input.actualProvider ?? null);
    let executionClass: ExecutionClass; let sessionId: string | null = null; let owned = false;
    // Child native sessions attach to the nearest physical ancestor session (parentID), or start standalone when none exists.
    let parentSessionId: string | null = null; let ancestor: OrganizationAgentRecord | undefined = parent;
    while (ancestor) { if (ancestor.sessionId) { parentSessionId = ancestor.sessionId; break; } ancestor = ancestor.parentId ? this.agents.get(ancestor.parentId) : undefined; }
    let sessionOrigin: OrganizationAgentRecord["sessionOrigin"] = "none"; let unprovisionedReason: string | undefined;
    if (simulated) {
      executionClass = "simulated";
      if (input.physical === true) throw new OrganizationControlError("simulated agents cannot request physical native sessions");
    } else if (input.physical === true) {
      if (!am.actualModel) throw new OrganizationControlError("real inference requires an explicit actual provider/model reference (never a virtual model id)");
      if (am.actualModel.startsWith("model-router/")) throw new OrganizationControlError("internal child session calls must use the actual underlying provider/model, not a virtual model id");
      if (!this.nativeAdapter) {
        executionClass = "unprovisioned"; sessionOrigin = "unprovisioned"; unprovisionedReason = "native session adapter unavailable; no session fabricated";
      } else {
        try {
          const created = await this.nativeAdapter.createSession({ title: `${input.role.toLowerCase()}:${input.title ?? input.taskId ?? "task"}`, parentSessionId, workspace: input.workspace ?? parent.workspace ?? null, actualModel: am.actualModel, permissions: decision.policy.permissions, metadata: { orgId: org.id, agentId: "pending", parentAgentId: parent.id, role: input.role, profile: decision.effectiveProfile, taskId: input.taskId ?? null } });
          sessionId = created.sessionId; owned = true; executionClass = "native_session"; sessionOrigin = "created";
        } catch (e: any) {
          executionClass = "unprovisioned"; sessionOrigin = "unprovisioned"; unprovisionedReason = `native session creation failed: ${String(e?.message ?? e).slice(0, 200)}`;
        }
      }
    } else {
      executionClass = "logical";
    }
    const rec = this.makeAgentRecord({
      org, parent, role: input.role, title: input.title ?? `${input.role} ${parent.title}`, taskId: input.taskId ?? null, taskText: input.taskText ?? null,
      decision, agentConstraints, actualModel: am.actualModel, actualProvider: am.actualProvider, workspace: input.workspace ?? parent.workspace ?? null,
      executionClass, sessionId, ownedSession: owned, parentSessionId, sessionOrigin, unprovisionedReason,
      pinnedByUser: pinnedProfile !== null, pinnedProfile, reasoningEffort: input.reasoningEffort, metadata: input.metadata,
      requiresVerification: input.requiresVerification ?? (executionClass === "native_session" || input.role === "WORKER" || input.role === "VERIFIER"),
    });
    if (input.taskId) {
      const t = this.tasks.get(input.taskId);
      if (t && t.orgId === org.id) { t.assignedAgentId = rec.id; rec.taskId = t.id; }
    }
    if (sessionId && this.nativeAdapter && "updateSessionMetadata" in this.nativeAdapter) { /* optional */ }
    this.emit("agent.created", { orgId: org.id, agentId: rec.id, taskId: rec.taskId ?? undefined, data: { role: rec.role, parentId: rec.parentId, masterId: rec.masterId, depth: rec.depth, executionClass: rec.executionClass, physical: rec.physical, simulated: rec.simulated, sessionId: rec.sessionId, parentSessionId: rec.parentSessionId, profileRequested: rec.profileRequested, profileEffective: rec.profileEffective, hybrid: rec.hybrid, actualModel: rec.actualModel, constraintsAdjusted: agentConstraints !== undefined } });
    return rec;
  }

  /** Recursive multi-master organization builder: MASTER -> SUB_MASTER(s) -> WORKER(s) -> VERIFIER. */
  async spawnRecursiveOrganization(input: {
    orgId: string; parentId?: string; masters?: number; subMastersPerMaster?: number; workersPerSubMaster?: number;
    actualModel: string; workspace?: string | null; simulated?: boolean; profiles?: string[]; includeVerifier?: boolean; requiresVerification?: boolean;
    taskText?: string; signals?: TaskSignalsV17;
  }): Promise<{ masters: OrganizationAgentRecord[]; subMasters: OrganizationAgentRecord[]; workers: OrganizationAgentRecord[]; verifiers: OrganizationAgentRecord[] }> {
    const org = this.orgs.get(input.orgId);
    if (!org) throw new OrganizationControlError("organization not found");
    const parent = input.parentId ? this.agents.get(input.parentId) : this.agents.get(org.rootAgentId);
    if (!parent) throw new OrganizationControlError("parent agent not found");
    const masters: OrganizationAgentRecord[] = [], subMasters: OrganizationAgentRecord[] = [], workers: OrganizationAgentRecord[] = [], verifiers: OrganizationAgentRecord[] = [];
    const profiles = input.profiles ?? [];
    const pickProfile = (i: number) => profiles.length ? profiles[i % profiles.length] : org.profileRequested;
    const nMasters = input.masters ?? 1; const nSub = input.subMastersPerMaster ?? 1; const nWorkers = input.workersPerSubMaster ?? 1;
    let idx = 0;
    for (let m = 0; m < nMasters; m++) {
      const master = await this.createAgent({ orgId: org.id, parentId: parent.id, role: "SUB_MASTER", title: `${parent.title} / master-${m + 1}`, profileRequested: pickProfile(idx++), actualModel: input.actualModel, workspace: input.workspace, simulated: input.simulated, physical: !input.simulated && (input.requiresVerification ?? false) && false, taskText: input.taskText ?? "decompose and coordinate subtasks", signals: { ...(input.signals ?? {}), phase: "subtask" }, requiresVerification: false });
      masters.push(master);
      for (let s = 0; s < nSub; s++) {
        const sub = await this.createAgent({ orgId: org.id, parentId: master.id, role: "SUB_MASTER", title: `${master.title} / sub-${s + 1}`, profileRequested: pickProfile(idx++), actualModel: input.actualModel, workspace: input.workspace, simulated: input.simulated, taskText: input.taskText ?? "refine delegation into worker recipe", signals: { ...(input.signals ?? {}), phase: "subtask" }, requiresVerification: false });
        subMasters.push(sub);
        for (let w = 0; w < nWorkers; w++) {
          const workerPhysical = input.simulated ? false : true;
          const worker = await this.createAgent({ orgId: org.id, parentId: sub.id, role: "WORKER", title: `${sub.title} / worker-${w + 1}`, profileRequested: pickProfile(idx++), actualModel: input.actualModel, workspace: input.workspace, simulated: input.simulated, physical: workerPhysical, taskText: input.taskText ?? "execute assigned subtask", signals: { ...(input.signals ?? {}), phase: "subtask" }, requiresVerification: input.requiresVerification ?? true });
          workers.push(worker);
          if (input.includeVerifier) {
            const verifier = await this.createAgent({ orgId: org.id, parentId: sub.id, role: "VERIFIER", title: `${sub.title} / verifier-${w + 1}`, profileRequested: "balanced", actualModel: input.actualModel, workspace: input.workspace, simulated: input.simulated, physical: input.simulated ? false : false, taskText: "independent hidden verification only; never edits implementation", signals: { complexity: 2, risk: 2, phase: "agent" }, requiresVerification: false });
            verifiers.push(verifier);
          }
        }
      }
    }
    return { masters, subMasters, workers, verifiers };
  }

  createTask(input: { orgId: string; id?: string; title: string; description?: string; assignedAgentId?: string | null; dependencies?: string[]; priority?: number; estimatedDurationMs?: number; checkpointId?: string | null }): OrganizationTaskRecord {
    const org = this.orgs.get(input.orgId);
    if (!org) throw new OrganizationControlError("organization not found");
    const id = input.id ?? this.nextId("tsk");
    if (this.tasks.has(id)) throw new OrganizationControlError(`task id already exists: ${id}`);
    const deps = input.dependencies ?? [];
    for (const d of deps) if (!this.tasks.has(d) || this.tasks.get(d)!.orgId !== org.id) throw new OrganizationControlError(`dependency not found in organization: ${d}`);
    let assigned = input.assignedAgentId ?? null;
    if (assigned) { const a = this.agents.get(assigned); if (!a || a.orgId !== org.id) throw new OrganizationControlError("assigned agent not found in organization"); }
    const rec: OrganizationTaskRecord = {
      id, orgId: org.id, title: input.title, description: input.description ?? "", assignedAgentId: assigned, status: "pending",
      dependencies: [...deps], priority: input.priority ?? 0, estimatedDurationMs: Math.max(1, input.estimatedDurationMs ?? 1000), onCriticalPath: false,
      checkpointId: input.checkpointId ?? null, verification: { status: "pending", evidence: null, independent: false, verifierId: null, at: null },
      attempts: 0, createdAt: this.now(), artifacts: [],
    };
    this.tasks.set(id, rec);
    if (assigned) { const a = this.agents.get(assigned)!; if (!a.taskId) a.taskId = id; }
    this.recomputeCriticalPaths(org.id);
    this.emit("task.created", { orgId: org.id, taskId: id, agentId: assigned ?? undefined, data: { title: rec.title, dependencies: rec.dependencies } });
    return rec;
  }

  private recomputeCriticalPaths(orgId: string): { path: string[]; totalDurationMs: number; cyclic: boolean } {
    const tasks = this.listTasks(orgId); const cp = computeCriticalPath(tasks);
    for (const t of tasks) t.onCriticalPath = cp.path.includes(t.id);
    return { path: cp.path, totalDurationMs: cp.totalDurationMs, cyclic: cp.cyclic };
  }

  private assertActiveOrg(orgId: string): OrganizationRecord {
    const org = this.orgs.get(orgId); if (!org) throw new OrganizationControlError("organization not found");
    if (org.status !== "active") throw new OrganizationControlError(`organization is ${org.status}`);
    return org;
  }

  async runNativePrompt(agentId: string, text: string, opts: { timeoutMs?: number; metadata?: Record<string, unknown>; taskId?: string | null } = {}): Promise<{ ok: boolean; agent: OrganizationAgentRecord; result: NativePromptResult }> {
    const agent = this.agents.get(agentId); if (!agent) throw new OrganizationControlError("agent not found");
    const org = this.assertActiveOrg(agent.orgId);
    if (!agent.physical || !agent.sessionId) throw new OrganizationControlError(`agent ${agentId} has no native session (${agent.executionClass}); logical/simulated agents cannot run native prompts`);
    if (!this.nativeAdapter) throw new OrganizationControlError("native session adapter unavailable");
    if (agent.status === "cancelled") throw new OrganizationControlError("agent is cancelled");
    const ac = new AbortController(); this.agentAbort.set(agentId, ac);
    agent.status = "running"; agent.startedAt = this.now(); agent.updatedAt = agent.startedAt;
    const task = opts.taskId ? this.tasks.get(opts.taskId) : (agent.taskId ? this.tasks.get(agent.taskId) : undefined);
    if (task) { task.status = "running"; task.startedAt = agent.startedAt; task.attempts++; }
    this.emit("agent.started", { orgId: org.id, agentId, taskId: task?.id, data: { sessionId: agent.sessionId, profile: agent.profileEffective, actualModel: agent.actualModel } });
    let result: NativePromptResult;
    try {
      result = await this.nativeAdapter.promptSession(agent.sessionId, text, { timeoutMs: opts.timeoutMs ?? 120000, signal: ac.signal, metadata: { agentId, orgId: org.id, role: agent.role, profile: agent.profileEffective, ...(opts.metadata ?? {}) } });
    } catch (e: any) {
      result = { ok: false, outputText: "", finishReason: "error", tokens: null, tokensKnown: false, listCostUsd: null, costKnown: false, servedModels: [], assistantMessages: 0, toolCalls: 0, error: String(e?.message ?? e).slice(0, 300) };
    } finally { this.agentAbort.delete(agentId); }
    agent.endedAt = this.now(); agent.updatedAt = agent.endedAt;
    if (result.tokensKnown && result.tokens) {
      agent.usage.tokens = result.tokens; agent.usage.tokensKnown = true;
      if (agent.usage.listCostUsd !== null && result.listCostUsd !== null) agent.usage.listCostUsd = Number((agent.usage.listCostUsd + result.listCostUsd).toFixed(8));
      else agent.usage.listCostUsd = result.listCostUsd;
      agent.usage.costKnown = result.costKnown;
    } else if (result.costKnown) { agent.usage.listCostUsd = result.listCostUsd; agent.usage.costKnown = true; }
    agent.usage.servedModels = Array.from(new Set([...agent.usage.servedModels, ...result.servedModels]));
    agent.toolCalls += result.toolCalls;
    if ((agent.status as AgentStatus) !== "cancelled") {
      (agent as { status: AgentStatus }).status = result.ok ? "completed" : (ac.signal.aborted ? "cancelled" : "failed");
      if (!result.ok) agent.error = result.error ?? "native prompt failed";
    }
    if (task) {
      task.endedAt = this.now();
      if ((task.status as TaskStatus) !== "cancelled") { (task as { status: TaskStatus }).status = result.ok ? "completed" : "failed"; task.evidence = result.outputText.slice(0, 400); if (!result.ok) task.error = result.error ?? "native prompt failed"; }
      this.lastTaskDurations.set(task.id, Math.max(1, (task.endedAt - (task.startedAt ?? task.endedAt))));
    }
    this.emit(result.ok ? "agent.completed" : ((agent.status as AgentStatus) === "cancelled" ? "agent.cancelled" : "agent.failed"), { orgId: org.id, agentId, taskId: task?.id, data: { sessionId: agent.sessionId, ok: result.ok, tokensKnown: result.tokensKnown, tokens: result.tokens, listCostUsd: result.listCostUsd, costKnown: result.costKnown, servedModels: result.servedModels, error: result.error } });
    return { ok: result.ok, agent, result };
  }

  /** Record externally observed completion of a task/agent (never invents token/cost values). */
  completeAgent(agentId: string, input: { status: "completed" | "failed" | "cancelled"; evidence?: string | null; tokens?: NativePromptTokenCounts | null; tokensKnown?: boolean; listCostUsd?: number | null; costKnown?: boolean; toolCalls?: number; files?: string[]; error?: string | null; servedModels?: string[] }): OrganizationAgentRecord {
    const agent = this.agents.get(agentId); if (!agent) throw new OrganizationControlError("agent not found");
    if ((agent.status as AgentStatus) === "cancelled" && input.status !== "cancelled") throw new OrganizationControlError("cancelled agent cannot be completed without explicit restart");
    (agent as { status: AgentStatus }).status = input.status; agent.updatedAt = this.now(); agent.endedAt = agent.updatedAt;
    if (input.tokensKnown && input.tokens) { agent.usage.tokens = input.tokens; agent.usage.tokensKnown = true; }
    if (input.costKnown) { agent.usage.listCostUsd = input.listCostUsd ?? null; agent.usage.costKnown = true; }
    if (input.servedModels) agent.usage.servedModels = Array.from(new Set([...agent.usage.servedModels, ...input.servedModels]));
    if (input.toolCalls !== undefined) agent.toolCalls += input.toolCalls;
    if (input.files) agent.files = Array.from(new Set([...agent.files, ...input.files]));
    if (input.error) agent.error = input.error;
    const task = agent.taskId ? this.tasks.get(agent.taskId) : undefined;
    if (task) { task.status = input.status === "completed" ? "completed" : input.status; task.evidence = input.evidence ?? task.evidence; task.endedAt = this.now(); if (task.startedAt) this.lastTaskDurations.set(task.id, Math.max(1, task.endedAt - task.startedAt)); if (input.error) task.error = input.error; }
    this.emit(`agent.${input.status}`, { orgId: agent.orgId, agentId, taskId: task?.id, data: { evidence: input.evidence ?? null } });
    return agent;
  }

  async sendMessage(input: { fromAgentId: string; toAgentId: string; type: BusMessageType; payload: Record<string, unknown>; id?: string }): Promise<BusMessageRecord> {
    const from = this.agents.get(input.fromAgentId); const to = this.agents.get(input.toAgentId);
    if (!from || !to) throw new OrganizationControlError("bus message requires existing from/to agents");
    const scope = from.agentConstraints.securityScope ?? "default";
    const scopeTo = to.agentConstraints.securityScope ?? "default";
    // Cross-org messaging only within identical security scope; cannot broaden classification.
    if (scope !== scopeTo) throw new ConstraintViolationError(`cross-scope message rejected: ${scope} -> ${scopeTo}`);
    const cFrom = from.agentConstraints.dataClassification; const cTo = to.agentConstraints.dataClassification;
    if (cFrom && cTo && cFrom !== cTo) throw new ConstraintViolationError(`classification mismatch rejected: ${cFrom} -> ${cTo}`);
    const payload = { ...(input.payload ?? {}) };
    const bad = (m: string): never => { throw new OrganizationControlError(`invalid ${input.type} payload: ${m}`); };
    if (input.type === "QUESTION" && (typeof payload.text !== "string" || !payload.text.trim())) bad("QUESTION requires text");
    if (input.type === "ANSWER") { if (typeof payload.questionId !== "string" || !payload.questionId) bad("ANSWER requires questionId"); if (!("answer" in payload)) bad("ANSWER requires answer"); }
    if (input.type === "ARTIFACT") { if (typeof payload.artifactHash !== "string" || !payload.artifactHash) bad("ARTIFACT requires artifactHash"); if (typeof payload.name !== "string" || !payload.name) bad("ARTIFACT requires name"); }
    if (input.type === "TASK_TRANSFER") { const tid = payload.taskId; if (typeof tid !== "string" || !tid) bad("TASK_TRANSFER requires taskId"); if (!this.tasks.has(tid as string)) bad("TASK_TRANSFER task does not exist"); }
    // V19 WP756 cross-provider typed communication extensions (validated payloads; context remains scoped by existing security/classification checks)
    if (input.type === "REQUEST_ARTIFACT") { const an = payload.artifactName; if (typeof an !== "string" || !an) bad("REQUEST_ARTIFACT requires artifactName"); }
    if (input.type === "PROVIDE_ARTIFACT") { if (typeof payload.artifactHash !== "string" || !payload.artifactHash) bad("PROVIDE_ARTIFACT requires artifactHash"); if (typeof payload.name !== "string" || !payload.name) bad("PROVIDE_ARTIFACT requires name"); }
    if (input.type === "REQUEST_SPECIALIST") { const cap = payload.capability; if (typeof cap !== "string" || !cap) bad("REQUEST_SPECIALIST requires capability"); }
    if (input.type === "REQUEST_VERIFICATION") { const ah = payload.artifactHash; const tid = payload.taskId; if ((typeof ah !== "string" || !ah) && (typeof tid !== "string" || !tid)) bad("REQUEST_VERIFICATION requires artifactHash or taskId"); }
    if (input.type === "REPORT_FAILURE") { const err = payload.error; if (typeof err !== "string" || !err) bad("REPORT_FAILURE requires error"); }
    if (input.type === "REPORT_SUCCESS") { const ev = payload.evidence; if (typeof ev !== "string" || !ev) bad("REPORT_SUCCESS requires evidence"); }
    if (input.type === "REQUEST_TASK_TRANSFER") { const tid = payload.taskId; if (typeof tid !== "string" || !tid) bad("REQUEST_TASK_TRANSFER requires taskId"); if (!this.tasks.has(tid as string)) bad("REQUEST_TASK_TRANSFER task does not exist"); }
    const rec: BusMessageRecord = { id: input.id ?? this.nextId("msg"), at: this.now(), orgId: from.orgId, fromAgentId: from.id, toAgentId: to.id, fromProvider: from.actualProvider ?? null, toProvider: to.actualProvider ?? null, type: input.type, payload, status: "delivered", scope };
    this.messages.push(rec); from.messages++; to.messages++;
    this.emit("message.sent", { orgId: from.orgId, agentId: from.id, taskId: typeof payload.taskId === "string" ? payload.taskId : undefined, data: { messageId: rec.id, toAgentId: to.id, type: rec.type, crossOrg: from.orgId !== to.orgId, crossProvider: (from.actualProvider ?? null) !== (to.actualProvider ?? null), scope } });
    return rec;
  }

  /** Shared bounded scheduler: respects dependencies, critical path priority, org concurrency cap toggled by controls. */
  async scheduleTasks(orgId: string, executor: (task: OrganizationTaskRecord, agent: OrganizationAgentRecord, signal: AbortSignal) => Promise<TaskExecResult>, opts: { maxConcurrency?: number; taskIds?: string[] } = {}): Promise<{ order: string[]; results: Record<string, "verified" | "completed" | "failed" | "cancelled" | "skipped"> }> {
    const org = this.assertActiveOrg(orgId);
    const rootPolicy = this.agents.get(org.rootAgentId)!.policy;
    const limit = Math.max(1, Math.min(opts.maxConcurrency ?? rootPolicy.maxConcurrency, rootPolicy.maxConcurrency));
    const selected = new Set(opts.taskIds ?? this.listTasks(orgId).map((t) => t.id));
    const results: Record<string, string> = {}; const order: string[] = [];
    let active = 0; const pending = new Set<string>(selected);
    const waiters: Array<() => void> = [];
    const notify = () => { while (waiters.length) waiters.shift()!(); };
    const runOne = async (task: OrganizationTaskRecord) => {
      const agent = task.assignedAgentId ? this.agents.get(task.assignedAgentId) : undefined;
      if (!agent) { task.status = "failed"; task.error = "no agent assigned"; results[task.id] = "skipped"; return; }
      const ac = new AbortController(); task.status = "running"; task.startedAt = this.now(); task.attempts++; agent.status = "running"; agent.startedAt = agent.startedAt ?? task.startedAt; agent.updatedAt = this.now();
      this.emit("task.started", { orgId, taskId: task.id, agentId: agent.id, data: { concurrency: active, maxConcurrency: limit, onCriticalPath: task.onCriticalPath } });
      const done: Promise<TaskExecResult> = executor(task, agent, ac.signal).catch((e: any): TaskExecResult => ({ ok: false, evidence: String(e?.message ?? e).slice(0, 300) }));
      const inFlight: InternalInFlightTask = { controller: ac, done: done.then(() => undefined) };
      this.taskInFlight.set(task.id, inFlight);
      const out = await done;
      this.taskInFlight.delete(task.id); agent.endedAt = this.now(); agent.updatedAt = agent.endedAt; task.endedAt = agent.endedAt;
      if ((task.status as TaskStatus) === "cancelled" || ac.signal.aborted) { (task as { status: TaskStatus }).status = "cancelled"; results[task.id] = "cancelled"; if ((agent.status as AgentStatus) !== "cancelled") { (agent as { status: AgentStatus }).status = "cancelled"; } }
      else if (out.ok) { (task as { status: TaskStatus }).status = "completed"; task.evidence = out.evidence ?? task.evidence; (agent as { status: AgentStatus }).status = "completed"; results[task.id] = "completed"; }
      else { (task as { status: TaskStatus }).status = "failed"; task.error = out.evidence ?? "executor failed"; (agent as { status: AgentStatus }).status = "failed"; agent.error = task.error; results[task.id] = "failed"; }
      if (out.tokensKnown && out.tokens) { agent.usage.tokens = out.tokens; agent.usage.tokensKnown = true; }
      if (out.costKnown) { agent.usage.listCostUsd = out.listCostUsd ?? null; agent.usage.costKnown = true; }
      if (out.toolCalls !== undefined) agent.toolCalls += out.toolCalls;
      if (out.files) agent.files = Array.from(new Set([...agent.files, ...out.files]));
      if (out.evidence && (agent.status as AgentStatus) === "completed") task.evidence = out.evidence;
      this.lastTaskDurations.set(task.id, Math.max(1, task.endedAt - (task.startedAt ?? task.endedAt)));
      this.emit(`task.${task.status}`, { orgId, taskId: task.id, agentId: agent.id, data: { evidence: task.evidence ?? null, error: task.error ?? null, onCriticalPath: task.onCriticalPath } });
    };
    // Iteratively pick ready tasks by critical path first, then priority, then createdAt.
    while (pending.size > 0 || active > 0) {
      let progressed = false;
      const ready = Array.from(pending).map((id) => this.tasks.get(id)!).filter((t) => t.dependencies.every((d) => { const dt = this.tasks.get(d); return !dt || !selected.has(d) || ["completed", "verified"].includes(dt.status); }));
      ready.sort((a, b) => Number(b.onCriticalPath) - Number(a.onCriticalPath) || b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      while (active < limit && ready.length) {
        const t = ready.shift()!;
        if (!pending.has(t.id)) continue;
        pending.delete(t.id); active++; progressed = true; order.push(t.id);
        void runOne(t).finally(() => { active--; notify(); });
      }
      if (pending.size === 0 && active === 0) break;
      if (!progressed || active >= limit) {
        if (pending.size > 0 && ready.length === 0 && active === 0) {
          // Dependency deadlock/cycle: mark remaining failed rather than hang.
          for (const id of Array.from(pending)) { const t = this.tasks.get(id)!; t.status = "failed"; t.error = "dependency cycle or unsatisfied dependency"; results[id] = "skipped"; pending.delete(id); this.emit("task.failed", { orgId, taskId: id, data: { error: t.error } }); }
          break;
        }
        await new Promise<void>((resolve) => { waiters.push(resolve); setTimeout(resolve, 25); });
      }
    }
    return { order, results: results as any };
  }

  // ----- Interactive controls (checkpointed + audited; user overrides not silently reverted) -----

  cancelAgent(agentId: string, opts: { actor?: string; reason?: string } = {}): OrganizationAgentRecord {
    const agent = this.agents.get(agentId); if (!agent) throw new OrganizationControlError("agent not found");
    const reason = opts.reason ?? "cancelled by user"; const actor = opts.actor ?? "user";
    agent.status = "cancelled"; agent.updatedAt = this.now(); agent.endedAt = agent.updatedAt; agent.error = reason;
    const ac = this.agentAbort.get(agentId); if (ac) { try { ac.abort(new Error(reason)); } catch {} }
    for (const t of this.listTasks(agent.orgId)) if (t.assignedAgentId === agentId && ["pending", "running"].includes(t.status)) {
      t.status = "cancelled"; t.endedAt = this.now(); t.error = reason;
      const f = this.taskInFlight.get(t.id); if (f) { try { f.controller.abort(new Error(reason)); } catch {} }
      this.emit("task.cancelled", { orgId: agent.orgId, taskId: t.id, agentId, data: { reason, actor } });
    }
    if (agent.physical && agent.sessionId && this.nativeAdapter?.interruptSession) { void this.nativeAdapter.interruptSession(agent.sessionId).catch(() => undefined); }
    this.audit({ actor, action: "agent.cancel", target: agentId, detail: reason });
    this.emit("agent.cancelled", { orgId: agent.orgId, agentId, data: { reason, actor, sessionId: agent.sessionId } });
    return agent;
  }

  cancelTask(taskId: string, opts: { actor?: string; reason?: string } = {}): OrganizationTaskRecord {
    const task = this.tasks.get(taskId); if (!task) throw new OrganizationControlError("task not found");
    const reason = opts.reason ?? "cancelled by user"; const actor = opts.actor ?? "user";
    if (["completed", "verified"].includes(task.status)) throw new OrganizationControlError(`task already ${task.status}; cannot cancel`);
    task.status = "cancelled"; task.endedAt = this.now(); task.error = reason;
    const f = this.taskInFlight.get(taskId); if (f) { try { f.controller.abort(new Error(reason)); } catch {} }
    this.audit({ actor, action: "task.cancel", target: taskId, detail: reason });
    this.emit("task.cancelled", { orgId: task.orgId, taskId, agentId: task.assignedAgentId ?? undefined, data: { reason, actor } });
    return task;
  }

  cancelOrganization(orgId: string, opts: { actor?: string; reason?: string } = {}): OrganizationRecord {
    const org = this.orgs.get(orgId); if (!org) throw new OrganizationControlError("organization not found");
    const reason = opts.reason ?? "organization cancelled by user"; const actor = opts.actor ?? "user";
    for (const t of this.listTasks(orgId)) if (["pending", "running"].includes(t.status)) { t.status = "cancelled"; t.endedAt = this.now(); t.error = reason; const f = this.taskInFlight.get(t.id); if (f) { try { f.controller.abort(new Error(reason)); } catch {} } }
    for (const a of this.listAgents(orgId)) if (!["completed", "failed", "cancelled"].includes(a.status)) { a.status = "cancelled"; a.updatedAt = this.now(); a.endedAt = a.updatedAt; a.error = reason; if (a.physical && a.sessionId && this.nativeAdapter?.interruptSession) void this.nativeAdapter.interruptSession(a.sessionId).catch(() => undefined); }
    for (const ac of Array.from(this.agentAbort.values())) { try { ac.abort(new Error(reason)); } catch {} }
    org.status = "cancelled"; org.endedAt = this.now();
    this.audit({ actor, action: "org.cancel", target: orgId, detail: reason });
    this.emit("org.cancelled", { orgId, data: { reason, actor } });
    return org;
  }

  reassignTask(taskId: string, toAgentId: string, opts: { actor?: string; reason?: string; checkpointId?: string | null } = {}): OrganizationTaskRecord {
    const task = this.tasks.get(taskId); if (!task) throw new OrganizationControlError("task not found");
    const target = this.agents.get(toAgentId); if (!target || target.orgId !== task.orgId) throw new OrganizationControlError("target agent not found in task organization");
    if (target.status === "cancelled" || target.status === "failed") throw new OrganizationControlError(`cannot reassign to ${target.status} agent`);
    if (task.status === "running") throw new OrganizationControlError("reassign requires a checkpoint boundary: cancel/wait for running task or provide checkpoint via cancelTask first");
    if (["completed", "verified"].includes(task.status)) throw new OrganizationControlError(`task already ${task.status}; reassign requires user reopen`);
    const before = task.assignedAgentId; const at = this.now();
    task.assignedAgentId = toAgentId; task.status = "pending"; task.error = null; task.endedAt = undefined; task.checkpointId = opts.checkpointId ?? task.checkpointId; task.attempts = task.attempts;
    if (before) { const prev = this.agents.get(before); if (prev && prev.taskId === task.id) prev.taskId = null; }
    target.taskId = task.id; target.updatedAt = at;
    this.audit({ actor: opts.actor ?? "user", action: "task.reassign", target: taskId, detail: `reassigned ${before ?? "unassigned"} -> ${toAgentId}: ${opts.reason ?? "interactive control"}`, before: { assignedAgentId: before }, after: { assignedAgentId: toAgentId }, checkpointId: opts.checkpointId ?? task.checkpointId ?? null, authorized: true });
    this.emit("task.reassigned", { orgId: task.orgId, taskId, agentId: toAgentId, data: { fromAgentId: before, toAgentId, checkpointId: opts.checkpointId ?? task.checkpointId ?? null, actor: opts.actor ?? "user" } });
    return task;
  }

  setAgentProfile(agentId: string, profileRequested: string, opts: { byUser?: boolean; checkpointId?: string | null; reason?: string; actualModel?: string | null; signals?: TaskSignalsV17 } = {}): OrganizationAgentRecord {
    const agent = this.agents.get(agentId); if (!agent) throw new OrganizationControlError("agent not found");
    const org = this.orgs.get(agent.orgId); if (!org) throw new OrganizationControlError("organization not found");
    if (org.status !== "active") throw new OrganizationControlError("organization is not active");
    let resolved;
    try { resolved = resolveProfileName(profileRequested); } catch (e) { if (e instanceof UnknownProfileError) throw e; throw e; }
    const byUser = opts.byUser === true;
    if (agent.pinnedByUser && !byUser && agent.pinnedProfile && (resolved.profileId === "dynamic-hybrid" || resolved.profileId !== agent.pinnedProfile)) {
      throw new OrganizationControlError("agent profile is pinned by user override; automatic transition cannot silently revert it");
    }
    if (agent.status === "running" && !opts.checkpointId) throw new OrganizationControlError("profile transition on a running agent requires a preserved checkpointId boundary");
    const signals: TaskSignalsV17 = { text: agent.taskText ?? org.objective, phase: "phase", ...(opts.signals ?? {}) };
    const newPinned: Exclude<ProfileId, "dynamic-hybrid"> | null = byUser ? (resolved.profileId === "dynamic-hybrid" ? null : resolved.profileId) : agent.pinnedProfile;
    const decision = this.controller.decide({ requestedProfile: profileRequested, constraints: agent.agentConstraints, signals, userPinnedProfile: newPinned });
    if (resolved.legacyAlias && resolved.modifiers.freeOnly) {
      // Ensure folded legacy modifiers are preserved: merge constraints freeOnly.
      const tightened = { ...agent.agentConstraints, freeOnly: true };
      const d2 = this.controller.decide({ requestedProfile: profileRequested, constraints: tightened, signals, userPinnedProfile: newPinned });
      return this.applyProfileChange(agent, profileRequested, d2, tightened, byUser, newPinned, opts);
    }
    return this.applyProfileChange(agent, profileRequested, decision, agent.agentConstraints, byUser, newPinned, opts);
  }

  private applyProfileChange(agent: OrganizationAgentRecord, profileRequested: string, decision: HybridDecision, constraints: UserHardConstraints, byUser: boolean, newPinned: Exclude<ProfileId, "dynamic-hybrid"> | null, opts: { checkpointId?: string | null; reason?: string; actualModel?: string | null }): OrganizationAgentRecord {
    const fromProfile = agent.profileEffective; const toProfile = decision.effectiveProfile;
    const actualBefore = agent.actualModel; let actualAfter = agent.actualModel;
    if (opts.actualModel) { if (opts.actualModel.startsWith("model-router/")) throw new OrganizationControlError("actual model override must not be a virtual model id"); const am = this.effectiveActual(opts.actualModel, null); actualAfter = am.actualModel; agent.actualProvider = am.actualProvider; }
    const transition = planProfileTransition({ fromProfile, toProfile, scope: byUser ? "user_override" : "phase", reason: opts.reason ?? (byUser ? "user profile override" : "profile transition"), checkpointId: opts.checkpointId ?? null, artifactHashesPreserved: byUser ? [`agent-state:${agent.id}`, ...(agent.usage.tokens ? [`tokens:${agent.usage.tokens.input}/${agent.usage.tokens.output}`] : [])] : (agent.usage.tokens ? [`tokens:${agent.usage.tokens.input}/${agent.usage.tokens.output}`] : []), userOverride: byUser, at: this.now() });
    if (!transition.allowed) throw new OrganizationControlError(transition.rejectionReason ?? "profile transition rejected");
    agent.profileRequested = profileRequested; agent.profileEffective = toProfile; agent.selectedProfile = decision.selectedProfile; agent.hybrid = decision.hybrid; agent.hybridReasons = [...decision.reasons]; agent.policy = decision.policy; agent.agentConstraints = constraints; agent.reasoningEffort = decision.policy.reasoningEffort;
    agent.pinnedByUser = newPinned !== null; agent.pinnedProfile = newPinned; agent.actualModel = actualAfter;
    agent.transitions.push({ at: transition.at, fromProfile, toProfile, scope: transition.scope, reason: transition.reason, checkpointId: transition.checkpointId, userOverride: transition.userOverride, allowed: true, actualModelBefore: actualBefore, actualModelAfter: actualAfter });
    agent.updatedAt = this.now();
    if (agent.physical && agent.sessionId && actualAfter && actualBefore !== actualAfter && this.nativeAdapter?.switchModel) { void this.nativeAdapter.switchModel(agent.sessionId, actualAfter).catch(() => undefined); }
    this.audit({ actor: byUser ? "user" : "system", action: "agent.profile_change", target: agent.id, detail: `${fromProfile} -> ${toProfile} (${transition.reason})`, before: { profileRequested: transition.fromProfile, actualModel: actualBefore }, after: { profileRequested, profileEffective: toProfile, actualModel: actualAfter }, checkpointId: transition.checkpointId, authorized: byUser });
    this.emit("agent.profile_changed", { orgId: agent.orgId, agentId: agent.id, taskId: agent.taskId ?? undefined, data: { fromProfile, toProfile, scope: transition.scope, userOverride: byUser, pinned: agent.pinnedByUser, checkpointId: transition.checkpointId, actualModelBefore: actualBefore, actualModelAfter: actualAfter, reason: transition.reason } });
    return agent;
  }

  /** User-authorized constraint changes (increase or decrease budget/concurrency/freeOnly); propagated with audit. */
  updateOrganizationConstraints(orgId: string, patch: UserHardConstraints, opts: { actor?: string; authorized?: boolean; reason?: string } = {}): OrganizationRecord {
    if (opts.authorized !== true) throw new OrganizationControlError("constraint change requires explicit user authorization (authorized: true)");
    const org = this.orgs.get(orgId); if (!org) throw new OrganizationControlError("organization not found");
    const before = { ...org.constraints };
    const next: UserHardConstraints = { ...org.constraints, ...patch };
    if (next.freeOnly === true) { next.paidAuthorized = undefined; }
    for (const k of ["budgetCapUsd", "deadlineMs"] as const) { const v = next[k]; if (v !== null && v !== undefined && (!Number.isFinite(v) || v < 0)) throw new ConstraintViolationError(`${k} must be non-negative`); }
    for (const k of ["maxConcurrency", "maxAgents"] as const) { const v = next[k]; if (v !== null && v !== undefined && (!Number.isFinite(v) || v < 1)) throw new ConstraintViolationError(`${k} must be >= 1`); }
    if (next.maxDepth != null && (!Number.isFinite(next.maxDepth) || next.maxDepth < 0)) throw new ConstraintViolationError("maxDepth must be >= 0");
    org.constraints = next;
    const root = this.agents.get(org.rootAgentId)!;
    const rootDecision = this.controller.decide({ requestedProfile: org.profileRequested, constraints: next, signals: { text: org.objective, phase: "task" }, userPinnedProfile: root.pinnedProfile });
    org.policy = rootDecision.policy; root.policy = rootDecision.policy; root.agentConstraints = next; root.profileEffective = rootDecision.effectiveProfile; root.selectedProfile = rootDecision.selectedProfile; root.hybrid = rootDecision.hybrid; root.hybridReasons = [...rootDecision.reasons]; root.updatedAt = this.now();
    // Propagate tightened/updated hard constraints to existing descendants (never allow them to exceed the new org authority).
    for (const agent of this.listAgents(orgId)) {
      if (agent.id === root.id) continue;
      const beforeConstraints = agent.agentConstraints;
      const clamped = clampConstraintsToParent(next, beforeConstraints);
      const d = this.controller.decide({ requestedProfile: agent.profileRequested, constraints: clamped, signals: { text: agent.taskText ?? org.objective, phase: "agent" }, userPinnedProfile: agent.pinnedProfile });
      agent.agentConstraints = clamped; agent.policy = d.policy; agent.profileEffective = d.effectiveProfile; agent.selectedProfile = d.selectedProfile; agent.hybrid = d.hybrid; agent.hybridReasons = [...d.reasons]; agent.updatedAt = this.now();
      this.emit("agent.constraints_adjusted", { orgId, agentId: agent.id, data: { before: beforeConstraints, after: clamped, effectiveProfile: agent.profileEffective } });
    }
    this.audit({ actor: opts.actor ?? "user", action: "org.constraints", target: orgId, detail: opts.reason ?? "authorized interactive constraint update", before, after: next, authorized: true });
    this.emit("org.constraints_changed", { orgId, data: { before, after: next, actor: opts.actor ?? "user", reason: opts.reason ?? null } });
    return org;
  }

  completeVerification(input: { agentId?: string; taskId?: string; verified: boolean; independent: boolean; evidence: string; fresh?: boolean; verifierId?: string; artifacts?: string[]; files?: string[] }): { passed: boolean; gate: { passed: boolean; reason: string }; agent?: OrganizationAgentRecord; task?: OrganizationTaskRecord } {
    const agent = input.agentId ? this.agents.get(input.agentId) : (input.taskId ? (() => { const t = this.tasks.get(input.taskId); return t?.assignedAgentId ? this.agents.get(t.assignedAgentId) : undefined; })() : undefined);
    const task = input.taskId ? this.tasks.get(input.taskId) : (agent?.taskId ? this.tasks.get(agent.taskId) : undefined);
    if (!agent && !task) throw new OrganizationControlError("verification requires existing agent or task");
    const profile = agent?.profileEffective ?? "balanced";
    const gate = evaluateVerificationGate({ profile, verified: input.verified, independent: input.independent, evidence: input.evidence, remoteVerifierFresh: input.fresh });
    const at = this.now(); const status: VerificationStatus = gate.passed ? "passed" : "failed";
    if (agent) { agent.verification = { required: true, status, independent: input.independent, evidence: input.evidence || null, verifierId: input.verifierId ?? "independent-verifier", at }; agent.updatedAt = at; if (!gate.passed) { if (agent.status === "running" || agent.status === "completed" || agent.status === "created") { agent.status = "failed"; agent.error = gate.reason; } } else if (agent.status === "completed" || agent.status === "created") { agent.status = "completed"; } }
    if (task) { task.verification = { status, evidence: input.evidence || null, independent: input.independent, verifierId: input.verifierId ?? "independent-verifier", at }; if (gate.passed) task.status = "verified"; else if (task.status !== "cancelled") { task.status = "failed"; task.error = gate.reason; } task.endedAt = task.endedAt ?? at; if (task.startedAt) this.lastTaskDurations.set(task.id, Math.max(1, (task.endedAt ?? at) - task.startedAt)); if (input.artifacts) task.artifacts = Array.from(new Set([...(task.artifacts ?? []), ...input.artifacts])); }
    if (agent && input.files) agent.files = Array.from(new Set([...agent.files, ...input.files]));
    this.emit(gate.passed ? "verification.passed" : "verification.failed", { orgId: agent?.orgId ?? task?.orgId, agentId: agent?.id, taskId: task?.id, data: { profile: agent?.profileEffective, independent: input.independent, evidence: input.evidence, gate: gate.reason } });
    if (!gate.passed) throw new VerificationFailureError(gate.reason);
    return { passed: gate.passed, gate, agent, task };
  }

  async closeAgentSession(agentId: string, opts: { actor?: string; deleteSession?: boolean } = {}): Promise<{ closed: boolean; sessionDeleted: boolean; sessionId: string | null; agent: OrganizationAgentRecord }> {
    const agent = this.agents.get(agentId); if (!agent) throw new OrganizationControlError("agent not found");
    if (!agent.sessionId) return { closed: false, sessionDeleted: false, sessionId: null, agent };
    if (agent.ownedSession && opts.deleteSession !== false && this.nativeAdapter?.deleteSession) {
      const ok = await this.nativeAdapter.deleteSession(agent.sessionId).catch(() => false);
      if (ok) this.deletedSessions.add(agent.sessionId);
      this.audit({ actor: opts.actor ?? "user", action: "session.delete", target: agent.sessionId, detail: `delete owned native child session for agent ${agentId}`, authorized: true });
      this.emit("agent.session_deleted", { orgId: agent.orgId, agentId, data: { sessionId: agent.sessionId, deleted: ok } });
      return { closed: true, sessionDeleted: ok, sessionId: agent.sessionId, agent };
    }
    this.audit({ actor: opts.actor ?? "user", action: "session.detach", target: agent.sessionId, detail: `external/shared session preserved for agent ${agentId}`, authorized: true });
    return { closed: true, sessionDeleted: false, sessionId: agent.sessionId, agent };
  }

  getAgentState(agentId: string) {
    const agent = this.agents.get(agentId); if (!agent) return null;
    return { agent, task: agent.taskId ? this.tasks.get(agent.taskId) ?? null : null, messages: this.messages.filter((m) => m.fromAgentId === agentId || m.toAgentId === agentId), transitions: [...agent.transitions], sessionDeletable: agent.ownedSession && !!agent.sessionId };
  }

  snapshot(extra: Record<string, unknown> = {}) {
    const now = this.now();
    const orgs = Array.from(this.orgs.values()).map((o) => ({ ...o, constraints: { ...o.constraints }, policy: { ...o.policy } }));
    const agents = Array.from(this.agents.values()).map((a) => ({ ...a, agentConstraints: { ...a.agentConstraints }, policy: { ...a.policy }, usage: { ...a.usage, tokens: a.usage.tokens ? { ...a.usage.tokens } : null, servedModels: [...a.usage.servedModels] }, verification: { ...a.verification }, transitions: a.transitions.map((t) => ({ ...t })) }));
    const tasks = Array.from(this.tasks.values()).map((t) => ({ ...t, dependencies: [...t.dependencies], verification: { ...t.verification }, artifacts: [...(t.artifacts ?? [])] }));
    const criticalPaths: Record<string, { path: string[]; totalDurationMs: number; criticalPathOrder: string[] }> = {};
    for (const o of orgs) {
      const ts = tasks.filter((t) => t.orgId === o.id).map((t) => ({ id: t.id, dependencies: t.dependencies, estimatedDurationMs: this.lastTaskDurations.get(t.id) ?? t.estimatedDurationMs }));
      const cp = computeCriticalPath(ts); criticalPaths[o.id] = { path: cp.path, totalDurationMs: cp.totalDurationMs, criticalPathOrder: cp.order };
    }
    const agentsList = Array.from(this.agents.values());
    const totals = {
      organizations: orgs.length,
      agents: agentsList.length,
      physicalAgents: agentsList.filter((a) => a.physical).length,
      nativeSessionAgents: agentsList.filter((a) => a.executionClass === "native_session").length,
      externalSessionAgents: agentsList.filter((a) => a.executionClass === "external_session").length,
      logicalAgents: agentsList.filter((a) => a.executionClass === "logical").length,
      simulatedAgents: agentsList.filter((a) => a.executionClass === "simulated").length,
      unprovisionedAgents: agentsList.filter((a) => a.executionClass === "unprovisioned").length,
      sessions: new Set(agentsList.map((a) => a.sessionId).filter(Boolean)).size,
      sessionsDeleted: this.deletedSessions.size,
      tasks: tasks.length,
      tasksRunning: tasks.filter((t) => t.status === "running").length,
      tasksCompleted: tasks.filter((t) => t.status === "completed" || t.status === "verified").length,
      tasksVerified: tasks.filter((t) => t.status === "verified").length,
      tasksFailed: tasks.filter((t) => t.status === "failed").length,
      tasksCancelled: tasks.filter((t) => t.status === "cancelled").length,
      agentsVerifiedPassed: agentsList.filter((a) => a.verification.status === "passed").length,
      agentsVerificationFailed: agentsList.filter((a) => a.verification.status === "failed").length,
      messages: this.messages.length,
      transitions: agentsList.reduce((a, b) => a + b.transitions.length, 0),
      userOverrides: agentsList.reduce((a, b) => a + b.transitions.filter((t) => t.userOverride).length, 0),
      tokensKnownAgents: agentsList.filter((a) => a.usage.tokensKnown && a.usage.tokens).length,
      tokensUnknownAgents: agentsList.filter((a) => (a.status === "completed" || a.status === "failed") && !a.usage.tokensKnown).length,
      tokens: {
        input: agentsList.reduce((a, b) => a + (b.usage.tokensKnown && b.usage.tokens ? b.usage.tokens.input : 0), 0),
        output: agentsList.reduce((a, b) => a + (b.usage.tokensKnown && b.usage.tokens ? b.usage.tokens.output : 0), 0),
        reasoning: agentsList.reduce((a, b) => a + (b.usage.tokensKnown && b.usage.tokens ? b.usage.tokens.reasoning : 0), 0),
        cacheRead: agentsList.reduce((a, b) => a + (b.usage.tokensKnown && b.usage.tokens ? b.usage.tokens.cacheRead : 0), 0),
      },
      tokensNote: "sums include only agents with reported (known) token usage; unknown usage is never fabricated",
      listCostKnownUsd: Number(agentsList.reduce((a, b) => a + (b.usage.costKnown && typeof b.usage.listCostUsd === "number" ? b.usage.listCostUsd : 0), 0).toFixed(8)),
      costUnknownAgents: agentsList.filter((a) => (a.status === "completed" || a.status === "failed") && !a.usage.costKnown).length,
      wallClockMs: now - (orgs.length ? Math.min(...orgs.map((o) => o.createdAt)) : now),
      tools: agentsList.reduce((a, b) => a + b.toolCalls, 0),
      files: Array.from(new Set(agentsList.flatMap((a) => a.files))),
      freeOnlyOrgs: orgs.filter((o) => o.policy.freeOnly).length,
      activeSessionsInFlight: this.taskInFlight.size,
    };
    return {
      schema: V17_ORGANIZATION_SCHEMA, generatedAt: new Date(now).toISOString(), now, version: this.seq,
      organizations: orgs, agents, tasks, messages: this.messages.map((m) => ({ ...m })), audits: this.audits.map((a) => ({ ...a })),
      criticalPaths, totals, recentEvents: this.events.slice(-50).map((e) => ({ ...e })), ...extra,
    };
  }
}
