/**
 * TV8-N-1225 — local memory helpers: negative-result cache, anonymous transport packet,
 * and V8 idempotency/anti-takeover guard layered on the V7 fenced ownership manager.
 * Never stores raw summaries/conversation/code/clipboard/credentials.
 */
import crypto from 'node:crypto';

const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const REF_RE = /^(?:sha256:[a-f0-9]{64}|ev:[A-Za-z0-9_.:-]{1,160})$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const FORBIDDEN_KEYS = new Set([
  'summary', 'conversation', 'conversations', 'messages', 'message', 'prompt', 'content', 'contents',
  'code', 'clipboard', 'credentials', 'credential', 'token', 'secret', 'password', 'cookie', 'cookies',
  'html', 'dom', 'text', 'file_content', 'filecontent', 'raw', 'authorization', 'api_key', 'apikey', 'url', 'path',
]);
function findForbidden(v, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(v)) { for (const x of v) { const f = findForbidden(x, depth + 1); if (f) return f; } return null; }
  if (isObj(v)) {
    for (const [k, val] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.has(String(k).toLowerCase())) return String(k);
      const f = findForbidden(val, depth + 1); if (f) return f;
    }
  }
  return null;
}

export class V8NegativeCache {
  constructor({ now = Date.now, defaultTtlMs = 30000, maxTtlMs = 60000, maxEntries = 200 } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.defaultTtlMs = Math.max(100, Math.min(60000, Number(defaultTtlMs) || 30000));
    this.maxTtlMs = Math.max(this.defaultTtlMs, Math.min(60000, Number(maxTtlMs) || 60000));
    this.maxEntries = Math.max(1, Math.min(2000, Number(maxEntries) || 200));
    this.entries = new Map();
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _key(rootCause, revision) { return sha(`${sha(String(rootCause))}:${revision}`); }
  _prune() {
    const now = this._nowMs();
    for (const [k, e] of this.entries) if (e.expires_at_ms <= now) this.entries.delete(k);
    while (this.entries.size > this.maxEntries) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].recorded_at_ms - b[1].recorded_at_ms)[0];
      if (!oldest) break; this.entries.delete(oldest[0]);
    }
  }
  record({ rootCause, revision, errorCode, evidenceRef = null, ttlMs } = {}) {
    if (typeof rootCause !== 'string' || !rootCause.trim() || rootCause.length > 200) return { ok: false, code: 'invalid_root_cause' };
    if (!Number.isSafeInteger(revision) || revision < 0) return { ok: false, code: 'invalid_revision' };
    if (typeof errorCode !== 'string' || !ID_RE.test(errorCode)) return { ok: false, code: 'invalid_error_code' };
    const ttl = Math.max(100, Math.min(this.maxTtlMs, Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : this.defaultTtlMs));
    const now = this._nowMs();
    const key = this._key(rootCause, revision);
    const entry = {
      key, rootCauseHash: sha(rootCause), revision, errorCode,
      evidenceRef: typeof evidenceRef === 'string' && REF_RE.test(evidenceRef) ? evidenceRef : null,
      recorded_at_ms: now, expires_at_ms: now + ttl, ttl_ms: ttl,
    };
    this.entries.set(key, entry); this._prune();
    return { ok: true, stored: true, key, expires_at_ms: entry.expires_at_ms, ttl_ms: ttl, raw_content_stored: false };
  }
  get({ rootCause, revision } = {}) {
    this._prune();
    if (typeof rootCause !== 'string' || !rootCause.trim() || !Number.isSafeInteger(revision)) return { hit: false, reason: 'invalid_key' };
    const key = this._key(rootCause, revision);
    const e = this.entries.get(key);
    if (!e) return { hit: false, reason: 'miss' };
    if (e.revision !== revision || e.rootCauseHash !== sha(rootCause)) return { hit: false, reason: 'key_mismatch' };
    if (e.expires_at_ms <= this._nowMs()) { this.entries.delete(key); return { hit: false, reason: 'expired' }; }
    return { hit: true, errorCode: e.errorCode, evidenceRef: e.evidenceRef, expires_at_ms: e.expires_at_ms, rootCauseHash: e.rootCauseHash, revision: e.revision, ttl_ms: e.ttl_ms, reused: true };
  }
  invalidate({ rootCause, revision, all = false, newData = false } = {}) {
    let removed = 0;
    if (all || newData) { removed = this.entries.size; this.entries.clear(); return { ok: true, removed, cleared_all: true, reason: newData ? 'new_data_arrived' : 'invalidate_all' }; }
    if (typeof rootCause === 'string' && Number.isSafeInteger(revision)) {
      const key = this._key(rootCause, revision); if (this.entries.delete(key)) removed = 1;
    } else if (Number.isSafeInteger(revision)) {
      for (const [k, e] of this.entries) if (e.revision === revision) { this.entries.delete(k); removed += 1; }
    } else if (typeof rootCause === 'string') {
      const h = sha(rootCause);
      for (const [k, e] of this.entries) if (e.rootCauseHash === h) { this.entries.delete(k); removed += 1; }
    }
    return { ok: true, removed, cleared_all: false };
  }
  status() { this._prune(); return { schema: 'nex.v8.negativeCache.status.v1', entries: this.entries.size, default_ttl_ms: this.defaultTtlMs, max_ttl_ms: this.maxTtlMs, short_ttl_only: true, keys_are_hashed: true, raw_content_stored: false }; }
}

