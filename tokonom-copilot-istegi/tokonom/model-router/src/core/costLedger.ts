import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterStore } from "./store.ts";
import { getGlobalSettings } from "./settings.ts";
import { remainingUsd } from "./quota.ts";
import { round } from "./util.ts";

/**
 * V6 comprehensive cost ledger + release-gate primitives.
 * Separates: (1) list-price token proxy from measured tokens, (2) real Go allowance (meter window,
 * only usable when no reset/contamination), (3) native/surrogate/Tokonom evidence proxies,
 * (4) normalized $100 scenario projections (never presented as measured real workload).
 * No paid calls and no LLM calls are made here.
 */

export type GateStatus = "PASS" | "FAIL" | "NOT_MEASURED" | "BLOCKED";
export type CostStatus = "MEASURED_PROXY" | "MEASURED_REAL" | "NOT_MEASURED" | "MODELED_PROXY";

export interface ModelCostRow {
  model: string;
  free: boolean;
  runs: number;
  successes: number;
  failed: number;
  operational: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  listPriceCostUsd: number;
  effectiveCostPerSuccessUsd: number | null;
  listPriceCostPerSuccessUsd: number | null;
}

export interface CounterfactualRow {
  model: string;
  runs: number;
  successes: number;
  actualListCostUsd: number;
  deepseekPaidCounterfactualUsd: number;
  proxySavingsUsd: number;
  proxySavingsPct: number | null;
}

export interface SavingsLevel {
  percent: number;
  status: GateStatus;
  measuredRealSavingPct: number | null;
  proxySavingPct: number | null;
  modeledProjectedCostFrom100Usd: number | null;
  reason: string;
}

export interface CostLedgerReport {
  generatedAt: string;
  controller: "v6-cost-ledger";
  note: string;
  benchmark: {
    runs: number;
    verifiedSuccesses: number;
    failedRuns: number;
    operationalFailures: number;
    listPriceTotalUsd: number;
    costOnSuccessfulRunsUsd: number;
    costOnFailedRunsUsd: number;
    effectiveListPricePerVerifiedSuccessUsd: number | null;
    freeRuns: number;
    freeSuccesses: number;
    paidRuns: number;
    paidSuccesses: number;
    freeShareOfVerifiedSuccessesPct: number | null;
    byModel: ModelCostRow[];
  };
  counterfactual: {
    label: string;
    status: CostStatus;
    baseline: string;
    actualListPriceTotalUsd: number;
    allDeepSeekPaidProxyUsd: number;
    proxySavingUsd: number;
    proxySavingPct: number | null;
    byModel: CounterfactualRow[];
    caveat: string;
  };
  realAllowance: {
    status: CostStatus;
    meterWindowDropUsd: number | null;
    remainingFirstUsd: number | null;
    remainingLastUsd: number | null;
    resetBetweenSnapshots: boolean;
    reason: string;
  };
  otherCosts: {
    modeTransitions: number;
    modeTransitionCostUsd: number;
    masterSwitches: number;
    masterSwitchCostUsd: number;
    workerEstimateUsd: number;
    routerOverheadMsTotal: number;
    routerOverheadMsAvg: number | null;
    verificationUsd: number;
    verificationNote: string;
    cacheWriteTokensBenchmark: number;
  };
  tokonom: {
    dir: string | null;
    present: boolean;
    arms: Array<{ file: string; profile: string; records: number; passRecords: number; avgEstimatedTokens: number; avgGrossTokens: number; avgListPriceProxyUsd: number; effectiveProxyPerPassUsd: number | null; surrogateModel: string }>;
    caveat: string;
  };
  optimization: { decisions: number; outcomes: number; verifiedOutcomes: number; combos: number };
  scenario: {
    baselineUsd: number;
    targetMaxUsd: number;
    targetSavingPct: number;
    status: CostStatus;
    measuredRealSavingPct: number | null;
    proxySavingPct: number | null;
    modeledProxyCostFrom100Usd: number | null;
    qualityGate: GateStatus;
    qualityNote: string;
    reason: string;
  };
  savingsLevels: SavingsLevel[];
  releaseGate: { status: GateStatus; maxVerifiedLevelPct: number | null; blockers: string[]; reasons: string[] };
}

