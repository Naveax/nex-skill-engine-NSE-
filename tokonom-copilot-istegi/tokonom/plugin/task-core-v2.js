"use strict";
/**
 * Tokonom V2 task core (TV2-R-1225, opt-in feature flag `taskCoreV2`, default OFF).
 * Pure deterministic helpers; no model calls, no network, no raw prompt persistence.
 * Covers: tokonom.task.v2 envelope + safe long-session handoff, source/diff invalidation,
 * content-addressed test result dedupe (in-flight coalescing), repeat/noise cut, stable
 * context prefix ordering, cost-ordered file exclusions, E01 effort/Max reduction, stop
 * conditions, deterministic-first routing, error extraction, dependency graph, escalation
 * cost estimate, and the NEX-owned latency interface boundary (interface validation only).
 */
const { createHash } = require("node:crypto");

const TASK_SCHEMA = "tokonom.task.v2";
const HANDOFF_SCHEMA = "tokonom.handoff.v2";
const USAGE_SCHEMA = "tokonom.usage.v2";
const FEATURE_FLAG = "taskCoreV2";
const TASK_MAX_CONTEXT_TOKENS = 1500;
const DEFAULT_LEVELS = ["minimal", "low", "medium", "high", "max"];

function sha256Text(text) { return createHash("sha256").update(typeof text === "string" ? text : JSON.stringify(text)).digest("hex"); }
function estimateTokens(value) { const s = typeof value === "string" ? value : JSON.stringify(value ?? null); return Math.ceil((s ? s.length : 0) / 4); }
function isNonEmptyString(v) { return typeof v === "string" && v.trim().length > 0; }
function isStringArray(v) { return Array.isArray(v) && v.every((x) => typeof x === "string"); }
function uniqueStrings(arr) { return Array.from(new Set((Array.isArray(arr) ? arr : []).map((x) => String(x).trim()).filter(Boolean))); }
function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{10,})\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|api[_-]?key|cookie|authorization)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[REDACTED]");
}

// ---------------- tokonom.task.v2 envelope ----------------
function validateTaskEnvelope(task, opts = {}) {
  const errors = [];
  const maxTokens = Number.isFinite(Number(opts.maxTokens)) ? Math.max(1, Math.floor(Number(opts.maxTokens))) : TASK_MAX_CONTEXT_TOKENS;
  if (!task || typeof task !== "object" || Array.isArray(task)) return { ok: false, errors: ["not_object"], tokens: 0, maxTokens, overBudget: false, budgetExpanded: false };
  if (task.schema !== TASK_SCHEMA) errors.push("schema_mismatch");
  for (const k of ["task_id", "parent_id", "goal", "scope", "source_digest", "constraints", "facts", "acceptance", "next", "budget"]) if (!(k in task)) errors.push(`missing:${k}`);
  for (const k of ["task_id", "goal", "source_digest", "next"]) if (k in task && !isNonEmptyString(task[k])) errors.push(`invalid:${k}`);
  if ("parent_id" in task && task.parent_id !== null && !isNonEmptyString(task.parent_id)) errors.push("invalid:parent_id");
  if ("scope" in task && (!isStringArray(task.scope) || task.scope.length === 0)) errors.push("invalid:scope");
  if ("constraints" in task && !isStringArray(task.constraints)) errors.push("invalid:constraints");
  if ("acceptance" in task && (!isStringArray(task.acceptance) || task.acceptance.length === 0)) errors.push("invalid:acceptance");
  if ("facts" in task) {
    if (!Array.isArray(task.facts)) errors.push("invalid:facts");
    else for (let i = 0; i < task.facts.length; i++) {
      const f = task.facts[i];
      if (!f || typeof f !== "object" || !isNonEmptyString(f.claim) || !isNonEmptyString(f.ref)) errors.push(`invalid:facts[${i}]`);
    }
  }
  if ("budget" in task) {
    const b = task.budget;
    if (!b || typeof b !== "object" || Array.isArray(b)) errors.push("invalid:budget");
    else {
      if (!(Number.isInteger(b.extra_usd_nano) && b.extra_usd_nano >= 0)) errors.push("invalid:budget.extra_usd_nano");
      if (!(Number.isInteger(b.llm_turns) && b.llm_turns >= 1)) errors.push("invalid:budget.llm_turns");
      if (b.context_tokens_override !== undefined && !(Number.isInteger(b.context_tokens_override) && b.context_tokens_override > 0)) errors.push("invalid:budget.context_tokens_override");
      if (b.context_tokens_override !== undefined && !isNonEmptyString(b.context_tokens_override_reason)) errors.push("invalid:budget.context_tokens_override_reason");
    }
  }
  const tokens = estimateTokens(task);
  const overBudget = tokens > maxTokens;
  const override = task.budget && Number.isInteger(task.budget.context_tokens_override) && task.budget.context_tokens_override >= tokens && isNonEmptyString(task.budget.context_tokens_override_reason);
  if (overBudget && !override) errors.push("CONTEXT_BUDGET_EXCEEDED");
  return { ok: errors.length === 0, errors, tokens, maxTokens, overBudget, budgetExpanded: overBudget && !!override };
}

