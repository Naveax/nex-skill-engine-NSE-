/**
 * E49 — sanitized recipe/fixture exchange and remote-context verification (NEX side).
 *
 * Only versioned read-only recipes + synthetic tests may cross projects/devices. Raw DOM/text,
 * prompts, project identifiers, paths, cookies/tokens/authorization and workspace data never leave.
 * Another device's task context is accepted only when current source version, project/workspace
 * identity, authorization scope and ownership epoch all still match.
 */
import crypto from 'node:crypto';
import { validateRecipe } from './read-recipes.mjs';
import { evaluateCrossDeviceHandoff } from './transition-costs.mjs';

export const RECIPE_EXCHANGE_SCHEMA = 'nex.sanitizedRecipeExchange.v1';
const SENSITIVE_KEY_RE = /^(raw.*|html|dom|outerhtml|innerhtml|innertext|text|content|prompt|messages|reply|cookie|cookies|token|access_token|secret|authorization|password|user|email|username|account_id|project_id|workspace_id|source_path|abs_path|file_path|path)$/i;
const ALLOWED_PARAM_KEYS = new Set(['required', 'pattern', 'enum', 'default']);
const ALLOWED_STEP_KEYS = new Set(['id', 'action', 'params', 'expect_before', 'expect_after']);
const ALLOWED_RECIPE_KEYS = new Set(['schema', 'id', 'version', 'title', 'read_only', 'parameters', 'steps', 'tests']);

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }

