import type { RouterStore } from "./store.ts";
import type { Candidate, ModelEntry, ModelRef, Pressure, RouterMode, RoutingDecision, TaskProfile, WorkMode } from "./types.ts";
import type { RouterSettings } from "./settings.ts";
import { defaultMasterRef } from "./settings.ts";
import { priorFor } from "./priors.ts";
import { costFor, effectiveCostProxy, referenceEffectiveCost, remainingUsd } from "./quota.ts";
import { privacyAllows, explainPolicyDenial } from "./privacy.ts";
import { clamp, formatModelSpec, modelKey, round, sameModel } from "./util.ts";
import { pairStats, conditionalRecoveryStats, modelLevelKey } from "./complementarity.ts";
import { workModeAllowsPaid, workModeCostWeightMultiplier } from "./adaptive.ts";
import { candidateVariantsFor, effortLabel, effortPriorAdjustment, estimateEffortAttempt, higherEffortVariants, variantReasoningMultiplier } from "./effort.ts";
import type { AdaptiveModeState } from "./adaptive.ts";

const ALPHA = 8; // prior weight for verified-run smoothing (small samples do not dominate)

export function chooseVariant(model: ModelEntry, difficulty: number, preferred?: string): string | undefined {
  const variants = model.variants ?? [];
  if (preferred && variants.includes(preferred)) return preferred;
  if (variants.length === 0) return undefined;
  const d = clamp(Math.round(difficulty), 0, 4);
  const pick = (names: string[]) => names.find((n) => variants.includes(n));
  if (model.modelID.startsWith("deepseek-v4.1-flash")) {
    if (d <= 1) return pick(["low", "high", "max"]) ?? variants[0];
    if (d === 2) return pick(["high", "max", "low"]) ?? variants[0];
    return pick(["max", "high", "low"]) ?? variants[0];
  }
  if (model.modelID === "deepseek-v4-pro") {
    return d <= 2 ? (pick(["high", "max"]) ?? variants[0]) : (pick(["max", "high"]) ?? variants[0]);
  }
  const generic: Record<number, string[]> = {
    0: ["none", "minimal", "low", "medium"],
    1: ["none", "low", "minimal", "medium"],
    2: ["medium", "low", "high", "none", "xhigh", "max"],
    3: ["high", "medium", "xhigh", "max", "low"],
    4: ["max", "xhigh", "high", "medium"],
  };
  return pick(generic[d]) ?? variants[0];
}

export interface CandidateScoreOptions {
  mode: RouterMode;
  pressure: Pressure;
  settings: RouterSettings;
  workMode?: WorkMode;
  current?: ModelRef | null;
  recoveryFromKey?: string;
  recoveryFailedKeys?: string[];
  /** Optional failure signature restricting recovery evidence to matching failed runs (e.g. "assertion", "compile"). */
  recoverySignature?: string;
  preferDifferentFamily?: boolean;
  currentFamily?: string;
  allowExploration?: boolean;
  /** Recovery escalation: allow a higher supported reasoning variant of a failed model. */
  recoveryEscalation?: boolean;
}

export function costWeightFor(mode: RouterMode, difficulty: number, pressure: Pressure, settings: RouterSettings, workMode: WorkMode = "NORMAL"): number {
  const base = mode === "quality-first" ? 0.07 : mode === "balanced" ? 0.16 : mode === "cheap-first" ? 0.35 : 0.05;
  const diff = [1.5, 1.25, 1.0, 0.7, 0.45][clamp(Math.round(difficulty), 0, 4)];
  const press = pressure === "normal" ? 1 : pressure === "guarded" ? 1.25 : pressure === "critical" ? 2.0 : 1;
  void settings;
  return base * diff * press * workModeCostWeightMultiplier(workMode);
}

export function priorScoreFor(model: { providerID: string; modelID: string }, profile: TaskProfile): number {
  return priorFor({ providerID: model.providerID, modelID: model.modelID }, profile.category, profile.difficulty).score;
}

export function empiricalQuality(store: RouterStore, model: ModelEntry, variant: string | undefined, profile: TaskProfile): { quality: number; prior: number; n: number; successes: number; avgCostUsd: number } {
  const prior = priorScoreFor(model, profile);
  // Dynamic effort candidates use variant-exact evidence so a high-effort win never leaks into a low-effort variant.
  const stats = variant && (model.variants ?? []).includes(variant)
    ? (() => {
        const v = store.variantStats(model.providerID, model.modelID, variant, profile.category, profile.difficulty);
        return { n: v.n, successes: v.successes, avgCost: 0 };
      })()
    : store.stats(model.providerID, model.modelID, variant, profile.category, profile.difficulty);
  const n = stats.n;
  const quality = n > 0 ? (stats.successes + ALPHA * prior) / (n + ALPHA) : prior;
  return { quality, prior, n, successes: stats.successes, avgCostUsd: stats.avgCost };
}

