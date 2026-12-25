/**
 * V5 E61 (NEX side) — flaky test isolation with fake clocks and delayed/reverse-order events.
 *
 * - Repeats run under fixed source/environment/seed conditions for a bounded count.
 * - FakeClock delivers delayed events in deterministic time order; tieOrder 'fifo' vs 'lifo'
 *   compares reverse-order delivery without real timers/ports/network.
 * - The first failure evidence is preserved forever; a later pass never erases it.
 * - Mixed outcomes or multiple failure signatures are reported as unstable and a flaky/failed
 *   critical test is never automatically accepted.
 */
import crypto from 'node:crypto';

export const FLAKE_SCHEMA = 'nex.flakeDetector.v1';

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

export class FakeClock {
  constructor({ startMs = 0, tieOrder = 'fifo' } = {}) {
    this.ms = Number(startMs) || 0;
    this.tieOrder = tieOrder === 'lifo' ? 'lifo' : 'fifo';
    this.seq = 0;
    this.queue = [];
  }
  now() { return this.ms; }
  schedule(atMs, fn, label = null) {
    const at = Number.isFinite(Number(atMs)) ? Number(atMs) : this.ms;
    const item = { at, seq: this.seq++, fn, label };
    this.queue.push(item);
    this.queue.sort((a, b) => (a.at - b.at) || (this.tieOrder === 'lifo' ? (b.seq - a.seq) : (a.seq - b.seq)));
    return item;
  }
  runAll() {
    const order = [];
    while (this.queue.length) {
      const item = this.queue.shift();
      this.ms = Math.max(this.ms, item.at);
      order.push(item.label ?? item.at);
      try { item.fn(item); } catch { /* scenario callbacks capture outcomes explicitly */ }
    }
    return { order, finalMs: this.ms };
  }
}

/**
 * Deterministic delayed browser-event scenario. Events have a logical delivery time `at_ms` and a
 * kind: send | reply_delta | reply_final | disconnect. Ties are delivered fifo or lifo (reverse).
 */
export function runFakeClockScenario(spec = {}, { tieOrder = null, shiftMs = 0 } = {}) {
  const events = Array.isArray(spec.events) ? spec.events : [];
  const clock = new FakeClock({ startMs: 0, tieOrder: tieOrder || spec.tieOrder || 'fifo' });
  const st = { sent: false, dropped: false, complete: false, partial: false, error: null, order: [], duplicateSend: 0 };
  const fail = code => { if (!st.error) st.error = code; };
  events.forEach((ev, i) => {
    const at = (Number(ev.at_ms) || 0) + shiftMs;
    clock.schedule(at, () => {
      st.order.push(`${ev.kind}@${clock.now()}#${i}`);
      if (st.error) return;
      if (ev.kind === 'send') {
        if (st.sent) { st.duplicateSend += 1; fail('duplicate_send'); return; }
        st.sent = true;
      } else if (ev.kind === 'reply_delta') {
        if (!st.sent) { fail('reply_before_send'); return; }
        if (st.dropped) { fail('late_reply_after_drop'); return; }
        st.partial = true;
      } else if (ev.kind === 'reply_final') {
        if (!st.sent) { fail('reply_before_send'); return; }
        if (st.dropped) { fail('late_reply_after_drop'); return; }
        st.complete = true;
      } else if (ev.kind === 'disconnect') {
        if (!st.sent) { fail('disconnect_before_send'); return; }
        if (!st.complete) st.dropped = true;
      } else {
        fail('unknown_event_kind');
      }
    }, `${ev.kind}#${i}`);
  });
  const run = clock.runAll();
  if (!st.error) {
    if (st.complete) { /* pass */ }
    else if (st.dropped) fail('stream_incomplete');
    else fail('scenario_incomplete');
  }
  const outcome = st.error ? 'FAIL' : 'PASS';
  const signature = sha(canonical({ outcome, error_code: st.error || null, verifier: spec.verifier || 'fakeClock.v1', sent: st.sent, dropped: st.dropped, complete: st.complete }));
  return {
    outcome, error_code: st.error || null, signature,
    verifier: spec.verifier || 'fakeClock.v1',
    tie_order: clock.tieOrder, shift_ms: shiftMs,
    processed_order: run.order, final_clock_ms: run.finalMs,
    duplicate_send: st.duplicateSend,
    real_timers_used: 0,
  };
}

/**
 * Analyze repeated runs under fixed conditions. First failure evidence is retained even when a
 * later run passes. Any flakiness / signature instability blocks acceptance.
 */
