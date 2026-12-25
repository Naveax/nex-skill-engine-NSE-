"use strict";
/**
 * TV8-R-1225 Tokonom V8 policy/contract module (CommonJS, zero network/model/IO side effects).
 * Dependency-free JS port of Tokonom V8 input core/policy.mjs (five functions preserving language
 * and data contracts) plus advisory V8 notification/local trust evaluation. The deployment never
 * imports the temporary V8 package folder.
 *
 * Policy: notification fields are advisory only; default/unknown mode off; shadow records only;
 * active isolated-test only; unknown identity/permission/ACL/revision holds; no raw content,
 * provider/paid call, Batch API or authority grant.
 */
const RUN = "TV8-1225";
const CONTRACT_VERSION = "8.0";
const HANDSHAKE_SCHEMA = "tv8.router_nex_handshake.v1";
const MODES = Object.freeze(["off", "shadow", "active"]);
const ACTIONS = Object.freeze(["keep", "propose-new", "local", "defer", "route", "hold"]);
const METERS = Object.freeze(["observed", "blocked", "unknown"]);
const REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const nat = (n) => Number.isSafeInteger(n) && n >= 0;
const money = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const unknown = () => ({ state: "unknown", recheckAt: null });

function goUsage(body, sampled, now) {
  if (![now, sampled].every(nat) || now < sampled || now - sampled > 60000) return unknown();
  let maxUse = 0, lastBlock = 0;
  for (const name of ["rolling", "weekly", "monthly"]) {
    const m = body && body.usage ? body.usage[name] : null;
    if (!m || !["ok", "rate-limited"].includes(m.status) || !nat(m.percent) || m.percent > 100 ||
      typeof m.resetsAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(m.resetsAt)) return unknown();
    const end = Date.parse(m.resetsAt);
    if (!Number.isFinite(end) || end <= now || new Date(end).toISOString() !== m.resetsAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) return unknown();
    maxUse = Math.max(maxUse, m.percent);
    if (m.status === "rate-limited" || m.percent === 100) lastBlock = Math.max(lastBlock, end);
  }
  return { state: lastBlock ? "blocked" : "observed", maxUse, recheckAt: lastBlock || null };
}

function sessionPlan(s) {
  if (!s || s.authorized !== true) return "hold";
  if (s.boundary !== true || s.idle !== true || s.complete !== true || s.recoverable !== true ||
    s.revisionVerified !== true || s.unsettled !== false || s.qualityVerified !== true) return "keep";
  const { history, capsule, turns, hit, miss, overhead, coldProbability: p } = s;
  if (![history, capsule, turns].every(nat) || turns < 1 || !capsule || capsule > 30000 || capsule >= history ||
    ![hit, miss, overhead, p].every(money) || !miss || hit > miss || p > 1) return "keep";
  const keep = history * (turns * hit + p * (miss - hit));
  const fresh = capsule * (miss + (turns - 1) * hit) + overhead;
  return Number.isFinite(keep) && Number.isFinite(fresh) && fresh < 0.85 * keep ? "propose-new" : "keep";
}

function deferUntil(s) {
  if (!s || s.provider !== "deepseek-direct" || s.flexible !== true || s.tariffVerified !== true ||
    s.chinaHoliday !== false || ![s.now, s.deadline, s.duration, s.maxWait].every(nat) ||
    !s.duration || !money(s.costNow) || !money(s.costLater) || s.costLater >= s.costNow) return null;
  const d = new Date(s.now);
  if (!Number.isFinite(d.getTime()) || [0, 6].includes(d.getUTCDay())) return null;
  const h = d.getUTCHours();
  const end = h >= 1 && h < 4 ? 4 : h >= 6 && h < 10 ? 10 : 0;
  if (!end) return null;
  const next = d.setUTCHours(end, 0, 0, 0);
  if (next - s.now > s.maxWait || next + s.duration > s.deadline || (end === 4 && s.duration > 7200000)) return null;
  return next;
}

