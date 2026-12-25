"use strict";
/**
 * TV7-R-1225 Tokonom V7 core (CommonJS, zero network, zero model/provider calls, zero raw storage).
 *
 * Ported / adapted donor logic (full copyright, licenses, NOTICE and change notes ship in
 * plugins/tokonom/v7-LICENSES/ and model-router/third_party/v7/):
 * - Egoist-Machines/etchplan (Apache-2.0): normalizer, redaction, slotter, fingerprints,
 *   sequence_mining, routine_plan, candidates, replay, registry, savings, break_even.
 *   Changes: JS port, values never stored, same-session repeats not independent, only approved
 *   read-only local ops execute, deterministic part local, uncertain remainder escalated as typed
 *   request to the existing budgeted model, timeout/version/permission change cancels, missing cost
 *   stays UNKNOWN/null.
 * - microsoft/TokenEconomizer (MIT): trace/accounting, loopguard/rules, toolprune/stage.
 *   Changes: JS port, no paid judge, progress evidence vs repeated waits, cancel/status/rollback
 *   protected, unsupported effort never sent, Go quota only from verified provider data, unknown
 *   quota never zero/unlimited, idempotent budget meter.
 * - TV7 router contract (00_ORTAK): shadow records only; active isolated only; notification never
 *   grants authority; unknown identity/permission stops.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const RUN = "TV7-1225";
const CONTRACT_VERSION = "7.0";
const MODES = Object.freeze(["off", "shadow", "active"]);
const DECISIONS = Object.freeze(["baseline", "local", "route", "hold"]);
const APPROVED_OPS = Object.freeze(["read_file", "list_files", "search_text"]);
const PATTERN_OPS = Object.freeze(["read_file", "list_files", "search_text", "symbol_lookup", "test_select"]);
const REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const safeReason = (v, fb = "missing_evidence") => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return REASON_RE.test(s) ? s : fb;
};
const nonNeg = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const sha = (s, n = 32) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, n);

function resolveMode(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const env = src.env && typeof src.env === "object" ? src.env : process.env;
  const raw = src.mode ?? env.MODEL_ROUTER_V7_MODE ?? env.NEX_AP_V7_MODE;
  let mode = raw === "shadow" || raw === "active" || raw === "off" ? raw : "off";
  if (mode === "active" && !(src.isolatedTest === true || env.MODEL_ROUTER_V7_ISOLATED_TEST === "1" || env.NEX_AP_V7_ISOLATED_TEST === "1")) mode = "off";
  return mode;
}

function makeNotification(input = {}) {
  return {
    v: 7,
    run: RUN,
    mode: MODES.includes(input.mode) ? input.mode : "off",
    skillId: typeof input.skillId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(input.skillId) ? input.skillId : null,
    decision: DECISIONS.includes(input.decision) ? input.decision : "baseline",
    reason: safeReason(input.reason),
    usageKnown: input.usageKnown === true,
  };
}

function parseNotification(raw) {
  const ignored = (kind, detail) => ({ kind, ignored: true, authoritative: false, notification: null, detail });
  if (raw === undefined || raw === null) return { kind: "absent", ignored: true, authoritative: false, notification: null, detail: "no_v7_field" };
  if (typeof raw !== "object" || Array.isArray(raw)) return ignored("malformed", "not_object");
  if (!Number.isInteger(raw.v)) return ignored("malformed", "version_not_integer");
  if (raw.v < 7) return ignored("legacy_version", `legacy_version_${raw.v}`);
  if (raw.v !== 7) return ignored("unknown_version", `unknown_version_${raw.v}`);
  if (raw.run !== RUN) return ignored("unknown_run", "run_mismatch");
  if (!MODES.includes(raw.mode)) return ignored("unknown_mode", "mode_not_allowed");
  if (!DECISIONS.includes(raw.decision)) return ignored("malformed", "decision_not_allowed");
  if (typeof raw.reason !== "string" || !REASON_RE.test(raw.reason)) return ignored("malformed", "reason_not_safe");
  if (raw.skillId !== null && (typeof raw.skillId !== "string" || raw.skillId.length > 80)) return ignored("malformed", "skill_id_invalid");
  if (typeof raw.usageKnown !== "boolean") return ignored("malformed", "usage_known_not_bool");
  return {
    kind: "valid", ignored: false, authoritative: false, detail: "valid_advisory_only",
    notification: { v: 7, run: RUN, mode: raw.mode, skillId: raw.skillId, decision: raw.decision, reason: raw.reason, usageKnown: raw.usageKnown },
  };
}

/** Trusted local validation + decision. Off/shadow never block V6C; active (isolated) holds on unknown trust. */
function evaluateLocal(ctx, opts = {}) {
  const mode = resolveMode(opts);
  const base = { schema: "tokonom.v7Decision.v1", run: RUN, contractVersion: CONTRACT_VERSION, mode, extraApiCalls: 0, extraReservations: 0, doubleWrites: 0, newRemoteConnections: 0, incoming: parseNotification(opts.incoming) };
  if (mode === "off") return { ...base, applies: false, enforced: false, decision: "baseline", reason: "v7_off", allowV6C: true, stop: false, notification: null, usageKnown: false };
  let fail = null;
  const c = ctx && typeof ctx === "object" ? ctx : null;
  if (!c) fail = "identity_unknown";
  else if (!c.identity || typeof c.identity.id !== "string" || !c.identity.id.trim() || c.identity.authenticated !== true) fail = c.identity ? "identity_unauthenticated" : "identity_unknown";
  else if (!c.permission || c.permission.epoch === null || !Number.isInteger(c.permission.epoch)) fail = "permission_unknown";
  else if (c.permission.allowed !== true) fail = "permission_denied";
  else if (c.expectedPermissionEpoch !== undefined && c.expectedPermissionEpoch !== null && c.permission.epoch !== c.expectedPermissionEpoch) fail = "stale_permission";
  else if (typeof c.projectId !== "string" || !c.projectId.trim() || typeof c.sessionId !== "string" || !c.sessionId.trim()) fail = "session_unknown";
  else if (c.expectedSessionId && c.sessionId !== c.expectedSessionId) fail = "wrong_session";
  else if (c.canceled === true) fail = "canceled";
  else if (c.duplicateEvent === true || c.alreadyProcessed === true) fail = "duplicate_event";
  else if (c.alreadyDispatched === true) fail = "already_dispatched";
  else if (!c.revision || c.revision.current === null || c.revision.seen === null) fail = "revision_unknown";
  else if (c.revision.seen !== c.revision.current) fail = "stale_revision";
  else if (typeof c.revision.worktreeDigest !== "string" || !c.revision.worktreeDigest.trim()) fail = "worktree_unknown";
  else if (c.revision.clean !== true) fail = "dirty_worktree";
  else if (c.file && (c.file.dirty === true || !c.file.digest || c.file.digest !== c.file.expectedDigest)) fail = c.file.dirty === true ? "dirty_file" : "stale_file";
  else if (c.offline === true && c.trustedLocalOwnership !== true) fail = "offline_unverified_ownership";
  if (fail) {
    const n = makeNotification({ mode, decision: "hold", reason: fail });
    return { ...base, applies: true, enforced: mode === "active", decision: "hold", reason: fail, allowV6C: mode !== "active", stop: mode === "active", notification: n, usageKnown: false };
  }
  const ev = c.evidence;
  let decision = "baseline";
  let reason = "missing_evidence";
  let usageKnown = false;
  if (ev && ev.sufficient === true && Array.isArray(ev.kinds) && ev.kinds.filter((k) => typeof k === "string" && REASON_RE.test(k)).length > 0) {
    usageKnown = ev.usageKnown === true && ev.providerVerifiedUsage === true;
    if (ev.routeRequested) decision = ev.routeVerified === true ? "route" : "baseline";
    else decision = "local";
    reason = decision === "baseline" ? "route_unverified" : decision === "route" ? "route_locally_verified" : "local_evidence_verified";
  }
  return {
    ...base, applies: true, enforced: mode === "active", decision, reason, allowV6C: true, stop: false, usageKnown,
    notification: makeNotification({ mode, decision, reason, usageKnown }), offline: c.offline === true,
  };
}

