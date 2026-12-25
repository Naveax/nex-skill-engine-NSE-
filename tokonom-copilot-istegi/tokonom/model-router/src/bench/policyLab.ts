import type { RouterStore } from "../core/store.ts";
import type { ModelEntry, TaskProfile } from "../core/types.ts";
import { getGlobalSettings } from "../core/settings.ts";
import { costWeightFor, chooseVariant, defaultProfile } from "../core/router.ts";
import { effectiveCostProxy, referenceEffectiveCost } from "../core/quota.ts";
import { priorFor } from "../core/priors.ts";
import { clamp, round, modelKey, formatModelSpec } from "../core/util.ts";
import { loadTasks, type TaskSpec } from "./tasks.ts";

/**
 * Offline policy lab: compares router algorithms on the common covered matrix (tasks where every evaluated
 * candidate has a clean outcome in the eval split) using only dev-split runs as training evidence.
 * Policies that do not beat the simple baselines on validation are not integrated into the live router.
 */
export interface PolicyCandidate {
  key: string;
  model: ModelEntry;
  family: string;
  variant?: string;
  free: boolean;
  prior: number;
  costNorm: number;
  penalty: number;
}

export interface PolicySelection { taskId: string; model: string; success: boolean; costUsd: number }

export interface PolicyMetrics {
  policy: string;
  kind: "deterministic" | "stochastic" | "recovery";
  tasks: number;
  passAt1: number | null;
  passAt2: number | null;
  avgCostUsd: number | null;
  costPerSuccessUsd: number | null;
  selections: PolicySelection[];
  notes: string;
}

export interface PolicyLabReport {
  split: string;
  candidateModels: string[];
  trainingRuns: number;
  evalRuns: number;
  tasksTotal: number;
  tasksCommon: number;
  excludedOperational: number;
  simulations: number;
  seed: number;
  policies: PolicyMetrics[];
  notes: string[];
}