export function analyzeStability({ test_name = 'test', runs = [], critical = true, fixed = {} } = {}) {
  const list = (Array.isArray(runs) ? runs : []).map((r, i) => ({
    run_index: Number.isInteger(r.run_index) ? r.run_index : i,
    outcome: r.outcome === 'PASS' ? 'PASS' : 'FAIL',
    error_signature: r.error_signature ?? r.signature ?? null,
    error_code: r.error_code ?? null,
    variant: r.variant ?? null,
    evidence_ref: r.evidence_ref ?? null,
    order: r.order ?? null,
  }));
  const firstFailure = list.find(r => r.outcome === 'FAIL') || null;
  const passes = list.filter(r => r.outcome === 'PASS').length;
  const failures = list.filter(r => r.outcome === 'FAIL').length;
  const signatures = [...new Set(list.filter(r => r.outcome === 'FAIL').map(r => r.error_signature || `${r.error_code || 'unknown'}`))];
  let status;
  if (passes > 0 && failures > 0) status = 'FLAKY';
  else if (failures > 0 && signatures.length > 1) status = 'UNSTABLE_SIGNATURES';
  else if (failures > 0) status = 'STABLE_FAIL';
  else if (list.length > 0) status = 'STABLE_PASS';
  else status = 'INVALID_NO_RUNS';
  const flaky = status === 'FLAKY' || status === 'UNSTABLE_SIGNATURES';
  const accepted = status === 'STABLE_PASS';
  return {
    schema: FLAKE_SCHEMA,
    test_name: String(test_name).slice(0, 100),
    critical: critical === true,
    fixed_conditions: { source_digest: fixed.source_digest ?? null, environment_digest: fixed.environment_digest ?? null, seed: fixed.seed ?? null, dependencies_digest: fixed.dependencies_digest ?? null },
    runs: list,
    total_runs: list.length,
    passes, failures,
    status,
    flaky,
    single_failure_signature: signatures.length <= 1,
    distinct_failure_signatures: signatures.length,
    first_failure: firstFailure,
    last_pass_does_not_erase_failure: failures > 0 && passes > 0,
    last_failure_does_not_erase_pass: passes > 0 && failures > 0,
    critical_acceptance_allowed: accepted && list.length > 0,
    acceptance: accepted ? 'ACCEPTED' : (status === 'STABLE_FAIL' ? 'NOT_ACCEPTED_FAILED' : 'NOT_ACCEPTED_UNSTABLE'),
    auto_accepted: false,
    random_ports_used: false, real_clock_used: false,
  };
}

/** Run fixed repeats plus optional order/port/clock/state-leak variants. */
export function runStabilityCheck({ test_name = 'test', repeat = 3, critical = true, fixed = {}, runOnce, variants = [] } = {}) {
  if (typeof runOnce !== 'function') return { ok: false, code: 'runner_required', schema: FLAKE_SCHEMA };
  const boundedRepeat = Math.max(1, Math.min(50, Math.floor(Number(repeat) || 3)));
  const runs = [];
  for (let i = 0; i < boundedRepeat; i++) {
    const r = runOnce({ run_index: i, seed: fixed.seed ?? 0, variant: 'fixed', attempt: i }) || {};
    runs.push({ ...r, run_index: i, variant: 'fixed' });
  }
  for (const v of Array.isArray(variants) ? variants.slice(0, 20) : []) {
    const r = runOnce({ run_index: runs.length, seed: fixed.seed ?? 0, variant: v.name || v.kind || 'variant', variantSpec: v, attempt: boundedRepeat }) || {};
    runs.push({ ...r, run_index: runs.length, variant: v.name || v.kind || 'variant' });
  }
  return analyzeStability({ test_name, runs, critical, fixed });
}

/**
 * Compare the same logical delayed event scenario across tie-order (fifo/lifo) and delay shifts.
 * Fake clock only: no real timers, ports or leaked state between runs.
 */
export function stabilityWithFakeClock({ test_name = 'fake-clock-scenario', scenario = {}, repeats = 3, critical = true, fixed = {} } = {}) {
  const variants = [];
  for (let i = 0; i < Math.max(1, Math.min(20, repeats)); i++) variants.push({ name: `fixed-${i}`, tieOrder: 'fifo', shiftMs: 0 });
  for (const tieOrder of ['fifo', 'lifo']) {
    for (const shiftMs of [0, 7, 25]) variants.push({ name: `${tieOrder}-shift-${shiftMs}`, tieOrder, shiftMs });
  }
  const runs = variants.map((v, i) => {
    const out = runFakeClockScenario(scenario, { tieOrder: v.tieOrder, shiftMs: v.shiftMs });
    return { run_index: i, variant: v.name, outcome: out.outcome, error_code: out.error_code, error_signature: out.signature, order: out.processed_order };
  });
  const report = analyzeStability({ test_name, runs, critical, fixed: { ...fixed, seed: null, clock: 'fake' } });
  return { ...report, fake_clock_only: true, real_timers_used: 0, real_ports_used: 0 };
}
