/**
 * TV9-N-1225 — optional versioned V9 notification/decision contract for NEX.
 * V8/V7/V6C fields and behavior stay untouched; V9 off adds nothing. V9 fields are advisory only:
 * local identity, permission, budget, resources, approval and delivery evidence are authoritative.
 * Precedence in active isolated tests: authority/uncertain side effects -> regression -> acceptance/budget.
 */
import { nextStep, budget } from './v9-policy.mjs';

export const V9_RUN = 'TV9-1225';
export const V9_CONTRACT_VERSION = '9.0';
export const V9_HANDSHAKE_SCHEMA = 'tv9.router_nex_handshake.v1';
export const HANDSHAKE = Object.freeze({ schema: V9_HANDSHAKE_SCHEMA, contractVersion: V9_CONTRACT_VERSION, run: V9_RUN });
export const V9_NOTIFICATION_SCHEMA = 'nex.v9.notification.v1';
export const V9_MODES = Object.freeze(['off', 'shadow', 'active']);
export const V9_ACTIONS = Object.freeze(['baseline', 'local', 'review', 'hold', 'replan', 'stop-optional', 'rollback-v8']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

export function createV9Notification({ mode = 'off', action = 'baseline', reason = 'missing_evidence', cap = null } = {}) {
  const m = V9_MODES.includes(String(mode)) ? String(mode) : 'off';
  const a = V9_ACTIONS.includes(String(action)) ? String(action) : 'baseline';
  const r = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 120) : 'missing_evidence';
  const c = Number.isSafeInteger(cap) && cap >= 0 ? cap : null;
  return Object.freeze({
    v: 9, run: V9_RUN, mode: m, action: a, reason: r, cap: c,
    schema: V9_NOTIFICATION_SCHEMA, contractVersion: V9_CONTRACT_VERSION,
  });
}

export function validateV9Envelope(message) {
  const raw = isObj(message) ? (isObj(message.v9) && message.v === undefined ? message.v9 : message) : null;
  if (!raw) return { recognized: false, fallback: 'v8c', reason: 'missing_or_non_object' };
  if (raw.v !== 9) return { recognized: false, fallback: 'v8c', reason: raw.v === undefined ? 'missing_version' : 'unknown_version' };
  if (raw.run !== V9_RUN) return { recognized: false, fallback: 'v8c', reason: 'unknown_run' };
  if (raw.contractVersion !== undefined && String(raw.contractVersion) !== V9_CONTRACT_VERSION) return { recognized: false, fallback: 'v8c', reason: 'unknown_contract_version' };
  if (raw.mode !== undefined && !V9_MODES.includes(raw.mode)) return { recognized: false, fallback: 'v8c', reason: 'unknown_mode' };
  if (raw.action !== undefined && !V9_ACTIONS.includes(raw.action)) return { recognized: false, fallback: 'v8c', reason: 'unknown_action' };
  if (raw.cap !== undefined && raw.cap !== null && !(Number.isSafeInteger(raw.cap) && raw.cap >= 0)) return { recognized: false, fallback: 'v8c', reason: 'invalid_cap' };
  return {
    recognized: true, fallback: null,
    message: {
      v: 9, run: V9_RUN, contractVersion: V9_CONTRACT_VERSION,
      mode: raw.mode || 'off', action: raw.action || 'baseline',
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 120) : 'missing_evidence',
      cap: Number.isSafeInteger(raw.cap) && raw.cap >= 0 ? raw.cap : null,
    },
  };
}

/** Preserve v8/v7 fields and add optional v9 only when non-off. */
export function withOptionalV9Field(basePayload, notification) {
  if (!isObj(basePayload)) return basePayload;
  if (!notification || notification.mode === 'off') return basePayload;
  return { ...basePayload, v9: { ...notification } };
}

function safeLocalEvaluation(f = {}) {
  let next = null, b = null;
  if (isObj(f.nextStepState)) { try { next = nextStep(f.nextStepState); } catch { next = null; } }
  if (isObj(f.budgetInput)) { try { b = budget(f.budgetInput); } catch { b = { action: 'unknown' }; } }
  return { nextStep: next, budget: b ? { action: b.action, cap: b.cap ?? null } : null };
}

