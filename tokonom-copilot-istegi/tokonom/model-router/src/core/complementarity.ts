import type { RouterStore } from "./store.ts";
import type { PairStats } from "./types.ts";
import { wilsonLower } from "./util.ts";

export function modelPairKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`;
}

/** Map task_id -> success (a task counts as solved if any verified run for the model solved it). */
function outcomesByTask(runs: any[]): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const r of runs) {
    if (!r.task_id) continue;
    const key = r.split ? `${r.split}:${r.task_id}` : r.task_id;
    const prev = map.get(key) ?? false;
    map.set(key, prev || !!r.success);
  }
  return map;
}

export interface KeyFilter {
  providerID: string;
  modelID: string;
  variant?: string;
}

/** Parse "provider/model" or "provider/model#variant" (variant optional). */
export function parseOutcomeKey(key: string): KeyFilter {
  const hash = key.indexOf("#");
  const body = hash >= 0 ? key.slice(0, hash) : key;
  const variant = hash >= 0 ? key.slice(hash + 1) : undefined;
  const slash = body.indexOf("/");
  if (slash <= 0) return { providerID: body, modelID: "" };
  return { providerID: body.slice(0, slash), modelID: body.slice(slash + 1), ...(variant ? { variant } : {}) };
}

export function modelLevelKey(key: string): string {
  const k = parseOutcomeKey(key);
  return `${k.providerID}/${k.modelID}`;
}

function runsForKey(store: RouterStore, key: string, split?: string): any[] {
  const k = parseOutcomeKey(key);
  const filters: any = { verified: true, providerID: k.providerID, modelID: k.modelID };
  if (k.variant !== undefined) filters.variant = k.variant;
  if (split) filters.split = split;
  return store.listRuns(filters);
}

export function pairStats(store: RouterStore, aKey: string, bKey: string, split?: string): PairStats {
  const oa = outcomesByTask(runsForKey(store, aKey, split));
  const ob = outcomesByTask(runsForKey(store, bKey, split));
  let n = 0, aOnly = 0, bOnly = 0, both = 0, neither = 0;
  for (const [task, sa] of oa) {
    if (!ob.has(task)) continue;
    const sb = ob.get(task)!;
    n++;
    if (sa && sb) both++;
    else if (sa && !sb) aOnly++;
    else if (!sa && sb) bOnly++;
    else neither++;
  }
  const failsA = bOnly + neither;
  const rawRecovery = failsA > 0 ? bOnly / failsA : 0;
  const pB = n > 0 ? (bOnly + both) / n : 0;
  const pA = n > 0 ? (aOnly + both) / n : 0;
  const denom = Math.sqrt((both + bOnly) * (both + aOnly) * (neither + bOnly) * (neither + aOnly));
  const phi = n > 0 && denom > 0 ? (both * neither - bOnly * aOnly) / denom : 0;
  const union = n > 0 ? (both + aOnly + bOnly) / n : 0;
  return {
    a: aKey,
    b: bKey,
    n,
    aOnly,
    bOnly,
    both,
    neither,
    pBGivenAFail: rawRecovery,
    pBGivenAFailLower: failsA > 0 ? wilsonLower(bOnly, failsA, 1.0) : 0,
    uniqueB: bOnly,
    jointFailure: n > 0 ? neither / n : 0,
    phi,
    lift: rawRecovery - pB,
    unionSuccess: union,
  };
}

export interface ConditionalRecovery {
  failed: string[];
  candidate: string;
  /** Tasks where all failed models failed AND the candidate has a verified run. */
  opportunities: number;
  successes: number;
  rawRate: number | null;
  lowerBound: number;
  smoothed: number;
  prior: number;
  lowConfidence: boolean;
  reason: string;
}

/**
 * Multi-model conditional recovery: P(candidate succeeds | all models in failedKeys failed).
 * Only tasks where every failed model has an outcome and all of them failed are counted;
 * missing samples are never turned into probabilities (prior-only, flagged lowConfidence).
 */
function failedSignatureTasks(runs: any[], signature: string): Set<string> {
  const set = new Set<string>();
  for (const r of runs) {
    if (r.success) continue;
    if (String(r.failure_signature ?? "") !== signature) continue;
    if (!r.task_id) continue;
    set.add(r.split ? `${r.split}:${r.task_id}` : r.task_id);
  }
  return set;
}

export function conditionalRecoveryStats(store: RouterStore, failedKeys: string[], candidateKey: string, priorSuccess: number, split?: string, failureSignature?: string): ConditionalRecovery {
  const failed = failedKeys.map(modelLevelKey);
  const candOutcomes = outcomesByTask(runsForKey(store, candidateKey, split));
  const failedMaps = failed.map((k) => outcomesByTask(runsForKey(store, k, split)));
  let opportunities = 0;
  let successes = 0;
  if (failureSignature) {
    // Failure-signature recovery: only tasks where every failed model has a failed run carrying this signature.
    const sigSets = failed.map((k) => failedSignatureTasks(runsForKey(store, k, split), failureSignature));
    if (sigSets.length > 0) {
      for (const [task, candOk] of candOutcomes) {
        if (!sigSets.every((s) => s.has(task))) continue;
        opportunities++;
        if (candOk) successes++;
      }
    }
  } else if (failedMaps.length > 0) {
    for (const [task, candOk] of candOutcomes) {
      if (!failedMaps.every((m) => m.has(task) && m.get(task) === false)) continue;
      opportunities++;
      if (candOk) successes++;
    }
  }
  const prior = Math.max(0.05, priorSuccess);
  const smoothed = (successes + 2 * prior) / (opportunities + 2);
  const rawRate = opportunities > 0 ? successes / opportunities : null;
  return {
    failed,
    candidate: candidateKey,
    opportunities,
    successes,
    rawRate,
    lowerBound: opportunities > 0 ? wilsonLower(successes, opportunities, 1.0) : 0,
    smoothed,
    prior,
    lowConfidence: opportunities < 5,
    reason:
      opportunities > 0
        ? `P(${candidateKey} | ${failed.join(" & ")} failed) = ${successes}/${opportunities} (lower ${wilsonLower(successes, opportunities, 1.0).toFixed(2)}, smoothed ${smoothed.toFixed(2)}${opportunities < 5 ? ", low confidence n<5" : ""})`
        : `no task where [${failed.join(", ")}] all failed and ${candidateKey} has a verified run; prior-only estimate ${smoothed.toFixed(2)} (low confidence)`,
  };
}

export interface RecoveryEstimate {
  candidate: string;
  pair: PairStats | null;
  smoothed: number;
  unique: number;
  n: number;
  reason: string;
}

/**
 * Conditional recovery estimate P(candidate succeeds | failed failed) with Beta smoothing
 * toward candidate's prior success probability (quality prior).
 */
export function recoveryEstimate(store: RouterStore, failedKey: string, candidateKey: string, priorSuccess: number, split?: string): RecoveryEstimate {
  const pair = pairStats(store, failedKey, candidateKey, split);
  const failures = pair.bOnly + pair.neither;
  const alpha = 2;
  const smoothed = (pair.bOnly + alpha * Math.max(0.05, priorSuccess)) / (failures + alpha);
  return {
    candidate: candidateKey,
    pair,
    smoothed,
    unique: pair.bOnly,
    n: failures,
    reason: failures > 0 ? `${pair.bOnly}/${failures} recovery attempts succeeded (phi=${pair.phi.toFixed(2)}, unique=${pair.bOnly})` : `no paired samples; prior-only recovery estimate ${smoothed.toFixed(2)}`,
  };
}

export function listPairStats(store: RouterStore, split?: string): PairStats[] {
  const runs = store.listRuns({ verified: true, ...(split ? { split } : {}) });
  const models = Array.from(new Set(runs.map((r) => `${r.provider_id}/${r.model_id}`))).sort();
  const out: PairStats[] = [];
  for (let i = 0; i < models.length; i++) {
    for (let j = 0; j < models.length; j++) {
      if (i === j) continue;
      const s = pairStats(store, models[i], models[j], split);
      if (s.n > 0) out.push(s);
    }
  }
  return out;
}
