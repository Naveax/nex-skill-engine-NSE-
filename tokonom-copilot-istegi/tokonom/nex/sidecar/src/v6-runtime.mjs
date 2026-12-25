/**
 * TV6C-N-1225 V6 NEX runtime — adapted V6 methods + truthful pre-call gate and report layer.
 *
 * - Self-contained: no import from the Tokonom-V6 package or Router source tree.
 * - Default OFF (`NEX_AP_V6_MODE=off`): chat path stays on V5 behavior; V6 HTTP endpoints additive.
 * - `observe`: records local observation only; zero extra provider calls and never blocks/changes
 *   the existing V5 flow.
 * - `isolated`: blocks invalid/unregistered task identity and stale/uncertain/done/confirmed work
 *   before dispatch; real provider selection and immediate pre-dispatch checks use the runner's
 *   live quota authority (read-only, no second reservation). NEX never grants API budget.
 * - Web quota stays single-source in runner.quotaManager; V6 only plans/observes/reports.
 * - Real provider billing/token/USD/Go/savings remain UNKNOWN and are separated from modeled data.
 */
import { decideLocalCall, collectIgnoredClientClaims } from './local-decision.mjs';
import { buildResetKnowledge, classifyQuotaFailure, buildExhaustionNotice } from './quota-knowledge.mjs';
import { evaluateNexHook, NEX_HOOK_POLICY } from './v6-nex-hook.mjs';
import * as Q from './v6-quota-plan.mjs';
import * as C from './v6-context-suit.mjs';
import * as T from './v6-tool-output.mjs';
import * as W from './v6-workflow.mjs';
import * as M from './v6-metrics.mjs';

export const V6_RUNTIME_SCHEMA = 'nex.v6.runtime.v1';
export const V6_RUNTIME_VERSION = 'v6c-1';
export const V6_METHOD_GROUPS = Object.freeze({
  'M011-M020': ['retryAt', 'rolling', 'quotaFloor', 'pool', 'holdRare', 'waitBudget', 'ageQueue', 'backoff', 'probe', 'fresh'],
  'M031-M040': ['prefix', 'layout', 'mask', 'pack', 'compact', 'tools', 'versions', 'cacheKey', 'delta', 'warm'],
  'M051-M060': ['collapse', 'diagnostics', 'testDigest', 'project', 'chunk', 'dom', 'rect', 'watch', 'stable', 'toolPlan'],
  'M061-M070': ['coalesce', 'ready', 'prune', 'loop', 'checkpoint', 'recover', 'backedge', 'cancel', 'timeout', 'mergeWorkers'],
  'M081-M090': ['quantile', 'perHour', 'coverage', 'cacheShare', 'savings', 'residual', 'pair', 'ablation', 'opportunity', 'gate'],
});
export const V6_METHOD_IDS = Object.freeze(Object.entries(V6_METHOD_GROUPS).flatMap(([group, names]) => {
  const start = Number(group.slice(1, 4));
  return names.map((name, i) => ({ id: `M${String(start + i).padStart(3, '0')}`, group, method: name }));
}));

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v, max = 500) => (Array.isArray(v) ? v.slice(0, max) : []);
const num = (v, d = null) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const int = (v, d = null) => (Number.isSafeInteger(v) ? v : d);
const nowMs = (v, fallback) => (Number.isSafeInteger(v) ? v : fallback);
const IDs = ['LOCAL', 'REUSE', 'DISPATCH', 'WAIT', 'RECONCILE', 'SUPERSEDED', 'BLOCK', 'DONE'];
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DISPATCH_STATES = new Set(['not_sent', 'in_flight', 'confirmed', 'uncertain', 'failed_before_send']);
const RESET_STATES = new Set(['LIMITED', 'COOLDOWN', 'DEGRADED']);

function normalizeMode(v) {
  const m = String(v || 'off').trim().toLowerCase();
  return ['off', 'observe', 'isolated'].includes(m) ? m : 'off';
}
function iso(ms) { return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null; }
function viaRouterHeaders(h) {
  const x = h || {};
  return !!(x['x-fallback-origin'] || x['x-fallback-hop'] !== undefined || x['x-model-router-visited-routes'] || x['x-nex-visited-routes'] || x['x-fallback-mode']);
}

export class V6Runtime {
  constructor({ config = {}, runner = null, crossSystem = null, v5 = null, now = Date.now } = {}) {
    this.mode = normalizeMode(config.v6Mode);
    this.config = config;
    this.runner = runner;
    this.crossSystem = crossSystem;
    this.v5 = v5;
    this._now = typeof now === 'function' ? now : Date.now;
    this.counters = {
      quota_plans: 0, context_plans: 0, tools_plans: 0, workflow_plans: 0, metrics_reports: 0,
      hook_evaluations: 0, chat_observations: 0, chat_isolated_evaluations: 0, chat_blocked: 0,
      provider_calls_added_by_v6: 0, quota_reservations_created_by_v6: 0,
      quota_authority_checks: 0, provider_selection_checks: 0, selection_blocked: 0,
      pre_dispatch_verifications: 0, pre_dispatch_blocks: 0,
      identity_rejections: 0, actual_dispatch_started: 0, actual_dispatch_completed: 0, actual_dispatch_failed: 0,
      via_router_requests: 0, outside_router_requests: 0,
      hook_actions: Object.fromEntries(['LOCAL', 'REUSE', 'WAIT', 'RECONCILE', 'SUPERSEDED', 'BLOCK', 'DONE', 'REQUEST_ROUTER_REVIEW'].map(k => [k, 0])),
    };
    this.method_calls = Object.fromEntries(V6_METHOD_IDS.map(m => [m.id, 0]));
    this.lastObservation = null;
    this.lastDecision = null;
    this.lastSelection = null;
    this.lastPreDispatch = null;
    this.actualStarts = [];
    this.actualOutcomes = [];
    this.requestEvents = [];
  }

  _nowMs() { const v = Number(this._now()); return Number.isFinite(v) ? v : Date.now(); }
  _count(id, n = 1) { if (Object.prototype.hasOwnProperty.call(this.method_calls, id)) this.method_calls[id] += n; }

  /** Called by server for real runner task events; never stores prompt/reply content. */
  noteTaskEvent(ev) {
    if (!isObj(ev)) return null;
    const t = this._nowMs();
    const base = { at_ms: t, provider: typeof ev.provider === 'string' ? ev.provider.slice(0, 40) : null, task_id: typeof ev.taskId === 'string' ? ev.taskId.slice(0, 100) : null, request_id: typeof ev.requestId === 'string' ? ev.requestId.slice(0, 100) : null };
    if (ev.type === 'job.started') {
      this.counters.actual_dispatch_started += 1;
      this.actualStarts.push({ ...base, model: typeof ev.model === 'string' ? ev.model.slice(0, 80) : null });
      if (this.actualStarts.length > 200) this.actualStarts.splice(0, this.actualStarts.length - 200);
      return { recorded: 'job.started' };
    }
    if (['job.completed', 'job.failed', 'job.cancelled'].includes(ev.type)) {
      const ok = ev.type === 'job.completed';
      if (ok) this.counters.actual_dispatch_completed += 1; else this.counters.actual_dispatch_failed += 1;
      this.actualOutcomes.push({ ...base, ok, uncertain: ev.uncertain === true, code: typeof ev.code === 'string' ? ev.code.slice(0, 60) : null });
      if (this.actualOutcomes.length > 500) this.actualOutcomes.splice(0, this.actualOutcomes.length - 500);
      return { recorded: ev.type };
    }
    return null;
  }

