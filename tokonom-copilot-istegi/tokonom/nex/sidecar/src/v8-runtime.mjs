/**
 * TV8-N-1225 — NEX V8 runtime: optional versioned V8 transport/advisory consumption, guarded
 * session transfer, read-only local tool bundle executor, V7-layered fenced ownership +
 * idempotency, shared Go quota visibility/controls, persistent non-blocking deferral queue,
 * negative cache, anonymous transport and measurement/comparePairs.
 *
 * Default mode OFF. Shadow compares/records only (no mutation, network, model, payment,
 * reservation or transaction). Active is isolated-test only. No raw conversation/clipboard/
 * DOM/code/credential content is stored or returned. No Batch API, no paid judge.
 */
import crypto from 'node:crypto';
import { goUsage, sessionPlan, deferUntil, bundle as bundlePolicy, comparePairs as comparePairsPolicy, V8_ALLOWED_BUNDLE_KINDS } from './v8-policy.mjs';
import { createV8Notification, validateV8Envelope, withOptionalV8Field, consumeRouterV8Decision, V8_RUN, V8_CONTRACT_VERSION, V8_HANDSHAKE_SCHEMA, V8_NOTIFICATION_SCHEMA, V8_MODES, V8_ACTIONS, V8_METERS } from './v8-contract.mjs';
import { V8BundleExecutor } from './v8-bundle.mjs';
import { V8SessionTransferManager } from './v8-session-transfer.mjs';
import { V8QuotaController, evaluateQuotaStatus } from './v8-quota.mjs';
import { V8DeferralScheduler } from './v8-schedule.mjs';
import { V8NegativeCache, V8AnonymousTransport, V8OwnershipCoordinator } from './v8-memory.mjs';
import { V7WorkflowManager } from './v7-workflow.mjs';
import { V7RoutineTracker } from './v7-routines.mjs';

