/**
 * Durable idempotency intent store for POST /v1/chat/completions.
 *
 * Design goals:
 * - A durable record is written (fsync + atomic rename) BEFORE any real web/API dispatch.
 * - Keys and bodies are never stored raw: only keyed HMAC hashes (bound to caller identity,
 *   authorization token, project, agent, requested model and canonical body fingerprint).
 * - Response bodies are kept in memory only (bounded TTL/size) for in-process replay. Durable
 *   records keep only status + response SHA-256 + metadata, never prompt/reply text or keys.
 * - After a restart a completed entry is not silently re-executed and its body is not replayed:
 *   callers get an explicit non-replayable status with a reconciliation path. In-progress entries
 *   left by a crash become "uncertain" after their lease and are never auto-retried.
 * - Corrupt store files fail closed and are never overwritten/reset.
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

export const IDEMPOTENCY_SCHEMA = 'nex.multichat.idempotency.v1';
export const IDEMPOTENCY_VERSION = 1;
export const DEFAULT_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export class IdempotencyStoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'IdempotencyStoreError';
    this.code = code;
    this.statusCode = extra.statusCode || 503;
    this.extra = extra;
  }
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

function computeIntegrity(doc) {
  return sha256Hex(canonicalJson({ schema: doc.schema, version: doc.version, entries: doc.entries || {} }));
}

function freshDoc(nowMs) {
  const doc = {
    schema: IDEMPOTENCY_SCHEMA,
    version: IDEMPOTENCY_VERSION,
    created_at: new Date(nowMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
    entries: {},
  };
  doc.integrity = computeIntegrity(doc);
  return doc;
}

function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'idempotency_store_corrupt';
  if (doc.schema !== IDEMPOTENCY_SCHEMA) return 'idempotency_store_schema_mismatch';
  if (doc.version !== IDEMPOTENCY_VERSION) return 'idempotency_store_version_unsupported';
  if (!doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) return 'idempotency_store_corrupt';
  if (typeof doc.integrity !== 'string' || doc.integrity !== computeIntegrity(doc)) return 'idempotency_integrity_mismatch';
  return null;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown/legacy owner: lease governs
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
function ownerProcessDead(entry) {
  const pid = Number(entry && entry.owner_pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false; // same-process restart tests keep lease semantics
  return !pidAlive(pid);
}

function pruneEntries(entries, nowMs) {
  for (const [kh, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') {
      delete entries[kh];
      continue;
    }
    // A live in-progress entry owns a short lease; an expired lease or a dead owner process
    // means the owner may have crashed after dispatch, so it becomes uncertain instead of disappearing.
    if (entry.state === 'in_progress') {
      const leaseAt = parseTime(entry.lease_expires_at);
      const dead = ownerProcessDead(entry);
      if (dead || (leaseAt && leaseAt <= nowMs)) {
        entry.state = 'uncertain';
        entry.uncertain_reason = entry.uncertain_reason || (dead ? 'owner_process_dead' : 'lease_expired_or_restarted');
        entry.updated_at = new Date(nowMs).toISOString();
        delete entry.lease_expires_at;
      }
    }
    const expiresAt = parseTime(entry.expires_at);
    if (!expiresAt || expiresAt <= nowMs) {
      // In-progress/uncertain entries are bounded by TTL too; an expired record is pruned.
      delete entries[kh];
    }
  }
}

export class IdempotencyStore {
  constructor({
    file = null,
    persist = false,
    ttlMs = 600000,
    leaseMs = 180000,
    maxEntries = 200,
    maxSnapshotBytes = DEFAULT_MAX_SNAPSHOT_BYTES,
    hmacSecret = 'nex-idempotency-default',
    now = Date.now,
    lockTimeoutMs = 3000,
    staleLockMs = 5000,
  } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.persist = persist === true && !!this.file;
    this.lockFile = this.file ? `${this.file}.lock` : null;
    this.now = typeof now === 'function' ? now : Date.now;
    this.ttlMs = Math.max(1000, Number(ttlMs) || 600000);
    this.leaseMs = Math.max(1000, Number(leaseMs) || 180000);
    this.maxEntries = Math.max(1, Math.min(5000, Math.floor(Number(maxEntries) || 200)));
    this.maxSnapshotBytes = Math.max(1024, Math.min(16 * 1024 * 1024, Number(maxSnapshotBytes) || DEFAULT_MAX_SNAPSHOT_BYTES));
    this.secret = crypto.createHash('sha256').update(String(hmacSecret || 'nex-idempotency-default')).digest();
    this.lockTimeoutMs = Math.max(50, Number(lockTimeoutMs) || 3000);
    this.staleLockMs = Math.max(200, Number(staleLockMs) || 5000);
    this.memoryEntries = {};
    this.snapshots = new Map(); // keyHash -> { bindingHash, snapshot, expiresAt, bytes } (memory only)
    this.corrupt = false;
    this.corruptReason = null;
    if (this.persist) {
      try { this._readDurable(); } catch (e) { this.corrupt = true; this.corruptReason = e.code || 'idempotency_store_corrupt'; }
    }
  }

  _nowMs() {
    const v = Number(this.now());
    return Number.isFinite(v) ? v : Date.now();
  }

  hmac(label, value) {
    return crypto.createHmac('sha256', this.secret).update(`${label}:${String(value)}`).digest('hex');
  }

  keyHash(key) {
    return this.hmac('key', key);
  }

  bindingHash({ key, bodyFingerprint, authorization = '', identity = '', agentId = null, projectId = null, model = null }) {
    return this.hmac('binding', canonicalJson({
      key: String(key),
      body: String(bodyFingerprint || ''),
      authorization: String(authorization || ''),
      identity: String(identity || ''),
      agentId: agentId ? String(agentId) : null,
      projectId: projectId ? String(projectId) : null,
      model: model ? String(model) : null,
    }));
  }

  _readDurable() {
    if (!this.file) return freshDoc(this._nowMs());
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return freshDoc(this._nowMs());
      throw new IdempotencyStoreError('idempotency_store_unreadable', 'idempotency store file is unreadable; failing closed', { statusCode: 503 });
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      throw new IdempotencyStoreError('idempotency_store_corrupt', 'idempotency store is corrupt; failing closed without reset', { statusCode: 503 });
    }
    const err = validateDoc(parsed);
    if (err) throw new IdempotencyStoreError(err, `idempotency store is not usable (${err}); failing closed without reset`, { statusCode: 503 });
    return parsed;
  }

  _pruneSnapshots(nowMs) {
    for (const [kh, snap] of this.snapshots) {
      if (!snap || snap.expiresAt <= nowMs) this.snapshots.delete(kh);
    }
    if (this.snapshots.size > this.maxEntries) {
      const sorted = [...this.snapshots.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      while (this.snapshots.size > this.maxEntries && sorted.length) {
        const [kh] = sorted.shift();
        this.snapshots.delete(kh);
      }
    }
  }

  _enforceMaxEntries(entries) {
    const keys = Object.keys(entries);
    if (keys.length <= this.maxEntries) return;
    const removable = keys
      .map(k => ({ k, state: entries[k].state, expires: parseTime(entries[k].expires_at) }))
      .filter(x => x.state !== 'in_progress')
      .sort((a, b) => a.expires - b.expires);
    while (Object.keys(entries).length > this.maxEntries && removable.length) {
      delete entries[removable.shift().k];
    }
    // Never drop active in_progress entries to satisfy size limits; bounded pruning happens on expiry.
  }

  _mutate(fn) {
    if (!this.persist) {
      const nowMs = this._nowMs();
      pruneEntries(this.memoryEntries, nowMs);
      const result = fn(this.memoryEntries, nowMs);
      this._pruneSnapshots(nowMs);
      return result;
    }
    try {
      return withFileLock(this.lockFile, () => {
        const nowMs = this._nowMs();
        const doc = this._readDurable();
        pruneEntries(doc.entries, nowMs);
        const result = fn(doc.entries, nowMs);
        pruneEntries(doc.entries, nowMs);
        this._enforceMaxEntries(doc.entries);
        doc.updated_at = new Date(nowMs).toISOString();
        doc.integrity = computeIntegrity(doc);
        writeJsonAtomic(this.file, doc);
        this._pruneSnapshots(nowMs);
        this.corrupt = false;
        return result;
      }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        this.corrupt = true;
        this.corruptReason = 'idempotency_lock_timeout';
        throw new IdempotencyStoreError('idempotency_store_unavailable', 'idempotency store lock could not be acquired; failing closed (no dispatch)', { statusCode: 503 });
      }
      if (e instanceof IdempotencyStoreError) {
        this.corrupt = true;
        this.corruptReason = e.code;
      }
      throw e;
    }
  }

  _effectiveEntry(entry, nowMs) {
    if (!entry) return null;
    if (entry.state === 'in_progress') {
      const leaseAt = parseTime(entry.lease_expires_at);
      const dead = ownerProcessDead(entry);
      if (dead) {
        return { ...entry, state: 'uncertain', uncertain_reason: entry.uncertain_reason || 'owner_process_dead' };
      }
      if (leaseAt && leaseAt <= nowMs) {
        return { ...entry, state: 'uncertain', uncertain_reason: entry.uncertain_reason || 'lease_expired_or_restarted' };
      }
    }
    return { ...entry };
  }

  _reconcile(entry) {
    return {
      method: 'POST',
      path: '/v1/idempotency/status',
      request_id: entry.request_id || null,
      job_lookup: entry.request_id ? `/v1/jobs/${encodeURIComponent(entry.request_id)}` : null,
      guidance: 'Query status with the same Idempotency-Key; do not resend while state is in_progress or uncertain.',
    };
  }

  /**
   * Begin an idempotent request. Writes a durable in_progress record (fsync + atomic rename)
   * before returning mode 'new'; callers must not dispatch before this returns.
   */
  begin({ key, bodyFingerprint, authorization = '', identity = '', agentId = null, projectId = null, model = null, requestId = null } = {}) {
    if (!key) return { mode: 'none' };
    const kh = this.keyHash(key);
    const bh = this.bindingHash({ key, bodyFingerprint, authorization, identity, agentId, projectId, model });
    const result = this._mutate((entries, nowMs) => {
      const existing = entries[kh];
      if (existing) {
        const eff = this._effectiveEntry(existing, nowMs);
        if (eff.binding_hash !== bh) return { mode: 'conflict', entry: eff };
        if (eff.state === 'in_progress') {
          return { mode: 'in_progress', entry: eff, reconcile: this._reconcile(eff) };
        }
        if (eff.state === 'uncertain') {
          return { mode: 'uncertain', entry: eff, reconcile: this._reconcile(eff) };
        }
        if (eff.state === 'completed') {
          const snap = this.snapshots.get(kh);
          if (snap && snap.bindingHash === bh && snap.expiresAt > nowMs && snap.snapshot) {
            return { mode: 'replay', entry: eff, snapshot: snap.snapshot };
          }
          return { mode: 'completed_unavailable', entry: eff, reconcile: this._reconcile(eff) };
        }
        return { mode: 'uncertain', entry: eff, reconcile: this._reconcile(eff) };
      }
      const entry = {
        state: 'in_progress',
        binding_hash: bh,
        created_at: new Date(nowMs).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
        lease_expires_at: new Date(nowMs + this.leaseMs).toISOString(),
        expires_at: new Date(nowMs + Math.max(this.ttlMs, this.leaseMs)).toISOString(),
        owner_pid: process.pid,
        owner_instance: crypto.randomUUID(),
        request_id: typeof requestId === 'string' ? requestId.slice(0, 120) : null,
        requested_model: typeof model === 'string' ? model.slice(0, 120) : null,
        response_status: null,
        response_sha256: null,
        response_bytes: null,
        uncertain_reason: null,
      };
      entries[kh] = entry;
      return { mode: 'new', entry };
    });
    if (result && result.entry) {
      result.keyHash = kh;
      result.bindingHash = bh;
      if (result.mode === 'new') {
        // Never expose or mutate the stored binding hash; return a sanitized copy.
        const { binding_hash: _omit, ...safeEntry } = result.entry;
        result.entry = safeEntry;
      }
    }
    return result;
  }

  complete({ key, bindingHash = null, snapshot = null } = {}) {
    if (!key) return false;
    const kh = this.keyHash(key);
    let stored = false;
    const result = this._mutate((entries, nowMs) => {
      const entry = entries[kh];
      if (!entry || entry.state !== 'in_progress') return false;
      if (bindingHash && entry.binding_hash !== bindingHash) return false;
      entry.state = 'completed';
      entry.updated_at = new Date(nowMs).toISOString();
      entry.expires_at = new Date(nowMs + this.ttlMs).toISOString();
      delete entry.lease_expires_at;
      if (snapshot && typeof snapshot === 'object') {
        const status = Number.isInteger(snapshot.status) ? snapshot.status : 200;
        entry.response_status = status;
        const body = Buffer.from(snapshot.bodyBase64 || '', 'base64');
        entry.response_bytes = body.length;
        entry.response_sha256 = sha256Hex(body.toString('latin1'));
        if (body.length <= this.maxSnapshotBytes) {
          const snap = {
            status,
            headers: snapshot.headers && typeof snapshot.headers === 'object' ? snapshot.headers : {},
            bodyBase64: snapshot.bodyBase64 || '',
            bytes: body.length,
            capturedAt: snapshot.capturedAt || new Date(nowMs).toISOString(),
          };
          this.snapshots.set(kh, { bindingHash: entry.binding_hash, snapshot: snap, expiresAt: nowMs + this.ttlMs, bytes: body.length });
          stored = true;
        }
      }
      return true;
    });
    return result === true || stored;
  }

  markUncertain({ key, bindingHash = null, reason = 'aborted_or_stream_incomplete' } = {}) {
    if (!key) return false;
    const kh = this.keyHash(key);
    const result = this._mutate((entries, nowMs) => {
      const entry = entries[kh];
      if (!entry) return false;
      if (bindingHash && entry.binding_hash !== bindingHash) return false;
      if (entry.state === 'in_progress') {
        entry.state = 'uncertain';
        entry.uncertain_reason = reason;
        entry.updated_at = new Date(nowMs).toISOString();
        delete entry.lease_expires_at;
        return true;
      }
      return false;
    });
    this.snapshots.delete(kh);
    return result;
  }

  /** Sanitized status lookup for reconciliation; never returns prompt/reply/body content. */
  status({ key, bodyFingerprint = null, authorization = '', identity = '', agentId = null, projectId = null, model = null, bindingHash = null } = {}) {
    if (!key) return { found: false };
    const kh = this.keyHash(key);
    const nowMs = this._nowMs();
    let entries;
    if (this.persist) {
      const doc = this._readDurable();
      entries = doc.entries;
    } else {
      entries = this.memoryEntries;
    }
    const raw = entries[kh];
    if (!raw) return { found: false, state: 'none' };
    const eff = this._effectiveEntry(raw, nowMs);
    const expectedBinding = bindingHash || (bodyFingerprint !== null
      ? this.bindingHash({ key, bodyFingerprint, authorization, identity, agentId, projectId, model })
      : null);
    const bindingMatches = expectedBinding ? eff.binding_hash === expectedBinding : null;
    if (bindingMatches === false) {
      // Do not reveal another caller's entry details on binding mismatch.
      return { found: true, binding_matches: false, state: 'conflict' };
    }
    const snap = this.snapshots.get(kh);
    return {
      found: true,
      binding_matches: bindingMatches,
      state: eff.state,
      created_at: eff.created_at,
      updated_at: eff.updated_at,
      expires_at: eff.expires_at,
      request_id: eff.request_id || null,
      requested_model: eff.requested_model || null,
      response_status: eff.response_status ?? null,
      response_sha256: eff.response_sha256 ?? null,
      response_bytes: eff.response_bytes ?? null,
      replayable_in_this_process: !!(eff.state === 'completed' && snap && snap.expiresAt > nowMs),
      uncertain_reason: eff.uncertain_reason || null,
      reconcile: this._reconcile(eff),
    };
  }
}

export default IdempotencyStore;
