/**
 * V5 runtime — wires E58/E59/E61/E62/E63/E65/E66/E67/E68 and the local decision layer into the
 * real NEX server handlers. Default-off: pre-dispatch gating in /v1/chat/completions only runs
 * when config.v5DecisionEnabled is true; dedicated V5 endpoints are additive and never alter
 * existing routing/quota/queue behavior.
 */
import { evaluateEnvironmentPrecheck, EnvironmentPrecheckCache } from './environment-precheck.mjs';
import { minimizeSyntheticFailure } from './error-minimizer.mjs';
import { analyzeStability, stabilityWithFakeClock } from './flake-detector.mjs';
import { TaskRegistry } from './task-lifecycle.mjs';
import { validateLocalPlan, executeLocalPlan } from './local-plan.mjs';
import { evaluateContextSuitability, buildContextCostSignal, evaluateAndSignalContexts } from './context-selection.mjs';
import { deriveAcceptanceScope, evaluateScopeCompletion } from './acceptance-scope.mjs';
import { FailureMemory } from './failure-memory.mjs';
import { decideLocalCall, applyLocalDecision, LOCAL_DECISIONS } from './local-decision.mjs';
import {
  classifyQuotaFailure, buildResetKnowledge, buildExhaustionNotice, summarizeQuotaGroups,
  adviseQuotaAllocation, providerQuotaKnowledge, QUOTA_KNOWLEDGE_SCHEMA,
} from './quota-knowledge.mjs';
import {
  exportSanitizedRecipe, validateInboundSanitizedRecipe, validateRouterMethodTransfer,
  acceptRouterMethodTransfer, buildRemoteExchangePacket,
} from './recipe-exchange.mjs';
import { analyzeDiffRisk, decideIndependentReview, diffDigest } from './review-gate.mjs';

export const V5_RUNTIME_SCHEMA = 'nex.v5.runtime.v1';

function percentile(values, p) {
  const arr = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
  return arr[idx];
}

export class V5Runtime {
  constructor({ config = {}, runner = null, crossSystem = null, now = Date.now } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.config = config;
    this.runner = runner;
    this.crossSystem = crossSystem;
    this.taskRegistry = new TaskRegistry({ now: () => this._now(), persist: false });
    this.environmentCache = new EnvironmentPrecheckCache({ now: () => this._now(), maxAgeMs: config.v5PrecheckMaxAgeMs || 30000 });
    this.failureMemory = new FailureMemory({
      file: config.v5FailureMemoryFile || null, persist: !!config.v5FailureMemoryFile,
      now: () => this._now(), ttlMs: config.v5FailureMemoryTtlMs || 600000,
    });
    this.counters = { decisions: Object.fromEntries(LOCAL_DECISIONS.map(d => [d, 0])), precheck_calls: 0, provider_calls_from_decisions: 0, minimizations: 0, stability_checks: 0, chat_gate_enabled: config.v5DecisionEnabled === true, chat_dispatch_blocked: 0 };
  }

  _nowMs() { const v = Number(this._now()); return Number.isFinite(v) ? v : Date.now(); }

  evaluateEnvironment(body = {}) {
    this.counters.precheck_calls += 1;
    return this.environmentCache.check(body);
  }

  minimizeError(body = {}) {
    this.counters.minimizations += 1;
    return minimizeSyntheticFailure(body.scenario || body, { maxAttempts: body.maxAttempts, maxTimeMs: body.maxTimeMs });
  }

  stabilityCheck(body = {}) {
    this.counters.stability_checks += 1;
    if (Array.isArray(body.runs)) return analyzeStability(body);
    if (body.scenario) return stabilityWithFakeClock(body);
    return { ok: false, code: 'stability_input_required', schema: 'nex.flakeDetector.v1' };
  }

