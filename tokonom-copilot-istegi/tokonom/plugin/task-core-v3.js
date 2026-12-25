"use strict";
/**
 * Tokonom V3 task core (TV3-R-1225, opt-in feature flag `taskCoreV3`, default OFF).
 * Completes V3 experiments E26-E33 on top of existing task-core-v2 without duplicating V2 work.
 * Pure deterministic helpers; no model calls, no network, no raw prompt persistence, no dynamic eval.
 */
const { performance } = require("node:perf_hooks");

function isNonEmptyString(v) { return typeof v === "string" && v.trim().length > 0; }
function estimateTokens(value) { const s = typeof value === "string" ? value : JSON.stringify(value ?? null); return Math.ceil((s ? s.length : 0) / 4); }
function finiteNonNeg(v) { return typeof v === "number" && Number.isFinite(v) && v >= 0; }

// E26: targeted initial data vs full repo map upfront
function planTargetedInitialContext(input = {}) {
  const repoMapTokens = finiteNonNeg(input.repoMapTokens) ? input.repoMapTokens : 0;
  const taskRelevantTokens = finiteNonNeg(input.taskRelevantTokens) ? input.taskRelevantTokens : 0;
  const evidenceRequests = Array.isArray(input.evidenceRequests) ? input.evidenceRequests : [];
  const evidenceTokens = evidenceRequests.reduce((n, r) => n + (finiteNonNeg(r && r.tokens) ? r.tokens : 0), 0);
  const callOverheadTokens = finiteNonNeg(input.callOverheadTokens) ? input.callOverheadTokens : 200;
  const upfront = { tokens: repoMapTokens, modelTurns: 1, includesFullRepoMap: true };
  const targeted = { tokens: taskRelevantTokens + evidenceTokens + callOverheadTokens * (1 + Math.min(1, evidenceRequests.length ? 1 : 0)), modelTurns: 1 + (evidenceRequests.length ? 1 : 0), includesFullRepoMap: false, evidenceIncluded: evidenceRequests.map((r) => r.id ?? null) };
  const targetedCheaper = targeted.tokens < upfront.tokens;
  return {
    schema: "tokonom.targetedInitialContext.v1", upfront, targeted, targetedCheaper,
    recommendation: targetedCheaper ? "targeted_then_on_demand_evidence" : "upfront_repo_map",
    savedTokensVsUpfront: Math.max(0, upfront.tokens - targeted.tokens), requestedEvidenceOnDemand: evidenceRequests.length,
    note: "whole repo map is not preloaded by default; requested evidence arrives on demand and is counted",
  };
}

// E27: batch independent short read-only tool turns into one bounded operation; never batch writes.
const READ_ONLY_KINDS = new Set(["read", "list", "search", "stat", "symbol", "grep"]);
const MUTATING_KINDS = new Set(["write", "edit", "delete", "move", "command", "shell", "exec"]);
function planToolBatch(operations = [], opts = {}) {
  const maxBatchOperations = Number.isFinite(Number(opts.maxBatchOperations)) ? Math.max(1, Math.min(32, Math.floor(Number(opts.maxBatchOperations)))) : 8;
  const list = Array.isArray(operations) ? operations : [];
  const readOnly = []; const writes = []; const rejected = [];
  for (const op of list) {
    if (!op || !isNonEmptyString(op.id) || !isNonEmptyString(op.kind)) { rejected.push({ id: op && op.id ? op.id : null, reason: "INVALID_OPERATION" }); continue; }
    const kind = op.kind.toLowerCase();
    if (MUTATING_KINDS.has(kind) || op.mutates === true) writes.push({ ...op });
    else if (READ_ONLY_KINDS.has(kind)) readOnly.push({ ...op });
    else rejected.push({ id: op.id, reason: "UNKNOWN_OPERATION_KIND" });
  }
  const batches = [];
  for (let i = 0; i < readOnly.length; i += maxBatchOperations) batches.push(readOnly.slice(i, i + maxBatchOperations));
  return {
    schema: "tokonom.toolBatchPlan.v1", batches, writeOperations: writes, rejected,
    readOnlyToolTurnsBefore: readOnly.length, readOnlyToolTurnsAfter: batches.length, readOnlyTurnsSaved: Math.max(0, readOnly.length - batches.length),
    writeTurnsUnchanged: writes.length, noWriteGroupedWithReads: true, boundedBatchSize: maxBatchOperations,
    missingErrorPolicy: "batch result must enumerate every per-operation error; silent omission forbidden",
  };
}
function executeReadOnlyBatchSimulation(batch = [], resolver = () => ({ ok: true })) {
  const results = []; const errors = [];
  for (const op of batch) {
    let r;
    try { r = resolver(op); } catch (e) { r = { ok: false, code: "OP_ERROR", message: String(e && e.message ? e.message : e).slice(0, 160) }; }
    if (!r || typeof r !== "object") r = { ok: false, code: "OP_NO_RESULT" };
    if (r.ok === false || r.error) errors.push({ id: op.id, code: r.code || "OP_ERROR" });
    results.push({ id: op.id, ok: r.ok !== false, result: r });
  }
  return { results, errors, errorCount: errors.length, allOperationsReported: results.length === batch.length, toolsTurns: 1 };
}

