/**
 * V9 WP03: lightweight, deterministic failure prediction + expected-cost candidate selection.
 * Trains a small logistic calibration over Bayesian-smoothed group statistics (model/variant/category/
 * difficulty) plus context, tool-output and operational risk features. No LLM calls, no heavy ML.
 * Learning-safe by default: holdout splits are excluded from training.
 */

export interface PredictorStore {
  db: { all: <T = any>(sql: string, params?: any[]) => T[] };
  getModel?: (providerID: string, modelID: string) => any;
}

export interface PredictorCandidateInput {
  providerID: string;
  modelID: string;
  variant?: string | null;
  free: boolean;
  contextLimit?: number;
  reasoning?: string | null;
  /** List-price proxy cost for one attempt (measured average or prior). Optional; inferred from data when omitted. */
  estimatedAttemptCostUsd?: number;
  /** Operational risk override from a circuit breaker (0..1). */
  operationalRiskOverride?: number;
}

export interface PredictorTaskFeatures {
  category: string;
  difficulty: number;
  contextTokens?: number;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  toolHeavy?: boolean;
  reasoningRequired?: number;
  agent?: string;
}

export interface CandidatePrediction {
  modelKey: string;
  providerID: string;
  modelID: string;
  variant: string | null;
  free: boolean;
  pFirstTrySuccess: number;
  pCompletionSuccess: number;
  expectedAttempts: number;
  estimatedAttemptCostUsd: number;
  expectedRetryCostUsd: number;
  expectedVerificationCostUsd: number;
  expectedTotalCompletionCostUsd: number;
  costPerVerifiedSuccessUsd: number | null;
  risks: {
    requiredReasoningRisk: number;
    contextRisk: number;
    toolFailureRisk: number;
    operationalErrorRisk: number;
    qualityFailureRisk: number;
  };
  reasons: string[];
  stats: {
    nModel: number;
    nModelCategory: number;
    nCategory: number;
    nDifficulty: number;
    pModel: number;
    pModelCategory: number;
    pCategory: number;
    pDifficulty: number;
    pGlobal: number;
    opIncidentRate: number;
    avgCostUsd: number;
  };
}

export interface PredictorWeights {
  bias: number;
  pModel: number;
  pModelCategory: number;
  pCategory: number;
  pDifficulty: number;
  free: number;
  difficulty: number;
  contextRisk: number;
  toolRisk: number;
  opRisk: number;
}

export interface FailurePredictorModel {
  trainedAt: string;
  includeHoldout: boolean;
  nTraining: number;
  global: { n: number; s: number; op: number };
  weights: PredictorWeights;
  calibrated: boolean;
  brierInSample: number | null;
  stats: {
    model: Record<string, { n: number; s: number; op: number; costSum: number; costN: number }>;
    modelCategory: Record<string, { n: number; s: number; op: number }>;
    category: Record<string, { n: number; s: number; op: number }>;
    difficulty: Record<string, { n: number; s: number; op: number }>;
  };
  notes: string[];
}

export interface SelectorOptions {
  maxAttemptsPerCandidate?: number;
  verificationCostUsd?: number;
  minFirstTrySuccess?: number;
  allowFree?: boolean;
  allowPaid?: boolean;
  /** 'expected-cost' minimizes expected total list-price cost per verified success; 'quality' maximizes pCompletion. */
  strategy?: "expected-cost" | "quality" | "balanced";
  paidAttemptCapUsd?: number;
}

export interface SelectionResult {
  ranked: CandidatePrediction[];
  recommended: CandidatePrediction | null;
  freeRecommended: CandidatePrediction | null;
  paidRecommended: CandidatePrediction | null;
  notes: string[];
}

const KEY_SEP = "\u0001";
const modelBaseKey = (p: string, m: string) => `${p}/${m}`;
const modelKeyOf = (p: string, m: string, variant?: string | null) => `${p}/${m}${variant ? "#" + variant : ""}`;
const catModelKey = (p: string, m: string, variant: string | null | undefined, cat: string) => `${modelKeyOf(p, m, variant)}${KEY_SEP}${cat}`;

export function clamp(p: number, lo = 0.01, hi = 0.99): number {
  return Math.max(lo, Math.min(hi, p));
}

function sigmoid(z: number): number {
  if (z >= 0) { const e = Math.exp(-z); return 1 / (1 + e); }
  const e = Math.exp(z);
  return e / (1 + e);
}

