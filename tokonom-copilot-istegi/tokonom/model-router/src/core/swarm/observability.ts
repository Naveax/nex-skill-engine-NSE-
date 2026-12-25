/**
 * V9 WP67: observability for recursive swarms and multi-master organizations: JSON, human text,
 * Graphviz DOT and Mermaid diagrams. Pure read-only formatters.
 */
import type { OrgState } from "./masters.ts";
import type { SwarmRunResult } from "./types.ts";

function escDot(s: string): string { return s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n"); }
function escMermaid(s: string): string { return s.replace(/"/g, "'").replace(/\n/g, " ").replace(/[<>]/g, " "); }
function short(s: string, n = 46): string { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

export function orgToJSON(state: OrgState): string { return JSON.stringify(state, null, 2); }

export function orgToHuman(state: OrgState): string {
  const nodes = Object.values(state.nodes);
  const lines: string[] = [];
  const masters = nodes.filter((n) => n.role.endsWith("_MASTER")).length;
  lines.push(`organization ${state.id} | root=${state.rootId || "none"} | nodes=${nodes.length} (masters=${masters}, workers=${nodes.length - masters}) | tasks=${Object.keys(state.tasks).length}`);
  lines.push(`policy: paid=${state.policy.paidEscalationAllowed} secrets=${state.policy.allowSecrets} maxPaid=${state.policy.maxPaidCallsPerRoot} maxConcurrent=${state.policy.maxConcurrentAgents} quorum=${state.policy.minVerificationQuorum}`);
  if (!nodes.length) return lines.join("\n");
  const walk = (id: string, prefix: string, last: boolean, isRoot: boolean) => {
    const n = state.nodes[id]; if (!n) return;
    const connector = isRoot ? "" : (last ? "└─ " : "├─ ");
    const tasksOpen = n.tasks.filter((t) => state.tasks[t] && !["verified", "cancelled", "deduped"].includes(state.tasks[t].status)).length;
    lines.push(`${prefix}${connector}${n.id} [${n.role}] scope="${n.scope}" model=${n.model} status=${n.status} tasks=${n.tasks.length}(open ${tasksOpen}) caps=${n.capabilities.join(",") || "-"} budget=${n.budget.maxAgents}/${n.budget.maxTokens}/${n.budget.maxListCostUsd}${n.successorId ? " successor=" + n.successorId : ""}`);
    const childPrefix = isRoot ? "" : prefix + (last ? "   " : "│  ");
    n.children.forEach((cid, i) => walk(cid, childPrefix, i === n.children.length - 1, false));
  };
  if (state.rootId && state.nodes[state.rootId]) walk(state.rootId, "", true, true);
  return lines.join("\n");
}

export function orgToDOT(state: OrgState): string {
  const lines: string[] = [`digraph org {`, `  graph [rankdir=TB, label="${escDot(state.id)}", labelloc=t];`, `  node [shape=box, fontname="Helvetica", fontsize=10];`];
  for (const n of Object.values(state.nodes)) {
    const shape = n.role === "ROOT_MASTER" ? "doubleoctagon" : n.role.endsWith("_MASTER") ? "box" : "ellipse";
    const label = `${n.id}\\n${n.role}\\n${short(n.scope, 28)}\\nmodel=${n.model}\\nstatus=${n.status}`;
    lines.push(`  "${escDot(n.id)}" [shape=${shape}, label="${escDot(label)}"];`);
  }
  for (const n of Object.values(state.nodes)) for (const c of n.children) lines.push(`  "${escDot(n.id)}" -> "${escDot(c)}" [label="${escDot(n.role.endsWith("_MASTER") ? "delegates" : "manages")}"];`);
  for (const n of Object.values(state.nodes)) if (n.successorId && state.nodes[n.successorId]) lines.push(`  "${escDot(n.id)}" -> "${escDot(n.successorId)}" [style=dashed, label="successor"];`);
  lines.push("}");
  return lines.join("\n");
}

export function orgToMermaid(state: OrgState): string {
  const lines: string[] = ["flowchart TD"];
  const idOf = (id: string) => "n_" + id.replace(/[^A-Za-z0-9_]/g, "_");
  for (const n of Object.values(state.nodes)) {
    const shape = n.role === "ROOT_MASTER" ? `(["${escMermaid(n.id)}<br/>${escMermaid(n.role)}<br/>${escMermaid(short(n.scope, 24))}"])` : n.role.endsWith("_MASTER") ? `["${escMermaid(n.id)}<br/>${escMermaid(n.role)}<br/>${escMermaid(short(n.scope, 24))}"]` : `("${escMermaid(n.id)}<br/>${escMermaid(n.role)}<br/>${escMermaid(n.model)}")`;
    lines.push(`  ${idOf(n.id)}${shape}`);
  }
  for (const n of Object.values(state.nodes)) for (const c of n.children) lines.push(`  ${idOf(n.id)} --> ${idOf(c)}`);
  for (const n of Object.values(state.nodes)) if (n.successorId && state.nodes[n.successorId]) lines.push(`  ${idOf(n.id)} -.->|successor| ${idOf(n.successorId)}`);
  return lines.join("\n");
}

export function swarmRunToHuman(result: SwarmRunResult): string {
  const m = result.metrics;
  const lines: string[] = [];
  lines.push(`swarm root=${result.rootTaskId} | success=${result.success} | status=${result.status}`);
  lines.push(`tasks=${m.totalTasks} done=${m.completedTasks} failed=${m.failedTasks} cancelled=${m.cancelledTasks} deduped=${m.dedupedTasks} | agents=${m.totalAgents} (masters=${m.masters}, workers=${m.workers}) depth=${m.maxDepthAchieved} peakConcurrency=${m.maxConcurrencyObserved}`);
  lines.push(`verifications=${m.verificationsRun} pass=${m.verificationsPassed} fail=${m.verificationsFailed} repairs=${m.repairsSpawned} paidCalls=${m.paidCalls} listCost=$${m.listCostUsd} tokens=${result.usage.tokens} toolCalls=${result.usage.toolCalls}`);
  lines.push(`guards: securityViolations=${m.securityViolations} loops=${m.loopDetections} explosions=${m.explosionDetections} earlyTerminated=${!!m.earlyTerminated}`);
  lines.push("tasks:");
  for (const t of result.tasks) lines.push(`  ${t.id} [${t.kind}] ${t.status}${t.verification.verified ? " verified" : t.verification.required ? " unverified" : ""} agent=${t.assignedAgentId ?? "-"} attempts=${t.attempts} parent=${t.parentTaskId ?? "-"} title="${short(t.title, 54)}"${t.failureReason ? " reason=" + short(t.failureReason, 70) : ""}`);
  return lines.join("\n");
}

/** Task tree in Mermaid for a swarm run. */
export function swarmRunToMermaid(result: SwarmRunResult): string {
  const lines = ["flowchart TD"];
  const idOf = (id: string) => "t_" + id.replace(/[^A-Za-z0-9_]/g, "_");
  for (const t of result.tasks) {
    const label = `${escMermaid(t.id)}<br/>${escMermaid(t.kind)}: ${escMermaid(short(t.title, 34))}<br/>${escMermaid(t.status)}${t.verification.verified ? " ✓" : ""}`;
    lines.push(`  ${idOf(t.id)}["${label}"]`);
  }
  for (const t of result.tasks) if (t.parentTaskId) lines.push(`  ${idOf(t.parentTaskId)} -->|${escMermaid(t.kind)}| ${idOf(t.id)}`);
  for (const t of result.tasks) for (const d of t.dependencies) if (result.tasks.some((x) => x.id === d)) lines.push(`  ${idOf(d)} -.-> ${idOf(t.id)}`);
  return lines.join("\n");
}

export function swarmRunToDOT(result: SwarmRunResult): string {
  const lines = ["digraph swarm {", `  graph [rankdir=TB, label="${escDot(result.rootTaskId)}", labelloc=t];`, `  node [shape=box, fontname="Helvetica", fontsize=10];`];
  const color = (t: any) => t.status === "done" ? "darkgreen" : t.status === "failed" ? "red" : t.status === "cancelled" ? "gray" : "black";
  for (const t of result.tasks) lines.push(`  "${escDot(t.id)}" [color=${color(t)}, label="${escDot(`${t.id}\\n${t.kind}: ${short(t.title, 30)}\\n${t.status}${t.verification.verified ? " verified" : ""}\\nagent=${t.assignedAgentId ?? "-"}`)}"];`);
  for (const t of result.tasks) if (t.parentTaskId) lines.push(`  "${escDot(t.parentTaskId)}" -> "${escDot(t.id)}" [label="${escDot(t.kind)}"];`);
  for (const t of result.tasks) for (const d of t.dependencies) if (result.tasks.some((x) => x.id === d)) lines.push(`  "${escDot(d)}" -> "${escDot(t.id)}" [style=dashed, label="dep"];`);
  lines.push("}");
  return lines.join("\n");
}

export function swarmRunToJSON(result: SwarmRunResult): string {
  return JSON.stringify({
    rootTaskId: result.rootTaskId, success: result.success, status: result.status, metrics: result.metrics, usage: result.usage, notes: result.notes,
    agents: result.agents.map((a) => ({ id: a.id, role: a.role, parentAgentId: a.parentAgentId, model: a.model, free: a.free, capabilities: a.capabilities, paidEscalationAllowed: a.paidEscalationAllowed, budget: a.budget, usage: a.usage, status: a.status, tasksCompleted: a.tasksCompleted, tasksFailed: a.tasksFailed, paidCalls: a.paidCalls, depth: a.depth, children: a.children })),
    tasks: result.tasks.map((t) => ({ id: t.id, rootTaskId: t.rootTaskId, parentTaskId: t.parentTaskId, lineage: t.lineage, title: t.title, kind: t.kind, status: t.status, assignedAgentId: t.assignedAgentId, ownerMasterId: t.ownerMasterId, childTaskIds: t.childTaskIds, verification: t.verification, attempts: t.attempts, artifacts: t.artifacts, failureReason: t.failureReason ?? null, budget: t.budget, usage: t.usage })),
    artifacts: result.artifacts.map((a) => ({ hash: a.hash, kind: a.kind, taskId: a.taskId, agentId: a.agentId, verified: a.verified, verificationVerdict: a.verificationVerdict })),
    messageCounts: result.messages.reduce((acc: Record<string, number>, m) => { acc[m.type] = (acc[m.type] ?? 0) + 1; return acc; }, {}),
    trace: result.trace,
  }, null, 2);
}

export function orgSummaryLine(state: OrgState): string {
  const nodes = Object.values(state.nodes);
  const masters = nodes.filter((n) => n.role.endsWith("_MASTER")).length;
  const depth = nodes.length ? Math.max(...nodes.map((n) => n.depth)) : 0;
  return `${state.id}: ${nodes.length} nodes (${masters} masters), depth ${depth}, ${Object.keys(state.tasks).length} tasks, violations ${state.securityViolations}`;
}
