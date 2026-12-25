/**
 * E40 — coalesce equivalent concurrent read-only work under the same authority + freshness bound.
 *
 * Key dimensions (any difference separates work): authenticated principal, workspace, project,
 * source, conversation, operation/recipe + version, canonical query/params, data version, time
 * scope and freshness bound. Write/chat-send/click operations are rejected and never coalesced.
 * Each subscriber has its own cancellation; one cancelling never drops another's response.
 */
import crypto from 'node:crypto';

export const READ_COALESCER_SCHEMA = 'nex.readCoalescer.v1';

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
function sha(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function abortError() {
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted', 'AbortError');
  const e = new Error('The operation was aborted'); e.name = 'AbortError'; return e;
}

const WRITE_RE = /(^|[._:-])(send|chat_send|write|click|fill|type|submit|press|delete|upload|scroll|navigate|goto)([._:-]|$)/i;
const READONLY_OPERATIONS = new Set(['snapshot.read', 'recipe.run', 'page.read', 'targeted.read']);

export function validateReadOnlyQuery(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return { ok: false, code: 'invalid_query', status: 400 };
  if (req.read_only !== true) return { ok: false, code: 'read_only_required', status: 400, message: 'read-only operation must explicitly declare read_only:true' };
  const operation = typeof req.operation === 'string' ? req.operation.trim().toLowerCase() : '';
  if (!operation) return { ok: false, code: 'operation_required', status: 400 };
  if (WRITE_RE.test(operation) || !READONLY_OPERATIONS.has(operation)) return { ok: false, code: 'not_read_only', status: 400, operation };
  return { ok: true, operation };
}

export function buildCoalesceKey(req, { principal, operation }) {
  const freshnessMs = Math.max(0, Math.min(30000, Math.floor(Number(req.freshness_ms) || 0)));
  const boundary = {
    schema: READ_COALESCER_SCHEMA,
    principal: String(principal || ''),
    workspace: req.workspace ?? null,
    project: req.project ?? null,
    source: req.source ?? null,
    conversation: req.conversation ?? null,
    operation,
    recipe_id: req.recipe_id ?? null,
    recipe_version: req.recipe_version ?? null,
    query: req.query ?? req.params ?? null,
    payload_digest: req.payload_digest ?? null,
    data_version: req.data_version ?? null,
    time_scope: req.time_scope ?? null,
    freshness_ms: freshnessMs,
  };
  return { key: sha(canonical(boundary)), freshnessMs, boundary };
}

export class ReadCoalescer {
  constructor({ now = Date.now, maxFreshnessMs = 30000, maxCacheEntries = 128, maxInflight = 64 } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxFreshnessMs = Math.max(0, Math.min(300000, Number(maxFreshnessMs) || 30000));
    this.maxCacheEntries = Math.max(1, Math.min(2000, Number(maxCacheEntries) || 128));
    this.maxInflight = Math.max(1, Math.min(1000, Number(maxInflight) || 64));
    this.inflight = new Map();
    this.cache = new Map();
    this.stats = { executions: 0, coalesced: 0, cache_hits: 0, cancelled: 0, rejected_not_read_only: 0, rejected_invalid: 0, subscribers: 0, completed: 0, failed: 0 };
  }

  _nowMs() { const v = Number(this.now()); return Number.isFinite(v) ? v : Date.now(); }

  _pruneCache(nowMs) {
    for (const [key, entry] of this.cache) {
      if (entry.completedAt + entry.freshnessMs <= nowMs) this.cache.delete(key);
    }
    if (this.cache.size > this.maxCacheEntries) {
      const sorted = [...this.cache.entries()].sort((a, b) => a[1].completedAt - b[1].completedAt);
      while (this.cache.size > this.maxCacheEntries && sorted.length) this.cache.delete(sorted.shift()[0]);
    }
  }

  _attachWaiter(entry, signal, isLeader) {
    this.stats.subscribers += 1;
    entry.activeWaiters += 1;
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        resolve: value => { if (settled) return; settled = true; cleanup(); resolve(value); },
        reject: err => { if (settled) return; settled = true; cleanup(); reject(err); },
      };
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        entry.waiters.delete(waiter);
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        this.stats.cancelled += 1;
        if (entry.waiters.has(waiter)) {
          entry.waiters.delete(waiter);
          entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        }
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        // Only abort the shared work when nobody is left waiting. Other subscribers keep their
        // result even if this one cancels.
        if (entry.activeWaiters === 0 && !entry.settled) entry.controller.abort();
        reject(abortError());
      };
      const onAbort = onCancel;
      if (signal) {
        if (signal.aborted) { onCancel(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.waiters.add(waiter);
    });
  }

  async request(req, executor, { principal = null, signal = null } = {}) {
    const valid = validateReadOnlyQuery(req);
    if (!valid.ok) {
      if (valid.code === 'not_read_only') this.stats.rejected_not_read_only += 1; else this.stats.rejected_invalid += 1;
      return { ok: false, code: valid.code, status: valid.status, ...(valid.operation ? { operation: valid.operation } : {}) };
    }
    if (typeof principal !== 'string' || !principal) return { ok: false, code: 'principal_required', status: 401 };
    if (typeof executor !== 'function') return { ok: false, code: 'executor_required', status: 500 };
    const nowMs = this._nowMs();
    this._pruneCache(nowMs);
    const { key, freshnessMs, boundary } = buildCoalesceKey(req, { principal, operation: valid.operation });
    const boundedFreshness = Math.min(freshnessMs, this.maxFreshnessMs);
    if (signal && signal.aborted) {
      this.stats.cancelled += 1;
      return { ok: false, code: 'client_aborted', status: 499 };
    }
    // Recent completed read within the same freshness bound -> single execution result reuse.
    if (boundedFreshness > 0) {
      const cached = this.cache.get(key);
      if (cached && cached.freshnessMs === boundedFreshness && (nowMs - cached.completedAt) < boundedFreshness) {
        this.stats.cache_hits += 1;
        return { ok: true, result: cached.result, coalesced: true, cache_hit: true, execution_id: cached.id };
      }
    }
    let entry = this.inflight.get(key);
    let isLeader = false;
    if (entry) {
      this.stats.coalesced += 1;
    } else {
      if (this.inflight.size >= this.maxInflight) return { ok: false, code: 'coalescer_busy', status: 503 };
      isLeader = true;
      entry = {
        id: crypto.randomUUID(), key, freshnessMs: boundedFreshness, boundary,
        controller: new AbortController(), waiters: new Set(), activeWaiters: 0,
        createdAt: nowMs, settled: false,
      };
      this.inflight.set(key, entry);
      this.stats.executions += 1;
      const exec = entry;
      exec.run = Promise.resolve()
        .then(() => executor({ signal: exec.controller.signal, executionId: exec.id, keyHash: key.slice(0, 16) }))
        .then(result => {
          exec.settled = true;
          this.stats.completed += 1;
          if (this.inflight.get(key) === exec) this.inflight.delete(key);
          if (!exec.controller.signal.aborted && exec.freshnessMs > 0) {
            this.cache.set(key, { id: exec.id, result, completedAt: this._nowMs(), freshnessMs: exec.freshnessMs });
            this._pruneCache(this._nowMs());
          }
          for (const w of [...exec.waiters]) w.resolve({ ok: true, result, execution_id: exec.id });
        }, err => {
          exec.settled = true;
          this.stats.failed += 1;
          if (this.inflight.get(key) === exec) this.inflight.delete(key);
          const wrapped = err instanceof Error ? err : new Error(String(err));
          for (const w of [...exec.waiters]) w.reject(wrapped);
        });
    }
    try {
      const res = await this._attachWaiter(entry, signal, isLeader);
      return { ...res, coalesced: res.coalesced !== undefined ? res.coalesced : !isLeader, cache_hit: res.cache_hit === true };
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, code: 'client_aborted', status: 499 };
      throw e;
    }
  }

  status() {
    this._pruneCache(this._nowMs());
    return {
      schema: READ_COALESCER_SCHEMA,
      inflight: this.inflight.size,
      cache_entries: this.cache.size,
      max_cache_entries: this.maxCacheEntries,
      max_freshness_ms: this.maxFreshnessMs,
      stats: { ...this.stats },
    };
  }
}