function smoothed(stats: { n: number; s: number } | undefined, prior: number, strength = 4): number {
  if (!stats || !stats.n) return prior;
  return (stats.s + prior * strength) / (stats.n + strength);
}

function isOpIncident(r: any): boolean {
  let meta: any = {};
  try { meta = JSON.parse(r.meta_json ?? "{}"); } catch { /* ignore */ }
  return meta.operationalIncident === true || r.error_class === "timeout" || r.error_class === "agent_error";
}

function contextRiskOf(task: PredictorTaskFeatures, contextLimit: number | undefined): number {
  const ctx = Number(task.contextTokens ?? ((task.estimatedInputTokens ?? 0) + (task.estimatedOutputTokens ?? 0)));
  if (!contextLimit || contextLimit <= 0) return ctx > 100_000 ? 0.5 : ctx > 30_000 ? 0.25 : 0.08;
  const ratio = ctx / contextLimit;
  if (ratio >= 0.95) return 0.95;
  if (ratio >= 0.75) return 0.6 + (ratio - 0.75) * 1.2;
  if (ratio >= 0.5) return 0.3 + (ratio - 0.5) * 1.2;
  return Math.max(0.05, ratio * 0.5);
}

function toolRiskOf(task: PredictorTaskFeatures, pCategory: number): number {
  if (!task.toolHeavy && task.category !== "mcp_tool_calling" && task.category !== "tool_output_heavy") return 0.04;
  return clamp(0.1 + (1 - pCategory) * 0.3, 0, 0.8);
}

function reasoningRiskOf(task: PredictorTaskFeatures, variant: string | null | undefined): number {
  const v = (variant ?? "").toLowerCase();
  const diff = Number(task.difficulty ?? 2);
  const required = task.reasoningRequired ?? diff;
  if (v === "max" || v === "xhigh") return required >= 4 ? 0.25 : 0.03;
  if (v === "high") return required >= 4 ? 0.2 : 0.04;
  if (v === "medium") return required >= 4 ? 0.4 : required >= 3 ? 0.12 : 0.04;
  if (v === "low" || v === "minimal" || v === "off") return required >= 3 ? 0.5 : required >= 2 ? 0.2 : 0.06;
  return required >= 4 ? 0.35 : required >= 3 ? 0.15 : 0.06;
}

const DEFAULT_WEIGHTS: PredictorWeights = {
  bias: 0.1, pModel: 2.2, pModelCategory: 2.0, pCategory: 0.9, pDifficulty: 1.0,
  free: 0, difficulty: -0.3, contextRisk: -1.5, toolRisk: -1.2, opRisk: -2.0,
};

function featureVector(w: PredictorWeights, f: Omit<PredictorWeights, "bias"> & { bias?: number }): number[] {
  return [
    f.bias ?? 1, f.pModel, f.pModelCategory, f.pCategory, f.pDifficulty, f.free, f.difficulty, f.contextRisk, f.toolRisk, f.opRisk,
  ].map((x, i) => (i === 0 ? 1 : x));
}

