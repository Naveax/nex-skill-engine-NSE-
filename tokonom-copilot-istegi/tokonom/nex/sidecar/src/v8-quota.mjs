/**
 * TV8-N-1225 — shared Go-pool quota visibility + safe local controls.
 * Uses policy goUsage(); never reserves separately, never auto-enables paid overflow, and
 * never claims "routed" until the target task was actually accepted and dispatch observed.
 */
import { goUsage } from './v8-policy.mjs';

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const AUTH_FAIL_CODES = new Set(['invalid_auth', 'unauthorized', 'forbidden', 'login_required', 'web_account_suspended', 'auth_expired']);
const NETWORK_FAIL_CODES = new Set(['network_failure', 'network_error', 'provider_tab_unreachable', 'fetch_failed', 'connection_issue', 'econnrefused', 'etimedout']);

function validPermissions(perms, alt) {
  if (!isObj(perms) || perms.allowedFreeAlternatives !== true) return false;
  const key = `${alt.provider}/${alt.model || 'default'}`;
  if (Array.isArray(perms.allowedAlternativeKeys) && !perms.allowedAlternativeKeys.includes(key) && !perms.allowedAlternativeKeys.includes(alt.provider)) return false;
  if (Array.isArray(perms.allowedProviders) && !perms.allowedProviders.includes(alt.provider)) return false;
  if (perms.deniedProviders?.includes?.(alt.provider)) return false;
  return true;
}

function eligibleAlternatives(input = {}) {
  const perms = isObj(input.userPermissions) ? input.userPermissions : null;
  const alts = Array.isArray(input.alternatives) ? input.alternatives : [];
  return alts.slice(0, 16).filter(a => isObj(a) && typeof a.provider === 'string' && ID_RE.test(a.provider)
    && (a.model === undefined || a.model === null || (typeof a.model === 'string' && ID_RE.test(a.model)))
    && a.free === true && a.eligible === true && a.quotaGroup === 'go' && validPermissions(perms, a))
    .map(a => ({ provider: a.provider, model: a.model || null, quotaGroup: 'go', free: true, requires_local_budget_only: true }));
}