const ALLOW = new Set(["symbol", "readSpan", "callers", "diagnostics", "testImpact", "diffSummary", "resultDigest"]);
function bundle(ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 32) return null;
  const seen = new Set(), levels = new Map(), groups = [];
  let units = 0;
  for (const op of ops) {
    if (!op || !nat(op.id) || seen.has(op.id) || !ALLOW.has(op.kind) || op.authorized !== true ||
      op.snapshotVerified !== true || !nat(op.units) || !op.units || (units += op.units) > 16000 ||
      !Array.isArray(op.after) || op.after.length > 32) return null;
    let level = 0;
    for (const dep of op.after) {
      if (!seen.has(dep)) return null;
      level = Math.max(level, levels.get(dep) + 1);
    }
    while ((groups[level] && groups[level].length || 0) >= 4) level++;
    seen.add(op.id); levels.set(op.id, level); (groups[level] || (groups[level] = [])).push(op.id);
  }
  return groups;
}

function comparePairs(rows) {
  if (!Array.isArray(rows) || !rows.length) return { state: "unknown" };
  const seen = new Set();
  let a = 0, b = 0, wa = 0, wb = 0, loss = false;
  for (const r of rows) {
    if (!r || typeof r.id !== "string" || !r.id.trim() || seen.has(r.id) || r.matched !== true ||
      r.settled !== true || ![r.a, r.b].every(nat) || typeof r.passA !== "boolean" ||
      typeof r.passB !== "boolean" || typeof r.safe !== "boolean") return { state: "unknown" };
    seen.add(r.id); a += r.a; b += r.b; wa += Number(r.passA); wb += Number(r.passB);
    if (!r.safe || (r.passA && !r.passB)) loss = true;
  }
  if (loss) return { state: "rollback" };
  if (!wa || !wb || !a || !nat(a) || !nat(b)) return { state: "unknown" };
  return { state: b / wb > a / wa ? "rollback" : "review", n: rows.length, perWinA: a / wa, perWinB: b / wb, change: 1 - (b / wb) / (a / wa) };
}

function applyPolicyRequest(body) {
  const b = body && typeof body === "object" ? body : {};
  const fn = String(b.fn || b.function || "");
  if (fn === "goUsage") return { ok: true, fn, result: goUsage(b.body, b.sampled, b.now) };
  if (fn === "sessionPlan") return { ok: true, fn, result: sessionPlan(b.input || b) };
  if (fn === "deferUntil") return { ok: true, fn, result: deferUntil(b.input || b) };
  if (fn === "bundle") return { ok: true, fn, result: bundle(b.ops) };
  if (fn === "comparePairs") return { ok: true, fn, result: comparePairs(b.rows) };
  return { ok: false, fn, code: "unknown_policy_function" };
}

function resolveMode(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const env = src.env && typeof src.env === "object" ? src.env : process.env;
  const raw = src.mode ?? env.MODEL_ROUTER_V8_MODE ?? env.NEX_AP_V8_MODE;
  let mode = raw === "shadow" || raw === "active" || raw === "off" ? raw : "off";
  if (mode === "active" && !(src.isolatedTest === true || env.MODEL_ROUTER_V8_ISOLATED_TEST === "1" || env.NEX_AP_V8_ISOLATED_TEST === "1")) mode = "off";
  return mode;
}

function makeNotification(input = {}) {
  return {
    v: 8, run: RUN, mode: MODES.includes(input.mode) ? input.mode : "off",
    action: ACTIONS.includes(input.action) ? input.action : "keep",
    reason: typeof input.reason === "string" && REASON_RE.test(input.reason.trim().toLowerCase()) ? input.reason.trim().toLowerCase() : "incomplete",
    meter: METERS.includes(input.meter) ? input.meter : "unknown",
    recheckAt: typeof input.recheckAt === "number" && Number.isSafeInteger(input.recheckAt) && input.recheckAt >= 0 ? input.recheckAt : null,
  };
}