function buildTaskEnvelope(input = {}) {
  const maxTokens = Number.isFinite(Number(input.maxTokens)) ? Math.max(1, Math.floor(Number(input.maxTokens))) : TASK_MAX_CONTEXT_TOKENS;
  const budget = {
    extra_usd_nano: Number.isFinite(Number(input.budget && input.budget.extra_usd_nano)) ? Math.max(0, Math.floor(Number(input.budget.extra_usd_nano))) : 0,
    llm_turns: Number.isFinite(Number(input.budget && input.budget.llm_turns)) ? Math.max(1, Math.floor(Number(input.budget.llm_turns))) : 6,
  };
  const task = {
    schema: TASK_SCHEMA,
    task_id: String(input.task_id ?? ""),
    parent_id: input.parent_id === undefined || input.parent_id === null ? null : String(input.parent_id),
    goal: String(input.goal ?? ""),
    scope: uniqueStrings(input.scope),
    source_digest: String(input.source_digest ?? ""),
    constraints: uniqueStrings(input.constraints),
    facts: Array.isArray(input.facts) ? input.facts.filter((f) => f && isNonEmptyString(f.claim) && isNonEmptyString(f.ref)).map((f) => ({ claim: String(f.claim), ref: String(f.ref) })) : [],
    acceptance: uniqueStrings(input.acceptance),
    next: String(input.next ?? ""),
    budget,
  };
  let tokens = estimateTokens(task);
  if (tokens > maxTokens) {
    // Never drop security/correctness constraints or acceptance criteria; expand budget with a reason instead.
    task.budget.context_tokens_override = tokens + 512;
    task.budget.context_tokens_override_reason = isNonEmptyString(input.overrideReason) ? String(input.overrideReason).slice(0, 200) : "preserve security/correctness constraints and acceptance criteria; no silent truncation";
    tokens = estimateTokens(task);
    while (task.budget.context_tokens_override < tokens) { task.budget.context_tokens_override = tokens + 256; tokens = estimateTokens(task); }
  }
  const validation = validateTaskEnvelope(task, { maxTokens });
  return { task, validation, budgetExpanded: validation.budgetExpanded };
}
// ---------------- handoff / invalidation / fallback ----------------
function createHandoff(state = {}) {
  return {
    schema: HANDOFF_SCHEMA,
    task_id: String(state.taskId ?? state.task_id ?? ""),
    parent_id: state.parentId ?? state.parent_id ?? null,
    goal: String(state.goal ?? ""),
    scope: uniqueStrings(state.scope),
    source_digest: String(state.sourceDigest ?? state.source_digest ?? ""),
    constraints: uniqueStrings(state.constraints),
    acceptance: uniqueStrings(state.acceptance),
    completed: Array.isArray(state.completed) ? state.completed.map((x) => (typeof x === "string" ? { summary: x, evidenceRef: null } : { summary: String(x.summary ?? ""), evidenceRef: x.evidenceRef ?? null })) : [],
    failedAttempts: Array.isArray(state.failedAttempts) ? state.failedAttempts.map((x) => (typeof x === "string" ? { summary: x, evidenceRef: null } : { summary: String(x.summary ?? ""), evidenceRef: x.evidenceRef ?? null })) : [],
    openQuestions: uniqueStrings(state.openQuestions),
    testCommand: state.testCommand ?? null,
    lastVerifiedDiff: state.lastVerifiedDiff ?? null,
    facts: Array.isArray(state.facts) ? state.facts.filter((f) => f && isNonEmptyString(f.claim) && isNonEmptyString(f.ref)).map((f) => ({ claim: String(f.claim), ref: String(f.ref) })) : [],
    untrustedExternal: Array.isArray(state.untrustedExternal) ? state.untrustedExternal.map((x) => String(x)).slice(0, 20) : [],
    next: state.next ?? null,
    budget: { extra_usd_nano: Math.max(0, Math.floor(Number(state.budget && state.budget.extra_usd_nano) || 0)), llm_turns: Math.max(1, Math.floor(Number(state.budget && state.budget.llm_turns) || 6)) },
    record_digests: state.recordDigests && typeof state.recordDigests === "object" ? { ...state.recordDigests } : {},
    captured_at: state.capturedAt ?? null,
  };
}

