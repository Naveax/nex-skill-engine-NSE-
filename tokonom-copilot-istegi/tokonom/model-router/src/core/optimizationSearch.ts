import type { RouterStore } from "./store.ts";
import { round } from "./util.ts";

/**
 * V6 optimization-combination search (offline, deterministic, Bayesian-smoothed).
 * Learns: independent combo quality/tokens/cost, pairwise synergy/conflict, Pareto frontier,
 * quality-gated recommendation. Never evaluates a combo with n<minN as a recommendation.
 * All inputs are verified outcomes only; unverified records are ignored.
 */
export interface ComboObservation {
  id?: number;
  combo: string;
  features: string[];
  modelKey: string;
  category?: string;
  difficulty?: number;
  verified: boolean;
  success: boolean;
  tokens: number;
  costUsd: number;
}

export interface ComboStat {
  combo: string;
  features: string[];
  n: number;
  successes: number;
  smoothedSuccess: number;
  avgTokens: number;
  avgCostUsd: number;
  tokensPerPass: number | null;
  costPerPass: number | null;
  uncertainty: number;
  onParetoFrontier: boolean;
}

export interface PairSynergy {
  a: string;
  b: string;
  combo: string;
  aOnly: string;
  bOnly: string;
  none: string;
  n: number;
  expectedTokens: number | null;
  actualTokens: number;
  tokenSynergyPct: number | null;
  successSynergyPp: number | null;
  kind: "synergy" | "conflict" | "neutral" | "insufficient";
}

export interface OptimizationSearchReport {
  modelKey: string;
  category: string | null;
  verifiedObservations: number;
  ignoredUnverified: number;
  minN: number;
  combos: ComboStat[];
  synergies: PairSynergy[];
  pareto: ComboStat[];
  recommended: ComboStat | null;
  recommendedCombo: string[] | null;
  notes: string[];
}

export function tokensOfRow(r: any): number {
  return Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0) + Number(r.reasoning_tokens ?? 0) + Number(r.cache_read ?? 0) + Number(r.cache_write ?? 0);
}

export function normalizeCombo(combo: string): string[] {
  const raw = String(combo ?? "").trim();
  if (!raw || raw === "none" || raw === "baseline") return [];
  const parts = raw.split(/[+,|]/).map((s) => s.trim()).filter(Boolean);
  const set = new Set<string>();
  for (const p of parts) {
    if (p.endsWith("-off")) { /* explicit off token is not an active feature */ continue; }
    set.add(p);
  }
  return Array.from(set).sort();
}

export function observationsFromStore(store: RouterStore, filter: { modelKey: string; category?: string; minN?: number }): { observations: ComboObservation[]; ignoredUnverified: number } {
  const rows = store.listOptimizationOutcomes({ modelKey: filter.modelKey, verified: undefined, limit: 5000 });
  const observations: ComboObservation[] = [];
  let ignored = 0;
  for (const r of rows) {
    if (filter.category && r.category !== filter.category) continue;
    if (!Number(r.verified)) { ignored += 1; continue; }
    let meta: any = {};
    try { meta = r.meta_json ? JSON.parse(r.meta_json) : {}; } catch {}
    const fromMeta = Array.isArray(meta.features) ? meta.features.map(String) : null;
    const features = fromMeta ?? normalizeCombo(String(r.combo ?? ""));
    observations.push({
      id: Number(r.id), combo: features.join("+") || "none", features, modelKey: String(r.model_key), category: r.category ?? undefined,
      difficulty: r.difficulty === null || r.difficulty === undefined ? undefined : Number(r.difficulty),
      verified: true, success: !!r.success, tokens: tokensOfRow(r), costUsd: Number(r.cost_usd ?? 0),
    });
  }
  return { observations, ignoredUnverified: ignored };
}

function keyOf(features: string[]): string {
  return features.length ? [...features].sort().join("+") : "none";
}

