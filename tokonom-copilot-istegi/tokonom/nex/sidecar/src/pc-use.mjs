/**
 * E38 — PC-use observation ladder and guarded interaction helpers.
 *
 * Observation order: semantic/accessibility fields first, targeted crop second, full image last.
 * Synthetic/local fixtures only in tests; no real screen or account access. A target must pass
 * context + expected-state + visible/enabled/bounds verification before a click can be authorized,
 * and an uncertain/sent operation can never be re-sent automatically.
 */
import { verifyExpectations, verifyTargetReference, compareReadContexts } from './targeted-read.mjs';

export const PC_USE_SCHEMA = 'nex.pcUse.v1';

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function round2(n) { return Math.round(n * 100) / 100; }

/**
 * Choose the cheapest observation tier that can answer the task. `previousFailure` is required to
 * escalate after a tier has already been tried; a full screenshot is never the first choice.
 */
export function planObservation({
  question = '',
  semanticAvailable = true,
  semanticSufficient = true,
  requiresVisual = false,
  targetBounds = null,
  viewport = null,
  previousTierFailed = null,
  allowFullImage = true,
} = {}) {
  const areaOf = r => (r && Number.isFinite(Number(r.width)) && Number.isFinite(Number(r.height)) && Number(r.width) > 0 && Number(r.height) > 0) ? Number(r.width) * Number(r.height) : null;
  const targetArea = areaOf(targetBounds);
  const viewArea = areaOf(viewport);
  const areaRatio = targetArea !== null && viewArea !== null && viewArea > 0 ? Math.min(1, targetArea / viewArea) : null;
  const semanticBytes = 300 + Math.min(2000, Math.ceil(String(question).length * 8));
  const cropBytes = 180 + Math.round(1200 * (areaRatio ?? 0.25));
  const fullBytes = 3500;

  const canSemantic = semanticAvailable && !requiresVisual && semanticSufficient && !previousTierFailed;
  if (canSemantic) {
    return {
      ok: true, tier: 'semantic', reason: 'semantic_fields_sufficient',
      estimated_bytes_to_model: semanticBytes, cost_units: 1,
      ladder: ['semantic', 'targeted_crop', 'full_image'], escalates_only_on_failure: true,
    };
  }
  const needCrop = previousTierFailed === 'semantic' || requiresVisual || !semanticAvailable || !semanticSufficient;
  if (needCrop && targetArea !== null && previousTierFailed !== 'targeted_crop') {
    return {
      ok: true, tier: 'targeted_crop',
      reason: previousTierFailed === 'semantic' ? 'semantic_insufficient' : (requiresVisual ? 'visual_required_targeted_region' : 'semantic_unavailable_targeted_region'),
      estimated_bytes_to_model: cropBytes, cost_units: Math.max(2, Math.round((areaRatio ?? 0.25) * 100)),
      area_ratio: areaRatio === null ? null : round2(areaRatio),
      bounds: { x: Number(targetBounds.x) || 0, y: Number(targetBounds.y) || 0, width: Number(targetBounds.width), height: Number(targetBounds.height) },
      ladder: ['semantic', 'targeted_crop', 'full_image'], escalates_only_on_failure: true,
    };
  }
  if (allowFullImage) {
    return {
      ok: true,
      tier: 'full_image',
      reason: previousTierFailed === 'targeted_crop' ? 'targeted_crop_insufficient' : (targetArea === null ? 'visual_requires_full_image_no_target' : 'semantic_unavailable'),
      estimated_bytes_to_model: fullBytes, cost_units: 100,
      ladder: ['semantic', 'targeted_crop', 'full_image'], escalates_only_on_failure: true,
      last_resort: true,
    };
  }
  return { ok: false, code: 'observation_unavailable', reason: 'no_allowed_observation_tier', ladder: ['semantic', 'targeted_crop', 'full_image'] };
}

/**
 * Verify that a click target is safe: context unchanged, element exists, is visible/enabled,
 * matches expected state, and has usable bounds (DPI-aware physical size check).
 */