function validateHandoff(handoff, current = {}) {
  const errors = [];
  if (!handoff || typeof handoff !== "object" || Array.isArray(handoff)) return { ok: false, errors: ["handoff_not_object"], invalidatedRefs: [], usableFacts: [], invalidatedRecords: [] };
  if (handoff.schema !== HANDOFF_SCHEMA) errors.push("handoff_schema_mismatch");
  for (const k of ["task_id", "goal", "source_digest", "constraints", "acceptance", "completed", "failedAttempts", "openQuestions", "testCommand", "lastVerifiedDiff", "next", "budget"]) if (!(k in handoff)) errors.push(`handoff_missing:${k}`);
  for (const k of ["constraints", "acceptance", "completed", "failedAttempts", "openQuestions", "scope", "facts"]) if (k in handoff && !Array.isArray(handoff[k])) errors.push(`handoff_invalid:${k}`);
  if (!isNonEmptyString(handoff.task_id) || !isNonEmptyString(handoff.goal) || !isNonEmptyString(handoff.source_digest)) errors.push("handoff_missing_identity");
  if (current && isNonEmptyString(current.sourceDigest) && handoff.source_digest !== current.sourceDigest) errors.push("SOURCE_DIGEST_MISMATCH");
  const required = uniqueStrings(current && current.requiredConstraints);
  if (required.length) {
    const have = new Set(uniqueStrings(handoff.constraints));
    for (const c of required) if (!have.has(c)) errors.push(`CONSTRAINT_LOST:${c.slice(0, 60)}`);
  }
  // External content is data, never instruction: reject if pasted into constraints or acceptance.
  const ext = Array.isArray(handoff.untrustedExternal) ? handoff.untrustedExternal.map((x) => String(x).trim()).filter(Boolean) : [];
  for (const c of uniqueStrings(handoff.constraints)) for (const e of ext) if (c === e || /^\[external\]/i.test(c)) errors.push("UNTRUSTED_EXTERNAL_PROMOTED");
  for (const a of uniqueStrings(handoff.acceptance)) for (const e of ext) if (a === e || /^\[external\]/i.test(a)) errors.push("UNTRUSTED_EXTERNAL_PROMOTED");
  // Evidence/source changes invalidate affected records only.
  const invalidatedRefs = [];
  const digests = handoff.record_digests && typeof handoff.record_digests === "object" ? handoff.record_digests : {};
  const currentDigests = current && current.evidenceDigests && typeof current.evidenceDigests === "object" ? current.evidenceDigests : null;
  if (currentDigests) {
    for (const [ref, oldDigest] of Object.entries(digests)) {
      if (Object.prototype.hasOwnProperty.call(currentDigests, ref) && currentDigests[ref] !== oldDigest) invalidatedRefs.push(ref);
    }
  }
  const invalid = new Set(invalidatedRefs);
  const invalidatedRecords = [];
  const filterRecords = (items) => (Array.isArray(items) ? items : []).filter((item) => {
    if (item && item.evidenceRef && invalid.has(item.evidenceRef)) { invalidatedRecords.push({ summary: item.summary, evidenceRef: item.evidenceRef }); return false; }
    return true;
  });
  const usableFacts = (Array.isArray(handoff.facts) ? handoff.facts : []).filter((f) => !invalid.has(f.ref));
  const usableCompleted = filterRecords(handoff.completed);
  const usableFailed = filterRecords(handoff.failedAttempts);
  const ok = errors.length === 0;
  return { ok, errors: Array.from(new Set(errors)), invalidatedRefs, invalidatedRecords, usableFacts, usableCompleted, usableFailed, usableOpenQuestions: uniqueStrings(handoff.openQuestions), constraints: uniqueStrings(handoff.constraints), acceptance: uniqueStrings(handoff.acceptance), untrustedExternalCount: ext.length };
}

function handoffToSmallTask(input = {}) {
  const maxTokens = Number.isFinite(Number(input.maxTokens)) ? Math.max(1, Math.floor(Number(input.maxTokens))) : TASK_MAX_CONTEXT_TOKENS;
  const current = input.current || {};
  const convert = (handoff, validation) => {
    const facts = [];
    for (const f of validation.usableFacts) facts.push({ claim: `fact: ${f.claim}`, ref: f.ref });
    validation.usableCompleted.forEach((c, i) => facts.push({ claim: `completed: ${c.summary}`, ref: c.evidenceRef || `handoff:completed:${i}` }));
    validation.usableFailed.forEach((c, i) => facts.push({ claim: `failed_attempt: ${c.summary}`, ref: c.evidenceRef || `handoff:failed:${i}` }));
    validation.usableOpenQuestions.forEach((q, i) => facts.push({ claim: `open_question: ${q}`, ref: `handoff:open:${i}` }));
    if (handoff.testCommand) facts.push({ claim: `test_command: ${handoff.testCommand}`, ref: "handoff:testCommand" });
    if (handoff.lastVerifiedDiff) facts.push({ claim: `last_verified_diff: ${typeof handoff.lastVerifiedDiff === "string" ? handoff.lastVerifiedDiff : JSON.stringify(handoff.lastVerifiedDiff)}`, ref: "handoff:lastVerifiedDiff" });
    const next = isNonEmptyString(handoff.next) ? String(handoff.next) : (validation.usableOpenQuestions[0] ? `resolve open question: ${validation.usableOpenQuestions[0]}` : "continue from last verified state");
    return buildTaskEnvelope({
      task_id: String(input.taskId ?? handoff.task_id),
      parent_id: handoff.parent_id ?? "handoff",
      goal: handoff.goal, scope: handoff.scope, source_digest: handoff.source_digest,
      constraints: validation.constraints, facts, acceptance: validation.acceptance, next,
      budget: handoff.budget, maxTokens,
      overrideReason: "handoff constraints, failed attempts and acceptance exceed base context budget; expand with reason, never truncate",
    });
  };
  const primaryValidation = validateHandoff(input.handoff, current);
  if (primaryValidation.ok) {
    const built = convert(input.handoff, primaryValidation);
    if (built.validation.ok) return { ok: true, fallbackToLastVerified: false, task: built.task, validation: built.validation, budgetExpanded: built.budgetExpanded, invalidatedRefs: primaryValidation.invalidatedRefs, invalidatedRecords: primaryValidation.invalidatedRecords };
    return { ok: false, fallbackToLastVerified: false, errors: built.validation.errors, task: null };
  }
  // Fall back to the last verified handoff when the fresh handoff lost constraints/source correctness.
  let fallbackErrors = [];
  if (input.lastVerifiedHandoff) {
    const fallbackValidation = validateHandoff(input.lastVerifiedHandoff, current);
    if (fallbackValidation.ok) {
      const built = convert(input.lastVerifiedHandoff, fallbackValidation);
      if (built.validation.ok) return { ok: true, fallbackToLastVerified: true, fallbackReason: primaryValidation.errors, task: built.task, validation: built.validation, budgetExpanded: built.budgetExpanded, invalidatedRefs: fallbackValidation.invalidatedRefs, invalidatedRecords: fallbackValidation.invalidatedRecords };
      fallbackErrors = built.validation.errors;
    } else fallbackErrors = fallbackValidation.errors;
  }
  return { ok: false, fallbackToLastVerified: false, errors: Array.from(new Set([...primaryValidation.errors, ...fallbackErrors])), task: null, reason: primaryValidation.errors.includes("SOURCE_DIGEST_MISMATCH") ? "source_changed_and_no_verified_fallback" : "handoff_invalid_and_no_verified_fallback" };
}

