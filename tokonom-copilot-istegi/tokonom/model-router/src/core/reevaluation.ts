/**
 * V9 WP14: version/price/availability-aware re-evaluation. Detects catalog changes (revision,
 * pricing, free flag, status, context) against a persisted snapshot and identifies affected
 * categories/learned evidence that must be re-evaluated before trusting old routing decisions.
 */
import type { RouterStore } from "./store.ts";

export interface ModelSnapshotEntry {
  providerID: string; modelID: string; revision: string | null; free: boolean; status: string; enabled: boolean;
  input: number; output: number; cacheRead: number; cacheWrite: number; context: number; variants: string[];
}

export interface ModelChange {
  modelKey: string; providerID: string; modelID: string;
  fields: Array<{ field: string; before: unknown; after: unknown }>;
  severity: "availability" | "pricing" | "capability" | "revision";
}

export interface ReevaluationPlan {
  generatedAt: string;
  baselineSnapshotAt: string | null;
  changedModels: ModelChange[];
  affectedCategories: string[];
  staleRunCount: number;
  actions: string[];
  notes: string[];
}

const SNAPSHOT_KEY = "v9_model_snapshot_v1";

function snapshotOf(store: RouterStore): { capturedAt: number; models: Record<string, ModelSnapshotEntry> } {
  const models: Record<string, ModelSnapshotEntry> = {};
  for (const m of store.listModels()) {
    models[`${m.providerID}/${m.modelID}`] = {
      providerID: m.providerID, modelID: m.modelID, revision: m.revision ?? null, free: !!m.free, status: m.status, enabled: !!m.enabled,
      input: Number(m.input ?? 0), output: Number(m.output ?? 0), cacheRead: Number(m.cacheRead ?? 0), cacheWrite: Number(m.cacheWrite ?? 0), context: Number(m.context ?? 0), variants: [...(m.variants ?? [])].sort(),
    };
  }
  return { capturedAt: Date.now(), models };
}

export function saveModelSnapshot(store: RouterStore): { capturedAt: number; count: number } {
  const snap = snapshotOf(store);
  store.setSetting(SNAPSHOT_KEY, snap);
  return { capturedAt: snap.capturedAt, count: Object.keys(snap.models).length };
}

export function loadModelSnapshot(store: RouterStore): { capturedAt: number; models: Record<string, ModelSnapshotEntry> } | null {
  const saved = store.getSetting<{ capturedAt: number; models: Record<string, ModelSnapshotEntry> } | null>(SNAPSHOT_KEY, null);
  return saved && saved.models ? saved : null;
}

export function detectModelChanges(store: RouterStore, opts: { saveSnapshot?: boolean } = {}): { baselineAt: string | null; changes: ModelChange[]; added: string[]; removed: string[] } {
  const prev = loadModelSnapshot(store);
  const cur = snapshotOf(store);
  const baselineAt = prev ? new Date(prev.capturedAt).toISOString() : null;
  const changes: ModelChange[] = [];
  const added: string[] = []; const removed: string[] = [];
  if (prev) {
    for (const [key, c] of Object.entries(cur.models)) {
      const p = prev.models[key];
      if (!p) { added.push(key); continue; }
      const fields: ModelChange["fields"] = [];
      const check = (field: string, before: unknown, after: unknown) => { if (JSON.stringify(before) !== JSON.stringify(after)) fields.push({ field, before, after }); };
      check("revision", p.revision, c.revision); check("free", p.free, c.free); check("status", p.status, c.status); check("enabled", p.enabled, c.enabled);
      check("input", p.input, c.input); check("output", p.output, c.output); check("cacheRead", p.cacheRead, c.cacheRead); check("cacheWrite", p.cacheWrite, c.cacheWrite);
      check("context", p.context, c.context); check("variants", p.variants, c.variants);
      if (fields.length) {
        const names = fields.map((f) => f.field);
        const severity: ModelChange["severity"] = names.some((n) => ["free", "status", "enabled"].includes(n)) ? "availability" : names.some((n) => ["input", "output", "cacheRead", "cacheWrite"].includes(n)) ? "pricing" : names.some((n) => ["context", "variants"].includes(n)) ? "capability" : "revision";
        changes.push({ modelKey: key, providerID: c.providerID, modelID: c.modelID, fields, severity });
      }
    }
    for (const key of Object.keys(prev.models)) if (!cur.models[key]) removed.push(key);
  }
  if (opts.saveSnapshot !== false) store.setSetting(SNAPSHOT_KEY, cur);
  return { baselineAt, changes, added, removed };
}

export function planReevaluation(store: RouterStore, opts: { saveSnapshot?: boolean; now?: number } = {}): ReevaluationPlan {
  const det = detectModelChanges(store, { saveSnapshot: opts.saveSnapshot });
  const changedKeys = new Set([...det.changes.map((c) => c.modelKey), ...det.added, ...det.removed]);
  const affectedCategories = new Set<string>();
  let staleRunCount = 0;
  if (changedKeys.size) {
    const rows = store.db.all<any>("SELECT provider_id, model_id, category, success FROM runs WHERE verified = 1 AND source = 'benchmark' AND source NOT LIKE '%aborted%'");
    for (const r of rows) {
      const key = `${r.provider_id}/${r.model_id}`;
      if (changedKeys.has(key)) { staleRunCount++; if (r.category) affectedCategories.add(String(r.category)); }
    }
  }
  const actions: string[] = [];
  const changedFields = new Set(det.changes.flatMap((c) => c.fields.map((f) => f.field)));
  if (det.changes.some((c) => c.severity === "availability") || det.added.length || det.removed.length || ["free", "status", "enabled"].some((f) => changedFields.has(f))) actions.push("re-probe free/paid availability and update circuit breaker state");
  if (["input", "output", "cacheRead", "cacheWrite"].some((f) => changedFields.has(f))) actions.push("recompute expected-cost selector and cost ledger projections with new list prices");
  if (["revision", "context", "variants"].some((f) => changedFields.has(f))) actions.push("down-weight stale revision evidence and re-run a validation sample before promoting routing changes");
  if (affectedCategories.size) actions.push(`re-evaluate affected categories: ${Array.from(affectedCategories).sort().join(", ")}`);
  if (!changedKeys.size) actions.push("no catalog changes detected; existing evidence remains current");
  return {
    generatedAt: new Date(opts.now ?? Date.now()).toISOString(), baselineSnapshotAt: det.baselineAt, changedModels: det.changes, affectedCategories: Array.from(affectedCategories).sort(), staleRunCount, actions,
    notes: [
      "Model revision/price/availability changes invalidate or weaken learned evidence; re-evaluation is required before trusting old routing choices.",
      "Snapshot is stored in router settings (v9_model_snapshot_v1); detectModelChanges updates it unless saveSnapshot=false.",
      det.baselineAt ? `Compared against snapshot captured ${det.baselineAt}.` : "No previous snapshot existed; baseline snapshot created now.",
    ],
  };
}