  quotaKnowledgeSnapshot({ ref = null } = {}) {
    const nowMs = this._nowMs();
    const runner = this.runner;
    if (!runner) return { schema: QUOTA_KNOWLEDGE_SCHEMA, generated_at: new Date(nowMs).toISOString(), models: [], groups: summarizeQuotaGroups([]) };
    let views = [];
    try {
      const status = runner.quotaStatus();
      views = Array.isArray(status?.models) ? status.models : [];
    } catch { views = []; }
    if (ref) {
      try {
        const v = runner.providerQuotaView ? runner.providerQuotaView(ref) : null;
        if (v) views = [v];
      } catch { views = []; }
    }
    let metrics = null;
    try { metrics = runner.metricsSnapshot ? runner.metricsSnapshot() : null; } catch { metrics = null; }
    const latencyFor = provider => {
      const ft = (metrics?.first_token_ms?.by_provider?.[provider]?.p95) ?? percentile((metrics?.first_token?.samples || metrics?.firstTokenSamples || []).filter(s => s.provider === provider).map(s => s.ms), 95);
      const sv = (metrics?.service_ms?.by_provider?.[provider]?.p95) ?? percentile((metrics?.service?.samples || metrics?.serviceSamples || []).filter(s => s.provider === provider).map(s => s.ms), 95);
      const qw = (metrics?.queue_wait_ms?.by_provider?.[provider]?.p95) ?? null;
      return { first_token_p95_ms: ft ?? null, service_p95_ms: sv ?? null, queue_wait_p95_ms: qw ?? null };
    };
    const enriched = views.map(v => {
      const reset = (() => {
        const hasResetHint = (v.reset_at || v.next_eligible_at) && ['LIMITED', 'COOLDOWN', 'DEGRADED'].includes(v.state) && v.confidence !== 'unknown';
        if (hasResetHint) {
          const extra = {};
          if (v.retry_after_seconds !== null && v.retry_after_seconds !== undefined) extra.retryAfterSeconds = v.retry_after_seconds;
          if (v.reset_at) extra.reset_at = v.reset_at;
          else if (v.next_eligible_at) extra.reset_at = v.next_eligible_at;
          const r = buildResetKnowledge({
            providerResponse: {
              status: v.last_error_code === 'http_429' ? 429 : null,
              message: '', extra, evidence: v.evidence, observed_at_ms: nowMs,
            },
          }, { nowMs, maxSkewMs: this.config.maxClockSkewMs });
          if (r.source === 'provider_response' && r.known) return r;
        }
        return buildResetKnowledge({}, { nowMs });
      })();
      return { ...v, reset_knowledge: reset, latency: latencyFor(v.provider), source: v.evidence || (v.last_error_code ? `provider_error:${v.last_error_code}` : 'policy') };
    });
    const models = enriched.map(v => {
      const k = providerQuotaKnowledge(v, { nowMs });
      k.source = v.source;
      k.latency = v.latency;
      k.reset_knowledge = v.reset_knowledge;
      return k;
    });
    const groupInput = enriched.map(v => ({
      provider: v.provider, model: v.model, quota_group: v.quota_group, account_ref: v.account_ref, plan: v.plan,
      device_id: this.config.deviceId, state: v.state, reset_knowledge: v.reset_knowledge,
    }));
    return {
      schema: QUOTA_KNOWLEDGE_SCHEMA,
      generated_at: new Date(nowMs).toISOString(),
      device: { device_id: this.config.deviceId || null, payment_scope: this.config.paymentScope || null },
      models,
      groups: summarizeQuotaGroups(groupInput),
      paid_authority: 'router_only',
      note: 'Reset knowledge separates provider_response / official_info / local_estimate; no universal 5h/24h constant is assumed. Capacity across aliases/devices of one account group counts once.',
    };
  }

