/**
 * TV8-R-1225: optional versioned V8 advisory contract layered on the preserved V7/V6C transport.
 * Default mode off; fields are advisory only and never grant identity, permission, spend, price,
 * success, active-mode or dispatch authority. Unknown/old contracts fall back to V7/V6C behavior.
 */
import { validateTrustedLocal, type V7TrustedLocalContext } from "../v7/contract.ts";
import { sessionPlan, type SessionAction, type SessionPlanInput } from "./policy.ts";

export type V8Mode = "off" | "shadow" | "active";
export type V8Action = "keep" | "propose-new" | "local" | "defer" | "route" | "hold";
export type V8Meter = "observed" | "blocked" | "unknown";

export const V8_RUN = "TV8-1225" as const;
export const V8_CONTRACT_VERSION = "8.0" as const;
export const V8_HANDSHAKE_SCHEMA = "tv8.router_nex_handshake.v1" as const;
export const V7_HANDSHAKE_SCHEMA = "tv7.router_nex_handshake.v1" as const;

export interface V8Notification {
  v: 8;
  run: typeof V8_RUN;
  mode: V8Mode;
  action: V8Action;
  reason: string;
  meter: V8Meter;
  recheckAt: number | null;
}

export interface V8ParseResult {
  kind: "absent" | "valid" | "legacy_version" | "unknown_version" | "unknown_run" | "unknown_mode" | "unknown_action" | "unknown_meter" | "malformed";
  ignored: boolean;
  authoritative: false;
  notification: V8Notification | null;
  detail: string;
}

const MODES: readonly V8Mode[] = ["off", "shadow", "active"];
const ACTIONS: readonly V8Action[] = ["keep", "propose-new", "local", "defer", "route", "hold"];
const METERS: readonly V8Meter[] = ["observed", "blocked", "unknown"];
const REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const safeReason = (v: unknown, fallback = "incomplete"): string => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return REASON_RE.test(s) ? s : fallback;
};
const isNat = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function resolveV8Mode(env: Readonly<Record<string, string | undefined>> = process.env, explicit?: string | null): V8Mode {
  const raw = explicit ?? env.MODEL_ROUTER_V8_MODE ?? env.NEX_AP_V8_MODE;
  return raw === "shadow" || raw === "active" || raw === "off" ? raw : "off";
}

export function makeV8Notification(input: {
  mode: V8Mode;
  action: V8Action;
  reason?: unknown;
  meter?: V8Meter;
  recheckAt?: number | null;
}): V8Notification {
  return {
    v: 8,
    run: V8_RUN,
    mode: MODES.includes(input.mode) ? input.mode : "off",
    action: ACTIONS.includes(input.action) ? input.action : "keep",
    reason: safeReason(input.reason, "incomplete"),
    meter: input.meter && METERS.includes(input.meter) ? input.meter : "unknown",
    recheckAt: isNat(input.recheckAt) ? input.recheckAt : null,
  };
}

