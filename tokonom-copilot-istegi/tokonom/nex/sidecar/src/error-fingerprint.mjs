/**
 * E47 — error fingerprinting, quota-scope attribution, diagnosis recipes and command-result reuse.
 *
 * Same error code/message may represent different providers, quota groups, page/source versions and
 * task states. A fingerprint matches candidates only; diagnosis recipes must re-check all current
 * preconditions and successful old answers are never reused directly. Reuse of command results is
 * allowed only for the exact same command + source version/digest + tool version + environment.
 */
import crypto from 'node:crypto';

export const ERROR_FINGERPRINT_SCHEMA = 'nex.errorFingerprint.v1';
export const DIAGNOSIS_SCHEMA = 'nex.diagnosisRecipe.v1';

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function s(v, max = 120) { return v === undefined || v === null ? null : String(v).slice(0, max); }

export function stripErrorNoise(message) {
  const raw = typeof message === 'string' ? message.slice(0, 2000) : '';
  let cleaned = raw
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?:req|request|trace|session|call|id)[-_=:][A-Za-z0-9_.:-]{4,}\b/gi, '<id>')
    .replace(/\b(?:took|elapsed|latency|retry[-_ ]?after[:= ]*)\s*\d+(?:\.\d+)?\s*(?:ms|s|seconds?)?\b/gi, '<dur>');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  const locMatch = raw.match(/(?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.(?:mjs|js|ts|py|json|md|ps1):\d+(?::\d+)?/);
  return { cleaned, stripped_timestamps: cleaned !== raw, first_meaningful_location: locMatch ? locMatch[0].slice(0, 160) : null };
}

/**
 * Effective quota scope attribution: an error only blocks the provider/policy scope it belongs
 * to. A claimed scope differing from the policy group is flagged and never applied to the wrong group.
 */
export function resolveErrorQuotaScope({ provider = null, policyGroup = null, claimedGroup = null, accountRef = null } = {}) {
  const policy = s(policyGroup, 80) || null;
  const claimed = s(claimedGroup, 80) || null;
  const mismatch = !!(policy && claimed && policy !== claimed);
  return {
    provider: s(provider, 60),
    account_ref: s(accountRef, 80),
    policy_group: policy,
    claimed_group: claimed,
    effective_scope: policy || claimed || s(provider, 60) || 'unknown',
    scope_mismatch: mismatch,
    apply_to_claimed_group: false,
  };
}

export function buildErrorFingerprint(input = {}) {
  const noise = stripErrorNoise(input.message || '');
  const firstLocation = s(input.first_error_location || noise.first_meaningful_location, 160);
  const scope = resolveErrorQuotaScope({
    provider: input.provider, policyGroup: input.quota_group || input.policy_group,
    claimedGroup: input.claimed_quota_group, accountRef: input.account_ref,
  });
  const dims = {
    error_code: s(input.error_code || input.code || 'unknown', 80),
    provider: scope.provider,
    quota_scope: s(input.quota_scope || scope.effective_scope, 80),
    quota_group_mismatch: scope.scope_mismatch,
    page_version: s(input.page_version, 80),
    source_version: s(input.source_version, 120),
    source_digest: s(input.source_digest, 128),
    task_state: s(input.task_state || 'unknown', 60),
    validator_version: s(input.validator_version || 'unknown', 60),
    tool_version: s(input.tool_version || 'unknown', 60),
    affected_symbol: s(input.affected_symbol, 120),
    first_error_location: firstLocation,
  };
  const fingerprint = sha(canonical(dims));
  return {
    schema: ERROR_FINGERPRINT_SCHEMA,
    fingerprint,
    dims,
    quota_scope: scope,
    normalized_message_digest: noise.cleaned ? sha(noise.cleaned).slice(0, 32) : null,
    stripped_timestamps: noise.stripped_timestamps,
  };
}

export function validateDiagnosisRecipe(recipe) {
  const errors = [];
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) return { ok: false, errors: ['recipe_must_be_object'] };
  if (recipe.schema !== DIAGNOSIS_SCHEMA) errors.push('invalid_schema');
  if (typeof recipe.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,60}$/.test(recipe.id)) errors.push('invalid_id');
  if (typeof recipe.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(recipe.version)) errors.push('invalid_version');
  const pre = recipe.preconditions;
  if (!pre || typeof pre !== 'object' || Array.isArray(pre)) errors.push('preconditions_required');
  else {
    const allowed = ['error_code', 'provider', 'quota_scope', 'page_version', 'source_version', 'source_digest', 'task_state', 'validator_version', 'tool_version', 'affected_symbol'];
    for (const k of Object.keys(pre)) if (!allowed.includes(k)) errors.push(`unsupported_precondition:${k}`);
    if (!pre.error_code) errors.push('error_code_precondition_required');
  }
  if (Array.isArray(recipe.steps) || (recipe.steps && typeof recipe.steps !== 'string')) {
    const steps = Array.isArray(recipe.steps) ? recipe.steps : [];
    if (steps.some(st => /click|send|write|delete|execute|shell|run/i.test(String(st.action || st)))) errors.push('diagnosis_recipe_must_be_diagnostic_only');
  }
  if (typeof recipe.summary !== 'string' || !recipe.summary.trim()) errors.push('summary_required');
  return { ok: errors.length === 0, errors };
}

