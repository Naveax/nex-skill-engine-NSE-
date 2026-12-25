/**
 * V5 — closable, local, bounded, LLM-free pre-call decision step (00 "Yerel çağrı kararı").
 *
 * Produces and consumes exactly: LOCAL, REUSE, DISPATCH, WAIT, RECONCILE, SUPERSEDED, BLOCK, DONE.
 * Facts must come from trusted local runtime context (task registry, environment precheck, scope,
 * quota knowledge, failure memory, verified local evidence). Client-supplied price/permission/
 * acceptance/route claims alone never grant anything. NEX never grants API budget/paid routes;
 * economic authority stays with Router. No prompt/body content is logged or returned.
 */
import crypto from 'node:crypto';

export const LOCAL_DECISION_SCHEMA = 'nex.localDecision.v1';
export const LOCAL_DECISIONS = Object.freeze(['LOCAL', 'REUSE', 'DISPATCH', 'WAIT', 'RECONCILE', 'SUPERSEDED', 'BLOCK', 'DONE']);
const DECISION_SET = new Set(LOCAL_DECISIONS);
const IGNORED_CLIENT_CLAIM_KEYS = ['price', 'cost', 'budget', 'authorized', 'authorization', 'permission', 'admin', 'accepted', 'route', 'paid', 'allowPaid', 'allow_paid', 'force', 'model_route', 'credentials', 'secret', 'override'];

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

export function collectIgnoredClientClaims(input = {}) {
  const ignored = [];
  for (const k of IGNORED_CLIENT_CLAIM_KEYS) if (Object.prototype.hasOwnProperty.call(input, k)) ignored.push(k);
  if (isObj(input.client_claims)) for (const k of Object.keys(input.client_claims)) ignored.push(`client_claims.${k}`);
  if (isObj(input.claims)) for (const k of Object.keys(input.claims)) ignored.push(`claims.${k}`);
  return [...new Set(ignored)];
}

const TRUSTED_EVIDENCE_SOURCES = new Set(['local_check', 'verifier', 'test', 'independent_check', 'runtime', 'local_evidence']);
function verifiedEvidence(obj) {
  return !!(isObj(obj) && obj.verified === true && obj.source !== 'client' && obj.source !== 'model' && obj.source !== 'browser'
    && TRUSTED_EVIDENCE_SOURCES.has(String(obj.source || '').toLowerCase()));
}