/** Parse an optional wire V8 field. Unknown/legacy/malformed values are ignored; valid is advisory only. */
export function parseV8Notification(raw: unknown): V8ParseResult {
  const no = (kind: V8ParseResult["kind"], detail: string): V8ParseResult => ({ kind, ignored: true, authoritative: false, notification: null, detail });
  if (raw === undefined || raw === null) return { kind: "absent", ignored: true, authoritative: false, notification: null, detail: "no_v8_field" };
  if (typeof raw !== "object" || Array.isArray(raw)) return no("malformed", "v8_payload_not_object");
  const rec = raw as Record<string, unknown>;
  if (typeof rec.v !== "number" || !Number.isInteger(rec.v)) return no("malformed", "v8_version_not_integer");
  if (rec.v < 8) return no("legacy_version", `legacy_version_${rec.v}`);
  if (rec.v !== 8) return no("unknown_version", `unknown_version_${rec.v}`);
  if (rec.run !== V8_RUN) return no("unknown_run", "run_label_mismatch");
  if (typeof rec.mode !== "string" || !MODES.includes(rec.mode as V8Mode)) return no("unknown_mode", "mode_not_allowed");
  if (typeof rec.action !== "string" || !ACTIONS.includes(rec.action as V8Action)) return no("unknown_action", "action_not_allowed");
  if (typeof rec.meter !== "string" || !METERS.includes(rec.meter as V8Meter)) return no("unknown_meter", "meter_not_allowed");
  if (typeof rec.reason !== "string" || !REASON_RE.test(rec.reason)) return no("malformed", "reason_not_safe_code");
  if (rec.recheckAt !== null && !isNat(rec.recheckAt)) return no("malformed", "recheck_at_not_epoch_ms_or_null");
  return {
    kind: "valid", ignored: false, authoritative: false, detail: "valid_advisory_only",
    notification: {
      v: 8, run: V8_RUN, mode: rec.mode as V8Mode, action: rec.action as V8Action, reason: rec.reason, meter: rec.meter as V8Meter,
      recheckAt: rec.recheckAt === null ? null : (rec.recheckAt as number),
    },
  };
}

export interface V8TrustedLocalContext extends V7TrustedLocalContext {
  boundary?: { complete: boolean; idle: boolean; recoverable: boolean; queueEmpty: boolean; pendingTools: string[]; unsettled: boolean };
  localReadOnly?: boolean;
  localEvidence?: { sessionPlanInput?: SessionPlanInput | null; sessionDecision?: { action: SessionAction; reason: string }; lowRisk?: boolean };
  quota?: { meter: V8Meter; recheckAt: number | null; providerVerified?: boolean; maxUse?: number | null };
  route?: { verified: boolean; budgetAuthorized: boolean; targetEligible: boolean };
  deferral?: { verified: boolean; nextEligibleAt: number | null };
}

export interface V8DecisionOptions {
  mode?: V8Mode;
  env?: Readonly<Record<string, string | undefined>>;
  incoming?: unknown;
  /** Optional isolated-test local hook for evaluating a test clock. */
  now?: number;
}

export interface V8DecisionResult {
  schema: "tv8.decision.v1";
  run: typeof V8_RUN;
  contractVersion: typeof V8_CONTRACT_VERSION;
  mode: V8Mode;
  applies: boolean;
  enforced: boolean;
  action: V8Action;
  reason: string;
  allowV6C: boolean;
  allowV7: boolean;
  stop: boolean;
  meter: V8Meter;
  recheckAt: number | null;
  usageKnown: boolean;
  extraProviderCalls: 0;
  extraReservations: 0;
  paymentAuthorized: false;
  notification: V8Notification | null;
  incoming: V8ParseResult;
}

function localSessionAction(ctx: V8TrustedLocalContext): { action: SessionAction; reason: string } {
  if (ctx.localEvidence?.sessionDecision) return ctx.localEvidence.sessionDecision;
  if (ctx.localEvidence?.sessionPlanInput) {
    const action = sessionPlan(ctx.localEvidence.sessionPlanInput);
    return { action, reason: action === "propose-new" ? "session_cost_favorable" : action === "hold" ? "session_plan_hold" : "session_keep_cost_or_missing_evidence" };
  }
  return { action: "keep", reason: "incomplete" };
}

/**
 * Evaluate V8 against trusted local facts. Off -> no v8 effects. Shadow records only. Active
 * (isolated tests only via transport) holds before dispatch when identity/permission/revision is
 * locally unverified. Even valid notifications never set mode, price, success or authority.
 */
