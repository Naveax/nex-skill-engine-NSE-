/**
 * V9 WP19-WP71 shared types: recursive free-agent swarm + hierarchical multi-master organizations.
 * Logical agent/task counts are intentionally unbounded by artificial constants; real limits come
 * from provider/resource budgets, concurrency, security capabilities and loop/explosion guards.
 */

export type MasterRole =
  | "ROOT_MASTER" | "DOMAIN_MASTER" | "PROJECT_MASTER" | "COMPONENT_MASTER" | "TASK_MASTER" | "SUB_MASTER"
  | "RESEARCH_MASTER" | "BENCHMARK_MASTER" | "VERIFICATION_MASTER" | "SECURITY_MASTER" | "REPAIR_MASTER" | "INTEGRATION_MASTER";
export type WorkerRole =
  | "WORKER" | "RESEARCH_WORKER" | "BENCHMARK_WORKER" | "VERIFICATION_WORKER" | "SECURITY_WORKER" | "REPAIR_WORKER" | "INTEGRATION_WORKER";
export type AgentRole = MasterRole | WorkerRole;
export type AgentStatus = "pending" | "ready" | "running" | "waiting" | "done" | "failed" | "cancelled" | "demoted";

export type Capability =
  | "plan" | "delegate" | "spawn_submaster" | "read" | "execute" | "write_workspace" | "edit" | "verify"
  | "security_review" | "repair" | "integrate" | "paid_escalate" | "secrets:read" | "network" | "spawn_worker";

export const ALL_CAPABILITIES: Capability[] = ["plan", "delegate", "spawn_submaster", "read", "execute", "write_workspace", "edit", "verify", "security_review", "repair", "integrate", "paid_escalate", "secrets:read", "network", "spawn_worker"];

/** Capabilities that can never be gained by a child unless explicitly inherited from its parent chain (least privilege). */
export const PRIVILEGED_CAPABILITIES: Capability[] = ["paid_escalate", "secrets:read", "network", "spawn_submaster", "delegate"];

export type MessageType =
  | "TASK_ASSIGNMENT" | "QUESTION" | "ANSWER" | "CLARIFICATION" | "CHALLENGE" | "REVIEW_REQUEST" | "REVIEW_RESULT"
  | "VERIFICATION_REQUEST" | "VERIFICATION_RESULT" | "ARTIFACT_READY" | "FAILURE_REPORT" | "COUNTEREXAMPLE"
  | "SECURITY_FINDING" | "REPAIR_REQUEST" | "ESCALATION_REQUEST" | "TASK_COMPLETE" | "CANCEL" | "ORG_POLICY";

export const MESSAGE_TYPES: MessageType[] = ["TASK_ASSIGNMENT", "QUESTION", "ANSWER", "CLARIFICATION", "CHALLENGE", "REVIEW_REQUEST", "REVIEW_RESULT", "VERIFICATION_REQUEST", "VERIFICATION_RESULT", "ARTIFACT_READY", "FAILURE_REPORT", "COUNTEREXAMPLE", "SECURITY_FINDING", "REPAIR_REQUEST", "ESCALATION_REQUEST", "TASK_COMPLETE", "CANCEL", "ORG_POLICY"];

export interface ResourceBudget {
  maxAgents: number;
  maxDepth: number;
  maxTokens: number;
  maxListCostUsd: number;
  maxWallMs: number;
  maxToolCalls: number;
  maxPaidCalls: number;
}

export interface ResourceUsage {
  agentsSpawned: number;
  tokens: number;
  listCostUsd: number;
  wallMs: number;
  toolCalls: number;
  paidCalls: number;
}

