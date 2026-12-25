/**
 * V9 WP04: provider/model-aware circuit breaker for free-model access (go_active / rate-limit / outage).
 * Persisted in store settings; half-open probe after cooldown with exponential backoff; never retries a
 * provider-blocked free model in place. Quality failures are NOT provider failures and must not be
 * recorded here.
 */
import type { RouterStore } from "./store.ts";

export type CircuitErrorClass = "free_limit_go_active" | "rate_limit" | "overload" | "auth" | "unavailable" | "timeout" | "other";
export type CircuitStateName = "closed" | "open" | "half_open";

export interface CircuitEntry {
  key: string;
  providerID: string;
  modelID: string;
  state: CircuitStateName;
  consecutiveFailures: number;
  failures: number;
  successes: number;
  openedAt: number | null;
  openUntil: number | null;
  cooldownMs: number;
  trips: number;
  lastErrorClass: CircuitErrorClass | null;
  lastOutcomeAt: number | null;
  lastProbeAt: number | null;
  lastSuccessAt: number | null;
  history: Array<{ at: number; outcome: "success" | "failure" | "probe_denied" | "half_open"; errorClass?: CircuitErrorClass | null; cooldownMs?: number }>;
}

export interface CircuitConfig {
  baseCooldownMs: number;
  maxCooldownMs: number;
  halfOpenProbeTimeoutMs: number;
  thresholds: Record<CircuitErrorClass, number>;
}

export const DEFAULT_CIRCUIT_CONFIG: CircuitConfig = {
  baseCooldownMs: 5 * 60_000,
  maxCooldownMs: 4 * 3600_000,
  halfOpenProbeTimeoutMs: 60_000,
  thresholds: { free_limit_go_active: 1, auth: 1, rate_limit: 2, overload: 2, unavailable: 2, timeout: 2, other: 3 },
};

const SETTING_KEY = "v9_circuit_breaker_v1";
const HISTORY_MAX = 30;

