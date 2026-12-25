import type { ModelEntry, TaskProfile } from "./types.ts";
import type { RouterSettings } from "./settings.ts";
import { costFor } from "./quota.ts";
import { clamp, round } from "./util.ts";

export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function abstractEffort(variant?: string | null): EffortLevel | undefined {
  const v = String(variant ?? "").trim().toLowerCase();
  if (!v) return undefined;
  if ((EFFORT_LEVELS as readonly string[]).includes(v)) return v as EffortLevel;
  if (v === "thinking") return "high";
  return undefined;
}

export function effortRank(level?: string | null): number {
  const a = abstractEffort(level);
  return a ? EFFORT_LEVELS.indexOf(a) : -1;
}

/** Expected reasoning/output-token multiplier by variant; used for joint effort cost estimates (not billing). */
export function variantReasoningMultiplier(variant?: string | null): number {
  const a = abstractEffort(variant);
  switch (a) {
    case "none": return 0.6;
    case "minimal": return 0.7;
    case "low": return 0.85;
    case "medium": return 1.0;
    case "high": return 1.35;
    case "xhigh": return 1.7;
    case "max": return 2.0;
    default: return 1.0;
  }
}

/** Recommended starting effort by task difficulty/category/risk; a hypothesis adjusted by measured variant evidence. */
export function targetEffortFor(profile: TaskProfile): EffortLevel {
  let d = clamp(Math.round(profile.difficulty), 0, 4);
  const risky = new Set(["security", "concurrency", "architecture", "cpp", "rust", "memory_management", "debugging", "error_recovery"]);
  if ([profile.category, ...(profile.categories ?? [])].some((c) => risky.has(c))) d = Math.min(4, d + (profile.difficulty >= 2 ? 1 : 0));
  if (profile.requiresVision && d < 2) d = 2;
  const map: EffortLevel[] = ["none", "low", "medium", "high", "max"];
  return map[d];
}

/** Small effort-alignment prior adjustment; only applies when a variant is explicitly selected. */
export function effortPriorAdjustment(variant: string | undefined, profile: TaskProfile): number {
  const actual = abstractEffort(variant);
  if (!actual) return 0;
  const target = targetEffortFor(profile);
  const delta = effortRank(actual) - effortRank(target);
  // Reward alignment, penalize both under-thinking on hard tasks and unnecessary reasoning on easy tasks.
  if (delta === 0) return 0.025;
  if (Math.abs(delta) === 1) return delta < 0 ? 0.0 : 0.008;
  return -Math.min(0.04, 0.012 * Math.abs(delta));
}

export function candidateVariantsFor(model: ModelEntry, settings: RouterSettings): Array<string | undefined> {
  const variants = model.variants ?? [];
  if (!variants.length) return [undefined];
  if (!settings.dynamicReasoning) return [undefined];
  return variants;
}

export function higherEffortVariants(model: ModelEntry, failedVariant?: string | null): string[] {
  const failedRank = effortRank(failedVariant);
  return (model.variants ?? []).filter((v) => {
    const r = effortRank(v);
    if (r < 0) return false;
    return failedRank < 0 ? true : r > failedRank;
  });
}

export interface EffortCostEstimate {
  variant?: string;
  reasoningMultiplier: number;
  inputTokens: number;
  outputTokens: number;
  expectedAttemptUsd: number;
}

export function estimateEffortAttempt(model: ModelEntry, variant: string | undefined, profile: TaskProfile): EffortCostEstimate {
  const mult = variantReasoningMultiplier(variant);
  const inputTokens = Math.max(0, Math.round(profile.estimatedInputTokens || Math.min(profile.contextTokens || 4000, 4000)));
  const outputTokens = Math.max(256, Math.round((profile.estimatedOutputTokens || 4096) * mult));
  const cacheRead = Math.max(0, Math.round(profile.contextTokens * 0.5));
  const usd = model.free ? 0 : costFor(model, { input: inputTokens, output: outputTokens, cacheRead, cacheWrite: 0 }, profile.contextTokens);
  return { variant, reasoningMultiplier: mult, inputTokens, outputTokens, expectedAttemptUsd: round(usd, 6) };
}

/** Abstract effort label for reporting candidate reasoning levels. */
export function effortLabel(variant?: string | null): string {
  const a = abstractEffort(variant);
  return a ?? (variant ? String(variant) : "none");
}
