import priorsData from "../../data/priors.json" with { type: "json" };
import type { RouterStore } from "./store.ts";
import type { ModelRef } from "./types.ts";
import { clamp, modelKey } from "./util.ts";

export interface PriorEntry {
  default?: number;
  curve?: number[];
  categories?: Record<string, number>;
  notes?: string;
  sources?: string[];
}

interface PriorsFile {
  version: number;
  updated: string;
  method: string;
  default: number;
  default_uncertainty: number;
  default_curve: number[];
  models: Record<string, PriorEntry>;
}

const DATA = priorsData as unknown as PriorsFile;

export function priorsMetadata(): { version: number; updated: string; method: string; models: number } {
  return { version: DATA.version, updated: DATA.updated, method: DATA.method, models: Object.keys(DATA.models).length };
}

export function priorEntry(ref: { providerID: string; id?: string; modelID?: string }): PriorEntry | undefined {
  return DATA.models[modelKey(ref)];
}

/** Effective prior for a model/category/difficulty, in [0.02, 0.98]. */
export function priorFor(ref: { providerID: string; id?: string; modelID?: string }, category?: string, difficulty = 2): { score: number; uncertainty: number; hasEntry: boolean } {
  const entry = priorEntry(ref);
  const curve = entry?.curve && entry.curve.length >= 5 ? entry.curve : DATA.default_curve;
  const d = clamp(Math.round(difficulty), 0, 4);
  let score = curve[d] ?? 0.5;
  if (category && entry?.categories && typeof entry.categories[category] === "number") {
    score = curve[d] + (entry.categories[category] - (curve[2] ?? 0.5));
  }
  return { score: clamp(score, 0.02, 0.98), uncertainty: DATA.default_uncertainty, hasEntry: !!entry };
}

export function seedPriors(store: RouterStore): number {
  let count = 0;
  store.transaction(() => {
    for (const [key, entry] of Object.entries(DATA.models)) {
      const slash = key.indexOf("/");
      if (slash <= 0) continue;
      const providerID = key.slice(0, slash);
      const modelID = key.slice(slash + 1);
      const source = (entry.sources ?? []).join("; ") || "priors.json";
      const notes = entry.notes ?? "";
      const base = entry.default ?? 0.5;
      store.upsertPrior(providerID, modelID, "_default", base, DATA.default_uncertainty, source, notes);
      count++;
      for (const [category, score] of Object.entries(entry.categories ?? {})) {
        store.upsertPrior(providerID, modelID, category, score, DATA.default_uncertainty, source, notes);
        count++;
      }
    }
  });
  return count;
}

export function listPriorsFor(ref: ModelRef): Array<{ category: string; score: number; source: string }> {
  const entry = priorEntry(ref);
  if (!entry) return [];
  return Object.entries(entry.categories ?? {}).map(([category, score]) => ({ category, score, source: (entry.sources ?? []).join("; ") || "priors.json" }));
}
