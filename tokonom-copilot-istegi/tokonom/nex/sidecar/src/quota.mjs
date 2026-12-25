import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './config.mjs';
import { PROVIDER_CAPABILITY_OVERRIDES, PROVIDERS } from './protocol.mjs';
import { QUOTA_REGISTRY, QUOTA_GROUP_WINDOWS } from './provider-registry.mjs';
import {
  QuotaAuthority,
  QuotaAuthorityError,
  authorityScopeForPolicy,
  computeAuthorityIntegrity,
  refreshScopeWindows,
} from './quota-authority.mjs';

export const QUOTA_STATE_SCHEMA = 'nex.multichat.quota.v1';
export const QUOTA_STATE_VERSION = 1;
export const QUOTA_STATES = Object.freeze(['AVAILABLE', 'LIMITED', 'COOLDOWN', 'DEGRADED', 'UNAVAILABLE', 'UNKNOWN']);

const QUOTA_SIGNAL_CODES = new Set(['web_rate_limited', 'web_quota_exhausted', 'rate_limited', 'quota_exhausted', 'http_429', 'too_many_requests']);
// Only verified terminal account/policy blocks open a persistent circuit. Session/login and
// permission failures keep their own error category and are not misreported as quota limits.
const TERMINAL_UNAVAILABLE_CATEGORIES = new Map([
  ['security_verification_required', 'security'],
  ['captcha_blocked', 'security'],
  ['web_account_suspended', 'account_policy'],
  ['account_suspended', 'account_policy'],
]);
const SESSION_OR_PERMISSION_CATEGORIES = new Map([
  ['login_required', 'session_auth'],
  ['auth_required', 'session_auth'],
  ['provider_auth_required', 'session_auth'],
  ['session_expired', 'session_auth'],
  ['not_logged_in', 'session_auth'],
  ['http_401', 'session_auth'],
  ['unauthorized', 'session_auth'],
  ['session_ended', 'session_auth'],
  ['web_session_expired', 'session_auth'],
  ['permission_denied', 'permission'],
  ['forbidden', 'permission'],
  ['http_403', 'permission'],
]);
const CAPABILITY_CODES = new Set([
  'tools_not_supported', 'unsupported_structured_output', 'unsupported_response_format',
  'invalid_tool_protocol', 'invalid_tool_call', 'invalid_tool_choice', 'prompt_too_large',
  'unsupported_content_part',
]);
const CANCEL_CODES = new Set(['web_cancelled', 'client_aborted', 'server_stopping', 'job_cancelled']);
const TRANSIENT_CODES = new Set([
  'web_timeout', 'reply_timeout', 'extension_unavailable', 'extension_disconnected',
  'extension_replaced', 'too_many_tasks', 'editor_not_found',
  'send_button_not_found', 'send_control_not_found', 'provider_tab_missing',
  'provider_tab_unreachable', 'tab_unreachable', 'tab_closed', 'insert_failed',
  'navigation_failed', 'cdp_error', 'web_error',
]);

const BASE_CAPABILITIES = Object.freeze({
  tools: true,
  vision: false,
  pc_use: false,
  structured_outputs: false,
  context_tokens: null,
  input: ['text'],
  output: ['text'],
});

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function nextUtcMidnight(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

function clampInt(n, min, max) {
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function safeProviderCapabilities(providerId, policy) {
  const override = PROVIDER_CAPABILITY_OVERRIDES[providerId] || {};
  const tools = policy && policy.capabilities && policy.capabilities.tools !== undefined
    ? policy.capabilities.tools
    : (override.tools !== undefined ? override.tools : BASE_CAPABILITIES.tools);
  return {
    ...BASE_CAPABILITIES,
    ...override,
    ...(policy && policy.capabilities ? policy.capabilities : {}),
    tools,
    input: [...((policy && policy.capabilities && policy.capabilities.input) || BASE_CAPABILITIES.input)],
    output: [...((policy && policy.capabilities && policy.capabilities.output) || BASE_CAPABILITIES.output)],
  };
}

/**
 * Classify provider/bridge errors and parse trustworthy retry/reset hints.
 * Unknown retry hints stay null (never fabricate limits or reset times).
 */
export function parseQuotaHints(input = {}, nowMs = Date.now()) {
  const message = typeof input.message === 'string' ? input.message.slice(0, 2000) : '';
  const extra = input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra) ? input.extra : {};
  let retryAfterSeconds = null;
  let resetAtMs = null;
  let resetKind = null;
  let confidence = 'unknown';

  const rawRetry = extra.retryAfterSeconds ?? extra.retry_after_seconds ?? extra.retryAfter ?? extra.retry_after;
  if (typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry >= 0) {
    retryAfterSeconds = Math.min(Math.ceil(rawRetry), 365 * 24 * 3600);
    resetKind = 'seconds';
    confidence = 'high';
  } else if (typeof rawRetry === 'string' && rawRetry.trim()) {
    const num = Number(rawRetry.trim());
    if (Number.isFinite(num) && num >= 0) {
      retryAfterSeconds = Math.min(Math.ceil(num), 365 * 24 * 3600);
      resetKind = 'seconds';
      confidence = 'high';
    } else {
      const parsed = parseTime(rawRetry);
      if (parsed !== null && parsed > nowMs) {
        resetAtMs = parsed;
        retryAfterSeconds = Math.ceil((parsed - nowMs) / 1000);
        resetKind = 'http_date';
        confidence = 'high';
      }
    }
  }
  const rawReset = extra.resetAt ?? extra.reset_at ?? extra.retryAt ?? extra.next_eligible_at ?? extra.nextEligibleAt;
  if (resetAtMs === null && rawReset !== undefined && rawReset !== null) {
    const parsed = parseTime(rawReset);
    if (parsed !== null && (typeof rawReset !== 'number' || parsed > 0)) {
      resetAtMs = parsed;
      if (parsed > nowMs) retryAfterSeconds = Math.ceil((parsed - nowMs) / 1000);
      if (confidence === 'unknown') confidence = 'high';
      if (resetKind === null) {
        const s = String(rawReset).trim();
        resetKind = /^\d+$/.test(s) ? 'seconds' : (/^\d{4}-\d{2}-\d{2}/.test(s) ? 'reset_at_date' : 'reset_at');
      }
    }
  }

  if (retryAfterSeconds === null && resetAtMs === null && message) {
    const m = message.match(/(?:retry|try again|wait|available)\s+(?:in|after)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hour|hours)\b/i);
    if (m) {
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      const mult = unit.startsWith('h') ? 3600 : (unit.startsWith('m') ? 60 : 1);
      retryAfterSeconds = Math.min(365 * 24 * 3600, n * mult);
      resetKind = 'seconds';
      confidence = 'high';
    }
    const ra = message.match(/retry-after\s*[:=]\s*(\d+)/i);
    if (retryAfterSeconds === null && ra) { retryAfterSeconds = Number(ra[1]); resetKind = 'seconds'; confidence = 'high'; }
    const isoMatch = message.match(/\b(20\d\d-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))\b/);
    if (resetAtMs === null && isoMatch) {
      const parsed = Date.parse(isoMatch[1]);
      if (Number.isFinite(parsed)) { resetAtMs = parsed; if (parsed > nowMs) retryAfterSeconds = Math.ceil((parsed - nowMs) / 1000); resetKind = 'iso_date'; confidence = 'high'; }
    }
  }

  let evidence = null;
  const text = `${message} ${extra.evidence || ''}`;
  if (/account has been suspended|violation of user policies/i.test(text)) evidence = 'provider_ui_account_suspended';
  else if (/security verification|recaptcha/i.test(text)) evidence = 'provider_ui_security_verification';
  else if (/You've reached your rate limit/i.test(text)) evidence = 'provider_ui_rate_limit_message';
  else if (/You've used your messages for now/i.test(text)) evidence = 'provider_ui_message_limit';
  else if (/Ücretsiz kullanım sınırına ulaşıldı/i.test(text)) evidence = 'provider_ui_free_usage_limit';
  else if (/needs more points/i.test(text)) evidence = 'provider_ui_points_limit';
  else if (/Yetersiz kredi/i.test(text)) evidence = 'provider_ui_credits_limit';
  else if (/rate limit|too many requests/i.test(text)) evidence = 'provider_ui_rate_limit_message';
  else if (/\bquota\b|usage limit|limit reached/i.test(text)) evidence = 'provider_ui_quota_or_limit';

  return {
    retryAfterSeconds, resetAt: iso(resetAtMs), resetAtMs,
    resetKind: resetKind || (retryAfterSeconds !== null ? 'seconds' : (resetAtMs !== null ? 'reset_at' : 'unknown_reset')),
    evidence, confidence,
  };
}

export function classifyError(err, nowMs = Date.now()) {
  const isObj = err && typeof err === 'object';
  const extra = isObj && err.extra && typeof err.extra === 'object' && !Array.isArray(err.extra) ? err.extra : {};
  let code = isObj && typeof err.code === 'string' ? err.code : (typeof err === 'string' ? err : 'unknown');
  if (isObj && (err.statusCode === 429 || err.status === 429) && !QUOTA_SIGNAL_CODES.has(code) && code !== 'provider_limit_reached' && code !== 'too_many_tasks') code = 'http_429';
  const message = isObj && typeof err.message === 'string' ? err.message : '';
  const hints = parseQuotaHints({ message, extra }, nowMs);
  const uncertain = extra.uncertain === true || code === 'uncertain' || code === 'send_uncertain';
  const sent = extra.sent === true;
  const base = {
    code,
    message: message.slice(0, 300),
    uncertain,
    sent,
    retry_after_seconds: hints.retryAfterSeconds,
    reset_at: hints.resetAt,
    reset_kind: hints.resetKind,
    evidence: hints.evidence || null,
    confidence: hints.confidence,
  };

  if (code === 'first_token_timeout') {
    return { ...base, category: 'latency_timeout', quota: false, failoverSafe: false, reason: 'first_token_timeout', frontier: 'first_token' };
  }
  if (['http_503', 'service_unavailable', 'upstream_unavailable'].includes(code)) {
    return { ...base, category: 'upstream_unavailable', quota: false, failoverSafe: false, reason: 'upstream_503' };
  }

  if (code === 'provider_limit_reached') {
    if (extra.source === 'provider' || extra.provider_source === true) {
      return {
        ...base, category: 'quota', quota: true, state: 'LIMITED', reason: code,
        failoverSafe: !uncertain && !sent, scope: extra.scope || 'provider',
      };
    }
    return {
      ...base, category: 'local_budget', quota: true, state: 'LIMITED',
      reason: `local_${extra.scope || 'task'}_limit`, failoverSafe: false,
      local: true, localScope: extra.scope || null,
    };
  }
  if (QUOTA_SIGNAL_CODES.has(code)) {
    return {
      ...base,
      category: 'quota',
      quota: true,
      state: (hints.retryAfterSeconds !== null || hints.resetAt) ? 'COOLDOWN' : 'LIMITED',
      reason: code,
      failoverSafe: !uncertain && !sent,
      scope: extra.quota_scope || extra.quotaScope || extra.scope || 'provider',
      shared: extra.shared === true || extra.quota_scope === 'quota_group' || extra.quota_scope === 'shared',
    };
  }
  const terminalCategory = TERMINAL_UNAVAILABLE_CATEGORIES.get(code);
  if (terminalCategory) {
    return {
      ...base, category: terminalCategory, quota: false, state: 'UNAVAILABLE',
      breaker: true, reason: code, failoverSafe: false,
    };
  }
  const sessionCategory = SESSION_OR_PERMISSION_CATEGORIES.get(code);
  if (sessionCategory) {
    return {
      ...base, category: sessionCategory, quota: false, state: 'UNAVAILABLE',
      breaker: false, reason: code, failoverSafe: false,
    };
  }
  if (CAPABILITY_CODES.has(code)) {
    return { ...base, category: 'capability', quota: false, failoverSafe: false, ...(code === 'prompt_too_large' ? { reason: 'long_context' } : {}) };
  }
  if (CANCEL_CODES.has(code)) return { ...base, category: 'cancelled', quota: false, failoverSafe: false };
  if (uncertain) return { ...base, category: 'uncertain', quota: false, failoverSafe: false };
  if (TRANSIENT_CODES.has(code)) return { ...base, category: 'network_or_transient', quota: false, failoverSafe: false };
  return { ...base, category: 'unknown', quota: false, failoverSafe: false };
}

function baseWindow(def, nowMs) {
  const kind = typeof def.kind === 'string' ? def.kind : 'unknown';
  const rawLimit = def.limit;
  const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.floor(rawLimit) : null;
  const counts = def.counts === true || (def.counts === undefined && ['session', 'fixed_utc_daily', 'rolling', 'fixed_daily', 'daily', 'monthly', 'rpm', 'rpd'].includes(kind));
  let used = def.used;
  if (used === undefined || used === null) used = counts ? 0 : null;
  else if (typeof used === 'number' && Number.isFinite(used) && used >= 0) used = Math.floor(used);
  else used = null;
  let remaining = def.remaining;
  if (remaining === undefined) remaining = (limit !== null && limit > 0 && used !== null) ? Math.max(0, limit - used) : null;
  else if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0) remaining = Math.floor(remaining);
  else remaining = null;
  return {
    kind,
    scope: def.scope || 'provider',
    limit,
    used,
    remaining,
    reset_at: def.reset_at || null,
    next_eligible_at: def.next_eligible_at || null,
    window_seconds: typeof def.window_seconds === 'number' ? def.window_seconds : null,
    counts,
    confidence: def.confidence || 'unknown',
    evidence: def.evidence || 'no provider quota signal observed; unknown is not treated as unlimited',
    source: def.source || 'policy',
    observed_at: def.observed_at || null,
    ...(def.day_key ? { day_key: def.day_key } : {}),
  };
}

