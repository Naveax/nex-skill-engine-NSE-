/**
 * TV7-N-1225 — Router V7 decision / notification contract for NEX.
 *
 * Optional versioned V7 field in the V6C transport; unknown/old contracts fall back to V6C
 * behavior. A notification is never authority: identity, ACL, permission, revision and budget
 * conditions are revalidated locally every time. Shadow records only; active is isolated-test only.
 * No extra provider or paid judge call is ever made here.
 */
import crypto from 'node:crypto';

export const V7_RUN = 'TV7-1225';
export const V7_CONTRACT_VERSION = '7.0';
export const V7_NOTIFICATION_SCHEMA = 'nex.v7.notification.v1';
export const V7_MODES = Object.freeze(['off', 'shadow', 'active']);
export const V7_DECISIONS = Object.freeze(['baseline', 'local', 'route', 'hold']);
const SKILL_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

export function createV7Notification({ mode = 'off', skillId = null, decision = 'baseline', reason = 'missing_evidence', usageKnown = false } = {}) {
  const m = V7_MODES.includes(String(mode)) ? String(mode) : 'off';
  const d = V7_DECISIONS.includes(String(decision)) ? String(decision) : 'baseline';
  const sid = typeof skillId === 'string' && SKILL_RE.test(skillId) ? skillId : null;
  const r = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 120) : 'missing_evidence';
  return Object.freeze({
    v: 7, run: V7_RUN, mode: m, skillId: sid, decision: d, reason: r, usageKnown: usageKnown === true,
    schema: V7_NOTIFICATION_SCHEMA, contractVersion: V7_CONTRACT_VERSION,
  });
}

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function validId(v) { return typeof v === 'string' && SKILL_RE.test(v); }
function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }

/** Validate an inbound unified Router V7 message; unknown/old contract -> fallback to V6C. */
export function validateV7Envelope(message) {
  if (!isObj(message)) return { recognized: false, fallback: 'v6c', reason: 'missing_or_non_object' };
  if (message.v !== 7) return { recognized: false, fallback: 'v6c', reason: message.v === undefined ? 'missing_version' : 'unknown_version' };
  if (message.run !== V7_RUN) return { recognized: false, fallback: 'v6c', reason: 'unknown_run' };
  if (message.contractVersion !== undefined && String(message.contractVersion) !== V7_CONTRACT_VERSION) return { recognized: false, fallback: 'v6c', reason: 'unknown_contract_version' };
  const modes = V7_MODES;
  const decisions = V7_DECISIONS;
  if (message.mode !== undefined && !modes.includes(message.mode)) return { recognized: false, fallback: 'v6c', reason: 'unknown_mode' };
  if (message.decision !== undefined && !decisions.includes(message.decision)) return { recognized: false, fallback: 'v6c', reason: 'unknown_decision' };
  return {
    recognized: true, fallback: null,
    message: {
      v: 7, run: V7_RUN, contractVersion: V7_CONTRACT_VERSION,
      mode: message.mode || 'off', decision: message.decision || 'baseline',
      skillId: validId(message.skillId) ? message.skillId : null,
      reason: typeof message.reason === 'string' ? message.reason.slice(0, 120) : 'missing_evidence',
      usageKnown: message.usageKnown === true,
      authorizedAlternatives: Array.isArray(message.authorizedAlternatives)
        ? message.authorizedAlternatives.slice(0, 10).filter(x => isObj(x) && validId(x.provider)).map(x => ({ provider: x.provider, model: validId(x.model) ? x.model : null }))
        : [],
    },
  };
}

/** Optional versioned field: V7 off leaves the V6C payload byte-for-byte structurally unchanged. */
export function withOptionalV7Field(v6Payload, notification) {
  if (!isObj(v6Payload)) return v6Payload;
  if (!notification || notification.mode === 'off') return v6Payload;
  return { ...v6Payload, v7: { ...notification } };
}

/**
 * Consume Router decision at the local chat/routing entry. Caller passes trusted local facts:
 * identityVerified, permissionOk, revisionOk, scopeOk, sessionOk, localEvidenceVerified,
 * routeTargetEligible, routeBudgetAuthorized, loopDecision, etc. Missing evidence falls back to
 * the existing allowed V6C flow (baseline), never grants authority or extra calls.
 */