/** Pure quota/error status evaluation from trusted local snapshots/errors. */
export function evaluateQuotaStatus(input = {}, nowMs = Date.now()) {
  const inp = isObj(input) ? input : {};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const err = isObj(inp.error) ? inp.error : inp;
  let classification = 'unknown';
  let meter = { state: 'unknown', maxUse: null, recheckAt: null };
  let waitMs = null, recheckAt = null, waitKnown = false;
  let reconcilePending = false, authorityInvalid = false, source = 'none';
  let blockedMeters = [];
  if (inp.snapshot !== undefined || inp.body !== undefined) {
    source = 'go_usage_snapshot';
    const snap = inp.snapshot ?? inp.body;
    meter = goUsage(snap, inp.sampledAt ?? inp.sampled, now);
    if (meter.state === 'blocked') {
      for (const name of ['rolling', 'weekly', 'monthly']) {
        const m = snap?.usage?.[name];
        if (m && (m.status === 'rate-limited' || m.percent === 100)) blockedMeters.push(name);
      }
      classification = blockedMeters.includes('monthly') ? 'monthly_exhausted'
        : blockedMeters.includes('weekly') ? 'weekly_exhausted'
          : 'rolling_exhausted';
      waitKnown = true; waitMs = Math.max(0, (meter.recheckAt ?? 0) - now); recheckAt = meter.recheckAt;
    } else if (meter.state === 'observed') {
      classification = 'observed';
    }
  }
  if (classification === 'unknown' || (isObj(inp.error) && inp.error !== undefined)) {
    const status = Number(Number(err.httpStatus ?? err.status ?? 0));
    const code = typeof err.code === 'string' ? err.code.toLowerCase() : '';
    if (err.authInvalid === true || status === 401 || status === 403 || AUTH_FAIL_CODES.has(code)) {
      classification = 'invalid_auth'; authorityInvalid = true; source = 'error';
      waitMs = null; recheckAt = null; waitKnown = false;
    } else if (err.networkFailure === true || NETWORK_FAIL_CODES.has(code)) {
      classification = 'network_failure'; reconcilePending = true; source = 'error';
      waitMs = null; recheckAt = null; waitKnown = false;
    } else if (status === 429 || code === 'web_rate_limited' || /rate.?limit|429/.test(code)) {
      const rawMs = err.retryAfterMs ?? (Number.isFinite(Number(err.retryAfterSeconds)) ? Number(err.retryAfterSeconds) * 1000 : null);
      source = 'error';
      if (rawMs !== null && Number.isFinite(Number(rawMs)) && Number(rawMs) > 0) {
        classification = 'rate_limited_429_retry_after';
        waitMs = Math.floor(Number(rawMs)); waitKnown = true; recheckAt = now + waitMs;
      } else {
        classification = 'rate_limited_429_unknown_wait';
        waitMs = null; waitKnown = false; recheckAt = null;
      }
    } else if (err.rateLimited === true) {
      classification = 'rate_limited_unknown_wait'; source = 'error'; waitMs = null; waitKnown = false; recheckAt = null;
    }
  }
  const eligible = eligibleAlternatives(inp);
  const targetKey = typeof inp.routeTarget === 'string' ? inp.routeTarget : null;
  const targetAccepted = inp.taskAccepted === true || inp.routeAccepted === true;
  const dispatchOk = inp.actualDispatchOk === true || inp.dispatchObserved === true;
  if (inp.networkOutcome === 'uncertain' || inp.dispatchUncertain === true) { reconcilePending = true; waitKnown = false; waitMs = null; recheckAt = null; }
  const routed = classification !== 'network_failure' && !reconcilePending && targetAccepted && dispatchOk;
  const controls = ['cancel', 'select_alternative', 'continue_without_wait'];
  let userMessage;
  if (routed) userMessage = `Yetkili geçiş gerçekten yapıldı${targetKey ? `; hedef: ${targetKey}` : ''}.`;
  else if (reconcilePending) userMessage = 'Ağ sonucu belirsiz; uzlaştırma bekleniyor.';
  else if (eligible.length) userMessage = `Henüz yönlendirilmedi. Uygun ücretsiz alternatif(ler): ${eligible.map(a => `${a.provider}/${a.model || 'default'}`).join(', ')}; kullanıcı seçimi gerekli.`;
  else if (waitKnown) userMessage = `Henüz yönlendirilmedi. Doğrulanmış bekleme: ${waitMs} ms (${classification}).`;
  else userMessage = `Henüz yönlendirilmedi. Bekleme süresi bilinmiyor (${classification}).`;
  return {
    schema: 'nex.v8.quotaStatus.v1', mode: inp.mode || 'off', generated_at_ms: now,
    classification, state: classification === 'observed' ? 'observed' : classification === 'unknown' ? 'unknown' : 'blocked_or_error',
    meter, blocked_meters: blockedMeters, source,
    wait_ms: waitKnown ? waitMs : null, wait_known: waitKnown, recheck_at: waitKnown ? recheckAt : null,
    unknown_wait: !waitKnown, authority_invalid: authorityInvalid,
    network_outcome: reconcilePending ? 'uncertain_reconcile_pending' : (classification === 'network_failure' ? 'failed' : 'ok'),
    reconciliation_pending: reconcilePending,
    eligible_free_alternatives: eligible,
    routed: routed === true, routed_basis: routed ? 'target_accepted_and_dispatch_observed' : 'none',
    target_task_accepted: targetAccepted, dispatch_observed: dispatchOk,
    sharing: 'router_shared_go_pool_state_only', separate_reservation_made: false,
    auto_paid_allowed: false, paid_fallback_authorized: false, spending_authorized: false,
    controls, user_message: userMessage,
    extra_provider_calls: 0, extra_reservations: 0,
  };
}

