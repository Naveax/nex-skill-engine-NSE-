import type { RouterStore } from "./store.ts";
import type { ModelEntry } from "./types.ts";

export type FreePoolStatus = "accessible" | "blocked" | "train_blocked" | "untested" | "removed";

export interface FreePoolEntry {
  key: string;
  providerID: string;
  modelID: string;
  name: string;
  family: string;
  policyClass: string;
  trainOnData: boolean;
  context: number;
  maxOutput: number;
  variants: string[];
  status: FreePoolStatus;
  reason?: string;
  firstSeenAt: number;
  lastCheckedAt?: number;
  lastProbeAt?: number;
  removedAt?: number;
}

export interface FreePoolState {
  updatedAt: number;
  entries: Record<string, FreePoolEntry>;
  /** Newly discovered free models awaiting controlled evaluation (probe / shadow / benchmark). */
  discoveryQueue: string[];
}

export const FREE_POOL_META_KEY = "free_pool_state";

/** Known candidate names from the request; live catalog IDs are the source of truth, never fabricated. */
export const KNOWN_FREE_MODEL_HINTS: Array<{ label: string; providerID?: string; modelID: string }> = [
  { label: "DeepSeek V4.1 Flash 1214 Free", providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
  { label: "Muse Ember 1.1 Free", providerID: "opencode", modelID: "muse-ember-1.1-free" },
  { label: "SubQ Savant 1.4 Free (Go)", providerID: "opencode-go", modelID: "subq-savant-1.4-free" },
  { label: "SubQ Savant 1.4 Free (OpenCode)", providerID: "opencode", modelID: "subq-savant-1.4-free" },
  { label: "MiMo V2.6 Flash Free", providerID: "opencode", modelID: "mimo-v2.6-flash-free" },
  { label: "Hy4 Flash Free", providerID: "opencode", modelID: "hy4-flash-free" },
  { label: "Nemotron 3.5 Super VL Free", providerID: "opencode", modelID: "nemotron-3.5-super-vl-free" },
  { label: "Flint 1.1 Free", providerID: "opencode", modelID: "flint-v1.1-free" },
  { label: "Iceman Free", providerID: "opencode", modelID: "iceman-free" },
  { label: "Iceman Contributor Free", providerID: "opencode-go", modelID: "iceman-contributor-free" },
  { label: "Nemotron 3.5 Lightning Free", providerID: "opencode", modelID: "nemotron-3.5-lightning-free" },
  { label: "Big Pickle", providerID: "opencode", modelID: "big-pickle" },
  { label: "Beam Contributor", providerID: "opencode-go", modelID: "beam-contributor" },
  { label: "Tidepool Alpha Free", modelID: "tidepool-alpha-free" },
];

export function loadFreePoolState(store: RouterStore): FreePoolState {
  try {
    const raw = store.metaGet(FREE_POOL_META_KEY);
    if (!raw) return { updatedAt: 0, entries: {}, discoveryQueue: [] };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.entries) return { updatedAt: 0, entries: {}, discoveryQueue: [] };
    return { updatedAt: Number(parsed.updatedAt ?? 0), entries: parsed.entries, discoveryQueue: Array.isArray(parsed.discoveryQueue) ? parsed.discoveryQueue : [] };
  } catch {
    return { updatedAt: 0, entries: {}, discoveryQueue: [] };
  }
}

export function saveFreePoolState(store: RouterStore, state: FreePoolState): void {
  store.metaSet(FREE_POOL_META_KEY, JSON.stringify(state));
}

export interface FreePoolReconcileResult {
  state: FreePoolState;
  accessible: number;
  blocked: number;
  trainBlocked: number;
  untested: number;
  removed: number;
  discovered: string[];
  removedNow: string[];
  liveFree: number;
}

function isBlockedOutcome(outcome: string): boolean {
  return outcome === "free_limit_go_active" || outcome === "rate_limit" || outcome === "quota_exhausted" || outcome === "provider_access_error";
}

