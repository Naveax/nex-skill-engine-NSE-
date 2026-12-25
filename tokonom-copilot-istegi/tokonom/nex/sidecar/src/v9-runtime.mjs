/**
 * TV9-N-1225 — NEX V9 runtime: optional verifiable API templates/docs/tests/drift, reproducible
 * evidence report, output budget/completion/cost/retry controls, allowlisted isolated lint fixes,
 * single-producer/multi-consumer read-only analysis sharing, V9 advisory contract and V8-safe fallback.
 * Default off. Shadow is local observation only. Active is isolated-test only. No Batch API/paid calls.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generate, results, nextStep, budget } from './v9-policy.mjs';
import { createV9Notification, validateV9Envelope, withOptionalV9Field, consumeRouterV9Decision, V9_RUN, V9_CONTRACT_VERSION, V9_HANDSHAKE_SCHEMA, V9_NOTIFICATION_SCHEMA, V9_MODES, V9_ACTIONS, HANDSHAKE } from './v9-contract.mjs';
import { V9TemplateManager } from './v9-templates.mjs';
import { V9EvidenceReporter } from './v9-report.mjs';
import { V9BudgetController, V9CompletionController, V9CostEstimator, V9RetryController } from './v9-control.mjs';
import { V9LocalFixManager } from './v9-patch.mjs';
import { V9AnalysisHub } from './v9-analysis.mjs';
import { V7WorkflowManager } from './v7-workflow.mjs';

export const V9_RUNTIME_SCHEMA = 'nex.v9.runtime.v1';
export const V9_FEATURES = Object.freeze(['contract', 'templates', 'report', 'budget', 'completion', 'cost', 'retry', 'fix', 'analysis']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const safeHeader = v => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(v) ? v : null);

export class V9Runtime {
  constructor({ config = {}, runner = null, v5 = null, v6 = null, v7 = null, v8 = null, now = Date.now, instanceId = null, workflow = null } = {}) {
    const raw = V9_MODES.includes(String(config.v9Mode || 'off')) ? String(config.v9Mode || 'off') : 'off';
    this.active_downgraded = raw === 'active' && config.v6Mode !== 'isolated';
    this.mode = this.active_downgraded ? 'shadow' : raw;
    this.config = config; this.runner = runner; this.v5 = v5; this.v6 = v6; this.v7 = v7; this.v8 = v8;
    this._now = typeof now === 'function' ? now : Date.now;
    this.disabledFeatures = new Set((Array.isArray(config.v9DisabledFeatures) ? config.v9DisabledFeatures : []).filter(x => V9_FEATURES.includes(x)));
    const wf = workflow || v8?.workflow || new V7WorkflowManager({ file: config.v7WorkflowFile || null, persist: !!config.v7WorkflowFile, instanceId: instanceId || (config.deviceId ? `dev:${config.deviceId}` : null), now: this._now, defaultLeaseMs: 60000, maxTasks: config.v7WorkflowMaxTasks || 200 });
    this.workflow = wf;
    const runtimeDir = config.runtimeDir || path.join(os.tmpdir(), 'nex-v9-runtime');
    this.templates = new V9TemplateManager({ outputDir: config.v9TemplateDir || path.join(runtimeDir, 'v9-templates'), now: this._now });
    this.budget = new V9BudgetController({ now: this._now });
    this.completion = new V9CompletionController({ now: this._now });
    this.cost = new V9CostEstimator({ now: this._now });
    this.retry = new V9RetryController({ now: this._now, defaultMaxRetries: config.v9MaxRetries ?? 2 });
    this.fixRoot = config.v9FixRoot || path.join(runtimeDir, 'v9-isolated');
    this._fixManager = null;
    this.analysis = new V9AnalysisHub({ workflow: wf, file: config.v9AnalysisFile || null, now: this._now, defaultTtlMs: config.v9AnalysisTtlMs || 30000, offline: config.v9Offline === true });
    this.localSource = {
      alias: typeof config.v9SourceAlias === 'string' && ID_RE.test(config.v9SourceAlias) ? config.v9SourceAlias : 'nex-work',
      commit: typeof config.v9SourceCommit === 'string' && /^[a-f0-9]{7,64}$/.test(config.v9SourceCommit) ? config.v9SourceCommit : null,
      runId: typeof config.v9RunId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(config.v9RunId) ? config.v9RunId : null,
    };
    this.degraded = { disabled: false, reason: null, at_ms: null };
    this.counters = {
      notifications: 0, shadow_decisions: 0, holds: 0, optional_stops: 0, router_decisions_consumed: 0,
      unknown_contract_fallbacks: 0, extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, paid_calls: 0,
      action_baseline: 0, action_local: 0, action_review: 0, action_hold: 0, action_replan: 0, action_stop_optional: 0, action_rollback_v8: 0,
      template_generations: 0, docs_generated: 0, report_builds: 0, budget_plans: 0, completion_evaluations: 0, cost_estimates: 0,
      retry_evaluations: 0, fix_attempts: 0, fix_applied: 0, fix_reverted: 0, analysis_requests: 0,
      queue_events_observed: 0, v8_reservation_mutations: 0, v8_preserved: true,
    };
    this.lastNotification = null; this.lastPreDispatch = null; this.lastRouterDecision = null;
    this.notificationHistory = [];
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _disabled(f) { return this.disabledFeatures.has(f); }
  _featureOff(f) { return { ok: false, mode: this.mode, executed: false, code: 'v9_feature_disabled', feature: f, fallback: 'v8c', spending_authorized: false, extra_provider_calls: 0, extra_model_turns: 0, v8_preserved: true }; }
  _degradedOff(action) { return { ok: false, mode: this.mode, executed: false, code: 'v9_degraded_disabled', action, reason: this.degraded.reason, fallback: 'v8c', degraded: true, spending_authorized: false, extra_provider_calls: 0, extra_model_turns: 0, v8_preserved: true }; }
  _modeOff(action) { return { ok: false, mode: 'off', executed: false, code: 'v9_mode_off', would_action: action, fallback: 'v8c', extra_provider_calls: 0, extra_model_turns: 0 }; }
  _recordNotification(n) { this.counters.notifications += 1; this.lastNotification = n; this.notificationHistory.push(n); if (this.notificationHistory.length > 50) this.notificationHistory.splice(0, this.notificationHistory.length - 50); return n; }
  _actionCounter(a) { const k = `action_${String(a).replace(/-/g, '_')}`; if (Object.prototype.hasOwnProperty.call(this.counters, k)) this.counters[k] += 1; }
  _fixes() { if (!this._fixManager) this._fixManager = new V9LocalFixManager({ rootDir: this.fixRoot, now: this._now }); return this._fixManager; }
  _v9Usable() { return this.mode !== 'off' && !this._disabled('contract') && !this.degraded.disabled; }
  degrade(reason = 'quality_security_or_cost_rollback') {
    if (!this.degraded.disabled) this.degraded = { disabled: true, reason: String(reason).slice(0, 120), at_ms: this._nowMs() };
    else this.degraded.reason = String(reason).slice(0, 120);
    return { ...this.degraded, degraded: true, fallback: 'v8c', v8_preserved: true, prior_side_effects_not_replayed: true };
  }
  rollbackGuard(action = 'status', body = {}) {
    if (action === 'status') return { ok: true, ...this.degraded, degraded: this.degraded.disabled, fallback: 'v8c', v8_preserved: true };
    if (this.mode === 'off') return this._modeOff('rollback_guard');
    if (this.mode === 'shadow' && body.confirm !== true) return this._shadowDryRun('rollback_guard', { degraded: this.degraded.disabled });
    if (body.reset === true) { this.degraded = { disabled: false, reason: null, at_ms: null }; return { ok: true, reset: true, degraded: this.degraded, fallback: 'v8c' }; }
    return { ok: true, ...this.degrade(typeof body.reason === 'string' ? body.reason : 'manual_quality_security_or_cost_rollback'), prior_side_effects_not_replayed: true };
  }
  _shadowDryRun(action, extra = {}) {
    this.counters.shadow_decisions += 1;
    const notif = this._recordNotification(createV9Notification({ mode: 'shadow', action: 'baseline', reason: 'shadow_records_only', cap: null }));
    return { ok: true, mode: 'shadow', shadow_recorded: true, executed: false, applied: false, code: 'shadow_no_side_effects', would_action: action, notification: notif, extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, spending_authorized: false, ...extra };
  }

  notification({ mode = this.mode, action = 'baseline', reason = 'missing_evidence', cap = null } = {}) { return createV9Notification({ mode, action, reason, cap }); }
  transportField(basePayload) {
    if (this.mode === 'off' || this._disabled('contract') || this.degraded.disabled) return basePayload;
    const n = this.lastNotification || this.notification({ mode: this.mode, action: 'baseline', reason: 'missing_evidence', cap: null });
    return withOptionalV9Field(basePayload, n);
  }

  status() {
    return {
      schema: V9_RUNTIME_SCHEMA, version: 'v9c-1', run: V9_RUN, contract_version: V9_CONTRACT_VERSION,
      handshake: { ...HANDSHAKE }, preserved_v8_handshake: { schema: 'tv8.router_nex_handshake.v1', contractVersion: '8.0', run: 'TV8-1225' }, preserved_v7_handshake: { schema: 'tv7.router_nex_handshake.v1', contractVersion: '7.0', run: 'TV7-1225' },
      mode: this.mode, configured_mode: this.config.v9Mode || 'off', default_mode: 'off', mode_values: [...V9_MODES],
      action_values: [...V9_ACTIONS], disabled_features: [...this.disabledFeatures], degraded: { ...this.degraded },
      active_only_isolated_test: true, active_downgraded_to_shadow: this.active_downgraded,
      notification_schema: V9_NOTIFICATION_SCHEMA,
      notification_example_shape: { v: 9, run: V9_RUN, mode: this.mode, action: 'baseline', reason: 'missing_evidence', cap: null },
      notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, auto_paid_allowed: false,
      api_budget_authority: 'existing_local_checks_and_router_budget', v8_preserved: true, v8_reservation_mutations: 0,
      batch_api: 'not_added_user_rejected', paid_judge_calls: 0, extra_provider_calls: 0, extra_reservations: 0, raw_content_stored: false,
      counters: { ...this.counters },
      templates: { ...this.templates.counters, cached_templates: this.templates.cache.size, catalog_templates: Object.keys(this.templates.catalog).length },
      report: { local_source_bound: !!(this.localSource.commit && this.localSource.runId), source_alias: this.localSource.alias, commit_bound: !!this.localSource.commit, run_id_bound: !!this.localSource.runId, single_machine_evidence_only: true },
      budget: this.budget.status(), completion: this.completion.status(), cost: this.cost.status(), retry: this.retry.status(),
      fix: this._fixManager ? this._fixManager.getStatus() : { attempts: 0, isolated_root: true, allowed_diagnostics: ['no-var', 'prefer-const', 'no-trailing-spaces'] },
      analysis: this.analysis.status(),
      user_screen: this.userScreen(),
      last_notification: this.lastNotification, last_router_decision: this.lastRouterDecision, last_pre_dispatch: this.lastPreDispatch,
    };
  }
  userScreen() {
    const c = this.completion.last, b = this.budget.last;
    return {
      next_step: c?.next_step || null, wait_reason: c?.next_step === 'hold' ? (c.blocking_reason || 'hold') : (b?.wait_reason || null),
      missing_tests: c?.missing_tests || [], verified_cost: b?.verified_cost ?? c?.verified_cost ?? null,
      verified_cost_known: (b?.verified_cost_known ?? c?.verified_cost_known ?? false) === true,
      continuation_point: c?.continuation_point || null, message: c?.user_message || b?.user_message || 'Baseline V8 akışı; ek bekleme yok.',
    };
  }

  consumeRouterDecision(message, localFacts = {}) {
    if (this.mode === 'off') {
      const summary = { at_ms: this._nowMs(), recognized: false, router_action: null, effective_action: 'baseline', mode: 'off', reason: 'v9_mode_off', recorded: false, cap: null, notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, v8_preserved: true };
      this.lastRouterDecision = summary;
      return { ok: true, recognized: false, applied: false, recorded: false, fallback: 'v8c', mode: 'off', effective_action: 'baseline', action: 'baseline', reason: 'v9_mode_off', cap: null, notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, notification: createV9Notification({ mode: 'off', reason: 'v9_mode_off' }), summary };
    }
    if (this._disabled('contract') || this.degraded.disabled) {
      const reason = this.degraded.disabled ? 'v9_degraded_disabled' : 'v9_contract_feature_disabled';
      const summary = { at_ms: this._nowMs(), recognized: false, router_action: null, effective_action: 'baseline', mode: this.mode, reason, recorded: false, cap: null, notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, v8_preserved: true };
      this.lastRouterDecision = summary;
      return { ok: true, recognized: false, applied: false, recorded: false, fallback: 'v8c', mode: this.mode, effective_action: 'baseline', action: 'baseline', reason, cap: null, notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, summary };
    }
    const res = consumeRouterV9Decision(message, localFacts, { localMode: this.mode, nowMs: this._nowMs() });
    this.counters.router_decisions_consumed += 1;
    if (!res.recognized) this.counters.unknown_contract_fallbacks += 1;
    if (this.mode === 'shadow' && res.recorded) this.counters.shadow_decisions += 1;
    const act = res.effective_action || 'baseline';
    this._actionCounter(act);
    if (this.mode === 'active' && act === 'hold') this.counters.holds += 1;
    if (this.mode !== 'off' && res.notification) this._recordNotification(res.notification);
    if (this.mode === 'active' && res.applied === true && act === 'rollback-v8') this.degrade('router_verified_regression_rollback_v8');
    const summary = { at_ms: this._nowMs(), recognized: res.recognized, router_action: res.router_action, effective_action: act, mode: this.mode, reason: res.reason, recorded: res.recorded === true, cap: res.cap ?? null, router_cap: res.router_cap ?? null, notification_grants_authority: false, cap_grants_authority: false, spending_authorized: false, extra_provider_calls: 0, extra_model_turns: 0 };
    this.lastRouterDecision = summary;
    return { ...res, mode: this.mode, summary };
  }

  preDispatchChat(req, body, opts = {}) {
    if (this.mode === 'off') return { allow: true, mode: 'off', enabled: false, headers: {} };
    if (this._disabled('contract') || this.degraded.disabled) return { allow: true, mode: this.mode, enabled: false, fallback: 'v8c', ...(this.degraded.disabled ? { degraded: true, degraded_reason: this.degraded.reason } : { feature_disabled: 'contract' }), headers: {} };
    const now = this._nowMs(); const h = req?.headers || {};
    const idemKey = safeHeader(h['x-nex-v9-idempotency-key']);
    const optionalTurn = h['x-nex-v9-optional'] === '1';
    const completion = this._disabled('completion') ? null : this.completion.last;
    const budgetState = this._disabled('budget') ? null : this.budget.last;
    const retryBlocked = !this._disabled('retry') && idemKey && this.retry.isBlocked(idemKey);
    let action = 'baseline', reason = 'baseline_v8c_flow', holdSource = null, userMessage = 'Baseline V8 akışı.';
    const lastR = this.lastRouterDecision;
    if (retryBlocked) {
      const uncertain = this.retry.uncertain.has(idemKey);
      action = 'hold'; reason = uncertain ? 'ack_uncertain_reconcile_required' : 'already_sent_no_duplicate_send'; holdSource = 'retry_reconcile';
      userMessage = uncertain ? 'Gönderim sonucu belirsiz; uzlaştırma gerekli, otomatik ikinci gönderim yok.' : 'Bu istek daha önce gönderildi; çift gönderim engellendi.';
    } else if (budgetState && budgetState.action === 'hold') {
      action = 'hold'; reason = 'output_budget_hold'; holdSource = 'budget'; userMessage = budgetState.user_message;
    } else if (budgetState && budgetState.action === 'unknown') {
      action = 'hold'; reason = 'missing_price_evidence'; holdSource = 'budget'; userMessage = budgetState.user_message;
    } else if (completion && completion.next_step === 'hold') {
      action = 'hold'; reason = completion.blocking_reason || 'completion_hold'; holdSource = 'completion'; userMessage = completion.user_message;
    } else if (lastR && lastR.effective_action === 'hold') {
      action = 'hold'; reason = lastR.reason || 'router_hold'; holdSource = 'router_decision'; userMessage = 'Yerel doğrulama hold istedi.';
    } else if (completion && completion.stop_optional_allowed === true) {
      if (optionalTurn) { action = 'stop-optional'; reason = 'acceptance_complete_optional_stop'; holdSource = 'completion'; userMessage = completion.user_message; }
      else { action = 'baseline'; reason = 'acceptance_complete_non_optional_continues'; userMessage = completion.user_message; }
    } else if (completion && completion.next_step === 'replan') {
      action = 'baseline'; reason = 'replan_advisory_continues_baseline'; userMessage = completion.user_message;
    }
    const appliedAction = this.mode === 'active' ? action : 'baseline';
    const appliedReason = this.mode === 'active' ? reason : 'shadow_records_only';
    const notif = this._recordNotification(createV9Notification({ mode: this.mode, action: appliedAction, reason: appliedReason, cap: null }));
    const headers = { 'X-NEX-V9-Notification': JSON.stringify(notif) };
    this.lastPreDispatch = {
      at_ms: now, mode: this.mode, action: appliedAction, would_action: action, reason: appliedReason, would_reason: reason, hold_source: holdSource,
      optional_turn: optionalTurn, idempotency_key_present: !!idemKey, retry_blocked: !!retryBlocked,
      budget_action: budgetState?.action || null, completion_next: completion?.next_step || null, completion_blocking_reason: completion?.blocking_reason || null,
      continuation_point: completion?.continuation_point || null, user_message: userMessage,
      missing_tests: completion?.missing_tests || [], verified_cost: budgetState?.verified_cost ?? completion?.verified_cost ?? null,
      provider_calls_added: 0, reservations_added: 0, v8_reservations_mutated: 0, spending_authorized: false,
    };
    if (this.mode === 'shadow') { this.counters.shadow_decisions += 1; return { allow: true, mode: 'shadow', enabled: true, notification: notif, observation: this.lastPreDispatch, headers }; }
    if (action === 'hold') {
      this.counters.holds += 1;
      return {
        allow: false, mode: 'active', enabled: true, status: 409, notification: notif, observation: this.lastPreDispatch, headers,
        body: { error: { code: 'v9_hold', type: 'v9_decision', message: `V9 hold: ${reason}`, meta: {
          v9_mode: 'active', action: 'hold', reason, hold_source: holdSource, user_message: userMessage,
          wait_reason: reason, missing_tests: completion?.missing_tests || [], verified_cost: budgetState?.verified_cost ?? completion?.verified_cost ?? null,
          verified_cost_known: (budgetState?.verified_cost_known ?? completion?.verified_cost_known ?? false) === true,
          sent: false, automatic_resend_allowed: false, duplicate_send_prevented: holdSource === 'retry_reconcile',
          spending_authorized: false, v8_preserved: true, notification: notif,
        } } },
      };
    }
    if (action === 'stop-optional') {
      this.counters.optional_stops += 1;
      return {
        allow: false, mode: 'active', enabled: true, status: 200, notification: notif, observation: this.lastPreDispatch, headers,
        body: { id: 'v9-stop-optional', object: 'chat.completion', created: Math.floor(now / 1000), model: 'v9-local-stop',
          choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
          local_stop: true, dispatched: false, v9: { action: 'stop-optional', reason, cap: null, notification_grants_authority: false, spending_authorized: false },
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, notification: notif },
      };
    }
    return { allow: true, mode: 'active', enabled: true, notification: notif, observation: this.lastPreDispatch, headers };
  }

  noteTaskEvent(ev) {
    if (this.mode === 'off' || !isObj(ev)) return { ok: false };
    if (!['job.started', 'job.completed', 'job.failed', 'job.cancelled'].includes(ev.type)) return { ok: false, skipped: true };
    this.counters.queue_events_observed += 1;
    if (ev.type === 'job.failed' && ev.uncertain === true && typeof ev.jobId === 'string' && ID_RE.test(ev.jobId) && !this._disabled('retry') && !this.degraded.disabled) {
      try { this.retry.markUncertain({ key: ev.jobId }); } catch {}
    }
    return { ok: true, type: ev.type, raw_content_stored: false };
  }

  policyEvaluate(body = {}) {
    const b = isObj(body) ? body : {}; const fn = String(b.fn || b.function || '');
    try {
      if (fn === 'generate') return { ok: true, fn, result: generate(b.spec) };
      if (fn === 'results') return { ok: true, fn, result: results(b.required, b.records, b.source) };
      if (fn === 'nextStep') return { ok: true, fn, result: nextStep(b.input ?? b) };
      if (fn === 'budget') return { ok: true, fn, result: budget(b.input ?? b) };
      return { ok: false, code: 'unknown_policy_function', allowed: ['generate', 'results', 'nextStep', 'budget'] };
    } catch (e) { return { ok: false, fn, code: 'policy_input_rejected', message: typeof e?.message === 'string' ? e.message.slice(0, 120) : 'invalid input' }; }
  }

  templateAction(body = {}) {
    const b = isObj(body) ? body : {}; const action = String(b.action || 'list');
    if (this.mode === 'off') return this._modeOff(`templates_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`templates_${action}`);
    if (this._disabled('templates')) return this._featureOff('templates');
    if (this.mode === 'shadow') return this._shadowDryRun(`templates_${action}`, { output_files_written: false, project_mutated: false });
    try {
      if (action === 'list') return { ok: true, mode: this.mode, templates: this.templates.listTemplates() };
      if (action === 'generate') { const r = this.templates.generateTemplate(b.templateId ?? b.template_id); if (r.ok) { if (!r.cache_hit) this.counters.template_generations += 1; this.counters.docs_generated += 1; } return { mode: this.mode, ...r }; }
      if (action === 'refresh') { const r = this.templates.refreshTemplate(b.templateId ?? b.template_id); if (r.ok) { if (!r.cache_hit) this.counters.template_generations += 1; this.counters.docs_generated += 1; } return { mode: this.mode, ...r }; }
      if (action === 'docs') { const r = this.templates.getDocs(b.templateId ?? b.template_id ?? 'sidecar-readonly-v1'); if (r.ok) this.counters.docs_generated += 1; return { mode: this.mode, ...r }; }
      if (action === 'manifest' || action === 'info') return { mode: this.mode, ...this.templates.getManifest(b.templateId ?? b.template_id ?? 'sidecar-readonly-v1') };
      if (action === 'drift') return { mode: this.mode, ...this.templates.detectDrift(b.templateId ?? b.template_id ?? 'sidecar-readonly-v1', b.observations || []) };
      if (action === 'describe') { try { return { ok: true, mode: this.mode, op: this.templates.describe(b.templateId ?? b.template_id ?? 'sidecar-readonly-v1', b.opId ?? b.op_id) }; } catch (e) { return { ok: false, mode: this.mode, code: e?.code || 'unknown_operation' }; } }
      return { ok: false, code: 'unknown_template_action' };
    } catch (e) { return { ok: false, code: 'template_action_failed', detail: typeof e?.code === 'string' ? e.code : 'invalid_input' }; }
  }

  reportAction(body = {}) {
    const b = isObj(body) ? body : {};
    if (this.mode === 'off') return this._modeOff('report');
    if (this.degraded.disabled) return this._degradedOff('report');
    if (this._disabled('report')) return this._featureOff('report');
    if (!this.localSource.commit || !this.localSource.runId) return { ok: false, code: 'local_source_identity_unbound', accepted: false, message: 'Trusted local commit/runId must be bound via config; request cannot supply identity.' };
    const required = Array.isArray(b.required) && b.required.length ? b.required : ['W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'W07', 'W08', 'W09', 'W10', 'W11', 'W12'];
    const records = Array.isArray(b.records) ? b.records : [];
    let apiDocs = null;
    if (!this._disabled('templates')) { try { const d = this.templates.getDocs(b.templateId || 'sidecar-readonly-v1'); if (d.ok) apiDocs = { templateId: d.templateId, docs: d.docs }; } catch {} }
    const reporter = new V9EvidenceReporter({ sourceAlias: this.localSource.alias, commit: this.localSource.commit, runId: this.localSource.runId, required, now: this._now });
    const rep = reporter.buildReport({ required, records, apiDocs });
    if (rep.ok) this.counters.report_builds += 1;
    return { mode: this.mode, ...rep };
  }

  budgetPlan(body = {}) {
    if (this.mode === 'off') return this._modeOff('budget_plan');
    if (this.degraded.disabled) return this._degradedOff('budget_plan');
    if (this._disabled('budget')) return this._featureOff('budget');
    const b = isObj(body) ? body : {};
    if (this.mode === 'shadow') { const p = new V9BudgetController({ now: () => this._nowMs() }).plan(b); return this._shadowDryRun('budget_plan', { plan: p }); }
    const p = this.budget.plan(b); this.counters.budget_plans += 1; return { mode: 'active', ...p };
  }
  costEstimate(body = {}) {
    if (this.mode === 'off') return this._modeOff('cost_estimate');
    if (this.degraded.disabled) return this._degradedOff('cost_estimate');
    if (this._disabled('cost')) return this._featureOff('cost');
    const r = this.cost.estimate(isObj(body) ? body : {});
    this.counters.cost_estimates += 1;
    return { mode: this.mode, ...r, shadow_observation: this.mode === 'shadow' };
  }
  completionAction(body = {}) {
    const b = isObj(body) ? body : {}; const action = String(b.action || 'evaluate');
    if (this.mode === 'off') return this._modeOff(`completion_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`completion_${action}`);
    if (this._disabled('completion')) return this._featureOff('completion');
    if (action === 'status') return { ok: true, mode: this.mode, ...this.completion.status() };
    if (this.mode === 'shadow') { const r = new V9CompletionController({ now: () => this._nowMs() }).evaluate(b); return this._shadowDryRun('completion_evaluate', { evaluation: r }); }
    if (action === 'evaluate' || action === 'check') { const r = this.completion.evaluate(b); this.counters.completion_evaluations += 1; return { mode: 'active', ...r }; }
    return { ok: false, code: 'unknown_completion_action' };
  }
  retryAction(body = {}) {
    const b = isObj(body) ? body : {}; const action = String(b.action || 'evaluate');
    if (this.mode === 'off') return this._modeOff(`retry_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`retry_${action}`);
    if (this._disabled('retry')) return this._featureOff('retry');
    if (action === 'status') return { ok: true, mode: this.mode, ...this.retry.status() };
    if (this.mode === 'shadow') return this._shadowDryRun(`retry_${action}`, { retry_controller_mutated: false });
    let r;
    if (action === 'evaluate' || action === 'check') { r = this.retry.evaluate(b); this.counters.retry_evaluations += 1; }
    else if (action === 'record' || action === 'failure') r = this.retry.recordFailure(b);
    else if (action === 'uncertain' || action === 'markUncertain' || action === 'mark_uncertain') r = this.retry.markUncertain(b);
    else if (action === 'reconcile') r = this.retry.reconcile(b);
    else if (action === 'cancel') r = this.retry.cancel(b);
    else return { ok: false, code: 'unknown_retry_action' };
    return { mode: 'active', ...r };
  }
  fixAction(body = {}) {
    const b = isObj(body) ? body : {};
    const action = String(b.action || 'apply');
    if (this.mode === 'off') return this._modeOff(`fix_${action}`);
    if (action === 'status') {
      const st = this._fixManager ? this._fixManager.getStatus() : { attempts: 0, applied: 0, idempotent_replays: 0, reverted_on_test_failure: 0, already_applied: 0, rejected: 0, external_edit_preserved: 0, allowed_diagnostics: ['no-var', 'prefer-const', 'no-trailing-spaces'], idempotency_entries: 0, isolated_root: true, raw_content_stored_in_events: false };
      return { ok: true, mode: this.mode, ...st };
    }
    if (this.degraded.disabled) return this._degradedOff(`fix_${action}`);
    if (this._disabled('fix')) return this._featureOff('fix');
    if (this.mode === 'shadow') return this._shadowDryRun('fix_apply', { file_written: false, applied: false, isolated_copy_only: true });
    this.counters.fix_attempts += 1;
    const r = this._fixes().apply(b);
    if (r.applied === true && r.duplicate !== true) this.counters.fix_applied += 1;
    if (r.reverted === true && r.duplicate !== true) this.counters.fix_reverted += 1;
    return { mode: 'active', ...r };
  }
  async analysisAction(body = {}) {
    const b = isObj(body) ? body : {}; const action = String(b.action || 'status');
    if (this.mode === 'off') return this._modeOff(`analysis_${action}`);
    if (this.degraded.disabled) return this._degradedOff(`analysis_${action}`);
    if (action === 'status') return { ok: true, mode: this.mode, ...this.analysis.status() };
    if (this._disabled('analysis')) return this._featureOff('analysis');
    if (this.mode === 'shadow') return this._shadowDryRun(`analysis_${action}`, { analysis_cache_mutated: false, network_sockets_opened: 0, raw_text_transferred: false });
    this.counters.analysis_requests += 1;
    try {
      if (action === 'claim') return { mode: 'active', ...this.analysis.claimProducer(b) };
      if (action === 'publish') return { mode: 'active', ...this.analysis.publish(b) };
      if (action === 'consume') return { mode: 'active', ...this.analysis.consume(b) };
      if (action === 'cancelWaiter' || action === 'cancel_waiter') return { mode: 'active', ...this.analysis.cancelWaiter(b.waiterId) };
      if (action === 'offline') return { mode: 'active', ...this.analysis.setOffline(b.offline === true) };
      if (action === 'event') return { mode: 'active', ...this.analysis.noteEvent(b) };
      if (action === 'analyze') {
        const req = { ...b };
        if (typeof b.compute !== 'function') req.compute = async () => { const s = JSON.stringify(this.v8?.status?.() || { v8: 'unavailable' }); const d = sha(s); return { digest: d, evidenceRef: 'sha256:' + d }; };
        return { mode: 'active', ...(await this.analysis.analyze(req)) };
      }
      return { ok: false, code: 'unknown_analysis_action' };
    } catch (e) { return { ok: false, code: 'analysis_action_failed', detail: typeof e?.code === 'string' ? e.code : 'invalid_input' }; }
  }

  async handleHttpAction(endpoint, body = {}) {
    const b = isObj(body) ? body : {};
    switch (endpoint) {
      case 'router_decide': return this.consumeRouterDecision(b.message ?? b.v9 ?? b.notification ?? b, isObj(b.localFacts) ? b.localFacts : {});
      case 'policy': return this.policyEvaluate(b);
      case 'templates': return this.templateAction(b);
      case 'report': return this.reportAction(b);
      case 'budget': return this.budgetPlan(b);
      case 'cost': return this.costEstimate(b);
      case 'completion': return this.completionAction(b);
      case 'retry': return this.retryAction(b);
      case 'fix': return this.fixAction(b);
      case 'analysis': return await this.analysisAction(b);
      default: return { ok: false, code: 'unknown_v9_endpoint' };
    }
  }
}

export default V9Runtime;