export function verifyClickTarget(snapshot, { refId, context = null, expected = {}, dpi = 1, minTargetSizePx = 1, viewport = null } = {}) {
  if (!refId) return { ok: false, code: 'missing_ref' };
  const ref = verifyTargetReference(snapshot, refId, context);
  if (!ref.ok) return ref;
  const exp = { refId, ...(expected && typeof expected === 'object' ? expected : {}) };
  const ev = verifyExpectations(snapshot, [exp], context);
  if (!ev.ok) return { ok: false, code: ev.code || 'expected_state_mismatch', mismatches: ev.mismatches || [], mismatched: ev.mismatched || [] };
  if (ref.visible === false) return { ok: false, code: 'target_not_visible', refId };
  if (ref.enabled === false) return { ok: false, code: 'target_disabled', refId };
  const b = ref.bounds;
  if (!b || !(Number.isFinite(b.width) && Number.isFinite(b.height)) || b.width <= 0 || b.height <= 0) {
    return { ok: false, code: 'target_unreachable_bounds', refId };
  }
  const scale = Number.isFinite(Number(dpi)) && Number(dpi) > 0 ? Number(dpi) : 1;
  const physicalWidth = b.width * scale;
  const physicalHeight = b.height * scale;
  const minPx = Math.max(0.5, Number(minTargetSizePx) || 1);
  if (physicalWidth < minPx || physicalHeight < minPx) {
    return { ok: false, code: 'target_too_small', refId, physical_size: { width: round2(physicalWidth), height: round2(physicalHeight) }, min_target_size_px: minPx };
  }
  const clickPoint = { x: round2(b.x + b.width / 2), y: round2(b.y + b.height / 2) };
  if (viewport && Number.isFinite(Number(viewport.width)) && Number.isFinite(Number(viewport.height))) {
    if (!(clickPoint.x >= 0 && clickPoint.y >= 0 && clickPoint.x <= Number(viewport.width) && clickPoint.y <= Number(viewport.height))) {
      return { ok: false, code: 'target_outside_viewport', refId, click_point: clickPoint };
    }
  }
  return {
    ok: true, code: 'target_verified', refId, click_point: clickPoint,
    physical_size: { width: round2(physicalWidth), height: round2(physicalHeight) },
    element: ref.element, context_verified: true, dpi: scale,
  };
}

/**
 * Guarded click: verifies the target immediately before invoking the injected local click action.
 * Never clicks unverified/stale/unreachable targets. The click action is provided by the caller
 * (synthetic recorder in tests; no browser control lives in this module).
 */
export function executeGuardedClick({ snapshot, request = {}, clickFn = null, dpi = 1, viewport = null } = {}) {
  const verification = verifyClickTarget(snapshot, { ...request, dpi, viewport });
  if (!verification.ok) {
    return { performed: false, code: verification.code, verification, reason: 'target_not_verified_no_click' };
  }
  if (typeof clickFn !== 'function') return { performed: false, code: 'click_executor_missing', verification };
  try {
    const result = clickFn({ point: verification.click_point, refId: request.refId, element: verification.element });
    return { performed: true, code: 'clicked_once', verification, result: result === undefined ? null : result };
  } catch (e) {
    return { performed: false, code: 'click_execution_failed', verification, error: String(e?.message || e) };
  }
}

/**
 * Classify a send/submit outcome. Only a confirmed pre-send failure may be retried, and only with
 * explicit user action; sent/in-flight/uncertain outcomes never allow automatic resend.
 */
export function classifySendOutcome({ sentAck = false, finalReply = false, dialogClosed = false, preSendError = false, uncertain = false, contextBefore = null, contextAfter = null } = {}) {
  const ctxMismatch = contextBefore && contextAfter ? !compareReadContexts(contextBefore, contextAfter).same : false;
  if (finalReply && !uncertain && !preSendError) {
    return { state: 'confirmed', automatic_resend_allowed: false, manual_retry_allowed: false, requires_reconciliation: false, context_changed: ctxMismatch };
  }
  if (preSendError && !sentAck) {
    return { state: 'not_sent', automatic_resend_allowed: false, manual_retry_allowed: true, requires_reconciliation: false, context_changed: ctxMismatch };
  }
  if (uncertain || sentAck || dialogClosed) {
    return { state: 'uncertain', automatic_resend_allowed: false, manual_retry_allowed: false, requires_reconciliation: true, context_changed: ctxMismatch };
  }
  return { state: 'unknown', automatic_resend_allowed: false, manual_retry_allowed: false, requires_reconciliation: true, context_changed: ctxMismatch };
}

