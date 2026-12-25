/**
 * V5 E67/E68 — quota knowledge, reset trust and exhaustion visibility for NEX web quotas.
 *
 * - Keeps provider response, permitted official info and local estimates separate.
 * - Reset times always carry source, confidence, observation time, clock-skew handling and a
 *   recheck condition. No universal 5h/24h reset constant is assumed; unknown stays unknown.
 * - Distinguishes 429, login requirement, account limit, connection problem and unknown send.
 * - Exhaustion notices only claim "routed" after an authorized transition actually starts; paid
 *   fallback is never authorized by NEX and client claims cannot grant it.
 */
import crypto from 'node:crypto';
import { parseQuotaHints } from './quota.mjs';

export const QUOTA_KNOWLEDGE_SCHEMA = 'nex.quotaKnowledge.v1';
export const QUOTA_FAILURE_STATES = Object.freeze([
  'quota_429', 'login_required', 'account_limit', 'connection_issue', 'unknown_send', 'permission_denied', 'none',
]);

const LOGIN_CODES = new Set(['login_required', 'auth_required', 'provider_auth_required', 'session_expired', 'not_logged_in', 'http_401', 'unauthorized', 'session_ended', 'web_session_expired']);
const ACCOUNT_CODES = new Set(['web_account_suspended', 'account_suspended', 'account_limit', 'plan_limit', 'credits_exhausted', 'insufficient_credits', 'points_limit', 'free_usage_limit_reached', 'web_account_limit']);
const CONNECTION_CODES = new Set(['web_timeout', 'reply_timeout', 'extension_unavailable', 'extension_disconnected', 'extension_replaced', 'too_many_tasks', 'provider_tab_missing', 'provider_tab_unreachable', 'tab_unreachable', 'tab_closed', 'navigation_failed', 'cdp_error', 'web_error', 'http_503', 'service_unavailable', 'upstream_unavailable', 'first_token_timeout', 'network_error', 'connection_lost', 'timeout']);
const QUOTA_CODES = new Set(['web_rate_limited', 'web_quota_exhausted', 'rate_limited', 'quota_exhausted', 'http_429', 'too_many_requests', 'web_rate_limit_reached']);
const PERMISSION_CODES = new Set(['permission_denied', 'forbidden', 'http_403']);

function iso(ms) { return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null; }
function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function cleanHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k).toLowerCase();
    if (['retry-after', 'x-reset-at', 'reset-at', 'x-ratelimit-reset', 'x-model-router-next-eligible-at', 'x-next-eligible-at'].includes(key)) {
      out[key] = String(Array.isArray(v) ? v[0] : v).slice(0, 80);
    }
  }
  return out;
}

/**
 * Derive reset knowledge from one of three explicitly separated sources.
 * Inputs:
 *  - providerResponse: {status, message, headers?, body?, extra?, observed_at_ms?, clock_skew_ms?}
 *  - officialInfo: {authority:'official', reset_at?|retry_after_seconds?, observed_at_ms, source_url?}
 *  - localEstimate: {seconds?, method?}
 */
