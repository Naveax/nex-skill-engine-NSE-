/**
 * TV8-N-1225 — optional versioned V8 transport / Router decision contract for NEX.
 * V7 and V6C fields/behavior stay untouched; V8 `off` adds nothing. Fields are advisory only:
 * local identity, ACL, permission, budget, revision and price evidence are always authoritative.
 * No extra provider/API call, reservation, payment, or paid judge is ever made here.
 */
import crypto from 'node:crypto';
import { goUsage } from './v8-policy.mjs';

export const V8_RUN = 'TV8-1225';
export const V8_CONTRACT_VERSION = '8.0';
export const V8_HANDSHAKE_SCHEMA = 'tv8.router_nex_handshake.v1';
export const HANDSHAKE = Object.freeze({ schema: V8_HANDSHAKE_SCHEMA, contractVersion: V8_CONTRACT_VERSION, run: V8_RUN });
export const V8_NOTIFICATION_SCHEMA = 'nex.v8.notification.v1';
export const V8_MODES = Object.freeze(['off', 'shadow', 'active']);
export const V8_ACTIONS = Object.freeze(['keep', 'propose-new', 'local', 'defer', 'route', 'hold']);
export const V8_METERS = Object.freeze(['observed', 'blocked', 'unknown']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

export function createV8Notification({ mode = 'off', action = 'keep', reason = 'incomplete', meter = 'unknown', recheckAt = null } = {}) {
  const m = V8_MODES.includes(String(mode)) ? String(mode) : 'off';
  const a = V8_ACTIONS.includes(String(action)) ? String(action) : 'keep';
  const mt = V8_METERS.includes(String(meter)) ? String(meter) : 'unknown';
  const r = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 120) : 'incomplete';
  const ra = Number.isSafeInteger(recheckAt) && recheckAt >= 0 ? recheckAt : null;
  return Object.freeze({
    v: 8, run: V8_RUN, mode: m, action: a, reason: r, meter: mt, recheckAt: ra,
    schema: V8_NOTIFICATION_SCHEMA, contractVersion: V8_CONTRACT_VERSION,
  });
}

export function validateV8Envelope(message) {
  const raw = isObj(message) ? (isObj(message.v8) && message.v === undefined ? message.v8 : message) : null;
  if (!raw) return { recognized: false, fallback: 'v7c', reason: 'missing_or_non_object' };
  if (raw.v !== 8) return { recognized: false, fallback: 'v7c', reason: raw.v === undefined ? 'missing_version' : 'unknown_version' };
  if (raw.run !== V8_RUN) return { recognized: false, fallback: 'v7c', reason: 'unknown_run' };
  if (raw.contractVersion !== undefined && String(raw.contractVersion) !== V8_CONTRACT_VERSION) return { recognized: false, fallback: 'v7c', reason: 'unknown_contract_version' };
  if (raw.mode !== undefined && !V8_MODES.includes(raw.mode)) return { recognized: false, fallback: 'v7c', reason: 'unknown_mode' };
  if (raw.action !== undefined && !V8_ACTIONS.includes(raw.action)) return { recognized: false, fallback: 'v7c', reason: 'unknown_action' };
  if (raw.meter !== undefined && !V8_METERS.includes(raw.meter)) return { recognized: false, fallback: 'v7c', reason: 'unknown_meter' };
  if (raw.recheckAt !== undefined && raw.recheckAt !== null && !(Number.isSafeInteger(raw.recheckAt) && raw.recheckAt >= 0)) return { recognized: false, fallback: 'v7c', reason: 'invalid_recheck_at' };
  const alternatives = Array.isArray(raw.authorizedAlternatives)
    ? raw.authorizedAlternatives.slice(0, 10).filter(x => isObj(x) && typeof x.provider === 'string' && ID_RE.test(x.provider)).map(x => ({ provider: x.provider, model: typeof x.model === 'string' && ID_RE.test(x.model) ? x.model : null }))
    : [];
  return {
    recognized: true, fallback: null,
    message: {
      v: 8, run: V8_RUN, contractVersion: V8_CONTRACT_VERSION,
      mode: raw.mode || 'off', action: raw.action || 'keep',
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 120) : 'incomplete',
      meter: raw.meter || 'unknown', recheckAt: raw.recheckAt === null ? null : (Number.isSafeInteger(raw.recheckAt) && raw.recheckAt >= 0 ? raw.recheckAt : null),
      authorizedAlternatives: alternatives,
    },
  };
}

