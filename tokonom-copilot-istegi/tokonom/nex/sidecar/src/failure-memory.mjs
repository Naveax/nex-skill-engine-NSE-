/**
 * V5 E68 — failure-solution memory (NEX side).
 *
 * Binds failed action type + verifier + error signature to source version, environment, model and
 * task/permission scope. Repeat of the exact same ineffective action is refused unless there is
 * new evidence: source/permission/environment change, a new verified diagnosis, verified service
 * recovery or TTL expiry. Transient network/quota failures never become permanent model bans.
 * Only hashes/IDs are stored: no raw command, code, prompt, user content or personal data.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, withFileLock, writeJsonAtomic, LockTimeoutError } from './file-lock.mjs';

export const FAILURE_MEMORY_SCHEMA = 'nex.failureMemory.v1';
export const FAILURE_MEMORY_VERSION = 1;

const ID_RE = /^[A-Za-z0-9_.:@/-]{1,100}$/;
const TRANSIENT_CLASSES = new Set(['transient_network', 'network_or_transient', 'quota_429', 'rate_limited', 'connection_issue', 'service_unavailable', 'timeout']);
const PERMANENT_CLASSES = new Set(['action_failed_again', 'verification_failed', 'validator_failed', 'tool_error', 'deterministic_failure', 'unknown']);
const REOPEN_IF = Object.freeze([
  'ttl_expiry', 'source_version_change', 'source_digest_change', 'environment_change', 'permission_scope_change',
  'verifier_change', 'new_verified_diagnosis', 'verified_service_recovery', 'new_verified_evidence',
]);

export class FailureMemoryError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'FailureMemoryError';
    this.code = code;
    this.statusCode = extra.statusCode || 503;
  }
}

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function iso(ms) { return new Date(Number(ms)).toISOString(); }
function validId(v) { return typeof v === 'string' && ID_RE.test(v); }
function freshDoc(nowMs) {
  return { schema: FAILURE_MEMORY_SCHEMA, version: FAILURE_MEMORY_VERSION, updated_at_ms: nowMs, entries: {} };
}
function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (doc.schema !== FAILURE_MEMORY_SCHEMA || doc.version !== FAILURE_MEMORY_VERSION) return false;
  if (!doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) return false;
  return true;
}

/** Normalize the trusted action identity; reject raw command/code/content fields outright. */
export function normalizeFailureAction(action = {}) {
  const errors = [];
  if (!action || typeof action !== 'object' || Array.isArray(action)) return { ok: false, code: 'invalid_action', errors: ['action_must_be_object'] };
  for (const forbidden of ['command', 'cmd', 'code', 'script', 'prompt', 'content', 'body', 'message', 'text', 'html', 'cookie', 'token', 'password']) {
    if (Object.prototype.hasOwnProperty.call(action, forbidden)) return { ok: false, code: 'raw_content_not_allowed', field: forbidden };
  }
  const allowed = new Set(['action_type', 'verifier', 'verifier_version', 'error_fingerprint', 'error_code', 'error_signature', 'source_version', 'source_digest', 'environment_digest', 'model', 'task_scope', 'permission_scope', 'failure_class', 'transient']);
  for (const k of Object.keys(action)) if (!allowed.has(k)) errors.push(`unknown_field:${k}`);
  if (!validId(action.action_type)) errors.push('invalid_action_type');
  if (!validId(action.verifier)) errors.push('invalid_verifier');
  if (action.failure_class !== undefined && !validId(action.failure_class)) errors.push('invalid_failure_class');
  if (errors.length) return { ok: false, code: 'invalid_action', errors };
  const failureClass = action.failure_class || 'unknown';
  const transient = action.transient === true || TRANSIENT_CLASSES.has(failureClass) || action.failure_class === 'unknown_send';
  const evidence = action.error_fingerprint ? String(action.error_fingerprint) : (action.error_signature ? String(action.error_signature) : sha(`${action.error_code || 'unknown'}`));
  return {
    ok: true,
    action: {
      action_type: action.action_type,
      verifier: action.verifier,
      verifier_version: action.verifier_version ? String(action.verifier_version).slice(0, 40) : null,
      error_signature: sha(`${evidence}|${action.error_code || ''}|${failureClass}`),
      error_fingerprint: action.error_fingerprint ? String(action.error_fingerprint).slice(0, 128) : null,
      source_version: action.source_version ? String(action.source_version).slice(0, 120) : null,
      source_digest: action.source_digest ? sha(String(action.source_digest)) : null,
      environment_digest: action.environment_digest ? sha(String(action.environment_digest)) : null,
      model: action.model ? sha(String(action.model)) : null,
      task_scope: action.task_scope ? sha(String(action.task_scope)) : null,
      permission_scope: action.permission_scope ? sha(String(action.permission_scope)) : null,
      failure_class: failureClass,
      transient,
    },
  };
}

