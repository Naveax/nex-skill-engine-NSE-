/**
 * V21 WP902-WP904: independent clean-room conservative policies for agent communication pruning,
 * dynamic agent elimination and minimum topology selection. No code copied from unlicensed
 * AgentPrune/AgentDropout repositories; no default activation; every decision preserves
 * verification, artifacts, checkpoints, security-critical and dependency-critical messages.
 */
import { performance } from "node:perf_hooks";

export type BusMessageType = "REQUEST_ARTIFACT" | "PROVIDE_ARTIFACT" | "REQUEST_SPECIALIST" | "REQUEST_VERIFICATION" | "REPORT_FAILURE" | "REPORT_SUCCESS" | "REQUEST_TASK_TRANSFER" | "STATUS" | "ACK" | "CHATTER" | string;
const CRITICAL_TYPES = new Set(["REQUEST_ARTIFACT", "PROVIDE_ARTIFACT", "REQUEST_SPECIALIST", "REQUEST_VERIFICATION", "REPORT_FAILURE", "REPORT_SUCCESS", "REQUEST_TASK_TRANSFER"]);

export interface AgentMessageEdge {
  id: string; fromAgentId: string; toAgentId: string; type: BusMessageType; tokens: number;
  payload?: Record<string, unknown> | null; redundant?: boolean; duplicateOf?: string | null; verifiedContribution?: boolean;
  dependencyCritical?: boolean; securityCritical?: boolean; artifactHash?: string | null; evidence?: string | null;
}
export interface PruneDecision { edgeId: string; action: "keep" | "prune"; reason: string; tokens: number }
export interface CommunicationPruneResult { kept: PruneDecision[]; pruned: PruneDecision[]; tokensTotal: number; tokensSaved: number; computationOverheadMs: number; note: string }

export function decideMessageEdge(edge: AgentMessageEdge): PruneDecision {
  const tokens = Number.isFinite(edge.tokens) && edge.tokens > 0 ? edge.tokens : 0;
  if (edge.securityCritical === true) return { edgeId: edge.id, action: "keep", reason: "security_critical_preserved", tokens };
  if (edge.dependencyCritical === true) return { edgeId: edge.id, action: "keep", reason: "dependency_critical_preserved", tokens };
  if (edge.artifactHash || edge.evidence) return { edgeId: edge.id, action: "keep", reason: "artifact_or_evidence_preserved", tokens };
  if (edge.verifiedContribution === true) return { edgeId: edge.id, action: "keep", reason: "verified_contribution_preserved", tokens };
  if (CRITICAL_TYPES.has(String(edge.type))) return { edgeId: edge.id, action: "keep", reason: `critical_bus_type_preserved:${edge.type}`, tokens };
  if (edge.payload && Object.keys(edge.payload).some((k) => /^(artifact|evidence|security|verification|dependency|error)/i.test(k) && edge.payload![k] != null)) return { edgeId: edge.id, action: "keep", reason: "payload_contains_critical_field", tokens };
  if (edge.redundant === true || edge.duplicateOf) return { edgeId: edge.id, action: "prune", reason: edge.duplicateOf ? `duplicate_of:${edge.duplicateOf}` : "marked_redundant_no_critical_content", tokens };
  return { edgeId: edge.id, action: "keep", reason: "unproven_redundancy_keep_fail_safe", tokens };
}

export function pruneCommunicationGraph(edges: AgentMessageEdge[]): CommunicationPruneResult {
  const t0 = performance.now(); const kept: PruneDecision[] = []; const pruned: PruneDecision[] = []; let tokensTotal = 0;
  for (const e of edges) { const d = decideMessageEdge(e); tokensTotal += d.tokens; if (d.action === "prune") pruned.push(d); else kept.push(d); }
  const ms = Number((performance.now() - t0).toFixed(4));
  const tokensSaved = pruned.reduce((a, d) => a + d.tokens, 0);
  return { kept, pruned, tokensTotal, tokensSaved, computationOverheadMs: ms, note: "conservative clean-room edge pruning; unknown redundancy is kept; independent verification/security/artifact edges never pruned; pruning compute cost measured locally (ms), no provider billing" };
}

