/**
 * TV8-N-1225 — guarded session transfer state machine (NEX side).
 * Uses policy sessionPlan and a local isolated test driver only. Old session is never deleted.
 * Move ownership happens at most once after prepare -> verify -> create target -> ready approval.
 * Uncertain move requires explicit reconciliation; late ACKs never re-trigger a move.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionPlan } from './v8-policy.mjs';

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const clone = obj => JSON.parse(JSON.stringify(obj));
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, Math.min(50, Number(ms) || 0))));

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
    return out;
  }
  return v;
}
function digestRecord(rec) {
  const copy = { ...rec };
  delete copy.integrity;
  return sha(JSON.stringify(canon(copy)));
}

export function createLocalTestSessionDriver({ now = Date.now } = {}) {
  const targets = new Map();
  const stats = { created: 0, moves: 0, rollbacks: 0, discarded: 0 };
  return {
    localTestDriver: true, mode: 'isolated_local_test_driver',
    async createTarget({ transferId, toSession }) {
      stats.created += 1;
      const handle = 'local-target:' + sha(`${transferId}:${toSession}:${stats.created}:${now()}`).slice(0, 24);
      targets.set(handle, { toSession, createdAt: now(), transferId });
      return { ok: true, handle };
    },
    async moveOwnership({ transferId, toSession, targetHandle }) {
      stats.moves += 1;
      if (!targets.has(targetHandle) || targets.get(targetHandle).toSession !== toSession) return { ok: false, code: 'target_not_found' };
      return { ok: true, moved: true, ackId: 'local-ack:' + sha(`${transferId}:${toSession}:${stats.moves}`).slice(0, 24) };
    },
    async rollbackOwnership({ transferId, fromSession, toSession }) {
      stats.rollbacks += 1;
      return { ok: true, restored: true, ackId: 'local-rb:' + sha(`${transferId}:${fromSession}:${toSession}:${stats.rollbacks}`).slice(0, 24) };
    },
    async discardTarget({ handle }) {
      stats.discarded += 1;
      targets.delete(handle);
      return { ok: true };
    },
    stats() { return { ...stats }; },
  };
}

export class V8SessionTransferManager {
  constructor({ file = null, now = Date.now, driver = null, maxRecords = 200 } = {}) {
    this.file = file ? path.resolve(file) : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.driver = driver || createLocalTestSessionDriver({ now: this._now });
    this.maxRecords = Math.max(1, Math.min(2000, Number(maxRecords) || 200));
    this.records = {};
    this.corrupt = false;
    this._load();
  }

  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  setDriver(driver) { if (driver && typeof driver.createTarget === 'function' && typeof driver.moveOwnership === 'function' && typeof driver.rollbackOwnership === 'function') this.driver = driver; }
  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isObj(data) || data.schema !== 'nex.v8.sessionTransferStore.v1' || !isObj(data.records)) { this.corrupt = true; return; }
      for (const [id, rec] of Object.entries(data.records)) {
        if (!isObj(rec) || rec.transferId !== id || typeof rec.integrity !== 'string' || rec.integrity !== digestRecord(rec)) { this.corrupt = true; this.records = {}; return; }
      }
      this.records = data.records;
    } catch { this.corrupt = true; this.records = {}; }
  }
  _save() {
    if (!this.file || this.corrupt) return;
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.v8-session-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ schema: 'nex.v8.sessionTransferStore.v1', saved_at_ms: this._nowMs(), records: this.records }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);
  }
  _seal(rec) { rec.updated_at_ms = this._nowMs(); rec.integrity = digestRecord(rec); return rec; }
  _trim() {
    const ids = Object.keys(this.records);
    if (ids.length <= this.maxRecords) return;
    ids.sort((a, b) => (this.records[a].updated_at_ms || 0) - (this.records[b].updated_at_ms || 0));
    for (const id of ids.slice(0, ids.length - this.maxRecords)) {
      const st = this.records[id]?.state;
      if (['prepared', 'verified', 'target_created', 'ready'].includes(st)) continue;
      delete this.records[id];
    }
  }
  _history(rec, action, code = null) {
    rec.history.push({ action, at_ms: this._nowMs(), code });
    if (rec.history.length > 100) rec.history.splice(0, rec.history.length - 100);
  }
  _fail(code, extra = {}) { return { ok: false, code, ...extra }; }

  /** Read-only safe view (no raw summaries/content; only status/refs/digests). */
  get(transferId) {
    if (this.corrupt) return null;
    const rec = this.records[String(transferId || '')];
    return rec ? clone(rec) : null;
  }
  status() {
    const counts = {};
    for (const rec of Object.values(this.records)) counts[rec.state] = (counts[rec.state] || 0) + 1;
    return {
      schema: 'nex.v8.sessionTransferStatus.v1', corrupt: this.corrupt, state_counts: counts,
      total: Object.keys(this.records).length, driver: { local_test_driver: this.driver?.localTestDriver === true, mode: this.driver?.mode || 'custom' },
      old_sessions_deleted: 0, ownership_moves_max_per_transfer: 1, raw_content_stored: false,
    };
  }

  _validFacts(facts, { requirePlan = true } = {}) {
    const f = isObj(facts) ? facts : {};
    const missing = [];
    if (f.localTestDriver !== true) missing.push('local_test_driver');
    if (f.authorized !== true) missing.push('authorized');
    if (f.permissionVerified !== true) missing.push('permission');
    if (f.providerSupportsSessionTransfer !== true) missing.push('provider_session_transfer_unsupported');
    if (f.queueEmpty !== true) missing.push('queue_not_empty');
    if (f.taskComplete !== true) missing.push('task_not_complete');
    if (!Array.isArray(f.pendingTools) || f.pendingTools.length > 0) missing.push('pending_tools');
    if (f.projectIdentityVerified !== true) missing.push('project_identity');
    if (f.recordIntegrityVerified !== true) missing.push('record_integrity');
    if (f.rollbackError === true) missing.push('rollback_error');
    if (f.dirtyFile === true || f.dirtyWorktree === true) missing.push('dirty_file');
    if (f.permissionChanged === true) missing.push('permission_changed');
    if (f.revisionOk === false) missing.push('stale_revision');
    if (f.scopeOk === false) missing.push('scope_mismatch');
    if (f.sessionOk === false) missing.push('wrong_session');
    let plan = f.planDecision;
    if (requirePlan) {
      const p = sessionPlan(f.plan);
      plan = p;
      if (p !== 'propose-new') missing.push(p === 'hold' ? 'plan_authorization_uncertain' : 'session_plan_keep');
    } else if (plan !== 'propose-new') missing.push('session_plan_keep');
    return { ok: missing.length === 0, missing, planDecision: plan };
  }

  _recordFor(id) {
    if (this.corrupt) return { error: this._fail('session_state_corrupt', { corrupt: true }) };
    const rec = this.records[id];
    return rec ? { rec } : { error: this._fail('transfer_not_found') };
  }
  _recheck(rec, facts) {
    if (!rec || rec.integrity !== digestRecord(rec)) return { ok: false, code: 'record_integrity_failed' };
    if (rec.cancelled || rec.state === 'cancelled') return { ok: false, code: 'transfer_cancelled' };
    if (rec.closed || rec.state === 'closed') return { ok: false, code: 'session_closed' };
    if (rec.timed_out) return { ok: false, code: 'transfer_timed_out' };
    if (rec.rollback_error) return { ok: false, code: 'rollback_error_blocks_transfer' };
    if (isObj(facts)) {
      const v = this._validFacts(facts, { requirePlan: true });
      if (!v.ok) return { ok: false, code: 'local_verification_failed:' + v.missing[0], missing: v.missing };
    }
    return { ok: true };
  }

  async prepare(body = {}) {
    if (this.corrupt) return { ok: false, code: 'session_state_corrupt', corrupt: true };
    const id = body.transferId ?? body.transfer_id;
    if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, code: 'invalid_transfer_id' };
    if (this.records[id]) return { ok: true, duplicate: true, state: this.records[id].state, record: this.get(id), moved: false };
    const fromSession = body.fromSession ?? body.from_session;
    const toSession = body.toSession ?? body.to_session;
    const projectId = body.projectId ?? body.project_id;
    if (![fromSession, toSession, projectId].every(x => typeof x === 'string' && ID_RE.test(x))) return { ok: false, code: 'invalid_session_or_project_id' };
    if (fromSession === toSession) return { ok: false, code: 'same_session' };
    const revision = body.revision;
    if (!Number.isSafeInteger(revision) || revision < 0) return { ok: false, code: 'invalid_revision' };
    if (body.expectedRevision !== undefined && body.expectedRevision !== revision) return { ok: false, code: 'stale_revision' };
    const facts = isObj(body.facts) ? body.facts : body;
    const v = this._validFacts(facts, { requirePlan: true });
    const nowMs = this._nowMs();
    const rec = {
      schema: 'nex.v8.sessionTransferRecord.v1', transferId: id, state: 'prepared',
      created_at_ms: nowMs, updated_at_ms: nowMs, fromSession, toSession, projectId, revision,
      provider: typeof body.provider === 'string' && ID_RE.test(body.provider) ? body.provider : 'unknown',
      providerSupportsSessionTransfer: facts.providerSupportsSessionTransfer === true,
      localTestDriver: facts.localTestDriver === true,
      facts: {
        authorized: facts.authorized === true, permissionVerified: facts.permissionVerified === true,
        queueEmpty: facts.queueEmpty === true, taskComplete: facts.taskComplete === true,
        pendingToolsCount: Array.isArray(facts.pendingTools) ? facts.pendingTools.length : -1,
        projectIdentityVerified: facts.projectIdentityVerified === true,
        recordIntegrityVerified: facts.recordIntegrityVerified === true,
        rollbackError: facts.rollbackError === true, planDecision: v.planDecision === 'hold' ? 'hold' : (v.planDecision || 'keep'),
        planDigest: sha(JSON.stringify(canon(isObj(facts.plan) ? facts.plan : null))),
      },
      localApproval: { approved: false, approvedBy: null, at_ms: null },
      target: { handle: null, created_at_ms: null },
      ownership: { ownerSession: fromSession, moves: 0, fence: 0, rollbacks: 0 },
      oldSessionRetained: true, cancelled: false, closed: false, timed_out: false, rolled_back: false, rollback_error: false,
      reconcile_required: false, late_acks: 0, driver_ack: null, last_code: null, history: [],
      integrity: null,
    };
    if (!v.ok) {
      rec.state = 'kept'; rec.last_code = v.missing[0]; rec.rejected_reason = v.missing.join(',');
      this._history(rec, 'prepare_rejected_keep_existing', v.missing[0]);
      this._seal(rec); this.records[id] = rec; this._trim(); this._save();
      return { ok: false, code: v.missing[0] === 'provider_session_transfer_unsupported' ? 'session_switch_unsupported' : 'transfer_preconditions_not_met', missing: v.missing, kept: true, state: 'kept', moved: false, record: this.get(id) };
    }
    this._history(rec, 'prepared');
    this._seal(rec); this.records[id] = rec; this._trim(); this._save();
    return { ok: true, state: 'prepared', kept: false, moved: false, record: this.get(id), ownership_moved: false };
  }

  async verify(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved' || rec.state === 'rolled_back' || rec.state === 'reconcile_required') return { ok: true, duplicate: true, state: rec.state, moved: false, record: this.get(transferId) };
    if (rec.state !== 'prepared') return { ok: false, code: 'invalid_state_for_verify', state: rec.state };
    const facts = isObj(body.facts) ? body.facts : null;
    const chk = this._recheck(rec, facts);
    if (!chk.ok) {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = chk.code;
      this._history(rec, 'verify_failed_no_transfer', chk.code); this._seal(rec); this._save();
      return { ok: false, code: chk.code, state: 'rolled_back', moved: false, record: this.get(transferId) };
    }
    rec.state = 'verified'; rec.last_code = null; this._history(rec, 'verified'); this._seal(rec); this._save();
    return { ok: true, state: 'verified', moved: false, record: this.get(transferId) };
  }

  async createTarget(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved' || rec.state === 'rolled_back' || rec.state === 'reconcile_required') return { ok: true, duplicate: true, state: rec.state, moved: false, record: this.get(transferId) };
    if (rec.state !== 'verified') return { ok: false, code: 'invalid_state_for_create_target', state: rec.state };
    const chk = this._recheck(rec, isObj(body.facts) ? body.facts : null);
    if (!chk.ok) { rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = chk.code; this._history(rec, 'create_target_blocked', chk.code); this._seal(rec); this._save(); return { ok: false, code: chk.code, state: 'rolled_back', moved: false }; }
    let out;
    try { out = await this.driver.createTarget({ transferId, fromSession: rec.fromSession, toSession: rec.toSession, projectId: rec.projectId, revision: rec.revision }); }
    catch (e) { out = { ok: false, code: typeof e?.code === 'string' ? e.code : 'driver_exception' }; }
    if (isObj(body.fault) && body.fault.targetCreateFail === true) out = { ok: false, code: 'simulated_target_create_failure' };
    if (!out || out.ok !== true || typeof out.handle !== 'string' || !out.handle) {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = out?.code || 'target_create_failed';
      this._history(rec, 'target_create_failed', rec.last_code); this._seal(rec); this._save();
      return { ok: false, code: 'target_create_failed', detail_code: rec.last_code, state: 'rolled_back', moved: false, record: this.get(transferId) };
    }
    rec.target = { handle: out.handle, created_at_ms: this._nowMs() };
    rec.state = 'target_created'; this._history(rec, 'target_created'); this._seal(rec); this._save();
    return { ok: true, state: 'target_created', target_handle: out.handle, moved: false, record: this.get(transferId) };
  }

  async ready(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'ready') return { ok: true, duplicate: true, state: 'ready', moved: false, record: this.get(transferId) };
    if (rec.state !== 'target_created') return { ok: false, code: 'invalid_state_for_ready', state: rec.state };
    const chk = this._recheck(rec, isObj(body.facts) ? body.facts : null);
    if (!chk.ok) { rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = chk.code; this._history(rec, 'ready_blocked', chk.code); this._seal(rec); this._save(); return { ok: false, code: chk.code, state: 'rolled_back', moved: false }; }
    const approval = body.approval;
    if (!isObj(approval) || approval.approved !== true || typeof approval.approvedBy !== 'string' || !ID_RE.test(approval.approvedBy)) {
      this._history(rec, 'ready_approval_missing', 'missing_local_approval'); this._seal(rec); this._save();
      return { ok: false, code: 'missing_local_approval', state: rec.state, moved: false, record: this.get(transferId) };
    }
    rec.localApproval = { approved: true, approvedBy: approval.approvedBy, at_ms: this._nowMs() };
    rec.state = 'ready'; rec.last_code = null; this._history(rec, 'ready_approved'); this._seal(rec); this._save();
    return { ok: true, state: 'ready', moved: false, record: this.get(transferId) };
  }

  async commit(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved') return { ok: true, duplicate: true, already_moved: true, moved: false, state: 'moved', record: this.get(transferId) };
    if (rec.state === 'reconcile_required') return { ok: false, code: 'reconcile_required', reconcileRequired: true, moved: false, state: rec.state, record: this.get(transferId) };
    if (rec.state !== 'ready') return { ok: false, code: 'invalid_state_for_commit', state: rec.state, moved: false };
    const chk = this._recheck(rec, isObj(body.facts) ? body.facts : null);
    if (!chk.ok) { rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = chk.code; this._history(rec, 'commit_blocked', chk.code); this._seal(rec); this._save(); return { ok: false, code: chk.code, state: 'rolled_back', moved: false }; }
    const approval = body.approval;
    if (!isObj(approval) || approval.approved !== true || typeof approval.approvedBy !== 'string' || approval.approvedBy !== rec.localApproval.approvedBy || !ID_RE.test(approval.approvedBy)) {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = 'missing_or_mismatched_local_approval';
      this._history(rec, 'commit_approval_missing', rec.last_code); this._seal(rec); this._save();
      return { ok: false, code: 'missing_or_mismatched_local_approval', state: 'rolled_back', moved: false, record: this.get(transferId) };
    }
    if (body.fault && body.fault.abortBeforeMove === true) {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = 'cancelled_before_move';
      this._history(rec, 'commit_aborted', rec.last_code); this._seal(rec); this._save();
      return { ok: false, code: 'cancelled_before_move', state: 'rolled_back', moved: false, record: this.get(transferId) };
    }
    if (rec.ownership.moves !== 0 || rec.ownership.ownerSession !== rec.fromSession) return { ok: false, code: 'ownership_move_already_attempted', moved: false };
    let out;
    try { out = await this.driver.moveOwnership({ transferId, fromSession: rec.fromSession, toSession: rec.toSession, targetHandle: rec.target.handle, projectId: rec.projectId, revision: rec.revision, idempotencyKey: `${transferId}:move:1` }); }
    catch (e) { out = { ok: false, uncertain: true, code: typeof e?.code === 'string' ? e.code : 'driver_exception_uncertain' }; }
    const fault = isObj(body.fault) ? body.fault : {};
    if (fault.moveUncertain === true) out = { ok: false, uncertain: true, code: 'simulated_uncertain_ack' };
    if (fault.moveFail === true) out = { ok: false, uncertain: false, code: 'simulated_move_failure' };
    if (out && out.uncertain === true) {
      rec.state = 'reconcile_required'; rec.reconcile_required = true; rec.last_code = out.code || 'move_uncertain';
      this._history(rec, 'move_uncertain_reconcile_required', rec.last_code); this._seal(rec); this._save();
      return { ok: false, code: 'ownership_move_uncertain', reconcileRequired: true, state: rec.state, moved: false, record: this.get(transferId) };
    }
    if (!out || out.ok !== true || out.moved !== true) {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = out?.code || 'ownership_move_failed';
      this._history(rec, 'move_failed_no_transfer', rec.last_code); this._seal(rec); this._save();
      return { ok: false, code: 'ownership_move_failed', detail_code: rec.last_code, state: rec.state, moved: false, record: this.get(transferId) };
    }
    rec.ownership.ownerSession = rec.toSession; rec.ownership.moves = 1; rec.ownership.fence += 1;
    rec.driver_ack = { ackId: out.ackId || null, at_ms: this._nowMs() };
    rec.state = 'moved'; rec.reconcile_required = false; rec.last_code = null;
    this._history(rec, 'ownership_moved'); this._seal(rec); this._save();
    return { ok: true, state: 'moved', moved: true, duplicate: false, ownership: clone(rec.ownership), oldSessionRetained: true, record: this.get(transferId) };
  }

  async cancel(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved') return { ok: false, code: 'already_moved', state: rec.state, moved: false };
    if (rec.state === 'reconcile_required') { rec.cancelled = true; rec.last_code = 'reconcile_required'; this._history(rec, 'cancel_requested_reconcile_required'); this._seal(rec); this._save(); return { ok: false, code: 'reconcile_required', state: rec.state, moved: false, reconcileRequired: true }; }
    rec.cancelled = true; rec.state = 'cancelled'; rec.last_code = typeof body.reason === 'string' ? body.reason.slice(0, 80) : 'cancelled';
    if (rec.target.handle) { try { await this.driver.discardTarget?.({ handle: rec.target.handle }); } catch {} }
    this._history(rec, 'cancelled', rec.last_code); this._seal(rec); this._save();
    return { ok: true, state: 'cancelled', moved: false, oldSessionRetained: true, record: this.get(transferId) };
  }

  async close(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved') return { ok: false, code: 'already_moved', state: rec.state, moved: false, closed: false };
    if (rec.state === 'reconcile_required') return { ok: false, code: 'reconcile_required', state: rec.state, moved: false, closed: false, reconcileRequired: true };
    rec.cancelled = true; rec.closed = true; rec.state = 'closed'; rec.last_code = typeof body.reason === 'string' ? body.reason.slice(0, 80) : 'session_closed';
    if (rec.target.handle) { try { await this.driver.discardTarget?.({ handle: rec.target.handle }); } catch {} }
    this._history(rec, 'session_closed', rec.last_code); this._seal(rec); this._save();
    return { ok: true, state: 'closed', closed: true, moved: false, oldSessionRetained: true, record: this.get(transferId) };
  }

  async timeout(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'moved') return { ok: false, code: 'already_moved', state: rec.state, moved: false };
    rec.timed_out = true;
    if (rec.state !== 'reconcile_required') {
      rec.state = 'timed_out'; rec.last_code = typeof body.reason === 'string' ? body.reason.slice(0, 80) : 'timeout';
      if (rec.target.handle) { try { await this.driver.discardTarget?.({ handle: rec.target.handle }); } catch {} }
    } else rec.last_code = 'reconcile_required_after_timeout';
    this._history(rec, 'timed_out', rec.last_code); this._seal(rec); this._save();
    return { ok: true, state: rec.state, timed_out: true, moved: false, oldSessionRetained: true, record: this.get(transferId) };
  }

  async rollback(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state === 'reconcile_required') return { ok: false, code: 'reconcile_required_before_rollback', state: rec.state, moved: false };
    if (rec.state === 'rolled_back') return { ok: true, duplicate: true, state: 'rolled_back', moved: false, restored: true, record: this.get(transferId) };
    if (rec.rollback_error) return { ok: false, code: 'rollback_error_blocks_transfer', state: rec.state, moved: false };
    if (rec.state === 'moved') {
      let out;
      try { out = await this.driver.rollbackOwnership({ transferId, fromSession: rec.fromSession, toSession: rec.toSession, targetHandle: rec.target.handle, idempotencyKey: `${transferId}:rollback:1` }); }
      catch (e) { out = { ok: false, code: typeof e?.code === 'string' ? e.code : 'rollback_driver_exception' }; }
      if (isObj(body.fault) && body.fault.rollbackFail === true) out = { ok: false, code: 'simulated_rollback_failure' };
      if (!out || out.ok !== true || out.restored !== true) {
        rec.rollback_error = true; rec.state = 'rollback_error'; rec.last_code = out?.code || 'rollback_failed';
        this._history(rec, 'rollback_failed', rec.last_code); this._seal(rec); this._save();
        return { ok: false, code: 'rollback_failed', detail_code: rec.last_code, state: 'rollback_error', moved: true, rollbackError: true, record: this.get(transferId) };
      }
      rec.ownership.ownerSession = rec.fromSession; rec.ownership.rollbacks += 1;
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = 'rolled_back_to_old_session';
      rec.oldSessionRetained = true; rec.driver_ack = { ackId: out.ackId || null, at_ms: this._nowMs() };
      this._history(rec, 'ownership_rolled_back'); this._seal(rec); this._save();
      return { ok: true, state: 'rolled_back', moved: false, restored: true, oldSessionRetained: true, ownership: clone(rec.ownership), record: this.get(transferId) };
    }
    rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = 'rolled_back_before_move';
    if (rec.target.handle) { try { await this.driver.discardTarget?.({ handle: rec.target.handle }); } catch {} }
    this._history(rec, 'rolled_back_before_move'); this._seal(rec); this._save();
    return { ok: true, state: 'rolled_back', moved: false, restored: true, oldSessionRetained: true, ownership: clone(rec.ownership), record: this.get(transferId) };
  }

  async reconcile(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    if (rec.state !== 'reconcile_required') return { ok: false, code: 'not_reconcile_required', state: rec.state };
    if (typeof body.moved !== 'boolean') return { ok: false, code: 'explicit_moved_boolean_required', state: rec.state };
    rec.reconcile_required = false;
    if (body.moved === true) {
      rec.ownership.ownerSession = rec.toSession; rec.ownership.moves = 1; rec.ownership.fence += 1;
      rec.driver_ack = { ackId: typeof body.ackId === 'string' && ID_RE.test(body.ackId) ? body.ackId : 'reconciled-moved', at_ms: this._nowMs() };
      rec.state = 'moved'; rec.last_code = 'reconciled_moved';
    } else {
      rec.state = 'rolled_back'; rec.rolled_back = true; rec.last_code = 'reconciled_not_moved';
      if (rec.target.handle) { try { await this.driver.discardTarget?.({ handle: rec.target.handle }); } catch {} }
    }
    this._history(rec, 'reconciled', rec.last_code); this._seal(rec); this._save();
    return { ok: true, state: rec.state, moved: rec.state === 'moved', ownership: clone(rec.ownership), oldSessionRetained: true, record: this.get(transferId) };
  }

  lateAck(transferId, body = {}) {
    const r = this._recordFor(transferId); if (r.error) return r.error;
    const rec = r.rec;
    rec.late_acks += 1;
    this._history(rec, 'late_ack_ignored');
    this._seal(rec); this._save();
    return { ok: true, ignored: true, state: rec.state, moved: false, late_acks: rec.late_acks, ownership: clone(rec.ownership), oldSessionRetained: true, ack_ref: typeof body.ackId === 'string' && ID_RE.test(body.ackId) ? body.ackId : null, record: this.get(transferId) };
  }
}

export default { V8SessionTransferManager, createLocalTestSessionDriver };