export function scoreCandidate(store: RouterStore, model: ModelEntry, variant: string | undefined, profile: TaskProfile, opts: CandidateScoreOptions): Candidate {
  const reasons: string[] = [];
  const ref = referenceEffectiveCost();
  const workMode: WorkMode = opts.workMode ?? "NORMAL";
  // Dampen the reasoning-token cost proxy so quality-first does not sacrifice measured quality for a cheaper effort level;
  // ECONOMY/CRITICAL multiply this cost weight further. Full multiplier is still used for explicit USD cost estimates.
  const effortMult = model.free ? 1 : 1 + (variantReasoningMultiplier(variant) - 1) * 0.35;
  const eff = effectiveCostProxy(model) * effortMult;
  const ratio = eff > 0 ? eff / ref : 0;
  const costNorm = clamp(Math.log2(Math.max(ratio, 0.05)) / 2, -1.5, 2.2);
  const qualityInfo = empiricalQuality(store, model, variant, profile);
  let quality = qualityInfo.quality;
  reasons.push(`prior=${round(qualityInfo.prior, 3)}`);
  if (qualityInfo.n > 0) reasons.push(`learned=${round(quality, 3)} (${qualityInfo.successes}/${qualityInfo.n})`);
  const effort = effortLabel(variant);
  let variantUnproven = false;
  if (variant && (model.variants ?? []).includes(variant)) {
    const adj = effortPriorAdjustment(variant, profile);
    // If this model has measured evidence on other variants but not this one, shrink toward model-level evidence
    // and apply an uncertainty penalty so an unproven effort level cannot silently outrank a measured variant.
    if (qualityInfo.n === 0) {
      const ml = store.stats(model.providerID, model.modelID, undefined, profile.category, profile.difficulty);
      if (ml.n > 0) {
        variantUnproven = true;
        const mlQuality = (ml.successes + ALPHA * qualityInfo.prior) / (ml.n + ALPHA);
        // Recovery escalation deliberately explores a higher supported effort variant after a reasoning failure;
        // normal routing keeps unproven variants conservative so measured variant evidence wins.
        const unprovenPenalty = opts.recoveryEscalation ? 0 : 0.05;
        quality = clamp(mlQuality - unprovenPenalty + 0.5 * adj, 0.02, 0.98);
        reasons.push(`effort=${effort} (x${round(effortMult, 2)}; ${unprovenPenalty > 0 ? `unprovenVariant=-${unprovenPenalty} + ` : "recoveryEscalation + "}0.5*priorAdj ${adj >= 0 ? "+" : ""}${round(adj * 0.5, 3)}; model-level learned n=${round(ml.n, 1)})`);
      } else {
        quality = clamp(quality + adj, 0.02, 0.98);
        if (adj !== 0) reasons.push(`effort=${effort} (x${round(effortMult, 2)}, priorAdj=${adj >= 0 ? "+" : ""}${round(adj, 3)})`);
        else reasons.push(`effort=${effort} (x${round(effortMult, 2)})`);
      }
    } else {
      quality = clamp(quality + adj, 0.02, 0.98);
      if (adj !== 0) reasons.push(`effort=${effort} (x${round(effortMult, 2)}, priorAdj=${adj >= 0 ? "+" : ""}${round(adj, 3)})`);
      else reasons.push(`effort=${effort} (x${round(effortMult, 2)})`);
    }
  }
  // Tool reliability evidence (verified runtime tool outcomes); small bounded adjustment, never a substitute for task evidence.
  try {
    const tr = store.listToolReliability({ providerID: model.providerID, modelID: model.modelID });
    const rows = tr.filter((r) => !r.variant || !variant || r.variant === variant);
    const calls = rows.reduce((s, r) => s + Number(r.calls ?? 0), 0);
    const succ = rows.reduce((s, r) => s + Number(r.successes ?? 0), 0);
    if (calls >= 3) {
      const rate = succ / calls;
      const delta = clamp((rate - 0.85) * 0.08, -0.04, 0.02);
      if (Math.abs(delta) > 0.0001) {
        quality = clamp(quality + delta, 0.02, 0.98);
        reasons.push(`toolReliability=${round(rate, 2)} (${succ}/${calls}; adj=${delta >= 0 ? "+" : ""}${round(delta, 3)})`);
      }
    }
  } catch {}
  const failedKeys = opts.recoveryFailedKeys?.length ? opts.recoveryFailedKeys : opts.recoveryFromKey ? [opts.recoveryFromKey] : [];
  if (failedKeys.length) {
    const rec = conditionalRecoveryStats(store, failedKeys, `${model.providerID}/${model.modelID}`, quality, undefined, opts.recoverySignature);
    let recoveryQuality: number;
    if (rec.opportunities > 0) {
      // Direct joint-failure recovery evidence outranks prior-only guesses (complementarity first, bounded by sample size).
      const evidenceWeight = clamp(0.55 + 0.0667 * Math.min(rec.opportunities, 3), 0.55, 0.75);
      const evidenceBonus = 0.04 * clamp(rec.opportunities / 3, 0, 1) * (rec.rawRate ?? rec.smoothed);
      recoveryQuality = clamp((1 - evidenceWeight) * quality + evidenceWeight * rec.smoothed + evidenceBonus, 0.02, 0.98);
    } else {
      recoveryQuality = 0.55 * quality + 0.45 * rec.smoothed;
    }
    reasons.push(`recovery=${round(rec.smoothed, 3)} (${rec.reason})`);
    const failedFamilies = new Set<string>();
    for (const k of failedKeys) {
      const slash = k.indexOf("/");
      const fam = slash > 0 ? store.getModel(k.slice(0, slash), k.slice(slash + 1))?.family : "";
      if (fam) failedFamilies.add(fam);
    }
    const sameFamily = !!model.family && failedFamilies.has(model.family);
    if (sameFamily && rec.opportunities < opts.settings.recoveryEvidenceMin && opts.settings.recoverySameFamilyPenalty > 0) {
      recoveryQuality = clamp(recoveryQuality - opts.settings.recoverySameFamilyPenalty, 0.02, 0.98);
      reasons.push(`sameFamilyPenalty=-${round(opts.settings.recoverySameFamilyPenalty, 3)} (family ${model.family} shares a failed model; direct recovery evidence n=${rec.opportunities} < ${opts.settings.recoveryEvidenceMin})`);
    } else if (sameFamily && rec.opportunities >= opts.settings.recoveryEvidenceMin) {
      reasons.push(`sameFamilyEvidence=ok (n=${rec.opportunities}, smoothed=${round(rec.smoothed, 3)})`);
    }
    if (opts.settings.uniqueSolveBonus > 0) {
      try {
        const uniques = store.uniqueSolveCounts(undefined, { excludeHoldout: true }).filter((u) => u.providerID === model.providerID && u.modelID === model.modelID).reduce((s, u) => s + Number(u.unique), 0);
        if (uniques > 0) {
          const bonusU = opts.settings.uniqueSolveBonus * clamp(uniques / 3, 0, 1);
          recoveryQuality = clamp(recoveryQuality + bonusU, 0.02, 0.98);
          reasons.push(`uniqueSolves=+${round(bonusU, 3)} (${uniques} unique-solve task${uniques === 1 ? "" : "s"})`);
        }
      } catch {}
    }
    quality = recoveryQuality;
  }
  const weight = costWeightFor(opts.mode, profile.difficulty, opts.pressure, opts.settings, workMode);
  const costPenalty = weight * costNorm;
  reasons.push(`effCost=${round(ratio, 2)}x ref; costPenalty=${round(costPenalty, 3)}${workMode !== "NORMAL" ? ` (workMode=${workMode})` : ""}`);
  let switchPenalty = 0;
  if (opts.current && !sameModel({ providerID: model.providerID, id: model.modelID, variant }, opts.current)) {
    switchPenalty = opts.settings.switchCostWeight;
    reasons.push(`switchPenalty=${round(switchPenalty, 3)}`);
  }
  let bonus = 0;
  if (profile.preferDifferentFamily && opts.currentFamily && model.family && model.family !== opts.currentFamily) {
    bonus += opts.settings.diversityBonus;
    reasons.push(`diversityBonus=${round(opts.settings.diversityBonus, 3)} (family ${model.family})`);
  }
  if (opts.current && !opts.recoveryFromKey && opts.current.providerID === model.providerID && opts.current.id !== model.modelID) {
    const pair = pairStats(store, `${opts.current.providerID}/${opts.current.id}`, `${model.providerID}/${model.modelID}`);
    if (pair.n >= 3 && pair.bOnly > 0) {
      const synergy = 0.02 * clamp(pair.bOnly / 3, 0, 1);
      bonus += synergy;
      reasons.push(`uniqueWins=+${pair.bOnly}/${pair.n}; synergy=+${round(synergy, 3)}`);
    }
  }
  if (opts.allowExploration && !variantUnproven && opts.settings.explorationWeight > 0 && qualityInfo.n < 3) {
    // Controlled exploration: a small, bounded UCB bonus for under-sampled models, only on low/medium difficulty.
    const total = Number(store.db.get<any>("SELECT COUNT(*) AS n FROM runs WHERE verified = 1")?.n ?? 0);
    if (total > 0) {
      const explore = opts.settings.explorationWeight * Math.sqrt(Math.log1p(total) / (qualityInfo.n + 1));
      bonus += explore;
      reasons.push(`exploration=+${round(explore, 3)} (n=${qualityInfo.n})`);
    }
  }
  // Expensive models without verified task evidence need a clear margin; do not auto-escalate to premium tiers on priors alone.
  if (!model.free && ratio > 2.5 && qualityInfo.n < 3) {
    bonus -= 0.04;
    reasons.push("expensive-unproven=-0.04 (cost >2.5x reference, verified n<3)");
  }
  if (model.free && profile.difficulty <= 1 && opts.settings.freePriorityBonus > 0) {
    bonus += opts.settings.freePriorityBonus;
    reasons.push(`freePriority=+${round(opts.settings.freePriorityBonus, 3)} (trivial task)`);
  }
  if (model.free) reasons.push("free tier");
  const score = quality - costPenalty - switchPenalty + bonus;
  const costEst = estimateEffortAttempt(model, variant, profile);
  // Joint model-effort estimate: expected list-price allowance of the attempt plus a bounded expected recovery cost
  // (failure probability x one cheaper retry estimate). Free models have $0 allowance estimate.
  const recoveryEst = model.free ? 0 : (1 - clamp(quality, 0, 1)) * costEst.expectedAttemptUsd * (workMode === "CRITICAL" ? 0.25 : 0.5);
  return {
    providerID: model.providerID,
    modelID: model.modelID,
    ...(variant ? { variant } : {}),
    model,
    score: round(score, 4),
    quality: round(quality, 4),
    costPenalty: round(costPenalty, 4),
    costNorm: round(costNorm, 4),
    prior: round(qualityInfo.prior, 4),
    empiricalN: qualityInfo.n,
    effort,
    expectedSuccess: round(clamp(quality, 0, 1), 4),
    expectedCostUsd: round(costEst.expectedAttemptUsd + recoveryEst, 6),
    reasons,
  };
}