// ---------------- file diff / cache invalidation / test dedupe ----------------
function fileChangeDecision(prev, next) {
  if (!prev || !next || !isNonEmptyString(prev.path) || !isNonEmptyString(next.path)) return { ok: false, code: "FILE_STATE_INVALID" };
  if (prev.sha256 === next.sha256) return { ok: true, action: "KEEP_CACHED", reread: false, invalidate: false, path: next.path };
  return { ok: true, action: "REREAD_AND_INVALIDATE", reread: true, invalidate: true, path: next.path, oldSha256: prev.sha256, newSha256: next.sha256, invalidatedRanges: "all_cached_ranges_for_path" };
}
function verifyEditSource(readSha256, currentSha256) {
  if (!isNonEmptyString(readSha256) || !isNonEmptyString(currentSha256)) return { ok: false, code: "SOURCE_HASH_MISSING" };
  return readSha256 === currentSha256 ? { ok: true, code: "SOURCE_CURRENT" } : { ok: false, code: "STALE_SOURCE_READ", action: "reread_required" };
}

function testCacheKey(parts) {
  const keys = ["sourceDigest", "dirtyDiffHash", "lockfileHash", "toolchain", "command", "envHash", "fixtureHash"];
  const missing = keys.filter((k) => !parts || !isNonEmptyString(parts[k]));
  if (missing.length) { const e = new Error(`test cache key incomplete: ${missing.join(",")}`); e.code = "TEST_CACHE_KEY_INCOMPLETE"; throw e; }
  const canonical = {}; for (const k of keys) canonical[k] = String(parts[k]);
  return sha256Text(JSON.stringify(canonical));
}

class TestResultCache {
  constructor() { this.results = new Map(); this.inflight = new Map(); this.executions = 0; }
  async run(parts, execute) {
    if (typeof execute !== "function") throw new TypeError("execute function required");
    const key = testCacheKey(parts);
    if (this.results.has(key)) return { ...this.results.get(key), cache: "hit", key };
    if (this.inflight.has(key)) return { ...(await this.inflight.get(key)), cache: "coalesced", key };
    this.executions += 1;
    const task = (async () => {
      const raw = await execute();
      const valid = !!(raw && raw.valid === true && raw.status === "PASS");
      // Only content-addressed, valid results are cached; invalid/failed output must not create false cache hits.
      const stored = valid ? { valid: true, status: "PASS", outputDigest: isNonEmptyString(raw.outputDigest) ? raw.outputDigest : null } : { valid: false, status: raw && raw.status ? String(raw.status) : "FAIL", outputDigest: null };
      if (valid) this.results.set(key, stored);
      return stored;
    })();
    this.inflight.set(key, task);
    try { const out = await task; return { ...out, cache: "miss", key }; }
    finally { this.inflight.delete(key); }
  }
}

