/**
 * TV6C-R-1225 R2: route advisor binding M002-M009 to a real candidate-list recommendation.
 * Pure/offline: no provider call, no shadow dispatch, no automatic live policy change.
 * Each method contributes an explicit stage to the recommendation or filters candidates;
 * invalid/low-sample inputs fall back to the safe existing policy.
 */
import { fitWindow, breakEven, effort, frontier, stick, delegate, qualityFloor, ladder, type EffortLevel, type LadderStep } from "./routing.ts";

export interface AdvisorDelegation {
  direct: number;
  worker: number;
  brief: number;
  check: number;
  merge: number;
}

export interface AdvisorCandidate {
  id: string;
  providerId?: string;
  skills: readonly string[];
  window: number;
  wins: number;
  n: number;
  cost: number;
  expectedCost?: number;
  recoveryCost?: number;
  directCost?: number;
  ms: number;
  quality?: number;
  coldCacheCost?: number;
  current?: boolean;
  delegation?: AdvisorDelegation;
  ladder?: readonly LadderStep[];
}

export interface RouteAdvisorInput {
  currentRouteId?: string | null;
  inputTokens: number;
  toolTokens?: number;
  outputTokens: number;
  floor?: number;
  minSamples?: number;
  z?: number;
  stickMargin?: number;
  levels?: readonly EffortLevel[];
  candidates: readonly AdvisorCandidate[];
  /** When true, an isolated pre-call guard treats KEEP_CURRENT_POLICY as fail-closed. Never used for automatic live enablement. */
  enforceSafePolicy?: boolean;
}

export interface AdvisorCandidateResult {
  id: string;
  qualityLower: number | null;
  effortAdjustedCost: number | null;
  ladderCost: number | null;
  effectiveCost: number | null;
  ms: number;
}

export interface RouteAdvisorDecision {
  schema: "tv6.routeAdvisor.v1";
  decision: "RECOMMEND" | "KEEP_CURRENT_POLICY";
  reason: string;
  recommendedRouteId: string | null;
  currentRouteId: string | null;
  candidates: AdvisorCandidateResult[];
  excluded: Array<{ id: string; reasons: string[] }>;
  stages: {
    M002_fitWindow: { requiredWindow: number | null; rejectedByWindow: string[] };
    M003_breakEven: { thresholdByCandidate: Record<string, number | null>; rejectedByBreakEven: string[] };
    M004_effort: { effortId: string | null; effortCost: number | null };
    M005_frontier: { frontierIds: string[]; dominatedIds: string[] };
    M006_stick: { keptCurrentFor: string[]; comparedAgainst: string | null };
    M007_delegate: { byCandidate: Record<string, number | null>; rejectedByDelegation: string[] };
    M008_qualityFloor: { floor: number; minSamples: number; lowerByCandidate: Record<string, number | null>; rejectedByQuality: string[] };
    M009_ladder: { expectedByCandidate: Record<string, number | null> };
  };
  providerCalls: 0;
  shadowDispatches: 0;
  liveAuthority: false;
  defaultClosed: true;
}