// ---------------- Etchplan port ----------------
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{12,}/g, /gh[pousr]_[A-Za-z0-9]{16,}/g, /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi, /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?[^\s"',;]+/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, /https?:\/\/[^\s"'<>]+/gi,
];
function redactValue(value) {
  if (typeof value === "string") {
    let out = value, redactions = 0;
    for (const re of SECRET_PATTERNS) out = out.replace(re, () => { redactions += 1; return "[REDACTED]"; });
    return { value: out, redactions };
  }
  if (Array.isArray(value)) {
    let redactions = 0;
    return { value: value.map((x) => { const r = redactValue(x); redactions += r.redactions; return r.value; }), redactions };
  }
  if (value && typeof value === "object") {
    let redactions = 0; const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/secret|token|password|passwd|authorization|cookie|api[_-]?key|prompt|content|command|url|email/i.test(k)) { redactions += 1; out[k] = "[REDACTED]"; continue; }
      const r = redactValue(v); redactions += r.redactions; out[k] = r.value;
    }
    return { value: out, redactions };
  }
  return { value, redactions: 0 };
}

const OP_MAP = { read: "read_file", read_file: "read_file", readfile: "read_file", list: "list_files", ls: "list_files", list_files: "list_files", grep: "search_text", search: "search_text", search_text: "search_text", symbol: "symbol_lookup", symbol_lookup: "symbol_lookup", test_select: "test_select" };
function slotType(key, value) {
  if (typeof value === "number") return /offset|start|end/i.test(key) ? "number_offset" : "number_limit";
  if (typeof value === "string") return /path|file/i.test(key) ? "string_path" : /query/i.test(key) ? "string_query" : /pattern|regex|search/i.test(key) ? "string_pattern" : "string_id";
  return null;
}
function normalizeEvent(raw, index, slotter) {
  const rec = raw && typeof raw === "object" ? raw : {};
  const rawTool = String(rec.op ?? rec.tool ?? rec.name ?? "unknown").toLowerCase().replace(/[\s-]+/g, "_");
  const op = OP_MAP[rawTool] ?? "other";
  const rawStatus = String(rec.status ?? (typeof rec.ok === "boolean" ? (rec.ok ? "completed" : "failed") : "unknown")).toLowerCase();
  const status = ["completed", "success", "ok"].includes(rawStatus) ? "completed" : ["failed", "error"].includes(rawStatus) ? "failed" : "unknown";
  const input = rec.input ?? rec.args ?? rec.arguments ?? {};
  const slots = [];
  const argShape = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [k, v] of Object.entries(input)) {
      const type = slotType(k, v);
      if (!type) continue;
      const slot = slotter.slot(type, v);
      if (!slots.some((s) => s.name === slot.name)) slots.push(slot);
      argShape[k.slice(0, 32)] = type;
    }
  }
  return { index, op, toolClass: op === "other" ? "unapproved" : op, status, success: status === "completed" && rec.success !== false, slots, argShape };
}
function normalizeTrace(raw, source = "opencode") {
  const rec = raw && typeof raw === "object" ? raw : {};
  const rawEvents = Array.isArray(rec.events) ? rec.events.slice(0, 2048) : [];
  const slotter = (() => {
    let n = 0; const seen = new Map();
    return { slot(type, value) { const key = `${type}:${String(value)}`; if (seen.has(key)) return seen.get(key); const slot = { name: `p${n++}`, type }; seen.set(key, slot); return slot; } };
  })();
  const events = rawEvents.map((e, i) => normalizeEvent(e, i, slotter));
  let redactedFields = 0;
  for (const e of rawEvents) if (e && typeof e === "object") redactedFields += redactValue(e).redactions;
  const taskId = sha(String(rec.taskId ?? rec.task_id ?? `task-${events.length}`), 16);
  const sessionId = sha(String(rec.sessionId ?? rec.session_id ?? "session-unknown"), 16);
  return { schema: "tokonom.v7Trace.v1", source: typeof rec.source === "string" ? rec.source.slice(0, 40) : source, taskId, sessionId, success: rec.success === true || (rec.success === undefined && events.length > 0 && events.every((e) => e.success)), events, eventCount: events.length, redactedFields, rawStored: false };
}
function fingerprintEvent(ev, level = "action_shape") {
  const shape = ev.slots.map((s) => s.type).sort().join(",");
  return sha(level === "action" ? ev.op : `${ev.op}|${shape}`, 24);
}
function fingerprintTrace(trace) {
  return sha(trace.events.map((e) => fingerprintEvent(e)).join(">"), 32);
}
function patternId(steps) {
  return "routine-" + sha(steps.map((s) => `${s.op}:${s.slots.map((x) => x.type).sort().join(",")}`).join(">"), 16);
}
function minePatterns(traces, opts = {}) {
  const minSupport = Math.max(2, Math.floor(opts.minSupport ?? 2));
  const maxLength = Math.max(2, Math.min(16, Math.floor(opts.maxLength ?? 8)));
  const bySession = new Map();
  for (const t of Array.isArray(traces) ? traces : []) {
    if (!t || t.success !== true || !Array.isArray(t.events) || t.events.length === 0) continue;
    if (t.events.some((e) => !PATTERN_OPS.includes(e.op))) continue; // writes/arbitrary tools excluded
    if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, t); // same-session repeat counts once
  }
  const independent = Array.from(bySession.values());
  const cands = new Map();
  for (const trace of independent) {
    const evs = trace.events, seen = new Set();
    for (let len = Math.min(maxLength, evs.length); len >= 2; len--) {
      for (let start = 0; start + len <= evs.length; start++) {
        const slice = evs.slice(start, start + len);
        if (slice.some((e) => !e.success)) continue;
        const steps = slice.map((e) => ({ op: e.op, slots: e.slots.map((s) => ({ ...s })), approvedLocal: APPROVED_OPS.includes(e.op) }));
        const id = patternId(steps);
        if (seen.has(id)) continue;
        seen.add(id);
        if (!cands.has(id)) cands.set(id, { steps, sessions: new Set(), tasks: new Set() });
        const c = cands.get(id); c.sessions.add(trace.sessionId); c.tasks.add(trace.taskId);
      }
    }
  }
  const out = [];
  for (const [id, c] of cands) {
    if (c.sessions.size >= minSupport && c.tasks.size >= minSupport) {
      out.push({ schema: "tokonom.v7RoutinePattern.v1", id, version: 1, mode: "shadow", steps: c.steps, supportSessions: c.sessions.size, supportTasks: c.tasks.size, readOnly: c.steps.every((s) => PATTERN_OPS.includes(s.op)), observedValuesStored: false });
    }
  }
  out.sort((a, b) => b.steps.length - a.steps.length || b.supportSessions - a.supportSessions || a.id.localeCompare(b.id));
  const kept = [];
  for (const p of out) {
    const sig = (x) => x.steps.map((s) => `${s.op}:${s.slots.map((z) => z.type).sort().join(",")}`).join(">");
    if (!kept.some((k) => k.supportSessions >= p.supportSessions && sig(k).includes(sig(p)))) kept.push(p);
  }
  return kept;
}
function compilePlan(pattern) {
  const steps = pattern.steps.map((s, index) => ({ index, op: s.op, params: s.slots.map((x) => ({ ...x })), approvedLocal: APPROVED_OPS.includes(s.op) }));
  return { schema: "tokonom.v7RoutinePlan.v1", patternId: pattern.id, version: 1, steps, localSteps: steps.filter((s) => s.approvedLocal).length, escalationRequired: steps.some((s) => !s.approvedLocal), arbitraryCommandsAllowed: false };
}
function matchTrace(pattern, trace) {
  const evs = trace.events.filter((e) => e.success);
  let wi = 0;
  for (const ev of evs) {
    const step = pattern.steps[wi]; if (!step) break;
    if (ev.op === step.op && ev.slots.length === step.slots.length && ev.slots.every((s, i) => s.type === step.slots[i].type)) wi += 1;
  }
  return wi === pattern.steps.length;
}
function verifyPatterns(patterns, holdoutTraces, opts = {}) {
  const train = opts.trainingSessions instanceof Set ? opts.trainingSessions : new Set();
  const holdout = (Array.isArray(holdoutTraces) ? holdoutTraces : []).filter((t) => t && t.success === true && !train.has(t.sessionId));
  const sessions = new Set(holdout.map((t) => t.sessionId));
  return patterns.map((p) => {
    const plan = compilePlan(p);
    const allApproved = plan.steps.every((s) => s.approvedLocal);
    const matches = holdout.map((t) => matchTrace(p, t)).filter(Boolean);
    const outputVerified = holdout.length > 0 && matches.length === holdout.length;
    const reasons = [];
    if (!allApproved) reasons.push("unapproved_op");
    if (holdout.length === 0) reasons.push("no_independent_holdout");
    if (!outputVerified) reasons.push("holdout_mismatch");
    return { patternId: p.id, verified: allApproved && outputVerified, holdoutTasks: holdout.length, holdoutSessions: sessions.size, scopeMatch: matches.length === holdout.length, outputVerified, buildRequired: allApproved ? false : null, maintenanceCostMs: nonNeg(opts.maintenanceCostMs), reasons };
  });
}