/** Add the optional V8 field without changing any V7/V6C field; off returns payload unchanged. */
export function withOptionalV8Field(basePayload, notification) {
  if (!isObj(basePayload)) return basePayload;
  if (!notification || notification.mode === 'off') return basePayload;
  return { ...basePayload, v8: { ...notification } };
}

function localMeter(localFacts = {}, nowMs = Date.now()) {
  const f = isObj(localFacts) ? localFacts : {};
  if (f.meterSnapshot !== undefined) {
    const sampled = f.sampledAt ?? f.meterSampledAt;
    const now = f.nowMs ?? nowMs;
    return goUsage(f.meterSnapshot, sampled, now);
  }
  if (f.localMeterVerified === true && isObj(f.meter) && V8_METERS.includes(f.meter.state)) {
    const recheckAt = Number.isSafeInteger(f.meter.recheckAt) && f.meter.recheckAt >= 0 ? f.meter.recheckAt : null;
    return { state: f.meter.state, maxUse: f.meter.maxUse ?? null, recheckAt };
  }
  return { state: 'unknown', maxUse: null, recheckAt: null };
}

function failLocal(reason) {
  return { action: 'hold', reason, localDecision: 'hold', skipRouterReview: false, localAuthority: 'hold' };
}

/**
 * Consume a Router V8 advisory notification at local chat/routing entry.
 * `localFacts` must come from trusted local state (never from the notification).
 */