export function recommendRoute(input: RouteAdvisorInput): RouteAdvisorDecision {
  const floor = typeof input.floor === "number" && Number.isFinite(input.floor) && input.floor >= 0 && input.floor <= 1 ? input.floor : 0.9;
  const minSamples = Number.isInteger(input.minSamples) && (input.minSamples as number) > 0 ? (input.minSamples as number) : 5;
  const z = typeof input.z === "number" && Number.isFinite(input.z) && input.z > 0 ? input.z : 1.96;
  const inputTokens = Number(input.inputTokens);
  const toolTokens = Number(input.toolTokens ?? 0);
  const outputTokens = Number(input.outputTokens);
  const currentRouteId = typeof input.currentRouteId === "string" && input.currentRouteId.length ? input.currentRouteId : null;
  const excludedMap = new Map<string, string[]>();
  const exclude = (id: string, reason: string): void => {
    const list = excludedMap.get(id) ?? [];
    if (!list.includes(reason)) list.push(reason);
    excludedMap.set(id, list);
  };
  const emptyStages: RouteAdvisorDecision["stages"] = {
    M002_fitWindow: { requiredWindow: null, rejectedByWindow: [] },
    M003_breakEven: { thresholdByCandidate: {}, rejectedByBreakEven: [] },
    M004_effort: { effortId: null, effortCost: null },
    M005_frontier: { frontierIds: [], dominatedIds: [] },
    M006_stick: { keptCurrentFor: [], comparedAgainst: currentRouteId },
    M007_delegate: { byCandidate: {}, rejectedByDelegation: [] },
    M008_qualityFloor: { floor, minSamples, lowerByCandidate: {}, rejectedByQuality: [] },
    M009_ladder: { expectedByCandidate: {} },
  };
  const keep = (reason: string, stages = emptyStages, candidates: AdvisorCandidateResult[] = []): RouteAdvisorDecision => ({
    schema: "tv6.routeAdvisor.v1",
    decision: "KEEP_CURRENT_POLICY",
    reason,
    recommendedRouteId: currentRouteId,
    currentRouteId,
    candidates,
    excluded: [...excludedMap].map(([id, reasons]) => ({ id, reasons })),
    stages,
    providerCalls: 0,
    shadowDispatches: 0,
    liveAuthority: false,
    defaultClosed: true,
  });
  const candidates = Array.isArray(input.candidates) ? input.candidates.slice(0, 256) : [];
  if (!candidates.length) return keep("NO_CANDIDATES", emptyStages);
  const tokensOk = [inputTokens, toolTokens, outputTokens].every((x) => Number.isFinite(x) && x >= 0);
  if (!tokensOk) return keep("INVALID_TOKEN_BUDGET", emptyStages);
  // M002 fitWindow: smallest valid window from the real candidate list; reject candidates that overflow context/tool/output budget.
  const windows = candidates.map((c) => c.window).filter((w) => Number.isFinite(w) && w > 0);
  const requiredWindow = fitWindow(windows, inputTokens, toolTokens, outputTokens);
  emptyStages.M002_fitWindow.requiredWindow = requiredWindow;
  if (requiredWindow === null) {
    for (const c of candidates) {
      emptyStages.M002_fitWindow.rejectedByWindow.push(c.id);
      exclude(c.id, "WINDOW_INSUFFICIENT");
    }
    return keep("NO_WINDOW_FITS_INPUT_TOOLS_OUTPUT", emptyStages);
  }
  let alive = candidates.filter((c) => {
    const fits = Number.isFinite(c.window) && c.window >= inputTokens + toolTokens + outputTokens;
    if (!fits) {
      emptyStages.M002_fitWindow.rejectedByWindow.push(c.id);
      exclude(c.id, "WINDOW_INSUFFICIENT");
    }
    return fits;
  });
  // M008 qualityFloor: Wilson lower bound; invalid or insufficient samples reject the candidate and never become optimistic quality.
  const lowerById = new Map<string, number>();
  for (const c of alive) {
    const lower = Number.isInteger(c.n) && c.n >= 0 ? qualityFloor(c.wins, c.n, z) : null;
    emptyStages.M008_qualityFloor.lowerByCandidate[c.id] = lower;
    if (lower === null || !Number.isInteger(c.n) || c.n < minSamples || !Number.isInteger(c.wins) || c.wins < 0 || c.wins > c.n) {
      emptyStages.M008_qualityFloor.rejectedByQuality.push(c.id);
      exclude(c.id, c.n < minSamples ? "INSUFFICIENT_SAMPLES" : "INVALID_SAMPLE");
      continue;
    }
    if (lower < floor) {
      emptyStages.M008_qualityFloor.rejectedByQuality.push(c.id);
      exclude(c.id, "QUALITY_FLOOR");
      continue;
    }
    lowerById.set(c.id, lower);
  }
  alive = alive.filter((c) => lowerById.has(c.id));
  if (!alive.length) return keep("NO_CANDIDATE_MEETS_QUALITY_SAMPLE_FLOOR", emptyStages);
  // M004 effort: choose the cheapest verified effort level meeting sample/quality floor; missing safe level keeps existing policy.
  let effortCost = 0;
  if (Array.isArray(input.levels) && input.levels.length) {
    const effortId = effort(input.levels, floor, minSamples);
    const selectedLevel = effortId ? input.levels.find((l) => l.id === effortId) : undefined;
    emptyStages.M004_effort.effortId = effortId;
    emptyStages.M004_effort.effortCost = selectedLevel && Number.isFinite(selectedLevel.cost) && selectedLevel.cost >= 0 ? selectedLevel.cost : null;
    if (!effortId || !selectedLevel || !Number.isFinite(selectedLevel.cost) || selectedLevel.cost < 0) {
      return keep("NO_VERIFIED_EFFORT_LEVEL", emptyStages);
    }
    effortCost = selectedLevel.cost;
  }
  // M003 breakEven: cheap attempt only allowed when verified lower success probability reaches the recovery break-even threshold.
  const breakEvenById = new Map<string, number>();
  for (const c of alive) {
    const lower = lowerById.get(c.id) as number;
    if (typeof c.recoveryCost === "number" && typeof c.directCost === "number") {
      const threshold = breakEven(c.cost, c.recoveryCost, c.directCost);
      emptyStages.M003_breakEven.thresholdByCandidate[c.id] = threshold;
      if (threshold === null || !Number.isFinite(threshold) || lower < threshold) {
        emptyStages.M003_breakEven.rejectedByBreakEven.push(c.id);
        exclude(c.id, threshold === null ? "BREAK_EVEN_UNKNOWN" : "BREAK_EVEN_UNSAFE");
        continue;
      }
      breakEvenById.set(c.id, threshold);
    }
  }
  alive = alive.filter((c) => !emptyStages.M003_breakEven.rejectedByBreakEven.includes(c.id));
  if (!alive.length) return keep("NO_CHEAP_ATTEMPT_ABOVE_BREAK_EVEN", emptyStages);
  // M007 delegate: delegation option only retained when net saving over worker+brief+check+merge is positive.
  for (const c of alive) {
    if (!c.delegation) {
      emptyStages.M007_delegate.byCandidate[c.id] = null;
      continue;
    }
    const d = c.delegation;
    const saving = delegate(d.direct, d.worker, d.brief, d.check, d.merge);
    emptyStages.M007_delegate.byCandidate[c.id] = saving;
    if (!Number.isFinite(saving) || saving <= 0) {
      emptyStages.M007_delegate.rejectedByDelegation.push(c.id);
      exclude(c.id, "DELEGATION_NOT_PROFITABLE");
    }
  }
  alive = alive.filter((c) => !emptyStages.M007_delegate.rejectedByDelegation.includes(c.id));
  if (!alive.length) return keep("NO_PROFITABLE_DELEGATION", emptyStages);
  // M009 ladder: expected cost includes staged retries/ladder; otherwise use expected/cost. Effort cost added separately (never double-counted).
  const effectiveById = new Map<string, number>();
  const results: AdvisorCandidateResult[] = [];
  for (const c of alive) {
    const lower = lowerById.get(c.id) as number;
    let ladderCost: number | null = null;
    let expected = typeof c.expectedCost === "number" && Number.isFinite(c.expectedCost) && c.expectedCost >= 0 ? c.expectedCost : c.cost;
    if (Array.isArray(c.ladder) && c.ladder.length) {
      ladderCost = ladder(c.ladder);
      emptyStages.M009_ladder.expectedByCandidate[c.id] = ladderCost;
      if (!Number.isFinite(ladderCost) || ladderCost < 0) {
        exclude(c.id, "LADDER_INVALID");
        continue;
      }
      expected = ladderCost;
    } else {
      emptyStages.M009_ladder.expectedByCandidate[c.id] = null;
    }
    if (!Number.isFinite(expected) || expected < 0 || !Number.isFinite(c.ms) || c.ms < 0 || !Number.isFinite(c.cost) || c.cost < 0) {
      exclude(c.id, "COST_OR_LATENCY_INVALID");
      continue;
    }
    const effectiveCost = expected + effortCost;
    effectiveById.set(c.id, effectiveCost);
    results.push({ id: c.id, qualityLower: lower, effortAdjustedCost: expected + effortCost, ladderCost, effectiveCost, ms: c.ms });
  }
  alive = alive.filter((c) => effectiveById.has(c.id));
  if (!alive.length) return keep("NO_VALID_CANDIDATE_AFTER_LADDER", emptyStages, results);
  // M006 stick: switching provider adds cold-cache + margin; if next total is not lower, keep current route.
  const currentCandidate = alive.find((c) => c.id === currentRouteId || c.current === true);
  if (currentCandidate && currentRouteId) {
    const currentCost = effectiveById.get(currentCandidate.id) as number;
    const kept: AdvisorCandidate[] = [];
    for (const c of alive) {
      if (c.id === currentCandidate.id) { kept.push(c); continue; }
      const nextCost = effectiveById.get(c.id) as number;
      const cold = typeof c.coldCacheCost === "number" && c.coldCacheCost >= 0 ? c.coldCacheCost : 0;
      const margin = typeof input.stickMargin === "number" && input.stickMargin >= 0 ? input.stickMargin : 0;
      const decision = stick(currentCost, nextCost, cold, margin);
      if (decision === "stay") {
        emptyStages.M006_stick.keptCurrentFor.push(c.id);
        exclude(c.id, "STICK_KEEP_CURRENT");
      } else {
        kept.push(c);
      }
    }
    alive = kept;
  }
  if (!alive.length) return keep("STICK_KEEP_CURRENT", emptyStages, results);
  // M005 frontier: best cost/ms/quality routes remain; dominated routes are recorded and removed from final ranking.
  const frontierPoints = alive.map((c) => ({ id: c.id, cost: effectiveById.get(c.id) as number, ms: c.ms, q: lowerById.get(c.id) as number }));
  const frontierIds = frontier(frontierPoints);
  emptyStages.M005_frontier.frontierIds = frontierIds;
  const dominatedIds = alive.filter((c) => !frontierIds.includes(c.id)).map((c) => c.id);
  emptyStages.M005_frontier.dominatedIds = dominatedIds;
  for (const id of dominatedIds) exclude(id, "DOMINATED_FRONTIER");
  const frontierCandidates = alive.filter((c) => frontierIds.includes(c.id));
  if (!frontierCandidates.length) return keep("EMPTY_FRONTIER", emptyStages, results);
  // Choose best effective cost per verified quality, then latency, then stable id.
  frontierCandidates.sort((a, b) => {
    const ca = (effectiveById.get(a.id) as number) / Math.max(1e-9, lowerById.get(a.id) as number);
    const cb = (effectiveById.get(b.id) as number) / Math.max(1e-9, lowerById.get(b.id) as number);
    return ca - cb || a.ms - b.ms || a.id.localeCompare(b.id);
  });
  const recommended = frontierCandidates[0] as AdvisorCandidate;
  const decision = currentRouteId !== null && currentRouteId === recommended.id ? "KEEP_CURRENT_POLICY" : "RECOMMEND";
  return {
    schema: "tv6.routeAdvisor.v1",
    decision,
    reason: decision === "RECOMMEND" ? "LOWEST_COST_PER_VERIFIED_QUALITY_ON_FRONTIER" : "CURRENT_POLICY_ALREADY_BEST",
    recommendedRouteId: recommended.id,
    currentRouteId,
    candidates: results,
    excluded: [...excludedMap].map(([id, reasons]) => ({ id, reasons })),
    stages: emptyStages,
    providerCalls: 0,
    shadowDispatches: 0,
    liveAuthority: false,
    defaultClosed: true,
  };
}
