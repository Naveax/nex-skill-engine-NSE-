/**
 * TV6C-R-1225: runtime bridges between the V6 shared library and existing Router flow.
 * - createV6PreCallGuard: plugs into UniversalGateway.preCallGuard before selection/reservation/dispatch.
 *   Isolated mode emits a machine-readable proposal that the gateway intersects with authorized candidates;
 *   observe mode never changes selection and corrupt observation never blocks the legitimate V5 path.
 * - createSingleDispatchHost: host adapter using the persistent V23 CostReservationLedger (SQLite) for paid
 *   and shared work; local V5 lifecycle fallback is limited to zero-ceiling work.
 * - CoverageObserver: content-free coverage observation separating Router, OpenCode Go/Zen and direct calls.
 * - resolveV6IntegrationMode: opt-in mode resolver; default is off.
 */
import { createHash } from "node:crypto";
import { evaluatePreCallGuard, V5CallLifecycle, type PreCallGuardInput } from "../v5/lifecycle.ts";
import { CostReservationLedger } from "../v23/costReservationLedger.ts";
import {
  propose,
  routerHook,
  type HostDispatchResult,
  type ProposeDecision,
  type Proposal,
  type RouterSnapshot,
  type V5GuardLike,
  type V6Host,
} from "./decision.ts";
import { coverage as metricsCoverage } from "./metrics.ts";
import { recommendRoute, type RouteAdvisorDecision } from "./routeAdvisor.ts";

export type V6IntegrationMode = "off" | "observe" | "isolated";

export function resolveV6IntegrationMode(env: Readonly<Record<string, string | undefined>> = process.env): V6IntegrationMode {
  const raw = env.MODEL_ROUTER_V6_MODE;
  return raw === "observe" || raw === "isolated" ? raw : "off";
}

export interface GuardRequestLike {
  requestId?: string | null;
  metadata?: Record<string, unknown>;
  messages?: readonly unknown[];
  max_tokens?: number;
}

export interface V6GuardContext {
  now: number;
  requestId?: string | null;
}

export interface V6PreCallGuardOptions {
  /** Server-owned snapshot provider. Never derive a snapshot from request body, prompt, model price or permissions. */
  snapshot: (req: GuardRequestLike, ctx: V6GuardContext) => RouterSnapshot | Promise<RouterSnapshot>;
  /** Optional trusted V5 preflight inputs (command/env/failure/acceptance/context), supplied by the host. */
  guardInput?: (req: GuardRequestLike, ctx: V6GuardContext) => Partial<PreCallGuardInput>;
  /** Default isolated enforces the V6 proposal; observe only records the proposal while the normal path runs once. */
  mode?: "observe" | "isolated";
}

export interface V6PreCallGuardResult {
  schema: "tv6.preCallGuard.v1";
  mode: "observe" | "isolated";
  selectionEnforced: boolean;
  allow: boolean;
  code: string;
  category?: string;
  waitReason: string | null;
  nextResetAt: number | null;
  nextStep: string | null;
  providerCalls: 0;
  shadowDispatches: 0;
  billingStatus: "UNKNOWN";
  phasesRun: string[];
  v5Guard: V5GuardLike;
  proposal?: Proposal;
  decision?: Proposal;
  observationError?: string;
  routeRecommendation?: RouteAdvisorDecision;
}

function nextStepFor(action: string): string {
  switch (action) {
    case "WAIT":
      return "wait_until_retry_at";
    case "BLOCK":
      return "remediate_precondition";
    case "RECONCILE":
      return "query_status_and_reconcile";
    case "SUPERSEDED":
      return "refresh_snapshot_revision";
    case "DONE":
      return "stop_no_new_call";
    default:
      return "observe_only";
  }
}

function guardBlocked(
  base: Omit<V6PreCallGuardResult, "allow" | "code" | "waitReason" | "nextResetAt" | "nextStep">,
  code: string,
  waitReason: string,
  extra: Partial<V6PreCallGuardResult> = {},
): V6PreCallGuardResult {
  return {
    ...base,
    allow: false,
    code,
    waitReason,
    nextResetAt: null,
    nextStep: nextStepFor(code === "V5_PRECALL_BLOCKED" ? "BLOCK" : code),
    ...extra,
  };
}

