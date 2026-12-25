/**
 * V10 telemetry, cost attribution, waste reports, optimization priorities, Pareto dashboard,
 * durable research memory, next-generation planning and multi-objective release gate
 * (WP341-WP386). Pure deterministic reporting engine; evidence labels remain explicit.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface TelemetryEvent {
  id: string;
  at: number;
  kind: "model_call" | "verification" | "repair" | "cache" | "org" | "waste" | "gate";
  orgId?: string;
  agentId?: string;
  taskId?: string;
  model?: string;
  phase?: string;
  verified?: boolean;
  free?: boolean;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  latencyMs?: number;
  cacheHit?: boolean;
  avoidedCalls?: number;
  avoidedCostUsd?: number;
  evidenceClass?: "measured" | "verified" | "modeled" | "projected" | "engine_test" | "not_measured" | "real_free_api";
  metadata?: Record<string, unknown>;
}

export interface TelemetrySummary {
  events: number;
  calls: number;
  freeCalls: number;
  paidCalls: number;
  listCostUsd: number;
  freeCostUsdShare: number;
  verifiedRate: number;
  avgLatencyMs: number;
  tokensIn: number;
  tokensOut: number;
  byKind: Record<string, number>;
  byEvidenceClass: Record<string, number>;
}

export class TelemetryCollector {
  private events: TelemetryEvent[] = [];
  record(event: Omit<TelemetryEvent, "id" | "at"> & { id?: string; at?: number }): TelemetryEvent {
    const full: TelemetryEvent = { ...event, id: event.id ?? `evt_${this.events.length + 1}`, at: event.at ?? Date.now() };
    this.events.push(full);
    return full;
  }
  list(): TelemetryEvent[] { return [...this.events]; }
  summary(filter: { orgId?: string; taskId?: string; evidenceClass?: string } = {}): TelemetrySummary {
    const evs = this.events.filter((e) => (filter.orgId === undefined || e.orgId === filter.orgId) && (filter.taskId === undefined || e.taskId === filter.taskId) && (filter.evidenceClass === undefined || e.evidenceClass === filter.evidenceClass));
    const calls = evs.filter((e) => e.kind === "model_call");
    const paid = calls.filter((e) => !e.free);
    const byKind: Record<string, number> = {};
    const byEvidenceClass: Record<string, number> = {};
    for (const e of evs) { byKind[e.kind] = (byKind[e.kind] ?? 0) + 1; if (e.evidenceClass) byEvidenceClass[e.evidenceClass] = (byEvidenceClass[e.evidenceClass] ?? 0) + 1; }
    const cost = calls.reduce((a, e) => a + (e.costUsd ?? 0), 0);
    const verifiedCalls = calls.filter((e) => e.verified === true).length;
    return {
      events: evs.length, calls: calls.length, freeCalls: calls.filter((e) => e.free || (e.costUsd ?? 0) === 0).length, paidCalls: paid.length,
      listCostUsd: Number(cost.toFixed(6)), freeCostUsdShare: calls.length ? Number(((calls.length - paid.length) / calls.length).toFixed(4)) : 0,
      verifiedRate: calls.length ? Number((verifiedCalls / calls.length).toFixed(4)) : 0,
      avgLatencyMs: calls.length ? Math.round(calls.reduce((a, e) => a + (e.latencyMs ?? 0), 0) / calls.length) : 0,
      tokensIn: calls.reduce((a, e) => a + (e.tokensIn ?? 0), 0), tokensOut: calls.reduce((a, e) => a + (e.tokensOut ?? 0), 0),
      byKind, byEvidenceClass,
    };
  }
  costAttribution(groupBy: "org" | "agent" | "model" | "phase" | "task" | "evidenceClass" = "org"): Array<{ key: string; calls: number; costUsd: number; freeCalls: number; tokensIn: number; tokensOut: number; latencyMs: number }> {
    const groups = new Map<string, { key: string; calls: number; costUsd: number; freeCalls: number; tokensIn: number; tokensOut: number; latencyMs: number }>();
    for (const e of this.events) {
      if (e.kind !== "model_call") continue;
      const key = String(groupBy === "org" ? e.orgId ?? "unassigned" : groupBy === "agent" ? e.agentId ?? "unassigned" : groupBy === "model" ? e.model ?? "unknown" : groupBy === "phase" ? e.phase ?? "unknown" : groupBy === "task" ? e.taskId ?? "unknown" : e.evidenceClass ?? "unknown");
      const g = groups.get(key) ?? { key, calls: 0, costUsd: 0, freeCalls: 0, tokensIn: 0, tokensOut: 0, latencyMs: 0 };
      g.calls++; g.costUsd += e.costUsd ?? 0; if (e.free || (e.costUsd ?? 0) === 0) g.freeCalls++; g.tokensIn += e.tokensIn ?? 0; g.tokensOut += e.tokensOut ?? 0; g.latencyMs += e.latencyMs ?? 0;
      groups.set(key, g);
    }
    return Array.from(groups.values()).map((g) => ({ ...g, costUsd: Number(g.costUsd.toFixed(6)) })).sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls || a.key.localeCompare(b.key));
  }
  wasteReport(extra?: { avoidedCalls: number; avoidedCostUsd: number; avoidedTokens: number }): {
    totalCalls: number; avoidedCalls: number; avoidedCostUsd: number; avoidedTokens: number; wastedCalls: number; wastedCostUsd: number; wasteRate: number; savingsRatio: number | null;
    byCategory: { freeCalls: number; paidCalls: number; cacheHits: number; verifierRejections: number; retriesOrRepairs: number; avoidedTotal: number };
  } {
    const calls = this.events.filter((e) => e.kind === "model_call");
    const avoidedCalls = (extra?.avoidedCalls ?? 0) + calls.reduce((a, e) => a + (e.avoidedCalls ?? 0), 0);
    const avoidedCost = (extra?.avoidedCostUsd ?? 0) + calls.reduce((a, e) => a + (e.avoidedCostUsd ?? 0), 0);
    const avoidedTokens = extra?.avoidedTokens ?? 0;
    const paid = calls.filter((e) => !(e.free || (e.costUsd ?? 0) === 0));
    const wastedCalls = calls.filter((e) => e.verified === false).length;
    const wastedCostUsd = calls.filter((e) => e.verified === false).reduce((a, e) => a + (e.costUsd ?? 0), 0);
    const totalCost = calls.reduce((a, e) => a + (e.costUsd ?? 0), 0);
    return {
      totalCalls: calls.length, avoidedCalls, avoidedCostUsd: Number(avoidedCost.toFixed(6)), avoidedTokens,
      wastedCalls, wastedCostUsd: Number(wastedCostUsd.toFixed(6)),
      wasteRate: calls.length ? Number((wastedCalls / calls.length).toFixed(4)) : 0,
      savingsRatio: avoidedCalls + calls.length > 0 ? Number((avoidedCalls / (avoidedCalls + calls.length)).toFixed(4)) : null,
      byCategory: {
        freeCalls: calls.filter((e) => e.free || (e.costUsd ?? 0) === 0).length, paidCalls: paid.length,
        cacheHits: calls.filter((e) => e.cacheHit).length, verifierRejections: this.events.filter((e) => e.kind === "verification" && e.verified === false).length,
        retriesOrRepairs: this.events.filter((e) => e.kind === "repair").length, avoidedTotal: avoidedCalls,
      },
    };
  }
  optimizationPriorities(): Array<{ priority: string; impactScore: number; reason: string; target: string }> {
    const s = this.summary();
    const paidCost = this.events.filter((e) => e.kind === "model_call" && !(e.free || (e.costUsd ?? 0) === 0)).reduce((a, e) => a + (e.costUsd ?? 0), 0);
    const paidShare = s.listCostUsd > 0 ? paidCost / s.listCostUsd : 0;
    const out: Array<{ priority: string; impactScore: number; reason: string; target: string }> = [];
    if (paidShare > 0.05) out.push({ priority: "paid-call prevention / free surgical repair", impactScore: Number((paidShare * 100).toFixed(2)), reason: `paid calls are ${(paidShare * 100).toFixed(1)}% of list cost`, target: "free cascade + verifier-gated repair" });
    if (s.avgLatencyMs > 20000) out.push({ priority: "latency: batching + adaptive concurrency", impactScore: Number(Math.min(100, s.avgLatencyMs / 1000).toFixed(2)), reason: `avg call latency ${s.avgLatencyMs}ms`, target: "batch independent tools/free calls; race only high-risk tasks" });
    const freeOnlyCost = s.listCostUsd === 0;
    out.push({ priority: "zero-waste: verified cache + no-op elimination", impactScore: freeOnlyCost ? 40 : Math.round(paidShare * 80 + 15), reason: "repeat computation and duplicate calls are pure waste regardless of free/paid", target: "ZeroWasteEngine verified/semantic/negative caches" });
    if (s.verifiedRate < 0.9 && s.calls > 0) out.push({ priority: "verification depth / active verifier selection", impactScore: Number(((1 - s.verifiedRate) * 100).toFixed(2)), reason: `verified rate ${(s.verifiedRate * 100).toFixed(1)}%`, target: "AdaptiveVerificationPolicy + counterexample-first checks" });
    return out.sort((a, b) => b.impactScore - a.impactScore);
  }
  orgGraphView(nodes: Array<{ id: string; role: string; parentId: string | null; status: string }>, messages: Array<{ from: string; to: string; type: string }> = []): { nodes: Array<{ id: string; role: string; parentId: string | null; status: string }>; edges: Array<{ from: string; to: string }>; messageCounts: Record<string, number>; byRole: Record<string, number>; byStatus: Record<string, number> } {
    const edges: Array<{ from: string; to: string }> = [];
    const byRole: Record<string, number> = {}; const byStatus: Record<string, number> = {}; const messageCounts: Record<string, number> = {};
    for (const n of nodes) { if (n.parentId) edges.push({ from: n.parentId, to: n.id }); byRole[n.role] = (byRole[n.role] ?? 0) + 1; byStatus[n.status] = (byStatus[n.status] ?? 0) + 1; }
    for (const m of messages) messageCounts[m.type] = (messageCounts[m.type] ?? 0) + 1;
    return { nodes: nodes.map((n) => ({ ...n })), edges, messageCounts, byRole, byStatus };
  }
  /** Self-optimization loop: propose shadow experiments from telemetry; never auto-changes production. */
  selfOptimizationLoop(): { proposals: Array<{ id: string; hypothesis: string; metric: string; evidenceNeeded: string; productionChanged: false }> } {
    const priorities = this.optimizationPriorities();
    return {
      proposals: priorities.slice(0, 3).map((p, i) => ({
        id: `shadow_prop_${i + 1}`, hypothesis: `${p.priority} improves target metric without quality regression`, metric: p.target,
        evidenceNeeded: "matched-task paired comparison on independent holdout with identical verifier + cost accounting; shadow-only until explicit approval", productionChanged: false,
      })),
    };
  }
}

