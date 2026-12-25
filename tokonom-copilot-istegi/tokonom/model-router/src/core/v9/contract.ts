/**
 * TV9-R-1225: optional versioned V9 advisory contract layered on the preserved V8/V7/V6C path.
 * Default/invalid mode is off. A notification/cap is advisory only: it can never grant identity,
 * permission, budget, source, approval or delivery evidence. Precedence in active isolated tests:
 * authority + uncertain side-effects -> regression -> acceptance/budget. Missing price => hold.
 * Unknown / V8-unaware peers fall back without a v9 field.
 */
import {
  budget, nextStep, V9_ACTIONS, V9_CONTRACT_VERSION, V9_HANDSHAKE_SCHEMA, V9_MODES, V9_RUN,
  type V9Action, type V9BudgetState, type V9Mode, type V9NextStep, type V9NextStepState,
} from "./policy.ts";

export const V8_HANDSHAKE_PRESERVED = Object.freeze({ schema: "tv8.router_nex_handshake.v1", contractVersion: "8.0", run: "TV8-1225" });
export const V7_HANDSHAKE_PRESERVED = Object.freeze({ schema: "tv7.router_nex_handshake.v1", contractVersion: "7.0", run: "TV7-1225" });

export interface V9Notification {
  v: 9;
  run: typeof V9_RUN;
  mode: V9Mode;
  action: V9Action;
  reason: string;
  cap: number | null;
}
export interface V9NotificationInput {
  mode?: string;
  action?: string;
  reason?: string;
  cap?: number | null;
}
export interface V9ParseResult {
  kind: "absent" | "valid" | "unknown_version" | "legacy_version" | "unknown_run" | "unknown_mode" | "unknown_action" | "invalid_cap" | "malformed";
  ignored: boolean;
  notification: V9Notification | null;
}
export interface V9TrustedLocalContext {
  authorized?: boolean;
  identityVerified?: boolean;
  permissionOk?: boolean;
  settled?: boolean;
  uncertainSideEffect?: boolean;
  regression?: boolean;
  regressionVerified?: boolean;
  qualityVerified?: boolean;
  accepted?: boolean;
  acceptanceVerified?: boolean;
  independent?: boolean;
  current?: boolean;
  openItems?: number;
  delivered?: boolean;
  deliveryVerified?: boolean;
  testsOnly?: boolean;
  localReadOnly?: boolean;
  localEvidenceVerified?: boolean;
  templateVerified?: boolean;
  priceKnown?: boolean;
  paidWork?: boolean;
  nextStepState?: V9NextStepState;
  budgetInput?: V9BudgetState;
  [key: string]: unknown;
}
export interface V9Decision {
  mode: V9Mode;
  requestedMode: V9Mode;
  activeIsolatedOnly: boolean;
  action: V9Action;
  reason: string;
  stop: boolean;
  allowV7: boolean;
  allowV6C: boolean;
  enforced: boolean;
  rollbackToV8: boolean;
  cap: number | null;
  qualityGate: "pass" | "fail" | "not_evaluated";
  nextStep: V9NextStep | null;
  budgetAction: string | null;
  notification: V9Notification | null;
  incoming: { kind: V9ParseResult["kind"]; ignored: boolean; notificationGrantsAuthority: false };
  extraProviderCalls: 0;
  extraReservations: 0;
  extraModelTurns: 0;
  spendingAuthorized: false;
  authorityFromNotification: false;
  notificationGrantsAuthority: false;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nat = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const oneOf = <T extends string>(arr: readonly T[], v: unknown): v is T => typeof v === "string" && (arr as readonly string[]).includes(v);

export function makeV9Notification(input: V9NotificationInput = {}): V9Notification {
  const mode: V9Mode = oneOf(V9_MODES, input.mode) ? input.mode : "off";
  const action: V9Action = oneOf(V9_ACTIONS, input.action) ? input.action : "baseline";
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 120) : "missing_evidence";
  const cap = nat(input.cap) ? input.cap : null;
  return Object.freeze({ v: 9 as const, run: V9_RUN, mode, action, reason, cap });
}