export const V8_RUNTIME_SCHEMA = 'nex.v8.runtime.v1';
export const V8_FEATURES = Object.freeze(['contract', 'session', 'bundle', 'ownership', 'quota', 'schedule', 'memory', 'measure']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const safeHeader = v => (typeof v === 'string' && ID_RE.test(v) ? v : null);

function createFallbackWorkflow(config, now, instanceId) {
  return new V7WorkflowManager({
    file: config.v8WorkflowFile || config.v7WorkflowFile || null, persist: !!(config.v8WorkflowFile || config.v7WorkflowFile),
    now, instanceId: instanceId || (config.deviceId ? `dev:${config.deviceId}` : null),
    maxTasks: config.v7WorkflowMaxTasks || 200, defaultLeaseMs: 60000,
  });
}

export class V8Runtime {
  constructor({ config = {}, runner = null, v5 = null, v6 = null, v7 = null, now = Date.now, instanceId = null, sessionDriver = null } = {}) {
    const raw = V8_MODES.includes(String(config.v8Mode || 'off')) ? String(config.v8Mode || 'off') : 'off';
    this.active_downgraded = raw === 'active' && config.v6Mode !== 'isolated';
    this.mode = this.active_downgraded ? 'shadow' : raw;
    this.config = config;
    this.disabledFeatures = new Set((Array.isArray(config.v8DisabledFeatures) ? config.v8DisabledFeatures : []).filter(x => V8_FEATURES.includes(x)));
    this.runner = runner;
    this.v5 = v5;
    this.v6 = v6;
    this.v7 = v7;
    this._now = typeof now === 'function' ? now : Date.now;
    this.workflow = v7?.workflow || createFallbackWorkflow(config, this._now, instanceId);
    this.ownership = new V8OwnershipCoordinator({ workflow: this.workflow, now: this._now, idempotencyTtlMs: config.v8IdempotencyTtlMs || 600000 });
    this.sessions = new V8SessionTransferManager({ file: config.v8SessionFile || null, now: this._now, driver: sessionDriver || undefined });
    this.scheduler = new V8DeferralScheduler({ file: config.v8ScheduleFile || null, now: this._now, defaultStarvationMs: config.v8StarvationMs || 300000 });
    this.quota = new V8QuotaController({ now: this._now });
    this.negativeCache = new V8NegativeCache({ now: this._now, defaultTtlMs: config.v8NegativeCacheTtlMs || 30000, maxTtlMs: 60000 });
    this.transport = new V8AnonymousTransport({ now: this._now });
    this.bundleExecutor = new V8BundleExecutor({
      maxConcurrency: config.v8BundleConcurrency || 4, weakConcurrency: 2, weakWorkPc: config.v8WeakWorkPc === true,
    });
    // V7 routine/workflow/plan snapshots as read-only evidence refs in one combined local call.
    const v7SummaryHandlers = {
      resultDigest: async () => ({ ok: true, evidence_ref: 'sha256:' + sha(JSON.stringify(this.v7?.routines?.status?.() || { state: 'v7_routines_unavailable' })) }),
      diagnostics: async () => ({ ok: true, evidence_ref: 'sha256:' + sha(JSON.stringify(this.workflow.status())) }),
      diffSummary: async () => ({ ok: true, evidence_ref: 'sha256:' + sha(JSON.stringify({ plans: this.v7?.plans?.plans?.size ?? 0, workflows: this.workflow.status().total })) }),
    };
    this.bundleExecutor.setHandlers(v7SummaryHandlers);
    this.counters = {
      notifications: 0, shadow_decisions: 0, holds: 0, router_decisions_consumed: 0,
      unknown_contract_fallbacks: 0, extra_provider_calls: 0, extra_reservations: 0, paid_calls: 0,
      action_keep: 0, action_propose_new: 0, action_local: 0, action_defer: 0, action_route: 0, action_hold: 0,
      session_prepares: 0, session_moves: 0, session_rollbacks: 0,
      bundle_runs: 0, bundle_steps: 0, ownership_ops: 0, quota_controls: 0,
      schedule_submits: 0, schedule_deferred: 0, negative_cache_records: 0, cache_hits: 0, cache_misses: 0,
      transport_exports: 0, transport_imports: 0, queue_events_observed: 0,
      observed_successes: 0, observed_failures: 0, model_turns_observed: 0, tool_turns_observed: 0,
    };
    this.lastNotification = null;
    this.lastRouterDecision = null;
    this.lastPreDispatch = null;
    this.lastQuotaStatus = null;
    this.lastBundle = null;
    this.lastSession = null;
    this.degraded = { disabled: false, reason: null, at_ms: null };
    this.notificationHistory = [];
  }

  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _disabled(feature) { return this.disabledFeatures.has(feature); }
  _featureOff(feature) { return { ok: false, mode: this.mode, executed: false, code: 'v8_feature_disabled', feature, spending_authorized: false, extra_provider_calls: 0, extra_reservations: 0 }; }
  _degradedOff(action) { return { ok: false, mode: this.mode, executed: false, code: 'v8_degraded_disabled', action, reason: this.degraded.reason, fallback: 'v7c', degraded: true, spending_authorized: false, extra_provider_calls: 0, extra_reservations: 0 }; }
  _v8Usable() { return this.mode !== 'off' && !this._disabled('contract') && !this.degraded.disabled; }
  degrade(reason = 'quality_security_or_cost_rollback') {
    if (!this.degraded.disabled) { this.degraded = { disabled: true, reason: String(reason).slice(0, 120), at_ms: this._nowMs() }; }
    else this.degraded.reason = String(reason).slice(0, 120);
    return { ...this.degraded, fallback: 'v7c', v7_preserved: true, prior_side_effects_not_replayed: true };
  }
  rollbackGuard(action = 'status', body = {}) {
    if (action === 'status') return { ok: true, ...this.degraded, degraded: this.degraded.disabled, fallback: 'v7c', v7_preserved: true };
    if (this.mode === 'off') return this._modeOff('rollback_guard');
    if (this.mode === 'shadow' && body.confirm !== true) return this._shadowDryRun('rollback_guard', { degraded: this.degraded.disabled });
    if (body.reset === true) { this.degraded = { disabled: false, reason: null, at_ms: null }; return { ok: true, reset: true, degraded: this.degraded }; }
    return { ok: true, ...this.degrade(typeof body.reason === 'string' ? body.reason : 'manual_quality_security_or_cost_rollback'), prior_side_effects_not_replayed: true };
  }
  _recordNotification(n) {
    this.counters.notifications += 1;
    this.lastNotification = n;
    this.notificationHistory.push(n);
    if (this.notificationHistory.length > 50) this.notificationHistory.splice(0, this.notificationHistory.length - 50);
    return n;
  }
  _actionCounter(action) {
    const k = `action_${String(action).replace(/-/g, '_')}`;
    if (Object.prototype.hasOwnProperty.call(this.counters, k)) this.counters[k] += 1;
  }

  notification({ mode = this.mode, action = 'keep', reason = 'incomplete', meter = 'unknown', recheckAt = null } = {}) {
    return createV8Notification({ mode, action, reason, meter, recheckAt });
  }

  /** Optional versioned V8 field for V6C/V7 transport; V8 off returns payload unchanged (V7 kept intact). */
  transportField(basePayload) {
    if (this.mode === 'off' || this._disabled('contract') || this.degraded.disabled) return basePayload;
    const n = this.lastNotification || this.notification({ mode: this.mode, action: 'keep', reason: 'incomplete', meter: 'unknown', recheckAt: null });
    return withOptionalV8Field(basePayload, n);
  }

  status() {
    const v7Counters = this.v7?.counters || {};
    return {
      schema: V8_RUNTIME_SCHEMA, version: 'v8c-1', run: V8_RUN, contract_version: V8_CONTRACT_VERSION,
      handshake: { schema: V8_HANDSHAKE_SCHEMA, contractVersion: V8_CONTRACT_VERSION, run: V8_RUN },
      preserved_v7_handshake: { schema: 'tv7.router_nex_handshake.v1', contractVersion: '7.0', run: 'TV7-1225' },
      mode: this.mode, configured_mode: this.config.v8Mode || 'off', default_mode: 'off', mode_values: [...V8_MODES],
      disabled_features: [...this.disabledFeatures], degraded: { ...this.degraded },
      active_only_isolated_test: true, active_downgraded_to_shadow: this.active_downgraded,
      notification_schema: V8_NOTIFICATION_SCHEMA,
      notification_example_shape: { v: 8, run: V8_RUN, mode: this.mode, action: 'keep', reason: 'incomplete', meter: 'unknown', recheckAt: null },
      action_values: [...V8_ACTIONS], meter_values: [...V8_METERS],
      notification_grants_authority: false, spending_authorized: false, auto_paid_allowed: false,
      api_budget_authority: 'router', paid_judge_calls: 0, extra_provider_calls: 0, extra_reservations: 0,
      batch_api: 'not_added_user_rejected', raw_content_stored: false,
      counters: { ...this.counters, v7_notifications_preserved: v7Counters.notifications ?? null },
      session_transfer: {
        ...this.sessions.status(),
        old_sessions_deleted: 0, raw_content_stored: false,
        states: ['prepared', 'verified', 'target_created', 'ready', 'moved', 'kept', 'cancelled', 'closed', 'timed_out', 'rolled_back', 'reconcile_required', 'rollback_error'],
      },
      bundle: { allowed_kinds: [...V8_ALLOWED_BUNDLE_KINDS], max_concurrency: this.bundleExecutor.maxConcurrency, weak_concurrency: this.bundleExecutor.weakConcurrency, weak_work_pc: this.bundleExecutor.weakWorkPc, non_read_only_kinds_rejected: true, last: this.lastBundle },
      quota: this.lastQuotaStatus ? { classification: this.lastQuotaStatus.classification, meter: this.lastQuotaStatus.meter, wait_known: this.lastQuotaStatus.wait_known, routed: this.lastQuotaStatus.routed, separate_reservation_made: false } : null,
      schedule: this.scheduler.status(),
      negative_cache: this.negativeCache.status(),
      ownership: { layered_on: 'v7_workflow_manager', idempotency_entries: this.ownership.idem.size, workflow: this.workflow.status() },
      measurement: this.measurement(),
      last_notification: this.lastNotification,
      last_router_decision: this.lastRouterDecision,
      last_pre_dispatch: this.lastPreDispatch,
      last_session: this.lastSession,
    };
  }

  measurement() {
    const starts = Array.isArray(this.v6?.actualStarts) ? this.v6.actualStarts.length : null;
    return {
      schema: 'nex.v8.measurement.v1', mode: this.mode,
      extra_provider_calls: 0, extra_reservations: 0, paid_calls: 0,
      cache_hits: this.counters.cache_hits, cache_misses: this.counters.cache_misses,
      model_turns_observed: starts === null ? this.counters.model_turns_observed : Math.max(starts, this.counters.model_turns_observed),
      tool_turns_observed: this.counters.tool_turns_observed,
      provider_dispatches_observed: starts === null ? this.counters.queue_events_observed : Math.max(starts, this.counters.model_turns_observed),
      result_successes: this.counters.observed_successes, result_failures: this.counters.observed_failures,
      real_input_tokens: 'UNKNOWN', real_output_tokens: 'UNKNOWN', real_cost_per_task: 'UNKNOWN',
      real_invoice_verified: false, simulated_price_is_not_real_charge: true,
    };
  }

  _readV8Session(req) {
    const h = req?.headers || {};
    return safeHeader(h['x-nex-v8-session']) || safeHeader(h['x-nex-v7-session']);
  }

  /** Called only when mode != off, after V5/V6/V7 gate. Shadow records only; active holds on verified local holds. */
  preDispatchChat(req, body, opts = {}) {
    if (this.mode === 'off') return { allow: true, mode: 'off', enabled: false, headers: {} };
    if (this._disabled('contract')) return { allow: true, mode: this.mode, enabled: false, feature_disabled: 'contract', headers: {} };
    if (this.degraded.disabled) return { allow: true, mode: this.mode, enabled: false, degraded: true, degraded_reason: this.degraded.reason, fallback: 'v7c', headers: {} };
    const now = this._nowMs();
    const sessionId = this._readV8Session(req);
    let action = 'keep', reason = 'baseline_v7c_flow', holdSource = null;
    const q = this._disabled('quota') ? null : this.lastQuotaStatus;
    let transfer = null;
    if (sessionId && !this._disabled('session')) {
      transfer = Object.values(this.sessions.records).find(r => (r.fromSession === sessionId || r.toSession === sessionId) && ['reconcile_required', 'rollback_error'].includes(r.state)) || null;
    }
    if (transfer && this.mode === 'active') {
      action = 'hold'; reason = transfer.state === 'reconcile_required' ? 'v8_session_reconcile_required' : 'v8_session_rollback_error'; holdSource = 'session_transfer';
    } else if (q && q.authority_invalid === true && this.mode === 'active') {
      action = 'hold'; reason = 'v8_auth_invalid'; holdSource = 'quota_auth';
    } else if (q && q.reconciliation_pending === true && this.mode === 'active') {
      action = 'hold'; reason = 'v8_network_reconcile_pending'; holdSource = 'quota_network';
    } else if (this.lastRouterDecision?.effective_action === 'hold' && this.mode === 'active') {
      action = 'hold'; reason = this.lastRouterDecision.reason || 'v8_router_hold'; holdSource = 'router_decision';
    }
    const meter = q?.meter?.state && V8_METERS.includes(q.meter.state) ? q.meter.state : 'unknown';
    const recheckAt = Number.isSafeInteger(q?.recheck_at) ? q.recheck_at : null;
    const notif = this._recordNotification(createV8Notification({ mode: this.mode, action: this.mode === 'active' ? action : 'keep', reason: this.mode === 'active' ? reason : (action === 'keep' ? 'shadow_records_only' : reason), meter, recheckAt }));
    const headers = { 'X-NEX-V8-Notification': JSON.stringify(notif) };
    this.lastPreDispatch = {
      at_ms: now, mode: this.mode, action: notif.action, reason: notif.reason, hold_source: holdSource,
      session_id_present: !!sessionId, reconcile_required: transfer?.state === 'reconcile_required',
      quota_classification: q?.classification ?? null, provider_calls_added: 0, reservations_added: 0,
      spending_authorized: false, auto_paid_allowed: false, v7_preserved: true,
    };
    if (this.mode === 'shadow') {
      this.counters.shadow_decisions += 1;
      return { allow: true, mode: 'shadow', enabled: true, notification: notif, observation: this.lastPreDispatch, headers };
    }
    if (action === 'hold') {
      this.counters.holds += 1;
      return {
        allow: false, mode: 'active', enabled: true, status: 409, notification: notif, observation: this.lastPreDispatch, headers,
        body: { error: { code: 'v8_hold', type: 'v8_decision', message: `V8 hold: ${reason}`, meta: {
          v8_mode: 'active', action: 'hold', reason, hold_source: holdSource, sent: false,
          automatic_resend_allowed: false, spending_authorized: false, auto_paid_allowed: false,
          api_budget_authority: 'router', notification: notif,
        } } },
      };
    }
    return { allow: true, mode: 'active', enabled: true, notification: notif, observation: this.lastPreDispatch, headers };
  }

  /** Real runner events -> content-free V8 measurement counters; no workflow mutation duplicate. */
  noteTaskEvent(ev) {
    if (this.mode === 'off' || !isObj(ev)) return { ok: false, mode: this.mode };
    if (!['job.started', 'job.completed', 'job.failed', 'job.cancelled', 'tool.started', 'tool.completed'].includes(ev.type)) return { ok: false, skipped: true };
    this.counters.queue_events_observed += 1;
    if (ev.type === 'job.started') this.counters.model_turns_observed += 1;
    else if (ev.type === 'tool.started' || ev.type === 'tool.completed') this.counters.tool_turns_observed += 1;
    else if (ev.type === 'job.completed') this.counters.observed_successes += 1;
    else if (ev.type === 'job.failed' || ev.type === 'job.cancelled') this.counters.observed_failures += 1;
    return { ok: true, type: ev.type, content_stored: false };
  }

  consumeRouterDecision(message, localFacts = {}) {
    if (this.mode !== 'off' && this.degraded.disabled) {
      const summary = { at_ms: this._nowMs(), recognized: false, router_action: null, effective_action: 'keep', mode: this.mode, reason: 'v8_degraded_disabled', recorded: false, meter: 'unknown', recheckAt: null, extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false, auto_paid_allowed: false };
      this.lastRouterDecision = summary;
      return { ok: true, recognized: false, applied: false, fallback: 'v7c', mode: this.mode, router_action: null, effective_action: 'keep', action: 'keep', reason: 'v8_degraded_disabled', recorded: false, meter: 'unknown', recheckAt: null, extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false, summary };
    }
    if (this.mode !== 'off' && this._disabled('contract')) {
      const summary = { at_ms: this._nowMs(), recognized: false, router_action: null, effective_action: 'keep', mode: this.mode, reason: 'v8_contract_feature_disabled', recorded: false, meter: 'unknown', recheckAt: null, extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false, auto_paid_allowed: false };
      this.lastRouterDecision = summary;
      return { ok: true, recognized: false, applied: false, fallback: 'v7c', mode: this.mode, router_action: null, effective_action: 'keep', action: 'keep', reason: 'v8_contract_feature_disabled', recorded: false, meter: 'unknown', recheckAt: null, extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false, summary };
    }
    const factsForConsume = this._disabled('quota') && isObj(localFacts) ? { ...localFacts, meterSnapshot: undefined, localMeterVerified: false, meter: undefined, sampledAt: undefined, meterSampledAt: undefined } : localFacts;
    const res = consumeRouterV8Decision(message, factsForConsume, { localMode: this.mode, nowMs: this._nowMs() });
    this.counters.router_decisions_consumed += 1;
    if (!res.recognized) this.counters.unknown_contract_fallbacks += 1;
    if (this.mode === 'shadow' && res.recorded) this.counters.shadow_decisions += 1;
    const act = res.effective_action || 'keep';
    this._actionCounter(act);
    if (this.mode === 'active' && act === 'hold') this.counters.holds += 1;
    if (this.mode !== 'off' && res.notification) this._recordNotification(res.notification);
    const summary = {
      at_ms: this._nowMs(), recognized: res.recognized, router_action: res.router_action, effective_action: act,
      mode: res.mode, reason: res.reason, recorded: res.recorded === true, meter: res.meter,
      recheckAt: res.recheckAt, extra_provider_calls: 0, extra_reservations: 0,
      notification_grants_authority: false, spending_authorized: false, auto_paid_allowed: false,
    };
    this.lastRouterDecision = summary;
    return { ...res, mode: this.mode, summary };
  }

  _shadowDryRun(action, extra = {}) {
    this.counters.shadow_decisions += 1;
    const notif = this._recordNotification(createV8Notification({ mode: 'shadow', action: 'keep', reason: 'shadow_records_only', meter: 'unknown', recheckAt: null }));
    return { ok: true, mode: 'shadow', shadow_recorded: true, executed: false, applied: false, code: 'shadow_no_side_effects', would_action: action, notification: notif, extra_provider_calls: 0, extra_reservations: 0, spending_authorized: false, ...extra };
  }
  _modeOff(action) {
    return { ok: false, mode: 'off', executed: false, code: 'v8_mode_off', would_action: action, extra_provider_calls: 0, extra_reservations: 0 };
  }

  // ---- policy / comparePairs / measurement -------------------------------------------------
  policyEvaluate(body = {}) {
    const b = isObj(body) ? body : {};
    const fn = String(b.fn || b.function || '');
    if (fn === 'goUsage') return { ok: true, fn, result: goUsage(b.body, b.sampled, b.now) };
    if (fn === 'sessionPlan') return { ok: true, fn, result: sessionPlan(b.input ?? b) };
    if (fn === 'deferUntil') return { ok: true, fn, result: deferUntil(b.input ?? b) };
    if (fn === 'bundle') return { ok: true, fn, result: bundlePolicy(b.ops) };
    if (fn === 'comparePairs') return { ok: true, fn, result: comparePairsPolicy(b.rows) };
    return { ok: false, code: 'unknown_policy_function', allowed: ['goUsage', 'sessionPlan', 'deferUntil', 'bundle', 'comparePairs'] };
  }

  comparePairs(body = {}) {
    if (this.mode !== 'off' && this._disabled('measure')) return this._featureOff('measure');
    const b = isObj(body) ? body : {};
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const unit = typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim() : null;
    if (unit && rows.some(r => isObj(r) && r.unit !== undefined && r.unit !== unit)) return { ok: true, result: { state: 'unknown', code: 'unit_mismatch' }, unit, compared: false, note: 'comparePairs requires one account unit and matched job IDs.' };
    if (rows.some(r => isObj(r) && r.unit !== undefined && r.unit !== (rows[0]?.unit))) return { ok: true, result: { state: 'unknown', code: 'unit_mismatch' }, unit: null, compared: false };
    const result = comparePairsPolicy(rows);
    const out = { ...result };
    if (result.state === 'rollback' && this.mode !== 'off') this.degrade('quality_security_or_cost_rollback');
    if (unit) out.unit = unit;
    if (Array.isArray(rows) && rows.every(r => isObj(r) && r.matched === true && r.settled === true)) {
      out.job_ids = rows.map(r => r.id);
      out.observed_not_simulated = b.simulated === true ? false : true;
      if (b.simulated === true) out.simulated = true;
    } else if (b.simulated === true) out.simulated = true;
    return { ok: true, compared: result.state !== 'unknown', result: out, note: 'Same job ID and account unit only; unsettled/unmatched/duplicate rows are rejected as unknown.' };
  }

  // ---- session transfer ------------------------------------------------------------------
  sessionPlanCheck(body = {}) { const b = isObj(body) ? body : {}; return { ok: true, decision: sessionPlan(b.plan ?? b), input_mode: this.mode }; }
  async sessionAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'status').trim();
    const transferId = b.transferId ?? b.transfer_id ?? b.id;
    if (action === 'status') return { ok: true, ...this.sessions.status(), mode: this.mode };
    if (action === 'get') { if (typeof transferId !== 'string') return { ok: false, code: 'transfer_id_required' }; const rec = this.sessions.get(transferId); return rec ? { ok: true, mode: this.mode, record: rec } : { ok: false, code: 'transfer_not_found' }; }
    if (action === 'plan') return this.sessionPlanCheck(b);
    if (this.mode === 'off') return this._modeOff(`session_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`session_${action}`);
    if (this._disabled('session')) return this._featureOff('session');
    if (this.mode === 'shadow') {
      // Local-only preview; never creates target, approval record, or ownership move.
      const preview = action === 'prepare' ? this.sessionPlanCheck({ plan: b.facts?.plan ?? b.plan }) : { decision: null };
      return this._shadowDryRun(`session_${action}`, { transfer_id: typeof transferId === 'string' ? transferId : null, session_plan_preview: preview.decision });
    }
    if (typeof transferId !== 'string' || !ID_RE.test(transferId)) return { ok: false, code: 'invalid_transfer_id' };
    let out;
    if (action === 'prepare') out = await this.sessions.prepare(b);
    else if (action === 'verify') out = await this.sessions.verify(transferId, b);
    else if (action === 'create' || action === 'create_target' || action === 'createTarget') out = await this.sessions.createTarget(transferId, b);
    else if (action === 'ready') out = await this.sessions.ready(transferId, b);
    else if (action === 'commit' || action === 'move') out = await this.sessions.commit(transferId, b);
    else if (action === 'cancel') out = await this.sessions.cancel(transferId, b);
    else if (action === 'close') out = await this.sessions.close(transferId, b);
    else if (action === 'timeout') out = await this.sessions.timeout(transferId, b);
    else if (action === 'rollback') out = await this.sessions.rollback(transferId, b);
    else if (action === 'reconcile') out = await this.sessions.reconcile(transferId, b);
    else if (action === 'lateAck' || action === 'late_ack' || action === 'late-ack') out = this.sessions.lateAck(transferId, b);
    else return { ok: false, code: 'unknown_session_action' };
    if (action === 'prepare' && out.ok) this.counters.session_prepares += 1;
    if (out.moved === true && !out.duplicate) this.counters.session_moves += 1;
    if (out.state === 'rolled_back' || out.restored === true) this.counters.session_rollbacks += 1;
    this.lastSession = { at_ms: this._nowMs(), action, transfer_id: transferId, ok: out.ok, state: out.state || null, moved: out.moved === true, code: out.code || null };
    return { mode: 'active', ...out };
  }

  // ---- read-only local tool bundles / V7 routine single call ------------------------------
  async runBundle(body = {}) {
    const b = isObj(body) ? body : {};
    const ops = Array.isArray(b.ops) ? b.ops : [];
    if (this.mode === 'off') return this._modeOff('bundle');
    if (this.degraded.disabled) return this._degradedOff('bundle');
    if (this._disabled('bundle')) return this._featureOff('bundle');
    if (this.mode === 'shadow') {
      const plan = bundlePolicy(ops.map(op => isObj(op) ? { id: op.id, kind: op.kind, authorized: op.authorized, snapshotVerified: op.snapshotVerified, units: op.units, after: op.after } : null));
      return this._shadowDryRun('bundle', { would_groups: plan, steps_executed: 0 });
    }
    const result = await this.bundleExecutor.run(ops, { weakPc: b.weakPc === true });
    this.counters.bundle_runs += 1;
    this.counters.bundle_steps += result.steps.length;
    this.lastBundle = { at_ms: this._nowMs(), total: result.steps.length, ok: result.ok, partial_success: result.partial_success === true, concurrency_used: result.concurrency_used || null };
    return { mode: 'active', ...result };
  }
  async runV7RoutineBundle(body = {}) {
    const b = isObj(body) ? body : {};
    if (this.mode === 'off') return this._modeOff('routines_bundle');
    if (this.degraded.disabled) return this._degradedOff('routines_bundle');
    if (this._disabled('bundle')) return this._featureOff('bundle');
    if (this.mode === 'shadow') return this._shadowDryRun('routines_bundle', { v7_routines_preserved: true, executed: false });
    const ops = Array.isArray(b.ops) && b.ops.length ? b.ops : [
      { id: 1, kind: 'resultDigest', authorized: true, snapshotVerified: true, units: 10, after: [] },
      { id: 2, kind: 'diagnostics', authorized: true, snapshotVerified: true, units: 10, after: [1] },
      { id: 3, kind: 'diffSummary', authorized: true, snapshotVerified: true, units: 10, after: [] },
    ];
    const result = await this.bundleExecutor.run(ops, { weakPc: b.weakPc === true });
    this.counters.bundle_runs += 1;
    this.counters.bundle_steps += result.steps.length;
    this.lastBundle = { at_ms: this._nowMs(), total: result.steps.length, ok: result.ok, partial_success: result.partial_success === true, source: 'v7_routine_single_call' };
    return { mode: 'active', source: 'v7_routines_and_status_single_call', v7_routines_preserved: true, ...result };
  }

  // ---- ownership on V7 workflow ----------------------------------------------------------
  ownershipAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'status');
    if (action === 'status') return { ok: true, mode: this.mode, layered_on: 'v7_workflow_manager', ...this.ownership.action(b) };
    if (this.mode === 'off') return this._modeOff(`ownership_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`ownership_${action}`);
    if (this._disabled('ownership')) return this._featureOff('ownership');
    if (this.mode === 'shadow') return this._shadowDryRun(`ownership_${action}`, { ownership_mutated: false, v7_workflow_preserved: true });
    this.counters.ownership_ops += 1;
    return { mode: 'active', layered_on: 'v7_workflow_manager', ...this.ownership.action(b) };
  }

  // ---- quota status/controls -------------------------------------------------------------
  quotaStatus(body = {}) {
    const b = isObj(body) ? body : {};
    if (this.mode !== 'off' && this._disabled('quota')) return this._featureOff('quota');
    const res = this.quota.evaluate(b);
    this.lastQuotaStatus = { at_ms: this._nowMs(), classification: res.classification, meter: res.meter, wait_known: res.wait_known, wait_ms: res.wait_ms, recheck_at: res.recheck_at, eligible_count: res.eligible_free_alternatives.length, routed: res.routed, reconciliation_pending: res.reconciliation_pending, authority_invalid: res.authority_invalid };
    return { ok: true, mode: this.mode, ...res };
  }
  quotaControl(action, body = {}) {
    const act = String(action || (isObj(body) ? body.action : '') || '');
    if (this.mode === 'off') return this._modeOff(`quota_control_${act}`);
    if (this.degraded.disabled) return this._degradedOff(`quota_control_${act}`);
    if (this._disabled('quota')) return this._featureOff('quota');
    if (this.mode === 'shadow') return this._shadowDryRun(`quota_control_${act}`, { reservation_made: false });
    this.counters.quota_controls += 1;
    const out = this.quota.control(act, body);
    if (out.ok) {
      const st = this.quota.evaluate({ clearError: false });
      this.lastQuotaStatus = { at_ms: this._nowMs(), classification: st.classification, meter: st.meter, wait_known: st.wait_known, wait_ms: st.wait_ms, recheck_at: st.recheck_at, eligible_count: st.eligible_free_alternatives.length, routed: st.routed, reconciliation_pending: st.reconciliation_pending, authority_invalid: st.authority_invalid };
    }
    return { mode: 'active', ...out };
  }

  // ---- deferral scheduler ----------------------------------------------------------------
  scheduleAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'status').trim();
    if (action === 'status' || action === 'list' || action === 'queue') {
      if (action === 'status') return { ok: true, mode: this.mode, ...this.scheduler.status() };
      const l = this.scheduler.list(); return { ok: l.ok, mode: this.mode, ...l };
    }
    if (action === 'get') { const j = typeof (b.jobId ?? b.job_id) === 'string' ? this.scheduler.get(b.jobId ?? b.job_id) : null; return j ? { ok: true, mode: this.mode, job: j } : { ok: false, code: 'job_not_found' }; }
    if (this.mode === 'off') return this._modeOff(`schedule_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`schedule_${action}`);
    if (this._disabled('schedule')) return this._featureOff('schedule');
    if (this.mode === 'shadow') {
      const preview = action === 'submit' ? deferUntil({
        now: this._nowMs(), provider: b.provider, flexible: b.flexible === true, tariffVerified: b.tariffVerified === true, chinaHoliday: b.chinaHoliday,
        deadline: b.deadline, duration: b.duration, maxWait: b.maxWait, costNow: b.costNow, costLater: b.costLater,
      }) : null;
      return this._shadowDryRun(`schedule_${action}`, { preview_defer_at_ms: preview, queued: false });
    }
    if (action === 'submit') {
      this.counters.schedule_submits += 1;
      const out = this.scheduler.submit(b);
      if (out.queued) this.counters.schedule_deferred += 1;
      return { mode: 'active', ...out };
    }
    if (action === 'evaluate' || action === 'due') return { mode: 'active', ...this.scheduler.evaluateDue(b.now) };
    if (action === 'recheck') return { mode: 'active', ...this.scheduler.recheck(b.jobId ?? b.job_id, b.facts || b) };
    if (action === 'cancel') return { mode: 'active', ...this.scheduler.cancel(b.jobId ?? b.job_id, b) };
    if (action === 'markDispatched' || action === 'dispatched') return { mode: 'active', ...this.scheduler.markDispatched(b.jobId ?? b.job_id) };
    return { ok: false, code: 'unknown_schedule_action' };
  }

  // ---- negative cache + anonymous transport ----------------------------------------------
  cacheAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'status');
    if (action === 'status') return { ok: true, mode: this.mode, ...this.negativeCache.status() };
    if (this.mode === 'off') return this._modeOff(`cache_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`cache_${action}`);
    if (this._disabled('memory')) return this._featureOff('memory');
    if (this.mode === 'shadow') return this._shadowDryRun(`cache_${action}`, { cache_mutated: false });
    if (action === 'record') {
      const out = this.negativeCache.record(b);
      if (out.ok) this.counters.negative_cache_records += 1;
      return { mode: 'active', ...out };
    }
    if (action === 'get') {
      const out = this.negativeCache.get(b);
      if (out.hit) this.counters.cache_hits += 1; else this.counters.cache_misses += 1;
      return { mode: 'active', ...out };
    }
    if (action === 'invalidate') return { mode: 'active', ...this.negativeCache.invalidate(b) };
    return { ok: false, code: 'unknown_cache_action' };
  }
  transportAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'export');
    if (this.mode === 'off') return this._modeOff(`transport_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`transport_${action}`);
    if (this._disabled('memory')) return this._featureOff('memory');
    if (action === 'export') {
      const out = this.transport.exportPacket(b.packet ?? b.input ?? b);
      if (out.ok) this.counters.transport_exports += 1;
      return { mode: this.mode, ...out, authority_granted: false, spending_authorized: false };
    }
    if (action === 'import') {
      const out = this.transport.importPacket(b.packet);
      if (out.ok) this.counters.transport_imports += 1;
      return { mode: this.mode, ...out, authority_granted: false, spending_authorized: false };
    }
    return { ok: false, code: 'unknown_transport_action' };
  }

  async handleHttpAction(endpoint, body = {}) {
    const b = isObj(body) ? body : {};
    switch (endpoint) {
      case 'router_decide': return this.consumeRouterDecision(b.message ?? b.v8 ?? b.notification ?? b, isObj(b.localFacts) ? b.localFacts : {});
      case 'session': return this.sessionAction(b);
      case 'bundle': return this.runBundle(b);
      case 'routines_bundle': return this.runV7RoutineBundle(b);
      case 'ownership': return this.ownershipAction(b);
      case 'quota_status': return this.quotaStatus(b);
      case 'quota_control': return this.quotaControl(b.action, b);
      case 'schedule': return this.scheduleAction(b);
      case 'cache': return this.cacheAction(b);
      case 'transport': return this.transportAction(b);
      case 'compare': return this.comparePairs(b);
      case 'policy': return this.policyEvaluate(b);
      default: return { ok: false, code: 'unknown_v8_endpoint' };
    }
  }
}

export default V8Runtime;
