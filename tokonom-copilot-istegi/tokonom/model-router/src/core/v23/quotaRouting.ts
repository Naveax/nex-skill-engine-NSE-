/**
 * V23 quota-aware routing authority.
 *
 * Adds the quota model required for real multi-provider routing without replacing the existing V17/V19
 * engine: quota windows (fixed/rolling/multi-window), provider/group/model shared scopes, direct-API
 * header + 429 evidence, NEX authoritative status ingestion (no router double counting), atomic
 * reservations with idempotency, controlled single-probe re-enable after reset, staleness / clock-skew
 * fail-closed handling, and strict separation of quota / auth / network / policy / tool errors.
 *
 * Nothing here fabricates provider quota values: unknown limits stay `unknown`, unverified reopen
 * durations stay `null` (never a hardcoded provider reset), and external (NEX) status remains
 * authoritative for its scopes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type QuotaState = "available" | "limited" | "cooldown" | "degraded" | "unavailable" | "unknown";
export type QuotaEvidenceSource =
  | "direct_api_headers"
  | "direct_api_429"
  | "direct_api_success"
  | "nex_status_contract"
  | "ui_signal"
  | "local_reservation"
  | "config"
  | "unknown";
export type QuotaConfidence = "high" | "medium" | "low" | "unknown";
export type QuotaWindowMode = "fixed" | "rolling" | "concurrency";
export type QuotaUnit = "requests" | "tokens" | "usd" | "count";
export type QuotaAuthorityKind = "nex_authoritative" | "direct_api" | "router_local";
export type GatewayErrorClass = "quota" | "auth" | "network" | "policy" | "tool" | "unknown";

export interface QuotaEvidence {
  source: QuotaEvidenceSource;
  observedAt: number;
  confidence: QuotaConfidence;
  detail?: string | null;
}

export interface QuotaWindow {
  kind: string;
  mode: QuotaWindowMode;
  limit: number | null;
  used: number | null;
  remaining: number | null;
  unit: QuotaUnit;
  windowMs: number | null;
  resetAt: number | null;
  retryAfterMs: number | null;
  timezone?: string | null;
  evidence: QuotaEvidence;
}

export interface QuotaWindowSpec {
  kind: string;
  mode: QuotaWindowMode;
  limit: number;
  unit: QuotaUnit;
  windowMs?: number | null;
  timezone?: string | null;
}

export interface ParsedQuotaHeaderWindow {
  kind: string;
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
  unit: QuotaUnit;
}

export interface ParsedQuotaHeaders {
  any: boolean;
  retryAfterMs: number | null;
  windows: ParsedQuotaHeaderWindow[];
}

export interface RegisterProviderQuotaInput {
  providerId: string;
  sharedQuotaGroup?: string | null;
  authority?: QuotaAuthorityKind;
  windows?: QuotaWindowSpec[];
  maxConcurrency?: number | null;
  staleAfterMs?: number | null;
  modelIds?: string[];
  /** Map a specific model to a shared quota scope (e.g. all Google AI Studio models -> group:google-ai-studio). */
  modelScopes?: Record<string, string>;
  /** Optional per-model scope authority overrides. */
  modelAuthorities?: Record<string, QuotaAuthorityKind>;
}

export interface QuotaScopeResult {
  scopeId: string;
  authority: QuotaAuthorityKind;
  eligible: boolean;
  state: QuotaState;
  reason: string;
  controlledProbe: boolean;
  nextEligibleAt: number | null;
  retryAfterMs: number | null;
  resetAt: number | null;
  remaining: number | null;
  windows: QuotaWindow[];
  evidence: QuotaEvidence;
  stale: boolean;
}

export interface QuotaEligibility {
  providerId: string;
  modelId: string | null;
  eligible: boolean;
  state: QuotaState;
  reason: string;
  controlledProbe: boolean;
  sharedQuotaScope: {
    shared: boolean;
    scopeId: string | null;
    scopeIds: string[];
    providers: string[];
    models: string[];
  };
  scopes: Array<Pick<QuotaScopeResult, "scopeId" | "authority" | "eligible" | "state" | "reason" | "controlledProbe" | "nextEligibleAt" | "retryAfterMs" | "resetAt" | "remaining">>;
  windows: QuotaWindow[];
  remaining: number | null;
  resetAt: number | null;
  retryAfterMs: number | null;
  nextEligibleAt: number | null;
  evidence: QuotaEvidence;
  confidence: QuotaConfidence;
  stale: boolean;
  authority: QuotaAuthorityKind | "mixed" | null;
}

export interface QuotaReservation {
  id: string;
  requestId: string;
  idempotencyKey: string;
  fingerprint: string;
  providerId: string;
  modelId: string | null;
  scopeIds: string[];
  probeScopes: string[];
  probe: boolean;
  estimatedTokens: number;
  estimatedUsd: number;
  createdAt: number;
  state: "active" | "committed" | "released";
}

export interface QuotaReserveResult {
  ok: boolean;
  reservationId?: string;
  replayed?: boolean;
  alreadyCompleted?: boolean;
  conflict?: boolean;
  code?: string;
  state: QuotaState;
  reason: string;
  retryAfterMs: number | null;
  nextEligibleAt: number | null;
  probe?: boolean;
  scopeIds?: string[];
  eligibility?: QuotaEligibility;
}

export interface QuotaCommitInput {
  success: boolean;
  headers?: Record<string, string | string[] | undefined> | Headers | null;
  usage?: { requests?: number; tokens?: number; usd?: number } | null;
  errorClass?: GatewayErrorClass | null;
  errorMessage?: string | null;
}

export interface NexQuotaScopeUpdate {
  scopeId: string;
  providerId?: string | null;
  sharedGroup?: string | null;
  shared?: boolean;
  state?: QuotaState | null;
  windows?: QuotaWindow[];
  remaining?: number | null;
  resetAt?: number | null;
  retryAfterMs?: number | null;
  nextEligibleAt?: number | null;
  reason?: string | null;
  evidence: QuotaEvidence;
  stale?: boolean;
  clockSkewDetected?: boolean;
}

export interface NexQuotaModelUpdate {
  providerId: string;
  modelId: string;
  scopeId: string;
  state?: QuotaState | null;
  windows?: QuotaWindow[];
  remaining?: number | null;
  resetAt?: number | null;
  retryAfterMs?: number | null;
  nextEligibleAt?: number | null;
  reason?: string | null;
  evidence: QuotaEvidence;
  stale?: boolean;
  clockSkewDetected?: boolean;
}

export interface NexQuotaUpdate {
  contractVersion: string;
  generatedAt: number | null;
  stale: boolean;
  clockSkewDetected: boolean;
  warnings: string[];
  scopes: NexQuotaScopeUpdate[];
  models: NexQuotaModelUpdate[];
}

const CONFIDENCE_RANK: Record<QuotaConfidence, number> = { unknown: 0, low: 1, medium: 2, high: 3 };
const STATE_PRECEDENCE: Record<QuotaState, number> = { unavailable: 6, limited: 5, cooldown: 4, degraded: 3, unknown: 2, available: 1 };

function lowerConfidence(a: QuotaConfidence, b: QuotaConfidence): QuotaConfidence {
  return CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b;
}
function iso(ms: number | null): string | null {
  return ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString();
}
function positiveNumberOrNull(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Parse Retry-After (delta-seconds or HTTP-date) into milliseconds from `now`. Returns null when absent/invalid. */
export function parseRetryAfterMs(value: unknown, now: number): number | null {
  if (value === null || value === undefined) return null;
  const s = (Array.isArray(value) ? value[0] : String(value)).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.ceil(Number(s) * 1000));
  const date = Date.parse(s);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}

/** Parse rate-limit reset formats: duration ("1s", "6m0s", "1h2m3s", "500ms"), epoch seconds/ms, or relative seconds. */
export function parseResetValueToMs(value: unknown, now: number): number | null {
  if (value === null || value === undefined) return null;
  const s = (Array.isArray(value) ? value[0] : String(value)).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n >= 1e12) return n; // epoch ms
    if (n >= 1e9) return n * 1000; // epoch seconds
    return now + Math.ceil(n * 1000); // relative seconds
  }
  const durationRe = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = durationRe.exec(s))) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2];
    total += n * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
  }
  if (matched) return now + Math.ceil(total);
  const date = Date.parse(s);
  if (Number.isFinite(date)) return date;
  return null;
}

