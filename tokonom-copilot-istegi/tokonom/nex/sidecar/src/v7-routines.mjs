/**
 * TV7-N-1225 — TokenEconomizer microskills / loopguard / toolprune adaptation for NEX events.
 *
 * Adapts concepts from Microsoft TokenEconomizer (MIT, Copyright (c) 2026 Microsoft):
 * - routine lifecycle candidate -> shadow -> verified -> approved -> suspended (no paid judge)
 * - loop/progress separation using strict free heuristics; new token/result/revision counts as progress
 * - evidence-gated tool pruning with protected tools (cancel/status_query/rollback always kept and
 *   restored on need)
 * Portions adapted; see THIRD_PARTY_LICENSES. No raw prompt/reply/path/content is retained.
 */
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DIGEST_RE = /^[A-Za-z0-9_.:+/=@-]{1,160}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function validId(v) { return typeof v === 'string' && ID_RE.test(v); }
function validDigest(v) { return typeof v === 'string' && DIGEST_RE.test(v); }

export const V7_ROUTINE_STATES = Object.freeze(['CANDIDATE', 'SHADOW', 'VERIFIED', 'APPROVED', 'SUSPENDED']);
export const V7_PROTECTED_TOOLS = Object.freeze(['cancel', 'status_query', 'rollback', 'status', 'reconcile', 'resume']);
export const V7_LOOP_THRESHOLDS = Object.freeze({
  min_turns: 20, gate_min_turns: 18, edit_churn: 4, distinct_edit_files: 3,
  error_outputs: 6, stagnation: 0.20, gate_error_outputs: 8,
  repeated_waits: 6, progress_window_turns: 8, envelope_margin: 1.25, backstop_mult: 2.5,
});
export const V7_ROUTINE_CONSTANTS = Object.freeze({
  K_SHADOW: 2, K_VERIFY: 3, GAMMA: 0.8, LAMBDA: 5.0, SCORE_FLOOR: 0.0,
  FIRE_GATE: 0.40, FIRE_MIN_N: 4, HARD_KILL: true, PAID_JUDGE: false,
});

