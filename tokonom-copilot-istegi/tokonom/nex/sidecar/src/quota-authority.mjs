/**
 * Shared, single-authority quota state for NEX web providers.
 *
 * Multiple sidecar processes (separate quota-state files, separate ports/tabs) may see the same
 * external web account. Account/plan/quota-group entitlement must be shared: process restarts,
 * model aliases and extra tabs must never mint additional quota. All mutations
 * (reserve/commit/release/signal/migration) run under one cross-process file lock and are persisted
 * atomically with an integrity hash. Corrupt or missing-after-init authority state fails closed and
 * is never overwritten/reset automatically.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LockTimeoutError,
  canonicalJson,
  sha256Hex,
  withFileLock,
  writeJsonAtomic,
} from './file-lock.mjs';

export const QUOTA_AUTHORITY_SCHEMA = 'nex.multichat.quotaAuthority.v1';
export const QUOTA_AUTHORITY_VERSION = 1;

export class QuotaAuthorityError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'QuotaAuthorityError';
    this.code = code;
    this.statusCode = extra.statusCode || 503;
    this.extra = extra;
  }
}

export function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextUtcMidnight(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

function parseTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function minPositive(values) {
  const positive = values.map(Number).filter(n => Number.isFinite(n) && n > 0);
  return positive.length ? Math.min(...positive) : 0;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Scope the authority at account + plan + shared quota-group level. An account identity that is
 * missing/unknown cannot safely be merged with other identities, so it gets its own conservative
 * per-provider scope (uncertain=true, single in-flight).
 */
export function authorityScopeForPolicy(policy = {}) {
  const rawAccount = typeof policy.account_ref === 'string' ? policy.account_ref.trim() : '';
  const knownAccount = !!rawAccount && !/^acct:unknown/i.test(rawAccount) && !/^unknown/i.test(rawAccount);
  const plan = typeof policy.plan === 'string' && policy.plan.trim() ? policy.plan.trim() : 'unknown-plan';
  const planKnown = policy.plan_confidence !== 'unknown';
  const group = typeof policy.group === 'string' && policy.group.trim() ? policy.group.trim() : `${policy.id}-web`;
  const uncertain = !knownAccount || !planKnown;
  const id = uncertain
    ? `uncertain:${group}|${plan}|${policy.id || 'unknown'}`
    : `${rawAccount}|${plan}|${group}`;
  return {
    id,
    account_ref: knownAccount ? rawAccount : `unknown:${policy.id || group}`,
    plan,
    group,
    uncertain,
  };
}

export function computeAuthorityIntegrity(doc) {
  const body = {
    schema: doc.schema,
    version: doc.version,
    authority_id: doc.authority_id,
    epoch: doc.epoch,
    scopes: doc.scopes || {},
  };
  return sha256Hex(canonicalJson(body));
}

function freshDoc(nowMs) {
  const id = crypto.randomUUID();
  const doc = {
    schema: QUOTA_AUTHORITY_SCHEMA,
    version: QUOTA_AUTHORITY_VERSION,
    authority_id: id,
    epoch: 1,
    created_at: new Date(nowMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
    logical_clock_ms: nowMs,
    legacy_import: null,
    scopes: {},
  };
  doc.integrity = computeAuthorityIntegrity(doc);
  return doc;
}

export function validateAuthorityDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'authority_state_corrupt';
  if (doc.schema !== QUOTA_AUTHORITY_SCHEMA) return 'authority_schema_mismatch';
  if (doc.version !== QUOTA_AUTHORITY_VERSION) return 'authority_version_unsupported';
  if (typeof doc.authority_id !== 'string' || !doc.authority_id) return 'authority_state_corrupt';
  if (!Number.isInteger(doc.epoch) || doc.epoch < 1) return 'authority_state_corrupt';
  if (!doc.scopes || typeof doc.scopes !== 'object' || Array.isArray(doc.scopes)) return 'authority_state_corrupt';
  if (typeof doc.integrity !== 'string' || doc.integrity !== computeAuthorityIntegrity(doc)) return 'authority_integrity_mismatch';
  for (const [id, scope] of Object.entries(doc.scopes)) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return 'authority_state_corrupt';
    if (scope.id !== id) return 'authority_state_corrupt';
    if (!scope.windows || typeof scope.windows !== 'object') return 'authority_state_corrupt';
    if (!scope.reservations || typeof scope.reservations !== 'object') return 'authority_state_corrupt';
    if (!scope.probes || typeof scope.probes !== 'object') return 'authority_state_corrupt';
  }
  return null;
}