export function decideLocalCall(input = {}, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const maxDecisionMs = Math.max(1, Math.min(1000, Number(opts.maxDecisionMs) || 25));
  const startedAt = Number(now());
  const ignoredClaims = collectIgnoredClientClaims(input);
  const finish = (decision, reasonCode, extra = {}) => {
    const elapsed = Math.max(0, Math.max(0, Number(now()) - startedAt));
    const base = {
      schema: LOCAL_DECISION_SCHEMA,
      decision,
      reason_code: reasonCode,
      continue_condition: extra.continue_condition || 'none',
      local_only: true,
      model_calls_by_decision: 0,
      provider_calls: 0,
      api_budget_authority: 'router',
      nex_grants_paid_route: false,
      client_claims_ignored: ignoredClaims,
      elapsed_ms: elapsed,
      decision_time_budget_ms: maxDecisionMs,
      ...extra,
    };
    if (elapsed > maxDecisionMs) {
      return {
        ...base, decision: 'BLOCK', reason_code: 'decision_time_budget_exceeded', continue_condition: 'retry_after_local_decision_is_fast',
        original_decision: decision, fail_closed: true,
      };
    }
    return base;
  };

  const task = isObj(input.task) ? input.task : null;
  // 1) Revision + stale/superseded gate.
  if (task) {
    if (task.status === 'superseded') {
      return finish('SUPERSEDED', 'task_superseded', {
        task_id: task.task_id ?? null, revision: task.revision ?? null, checkpoint: task.checkpoint ?? null,
        continue_condition: 'resume_from_latest_checkpoint_after_user_revision', result_write_blocked: true,
      });
    }
    if (task.requested_revision !== undefined && task.revision !== undefined && Number(task.requested_revision) < Number(task.revision)) {
      return finish('SUPERSEDED', 'stale_task_revision', {
        task_id: task.task_id ?? null, task_revision: task.revision, requested_revision: task.requested_revision,
        checkpoint: task.checkpoint ?? null, continue_condition: 'use_current_task_revision_and_checkpoint', result_write_blocked: true,
      });
    }
    // 2) Unknown/uncertain send must reconcile; never resent just because time passed.
    if (task.dispatch_state === 'uncertain' || task.send_uncertain === true || task.uncertain === true) {
      return finish('RECONCILE', 'uncertain_send_requires_reconciliation', {
        task_id: task.task_id ?? null, subwork_id: task.subwork_id ?? null,
        dispatch_state: 'uncertain', automatic_resend_allowed: false, resend_allowed: false,
        reconcile: { method: 'POST', path: '/v1/idempotency/status', guidance: 'query status; do not resend while uncertain/in_progress' },
        continue_condition: 'reconcile_with_provider_or_idempotency_status_before_any_new_send',
      });
    }
  }

  // 3) Environment/tab/permission precheck (local, no provider call).
  const env = isObj(input.environment) ? input.environment : null;
  if (env && env.allowed !== true) {
    return finish('BLOCK', env.code || 'environment_precheck_failed', {
      environment_code: env.code || 'precheck_failed', reasons: Array.isArray(env.reasons) ? env.reasons : [],
      auto_install: false, bypassed: false, side_effects: 0,
      continue_condition: 'fix_missing_dependency_or_permission_and_recheck',
    });
  }

  // 4) Acceptance scope DONE / pending required local check.
  const scope = isObj(input.scope) ? input.scope : null;
  if (scope) {
    if (scope.done === true || scope.decision === 'DONE' || scope.scope_complete === true) {
      return finish('DONE', 'acceptance_complete', {
        backlog: Array.isArray(scope.backlog) ? scope.backlog : [],
        queued_user_requested_preserved: true, new_provider_calls: 0, new_billable_calls: 0,
        continue_condition: 'no_new_work_started_extra_ideas_in_backlog',
      });
    }
    if (scope.decision === 'LOCAL' || scope.done === false) {
      return finish('LOCAL', 'required_local_check_pending', {
        pending_required: Array.isArray(scope.pending_required) ? scope.pending_required : [],
        retained_checks: Array.isArray(scope.retained_checks) ? scope.retained_checks : [],
        next_local_action: scope.next_local_action || null, new_provider_calls: 0,
        continue_condition: 'run_required_local_check_then_re_evaluate',
      });
    }
  }

  // 5) Failure memory gate.
  const fm = isObj(input.failure) ? input.failure : null;
  if (fm) {
    if (fm.allowed === false && fm.requires_reconcile === true) {
      return finish('RECONCILE', fm.reason || 'unknown_send_reconcile_required', {
        automatic_resend_allowed: false, resend_allowed: false,
        continue_condition: fm.reopen_condition || 'reconcile_send_state',
      });
    }
    if (fm.allowed === false) {
      return finish('BLOCK', fm.reason || 'repeat_ineffective_action_blocked', {
        reopen_conditions: fm.reopen_conditions || fm.reopen_if || [],
        permanent_elimination: false,
        continue_condition: 'new_verified_diagnosis_or_source_permission_change_or_ttl_or_service_recovery',
      });
    }
  }

  // 6) Verified local evidence -> LOCAL (never synthetic/unverified).
  const taskSourceVersion = task?.source_version ?? null;
  const envDigest = env?.environment_digest ?? null;
  const evidence = input.local_evidence;
  if (verifiedEvidence(evidence) && evidence.fresh !== false) {
    const versionOk = !evidence.source_version || !taskSourceVersion || String(evidence.source_version) === String(taskSourceVersion);
    const envOk = !evidence.environment_digest || !envDigest || String(evidence.environment_digest) === String(envDigest);
    if (versionOk && envOk) {
      return finish('LOCAL', 'verified_local_evidence_available', {
        evidence_ref: evidence.result_ref || null, reused: false,
        continue_condition: 'answer_from_verified_local_evidence_without_model_call',
      });
    }
  }

  // 7) Verified fresh reusable result -> REUSE; stale result is rejected.
  const reuse = input.reusable_result;
  let staleReuseRejected = false;
  if (isObj(reuse)) {
    const versionOk = !reuse.source_version || !taskSourceVersion || String(reuse.source_version) === String(taskSourceVersion);
    const envOk = !reuse.environment_digest || !envDigest || String(reuse.environment_digest) === String(envDigest);
    if (verifiedEvidence(reuse) && reuse.fresh !== false && versionOk && envOk) {
      return finish('REUSE', 'verified_fresh_result_reusable', {
        result_ref: reuse.result_ref || null,
        continue_condition: 'reuse_verified_result_without_model_call',
      });
    }
    staleReuseRejected = true;
  }

  // 8) Quota knowledge (web quota only; API budget remains Router's).
  const quota = isObj(input.quota) ? input.quota : null;
  if (quota) {
    if (quota.decision === 'WAIT') {
      return finish('WAIT', quota.code || 'web_quota_wait', {
        wait_reason: quota.wait_reason || quota.reason || 'web_quota_unavailable',
        reset_trustworthy: quota.reset_trustworthy === true,
        reset_at: quota.reset_trustworthy === true ? (quota.reset_at || null) : null,
        notice: quota.notice || null,
        auto_paid_allowed: false,
        continue_condition: quota.reset_trustworthy ? 'wait_until_trustworthy_reset_or_recheck' : 'recheck_after_next_provider_response_or_dependency_change',
        stale_reuse_rejected: staleReuseRejected,
      });
    }
    if (quota.decision === 'BLOCK') {
      return finish('BLOCK', quota.code || 'web_quota_blocked', {
        wait_reason: quota.wait_reason || quota.reason || null, auto_paid_allowed: false,
        continue_condition: 'resolve_blocking_condition_before_dispatch',
      });
    }
  }

  // 9) Otherwise a locally verified DISPATCH is allowed (Router still owns API budget/route).
  return finish('DISPATCH', 'local_checks_passed_no_reuse_or_block', {
    selected_provider: quota?.selected_provider ?? null,
    preserved_providers: Array.isArray(quota?.preserved_providers) ? quota.preserved_providers : [],
    stale_reuse_rejected: staleReuseRejected,
    continue_condition: 'authorized_dispatch_within_router_budget_and_nex_quota',
  });
}