export function failureMemoryKey(action) {
  return sha(canonicalJson({
    action_type: action.action_type,
    verifier: action.verifier,
    error_signature: action.error_signature,
    source_version: action.source_version,
    source_digest: action.source_digest,
    environment_digest: action.environment_digest,
    model: action.model,
    task_scope: action.task_scope,
    permission_scope: action.permission_scope,
  }));
}

export class FailureMemory {
  constructor({ file = null, persist = false, ttlMs = 600000, maxEntries = 500, now = Date.now, lockTimeoutMs = 2500, staleLockMs = 5000 } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.persist = persist === true && !!this.file;
    this.lockFile = this.file ? `${this.file}.lock` : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.ttlMs = Math.max(100, Math.min(86400000, Number(ttlMs) || 600000));
    this.maxEntries = Math.max(1, Math.min(5000, Number(maxEntries) || 500));
    this.lockTimeoutMs = Math.max(50, Number(lockTimeoutMs) || 2500);
    this.staleLockMs = Math.max(200, Number(staleLockMs) || 5000);
    this.mem = freshDoc(this._nowMs());
    this.corrupt = false;
    this.loadError = null;
    if (this.persist) {
      try { this.mem = this._read(); } catch (e) { this.corrupt = true; this.loadError = e.code || 'failure_memory_corrupt'; }
    }
  }

  _nowMs() { const v = Number(this._now()); return Number.isFinite(v) ? v : Date.now(); }

