/**
 * Versioned NEX status contract adapter (read-only consumer).
 *
 * NEX remains the authoritative owner of its shared quotas. The router only consumes the versioned
 * contract (`schema: "nex.status.v1"`) and never derives NEX quota from legacy `/v1/usage` counters.
 * A missing endpoint, legacy payload, unsupported major version, stale generatedAt or future-skewed
 * generatedAt fails closed (the router does not invent or re-enable NEX availability from it).
 *
 * Minimum contract shape (v1.x):
 * {
 *   "schema": "nex.status.v1",
 *   "contractVersion": "1.0",
 *   "generatedAt": "2026-12-25T12:00:00.000Z",
 *   "source": "nex-autopilot",
 *   "authoritative": true,
 *   "quotaScopes": [{
 *     "scopeId": "group:google-ai-studio", "sharedGroup": "google-ai-studio",
 *     "providerId": "nex-multichat-live", "state": "limited",
 *     "windows": [{ "kind": "requests_per_day", "mode": "fixed", "limit": 100, "used": 100,
 *                   "remaining": 0, "unit": "requests", "windowMs": 86400000,
 *                   "resetAt": "2026-12-26T08:00:00.000Z", "timezone": "America/Los_Angeles" }],
 *     "retryAfterMs": null, "nextEligibleAt": "2026-12-26T08:00:00.000Z", "resetAt": "2026-12-26T08:00:00.000Z",
 *     "remaining": 0, "reason": "AI Studio web UI rate limit",
 *     "evidence": { "source": "ui_signal", "observedAt": "2026-12-25T11:59:00.000Z", "confidence": "medium" }
 *   }],
 *   "models": [{
 *     "providerId": "nex-multichat-live", "modelId": "nex-web/aistudio-gemini-helium",
 *     "scopeId": "group:google-ai-studio",
 *     "evidence": { "source": "ui_signal", "observedAt": "2026-12-25T11:59:00.000Z", "confidence": "medium" }
 *   }]
 * }
 */
import type {
  NexQuotaModelUpdate,
  NexQuotaScopeUpdate,
  NexQuotaUpdate,
  QuotaConfidence,
  QuotaEvidence,
  QuotaEvidenceSource,
  QuotaState,
  QuotaUnit,
  QuotaWindow,
  QuotaWindowMode,
} from "./quotaRouting.ts";
import { summarizeNexFallbackContract, type NexFallbackContractSummary } from "./fallbackReadiness.ts";

export const NEX_STATUS_CONTRACT_SCHEMA = "nex.status.v1" as const;
export const NEX_MULTICHAT_QUOTA_SCHEMA = "nex.multichat.quota.v1" as const;
export const NEX_MULTICHAT_QUOTA_VERSION = 1;
export const NEX_STATUS_CONTRACT_SUPPORTED_MAJOR = 1;
export const NEX_STATUS_MAX_STALE_MS = 10 * 60_000;
export const NEX_STATUS_CLOCK_SKEW_TOLERANCE_MS = 5_000;
/** Canonical live NEX contract endpoint: GET /v1/quota (schema nex.multichat.quota.v1). */
export const NEX_STATUS_DEFAULT_PATH = "/v1/quota";
export const NEX_MULTICHAT_QUOTA_DEFAULT_PATH = "/v1/quota";
export const NEX_MULTICHAT_DEFAULT_PROVIDER_ID = "nex-multichat-live";

const VALID_STATES: readonly QuotaState[] = ["available", "limited", "cooldown", "degraded", "unavailable", "unknown"];
const VALID_MODES: readonly QuotaWindowMode[] = ["fixed", "rolling", "concurrency"];
const VALID_UNITS: readonly QuotaUnit[] = ["requests", "tokens", "usd", "count"];
const VALID_EVIDENCE_SOURCES: readonly QuotaEvidenceSource[] = [
  "direct_api_headers", "direct_api_429", "direct_api_success", "nex_status_contract", "ui_signal", "local_reservation", "config", "unknown",
];
const VALID_CONFIDENCE: readonly QuotaConfidence[] = ["high", "medium", "low", "unknown"];

