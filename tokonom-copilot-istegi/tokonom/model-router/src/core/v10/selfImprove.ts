/**
 * V10 self-improving research loop + measurement integrity (WP260-WP310).
 * Experiment registry/ablation/regression rejection/shadow tournament/re-evaluation/topology
 * learning/workflow-skill-tool evolution + contamination/verifier-validity/reproducibility audits.
 * Offline deterministic engine; never promotes to production automatically.
 */
import { createHash } from "node:crypto";
import { shingles, jaccard, normalizePrompt } from "./zeroWaste.ts";

export interface ExperimentDefinition {
  id: string;
  hypothesis: string;
  split: "dev" | "validation" | "holdout" | "shadow";
  metrics: string[];
  acceptance: Array<{ metric: string; direction: "higher" | "lower"; minDelta?: number; gate?: number }>;
  seed?: number;
  tags?: string[];
}
export interface ExperimentResult { experimentId: string; at: number; baseline: Record<string, number>; candidate: Record<string, number>; evidenceClass: "measured" | "verified" | "modeled" | "projected" | "engine_test" | "not_measured"; notes?: string }
export interface ExperimentVerdict { experimentId: string; verdict: "ACCEPT" | "REJECT" | "INCONCLUSIVE"; reasons: string[]; deltas: Record<string, number>; experiment?: ExperimentDefinition; result?: ExperimentResult }

export interface AblationPlan { experimentId: string; components: string[]; design: Array<{ ablationId: string; remove: string; keep: string[]; expectedMetric: string }>; notes: string[] }
export function planAblations(def: ExperimentDefinition, components: string[]): AblationPlan {
  return {
    experimentId: def.id, components,
    design: components.map((c) => ({ ablationId: `${def.id}-no-${c}`, remove: c, keep: components.filter((x) => x !== c), expectedMetric: def.metrics[0] ?? "quality" })),
    notes: ["One component removed at a time from the same candidate under the same verifier/split.", "All ablations keep identical task set, seeds, timeouts and cost accounting."],
  };
}

export class ResearchExperimentRegistry {
  private defs = new Map<string, ExperimentDefinition>();
  private results: ExperimentResult[] = [];
  constructor(private now: () => number = Date.now) {}
  declare(def: ExperimentDefinition): ExperimentDefinition {
    if (this.defs.has(def.id)) throw new Error(`experiment already declared: ${def.id}`);
    if (!def.metrics.length || !def.acceptance.length) throw new Error("metrics and acceptance gates required");
    this.defs.set(def.id, def);
    return def;
  }
  record(result: Omit<ExperimentResult, "at">): ExperimentVerdict {
    const def = this.defs.get(result.experimentId);
    if (!def) throw new Error(`unknown experiment: ${result.experimentId}`);
    const full: ExperimentResult = { ...result, at: this.now() };
    this.results.push(full);
    return this.evaluate(full, def);
  }
  evaluate(result: ExperimentResult, def: ExperimentDefinition): ExperimentVerdict {
    if (result.evidenceClass === "not_measured") return { experimentId: def.id, verdict: "INCONCLUSIVE", reasons: ["evidence not measured"], deltas: {}, experiment: def, result };
    if (result.evidenceClass === "engine_test" || result.evidenceClass === "modeled" || result.evidenceClass === "projected") {
      // Engine/model evidence can validate mechanics but not claim real production gains.
      const reasons = [`evidenceClass=${result.evidenceClass}: cannot accept as real-world improvement without measured evidence`];
      return { experimentId: def.id, verdict: "INCONCLUSIVE", reasons, deltas: this.deltas(result), experiment: def, result };
    }
    const deltas = this.deltas(result);
    const reasons: string[] = [];
    let failed = false;
    for (const acc of def.acceptance) {
      const d = deltas[acc.metric];
      if (d === undefined) { reasons.push(`missing metric ${acc.metric}`); failed = true; continue; }
      const signed = acc.direction === "higher" ? d : -d;
      if (acc.minDelta !== undefined && signed < acc.minDelta) { reasons.push(`${acc.metric}: delta ${d} < required ${acc.minDelta}`); failed = true; }
      if (acc.gate !== undefined && (acc.direction === "higher" ? result.candidate[acc.metric] : -result.candidate[acc.metric]) < (acc.direction === "higher" ? acc.gate : -acc.gate)) { reasons.push(`${acc.metric}: candidate ${result.candidate[acc.metric]} misses gate ${acc.gate}`); failed = true; }
    }
    return { experimentId: def.id, verdict: failed ? "REJECT" : "ACCEPT", reasons: failed ? reasons : ["all declared acceptance gates passed on " + result.evidenceClass + " evidence"], deltas, experiment: def, result };
  }
  private deltas(r: ExperimentResult): Record<string, number> {
    const out: Record<string, number> = {};
    for (const k of Object.keys(r.candidate)) if (r.baseline[k] !== undefined) out[k] = Number((r.candidate[k] - r.baseline[k]).toFixed(6));
    return out;
  }
  history(experimentId?: string): ExperimentResult[] { return experimentId ? this.results.filter((r) => r.experimentId === experimentId) : [...this.results]; }
  list(): ExperimentDefinition[] { return Array.from(this.defs.values()); }
  /** Regression rejection: reject challenger if any hard guardrail worsens or primary gate fails. */
  rejectRegressions(champion: Record<string, number>, challenger: Record<string, number>, guardrails: Array<{ metric: string; direction: "higher" | "lower"; maxRegression?: number }>, minimumImprovement?: { metric: string; minDelta: number }): { accepted: boolean; reasons: string[] } {
    const reasons: string[] = [];
    for (const g of guardrails) {
      if (champion[g.metric] === undefined || challenger[g.metric] === undefined) { reasons.push(`missing guardrail metric ${g.metric}`); continue; }
      const reg = g.direction === "higher" ? champion[g.metric] - challenger[g.metric] : challenger[g.metric] - champion[g.metric];
      if (reg > (g.maxRegression ?? 0) + 1e-9) reasons.push(`guardrail ${g.metric} regressed by ${reg}`);
    }
    if (minimumImprovement) {
      const gain = challenger[minimumImprovement.metric] - champion[minimumImprovement.metric];
      if (gain < minimumImprovement.minDelta) reasons.push(`${minimumImprovement.metric} improvement ${gain} < required ${minimumImprovement.minDelta}`);
    }
    return { accepted: reasons.length === 0, reasons: reasons.length ? reasons : ["no regression; improvement gate met"] };
  }
}

