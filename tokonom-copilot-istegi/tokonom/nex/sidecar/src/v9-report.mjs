/**
 * TV9-N-1225 — W03 reproducible evidence report builder.
 * Uses policy `results()` on trusted local records with local source alias/commit/runId; rejects
 * duplicates, stale commits, runId/source mismatches, unknown statuses and missing required tests.
 * Report contains only ids/status codes/digests/markdown notes — never raw terminal output,
 * user text, URL queries, clipboard content or credentials.
 */
import crypto from 'node:crypto';
import { results } from './v9-policy.mjs';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COMMIT_RE = /^[a-f0-9]{7,64}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN']);

export class V9EvidenceReporter {
  constructor({ sourceAlias, commit, runId, required = [], now = Date.now } = {}) {
    this.sourceAlias = ID_RE.test(String(sourceAlias || '')) ? String(sourceAlias) : null;
    this.commit = COMMIT_RE.test(String(commit || '')) ? String(commit) : null;
    this.runId = typeof runId === 'string' && runId.length > 0 && runId.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(runId) ? runId : null;
    this.defaultRequired = Array.isArray(required) ? required.filter(x => typeof x === 'string' && ID_RE.test(x)) : [];
    this._now = typeof now === 'function' ? now : Date.now;
    this.records = [];
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }

  buildReport(options = {}) {
    const required = Array.isArray(options.required) ? options.required : this.defaultRequired;
    const records = Array.isArray(options.records) ? options.records : this.records;
    const sourceAlias = this.sourceAlias;
    const commit = this.commit;
    const runId = this.runId;
    if (!sourceAlias || !commit || !runId || !Array.isArray(required) || !required.length || required.length > 512 || !required.every(x => typeof x === 'string' && ID_RE.test(x)) || new Set(required).size !== required.length) {
      return { ok: false, code: 'invalid_report_source_or_required', accepted: false, raw_content_included: false };
    }
    const rejected = [];
    const seen = new Set();
    const acceptedRecords = [];
    const statusById = new Map();
    records.forEach((raw, idx) => {
      if (!isObj(raw) || typeof raw.id !== 'string' || !ID_RE.test(raw.id)) { rejected.push({ index: idx, code: 'invalid_record' }); return; }
      const id = raw.id;
      if (seen.has(id)) { rejected.push({ id, code: 'duplicate_record' }); return; }
      if (raw.source !== sourceAlias) { rejected.push({ id, code: 'source_mismatch' }); return; }
      if (typeof raw.commit !== 'string' || raw.commit !== commit) { rejected.push({ id, code: 'stale_or_unverified_commit' }); return; }
      if (raw.runId !== undefined && raw.runId !== runId) { rejected.push({ id, code: 'runid_mismatch' }); return; }
      if (raw.runId === undefined) { rejected.push({ id, code: 'missing_runid' }); return; }
      if (!STATUSES.includes(raw.status)) { rejected.push({ id, code: 'unknown_status' }); return; }
      seen.add(id); statusById.set(id, raw.status);
      acceptedRecords.push({ id, status: raw.status, source: sourceAlias });
    });
    let policyResult;
    let policyError = null;
    if (acceptedRecords.length > 0) {
      try { policyResult = results(required, acceptedRecords, sourceAlias); }
      catch (e) { policyError = e?.message || 'results_input_rejected'; }
    }
    if (!policyResult) {
      const totals = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
      for (const r of acceptedRecords) totals[r.status] += 1;
      for (const id of required) if (!seen.has(id)) totals.NOT_RUN += 1;
      policyResult = { accepted: false, totals, markdown: Object.entries(totals).map(([s, n]) => '- ' + s + ' ' + n).join('\n') + '\n' };
    }
    const missing = required.filter(id => !seen.has(id));
    const accepted = policyResult.accepted === true && rejected.length === 0 && policyError === null && missing.length === 0;
    const matrix = required.map(id => ({ id, status: statusById.get(id) || 'NOT_RUN', evidence_present: seen.has(id) }));
    const docs = options.apiDocs && typeof options.apiDocs.docs === 'string' ? { docs: options.apiDocs.docs, docs_sha256: sha(options.apiDocs.docs), template_id: options.apiDocs.templateId || null } : null;
    const featureMatrix = Object.entries(policyResult.totals).map(([status, count]) => `- ${status}: ${count}`);
    const lines = [
      `# TV9-N-1225 Evidence Report (${sourceAlias})`,
      '', `Local source alias: \`${sourceAlias}\` · commit: \`${commit}\` · runId: \`${runId}\``,
      `Accepted: **${accepted}**`, '', '## Summary', ...featureMatrix, '',
      '## Feature matrix', '| Test | Status | Evidence present |', '|---|---|---|', ...matrix.map(m => `| ${m.id} | ${m.status} | ${m.evidence_present ? 'yes' : 'no'} |`), '',
      '## Missing work', ...(missing.length ? missing.map(id => `- ${id}`) : ['- none']), '',
      '## Rejected evidence', ...(rejected.length ? rejected.map(r => `- ${r.id || 'record'}: ${r.code}`) : ['- none']), '',
      '## API usage notes', docs ? docs.docs : '- No API docs attached; use local template catalogue/documentation endpoint.', '',
      '## Scope', '- Single-machine local evidence only; not two physical PCs.', '- No raw terminal output, user text, URL query, clipboard or credentials included.', '',
    ];
    return {
      ok: true, accepted, totals: policyResult.totals, missing, rejected, matrix, required_count: required.length,
      accepted_record_count: acceptedRecords.length, policy_markdown: policyResult.markdown,
      report_markdown: lines.join('\n'), raw_content_included: false, single_machine_evidence: true, two_physical_pcs: false,
      source_identity: { source_alias: sourceAlias, commit, runId, local_source_bound: true },
      api_usage_notes: docs ? { template_id: docs.template_id, docs_sha256: docs.docs_sha256, docs: docs.docs } : null,
      generated_at_ms: this._nowMs(),
    };
  }
}

export default { V9EvidenceReporter, STATUSES };
