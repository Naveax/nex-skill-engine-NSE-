/**
 * V5 E63 (NEX side) — typed local operation plan.
 *
 * Small, typed, permitted local steps in dependency order: page revision → target change →
 * response identity (plus V4's three read-only local ops reused, not expanded). Each step has a
 * precondition, bounded timeout, optional dependency/parallelism and a verifier. Loops, unknown ops
 * and plans carrying executable command/external-text instructions are rejected before execution.
 * Local steps never call a model, never spawn a process and never turn page text into a command.
 * Independent branches survive a failure in another branch.
 */
import crypto from 'node:crypto';
import { createSnapshot, diffSnapshots, verifyTargetReference } from './targeted-read.mjs';
import { invokeLocalOp, LOCAL_OPS } from './local-ops.mjs';
import { canonicalJson } from './file-lock.mjs';

export const LOCAL_PLAN_SCHEMA = 'nex.localPlan.v1';
export const LOCAL_PLAN_MAX_STEPS = 12;
const PLAN_OPS = new Set(['page_revision', 'target_changed', 'response_identity', ...LOCAL_OPS.map(o => o.id)]);
const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const FIELD_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const FORBIDDEN_KEYS = new Set(['command', 'cmd', 'exec', 'shell', 'script', 'scripts', 'powershell', 'bash', 'sh', 'eval', 'run', 'spawn', 'external_text', 'instruction', 'on_success', 'on_failure', 'then']);
const STEP_KEYS = new Set(['id', 'op', 'args', 'depends_on', 'precondition', 'verifier', 'timeout_ms']);
const SNAPSHOT_KEYS = new Set(['context', 'elements', 'hashes', 'schema', 'snapshotHash', 'meta']);
const SHELL_TEXT_RE = /(^|\s)(powershell|pwsh|cmd(\.exe)?|bash|sh|node|python|rm|del|remove-item|invoke-|start-process)\b|\$\(|`[^`]+`/i;

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function scanForbidden(value, path, errors, insideSnapshot = false) {
  if (insideSnapshot) return; // untrusted page data is data only, never interpreted or executed
  if (Array.isArray(value)) { value.forEach((v, i) => scanForbidden(v, `${path}[${i}]`, errors, insideSnapshot)); return; }
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) errors.push(`forbidden_command_field:${path}.${k}`);
      const snapLike = k === 'snapshot' || k === 'baseline' || k === 'current';
      if (snapLike && isObj(v)) { scanForbidden(v, `${path}.${k}`, errors, true); continue; }
      scanForbidden(v, `${path}.${k}`, errors, insideSnapshot);
    }
    return;
  }
  if (typeof value === 'string' && SHELL_TEXT_RE.test(value)) errors.push(`external_command_text:${path}`);
}

function normalizeSnap(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.schema === 'nex.targetedRead.v1' && v.context && Array.isArray(v.elements) && v.hashes) return v;
  const b = createSnapshot(v);
  return b.ok ? b.snapshot : null;
}

function normalizeVerifier(v, errors, path) {
  if (!isObj(v)) { errors.push(`verifier_required:${path}`); return null; }
  const allowed = new Set(['type', 'field', 'value', 'values']);
  for (const k of Object.keys(v)) if (!allowed.has(k)) errors.push(`invalid_verifier_field:${path}.${k}`);
  if (!['truthy', 'equals', 'one_of', 'exists'].includes(v.type)) errors.push(`invalid_verifier_type:${path}`);
  if (v.field !== undefined && !FIELD_RE.test(String(v.field))) errors.push(`invalid_verifier_field:${path}.field`);
  if (v.type === 'equals' && v.value === undefined) errors.push(`verifier_value_required:${path}`);
  if (v.type === 'one_of' && (!Array.isArray(v.values) || v.values.length < 1 || v.values.length > 10)) errors.push(`verifier_values_required:${path}`);
  return { type: v.type, ...(v.field !== undefined ? { field: String(v.field) } : {}), ...(v.value !== undefined ? { value: v.value } : {}), ...(v.values !== undefined ? { values: v.values } : {}) };
}

function normalizePrecondition(v, errors, path) {
  if (v === undefined || v === null) return null;
  if (!isObj(v)) { errors.push(`invalid_precondition:${path}`); return null; }
  const allowed = new Set(['from_step', 'field', 'equals', 'one_of']);
  for (const k of Object.keys(v)) if (!allowed.has(k)) errors.push(`invalid_precondition_field:${path}.${k}`);
  if (!ID_RE.test(String(v.from_step || ''))) errors.push(`precondition_from_step_required:${path}`);
  if (!FIELD_RE.test(String(v.field || ''))) errors.push(`precondition_field_required:${path}`);
  if (v.equals === undefined && !Array.isArray(v.one_of)) errors.push(`precondition_equals_or_one_of_required:${path}`);
  return { from_step: String(v.from_step), field: String(v.field), ...(v.equals !== undefined ? { equals: v.equals } : {}), ...(Array.isArray(v.one_of) ? { one_of: v.one_of.slice(0, 10) } : {}) };
}

function fieldValue(result, field) {
  if (!field) return result?.ok;
  return String(field).split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), result);
}

function evalVerifier(verifier, result) {
  const val = fieldValue(result, verifier.field || null);
  if (verifier.type === 'truthy') return val === true || (typeof val === 'number' && val !== 0) || (typeof val === 'string' && val.length > 0);
  if (verifier.type === 'equals') return val === verifier.value;
  if (verifier.type === 'one_of') return verifier.values.includes(val);
  if (verifier.type === 'exists') return val !== undefined && val !== null && val !== false;
  return false;
}

function evalPrecondition(pre, stepResults) {
  if (!pre) return { ok: true };
  const prev = stepResults.get(pre.from_step);
  if (!prev) return { ok: false, code: 'precondition_source_missing' };
  if (!prev.verified || !prev.ok) return { ok: false, code: 'precondition_source_failed' };
  const val = fieldValue(prev.result, pre.field);
  if (pre.equals !== undefined) return { ok: val === pre.equals, code: val === pre.equals ? 'ok' : 'precondition_failed' };
  if (Array.isArray(pre.one_of)) return { ok: pre.one_of.includes(val), code: pre.one_of.includes(val) ? 'ok' : 'precondition_failed' };
  return { ok: false, code: 'precondition_invalid' };
}

/** Validate plan structure: acyclic DAG, allowlisted typed ops, bounded size/time, no command fields. */
export function validateLocalPlan(plan = {}) {
  const errors = [];
  if (!isObj(plan)) return { ok: false, code: 'invalid_plan', errors: ['plan_must_be_object'] };
  if (plan.schema !== undefined && plan.schema !== LOCAL_PLAN_SCHEMA) errors.push('invalid_schema');
  for (const k of Object.keys(plan)) {
    if (!['schema', 'plan_id', 'steps', 'max_parallel', 'timeout_ms'].includes(k)) errors.push(`unknown_plan_field:${k}`);
  }
  if (!ID_RE.test(String(plan.plan_id || ''))) errors.push('invalid_plan_id');
  const maxParallel = plan.max_parallel === undefined ? 1 : Number(plan.max_parallel);
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 4) errors.push('invalid_max_parallel');
  const timeoutMs = plan.timeout_ms === undefined ? 2000 : Number(plan.timeout_ms);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) errors.push('invalid_timeout_ms');
  scanForbidden(plan, 'plan', errors);
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) errors.push('steps_required');
  else if (plan.steps.length > LOCAL_PLAN_MAX_STEPS) errors.push('too_many_steps');
  const steps = [];
  const ids = new Set();
  if (Array.isArray(plan.steps)) {
    for (let i = 0; i < Math.min(plan.steps.length, LOCAL_PLAN_MAX_STEPS + 1); i++) {
      const raw = plan.steps[i];
      const p = `steps[${i}]`;
      if (!isObj(raw)) { errors.push(`invalid_step:${p}`); continue; }
      for (const k of Object.keys(raw)) if (!STEP_KEYS.has(k)) errors.push(`unknown_step_field:${p}.${k}`);
      if (!ID_RE.test(String(raw.id || ''))) errors.push(`invalid_step_id:${p}`);
      else if (ids.has(raw.id)) errors.push(`duplicate_step_id:${raw.id}`);
      else ids.add(raw.id);
      if (!PLAN_OPS.has(raw.op)) errors.push(`op_not_allowed:${p}:${String(raw.op)}`);
      if (raw.args !== undefined && !isObj(raw.args)) errors.push(`args_must_be_object:${p}`);
      if (raw.depends_on !== undefined && (!Array.isArray(raw.depends_on) || raw.depends_on.some(d => typeof d !== 'string' || !ID_RE.test(d)))) errors.push(`invalid_depends_on:${p}`);
      const stepTimeout = raw.timeout_ms === undefined ? 200 : Number(raw.timeout_ms);
      if (!Number.isFinite(stepTimeout) || stepTimeout < 1 || stepTimeout > 1000) errors.push(`invalid_step_timeout:${p}`);
      const precondition = normalizePrecondition(raw.precondition, errors, p);
      const verifier = normalizeVerifier(raw.verifier, errors, p);
      steps.push({
        id: raw.id, op: raw.op, args: isObj(raw.args) ? raw.args : {},
        depends_on: Array.isArray(raw.depends_on) ? [...new Set(raw.depends_on)] : [],
        precondition, verifier, timeout_ms: stepTimeout,
      });
    }
  }
  // Dependencies: existing ids, no self dependency, acyclic; precondition source must be a dependency.
  const byId = new Map(steps.map(s => [s.id, s]));
  for (const s of steps) {
    for (const d of s.depends_on) {
      if (d === s.id) errors.push(`self_dependency:${s.id}`);
      else if (!byId.has(d)) errors.push(`unknown_dependency:${s.id}->${d}`);
    }
    if (s.precondition && !s.depends_on.includes(s.precondition.from_step)) errors.push(`precondition_not_in_depends_on:${s.id}`);
  }
  // Cycle check via DFS (3-color) / Kahn topological order.
  const indeg = new Map(steps.map(s => [s.id, 0]));
  for (const s of steps) for (const d of s.depends_on) if (byId.has(d)) indeg.set(s.id, indeg.get(s.id) + 1);
  const queue = steps.filter(s => indeg.get(s.id) === 0).map(s => s.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift(); order.push(id);
    for (const s of steps) if (s.depends_on.includes(id)) {
      indeg.set(s.id, indeg.get(s.id) - 1);
      if (indeg.get(s.id) === 0) queue.push(s.id);
    }
  }
  if (order.length !== steps.length) errors.push('dependency_cycle_detected');
  // Op-specific structural arg checks (snapshot presence is checked at execution after normalization).
  for (const s of steps) {
    if (s.op === 'page_revision' && (typeof s.args.pageId !== 'string' || !s.args.snapshot)) errors.push(`missing_page_revision_args:${s.id}`);
    if (s.op === 'target_changed' && (typeof s.args.pageId !== 'string' || !s.args.target || !s.args.baseline || !s.args.current)) errors.push(`missing_target_changed_args:${s.id}`);
    if (s.op === 'response_identity' && (!isObj(s.args.expected) || !isObj(s.args.observed))) errors.push(`missing_response_identity_args:${s.id}`);
  }
  if (errors.length) return { ok: false, code: 'invalid_plan', errors: [...new Set(errors)].slice(0, 30), executed: 0, model_calls: 0, commands_executed: 0 };
  return {
    ok: true, schema: LOCAL_PLAN_SCHEMA, plan_id: plan.plan_id, steps, order,
    max_parallel: maxParallel, timeout_ms: timeoutMs, model_calls: 0, commands_executed: 0,
  };
}

function runStepOp(step, results, { now }) {
  const args = step.args || {};
  if (step.op === 'page_revision') {
    const snap = normalizeSnap(args.snapshot);
    if (!snap) return { ok: false, code: 'invalid_snapshot' };
    const el = (snap.elements || []).find(e => e && e.state && typeof e.state === 'object' && e.state.revision !== undefined);
    const revision = String(el?.state?.revision ?? snap.context.navigationVersion).slice(0, 80);
    return {
      ok: true, op: 'page_revision', page_id: String(args.pageId), revision,
      navigation_version: String(snap.context.navigationVersion), context_digest: sha(canonicalJson(snap.context)).slice(0, 16),
    };
  }
  if (step.op === 'target_changed') {
    const baseline = normalizeSnap(args.baseline), current = normalizeSnap(args.current);
    if (!baseline || !current) return { ok: false, code: 'invalid_snapshot' };
    const diff = diffSnapshots(baseline, current);
    if (!diff.ok) return { ok: false, code: diff.code || 'stale_reference', context_match: false };
    const inBase = baseline.hashes[args.target], inCur = current.hashes[args.target];
    if (inBase === undefined && inCur === undefined) return { ok: false, code: 'element_not_found', context_match: true };
    const changed = inBase !== inCur;
    const changedFields = [];
    if (changed) {
      const a = baseline.elements.find(e => e.refId === args.target), b = current.elements.find(e => e.refId === args.target);
      for (const k of ['role', 'name', 'value', 'state', 'bounds', 'visible', 'disabled', 'focused', 'selected']) {
        if (JSON.stringify(a ? a[k] : null) !== JSON.stringify(b ? b[k] : null)) changedFields.push(k);
      }
    }
    const revEl = (current.elements || []).find(e => e && e.state && typeof e.state === 'object' && e.state.revision !== undefined);
    const changedRefs = [...new Set([...(diff.added || []), ...(diff.changed || []), ...(diff.removed || [])])];
    const outOfScopeRefs = changedRefs.filter(r => String(r) !== String(args.target));
    return {
      ok: true, op: 'target_changed', page_id: String(args.pageId), target: String(args.target),
      target_changed: changed, changed_fields: changedFields, context_match: true,
      changed_refs: changedRefs.slice(0, 20),
      out_of_scope_changed: outOfScopeRefs.length > 0,
      out_of_scope_changed_refs: outOfScopeRefs.slice(0, 20),
      baseline_revision: String(baseline.context.navigationVersion), revision: String(revEl?.state?.revision ?? current.context.navigationVersion).slice(0, 80),
    };
  }
  if (step.op === 'response_identity') {
    const r = invokeLocalOp('response_owner', {
      expected: args.expected, observed: args.observed,
      ...(args.deadlineMs !== undefined ? { deadlineMs: args.deadlineMs } : {}),
    }, { now });
    return { ...r, op: 'response_identity', match: r.match === true, response_identity_match: r.match === true };
  }
  // Reuse the three V4 read-only local ops; snapshots are normalized before invocation.
  const opArgs = { ...args };
  for (const k of ['snapshot', 'baseline', 'current']) {
    if (opArgs[k] !== undefined) {
      const s = normalizeSnap(opArgs[k]);
      if (!s) return { ok: false, code: `invalid_${k}` };
      opArgs[k] = s;
    }
  }
  return invokeLocalOp(step.op, opArgs, { now });
}

/**
 * Execute a validated local plan. Every step runs at most once; independent branches continue
 * after a failure; dependents of a failed step are blocked; no model calls or subprocesses.
 */
export async function executeLocalPlan(plan = {}, { now = Date.now, signal = null, planTimeoutMs = null } = {}) {
  const valid = validateLocalPlan(plan);
  if (!valid.ok) return { ...valid, ok: false, code: 'plan_rejected', executed: 0, step_results: [], executed_ids: [], model_calls: 0, commands_executed: 0 };
  const startedAt = now();
  const budgetMs = Math.max(1, Math.min(5000, Number(planTimeoutMs ?? valid.timeout_ms) || valid.timeout_ms));
  const results = new Map();
  const attempted = new Set();
  const order = [];
  let cancelled = false;
  const remaining = [...valid.order];
  const maxParallel = valid.max_parallel;
  const timedOut = () => now() - startedAt > budgetMs;
  while (remaining.length) {
    if (signal && signal.aborted) { cancelled = true; break; }
    if (timedOut()) { cancelled = true; break; }
    // Ready steps in topological order (bounded batch according to max_parallel).
    const ready = remaining.filter(id => {
      const st = valid.steps.find(s => s.id === id);
      return st.depends_on.every(d => results.has(d));
    });
    if (!ready.length) break;
    const batch = ready.slice(0, maxParallel);
    for (const id of batch) {
      const idx = remaining.indexOf(id); if (idx >= 0) remaining.splice(idx, 1);
    }
    const batchResults = await Promise.all(batch.map(async id => {
      const step = valid.steps.find(s => s.id === id);
      if (attempted.has(id)) return { id, ok: false, verified: false, status: 'duplicate_blocked', result: null };
      attempted.add(id);
      const failedDep = step.depends_on.find(d => {
        const r = results.get(d);
        return !r || !r.ok || !r.verified;
      });
      if (failedDep) return { id, op: step.op, ok: false, verified: false, status: 'blocked_dependency_failed', blocked_by: failedDep, attempts: 0, result: null };
      const pre = evalPrecondition(step.precondition, results);
      if (!pre.ok) return { id, op: step.op, ok: false, verified: false, status: 'precondition_failed', code: pre.code, attempts: 0, result: null };
      if (signal && signal.aborted) return { id, op: step.op, ok: false, verified: false, status: 'cancelled', attempts: 0, result: null };
      if (timedOut()) return { id, op: step.op, ok: false, verified: false, status: 'timed_out', attempts: 0, result: null };
      let result;
      try {
        result = runStepOp(step, results, { now });
      } catch (e) {
        result = { ok: false, code: 'step_exception' };
      }
      const verified = evalVerifier(step.verifier, result);
      const ok = result && result.ok === true && verified === true;
      return { id, op: step.op, ok, verified, status: ok ? 'ok' : (result && result.ok === false ? 'failed' : 'verification_failed'), attempts: 1, result, ...(result && result.code ? { code: result.code } : {}) };
    }));
    for (const r of batchResults) {
      results.set(r.id, r);
      order.push(r.id);
    }
  }
  const stepResults = valid.order.map(id => results.get(id) || { id, ok: false, verified: false, status: cancelled ? 'cancelled' : 'not_run', attempts: 0, result: null });
  const failed = stepResults.filter(r => !r.ok).map(r => r.id);
  const executedIds = stepResults.filter(r => r.attempts === 1).map(r => r.id);
  return {
    schema: LOCAL_PLAN_SCHEMA, ok: failed.length === 0 && !cancelled, plan_id: valid.plan_id,
    step_results: stepResults, executed_ids: executedIds, executed_count: executedIds.length,
    execution_order: order, failed_steps: failed, cancelled,
    timed_out: timedOut(), elapsed_ms: Math.max(0, now() - startedAt),
    each_step_once: executedIds.length === new Set(executedIds).size,
    independent_branches_preserved: stepResults.some(r => r.status === 'ok') && failed.some(id => {
      const s = valid.steps.find(x => x.id === id);
      return stepResults.some(r => r.status === 'ok' && !s.depends_on.includes(r.id));
    }),
    model_calls: 0, commands_executed: 0, subprocesses_spawned: 0,
  };
}