export function consumeRouterV8Decision(message, localFacts = {}, { localMode = 'off', nowMs = Date.now(), globalOff = false } = {}) {
  const mode = globalOff ? 'off' : (V8_MODES.includes(localMode) ? localMode : 'off');
  const f = isObj(localFacts) ? localFacts : {};
  const env = validateV8Envelope(message);
  const local = localMeter(f, nowMs);
  if (mode === 'off') {
    return {
      ok: true, recognized: env.recognized, applied: false, fallback: 'v7c', mode: 'off',
      router_action: env.recognized ? env.message.action : null, effective_action: 'keep', action: 'keep',
      reason: 'v8_mode_off', recorded: false, meter: 'unknown', recheckAt: null,
      local_meter: { state: 'unknown', maxUse: null, recheckAt: null },
      notification: createV8Notification({ mode: 'off', action: 'keep', reason: 'v8_mode_off', meter: 'unknown', recheckAt: null }),
      extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  if (!env.recognized) {
    return {
      ok: true, recognized: false, applied: false, fallback: 'v7c', mode,
      router_action: null, effective_action: 'keep', action: 'keep', reason: env.reason,
      recorded: mode === 'shadow', meter: local.state, recheckAt: local.state === 'blocked' ? local.recheckAt : null,
      local_meter: local,
      notification: createV8Notification({ mode, action: 'keep', reason: env.reason, meter: local.state, recheckAt: local.state === 'blocked' ? local.recheckAt : null }),
      extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  const msg = env.message;
  const meter = local.state;
  const localRecheckAt = local.state === 'blocked' ? local.recheckAt : null;
  if (mode === 'shadow') {
    // Shadow only compares/records the advisory action; effective V7/V6C flow remains baseline.
    return {
      ok: true, recognized: true, applied: false, recorded: true, fallback: null, mode: 'shadow',
      router_action: msg.action, effective_action: 'keep', action: 'keep', reason: 'shadow_records_only',
      meter, recheckAt: localRecheckAt, local_meter: local, router_meter: msg.meter, router_recheck_at: msg.recheckAt,
      notification: createV8Notification({ mode: 'shadow', action: 'keep', reason: 'shadow_records_only', meter, recheckAt: localRecheckAt }),
      recorded_router_message: msg,
      extra_provider_calls: 0, extra_reservations: 0, payment_authorized: false, notification_grants_authority: false, spending_authorized: false,
    };
  }
  // Active (isolated tests only): local identity/permission are always revalidated.
  const identityKnown = f.identityVerified === true && typeof f.permissionOk === 'boolean';
  if (!identityKnown || f.permissionOk !== true) {
    const reason = f.identityVerified !== true ? 'identity_unverified' : 'permission_denied_or_stale';
    const fail = failLocal(reason);
    return {
      ok: true, recognized: true, applied: true, fallback: 'v7c', mode: 'active',
      router_action: msg.action, effective_action: fail.action, action: fail.action, reason: fail.reason,
      meter, recheckAt: localRecheckAt, local_meter: local,
      notification: createV8Notification({ mode: 'active', action: fail.action, reason: fail.reason, meter, recheckAt: localRecheckAt }),
      extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  let effective = 'keep';
  let reason = 'baseline_v7c_flow';
  let applied = false;
  if (msg.action === 'hold') {
    effective = 'hold'; reason = msg.reason || 'router_hold'; applied = true;
  } else if (msg.action === 'local') {
    if (f.localEvidenceVerified === true && f.localReadOnly === true && f.revisionOk !== false && f.scopeOk !== false && f.sessionOk !== false) {
      effective = 'local'; reason = 'local_evidence_verified'; applied = true;
    } else reason = 'missing_local_evidence';
  } else if (msg.action === 'route') {
    const target = (msg.authorizedAlternatives || []).find(a => a.provider === f.provider);
    const allowed = f.routeTargetEligible === true && f.routeBudgetAuthorized === true && f.spendingAuthorized === true && !!target;
    if (allowed) { effective = 'route'; reason = 'route_authorized_by_existing_local_budget'; applied = true; }
    else reason = !target ? 'route_target_not_authorized' : f.routeTargetEligible !== true ? 'route_target_not_eligible' : f.routeBudgetAuthorized !== true ? 'route_budget_not_authorized' : 'spending_not_authorized';
  } else if (msg.action === 'defer') {
    if (f.deferralEligible === true && f.deferUntilVerified === true && Number.isSafeInteger(f.nextEligibleAt) && f.nextEligibleAt > (f.nowMs ?? nowMs)) {
      effective = 'defer'; reason = 'deferral_locally_verified'; applied = true;
    } else if (f.deferralEligible === true && f.deferUntilVerified !== true) reason = 'deferral_evidence_missing';
    else reason = 'not_deferrable_baseline';
  } else if (msg.action === 'propose-new') {
    if (f.sessionPlanDecision === 'propose-new' && f.queueEmpty === true && f.taskComplete === true && Array.isArray(f.pendingTools) && f.pendingTools.length === 0 &&
      f.projectIdentityVerified === true && f.recordIntegrityVerified === true && f.rollbackError !== true && f.revisionOk !== false && f.scopeOk !== false && f.sessionOk !== false) {
      effective = 'propose-new'; reason = 'session_plan_locally_eligible'; applied = true;
    } else {
      const missing = [];
      if (f.sessionPlanDecision !== 'propose-new') missing.push('session_plan_keep');
      if (f.queueEmpty !== true) missing.push('queue_not_empty');
      if (f.taskComplete !== true) missing.push('task_not_complete');
      if (!Array.isArray(f.pendingTools) || f.pendingTools.length > 0) missing.push('pending_tools');
      if (f.projectIdentityVerified !== true) missing.push('project_identity');
      if (f.recordIntegrityVerified !== true) missing.push('record_integrity');
      if (f.rollbackError === true) missing.push('rollback_error');
      if (f.revisionOk === false) missing.push('stale_revision');
      if (f.scopeOk === false) missing.push('scope_mismatch');
      if (f.sessionOk === false) missing.push('wrong_session');
      reason = missing.length ? `transfer_blocked:${missing[0]}` : 'baseline_v7c_flow';
    }
  } else if (msg.action === 'local' || msg.action === 'keep') {
    effective = 'keep'; reason = 'baseline_v7c_flow';
  }
  return {
    ok: true, recognized: true, applied, fallback: applied && effective !== 'keep' ? null : 'v7c', mode: 'active',
    router_action: msg.action, effective_action: effective, action: effective, reason, decision: effective,
    meter, recheckAt: localRecheckAt, local_meter: local, router_meter: msg.meter, router_recheck_at: msg.recheckAt,
    notification: createV8Notification({ mode: 'active', action: effective, reason, meter, recheckAt: localRecheckAt }),
    extra_provider_calls: 0, extra_reservations: 0, notification_grants_authority: false, spending_authorized: false,
  };
}

export function v8HandshakeSupported(peer = {}) {
  return isObj(peer) && peer.schema === V8_HANDSHAKE_SCHEMA && String(peer.contractVersion) === V8_CONTRACT_VERSION && peer.run === V8_RUN;
}

export default { createV8Notification, validateV8Envelope, withOptionalV8Field, consumeRouterV8Decision, v8HandshakeSupported, V8_RUN, V8_CONTRACT_VERSION, V8_HANDSHAKE_SCHEMA, V8_NOTIFICATION_SCHEMA };