function cleanRow(r: any): boolean {
  return !!r.verified && r.error_class !== "timeout" && r.error_class !== "agent_error";
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleGamma(shape: number, rng: () => number): number {
  // Marsaglia & Tsang; shape >= 1
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do {
      const u1 = Math.max(rng(), 1e-12), u2 = rng();
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(u, 1e-12)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function sampleBeta(alpha: number, beta: number, rng: () => number): number {
  const a = Math.max(alpha, 0.01), b = Math.max(beta, 0.01);
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  return x / (x + y);
}

function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

function invert(A: number[][]): number[][] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    const div = M[col][col];
    for (let j = 0; j < 2 * n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row.slice(n));
}

export async function runPolicyLab(store: RouterStore, opts: { tasksDir?: string; split?: "validation" | "holdout"; seed?: number; simulations?: number; models?: string[] } = {}): Promise<PolicyLabReport> {
  const settings = getGlobalSettings(store);
  const split = opts.split ?? "validation";
  const seed = opts.seed ?? 7;
  const simulations = Math.max(20, Math.min(1000, opts.simulations ?? 200));
  const allTasks = await loadTasks(opts.tasksDir);
  const evalTasks = allTasks.filter((t) => t.split === split);
  const evalTaskIds = new Set(evalTasks.map((t) => t.id));
  const devRows = store.listRuns({ verified: true, split: "dev" });
  // Scope eval rows to the selected task directory/split so candidates from other suites
  // cannot silently empty the common covered matrix.
  const evalRowsAll = store.listRuns({ verified: true, split });
  const evalRows = evalRowsAll.filter((r) => r.task_id && evalTaskIds.has(r.task_id));
  const operational = [...devRows, ...evalRows].filter((r) => !cleanRow(r)).length;
  const cleanDev = devRows.filter(cleanRow);
  const cleanEvalAll = evalRows.filter(cleanRow);
  const requestedModels = opts.models && opts.models.length ? opts.models.map((m) => m.split("#")[0]) : null;
  const wanted = requestedModels ? new Set(requestedModels) : null;
  const cleanEval = wanted ? cleanEvalAll.filter((r) => wanted.has(`${r.provider_id}/${r.model_id}`)) : cleanEvalAll;
  const notes: string[] = [];
  notes.push("Policy lab evaluates selection among the benchmarked candidate models only (models with at least one clean run on the selected eval tasks; optional --models filter) on the COMMON covered matrix (tasks where every candidate has a clean eval outcome); unevaluated models and operational failures are excluded, so this is not a full-catalog replay.");
  if (wanted) {
    const present = new Set(cleanEval.map((r) => `${r.provider_id}/${r.model_id}`));
    const missing = Array.from(wanted).filter((m) => !present.has(m));
    if (missing.length) notes.push(`Requested candidate(s) with no clean eval run on the selected tasks: ${missing.join(", ")}.`);
  }
  notes.push("Training evidence is dev-split only (all dev-split runs for the candidate models, including other suites). No parameter is tuned on holdout; choose policies on validation and verify the winner on a fresh holdout.");
  notes.push("Costs are list-price token estimates (free models $0); speed has weight 0.");

  // Outcome matrices
  const devByModel = new Map<string, any[]>();
  for (const r of cleanDev) {
    const k = `${r.provider_id}/${r.model_id}`;
    devByModel.set(k, [...(devByModel.get(k) ?? []), r]);
  }
  const evalExact = new Map<string, Map<string, any>>();
  const evalByModelTask = new Map<string, Map<string, any>>();
  const evalModels = new Set<string>();
  for (const r of cleanEval) {
    if (!r.task_id) continue;
    const k = `${r.provider_id}/${r.model_id}`;
    evalModels.add(k);
    const tm = evalByModelTask.get(k) ?? new Map<string, any>();
    // model-level: any clean success wins; cost = average/total of runs? keep minimum-cost passing run or first
    const prev = tm.get(r.task_id);
    if (!prev || (!prev.success && r.success)) tm.set(r.task_id, r);
    else if (prev && !prev.success && !r.success) prev.cost_usd = Number(prev.cost_usd) + Number(r.cost_usd);
    evalByModelTask.set(k, tm);
    const ex = evalExact.get(r.task_id) ?? new Map<string, any>();
    ex.set(k, r);
    evalExact.set(r.task_id, ex);
  }
  const candidates: PolicyCandidate[] = [];
  for (const key of Array.from(evalModels).sort()) {
    const slash = key.indexOf("/");
    const model = store.getModel(key.slice(0, slash), key.slice(slash + 1));
    if (!model || !model.enabled) continue;
    candidates.push({ key, model, family: model.family || key, free: model.free, prior: 0, costNorm: 0, penalty: 0 });
  }
  const tasks: Array<{ task: TaskSpec; profile: TaskProfile; outcomes: Map<string, { success: boolean; costUsd: number }> }> = [];
  for (const task of evalTasks) {
    const outcomes = new Map<string, { success: boolean; costUsd: number }>();
    let complete = candidates.length > 0;
    for (const c of candidates) {
      const row = evalByModelTask.get(c.key)?.get(task.id);
      if (!row) { complete = false; break; }
      outcomes.set(c.key, { success: !!row.success, costUsd: Number(row.cost_usd ?? 0) });
    }
    if (!complete) continue;
    tasks.push({
      task,
      profile: defaultProfile({ category: task.category, categories: [task.category, "completion"], difficulty: task.difficulty, privacy: task.privacy ?? "synthetic", estimatedInputTokens: 4000, estimatedOutputTokens: task.difficulty >= 3 ? 8192 : 4096 }),
      outcomes,
    });
  }
  if (!candidates.length || !tasks.length) {
    notes.push("No common covered evaluation matrix available yet (need clean eval runs for the same candidate models on the same tasks).");
  }

  // Per candidate/category/difficulty evidence (dev only, hierarchical like the router).
  interface Evidence { n: number; s: number; unique?: number }
  function evidenceFor(c: PolicyCandidate, profile: TaskProfile): Evidence {
    const rows = (devByModel.get(c.key) ?? []).filter((r) => r.error_class !== "timeout" && r.error_class !== "agent_error");
    const variant = chooseVariant(c.model, profile.difficulty);
    const levels: Array<(r: any) => boolean> = [
      (r) => (r.variant ?? undefined) === (variant ?? undefined) && r.category === profile.category && Number(r.difficulty) === profile.difficulty,
      (r) => (r.variant ?? undefined) === (variant ?? undefined) && r.category === profile.category,
      (r) => r.category === profile.category && Number(r.difficulty) === profile.difficulty,
      (r) => r.category === profile.category,
      (r) => (r.variant ?? undefined) === (variant ?? undefined),
    ];
    for (const pred of levels) {
      const sub = rows.filter(pred);
      if (sub.length) return { n: sub.length, s: sub.filter((r) => !!r.success).length };
    }
    return { n: 0, s: 0 };
  }
  const evals = new Map<string, Map<string, Evidence>>();
  for (const taskEntry of tasks) {
    const m = new Map<string, Evidence>();
    for (const c of candidates) m.set(c.key, evidenceFor(c, taskEntry.profile));
    evals.set(taskEntry.task.id, m);
  }
  // Note: prior/costNorm/penalty depend on task difficulty/category; compute per task inside policies.
  function baseScore(c: PolicyCandidate, profile: TaskProfile, ev: Evidence, kind: string, extra?: { pooledPrior?: number; totalN?: number }): number {
    const prior = priorFor({ providerID: c.model.providerID, modelID: c.model.modelID }, profile.category, profile.difficulty).score;
    const eff = effectiveCostProxy(c.model);
    const ratio = eff > 0 ? eff / referenceEffectiveCost() : 0;
    const costNorm = clamp(Math.log2(Math.max(ratio, 0.05)) / 2, -1.5, 2.2);
    const penalty = costWeightFor("quality-first", profile.difficulty, "normal", settings) * costNorm;
    const n = ev.n, s = ev.s;
    switch (kind) {
      case "alpha8": return (s + 8 * prior) / (n + 8) - penalty;
      case "alpha4": return (s + 4 * prior) / (n + 4) - penalty;
      case "alpha2": return (s + 2 * prior) / (n + 2) - penalty;
      case "hier": {
        const pooled = extra?.pooledPrior ?? prior;
        const p2 = clamp(0.5 * prior + 0.5 * pooled, 0.02, 0.98);
        return (s + 4 * p2) / (n + 4) - penalty;
      }
      case "ucb": {
        const mean = (s + 2 * prior) / (n + 2);
        const bonus = 0.25 * Math.sqrt(Math.log((extra?.totalN ?? 10) + 2) / (n + 1));
        return mean + bonus - penalty;
      }
      case "lcb": {
        const mean = (s + 2 * prior) / (n + 2);
        const variance = (mean * (1 - mean)) / (n + 3);
        return mean - 0.5 * Math.sqrt(variance) - penalty;
      }
      case "beta8": return (s + 8 * prior) / (n + 8) - penalty;
      default: return (s + 8 * prior) / (n + 8) - penalty;
    }
  }
  function totalDevRows(profile: TaskProfile): { n: number; s: number } {
    let n = 0, s = 0;
    for (const c of candidates) {
      const ev = (() => {
        const rows = (devByModel.get(c.key) ?? []).filter((r) => r.error_class !== "timeout" && r.error_class !== "agent_error" && r.category === profile.category);
        return { n: rows.length, s: rows.filter((r) => !!r.success).length };
      })();
      n += ev.n; s += ev.s;
    }
    return { n, s };
  }

  const selectionsFor = new Map<string, PolicySelection[]>();
  function deterministicPolicy(name: string, choose: (entry: typeof tasks[number], ev: Map<string, Evidence>) => { model: string; score: number } | null, kind: PolicyMetrics["kind"] = "deterministic", note = ""): PolicyMetrics {
    const sels: PolicySelection[] = [];
    for (const entry of tasks) {
      const ev = evals.get(entry.task.id)!;
      const pick = choose(entry, ev);
      if (!pick) continue;
      const o = entry.outcomes.get(pick.model)!;
      sels.push({ taskId: entry.task.id, model: pick.model, success: o.success, costUsd: round(o.costUsd, 5) });
    }
    selectionsFor.set(name, sels);
    return metricsFrom(name, kind, sels, note);
  }
  function metricsFrom(name: string, kind: PolicyMetrics["kind"], sels: PolicySelection[], note: string): PolicyMetrics {
    const covered = sels.length;
    const pass1 = sels.filter((s) => s.success).length;
    const cost = sels.reduce((a, s) => a + s.costUsd, 0);
    return { policy: name, kind, tasks: tasks.length, passAt1: covered ? round(pass1 / covered, 4) : null, passAt2: null, avgCostUsd: covered ? round(cost / covered, 5) : null, costPerSuccessUsd: pass1 > 0 ? round(cost / pass1, 5) : null, selections: sels, notes: note };
  }
  const alphaPolicies = ["alpha8", "alpha4", "alpha2", "hier", "ucb", "lcb"] as const;
  const policies: PolicyMetrics[] = [];
  for (const kind of alphaPolicies) {
    policies.push(deterministicPolicy(kind, (entry, ev) => {
      const td = kind === "hier" ? totalDevRows(entry.profile) : null;
      const pooledPrior = td ? (td.s + 2 * 0.5) / (td.n + 2) : 0.5;
      let best: { model: string; score: number } | null = null;
      for (const c of candidates) {
        const score = baseScore(c, entry.profile, ev.get(c.key)!, kind, { pooledPrior, totalN: td?.n });
        if (!best || score > best.score) best = { model: c.key, score };
      }
      return best;
    }, "deterministic", kind === "hier" ? "partial pooling of the category success rate from other candidates into the prior (alpha=4)" : kind === "ucb" ? "posterior mean + UCB exploration bonus (0.25)" : kind === "lcb" ? "posterior mean - 0.5 posterior std (uncertainty-averse)" : `Beta-Binomial posterior mean with prior weight alpha=${kind.replace("alpha", "")} minus router cost penalty`));
  }
  // Thompson sampling (Beta posterior, seeded; expectations over simulations)
  {
    const rng = mulberry32(seed);
    let expPass = 0, expCost = 0;
    const firstSels: PolicySelection[] = [];
    for (let sim = 0; sim < simulations; sim++) {
      for (const entry of tasks) {
        const ev = evals.get(entry.task.id)!;
        let best: { model: string; score: number } | null = null;
        for (const c of candidates) {
          const prior = priorFor({ providerID: c.model.providerID, modelID: c.model.modelID }, entry.profile.category, entry.profile.difficulty).score;
          const e = ev.get(c.key)!;
          const score = sampleBeta(e.s + 2 * prior, e.n - e.s + 2 * (1 - prior), rng) - basePenalty(c, entry.profile, settings);
          if (!best || score > best.score) best = { model: c.key, score };
        }
        if (!best) continue;
        const o = entry.outcomes.get(best.model)!;
        expPass += o.success ? 1 : 0;
        expCost += o.costUsd;
        if (sim === 0) firstSels.push({ taskId: entry.task.id, model: best.model, success: o.success, costUsd: round(o.costUsd, 5) });
      }
    }
    const passRate = tasks.length ? expPass / (simulations * tasks.length) : null;
    const avgCost = tasks.length ? expCost / (simulations * tasks.length) : null;
    const expSuccesses = expPass / simulations;
    policies.push({
      policy: "thompson", kind: "stochastic", tasks: tasks.length, passAt1: passRate === null ? null : round(passRate, 4), passAt2: null,
      avgCostUsd: avgCost === null ? null : round(avgCost, 5), costPerSuccessUsd: expSuccesses > 0 && avgCost !== null ? round((avgCost * tasks.length) / expSuccesses, 5) : null,
      selections: firstSels, notes: `Beta(2) Thompson sampling, expected over ${simulations} seeded simulations (seed ${seed}); selections shown for simulation 1`,
    });
  }
  // LinUCB with shared features + model one-hot (cost feature included; ridge regression on dev runs)
  {
    function featurize(entry: { profile: TaskProfile }, c: PolicyCandidate): number[] {
      const prior = priorFor({ providerID: c.model.providerID, modelID: c.model.modelID }, entry.profile.category, entry.profile.difficulty).score;
      const eff = effectiveCostProxy(c.model);
      const ratio = eff > 0 ? eff / referenceEffectiveCost() : 0;
      const costNorm = clamp(Math.log2(Math.max(ratio, 0.05)) / 2, -1.5, 2.2);
      const onehot = candidates.map((x) => (x.key === c.key ? 1 : 0));
      const cat = entry.profile.category;
      const catHash = (Array.from(cat).reduce((a, ch) => a + ch.charCodeAt(0), 0) % 5) / 4;
      return [1, prior, c.free ? 1 : 0, costNorm, entry.profile.difficulty / 4, catHash, ...onehot];
    }
    const dim = 6 + candidates.length;
    const lambda = 1.0;
    const A: number[][] = Array.from({ length: dim }, (_, i) => Array.from({ length: dim }, (_, j) => (i === j ? lambda : 0)));
    const b: number[] = Array.from({ length: dim }, () => 0);
    // Build a feature lookup for dev tasks from allTasks metadata; run rows without task metadata fall back to prior-only.
    const devTaskMeta = new Map(allTasks.map((t) => [t.id, t]));
    for (const c of candidates) {
      for (const r of devByModel.get(c.key) ?? []) {
        const meta = r.task_id ? devTaskMeta.get(r.task_id) : undefined;
        if (!meta) continue;
        const profile = defaultProfile({ category: meta.category, categories: [meta.category, "completion"], difficulty: meta.difficulty });
        const x = featurize({ profile }, c);
        const y = r.success ? 1 : 0;
        for (let i = 0; i < dim; i++) {
          b[i] += x[i] * y;
          for (let j = 0; j < dim; j++) A[i][j] += x[i] * x[j];
        }
      }
    }
    const inv = invert(A);
    const theta = solveLinear(A, b);
    policies.push(deterministicPolicy("linucb", (entry) => {
      if (!theta || !inv) return null;
      let best: { model: string; score: number } | null = null;
      for (const c of candidates) {
        const x = featurize(entry, c);
        let mean = 0;
        for (let i = 0; i < dim; i++) mean += theta[i] * x[i];
        // x^T A^-1 x
        let quad = 0;
        for (let i = 0; i < dim; i++) {
          let s = 0;
          for (let j = 0; j < dim; j++) s += inv[i][j] * x[j];
          quad += x[i] * s;
        }
        const score = mean + 0.2 * Math.sqrt(Math.max(0, quad)) - basePenalty(c, entry.profile, settings);
        if (!best || score > best.score) best = { model: c.key, score };
      }
      return best;
    }, "deterministic", "LinUCB: ridge regression on dev outcomes with features [bias, prior, free, costNorm, difficulty, categoryHash, model one-hot] + 0.2 exploration bonus, minus router cost penalty"));
  }
  // Router-style baseline with same-family-aware recovery (pass@2) using alpha8 first choice
  {
    const sels: PolicySelection[] = [];
    let pass2Count = 0, cost2 = 0, covered = 0;
    for (const entry of tasks) {
      const ev = evals.get(entry.task.id)!;
      const ranked = candidates.map((c) => ({ c, score: baseScore(c, entry.profile, ev.get(c.key)!, "alpha8") })).sort((a, b) => b.score - a.score);
      if (!ranked.length) continue;
      const first = ranked[0].c;
      const o1 = entry.outcomes.get(first.key)!;
      covered++;
      let success = o1.success, totalCost = o1.costUsd;
      if (!o1.success) {
        const second = ranked.slice(1).find((x) => x.c.family !== first.family) ?? ranked[1];
        if (second) {
          const o2 = entry.outcomes.get(second.c.key)!;
          totalCost += o2.costUsd;
          if (o2.success) success = true;
        }
      }
      if (success) pass2Count++;
      cost2 += totalCost;
      sels.push({ taskId: entry.task.id, model: first.key, success: success, costUsd: round(totalCost, 5) });
    }
    const pass1 = sels.filter((s) => { const o = entryOutcome(entryByTaskId(), s); return o?.success; }).length;
    function entryByTaskId() { return new Map(tasks.map((x) => [x.task.id, x])); }
    function entryOutcome(map: Map<string, typeof tasks[number]>, s: PolicySelection) { const e = map.get(s.taskId); return e?.outcomes.get(s.model); }
    policies.push({
      policy: "cascade-family-aware", kind: "recovery", tasks: tasks.length,
      passAt1: covered ? round(pass1 / covered, 4) : null, passAt2: covered ? round(pass2Count / covered, 4) : null,
      avgCostUsd: covered ? round(cost2 / covered, 5) : null, costPerSuccessUsd: pass2Count > 0 ? round(cost2 / pass2Count, 5) : null,
      selections: sels, notes: "alpha=8 first choice; on failure retries the next-ranked candidate whose family differs from the failed model (else second-ranked); costs include both attempts",
    });
  }

  return {
    split, candidateModels: candidates.map((c) => c.key), trainingRuns: cleanDev.length, evalRuns: cleanEval.length,
    tasksTotal: evalTasks.length, tasksCommon: tasks.length, excludedOperational: operational, simulations, seed, policies, notes,
  };
}

function basePenalty(c: PolicyCandidate, profile: TaskProfile, settings: any): number {
  const eff = effectiveCostProxy(c.model);
  const ratio = eff > 0 ? eff / referenceEffectiveCost() : 0;
  const costNorm = clamp(Math.log2(Math.max(ratio, 0.05)) / 2, -1.5, 2.2);
  return costWeightFor("quality-first", profile.difficulty, "normal", settings) * costNorm;
}
