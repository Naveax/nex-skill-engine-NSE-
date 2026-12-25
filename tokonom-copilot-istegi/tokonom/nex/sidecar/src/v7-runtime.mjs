/**
 * TV7-N-1225 — NEX V7 runtime: optional versioned notification + workflow / routine / read-plan
 * / Router-decision integration for the real sidecar. Default mode OFF; shadow records only;
 * active is isolated-test only. Never grants API budget/paid routes, never adds provider calls,
 * never stores raw conversation/clipboard/DOM/command/path content, no paid judge, no Batch API.
 */
import crypto from 'node:crypto';
import { V7WorkflowManager, runWorkflowPipeline } from './v7-workflow.mjs';
import { V7RoutineTracker, V7LoopGuard, V7ToolPruner, V7_PROTECTED_TOOLS, V7_ROUTINE_STATES } from './v7-routines.mjs';
import {
  V7PlanExchange, V7PlanRegistry, V7Slotter, normalizeEvent, redactPayload, redactValue, dropRawContent,
  validateReadPlanStatic, planRead, V7_READ_OPS, V7_PLAN_SCHEMA, V7_TRANSFER_SCHEMA, V7_FORBIDDEN_RAW_KEYS,
} from './v7-plan-exchange.mjs';
import { buildResetKnowledge } from './quota-knowledge.mjs';
import { createV7Notification, consumeRouterDecision as consumeBridgeDecision, withOptionalV7Field, validateV7Envelope, V7_RUN, V7_CONTRACT_VERSION, V7_NOTIFICATION_SCHEMA } from './v7-router-bridge.mjs';

export const V7_RUNTIME_SCHEMA = 'nex.v7.runtime.v1';
const validId = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(v);
const safeHeader = v => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(v) ? v : null);
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, Math.min(2000, Number(ms) || 0))));
function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function iso(ms) { return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null; }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function createDefaultReadOnlyRegistry() {
  const reg = new V7PlanRegistry();
  for (const op of V7_READ_OPS) {
    if (op === 'readRange') continue;
    reg.registerFunction(op, args => ({ ok: true, op, resolved_ref: args && typeof args.ref === 'string' ? args.ref : null, items: 1 }));
  }
  return reg;
}