export function buildResetKnowledge(input = {}, opts = {}) {
  const nowMs = num(opts.nowMs ?? input.nowMs) ?? Date.now();
  const maxSkewMs = Math.max(0, num(opts.maxSkewMs ?? input.maxSkewMs) ?? 300000);
  const officialMaxAgeMs = Math.max(1000, num(opts.officialMaxAgeMs) ?? 86400000);
  const ignored = [];
  const base = {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    observed_at_ms: nowMs,
    observed_at: iso(nowMs),
    clock_skew_ms: 0,
    clock_skew_within_limit: true,
    max_clock_skew_ms: maxSkewMs,
    recheck_at_ms: nowMs + 60000,
    recheck_condition: 'recheck_after_next_provider_response_or_before_next_dispatch',
    trustworthy: false,
    usable_for_user: false,
  };

  // 1) Provider response (headers/body/extra parsed from an actual provider or bridge error).
  const pr = input.providerResponse;
  if (pr && typeof pr === 'object') {
    const observedAt = num(pr.observed_at_ms) ?? nowMs;
    const skewRaw = num(pr.clock_skew_ms);
    const skewMs = skewRaw !== null ? skewRaw : (nowMs - observedAt);
    const headers = cleanHeaders(pr.headers);
    const body = pr.body && typeof pr.body === 'object' ? pr.body : {};
    const bodyErr = body.error && typeof body.error === 'object' ? body.error : {};
    const bodyMeta = bodyErr.meta && typeof bodyErr.meta === 'object' ? bodyErr.meta : {};
    const extra = { ...(pr.extra && typeof pr.extra === 'object' ? pr.extra : {}) };
    if (headers['retry-after'] !== undefined && extra.retryAfterSeconds === undefined && extra.retry_after_seconds === undefined) extra.retryAfterSeconds = headers['retry-after'];
    for (const k of ['x-reset-at', 'reset-at', 'x-ratelimit-reset', 'x-model-router-next-eligible-at', 'x-next-eligible-at']) {
      if (headers[k] !== undefined && extra.reset_at === undefined && extra.resetAt === undefined) extra.resetAt = headers[k];
    }
    for (const k of ['retry_after_seconds', 'retryAfterSeconds', 'reset_at', 'next_eligible_at', 'resetAt']) {
      if (bodyMeta[k] !== undefined && extra[k] === undefined) extra[k] = bodyMeta[k];
    }
    const message = String(pr.message || bodyErr.message || '').slice(0, 1000);
    const hints = parseQuotaHints({ message, extra }, observedAt);
    // Manual header numeric retry-after (could be seconds) if parseQuotaHints did not capture it.
    let retrySeconds = hints.retryAfterSeconds;
    let resetAtMs = hints.resetAtMs;
    if (retrySeconds === null && resetAtMs === null && headers['retry-after'] !== undefined) {
      const raw = String(headers['retry-after']).trim();
      if (/^\d+$/.test(raw)) retrySeconds = Number(raw);
      else { const parsed = Date.parse(raw); if (Number.isFinite(parsed)) resetAtMs = parsed; }
    }
    if (retrySeconds !== null || resetAtMs !== null) {
      const atMs = resetAtMs !== null ? resetAtMs : (observedAt + retrySeconds * 1000);
      const skewOk = Math.abs(skewMs) <= maxSkewMs;
      const remaining = Math.max(0, Math.ceil((atMs - nowMs) / 1000));
      const past = atMs <= nowMs;
      const trustworthy = skewOk && !past;
      return {
        ...base,
        source: 'provider_response',
        known: true,
        trustworthy,
        usable_for_user: trustworthy,
        at_ms: atMs,
        at: iso(atMs),
        seconds_remaining: remaining,
        reset_kind: hints.resetKind || (resetAtMs !== null ? 'reset_at' : 'seconds'),
        confidence: trustworthy ? (hints.confidence === 'unknown' ? 'high' : hints.confidence) : (past ? 'expired' : 'low'),
        observed_at_ms: observedAt,
        observed_at: iso(observedAt),
        clock_skew_ms: skewMs,
        clock_skew_within_limit: skewOk,
        recheck_at_ms: Math.min(atMs, nowMs + 60000),
        recheck_condition: past ? 'reset_time_passed_recheck_with_provider' : (skewOk ? 'recheck_at_reset_or_before_next_dispatch' : 'clock_skew_exceeded_recheck_from_provider'),
        evidence: hints.evidence || 'provider_response_reset_hint',
        ...(past ? { reason: 'reset_time_already_passed' } : {}),
        ...(!skewOk ? { reason: 'clock_skew_exceeds_limit' } : {}),
      };
    }
    // Provider responded with a limit but no reset field: known limit, unknown reset time.
    return {
      ...base,
      source: 'provider_response',
      known: false,
      trustworthy: false,
      usable_for_user: false,
      at_ms: null, at: null, seconds_remaining: null, reset_kind: 'unknown_reset',
      confidence: 'unknown',
      observed_at_ms: observedAt, observed_at: iso(observedAt), clock_skew_ms: skewMs,
      clock_skew_within_limit: Math.abs(skewMs) <= maxSkewMs,
      recheck_condition: 'recheck_after_next_provider_response; no trustworthy reset time was provided',
      evidence: hints.evidence || 'provider_response_without_reset_hint',
    };
  }

  // 2) Permitted official information (must be explicitly marked official, with observation time).
  if (input.officialInfo && typeof input.officialInfo === 'object') {
    const oi = input.officialInfo;
    const permitted = oi.authority === 'official' || oi.permitted === true;
    if (!permitted) {
      ignored.push('untrusted_official_info_claim');
    } else {
      const observedAt = num(oi.observed_at_ms);
      let atMs = null;
      if (oi.reset_at !== undefined && oi.reset_at !== null) {
        const p = typeof oi.reset_at === 'number' ? oi.reset_at : Date.parse(String(oi.reset_at));
        if (Number.isFinite(p)) atMs = p;
      } else if (num(oi.retry_after_seconds) !== null && observedAt !== null) {
        atMs = observedAt + num(oi.retry_after_seconds) * 1000;
      }
      if (observedAt === null || atMs === null) {
        return {
          ...base, source: 'official_info', known: false, trustworthy: false, usable_for_user: false,
          at_ms: null, at: null, seconds_remaining: null, reset_kind: 'unknown_reset', confidence: 'unknown',
          observed_at_ms: observedAt, observed_at: iso(observedAt),
          recheck_condition: 'official_info_incomplete_recheck_with_provider',
          reason: observedAt === null ? 'observation_time_missing' : 'reset_time_missing',
          ignored_untrusted_sources: ignored,
        };
      }
      const age = nowMs - observedAt;
      const skewMs = num(oi.clock_skew_ms) ?? Math.max(0, -age); // observation in future = device clock skew suspicion
      const skewOk = Math.abs(skewMs) <= maxSkewMs;
      const stale = age > officialMaxAgeMs;
      const past = atMs <= nowMs;
      const trustworthy = skewOk && !stale && !past;
      const remaining = Math.max(0, Math.ceil((atMs - nowMs) / 1000));
      return {
        ...base,
        source: 'official_info',
        known: true,
        trustworthy,
        usable_for_user: trustworthy,
        at_ms: atMs, at: iso(atMs), seconds_remaining: remaining,
        reset_kind: oi.reset_at !== undefined ? 'official_reset_at' : 'official_retry_after',
        confidence: trustworthy ? (oi.verified === true ? 'high' : 'medium') : 'low',
        observed_at_ms: observedAt, observed_at: iso(observedAt),
        clock_skew_ms: skewMs, clock_skew_within_limit: skewOk,
        recheck_at_ms: Math.min(atMs, nowMs + 60000),
        recheck_condition: stale ? 'official_info_stale_recheck_with_provider' : (skewOk ? 'recheck_at_reset_or_before_next_dispatch' : 'clock_skew_exceeded_recheck_from_provider'),
        source_ref: typeof oi.source_ref === 'string' ? oi.source_ref.slice(0, 120) : null,
        ignored_untrusted_sources: ignored,
        ...(stale ? { reason: 'official_info_stale' } : (!skewOk ? { reason: 'clock_skew_exceeds_limit' } : (past ? { reason: 'reset_time_already_passed' } : {}))),
      };
    }
  }

  // 3) Local estimate: always labelled low-trust and never shown as a reliable time.
  if (input.localEstimate && typeof input.localEstimate === 'object') {
    const estSec = num(input.localEstimate.seconds);
    const observedAt = num(input.localEstimate.observed_at_ms) ?? nowMs;
    return {
      ...base,
      source: 'local_estimate',
      known: estSec !== null,
      trustworthy: false,
      usable_for_user: false,
      at_ms: null,
      at: null,
      estimated_at_ms: estSec !== null ? observedAt + estSec * 1000 : null,
      estimated_at: estSec !== null ? iso(observedAt + estSec * 1000) : null,
      seconds_remaining: estSec !== null ? Math.max(0, estSec) : null,
      reset_kind: 'local_estimate',
      confidence: 'low',
      observed_at_ms: observedAt, observed_at: iso(observedAt),
      recheck_condition: 'local_estimate_not_trustworthy_recheck_with_provider_or_official_info',
      evidence: typeof input.localEstimate.method === 'string' ? input.localEstimate.method.slice(0, 120) : 'local_estimate',
      ignored_untrusted_sources: ignored,
    };
  }

  return {
    ...base, source: 'none', known: false, trustworthy: false, usable_for_user: false,
    at_ms: null, at: null, seconds_remaining: null, reset_kind: 'unknown_reset', confidence: 'unknown',
    recheck_condition: 'recheck_after_next_provider_response', ignored_untrusted_sources: ignored,
  };
}