export function trainFailurePredictor(store: PredictorStore, opts: { includeHoldout?: boolean } = {}): FailurePredictorModel {
  const includeHoldout = opts.includeHoldout === true;
  const rows = store.db.all<any>(
    `SELECT id, provider_id, model_id, variant, category, difficulty, success, cost_usd, error_class, tokens_input, tokens_output, cache_read, tokens_reasoning, meta_json, created_at
     FROM runs WHERE verified = 1 AND source = 'benchmark' AND source NOT LIKE '%aborted%' ${includeHoldout ? "" : "AND COALESCE(split,'') != 'holdout'"} ORDER BY id`,
  );
  const stats: FailurePredictorModel["stats"] = { model: {}, modelCategory: {}, category: {}, difficulty: {} };
  const global = { n: 0, s: 0, op: 0 };
  const inc = (map: Record<string, { n: number; s: number; op: number }>, k: string, ok: boolean, op: boolean) => {
    const x = (map[k] ??= { n: 0, s: 0, op: 0 });
    x.n += 1; if (ok) x.s += 1; if (op) x.op += 1;
  };
  const incModel = (p: string, m: string, variant: string | null | undefined, ok: boolean, op: boolean, cost: number) => {
    const keys = [modelKeyOf(p, m, variant)];
    if (variant) keys.push(modelBaseKey(p, m));
    for (const k of keys) {
      const x = (stats.model[k] ??= { n: 0, s: 0, op: 0, costSum: 0, costN: 0 });
      x.n += 1; if (ok) x.s += 1; if (op) x.op += 1;
      if (Number.isFinite(cost) && cost > 0) { x.costSum += cost; x.costN += 1; }
    }
  };
  const parsedRows: Array<{ r: any; ok: boolean; op: boolean; free: boolean }> = [];
  for (const r of rows) {
    const ok = Number(r.success) === 1;
    const op = isOpIncident(r);
    const entry = store.getModel?.(r.provider_id, r.model_id);
    const free = entry?.free === true || Number(r.cost_usd ?? 0) === 0;
    parsedRows.push({ r, ok, op, free });
    global.n += 1; if (ok) global.s += 1; if (op) global.op += 1;
    const cat = String(r.category ?? "unknown");
    inc(stats.category, cat, ok, op);
    inc(stats.modelCategory, catModelKey(r.provider_id, r.model_id, r.variant, cat), ok, op);
    inc(stats.difficulty, String(r.difficulty ?? "?"), ok, op);
    incModel(r.provider_id, r.model_id, r.variant, ok, op, Number(r.cost_usd ?? 0));
  }
  const globalPrior = smoothed(global, 0.6, 6);
  const n = parsedRows.length;

  // Fit logistic calibration using leave-one-out group counts so a row never predicts itself.
  let weights: PredictorWeights = { ...DEFAULT_WEIGHTS };
  let calibrated = false;
  let brierInSample: number | null = null;
  if (n >= 24) {
    const X: number[][] = [];
    const Y: number[] = [];
    for (const { r, ok, op, free } of parsedRows) {
      const p = r.provider_id, m = r.model_id, v = r.variant, cat = String(r.category ?? "unknown");
      const gMinus = { n: global.n - 1, s: global.s - (ok ? 1 : 0) };
      const prior = smoothed(gMinus, 0.6, 6);
      const leave = (map: Record<string, { n: number; s: number }>, k: string) => {
        const x = map[k];
        if (!x) return prior;
        return smoothed({ n: Math.max(0, x.n - 1), s: Math.max(0, x.s - (ok ? 1 : 0)) }, prior, 4);
      };
      const baseKey = variantStatsKey(stats.model, p, m, v);
      const pModel = baseKey ? leave(stats.model, baseKey) : prior;
      const cmKey = catModelKey(p, m, v, cat);
      const pMC = stats.modelCategory[cmKey] ? leave(stats.modelCategory, cmKey) : pModel;
      const pCat = leave(stats.category, cat);
      const pDiff = leave(stats.difficulty, String(r.difficulty ?? "?"));
      const ctxRisk = contextRiskOf({ category: cat, difficulty: Number(r.difficulty ?? 2), contextTokens: Number(r.tokens_input ?? 0) + Number(r.cache_read ?? 0) + Number(r.tokens_output ?? 0) }, 128_000);
      const toolRisk = toolRiskOf({ category: cat, difficulty: Number(r.difficulty ?? 2), toolHeavy: cat === "tool_output_heavy" || cat === "mcp_tool_calling" }, pCat);
      const opRisk = clamp((stats.model[baseKey ?? modelBaseKey(p, m)]?.n ? (stats.model[baseKey ?? modelBaseKey(p, m)].op - (op ? 1 : 0)) / Math.max(1, stats.model[baseKey ?? modelBaseKey(p, m)].n - 1) : 0.05) + 0.02, 0, 0.95);
      X.push([1, pModel, pMC, pCat, pDiff, free ? 1 : 0, Number(r.difficulty ?? 2) / 4, ctxRisk, toolRisk, opRisk]);
      Y.push(ok ? 1 : 0);
    }
    // Gradient descent on logistic loss with light L2 (deterministic init).
    const w = [0.1, 2.0, 1.8, 0.8, 1.0, 0, -0.3, -1.2, -1.0, -1.8];
    const lr = 0.06, l2 = 0.004, epochs = 160;
    for (let ep = 0; ep < epochs; ep++) {
      const grad = new Array(w.length).fill(0);
      for (let i = 0; i < X.length; i++) {
        let z = 0; for (let j = 0; j < w.length; j++) z += w[j] * X[i][j];
        const err = sigmoid(z) - Y[i];
        for (let j = 0; j < w.length; j++) grad[j] += err * X[i][j];
      }
      for (let j = 0; j < w.length; j++) w[j] -= lr * (grad[j] / X.length + (j === 0 ? 0 : l2 * w[j]));
    }
    weights = { bias: w[0], pModel: w[1], pModelCategory: w[2], pCategory: w[3], pDifficulty: w[4], free: w[5], difficulty: w[6], contextRisk: w[7], toolRisk: w[8], opRisk: w[9] };
    calibrated = true;
    let brier = 0;
    for (let i = 0; i < X.length; i++) {
      let z = 0; for (let j = 0; j < w.length; j++) z += w[j] * X[i][j];
      const p = sigmoid(z);
      brier += (p - Y[i]) ** 2;
    }
    brierInSample = Number((brier / X.length).toFixed(5));
  }
  return {
    trainedAt: new Date().toISOString(), includeHoldout, nTraining: n, global, weights, calibrated, brierInSample, stats,
    notes: [
      includeHoldout ? "Trained WITH holdout rows (reporting/diagnostic only)." : "Learning-safe: holdout splits excluded.",
      calibrated ? "Logistic calibration fitted with leave-one-out group features; brierInSample is in-sample (optimistic)." : "Too few training rows: Bayesian-smoothed heuristic weights used (not logistic-calibrated).",
      "Predictions are decision heuristics over measured benchmark rows, not guarantees; operational free-provider access can change outside the data.",
    ],
  };
}