export function consumeRouterDecision(message, localFacts = {}, { localMode = 'off' } = {}) {
  const f = isObj(localFacts) ? localFacts : {};
  const mode = V7_MODES.includes(localMode) ? localMode : 'off';
  const env = validateV7Envelope(message);
  if (mode === 'off') {
    return {
      ok: true, recognized: env.recognized, applied: false, fallback: 'v6c', mode: 'off',
      decision: 'baseline', reason: 'v7_mode_off', recorded: false, skip_router_review: false,
      notification: createV7Notification({ mode: 'off', decision: 'baseline', reason: 'v7_mode_off', usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  if (!env.recognized) {
    return {
      ok: true, recognized: false, applied: false, fallback: 'v6c', mode, decision: 'baseline',
      reason: env.reason, recorded: mode === 'shadow', skip_router_review: false,
      notification: createV7Notification({ mode, decision: 'baseline', reason: env.reason, usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  const msg = env.message;
  // Identity and ACL are revalidated locally every time; uncertain identity never routes/holds as authority.
  const identityOk = f.identityVerified === true && f.permissionOk === true && f.revisionOk === true && f.scopeOk !== false && f.sessionOk !== false;
  if (!identityOk) {
    const reason = f.identityVerified !== true ? 'identity_unverified'
      : f.permissionOk !== true ? 'permission_denied_or_stale'
        : f.revisionOk !== true ? 'stale_revision'
          : f.sessionOk === false ? 'wrong_session' : 'scope_mismatch';
    return {
      ok: true, recognized: true, applied: false, fallback: 'v6c', mode, decision: 'baseline',
      router_decision: msg.decision, reason, recorded: mode === 'shadow', skip_router_review: false,
      notification: createV7Notification({ mode, skillId: msg.skillId, decision: mode === 'active' ? 'hold' : 'baseline', reason, usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  if (mode === 'shadow') {
    // Record local decision only; effective chat/routing flow stays baseline/V6C.
    return {
      ok: true, recognized: true, applied: false, recorded: true, effective_decision: 'baseline',
      router_decision: msg.decision, fallback: null, mode: 'shadow', reason: 'shadow_records_only',
      skip_router_review: false,
      notification: createV7Notification({ mode: 'shadow', skillId: msg.skillId, decision: 'baseline', reason: 'shadow_records_only', usageKnown: f.usageKnown === true }),
      recorded_router_message: msg,
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  // active only in isolated tests
  if (msg.decision === 'local') {
    const okLocal = f.localEvidenceVerified === true && f.localReadOnly === true;
    if (!okLocal) {
      return {
        ok: true, recognized: true, applied: false, fallback: 'v6c', mode: 'active', router_decision: 'local', decision: 'baseline',
        reason: 'missing_local_evidence', skip_router_review: false,
        notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'baseline', reason: 'missing_local_evidence', usageKnown: f.usageKnown === true }),
        extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
      };
    }
    return {
      ok: true, recognized: true, applied: true, mode: 'active', router_decision: 'local', decision: 'local',
      reason: 'local_evidence_verified', skip_router_review: true,
      notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'local', reason: 'local_evidence_verified', usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  if (msg.decision === 'route') {
    const target = (msg.authorizedAlternatives || []).find(a => a.provider === f.provider);
    const routeOk = f.routeTargetEligible === true && f.routeBudgetAuthorized === true && !!target && f.spendingAuthorized === true;
    if (!routeOk) {
      const reason = !target ? 'route_target_not_authorized' : f.routeTargetEligible !== true ? 'route_target_not_eligible'
        : f.routeBudgetAuthorized !== true ? 'route_budget_not_authorized' : 'missing_budget_authority';
      return {
        ok: true, recognized: true, applied: false, fallback: 'v6c', mode: 'active', router_decision: 'route', decision: 'hold',
        reason, skip_router_review: false,
        notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'hold', reason, usageKnown: f.usageKnown === true }),
        extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
      };
    }
    return {
      ok: true, recognized: true, applied: true, mode: 'active', router_decision: 'route', decision: 'route',
      reason: 'router_route_authorized_by_existing_budget', skip_router_review: false,
      notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'route', reason: 'router_route_authorized_by_existing_budget', usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  if (msg.decision === 'hold') {
    const reason = msg.reason || 'router_hold';
    return {
      ok: true, recognized: true, applied: true, mode: 'active', router_decision: 'hold', decision: 'hold', reason,
      skip_router_review: false,
      notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'hold', reason, usageKnown: f.usageKnown === true }),
      extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
    };
  }
  // baseline / missing evidence -> existing permitted V6C flow
  return {
    ok: true, recognized: true, applied: false, fallback: 'v6c', mode: 'active', router_decision: 'baseline', decision: 'baseline',
    reason: 'missing_evidence_fallback_v6c', skip_router_review: false,
    notification: createV7Notification({ mode: 'active', skillId: msg.skillId, decision: 'baseline', reason: 'missing_evidence_fallback_v6c', usageKnown: f.usageKnown === true }),
    extra_provider_calls: 0, notification_grants_authority: false, spending_authorized: false,
  };
}

export default { createV7Notification, validateV7Envelope, withOptionalV7Field, consumeRouterDecision, V7_RUN, V7_CONTRACT_VERSION };