function isFiniteWindow(w) {
  return w && (typeof w.limit === 'number' && w.limit > 0) && w.remaining !== null && Number.isFinite(w.remaining);
}

function windowExhausted(w) {
  if (!w) return false;
  if (w.remaining !== null && Number.isFinite(w.remaining) && w.remaining <= 0) return true;
  if (typeof w.limit === 'number' && w.limit > 0 && w.remaining !== null && w.remaining <= 0) return true;
  return false;
}

function windowRemainingForDisplay(w) {
  if (!w) return null;
  if (typeof w.remaining === 'number') return w.remaining;
  if (typeof w.limit === 'number' && w.limit > 0 && typeof w.used === 'number') return Math.max(0, w.limit - w.used);
  return null;
}

function copyWindow(w) {
  return {
    ...w,
    ...(w.used !== null && w.used !== undefined ? { used: w.used } : {}),
    ...(w.limit !== null && w.limit > 0 && w.used !== null ? { remaining: Math.max(0, w.limit - w.used) } : {}),
  };
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export class QuotaManager {
  constructor({
    runtimeDir = null,
    stateFile = null,
    persist = true,
    now = Date.now,
    sessionLimit = 200,
    dailyLimit = 500,
    sessionId = null,
    logger = null,
    registry = QUOTA_REGISTRY,
    groupWindows = QUOTA_GROUP_WINDOWS,
    reservationTtlMs = 180000,
    probeBaseMs = 60000,
    probeMaxMs = 30 * 60 * 1000,
    seedInitialStates = true,
    authorityFile = null,
    authorityMode = null,
    authorityLockTimeoutMs = 3000,
    deviceId = 'local',
    paymentScope = null,
    maxClockSkewMs = 300000,
  } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.deviceId = typeof deviceId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(deviceId) ? deviceId : 'local';
    this.paymentScope = typeof paymentScope === 'string' && paymentScope.trim() ? paymentScope.trim().slice(0, 64) : null;
    this._lastNowMs = 0;
    this.seedInitialStates = seedInitialStates !== false;
    this.sessionLimit = Number.isFinite(sessionLimit) ? Math.max(0, Math.floor(sessionLimit)) : 200;
    this.dailyLimit = Number.isFinite(dailyLimit) ? Math.max(0, Math.floor(dailyLimit)) : 500;
    this.sessionId = sessionId;
    this.logger = logger;
    this.registry = registry;
    this.groupWindows = groupWindows;
    this.reservationTtlMs = Math.max(1000, Number(reservationTtlMs) || 180000);
    this.probeBaseMs = Math.max(1, Number(probeBaseMs) || 60000);
    this.probeMaxMs = Math.max(this.probeBaseMs, Number(probeMaxMs) || 30 * 60 * 1000);
    this.stateFile = stateFile || (runtimeDir ? path.join(runtimeDir, 'quota-state.json') : null);
    this.persist = persist && !!this.stateFile;
    this.policies = {};
    this.catalogIds = new Set(PROVIDERS.map(p => p.id));
    this.registeredOnly = new Set(Object.keys(registry.registeredLimitedProfiles || {}));
    for (const [id, pol] of Object.entries(registry.catalogPolicies || {})) this.policies[id] = pol;
    for (const p of PROVIDERS) {
      if (!this.policies[p.id]) {
        this.policies[p.id] = {
          id: p.id,
          model: p.model,
          label: p.label,
          group: `${p.id}-web`,
          plan: 'free-web',
          quota_scope: 'provider',
          account_ref: `acct:${p.id}-web`,
          cost: { subscription_usd_month: 0, api_price_per_million: null, billing: 'web-plan' },
          capabilities: safeProviderCapabilities(p.id, null),
          windows: { web_quota_unknown: { kind: 'unknown', limit: null, confidence: 'unknown' } },
          sources: [],
          checked_at: registry.checked_at || null,
          verification: 'NOT_MEASURED',
          verification_note: 'No registry policy; conservative UNKNOWN web quota.',
          limitations: [],
          initialState: null,
          autoProbe: true,
        };
      }
    }
    const order = [];
    for (const p of PROVIDERS) if (this.policies[p.id] && !order.includes(p.id)) order.push(p.id);
    for (const id of Object.keys(this.registeredOnly)) if (this.policies[id] && !order.includes(id)) order.push(id);
    for (const id of Object.keys(this.policies)) if (!order.includes(id)) order.push(id);
    this.providerOrder = order;

    // Single cross-process authority for shared account/plan/quota-group entitlement. When two
    // sidecars use separate quota-state files in the same runtime dir they still converge on this
    // one authority file, so separate state files never double external account capacity.
    this.authorityMode = authorityMode === 'local' ? 'local' : (authorityMode === 'shared' ? 'shared' : (this.persist ? 'shared' : 'local'));
    const authorityDir = path.dirname(this.stateFile || path.join(runtimeDir || '.', 'quota-state.json'));
    this.authorityFile = this.authorityMode === 'shared'
      ? path.resolve(authorityFile || path.join(authorityDir, 'quota-authority.json'))
      : null;
    this.authority = new QuotaAuthority({
      file: this.authorityFile,
      mode: this.authorityMode,
      now: this._now,
      logger: this.logger,
      lockTimeoutMs: authorityLockTimeoutMs,
      maxClockSkewMs,
    });
    this.instanceId = crypto.randomUUID();
    this.authorityCorrupt = false;
    this.authorityCorruptReason = null;
    this._authorityDoc = null;
    this.stateLoadError = null;
    this.statePersistBlocked = false;
    this.state = this._loadOrInitialize();
    this.providerScope = {};
    this._scopeDefs = [];
    for (const id of this.providerOrder) {
      const def = { ...authorityScopeForPolicy({ ...this.policies[id], id }), provider: id };
      this.providerScope[id] = def;
      this._scopeDefs.push(def);
    }
    // Initialize/adopt the shared authority before writing the local mirror so a legacy state file
    // can be backed up byte-for-byte (rollback) before any local mirror rewrite.
    if (this.authority.enabled && !this.stateLoadError) this._initAuthority();
    if (!this.statePersistBlocked) this._persist();
  }

  _initAuthority() {
    const initRes = this.authority.init({
      scopeDefs: this._scopeDefs,
      groupWindows: this.groupWindows,
      sessionLimit: this.sessionLimit,
      dailyLimit: this.dailyLimit,
      legacyState: this._loadedLegacyState || null,
      legacyStateFile: this.stateFile,
      instanceId: this.instanceId,
    });
    if (!initRes || !initRes.ok) {
      this.authorityCorrupt = true;
      this.authorityCorruptReason = (initRes && initRes.reason) || 'authority_state_corrupt';
      return;
    }
    this.authorityCorrupt = false;
    this.authorityCorruptReason = null;
    this._authorityId = initRes.doc.authority_id;
    this._applyAuthorityDoc(initRes.doc);
  }

  _applyAuthorityDoc(doc) {
    if (!doc) return;
    this._authorityDoc = doc;
    for (const id of this.providerOrder) {
      const def = this.providerScope[id];
      if (!def) continue;
      const scope = doc.scopes ? doc.scopes[def.id] : null;
      if (!scope) continue;
      const group = this.state.groups ? this.state.groups[this.policies[id].group] : null;
      if (group) {
        group.windows = clone(scope.windows || {});
        group.authority_scope = def.id;
        group.updated_at = iso(this._nowMs());
      }
    }
  }

  _syncAuthority() {
    if (!this.authority || !this.authority.enabled) return;
    const snap = this.authority.readSnapshot();
    if (!snap.ok) {
      this.authorityCorrupt = true;
      this.authorityCorruptReason = snap.reason || 'authority_state_corrupt';
      return;
    }
    this.authorityCorrupt = false;
    this.authorityCorruptReason = null;
    this._applyAuthorityDoc(snap.doc);
  }

  _authorityScopeOf(provider) {
    const def = this.providerScope ? this.providerScope[provider] : null;
    const doc = this._authorityDoc;
    if (!def || !doc || !doc.scopes) return null;
    return doc.scopes[def.id] || null;
  }

  _quotaGuardError() {
    if (this.stateLoadError) {
      return new HttpError(503, 'quota_state_corrupt', `persisted quota state is invalid (${this.stateLoadError}); failing closed without resetting quota`, {
        reason: this.stateLoadError, quota: false, failover_safe: false, authority_corrupt: false, state_corrupt: true,
      });
    }
    if (this.authorityCorrupt) {
      const lock = this.authorityCorruptReason === 'authority_lock_timeout';
      return new HttpError(503, lock ? 'quota_authority_unavailable' : 'quota_authority_corrupt',
        lock
          ? 'quota authority lock could not be acquired; failing closed (no dispatch)'
          : `quota authority state is not usable (${this.authorityCorruptReason || 'authority_state_corrupt'}); failing closed without resetting quota`, {
          reason: this.authorityCorruptReason || 'authority_state_corrupt', quota: false, failover_safe: false, authority_corrupt: !lock,
        });
    }
    return null;
  }

  _authorityErrorToHttp(e) {
    if (e instanceof QuotaAuthorityError) {
      return new HttpError(e.statusCode || 503, e.code || 'quota_authority_unavailable', e.message, {
        ...(e.extra || {}), quota: false, failover_safe: false,
      });
    }
    return e;
  }

  _remoteQuotaState(scope, provider, nowMs) {
    if (!scope) return null;
    const sig = scope.signal && typeof scope.signal === 'object' ? scope.signal : null;
    const probe = scope.probes ? scope.probes[provider] : null;
    const probeActive = !!(probe && Number.isFinite(probe.expiresAtMs) && probe.expiresAtMs > nowMs);
    const backoff = scope.probe_backoff ? scope.probe_backoff[provider] : null;
    if (!sig && !probeActive && !(backoff && Number.isFinite(backoff.untilMs) && backoff.untilMs > nowMs)) return null;
    let state = null;
    let reason = null;
    let nextEligible = null;
    let nextEligibleMs = null;
    let retryAfter = null;
    let probeAfterAt = null;
    let lastErrorCode = null;
    let confidence = null;
    let evidence = [];
    if (sig) {
      lastErrorCode = sig.last_error_code || sig.reason || null;
      confidence = sig.confidence || null;
      evidence = Array.isArray(sig.evidence) ? sig.evidence.slice(-5) : [];
      if (sig.state === 'UNAVAILABLE') {
        state = 'UNAVAILABLE';
        reason = sig.reason || 'provider_unavailable';
        nextEligible = sig.next_eligible_at || null;
        nextEligibleMs = Number.isFinite(sig.next_eligible_at_ms) ? sig.next_eligible_at_ms : null;
        retryAfter = Number.isFinite(sig.retry_after_seconds) ? sig.retry_after_seconds : null;
      } else {
        const nextMs = Number.isFinite(sig.next_eligible_at_ms) ? sig.next_eligible_at_ms : null;
        const probeAfterMs = Number.isFinite(sig.probe_after_ms) ? sig.probe_after_ms : null;
        if (nextMs !== null && nowMs < nextMs) {
          state = 'COOLDOWN';
          reason = sig.reason || 'quota_limited';
          nextEligibleMs = nextMs;
          nextEligible = new Date(nextMs).toISOString();
          retryAfter = Math.max(0, Math.ceil((nextMs - nowMs) / 1000));
          probeAfterAt = sig.probe_after_at || null;
        } else if (nextMs === null && (probeAfterMs === null || nowMs < probeAfterMs)) {
          state = 'LIMITED';
          reason = sig.reason || 'quota_limited';
          probeAfterAt = sig.probe_after_at || (probeAfterMs !== null ? new Date(probeAfterMs).toISOString() : null);
          if (sig.retry_after_seconds !== undefined && sig.retry_after_seconds !== null && Number.isFinite(sig.retry_after_seconds) && nextMs === null && probeAfterMs === null) {
            retryAfter = sig.retry_after_seconds;
          }
        } else {
          // Cooldown/probe delay elapsed: controlled probe only, never automatic AVAILABLE.
          let blockedByBackoff = false;
          if (backoff && Number.isFinite(backoff.untilMs) && backoff.untilMs > nowMs) {
            state = 'LIMITED';
            reason = `probe_failed:${backoff.code || 'error'}`;
            probeAfterAt = new Date(backoff.untilMs).toISOString();
            lastErrorCode = backoff.code || lastErrorCode;
            blockedByBackoff = true;
          }
          if (!blockedByBackoff) {
            state = 'DEGRADED';
            reason = probeActive ? 'probe_in_flight' : 'probe_available';
            probeAfterAt = sig.probe_after_at || null;
          }
        }
      }
    } else if (backoff && Number.isFinite(backoff.untilMs) && backoff.untilMs > nowMs) {
      state = 'LIMITED';
      reason = `probe_failed:${backoff.code || 'error'}`;
      probeAfterAt = new Date(backoff.untilMs).toISOString();
      lastErrorCode = backoff.code || 'probe_failed';
    }
    if (probeActive && (state === null || state === 'AVAILABLE' || state === 'DEGRADED')) {
      state = 'DEGRADED';
      reason = 'probe_in_flight';
    }
    if (!state) return null;
    return {
      state, reason, next_eligible_at: nextEligible, next_eligible_at_ms: nextEligibleMs,
      retry_after_seconds: retryAfter, reset_at: nextEligible, probe_after_at: probeAfterAt,
      probe_in_flight: probeActive, last_error_code: lastErrorCode, reset_kind: sig?.reset_kind || null,
      confidence, evidence, shared: true,
    };
  }

  _nowMs() {
    let raw = Number(this._now());
    if (!Number.isFinite(raw)) raw = Date.now();
    if (raw < this._lastNowMs) raw = this._lastNowMs;
    this._lastNowMs = raw;
    this.state.last_clock_at = iso(raw);
    return raw;
  }

  _localWindows(nowMs) {
    const dayKey = utcDay(nowMs);
    return {
      local_session: baseWindow({
        kind: 'session', scope: 'provider', limit: this.sessionLimit, used: 0,
        reset_at: null, counts: true, confidence: 'high', source: 'local',
        evidence: 'Local sidecar admission budget (NEX_AP_PROVIDER_SESSION_LIMIT); session count persists across restart.',
      }, nowMs),
      local_daily: {
        ...baseWindow({
          kind: 'fixed_utc_daily', scope: 'provider', limit: this.dailyLimit, used: 0,
          reset_at: iso(nextUtcMidnight(nowMs)), counts: true, confidence: 'high', source: 'local',
          evidence: 'Local sidecar admission budget (NEX_AP_PROVIDER_DAILY_LIMIT); resets at UTC midnight.',
        }, nowMs),
        day_key: dayKey,
      },
    };
  }

  _newGroupState(groupId, nowMs) {
    const meta = (this.registry.groups && this.registry.groups[groupId]) || { label: groupId, scope: 'account', account_ref: `acct:${groupId}` };
    const defs = (this.groupWindows && (this.groupWindows[groupId] || this.groupWindows.default)) || {};
    const windows = {};
    for (const [wid, def] of Object.entries(defs)) windows[wid] = baseWindow(def, nowMs);
    return { id: groupId, label: meta.label || groupId, scope: meta.scope || 'account', account_ref: meta.account_ref || `acct:${groupId}`, sources: meta.sources || [], windows, updated_at: iso(nowMs) };
  }

  _initialBreaker(policy, nowMs) {
    const init = this.seedInitialStates ? policy.initialState : null;
    if (init) {
      const observedMs = parseTime(init.observed_at) || parseTime(init.observedAt) || nowMs;
      return {
        state: init.state || 'LIMITED',
        reason: init.reason || 'quota_unavailable',
        next_eligible_at: init.next_eligible_at || null,
        next_eligible_at_ms: parseTime(init.next_eligible_at) || null,
        retry_after_seconds: Number.isFinite(init.retry_after_seconds) ? init.retry_after_seconds : null,
        last_limited_at: iso(observedMs),
        last_limited_at_ms: observedMs,
        probe_after_at: null,
        probe_after_ms: null,
        probe_attempts: 0,
        consecutive_failures: init.state === 'LIMITED' || init.state === 'COOLDOWN' ? 1 : 0,
        probe_in_flight: false,
        auto_probe: policy.autoProbe === true,
        last_error_code: init.reason || null,
        confidence: init.confidence || 'medium',
        evidence: init.evidence ? [{ at: iso(observedMs), source: 'registry', code: init.reason || 'initial_state', evidence: String(init.evidence).slice(0, 300), confidence: init.confidence || 'medium' }] : [],
      };
    }
    return {
      state: 'AVAILABLE',
      reason: 'eligible',
      next_eligible_at: null,
      next_eligible_at_ms: null,
      retry_after_seconds: null,
      last_limited_at: null,
      last_limited_at_ms: null,
      probe_after_at: null,
      probe_after_ms: null,
      probe_attempts: 0,
      consecutive_failures: 0,
      probe_in_flight: false,
      auto_probe: policy.autoProbe !== false,
      last_error_code: null,
      confidence: 'high',
      evidence: [],
    };
  }

  _newProviderState(policy, nowMs) {
    const windows = { ...this._localWindows(nowMs) };
    for (const [wid, def] of Object.entries(policy.windows || {})) windows[wid] = baseWindow(def, nowMs);
    return {
      provider: policy.id,
      model: policy.model || `nex-web/${policy.id}`,
      registered_only: this.registeredOnly.has(policy.id),
      group: policy.group,
      plan: policy.plan || 'free-web',
      plan_confidence: policy.plan_confidence || 'documented_or_ui',
      quota_scope: policy.quota_scope || 'provider',
      account_ref: policy.account_ref || `acct:${policy.group}`,
      cost: clone(policy.cost || {}),
      capabilities: safeProviderCapabilities(policy.id, policy),
      sources: clone(policy.sources || []),
      checked_at: policy.checked_at || null,
      verification: policy.verification || 'NOT_MEASURED',
      verification_note: policy.verification_note || '',
      access_status: policy.access_status || 'NOT_MEASURED',
      limitations: clone(policy.limitations || []),
      windows,
      breaker: this._initialBreaker(policy, nowMs),
      created_at: iso(nowMs),
      updated_at: iso(nowMs),
      last_seen_at: null,
      last_success_at: null,
      last_error: null,
    };
  }

  _loadOrInitialize() {
    let loaded = null;
    this._loadedLegacyState = null;
    if (this.persist && this.stateFile && fs.existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (parsed && parsed.schema === QUOTA_STATE_SCHEMA && parsed.version === QUOTA_STATE_VERSION && parsed.providers && typeof parsed.providers === 'object') {
          loaded = parsed;
          this._loadedLegacyState = parsed;
        } else {
          throw new Error('schema_or_version_mismatch');
        }
      } catch (e) {
        // Invalid/corrupt persisted state must fail closed (never reset quota to fresh AVAILABLE)
        // and the original file must be left untouched for operator inspection/rollback.
        this.stateLoadError = e && e.message === 'schema_or_version_mismatch' ? 'quota_state_schema_mismatch' : 'quota_state_corrupt';
        this.statePersistBlocked = true;
        loaded = null;
        try { this.logger?.info?.('quota state invalid; failing closed without reset', { reason: this.stateLoadError }); } catch {}
      }
    }
    const nowMsRaw = Number(this._now());
    const nowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now();
    this._lastNowMs = Math.max(0, nowMs, loaded ? (parseTime(loaded.last_clock_at) || 0) : 0);
    const state = {
      schema: QUOTA_STATE_SCHEMA,
      version: QUOTA_STATE_VERSION,
      created_at: loaded?.created_at || iso(this._lastNowMs),
      updated_at: iso(this._lastNowMs),
      last_clock_at: iso(this._lastNowMs),
      recovered_reservations: loaded?.recovered_reservations || 0,
      providers: {},
      groups: {},
      reservations: {},
    };
    // Recover persisted reservations conservatively: keep consumed usage, clear stale in-flight
    // reservation records so a restart never double-spends or gets permanently stuck.
    if (loaded && loaded.reservations && typeof loaded.reservations === 'object') {
      const count = Object.keys(loaded.reservations).length;
      if (count > 0) {
        state.recovered_reservations = (state.recovered_reservations || 0) + count;
        try { this.logger?.info?.('quota recovered reservations', { count }); } catch {}
      }
    }
    for (const id of this.providerOrder) {
      const policy = this.policies[id];
      const fresh = this._newProviderState(policy, this._lastNowMs);
      const prev = loaded && loaded.providers ? loaded.providers[id] : null;
      if (prev && typeof prev === 'object') {
        const merged = { ...fresh, ...prev };
        // Reconcile policy metadata with persisted runtime state. Uncounted reference-only policy
        // windows are refreshed from policy (they must never consume request counts); counted
        // policy windows keep persisted usage; signal-derived observed windows are preserved.
        merged.windows = {};
        for (const [wid, fw] of Object.entries(fresh.windows)) {
          const pw = prev.windows ? prev.windows[wid] : null;
          if (!pw) {
            merged.windows[wid] = fw;
          } else if (wid === 'observed_limit' || wid.startsWith('observed_') || pw.source === 'provider_signal') {
            merged.windows[wid] = pw;
          } else if (fw.source === 'local') {
            merged.windows[wid] = pw;
          } else if (fw.source !== 'local' && !fw.counts) {
            merged.windows[wid] = fw;
          } else if (fw.source !== 'local' && fw.counts) {
            const used = Number.isFinite(pw.used) ? pw.used : 0;
            merged.windows[wid] = {
              ...fw,
              used,
              remaining: fw.limit > 0 ? Math.max(0, fw.limit - used) : null,
              reset_at: pw.reset_at ?? fw.reset_at,
              next_eligible_at: pw.next_eligible_at ?? fw.next_eligible_at,
            };
          } else {
            merged.windows[wid] = { ...fw, ...pw };
          }
        }
        for (const [wid, pw] of Object.entries(prev.windows || {})) {
          if (merged.windows[wid]) continue;
          if (wid === 'observed_limit' || wid.startsWith('observed_') || pw?.source === 'provider_signal') {
            merged.windows[wid] = pw;
          }
        }
        for (const wid of Object.keys(fresh.windows)) {
          if (!merged.windows[wid]) merged.windows[wid] = fresh.windows[wid];
        }
        merged.breaker = { ...fresh.breaker, ...(prev.breaker || {}) };
        merged.breaker.probe_in_flight = false; // recovered reservations are cleared
        merged.capabilities = safeProviderCapabilities(id, policy);
        merged.group = policy.group;
        merged.plan = policy.plan || fresh.plan;
        merged.quota_scope = policy.quota_scope || fresh.quota_scope;
        merged.account_ref = policy.account_ref || fresh.account_ref;
        merged.registered_only = fresh.registered_only;
        merged.sources = clone(policy.sources || fresh.sources);
        merged.verification = policy.verification || merged.verification;
        merged.verification_note = policy.verification_note || merged.verification_note;
        merged.access_status = policy.access_status || merged.access_status || 'NOT_MEASURED';
        merged.limitations = clone(policy.limitations || fresh.limitations);
        // Re-apply configured local limits without discarding used counts.
        for (const wid of ['local_session', 'local_daily']) {
          const fw = fresh.windows[wid];
          const mw = merged.windows[wid] || {};
          merged.windows[wid] = {
            ...fw,
            ...mw,
            limit: fw.limit,
            kind: fw.kind,
            counts: true,
            scope: 'provider',
            source: 'local',
            confidence: 'high',
            evidence: fw.evidence,
          };
          delete merged.windows[wid].remaining;
          if (wid === 'local_daily' && mw.day_key === fw.day_key) {
            merged.windows[wid].used = Number.isFinite(mw.used) ? mw.used : 0;
            merged.windows[wid].remaining = fw.limit > 0 ? Math.max(0, fw.limit - merged.windows[wid].used) : null;
            merged.windows[wid].reset_at = fw.reset_at;
            merged.windows[wid].day_key = fw.day_key;
          }
        }
        if (!merged.breaker.evidence) merged.breaker.evidence = [];
        state.providers[id] = merged;
      } else {
        state.providers[id] = fresh;
      }
    }
    const groups = new Set(Object.keys(this.registry.groups || {}));
    for (const id of this.providerOrder) groups.add(this.policies[id].group);
    for (const groupId of groups) {
      const fresh = this._newGroupState(groupId, this._lastNowMs);
      const prev = loaded && loaded.groups ? loaded.groups[groupId] : null;
      if (prev && typeof prev === 'object') {
        const merged = { ...fresh, ...prev };
        merged.windows = { ...fresh.windows, ...(prev.windows || {}) };
        state.groups[groupId] = merged;
      } else {
        state.groups[groupId] = fresh;
      }
    }
    return state;
  }

  _persist() {
    if (!this.persist || !this.stateFile) return;
    if (this.statePersistBlocked) return; // never overwrite an invalid/corrupt legacy state file
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      try { this.logger?.info?.('quota state persist failed', { error: String(e?.code || 'io_error') }); } catch {}
    }
  }

  _provider(id) {
    const p = this.state.providers[id];
    return p || null;
  }

  _pushEvidence(p, entry) {
    const ev = p.breaker.evidence || (p.breaker.evidence = []);
    ev.push({
      at: entry.at || iso(this._nowMs()),
      source: entry.source || 'runtime',
      code: entry.code || null,
      evidence: String(entry.evidence || '').slice(0, 300),
      confidence: entry.confidence || 'medium',
      ...(entry.retry_after_seconds !== undefined && entry.retry_after_seconds !== null ? { retry_after_seconds: entry.retry_after_seconds } : {}),
      ...(entry.reset_at ? { reset_at: entry.reset_at } : {}),
    });
    if (ev.length > 20) ev.splice(0, ev.length - 20);
  }

  _backoffMs(provider, failures) {
    const n = Math.max(1, Math.floor(failures || 1));
    const base = Math.min(this.probeMaxMs, this.probeBaseMs * Math.pow(2, Math.min(n - 1, 10)));
    const jitter = Math.floor(base * 0.2 * ((stableHash(`${provider}:${n}`) % 100) / 100));
    return Math.min(this.probeMaxMs, base + jitter);
  }

  _clearObservedLimits(p, nowMs, { force = false } = {}) {
    const shouldClear = w => !w || w.source !== 'provider_signal'
      ? false
      : (force || (!!w.reset_at && (parseTime(w.reset_at) ?? Infinity) <= nowMs && w.reset_at !== null));
    for (const wid of Object.keys(p.windows || {})) {
      if (shouldClear(p.windows[wid])) delete p.windows[wid];
    }
    const group = p.group ? this.state.groups?.[p.group] : null;
    if (group) {
      for (const wid of Object.keys(group.windows || {})) {
        if (shouldClear(group.windows[wid])) {
          delete group.windows[wid];
          group.updated_at = iso(nowMs);
        }
      }
    }
  }

  _pruneExpiredReservations(nowMs) {
    let changed = false;
    for (const [rid, rec] of Object.entries(this.state.reservations || {})) {
      if (!rec || !Number.isFinite(rec.expiresAtMs) || rec.expiresAtMs > nowMs) continue;
      delete this.state.reservations[rid];
      changed = true;
      this.state.expired_reservations = (this.state.expired_reservations || 0) + 1;
      const p = this._provider(rec.provider);
      if (p) {
        if (rec.probe) {
          p.breaker.probe_in_flight = false;
          if (p.breaker.state === 'DEGRADED') {
            p.breaker.state = 'LIMITED';
            p.breaker.reason = 'probe_expired';
            p.breaker.last_error_code = 'probe_expired';
            const failures = Math.max(1, p.breaker.consecutive_failures || 1);
            p.breaker.probe_after_ms = nowMs + this._backoffMs(p.provider, failures);
            p.breaker.probe_after_at = iso(p.breaker.probe_after_ms);
          }
        }
        p.updated_at = iso(nowMs);
      }
    }
    return changed;
  }

  _refreshBreaker(p, nowMs) {
    const b = p.breaker;
    if (!b) return;
    // Fixed/sliding declared windows with reset_at elapsed return to fresh budget.
    for (const [wid, w] of Object.entries(p.windows || {})) {
      if (w && w.reset_at && w.counts && (w.kind === 'fixed_utc_daily' || w.kind === 'fixed_daily' || w.kind === 'rolling' || w.kind === 'monthly')) {
        const resetMs = parseTime(w.reset_at);
        if (resetMs !== null && nowMs >= resetMs) {
          if (w.kind === 'fixed_utc_daily') {
            w.day_key = utcDay(nowMs);
            w.reset_at = iso(nextUtcMidnight(nowMs));
          } else {
            w.reset_at = w.window_seconds ? iso(nowMs + w.window_seconds * 1000) : null;
          }
          w.used = 0;
          w.remaining = w.limit !== null && w.limit > 0 ? w.limit : null;
        }
      }
    }
    for (const g of Object.values(this.state.groups || {})) {
      for (const [wid, w] of Object.entries(g.windows || {})) {
        if (w && w.reset_at && w.counts) {
          const resetMs = parseTime(w.reset_at);
          if (resetMs !== null && nowMs >= resetMs) {
            if (w.kind === 'fixed_utc_daily') { w.day_key = utcDay(nowMs); w.reset_at = iso(nextUtcMidnight(nowMs)); }
            else { w.reset_at = w.window_seconds ? iso(nowMs + w.window_seconds * 1000) : null; }
            w.used = 0;
            w.remaining = w.limit !== null && w.limit > 0 ? w.limit : null;
          }
        }
      }
    }
    // A signal-derived window remains blocking until its declared reset passes. Unknown-reset
    // limits are cleared only when the bounded backoff allows a controlled probe.
    this._clearObservedLimits(p, nowMs);
    if (!b.auto_probe) return;
    if (b.state === 'LIMITED' || b.state === 'COOLDOWN') {
      if (b.next_eligible_at_ms && nowMs >= b.next_eligible_at_ms) {
        b.state = 'DEGRADED';
        b.reason = 'probe_available';
        b.probe_in_flight = false;
        b.next_eligible_at = null;
        b.next_eligible_at_ms = null;
        b.retry_after_seconds = 0;
        b.probe_after_at = iso(nowMs);
        b.probe_after_ms = nowMs;
        this._clearObservedLimits(p, nowMs, { force: true });
      } else if (!b.next_eligible_at_ms) {
        if (b.probe_after_ms === null || b.probe_after_ms === undefined) {
          const last = b.last_limited_at_ms ?? nowMs;
          b.probe_after_ms = last + (b.consecutive_failures > 0 ? this._backoffMs(p.provider, b.consecutive_failures) : 0);
          b.probe_after_at = iso(b.probe_after_ms);
        }
        if (nowMs >= b.probe_after_ms && !b.probe_in_flight) {
          b.state = 'DEGRADED';
          b.reason = 'probe_available';
          this._clearObservedLimits(p, nowMs, { force: true });
        }
      }
    }
  }

  _refreshAll(nowMs) {
    this._syncAuthority();
    this._refreshAllLocal(nowMs);
  }

  _refreshAllLocal(nowMs) {
    if (this._pruneExpiredReservations(nowMs)) this._persist();
    for (const id of this.providerOrder) {
      const p = this._provider(id);
      if (!p) continue;
      const dayKey = utcDay(nowMs);
      const ld = p.windows.local_daily;
      if (ld && ld.day_key !== dayKey) {
        ld.used = 0;
        ld.day_key = dayKey;
        ld.reset_at = iso(nextUtcMidnight(nowMs));
        ld.remaining = ld.limit !== null && ld.limit > 0 ? ld.limit : null;
      } else if (ld) {
        ld.reset_at = ld.reset_at || iso(nextUtcMidnight(nowMs));
      }
      const ls = p.windows.local_session;
      if (ls) {
        ls.limit = this.sessionLimit;
        if (ls.used === null) ls.used = 0;
        ls.remaining = this.sessionLimit > 0 ? Math.max(0, this.sessionLimit - ls.used) : null;
      }
      if (ld) {
        ld.limit = this.dailyLimit;
        if (ld.used === null) ld.used = 0;
        ld.remaining = this.dailyLimit > 0 ? Math.max(0, this.dailyLimit - ld.used) : null;
      }
      this._refreshBreaker(p, nowMs);
    }
  }

  _effectiveProvider(p, nowMs) {
    const guard = this._quotaGuardError();
    if (guard) {
      return {
        state: 'UNAVAILABLE',
        reason: guard.code,
        eligible: false,
        probe_ready: false,
        probe_selectable: false,
        auto_eligible: false,
        next_eligible_at: null,
        retry_after_seconds: null,
        reset_at: null,
        limited_window: null,
        probe_in_flight: false,
        probe_after_at: null,
        confidence: 'high',
        evidence: [{ at: iso(nowMs), source: 'authority', code: guard.code, evidence: guard.message, confidence: 'high' }],
        last_error_code: guard.code,
      };
    }
    const b = p.breaker;
    let state = b.state;
    let reason = b.reason || state.toLowerCase();
    let nextEligible = b.next_eligible_at || null;
    let retryAfter = Number.isFinite(b.retry_after_seconds) ? b.retry_after_seconds : null;
    let resetAt = null;
    let limitedWindow = null;
    let confidence = b.confidence || 'medium';
    let evidence = clone(b.evidence || []);
    let lastErrorCode = b.last_error_code || null;
    let resetKind = b.reset_kind || null;
    let remoteProbeAfter = null;

    if (b.state === 'DEGRADED' && b.probe_in_flight) reason = 'probe_in_flight';

    // Shared quota group windows are evaluated once per group and applied to every member.
    const group = this.state.groups[p.group];
    if (group) {
      for (const [wid, w] of Object.entries(group.windows || {})) {
        if (windowExhausted(w)) {
          const wReset = parseTime(w.next_eligible_at) || parseTime(w.reset_at);
          // Preserve a member's own more specific COOLDOWN/LIMITED/UNAVAILABLE/UNKNOWN reason;
          // healthy members inherit a group-level LIMITED state.
          if (state === 'AVAILABLE' || state === 'DEGRADED') {
            state = 'LIMITED';
            reason = `quota_group_exhausted:${wid}`;
          }
          limitedWindow = `quota_group:${wid}`;
          if (wReset !== null) {
            resetAt = iso(wReset);
            if (!nextEligible) nextEligible = iso(wReset);
            retryAfter = Math.max(0, Math.ceil((wReset - nowMs) / 1000));
          }
          break;
        }
      }
    }

    // Measured/dynamic provider web windows (skip local windows; local checked below).
    if (!limitedWindow) {
      for (const [wid, w] of Object.entries(p.windows || {})) {
        if (wid.startsWith('local_')) continue;
        if (windowExhausted(w)) {
          const wReset = parseTime(w.next_eligible_at) || parseTime(w.reset_at);
          if (state === 'AVAILABLE' || state === 'DEGRADED') reason = `window_exhausted:${wid}`;
          if (state !== 'LIMITED' && state !== 'COOLDOWN' && state !== 'UNAVAILABLE' && state !== 'UNKNOWN') state = 'LIMITED';
          if (state === 'AVAILABLE' || state === 'DEGRADED') state = 'LIMITED';
          limitedWindow = limitedWindow || wid;
          if (!nextEligible && wReset !== null) {
            nextEligible = iso(wReset);
            retryAfter = Math.max(0, Math.ceil((wReset - nowMs) / 1000));
            resetAt = iso(wReset);
          }
          break;
        }
      }
    }

    // Local sidecar admission budgets are distinct from provider web quotas.
    const ls = p.windows.local_session;
    const ld = p.windows.local_daily;
    if (ls && ls.limit > 0 && ls.remaining <= 0) {
      state = 'LIMITED';
      reason = 'local_session_limit';
      limitedWindow = 'local_session';
      nextEligible = null;
      retryAfter = null;
      resetAt = null;
    } else if (ld && ld.limit > 0 && ld.remaining <= 0) {
      state = 'LIMITED';
      reason = 'local_daily_limit';
      limitedWindow = 'local_daily';
      resetAt = ld.reset_at || iso(nextUtcMidnight(nowMs));
      nextEligible = resetAt;
      retryAfter = Math.max(0, Math.ceil((Date.parse(resetAt) - nowMs) / 1000));
    }
    let probeInFlight = !!b.probe_in_flight;
    // Cross-process authority overlay: quota signals and in-flight probes observed by any sidecar
    // in the same account/plan/group scope apply to every member. An elapsed cooldown/probe delay
    // only reaches DEGRADED (controlled single probe), never automatic AVAILABLE.
    const remote = this._remoteQuotaState(this._authorityScopeOf(p.provider), p.provider, nowMs);
    if (remote) {
      const rank = s => (s === 'UNAVAILABLE' ? 4 : (s === 'COOLDOWN' ? 3 : (s === 'LIMITED' ? 2 : (s === 'DEGRADED' ? 1 : (s === 'AVAILABLE' ? 0 : 1)))));
      const localBudget = reason === 'local_session_limit' || reason === 'local_daily_limit';
      const remoteRank = rank(remote.state);
      const localRank = rank(state);
      const apply = remoteRank > localRank || (remoteRank === localRank && remote.state !== 'AVAILABLE' && !localBudget);
      if (remoteRank > localRank && localBudget) {
        // A hard reset-bounded remote quota block is stricter than a local admission budget.
        state = remote.state;
        reason = remote.reason || reason;
        nextEligible = remote.next_eligible_at || nextEligible;
        retryAfter = Number.isFinite(remote.retry_after_seconds) ? remote.retry_after_seconds : retryAfter;
        resetAt = remote.reset_at || null;
        if (remoteProbeAfter === null && remote.probe_after_at) remoteProbeAfter = remote.probe_after_at;
        if (remote.last_error_code) lastErrorCode = remote.last_error_code;
        if (remote.reset_kind) resetKind = remote.reset_kind;
        if (remote.confidence) confidence = remote.confidence;
        if (Array.isArray(remote.evidence) && remote.evidence.length) evidence = remote.evidence;
      } else if (apply) {
        state = remote.state;
        reason = remote.reason || reason;
        nextEligible = remote.next_eligible_at || null;
        if (Number.isFinite(remote.retry_after_seconds)) {
          retryAfter = (localRank === remoteRank && Number.isFinite(retryAfter))
            ? Math.max(retryAfter, remote.retry_after_seconds)
            : remote.retry_after_seconds;
        } else if (remoteRank > localRank) {
          retryAfter = null;
        }
        resetAt = remote.reset_at || null;
        remoteProbeAfter = remote.probe_after_at || null;
        if (remote.last_error_code) lastErrorCode = remote.last_error_code;
        if (remote.reset_kind) resetKind = remote.reset_kind;
        if (remote.confidence) confidence = remote.confidence;
        if (Array.isArray(remote.evidence) && remote.evidence.length) evidence = remote.evidence;
      }
      if (remote.probe_in_flight) {
        probeInFlight = true;
        if (state === 'AVAILABLE' || state === 'DEGRADED') {
          state = 'DEGRADED';
          if (reason === 'eligible' || reason === 'probe_available') reason = 'probe_in_flight';
        }
      }
    }
    const probeReady = state === 'DEGRADED' && !probeInFlight;
    // Only a fully AVAILABLE provider is eligible for automatic selection/fallback. A DEGRADED
    // provider is eligible only as an explicit single controlled probe (probe_ready=true).
    const eligible = state === 'AVAILABLE';
    return {
      state,
      reason,
      eligible,
      probe_ready: probeReady,
      probe_selectable: probeReady,
      auto_eligible: eligible,
      next_eligible_at: nextEligible,
      retry_after_seconds: retryAfter,
      reset_at: resetAt,
      limited_window: limitedWindow,
      probe_in_flight: probeInFlight,
      probe_after_at: remoteProbeAfter || b.probe_after_at || null,
      confidence,
      evidence,
      reset_kind: resetKind,
      last_error_code: lastErrorCode,
    };
  }

  quotaSummary(provider) {
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const p = this._provider(provider);
    if (!p) return null;
    const ls = p.windows.local_session || {};
    const ld = p.windows.local_daily || {};
    const dayKey = utcDay(nowMs);
    const sessionUsed = Number.isFinite(ls.used) ? ls.used : 0;
    const dailyUsed = ld.day_key === dayKey && Number.isFinite(ld.used) ? ld.used : 0;
    return {
      session: {
        used: sessionUsed,
        limit: this.sessionLimit,
        remaining: this.sessionLimit > 0 ? Math.max(0, this.sessionLimit - sessionUsed) : null,
      },
      daily: {
        used: dailyUsed,
        limit: this.dailyLimit,
        remaining: this.dailyLimit > 0 ? Math.max(0, this.dailyLimit - dailyUsed) : null,
        dayKey,
      },
    };
  }

  localUsage(provider) {
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const p = this._provider(provider);
    if (!p) return { session: 0, daily: 0 };
    const ls = p.windows.local_session || {};
    const ld = p.windows.local_daily || {};
    const dayKey = utcDay(nowMs);
    return {
      session: Number.isFinite(ls.used) ? ls.used : 0,
      daily: ld.day_key === dayKey && Number.isFinite(ld.used) ? ld.used : 0,
    };
  }

  _quotaScore(p, nowMs) {
    let score = 1;
    let any = false;
    const candidates = [];
    for (const w of Object.values(p.windows || {})) if (isFiniteWindow(w)) candidates.push(w);
    const group = this.state.groups[p.group];
    if (group) for (const w of Object.values(group.windows || {})) if (isFiniteWindow(w)) candidates.push(w);
    for (const w of candidates) {
      if (!w.limit || w.limit <= 0) continue;
      const rem = Math.max(0, w.remaining ?? 0);
      const ratio = rem / w.limit;
      if (!any || ratio < score) score = ratio;
      any = true;
    }
    return any ? Number(score.toFixed(4)) : 1;
  }

  _scoreBreakdown(p) {
    const breakdown = [];
    for (const [wid, w] of Object.entries(p.windows || {})) {
      if (!isFiniteWindow(w)) continue;
      breakdown.push({ window: wid, remaining: w.remaining, limit: w.limit, ratio: Number((w.remaining / w.limit).toFixed(4)), reset_at: w.reset_at || null });
    }
    const group = this.state.groups[p.group];
    if (group) {
      for (const [wid, w] of Object.entries(group.windows || {})) {
        if (!isFiniteWindow(w)) continue;
        breakdown.push({ window: `quota_group:${wid}`, remaining: w.remaining, limit: w.limit, ratio: Number((w.remaining / w.limit).toFixed(4)), reset_at: w.reset_at || null });
      }
    }
    return breakdown;
  }

  _providerView(p, { advertised = true, connected = true, rank = null, generatedAt = null } = {}) {
    const nowMs = generatedAt ?? this._lastNowMs ?? this._nowMs();
    const eff = this._effectiveProvider(p, nowMs);
    const policy = this.policies[p.provider] || {};
    const windows = {};
    for (const [wid, w] of Object.entries(p.windows || {})) windows[wid] = copyWindow(w);
    const group = this.state.groups[p.group] || null;
    const sharedWindows = {};
    if (group) for (const [wid, w] of Object.entries(group.windows || {})) sharedWindows[wid] = copyWindow(w);

    let eligible = eff.eligible;
    let probeReady = eff.probe_ready;
    let state = eff.state;
    let reason = eff.reason;
    let nextEligible = eff.next_eligible_at;
    let retryAfter = eff.retry_after_seconds;
    if (!connected) {
      eligible = false;
      probeReady = false;
      reason = 'extension_unavailable';
      state = 'UNAVAILABLE';
      nextEligible = null;
      retryAfter = null;
    } else if (!advertised) {
      eligible = false;
      probeReady = false;
      if (reason === 'eligible' || reason === 'probe_available') reason = 'provider_not_advertised';
      if (state === 'AVAILABLE') state = 'UNAVAILABLE';
    }

    // Top-level primary remaining/limit/window: most constrained finite window (ratio, remaining).
    let primary = null;
    const allWins = [...Object.entries(windows).map(([wid, w]) => [wid, w]), ...Object.entries(sharedWindows).map(([wid, w]) => [`quota_group:${wid}`, w])];
    for (const [wid, w] of allWins) {
      if (!isFiniteWindow(w)) continue;
      const ratio = w.remaining / w.limit;
      if (!primary || ratio < primary.ratio || (ratio === primary.ratio && w.remaining < primary.remaining)) {
        primary = { window: wid, limit: w.limit, remaining: w.remaining, reset_at: w.reset_at || w.next_eligible_at || null, ratio };
      }
    }
    const view = {
      model: p.model,
      provider: p.provider,
      label: policy.label || p.provider,
      plan: p.plan,
      plan_confidence: p.plan_confidence,
      registered: true,
      registered_only: !!p.registered_only,
      in_catalog: this.catalogIds.has(p.provider) && !p.registered_only,
      advertised: !!advertised && !p.registered_only,
      state,
      eligible: !!eligible,
      auto_eligible: state === 'AVAILABLE' && !!eligible,
      probe_ready: !!probeReady,
      probe_selectable: !!(probeReady && advertised && !p.registered_only),
      selectable: !!(eligible && advertised && !p.registered_only),
      reason,
      wait_reason: eligible ? null : (probeReady ? 'probe_ready' : reason),
      reuse_at: nextEligible || (primary ? primary.reset_at : null) || null,
      reset_kind: eff.reset_kind || null,
      route_reason: eligible ? 'eligible' : (probeReady ? 'probe_ready' : reason),
      quota_group: p.group,
      quota_scope: p.quota_scope,
      account_ref: p.account_ref,
      authority_scope: this.providerScope?.[p.provider]?.id || null,
      authority_uncertain: this.providerScope?.[p.provider]?.uncertain === true,
      authority_in_flight: this._authorityScopeOf(p.provider) ? Object.keys(this._authorityScopeOf(p.provider).reservations || {}).length : null,
      capabilities: clone(p.capabilities),
      windows,
      shared_windows: sharedWindows,
      window: primary ? primary.window : null,
      limit: primary ? primary.limit : null,
      remaining: primary ? primary.remaining : null,
      reset_at: primary ? primary.reset_at : null,
      next_eligible_at: nextEligible,
      retry_after_seconds: retryAfter,
      probe_after_at: eff.probe_after_at,
      probe_in_flight: eff.probe_in_flight,
      last_error_code: eff.last_error_code,
      confidence: (eff.confidence || 'medium'),
      evidence: eff.evidence,
      sources: clone(p.sources || []),
      checked_at: p.checked_at,
      verification: p.verification,
      verification_note: p.verification_note,
      access_status: p.access_status || 'NOT_MEASURED',
      limitations: clone(p.limitations || []),
      cost: clone(p.cost || {}),
      updated_at: p.updated_at || null,
      last_seen: p.last_seen_at || null,
      last_success_at: p.last_success_at || null,
      quota_score: this._quotaScore(p, nowMs),
      score_breakdown: this._scoreBreakdown(p),
    };
    if (rank !== null) view.rank = rank;
    return view;
  }

  status({ supportedProviderIds = null, connected = true, now = null } = {}) {
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const supportedSet = Array.isArray(supportedProviderIds) ? new Set(supportedProviderIds) : null;
    const catalogIds = new Set(PROVIDERS.map(p => p.id));
    const models = [];
    const eligibleProviders = [];
    for (const id of this.providerOrder) {
      const p = this._provider(id);
      if (!p) continue;
      const isCatalog = catalogIds.has(id) && !p.registered_only;
      const advertised = connected && isCatalog && (supportedSet ? supportedSet.has(id) : true);
      const view = this._providerView(p, { advertised, connected, generatedAt: nowMs });
      models.push(view);
      if (view.eligible && view.advertised) eligibleProviders.push(view);
    }
    const stateOrder = view => view.state === 'AVAILABLE' ? 0 : (view.state === 'DEGRADED' ? 1 : 2);
    eligibleProviders.sort((a, b) => (stateOrder(a) - stateOrder(b)) || (b.quota_score - a.quota_score) || a.model.localeCompare(b.model));
    const rankByModel = new Map(eligibleProviders.map((m, i) => [m.model, i + 1]));
    for (const m of models) {
      if (rankByModel.has(m.model)) {
        m.rank = rankByModel.get(m.model);
        m.route_reason = m.rank === 1 ? 'eligible_highest_quota_score' : 'eligible';
      } else {
        m.rank = null;
      }
    }
    const summary = {
      total: models.length,
      advertised: 0,
      eligible: 0,
      auto_eligible: 0,
      probe_ready: 0,
      states: Object.fromEntries(QUOTA_STATES.map(s => [s, 0])),
      by_access_status: {},
      by_verification: {},
      registered_only: 0,
      limited: 0,
    };
    for (const m of models) {
      if (m.advertised) summary.advertised += 1;
      if (m.eligible) summary.eligible += 1;
      if (m.auto_eligible) summary.auto_eligible += 1;
      if (m.probe_ready) summary.probe_ready += 1;
      summary.states[m.state] = (summary.states[m.state] || 0) + 1;
      summary.by_access_status[m.access_status || 'NOT_MEASURED'] = (summary.by_access_status[m.access_status || 'NOT_MEASURED'] || 0) + 1;
      summary.by_verification[m.verification || 'NOT_MEASURED'] = (summary.by_verification[m.verification || 'NOT_MEASURED'] || 0) + 1;
      if (m.registered_only) summary.registered_only += 1;
      if (m.state === 'LIMITED' || m.state === 'COOLDOWN') summary.limited += 1;
    }
    const quota_groups = {};
    for (const [gid, g] of Object.entries(this.state.groups || {})) {
      const members = models.filter(m => m.quota_group === gid).map(m => m.provider);
      quota_groups[gid] = {
        id: gid,
        label: g.label,
        scope: g.scope,
        account_ref: g.account_ref,
        members,
        windows: Object.fromEntries(Object.entries(g.windows || {}).map(([wid, w]) => [wid, copyWindow(w)])),
        sources: clone(g.sources || []),
        updated_at: g.updated_at || null,
      };
    }
    return {
      schema: QUOTA_STATE_SCHEMA,
      schema_version: QUOTA_STATE_VERSION,
      generated_at: iso(nowMs),
      connected: !!connected,
      state_file: this.persist ? path.basename(this.stateFile) : null,
      persistence: this.persist ? 'atomic_json_file' : 'memory_only',
      recovered_reservations: this.state.recovered_reservations || 0,
      state_corrupt: !!this.stateLoadError,
      ...(this.stateLoadError ? { state_corrupt_reason: this.stateLoadError } : {}),
      device: { device_id: this.deviceId, payment_scope: this.paymentScope },
      authority: this.authority && this.authority.enabled ? this.authority.scopeSummary() : { mode: 'local', enabled: false },
      summary,
      quota_groups,
      models,
      routing: {
        eligible_order: eligibleProviders.map(m => ({ rank: m.rank, model: m.model, provider: m.provider, quota_score: m.quota_score, state: m.state })),
        probe_candidates: models.filter(m => m.probe_ready).map(m => ({ model: m.model, provider: m.provider, state: m.state, reason: m.reason, probe_after_at: m.probe_after_at })),
        selection_hint: 'Prefer eligible=true (state AVAILABLE) models with highest quota_score; DEGRADED probe_ready models are explicit single-probe candidates only; honor capability requirements and retry_after/next_eligible_at.',
      },
    };
  }

  providerView(provider, { supportedProviderIds = null, connected = true } = {}) {
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const p = this._provider(provider);
    if (!p) return null;
    const supportedSet = Array.isArray(supportedProviderIds) ? new Set(supportedProviderIds) : null;
    const isCatalog = this.catalogIds.has(provider) && !p.registered_only;
    const advertised = connected && isCatalog && (supportedSet ? supportedSet.has(provider) : true);
    return this._providerView(p, { advertised, connected, generatedAt: nowMs });
  }

  resolveProviderRef(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    const trimmed = ref.trim();
    if (!trimmed) return null;
    if (this._provider(trimmed)) return trimmed;
    for (const id of this.providerOrder) {
      if (this.policies[id]?.model === trimmed) return id;
    }
    if (trimmed.startsWith('nex-web/')) {
      const id = trimmed.slice('nex-web/'.length);
      if (this._provider(id)) return id;
    }
    return null;
  }

  providerViewByIdOrModel(ref, opts = {}) {
    const id = this.resolveProviderRef(ref);
    return id ? { provider: id, view: this.providerView(id, opts) } : null;
  }

  _throwIneligible(httpView) {
    if (httpView.reason === 'local_session_limit' || httpView.reason === 'local_daily_limit') {
      const p = this._provider(httpView.provider);
      const scope = httpView.reason === 'local_daily_limit' ? 'daily' : 'session';
      const w = p ? p.windows[httpView.reason === 'local_daily_limit' ? 'local_daily' : 'local_session'] : null;
      throw new HttpError(429, 'provider_limit_reached', `provider ${httpView.provider} reached its ${scope} task limit`, {
        provider: httpView.provider,
        scope,
        limit: w ? w.limit : null,
        used: w ? w.used : null,
        state: httpView.state,
        reason: httpView.reason,
        eligible: false,
        next_eligible_at: httpView.next_eligible_at,
        retry_after_seconds: httpView.retry_after_seconds,
        quota_group: httpView.quota_group,
        limit_reached: true,
        local_budget: true,
        quota: false,
        failover_safe: false,
        failure_category: 'local_budget',
      });
    }
    if (httpView.reason === 'quota_group_exhausted' || httpView.state === 'LIMITED' || httpView.state === 'COOLDOWN' || httpView.state === 'DEGRADED') {
      throw new HttpError(429, 'provider_limit_reached', `provider ${httpView.provider} is quota-limited: ${httpView.reason}`, {
        provider: httpView.provider,
        state: httpView.state,
        reason: httpView.reason,
        eligible: false,
        next_eligible_at: httpView.next_eligible_at,
        retry_after_seconds: httpView.retry_after_seconds,
        quota_group: httpView.quota_group,
        window: httpView.window,
        limit: httpView.limit,
        remaining: httpView.remaining,
        reset_at: httpView.reset_at,
        limit_reached: true,
        local_budget: false,
        quota: true,
        failover_safe: true,
        failure_category: 'quota',
      });
    }
    throw new HttpError(503, 'provider_unavailable', `provider ${httpView.provider} is unavailable: ${httpView.reason}`, {
      provider: httpView.provider,
      state: httpView.state,
      reason: httpView.reason,
      eligible: false,
      next_eligible_at: httpView.next_eligible_at,
      retry_after_seconds: httpView.retry_after_seconds,
      quota_group: httpView.quota_group,
      limit_reached: false,
      local_budget: false,
      quota: false,
      failover_safe: false,
      failure_category: 'unavailable',
    });
  }

  reserve({ provider, requestId = null, now = null, ttlMs = null } = {}) {
    if (this.authority && this.authority.enabled) {
      return this._reserveWithAuthority({ provider, requestId, now, ttlMs });
    }
    return this._reserveLocal({ provider, requestId, now, ttlMs });
  }

  _reserveWithAuthority({ provider, requestId = null, now = null, ttlMs = null } = {}) {
    const guard = this._quotaGuardError();
    if (guard) throw guard;
    const nowMs = this._nowMs();
    const p = this._provider(provider);
    if (!p) throw new HttpError(400, 'unknown_provider', 'unknown provider for quota reservation');
    const reqId = typeof requestId === 'string' && requestId ? requestId.slice(0, 160) : null;
    const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 1000 ? Number(ttlMs) : this.reservationTtlMs;
    let outcome;
    try {
      outcome = this.authority.transaction((doc, logicalNow) => {
        const txNow = Number.isFinite(logicalNow) ? logicalNow : nowMs;
        this._refreshAuthorityDoc(doc, txNow);
        this._refreshAllLocal(txNow);
        const scopeDef = this.providerScope ? this.providerScope[provider] : null;
        const scope = scopeDef ? doc.scopes[scopeDef.id] : null;
        if (!scope) {
          throw new HttpError(503, 'quota_authority_corrupt', 'quota authority scope missing for provider', {
            reason: 'authority_scope_missing', quota: false, failover_safe: false,
          });
        }
        if (reqId) {
          for (const sc of Object.values(doc.scopes || {})) {
            for (const rec of Object.values(sc.reservations || {})) {
              if (!rec || rec.requestId !== reqId || !(rec.expiresAtMs > txNow)) continue;
              if (rec.provider !== provider) {
                throw new HttpError(409, 'reservation_conflict', 'request id is already reserved for another provider', {
                  provider, existing_provider: rec.provider, request_id: reqId, authority_scope: sc.id,
                });
              }
              return { kind: 'idempotent', rec };
            }
          }
        }
        const view = this._providerView(p, { advertised: true, connected: true, generatedAt: txNow });
        if (!view.eligible && !view.probe_ready) this._throwIneligible(view);
        // Scope windows are authoritative across processes; re-check all counted finite windows.
        for (const [wid, w] of Object.entries(scope.windows || {})) {
          if (w && w.counts && w.limit > 0 && windowExhausted(w)) {
            const resetMs = parseTime(w.reset_at || w.next_eligible_at);
            throw new HttpError(429, 'provider_limit_reached', `shared quota scope ${scope.id} window ${wid} is exhausted`, {
              provider, scope: wid, quota_group: p.group, authority_scope: scope.id, window: `quota_group:${wid}`,
              next_eligible_at: w.reset_at || w.next_eligible_at || null,
              retry_after_seconds: resetMs !== null ? Math.max(0, Math.ceil((resetMs - txNow) / 1000)) : null,
              limit_reached: true, local_budget: false, quota: true, failover_safe: true,
              failure_category: 'quota', eligible: false, state: 'LIMITED', reason: `quota_group_exhausted:${wid}`,
            });
          }
        }
        const activeReservations = Object.values(scope.reservations || {}).filter(r => r && r.expiresAtMs > txNow);
        if (scope.uncertain && activeReservations.length >= 1) {
          // Account identity is unknown: apply a conservative single shared in-flight boundary.
          throw new HttpError(429, 'provider_limit_reached', `account identity is uncertain for ${provider}; single shared in-flight limit applied`, {
            provider, quota_group: p.group, authority_scope: scope.id, reason: 'uncertain_account_single_inflight',
            window: 'authority_uncertain_account', limit: 1, used: activeReservations.length,
            next_eligible_at: null, retry_after_seconds: null,
            limit_reached: true, local_budget: false, quota: true, failover_safe: false,
            failure_category: 'quota', eligible: false, state: 'LIMITED',
          });
        }
        const probe = !!view.probe_ready;
        if (probe) {
          const activeProbe = scope.probes ? scope.probes[provider] : null;
          if (activeProbe && activeProbe.expiresAtMs > txNow) {
            throw new HttpError(429, 'provider_limit_reached', `controlled probe already in flight for ${provider}`, {
              provider, quota_group: p.group, authority_scope: scope.id, reason: 'probe_in_flight',
              window: `probe:${provider}`, next_eligible_at: view.probe_after_at || null,
              limit_reached: true, local_budget: false, quota: true, failover_safe: false,
              failure_category: 'quota', eligible: false, state: 'DEGRADED',
            });
          }
        }
        const increment = w => {
          if (!w || !w.counts) return;
          if (w.used === null || w.used === undefined) w.used = 0;
          w.used += 1;
          if (w.limit !== null && w.limit > 0) w.remaining = Math.max(0, w.limit - w.used);
        };
        for (const w of Object.values(scope.windows || {})) increment(w);
        const id = reqId ? `res_${crypto.createHash('sha256').update(reqId).digest('hex').slice(0, 24)}` : `res_${crypto.randomUUID()}`;
        const rec = {
          id, provider, group: p.group, requestId: reqId, probe, status: 'reserved',
          createdAt: iso(txNow), createdAtMs: txNow, expiresAt: iso(txNow + ttl), expiresAtMs: txNow + ttl,
          authority_scope: scope.id, device_id: this.deviceId, payment_scope: this.paymentScope,
        };
        scope.reservations[id] = {
          id, provider, group: p.group, requestId: reqId, probe, status: 'reserved',
          createdAtMs: txNow, expiresAtMs: txNow + ttl, ownerPid: process.pid, ownerInstance: this.instanceId,
          device_id: this.deviceId, payment_scope: this.paymentScope,
        };
        if (probe) scope.probes[provider] = { reservationId: id, expiresAtMs: txNow + ttl, ownerInstance: this.instanceId };
        // Device observations are audit metadata only (same account across devices = one scope).
        scope.devices = scope.devices && typeof scope.devices === 'object' ? scope.devices : {};
        const prevDevice = scope.devices[this.deviceId] || { device_id: this.deviceId, payment_scopes: [], first_seen_at: iso(txNow) };
        const scopes = new Set(Array.isArray(prevDevice.payment_scopes) ? prevDevice.payment_scopes : []);
        if (this.paymentScope) scopes.add(this.paymentScope);
        scope.devices[this.deviceId] = {
          ...prevDevice,
          device_id: this.deviceId,
          payment_scopes: [...scopes].slice(0, 8),
          last_payment_scope: this.paymentScope || prevDevice.last_payment_scope || null,
          last_provider: provider,
          last_seen_at: iso(txNow),
        };
        scope.updated_at = iso(txNow);
        return { kind: 'reserved', rec };
      });
    } catch (e) {
      throw this._authorityErrorToHttp(e);
    }
    if (outcome.kind === 'idempotent') return { ...outcome.rec, idempotent: true };
    const rec = outcome.rec;
    // Provider-specific mirrored windows/counters; shared account/group windows come exclusively
    // from the authority document and are not double-counted locally.
    const incrementLocal = w => {
      if (!w || !w.counts) return;
      if (w.used === null || w.used === undefined) w.used = 0;
      if (w.limit !== null && w.limit > 0 && w.used >= w.limit) {
        throw new HttpError(429, 'provider_limit_reached', `provider ${provider} window exhausted`, {
          provider, limit: w.limit, used: w.used, limit_reached: true, local_budget: false, quota: true, failover_safe: true, failure_category: 'quota',
        });
      }
      w.used += 1;
      if (w.limit !== null && w.limit > 0) w.remaining = Math.max(0, w.limit - w.used);
    };
    try {
      for (const w of Object.values(p.windows || {})) incrementLocal(w);
    } catch (e) {
      // Provider-local finite window rejected the reservation after the authority accepted it:
      // compensate the authority reservation/usage so the failed attempt does not consume quota.
      try {
        this.authority.transaction(doc => {
          for (const sc of Object.values(doc.scopes || {})) {
            if (sc.reservations && sc.reservations[rec.id]) {
              delete sc.reservations[rec.id];
              if (sc.probes && sc.probes[provider]?.reservationId === rec.id) delete sc.probes[provider];
              for (const aw of Object.values(sc.windows || {})) {
                if (!aw || !aw.counts) continue;
                if (aw.used === null || aw.used === undefined) aw.used = 0;
                aw.used = Math.max(0, aw.used - 1);
                if (aw.limit !== null && aw.limit > 0) aw.remaining = Math.max(0, aw.limit - aw.used);
              }
              sc.updated_at = iso(this._nowMs());
            }
          }
        });
      } catch (ce) {
        try { this.logger?.info?.('authority compensate failed', { error: String(ce?.code || 'error') }); } catch {}
      }
      throw e;
    }
    if (rec.probe) p.breaker.probe_in_flight = true;
    p.last_seen_at = iso(nowMs);
    p.updated_at = iso(nowMs);
    this.state.reservations[rec.id] = rec;
    this._persist();
    return { ...rec };
  }

  _refreshAuthorityDoc(doc, nowMs) {
    for (const sc of Object.values(doc.scopes || {})) refreshScopeWindows(sc, nowMs);
    this._applyAuthorityDoc(doc);
  }

  _pushScopeEvidence(scope, entry) {
    scope.signal = scope.signal || null;
    const list = scope.signal && Array.isArray(scope.signal.evidence) ? scope.signal.evidence : [];
    list.push(entry);
    if (list.length > 10) list.splice(0, list.length - 10);
    if (scope.signal) scope.signal.evidence = list;
  }

  _authorityBackoff(provider, failures) {
    const n = Math.max(1, Math.floor(failures || 1));
    const base = Math.min(this.probeMaxMs, this.probeBaseMs * Math.pow(2, Math.min(n - 1, 10)));
    const jitter = Math.floor(base * 0.2 * ((stableHash(`${provider}:${n}`) % 100) / 100));
    return Math.min(this.probeMaxMs, base + jitter);
  }

  _recordAuthoritySignal(scope, provider, info, nowMs, { probeWas = false } = {}) {
    const failures = (Number(scope.signal?.consecutive_failures) || 0) + 1;
    const resetMs = parseTime(info.reset_at);
    const retrySec = Number.isFinite(info.retry_after_seconds) ? Math.max(0, info.retry_after_seconds) : null;
    const nextMs = resetMs !== null ? resetMs : (retrySec !== null ? nowMs + retrySec * 1000 : null);
    const probeAfterMs = nextMs !== null ? nextMs : nowMs + this._authorityBackoff(provider, failures);
    const state = nextMs !== null ? 'COOLDOWN' : 'LIMITED';
    const reason = info.reason || info.code || 'quota_limited';
    const confidence = info.confidence && info.confidence !== 'unknown' ? info.confidence : 'medium';
    const entry = {
      at: iso(nowMs), source: 'provider_signal', code: info.code || reason,
      evidence: info.evidence || reason, confidence,
      ...(retrySec !== null ? { retry_after_seconds: retrySec } : {}),
      ...(nextMs !== null ? { reset_at: iso(nextMs) } : {}),
    };
    const priorEvidence = Array.isArray(scope.signal?.evidence) ? scope.signal.evidence.slice(-9) : [];
    priorEvidence.push(entry);
    scope.signal = {
      state,
      reason,
      last_error_code: info.code || reason,
      provider,
      shared: true,
      observed_at: iso(nowMs),
      observed_at_ms: nowMs,
      next_eligible_at: nextMs !== null ? iso(nextMs) : null,
      next_eligible_at_ms: nextMs,
      retry_after_seconds: retrySec !== null ? retrySec : (nextMs !== null ? Math.max(0, Math.ceil((nextMs - nowMs) / 1000)) : null),
      probe_after_at: iso(probeAfterMs),
      probe_after_ms: probeAfterMs,
      consecutive_failures: failures,
      probe_attempts: (scope.signal?.probe_attempts || 0) + (probeWas ? 1 : 0),
      confidence,
      reset_kind: info.reset_kind || null,
      evidence: priorEvidence,
    };
    if (scope.probe_backoff) delete scope.probe_backoff[provider];
  }

  _recordAuthorityProbeFailure(scope, provider, info, nowMs) {
    const prevFailures = Number(scope.signal?.consecutive_failures) || 1;
    const failures = prevFailures + 1;
    const backoff = this._authorityBackoff(provider, failures);
    scope.probe_backoff = scope.probe_backoff && typeof scope.probe_backoff === 'object' ? scope.probe_backoff : {};
    scope.probe_backoff[provider] = {
      untilMs: nowMs + backoff,
      reason: `probe_failed:${info.code || 'error'}`,
      code: info.code || 'probe_failed',
      failures,
      confidence: info.confidence || 'medium',
    };
  }

  _releaseAuthority(reservationId, rec, classification, { refund = false, sent = false, nowMs = this._nowMs() } = {}) {
    try {
      this.authority.transaction((doc, logicalNow) => {
        const txNow = Number.isFinite(logicalNow) ? logicalNow : nowMs;
        let foundScope = null;
        let foundRec = null;
        for (const sc of Object.values(doc.scopes || {})) {
          if (sc.reservations && sc.reservations[reservationId]) {
            foundScope = sc;
            foundRec = sc.reservations[reservationId];
            break;
          }
        }
        const scopeDef = this.providerScope ? this.providerScope[rec.provider] : null;
        const scope = foundScope || (scopeDef ? doc.scopes[scopeDef.id] : null);
        if (!scope) return;
        if (foundRec) {
          delete scope.reservations[reservationId];
          if (foundRec.probe && scope.probes && scope.probes[foundRec.provider]?.reservationId === reservationId) {
            delete scope.probes[foundRec.provider];
          }
        } else if (scope.probes && scope.probes[rec.provider]?.reservationId === reservationId) {
          delete scope.probes[rec.provider];
        }
        if (refund) {
          for (const w of Object.values(scope.windows || {})) {
            if (!w || !w.counts) continue;
            if (w.used === null || w.used === undefined) w.used = 0;
            w.used = Math.max(0, w.used - 1);
            if (w.limit !== null && w.limit > 0) w.remaining = Math.max(0, w.limit - w.used);
          }
        }
        if (classification) {
          if (classification.category === 'quota') {
            this._recordAuthoritySignal(scope, rec.provider, classification, txNow, { probeWas: !!rec.probe });
          } else if (classification.state === 'UNAVAILABLE') {
            scope.signal = {
              state: 'UNAVAILABLE',
              reason: classification.reason || classification.code || 'provider_unavailable',
              last_error_code: classification.code || classification.reason || 'provider_unavailable',
              provider: rec.provider,
              shared: true,
              observed_at: iso(txNow),
              observed_at_ms: txNow,
              next_eligible_at: classification.reset_at || null,
              next_eligible_at_ms: parseTime(classification.reset_at),
              retry_after_seconds: Number.isFinite(classification.retry_after_seconds) ? classification.retry_after_seconds : null,
              probe_after_at: null,
              probe_after_ms: null,
              consecutive_failures: (scope.signal?.consecutive_failures || 0) + 1,
              probe_attempts: scope.signal?.probe_attempts || 0,
              confidence: classification.confidence && classification.confidence !== 'unknown' ? classification.confidence : 'medium',
              evidence: [...(Array.isArray(scope.signal?.evidence) ? scope.signal.evidence.slice(-9) : []), {
                at: iso(txNow), source: 'provider_signal', code: classification.code || 'unavailable',
                evidence: classification.evidence || classification.message || classification.code || 'provider unavailable',
                confidence: classification.confidence || 'medium',
              }],
            };
          } else if (rec.probe) {
            this._recordAuthorityProbeFailure(scope, rec.provider, classification, txNow);
          }
        } else if (rec.probe) {
          this._recordAuthorityProbeFailure(scope, rec.provider, { code: 'probe_incomplete', reason: 'probe_incomplete' }, txNow);
        }
        scope.updated_at = iso(txNow);
      });
    } catch (e) {
      try { this.logger?.info?.('authority release failed', { provider: rec.provider, error: String(e?.code || 'error') }); } catch {}
    }
  }

  _reserveLocal({ provider, requestId = null, now = null, ttlMs = null } = {}) {
    const guard = this._quotaGuardError();
    if (guard) throw guard;
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const p = this._provider(provider);
    if (!p) throw new HttpError(400, 'unknown_provider', 'unknown provider for quota reservation');
    const reqId = typeof requestId === 'string' && requestId ? requestId.slice(0, 160) : null;
    if (reqId) {
      for (const rec of Object.values(this.state.reservations || {})) {
        if (rec && rec.requestId === reqId && rec.status === 'reserved') {
          if (rec.provider !== provider) {
            throw new HttpError(409, 'reservation_conflict', 'request id is already reserved for another provider', {
              provider,
              existing_provider: rec.provider,
              request_id: reqId,
            });
          }
          return { ...rec, idempotent: true };
        }
      }
    }
    const view = this._providerView(p, { advertised: true, connected: true, generatedAt: nowMs });
    if (!view.eligible && !view.probe_ready) this._throwIneligible(view);

    // Check all finite windows (provider + shared group) before mutating anything.
    for (const [wid, w] of Object.entries(p.windows)) {
      if (w && w.counts && w.limit > 0 && windowExhausted(w)) {
        throw new HttpError(429, 'provider_limit_reached', `provider ${provider} window ${wid} is exhausted`, {
          provider,
          scope: wid,
          limit: w.limit,
          used: w.used,
          state: 'LIMITED',
          eligible: false,
          reason: `window_exhausted:${wid}`,
          window: wid,
          next_eligible_at: w.reset_at || w.next_eligible_at || null,
          retry_after_seconds: Math.max(0, Math.ceil(((parseTime(w.reset_at || w.next_eligible_at) ?? nowMs) - nowMs) / 1000)),
          limit_reached: true,
          local_budget: false,
          quota: true,
          failover_safe: true,
          failure_category: 'quota',
        });
      }
    }
    const group = this.state.groups[p.group];
    if (group) {
      for (const [wid, w] of Object.entries(group.windows || {})) {
        if (w && w.counts && w.limit > 0 && windowExhausted(w)) {
          const resetMs = parseTime(w.reset_at || w.next_eligible_at);
          throw new HttpError(429, 'provider_limit_reached', `quota group ${p.group} window ${wid} is exhausted`, {
            provider,
            state: 'LIMITED',
            eligible: false,
            reason: `quota_group_exhausted:${wid}`,
            quota_group: p.group,
            window: `quota_group:${wid}`,
            next_eligible_at: w.reset_at || w.next_eligible_at || null,
            retry_after_seconds: resetMs !== null ? Math.max(0, Math.ceil((resetMs - nowMs) / 1000)) : null,
            limit_reached: true,
            local_budget: false,
            quota: true,
            failover_safe: true,
            failure_category: 'quota',
          });
        }
      }
    }

    const probe = !!view.probe_ready;
    const increment = w => {
      if (!w || !w.counts) return;
      if (w.used === null || w.used === undefined) w.used = 0;
      w.used += 1;
      if (w.limit !== null && w.limit > 0) w.remaining = Math.max(0, w.limit - w.used);
    };
    for (const w of Object.values(p.windows)) increment(w);
    if (group) for (const w of Object.values(group.windows || {})) increment(w);
    if (probe) p.breaker.probe_in_flight = true;

    const id = reqId ? `res_${crypto.createHash('sha256').update(reqId).digest('hex').slice(0, 24)}` : `res_${crypto.randomUUID()}`;
    const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 1000 ? Number(ttlMs) : this.reservationTtlMs;
    const rec = {
      id,
      provider,
      group: p.group,
      requestId: reqId,
      probe,
      status: 'reserved',
      createdAt: iso(nowMs),
      createdAtMs: nowMs,
      expiresAt: iso(nowMs + ttl),
      expiresAtMs: nowMs + ttl,
    };
    this.state.reservations[id] = rec;
    p.last_seen_at = iso(nowMs);
    p.updated_at = iso(nowMs);
    this._persist();
    return { ...rec };
  }

  _adjustUsageForReservation(rec, direction) {
    const p = this._provider(rec.provider);
    if (!p) return;
    const adjust = w => {
      if (!w || !w.counts) return;
      if (w.used === null || w.used === undefined) w.used = 0;
      w.used = Math.max(0, w.used + direction);
      if (w.limit !== null && w.limit > 0) w.remaining = Math.max(0, w.limit - w.used);
    };
    for (const w of Object.values(p.windows)) adjust(w);
    const group = this.state.groups[p.group];
    if (group) for (const w of Object.values(group.windows || {})) adjust(w);
  }

  commit(reservationId, { now = null } = {}) {
    const nowMs = this._nowMs();
    const rec = this.state.reservations[reservationId];
    if (!rec) return { committed: false };
    delete this.state.reservations[reservationId];
    const p = this._provider(rec.provider);
    if (p) {
      if (rec.probe) {
        p.breaker.state = 'AVAILABLE';
        p.breaker.reason = 'probe_succeeded';
        p.breaker.probe_in_flight = false;
        p.breaker.next_eligible_at = null;
        p.breaker.next_eligible_at_ms = null;
        p.breaker.retry_after_seconds = null;
        p.breaker.probe_after_at = null;
        p.breaker.probe_after_ms = null;
        p.breaker.consecutive_failures = 0;
        p.breaker.probe_attempts = 0;
        p.breaker.last_error_code = null;
        p.breaker.confidence = 'high';
        for (const wid of Object.keys(p.windows)) {
          if (wid === 'observed_limit' || wid.startsWith('observed_')) delete p.windows[wid];
        }
        const group = this.state.groups[p.group];
        if (group) {
          for (const wid of Object.keys(group.windows || {})) {
            const w = group.windows[wid];
            if (w && w.source === 'provider_signal') delete group.windows[wid];
          }
          group.updated_at = iso(nowMs);
        }
        this._pushEvidence(p, { at: iso(nowMs), source: 'runtime', code: 'probe_succeeded', evidence: 'controlled probe succeeded; circuit closed', confidence: 'high' });
      }
      p.last_seen_at = iso(nowMs);
      p.last_success_at = iso(nowMs);
      p.updated_at = iso(nowMs);
      p.breaker.confidence = p.breaker.confidence === 'unknown' ? 'medium' : p.breaker.confidence;
    }
    this._persist();
    if (this.authority && this.authority.enabled) {
      try {
        this.authority.transaction((doc, logicalNow) => {
          const txNow = Number.isFinite(logicalNow) ? logicalNow : this._nowMs();
          for (const scope of Object.values(doc.scopes || {})) {
            const arec = scope.reservations ? scope.reservations[reservationId] : null;
            if (!arec) continue;
            delete scope.reservations[reservationId];
            if (arec.probe) {
              if (scope.probes && scope.probes[arec.provider]?.reservationId === reservationId) delete scope.probes[arec.provider];
              // A successful controlled probe closes the shared circuit for the whole scope.
              scope.signal = null;
              if (scope.probe_backoff) delete scope.probe_backoff[arec.provider];
              for (const wid of Object.keys(scope.windows || {})) {
                if (wid === 'observed_limit' || wid.startsWith('observed_')) delete scope.windows[wid];
              }
            }
            scope.updated_at = iso(txNow);
          }
        });
      } catch (e) {
        try { this.logger?.info?.('authority commit failed', { provider: rec.provider, error: String(e?.code || 'error') }); } catch {}
      }
    }
    return { committed: true, provider: rec.provider, probe: !!rec.probe };
  }

  _recordSignal(p, info, nowMs, { probeWas = false } = {}) {
    const b = p.breaker;
    if (info.category === 'quota') {
      const failures = (b.consecutive_failures || 0) + 1;
      const resetMs = parseTime(info.reset_at);
      let nextMs = null;
      if (resetMs !== null) nextMs = resetMs;
      else if (Number.isFinite(info.retry_after_seconds)) nextMs = nowMs + info.retry_after_seconds * 1000;
      const state = nextMs !== null ? 'COOLDOWN' : 'LIMITED';
      b.state = state;
      b.reason = info.reason || info.code || 'quota_limited';
      b.last_error_code = info.reason || info.code || 'quota_limited';
      b.reset_kind = info.reset_kind || null;
      b.consecutive_failures = failures;
      if (probeWas) b.probe_attempts = (b.probe_attempts || 0) + 1;
      b.last_limited_at = iso(nowMs);
      b.last_limited_at_ms = nowMs;
      b.retry_after_seconds = Number.isFinite(info.retry_after_seconds) ? info.retry_after_seconds : (nextMs !== null ? Math.max(0, Math.ceil((nextMs - nowMs) / 1000)) : null);
      b.next_eligible_at_ms = nextMs;
      b.next_eligible_at = iso(nextMs);
      b.probe_in_flight = false;
      b.confidence = info.confidence && info.confidence !== 'unknown' ? info.confidence : 'medium';
      if (b.auto_probe && nextMs === null) {
        b.probe_after_ms = nowMs + this._backoffMs(p.provider, failures);
        b.probe_after_at = iso(b.probe_after_ms);
      } else if (b.auto_probe && nextMs !== null) {
        b.probe_after_ms = nextMs;
        b.probe_after_at = iso(nextMs);
      }
      const scope = info.shared || info.scope === 'quota_group' || info.scope === 'shared' ? 'quota_group' : (info.scope || 'provider');
      const evidenceLabel = info.evidence || info.reason || info.code;
      const observed = {
        kind: 'provider_rate_limit',
        scope,
        limit: null,
        used: null,
        remaining: 0,
        reset_at: iso(nextMs),
        next_eligible_at: iso(nextMs),
        window_seconds: null,
        counts: false,
        confidence: b.confidence,
        evidence: `${info.reason || info.code}: ${evidenceLabel}`,
        source: 'provider_signal',
        observed_at: iso(nowMs),
      };
      if (scope === 'quota_group') {
        const group = this.state.groups[p.group];
        if (group) {
          group.windows.observed_shared_limit = observed;
          group.updated_at = iso(nowMs);
        }
      } else {
        p.windows.observed_limit = observed;
      }
      this._pushEvidence(p, {
        at: iso(nowMs), source: 'provider_signal', code: info.reason || info.code,
        evidence: evidenceLabel, confidence: b.confidence,
        retry_after_seconds: b.retry_after_seconds, reset_at: b.next_eligible_at,
      });
      return;
    }
    if (info.state === 'UNAVAILABLE') {
      b.state = 'UNAVAILABLE';
      b.reason = info.reason || info.code || 'provider_unavailable';
      b.last_error_code = info.reason || info.code;
      b.next_eligible_at = info.reset_at || null;
      b.next_eligible_at_ms = parseTime(info.reset_at);
      b.retry_after_seconds = Number.isFinite(info.retry_after_seconds) ? info.retry_after_seconds : null;
      b.probe_in_flight = false;
      b.auto_probe = false;
      b.confidence = info.confidence && info.confidence !== 'unknown' ? info.confidence : 'medium';
      this._pushEvidence(p, { at: iso(nowMs), source: 'provider_signal', code: info.code, evidence: info.evidence || info.message || info.code, confidence: b.confidence });
      return;
    }
    if (probeWas) {
      // Non-quota probe failure: keep circuit open with backoff, do not mark quota-limited.
      const failures = (b.consecutive_failures || 1) + 1;
      b.consecutive_failures = failures;
      b.probe_attempts = (b.probe_attempts || 0) + 1;
      b.probe_in_flight = false;
      if (b.state === 'DEGRADED') b.state = 'LIMITED';
      b.reason = `probe_failed:${info.code || 'error'}`;
      b.last_error_code = info.code || 'error';
      if (!b.next_eligible_at_ms) {
        b.probe_after_ms = nowMs + this._backoffMs(p.provider, failures);
        b.probe_after_at = iso(b.probe_after_ms);
      }
      this._pushEvidence(p, { at: iso(nowMs), source: 'runtime', code: info.code || 'probe_failed', evidence: 'controlled probe failed; circuit kept open', confidence: 'medium' });
    }
  }

  release(reservationId, { refund = false, error = null, sent = false, code = null, now = null } = {}) {
    const nowMs = this._nowMs();
    const rec = this.state.reservations[reservationId];
    if (!rec) return { released: false };
    delete this.state.reservations[reservationId];
    if (refund) this._adjustUsageForReservation(rec, -1);
    const p = this._provider(rec.provider);
    let classification = null;
    if (p) {
      if (rec.probe) p.breaker.probe_in_flight = false;
      if (error) {
        classification = classifyError(error, nowMs);
        if (code && !classification.code) classification.code = code;
        if (sent) classification.sent = true;
        if (classification.quota && classification.sent) classification.failoverSafe = false;
        p.last_error = {
          at: iso(nowMs),
          code: classification.code,
          category: classification.category,
          reason: classification.reason || null,
          reset_kind: classification.reset_kind || null,
          uncertain: classification.uncertain || !!sent,
          sent: !!(classification.sent || sent),
          refunded: !!refund,
          ...(Number.isFinite(classification.retry_after_seconds) ? { retry_after_seconds: classification.retry_after_seconds } : {}),
          ...(classification.reset_at ? { reset_at: classification.reset_at } : {}),
        };
        if (classification.category === 'quota') {
          const wasProbe = !!rec.probe;
          this._recordSignal(p, classification, nowMs, { probeWas: wasProbe });
        } else if (classification.breaker === true && classification.state === 'UNAVAILABLE') {
          this._recordSignal(p, classification, nowMs, { probeWas: !!rec.probe });
        } else if (rec.probe) {
          this._recordSignal(p, classification, nowMs, { probeWas: true });
        }
      } else if (rec.probe) {
        // Probe released without error but not committed: treat as failed probe (conservative).
        this._recordSignal(p, classifyError({ code: 'probe_incomplete' }, nowMs), nowMs, { probeWas: true });
      }
      p.last_seen_at = iso(nowMs);
      p.updated_at = iso(nowMs);
    }
    if (this.authority && this.authority.enabled) {
      this._releaseAuthority(reservationId, rec, classification, { refund: !!refund, sent: !!sent, nowMs });
    }
    this._persist();
    return { released: true, provider: rec.provider, refunded: !!refund, classification };
  }

  selectRoute({ requestedProvider, candidates = [], requiresTools = false, excluded = [], strict = false, now = null } = {}) {
    const guard = this._quotaGuardError();
    if (guard) throw guard;
    const nowMs = this._nowMs();
    this._refreshAll(nowMs);
    const guardAfterSync = this._quotaGuardError();
    if (guardAfterSync) throw guardAfterSync;
    const candidateIds = candidates.filter(id => this._provider(id));
    const excludedSet = new Set(Array.isArray(excluded) ? excluded : []);
    const requestedView = requestedProvider ? this.providerView(requestedProvider, { supportedProviderIds: candidateIds, connected: true }) : null;

    // Preserve existing local admission contract: local sidecar task budgets fail closed with 429
    // for the explicitly requested provider (clients/Router can pick another eligible model using
    // /v1/quota). Provider web quota limits/circuit-open states do auto-failover.
    if (requestedView && (requestedView.reason === 'local_session_limit' || requestedView.reason === 'local_daily_limit')) {
      this._throwIneligible(requestedView);
    }

    const capOk = view => !requiresTools || view.capabilities.tools === true;
    const evaluated = [];
    for (let i = 0; i < candidateIds.length; i++) {
      const id = candidateIds[i];
      const p = this._provider(id);
      const view = this._providerView(p, { advertised: true, connected: true, generatedAt: nowMs });
      const excludedNow = excludedSet.has(id);
      const capabilityOk = capOk(view);
      const eligible = view.eligible && !excludedNow && capabilityOk;
      const probeReady = view.probe_ready && !excludedNow && capabilityOk;
      let reason = view.reason;
      if (excludedNow) reason = 'excluded_already_tried';
      else if (!capabilityOk) reason = 'capability_tools_unsupported';
      evaluated.push({
        provider: id, model: view.model, eligible, probe_ready: probeReady, reason, state: view.state,
        quota_score: view.quota_score, order: i, next_eligible_at: view.next_eligible_at,
        retry_after_seconds: view.retry_after_seconds, probe_after_at: view.probe_after_at || null,
      });
    }
    // Fallback uses only healthy AVAILABLE candidates. DEGRADED candidates are controlled
    // single-probe targets and are never selected automatically as fallback.
    const eligible = evaluated.filter(e => e.eligible).sort((a, b) => (b.quota_score - a.quota_score) || (a.order - b.order));
    const requestedEval = requestedProvider ? evaluated.find(e => e.provider === requestedProvider) : null;
    const requestedSelectable = !!(requestedView && requestedEval && (requestedEval.eligible || requestedEval.probe_ready));
    if (strict) {
      // Strict/pinned mode: never switch away from the explicitly requested model (no web-to-web
      // and no API fallback). A probe-ready requested model may still be probed once.
      if (!requestedProvider || !requestedView) {
        throw new HttpError(400, 'invalid_request', 'strict fallback mode requires an explicitly requested model', {
          fallback_mode: 'strict', requested_provider: requestedProvider || null,
        });
      }
      if (!capOk(requestedView)) {
        throw new HttpError(400, 'tools_not_supported', 'model does not support tool calls through this bridge', {
          provider: requestedProvider, fallback_mode: 'strict', eligible: false, failover_safe: false,
        });
      }
      if (!requestedSelectable) {
        const reqReason = requestedEval?.reason || requestedView.reason;
        if (requestedView.state === 'AVAILABLE' && requestedView.eligible && reqReason === 'excluded_already_tried') {
          throw new HttpError(503, 'no_eligible_model', `strict mode: requested provider ${requestedProvider} is excluded in this request chain`, {
            requested_model: requestedView.model, requested_provider: requestedProvider,
            requested_state: requestedView.state, requested_reason: 'excluded_already_tried',
            limit_reached: false, fallback_used: false, fallback_mode: 'strict', eligible_candidates: 0,
          });
        }
        this._throwIneligible(requestedView);
      }
    }
    if (!eligible.length && !requestedSelectable) {
      const knownTimes = [];
      for (const e of evaluated) {
        for (const raw of [e.next_eligible_at, e.probe_after_at]) {
          const ms = parseTime(raw);
          if (ms !== null && ms > nowMs) knownTimes.push(ms);
        }
      }
      const soonest = knownTimes.length ? Math.min(...knownTimes) : null;
      let retryAfter = soonest !== null ? Math.ceil((soonest - nowMs) / 1000) : null;
      if (retryAfter === null) {
        const rr = evaluated.map(e => e.retry_after_seconds).filter(v => Number.isFinite(v) && v >= 0);
        if (rr.length) retryAfter = Math.min(...rr);
      }
      const requestedState = requestedView ? requestedView.state : 'UNKNOWN';
      const requestedReason = requestedView ? requestedView.reason : 'provider_not_advertised';
      const requestedLimited = !!(requestedView && (
        requestedView.state === 'LIMITED' || requestedView.state === 'COOLDOWN' || requestedView.state === 'DEGRADED' ||
        requestedView.reason === 'local_session_limit' || requestedView.reason === 'local_daily_limit'
      ));
      throw new HttpError(503, 'no_eligible_model', `no eligible model available (requested ${requestedProvider || 'unknown'}: ${requestedReason})`, {
        requested_model: requestedView ? requestedView.model : (requestedProvider ? `nex-web/${requestedProvider}` : null),
        requested_provider: requestedProvider || null,
        requested_state: requestedState,
        requested_reason: requestedReason,
        requested_next_eligible_at: requestedView ? requestedView.next_eligible_at : null,
        requested_retry_after_seconds: requestedView ? requestedView.retry_after_seconds : null,
        requested_quota_group: requestedView ? requestedView.quota_group : null,
        requested_window: requestedView ? requestedView.window : null,
        requested_limit: requestedView ? requestedView.limit : null,
        requested_remaining: requestedView ? requestedView.remaining : null,
        requested_reset_at: requestedView ? requestedView.reset_at : null,
        limit_reached: requestedLimited,
        fallback_used: false,
        fallback_reason: `no eligible fallback (requested ${requestedState}: ${requestedReason})`,
        next_eligible_at: soonest !== null ? iso(soonest) : null,
        next_probe_at: soonest !== null ? iso(soonest) : null,
        retry_after_seconds: retryAfter,
        eligible_candidates: 0,
        excluded: [...excludedSet],
        candidates: evaluated.map(e => ({
          provider: e.provider,
          model: e.model,
          state: e.state,
          eligible: false,
          probe_ready: !!e.probe_ready,
          reason: e.reason,
          next_eligible_at: e.next_eligible_at,
          probe_after_at: e.probe_after_at,
          retry_after_seconds: e.retry_after_seconds,
        })),
      });
    }
    // Honor an eligible explicitly requested model. quota_score is only used to choose a
    // fallback when the requested model is ineligible (or for Router candidates independently).
    const chosen = requestedSelectable ? requestedEval : eligible[0];
    const requestedSelected = chosen.provider === requestedProvider;
    const selectedProbe = !!(requestedSelected && requestedEval && requestedEval.probe_ready && !requestedEval.eligible);
    const requestedProbeReady = !!(requestedView && requestedView.probe_ready);
    const requestedLimited = !!(requestedView && (
      requestedView.state === 'LIMITED' || requestedView.state === 'COOLDOWN' || requestedView.state === 'DEGRADED'
    ));
    const route = {
      requested_model: requestedView ? requestedView.model : (requestedProvider ? `nex-web/${requestedProvider}` : null),
      requested_provider: requestedProvider || null,
      requested_state: requestedView ? requestedView.state : 'UNKNOWN',
      requested_reason: requestedView ? requestedView.reason : 'provider_not_advertised',
      requested_probe_ready: requestedProbeReady,
      requested_next_eligible_at: requestedView ? requestedView.next_eligible_at : null,
      requested_retry_after_seconds: requestedView ? requestedView.retry_after_seconds : null,
      requested_quota_group: requestedView ? requestedView.quota_group : null,
      requested_window: requestedView ? requestedView.window : null,
      requested_limit: requestedView ? requestedView.limit : null,
      requested_remaining: requestedView ? requestedView.remaining : null,
      requested_reset_at: requestedView ? requestedView.reset_at : null,
      requested_limit_reached: requestedLimited,
      selected_provider: chosen.provider,
      selected_model: chosen.model,
      selected_probe: selectedProbe,
      fallback_used: !requestedSelected,
      fallback_reason: requestedSelected ? null : `requested ${requestedView ? requestedView.state : 'UNKNOWN'}: ${requestedView ? requestedView.reason : 'provider_not_advertised'}`,
      route_reason: requestedSelected
        ? (selectedProbe ? 'requested_probe_available' : 'requested_model_eligible')
        : `fallback_selected_highest_quota_score;requested_${requestedView ? requestedView.state.toLowerCase() : 'unavailable'}:${requestedView ? requestedView.reason : 'provider_not_advertised'}`,
      candidates_considered: evaluated,
      eligible_candidates: eligible.length,
      probe_ready_candidates: evaluated.filter(e => e.probe_ready).length,
      selected_quota_score: chosen.quota_score,
      selected_rank: Math.max(1, eligible.findIndex(e => e.provider === chosen.provider) + 1),
      ...(requestedSelected ? {} : { fallback_reason_code: 'LIMIT_REACHED' }),
      fallback_mode: strict ? 'strict' : 'auto',
    };
    return route;
  }
}

export default QuotaManager;