export function consumeRouterV9Decision(message, localFacts = {}, { localMode = 'off', nowMs = Date.now(), globalOff = false } = {}) {
  const mode = globalOff ? 'off' : (V9_MODES.includes(localMode) ? localMode : 'off');
  const f = isObj(localFacts) ? localFacts : {};
  const env = validateV9Envelope(message);
  if (mode === 'off') {
    return {
      ok: true, recognized: env.recognized, applied: false, fallback: 'v8c', mode: 'off',
      router_action: env.recognized ? env.message.action : null, effective_action: 'baseline', action: 'baseline', reason: 'v9_mode_off',
      recorded: false, cap: null, local_evaluation: safeLocalEvaluation(f), authority_verified: false,
      notification: createV9Notification({ mode: 'off', action: 'baseline', reason: 'v9_mode_off' }),
      extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, spending_authorized: false, budget_authorized: false, cap_grants_authority: false,
    };
  }
  if (!env.recognized) {
    return {
      ok: true, recognized: false, applied: false, fallback: 'v8c', mode,
      router_action: null, effective_action: 'baseline', action: 'baseline', reason: env.reason,
      recorded: mode === 'shadow', cap: null, local_evaluation: safeLocalEvaluation(f), authority_verified: false,
      notification: createV9Notification({ mode, action: 'baseline', reason: env.reason }),
      extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, spending_authorized: false, budget_authorized: false, cap_grants_authority: false,
    };
  }
  const msg = env.message;
  const local = safeLocalEvaluation(f);
  if (mode === 'shadow') {
    return {
      ok: true, recognized: true, applied: false, recorded: true, fallback: null, mode: 'shadow',
      router_action: msg.action, effective_action: 'baseline', action: 'baseline', reason: 'shadow_records_only',
      cap: null, router_cap: msg.cap, local_evaluation: local, authority_verified: false,
      notification: createV9Notification({ mode: 'shadow', action: 'baseline', reason: 'shadow_records_only', cap: null }),
      recorded_router_message: msg,
      extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0, spending_authorized: false, budget_authorized: false, cap_grants_authority: false,
    };
  }
  // Active (isolated tests only). 1) Authority + uncertain side effects.
  const finish = (action, reason, applied, extra = {}) => ({
    ok: true, recognized: true, applied, mode: 'active', fallback: applied && action !== 'baseline' ? null : 'v8c',
    router_action: msg.action, effective_action: action, action, reason,
    cap: action === 'review' ? (extra.cap ?? null) : null, router_cap: msg.cap, local_evaluation: local,
    authority_verified: extra.authority_verified === true,
    notification: createV9Notification({ mode: 'active', action, reason, cap: action === 'review' ? (extra.cap ?? null) : null }),
    ...extra,
    extra_provider_calls: 0, extra_reservations: 0, extra_model_turns: 0,
    notification_grants_authority: false, spending_authorized: false, budget_authorized: false, cap_grants_authority: false,
  });
  if (f.identityVerified !== true) return finish('hold', 'identity_unverified', true);
  if (f.permissionOk !== true) return finish('hold', 'permission_denied_or_stale', true);
  if (f.authorized !== true) return finish('hold', 'authorization_unverified', true);
  if (f.settled === false || f.uncertainSideEffect === true) return finish('hold', 'uncertain_side_effect_or_unsettled', true);
  // 2) Regression (local evidence only).
  if (f.regression === true || local.nextStep === 'rollback-v8') {
    return finish('rollback-v8', 'local_regression_verified', true, { authority_verified: true });
  }
  // 3) Acceptance / budget / advice.
  if (msg.action === 'rollback-v8') {
    return finish('baseline', 'local_regression_not_verified', false, { authority_verified: true });
  }
  if (msg.action === 'hold') {
    return finish('hold', msg.reason || 'router_hold', true, { authority_verified: true });
  }
  if (msg.action === 'stop-optional' || msg.action === 'replan') {
    const ns = isObj(f.nextStepState) ? local.nextStep : null;
    if (msg.action === 'stop-optional') {
      if (ns === 'stop-optional') return finish('stop-optional', 'acceptance_complete_only_optional_remains', true, { authority_verified: true });
      if (ns === 'hold') return finish('hold', 'local_next_step_hold', true, { authority_verified: true });
      return finish('baseline', 'incomplete_acceptance_continue', false, { authority_verified: true });
    }
    if (ns === 'replan') return finish('replan', 'repeated_failure_no_progress_locally_verified', true, { authority_verified: true });
    if (ns === 'hold') return finish('hold', 'local_next_step_hold', true, { authority_verified: true });
    return finish('baseline', 'replan_not_verified_continue_baseline', false, { authority_verified: true });
  }
  if (msg.action === 'local') {
    if (f.localEvidenceVerified === true && f.localReadOnly === true && f.templateVerified === true) {
      if (isObj(f.budgetInput) && local.budget && ['hold', 'unknown'].includes(local.budget.action)) return finish('hold', local.budget.action === 'unknown' ? 'missing_price_evidence' : 'budget_hold', true, { authority_verified: true });
      return finish('local', 'verified_local_readonly_template', true, { authority_verified: true });
    }
    return finish('baseline', 'missing_local_template_evidence', false, { authority_verified: true });
  }
  if (msg.action === 'review') {
    if (!isObj(f.budgetInput) || !local.budget) return finish('hold', 'missing_price_evidence', true, { authority_verified: true });
    if (local.budget.action === 'unknown') return finish('hold', 'missing_price_evidence', true, { authority_verified: true });
    if (local.budget.action === 'hold') return finish('hold', 'budget_hold', true, { authority_verified: true });
    if (local.budget.action === 'local') return finish('local', 'verified_local_readonly_template', true, { authority_verified: true });
    return finish('review', 'local_budget_cap_verified', true, { cap: local.budget.cap, authority_verified: true });
  }
  // baseline / unknown advice
  return finish('baseline', 'baseline_v8c_flow', false, { authority_verified: true });
}

export function v9HandshakeSupported(peer = {}) {
  return isObj(peer) && peer.schema === V9_HANDSHAKE_SCHEMA && String(peer.contractVersion) === V9_CONTRACT_VERSION && peer.run === V9_RUN;
}

export default { createV9Notification, validateV9Envelope, withOptionalV9Field, consumeRouterV9Decision, v9HandshakeSupported, HANDSHAKE, V9_RUN, V9_CONTRACT_VERSION, V9_HANDSHAKE_SCHEMA, V9_NOTIFICATION_SCHEMA };
