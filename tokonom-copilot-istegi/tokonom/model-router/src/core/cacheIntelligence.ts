/**
 * V9 WP11: cache intelligence for long, multi-turn, prefix-reuse and model-switch scenarios.
 * Pure planning/accounting; no provider calls. All dollar figures are list-price proxies.
 */

export interface CachePricing { inputPerMillionUsd: number; cacheReadPerMillionUsd: number; cacheWritePerMillionUsd?: number }

export interface CacheScenarioInput {
  name: string;
  kind: "long-context" | "multi-turn" | "prefix-reuse" | "switch";
  turns: number;
  /** Average prompt tokens per turn (excluding cached prefix accounting is handled internally). */
  avgPromptTokens: number;
  /** Stable prefix tokens eligible for provider prompt cache (system/tools/docs). */
  sharedPrefixTokens: number;
  pricing: CachePricing;
  /** Minutes between turns; used to judge TTL expiry. */
  turnIntervalMinutes?: number;
  /** Provider cache TTL in minutes (0 = no expiry known). */
  ttlMinutes?: number;
  /** Number of switches away from the warm model in the scenario. */
  switches?: number;
  /** Extra prompt tokens paid per switch (re-sent context/handoff overhead). */
  switchOverheadTokens?: number;
  /** Candidate quality gain (0..1) expected from switching (optional). */
  switchQualityGain?: number;
  /** Value of quality gain in $ over the horizon (optional, list-price proxy). */
  qualityValueUsdPerPoint?: number;
}

export interface CachePlan {
  name: string;
  kind: string;
  turns: number;
  baselineNoCacheUsd: number;
  withCacheUsd: number;
  projectedSavingsUsd: number;
  savingsPct: number;
  breakEvenTurn: number;
  stickyRecommended: boolean;
  recommendedTtlMinutes: number;
  actions: string[];
  notes: string[];
}

function cost(tokens: number, perMillion: number): number { return (tokens / 1_000_000) * perMillion; }

/** Cost of one scenario with no prompt caching: every turn pays full input price for the whole prompt. */
export function noCacheCost(s: CacheScenarioInput): number {
  const switchTokens = s.kind === "switch" ? (s.switches ?? 0) * (s.switchOverheadTokens ?? 0) : 0;
  return cost((s.avgPromptTokens * s.turns) + switchTokens, s.pricing.inputPerMillionUsd);
}

/** Cost with provider prompt cache: first turn writes prefix, later turns read it while TTL is alive. */
export function withCacheCost(s: CacheScenarioInput): { totalUsd: number; cacheHits: number; cacheMisses: number; writeTokens: number; readTokens: number; fullTokens: number } {
  const writePrice = s.pricing.cacheWritePerMillionUsd ?? s.pricing.inputPerMillionUsd;
  const shared = Math.min(s.sharedPrefixTokens, s.avgPromptTokens);
  const rest = Math.max(0, s.avgPromptTokens - shared);
  const interval = s.turnIntervalMinutes ?? 5;
  const ttl = s.ttlMinutes ?? 300;
  let cacheAlive = false;
  let lastWriteTurn = -1;
  let total = 0, hits = 0, misses = 0, writeTokens = 0, readTokens = 0, fullTokens = 0;
  const switches = s.kind === "switch" ? Math.max(0, s.switches ?? 0) : 0;
  const switchEvery = switches > 0 ? Math.max(1, Math.floor(s.turns / (switches + 1))) : 0;
  for (let t = 0; t < s.turns; t++) {
    if (ttl > 0 && cacheAlive && lastWriteTurn >= 0 && (t - lastWriteTurn) * interval > ttl) cacheAlive = false;
    const switchedAway = switchEvery > 0 && t > 0 && t % switchEvery === 0;
    if (switchedAway) {
      cacheAlive = false;
      total += cost(s.switchOverheadTokens ?? 0, s.pricing.inputPerMillionUsd);
    }
    if (shared > 0 && cacheAlive && !switchedAway) {
      hits++; readTokens += shared;
      total += cost(shared, s.pricing.cacheReadPerMillionUsd) + cost(rest, s.pricing.inputPerMillionUsd);
    } else {
      misses++; fullTokens += shared;
      if (shared > 0) {
        writeTokens += shared;
        total += cost(shared, writePrice) + cost(rest, s.pricing.inputPerMillionUsd);
        cacheAlive = true; lastWriteTurn = t;
      } else {
        total += cost(rest, s.pricing.inputPerMillionUsd);
      }
    }
  }
  return { totalUsd: Number(total.toFixed(8)), cacheHits: hits, cacheMisses: misses, writeTokens, readTokens, fullTokens };
}