export function evaluateV8Decision(ctx: V8TrustedLocalContext | null | undefined, opts: V8DecisionOptions = {}): V8DecisionResult {
  const mode = opts.mode ?? resolveV8Mode(opts.env ?? process.env);
  const incoming = parseV8Notification(opts.incoming);
  const base = {
    schema: "tv8.decision.v1" as const, run: V8_RUN, contractVersion: V8_CONTRACT_VERSION, mode,
    extraProviderCalls: 0 as const, extraReservations: 0 as const, paymentAuthorized: false as const, incoming,
  };
  if (mode === "off") {
    return { ...base, applies: false, enforced: false, action: "keep", reason: "v8_mode_off", allowV6C: true, allowV7: true, stop: false, meter: "unknown", recheckAt: null, usageKnown: false, notification: null };
  }
  const trust = validateTrustedLocal(ctx ?? null);
  if (!trust.ok) {
    const active = mode === "active";
    return {
      ...base, applies: true, enforced: active, action: "hold", reason: trust.failure.reason,
      allowV6C: !active, allowV7: !active, stop: active, meter: "unknown", recheckAt: null, usageKnown: false,
      notification: makeV8Notification({ mode, action: "hold", reason: trust.failure.reason, meter: "unknown", recheckAt: null }),
    };
  }
  const c = ctx as V8TrustedLocalContext;
  const now = opts.now;
  let action: V8Action = "keep";
  let reason = "incomplete";
  let meter: V8Meter = c.quota?.meter === "observed" || c.quota?.meter === "blocked" ? c.quota.meter : "unknown";
  let recheckAt: number | null = null;
  const usageKnown = c.quota?.providerVerified === true && meter === "observed";
  if (meter === "blocked") {
    const validReset = typeof c.quota?.recheckAt === "number" && Number.isFinite(c.quota.recheckAt) && c.quota.recheckAt > (now ?? 0);
    if (validReset) {
      recheckAt = c.quota?.recheckAt ?? null;
      action = c.deferral?.verified === true && c.deferral.nextEligibleAt === recheckAt ? "defer" : "keep";
      reason = action === "defer" ? "quota_blocked_known_reset" : "quota_blocked_recheck_local";
    } else {
      action = "hold";
      reason = "quota_blocked_unknown_reset";
    }
  } else {
    const sd = localSessionAction(c);
    if (sd.action === "hold") {
      action = "hold";
      reason = sd.reason;
    } else if (sd.action === "propose-new" && c.boundary?.complete === true && c.boundary.idle === true && c.boundary.recoverable === true && c.boundary.queueEmpty === true && c.boundary.pendingTools.length === 0 && c.boundary.unsettled === false) {
      action = "propose-new";
      reason = sd.reason;
    } else if (c.route?.verified === true && c.route.budgetAuthorized === true && c.route.targetEligible === true) {
      action = "route";
      reason = "route_locally_authorized";
    } else if (c.localReadOnly === true && c.evidence?.sufficient === true) {
      action = "local";
      reason = "local_evidence_verified";
    } else {
      action = "keep";
      reason = sd.reason !== "incomplete" ? sd.reason : "incomplete";
    }
  }
  const notification = makeV8Notification({ mode, action, reason, meter, recheckAt });
  return {
    ...base, applies: true, enforced: mode === "active", action, reason,
    allowV6C: true, allowV7: true, stop: false, meter, recheckAt, usageKnown, notification,
  };
}

export interface V8RollbackInput {
  qualityLoss?: boolean;
  securityLoss?: boolean;
  performanceRegression?: boolean;
  currentMode?: V8Mode;
}

/** Z12: quality/security loss or performance regression rolls V8 back to off while preserving V7. */
export function evaluateV8Rollback(input: V8RollbackInput): {
  schema: "tv8.rollback.v1"; rollbackRequired: boolean; reasons: string[]; v8Mode: "off"; preservedV7: true; liveConfigTouched: false; defaultOff: true;
} {
  const reasons: string[] = [];
  if (input.qualityLoss === true) reasons.push("quality_loss");
  if (input.securityLoss === true) reasons.push("security_loss");
  if (input.performanceRegression === true) reasons.push("performance_regression");
  return { schema: "tv8.rollback.v1", rollbackRequired: reasons.length > 0, reasons, v8Mode: "off", preservedV7: true, liveConfigTouched: false, defaultOff: true };
}
