"use strict";
/**
 * TV9-R-1225 Tokonom V9 policy/contract module (CommonJS, zero network/model/IO side effects).
 * Dependency-free JS port of the V9 input core/policy.mjs (generate/results/nextStep/budget
 * preserving language and data contracts) plus advisory V9 notification/local trust evaluation.
 * The deployment never imports the temporary V9 package folder; runtime needs no temp-package access.
 *
 * Policy: notification fields are advisory only; default/invalid mode off; shadow records only;
 * active only in isolated tests; unknown identity/permission/uncertain side effect holds;
 * regression returns to preserved V8; missing price authorizes no new paid work. No raw content,
 * provider/paid call, reservation, Batch API or authority grant.
 */
const crypto = require("node:crypto");
const RUN = "TV9-1225";
const CONTRACT_VERSION = "9.0";
const HANDSHAKE_SCHEMA = "tv9.router_nex_handshake.v1";
const MODES = Object.freeze(["off", "shadow", "active"]);
const ACTIONS = Object.freeze(["baseline", "local", "review", "hold", "replan", "stop-optional", "rollback-v8"]);
const nat = (n) => Number.isSafeInteger(n) && n >= 0;
const ident = (s) => typeof s === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s);
const bounded = (a, n) => Array.isArray(a) && a.length > 0 && a.length <= n;
const ensure = (b) => { if (!b) throw new TypeError("TV9 invalid input"); };
const digest = (s) => crypto.createHash("sha256").update(s).digest("hex");

function generate(spec) {
  ensure(bounded(spec, 128));
  const ids = new Set(), paths = new Set(), ops = [];
  for (const row of spec) {
    ensure(row && Object.keys(row).length === 3);
    const { id, method, path } = row;
    ensure(ident(id) && !ids.has(id) && ["GET", "HEAD"].includes(method));
    ensure(typeof path === "string" && path.length <= 200 && /^([/][a-z0-9_-]+)+$/.test(path));
    ensure(!paths.has(method + " " + path));
    ids.add(id); paths.add(method + " " + path); ops.push({ id, method, path });
  }
  ops.sort((a, b) => (a.id < b.id ? -1 : 1));
  const manifest = JSON.stringify(ops);
  const client = "const ops = " + manifest + "\n" +
    'export function describe(id){ const op=ops.find(x=>x.id===id); if(!op) throw Error("unknown operation"); return {...op} }\n';
  const docs = ["| İşlem | Yöntem | Yol |", "|---|---|---|", ...ops.map((r) => "| " + r.id + " | " + r.method + " | " + r.path + " |")].join("\n") + "\n";
  // Test inputs only. An independent fixture or trusted handler must supply the oracle.
  const cases = ops.flatMap(({ id }) => ["allowed", "denied", "invalid"].map((kind) => ({ id, kind })));
  return { fingerprint: digest("tv9/v1 " + manifest), client, docs, cases };
}

function results(required, records, source) {
  ensure(bounded(required, 512) && bounded(records, 512) && ident(source));
  const want = new Set(required);
  ensure(want.size === required.length && Array.from(want).every(ident));
  const totals = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
  for (const r of records) {
    ensure(r && r.source === source && want.delete(r.id) && Object.hasOwn(totals, r.status) && typeof r.status === "string");
    totals[r.status] += 1;
  }
  totals.NOT_RUN += want.size;
  const accepted = totals.PASS === required.length;
  return { accepted, totals, markdown: Object.entries(totals).map(([s, n]) => "- " + s + " " + n).join("\n") + "\n" };
}

function nextStep(s) {
  if (s?.authorized !== true || s?.settled !== true) return "hold";
  if (s.regression === true) return "rollback-v8";
  if (s.accepted === true && s.independent === true && s.current === true &&
    s.openItems === 0 && s.delivered === true && s.regression === false) return "stop-optional";
  if (!nat(s.failures) || !nat(s.maxFailures) || s.failures >= s.maxFailures) return "hold";
  if (s.progress === false && s.repeated === true) return "replan";
  return "baseline";
}