/**
 * Consumer side: only DISPATCH may invoke the provider handler. Every other decision has its own
 * handler; RECONCILE/WAIT/BLOCK/DONE/SUPERSEDED/LOCAL/REUSE never call provider dispatch.
 */
export function applyLocalDecision(decisionResult = {}, handlers = {}) {
  const decision = decisionResult?.decision;
  if (!DECISION_SET.has(decision)) {
    return { handled: false, decision: decision || null, code: 'unknown_decision_fail_closed', provider_called: false, dispatch_called: false, resend_attempted: false, automatic_resend_attempted: false };
  }
  const h = isObj(handlers) ? handlers : {};
  const map = { LOCAL: 'local', REUSE: 'reuse', DISPATCH: 'dispatch', WAIT: 'wait', RECONCILE: 'reconcile', SUPERSEDED: 'superseded', BLOCK: 'block', DONE: 'done' };
  const key = map[decision];
  let invoked = false;
  let result = null;
  let handlerError = null;
  if (typeof h[key] === 'function') {
    invoked = true;
    try { result = h[key](decisionResult); } catch (e) { handlerError = String(e?.code || e?.message || 'handler_error').slice(0, 120); }
  }
  const isDispatch = decision === 'DISPATCH';
  return {
    handled: true, decision, handler: key, invoked, handler_error: handlerError,
    result: result === undefined ? null : result,
    provider_called: isDispatch && invoked && handlerError === null,
    dispatch_called: isDispatch && invoked && handlerError === null,
    resend_attempted: false, automatic_resend_attempted: false,
    payment_started_by_nex: false,
    would_resend: false,
  };
}

export function runDecisionAndApply(input, handlers, opts = {}) {
  const decision = decideLocalCall(input, opts);
  return { decision, outcome: applyLocalDecision(decision, handlers) };
}

/** Query-safe digest for logs (never logs prompt/body). */
export function decisionLogDigest(decisionResult = {}) {
  return sha(`${decisionResult.decision}|${decisionResult.reason_code}|${decisionResult.client_claims_ignored?.join(',') || ''}`).slice(0, 24);
}
