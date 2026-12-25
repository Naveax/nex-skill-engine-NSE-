/**
 * V8 free-first, quality-gated cascade planner (deterministic, 0 LLM calls).
 * Tier 0 deterministic op -> Tier 1 local helper (optional; none by default — local 1.5B failed 0/4)
 * -> Tier 2 best free -> Tier 3 alternate free -> Tier 4 low-cost paid -> Tier 5 strong paid.
 * Expected total completion cost per candidate = estimated list-price attempt cost / smoothed success
 * probability + free deterministic verification ($0). Failed/retry costs are included via lower pSuccess.
 */
import type { RouterStore } from "./store.ts";
import type { ModelEntry, PrivacyClass } from "./types.ts";
import { costFor } from "./quota.ts";
import { privacyAllows } from "./privacy.ts";
import { priorFor } from "./priors.ts";
import { getGlobalSettings, type RouterSettings } from "./settings.ts";
import { buildExpertiseReport } from "./expertise.ts";
import { classifyZeroLlmTask } from "./zeroLlm.ts";

export type CascadeTierId = 0 | 1 | 2 | 3 | 4 | 5;

export interface CascadeCandidate {
  key: string;
  providerID: string;
  modelID: string;
  variant?: string;
  free: boolean;
  tier: CascadeTierId;
  pSuccess: number;
  evidenceN: number;
  estCostUsd: number;
  expectedCostUsd: number;
  reasons: string[];
}

export interface CascadeTier {
  tier: CascadeTierId;
  name: string;
  candidates: CascadeCandidate[];
}

export interface CascadePlan {
  category: string;
  difficulty: number;
  privacy: PrivacyClass;
  allowFree: boolean;
  allowPaid: boolean;
  deterministic: { solvable: boolean; op?: string; confidence?: string; safety?: string; reason?: string } | null;
  tiers: CascadeTier[];
  ordered: CascadeCandidate[];
  recommendedTier: CascadeTierId | null;
  recommended: CascadeCandidate | null;
  notes: string[];
}

export interface CascadeInput {
  store: RouterStore;
  category: string;
  difficulty: number;
  privacy?: PrivacyClass;
  prompt?: string;
  allowPaid?: boolean;
  allowFree?: boolean;
  estimatedTokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  settings?: RouterSettings;
  localCandidates?: Array<{ key: string; pSuccess: number; expectedLatencyMs?: number }>;
}

const TIER_NAMES: Record<CascadeTierId, string> = {
  0: "Tier 0 deterministic execution (zero LLM)",
  1: "Tier 1 local low-cost helper",
  2: "Tier 2 best free model",
  3: "Tier 3 alternate free specialist",
  4: "Tier 4 low-cost paid model",
  5: "Tier 5 strong paid model",
};

function eligible(model: ModelEntry, privacy: PrivacyClass, allowFree: boolean, allowPaid: boolean, settings: RouterSettings): string | null {
  if (!model.enabled || model.status === "disabled") return "disabled";
  if (!model.tools) return "no tool calling";
  if (!privacyAllows(model.policyClass, privacy)) return "privacy policy blocks model";
  if (model.policyClass === "retained_train" && !settings.allowTrainOnDataModels) return "train-on-data blocked";
  if (model.free && !allowFree) return "free models disabled";
  if (!model.free && !allowPaid) return "paid models disabled";
  return null;
}