function budget(s) {
  const keys = ["remaining", "inputCost", "reserve", "fixedLocal", "modelCost", "perToken", "minOut", "maxOut"];
  if (!s || !keys.every((k) => nat(s[k])) || !s.perToken || !s.minOut || s.maxOut < s.minOut) return { action: "unknown" };
  const spend = s.remaining - s.reserve;
  if (s.verifiedTemplate === true && s.fixedLocal < s.modelCost && s.fixedLocal <= spend) return { action: "local" };
  const cap = Math.min(s.maxOut, Math.floor((spend - s.inputCost) / s.perToken));
  return cap < s.minOut ? { action: "hold" } : { action: "review", cap };
}

function resolveMode(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const env = src.env && typeof src.env === "object" ? src.env : process.env;
  const raw = String(src.mode ?? env.MODEL_ROUTER_V9_MODE ?? env.NEX_AP_V9_MODE ?? "off").trim().toLowerCase();
  let mode = MODES.includes(raw) ? raw : "off";
  const isolated = src.isolatedTest === true || env.MODEL_ROUTER_V9_ISOLATED_TEST === "1" || env.NEX_AP_V9_ISOLATED_TEST === "1";
  if (mode === "active" && !isolated) mode = "off";
  return mode;
}

function makeNotification(input = {}) {
  const i = input && typeof input === "object" ? input : {};
  const mode = MODES.includes(i.mode) ? i.mode : "off";
  const action = ACTIONS.includes(i.action) ? i.action : "baseline";
  const reason = typeof i.reason === "string" && i.reason.trim() ? i.reason.trim().slice(0, 120) : "missing_evidence";
  const cap = nat(i.cap) ? i.cap : null;
  return Object.freeze({ v: 9, run: RUN, mode, action, reason, cap });
}

function parseNotification(raw) {
  const ignored = (kind, detail) => ({ kind, ignored: true, authoritative: false, notification: null, detail });
  if (raw === undefined || raw === null) return ignored("absent", "no_v9_field");
  if (typeof raw !== "object" || Array.isArray(raw)) return ignored("malformed", "v9_payload_not_object");
  const val = raw.v === undefined && raw.mode === undefined && raw.v9 && typeof raw.v9 === "object" && !Array.isArray(raw.v9) ? raw.v9 : raw;
  if (typeof val.v !== "number" || !Number.isInteger(val.v)) return ignored("malformed", "v9_version_not_integer");
  if (val.v === 7 || val.v === 8) return ignored("legacy_version", `legacy_version_${val.v}`);
  if (val.v !== 9) return ignored("unknown_version", `unknown_version_${val.v}`);
  if (val.run !== RUN) return ignored("unknown_run", "run_label_mismatch");
  if (val.mode !== undefined && !MODES.includes(val.mode)) return ignored("unknown_mode", "mode_not_allowed");
  if (val.action !== undefined && !ACTIONS.includes(val.action)) return ignored("unknown_action", "action_not_allowed");
  if (val.cap !== undefined && val.cap !== null && !nat(val.cap)) return ignored("invalid_cap", "cap_not_nonnegative_integer_or_null");
  if (val.reason !== undefined && (typeof val.reason !== "string" || val.reason.length > 120)) return ignored("malformed", "reason_invalid");
  return {
    kind: "valid", ignored: false, authoritative: false, detail: "valid_advisory_only",
    notification: makeNotification({ mode: val.mode ?? "off", action: val.action ?? "baseline", reason: val.reason, cap: val.cap }),
  };
}

