/**
 * E41 — Router transition cost accounting and cross-device handoff guard.
 *
 * NEX records observed costs of switching to the allowed Router API fallback (real elapsed wait,
 * cold start vs warm, Router-advertised queue wait, capability rejections, recovery attempts) and
 * exposes them for Router/QA. NEX never creates economic/spending authority: cross-device handoff
 * is refused for sent/uncertain jobs and whenever Router authority/verified checkpoint is missing.
 */

export const TRANSITION_COSTS_SCHEMA = 'nex.transitionCosts.v1';

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}
function summarize(values) {
  const arr = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return { count: 0, mean: null, p50: null, p95: null, max: null };
  const sum = arr.reduce((a, b) => a + b, 0);
  return { count: arr.length, mean: Number((sum / arr.length).toFixed(2)), p50: percentile(arr, 50), p95: percentile(arr, 95), max: Number(arr[arr.length - 1].toFixed(2)) };
}

export class TransitionCostTracker {
  constructor({ now = Date.now } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this.candidates = new Map();
  }

  _bucket(candidate) {
    if (!this.candidates.has(candidate)) {
      this.candidates.set(candidate, {
        calls: 0, ok: 0, failed: 0,
        coldStartMs: [], warmMs: [], waitMs: [], queueWaitMs: [], recoveryMs: [],
        pendingFailureMs: 0, capabilityRejections: {}, skippedVisited: 0, lastOutcome: null, lastAt: null,
      });
    }
    return this.candidates.get(candidate);
  }

  record({ candidate, outcome = 'ok', elapsedMs = null, coldStart = false, queueWaitMs = null, capability = null, reason = null } = {}) {
    if (!candidate) return;
    const b = this._bucket(candidate);
    b.calls += 1;
    const ms = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0 ? Number(elapsedMs) : null;
    if (capability && typeof capability === 'object') {
      if (capability.rejected) {
        const key = capability.reason || 'capability_rejected';
        b.capabilityRejections[key] = (b.capabilityRejections[key] || 0) + 1;
      }
    }
    if (outcome === 'ok') {
      b.ok += 1;
      if (ms !== null) {
        if (coldStart) b.coldStartMs.push(ms); else b.warmMs.push(ms);
        if (b.pendingFailureMs > 0) { b.recoveryMs.push(b.pendingFailureMs + ms); b.pendingFailureMs = 0; }
      }
      if (queueWaitMs !== null && queueWaitMs !== undefined && queueWaitMs !== '' && Number.isFinite(Number(queueWaitMs)) && Number(queueWaitMs) >= 0) {
        b.queueWaitMs.push(Number(queueWaitMs));
      }
    } else {
      b.failed += 1;
      if (ms !== null) { b.warmMs.push(ms); b.pendingFailureMs += ms; }
      if (outcome !== 'capability_rejected' && reason) {
        b.capabilityRejections[reason] = (b.capabilityRejections[reason] || 0) + 1;
      }
    }
    b.lastOutcome = outcome;
    b.lastAt = new Date(this.now()).toISOString();
  }

  recordSkip(candidate, reason) {
    if (!candidate) return;
    const b = this._bucket(candidate);
    if (reason === 'visited_route_already_tried_in_fallback_chain') b.skippedVisited += 1;
    else if (reason) b.capabilityRejections[`skip:${reason}`] = (b.capabilityRejections[`skip:${reason}`] || 0) + 1;
  }