// E28: repeated model script becomes a safe, versioned local function; dynamic model code rejected.
const SAFE_LOCAL_TEMPLATES = {
  countLines: (args) => ({ lines: String(args.text ?? "").split(/\r?\n/).length }),
  filterLinesContaining: (args) => ({ lines: String(args.text ?? "").split(/\r?\n/).filter((l) => l.includes(String(args.needle ?? ""))) }),
  summarizeNumbers: (args) => { const nums = (Array.isArray(args.values) ? args.values : []).filter((n) => typeof n === "number" && Number.isFinite(n)); return { count: nums.length, sum: Number(nums.reduce((a, b) => a + b, 0).toFixed(6)), min: nums.length ? Math.min(...nums) : null, max: nums.length ? Math.max(...nums) : null }; },
};
class LocalFunctionRegistry {
  constructor() { this.functions = new Map(); }
  register(input = {}) {
    const name = String(input.name ?? ""); const version = String(input.version ?? "");
    if (!/^[a-zA-Z][a-zA-Z0-9_]{1,40}$/.test(name) || !/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, code: "INVALID_FUNCTION_NAME_OR_VERSION" };
    if (input.dynamicCode !== undefined || input.code !== undefined || input.eval !== undefined || typeof input.handler === "function") return { ok: false, code: "DYNAMIC_MODEL_CODE_REJECTED", reason: "only allowlisted local templates may be registered; model code is never executed directly" };
    const template = SAFE_LOCAL_TEMPLATES[String(input.templateId ?? "")];
    if (!template) return { ok: false, code: "UNKNOWN_TEMPLATE" };
    const requiredParams = Array.isArray(input.requiredParams) ? input.requiredParams.map(String) : [];
    const key = `${name}@${version}`;
    this.functions.set(key, { name, version, templateId: String(input.templateId), requiredParams, description: String(input.description ?? "").slice(0, 200), handler: template });
    return { ok: true, key };
  }
  invoke(name, version, args = {}) {
    const fn = this.functions.get(`${name}@${String(version)}`); if (!fn) return { ok: false, code: "FUNCTION_NOT_REGISTERED" };
    for (const p of fn.requiredParams) if (!(p in args)) return { ok: false, code: `MISSING_PARAM:${p}` };
    try { const result = fn.handler(args); return { ok: true, name, version, result, executedDynamically: false }; } catch (e) { return { ok: false, code: "LOCAL_FUNCTION_ERROR", message: String(e && e.message ? e.message : e).slice(0, 160) }; }
  }
  list() { return Array.from(this.functions.values()).map((f) => ({ name: f.name, version: f.version, templateId: f.templateId, requiredParams: [...f.requiredParams], description: f.description })); }
}