/**
 * Reconcile live catalog free models (free = input/output price 0, enabled, active) into the persisted
 * free pool. Removed/unavailable models leave the candidate pool immediately; newly discovered free
 * models enter the controlled-evaluation queue (untested) and are persisted for audit.
 */
export function reconcileFreePool(
  store: RouterStore,
  opts: { live?: ModelEntry[]; now?: number; trainOnDataAllowed?: boolean; probeTtlMs?: number; freeCooldownMs?: number } = {},
): FreePoolReconcileResult {
  const now = opts.now ?? Date.now();
  const trainAllowed = !!opts.trainOnDataAllowed;
  const probeTtlMs = opts.probeTtlMs ?? 6 * 3600_000;
  const freeCooldownMs = opts.freeCooldownMs ?? 30 * 60_000;
  return store.transaction(() => {
    const prev = loadFreePoolState(store);
    const entries: Record<string, FreePoolEntry> = { ...prev.entries };
    const queue = new Set(prev.discoveryQueue);
    const liveModels = opts.live ?? store.listModels();
    const liveFree = liveModels.filter((m) => m.free && m.enabled && m.status !== "disabled");
    const liveKeys = new Set<string>();
    const discovered: string[] = [];
    for (const m of liveFree) {
      const key = `${m.providerID}/${m.modelID}`;
      liveKeys.add(key);
      let entry = entries[key];
      if (!entry || entry.status === "removed") {
        const isNew = !entry;
        entry = {
          key, providerID: m.providerID, modelID: m.modelID, name: m.name, family: m.family,
          policyClass: m.policyClass, trainOnData: m.policyClass === "retained_train",
          context: m.context, maxOutput: m.maxOutput, variants: [...(m.variants ?? [])],
          status: m.policyClass === "retained_train" && !trainAllowed ? "train_blocked" : "untested",
          reason: m.policyClass === "retained_train" && !trainAllowed ? "train-on-data contributor blocked (allowTrainOnDataModels=false)" : "newly discovered; awaiting controlled free probe/benchmark",
          firstSeenAt: now, lastCheckedAt: now,
        };
        entries[key] = entry;
        if (isNew) discovered.push(key);
        if (entry.status === "untested") queue.add(key);
        store.audit("free_model_discovered", { model: key, policyClass: m.policyClass, context: m.context, variants: m.variants }, undefined, undefined, key);
      } else {
        // Refresh immutable catalog metadata; preserve probe-derived state.
        entry = {
          ...entry, name: m.name, family: m.family, policyClass: m.policyClass,
          trainOnData: m.policyClass === "retained_train", context: m.context, maxOutput: m.maxOutput, variants: [...(m.variants ?? [])],
        };
        entries[key] = entry;
      }
      // Apply latest live probe evidence if recent.
      const probe = store.listFreeProbes({ providerID: m.providerID, modelID: m.modelID, limit: 1 })[0];
      if (probe) {
        const at = Number(probe.created_at);
        const age = now - at;
        const outcome = String(probe.outcome ?? "");
        if (outcome === "train_on_data_blocked") {
          entry.status = "train_blocked";
          entry.reason = "live probe: every provider serving this model trains on request data";
          entry.lastProbeAt = at;
          entry.lastCheckedAt = at;
          queue.delete(key);
        } else if (outcome === "ok" && age <= probeTtlMs) {
          entry.status = "accessible";
          entry.reason = "live probe ok";
          entry.lastProbeAt = at;
          entry.lastCheckedAt = at;
          queue.delete(key);
        } else if (isBlockedOutcome(outcome) && age <= freeCooldownMs) {
          entry.status = "blocked";
          entry.reason = `live probe: ${outcome}`;
          entry.lastProbeAt = at;
          entry.lastCheckedAt = at;
        } else if (outcome === "timeout" && age <= freeCooldownMs) {
          entry.reason = "last probe timed out (accessibility unverified)";
          entry.lastProbeAt = at;
        }
      }
      if (m.policyClass === "retained_train" && !trainAllowed) {
        entry.status = "train_blocked";
        entry.reason = "train-on-data contributor blocked (allowTrainOnDataModels=false)";
        queue.delete(key);
      }
    }
    const removedNow: string[] = [];
    for (const [key, entry] of Object.entries(entries)) {
      if (!liveKeys.has(key)) {
        if (entry.status !== "removed") {
          entry.status = "removed";
          entry.removedAt = now;
          entry.reason = "not in live catalog (removed/disabled/paid)";
          entry.lastCheckedAt = now;
          removedNow.push(key);
          queue.delete(key);
          store.audit("free_model_removed", { model: key, reason: entry.reason }, undefined, undefined, key);
        }
      }
    }
    const state: FreePoolState = { updatedAt: now, entries, discoveryQueue: Array.from(queue).sort() };
    saveFreePoolState(store, state);
    const vals = Object.values(entries);
    return {
      state,
      accessible: vals.filter((e) => e.status === "accessible").length,
      blocked: vals.filter((e) => e.status === "blocked").length,
      trainBlocked: vals.filter((e) => e.status === "train_blocked").length,
      untested: vals.filter((e) => e.status === "untested").length,
      removed: vals.filter((e) => e.status === "removed").length,
      discovered,
      removedNow,
      liveFree: liveFree.length,
    };
  });
}

