/**
 * TV7-N-1225 — AgentSys workflow-state / pipeline adaptation for the NEX ESM queue.
 *
 * Adapted concepts (not a code copy) from agent-sh/agentsys workflow-state.js:
 * claimTask, setPhase, canResume, atomic state, optimistic progress. Added for NEX:
 * single owner with timed lease + fencing, stale-owner late-write rejection, cancel/resume,
 * uncertain-send reconciliation, and local-only continuation when a shared coordinator is
 * unreachable. State stores only opaque IDs/digests/phases — never prompt, reply, path or text.
 *
 * Portions adapted from AgentSys (MIT, Copyright (c) 2026 Avi Fenesh). See THIRD_PARTY_LICENSES.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { withFileLock, writeJsonAtomic, LockTimeoutError } from './file-lock.mjs';

export const V7_WORKFLOW_SCHEMA = 'nex.v7.workflowState.v1';
export const V7_WORKFLOW_VERSION = 1;
export const V7_PHASES = Object.freeze([
  'policy-selection', 'task-claim', 'planning', 'implementation', 'delivery-validation', 'complete',
]);
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DIGEST_RE = /^[A-Za-z0-9_.:+/=-]{1,160}$/;
const MAX_EVENTS = 60;

function nowOf(fn) { const v = Number(fn()); return Number.isFinite(v) ? v : Date.now(); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function iso(ms) { return Number.isFinite(ms) ? new Date(ms).toISOString() : null; }
function validId(v) { return typeof v === 'string' && ID_RE.test(v); }
function validDigest(v) { return typeof v === 'string' && DIGEST_RE.test(v); }
function freshDoc(nowMs) {
  return { schema: V7_WORKFLOW_SCHEMA, version: V7_WORKFLOW_VERSION, updated_at_ms: nowMs, fence_seq: 0, tasks: {} };
}
function normalizeDoc(d) {
  if (!isObj(d) || d.schema !== V7_WORKFLOW_SCHEMA || d.version !== V7_WORKFLOW_VERSION || !isObj(d.tasks)) return null;
  if (!Number.isSafeInteger(d.fence_seq) || d.fence_seq < 0) d.fence_seq = 0;
  return d;
}
function safeTaskView(t) {
  if (!isObj(t)) return null;
  return {
    schema: 'nex.v7.workflowTask.v1',
    task_id: t.task_id, session: t.session || null, revision: t.revision,
    scope: t.scope || null, owner: t.owner || null, owner_instance: t.owner_instance || null,
    generation: t.generation, fence: t.fence,
    lease_until_ms: t.lease_until_ms ?? null, lease_until: iso(t.lease_until_ms),
    status: t.status, cancelled: t.cancelled === true, uncertain_send: t.uncertain_send === true,
    dispatch_state: t.dispatch_state || 'not_sent',
    phase: t.phase, phase_index: V7_PHASES.indexOf(t.phase), checkpoint: t.checkpoint || null,
    resume_count: t.resume_count || 0, result_digest: t.result_digest || null,
    created_at_ms: t.created_at_ms, updated_at_ms: t.updated_at_ms,
    phase_history: Array.isArray(t.phase_history) ? t.phase_history.slice(-30) : [],
    queue_events: Array.isArray(t.queue_events) ? t.queue_events.slice(-20) : [],
  };
}
function pushEvent(t, nowMs, type, extra = {}) {
  if (!Array.isArray(t.events)) t.events = [];
  t.events.push({ at_ms: nowMs, type, ...extra });
  if (t.events.length > MAX_EVENTS) t.events.splice(0, t.events.length - MAX_EVENTS);
}

export class V7WorkflowManager {
  constructor({
    file = null, persist = false, now = Date.now, instanceId = null,
    coordinatorAvailable = true, defaultLeaseMs = 60000, maxTasks = 200,
  } = {}) {
    this.file = file ? file : null;
    this.persist = persist === true && !!this.file;
    this.lockFile = this.file ? `${this.file}.lock` : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.instanceId = validId(instanceId) ? instanceId : `inst-${crypto.randomUUID()}`;
    this.coordinatorAvailable = coordinatorAvailable !== false;
    this.defaultLeaseMs = Math.max(50, Math.min(3600000, Number(defaultLeaseMs) || 60000));
    this.maxTasks = Math.max(1, Math.min(2000, Number(maxTasks) || 200));
    this.corrupt = false;
    this.loadError = null;
    this.doc = freshDoc(this._nowMs());
    if (this.persist) {
      try {
        const raw = fs.readFileSync(this.file, 'utf8');
        const parsed = JSON.parse(raw);
        const d = normalizeDoc(parsed);
        if (!d) { this.corrupt = true; this.loadError = 'workflow_state_invalid'; }
        else this.doc = d;
      } catch (e) {
        if (e && e.code === 'ENOENT') this.doc = freshDoc(this._nowMs());
        else { this.corrupt = true; this.loadError = e?.code === 'SyntaxError' ? 'workflow_state_corrupt' : (e?.code || 'workflow_state_unreadable'); }
      }
    }
  }

  _nowMs() { return nowOf(this._now); }

  setCoordinatorAvailable(available) {
    this.coordinatorAvailable = available !== false;
    return { coordinator_available: this.coordinatorAvailable };
  }

  _readPersisted() {
    if (!this.persist) return { ok: true, doc: this.doc };
    if (this.corrupt) return { ok: false, code: 'workflow_state_corrupt' };
    try {
      if (!fs.existsSync(this.file)) return { ok: true, doc: freshDoc(this._nowMs()) };
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      const d = normalizeDoc(parsed);
      if (!d) return { ok: false, code: 'workflow_state_corrupt' };
      return { ok: true, doc: d };
    } catch { return { ok: false, code: 'workflow_state_corrupt' }; }
  }

  _mutate(fn) {
    const nowMs = this._nowMs();
    if (!this.persist) {
      const res = fn(this.doc, nowMs);
      if (res && res.ok) { this.doc.updated_at_ms = nowMs; }
      return res;
    }
    if (this.corrupt) return { ok: false, code: 'workflow_state_corrupt' };
    try {
      return withFileLock(this.lockFile, () => {
        const loaded = this._readPersisted();
        if (!loaded.ok) { this.corrupt = true; this.loadError = loaded.code; return loaded; }
        const doc = loaded.doc;
        const res = fn(doc, nowMs);
        if (res && res.ok) {
          doc.updated_at_ms = nowMs;
          writeJsonAtomic(this.file, doc);
          this.doc = doc;
        }
        return res;
      }, { timeoutMs: 2500, staleMs: 5000 });
    } catch (e) {
      if (e instanceof LockTimeoutError) return { ok: false, code: 'workflow_state_locked' };
      return { ok: false, code: 'workflow_state_error' };
    }
  }

  /** claimTask: single owner with lease/fence; expired lease can be reclaimed; no completed/cancelled dispatch. */
  claimTask({ taskId, owner, session = null, revision = 1, scope = null, ttlMs = null, takeOverExpired = true } = {}) {
    if (!validId(taskId) || !validId(owner)) return { ok: false, code: 'invalid_identity' };
    if (session !== null && !validId(session)) return { ok: false, code: 'invalid_session' };
    if (!Number.isSafeInteger(Number(revision)) || Number(revision) < 1) return { ok: false, code: 'invalid_revision' };
    const ttl = Math.max(50, Math.min(3600000, Number(ttlMs) || this.defaultLeaseMs));
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId] || null;
      if (!t && !this.coordinatorAvailable) return { ok: false, code: 'coordinator_unavailable_new_claim_blocked' };
      if (t && this.coordinatorAvailable === false) {
        // Offline: only work already verified as locally owned by this instance may continue.
        if (t.owner_instance !== this.instanceId || t.owner !== owner) return { ok: false, code: 'coordinator_unavailable_not_local_owner' };
        if (t.cancelled || t.status === 'cancelled') return { ok: false, code: 'task_cancelled' };
        if (t.uncertain_send || t.status === 'uncertain') return { ok: false, code: 'reconcile_required' };
        if (Number(revision) !== Number(t.revision)) return { ok: false, code: 'stale_revision', revision: t.revision };
        if (session !== null && t.session !== session) return { ok: false, code: 'wrong_session' };
        if ((t.lease_until_ms ?? 0) <= nowMs) return { ok: false, code: 'lease_expired_offline_reclaim_requires_coordinator' };
        t.lease_until_ms = nowMs + ttl;
        t.updated_at_ms = nowMs;
        pushEvent(t, nowMs, 'claim_renewed_offline', { fence: t.fence });
        return { ok: true, offline: true, ...safeTaskView(t) };
      }
      if (t) {
        if (t.status === 'completed') return { ok: false, code: 'task_completed' };
        if (t.cancelled || t.status === 'cancelled') return { ok: false, code: 'task_cancelled_requires_explicit_resume' };
        if (t.uncertain_send || t.dispatch_state === 'uncertain') return { ok: false, code: 'reconcile_required' };
        if (t.owner === owner && t.owner_instance === this.instanceId && (t.lease_until_ms ?? 0) > nowMs && Number(revision) === Number(t.revision) && (session === null || t.session === session)) {
          t.lease_until_ms = nowMs + ttl;
          t.updated_at_ms = nowMs;
          pushEvent(t, nowMs, 'claim_renewed', { fence: t.fence });
          return { ok: true, renewed: true, ...safeTaskView(t) };
        }
        if ((t.lease_until_ms ?? 0) > nowMs) return { ok: false, code: 'task_owned_by_other', owner_instance: t.owner_instance, lease_until_ms: t.lease_until_ms };
        if (!takeOverExpired) return { ok: false, code: 'lease_expired' };
        doc.fence_seq += 1;
        t.owner = owner;
        t.owner_instance = this.instanceId;
        t.session = session ?? t.session;
        t.revision = Number(revision);
        t.scope = scope ?? t.scope;
        t.generation = (t.generation || 1) + 1;
        t.fence = doc.fence_seq;
        t.lease_until_ms = nowMs + ttl;
        t.status = 'in_progress';
        t.updated_at_ms = nowMs;
        pushEvent(t, nowMs, 'claim_takeover_expired', { fence: t.fence, generation: t.generation });
        return { ok: true, takeover: true, ...safeTaskView(t) };
      }
      if (Object.keys(doc.tasks).length >= this.maxTasks) return { ok: false, code: 'task_limit_reached' };
      doc.fence_seq += 1;
      const rec = {
        task_id: taskId, session, revision: Number(revision), scope: scope ? String(scope).slice(0, 100) : null,
        owner, owner_instance: this.instanceId, generation: 1, fence: doc.fence_seq,
        lease_until_ms: nowMs + ttl, status: 'in_progress', cancelled: false,
        uncertain_send: false, dispatch_state: 'not_sent', phase: V7_PHASES[0], phase_index: 0,
        checkpoint: { phase: V7_PHASES[0], step: 0, at_ms: nowMs }, result_digest: null,
        resume_count: 0, created_at_ms: nowMs, updated_at_ms: nowMs, phase_history: [], queue_events: [], events: [],
      };
      doc.tasks[taskId] = rec;
      pushEvent(rec, nowMs, 'claimed', { fence: rec.fence, generation: 1 });
      return { ok: true, ...safeTaskView(rec) };
    });
  }

  _authCheck(t, { owner, fence, session, revision } = {}, nowMs) {
    if (!t) return 'task_not_found';
    if (t.cancelled || t.status === 'cancelled') return 'task_cancelled';
    if (t.status === 'completed') return 'task_completed';
    if (t.uncertain_send || t.dispatch_state === 'uncertain') return 'reconcile_required';
    if (t.owner_instance !== this.instanceId || (owner !== undefined && t.owner !== owner)) return 'stale_owner';
    if (fence !== undefined && Number(fence) !== t.fence) return 'stale_fence';
    if (session !== undefined && session !== null && t.session !== session) return 'wrong_session';
    if (revision !== undefined && Number(revision) !== t.revision) return 'stale_revision';
    if ((t.lease_until_ms ?? 0) <= nowMs) return 'lease_expired';
    return null;
  }

  /** setPhase: verified owner/fence/revision only; stale owner late writes are rejected unchanged. */
  setPhase({ taskId, owner, fence = null, session = null, revision = null, phase, step = null, digest = null } = {}) {
    if (!validId(taskId) || !V7_PHASES.includes(phase)) return { ok: false, code: 'invalid_phase' };
    if (digest !== null && !validDigest(digest)) return { ok: false, code: 'invalid_digest' };
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      const err = this._authCheck(t, { owner, fence: fence === null ? undefined : fence, session, revision }, nowMs);
      if (err) return { ok: false, code: err, current_fence: t?.fence ?? null, phase: t?.phase ?? null, owner_instance: t?.owner_instance ?? null };
      const nextIdx = V7_PHASES.indexOf(phase);
      const curIdx = V7_PHASES.indexOf(t.phase);
      if (nextIdx < curIdx) return { ok: false, code: 'invalid_phase_transition', current_phase: t.phase };
      t.phase = phase;
      t.phase_index = nextIdx;
      t.checkpoint = { phase, step: Number.isSafeInteger(step) ? step : 0, at_ms: nowMs, ...(digest ? { digest } : {}) };
      t.phase_history.push({ phase, at_ms: nowMs, status: phase === 'complete' ? 'completed' : 'in_progress', ...(digest ? { digest } : {}) });
      if (t.phase_history.length > 40) t.phase_history.splice(0, t.phase_history.length - 40);
      if (phase === 'complete') {
        t.status = 'completed';
        t.result_digest = digest || t.result_digest || null;
      }
      t.updated_at_ms = nowMs;
      pushEvent(t, nowMs, 'phase_set', { phase, fence: t.fence });
      return { ok: true, ...safeTaskView(t) };
    });
  }

  renewLease({ taskId, owner, fence = null, session = null, revision = null, ttlMs = null } = {}) {
    if (!validId(taskId) || !validId(owner)) return { ok: false, code: 'invalid_identity' };
    const ttl = Math.max(50, Math.min(3600000, Number(ttlMs) || this.defaultLeaseMs));
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      const err = this._authCheck(t, { owner, fence: fence === null ? undefined : fence, session, revision }, nowMs);
      if (err) return { ok: false, code: err };
      if (!this.coordinatorAvailable && t.owner_instance !== this.instanceId) return { ok: false, code: 'coordinator_unavailable_not_local_owner' };
      t.lease_until_ms = nowMs + ttl;
      t.updated_at_ms = nowMs;
      pushEvent(t, nowMs, 'lease_renewed', { fence: t.fence });
      return { ok: true, ...safeTaskView(t) };
    });
  }

  cancel({ taskId, by = 'owner', owner = null, fence = null, reason = 'cancelled' } = {}) {
    if (!validId(taskId)) return { ok: false, code: 'invalid_task' };
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      if (!t) return { ok: false, code: 'task_not_found' };
      if (t.status === 'completed') return { ok: false, code: 'task_completed' };
      const trustedLocalUser = by === 'local_user' || by === 'user';
      if (!trustedLocalUser) {
        if (t.owner_instance !== this.instanceId || (owner !== null && t.owner !== owner) || (fence !== null && Number(fence) !== t.fence)) return { ok: false, code: 'stale_owner' };
      }
      t.cancelled = true;
      t.status = 'cancelled';
      t.cancel_reason = String(reason || 'cancelled').slice(0, 80);
      t.lease_until_ms = null;
      t.owner = null;
      t.updated_at_ms = nowMs;
      pushEvent(t, nowMs, 'cancelled', { by: trustedLocalUser ? 'local_user' : 'owner', reason_code: t.cancel_reason });
      return { ok: true, ...safeTaskView(t) };
    });
  }

  /** Mark a possibly-sent operation uncertain; no resume/claim/setPhase until reconciled. */
  markUncertain({ taskId, owner = null, fence = null, reason = 'send_uncertain' } = {}) {
    if (!validId(taskId)) return { ok: false, code: 'invalid_task' };
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      if (!t) return { ok: false, code: 'task_not_found' };
      if (owner !== null || fence !== null) {
        const err = this._authCheck(t, { owner: owner ?? undefined, fence: fence === null ? undefined : fence }, nowMs);
        if (err && !['lease_expired'].includes(err)) return { ok: false, code: err };
      }
      t.uncertain_send = true;
      t.dispatch_state = 'uncertain';
      t.status = 'uncertain';
      t.uncertain_reason = String(reason || 'send_uncertain').slice(0, 80);
      t.updated_at_ms = nowMs;
      pushEvent(t, nowMs, 'uncertain_send', { reason_code: t.uncertain_reason });
      return { ok: true, ...safeTaskView(t) };
    });
  }

  reconcile({ taskId, outcome = 'not_sent', owner = null, fence = null, digest = null } = {}) {
    if (!validId(taskId) || !['not_sent', 'confirmed'].includes(outcome)) return { ok: false, code: 'invalid_reconcile' };
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      if (!t) return { ok: false, code: 'task_not_found' };
      if (!t.uncertain_send) return { ok: false, code: 'not_uncertain' };
      t.uncertain_send = false;
      if (outcome === 'confirmed') {
        t.dispatch_state = 'confirmed';
        t.status = 'completed';
        t.phase = 'complete';
        t.phase_index = V7_PHASES.length - 1;
        t.result_digest = digest && validDigest(digest) ? digest : t.result_digest;
        t.lease_until_ms = null;
        t.updated_at_ms = nowMs;
        pushEvent(t, nowMs, 'reconciled_confirmed', {});
      } else {
        t.dispatch_state = 'not_sent';
        t.status = 'paused';
        t.owner = null;
        t.lease_until_ms = null;
        t.updated_at_ms = nowMs;
        pushEvent(t, nowMs, 'reconciled_not_sent', {});
      }
      return { ok: true, ...safeTaskView(t) };
    });
  }

  /**
   * canResume adapted from AgentSys: in-progress/paused checkpoint can resume when phase != complete;
   * cancelled requires explicit local user resume; uncertain send always requires reconcile first.
   */
  canResume(taskId, { session = null, revision = null, explicitUserResume = false } = {}) {
    const d = this._readPersisted();
    if (!d.ok) return { ok: false, canResume: false, code: d.code };
    const t = d.doc.tasks[taskId];
    if (!t) return { ok: true, canResume: false, code: 'task_not_found' };
    if (t.uncertain_send || t.dispatch_state === 'uncertain') return { ok: true, canResume: false, code: 'reconcile_required', checkpoint: t.checkpoint || null };
    if (t.status === 'completed' || t.phase === 'complete') return { ok: true, canResume: false, code: 'completed', checkpoint: t.checkpoint || null };
    if (session !== null && t.session !== session) return { ok: true, canResume: false, code: 'wrong_session', checkpoint: t.checkpoint || null };
    if (revision !== null && Number(revision) !== Number(t.revision)) return { ok: true, canResume: false, code: 'stale_revision', checkpoint: t.checkpoint || null };
    if (t.cancelled || t.status === 'cancelled') {
      if (!explicitUserResume) return { ok: true, canResume: false, code: 'cancelled_requires_explicit_resume', checkpoint: t.checkpoint || null };
      return { ok: true, canResume: true, code: 'explicit_user_resume', phase: t.phase, checkpoint: t.checkpoint, revision: t.revision };
    }
    if (!['in_progress', 'paused'].includes(t.status)) return { ok: true, canResume: false, code: `status_${t.status}`, checkpoint: t.checkpoint || null };
    return { ok: true, canResume: true, code: 'checkpoint_resumable', phase: t.phase, checkpoint: t.checkpoint, revision: t.revision };
  }

  resume({ taskId, owner, session = null, revision = null, ttlMs = null, explicitUserResume = false } = {}) {
    if (!validId(taskId) || !validId(owner)) return { ok: false, code: 'invalid_identity' };
    const ttl = Math.max(50, Math.min(3600000, Number(ttlMs) || this.defaultLeaseMs));
    return this._mutate((doc, nowMs) => {
      const t = doc.tasks[taskId];
      if (!t) return { ok: false, code: 'task_not_found' };
      if (t.uncertain_send || t.dispatch_state === 'uncertain') return { ok: false, code: 'reconcile_required' };
      if (t.status === 'completed' || t.phase === 'complete') return { ok: false, code: 'task_completed' };
      if (session !== null && t.session !== session) return { ok: false, code: 'wrong_session' };
      if (revision !== null && Number(revision) !== Number(t.revision)) return { ok: false, code: 'stale_revision' };
      if ((t.cancelled || t.status === 'cancelled') && explicitUserResume !== true) return { ok: false, code: 'cancelled_requires_explicit_resume' };
      if (!this.coordinatorAvailable && t.owner_instance !== this.instanceId) return { ok: false, code: 'coordinator_unavailable_not_local_owner' };
      // Resume from the last verified checkpoint phase; never reset it.
      const cp = t.checkpoint && V7_PHASES.includes(t.checkpoint.phase) ? t.checkpoint.phase : t.phase;
      doc.fence_seq += 1;
      t.owner = owner;
      t.owner_instance = this.instanceId;
      t.generation = (t.generation || 1) + 1;
      t.fence = doc.fence_seq;
      t.lease_until_ms = nowMs + ttl;
      t.cancelled = false;
      t.status = 'in_progress';
      t.phase = cp;
      t.phase_index = V7_PHASES.indexOf(cp);
      t.resume_count = (t.resume_count || 0) + 1;
      t.updated_at_ms = nowMs;
      delete t.cancel_reason;
      t.phase_history.push({ phase: cp, at_ms: nowMs, status: 'resumed' });
      if (t.phase_history.length > 40) t.phase_history.splice(0, t.phase_history.length - 40);
      pushEvent(t, nowMs, 'resumed', { phase: cp, fence: t.fence, generation: t.generation });
      return { ok: true, ...safeTaskView(t) };
    });
  }

  noteQueueEvent({ jobId = null, requestId = null, type = null, ok = null, uncertain = false, code = null } = {}) {
    if (typeof type !== 'string' || !['job.started', 'job.completed', 'job.failed', 'job.cancelled'].includes(type)) return { ok: false, code: 'invalid_event' };
    return this._mutate((doc, nowMs) => {
      let matched = null;
      if (jobId && validId(jobId) && doc.tasks[jobId]) matched = doc.tasks[jobId];
      if (!matched && requestId && validId(requestId) && doc.tasks[requestId]) matched = doc.tasks[requestId];
      if (!matched) {
        for (const t of Object.values(doc.tasks)) {
          if (t.session && (t.session === jobId || t.session === requestId)) { matched = t; break; }
        }
      }
      if (!matched) return { ok: true, matched: false };
      matched.queue_events.push({ at_ms: nowMs, type, ok: ok === true ? true : (ok === false ? false : null), code: typeof code === 'string' ? code.slice(0, 60) : null, uncertain: uncertain === true });
      if (matched.queue_events.length > 20) matched.queue_events.splice(0, matched.queue_events.length - 20);
      if (type === 'job.failed' && uncertain === true) {
        matched.uncertain_send = true;
        matched.dispatch_state = 'uncertain';
        matched.status = 'uncertain';
        matched.uncertain_reason = 'queue_uncertain';
      }
      matched.updated_at_ms = nowMs;
      pushEvent(matched, nowMs, 'queue_event', { queue_type: type, uncertain: uncertain === true });
      return { ok: true, matched: true, task_id: matched.task_id, uncertain_send: matched.uncertain_send === true };
    });
  }

  getTask(taskId) {
    if (!validId(taskId)) return null;
    const d = this._readPersisted();
    if (!d.ok) return null;
    return safeTaskView(d.doc.tasks[taskId]);
  }

  status() {
    const d = this._readPersisted();
    if (!d.ok) return { schema: V7_WORKFLOW_SCHEMA, corrupt: true, code: d.code, coordinator_available: this.coordinatorAvailable, tasks: 0 };
    const tasks = Object.values(d.doc.tasks);
    return {
      schema: V7_WORKFLOW_SCHEMA, version: V7_WORKFLOW_VERSION, instance_id: this.instanceId,
      persist: this.persist, corrupt: false, coordinator_available: this.coordinatorAvailable,
      tasks: tasks.length,
      states: tasks.reduce((a, t) => { a[t.status] = (a[t.status] || 0) + 1; return a; }, {}),
      uncertain_send: tasks.filter(t => t.uncertain_send).length,
      phases: V7_PHASES,
    };
  }
}

