/**
 * V5 E66 (NEX side) — acceptance list and scope-expansion stop.
 *
 * Extracts a testable acceptance list from the original request, marks DONE only when every
 * required check has verified evidence, keeps required security/regression checks and bug fixes
 * inside scope, records extra feature ideas in a short backlog without starting new work/billing,
 * and never deletes user-requested queued work. Model/browser claims are not verification evidence.
 */
import crypto from 'node:crypto';

export const ACCEPTANCE_SCOPE_SCHEMA = 'nex.acceptanceScope.v1';
const KINDS = new Set(['functional', 'critical_security', 'security', 'regression', 'bugfix', 'feature', 'documentation', 'other']);
const TRUSTED_EVIDENCE = new Set(['test', 'verifier', 'independent_check', 'local_check', 'acceptance_test']);
const UNTRUSTED_EVIDENCE = new Set(['model', 'model_response', 'assistant', 'browser', 'browser_text', 'page', 'template', 'old_template', 'client_claim']);
const ALWAYS_REQUIRED_KINDS = new Set(['critical_security', 'security', 'regression', 'bugfix']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

export function deriveAcceptanceScope({ request_id = 'req-1', user_request = null, items = [] } = {}) {
  const errors = [];
  if (!ID_RE.test(String(request_id))) errors.push('invalid_request_id');
  const out = [];
  const seen = new Set();
  if (!Array.isArray(items)) errors.push('items_must_be_array');
  for (const [i, raw] of (Array.isArray(items) ? items : []).entries()) {
    if (!isObj(raw)) { errors.push(`invalid_item:${i}`); continue; }
    if (!ID_RE.test(String(raw.id || ''))) { errors.push(`invalid_item_id:${i}`); continue; }
    if (seen.has(raw.id)) { errors.push(`duplicate_item_id:${raw.id}`); continue; }
    seen.add(raw.id);
    const kind = KINDS.has(raw.kind) ? raw.kind : 'functional';
    const mustBeRequired = ALWAYS_REQUIRED_KINDS.has(kind) || raw.kind === 'critical_security';
    const required = mustBeRequired ? true : raw.required !== false;
    out.push({
      id: raw.id, kind, required,
      text: typeof raw.text === 'string' ? raw.text.slice(0, 300) : null,
      text_digest: typeof raw.text === 'string' ? sha(raw.text) : null,
      testable: raw.testable !== false,
    });
  }
  if (out.length === 0 && !errors.length) {
    out.push({
      id: 'req-1', kind: 'functional', required: true,
      text: typeof user_request === 'string' ? user_request.slice(0, 300) : null,
      text_digest: typeof user_request === 'string' ? sha(user_request) : null, testable: true,
    });
  }
  if (errors.length) return { ok: false, code: 'invalid_acceptance_scope', errors };
  return {
    schema: ACCEPTANCE_SCOPE_SCHEMA, ok: true, request_id,
    user_request_digest: typeof user_request === 'string' ? sha(user_request) : null,
    acceptance_list: out,
    required_ids: out.filter(i => i.required).map(i => i.id),
    immutable: true,
  };
}

function trustedEvidence(itemId, evidence) {
  const e = isObj(evidence) ? evidence[itemId] : null;
  if (!isObj(e)) return { verified: false, reason: 'missing_evidence' };
  if (UNTRUSTED_EVIDENCE.has(String(e.verified_by || '').toLowerCase())) return { verified: false, reason: 'untrusted_evidence_ignored', source: e.verified_by };
  if (e.verified_by !== undefined && !TRUSTED_EVIDENCE.has(String(e.verified_by))) return { verified: false, reason: 'untrusted_evidence_ignored', source: e.verified_by };
  if (e.passed !== true) return { verified: false, reason: e.passed === false ? 'check_failed' : 'not_passed' };
  if (!TRUSTED_EVIDENCE.has(String(e.verified_by || ''))) return { verified: false, reason: 'verification_source_required' };
  return { verified: true, reason: 'verified', source: e.verified_by, evidence_ref: typeof e.evidence_ref === 'string' ? e.evidence_ref.slice(0, 120) : null };
}

export function evaluateScopeCompletion(input = {}) {
  const acceptance = Array.isArray(input.acceptance) ? input.acceptance : [];
  const evidence = isObj(input.evidence) ? input.evidence : {};
  const proposedExtras = Array.isArray(input.proposedExtras) ? input.proposedExtras : [];
  const queuedUserRequested = Array.isArray(input.queuedUserRequested) ? input.queuedUserRequested : [];
  const pendingRequired = [];
  const retainedChecks = [];
  const untrustedIgnored = [];
  const itemResults = [];
  for (const item of acceptance) {
    if (!isObj(item) || !ID_RE.test(String(item.id || ''))) continue;
    const check = trustedEvidence(item.id, evidence);
    const result = {
      id: item.id, kind: item.kind || 'functional', required: item.required !== false,
      verified: check.verified, reason: check.reason, evidence_ref: check.evidence_ref || null,
    };
    itemResults.push(result);
    if (result.required && !check.verified) {
      pendingRequired.push(item.id);
      retainedChecks.push({ id: item.id, kind: result.kind, reason: check.reason, retained_in_scope: true });
    }
    if (check.reason === 'untrusted_evidence_ignored') untrustedIgnored.push(item.id);
  }
  const backlog = [];
  const addedInScope = [];
  const extraResults = [];
  for (const raw of proposedExtras) {
    if (!isObj(raw) || !ID_RE.test(String(raw.id || ''))) continue;
    const kind = KINDS.has(raw.kind) ? raw.kind : 'feature';
    if (ALWAYS_REQUIRED_KINDS.has(kind) || raw.safety_or_regression === true) {
      const entry = {
        id: raw.id, kind, text_digest: typeof raw.text === 'string' ? sha(raw.text) : null,
        disposition: 'added_to_scope_required',
        reason: kind === 'bugfix' ? 'bug_fix_stays_in_scope' : 'required_safety_or_regression_check',
        retained_check: true,
      };
      addedInScope.push(entry);
      const check = trustedEvidence(raw.id, evidence);
      if (!check.verified) {
        pendingRequired.push(raw.id);
        retainedChecks.push({ id: raw.id, kind, reason: 'required_check_pending', retained_in_scope: true });
      }
      extraResults.push({ ...entry, verified: check.verified });
    } else {
      const b = {
        id: raw.id, kind, text_digest: typeof raw.text === 'string' ? sha(raw.text) : null,
        status: 'backlog', disposition: 'backlog_only', started: false, billable: false,
      };
      backlog.push(b);
      extraResults.push(b);
    }
  }
  const done = pendingRequired.length === 0 && acceptance.length > 0;
  const queuedPreserved = queuedUserRequested.map(x => (typeof x === 'string' ? x : (x && typeof x.id === 'string' ? x.id : null))).filter(Boolean);
  return {
    schema: ACCEPTANCE_SCOPE_SCHEMA,
    acceptance_count: acceptance.length,
    item_results: itemResults,
    pending_required: pendingRequired,
    retained_checks: retainedChecks,
    added_in_scope_after_review: addedInScope,
    extra_results: extraResults,
    backlog: backlog.slice(0, 20),
    backlog_count: backlog.length,
    untrusted_evidence_ignored: untrustedIgnored,
    queued_user_requested_preserved: queuedPreserved,
    queued_user_requested_deleted: 0,
    decision: done ? 'DONE' : 'LOCAL',
    done,
    scope_complete: done,
    stop_reason: done ? 'all_required_checks_verified' : 'required_check_pending',
    next_local_action: done ? null : { op: 'run_required_check', item_id: pendingRequired[0] },
    new_feature_started: false,
    new_provider_calls: 0,
    new_billable_calls: 0,
    payment_started: false,
    scope_expansion_stopped: true,
  };
}