export interface NexStatusParseOptions {
  now?: number;
  maxStaleMs?: number;
  clockSkewToleranceMs?: number;
  /** Router provider id that owns NEX models (default nex-multichat-live). */
  providerId?: string;
  /** Optional allowed Router model ids (e.g. the 11 active NEX models) so inactive catalog entries are ignored. */
  knownModelIds?: string[];
}

export interface NexStatusParseResult {
  ok: boolean;
  schema: string | null;
  contractVersion: string | null;
  generatedAt: number | null;
  stale: boolean;
  clockSkewDetected: boolean;
  errors: string[];
  warnings: string[];
  rejectedEntries: number;
  normalized: NexQuotaUpdate | null;
  /** Peer-declared fallback contract summary from /v1/quota contract.fallback_contract (read-only, optional). */
  fallbackContract?: NexFallbackContractSummary | null;
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value >= 1e12 ? value : value >= 1e9 ? value * 1000 : null;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && /^\d+(\.\d+)?$/.test(value.trim())) return n >= 1e12 ? n : n >= 1e9 ? n * 1000 : null;
    const d = Date.parse(value);
    if (Number.isFinite(d)) return d;
  }
  return null;
}

function parseNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseEvidence(raw: unknown, fallback: { observedAt: number; source: QuotaEvidenceSource; confidence: QuotaConfidence; detail?: string | null }): QuotaEvidence {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const r = raw as Record<string, unknown>;
  const source = typeof r.source === "string" && (VALID_EVIDENCE_SOURCES as readonly string[]).includes(r.source) ? (r.source as QuotaEvidenceSource) : fallback.source;
  const confidence = typeof r.confidence === "string" && (VALID_CONFIDENCE as readonly string[]).includes(r.confidence) ? (r.confidence as QuotaConfidence) : fallback.confidence;
  const observedAt = parseTimeMs(r.observedAt) ?? fallback.observedAt;
  return { source, observedAt, confidence, detail: typeof r.detail === "string" ? r.detail.slice(0, 300) : fallback.detail ?? null };
}

function parseWindows(raw: unknown, evidenceFallback: QuotaEvidence, entryErrors: string[], label: string): QuotaWindow[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    entryErrors.push(`${label}: windows_not_array`);
    return [];
  }
  const out: QuotaWindow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (!w || typeof w !== "object") {
      entryErrors.push(`${label}: window[${i}]_not_object`);
      continue;
    }
    const x = w as Record<string, unknown>;
    if (typeof x.kind !== "string" || !x.kind.trim()) {
      entryErrors.push(`${label}: window[${i}]_missing_kind`);
      continue;
    }
    const mode = typeof x.mode === "string" && (VALID_MODES as readonly string[]).includes(x.mode) ? (x.mode as QuotaWindowMode) : null;
    if (!mode) {
      entryErrors.push(`${label}: window[${i}]_invalid_mode`);
      continue;
    }
    const unit = typeof x.unit === "string" && (VALID_UNITS as readonly string[]).includes(x.unit) ? (x.unit as QuotaUnit) : "requests";
    const limit = parseNumberOrNull(x.limit);
    const used = parseNumberOrNull(x.used);
    let remaining = parseNumberOrNull(x.remaining);
    if (remaining === null && limit !== null && used !== null) remaining = Math.max(0, limit - used);
    const resetAt = parseTimeMs(x.resetAt);
    const retryAfterMs = parseNumberOrNull(x.retryAfterMs);
    const windowMs = parseNumberOrNull(x.windowMs);
    const evidence = parseEvidence(x.evidence, evidenceFallback);
    out.push({
      kind: x.kind.trim(),
      mode,
      limit,
      used,
      remaining,
      unit,
      windowMs,
      resetAt,
      retryAfterMs,
      timezone: typeof x.timezone === "string" ? x.timezone : null,
      evidence,
    });
  }
  return out;
}

function mapNexConfidence(v: unknown): QuotaConfidence {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  return s === "high" || s === "medium" || s === "low" ? (s as QuotaConfidence) : "unknown";
}