/** Classify a provider/bridge event into distinct quota/auth/network/unknown-send states. */
export function classifyQuotaFailure(input = {}, opts = {}) {
  const nowMs = num(opts.nowMs ?? input.nowMs) ?? Date.now();
  const extra = input.extra && typeof input.extra === 'object' ? input.extra : {};
  const code = String(input.code || extra.code || '').toLowerCase();
  const status = num(input.status ?? input.statusCode ?? extra.statusCode);
  const sent = input.sent === true || extra.sent === true;
  const uncertain = input.uncertain === true || extra.uncertain === true || code === 'uncertain' || code === 'send_uncertain';
  const message = String(input.message || '').slice(0, 1000);
  let state;
  if (uncertain) state = 'unknown_send';
  else if (QUOTA_CODES.has(code) || status === 429) state = 'quota_429';
  else if (LOGIN_CODES.has(code)) state = 'login_required';
  else if (ACCOUNT_CODES.has(code)) state = 'account_limit';
  else if (PERMISSION_CODES.has(code)) state = 'permission_denied';
  else if (CONNECTION_CODES.has(code) || code === 'network_or_transient') state = 'connection_issue';
  else if (/rate limit|too many requests|quota|usage limit|limit reached|kota/i.test(message) && !/login|sign in|session/i.test(message)) state = 'quota_429';
  else if (/sign in|log in|login|session expired/i.test(message)) state = 'login_required';
  else if (/account.*suspend|account limit|plan limit|credits|points/i.test(message)) state = 'account_limit';
  else if (/timeout|unreachable|connection|network|503/i.test(message)) state = 'connection_issue';
  else state = 'connection_issue'; // unknown non-quota provider errors are not treated as quota blocks
  const failoverSafe = state === 'quota_429' && !sent && !uncertain && input.failoverSafe !== false && extra.failoverSafe !== false;
  const resetInput = {
    providerResponse: { status, message, headers: input.headers, body: input.body, extra, observed_at_ms: input.observed_at_ms ?? nowMs, clock_skew_ms: input.clock_skew_ms },
    officialInfo: input.officialInfo, localEstimate: input.localEstimate, nowMs,
    maxSkewMs: opts.maxSkewMs ?? input.maxSkewMs,
    officialMaxAgeMs: opts.officialMaxAgeMs,
  };
  const reset = (state === 'quota_429' || state === 'account_limit') ? buildResetKnowledge(resetInput, opts) : {
    schema: QUOTA_KNOWLEDGE_SCHEMA, source: 'none', known: false, trustworthy: false, usable_for_user: false,
    at_ms: null, at: null, seconds_remaining: null, reset_kind: 'not_applicable', confidence: 'unknown',
    observed_at_ms: nowMs, observed_at: iso(nowMs), clock_skew_ms: 0, clock_skew_within_limit: true,
    recheck_condition: state === 'unknown_send' ? 'reconcile_send_before_any_retry' : 'recheck_provider_health', ignored_untrusted_sources: [],
  };
  return {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    state,
    code: code || null,
    provider: typeof input.provider === 'string' ? input.provider.slice(0, 60) : null,
    model: typeof input.model === 'string' ? input.model.slice(0, 80) : null,
    quota_group: typeof input.quota_group === 'string' ? input.quota_group.slice(0, 80) : null,
    account_ref: typeof input.account_ref === 'string' ? input.account_ref.slice(0, 80) : null,
    sent, uncertain,
    failover_safe: failoverSafe,
    retry_same_provider_automatically: false,
    auto_paid_allowed: false,
    paid_authority: 'router_only_nex_never_grants',
    ignored_client_paid_claim: input.paidAuthorized === true || input.paid_authorized === true || input.allowPaid === true ? true : undefined,
    reset,
    reset_trustworthy: reset.trustworthy === true,
  };
}

