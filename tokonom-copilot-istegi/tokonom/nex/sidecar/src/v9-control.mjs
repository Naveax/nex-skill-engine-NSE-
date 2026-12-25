/**
 * TV9-N-1225 — output budget, completion/acceptance gate, pre-work cost estimate and retry/reconcile
 * controls. All pure local logic built on adapted V9 policy; never decrements V8 reservations twice,
 * never authorizes paid work, and keeps local/estimated/real cost columns separate.
 */
import crypto from 'node:crypto';
import { budget, nextStep } from './v9-policy.mjs';
import { V9EvidenceReporter } from './v9-report.mjs';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const nat = n => Number.isSafeInteger(n) && n >= 0;
const money = n => Number.isFinite(n) && n >= 0;
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

function sanitizeBudgetInput(s) {
  if (!isObj(s)) return null;
  const keys = ['remaining', 'inputCost', 'reserve', 'fixedLocal', 'modelCost', 'perToken', 'minOut', 'maxOut'];
  const out = {};
  for (const k of keys) if (nat(s[k])) out[k] = s[k];
  if (s.verifiedTemplate === true) out.verifiedTemplate = true;
  return out;
}

export class V9BudgetController {
  constructor({ now = Date.now } = {}) { this._now = typeof now === 'function' ? now : Date.now; this.last = null; this.counters = { plans: 0, holds: 0, v8_reservation_mutations: 0 }; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  plan(input = {}) {
    this.counters.plans += 1;
    const b = isObj(input) ? input : {};
    const sanitized = sanitizeBudgetInput(b.budgetInput ?? b);
    const res = sanitized ? budget(sanitized) : { action: 'unknown' };
    const requiredKeys = ['remaining', 'inputCost', 'reserve', 'fixedLocal', 'modelCost', 'perToken', 'minOut', 'maxOut'];
    const missing = sanitized ? requiredKeys.filter(k => !nat(sanitized[k])) : requiredKeys.slice();
    if (!sanitized?.perToken) missing.push('perToken');
    if (!sanitized?.minOut) missing.push('minOut');
    if (sanitized && sanitized.maxOut < sanitized.minOut) missing.push('maxOut<minOut');
    const verifiedCost = money(b.verifiedCost) && b.verifiedCostVerified === true ? Number(b.verifiedCost) : null;
    const action = res.action, cap = action === 'review' && nat(res.cap) ? res.cap : null;
    if (action === 'hold') this.counters.holds += 1;
    const reasons = {
      hold: action === 'hold' ? 'output_budget_insufficient_reserve_or_cap_below_min' : null,
      unknown: 'price_or_budget_fields_unknown',
      local: 'verified_local_template_cheaper_within_budget',
      review: 'output_cap_computed_within_reserve',
    };
    const out = {
      ok: true, schema: 'nex.v9.budgetPlan.v1', action, cap, advisory_only: true,
      spending_authorized: false, budget_authority: 'existing_local_budget_conditions_only',
      v8_reservation_touched: false, double_decrement: false, v8_reservation_mutations: 0,
      missing_fields: [...new Set(missing)].filter(k => k !== 'maxOut<minOut' || missing.includes('maxOut<minOut')),
      verified_cost: verifiedCost, verified_cost_known: verifiedCost !== null, cost_status: verifiedCost !== null ? 'locally_verified_input' : 'UNKNOWN',
      wait_reason: action === 'hold' ? reasons.hold : action === 'unknown' ? reasons.unknown : null,
      user_message: action === 'hold' ? 'Model çıktı bütçesi yetersiz (rezerv korunuyor); yarım yama veya sessiz kırpma yapılmayacak.'
        : action === 'unknown' ? 'Fiyat/bütçe alanları eksik: bilinmeyen değerler null, yeni ücretli iş yok.'
          : action === 'local' ? 'Doğrulanmış yerel şablon bütçe içinde ve daha düşük maliyetli.'
            : `İnceleme gerekli; önerilen çıktı üst sınırı ${cap} (bağlayıcı değil).`,
      evaluated_at_ms: this._nowMs(),
    };
    this.last = out;
    return out;
  }
  status() { return { ...this.counters, last: this.last, v8_reservation_mutations: 0, double_decrement: false }; }
}

export class V9CompletionController {
  constructor({ now = Date.now } = {}) { this._now = typeof now === 'function' ? now : Date.now; this.last = null; this.lastState = null; this.counters = { evaluations: 0, stop_optional: 0, continue_required: 0, holds: 0, replans: 0 }; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _sanitize(s) {
    if (!isObj(s)) return null;
    const out = {};
    for (const k of ['authorized', 'settled', 'regression', 'accepted', 'independent', 'current', 'delivered', 'progress', 'repeated']) if (typeof s[k] === 'boolean') out[k] = s[k];
    for (const k of ['openItems', 'failures', 'maxFailures']) if (nat(s[k])) out[k] = s[k];
    for (const k of ['openRequest', 'openTest', 'openDelivery', 'securityCheckOpen', 'uncertainExternalTxn', 'remainingFieldsInsufficient']) if (s[k] === true) out[k] = true;
    return out;
  }
  evaluate(input = {}) {
    this.counters.evaluations += 1;
    const raw = isObj(input.state) ? input.state : input;
    const s = this._sanitize(raw) || {};
    const missingTests = Array.isArray(input.missingTests) ? input.missingTests.slice(0, 64).filter(x => typeof x === 'string' && ID_RE.test(x)) : [];
    let next = nextStep(s);
    let stopAllowed = next === 'stop-optional';
    let blockingReason = null;
    if (s.uncertainExternalTxn === true || s.settled === false) blockingReason = 'uncertain_external_transaction';
    else if (s.openRequest === true) blockingReason = 'open_request';
    else if (s.openTest === true || missingTests.length > 0) blockingReason = 'open_test';
    else if (s.openDelivery === true) blockingReason = 'open_delivery';
    else if (s.securityCheckOpen === true) blockingReason = 'security_check_open';
    if (blockingReason) { stopAllowed = false; if (next === 'stop-optional') next = blockingReason === 'uncertain_external_transaction' ? 'hold' : 'baseline'; }
    let continuationPoint = null;
    if (s.remainingFieldsInsufficient === true) {
      continuationPoint = 'sha256:' + sha(JSON.stringify(Object.keys(s).sort().map(k => [k, s[k]])));
      stopAllowed = false; if (next === 'stop-optional') next = 'baseline';
    }
    if (next === 'stop-optional') this.counters.stop_optional += 1;
    else this.counters.continue_required += 1;
    if (next === 'hold') this.counters.holds += 1;
    if (next === 'replan') this.counters.replans += 1;
    const verifiedCost = money(input.verifiedCost) && input.verifiedCostVerified === true ? Number(input.verifiedCost) : null;
    const out = {
      ok: true, schema: 'nex.v9.completion.v1', next_step: next, action: next === 'stop-optional' ? 'stop-optional' : next,
      stop_optional_allowed: stopAllowed, continue_required: !stopAllowed, blocking_reason: blockingReason,
      missing_tests: missingTests, continuation_point: continuationPoint, integrity_preserved: true,
      verified_cost: verifiedCost, verified_cost_known: verifiedCost !== null, cost_status: verifiedCost !== null ? 'locally_verified_input' : 'UNKNOWN',
      evaluation_only: true, truthy_inputs_not_grants: true,
      user_message: next === 'stop-optional' ? 'Kabul tamamlandı; yalnız isteğe bağlı sonraki turlar durdurulabilir.'
        : next === 'hold' ? `Devam koşulu sağlanmadı (${blockingReason || 'yetki/kanıt/bütçe/deneme sınırı'}); açık iş varsa kapatılmaz.`
          : next === 'replan' ? 'Aynı hatada ilerleme yok; sınırlı yeniden planlama gerekli.'
            : `Kabul tamamlanmadı; devam gerekli${missingTests.length ? `; eksik test: ${missingTests.join(', ')}` : ''}.`,
      evaluated_at_ms: this._nowMs(),
    };
    this.last = out; this.lastState = s;
    return out;
  }
  status() { return { ...this.counters, last: this.last, last_state_keys: this.lastState ? Object.keys(this.lastState).sort() : [] }; }
  /** W03 report orchestrator helper binding local evidence reporter. */
  buildEvidenceReport(opts, reportOpts = {}) { return new V9EvidenceReporter(opts).buildReport(reportOpts); }
}

export class V9CostEstimator {
  constructor({ now = Date.now } = {}) { this._now = typeof now === 'function' ? now : Date.now; this.counters = { estimates: 0 }; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  estimate(input = {}) {
    this.counters.estimates += 1;
    const s = isObj(input) ? input : {};
    const required = ['productionOut', 'verificationOut', 'cacheMissIn', 'cacheHitIn', 'recoveryOut', 'priceOutPerMTok', 'priceInPerMTok', 'priceCacheHitPerMTok', 'fixedVerification', 'fixedRecovery'];
    const unknown = required.filter(k => !money(s[k]));
    const known = k => money(s[k]);
    const val = k => known(k) ? Number(s[k]) : null;
    const production_cost = known('productionOut') && known('priceOutPerMTok') ? Number(((Number(s.productionOut) * Number(s.priceOutPerMTok)) / 1e6).toFixed(6)) : null;
    const verification_cost = known('verificationOut') && known('priceOutPerMTok') && known('fixedVerification') ? Number(((Number(s.verificationOut) * Number(s.priceOutPerMTok)) / 1e6 + Number(s.fixedVerification)).toFixed(6)) : null;
    const cache_cost = known('cacheMissIn') && known('cacheHitIn') && known('priceInPerMTok') && known('priceCacheHitPerMTok') ? Number(((Number(s.cacheMissIn) * Number(s.priceInPerMTok) + Number(s.cacheHitIn) * Number(s.priceCacheHitPerMTok)) / 1e6).toFixed(6)) : null;
    const recovery_cost = known('recoveryOut') && known('priceOutPerMTok') && known('fixedRecovery') ? Number(((Number(s.recoveryOut) * Number(s.priceOutPerMTok)) / 1e6 + Number(s.fixedRecovery)).toFixed(6)) : null;
    const total_cost = [production_cost, verification_cost, cache_cost, recovery_cost].every(v => v !== null) ? Number((production_cost + verification_cost + cache_cost + recovery_cost).toFixed(6)) : null;
    const budgetInput = isObj(s.budgetInput) ? s.budgetInput : null;
    let b = null;
    if (budgetInput) { try { b = budget(sanitizeBudgetInput(budgetInput)); } catch { b = { action: 'unknown' }; } }
    const components = { production_tokens: val('productionOut'), verification_tokens: val('verificationOut'), cache_miss_tokens: val('cacheMissIn'), cache_hit_tokens: val('cacheHitIn'), recovery_tokens: val('recoveryOut'), production_cost, verification_cost, cache_cost, recovery_cost, total_cost };
    for (const k of Object.keys(components)) if (components[k] === null) components[k] = null;
    return {
      ok: true, schema: 'nex.v9.costEstimate.v1', components,
      unknown_fields: unknown, unknown_count: unknown.length, total_cost,
      cost_known: total_cost !== null, unit: typeof s.unit === 'string' && /^[A-Za-z0-9_.-]{1,24}$/.test(s.unit) ? s.unit : 'opaque-unit',
      budget_action: b ? b.action : 'unknown', budget_cap: b && nat(b.cap) ? b.cap : null,
      source_columns: {
        local_observed: { latency_or_counter_only: true, cost: null, note: 'Observed local counters are not money.' },
        estimated: { model_cost: total_cost, basis: 'Caller-supplied prices in opaque unit; NOT a real invoice and not a Go cash charge.', complete: total_cost !== null },
        real: { invoice: null, cash_usd: 'UNKNOWN', go_quota: 'UNKNOWN', subscription: 'UNKNOWN', provider_billing: 'UNKNOWN' },
      },
      real_billing: 'UNKNOWN', cash_usd: 'UNKNOWN', go_quota: 'UNKNOWN', subscription: 'UNKNOWN',
      reservation_touched: false, v8_reservation_mutations: 0, evaluated_at_ms: this._nowMs(),
    };
  }
  status() { return { ...this.counters }; }
}

export class V9RetryController {
  constructor({ now = Date.now, defaultMaxRetries = 2 } = {}) { this._now = typeof now === 'function' ? now : Date.now; this.defaultMaxRetries = Math.max(0, Math.min(10, nat(defaultMaxRetries) ? defaultMaxRetries : 2)); this.failures = new Map(); this.uncertain = new Set(); this.sent = new Set(); this.counters = { evaluations: 0, failures: 0, replans: 0, holds: 0, uncertain: 0, reconciles: 0, duplicate_send_prevented: 0, revision_resets: 0 }; }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _validKey(k) { return typeof k === 'string' && ID_RE.test(k); }
  _max(n) { return nat(n) ? Math.min(10, n) : this.defaultMaxRetries; }
  recordFailure(body = {}) {
    const key = body.key ?? body.jobId ?? body.id;
    const errorCode = body.errorCode ?? body.error;
    const revision = body.revision;
    if (!this._validKey(key) || typeof errorCode !== 'string' || !ID_RE.test(errorCode) || !nat(revision)) return { ok: false, code: 'invalid_retry_failure_input' };
    const maxRetries = this._max(body.maxRetries);
    const prev = this.failures.get(key) || null;
    const same = prev && prev.errorCode === errorCode && prev.revision === revision;
    if (prev && !same) this.counters.revision_resets += 1;
    const attempts = same ? prev.attempts + 1 : 1;
    const rec = { key, errorCode, revision, maxRetries, attempts, updated_at_ms: this._nowMs() };
    this.failures.set(key, rec); this.counters.failures += 1;
    const exhausted = attempts >= maxRetries;
    if (exhausted) this.counters.holds += 1;
    return { ok: true, key, error_code: errorCode, revision, attempts, max_retries: maxRetries, remaining: Math.max(0, maxRetries - attempts), exhausted, allow_retry: !exhausted, new_evaluation: !same, action: exhausted ? 'hold' : 'replan', duplicate_send_prevented: this.uncertain.has(key), evaluated_at_ms: rec.updated_at_ms };
  }
  evaluate(body = {}) {
    this.counters.evaluations += 1;
    const key = body.key ?? body.jobId ?? body.id;
    if (this._validKey(key) && this.sent.has(key)) { this.counters.duplicate_send_prevented += 1; return { ok: true, key, action: 'hold', allow_retry: false, code: 'already_sent_no_duplicate_send', duplicate_send_prevented: true, remaining: 0 }; }
    if (this._validKey(key) && this.uncertain.has(key)) { this.counters.duplicate_send_prevented += 1; return { ok: true, key, action: 'hold', allow_retry: false, code: 'ack_uncertain_reconcile_required', reconcile_required: true, duplicate_send_prevented: true, remaining: 0 }; }
    const revision = body.revision;
    const errorCode = body.errorCode ?? body.error;
    const maxRetries = this._max(body.maxRetries);
    const prev = this._validKey(key) ? this.failures.get(key) || null : null;
    if (prev && nat(revision) && revision !== prev.revision) {
      return { ok: true, key, action: 'baseline', allow_retry: true, remaining: maxRetries, new_revision_new_evaluation: true, previous_revision: prev.revision, revision, duplicate_send_prevented: false };
    }
    if (!prev) return { ok: true, key: this._validKey(key) ? key : null, action: 'baseline', allow_retry: true, remaining: maxRetries, new_evaluation: true, duplicate_send_prevented: false };
    const sameError = errorCode === undefined || errorCode === prev.errorCode;
    if (!sameError) return { ok: true, key, action: 'baseline', allow_retry: true, remaining: maxRetries, new_evaluation: true, previous_error: prev.errorCode, duplicate_send_prevented: false };
    if (nat(revision) && revision !== prev.revision) return { ok: true, key, action: 'baseline', allow_retry: true, remaining: maxRetries, new_revision_new_evaluation: true, previous_revision: prev.revision, revision, duplicate_send_prevented: false };
    const remaining = Math.max(0, maxRetries - prev.attempts);
    const allow = remaining > 0;
    if (!allow) this.counters.holds += 1; else this.counters.replans += 1;
    return { ok: true, key, action: allow ? 'replan' : 'hold', allow_retry: allow, remaining, attempts: prev.attempts, max_retries: maxRetries, error_code: prev.errorCode, revision: prev.revision, code: allow ? 'bounded_retry_available' : 'retry_limit_reached', duplicate_send_prevented: false };
  }
  markUncertain(body = {}) {
    const key = body.key ?? body.jobId ?? body.id;
    if (!this._validKey(key)) return { ok: false, code: 'invalid_retry_key' };
    this.uncertain.add(key); this.counters.uncertain += 1;
    return { ok: true, key, action: 'hold', allow_retry: false, reconcile_required: true, duplicate_send_prevented: true, code: 'ack_uncertain_reconcile_required' };
  }
  reconcile(body = {}) {
    const key = body.key ?? body.jobId ?? body.id;
    if (!this._validKey(key)) return { ok: false, code: 'invalid_retry_key' };
    if (body.outcome !== 'sent' && body.outcome !== 'not_sent') return { ok: false, code: 'explicit_outcome_required' };
    if (!this.uncertain.has(key)) return { ok: false, code: 'not_uncertain', key };
    this.uncertain.delete(key); this.counters.reconciles += 1;
    if (body.outcome === 'sent') { this.sent.add(key); return { ok: true, key, reconciled: 'sent', allow_retry: false, duplicate_send_prevented: true, code: 'sent_no_duplicate_send' }; }
    return { ok: true, key, reconciled: 'not_sent', allow_retry: true, duplicate_send_prevented: true };
  }
  cancel(body = {}) {
    const key = body.key ?? body.jobId ?? body.id;
    if (!this._validKey(key)) return { ok: false, code: 'invalid_retry_key' };
    this.failures.delete(key); this.uncertain.delete(key);
    return { ok: true, key, canceled: true, user_reason_required: false };
  }
  isBlocked(key) { return this._validKey(key) && (this.uncertain.has(key) || this.sent.has(key)); }
  status() { return { ...this.counters, failure_entries: this.failures.size, uncertain_keys: this.uncertain.size, sent_keys: this.sent.size, bounded_max_retries: 10 }; }
}

export default { V9BudgetController, V9CompletionController, V9CostEstimator, V9RetryController };
