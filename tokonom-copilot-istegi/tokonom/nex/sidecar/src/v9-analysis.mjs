/**
 * TV9-N-1225 — W08 read-only analysis sharing: single producer / multiple consumers layered on the
 * V8/V7 fenced ownership manager. Results are opaque digests/evidence refs only (no code/raw text).
 * TTL expiry, owner loss/new fence, stale worker late result, restart cache, out-of-order fence events,
 * waiter cancellation and offline local-only access are handled without opening any network connection.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const REF_RE = /^sha256:[a-f0-9]{64}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const FORBIDDEN = new Set(['raw', 'code', 'content', 'text', 'analysis', 'summary', 'conversation', 'clipboard', 'credentials', 'token']);

export class V9AnalysisHub {
  constructor({ workflow, file = null, now = Date.now, defaultTtlMs = 30000, maxEntries = 200, offline = false } = {}) {
    if (!workflow || typeof workflow.claimTask !== 'function' || typeof workflow.setPhase !== 'function') throw new Error('V8/V7 workflow manager required');
    this.workflow = workflow; this.file = file ? path.resolve(file) : null; this._now = typeof now === 'function' ? now : Date.now;
    this.defaultTtlMs = Math.max(100, Math.min(3600000, Number(defaultTtlMs) || 30000));
    this.maxEntries = Math.max(1, Math.min(2000, Number(maxEntries) || 200)); this.offline = offline === true;
    this.cache = new Map(); this.inflight = new Map(); this.fenceHigh = new Map(); this.waiters = new Map();
    this.counters = { producers_claimed: 0, computes: 0, cache_hits: 0, shared_consumers: 0, publishes: 0, stale_late_rejected: 0, ttl_expired: 0, waiter_cancelled: 0, out_of_order_ignored: 0, offline_remote_blocked: 0, acl_denied: 0, restarts_loaded: 0, raw_rejected: 0 };
    this._load();
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isObj(data) || data.schema !== 'nex.v9.analysisCache.v1' || !isObj(data.entries)) return;
      const now = this._nowMs();
      for (const [k, e] of Object.entries(data.entries)) {
        if (!isObj(e) || e.key !== k || typeof e.digest !== 'string' || !DIGEST_RE.test(e.digest) || !Number.isSafeInteger(e.expiresAt)) continue;
        if (e.expiresAt > now) this.cache.set(k, { ...e });
      }
      this.counters.restarts_loaded += 1;
    } catch { /* corrupt cache fails closed to empty local cache without overwriting file */ }
  }
  _save() {
    if (!this.file) return;
    while (this.cache.size > this.maxEntries) {
      const oldest = [...this.cache.values()].sort((a, b) => a.producedAt - b.producedAt)[0];
      if (!oldest) break; this.cache.delete(oldest.key);
    }
    const dir = path.dirname(this.file); fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.v9-analysis-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ schema: 'nex.v9.analysisCache.v1', saved_at_ms: this._nowMs(), entries: Object.fromEntries(this.cache) }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);
  }
  status() { return { ...this.counters, cache_entries: this.cache.size, in_flight: this.inflight.size, offline: this.offline, network_sockets_opened: 0, raw_result_stored: false }; }

  _keyOf({ analysisId, revision, scope }) { return `${analysisId}|${revision}|${scope}`; }
  _taskIdOf(key) { return `ana-${sha(key).slice(0, 40)}`; }
  _authorize(req) {
    const r = isObj(req) ? req : {};
    if (!ID_RE.test(String(r.analysisId || '')) || !Number.isSafeInteger(r.revision) || r.revision < 1 || !ID_RE.test(String(r.scope || '')) || !ID_RE.test(String(r.consumer || ''))) return { ok: false, code: 'invalid_analysis_request' };
    const acl = isObj(r.acl) ? r.acl : null;
    if (!acl || acl.allowed !== true) { this.counters.acl_denied += 1; return { ok: false, code: 'acl_denied' }; }
    if (acl.scope !== r.scope) { this.counters.acl_denied += 1; return { ok: false, code: 'scope_mismatch' }; }
    if (acl.revision !== undefined && acl.revision !== r.revision) { this.counters.acl_denied += 1; return { ok: false, code: 'acl_revision_mismatch' }; }
    if (this.offline && r.remote === true) { this.counters.offline_remote_blocked += 1; return { ok: false, code: 'offline_remote_consumer_blocked' }; }
    return { ok: true, key: this._keyOf(r) };
  }
  _cacheEntry(key) {
    const e = this.cache.get(key);
    if (!e) return null;
    if (e.expiresAt <= this._nowMs()) { this.cache.delete(key); this.counters.ttl_expired += 1; return null; }
    return e;
  }
  _safeResult(e, extra = {}) {
    return { ok: true, analysisId: e.analysisId, revision: e.revision, scope: e.scope, digest: e.digest, evidenceRef: e.evidenceRef || null, producedBy: e.producedBy, fence: e.fence, expiresAt: e.expiresAt, raw_content_returned: false, ...extra };
  }
  /** Explicit producer claim (used by analyze and by owner-loss tests). */
  claimProducer(req) {
    const auth = this._authorize(req);
    if (!auth.ok) return auth;
    const producer = req.producer || req.consumer;
    if (!ID_RE.test(String(producer || ''))) return { ok: false, code: 'invalid_producer' };
    const ttlMs = Number.isSafeInteger(req.ttlMs) && req.ttlMs >= 50 ? Math.min(3600000, req.ttlMs) : this.defaultTtlMs;
    const taskId = this._taskIdOf(auth.key);
    const claim = this.workflow.claimTask({ taskId, owner: producer, session: req.scope, revision: req.revision, ttlMs });
    if (!claim.ok) return { ok: false, code: claim.code || 'producer_claim_failed', owner_instance: claim.owner_instance || null };
    this.fenceHigh.set(auth.key, Math.max(this.fenceHigh.get(auth.key) || 0, claim.fence));
    this.counters.producers_claimed += 1;
    return { ok: true, key: auth.key, taskId, producer, fence: claim.fence, revision: req.revision, scope: req.scope, ttlMs, takeover: claim.takeover === true, renewed: claim.renewed === true };
  }
  publish(req) {
    const auth = this._authorize(req);
    if (!auth.ok) return auth;
    const producer = req.producer || req.consumer;
    if (!ID_RE.test(String(producer || ''))) return { ok: false, code: 'invalid_producer' };
    if (isObj(req.result)) {
      for (const k of Object.keys(req.result)) if (FORBIDDEN.has(String(k).toLowerCase())) { this.counters.raw_rejected += 1; return { ok: false, code: 'raw_result_not_allowed' }; }
    }
    const result = isObj(req.result) ? req.result : req;
    const digest = result.digest, evidenceRef = result.evidenceRef ?? null;
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) return { ok: false, code: 'invalid_result_digest' };
    if (evidenceRef !== null && (typeof evidenceRef !== 'string' || !REF_RE.test(evidenceRef))) return { ok: false, code: 'invalid_evidence_ref' };
    if (!Number.isSafeInteger(req.fence) || req.fence < 1) return { ok: false, code: 'missing_fence' };
    const ttlMs = Number.isSafeInteger(req.ttlMs) && req.ttlMs >= 50 ? Math.min(3600000, req.ttlMs) : this.defaultTtlMs;
    const taskId = this._taskIdOf(auth.key);
    // Fence/lease revalidation through V7/V8 workflow ownership; stale worker late write is rejected.
    const set = this.workflow.setPhase({ taskId, owner: producer, fence: req.fence, session: req.scope, revision: req.revision, phase: 'delivery-validation', digest });
    if (!set.ok) {
      const stale = ['stale_owner', 'stale_fence', 'lease_expired'].includes(set.code);
      if (stale) this.counters.stale_late_rejected += 1;
      return { ok: false, code: stale ? 'stale_worker_late_result' : (set.code || 'publish_failed'), detail_code: set.code || null };
    }
    const high = this.fenceHigh.get(auth.key) || 0;
    if (req.fence < high) { this.counters.out_of_order_ignored += 1; return { ok: false, code: 'out_of_order_old_fence_ignored' }; }
    const now = this._nowMs();
    const entry = { key: auth.key, analysisId: req.analysisId, revision: req.revision, scope: req.scope, digest, evidenceRef, producedBy: producer, fence: req.fence, producedAt: now, expiresAt: now + ttlMs, ttlMs };
    this.cache.set(auth.key, entry); this.counters.publishes += 1; this._save();
    return { ok: true, ...this._safeResult(entry), published: true, raw_content_stored: false };
  }
  consume(req) {
    const auth = this._authorize(req);
    if (!auth.ok) return auth;
    const e = this._cacheEntry(auth.key);
    if (!e) return { ok: false, code: 'cache_miss' };
    this.counters.cache_hits += 1;
    return this._safeResult(e, { cache_hit: true, computes: 0 });
  }
  cancelWaiter(waiterId) {
    const w = this.waiters.get(waiterId);
    if (!w) return { ok: false, code: 'waiter_not_found' };
    if (!w.done) { w.canceled = true; this.counters.waiter_cancelled += 1; try { w.resolve({ ok: false, code: 'waiter_cancelled', canceled: true, raw_content_returned: false }); } catch {} }
    return { ok: true, waiterId, canceled: true };
  }
  async analyze(req = {}) {
    const auth = this._authorize(req);
    if (!auth.ok) return auth;
    const cached = this._cacheEntry(auth.key);
    if (cached) { this.counters.cache_hits += 1; return this._safeResult(cached, { cache_hit: true, computes: 0, shared: false }); }
    if (this.offline && this.workflow.coordinatorAvailable === false && !this.inflight.has(auth.key)) {
      const existing = this.inflight.get(auth.key);
      if (!existing) return { ok: false, code: 'offline_coordinator_unavailable_cache_miss' };
    }
    if (this.inflight.has(auth.key)) {
      const flight = this.inflight.get(auth.key);
      this.counters.shared_consumers += 1;
      const waiter = { canceled: false, resolve: null, done: false };
      const waiting = new Promise(resolve => { waiter.resolve = resolve; });
      const waiterId = typeof req.waiterId === 'string' && ID_RE.test(req.waiterId) ? req.waiterId : null;
      if (waiterId) this.waiters.set(waiterId, waiter);
      let signalAbort = null;
      if (req.signal && typeof req.signal.addEventListener === 'function') { signalAbort = () => { if (!waiter.done) { waiter.canceled = true; this.counters.waiter_cancelled += 1; waiter.resolve({ ok: false, code: 'waiter_cancelled', canceled: true }); } }; if (req.signal.aborted) signalAbort(); else req.signal.addEventListener('abort', signalAbort, { once: true }); }
      const res = await Promise.race([flight.promise, waiting]);
      waiter.done = true; if (waiterId) this.waiters.delete(waiterId);
      if (req.signal && signalAbort) { try { req.signal.removeEventListener('abort', signalAbort); } catch {} }
      if (waiter.canceled || res?.code === 'waiter_cancelled') return { ok: false, code: 'waiter_cancelled', canceled: true, raw_content_returned: false };
      // Each consumer revalidates ACL/revision after waiting and before receiving the result.
      const reauth = this._authorize(req);
      if (!reauth.ok) return reauth;
      if (typeof req.revalidateAcl === 'function') { let ok = false; try { ok = req.revalidateAcl() === true; } catch { ok = false; } if (!ok) { this.counters.acl_denied += 1; return { ok: false, code: 'acl_revoked_after_wait' }; } }
      if (!res || res.ok !== true) return res || { ok: false, code: 'producer_failed' };
      return { ...res, shared: true, computes: 0, cache_hit: false };
    }
    const producer = req.producer || req.consumer;
    const claim = this.claimProducer({ ...req, producer });
    if (!claim.ok) return claim;
    const flight = { promise: null };
    this.inflight.set(auth.key, flight);
    flight.promise = (async () => {
      try {
        let computed;
        try { computed = typeof req.compute === 'function' ? await req.compute({ analysisId: req.analysisId, revision: req.revision, scope: req.scope, fence: claim.fence }) : (isObj(req.result) ? req.result : null); }
        catch (e) { return { ok: false, code: 'compute_failed', detail: typeof e?.code === 'string' && ID_RE.test(e.code) ? e.code : 'compute_exception' }; }
        if (!isObj(computed) || typeof computed.digest !== 'string' || !DIGEST_RE.test(computed.digest)) return { ok: false, code: 'compute_result_invalid' };
        const pub = this.publish({ analysisId: req.analysisId, revision: req.revision, scope: req.scope, consumer: req.consumer, producer, acl: req.acl, fence: claim.fence, ttlMs: req.ttlMs, result: { digest: computed.digest, evidenceRef: computed.evidenceRef ?? null } });
        if (!pub.ok) return pub;
        this.counters.computes += 1;
        return { ...pub, cache_hit: false, computes: 1, shared: false };
      } finally { this.inflight.delete(auth.key); }
    })();
    const result = await flight.promise;
    return result;
  }
  /** Out-of-order event consumer: only highest fence accepted; older fences ignored. */
  noteEvent(ev = {}) {
    if (!isObj(ev) || typeof ev.key !== 'string' || !Number.isSafeInteger(ev.fence)) return { ok: false, code: 'invalid_fence_event' };
    const high = this.fenceHigh.get(ev.key) || 0;
    if (ev.fence < high) { this.counters.out_of_order_ignored += 1; return { ok: false, code: 'out_of_order_old_fence_ignored', ignored: true }; }
    this.fenceHigh.set(ev.key, ev.fence);
    return { ok: true, accepted: true, key: ev.key, fence: ev.fence };
  }
  setOffline(offline) { this.offline = offline === true; return { ok: true, offline: this.offline }; }
}

export default { V9AnalysisHub };