function variantStatsKey(map: Record<string, { n: number }>, p: string, m: string, variant: string | null | undefined): string | null {
  const vk = modelKeyOf(p, m, variant);
  if (map[vk]?.n) return vk;
  const bk = modelBaseKey(p, m);
  if (map[bk]?.n) return bk;
  return null;
}

export function predictCandidate(model: FailurePredictorModel, input: PredictorCandidateInput, task: PredictorTaskFeatures, opts: SelectorOptions = {}): CandidatePrediction {
  const category = task.category || "unknown";
  const difficulty = String(task.difficulty ?? 2);
  const prior = smoothed(model.global, 0.6, 6);
  const baseKeyAcc = (() => {
    const vk = modelKeyOf(input.providerID, input.modelID, input.variant);
    const bk = modelBaseKey(input.providerID, input.modelID);
    const v = model.stats.model[vk];
    const b = model.stats.model[bk];
    // blend variant-specific and model-level evidence
    const vn = v?.n ?? 0, bn = b?.n ?? 0;
    if (!vn && !bn) return { n: 0, s: 0, p: prior, op: 0, costSum: 0, costN: 0 };
    const n = vn + bn; const s = (v?.s ?? 0) + (b?.s ?? 0); const op = (v?.n ?? 0) + (b?.n ?? 0) > 0 ? ((v?.op ?? 0) * vn + (b?.op ?? 0) * bn) / Math.max(1, vn + bn) : 0;
    const costSum = (v?.costSum ?? 0) + (b?.costSum ?? 0); const costN = (v?.costN ?? 0) + (b?.costN ?? 0);
    return { n, s, p: smoothed({ n, s }, prior, 4), op, costSum, costN };
  })();
  const m = model.stats.model[modelKeyOf(input.providerID, input.modelID, input.variant)] ?? model.stats.model[modelBaseKey(input.providerID, input.modelID)];
  const cm = model.stats.modelCategory[catModelKey(input.providerID, input.modelID, input.variant, category)] ?? model.stats.modelCategory[catModelKey(input.providerID, input.modelID, null, category)];
  const cat = model.stats.category[category];
  const diff = model.stats.difficulty[difficulty];
  const pModel = smoothed(m, prior, 4);
  const pMC = cm ? smoothed(cm, pModel, 4) : pModel;
  const pCat = smoothed(cat, prior, 4);
  const pDiff = smoothed(diff, prior, 4);
  const ctxRisk = contextRiskOf(task, input.contextLimit);
  const toolRisk = toolRiskOf(task, pCat);
  const opRate = m ? m.op / Math.max(1, m.n) : 0.05;
  const opRisk = clamp(Math.max(opRate, input.operationalRiskOverride ?? 0), 0, 0.98);
  const reasoningRisk = reasoningRiskOf(task, input.variant ?? input.reasoning);
  const diffNorm = Math.max(0, Math.min(1.5, Number(task.difficulty ?? 2) / 3));

  let p: number;
  if (model.calibrated && model.nTraining >= 24) {
    const f = featureVector(model.weights, {
      pModel, pModelCategory: pMC, pCategory: pCat, pDifficulty: pDiff, free: input.free ? 1 : 0, difficulty: diffNorm,
      contextRisk: ctxRisk, toolRisk, opRisk,
    });
    const w = model.weights;
    const z = w.bias * f[0] + w.pModel * f[1] + w.pModelCategory * f[2] + w.pCategory * f[3] + w.pDifficulty * f[4] + w.free * f[5] + w.difficulty * f[6] + w.contextRisk * f[7] + w.toolRisk * f[8] + w.opRisk * f[9];
    p = sigmoid(z);
    // Apply reasoning-specific penalty (not part of learned vector) multiplicatively bounded.
    p *= 1 - reasoningRisk * 0.45;
  } else {
    p = 0.3 * pMC + 0.25 * pModel + 0.2 * pCat + 0.15 * pDiff + 0.1 * prior;
    p *= (1 - reasoningRisk * 0.35) * (1 - ctxRisk * 0.35) * (1 - toolRisk * 0.2) * (1 - opRisk * 0.5);
  }
  // Operational circuit-open override strongly suppresses success probability.
  if ((input.operationalRiskOverride ?? 0) >= 0.9) p *= 0.15;
  const pFirstTry = clamp(p, 0.01, 0.98);
  const maxAttempts = Math.max(1, opts.maxAttemptsPerCandidate ?? 1);
  const expectedAttempts = maxAttempts === 1 ? 1 : (1 - (1 - pFirstTry) ** maxAttempts) / pFirstTry;
  const pCompletion = clamp(1 - (1 - pFirstTry) ** maxAttempts, 0.01, 0.995);
  // Average list-price attempt cost from data when caller doesn't provide one; free = 0.
  let attemptCost = input.estimatedAttemptCostUsd;
  if (attemptCost === undefined) {
    if (input.free) attemptCost = 0;
    else if (baseKeyAcc.costN > 0) attemptCost = baseKeyAcc.costSum / baseKeyAcc.costN;
    else attemptCost = 0.003;
  }
  const verificationCost = Math.max(0, opts.verificationCostUsd ?? 0);
  const expectedRetryCost = attemptCost * Math.max(0, expectedAttempts - 1);
  const expectedTotalCost = attemptCost * expectedAttempts + verificationCost;
  const qualityFailureRisk = clamp(1 - pFirstTry, 0, 0.99);
  const reasons: string[] = [];
  reasons.push(`smoothed p(model=${pModel.toFixed(2)}, model×cat=${pMC.toFixed(2)}, cat=${pCat.toFixed(2)}, diff=${pDiff.toFixed(2)}, global=${prior.toFixed(2)})`);
  reasons.push(`risks: reasoning=${reasoningRisk.toFixed(2)} context=${ctxRisk.toFixed(2)} tool=${toolRisk.toFixed(2)} operational=${opRisk.toFixed(2)}`);
  if (!model.calibrated) reasons.push("uncalibrated fallback weights (nTraining < 24)");
  if (input.free) reasons.push("free candidate: list-price attempt cost $0; operational availability must be verified separately");
  return {
    modelKey: modelKeyOf(input.providerID, input.modelID, input.variant), providerID: input.providerID, modelID: input.modelID, variant: input.variant ?? null, free: input.free,
    pFirstTrySuccess: Number(pFirstTry.toFixed(4)), pCompletionSuccess: Number(pCompletion.toFixed(4)),
    expectedAttempts: Number(expectedAttempts.toFixed(3)), estimatedAttemptCostUsd: Number(attemptCost.toFixed(6)),
    expectedRetryCostUsd: Number(expectedRetryCost.toFixed(6)), expectedVerificationCostUsd: Number(verificationCost.toFixed(6)),
    expectedTotalCompletionCostUsd: Number(expectedTotalCost.toFixed(6)),
    costPerVerifiedSuccessUsd: pCompletion > 0 ? Number((expectedTotalCost / pCompletion).toFixed(6)) : null,
    risks: { requiredReasoningRisk: Number(reasoningRisk.toFixed(3)), contextRisk: Number(ctxRisk.toFixed(3)), toolFailureRisk: Number(toolRisk.toFixed(3)), operationalErrorRisk: Number(opRisk.toFixed(3)), qualityFailureRisk: Number(qualityFailureRisk.toFixed(3)) },
    reasons,
    stats: { nModel: m?.n ?? 0, nModelCategory: cm?.n ?? 0, nCategory: cat?.n ?? 0, nDifficulty: diff?.n ?? 0, pModel: Number(pModel.toFixed(4)), pModelCategory: Number(pMC.toFixed(4)), pCategory: Number(pCat.toFixed(4)), pDifficulty: Number(pDiff.toFixed(4)), pGlobal: Number(prior.toFixed(4)), opIncidentRate: Number(opRate.toFixed(3)), avgCostUsd: baseKeyAcc.costN ? Number((baseKeyAcc.costSum / baseKeyAcc.costN).toFixed(6)) : 0 },
  };
}

