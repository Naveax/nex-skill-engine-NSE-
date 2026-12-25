/**
 * V5 E59 (NEX side) — error-input minimizer over synthetic browser events/reply sequences.
 *
 * The original scenario is preserved; every candidate starts from a clean simulated page state and
 * is accepted only if it reproduces the exact same failure signature (error code, verifier version,
 * page/request semantic context). A candidate that passes, fails differently or times out is
 * rejected. Search is bounded by attempts and wall time. No real tab/account is used and no code is
 * evaluated; only a small deterministic synthetic event interpreter runs locally.
 */
import crypto from 'node:crypto';

export const ERROR_MINIMIZER_SCHEMA = 'nex.errorMinimizer.v1';
export const SYNTHETIC_SCENARIO_SCHEMA = 'nex.syntheticBrowserScenario.v1';

const EVENT_TYPES = new Set([
  'open_page', 'send', 'reply_delta', 'reply_final', 'disconnect', 'navigate',
  'fill_other', 'read_unrelated', 'noise', 'wait', 'metric',
]);
function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
function clone(v) { return JSON.parse(JSON.stringify(v)); }

function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  if (!EVENT_TYPES.has(ev.type)) return null;
  const out = { type: ev.type };
  if (ev.delay_ms !== undefined) {
    const d = Number(ev.delay_ms);
    if (!Number.isFinite(d) || d < 0 || d > 3600000) return null;
    out.delay_ms = Math.floor(d);
  }
  if (ev.type === 'open_page') {
    if (ev.context !== undefined) {
      if (!ev.context || typeof ev.context !== 'object' || Array.isArray(ev.context)) return null;
      out.context = clone(ev.context);
    }
    if (ev.revision !== undefined) out.revision = String(ev.revision).slice(0, 80);
  }
  if (ev.type === 'send') out.requestId = typeof ev.requestId === 'string' ? ev.requestId.slice(0, 80) : 'req-1';
  if (ev.type === 'reply_delta' || ev.type === 'reply_final') out.bytes = Number.isFinite(Number(ev.bytes)) ? Math.max(0, Number(ev.bytes)) : 8;
  if (ev.type === 'navigate') out.navigationVersion = String(ev.navigationVersion || 'nav-next').slice(0, 80);
  if (ev.type === 'noise' || ev.type === 'metric' || ev.type === 'read_unrelated') out.label = typeof ev.label === 'string' ? ev.label.slice(0, 40) : ev.type;
  return out;
}

/** Validate + normalize a synthetic scenario. Raw command/code fields are rejected. */
export function validateScenario(scenario = {}) {
  const errors = [];
  if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario)) return { ok: false, code: 'invalid_scenario', errors: ['scenario_must_be_object'] };
  for (const k of ['command', 'script', 'code', 'shell', 'exec', 'eval']) if (Object.prototype.hasOwnProperty.call(scenario, k)) return { ok: false, code: 'invalid_scenario', errors: [`forbidden_field:${k}`] };
  const events = [];
  if (!Array.isArray(scenario.events)) errors.push('events_must_be_array');
  else if (scenario.events.length > 1000) errors.push('too_many_events');
  else for (let i = 0; i < scenario.events.length; i++) {
    const ev = normalizeEvent(scenario.events[i]);
    if (!ev) errors.push(`invalid_event:${i}`);
    else events.push(ev);
  }
  const failure = scenario.failure && typeof scenario.failure === 'object' ? scenario.failure : null;
  if (!failure || typeof failure.error_code !== 'string' || !failure.error_code) errors.push('failure.error_code_required');
  if (!failure || typeof failure.verifier !== 'string' || !failure.verifier) errors.push('failure.verifier_required');
  const initialContext = scenario.initial_context && typeof scenario.initial_context === 'object' ? clone(scenario.initial_context) : { tabId: 'tab-1', origin: 'https://synthetic.invalid', navigationVersion: 'nav-1', conversationId: 'conv-1' };
  for (const k of ['tabId', 'origin', 'conversationId']) if (typeof initialContext[k] !== 'string' || !initialContext[k]) errors.push(`invalid_initial_context.${k}`);
  if (typeof initialContext.navigationVersion !== 'string' || !initialContext.navigationVersion) errors.push('invalid_initial_context.navigationVersion');
  const timeoutMs = scenario.timeout_ms === undefined ? 60000 : Number(scenario.timeout_ms);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) errors.push('invalid_timeout_ms');
  if (errors.length) return { ok: false, code: 'invalid_scenario', errors: errors.slice(0, 20) };
  return {
    ok: true,
    scenario: {
      schema: SYNTHETIC_SCENARIO_SCHEMA,
      initial_context: initialContext,
      events,
      failure: { error_code: failure.error_code.slice(0, 80), verifier: failure.verifier.slice(0, 80), requires_request_id: failure.requires_request_id ? String(failure.requires_request_id).slice(0, 80) : null },
      timeout_ms: Math.floor(timeoutMs),
    },
  };
}

