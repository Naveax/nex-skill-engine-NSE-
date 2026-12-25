/**
 * E46 — offline classification of historical write operations (metadata/aggregate only).
 *
 * Never executes old scripts, never returns raw paths/content/prompts. Input is an array of
 * {path, content, status?, tool?} records read locally; output contains only counts, byte totals,
 * sanitized purpose classes, repeat-cluster counts and a conservative promotion recommendation.
 */
import crypto from 'node:crypto';
import path from 'node:path';

export const WRITE_PURPOSE_SCHEMA = 'nex.writePurpose.v1';
export const TEMP_PATH_RE = /(^|[\\/])(temp|tmp)([\\/]|$)/i;

const SCRIPT_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.py', '.ps1', '.sh', '.bat', '.cmd']);
const DATA_EXTS = new Set(['.json', '.jsonl', '.csv', '.txt', '.log', '.yaml', '.yml', '.xml']);

export function hasTempPathComponent(p) {
  return typeof p === 'string' && TEMP_PATH_RE.test(p.replace(/\\\\/g, '\\'));
}

function normalizedPath(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase();
}

function baseName(p) {
  return path.posix.basename(normalizedPath(p));
}

function extName(p) {
  return path.posix.extname(normalizedPath(p));
}

export function classifyWritePurpose({ path: filePath, content = '' } = {}) {
  const p = normalizedPath(filePath);
  const base = baseName(filePath);
  const ext = extName(filePath);
  const text = typeof content === 'string' ? content : '';
  if (ext === '.patch' || ext === '.diff') return 'patch_intermediate';
  if ((ext === '.tmp' || ext === '' || ext === '.txt') && /(patch|fragment|new_block|old_block|diff)/.test(base)) return 'patch_intermediate';
  if (p.includes('/test/') || p.includes('/tests/') || base.includes('.test.') || base.startsWith('test_') || /smoke|verify|kontrol/.test(base)) return 'test_or_verify';
  if (ext === '.md') return 'report_doc';
  if (ext === '.json' && /(package|config|tsconfig|settings|opencode)/.test(base)) return 'config';
  if (DATA_EXTS.has(ext) || /evidence|report|result|summary|audit|state|analysis/.test(base)) return 'evidence_or_one_off_data';
  if (SCRIPT_EXTS.has(ext) || text.startsWith('#!')) {
    if (/(bench|smoke|check|probe|measure|analyze|audit|diag|inspect|eval|meta[-_]?send|start[-_]?single|helper|tmp|temp|one)/.test(base)) return 'helper_script';
    return 'script_or_code';
  }
  if (ext === '.json' || ext === '.yaml' || ext === '.yml') return 'evidence_or_one_off_data';
  return 'other';
}

function normalizeContentForHash(text) {
  // Structural similarity only (collapses whitespace and numeric literals); hash never reveals text.
  return String(text || '').replace(/\s+/g, ' ').replace(/\d+/g, 'N').trim();
}