  evaluateDecision(body = {}) {
    const nowMs = this._nowMs();
    const ctx = {};
    // Preserve ignored client claim fields so the decision records that they were ignored (never used).
    for (const k of ['price', 'cost', 'budget', 'authorized', 'authorization', 'permission', 'admin', 'accepted', 'route', 'paid', 'allowPaid', 'allow_paid', 'force', 'model_route', 'credentials', 'secret', 'override']) {
      if (Object.prototype.hasOwnProperty.call(body, k)) ctx[k] = body[k];
    }
    if (body.client_claims && typeof body.client_claims === 'object') ctx.client_claims = body.client_claims;
    if (body.claims && typeof body.claims === 'object') ctx.claims = body.claims;
    // Trusted task facts come from the runtime task registry, not from client claims.
    let taskView = null;
    if (typeof body.task_id === 'string') {
      taskView = this.taskRegistry.getTask(body.task_id);
      if (taskView) {
        const sub = body.subwork_id ? taskView.subwork.find(s => s.subwork_id === body.subwork_id) : null;
        ctx.task = {
          task_id: taskView.task_id, revision: taskView.revision, generation: taskView.generation,
          requested_revision: body.requested_revision !== undefined ? Number(body.requested_revision) : taskView.revision,
          status: taskView.status, source_version: body.source_version ?? null,
          subwork_id: body.subwork_id ?? null,
          dispatch_state: sub?.dispatch_state ?? null, send_uncertain: sub?.send_uncertain === true,
          checkpoint: taskView.checkpoint,
        };
        if (taskView.status === 'done') ctx.task.status = 'done';
      }
    }
    if (body.environment && typeof body.environment === 'object') {
      ctx.environment = this.environmentCache.check({ ...body.environment, ...(body.now_ms ? {} : {}) });
    }
    if (!ctx.scope && taskView?.status === 'done') {
      ctx.scope = { done: true, decision: 'DONE', backlog: [], queued_user_requested_preserved: true };
    }
    if (body.acceptance && typeof body.acceptance === 'object') {
      let acceptance = body.acceptance.acceptance_list;
      if (!Array.isArray(acceptance)) {
        const derived = deriveAcceptanceScope({ request_id: body.acceptance.request_id || 'req-1', user_request: body.acceptance.user_request || null, items: body.acceptance.items || [] });
        acceptance = derived.ok ? derived.acceptance_list : [];
      }
      ctx.scope = evaluateScopeCompletion({
        acceptance, evidence: body.acceptance.evidence || {}, proposedExtras: body.acceptance.proposedExtras || [],
        queuedUserRequested: body.acceptance.queuedUserRequested || [],
      });
    }
    if (body.failure && typeof body.failure === 'object' && body.failure.action) {
      ctx.failure = this.failureMemory.evaluate(body.failure.action, body.failure.context || { nowMs });
    }
    if (body.local_evidence && typeof body.local_evidence === 'object') ctx.local_evidence = body.local_evidence;
    if (body.reusable_result && typeof body.reusable_result === 'object') ctx.reusable_result = body.reusable_result;
    // Quota: compute from trusted module functions; client-claimed budget/price fields are ignored.
    if (body.quota && typeof body.quota === 'object') {
      const q = body.quota;
      if (Array.isArray(q.providers)) {
        const advice = adviseQuotaAllocation({ providers: q.providers, pendingJobs: q.pendingJobs || [], requires: q.requires || {}, clientClaims: q.clientClaims }, { nowMs });
        const reset = (q.providers.find(p => p.reset_knowledge && p.reset_knowledge.trustworthy === true) || {}).reset_knowledge || buildResetKnowledge({}, { nowMs });
        const notice = buildExhaustionNotice({
          affectedModel: q.affectedModel || (q.requires?.specialist || 'requested-web-model'),
          quotaGroup: q.quota_group || null, decision: advice.decision === 'BLOCK' ? 'BLOCK' : 'WAIT',
          transitionState: advice.decision === 'DISPATCH' ? 'dispatched' : 'not_started',
          selectedAlternative: advice.decision === 'DISPATCH' ? (advice.selected_model || advice.selected_provider) : null,
          waitReason: advice.wait_reason || advice.reason, reset,
        }, { nowMs });
        ctx.quota = {
          decision: advice.decision, code: advice.code, selected_provider: advice.selected_provider || null,
          preserved_providers: advice.preserved_providers || [], wait_reason: advice.wait_reason || advice.reason,
          reset_trustworthy: advice.reset_trustworthy === true, reset_at: advice.reset_at || null,
          notice: advice.decision === 'DISPATCH' ? null : notice, advice,
        };
      } else if (q.failure) {
        const cls = classifyQuotaFailure(q.failure, { nowMs, maxSkewMs: this.config.maxClockSkewMs });
        const notice = buildExhaustionNotice({
          affectedModel: q.failure.model || q.failure.provider, quotaGroup: q.failure.quota_group,
          decision: cls.reset_trustworthy ? 'WAIT' : 'BLOCK',
          transitionState: q.transitionState || 'not_started', selectedAlternative: null,
          waitReason: cls.state, reset: cls.reset,
        }, { nowMs });
        ctx.quota = {
          decision: cls.failover_safe || cls.reset_trustworthy ? 'WAIT' : 'BLOCK',
          code: cls.state, wait_reason: cls.state, reset_trustworthy: cls.reset_trustworthy, reset_at: cls.reset_trustworthy ? cls.reset.at : null,
          notice, classification: cls,
        };
      } else if (['WAIT', 'BLOCK', 'DISPATCH'].includes(q.decision)) {
        ctx.quota = q; // trusted local caller passes already-computed advice
      }
    }
    if (body.failure && typeof body.failure === 'object' && body.failure.context && !body.failure.action) {
      // no action: ignored (evaluation requires a normalized action)
    }
    const decision = decideLocalCall(ctx, { now: () => this._now(), maxDecisionMs: body.maxDecisionMs });
    this.counters.decisions[decision.decision] = (this.counters.decisions[decision.decision] || 0) + 1;
    return { ...decision, ignored_client_claims: decision.client_claims_ignored, handler_route: decision.decision.toLowerCase() };
  }