class RoutineRegistry {
  constructor() { this.entries = new Map(); }
  registerCandidate(pattern) { const e = { pattern, status: "candidate", projectId: null, revision: null, permissionEpoch: null, scope: null, expiresAt: null, approvedAt: null, maintenanceCostMs: null }; this.entries.set(pattern.id, e); return e; }
  markVerified(id, verification) { const e = this.entries.get(id); if (!e || !verification || verification.verified !== true || verification.patternId !== id) return null; e.status = "verified"; e.maintenanceCostMs = verification.maintenanceCostMs ?? null; return e; }
  approve(id, binding = {}) { const e = this.entries.get(id); if (!e || e.status !== "verified" || binding.localApproval !== true) return null; if (!binding.projectId || !binding.scope || !Number.isFinite(binding.revision) || !Number.isFinite(binding.permissionEpoch) || !Number.isFinite(binding.ttlMs) || binding.ttlMs <= 0) return null; e.status = "approved"; e.projectId = binding.projectId; e.revision = binding.revision; e.permissionEpoch = binding.permissionEpoch; e.scope = binding.scope; e.expiresAt = (binding.now ?? Date.now()) + Math.floor(binding.ttlMs); e.approvedAt = binding.now ?? Date.now(); return e; }
  lookup(id, ctx = {}) { const e = this.entries.get(id); if (!e || e.status !== "approved") return null; const now = ctx.now ?? Date.now(); if (e.expiresAt !== null && now >= e.expiresAt) { e.status = "suspended"; return null; } if (e.projectId !== ctx.projectId || e.revision !== ctx.revision || e.permissionEpoch !== ctx.permissionEpoch || e.scope !== ctx.scope) { e.status = "suspended"; return null; } return e; }
  revoke(id) { const e = this.entries.get(id); if (!e) return false; e.status = "suspended"; return true; }
}