function parseNotification(raw) {
  const ignored = (kind, detail) => ({ kind, ignored: true, authoritative: false, notification: null, detail });
  if (raw === undefined || raw === null) return { kind: "absent", ignored: true, authoritative: false, notification: null, detail: "no_v8_field" };
  if (typeof raw !== "object" || Array.isArray(raw)) return ignored("malformed", "v8_payload_not_object");
  if (typeof raw.v !== "number" || !Number.isInteger(raw.v)) return ignored("malformed", "v8_version_not_integer");
  if (raw.v < 8) return ignored("legacy_version", `legacy_version_${raw.v}`);
  if (raw.v !== 8) return ignored("unknown_version", `unknown_version_${raw.v}`);
  if (raw.run !== RUN) return ignored("unknown_run", "run_label_mismatch");
  if (!MODES.includes(raw.mode)) return ignored("unknown_mode", "mode_not_allowed");
  if (!ACTIONS.includes(raw.action)) return ignored("unknown_action", "action_not_allowed");
  if (!METERS.includes(raw.meter)) return ignored("unknown_meter", "meter_not_allowed");
  if (typeof raw.reason !== "string" || !REASON_RE.test(raw.reason)) return ignored("malformed", "reason_not_safe_code");
  if (raw.recheckAt !== null && !(typeof raw.recheckAt === "number" && Number.isSafeInteger(raw.recheckAt) && raw.recheckAt >= 0)) return ignored("malformed", "recheck_at_not_epoch_ms_or_null");
  return {
    kind: "valid", ignored: false, authoritative: false, detail: "valid_advisory_only",
    notification: { v: 8, run: RUN, mode: raw.mode, action: raw.action, reason: raw.reason, meter: raw.meter, recheckAt: raw.recheckAt },
  };
}

function evaluateLocal(ctx, opts = {}) {
  const mode = resolveMode(opts);
  const base = { schema: "tokonom.v8Decision.v1", run: RUN, contractVersion: CONTRACT_VERSION, mode, extraProviderCalls: 0, extraReservations: 0, paymentAuthorized: false, incoming: parseNotification(opts.incoming) };
  if (mode === "off") return { ...base, applies: false, enforced: false, action: "keep", reason: "v8_mode_off", allowV7: true, allowV6C: true, stop: false, meter: "unknown", recheckAt: null, notification: null };
  const c = ctx && typeof ctx === "object" ? ctx : null;
  let fail = null;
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
  else if (c.revision.clean !== true) fail = "dirty_worktree";
  else if (c.offline === true && c.trustedLocalOwnership !== true) fail = "offline_unverified_ownership";
  if (fail) {
    const active = mode === "active";
    return { ...base, applies: true, enforced: active, action: "hold", reason: fail, allowV7: !active, allowV6C: !active, stop: active, meter: "unknown", recheckAt: null, notification: makeNotification({ mode, action: "hold", reason: fail, meter: "unknown", recheckAt: null }) };
  }
  let action = "keep", reason = "incomplete", meter = "unknown", recheckAt = null;
  const q = c.quota && typeof c.quota === "object" ? c.quota : null;
  if (q && (q.meter === "observed" || q.meter === "blocked")) meter = q.meter;
  if (meter === "blocked") {
    if (typeof q.recheckAt === "number" && Number.isFinite(q.recheckAt) && q.recheckAt > Number(opts.now ?? 0)) { recheckAt = q.recheckAt; action = "keep"; reason = "quota_blocked_recheck_local"; }
    else { action = "hold"; reason = "quota_blocked_unknown_reset"; }
  } else {
    const sd = c.localEvidence && c.localEvidence.sessionDecision ? c.localEvidence.sessionDecision : null;
    if (sd && sd.action === "hold") { action = "hold"; reason = sd.reason || "session_hold"; }
    else if (sd && sd.action === "propose-new" && c.boundary && c.boundary.complete === true && c.boundary.idle === true && c.boundary.recoverable === true && c.boundary.queueEmpty === true && Array.isArray(c.boundary.pendingTools) && c.boundary.pendingTools.length === 0 && c.boundary.unsettled === false) { action = "propose-new"; reason = sd.reason || "session_cost_favorable"; }
    else if (c.localReadOnly === true && c.evidence && c.evidence.sufficient === true) { action = "local"; reason = "local_evidence_verified"; }
    else { action = "keep"; reason = sd && sd.reason ? sd.reason : "incomplete"; }
  }
  return { ...base, applies: true, enforced: mode === "active", action, reason, allowV7: true, allowV6C: true, stop: false, meter, recheckAt, notification: makeNotification({ mode, action, reason, meter, recheckAt }) };
}

module.exports = {
  RUN, CONTRACT_VERSION, HANDSHAKE_SCHEMA, MODES, ACTIONS, METERS,
  goUsage, sessionPlan, deferUntil, bundle, comparePairs, applyPolicyRequest,
  resolveMode, makeNotification, parseNotification, evaluateLocal,
};