function featureTags(text) {
  const t = String(text || '');
  const tags = [];
  if (t.includes('import ')) tags.push('has_import');
  if (/\bdef \b|function |=>/.test(t)) tags.push('has_function');
  if (/json\.load|JSON\.parse/.test(t)) tags.push('uses_json');
  if (/sqlite/i.test(t)) tags.push('uses_sqlite');
  if (/requests|fetch\(/.test(t)) tags.push('uses_http');
  if (/playwright|puppeteer|ws:\/\//i.test(t)) tags.push('uses_browser_or_ws');
  if (Buffer.byteLength(t, 'utf8') >= 16384) tags.push('large_ge_16k');
  return tags;
}

function emptyCounts() { return {}; }
function inc(obj, key, n = 1) { obj[key] = (obj[key] || 0) + n; }

/**
 * @param {Array<{path:string, content:string, status?:string, tool?:string}>} records
 * @param {{minRepeatExtra?: number}} options
 */
export function analyzeWriteRecords(records = [], { minRepeatExtra = 5 } = {}) {
  const safe = Array.isArray(records) ? records.filter(r => r && typeof r === 'object') : [];
  const total = { writes: 0, bytes: 0 };
  const temp = { writes: 0, bytes: 0 };
  const nonTemp = { writes: 0, bytes: 0 };
  const extAll = emptyCounts(), extTemp = emptyCounts();
  const purposeAll = emptyCounts(), purposeBytesAll = emptyCounts();
  const purposeTemp = emptyCounts(), purposeTempBytes = emptyCounts();
  const purposeNonTemp = emptyCounts(), purposeNonTempBytes = emptyCounts();
  const tagsTemp = emptyCounts();
  const normalizedHashes = new Map();
  const tempNamePatterns = emptyCounts();
  const large = { writes: 0, bytes: 0 };
  let completed = 0, otherStatus = 0;

  for (const r of safe) {
    const filePath = typeof r.path === 'string' ? r.path : '';
    const content = typeof r.content === 'string' ? r.content : '';
    const bytes = Buffer.byteLength(content, 'utf8');
    const status = typeof r.status === 'string' ? r.status : 'unknown';
    const ext = extName(filePath) || '(none)';
    const purpose = classifyWritePurpose({ path: filePath, content });
    const isTemp = hasTempPathComponent(filePath);
    total.writes += 1; total.bytes += bytes;
    if (status === 'completed') completed += 1; else otherStatus += 1;
    inc(extAll, ext);
    inc(purposeAll, purpose); inc(purposeBytesAll, purpose, bytes);
    if (bytes >= 16384) { large.writes += 1; large.bytes += bytes; }
    if (isTemp) {
      temp.writes += 1; temp.bytes += bytes;
      inc(extTemp, ext);
      inc(purposeTemp, purpose); inc(purposeTempBytes, purpose, bytes);
      for (const tag of featureTags(content)) inc(tagsTemp, tag);
      const key = crypto.createHash('sha256').update(normalizeContentForHash(content)).digest('hex').slice(0, 16);
      normalizedHashes.set(key, (normalizedHashes.get(key) || 0) + 1);
      const pattern = baseName(filePath).replace(/\d+/g, 'N');
      inc(tempNamePatterns, pattern);
    } else {
      nonTemp.writes += 1; nonTemp.bytes += bytes;
      inc(purposeNonTemp, purpose); inc(purposeNonTempBytes, purpose, bytes);
    }
  }
  const duplicateClusters = [...normalizedHashes.values()].filter(n => n >= 2);
  const extraRepeats = duplicateClusters.reduce((s, n) => s + (n - 1), 0);
  const topTempPatterns = Object.entries(tempNamePatterns).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const repeatedPatterns = topTempPatterns.filter(([, n]) => n >= 2);
  // Historical write repetition evidence: only promote fixed read-only helpers if repeat evidence is
  // strong. One-off helper/patch scripts are NOT converted automatically; local read-only candidates
  // are limited to the explicitly specified, opt-in P3 functions in local-ops.mjs (max 3).
  const enoughRepeatEvidence = extraRepeats >= minRepeatExtra || repeatedPatterns.some(([, n]) => n >= minRepeatExtra);
  return {
    schema: WRITE_PURPOSE_SCHEMA,
    inputs: safe.length,
    total, temp, nonTemp,
    status: { completed, other: otherStatus },
    large_ge_16k: large,
    temp_share: {
      writes_ratio: total.writes ? Number((temp.writes / total.writes).toFixed(4)) : 0,
      bytes_ratio: total.bytes ? Number((temp.bytes / total.bytes).toFixed(4)) : 0,
    },
    extensions: { all: extAll, temp: extTemp },
    purposes: {
      all: purposeAll,
      all_bytes: purposeBytesAll,
      temp: purposeTemp,
      temp_bytes: purposeTempBytes,
      non_temp: purposeNonTemp,
      non_temp_bytes: purposeNonTempBytes,
    },
    temp_feature_tags: tagsTemp,
    temp_normalized_content: { clusters_ge_2: duplicateClusters.length, extra_repeats: extraRepeats },
    // Filenames are intentionally omitted (aggregate counts only; no raw paths/content exported).
    temp_filename_patterns: {
      distinct: Object.keys(tempNamePatterns).length,
      repeated_groups: repeatedPatterns.length,
      top_group_counts: topTempPatterns.map(([, n]) => n),
    },
    promotion: {
      auto_persist_helpers: 'REJECT',
      reason: enoughRepeatEvidence
        ? 'repeat evidence exists; candidates still require explicit opt-in and bounded local-op tests, no auto-execution of old scripts'
        : `insufficient repeated safe read-only write evidence (extra_repeats=${extraRepeats} < ${minRepeatExtra}); do not force-generate tools from one-off temp scripts`,
      enough_repeat_evidence: enoughRepeatEvidence,
      promoted_local_ops: [], // historical write data alone promotes none; P3 local ops are separate explicit opt-in candidates
      max_new_local_ops: 3,
      old_scripts_executed: false,
      user_files_modified: false,
      raw_paths_or_content_exported: false,
    },
  };
}