async function replayApproved(registry, patternId, ctx, executor, inputs = {}) {
  const now = typeof ctx.now === "function" ? ctx.now : Date.now;
  const started = now();
  const base = { schema: "tokonom.v7Replay.v1", ok: false, code: "NOT_APPROVED", patternId, executed: 0, steps: [], remainder: null, retries: 0, contentStored: false };
  const entry = registry.lookup(patternId, { projectId: ctx.projectId, revision: ctx.revision, permissionEpoch: ctx.permissionEpoch, scope: ctx.scope, now: now() });
  if (!entry) return { ...base, code: "NOT_APPROVED_OR_SCOPE_MISMATCH" };
  const plan = compilePlan(entry.pattern);
  const steps = []; let executed = 0;
  for (const step of plan.steps) {
    if (ctx.maxDurationMs !== undefined && now() - started > ctx.maxDurationMs) return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
    if (ctx.deadlineMs !== undefined && now() >= ctx.deadlineMs) return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
    if (typeof ctx.permissionCheck === "function") {
      const live = ctx.permissionCheck();
      if (live.permissionEpoch !== ctx.permissionEpoch) return { ...base, code: "CANCELED_PERMISSION_CHANGED", executed, steps };
      if (live.revision !== ctx.revision) return { ...base, code: "CANCELED_REVISION_CHANGED", executed, steps };
    }
    if (!step.approvedLocal) return { ...base, code: "ESCALATE_TO_MODEL", executed, steps, remainder: { kind: "model_escalation", reason: `unapproved_step_${step.op}`, budgetAuthority: false } };
    const params = {};
    for (const p of step.params) {
      const val = inputs[p.name];
      if (val === undefined || (p.type.startsWith("number") && typeof val !== "number") || (p.type.startsWith("string") && typeof val !== "string")) return { ...base, code: "ESCALATE_TO_MODEL", executed, steps, remainder: { kind: "model_escalation", reason: `unresolved_slot_${p.type}`, budgetAuthority: false } };
      params[p.name] = val;
    }
    let res;
    try { res = await executor({ op: step.op, params }, executed); } catch { return { ...base, code: "STEP_FAILED", executed, steps }; }
    if (!res || res.ok !== true) return { ...base, code: "STEP_FAILED", executed, steps };
    executed += 1;
    const value = typeof res.value === "string" ? res.value : "";
    steps.push({ index: step.index, op: step.op, ok: true, outputDigest: value ? sha(value, 16) : null, bytes: nonNeg(res.bytes) ?? Buffer.byteLength(value, "utf8") });
    if (ctx.maxDurationMs !== undefined && now() - started > ctx.maxDurationMs) return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
  }
  return { ...base, ok: true, code: "REPLAY_OK", executed, steps };
}