export function selectV9Candidates(model: FailurePredictorModel, candidates: PredictorCandidateInput[], task: PredictorTaskFeatures, opts: SelectorOptions = {}): SelectionResult {
  const allowFree = opts.allowFree !== false;
  const allowPaid = opts.allowPaid !== false;
  const strategy = opts.strategy ?? "expected-cost";
  const eligible = candidates.filter((c) => (c.free ? allowFree : allowPaid));
  const predictions = eligible.map((c) => predictCandidate(model, c, task, opts));
  const notes: string[] = [];
  const ranked = [...predictions].sort((a, b) => {
    if (strategy === "quality") return b.pCompletionSuccess - a.pCompletionSuccess || a.expectedTotalCompletionCostUsd - b.expectedTotalCompletionCostUsd;
    if (strategy === "balanced") {
      const sa = a.pCompletionSuccess - Math.min(1, a.expectedTotalCompletionCostUsd / 0.02) * 0.35;
      const sb = b.pCompletionSuccess - Math.min(1, b.expectedTotalCompletionCostUsd / 0.02) * 0.35;
      return sb - sa || a.expectedTotalCompletionCostUsd - b.expectedTotalCompletionCostUsd;
    }
    return (a.costPerVerifiedSuccessUsd ?? Infinity) - (b.costPerVerifiedSuccessUsd ?? Infinity) || b.pCompletionSuccess - a.pCompletionSuccess;
  });
  const floor = opts.minFirstTrySuccess ?? 0;
  const feasible = ranked.filter((r) => r.pFirstTrySuccess >= floor);
  const pool = feasible.length ? feasible : ranked;
  let recommended: CandidatePrediction | null = pool[0] ?? null;
  if (recommended && !recommended.free && opts.paidAttemptCapUsd !== undefined && recommended.expectedTotalCompletionCostUsd > opts.paidAttemptCapUsd) {
    notes.push(`paid recommended cost ${recommended.expectedTotalCompletionCostUsd} exceeds cap ${opts.paidAttemptCapUsd}; falling back to best free candidate`);
    recommended = pool.find((r) => r.free) ?? null;
  }
  const freeRecommended = pool.find((r) => r.free) ?? null;
  const paidRecommended = [...pool].filter((r) => !r.free).sort((a, b) => b.pCompletionSuccess - a.pCompletionSuccess || a.expectedTotalCompletionCostUsd - b.expectedTotalCompletionCostUsd)[0] ?? null;
  if (!predictions.length) notes.push("no eligible candidates under allowFree/allowPaid");
  else if (freeRecommended && paidRecommended) {
    const delta = paidRecommended.pCompletionSuccess - freeRecommended.pCompletionSuccess;
    notes.push(`best free p=${freeRecommended.pFirstTrySuccess}, best paid p=${paidRecommended.pFirstTrySuccess} (delta=${delta.toFixed(3)}); paid list-price attempt cost ~$${paidRecommended.estimatedAttemptCostUsd}`);
  }
  notes.push("Expected costs are list-price proxies only; real Go allowance and free-provider availability must be measured separately.");
  return { ranked, recommended, freeRecommended, paidRecommended, notes };
}