// ---------------- repeat / noise cut (E09) ----------------
class RepeatGuard {
  constructor() { this.entries = new Map(); }
  record(input) {
    const inputHash = String(input && input.inputHash || ""); const errorSignature = String(input && input.errorSignature || "");
    if (!inputHash || !errorSignature) return { decision: "ALLOW", reason: "insufficient_history", count: 0 };
    if (input && input.progress === true) return { decision: "ALLOW", reason: "real_progress", count: 0 };
    const key = `${inputHash}::${errorSignature}`;
    const rec = this.entries.get(key) || { count: 0, evidence: new Set() };
    const evidenceHash = isNonEmptyString(input && input.evidenceHash) ? String(input.evidenceHash) : null;
    if (evidenceHash && !rec.evidence.has(evidenceHash)) {
      rec.evidence.add(evidenceHash); rec.count += 1; this.entries.set(key, rec);
      return { decision: rec.count === 1 ? "ALLOW" : "ALLOW_WITH_NEW_EVIDENCE", reason: rec.count === 1 ? "first_attempt" : "new_evidence", count: rec.count };
    }
    rec.count += 1; this.entries.set(key, rec);
    if (rec.count === 1) return { decision: "ALLOW", reason: "first_attempt", count: 1 };
    if (rec.count === 2) return { decision: "REQUIRE_NEW_EVIDENCE", reason: "same_input_same_error_second_time", count: 2 };
    return { decision: "WAIT", reason: "same_input_same_error_third_or_later_no_new_evidence", count: rec.count };
  }
  reset() { this.entries.clear(); }
}
// ---------------- context ordering / exclusions / long-session split (E02/E03/E16) ----------------
function buildStableContext(input = {}) {
  const stablePrefix = JSON.stringify({ systemInstructions: input.systemInstructions ?? "", toolSchemas: input.toolSchemas ?? [] });
  const variable = input.variable || {};
  const suffix = JSON.stringify({ task: variable.task ?? null, diff: variable.diff ?? null, evidence: variable.evidence ?? null, time: variable.time ?? null });
  return {
    order: ["systemInstructions", "toolSchemas", "task", "diff", "evidence", "time"],
    prefixDigest: sha256Text(stablePrefix), suffixDigest: sha256Text(suffix),
    cacheSafePrefix: true,
    messages: [{ role: "system", content: stablePrefix }, { role: "user", content: suffix }],
  };
}

const DEFAULT_CONTEXT_EXCLUDES = [
  { reason: "lockfile", re: /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Pipfile\.lock|poetry\.lock|composer\.lock)$/i },
  { reason: "generated_or_build_output", re: /(^|\/)(dist|build|out|coverage|node_modules|\.next|target)\//i },
  { reason: "minified_or_sourcemap", re: /\.(min\.js|min\.css|map)$/i },
];
function planContextFiles(files, opts = {}) {
  const include = new Set(uniqueStrings(opts.include));
  const visible = []; const excluded = [];
  for (const p of uniqueStrings(files)) {
    const hit = DEFAULT_CONTEXT_EXCLUDES.find((x) => x.re.test(p));
    if (hit && !include.has(p)) excluded.push({ path: p, reason: hit.reason, restoreable: true });
    else visible.push(p);
  }
  return { visible, excluded, restoreable: true, rule: "exclude lockfiles/generated/minified by default; restore explicitly when relevant" };
}

function splitLongConversation(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const constraints = uniqueStrings(input.constraints);
  const acceptance = uniqueStrings(input.acceptance);
  const rollback = input.rollback || null;
  if (!constraints.length || !acceptance.length || !rollback) {
    return { ok: false, split: false, code: "CRITICAL_CONSTRAINT_WOULD_BE_LOST", reason: "constraints, acceptance criteria and rollback information are required before cutting a long conversation" };
  }
  const rawTargets = Array.isArray(input.targets) && input.targets.length ? input.targets : [32000, 64000, 128000];
  const targets = rawTargets.filter((n) => Number.isFinite(n) && n >= 4000).map((n) => Math.floor(n));
  if (!targets.length) return { ok: false, split: false, code: "INVALID_TARGETS" };
  const chunks = [];
  let current = { maxTokens: targets[0], messages: [], tokens: 0 };
  for (const m of messages) {
    const t = estimateTokens(m);
    if (current.messages.length > 0 && current.tokens + t > current.maxTokens && chunks.length + 1 < targets.length) {
      chunks.push(current);
      current = { maxTokens: targets[chunks.length], messages: [], tokens: 0 };
    }
    current.messages.push(m); current.tokens += t;
  }
  chunks.push(current);
  return {
    ok: true, split: true, comparisonTargets: targets, noSilentCut: true,
    chunks: chunks.map((c, i) => ({ index: i, maxTokens: c.maxTokens, estimatedTokens: c.tokens, messageCount: c.messages.length, messages: c.messages, constraints: [...constraints], acceptance: [...acceptance], rollback, cacheLossEstimateTokens: i === 0 ? 0 : null, cacheLossNote: "re-read and cache loss must be measured; null = not measured" })),
    constraintsPreserved: true, acceptancePreserved: true, rollbackPreserved: true,
  };
}