/** Safe local read-only executor for approved ops. Rejects path escape/symlink/oversize; no writes/network. */
function createSafeLocalExecutor(rootInput, opts = {}) {
  const maxBytes = Math.max(1, Math.min(1048576, Math.floor(opts.maxBytes ?? 262144)));
  const maxFiles = Math.max(1, Math.min(200, Math.floor(opts.maxFiles ?? 100)));
  const root = fs.realpathSync(rootInput);
  const contained = (rel, mustFile) => {
    if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.includes("\u0000")) return null;
    const norm = rel.replace(/\\/g, "/");
    if (norm.split("/").some((p) => p === ".." || p === ".git" || p === "node_modules")) return null;
    try {
      const target = path.resolve(root, norm);
      const r = path.relative(root, target);
      if (r.startsWith("..") || path.isAbsolute(r)) return null;
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) return null;
      const real = fs.realpathSync(target);
      const rr = path.relative(root, real);
      if (rr.startsWith("..") || path.isAbsolute(rr)) return null;
      const stReal = fs.statSync(real);
      if (mustFile && (!stReal.isFile() || stReal.size > maxBytes)) return null;
      return real;
    } catch { return null; }
  };
  return async (step) => {
    const vals = Object.values(step.params || {}).filter((v) => typeof v === "string");
    const strParam = vals[0];
    if (step.op === "read_file") {
      const f = contained(strParam, true);
      if (!f) return { ok: false };
      const content = fs.readFileSync(f, "utf8");
      return { ok: true, value: content, bytes: Buffer.byteLength(content, "utf8") };
    }
    if (step.op === "list_files") {
      const d = contained(strParam || ".", false);
      if (!d) return { ok: false };
      const names = fs.readdirSync(d).slice(0, maxFiles).join("\n");
      return { ok: true, value: names, bytes: Buffer.byteLength(names, "utf8") };
    }
    if (step.op === "search_text") {
      const needle = vals[0] ?? "";
      if (!needle) return { ok: false };
      const baseRel = vals[1] && typeof vals[1] === "string" ? vals[1] : ".";
      const baseDir = contained(baseRel, false);
      if (!baseDir) return { ok: false };
      const found = [];
      const walk = (dir, depth) => {
        if (found.length >= maxFiles || depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries.slice(0, maxFiles)) {
          if (found.length >= maxFiles) break;
          if (ent.isSymbolicLink() || ent.name === ".git" || ent.name === "node_modules") continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full, depth + 1);
          else if (ent.isFile()) {
            try {
              const st = fs.statSync(full);
              if (st.size > maxBytes) continue;
              const text = fs.readFileSync(full, "utf8");
              if (text.includes(needle)) found.push(path.relative(root, full).replace(/\\/g, "/"));
            } catch { /* skip unreadable */ }
          }
        }
      };
      walk(baseDir, 0);
      const value = found.join("\n");
      return { ok: true, value, bytes: Buffer.byteLength(value, "utf8") };
    }
    return { ok: false };
  };
}

function computeSaving(baseline, routine, priceTable) {
  const bi = nonNeg(baseline?.inputTokens), ri = nonNeg(routine?.inputTokens);
  const bo = nonNeg(baseline?.outputTokens), ro = nonNeg(routine?.outputTokens);
  const cost = (u) => {
    if (!priceTable || !u) return null;
    const i = nonNeg(u.inputTokens), o = nonNeg(u.outputTokens), pi = nonNeg(priceTable.inputPerMillion), po = nonNeg(priceTable.outputPerMillion);
    if (i === null || o === null || pi === null || po === null) return null;
    const cr = nonNeg(u.cacheReadTokens ?? 0) ?? 0, pc = nonNeg(priceTable.cacheReadPerMillion ?? 0) ?? 0;
    return (i * pi + o * po + cr * pc) / 1e6;
  };
  const bc = cost(baseline), rc = cost(routine);
  const saved = bc !== null && rc !== null ? bc - rc : null;
  const tasks = Math.max(0, Math.min(Math.floor(baseline?.verifiedTasks ?? 0), Math.floor(routine?.verifiedTasks ?? 0)));
  return {
    schema: "tokonom.v7Saving.v1",
    scopeTokens: { baseline: bi, routine: ri, saved: bi !== null && ri !== null ? bi - ri : null },
    outputTokens: { baseline: bo, routine: ro, saved: bo !== null && ro !== null ? bo - ro : null },
    costUsd: { baseline: bc, routine: rc, savedPerTask: saved !== null && tasks > 0 ? saved / tasks : null },
    invoiceStatus: bc !== null && rc !== null ? "KNOWN_PRICE_TABLE_ESTIMATE" : "UNKNOWN",
    verifiedTasks: tasks,
    percentagesSummed: false,
  };
}
function breakEven(input = {}) {
  const cost = nonNeg(input.maintenanceCostUsd), per = input.savingPerTaskUsd;
  if (cost === null) return { breakEvenTasks: null, code: "UNKNOWN", reason: "maintenance_cost_unknown" };
  if (typeof per !== "number" || !Number.isFinite(per)) return { breakEvenTasks: null, code: "UNKNOWN", reason: "saving_unknown" };
  if (per <= 0) return { breakEvenTasks: null, code: "UNKNOWN", reason: "no_positive_saving" };
  return { breakEvenTasks: Math.ceil(cost / per), code: "KNOWN", reason: "computed_from_verified_unit_costs" };
}