/**
 * Builds a UniversalGateway.preCallGuard function. V5 evaluatePreCallGuard is evaluated first and its veto wins;
 * only then V6 routerHook/propose is consulted. It never calls a provider and never reserves budget itself.
 */
export function createV6PreCallGuard(options: V6PreCallGuardOptions): (req: GuardRequestLike, ctx: V6GuardContext) => Promise<V6PreCallGuardResult> {
  const mode = options.mode ?? "isolated";
  return async function v6PreCallGuard(req: GuardRequestLike, ctx: V6GuardContext): Promise<V6PreCallGuardResult> {
    const phasesRun: string[] = [];
    const base = {
      schema: "tv6.preCallGuard.v1" as const,
      mode,
      selectionEnforced: false,
      phasesRun,
      providerCalls: 0 as const,
      shadowDispatches: 0 as const,
      billingStatus: "UNKNOWN" as const,
      v5Guard: {},
    };
    let snapshot: RouterSnapshot | null = null;
    let snapshotError: string | null = null;
    try {
      const loaded = await options.snapshot(req, ctx);
      if (!loaded || typeof loaded !== "object") snapshotError = "V6_SNAPSHOT_UNAVAILABLE";
      else snapshot = loaded;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      snapshotError = message.startsWith("V6_SNAPSHOT_") ? message.slice(0, 160) : `V6_SNAPSHOT_ERROR:${message.slice(0, 140)}`;
    }
    const extra = options.guardInput ? options.guardInput(req, ctx) : {};
    const fallbackTaskId = typeof extra.taskId === "string" && extra.taskId.length
      ? extra.taskId
      : typeof req.requestId === "string" && req.requestId.length
        ? req.requestId
        : "unknown-task";
    const v5Input: PreCallGuardInput = snapshot
      ? {
          ...extra,
          requestId: ctx.requestId ?? req.requestId ?? extra.requestId ?? undefined,
          taskId: snapshot.task,
          revision: snapshot.rev,
          currentRevision: snapshot.current,
          canceled: snapshot.canceled,
          nowMs: ctx.now,
        }
      : {
          ...extra,
          requestId: ctx.requestId ?? req.requestId ?? extra.requestId ?? undefined,
          taskId: fallbackTaskId,
          nowMs: ctx.now,
        };
    phasesRun.push("v5_precall_guard");
    let evaluated: unknown;
    try {
      evaluated = evaluatePreCallGuard(v5Input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return guardBlocked({ ...base, v5Guard: {} }, "V5_GUARD_ERROR", message.slice(0, 180), { v5Guard: {} });
    }
    const guard: V5GuardLike = evaluated && typeof evaluated === "object" ? (evaluated as V5GuardLike) : {};
    if (guard.allow !== true) {
      return guardBlocked(
        { ...base, v5Guard: guard },
        typeof guard.code === "string" ? guard.code : "V5_PRECALL_BLOCKED",
        typeof guard.waitReason === "string" ? guard.waitReason : "V5 pre-call guard blocked",
        { v5Guard: guard, nextResetAt: typeof guard.nextResetAt === "number" && Number.isFinite(guard.nextResetAt) && guard.nextResetAt > 0 ? guard.nextResetAt : null, nextStep: typeof guard.nextStep === "string" ? guard.nextStep : nextStepFor("BLOCK") },
      );
    }
    if (!snapshot) {
      if (mode === "observe") {
        return {
          ...base,
          v5Guard: guard,
          allow: true,
          code: "V6_OBSERVE_OBSERVATION_UNAVAILABLE",
          waitReason: snapshotError ?? "server-owned snapshot unavailable",
          nextResetAt: null,
          nextStep: "normal_authorized_path_once",
          observationError: snapshotError ?? "V6_SNAPSHOT_UNAVAILABLE",
        };
      }
      return guardBlocked({ ...base, v5Guard: guard }, snapshotError ?? "V6_SNAPSHOT_UNAVAILABLE", "server-owned snapshot unavailable; isolated V6 mode fails closed", { v5Guard: guard });
    }
    phasesRun.push("v6_router_hook");
    const decision = routerHook(() => guard, snapshot, {});
    phasesRun.push("v6_propose");
    let routeRecommendation: RouteAdvisorDecision | undefined;
    if (snapshot.routeAdvisor) {
      phasesRun.push("v6_route_advisor");
      try {
        routeRecommendation = recommendRoute(snapshot.routeAdvisor);
      } catch {
        routeRecommendation = undefined;
      }
    }
    if (mode === "observe") {
      return {
        ...base,
        v5Guard: guard,
        allow: true,
        code: "V6_OBSERVE_ONLY",
        waitReason: null,
        nextResetAt: null,
        nextStep: "normal_authorized_path_once",
        proposal: decision.action === "PROPOSE" ? decision : undefined,
        decision,
        ...(routeRecommendation ? { routeRecommendation } : {}),
      };
    }
    if (decision.action === "PROPOSE") {
      if (snapshot.routeAdvisor?.enforceSafePolicy === true) {
        if (!routeRecommendation || routeRecommendation.decision !== "RECOMMEND" || routeRecommendation.recommendedRouteId !== decision.route) {
          return guardBlocked(
            { ...base, v5Guard: guard, decision, ...(routeRecommendation ? { routeRecommendation } : {}) },
            "ROUTE_ADVISOR_KEEP_CURRENT_POLICY",
            routeRecommendation ? `route advisor kept policy or recommended ${routeRecommendation.recommendedRouteId ?? "none"}` : "route advisor failed safely",
            { decision, nextStep: "keep_existing_policy", ...(routeRecommendation ? { routeRecommendation } : {}) },
          );
        }
      }
      return {
        ...base,
        v5Guard: guard,
        allow: true,
        code: "V6_PROPOSAL_ALLOWED",
        selectionEnforced: true,
        waitReason: null,
        nextResetAt: null,
        nextStep: "reserve_then_dispatch",
        proposal: decision,
        decision,
        ...(routeRecommendation ? { routeRecommendation } : {}),
      };
    }
    return guardBlocked(
      { ...base, v5Guard: guard, decision, ...(routeRecommendation ? { routeRecommendation } : {}) },
      decision.reason,
      decision.action === "WAIT" ? `wait:${decision.reason}` : `${decision.action}:${decision.reason}`,
      { decision, nextStep: nextStepFor(decision.action), ...(routeRecommendation ? { routeRecommendation } : {}) },
    );
  };
}

export interface SingleDispatchOutcome extends HostDispatchResult {
  chargedNanoUsd?: number | null;
  reason?: string;
  replayed?: boolean;
}

export interface SingleDispatchHostOptions {
  snapshot: (key: string) => RouterSnapshot | Promise<RouterSnapshot>;
  /**
   * Host-owned dispatch callback. Must perform the actual single provider/transport send attributed to the reservation.
   * For paid/shared work a persistent SQLite ledger (`ledger` or `ledgerPath`) is required; local Map alone is not a 2-PC lock.
   */
  dispatch: (key: string, proposal: ProposeDecision, meta: { reservationId: string | null; ledger: CostReservationLedger | null }) => Promise<SingleDispatchOutcome> | SingleDispatchOutcome;
  now?: () => number;
  idPrefix?: string;
  /** Persistent V23 ledger instance or SQLite path. Required for paid (ceiling > 0) proposals. */
  ledger?: CostReservationLedger;
  ledgerPath?: string;
  monthKey?: string;
  capNanoUsd?: number | null;
  enforceCap?: boolean;
  /** Optional fresh server authority recheck immediately before reservation and again before approving send. */
  authorize?: (key: string, proposal: ProposeDecision, snapshot: RouterSnapshot) => Promise<{ ok: boolean; reason?: string } | boolean> | { ok: boolean; reason?: string } | boolean;
  reservationKey?: (key: string, proposal: ProposeDecision) => string;
  providerId?: (key: string, proposal: ProposeDecision) => string;
  modelId?: (key: string, proposal: ProposeDecision) => string;
  bodyHash?: (key: string, proposal: ProposeDecision) => string;
}

export interface SingleDispatchHost extends V6Host {
  readonly ledger: CostReservationLedger | null;
  readonly ledgerPath: string | null;
  close(): void;
  reconcile(key: string, proposal: ProposeDecision, chargedNanoUsd: number): { ok: boolean; state?: string; code?: string; reason: string };
}

function digestProposal(key: string, proposal: ProposeDecision): string {
  return createHash("sha256").update(JSON.stringify([key, proposal.revision, proposal.route, proposal.providerId, proposal.group, proposal.destination.model, proposal.ceiling, proposal.expected, proposal.deadline, proposal.scope, proposal.project])).digest("hex");
}

function authorityStillMatches(snapshot: RouterSnapshot, key: string, proposal: ProposeDecision): boolean {
  if (snapshot.task !== key || snapshot.rev !== proposal.revision || snapshot.current !== proposal.revision || snapshot.canceled !== false) return false;
  if (snapshot.guard !== true || snapshot.permission !== true || snapshot.state !== "not_sent") return false;
  const fresh = propose(snapshot);
  return fresh.action === "PROPOSE" && fresh.route === proposal.route && fresh.providerId === proposal.providerId && fresh.destination.model === proposal.destination.model && fresh.group === proposal.group && fresh.ceiling === proposal.ceiling && fresh.expected === proposal.expected && fresh.deadline >= proposal.deadline;
}

/**
 * Host adapter for V6 bindHost.
 * - Paid proposals require a persistent V23 CostReservationLedger (SQLite, BEGIN IMMEDIATE). Without one, no paid work is sent.
 * - Rechecks server snapshot + proposal + optional authority callback before reservation and again before approveSend.
 * - Never dispatches on replay, sent, uncertain or released states; lost ACK / first-token drop becomes uncertain and requires reconcile.
 * - Local V5CallLifecycle Map is only a zero-ceiling (free) process-local ordering guard; it is NOT a cross-process/cross-PC lock.
 */
export function createSingleDispatchHost(options: SingleDispatchHostOptions): SingleDispatchHost {
  const now = options.now ?? Date.now;
  const ownedLedger = !options.ledger && options.ledgerPath ? new CostReservationLedger(options.ledgerPath, { now }) : null;
  const persistentLedger = options.ledger ?? ownedLedger;
  const localFreeLifecycles = new Map<string, V5CallLifecycle>();
  let seq = 0;
  const reservationKeyFor = (key: string, proposal: ProposeDecision): string => {
    const providerId = options.providerId ? options.providerId(key, proposal) : proposal.providerId;
    const modelId = options.modelId ? options.modelId(key, proposal) : proposal.destination.model;
    return options.reservationKey ? options.reservationKey(key, proposal) : `${key}#${proposal.revision}#${providerId}/${modelId}`;
  };
  const authCheck = async (key: string, proposal: ProposeDecision, snap: RouterSnapshot): Promise<{ ok: boolean; reason?: string }> => {
    if (!options.authorize) return { ok: true };
    try {
      const result = await options.authorize(key, proposal, snap);
      if (typeof result === "boolean") return { ok: result, ...(result ? {} : { reason: "AUTHORITY_RECHECK_REJECTED" }) };
      return { ok: result?.ok === true, ...(result?.reason ? { reason: result.reason } : {}) };
    } catch (error) {
      return { ok: false, reason: `AUTHORITY_RECHECK_ERROR:${String(error instanceof Error ? error.message : error).slice(0, 120)}` };
    }
  };
  const host: SingleDispatchHost = {
    isolated: true,
    ledger: persistentLedger,
    ledgerPath: options.ledgerPath ?? null,
    close(): void {
      if (ownedLedger) ownedLedger.close();
    },
    snapshot: (key: string): RouterSnapshot | Promise<RouterSnapshot> => options.snapshot(key),
    reconcile(key: string, proposal: ProposeDecision, chargedNanoUsd: number): { ok: boolean; state?: string; code?: string; reason: string } {
      if (!persistentLedger) return { ok: false, code: "PERSISTENT_LEDGER_REQUIRED", reason: "late-fee reconciliation requires the persistent V23 ledger" };
      const resKey = reservationKeyFor(key, proposal);
      try {
        const row = persistentLedger.getByIdempotencyKey(resKey);
        if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "no persistent reservation for key" };
        const r = persistentLedger.reconcile(row.reservationId, { chargedNanoUsd, billingSource: "provider_invoice_late_evidence", now: now() });
        return { ok: r.ok, ...(r.state ? { state: r.state } : {}), ...(r.code ? { code: r.code } : {}), reason: r.reason };
      } catch (error) {
        return { ok: false, code: "LEDGER_UNAVAILABLE", reason: String(error instanceof Error ? error.message : error).slice(0, 180) };
      }
    },
    compareAndDispatch: async (key: string, proposal: ProposeDecision): Promise<SingleDispatchOutcome> => {
      const deny = (reason: string, state: "not_sent" | "blocked" | "uncertain" = "not_sent"): SingleDispatchOutcome => ({ state, task: key, rev: proposal.revision, route: proposal.route, reason });
      const expired = typeof proposal.deadline === "number" && proposal.deadline > 0 && proposal.deadline < now();
      if (expired) return deny("PROPOSAL_DEADLINE_EXPIRED");
      // 1) Fresh authority recheck before any reservation.
      let snap: RouterSnapshot;
      try { snap = await options.snapshot(key); } catch { return deny("AUTHORITY_SNAPSHOT_UNAVAILABLE", "blocked"); }
      if (!authorityStillMatches(snap, key, proposal)) return deny("AUTHORITY_RECHECK_FAILED");
      const auth1 = await authCheck(key, proposal, snap);
      if (!auth1.ok) return deny(auth1.reason ?? "AUTHORITY_RECHECK_REJECTED");
      if (!persistentLedger) {
        // Local V5 lifecycle only for verified zero-ceiling/free work; paid work without shared record is never sent.
        if (proposal.ceiling > 0) return deny("PERSISTENT_LEDGER_REQUIRED");
        let life = localFreeLifecycles.get(key);
        if (!life) {
          life = new V5CallLifecycle({ logicalId: key, revision: proposal.revision, deadlineMs: proposal.deadline, costScope: "router-api-usd", quotaScope: "router-go" });
          localFreeLifecycles.set(key, life);
        }
        const pre = life.preflight(true);
        if (!pre.ok) return deny("FREE_LOCAL_LIFECYCLE_PRECHECK_FAILED", "blocked");
        const res = life.reserve(`${options.idPrefix ?? "v6c_rsv"}_${++seq}`);
        if (!res.ok) return deny("FREE_LOCAL_RESERVATION_FAILED");
        // Second fresh recheck before approving send (cancel/revision race protection).
        let snap2: RouterSnapshot;
        try { snap2 = await options.snapshot(key); } catch { life.reconcile({ chargedUsd: null, known: false, timing: "lost_ack" }); return deny("AUTHORITY_SNAPSHOT_UNAVAILABLE", "blocked"); }
        if (!authorityStillMatches(snap2, key, proposal)) { return deny("AUTHORITY_CHANGED_BEFORE_SEND"); }
        const auth2 = await authCheck(key, proposal, snap2);
        if (!auth2.ok) return deny(auth2.reason ?? "AUTHORITY_RECHECK_REJECTED");
        const sent = life.dispatch(now());
        if (!sent.ok) return deny(sent.code ?? "LOCAL_DISPATCH_ORDER_REJECTED");
        try {
          const result = await options.dispatch(key, proposal, { reservationId: null, ledger: null });
          if (result?.state === "accepted") return { ...result, task: key, rev: proposal.revision, route: proposal.route, reason: undefined };
          if (result?.state === "not_sent") return { state: "not_sent", task: key, rev: proposal.revision, route: proposal.route, ...(result.reason ? { reason: result.reason } : {}) };
          life.reconcile({ chargedUsd: null, known: false, timing: "lost_ack" });
          return deny("DISPATCH_UNCERTAIN_NO_RESEND", "uncertain");
        } catch {
          life.reconcile({ chargedUsd: null, known: false, timing: "lost_ack" });
          return deny("DISPATCH_LOST_ACK_NO_RESEND", "uncertain");
        }
      }
      // 2) Persistent shared ledger reservation (atomic BEGIN IMMEDIATE SQLite).
      const providerId = options.providerId ? options.providerId(key, proposal) : proposal.providerId;
      const modelId = options.modelId ? options.modelId(key, proposal) : proposal.destination.model;
      const bodyHash = options.bodyHash ? options.bodyHash(key, proposal) : digestProposal(key, proposal);
      let reserved;
      try {
        reserved = persistentLedger.reserve({
          monthKey: options.monthKey,
          taskId: key,
          attemptId: `${key}#rev${proposal.revision}#${providerId}/${modelId}`,
          traceId: key,
          origin: "router-v6c-single-dispatch",
          idempotencyKey: reservationKeyFor(key, proposal),
          bodyHash,
          providerId,
          modelId,
          priceVersion: `v6.rev${proposal.revision}`,
          upperBoundNanoUsd: proposal.ceiling,
          additionalFixedNanoUsd: 0,
          isFree: proposal.ceiling === 0,
          billingSource: "router_api_catalog_proxy",
          reason: "V6 single dispatch reservation",
        }, { capNanoUsd: options.capNanoUsd ?? null, enforceCap: options.enforceCap === true, now: now() });
      } catch (error) {
        return deny(`LEDGER_UNAVAILABLE:${String(error instanceof Error ? error.message : error).slice(0, 120)}`, "blocked");
      }
      if (!reserved.ok || !reserved.reservationId) return deny(`RESERVATION_DENIED:${reserved.code ?? "LEDGER"}:${String(reserved.reason ?? "").slice(0, 100)}`);
      if (reserved.replay) {
        if (reserved.state === "settled") return { state: "accepted", task: key, rev: proposal.revision, route: proposal.route, replayed: true };
        if (reserved.state === "released") return deny("PRIOR_RESERVATION_RELEASED_USE_NEW_KEY");
        return deny(`PRIOR_RESERVATION_STATE_${String(reserved.state ?? "UNKNOWN").toUpperCase()}_NO_RESEND`, "uncertain");
      }
      const reservationId = reserved.reservationId;
      // 3) Fresh authority recheck immediately before approving send.
      let snap2: RouterSnapshot;
      try { snap2 = await options.snapshot(key); } catch {
        persistentLedger.release(reservationId, { now: now(), reason: "pre-send authority snapshot unavailable" });
        return deny("AUTHORITY_SNAPSHOT_UNAVAILABLE_BEFORE_SEND", "blocked");
      }
      if (!authorityStillMatches(snap2, key, proposal)) {
        persistentLedger.release(reservationId, { now: now(), reason: "pre-send authority changed/canceled" });
        return deny("AUTHORITY_CHANGED_BEFORE_SEND");
      }
      const auth2 = await authCheck(key, proposal, snap2);
      if (!auth2.ok) {
        persistentLedger.release(reservationId, { now: now(), reason: `pre-send authority rejected: ${auth2.reason ?? ""}`.slice(0, 160) });
        return deny(auth2.reason ?? "AUTHORITY_RECHECK_REJECTED");
      }
      let approved;
      try { approved = persistentLedger.approveSend(reservationId, { now: now() }); } catch {
        return deny("LEDGER_SEND_APPROVAL_ERROR", "uncertain");
      }
      if (!approved.ok) {
        if (approved.state === "sent") return deny("RESERVATION_ALREADY_SENT_NO_RESEND", "uncertain");
        try { persistentLedger.release(reservationId, { now: now(), reason: "send approval failed" }); } catch {}
        return deny(`SEND_APPROVAL_DENIED:${approved.code ?? approved.reason}`.slice(0, 160));
      }
      // 4) Single dispatch with the shared reservation; lost ACK/uncertain outcome holds reservation, no resend.
      try {
        const result = await options.dispatch(key, proposal, { reservationId, ledger: persistentLedger });
        if (result?.state === "accepted") {
          const charged = typeof result.chargedNanoUsd === "number" && Number.isFinite(result.chargedNanoUsd) && result.chargedNanoUsd >= 0 ? Math.ceil(result.chargedNanoUsd) : null;
          try {
            const settled = persistentLedger.settle(reservationId, { chargedNanoUsd: charged, billingSource: charged === null ? "unknown" : "provider_evidence", reason: charged === null ? "send accepted; billing unknown pending invoice" : "send accepted with provider evidence", now: now() });
            return { state: "accepted", task: key, rev: proposal.revision, route: proposal.route, ledgerState: settled.state, costKnown: charged !== null, reason: undefined } as SingleDispatchOutcome;
          } catch {
            // send already happened; keep accepted but ledger remains sent/unknown; reconcile path still available
            return { state: "accepted", task: key, rev: proposal.revision, route: proposal.route, ledgerState: "sent", costKnown: false } as SingleDispatchOutcome;
          }
        }
        if (result?.state === "not_sent") {
          try { persistentLedger.release(reservationId, { now: now(), reason: "host confirmed not sent" }); } catch {}
          return { state: "not_sent", task: key, rev: proposal.revision, route: proposal.route, ...(result.reason ? { reason: result.reason } : {}) };
        }
        try { persistentLedger.markUncertain(reservationId, { now: now(), reason: "dispatch outcome uncertain/lost ACK" }); } catch {}
        return deny("DISPATCH_UNCERTAIN_NO_RESEND", "uncertain");
      } catch {
        try { persistentLedger.markUncertain(reservationId, { now: now(), reason: "dispatch threw or lost ACK" }); } catch {}
        return deny("DISPATCH_LOST_ACK_NO_RESEND", "uncertain");
      }
    },
  };
  return host;
}