export interface CalibrationReport {
  generatedAt: string;
  includeHoldout: boolean;
  n: number;
  brier: number | null;
  logLoss: number | null;
  accuracy: number | null;
  bins: Array<{ lo: number; hi: number; n: number; meanPredicted: number | null; observed: number | null }>;
  model: FailurePredictorModel;
}

export function calibrationReport(store: PredictorStore, opts: { includeHoldout?: boolean; candidates?: PredictorCandidateInput[]; taskDefaults?: Partial<PredictorTaskFeatures> } = {}): CalibrationReport {
  const includeHoldout = opts.includeHoldout === true;
  const model = trainFailurePredictor(store, { includeHoldout });
  const rows = store.db.all<any>(
    `SELECT id, provider_id, model_id, variant, category, difficulty, success, cost_usd, error_class, tokens_input, tokens_output, cache_read, meta_json, split
     FROM runs WHERE verified = 1 AND source = 'benchmark' AND source NOT LIKE '%aborted%' ${includeHoldout ? "" : "AND COALESCE(split,'') != 'holdout'"} ORDER BY id`,
  );
  const pairs: Array<{ p: number; y: number; free: boolean }> = [];
  const bins = Array.from({ length: 10 }, (_, i) => ({ lo: i / 10, hi: (i + 1) / 10, n: 0, sumP: 0, sumY: 0 }));
  let brier = 0, ll = 0, correct = 0;
  for (const r of rows) {
    const entry = store.getModel?.(r.provider_id, r.model_id);
    const free = entry?.free === true || Number(r.cost_usd ?? 0) === 0;
    const pred = predictCandidate(model, { providerID: r.provider_id, modelID: r.model_id, variant: r.variant, free }, {
      category: String(r.category ?? "unknown"), difficulty: Number(r.difficulty ?? 2),
      contextTokens: Number(r.tokens_input ?? 0) + Number(r.cache_read ?? 0) + Number(r.tokens_output ?? 0),
      toolHeavy: r.category === "tool_output_heavy" || r.category === "mcp_tool_calling", ...(opts.taskDefaults ?? {}),
    });
    const p = pred.pFirstTrySuccess, y = Number(r.success) === 1 ? 1 : 0;
    pairs.push({ p, y, free });
    brier += (p - y) ** 2;
    ll -= y * Math.log(clamp(p)) + (1 - y) * Math.log(clamp(1 - p));
    if ((p >= 0.5 ? 1 : 0) === y) correct += 1;
    const b = bins[Math.min(9, Math.max(0, Math.floor(p * 10)))];
    b.n += 1; b.sumP += p; b.sumY += y;
  }
  const n = pairs.length;
  return {
    generatedAt: new Date().toISOString(), includeHoldout, n,
    brier: n ? Number((brier / n).toFixed(5)) : null,
    logLoss: n ? Number((ll / n).toFixed(5)) : null,
    accuracy: n ? Number((correct / n).toFixed(4)) : null,
    bins: bins.map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, meanPredicted: b.n ? Number((b.sumP / b.n).toFixed(4)) : null, observed: b.n ? Number((b.sumY / b.n).toFixed(4)) : null })),
    model,
  };
}