  status() {
    return {
      schema: V6_RUNTIME_SCHEMA, version: V6_RUNTIME_VERSION,
      generated_at: new Date(this._nowMs()).toISOString(),
      mode: this.mode,
      default_mode: 'off',
      mode_values: ['off', 'observe', 'isolated'],
      method_groups: V6_METHOD_GROUPS,
      adapters_external_import: false,
      counters: { ...this.counters, hook_actions: { ...this.counters.hook_actions } },
      method_calls: { ...this.method_calls },
      quota_single_source: {
        owner: 'nex.runner.quotaManager', sidecar_shared_authority: true,
        v6_reservations_created: this.counters.quota_reservations_created_by_v6,
        v6_extra_provider_calls: this.counters.provider_calls_added_by_v6,
        note: 'V6 only reads/observes quota views; lower layer selectQuotaRoute + quotaManager.reserve remains the single authoritative admission and reservation path.',
      },
      pre_call_truth: {
        environment_for_chat_verified: false,
        selected_provider_at_precall: null,
        provider_selection_verifications: this.counters.provider_selection_checks,
        immediate_pre_dispatch_verifications: this.counters.pre_dispatch_verifications,
        live_quota_checks: this.counters.quota_authority_checks,
        client_claims_trusted: false,
      },
      actual_dispatch: {
        starts: this.counters.actual_dispatch_started, completed: this.counters.actual_dispatch_completed, failed: this.counters.actual_dispatch_failed,
        last_start: this.actualStarts.length ? this.actualStarts[this.actualStarts.length - 1] : null,
      },
      last_observation: this.lastObservation,
      last_decision: this.lastDecision,
      last_selection: this.lastSelection,
      last_pre_dispatch: this.lastPreDispatch,
      spending_authorized: false,
      api_budget_authority: 'router',
      paid_routes_granted_by_nex: false,
      real_billing: 'UNKNOWN',
      external_network_used: false,
      batch_api: 'not_added_user_rejected',
    };
  }

  /** M011–M020 + honest V5/V6 exhaustion notice. Client transition claims never prove routing. */
  quotaPlan(body = {}) {
    this.counters.quota_plans += 1;
    const now = nowMs(body.nowMs, this._nowMs());
    const noticeNow = nowMs(isObj(body.notice) ? body.notice.nowMs : null, this._nowMs());
    const retryInput = body.retryAfter;
    const retryValue = typeof retryInput === 'string' ? retryInput : (isObj(retryInput) && typeof retryInput.value === 'string' ? retryInput.value : null);
    const retryNow = isObj(retryInput) ? nowMs(retryInput.now, now) : now;
    const roll = isObj(body.rolling) ? body.rolling : {};
    const floor = isObj(body.quotaFloor) ? body.quotaFloor : null;
    const wait = isObj(body.wait) ? body.wait : null;
    const queue = isObj(body.queue) ? body.queue : null;
    const backoff = isObj(body.backoff) ? body.backoff : null;
    const probe = isObj(body.probe) ? body.probe : null;
    const freshList = Array.isArray(body.fresh) ? body.fresh.slice(0, 200) : (isObj(body.fresh) ? [body.fresh] : []);
    const resetInput = isObj(body.resetInput) ? body.resetInput : null;
    let notice = null;
    let resetKnowledge = null;
    let transitionAudit = null;
    if (isObj(body.notice) || resetInput) {
      const ni = isObj(body.notice) ? body.notice : {};
      let reset = isObj(ni.reset) ? ni.reset : null;
      if (!reset) {
        if (isObj(ni.failure)) {
          const cls = classifyQuotaFailure(ni.failure, { nowMs: noticeNow, maxSkewMs: this.config.maxClockSkewMs });
          reset = cls.reset;
          transitionAudit = { failure_class: cls.state, unknown_send: cls.uncertain === true, auto_paid_allowed: false };
        } else if (resetInput) {
          reset = buildResetKnowledge(resetInput, { nowMs: noticeNow, maxSkewMs: this.config.maxClockSkewMs });
        } else reset = buildResetKnowledge({}, { nowMs: noticeNow });
      }
      resetKnowledge = reset;
      const altRaw = typeof ni.selectedAlternative === 'string' && ni.selectedAlternative ? ni.selectedAlternative.slice(0, 120) : null;
      const claimedState = typeof ni.transitionState === 'string' ? ni.transitionState : 'not_started';
      const claimedStarted = claimedState === 'dispatched' || claimedState === 'completed';
      // "routed" requires BOTH a claimed started transition with an explicit alternative AND a
      // matching actual dispatch observed by the server runtime. Caller claims alone never route.
      const matchingStarts = claimedStarted && altRaw
        ? this.actualStarts.filter(s => s.at_ms <= now + 5000 && now - s.at_ms <= 30 * 60 * 1000 && (s.provider === altRaw || s.model === altRaw || `nex-web/${s.provider}` === altRaw))
        : [];
      const observed = matchingStarts.length ? matchingStarts[matchingStarts.length - 1] : null;
      const actualAlt = altRaw;
      const effectiveTransition = observed ? 'dispatched' : (claimedState === 'blocked' ? 'blocked' : (claimedState === 'authorized' ? 'authorized' : 'not_started'));
      transitionAudit = {
        ...(transitionAudit || {}),
        claimed_transition_state: claimedState,
        claimed_selected_alternative: altRaw,
        effective_transition_state: effectiveTransition,
        claimed_started_without_runtime_evidence: !!(claimedStarted && !observed),
        routed_basis: observed ? 'runtime_actual_dispatch_event' : 'none',
        actual_start_observed_at_ms: observed ? observed.at_ms : null,
      };
      const waitReasonKnown = typeof ni.waitReason === 'string' && ni.waitReason.trim().length > 0;
      const baseNotice = buildExhaustionNotice({
        affectedModel: ni.affectedModel || ni.model || ni.provider || 'unknown-model',
        quotaGroup: ni.quotaGroup || ni.quota_group || null,
        decision: ni.decision, transitionState: effectiveTransition,
        selectedAlternative: actualAlt, waitReason: waitReasonKnown ? ni.waitReason : null,
        reset, clientClaims: ni.clientClaims,
      }, { nowMs: noticeNow });
      notice = {
        ...baseNotice,
        waiting_operation: typeof ni.waitingOperation === 'string' ? ni.waitingOperation.slice(0, 80) : 'web_chat_completion',
        authorized_alternative_started: baseNotice.routed === true,
        reset_trustworthy: baseNotice.reset_trustworthy === true,
        reset_known: reset.known === true,
        reset_source: reset.source || 'none',
        reset_fabricated: false,
        wait_reason_known: waitReasonKnown,
        wait_reason_source: waitReasonKnown ? 'caller_supplied_plan_input' : 'unknown_not_supplied',
        transition_audit: transitionAudit,
        v6_schema: 'nex.v6.quotaNotice.v1',
      };
    }
    const retryOut = (() => { this._count('M011'); return Q.retryAt(retryValue, retryNow); })();
    const rollingOut = Array.isArray(roll.times) ? (() => { this._count('M012'); return Q.rolling(roll.times.slice(0, 500), int(roll.limit, 0), int(roll.period, 0), nowMs(roll.now, now)); })() : null;
    const floorOut = floor ? (() => { this._count('M013'); return Q.quotaFloor(floor.rpm, floor.tpm, floor.rpd, floor.perCall); })() : null;
    const poolOut = Array.isArray(body.pool) ? (() => { this._count('M014'); return Q.pool(arr(body.pool, 500)); })() : null;
    const rareOut = isObj(body.rare) ? (() => { this._count('M015'); return Q.holdRare(body.rare.left, body.rare.expertQueue, body.rare.canMove === true); })() : null;
    const waitOut = wait ? (() => { this._count('M016'); return Q.waitBudget(wait.reset, nowMs(wait.now, now), wait.deadline, wait.p95); })() : null;
    const queueOut = queue ? (() => { this._count('M017'); return Q.ageQueue(arr(queue.jobs, 500), nowMs(queue.now, now), queue.step); })() : null;
    const backoffOut = backoff ? (() => { this._count('M018'); return Q.backoff(backoff.attempt, backoff.base, backoff.cap, backoff.random); })() : null;
    const probeOut = probe ? (() => { this._count('M019'); return Q.probe(probe.errors, probe.threshold, probe.until, nowMs(probe.now, now), probe.owned === true); })() : null;
    const freshOut = freshList.map(f => { this._count('M020'); return Q.fresh(f.observed, nowMs(f.now, now), f.ttl, f.skew === undefined ? 0 : f.skew); });
    return {
      ok: true, schema: 'nex.v6.quotaPlan.v1', mode: this.mode, now_ms: now,
      methods: {
        retry_at: retryOut, rolling_free_at: rollingOut, quota_floor: floorOut, pool_capacity: poolOut,
        rare_hold: rareOut, wait_fits_deadline: waitOut, aged_queue: queueOut, backoff_ms: backoffOut,
        probe_state: probeOut, fresh: freshOut,
      },
      notice, reset_knowledge: resetKnowledge, transition_audit: transitionAudit,
      quota_source: { actual: 'runner.quotaManager single source', this_endpoint: 'advisory planning/notice computation only; creates no reservation and reads no caller quota claims as authority' },
      spending_authorized: false, api_budget_authority: 'router', auto_paid_allowed: false,
      paid_calls: 0, real_cost_usd: 'UNKNOWN',
    };
  }

