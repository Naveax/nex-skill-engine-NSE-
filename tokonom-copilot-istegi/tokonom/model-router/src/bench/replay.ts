import type { RouterStore } from "../core/store.ts";
import { RouterStore as StoreClass } from "../core/store.ts";
import { getGlobalSettings, defaultMasterRef } from "../core/settings.ts";
import { decide, defaultProfile, chooseVariant, eligibilityRejectReason, priorScoreFor, transitionCostUsdFor, scoreCandidate } from "../core/router.ts";
import { seedPriors } from "../core/priors.ts";
import { effectiveCostProxy } from "../core/quota.ts";
import { formatModelSpec, round } from "../core/util.ts";
import type { ModelEntry, ModelRef, TaskProfile } from "../core/types.ts";
import { loadTasks, type TaskSpec } from "./tasks.ts";

export const REPLAY_STRATEGIES = [
  "static-deepseek",
  "static-free-first",
  "static-cheapest",
  "static-tier",
  "adaptive",
  "cascade",
  "complementarity",
  "combined",
] as const;
export const EXTENDED_REPLAY_STRATEGIES = [
  "deepseek-dynamic",
  "muse-fixed",
  "muse-dynamic",
  "muse-free-worker",
  "muse-economy-worker",
  "muse-deepseek-specialist",
  "subq-free-worker",
  "subq-paid-specialist",
  "free-dynamic",
  "joint-effort",
  "step-level",
  "final-combined",
] as const;
export const ALL_REPLAY_STRATEGIES = [...REPLAY_STRATEGIES, ...EXTENDED_REPLAY_STRATEGIES] as const;
export type ReplayStrategyName = (typeof ALL_REPLAY_STRATEGIES)[number];

/**
 * Strategy semantics (all evaluated on the holdout split with training data from dev only):
 * - static-deepseek:     DeepSeek V4.1 Flash (default master, difficulty-mapped variant), single attempt.
 * - static-free-first:   best free eligible model by prior, single attempt.
 * - static-cheapest:     cheapest eligible model by effective cost proxy, single attempt.
 * - static-tier:         cheapest for D<=1, DeepSeek default otherwise, single attempt.
 * - adaptive:            learned router (dev-trained) first choice, single attempt, NO recovery.
 * - cascade:             DeepSeek first; on failure cheapest untried eligible model (up to 3 attempts).
 * - complementarity:     DeepSeek first; on failure router re-decides conditioned on all failed models.
 * - combined:            adaptive first choice + complementarity recovery (up to 3 attempts).
 */
const RECOVERY_STRATEGIES = new Set<ReplayStrategyName>([
  "cascade", "complementarity", "combined",
  "muse-free-worker", "muse-economy-worker", "muse-deepseek-specialist",
  "subq-free-worker", "subq-paid-specialist", "final-combined",
]);
const MAX_ATTEMPTS = 3;

export interface AblationRow {
  mechanism: string;
  off: string;
  on: string;
  status: "measured" | "not_measured";
  deltaPassAt1: number | null;
  deltaPassAt3: number | null;
  deltaCostPerSuccessUsd: number | null;
  note: string;
}

export function buildStrategyAblations(report: ReplayReport): AblationRow[] {
  const s = (name: string) => report.strategies.find((x) => x.strategy === name);
  const diff = (a: number | null | undefined, b: number | null | undefined) => (a === null || a === undefined || b === null || b === undefined ? null : round(b - a, 4));
  const row = (mechanism: string, off: string, on: string, status: AblationRow["status"], note: string): AblationRow => {
    const a = s(off), b = s(on);
    const d1 = diff(a?.passAt1Rate ?? null, b?.passAt1Rate ?? null);
    const d3 = diff(a?.passAt3Rate ?? null, b?.passAt3Rate ?? null);
    const dc = diff(a?.allowancePerSuccessUsd ?? null, b?.allowancePerSuccessUsd ?? null);
    return { mechanism, off, on, status, deltaPassAt1: status === "measured" ? d1 : null, deltaPassAt3: status === "measured" ? d3 : null, deltaCostPerSuccessUsd: status === "measured" ? dc : null, note };
  };
  return [
    row("dynamic-master", "static-deepseek", "adaptive", "measured", "fixed DeepSeek master vs dev-learned adaptive master"),
    row("dynamic-reasoning (Muse)", "muse-fixed", "muse-dynamic", "measured", "difficulty-mapped Muse variant vs joint model-effort variant selection"),
    row("dynamic-reasoning (DeepSeek)", "static-deepseek", "deepseek-dynamic", "measured", "fixed difficulty-mapped vs dev-evidence variant selection"),
    row("model-complementarity", "cascade", "complementarity", "measured", "cheapest fallback vs conditional-recovery router"),
    row("free-worker", "muse-fixed", "muse-free-worker", "measured", "Muse single-shot vs Muse master + free worker recovery"),
    row("paid-specialist", "muse-fixed", "muse-deepseek-specialist", "measured", "Muse single-shot vs Muse + DeepSeek specialist recovery"),
    row("dynamic-free-routing", "static-free-first", "free-dynamic", "measured", "prior-best free model vs joint free model-effort choice"),
    row("joint-model-effort", "static-deepseek", "joint-effort", "measured", "DeepSeek fixed baseline vs joint model+effort router"),
    row("final-combined", "joint-effort", "final-combined", "measured", "joint model-effort first choice + complementarity recovery"),
    row("step-level-routing", "static-deepseek", "step-level", "not_measured", "task-level outcome matrix has no per-step phase outcomes; NOT MEASURED (live trajectory telemetry only)"),
    row("context-compression", "muse-fixed", "muse-fixed", "not_measured", "offline replay does not store compressed/uncompressed prompt variants; NOT MEASURED"),
    row("cache-aware-routing", "muse-fixed", "muse-fixed", "not_measured", "provider cache internals are not exposed; replay reports cache-invalidation proxy only; NOT MEASURED"),
  ];
}