function headerLookup(headers: Record<string, string | string[] | undefined> | Headers, name: string): string | null {
  if (typeof (headers as Headers).get === "function") {
    const v = (headers as Headers).get(name);
    return v === null || v === undefined ? null : String(v);
  }
  const h = headers as Record<string, string | string[] | undefined>;
  const direct = h[name] ?? h[name.toLowerCase()] ?? h[name.toUpperCase()];
  if (direct === undefined) {
    const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
    if (!key) return null;
    const v = h[key];
    return Array.isArray(v) ? (v[0] ?? null) : v ?? null;
  }
  return Array.isArray(direct) ? (direct[0] ?? null) : direct ?? null;
}

/** Parse real provider quota headers (OpenAI-compatible x-ratelimit-*, Anthropic ratelimit-*, generic). */
export function parseQuotaHeaders(headers: Record<string, string | string[] | undefined> | Headers | null | undefined, now: number): ParsedQuotaHeaders {
  const empty: ParsedQuotaHeaders = { any: false, retryAfterMs: null, windows: [] };
  if (!headers) return empty;
  const retryAfterMs = parseRetryAfterMs(headerLookup(headers, "retry-after"), now);
  const windows: ParsedQuotaHeaderWindow[] = [];
  const add = (kind: string, unit: QuotaUnit, limitHeader: string, remainingHeader: string, resetHeader: string) => {
    const limit = positiveNumberOrNull(headerLookup(headers, limitHeader));
    const remaining = positiveNumberOrNull(headerLookup(headers, remainingHeader));
    const resetRaw = headerLookup(headers, resetHeader);
    const resetAt = resetRaw !== null ? parseResetValueToMs(resetRaw, now) : null;
    if (limit === null && remaining === null && resetAt === null) return;
    windows.push({ kind, limit, remaining, resetAt, unit });
  };
  add("requests", "requests", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests");
  add("tokens", "tokens", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens");
  add("requests", "requests", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset");
  add("requests", "requests", "anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-reset");
  add("tokens", "tokens", "anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-reset");
  add("tokens", "tokens", "anthropic-ratelimit-input-tokens-limit", "anthropic-ratelimit-input-tokens-remaining", "anthropic-ratelimit-input-tokens-reset");
  add("tokens", "tokens", "anthropic-ratelimit-output-tokens-limit", "anthropic-ratelimit-output-tokens-remaining", "anthropic-ratelimit-output-tokens-reset");
  // De-duplicate windows with same kind preferring the x-ratelimit-* variant.
  const seen = new Set<string>();
  const merged: ParsedQuotaHeaderWindow[] = [];
  for (const w of windows) {
    const key = `${w.kind}:${w.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(w);
  }
  return { any: retryAfterMs !== null || merged.length > 0, retryAfterMs, windows: merged };
}

/** Separate gateway/provider error categories into quota/auth/network/policy/tool classes. */
export function classifyGatewayErrorClass(category: string | null | undefined, code?: string | null, message?: string | null): GatewayErrorClass {
  const c = String(category ?? "").toLowerCase();
  const cd = String(code ?? "").toLowerCase();
  const msg = String(message ?? "").toLowerCase();
  if (c === "rate_limit" || c === "quota_exhausted" || c === "budget_denied") return "quota";
  if (c === "auth" || /auth|unauthorized|invalid.?key|forbidden/.test(cd)) return "auth";
  if (c === "timeout" || c === "unavailable" || /timeout|econnrefused|network|fetch failed|unavailable|dns/.test(cd) || /timed out|network|socket|econn/.test(msg)) return "network";
  if (c === "invalid_request" || c === "unsupported" || c === "not_found" || /policy|unsupported|invalid_request|recursion|denied/.test(cd)) return "policy";
  if (c === "tool" || /tool/.test(cd) || /tool call|tool execution|tool error/.test(msg)) return "tool";
  return "unknown";
}

interface LocalUsageEvent {
  reservationId: string;
  at: number;
  requests: number;
  tokens: number;
  usd: number;
}

interface ScopeRecord {
  scopeId: string;
  authority: QuotaAuthorityKind;
  shared: boolean;
  sharedGroup: string | null;
  providers: Set<string>;
  models: Set<string>;
  state: QuotaState;
  reason: string | null;
  windows: QuotaWindow[];
  evidence: QuotaEvidence;
  nextEligibleAt: number | null;
  retryAfterMs: number | null;
  resetAt: number | null;
  remaining: number | null;
  controlledProbeSeen: boolean;
  probeInFlight: boolean;
  staleAfterMs: number | null;
  maxConcurrency: number | null;
  inFlight: number;
  windowSpecs: QuotaWindowSpec[];
  localEvents: LocalUsageEvent[];
  pending: Map<string, { requests: number; tokens: number; usd: number }>;
  lastSuccessAt: number | null;
  updatedAt: number;
}

interface ReservationRecord extends QuotaReservation {
  pendingByScope: Record<string, { requests: number; tokens: number; usd: number }>;
}

export interface QuotaAuthorityOptions {
  now?: () => number;
  stateFile?: string | null;
  strictUnknown?: boolean;
}

export interface QuotaAuthoritySnapshotScope extends QuotaScopeResult {
  shared: boolean;
  sharedGroup: string | null;
  providers: string[];
  models: string[];
  inFlight: number;
  probeInFlight: boolean;
  lastSuccessAt: number | null;
}

export class QuotaAuthority {
  readonly now: () => number;
  readonly stateFile: string | null;
  readonly strictUnknown: boolean;
  private readonly scopes = new Map<string, ScopeRecord>();
  private readonly providerScope = new Map<string, string>();
  private readonly modelScope = new Map<string, string>();
  private readonly knownModels = new Map<string, Set<string>>();
  private readonly reservations = new Map<string, ReservationRecord>();
  private readonly completedReservations = new Map<string, ReservationRecord>();
  private readonly idempotency = new Map<string, { fingerprint: string; reservationId: string }>();
  private readonly persisted = new Map<string, Partial<ScopeRecord>>();
  private seq = 0;
  warnings: string[] = [];

  constructor(opts: QuotaAuthorityOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.stateFile = opts.stateFile ?? null;
    this.strictUnknown = opts.strictUnknown === true;
    this.loadPersisted();
  }

  // ---------- registration ----------

  registerProvider(input: RegisterProviderQuotaInput): { scopeId: string; modelScopes: Record<string, string> } {
    const authority = input.authority ?? "direct_api";
    const scopeId = input.sharedQuotaGroup ? `group:${input.sharedQuotaGroup}` : `provider:${input.providerId}`;
    const scope = this.ensureScope(scopeId, {
      authority,
      shared: !!input.sharedQuotaGroup,
      sharedGroup: input.sharedQuotaGroup ?? null,
      windows: input.windows ?? [],
      maxConcurrency: input.maxConcurrency ?? null,
      staleAfterMs: input.staleAfterMs ?? null,
    });
    scope.providers.add(input.providerId);
    this.providerScope.set(input.providerId, scopeId);
    if (input.maxConcurrency !== null && input.maxConcurrency !== undefined) {
      scope.maxConcurrency = scope.maxConcurrency === null ? input.maxConcurrency : Math.min(scope.maxConcurrency, input.maxConcurrency);
    }
    const known = this.knownModels.get(input.providerId) ?? new Set<string>();
    for (const m of input.modelIds ?? []) known.add(m);
    this.knownModels.set(input.providerId, known);
    const mapped: Record<string, string> = {};
    for (const [modelId, targetScopeId] of Object.entries(input.modelScopes ?? {})) {
      const modelAuth = input.modelAuthorities?.[modelId] ?? (targetScopeId.startsWith("group:") || targetScopeId.startsWith("shared:") ? "nex_authoritative" : authority);
      this.bindModelScope(input.providerId, modelId, targetScopeId, modelAuth);
      mapped[modelId] = targetScopeId;
    }
    this.persist();
    return { scopeId, modelScopes: mapped };
  }

  setModelScope(providerId: string, modelId: string, scopeId: string, authority: QuotaAuthorityKind = "nex_authoritative"): void {
    this.bindModelScope(providerId, modelId, scopeId, authority);
    this.persist();
  }

  private bindModelScope(providerId: string, modelId: string, scopeId: string, authority: QuotaAuthorityKind): void {
    const shared = scopeId.startsWith("group:") || scopeId.startsWith("shared:") || !scopeId.startsWith("model:");
    const scope = this.ensureScope(scopeId, {
      authority,
      shared,
      sharedGroup: shared ? scopeId.replace(/^(group|shared):/, "") : null,
      windows: [],
      maxConcurrency: null,
      staleAfterMs: null,
    });
    scope.providers.add(providerId);
    scope.models.add(modelId);
    const known = this.knownModels.get(providerId) ?? new Set<string>();
    known.add(modelId);
    this.knownModels.set(providerId, known);
    this.modelScope.set(`${providerId}/${modelId}`, scopeId);
  }

  private ensureScope(scopeId: string, init: { authority: QuotaAuthorityKind; shared: boolean; sharedGroup: string | null; windows: QuotaWindowSpec[]; maxConcurrency: number | null; staleAfterMs: number | null }): ScopeRecord {
    let rec = this.scopes.get(scopeId);
    if (!rec) {
      const t = this.now();
      rec = {
        scopeId,
        authority: init.authority,
        shared: init.shared,
        sharedGroup: init.sharedGroup,
        providers: new Set(),
        models: new Set(),
        state: "unknown",
        reason: "no quota evidence yet; state unknown",
        windows: [],
        evidence: { source: "unknown", observedAt: t, confidence: "unknown", detail: null },
        nextEligibleAt: null,
        retryAfterMs: null,
        resetAt: null,
        remaining: null,
        controlledProbeSeen: false,
        probeInFlight: false,
        staleAfterMs: init.staleAfterMs,
        maxConcurrency: init.maxConcurrency,
        inFlight: 0,
        windowSpecs: [...init.windows],
        localEvents: [],
        pending: new Map(),
        lastSuccessAt: null,
        updatedAt: t,
      };
      this.scopes.set(scopeId, rec);
      this.applyPersisted(rec);
    } else {
      if (init.authority !== "direct_api" || rec.evidence.source === "unknown") rec.authority = init.authority;
      if (init.shared) rec.shared = true;
      if (init.sharedGroup) rec.sharedGroup = init.sharedGroup;
      if (init.windows.length) rec.windowSpecs = [...init.windows];
      if (init.maxConcurrency !== null) rec.maxConcurrency = rec.maxConcurrency === null ? init.maxConcurrency : Math.min(rec.maxConcurrency, init.maxConcurrency);
      if (init.staleAfterMs !== null) rec.staleAfterMs = init.staleAfterMs;
    }
    return rec;
  }

  private scopeIdsFor(providerId: string, modelId?: string | null): string[] {
    // When a model is bound to an explicit shared/model scope (e.g. NEX model authority, Google AI
    // Studio shared group), that scope alone governs it; otherwise the provider/group scope governs.
    if (modelId) {
      const ms = this.modelScope.get(`${providerId}/${modelId}`);
      if (ms) return [ms];
    }
    const p = this.providerScope.get(providerId) ?? `provider:${providerId}`;
    return [p];
  }

  // ---------- persistence ----------

  private loadPersisted(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, "utf8"));
      if (raw?.schema !== "v23.quotaAuthority.state.v1" || !Array.isArray(raw.scopes)) return;
      for (const s of raw.scopes) {
        if (typeof s?.scopeId !== "string") continue;
        this.persisted.set(s.scopeId, s);
      }
    } catch {
      this.warnings.push("quota_state_file_unreadable");
    }
  }

  private applyPersisted(rec: ScopeRecord): void {
    const p = this.persisted.get(rec.scopeId);
    if (!p) return;
    const validStates: QuotaState[] = ["available", "limited", "cooldown", "degraded", "unavailable", "unknown"];
    if (typeof p.state === "string" && validStates.includes(p.state as QuotaState)) rec.state = p.state as QuotaState;
    if (typeof p.reason === "string" || p.reason === null) rec.reason = p.reason ?? rec.reason;
    if (Array.isArray(p.windows)) rec.windows = p.windows as QuotaWindow[];
    if (p.evidence && typeof p.evidence === "object") rec.evidence = p.evidence as QuotaEvidence;
    if (typeof p.nextEligibleAt === "number" || p.nextEligibleAt === null) rec.nextEligibleAt = p.nextEligibleAt ?? null;
    if (typeof p.retryAfterMs === "number" || p.retryAfterMs === null) rec.retryAfterMs = p.retryAfterMs ?? null;
    if (typeof p.resetAt === "number" || p.resetAt === null) rec.resetAt = p.resetAt ?? null;
    if (typeof p.remaining === "number" || p.remaining === null) rec.remaining = p.remaining ?? null;
    if (typeof p.lastSuccessAt === "number" || p.lastSuccessAt === null) rec.lastSuccessAt = p.lastSuccessAt ?? null;
    if (typeof p.shared === "boolean") rec.shared = p.shared;
    if (typeof p.sharedGroup === "string" || p.sharedGroup === null) rec.sharedGroup = p.sharedGroup ?? rec.sharedGroup;
    if (typeof p.authority === "string") rec.authority = p.authority as QuotaAuthorityKind;
    rec.probeInFlight = false; // crash recovery: no stale probe lock from a dead process
    this.persisted.delete(rec.scopeId);
  }

  private persist(): void {
    if (!this.stateFile) return;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const data = {
        schema: "v23.quotaAuthority.state.v1",
        savedAt: this.now(),
        scopes: Array.from(this.scopes.values()).map((s) => ({
          scopeId: s.scopeId,
          authority: s.authority,
          shared: s.shared,
          sharedGroup: s.sharedGroup,
          state: s.state,
          reason: s.reason,
          windows: s.windows,
          evidence: s.evidence,
          nextEligibleAt: s.nextEligibleAt,
          retryAfterMs: s.retryAfterMs,
          resetAt: s.resetAt,
          remaining: s.remaining,
          lastSuccessAt: s.lastSuccessAt,
        })),
      };
      writeFileSync(this.stateFile, JSON.stringify(data, null, 2) + "\n", "utf8");
    } catch {
      if (!this.warnings.includes("quota_state_file_unwritable")) this.warnings.push("quota_state_file_unwritable");
    }
  }

  // ---------- evaluation ----------

  private evaluateRecord(rec: ScopeRecord, now: number): QuotaScopeResult {
    let windows = rec.windows.map((w) => ({ ...w, evidence: { ...w.evidence } }));
    let remaining = rec.remaining;
    let resetAt = rec.resetAt;
    if (rec.authority === "router_local" && rec.windowSpecs.length) {
      const localWindows: QuotaWindow[] = [];
      let blocked: { spec: QuotaWindowSpec; used: number; resetAt: number | null } | null = null;
      for (const spec of rec.windowSpecs) {
        if (spec.mode === "concurrency") continue;
        const u = this.localWindowUsage(rec, spec, now);
        localWindows.push({
          kind: spec.kind, mode: spec.mode, limit: spec.limit, used: u.used, remaining: Math.max(0, spec.limit - u.used), unit: spec.unit,
          windowMs: spec.windowMs ?? null, resetAt: u.resetAt, retryAfterMs: u.resetAt !== null ? Math.max(0, u.resetAt - now) : null,
          timezone: spec.timezone ?? null, evidence: { source: "local_reservation", observedAt: now, confidence: "high", detail: "router-local counter" },
        });
        if (u.used >= spec.limit && !blocked) blocked = { spec, used: u.used, resetAt: u.resetAt };
      }
      if (blocked) {
        const rAt = blocked.resetAt;
        const baseBlocked = { scopeId: rec.scopeId, authority: rec.authority, windows: localWindows, evidence: { ...rec.evidence } };
        const reason = `router-local ${blocked.spec.kind} window exhausted (${blocked.used}/${blocked.spec.limit} ${blocked.spec.unit}); ${rAt !== null ? `estimated reopen at ${iso(rAt)} (in ${Math.max(0, rAt - now)}ms)` : "estimated reopen time UNKNOWN"}`;
        return {
          ...baseBlocked,
          state: blocked.spec.mode === "fixed" ? "limited" : "cooldown",
          eligible: false,
          reason,
          controlledProbe: false,
          stale: false,
          nextEligibleAt: rAt,
          retryAfterMs: rAt !== null ? Math.max(0, rAt - now) : null,
          remaining: 0,
          resetAt: rAt,
        };
      }
      windows = [...windows, ...localWindows];
      const known = windows.map((w) => w.remaining).filter((v): v is number => typeof v === "number");
      remaining = known.length ? Math.min(...known) : remaining;
      const futureResets = localWindows.map((w) => w.resetAt).filter((v): v is number => typeof v === "number" && v > now);
      if (futureResets.length) resetAt = futureResets.length === 1 ? futureResets[0] : Math.min(...futureResets);
    }
    const base: Omit<QuotaScopeResult, "eligible" | "state" | "reason" | "controlledProbe" | "stale" | "nextEligibleAt" | "retryAfterMs" | "remaining" | "resetAt"> = {
      scopeId: rec.scopeId,
      authority: rec.authority,
      windows,
      evidence: { ...rec.evidence },
    };
    const staleAfterMs = rec.staleAfterMs;
    const externalEvidence = rec.evidence.source !== "unknown" && rec.evidence.source !== "config" && rec.evidence.source !== "local_reservation";
    const age = now - rec.evidence.observedAt;
    const staleByAge = staleAfterMs !== null && externalEvidence && age > staleAfterMs;
    const staleFlagged = /stale/i.test(String(rec.reason ?? "")) || /stale/i.test(String(rec.evidence.detail ?? ""));
    const stale = staleByAge || staleFlagged;
    const reopen = (state: QuotaState, reason: string, nextEligibleAt: number | null, staleFlag: boolean): QuotaScopeResult => ({
      ...base,
      state,
      eligible: false,
      reason,
      controlledProbe: false,
      stale: staleFlag,
      nextEligibleAt,
      retryAfterMs: nextEligibleAt !== null ? Math.max(0, nextEligibleAt - now) : null,
      remaining,
      resetAt,
    });

    if (rec.state === "available" || rec.state === "unknown") {
      if (stale) {
        return reopen("degraded", `stale quota evidence (observed ${new Date(rec.evidence.observedAt).toISOString()}, age ${age}ms > ${staleAfterMs}ms); waiting for fresh evidence`, null, true);
      }
      if (rec.state === "unknown") {
        if (this.strictUnknown) {
          return { ...base, state: "unknown", eligible: false, reason: "quota state unknown under strictUnknown policy", controlledProbe: false, stale: false, nextEligibleAt: null, retryAfterMs: null, remaining, resetAt };
        }
        return { ...base, state: "unknown", eligible: true, reason: "quota state unknown (no fabricated limits; allowed as unverified attempt, not counted as unlimited capacity)", controlledProbe: false, stale: false, nextEligibleAt: null, retryAfterMs: null, remaining, resetAt };
      }
      return { ...base, state: "available", eligible: true, reason: rec.reason ?? "quota available", controlledProbe: false, stale: false, nextEligibleAt: null, retryAfterMs: null, remaining, resetAt };
    }

    // limited / cooldown / degraded / unavailable
    if ((rec.state === "limited" || rec.state === "cooldown" || rec.state === "degraded") && rec.nextEligibleAt !== null && now >= rec.nextEligibleAt) {
      if (rec.probeInFlight) {
        return {
          ...base,
          state: "cooldown",
          eligible: false,
          reason: `${rec.reason ?? "limited"}; reopen time reached (${iso(rec.nextEligibleAt)}); controlled probe already in flight`,
          controlledProbe: true,
          stale,
          nextEligibleAt: rec.nextEligibleAt,
          retryAfterMs: 0,
          remaining,
          resetAt,
        };
      }
      return {
        ...base,
        state: "cooldown",
        eligible: true,
        reason: `${rec.reason ?? `${rec.state}`}; reopen time reached (${iso(rec.nextEligibleAt)}); single controlled probe eligible`,
        controlledProbe: true,
        stale,
        nextEligibleAt: rec.nextEligibleAt,
        retryAfterMs: 0,
        remaining,
        resetAt,
      };
    }
    const reopenText = rec.nextEligibleAt !== null ? `estimated reopen at ${iso(rec.nextEligibleAt)} (in ${Math.max(0, rec.nextEligibleAt - now)}ms)` : "estimated reopen time UNKNOWN (no provider reset/retry evidence; controlled external probe required)";
    const reason = `${rec.reason ?? rec.state}; ${reopenText}`;
    return reopen(rec.state, reason, rec.nextEligibleAt, stale);
  }

  evaluate(input: { providerId: string; modelId?: string | null; now?: number }): QuotaEligibility {
    const now = input.now ?? this.now();
    const ids = this.scopeIdsFor(input.providerId, input.modelId ?? null);
    const results = ids.map((id) => this.evaluateRecord(this.scopes.get(id)!, now));
    return this.mergeEligibility(input.providerId, input.modelId ?? null, results, now);
  }

  private mergeEligibility(providerId: string, modelId: string | null, results: QuotaScopeResult[], now: number): QuotaEligibility {
    void now;
    const eligible = results.every((r) => r.eligible);
    const states = results.map((r) => r.state);
    let state: QuotaState = eligible && results.every((r) => r.state === "available") ? "available" : eligible ? (states.includes("cooldown") ? "cooldown" : states.includes("unknown") ? "unknown" : "available") : states.reduce((worst, s) => (STATE_PRECEDENCE[s] > STATE_PRECEDENCE[worst] ? s : worst), "available" as QuotaState);
    if (results.some((r) => r.state === "unknown") && eligible && state === "available") state = "unknown";
    const reasons = Array.from(new Set(results.map((r) => `${r.scopeId}: ${r.reason}`)));
    const controlledProbe = eligible && results.some((r) => r.controlledProbe);
    let anyUnknownReopen = false;
    let maxReopen: number | null = null;
    for (const r of results) {
      if (!r.eligible || r.controlledProbe) {
        if (r.nextEligibleAt === null) anyUnknownReopen = true;
        else maxReopen = maxReopen === null ? r.nextEligibleAt : Math.max(maxReopen, r.nextEligibleAt);
      }
    }
    const nextEligibleAt = eligible ? (controlledProbe ? maxReopen : null) : anyUnknownReopen ? null : maxReopen;
    const retryAfterMs = nextEligibleAt !== null ? Math.max(0, nextEligibleAt - now) : null;
    const windows: QuotaWindow[] = [];
    for (const r of results) for (const w of r.windows) if (!windows.some((x) => x.kind === w.kind && x.unit === w.unit && x.evidence.observedAt === w.evidence.observedAt)) windows.push(w);
    const knownRemaining = windows.map((w) => w.remaining).filter((v): v is number => typeof v === "number");
    const scopeKnownRemaining = results.map((r) => r.remaining).filter((v): v is number => typeof v === "number");
    const remaining = knownRemaining.length ? Math.min(...knownRemaining) : scopeKnownRemaining.length ? Math.min(...scopeKnownRemaining) : null;
    const resets = windows.map((w) => w.resetAt).filter((v): v is number => typeof v === "number");
    const scopeResets = results.map((r) => r.resetAt).filter((v): v is number => typeof v === "number");
    const resetCandidates = resets.length ? resets : scopeResets;
    const resetAt = resetCandidates.length ? Math.min(...resetCandidates) : null;
    let controlling = results.find((r) => !r.eligible) ?? results.find((r) => r.controlledProbe) ?? results[0];
    if (controlling) {
      for (const r of results) {
        if (r.eligible && !r.controlledProbe) continue;
        if (STATE_PRECEDENCE[r.state] > STATE_PRECEDENCE[controlling.state]) controlling = r;
      }
    }
    let evidence: QuotaEvidence = controlling ? { ...controlling.evidence, detail: reasons.join(" | ").slice(0, 500) } : { source: "unknown", observedAt: 0, confidence: "unknown" };
    let confidence: QuotaConfidence = evidence.confidence;
    let observedAt = evidence.observedAt;
    if (eligible && !controlledProbe) {
      for (const r of results) {
        confidence = lowerConfidence(confidence, r.evidence.confidence);
        observedAt = Math.max(observedAt, r.evidence.observedAt);
      }
      evidence = { ...evidence, observedAt, confidence };
    } else {
      for (const r of results) if (!r.eligible) confidence = lowerConfidence(confidence, r.evidence.confidence);
      evidence = { ...evidence, observedAt, confidence };
    }
    const authorities = Array.from(new Set(results.map((r) => r.authority)));
    const authority: QuotaEligibility["authority"] = authorities.length === 1 ? authorities[0] : authorities.length > 1 ? "mixed" : null;
    const sharedScopeIds = results.filter((r) => this.scopes.get(r.scopeId)?.shared === true).map((r) => r.scopeId);
    const providers = new Set<string>();
    const models = new Set<string>();
    for (const r of results) {
      const rec = this.scopes.get(r.scopeId);
      if (!rec) continue;
      for (const p of rec.providers) providers.add(p);
      for (const m of rec.models) models.add(m);
    }
    if (modelId) models.add(modelId);
    return {
      providerId,
      modelId,
      eligible,
      state,
      reason: reasons.join(" | "),
      controlledProbe,
      sharedQuotaScope: {
        shared: sharedScopeIds.length > 0,
        scopeId: sharedScopeIds[0] ?? null,
        scopeIds: results.map((r) => r.scopeId),
        providers: Array.from(providers),
        models: Array.from(models),
      },
      scopes: results.map((r) => ({ scopeId: r.scopeId, authority: r.authority, eligible: r.eligible, state: r.state, reason: r.reason, controlledProbe: r.controlledProbe, nextEligibleAt: r.nextEligibleAt, retryAfterMs: r.retryAfterMs, resetAt: r.resetAt, remaining: r.remaining })),
      windows,
      remaining,
      resetAt,
      retryAfterMs,
      nextEligibleAt,
      evidence,
      confidence,
      stale: results.some((r) => r.stale),
      authority,
    };
  }

  // ---------- observation ingestion ----------

  private applyHeadersToRecord(rec: ScopeRecord, parsed: ParsedQuotaHeaders, now: number, source: QuotaEvidenceSource): boolean {
    if (!parsed.any) return false;
    const evidence: QuotaEvidence = { source, observedAt: now, confidence: "high", detail: "provider response headers" };
    for (const w of parsed.windows) {
      const window: QuotaWindow = {
        kind: w.kind,
        mode: "rolling",
        limit: w.limit,
        used: w.limit !== null && w.remaining !== null ? Math.max(0, w.limit - w.remaining) : null,
        remaining: w.remaining,
        unit: w.unit,
        windowMs: null,
        resetAt: w.resetAt,
        retryAfterMs: parsed.retryAfterMs,
        timezone: null,
        evidence: { ...evidence },
      };
      const idx = rec.windows.findIndex((x) => x.kind === w.kind && x.unit === w.unit);
      if (idx >= 0) rec.windows[idx] = window;
      else rec.windows.push(window);
    }
    const known = rec.windows.map((w) => w.remaining).filter((v): v is number => typeof v === "number");
    rec.remaining = known.length ? Math.min(...known) : null;
    const resets = rec.windows.map((w) => w.resetAt).filter((v): v is number => typeof v === "number" && v > now);
    rec.resetAt = resets.length ? Math.min(...resets) : null;
    rec.evidence = evidence;
    if (parsed.retryAfterMs !== null) {
      rec.state = "cooldown";
      rec.nextEligibleAt = now + parsed.retryAfterMs;
      rec.retryAfterMs = parsed.retryAfterMs;
      rec.reason = `provider Retry-After=${parsed.retryAfterMs}ms`;
    } else {
      const exhausted = rec.windows.filter((w) => w.remaining === 0);
      if (exhausted.length) {
        rec.state = "limited";
        const resetTimes = exhausted.map((w) => w.resetAt).filter((v): v is number => typeof v === "number");
        rec.nextEligibleAt = resetTimes.length ? Math.min(...resetTimes) : null;
        rec.retryAfterMs = rec.nextEligibleAt !== null ? Math.max(0, rec.nextEligibleAt - now) : null;
        rec.reason = `provider headers report remaining=0 for ${exhausted.map((w) => w.kind).join(",")}`;
      } else {
        rec.state = "available";
        rec.nextEligibleAt = null;
        rec.retryAfterMs = null;
        rec.reason = "provider quota headers within limits";
      }
    }
    rec.probeInFlight = false;
    rec.updatedAt = now;
    return true;
  }

  applyDirectHeaders(input: { providerId: string; modelId?: string | null; headers: Record<string, string | string[] | undefined> | Headers; now?: number }): { applied: boolean; scopes: string[]; parsed: ParsedQuotaHeaders } {
    const now = input.now ?? this.now();
    const parsed = parseQuotaHeaders(input.headers, now);
    if (!parsed.any) return { applied: false, scopes: [], parsed };
    const ids = this.scopeIdsFor(input.providerId, input.modelId ?? null);
    const applied: string[] = [];
    for (const id of ids) {
      const rec = this.scopes.get(id) ?? this.ensureScope(id, { authority: "direct_api", shared: false, sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      if (rec.authority === "nex_authoritative") continue; // NEX stays authoritative for its scopes
      if (this.applyHeadersToRecord(rec, parsed, now, "direct_api_headers")) applied.push(id);
    }
    if (applied.length) this.persist();
    return { applied: applied.length > 0, scopes: applied, parsed };
  }

  record429(input: { providerId: string; modelId?: string | null; headers?: Record<string, string | string[] | undefined> | Headers | null; retryAfterMs?: number | null; now?: number; reason?: string }): QuotaEligibility {
    const now = input.now ?? this.now();
    const parsed = parseQuotaHeaders(input.headers, now);
    const ids = this.scopeIdsFor(input.providerId, input.modelId ?? null);
    for (const id of ids) {
      const rec = this.scopes.get(id) ?? this.ensureScope(id, { authority: "direct_api", shared: false, sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      if (rec.authority === "nex_authoritative" && !parsed.any && input.retryAfterMs == null) continue;
      const evidence: QuotaEvidence = { source: "direct_api_429", observedAt: now, confidence: parsed.any || input.retryAfterMs != null ? "high" : "low", detail: input.reason?.slice(0, 200) ?? "HTTP 429" };
      const hasHeaderWindows = parsed.any;
      if (hasHeaderWindows) {
        this.applyHeadersToRecord(rec, parsed, now, "direct_api_429");
      }
      const explicitRetry = input.retryAfterMs ?? parsed.retryAfterMs;
      if (explicitRetry !== null && explicitRetry !== undefined) {
        rec.state = "cooldown";
        rec.nextEligibleAt = now + Math.max(0, explicitRetry);
        rec.retryAfterMs = Math.max(0, explicitRetry);
        rec.reason = `HTTP 429 rate limited; Retry-After=${Math.max(0, explicitRetry)}ms`;
        rec.evidence = evidence;
      } else if (hasHeaderWindows && rec.state !== "limited" && rec.state !== "cooldown") {
        rec.state = "cooldown";
        rec.nextEligibleAt = null;
        rec.retryAfterMs = null;
        rec.reason = "HTTP 429 with quota headers but no Retry-After/reset value";
        rec.evidence = evidence;
      } else if (!hasHeaderWindows) {
        const exhaustedReset = rec.windows.map((w) => w.resetAt).filter((v): v is number => typeof v === "number" && v >= now);
        rec.state = "limited";
        rec.nextEligibleAt = exhaustedReset.length ? Math.min(...exhaustedReset) : null;
        rec.retryAfterMs = rec.nextEligibleAt !== null ? Math.max(0, rec.nextEligibleAt - now) : null;
        rec.reason = rec.nextEligibleAt !== null ? "HTTP 429 quota/rate exhausted; reopen at known window reset" : "HTTP 429 quota/rate limited; no Retry-After/reset evidence (reopen duration UNKNOWN; no hardcoded duration invented)";
        rec.evidence = evidence;
      }
      rec.evidence = { ...evidence, detail: rec.reason };
      rec.probeInFlight = false;
      rec.updatedAt = now;
    }
    this.persist();
    return this.evaluate({ providerId: input.providerId, modelId: input.modelId ?? null, now });
  }

  recordSuccess(input: { providerId: string; modelId?: string | null; headers?: Record<string, string | string[] | undefined> | Headers | null; now?: number }): QuotaEligibility {
    const now = input.now ?? this.now();
    const parsed = parseQuotaHeaders(input.headers, now);
    const ids = this.scopeIdsFor(input.providerId, input.modelId ?? null);
    for (const id of ids) {
      const rec = this.scopes.get(id) ?? this.ensureScope(id, { authority: "direct_api", shared: false, sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      if (rec.authority === "nex_authoritative") {
        rec.probeInFlight = false;
        rec.lastSuccessAt = now;
        rec.updatedAt = now;
        if (parsed.any) this.applyHeadersToRecord(rec, parsed, now, "direct_api_headers"); // real direct headers are fresh evidence; keep source honest
        continue;
      }
      if (parsed.any) {
        this.applyHeadersToRecord(rec, parsed, now, "direct_api_headers");
      } else {
        rec.state = "available";
        rec.nextEligibleAt = null;
        rec.retryAfterMs = null;
        rec.reason = rec.windows.length ? "last request succeeded; prior limited state cleared" : "last request succeeded (no quota headers reported; limits remain UNKNOWN)";
        rec.evidence = { source: "direct_api_success", observedAt: now, confidence: "medium", detail: "successful completion without quota headers" };
        rec.windows = rec.windows.filter((w) => w.remaining !== 0 || (w.resetAt ?? 0) > now);
        const known = rec.windows.map((w) => w.remaining).filter((v): v is number => typeof v === "number");
        rec.remaining = known.length ? Math.min(...known) : null;
      }
      rec.probeInFlight = false;
      rec.lastSuccessAt = now;
      rec.updatedAt = now;
    }
    this.persist();
    return this.evaluate({ providerId: input.providerId, modelId: input.modelId ?? null, now });
  }

  recordAuthFailure(providerId: string, detail?: string): void {
    const now = this.now();
    const ids = this.scopeIdsFor(providerId, null);
    for (const id of ids) {
      const rec = this.ensureScope(id, { authority: "direct_api", shared: false, sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      rec.state = "unavailable";
      rec.reason = `auth failure: ${String(detail ?? "unauthorized").slice(0, 180)}`;
      rec.nextEligibleAt = null;
      rec.retryAfterMs = null;
      rec.evidence = { source: "direct_api_429", observedAt: now, confidence: "high", detail: rec.reason };
      rec.updatedAt = now;
    }
    this.persist();
  }

  recordUnavailable(providerId: string, reason: string): void {
    const now = this.now();
    for (const id of this.scopeIdsFor(providerId, null)) {
      const rec = this.ensureScope(id, { authority: "direct_api", shared: false, sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      rec.state = "unavailable";
      rec.reason = String(reason).slice(0, 220);
      rec.nextEligibleAt = null;
      rec.retryAfterMs = null;
      rec.evidence = { source: "config", observedAt: now, confidence: "high", detail: rec.reason };
      rec.updatedAt = now;
    }
    this.persist();
  }

  /** Record an observed UI signal (e.g. AI Studio web UI rate-limit banner) with evidence source ui_signal. */
  recordUiSignal(input: { providerId?: string; scopeId?: string; modelId?: string | null; state: QuotaState; reason: string; nextEligibleAt?: number | null; resetAt?: number | null; retryAfterMs?: number | null; observedAt?: number; confidence?: QuotaConfidence }): { scopeIds: string[] } {
    const now = this.now();
    const observedAt = input.observedAt ?? now;
    const ids = input.scopeId ? [input.scopeId] : this.scopeIdsFor(input.providerId ?? "", input.modelId ?? null);
    for (const id of ids) {
      const rec = this.ensureScope(id, { authority: "direct_api", shared: id.startsWith("group:") || id.startsWith("shared:"), sharedGroup: null, windows: [], maxConcurrency: null, staleAfterMs: null });
      rec.state = input.state;
      rec.reason = input.reason.slice(0, 240);
      const next = input.nextEligibleAt ?? (input.retryAfterMs != null ? now + Math.max(0, input.retryAfterMs) : null);
      rec.nextEligibleAt = next;
      rec.retryAfterMs = next !== null ? Math.max(0, next - now) : input.retryAfterMs ?? null;
      rec.resetAt = input.resetAt ?? next;
      rec.evidence = { source: "ui_signal", observedAt, confidence: input.confidence ?? "medium", detail: input.reason.slice(0, 200) };
      rec.probeInFlight = false;
      rec.updatedAt = now;
    }
    this.persist();
    return { scopeIds: ids };
  }

  /**
   * Network and tool errors are deliberately separated from quota state: neither consumes quota
   * windows nor changes an existing limited/available quota observation.
   */
  recordNonQuotaError(providerId: string, errorClass: GatewayErrorClass, detail?: string): { quotaChanged: boolean; errorClass: GatewayErrorClass } {
    void providerId; void detail;
    if (errorClass === "auth") {
      this.recordAuthFailure(providerId, detail);
      return { quotaChanged: true, errorClass };
    }
    return { quotaChanged: false, errorClass };
  }

  // ---------- NEX authoritative status ----------

  applyNexStatus(update: NexQuotaUpdate, opts: { now?: number } = {}): { appliedScopes: number; appliedModels: number; stale: boolean; clockSkewDetected: boolean; rejected: number } {
    const now = opts.now ?? this.now();
    let appliedScopes = 0;
    let appliedModels = 0;
    let rejected = 0;
    const degradedReasonBase = update.clockSkewDetected ? "NEX status contract clock skew detected (generatedAt in future beyond tolerance); state not re-enabled" : "NEX status contract stale (generatedAt older than max staleness); state not re-enabled";
    const applyOne = (rec: ScopeRecord, u: { state?: QuotaState | null; windows?: QuotaWindow[]; remaining?: number | null; resetAt?: number | null; retryAfterMs?: number | null; nextEligibleAt?: number | null; reason?: string | null; evidence: QuotaEvidence; stale?: boolean; clockSkewDetected?: boolean }): void => {
      const bad = update.stale || update.clockSkewDetected || u.stale === true || u.clockSkewDetected === true;
      rec.authority = "nex_authoritative";
      if (bad) {
        // Never re-enable from stale/skewed data. Preserve an already blocking state; otherwise degrade fail-closed.
        if (!(rec.state === "limited" || rec.state === "cooldown" || rec.state === "unavailable" || rec.state === "degraded")) {
          rec.state = "degraded";
          rec.nextEligibleAt = null;
          rec.retryAfterMs = null;
          rec.reason = degradedReasonBase;
        } else {
          rec.reason = `${rec.reason ?? rec.state}; ${degradedReasonBase}`;
        }
        rec.evidence = { source: "nex_status_contract", observedAt: now, confidence: "low", detail: degradedReasonBase };
        rec.probeInFlight = false;
        rec.updatedAt = now;
        return;
      }
      const windows = (u.windows ?? []).map((w) => ({ ...w, evidence: { ...w.evidence } }));
      rec.windows = windows;
      let derivedState: QuotaState = u.state ?? "available";
      let derivedNext: number | null = u.nextEligibleAt ?? null;
      let derivedRetry: number | null = u.retryAfterMs ?? null;
      if (derivedNext === null && derivedRetry !== null) derivedNext = now + Math.max(0, derivedRetry);
      const exhausted = windows.filter((w) => w.remaining === 0 || (w.limit !== null && w.used !== null && w.used >= w.limit));
      if (exhausted.length && !u.state) {
        // Only derive from windows when the authority did not state a state explicitly.
        // An explicit NEX state (e.g. AVAILABLE with probe_ready) remains authoritative.
        const resets = exhausted.map((w) => w.resetAt).filter((v): v is number => typeof v === "number");
        derivedNext = resets.length ? Math.min(...resets) : derivedNext;
        derivedState = exhausted.some((w) => w.mode === "fixed" || (w.windowMs ?? 0) >= 3600_000) ? "limited" : "cooldown";
      }
      if (derivedNext !== null && derivedNext > now && (derivedState === "available" || derivedState === "unknown")) derivedState = "cooldown";
      rec.state = derivedState;
      rec.nextEligibleAt = derivedNext;
      rec.retryAfterMs = derivedNext !== null ? Math.max(0, derivedNext - now) : derivedRetry;
      const known = windows.map((w) => w.remaining).filter((v): v is number => typeof v === "number");
      rec.remaining = u.remaining ?? (known.length ? Math.min(...known) : null);
      const resets = windows.map((w) => w.resetAt).filter((v): v is number => typeof v === "number" && v > now);
      rec.resetAt = u.resetAt ?? (resets.length ? Math.min(...resets) : derivedNext);
      rec.reason = u.reason ?? `NEX authoritative status: ${derivedState}`;
      rec.evidence = { source: "nex_status_contract", observedAt: u.evidence.observedAt || now, confidence: u.evidence.confidence ?? "medium", detail: u.evidence.detail ?? `NEX contract ${update.contractVersion}` };
      rec.probeInFlight = false;
      rec.updatedAt = now;
    };

    for (const s of update.scopes ?? []) {
      if (!s?.scopeId) { rejected++; continue; }
      const shared = s.shared === true || s.sharedGroup != null || s.scopeId.startsWith("group:") || s.scopeId.startsWith("shared:");
      const rec = this.ensureScope(s.scopeId, {
        authority: "nex_authoritative",
        shared,
        sharedGroup: s.sharedGroup ?? (shared ? s.scopeId.replace(/^(group|shared):/, "") : null),
        windows: [],
        maxConcurrency: null,
        staleAfterMs: null,
      });
      rec.authority = "nex_authoritative";
      if (s.providerId) {
        rec.providers.add(s.providerId);
        if (!this.providerScope.has(s.providerId)) this.providerScope.set(s.providerId, s.scopeId);
      }
      applyOne(rec, s);
      appliedScopes++;
    }
    for (const m of update.models ?? []) {
      if (!m?.providerId || !m?.modelId || !m?.scopeId) { rejected++; continue; }
      const existing = this.modelScope.get(`${m.providerId}/${m.modelId}`);
      // A model entry may point at a shared scope that is itself updated by scopes[]; apply to that shared scope only once.
      const sharedScope = update.scopes?.find((s) => s.scopeId === m.scopeId);
      if (existing === m.scopeId && sharedScope) {
        const rec = this.scopes.get(m.scopeId)!;
        rec.providers.add(m.providerId);
        rec.models.add(m.modelId);
        const known = this.knownModels.get(m.providerId) ?? new Set<string>();
        known.add(m.modelId);
        this.knownModels.set(m.providerId, known);
        appliedModels++;
        continue;
      }
      this.bindModelScope(m.providerId, m.modelId, m.scopeId, "nex_authoritative");
      const rec = this.scopes.get(m.scopeId)!;
      applyOne(rec, m);
      appliedModels++;
      appliedScopes++;
    }
    this.persist();
    return { appliedScopes, appliedModels, stale: update.stale || update.clockSkewDetected, clockSkewDetected: update.clockSkewDetected, rejected };
  }

  // ---------- atomic reservations + idempotency ----------

  reserve(input: {
    requestId: string;
    idempotencyKey?: string | null;
    providerId: string;
    modelId?: string | null;
    estimatedTokens?: number | null;
    estimatedUsd?: number | null;
    maxConcurrency?: number | null;
    now?: number;
  }): QuotaReserveResult {
    const now = input.now ?? this.now();
    if (!input.requestId || !String(input.requestId).trim()) {
      return { ok: false, state: "unavailable", reason: "requestId required for reservation/idempotency", retryAfterMs: null, nextEligibleAt: null, code: "missing_request_id" };
    }
    const key = input.idempotencyKey && input.idempotencyKey.trim() ? input.idempotencyKey.trim() : input.requestId;
    const tokens = Math.max(0, input.estimatedTokens ?? 0);
    const usd = Math.max(0, input.estimatedUsd ?? 0);
    const fingerprint = `${input.providerId}|${input.modelId ?? ""}|${tokens}|${usd}`;
    const prior = this.idempotency.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        const elig = this.evaluate({ providerId: input.providerId, modelId: input.modelId ?? null, now });
        return { ok: false, conflict: true, code: "idempotency_conflict", state: "unavailable", reason: "idempotency key already used with a different request fingerprint", retryAfterMs: null, nextEligibleAt: null, eligibility: elig };
      }
      const active = this.reservations.get(prior.reservationId);
      const done = this.completedReservations.get(prior.reservationId);
      const rec = active ?? done;
      if (rec) {
        const elig = this.evaluate({ providerId: input.providerId, modelId: input.modelId ?? null, now });
        return {
          ok: rec.state === "released" ? false : true,
          reservationId: rec.id,
          replayed: true,
          alreadyCompleted: !active && rec.state === "committed",
          state: elig.state,
          reason: active ? "idempotent replay: existing active reservation reused (not double-counted)" : "idempotent replay: reservation already completed (not re-executed/double-counted)",
          retryAfterMs: null,
          nextEligibleAt: null,
          probe: rec.probe,
          scopeIds: [...rec.scopeIds],
          eligibility: elig,
        };
      }
    }

    const eligibility = this.evaluate({ providerId: input.providerId, modelId: input.modelId ?? null, now });
    if (!eligibility.eligible) {
      return {
        ok: false,
        state: eligibility.state,
        reason: eligibility.reason,
        retryAfterMs: eligibility.retryAfterMs,
        nextEligibleAt: eligibility.nextEligibleAt,
        eligibility,
      };
    }

    const ids = this.scopeIdsFor(input.providerId, input.modelId ?? null);
    // Phase 1 (synchronous, atomic in JS event loop): validate every scope before mutating any.
    for (const id of ids) {
      const rec = this.scopes.get(id)!;
      const limit = rec.maxConcurrency === null ? input.maxConcurrency ?? null : input.maxConcurrency != null ? Math.min(rec.maxConcurrency, input.maxConcurrency) : rec.maxConcurrency;
      if (limit !== null && rec.inFlight >= limit) {
        return {
          ok: false,
          state: "cooldown",
          reason: `${id}: concurrency limit reached (${rec.inFlight}/${limit}); retry after an in-flight request completes`,
          retryAfterMs: null,
          nextEligibleAt: null,
          eligibility,
        };
      }
      if (rec.authority === "router_local" && rec.windowSpecs.length) {
        for (const spec of rec.windowSpecs) {
          if (spec.mode === "concurrency") continue;
          const req = spec.unit === "tokens" ? tokens : spec.unit === "usd" ? usd : 1;
          const usage = this.localWindowUsage(rec, spec, now);
          const remaining = spec.limit - usage.used;
          if (usage.used + req > spec.limit) {
            const retryAfterMs = usage.resetAt !== null ? Math.max(0, usage.resetAt - now) : null;
            return {
              ok: false,
              state: spec.mode === "fixed" ? "limited" : "cooldown",
              reason: `${id}: local ${spec.kind} window exhausted (${usage.used + req}/${spec.limit} ${spec.unit})`,
              retryAfterMs,
              nextEligibleAt: retryAfterMs !== null ? now + retryAfterMs : null,
              eligibility: { ...eligibility, eligible: false, state: spec.mode === "fixed" ? "limited" : "cooldown", reason: `${id}: local ${spec.kind} window exhausted`, remaining: Math.max(0, remaining), retryAfterMs, nextEligibleAt: retryAfterMs !== null ? now + retryAfterMs : null },
            };
          }
        }
      }
    }

    // Phase 2: commit reservation atomically.
    const reservationId = `qres_${now.toString(36)}_${++this.seq}`;
    const probeScopes = ids.filter((id) => {
      const r = this.evaluateRecord(this.scopes.get(id)!, now);
      return r.controlledProbe;
    });
    const pendingByScope: Record<string, { requests: number; tokens: number; usd: number }> = {};
    for (const id of ids) {
      const rec = this.scopes.get(id)!;
      rec.inFlight++;
      if (probeScopes.includes(id)) rec.probeInFlight = true;
      if (rec.authority === "router_local") {
        const pending = { requests: 1, tokens, usd };
        pendingByScope[id] = pending;
        rec.pending.set(reservationId, pending);
      }
    }
    const reservation: ReservationRecord = {
      id: reservationId,
      requestId: input.requestId,
      idempotencyKey: key,
      fingerprint,
      providerId: input.providerId,
      modelId: input.modelId ?? null,
      scopeIds: ids,
      probeScopes,
      probe: probeScopes.length > 0,
      estimatedTokens: tokens,
      estimatedUsd: usd,
      createdAt: now,
      state: "active",
      pendingByScope,
    };
    this.reservations.set(reservationId, reservation);
    this.idempotency.set(key, { fingerprint, reservationId });
    return {
      ok: true,
      reservationId,
      replayed: false,
      state: eligibility.state,
      reason: probeScopes.length ? "controlled probe reservation granted (single in-flight)" : "reserved (atomic)",
      retryAfterMs: null,
      nextEligibleAt: null,
      probe: reservation.probe,
      scopeIds: ids,
      eligibility,
    };
  }

  private localWindowUsage(rec: ScopeRecord, spec: QuotaWindowSpec, now: number): { used: number; resetAt: number | null } {
    const amountOf = (e: { requests?: number; tokens?: number; usd?: number }): number => (spec.unit === "tokens" ? e.tokens ?? 0 : spec.unit === "usd" ? e.usd ?? 0 : e.requests ?? 0);
    if (spec.mode === "fixed") {
      const wm = spec.windowMs ?? null;
      const start = wm ? Math.floor(now / wm) * wm : 0;
      let used = 0;
      for (const e of rec.localEvents) if (e.at >= start) used += amountOf(e);
      for (const p of rec.pending.values()) used += amountOf(p);
      return { used, resetAt: wm ? start + wm : null };
    }
    // Rolling window semantics: the window covers events strictly after (now - windowMs); an event
    // exactly windowMs old has left the window.
    const wm = spec.windowMs ?? 60_000;
    const start = now - wm;
    let used = 0;
    let oldest: number | null = null;
    for (const e of rec.localEvents) {
      if (e.at > start) {
        used += amountOf(e);
        if (oldest === null || e.at < oldest) oldest = e.at;
      }
    }
    for (const p of rec.pending.values()) used += amountOf(p);
    return { used, resetAt: oldest !== null ? oldest + wm : now + wm };
  }

  commit(reservationId: string, input: QuotaCommitInput): { ok: boolean; alreadyCommitted?: boolean; eligibility?: QuotaEligibility; reason?: string } {
    const active = this.reservations.get(reservationId);
    if (!active) {
      if (this.completedReservations.has(reservationId)) return { ok: true, alreadyCommitted: true };
      return { ok: false, reason: "reservation_not_found" };
    }
    const now = this.now();
    const ids = active.scopeIds;
    for (const id of ids) {
      const rec = this.scopes.get(id);
      if (!rec) continue;
      rec.inFlight = Math.max(0, rec.inFlight - 1);
      if (active.probeScopes.includes(id)) rec.probeInFlight = false;
      rec.pending.delete(reservationId);
    }
    const errClass = input.success ? null : input.errorClass ?? "unknown";
    if (input.success) {
      for (const id of ids) {
        const rec = this.scopes.get(id);
        if (!rec) continue;
        if (rec.authority === "router_local") {
          const usage = input.usage ?? {};
          rec.localEvents.push({
            reservationId,
            at: now,
            requests: Math.max(1, usage.requests ?? 1),
            tokens: Math.max(0, usage.tokens ?? active.estimatedTokens),
            usd: Math.max(0, usage.usd ?? active.estimatedUsd),
          });
          // trim very old local events (> 31 days)
          rec.localEvents = rec.localEvents.filter((e) => e.at >= now - 31 * 86_400_000);
        }
      }
      active.state = "committed";
      this.reservations.delete(reservationId);
      this.completedReservations.set(reservationId, active);
      this.recordSuccess({ providerId: active.providerId, modelId: active.modelId, headers: input.headers ?? null, now });
      if (this.stateFile) this.persist();
      return { ok: true, eligibility: this.evaluate({ providerId: active.providerId, modelId: active.modelId, now }) };
    }

    active.state = "released";
    this.reservations.delete(reservationId);
    this.completedReservations.set(reservationId, active);
    if (errClass === "quota") {
      const elig = this.record429({ providerId: active.providerId, modelId: active.modelId, headers: input.headers ?? null, now, reason: input.errorMessage ?? "quota/rate-limited response" });
      return { ok: true, eligibility: elig };
    }
    if (errClass === "auth") {
      this.recordAuthFailure(active.providerId, input.errorMessage ?? "auth error");
    }
    // network/policy/tool/unknown failures: quota state untouched (separate error classes).
    if (this.stateFile) this.persist();
    return { ok: true, eligibility: this.evaluate({ providerId: active.providerId, modelId: active.modelId, now }) };
  }

  release(reservationId: string, opts: { allowRetrySameKey?: boolean } = {}): { ok: boolean; released: boolean } {
    const active = this.reservations.get(reservationId);
    if (!active) return { ok: false, released: false };
    for (const id of active.scopeIds) {
      const rec = this.scopes.get(id);
      if (!rec) continue;
      rec.inFlight = Math.max(0, rec.inFlight - 1);
      if (active.probeScopes.includes(id)) rec.probeInFlight = false;
      rec.pending.delete(reservationId);
    }
    active.state = "released";
    this.reservations.delete(reservationId);
    if (opts.allowRetrySameKey !== false) {
      const idem = this.idempotency.get(active.idempotencyKey);
      if (idem && idem.reservationId === reservationId) this.idempotency.delete(active.idempotencyKey);
    } else {
      this.completedReservations.set(reservationId, active);
    }
    if (this.stateFile) this.persist();
    return { ok: true, released: true };
  }

  // ---------- views ----------

  private scopeSnapshot(rec: ScopeRecord, now: number): QuotaAuthoritySnapshotScope {
    const ev = this.evaluateRecord(rec, now);
    return {
      ...ev,
      shared: rec.shared,
      sharedGroup: rec.sharedGroup,
      providers: Array.from(rec.providers),
      models: Array.from(rec.models),
      inFlight: rec.inFlight,
      probeInFlight: rec.probeInFlight,
      lastSuccessAt: rec.lastSuccessAt,
    };
  }

  snapshot(opts: { now?: number; includeModels?: boolean } = {}) {
    const now = opts.now ?? this.now();
    const scopes = Array.from(this.scopes.values()).map((rec) => this.scopeSnapshot(rec, now));
    const models: QuotaEligibility[] = [];
    if (opts.includeModels !== false) {
      for (const [providerId, set] of this.knownModels.entries()) {
        for (const modelId of set) models.push(this.evaluate({ providerId, modelId, now }));
      }
    }
    return {
      schema: "v23.quotaAuthority.snapshot.v1",
      generatedAt: now,
      generatedAtIso: iso(now),
      strictUnknown: this.strictUnknown,
      warnings: [...this.warnings],
      activeReservations: this.reservations.size,
      scopes,
      models,
      note: "Limited/unavailable models remain listed with eligibility=false, reason and estimated reopen time (null = UNKNOWN, never fabricated). NEX authoritative scopes are never double-counted by router-local windows.",
    };
  }

  listEligibility(input: { providerId: string; modelIds: string[]; now?: number }): QuotaEligibility[] {
    const now = input.now ?? this.now();
    return input.modelIds.map((modelId) => this.evaluate({ providerId: input.providerId, modelId, now }));
  }
}