export interface AgentNode {
  id: string;
  role: AgentRole;
  parentAgentId: string | null;
  rootAgentId: string;
  masterId: string | null;
  scope: string;
  model: string;
  free: boolean;
  capabilities: Capability[];
  paidEscalationAllowed: boolean;
  budget: ResourceBudget;
  usage: ResourceUsage;
  status: AgentStatus;
  children: string[];
  tasksAssigned: string[];
  tasksCompleted: number;
  tasksFailed: number;
  verificationsPassed: number;
  verificationsFailed: number;
  paidCalls: number;
  paidRationales: Array<{ at: number; taskId: string; reason: string; costUsd: number }>;
  specialization: Record<string, { wins: number; losses: number }>;
  successorId: string | null;
  depth: number;
  promotedFrom?: AgentRole;
  demotions: number;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export type TaskStatus = "pending" | "ready" | "running" | "waiting_children" | "verifying" | "repairing" | "done" | "failed" | "cancelled";

export interface VerificationRecord {
  required: boolean;
  verified: boolean;
  attempts: number;
  verifierAgentId?: string;
  verifierModel?: string;
  independent?: boolean;
  verdict?: "pass" | "fail" | "inconclusive";
  evidence?: string;
  counterexample?: string;
  history: Array<{ at: number; verdict: "pass" | "fail" | "inconclusive" | "not_run"; verifier?: string; evidence?: string }>;
}

export interface TaskNode {
  id: string;
  rootTaskId: string;
  parentTaskId: string | null;
  lineage: string[];
  title: string;
  description: string;
  category: string;
  difficulty: number;
  kind: "research" | "development" | "benchmark" | "verification" | "security" | "repair" | "integration" | "planning" | "generic";
  status: TaskStatus;
  priority: number;
  criticalPathWeight: number;
  dependencies: string[];
  childTaskIds: string[];
  assignedAgentId: string | null;
  ownerMasterId: string | null;
  workspaceId?: string | null;
  budget: ResourceBudget;
  usage: ResourceUsage;
  capabilitiesRequired: Capability[];
  verification: VerificationRecord;
  artifacts: string[];
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  failureReason?: string;
  resultSummary?: string;
  repairOf?: string;
  splitFrom?: string;
  signature: string;
  metadata: Record<string, unknown>;
}

export interface Artifact {
  hash: string;
  kind: "patch" | "report" | "test" | "plan" | "verdict" | "other";
  content: string;
  taskId: string;
  agentId: string;
  createdAt: number;
  path?: string;
  verified: boolean;
  verificationVerdict?: "pass" | "fail" | "inconclusive";
  lineage: string[];
  metadata?: Record<string, unknown>;
}

export interface SwarmMessage {
  id: string;
  seq: number;
  from: string;
  to: string | "*";
  type: MessageType;
  taskId: string | null;
  rootTaskId: string | null;
  correlationId: string | null;
  payload: Record<string, unknown>;
  createdAt: number;
  duplicate?: boolean;
}

export interface SwarmPolicy {
  paidEscalationAllowed: boolean;
  allowSecrets: boolean;
  capabilityCeiling?: Capability[];
  maxPaidCallsPerRoot: number;
  maxListCostUsdPerRoot: number;
  orgSemanticDedup: boolean;
  earlyTermination: boolean;
}

export interface SwarmConfig {
  maxConcurrency: number;
  rootBudget: ResourceBudget;
  rootCapabilities: Capability[];
  policy: SwarmPolicy;
  /** Guardrail against pathological recursion/explosion; derived from resource/runtime safety, not an agent-count target. */
  explosion: { maxDepth?: number; maxIdenticalSignatures?: number; maxZeroBudgetSpawns?: number; maxTasks?: number };
  verification?: { defaultRequired?: boolean; minIndependentVerifiers?: number; requireDifferentFamily?: boolean };
  repair?: { maxFreeRepairs?: number; allowPaidEscalation?: boolean };
  retriesPerTask?: number;
  clock?: () => number;
  workspaceRoot?: string;
}

export interface ExecutorUsage {
  tokens: number;
  listCostUsd: number;
  wallMs: number;
  toolCalls: number;
  paidCalls?: number;
  tokensInput?: number;
  tokensOutput?: number;
  tokensReasoning?: number;
}

export interface ChildTaskRequest {
  title: string;
  description?: string;
  category?: string;
  difficulty?: number;
  kind?: TaskNode["kind"];
  priority?: number;
  criticalPathWeight?: number;
  capabilitiesRequired?: Capability[];
  budget?: Partial<ResourceBudget>;
  verify?: boolean;
  model?: string;
  role?: AgentRole;
  dependencies?: string[];
}

export interface ExecutorResult {
  outcome: "success" | "failure" | "needs_subtasks" | "blocked";
  summary?: string;
  artifact?: { kind: Artifact["kind"]; content: string; path?: string; verified?: boolean; metadata?: Record<string, unknown> };
  artifacts?: Array<{ kind: Artifact["kind"]; content: string; path?: string }>;
  children?: ChildTaskRequest[];
  /** Whether this task requires independent verification of its primary artifact before being marked done. */
  verify?: boolean;
  usage?: Partial<ExecutorUsage>;
  failureReason?: string;
  counterexample?: string;
  /** Optional structured telemetry for tests/benchmarks. */
  metadata?: Record<string, unknown>;
}

export interface VerificationRequest {
  agent: AgentNode;
  task: TaskNode;
  artifact: Artifact | null;
  verifierAgent: AgentNode;
  originalSolverAgentId: string | null;
  originalSolverModel: string | null;
  blind: boolean;
  counterexample?: string;
}

export interface VerificationVerdict {
  verdict: "pass" | "fail" | "inconclusive";
  evidence: string;
  counterexample?: string;
  usage?: Partial<ExecutorUsage>;
}

export interface SwarmExecutor {
  /** Execute (or plan/delegate for) a task as an agent. Must be deterministic-friendly; no hidden state required by the engine. */
  execute(ctx: { agent: AgentNode; task: TaskNode; swarm: SwarmView }): Promise<ExecutorResult>;
  /** Independent verification; must not rely on solver identity (blind when blind=true). */
  verify(ctx: VerificationRequest): Promise<VerificationVerdict>;
  /** Optional factory for model/role selection when the engine spawns a worker or verifier. */
  chooseModel?(ctx: { role: AgentRole; task: TaskNode; parent: AgentNode; swarm: SwarmView }): { model: string; free: boolean } | null;
}

/** Read-only view passed to executors so they can ask questions/spawn/detect state without mutating engine internals. */
export interface SwarmView {
  agents: AgentNode[];
  tasks: TaskNode[];
  artifacts: Artifact[];
  messages: SwarmMessage[];
  getTask(id: string): TaskNode | undefined;
  getAgent(id: string): AgentNode | undefined;
  getArtifact(hash: string): Artifact | undefined;
  ask(from: string, to: string, taskId: string | null, payload: Record<string, unknown>): SwarmMessage;
  send(from: string, to: string, type: MessageType, taskId: string | null, payload: Record<string, unknown>): SwarmMessage;
  clock(): number;
  rootTaskId: string;
}

export interface TraceEvent {
  seq: number;
  at: number;
  type:
    | "agent_spawned" | "agent_promoted" | "agent_demoted" | "agent_successor" | "task_created" | "task_deduped" | "task_dispatched"
    | "task_progress" | "task_verified" | "task_verification_failed" | "task_repair_spawned" | "task_completed" | "task_failed"
    | "task_cancelled" | "artifact_stored" | "message_sent" | "security_violation" | "escalation_requested" | "escalation_denied"
    | "paid_call" | "loop_detected" | "explosion_detected" | "merge_conflict" | "policy_applied" | "early_termination" | "budget_denied";
  agentId?: string | null;
  taskId?: string | null;
  detail: Record<string, unknown>;
}

export interface SwarmRunResult {
  rootTaskId: string;
  success: boolean;
  status: TaskStatus;
  agents: AgentNode[];
  tasks: TaskNode[];
  artifacts: Artifact[];
  messages: SwarmMessage[];
  trace: TraceEvent[];
  usage: ResourceUsage;
  metrics: {
    totalTasks: number;
    completedTasks: number;
    failedTasks: number;
    cancelledTasks: number;
    dedupedTasks: number;
    totalAgents: number;
    masters: number;
    workers: number;
    maxDepthAchieved: number;
    maxConcurrencyObserved: number;
    verificationsRun: number;
    verificationsPassed: number;
    verificationsFailed: number;
    repairsSpawned: number;
    paidCalls: number;
    listCostUsd: number;
    wallMs: number;
    securityViolations: number;
    loopDetections: number;
    explosionDetections: number;
    mergeConflicts?: number;
    earlyTerminated?: boolean;
  };
  notes: string[];
}

export function zeroUsage(): ResourceUsage {
  return { agentsSpawned: 0, tokens: 0, listCostUsd: 0, wallMs: 0, toolCalls: 0, paidCalls: 0 };
}

export function defaultBudget(patch: Partial<ResourceBudget> = {}, base?: ResourceBudget): ResourceBudget {
  const b: ResourceBudget = base ?? { maxAgents: Infinity, maxDepth: Infinity, maxTokens: Infinity, maxListCostUsd: Infinity, maxWallMs: Infinity, maxToolCalls: Infinity, maxPaidCalls: Infinity };
  return {
    maxAgents: patch.maxAgents ?? b.maxAgents, maxDepth: patch.maxDepth ?? b.maxDepth, maxTokens: patch.maxTokens ?? b.maxTokens,
    maxListCostUsd: patch.maxListCostUsd ?? b.maxListCostUsd, maxWallMs: patch.maxWallMs ?? b.maxWallMs, maxToolCalls: patch.maxToolCalls ?? b.maxToolCalls,
    maxPaidCalls: patch.maxPaidCalls ?? b.maxPaidCalls,
  };
}

export function isMasterRole(role: AgentRole): role is MasterRole {
  return role.endsWith("_MASTER");
}

export const MASTER_ROLES: MasterRole[] = ["ROOT_MASTER", "DOMAIN_MASTER", "PROJECT_MASTER", "COMPONENT_MASTER", "TASK_MASTER", "SUB_MASTER", "RESEARCH_MASTER", "BENCHMARK_MASTER", "VERIFICATION_MASTER", "SECURITY_MASTER", "REPAIR_MASTER", "INTEGRATION_MASTER"];
export const WORKER_ROLES: WorkerRole[] = ["WORKER", "RESEARCH_WORKER", "BENCHMARK_WORKER", "VERIFICATION_WORKER", "SECURITY_WORKER", "REPAIR_WORKER", "INTEGRATION_WORKER"];
