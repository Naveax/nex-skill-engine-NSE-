/**
 * TV7-R-1225: optional versioned field in the real V6C pre-call transport.
 *
 * `createV7PreCallGuard` wraps the existing V6C guard. In `off` mode it returns the V6C result
 * object unchanged (no `v7` field, no extra work). In `shadow` mode it calls the V6C guard exactly
 * once and only attaches a `v7` notification recording the local decision (zero extra API calls,
 * reservations or writes). `active` is restricted to isolated tests and may hold on locally
 * unverified identity/permission/revision; it still never dispatches providers by itself.
 */
import {
  evaluateV7Decision,
  parseV7Notification,
  resolveV7Mode,
  type V7DecisionResult,
  type V7Mode,
  type V7Notification,
  type V7TrustedLocalContext,
} from "./contract.ts";

export interface V7GuardRequestLike {
  requestId?: string | null;
  metadata?: Record<string, unknown>;
  messages?: readonly unknown[];
  max_tokens?: number;
  [key: string]: unknown;
}

export interface V7GuardContextLike {
  now: number;
  requestId?: string | null;
}

export type V6GuardFn = (req: V7GuardRequestLike, ctx: V7GuardContextLike) => Promise<object> | object;

export interface V7TransportGuardOptions {
  /** Effective local mode; defaults to server-owned env resolution (off). */
  mode?: V7Mode;
  env?: Readonly<Record<string, string | undefined>>;
  /** Existing real V6C guard (e.g. createV6PreCallGuard). Called at most once per request. */
  v6Guard?: V6GuardFn;
  /** Trusted local context provider (identity/ACL/revision/evidence). Never read from request body claims. */
  localContext: (req: V7GuardRequestLike, ctx: V7GuardContextLike) => V7TrustedLocalContext | null | Promise<V7TrustedLocalContext | null>;
  /** Active mode is only accepted in isolated tests (`isolatedTest` or MODEL_ROUTER_V7_ISOLATED_TEST=1). */
  isolatedTest?: boolean;
  clock?: () => number;
}

export interface V7GuardResult extends Record<string, unknown> {
  allow: boolean;
  code?: string;
  v7?: V7Notification;
  v7Decision?: V7DecisionResult;
}

function effectiveMode(opts: V7TransportGuardOptions): V7Mode {
  const env = opts.env ?? process.env;
  const requested = opts.mode ?? resolveV7Mode(env);
  if (requested === "active" && !(opts.isolatedTest === true || env.MODEL_ROUTER_V7_ISOLATED_TEST === "1")) {
    // Never enable active from an unrestricted environment: fall back to the safe default off.
    return "off";
  }
  return requested;
}

function safeV7FromGuard(guardResult: Record<string, unknown> | null | undefined): V7Notification | null {
  if (!guardResult || typeof guardResult !== "object") return null;
  const parsed = parseV7Notification(guardResult.v7);
  return parsed.kind === "valid" ? parsed.notification : null;
}

/**
 * Build a drop-in preCallGuard for UniversalGateway that preserves V6C behaviour when V7 is off.
 */
export function createV7PreCallGuard(options: V7TransportGuardOptions): (req: V7GuardRequestLike, ctx: V7GuardContextLike) => Promise<V7GuardResult> {
  const clock = options.clock ?? Date.now;
  return async function v7PreCallGuard(req: V7GuardRequestLike, ctx: V7GuardContextLike): Promise<V7GuardResult> {
    const mode = effectiveMode(options);
    const ctxNow = { now: typeof ctx?.now === "number" && Number.isFinite(ctx.now) ? ctx.now : clock(), requestId: ctx?.requestId ?? null };
    const runV6 = async (): Promise<V7GuardResult> => {
      if (!options.v6Guard) return { allow: true, code: "V7_NO_V6_GUARD_PASSTHROUGH" };
      try {
        const r = await options.v6Guard(req, ctxNow);
        return (r && typeof r === "object" ? { ...(r as Record<string, unknown>) } : { allow: false, code: "V6_GUARD_INVALID" }) as V7GuardResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { allow: false, code: "V6_GUARD_ERROR", waitReason: message.slice(0, 160) };
      }
    };
    if (mode === "off") {
      // Exact V6C result, no added v7 field, no local context evaluation.
      return runV6();
    }
    const v6 = await runV6();
    let localCtx: V7TrustedLocalContext | null = null;
    try {
      localCtx = await options.localContext(req, ctxNow);
    } catch {
      localCtx = null;
    }
    // A notification embedded in request metadata is advisory only and never changes mode.
    const incoming = req?.metadata && typeof req.metadata === "object" ? (req.metadata as Record<string, unknown>).v7 : undefined;
    const decision = evaluateV7Decision(localCtx, { mode, incoming });
    const notification = decision.notification as V7Notification | null;
    if (mode === "shadow") {
      // Record locally only: V6C decision/allow/selection unchanged; zero extra sends/reservations.
      return notification ? { ...v6, v7: notification, v7Decision: decision } : { ...v6, v7Decision: decision };
    }
    // Active (isolated only): hold on locally unverified trust facts before any provider dispatch.
    if (decision.stop) {
      const reason = decision.reason;
      return {
        ...v6,
        allow: false,
        selectionEnforced: false,
        code: `V7_HOLD_${reason.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 48)}`,
        waitReason: `v7 hold: ${reason}`,
        nextResetAt: null,
        nextStep: "reconcile_or_stop",
        ...(notification ? { v7: notification } : {}),
        v7Decision: decision,
      };
    }
    return notification ? { ...v6, v7: notification, v7Decision: decision } : { ...v6, v7Decision: decision };
  };
}

export interface PreCallGuardHost {
  preCallGuard: ((req: any, ctx: { now: number; requestId?: string | null }) => any | Promise<any>) | null;
}

/** Attach the wrapped guard to the real UniversalGateway instance. */
export function installV7Guard(gateway: PreCallGuardHost, options: V7TransportGuardOptions): (req: V7GuardRequestLike, ctx: V7GuardContextLike) => Promise<V7GuardResult> {
  const guard = createV7PreCallGuard(options);
  gateway.preCallGuard = guard as PreCallGuardHost["preCallGuard"];
  return guard;
}

/** Safe attachment of a V7 notification onto any existing V6C transport result. Never alters V6C keys. */
export function withOptionalV7<T extends Record<string, unknown>>(result: T, guardResult: Record<string, unknown> | null | undefined): T & { v7?: V7Notification } {
  const v7 = safeV7FromGuard(guardResult);
  return v7 ? { ...result, v7 } : { ...result };
}