  /**
   * Default-off pre-dispatch gate for /v1/chat/completions. Only registered task state can block;
   * ordinary callers (no task registration) always receive DISPATCH and experience V4 behavior.
   */
  preDispatchChat(req, body) {
    if (this.config.v5DecisionEnabled !== true) return { allow_dispatch: true, enabled: false };
    const h = req.headers || {};
    const taskId = typeof h['x-nex-task-id'] === 'string' ? h['x-nex-task-id'].trim().slice(0, 100)
      : (typeof h['x-request-id'] === 'string' ? h['x-request-id'].trim().slice(0, 100) : null);
    const rawRev = h['x-nex-task-revision'];
    const requestedRevision = rawRev !== undefined && /^\d{1,9}$/.test(String(rawRev).trim()) ? Number(String(rawRev).trim()) : undefined;
    const subworkId = typeof h['x-nex-subwork-id'] === 'string' ? h['x-nex-subwork-id'].trim().slice(0, 100) : null;
    const task = taskId ? this.taskRegistry.getTask(taskId) : null;
    if (!task) return { allow_dispatch: true, enabled: true, reason: 'no_registered_task_gate' };
    const sub = subworkId ? task.subwork.find(s => s.subwork_id === subworkId) : null;
    const ctx = {
      task: {
        task_id: task.task_id, revision: task.revision, generation: task.generation,
        requested_revision: requestedRevision !== undefined ? requestedRevision : task.revision,
        status: task.status, subwork_id: subworkId, dispatch_state: sub?.dispatch_state ?? null,
        send_uncertain: sub?.send_uncertain === true, checkpoint: task.checkpoint,
      },
    };
    if (task.status === 'done') {
      ctx.scope = { done: true, decision: 'DONE', backlog: [], queued_user_requested_preserved: true };
    }
    const decision = decideLocalCall(ctx, { now: () => this._now() });
    this.counters.decisions[decision.decision] = (this.counters.decisions[decision.decision] || 0) + 1;
    if (decision.decision === 'DISPATCH') return { allow_dispatch: true, enabled: true, decision };
    this.counters.chat_dispatch_blocked += 1;
    const statusMap = { SUPERSEDED: 409, RECONCILE: 409, DONE: 409, BLOCK: 403, WAIT: (decision.reset_trustworthy ? 429 : 503), LOCAL: 409, REUSE: 409 };
    const status = statusMap[decision.decision] || 409;
    const headers = {};
    if (decision.decision === 'WAIT' && decision.reset_trustworthy && decision.reset_at) {
      const secs = Math.max(1, Math.ceil((Date.parse(decision.reset_at) - this._nowMs()) / 1000));
      if (Number.isFinite(secs)) headers['Retry-After'] = String(secs);
    }
    return {
      allow_dispatch: false, enabled: true, status, headers,
      decision: {
        decision: decision.decision, reason_code: decision.reason_code, continue_condition: decision.continue_condition,
        client_claims_ignored: decision.client_claims_ignored, local_only: true, model_calls_by_decision: 0,
      },
      body: {
        error: {
          code: `decision_${decision.decision.toLowerCase()}`,
          type: 'decision_gate',
          message: `local decision ${decision.decision}: ${decision.reason_code}`,
          meta: { decision: decision.decision, reason_code: decision.reason_code, continue_condition: decision.continue_condition, checkpoint: decision.checkpoint ?? ctx.task?.checkpoint ?? null, automatic_resend_allowed: false, sent: false },
        },
      },
    };
  }

