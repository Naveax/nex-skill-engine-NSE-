"use strict";
/**
 * TV4-R-1225 E43: opt-in source-version-bound short edit references.
 * The model emits only ref + operation + new content; local resolver validates session/project/path/version/range
 * before producing the classic edit payload. Bytes, model-proposed tokens and provider cost are separate metrics.
 */
const { createHash } = require("node:crypto");

function sha256(text) { return createHash("sha256").update(String(text)).digest("hex"); }
function estTokens(text) { return Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4); }
function lineAt(content, index) { return content.slice(0, Math.max(0, index)).split("\n").length; }
function normalizeNewlinesForBlock(blockText, newText) {
  const s = String(newText ?? "");
  if (blockText.includes("\r\n")) return s.replace(/(?<!\r)\n/g, "\r\n");
  if (blockText.includes("\n") && !blockText.includes("\r\n")) return s.replace(/\r\n/g, "\n");
  return s;
}

class ShortEditReferenceRegistry {
  constructor(opts = {}) {
    this.projectSalt = String(opts.projectSalt ?? "tokonom-short-edit");
    this.ttlMs = Number.isFinite(Number(opts.ttlMs)) ? Math.max(1, Number(opts.ttlMs)) : 15 * 60_000;
    this.now = opts.now ?? Date.now;
    this.maxRefs = Math.max(1, Number.isFinite(Number(opts.maxRefs)) ? Number(opts.maxRefs) : 256);
    this.refs = new Map(); this.seq = 0;
  }
  createRef(input = {}) {
    const sessionId = String(input.sessionId ?? ""), projectId = String(input.projectId ?? ""), path = String(input.path ?? "");
    const content = input.content;
    const start = input.start === undefined ? 0 : Number(input.start); const end = input.end === undefined ? (typeof content === "string" ? content.length : -1) : Number(input.end);
    if (!sessionId || !projectId || !path || typeof content !== "string") return { ok: false, code: "INVALID_REF_INPUT" };
    if (String(input.operation ?? "replace") !== "replace") return { ok: false, code: "UNSUPPORTED_OPERATION" };
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > content.length) return { ok: false, code: "INVALID_RANGE" };
    const versionHash = sha256(content); const blockText = content.slice(start, end); const now = this.now();
    this.seq += 1;
    const refId = "se-" + sha256(`${this.projectSalt}|${sessionId}|${projectId}|${path}|${versionHash}|${start}|${end}|${this.seq}`).slice(0, 20);
    const ref = { refId, sessionId, projectId, path, start, end, blockText, versionHash, operation: "replace", createdAtMs: now, expiresAtMs: now + this.ttlMs };
    this.refs.set(refId, ref);
    while (this.refs.size > this.maxRefs) { const oldest = this.refs.keys().next().value; if (oldest === undefined) break; this.refs.delete(oldest); }
    return {
      ok: true, refId, path, range: { startLine: lineAt(content, start), endLine: lineAt(content, end) },
      versionHashPrefix: versionHash.slice(0, 12), blockBytes: Buffer.byteLength(blockText, "utf8"), expiresAtMs: ref.expiresAtMs,
      operation: "replace", rawOldTextReturnedToModel: false,
    };
  }
  getBoundPath(input = {}) {
    const ref = this.refs.get(String(input.refId ?? ""));
    if (!ref) return null;
    if (String(input.sessionId ?? "") !== ref.sessionId || String(input.projectId ?? "") !== ref.projectId) return null;
    return ref.path;
  }
  resolveShortEdit(input = {}) {
    const refId = String(input.refId ?? ""); const ref = this.refs.get(refId);
    if (!ref) return { ok: false, code: "REF_NOT_FOUND_NO_WRITE" };
    if (String(input.sessionId ?? "") !== ref.sessionId || String(input.projectId ?? "") !== ref.projectId) return { ok: false, code: "FOREIGN_SESSION_OR_PROJECT_REF_NO_WRITE" };
    if (input.requestedPath !== undefined && String(input.requestedPath) !== ref.path) return { ok: false, code: "REF_PATH_BINDING_IMMUTABLE_NO_WRITE" };
    if (String(input.operation ?? "replace") !== "replace") return { ok: false, code: "UNSUPPORTED_OPERATION_NO_WRITE" };
    if (input.newText === undefined || typeof input.newText !== "string") return { ok: false, code: "INVALID_NEW_TEXT_NO_WRITE" };
    const now = input.now === undefined ? this.now() : Number(input.now);
    if (now > ref.expiresAtMs) return { ok: false, code: "REF_EXPIRED_REREAD_REQUIRED", rereadRange: { startLine: lineAt(ref.blockText, 0), path: ref.path } };
    const currentContent = input.currentContent;
    if (typeof currentContent !== "string") return { ok: false, code: "CURRENT_CONTENT_REQUIRED_NO_WRITE" };
    if (sha256(currentContent) !== ref.versionHash) return { ok: false, code: "STALE_SOURCE_REREAD_REQUIRED", rereadPath: ref.path, rereadStartLine: 1, message: "file changed since read; no write; reread relevant part" };
    if (currentContent.slice(ref.start, ref.end) !== ref.blockText) return { ok: false, code: "STALE_RANGE_REREAD_REQUIRED", rereadPath: ref.path };
    const normalizedNew = normalizeNewlinesForBlock(ref.blockText, input.newText);
    const nextContent = currentContent.slice(0, ref.start) + normalizedNew + currentContent.slice(ref.end);
    const bytesBefore = Buffer.byteLength(currentContent, "utf8"); const bytesAfter = Buffer.byteLength(nextContent, "utf8");
    const modelProposedText = JSON.stringify({ refId, operation: "replace", newText: input.newText });
    return {
      ok: true, code: "SHORT_EDIT_RESOLVED", refId, path: ref.path, newContent: nextContent,
      legacyEditPayload: { filePath: ref.path, oldString: ref.blockText, newString: normalizedNew, replaceAll: false },
      metrics: {
        bytesBefore, bytesAfter, bytesDelta: bytesAfter - bytesBefore,
        modelProposedTokensEstimate: estTokens(modelProposedText),
        oldTextTokensAvoidedInModelOutput: estTokens(ref.blockText),
        providerCostUsd: null, billingSource: "unknown", billingStatus: "UNKNOWN_NOT_MEASURED",
        note: "bytes, model-proposed token estimate and provider charge are separate measures",
      },
      preserved: { prefixBytes: Buffer.byteLength(currentContent.slice(0, ref.start), "utf8"), suffixBytes: Buffer.byteLength(currentContent.slice(ref.end), "utf8"), bomPreserved: currentContent.charCodeAt(0) === 0xFEFF ? nextContent.charCodeAt(0) === 0xFEFF : true, crlfPreservedOutsideEdit: true },
    };
  }
  invalidateRef(refId) { return this.refs.delete(refId); }
  invalidateSession(sessionId) { let n = 0; for (const [id, ref] of this.refs) if (ref.sessionId === sessionId) { this.refs.delete(id); n++; } return n; }
  size() { return this.refs.size; }
  snapshot() { return { schema: "tokonom.shortEditRefs.v1", refs: Array.from(this.refs.values()).map((r) => ({ ...r })) }; }
}

function applyClassicOldStringEdit(content, oldString, newString, replaceAll = false) {
  const s = String(content); const oldS = String(oldString); const newS = String(newString);
  if (!oldS) return { ok: false, code: "EMPTY_OLD_STRING" };
  let count = 0, idx = 0; while ((idx = s.indexOf(oldS, idx)) !== -1) { count++; idx += oldS.length; }
  if (count === 0) return { ok: false, code: "OLD_STRING_NOT_FOUND" };
  if (!replaceAll && count > 1) return { ok: false, code: "OLD_STRING_NOT_UNIQUE", occurrences: count };
  const next = replaceAll ? s.split(oldS).join(newS) : s.slice(0, s.indexOf(oldS)) + newS + s.slice(s.indexOf(oldS) + oldS.length);
  return { ok: true, newContent: next };
}

module.exports = { ShortEditReferenceRegistry, applyClassicOldStringEdit, normalizeNewlinesForBlock, estimateTokens: estTokens };