// ---------------- TokenEconomizer port ----------------
function effectiveTokens(usage) {
  const i = nonNeg(usage?.inputTokens), o = nonNeg(usage?.outputTokens);
  if (i === null || o === null) return null;
  return i + (nonNeg(usage?.cacheReadTokens ?? 0) ?? 0) * 0.1 + (nonNeg(usage?.cacheWriteTokens ?? 0) ?? 0) * 1.25 + o * 6.0;
}
function observeTask(t) {
  const usage = t?.usage && typeof t.usage === "object" ? t.usage : null;
  const invoiceOk = t?.invoice && t.invoice.verified === true && nonNeg(t.invoice.usd) !== null;
  const usd = invoiceOk ? t.invoice.usd : null;
  return {
    schema: "tokonom.v7Observation.v1", taskId: String(t?.taskId ?? "task"), executionClass: t?.executionClass === "real_provider" || t?.executionClass === "simulation" ? t.executionClass : "real_local",
    success: t?.success === true, durationMs: nonNeg(t?.durationMs), modelTurns: Math.max(0, Math.floor(t?.modelTurns ?? 0)), toolTurns: Math.max(0, Math.floor(t?.toolTurns ?? 0)),
    cacheHits: Math.max(0, Math.floor(t?.cacheHits ?? 0)), cacheMisses: Math.max(0, Math.floor(t?.cacheMisses ?? 0)), inputTokens: nonNeg(usage?.inputTokens), outputTokens: nonNeg(usage?.outputTokens),
    effectiveTokens: usage ? effectiveTokens({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens }) : null,
    errors: Math.max(0, Math.floor(t?.errors ?? 0)), verifiableInvoiceUsd: usd, costKnown: usd !== null, costPerSuccessfulTaskUsd: usd !== null && t.success === true ? usd : null,
    invoiceStatus: usd !== null ? "VERIFIED" : "UNKNOWN", rawContentStored: false,
  };
}
function percentile(values, p) { const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b); if (!v.length) return null; return v[Math.max(0, Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1))]; }
function summarizeTasks(records) {
  const n = records.length;
  if (n === 0) return { schema: "tokonom.v7Accounting.v1", n: 0, successCount: 0, errors: 0, invoiceTotalUsd: null, costPerSuccessfulTaskUsd: null, durationMedianMs: null, durationP95Ms: null, invoiceStatus: "UNKNOWN", executionClass: "real_local", percentagesSummed: false };
  const cls = new Set(records.map((r) => r.executionClass));
  if (cls.size > 1) throw new Error("cannot mix execution classes");
  const known = records.filter((r) => r.costKnown);
  const allKnown = known.length === n;
  const total = known.length ? known.reduce((s, r) => s + (r.verifiableInvoiceUsd ?? 0), 0) : null;
  const success = records.filter((r) => r.success).length;
  const durations = records.map((r) => r.durationMs).filter((x) => x !== null);
  return {
    schema: "tokonom.v7Accounting.v1", n, successCount: success, errors: records.reduce((s, r) => s + r.errors, 0),
    invoiceTotalUsd: total, costPerSuccessfulTaskUsd: allKnown && total !== null && success > 0 ? total / success : null,
    durationMedianMs: durations.length ? percentile(durations, 50) : null, durationP95Ms: percentile(durations, 95),
    invoiceStatus: allKnown ? "VERIFIED" : known.length ? "PARTIAL" : "UNKNOWN", executionClass: Array.from(cls)[0], percentagesSummed: false,
  };
}
const PROTECTED_TOOLS = new Set(["cancel", "status", "rollback", "task_cancel", "task_status", "rollback_change", "revert"]);
function loopGuard(events, opts = {}) {
  const threshold = Math.max(2, Math.floor(opts.repeatThreshold ?? 3));
  let progressCount = 0, lastRevision = null, lastWait = null, waitStreak = 0, failureSig = null, failureStreak = 0, noProgress = 0, loopCount = 0, protectedTool = false, pending = null;
  const seenDigests = new Set();
  for (const ev of Array.isArray(events) ? events : []) {
    const tool = String(ev?.tool ?? "").toLowerCase();
    if (!ev || ev.kind === "cancel" || ev.kind === "status" || ev.kind === "rollback" || PROTECTED_TOOLS.has(tool)) { protectedTool = true; waitStreak = 0; failureStreak = 0; noProgress = 0; pending = null; continue; }
    const rev = typeof ev.revision === "number" && Number.isFinite(ev.revision) ? ev.revision : null;
    const tokens = typeof ev.producedTokens === "number" && ev.producedTokens > 0 ? ev.producedTokens : 0;
    const digest = typeof ev.resultDigest === "string" && ev.resultDigest ? ev.resultDigest : null;
    const newResult = digest !== null && !seenDigests.has(digest);
    if (digest) seenDigests.add(digest);
    const revChanged = rev !== null && rev !== lastRevision;
    if (rev !== null) lastRevision = rev;
    if (tokens > 0 || newResult || revChanged) { progressCount += 1; waitStreak = 0; failureStreak = 0; noProgress = 0; pending = null; continue; }
    if (ev.kind === "failure") {
      const sig = String(ev.signature ?? "failure");
      failureStreak = failureSig === sig ? failureStreak + 1 : 1; failureSig = sig; noProgress += 1;
      if (failureStreak >= threshold) { loopCount += 1; pending = { action: "pause", reason: "repeated_failure_no_progress", nudge: "same_failure_no_progress" }; }
    } else if (ev.kind === "wait" || ev.kind === "poll") {
      const sig = String(ev.signature ?? `${ev.kind}:${rev ?? "unknown"}`);
      waitStreak = lastWait === sig ? waitStreak + 1 : 1; lastWait = sig; noProgress += 1;
      if (waitStreak >= threshold) { loopCount += 1; pending = { action: "pause", reason: "repeated_wait_no_progress", nudge: "repeated_wait_no_progress" }; }
    } else {
      noProgress += 1;
      if (noProgress >= threshold + 1 && !pending) pending = { action: "warn", reason: "no_progress_warning", nudge: "replan_before_more_turns" };
    }
  }
  if (pending) return { schema: "tokonom.v7LoopGuard.v1", action: pending.action, reason: pending.reason, progressCount, noProgressStreak: noProgress, loopCount, protectedTool, paidJudgeCalls: 0, nudge: pending.nudge };
  return { schema: "tokonom.v7LoopGuard.v1", action: "continue", reason: progressCount > 0 ? "progress_evidence_present" : "insufficient_turns", progressCount, noProgressStreak: noProgress, loopCount, protectedTool, paidJudgeCalls: 0 };
}
function pruneTools(catalog, task) {
  const needed = new Set((task?.neededTags ?? []).map((t) => String(t).toLowerCase()));
  if (task?.taskKind === "web") needed.add("web");
  if (task?.taskKind === "code" || task?.taskKind === "local_verified") needed.add("code");
  const hints = String(task?.hints ?? "").toLowerCase();
  const kept = [], pruned = []; let saved = 0;
  for (const tool of Array.isArray(catalog) ? catalog : []) {
    if (!tool || typeof tool.name !== "string") continue;
    const low = tool.name.toLowerCase(), tags = Array.isArray(tool.tags) ? tool.tags.map((t) => String(t).toLowerCase()) : [];
    const protectedTool = tool.protected === true || tool.required === true || PROTECTED_TOOLS.has(low);
    const mentioned = hints.includes(low) || tags.some((t) => hints.includes(t));
    const recent = typeof tool.lastUsedTurn === "number" && typeof task?.currentTurn === "number" && task.currentTurn - tool.lastUsedTurn <= 2;
    if (protectedTool || mentioned || recent || tags.some((t) => needed.has(t)) || task?.taskKind === "unknown") kept.push(tool.name);
    else { pruned.push(tool.name); saved += Math.max(0, Math.floor(tool.tokens ?? 0)); }
  }
  return { schema: "tokonom.v7ToolPrune.v1", kept, pruned, restorable: [...pruned], savedSchemaTokens: saved, providerCalls: 0 };
}
function restoreTools(prunedCatalog, currentKept, req = {}) {
  const want = new Set((req.requiredTools ?? []).map((x) => String(x).toLowerCase()));
  const hints = String(req.hints ?? "").toLowerCase();
  const restored = [];
  for (const tool of Array.isArray(prunedCatalog) ? prunedCatalog : []) {
    if (!tool || typeof tool.name !== "string") continue;
    const low = tool.name.toLowerCase(), tags = Array.isArray(tool.tags) ? tool.tags.map((t) => String(t).toLowerCase()) : [];
    if (want.has(low) || (hints && hints.includes(low))) restored.push(tool.name);
  }
  const keep = Array.from(new Set([...(Array.isArray(currentKept) ? currentKept : []), ...restored]));
  return { schema: "tokonom.v7ToolPrune.v1", kept: keep, pruned: (prunedCatalog || []).filter((t) => !restored.includes(t.name)).map((t) => t.name), restorable: restored, restored, savedSchemaTokens: 0, providerCalls: 0 };
}
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "max"];
function suggestEffort(input = {}) {
  const supported = Array.isArray(input.model?.supportedEfforts) ? input.model.supportedEfforts.map((x) => String(x).toLowerCase()) : null;
  if (!supported || supported.length === 0) return { schema: "tokonom.v7Effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "effort_unsupported", providerCalls: 0 };
  if (input.risk !== "low" || input.verified !== true || input.evidenceStrong !== true || input.complexity !== "simple") return { schema: "tokonom.v7Effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "keep_trusted_policy", providerCalls: 0 };
  const base = String(input.trustedPolicyEffort ?? input.model.currentEffort ?? "").toLowerCase();
  const lower = supported.filter((e) => EFFORT_ORDER.includes(e) && EFFORT_ORDER.indexOf(e) <= EFFORT_ORDER.indexOf("medium")).sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const lowest = lower[0] ?? null;
  if (!lowest) return { schema: "tokonom.v7Effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "no_lower_supported", providerCalls: 0 };
  if (base && EFFORT_ORDER.indexOf(lowest) >= EFFORT_ORDER.indexOf(base)) return { schema: "tokonom.v7Effort.v1", effort: base, sendEffort: true, changed: false, keptTrustedPolicy: false, reason: "already_low", providerCalls: 0 };
  return { schema: "tokonom.v7Effort.v1", effort: lowest, sendEffort: true, changed: true, keptTrustedPolicy: false, reason: "simple_verified_low_risk", providerCalls: 0 };
}
function resolveGoQuota(src) {
  const unknown = { schema: "tokonom.v7GoQuota.v1", known: false, remaining: null, resetAt: null, unlimited: false, zeroCost: false, source: "unverified", reason: "quota_unknown_not_zero_or_unlimited" };
  if (!src || typeof src !== "object") return unknown;
  if (!["provider_api", "provider_response_headers", "provider_go_endpoint"].includes(src.source)) return { ...unknown, source: String(src.source ?? "unverified").slice(0, 40) };
  const remaining = nonNeg(src.remaining);
  if (remaining === null) return { ...unknown, source: src.source };
  let resetAt = null;
  if (typeof src.resetAt === "number" && Number.isFinite(src.resetAt) && src.resetAt > 0) resetAt = Math.floor(src.resetAt);
  else if (typeof src.resetAt === "string" && src.resetAt) { const p = Date.parse(src.resetAt); if (Number.isFinite(p) && p > 0) resetAt = Math.floor(p); }
  return { schema: "tokonom.v7GoQuota.v1", known: true, remaining, resetAt, unlimited: src.unlimited === true, zeroCost: false, source: src.source, reason: "verified_provider_quota" };
}
function handle429(input = {}) {
  let resetAt = null, source = "unknown";
  if (input.status === 429 && typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0) { resetAt = Math.floor(input.now + input.retryAfterMs); source = "header_ms"; }
  if (resetAt === null && typeof input.retryAfterHeader === "string" && input.retryAfterHeader.trim()) {
    const raw = input.retryAfterHeader.trim();
    if (/^\d+(\.\d+)?$/.test(raw)) { const s = Number(raw); if (Number.isFinite(s) && s >= 0) { resetAt = Math.floor(input.now + s * 1000); source = "header_seconds"; } }
    else { const at = Date.parse(raw); if (Number.isFinite(at) && at > 0) { resetAt = Math.floor(at); source = "header_http_date"; } }
  }
  if (resetAt === null && input.verifiedQuota?.known === true && typeof input.verifiedQuota.resetAt === "number" && input.verifiedQuota.resetAt > 0) { resetAt = input.verifiedQuota.resetAt; source = "verified_quota_reset"; }
  if (resetAt !== null && resetAt < input.now) { resetAt = null; source = "unknown"; }
  const alt = Array.isArray(input.alternatives) ? input.alternatives : [];
  const eligible = alt.filter((a) => a && a.eligible === true).map((a) => ({ id: String(a.id), eligible: true }));
  return {
    schema: "tokonom.v7Quota429.v1", action: eligible.length ? "wait_or_advance" : "wait", resetKnown: resetAt !== null, nextEligibleAt: resetAt,
    waitMs: resetAt !== null ? Math.max(0, resetAt - input.now) : null, retryAfterSource: source, reason: resetAt !== null ? "reset_known" : "reset_unknown_no_invented_time",
    eligibleAlternatives: eligible, blockedAlternatives: alt.filter((a) => a.eligible !== true).map((a) => ({ id: String(a.id), reason: String(a.reason ?? "ineligible") })),
    unknownQuotaTreatedAsUnlimited: false, unknownQuotaTreatedAsZeroCost: false, paidFallback: false, extraCalls: 0, budgetDoubleConsumed: false,
  };
}
class BudgetMeter {
  constructor(cap) { if (!Number.isFinite(cap) || cap < 0) throw new Error("invalid cap"); this.cap = cap; this.entries = new Map(); }
  consumed() { let s = 0; for (const e of this.entries.values()) if (e.status === "committed") s += e.consumedUnits; return s; }
  reserve(id, units) {
    if (!id || !Number.isFinite(units) || units < 0) return { ok: false, code: "INVALID_RESERVATION" };
    const e = this.entries.get(id); if (e) return { ok: e.status === "reserved", duplicate: true, code: e.status === "reserved" ? "ALREADY_RESERVED" : "ALREADY_SETTLED" };
    if (this.consumed() + units > this.cap) return { ok: false, code: "BUDGET_EXCEEDED" };
    this.entries.set(id, { id, estimatedUnits: units, consumedUnits: 0, status: "reserved" }); return { ok: true };
  }
  commit(id, actual) {
    const e = this.entries.get(id); if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 };
    if (e.status === "committed") return { ok: true, duplicate: true, code: "ALREADY_COMMITTED", consumedUsd: e.consumedUnits };
    if (e.status !== "reserved") return { ok: false, code: `CANNOT_COMMIT_${e.status.toUpperCase()}`, consumedUsd: 0 };
    const a = actual === undefined ? e.estimatedUnits : actual;
    if (!Number.isFinite(a) || a < 0) return { ok: false, code: "INVALID_ACTUAL", consumedUsd: 0 };
    if (this.consumed() + a > this.cap) return { ok: false, code: "BUDGET_EXCEEDED", consumedUsd: 0 };
    e.consumedUnits = a; e.status = "committed"; return { ok: true, consumedUsd: a };
  }
  fail(id) {
    const e = this.entries.get(id); if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 };
    if (e.status === "failed") return { ok: true, code: "ALREADY_FAILED", consumedUsd: 0 };
    if (e.status === "committed") return { ok: false, code: "ALREADY_COMMITTED", consumedUsd: 0 };
    e.status = "failed"; e.consumedUnits = 0; return { ok: true, consumedUsd: 0 };
  }
  markUncertain(id) { const e = this.entries.get(id); if (!e) return { ok: false, code: "NOT_RESERVED", reconcileRequired: false }; if (e.status === "reserved") { e.status = "uncertain"; return { ok: true, reconcileRequired: true }; } return { ok: e.status === "uncertain", code: `STATE_${e.status.toUpperCase()}`, reconcileRequired: e.status === "uncertain" }; }
  reconcile(id, outcome, actual) { const e = this.entries.get(id); if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 }; if (e.status !== "uncertain") return { ok: false, code: "NOT_UNCERTAIN", consumedUsd: e.consumedUnits }; e.status = "reserved"; return outcome === "fail" ? this.fail(id) : this.commit(id, actual); }
  snapshot() { return { cap: this.cap, consumedUsd: this.consumed(), entries: Array.from(this.entries.values()).map((e) => ({ id: e.id, status: e.status, estimatedUnits: e.estimatedUnits, consumedUnits: e.consumedUnits })) }; }
}
function decisionReason(mode, decision, reason) {
  const s = (x) => String(x ?? "").toLowerCase().replace(/[^a-z0-9_.:-]/g, "_").slice(0, 48);
  return `v7:${s(mode)}:${s(decision)}:${s(reason)}`;
}

module.exports = {
  RUN, CONTRACT_VERSION, MODES, DECISIONS, APPROVED_OPS, PATTERN_OPS,
  resolveMode, makeNotification, parseNotification, evaluateLocal, decisionReason,
  redactValue, normalizeTrace, normalizeEvent, fingerprintEvent, fingerprintTrace,
  minePatterns, compilePlan, verifyPatterns, RoutineRegistry, replayApproved, createSafeLocalExecutor,
  computeSaving, breakEven,
  effectiveTokens, observeTask, summarizeTasks, percentile, loopGuard, pruneTools, restoreTools,
  suggestEffort, resolveGoQuota, handle429, BudgetMeter,
};