  /** M031–M040 context/cache suitability data; plan-only, caller inputs never grant reuse. */
  contextPlan(body = {}) {
    this.counters.context_plans += 1;
    const a = arr(body.prefix?.a ?? body.a, 500);
    const b = arr(body.prefix?.b ?? body.b, 500);
    const hasPrefix = (isObj(body.prefix) || (Array.isArray(body.a) && Array.isArray(body.b)));
    const dA = arr(body.delta?.a ?? body.deltaA, 500);
    const dB = arr(body.delta?.b ?? body.deltaB, 500);
    const hasDelta = (isObj(body.delta) || (Array.isArray(body.deltaA) && Array.isArray(body.deltaB)));
    let deltaOut = null;
    if (hasDelta) {
      this._count('M039');
      const d = C.delta(dA, dB);
      this._count('M038');
      deltaOut = { start: d.start, remove: d.remove, insert_count: d.insert.length, insert_digest: C.cacheKey({ project: 'delta', permission: 'local', revision: String(d.start), model: 'v6', validator: 'delta-v1', content: JSON.stringify(d.insert) }) };
    }
    const keys = arr(body.keys, 200).filter(k => typeof k === 'string' && k.length <= 100);
    const packRows = arr(body.pack?.rows ?? body.rows, 500);
    const maskRows = arr(body.mask?.rows ?? body.maskRows, 500);
    const keep = int(body.mask?.keep ?? body.keep, 0);
    const blocks = arr(body.blocks, 500);
    const compactIn = isObj(body.compact) ? body.compact : null;
    const toolsIn = isObj(body.tools) ? body.tools : null;
    const versionsIn = arr(body.versions, 500);
    const warmIn = arr(body.warm, 500);
    const cacheInput = isObj(body.cacheKeyInput) ? body.cacheKeyInput : null;
    const prefixLength = hasPrefix ? (() => { this._count('M031'); return C.prefix(a, b); })() : null;
    const layoutOut = Array.isArray(body.blocks) ? (() => { this._count('M032'); return C.layout(blocks); })() : null;
    const maskOut = (Array.isArray(body.maskRows) || Array.isArray(body.mask?.rows)) ? (() => { this._count('M033'); return C.mask(maskRows, keep); })() : null;
    const packOut = (packRows.length || isObj(body.pack)) ? (() => { this._count('M034'); return C.pack(packRows, int(body.pack?.budget ?? body.budget, 0)); })() : null;
    const compactOut = compactIn ? (() => { this._count('M035'); return C.compact(compactIn.summary, compactIn.reads, compactIn.refresh, compactIn.savedPerRead); })() : null;
    const toolsOut = toolsIn ? (() => { this._count('M036'); return C.tools(arr(toolsIn.items, 500), arr(toolsIn.tags, 100)); })() : null;
    const versionsOut = versionsIn.length ? (() => { this._count('M037'); return C.versions(versionsIn); })() : null;
    const cacheKeyOut = cacheInput ? (() => { this._count('M038'); return C.cacheKey(cacheInput); })() : null;
    const warmOut = warmIn.length ? (() => { this._count('M040'); return C.warm(warmIn); })() : null;
    const claim = body.eligibleForReuse === true;
    return {
      ok: true, schema: 'nex.v6.contextPlan.v1', mode: this.mode,
      methods: {
        prefix_length: prefixLength, layout: layoutOut, masked_rows: maskOut, packed_ids: packOut,
        compact_wins: compactOut, tools: toolsOut, versions: versionsOut, cache_key: cacheKeyOut,
        delta: deltaOut, warm_best: warmOut,
      },
      eligible_for_reuse: null,
      eligible_for_reuse_source: 'not_trusted_from_caller; use trusted V5 /v1/context/evaluate evidence',
      client_eligibleForReuse_claim_ignored: claim,
      data_transfer_bytes: 0,
      plan_only: true, real_context_reuse_performed: false,
      selection_authority: 'router',
      real_provider_billing: 'UNKNOWN',
    };
  }

