/**
 * V9 WP40-WP71: hierarchical recursive multi-master organizations.
 * Every authorized free agent can become a master for its scope and recursively create sub-masters.
 * Implements dynamic promotion/demotion, federated policy, distributed planning, span-of-control
 * optimization, verification/security/repair/integration master swarms, adversarial master review,
 * distributed recovery/succession, budget inheritance, org-wide semantic dedup, hierarchical
 * context minimization, recursive cancellation, capability least privilege, org learning,
 * master cost optimization and autonomous restructuring.
 */
import { createHash } from "node:crypto";
import { analyzeDag, type SchedulerTask } from "./scheduler.ts";
import { MessageBus } from "./messaging.ts";
import type {
  AgentRole, Capability, MasterRole, MessageType, ResourceBudget, ResourceUsage, SwarmMessage, TraceEvent, WorkerRole,
} from "./types.ts";
import { ALL_CAPABILITIES, PRIVILEGED_CAPABILITIES, defaultBudget, isMasterRole, zeroUsage } from "./types.ts";

export interface OrgPolicy {
  paidEscalationAllowed: boolean;
  allowSecrets: boolean;
  maxPaidCallsPerRoot: number;
  maxConcurrentAgents: number;
  defaultVerification: boolean;
  earlyTermination: boolean;
  semanticDedup: boolean;
  maxListCostUsdPerRoot: number;
  minVerificationQuorum: number;
}

export const DEFAULT_ORG_POLICY: OrgPolicy = {
  paidEscalationAllowed: false, allowSecrets: false, maxPaidCallsPerRoot: 0, maxConcurrentAgents: 64,
  defaultVerification: true, earlyTermination: true, semanticDedup: true, maxListCostUsdPerRoot: Infinity, minVerificationQuorum: 1,
};

export interface OrgNode {
  id: string;
  role: AgentRole;
  parentId: string | null;
  scope: string;
  domain: string;
  model: string;
  free: boolean;
  capabilities: Capability[];
  paidEscalationAllowed: boolean;
  budget: ResourceBudget;
  usage: ResourceUsage;
  status: "ready" | "running" | "blocked" | "failed" | "cancelled" | "demoted" | "done";
  children: string[];
  successorId: string | null;
  tasks: string[];
  depth: number;
  localPolicy: Partial<OrgPolicy>;
  specialization: Record<string, { wins: number; losses: number }>;
  promotedFrom: AgentRole | null;
  demotions: number;
  createdAt: number;
  metrics: { plannedTasks: number; completed: number; failed: number; verifications: number; paidCalls: number; listCostUsd: number; latencyTicks: number };
}

export interface OrgTask {
  id: string;
  parentTaskId: string | null;
  rootTaskId: string;
  title: string;
  description: string;
  category: string;
  difficulty: number;
  scope: string;
  ownerMasterId: string;
  dependencies: string[];
  status: "pending" | "in_progress" | "verified" | "failed" | "cancelled" | "deduped";
  signature: string;
  criticalPathWeight: number;
  priority: number;
  verified: boolean;
  dedupedTo?: string;
  createdAt: number;
  finishedAt?: number;
  artifacts?: string[];
}

export interface OrgTraceEvent { seq: number; at: number; type: string; nodeId?: string | null; taskId?: string | null; detail: Record<string, unknown> }

export interface OrgState {
  id: string;
  rootId: string;
  policy: OrgPolicy;
  nodes: Record<string, OrgNode>;
  tasks: Record<string, OrgTask>;
  messages: SwarmMessage[];
  dedupSignatures: Record<string, string>;
  trace: OrgTraceEvent[];
  securityViolations: number;
  createdAt: number;
  version: number;
}

export interface WorkItem { id: string; title: string; description?: string; category?: string; difficulty?: number; scope?: string; dependencies?: string[]; priority?: number; verify?: boolean }

export interface LocalTaskGraph { masterId: string; taskIds: string[]; internalDependencies: Record<string, string[]>; incomingDependencies: Record<string, string[]>; outgoingDependencies: Record<string, string[]> }

export interface DistributedPlan {
  planId: string;
  globalTasks: OrgTask[];
  localGraphs: Record<string, LocalTaskGraph>;
  assignments: Record<string, string>;
  deduped: Array<{ taskId: string; duplicateOf: string }>;
  criticalPathIds: string[];
  criticalPathLength: number;
  crossMasterEdges: Array<{ fromTask: string; toTask: string; fromMaster: string; toMaster: string }>;
}

export interface TopologyMetrics {
  nodes: number; masters: number; workers: number; rootId: string; maxDepth: number; maxSpan: number; avgSpan: number; leaves: number; balanceStdDev: number;
  spanByMaster: Record<string, number>; avgDepthOfLeaves: number; paidMasters: number; freeMasters: number; singlePointsOfFailure: string[];
}

export interface RestructureAction { type: "create_sub_master" | "reparent_children" | "promote" | "demote" | "reassign_tasks"; parentId?: string; nodeId?: string; scope?: string; childIds?: string[]; reason: string }
export interface RestructureProposal { before: TopologyMetrics; afterProjected: TopologyMetrics; actions: RestructureAction[]; applied: boolean; createdIds: string[]; notes: string[] }

export interface SecurityAudit { ok: boolean; violations: Array<{ nodeId: string; rule: string; detail: string }>; checkedNodes: number; paidEscalationNodes: string[]; secretNodes: string[] }