export class V8QuotaController {
  constructor({ now = Date.now } = {}) { this._now = typeof now === 'function' ? now : Date.now; this.reset(); }
  reset() { this.snapshot = null; this.sampledAt = null; this.error = null; this.alternatives = []; this.userPermissions = null; this.selection = null; this.taskAccepted = false; this.dispatchObserved = false; this.cancelled = false; this.baselineContinue = false; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  evaluate(input = {}) {
    const inp = isObj(input) ? input : {};
    if (inp.snapshot !== undefined || inp.body !== undefined) { this.snapshot = inp.snapshot ?? inp.body; this.sampledAt = inp.sampledAt ?? inp.sampled ?? null; this.error = null; }
    if (inp.error !== undefined) this.error = inp.error;
    if (inp.clearError === true) this.error = null;
    if (Array.isArray(inp.alternatives)) this.alternatives = inp.alternatives.slice(0, 16);
    if (inp.userPermissions !== undefined) this.userPermissions = inp.userPermissions;
    const now = Number.isSafeInteger(inp.nowMs) ? inp.nowMs : Number.isSafeInteger(inp.now) ? inp.now : this._nowMs();
    const base = evaluateQuotaStatus({
      snapshot: this.snapshot, sampledAt: this.sampledAt, error: this.error,
      alternatives: this.alternatives, userPermissions: this.userPermissions,
      taskAccepted: this.taskAccepted, dispatchObserved: this.dispatchObserved,
      routeTarget: this.selection ? `${this.selection.provider}/${this.selection.model || 'default'}` : null,
    }, now);
    return {
      ...base, selected_alternative: this.selection ? { ...this.selection } : null,
      cancelled: this.cancelled, baseline_continue: this.baselineContinue,
    };
  }
  control(action, body = {}) {
    const b = isObj(body) ? body : {};
    const act = String(action || b.action || '').trim();
    if (act === 'cancel') {
      this.cancelled = true; this.selection = null; this.taskAccepted = false; this.dispatchObserved = false;
      return { ok: true, action: 'cancel', cancelled: true, selected_alternative: null, routed: false, reservation_released: false, separate_reservation_made: false, note: 'No local reservation was made; shared Router pool state is unchanged.' };
    }
    if (act === 'continue_without_wait' || act === 'continue') {
      this.baselineContinue = true; this.selection = null; this.taskAccepted = false; this.dispatchObserved = false; this.cancelled = false;
      return { ok: true, action: 'continue_without_wait', baseline_continue: true, selected_alternative: null, routed: false, auto_paid_allowed: false, spending_authorized: false };
    }
    if (act === 'select_alternative' || act === 'select') {
      if (b.alternatives !== undefined) { this.alternatives = Array.isArray(b.alternatives) ? b.alternatives.slice(0, 16) : []; }
      if (b.userPermissions !== undefined) this.userPermissions = b.userPermissions;
      const eligible = eligibleAlternatives({ alternatives: this.alternatives, userPermissions: this.userPermissions });
      const picked = eligible.find(a => a.provider === b.provider && (b.model === undefined || (a.model || null) === (b.model || null)));
      if (!picked) return { ok: false, code: 'alternative_not_eligible_or_not_permitted', eligible_free_alternatives: eligible, selected_alternative: null, routed: false };
      this.selection = picked; this.cancelled = false; this.baselineContinue = false; this.taskAccepted = false; this.dispatchObserved = false;
      return { ok: true, action: 'select_alternative', selected_alternative: { ...picked }, task_accepted: false, dispatch_observed: false, routed: false, note: 'Alternative selected; routed is shown only after target task acceptance and observed dispatch.' };
    }
    if (act === 'accept_target' || act === 'target_result') {
      if (!this.selection) return { ok: false, code: 'no_alternative_selected', routed: false };
      this.taskAccepted = b.taskAccepted === true;
      this.dispatchObserved = b.dispatchObserved === true && b.actualDispatchOk !== false;
      const routed = this.taskAccepted && this.dispatchObserved;
      return { ok: true, action: 'accept_target', selected_alternative: { ...this.selection }, task_accepted: this.taskAccepted, dispatch_observed: this.dispatchObserved, routed, unknown_dispatch: !this.dispatchObserved && !this.taskAccepted, auto_paid_allowed: false };
    }
    return { ok: false, code: 'unknown_quota_control_action' };
  }
}

export default { evaluateQuotaStatus, V8QuotaController };
