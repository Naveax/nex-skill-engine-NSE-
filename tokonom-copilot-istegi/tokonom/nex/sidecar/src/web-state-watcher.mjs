/**
 * E55 — model-free web state tracking built on existing V3 primitives (targeted-read, coalescer,
 * send-outcome guard, durable atomic JSON). Unchanged states never trigger a model turn; wait
 * deadlines are local; uncertain sends are never retried; late old-tab responses are rejected;
 * read-only state/results survive deadlines, disconnects, cancellation and process restart.
 *
 * V5 multi-process extension: every mutation reloads the durable state under a file lock, the
 * watch has a monotonically increasing ownership fence/lease, stale owners are fenced out, crashed
 * owners are recovered only after death/lease expiry, and corrupt state fails closed without reset.
 * Expired ownership/lease never grants resend rights for an uncertain send. Equivalent read-only
 * polls can be coalesced across processes through SharedReadCoalescer (bounded scalar results only).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createSnapshot, readTargeted } from './targeted-read.mjs';
import { ReadCoalescer } from './read-coalescer.mjs';
import { classifySendOutcome, guardResend } from './pc-use.mjs';
import { canonicalJson, withFileLock, writeJsonAtomic, LockTimeoutError } from './file-lock.mjs';
import { SharedReadCoalescer } from './shared-coalescer.mjs';

export const WATCH_SCHEMA = 'nex.webStateWatcher.v1';
export const WATCH_VERSION = 1;
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function smallScalar(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return typeof v === 'string' ? v.slice(0, 80) : null;
}
function smallStateObject(o) {
  if (!o || typeof o !== 'object') return null;
  const out = {};
  for (const k of ['status', 'revision', 'progress', 'phase', 'ready']) if (o[k] !== undefined) out[k] = smallScalar(o[k]);
  return Object.keys(out).length ? out : null;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
function freshDoc(nowMs) {
  return { schema: WATCH_SCHEMA, version: WATCH_VERSION, updated_at_ms: nowMs, next_seq: 1, ownership_version: 0, watches: {} };
}
function validateDoc(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schema !== WATCH_SCHEMA || parsed.version !== WATCH_VERSION) return false;
  if (!parsed.watches || typeof parsed.watches !== 'object' || Array.isArray(parsed.watches)) return false;
  return true;
}
function normalizeDoc(doc, nowMs) {
  if (!Number.isInteger(doc.ownership_version) || doc.ownership_version < 0) doc.ownership_version = 0;
  if (!Number.isInteger(doc.next_seq) || doc.next_seq < 1) doc.next_seq = 1;
  for (const w of Object.values(doc.watches)) {
    if (!Array.isArray(w.events)) w.events = [];
    if (!Number.isInteger(w.total_observations)) w.total_observations = 0;
    if (!Number.isInteger(w.unchanged_repeats)) w.unchanged_repeats = 0;
    if (!Number.isInteger(w.model_turns)) w.model_turns = 0;
    if (w.owner !== undefined && (!w.owner || typeof w.owner !== 'object')) delete w.owner;
  }
  return doc;
}

export class WebStateWatcher {
  constructor({
    stateFile = null, coalescer = null, now = Date.now, defaultDeadlineMs = 30000, maxWatches = 100,
    ownerLeaseMs = 30000, sharedCoalescer = null, sharedCoalescerFile = null, sharedCoalescing = true,
    autoClaimSamePid = true, sharedPollFreshnessMs = 1000,
  } = {}) {
    this.stateFile = stateFile ? path.resolve(stateFile) : null;
    this.lockFile = this.stateFile ? `${this.stateFile}.lock` : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.coalescer = coalescer || new ReadCoalescer({ now: () => this._now(), maxFreshnessMs: 1000 });
    this.ownerLeaseMs = Math.max(100, Math.min(3600000, Number(ownerLeaseMs) || 30000));
    this.sharedPollFreshnessMs = Math.max(0, Math.min(30000, Number(sharedPollFreshnessMs) || 0));
    this.instanceId = crypto.randomUUID();
    this.pid = process.pid;
    this.defaultDeadlineMs = Math.max(50, Math.min(3600000, Number(defaultDeadlineMs) || 30000));
    this.maxWatches = Math.max(1, Math.min(1000, Number(maxWatches) || 100));
    this.doc = freshDoc(this._nowMs());
    this.corrupt = false;
    this.loadError = null;
    this.sharedCoalescer = sharedCoalescer || (this.stateFile && sharedCoalescing !== false
      ? new SharedReadCoalescer({
          file: sharedCoalescerFile ? path.resolve(sharedCoalescerFile) : `${this.stateFile}.coalesce.json`,
          now: () => this._nowMs(), leaseMs: Math.max(150, Math.min(5000, Math.floor(this.ownerLeaseMs / 2) || 500)),
          maxFreshnessMs: Math.max(1000, this.sharedPollFreshnessMs || 0),
        })
      : null);
    if (this.stateFile) {
      let parsed = null;
      try {
        const raw = fs.readFileSync(this.stateFile, 'utf8');
        const obj = JSON.parse(raw);
        if (!validateDoc(obj)) throw new Error('schema');
        parsed = normalizeDoc(obj, this._nowMs());
        this.doc = parsed;
      } catch (e) {
        if (!e || e.code !== 'ENOENT') { this.corrupt = true; this.loadError = 'watch_state_corrupt'; return; }
      }
      // A new watcher instance in the same process supersedes the abandoned in-process instance so
      // V4-style sequential restart works; other live processes keep ownership until death/lease expiry.
      if (autoClaimSamePid && !this.corrupt) {
        try {
          this._locked((doc, now) => {
            let changed = false;
            for (const w of Object.values(doc.watches)) {
              if (w.owner && w.owner.pid === process.pid && w.owner.instance_id !== this.instanceId) {
                doc.ownership_version += 1;
                w.owner = { instance_id: this.instanceId, pid: process.pid, fence: doc.ownership_version, lease_until_ms: now + this.ownerLeaseMs };
                w.updated_at_ms = now;
                changed = true;
              }
            }
            return { changed };
          });
        } catch {}
      }
    }
  }

  _nowMs() { const v = Number(this._now()); return Number.isFinite(v) ? v : Date.now(); }

  _readDoc() {
    let raw;
    try { raw = fs.readFileSync(this.stateFile, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') return freshDoc(this._nowMs());
      throw new Error('watch_state_unreadable');
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error('watch_state_corrupt'); }
    if (!validateDoc(parsed)) throw new Error('watch_state_corrupt');
    return normalizeDoc(parsed, this._nowMs());
  }

  /** Run fn(doc, nowMs) atomically. In file mode reloads fresh state under the lock and writes once. */
  _locked(fn) {
    if (!this.stateFile) {
      const now = this._nowMs();
      const value = fn(this.doc, now);
      this.doc.updated_at_ms = now;
      return { ok: true, value };
    }
    if (this.corrupt) return { ok: false, code: 'watch_state_corrupt' };
    try {
      return withFileLock(this.lockFile, () => {
        let doc;
        try { doc = this._readDoc(); } catch (e) {
          this.corrupt = true;
          this.loadError = 'watch_state_corrupt';
          return { ok: false, code: 'watch_state_corrupt' };
        }
        const now = this._nowMs();
        const value = fn(doc, now);
        doc.updated_at_ms = now;
        writeJsonAtomic(this.stateFile, doc);
        this.doc = doc;
        return { ok: true, value };
      }, { timeoutMs: 2500, staleMs: 5000 });
    } catch (e) {
      if (e instanceof LockTimeoutError) return { ok: false, code: 'watch_state_locked' };
      return { ok: false, code: 'watch_state_error' };
    }
  }

  /** Read current state from disk without writing; corrupt state fails closed (never reset). */
  _refresh() {
    if (!this.stateFile) return this.doc;
    if (this.corrupt) return null;
    try {
      const doc = this._readDoc();
      this.doc = doc;
      return doc;
    } catch (e) {
      if (e && e.message === 'watch_state_corrupt') { this.corrupt = true; this.loadError = 'watch_state_corrupt'; }
      return null;
    }
  }

  _event(doc, watch, type, data = {}, nowMs = null) {
    const ev = { seq: doc.next_seq++, at_ms: nowMs !== null ? nowMs : this._nowMs(), type, ...data };
    watch.events.push(ev);
    if (watch.events.length > 30) watch.events.splice(0, watch.events.length - 30);
    return ev;
  }

  _ownerDead(w) { return !!(w.owner && Number.isInteger(w.owner.pid) && w.owner.pid > 0 && !pidAlive(w.owner.pid)); }
  _owns(w) { return !!(w.owner && w.owner.instance_id === this.instanceId); }

  /** Ensure this instance owns the watch (or takes over a dead/expired owner). Mutates owner fields. */
  _ensureOwner(doc, w, now, { explicitClaim = false, force = false } = {}) {
    if (!w.owner) {
      doc.ownership_version += 1;
      w.owner = { instance_id: this.instanceId, pid: process.pid, fence: doc.ownership_version, lease_until_ms: now + this.ownerLeaseMs };
      return { ok: true, claimed: 'new' };
    }
    if (w.owner.instance_id === this.instanceId) {
      w.owner.lease_until_ms = Math.max(Number(w.owner.lease_until_ms) || 0, now + this.ownerLeaseMs);
      return { ok: true, claimed: 'current' };
    }
    const leaseExpired = Number(w.owner.lease_until_ms || 0) <= now;
    if (explicitClaim) {
      if (!force && !leaseExpired && !this._ownerDead(w) && w.owner.pid !== process.pid) {
        return { ok: false, code: 'watch_owner_active', current_fence: w.owner.fence };
      }
    } else if (!leaseExpired && !this._ownerDead(w)) {
      return { ok: false, code: 'stale_watch_owner', current_fence: w.owner.fence };
    }
    doc.ownership_version += 1;
    const previous = w.owner.fence;
    w.owner = { instance_id: this.instanceId, pid: process.pid, fence: doc.ownership_version, lease_until_ms: now + this.ownerLeaseMs };
    return { ok: true, claimed: 'takeover', previous_fence: previous };
  }

  _view(w) {
    return {
      watch_id: w.watch_id, workspace: w.workspace, project: w.project, source: w.source,
      page_id: w.page_id, tab_id: w.tab_id, origin: w.origin, navigation_version: w.navigation_version,
      conversation_id: w.conversation_id, deadline_at_ms: w.deadline_at_ms, created_at_ms: w.created_at_ms,
      updated_at_ms: w.updated_at_ms, status: w.status, last_digest: w.last_digest, last_revision: w.last_revision,
      last_state: w.last_state, unchanged_repeats: w.unchanged_repeats, total_observations: w.total_observations,
      model_turns: w.model_turns, timed_out: w.timed_out, work_preserved: w.work_preserved,
      pending_send: w.pending_send ? { ...w.pending_send } : null, send_uncertain: w.send_uncertain,
      owner: w.owner ? { pid: w.owner.pid, fence: w.owner.fence, lease_until_ms: w.owner.lease_until_ms } : null,
      events_tail: w.events.slice(-5),
    };
  }

  _outcome(res) {
    if (res && res.ok) return res.value;
    return { ok: false, code: res?.code || 'watch_state_error' };
  }

  claimOwnership(watchId, { leaseMs = null, force = false } = {}) {
    const extra = leaseMs === null ? this.ownerLeaseMs : Number(leaseMs);
    if (!Number.isFinite(extra) || extra < 50 || extra > 3600000) return { ok: false, code: 'invalid_params', errors: ['invalid_leaseMs'] };
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found' };
      const claim = this._ensureOwner(doc, w, now, { explicitClaim: true, force });
      if (!claim.ok) return claim;
      w.updated_at_ms = now;
      this._event(doc, w, 'watch.owner_claimed', { fence: w.owner.fence }, now);
      return { ok: true, watch_id: watchId, owner_fence: w.owner.fence, previous_fence: claim.previous_fence ?? null, ownership_version: doc.ownership_version };
    });
    return this._outcome(res);
  }

  createWatch(input = {}) {
    if (this.stateFile && this.corrupt) return { ok: false, code: 'watch_state_corrupt' };
    const errors = [];
    for (const k of ['watchId', 'workspace', 'project', 'source', 'pageId', 'tabId', 'navigationVersion', 'conversationId']) {
      if (typeof input[k] !== 'string' || !ID_RE.test(input[k])) errors.push(`invalid_${k}`);
    }
    if (typeof input.origin !== 'string' || !/^https?:\/\/[^\s]{1,180}$/.test(input.origin)) errors.push('invalid_origin');
    const refs = Array.isArray(input.refs) ? input.refs : ['status'];
    if (refs.length < 1 || refs.length > 6 || refs.some(r => typeof r !== 'string' || !REF_RE.test(r))) errors.push('invalid_refs');
    const deadlineMs = input.deadlineMs === undefined ? this.defaultDeadlineMs : Number(input.deadlineMs);
    if (!Number.isFinite(deadlineMs) || deadlineMs < 50 || deadlineMs > 3600000) errors.push('invalid_deadlineMs');
    if (errors.length) return { ok: false, code: 'invalid_params', errors };
    const locked = this._locked((doc, now) => {
      if (Object.keys(doc.watches).length >= this.maxWatches && !doc.watches[input.watchId]) return { ok: false, code: 'watch_limit_reached' };
      doc.ownership_version += 1;
      const w = {
        watch_id: input.watchId, workspace: input.workspace, project: input.project, source: input.source,
        page_id: input.pageId, tab_id: input.tabId, origin: input.origin,
        navigation_version: input.navigationVersion, conversation_id: input.conversationId,
        principal: typeof input.principal === 'string' && input.principal ? `p:${sha(input.principal).slice(0, 20)}` : 'p:local',
        refs: [...refs], deadline_at_ms: now + Math.floor(deadlineMs), created_at_ms: now, updated_at_ms: now,
        status: 'watching', last_digest: null, last_revision: null, last_state: null,
        unchanged_repeats: 0, total_observations: 0, model_turns: 0, timed_out: false, work_preserved: false,
        pending_send: null, send_uncertain: false, events: [],
        owner: { instance_id: this.instanceId, pid: process.pid, fence: doc.ownership_version, lease_until_ms: now + this.ownerLeaseMs },
      };
      doc.watches[input.watchId] = w;
      this._event(doc, w, 'watch.created', {}, now);
      return { ok: true, ...this._view(w) };
    });
    return this._outcome(locked);
  }

  getWatch(watchId) {
    const doc = this._refresh();
    if (!doc) return null;
    const w = doc.watches[watchId];
    return w ? this._view(w) : null;
  }

  listWatches() {
    const doc = this._refresh();
    if (!doc) return [];
    return Object.values(doc.watches).map(w => this._view(w));
  }

  extendDeadline(watchId, extraMs = this.defaultDeadlineMs) {
    const extra = Number(extraMs);
    if (!Number.isFinite(extra) || extra < 50 || extra > 3600000) return { ok: false, code: 'invalid_params', errors: ['invalid_extraMs'] };
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found' };
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
      w.deadline_at_ms = Math.max(now, w.deadline_at_ms) + Math.floor(extra);
      w.timed_out = false; w.status = w.status === 'timed_out' ? 'watching' : w.status;
      w.updated_at_ms = now;
      this._event(doc, w, 'watch.deadline_extended', { deadline_at_ms: w.deadline_at_ms }, now);
      return { ok: true, ...this._view(w) };
    });
    return this._outcome(res);
  }

  async observe(watchId, snapshotInput, { nowMs = null, final = false } = {}) {
    if (this.stateFile && this.corrupt) return { ok: false, code: 'watch_state_corrupt', model_turn: false };
    const built = snapshotInput && snapshotInput.context && Array.isArray(snapshotInput.elements) && snapshotInput.hashes
      ? { ok: true, snapshot: snapshotInput }
      : createSnapshot(snapshotInput || {});
    if (!built.ok) return { ok: false, code: built.code || 'invalid_snapshot', model_turn: false };
    const snapshot = built.snapshot;
    const ctx = snapshot.context;
    const initialDoc = this._refresh();
    if (!initialDoc) return { ok: false, code: 'watch_state_corrupt', model_turn: false };
    const w0 = initialDoc.watches[watchId];
    if (!w0) return { ok: false, code: 'watch_not_found', model_turn: false };
    if (w0.status === 'cancelled') {
      return { ok: true, watch_id: watchId, event: 'watch.cancelled', model_turn: false, status: 'cancelled', work_preserved: true, state: w0.last_state, digest: w0.last_digest };
    }
    const mismatched = [];
    if (String(ctx.tabId) !== w0.tab_id) mismatched.push('tab_id');
    if (String(ctx.origin) !== w0.origin) mismatched.push('origin');
    if (String(ctx.navigationVersion) !== w0.navigation_version) mismatched.push('navigation_version');
    if (String(ctx.conversationId) !== w0.conversation_id) mismatched.push('conversation_id');
    if (mismatched.length) {
      const rec = this._locked((doc, now) => {
        const w = doc.watches[watchId];
        if (!w) return null;
        if (this._ensureOwner(doc, w, now).ok) {
          w.updated_at_ms = now;
          this._event(doc, w, 'context_mismatch', { mismatched, model_turn: false }, now);
        }
        return { last_digest: w.last_digest };
      });
      return { ok: false, code: 'stale_reference', mismatched, model_turn: false, watch_id: watchId, status: 'stale', state_write_blocked: !(rec.ok) };
    }
    // Equivalent poll key: trusted context + refs + element hashes (never the per-read requestId).
    const pollFingerprint = sha(canonicalJson({
      page_id: w0.page_id, tab_id: w0.tab_id, origin: w0.origin, navigation_version: w0.navigation_version,
      conversation_id: w0.conversation_id, refs: w0.refs, hashes: snapshot.hashes,
    }));
    const compute = async ({ signal }) => {
      if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      const r = readTargeted(snapshot, { refs: w0.refs });
      if (!r.ok) return { read_ok: false, code: r.code };
      const stateMap = {};
      for (const el of r.elements) {
        stateMap[el.refId] = {
          value: smallScalar(el.value !== undefined ? el.value : el.name),
          status: smallStateObject(el.state)?.status ?? smallScalar(el.state),
          revision: smallStateObject(el.state)?.revision ?? null,
          visible: el.visible === true, disabled: el.disabled === true,
        };
      }
      const digestInput = { page_id: w0.page_id, tab_id: w0.tab_id, origin: w0.origin, navigation_version: w0.navigation_version, conversation_id: w0.conversation_id, state: stateMap };
      const digest = sha(canonicalJson(digestInput));
      const elementRevision = Object.values(stateMap).map(v => v.revision).find(v => v !== null && v !== undefined) ?? ctx.navigationVersion;
      return { read_ok: true, digest, state: stateMap, revision: String(elementRevision), snapshot_hash: snapshot.snapshotHash, evidence_ref: `watch:${w0.page_id}:${String(elementRevision)}:${digest.slice(0, 10)}` };
    };
    let out;
    if (this.sharedCoalescer) {
      out = await this.sharedCoalescer.run({ key: pollFingerprint, freshnessMs: this.sharedPollFreshnessMs, shareable: true }, compute);
      out = { ok: out.ok, result: out.result, coalesced: out.coalesced === true, code: out.code };
    } else {
      out = await this.coalescer.request({
        read_only: true, operation: 'snapshot.read',
        workspace: w0.workspace, project: w0.project, source: w0.source, conversation: w0.conversation_id,
        query: { refs: w0.refs, page_id: w0.page_id }, data_version: pollFingerprint,
        time_scope: 'watch-state', freshness_ms: 0, payload_digest: pollFingerprint,
      }, compute, { principal: w0.principal });
    }
    if (!out.ok) return { ok: false, code: out.code || 'read_rejected', model_turn: false, watch_id: watchId };
    const processed = out.result;
    if (!processed || processed.read_ok === false) return { ok: false, code: processed?.code || 'read_failed', model_turn: false, watch_id: watchId };

    const res = this._locked((doc, nowLocked) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found', model_turn: false, watch_id: watchId };
      if (w.status === 'cancelled') {
        return { ok: true, watch_id: watchId, event: 'watch.cancelled', model_turn: false, status: 'cancelled', work_preserved: true, state: w.last_state, digest: w.last_digest };
      }
      // Re-validate page context against the freshly loaded watch under the lock (prevents stale
      // snapshots from overwriting a newer revision written by another process).
      const mismatchNow = [];
      if (String(ctx.tabId) !== w.tab_id) mismatchNow.push('tab_id');
      if (String(ctx.origin) !== w.origin) mismatchNow.push('origin');
      if (String(ctx.navigationVersion) !== w.navigation_version) mismatchNow.push('navigation_version');
      if (String(ctx.conversationId) !== w.conversation_id) mismatchNow.push('conversation_id');
      if (mismatchNow.length) {
        if (this._ensureOwner(doc, w, nowLocked).ok) this._event(doc, w, 'context_mismatch', { mismatched: mismatchNow, model_turn: false }, nowLocked);
        return { ok: false, code: 'stale_reference', mismatched: mismatchNow, model_turn: false, watch_id: watchId, status: 'stale' };
      }
      const own = this._ensureOwner(doc, w, nowLocked);
      if (!own.ok) {
        // Live foreign owner: return the shared read-only result without mutating durable state.
        return {
          ok: true, watch_id: watchId, page_id: w.page_id, event: 'state.observed_readonly',
          revision: processed.revision, state: processed.state, evidence_ref: processed.evidence_ref,
          changed_fields: [], coalesced: out.coalesced === true, model_turn: false,
          read_only_result: true, owner: false, state_written: false, current_fence: own.current_fence ?? null,
          unchanged_repeats: w.unchanged_repeats, total_observations: w.total_observations,
        };
      }
      const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowLocked;
      w.total_observations += 1;
      w.updated_at_ms = now;
      const isFirst = w.last_digest === null;
      const changed = !isFirst && processed.digest !== w.last_digest;
      const changedFields = [];
      if (changed && w.last_state && processed.state) {
        const keys = new Set([...Object.keys(w.last_state), ...Object.keys(processed.state)]);
        for (const k of keys) if (canonicalJson(w.last_state[k] ?? null) !== canonicalJson(processed.state[k] ?? null)) changedFields.push(k);
      }
      let event;
      let modelTurn = false;
      if (isFirst) {
        event = 'state.initial'; // baseline only: no model call for mere observation
      } else if (!changed) {
        event = 'state.unchanged';
        w.unchanged_repeats += 1;
      } else {
        event = 'state.changed';
        modelTurn = true;
        w.model_turns += 1;
        w.last_state = processed.state;
        w.last_digest = processed.digest;
        w.last_revision = processed.revision;
        w.status = 'changed';
      }
      if (isFirst) { w.last_state = processed.state; w.last_digest = processed.digest; w.last_revision = processed.revision; w.work_preserved = true; }
      if (final) { w.status = 'final'; w.work_preserved = true; }
      const deadlineReached = now >= w.deadline_at_ms;
      const baseResult = {
        ok: true, watch_id: watchId, page_id: w.page_id, event, revision: processed.revision,
        state: processed.state, evidence_ref: processed.evidence_ref,
        changed_fields: changedFields, coalesced: out.coalesced === true,
        model_turn: modelTurn, unchanged_repeats: w.unchanged_repeats, total_observations: w.total_observations,
        owner: true, state_written: true, owner_fence: w.owner.fence,
      };
      if (event === 'state.unchanged' && deadlineReached && !final) {
        w.timed_out = true; w.status = w.status === 'watching' ? 'timed_out' : w.status;
        this._event(doc, w, 'wait.deadline', { revision: processed.revision, model_turn: false, unchanged_repeats: w.unchanged_repeats }, now);
        return { ...baseResult, event: 'wait.deadline', timed_out: true, code: 'wait_deadline_reached', model_turn: false, work_preserved: true, state: processed.state, deadline_at_ms: w.deadline_at_ms };
      }
      this._event(doc, w, event, { revision: processed.revision, model_turn: modelTurn, changed_fields: changedFields.slice(0, 10) }, now);
      if (final) this._event(doc, w, 'watch.final', { model_turn: modelTurn }, now);
      return { ...baseResult, timed_out: false, work_preserved: true, deadline_at_ms: w.deadline_at_ms, ...(final ? { final: true } : {}) };
    });
    return this._outcome(res);
  }

  bindSend(watchId, { requestId } = {}) {
    if (typeof requestId !== 'string' || !ID_RE.test(requestId)) return { ok: false, code: 'invalid_params', errors: ['invalid_requestId'] };
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found' };
      // Uncertain send is checked before ownership: even a recovered/new owner may never resend.
      if (w.send_uncertain || (w.pending_send && w.pending_send.state === 'uncertain')) return { ok: false, code: 'uncertain_send_no_resend' };
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
      w.pending_send = { request_id: requestId, state: 'bound', sent: false, pre_send_failure: false, bound_at_ms: now };
      w.updated_at_ms = now;
      this._event(doc, w, 'send.bound', { request_id: requestId }, now);
      return { ok: true, watch_id: watchId, pending_send: { ...w.pending_send }, owner_fence: w.owner.fence };
    });
    return this._outcome(res);
  }

  markSent(watchId) {
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w || !w.pending_send) return { ok: false, code: 'send_not_bound' };
      if (w.send_uncertain) return { ok: false, code: 'uncertain_send_no_resend' };
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
      w.pending_send.sent = true; w.pending_send.state = 'in_flight';
      w.updated_at_ms = now;
      this._event(doc, w, 'send.sent', { request_id: w.pending_send.request_id }, now);
      return { ok: true, state: 'in_flight', owner_fence: w.owner.fence };
    });
    return this._outcome(res);
  }

  recordSendOutcome(watchId, outcome = {}) {
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found' };
      if (!w.pending_send) return { ok: false, code: 'send_not_bound' };
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
      const cls = classifySendOutcome({ ...outcome, contextBefore: { tabId: w.tab_id, origin: w.origin, navigationVersion: w.navigation_version, conversationId: w.conversation_id, requestId: w.pending_send.request_id } });
      w.pending_send.state = cls.state === 'confirmed' ? 'confirmed' : (cls.state === 'not_sent' ? 'not_sent' : 'uncertain');
      w.pending_send.pre_send_failure = cls.state === 'not_sent';
      if (cls.state === 'uncertain' || cls.state === 'unknown') w.send_uncertain = true;
      if (cls.state === 'not_sent') w.send_uncertain = false;
      w.updated_at_ms = now;
      this._event(doc, w, `send.${cls.state}`, { model_turn: false, requires_reconciliation: cls.requires_reconciliation === true }, now);
      return { ok: true, watch_id: watchId, ...cls, pending_send: { ...w.pending_send }, owner_fence: w.owner.fence };
    });
    return this._outcome(res);
  }

  handleConnectionDrop(watchId) { return this.recordSendOutcome(watchId, { sentAck: true, finalReply: false, uncertain: true }); }
  handleHalfStream(watchId) { return this.recordSendOutcome(watchId, { sentAck: true, finalReply: false, uncertain: true }); }

  cancel(watchId) {
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, code: 'watch_not_found' };
      if (w.send_uncertain || w.pending_send?.state === 'uncertain') {
        const own = this._ensureOwner(doc, w, now);
        if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
        w.status = 'cancelled';
        w.updated_at_ms = now;
        this._event(doc, w, 'watch.cancelled_after_uncertain_send', { model_turn: false, no_resend: true }, now);
        return { ok: true, watch_id: watchId, state: 'uncertain', status: 'cancelled', no_resend: true, work_preserved: true, result: w.last_state, owner_fence: w.owner.fence };
      }
      if (w.pending_send && ['bound', 'in_flight'].includes(w.pending_send.state)) {
        const own = this._ensureOwner(doc, w, now);
        if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
        const cls = classifySendOutcome({ sentAck: w.pending_send.sent === true, finalReply: false, uncertain: true, contextBefore: { tabId: w.tab_id, origin: w.origin, navigationVersion: w.navigation_version, conversationId: w.conversation_id, requestId: w.pending_send.request_id } });
        w.pending_send.state = 'uncertain'; w.send_uncertain = true; w.updated_at_ms = now;
        this._event(doc, w, 'send.uncertain', { model_turn: false, requires_reconciliation: true }, now);
        return { ok: true, watch_id: watchId, ...cls, pending_send: { ...w.pending_send }, owner_fence: w.owner.fence };
      }
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) return { ok: false, code: own.code, current_fence: own.current_fence ?? null };
      w.status = 'cancelled';
      w.updated_at_ms = now;
      this._event(doc, w, 'watch.cancelled', { model_turn: false }, now);
      return { ok: true, watch_id: watchId, state: 'cancelled', work_preserved: true, result: w.last_state, owner_fence: w.owner.fence };
    });
    return this._outcome(res);
  }

  canResend(watchId, { explicitUserRetry = false, preSendFailure = false } = {}) {
    const doc = this._refresh();
    if (!doc) return { allowed: false, code: 'watch_state_corrupt', automatic_resend_allowed: false };
    const w = doc.watches[watchId];
    if (!w) return { allowed: false, code: 'watch_not_found' };
    // Lease expiry / ownership recovery never counts as a resend precondition.
    const prev = w.send_uncertain ? 'uncertain' : (w.pending_send?.state === 'confirmed' ? 'confirmed' : (w.pending_send?.state === 'not_sent' ? 'not_sent' : (w.pending_send?.state === 'in_flight' ? 'in_flight' : 'not_sent')));
    const r = guardResend(prev, { explicitUserRetry, preSendFailure });
    return { ...r, previous_state: prev, automatic_resend_allowed: false };
  }

  deliverResponse(watchId, observed = {}) {
    const res = this._locked((doc, now) => {
      const w = doc.watches[watchId];
      if (!w) return { ok: false, accepted: false, assigned: false, code: 'watch_not_found' };
      const expected = { requestId: w.pending_send?.request_id || null, tabId: w.tab_id, origin: w.origin, navigationVersion: w.navigation_version, conversationId: w.conversation_id };
      const mismatched = [];
      if (observed.tabId !== expected.tabId) mismatched.push('tab_id');
      if (observed.origin !== expected.origin) mismatched.push('origin');
      if (observed.navigationVersion !== expected.navigationVersion) mismatched.push('navigation_version');
      if (observed.conversationId !== expected.conversationId) mismatched.push('conversation_id');
      if (expected.requestId && observed.requestId !== expected.requestId) mismatched.push('request_id');
      if (mismatched.length) {
        // Stale late responses are rejected. Record only if this instance still owns the watch.
        if (this._ensureOwnerExact(w)) {
          w.updated_at_ms = now;
          this._event(doc, w, 'response.rejected_stale', { mismatched, model_turn: false }, now);
        }
        return { ok: false, accepted: false, code: 'stale_response_wrong_conversation', mismatched, assigned: false };
      }
      const own = this._ensureOwner(doc, w, now);
      if (!own.ok) {
        // Late response from an old owner/fence must never overwrite the new owner's result.
        return { ok: false, accepted: false, assigned: false, code: own.code || 'stale_owner_response', current_fence: own.current_fence ?? null };
      }
      if (w.status === 'cancelled') return { ok: false, accepted: false, code: 'watch_cancelled', assigned: false };
      this._event(doc, w, 'response.assigned', { request_id: observed.requestId || null, model_turn: false }, now);
      w.result_received_at_ms = now;
      w.updated_at_ms = now;
      return { ok: true, accepted: true, assigned: true, watch_id: watchId, conversation_id: w.conversation_id, request_id: observed.requestId || null, owner_fence: w.owner.fence };
    });
    return this._outcome(res);
  }

  _ensureOwnerExact(w) { return !!(w.owner && w.owner.instance_id === this.instanceId); }

  metrics() {
    const doc = this._refresh();
    const watches = doc ? Object.values(doc.watches) : [];
    return {
      schema: WATCH_SCHEMA, watches: watches.length,
      total_model_turns: watches.reduce((s, w) => s + (w.model_turns || 0), 0),
      total_observations: watches.reduce((s, w) => s + (w.total_observations || 0), 0),
      total_unchanged_repeats: watches.reduce((s, w) => s + (w.unchanged_repeats || 0), 0),
      uncertain_sends: watches.filter(w => w.send_uncertain).length,
      ownership_version: doc ? doc.ownership_version : null,
      coalescer: this.coalescer.status().stats,
      ...(this.sharedCoalescer ? { shared_coalescer: this.sharedCoalescer.status() } : {}),
    };
  }
}