const DEEPSEEK_INPUT_PER_M = 0.15;
const DEEPSEEK_OUTPUT_PER_M = 0.6;
const DEEPSEEK_CACHE_READ_PER_M = 0.003;

export function deepseekCounterfactualUsd(inputTokens: number, outputTokens: number, cacheRead: number): number {
  return (Number(inputTokens ?? 0) * DEEPSEEK_INPUT_PER_M + Number(outputTokens ?? 0) * DEEPSEEK_OUTPUT_PER_M + Number(cacheRead ?? 0) * DEEPSEEK_CACHE_READ_PER_M) / 1_000_000;
}

export function buildCostLedger(store: RouterStore, opts: { tokonomDir?: string | null; tokonomSummaries?: Array<{ file: string; profile: string; records: number; passRecords: number; avgEstimatedTokens: number; avgGrossTokens: number; avgListPriceProxyUsd?: number; effectiveListPriceProxyPerPassUsd?: number | null; surrogateModel: string }> } = {}): CostLedgerReport {
  const settings = getGlobalSettings(store);
  const rows = store.db.all<any>("SELECT * FROM runs WHERE verified = 1 AND source IN ('benchmark','v7_aborted','v8_aborted') ORDER BY id");
  const byModelMap = new Map<string, ModelCostRow>();
  const cfMap = new Map<string, CounterfactualRow>();
  let totalList = 0, successCost = 0, failCost = 0, runs = 0, successes = 0, failed = 0, operational = 0;
  let freeRuns = 0, freeSuccesses = 0, paidRuns = 0, paidSuccesses = 0, cacheWrite = 0;
  let allDs = 0;
  for (const r of rows) {
    runs += 1;
    const key = `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`;
    const baseKey = `${r.provider_id}/${r.model_id}`;
    const model = store.getModel(r.provider_id, r.model_id);
    const free = !!model?.free;
    const ok = !!r.success;
    const op = r.error_class === "timeout" || r.error_class === "agent_error";
    if (ok) { successes += 1; successCost += Number(r.cost_usd ?? 0); if (free) freeSuccesses += 1; else paidSuccesses += 1; }
    else { failed += 1; failCost += Number(r.cost_usd ?? 0); if (op) operational += 1; }
    totalList += Number(r.cost_usd ?? 0);
    if (free) freeRuns += 1; else paidRuns += 1;
    cacheWrite += Number(r.cache_write ?? 0);
    const inp = Number(r.tokens_input ?? 0), out = Number(r.tokens_output ?? 0), reas = Number(r.tokens_reasoning ?? 0), cr = Number(r.cache_read ?? 0);
    const ds = deepseekCounterfactualUsd(inp, out, cr);
    allDs += ds;
    const cur = byModelMap.get(baseKey) ?? { model: baseKey, free, runs: 0, successes: 0, failed: 0, operational: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, listPriceCostUsd: 0, effectiveCostPerSuccessUsd: null, listPriceCostPerSuccessUsd: null };
    cur.runs += 1;
    if (ok) cur.successes += 1; else cur.failed += 1;
    if (!ok && op) cur.operational += 1;
    cur.inputTokens += inp; cur.outputTokens += out; cur.reasoningTokens += reas; cur.cacheReadTokens += cr; cur.cacheWriteTokens += Number(r.cache_write ?? 0);
    cur.listPriceCostUsd += Number(r.cost_usd ?? 0);
    byModelMap.set(baseKey, cur);
    const cf = cfMap.get(baseKey) ?? { model: baseKey, runs: 0, successes: 0, actualListCostUsd: 0, deepseekPaidCounterfactualUsd: 0, proxySavingsUsd: 0, proxySavingsPct: null };
    cf.runs += 1; if (ok) cf.successes += 1; cf.actualListCostUsd += Number(r.cost_usd ?? 0); cf.deepseekPaidCounterfactualUsd += ds;
    cfMap.set(baseKey, cf);
    void key;
  }
  const byModel = Array.from(byModelMap.values()).map((m) => ({
    ...m,
    listPriceCostUsd: round(m.listPriceCostUsd, 6),
    effectiveCostPerSuccessUsd: m.successes > 0 ? round(m.listPriceCostUsd / m.successes, 6) : null,
    listPriceCostPerSuccessUsd: m.successes > 0 ? round(m.listPriceCostUsd / m.successes, 6) : null,
  })).sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
  const cfByModel = Array.from(cfMap.values()).map((x) => {
    const savings = x.deepseekPaidCounterfactualUsd - x.actualListCostUsd;
    return { ...x, actualListCostUsd: round(x.actualListCostUsd, 6), deepseekPaidCounterfactualUsd: round(x.deepseekPaidCounterfactualUsd, 6), proxySavingsUsd: round(savings, 6), proxySavingsPct: x.deepseekPaidCounterfactualUsd > 0 ? round((savings / x.deepseekPaidCounterfactualUsd) * 100, 2) : null };
  }).sort((a, b) => a.model.localeCompare(b.model));

  // Meter window: only compute real drop when no reset between first/last snapshots (same logic as mr costs).
  const snaps = store.db.all<any>("SELECT id, created_at, rolling_pct, weekly_pct, monthly_pct, rolling_reset, weekly_reset, monthly_reset, limited FROM quota_snapshots ORDER BY id");
  const snapObj = (r: any): any => r ? ({ capturedAt: Number(r.created_at), source: "cache", rolling: { percent: Number(r.rolling_pct), limited: !!r.limited, resetsAt: Number(r.rolling_reset) }, weekly: { percent: Number(r.weekly_pct), limited: !!r.limited, resetsAt: Number(r.weekly_reset) }, monthly: { percent: Number(r.monthly_pct), limited: !!r.limited, resetsAt: Number(r.monthly_reset) } }) : null;
  const first = snaps.length ? snapObj(snaps[0]) : null, last = snaps.length ? snapObj(snaps[snaps.length - 1]) : null;
  const firstRem = first ? remainingUsd(first, settings) : null, lastRem = last ? remainingUsd(last, settings) : null;
  const resetBetween = !!(first && last && (Number(last.rolling.resetsAt) !== Number(first.rolling.resetsAt) || Number(last.weekly.resetsAt) !== Number(first.weekly.resetsAt) || Number(last.monthly.resetsAt) !== Number(first.monthly.resetsAt)));
  const meterDrop = firstRem !== null && lastRem !== null && !resetBetween ? round(Math.max(0, firstRem - lastRem), 4) : null;
  const realAllowanceStatus: CostStatus = meterDrop !== null ? "MEASURED_REAL" : "NOT_MEASURED";
  const realAllowanceReason = meterDrop === null
    ? "Go meter window crosses a reset (or snapshots unavailable) and includes active-session/stray/all activity; meter resolution is 1% integer; cannot attribute real Go allowance to benchmark successes."
    : "Meter window drop without reset; still includes all activity in the window (not isolated benchmark-only unless traffic is exclusive).";

  const transitions = store.adaptiveTransitionSummary();
  const workerRows = store.db.all<any>("SELECT provider_id, model_id, tokens_input, tokens_output FROM worker_delegations WHERE status = 'ok'");
  let workerEstimate = 0;
  for (const w of workerRows) {
    const m = store.getModel(w.provider_id ?? "", w.model_id ?? "");
    if (m && !m.free) workerEstimate += (Number(w.tokens_input ?? 0) * m.input + Number(w.tokens_output ?? 0) * m.output) / 1_000_000;
  }
  const lat = store.db.get<any>("SELECT COUNT(*) n, AVG(latency_ms) avg, COALESCE(SUM(latency_ms),0) sum FROM route_decisions WHERE latency_ms IS NOT NULL");

  const tokonomArms: CostLedgerReport["tokonom"]["arms"] = (opts.tokonomSummaries ?? []).map((a) => {
    const est = Number((a as any).avgListPriceProxyUsd ?? 0);
    const eff = a.passRecords > 0 ? round((est * a.records) / a.passRecords, 6) : null;
    return { file: a.file, profile: a.profile, records: a.records, passRecords: a.passRecords, avgEstimatedTokens: a.avgEstimatedTokens, avgGrossTokens: a.avgGrossTokens, avgListPriceProxyUsd: round(est, 6), effectiveProxyPerPassUsd: eff, surrogateModel: a.surrogateModel };
  });
  const opt = store.optimizationSummary();

  const proxySavings = allDs > 0 ? (allDs - totalList) / allDs * 100 : null;
  const modeled = proxySavings !== null ? 100 * (1 - proxySavings / 100) : null;
  const qualityGate = "NOT_MEASURED" as GateStatus;
  const qualityNote = "Fresh holdout paid DeepSeek 6/7 vs free SubQ 4/7 (2 operational); Muse Ember-only, dynamic reasoning and final unified router not measured on complete holdout. No quality parity/regression gate can PASS.";
  const blockers: string[] = [];
  if (realAllowanceStatus !== "MEASURED_REAL") blockers.push("real Go allowance per verified success NOT MEASURED (meter reset/contamination)");
  if (qualityGate !== "PASS") blockers.push("quality parity vs DeepSeek-only NOT VERIFIED on complete holdout");
  blockers.push("Muse Ember, dynamic reasoning, Tokonom combined E-K arms NOT MEASURED on same tasks");
  blockers.push("Tokonom evidence is surrogate DeepSeek; target free model has 0 records");
  blockers.push("quota pressure critical; no additional paid benchmark authorized");
  const levels = [30, 50, 70, 80, 90, 95].map((pct) => ({
    percent: pct, status: "NOT_MEASURED" as GateStatus,
    measuredRealSavingPct: null, proxySavingPct: proxySavings === null ? null : round(proxySavings, 2),
    modeledProjectedCostFrom100Usd: modeled === null ? null : round(modeled, 2),
    reason: `real Go allowance not measured and quality gate not verified; proxy/modeled savings (${proxySavings === null ? "n/a" : `${proxySavings.toFixed(1)}%`}) cannot satisfy the ${pct}% gate`,
  }));
  return {
    generatedAt: new Date().toISOString(),
    controller: "v6-cost-ledger",
    note: "Effective Cost Per Verified Successful Task is reported with proxy/real/modeled separation. List-price token estimates use measured tokens; real Go allowance requires an isolated meter window without reset/contamination. Failed tasks remain in the denominator for total cost and are not removed to fake savings.",
    benchmark: {
      runs, verifiedSuccesses: successes, failedRuns: failed, operationalFailures: operational,
      listPriceTotalUsd: round(totalList, 6), costOnSuccessfulRunsUsd: round(successCost, 6), costOnFailedRunsUsd: round(failCost, 6),
      effectiveListPricePerVerifiedSuccessUsd: successes > 0 ? round(totalList / successes, 6) : null,
      freeRuns, freeSuccesses, paidRuns, paidSuccesses,
      freeShareOfVerifiedSuccessesPct: successes > 0 ? round((freeSuccesses / successes) * 100, 2) : null,
      byModel,
    },
    counterfactual: {
      label: "MEASURED_TOKEN_PROXY (NOT REAL WORKLOAD): all measured benchmark tokens priced at DeepSeek V4.1 Flash list price vs actual list-price estimate",
      status: "MODELED_PROXY", baseline: "DeepSeek V4.1 Flash paid list price on the same measured tokens",
      actualListPriceTotalUsd: round(totalList, 6), allDeepSeekPaidProxyUsd: round(allDs, 6), proxySavingUsd: round(allDs - totalList, 6),
      proxySavingPct: proxySavings === null ? null : round(proxySavings, 2), byModel: cfByModel,
      caveat: "Normalized $100 scenario is a linear projection of this proxy, not a measured $100 user workload, not real Go allowance, and not controlled for quality/operational exclusions. Do not cite as achieved saving.",
    },
    realAllowance: { status: realAllowanceStatus, meterWindowDropUsd: meterDrop, remainingFirstUsd: firstRem, remainingLastUsd: lastRem, resetBetweenSnapshots: resetBetween, reason: realAllowanceReason },
    otherCosts: {
      modeTransitions: transitions.modeTransitions, modeTransitionCostUsd: transitions.modeCostUsd, masterSwitches: transitions.masterSwitches, masterSwitchCostUsd: transitions.masterSwitchCostUsd,
      workerEstimateUsd: round(workerEstimate, 6), routerOverheadMsTotal: Number(lat?.sum ?? 0), routerOverheadMsAvg: lat && Number(lat.n) > 0 ? round(Number(lat.avg), 2) : null,
      verificationUsd: 0, verificationNote: "local deterministic verifiers consume 0 model tokens; runtime not stored per run", cacheWriteTokensBenchmark: cacheWrite,
    },
    tokonom: {
      dir: opts.tokonomDir ?? null, present: tokonomArms.length > 0, arms: tokonomArms,
      caveat: "Tokonom arms are SURROGATE DeepSeek paid (target free model 0 records), valid-config only; effective proxy is list price per passed record, not real Go allowance. Task set differs from Model Router benchmark.",
    },
    optimization: { decisions: opt.decisions, outcomes: opt.outcomes, verifiedOutcomes: opt.verifiedOutcomes, combos: opt.combos.length },
    scenario: {
      baselineUsd: 100, targetMaxUsd: 10, targetSavingPct: 90, status: proxySavings === null ? "NOT_MEASURED" : "MODELED_PROXY",
      measuredRealSavingPct: null, proxySavingPct: proxySavings === null ? null : round(proxySavings, 2), modeledProxyCostFrom100Usd: modeled === null ? null : round(modeled, 2),
      qualityGate, qualityNote,
      reason: "No measured real-allowed $100 workload with verified quality parity; only measured-token counterfactual proxy and normalized projection exist, and quality gate is NOT_MEASURED.",
    },
    savingsLevels: levels,
    releaseGate: { status: "NOT_MEASURED", maxVerifiedLevelPct: null, blockers, reasons: ["90% goal requires real Go allowance per verified success <= $10 per $100 baseline and quality >= DeepSeek-only; neither is measured/verified.", "Proxy savings are reported separately and cannot PASS release gate."] },
  };
}