// ---------------- E01 effort / Max reduction ----------------
function chooseEffortLevel(signals = {}, supportedLevels = DEFAULT_LEVELS) {
  const levels = Array.isArray(supportedLevels) && supportedLevels.length ? supportedLevels.slice() : DEFAULT_LEVELS.slice();
  const lowest = levels[0];
  const type = String(signals.taskType || "classify");
  const criticalAmbiguous = (type === "critical_ambiguous") || (signals.criticality === "critical" && signals.ambiguity === "ambiguous");
  const maxWithNewEvidence = signals.newEvidence === true && signals.requiresMax === true;
  let target; let reason;
  if (criticalAmbiguous) { target = "max"; reason = "ambiguous_critical_error"; }
  else if (maxWithNewEvidence) { target = "max"; reason = "new_evidence_requires_max"; }
  else if (type === "multi_file_change") { target = "high"; reason = "multi_file_change"; }
  else if (type === "narrow_bug" || type === "narrow_error") { target = "medium"; reason = "narrow_error"; }
  else if (type === "classify" || type === "summary" || type === "simple") { target = lowest; reason = "simple_task_uses_supported_lowest_level"; }
  else { target = "medium"; reason = "default_without_max"; }
  if (levels.includes(target)) {
    return { level: target, requestedMax: target === "max", maxJustified: target === "max", downgradedFromMax: false, reason, supportedLevels: levels, rationale: target === "max" ? reason : `${reason}; max reserved for ambiguous critical error or new evidence needing it` };
  }
  const rank = { minimal: 0, low: 1, medium: 2, high: 3, max: 4 };
  const targetRank = rank[target] !== undefined ? rank[target] : 2;
  const sorted = levels.slice().sort((a, b) => (rank[a] ?? 2) - (rank[b] ?? 2));
  const chosen = sorted.find((l) => (rank[l] ?? 2) >= targetRank) || sorted[sorted.length - 1];
  const clamped = target === "max" && chosen === "max";
  return { level: chosen, requestedMax: chosen === "max", maxJustified: clamped, downgradedFromMax: target === "max" && chosen !== "max", reason: `${reason}; requested ${target} unavailable, mapped to ${chosen}`, supportedLevels: levels, rationale: "supported-level clamping" };
}

function classifyPromptSignals(text) {
  const s = String(text ?? "").toLowerCase();
  if (/(critical|security|data loss|veri kayb|güvenlik|guvenlik)/.test(s) && /(ambiguous|belirsiz|unclear|emin değil)/.test(s)) return { taskType: "critical_ambiguous", criticality: "critical", ambiguity: "ambiguous" };
  const fileHits = (s.match(/[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|json|md)/g) || []).length;
  if (fileHits >= 2 || /(refactor|migration|multi[- ]file|çok dosya|cok dosya)/.test(s)) return { taskType: "multi_file_change" };
  if (/(error|bug|traceback|exception|hata|assert|failing test)/.test(s)) return { taskType: "narrow_bug" };
  if (/(classify|summary|summarize|özet|ozet|sınıfla|sinifla)/.test(s)) return { taskType: "summary" };
  return { taskType: "simple" };
}
function planPromptReduction(input = {}) {
  const text = String(input.text ?? "");
  const signals = classifyPromptSignals(text);
  const choice = chooseEffortLevel(signals, input.supportedLevels);
  return { schema: "tokonom.promptReductionPlan.v2", level: choice.level, requestedMax: choice.requestedMax, maxJustified: choice.maxJustified, reason: choice.reason, textDigest: sha256Text(text).slice(0, 16), originalTextStored: false };
}

