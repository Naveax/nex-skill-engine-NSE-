/**
 * TV5-R-1225: direct pre-call decision pipeline and explicit call lifecycle state machine.
 * No provider calls in this module; gateway may invoke the guard before any reservation/dispatch.
 */
import { preflightPowerShellCommand, preflightEnvironment } from "./preflight.ts";
import { decideNextModelTurn, selectContext, evaluateScopeCompletion, TaskGenerationManager, FailureMemoryStore } from "./localDecisions.ts";

export interface PreCallGuardInput {
  requestId?: string; taskId: string; revision?: number; currentRevision?: number; canceled?: boolean;
  command?: string | null; shellType?: string; env?: any | null; failure?: any | null; failureStore?: FailureMemoryStore | null;
  taskClass?: string; critical?: boolean; candidates?: any[] | null; minSamples?: number;
  context?: { projectId: string; taskProjectId: string; revision: number; taskRevision: number; candidates: any[] } | null;
  acceptance?: { goal: string; acceptance: any[]; extraIdeas?: string[]; queuedUserTasks?: string[] } | null;
  nowMs?: number;
}
export function evaluatePreCallGuard(input: PreCallGuardInput): any {
  const phasesRun: string[] = []; const base = { schema: "tv5.preCallGuard.v1", requestId: input.requestId ?? null, taskId: input.taskId, revision: input.revision ?? 1, phasesRun, providerCalls: 0, shadowDispatches: 0, reservationDelta: 0, actualCostUsd: null, billingStatus: "UNKNOWN" };
  const finish = (allow: boolean, code: string, extra: Record<string, any> = {}) => ({ ...base, allow, code, waitReason: allow ? null : (extra.waitReason ?? code), nextResetAt: extra.nextResetAt ?? null, nextStep: extra.nextStep ?? (allow ? "continue_to_reservation" : "wait_or_remediate"), ...extra, providerCalls: 0, shadowDispatches: 0 });
  // 1 task identity/generation
  phasesRun.push("task_generation");
  if (!input.taskId || !input.taskId.trim()) return finish(false, "TASK_ID_REQUIRED", { waitReason: "missing task identity" });
  if (input.canceled === true) return finish(false, "TASK_CANCELED", { waitReason: "task canceled by confirmed revision" });
  if (input.currentRevision !== undefined && input.revision !== undefined && Number(input.revision) !== Number(input.currentRevision)) return finish(false, "STALE_TASK_REVISION", { waitReason: `task revision ${input.revision} stale vs ${input.currentRevision}` });
  // 2 command preflight (parse only)
  if (input.command !== undefined && input.command !== null) {
    phasesRun.push("command_preflight");
    const cp = preflightPowerShellCommand(String(input.command), { shellType: input.shellType });
    if (!cp.ok) return finish(false, cp.code, { waitReason: cp.firstError?.message ?? "command parse failed", commandPreflight: cp, modelTurnsRequired: 0, commandRejectedIsTaskSuccess: false });
  }
  // 3 environment/permission preflight
  if (input.env) {
    phasesRun.push("env_preflight");
    const ep = preflightEnvironment(input.env);
    if (!ep.allow) return finish(false, ep.code, { waitReason: ep.reasons.join("; "), envPreflight: ep });
  }
  // 4 failed-solution memory
  if (input.failure) {
    phasesRun.push("failure_memory");
    const store = input.failureStore ?? new FailureMemoryStore({ now: () => Number(input.nowMs ?? Date.now()) });
    const dec = store.shouldAttempt({ ...input.failure, nowMs: input.nowMs });
    if (!dec.allow) return finish(false, dec.code, { waitReason: "same ineffective attempt has no new evidence", failureDecision: dec, failureMemorySave: "repeat_suppressed" });
  }
  // 5 scope completion
  if (input.acceptance) {
    phasesRun.push("scope_stop");
    const sc = evaluateScopeCompletion(input.acceptance);
    if (sc.done) return finish(false, "DONE_NO_NEW_MODEL_CALL", { waitReason: "goal and required acceptance verified; extra ideas backlog only", scopeDecision: sc });
  }
  // 6 local turn recommendation (observation/recommendation only; never calls alternative)
  if (Array.isArray(input.candidates)) {
    phasesRun.push("turn_decision");
    const td = decideNextModelTurn({ taskClass: input.taskClass ?? "general", critical: input.critical === true, candidates: input.candidates, minSamples: input.minSamples });
    if (td.decision === "UNKNOWN_SAFE_EXISTING_POLICY" && td.recommendedCandidateId === null) return finish(false, "LOCAL_TURN_UNKNOWN_WAIT", { waitReason: td.reason, turnDecision: td });
  }
  // 7 context selection
  if (input.context) {
    phasesRun.push("context_selection");
    const cs = selectContext(input.context);
    if (!cs.ok) return finish(false, cs.code, { waitReason: "no authorized current-project context", contextDecision: cs });
  }
  return finish(true, "PRECALL_ALLOW", { nextStep: "reserve_then_dispatch" });
}

