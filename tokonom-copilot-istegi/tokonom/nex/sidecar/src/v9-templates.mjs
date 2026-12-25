/**
 * TV9-N-1225 — local read-only template catalog, generated API client/docs, cache invalidation,
 * independent parametric test runner and API-doc vs implementation drift detector.
 * No runtime compilation/eval of generated text, no external commands/network, no raw content in reports.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generate } from './v9-policy.mjs';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const METHOD_OK = new Set(['GET', 'HEAD']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

export const V9_DEFAULT_CATALOG = Object.freeze({
  'sidecar-readonly-v1': {
    version: '1', docsVersion: '1.0.0', license: 'Project-Internal-1.0',
    description: 'Trusted read-only NEX sidecar internal API (GET/HEAD only)',
    endpoints: [
      { id: 'health', method: 'GET', path: '/health', summary: 'Liveness', expectKeys: ['ok', 'service', 'version'], responseKeys: ['ok', 'service', 'version'], public: true },
      { id: 'models', method: 'GET', path: '/v1/models', summary: 'Available models', expectKeys: ['object', 'data'], responseKeys: ['data', 'object'] },
      { id: 'providers', method: 'GET', path: '/v1/providers', summary: 'Provider catalog', expectKeys: ['object', 'data'], responseKeys: ['data', 'object'] },
      { id: 'v1_health', method: 'GET', path: '/v1/health', summary: 'Local API health', expectKeys: ['ok', 'service', 'version', 'local_api'], responseKeys: ['local_api', 'ok', 'service', 'version'], public: true },
      { id: 'v8_status', method: 'GET', path: '/v1/v8/status', summary: 'Preserved V8 runtime status', expectKeys: ['schema', 'mode', 'counters'], responseKeys: ['counters', 'mode', 'schema'] },
      { id: 'v9_status', method: 'GET', path: '/v1/v9/status', summary: 'V9 runtime status', expectKeys: ['schema', 'mode', 'counters'], responseKeys: ['counters', 'mode', 'schema'] },
    ],
  },
});

function cloneCatalog(cat) {
  const out = {};
  for (const [id, e] of Object.entries(cat || V9_DEFAULT_CATALOG)) out[id] = JSON.parse(JSON.stringify(e));
  return out;
}
function specOf(entry) {
  return entry.endpoints.map(e => ({ id: e.id, method: e.method, path: e.path }));
}
function safeEndpointView(e) { return { id: e.id, method: e.method, path: e.path }; }

export class V9TemplateManager {
  constructor({ catalog = null, outputDir = null, now = Date.now } = {}) {
    this.catalog = cloneCatalog(catalog || V9_DEFAULT_CATALOG);
    this.outputDir = outputDir ? path.resolve(outputDir) : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.cache = new Map();
    this.counters = {
      generations: 0, cache_hits: 0, cache_invalidations: 0, files_written: 0,
      manual_edits_preserved: 0, drift_checks: 0, drift_findings: 0,
      test_suites: 0, test_cases: 0, test_failures: 0,
    };
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  validateTemplateId(id) { return typeof id === 'string' && ID_RE.test(id) && Object.prototype.hasOwnProperty.call(this.catalog, id); }
  listTemplates() {
    return Object.entries(this.catalog).map(([id, e]) => ({
      templateId: id, version: e.version, description: e.description || '',
      endpoints: (e.endpoints || []).map(safeEndpointView),
      cached_fingerprint: this.cache.get(id)?.fingerprint || null,
    }));
  }
  setCatalogEntry(id, entry) {
    if (typeof id !== 'string' || !ID_RE.test(id) || !isObj(entry) || !Array.isArray(entry.endpoints)) return { ok: false, code: 'invalid_catalog_entry' };
    try { generate(specOf(entry)); } catch { return { ok: false, code: 'unsafe_template_definition' }; }
    this.catalog[id] = JSON.parse(JSON.stringify({ version: String(entry.version || '1'), description: entry.description || '', endpoints: entry.endpoints }));
    return { ok: true, templateId: id, version: this.catalog[id].version };
  }
  _docs(id, entry, generatedDocs) {
    const hasMeta = entry.docsVersion || entry.license || entry.description || (entry.endpoints || []).some(e => e.summary || e.responseKeys);
    if (!hasMeta) return generatedDocs;
    const ops = (entry.endpoints || []).slice().sort((a, b) => a.id < b.id ? -1 : 1);
    return [
      `# ${id} (${entry.docsVersion || entry.version || '1'})`, '',
      entry.description || '', '',
      `License: ${entry.license || 'Project-Internal-1.0'}. Authorization: host-existing per-route authorization preserved; no ACL logic generated.`, '',
      '| İşlem | Yöntem | Yol | Özet | Beklenen alanlar |', '|---|---|---|---|---|',
      ...ops.map(e => `| ${e.id} | ${e.method} | ${e.path} | ${String(e.summary || '').replace(/\|/g, '/')} | ${(e.responseKeys || []).join(', ')} |`),
      '', String(generatedDocs).trimEnd(), '',
    ].join('\n');
  }
  _entry(id) {
    if (!this.validateTemplateId(id)) return { error: { ok: false, code: 'unknown_template_id' } };
    const entry = this.catalog[id];
    let generated;
    try { generated = generate(specOf(entry)); } catch { return { error: { ok: false, code: 'unsafe_template_definition' } }; }
    generated = { ...generated, docs: this._docs(id, entry, generated.docs) };
    return { entry, generated };
  }
  _writeOutput(id, kind, content, prevExpectedSha) {
    if (!this.outputDir) return { path: null, sha256: sha(content), written: false, manual_preserved: false, reason: 'no_output_dir' };
    fs.mkdirSync(this.outputDir, { recursive: true });
    const name = kind === 'client' ? `${id}.client.mjs` : `${id}.docs.md`;
    const file = path.join(this.outputDir, name);
    const newSha = sha(content);
    let existing = null;
    try { existing = fs.readFileSync(file, 'utf8'); } catch {}
    if (existing !== null && existing !== content) {
      const existingSha = sha(existing);
      const sameAsLastGenerated = prevExpectedSha && existingSha === prevExpectedSha;
      if (!sameAsLastGenerated) {
        this.counters.manual_edits_preserved += 1;
        return { path: name, sha256: sha(existing), written: false, manual_preserved: true, expected_sha256: newSha, reason: 'manual_edit_preserved' };
      }
    }
    if (existing !== content) {
      const tmp = file + `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, file);
      this.counters.files_written += 1;
    }
    return { path: name, sha256: newSha, written: existing !== content, manual_preserved: false };
  }
  generateTemplate(id, opts = {}) {
    const r = this._entry(id);
    if (r.error) return r.error;
    const { entry, generated } = r;
    const prev = (isObj(opts) && opts.previous) ? opts.previous : (this.cache.get(id) || null);
    const version = String(entry.version || '1');
    if (prev && prev.fingerprint === generated.fingerprint && prev.version === version) {
      this.counters.cache_hits += 1;
      return { ok: true, templateId: id, version, fingerprint: generated.fingerprint, cache_hit: true, cache_invalidated: false, files: prev.files, manual_edits_preserved: prev.manual_edits_preserved || [], generated_at_ms: prev.generated_at_ms, client: generated.client, docs: generated.docs, cases: generated.cases, selected_endpoints: entry.endpoints.map(safeEndpointView), runtime_code_compilation: false };
    }
    this.counters.generations += 1;
    const clientFile = this._writeOutput(id, 'client', generated.client, prev?.files?.client?.expected_sha256 || prev?.files?.client?.sha256 || null);
    const docsFile = this._writeOutput(id, 'docs', generated.docs, prev?.files?.docs?.expected_sha256 || prev?.files?.docs?.sha256 || null);
    const files = { client: clientFile, docs: docsFile };
    const manualPreserved = [clientFile.manual_preserved ? 'client' : null, docsFile.manual_preserved ? 'docs' : null].filter(Boolean);
    const rec = { fingerprint: generated.fingerprint, version, generated_at_ms: this._nowMs(), files, manual_edits_preserved: manualPreserved };
    this.cache.set(id, rec);
    return { ok: true, templateId: id, version, fingerprint: generated.fingerprint, cache_hit: false, cache_invalidated: false, files, manual_edits_preserved: manualPreserved, generated_at_ms: rec.generated_at_ms, client: generated.client, docs: generated.docs, cases: generated.cases, selected_endpoints: entry.endpoints.map(safeEndpointView), runtime_code_compilation: false };
  }
  refreshTemplate(id) {
    const r = this._entry(id);
    if (r.error) return r.error;
    const prev = this.cache.get(id) || null;
    let invalidated = false;
    if (prev && (prev.fingerprint !== r.generated.fingerprint || prev.version !== String(r.entry.version || '1'))) {
      this.cache.delete(id); this.counters.cache_invalidations += 1; invalidated = true;
    }
    // Same fingerprint/version refresh still re-checks output files so manual edits are detected/preserved.
    if (!invalidated && prev && this.outputDir) {
      const clientFile = this._writeOutput(id, 'client', r.generated.client, prev.files?.client?.expected_sha256 || prev.files?.client?.sha256 || null);
      const docsFile = this._writeOutput(id, 'docs', r.generated.docs, prev.files?.docs?.expected_sha256 || prev.files?.docs?.sha256 || null);
      const files = { client: clientFile, docs: docsFile };
      const manualPreserved = [clientFile.manual_preserved ? 'client' : null, docsFile.manual_preserved ? 'docs' : null].filter(Boolean);
      const rec = { fingerprint: r.generated.fingerprint, version: String(r.entry.version || '1'), generated_at_ms: prev.generated_at_ms, files, manual_edits_preserved: manualPreserved };
      this.cache.set(id, rec); this.counters.cache_hits += 1;
      return { ok: true, templateId: id, version: rec.version, fingerprint: rec.fingerprint, cache_hit: true, cache_invalidated: false, files, manual_edits_preserved: manualPreserved, generated_at_ms: rec.generated_at_ms, client: r.generated.client, docs: r.generated.docs, cases: r.generated.cases, selected_endpoints: r.entry.endpoints.map(safeEndpointView), runtime_code_compilation: false, old_fingerprint: prev.fingerprint, new_fingerprint: r.generated.fingerprint };
    }
    const out = this.generateTemplate(id, { previous: prev });
    if (out.ok) { out.cache_invalidated = invalidated; out.old_fingerprint = prev ? prev.fingerprint : null; out.new_fingerprint = out.fingerprint; }
    return out;
  }
  /** Safe local describe using catalog ops; no generated code is compiled/evaluated. */
  describe(templateId, opId) {
    const r = this._entry(templateId); if (r.error) { const e = new Error(r.error.code); e.code = r.error.code; throw e; }
    const ops = specOf(r.entry).sort((a, b) => a.id < b.id ? -1 : 1);
    const op = ops.find(x => x.id === opId);
    if (!op) throw new Error('unknown operation');
    return { ...op };
  }
  getManifest(templateId) {
    const r = this._entry(templateId); if (r.error) return r.error;
    return { ok: true, templateId, version: String(r.entry.version || '1'), fingerprint: r.generated.fingerprint, ops: specOf(r.entry).sort((a, b) => a.id < b.id ? -1 : 1), docs: r.generated.docs, cases: r.generated.cases };
  }
  getDocs(templateId) { const r = this.generateTemplate(templateId); return r.ok ? { ok: true, templateId, fingerprint: r.fingerprint, docs: r.docs, docs_sha256: sha(r.docs) } : r; }

  buildParametricCases(templateId) {
    const r = this._entry(templateId); if (r.error) return r;
    const ops = new Map(r.generated.cases.map(c => [c.id + ':' + c.kind, c]));
    const cases = [];
    for (const ep of r.entry.endpoints.slice().sort((a, b) => a.id < b.id ? -1 : 1)) {
      for (const kind of ['allowed', 'denied', 'invalid']) {
        const c = ops.get(ep.id + ':' + kind);
        if (c) cases.push({ ...c, expectedKind: kind });
      }
    }
    // Additional explicit boundary / old-version cases per template
    cases.push({ id: '__missing_token__', kind: 'denied', expectedKind: 'denied', extra: true });
    cases.push({ id: '__path_traversal__', kind: 'invalid', expectedKind: 'invalid', extra: true });
    cases.push({ id: '__old_version_header__', kind: 'allowed', expectedKind: 'allowed', extra: true, oldVersion: '8.0' });
    return { ok: true, templateId, version: String(r.entry.version || '1'), fingerprint: r.generated.fingerprint, cases };
  }

  /** Independent oracle + test client injection. request(req) must return {status, body?, error?, aborted?}. */
  async runParametricTests(templateId, { request, token = null } = {}) {
    const built = this.buildParametricCases(templateId);
    if (!built.ok) return built;
    if (typeof request !== 'function') return { ok: false, code: 'request_client_required' };
    const r = this._entry(templateId); const entry = r.entry;
    const epById = new Map(entry.endpoints.map(e => [e.id, e]));
    const results = [];
    this.counters.test_suites += 1;
    for (const c of built.cases) {
      let actual = null, expected = null, op = null;
      try {
        if (c.id === '__missing_token__') {
          op = { id: 'models', method: 'GET', path: '/v1/models' };
          expected = { status: 401 };
          actual = await request({ method: 'GET', path: '/v1/models', token: null, caseKind: 'denied' });
        } else if (c.id === '__path_traversal__') {
          op = { id: 'traversal', method: 'GET', path: '/../secret' };
          expected = { statusClass: 'non_200' };
          actual = await request({ method: 'GET', path: '/../secret', token, caseKind: 'invalid', unsafePath: true });
        } else if (c.id === '__old_version_header__') {
          op = { id: 'health', method: 'GET', path: '/health' };
          const e = epById.get('health');
          expected = { status: 200, requiredKeys: e ? e.expectKeys : ['ok'] };
          actual = await request({ method: 'GET', path: '/health', token, headers: { 'X-NEX-V9-Contract': '8.0' }, caseKind: 'allowed', oldVersion: true });
        } else {
          const ep = epById.get(c.id); op = ep ? { id: ep.id, method: ep.method, path: ep.path } : null;
          if (!op) { expected = { valid_op: true }; actual = { status: 0, missingOp: true }; }
          else if (c.kind === 'allowed') { expected = { status: 200, requiredKeys: ep.expectKeys || ['ok'] }; actual = await request({ method: ep.method, path: ep.path, token, caseKind: 'allowed' }); }
          else if (c.kind === 'denied') {
            if (ep.public === true) { expected = { status: 200, requiredKeys: ep.expectKeys || ['ok'], public_endpoint: true }; actual = await request({ method: ep.method, path: ep.path, token: 'invalid-token', caseKind: 'denied' }); }
            else { expected = { status: 401 }; actual = await request({ method: ep.method, path: ep.path, token: 'invalid-token', caseKind: 'denied' }); }
          }
          else {
            expected = { statusClass: 'non_200' };
            // Invalid = disallowed method on the safe path (real handler must reject; never treated as success).
            actual = await request({ method: 'POST', path: ep.path, token, caseKind: 'invalid', body: {} });
          }
        }
      } catch (e) { actual = { status: 0, error: typeof e?.code === 'string' ? e.code : 'request_failed', aborted: e?.name === 'AbortError' || e?.code === 'ABORT_ERR' }; }
      const status = Number(actual?.status || 0);
      let ok = false; const safeKeys = Array.isArray(actual?.bodyKeys) ? actual.bodyKeys.filter(k => typeof k === 'string' && KEY_RE.test(k)) : [];
      if (expected.valid_op) ok = actual?.missingOp !== true;
      else if (expected.status !== undefined) {
        if (expected.status === 200) ok = status === 200 && (expected.requiredKeys || []).every(k => safeKeys.includes(k));
        else ok = status === expected.status;
      } else if (expected.statusClass === 'non_200') ok = status > 0 && status !== 200 && status < 600;
      results.push({ id: c.id, kind: c.kind, extra: c.extra === true, op: op?.id || null, expected, actual_status: status, actual_keys: safeKeys, ok });
    }
    const failed = results.filter(x => !x.ok).length;
    this.counters.test_cases += results.length; this.counters.test_failures += failed;
    return { ok: failed === 0 && results.length > 0, templateId, total: results.length, pass: results.length - failed, fail: failed, failed_cases: results.filter(x => !x.ok).map(x => ({ id: x.id, kind: x.kind, extra: x.extra, expected: x.expected, actual_status: x.actual_status })), results, oracle_independent: true, runtime_code_compilation: false };
  }

  /** Drift detection uses only sanitized observations: status numbers and body key names; never raw values/secrets/queries. */
  detectDrift(templateId, observations = []) {
    const r = this._entry(templateId); if (r.error) return r.error;
    const entry = r.entry;
    const drifts = [];
    this.counters.drift_checks += 1;
    const obs = Array.isArray(observations) ? observations : [];
    const safeObs = [];
    for (const o of obs.slice(0, 128)) {
      if (!isObj(o)) continue;
      const keys = [];
      if (Array.isArray(o.bodyKeys)) for (const k of o.bodyKeys.slice(0, 128)) if (typeof k === 'string' && KEY_RE.test(k)) keys.push(k);
      else if (isObj(o.body)) for (const k of Object.keys(o.body).slice(0, 128)) if (KEY_RE.test(k)) keys.push(k);
      safeObs.push({
        id: typeof o.id === 'string' && ID_RE.test(o.id) ? o.id : null,
        method: typeof o.method === 'string' && METHOD_OK.has(o.method) ? o.method : null,
        path: typeof o.path === 'string' && /^([/][a-z0-9_-]+)+$/.test(o.path) ? o.path : null,
        status: Number.isSafeInteger(o.status) ? o.status : 0,
        bodyKeys: [...new Set(keys)],
      });
    }
    const expected = entry.endpoints.map(e => ({ ...safeEndpointView(e), expectKeys: e.expectKeys || [] }));
    for (const ep of expected) {
      const found = safeObs.find(o => o.id === ep.id) || safeObs.find(o => o.method === ep.method && o.path === ep.path);
      if (!found) { drifts.push({ code: 'missing_observation', endpoint_id: ep.id, method: ep.method, path: ep.path }); continue; }
      if (found.status !== 200) { drifts.push({ code: 'unexpected_status', endpoint_id: ep.id, status: found.status, expected_status: 200 }); continue; }
      const missingKeys = ep.expectKeys.filter(k => !found.bodyKeys.includes(k));
      if (missingKeys.length) drifts.push({ code: 'response_shape_drift', endpoint_id: ep.id, missing_keys: missingKeys });
    }
    const expectedIds = new Set(expected.map(e => e.id));
    const expectedPairs = new Set(expected.map(e => e.method + ' ' + e.path));
    for (const o of safeObs) {
      if (!o.id && !(o.method && o.path)) continue;
      const knownById = o.id ? expectedIds.has(o.id) : true;
      const knownPair = o.method && o.path ? expectedPairs.has(o.method + ' ' + o.path) : true;
      if (!knownById) drifts.push({ code: 'undeclared_endpoint', endpoint_id: o.id, method: o.method, path: o.path, status: o.status });
      else if (!o.id && !knownPair) drifts.push({ code: 'undeclared_endpoint', method: o.method, path: o.path, status: o.status });
    }
    this.counters.drift_findings += drifts.length;
    return {
      ok: drifts.length === 0, templateId, version: String(entry.version || '1'), fingerprint: r.generated.fingerprint,
      docs_sha256: sha(r.generated.docs), checked_endpoints: expected.length, observations: safeObs.length,
      drifts, drift_count: drifts.length, sanitized: true, raw_values_included: false, secrets_redacted: true,
      runtime_code_compilation: false,
    };
  }
}

export default { V9TemplateManager, V9_DEFAULT_CATALOG };