export function analyzeOptimizationCombinations(observations: ComboObservation[], opts: { modelKey?: string; category?: string | null; minN?: number; maxQualityDropPp?: number } = {}): OptimizationSearchReport {
  const minN = Math.max(2, opts.minN ?? 3);
  const maxDrop = opts.maxQualityDropPp ?? 0; // default: do not recommend a quality regression vs best observed combo
  const used = observations.filter((o) => o.verified);
  const groups = new Map<string, ComboObservation[]>();
  for (const o of used) {
    const k = keyOf(o.features);
    groups.set(k, [...(groups.get(k) ?? []), o]);
  }
  const stats: ComboStat[] = Array.from(groups.entries()).map(([combo, obs]) => {
    const n = obs.length;
    const successes = obs.filter((o) => o.success).length;
    const p = (successes + 2 * 0.5) / (n + 2);
    const avgTokens = obs.reduce((s, o) => s + o.tokens, 0) / n;
    const avgCostUsd = obs.reduce((s, o) => s + o.costUsd, 0) / n;
    return {
      combo, features: obs[0].features, n, successes, smoothedSuccess: round(p, 4),
      avgTokens: Math.round(avgTokens), avgCostUsd: round(avgCostUsd, 6),
      tokensPerPass: successes > 0 ? Math.round((avgTokens * n) / successes) : null,
      costPerPass: successes > 0 ? round((avgCostUsd * n) / successes, 6) : null,
      uncertainty: round(Math.sqrt((p * (1 - p)) / (n + 3)), 4),
      onParetoFrontier: false,
    };
  }).sort((a, b) => b.smoothedSuccess - a.smoothedSuccess || a.avgTokens - b.avgTokens || a.combo.localeCompare(b.combo));

  // Pareto frontier among sufficiently sampled combos: higher/equal smoothed success and lower/equal avg tokens.
  const eligible = stats.filter((s) => s.n >= minN);
  for (const s of eligible) {
    const dominated = eligible.some((o) => o !== s && o.smoothedSuccess >= s.smoothedSuccess && o.avgTokens <= s.avgTokens && (o.smoothedSuccess > s.smoothedSuccess || o.avgTokens < s.avgTokens));
    s.onParetoFrontier = !dominated;
  }
  const frontier = eligible.filter((s) => s.onParetoFrontier);

  // Pairwise synergy/conflict for feature sets present in observations.
  const featureSet = new Set<string>();
  for (const o of used) for (const f of o.features) featureSet.add(f);
  const fs = Array.from(featureSet).sort();
  const byKey = (features: string[]) => stats.find((s) => s.combo === keyOf(features));
  const synergies: PairSynergy[] = [];
  for (let i = 0; i < fs.length; i++) {
    for (let j = i + 1; j < fs.length; j++) {
      const a = fs[i], b = fs[j];
      const combo = keyOf([a, b]);
      const abGroup = groups.get(combo) ?? [];
      if (!abGroup.length) continue;
      // Exact factorial cells allow clean interaction; otherwise mark insufficient rather than inventing.
      const aOnly = groups.get(keyOf([a])) ?? [];
      const bOnly = groups.get(keyOf([b])) ?? [];
      const none = groups.get("none") ?? [];
      const measure = (obs: ComboObservation[]) => {
        if (obs.length < minN) return null;
        const succ = obs.filter((o) => o.success).length / obs.length;
        const tok = obs.reduce((s, o) => s + o.tokens, 0) / obs.length;
        return { succ, tok, n: obs.length };
      };
      const mAB = measure(abGroup), mA = measure(aOnly), mB = measure(bOnly), mN = measure(none);
      let expected: number | null = null, actual = 0;
      if (mAB) actual = mAB.tok;
      if (mAB && mA && mB && mN) expected = mA.tok + mB.tok - mN.tok;
      const tokenSynergyPct = expected !== null && expected > 0 ? round(((expected - actual) / expected) * 100, 2) : null;
      const successSynergyPp = mAB && mA && mB && mN ? round(((mAB.succ - (mA.succ + mB.succ - mN.succ)) * 100), 2) : null;
      const kind: PairSynergy["kind"] = !mAB || !expected && successSynergyPp === null ? "insufficient" : (tokenSynergyPct !== null && tokenSynergyPct > 2) || (successSynergyPp !== null && successSynergyPp > 2) ? "synergy" : (tokenSynergyPct !== null && tokenSynergyPct < -2) || (successSynergyPp !== null && successSynergyPp < -2) ? "conflict" : "neutral";
      synergies.push({ a, b, combo, aOnly: keyOf([a]), bOnly: keyOf([b]), none: "none", n: abGroup.length, expectedTokens: expected === null ? null : Math.round(expected), actualTokens: Math.round(actual), tokenSynergyPct, successSynergyPp, kind });
    }
  }

  // Recommendation: max smoothed success (no quality drop beyond tolerance), then lower avgTokens; require n>=minN.
  const bestSuccess = eligible.length ? Math.max(...eligible.map((s) => s.smoothedSuccess)) : null;
  const qualitySorted = eligible.filter((s) => bestSuccess !== null && (bestSuccess - s.smoothedSuccess) * 100 <= maxDrop + 1e-9).sort((a, b) => a.avgTokens - b.avgTokens || b.smoothedSuccess - a.smoothedSuccess || a.combo.localeCompare(b.combo));
  const recommended = qualitySorted[0] ?? null;
  const notes: string[] = [];
  if (used.length < minN) notes.push(`only ${used.length} verified optimization observations; minimum ${minN} per combo required; rule-based controller fallback stays active`);
  const ignoredUnverified = observations.filter((o) => !o.verified).length;
  if (ignoredUnverified) notes.push(`${ignoredUnverified} unverified observation(s) ignored`);
  if (!recommended) notes.push("no sufficiently-sampled combo meets the quality gate; no learned optimization recommended");
  else notes.push(`learned recommendation ${recommended.combo} (n=${recommended.n}, smoothed success ${recommended.smoothedSuccess}, avg tokens ${recommended.avgTokens}); measured proxy on verified outcomes only`);
  return {
    modelKey: opts.modelKey ?? used[0]?.modelKey ?? "unknown", category: opts.category ?? null, verifiedObservations: used.length, ignoredUnverified, minN,
    combos: stats.filter((s) => s.n >= 1), synergies, pareto: frontier, recommended,
    recommendedCombo: recommended ? (recommended.features.length ? recommended.features : []) : null, notes,
  };
}

