/**
 * V5 E55/E40 extension — cross-process single-flight for equivalent read-only work.
 *
 * Two independent NEX processes sharing one local authority file coalesce equivalent read-only
 * executions: the first process takes an atomic execution lease with a monotonically increasing
 * ownership fence; a second process waits for the bounded result (or takes over only after the
 * owner dies / its lease expires). A stalled old owner that returns later is fenced out and can
 * never overwrite the new owner's entry.
 *
 * Privacy boundary: only small (<4 KiB), whitelist-scalar results are persisted (no raw page text,
 * DOM, prompts, replies, cookies/tokens, account/project identifiers or paths). The sanitizer
 * rejects any sensitive key or long string; non-shareable results are never written to disk.
 * Corrupt authority files fail closed and are never silently reset/deleted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, withFileLock, writeJsonAtomic, LockTimeoutError } from './file-lock.mjs';

export const SHARED_COALESCER_SCHEMA = 'nex.sharedReadCoalescer.v1';
export const SHARED_COALESCER_VERSION = 1;
const MAX_RESULT_BYTES = 4096;
const SENSITIVE_KEY_RE = /^(raw.*|html|dom|outerhtml|innerhtml|innertext|text|content|prompt|messages|reply|body|cookie|cookies|token|access_token|secret|authorization|password|user|email|username|account_id|account_ref|project_id|workspace_id|source_path|abs_path|file_path|path)$/i;

export class SharedCoalescerError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'SharedCoalescerError';
    this.code = code;
    this.statusCode = extra.statusCode || 503;
    this.extra = extra;
  }
}

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function freshDoc(nowMs) {
  return {
    schema: SHARED_COALESCER_SCHEMA, version: SHARED_COALESCER_VERSION,
    ownership_version: 0, updated_at_ms: nowMs, entries: {},
    stats: { executions: 0, coalesced: 0, cache_hits: 0, takeovers: 0, rejected_stale_owner: 0, completed: 0, failed: 0 },
  };
}
function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (doc.schema !== SHARED_COALESCER_SCHEMA || doc.version !== SHARED_COALESCER_VERSION) return false;
  if (!Number.isInteger(doc.ownership_version) || doc.ownership_version < 0) return false;
  if (!doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) return false;
  if (!doc.stats || typeof doc.stats !== 'object') return false;
  return true;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
function ownerDead(entry) {
  return Number.isInteger(entry?.owner_pid) && entry.owner_pid > 0 && !pidAlive(entry.owner_pid);
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

/** Scalar-only whitelist sanitizer. Returns undefined when the value cannot be shared safely. */
export function sanitizeSharedResult(value, depth = 0) {
  if (depth > 5) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.length <= 80 ? value : undefined;
  if (Array.isArray(value)) {
    if (value.length > 50) return undefined;
    const out = [];
    for (const item of value) { const c = sanitizeSharedResult(item, depth + 1); if (c === undefined) return undefined; out.push(c); }
    return out;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 40) return undefined;
    const out = {};
    for (const k of keys) {
      if (typeof k !== 'string' || k.length > 60 || SENSITIVE_KEY_RE.test(k)) return undefined;
      const c = sanitizeSharedResult(value[k], depth + 1);
      if (c === undefined) return undefined;
      out[k] = c;
    }
    return out;
  }
  return undefined;
}
export function makeShareableResult(result) {
  const clean = sanitizeSharedResult(result, 0);
  if (clean === undefined) return { shareable: false, bytes: 0 };
  const text = canonicalJson(clean);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) return { shareable: false, bytes: Buffer.byteLength(text, 'utf8') };
  return { shareable: true, result: clean, bytes: Buffer.byteLength(text, 'utf8'), digest: sha(text) };
}

export class SharedReadCoalescer {
  constructor({
    file, now = Date.now, leaseMs = 2000, maxFreshnessMs = 30000, maxEntries = 128,
    lockTimeoutMs = 2500, staleLockMs = 5000, pollMs = 8, waitTimeoutMs = 4000,
  } = {}) {
    if (!file) throw new Error('SharedReadCoalescer requires a file path');
    this.file = path.resolve(file);
    this.lockFile = `${this.file}.lock`;
    this._now = typeof now === 'function' ? now : Date.now;
    this.leaseMs = Math.max(20, Math.min(60000, Number(leaseMs) || 2000));
    this.maxFreshnessMs = Math.max(0, Math.min(300000, Number(maxFreshnessMs) || 30000));
    this.maxEntries = Math.max(1, Math.min(2000, Math.floor(Number(maxEntries) || 128)));
    this.lockTimeoutMs = Math.max(50, Number(lockTimeoutMs) || 2500);
    this.staleLockMs = Math.max(200, Number(staleLockMs) || 5000);
    this.pollMs = Math.max(2, Math.min(100, Number(pollMs) || 8));
    this.waitTimeoutMs = Math.max(50, Math.min(30000, Number(waitTimeoutMs) || 4000));
    this.corrupt = false;
    this.lastError = null;
  }