export interface ShadowChallenger { id: string; description: string; registeredAt: number; runs: Array<{ taskId: string; solved: boolean; costUsd: number; latencyMs: number; verified: boolean }>; status: "shadow" | "eligible" | "rejected" | "promoted" }
/** Shadow tournament: challengers never affect live routing; promotion requires explicit approval. */
export class ShadowTournament {
  private challengers = new Map<string, ShadowChallenger>();
  constructor(private now: () => number = Date.now) {}
  register(id: string, description: string): ShadowChallenger {
    if (this.challengers.has(id)) throw new Error(`challenger exists: ${id}`);
    const c: ShadowChallenger = { id, description, registeredAt: this.now(), runs: [], status: "shadow" };
    this.challengers.set(id, c);
    return c;
  }
  observe(id: string, run: ShadowChallenger["runs"][number]): void {
    const c = this.challengers.get(id);
    if (!c) throw new Error(`unknown challenger: ${id}`);
    c.runs.push(run);
  }
  summarize(): Array<{ id: string; runs: number; passRate: number; avgCostUsd: number; avgLatencyMs: number; verifiedRate: number; status: string }> {
    return Array.from(this.challengers.values()).map((c) => ({
      id: c.id, runs: c.runs.length,
      passRate: c.runs.length ? Number((c.runs.filter((r) => r.solved && r.verified).length / c.runs.length).toFixed(4)) : 0,
      avgCostUsd: c.runs.length ? Number((c.runs.reduce((a, r) => a + r.costUsd, 0) / c.runs.length).toFixed(6)) : 0,
      avgLatencyMs: c.runs.length ? Math.round(c.runs.reduce((a, r) => a + r.latencyMs, 0) / c.runs.length) : 0,
      verifiedRate: c.runs.length ? Number((c.runs.filter((r) => r.verified).length / c.runs.length).toFixed(4)) : 0,
      status: c.status,
    }));
  }
  /** Champion comparison; marks eligible/rejected but never promotes without explicit approval. */
  compare(champion: { passRate: number; avgCostUsd: number; avgLatencyMs: number }, opts: { minRuns?: number; minPassGain?: number; maxCostIncreasePct?: number; explicitApproval?: boolean } = {}): { verdicts: Array<{ id: string; verdict: string; reasons: string[] }>; productionChanged: false } {
    const minRuns = opts.minRuns ?? 20;
    const verdicts: Array<{ id: string; verdict: string; reasons: string[] }> = [];
    for (const c of this.challengers.values()) {
      const s = this.summarize().find((x) => x.id === c.id)!;
      const reasons: string[] = [];
      if (s.runs < minRuns) reasons.push(`insufficient runs (${s.runs}/${minRuns})`);
      if (s.passRate < champion.passRate + (opts.minPassGain ?? 0)) reasons.push(`passRate ${s.passRate} below champion ${champion.passRate}+${opts.minPassGain ?? 0}`);
      const costInc = champion.avgCostUsd > 0 ? (s.avgCostUsd - champion.avgCostUsd) / champion.avgCostUsd : (s.avgCostUsd > 0 ? Infinity : 0);
      if (costInc > (opts.maxCostIncreasePct ?? 0) / 100) reasons.push(`avg cost increased ${(costInc * 100).toFixed(1)}%`);
      if (reasons.length) { c.status = "rejected"; verdicts.push({ id: c.id, verdict: "REJECT", reasons }); }
      else {
        c.status = "eligible";
        reasons.push(opts.explicitApproval ? "eligible with explicit approval; promotion still manual" : "eligible in shadow; production unchanged pending explicit approval");
        verdicts.push({ id: c.id, verdict: "ELIGIBLE", reasons });
      }
    }
    return { verdicts, productionChanged: false };
  }
}