export function searchOptimizationFromStore(store: RouterStore, filter: { modelKey: string; category?: string; minN?: number; maxQualityDropPp?: number }): OptimizationSearchReport {
  // Pull both verified and unverified outcomes to report ignored unverified; observationsFromStore filters verified.
  const all = store.listOptimizationOutcomes({ modelKey: filter.modelKey, category: filter.category, verified: undefined, limit: 5000 });
  const observations: ComboObservation[] = [];
  let ignored = 0;
  for (const r of all) {
    if (filter.category && r.category !== filter.category) continue;
    let meta: any = {};
    try { meta = r.meta_json ? JSON.parse(r.meta_json) : {}; } catch {}
    const features = Array.isArray(meta.features) ? meta.features.map(String) : normalizeCombo(String(r.combo ?? ""));
    const obs: ComboObservation = { id: Number(r.id), combo: features.join("+") || "none", features, modelKey: String(r.model_key), category: r.category ?? undefined, verified: !!Number(r.verified), success: !!Number(r.success), tokens: tokensOfRow(r), costUsd: Number(r.cost_usd ?? 0) };
    if (!obs.verified) ignored += 1;
    observations.push(obs);
  }
  const rep = analyzeOptimizationCombinations(observations, { modelKey: filter.modelKey, category: filter.category ?? null, minN: filter.minN, maxQualityDropPp: filter.maxQualityDropPp });
  rep.ignoredUnverified = ignored;
  return rep;
}