/** Progress-aware loop guard. No paid judge is ever invoked. */
export class V7LoopGuard {
  constructor({ thresholds = {}, now = Date.now } = {}) {
    this.thr = { ...V7_LOOP_THRESHOLDS, ...thresholds };
    this._now = typeof now === 'function' ? now : Date.now;
    this.seen = new Map();
    this.failureCounts = new Map();
    this.turns = 0;
    this.toolCalls = 0;
    this.editChurn = 0;
    this.distinctEditFiles = 0;
    this.errorOutputs = 0;
    this.repeatedFailureSigs = 0;
    this.totalFailures = 0;
    this.repeatedWaits = 0;
    this.waitWithoutProgress = 0;
    this.progressEvents = 0;
    this.lastProgressTurn = -1;
    this.lastProgressKind = null;
    this.lastRevision = null;
    this.events = [];
  }
  _newEvidence(kind, digest) {
    if (!validDigest(digest)) return false;
    const key = `${kind}:${digest}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, this.turns);
    if (this.seen.size > 2000) {
      const first = this.seen.keys().next().value;
      this.seen.delete(first);
    }
    return true;
  }
  /** Ingest content-free event metadata only. */
  ingest(ev = {}) {
    if (!isObj(ev) || typeof ev.kind !== 'string') return { ok: false, code: 'invalid_event' };
    const kind = ev.kind;
    const protectedKinds = ['cancel', 'status_query', 'rollback'];
    if (!['tool_call', 'tool_result', 'tool_use', 'llm_turn', 'token', 'revision', 'wait', 'error', 'status_query', 'cancel', 'rollback', 'task_started', 'task_completed', 'phase_change'].includes(kind)) {
      return { ok: false, code: 'unsupported_event_kind' };
    }
    if (!protectedKinds.includes(kind)) this.turns += 1;
    let progressed = false;
    if (kind === 'tool_call' || kind === 'tool_use') this.toolCalls += 1;
    if (kind === 'tool_call' && (ev.edit === true || ev.tool === 'edit' || ev.tool === 'write' || ev.tool === 'apply_patch')) {
      this.editChurn += 1;
      if (typeof ev.targetDigest === 'string' && validDigest(ev.targetDigest) && !this.seen.has(`edit:${ev.targetDigest}`)) {
        this.seen.set(`edit:${ev.targetDigest}`, this.turns);
        this.distinctEditFiles += 1;
      }
    }
    if (kind === 'error' || (kind === 'tool_result' && ev.ok === false)) {
      this.errorOutputs += 1;
      this.totalFailures += 1;
      const sig = validDigest(ev.failureDigest) ? `f:${ev.failureDigest}` : (validId(ev.tool) ? `t:${ev.tool}` : 'unknown');
      const n = (this.failureCounts.get(sig) || 0) + 1;
      this.failureCounts.set(sig, n);
      if (n >= 2) this.repeatedFailureSigs += 1;
    }
    if (kind === 'revision') {
      if (ev.revision !== undefined && ev.revision !== null && String(ev.revision) !== String(this.lastRevision)) {
        progressed = true; this.lastRevision = String(ev.revision).slice(0, 80);
      } else if (validDigest(ev.digest) && this._newEvidence('revision', ev.digest)) progressed = true;
    } else if (kind === 'token' || kind === 'tool_result' || kind === 'tool_use' || kind === 'phase_change' || kind === 'task_completed') {
      if (validDigest(ev.digest)) progressed = this._newEvidence(kind, ev.digest);
      else if (kind === 'tool_result' && ev.ok === true && ev.newEvidence === true) progressed = true;
      else if (kind === 'phase_change') progressed = true;
    } else if (kind === 'wait') {
      // Waiting with identical/absent observed state is not progress; new digest is evidence.
      if (validDigest(ev.digest) && this._newEvidence('wait', ev.digest)) progressed = true;
    }
    if (kind === 'wait') {
      if (progressed) { this.waitWithoutProgress = 0; this.repeatedWaits = 0; }
      else { this.waitWithoutProgress += 1; this.repeatedWaits += 1; }
    } else if (progressed) {
      this.waitWithoutProgress = 0;
      this.repeatedWaits = 0;
    }
    if (progressed) {
      this.progressEvents += 1;
      this.lastProgressTurn = this.turns;
      this.lastProgressKind = kind;
    }
    this.events.push({ at_ms: this._now(), kind, progressed, tool: validId(ev.tool) ? ev.tool : null });
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    return { ok: true, progressed, turns: this.turns, state: this.state() };
  }
  state() {
    const stagnation = this.totalFailures ? this.repeatedFailureSigs / Math.max(1, this.totalFailures) : 0;
    return {
      turns: this.turns, toolCalls: this.toolCalls, editChurn: this.editChurn, distinctEditFiles: this.distinctEditFiles,
      errorOutputs: this.errorOutputs, repeatedFailureSigs: this.repeatedFailureSigs, stagnation,
      repeatedWaits: this.repeatedWaits, waitWithoutProgress: this.waitWithoutProgress,
      progressEvents: this.progressEvents, lastProgressTurn: this.lastProgressTurn, lastProgressKind: this.lastProgressKind,
      recentProgress: this.lastProgressTurn >= 0 && (this.turns - this.lastProgressTurn) <= this.thr.progress_window_turns,
    };
  }
  /** Cheap deterministic gate (analogue of gate_for_judge; never invokes a paid judge). */
  gateForReview(s = this.state()) {
    if (s.recentProgress) return false;
    return s.turns >= this.thr.gate_min_turns && (s.repeatedFailureSigs >= 1 || s.errorOutputs >= this.thr.gate_error_outputs || s.waitWithoutProgress >= this.thr.repeated_waits);
  }
  /** Strict no-judge heuristic (adapted is_stuck + repeated-wait progress rule). */
  isStuck(s = this.state()) {
    if (s.recentProgress) return false;
    const churny = s.editChurn >= this.thr.edit_churn || s.distinctEditFiles >= this.thr.distinct_edit_files;
    const noisy = s.errorOutputs >= this.thr.error_outputs;
    const repeating = s.stagnation >= this.thr.stagnation && s.repeatedFailureSigs >= 1;
    const stuckWork = churny && noisy && repeating;
    const stuckWait = s.turns >= this.thr.min_turns && s.waitWithoutProgress >= this.thr.repeated_waits;
    return stuckWork || stuckWait;
  }
  assess({ envelope = null } = {}) {
    const s = this.state();
    const productive = s.recentProgress === true;
    if (productive) return { decision: 'continue', abort: false, productive: true, classification: 'progressing', reason: `new_evidence:${s.lastProgressKind || 'observed'}`, state: s, paid_judge_calls: 0 };
    if (s.turns >= this.thr.min_turns && s.waitWithoutProgress >= this.thr.repeated_waits) {
      return { decision: 'hold', abort: false, productive: false, classification: 'repeated_wait_no_progress', reason: 'repeated_wait_without_new_evidence', state: s, paid_judge_calls: 0 };
    }
    if (this.isStuck(s)) {
      const overEnvelope = envelope !== null && Number.isFinite(Number(envelope)) && s.turns >= Number(envelope);
      return { decision: 'hold', abort: overEnvelope, productive: false, classification: 'stuck_loop', reason: overEnvelope ? 'stuck_loop_past_envelope' : 'stuck_loop_repeated_failure', state: s, paid_judge_calls: 0 };
    }
    return { decision: 'continue', abort: false, productive: false, classification: 'normal', reason: 'not_stuck', state: s, paid_judge_calls: 0 };
  }
}

/** Evidence-gated tool pruning; protected tools are never removed and pruned tools restore on need. */
export class V7ToolPruner {
  constructor({ evidence = 2, protectedTools = V7_PROTECTED_TOOLS, judge = false } = {}) {
    this.evidence = Math.max(1, Math.min(20, Number(evidence) || 2));
    this.protected = new Set([...V7_PROTECTED_TOOLS, ...(Array.isArray(protectedTools) ? protectedTools : [])].filter(validId));
    this.catalog = new Set();
    this.used = new Set();
    this.streaks = new Map();
    this.excluded = new Set();
    this.judge = false; // paid judge is never used
    this.judge_calls = 0;
  }
  observeCatalog(names = []) {
    for (const n of Array.isArray(names) ? names.slice(0, 200) : []) if (validId(n)) { this.catalog.add(n); if (!this.streaks.has(n)) this.streaks.set(n, 0); }
    return this.status();
  }
  recordUse(tool) {
    if (!validId(tool)) return { ok: false, code: 'invalid_tool' };
    this.used.add(tool);
    this.catalog.add(tool);
    this.streaks.set(tool, 0);
    const restored = this.excluded.delete(tool);
    return { ok: true, tool, restored, used: true, protected: this.protected.has(tool) };
  }
  afterSession(usedTools = []) {
    for (const t of Array.isArray(usedTools) ? usedTools : []) if (validId(t)) { this.used.add(t); this.catalog.add(t); this.streaks.set(t, 0); this.excluded.delete(t); }
    for (const t of this.catalog) {
      if (this.protected.has(t) || this.used.has(t)) { this.excluded.delete(t); continue; }
      this.streaks.set(t, (this.streaks.get(t) || 0) + 1);
      if (this.streaks.get(t) >= this.evidence) this.excluded.add(t);
    }
    return this.plan();
  }
  plan(catalogNames = null, { required = [] } = {}) {
    if (Array.isArray(catalogNames)) this.observeCatalog(catalogNames);
    const need = new Set((Array.isArray(required) ? required : []).filter(validId));
    const restored = [];
    for (const t of need) {
      if (this.catalog.has(t)) {
        this.streaks.set(t, 0);
        if (this.excluded.delete(t)) restored.push(t);
      }
    }
    const excluded = [];
    const keptSet = new Set(this.protected);
    for (const t of this.catalog) {
      if (this.protected.has(t) || this.used.has(t) || need.has(t) || t.startsWith('v7:required')) {
        this.excluded.delete(t);
        keptSet.add(t);
      } else if ((this.streaks.get(t) || 0) >= this.evidence) {
        this.excluded.add(t);
        excluded.push(t);
      } else keptSet.add(t);
    }
    return { kept: [...keptSet].sort(), excluded: excluded.sort(), restored: restored.sort(), protected: [...this.protected].sort(), judge_used: false, judge_calls: 0 };
  }
  status() {
    return {
      schema: 'nex.v7.toolPruner.v1', evidence_threshold: this.evidence,
      catalog: [...this.catalog].sort(), used: [...this.used].sort(), excluded: [...this.excluded].sort(),
      protected: [...this.protected].sort(), streaks: Object.fromEntries([...this.streaks.entries()].map(([k, v]) => [k, v])),
      judge_enabled: false, paid_judge_calls: 0,
    };
  }
}

/** Routine lifecycle: candidate -> shadow -> verified -> approved -> suspended. */
export class V7RoutineTracker {
  constructor({ now = Date.now, constants = {}, maxRoutines = 100, evidence = 2 } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.C = { ...V7_ROUTINE_CONSTANTS, ...constants };
    this.maxRoutines = Math.max(1, Math.min(1000, Number(maxRoutines) || 100));
    this.routines = new Map();
    this.seq = 0;
    this.loop = new V7LoopGuard({ now });
    this.toolPruner = new V7ToolPruner({ evidence });
    this.counters = { observations: 0, candidates: 0, promotions_shadow: 0, promotions_verified: 0, approvals: 0, suspensions: 0, rollbacks: 0, paid_judge_calls: 0 };
  }
  _sanitizeId(v) { return validId(v) ? v : null; }
  _view(r) {
    return {
      schema: 'nex.v7.routine.v1', skill_id: r.skill_id, version: r.version, scope: r.scope, read_only: r.read_only === true,
      state: r.state, confirms: r.confirms.length, contradictions: r.contradictions.length,
      fire_num: r.fire_num, fire_den: r.fire_den, firing_rate: r.fire_den ? Number((r.fire_num / r.fire_den).toFixed(4)) : null,
      invocations: r.invocations, successes: r.successes, failures: r.failures,
      approved_by: r.approved_by || null, approved_at_ms: r.approved_at_ms || null,
      promoted_at_ms: r.promoted_at_ms || null, verified_at_ms: r.verified_at_ms || null,
      suspended_at_ms: r.suspended_at_ms || null, suspend_reason: r.suspend_reason || null,
      score: Number(r.score.toFixed(4)), auto_execute: false, paid_judge: false,
    };
  }
  registerCandidate(skillId, { version = '1', scope = 'default', readOnly = true, signature = null, highRisk = false } = {}) {
    const id = this._sanitizeId(skillId);
    if (!id) return { ok: false, code: 'invalid_skill_id' };
    if (this.routines.has(id)) return { ok: true, existing: true, routine: this._view(this.routines.get(id)) };
    if (this.routines.size >= this.maxRoutines) return { ok: false, code: 'routine_limit_reached' };
    const r = {
      skill_id: id, version: String(version).slice(0, 30), scope: String(scope).slice(0, 80), read_only: readOnly === true,
      high_risk: highRisk === true, signature_digest: validDigest(signature) ? signature : null,
      state: 'CANDIDATE', confirms: [], contradictions: [], confirm_digests: new Set(), contradict_digests: new Set(),
      fire_num: 0, fire_den: 0, invocations: 0, successes: 0, failures: 0,
      outcome_digests: new Set(),
      score: 0, promoted_at_ms: null, verified_at_ms: null, approved_at_ms: null, approved_by: null,
      suspended_at_ms: null, suspend_reason: null, created_at_ms: this._now(),
    };
    this.routines.set(id, r);
    this.counters.candidates += 1;
    return { ok: true, routine: this._view(r) };
  }
  _recomputeScore(r, seq) {
    let s = 0;
    for (const c of r.confirms) s += this.C.GAMMA ** Math.max(0, seq - c.seq);
    for (const c of r.contradictions) s -= this.C.LAMBDA * (this.C.GAMMA ** Math.max(0, seq - c.seq));
    r.score = s;
    return s;
  }
  _suspend(r, reason) {
    if (r.state !== 'SUSPENDED') this.counters.suspensions += 1;
    r.state = 'SUSPENDED';
    r.suspended_at_ms = this._now();
    r.suspend_reason = String(reason || 'contradiction').slice(0, 80);
  }
  recordOutcome(skillId, { taskDigest, ok = false, exercised = true, fired = false, version = null, scope = null, readOnly = null, errorCode = null } = {}) {
    const id = this._sanitizeId(skillId);
    if (!id) return { ok: false, code: 'invalid_skill_id' };
    if (!validDigest(taskDigest)) return { ok: false, code: 'invalid_task_digest' };
    let r = this.routines.get(id);
    if (!r) {
      const reg = this.registerCandidate(id, { version: version || '1', scope: scope || 'default', readOnly: readOnly !== false });
      if (!reg.ok) return reg;
      r = this.routines.get(id);
    }
    if (scope !== null && String(scope).slice(0, 80) !== r.scope) return { ok: false, code: 'scope_mismatch' };
    if (version !== null && String(version).slice(0, 30) !== r.version) return { ok: false, code: 'version_mismatch' };
    if (readOnly !== null && (readOnly === true) !== r.read_only) return { ok: false, code: 'permission_changed' };
    // Duplicate task events are idempotent: never double-count confirmation/firing/progress.
    if (r.outcome_digests.has(taskDigest)) return { ok: true, duplicate: true, routine: this._view(r) };
    r.outcome_digests.add(taskDigest);
    if (r.outcome_digests.size > 500) r.outcome_digests.delete(r.outcome_digests.values().next().value);
    this.counters.observations += 1;
    const seq = ++this.seq;
    r.invocations += 1;
    if (exercised === true) { r.fire_den += 1; if (fired === true) r.fire_num += 1; }
    if (ok === true) {
      r.successes += 1;
      if (!r.confirm_digests.has(taskDigest)) {
        r.confirm_digests.add(taskDigest);
        r.confirms.push({ digest: taskDigest, seq, at_ms: this._now() });
        if (r.confirms.length > 50) r.confirms.splice(0, r.confirms.length - 50);
      }
      if (r.state === 'CANDIDATE' && r.confirms.length >= this.C.K_SHADOW) {
        r.state = 'SHADOW'; r.promoted_at_ms = this._now(); this.counters.promotions_shadow += 1;
      } else if (r.state === 'SHADOW' && r.confirms.length >= this.C.K_VERIFY && r.contradictions.length === 0) {
        r.state = 'VERIFIED'; r.verified_at_ms = this._now(); this.counters.promotions_verified += 1;
      }
    } else {
      r.failures += 1;
      if (!r.contradict_digests.has(taskDigest)) {
        r.contradict_digests.add(taskDigest);
        r.contradictions.push({ digest: taskDigest, seq, at_ms: this._now(), code: typeof errorCode === 'string' ? errorCode.slice(0, 50) : null });
        if (r.contradictions.length > 50) r.contradictions.splice(0, r.contradictions.length - 50);
      }
      if (['VERIFIED', 'APPROVED'].includes(r.state)) this._suspend(r, r.high_risk ? 'hard_kill_contradiction' : 'contradiction_requires_shadow');
      else if (r.contradictions.length >= 2) this._suspend(r, 'repeated_contradictions');
    }
    this._recomputeScore(r, seq);
    if (['VERIFIED', 'APPROVED'].includes(r.state) && r.score < this.C.SCORE_FLOOR) this._suspend(r, 'recency_score_below_floor');
    return { ok: true, routine: this._view(r) };
  }
  /** Explicit local operator approval only; notification or caller data can never approve. */
  approve(skillId, { approvedBy, scope = null, version = null, readOnly = true } = {}) {
    const r = this.routines.get(this._sanitizeId(skillId));
    if (!r) return { ok: false, code: 'routine_not_found' };
    if (r.state !== 'VERIFIED') return { ok: false, code: 'not_verified', state: r.state };
    if (r.read_only !== true || readOnly !== true) return { ok: false, code: 'approval_read_only_only' };
    if (!validId(approvedBy)) return { ok: false, code: 'local_approver_required' };
    if (scope !== null && scope !== r.scope) return { ok: false, code: 'scope_mismatch' };
    if (version !== null && version !== r.version) return { ok: false, code: 'version_mismatch' };
    if (r.fire_den < this.C.FIRE_MIN_N || (r.fire_num / r.fire_den) < this.C.FIRE_GATE) return { ok: false, code: 'fire_gate_not_met', fire_den: r.fire_den, fire_num: r.fire_num };
    r.state = 'APPROVED';
    r.approved_at_ms = this._now();
    r.approved_by = approvedBy;
    this.counters.approvals += 1;
    return { ok: true, routine: this._view(r) };
  }
  suspend(skillId, { reason = 'manual' } = {}) {
    const r = this.routines.get(this._sanitizeId(skillId));
    if (!r) return { ok: false, code: 'routine_not_found' };
    this._suspend(r, reason);
    return { ok: true, routine: this._view(r) };
  }
  rollback(skillId) {
    const r = this.routines.get(this._sanitizeId(skillId));
    if (!r) return { ok: false, code: 'routine_not_found' };
    this.counters.rollbacks += 1;
    if (r.state === 'APPROVED') { r.state = 'VERIFIED'; r.approved_by = null; r.approved_at_ms = null; }
    else this._suspend(r, 'rollback');
    return { ok: true, routine: this._view(r) };
  }
  /** Use gate: never itself executes; returns local/read-only suggestion only when all conditions hold. */
  evaluateUse(skillId, { scope = null, version = null, identityVerified = false, revisionOk = false, permissionOk = false } = {}) {
    const r = this.routines.get(this._sanitizeId(skillId));
    if (!r) return { eligible: false, decision: 'baseline', reason: 'routine_not_found' };
    if (r.state !== 'APPROVED') return { eligible: false, decision: 'baseline', reason: `state_${r.state.toLowerCase()}` };
    if (!r.read_only) return { eligible: false, decision: 'baseline', reason: 'not_read_only' };
    if (identityVerified !== true) return { eligible: false, decision: 'hold', reason: 'identity_unverified' };
    if (revisionOk !== true) return { eligible: false, decision: 'hold', reason: 'stale_revision' };
    if (permissionOk !== true) return { eligible: false, decision: 'hold', reason: 'permission_stale' };
    if (scope !== null && scope !== r.scope) return { eligible: false, decision: 'hold', reason: 'scope_mismatch' };
    if (version !== null && version !== r.version) return { eligible: false, decision: 'hold', reason: 'version_mismatch' };
    if (r.fire_den < this.C.FIRE_MIN_N || (r.fire_num / r.fire_den) < this.C.FIRE_GATE) return { eligible: false, decision: 'baseline', reason: 'fire_gate_not_met' };
    return { eligible: true, decision: 'local', reason: 'approved_read_only_routine_verified_locally', requires_plan_validation: true, auto_execute: false };
  }
  observeProgress(ev) { return this.loop.ingest(ev); }
  assessProgress(opts) { return this.loop.assess(opts); }
  status() {
    return {
      schema: 'nex.v7.routines.v1', states: V7_ROUTINE_STATES, paid_judge_calls: 0,
      counters: { ...this.counters }, routines: [...this.routines.values()].map(r => this._view(r)),
      loop: this.loop.assess(), tool_pruner: this.toolPruner.status(),
    };
  }
}

export default V7RoutineTracker;