/** Estimated one-off USD cost of switching from one model to another with a context of `contextTokens`. */
export function transitionCostUsdFor(from: ModelEntry, to: ModelEntry, contextTokens: number): number {
  void from;
  const freshDelta = Math.max(0, to.input - to.cacheRead);
  return (Math.max(0, contextTokens) * (freshDelta + Math.max(0, to.cacheWrite))) / 1_000_000;
}

export function refExists(model: ModelEntry | undefined, variant: string | undefined): boolean {
  if (!model) return false;
  if (!variant) return true;
  return (model.variants ?? []).includes(variant);
}

export interface EligibilityOptions {
  mode: RouterMode;
  pressure: Pressure;
  privacy: TaskProfile["privacy"];
  profile: TaskProfile;
  /** Adaptive work mode (NORMAL/ECONOMY/CRITICAL/FREE); if omitted legacy behavior is preserved. */
  workMode?: WorkMode;
  /** Full settings for work-mode difficulty gates. */
  settings?: RouterSettings;
  excludeKeys?: string[];
  excludeFamilies?: string[];
  onlyFree?: boolean;
  currentRef?: ModelRef | null;
  /** Explicit opt-in for train-on-data contributor models. Default false. */
  allowTrainOnData?: boolean;
}

export function eligibilityRejectReason(store: RouterStore, model: ModelEntry, opts: EligibilityOptions, now = Date.now()): string | null {
  if (!model.enabled || model.status === "disabled") return "disabled";
  if (!model.tools && opts.profile.category !== "documentation") return "no tool calling";
  if (!privacyAllows(model.policyClass, opts.privacy)) return explainPolicyDenial(model.policyClass, opts.privacy);
  if (model.policyClass === "retained_train" && !opts.allowTrainOnData) return "train-on-data model blocked (allowTrainOnDataModels=false)";
  if (opts.mode === "free-only" && !model.free) return "free-only mode";
  if (opts.settings?.allowFreeModels === false && model.free) return "paid-only mode: free models disabled";
  if (opts.workMode === "FREE" && !model.free) return "FREE work mode: paid models blocked";
  if (opts.workMode && opts.workMode !== "NORMAL" && opts.workMode !== "FREE" && opts.settings && !workModeAllowsPaid(opts.workMode, opts.profile, opts.settings) && !model.free) {
    return `${opts.workMode} work mode: paid model reserved (task difficulty ${opts.profile.difficulty} < ${opts.workMode === "ECONOMY" ? opts.settings.economyPaidMinDifficulty : opts.settings.criticalPaidMinDifficulty})`;
  }
  if (opts.pressure === "exhausted" && !model.free) return "quota exhausted: paid models blocked";
  if (opts.onlyFree && !model.free) return "only free models allowed";
  const needed = (opts.profile.contextTokens ?? 0) + (opts.profile.estimatedOutputTokens ?? 0);
  if (model.context > 0 && needed > model.context) return `context ${needed} exceeds ${model.context}`;
  if (model.maxOutput > 0 && opts.profile.estimatedOutputTokens > model.maxOutput) return `output ${opts.profile.estimatedOutputTokens} exceeds max ${model.maxOutput}`;
  if (opts.profile.requiresVision && !model.modalities.includes("image")) return "vision input required";
  if (opts.pressure === "critical" && !model.free && effectiveCostProxy(model) > 2.0 * referenceEffectiveCost()) return "quota critical: expensive model blocked";
  if (opts.workMode === "CRITICAL" && !model.free && effectiveCostProxy(model) > 2.0 * referenceEffectiveCost()) return "CRITICAL work mode: expensive specialist blocked";
  if (opts.excludeKeys?.includes(`${model.providerID}/${model.modelID}`)) return "excluded (failed/explicit)";
  if (opts.excludeFamilies?.length && model.family && opts.excludeFamilies.includes(model.family)) return "family excluded";
  if (store.isModelUnhealthy(model.providerID, model.modelID, now)) return "circuit breaker: recent provider failure";
  return null;
}

