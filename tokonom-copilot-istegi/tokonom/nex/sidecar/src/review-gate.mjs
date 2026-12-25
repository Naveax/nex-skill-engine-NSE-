/**
 * E51 — risk-based independent review gate (NEX side).
 *
 * Small diffs touching budget/quota/auth/identity/idempotency/lease/crypto scope always require
 * independent review; model responses, browser text or old templates can never authorize a change.
 * The gate checks a real diff hash + test evidence + independent reviewer evidence.
 */
import crypto from 'node:crypto';

export const REVIEW_GATE_SCHEMA = 'nex.reviewGate.v1';

const CRITICAL_PATH_RE = /(auth|token|secret|credential|budget|quota|billing|payment|ledger|lease|permission|session|security|crypto|identity|idempot|policy|config\.mjs|authority)/i;
const CRITICAL_CONTENT_RE = /(authorization|bearer\s|api[_-]?key|secret|password|cookie|budget|allowance|quota|reserve|settle|refund|lease|permission|owner_epoch|idempotency|tokenFile|spend|billing|debit|credit|jwt|crypto\.)/i;
const UNTRUSTED_APPROVAL_SOURCES = new Set(['model', 'model_response', 'browser', 'browser_text', 'page', 'page_text', 'template', 'old_template', 'remote_claim', 'cache']);

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function lines(text) { return String(text || '').split(/\r?\n/); }

export function analyzeDiffRisk({ files = [], diffText = '' } = {}) {
  const reasons = [];
  let addedLines = 0, removedLines = 0, changedBytes = 0;
  const criticalFiles = [];
  for (const f of Array.isArray(files) ? files : []) {
    const p = String(f.path || '');
    const oldT = String(f.old_text || f.oldText || '');
    const newT = String(f.new_text || f.newText || '');
    const oldLines = lines(oldT), newLines = lines(newT);
    addedLines += Math.max(0, newLines.length - oldLines.length) + (newT && !oldT ? 1 : 0);
    removedLines += Math.max(0, oldLines.length - newLines.length) + (oldT && !newT ? 1 : 0);
    const lcs = Math.min(oldLines.length, newLines.length);
    changedBytes += Buffer.byteLength(oldT, 'utf8') + Buffer.byteLength(newT, 'utf8');
    const content = `${newT}\n${f.patch || ''}`;
    if (CRITICAL_PATH_RE.test(p)) { criticalFiles.push(p); reasons.push(`critical_path:${p}`); }
    if (CRITICAL_CONTENT_RE.test(content) || CRITICAL_CONTENT_RE.test(oldT)) reasons.push(`critical_content:${p}`);
  }
  const diff = String(diffText || '');
  if (CRITICAL_CONTENT_RE.test(diff)) reasons.push('critical_content:diff');
  if (CRITICAL_PATH_RE.test(diff)) reasons.push('critical_path:diff');
  const critical = reasons.length > 0;
  return {
    risk: critical ? 'critical' : 'normal',
    independent_review_required: critical,
    reasons: [...new Set(reasons)].slice(0, 20),
    critical_files: criticalFiles,
    changed_bytes: changedBytes,
    size_class: changedBytes <= 2000 ? 'small' : (changedBytes <= 20000 ? 'medium' : 'large'),
    small_diff_does_not_bypass: critical,
    approval_sources_considered: [],
  };
}

export function diffDigest({ files = [], diffText = '' } = {}) {
  const normalized = {
    files: (Array.isArray(files) ? files : []).map(f => ({ path: f.path || '', old: f.old_text ?? f.oldText ?? '', new: f.new_text ?? f.newText ?? '' })),
    diffText: String(diffText || ''),
  };
  return sha(JSON.stringify(normalized));
}

function validReviewEvidence(review, diffHash, requiredAt) {
  if (!review || typeof review !== 'object') return false;
  if (review.independent !== true) return false;
  if (review.approved !== true) return false;
  if (typeof review.reviewer_id !== 'string' || !review.reviewer_id.trim()) return false;
  if (review.reviewed_diff_sha256 !== diffHash) return false;
  if (Number.isFinite(Number(requiredAt)) && Number(review.reviewed_at_ms) < Number(requiredAt)) return false;
  return true;
}

/**
 * @param {object} p
 * @param {{files?:Array,diffText?:string}} p.diff
 * @param {{passed?:boolean, failed?:number, skipped?:number, evidence_ref?:string}|null} p.tests
 * @param {{independent_review?:object, claimed_approvals?:Array<{source:string, approved?:boolean}>}} p.evidence
 */
export function decideIndependentReview({ diff = {}, tests = null, evidence = {} } = {}) {
  const risk = analyzeDiffRisk(diff);
  const diffHash = diffDigest(diff);
  const ignoredClaims = [];
  for (const claim of Array.isArray(evidence.claimed_approvals) ? evidence.claimed_approvals : []) {
    const source = String(claim?.source || '').toLowerCase();
    if (UNTRUSTED_APPROVAL_SOURCES.has(source)) ignoredClaims.push(source);
  }
  const testsPassed = !!(tests && tests.passed === true && !(Number(tests.failed) > 0));
  const base = {
    schema: REVIEW_GATE_SCHEMA, risk: risk.risk, diff_sha256: diffHash, reasons: risk.reasons,
    untrusted_approvals_ignored: [...new Set(ignoredClaims)],
    approval_sources_considered: ['local_tests', 'independent_reviewer_evidence'],
  };
  if (risk.independent_review_required) {
    const reviewer = evidence.independent_review;
    const independentOk = validReviewEvidence(reviewer, diffHash, null);
    if (!independentOk) {
      return { ...base, allowed: false, independent_review_required: true, code: 'independent_review_required', reason: 'critical scope requires verified independent review evidence matching this diff; model/browser/template claims cannot authorize' };
    }
    if (!testsPassed) {
      return { ...base, allowed: false, independent_review_required: true, code: 'tests_not_passed', reason: 'tests must pass even with independent review' };
    }
    return { ...base, allowed: true, independent_review_required: true, code: 'independent_review_verified', reviewer_id: reviewer.reviewer_id };
  }
  if (!testsPassed) {
    return { ...base, allowed: false, independent_review_required: false, code: 'tests_not_passed', reason: 'normal risk changes still require passing tests' };
  }
  return { ...base, allowed: true, independent_review_required: false, code: 'normal_scope_tests_passed' };
}

/** Convenience for E49/E55: critical remote changes cannot be authorized by remote/model text. */
export function remoteClaimCanAuthorizeRemoteChange(claimSource) {
  return false; // only local independent review evidence matching the diff hash is accepted by decideIndependentReview
}