export type ReplaySplit = "dev" | "validation" | "holdout";

export interface StrategyResult {
  strategy: string;
  tasks: number;
  covered: number;
  /** Number of covered tasks whose first attempt was verified successful. */
  passAt1: number;
  /** Number of covered tasks verified successful within at most 2 attempts (cumulative). */
  passAt2: number;
  /** Number of covered tasks verified successful within at most 3 attempts (cumulative); equals passWithRecovery for recovery strategies and passAt1 for single-shot strategies. */
  passAt3: number;
  passAt1Rate: number | null;
  passAt2Rate: number | null;
  passAt3Rate: number | null;
  passWithRecovery: number;
  passWithRecoveryRate: number | null;
  /** Verified completion rate over covered tasks (= pass@3 rate): how often the router+recovery actually delivered. */
  realizedRouterAccuracy: number | null;
  /** Verified completion over ALL eval tasks (uncovered tasks count as not completed). */
  verifiedCompletionRate: number | null;
  /** passAt3 / tasks solvable by at least one evaluated model. */
  oracleUtilization: number | null;
  /** Share of oracle-solvable tasks where the FIRST choice model was capable (solved it). */
  modelRecall: number | null;
  /** Oracle-solvable tasks where the first choice failed. */
  selectionErrors: number;
  oracleAvailable: number;
  /** Measured average cost per covered task (free models = $0). */
  avgCostUsd: number | null;
  /** Measured cost / verified successes. */
  allowancePerSuccessUsd: number | null;
  /** Measured attempts / covered tasks. */
  retryAmplification: number | null;
  attemptsTotal: number;
  /** Covered tasks where a second/third attempt was actually executed. */
  recoveryAttempts: number;
  recoverySuccess: number;
  /** The deterministic router adds zero LLM tokens (offline replay; no LLM judge/router). */
  routerOverheadTokens: number;
  /** Offline replay overhead in ms is not the live plugin latency; see diagnostics.routerOverheadMsAvg. */
  routerOverheadMs: number;
  /** Estimated one-off cache/context re-send cost of model switches during recovery (price proxy). */
  cacheInvalidationOverheadUsd: number;
  /** Tokens re-sent across model switches during recovery (context transfer). */
  contextTransferOverheadTokens: number;
  avgCostWithOverheadUsd: number | null;
}

export interface ReplayStrategyCell {
  chosen: string;
  /** Verified success of the first attempt (null = no outcome observed for this strategy/task). */
  firstSuccess: boolean | null;
  /** Verified success within the strategy's attempts (<=3). */
  success: boolean | null;
  attempts: string[];
  recovery?: string;
  recoverySuccess?: boolean | null;
  /** Measured cost of all attempts in USD. */
  costUsd: number;
}

export interface ReplayTaskRow {
  taskId: string;
  category: string;
  difficulty: number;
  oracleCorrect: boolean;
  oracleCostUsd: number | null;
  strategies: Record<string, ReplayStrategyCell>;
}

export interface SingleModelDiagnostic {
  model: string;
  /** Model-level: solved if any variant run solved the task. */
  accuracy: number;
  covered: number;
  solved: number;
  avgCostUsd: number | null;
  allowancePerSuccessUsd: number | null;
}

export interface StrategyDiagnostics {
  oracleAccuracy: number;
  oracleCostPerTaskUsd: number | null;
  bestSingle: { model: string; accuracy: number; covered: number } | null;
  uniqueSolves: Array<{ model: string; unique: number; solved: number; covered: number }>;
  loneCorrectTasks: number;
  oracleTasks: number;
  totalTasks: number;
  meanErrorCorrelation: number | null;
  /** Pairwise phi correlation of success indicators (identical to failure-indicator phi for binary outcomes) on shared tasks. */
  pairErrorCorrelations: Array<{ a: string; b: string; phi: number; n: number }>;
  /** Proxy: agent exited 0 without transport errors/timeout, but hidden verifier failed. */
  falseAcceptanceRate: number | null;
  /** Proxy: hidden verifier passed, but the agent did not exit cleanly. */
  falseRejectionRate: number | null;
  selfClaimEvaluated: { selfClaims: number; verifiedPasses: number };
  verifierMode: string;
  routerOverheadMsAvg: number | null;
  decisionsMeasured: number;
  singleModels: SingleModelDiagnostic[];
}