function baseWindow(def, nowMs) {
  const limit = Number.isFinite(def.limit) && def.limit > 0 ? Math.floor(def.limit) : null;
  const used = Number.isFinite(def.used) ? Math.max(0, Math.floor(def.used)) : (def.used === null ? null : 0);
  return {
    kind: def.kind || 'unknown',
    scope: def.scope || 'account',
    limit,
    used,
    remaining: limit !== null && used !== null ? Math.max(0, limit - used) : null,
    reset_at: def.reset_at || null,
    window_seconds: def.window_seconds ?? null,
    counts: def.counts === true,
    confidence: def.confidence || 'unknown',
    evidence: def.evidence || '',
    source: def.source || 'authority',
    ...(def.day_key ? { day_key: def.day_key } : {}),
    ...(def.next_eligible_at ? { next_eligible_at: def.next_eligible_at } : {}),
    ...(def.observed_at ? { observed_at: def.observed_at } : {}),
  };
}

/** Reset elapsed counted windows and derive day keys. Mutates scope.windows. */
export function refreshScopeWindows(scope, nowMs) {
  const dayKey = utcDay(nowMs);
  for (const [wid, w] of Object.entries(scope.windows || {})) {
    if (!w) continue;
    if (w.kind === 'fixed_utc_daily' && w.day_key !== dayKey) {
      w.day_key = dayKey;
      w.used = w.limit !== null ? 0 : (w.used ?? 0);
      w.remaining = w.limit !== null ? w.limit : null;
      w.reset_at = new Date(nextUtcMidnight(nowMs)).toISOString();
      continue;
    }
    if (w.counts && w.limit !== null && w.reset_at) {
      const resetMs = parseTime(w.reset_at);
      if (resetMs !== null && nowMs >= resetMs) {
        if (w.kind === 'fixed_utc_daily') {
          w.day_key = dayKey;
          w.reset_at = new Date(nextUtcMidnight(nowMs)).toISOString();
        } else if (w.window_seconds) {
          w.reset_at = new Date(nowMs + w.window_seconds * 1000).toISOString();
        } else {
          w.reset_at = null;
        }
        w.used = 0;
        w.remaining = w.limit;
      }
    }
  }
}

export function pruneAuthorityReservations(doc, nowMs) {
  let changed = false;
  for (const scope of Object.values(doc.scopes || {})) {
    for (const [rid, rec] of Object.entries(scope.reservations || {})) {
      if (!rec || !Number.isFinite(rec.expiresAtMs) || rec.expiresAtMs > nowMs) continue;
      delete scope.reservations[rid];
      changed = true;
      // A reservation that was taken (counted) but never settled stays consumed (conservative).
      if (rec.probe && scope.probes && scope.probes[rec.provider]?.reservationId === rid) {
        delete scope.probes[rec.provider];
        scope.probe_backoff = scope.probe_backoff || {};
        const failures = Math.max(1, Number(scope.signal?.consecutive_failures || 1));
        const backoff = Math.min(30 * 60 * 1000, 60000 * Math.pow(2, Math.min(failures - 1, 10)));
        scope.probe_backoff[rec.provider] = {
          untilMs: nowMs + backoff,
          reason: 'probe_expired',
          code: 'probe_expired',
          failures,
        };
      } else if (scope.probes && scope.probes[rec.provider]?.reservationId === rid) {
        delete scope.probes[rec.provider];
      }
    }
    for (const [provider, probe] of Object.entries(scope.probes || {})) {
      if (!probe || !Number.isFinite(probe.expiresAtMs) || probe.expiresAtMs <= nowMs) {
        delete scope.probes[provider];
        changed = true;
      }
    }
  }
  return changed;
}

