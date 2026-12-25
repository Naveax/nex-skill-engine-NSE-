/**
 * E39 — versioned, parameterised READ-ONLY web recipes.
 *
 * Only read-only step kinds are accepted; any write/send/click/navigation step rejects the recipe.
 * Every step verifies context (tab/origin/navigation/conversation/request) and expected before/after
 * state; if page design/state changes the run stops safely without retry or send.
 */
import { compareReadContexts, diffSnapshots, readTargeted, verifyExpectations } from './targeted-read.mjs';

export const RECIPE_SCHEMA = 'nex.webRecipe.v1';
export const RECIPE_ACTIONS = Object.freeze(['read_targeted', 'expect_state', 'diff_since']);
const FORBIDDEN_ACTIONS = new Set(['click', 'send', 'submit', 'fill', 'type', 'press', 'write', 'navigate', 'goto', 'scroll', 'upload', 'delete', 'chat_send']);
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const RECIPE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,60}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function validateRecipe(recipe) {
  const errors = [];
  if (!isPlainObject(recipe)) return { ok: false, errors: ['recipe_must_be_object'] };
  if (recipe.schema !== RECIPE_SCHEMA) errors.push('invalid_schema');
  if (typeof recipe.id !== 'string' || !RECIPE_ID_RE.test(recipe.id)) errors.push('invalid_id');
  if (typeof recipe.version !== 'string' || !SEMVER_RE.test(recipe.version)) errors.push('invalid_version_semver_required');
  if (recipe.read_only !== true) errors.push('read_only_must_be_true');
  const params = recipe.parameters === undefined ? {} : recipe.parameters;
  if (!isPlainObject(params)) errors.push('parameters_must_be_object');
  else {
    for (const [name, def] of Object.entries(params)) {
      if (!PARAM_NAME_RE.test(name)) errors.push(`invalid_parameter_name:${name}`);
      if (!isPlainObject(def)) { errors.push(`invalid_parameter_def:${name}`); continue; }
      if (def.pattern !== undefined) {
        try { new RegExp(def.pattern); } catch { errors.push(`invalid_parameter_pattern:${name}`); }
      }
      if (def.default !== undefined && def.pattern && !(new RegExp(def.pattern)).test(String(def.default))) errors.push(`default_violates_pattern:${name}`);
    }
  }
  if (!Array.isArray(recipe.steps) || recipe.steps.length < 1 || recipe.steps.length > 32) errors.push('steps_must_be_1_to_32');
  else {
    const ids = new Set();
    recipe.steps.forEach((step, idx) => {
      if (!isPlainObject(step)) { errors.push(`step_${idx}_invalid`); return; }
      const sid = typeof step.id === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(step.id) ? step.id : null;
      if (!sid) errors.push(`step_${idx}_invalid_id`);
      else if (ids.has(sid)) errors.push(`duplicate_step_id:${sid}`);
      else ids.add(sid);
      if (typeof step.action !== 'string') errors.push(`step_${idx}_missing_action`);
      else if (FORBIDDEN_ACTIONS.has(step.action)) errors.push(`step_${idx}_not_read_only:${step.action}`);
      else if (!RECIPE_ACTIONS.includes(step.action)) errors.push(`step_${idx}_unsupported_action:${step.action}`);
      if (step.params !== undefined && !isPlainObject(step.params)) errors.push(`step_${idx}_params_must_be_object`);
      for (const field of ['expect_before', 'expect_after']) {
        if (step[field] !== undefined && !Array.isArray(step[field])) errors.push(`step_${idx}_${field}_must_be_array`);
      }
      if (step.action === 'diff_since' && idx === 0) errors.push('diff_since_requires_previous_step');
    });
  }
  return { ok: errors.length === 0, errors };
}

function renderTemplate(value, params) {
  if (typeof value === 'string') {
    const exact = /^\{\{([A-Za-z][A-Za-z0-9_]{0,39})\}\}$/.exec(value);
    if (exact) {
      if (!Object.prototype.hasOwnProperty.call(params, exact[1])) throw Object.assign(new Error('missing_parameter'), { code: 'missing_parameter', param: exact[1] });
      return params[exact[1]];
    }
    return value.replace(/\{\{([A-Za-z][A-Za-z0-9_]{0,39})\}\}/g, (m, name) => {
      if (!Object.prototype.hasOwnProperty.call(params, name)) throw Object.assign(new Error('missing_parameter'), { code: 'missing_parameter', param: name });
      return String(params[name]);
    });
  }
  if (Array.isArray(value)) return value.map(v => renderTemplate(v, params));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderTemplate(v, params);
    return out;
  }
  return value;
}