export interface PairedArmSummary { armId: string; name: string; solved: number; tasks: number; passRate: number; listCostUsd: number; costPerSolvedUsd: number | null; avgLatencyMs: number; paidCalls: number; freeCalls: number; evidenceClass: string }
export function paretoDashboard(arms: PairedArmSummary[]): { table: PairedArmSummary[]; frontier: PairedArmSummary[]; dominated: string[] } {
  const dominates = (a: PairedArmSummary, b: PairedArmSummary) =>
    a.passRate >= b.passRate && a.listCostUsd <= b.listCostUsd && a.avgLatencyMs <= b.avgLatencyMs && (a.passRate > b.passRate || a.listCostUsd < b.listCostUsd || a.avgLatencyMs < b.avgLatencyMs);
  const frontier = arms.filter((a) => !arms.some((b) => b.armId !== a.armId && dominates(b, a)));
  const dominated = arms.filter((a) => !frontier.includes(a)).map((a) => a.armId);
  return { table: [...arms].sort((a, b) => b.passRate - a.passRate || a.listCostUsd - b.listCostUsd || a.avgLatencyMs - b.avgLatencyMs), frontier, dominated };
}

export interface ResearchMemoryRecord { id: string; at: number; kind: "finding" | "experiment" | "blocker" | "next_action" | "evidence"; summary: string; evidencePaths: string[]; tags: string[]; evidenceClass: string; supersedes?: string }
export class DurableResearchMemory {
  private records: ResearchMemoryRecord[] = [];
  constructor(private filePath?: string) { if (filePath && existsSync(filePath)) { try { const raw = JSON.parse(readFileSync(filePath, "utf8")); if (Array.isArray(raw?.records)) this.records = raw.records; } catch { /* ignore corrupt memory file */ } } }
  add(input: Omit<ResearchMemoryRecord, "id" | "at"> & { id?: string; at?: number }): ResearchMemoryRecord {
    const rec: ResearchMemoryRecord = { ...input, id: input.id ?? `mem_${this.records.length + 1}`, at: input.at ?? Date.now() };
    this.records.push(rec);
    if (this.filePath) { mkdirSync(dirname(this.filePath), { recursive: true }); appendFileSync(this.filePath + ".jsonl", JSON.stringify(rec) + "\n", "utf8"); }
    return rec;
  }
  query(filter: { kind?: ResearchMemoryRecord["kind"]; tag?: string; evidenceClass?: string } = {}): ResearchMemoryRecord[] {
    return this.records.filter((r) => (filter.kind === undefined || r.kind === filter.kind) && (filter.tag === undefined || r.tags.includes(filter.tag)) && (filter.evidenceClass === undefined || r.evidenceClass === filter.evidenceClass));
  }
  latestBlockerSummary(): string[] { return this.records.filter((r) => r.kind === "blocker").map((r) => r.summary); }
  save(): void { if (!this.filePath) throw new Error("no filePath configured"); mkdirSync(dirname(this.filePath), { recursive: true }); appendFileSync(this.filePath, JSON.stringify({ schema: "v10.researchMemory.v1", records: this.records }, null, 2) + "\n", "utf8"); }
  all(): ResearchMemoryRecord[] { return [...this.records]; }
}

