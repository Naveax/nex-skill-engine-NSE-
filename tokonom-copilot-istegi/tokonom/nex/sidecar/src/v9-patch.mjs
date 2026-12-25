/**
 * TV9-N-1225 — W07 allowlisted local lint fix on an isolated copy.
 * Mechanical edits only for allowlisted diagnostics, idempotency key, atomic write;
 * failed tests revert only this own patch, preserving external edits. No shell/arbitrary execution.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const ALLOWED_CODES = Object.freeze(['no-var', 'prefer-const', 'no-trailing-spaces']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

export class V9LocalFixManager {
  constructor({ rootDir, now = Date.now } = {}) {
    if (!rootDir) throw new Error('isolated rootDir required');
    this.root = path.resolve(rootDir);
    fs.mkdirSync(this.root, { recursive: true });
    this._now = typeof now === 'function' ? now : Date.now;
    this.idem = new Map();
    this.counters = { attempts: 0, applied: 0, idempotent_replays: 0, reverted_on_test_failure: 0, already_applied: 0, rejected: 0, external_edit_preserved: 0 };
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _resolve(fileRel) {
    if (typeof fileRel !== 'string' || !fileRel || fileRel.length > 160) return null;
    const norm = fileRel.replace(/\\/g, '/');
    if (norm.startsWith('/') || norm.split('/').includes('..') || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(norm)) return null;
    if (!/\.(?:m?js)$/.test(norm)) return null;
    const abs = path.resolve(this.root, norm);
    if (!(abs === this.root || abs.startsWith(this.root + path.sep))) return null;
    return { abs, rel: norm };
  }
  _writeAtomic(abs, text) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, abs);
  }
  _patchLine(code, lineText) {
    if (code === 'no-var') { const m = /^(\s*)var(\s+)([^\r\n]*)$/.exec(lineText); if (!m) return null; return `${m[1]}let${m[2]}${m[3]}`; }
    if (code === 'prefer-const') { const m = /^(\s*)let(\s+)([^\r\n]*)$/.exec(lineText); if (!m) return null; return `${m[1]}const${m[2]}${m[3]}`; }
    if (code === 'no-trailing-spaces') { const out = lineText.replace(/[ \t]+$/, ''); return out === lineText ? null : out; }
    return null;
  }
  getStatus() {
    return { ...this.counters, allowed_diagnostics: [...ALLOWED_CODES], idempotency_entries: this.idem.size, isolated_root: true, raw_content_stored_in_events: false };
  }
  apply(body = {}) {
    const b = isObj(body) ? body : {};
    this.counters.attempts += 1;
    const idKey = b.idempotencyKey ?? b.idempotency_key;
    if (typeof idKey !== 'string' || !ID_RE.test(idKey)) { this.counters.rejected += 1; return { ok: false, code: 'invalid_idempotency_key' }; }
    const target = this._resolve(b.file);
    if (!target) { this.counters.rejected += 1; return { ok: false, code: 'invalid_or_escaping_file' }; }
    const diag = isObj(b.diagnostic) ? b.diagnostic : {};
    const code = String(diag.code || '');
    if (!ALLOWED_CODES.includes(code)) { this.counters.rejected += 1; return { ok: false, code: 'diagnostic_not_allowlisted' }; }
    const line = diag.line;
    if (!Number.isSafeInteger(line) || line < 1 || line > 5000) { this.counters.rejected += 1; return { ok: false, code: 'invalid_line' }; }
    const payloadDigest = sha(JSON.stringify({ file: target.rel, code, line }));
    if (this.idem.has(idKey)) {
      const prev = this.idem.get(idKey);
      if (prev.payloadDigest !== payloadDigest) { this.counters.rejected += 1; return { ok: false, code: 'idempotency_conflict' }; }
      this.counters.idempotent_replays += 1;
      return { ...prev.response, duplicate: true, idempotent_replay: true, applied_now: false };
    }
    if (!fs.existsSync(target.abs)) {
      if (typeof b.seedContent === 'string' && b.seedContent.length <= 16384 && b.seedContent.length > 0 && !b.seedContent.includes('\0')) this._writeAtomic(target.abs, b.seedContent);
      else { this.counters.rejected += 1; return { ok: false, code: 'isolated_file_not_found' }; }
    }
    const beforeText = fs.readFileSync(target.abs, 'utf8');
    if (beforeText.length > 65536) { this.counters.rejected += 1; return { ok: false, code: 'file_too_large' }; }
    const beforeSha = sha(beforeText);
    const lines = beforeText.split(/\n/);
    if (line > lines.length) { this.counters.rejected += 1; return { ok: false, code: 'line_out_of_range' }; }
    const origLine = lines[line - 1];
    const patchedLine = this._patchLine(code, origLine);
    if (patchedLine === null) {
      // Idempotent second attempt: diagnostic already satisfied or inapplicable; no write.
      if (code === 'prefer-const' && /^\s*const\s+/.test(origLine)) {
        this.counters.already_applied += 1;
        const response = { ok: true, applied: false, already_applied: true, reverted: false, file: target.rel, diagnostic: { code, line }, before_sha256: beforeSha, after_sha256: beforeSha, raw_content_returned: false, isolated_copy_only: true };
        this.idem.set(idKey, { payloadDigest, response }); return response;
      }
      this.counters.rejected += 1; return { ok: false, code: 'diagnostic_not_applicable', file: target.rel };
    }
    lines[line - 1] = patchedLine;
    const afterText = lines.join('\n');
    const afterSha = sha(afterText);
    // Assert only the one diagnostic line changed (all other lines byte-identical).
    const origLines = beforeText.split(/\n/);
    const otherPreserved = lines.length === origLines.length && lines.every((l, i) => i === line - 1 || l === origLines[i]);
    if (!otherPreserved) { this.counters.rejected += 1; return { ok: false, code: 'unrelated_change_blocked' }; }
    this._writeAtomic(target.abs, afterText);
    let testsOk = true;
    try {
      if (typeof b.runTests === 'function') testsOk = (await0(b.runTests({ file: target.rel, beforeText, afterText })) === true);
      else if (b.failTest === true) testsOk = false;
    } catch { testsOk = false; }
    if (!testsOk) {
      const current = fs.existsSync(target.abs) ? fs.readFileSync(target.abs, 'utf8') : null;
      if (current !== afterText) {
        this.counters.external_edit_preserved += 1;
        return { ok: false, code: 'tests_failed_external_edit_preserved', reverted: false, applied: false, external_edit_preserved: true, file: target.rel, before_sha256: beforeSha, after_sha256: sha(current || ''), raw_content_returned: false };
      }
      this._writeAtomic(target.abs, beforeText);
      this.counters.reverted_on_test_failure += 1;
      const response = { ok: false, code: 'tests_failed_reverted', reverted: true, applied: false, only_own_patch_reverted: true, file: target.rel, diagnostic: { code, line }, before_sha256: beforeSha, after_sha256: beforeSha, raw_content_returned: false, isolated_copy_only: true };
      this.idem.set(idKey, { payloadDigest, response }); return response;
    }
    this.counters.applied += 1;
    const response = { ok: true, applied: true, already_applied: false, reverted: false, file: target.rel, diagnostic: { code, line }, before_sha256: beforeSha, after_sha256: afterSha, line_only_change: true, raw_content_returned: false, isolated_copy_only: true };
    this.idem.set(idKey, { payloadDigest, response }); return response;
  }
}
// V9 local fix path is synchronous mechanical edit; test hook may be sync or promise-like.
function await0(v) { if (v && typeof v.then === 'function') throw new Error('async_test_hook_not_supported_in_sync_fix'); return v; }

export default { V9LocalFixManager, ALLOWED_CODES };