  /** M051–M060 tool output, isolated DOM/PC planning and passive filters (no real tab/clipboard/network). */
  toolsPlan(body = {}) {
    this.counters.tools_plans += 1;
    const lines = arr(body.lines, 5000).filter(x => typeof x === 'string');
    const diagRows = arr(body.diagnostics, 1000).filter(isObj);
    const testRows = arr(body.tests, 1000).filter(isObj);
    const obj = isObj(body.obj) ? body.obj : {};
    const keys = arr(body.keys, 200).filter(k => typeof k === 'string' && k.length <= 100);
    const chunkArr = arr(body.chunk?.array ?? body.array, 5000);
    const k = int(body.chunk?.k ?? body.k, 0);
    const nodes = arr(body.dom?.nodes ?? body.nodes, 1000).filter(isObj);
    const domArgs = isObj(body.dom) ? body.dom : {};
    const rects = arr(body.rect ?? body.rects, 500).filter(r => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite));
    const watchIn = isObj(body.watch) ? body.watch : null;
    const stableIn = isObj(body.stable) ? body.stable : null;
    const toolItems = arr(body.toolPlan?.items ?? body.items, 1000).filter(isObj);
    const toolMin = int(body.toolPlan?.min ?? body.min, 1);
    const sc = isObj(body.screenChange) ? body.screenChange : null;
    const changed = !!(sc && (sc.prevTab !== sc.nextTab || sc.prevRevision !== sc.nextRevision || (sc.prevDigest && sc.nextDigest && sc.prevDigest !== sc.nextDigest)));
    const domTarget = (() => { if (!nodes.length) return null; this._count('M056'); return T.dom(nodes, domArgs.tab ?? body.tab, domArgs.rev ?? body.rev, domArgs.role ?? body.role, domArgs.label ?? body.label); })();
    const rectOut = rects.length ? (() => { this._count('M057'); return T.rect(rects); })() : null;
    const watchOut = watchIn ? (() => { this._count('M058'); return T.watch(watchIn.prev, watchIn.next, watchIn.now, watchIn.deadline); })() : null;
    const stableOut = stableIn ? (() => { this._count('M059'); return T.stable(arr(stableIn.events, 500), stableIn.now, stableIn.quiet); })() : null;
    const collapsed = lines.length ? (() => { this._count('M051'); return T.collapse(lines); })() : null;
    const diagOut = diagRows.length ? (() => { this._count('M052'); return T.diagnostics(diagRows); })() : null;
    const testDigestOut = testRows.length ? (() => { this._count('M053'); return T.testDigest(testRows); })() : null;
    const projected = Object.keys(obj).length ? (() => { this._count('M054'); return T.project(obj, keys); })() : null;
    const chunkOut = Array.isArray(body.chunk?.array ?? body.array) ? (() => { this._count('M055'); return T.chunk(chunkArr, k); })() : null;
    const toolPlanOut = toolItems.length ? (() => { this._count('M060'); return T.toolPlan(toolItems, toolMin); })() : null;
    return {
      ok: true, schema: 'nex.v6.toolsPlan.v1', mode: this.mode,
      methods: {
        collapsed, diagnostics: diagOut, test_digest: testDigestOut, projected,
        chunk: chunkOut, dom_target: domTarget, rect: rectOut, watch: watchOut, stable: stableOut, tool_plan: toolPlanOut,
      },
      dom_binding: { tab: domArgs.tab ?? body.tab ?? null, rev: domArgs.rev ?? body.rev ?? null, role: domArgs.role ?? body.role ?? null, target: domTarget, page_revision_bound: domTarget !== null },
      screen_change: {
        changed,
        cancel_old_action: !!(changed && sc.pendingActionId),
        cancelled_action_id: changed && sc.pendingActionId ? String(sc.pendingActionId).slice(0, 80) : null,
        reason: changed ? 'screen_changed_cancel_old' : 'no_change',
        prev_revision: sc?.prevRevision ?? null, next_revision: sc?.nextRevision ?? null,
      },
      passive_filters: {
        applied: ['collapse', 'diagnostics', 'test_digest', 'project', 'chunk', 'tool_plan'],
        preserves_failures: testDigestOut ? testDigestOut.other.length >= testRows.filter(x => x.ok !== true).length : true,
        real_dom_or_clipboard_used: false, external_network_used: false,
      },
      plan_only: true, real_browser_used: false, external_network_used: false,
      input_trust: 'caller_supplied_plan_inputs; output never proves a live tab/clipboard/browser action',
    };
  }

  /** M061–M070 workflow/recovery planning called by the real endpoint and V6 gate helpers. */
  workflowPlan(body = {}) {
    this.counters.workflow_plans += 1;
    const jobs = arr(body.jobs, 500).filter(isObj).map(j => ({
      id: j.id, scope: j.scope, digest: j.digest, readOnly: j.readOnly === true, needs: arr(j.needs, 50), files: arr(j.files, 50),
    }));
    const done = arr(body.done, 500);
    const deleted = arr(body.deleted, 500);
    const events = arr(body.events, 200);
    const points = arr(body.points, 500).filter(isObj);
    const visited = arr(body.visited, 500);
    const workers = arr(body.workers, 200).filter(isObj).map(w => ({ id: w.id, files: arr(w.files, 200) }));
    const coalesced = jobs.length ? (() => { this._count('M061'); return W.coalesce(jobs); })() : null;
    const ready = jobs.length ? (() => { this._count('M062'); return W.ready(jobs, done, int(body.limit, 1)); })() : null;
    const pruned = jobs.length ? (() => { this._count('M063'); return W.prune(jobs, deleted); })() : null;
    const loop = Array.isArray(body.events) ? (() => { this._count('M064'); return W.loop(events, int(body.loopMax, 6)); })() : null;
    const checkpoint = points.length ? (() => { this._count('M065'); return W.checkpoint(points, body.scope, int(body.rev, 0)); })() : null;
    const recovered = typeof body.state === 'string' ? (() => { this._count('M066'); return W.recover(body.state, body.reason, int(body.hops, 0)); })() : null;
    const backedge = (visited.length || body.next !== undefined) ? (() => { this._count('M067'); return W.backedge(visited, body.next, int(body.hops, 0), int(body.maxHops, 1)); })() : null;
    const cancelled = typeof body.cancelState === 'string' ? (() => { this._count('M068'); return W.cancel(body.cancelState); })() : null;
    const timeoutMs = [body.now, body.deadline, body.verifyMs, body.limitMs].every(Number.isFinite) ? (() => { this._count('M069'); return W.timeout(body.now, body.deadline, body.verifyMs, body.limitMs); })() : null;
    const merged = workers.length ? (() => { this._count('M070'); return W.mergeWorkers(workers); })() : null;
    return {
      ok: true, schema: 'nex.v6.workflowPlan.v1', mode: this.mode,
      methods: {
        coalesced, ready, pruned, loop, checkpoint, recovered, backedge, cancelled, timeout_ms: timeoutMs, merged_workers: merged,
      },
      plan_only: true,
      spending_authorized: false, api_budget_authority: 'router', external_network_used: false,
    };
  }

  /** Real runner session measurement block; never confuses synthetic/caller data with session data. */
  _sessionMetrics(now) {
    const runner = this.runner;
    const rm = runner && isObj(runner.metrics) ? runner.metrics : {};
    let snap = null;
    try { snap = runner && typeof runner.metricsSnapshot === 'function' ? runner.metricsSnapshot() : null; } catch { snap = null; }
    const ft = arr(rm.firstTokenSamples, 1000).map(x => x.ms).filter(Number.isFinite);
    const sv = arr(rm.serviceSamples, 1000).map(x => x.ms).filter(Number.isFinite);
    const qw = arr(rm.queueWaitSamples, 1000).map(x => x.ms).filter(Number.isFinite);
    const elapsedMs = snap ? num(snap.uptime_ms, 0) : Math.max(0, now - (runner?.startedAt || now));
    const recent = Array.isArray(runner?.recentTasks) ? runner.recentTasks.slice(-50) : [];
    const okTasks = recent.filter(t => t.ok === true);
    const uniqueOk = [...new Set(okTasks.map(t => t.taskId))];
    const events = this.requestEvents.slice(-1000);
    const windowMs = elapsedMs;
    const perHour = windowMs >= 3600000 && uniqueOk.length ? (() => { this._count('M082'); return M.perHour(uniqueOk, windowMs); })() : null;
    const firstP95 = ft.length ? (() => { this._count('M081'); return M.quantile(ft, 0.95); })() : null;
    const serviceP95 = sv.length ? (() => { this._count('M081'); return M.quantile(sv, 0.95); })() : null;
    const queueP95 = qw.length ? (() => { this._count('M081'); return M.quantile(qw, 0.95); })() : null;
    const coverage = events.length ? (() => { this._count('M083'); return M.coverage(events); })() : null;
    this._count('M085');
    const savings = M.savings(null, null, false);
    const realRows = recent.map(t => ({ ok: t.ok === true, cost: null }));
    const residual = realRows.length ? (() => { this._count('M086'); return M.residual(realRows); })() : null;
    this._count('M090');
    const gateInput = {
      criticalLoss: 0, duplicate: 0, unauthorized: 0, billed: false,
      n: uniqueOk.length, lower: null, speed: null, p95: null, saving: null,
    };
    const gate = M.gate(gateInput);
    return {
      source: 'runner_session_counters_and_real_task_events',
      evidence_class: 'REAL_LOCAL_SESSION_OBSERVATION_NOT_REAL_PROVIDER_BILLING',
      samples: { first_token: ft.length, service: sv.length, queue_wait: qw.length, recent_tasks: recent.length, request_events: events.length },
      elapsed_ms: elapsedMs,
      methods: {
        first_token_p95_ms: firstP95, service_p95_ms: serviceP95, queue_p95_ms: queueP95,
        per_hour: perHour,
        coverage, cache_share: null, savings, residual,
        pairs: null, ablation: null, opportunity: null, gate,
      },
      unique_ok_jobs: uniqueOk.length,
      hourly_capacity: 'UNKNOWN',
      hourly_capacity_note: windowMs >= 3600000
        ? 'observed session rate only; not product capacity or billing evidence'
        : 'session window below 1 hour: small latency sample is NOT extrapolated to hourly real capacity',
      no_extrapolation_from_small_sample: windowMs < 3600000,
      coverage_basis: 'request_correlation_headers_observation_not_billing',
      cache_share_note: 'NEX has no real provider cache-token accounting; null, never synthetic in session block',
      savings_note: 'no real provider billing evidence; savings is null and no ratio is published',
      residual_note: 'real task costs not billed/known; residual stays null, never zero from missing costs',
      gate_note: 'session gate is inconclusive without real billed/paired/acceptance evidence',
      route_via_router_requests: this.counters.via_router_requests,
      route_outside_router_requests: this.counters.outside_router_requests,
    };
  }

  /** M081–M090 report: real session block + clearly separated caller-supplied modeled block. */
  metricsReport(body = {}) {
    this.counters.metrics_reports += 1;
    const now = this._nowMs();
    const session = this._sessionMetrics(now);
    const hasModeled = ['first_token_samples', 'service_samples', 'queue_wait_samples', 'elapsedMs', 'acceptedIds', 'events', 'cache', 'savings', 'rows', 'pair', 'pairA', 'pairB', 'ablation', 'opportunity', 'gate']
      .some(k => Object.prototype.hasOwnProperty.call(body, k));
    let modeled = null;
    let methods = session.methods;
    if (hasModeled) {
      const firstTokens = arr(body.first_token_samples, 1000).filter(Number.isFinite);
      const services = arr(body.service_samples, 1000).filter(Number.isFinite);
      const queueWaits = arr(body.queue_wait_samples, 1000).filter(Number.isFinite);
      const elapsedMs = num(body.elapsedMs, null);
      const acceptedIds = arr(body.acceptedIds, 1000).filter(x => typeof x === 'string');
      const events = arr(body.events, 1000).filter(isObj).map(e => ({ viaRouter: e.viaRouter === true }));
      const cache = isObj(body.cache) ? body.cache : null;
      const rows = arr(body.rows, 1000);
      const pairA = arr(body.pair?.a ?? body.pairA, 500);
      const pairB = arr(body.pair?.b ?? body.pairB, 500);
      const ablationIn = isObj(body.ablation) ? body.ablation : null;
      const opp = isObj(body.opportunity) ? body.opportunity : null;
      const gateIn = isObj(body.gate) ? body.gate : null;
      const perHourOut = elapsedMs !== null ? (() => { this._count('M082'); return M.perHour(acceptedIds, elapsedMs); })() : null;
      const coverageOut = Array.isArray(body.events) ? (() => { this._count('M083'); return M.coverage(events); })() : null;
      const cacheShareOut = cache ? (() => { this._count('M084'); return M.cacheShare(cache.read, cache.total); })() : null;
      // Client `billed`/`comparable` flags are never trusted as evidence.
      this._count('M085');
      const savingsOut = M.savings(null, null, false);
      const residualOut = Array.isArray(body.rows) && rows.length ? (() => { this._count('M086'); return M.residual(rows); })() : null;
      const pairsOut = (Array.isArray(body.pair?.a ?? body.pairA) && Array.isArray(body.pair?.b ?? body.pairB)) ? (() => { this._count('M087'); return M.pair(pairA, pairB).length; })() : null;
      const ablationOut = ablationIn ? (() => { this._count('M088'); return M.ablation(ablationIn.full, arr(ablationIn.removed, 500)); })() : null;
      const opportunityOut = opp ? (() => { this._count('M089'); return M.opportunity(opp.n, opp.waste, opp.validation, opp.maintenance, opp.recovery); })() : null;
      let gateOut = null;
      if (gateIn) {
        this._count('M090');
        gateOut = M.gate({ ...gateIn, billed: false });
      }
      const firstP95Model = firstTokens.length ? (() => { this._count('M081'); return M.quantile(firstTokens, 0.95); })() : null;
      const serviceP95Model = services.length ? (() => { this._count('M081'); return M.quantile(services, 0.95); })() : null;
      const queueP95Model = queueWaits.length ? (() => { this._count('M081'); return M.quantile(queueWaits, 0.95); })() : null;
      const modeledMethods = {
        first_token_p95_ms: firstP95Model, service_p95_ms: serviceP95Model, queue_p95_ms: queueP95Model,
        per_hour: perHourOut, coverage: coverageOut, cache_share: cacheShareOut, savings: savingsOut,
        residual: residualOut, pairs: pairsOut, ablation: ablationOut, opportunity: opportunityOut, gate: gateOut,
      };
      modeled = {
        source: 'caller_supplied_modeled_inputs', evidence_class: 'SYNTHETIC_OR_OFFLINE_CALCULATION_NOT_REAL_BILLING',
        methods: modeledMethods,
        client_claims_ignored: {
          billed_flag_ignored: gateIn?.billed === true || body.savings?.billed === true || body.savings?.comparable === true,
          savings_ratio_withheld: true, real_gate_evidence: false,
          note: 'billed/comparable claims from a request body cannot make modeled gate a real candidate or produce a real savings ratio.',
        },
      };
      methods = { ...modeledMethods };
    }
    return {
      ok: true, schema: 'nex.v6.metricsReport.v1', mode: this.mode,
      evidence_classes: {
        session: 'REAL_LOCAL_SESSION_COUNTERS_SEPARATE_FROM_MODELED',
        modeled: modeled ? modeled.evidence_class : 'NONE_PROVIDED',
      },
      session,
      modeled,
      methods,
      methods_evidence_class: modeled ? 'CALLER_SUPPLIED_SYNTHETIC_NOT_REAL_BILLING' : 'REAL_LOCAL_SESSION_COUNTERS',
      runtime: {
        uptime_ms: session.elapsed_ms,
        tasks: this.runner?.status ? (() => { try { return this.runner.status().metrics?.tasks || null; } catch { return null; } })() : null,
        source: this.runner ? 'real_nex_runner_session' : 'no_runner_attached',
      },
      billing: {
        real_provider_billing: 'UNKNOWN', real_token_usage: null, real_cost_usd: 'UNKNOWN',
        real_go_quota: 'UNKNOWN', real_savings: 'UNKNOWN', savings_ratio_published: null,
        billed_flag_supplied: body.gate?.billed === true || body.savings?.billed === true,
        billed_claim_trusted: false,
        note: 'Unmeasured provider billing is never converted to zero, gate candidate or savings ratio.',
      },
      real_billing_evidence: false,
      model_calls: 0,
      external_network_used: false,
    };
  }

  /** V6 nexHook (REQUEST_ROUTER_REVIEW) evaluation; never authorizes spending. */
  hookEvaluate(body = {}) {
    this.counters.hook_evaluations += 1;
    const result = evaluateNexHook(body.facts, body.trace);
    this.counters.hook_actions[result.action] = (this.counters.hook_actions[result.action] || 0) + 1;
    return {
      ok: true, schema: 'nex.v6.hookEvaluate.v1', mode: this.mode, ...result,
      policy: NEX_HOOK_POLICY,
      facts_source: 'request_body_untrusted_for_authority',
      facts_trusted_for_spending: false,
      helper_decisions_preserved: IDs,
      spending_authorized: false,
      api_budget_authority: 'router',
      nex_allocates_api_budget: false,
      provider_calls: 0,
    };
  }

  /** Strict request identity from trusted task registry; never truncates or invents IDs. */
  resolveIdentity(req) {
    const h = req?.headers || {};
    const v6Task = h['x-nex-v6-task-id'];
    const v5Task = h['x-nex-task-id'];
    const rawTask = v6Task !== undefined ? v6Task : v5Task;
    const rawRev = h['x-nex-task-revision'];
    const rawSub = h['x-nex-subwork-id'];
    const provided = rawTask !== undefined || rawRev !== undefined || rawSub !== undefined;
    const invalid = (code, status = 400) => ({
      provided, valid: false, code, status, task_id: null, task: null, subwork_id: null, requested_revision: undefined, sub: null,
      reason_code: code, registry_source: null,
    });
    if (v6Task !== undefined && v5Task !== undefined && v6Task !== v5Task) return invalid('conflicting_task_id_headers');
    if (rawTask !== undefined && (typeof rawTask !== 'string' || !ID_RE.test(rawTask))) return invalid('invalid_task_id');
    if (rawRev !== undefined && (typeof rawRev !== 'string' || !/^[1-9][0-9]{0,8}$/.test(rawRev))) return invalid('invalid_task_revision');
    if (rawSub !== undefined && (typeof rawSub !== 'string' || !ID_RE.test(rawSub))) return invalid('invalid_subwork_id');
    const taskId = rawTask !== undefined ? rawTask : null;
    const requestedRevision = rawRev !== undefined ? Number(rawRev) : undefined;
    const subworkId = rawSub !== undefined ? rawSub : null;
    if (!taskId) {
      // Revision/subwork without a task id is malformed identity, never anonymous.
      if (rawRev !== undefined || rawSub !== undefined) return invalid('task_id_required_for_revision_or_subwork');
      return { provided: false, valid: true, task_id: null, task: null, subwork_id: null, requested_revision: undefined, sub: null, registry_source: null };
    }
    const task = this.v5?.taskRegistry ? this.v5.taskRegistry.getTask(taskId) : null;
    if (!task) {
      return { provided: true, valid: false, code: 'task_not_registered', status: 403, reason_code: 'task_not_registered', task_id: taskId, task: null, subwork_id: subworkId, requested_revision: requestedRevision, sub: null, registry_source: 'task_registry_not_found' };
    }
    let sub = null;
    if (subworkId !== null) {
      sub = Array.isArray(task.subwork) ? task.subwork.find(s => s.subwork_id === subworkId) : null;
      if (!sub) return { provided: true, valid: false, code: 'subwork_not_registered', status: 403, reason_code: 'subwork_not_registered', task_id: taskId, task, subwork_id: subworkId, requested_revision: requestedRevision, sub: null, registry_source: 'task_registry' };
    }
    return { provided: true, valid: true, task_id: taskId, task, subwork_id: subworkId, requested_revision: requestedRevision, sub, registry_source: 'task_registry' };
  }

  /** Evaluate task identity/state using trusted facts only (no fabricated environment/quota). */
  _evaluateTask(identity) {
    const task = identity.task;
    if (!identity.provided) {
      const local = decideLocalCall({}, { now: () => this._nowMs() });
      return { decision: local.decision, reason_code: local.reason_code, continue_condition: local.continue_condition, local, dispatch_state: 'anonymous_no_registered_task', recovered: 'not_sent', status: null, checkpoint: null };
    }
    if (!identity.valid) {
      const decision = 'BLOCK';
      const mappedStatus = identity.code === 'task_not_registered' || identity.code === 'subwork_not_registered' ? 403 : 400;
      return { decision, reason_code: identity.reason_code || identity.code, continue_condition: 'provide_valid_registered_task_identity', local: null, dispatch_state: 'unverified', recovered: 'unverified', status: mappedStatus, checkpoint: null, identity_error: identity.code };
    }
    const sub = identity.sub;
    const requestedRevision = identity.requested_revision !== undefined ? identity.requested_revision : task.revision;
    // Future revision beyond registry revision is not valid; stale revision goes through decideLocalCall.
    if (requestedRevision > task.revision) {
      return { decision: 'BLOCK', reason_code: 'task_revision_ahead_of_registry', continue_condition: 'register_updated_task_revision_or_use_current_revision', local: null, dispatch_state: sub?.dispatch_state ?? 'not_sent', recovered: 'not_sent', status: 409, checkpoint: task.checkpoint ?? null };
    }
    if (sub && !DISPATCH_STATES.has(sub.dispatch_state)) {
      return { decision: 'BLOCK', reason_code: 'unknown_dispatch_state', continue_condition: 'reconcile_task_dispatch_state', local: null, dispatch_state: String(sub.dispatch_state || 'unknown'), recovered: 'reconcile', status: 409, checkpoint: sub.checkpoint ?? null };
    }
    let state;
    if (sub) state = sub.dispatch_state;
    else if (task.status === 'done') state = 'accepted';
    else state = 'not_sent';
    const sendUncertain = !!(sub && (sub.send_uncertain === true || sub.dispatch_state === 'in_flight' || sub.dispatch_state === 'uncertain'));
    const scopeDone = task.status === 'done' || (sub && (sub.status === 'done' || sub.dispatch_state === 'confirmed'));
    const facts = {
      task: {
        task_id: task.task_id, revision: task.revision, requested_revision: requestedRevision,
        status: task.status, subwork_id: identity.subwork_id, dispatch_state: state,
        send_uncertain: sendUncertain, checkpoint: task.checkpoint,
      },
    };
    if (scopeDone) facts.scope = { done: true, decision: 'DONE', backlog: [] };
    const local = decideLocalCall(facts, { now: () => this._nowMs() });
    let recovered = 'not_sent';
    if (state !== 'not_sent') { this._count('M066'); recovered = W.recover(state, 'none', 0); }
    let decision = local.decision;
    let reason = local.reason_code;
    let continueCond = local.continue_condition;
    if (decision === 'DISPATCH' && state !== 'not_sent' && state !== 'failed_before_send') {
      // Confirmed/done/already accepted cannot dispatch again; uncertain/in_flight reconcile.
      // failed_before_send is verified pre-send, so a new outer request may dispatch safely.
      if (state === 'accepted' || state === 'confirmed' || scopeDone) { decision = 'DONE'; reason = 'dispatch_state_already_completed'; continueCond = 'no_new_work_started_extra_ideas_in_backlog'; }
      else if (recovered === 'reconcile') { decision = 'RECONCILE'; reason = 'dispatch_state_requires_reconcile'; continueCond = 'reconcile_send_state_before_any_new_dispatch'; }
      else if (recovered === 'done') { decision = 'DONE'; reason = 'dispatch_state_done'; continueCond = 'no_new_work_started_extra_ideas_in_backlog'; }
      else if (recovered === 'seek_alternative') { decision = 'WAIT'; reason = 'not_sent_quota_recovery_requires_router_review'; continueCond = 'request_router_review_no_direct_paid_fallback'; }
    }
    return {
      decision, reason_code: reason, continue_condition: continueCond, local,
      dispatch_state: state, recovered, scope_done: scopeDone, checkpoint: sub?.checkpoint ?? task.checkpoint ?? null,
    };
  }

  /** Read-only live quota probe for the requested model; never selects a provider or reserves. */
  quotaProbe(requestedModel) {
    const base = {
      verified: false, selected_provider: null, requested_provider: null, requested_model: typeof requestedModel === 'string' ? requestedModel.slice(0, 120) : null,
      eligible: null, probe_ready: false, state: null, reason: null, reset_knowledge: null, retry_at_ms: null, fresh: null,
      basis: 'runner_shared_quota_authority_read_only', quota_reservation_created: false,
    };
    if (typeof requestedModel !== 'string' || !requestedModel.trim()) return { ...base, reason: 'model_not_supplied' };
    if (!this.runner || typeof this.runner.quotaView !== 'function') return { ...base, reason: 'quota_runner_unavailable' };
    let found = null;
    try { found = this.runner.quotaView(requestedModel); } catch { found = null; }
    if (!found || !isObj(found.view)) return { ...base, reason: 'requested_model_not_resolvable_in_quota_authority' };
    this.counters.quota_authority_checks += 1;
    const view = found.view;
    const now = this._nowMs();
    const updatedMs = Date.parse(String(view.updated_at || view.checked_at || ''));
    let fresh = null;
    if (Number.isFinite(updatedMs)) { this._count('M020'); fresh = Q.fresh(updatedMs, now, Math.max(60000, Number(this.config.v6QuotaFreshMs) || 300000), Math.max(0, Number(this.config.maxClockSkewMs) || 300000)); }
    let retryAtOut = null;
    if (Number.isFinite(view.retry_after_seconds) && view.retry_after_seconds >= 0) { this._count('M011'); retryAtOut = Q.retryAt(String(Math.floor(view.retry_after_seconds)), now); }
    let reset = buildResetKnowledge({}, { nowMs: now });
    if (RESET_STATES.has(view.state) && (view.reset_at || view.next_eligible_at || Number.isFinite(view.retry_after_seconds))) {
      const extra = {};
      if (view.reset_at) extra.reset_at = view.reset_at;
      if (view.next_eligible_at) extra.next_eligible_at = view.next_eligible_at;
      if (Number.isFinite(view.retry_after_seconds)) extra.retryAfterSeconds = view.retry_after_seconds;
      const r = buildResetKnowledge({ providerResponse: { status: view.last_error_code === 'http_429' ? 429 : null, message: '', extra, evidence: view.evidence, observed_at_ms: now } }, { nowMs: now, maxSkewMs: Number(this.config.maxClockSkewMs) || 300000 });
      if (r.source === 'provider_response' && r.known) reset = r;
      else reset = { ...r, trustworthy: false };
    }
    return {
      ...base, verified: true, requested_provider: found.provider,
      eligible: view.eligible === true, probe_ready: view.probe_ready === true,
      selectable: view.selectable === true, state: view.state || 'UNKNOWN', reason: view.reason || null,
      quota_group: view.quota_group || null, authority_scope: view.authority_scope || null,
      authority_uncertain: view.authority_uncertain === true, fresh,
      reset_knowledge: reset, retry_at_ms: retryAtOut,
      updated_at: view.updated_at || null,
      note: 'requested-model eligibility probe only; provider is NOT selected until selectQuotaRoute + authoritative reserve.',
    };
  }

  /** V6 pre-dispatch gate for /v1/chat/completions (only called when mode != off). */
  preDispatchChat(req, body) {
    if (this.mode === 'off') return { allow: true, mode: 'off', enabled: false };
    const now = this._nowMs();
    const h = req?.headers || {};
    const excluded = this.mode === 'isolated' ? 'v6_not_blocked' : 'blocked_only_in_isolated_mode';
    const identity = this.resolveIdentity(req);
    const taskEval = this._evaluateTask(identity);
    const quota = this.quotaProbe(body?.model);
    const ignoredClaims = collectIgnoredClientClaims(body && typeof body === 'object' ? body : {});
    const viaRouter = viaRouterHeaders(h);
    // Real request event for session coverage (no prompt content).
    this.requestEvents.push({ at_ms: now, viaRouter, task_identity_present: identity.provided === true, requested_provider: quota.requested_provider, decision: taskEval.decision });
    if (this.requestEvents.length > 1000) this.requestEvents.splice(0, this.requestEvents.length - 1000);
    if (viaRouter) this.counters.via_router_requests += 1; else this.counters.outside_router_requests += 1;
    const environment = { verified: false, allowed: null, source: 'no_trusted_environment_snapshot_for_chat_request' };
    const target = identity.provided && identity.valid && identity.task
      ? { verified: true, target_kind: 'task_subwork_scope_from_registry', task_id: identity.task_id, revision: identity.task.revision, subwork_id: identity.subwork_id, subwork_revision: identity.sub?.revision ?? null, scope: identity.sub?.scope ?? null, dispatch_state: taskEval.dispatch_state, page_tab_revision_verified: false, page_tab_note: 'chat request carries no trusted tab/page-revision snapshot; extension-owned, not fabricated by V6' }
      : { verified: false, reason: identity.provided ? (identity.code || identity.reason_code) : 'no_task_identity_header', page_tab_revision_verified: false };
    const observation = {
      mode: this.mode, decision: taskEval.decision, task_decision: taskEval.decision, reason_code: taskEval.reason_code,
      recovered: taskEval.recovered, dispatch_state: taskEval.dispatch_state,
      task_identity: identity.provided
        ? { provided: true, valid: identity.valid === true, task_id: identity.task_id, subwork_id: identity.subwork_id, requested_revision: identity.requested_revision ?? null, registry_source: identity.registry_source, error: identity.valid ? null : identity.code }
        : { provided: false, valid: null, task_id: null, subwork_id: null, registry_source: null },
      environment, target,
      quota: { ...quota, decision: quota.verified ? (quota.eligible ? 'REQUESTED_MODEL_ELIGIBLE_NOT_SELECTED' : (quota.probe_ready ? 'PROBE_CANDIDATE_NOT_SELECTED' : 'REQUESTED_MODEL_NOT_ELIGIBLE')) : 'UNVERIFIED' },
      selected_provider: null, provider_selected: false,
      spending_authorized: false, api_budget_authority: 'router', provider_calls: 0,
      client_claims_ignored: ignoredClaims,
      continue_condition: taskEval.continue_condition,
      pre_dispatch_scope_excluded: excluded,
    };
    if (this.mode === 'observe') {
      this.counters.chat_observations += 1;
      this.lastObservation = observation;
      return { allow: true, mode: 'observe', enabled: true, observation, headers: { 'X-NEX-V6-Mode': 'observe', 'X-NEX-V6-Objective': taskEval.decision } };
    }
    // isolated mode: block invalid/unregistered identity + non-DISPATCH task states before dispatch.
    this.counters.chat_isolated_evaluations += 1;
    if (taskEval.decision === 'DISPATCH') {
      this.counters.chat_observations += 1;
      this.lastObservation = observation;
      return { allow: true, mode: 'isolated', enabled: true, observation, headers: { 'X-NEX-V6-Mode': 'isolated', 'X-NEX-V6-Objective': 'DISPATCH' } };
    }
    this.counters.chat_blocked += 1;
    if (identity.provided && !identity.valid) this.counters.identity_rejections += 1;
    this.lastObservation = observation;
    this.lastDecision = { ...observation };
    const decision = taskEval.decision;
    const isIdentityInvalid = identity.provided && !identity.valid;
    const identityMalformed = isIdentityInvalid && !['task_not_registered', 'subwork_not_registered'].includes(identity.code);
    const statusMap = { SUPERSEDED: 409, RECONCILE: 409, DONE: 409, BLOCK: identifyStatus(taskEval.status, identityMalformed), WAIT: 503, LOCAL: 409, REUSE: 409 };
    const status = statusMap[decision] || 409;
    const code = isIdentityInvalid
      ? (identityMalformed ? 'v6_identity_invalid' : 'v6_decision_block')
      : `v6_decision_${String(decision).toLowerCase()}`;
    return {
      allow: false, mode: 'isolated', enabled: true, status,
      headers: { 'X-NEX-V6-Mode': 'isolated', 'X-NEX-V6-Objective': decision },
      body: {
        error: {
          code, type: isIdentityInvalid && identityMalformed ? 'v6_identity_invalid' : 'v6_decision_gate',
          message: `V6 isolated gate ${decision}: ${taskEval.reason_code}`,
          meta: {
            v6_mode: 'isolated', decision, reason_code: taskEval.reason_code,
            continue_condition: taskEval.continue_condition, checkpoint: taskEval.checkpoint ?? null,
            automatic_resend_allowed: false, sent: false, spending_authorized: false, api_budget_authority: 'router',
            client_claims_ignored: ignoredClaims, identity_error: identity.valid ? null : identity.code || null,
            task_identity_validated: identity.valid === true, dispatch_state: taskEval.dispatch_state,
          },
        },
      },
    };
  }

  /** Verify the actual provider selected by selectQuotaRoute (read-only; observe records only). */
  verifyProviderSelection(payload = {}) {
    if (this.mode === 'off') return { allow: true, checked: false, mode: 'off' };
    this.counters.provider_selection_checks += 1;
    const provider = typeof payload.provider === 'string' ? payload.provider : null;
    const route = isObj(payload.route) ? payload.route : {};
    const now = this._nowMs();
    let view = null;
    try { view = provider && this.runner?.providerQuotaView ? this.runner.providerQuotaView(provider) : null; } catch { view = null; }
    this.counters.quota_authority_checks += 1;
    const selectedProbe = route.selected_probe === true || route.selectedProbe === true;
    const quotaOk = !!(view && (view.eligible === true || (selectedProbe && view.probe_ready === true)));
    const routeOk = route.selected_provider === provider;
    const ok = !!provider && quotaOk && routeOk;
    let fresh = null;
    const updatedMs = Date.parse(String(view?.updated_at || view?.checked_at || ''));
    if (Number.isFinite(updatedMs)) { this._count('M020'); fresh = Q.fresh(updatedMs, now, Math.max(60000, Number(this.config.v6QuotaFreshMs) || 300000), Math.max(0, Number(this.config.maxClockSkewMs) || 300000)); }
    const record = {
      at_ms: now, mode: this.mode, provider, route_selected_provider: route.selected_provider ?? null,
      selected_probe: selectedProbe, route_ok: routeOk, quota_state: view?.state ?? null,
      quota_eligible: view?.eligible === true, probe_ready: view?.probe_ready === true,
      fresh, verified: ok, allow: this.mode === 'observe' ? true : ok,
      basis: 'runner.selectQuotaRoute result intersected with live runner.providerQuotaView; no reservation here',
    };
    this.lastSelection = record;
    if (this.mode === 'observe') return { allow: true, checked: true, verified: ok, record };
    if (!ok) {
      this.counters.selection_blocked += 1;
      return { allow: false, checked: true, verified: false, status: 503, code: 'v6_selection_not_eligible', message: 'selected provider is not eligible in live quota authority', meta: record };
    }
    return { allow: true, checked: true, verified: true, record };
  }

  /** Immediate pre-dispatch check right before lower-layer authoritative reserve/send. */
  verifyBeforeDispatch(payload = {}) {
    if (this.mode === 'off') return { allow: true, checked: false, mode: 'off' };
    this.counters.pre_dispatch_verifications += 1;
    const now = this._nowMs();
    const provider = typeof payload.provider === 'string' ? payload.provider : null;
    const req = payload.req || null;
    const identity = req ? this.resolveIdentity(req) : { provided: false, valid: true };
    const taskEval = req ? this._evaluateTask(identity) : { decision: 'DISPATCH', reason_code: 'no_request_context' };
    let view = null;
    try { view = provider && this.runner?.providerQuotaView ? this.runner.providerQuotaView(provider) : null; } catch { view = null; }
    this.counters.quota_authority_checks += 1;
    const probeSelected = payload.route?.selected_probe === true || payload.route?.selectedProbe === true;
    const quotaOk = !!(view && (view.eligible === true || (probeSelected && view.probe_ready === true)));
    const ok = taskEval.decision === 'DISPATCH' && quotaOk;
    const record = {
      at_ms: now, mode: this.mode, provider, task_id: identity.task_id || null,
      task_decision: taskEval.decision, task_reason: taskEval.reason_code,
      quota_state: view?.state ?? null, quota_eligible: view?.eligible === true,
      probe_selected: probeSelected, probe_ready: view?.probe_ready === true,
      verified: ok, allow: this.mode === 'observe' ? true : ok,
      basis: 'fresh task registry + providerQuotaView checks immediately before lower-layer quotaManager.reserve (no V6 reservation)',
    };
    this.lastPreDispatch = record;
    if (this.mode === 'observe') return { allow: true, checked: true, verified: ok, record };
    if (!ok) {
      this.counters.pre_dispatch_blocks += 1;
      const taskBlocked = taskEval.decision !== 'DISPATCH';
      return {
        allow: false, checked: true, verified: false, record,
        status: taskBlocked ? (identity.provided && !identity.valid && !['task_not_registered', 'subwork_not_registered'].includes(identity.code) ? 400 : (['SUPERSEDED', 'RECONCILE', 'DONE'].includes(taskEval.decision) ? 409 : 403)) : 503,
        code: taskBlocked ? `v6_decision_${String(taskEval.decision).toLowerCase()}` : 'v6_provider_not_eligible',
        message: taskBlocked ? `V6 immediate pre-dispatch gate ${taskEval.decision}: ${taskEval.reason_code}` : 'provider is not eligible immediately before dispatch',
        meta: { decision: taskEval.decision, reason_code: taskEval.reason_code, sent: false, automatic_resend_allowed: false, spending_authorized: false, provider, quota_state: view?.state ?? null },
      };
    }
    return { allow: true, checked: true, verified: true, record };
  }
}

function identifyStatus(mapped, identityMalformed) {
  if (identityMalformed) return 400;
  return Number.isInteger(mapped) ? mapped : 403;
}

export default V6Runtime;