/** Record a free accessibility probe result into the persisted pool state (called by mr free-probe). */
export function recordFreePoolProbe(store: RouterStore, input: { providerID: string; modelID: string; outcome: string; now?: number; trainOnDataAllowed?: boolean }): void {
  const entry = loadFreePoolState(store).entries[`${input.providerID}/${input.modelID}`];
  if (!entry) return;
  const now = input.now ?? Date.now();
  reconcileFreePool(store, { now, trainOnDataAllowed: input.trainOnDataAllowed });
  // If the outcome is outside the short blocked cooldown (e.g., ok), reflect it directly.
  const state = loadFreePoolState(store);
  const cur = state.entries[entry.key];
  if (!cur) return;
  const outcome = input.outcome;
  if (outcome === "ok") {
    cur.status = "accessible";
    cur.reason = "live probe ok";
    cur.lastProbeAt = now;
    cur.lastCheckedAt = now;
    state.discoveryQueue = state.discoveryQueue.filter((k) => k !== entry.key);
  } else if (outcome === "train_on_data_blocked") {
    cur.status = "train_blocked";
    cur.reason = "live probe: train-on-data model blocked";
    cur.lastProbeAt = now;
    cur.lastCheckedAt = now;
    state.discoveryQueue = state.discoveryQueue.filter((k) => k !== entry.key);
  } else if (isBlockedOutcome(outcome)) {
    cur.status = "blocked";
    cur.reason = `live probe: ${outcome}`;
    cur.lastProbeAt = now;
    cur.lastCheckedAt = now;
  } else if (outcome === "timeout") {
    cur.reason = "last probe timed out (accessibility unverified)";
    cur.lastProbeAt = now;
  }
  state.updatedAt = now;
  saveFreePoolState(store, state);
}

export function freePoolKnownVerification(store: RouterStore): Array<{ hint: string; expected: string; liveKey: string | null; status: string }> {
  const models = store.listModels();
  return KNOWN_FREE_MODEL_HINTS.map((h) => {
    const hit = models.find((m) => m.free && (!h.providerID || m.providerID === h.providerID) && m.modelID === h.modelID) ?? (h.providerID ? undefined : models.find((m) => m.free && m.modelID === h.modelID));
    return {
      hint: h.label,
      expected: `${h.providerID ? h.providerID + "/" : ""}${h.modelID}`,
      liveKey: hit ? `${hit.providerID}/${hit.modelID}` : null,
      status: hit ? (hit.policyClass === "retained_train" ? "present_train_blocked" : "present") : "not_in_live_catalog",
    };
  });
}