/**
 * Build the user-visible exhaustion notice. "routed" is only true after an authorized transition
 * has actually started (dispatched/completed). Client-provided claims are ignored.
 */
export function buildExhaustionNotice(input = {}, opts = {}) {
  const nowMs = num(opts.nowMs ?? input.nowMs) ?? Date.now();
  const affectedModel = String(input.affectedModel || input.model || input.provider || 'unknown-model').slice(0, 80);
  const group = input.quotaGroup ? String(input.quotaGroup).slice(0, 80) : null;
  const transitionState = ['not_started', 'authorized', 'dispatched', 'completed', 'blocked'].includes(input.transitionState)
    ? input.transitionState : 'not_started';
  const started = transitionState === 'dispatched' || transitionState === 'completed';
  const alternative = input.selectedAlternative ? String(input.selectedAlternative).slice(0, 120) : null;
  const routed = !!(started && alternative);
  const reset = input.reset && typeof input.reset === 'object' ? input.reset : buildResetKnowledge({}, { nowMs });
  const trustedTime = reset.trustworthy === true && reset.at ? reset.at : null;
  const waitReason = typeof input.waitReason === 'string' && input.waitReason
    ? input.waitReason.slice(0, 160)
    : (routed ? null : 'no_authorized_alternative_available');
  const resetUnknown = !trustedTime;
  const parts = [];
  parts.push(`${affectedModel}${group ? ` (${group})` : ''} kotası/erişimi kullanılamıyor.`);
  if (routed) parts.push(`Yetkili geçiş başladı; seçilen alternatif: ${alternative}.`);
  else if (transitionState === 'authorized') parts.push(`Alternatif henüz yönlendirilmedi (henüz geçiş başlamadı). Bekleme nedeni: ${waitReason || 'transition_not_started'}.`);
  else parts.push(`Henüz yönlendirilmedi. Bekleme nedeni: ${waitReason || 'waiting'}.`);
  if (trustedTime) {
    parts.push(`Güvenilir sıfırlama zamanı: ${trustedTime} (kaynak: ${reset.source}, güven: ${reset.confidence}).`);
  } else {
    parts.push('Güvenilir sıfırlama zamanı bilinmiyor; yeniden kontrol koşulu: ' + String(reset.recheck_condition || 'recheck_with_provider') + '.');
  }
  return {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    decision: ['WAIT', 'BLOCK'].includes(input.decision) ? input.decision : (trustedTime ? 'WAIT' : 'BLOCK'),
    affected_model: affectedModel,
    quota_group: group,
    routed,
    transition_state: transitionState,
    selected_alternative: routed ? alternative : null,
    wait_reason: waitReason,
    reset_trustworthy: !resetUnknown,
    reset_at: trustedTime,
    reset_source: reset.source || 'none',
    reset_confidence: reset.confidence || 'unknown',
    reset_time_text: trustedTime || 'UNKNOWN',
    recheck_condition: reset.recheck_condition || 'recheck_with_provider',
    auto_paid_cost: 0,
    auto_paid_allowed: false,
    paid_authorization: 'not_granted_by_nex',
    ignored_client_claims: input.clientClaims && typeof input.clientClaims === 'object' ? Object.keys(input.clientClaims).slice(0, 20) : [],
    user_message: parts.join(' '),
  };
}