  summary() {
    const candidates = {};
    let totalCalls = 0, totalOk = 0, totalFailed = 0;
    for (const [id, b] of this.candidates) {
      totalCalls += b.calls; totalOk += b.ok; totalFailed += b.failed;
      candidates[id] = {
        calls: b.calls, ok: b.ok, failed: b.failed,
        cold_start_ms: summarize(b.coldStartMs), warm_ms: summarize(b.warmMs),
        total_elapsed_ms: summarize([...b.coldStartMs, ...b.warmMs]),
        router_queue_wait_ms: summarize(b.queueWaitMs),
        recovery_ms: summarize(b.recoveryMs),
        capability_rejections: { ...b.capabilityRejections },
        skipped_visited: b.skippedVisited,
        last_outcome: b.lastOutcome, last_at: b.lastAt,
      };
    }
    return {
      schema: TRANSITION_COSTS_SCHEMA,
      generated_at: new Date(this.now()).toISOString(),
      totals: { candidates: this.candidates.size, calls: totalCalls, ok: totalOk, failed: totalFailed },
      candidates,
      notes: [
        'elapsed_ms is measured around the actual Router API fallback fetch (cold_start = first completed transition per candidate in this process).',
        'router_queue_wait_ms only records waits explicitly advertised by Router response headers (x-model-router-queue-ms / x-queue-wait-ms); missing values remain unmeasured.',
        'Capability rejections list skipped/denied candidates (e.g. tools required but allow_tools=false).',
        'No model call is made by NEX during measurement; token/cost savings are UNKNOWN.',
      ],
    };
  }
}

/**
 * Decide whether work from one device may be handed to another device. Only never-sent work with
 * verified checkpoint/ownership and explicit Router economic authority (when spending is needed)
 * can move; sent/uncertain jobs are always blocked.
 */
export function evaluateCrossDeviceHandoff({
  job = {},
  targetDevice = null,
  nowMs = Date.now(),
  allowReadOnlyMove = true,
} = {}) {
  const origin = job.origin_device || null;
  const state = String(job.dispatch_state || 'unknown').toLowerCase();
  const target = targetDevice || null;
  if (!origin || !target || origin === 'unknown' || target === 'unknown') {
    return { allowed: false, code: 'device_identity_unknown', reason: 'origin or target device identity is unknown' };
  }
  if (origin === target) return { allowed: true, code: 'same_device' };
  if (['sent', 'in_flight', 'uncertain', 'confirmed', 'failed_after_send', 'unknown'].includes(state)) {
    return { allowed: false, code: 'uncertain_or_sent_no_cross_device_route', reason: `dispatch_state ${state} must not be automatically routed to another device` };
  }
  if (state !== 'not_sent') {
    return { allowed: false, code: 'unsupported_dispatch_state', reason: `dispatch_state ${state} is not handoff-safe` };
  }
  const economic = job.economic_authority || 'unknown';
  const spendsMoney = job.cost_bearing === true || economic === 'api-budget' || economic === 'go';
  if (spendsMoney) {
    if (economic !== 'router' || job.router_handoff_authorized !== true) {
      return { allowed: false, code: 'router_economic_authority_required', reason: 'spending handoff requires explicit Router authority; NEX cannot mint economic authority' };
    }
  } else if (job.read_only === true) {
    if (!allowReadOnlyMove) return { allowed: false, code: 'read_only_move_disabled' };
    return { allowed: true, code: 'read_only_not_sent_handoff' };
  } else if (economic !== 'router') {
    return { allowed: false, code: 'router_economic_authority_required', reason: 'non-read-only handoff requires Router authority' };
  }
  // Ownership/checkpoint rules for work execution.
  const owner = job.owner_device || origin;
  const leaseUntil = Number.isFinite(Number(job.lease_expires_at_ms)) ? Number(job.lease_expires_at_ms) : 0;
  if (owner !== target && leaseUntil > nowMs) {
    return { allowed: false, code: 'active_owner_lease', reason: `device ${owner} still owns the active lease` };
  }
  if (job.checkpoint_verified !== true) {
    return { allowed: false, code: 'checkpoint_not_verified', reason: 'only a verified checkpoint may be handed over' };
  }
  return { allowed: true, code: 'verified_not_sent_handoff', requires_router_authorization: spendsMoney };
}

/** Old owner's late response must never overwrite the current owner's result. */
export function resolveOwnerConflict({ currentOwner, currentEpoch, responseOwner, responseEpoch } = {}) {
  if (!currentOwner || !responseOwner) return { accepted: false, code: 'owner_identity_unknown' };
  if (responseOwner !== currentOwner) return { accepted: false, code: 'stale_owner_response' };
  if (Number(responseEpoch) !== Number(currentEpoch)) return { accepted: false, code: 'stale_owner_epoch' };
  return { accepted: true, code: 'current_owner_epoch' };
}