export type AgentLifecycleStatus = "running" | "stalled" | "completed" | "superseded" | "redundant" | "failed";
export interface AgentEliminationState { agentId: string; status: AgentLifecycleStatus; pendingTasks: number; pendingArtifacts: number; verifiedArtifacts: number; checkpointAvailable: boolean; duplicateOfWork: boolean; ownsWriteLock: boolean }
export interface AgentEliminationDecision { agentId: string; eliminate: boolean; preserve: string[]; reason: string }

export function evaluateAgentElimination(state: AgentEliminationState): AgentEliminationDecision {
  const preserve: string[] = [];
  if (state.pendingArtifacts > 0) preserve.push(`pending_artifacts:${state.pendingArtifacts}`);
  if (state.pendingTasks > 0) preserve.push(`pending_tasks:${state.pendingTasks}`);
  if (state.ownsWriteLock) preserve.push("write_lock_owned");
  if (state.verifiedArtifacts > 0) preserve.push(`verified_artifacts:${state.verifiedArtifacts}`);
  if (state.checkpointAvailable) preserve.push("checkpoint_available");
  if (preserve.some((p) => /pending_artifacts|pending_tasks|write_lock/.test(p))) return { agentId: state.agentId, eliminate: false, preserve, reason: "active_work_artifacts_or_lock_must_be_preserved" };
  if (state.status === "failed") return { agentId: state.agentId, eliminate: false, preserve, reason: "failed_agent_evidence_preserved_for_diagnosis" };
  if (state.status === "completed") return { agentId: state.agentId, eliminate: state.verifiedArtifacts > 0 || state.checkpointAvailable, preserve, reason: state.verifiedArtifacts > 0 || state.checkpointAvailable ? "completed_with_preserved_artifacts_or_checkpoint" : "completed_without_verified_artifact_or_checkpoint_kept_for_review" };
  if (state.status === "stalled") return { agentId: state.agentId, eliminate: state.checkpointAvailable || state.verifiedArtifacts > 0, preserve, reason: state.checkpointAvailable || state.verifiedArtifacts > 0 ? "stalled_with_checkpoint_or_artifacts_recoverable" : "stalled_without_checkpoint_kept" };
  if (state.status === "superseded") return { agentId: state.agentId, eliminate: true, preserve, reason: "superseded_with_no_pending_work" };
  if (state.status === "redundant") return { agentId: state.agentId, eliminate: state.duplicateOfWork, preserve, reason: state.duplicateOfWork ? "redundant_duplicate_no_pending_work" : "redundant_flag_without_duplicate_proof_kept" };
  return { agentId: state.agentId, eliminate: false, preserve, reason: "running_or_unknown_kept" };
}

export type TopologyChoice = "zero_call" | "single_agent" | "fast_path_single_verifier" | "recursive_nested";
export interface TopologySignals { taskComplexity: 1 | 2 | 3 | 4 | 5; riskLevel: 0 | 1 | 2 | 3 | 4; solvableDeterministically: boolean; verifiedReuseAvailable: boolean; requiresIndependentVerification: boolean; estimatedBenefitOfParallelism: "unknown" | "positive" | "negative" }
export function selectMinimumTopology(s: TopologySignals): { topology: TopologyChoice; reason: string } {
  if (s.solvableDeterministically) return { topology: "zero_call", reason: "deterministic solution available: no model/agent call" };
  if (s.verifiedReuseAvailable) return { topology: "zero_call", reason: "verified reuse available: no new model/agent call" };
  if (s.taskComplexity >= 4 && s.riskLevel >= 2 && s.estimatedBenefitOfParallelism === "positive") return { topology: "recursive_nested", reason: "recursive multi-agent only with high complexity, risk and measured/positive parallelism benefit" };
  if (s.requiresIndependentVerification) return { topology: "fast_path_single_verifier", reason: "single executor + independent verifier is minimum sufficient" };
  if (s.taskComplexity <= 2 || s.riskLevel <= 1) return { topology: "single_agent", reason: "simple/low-risk task: single agent minimum sufficient" };
  return { topology: "single_agent", reason: "parallelism benefit not proven positive: default minimum single agent (fail-safe, no swarm)" };
}
