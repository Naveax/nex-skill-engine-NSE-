/**
 * TV8-R-1225: optional versioned V8 field in the real V7/V6C pre-call transport.
 * off returns the V7/V6C result untouched (no v8 field/work); shadow calls the existing guard
 * once and records only the V8 advisory notification (zero extra API/reservation/payment/write);
 * active is isolated-test only and holds on locally unverified identity/ACL/revision. V8 never
 * changes V7 fields, local budget/authority or provider dispatch itself.
 */
import {
  evaluateV8Decision, parseV8Notification, resolveV8Mode,
  type V8DecisionResult, type V8Mode, type V8Notification, type V8TrustedLocalContext,
} from "./contract.ts";

export interface V8GuardRequestLike {
  requestId?: string | null;
  metadata?: Record<string, unknown>;
  messages?: readonly unknown[];
  max_tokens?: number;
  [key: string]: unknown;
}

export interface V8GuardContextLike {
  now: number;
  requestId?: string | null;
}

export type V7GuardFn = (req: V8GuardRequestLike, ctx: V8GuardContextLike) => Promise<object> | object;

export interface V8TransportGuardOptions {
  mode?: V8Mode;
  env?: Readonly<Record<string, string | undefined>>;
  /** Existing real V7/V6C pre-call guard (called at most once per request). */
  v7Guard?: V7GuardFn;
  /** Trusted local V8 facts; never derived from request body or V8 notification. */
  localContext: (req: V8GuardRequestLike, ctx: V8GuardContextLike) => V8TrustedLocalContext | null | Promise<V8TrustedLocalContext | null>;
  /** Active mode is accepted only in isolated tests (isolatedTest or MODEL_ROUTER_V8_ISOLATED_TEST=1). */
  isolatedTest?: boolean;
  clock?: () => number;
}

export interface V8GuardResult extends Record<string, unknown> {
  allow: boolean;
  code?: string;
  v7?: unknown;
  v8?: V8Notification;
  v8Decision?: V8DecisionResult;
}

function effectiveMode(opts: V8TransportGuardOptions): V8Mode {
  const env = opts.env ?? process.env;
  const requested = opts.mode ?? resolveV8Mode(env);
  if (requested === "active" && !(opts.isolatedTest === true || env.MODEL_ROUTER_V8_ISOLATED_TEST === "1")) return "off";
  return requested;
}

export function createV8PreCallGuard(options: V8TransportGuardOptions): (req: V8GuardRequestLike, ctx: V8GuardContextLike) => Promise<V8GuardResult> {
  const clock = options.clock ?? Date.now;
  return async function v8PreCallGuard(req, ctx): Promise<V8GuardResult> {
    const mode = effectiveMode(options);
    const ctxNow = { now: typeof ctx?.now === "number" && Number.isFinite(ctx.now) ? ctx.now : clock(), requestId: ctx?.requestId ?? null };
    const runV7 = async (): Promise<V8GuardResult> => {
      if (!options.v7Guard) return { allow: true, code: "V8_NO_V7_GUARD_PASSTHROUGH" };
      try {
        const r = await options.v7Guard(req, ctxNow);
        return (r && typeof r === "object" ? { ...(r as Record<string, unknown>) } : { allow: false, code: "V7_GUARD_INVALID" }) as V8GuardResult;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { allow: false, code: "V7_GUARD_ERROR", waitReason: msg.slice(0, 160) };
      }
    };
    if (mode === "off") return runV7();
    const v7 = await runV7();
    let localCtx: V8TrustedLocalContext | null = null;
    try { localCtx = await options.localContext(req, ctxNow); } catch { localCtx = null; }
    const incoming = req?.metadata && typeof req.metadata === "object" ? (req.metadata as Record<string, unknown>).v8 : undefined;
    const decision = evaluateV8Decision(localCtx, { mode, incoming, now: ctxNow.now });
    const notification = decision.notification as V8Notification | null;
    if (mode === "shadow") {
      // Record only; V7/V6C fields and allow/selection remain unchanged; zero extra calls/reservations.
      return notification ? { ...v7, v8: notification, v8Decision: decision } : { ...v7, v8Decision: decision };
    }
    if (decision.stop) {
      return {
        ...v7, allow: false, selectionEnforced: false,
        code: `V8_HOLD_${decision.reason.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 48)}`,
        waitReason: `v8 hold: ${decision.reason}`, nextResetAt: null, nextStep: "reconcile_or_stop",
        ...(notification ? { v8: notification } : {}), v8Decision: decision,
      };
    }
    return notification ? { ...v7, v8: notification, v8Decision: decision } : { ...v7, v8Decision: decision };
  };
}

/** Parse an optional wire V7 field unchanged for callers that forward both fields. */
export { parseV7Notification } from "../v7/contract.ts";

export interface V8GuardHost {
  preCallGuard: ((req: any, ctx: { now: number; requestId?: string | null }) => any | Promise<any>) | null;
}

export function installV8Guard(gateway: V8GuardHost, options: V8TransportGuardOptions): (req: V8GuardRequestLike, ctx: V8GuardContextLike) => Promise<V8GuardResult> {
  const guard = createV8PreCallGuard(options);
  gateway.preCallGuard = guard as V8GuardHost["preCallGuard"];
  return guard;
}

/** Parse only a valid advisory v8 field from a guard result (used by gateway transport). */
export function safeV8FromGuard(guardResult: Record<string, unknown> | null | undefined): V8Notification | null {
  if (!guardResult || typeof guardResult !== "object") return null;
  const parsed = parseV8Notification(guardResult.v8);
  return parsed.kind === "valid" ? parsed.notification : null;
}