export interface ModelReevalInput { modelKey: string; previous: { revision?: string; inputUsd?: number; outputUsd?: number; free?: boolean; available?: boolean }; current: { revision?: string; inputUsd?: number; outputUsd?: number; free?: boolean; available?: boolean }; affectedTasks: Array<{ taskId: string; category: string; previouslySolved: boolean; priorCostUsd: number }>; priorSuccessRate?: number }
export function evaluateModelReevaluation(input: ModelReevalInput): { changed: boolean; triggers: string[]; impactedCategories: string[]; recommendedAction: "revalidate" | "demote_from_default" | "no_action"; estimatedTasksToRecheck: number; notes: string[] } {
  const triggers: string[] = [];
  if ((input.previous.revision ?? "") !== (input.current.revision ?? "")) triggers.push(`revision changed: ${input.previous.revision ?? "unknown"} -> ${input.current.revision ?? "unknown"}`);
  if (input.previous.inputUsd !== input.current.inputUsd || input.previous.outputUsd !== input.current.outputUsd) triggers.push("price changed");
  if (input.previous.free !== input.current.free) triggers.push("free/paid status changed");
  if (input.previous.available !== input.current.available) triggers.push("availability changed");
  const categories = Array.from(new Set(input.affectedTasks.map((t) => t.category))).sort();
  if (!triggers.length) return { changed: false, triggers: ["no revision/price/free/availability change detected"], impactedCategories: [], recommendedAction: "no_action", estimatedTasksToRecheck: 0, notes: ["Re-evaluation skipped: catalog unchanged."] };
  return {
    changed: true, triggers, impactedCategories: categories,
    recommendedAction: !input.current.available ? "demote_from_default" : "revalidate",
    estimatedTasksToRecheck: input.affectedTasks.length,
    notes: ["Do not trust stale success/cost priors after model change.", "Run revalidation on impacted categories before restoring default routing.", "Quota/cost caps still apply."],
  };
}