export function formatPredictionsText(result: SelectionResult): string {
  const lines: string[] = [];
  if (result.recommended) lines.push(`recommended: ${result.recommended.modelKey} | p1=${result.recommended.pFirstTrySuccess} pCompletion=${result.recommended.pCompletionSuccess} | cost/success=$${result.recommended.costPerVerifiedSuccessUsd ?? "n/a"} | expected total=$${result.recommended.expectedTotalCompletionCostUsd}`);
  else lines.push("recommended: none");
  lines.push("");
  lines.push("rank | model | free | p1 | pComp | attempt $ | exp total $ | $/success | risks(r/c/t/o)");
  result.ranked.slice(0, 12).forEach((r, i) => {
    lines.push(`${i + 1}. ${r.modelKey} | ${r.free ? "free" : "paid"} | ${r.pFirstTrySuccess} | ${r.pCompletionSuccess} | $${r.estimatedAttemptCostUsd} | $${r.expectedTotalCompletionCostUsd} | $${r.costPerVerifiedSuccessUsd ?? "n/a"} | ${r.risks.requiredReasoningRisk}/${r.risks.contextRisk}/${r.risks.toolFailureRisk}/${r.risks.operationalErrorRisk}`);
  });
  if (result.notes.length) { lines.push(""); for (const n of result.notes) lines.push(`note: ${n}`); }
  return lines.join("\n");
}