export function checkPreconditions(recipe, current = {}) {
  const pre = recipe.preconditions || {};
  const dims = current.dims || {};
  const source = { ...dims, ...current };
  const mismatched = [];
  for (const [key, expected] of Object.entries(pre)) {
    if (source[key] === undefined || String(source[key]) !== String(expected)) mismatched.push(key);
  }
  return { ok: mismatched.length === 0, mismatched };
}

/** Select a diagnosis candidate only when current preconditions match; never reuse old answers directly. */
export function lookupDiagnosis({ recipes = [], history = [], current = {} } = {}) {
  const staleHistory = history.filter(h => {
    if (String(h.source_version ?? '') !== String(current.source_version ?? '')) return true;
    if (String(h.source_digest ?? '') !== String(current.source_digest ?? '')) return true;
    if (String(h.tool_version ?? '') !== String(current.tool_version ?? '')) return true;
    if (String(h.validator_version ?? '') !== String(current.validator_version ?? '')) return true;
    return false;
  });
  const rejected = [];
  for (const recipe of recipes) {
    const valid = validateDiagnosisRecipe(recipe);
    if (!valid.ok) { rejected.push({ recipe_id: recipe?.id || null, code: 'invalid_recipe', errors: valid.errors }); continue; }
    const check = checkPreconditions(recipe, current);
    if (!check.ok) { rejected.push({ recipe_id: recipe.id, code: 'precondition_failed', mismatched: check.mismatched }); continue; }
    if (current.fingerprint && recipe.fingerprint && recipe.fingerprint !== current.fingerprint) {
      rejected.push({ recipe_id: recipe.id, code: 'fingerprint_mismatch' });
      continue;
    }
    // Even a matching recipe is a diagnosis candidate only; the successful old answer is NOT served.
    const oldAnswerReusable = history.some(h => h.fingerprint === current.fingerprint && !staleHistory.includes(h) && h.success === true);
    return {
      ok: true,
      matched_recipe: { id: recipe.id, version: recipe.version, summary: recipe.summary, steps: recipe.steps || [] },
      requires_rerun: true,
      reused_old_result: false,
      old_success_matches_current: oldAnswerReusable,
      stale_history_rejected: staleHistory.length,
      rejected_candidates: rejected,
    };
  }
  return { ok: false, code: 'no_matching_diagnosis', requires_rerun: false, reused_old_result: false, stale_history_rejected: staleHistory.length, rejected_candidates: rejected };
}

export function commandResultKey({ command = '', source_version = '', source_digest = '', tool_version = '', environment_digest = '' } = {}) {
  return sha(canonical({
    command: String(command).slice(0, 400),
    source_version: String(source_version), source_digest: String(source_digest),
    tool_version: String(tool_version), environment_digest: String(environment_digest),
  }));
}

export function validateCommandReuse(entry, current = {}) {
  if (!entry || typeof entry !== 'object') return { allowed: false, code: 'missing_entry' };
  if (String(entry.command || '') !== String(current.command || '')) return { allowed: false, code: 'different_command' };
  if (String(entry.source_version ?? '') !== String(current.source_version ?? '')) return { allowed: false, code: 'stale_source_version' };
  if (String(entry.source_digest ?? '') !== String(current.source_digest ?? '')) return { allowed: false, code: 'stale_source_digest' };
  if (String(entry.tool_version ?? '') !== String(current.tool_version ?? '')) return { allowed: false, code: 'stale_tool_version' };
  if (String(entry.environment_digest ?? '') !== String(current.environment_digest ?? '')) return { allowed: false, code: 'stale_environment' };
  const entryKey = entry.key || commandResultKey(entry);
  const currentKey = commandResultKey(current);
  if (entryKey !== currentKey) return { allowed: false, code: 'stale_key' };
  if (current.observed_result_digest && entry.result_digest && entry.result_digest !== current.observed_result_digest) {
    return { allowed: false, code: 'result_diverged_same_key' };
  }
  return { allowed: true, code: 'exact_match' };
}

/**
 * Same command run against different source versions/environments with different results:
 * old result is not valid; callers must re-run and re-verify.
 */
export function detectCommandResultDivergence({ command, runs = [] } = {}) {
  const sameCommand = runs.filter(r => String(r.command || '') === String(command || ''));
  const decisions = [];
  let divergence = false;
  for (let i = 0; i < sameCommand.length; i++) {
    for (let j = i + 1; j < sameCommand.length; j++) {
      const a = sameCommand[i], b = sameCommand[j];
      const sameKey = commandResultKey(a) === commandResultKey(b);
      const differentResult = String(a.result_digest ?? '') !== String(b.result_digest ?? '');
      if (differentResult) {
        divergence = true;
        decisions.push({ a: a.run_id || i, b: b.run_id || j, same_key: sameKey, reason: sameKey ? 'nondeterministic_same_key' : 'different_source_or_environment' });
      }
    }
  }
  return {
    command: String(command || ''), runs_compared: sameCommand.length,
    divergence, decisions,
    invalidate_old_results: divergence,
    rerun_required: divergence,
  };
}

export function filterReusableCommandResults(entries = [], current = {}) {
  let reused = 0; const rejected = [];
  for (const e of entries) {
    const check = validateCommandReuse(e, current);
    if (check.allowed) reused += 1; else rejected.push({ key: e.key || null, code: check.code });
  }
  return { reused, rejected, all_stale: entries.length > 0 && reused === 0 };
}