export function circuitKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`;
}

export function classifyCircuitError(message: string | null | undefined): CircuitErrorClass {
  const s = String(message ?? "");
  if (/OpenCode Go is active|go_active|go-active/i.test(s)) return "free_limit_go_active";
  if (/rate limit|too many requests|\b429\b/i.test(s)) return "rate_limit";
  if (/overloaded|service unavailable|\b503\b/i.test(s)) return "overload";
  if (/trains on request data|train on request data/i.test(s)) return "auth";
  if (/unauthorized|forbidden|invalid api key|\b401\b|\b403\b/i.test(s)) return "auth";
  if (/timed? ?out|timeout/i.test(s)) return "timeout";
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|network error|connection refused/i.test(s)) return "unavailable";
  return "other";
}

export function loadCircuitState(store: RouterStore): Record<string, CircuitEntry> {
  const saved = store.getSetting<Record<string, CircuitEntry>>(SETTING_KEY, {});
  return saved && typeof saved === "object" ? saved : {};
}

function saveCircuitState(store: RouterStore, state: Record<string, CircuitEntry>): void {
  // Keep only the most recent 200 entries to bound persisted size.
  const keys = Object.keys(state);
  if (keys.length > 200) {
    keys.sort((a, b) => (state[b].lastOutcomeAt ?? 0) - (state[a].lastOutcomeAt ?? 0));
    for (const k of keys.slice(200)) delete state[k];
  }
  store.setSetting(SETTING_KEY, state);
}

function ensureEntry(state: Record<string, CircuitEntry>, providerID: string, modelID: string): CircuitEntry {
  const key = circuitKey(providerID, modelID);
  let e = state[key];
  if (!e) {
    e = { key, providerID, modelID, state: "closed", consecutiveFailures: 0, failures: 0, successes: 0, openedAt: null, openUntil: null, cooldownMs: 0, trips: 0, lastErrorClass: null, lastOutcomeAt: null, lastProbeAt: null, lastSuccessAt: null, history: [] };
    state[key] = e;
  }
  return e;
}

function pushHistory(e: CircuitEntry, h: CircuitEntry["history"][number]): void {
  e.history.push(h);
  if (e.history.length > HISTORY_MAX) e.history.splice(0, e.history.length - HISTORY_MAX);
}

export interface CircuitOutcome {
  providerID: string;
  modelID: string;
  outcome: "success" | "failure";
  errorClass?: CircuitErrorClass | null;
  now?: number;
}

/** Record an operational outcome. Never pass quality failures here. */
export function recordCircuitOutcome(store: RouterStore, input: CircuitOutcome, config: Partial<CircuitConfig> = {}): CircuitEntry {
  const cfg: CircuitConfig = { ...DEFAULT_CIRCUIT_CONFIG, ...config, thresholds: { ...DEFAULT_CIRCUIT_CONFIG.thresholds, ...(config.thresholds ?? {}) } };
  const now = input.now ?? Date.now();
  const state = loadCircuitState(store);
  const e = ensureEntry(state, input.providerID, input.modelID);
  e.lastOutcomeAt = now;
  if (input.outcome === "success") {
    e.state = "closed";
    e.consecutiveFailures = 0;
    e.successes += 1;
    e.openedAt = null;
    e.openUntil = null;
    e.cooldownMs = 0;
    e.lastSuccessAt = now;
    e.lastErrorClass = null;
    pushHistory(e, { at: now, outcome: "success" });
  } else {
    const cls = input.errorClass ?? "other";
    e.consecutiveFailures += 1;
    e.failures += 1;
    e.lastErrorClass = cls;
    // Half-open probe failure always re-opens immediately; closed circuit opens at the class threshold.
    const threshold = e.state === "half_open" ? 1 : (cfg.thresholds[cls] ?? 3);
    if (e.consecutiveFailures >= threshold) {
      e.trips += 1;
      e.state = "open";
      e.openedAt = now;
      e.cooldownMs = Math.min(cfg.maxCooldownMs, Math.round(cfg.baseCooldownMs * 2 ** Math.min(10, e.trips - 1)));
      e.openUntil = now + e.cooldownMs;
    }
    pushHistory(e, { at: now, outcome: "failure", errorClass: cls, cooldownMs: e.cooldownMs });
  }
  saveCircuitState(store, state);
  return e;
}

/**
 * Check availability at `now`. Transitions an expired open circuit to half_open and grants at most
 * one probe per half-open window. With `consumeProbe: false` this is a pure status check.
 */
export function checkCircuit(store: RouterStore, providerID: string, modelID: string, opts: { now?: number; consumeProbe?: boolean; probeTimeoutMs?: number } = {}): { available: boolean; state: CircuitStateName; probe: boolean; retryAfterMs: number; entry: CircuitEntry | null } {
  const now = opts.now ?? Date.now();
  const state = loadCircuitState(store);
  const e = state[circuitKey(providerID, modelID)];
  if (!e || e.state === "closed") return { available: true, state: "closed", probe: false, retryAfterMs: 0, entry: e ?? null };
  if (e.state === "open") {
    if (e.openUntil && now < e.openUntil) return { available: false, state: "open", probe: false, retryAfterMs: e.openUntil - now, entry: e };
    // Cooldown elapsed -> half-open; allow a probe if none is currently in flight.
    const probeTimeout = opts.probeTimeoutMs ?? DEFAULT_CIRCUIT_CONFIG.halfOpenProbeTimeoutMs;
    const probeInFlight = e.lastProbeAt !== null && now - e.lastProbeAt < probeTimeout;
    if (probeInFlight) return { available: false, state: "half_open", probe: false, retryAfterMs: Math.max(0, probeTimeout - (now - e.lastProbeAt!)), entry: e };
    if (opts.consumeProbe) {
      e.state = "half_open";
      e.lastProbeAt = now;
      pushHistory(e, { at: now, outcome: "half_open" });
      saveCircuitState(store, state);
    }
    return { available: true, state: "half_open", probe: true, retryAfterMs: 0, entry: e };
  }
  // half_open persisted
  const probeTimeout = opts.probeTimeoutMs ?? DEFAULT_CIRCUIT_CONFIG.halfOpenProbeTimeoutMs;
  const probeInFlight = e.lastProbeAt !== null && now - e.lastProbeAt < probeTimeout;
  if (probeInFlight) return { available: false, state: "half_open", probe: false, retryAfterMs: Math.max(0, probeTimeout - (now - e.lastProbeAt!)), entry: e };
  if (opts.consumeProbe) {
    e.lastProbeAt = now;
    pushHistory(e, { at: now, outcome: "half_open" });
    saveCircuitState(store, state);
  }
  return { available: true, state: "half_open", probe: true, retryAfterMs: 0, entry: e };
}

/** 0..1 operational risk override for candidate prediction (open=0.98, half_open=0.5, closed=recent failure rate). */
export function circuitOperationalRisk(store: RouterStore, providerID: string, modelID: string, now = Date.now()): number {
  const c = checkCircuit(store, providerID, modelID, { now, consumeProbe: false });
  if (!c.entry) return 0;
  if (c.state === "open") return 0.98;
  if (c.state === "half_open") return 0.5;
  const e = c.entry;
  if (!e.lastOutcomeAt || now - e.lastOutcomeAt > 24 * 3600_000) return 0;
  return Math.min(0.6, e.consecutiveFailures * 0.25);
}

export interface ProbeLike { providerID: string; modelID: string; outcome: string; errorMessage?: string }

/** Map free-probe results into breaker outcomes (train_on_data_blocked is a policy block, not an outage). */
export function recordProbeCircuitOutcomes(store: RouterStore, results: ProbeLike[], now = Date.now(), config: Partial<CircuitConfig> = {}): number {
  let n = 0;
  for (const r of results) {
    if (r.outcome === "ok") { recordCircuitOutcome(store, { providerID: r.providerID, modelID: r.modelID, outcome: "success", now }, config); n++; }
    else if (r.outcome === "train_on_data_blocked") continue;
    else {
      const cls: CircuitErrorClass = r.outcome === "free_limit_go_active" ? "free_limit_go_active" : r.outcome === "rate_limit" ? "rate_limit" : r.outcome === "quota_exhausted" ? "auth" : r.outcome === "timeout" ? "timeout" : classifyCircuitError(r.errorMessage ?? "");
      recordCircuitOutcome(store, { providerID: r.providerID, modelID: r.modelID, outcome: "failure", errorClass: cls, now }, config);
      n++;
    }
  }
  return n;
}

export function listCircuits(store: RouterStore, now = Date.now()): Array<CircuitEntry & { available: boolean; effectiveState: CircuitStateName; retryAfterMs: number }> {
  const state = loadCircuitState(store);
  return Object.values(state).map((e) => {
    const c = checkCircuit(store, e.providerID, e.modelID, { now, consumeProbe: false });
    return { ...e, available: c.available, effectiveState: c.state, retryAfterMs: c.retryAfterMs };
  }).sort((a, b) => (b.lastOutcomeAt ?? 0) - (a.lastOutcomeAt ?? 0));
}

export function resetCircuit(store: RouterStore, key?: string): number {
  const state = loadCircuitState(store);
  if (!key) { const n = Object.keys(state).length; store.setSetting(SETTING_KEY, {}); return n; }
  if (state[key]) { delete state[key]; saveCircuitState(store, state); return 1; }
  return 0;
}

export function circuitSummaryText(entries: Array<CircuitEntry & { available?: boolean; effectiveState?: string; retryAfterMs?: number }>, now = Date.now()): string {
  if (!entries.length) return "no circuit breaker entries (all providers/models treated as closed)";
  const lines = ["key | state | fails | trips | last error | retry after"];
  for (const e of entries) {
    const ra = e.retryAfterMs ? `${Math.ceil(e.retryAfterMs / 1000)}s` : "-";
    lines.push(`${e.key} | ${e.effectiveState ?? e.state} | ${e.consecutiveFailures} | ${e.trips} | ${e.lastErrorClass ?? "-"} | ${ra}`);
  }
  return lines.join("\n");
}