/** Run one candidate event list from a fresh simulated state. Deterministic, no I/O, no code eval. */
export function simulateSyntheticBrowser(scenario, events = scenario.events) {
  const st = {
    context: clone(scenario.initial_context), open: false, revision: null,
    request: { id: null, state: 'none' }, elapsedMs: 0, errorCode: null, reason: null,
    eventsProcessed: 0, navigations: 0,
  };
  const fail = (code, reason) => { if (!st.errorCode) { st.errorCode = code; st.reason = reason; } return st; };
  for (const ev of events) {
    if (ev.delay_ms) st.elapsedMs += ev.delay_ms;
    if (st.errorCode) break;
    if (st.elapsedMs > scenario.timeout_ms) { fail('scenario_timeout', 'elapsed_limit_exceeded'); break; }
    st.eventsProcessed += 1;
    switch (ev.type) {
      case 'open_page':
        st.context = ev.context ? clone(ev.context) : clone(scenario.initial_context);
        st.revision = ev.revision || st.context.navigationVersion || 'rev-1';
        st.open = true;
        break;
      case 'send':
        if (!st.open || !st.context) { fail('page_not_open', 'send_before_open'); break; }
        if (st.request.state === 'complete') { fail('duplicate_send_after_complete', 'late_send'); break; }
        st.request = { id: ev.requestId, state: 'sent' };
        break;
      case 'reply_delta':
        if (!st.open || st.request.state === 'none') { fail('reply_without_request', 'delta_without_send'); break; }
        if (st.request.state === 'sent') st.request.state = 'partial';
        break;
      case 'reply_final':
        if (!st.open || st.request.state === 'none') { fail('reply_without_request', 'final_without_send'); break; }
        st.request.state = 'complete';
        break;
      case 'disconnect':
        if (st.request.state === 'sent' || st.request.state === 'partial') {
          fail(scenario.failure.error_code, 'disconnect_before_final');
        }
        break;
      case 'navigate':
        if (st.request.state === 'sent' || st.request.state === 'partial') {
          fail('stale_response_after_navigation', 'navigation_during_request');
          break;
        }
        st.navigations += 1;
        st.context.navigationVersion = ev.navigationVersion;
        st.revision = ev.navigationVersion;
        break;
      case 'fill_other':
        if (!st.open) fail('page_not_open', 'fill_before_open');
        break;
      case 'read_unrelated':
      case 'metric':
      case 'noise':
      case 'wait':
        break;
      default:
        fail('unknown_event', 'unsupported_event_type');
    }
  }
  if (!st.errorCode && st.elapsedMs > scenario.timeout_ms) fail('scenario_timeout', 'elapsed_limit_exceeded');
  return {
    outcome: st.errorCode ? 'FAIL' : 'PASS',
    error_code: st.errorCode,
    reason: st.reason,
    verifier: scenario.failure.verifier,
    context: st.context ? { tabId: st.context.tabId, origin: st.context.origin, conversationId: st.context.conversationId, navigationVersion: st.context.navigationVersion } : null,
    request_id: st.request.id,
    request_state: st.request.state,
    elapsed_ms: st.elapsedMs,
    events_processed: st.eventsProcessed,
    page_open: st.open,
  };
}

function signatureOf(outcome) {
  return sha(canonical({
    outcome: outcome.outcome, error_code: outcome.error_code, verifier: outcome.verifier,
    context: outcome.context, request_id: outcome.request_id,
  }));
}