function evaluateLocal(ctx, opts = {}) {
  const mode = resolveMode(opts);
  const incoming = parseNotification(opts.incoming);
  const base = {
    schema: "tokonom.v9Decision.v1", run: RUN, contractVersion: CONTRACT_VERSION, mode, applies: false, enforced: false,
    action: "baseline", reason: "v9_mode_off", stop: false, allowV7: true, allowV6C: true, cap: null, rollbackToV8: false,
    notification: null, incoming, extraProviderCalls: 0, extraReservations: 0, extraModelTurns: 0,
    paymentAuthorized: false, spendingAuthorized: false, notificationGrantsAuthority: false,
  };
  if (mode === "off") return base;
  const c = ctx && typeof ctx === "object" && !Array.isArray(ctx) ? ctx : {};
  const c0 = { applies: true, incoming };
  const finish = (action, reason, extra = {}) => {
    const n = makeNotification({ mode, action, reason, cap: action === "review" ? (extra.cap ?? null) : null });
    return { ...base, ...c0, enforcementMode: mode, enforcementActive: mode === "active", action, reason, ...extra, notification: n, enforced: mode === "active", ...(mode === "active" ? { stop: action === "hold", allowV7: action !== "hold", allowV6C: action !== "hold" } : { stop: false, allowV7: true, allowV6C: true }) };
  };
  // 1) Authority + uncertain side effects (local facts only; incoming notification never grants).
  if (c.authorized !== true || c.identityVerified !== true || c.permissionOk !== true) return finish("hold", "authority_unverified");
  if (c.settled !== true || c.uncertainSideEffect === true) return finish("hold", "uncertain_side_effect_or_unsettled");
  // 2) Regression returns to preserved V8 path.
  if (c.regression === true) {
    if (c.regressionVerified === true) {
      return { ...base, ...c0, action: "rollback-v8", reason: "local_regression_verified", rollbackToV8: true, mode: "off", enforced: false, stop: false, allowV7: true, allowV6C: true, notification: makeNotification({ mode: "off", action: "rollback-v8", reason: "local_regression_verified", cap: null }) };
    }
    return finish("hold", "regression_unverified_safe_hold");
  }
  // 3) V8 quality threshold first.
  if (c.qualityVerified === false) return finish("hold", "v8_quality_gate_failed");
  const step = c.nextStepState && typeof c.nextStepState === "object" ? nextStep(c.nextStepState) : null;
  if (step === "hold") return finish("hold", "next_step_hold");
  if (step === "replan") return finish("replan", "repeated_failure_no_progress");
  const acceptanceComplete = c.accepted === true && c.acceptanceVerified === true && c.independent === true && c.current === true && c.openItems === 0 && c.delivered === true && c.deliveryVerified === true && c.testsOnly !== true;
  if (acceptanceComplete && step !== "rollback-v8") return finish("stop-optional", "acceptance_complete_optional_stop_only");
  // 4) Budget/price: missing price authorizes no new paid work.
  if (c.budgetInput && typeof c.budgetInput === "object") {
    let b;
    try { b = budget(c.budgetInput); } catch { b = { action: "unknown" }; }
    if (b.action === "unknown") return finish("hold", "missing_price_evidence");
    if (b.action === "hold") return finish("hold", "budget_hold");
    if (b.action === "local") return finish("local", "verified_local_readonly_template");
    return finish("review", "local_budget_cap_verified", { cap: b.cap });
  }
  if (c.paidWork === true && c.priceKnown !== true) return finish("hold", "missing_price_evidence");
  if (step === "rollback-v8") return finish("rollback-v8", "local_regression_verified", { rollbackToV8: true });
  if (c.templateVerified === true && c.localReadOnly === true && c.localEvidenceVerified === true && c.priceKnown === true) return finish("local", "verified_local_readonly_template");
  if (c.testsOnly === true || (c.accepted === true && !acceptanceComplete)) return finish("baseline", "acceptance_evidence_insufficient_continue");
  return finish("baseline", "baseline_v8_flow");
}

function applyPolicyRequest(body) {
  const b = body && typeof body === "object" ? body : {};
  const fn = String(b.fn || b.function || "");
  try {
    if (fn === "generate") return { ok: true, fn, result: generate(b.spec) };
    if (fn === "results") return { ok: true, fn, result: results(b.required, b.records, b.source) };
    if (fn === "nextStep") return { ok: true, fn, result: nextStep(b.input ?? b) };
    if (fn === "budget") return { ok: true, fn, result: budget(b.input ?? b) };
    return { ok: false, fn, code: "unknown_policy_function" };
  } catch {
    return { ok: false, fn, code: "policy_input_rejected" };
  }
}

module.exports = {
  RUN, CONTRACT_VERSION, HANDSHAKE_SCHEMA, MODES, ACTIONS,
  generate, results, nextStep, budget, applyPolicyRequest,
  resolveMode, makeNotification, parseNotification, evaluateLocal,
};