/**
 * Count physical quota capacity once: aliases, tabs, devices and shared-account models in the same
 * quota group never multiply capacity. Unrelated groups stay independent.
 */
export function summarizeQuotaGroups(providerViews = []) {
  const groups = new Map();
  for (const v of Array.isArray(providerViews) ? providerViews : []) {
    const groupId = String(v.quota_group || v.quotaGroup || v.group || `${v.provider || 'unknown'}:${v.account_ref || 'default'}`);
    const key = `${v.account_ref || v.accountRef || groupId}|${v.plan || 'unknown'}|${groupId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        group_key: sha(key).slice(0, 16), quota_group: groupId,
        account_ref: v.account_ref || v.accountRef || null, plan: v.plan || null,
        members: new Set(), devices: new Set(), states: {}, reset_knowledge: v.reset_knowledge || null,
        capacity_units: 1,
      });
    }
    const g = groups.get(key);
    if (v.provider) g.members.add(`${v.provider}${v.model ? ':' + v.model : ''}`);
    if (v.device_id || v.deviceId) g.devices.add(String(v.device_id || v.deviceId));
    if (v.state) g.states[v.state] = (g.states[v.state] || 0) + 1;
  }
  const out = [...groups.values()].map(g => ({
    ...g,
    members: [...g.members].sort(),
    devices: [...g.devices].sort(),
    member_count: g.members.size,
    device_count: g.devices.size,
    capacity_units: 1,
  }));
  return {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    unique_account_quota_groups: out.length,
    total_member_aliases: out.reduce((s, g) => s + g.member_count, 0),
    total_devices: out.reduce((s, g) => s + g.device_count, 0),
    capacity_multiplier: out.length === 0 ? 0 : 1,
    groups: out,
    note: 'Aliases, tabs and devices sharing one account/plan/quota group are counted once; unrelated groups remain separate and are never blocked by each other.',
  };
}

/**
 * Advisory scarce-quota allocation for NEX web quota (economic/API budget stays Router-owned).
 * Preserves a provider that is uniquely capable for an older pending job when the current request
 * can use a ready alternative. Unknown remaining quota is conservatively treated as scarce.
 */
export function adviseQuotaAllocation(input = {}, opts = {}) {
  const nowMs = num(opts.nowMs ?? input.nowMs) ?? Date.now();
  const providers = (Array.isArray(input.providers) ? input.providers : []).map(p => ({
    provider: String(p.provider || ''), model: p.model || null, quota_group: p.quota_group || p.quotaGroup || null,
    eligible: p.eligible === true && p.state === 'AVAILABLE', capabilities: p.capabilities && typeof p.capabilities === 'object' ? p.capabilities : {},
    remaining: num(p.remaining), state: p.state || 'UNKNOWN', reset_knowledge: p.reset_knowledge || null,
    wait_ms: num(p.wait_ms) ?? null,
  })).filter(p => p.provider);
  const requires = input.requires && typeof input.requires === 'object' ? input.requires : {};
  const pendingJobs = (Array.isArray(input.pendingJobs) ? input.pendingJobs : []).map(j => ({
    job_id: String(j.job_id || j.jobId || ''), requires: j.requires && typeof j.requires === 'object' ? j.requires : {},
    enqueued_at_ms: num(j.enqueued_at_ms) ?? nowMs, deadline_at_ms: num(j.deadline_at_ms),
  })).filter(j => j.job_id);
  const fits = (p, req) => {
    if (req.requiresTools === true && p.capabilities.tools === false) return false;
    for (const cap of Array.isArray(req.capabilities) ? req.capabilities : []) {
      if (p.capabilities[cap] === false) return false;
    }
    if (typeof req.specialist === 'string' && req.specialist) {
      if (p.provider !== req.specialist && p.model !== req.specialist) return false;
    }
    return true;
  };
  const eligible = providers.filter(p => p.eligible);
  const fitting = eligible.filter(p => fits(p, requires));
  const fairOrder = [...pendingJobs].sort((a, b) => (a.enqueued_at_ms - b.enqueued_at_ms) || (a.job_id < b.job_id ? -1 : 1));
  const base = {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    policy_owner: 'nex_web_quota_only; api_budget_owner=router',
    auto_paid_allowed: false,
    deadline_checked: true,
    fair_order: fairOrder.map(j => j.job_id),
    ignored_client_claims: input.clientClaims && typeof input.clientClaims === 'object' ? Object.keys(input.clientClaims).slice(0, 20) : [],
  };
  if (pendingJobs.some(j => j.deadline_at_ms !== null && j.deadline_at_ms <= nowMs)) {
    const expired = pendingJobs.filter(j => j.deadline_at_ms !== null && j.deadline_at_ms <= nowMs).map(j => j.job_id);
    return { ...base, decision: 'BLOCK', code: 'pending_job_deadline_expired', expired_jobs: expired, reason: 'a pending job passed its deadline; do not dispatch expired work' };
  }
  if (fitting.length === 0) {
    const anyQuota = providers.some(p => p.state === 'LIMITED' || p.state === 'COOLDOWN' || p.state === 'DEGRADED');
    const hasTrustedReset = providers.some(p => p.reset_knowledge && p.reset_knowledge.trustworthy === true && p.reset_knowledge.at);
    const knownReset = providers.filter(p => p.reset_knowledge && p.reset_knowledge.trustworthy === true && p.reset_knowledge.at).map(p => p.reset_knowledge.at);
    return {
      ...base,
      decision: anyQuota || hasTrustedReset ? 'WAIT' : 'BLOCK',
      code: anyQuota ? 'web_quota_unavailable' : 'no_eligible_provider_for_requirements',
      wait_reason: anyQuota ? 'web_quota_exhausted_or_unavailable' : 'capability_missing',
      reset_trustworthy: hasTrustedReset,
      reset_at: hasTrustedReset ? knownReset.sort()[0] : null,
      reason: 'no eligible provider fits the request requirements; no paid fallback is authorized by NEX',
    };
  }
  // Providers uniquely capable for an older pending job.
  const specialistNeeded = [];
  for (const job of fairOrder) {
    const jobFitting = eligible.filter(p => fits(p, job.requires));
    if (jobFitting.length === 1) specialistNeeded.push({ job_id: job.job_id, provider: jobFitting[0].provider });
  }
  const neededSet = new Set(specialistNeeded.map(s => s.provider));
  // Prefer already fair-order first; then alternative that is not a needed specialist; then provider with remaining quota.
  const sorted = [...fitting].sort((a, b) => {
    const aSpec = neededSet.has(a.provider) ? 1 : 0, bSpec = neededSet.has(b.provider) ? 1 : 0;
    if (aSpec !== bSpec) return aSpec - bSpec;
    const aRem = a.remaining === null ? Infinity : a.remaining, bRem = b.remaining === null ? Infinity : b.remaining;
    return bRem - aRem;
  });
  const chosen = sorted[0];
  if (neededSet.has(chosen.provider)) {
    const neededBy = specialistNeeded.filter(s => s.provider === chosen.provider).map(s => s.job_id);
    return {
      ...base,
      decision: 'WAIT',
      code: 'scarce_specialist_quota_preserved',
      preserved_provider: chosen.provider,
      preserved_for_jobs: neededBy,
      selected_provider: null,
      reason: `provider ${chosen.provider} is the only capable provider for older pending job(s) ${neededBy.join(',')}; current request has no alternative and waits instead of consuming scarce quota`,
    };
  }
  const preserved = fitting.filter(p => p.provider !== chosen.provider && neededSet.has(p.provider)).map(p => p.provider);
  return {
    ...base,
    decision: 'DISPATCH',
    code: preserved.length ? 'alternative_chosen_to_preserve_specialist_quota' : 'eligible_provider_selected',
    selected_provider: chosen.provider,
    selected_model: chosen.model,
    preserved_providers: preserved,
    specialist_needed: specialistNeeded,
    reason: preserved.length
      ? `chose ${chosen.provider} so scarce quota of ${preserved.join(',')} stays available for older specialist job(s)`
      : `${chosen.provider} is eligible and fits; quota/API budget authority remains with Router`,
  };
}

/** Build the NEX → Router quota knowledge signal for one provider view. */
export function providerQuotaKnowledge(view = {}, opts = {}) {
  const nowMs = num(opts.nowMs) ?? Date.now();
  const reset = view.reset_knowledge && typeof view.reset_knowledge === 'object' ? view.reset_knowledge : buildResetKnowledge({}, { nowMs });
  return {
    schema: QUOTA_KNOWLEDGE_SCHEMA,
    provider: view.provider || null,
    model: view.model || null,
    quota_group: view.quota_group || null,
    account_ref: view.account_ref || null,
    state: view.state || 'UNKNOWN',
    eligible: view.eligible === true,
    source: view.evidence || reset.source || 'policy',
    reset_knowledge: reset,
    capabilities: view.capabilities || {},
    latency: view.latency || { first_token_p95_ms: null, service_p95_ms: null, queue_wait_p95_ms: null },
    paid_authority: 'router_only',
  };
}
