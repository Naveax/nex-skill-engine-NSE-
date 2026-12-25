/**
 * V5 E62 (NEX side) — revisioned task lifecycle with stale-work invalidation.
 *
 * - A user status/info question never cancels or replaces the running task/revision.
 * - A verified target change or explicit cancel invalidates only related subwork; unrelated work
 *   and previously queued user-requested work are preserved.
 * - Queue exit, dispatch and result writes check task/subwork generation + ownership fence, so an
 *   old worker's late response can never overwrite newer work.
 * - Dispatch reconciliation keeps unknown sends uncertain (no automatic second send) and a
 *   resumable checkpoint is left for continuing from the new state.
 * - Only digests/IDs/metadata are stored; no prompt, page body or account content.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, withFileLock, writeJsonAtomic, LockTimeoutError } from './file-lock.mjs';

export const TASK_LIFECYCLE_SCHEMA = 'nex.taskLifecycle.v1';
export const TASK_LIFECYCLE_VERSION = 1;
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function iso(ms) { return new Date(Number(ms)).toISOString(); }
function freshDoc(nowMs) {
  return { schema: TASK_LIFECYCLE_SCHEMA, version: TASK_LIFECYCLE_VERSION, updated_at_ms: nowMs, ownership_version: 0, tasks: {} };
}
function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (doc.schema !== TASK_LIFECYCLE_SCHEMA || doc.version !== TASK_LIFECYCLE_VERSION) return false;
  if (!doc.tasks || typeof doc.tasks !== 'object' || Array.isArray(doc.tasks)) return false;
  return true;
}

export class TaskRegistry {
  constructor({ file = null, persist = false, now = Date.now, maxTasks = 200, maxSubwork = 50 } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.persist = persist === true && !!this.file;
    this.lockFile = this.file ? `${this.file}.lock` : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.maxTasks = Math.max(1, Math.min(2000, Number(maxTasks) || 200));
    this.maxSubwork = Math.max(1, Math.min(500, Number(maxSubwork) || 50));
    this.doc = freshDoc(this._nowMs());
    this.corrupt = false;
    this.loadError = null;
    if (this.persist) {
      try { this.doc = this._read(); } catch (e) { this.corrupt = true; this.loadError = e.code || 'task_registry_corrupt'; }
    }
  }

  _nowMs() { const v = Number(this._now()); return Number.isFinite(v) ? v : Date.now(); }

  _read() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') return freshDoc(this._nowMs());
      const err = new Error('task_registry_unreadable'); err.code = 'task_registry_unreadable'; throw err;
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { const err = new Error('task_registry_corrupt'); err.code = 'task_registry_corrupt'; throw err; }
    if (!validateDoc(parsed)) { const err = new Error('task_registry_corrupt'); err.code = 'task_registry_corrupt'; throw err; }
    if (!Number.isInteger(parsed.ownership_version) || parsed.ownership_version < 0) parsed.ownership_version = 0;
    return parsed;
  }

  _mutate(fn) {
    if (!this.persist) {
      const nowMs = this._nowMs();
      const res = fn(this.doc, nowMs);
      this.doc.updated_at_ms = nowMs;
      return res;
    }
    if (this.corrupt) return { ok: false, code: 'task_registry_corrupt' };
    try {
      return withFileLock(this.lockFile, () => {
        let doc;
        try { doc = this._read(); } catch (e) { this.corrupt = true; this.loadError = e.code; return { ok: false, code: e.code || 'task_registry_corrupt' }; }
        const nowMs = this._nowMs();
        const res = fn(doc, nowMs);
        doc.updated_at_ms = nowMs;
        writeJsonAtomic(this.file, doc);
        this.doc = doc;
        return res;
      }, { timeoutMs: 2500 });
    } catch (e) {
      if (e instanceof LockTimeoutError) return { ok: false, code: 'task_registry_locked' };
      return { ok: false, code: 'task_registry_error' };
    }
  }

  _event(task, type, data, nowMs) {
    if (!Array.isArray(task.events)) task.events = [];
    task.events.push({ at_ms: nowMs, type, ...data });
    if (task.events.length > 50) task.events.splice(0, task.events.length - 50);
  }

  _view(task) {
    const subwork = Object.values(task.subwork || {}).map(s => ({
      subwork_id: s.subwork_id, kind: s.kind, scope: s.scope, revision: s.revision,
      generation: s.generation, status: s.status, dispatch_state: s.dispatch_state,
      send_uncertain: s.send_uncertain === true, fence: s.fence ?? null,
      result_digest: s.result_digest ?? null, owner_instance: s.owner_instance ?? null,
      checkpoint: s.checkpoint ?? null, updated_at_ms: s.updated_at_ms,
    }));
    return {
      task_id: task.task_id, revision: task.revision, generation: task.generation, status: task.status,
      goal_digest: task.goal_digest, dependencies: task.dependencies || [], acceptance_ids: task.acceptance_ids || [],
      created_at_ms: task.created_at_ms, updated_at_ms: task.updated_at_ms,
      checkpoint: task.checkpoint || null, subwork,
      queued_user_requests_preserved: true,
    };
  }

  createTask({ taskId, revision = 1, goal = null, goalDigest = null, dependencies = [], acceptanceIds = [] } = {}) {
    if (!ID_RE.test(String(taskId || ''))) return { ok: false, code: 'invalid_params', errors: ['invalid_taskId'] };
    if (!Number.isInteger(Number(revision)) || Number(revision) < 1) return { ok: false, code: 'invalid_params', errors: ['invalid_revision'] };
    const res = this._mutate((doc, nowMs) => {
      if (!doc.tasks[taskId] && Object.keys(doc.tasks).length >= this.maxTasks) return { ok: false, code: 'task_limit_reached' };
      const task = {
        task_id: taskId, revision: Number(revision), generation: 1, status: 'active',
        goal_digest: goalDigest ? String(goalDigest).slice(0, 128) : (typeof goal === 'string' ? sha(goal) : null),
        dependencies: Array.isArray(dependencies) ? dependencies.filter(d => typeof d === 'string').slice(0, 20) : [],
        acceptance_ids: Array.isArray(acceptanceIds) ? acceptanceIds.filter(a => typeof a === 'string').slice(0, 40) : [],
        created_at_ms: nowMs, updated_at_ms: nowMs, checkpoint: null, subwork: {}, events: [],
      };
      doc.tasks[taskId] = task;
      this._event(task, 'task.created', { revision: task.revision, generation: task.generation }, nowMs);
      return { ok: true, ...this._view(task) };
    });
    return res;
  }

  registerSubwork(taskId, { subworkId, kind = 'read', scope = 'default', deadlineAtMs = null } = {}) {
    if (!ID_RE.test(String(subworkId || ''))) return { ok: false, code: 'invalid_params', errors: ['invalid_subworkId'] };
    if (!ID_RE.test(String(kind))) return { ok: false, code: 'invalid_params', errors: ['invalid_kind'] };
    return this._mutate((doc, nowMs) => {
      const task = doc.tasks[taskId];
      if (!task) return { ok: false, code: 'task_not_found' };
      if (task.status !== 'active') return { ok: false, code: 'task_not_active', status: task.status };
      if (Object.keys(task.subwork).length >= this.maxSubwork) return { ok: false, code: 'subwork_limit_reached' };
      const s = {
        subwork_id: subworkId, kind, scope: String(scope).slice(0, 100), revision: task.revision,
        generation: 1, status: 'pending', dispatch_state: 'not_sent', send_uncertain: false,
        fence: null, owner_instance: null, result_digest: null, checkpoint: null,
        deadline_at_ms: Number.isFinite(Number(deadlineAtMs)) ? Number(deadlineAtMs) : null,
        created_at_ms: nowMs, updated_at_ms: nowMs,
      };
      task.subwork[subworkId] = s;
      task.updated_at_ms = nowMs;
      this._event(task, 'subwork.registered', { subwork_id: subworkId, scope: s.scope, generation: s.generation }, nowMs);
      return { ok: true, task_id: taskId, subwork_id: subworkId, revision: s.revision, generation: s.generation, status: s.status };
    });
  }

  /**
   * Informational user messages (status question, new info request) preserve task id/revision/work.
   * Verified target changes/cancels invalidate only related subwork and leave a resume checkpoint.
   */
  applyUserRevision({ taskId, kind, newRevision = null, affectedScopes = [], affectedSubworkIds = [], noteDigest = null, verifiedByUser = false } = {}) {
    const informational = kind === 'question' || kind === 'status_query' || kind === 'info_request';
    if (!informational && !['target_change', 'cancel'].includes(kind)) return { ok: false, code: 'invalid_params', errors: ['unsupported_revision_kind'] };
    return this._mutate((doc, nowMs) => {
      const task = doc.tasks[taskId];
      if (!task) return { ok: false, code: 'task_not_found' };
      if (informational) {
        this._event(task, 'user.info', { kind, revision: task.revision, generation: task.generation, invalidated: 0 }, nowMs);
        task.updated_at_ms = nowMs;
        return {
          ok: true, task_id: taskId, kind, preserved: true, invalidated: [], revision: task.revision, generation: task.generation,
          queued_user_requests_preserved: true, checkpoint: task.checkpoint,
          message: 'informational user message; task id, revision and running work preserved',
        };
      }
      if (verifiedByUser !== true) return { ok: false, code: 'user_revision_not_verified', preserved: true };
      if (kind === 'target_change') {
        const nr = Number(newRevision);
        if (!Number.isInteger(nr) || nr <= task.revision) return { ok: false, code: 'revision_not_newer', current_revision: task.revision };
      }
      if (task.status === 'done' && kind === 'cancel') return { ok: true, task_id: taskId, invalidated: [], preserved: true, revision: task.revision, generation: task.generation, note: 'already_done_nothing_to_cancel' };
      const scopeSet = new Set((Array.isArray(affectedScopes) ? affectedScopes : []).map(String));
      const idSet = new Set((Array.isArray(affectedSubworkIds) ? affectedSubworkIds : []).map(String));
      const hasSelector = scopeSet.size > 0 || idSet.size > 0;
      const invalidated = [];
      const preserved = [];
      const oldRevision = task.revision;
      for (const s of Object.values(task.subwork || {})) {
        if (s.status === 'superseded') continue;
        const related = idSet.has(s.subwork_id) || scopeSet.has(s.scope) || (!hasSelector && kind === 'cancel');
        if (related) {
          s.status = 'superseded';
          s.generation += 1;
          s.revision = kind === 'target_change' ? Number(newRevision) : s.revision;
          s.updated_at_ms = nowMs;
          invalidated.push(s.subwork_id);
        } else {
          preserved.push(s.subwork_id);
        }
      }
      doc.ownership_version += 1;
      task.generation += 1;
      if (kind === 'target_change') task.revision = Number(newRevision);
      if (kind === 'cancel' && invalidated.length && preserved.length === 0) task.status = 'active'; // keep active checkpoint resumable
      task.checkpoint = {
        task_id: taskId, from_revision: oldRevision, to_revision: task.revision, task_generation: task.generation,
        user_kind: kind, invalidated_subwork_ids: invalidated, preserved_subwork_ids: preserved,
        resume_subwork_ids: preserved, note_digest: noteDigest ? String(noteDigest).slice(0, 128) : null,
        resumable: true, queued_user_requests_preserved: true, at_ms: nowMs, at: iso(nowMs),
      };
      task.updated_at_ms = nowMs;
      this._event(task, 'user.revision', { kind, revision: task.revision, generation: task.generation, invalidated: invalidated.length, preserved: preserved.length }, nowMs);
      return {
        ok: true, task_id: taskId, kind, revision: task.revision, generation: task.generation,
        invalidated, preserved, checkpoint: task.checkpoint, queued_user_requests_preserved: true,
      };
    });
  }

  beginSubwork(taskId, subworkId, { generation = null, ownerInstance = null } = {}) {
    return this._mutate((doc, nowMs) => {
      const task = doc.tasks[taskId];
      if (!task) return { ok: false, code: 'task_not_found', dispatch_blocked: true };
      if (task.status !== 'active') return { ok: false, code: 'task_not_active', dispatch_blocked: true };
      const s = task.subwork?.[subworkId];
      if (!s) return { ok: false, code: 'subwork_not_found', dispatch_blocked: true };
      if (s.status === 'superseded') return { ok: false, code: 'subwork_superseded', dispatch_blocked: true, generation: s.generation, task_generation: task.generation };
      if (s.dispatch_state === 'uncertain' || s.send_uncertain) return { ok: false, code: 'uncertain_send_reconcile_required', dispatch_blocked: true, reconcile: { dispatch_state: s.dispatch_state, requires_reconciliation: true } };
      if (s.dispatch_state === 'in_flight') return { ok: false, code: 'dispatch_already_in_flight', dispatch_blocked: true };
      if (generation !== null && Number(generation) !== s.generation) return { ok: false, code: 'stale_task_generation', dispatch_blocked: true, current_generation: s.generation };
      if (s.status === 'done') return { ok: false, code: 'subwork_already_done', dispatch_blocked: true };
      doc.ownership_version += 1;
      s.fence = doc.ownership_version;
      s.owner_instance = typeof ownerInstance === 'string' ? ownerInstance.slice(0, 80) : 'worker';
      s.status = 'in_progress';
      s.dispatch_state = 'in_flight';
      s.updated_at_ms = nowMs;
      s.checkpoint = { phase: 'dispatching', generation: s.generation, fence: s.fence, at_ms: nowMs };
      task.updated_at_ms = nowMs;
      this._event(task, 'subwork.dispatch', { subwork_id: subworkId, generation: s.generation, fence: s.fence }, nowMs);
      return { ok: true, task_id: taskId, subwork_id: subworkId, generation: s.generation, fence: s.fence, dispatch_state: 'in_flight' };
    });
  }

  markSubworkState(taskId, subworkId, { state, generation = null, fence = null, sent = null } = {}) {
    if (!['not_sent', 'in_flight', 'confirmed', 'uncertain', 'failed_before_send'].includes(state)) return { ok: false, code: 'invalid_state' };
    return this._mutate((doc, nowMs) => {
      const task = doc.tasks[taskId];
      const s = task?.subwork?.[subworkId];
      if (!task || !s) return { ok: false, code: 'subwork_not_found' };
      if (s.status === 'superseded') return { ok: false, code: 'subwork_superseded', state_write_blocked: true };
      if (generation !== null && Number(generation) !== s.generation) return { ok: false, code: 'stale_task_generation', state_write_blocked: true };
      if (fence !== null && s.fence !== null && Number(fence) !== s.fence) return { ok: false, code: 'stale_worker_fence', state_write_blocked: true };
      if (s.send_uncertain && (state === 'not_sent' || state === 'in_flight')) {
        // Unknown send never becomes resendable; only confirmed/uncertain outcomes may update it.
        return { ok: false, code: 'uncertain_send_reconcile_required', state_write_blocked: true, dispatch_state: s.dispatch_state };
      }
      s.dispatch_state = state;
      if (state === 'uncertain') s.send_uncertain = true;
      if (state === 'confirmed') { s.send_uncertain = false; s.status = 'done'; }
      if (state === 'failed_before_send' || state === 'not_sent') s.status = 'pending';
      s.updated_at_ms = nowMs;
      s.checkpoint = { phase: state, generation: s.generation, at_ms: nowMs };
      task.updated_at_ms = nowMs;
      this._event(task, 'subwork.state', { subwork_id: subworkId, state, uncertain: s.send_uncertain === true }, nowMs);
      return { ok: true, task_id: taskId, subwork_id: subworkId, dispatch_state: s.dispatch_state, send_uncertain: s.send_uncertain, generation: s.generation };
    });
  }

  /**
   * Write a verified result only when generation + fence still match and the subwork was not
   * superseded. Late results from old workers are rejected without overwriting newer state.
   */
  recordResult(taskId, subworkId, { generation = null, fence = null, resultDigest = null } = {}) {
    return this._mutate((doc, nowMs) => {
      const task = doc.tasks[taskId];
      if (!task) return { ok: false, accepted: false, written: false, code: 'task_not_found' };
      const s = task.subwork?.[subworkId];
      if (!s) return { ok: false, accepted: false, written: false, code: 'subwork_not_found' };
      const reconcile = { dispatch_state: s.dispatch_state, send_uncertain: s.send_uncertain === true, requires_reconciliation: s.dispatch_state === 'uncertain' || s.dispatch_state === 'in_flight', resend_allowed: false };
      if (s.status === 'superseded') {
        this._event(task, 'result.rejected_stale', { subwork_id: subworkId, reason: 'subwork_superseded' }, nowMs);
        return {
          ok: false, accepted: false, written: false, code: 'stale_worker_result_rejected', stale: true,
          task_generation: task.generation, subwork_generation: s.generation, reconcile,
          preserved_result_digest: s.result_digest ?? null,
        };
      }
      if (task.status !== 'active') return { ok: false, accepted: false, written: false, code: 'task_not_active', reconcile };
      if (generation !== null && Number(generation) !== s.generation) {
        return { ok: false, accepted: false, written: false, code: 'stale_task_generation', stale: true, current_generation: s.generation, reconcile };
      }
      if (fence !== null && s.fence !== null && Number(fence) !== s.fence) {
        return { ok: false, accepted: false, written: false, code: 'stale_worker_fence', stale: true, current_fence: s.fence, reconcile };
      }
      if (typeof resultDigest !== 'string' || !resultDigest) return { ok: false, accepted: false, written: false, code: 'result_digest_required' };
      s.result_digest = resultDigest.slice(0, 128);
      s.status = 'done';
      s.dispatch_state = 'confirmed';
      s.send_uncertain = false;
      s.updated_at_ms = nowMs;
      s.checkpoint = { phase: 'result_written', generation: s.generation, result_digest: s.result_digest, at_ms: nowMs };
      const allSub = Object.values(task.subwork || {});
      if (allSub.length > 0 && allSub.every(x => x.status === 'done')) {
        task.status = 'done';
        this._event(task, 'task.completed', { generation: task.generation, revision: task.revision }, nowMs);
      }
      task.updated_at_ms = nowMs;
      this._event(task, 'result.written', { subwork_id: subworkId, generation: s.generation, result_digest: s.result_digest.slice(0, 16) }, nowMs);
      return { ok: true, accepted: true, written: true, task_id: taskId, subwork_id: subworkId, result_digest: s.result_digest, generation: s.generation, task_status: task.status };
    });
  }

  reconcile(taskId, subworkId) {
    const doc = this.persist ? (() => { try { return this._read(); } catch { return null; } })() : this.doc;
    if (!doc) return { ok: false, code: 'task_registry_corrupt' };
    const task = doc.tasks[taskId];
    const s = task?.subwork?.[subworkId];
    if (!task || !s) return { ok: false, code: 'subwork_not_found' };
    const uncertain = s.dispatch_state === 'uncertain' || s.send_uncertain === true;
    return {
      ok: true, task_id: taskId, subwork_id: subworkId, revision: task.revision, generation: s.generation,
      status: s.status, dispatch_state: s.dispatch_state, requires_reconciliation: uncertain || s.dispatch_state === 'in_flight',
      send_uncertain: uncertain, resend_allowed: false, automatic_resend_allowed: false,
      pre_send_failure_retry_allowed: s.dispatch_state === 'failed_before_send' || s.dispatch_state === 'not_sent',
      checkpoint: s.checkpoint ?? null, task_checkpoint: task.checkpoint ?? null,
    };
  }

  getTask(taskId) {
    let doc;
    if (this.persist) { try { doc = this._read(); } catch { return null; } } else doc = this.doc;
    const task = doc.tasks[taskId];
    return task ? this._view(task) : null;
  }
}

export default TaskRegistry;