export type LifecycleStateV5 = "INIT" | "PREFLIGHT_OK" | "RESERVED" | "SENT" | "STREAMING" | "SETTLED" | "UNCERTAIN" | "RELEASED" | "CANCELED";
export class V5CallLifecycle {
  readonly logicalId: string; readonly revision: number; readonly deadlineMs: number | null; readonly costScope: string; readonly quotaScope: string;
  state: LifecycleStateV5 = "INIT"; history: Array<{ event: string; state: LifecycleStateV5; detail?: string }> = [];
  reservationId: string | null = null; streamChunks = 0; resultWritten = false; providerSends = 0; shadowSends = 0;
  constructor(input: { logicalId: string; revision: number; deadlineMs?: number | null; costScope?: string; quotaScope?: string }) {
    this.logicalId = String(input.logicalId); this.revision = Number(input.revision); this.deadlineMs = input.deadlineMs ?? null; this.costScope = String(input.costScope ?? "router-api-usd"); this.quotaScope = String(input.quotaScope ?? "router-go");
  }
  private move(event: string, state: LifecycleStateV5, detail?: string) { this.state = state; this.history.push({ event, state, detail }); return { ok: true, state, logicalId: this.logicalId, revision: this.revision }; }
  private fail(event: string, code: string, detail?: string) { this.history.push({ event, state: this.state, detail: `${code}:${detail ?? ""}` }); return { ok: false, code, state: this.state, logicalId: this.logicalId, revision: this.revision }; }
  preflight(ok: boolean, reason = ""): any { if (this.state !== "INIT") return this.fail("preflight", "INVALID_STATE"); if (!ok) return this.fail("preflight", "PRECALL_BLOCKED", reason); return this.move("preflight", "PREFLIGHT_OK"); }
  reserve(reservationId: string): any { if (this.state !== "PREFLIGHT_OK") return this.fail("reserve", "ORDER_VIOLATION_RESERVE_AFTER_" + this.state); if (!reservationId) return this.fail("reserve", "RESERVATION_ID_REQUIRED"); this.reservationId = reservationId; return this.move("reserve", "RESERVED"); }
  dispatch(nowMs: number): any { if (this.state !== "RESERVED") return this.fail("dispatch", "ORDER_VIOLATION_DISPATCH_AFTER_" + this.state); if (this.deadlineMs !== null && nowMs > this.deadlineMs) return this.fail("dispatch", "DEADLINE_EXCEEDED"); this.providerSends += 1; return this.move("dispatch", "SENT"); }
  streamStarted(nowMs: number): any { if (!["SENT", "STREAMING"].includes(this.state)) return this.fail("stream", "ORDER_VIOLATION_STREAM_AFTER_" + this.state); if (this.deadlineMs !== null && nowMs > this.deadlineMs) return this.fail("stream", "STREAM_DEADLINE_EXCEEDED"); this.streamChunks += 1; return this.move("stream_start", "STREAMING", `chunk=${this.streamChunks}`); }
  cancel(nowMs: number): any {
    if (this.state === "RESERVED") return this.move("cancel", "RELEASED", "pre-send cancel: reservation released safely; no provider send");
    if (["SENT", "STREAMING"].includes(this.state)) { return { ...this.move("cancel", "UNCERTAIN", "post-send/post-stream cancel: uncertain hold; no auto retry/resend"), reconcileRequired: true, resends: 0 }; }
    return this.fail("cancel", "INVALID_CANCEL_STATE");
  }
  reconcile(input: { chargedUsd: number | null; known: boolean; timing?: "ack" | "timeout" | "lost_ack" }): any {
    if (!["SENT", "STREAMING", "UNCERTAIN"].includes(this.state)) return this.fail("reconcile", "ORDER_VIOLATION_RECONCILE_AFTER_" + this.state);
    if (input.known !== true || input.chargedUsd === null || !Number.isFinite(input.chargedUsd)) return this.move("reconcile", "UNCERTAIN", "unknown charge; hold retained; no second send");
    return this.move("reconcile", "SETTLED", `charged=${input.chargedUsd}`);
  }
  writeResult(generation: number, nowMs: number): any {
    if (generation !== this.revision) return this.fail("write_result", "STALE_WORKER_RESULT_NO_WRITE", "generation mismatch; reconcile send state");
    if (this.state !== "SETTLED" && this.state !== "RELEASED") return this.fail("write_result", "RESULT_BEFORE_FINAL_RECONCILIATION");
    if (this.deadlineMs !== null && nowMs > this.deadlineMs) return this.fail("write_result", "RESULT_DEADLINE_EXCEEDED");
    if (this.resultWritten) return this.fail("write_result", "DUPLICATE_RESULT_WRITE_BLOCKED");
    this.resultWritten = true; return this.move("write_result", this.state, "result written once");
  }
  snapshot(): any { return { logicalId: this.logicalId, revision: this.revision, state: this.state, reservationId: this.reservationId, streamChunks: this.streamChunks, providerSends: this.providerSends, shadowSends: this.shadowSends, resultWritten: this.resultWritten, history: this.history.map((h) => ({ ...h })) }; }
}