export function guardResend(previousState, { explicitUserRetry = false, preSendFailure = false } = {}) {
  if (previousState === 'not_sent' && preSendFailure === true && explicitUserRetry === true) {
    return { allowed: true, code: 'explicit_retry_after_confirmed_pre_send_failure' };
  }
  if (previousState === 'confirmed') return { allowed: false, code: 'already_confirmed_no_resend' };
  if (previousState === 'not_sent') return { allowed: false, code: 'manual_explicit_retry_required' };
  return { allowed: false, code: 'uncertain_or_inflight_no_resend', requires_reconciliation: true };
}

/**
 * Execute the observation ladder with an adapter providing optional tiers. Escalation happens only
 * when the current tier is missing/insufficient/throws; each call returns bytes actually passed to
 * the model layer (measured by serialized payload).
 */
export async function observeWithLadder({ question = '', targetBounds = null, viewport = null, snapshot = null, requiresVisual = false, adapter = {} } = {}) {
  const attempts = [];
  const bytesOf = value => value === undefined || value === null ? 0 : Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  let previousTierFailed = null;
  let totalBytes = 0;
  for (let i = 0; i < 3; i++) {
    const plan = planObservation({
      question, targetBounds, viewport, previousTierFailed,
      semanticAvailable: typeof adapter.readSemantic === 'function',
      requiresVisual: requiresVisual === true || adapter.requiresVisual === true,
      allowFullImage: adapter.allowFullImage !== false,
    });
    if (!plan.ok) return { ok: false, code: plan.code, attempts, bytes_to_model: totalBytes };
    const tier = plan.tier;
    try {
      let payload;
      if (tier === 'semantic') {
        const out = await adapter.readSemantic({ snapshot });
        if (!out || out.ok === false) { previousTierFailed = 'semantic'; attempts.push({ tier, ok: false, bytes: 0, code: out?.code || 'semantic_failed' }); continue; }
        payload = out;
      } else if (tier === 'targeted_crop') {
        if (typeof adapter.readTargetedCrop !== 'function') {
          previousTierFailed = 'targeted_crop';
          attempts.push({ tier, ok: false, bytes: 0, code: 'targeted_crop_unavailable' });
          continue;
        }
        const out = await adapter.readTargetedCrop({ bounds: plan.bounds, snapshot });
        if (!out || out.ok === false) { previousTierFailed = 'targeted_crop'; attempts.push({ tier, ok: false, bytes: 0, code: out?.code || 'crop_failed' }); continue; }
        payload = out;
      } else {
        if (typeof adapter.readFullImage !== 'function') return { ok: false, code: 'full_image_unavailable', attempts, bytes_to_model: totalBytes };
        const out = await adapter.readFullImage({ snapshot });
        if (!out || out.ok === false) { attempts.push({ tier, ok: false, bytes: 0, code: out?.code || 'full_image_failed' }); return { ok: false, code: 'observation_failed', attempts, bytes_to_model: totalBytes }; }
        payload = out;
      }
      const bytes = bytesOf(payload?.data ?? payload?.image ?? payload);
      totalBytes += bytes;
      attempts.push({ tier, ok: true, bytes, reason: plan.reason });
      const insufficient = typeof adapter.validateObservation === 'function' ? adapter.validateObservation(tier, payload) === false : false;
      if (!insufficient) return { ok: true, tier, payload, attempts, bytes_to_model: totalBytes, last_resort: plan.last_resort === true };
      previousTierFailed = tier;
    } catch (e) {
      previousTierFailed = tier;
      attempts.push({ tier, ok: false, bytes: 0, code: 'tier_exception', error: String(e?.message || e).slice(0, 120) });
    }
  }
  return { ok: false, code: 'observation_exhausted', attempts, bytes_to_model: totalBytes };
}