function parseMultichatWindows(raw: unknown, prefix: string, generatedAt: number, now: number): QuotaWindow[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: QuotaWindow[] = [];
  for (const [wid, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const w = val as Record<string, unknown>;
    const kindRaw = typeof w.kind === "string" ? w.kind : wid;
    const mode: QuotaWindowMode = /rolling|rpm|minute/i.test(`${kindRaw} ${wid}`) ? "rolling" : /concurrency/i.test(`${kindRaw} ${wid}`) ? "concurrency" : "fixed";
    const unit: QuotaUnit = /token/i.test(`${kindRaw} ${wid}`) ? "tokens" : "requests";
    const limit = parseNumberOrNull(w.limit);
    const used = parseNumberOrNull(w.used);
    let remaining = parseNumberOrNull(w.remaining);
    if (remaining === null && limit !== null && used !== null) remaining = Math.max(0, limit - used);
    const windowSeconds = parseNumberOrNull(w.window_seconds);
    const nextEligible = parseTimeMs(w.next_eligible_at);
    const resetAt = parseTimeMs(w.reset_at) ?? nextEligible;
    const retryAfterMs = nextEligible !== null && nextEligible > now ? nextEligible - now : null;
    const observedAt = parseTimeMs(w.observed_at) ?? generatedAt;
    const confidence = mapNexConfidence(w.confidence);
    const detail = typeof w.evidence === "string" ? w.evidence.slice(0, 220) : (typeof w.source === "string" ? `source=${w.source}` : "NEX quota window");
    out.push({
      kind: `${prefix}${wid}`.slice(0, 90),
      mode,
      limit,
      used,
      remaining,
      unit,
      windowMs: windowSeconds !== null ? Math.round(windowSeconds * 1000) : null,
      resetAt,
      retryAfterMs,
      timezone: /utc/i.test(`${kindRaw} ${wid}`) ? "UTC" : null,
      evidence: { source: "nex_status_contract", observedAt, confidence, detail },
    });
  }
  return out;
}

/**
 * Parse the real NEX MultiChat versioned quota contract (`nex.multichat.quota.v1`, GET /v1/quota).
 * NEX remains authoritative: each active model is mapped to its own `nex-model:<provider>` scope
 * with NEX's effective state/windows (including NEX shared-window effects), never re-derived locally.
 */
function parseMultichatQuotaContract(r: Record<string, unknown>, opts: NexStatusParseOptions, now: number, maxStaleMs: number, clockSkewToleranceMs: number): NexStatusParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let rejectedEntries = 0;
  const base: NexStatusParseResult = {
    ok: false, schema: NEX_MULTICHAT_QUOTA_SCHEMA, contractVersion: null, generatedAt: null,
    stale: false, clockSkewDetected: false, errors, warnings, rejectedEntries: 0, normalized: null,
    fallbackContract: summarizeNexFallbackContract(r.contract && typeof r.contract === "object" ? (r.contract as any).fallback_contract : null),
  };
  const versionRaw = r.schema_version ?? r.contractVersion;
  const versionNum = typeof versionRaw === "number" ? versionRaw : typeof versionRaw === "string" && /^\d+$/.test(versionRaw.trim()) ? Number(versionRaw.trim()) : NaN;
  base.contractVersion = Number.isFinite(versionNum) ? String(versionNum) : null;
  if (!Number.isFinite(versionNum)) { errors.push("missing_schema_version"); return base; }
  if (versionNum !== NEX_MULTICHAT_QUOTA_VERSION) { errors.push(`unsupported_schema_version:${versionNum}`); return base; }
  const generatedAt = parseTimeMs(r.generated_at ?? r.generatedAt);
  if (generatedAt === null) { errors.push("missing_or_invalid_generated_at"); return base; }
  base.generatedAt = generatedAt;
  const modelsRaw = r.models;
  if (!Array.isArray(modelsRaw)) { errors.push("models_not_array"); return base; }
  const clockSkewDetected = generatedAt - now > clockSkewToleranceMs;
  const stale = now - generatedAt > maxStaleMs;
  base.clockSkewDetected = clockSkewDetected;
  base.stale = stale;
  if (clockSkewDetected) warnings.push(`clock_skew_detected:generated_at=${new Date(generatedAt).toISOString()},now=${new Date(now).toISOString()}`);
  if (stale) warnings.push(`stale_contract:ageMs=${now - generatedAt},maxStaleMs=${maxStaleMs}`);
  const connected = r.connected !== false;
  if (!connected) warnings.push("nex_controller_not_connected_fail_closed");
  const providerId = opts.providerId ?? NEX_MULTICHAT_DEFAULT_PROVIDER_ID;
  const known = opts.knownModelIds && opts.knownModelIds.length ? new Set(opts.knownModelIds) : null;
  const models: NexQuotaModelUpdate[] = [];
  for (let i = 0; i < modelsRaw.length; i++) {
    const entry = modelsRaw[i];
    const label = `models[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { errors.push(`${label}:not_object`); rejectedEntries++; continue; }
    const m = entry as Record<string, unknown>;
    if (m.registered_only === true) continue; // NEX registered-only entries are not active Router models
    const provider = typeof m.provider === "string" ? m.provider.trim() : "";
    const modelId = typeof m.model === "string" ? m.model.trim() : "";
    if (!provider || !modelId) { errors.push(`${label}:missing_provider_or_model`); rejectedEntries++; continue; }
    if (known && !known.has(modelId)) continue;
    const advertised = m.advertised !== false && m.in_catalog !== false;
    if (!known && !advertised) continue; // default: only advertised active models
    const neStateRaw = typeof m.state === "string" ? m.state.toUpperCase() : "UNKNOWN";
    if (!["AVAILABLE", "LIMITED", "COOLDOWN", "DEGRADED", "UNAVAILABLE", "UNKNOWN"].includes(neStateRaw)) {
      errors.push(`${label}:invalid_state:${neStateRaw}`); rejectedEntries++; continue;
    }
    const nexEligible = connected && advertised && m.eligible === true;
    const probeReady = connected && advertised && m.probe_ready === true;
    let nextEligibleAt = parseTimeMs(m.next_eligible_at);
    let retryAfterMs: number | null = typeof m.retry_after_seconds === "number" && Number.isFinite(m.retry_after_seconds) && m.retry_after_seconds >= 0 ? Math.round(m.retry_after_seconds * 1000) : null;
    if (nextEligibleAt === null && retryAfterMs !== null) nextEligibleAt = now + retryAfterMs;
    if (retryAfterMs === null && nextEligibleAt !== null && nextEligibleAt > now) retryAfterMs = nextEligibleAt - now;
    let state: QuotaState;
    let reason = typeof m.reason === "string" && m.reason.trim() ? m.reason.trim() : (typeof m.route_reason === "string" && m.route_reason.trim() ? m.route_reason.trim() : `NEX state ${neStateRaw}`);
    if (!connected) { state = "unavailable"; reason = "nex_controller_not_connected"; }
    else if (!advertised) { state = "unavailable"; reason = `provider_not_advertised: ${reason}`; }
    else if (!nexEligible) {
      if (neStateRaw === "LIMITED") state = "limited";
      else if (neStateRaw === "COOLDOWN") state = "cooldown";
      else if (neStateRaw === "DEGRADED") state = "degraded";
      else if (neStateRaw === "UNKNOWN") state = "unavailable";
      else state = "unavailable";
    } else if (neStateRaw === "AVAILABLE") {
      state = "available";
    } else if (neStateRaw === "DEGRADED" || probeReady) {
      // NEX allows a controlled single probe; Router models it as a probe-eligible cooldown.
      state = "cooldown";
      nextEligibleAt = now;
      retryAfterMs = 0;
      reason = `NEX probe_ready: ${reason}`;
    } else if (neStateRaw === "UNKNOWN") {
      state = "unknown";
    } else if (neStateRaw === "COOLDOWN") {
      state = "cooldown";
      if (nextEligibleAt === null) nextEligibleAt = now;
    } else {
      state = "available";
    }
    const checkedAt = parseTimeMs(m.checked_at) ?? parseTimeMs(m.updated_at) ?? generatedAt;
    const confidence = mapNexConfidence(m.confidence);
    const evidenceSummary = Array.isArray(m.evidence) && m.evidence.length
      ? m.evidence.slice(-2).map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join(" | ").slice(0, 180)
      : null;
    const evidence: QuotaEvidence = { source: "nex_status_contract", observedAt: checkedAt, confidence, detail: `${reason}${evidenceSummary ? ` | ${evidenceSummary}` : ""}`.slice(0, 300) };
    const windows = [...parseMultichatWindows(m.windows, "", generatedAt, now), ...parseMultichatWindows(m.shared_windows, "shared:", generatedAt, now)];
    const remaining = parseNumberOrNull(m.remaining);
    const resetAt = parseTimeMs(m.reset_at) ?? nextEligibleAt;
    const quotaGroup = typeof m.quota_group === "string" ? m.quota_group : null;
    models.push({
      providerId, modelId, scopeId: `nex-model:${provider}`.slice(0, 120),
      state, windows,
      remaining, resetAt, retryAfterMs, nextEligibleAt,
      reason: `${reason}${quotaGroup ? ` (quota_group=${quotaGroup})` : ""}`.slice(0, 260),
      evidence, stale, clockSkewDetected,
    });
  }
  if (!models.length) warnings.push("contract_contains_no_active_models");
  base.rejectedEntries = rejectedEntries;
  base.ok = errors.length === 0 || models.length > 0;
  if (!base.ok) return base;
  base.normalized = {
    contractVersion: `multichat.quota.v${versionNum}`,
    generatedAt, stale, clockSkewDetected, warnings,
    scopes: [], models,
  };
  return base;
}

/**
 * Parse and validate a versioned NEX status/quota contract. Supports:
 *  - `nex.multichat.quota.v1` (GET /v1/quota; live NEX MultiChat versioned quota contract)
 *  - `nex.status.v1` (additive fixture status contract)
 * Unknown/future versions, missing schema/version/generatedAt and legacy payloads are rejected.
 */
export function parseNexStatusContract(raw: unknown, opts: NexStatusParseOptions = {}): NexStatusParseResult {
  const now = opts.now ?? Date.now();
  const maxStaleMs = opts.maxStaleMs ?? NEX_STATUS_MAX_STALE_MS;
  const clockSkewToleranceMs = opts.clockSkewToleranceMs ?? NEX_STATUS_CLOCK_SKEW_TOLERANCE_MS;
  const errors: string[] = [];
  const warnings: string[] = [];
  let rejectedEntries = 0;
  const fail = (extra: string[] = []): NexStatusParseResult => ({
    ok: false,
    schema: null,
    contractVersion: null,
    generatedAt: null,
    stale: false,
    clockSkewDetected: false,
    errors: [...errors, ...extra],
    warnings,
    rejectedEntries,
    normalized: null,
    fallbackContract: null,
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail(["payload_not_object"]);
  const r = raw as Record<string, unknown>;
  if (r.object === "usage" && !("schema" in r)) return fail(["legacy_usage_payload_not_versioned_contract"]);
  const schema = typeof r.schema === "string" ? r.schema : null;
  if (schema === NEX_MULTICHAT_QUOTA_SCHEMA) return parseMultichatQuotaContract(r, opts, now, maxStaleMs, clockSkewToleranceMs);
  if (schema !== NEX_STATUS_CONTRACT_SCHEMA) return fail([`unsupported_schema:${String(schema)}`]);
  const versionRaw = r.contractVersion;
  if (typeof versionRaw !== "string" && typeof versionRaw !== "number") return fail(["missing_contractVersion"]);
  const contractVersion = String(versionRaw).trim();
  const majorMatch = /^(\d+)(\.\d+)*$/.exec(contractVersion);
  if (!majorMatch) return fail([`invalid_contractVersion:${contractVersion}`]);
  const major = Number(majorMatch[1]);
  if (major !== NEX_STATUS_CONTRACT_SUPPORTED_MAJOR) {
    const out = fail([`unsupported_contract_major_version:${major}`]);
    out.contractVersion = contractVersion;
    out.schema = schema;
    return out;
  }
  const generatedAt = parseTimeMs(r.generatedAt);
  if (generatedAt === null) return fail(["missing_or_invalid_generatedAt"]);
  const quotaScopesRaw = r.quotaScopes ?? r.scopes ?? [];
  const modelsRaw = r.models ?? [];
  if (!Array.isArray(quotaScopesRaw)) return fail(["quotaScopes_not_array"]);
  if (!Array.isArray(modelsRaw)) return fail(["models_not_array"]);
  const clockSkewDetected = generatedAt - now > clockSkewToleranceMs;
  const stale = now - generatedAt > maxStaleMs;
  if (clockSkewDetected) warnings.push(`clock_skew_detected:generatedAt=${new Date(generatedAt).toISOString()},now=${new Date(now).toISOString()}`);
  if (stale) warnings.push(`stale_contract:ageMs=${now - generatedAt},maxStaleMs=${maxStaleMs}`);
  if (r.authoritative === false) warnings.push("contract_declares_authoritative_false_treated_as_advisory_fail_closed");
  const baseEvidence: QuotaEvidence = { source: "nex_status_contract", observedAt: generatedAt, confidence: "medium", detail: "NEX versioned status contract" };
  const scopes: NexQuotaScopeUpdate[] = [];
  for (let i = 0; i < quotaScopesRaw.length; i++) {
    const s = quotaScopesRaw[i];
    const label = `quotaScopes[${i}]`;
    if (!s || typeof s !== "object") { errors.push(`${label}:not_object`); rejectedEntries++; continue; }
    const x = s as Record<string, unknown>;
    if (typeof x.scopeId !== "string" || !x.scopeId.trim()) { errors.push(`${label}:missing_scopeId`); rejectedEntries++; continue; }
    const entryErrors: string[] = [];
    let state: QuotaState | null = null;
    if (x.state !== undefined && x.state !== null) {
      if (typeof x.state === "string" && (VALID_STATES as readonly string[]).includes(x.state)) state = x.state as QuotaState;
      else { entryErrors.push(`${label}:invalid_state`); }
    }
    const evidence = parseEvidence(x.evidence, baseEvidence);
    const windows = parseWindows(x.windows, evidence, entryErrors, label);
    if (entryErrors.length) { errors.push(...entryErrors); rejectedEntries++; continue; }
    const evidenceObservedFuture = evidence.observedAt - now > clockSkewToleranceMs;
    const entryClockSkew = evidenceObservedFuture;
    if (entryClockSkew) warnings.push(`${label}:evidence_observedAt_future_clock_skew`);
    scopes.push({
      scopeId: x.scopeId.trim(),
      providerId: typeof x.providerId === "string" ? x.providerId : null,
      sharedGroup: typeof x.sharedGroup === "string" ? x.sharedGroup : null,
      shared: x.shared === true || typeof x.sharedGroup === "string",
      state,
      windows,
      remaining: parseNumberOrNull(x.remaining),
      resetAt: parseTimeMs(x.resetAt),
      retryAfterMs: parseNumberOrNull(x.retryAfterMs),
      nextEligibleAt: parseTimeMs(x.nextEligibleAt),
      reason: typeof x.reason === "string" ? x.reason.slice(0, 240) : null,
      evidence,
      stale: stale || x.stale === true || entryClockSkew,
      clockSkewDetected: clockSkewDetected || entryClockSkew,
    });
  }
  const models: NexQuotaModelUpdate[] = [];
  for (let i = 0; i < modelsRaw.length; i++) {
    const m = modelsRaw[i];
    const label = `models[${i}]`;
    if (!m || typeof m !== "object") { errors.push(`${label}:not_object`); rejectedEntries++; continue; }
    const x = m as Record<string, unknown>;
    if (typeof x.providerId !== "string" || !x.providerId.trim() || typeof x.modelId !== "string" || !x.modelId.trim() || typeof x.scopeId !== "string" || !x.scopeId.trim()) {
      errors.push(`${label}:missing_provider_model_or_scopeId`);
      rejectedEntries++;
      continue;
    }
    const entryErrors: string[] = [];
    let state: QuotaState | null = null;
    if (x.state !== undefined && x.state !== null) {
      if (typeof x.state === "string" && (VALID_STATES as readonly string[]).includes(x.state)) state = x.state as QuotaState;
      else entryErrors.push(`${label}:invalid_state`);
    }
    const evidence = parseEvidence(x.evidence, { ...baseEvidence, detail: "NEX versioned model status" });
    const windows = parseWindows(x.windows, evidence, entryErrors, label);
    if (entryErrors.length) { errors.push(...entryErrors); rejectedEntries++; continue; }
    const entryClockSkew = evidence.observedAt - now > clockSkewToleranceMs;
    models.push({
      providerId: x.providerId.trim(),
      modelId: x.modelId.trim(),
      scopeId: x.scopeId.trim(),
      state,
      windows,
      retryAfterMs: parseNumberOrNull(x.retryAfterMs),
      nextEligibleAt: parseTimeMs(x.nextEligibleAt),
      reason: typeof x.reason === "string" ? x.reason.slice(0, 240) : null,
      evidence,
      stale: stale || x.stale === true || entryClockSkew,
      clockSkewDetected: clockSkewDetected || entryClockSkew,
    });
  }
  if (!quotaScopesRaw.length && !modelsRaw.length) warnings.push("contract_contains_no_scope_or_model_entries");
  if (errors.length && scopes.length === 0 && models.length === 0) {
    return { ok: false, schema, contractVersion, generatedAt, stale, clockSkewDetected, errors, warnings, rejectedEntries, normalized: null };
  }
  return {
    ok: true,
    schema,
    contractVersion,
    generatedAt,
    stale,
    clockSkewDetected,
    errors,
    warnings,
    rejectedEntries,
    normalized: { contractVersion, generatedAt, stale, clockSkewDetected, warnings, scopes, models },
  };
}

export interface NexStatusFetchOptions {
  baseUrl: string;
  token?: string | null;
  path?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: number;
  maxStaleMs?: number;
  clockSkewToleranceMs?: number;
  providerId?: string;
  knownModelIds?: string[];
}

export interface NexStatusFetchResult {
  available: boolean;
  endpoint: string;
  httpStatus: number | null;
  contractVersion: string | null;
  stale: boolean;
  clockSkewDetected: boolean;
  reason: string;
  legacyUsageOnly?: boolean;
  parse: NexStatusParseResult | null;
  fallbackContract?: NexFallbackContractSummary | null;
}

/**
 * Read-only GET of the versioned NEX status contract. Never logs or returns the bearer token.
 * Missing/non-2xx endpoint, unparseable JSON or unsupported contract -> available=false (BLOCKED).
 */
export async function fetchNexStatusContract(opts: NexStatusFetchOptions): Promise<NexStatusFetchResult> {
  const base = String(opts.baseUrl ?? "").replace(/\/+$/, "");
  const path = opts.path ?? process.env.NEX_STATUS_CONTRACT_PATH ?? NEX_STATUS_DEFAULT_PATH;
  const endpoint = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const empty = (reason: string, httpStatus: number | null): NexStatusFetchResult => ({ available: false, endpoint, httpStatus, contractVersion: null, stale: false, clockSkewDetected: false, reason, parse: null, fallbackContract: summarizeNexFallbackContract(null) });
  if (!base) return empty("missing_nex_base_url", null);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), opts.timeoutMs ?? 5000);
  let res: Response;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    res = await (opts.fetchImpl ?? fetch)(endpoint, { method: "GET", headers, signal: ac.signal, redirect: "error" });
  } catch (e: any) {
    clearTimeout(timer);
    return empty(`contract_fetch_failed:${String(e?.message ?? e).slice(0, 140)}`, null);
  }
  clearTimeout(timer);
  if (!res.ok) return empty(res.status === 404 || res.status === 405 ? "contract_endpoint_unavailable" : res.status === 401 || res.status === 403 ? "contract_endpoint_unauthorized" : `contract_http_${res.status}`, res.status);
  let text = "";
  try { text = await res.text(); } catch { return empty("contract_body_unreadable", res.status); }
  let raw: unknown = null;
  try { raw = text ? JSON.parse(text) : null; } catch { return empty("contract_invalid_json", res.status); }
  const parse = parseNexStatusContract(raw, { now: opts.now, maxStaleMs: opts.maxStaleMs, clockSkewToleranceMs: opts.clockSkewToleranceMs, providerId: opts.providerId, knownModelIds: opts.knownModelIds });
  if (!parse.ok || !parse.normalized) {
    return { available: false, endpoint, httpStatus: res.status, contractVersion: parse.contractVersion, stale: parse.stale, clockSkewDetected: parse.clockSkewDetected, reason: parse.errors[0] ?? "contract_rejected", parse, fallbackContract: parse.fallbackContract ?? summarizeNexFallbackContract(null) };
  }
  return {
    available: true,
    endpoint,
    httpStatus: res.status,
    contractVersion: parse.contractVersion,
    stale: parse.stale,
    clockSkewDetected: parse.clockSkewDetected,
    reason: parse.stale ? "contract_stale_fail_closed" : parse.clockSkewDetected ? "contract_clock_skew_fail_closed" : "contract_ok",
    parse,
    fallbackContract: parse.fallbackContract ?? null,
  };
}