export type CoverageLabel = "router" | "opencode-go" | "opencode-zen" | "direct-provider" | "unknown";

export interface CoverageRecord {
  viaRouter: boolean;
  label?: CoverageLabel;
  providerId?: string;
  modelId?: string;
  at?: number;
}

export interface CoverageSummary {
  schema: "tv6.coverage.v1";
  total: number;
  viaRouter: number;
  outOfRouter: number;
  coverageRate: number | null;
  outOfRouterRate: number | null;
  byLabel: Record<string, { total: number; viaRouter: number }>;
  directGoZenOutOfRouter: number;
  managedByRouterClaimed: boolean;
  contentStored: false;
  note: string;
}

/**
 * Content-free coverage observer. It stores only routing occurrence counters and optional opaque provider/model ids.
 * Direct OpenCode Go, OpenCode Zen and direct provider calls are explicitly out-of-router and never counted as
 * Router-managed traffic. The observer never sends telemetry and never reads prompts, replies, keys or code.
 */
export class CoverageObserver {
  private readonly events: CoverageRecord[] = [];
  private readonly maxEvents: number;
  constructor(opts: { maxEvents?: number } = {}) {
    this.maxEvents = Math.max(1, Math.min(100000, Math.floor(opts.maxEvents ?? 10000)));
  }
  record(event: CoverageRecord): void {
    if (this.events.length >= this.maxEvents) this.events.shift();
    const label = event.label ?? (event.viaRouter ? "router" : "unknown");
    this.events.push({
      viaRouter: event.viaRouter === true,
      label,
      ...(typeof event.providerId === "string" ? { providerId: event.providerId.slice(0, 80) } : {}),
      ...(typeof event.modelId === "string" ? { modelId: event.modelId.slice(0, 120) } : {}),
      ...(typeof event.at === "number" && Number.isFinite(event.at) ? { at: event.at } : {}),
    });
  }
  /** Records direct OpenCode Go / Zen access observed by the host outside Router; always viaRouter=false. */
  recordDirectClientAccess(kind: "opencode-go" | "opencode-zen" | "direct-provider", modelId?: string, at?: number): void {
    this.record({ viaRouter: false, label: kind, providerId: kind, ...(typeof modelId === "string" ? { modelId } : {}), ...(typeof at === "number" ? { at } : {}) });
  }
  summary(): CoverageSummary {
    const byLabel: Record<string, { total: number; viaRouter: number }> = {};
    for (const e of this.events) {
      const key = e.label ?? "unknown";
      const row = byLabel[key] ?? { total: 0, viaRouter: 0 };
      row.total += 1;
      if (e.viaRouter) row.viaRouter += 1;
      byLabel[key] = row;
    }
    const total = this.events.length;
    const via = this.events.filter((e) => e.viaRouter).length;
    const rate = metricsCoverage(this.events);
    const directGoZen = this.events.filter((e) => e.viaRouter === false && (e.label === "opencode-go" || e.label === "opencode-zen")).length;
    return {
      schema: "tv6.coverage.v1",
      total,
      viaRouter: via,
      outOfRouter: total - via,
      coverageRate: rate,
      outOfRouterRate: total > 0 ? (total - via) / total : null,
      byLabel,
      directGoZenOutOfRouter: directGoZen,
      managedByRouterClaimed: false,
      contentStored: false,
      note: "Descriptive routing coverage only; out-of-router OpenCode Go, OpenCode Zen and direct provider calls are not counted as Router-managed traffic or Router savings.",
    };
  }
}