export class V8AnonymousTransport {
  constructor({ now = Date.now } = {}) { this._now = typeof now === 'function' ? now : Date.now; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  exportPacket(input = {}) {
    if (!isObj(input)) return { ok: false, code: 'invalid_packet_input' };
    const forbidden = findForbidden(input);
    if (forbidden) return { ok: false, code: 'forbidden_raw_field', field: forbidden, raw_content_stored: false };
    const ids = Array.isArray(input.approvedIds) ? input.approvedIds : [];
    if (ids.length > 32 || !ids.every(x => typeof x === 'string' && ID_RE.test(x))) return { ok: false, code: 'invalid_approved_ids' };
    const versions = {};
    if (isObj(input.versions)) {
      for (const [k, v] of Object.entries(input.versions).slice(0, 32)) {
        if (!ID_RE.test(k)) continue;
        if (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(v)) versions[k] = v;
        else if (Number.isSafeInteger(v) && v >= 0) versions[k] = v;
      }
    }
    const metrics = {};
    if (isObj(input.metrics)) {
      for (const [k, v] of Object.entries(input.metrics).slice(0, 64)) {
        if (!KEY_RE.test(k)) continue;
        if (typeof v === 'boolean' || (Number.isFinite(v) && Math.abs(v) <= 1e12)) metrics[k] = v;
        else if (typeof v === 'string' && ['observed', 'blocked', 'unknown', 'keep', 'hold', 'deferred', 'ready'].includes(v)) metrics[k] = v;
      }
    }
    const refs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs : [];
    if (refs.length > 32 || !refs.every(x => typeof x === 'string' && REF_RE.test(x))) return { ok: false, code: 'invalid_evidence_refs' };
    const source = typeof input.source === 'string' && ID_RE.test(input.source) ? input.source : 'unknown';
    const runId = typeof input.runId === 'string' && ID_RE.test(input.runId) ? input.runId : 'unknown';
    return {
      ok: true, packet: {
        schema: 'nex.v8.anonymousTransport.v1', version: '8.0', run: 'TV8-1225',
        source, run_id: runId, approved_ids: ids.slice(), versions, metrics,
        evidence_refs: refs.slice(), exported_at_ms: this._nowMs(),
        contains_raw_content: false, authority_granted: false,
      },
    };
  }
  importPacket(packet) {
    if (!isObj(packet) || packet.schema !== 'nex.v8.anonymousTransport.v1' || String(packet.version) !== '8.0') return { ok: false, code: 'unknown_or_old_packet_contract', fallback: 'v7c', accepted_for_local_mapping: false };
    const forbidden = findForbidden(packet);
    if (forbidden) return { ok: false, code: 'forbidden_raw_field', field: forbidden, accepted_for_local_mapping: false };
    const ids = Array.isArray(packet.approved_ids) ? packet.approved_ids : null;
    if (!ids || ids.length > 32 || !ids.every(x => typeof x === 'string' && ID_RE.test(x))) return { ok: false, code: 'invalid_approved_ids' };
    const refs = Array.isArray(packet.evidence_refs) ? packet.evidence_refs : null;
    if (!refs || refs.length > 32 || !refs.every(x => typeof x === 'string' && REF_RE.test(x))) return { ok: false, code: 'invalid_evidence_refs' };
    const versions = {};
    if (isObj(packet.versions)) for (const [k, v] of Object.entries(packet.versions).slice(0, 32)) if (ID_RE.test(k) && ((typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(v)) || (Number.isSafeInteger(v) && v >= 0))) versions[k] = v;
    const metrics = {};
    if (isObj(packet.metrics)) for (const [k, v] of Object.entries(packet.metrics).slice(0, 64)) if (KEY_RE.test(k) && (typeof v === 'boolean' || Number.isFinite(v) || (typeof v === 'string' && ['observed', 'blocked', 'unknown', 'keep', 'hold', 'deferred', 'ready'].includes(v)))) metrics[k] = v;
    return {
      ok: true, accepted_for_local_mapping: true, requires_local_binding: true, requires_local_reverification: true,
      authority_granted: false, spending_authorized: false, normalized: {
        schema: packet.schema, version: '8.0', run: 'TV8-1225',
        source: typeof packet.source === 'string' && ID_RE.test(packet.source) ? packet.source : 'unknown',
        run_id: typeof packet.run_id === 'string' && ID_RE.test(packet.run_id) ? packet.run_id : 'unknown',
        approved_ids: ids.slice(), versions, metrics, evidence_refs: refs.slice(), contains_raw_content: false,
      },
    };
  }
}

/** Layered on V7 fenced ownership: adds idempotency key replay and blocks ambiguous remote takeover. */
export class V8OwnershipCoordinator {
  constructor({ workflow, now = Date.now, idempotencyTtlMs = 600000 } = {}) {
    if (!workflow) throw new Error('V7 workflow manager required');
    this.workflow = workflow;
    this._now = typeof now === 'function' ? now : Date.now;
    this.idempotencyTtlMs = Math.max(1000, Math.min(3600000, Number(idempotencyTtlMs) || 600000));
    this.idem = new Map();
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _prune() { const now = this._nowMs(); for (const [k, e] of this.idem) if (e.expires_at_ms <= now) this.idem.delete(k); }
  _payloadDigest(action, body) {
    const safe = {};
    for (const k of ['taskId', 'owner', 'session', 'revision', 'phase', 'step', 'ttlMs', 'scope', 'explicitUserResume', 'reason', 'outcome', 'digest', 'by']) if (body[k] !== undefined) safe[k] = body[k];
    return sha(JSON.stringify({ action, ...safe }));
  }
  _idempotent(action, body, fn) {
    const key = body.idempotencyKey ?? body.idempotency_key;
    if (key === undefined || key === null) return fn();
    if (typeof key !== 'string' || !ID_RE.test(key)) return { ok: false, code: 'invalid_idempotency_key' };
    this._prune();
    const digest = this._payloadDigest(action, body);
    const prior = this.idem.get(key);
    if (prior) {
      if (prior.digest !== digest) return { ok: false, code: 'idempotency_key_conflict', idempotency_replayed: false };
      return { ...prior.response, duplicate: true, idempotency_replayed: true, no_second_mutation: true };
    }
    const response = fn();
    if (response && response.ok === true) this.idem.set(key, { digest, response: { ...response }, expires_at_ms: this._nowMs() + this.idempotencyTtlMs });
    return response;
  }
  claim(body = {}) {
    return this._idempotent('claim', body, () => {
      const taskId = body.taskId ?? body.task_id;
      const current = this.workflow.getTask(taskId);
      if (current && current.owner_instance !== this.workflow.instanceId) {
        const leaseExpired = (current.lease_until_ms ?? 0) <= this._nowMs();
        if (leaseExpired || this.workflow.coordinatorAvailable === false) {
          return { ok: false, code: 'ambiguous_remote_ownership_no_takeover', existing_owner_instance: current.owner_instance, lease_expired: leaseExpired, no_takeover: true };
        }
      }
      return this.workflow.claimTask({
        taskId, owner: body.owner, session: body.session ?? null, revision: body.revision ?? 1,
        scope: body.scope ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null, takeOverExpired: body.takeOverExpired !== false,
      });
    });
  }
  action(body = {}) {
    const action = String(body.action || '');
    if (action === 'claim') return this.claim(body);
    const taskId = body.taskId ?? body.task_id;
    if (action === 'phase' || action === 'setPhase') return this._idempotent('phase', body, () => this.workflow.setPhase({ taskId, owner: body.owner, fence: body.fence ?? null, session: body.session ?? null, revision: body.revision ?? null, phase: body.phase, step: body.step ?? null, digest: body.digest ?? null }));
    if (action === 'renew') return this._idempotent('renew', body, () => this.workflow.renewLease({ taskId, owner: body.owner, fence: body.fence ?? null, session: body.session ?? null, revision: body.revision ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null }));
    if (action === 'cancel') return this._idempotent('cancel', body, () => this.workflow.cancel({ taskId, by: body.by || 'local_user', owner: body.owner ?? null, fence: body.fence ?? null, reason: body.reason || 'cancelled' }));
    if (action === 'resume') return this._idempotent('resume', body, () => this.workflow.resume({ taskId, owner: body.owner, session: body.session ?? null, revision: body.revision ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null, explicitUserResume: body.explicitUserResume === true }));
    if (action === 'canResume') return this.workflow.canResume(taskId, { session: body.session ?? null, revision: body.revision ?? null, explicitUserResume: body.explicitUserResume === true });
    if (action === 'uncertain') return this._idempotent('uncertain', body, () => this.workflow.markUncertain({ taskId, owner: body.owner ?? null, fence: body.fence ?? null, reason: body.reason || 'send_uncertain' }));
    if (action === 'reconcile') return this._idempotent('reconcile', body, () => this.workflow.reconcile({ taskId, outcome: body.outcome || 'not_sent', owner: body.owner ?? null, fence: body.fence ?? null, digest: body.digest ?? null }));
    if (action === 'coordinator') return this.workflow.setCoordinatorAvailable(body.available !== false);
    if (action === 'status') return { ok: true, task: this.workflow.getTask(taskId), summary: this.workflow.status(), idempotency_entries: this.idem.size };
    return { ok: false, code: 'unknown_ownership_action' };
  }
}

export default { V8NegativeCache, V8AnonymousTransport, V8OwnershipCoordinator };