function sanitizeValue(value, state, depth = 0) {
  if (depth > 8) { state.stripped.push('max_depth'); return undefined; }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 400 ? value.slice(0, 400) : value;
  if (Array.isArray(value)) {
    return value.slice(0, 64).map(v => sanitizeValue(v, state, depth + 1)).filter(v => v !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) { state.stripped.push(k); continue; }
      const clean = sanitizeValue(v, state, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

export function exportSanitizedRecipe(recipe) {
  const valid = validateRecipe(recipe);
  if (!valid.ok) return { ok: false, code: 'not_read_only_recipe', errors: valid.errors };
  const state = { stripped: [] };
  for (const key of Object.keys(recipe)) if (!ALLOWED_RECIPE_KEYS.has(key)) state.stripped.push(key);
  const parameters = {};
  for (const [name, def] of Object.entries(recipe.parameters || {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) { state.stripped.push('parameter_name'); continue; }
    const cleanDef = {};
    for (const [k, v] of Object.entries(def || {})) {
      if (!ALLOWED_PARAM_KEYS.has(k)) { state.stripped.push(`parameter.${k}`); continue; }
      if (k === 'enum' || k === 'pattern' || k === 'default' || k === 'required') {
        const c = sanitizeValue(v, state);
        if (c !== undefined) cleanDef[k] = c;
      }
    }
    parameters[name] = cleanDef;
  }
  const steps = recipe.steps.map(step => {
    const out = {};
    for (const [k, v] of Object.entries(step)) {
      if (!ALLOWED_STEP_KEYS.has(k)) { state.stripped.push(`step.${k}`); continue; }
      if (k === 'params' || k === 'expect_before' || k === 'expect_after') out[k] = sanitizeValue(v, state);
      else if (k === 'id' || k === 'action') out[k] = v;
    }
    return out;
  });
  const tests = [];
  for (const t of Array.isArray(recipe.tests) ? recipe.tests.slice(0, 16) : []) {
    if (!t || typeof t !== 'object' || t.synthetic !== true) { state.stripped.push('non_synthetic_test'); continue; }
    const clean = sanitizeValue({ ...t, input: t.input, expected: t.expected }, state);
    delete clean.synthetic;
    tests.push({ name: String(t.name || 'synthetic').slice(0, 80), synthetic: true, input: clean.input, expected: clean.expected });
  }
  const sanitized = {
    schema: recipe.schema, id: recipe.id, version: recipe.version, title: String(recipe.title || '').slice(0, 120),
    read_only: true, parameters, steps,
  };
  if (tests.length) sanitized.tests = tests;
  return {
    ok: true,
    schema: RECIPE_EXCHANGE_SCHEMA,
    recipe: sanitized,
    stripped_fields: state.stripped.length,
    raw_data_included: false,
    read_only: true,
  };
}

function canonicalAuthScope(scope) {
  if (Array.isArray(scope)) return [...new Set(scope.map(s => String(s).trim().toLowerCase()))].sort();
  return String(scope ?? '').trim().toLowerCase();
}

export function verifyRemoteTaskContext({ local = {}, remote = {}, nowMs = Date.now() } = {}) {
  const required = ['project_id', 'workspace_id', 'auth_scope', 'source_version', 'owner_epoch'];
  for (const [side, ctx] of [['local', local], ['remote', remote]]) {
    for (const key of required) {
      if (ctx?.[key] === undefined) return { allowed: false, code: `${side}_context_incomplete`, missing: key };
    }
  }
  if (String(local.source_version) !== String(remote.source_version)) return { allowed: false, code: 'stale_source_version', reason: 'remote task was produced for a different source version' };
  if (String(local.project_id) !== String(remote.project_id) || String(local.workspace_id) !== String(remote.workspace_id)) {
    return { allowed: false, code: 'project_scope_mismatch', reason: 'project/workspace identity differs (display name alone is not identity)' };
  }
  const localScope = canonicalAuthScope(local.auth_scope);
  const remoteScope = canonicalAuthScope(remote.auth_scope);
  const sameScope = JSON.stringify(localScope) === JSON.stringify(remoteScope);
  const remoteReadOnly = Array.isArray(remoteScope) ? remoteScope.includes('read_only') : String(remoteScope).includes('read_only') || remoteScope === 'read_only';
  if (!sameScope || !remoteReadOnly) return { allowed: false, code: 'auth_scope_mismatch', reason: 'authorization scope differs or lacks read_only; old/wider permission cannot be reused' };
  if (String(local.owner_epoch ?? '') !== String(remote.owner_epoch ?? '')) return { allowed: false, code: 'stale_owner_epoch' };
  if (local.lease_expires_at_ms !== undefined && Number(local.lease_expires_at_ms) <= Number(nowMs)) return { allowed: false, code: 'owner_lease_expired' };
  // Reuse V3 handoff rules for sent/uncertain/device/economic authority.
  const handoff = evaluateCrossDeviceHandoff({
    job: {
      origin_device: remote.origin_device || local.owner_device || 'unknown',
      dispatch_state: local.dispatch_state || 'not_sent',
      read_only: true,
      economic_authority: local.economic_authority || 'none',
      checkpoint_verified: local.checkpoint_verified !== false,
      owner_device: local.owner_device,
      lease_expires_at_ms: local.lease_expires_at_ms,
    },
    targetDevice: local.target_device || local.owner_device || remote.origin_device,
    nowMs,
  });
  if (!handoff.allowed && handoff.code !== 'same_device') return { allowed: false, code: handoff.code, reason: handoff.reason };
  return { allowed: true, code: 'exchange_context_verified', remote_scope: 'read_only', source_version: String(local.source_version) };
}

export function buildRemoteExchangePacket({ recipe, local = {}, remote = {}, nowMs = Date.now() } = {}) {
  const exported = exportSanitizedRecipe(recipe);
  if (!exported.ok) return exported;
  const ctx = verifyRemoteTaskContext({ local, remote, nowMs });
  if (!ctx.allowed) return { ok: false, code: ctx.code, reason: ctx.reason || null, raw_data_included: false };
  return {
    ok: true,
    schema: RECIPE_EXCHANGE_SCHEMA,
    recipe: exported.recipe,
    stripped_fields: exported.stripped_fields,
    raw_data_included: false,
    context: {
      project_ref: sha(local.project_id).slice(0, 16),
      workspace_ref: sha(local.workspace_id).slice(0, 16),
      auth_scope_digest: sha(JSON.stringify(canonicalAuthScope(local.auth_scope))).slice(0, 16),
      source_version: String(local.source_version),
      owner_epoch: String(local.owner_epoch),
    },
  };
}

// V5 E49/V4-13 — receiver-side verification for NEX sanitized recipe packets and Router/Tokonom
// sanitized method transfers. Importing side must verify context, reject raw/foreign payloads and
// require local environment revalidation; nothing is auto-enabled and no permission is granted.
const RECIPE_PACKET_KEYS = new Set(['ok', 'schema', 'recipe', 'stripped_fields', 'raw_data_included', 'context']);
const PACKET_CONTEXT_KEYS = new Set(['project_ref', 'workspace_ref', 'auth_scope_digest', 'source_version', 'owner_epoch']);
const INBOUND_FORBIDDEN_KEYS = new Set([
  'auth_scope', 'authscope', 'authorization', 'token', 'access_token', 'cookie', 'cookies', 'secret', 'password',
  'raw', 'rawhtml', 'dom', 'html', 'outerhtml', 'innerhtml', 'innertext', 'text', 'content', 'prompt', 'messages',
  'reply', 'project_id', 'projectid', 'workspace_id', 'workspaceid', 'path', 'source_path', 'file_path',
]);
const INBOUND_RECIPE_KEYS = new Set(['schema', 'id', 'version', 'title', 'description', 'read_only', 'parameters', 'steps', 'tests']);

function findForbiddenKeys(value, path = '$', out = [], depth = 0) {
  if (depth > 10 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) { value.forEach((v, i) => findForbiddenKeys(v, `${path}[${i}]`, out, depth + 1)); return out; }
  for (const [k, v] of Object.entries(value)) {
    const lk = String(k).toLowerCase();
    if (lk !== 'raw_data_included' && (INBOUND_FORBIDDEN_KEYS.has(lk) || lk.startsWith('raw'))) out.push(`${path}.${k}`);
    findForbiddenKeys(v, `${path}.${k}`, out, depth + 1);
  }
  return out;
}

export function validateInboundSanitizedRecipe({ packet = null, local = null, remote = null, nowMs = Date.now() } = {}) {
  const reject = (code, extra = {}) => ({ ok: false, accepted: false, code, raw_data_included: false, requires_environment_revalidation: true, ...extra });
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return reject('invalid_packet');
  if (packet.schema !== RECIPE_EXCHANGE_SCHEMA) return reject('schema_mismatch');
  if (packet.ok === false) return reject(packet.code || 'packet_not_ok');
  if (packet.raw_data_included !== false) return reject('raw_data_included_not_false');
  for (const k of Object.keys(packet)) if (!RECIPE_PACKET_KEYS.has(k)) return reject('unexpected_packet_field', { field: k });
  const forbiddenPacket = findForbiddenKeys(packet);
  if (forbiddenPacket.length) return reject('forbidden_field', { fields: forbiddenPacket.slice(0, 10) });
  const recipe = packet.recipe;
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) return reject('recipe_missing');
  for (const k of Object.keys(recipe)) if (!INBOUND_RECIPE_KEYS.has(k)) return reject('unexpected_recipe_field', { field: k });
  if (recipe.read_only !== true) return reject('not_read_only_recipe');
  if (Array.isArray(recipe.tests) && recipe.tests.some(t => !t || t.synthetic !== true)) return reject('non_synthetic_test_present');
  const recipeValid = validateRecipe(recipe);
  if (!recipeValid.ok) return reject('recipe_invalid', { errors: recipeValid.errors });
  const exportedCheck = exportSanitizedRecipe(recipe);
  if (!exportedCheck.ok) return reject('recipe_sanitization_failed');
  if (packet.context !== undefined) {
    if (!packet.context || typeof packet.context !== 'object' || Array.isArray(packet.context)) return reject('context_invalid');
    for (const k of Object.keys(packet.context)) if (!PACKET_CONTEXT_KEYS.has(k)) return reject('unexpected_context_field', { field: k });
    if (local) {
      const expected = {
        project_ref: sha(local.project_id).slice(0, 16),
        workspace_ref: sha(local.workspace_id).slice(0, 16),
        auth_scope_digest: sha(JSON.stringify(canonicalAuthScope(local.auth_scope))).slice(0, 16),
        source_version: String(local.source_version),
        owner_epoch: String(local.owner_epoch),
      };
      if (packet.context.project_ref !== expected.project_ref || packet.context.workspace_ref !== expected.workspace_ref) return reject('project_scope_mismatch');
      if (packet.context.auth_scope_digest !== expected.auth_scope_digest) return reject('auth_scope_mismatch');
      if (packet.context.source_version !== expected.source_version) return reject('stale_source_version');
      if (packet.context.owner_epoch !== expected.owner_epoch) return reject('stale_owner_epoch');
    }
  }
  if (local && remote) {
    const ctx = verifyRemoteTaskContext({ local, remote, nowMs });
    if (!ctx.allowed) return reject(ctx.code, { reason: ctx.reason || null });
  }
  const sanitizedRecipe = exportedCheck.recipe;
  return {
    ok: true, accepted: true, code: 'inbound_recipe_accepted',
    recipe_id: sanitizedRecipe.id, recipe_version: sanitizedRecipe.version,
    recipe_digest: sha(JSON.stringify(sanitizedRecipe)),
    read_only: true, synthetic_tests_only: true, raw_data_included: false,
    requires_environment_revalidation: true,
    local_permission_check_required: true,
    auto_enabled: false,
    stripped_fields: exportedCheck.stripped_fields,
  };
}

const ROUTER_METHOD_SCHEMA = 'tv4.sanitizedMethod.v1';
const ROUTER_METHOD_KEYS = new Set(['schema', 'methodId', 'taskClass', 'versionRange', 'precondition', 'changeType', 'validatorKind', 'rollbackSummary', 'syntheticTests', 'negativePatterns', 'requiredPermissionClass', 'environmentRevalidationRequired']);
const ROUTER_METHOD_FORBIDDEN = new Set(['projectId', 'projectName', 'source', 'rawSource', 'cookies', 'permissionScope', 'permissionGrant', 'customerData', 'privateConstants', 'sessionId', 'absolutePath', 'token', 'apiKey', 'email', 'note']);
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** Validate the Router/Tokonom TV4 sanitized method contract without enabling or granting anything. */
export function validateRouterMethodTransfer(obj = {}) {
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, code: 'invalid_router_method_transfer', errors: ['method_must_be_object'] };
  for (const k of Object.keys(obj)) {
    if (ROUTER_METHOD_FORBIDDEN.has(k)) errors.push(`forbidden:${k}`);
    else if (!ROUTER_METHOD_KEYS.has(k)) errors.push(`additionalProperty:${k}`);
  }
  for (const k of ROUTER_METHOD_KEYS) if (!(k in obj)) errors.push(`missing:${k}`);
  if (obj.schema !== ROUTER_METHOD_SCHEMA) errors.push('schema');
  if (typeof obj.methodId !== 'string' || !/^method-[A-Za-z0-9_.:-]{2,80}$/.test(obj.methodId)) errors.push('methodId');
  if (typeof obj.taskClass !== 'string' || obj.taskClass.length < 1 || obj.taskClass.length > 80) errors.push('taskClass');
  const vr = obj.versionRange;
  if (!vr || typeof vr !== 'object' || Array.isArray(vr)) errors.push('versionRange');
  else {
    for (const k of Object.keys(vr)) if (!['min', 'max'].includes(k)) errors.push(`versionRange.additionalProperty:${k}`);
    if (typeof vr.min !== 'string' || !SEMVER_RE.test(vr.min)) errors.push('versionRange.min');
    if (!(vr.max === null || (typeof vr.max === 'string' && SEMVER_RE.test(vr.max)))) errors.push('versionRange.max');
  }
  if (typeof obj.precondition !== 'string' || obj.precondition.length < 1 || obj.precondition.length > 200) errors.push('precondition');
  if (typeof obj.changeType !== 'string' || obj.changeType.length > 80) errors.push('changeType');
  if (typeof obj.validatorKind !== 'string' || obj.validatorKind.length > 80) errors.push('validatorKind');
  if (typeof obj.rollbackSummary !== 'string' || obj.rollbackSummary.length < 1 || obj.rollbackSummary.length > 200) errors.push('rollbackSummary');
  if (!Array.isArray(obj.syntheticTests) || obj.syntheticTests.length > 10) errors.push('syntheticTests');
  if (!Array.isArray(obj.negativePatterns) || obj.negativePatterns.length > 10) errors.push('negativePatterns');
  if (typeof obj.requiredPermissionClass !== 'string' || obj.requiredPermissionClass.length > 60) errors.push('requiredPermissionClass');
  if (obj.environmentRevalidationRequired !== true) errors.push('environmentRevalidationRequired');
  if (errors.length) return { ok: false, code: 'invalid_router_method_transfer', errors: [...new Set(errors)] };
  return {
    ok: true, schema: ROUTER_METHOD_SCHEMA, sanitized: true, raw_data_included: false,
    method: {
      schema: ROUTER_METHOD_SCHEMA, methodId: obj.methodId, taskClass: obj.taskClass,
      versionRange: { min: vr.min, max: vr.max }, precondition: obj.precondition, changeType: obj.changeType,
      validatorKind: obj.validatorKind, rollbackSummary: obj.rollbackSummary,
      syntheticTests: obj.syntheticTests.slice(0, 10), negativePatterns: obj.negativePatterns.slice(0, 10),
      requiredPermissionClass: obj.requiredPermissionClass, environmentRevalidationRequired: true,
    },
  };
}

/** Import a Router sanitized method as a NOT-enabled candidate needing local permission + revalidation. */
export function acceptRouterMethodTransfer(obj = {}, { localEnvironment = {} } = {}) {
  const valid = validateRouterMethodTransfer(obj);
  if (!valid.ok) return { ok: false, accepted: false, code: valid.code, errors: valid.errors, raw_data_included: false };
  return {
    ok: true, accepted: true, code: 'router_method_accepted_for_local_revalidation',
    method_id: valid.method.methodId, task_class: valid.method.taskClass,
    method_digest: sha(JSON.stringify(valid.method)),
    requires_environment_revalidation: true, environment_revalidation_required: true,
    local_permission_check_required: true, permission_grant_accepted: false,
    auto_enabled: false, enabled: false, imported_as: 'candidate_needs_revalidation',
    local_environment_digest: localEnvironment && Object.keys(localEnvironment).length
      ? sha(JSON.stringify(localEnvironment)) : null,
    raw_data_included: false,
  };
}