/** Parse a v9 notification. Extras are ignored; malformed/unknown values never grant anything. */
export function parseV9Notification(raw: unknown): V9ParseResult {
  const val = isObj(raw) && isObj(raw.v9) && raw.v === undefined && raw.mode === undefined ? raw.v9 : raw;
  if (val === undefined || val === null) return { kind: "absent", ignored: true, notification: null };
  if (!isObj(val)) return { kind: "malformed", ignored: true, notification: null };
  if (typeof val.v !== "number") return { kind: "malformed", ignored: true, notification: null };
  if (val.v === 8 || val.v === 7) return { kind: "legacy_version", ignored: true, notification: null };
  if (val.v !== 9) return { kind: "unknown_version", ignored: true, notification: null };
  if (val.run !== undefined && val.run !== V9_RUN) return { kind: "unknown_run", ignored: true, notification: null };
  if (val.run === undefined) return { kind: "malformed", ignored: true, notification: null };
  if (val.mode !== undefined && !oneOf(V9_MODES, val.mode)) return { kind: "unknown_mode", ignored: true, notification: null };
  if (val.action !== undefined && !oneOf(V9_ACTIONS, val.action)) return { kind: "unknown_action", ignored: true, notification: null };
  if (val.cap !== undefined && val.cap !== null && !nat(val.cap)) return { kind: "invalid_cap", ignored: true, notification: null };
  if (val.reason !== undefined && (typeof val.reason !== "string" || val.reason.length > 120)) return { kind: "malformed", ignored: true, notification: null };
  return {
    kind: "valid", ignored: false,
    notification: makeV9Notification({ mode: String(val.mode ?? "off"), action: String(val.action ?? "baseline"), reason: typeof val.reason === "string" ? val.reason : "missing_evidence", cap: val.cap === null || val.cap === undefined ? null : (val.cap as number) }),
  };
}

/** Preserve v7/v8 and every other field; add optional v9 only when mode is not off. */
export function withOptionalV9Field<T extends Record<string, unknown>>(base: T, notification: V9Notification | null | undefined): T & { v9?: V9Notification } {
  if (!isObj(base) || !notification || notification.mode === "off") return base;
  const parsed = parseV9Notification(notification);
  if (parsed.kind !== "valid" || !parsed.notification) return base;
  return { ...base, v9: parsed.notification };
}

/** Both sides support V9 only when schema, contractVersion and run all match. */
export function v9HandshakeSupported(peer: unknown): boolean {
  return isObj(peer) && peer.schema === V9_HANDSHAKE_SCHEMA && peer.contractVersion === V9_CONTRACT_VERSION && peer.run === V9_RUN;
}

/** Negotiate handshake: use V9 only if the peer advertises exact V9 handshake; else preserved V8. */
export function negotiateHandshake(peer: unknown): { handshake: { schema: string; contractVersion: string; run: string }; v9: boolean } {
  if (v9HandshakeSupported(peer)) return { handshake: { schema: V9_HANDSHAKE_SCHEMA, contractVersion: V9_CONTRACT_VERSION, run: V9_RUN }, v9: true };
  return { handshake: { ...V8_HANDSHAKE_PRESERVED }, v9: false };
}

export interface V9ModeResolution {
  mode: V9Mode;
  requested: V9Mode;
  isolatedTest: boolean;
  downgraded: boolean;
  reason: string | null;
}

/** Resolve mode: default/invalid => off; active only in an isolated test (flag or env marker). */
export function resolveV9ModeDetailed(
  opts: { mode?: string | null; env?: Readonly<Record<string, string | undefined>>; isolatedTest?: boolean } = {},
): V9ModeResolution {
  const env = opts.env ?? process.env;
  const raw = String(opts.mode ?? env.MODEL_ROUTER_V9_MODE ?? "off").trim().toLowerCase();
  const requested: V9Mode = oneOf(V9_MODES, raw) ? raw : "off";
  const isolatedTest = opts.isolatedTest === true || env.MODEL_ROUTER_V9_ISOLATED_TEST === "1";
  if (requested === "active" && !isolatedTest) {
    return { mode: "off", requested, isolatedTest, downgraded: true, reason: "active_requires_isolated_test" };
  }
  return { mode: requested, requested, isolatedTest, downgraded: false, reason: requested === "off" && raw !== "off" && raw !== "" ? "invalid_or_disabled_mode" : null };
}
export function resolveV9Mode(opts: { mode?: string | null; env?: Readonly<Record<string, string | undefined>>; isolatedTest?: boolean } = {}): V9Mode {
  return resolveV9ModeDetailed(opts).mode;
}