// E29: wake the model only when watched CI/test/provider state actually changes.
class ChangeEventGate {
  constructor() { this.last = new Map(); this.stats = { events: 0, unchangedSuppressed: 0, modelTurns: 0, changedEvents: 0 }; }
  process(event = {}) {
    const source = String(event.source ?? "other"); const key = String(event.key ?? ""); const fingerprint = String(event.fingerprint ?? "");
    if (!key || !fingerprint) return { wake: false, modelTurns: 0, reason: "INVALID_EVENT_FINGERPRINT" };
    const k = `${source}:${key}`; this.stats.events += 1;
    const prev = this.last.get(k);
    if (prev === fingerprint) { this.stats.unchangedSuppressed += 1; return { wake: false, modelTurns: 0, reason: "UNCHANGED_SUPPRESSED", source, key }; }
    this.last.set(k, fingerprint); this.stats.changedEvents += 1; this.stats.modelTurns += 1;
    return { wake: true, modelTurns: 1, reason: prev === undefined ? "FIRST_OBSERVATION" : "STATE_CHANGED", source, key, previousFingerprintKnown: prev !== undefined };
  }
  processMany(events = []) { let turns = 0; const woken = []; for (const e of events) { const r = this.process(e); turns += r.modelTurns; if (r.wake) woken.push(r); } return { modelTurns: turns, woken, stats: { ...this.stats } }; }
  snapshot() { return { last: Object.fromEntries(this.last), stats: { ...this.stats } }; }
}
// E30: new output budget - do not print file and diff together; truncated/failed patches do not count as savings.
function planEditResponseBudget(input = {}) {
  const fileTokens = finiteNonNeg(input.fileContentTokens) ? input.fileContentTokens : 0;
  const diffTokens = finiteNonNeg(input.diffTokens) ? input.diffTokens : 0;
  const beforeTokens = fileTokens + diffTokens;
  if (input.patchComplete !== true) {
    return { schema: "tokonom.editResponseBudget.v1", action: "REREAD_REQUIRED_PATCH_TRUNCATED", plannedResponseTokens: null, beforeTokensIfDuplicated: beforeTokens, savingsCounted: false, usableResult: false, note: "truncated patch is not a valid result and savings are not counted" };
  }
  if (input.appliedVerified !== true) {
    return { schema: "tokonom.editResponseBudget.v1", action: "OMIT_UNCHANGED_FILE_BUT_APPLICATION_NOT_VERIFIED", plannedResponseTokens: diffTokens, beforeTokensIfDuplicated: beforeTokens, savingsCounted: false, usableResult: false, note: "wrong/unverified application is not counted as savings" };
  }
  if (input.includeFileContentInSameResponse === true) {
    return { schema: "tokonom.editResponseBudget.v1", action: "OMIT_UNCHANGED_FILE_KEEP_DIFF", plannedResponseTokens: diffTokens, beforeTokensIfDuplicated: beforeTokens, omittedFileTokens: fileTokens, savingsCounted: diffTokens < beforeTokens, usableResult: true, note: "unchanged file content not reprinted with diff in the same response" };
  }
  return { schema: "tokonom.editResponseBudget.v1", action: "DIFF_ONLY_NO_DUPLICATION", plannedResponseTokens: diffTokens, beforeTokensIfDuplicated: beforeTokens, savingsCounted: false, usableResult: true, note: "no duplicate file+diff was requested; baseline has no claimed savings" };
}

// E31: mechanical repeated transformation guarded by lexical scan so comments/strings are untouched.
function applyMechanicalIdentifierTransform(source, opts = {}) {
  const from = String(opts.from ?? ""); const to = String(opts.to ?? ""); const ident = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  if (!ident.test(from) || !ident.test(to)) return { ok: false, code: "INVALID_IDENTIFIER" };
  if (from === to) return { ok: false, code: "NO_OP_TRANSFORM" };
  const s = String(source ?? ""); let out = ""; let i = 0; let replacements = 0;
  const skippedRegions = { strings: 0, comments: 0, templateLiterals: 0 };
  const isIdentStart = (c) => /[A-Za-z_$]/.test(c); const isIdentPart = (c) => /[A-Za-z0-9_$]/.test(c);
  while (i < s.length) {
    const ch = s[i]; const next = s[i + 1];
    if (ch === "/" && next === "/") { skippedRegions.comments++; const start = i; while (i < s.length && s[i] !== "\n") i++; out += s.slice(start, i); continue; }
    if (ch === "/" && next === "*") { skippedRegions.comments++; const start = i; i += 2; while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++; i = Math.min(s.length, i + 2); out += s.slice(start, i); continue; }
    if (ch === "\"" || ch === "'") {
      skippedRegions.strings++; const quote = ch; const start = i; i++; while (i < s.length) { if (s[i] === "\\") { i += 2; continue; } if (s[i] === quote) { i++; break; } i++; } out += s.slice(start, i); continue;
    }
    if (ch === "`") {
      skippedRegions.templateLiterals++; const start = i; i++; while (i < s.length) { if (s[i] === "\\") { i += 2; continue; } if (s[i] === "`") { i++; break; } i++; } out += s.slice(start, i); continue;
    }
    if (isIdentStart(ch)) {
      const start = i; i++; while (i < s.length && isIdentPart(s[i])) i++;
      const word = s.slice(start, i); if (word === from) { out += to; replacements++; } else out += word; continue;
    }
    out += ch; i++;
  }
  return { schema: "tokonom.mechanicalTransform.v1", ok: true, transformed: out, replacements, skippedRegions, strategy: "lexical_token_guard_not_full_ast", safeForCommentsAndStrings: true };
}

