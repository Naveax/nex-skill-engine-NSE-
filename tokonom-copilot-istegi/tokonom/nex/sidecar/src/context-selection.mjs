/**
 * V5 E65 (NEX side) — conversation/tab suitability signal and separated cost components.
 *
 * NEX never selects the Router's model/context and never crosses user/project boundaries. It emits
 * only whether a context (warm session / short checkpoint / fresh start) is eligible under the same
 * principal, workspace/project, tab ownership, current revision and freshness, and a separated
 * local cost breakdown (new input, cache, tool schemas, reread, recovery, wait). The final choice
 * and all economic decisions stay with Router (`selection_authority:'router'`).
 */
import crypto from 'node:crypto';
import { canonicalJson } from './file-lock.mjs';

export const CONTEXT_SELECTION_SCHEMA = 'nex.contextSuitability.v1';
export const LOCAL_SIGNAL_WEIGHTS = Object.freeze({
  new_input_bytes: 1, cache_read_bytes: 1, cache_write_bytes: 1.25, tool_schema_bytes: 1,
  reread_bytes: 1, recovery_units: 1000, wait_ms: 1,
});
const COST_ITEMS = Object.keys(LOCAL_SIGNAL_WEIGHTS);

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function str(v) { return typeof v === 'string' && v.length > 0; }

/** Same-principal/scope/tab/current-revision suitability. Rejects wrong tab, other project, stale revision. */
export function evaluateContextSuitability(input = {}, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs ?? input.nowMs)) ? Number(opts.nowMs ?? input.nowMs) : Date.now();
  const maxAgeMs = Math.max(100, Math.min(86400000, Number(opts.maxAgeMs ?? input.maxAgeMs) || 300000));
  const maxClockSkewMs = Math.max(0, Number(opts.maxClockSkewMs ?? input.maxClockSkewMs) || 0);
  const scope = isObj(input.scope) ? input.scope : {};
  const context = isObj(input.context) ? input.context : {};
  const required = isObj(input.required) ? input.required : {};
  const reasons = [];
  if (!str(context.context_id)) reasons.push('context_id_missing');
  if (!str(scope.principal) || !str(context.principal)) reasons.push('principal_missing');
  else if (scope.principal !== context.principal) reasons.push('principal_scope_mismatch');
  if (!str(scope.workspace) || !str(scope.project) || !str(context.workspace) || !str(context.project)) reasons.push('project_scope_missing');
  else if (scope.workspace !== context.workspace || scope.project !== context.project) reasons.push('project_scope_mismatch');

  const owner = isObj(context.owner) ? context.owner : {};
  if (!str(context.tab_id) || !str(owner.tab_id) || owner.tab_id !== context.tab_id) reasons.push('tab_not_owned');
  else if (owner.principal && context.principal && owner.principal !== context.principal) reasons.push('tab_ownership_mismatch');
  const otherActive = new Set([
    ...(Array.isArray(scope.other_active_conversation_ids) ? scope.other_active_conversation_ids : []),
    ...(Array.isArray(scope.active_conversation_ids) ? scope.active_conversation_ids : []),
  ].filter(x => typeof x === 'string'));
  if (scope.active_conversation_id) otherActive.delete(scope.active_conversation_id);
  if (str(context.conversation_id) && otherActive.has(context.conversation_id)) {
    reasons.push('active_conversation_conflict');
  }
  if (required.expected_revision !== undefined || required.current_revision !== undefined) {
    const expected = required.expected_revision ?? required.current_revision;
    if (!str(context.revision)) reasons.push('stale_revision');
    else if (String(context.revision) !== String(expected)) reasons.push('stale_revision');
  } else if (!str(context.revision)) reasons.push('stale_revision');
  if (required.source_version !== undefined) {
    const checkpoint = isObj(context.checkpoint) ? context.checkpoint : null;
    if (checkpoint && checkpoint.source_version !== undefined && String(checkpoint.source_version) !== String(required.source_version)) reasons.push('checkpoint_source_mismatch');
    if (context.source_version !== undefined && String(context.source_version) !== String(required.source_version)) reasons.push('source_version_mismatch');
  }
  if (context.updated_at_ms !== undefined) {
    const age = nowMs - Number(context.updated_at_ms);
    if (!Number.isFinite(age) || age > maxAgeMs) reasons.push('stale_context');
    if (age < 0 && Math.abs(age) > maxClockSkewMs) reasons.push('context_clock_skew');
  }
  if (context.freshness_ms !== undefined) {
    const observed = Number(context.observed_at_ms ?? context.updated_at_ms);
    if (!Number.isFinite(observed) || nowMs - observed > Number(context.freshness_ms)) reasons.push('stale_context');
  }
  if (context.checkpoint !== undefined) {
    const cp = context.checkpoint;
    if (!isObj(cp) || cp.valid !== true || cp.verified === false) reasons.push('checkpoint_invalid');
    else if (cp.revision !== undefined && str(context.revision) && String(cp.revision) !== String(context.revision)) reasons.push('checkpoint_revision_mismatch');
  } else if (required.require_checkpoint === true) reasons.push('checkpoint_invalid');

  const suitable = reasons.length === 0;
  const contextRef = sha(canonicalJson({ scope_principal: scope.principal || null, workspace: scope.workspace || null, project: scope.project || null, context_id: context.context_id || null })).slice(0, 16);
  return {
    schema: CONTEXT_SELECTION_SCHEMA,
    context_id: context.context_id || null,
    context_ref: contextRef,
    conversation_ref: context.conversation_id ? sha(String(context.conversation_id)).slice(0, 16) : null,
    suitable,
    eligible_for_reuse: suitable,
    reuse_allowed: suitable,
    data_transfer_bytes: 0,
    active_conversation_modified: false,
    code: suitable ? 'context_suitable' : reasons[0],
    reasons: [...new Set(reasons)],
    checks: {
      same_principal: !reasons.includes('principal_scope_mismatch') && !reasons.includes('principal_missing'),
      same_project_workspace: !reasons.includes('project_scope_mismatch') && !reasons.includes('project_scope_missing'),
      tab_owned: !reasons.includes('tab_not_owned') && !reasons.includes('tab_ownership_mismatch'),
      current_revision: !reasons.includes('stale_revision'),
      fresh: !reasons.includes('stale_context') && !reasons.includes('context_clock_skew'),
      other_active_conversation_untouched: true,
    },
    selection_authority: 'router',
    evaluated_at_ms: nowMs,
  };
}