function baseDecision(mode: V9Mode, requestedMode: V9Mode, activeIsolatedOnly: boolean): V9Decision {
  return {
    mode, requestedMode, activeIsolatedOnly, action: "baseline", reason: "baseline_v8_flow", stop: false,
    allowV7: true, allowV6C: true, enforced: false, rollbackToV8: false, cap: null, qualityGate: "not_evaluated",
    nextStep: null, budgetAction: null, notification: null,
    incoming: { kind: "absent", ignored: true, notificationGrantsAuthority: false },
    extraProviderCalls: 0, extraReservations: 0, extraModelTurns: 0, spendingAuthorized: false, authorityFromNotification: false, notificationGrantsAuthority: false,
  };
}

/**
 * Evaluate V9 advisory decision from trusted local facts only.
 * In shadow the computed action is recorded but never enforced (allow unchanged, stop=false).
 * In active (isolated tests only) hold stops the call; rollback-v8 returns to the preserved V8 path.
 */
export function evaluateV9Decision(
  localCtx: V9TrustedLocalContext | null | undefined,
  opts: { mode?: string | null; env?: Readonly<Record<string, string | undefined>>; isolatedTest?: boolean; incoming?: unknown; now?: number } = {},
): V9Decision {
  const res = resolveV9ModeDetailed(opts);
  const incoming = parseV9Notification(opts.incoming);
  const out = baseDecision(res.mode, res.requested, res.mode === "active");
  out.incoming = { kind: incoming.kind, ignored: incoming.ignored, notificationGrantsAuthority: false };
  const ctx: V9TrustedLocalContext = isObj(localCtx) ? localCtx : {};
  const nextState = isObj(ctx.nextStepState) ? ctx.nextStepState : null;
  const step = nextState ? nextStep(nextState) : null;
  out.nextStep = step;
  const active = res.mode === "active";

  // Authority is established only by verified local facts, never by the notification.
  const authorityOk = ctx.authorized === true && ctx.identityVerified === true && ctx.permissionOk === true;
  const settledOk = ctx.settled === true && ctx.uncertainSideEffect !== true;
  // V8 quality threshold is evaluated before any positive V9 action.
  const qualityGate: V9Decision["qualityGate"] = ctx.qualityVerified === true ? "pass" : ctx.qualityVerified === false ? "fail" : "not_evaluated";
  out.qualityGate = qualityGate;

  const compute = (): { action: V9Action; reason: string; cap?: number | null; rollback?: boolean } => {
    if (!authorityOk) return { action: "hold", reason: "authority_unverified" };
    if (!settledOk) return { action: "hold", reason: "uncertain_side_effect_or_unsettled" };
    if (ctx.regression === true) {
      if (ctx.regressionVerified === true) return { action: "rollback-v8", reason: "local_regression_verified", rollback: true };
      return { action: "hold", reason: "regression_unverified_safe_hold" };
    }
    if (qualityGate === "fail") return { action: "hold", reason: "v8_quality_gate_failed" };

    // Acceptance: separate acceptance + delivery + zero open mandatory items; two green tests are insufficient.
    const independent = ctx.independent === true && ctx.acceptanceVerified === true && ctx.testsOnly !== true;
    const accepted = ctx.accepted === true && ctx.acceptanceVerified === true && ctx.openItems === 0 && independent;
    const delivered = ctx.delivered === true && ctx.deliveryVerified === true;
    if (accepted && delivered && ctx.current === true && qualityGate === "pass" && ctx.testsOnly !== true) {
      return { action: "stop-optional", reason: "acceptance_complete_optional_stop_only" };
    }
    if (step === "hold") return { action: "hold", reason: "next_step_hold" };
    if (step === "replan") return { action: "replan", reason: "repeated_failure_no_progress" };

    // Price/budget: missing price never authorizes new paid work.
    if (isObj(ctx.budgetInput)) {
      const b = budget(ctx.budgetInput as V9BudgetState);
      out.budgetAction = b.action;
      if (b.action === "unknown") return { action: "hold", reason: "missing_price_evidence" };
      if (b.action === "hold") return { action: "hold", reason: "budget_hold" };
      if (b.action === "local") {
        if (ctx.localReadOnly === true && ctx.localEvidenceVerified === true && ctx.templateVerified === true) return { action: "local", reason: "verified_local_readonly_template" };
        return { action: "baseline", reason: "local_evidence_missing" };
      }
      return { action: "review", reason: "local_budget_cap_verified", cap: b.cap };
    }
    if (ctx.paidWork === true && ctx.priceKnown !== true) return { action: "hold", reason: "missing_price_evidence" };
    if (ctx.templateVerified === true && ctx.localReadOnly === true && ctx.localEvidenceVerified === true && ctx.priceKnown === true) {
      return { action: "local", reason: "verified_local_readonly_template" };
    }
    if (ctx.testsOnly === true) return { action: "baseline", reason: "two_green_tests_insufficient_continue" };
    return { action: "baseline", reason: "baseline_v8_flow" };
  };

  const computed = compute();
  out.action = computed.action;
  out.reason = computed.reason;
  out.cap = computed.action === "review" ? (computed.cap ?? null) : null;

  if (res.mode === "off") {
    out.action = "baseline";
    out.reason = res.reason ?? "v9_mode_off";
    out.incoming = { kind: incoming.kind, ignored: true, notificationGrantsAuthority: false };
    return out;
  }

  const notification = makeV9Notification({
    mode: res.mode, action: active && computed.rollback ? "rollback-v8" : computed.action,
    reason: res.mode === "shadow" ? `shadow_records_only:${computed.reason}` : computed.reason,
    cap: active ? out.cap : null,
  });
  out.notification = notification;

  if (res.mode === "shadow") {
    // Shadow records the advisory recommendation only; never enforce or alter V8/V7 fields.
    return out;
  }

  out.enforced = true;
  if (computed.rollback) {
    // Return to preserved V8 path; this operation is treated as V8/V7 baseline without v9 enforcement.
    out.mode = "off";
    out.rollbackToV8 = true;
    out.action = "rollback-v8";
    out.reason = "local_regression_verified";
    out.stop = false;
    out.allowV7 = true;
    out.allowV6C = true;
    out.notification = makeV9Notification({ mode: "off", action: "rollback-v8", reason: out.reason, cap: null });
    return out;
  }
  if (computed.action === "hold") {
    out.stop = true;
    out.allowV7 = false;
    out.allowV6C = false;
  } else {
    out.stop = false;
    out.allowV7 = true;
    out.allowV6C = true;
  }
  return out;
}

/** Safety/quality/economic loss triggers rollback to V8 without touching live config. */
export function evaluateV9Rollback(signals: { qualityLoss?: boolean; securityLoss?: boolean; regression?: boolean; economicRegression?: boolean } | null | undefined): {
  rollbackRequired: boolean;
  v9Mode: "off";
  preservedV8: true;
  liveConfigTouched: false;
  reasons: string[];
} {
  const s = isObj(signals) ? signals : {};
  const reasons: string[] = [];
  if (s.securityLoss === true) reasons.push("security_loss");
  if (s.qualityLoss === true) reasons.push("quality_loss");
  if (s.regression === true) reasons.push("regression");
  if (s.economicRegression === true) reasons.push("economic_regression");
  return { rollbackRequired: reasons.length > 0, v9Mode: "off", preservedV8: true, liveConfigTouched: false, reasons };
}