  _read() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') return freshDoc(this._nowMs());
      throw new FailureMemoryError('failure_memory_unreadable', 'failure memory file is unreadable; failing closed');
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new FailureMemoryError('failure_memory_corrupt', 'failure memory file is corrupt; failing closed without reset'); }
    if (!validateDoc(parsed)) throw new FailureMemoryError('failure_memory_corrupt', 'failure memory file failed validation; failing closed without reset');
    return parsed;
  }

  _prune(doc, nowMs) {
    for (const [k, e] of Object.entries(doc.entries)) {
      if (!e || typeof e !== 'object' || !Number.isFinite(Number(e.expires_at_ms)) || Number(e.expires_at_ms) <= nowMs) delete doc.entries[k];
    }
    const keys = Object.keys(doc.entries);
    if (keys.length > this.maxEntries) {
      const sorted = keys.sort((a, b) => Number(doc.entries[a].last_seen_at_ms) - Number(doc.entries[b].last_seen_at_ms));
      while (Object.keys(doc.entries).length > this.maxEntries && sorted.length) delete doc.entries[sorted.shift()];
    }
  }

  _mutate(fn) {
    if (!this.persist) {
      const nowMs = this._nowMs();
      this._prune(this.mem, nowMs);
      const res = fn(this.mem, nowMs);
      this.mem.updated_at_ms = nowMs;
      return res;
    }
    if (this.corrupt) throw new FailureMemoryError('failure_memory_corrupt', 'failure memory is corrupt; failing closed without reset');
    try {
      return withFileLock(this.lockFile, () => {
        const doc = this._read();
        const nowMs = this._nowMs();
        this._prune(doc, nowMs);
        const res = fn(doc, nowMs);
        this._prune(doc, nowMs);
        doc.updated_at_ms = nowMs;
        writeJsonAtomic(this.file, doc);
        this.mem = doc;
        return res;
      }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
    } catch (e) {
      if (e instanceof LockTimeoutError) throw new FailureMemoryError('failure_memory_unavailable', 'failure memory lock timed out; failing closed');
      if (e instanceof FailureMemoryError) { this.corrupt = true; this.loadError = e.code; }
      throw e;
    }
  }

  recordFailure(actionInput, meta = {}) {
    const norm = normalizeFailureAction(actionInput);
    if (!norm.ok) return norm;
    const action = norm.action;
    const key = failureMemoryKey(action);
    const ttlMs = Math.max(100, Math.min(86400000, Number(meta.ttlMs) || this.ttlMs));
    const entry = this._mutate((doc, nowMs) => {
      const prior = doc.entries[key];
      const e = {
        action_type: action.action_type,
        verifier: action.verifier,
        verifier_version: action.verifier_version,
        error_signature: action.error_signature,
        error_fingerprint: action.error_fingerprint,
        source_version: action.source_version,
        source_digest: action.source_digest,
        environment_digest: action.environment_digest,
        model: action.model,
        task_scope: action.task_scope,
        permission_scope: action.permission_scope,
        failure_class: action.failure_class,
        transient: action.transient === true,
        permanent_elimination: false,
        attempts: (prior?.attempts || 0) + 1,
        first_seen_at_ms: prior?.first_seen_at_ms ?? nowMs,
        last_seen_at_ms: nowMs,
        expires_at_ms: nowMs + ttlMs,
        diagnosis_id: typeof meta.diagnosis_id === 'string' && validId(meta.diagnosis_id) ? meta.diagnosis_id : (prior?.diagnosis_id || null),
      };
      doc.entries[key] = e;
      return e;
    });
    return {
      ok: true, key_hash: key.slice(0, 16), recorded: true, transient: entry.transient,
      permanent_elimination: false, attempts: entry.attempts, expires_at_ms: entry.expires_at_ms, expires_at: iso(entry.expires_at_ms),
      reopen_if: [...REOPEN_IF],
    };
  }

  recordSuccess(actionInput) {
    const norm = normalizeFailureAction(actionInput);
    if (!norm.ok) return norm;
    const key = failureMemoryKey(norm.action);
    let removed = false;
    this._mutate((doc) => {
      if (doc.entries[key]) { delete doc.entries[key]; removed = true; }
    });
    return { ok: true, cleared: removed };
  }

  /**
   * Decide whether the same action may run again. Context facts must come from trusted local
   * verification (not client/model text): new verified diagnosis id, verified service recovery,
   * verified new evidence, permission change.
   */
  evaluate(actionInput, context = {}) {
    const norm = normalizeFailureAction(actionInput);
    if (!norm.ok) return { ...norm, allowed: false };
    const action = norm.action;
    const key = failureMemoryKey(action);
    const nowMs = Number.isFinite(Number(context.nowMs)) ? Number(context.nowMs) : this._nowMs();
    let entry;
    try {
      if (this.persist) {
        if (this.corrupt) throw new FailureMemoryError('failure_memory_corrupt', 'failure memory is corrupt; failing closed without reset');
        const doc = this._read();
        entry = doc.entries[key];
      } else entry = this.mem.entries[key];
    } catch (e) {
      return { ok: false, allowed: false, code: e.code || 'failure_memory_corrupt', reason: 'failure_memory_unavailable_fail_closed' };
    }
    const base = {
      ok: true, key_hash: key.slice(0, 16), permanent_elimination: false,
      reopen_if: [...REOPEN_IF],
    };
    if (!entry) return { ...base, allowed: true, reason: 'no_prior_failure', reopen_conditions_visible: [...REOPEN_IF] };
    if (entry.transient === true) {
      if (entry.failure_class === 'unknown_send') {
        return {
          ...base, allowed: false, requires_reconcile: true,
          reason: 'unknown_send_reconcile_required_not_permanent_ban',
          reopen_condition: 'reconcile_send_state_before_any_new_attempt',
          permanent_elimination: false,
        };
      }
      return {
        ...base, allowed: true, reason: 'transient_failure_not_permanent',
        retry_context: 'new_attempt_with_current_evidence_allowed',
        failure_class: entry.failure_class, permanent_elimination: false,
      };
    }
    const reopened = [];
    if (Number(entry.expires_at_ms) <= nowMs) reopened.push('ttl_expiry');
    if (context.source_version !== undefined && String(context.source_version) !== String(entry.source_version ?? '')) reopened.push('source_version_change');
    if (context.source_digest !== undefined && sha(String(context.source_digest)) !== String(entry.source_digest ?? '')) reopened.push('source_digest_change');
    if (context.environment_digest !== undefined && sha(String(context.environment_digest)) !== String(entry.environment_digest ?? '')) reopened.push('environment_change');
    if (context.permission_scope !== undefined && sha(String(context.permission_scope)) !== String(entry.permission_scope ?? '')) reopened.push('permission_scope_change');
    if (context.permission_changed === true) reopened.push('permission_scope_change');
    if (context.verifier && (context.verifier !== entry.verifier || (context.verifier_version && String(context.verifier_version) !== String(entry.verifier_version || '')))) reopened.push('verifier_change');
    if (context.new_diagnosis_verified === true && typeof context.diagnosis_id === 'string' && validId(context.diagnosis_id) && context.diagnosis_id !== entry.diagnosis_id) reopened.push('new_verified_diagnosis');
    if (context.service_recovered === true && typeof context.service_recovery_verified_by === 'string' && context.service_recovery_verified_by.trim()) reopened.push('verified_service_recovery');
    if (context.new_evidence_verified === true && typeof context.new_evidence_digest === 'string' && context.new_evidence_digest && context.new_evidence_digest !== entry.last_evidence_digest) reopened.push('new_verified_evidence');
    if (reopened.length) {
      return {
        ...base, allowed: true,
        reason: `reopened_by:${reopened.join(',')}`,
        reopened_by: reopened,
        permissions_must_be_rechecked: true,
        prior_attempts: entry.attempts,
        expires_at_ms: entry.expires_at_ms,
        permanent_elimination: false,
      };
    }
    return {
      ...base, allowed: false,
      reason: 'repeat_ineffective_action_blocked',
      code: 'repeat_ineffective_action_blocked',
      prior_attempts: entry.attempts,
      first_seen_at_ms: entry.first_seen_at_ms,
      last_seen_at_ms: entry.last_seen_at_ms,
      expires_at_ms: entry.expires_at_ms,
      expires_at: iso(entry.expires_at_ms),
      reopen_conditions: [
        { condition: 'ttl_expiry', at_ms: entry.expires_at_ms, at: iso(entry.expires_at_ms) },
        { condition: 'source_version_change', current: entry.source_version },
        { condition: 'environment_change', digest: entry.environment_digest ? entry.environment_digest.slice(0, 16) : null },
        { condition: 'permission_scope_change' },
        { condition: 'verifier_change', verifier: entry.verifier },
        { condition: 'new_verified_diagnosis' },
        { condition: 'verified_service_recovery' },
        { condition: 'new_verified_evidence' },
      ],
      permanent_elimination: false,
    };
  }

  status() {
    let entries = 0; let transient = 0; let corrupt = this.corrupt; let code = this.loadError;
    try {
      const doc = this.persist ? this._read() : this.mem;
      const list = Object.values(doc.entries);
      entries = list.length;
      transient = list.filter(e => e.transient).length;
    } catch (e) { corrupt = true; code = e.code || 'failure_memory_corrupt'; }
    return {
      schema: FAILURE_MEMORY_SCHEMA, corrupt, ...(corrupt ? { code } : {}),
      entries, transient_entries: transient, persistence: this.persist ? 'atomic_json_file' : 'memory_only',
      ttl_ms: this.ttlMs, permanent_model_elimination: false,
      note: 'Only action/verifier/error hashes and scope digests are stored; no raw commands, code, prompts or personal data.',
    };
  }
}

export default FailureMemory;