/**
 * Minimize a failing synthetic event sequence preserving the exact failure signature.
 */
export function minimizeSyntheticFailure(rawScenario = {}, opts = {}) {
  const maxAttempts = Math.max(1, Math.min(5000, Math.floor(Number(opts.maxAttempts) || 400)));
  const maxTimeMs = Math.max(10, Math.min(600000, Number(opts.maxTimeMs) || 2000));
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const valid = validateScenario(rawScenario);
  if (!valid.ok) return valid;
  const scenario = valid.scenario;
  const original = scenario.events;
  const originalJson = canonical(original);
  const startedAt = now();
  const originalOutcome = simulateSyntheticBrowser(scenario, original);
  const targetSig = signatureOf(originalOutcome);
  const base = {
    schema: ERROR_MINIMIZER_SCHEMA,
    original_digest: sha(originalJson),
    original_count: original.length,
    original_preserved: true,
    target_outcome: originalOutcome.outcome,
    target_error_code: originalOutcome.error_code,
    target_signature: targetSig,
    verifier: scenario.failure.verifier,
    model_calls: 0,
    clean_state_per_attempt: true,
  };
  if (originalOutcome.outcome !== 'FAIL') {
    return {
      ...base, ok: false, code: 'target_not_reproduced', attempts: 0, elapsed_ms: 0,
      minimal_verified: false, error_signature_matches: false, reduced_events: null, safe_for_model: false,
    };
  }
  let current = [...original];
  let attempts = 0;
  let differentError = 0, notReproduced = 0, timeouts = 0;
  let stoppedReason = '1-minimal';
  let n = 2;
  let budgetHit = false;
  const withinBudget = () => {
    if (attempts >= maxAttempts) { stoppedReason = 'attempt_limit'; return false; }
    if (now() - startedAt >= maxTimeMs) { stoppedReason = 'time_limit'; return false; }
    return true;
  };
  const testCandidate = candidate => {
    attempts += 1;
    const out = simulateSyntheticBrowser(scenario, candidate);
    if (out.outcome === 'FAIL' && out.error_code === 'scenario_timeout') { timeouts += 1; return { kind: 'timeout' }; }
    if (out.outcome !== 'FAIL') { notReproduced += 1; return { kind: 'pass' }; }
    if (signatureOf(out) !== targetSig) { differentError += 1; return { kind: 'different_error', outcome: out }; }
    return { kind: 'same' };
  };
  while (current.length >= 2 && !budgetHit) {
    const chunkSize = Math.ceil(current.length / Math.min(n, current.length));
    const chunks = [];
    for (let i = 0; i < current.length; i += chunkSize) chunks.push({ start: i, end: Math.min(current.length, i + chunkSize) });
    let reduced = false;
    for (const chunk of chunks) {
      if (!withinBudget()) { budgetHit = true; break; }
      const candidate = [...current.slice(0, chunk.start), ...current.slice(chunk.end)];
      if (candidate.length === 0) { attempts += 0; continue; }
      const r = testCandidate(candidate);
      if (r.kind === 'same') {
        current = candidate;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }
    if (budgetHit) break;
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  const finalOutcome = attempts > 0 ? simulateSyntheticBrowser(scenario, current) : originalOutcome;
  const finalVerified = finalOutcome.outcome === 'FAIL' && signatureOf(finalOutcome) === targetSig;
  return {
    ...base,
    ok: finalVerified && canonical(original) === originalJson,
    code: finalVerified ? 'minimized_verified' : 'minimization_failed_signature_changed',
    reduced_events: clone(current),
    reduced_count: current.length,
    removed_count: original.length - current.length,
    minimal_is_original: current.length === original.length,
    minimal_verified: finalVerified,
    error_signature_matches: finalVerified,
    attempts,
    elapsed_ms: Math.max(0, now() - startedAt),
    stopped_reason: stoppedReason,
    bounds: { max_attempts: maxAttempts, max_time_ms: maxTimeMs },
    different_error_candidates_rejected: differentError,
    timeout_candidates_rejected: timeouts,
    not_reproduced_candidates_rejected: notReproduced,
    safe_for_model: finalVerified,
    model_calls: 0,
  };
}