export function planCacheIntelligence(s: CacheScenarioInput): CachePlan {
  const baseline = noCacheCost(s);
  const cached = withCacheCost(s);
  const savings = Math.max(0, baseline - cached.totalUsd);
  const savingsPct = baseline > 0 ? (savings / baseline) * 100 : 0;
  // First turn where cache-read pricing is cheaper than full input pricing on the shared prefix.
  const readSavingPerTurn = cost(s.sharedPrefixTokens, s.pricing.inputPerMillionUsd) - cost(s.sharedPrefixTokens, s.pricing.cacheReadPerMillionUsd);
  const writeExtra = cost(s.sharedPrefixTokens, (s.pricing.cacheWritePerMillionUsd ?? s.pricing.inputPerMillionUsd) - s.pricing.inputPerMillionUsd);
  const breakEvenTurn = readSavingPerTurn > 0 ? Math.max(1, Math.ceil(Math.max(0, writeExtra) / readSavingPerTurn) + 1) : 0;
  const actions: string[] = [];
  const notes: string[] = [];
  const interval = s.turnIntervalMinutes ?? 5;
  const ttl = s.ttlMinutes ?? 300;
  const ttlSafe = ttl <= 0 || interval * 2 <= ttl;
  let sticky = true;
  if (s.kind === "switch" || (s.switches ?? 0) > 0) {
    const qualityValue = (s.switchQualityGain ?? 0) * (s.qualityValueUsdPerPoint ?? 0);
    sticky = savings + qualityValue >= 0 && savings > 0 ? (savings >= qualityValue ? true : false) : false;
    actions.push(sticky ? "keep warm prefix on the current model; batch switches and avoid cache thrash" : "switching may be worth it only via explicit expected-quality gain; re-check switch overhead");
  }
  if (s.kind === "long-context") {
    actions.push("place stable system/tools/docs in the cacheable prefix; keep volatile tail small");
    actions.push(cached.cacheHits > 0 ? "reuse cached prefix across turns; avoid editing early prefix content" : "prefix is too small for meaningful cache savings");
  }
  if (s.kind === "multi-turn") {
    actions.push(ttlSafe ? "keep session sticky across turns within TTL" : "turn interval exceeds TTL: warm prefix each turn or increase TTL if provider supports it");
    actions.push("inject handoff packets only when switching; keep prefix append-only");
  }
  if (s.kind === "prefix-reuse") {
    actions.push("share a deterministic prefix (tool schemas, repo summary) across tasks for the same model");
  }
  if (s.sharedPrefixTokens < 1024) notes.push("shared prefix < 1024 tokens: cache benefit may be negligible or below provider minimums");
  if (savingsPct < 1) notes.push("projected savings < 1%: do not justify routing changes on cache alone");
  notes.push("Savings are list-price proxies modeled from token counts; provider cache TTL/minimums and real cache hit rates must be measured.");
  const recommendedTtlMinutes = ttlSafe ? ttl : Math.max(ttl, Math.ceil(interval * Math.max(1, s.turns - 1)));
  return {
    name: s.name, kind: s.kind, turns: s.turns, baselineNoCacheUsd: Number(baseline.toFixed(8)), withCacheUsd: cached.totalUsd,
    projectedSavingsUsd: Number(savings.toFixed(8)), savingsPct: Number(savingsPct.toFixed(2)), breakEvenTurn,
    stickyRecommended: sticky, recommendedTtlMinutes, actions, notes,
  };
}

/** Cache-aware model switch decision: keep a warm cache unless the candidate's expected quality gain justifies cache loss. */
export function cacheAwareSwitchDecision(input: {
  currentModel: string; candidateModel: string; currentWarmPrefixTokens: number; remainingTurns: number;
  currentPricing: CachePricing; candidatePricing?: CachePricing; switchOverheadTokens?: number;
  expectedQualityGain: number; qualityThreshold?: number; minExpectedCostSavingUsd?: number;
}): { switch: boolean; reasons: string[]; estimatedCacheLossUsd: number; estimatedCandidateCostDeltaUsd: number; qualityGain: number } {
  const reasons: string[] = [];
  const overhead = input.switchOverheadTokens ?? 0;
  const cacheLoss = cost(input.currentWarmPrefixTokens, input.currentPricing.inputPerMillionUsd) - cost(input.currentWarmPrefixTokens, input.currentPricing.cacheReadPerMillionUsd);
  const candidatePricing = input.candidatePricing ?? input.currentPricing;
  const remaining = Math.max(0, input.remainingTurns);
  const perTurnPrompt = input.currentWarmPrefixTokens;
  const currentCost = cost(perTurnPrompt, input.currentPricing.cacheReadPerMillionUsd) * remaining;
  const candidateCost = (cost(perTurnPrompt, candidatePricing.inputPerMillionUsd) * Math.max(1, remaining) + cost(overhead, candidatePricing.inputPerMillionUsd));
  const delta = candidateCost - currentCost;
  const threshold = input.qualityThreshold ?? 0.08;
  const gain = input.expectedQualityGain;
  let sw = false;
  if (gain >= threshold) { sw = true; reasons.push(`quality gain ${gain.toFixed(3)} >= threshold ${threshold}`); }
  else if (remaining <= 1 && gain > 0) { sw = true; reasons.push("last turn: cache retention has no future value, small positive quality gain wins"); }
  else if (input.minExpectedCostSavingUsd !== undefined && -delta >= input.minExpectedCostSavingUsd && gain >= 0) { sw = true; reasons.push(`candidate expected cheaper by $${(-delta).toFixed(6)} over remaining turns`); }
  else reasons.push(`stay sticky: warm prefix ${input.currentWarmPrefixTokens} tokens, remaining turns ${remaining}, quality gain ${gain.toFixed(3)} < ${threshold}`);
  return { switch: sw, reasons, estimatedCacheLossUsd: Number(cacheLoss.toFixed(8)), estimatedCandidateCostDeltaUsd: Number(delta.toFixed(8)), qualityGain: gain };
}