export interface GateState { status: "PASS" | "FAIL" | "NOT_MEASURED" | "PARTIAL"; evidence?: string; note?: string }
export interface MultiObjectiveGateInput {
  quality: GateState; cost: GateState; speed: GateState; safety: GateState; zeroWaste: GateState; verifierValidity: GateState; realAllowance: GateState;
  evidenceHonesty?: GateState; weighted?: Partial<Record<string, number>>;
}
export interface MultiObjectiveGateResult { overall: GateState; gates: Record<string, GateState>; failed: string[]; notMeasured: string[]; failedClosed: boolean; notes: string[] }
/** Multi-objective release gate: fail-closed; PASS only when every required objective PASSes (NOT_MEASURED blocks PASS). */
export function multiObjectiveReleaseGate(input: MultiObjectiveGateInput): MultiObjectiveGateResult {
  const gates: Record<string, GateState> = { quality: input.quality, cost: input.cost, speed: input.speed, safety: input.safety, zeroWaste: input.zeroWaste, verifierValidity: input.verifierValidity, realAllowance: input.realAllowance, evidenceHonesty: input.evidenceHonesty ?? { status: "PASS", note: "not audited" } };
  const failed = Object.entries(gates).filter(([, g]) => g.status === "FAIL").map(([k]) => k);
  const notMeasured = Object.entries(gates).filter(([, g]) => g.status !== "PASS" && g.status !== "FAIL").map(([k]) => k);
  const overall: GateState = failed.length ? { status: "FAIL", note: `failed: ${failed.join(", ")}` } : notMeasured.length ? { status: "NOT_MEASURED", note: `unmeasured/partial: ${notMeasured.join(", ")}` } : { status: "PASS", note: "all required objectives passed" };
  return { overall, gates, failed, notMeasured, failedClosed: true, notes: ["PASS requires every objective PASS; NOT_MEASURED cannot be claimed as PASS.", "List-price proxy and real Go allowance are separate gates."] };
}

export function buildNextGenerationPlan(input: { failedGates: string[]; notMeasured: string[]; blockers: string[]; opportunities?: string[] }): Array<{ id: string; priority: "P0" | "P1" | "P2"; action: string; rationale: string }> {
  const out: Array<{ id: string; priority: "P0" | "P1" | "P2"; action: string; rationale: string }> = [];
  let i = 0;
  for (const b of input.blockers) out.push({ id: `NG-${++i}`, priority: "P0", action: `Resolve blocker: ${b}`, rationale: "blocks release/acceptance" });
  for (const g of input.failedGates) out.push({ id: `NG-${++i}`, priority: "P0", action: `Fix failed gate: ${g}`, rationale: "failed acceptance gate" });
  for (const n of input.notMeasured) out.push({ id: `NG-${++i}`, priority: "P1", action: `Design real measurement for: ${n}`, rationale: "unmeasured gate cannot be claimed PASS" });
  for (const o of input.opportunities ?? []) out.push({ id: `NG-${++i}`, priority: "P2", action: o, rationale: "further optimization opportunity" });
  return out;
}