export interface ParetoPoint {
  name: string;
  kind: "strategy" | "model";
  accuracy: number;
  costUsd: number;
  /** Eval tasks for which this point has an observed outcome (accuracy is over covered tasks only). */
  covered: number;
  tasks: number;
}

export interface ReplayReport {
  split: ReplaySplit;
  /** When set, only models from this provider are eligible (simulates live same-provider session routing). */
  providerID: string | null;
  devRuns: number;
  holdoutRuns: number;
  tasks: number;
  strategies: StrategyResult[];
  diagnostics: StrategyDiagnostics;
  pareto: { frontier: ParetoPoint[]; dominated: ParetoPoint[] };
  commonTasks: number;
  common: Array<Pick<StrategyResult, "strategy" | "passAt1Rate" | "passAt3Rate" | "passWithRecoveryRate" | "avgCostUsd">>;
  rows: ReplayTaskRow[];
  notes: string[];
  ablations?: AblationRow[];
}

interface Outcome {
  success: boolean;
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

interface AttemptRecord {
  key: string;
  ref: ModelRef;
  success: boolean;
  costUsd: number;
  tokens: number;
}

function keyOf(providerID: string, modelID: string, variant?: string): string {
  return `${providerID}/${modelID}${variant ? "#" + variant : ""}`;
}

function totalTokens(t: Outcome["tokens"]): number {
  return Number(t.input ?? 0) + Number(t.output ?? 0) + Number(t.cacheRead ?? 0) + Number(t.cacheWrite ?? 0);
}

function parseMeta(raw: any): any {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function replayStrategies(store: RouterStore, opts: { tasksDir?: string; split?: ReplaySplit; providerID?: string | null; extended?: boolean } = {}): Promise<ReplayReport> {
  const settings = getGlobalSettings(store);
  const strategies: readonly ReplayStrategyName[] = opts.extended ? ALL_REPLAY_STRATEGIES : REPLAY_STRATEGIES;
  const evalSplit: ReplaySplit = opts.split ?? "holdout";
  const trainSplit = "dev";
  const scopeProvider = opts.providerID ?? null;
  const tasks = (await loadTasks(opts.tasksDir)).filter((t) => t.split === evalSplit);
  const devRows = store.listRuns({ verified: true, split: trainSplit });
  const evalRows = store.listRuns({ verified: true, split: evalSplit });
  const notes: string[] = [];
  notes.push("step-level routing is not measured here: the task-level outcome matrix cannot observe per-step phase switches (see mr explain / live step telemetry).");
  if (scopeProvider) notes.push(`provider scope: only ${scopeProvider} models are eligible (simulates live OpenCode 2.6.6 same-provider session routing; cross-provider models are unreachable without a new session). Default-master strategies still start from the configured master; use the master's provider (opencode-go) for live-representative results.`);
  notes.push("train=dev only; validation is for tuning; holdout is the final test. Holdout runs never enter the adaptive training store.");
  notes.push("pass@k here means verified success within at most k sequential attempts (cumulative pass^k); single-shot baselines have pass@2 = pass@3 = pass@1.");
  notes.push("routerOverheadTokens=0 and routerOverheadMs=0 are replay properties (deterministic in-process scoring, no LLM calls); diagnostics.routerOverheadMsAvg reports live recorded decision latency.");
  if (!tasks.length) notes.push(`No tasks with split=${evalSplit} found in tasks dir.`);
  if (!devRows.length) notes.push("No verified dev runs: adaptive routing in this replay is prior-only.");
  if (!evalRows.length) notes.push(`No verified ${evalSplit} runs: every strategy is uncovered.`);

  // Operational failures (timeouts, harness/agent transport errors) are not model-capability evidence.
  const isOperational = (cls: string | null | undefined) => cls === "timeout" || cls === "agent_error";
  const operationalDev = devRows.filter((r) => isOperational(r.error_class)).length;
  const operationalEval = evalRows.filter((r) => isOperational(r.error_class)).length;
  if (operationalDev + operationalEval > 0) notes.push(`Excluded ${operationalDev} dev + ${operationalEval} ${evalSplit} operational failure(s) (timeout/agent_error) from capability statistics.`);
  const cleanDevRows = devRows.filter((r) => !isOperational(r.error_class));
  const cleanEvalRows = evalRows.filter((r) => !isOperational(r.error_class));

  // In-memory store containing ONLY models, priors and training (dev) runs.
  const mem = await StoreClass.open(":memory:");
  mem.upsertModels(store.listModels());
  seedPriors(mem);
  for (const r of cleanDevRows.slice().reverse()) {
    mem.insertRun({
      source: "benchmark", verified: true, runGroup: r.run_group, taskId: r.task_id, split: r.split, category: r.category, difficulty: r.difficulty ?? undefined,
      providerID: r.provider_id, modelID: r.model_id, variant: r.variant ?? undefined, success: !!r.success, evidence: r.evidence,
      errorClass: r.error_class, tokensInput: r.tokens_input, tokensOutput: r.tokens_output, tokensReasoning: r.tokens_reasoning,
      cacheRead: r.cache_read, cacheWrite: r.cache_write, costUsd: r.cost_usd, durationMs: r.duration_ms, sessionID: r.session_id,
      repoSha: r.repo_sha, modelRevision: r.model_revision, failureSignature: r.failure_signature ?? undefined,
    });
  }
  // Unique-solve history from training (dev) runs only; used by the recovery unique-solve bonus.
  try {
    mem.recomputeUniqueSolves();
  } catch {}

  // Evaluation outcomes: taskId -> exact "provider/model#variant" -> outcome, plus model-level lists.
  const exact = new Map<string, Map<string, Outcome>>();
  const byModel = new Map<string, Map<string, Outcome[]>>();
  const outcomeOf = (r: any): Outcome => ({
    success: !!r.success,
    costUsd: Number(r.cost_usd ?? 0),
    tokens: { input: Number(r.tokens_input ?? 0), output: Number(r.tokens_output ?? 0), cacheRead: Number(r.cache_read ?? 0), cacheWrite: Number(r.cache_write ?? 0) },
  });
  for (const r of cleanEvalRows) {
    if (!r.task_id) continue;
    const o = outcomeOf(r);
    const ex = exact.get(r.task_id) ?? new Map<string, Outcome>();
    ex.set(keyOf(r.provider_id, r.model_id, r.variant ?? undefined), o);
    exact.set(r.task_id, ex);
    const bm = byModel.get(r.task_id) ?? new Map<string, Outcome[]>();
    const k = `${r.provider_id}/${r.model_id}`;
    bm.set(k, [...(bm.get(k) ?? []), o]);
    byModel.set(r.task_id, bm);
  }
  /** Exact (provider, model, variant) lookup; a variant-specific choice requires an observed run for that exact configuration. */
  function outcomeFor(taskId: string, ref: ModelRef): Outcome | null {
    return exact.get(taskId)?.get(keyOf(ref.providerID, ref.id, ref.variant)) ?? null;
  }
  function modelEntry(ref: ModelRef): ModelEntry | undefined {
    return store.getModel(ref.providerID, ref.id);
  }

  const allModels = store.listModels().filter((m) => m.enabled && m.tools);
  // static-deepseek is the fixed DeepSeek-only baseline (independent of the general-master setting, which defaults to Muse Ember).
  const defaultModel = store.getModel(settings.defaultProvider, "deepseek-v4.1-flash") ?? store.listModels().find((m) => m.modelID === "deepseek-v4.1-flash" && m.enabled) ?? store.getModel(settings.defaultProvider, settings.defaultModel);

  function eligibleFor(profile: TaskProfile): ModelEntry[] {
    return allModels.filter(
      (m) =>
        (!scopeProvider || m.providerID === scopeProvider) &&
        !eligibilityRejectReason(mem, m, {
          mode: "quality-first",
          pressure: "normal",
          privacy: profile.privacy,
          profile,
          allowTrainOnData: settings.allowTrainOnDataModels,
        }),
    );
  }
  function refOf(m: ModelEntry, difficulty: number): ModelRef {
    const v = chooseVariant(m, difficulty);
    return { providerID: m.providerID, id: m.modelID, ...(v ? { variant: v } : {}) };
  }
  function defaultRef(difficulty: number): ModelRef {
    if (!defaultModel) return defaultMasterRef(settings);
    return refOf(defaultModel, difficulty);
  }
  function cheapestRef(profile: TaskProfile, excludeModelKeys?: Set<string>): ModelRef | null {
    const elig = eligibleFor(profile).filter((m) => !excludeModelKeys?.has(`${m.providerID}/${m.modelID}`));
    if (!elig.length) return null;
    elig.sort((a, b) => effectiveCostProxy(a) - effectiveCostProxy(b) || priorScoreFor(b, profile) - priorScoreFor(a, profile));
    return refOf(elig[0], profile.difficulty);
  }
  function bestFreeRef(profile: TaskProfile, excludeKeys?: Set<string>): ModelRef | null {
    const free = eligibleFor(profile).filter((m) => m.free && !excludeKeys?.has(`${m.providerID}/${m.modelID}`));
    if (!free.length) return null;
    free.sort((a, b) => priorScoreFor(b, profile) - priorScoreFor(a, profile) || effectiveCostProxy(a) - effectiveCostProxy(b));
    return refOf(free[0], profile.difficulty);
  }
  function adaptiveChoice(task: TaskSpec, profile: TaskProfile): ModelRef {
    const start = defaultRef(task.difficulty);
    const d = decide(mem, { providerID: scopeProvider, profile, current: start, kind: "primary", settings, pressure: "normal", mode: "quality-first" });
    return d.chosen ?? start;
  }
  function namedRef(modelID: string, profile: TaskProfile, providerID?: string): ModelRef | null {
    const m = eligibleFor(profile).find((x) => x.modelID === modelID && (!providerID || x.providerID === providerID)) ?? eligibleFor(profile).find((x) => x.modelID === modelID);
    return m ? refOf(m, profile.difficulty) : null;
  }
  /** Joint model+effort candidate choice using only dev-split evidence in mem (no eval leakage). */
  function jointChoice(profile: TaskProfile, filter?: (m: ModelEntry) => boolean): ModelRef | null {
    let best: { ref: ModelRef; score: number } | null = null;
    for (const m of eligibleFor(profile)) {
      if (filter && !filter(m)) continue;
      const variants: Array<string | undefined> = (m.variants ?? []).length ? m.variants : [undefined];
      for (const v of variants) {
        const c = scoreCandidate(mem, m, v, profile, { mode: "quality-first", pressure: "normal", settings, workMode: "NORMAL", allowExploration: false });
        if (!best || c.score > best.score) best = { ref: { providerID: m.providerID, id: m.modelID, ...(v ? { variant: v } : {}) }, score: c.score };
      }
    }
    return best?.ref ?? null;
  }
  function deepseekDynamicRef(profile: TaskProfile, exclude?: Set<string>): ModelRef | null {
    const ds = eligibleFor(profile).find((m) => m.modelID === "deepseek-v4.1-flash" && m.providerID === settings.defaultProvider) ?? eligibleFor(profile).find((m) => m.modelID === "deepseek-v4.1-flash");
    if (!ds || exclude?.has(`${ds.providerID}/${ds.modelID}`)) return null;
    return jointChoice(profile, (m) => m.providerID === ds.providerID && m.modelID === ds.modelID) ?? refOf(ds, profile.difficulty);
  }
  function subqRef(profile: TaskProfile): ModelRef | null {
    return namedRef("subq-savant-1.4-free", profile, "opencode-go") ?? namedRef("subq-savant-1.4-free", profile, "opencode");
  }

  function firstChoice(strategy: ReplayStrategyName, task: TaskSpec, profile: TaskProfile): ModelRef | null {
    switch (strategy) {
      case "static-deepseek":
        return defaultRef(task.difficulty);
      case "deepseek-dynamic":
        return deepseekDynamicRef(profile);
      case "muse-fixed":
      case "muse-free-worker":
      case "muse-economy-worker":
      case "muse-deepseek-specialist":
        return namedRef("muse-ember-1.1", profile, "opencode-go") ?? namedRef("muse-ember-1.1-free", profile, "opencode");
      case "muse-dynamic":
        return jointChoice(profile, (m) => m.modelID === "muse-ember-1.1" || m.modelID === "muse-ember-1.1-free");
      case "subq-free-worker":
      case "subq-paid-specialist":
        return subqRef(profile);
      case "static-free-first":
        return bestFreeRef(profile);
      case "static-cheapest":
        return cheapestRef(profile);
      case "static-tier":
        return task.difficulty <= 1 ? cheapestRef(profile) : defaultRef(task.difficulty);
      case "adaptive":
      case "combined":
        return adaptiveChoice(task, profile);
      case "free-dynamic":
        return jointChoice(profile, (m) => m.free);
      case "joint-effort":
      case "final-combined":
        return jointChoice(profile);
      case "step-level":
        return null; // NOT MEASURED: task-level matrix has no per-step outcomes
      case "cascade":
      case "complementarity":
        return defaultRef(task.difficulty);
    }
  }

  function nextRecovery(strategy: ReplayStrategyName, failedRefs: ModelRef[], profile: TaskProfile): ModelRef | null {
    const failedKeys = Array.from(new Set(failedRefs.map((r) => `${r.providerID}/${r.id}`)));
    const failedSet = new Set(failedKeys);
    if (strategy === "cascade" || strategy === "muse-economy-worker") return cheapestRef(profile, failedSet);
    if (strategy === "muse-free-worker" || strategy === "subq-free-worker") return bestFreeRef(profile, failedSet);
    if (strategy === "muse-deepseek-specialist" || strategy === "subq-paid-specialist") return deepseekDynamicRef(profile, failedSet);
    const current = failedRefs[failedRefs.length - 1] ?? null;
    const d = decide(mem, {
      providerID: scopeProvider, profile, current, kind: "primary", settings, pressure: "normal", mode: "quality-first",
      recoveryFailedKeys: failedKeys, bypassHysteresis: true,
    });
    if (d.chosen && !failedSet.has(`${d.chosen.providerID}/${d.chosen.id}`)) return d.chosen;
    return null;
  }

  interface StrategyAgg {
    covered: number; pass1: number; pass2: number; pass3: number;
    cost: number; cache: number; transfer: number; attemptsTotal: number;
    recoveryAttempts: number; recoverySuccess: number;
    oracleAvailable: number; oracleFirstSuccess: number;
  }
  if (opts.extended) notes.push("extended strategy lab includes 20 strategies; worker/master strategies are offline approximations from measured per-model runs (no hidden delegation tokens), not live multi-session proof; step-level routing is listed as NOT MEASURED.");
  const agg = new Map<string, StrategyAgg>();
  for (const s of strategies) agg.set(s, { covered: 0, pass1: 0, pass2: 0, pass3: 0, cost: 0, cache: 0, transfer: 0, attemptsTotal: 0, recoveryAttempts: 0, recoverySuccess: 0, oracleAvailable: 0, oracleFirstSuccess: 0 });

  const rows: ReplayTaskRow[] = [];
  for (const task of tasks) {
    const profile: TaskProfile = defaultProfile({
      category: task.category, categories: [task.category, "completion"], difficulty: task.difficulty,
      privacy: task.privacy ?? "synthetic", contextTokens: 0, estimatedInputTokens: 4000,
      estimatedOutputTokens: task.difficulty >= 3 ? 8192 : 4096,
    });
    const modelOutcomes = byModel.get(task.id) ?? new Map<string, Outcome[]>();
    let oracleCorrect = false;
    let oracleCost: number | null = null;
    for (const [, outs] of modelOutcomes) {
      for (const o of outs) {
        if (!o.success) continue;
        oracleCorrect = true;
        oracleCost = oracleCost === null ? o.costUsd : Math.min(oracleCost, o.costUsd);
      }
    }
    const row: ReplayTaskRow = { taskId: task.id, category: task.category, difficulty: task.difficulty, oracleCorrect, oracleCostUsd: oracleCost, strategies: {} };

    for (const strategy of strategies) {
      const a = agg.get(strategy)!;
      const chosen = firstChoice(strategy, task, profile);
      if (!chosen) {
        row.strategies[strategy] = { chosen: "none", firstSuccess: null, success: null, attempts: [], costUsd: 0 };
        continue;
      }
      const first = outcomeFor(task.id, chosen);
      if (!first) {
        row.strategies[strategy] = { chosen: formatModelSpec(chosen), firstSuccess: null, success: null, attempts: [], costUsd: 0 };
        continue;
      }
      const attempts: AttemptRecord[] = [{ key: keyOf(chosen.providerID, chosen.id, chosen.variant), ref: chosen, success: first.success, costUsd: first.costUsd, tokens: totalTokens(first.tokens) }];
      let contextSoFar = attempts[0].tokens;
      let cacheOverhead = 0;
      let transferTokens = 0;

      if (!first.success && RECOVERY_STRATEGIES.has(strategy)) {
        for (let n = 1; n < MAX_ATTEMPTS; n++) {
          const triedModels = new Set(attempts.map((x) => `${x.ref.providerID}/${x.ref.id}`));
          const next = nextRecovery(strategy, attempts.map((x) => x.ref), profile);
          if (!next || triedModels.has(`${next.providerID}/${next.id}`)) break;
          const oc = outcomeFor(task.id, next);
          if (!oc) break; // chosen recovery model was never evaluated on this task: stop (uncovered), never invent an outcome
          const fromM = modelEntry(attempts[attempts.length - 1].ref);
          const toM = modelEntry(next);
          if (fromM && toM) {
            cacheOverhead += transitionCostUsdFor(fromM, toM, contextSoFar);
            transferTokens += contextSoFar;
          }
          attempts.push({ key: keyOf(next.providerID, next.id, next.variant), ref: next, success: oc.success, costUsd: oc.costUsd, tokens: totalTokens(oc.tokens) });
          contextSoFar += totalTokens(oc.tokens);
          if (oc.success) break;
        }
      }

      const p1 = attempts[0].success;
      const p2 = attempts.slice(0, 2).some((x) => x.success);
      const p3 = attempts.some((x) => x.success);
      const cost = attempts.reduce((s, x) => s + x.costUsd, 0);
      const recovered = attempts.length > 1;

      a.covered++;
      a.attemptsTotal += attempts.length;
      a.cost += cost;
      a.cache += cacheOverhead;
      a.transfer += transferTokens;
      if (p1) a.pass1++;
      if (p2) a.pass2++;
      if (p3) a.pass3++;
      if (recovered) {
        a.recoveryAttempts++;
        if (p3) a.recoverySuccess++;
      }
      if (row.oracleCorrect) {
        a.oracleAvailable++;
        if (p1) a.oracleFirstSuccess++;
      }

      row.strategies[strategy] = {
        chosen: formatModelSpec(chosen),
        firstSuccess: p1,
        success: p3,
        attempts: attempts.map((x) => formatModelSpec(x.ref)),
        ...(recovered ? { recovery: formatModelSpec(attempts[attempts.length - 1].ref), recoverySuccess: p3 } : {}),
        costUsd: round(cost, 5),
      };
    }
    rows.push(row);
  }

  // ---- LLMRouterBench-style diagnostics ----
  const modelSet = new Set<string>();
  for (const bm of byModel.values()) for (const k of bm.keys()) modelSet.add(k);
  const modelStats = new Map<string, { solved: number; covered: number; unique: number; costSum: number }>();
  for (const k of modelSet) modelStats.set(k, { solved: 0, covered: 0, unique: 0, costSum: 0 });
  let oracleTasks = 0;
  let oracleCostSum = 0;
  let oracleCostN = 0;
  let loneCorrectTasks = 0;
  for (const row of rows) {
    const bm = byModel.get(row.taskId) ?? new Map<string, Outcome[]>();
    if (row.oracleCorrect) {
      oracleTasks++;
      if (row.oracleCostUsd !== null) { oracleCostSum += row.oracleCostUsd; oracleCostN++; }
    }
    const winners: string[] = [];
    for (const [k, outs] of bm) {
      const st = modelStats.get(k)!;
      st.covered++;
      const ok = outs.some((o) => o.success);
      st.costSum += Math.min(...outs.map((o) => o.costUsd));
      if (ok) { st.solved++; winners.push(k); }
    }
    if (winners.length === 1 && bm.size >= 2) {
      loneCorrectTasks++;
      modelStats.get(winners[0])!.unique++;
    }
  }
  const singleModels: SingleModelDiagnostic[] = Array.from(modelStats.entries())
    .map(([model, st]) => ({
      model,
      accuracy: st.covered ? round(st.solved / st.covered, 4) : 0,
      covered: st.covered,
      solved: st.solved,
      avgCostUsd: st.covered ? round(st.costSum / st.covered, 5) : null,
      allowancePerSuccessUsd: st.solved > 0 ? round(st.costSum / st.solved, 5) : null,
    }))
    .sort((a, b) => b.accuracy - a.accuracy || a.model.localeCompare(b.model));
  let bestSingle: StrategyDiagnostics["bestSingle"] = null;
  for (const m of singleModels) {
    if (m.covered === 0) continue;
    if (!bestSingle || m.accuracy > bestSingle.accuracy) bestSingle = { model: m.model, accuracy: m.accuracy, covered: m.covered };
  }
  const uniqueSolves = Array.from(modelStats.entries())
    .map(([model, st]) => ({ model, unique: st.unique, solved: st.solved, covered: st.covered }))
    .sort((a, b) => b.unique - a.unique || b.solved - a.solved || a.model.localeCompare(b.model));

  // Pairwise error correlation (phi of binary success indicators = phi of failure indicators) on shared tasks.
  const pairErrorCorrelations: StrategyDiagnostics["pairErrorCorrelations"] = [];
  const modelKeys = Array.from(modelSet).sort();
  for (let i = 0; i < modelKeys.length; i++) {
    for (let j = i + 1; j < modelKeys.length; j++) {
      let n = 0, both = 0, aOnly = 0, bOnly = 0, neither = 0;
      for (const [taskId, bm] of byModel) {
        const a = bm.get(modelKeys[i]);
        const b = bm.get(modelKeys[j]);
        if (!a || !b) continue;
        const sa = a.some((o) => o.success);
        const sb = b.some((o) => o.success);
        n++;
        if (sa && sb) both++;
        else if (sa) aOnly++;
        else if (sb) bOnly++;
        else neither++;
      }
      if (n < 2) continue;
      const denom = Math.sqrt((both + bOnly) * (both + aOnly) * (neither + bOnly) * (neither + aOnly));
      const phi = denom > 0 ? (both * neither - bOnly * aOnly) / denom : 0;
      pairErrorCorrelations.push({ a: modelKeys[i], b: modelKeys[j], phi: round(phi, 4), n });
    }
  }
  const meanErrorCorrelation = pairErrorCorrelations.length ? round(pairErrorCorrelations.reduce((s, p) => s + p.phi, 0) / pairErrorCorrelations.length, 4) : null;

  // Self-claim proxies (agent clean-exit claim vs deterministic hidden verifier).
  let selfClaims = 0, selfClaimFailures = 0, verifiedPasses = 0, verifiedPassNoSelfClaim = 0;
  for (const r of cleanEvalRows) {
    const meta = parseMeta(r.meta_json);
    if (typeof meta.selfClaimSuccess === "boolean") {
      if (meta.selfClaimSuccess) { selfClaims++; if (!r.success) selfClaimFailures++; }
      if (r.success) { verifiedPasses++; if (!meta.selfClaimSuccess) verifiedPassNoSelfClaim++; }
    }
  }
  const ro = store.db.get<any>("SELECT COUNT(*) AS n, AVG(latency_ms) AS avg FROM route_decisions WHERE latency_ms IS NOT NULL");
  const diagnostics: StrategyDiagnostics = {
    oracleAccuracy: rows.length ? round(oracleTasks / rows.length, 4) : 0,
    oracleCostPerTaskUsd: oracleCostN ? round(oracleCostSum / oracleCostN, 5) : null,
    bestSingle,
    uniqueSolves,
    loneCorrectTasks,
    oracleTasks,
    totalTasks: rows.length,
    meanErrorCorrelation,
    pairErrorCorrelations,
    falseAcceptanceRate: selfClaims ? round(selfClaimFailures / selfClaims, 4) : null,
    falseRejectionRate: verifiedPasses ? round(verifiedPassNoSelfClaim / verifiedPasses, 4) : null,
    selfClaimEvaluated: { selfClaims, verifiedPasses },
    verifierMode: "deterministic hidden tests (exit code 0 = pass); no LLM judge",
    routerOverheadMsAvg: ro && Number(ro.n) > 0 && ro.avg !== null ? round(Number(ro.avg), 2) : null,
    decisionsMeasured: Number(ro?.n ?? 0),
    singleModels,
  };

  // ---- strategy results ----
  const results: StrategyResult[] = [];
  for (const strategy of strategies) {
    const a = agg.get(strategy)!;
    const sr: StrategyResult = {
      strategy, tasks: tasks.length, covered: a.covered, passAt1: a.pass1, passAt2: a.pass2, passAt3: a.pass3,
      passAt1Rate: a.covered ? round(a.pass1 / a.covered, 4) : null,
      passAt2Rate: a.covered ? round(a.pass2 / a.covered, 4) : null,
      passAt3Rate: a.covered ? round(a.pass3 / a.covered, 4) : null,
      passWithRecovery: a.pass3, passWithRecoveryRate: a.covered ? round(a.pass3 / a.covered, 4) : null,
      realizedRouterAccuracy: a.covered ? round(a.pass3 / a.covered, 4) : null,
      verifiedCompletionRate: tasks.length ? round(a.pass3 / tasks.length, 4) : null,
      oracleUtilization: a.oracleAvailable > 0 ? round(a.pass3 / a.oracleAvailable, 4) : null,
      modelRecall: a.oracleAvailable > 0 ? round(a.oracleFirstSuccess / a.oracleAvailable, 4) : null,
      selectionErrors: a.oracleAvailable - a.oracleFirstSuccess,
      oracleAvailable: a.oracleAvailable,
      avgCostUsd: a.covered ? round(a.cost / a.covered, 5) : null,
      allowancePerSuccessUsd: a.pass3 > 0 ? round(a.cost / a.pass3, 5) : null,
      retryAmplification: a.covered ? round(a.attemptsTotal / a.covered, 3) : null,
      attemptsTotal: a.attemptsTotal,
      recoveryAttempts: a.recoveryAttempts,
      recoverySuccess: a.recoverySuccess,
      routerOverheadTokens: 0,
      routerOverheadMs: 0,
      cacheInvalidationOverheadUsd: round(a.cache, 5),
      contextTransferOverheadTokens: Math.round(a.transfer),
      avgCostWithOverheadUsd: a.covered ? round((a.cost + a.cache) / a.covered, 5) : null,
    };
    results.push(sr);
  }

  // ---- Pareto frontier (accuracy = pass@3 realized accuracy; cost = measured avg USD per covered task) ----
  // Coverage differs across points (a model may not have been evaluated on every task), so every
  // point carries covered/tasks; only full-coverage points are directly comparable on accuracy.
  // Dominance is only asserted between points with equal coverage so an under-covered point cannot
  // win the frontier merely by skipping hard tasks.
  const points: ParetoPoint[] = [];
  for (const s of results) if (s.passAt3Rate !== null && s.avgCostUsd !== null) points.push({ name: s.strategy, kind: "strategy", accuracy: s.passAt3Rate, costUsd: s.avgCostUsd, covered: s.covered, tasks: s.tasks });
  for (const m of singleModels) if (m.avgCostUsd !== null) points.push({ name: m.model, kind: "model", accuracy: m.accuracy, costUsd: m.avgCostUsd, covered: m.covered, tasks: rows.length });
  const frontier: ParetoPoint[] = [];
  const dominated: ParetoPoint[] = [];
  for (const p of points) {
    const isDominated = points.some((q) => q !== p && q.covered === p.covered && q.accuracy >= p.accuracy && q.costUsd <= p.costUsd && (q.accuracy > p.accuracy || q.costUsd < p.costUsd));
    (isDominated ? dominated : frontier).push(p);
  }
  frontier.sort((a, b) => a.costUsd - b.costUsd || b.accuracy - a.accuracy);
  dominated.sort((a, b) => b.accuracy - a.accuracy || a.costUsd - b.costUsd);

  const commonIds = rows.filter((r) => strategies.every((s) => r.strategies[s]?.success !== null)).map((r) => r.taskId);
  const common = results.map((s) => {
    let covered = 0, p1 = 0, p3 = 0, cost = 0;
    for (const row of rows) {
      if (!commonIds.includes(row.taskId)) continue;
      const cell = row.strategies[s.strategy];
      covered++;
      if (cell.firstSuccess) p1++;
      cost += cell.costUsd;
      if (cell.success) p3++;
    }
    return {
      strategy: s.strategy,
      passAt1Rate: covered ? round(p1 / covered, 4) : null,
      passAt3Rate: covered ? round(p3 / covered, 4) : null,
      passWithRecoveryRate: covered ? round(p3 / covered, 4) : null,
      avgCostUsd: covered ? round(cost / covered, 5) : null,
    };
  });

  mem.close();
  const report: ReplayReport = { split: evalSplit, providerID: scopeProvider, devRuns: devRows.length, holdoutRuns: evalRows.length, tasks: tasks.length, strategies: results, diagnostics, pareto: { frontier, dominated }, commonTasks: commonIds.length, common, rows, notes: notes.filter((n, i) => notes.indexOf(n) === i) };
  if (opts.extended) report.ablations = buildStrategyAblations(report);
  return report;
}