export interface TopologyRun { topology: string; tasks: number; solved: number; verified: boolean; costUsd: number; latencyMs: number; calls?: number; parallel?: boolean; depth?: number }
/** Learn which organization topology performs best per task family from verified runs (shadow learning). */
export function learnTopology(runs: TopologyRun[]): { ranking: Array<{ topology: string; runs: number; passRate: number; costPerSolvedUsd: number | null; avgLatencyMs: number; score: number }>; best: string | null; sufficientEvidence: boolean } {
  const by = new Map<string, TopologyRun[]>();
  for (const r of runs) by.set(r.topology, [...(by.get(r.topology) ?? []), r]);
  const ranking = Array.from(by.entries()).map(([topology, rs]) => {
    const tasks = rs.reduce((a, r) => a + r.tasks, 0);
    const solved = rs.reduce((a, r) => a + (r.verified ? r.solved : 0), 0);
    const cost = rs.reduce((a, r) => a + r.costUsd, 0);
    const passRate = tasks ? solved / tasks : 0;
    const costPerSolvedUsd = solved ? cost / solved : null;
    const avgLatencyMs = rs.length ? Math.round(rs.reduce((a, r) => a + r.latencyMs, 0) / rs.length) : 0;
    const score = passRate * 100 - (costPerSolvedUsd ?? 0) * 50 - avgLatencyMs / 60000;
    return { topology, runs: rs.length, passRate: Number(passRate.toFixed(4)), costPerSolvedUsd: costPerSolvedUsd === null ? null : Number(costPerSolvedUsd.toFixed(6)), avgLatencyMs, score: Number(score.toFixed(3)) };
  }).sort((a, b) => b.score - a.score);
  const totalTasks = runs.reduce((a, r) => a + r.tasks, 0);
  return { ranking, best: ranking[0]?.topology ?? null, sufficientEvidence: totalTasks >= 20 };
}

export interface EvolutionVersion { id: string; kind: "workflow" | "skill" | "tool"; version: number; parent?: string; score: number; verified: boolean; status: "champion" | "challenger" | "archived" }
/** Versioned evolution with champion retention and rollback; promotion requires verified evidence + manual approval. */
export class EvolutionRegistry {
  private versions = new Map<string, EvolutionVersion>();
  register(v: Omit<EvolutionVersion, "status">): EvolutionVersion {
    if (this.versions.has(v.id)) throw new Error(`version exists: ${v.id}`);
    const rec: EvolutionVersion = { ...v, status: v.parent ? "challenger" : "champion" };
    this.versions.set(v.id, rec);
    return rec;
  }
  champion(kind: EvolutionVersion["kind"]): EvolutionVersion | null {
    return Array.from(this.versions.values()).filter((v) => v.kind === kind && v.status === "champion").sort((a, b) => b.version - a.version)[0] ?? null;
  }
  evaluateChallenger(id: string, opts: { explicitApproval: boolean }): { promoted: boolean; reason: string; champion: string | null } {
    const v = this.versions.get(id);
    if (!v) throw new Error(`unknown version: ${id}`);
    const champ = v.parent ? this.versions.get(v.parent) ?? this.champion(v.kind) : this.champion(v.kind);
    if (!v.verified) return { promoted: false, reason: "challenger lacks verified evidence", champion: champ?.id ?? null };
    if (!opts.explicitApproval) return { promoted: false, reason: "manual approval required for promotion (production unchanged)", champion: champ?.id ?? null };
    if (champ && v.score < champ.score) return { promoted: false, reason: `score ${v.score} < champion ${champ.score}`, champion: champ.id };
    if (champ) champ.status = "archived";
    v.status = "champion";
    return { promoted: true, reason: "promoted with verified evidence and explicit approval", champion: v.id };
  }
  rollback(id: string, reason: string): { rolledBack: boolean; champion: string | null; reason: string } {
    const v = this.versions.get(id);
    if (!v) throw new Error(`unknown version: ${id}`);
    const prev = v.parent ? this.versions.get(v.parent) : Array.from(this.versions.values()).filter((x) => x.kind === v.kind && x.version < v.version && x.status === "archived").sort((a, b) => b.version - a.version)[0];
    if (!prev) return { rolledBack: false, champion: this.champion(v.kind)?.id ?? null, reason: "no previous version to restore" };
    if (v.status === "champion") v.status = "archived";
    prev.status = "champion";
    return { rolledBack: true, champion: prev.id, reason };
  }
  list(): EvolutionVersion[] { return Array.from(this.versions.values()); }
}

export interface HoldoutTaskLike { id: string; prompt: string; family?: string; verifierKind?: string; initialFail?: boolean; referencePass?: boolean; hash?: string }
export interface IntegrityAuditResult { pass: boolean; checks: Array<{ name: string; pass: boolean; detail: string }>; contaminationFindings: Array<{ taskId: string; matched: string; similarity: number }>; verifierSummary: Record<string, { total: number; valid: number; invalid: number }>; notes: string[] }