export interface DecideInput {
  sessionID?: string;
  /** Provider to restrict candidates to, or null to consider every enabled live model. */
  providerID: string | null;
  profile: TaskProfile;
  current: ModelRef | null;
  kind: RoutingDecision["kind"];
  settings: RouterSettings;
  pressure: Pressure;
  mode: RouterMode;
  /** Adaptive quota work mode derived from live rolling/weekly/monthly meters. */
  workMode?: WorkMode;
  /** Persisted adaptive state (used for FREE->paid upgrade protection). */
  workModeState?: AdaptiveModeState | null;
  /** True after a FREE->paid-capable upgrade: require a clear margin before abandoning a working free master. */
  preserveFreeCurrent?: boolean;
  lock?: ModelRef | null;
  recoveryFromKey?: string;
  /** Chain of models that already failed for this task; recovery conditions on all of them failing. */
  recoveryFailedKeys?: string[];
  /** Optional failure signature for signature-conditioned recovery evidence. */
  recoverySignature?: string;
  /** True for continuation steps of an active task: avoid unnecessary mid-task master churn. */
  continuation?: boolean;
  bypassHysteresis?: boolean;
  allowExpensive?: boolean;
}

export function decide(store: RouterStore, input: DecideInput): RoutingDecision {
  const { providerID, profile, current, settings, pressure, mode } = input;
  const workMode: WorkMode = input.workMode ?? (mode === "free-only" || pressure === "exhausted" ? "FREE" : "NORMAL");
  const base = {
    kind: input.kind,
    previous: current,
    profile,
    pressure,
    mode,
    workMode,
    auto: input.kind === "primary",
  };

  const rejections: Array<{ key: string; reason: string }> = [];
  const all = store.listModels(providerID ?? undefined);
  const eligible: ModelEntry[] = [];
  const eligOpts: EligibilityOptions = { mode, pressure, privacy: profile.privacy, profile, workMode, settings, excludeKeys: profile.excludeModels, allowTrainOnData: settings.allowTrainOnDataModels };
  const rawRecoveryKeys = [...(input.recoveryFailedKeys ?? []), ...(input.recoveryFromKey ? [input.recoveryFromKey] : [])];
  const recoveryKeys = Array.from(new Set(rawRecoveryKeys.map(modelLevelKey)));
  const recoverySet = new Set(recoveryKeys);
  // Failure-cause-aware effort escalation: allow a higher live variant of a failed model only for quality/reasoning signatures.
  const qualitySignature = input.recoverySignature === "assertion" || input.recoverySignature === "unknown" || input.recoverySignature === "runtime_error";
  const failedVariantByModel = new Map<string, string | undefined>();
  for (const raw of rawRecoveryKeys) {
    const [baseKey, variant] = String(raw).split("#");
    const mk = modelLevelKey(baseKey);
    if (variant && !failedVariantByModel.has(mk)) failedVariantByModel.set(mk, variant);
  }
  const escalationVariants = new Map<string, string[]>();
  if (qualitySignature && settings.effortEscalationEnabled && recoveryKeys.length) {
    for (const m of all) {
      const mk = `${m.providerID}/${m.modelID}`;
      if (!recoverySet.has(mk)) continue;
      const higher = higherEffortVariants(m, failedVariantByModel.get(mk) ?? chooseVariant(m, profile.difficulty));
      if (higher.length) escalationVariants.set(mk, higher);
    }
  }
  for (const m of all) {
    let reason = eligibilityRejectReason(store, m, eligOpts);
    const mk = `${m.providerID}/${m.modelID}`;
    if (!reason && recoverySet.has(mk)) {
      if (escalationVariants.has(mk)) reason = null;
      else reason = "failed model excluded during recovery";
    }
    if (reason) {
      rejections.push({ key: mk, reason });
    } else eligible.push(m);
  }

  const allowExploration = profile.difficulty <= 2 && (pressure === "normal" || pressure === "guarded") && workMode !== "FREE" && mode !== "free-only" && recoveryKeys.length === 0;
  const makeScores = (models: ModelEntry[], currentRef: ModelRef | null): Candidate[] => {
    const out: Candidate[] = [];
    const currentFamily = currentRef ? all.find((x) => x.providerID === currentRef.providerID && x.modelID === currentRef.id)?.family : undefined;
    for (const m of models) {
      const mk = `${m.providerID}/${m.modelID}`;
      const esc = escalationVariants.get(mk);
      const variants: Array<string | undefined> = esc ? esc : (settings.dynamicReasoning ? candidateVariantsFor(m, settings) : [chooseVariant(m, profile.difficulty)]);
      for (const v of variants) {
        out.push(scoreCandidate(store, m, v, profile, {
          mode, pressure, settings, workMode, current: currentRef, recoveryFailedKeys: recoveryKeys.length ? recoveryKeys : undefined,
          recoverySignature: input.recoverySignature,
          recoveryEscalation: !!esc,
          preferDifferentFamily: profile.preferDifferentFamily,
          currentFamily,
          allowExploration,
        }));
        if (esc) {
          // Explicit note that this is a same-model effort escalation, not an unconditional retry.
          const last = out[out.length - 1];
          last.reasons.push(`recoveryAction=effort_escalate (${esc.join(",")} after ${input.recoverySignature} failure)`);
        }
      }
      if (currentRef && currentRef.providerID === m.providerID && currentRef.id === m.modelID && refExists(m, currentRef.variant)) {
        // Score the current exact variant even if the dynamic variant loop already included it.
        const already = out.some((c) => c.providerID === m.providerID && c.modelID === m.modelID && (c.variant ?? undefined) === (currentRef.variant ?? undefined));
        if (!already) {
          out.push(scoreCandidate(store, m, currentRef.variant, profile, {
            mode, pressure, settings, workMode, current: currentRef, recoveryFailedKeys: recoveryKeys.length ? recoveryKeys : undefined,
            preferDifferentFamily: profile.preferDifferentFamily,
            currentFamily: m.family,
            allowExploration,
          }));
        }
      }
    }
    return out;
  };

  const finish = (chosen: ModelRef | null, reason: string, scores: Candidate[], extra: Partial<RoutingDecision> = {}): RoutingDecision => ({
    ...base,
    chosen,
    changed: chosen ? !sameModel(chosen, current) : false,
    locked: false,
    reason,
    scores: scores.sort((a, b) => b.score - a.score).slice(0, 12),
    ...extra,
  });

  // Hard checks on an existing lock: privacy always wins; a lock on another provider cannot be served by this request.
  if (input.lock) {
    const poolProvider = input.providerID ?? current?.providerID ?? null;
    if (poolProvider && input.lock.providerID !== poolProvider) {
      return finish(current, `lock ignored: locked model provider '${input.lock.providerID}' differs from session provider '${poolProvider}'`, [], { locked: false });
    }
    const model = store.getModel(input.lock.providerID, input.lock.id);
    const variant = input.lock.variant ?? undefined;
    if (!model || !model.enabled) {
      return finish(current, `lock ignored: unknown or disabled model ${formatModelSpec(input.lock)}`, [], { locked: false });
    }
    if (!refExists(model, variant)) {
      return finish(current, `lock ignored: invalid variant '${variant ?? ""}' for ${formatModelSpec({ providerID: input.lock.providerID, id: input.lock.id })}`, [], { locked: false });
    }
    if (!privacyAllows(model.policyClass, profile.privacy)) {
      const fallback = decide(store, { ...input, lock: null, bypassHysteresis: true });
      return {
        ...fallback,
        locked: false,
        reason: `lock ${formatModelSpec(input.lock)} overridden by privacy policy (${explainPolicyDenial(model.policyClass, profile.privacy)})` + (fallback.chosen ? `; chose ${formatModelSpec(fallback.chosen)}` : ""),
      };
    }
    if (pressure === "exhausted" && !model.free) {
      const recover = decide(store, { ...input, lock: null, bypassHysteresis: true });
      // Only report a bypass when the fallback is an actual different (eligible free) model;
      // when no free fallback exists the router keeps the current model.
      if (recover.chosen && !sameModel(recover.chosen, current)) {
        return { ...recover, locked: false, reason: `lock ${formatModelSpec(input.lock)} bypassed: quota exhausted; fallback selected` };
      }
      return finish(current, `lock kept: quota exhausted and no eligible free fallback`, [], { locked: true });
    }
    if (workMode === "FREE" && !model.free) {
      const recover = decide(store, { ...input, lock: null, bypassHysteresis: true });
      if (recover.chosen && !sameModel(recover.chosen, current)) {
        return { ...recover, locked: false, reason: `lock ${formatModelSpec(input.lock)} bypassed: FREE work mode blocks paid models; free fallback selected` };
      }
      return finish(current, `lock kept: FREE work mode blocks paid lock and no eligible free fallback; safe checkpoint required`, [], { locked: true, blocked: true });
    }
    return finish(input.lock, `locked to ${formatModelSpec(input.lock)} by user`, [], { locked: true });
  }

  if (eligible.length === 0) {
    const why = rejections.slice(0, 3).map((r) => `${r.key}: ${r.reason}`).join("; ");
    if (workMode === "FREE") {
      return finish(null, `BLOCKED: no eligible free model under FREE work mode (${why || "empty catalog"}); safe checkpoint required`, [], { blocked: true });
    }
    return finish(current, `no eligible model (${why || "empty catalog"}); keeping current`, [], { blocked: true });
  }

  const scores = makeScores(eligible, current);
  scores.sort((a, b) => b.score - a.score);
  let best = scores[0];

  // Current model score (if eligible) for hysteresis / cooldown checks.
  const currentModel = current ? all.find((m) => m.providerID === current.providerID && m.modelID === current.id) : undefined;
  const currentEligible = !!current && !!currentModel && !eligibilityRejectReason(store, currentModel, { ...eligOpts, excludeKeys: undefined }) && refExists(currentModel, current.variant);
  let currentCandidate: Candidate | undefined;
  if (currentEligible && currentModel && current) {
    currentCandidate = scores.find((c) => c.providerID === current.providerID && c.modelID === current.id && (c.variant ?? undefined) === (current.variant ?? undefined));
    if (!currentCandidate) {
      currentCandidate = scoreCandidate(store, currentModel, current.variant, profile, { mode, pressure, settings, workMode, current, recoveryFailedKeys: recoveryKeys.length ? recoveryKeys : undefined, preferDifferentFamily: profile.preferDifferentFamily, currentFamily: currentModel.family, allowExploration });
    }
  }

  // After a FREE -> paid-capable upgrade, do not abandon a working free master just because quota renewed:
  // require the normal hysteresis margin (plus a small extra margin if the challenger is paid).
  const preserveFree = !!input.preserveFreeCurrent && !!currentModel?.free;
  const hysteresisActive = !input.bypassHysteresis || preserveFree;
  let transitionCostUsd = 0;
  let guardReason = "";
  if (best && current && currentCandidate && recoveryKeys.length === 0 && !sameModel({ providerID: best.providerID, id: best.modelID, variant: best.variant }, current) && hysteresisActive) {
    const last = input.sessionID ? store.getSessionState(input.sessionID) : undefined;
    const lastSwitchAt = last?.last_switch_at ? Number(last.last_switch_at) : 0;
    const cooldownActive = lastSwitchAt > 0 && Date.now() - lastSwitchAt < settings.cooldownMs;
    const paidChallenger = !!best.model && !best.model.free && preserveFree;
    const margin = currentCandidate.score + settings.switchMargin + (cooldownActive ? 0.05 : 0) + (paidChallenger ? 0.03 : 0) + (input.continuation ? settings.transitionQualityThreshold : 0);
    if (best.score < margin) {
      guardReason = paidChallenger
        ? `renewal protection: keep working free ${formatModelSpec({ providerID: currentCandidate.providerID, id: currentCandidate.modelID, ...(currentCandidate.variant ? { variant: currentCandidate.variant } : {}) })}; paid challenger ${best.score} < margin ${margin.toFixed(3)} (no verified advantage)`
        : `hysteresis/cooldown: best ${best.score} < margin ${margin.toFixed(3)}`;
      best = currentCandidate;
    }
  }

  if (!best) return finish(current, "no candidate scored", [], {});

  // Transition-cost guard: switching models discards the provider prompt cache and re-sends context.
  // Compare that one-off cost with expected per-request savings (or a clear quality gain).
  if (current && currentCandidate && profile.contextTokens > 0 && recoveryKeys.length === 0) {
    const curModel = all.find((m) => m.providerID === current.providerID && m.modelID === current.id);
    const newModel = best.model;
    if (curModel && !sameModel({ providerID: best.providerID, id: best.modelID, variant: best.variant }, current)) {
      transitionCostUsd = transitionCostUsdFor(curModel, newModel, profile.contextTokens);
      const perRequestTokens = profile.contextTokens + Math.max(2000, profile.estimatedOutputTokens || 4000);
      const savingPerRequest = ((effectiveCostProxy(curModel) - effectiveCostProxy(newModel)) * perRequestTokens) / 1_000_000;
      const qualityGain = best.quality - currentCandidate.quality;
      const horizon = Math.max(1, settings.switchSavingHorizon || 6);
      const clearQuality = qualityGain >= settings.transitionQualityThreshold;
      let blocked = false;
      let breakEven: number | null = null;
      if (savingPerRequest <= 0) {
        if (!clearQuality) blocked = true;
      } else {
        breakEven = Math.ceil(transitionCostUsd / savingPerRequest);
        if (breakEven > horizon && !clearQuality) blocked = true;
      }
      if (blocked && transitionCostUsd > 0.000001) {
        guardReason = `transition guard: switch ${formatModelSpec(current)} -> ${formatModelSpec({ providerID: best.providerID, id: best.modelID, ...(best.variant ? { variant: best.variant } : {}) })} would cost ~$${transitionCostUsd.toFixed(4)} transition${breakEven ? `, break-even ${breakEven} requests > horizon ${horizon}` : " and does not reduce per-request cost"}, quality gain ${qualityGain.toFixed(3)} < ${settings.transitionQualityThreshold}`;
        best = currentCandidate;
      } else {
        best = { ...best, reasons: [...best.reasons, `transitionCost=$${transitionCostUsd.toFixed(4)}${breakEven ? `, breakEven=${breakEven}` : ""}`] };
      }
    }
  }
  if (best && current && currentCandidate && recoveryKeys.length === 0 && !sameModel({ providerID: best.providerID, id: best.modelID, variant: best.variant }, current) && hysteresisActive) {
    const last = input.sessionID ? store.getSessionState(input.sessionID) : undefined;
    const lastSwitchAt = last?.last_switch_at ? Number(last.last_switch_at) : 0;
    const cooldownActive = lastSwitchAt > 0 && Date.now() - lastSwitchAt < settings.cooldownMs;
    const paidChallenger = !!best.model && !best.model.free && preserveFree;
    const margin = currentCandidate.score + settings.switchMargin + (cooldownActive ? 0.05 : 0) + (paidChallenger ? 0.03 : 0) + (input.continuation ? settings.transitionQualityThreshold : 0);
    if (best.score < margin) {
      guardReason = guardReason || `hysteresis/cooldown: best ${formatModelSpec({ providerID: best.providerID, id: best.modelID, ...(best.variant ? { variant: best.variant } : {}) })} (${best.score}) < margin ${margin.toFixed(3)}${input.continuation ? " (continuation churn guard)" : ""}`;
      best = currentCandidate;
    }
  }

  const chosen: ModelRef = { providerID: best.providerID, id: best.modelID, ...(best.variant ? { variant: best.variant } : {}) };
  let reason: string;
  if (sameModel(chosen, current)) {
    reason = `${guardReason ? guardReason + "; " : ""}keep ${formatModelSpec(chosen)} (score ${best.score}; prior ${best.prior}${best.empiricalN ? `, learned n=${best.empiricalN}` : ""})`;
  } else if (recoveryKeys.length) {
    const recAction = best.reasons.find((r) => r.startsWith("recoveryAction="));
    reason = `recovery after [${recoveryKeys.join(", ")}] failed: ${formatModelSpec(chosen)} score ${best.score} (${best.reasons.filter((r) => r.startsWith("recovery")).join("; ")})`;
    if (recAction) reason += `; ${recAction}`;
  } else {
    const tc = transitionCostUsd > 0 ? `; transitionCost=$${transitionCostUsd.toFixed(4)}` : "";
    const wm = workMode !== "NORMAL" ? `; workMode=${workMode}` : "";
    reason = `route ${formatModelSpec(current)} -> ${formatModelSpec(chosen)}: score ${best.score} vs current ${currentCandidate ? currentCandidate.score : "n/a"}${tc}${wm}; ${best.reasons.slice(0, 5).join("; ")}`;
  }
  return finish(chosen, reason, scores, {
    ...(transitionCostUsd > 0 ? { transitionCostUsd } : {}),
    ...(best.reasons.some((r) => r.startsWith("recoveryAction=effort_escalate")) ? { recoveryAction: "effort_escalate" } : {}),
  });
}

/** Build the default task profile used for ad-hoc model selection. */
export function defaultProfile(overrides: Partial<TaskProfile> = {}): TaskProfile {
  return {
    category: "completion",
    categories: ["completion"],
    difficulty: 2,
    privacy: "private",
    requiresVision: false,
    contextTokens: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 4096,
    ...overrides,
  };
}

export { defaultMasterRef, costFor, remainingUsd };
