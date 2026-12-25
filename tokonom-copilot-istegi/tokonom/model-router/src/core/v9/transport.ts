/**
 * TV9-R-1225: optional versioned V9 advisory field in the real Router transport, layered on the
 * preserved V8/V7 guard chain. off => base result untouched (byte-equal, no v9 field/work);
 * shadow => base guard called once, records V9 notification/decision only (zero extra calls,
 * reservations, model turns, writes or changes to allow/V8/V7 fields); active (isolated temporary
 * tests only) holds when local V9 authority/uncertainty/quality/acceptance/budget requires it,
 * and rolls back to the preserved V8 path without a v9 field when local regression is verified.
 * Incoming v9 notifications are advisory only and never grant authority.
 */
import {
  evaluateV9Decision, parseV9Notification, resolveV9ModeDetailed,
  type V9Decision, type V9Notification, type V9TrustedLocalContext,
} from "./contract.ts";
import type { V9Mode } from "./policy.ts";

export interface V9GuardRequestLike {
  requestId?: string | null;
  metadata?: Record<string, unknown>;
  messages?: readonly unknown[];
  max_tokens?: number;
  [key: string]: unknown;
}
export interface V9GuardContextLike {
  now: number;
  requestId?: string | null;
}
export type V9BaseGuardFn = (req: V9GuardRequestLike, ctx: V9GuardContextLike) => Promise<object> | object;

export interface V9TransportGuardOptions {
  mode?: V9Mode;
  env?: Readonly<Record<string, string | undefined>>;
  /** Active mode is accepted only in isolated tests (isolatedTest or MODEL_ROUTER_V9_ISOLATED_TEST=1). */
  isolatedTest?: boolean;
  /** Preserved V8 (or V7) pre-call guard; called at most once per request. */
  v8Guard?: V9BaseGuardFn;
  baseGuard?: V9BaseGuardFn;
  /** Trusted local V9 facts; never derived from request body or a v9 notification. */
  localContext: (req: V9GuardRequestLike, ctx: V9GuardContextLike) => V9TrustedLocalContext | null | Promise<V9TrustedLocalContext | null>;
  clock?: () => number;
}
export interface V9GuardResult extends Record<string, unknown> {
  allow: boolean;
  code?: string;
  v9?: V9Notification;
  v9Decision?: V9Decision;
}

export function createV9PreCallGuard(options: V9TransportGuardOptions): (req: V9GuardRequestLike, ctx: V9GuardContextLike) => Promise<V9GuardResult> {
  const clock = options.clock ?? Date.now;
  return async function v9PreCallGuard(req, ctx): Promise<V9GuardResult> {
    const ctxNow = { now: typeof ctx?.now === "number" && Number.isFinite(ctx.now) ? ctx.now : clock(), requestId: ctx?.requestId ?? null };
    const baseFn = options.v8Guard ?? options.baseGuard;
    const runBase = async (): Promise<V9GuardResult> => {
      if (!baseFn) return { allow: true, code: "V9_NO_BASE_GUARD_PASSTHROUGH" };
      try {
        const r = await baseFn(req, ctxNow);
        return (r && typeof r === "object" ? { ...(r as Record<string, unknown>) } : { allow: false, code: "V9_BASE_GUARD_INVALID" }) as V9GuardResult;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { allow: false, code: "V9_BASE_GUARD_ERROR", waitReason: msg.slice(0, 160) };
      }
    };
    const resolved = resolveV9ModeDetailed({ mode: options.mode, env: options.env, isolatedTest: options.isolatedTest });
    if (resolved.mode === "off") return runBase();
    const base = await runBase();
    let localCtx: V9TrustedLocalContext | null = null;
    try { localCtx = await options.localContext(req, ctxNow); } catch { localCtx = null; }
    const incoming = req?.metadata && typeof req.metadata === "object" ? (req.metadata as Record<string, unknown>).v9 : undefined;
    const decision = evaluateV9Decision(localCtx, { mode: resolved.mode, env: options.env, isolatedTest: options.isolatedTest, incoming, now: ctxNow.now });
    const notification = decision.notification;
    if (resolved.mode === "shadow") {
      // Record only; base allow and all V8/V7 fields remain intact; zero extra provider/reservation work.
      return notification ? { ...base, v9: notification, v9Decision: decision } : { ...base, v9Decision: decision };
    }
    // Active isolated test path.
    if (decision.rollbackToV8) {
      // Verified local regression: fall back to the preserved V8/V7 path without any v9 field.
      return { ...base };
    }
    if (decision.action === "hold" && base.allow === true) {
      return {
        ...base, allow: false, selectionEnforced: false, spendingAuthorized: false,
        code: `V9_HOLD_${decision.reason.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 56)}`,
        waitReason: `v9 hold: ${decision.reason}`, nextResetAt: null, nextStep: "reconcile_or_stop",
        ...(notification ? { v9: notification } : {}), v9Decision: decision,
      };
    }
    return notification ? { ...base, v9: notification, v9Decision: decision } : { ...base, v9Decision: decision };
  };
}

export interface V9GuardHost {
  preCallGuard: ((req: any, ctx: { now: number; requestId?: string | null }) => any | Promise<any>) | null;
}
export function installV9Guard(gateway: V9GuardHost, options: V9TransportGuardOptions): (req: V9GuardRequestLike, ctx: V9GuardContextLike) => Promise<V9GuardResult> {
  const guard = createV9PreCallGuard(options);
  gateway.preCallGuard = guard as V9GuardHost["preCallGuard"];
  return guard;
}

/** Parse only a valid advisory v9 field from a guard result (used by gateway transport). */
export function safeV9FromGuard(guardResult: Record<string, unknown> | null | undefined): V9Notification | null {
  if (!guardResult || typeof guardResult !== "object") return null;
  const parsed = parseV9Notification(guardResult.v9);
  return parsed.kind === "valid" ? parsed.notification : null;
}