export function planCascade(input: CascadeInput): CascadePlan {
  const { store } = input;
  const settings = input.settings ?? getGlobalSettings(store);
  const privacy: PrivacyClass = input.privacy ?? settings.privacyDefault;
  const allowFree = input.allowFree ?? settings.allowFreeModels;
  const allowPaid = input.allowPaid ?? true;
  const category = String(input.category || "completion");
  const difficulty = Math.max(0, Math.min(4, Math.round(Number(input.difficulty ?? 2))));
  const notes: string[] = [];

  let deterministic: CascadePlan["deterministic"] = null;
  if (input.prompt) {
    const c = classifyZeroLlmTask(input.prompt);
    deterministic = { solvable: !!c.solvable, op: c.op ?? undefined, confidence: c.confidence, safety: c.safety, reason: c.reason };
  }
  const tiers: CascadeTier[] = [0, 1, 2, 3, 4, 5].map((t) => ({ tier: t as CascadeTierId, name: TIER_NAMES[t as CascadeTierId], candidates: [] }));

  // Tier 0: explicit safe deterministic operations only.
  if (deterministic?.solvable && deterministic.safety === "safe") {
    tiers[0].candidates.push({
      key: `deterministic:${deterministic.op ?? "local"}`, providerID: "local", modelID: `zero-llm-${deterministic.op ?? "op"}`, free: true, tier: 0,
      pSuccess: 1, evidenceN: 0, estCostUsd: 0, expectedCostUsd: 0, reasons: [deterministic.reason ?? "explicit safe deterministic task"],
    });
  }
  // Tier 1: optional local helper candidates passed in by caller (default none; local 1.5B measured 0/4).
  for (const lc of input.localCandidates ?? []) {
    const p = Math.max(0.01, Math.min(0.99, Number(lc.pSuccess)));
    tiers[1].candidates.push({ key: `local:${lc.key}`, providerID: "local", modelID: lc.key, free: true, tier: 1, pSuccess: p, evidenceN: 0, estCostUsd: 0, expectedCostUsd: 0, reasons: ["caller-provided local candidate", `expectedLatencyMs=${lc.expectedLatencyMs ?? "unknown"}`] });
  }

  const exp = buildExpertiseReport(store, { includeHoldout: false });
  const expMap = new Map(exp.rows.map((r) => [r.key, r]));
  const usage = {
    input: input.estimatedTokens?.input ?? 8000,
    output: input.estimatedTokens?.output ?? 1500,
    cacheRead: input.estimatedTokens?.cacheRead ?? 30000,
    cacheWrite: input.estimatedTokens?.cacheWrite ?? 0,
  };
  const ALPHA = 2;
  const candidates: CascadeCandidate[] = [];
  for (const model of store.listModels()) {
    const rej = eligible(model, privacy, allowFree, allowPaid, settings);
    if (rej) continue;
    const liveVariants: Array<string | undefined> = model.variants.length ? model.variants : [undefined];
    for (const variant of liveVariants) {
      const key = `${model.providerID}/${model.modelID}${variant ? "#" + variant : ""}`;
      const prior = priorFor({ providerID: model.providerID, modelID: model.modelID }, category as any, difficulty).score;
      const row = expMap.get(key);
      const baseRow = expMap.get(`${model.providerID}/${model.modelID}`);
      let p = prior, evidenceN = 0;
      if (row && row.n > 0) {
        p = (row.successes + ALPHA * prior) / (row.n + ALPHA);
        evidenceN = row.n;
      } else if (baseRow && baseRow.n > 0) {
        // unproven variant shrinks toward model-level evidence with a small uncertainty penalty
        p = Math.max(0.02, (baseRow.successes + ALPHA * prior) / (baseRow.n + ALPHA) - 0.03);
        evidenceN = baseRow.n;
      }
      const estCost = model.free ? 0 : costFor(model, usage, 0);
      const expCost = estCost / Math.max(0.05, p);
      candidates.push({
        key, providerID: model.providerID, modelID: model.modelID, variant, free: model.free,
        tier: model.free ? 2 : 4, pSuccess: Number(p.toFixed(4)), evidenceN,
        estCostUsd: Number(estCost.toFixed(6)), expectedCostUsd: Number(expCost.toFixed(6)),
        reasons: [`prior=${prior.toFixed(3)}`, `smoothedSuccess=${p.toFixed(3)}`, `estCost=$${estCost.toFixed(5)}`, `expectedCost/attempt=$${expCost.toFixed(5)}`],
      });
    }
  }
  const free = candidates.filter((c) => c.free).sort((a, b) => b.pSuccess - a.pSuccess || b.evidenceN - a.evidenceN || a.key.localeCompare(b.key));
  const paid = candidates.filter((c) => !c.free);
  const freeT2 = free[0] ?? null;
  if (freeT2) { freeT2.tier = 2; tiers[2].candidates.push(freeT2); }
  if (free.length > 1) {
    const alt = free.slice(1).sort((a, b) => {
      const aDiff = a.providerID !== freeT2?.providerID || a.modelID.split("-")[0] !== freeT2?.modelID.split("-")[0] ? 1 : 0;
      const bDiff = b.providerID !== freeT2?.providerID || b.modelID.split("-")[0] !== freeT2?.modelID.split("-")[0] ? 1 : 0;
      return bDiff - aDiff || b.pSuccess - a.pSuccess || a.key.localeCompare(b.key);
    })[0];
    if (alt) { alt.tier = 3; tiers[3].candidates.push(alt); }
  }
  const paidByExpected = [...paid].sort((a, b) => a.expectedCostUsd - b.expectedCostUsd || b.pSuccess - a.pSuccess);
  const lowCost = paidByExpected[0] ?? null;
  if (lowCost) { lowCost.tier = 4; tiers[4].candidates.push(lowCost); }
  const strong = [...paid].filter((c) => c !== lowCost).sort((a, b) => b.pSuccess - a.pSuccess || a.expectedCostUsd - b.expectedCostUsd)[0] ?? null;
  if (strong) { strong.tier = 5; tiers[5].candidates.push(strong); }
  else if (lowCost) {
    // Only one paid model available: also expose it as the strong fallback tier by cloning.
    tiers[5].candidates.push({ ...lowCost, tier: 5, reasons: [...lowCost.reasons, "only paid candidate available; reused as strong paid fallback"] });
  }

  const ordered = tiers.flatMap((t) => t.candidates);
  const recommended = ordered[0] ?? null;
  if (!ordered.length) notes.push("no eligible candidate under current privacy/quota/model settings; task should be blocked with a safe checkpoint");
  if (deterministic && deterministic.solvable && deterministic.safety !== "safe") notes.push("deterministic classifier refused a non-safe/ambiguous task; normal cascade required");
  if (!allowFree) notes.push("free models disabled (paid-only mode)");
  if (!free.length) notes.push("no eligible free models (privacy/quota/availability)");
  if (privacy === "private" || privacy === "sensitive") notes.push(`privacy=${privacy}: free models with unknown/not_zdr policy are excluded by privacyAllows`);
  notes.push("Costs are list-price proxies from measured tokens/priors; free candidates have $0 marginal API cost. Real allowance must be measured separately.");
  return {
    category, difficulty, privacy, allowFree, allowPaid, deterministic, tiers, ordered, recommendedTier: recommended?.tier ?? null, recommended, notes,
  };
}
