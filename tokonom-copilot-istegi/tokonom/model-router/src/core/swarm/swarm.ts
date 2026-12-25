/**
 * V9 WP19-WP39: recursive free-agent swarm engine.
 * Supports unbounded-by-design free child delegation (limited only by real resource budgets,
 * concurrency and security capabilities), parent/child/root task lineage, dynamic recursive
 * delegation, blackboard artifacts, independent verification, free repair swarms, paid
 * escalation gating, dynamic model specialization, cancellation propagation, semantic dedup,
 * loop/explosion detection, shared artifact memory and full resource/cost accounting.
 */
import { createHash } from "node:crypto";
import type {
  AgentNode, AgentRole, Artifact, Capability, ChildTaskRequest, ExecutorResult, ExecutorUsage, MasterRole, ResourceBudget, ResourceUsage,
  SwarmConfig, SwarmExecutor, SwarmMessage, SwarmPolicy, SwarmRunResult, SwarmView, TaskNode, TraceEvent, VerificationVerdict, WorkerRole,
} from "./types.ts";
import { ALL_CAPABILITIES, PRIVILEGED_CAPABILITIES, defaultBudget, isMasterRole, zeroUsage } from "./types.ts";
import { MessageBus } from "./messaging.ts";
import type { WorkspaceManager } from "./workspace.ts";

export interface ObjectiveSpec {
  title: string;
  description?: string;
  category?: string;
  difficulty?: number;
  kind?: TaskNode["kind"];
  verify?: boolean;
  priority?: number;
  criticalPathWeight?: number;
  capabilitiesRequired?: Capability[];
  model?: string;
  role?: AgentRole;
}

export interface SwarmModelConfig {
  rootModel?: string;
  freeModels?: string[];
  paidModels?: string[];
}

export interface SwarmRunOptions {
  model?: SwarmModelConfig;
  workspaceManager?: WorkspaceManager | null;
}

const TERMINAL: TaskNode["status"][] = ["done", "failed", "cancelled"];

export function defaultSwarmConfig(patch: Partial<SwarmConfig> = {}): SwarmConfig {
  const base: SwarmConfig = {
    maxConcurrency: 4,
    rootBudget: { maxAgents: Infinity, maxDepth: Infinity, maxTokens: Infinity, maxListCostUsd: Infinity, maxWallMs: Infinity, maxToolCalls: Infinity, maxPaidCalls: 0 },
    rootCapabilities: ["plan", "delegate", "spawn_submaster", "read", "execute", "write_workspace", "edit", "verify", "repair", "integrate", "spawn_worker"],
    policy: { paidEscalationAllowed: false, allowSecrets: false, maxPaidCallsPerRoot: 0, maxListCostUsdPerRoot: Infinity, orgSemanticDedup: true, earlyTermination: true },
    explosion: { maxDepth: 512, maxIdenticalSignatures: 32, maxTasks: Infinity },
    verification: { defaultRequired: true, minIndependentVerifiers: 1, requireDifferentFamily: true },
    repair: { maxFreeRepairs: 2, allowPaidEscalation: false },
    retriesPerTask: 2,
  };
  return {
    ...base, ...patch,
    rootBudget: { ...base.rootBudget, ...(patch.rootBudget ?? {}) },
    policy: { ...base.policy, ...(patch.policy ?? {}) },
    explosion: { ...base.explosion, ...(patch.explosion ?? {}) },
    verification: { ...(base.verification ?? {}), ...(patch.verification ?? {}) },
    repair: { ...(base.repair ?? {}), ...(patch.repair ?? {}) },
  };
}