function ensureScope(doc, scopeDef, { groupWindows = {}, sessionLimit = 0, dailyLimit = 0, nowMs }) {
  let scope = doc.scopes[scopeDef.id];
  if (!scope) {
    scope = {
      id: scopeDef.id,
      account_ref: scopeDef.account_ref,
      plan: scopeDef.plan,
      group: scopeDef.group,
      uncertain: !!scopeDef.uncertain,
      members: [],
      windows: {},
      reservations: {},
      probes: {},
      probe_backoff: {},
      devices: {},
      signal: null,
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
    doc.scopes[scopeDef.id] = scope;
  }
  if (!scope.devices || typeof scope.devices !== 'object' || Array.isArray(scope.devices)) scope.devices = {};
  scope.group = scopeDef.group;
  scope.plan = scopeDef.plan;
  scope.account_ref = scopeDef.account_ref;
  scope.uncertain = !!scopeDef.uncertain;
  scope.probe_backoff = scope.probe_backoff && typeof scope.probe_backoff === 'object' ? scope.probe_backoff : {};
  scope.probes = scope.probes && typeof scope.probes === 'object' ? scope.probes : {};
  scope.reservations = scope.reservations && typeof scope.reservations === 'object' ? scope.reservations : {};

  // Shared account admission budgets. Aliases in the same account share one pool (more
  // conservative than per-provider counters); a zero limit means uncapped for that dimension.
  const existingSession = scope.windows.authority_session;
  const sessionCap = minPositive([existingSession?.limit, sessionLimit]);
  if (!existingSession) {
    scope.windows.authority_session = {
      ...baseWindow({
        kind: 'session', scope: 'account', limit: sessionCap > 0 ? sessionCap : null,
        used: 0, reset_at: null, counts: sessionCap > 0, confidence: 'high', source: 'local_authority',
        evidence: 'Shared account admission budget across sidecar processes (NEX_AP_PROVIDER_SESSION_LIMIT).',
      }, nowMs),
    };
  } else {
    existingSession.limit = sessionCap > 0 ? sessionCap : null;
    existingSession.counts = sessionCap > 0;
    if (existingSession.used === null || existingSession.used === undefined) existingSession.used = 0;
    existingSession.remaining = existingSession.limit !== null ? Math.max(0, existingSession.limit - existingSession.used) : null;
  }
  const existingDaily = scope.windows.authority_daily;
  const dailyCap = minPositive([existingDaily?.limit, dailyLimit]);
  const dayKey = utcDay(nowMs);
  if (!existingDaily) {
    scope.windows.authority_daily = {
      ...baseWindow({
        kind: 'fixed_utc_daily', scope: 'account', limit: dailyCap > 0 ? dailyCap : null,
        used: 0, reset_at: new Date(nextUtcMidnight(nowMs)).toISOString(), counts: dailyCap > 0,
        confidence: 'high', source: 'local_authority',
        evidence: 'Shared daily account admission budget across sidecar processes (NEX_AP_PROVIDER_DAILY_LIMIT); resets UTC midnight.',
      }, nowMs),
      day_key: dayKey,
    };
  } else {
    existingDaily.limit = dailyCap > 0 ? dailyCap : null;
    existingDaily.counts = dailyCap > 0;
    existingDaily.day_key = existingDaily.day_key || dayKey;
    if (existingDaily.used === null || existingDaily.used === undefined) existingDaily.used = 0;
    existingDaily.remaining = existingDaily.limit !== null ? Math.max(0, existingDaily.limit - existingDaily.used) : null;
  }

  // Declared shared group windows (e.g. provider/account-published finite windows).
  const defs = (groupWindows && (groupWindows[scopeDef.group] || groupWindows.default)) || {};
  for (const [wid, def] of Object.entries(defs)) {
    if (!scope.windows[wid]) {
      scope.windows[wid] = { ...baseWindow(def, nowMs), source: def.source || 'shared_group' };
    } else if (!scope.windows[wid].source || scope.windows[wid].source === 'shared_group') {
      const prev = scope.windows[wid];
      const next = baseWindow({ ...def, used: prev.used, reset_at: prev.reset_at || def.reset_at }, nowMs);
      const merged = { ...next, day_key: prev.day_key || next.day_key || utcDay(nowMs) };
      scope.windows[wid] = merged;
    }
  }
  refreshScopeWindows(scope, nowMs);
  return scope;
}

function legacySignalFromBreaker(provider, breaker, nowMs) {
  if (!breaker || typeof breaker !== 'object') return null;
  const state = breaker.state;
  if (!['LIMITED', 'COOLDOWN', 'DEGRADED', 'UNAVAILABLE'].includes(state)) return null;
  if (state === 'DEGRADED' && !breaker.probe_in_flight) {
    // Probe-ready initial state does not carry a blocking signal; local refresh handles readiness.
    return {
      state: 'DEGRADED',
      reason: breaker.reason || 'probe_available',
      provider,
      observed_at: breaker.last_limited_at || new Date(nowMs).toISOString(),
      observed_at_ms: parseTime(breaker.last_limited_at) ?? nowMs,
      next_eligible_at: null,
      next_eligible_at_ms: null,
      retry_after_seconds: 0,
      probe_after_at: breaker.probe_after_at || null,
      probe_after_ms: parseTime(breaker.probe_after_at),
      consecutive_failures: breaker.consecutive_failures || 1,
      confidence: breaker.confidence || 'medium',
      evidence: [],
    };
  }
  const nextMs = Number.isFinite(breaker.next_eligible_at_ms) ? breaker.next_eligible_at_ms : parseTime(breaker.next_eligible_at);
  return {
    state: state === 'DEGRADED' ? 'LIMITED' : state,
    reason: breaker.reason || (state === 'UNAVAILABLE' ? 'provider_unavailable' : 'quota_limited'),
    provider,
    observed_at: breaker.last_limited_at || new Date(nowMs).toISOString(),
    observed_at_ms: parseTime(breaker.last_limited_at) ?? nowMs,
    next_eligible_at: Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : null,
    next_eligible_at_ms: Number.isFinite(nextMs) ? nextMs : null,
    retry_after_seconds: Number.isFinite(breaker.retry_after_seconds) ? breaker.retry_after_seconds : null,
    probe_after_at: breaker.probe_after_at || null,
    probe_after_ms: parseTime(breaker.probe_after_at),
    consecutive_failures: breaker.consecutive_failures || 1,
    probe_attempts: breaker.probe_attempts || 0,
    confidence: breaker.confidence || 'medium',
    evidence: Array.isArray(breaker.evidence) ? breaker.evidence.slice(-10) : [],
  };
}

export class QuotaAuthority {
  constructor({
    file = null,
    mode = 'shared',
    now = Date.now,
    logger = null,
    lockTimeoutMs = 3000,
    staleLockMs = 5000,
    maxClockSkewMs = 300000,
  } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.mode = mode === 'local' ? 'local' : 'shared';
    this.lockFile = this.file ? `${this.file}.lock` : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.logger = logger;
    this.lockTimeoutMs = Math.max(50, Number(lockTimeoutMs) || 3000);
    this.staleLockMs = Math.max(200, Number(staleLockMs) || 5000);
    this.maxClockSkewMs = Math.max(0, Number.isFinite(Number(maxClockSkewMs)) ? Number(maxClockSkewMs) : 300000);
    this.corrupt = false;
    this.corruptReason = null;
    this.lastRead = null;
  }

  get enabled() {
    return this.mode === 'shared' && !!this.file;
  }

  _nowMs() {
    const v = Number(this._now());
    return Number.isFinite(v) ? v : Date.now();
  }

  _loadFromDisk() {
    if (!this.file) return { ok: false, missing: true, reason: 'authority_file_unconfigured' };
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: false, missing: true, reason: 'authority_file_missing' };
      return { ok: false, missing: false, reason: 'authority_state_unreadable' };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, missing: false, reason: 'authority_state_corrupt' };
    }
    const err = validateAuthorityDoc(parsed);
    if (err) return { ok: false, missing: false, reason: err };
    return { ok: true, doc: parsed };
  }

  /** Read-only snapshot for status/route views. Failures set corrupt flag but never mutate disk. */
  readSnapshot() {
    if (!this.enabled) return { ok: true, enabled: false, doc: null };
    const loaded = this._loadFromDisk();
    if (!loaded.ok) {
      this.corrupt = true;
      this.corruptReason = loaded.reason;
      return { ok: false, enabled: true, reason: loaded.reason, corrupt: true };
    }
    this.corrupt = false;
    this.corruptReason = null;
    this.lastRead = loaded.doc;
    return { ok: true, enabled: true, doc: loaded.doc };
  }

  _errorFor(reason) {
    const extra = { authority_file: this.file ? path.basename(this.file) : null };
    if (reason === 'authority_lock_timeout') {
      return new QuotaAuthorityError('quota_authority_unavailable', 'quota authority lock could not be acquired; failing closed (no fallback dispatch)', {
        statusCode: 503, reason, failover_safe: false, ...extra,
      });
    }
    return new QuotaAuthorityError('quota_authority_corrupt', `quota authority state is not usable (${reason || 'authority_state_corrupt'}); failing closed without resetting quota`, {
      statusCode: 503, reason: reason || 'authority_state_corrupt', failover_safe: false, authority_corrupt: true, ...extra,
    });
  }

  /**
   * Initialize the authority under the cross-process lock. If the file already exists it must be
   * valid (corrupt state fails closed and is never overwritten). When absent, creates it once —
   * concurrent creators serialize on the lock so only one authority_id/epoch can win.
   */
  init({ scopeDefs = [], groupWindows = {}, sessionLimit = 0, dailyLimit = 0, legacyState = null, legacyStateFile = null, instanceId = null } = {}) {
    if (!this.enabled) return { ok: true, enabled: false, created: false };
    const nowMs = this._nowMs();
    try {
      return withFileLock(this.lockFile, () => {
        const loaded = this._loadFromDisk();
        if (loaded.ok) {
          this.corrupt = false;
          this.corruptReason = null;
          const beforeIntegrity = loaded.doc.integrity;
          if (!Number.isFinite(loaded.doc.logical_clock_ms)) {
            loaded.doc.logical_clock_ms = parseTime(loaded.doc.created_at) ?? nowMs;
          }
          const reclaimed = this._reclaimOwnStaleInstances(loaded.doc, instanceId);
          this._ensureAllScopes(loaded.doc, scopeDefs, { groupWindows, sessionLimit, dailyLimit, nowMs });
          if (reclaimed || computeAuthorityIntegrity(loaded.doc) !== beforeIntegrity) {
            loaded.doc.updated_at = new Date(nowMs).toISOString();
            loaded.doc.integrity = computeAuthorityIntegrity(loaded.doc);
            writeJsonAtomic(this.file, loaded.doc);
          }
          return { ok: true, enabled: true, created: false, doc: loaded.doc };
        }
        if (!loaded.missing) {
          this.corrupt = true;
          this.corruptReason = loaded.reason;
          return { ok: false, enabled: true, corrupt: true, reason: loaded.reason };
        }
        const doc = freshDoc(nowMs);
        this._ensureAllScopes(doc, scopeDefs, { groupWindows, sessionLimit, dailyLimit, nowMs });
        // Conservative adoption of a legacy per-process state file: keep consumed counts and
        // the most restrictive open breaker as a shared signal instead of resetting quota.
        if (legacyState && typeof legacyState === 'object') {
          const imported = { imported_at: new Date(nowMs).toISOString(), source_state_file: legacyStateFile ? path.basename(legacyStateFile) : null, backup_file: null, groups: {}, providers: {} };
          const backupFile = legacyStateFile ? `${legacyStateFile}.pre-authority.bak` : null;
          if (legacyStateFile && fs.existsSync(legacyStateFile) && backupFile && !fs.existsSync(backupFile)) {
            try { fs.copyFileSync(legacyStateFile, backupFile); imported.backup_file = path.basename(backupFile); } catch {}
          }
          for (const def of scopeDefs) {
            const scope = doc.scopes[def.id];
            const legacyGroup = legacyState.groups && legacyState.groups[def.group];
            const legacyGws = legacyGroup && legacyGroup.windows && typeof legacyGroup.windows === 'object' ? legacyGroup.windows : {};
            for (const [wid, gw] of Object.entries(legacyGws)) {
              if (!gw || typeof gw !== 'object') continue;
              const existing = scope.windows[wid];
              if (existing) {
                const prevUsed = Number.isFinite(existing.used) ? existing.used : 0;
                const legacyUsed = Number.isFinite(gw.used) ? gw.used : 0;
                existing.used = Math.max(prevUsed, legacyUsed);
                if (existing.limit !== null) existing.remaining = Math.max(0, existing.limit - existing.used);
              } else {
                scope.windows[wid] = { ...baseWindow(gw, nowMs), source: gw.source || 'legacy_import' };
              }
              imported.groups[wid] = { ...(imported.groups[wid] || {}), group: def.group, used: scope.windows[wid].used };
            }
          }
          // Import the strongest persisted breaker state per scope as shared signal.
          const legacyProviders = legacyState.providers && typeof legacyState.providers === 'object' ? legacyState.providers : {};
          for (const def of scopeDefs) {
            const scope = doc.scopes[def.id];
            if (!scope) continue;
            let best = null;
            for (const member of scope.members || []) {
              const prev = legacyProviders[member];
              const sig = prev ? legacySignalFromBreaker(member, prev.breaker, nowMs) : null;
              if (!sig) continue;
              if (!best) { best = sig; continue; }
              const rank = s => (s.state === 'UNAVAILABLE' ? 0 : (s.state === 'COOLDOWN' ? 1 : (s.state === 'LIMITED' ? 2 : 3)));
              if (rank(sig) < rank(best)) best = sig;
            }
            if (best) {
              scope.signal = { ...best, shared: true };
              imported.providers[def.id] = { state: best.state, reason: best.reason, provider: best.provider };
            }
          }
          doc.legacy_import = imported;
        }
        this._ensureAllScopes(doc, scopeDefs, { groupWindows, sessionLimit, dailyLimit, nowMs });
        doc.updated_at = new Date(nowMs).toISOString();
        doc.integrity = computeAuthorityIntegrity(doc);
        writeJsonAtomic(this.file, doc);
        this.corrupt = false;
        this.corruptReason = null;
        return { ok: true, enabled: true, created: true, doc, legacy_import: doc.legacy_import || null };
      }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        this.corrupt = true;
        this.corruptReason = 'authority_lock_timeout';
        return { ok: false, enabled: true, corrupt: true, reason: 'authority_lock_timeout', lockTimeout: true };
      }
      throw e;
    }
  }

  _reclaimOwnStaleInstances(doc, instanceId) {
    // Within one OS process only the current manager instance is live. Active reservations left by
    // an earlier manager instance with the same PID (restart/re-instantiation in the same process)
    // are stale in-flight records: drop the records conservatively (usage stays consumed) so a
    // restarted sidecar never treats its previous incarnation as a concurrent owner.
    if (!instanceId || !doc || !doc.scopes) return false;
    let changed = false;
    for (const scope of Object.values(doc.scopes)) {
      for (const [rid, rec] of Object.entries(scope.reservations || {})) {
        if (rec && rec.ownerPid === process.pid && rec.ownerInstance && rec.ownerInstance !== instanceId) {
          delete scope.reservations[rid];
          if (rec.probe && scope.probes && scope.probes[rec.provider]?.reservationId === rid) delete scope.probes[rec.provider];
          changed = true;
        }
      }
    }
    return changed;
  }

  _ensureAllScopes(doc, scopeDefs, opts) {
    for (const def of scopeDefs) {
      const scope = ensureScope(doc, def, opts);
      const members = new Set(Array.isArray(scope.members) ? scope.members : []);
      if (def.provider) members.add(def.provider);
      scope.members = [...members].sort();
    }
  }

  /**
   * Run a write transaction under the authority lock. fn(doc) may mutate doc and return a result.
   * The first transaction that creates a missing file is refused: an authority file that disappears
   * after init fails closed instead of minting fresh quota. Only init() may create.
   */
  transaction(fn) {
    if (!this.enabled) return fn(null);
    try {
      return withFileLock(this.lockFile, () => {
        const loaded = this._loadFromDisk();
        if (!loaded.ok) {
          this.corrupt = true;
          this.corruptReason = loaded.missing ? 'authority_file_missing' : loaded.reason;
          throw this._errorFor(this.corruptReason);
        }
        this.corrupt = false;
        this.corruptReason = null;
        const doc = loaded.doc;
        const nowMs = this._nowMs();
        const logical = Number.isFinite(doc.logical_clock_ms) ? doc.logical_clock_ms : nowMs;
        const skew = nowMs - logical;
        if (skew > this.maxClockSkewMs) {
          throw new QuotaAuthorityError('quota_authority_clock_skew',
            `device clock is ${skew}ms ahead of shared logical clock (max ${this.maxClockSkewMs}ms); failing closed without changing shared quota`, {
              statusCode: 503, reason: 'clock_ahead_exceeded', skew_ms: skew, max_clock_skew_ms: this.maxClockSkewMs, failover_safe: false,
            });
        }
        // Shared logical clock never moves backwards: a lagging device cannot freeze/extend
        // cooldowns, and a slightly ahead device can advance it at most by the skew allowance.
        const logicalNow = Math.max(logical, nowMs);
        doc.logical_clock_ms = logicalNow;
        pruneAuthorityReservations(doc, logicalNow);
        const result = fn(doc, logicalNow);
        for (const scope of Object.values(doc.scopes)) refreshScopeWindows(scope, logicalNow);
        doc.updated_at = new Date(logicalNow).toISOString();
        doc.integrity = computeAuthorityIntegrity(doc);
        writeJsonAtomic(this.file, doc);
        this.lastRead = doc;
        return result;
      }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        this.corrupt = true;
        this.corruptReason = 'authority_lock_timeout';
        throw this._errorFor('authority_lock_timeout');
      }
      throw e;
    }
  }

  scopeSummary() {
    const snap = this.readSnapshot();
    if (!snap.enabled) return { mode: 'local', enabled: false };
    if (!snap.ok) return { mode: 'shared', enabled: true, corrupt: true, reason: snap.reason, authority_file: this.file ? path.basename(this.file) : null };
    const doc = snap.doc;
    return {
      mode: 'shared',
      enabled: true,
      corrupt: false,
      authority_file: this.file ? path.basename(this.file) : null,
      authority_id: doc.authority_id,
      epoch: doc.epoch,
      logical_clock_ms: Number.isFinite(doc.logical_clock_ms) ? doc.logical_clock_ms : null,
      max_clock_skew_ms: this.maxClockSkewMs,
      legacy_import: doc.legacy_import ? { imported_at: doc.legacy_import.imported_at, backup_file: doc.legacy_import.backup_file } : null,
      scopes: Object.values(doc.scopes).map(s => ({
        id: s.id,
        account_ref: s.account_ref,
        plan: s.plan,
        group: s.group,
        uncertain: !!s.uncertain,
        members: s.members || [],
        devices: clone(s.devices || {}),
        windows: clone(s.windows || {}),
        in_flight: Object.keys(s.reservations || {}).length,
        probes_in_flight: Object.keys(s.probes || {}).filter(p => s.probes[p] && s.probes[p].expiresAtMs > this._nowMs()),
        signal: s.signal ? { state: s.signal.state, reason: s.signal.reason, provider: s.signal.provider, next_eligible_at: s.signal.next_eligible_at, retry_after_seconds: s.signal.retry_after_seconds, probe_after_at: s.signal.probe_after_at } : null,
      })),
    };
  }
}

export default QuotaAuthority;