export function resolveRecipeParams(recipe, rawParams = {}) {
  const defs = recipe.parameters || {};
  if (!isPlainObject(rawParams)) return { ok: false, code: 'invalid_params', errors: ['params_must_be_object'] };
  const errors = [];
  const params = {};
  for (const key of Object.keys(rawParams)) {
    if (!Object.prototype.hasOwnProperty.call(defs, key)) errors.push(`unknown_parameter:${key}`);
  }
  for (const [name, def] of Object.entries(defs)) {
    let value = Object.prototype.hasOwnProperty.call(rawParams, name) ? rawParams[name] : def.default;
    if (value === undefined || value === null || value === '') {
      if (def.required === true) errors.push(`missing_parameter:${name}`);
      else continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number') { errors.push(`invalid_parameter_type:${name}`); continue; }
    value = String(value);
    if (value.length > 120 || /[\u0000-\u001f]/.test(value)) { errors.push(`invalid_parameter_value:${name}`); continue; }
    if (def.pattern && !(new RegExp(def.pattern)).test(value)) { errors.push(`parameter_pattern_mismatch:${name}`); continue; }
    if (Array.isArray(def.enum) && !def.enum.map(String).includes(value)) { errors.push(`parameter_not_in_enum:${name}`); continue; }
    params[name] = value;
  }
  if (errors.length) return { ok: false, code: 'invalid_params', errors };
  return { ok: true, params };
}

function normalizeAdapterSnapshot(raw) {
  if (!raw) return null;
  if (raw.ok === true && raw.snapshot) return raw.snapshot;
  if (raw.ok === false) return null;
  if (raw.context && Array.isArray(raw.elements) && raw.hashes) return raw;
  return null;
}

export async function runRecipe(recipe, { params: rawParams = {}, adapter = null, context: expectedContext = null } = {}) {
  const valid = validateRecipe(recipe);
  if (!valid.ok) return { ok: false, code: 'invalid_recipe', errors: valid.errors, safe_stop: true };
  const bound = resolveRecipeParams(recipe, rawParams);
  if (!bound.ok) return { ok: false, code: bound.code, errors: bound.errors, safe_stop: true };
  if (!adapter || (typeof adapter.getSnapshot !== 'function' && typeof adapter.nextSnapshot !== 'function')) {
    return { ok: false, code: 'recipe_adapter_missing', safe_stop: true };
  }
  const getSnapshot = async meta => {
    const raw = typeof adapter.getSnapshot === 'function'
      ? await adapter.getSnapshot(meta)
      : await adapter.nextSnapshot(meta);
    return normalizeAdapterSnapshot(raw);
  };
  const summaries = [];
  let previousSnapshot = null;
  let totalReturnedBytes = 0;
  let totalFullBytes = 0;
  const params = bound.params;
  for (let i = 0; i < recipe.steps.length; i++) {
    const step = recipe.steps[i];
    let renderedParams;
    let expectBefore;
    let expectAfter;
    try {
      renderedParams = renderTemplate(step.params || {}, params);
      expectBefore = step.expect_before ? renderTemplate(step.expect_before, params) : null;
      expectAfter = step.expect_after ? renderTemplate(step.expect_after, params) : null;
    } catch (e) {
      return { ok: false, code: e.code || 'template_error', param: e.param || null, step_id: step.id, steps_executed: summaries.length, safe_stop: true };
    }
    const meta = { stepIndex: i, stepId: step.id, params, context: expectedContext };
    const beforeRaw = await getSnapshot({ ...meta, phase: 'before' });
    if (!beforeRaw) return { ok: false, code: 'recipe_page_unavailable', step_id: step.id, steps_executed: summaries.length, safe_stop: true };
    if (expectedContext) {
      const ctx = compareReadContexts(beforeRaw.context, expectedContext);
      if (!ctx.same) return { ok: false, code: 'stale_reference', mismatched: ctx.mismatched, step_id: step.id, steps_executed: summaries.length, safe_stop: true };
    }
    if (previousSnapshot) {
      const ctx = compareReadContexts(previousSnapshot.context, beforeRaw.context);
      if (!ctx.same) return { ok: false, code: 'stale_reference', mismatched: ctx.mismatched, step_id: step.id, steps_executed: summaries.length, safe_stop: true };
    }
    if (expectBefore) {
      const ev = verifyExpectations(beforeRaw, expectBefore, expectedContext);
      if (!ev.ok) return { ok: false, code: ev.code === 'expected_state_mismatch' ? 'recipe_precondition_failed' : ev.code, mismatches: ev.mismatches || [], mismatched: ev.mismatched || [], step_id: step.id, steps_executed: summaries.length, safe_stop: true };
    }
    let actionResult = null;
    let stepSummary = { step_id: step.id, action: step.action };
    if (step.action === 'read_targeted') {
      const query = { ...renderedParams };
      actionResult = readTargeted(beforeRaw, query);
      if (!actionResult.ok) {
        return { ok: false, code: actionResult.code, mismatches: actionResult.mismatches || [], missing: actionResult.missing || [], step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      }
      totalReturnedBytes += actionResult.stats.returned_bytes;
      totalFullBytes += actionResult.stats.full_tree_bytes;
      stepSummary.returned = actionResult.stats.returned;
      stepSummary.returned_bytes = actionResult.stats.returned_bytes;
    } else if (step.action === 'expect_state') {
      const expectations = renderedParams.expected || renderedParams.expectations || [];
      const ev = verifyExpectations(beforeRaw, expectations, expectedContext);
      if (!ev.ok) return { ok: false, code: 'recipe_state_mismatch', mismatches: ev.mismatches, step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      stepSummary.verified = expectations.length;
      actionResult = { ok: true, verified: expectations.length };
    } else if (step.action === 'diff_since') {
      if (!previousSnapshot) return { ok: false, code: 'diff_since_requires_previous_step', step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      const diff = diffSnapshots(previousSnapshot, beforeRaw);
      if (!diff.ok) return { ok: false, code: diff.code, mismatched: diff.mismatched || [], step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      totalReturnedBytes += diff.bytes;
      totalFullBytes += diff.full_tree_bytes;
      stepSummary.changed_count = diff.changed_count;
      actionResult = { ok: true, diff };
    }
    let afterSnapshot = null;
    if (expectAfter) {
      const afterRaw = await getSnapshot({ ...meta, phase: 'after' });
      if (!afterRaw) return { ok: false, code: 'recipe_page_unavailable_after', step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      const ctx = compareReadContexts(beforeRaw.context, afterRaw.context);
      if (!ctx.same) return { ok: false, code: 'stale_reference', mismatched: ctx.mismatched, phase: 'after', step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      const ev = verifyExpectations(afterRaw, expectAfter, expectedContext);
      if (!ev.ok) return { ok: false, code: 'recipe_state_mismatch', mismatches: ev.mismatches, phase: 'after', step_id: step.id, steps_executed: summaries.length, safe_stop: true };
      afterSnapshot = afterRaw;
      stepSummary.expect_after_ok = true;
    }
    previousSnapshot = afterSnapshot || beforeRaw;
    summaries.push(stepSummary);
  }
  return {
    ok: true,
    schema: RECIPE_SCHEMA,
    recipe_id: recipe.id,
    version: recipe.version,
    read_only: true,
    steps_executed: summaries.length,
    steps: summaries,
    total_returned_bytes: totalReturnedBytes,
    total_full_tree_bytes: totalFullBytes,
    reduction_ratio: totalFullBytes > 0 ? Number((1 - totalReturnedBytes / totalFullBytes).toFixed(4)) : null,
    safe_stop: false,
  };
}

export function builtinRecipes() {
  return [
    {
      schema: RECIPE_SCHEMA,
      id: 'web.status.read',
      version: '1.0.0',
      title: 'Read a status region and verify its expected value',
      read_only: true,
      parameters: {
        region: { required: true, pattern: '^[A-Za-z0-9_.:-]{1,60}$' },
        marker: { required: false, default: 'READY', pattern: '^[A-Za-z0-9_.:-]{1,60}$' },
      },
      steps: [
        {
          id: 'read_region',
          action: 'read_targeted',
          params: { refs: ['{{region}}'], requireExpected: true, expected: [{ refId: '{{region}}', visible: true }] },
        },
        {
          id: 'verify_marker',
          action: 'expect_state',
          params: { expected: [{ refId: '{{region}}', value: '{{marker}}' }] },
        },
      ],
    },
    {
      schema: RECIPE_SCHEMA,
      id: 'web.conversation.read_latest',
      version: '1.0.0',
      title: 'Read the latest conversation transcript element without sending anything',
      read_only: true,
      parameters: {
        transcript_ref: { required: false, default: 'transcript', pattern: '^[A-Za-z0-9_.:-]{1,60}$' },
      },
      steps: [
        {
          id: 'read_transcript',
          action: 'read_targeted',
          params: { refs: ['{{transcript_ref}}'], requireExpected: true, expected: [{ refId: '{{transcript_ref}}', visible: true }] },
        },
      ],
    },
  ];
}