// E32: staged symbol access (text -> symbol -> references) with measured index startup.
class StagedSymbolAccess {
  constructor(files = {}) {
    const t0 = performance.now();
    this.files = new Map(); this.symbols = new Map(); this.tokensReturned = 0; this.calls = 0;
    for (const [path, text] of Object.entries(files || {})) {
      const s = String(text ?? ""); this.files.set(path, s);
      const lines = s.split(/\r?\n/); const found = [];
      for (let i = 0; i < lines.length; i++) {
        const m = /(?:^|\s)(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(lines[i]);
        if (m) found.push({ name: m[1] || m[2], line: i + 1 });
      }
      this.symbols.set(path, found);
    }
    this.startupMs = Number((performance.now() - t0).toFixed(4)); this.startupMeasured = true;
  }
  _count(text) { const t = estimateTokens(text); this.tokensReturned += t; this.calls += 1; return t; }
  getSymbolMap() {
    const out = {}; for (const [p, syms] of this.symbols) out[p] = syms.map((x) => ({ name: x.name, line: x.line }));
    return { stage: "symbol", symbols: out, tokens: this._count(JSON.stringify(out)), fullTextReturned: false };
  }
  getDefinition(name) {
    const matches = []; for (const [p, syms] of this.symbols) for (const sym of syms) if (sym.name === String(name)) { const line = this.files.get(p).split(/\r?\n/)[sym.line - 1] || ""; matches.push({ path: p, line: sym.line, snippet: line.trim().slice(0, 160) }); }
    const out = { stage: "symbol", name: String(name), matches }; return { ...out, tokens: this._count(JSON.stringify(matches)), fullTextReturned: false };
  }
  getTextWindow(path, startLine, endLine) {
    if (!this.files.has(path)) return { ok: false, code: "FILE_NOT_FOUND" };
    const lines = this.files.get(path).split(/\r?\n/); const s = Math.max(1, Math.floor(Number(startLine))); const e = Math.min(lines.length, Math.floor(Number(endLine)));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return { ok: false, code: "INVALID_RANGE" };
    const text = lines.slice(s - 1, e).join("\n"); return { stage: "text", ok: true, path, startLine: s, endLine: e, text, tokens: this._count(text), fullTextReturned: s === 1 && e === lines.length };
  }
  getReferences(name) {
    const re = new RegExp(`(^|[^A-Za-z0-9_$])${String(name).replace(/[$]/g, "\\$")}([^A-Za-z0-9_$]|$)`); const refs = [];
    for (const [p, text] of this.files) { const lines = text.split(/\r?\n/); for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) refs.push({ path: p, line: i + 1 }); }
    const out = { stage: "references", name: String(name), references: refs, counts: { references: refs.length } }; return { ...out, tokens: this._count(JSON.stringify(refs)), fullTextReturned: false };
  }
  metrics() { return { startupMs: this.startupMs, startupMeasured: this.startupMeasured, calls: this.calls, tokensReturned: this.tokensReturned, filesIndexed: this.files.size, indexStartupCounted: true }; }
  _reindexText(text) { const lines = String(text ?? "").split(/\r?\n/); const found = []; for (let i = 0; i < lines.length; i++) { const m = /(?:^|\s)(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(lines[i]); if (m) found.push({ name: m[1] || m[2], line: i + 1 }); } return found; }
  // V5 recovery for E32: multi-file rename/delete/modify with stale-hash conflict rejection.
  applyWorkspaceChanges(changes = {}) {
    const invalidated = []; const conflicts = []; const applied = [];
    for (const path of changes.deleted || []) { if (!this.files.has(path)) { conflicts.push({ path, kind: "delete", reason: "FILE_NOT_INDEXED" }); continue; } this.files.delete(path); this.symbols.delete(path); invalidated.push({ path, kind: "deleted" }); applied.push({ path, kind: "deleted" }); }
    for (const r of changes.renamed || []) {
      const from = String(r.from || ""), to = String(r.to || ""); if (!this.files.has(from) || this.files.has(to)) { conflicts.push({ from, to, kind: "rename", reason: "SOURCE_MISSING_OR_TARGET_EXISTS" }); continue; }
      const text = this.files.get(from); this.files.delete(from); this.symbols.delete(from); this.files.set(to, text); this.symbols.set(to, this._reindexText(text)); invalidated.push({ from, to, kind: "renamed" }); applied.push({ from, to, kind: "renamed" });
    }
    for (const m of changes.modified || []) {
      const path = String(m.path || ""); if (!this.files.has(path)) { conflicts.push({ path, kind: "modify", reason: "FILE_NOT_INDEXED" }); continue; }
      const currentHash = require("node:crypto").createHash("sha256").update(this.files.get(path)).digest("hex");
      if (m.expectedSha256 && m.expectedSha256 !== currentHash) { conflicts.push({ path, kind: "modify", reason: "STALE_HASH_CONFLICT", expected: m.expectedSha256.slice(0, 12), actual: currentHash.slice(0, 12) }); continue; }
      this.files.set(path, String(m.content ?? "")); this.symbols.set(path, this._reindexText(m.content)); invalidated.push({ path, kind: "modified", oldHashPrefix: currentHash.slice(0, 12) }); applied.push({ path, kind: "modified" });
    }
    return { ok: conflicts.length === 0, schema: "tokonom.workspaceSymbolChanges.v1", applied, invalidated, conflicts, conflictRejectedNoWrite: conflicts.length > 0, filesIndexed: this.files.size, modelCalls: 0 };
  }
}

// E33: costly output steps edit experiment estimator (separate review/edit vs monolith, includes subtask consumption).
function estimateEditWorkflowExperiment(input = {}) {
  const m = input.monolith || {}; const s = input.separate || {};
  const vals = [m.inputTokens, m.outputTokens, s.reviewerInputTokens, s.reviewerOutputTokens, s.editorInputTokens, s.editorOutputTokens];
  if (!vals.every((x) => finiteNonNeg(x))) return { ok: false, code: "INVALID_TOKEN_INPUT" };
  const overhead = finiteNonNeg(input.subagentOverheadTokens) ? input.subagentOverheadTokens : 0;
  const extra = finiteNonNeg(input.extraReaderTokens) ? input.extraReaderTokens : 0;
  const monolithTokens = m.inputTokens + m.outputTokens + extra;
  const reviewerTokens = s.reviewerInputTokens + s.reviewerOutputTokens;
  const editorTokens = s.editorInputTokens + s.editorOutputTokens;
  const separateTokens = reviewerTokens + editorTokens + overhead + extra;
  const pricing = input.pricing;
  let monolithModeledUsd = null, separateModeledUsd = null;
  if (pricing && finiteNonNeg(pricing.inputPerMillionUsd) && finiteNonNeg(pricing.outputPerMillionUsd)) {
    const cost = (i, o) => (i * pricing.inputPerMillionUsd + o * pricing.outputPerMillionUsd) / 1_000_000;
    monolithModeledUsd = Number((cost(m.inputTokens, m.outputTokens + extra)).toFixed(10));
    separateModeledUsd = Number((cost(s.reviewerInputTokens, s.reviewerOutputTokens) + cost(s.editorInputTokens, s.editorOutputTokens + extra) + cost(overhead, 0)).toFixed(10));
  }
  const delta = separateTokens - monolithTokens;
  return {
    schema: "tokonom.editWorkflowExperiment.v1", ok: true, monolithTokens, separateTokens, deltaTokens: delta,
    breakdown: { reviewerTokens, editorTokens, subagentOverheadTokens: overhead, extraReaderTokens: extra },
    subtaskConsumptionIncluded: true, monolithModeledUsd, separateModeledUsd,
    recommendation: separateTokens < monolithTokens ? "separate_review_and_edit_experiment" : "monolith_control",
    note: "isolated estimator only; no live model call; quality must be verified before adoption",
  };
}

// Digest-only plugin telemetry packet; never stores raw message/prompt content.
function compactionPacketV3(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const text = JSON.stringify(messages);
  const crypto = require("node:crypto"); const digest = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
  return { schema: "tokonom.compactionPacket.v3", messageCount: messages.length, transcriptDigest: digest, rawContentStored: false, taskCoreFlagDefault: false };
}

module.exports = {
  planTargetedInitialContext, planToolBatch, executeReadOnlyBatchSimulation, LocalFunctionRegistry, ChangeEventGate,
  planEditResponseBudget, applyMechanicalIdentifierTransform, StagedSymbolAccess, estimateEditWorkflowExperiment, compactionPacketV3,
};