function hash(s: string): string { return createHash("sha256").update(s).digest("hex"); }
function taskSignature(s: { title: string; description?: string; category?: string; scope?: string }): string {
  return hash(`${(s.title ?? "").trim().toLowerCase()}|${(s.description ?? "").trim().toLowerCase()}|${s.category ?? "generic"}|${s.scope ?? "root"}`);
}
function familyOf(model: string): string {
  const base = model.replace(/#.*$/, "");
  return base.split("/").pop()?.split(/[-_]/)[0]?.toLowerCase() ?? base.toLowerCase();
}
function normUsage(u?: Partial<ExecutorUsage>, fallbackPaid?: boolean): ResourceUsage {
  const tokens = Number(u?.tokens ?? ((u?.tokensInput ?? 0) + (u?.tokensOutput ?? 0) + (u?.tokensReasoning ?? 0)));
  return {
    agentsSpawned: 0, tokens: Math.max(0, tokens), listCostUsd: Math.max(0, Number(u?.listCostUsd ?? 0)),
    wallMs: Math.max(0, Number(u?.wallMs ?? 0)), toolCalls: Math.max(0, Number(u?.toolCalls ?? 0)),
    paidCalls: Math.max(0, Number(u?.paidCalls ?? (fallbackPaid && (tokens > 0 || Number(u?.listCostUsd ?? 0) > 0) ? 1 : 0))),
  };
}
function addUsage(a: ResourceUsage, b: ResourceUsage): void {
  a.agentsSpawned += b.agentsSpawned; a.tokens += b.tokens; a.listCostUsd += b.listCostUsd; a.wallMs += b.wallMs; a.toolCalls += b.toolCalls; a.paidCalls += b.paidCalls;
}

export class RecursiveSwarm {
  readonly cfg: SwarmConfig;
  readonly bus: MessageBus;
  readonly agents = new Map<string, AgentNode>();
  readonly tasks = new Map<string, TaskNode>();
  readonly artifacts = new Map<string, Artifact>();
  readonly trace: TraceEvent[] = [];
  readonly usage: ResourceUsage = zeroUsage();
  readonly notes: string[] = [];
  private agentSeq = 0;
  private taskSeq = 0;
  private traceSeq = 0;
  private logicalClock = 0;
  private rootTaskId = "";
  private rootAgentId = "";
  private executor!: SwarmExecutor;
  private opts: SwarmRunOptions = {};
  private runStartedWall = 0;
  private inFlight = new Set<string>();
  private peakConcurrency = 0;
  private dedupedTasks = 0;
  private securityViolations = 0;
  private loopDetections = 0;
  private explosionDetections = 0;
  private verificationsRun = 0;
  private verificationsPassed = 0;
  private verificationsFailed = 0;
  private repairsSpawned = 0;
  private signatureCounts = new Map<string, number>();
  private escalationCandidateFrom: string | null = null;
  private mergeConflicts = 0;
  private earlyTerminated = false;
  private cancelled = false;

  constructor(config: Partial<SwarmConfig> = {}, opts: { clock?: () => number } = {}) {
    this.cfg = defaultSwarmConfig(config);
    this.cfg.clock = this.cfg.clock ?? opts.clock;
    this.bus = new MessageBus({ clock: () => this.clock() });
  }

  clock(): number {
    return this.cfg.clock ? this.cfg.clock() : this.logicalClock;
  }
  private tick(): number { this.logicalClock += 1; return this.clock(); }
  private traceEvent(type: TraceEvent["type"], detail: Record<string, unknown>, agentId?: string | null, taskId?: string | null): void {
    this.trace.push({ seq: ++this.traceSeq, at: this.clock(), type, agentId: agentId ?? null, taskId: taskId ?? null, detail });
  }

  private sanitizeRootCapabilities(requested: Capability[]): Capability[] {
    const ceiling = this.cfg.policy.capabilityCeiling ? new Set(this.cfg.policy.capabilityCeiling) : null;
    const out = new Set<Capability>();
    for (const c of requested) {
      if (!ALL_CAPABILITIES.includes(c)) continue;
      if (ceiling && !ceiling.has(c)) continue;
      if (c === "secrets:read" && !this.cfg.policy.allowSecrets) continue;
      if (c === "paid_escalate" && !this.cfg.policy.paidEscalationAllowed) continue;
      out.add(c);
    }
    return Array.from(out);
  }

  private subtreeAgents(agentId: string): AgentNode[] {
    const out: AgentNode[] = [];
    const collect = (id: string) => { const a = this.agents.get(id); if (!a) return; out.push(a); for (const c of a.children) collect(c); };
    collect(agentId);
    return out;
  }

  private subtreeUsage(agentId: string): ResourceUsage {
    const u = zeroUsage();
    for (const a of this.subtreeAgents(agentId)) addUsage(u, a.usage);
    return u;
  }

  private nearestMaster(agent: AgentNode): AgentNode {
    let cur: AgentNode | undefined = agent;
    const seen = new Set<string>();
    while (cur && !isMasterRole(cur.role)) {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      cur = cur.parentAgentId ? this.agents.get(cur.parentAgentId) : undefined;
    }
    return cur ?? this.agents.get(this.rootAgentId) ?? agent;
  }

  private freeModel(opts: SwarmRunOptions, avoid?: string): string {
    const models = opts.model?.freeModels?.length ? opts.model.freeModels : ["free-primary"];
    if (!avoid) return models[0];
    const alt = models.find((m) => m !== avoid && familyOf(m) !== familyOf(avoid)) ?? models.find((m) => m !== avoid) ?? models[0];
    return alt;
  }

  private isFreeModelOf(model: string, opts: SwarmRunOptions): boolean {
    if (opts.model?.paidModels?.includes(model)) return false;
    if (opts.model?.freeModels?.length) return opts.model.freeModels.includes(model);
    return !/paid|deepseek-v4|muse-ember/i.test(model);
  }

  private spawnAgent(spec: {
    role: AgentRole; parent: AgentNode | null; scope: string; model: string; free: boolean; capabilitiesRequested: Capability[]; budgetRequested?: Partial<ResourceBudget>;
    understand?: string; paidEscalationRequested?: boolean;
  }): { agent?: AgentNode; denied?: string } {
    const parent = spec.parent;
    const rootDepth = parent ? parent.depth + 1 : 0;
    const maxDepth = Math.min(this.cfg.rootBudget.maxDepth, this.cfg.explosion.maxDepth ?? 512);
    if (rootDepth > maxDepth) { this.traceEvent("budget_denied", { reason: "max depth exceeded", depth: rootDepth, maxDepth }, parent?.id, null); return { denied: "max depth / real safety limit exceeded" }; }
    if (this.agents.size >= this.cfg.rootBudget.maxAgents) { this.traceEvent("budget_denied", { reason: "root maxAgents reached", agents: this.agents.size }, parent?.id, null); return { denied: "root maxAgents budget exhausted" }; }
    if (this.cfg.explosion.maxTasks !== undefined && this.cfg.explosion.maxTasks !== Infinity && this.tasks.size >= this.cfg.explosion.maxTasks) {
      this.explosionDetections += 1; this.traceEvent("explosion_detected", { reason: "task safety guard", tasks: this.tasks.size }, parent?.id, null); return { denied: "task explosion guard triggered" };
    }
    // Capability inheritance: child capabilities are strictly the intersection with parent (or root ceiling).
    const parentCaps = parent ? new Set(parent.capabilities) : new Set(this.sanitizeRootCapabilities(this.cfg.rootCapabilities));
    const granted: Capability[] = [];
    const deniedCaps: Capability[] = [];
    for (const c of spec.capabilitiesRequested) {
      const privileged = PRIVILEGED_CAPABILITIES.includes(c);
      if (parentCaps.has(c)) { if (c === "paid_escalate" && !this.cfg.policy.paidEscalationAllowed) { deniedCaps.push(c); continue; } if (c === "secrets:read" && !this.cfg.policy.allowSecrets) { deniedCaps.push(c); continue; } granted.push(c); }
      else deniedCaps.push(c);
    }
    if (deniedCaps.length) {
      // Requesting a privileged capability that the parent does not hold is a least-privilege violation attempt: it is never granted.
      const privDenied = deniedCaps.filter((c) => PRIVILEGED_CAPABILITIES.includes(c));
      if (privDenied.length) { this.securityViolations += 1; this.traceEvent("security_violation", { reason: "capability escalation denied", requested: deniedCaps, privileged: privDenied }, parent?.id ?? null, null); }
    }
    // Budget allocation from parent's remaining subtree allowance (finite budgets only).
    let budget: ResourceBudget;
    if (!parent) budget = defaultBudget({ ...this.cfg.rootBudget, ...(spec.budgetRequested ?? {}) }, this.cfg.rootBudget);
    else {
      const used = this.subtreeUsage(parent.id);
      const rem: ResourceBudget = {
        maxAgents: parent.budget.maxAgents === Infinity ? Infinity : Math.max(0, parent.budget.maxAgents - used.agentsSpawned),
        maxDepth: maxDepth - rootDepth,
        maxTokens: parent.budget.maxTokens === Infinity ? Infinity : Math.max(0, parent.budget.maxTokens - used.tokens),
        maxListCostUsd: parent.budget.maxListCostUsd === Infinity ? Infinity : Math.max(0, parent.budget.maxListCostUsd - used.listCostUsd),
        maxWallMs: parent.budget.maxWallMs === Infinity ? Infinity : Math.max(0, parent.budget.maxWallMs - used.wallMs),
        maxToolCalls: parent.budget.maxToolCalls === Infinity ? Infinity : Math.max(0, parent.budget.maxToolCalls - used.toolCalls),
        maxPaidCalls: parent.budget.maxPaidCalls === Infinity ? Infinity : Math.max(0, parent.budget.maxPaidCalls - used.paidCalls),
      };
      if (rem.maxAgents <= 0 || rem.maxTokens <= 0 || rem.maxWallMs <= 0 || rem.maxToolCalls <= 0) {
        this.traceEvent("budget_denied", { reason: "parent resource budget exhausted", parent: parent.id, remaining: rem }, parent.id, null);
        return { denied: "parent agent resource budget exhausted (real resource limit)" };
      }
      const req = spec.budgetRequested ?? {};
      const clampField = (requested: number | undefined, remaining: number) => requested === undefined ? remaining : Math.min(requested, remaining);
      budget = {
        maxAgents: clampField(req.maxAgents, rem.maxAgents), maxDepth: Math.min(req.maxDepth ?? rem.maxDepth, rem.maxDepth),
        maxTokens: clampField(req.maxTokens, rem.maxTokens), maxListCostUsd: clampField(req.maxListCostUsd, rem.maxListCostUsd),
        maxWallMs: clampField(req.maxWallMs, rem.maxWallMs), maxToolCalls: clampField(req.maxToolCalls, rem.maxToolCalls), maxPaidCalls: clampField(req.maxPaidCalls, rem.maxPaidCalls),
      };
      if (budget.maxPaidCalls > 0 && (!this.cfg.policy.paidEscalationAllowed || !parent.paidEscalationAllowed) && spec.free !== false) budget.maxPaidCalls = 0;
    }
    const id = parent ? `agent-${++this.agentSeq}` : "agent-root";
    if (!parent) this.agentSeq = 0;
    const paidAllowed = this.cfg.policy.paidEscalationAllowed && (parent ? parent.paidEscalationAllowed : true) && granted.includes("paid_escalate");
    const agent: AgentNode = {
      id, role: spec.role, parentAgentId: parent?.id ?? null, rootAgentId: this.rootAgentId || id, masterId: isMasterRole(spec.role) ? id : (parent?.masterId ?? null),
      scope: spec.scope, model: spec.model, free: spec.free, capabilities: granted, paidEscalationAllowed: paidAllowed, budget, usage: zeroUsage(),
      status: "ready", children: [], tasksAssigned: [], tasksCompleted: 0, tasksFailed: 0, verificationsPassed: 0, verificationsFailed: 0, paidCalls: 0,
      paidRationales: [], specialization: {}, successorId: null, depth: rootDepth, demotions: 0, createdAt: this.clock(),
    };
    this.agents.set(id, agent);
    if (parent) parent.children.push(id);
    if (!parent) { this.rootAgentId = id; agent.rootAgentId = id; agent.masterId = id; }
    this.usage.agentsSpawned += 1;
    if (spec.understand) agent.metadata = { understand: spec.understand };
    this.traceEvent("agent_spawned", { role: spec.role, parent: parent?.id ?? null, model: spec.model, free: spec.free, capabilities: granted, denied: deniedCaps, depth: agent.depth }, id, null);
    return { agent };
  }

  private createTask(spec: ObjectiveSpec | (ChildTaskRequest & { scope?: string }), opts: { parentTask: TaskNode | null; ownerAgent: AgentNode; assignedAgentId?: string | null; metadata?: Record<string, unknown>; kindOverride?: TaskNode["kind"] }): { task?: TaskNode; deduped?: boolean; denied?: string; dedupedTo?: TaskNode } {
    const parent = opts.parentTask;
    const scope = (spec as any).scope ?? opts.ownerAgent.scope ?? "root";
    const sig = taskSignature({ title: spec.title, description: spec.description, category: spec.category ?? parent?.category ?? "generic", scope });
    const lineageTitles = parent ? parent.lineage.map((id) => this.tasks.get(id)?.signature).filter(Boolean) : [];
    if (lineageTitles.includes(sig)) {
      this.loopDetections += 1;
      this.traceEvent("loop_detected", { signature: sig, title: spec.title, ancestor: parent?.id }, opts.ownerAgent.id, parent?.id ?? null);
      return { denied: "recursive loop detected: identical task signature already in lineage" };
    }
    const count = this.signatureCounts.get(sig) ?? 0;
    const maxIdent = this.cfg.explosion.maxIdenticalSignatures ?? 32;
    if (count >= maxIdent) {
      this.explosionDetections += 1;
      this.traceEvent("explosion_detected", { signature: sig, count, maxIdentical: maxIdent, title: spec.title }, opts.ownerAgent.id, parent?.id ?? null);
      return { denied: "explosion guard: too many identical task signatures" };
    }
    if (this.cfg.policy.orgSemanticDedup && parent) {
      const existing = Array.from(this.tasks.values()).find((t) => t.signature === sig && t.status !== "cancelled" && t.id !== parent.id);
      if (existing) {
        this.dedupedTasks += 1;
        this.traceEvent("task_deduped", { signature: sig, existing: existing.id, requestedTitle: spec.title }, opts.ownerAgent.id, parent.id);
        return { deduped: true, dedupedTo: existing };
      }
    }
    if (this.cfg.explosion.maxTasks !== undefined && this.cfg.explosion.maxTasks !== Infinity && this.tasks.size >= this.cfg.explosion.maxTasks) {
      this.explosionDetections += 1;
      this.traceEvent("explosion_detected", { reason: "maxTasks guard", tasks: this.tasks.size }, opts.ownerAgent.id, parent?.id ?? null);
      return { denied: "explosion guard triggered" };
    }
    this.signatureCounts.set(sig, count + 1);
    const id = parent ? `task-${++this.taskSeq}` : "task-root";
    const lineage = parent ? [...parent.lineage, id] : [id];
    const rootTaskId = parent ? parent.rootTaskId : id;
    const maxDepth = Math.min(this.cfg.rootBudget.maxDepth, this.cfg.explosion.maxDepth ?? 512);
    if (lineage.length > maxDepth + 1) {
      this.traceEvent("budget_denied", { reason: "task lineage depth exceeds real safety limit", depth: lineage.length, maxDepth }, opts.ownerAgent.id, parent?.id ?? null);
      return { denied: "max task depth exceeded" };
    }
    const requiredVerify = (spec as any).verify ?? (spec.kind === "verification" ? false : this.cfg.verification?.defaultRequired !== false);
    const task: TaskNode = {
      id, rootTaskId, parentTaskId: parent?.id ?? null, lineage, title: spec.title, description: spec.description ?? "", category: spec.category ?? parent?.category ?? "generic",
      difficulty: Number(spec.difficulty ?? parent?.difficulty ?? 2), kind: opts.kindOverride ?? spec.kind ?? (parent ? "development" : "generic"),
      status: "pending", priority: Number(spec.priority ?? parent?.priority ?? 0), criticalPathWeight: Number(spec.criticalPathWeight ?? spec.difficulty ?? 1),
      dependencies: [...(((spec as any).dependencies as string[] | undefined) ?? [])], childTaskIds: [], assignedAgentId: opts.assignedAgentId ?? null, ownerMasterId: this.nearestMaster(opts.ownerAgent).id,
      budget: defaultBudget({ ...(((spec as any).budget as Partial<ResourceBudget> | undefined) ?? {}) }), usage: zeroUsage(), capabilitiesRequired: [...(spec.capabilitiesRequired ?? [])],
      verification: { required: requiredVerify, verified: false, attempts: 0, history: [] },
      artifacts: [], attempts: 0, maxAttempts: Math.max(1, this.cfg.retriesPerTask ?? 2), createdAt: this.clock(), signature: sig,
      ...(parent && taskKindRepair(opts.kindOverride ?? spec.kind) ? { repairOf: parent.id } : {}),
      metadata: { ...(opts.metadata ?? {}) },
    };
    if (parent && (opts.kindOverride === "repair" || spec.kind === "repair") && !task.repairOf) task.repairOf = parent.id;
    this.tasks.set(id, task);
    if (parent) parent.childTaskIds.push(id);
    this.traceEvent("task_created", { title: task.title, role: task.kind, parent: parent?.id ?? null, assigned: task.assignedAgentId, verify: task.verification.required }, opts.ownerAgent.id, id);
    if (task.assignedAgentId) {
      const agent = this.agents.get(task.assignedAgentId);
      if (agent) agent.tasksAssigned.push(id);
      if (opts.ownerAgent.id !== task.assignedAgentId) this.bus.send({ from: opts.ownerAgent.id, to: task.assignedAgentId, type: "TASK_ASSIGNMENT", taskId: id, rootTaskId, payload: { title: task.title, description: task.description } });
    }
    return { task };
  }

  private addArtifact(input: { kind: Artifact["kind"]; content: string; task: TaskNode; agent: AgentNode; path?: string; verified?: boolean; verdict?: "pass" | "fail" | "inconclusive"; metadata?: Record<string, unknown> }): Artifact {
    const h = hash(input.content);
    const existing = this.artifacts.get(h);
    if (existing) {
      if (input.verified && !existing.verified) { existing.verified = true; existing.verificationVerdict = input.verdict ?? existing.verificationVerdict; }
      if (!input.task.artifacts.includes(h)) input.task.artifacts.push(h);
      return existing;
    }
    const art: Artifact = {
      hash: h, kind: input.kind, content: input.content, taskId: input.task.id, agentId: input.agent.id, createdAt: this.clock(), ...(input.path ? { path: input.path } : {}),
      verified: !!input.verified, ...(input.verdict ? { verificationVerdict: input.verdict } : {}), lineage: [...input.task.lineage], ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.artifacts.set(h, art);
    if (!input.task.artifacts.includes(h)) input.task.artifacts.push(h);
    this.traceEvent("artifact_stored", { hash: h, kind: art.kind, taskId: input.task.id, dedupe: false }, input.agent.id, input.task.id);
    this.bus.send({ from: input.agent.id, to: "*", type: "ARTIFACT_READY", taskId: input.task.id, rootTaskId: input.task.rootTaskId, payload: { hash: h, kind: art.kind, path: input.path ?? null } });
    return art;
  }

  private account(agent: AgentNode, task: TaskNode | null, raw: Partial<ExecutorUsage> | undefined): ResourceUsage {
    const u = normUsage(raw, !agent.free);
    addUsage(agent.usage, u);
    if (task) addUsage(task.usage, u);
    this.usage.tokens += u.tokens; this.usage.listCostUsd += u.listCostUsd; this.usage.wallMs += u.wallMs; this.usage.toolCalls += u.toolCalls; this.usage.paidCalls += u.paidCalls;
    if (u.paidCalls > 0) agent.paidCalls += u.paidCalls;
    return u;
  }

  private makeView(rootTaskId: string): SwarmView {
    const self = this;
    return {
      rootTaskId,
      get agents() { return Array.from(self.agents.values()); },
      get tasks() { return Array.from(self.tasks.values()); },
      get artifacts() { return Array.from(self.artifacts.values()); },
      get messages() { return self.bus.all(); },
      getTask: (id) => self.tasks.get(id),
      getAgent: (id) => self.agents.get(id),
      getArtifact: (h) => self.artifacts.get(h),
      ask: (from, to, taskId, payload) => self.bus.ask({ from, to, taskId, rootTaskId, question: String(payload.question ?? ""), payload }),
      send: (from, to, type, taskId, payload) => self.bus.send({ from, to, type, taskId, rootTaskId, payload }),
      clock: () => self.clock(),
    };
  }

  private chooseWorkerModel(agent: AgentNode, task: TaskNode, role: AgentRole, avoidModel?: string): { model: string; free: boolean } {
    const parent = this.agents.get(task.ownerMasterId ?? agent.id) ?? agent;
    const chosen = this.executor.chooseModel?.({ role, task, parent, swarm: this.makeView(task.rootTaskId) });
    if (chosen) return chosen;
    const m = role === "VERIFICATION_WORKER" || role === "REPAIR_WORKER" || role === "WORKER" || role === "SECURITY_WORKER" || role === "INTEGRATION_WORKER"
      ? this.freeModel(this.opts, avoidModel)
      : this.freeModel(this.opts);
    return { model: m, free: true };
  }

  private spawnChildAgent(parentAgent: AgentNode, parentTask: TaskNode, spec: ChildTaskRequest & { scope?: string }): { agent?: AgentNode; denied?: string } {
    const role: AgentRole = spec.role ?? "WORKER";
    // Capability-based delegation authority: an agent may only create children when authorized to delegate/spawn.
    const canDelegate = parentAgent.capabilities.includes("delegate") || parentAgent.capabilities.includes("spawn_submaster") || parentAgent.capabilities.includes("spawn_worker");
    if (!canDelegate) {
      this.traceEvent("security_violation", { reason: "delegation attempted by agent without delegate/spawn capability", requestedRole: role }, parentAgent.id, parentTask.id);
      this.securityViolations += 1;
      return { denied: "agent lacks delegation capability (least privilege)" };
    }
    if (isMasterRole(role) && !(parentAgent.capabilities.includes("delegate") || parentAgent.capabilities.includes("spawn_submaster"))) {
      this.traceEvent("security_violation", { reason: "sub-master creation attempted without delegation authority", requestedRole: role }, parentAgent.id, parentTask.id);
      this.securityViolations += 1;
      return { denied: "agent lacks delegation authority to create sub-masters" };
    }
    const baseCaps: Capability[] = isMasterRole(role)
      ? ["plan", "delegate", "read", "execute", "verify", "repair", "spawn_worker", ...(parentAgent.capabilities.includes("spawn_submaster") ? ["spawn_submaster"] as Capability[] : []), ...(role === "SECURITY_MASTER" ? ["security_review"] as Capability[] : []), ...(role === "VERIFICATION_MASTER" ? ["verify"] as Capability[] : [])]
      : role === "VERIFICATION_WORKER" ? ["read", "verify"] : role === "REPAIR_WORKER" ? ["read", "execute", "repair"] : role === "SECURITY_WORKER" ? ["read", "security_review"] : role === "INTEGRATION_WORKER" ? ["read", "write_workspace", "integrate"] : ["read", "execute"];
    const requestedRaw = Array.from(new Set<Capability>([...baseCaps, ...(spec.capabilitiesRequired ?? [])]));
    // Least privilege: children never gain paid escalation or secret access, and non-master workers never gain delegation powers.
    const forbiddenForChild: Capability[] = isMasterRole(role)
      ? ["paid_escalate", "secrets:read"]
      : ["paid_escalate", "secrets:read", "delegate", "spawn_submaster", "spawn_worker"];
    const deniedPrivileged = requestedRaw.filter((c) => forbiddenForChild.includes(c));
    if (deniedPrivileged.length) {
      this.securityViolations += 1;
      this.traceEvent("security_violation", { reason: "child requested privileged capabilities denied by least privilege", requested: deniedPrivileged, role }, parentAgent.id, parentTask.id);
    }
    const requested = requestedRaw.filter((c) => !forbiddenForChild.includes(c));
    const modelChoice = spec.model ? { model: spec.model, free: this.isFreeModelOf(spec.model, this.opts) } : this.chooseWorkerModel(parentAgent, parentTask, role, parentAgent.model);
    // A requested paid model requires paid capability/budget; otherwise deny and fall back to free.
    if (!modelChoice.free && !(parentAgent.paidEscalationAllowed && this.cfg.policy.paidEscalationAllowed)) {
      this.traceEvent("budget_denied", { reason: "paid model requires paid_escalate capability and policy", requestedModel: modelChoice.model }, parentAgent.id, parentTask.id);
      const freeAlt = this.freeModel(this.opts, parentAgent.model);
      return this.spawnAgent({ role, parent: parentAgent, scope: spec.scope ?? parentTask.title, model: freeAlt, free: true, capabilitiesRequested: requested, budgetRequested: spec.budget });
    }
    return this.spawnAgent({ role, parent: parentAgent, scope: spec.scope ?? parentTask.title, model: modelChoice.model, free: modelChoice.free, capabilitiesRequested: requested, budgetRequested: spec.budget });
  }

  private findOrSpawnVerifier(task: TaskNode, solver: AgentNode, counterexample?: string): { agent?: AgentNode; independent: boolean; reason?: string } {
    const owner = this.agents.get(task.ownerMasterId ?? this.rootAgentId) ?? solver;
    const solverFamily = familyOf(solver.model);
    // Reuse an existing responsible verification worker in the owner's subtree when independent enough.
    const existing = Array.from(this.agents.values()).find((a) => a.role === "VERIFICATION_WORKER" && a.id !== solver.id && (a.model !== solver.model || !this.cfg.verification?.requireDifferentFamily));
    if (existing) return { agent: existing, independent: existing.id !== solver.id };
    const avoid = this.cfg.verification?.requireDifferentFamily ? solver.model : undefined;
    const chosen = this.chooseWorkerModel(owner, task, "VERIFICATION_WORKER", avoid);
    let model = chosen.model; let free = chosen.free;
    if (this.cfg.verification?.requireDifferentFamily && familyOf(model) === solverFamily) {
      const alt = this.freeModel(this.opts, solver.model);
      if (familyOf(alt) !== solverFamily) { model = alt; free = true; } else {
        const alt2 = (this.opts.model?.freeModels ?? []).find((m) => familyOf(m) !== solverFamily);
        if (alt2) { model = alt2; free = true; }
      }
    }
    const spawned = this.spawnAgent({
      role: "VERIFICATION_WORKER", parent: owner, scope: "verification:" + task.category, model, free,
      capabilitiesRequested: ["read", "verify"], budgetRequested: { maxAgents: 1, maxTokens: owner.budget.maxTokens === Infinity ? Infinity : Math.max(1, Math.floor(owner.budget.maxTokens / 4)) },
    });
    if (spawned.agent) return { agent: spawned.agent, independent: true };
    // Fall back to any independent agent with verify capability (never the solver itself).
    const fallback = Array.from(this.agents.values()).find((a) => a.id !== solver.id && a.capabilities.includes("verify"));
    if (fallback) return { agent: fallback, independent: true };
    return { independent: false, reason: spawned.denied ?? "no independent verifier agent available" };
  }

  private async verifyTask(task: TaskNode, solver: AgentNode, artifact: Artifact | null, opts: { counterexample?: string } = {}): Promise<{ verdict: VerificationVerdict["verdict"]; evidence: string; counterexample?: string; verifierId?: string; verifierModel?: string; independent: boolean; usage?: Partial<ExecutorUsage> }> {
    const v = this.findOrSpawnVerifier(task, solver, opts.counterexample);
    if (!v.agent) return { verdict: "inconclusive", evidence: v.reason ?? "no independent verifier", independent: false };
    const verifier = v.agent;
    const blind = true;
    task.verification.attempts += 1;
    this.bus.send({ from: task.ownerMasterId ?? this.rootAgentId, to: verifier.id, type: "VERIFICATION_REQUEST", taskId: task.id, rootTaskId: task.rootTaskId, payload: { artifactHash: artifact?.hash ?? null, blind, counterexample: opts.counterexample ?? null } });
    let verdict: VerificationVerdict;
    try {
      verdict = await this.executor.verify({
        agent: verifier, task, artifact, verifierAgent: verifier,
        originalSolverAgentId: blind ? null : solver.id, originalSolverModel: blind ? null : solver.model,
        blind, ...(opts.counterexample ? { counterexample: opts.counterexample } : {}),
      });
    } catch (err) {
      verdict = { verdict: "inconclusive", evidence: `verifier error: ${String((err as any)?.message ?? err)}` };
    }
    const u = this.account(verifier, null, verdict.usage);
    if (verifier.usage.paidCalls > 0) this.usage.paidCalls += 0; // already included in account
    this.verificationsRun += 1;
    const independent = verifier.id !== solver.id;
    task.verification.verifierAgentId = verifier.id;
    task.verification.verifierModel = verifier.model;
    task.verification.independent = independent;
    task.verification.verdict = verdict.verdict;
    task.verification.evidence = verdict.evidence;
    if (verdict.counterexample) task.verification.counterexample = verdict.counterexample;
    task.verification.history.push({ at: this.clock(), verdict: verdict.verdict, verifier: verifier.id, evidence: verdict.evidence.slice(0, 500) });
    task.verification.verified = verdict.verdict === "pass" && independent;
    this.bus.send({ from: verifier.id, to: task.ownerMasterId ?? this.rootAgentId, type: "VERIFICATION_RESULT", taskId: task.id, rootTaskId: task.rootTaskId, payload: { verdict: verdict.verdict, evidence: verdict.evidence, blind, independent } });
    if (verdict.counterexample || verdict.verdict === "fail") this.bus.send({ from: verifier.id, to: task.ownerMasterId ?? this.rootAgentId, type: "COUNTEREXAMPLE", taskId: task.id, rootTaskId: task.rootTaskId, payload: { counterexample: verdict.counterexample ?? verdict.evidence } });
    if (verdict.verdict === "pass") { task.verification.verified = independent; verifier.verificationsPassed += 1; }
    else { verifier.verificationsFailed += 1; }
    void u;
    return { verdict: verdict.verdict, evidence: verdict.evidence, ...(verdict.counterexample ? { counterexample: verdict.counterexample } : {}), verifierId: verifier.id, verifierModel: verifier.model, independent, usage: verdict.usage };
  }

  private async spawnRepair(task: TaskNode, solver: AgentNode, counterexample: string | undefined, evidence: string): Promise<boolean> {
    const round = Number(task.metadata.repairRound ?? 0) + 1;
    const maxRepairs = this.cfg.repair?.maxFreeRepairs ?? 2;
    if (round > maxRepairs) return false;
    const owner = this.agents.get(task.ownerMasterId ?? this.rootAgentId) ?? this.nearestMaster(solver);
    const avoid = solver.model;
    const chosen = this.chooseWorkerModel(owner, task, "REPAIR_WORKER", avoid);
    let model = chosen.model; let free = chosen.free;
    if (this.cfg.verification?.requireDifferentFamily && familyOf(model) === familyOf(avoid)) {
      const alt = this.freeModel(this.opts, avoid);
      if (familyOf(alt) !== familyOf(avoid)) { model = alt; free = true; }
    }
    if (!free && !owner.paidEscalationAllowed) { const alt = this.freeModel(this.opts, avoid); model = alt; free = true; }
    const spawned = this.spawnAgent({ role: "REPAIR_WORKER", parent: owner, scope: "repair:" + task.category, model, free, capabilitiesRequested: ["read", "execute", "repair"] });
    if (!spawned.agent) return false;
    const repairAgent = spawned.agent;
    const created = this.createTask({
      title: `repair: ${task.title} (round ${round})`, description: `Fix the failing verification for task ${task.id}. Evidence: ${evidence.slice(0, 800)}${counterexample ? ` Counterexample: ${counterexample.slice(0, 400)}` : ""}`,
      category: task.category, difficulty: task.difficulty, kind: "repair", priority: task.priority + 5, verify: false,
      budget: { maxAgents: 1 },
    }, { parentTask: task, ownerAgent: repairAgent, assignedAgentId: repairAgent.id, kindOverride: "repair", metadata: { repairRound: round, originalTaskId: task.id, counterexample: counterexample ?? evidence } });
    if (!created.task) return false;
    task.metadata.repairRound = round;
    task.metadata.reverify = true;
    task.metadata.awaitingRepair = true;
    task.status = "waiting_children";
    this.repairsSpawned += 1;
    this.traceEvent("task_repair_spawned", { originalTask: task.id, repairTask: created.task.id, round, model: repairAgent.model }, repairAgent.id, created.task.id);
    this.bus.send({ from: owner.id, to: repairAgent.id, type: "REPAIR_REQUEST", taskId: created.task.id, rootTaskId: task.rootTaskId, payload: { originalTaskId: task.id, counterexample: counterexample ?? null, evidence } });
    return true;
  }

  private failTask(task: TaskNode, reason: string, agent?: AgentNode): void {
    task.status = "failed";
    task.failureReason = reason;
    task.finishedAt = this.clock();
    if (agent) { agent.tasksFailed += 1; const sp = agent.specialization[task.category] ?? { wins: 0, losses: 0 }; sp.losses += 1; agent.specialization[task.category] = sp; }
    this.bus.send({ from: agent?.id ?? task.ownerMasterId ?? this.rootAgentId, to: task.ownerMasterId ?? this.rootAgentId, type: "FAILURE_REPORT", taskId: task.id, rootTaskId: task.rootTaskId, payload: { reason, attempts: task.attempts } });
    this.traceEvent("task_failed", { reason, attempts: task.attempts }, agent?.id ?? null, task.id);
  }

  private completeTask(task: TaskNode, agent: AgentNode): void {
    task.status = "done";
    task.finishedAt = this.clock();
    agent.tasksCompleted += 1;
    const sp = agent.specialization[task.category] ?? { wins: 0, losses: 0 };
    sp.wins += 1; agent.specialization[task.category] = sp;
    this.bus.send({ from: agent.id, to: task.ownerMasterId ?? this.rootAgentId, type: "TASK_COMPLETE", taskId: task.id, rootTaskId: task.rootTaskId, payload: { summary: task.resultSummary ?? "", verified: task.verification.verified } });
    this.traceEvent("task_completed", { verified: task.verification.verified, artifacts: task.artifacts }, agent.id, task.id);
  }

  private handleEscalationRequests(task: TaskNode, agent: AgentNode, sinceSeq: number): boolean {
    const reqs = this.bus.all().filter((m) => m.seq > sinceSeq && m.type === "ESCALATION_REQUEST" && m.taskId === task.id && m.from === agent.id);
    if (!reqs.length) return false;
    const req = reqs[0];
    const paidModels = this.opts.model?.paidModels ?? [];
    const allowedByPolicy = this.cfg.policy.paidEscalationAllowed && agent.paidEscalationAllowed && agent.capabilities.includes("paid_escalate") && (this.cfg.repair?.allowPaidEscalation !== false);
    const paidLeft = agent.budget.maxPaidCalls === Infinity ? Infinity : Math.max(0, Math.min(agent.budget.maxPaidCalls - agent.usage.paidCalls, this.cfg.policy.maxPaidCallsPerRoot - this.usage.paidCalls));
    const costLeft = this.cfg.rootBudget.maxListCostUsd === Infinity ? Infinity : Math.max(0, this.cfg.rootBudget.maxListCostUsd - this.usage.listCostUsd);
    if (!allowedByPolicy || paidLeft <= 0 || paidModels.length === 0 || costLeft <= 0) {
      const reasons: string[] = [];
      if (!this.cfg.policy.paidEscalationAllowed) reasons.push("policy forbids paid escalation");
      if (!agent.paidEscalationAllowed || !agent.capabilities.includes("paid_escalate")) reasons.push("agent lacks paid_escalate capability (least privilege)");
      if (paidLeft <= 0) reasons.push("paid call budget exhausted");
      if (!paidModels.length) reasons.push("no authorized paid model configured");
      this.traceEvent("escalation_denied", { taskId: task.id, reason: reasons.join("; "), request: req.payload }, agent.id, task.id);
      if (!agent.paidEscalationAllowed || !agent.capabilities.includes("paid_escalate")) {
        this.securityViolations += 1;
        this.traceEvent("security_violation", { reason: "unauthorized paid escalation attempt", taskId: task.id, agent: agent.id }, agent.id, task.id);
      }
      this.bus.send({ from: task.ownerMasterId ?? this.rootAgentId, to: agent.id, type: "ANSWER", taskId: task.id, rootTaskId: task.rootTaskId, correlationId: req.correlationId, payload: { granted: false, reasons } });
      return false;
    }
    const model = String(req.payload.model ?? paidModels[0]);
    const reason = String(req.payload.reason ?? "escalation requested after free attempts");
    const paidAgentSpawn = this.spawnAgent({ role: "WORKER", parent: agent, scope: "paid-escalation:" + task.category, model, free: false, capabilitiesRequested: ["read", "execute"], budgetRequested: { maxPaidCalls: Math.min(1, paidLeft), maxAgents: 1 } });
    if (!paidAgentSpawn.agent) { this.traceEvent("escalation_denied", { taskId: task.id, reason: paidAgentSpawn.denied }, agent.id, task.id); return false; }
    const paidAgent = paidAgentSpawn.agent;
    agent.paidRationales.push({ at: this.clock(), taskId: task.id, reason, costUsd: 0 });
    this.usage.paidCalls += 0; // paid call recorded when the paid agent actually executes
    this.traceEvent("paid_call", { taskId: task.id, model, reason, requestedBy: agent.id, paidAgent: paidAgent.id }, paidAgent.id, task.id);
    const created = this.createTask({
      title: `paid escalation: ${task.title}`, description: `${task.description}\n\nEscalation reason: ${reason}\nFailing evidence: ${String(task.verification.evidence ?? req.payload.evidence ?? "").slice(0, 1200)}`,
      category: task.category, difficulty: task.difficulty, kind: task.kind, priority: task.priority + 10, verify: task.verification.required,
      budget: { maxAgents: 1, maxPaidCalls: Math.min(1, paidLeft), maxListCostUsd: Math.min(costLeft, agent.budget.maxListCostUsd === Infinity ? costLeft : agent.budget.maxListCostUsd) },
      model,
    }, { parentTask: task, ownerAgent: agent, assignedAgentId: paidAgent.id, metadata: { paidEscalation: true, paidModel: model, reason, sourceTask: task.id } });
    if (!created.task) { this.traceEvent("escalation_denied", { taskId: task.id, reason: created.denied }, agent.id, task.id); return false; }
    task.metadata.awaitingEscalation = created.task.id;
    task.status = "waiting_children";
    this.bus.send({ from: task.ownerMasterId ?? this.rootAgentId, to: agent.id, type: "ANSWER", taskId: task.id, rootTaskId: task.rootTaskId, correlationId: req.correlationId, payload: { granted: true, childTaskId: created.task.id, model } });
    return true;
  }

  private async processTask(task: TaskNode): Promise<void> {
    const agent = task.assignedAgentId ? this.agents.get(task.assignedAgentId) : undefined;
    if (!agent) { this.failTask(task, "no agent assigned or agent missing"); return; }
    if (task.status === "cancelled") return;
    task.status = "running";
    task.attempts += 1;
    if (!task.startedAt) task.startedAt = this.clock();
    task.finishedAt = undefined;
    agent.status = "running";
    this.tick();
    this.traceEvent("task_dispatched", { agent: agent.id, model: agent.model, attempt: task.attempts, reverify: !!task.metadata.reverify }, agent.id, task.id);

    // Re-verification after a repair/escalation child produced a new candidate artifact: do not call the solver again.
    if (task.metadata.reverify && task.artifacts.length > 0) {
      const latestHash = task.artifacts[task.artifacts.length - 1];
      const artifact = this.artifacts.get(latestHash) ?? null;
      const latestChild = task.childTaskIds.length ? this.tasks.get(task.childTaskIds[task.childTaskIds.length - 1]) : undefined;
      const repairSolver = latestChild?.assignedAgentId ? this.agents.get(latestChild.assignedAgentId) ?? agent : agent;
      // If the child artifact is unverified repair output, mark it verified when accepted; parent's verification uses it.
      const v = await this.verifyTask(task, repairSolver, artifact);
      task.verification.verified = v.verdict === "pass" && v.independent;
      this.traceEvent(v.verdict === "pass" ? "task_verified" : "task_verification_failed", { taskId: task.id, verdict: v.verdict, evidence: v.evidence, phase: "reverify" }, v.verifierId ?? null, task.id);
      if (v.verdict === "pass" && v.independent) {
        if (artifact) { artifact.verified = true; artifact.verificationVerdict = "pass"; }
        task.metadata.reverify = false; task.metadata.awaitingRepair = false;
        this.verificationsPassed += 1;
        this.completeTask(task, repairSolver);
        agent.status = "ready";
        return;
      }
      this.verificationsFailed += 1;
      task.metadata.reverify = false;
      task.metadata.awaitingRepair = false;
      const repaired = await this.spawnRepair(task, repairSolver, v.counterexample ?? reachCounterexample(v.evidence), v.evidence);
      if (!repaired) this.failTask(task, `verification failed after repairs: ${v.evidence}`, repairSolver);
      agent.status = "ready";
      return;
    }

    const sinceSeq = this.bus.all().length;
    let result: ExecutorResult;
    try {
      result = await this.executor.execute({ agent, task, swarm: this.makeView(task.rootTaskId) });
    } catch (err) {
      result = { outcome: "failure", failureReason: `executor error: ${String((err as any)?.message ?? err)}` };
    }
    this.account(agent, task, result.usage);
    this.tick();
    if ((task.status as TaskNode["status"]) === "cancelled") {
      // Cancellation propagation won while the executor was running: discard the late result.
      agent.status = "cancelled";
      this.traceEvent("task_progress", { action: "late_result_discarded_after_cancel", outcome: result.outcome }, agent.id, task.id);
      return;
    }
    this.traceEvent("task_progress", { outcome: result.outcome, attempts: task.attempts, summary: result.summary ?? "" }, agent.id, task.id);
    if (task.usage.paidCalls > 0 || (!agent.free && task.usage.tokens > 0)) {
      if (task.metadata.paidRecorded !== true) { task.metadata.paidRecorded = true; /* usage.paidCalls already counted once in account() */ }
    }

    // Escalation requests raised during execution are handled before normal outcome transitions.
    if (this.handleEscalationRequests(task, agent, sinceSeq)) { agent.status = "ready"; return; }

    if (result.outcome === "needs_subtasks" || (result.children && result.children.length)) {
      const childIdsBefore = task.childTaskIds.length;
      let deniedCount = 0;
      for (const childSpec of result.children ?? []) {
        // Semantic dedup BEFORE spawning a child agent so duplicates do not consume agent budget.
        if (this.cfg.policy.orgSemanticDedup) {
          const preScope = (childSpec as any).scope ?? task.title;
          const preSig = taskSignature({ title: childSpec.title, description: childSpec.description, category: childSpec.category ?? task.category, scope: preScope });
          const existing = Array.from(this.tasks.values()).find((t) => t.signature === preSig && t.status !== "cancelled" && t.id !== task.id);
          if (existing) {
            this.dedupedTasks += 1;
            this.traceEvent("task_deduped", { signature: preSig, existing: existing.id, requestedTitle: childSpec.title }, agent.id, task.id);
            if (!task.childTaskIds.includes(existing.id)) task.childTaskIds.push(existing.id);
            continue;
          }
          const ancestorTitles = task.lineage.map((id) => this.tasks.get(id)?.signature).filter(Boolean);
          if (ancestorTitles.includes(preSig)) {
            this.loopDetections += 1;
            this.traceEvent("loop_detected", { signature: preSig, title: childSpec.title, ancestor: task.id }, agent.id, task.id);
            deniedCount++;
            continue;
          }
        }
        const ownerForChild = agent;
        const spawnedChild = this.spawnChildAgent(ownerForChild, task, childSpec);
        if (!spawnedChild.agent) { deniedCount++; continue; }
        const childAgent = spawnedChild.agent;
        const res = this.createTask({ ...childSpec, scope: (childSpec as any).scope ?? childAgent.scope }, { parentTask: task, ownerAgent: agent, assignedAgentId: childAgent.id, kindOverride: childSpec.kind });
        if (res.task) continue;
        if (res.deduped && res.dedupedTo) {
          // Wait for the already-existing equivalent task instead of duplicating work.
          if (!task.childTaskIds.includes(res.dedupedTo.id)) task.childTaskIds.push(res.dedupedTo.id);
          // Remove the unused child agent to avoid counting agents without tasks.
          this.removeUnusedAgent(childAgent);
          continue;
        }
        deniedCount++;
        this.removeUnusedAgent(childAgent);
      }
      if (task.childTaskIds.length === childIdsBefore) {
        this.failTask(task, result.failureReason ?? `subtasks could not be created (denied/deduped/loop): ${deniedCount}`, agent);
        agent.status = "ready";
        return;
      }
      task.status = "waiting_children";
      this.bus.send({ from: agent.id, to: task.ownerMasterId ?? this.rootAgentId, type: "ANSWER", taskId: task.id, rootTaskId: task.rootTaskId, correlationId: null, payload: { status: "delegated", children: task.childTaskIds.slice(childIdsBefore) } });
      agent.status = "ready";
      return;
    }

    if (result.outcome === "blocked") {
      this.failTask(task, result.failureReason ?? "blocked", agent);
      agent.status = "ready";
      return;
    }

    if (result.outcome === "failure") {
      if (task.attempts < task.maxAttempts) {
        // Retry on an alternative free agent/model (no duplicate agent if spawn denied).
        const role: AgentRole = "WORKER";
        const alt = this.spawnChildAgent(agent, task, { title: task.title, description: task.description, model: this.freeModel(this.opts, agent.model), role });
        if (alt.agent) {
          task.assignedAgentId = alt.agent.id;
          alt.agent.tasksAssigned.push(task.id);
          task.status = "pending";
          this.bus.send({ from: agent.id, to: alt.agent.id, type: "REPAIR_REQUEST", taskId: task.id, rootTaskId: task.rootTaskId, payload: { reason: result.failureReason ?? "retry after failure", attempt: task.attempts + 1 } });
          this.traceEvent("task_progress", { action: "retry_alternate_agent", nextAgent: alt.agent.id, model: alt.agent.model }, alt.agent.id, task.id);
        } else this.failTask(task, result.failureReason ?? "failure and retry agent denied by resource/security limits", agent);
      } else {
        this.failTask(task, result.failureReason ?? "failure after retries", agent);
      }
      agent.status = "ready";
      return;
    }

    // outcome === success
    let primaryArtifact: Artifact | null = null;
    if (result.artifact) primaryArtifact = this.addArtifact({ kind: result.artifact.kind, content: result.artifact.content, task, agent, path: result.artifact.path, verified: result.artifact.verified, metadata: result.artifact.metadata });
    for (const extra of result.artifacts ?? []) { const a = this.addArtifact({ kind: extra.kind, content: extra.content, task, agent, path: extra.path }); if (!primaryArtifact) primaryArtifact = a; }
    if (!primaryArtifact) primaryArtifact = this.addArtifact({ kind: "report", content: result.summary ?? `task ${task.id} completed`, task, agent });
    task.resultSummary = result.summary ?? "";
    const needVerify = (result.verify ?? task.verification.required) && task.kind !== "verification";
    if (!needVerify) {
      primaryArtifact.verified = true;
      task.verification.verified = false; // not independently verified, but verification not required
      this.completeTask(task, agent);
      agent.status = "ready";
      return;
    }
    const v = await this.verifyTask(task, agent, primaryArtifact);
    this.traceEvent(v.verdict === "pass" ? "task_verified" : "task_verification_failed", { taskId: task.id, verdict: v.verdict, evidence: v.evidence, independent: v.independent }, v.verifierId ?? null, task.id);
    if (v.verdict === "pass" && v.independent) {
      task.verification.verified = true;
      primaryArtifact.verified = true; primaryArtifact.verificationVerdict = "pass";
      this.verificationsPassed += 1;
      this.completeTask(task, agent);
      agent.status = "ready";
      return;
    }
    this.verificationsFailed += 1;
    task.verification.verified = false;
    primaryArtifact.verificationVerdict = v.verdict;
    this.traceEvent("task_progress", { action: "spawn_repair", verdict: v.verdict, evidence: v.evidence }, agent.id, task.id);
    const repaired = await this.spawnRepair(task, agent, v.counterexample ?? reachCounterexample(v.evidence), v.evidence);
    if (!repaired) this.failTask(task, `verification failed: ${v.evidence}`, agent);
    agent.status = "ready";
  }

  private removeUnusedAgent(agent: AgentNode): void {
    if (agent.tasksAssigned.length > 0 || agent.children.length > 0 || agent.verificationsPassed + agent.verificationsFailed > 0) return;
    if (agent.id === this.rootAgentId) return;
    const parent = agent.parentAgentId ? this.agents.get(agent.parentAgentId) : undefined;
    if (parent) parent.children = parent.children.filter((c) => c !== agent.id);
    this.agents.delete(agent.id);
    this.usage.agentsSpawned = Math.max(0, this.usage.agentsSpawned - 1);
  }

  private maybeRequeueParents(): void {
    for (const task of this.tasks.values()) {
      if (task.status !== "waiting_children") continue;
      if (task.childTaskIds.length === 0) { task.status = "pending"; continue; }
      const children = task.childTaskIds.map((id) => this.tasks.get(id)).filter(Boolean) as TaskNode[];
      if (children.length !== task.childTaskIds.length) continue;
      if (!children.every((c) => TERMINAL.includes(c.status))) continue;
      const childResults = children.map((c) => ({ id: c.id, status: c.status, summary: c.resultSummary ?? "", artifacts: c.artifacts, failure: c.failureReason ?? null, kind: c.kind }));
      task.metadata.childResults = childResults;
      const didRepairOrEscalation = children.some((c) => c.kind === "repair") || !!task.metadata.awaitingEscalation;
      if (task.metadata.awaitingEscalation) {
        const esc = this.tasks.get(String(task.metadata.awaitingEscalation));
        if (esc && esc.status === "done") {
          // Escalated paid child succeeded: use its artifact and verification state on the parent.
          for (const h of esc.artifacts) { if (!task.artifacts.includes(h)) task.artifacts.push(h); }
          if (esc.resultSummary) task.resultSummary = esc.resultSummary;
          if (esc.verification.verified) {
            task.status = "done"; task.finishedAt = this.clock(); task.verification.verified = true; task.verification.verdict = "pass"; task.verification.evidence = esc.verification.evidence;
            this.traceEvent("task_completed", { viaPaidEscalation: esc.id }, task.assignedAgentId, task.id);
            continue;
          }
          task.metadata.reverify = esc.artifacts.length > 0 && !esc.verification.verified;
          if (!task.metadata.reverify) { task.metadata.reverify = true; }
          task.metadata.awaitingEscalation = undefined;
          task.status = "pending";
          continue;
        }
        if (esc && esc.status === "failed") { task.metadata.awaitingEscalation = undefined; task.metadata.reverify = false; task.status = "pending"; continue; }
        continue;
      }
      if (didRepairOrEscalation && children.some((c) => c.kind === "repair" && c.artifacts.length > 0 && !task.artifacts.includes(c.artifacts[c.artifacts.length - 1]))) {
        const child = children.find((c) => c.kind === "repair" && c.artifacts.length > 0);
        if (child) {
          for (const h of child.artifacts) if (!task.artifacts.includes(h)) task.artifacts.push(h);
          task.metadata.reverify = true;
        }
      } else {
        task.metadata.reverify = false;
      }
      task.metadata.awaitingRepair = false;
      task.status = "pending";
      this.traceEvent("task_progress", { action: "parent_requeued", children: childResults.length, reverify: !!task.metadata.reverify }, task.assignedAgentId, task.id);
    }
  }

  private cancelTaskTree(task: TaskNode, reason: string): void {
    if (TERMINAL.includes(task.status)) return;
    task.status = "cancelled";
    task.failureReason = reason;
    task.finishedAt = this.clock();
    const agent = task.assignedAgentId ? this.agents.get(task.assignedAgentId) : undefined;
    if (agent) { agent.status = "cancelled"; this.bus.send({ from: task.ownerMasterId ?? this.rootAgentId, to: agent.id, type: "CANCEL", taskId: task.id, rootTaskId: task.rootTaskId, payload: { reason } }); }
    this.traceEvent("task_cancelled", { reason }, agent?.id ?? null, task.id);
    for (const cid of task.childTaskIds) { const c = this.tasks.get(cid); if (c) this.cancelTaskTree(c, reason); }
  }

  private cancelAllPending(reason: string): void {
    for (const t of this.tasks.values()) if (!TERMINAL.includes(t.status) && t.id !== this.rootTaskId) this.cancelTaskTree(t, reason);
  }

  /** Public recursive cancellation: cancels a task, all its descendants, sends CANCEL messages and aborts their agents. */
  cancelTaskSubtree(taskId: string, reason = "cancelled by operator"): boolean {
    const t = this.tasks.get(taskId);
    if (!t) return false;
    this.cancelTaskTree(t, reason);
    return true;
  }

  async run(objective: ObjectiveSpec, executor: SwarmExecutor, opts: SwarmRunOptions = {}): Promise<SwarmRunResult> {
    this.executor = executor; this.opts = opts;
    this.runStartedWall = Date.now();
    // Root master agent with sanitized capabilities.
    const role: AgentRole = objective.role ?? "ROOT_MASTER";
    const rootCaps = this.sanitizeRootCapabilities(this.cfg.rootCapabilities);
    const rootSpawn = this.spawnAgent({
      role, parent: null, scope: objective.category ?? "root", model: objective.model ?? opts.model?.rootModel ?? this.freeModel(opts), free: this.isFreeModelOf(objective.model ?? opts.model?.rootModel ?? this.freeModel(opts), opts),
      capabilitiesRequested: rootCaps, budgetRequested: this.cfg.rootBudget,
    });
    if (!rootSpawn.agent) throw new Error(`failed to spawn root agent: ${rootSpawn.denied}`);
    this.rootAgentId = rootSpawn.agent.id;
    const rootCreated = this.createTask({ ...objective, scope: objective.category ?? "root" }, { parentTask: null, ownerAgent: rootSpawn.agent, assignedAgentId: rootSpawn.agent.id });
    if (!rootCreated.task) throw new Error(`failed to create root task: ${rootCreated.denied}`);
    this.rootTaskId = rootCreated.task.id;
    const rootTask = rootCreated.task;
    rootTask.rootTaskId = rootTask.id;
    const byId = (a: TaskNode, b: TaskNode) => (b.priority + b.criticalPathWeight * 0.01) - (a.priority + a.criticalPathWeight * 0.01) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

    while (true) {
      this.maybeRequeueParents();
      const rootNow = this.tasks.get(this.rootTaskId)!;
      if (this.cfg.policy.earlyTermination && TERMINAL.includes(rootNow.status) && !this.earlyTerminated) {
        this.earlyTerminated = true;
        this.traceEvent("early_termination", { rootStatus: rootNow.status, rootTaskId: rootNow.id }, this.rootAgentId, rootNow.id);
        this.cancelAllPending(`early termination: root task ${rootNow.status}`);
      }
      const ready = Array.from(this.tasks.values()).filter((t) => t.status === "pending" && !this.inFlight.has(t.id) && !!t.assignedAgentId).sort(byId);
      let capacity = this.cfg.maxConcurrency - this.inFlight.size;
      while (capacity > 0 && ready.length > 0) {
        const task = ready.shift()!;
        if (this.inFlight.has(task.id)) continue;
        this.inFlight.add(task.id);
        capacity--;
        const p = this.processTask(task).catch((err) => {
          // Defensive: an internal error should not hang the swarm.
          const t = this.tasks.get(task.id);
          if (t && !TERMINAL.includes(t.status)) this.failTask(t, `internal error: ${String((err as any)?.message ?? err)}`);
        }).finally(() => { this.inFlight.delete(task.id); this.runningPromises.delete(task.id); });
        // Track promises for awaiting; entries are removed in finally before p resolves.
        this.runningPromises.set(task.id, p);
      }
      this.peakConcurrency = Math.max(this.peakConcurrency, this.inFlight.size);
      if (this.inFlight.size === 0 && ready.length === 0) {
        // Check whether waiting parents can progress; if no progress possible, break.
        this.maybeRequeueParents();
        const stillPending = Array.from(this.tasks.values()).some((t) => t.status === "pending" || t.status === "running" || t.status === "waiting_children");
        if (!stillPending) break;
        const pendingNow = Array.from(this.tasks.values()).some((t) => t.status === "pending");
        if (pendingNow) continue;
        // Waiting_children whose children are all terminal would have been requeued; otherwise stuck -> fail stuck nodes.
        const stuck = Array.from(this.tasks.values()).filter((t) => t.status === "waiting_children");
        if (stuck.length === 0) break;
        let anyTerminalized = false;
        for (const t of stuck) {
          const kids = t.childTaskIds.map((id) => this.tasks.get(id)).filter(Boolean) as TaskNode[];
          if (!kids.length) { t.status = "pending"; anyTerminalized = true; continue; }
          if (kids.every((k) => TERMINAL.includes(k.status))) continue; // should be requeued
          // cycle in waiting graph: mark cancelled/failed
          this.failTask(t, "stuck waiting on non-terminal children (dependency cycle)", undefined);
          anyTerminalized = true;
        }
        if (!anyTerminalized) break;
        continue;
      }
      if (this.runningPromises.size === 0) break;
      await Promise.race(Array.from(this.runningPromises.values()));
    }
    // After loop, mark leftover non-terminal (except already cancelled) appropriately.
    for (const t of this.tasks.values()) {
      if (!TERMINAL.includes(t.status)) {
        if (t.status === "waiting_children") { const kids = t.childTaskIds.map((id) => this.tasks.get(id)).filter(Boolean) as TaskNode[]; if (kids.some((k) => k.status === "failed")) this.failTask(t, "child failed and parent did not recover"); else this.failTask(t, "unfinished at swarm termination"); }
        else this.failTask(t, "unfinished at swarm termination");
      }
    }
    const rootFinal = this.tasks.get(this.rootTaskId)!;
    const allTasks = Array.from(this.tasks.values());
    const allAgents = Array.from(this.agents.values());
    const completed = allTasks.filter((t) => t.status === "done").length;
    const failedTasks = allTasks.filter((t) => t.status === "failed").length;
    const cancelledTasks = allTasks.filter((t) => t.status === "cancelled").length;
    const masters = allAgents.filter((a) => isMasterRole(a.role)).length;
    const workers = allAgents.length - masters;
    this.usage.wallMs = this.usage.wallMs || (Date.now() - this.runStartedWall);
    void role;
    const result: SwarmRunResult = {
      rootTaskId: this.rootTaskId, success: rootFinal.status === "done" && (rootFinal.verification.required ? rootFinal.verification.verified === true : true), status: rootFinal.status,
      agents: allAgents, tasks: allTasks, artifacts: Array.from(this.artifacts.values()), messages: this.bus.all(), trace: this.trace,
      usage: { ...this.usage },
      metrics: {
        totalTasks: allTasks.length, completedTasks: completed, failedTasks, cancelledTasks, dedupedTasks: this.dedupedTasks,
        totalAgents: allAgents.length, masters, workers, maxDepthAchieved: Math.max(0, ...allAgents.map((a) => a.depth)), maxConcurrencyObserved: this.peakConcurrency,
        verificationsRun: this.verificationsRun, verificationsPassed: this.verificationsPassed, verificationsFailed: this.verificationsFailed,
        repairsSpawned: this.repairsSpawned, paidCalls: this.usage.paidCalls, listCostUsd: Number(this.usage.listCostUsd.toFixed(6)), wallMs: this.usage.wallMs,
        securityViolations: this.securityViolations, loopDetections: this.loopDetections, explosionDetections: this.explosionDetections, mergeConflicts: this.mergeConflicts, earlyTerminated: this.earlyTerminated,
      },
      notes: [
        "Swarm accounting covers executor-reported tokens/list-price cost only; local deterministic operations are $0.",
        "Paid escalation is denied by default and requires inherited paid_escalate capability plus explicit policy and budget.",
        this.dedupedTasks ? `${this.dedupedTasks} duplicate task(s) deduplicated semantically.` : "No semantic task duplicates were found.",
        ...this.notes,
      ],
    };
    return result;
  }

  private runningPromises = new Map<string, Promise<void>>();
}

function taskKindRepair(kind: unknown): boolean { return kind === "repair"; }
function reachCounterexample(evidence: string): string { return evidence.slice(0, 300); }