  exchangeRecipeExport(body = {}) {
    const r = exportSanitizedRecipe(body.recipe);
    if (!r.ok) return { status: 400, body: r };
    if (body.local && body.remote) {
      const packet = buildRemoteExchangePacket({ recipe: body.recipe, local: body.local, remote: body.remote, nowMs: body.nowMs !== undefined ? Number(body.nowMs) : this._nowMs() });
      return { status: packet.ok ? 200 : 409, body: packet };
    }
    return { status: 200, body: r };
  }

  exchangeRecipeImport(body = {}) {
    const r = validateInboundSanitizedRecipe({
      packet: body.packet, local: body.local || null, remote: body.remote || null,
      nowMs: body.nowMs !== undefined ? Number(body.nowMs) : this._nowMs(),
    });
    return { status: r.accepted ? 200 : 409, body: r };
  }

  exchangeMethodImport(body = {}) {
    const validated = validateRouterMethodTransfer(body.method);
    if (!validated.ok) return { status: 400, body: { ok: false, accepted: false, code: validated.code, errors: validated.errors, raw_data_included: false } };
    const accepted = acceptRouterMethodTransfer(body.method, { localEnvironment: body.localEnvironment || {} });
    return { status: 200, body: accepted };
  }

  reviewEvaluate(body = {}) {
    const diff = body.diff && typeof body.diff === 'object' ? body.diff : { files: [] };
    const risk = analyzeDiffRisk(diff);
    const decision = decideIndependentReview({ diff, tests: body.tests || null, evidence: body.evidence || {} });
    return { schema: 'nex.reviewGate.v1', risk, diff_sha256: diffDigest(diff), ...decision };
  }

  acceptRouterMethod(obj, ctx) { return acceptRouterMethodTransfer(obj, ctx); }

  scopeEvaluate(body = {}) {
    let acceptance = body.acceptance;
    let derived = null;
    if (!Array.isArray(acceptance)) {
      derived = deriveAcceptanceScope({ request_id: body.request_id || 'req-1', user_request: body.user_request || null, items: body.items || [] });
      if (!derived.ok) return { status: 400, body: derived };
      acceptance = derived.acceptance_list;
    }
    const evaluation = evaluateScopeCompletion({
      acceptance, evidence: body.evidence || {}, proposedExtras: body.proposedExtras || [],
      queuedUserRequested: body.queuedUserRequested || [],
    });
    return { status: 200, body: { ok: true, ...(derived ? { acceptance_scope: derived } : {}), ...evaluation } };
  }

  localPlanValidate(body = {}) { return validateLocalPlan(body.plan || body); }
  async localPlanExecute(body = {}) {
    const out = await executeLocalPlan(body.plan || body, {
      now: () => this._now(),
      planTimeoutMs: body.planTimeoutMs,
      signal: body.signal || null,
    });
    return out;
  }

  contextSuitability(body = {}) { return evaluateContextSuitability(body, { nowMs: body.nowMs }); }
  contextCostSignal(body = {}) { return buildContextCostSignal(body.candidates || []); }
  contextEvaluate(body = {}) { return evaluateAndSignalContexts({ scope: body.scope, candidates: body.candidates || [], required: body.required || {}, nowMs: body.nowMs, maxAgeMs: body.maxAgeMs, maxClockSkewMs: body.maxClockSkewMs }); }

  status() {
    return {
      schema: V5_RUNTIME_SCHEMA, generated_at: new Date(this._nowMs()).toISOString(),
      decision_layer: { enabled: this.config.v5DecisionEnabled === true, default_off: true, decisions: [...LOCAL_DECISIONS], local_only: true, model_calls: 0 },
      counters: { ...this.counters, decisions: { ...this.counters.decisions } },
      environment_cache: this.environmentCache.status(),
      failure_memory: this.failureMemory.status(),
      task_registry: { tasks: Object.keys(this.taskRegistry.doc.tasks || {}).length, persist: this.taskRegistry.persist },
      modules: ['environment-precheck', 'error-minimizer', 'flake-detector', 'task-lifecycle', 'local-plan', 'context-selection', 'acceptance-scope', 'failure-memory', 'quota-knowledge', 'local-decision', 'recipe-exchange', 'review-gate', 'shared-coalescer', 'web-state-watcher'],
      api_budget_authority: 'router', paid_routes_granted_by_nex: false, batch_api: 'not_added_user_rejected',
    };
  }
}

export default V5Runtime;