function finiteNonNeg(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0; }

/**
 * Advisory cost signal. All cost items are kept separate; any missing item -> UNKNOWN/incomplete
 * candidate (not eligible). Economic cost in USD remains UNKNOWN; no savings ratio is published.
 */
export function buildContextCostSignal(candidates = [], opts = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const views = [];
  for (const c of list) {
    const suit = c?.suitability && typeof c.suitability === 'object' ? c.suitability : null;
    const id = c?.context_id ?? suit?.context_id ?? c?.context?.context_id ?? null;
    const suitable = !!(suit && suit.suitable === true);
    const m = isObj(c?.measurements) ? c.measurements : {};
    const missing = COST_ITEMS.filter(k => !finiteNonNeg(m[k]));
    const costComplete = missing.length === 0;
    const breakdown = {};
    for (const k of COST_ITEMS) breakdown[k] = finiteNonNeg(m[k]) ? m[k] : null;
    let total = null;
    if (costComplete) total = COST_ITEMS.reduce((s, k) => s + m[k] * LOCAL_SIGNAL_WEIGHTS[k], 0);
    const eligible = suitable && costComplete;
    views.push({
      context_id: id,
      context_ref: suit?.context_ref || c?.context_ref || null,
      suitable,
      eligibility_reasons: suitable ? [] : (suit?.reasons || ['suitability_missing']),
      cost_complete: costComplete,
      missing_cost_items: missing,
      cost_breakdown: breakdown,
      weights_local_only: { ...LOCAL_SIGNAL_WEIGHTS },
      total_local_signal_units: total,
      money_cost_usd: 'UNKNOWN',
      verified_quality: c?.verified_quality === undefined ? 'UNKNOWN' : c.verified_quality,
      eligible,
      reuse_allowed: eligible,
      data_transfer_bytes: 0,
      excluded_reason: eligible ? null : (!suitable ? 'out_of_scope_or_stale_context' : 'incomplete_cost_items_unknown'),
    });
  }
  const eligible = views.filter(v => v.eligible && typeof v.total_local_signal_units === 'number');
  eligible.sort((a, b) => (a.total_local_signal_units - b.total_local_signal_units) || String(a.context_id).localeCompare(String(b.context_id)));
  const cheapest = eligible[0] || null;
  const rawCheapest = [...views].filter(v => typeof v.total_local_signal_units === 'number').sort((a, b) => a.total_local_signal_units - b.total_local_signal_units)[0] || null;
  return {
    schema: CONTEXT_SELECTION_SCHEMA,
    advisory_only: true,
    selection_authority: 'router',
    candidates: views,
    eligible_count: eligible.length,
    excluded_count: views.length - eligible.length,
    reuse_count: eligible.filter(v => v.reuse_allowed).length,
    reusable_context_refs: eligible.map(v => v.context_ref),
    data_transfer_bytes: 0,
    advisory_lowest_valid_cost_context_id: cheapest?.context_id ?? null,
    advisory_lowest_valid_cost_context_ref: cheapest?.context_ref ?? null,
    lowest_valid_cost_found: !!cheapest,
    raw_cheapest_was_excluded: !!(rawCheapest && !rawCheapest.eligible),
    cost_items_separated: [...COST_ITEMS],
    economic_cost_usd: 'UNKNOWN',
    cost_savings_ratio: 'UNKNOWN',
    note: 'NEX provides suitability and separated local cost components only; Router makes the selection. Local signal weights are not money and no real savings ratio is claimed.',
  };
}

export function evaluateAndSignalContexts({ scope, candidates = [], required = {}, nowMs = Date.now(), maxAgeMs, maxClockSkewMs } = {}) {
  const enriched = (Array.isArray(candidates) ? candidates : []).map(c => {
    const suitability = evaluateContextSuitability({ scope, context: c.context, required }, { nowMs, maxAgeMs, maxClockSkewMs });
    return { ...c, context_id: c.context_id ?? c.context?.context_id ?? suitability.context_id, suitability };
  });
  return {
    candidates: enriched.map(c => ({ context_id: c.context_id, suitability: c.suitability })),
    signal: buildContextCostSignal(enriched),
  };
}