export class IntegrityAuditor {
  /** Check new holdout tasks for contamination against previously seen/training prompts. */
  static checkContamination(holdout: HoldoutTaskLike[], seen: Array<{ id: string; prompt: string; hash?: string }>, threshold = 0.85): { findings: Array<{ taskId: string; matched: string; similarity: number }>; pass: boolean; checked: number } {
    const seenShingles = seen.map((s) => ({ id: s.id, hash: s.hash ?? createHash("sha256").update(normalizePrompt(s.prompt)).digest("hex"), set: shingles(s.prompt) }));
    const findings: Array<{ taskId: string; matched: string; similarity: number }> = [];
    for (const t of holdout) {
      const h = t.hash ?? createHash("sha256").update(normalizePrompt(t.prompt)).digest("hex");
      const qs = shingles(t.prompt);
      for (const s of seenShingles) {
        if (h === s.hash) { findings.push({ taskId: t.id, matched: s.id, similarity: 1 }); continue; }
        const sim = jaccard(qs, s.set);
        if (sim >= threshold) findings.push({ taskId: t.id, matched: s.id, similarity: Number(sim.toFixed(4)) });
      }
    }
    return { findings, pass: findings.length === 0, checked: holdout.length };
  }
  /** Verify holdout validity by verifier kind; C++ static-policy is explicitly separate from runtime semantics. */
  static summarizeVerifierValidity(tasks: HoldoutTaskLike[], validation: Array<{ taskId: string; valid: boolean }>): { pass: boolean; summary: Record<string, { total: number; valid: number; invalid: number }>; runtimeSemanticsNotMeasured: string[] } {
    const summary: Record<string, { total: number; valid: number; invalid: number }> = {};
    const valMap = new Map(validation.map((v) => [v.taskId, v.valid]));
    const runtimeNotMeasured: string[] = [];
    for (const t of tasks) {
      const kind = t.verifierKind ?? "unknown";
      summary[kind] ??= { total: 0, valid: 0, invalid: 0 };
      summary[kind].total++;
      if (valMap.get(t.id) === true) summary[kind].valid++; else summary[kind].invalid++;
      if (kind === "static-cpp") runtimeNotMeasured.push(t.id);
    }
    const invalid = Object.values(summary).reduce((a, s) => a + s.invalid, 0);
    return { pass: invalid === 0, summary, runtimeSemanticsNotMeasured: runtimeNotMeasured };
  }
  /** Measurement integrity: required evidence labels must be separated and unmeasured gates not claimed. */
  static auditMeasurementLabels(labels: { measured?: boolean; listPriceProxy?: boolean; modeled?: boolean; projected?: boolean; realAllowanceGate?: string; notes?: string }): { pass: boolean; reasons: string[] } {
    const reasons: string[] = [];
    if (labels.realAllowanceGate && !["PASS", "FAIL", "NOT_MEASURED"].includes(labels.realAllowanceGate)) reasons.push("invalid realAllowanceGate label");
    if (labels.measured === true && labels.listPriceProxy === false && labels.notes === undefined) reasons.push("measured claims require explicit notes/evidence");
    if (labels.realAllowanceGate === "PASS" && labels.measured !== true) reasons.push("cannot claim real allowance PASS without measured evidence");
    return { pass: reasons.length === 0, reasons };
  }
  static reproducibilityManifest(input: { tasks: HoldoutTaskLike[]; configs: Record<string, unknown>; codeVersion?: string }): { hash: string; taskHashes: Record<string, string>; configHashes: Record<string, string>; generatedAt: number } {
    const taskHashes: Record<string, string> = {};
    const h = createHash("sha256");
    for (const t of [...input.tasks].sort((a, b) => a.id.localeCompare(b.id))) {
      const th = t.hash ?? createHash("sha256").update(`${t.id}\n${t.prompt}`).digest("hex");
      taskHashes[t.id] = th;
      h.update(t.id); h.update(th);
    }
    const configHashes: Record<string, string> = {};
    for (const k of Object.keys(input.configs).sort()) {
      const ch = createHash("sha256").update(JSON.stringify(input.configs[k])).digest("hex");
      configHashes[k] = ch;
      h.update(k); h.update(ch);
    }
    if (input.codeVersion) h.update(input.codeVersion);
    return { hash: h.digest("hex"), taskHashes, configHashes, generatedAt: Date.now() };
  }
}