function hash(s: string): string { return createHash("sha256").update(s).digest("hex"); }
function taskSig(title: string, description: string, category: string): string { return hash(`${title.trim().toLowerCase()}|${description.trim().toLowerCase()}|${category.toLowerCase()}`); }
function familyOf(model: string): string { return model.replace(/#.*$/, "").split("/").pop()?.split(/[-_]/)[0]?.toLowerCase() ?? model; }

export class MultiMasterOrganization {
  state: OrgState;
  private bus: MessageBus;
  private seq = 0;
  private taskSeq = 0;
  private clockFn?: () => number;
  private logical = 0;

  constructor(policy: Partial<OrgPolicy> = {}, opts: { id?: string; clock?: () => number } = {}) {
    this.clockFn = opts.clock;
    const p: OrgPolicy = { ...DEFAULT_ORG_POLICY, ...policy };
    // Global policy is authoritative: secrets/paid can only be enabled if explicitly requested in policy.
    if (!p.paidEscalationAllowed) p.maxPaidCallsPerRoot = 0;
    if (!p.allowSecrets) p.allowSecrets = false;
    this.state = { id: opts.id ?? `org-${Date.now().toString(36)}`, rootId: "", policy: p, nodes: {}, tasks: {}, messages: [], dedupSignatures: {}, trace: [], securityViolations: 0, createdAt: this.clock(), version: 0 };
    this.bus = new MessageBus({ clock: () => this.clock() });
  }

  clock(): number { return this.clockFn ? this.clockFn() : this.logical; }
  private tick(): number { this.logical += 1; if (!this.clockFn) return this.logical; return this.clockFn(); }
  private trace(type: string, detail: Record<string, unknown>, nodeId?: string | null, taskId?: string | null): void {
    this.state.trace.push({ seq: this.state.trace.length + 1, at: this.clock(), type, nodeId: nodeId ?? null, taskId: taskId ?? null, detail });
    if (this.state.trace.length > 5000) this.state.trace.splice(0, this.state.trace.length - 5000);
  }
  private syncMessages(): void { this.state.messages = this.bus.all(); }
  private violation(nodeId: string, detail: string): void {
    this.state.securityViolations += 1;
    this.trace("security_violation", { detail }, nodeId, null);
  }

  private subtree(nodeId: string): OrgNode[] {
    const out: OrgNode[] = [];
    const walk = (id: string) => { const n = this.state.nodes[id]; if (!n) return; out.push(n); for (const c of n.children) walk(c); };
    walk(nodeId);
    return out;
  }
  private subtreeUsage(nodeId: string): ResourceUsage {
    const u = zeroUsage();
    for (const n of this.subtree(nodeId)) { u.tokens += n.usage.tokens; u.listCostUsd += n.usage.listCostUsd; u.wallMs += n.usage.wallMs; u.paidCalls += n.usage.paidCalls; u.toolCalls += n.usage.toolCalls; u.agentsSpawned += 1; }
    return u;
  }
  private ancestors(nodeId: string): OrgNode[] {
    const out: OrgNode[] = [];
    let cur = this.state.nodes[nodeId];
    while (cur?.parentId) { const p = this.state.nodes[cur.parentId]; if (!p) break; out.push(p); cur = p; }
    return out;
  }
  isDescendant(nodeId: string, ancestorId: string): boolean {
    if (nodeId === ancestorId) return true;
    let cur = this.state.nodes[nodeId];
    while (cur?.parentId) { if (cur.parentId === ancestorId) return true; cur = this.state.nodes[cur.parentId]; }
    return false;
  }

  effectivePolicy(nodeId: string): OrgPolicy {
    const g = this.state.policy;
    const chain: OrgNode[] = [];
    let cur = this.state.nodes[nodeId];
    while (cur) { chain.unshift(cur); cur = cur.parentId ? this.state.nodes[cur.parentId] : undefined as any; }
    const eff: OrgPolicy = { ...g };
    for (const n of chain) {
      const lp = n.localPolicy;
      if (lp.paidEscalationAllowed !== undefined) eff.paidEscalationAllowed = eff.paidEscalationAllowed && lp.paidEscalationAllowed;
      if (lp.allowSecrets !== undefined) eff.allowSecrets = eff.allowSecrets && lp.allowSecrets;
      if (lp.defaultVerification !== undefined) eff.defaultVerification = eff.defaultVerification || lp.defaultVerification;
      if (lp.earlyTermination !== undefined) eff.earlyTermination = eff.earlyTermination || lp.earlyTermination;
      if (lp.semanticDedup !== undefined) eff.semanticDedup = eff.semanticDedup || lp.semanticDedup;
      if (lp.maxPaidCallsPerRoot !== undefined) eff.maxPaidCallsPerRoot = Math.min(eff.maxPaidCallsPerRoot, lp.maxPaidCallsPerRoot);
      if (lp.maxConcurrentAgents !== undefined) eff.maxConcurrentAgents = Math.min(eff.maxConcurrentAgents, lp.maxConcurrentAgents);
      if (lp.maxListCostUsdPerRoot !== undefined) eff.maxListCostUsdPerRoot = Math.min(eff.maxListCostUsdPerRoot, lp.maxListCostUsdPerRoot);
      if (lp.minVerificationQuorum !== undefined) eff.minVerificationQuorum = Math.max(eff.minVerificationQuorum, lp.minVerificationQuorum);
    }
    if (!eff.paidEscalationAllowed) eff.maxPaidCallsPerRoot = 0;
    eff.maxConcurrentAgents = Math.min(eff.maxConcurrentAgents, g.maxConcurrentAgents);
    return eff;
  }

  /** Federated policy: local masters may only tighten the global policy, never loosen it. */
  setLocalPolicy(nodeId: string, patch: Partial<OrgPolicy>): { applied: Partial<OrgPolicy>; rejected: string[]; effective: OrgPolicy } {
    const node = this.state.nodes[nodeId]; if (!node) throw new Error("unknown node " + nodeId);
    const parentEff = node.parentId ? this.effectivePolicy(node.parentId) : this.state.policy;
    const applied: Partial<OrgPolicy> = {}; const rejected: string[] = [];
    if (patch.paidEscalationAllowed !== undefined) {
      if (patch.paidEscalationAllowed && !parentEff.paidEscalationAllowed) rejected.push("paidEscalationAllowed cannot be loosened by local policy");
      else applied.paidEscalationAllowed = parentEff.paidEscalationAllowed && patch.paidEscalationAllowed;
    }
    if (patch.allowSecrets !== undefined) {
      if (patch.allowSecrets && !parentEff.allowSecrets) rejected.push("allowSecrets cannot be loosened by local policy");
      else applied.allowSecrets = parentEff.allowSecrets && patch.allowSecrets;
    }
    if (patch.maxPaidCallsPerRoot !== undefined) {
      if (patch.maxPaidCallsPerRoot > parentEff.maxPaidCallsPerRoot) rejected.push("maxPaidCallsPerRoot cannot exceed parent policy");
      else applied.maxPaidCallsPerRoot = patch.maxPaidCallsPerRoot;
    }
    if (patch.maxConcurrentAgents !== undefined) {
      if (patch.maxConcurrentAgents > parentEff.maxConcurrentAgents) rejected.push("maxConcurrentAgents cannot exceed parent policy");
      else applied.maxConcurrentAgents = Math.max(1, patch.maxConcurrentAgents);
    }
    if (patch.maxListCostUsdPerRoot !== undefined) {
      if (patch.maxListCostUsdPerRoot > parentEff.maxListCostUsdPerRoot) rejected.push("maxListCostUsdPerRoot cannot exceed parent policy");
      else applied.maxListCostUsdPerRoot = patch.maxListCostUsdPerRoot;
    }
    if (patch.minVerificationQuorum !== undefined) {
      if (patch.minVerificationQuorum < parentEff.minVerificationQuorum) rejected.push("minVerificationQuorum cannot be lowered locally");
      else applied.minVerificationQuorum = patch.minVerificationQuorum;
    }
    for (const k of ["defaultVerification", "earlyTermination", "semanticDedup"] as const) {
      if (patch[k] !== undefined) {
        if (patch[k] === true && parentEff[k] === false) rejected.push(`${k} cannot be loosened locally`);
        else applied[k] = parentEff[k] || (patch[k] as boolean);
      }
    }
    node.localPolicy = { ...node.localPolicy, ...applied };
    if (rejected.length) this.trace("policy_rejected", { rejected, patch }, nodeId, null);
    this.trace("policy_applied", { applied, rejected }, nodeId, null);
    return { applied, rejected, effective: this.effectivePolicy(nodeId) };
  }

  private nextNodeId(prefix: "master" | "worker"): string {
    let id: string;
    do { id = `${prefix}-${++this.seq}`; } while (this.state.nodes[id]);
    return id;
  }

  private grantCapabilities(parent: OrgNode | null, requested: Capability[]): { granted: Capability[]; denied: Capability[] } {
    const ceiling = parent ? new Set(parent.capabilities) : new Set<Capability>();
    const granted: Capability[] = []; const denied: Capability[] = [];
    for (const c of requested) {
      if (!ALL_CAPABILITIES.includes(c)) { denied.push(c); continue; }
      if (c === "paid_escalate" && (!this.state.policy.paidEscalationAllowed || !this.state.policy.paidEscalationAllowed)) { denied.push(c); continue; }
      if (c === "secrets:read" && !this.state.policy.allowSecrets) { denied.push(c); continue; }
      if (!parent) { granted.push(c); continue; }
      if (ceiling.has(c)) granted.push(c); else denied.push(c);
    }
    // At most one paid gate: effective policy may still forbid paid.
    if (!this.state.policy.paidEscalationAllowed) { const i = granted.indexOf("paid_escalate"); if (i >= 0) { granted.splice(i, 1); denied.push("paid_escalate"); } }
    if (!this.state.policy.allowSecrets) { const i = granted.indexOf("secrets:read"); if (i >= 0) { granted.splice(i, 1); denied.push("secrets:read"); } }
    return { granted: Array.from(new Set(granted)), denied };
  }

  createRoot(scope: string, opts: { model?: string; capabilities?: Capability[]; budget?: Partial<ResourceBudget>; domain?: string } = {}): OrgNode {
    if (this.state.rootId) throw new Error("organization already has a root");
    const requested: Capability[] = opts.capabilities ?? ["plan", "delegate", "spawn_submaster", "spawn_worker", "read", "execute", "write_workspace", "edit", "verify", "repair", "integrate", "security_review"];
    const { granted, denied } = this.grantCapabilities(null, requested);
    if (denied.some((c) => PRIVILEGED_CAPABILITIES.includes(c as Capability))) this.violation("root", `root requested disallowed capabilities: ${denied.join(",")}`);
    const id = "root";
    const budget = defaultBudget({ maxAgents: 128, maxDepth: 8, ...(opts.budget ?? {}) });
    const node: OrgNode = {
      id, role: "ROOT_MASTER", parentId: null, scope, domain: opts.domain ?? scope, model: opts.model ?? "free-primary", free: true, capabilities: granted,
      paidEscalationAllowed: granted.includes("paid_escalate") && this.state.policy.paidEscalationAllowed, budget, usage: zeroUsage(), status: "ready",
      children: [], successorId: null, tasks: [], depth: 0, localPolicy: {}, specialization: {}, promotedFrom: null, demotions: 0, createdAt: this.clock(),
      metrics: { plannedTasks: 0, completed: 0, failed: 0, verifications: 0, paidCalls: 0, listCostUsd: 0, latencyTicks: 0 },
    };
    this.state.nodes[id] = node; this.state.rootId = id;
    this.trace("master_created", { role: "ROOT_MASTER", scope, model: node.model, budget: node.budget, capabilities: granted, denied }, id, null);
    return node;
  }

  private allocateChildBudget(parent: OrgNode, requested?: Partial<ResourceBudget>): { budget?: ResourceBudget; denied?: string } {
    const used = this.subtreeUsage(parent.id);
    const fin = (v: number) => Number.isFinite(v) ? v : 0;
    const childrenAllocated = parent.children.reduce((acc, cid) => {
      const c = this.state.nodes[cid];
      if (!c) return acc;
      return {
        agents: acc.agents + fin(c.budget.maxAgents), tokens: acc.tokens + fin(c.budget.maxTokens), cost: acc.cost + fin(c.budget.maxListCostUsd),
        toolCalls: acc.toolCalls + fin(c.budget.maxToolCalls), wallMs: acc.wallMs + fin(c.budget.maxWallMs), paid: acc.paid + fin(c.budget.maxPaidCalls),
      };
    }, { agents: 0, tokens: 0, cost: 0, toolCalls: 0, wallMs: 0, paid: 0 });
    const rem = (limit: number, usedAmt: number) => limit === Infinity ? Infinity : Math.max(0, limit - usedAmt);
    const remaining: ResourceBudget = {
      maxAgents: rem(parent.budget.maxAgents, used.agentsSpawned + childrenAllocated.agents),
      maxDepth: Math.max(0, parent.budget.maxDepth - 1),
      maxTokens: rem(parent.budget.maxTokens, used.tokens + childrenAllocated.tokens),
      maxListCostUsd: rem(parent.budget.maxListCostUsd, used.listCostUsd + childrenAllocated.cost),
      maxWallMs: rem(parent.budget.maxWallMs, used.wallMs + childrenAllocated.wallMs),
      maxToolCalls: rem(parent.budget.maxToolCalls, used.toolCalls + childrenAllocated.toolCalls),
      maxPaidCalls: rem(parent.budget.maxPaidCalls, used.paidCalls + childrenAllocated.paid),
    };
    if (remaining.maxAgents < 1 || remaining.maxTokens <= 0 || remaining.maxWallMs <= 0 || remaining.maxToolCalls <= 0) return { denied: "parent resource budget exhausted" };
    const req = requested ?? {};
    // Default allocation splits finite remaining allowances in half so siblings can still be spawned; explicit requests are clamped to remaining.
    const half = (v: number) => v === Infinity ? Infinity : Math.max(0, Math.floor(v / 2));
    const pick = (r: number | undefined, avail: number, defaultVal: number) => r === undefined ? Math.min(defaultVal, avail) : Math.min(r, avail);
    return {
      budget: {
        maxAgents: Math.max(1, pick(req.maxAgents, remaining.maxAgents, half(remaining.maxAgents) || 1)),
        maxDepth: Math.min(req.maxDepth ?? remaining.maxDepth, remaining.maxDepth),
        maxTokens: pick(req.maxTokens, remaining.maxTokens, half(remaining.maxTokens)),
        maxListCostUsd: pick(req.maxListCostUsd, remaining.maxListCostUsd, half(remaining.maxListCostUsd)),
        maxWallMs: pick(req.maxWallMs, remaining.maxWallMs, half(remaining.maxWallMs)),
        maxToolCalls: pick(req.maxToolCalls, remaining.maxToolCalls, half(remaining.maxToolCalls)),
        maxPaidCalls: Math.min(req.maxPaidCalls ?? 0, remaining.maxPaidCalls),
      },
      denied: undefined,
    };
  }

  spawnSubMaster(parentId: string, spec: { role?: MasterRole; scope: string; domain?: string; model?: string; capabilities?: Capability[]; budget?: Partial<ResourceBudget>; id?: string }): { node?: OrgNode; denied?: string } {
    const parent = this.state.nodes[parentId];
    if (!parent) return { denied: "unknown parent master" };
    if (parent.status === "cancelled" || parent.status === "failed") return { denied: "parent master is not active" };
    if (!parent.capabilities.includes("spawn_submaster") || !parent.capabilities.includes("delegate")) {
      this.violation(parentId, "spawn_submaster requires delegate + spawn_submaster capabilities on parent");
      return { denied: "parent lacks delegate/spawn_submaster capability" };
    }
    if (!parent.free) { this.violation(parentId, "only authorized free agents can become masters"); return { denied: "masters must be authorized free agents" }; }
    const role: MasterRole = spec.role ?? "SUB_MASTER";
    if (!isMasterRole(role)) return { denied: "role must be a master role" };
    const depth = parent.depth + 1;
    const eff = this.effectivePolicy(parentId);
    if (depth > Math.min(parent.budget.maxDepth + parent.depth, this.state.policy.maxConcurrentAgents === 0 ? 0 : Infinity)) {
      this.trace("budget_denied", { reason: "max depth inherited budget", depth, parent: parentId }, parentId, null);
      return { denied: "sub-master depth exceeds inherited budget" };
    }
    const totalAfter = Object.keys(this.state.nodes).length + 1;
    if (totalAfter > Math.min(eff.maxConcurrentAgents + 64, 4096)) { this.trace("budget_denied", { reason: "organization agent ceiling", totalAfter }, parentId, null); return { denied: "organization agent limit" }; }
    const requested: Capability[] = spec.capabilities ?? ["plan", "delegate", "spawn_submaster", "spawn_worker", "read", "execute", "verify"];
    const { granted, denied } = this.grantCapabilities(parent, requested);
    if (denied.some((c) => PRIVILEGED_CAPABILITIES.includes(c as Capability))) this.violation(parentId, `sub-master requested non-inherited privileged capabilities: ${denied.join(",")}`);
    const budgetRes = this.allocateChildBudget(parent, spec.budget);
    if (!budgetRes.budget) { this.trace("budget_denied", { reason: budgetRes.denied, parent: parentId }, parentId, null); return { denied: budgetRes.denied }; }
    const id = spec.id ?? this.nextNodeId("master");
    if (this.state.nodes[id]) return { denied: "node id already exists" };
    const model = spec.model ?? parent.model;
    if (!parent.free || /paid/i.test(model)) { /* keep free model only */ }
    const node: OrgNode = {
      id, role, parentId, scope: spec.scope, domain: spec.domain ?? spec.scope, model: parent.free ? model : parent.model, free: true,
      capabilities: granted, paidEscalationAllowed: granted.includes("paid_escalate") && parent.paidEscalationAllowed && this.effectivePolicy(parentId).paidEscalationAllowed,
      budget: budgetRes.budget, usage: zeroUsage(), status: "ready", children: [], successorId: null, tasks: [], depth,
      localPolicy: {}, specialization: {}, promotedFrom: null, demotions: 0, createdAt: this.clock(),
      metrics: { plannedTasks: 0, completed: 0, failed: 0, verifications: 0, paidCalls: 0, listCostUsd: 0, latencyTicks: 0 },
    };
    this.state.nodes[id] = node; parent.children.push(id);
    this.trace("master_created", { role, parent: parentId, scope: spec.scope, capabilities: granted, denied, budget: node.budget, depth }, id, null);
    this.bus.send({ from: parentId, to: id, type: "ORG_POLICY", payload: { policy: this.effectivePolicy(id), scope: spec.scope } });
    this.syncMessages();
    return { node };
  }

  spawnWorker(parentId: string, spec: { role?: WorkerRole; scope: string; domain?: string; model?: string; capabilities?: Capability[]; budget?: Partial<ResourceBudget>; id?: string }): { node?: OrgNode; denied?: string } {
    const parent = this.state.nodes[parentId];
    if (!parent) return { denied: "unknown parent" };
    if (!parent.capabilities.includes("spawn_worker") && !parent.capabilities.includes("delegate")) return { denied: "parent lacks spawn_worker/delegate capability" };
    if (parent.status === "cancelled" || parent.status === "failed") return { denied: "parent not active" };
    const role: WorkerRole = spec.role ?? "WORKER";
    if (isMasterRole(role as AgentRole)) return { denied: "use spawnSubMaster for master roles" };
    const baseByRole: Record<string, Capability[]> = {
      VERIFICATION_WORKER: ["read", "verify"], SECURITY_WORKER: ["read", "security_review"], REPAIR_WORKER: ["read", "execute", "repair"],
      INTEGRATION_WORKER: ["read", "write_workspace", "integrate"], RESEARCH_WORKER: ["read"], BENCHMARK_WORKER: ["read", "execute"], WORKER: ["read", "execute"],
    };
    const requested = Array.from(new Set<Capability>([...(baseByRole[role] ?? ["read", "execute"]), ...(spec.capabilities ?? [])]));
    // Workers can never hold delegation, sub-master, paid escalation or secret capabilities (least privilege).
    const forbiddenForWorker: Capability[] = ["delegate", "spawn_submaster", "spawn_worker", "paid_escalate", "secrets:read"];
    const requestedPriv = requested.filter((c) => forbiddenForWorker.includes(c));
    if (requestedPriv.length) this.violation(parentId, `worker requested privileged capabilities: ${requestedPriv.join(",")}`);
    const safeRequested = requested.filter((c) => !forbiddenForWorker.includes(c));
    const { granted, denied } = this.grantCapabilities(parent, safeRequested);
    const budgetRes = this.allocateChildBudget(parent, spec.budget);
    if (!budgetRes.budget) { this.trace("budget_denied", { reason: budgetRes.denied, parent: parentId }, parentId, null); return { denied: budgetRes.denied }; }
    const id = spec.id ?? this.nextNodeId("worker");
    if (this.state.nodes[id]) return { denied: "node id exists" };
    const node: OrgNode = {
      id, role, parentId, scope: spec.scope, domain: spec.domain ?? spec.scope, model: spec.model ?? parent.model, free: !/paid/i.test(spec.model ?? "") && true,
      capabilities: Array.from(new Set(granted)), paidEscalationAllowed: false, budget: budgetRes.budget, usage: zeroUsage(), status: "ready",
      children: [], successorId: null, tasks: [], depth: parent.depth + 1, localPolicy: {}, specialization: {}, promotedFrom: null, demotions: 0, createdAt: this.clock(),
      metrics: { plannedTasks: 0, completed: 0, failed: 0, verifications: 0, paidCalls: 0, listCostUsd: 0, latencyTicks: 0 },
    };
    this.state.nodes[id] = node; parent.children.push(id);
    this.trace("worker_created", { role, parent: parentId, scope: spec.scope, model: node.model, capabilities: node.capabilities, denied: [...denied, ...requestedPriv], budget: node.budget }, id, null);
    return { node };
  }

  /** Any authorized free agent may become a master for its scope if its parent delegates that authority. */
  promote(agentId: string, opts: { role?: MasterRole; scope?: string; capabilities?: Capability[] } = {}): { ok: boolean; node?: OrgNode; reason?: string } {
    const node = this.state.nodes[agentId];
    if (!node) return { ok: false, reason: "unknown node" };
    if (!node.free) return { ok: false, reason: "only free agents can be promoted" };
    if (node.status === "cancelled" || node.status === "failed") return { ok: false, reason: "agent is not active" };
    if (isMasterRole(node.role)) return { ok: false, reason: "already a master" };
    const parent = node.parentId ? this.state.nodes[node.parentId] : null;
    if (!parent || (!parent.capabilities.includes("delegate") && !parent.capabilities.includes("spawn_submaster"))) {
      this.violation(agentId, "promotion attempted without parent delegation authority");
      return { ok: false, reason: "parent lacks delegation authority" };
    }
    const role: MasterRole = opts.role ?? "SUB_MASTER";
    const requested = Array.from(new Set<Capability>([...node.capabilities, "plan", "delegate", "spawn_worker", "read", ...(opts.role === "VERIFICATION_MASTER" ? ["verify"] as Capability[] : []), ...(opts.role === "SECURITY_MASTER" ? ["security_review"] as Capability[] : []), ...(opts.capabilities ?? [])]));
    const { granted, denied } = this.grantCapabilities(parent, requested);
    if (denied.some((c) => PRIVILEGED_CAPABILITIES.includes(c as Capability))) this.violation(agentId, `promotion requested non-inherited capabilities: ${denied.join(",")}`);
    const prev = node.role;
    node.promotedFrom = prev;
    node.role = isMasterRole(role) ? role : "SUB_MASTER";
    node.capabilities = Array.from(new Set(granted));
    if (opts.scope) { node.scope = opts.scope; node.domain = opts.scope; }
    node.paidEscalationAllowed = node.capabilities.includes("paid_escalate") && parent.paidEscalationAllowed && this.effectivePolicy(node.id).paidEscalationAllowed;
    this.trace("agent_promoted", { from: prev, to: node.role, scope: node.scope, capabilities: node.capabilities, denied }, agentId, null);
    return { ok: true, node };
  }

  demote(agentId: string, reason = "demoted"): { ok: boolean; node?: OrgNode; reassignedChildren?: string[]; reassignedTasks?: string[]; reason?: string } {
    const node = this.state.nodes[agentId];
    if (!node) return { ok: false, reason: "unknown node" };
    if (node.id === this.state.rootId) return { ok: false, reason: "root cannot be demoted" };
    if (!isMasterRole(node.role)) return { ok: false, reason: "not a master" };
    const parent = this.state.nodes[node.parentId!];
    const prev = node.role;
    node.role = (node.promotedFrom && !isMasterRole(node.promotedFrom) ? node.promotedFrom : "WORKER") as AgentRole;
    node.capabilities = node.capabilities.filter((c) => !["delegate", "spawn_submaster", "spawn_master", "spawn_worker", "plan", "paid_escalate", "secrets:read"].includes(c));
    if (!node.capabilities.includes("read")) node.capabilities.push("read");
    node.paidEscalationAllowed = false; node.demotions += 1; node.promotedFrom = null;
    const reassignedChildren: string[] = [];
    for (const cid of [...node.children]) {
      const child = this.state.nodes[cid];
      if (!child) continue;
      node.children = node.children.filter((x) => x !== cid);
      child.parentId = parent.id; parent.children.push(cid);
      child.depth = parent.depth + 1;
      reassignedChildren.push(cid);
    }
    const reassignedTasks: string[] = [];
    for (const tid of [...node.tasks]) {
      const t = this.state.tasks[tid];
      if (t && ["pending", "in_progress"].includes(t.status)) { t.ownerMasterId = parent.id; node.tasks = node.tasks.filter((x) => x !== tid); parent.tasks.push(tid); reassignedTasks.push(tid); }
    }
    this.trace("agent_demoted", { from: prev, to: node.role, reason, reassignedChildren, reassignedTasks }, agentId, null);
    return { ok: true, node, reassignedChildren, reassignedTasks };
  }

  setSuccessor(masterId: string, successorId: string): { ok: boolean; reason?: string } {
    const m = this.state.nodes[masterId]; const s = this.state.nodes[successorId];
    if (!m || !s) return { ok: false, reason: "unknown node" };
    if (s.id === masterId) return { ok: false, reason: "self-successor not allowed" };
    if (!this.isDescendant(successorId, masterId) && s.parentId !== m.parentId) return { ok: false, reason: "successor must be in the master subtree or a sibling" };
    if (s.status === "cancelled" || s.status === "failed") return { ok: false, reason: "successor is not active" };
    m.successorId = successorId;
    this.trace("agent_successor", { masterId, successorId }, masterId, null);
    return { ok: true };
  }

  /** Distributed recovery: a failed master's successor (promoted if needed) takes over children and open tasks. */
  handleMasterFailure(masterId: string, reason = "failure"): { ok: boolean; successorId?: string; promoted?: boolean; reassignedChildren: string[]; reassignedTasks: string[]; reason?: string } {
    const m = this.state.nodes[masterId];
    if (!m) return { ok: false, reassignedChildren: [], reassignedTasks: [], reason: "unknown node" };
    if (m.id === this.state.rootId) {
      // Root failure: promote a successor (or best child) as acting root while keeping the root id.
      const succ = m.successorId ? this.state.nodes[m.successorId] : m.children.map((c) => this.state.nodes[c]).filter(Boolean).sort((a, b) => (b.specialization ? 0 : 0) || (this.winRate(b) - this.winRate(a)) || a.id.localeCompare(b.id))[0];
      if (!succ) return { ok: false, reassignedChildren: [], reassignedTasks: [], reason: "no successor available" };
      m.status = "blocked";
      this.trace("distributed_recovery", { failed: masterId, actingRoot: succ.id, reason }, succ.id, null);
      return { ok: true, successorId: succ.id, promoted: false, reassignedChildren: [], reassignedTasks: [] };
    }
    const parent = this.state.nodes[m.parentId!];
    let successor = m.successorId ? this.state.nodes[m.successorId] : undefined;
    let promoted = false;
    if (!successor || successor.status === "cancelled" || successor.status === "failed") {
      const candidates = this.subtree(masterId).filter((n) => n.id !== masterId && n.status !== "cancelled" && n.status !== "failed" && n.free);
      successor = candidates.find((n) => isMasterRole(n.role)) ?? candidates[0];
    }
    if (successor && !isMasterRole(successor.role)) {
      // Reparent the successor to the failed master's parent before promotion so delegation authority is valid.
      if (successor.parentId === m.id && parent && parent.children.length < 4096) {
        m.children = m.children.filter((x) => x !== successor!.id);
        successor.parentId = parent.id; parent.children.push(successor.id); successor.depth = parent.depth + 1;
        successor.promotedFrom = successor.promotedFrom ?? successor.role;
        // Temporarily give the parent a delegation path: promotion authority comes from the parent of the failed master.
        const pr = this.promote(successor.id, { role: m.role as MasterRole, scope: m.scope });
        promoted = pr.ok;
      } else {
        const pr = this.promote(successor.id, { role: m.role as MasterRole, scope: m.scope });
        promoted = pr.ok;
      }
    }
    m.status = "failed";
    const reassignedChildren: string[] = []; const reassignedTasks: string[] = [];
    const newParent = successor && isMasterRole(successor.role) ? successor : parent;
    for (const cid of [...m.children]) {
      if (cid === newParent.id) continue;
      const c = this.state.nodes[cid]; if (!c) continue;
      const capsFromNew = new Set(newParent.capabilities);
      // If new parent lacks a capability held by child, child loses it only for privileged capabilities; normal caps stay (clamped in audit? keep intersection for safety).
      const reduced = c.capabilities.filter((cap) => capsFromNew.has(cap) || !PRIVILEGED_CAPABILITIES.includes(cap));
      if (reduced.length !== c.capabilities.length) { const lost = c.capabilities.filter((x) => !reduced.includes(x)); c.capabilities = reduced; if (lost.some((x) => PRIVILEGED_CAPABILITIES.includes(x))) this.violation(cid, `lost privileged capabilities after recovery: ${lost.join(",")}`); }
      m.children = m.children.filter((x) => x !== cid);
      c.parentId = newParent.id; newParent.children.push(cid); c.depth = newParent.depth + 1;
      reassignedChildren.push(cid);
    }
    for (const tid of [...m.tasks]) {
      const t = this.state.tasks[tid];
      if (t && ["pending", "in_progress"].includes(t.status)) {
        t.ownerMasterId = newParent.id; m.tasks = m.tasks.filter((x) => x !== tid); newParent.tasks.push(tid); reassignedTasks.push(tid);
      }
    }
    this.trace("distributed_recovery", { failed: masterId, reason, successor: newParent.id, promoted, reassignedChildren, reassignedTasks }, newParent.id, null);
    return { ok: true, successorId: newParent.id, promoted, reassignedChildren, reassignedTasks };
  }

  private resolveMasterFor(item: { ownerMasterId?: string; scope?: string; domain?: string; category?: string }): OrgNode {
    if (item.ownerMasterId && this.state.nodes[item.ownerMasterId]) return this.state.nodes[item.ownerMasterId];
    const masters = Object.values(this.state.nodes).filter((n) => isMasterRole(n.role) && n.status !== "cancelled" && n.status !== "failed");
    const wanted = `${item.scope ?? ""} ${item.domain ?? ""} ${item.category ?? ""}`.toLowerCase();
    const matches = masters.filter((m) => wanted.includes(m.scope.toLowerCase()) || (m.domain && wanted.includes(m.domain.toLowerCase())) || (item.category && m.scope.toLowerCase() === item.category.toLowerCase()));
    if (matches.length) return matches.sort((a, b) => b.scope.length - a.scope.length || b.depth - a.depth || a.id.localeCompare(b.id))[0];
    // Least loaded master by open task count, tie-break id.
    return masters.sort((a, b) => a.tasks.length - b.tasks.length || a.id.localeCompare(b.id))[0] ?? this.state.nodes[this.state.rootId];
  }

  /** Global + local task graphs, semantic dedup across the org, DAG validation. */
  planDistributed(items: WorkItem[], opts: { planId?: string; rootTaskId?: string } = {}): DistributedPlan {
    if (!this.state.rootId) throw new Error("organization has no root");
    const policy = this.state.policy;
    const planId = opts.planId ?? `plan-${++this.seq}`;
    const rootTaskId = opts.rootTaskId ?? `orgtask-root-${planId}`;
    const globalTasks: OrgTask[] = [];
    const assignments: Record<string, string> = {};
    const deduped: Array<{ taskId: string; duplicateOf: string }> = [];
    const idMap = new Map<string, string>();
    // Root objective task
    const rootTask: OrgTask = {
      id: rootTaskId, parentTaskId: null, rootTaskId, title: `objective ${planId}`, description: `${items.length} planned work items`, category: "planning", difficulty: 2,
      scope: this.state.nodes[this.state.rootId].scope, ownerMasterId: this.state.rootId, dependencies: [], status: "pending", signature: taskSig(`objective ${planId}`, `${items.length} planned work items`, "planning"),
      criticalPathWeight: 1, priority: 10, verified: false, createdAt: this.clock(),
    };
    this.state.tasks[rootTask.id] = rootTask; this.state.nodes[this.state.rootId].tasks.push(rootTask.id); globalTasks.push(rootTask);
    this.state.dedupSignatures[rootTask.signature] = rootTask.id;
    const existingIds = new Set(Object.keys(this.state.tasks));
    for (const item of items) {
      const id = existingIds.has(item.id) ? `${item.id}-${++this.taskSeq}` : item.id;
      const title = item.title; const description = item.description ?? ""; const category = item.category ?? "generic";
      const sig = taskSig(title, description, category);
      // Organization-wide semantic dedup: existing canonical task with same signature is reused.
      const canonical = policy.semanticDedup ? this.state.dedupSignatures[sig] : undefined;
      const dupOf = canonical && canonical !== id ? canonical : null;
      const master = this.resolveMasterFor(item);
      const task: OrgTask = {
        id, parentTaskId: rootTaskId, rootTaskId, title, description, category, difficulty: item.difficulty ?? 2, scope: item.scope ?? master.scope,
        ownerMasterId: master.id, dependencies: [], status: dupOf ? "deduped" : "pending", signature: sig,
        criticalPathWeight: item.difficulty ?? 1, priority: item.priority ?? 0, verified: false, createdAt: this.clock(),
        ...(dupOf ? { dedupedTo: dupOf } : {}),
      };
      if (dupOf) deduped.push({ taskId: id, duplicateOf: dupOf });
      else if (!this.state.dedupSignatures[sig]) this.state.dedupSignatures[sig] = id;
      this.state.tasks[id] = task; master.tasks.push(id); globalTasks.push(task);
      idMap.set(item.id, dupOf ?? id);
      assignments[id] = master.id; master.metrics.plannedTasks += 1;
    }
    // Resolve dependencies (duplicates map to canonical task, avoid self-deps)
    for (const item of items) {
      const id = idMap.get(item.id)!;
      const task = this.state.tasks[id];
      const deps: string[] = [];
      for (const d of item.dependencies ?? []) {
        const target = idMap.get(d) ?? (this.state.tasks[d] ? d : null);
        if (target && target !== id && !deps.includes(target)) deps.push(target);
      }
      task.dependencies = Array.from(new Set([...(task.dependencies ?? []), ...deps]));
    }
    // Validate DAG over non-deduped tasks + dependencies (deduped edges ignored)
    const active = globalTasks.filter((t) => t.status !== "deduped");
    const dagTasks: SchedulerTask[] = active.map((t) => ({ id: t.id, dependencies: t.dependencies.filter((d) => active.some((a) => a.id === d)), priority: t.priority, weight: t.criticalPathWeight }));
    const analysis = analyzeDag(dagTasks);
    if (!analysis.acyclic) throw new Error(`distributed plan has cyclic dependencies: ${analysis.cycle?.join(",")}`);
    // Local graphs per master that owns at least one task
    const localGraphs: Record<string, LocalTaskGraph> = {};
    for (const t of active) {
      const owner = t.ownerMasterId;
      (localGraphs[owner] ??= { masterId: owner, taskIds: [], internalDependencies: {}, incomingDependencies: {}, outgoingDependencies: {} });
      localGraphs[owner].taskIds.push(t.id);
    }
    const crossEdges: DistributedPlan["crossMasterEdges"] = [];
    for (const t of active) {
      const local = localGraphs[t.ownerMasterId];
      for (const dep of t.dependencies) {
        const from = this.state.tasks[dep]; if (!from || from.status === "deduped") continue;
        if (from.ownerMasterId === t.ownerMasterId) { (local.internalDependencies[t.id] ??= []).push(dep); }
        else {
          (local.incomingDependencies[t.id] ??= []).push(dep);
          const fromLocal = localGraphs[from.ownerMasterId];
          if (fromLocal) (fromLocal.outgoingDependencies[dep] ??= []).push(t.id);
          const edge = { fromTask: dep, toTask: t.id, fromMaster: from.ownerMasterId, toMaster: t.ownerMasterId };
          if (!crossEdges.some((e) => e.fromTask === edge.fromTask && e.toTask === edge.toTask)) crossEdges.push(edge);
        }
      }
    }
    const plan: DistributedPlan = { planId, globalTasks, localGraphs, assignments, deduped, criticalPathIds: analysis.criticalPathIds, criticalPathLength: analysis.criticalPathLength, crossMasterEdges: crossEdges };
    this.trace("distributed_plan", { planId, tasks: globalTasks.length, deduped: deduped.length, masters: Object.keys(localGraphs).length, criticalPathLength: analysis.criticalPathLength }, this.state.rootId, rootTaskId);
    this.syncMessages();
    return plan;
  }

  /** Create standard specialized master + workers for research/development/benchmark/verification/security/repair/integration orgs. */
  buildSpecializedOrg(kind: "research" | "development" | "benchmark" | "verification" | "security" | "repair" | "integration", scope: string, opts: { parentId?: string; workers?: number; freeModels?: string[]; budget?: Partial<ResourceBudget> } = {}): { master?: OrgNode; workers: OrgNode[]; denied?: string } {
    const parentId = opts.parentId ?? this.state.rootId;
    const parent = this.state.nodes[parentId];
    if (!parent) return { workers: [], denied: "unknown parent" };
    const roleMap: Record<string, MasterRole> = { research: "RESEARCH_MASTER", development: "DOMAIN_MASTER", benchmark: "BENCHMARK_MASTER", verification: "VERIFICATION_MASTER", security: "SECURITY_MASTER", repair: "REPAIR_MASTER", integration: "INTEGRATION_MASTER" };
    const workerMap: Record<string, WorkerRole> = { research: "RESEARCH_WORKER", development: "WORKER", benchmark: "BENCHMARK_WORKER", verification: "VERIFICATION_WORKER", security: "SECURITY_WORKER", repair: "REPAIR_WORKER", integration: "INTEGRATION_WORKER" };
    const m = this.spawnSubMaster(parentId, { role: roleMap[kind], scope, domain: kind, budget: opts.budget });
    if (!m.node) return { workers: [], denied: m.denied };
    const workers: OrgNode[] = [];
    const count = Math.max(1, opts.workers ?? 2);
    for (let i = 0; i < count; i++) {
      const models = opts.freeModels?.length ? opts.freeModels : [parent.model, `${parent.model}-alt${i + 1}`];
      const model = models[i % models.length];
      const w = this.spawnWorker(m.node.id, { role: workerMap[kind], scope: `${scope}:worker-${i + 1}`, domain: kind, model });
      if (w.node) workers.push(w.node);
    }
    return { master: m.node, workers };
  }

  /** Verification master swarm votes: pass requires quorum independent passes and no hard fail unless quorum overrides inconclusive only. */
  aggregateVerificationVotes(votes: Array<{ verifierId: string; verdict: "pass" | "fail" | "inconclusive"; evidence: string }>, opts: { quorum?: number; requireUnanimousPass?: boolean } = {}): { verdict: "pass" | "fail" | "inconclusive"; passes: number; fails: number; inconclusive: number; quorum: number; reasons: string[] } {
    const quorum = opts.quorum ?? this.state.policy.minVerificationQuorum;
    const passes = votes.filter((v) => v.verdict === "pass").length;
    const fails = votes.filter((v) => v.verdict === "fail").length;
    const inconclusive = votes.filter((v) => v.verdict === "inconclusive").length;
    const independent = new Set(votes.map((v) => v.verifierId)).size === votes.length;
    const reasons: string[] = [`passes=${passes} fails=${fails} inconclusive=${inconclusive}, quorum=${quorum}, uniqueVerifiers=${independent}`];
    let verdict: "pass" | "fail" | "inconclusive" = "inconclusive";
    if (fails > 0 && (!opts.requireUnanimousPass)) { verdict = "fail"; reasons.push("at least one verifier reported a hard failure"); }
    else if (passes >= quorum && independent && (opts.requireUnanimousPass ? fails === 0 : true)) { verdict = "pass"; reasons.push("quorum of independent verifiers passed"); }
    else { verdict = passes >= quorum ? "inconclusive" : (fails > 0 ? "fail" : "inconclusive"); reasons.push("quorum not reached or verifiers not independent"); }
    return { verdict, passes, fails, inconclusive, quorum, reasons };
  }

  /** Adversarial master review: assign a reviewing master from a different subtree of the task owner. */
  requestMasterReview(taskId: string, opts: { reviewerMasterId?: string; focus?: string } = {}): { review?: { reviewId: string; taskId: string; ownerMasterId: string; reviewerMasterId: string; focus: string; messages: string[] }; denied?: string } {
    const task = this.state.tasks[taskId];
    if (!task) return { denied: "unknown task" };
    const masters = Object.values(this.state.nodes).filter((n) => isMasterRole(n.role) && n.status !== "cancelled" && n.status !== "failed" && n.id !== task.ownerMasterId);
    const reviewer = opts.reviewerMasterId ? this.state.nodes[opts.reviewerMasterId] : masters.find((m) => !this.isDescendant(m.id, task.ownerMasterId) && !this.isDescendant(task.ownerMasterId, m.id) && m.capabilities.includes("verify")) ?? masters.find((m) => m.capabilities.includes("verify"));
    if (!reviewer) return { denied: "no eligible independent reviewing master" };
    const reviewId = `review-${++this.seq}`;
    const focus = opts.focus ?? "adversarial correctness, security, hidden-test coverage and counterexamples";
    const q = this.bus.send({ from: task.ownerMasterId, to: reviewer.id, type: "REVIEW_REQUEST", taskId, payload: { reviewId, focus, artifacts: task.artifacts ?? [] } });
    const challenge = this.bus.send({ from: reviewer.id, to: task.ownerMasterId, type: "COUNTEREXAMPLE", taskId, payload: { reviewId, challenge: "Provide a minimal failing input or proof beyond passing tests" } });
    this.trace("master_review_requested", { reviewId, taskId, owner: task.ownerMasterId, reviewer: reviewer.id, focus }, reviewer.id, taskId);
    this.syncMessages();
    return { review: { reviewId, taskId, ownerMasterId: task.ownerMasterId, reviewerMasterId: reviewer.id, focus, messages: [q.id, challenge.id] } };
  }

  recordMasterReview(review: { reviewId: string; taskId: string; reviewerMasterId: string }, result: { verdict: "approve" | "reject" | "needs_changes"; findings: string[] }): { recorded: boolean } {
    const task = this.state.tasks[review.taskId];
    const reviewer = this.state.nodes[review.reviewerMasterId];
    if (!task || !reviewer) return { recorded: false };
    this.bus.send({ from: reviewer.id, to: task.ownerMasterId, type: "REVIEW_RESULT", taskId: task.id, payload: { reviewId: review.reviewId, verdict: result.verdict, findings: result.findings } });
    if (result.verdict === "reject") {
      // Adversarial rejection blocks completion until resolved.
      if (task.status === "verified") task.status = "in_progress";
      task.verified = false;
    }
    this.trace("master_review_recorded", { reviewId: review.reviewId, verdict: result.verdict, findings: result.findings.length }, reviewer.id, task.id);
    this.syncMessages();
    return { recorded: true };
  }

  // ---------------- Topology & restructuring ----------------
  topologyMetrics(): TopologyMetrics {
    const nodes = Object.values(this.state.nodes);
    const masters = nodes.filter((n) => isMasterRole(n.role));
    const workers = nodes.filter((n) => !isMasterRole(n.role));
    const spanByMaster: Record<string, number> = {};
    for (const m of masters) spanByMaster[m.id] = m.children.length;
    const spans = masters.map((m) => m.children.length);
    const maxSpan = Math.max(0, ...spans);
    const avgSpan = spans.length ? spans.reduce((a, b) => a + b, 0) / spans.length : 0;
    const variance = spans.length ? spans.reduce((a, b) => a + (b - avgSpan) ** 2, 0) / spans.length : 0;
    const leaves = nodes.filter((n) => n.children.length === 0);
    const singlePoints = masters.filter((m) => m.parentId === null && !m.successorId).map((m) => m.id).concat(masters.filter((m) => m.children.length > 0 && !m.successorId && m.children.every((c) => !isMasterRole(this.state.nodes[c]?.role))).map((m) => m.id));
    return {
      nodes: nodes.length, masters: masters.length, workers: workers.length, rootId: this.state.rootId, maxDepth: Math.max(0, ...nodes.map((n) => n.depth)),
      maxSpan, avgSpan: Number(avgSpan.toFixed(3)), leaves: leaves.length, balanceStdDev: Number(Math.sqrt(variance).toFixed(3)), spanByMaster, avgDepthOfLeaves: leaves.length ? Number((leaves.reduce((a, n) => a + n.depth, 0) / leaves.length).toFixed(3)) : 0,
      paidMasters: masters.filter((m) => !m.free).length, freeMasters: masters.filter((m) => m.free).length, singlePointsOfFailure: Array.from(new Set(singlePoints)),
    };
  }

  optimizeSpanOfControl(opts: { targetMaxSpan?: number; targetMaxDepth?: number; apply?: boolean; freeModels?: string[] } = {}): RestructureProposal {
    const targetMaxSpan = opts.targetMaxSpan ?? 4;
    const targetMaxDepth = opts.targetMaxDepth ?? 3;
    const before = this.topologyMetrics();
    const actions: RestructureAction[] = [];
    // 1) Wide masters: group overflow children into new sub-masters.
    const masters = Object.values(this.state.nodes).filter((n) => isMasterRole(n.role)).sort((a, b) => b.children.length - a.children.length || a.id.localeCompare(b.id));
    for (const m of masters) {
      if (m.children.length <= targetMaxSpan) continue;
      if (!m.capabilities.includes("spawn_submaster") || !m.capabilities.includes("delegate")) continue;
      const groupSize = Math.max(2, Math.ceil(targetMaxSpan / 2));
      const overflow = m.children.slice(Math.max(1, targetMaxSpan - 1));
      const groups: string[][] = [];
      for (let i = 0; i < overflow.length; i += groupSize) groups.push(overflow.slice(i, i + groupSize));
      for (let gi = 0; gi < groups.length; gi++) {
        actions.push({ type: "create_sub_master", parentId: m.id, scope: `${m.scope}:group-${gi + 1}`, childIds: groups[gi], reason: `span ${m.children.length} > target ${targetMaxSpan}` });
        actions.push({ type: "reparent_children", parentId: m.id, nodeId: `new-submaster:${m.id}:${gi + 1}`, childIds: groups[gi], reason: "group overflow under a sub-master" });
      }
    }
    // 2) Long chains of single-child masters: flatten extra intermediate master levels when depth too high.
    const tooDeep = Object.values(this.state.nodes).filter((n) => n.depth > targetMaxDepth && isMasterRole(n.role) && n.children.length <= 1).sort((a, b) => b.depth - a.depth);
    for (const n of tooDeep) { if (n.parentId) actions.push({ type: "demote", nodeId: n.id, parentId: n.parentId, reason: `depth ${n.depth} > target ${targetMaxDepth} with span <= 1` }); }
    const createdIds: string[] = [];
    let applied = false;
    if (opts.apply) {
      // Apply safely: only create/reparent groups when parent has delegation authority and budgets allow.
      for (const act of actions.filter((a) => a.type === "create_sub_master")) {
        const parent = this.state.nodes[act.parentId!]; if (!parent) continue;
        const childNodes = (act.childIds ?? []).map((id) => this.state.nodes[id]).filter(Boolean);
        const fin = (v: number) => Number.isFinite(v) ? v : 0;
        const childAllocation = {
          maxAgents: childNodes.reduce((a, c) => a + fin(c.budget.maxAgents), 0) + 1,
          maxTokens: childNodes.reduce((a, c) => a + fin(c.budget.maxTokens), 0) + 100,
          maxListCostUsd: childNodes.reduce((a, c) => a + fin(c.budget.maxListCostUsd), 0) + 0.01,
          maxToolCalls: childNodes.reduce((a, c) => a + fin(c.budget.maxToolCalls), 0) + 10,
          maxWallMs: childNodes.reduce((a, c) => a + fin(c.budget.maxWallMs), 0) + 100,
          maxPaidCalls: 0,
        };
        const sm = this.spawnSubMaster(parent.id, { role: "SUB_MASTER", scope: act.scope!, domain: parent.domain, budget: childAllocation });
        if (!sm.node) continue;
        createdIds.push(sm.node.id);
        for (const cid of act.childIds ?? []) {
          const child = this.state.nodes[cid]; if (!child || child.id === sm.node.id) continue;
          // Reparent only if new sub-master can cover child's capabilities (same parent caps baseline). Privileged caps of child are stripped if not inherited.
          parent.children = parent.children.filter((x) => x !== cid);
          child.parentId = sm.node.id; sm.node.children.push(cid); child.depth = sm.node.depth + 1;
          const allowed = new Set(sm.node.capabilities);
          const kept = child.capabilities.filter((c) => allowed.has(c) || !PRIVILEGED_CAPABILITIES.includes(c));
          if (kept.some((c) => PRIVILEGED_CAPABILITIES.includes(c)) && child.capabilities.length !== kept.length) { /* privilege reduced safely */ }
          child.capabilities = kept;
          child.paidEscalationAllowed = child.paidEscalationAllowed && kept.includes("paid_escalate") && sm.node.paidEscalationAllowed;
          this.trace("reparented", { from: parent.id, to: sm.node.id }, cid, null);
        }
      }
      for (const act of actions.filter((a) => a.type === "demote")) { this.demote(act.nodeId!, act.reason); }
      applied = true;
      this.trace("autonomous_restructure", { actions: actions.length, createdIds }, this.state.rootId, null);
    }
    // Projected metrics after: cheaper estimate via applying draft clone when not applied.
    let afterProjected: TopologyMetrics;
    if (applied) afterProjected = this.topologyMetrics();
    else if (actions.length === 0) afterProjected = before;
    else {
      const draft = new MultiMasterOrganization(this.state.policy, { clock: () => this.clock() });
      draft.state = JSON.parse(JSON.stringify(this.state));
      draft.seq = this.seq; draft.taskSeq = this.taskSeq;
      const p2 = draft.optimizeSpanOfControl({ targetMaxSpan, targetMaxDepth, apply: true });
      afterProjected = draft.topologyMetrics();
      void p2;
    }
    return { before, afterProjected, actions, applied, createdIds, notes: [`target max span ${targetMaxSpan}, target max depth ${targetMaxDepth}`, applied ? "restructure applied" : "proposal only; projected metrics derived from an isolated in-memory draft"] };
  }

  // ---------------- Learning & cost optimization ----------------
  private winRate(n: OrgNode): number {
    const s = Object.values(n.specialization).reduce((a, x) => ({ w: a.w + x.wins, l: a.l + x.losses }), { w: 0, l: 0 });
    return s.w + s.l > 0 ? s.w / (s.w + s.l) : 0.5;
  }
  recordOutcome(masterId: string, category: string, success: boolean, opts: { costUsd?: number; latencyTicks?: number; paidCalls?: number; verified?: boolean } = {}): void {
    const n = this.state.nodes[masterId]; if (!n) throw new Error("unknown node " + masterId);
    const sp = (n.specialization[category] ??= { wins: 0, losses: 0 });
    if (success) sp.wins += 1; else sp.losses += 1;
    n.metrics.completed += success ? 1 : 0; n.metrics.failed += success ? 0 : 1;
    n.metrics.listCostUsd += opts.costUsd ?? 0; n.metrics.latencyTicks += opts.latencyTicks ?? 0; n.metrics.paidCalls += opts.paidCalls ?? 0;
    n.usage.listCostUsd += opts.costUsd ?? 0; n.usage.wallMs += opts.latencyTicks ?? 0; n.usage.paidCalls += opts.paidCalls ?? 0;
    if (opts.verified !== undefined) n.metrics.verifications += opts.verified ? 1 : 0;
    this.trace("outcome_recorded", { category, success, costUsd: opts.costUsd ?? 0, paidCalls: opts.paidCalls ?? 0 }, masterId, null);
  }

  /** Hierarchical organization learning: suggest and optionally apply promotions of high-performing workers and demotion of underperforming masters. */
  applyOrgLearning(opts: { apply?: boolean; minWinsForPromotion?: number; minLossesForDemotion?: number; maxPromotions?: number; maxDemotions?: number } = {}): { actions: RestructureAction[]; applied: boolean } {
    const minWins = opts.minWinsForPromotion ?? 2;
    const minLosses = opts.minLossesForDemotion ?? 3;
    const actions: RestructureAction[] = [];
    const nodes = Object.values(this.state.nodes);
    // Worker promotion candidates: strong win rate, enough wins, parent can delegate, has capacity.
    const workers = nodes.filter((n) => !isMasterRole(n.role) && n.status !== "cancelled" && n.status !== "failed" && n.free && n.parentId && this.state.nodes[n.parentId] && (this.state.nodes[n.parentId].capabilities.includes("delegate") || this.state.nodes[n.parentId].capabilities.includes("spawn_submaster")))
      .map((n) => { const s = Object.values(n.specialization).reduce((a, x) => ({ w: a.w + x.wins, l: a.l + x.losses }), { w: 0, l: 0 }); return { n, w: s.w, l: s.l, rate: s.w + s.l ? s.w / (s.w + s.l) : 0 }; })
      .filter((x) => x.w >= minWins && x.rate >= 0.7 && x.w > x.l)
      .sort((a, b) => b.rate - a.rate || b.w - a.w || a.n.id.localeCompare(b.n.id)).slice(0, opts.maxPromotions ?? 2);
    for (const c of workers) actions.push({ type: "promote", nodeId: c.n.id, parentId: c.n.parentId ?? undefined, scope: c.n.scope, reason: `win rate ${(c.rate * 100).toFixed(0)}% on ${c.w + c.l} outcomes` });
    // Master demotion candidates: poor record and at least minLosses losses; never root.
    const bad = nodes.filter((n) => isMasterRole(n.role) && n.id !== this.state.rootId && n.status === "ready")
      .map((n) => { const s = Object.values(n.specialization).reduce((a, x) => ({ w: a.w + x.wins, l: a.l + x.losses }), { w: 0, l: 0 }); return { n, w: s.w, l: s.l, rate: s.w + s.l ? s.w / (s.w + s.l) : 0.5 }; })
      .filter((x) => x.l >= minLosses && x.rate < 0.4)
      .sort((a, b) => a.rate - b.rate || b.l - a.l || a.n.id.localeCompare(b.n.id)).slice(0, opts.maxDemotions ?? 2);
    for (const c of bad) actions.push({ type: "demote", nodeId: c.n.id, parentId: c.n.parentId ?? undefined, reason: `poor outcomes: ${c.w}/${c.w + c.l} wins` });
    if (opts.apply) {
      for (const a of actions) {
        if (a.type === "promote") this.promote(a.nodeId!, { role: "SUB_MASTER", scope: a.scope });
        else if (a.type === "demote") this.demote(a.nodeId!, a.reason);
      }
      this.trace("org_learning_applied", { actions: actions.length }, this.state.rootId, null);
    }
    return { actions, applied: !!opts.apply };
  }

  /** Best measured free model for a category from all node specialization buckets. */
  recommendModel(category: string, freeModels: string[] = []): { model: string | null; basis: Array<{ model: string; wins: number; losses: number; rate: number }> } {
    const byModel = new Map<string, { wins: number; losses: number }>();
    for (const n of Object.values(this.state.nodes)) {
      const s = n.specialization[category]; if (!s) continue;
      const cur = byModel.get(n.model) ?? { wins: 0, losses: 0 };
      cur.wins += s.wins; cur.losses += s.losses; byModel.set(n.model, cur);
    }
    const basis = Array.from(byModel.entries()).map(([model, v]) => ({ model, wins: v.wins, losses: v.losses, rate: v.wins + v.losses ? v.wins / (v.wins + v.losses) : 0 })).sort((a, b) => b.rate - a.rate || b.wins - a.wins || a.model.localeCompare(b.model));
    const free = freeModels.length ? basis.filter((b) => freeModels.includes(b.model)) : basis.filter((b) => !/paid/i.test(b.model));
    return { model: (free[0] ?? basis[0])?.model ?? null, basis };
  }

  /** Master cost optimization: report paid spend/rationale gaps and move work to free specialists with better/equal records. */
  optimizeMasterCosts(freeModels: string[] = []): { paidCallsTotal: number; paidCostUsd: number; paidNodes: Array<{ nodeId: string; paidCalls: number; listCostUsd: number; authorized: boolean }>; unauthorizedPaidNodes: string[]; suggestions: Array<{ category: string; currentModel: string | null; recommendedFreeModel: string | null; rationale: string }>; projectedFreeAlternative: boolean } {
    const nodes = Object.values(this.state.nodes);
    const paidNodes = nodes.filter((n) => n.usage.paidCalls > 0 || n.metrics.paidCalls > 0).map((n) => ({ nodeId: n.id, paidCalls: Math.max(n.usage.paidCalls, n.metrics.paidCalls), listCostUsd: Number((n.usage.listCostUsd || n.metrics.listCostUsd).toFixed(6)), authorized: n.paidEscalationAllowed || n.capabilities.includes("paid_escalate") }));
    const unauthorized = paidNodes.filter((p) => !p.authorized).map((p) => p.nodeId);
    for (const id of unauthorized) this.violation(id, "paid usage without paid_escalate capability");
    const categories = new Set<string>();
    for (const n of nodes) for (const c of Object.keys(n.specialization)) categories.add(c);
    const suggestions: Array<{ category: string; currentModel: string | null; recommendedFreeModel: string | null; rationale: string }> = [];
    for (const cat of Array.from(categories).sort()) {
      const rec = this.recommendModel(cat, freeModels);
      const currentBest = rec.basis[0]?.model ?? null;
      if (rec.model && rec.model !== currentBest) suggestions.push({ category: cat, currentModel: currentBest, recommendedFreeModel: rec.model, rationale: `free specialist ${rec.model} has better measured record for ${cat}; avoid paid calls` });
      else if (rec.model) suggestions.push({ category: cat, currentModel: currentBest, recommendedFreeModel: rec.model, rationale: `keep free specialist ${rec.model} for ${cat}` });
    }
    return { paidCallsTotal: paidNodes.reduce((a, p) => a + p.paidCalls, 0), paidCostUsd: Number(paidNodes.reduce((a, p) => a + p.listCostUsd, 0).toFixed(6)), paidNodes, unauthorizedPaidNodes: unauthorized, suggestions, projectedFreeAlternative: suggestions.length > 0 };
  }

  // ---------------- Context minimization, dedup, cancellation ----------------
  /** Build the minimal hierarchical context packet for a node: own scope, policy and parent summary only (no sibling details/secrets). */
  buildContextPacket(nodeId: string, opts: { maxTokens?: number; includeTaskDetails?: boolean } = {}): { nodeId: string; packet: string; tokensEstimate: number; truncated: boolean; includesSiblingData: boolean; includesSecrets: boolean; sections: string[] } {
    const node = this.state.nodes[nodeId]; if (!node) throw new Error("unknown node " + nodeId);
    const maxTokens = opts.maxTokens ?? 400;
    const parent = node.parentId ? this.state.nodes[node.parentId] : null;
    const eff = this.effectivePolicy(nodeId);
    const ownTasks = node.tasks.map((t) => this.state.tasks[t]).filter(Boolean).filter((t) => t.status !== "cancelled").slice(0, 6);
    const sections: string[] = [];
    sections.push(`scope: ${node.scope} | role: ${node.role} | depth: ${node.depth}`);
    sections.push(`capabilities: ${node.capabilities.join(",") || "none"} | budget: agents=${node.budget.maxAgents} tokens=${node.budget.maxTokens}`);
    sections.push(`policy: verification=${eff.defaultVerification} paid=${eff.paidEscalationAllowed} secrets=${eff.allowSecrets} quorum=${eff.minVerificationQuorum}`);
    if (parent) sections.push(`parent-summary: id=${parent.id} role=${parent.role} scope=${parent.scope} openTasks=${parent.tasks.length} children=${parent.children.length} wins=${Object.values(parent.specialization).reduce((a, x) => a + x.wins, 0)}`);
    if (opts.includeTaskDetails !== false) {
      for (const t of ownTasks) sections.push(`task ${t.id}: ${t.title.slice(0, 80)} [${t.category}] status=${t.status} deps=${t.dependencies.slice(0, 3).join(",") || "none"}`);
    }
    let packet = sections.join("\n");
    const est = (s: string) => Math.ceil(s.length / 4);
    let truncated = false;
    while (est(packet) > maxTokens && sections.length > 3) { sections.pop(); packet = sections.join("\n"); truncated = true; }
    if (est(packet) > maxTokens) { packet = packet.slice(0, maxTokens * 4); truncated = true; }
    // Safety checks: packet must not mention secrets or sibling task/submaster details.
    const siblingIds = (parent?.children ?? []).filter((c) => c !== nodeId);
    const includesSiblingData = siblingIds.some((sid) => packet.includes(sid));
    const includesSecrets = /secrets:read|SECRET[:_]|password\s*[:=]/i.test(packet);
    this.trace("context_packet_built", { nodeId, tokens: est(packet), truncated, includesSiblingData, includesSecrets }, nodeId, null);
    return { nodeId, packet, tokensEstimate: est(packet), truncated, includesSiblingData, includesSecrets, sections };
  }

  /** Organization-wide semantic dedup cleanup: mark duplicate tasks deduped and re-point dependencies to canonical tasks. */
  dedupeOrganizationTasks(): { deduped: Array<{ taskId: string; duplicateOf: string }>; repointedDependencies: number } {
    const bySig = new Map<string, OrgTask>();
    const deduped: Array<{ taskId: string; duplicateOf: string }> = [];
    const tasks = Object.values(this.state.tasks).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const remap = new Map<string, string>();
    for (const t of tasks) {
      if (t.status === "cancelled" || t.status === "deduped") continue;
      const canonical = bySig.get(t.signature);
      if (canonical && canonical.id !== t.id) {
        t.status = "deduped"; t.dedupedTo = canonical.id; t.verified = false;
        deduped.push({ taskId: t.id, duplicateOf: canonical.id });
        remap.set(t.id, canonical.id);
        const owner = this.state.nodes[t.ownerMasterId]; if (owner) owner.tasks = owner.tasks.filter((x) => x !== t.id);
        this.trace("task_deduped", { taskId: t.id, duplicateOf: canonical.id }, t.ownerMasterId, t.id);
      } else { bySig.set(t.signature, t); }
    }
    let repointed = 0;
    for (const t of tasks) {
      if (t.status === "deduped") continue;
      const deps = new Set<string>();
      for (const d of t.dependencies) {
        const target = remap.get(d) ?? d;
        if (target !== t.id) deps.add(target);
        if (target !== d) repointed += 1;
      }
      t.dependencies = Array.from(deps);
    }
    this.syncMessages();
    return { deduped, repointedDependencies: repointed };
  }

  cancelSubtree(nodeId: string, reason: string): { cancelledNodes: string[]; cancelledTasks: string[] } {
    const cancelledNodes: string[] = []; const cancelledTasks: string[] = [];
    const visit = (id: string) => {
      const n = this.state.nodes[id]; if (!n) return;
      if (n.status !== "done" && n.status !== "failed" && n.status !== "cancelled") { n.status = "cancelled"; cancelledNodes.push(id); }
      for (const tid of n.tasks) {
        const t = this.state.tasks[tid];
        if (t && !["verified", "failed", "cancelled", "deduped"].includes(t.status)) { t.status = "cancelled"; cancelledTasks.push(tid); t.finishedAt = this.clock(); }
      }
      for (const cid of n.children) visit(cid);
      this.bus.send({ from: this.state.rootId || nodeId, to: id, type: "CANCEL", payload: { reason } });
    };
    visit(nodeId);
    this.trace("recursive_cancel", { nodeId, reason, cancelledNodes: cancelledNodes.length, cancelledTasks: cancelledTasks.length }, nodeId, null);
    this.syncMessages();
    return { cancelledNodes, cancelledTasks };
  }

  earlyTerminate(reason: string): { cancelledNodes: number; cancelledTasks: number; terminated: boolean } {
    if (this.state.policy.earlyTermination === false) return { cancelledNodes: 0, cancelledTasks: 0, terminated: false };
    const root = this.state.nodes[this.state.rootId];
    let cancelledTasks = 0; const cancelledNodes = new Set<string>();
    for (const t of Object.values(this.state.tasks)) {
      if (!["verified", "failed", "cancelled", "deduped"].includes(t.status)) { t.status = "cancelled"; t.finishedAt = this.clock(); cancelledTasks += 1; }
    }
    for (const n of Object.values(this.state.nodes)) { if (n.id !== this.state.rootId && n.status === "ready" && !n.tasks.some((tid) => this.state.tasks[tid] && this.state.tasks[tid].status === "verified")) { n.status = "cancelled"; cancelledNodes.add(n.id); } }
    root.metrics.latencyTicks += 1;
    this.trace("early_termination", { reason, cancelledTasks, cancelledNodes: cancelledNodes.size }, this.state.rootId, null);
    return { cancelledNodes: cancelledNodes.size, cancelledTasks, terminated: true };
  }

  updateTaskStatus(taskId: string, status: OrgTask["status"], opts: { verified?: boolean; artifacts?: string[] } = {}): { ok: boolean } {
    const t = this.state.tasks[taskId]; if (!t) return { ok: false };
    t.status = status; if (opts.verified !== undefined) t.verified = opts.verified; if (status === "verified") t.verified = true;
    if (opts.artifacts) t.artifacts = Array.from(new Set([...(t.artifacts ?? []), ...opts.artifacts]));
    if (["verified", "failed", "cancelled"].includes(status)) { t.finishedAt = this.clock(); const owner = this.state.nodes[t.ownerMasterId]; if (owner) owner.metrics.completed += status === "verified" ? 1 : 0; }
    this.trace("task_status", { taskId, status, verified: t.verified }, t.ownerMasterId, taskId);
    return { ok: true };
  }

  /** Least-privilege + policy + budget audit. */
  auditSecurity(): SecurityAudit {
    const violations: Array<{ nodeId: string; rule: string; detail: string }> = [];
    for (const n of Object.values(this.state.nodes)) {
      if (n.id === this.state.rootId) {
        if (n.parentId !== null) violations.push({ nodeId: n.id, rule: "root_parent", detail: "root must have no parent" });
        if (!n.free) violations.push({ nodeId: n.id, rule: "master_free", detail: "masters must be free agents" });
        continue;
      }
      const p = this.state.nodes[n.parentId ?? ""];
      if (!p) { violations.push({ nodeId: n.id, rule: "orphan", detail: "parent missing" }); continue; }
      if (!n.free) violations.push({ nodeId: n.id, rule: "master_free", detail: "node must be a free agent" });
      for (const c of n.capabilities) {
        if (!p.capabilities.includes(c)) violations.push({ nodeId: n.id, rule: "capability_inheritance", detail: `capability ${c} not held by parent ${p.id}` });
        if (PRIVILEGED_CAPABILITIES.includes(c) && (c === "paid_escalate" || c === "secrets:read")) {
          if (!p.paidEscalationAllowed && c === "paid_escalate") violations.push({ nodeId: n.id, rule: "paid_inheritance", detail: "paid_escalate without parent paid authority" });
          if (c === "secrets:read" && !this.effectivePolicy(p.id).allowSecrets) violations.push({ nodeId: n.id, rule: "secret_inheritance", detail: "secrets:read without effective policy" });
        }
      }
      if (n.paidEscalationAllowed && !p.paidEscalationAllowed) violations.push({ nodeId: n.id, rule: "paid_escalation_chain", detail: "paidEscalationAllowed without parent" });
      if (n.paidEscalationAllowed && !this.effectivePolicy(n.id).paidEscalationAllowed) violations.push({ nodeId: n.id, rule: "policy_paid", detail: "paidEscalationAllowed violates effective policy" });
      if (!isMasterRole(n.role) && (n.capabilities.includes("delegate") || n.capabilities.includes("spawn_submaster"))) violations.push({ nodeId: n.id, rule: "worker_delegation", detail: "worker holds delegation capability" });
      if (!isMasterRole(n.role) && n.paidEscalationAllowed) violations.push({ nodeId: n.id, rule: "worker_paid", detail: "worker has paid escalation" });
      // Budget inheritance: child budget must not exceed remaining parent allowance check (approximate against parent's own budget).
      const parentBudget = p.budget;
      const sibs = p.children.map((id) => this.state.nodes[id]).filter(Boolean);
      for (const field of ["maxAgents", "maxTokens", "maxListCostUsd", "maxToolCalls"] as const) {
        const sum = sibs.reduce((a, s) => a + (Number.isFinite(s.budget[field]) ? s.budget[field] : 0), 0);
        if (Number.isFinite(parentBudget[field]) && sum > parentBudget[field] + 1e-6) { violations.push({ nodeId: p.id, rule: "budget_inheritance", detail: `children ${field} allocation ${sum} exceeds parent budget ${parentBudget[field]}` }); break; }
      }
      // Depth consistency
      if (n.depth !== p.depth + 1) violations.push({ nodeId: n.id, rule: "depth", detail: `depth ${n.depth} != parent.depth+1 ${p.depth + 1}` });
    }
    // cycle check
    for (const n of Object.values(this.state.nodes)) {
      const seen = new Set<string>(); let cur: OrgNode | undefined = n;
      while (cur?.parentId) { if (seen.has(cur.parentId)) { violations.push({ nodeId: n.id, rule: "cycle", detail: "parent cycle detected" }); break; } seen.add(cur.parentId); cur = this.state.nodes[cur.parentId]; }
    }
    const paid = Object.values(this.state.nodes).filter((n) => n.usage.paidCalls > 0 && !n.paidEscalationAllowed).map((n) => n.id);
    for (const id of paid) violations.push({ nodeId: id, rule: "paid_usage", detail: "paid usage without authorization" });
    return {
      ok: violations.length === 0, violations, checkedNodes: Object.keys(this.state.nodes).length,
      paidEscalationNodes: Object.values(this.state.nodes).filter((n) => n.paidEscalationAllowed).map((n) => n.id),
      secretNodes: Object.values(this.state.nodes).filter((n) => n.capabilities.includes("secrets:read")).map((n) => n.id),
    };
  }

  sendMessage(fromId: string, toId: string, type: MessageType, payload: Record<string, unknown> = {}, taskId: string | null = null): { message?: SwarmMessage; denied?: string } {
    const from = this.state.nodes[fromId]; const to = this.state.nodes[toId];
    if (!from || !to) return { denied: "unknown sender or recipient" };
    const msg = this.bus.send({ from: fromId, to: toId, type, taskId, payload });
    this.syncMessages();
    this.trace("master_message", { from: fromId, to: toId, type }, fromId, taskId);
    return { message: msg };
  }

  toJSON(): OrgState { this.syncMessages(); return this.state; }
  clone(): MultiMasterOrganization {
    const c = new MultiMasterOrganization(this.state.policy, { id: this.state.id, clock: () => this.clock() });
    c.state = JSON.parse(JSON.stringify(this.state));
    c.seq = this.seq; c.taskSeq = this.taskSeq; c.logical = this.logical;
    return c;
  }
  static fromJSON(state: OrgState, opts: { clock?: () => number } = {}): MultiMasterOrganization {
    const org = new MultiMasterOrganization(state.policy, { id: state.id, clock: opts.clock });
    org.state = JSON.parse(JSON.stringify(state));
    org.state.nodes ||= {}; org.state.tasks ||= {}; org.state.dedupSignatures ||= {}; org.state.trace ||= []; org.state.messages ||= [];
    if (org.state.policy.maxListCostUsdPerRoot === null || org.state.policy.maxListCostUsdPerRoot === undefined) org.state.policy.maxListCostUsdPerRoot = Infinity;
    if (org.state.policy.maxConcurrentAgents === null || org.state.policy.maxConcurrentAgents === undefined) org.state.policy.maxConcurrentAgents = DEFAULT_ORG_POLICY.maxConcurrentAgents;
    if (org.state.policy.maxPaidCallsPerRoot === null || org.state.policy.maxPaidCallsPerRoot === undefined) org.state.policy.maxPaidCallsPerRoot = 0;
    if (org.state.policy.minVerificationQuorum === null || org.state.policy.minVerificationQuorum === undefined) org.state.policy.minVerificationQuorum = 1;
    // JSON cannot represent Infinity (serialized as null); restore unbounded budget fields.
    const fields: Array<keyof ResourceBudget> = ["maxAgents", "maxDepth", "maxTokens", "maxListCostUsd", "maxWallMs", "maxToolCalls", "maxPaidCalls"];
    for (const n of Object.values(org.state.nodes)) {
      if (!n.budget) n.budget = defaultBudget();
      for (const f of fields) { const v = (n.budget as any)[f]; if (v === null || v === undefined) (n.budget as any)[f] = Infinity; }
    }
    // Avoid id collisions when new nodes are created after loading a persisted organization.
    let maxSeq = 0;
    for (const id of Object.keys(org.state.nodes)) { const m = /^(?:master|worker)-(\d+)$/.exec(id); if (m) maxSeq = Math.max(maxSeq, Number(m[1])); }
    org.seq = Math.max(org.seq, maxSeq);
    return org;
  }
}

// Re-export helper for span optimization type consumers.
export type { MasterRole, WorkerRole };