/**
 * Pipeline adaptation: bounded phased local steps against a claimed workflow. Before every
 * step it re-validates ownership/fence/lease/cancel (stale owner cannot write late), enforces
 * timeout between steps, and never retries an uncertain send.
 */
export async function runWorkflowPipeline({ manager, taskId, owner, fence, session = null, revision = null, steps = [], timeoutMs = 5000, signal = null, now = Date.now } = {}) {
  const start = now();
  if (!manager || !Array.isArray(steps) || steps.length === 0 || steps.length > 50) return { ok: false, code: 'invalid_steps' };
  const completed = [];
  for (let i = 0; i < steps.length; i++) {
    if (now() - start > timeoutMs) {
      const t = manager.getTask(taskId);
      return { ok: false, code: 'pipeline_timeout', completed, partial_phase: t?.phase ?? null, timed_out: true, elapsed_ms: now() - start };
    }
    if (signal && signal.aborted) return { ok: false, code: 'pipeline_aborted', completed, partial_phase: manager.getTask(taskId)?.phase ?? null, elapsed_ms: now() - start };
    const cur = manager.getTask(taskId);
    if (!cur) return { ok: false, code: 'task_not_found', completed };
    const err = manager._authCheck(cur, { owner, fence, session, revision }, now());
    if (err) return { ok: false, code: err, completed, stale_owner_rejected: ['stale_owner', 'stale_fence', 'lease_expired', 'task_cancelled', 'reconcile_required'].includes(err) };
    const step = steps[i];
    if (!isObj(step)) return { ok: false, code: 'invalid_step', completed };
    const stepRun = typeof step.run === 'function' ? step.run : async () => ({ digest: crypto.createHash('sha256').update(JSON.stringify({ id: step.id || i, phase: step.phase || null })).digest('hex') });
    let result;
    try { result = await stepRun({ index: i, taskId, owner, fence }); }
    catch (e) { return { ok: false, code: 'step_failed', step: step.id || i, completed, error: String(e?.code || 'step_failed').slice(0, 80) }; }
    // Re-verify after the async step: cancellation/takeover/lease expiry prevents late write.
    const after = manager._authCheck(manager.getTask(taskId), { owner, fence, session, revision }, now());
    if (after) return { ok: false, code: after, completed, stale_owner_rejected: ['stale_owner', 'stale_fence', 'lease_expired', 'task_cancelled', 'reconcile_required'].includes(after) };
    const phase = V7_PHASES.includes(step.phase) ? step.phase : (step.id === 'complete' ? 'complete' : null);
    if (phase) {
      const digest = typeof result?.digest === 'string' && validDigest(result.digest) ? result.digest : null;
      const wr = manager.setPhase({ taskId, owner, fence, session: session ?? undefined, revision: revision ?? undefined, phase, step: i + 1, digest });
      if (!wr.ok) return { ok: false, code: wr.code, step: step.id || i, completed };
    }
    completed.push({ id: step.id || i, phase: phase || null, ok: true });
  }
  const t = manager.getTask(taskId);
  return { ok: true, completed, phase: t?.phase ?? null, status: t?.status ?? null, elapsed_ms: now() - start };
}

export default V7WorkflowManager;