/** Convenience for CLI: include actual read-only Tokonom valid arms in the ledger. */
export function costLedgerWithTokonom(store: RouterStore, tokonomDir?: string | null): CostLedgerReport {
  const raw = tokonomDir ? summarizeTokonomFiles(tokonomDir) : [];
  return buildCostLedger(store, { tokonomDir: tokonomDir ?? null, tokonomSummaries: raw });
}

function summarizeTokonomFiles(dir: string): Array<{ file: string; profile: string; records: number; passRecords: number; avgEstimatedTokens: number; avgGrossTokens: number; avgListPriceProxyUsd: number; surrogateModel: string }> {
  const summaries: Array<{ file: string; profile: string; records: number; passRecords: number; avgEstimatedTokens: number; avgGrossTokens: number; avgListPriceProxyUsd: number; surrogateModel: string }> = [];
  try {
    for (const file of ["benchmark/results/champion-fullset.jsonl", "benchmark/results/isolation-valid-3x.jsonl", "benchmark/results/nxlite.jsonl"]) {
      let text = "";
      try { text = readFileSync(join(dir, file), "utf8"); } catch { continue; }
      const by = new Map<string, { recs: number; pass: number; est: number; gross: number; cost: number; model: string }>();
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let r: any; try { r = JSON.parse(line); } catch { continue; }
        const p = String(r.profile ?? "unknown");
        const cur = by.get(p) ?? { recs: 0, pass: 0, est: 0, gross: 0, cost: 0, model: String(r.model_requested ?? "unknown") };
        cur.recs += 1;
        if (r.checks?.passed === true) cur.pass += 1;
        cur.est += Number(r.metrics?.usage?.estimatedTotal ?? 0);
        const t = r.metrics?.session?.tokens ?? {};
        const inp = Number(t.input ?? 0), out = Number(t.output ?? 0), cr = Number(t.cache?.read ?? 0), cw = Number(t.cache?.write ?? 0);
        cur.gross += inp + out + cr + cw;
        cur.cost += (inp * 0.15 + out * 0.6 + cr * 0.003) / 1_000_000;
        by.set(p, cur);
      }
      for (const [profile, x] of by.entries()) summaries.push({ file, profile, records: x.recs, passRecords: x.pass, avgEstimatedTokens: x.recs ? Math.round(x.est / x.recs) : 0, avgGrossTokens: x.recs ? Math.round(x.gross / x.recs) : 0, avgListPriceProxyUsd: x.recs ? x.cost / x.recs : 0, surrogateModel: x.model });
    }
  } catch {}
  return summaries;
}