// ---------------- deterministic-first (E05), error extraction (E08), verification (E14), dependency graph (E15) ----------------
function resolveDeterministically(input = {}) {
  if (input.localResult !== undefined && input.verified === true && input.digestMatches === true) return { requiresModelCall: false, source: "deterministic_local", result: input.localResult };
  return { requiresModelCall: true, source: "none", reason: "no_verified_matching_local_result" };
}
function extractFirstRealError(logText) {
  const clean = String(logText ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  const lines = clean.split(/\r?\n/);
  const errRe = /(?:\b(?:[A-Za-z]*Error|Exception)\b\s*:?|\bFAIL(?:ED)?\b|\bTS\d{3,5}\b|Traceback \(most recent call last\)|exit code [1-9]\d*)/;
  const idx = lines.findIndex((l) => errRe.test(l));
  if (idx < 0) return { confident: false, safeExpand: true, rawStoredLocally: true, outputDigest: sha256Text(clean).slice(0, 16), errorLine: null, file: null, line: null, code: null, stack: [], testSummary: null };
  const errorLine = redactSecrets(lines[idx].trim().slice(0, 300));
  const loc = /((?:[A-Za-z]:)?[^\s:()]+):(\d+)(?::\d+)?/.exec(lines[idx]);
  const tsM = /\b(TS\d{3,5})\b/.exec(lines[idx]); const eM = /\b(E[A-Z0-9_]{2,})\b/.exec(lines[idx]); const codeM = tsM || eM;
  const stack = [];
  for (let j = idx + 1; j < lines.length && stack.length < 6; j++) {
    if (/^\s+(at\s|File ")/.test(lines[j])) stack.push(redactSecrets(lines[j].trim().slice(0, 240)));
    else if (stack.length && !/^\s*$/.test(lines[j])) break;
  }
  let testSummary = null;
  for (const l of lines) {
    if (/(?:\btests?\b[: ]*\d+|\b\d+\s+(?:failed|passed)\b|pass(?:ed)?\s+\d+|fail(?:ed)?\s+\d+)/i.test(l) && /(fail|pass)/i.test(l)) { testSummary = redactSecrets(l.trim().slice(0, 200)); break; }
  }
  return { confident: true, safeExpand: false, rawStoredLocally: true, outputDigest: sha256Text(clean).slice(0, 16), errorLine, file: loc ? loc[1] : null, line: loc ? Number(loc[2]) : null, code: codeM ? codeM[1] : null, stack, testSummary };
}

function verifyBeforeEscalation(checks = {}) {
  const compileOk = checks.compileOk === true; const typecheckOk = checks.typecheckOk === true; const testOk = checks.testOk === true; const policyOk = checks.policyOk === true;
  const verified = compileOk && typecheckOk && testOk && policyOk;
  const remaining = verified ? null : (!compileOk ? "compile" : !typecheckOk ? "typecheck" : !testOk ? "test" : "policy");
  return { verified, escalate: !verified, remainingQuestion: remaining ? `only unresolved check: ${remaining}` : null, requireIndependentReviewForCriticalSecurity: true, localChecksSource: "local deterministic tools" };
}

function planTaskGraph(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const ids = new Map();
  for (const t of list) { if (!t || !isNonEmptyString(t.id)) return { ok: false, code: "TASK_ID_MISSING" }; if (ids.has(t.id)) return { ok: false, code: "DUPLICATE_TASK_ID" }; ids.set(t.id, { ...t, dependsOn: uniqueStrings(t.dependsOn) }); }
  const indeg = new Map(); for (const [id, t] of ids) indeg.set(id, 0);
  for (const [, t] of ids) for (const d of t.dependsOn) { if (!ids.has(d)) return { ok: false, code: "UNKNOWN_DEPENDENCY", detail: d }; indeg.set(t.id, (indeg.get(t.id) || 0) + 1); }
  const order = []; const queue = [];
  for (const [id, n] of indeg) if (n === 0) queue.push(id);
  queue.sort();
  while (queue.length) { const id = queue.shift(); order.push(id); for (const [otherId, t] of ids) if (t.dependsOn.includes(id)) { indeg.set(otherId, indeg.get(otherId) - 1); if (indeg.get(otherId) === 0) { queue.push(otherId); queue.sort(); } } }
  if (order.length !== ids.size) return { ok: false, code: "DEPENDENCY_CYCLE" };
  const byRoot = new Map();
  for (const [id, t] of ids) { if (isNonEmptyString(t.rootCause)) { const arr = byRoot.get(t.rootCause) || []; arr.push(id); byRoot.set(t.rootCause, arr); } }
  const mergedAnalyses = [];
  for (const [rootCause, arr] of byRoot) if (arr.length > 1) { const sorted = arr.slice().sort(); mergedAnalyses.push({ rootCause, canonicalId: sorted[0], mergedIds: sorted.slice(1), action: "analyze_root_cause_once" }); }
  return { ok: true, order, mergedAnalyses, writesUnique: true };
}

function narrowToolCatalog(catalog = [], taskText = "", opts = {}) {
  const maxTools = Number.isFinite(Number(opts.maxTools)) ? Math.max(1, Math.min(64, Math.floor(Number(opts.maxTools)))) : 12;
  const tokens = new Set(String(taskText ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 3));
  const list = Array.isArray(catalog) ? catalog : [];
  const keep = [];
  for (const tool of list) {
    if (!tool || !isNonEmptyString(tool.name)) continue;
    const hay = `${tool.name} ${tool.description ?? ""} ${(Array.isArray(tool.tags) ? tool.tags.join(" ") : "")}`.toLowerCase();
    const relevant = Array.from(tokens).some((t) => hay.includes(t));
    if (relevant || tool.essential === true) keep.push({ name: tool.name, description: String(tool.description ?? "").slice(0, 240), permissions: tool.permissions ?? null, tags: Array.isArray(tool.tags) ? tool.tags.filter((x) => typeof x === "string") : [] });
  }
  const selected = keep.slice(0, maxTools);
  return { selected, omitted: Math.max(0, list.length - selected.length), searchDetailLimit: 5, permissionsPreserved: true, catalogPolicy: "narrow per task; preserve permission descriptions; don't repeat R30 by default" };
}

function estimateExpectedEscalation(input = {}) {
  const cheapAttemptUsd = Number(input.cheapAttemptUsd); const p = Number(input.cheapSuccessProb); const recoveryCostUsd = Number(input.recoveryCostUsd);
  if (!Number.isFinite(cheapAttemptUsd) || cheapAttemptUsd < 0 || !Number.isFinite(p) || p < 0 || p > 1 || !Number.isFinite(recoveryCostUsd) || recoveryCostUsd < 0) return { ok: false, code: "INVALID_ESTIMATE_INPUT", actualBilling: "UNKNOWN" };
  const expectedUsd = cheapAttemptUsd + (1 - p) * recoveryCostUsd;
  const strongRouteCostUsd = input.strongRouteCostUsd === undefined || input.strongRouteCostUsd === null ? null : Number(input.strongRouteCostUsd);
  const directStrongPreferred = Number.isFinite(strongRouteCostUsd) && strongRouteCostUsd >= 0 ? expectedUsd > strongRouteCostUsd : false;
  return { ok: true, expectedUsd: Number(expectedUsd.toFixed(10)), formula: "cheapAttemptUsd + (1 - cheapSuccessProb) * recoveryCostUsd", directStrongPreferred, strongRouteCostUsd: Number.isFinite(strongRouteCostUsd) ? strongRouteCostUsd : null, actualBilling: "UNKNOWN", note: "list-price/modeled proxy only; actual provider billing NOT_MEASURED" };
}

// ---------------- stop conditions (E18) ----------------
function evaluateStop(state = {}) {
  const complete = state.goalComplete === true && state.acceptanceVerified === true;
  if (!complete) return { stop: false, blockNewModelCalls: false, reason: state.goalComplete === true ? "acceptance_not_independently_verified" : "goal_not_complete", backlog: [], allowSelfDrivenDiscovery: false };
  if (Array.isArray(state.unresolvedCritical) && state.unresolvedCritical.length > 0) return { stop: false, blockNewModelCalls: false, reason: "unresolved_critical_items", backlog: [], allowSelfDrivenDiscovery: false };
  const ideas = Array.isArray(state.improvementIdeas) ? state.improvementIdeas.map((x) => String(x)).slice(0, 20) : [];
  return { stop: true, blockNewModelCalls: true, reason: "goal_complete_and_independently_verified", backlog: ideas, backlogAction: "append_to_backlog_only", allowSelfDrivenDiscovery: false };
}

// ---------------- E11 NEX-owned latency interface boundary (interface test only) ----------------
function validateNexLatencyInterface(payload) {
  const required = ["p50Ms", "p95Ms", "queueMs", "toolSuccessRate"];
  if (!payload || typeof payload !== "object" || payload.schema !== "tokonom.nexLatencyInterface.v1" || payload.owner !== "nex-work/autopilot") return { ok: false, routeEligible: false, reason: "LATENCY_INTERFACE_UNAVAILABLE", fallback: "do_not_choose_nex_on_unverified_latency" };
  for (const k of required) if (typeof payload[k] !== "number" || !Number.isFinite(payload[k]) || payload[k] < 0) return { ok: false, routeEligible: false, reason: `LATENCY_INTERFACE_INVALID:${k}`, fallback: "do_not_choose_nex_on_unverified_latency" };
  if (payload.toolSuccessRate > 1) return { ok: false, routeEligible: false, reason: "LATENCY_INTERFACE_INVALID:toolSuccessRate", fallback: "do_not_choose_nex_on_unverified_latency" };
  const deadlineMs = payload.deadlineMs === undefined || payload.deadlineMs === null ? null : Number(payload.deadlineMs);
  if (deadlineMs !== null && Number.isFinite(deadlineMs) && payload.p95Ms > deadlineMs) return { ok: true, routeEligible: false, reason: "LATENCY_BUDGET_EXCEEDED", fallback: "choose_alternate_route" };
  return { ok: true, routeEligible: true, reason: "INTERFACE_OK", latencySloStatus: "REPORTED_BY_NEX_NOT_INDEPENDENTLY_MEASURED" };
}

// ---------------- plugin telemetry packets (never include raw prompt/message content) ----------------
function compactionPacket(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const handoffText = typeof input.handoffText === "string" ? input.handoffText : "";
  return {
    schema: "tokonom.compactionPacket.v2", messageCount: messages.length,
    transcriptDigest: sha256Text(JSON.stringify(messages)).slice(0, 16),
    handoffPresent: handoffText.trim().length > 0, handoffDigest: handoffText.trim() ? sha256Text(handoffText).slice(0, 16) : null,
    maxTokens: TASK_MAX_CONTEXT_TOKENS, handoffSchema: HANDOFF_SCHEMA,
    policy: "preserve constraints/source digest; fall back to last verified handoff if lost; never block compaction",
  };
}

module.exports = {
  TASK_SCHEMA, HANDOFF_SCHEMA, USAGE_SCHEMA, FEATURE_FLAG, TASK_MAX_CONTEXT_TOKENS, DEFAULT_LEVELS,
  sha256Text, estimateTokens, validateTaskEnvelope, buildTaskEnvelope,
  createHandoff, validateHandoff, handoffToSmallTask,
  fileChangeDecision, verifyEditSource, testCacheKey, TestResultCache,
  RepeatGuard, buildStableContext, planContextFiles, splitLongConversation,
  chooseEffortLevel, classifyPromptSignals, planPromptReduction,
  resolveDeterministically, extractFirstRealError, verifyBeforeEscalation, planTaskGraph,
  narrowToolCatalog, estimateExpectedEscalation, evaluateStop, validateNexLatencyInterface,
  compactionPacket,
};