  _nowMs() {
    const v = Number(this._now());
    return Number.isFinite(v) ? v : Date.now();
  }

  _readDoc() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') return freshDoc(this._nowMs());
      throw new SharedCoalescerError('shared_coalescer_unreadable', 'shared coalescer authority file is unreadable');
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      throw new SharedCoalescerError('shared_coalescer_corrupt', 'shared coalescer authority is corrupt; failing closed without reset');
    }
    if (!validateDoc(parsed)) throw new SharedCoalescerError('shared_coalescer_corrupt', 'shared coalescer authority failed schema validation; failing closed without reset');
    return parsed;
  }

  _mutate(fn) {
    try {
      return withFileLock(this.lockFile, () => {
        const doc = this._readDoc();
        const nowMs = this._nowMs();
        const result = fn(doc, nowMs);
        this._prune(doc, nowMs, result?.keepKeyHash || null);
        doc.updated_at_ms = nowMs;
        writeJsonAtomic(this.file, doc);
        this.corrupt = false;
        this.lastError = null;
        return result;
      }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        this.corrupt = true; this.lastError = 'shared_coalescer_lock_timeout';
        throw new SharedCoalescerError('shared_coalescer_unavailable', 'shared coalescer lock timed out; failing closed');
      }
      if (e instanceof SharedCoalescerError) { this.corrupt = true; this.lastError = e.code; }
      throw e;
    }
  }

  _prune(doc, nowMs, keepKeyHash = null) {
    for (const [kh, e] of Object.entries(doc.entries)) {
      if (kh === keepKeyHash || !e || typeof e !== 'object') { if (kh !== keepKeyHash && kh !== null) delete doc.entries[kh]; continue; }
      if (e.state === 'done') {
        const age = nowMs - Number(e.completed_at_ms || 0);
        if (age < 0) {
          // Clock moved backwards against a future completion timestamp: bounded conservative prune.
          if (Math.abs(age) > this.maxFreshnessMs) delete doc.entries[kh];
          continue;
        }
        const ttl = Math.min(this.maxFreshnessMs, Math.max(0, Number(e.freshness_ms) || 0));
        if (ttl <= 0 || age >= ttl) delete doc.entries[kh];
      } else if (e.state === 'inflight') {
        if (ownerDead(e) || Number(e.lease_until_ms || 0) <= nowMs) delete doc.entries[kh];
      } else delete doc.entries[kh];
    }
    const keys = Object.keys(doc.entries);
    if (keys.length > this.maxEntries) {
      const removable = keys.map(k => ({ k, t: doc.entries[k].state === 'done' ? doc.entries[k].completed_at_ms : Infinity }))
        .filter(x => Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
      while (Object.keys(doc.entries).length > this.maxEntries && removable.length) delete doc.entries[removable.shift().k];
    }
  }

  _claim(doc, keyHash, { freshnessMs, executionId, token }) {
    doc.ownership_version += 1;
    const fence = doc.ownership_version;
    const nowMs = this._nowMs();
    doc.entries[keyHash] = {
      state: 'inflight', fence, owner_token: token, owner_pid: process.pid,
      lease_until_ms: nowMs + this.leaseMs, created_at_ms: nowMs,
      execution_id: executionId, freshness_ms: freshnessMs,
    };
    doc.stats.executions += 1;
    return fence;
  }

  /**
   * Run equivalent read-only work at most once across processes within the freshness window.
   * @param {{key:string, freshnessMs?:number, waitMs?:number, shareable?:boolean}} req
   * @param {(ctx:{signal:AbortSignal, executionId:string, keyHash:string}) => any} executor
   */
  async run(req = {}, executor) {
    if (!req || typeof req.key !== 'string' || !req.key) return { ok: false, code: 'invalid_shared_coalescer_request' };
    if (typeof executor !== 'function') return { ok: false, code: 'executor_required' };
    const keyHash = sha(req.key);
    const freshnessMs = Math.max(0, Math.min(this.maxFreshnessMs, Math.floor(Number(req.freshnessMs) || 0)));
    const waitLimit = Math.max(this.pollMs * 2, Math.min(30000, Number(req.waitMs) > 0 ? Number(req.waitMs) : this.waitTimeoutMs));
    const token = `${process.pid}:${crypto.randomUUID()}`;
    const executionId = crypto.randomUUID();
    const start = this._nowMs();
    let waits = 0;

    for (;;) {
      let step;
      try {
        step = this._mutate((doc, nowMs) => {
          const existing = doc.entries[keyHash];
          if (existing && existing.state === 'done') {
            const fresh = freshnessMs > 0 && existing.freshness_ms > 0 && nowMs >= existing.completed_at_ms && (nowMs - existing.completed_at_ms) < Math.min(freshnessMs, existing.freshness_ms);
            if (fresh && existing.shareable === true && existing.result !== undefined) {
              doc.stats.cache_hits += 1;
              return { action: 'done', result: existing.result, execution_id: existing.execution_id, fence: existing.fence };
            }
          }
          if (existing && existing.state === 'inflight' && existing.owner_token !== token && existing.fence !== undefined && !ownerDead(existing) && Number(existing.lease_until_ms || 0) > nowMs) {
            doc.stats.coalesced += 1;
            return { action: 'wait', wait_until_ms: existing.lease_until_ms };
          }
          if (existing && existing.state === 'inflight') {
            // Expired owner or dead owner process: take over with a new, higher fence.
            if (existing.owner_token !== token) doc.stats.takeovers += 1;
          }
          const fence = this._claim(doc, keyHash, { freshnessMs, executionId, token });
          return { action: 'execute', fence };
        });
      } catch (e) {
        if (e instanceof SharedCoalescerError) return { ok: false, code: e.code, status: e.statusCode };
        throw e;
      }

      if (step.action === 'done') {
        return { ok: true, result: step.result, coalesced: true, cache_hit: true, execution_id: step.execution_id, fence: step.fence, shared: true };
      }
      if (step.action === 'wait') {
        waits += 1;
        if (this._nowMs() - start > waitLimit) return { ok: false, code: 'shared_coalescer_wait_timeout', waited_ms: this._nowMs() - start, waits };
        await sleep(Math.min(this.pollMs + Math.floor(Math.random() * 4), 25));
        continue;
      }

      // Leader execution outside the lock.
      const controller = new AbortController();
      let result;
      try {
        result = await executor({ signal: controller.signal, executionId, keyHash });
      } catch (err) {
        try {
          this._mutate(doc => {
            const e = doc.entries[keyHash];
            if (e && e.state === 'inflight' && e.owner_token === token && e.fence === step.fence) {
              delete doc.entries[keyHash];
              doc.stats.failed += 1;
            }
          });
        } catch {}
        throw err;
      }
      const clean = makeShareableResult(result);
      const wantShare = req.shareable !== false && clean.shareable;
      try {
        const finish = this._mutate(doc => {
          const e = doc.entries[keyHash];
          if (!e || e.state !== 'inflight' || e.owner_token !== token || e.fence !== step.fence) {
            doc.stats.rejected_stale_owner += 1;
            return { stale: true, current_fence: e?.fence ?? null, state: e?.state ?? null };
          }
          if (!wantShare) {
            delete doc.entries[keyHash];
            doc.stats.completed += 1;
            return { stale: false, shared: false };
          }
          e.state = 'done';
          e.completed_at_ms = this._nowMs();
          e.freshness_ms = freshnessMs;
          e.shareable = true;
          e.result = clean.result;
          e.result_digest = clean.digest;
          e.result_bytes = clean.bytes;
          delete e.lease_until_ms;
          doc.stats.completed += 1;
          return { stale: false, shared: true };
        });
        if (finish.stale) {
          return {
            ok: false, code: 'shared_coalescer_stale_owner', overwritten: false,
            this_fence: step.fence, current_fence: finish.current_fence, coalesced: false, shared: false,
          };
        }
        return {
          ok: true, result, coalesced: false, cache_hit: false, execution_id: executionId,
          fence: step.fence, shared: finish.shared === true, waits,
        };
      } catch (e) {
        if (e instanceof SharedCoalescerError) return { ok: false, code: e.code, status: e.statusCode };
        throw e;
      }
    }
  }

  /** Read-only sanitized status. Corrupt file fails closed with corrupt:true and is not rewritten. */
  status() {
    try {
      const doc = this._readDoc();
      return { schema: SHARED_COALESCER_SCHEMA, corrupt: false, ownership_version: doc.ownership_version, entries: Object.keys(doc.entries).length, stats: { ...doc.stats } };
    } catch (e) {
      this.corrupt = true; this.lastError = e.code || 'shared_coalescer_corrupt';
      return { schema: SHARED_COALESCER_SCHEMA, corrupt: true, code: this.lastError, ownership_version: null, entries: null, stats: null };
    }
  }
}

export default SharedReadCoalescer;