export class V7Runtime {
  constructor({ config = {}, runner = null, v5 = null, v6 = null, now = Date.now, instanceId = null } = {}) {
    const raw = ['off', 'shadow', 'active'].includes(String(config.v7Mode || 'off')) ? String(config.v7Mode || 'off') : 'off';
    this.active_downgraded = raw === 'active' && config.v6Mode !== 'isolated';
    this.mode = this.active_downgraded ? 'shadow' : raw;
    this.config = config;
    this.runner = runner;
    this.v5 = v5;
    this.v6 = v6;
    this._now = typeof now === 'function' ? now : Date.now;
    this.workflow = new V7WorkflowManager({
      file: config.v7WorkflowFile || null, persist: !!config.v7WorkflowFile,
      now: this._now, instanceId: instanceId || (config.deviceId ? `dev:${config.deviceId}` : null), maxTasks: config.v7WorkflowMaxTasks || 200, defaultLeaseMs: 60000,
    });
    this.routines = new V7RoutineTracker({ now: this._now });
    this.plans = new V7PlanExchange({ now: this._now });
    this.registry = createDefaultReadOnlyRegistry();
    this.counters = {
      notifications: 0, shadow_decisions: 0, holds: 0, local_decisions: 0, route_suggestions: 0,
      router_decisions_consumed: 0, unknown_contract_fallbacks: 0, queue_events_observed: 0,
      workflow_claims: 0, workflow_ops: 0, routine_observations: 0, routine_ops: 0,
      tool_prune_plans: 0, plan_ops_executed: 0, plan_transfers: 0, plan_rollbacks: 0,
      extra_provider_calls: 0, paid_judge_calls: 0,
    };
    this.lastNotification = null;
    this.lastRouterDecision = null;
    this.lastPreDispatch = null;
    this.lastQuotaVisibility = null;
    this.notificationHistory = [];
    this.slotter = new V7Slotter();
  }

  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? n : Date.now(); }
  _recordNotification(n) {
    this.counters.notifications += 1;
    this.lastNotification = n;
    this.notificationHistory.push(n);
    if (this.notificationHistory.length > 50) this.notificationHistory.splice(0, this.notificationHistory.length - 50);
    return n;
  }

  notification({ mode = this.mode, skillId = null, decision = 'baseline', reason = 'missing_evidence', usageKnown = false } = {}) {
    return createV7Notification({ mode, skillId, decision, reason, usageKnown });
  }
  /** Optional versioned V7 field in V6C transport; off returns V6C payload unchanged. */
  transportField(v6Payload) {
    if (this.mode === 'off') return v6Payload;
    const n = this.lastNotification || this.notification({ mode: this.mode, decision: 'baseline', reason: 'missing_evidence' });
    return withOptionalV7Field(v6Payload, n);
  }

  status() {
    return {
      schema: V7_RUNTIME_SCHEMA, version: 'v7c-1', run: V7_RUN, contract_version: V7_CONTRACT_VERSION,
      mode: this.mode, configured_mode: this.config.v7Mode || 'off', default_mode: 'off', mode_values: ['off', 'shadow', 'active'],
      active_only_isolated_test: true, active_downgraded_to_shadow: this.active_downgraded,
      notification_schema: V7_NOTIFICATION_SCHEMA,
      notification_example_shape: { v: 7, run: V7_RUN, mode: this.mode, skillId: null, decision: 'baseline', reason: 'missing_evidence', usageKnown: false },
      notification_grants_authority: false, spending_authorized: false, api_budget_authority: 'router',
      paid_judge_calls: 0, extra_provider_calls: 0, batch_api: 'not_added_user_rejected',
      counters: { ...this.counters },
      workflow: this.workflow.status(),
      routines: this.routines.status(),
      plans: { stored: this.plans.plans.size, read_ops: [...V7_READ_OPS], plan_schema: V7_PLAN_SCHEMA, transfer_schema: V7_TRANSFER_SCHEMA },
      last_notification: this.lastNotification,
      last_router_decision: this.lastRouterDecision,
      last_pre_dispatch: this.lastPreDispatch,
      last_quota_visibility: this.lastQuotaVisibility,
      protected_tools: [...V7_PROTECTED_TOOLS],
      raw_content_stored: false,
    };
  }

  _readV7Headers(req) {
    const h = req?.headers || {};
    const taskId = safeHeader(h['x-nex-v6-task-id']) || safeHeader(h['x-nex-task-id']);
    const owner = safeHeader(h['x-nex-v7-owner']);
    const fenceRaw = h['x-nex-v7-fence'];
    const fence = typeof fenceRaw === 'string' && /^\d{1,12}$/.test(fenceRaw) ? Number(fenceRaw) : null;
    const session = safeHeader(h['x-nex-v7-session']);
    const revisionRaw = h['x-nex-v7-revision'];
    const revision = typeof revisionRaw === 'string' && /^\d{1,9}$/.test(revisionRaw) ? Number(revisionRaw) : null;
    return { taskId, owner, fence, session, revision };
  }

  /** V7 pre-dispatch observation/gate: called only when mode != off after V6C gate. */
  preDispatchChat(req, body, opts = {}) {
    if (this.mode === 'off') return { allow: true, mode: 'off', enabled: false, headers: {} };
    const now = this._nowMs();
    const ids = this._readV7Headers(req);
    const task = ids.taskId ? this.workflow.getTask(ids.taskId) : null;
    let decision = 'baseline';
    let reason = 'missing_evidence';
    let workflowReason = null;
    let workflowVerified = false;
    if (task) {
      if (task.uncertain_send) { decision = 'hold'; reason = workflowReason = 'uncertain_send_reconcile_required'; }
      else if (task.cancelled || task.status === 'cancelled') { decision = 'hold'; reason = workflowReason = 'workflow_task_cancelled'; }
      else if (task.status === 'completed' || task.phase === 'complete') { decision = 'hold'; reason = workflowReason = 'workflow_task_completed'; }
      else if (ids.owner === null || ids.fence === null || ids.owner !== task.owner || ids.fence !== task.fence) { decision = 'hold'; reason = workflowReason = 'stale_or_unverified_workflow_owner'; }
      else if ((task.lease_until_ms ?? 0) <= now) { decision = 'hold'; reason = workflowReason = 'workflow_lease_expired'; }
      else if (ids.revision !== null && Number(ids.revision) !== Number(task.revision)) { decision = 'hold'; reason = workflowReason = 'stale_revision'; }
      else if (ids.session !== null && task.session && ids.session !== task.session) { decision = 'hold'; reason = workflowReason = 'wrong_session'; }
      else { workflowVerified = true; reason = 'workflow_owner_verified_baseline'; }
    }
    let loop = this.routines.loop.assess();
    if (decision === 'baseline' && loop.decision === 'hold') { decision = 'hold'; reason = `loop_guard:${loop.classification}`; }
    const quota = this.v6 && typeof this.v6.quotaProbe === 'function' ? this.v6.quotaProbe(body?.model) : null;
    const notif = this._recordNotification(createV7Notification({
      mode: this.mode, skillId: null, decision, reason, usageKnown: false,
    }));
    const headers = { 'X-NEX-V7-Notification': JSON.stringify(notif) };
    this.lastPreDispatch = {
      at_ms: now, mode: this.mode, decision, reason, workflow_task_present: !!task,
      workflow_owner_verified: workflowVerified, workflow_reason: workflowReason,
      loop_classification: loop.classification, loop_decision: loop.decision,
      selected_provider: null, provider_calls_added: 0, spending_authorized: false,
    };
    if (this.mode === 'shadow') {
      this.counters.shadow_decisions += 1;
      return { allow: true, mode: 'shadow', enabled: true, notification: notif, observation: this.lastPreDispatch, headers };
    }
    // active (isolated test only): block only when verified hold; missing evidence falls back to V6C/V5 flow.
    if (decision === 'hold') {
      this.counters.holds += 1;
      return {
        allow: false, mode: 'active', enabled: true, status: workflowReason && /stale_or_unverified/.test(workflowReason) ? 403 : 409,
        notification: notif, observation: this.lastPreDispatch, headers,
        body: { error: { code: 'v7_hold', type: 'v7_decision', message: `V7 hold: ${reason}`, meta: {
          v7_mode: 'active', decision, reason, workflow_verified: workflowVerified,
          sent: false, automatic_resend_allowed: false, spending_authorized: false, api_budget_authority: 'router',
          notification: notif, quota_state: quota?.state ?? null,
        } } },
      };
    }
    return { allow: true, mode: 'active', enabled: true, notification: notif, observation: this.lastPreDispatch, headers };
  }

  /** Real runner task events -> workflow queue audit/uncertain reconciliation; no auto resend. */
  noteTaskEvent(ev) {
    if (this.mode === 'off' || !isObj(ev)) return { ok: false, mode: this.mode };
    const mapped = { 'job.started': 'job.started', 'job.completed': 'job.completed', 'job.failed': 'job.failed', 'job.cancelled': 'job.cancelled' }[ev.type];
    if (!mapped) return { ok: false, skipped: true };
    this.counters.queue_events_observed += 1;
    const wr = this.workflow.noteQueueEvent({
      jobId: typeof ev.jobId === 'string' ? ev.jobId : (typeof ev.taskId === 'string' ? ev.taskId : null),
      requestId: typeof ev.requestId === 'string' ? ev.requestId : null,
      type: mapped, ok: mapped === 'job.completed' ? true : (mapped === 'job.failed' || mapped === 'job.cancelled' ? false : null),
      uncertain: ev.uncertain === true, code: typeof ev.code === 'string' ? ev.code : null,
    });
    return { ok: true, workflow_matched: wr.matched === true, uncertain_send: wr.uncertain_send === true };
  }

  /** Consume a Router V7 decision message at chat/routing entry with trusted local facts. */
  consumeRouterDecision(message, localFacts = {}) {
    const res = consumeBridgeDecision(message, localFacts, { localMode: this.mode });
    this.counters.router_decisions_consumed += 1;
    if (!res.recognized) this.counters.unknown_contract_fallbacks += 1;
    if (res.mode === 'shadow' || (this.mode === 'shadow' && res.recorded)) this.counters.shadow_decisions += 1;
    if (res.applied && res.decision === 'local') this.counters.local_decisions += 1;
    if (res.decision === 'hold') this.counters.holds += 1;
    if (res.decision === 'route') this.counters.route_suggestions += 1;
    const summary = {
      at_ms: this._nowMs(), recognized: res.recognized, router_decision: res.router_decision || null,
      mode: res.mode, applied: res.applied, decision: res.decision, reason: res.reason,
      recorded: res.recorded === true, skip_router_review: res.skip_router_review === true,
      fallback: res.fallback || null, extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
    this.lastRouterDecision = summary;
    if (res.notification) this._recordNotification(res.notification);
    return { ...res, summary };
  }

  /** Per provider/model visible wait (known from trustworthy reset only; null/UNKNOWN otherwise) and eligible alternatives. */
  quotaVisibility() {
    const now = this._nowMs();
    let models = [];
    try { const st = this.runner && typeof this.runner.quotaStatus === 'function' ? this.runner.quotaStatus() : null; models = Array.isArray(st?.models) ? st.models : []; } catch { models = []; }
    const providers = models.filter(view => view.advertised === true).slice(0, 64).map(view => {
      const eligible = view.eligible === true;
      const probeReady = view.probe_ready === true;
      let waitMs = eligible ? 0 : null;
      let resetAt = null;
      let resetSource = 'none';
      let waitKnown = eligible ? true : false;
      if (!eligible && ['LIMITED', 'COOLDOWN', 'DEGRADED'].includes(view.state)) {
        const extra = {};
        if (view.reset_at) extra.reset_at = view.reset_at;
        if (view.next_eligible_at) extra.next_eligible_at = view.next_eligible_at;
        if (Number.isFinite(view.retry_after_seconds)) extra.retryAfterSeconds = view.retry_after_seconds;
        const r = buildResetKnowledge({ providerResponse: { status: view.last_error_code === 'http_429' ? 429 : null, message: '', extra, evidence: view.evidence, observed_at_ms: now } }, { nowMs: now, maxSkewMs: Number(this.config.maxClockSkewMs) || 300000 });
        if (r.source === 'provider_response' && r.trustworthy === true && Number.isFinite(r.at_ms) && r.at_ms > now) {
          waitMs = r.at_ms - now; waitKnown = true; resetAt = r.at; resetSource = 'provider_response';
        }
      }
      return {
        provider: view.provider, model: view.model, state: view.state, eligible, probe_ready: probeReady,
        selectable: view.selectable === true, quota_group: view.quota_group || null,
        wait_ms: waitMs, wait_known: waitKnown, reset_at: resetAt, reset_source: resetSource,
        reason: view.reason || null, authority_uncertain: view.authority_uncertain === true,
        route_authorized: false, paid_route_authorized: false,
      };
    });
    const eligibleAlts = providers.filter(p => p.eligible).map(p => ({ provider: p.provider, model: p.model, scope: 'local_web_quota_only', requires_router_budget: true }));
    const waiting = providers.filter(p => !p.eligible).map(p => ({ provider: p.provider, model: p.model, state: p.state, wait_ms: p.wait_ms, wait_known: p.wait_known, reset_at: p.reset_at, reset_source: p.reset_source, reason: p.reason }));
    const starts = Array.isArray(this.v6?.actualStarts) ? this.v6.actualStarts.filter(s => now - s.at_ms <= 30 * 60 * 1000) : [];
    const outcomes = Array.isArray(this.v6?.actualOutcomes) ? this.v6.actualOutcomes : [];
    // "routed" only when a real dispatch started AND its outcome completed ok (never after 429/uncertain failure).
    const lastStart = starts.slice().reverse().find(s => outcomes.some(o => o.provider === s.provider && o.at_ms >= s.at_ms && o.ok === true && o.uncertain !== true)) || null;
    const routed = !!lastStart;
    const allClosed = providers.length > 0 && providers.every(p => !p.eligible && !p.probe_ready);
    const out = {
      schema: 'nex.v7.quotaVisibility.v1', mode: this.mode, generated_at_ms: now,
      providers, eligible_alternatives: eligibleAlts, waiting,
      all_local_web_models_closed: allClosed,
      circuit_breaker_providers: providers.filter(p => ['UNAVAILABLE', 'COOLDOWN', 'LIMITED', 'DEGRADED'].includes(p.state)).map(p => ({ provider: p.provider, state: p.state })),
      routed, routed_basis: routed ? 'runtime_actual_dispatch_event' : 'none', last_actual_start: lastStart ? { provider: lastStart.provider, model: lastStart.model, at_ms: lastStart.at_ms } : null,
      auto_paid_allowed: false, paid_fallback_authorized: false, spending_authorized: false, api_budget_authority: 'router',
      budget_condition: 'only existing Router/V5 budget authorization may permit a paid route; V7 visibility never grants it',
      unknown_waits_are_null: providers.some(p => !p.wait_known),
      user_message: routed
        ? `Yetkili geçiş gerçekten başladı; sağlayıcı: ${lastStart.provider}.`
        : (waiting.length ? `Henüz yönlendirilmedi. Bekleyen model(ler): ${waiting.map(w => `${w.provider}/${w.model || 'default'} (${w.wait_known ? `${w.wait_ms} ms` : 'süre bilinmiyor'})`).join(', ')}.` : 'Henüz yönlendirilmedi.'),
      extra_provider_calls: 0,
    };
    this.lastQuotaVisibility = { at_ms: now, waiting: waiting.length, eligible_alternatives: eligibleAlts.length, all_local_web_models_closed: allClosed, routed };
    return out;
  }

  // ---- workflow actions ---------------------------------------------------
  claimWorkflow(body = {}) {
    const r = this.workflow.claimTask({
      taskId: body.taskId ?? body.task_id, owner: body.owner, session: body.session ?? null,
      revision: body.revision ?? 1, scope: body.scope ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null,
    });
    if (r.ok) this.counters.workflow_claims += 1;
    this.counters.workflow_ops += 1;
    return r;
  }
  workflowAction(body = {}) {
    this.counters.workflow_ops += 1;
    const action = String(body.action || '');
    const taskId = body.taskId ?? body.task_id;
    if (action === 'claim') return this.claimWorkflow(body);
    if (action === 'phase' || action === 'setPhase') return this.workflow.setPhase({ taskId, owner: body.owner, fence: body.fence ?? null, session: body.session ?? null, revision: body.revision ?? null, phase: body.phase, step: body.step ?? null, digest: body.digest ?? null });
    if (action === 'renew') return this.workflow.renewLease({ taskId, owner: body.owner, fence: body.fence ?? null, session: body.session ?? null, revision: body.revision ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null });
    if (action === 'cancel') return this.workflow.cancel({ taskId, by: body.by || 'local_user', owner: body.owner ?? null, fence: body.fence ?? null, reason: body.reason || 'cancelled' });
    if (action === 'resume') return this.workflow.resume({ taskId, owner: body.owner, session: body.session ?? null, revision: body.revision ?? null, ttlMs: body.ttlMs ?? body.ttl_ms ?? null, explicitUserResume: body.explicitUserResume === true });
    if (action === 'canResume') return this.workflow.canResume(taskId, { session: body.session ?? null, revision: body.revision ?? null, explicitUserResume: body.explicitUserResume === true });
    if (action === 'uncertain') return this.workflow.markUncertain({ taskId, owner: body.owner ?? null, fence: body.fence ?? null, reason: body.reason || 'send_uncertain' });
    if (action === 'reconcile') return this.workflow.reconcile({ taskId, outcome: body.outcome || 'not_sent', owner: body.owner ?? null, fence: body.fence ?? null, digest: body.digest ?? null });
    if (action === 'status') return { ok: true, task: this.workflow.getTask(taskId), summary: this.workflow.status() };
    if (action === 'coordinator') return { ok: true, ...this.workflow.setCoordinatorAvailable(body.available !== false) };
    return { ok: false, code: 'unknown_workflow_action' };
  }
  async runPipeline(body = {}) {
    const rawSteps = Array.isArray(body.steps) ? body.steps.slice(0, 50) : [];
    const steps = rawSteps.map((s, i) => ({
      id: s && typeof s.id === 'string' && validId(s.id) ? s.id : `step-${i + 1}`,
      phase: s && typeof s.phase === 'string' ? s.phase : null,
      run: async () => { if (Number.isFinite(s?.delayMs) && s.delayMs > 0) await sleep(s.delayMs); return { digest: sha(JSON.stringify({ id: s?.id || i, phase: s?.phase || null })) }; },
    }));
    this.counters.workflow_ops += 1;
    return runWorkflowPipeline({
      manager: this.workflow, taskId: body.taskId ?? body.task_id, owner: body.owner, fence: body.fence ?? null,
      session: body.session ?? null, revision: body.revision ?? null, steps,
      timeoutMs: Number.isFinite(Number(body.timeoutMs)) ? Number(body.timeoutMs) : 5000, now: this._now,
    });
  }

  // ---- routines & loop guard & tools --------------------------------------
  routineAction(body = {}) {
    this.counters.routine_ops += 1;
    const action = String(body.action || '');
    if (action === 'candidate' || action === 'register') return this.routines.registerCandidate(body.skillId ?? body.skill_id, { version: body.version ?? '1', scope: body.scope ?? 'default', readOnly: body.readOnly !== false, signature: body.signature ?? null, highRisk: body.highRisk === true });
    if (action === 'outcome') {
      const r = this.routines.recordOutcome(body.skillId ?? body.skill_id, { taskDigest: body.taskDigest ?? body.task_digest, ok: body.ok === true, exercised: body.exercised !== false, fired: body.fired === true, version: body.version ?? null, scope: body.scope ?? null, readOnly: body.readOnly === undefined ? null : body.readOnly === true, errorCode: body.errorCode ?? null });
      if (body.tool && validId(body.tool)) this.routines.toolPruner.recordUse(body.tool);
      return r;
    }
    if (action === 'approve') return this.routines.approve(body.skillId ?? body.skill_id, { approvedBy: body.approvedBy ?? body.approved_by, scope: body.scope ?? null, version: body.version ?? null, readOnly: body.readOnly !== false });
    if (action === 'suspend') return this.routines.suspend(body.skillId ?? body.skill_id, { reason: body.reason || 'manual' });
    if (action === 'rollback') return this.routines.rollback(body.skillId ?? body.skill_id);
    if (action === 'use' || action === 'evaluate') return this.routines.evaluateUse(body.skillId ?? body.skill_id, { scope: body.scope ?? null, version: body.version ?? null, identityVerified: body.identityVerified === true, revisionOk: body.revisionOk === true, permissionOk: body.permissionOk === true });
    if (action === 'status') return { ok: true, ...this.routines.status() };
    return { ok: false, code: 'unknown_routine_action' };
  }
  observeEvent(body = {}) {
    this.counters.routine_observations += 1;
    const ev = isObj(body.event) ? body.event : body;
    const r = this.routines.observeProgress(ev);
    if (ev.tool && validId(ev.tool) && ['tool_call', 'tool_use', 'tool_result'].includes(ev.kind)) {
      try { this.routines.toolPruner.recordUse(ev.tool); } catch {}
    }
    return { ...r, assessment: this.routines.loop.assess() };
  }
  toolsAction(body = {}) {
    const action = String(body.action || 'plan');
    if (action === 'observe' || action === 'after') {
      this.routines.toolPruner.afterSession(body.usedTools || []);
      this.counters.tool_prune_plans += 1;
      return { ok: true, ...this.routines.toolPruner.plan(body.catalog || null, { required: body.required || [] }), ...(action === 'after' ? { observed_used: Array.isArray(body.usedTools) ? body.usedTools.filter(validId).slice(0, 100) : [] } : {}) };
    }
    if (action === 'use') return { ok: true, ...this.routines.toolPruner.recordUse(body.tool) };
    if (action === 'status') return { ok: true, ...this.routines.toolPruner.status() };
    if (action === 'plan') {
      this.counters.tool_prune_plans += 1;
      return { ok: true, ...this.routines.toolPruner.plan(body.catalog || null, { required: body.required || [] }) };
    }
    return { ok: false, code: 'unknown_tools_action' };
  }

  // ---- plans / normalization / redaction ----------------------------------
  normalizeEvent(body = {}) {
    const raw = isObj(body.event) ? body.event : body;
    return normalizeEvent(raw, { traceId: validId(body.traceId) ? body.traceId : null, index: Number.isSafeInteger(body.index) ? body.index : 0, slotter: this.slotter, nowMs: this._nowMs() });
  }
  redact(body = {}) {
    const payload = Object.prototype.hasOwnProperty.call(body, 'payload') ? body.payload : body;
    const dropped = isObj(payload) || Array.isArray(payload) ? dropRawContent(payload) : payload;
    const omitted = isObj(dropped) && Array.isArray(dropped.__omitted_fields) ? dropped.__omitted_fields : [];
    return { ok: true, redacted: redactPayload(dropped), raw_content_omitted: omitted };
  }
  planAction(body = {}, actionHint = null) {
    const action = actionHint || String(body.action || '');
    if (action === 'validate') {
      const v = validateReadPlanStatic(body.plan || body, { nowMs: this._nowMs() });
      return v.ok ? { ok: true, plan: v.plan } : v;
    }
    if (action === 'create') return this.plans.createPlan({ planId: body.planId ?? body.plan_id, project: body.project, scope: body.scope, sourceVersion: body.sourceVersion ?? body.source_version ?? '1', ops: body.ops, ttlMs: body.ttlMs ?? body.ttl_ms ?? 60000, session: body.session ?? null, generation: body.generation ?? null, revision: body.revision ?? null });
    if (action === 'execute') {
      const r = this.plans.execute(body.plan, { context: body.context, registry: this.registry, localApproval: body.localApproval, params: body.params || {} });
      if (r.ok) this.counters.plan_ops_executed += r.executed_ops.length;
      return r;
    }
    if (action === 'export') {
      const r = this.plans.exportPacket(body.plan, { ttlMs: body.ttlMs ?? body.ttl_ms ?? null, packetId: body.packetId ?? null });
      if (r.ok) this.counters.plan_transfers += 1;
      return r;
    }
    if (action === 'import') {
      const r = this.plans.importPacket(body.packet, { localContext: body.localContext, localApproval: body.localApproval, localBindings: body.localBindings });
      if (r.ok && !r.duplicate) this.counters.plan_transfers += 1;
      return r;
    }
    if (action === 'rollback') {
      const r = this.plans.rollback(body.planId ?? body.plan_id);
      if (r.ok) this.counters.plan_rollbacks += 1;
      return r;
    }
    if (action === 'replay') return this.plans.replay(body.plan, { observations: body.observations || [], nowMs: body.nowMs ?? null });
    if (action === 'get') return { ok: true, plan: this.plans.getPlan(body.planId ?? body.plan_id) };
    return { ok: false, code: 'unknown_plan_action' };
  }
}

export default V7Runtime;
