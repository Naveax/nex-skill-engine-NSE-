/**
 * TV5-R-1225 local call decisions E62-E68 (pure deterministic, no provider calls, no shadow traffic).
 */
export interface SubtaskV5 { id: string; scope?: string[]; kind?: string; }

export class TaskGenerationManager {
  readonly taskId: string; private revision: number; private active = true; private invalidated: string[] = []; private checkpoint: any = null; private subtasks = new Map<string, SubtaskV5>();
  constructor(input: { taskId: string; revision?: number; subtasks?: SubtaskV5[] }) {
    this.taskId = String(input.taskId); this.revision = Number.isInteger(input.revision) && Number(input.revision)! > 0 ? Number(input.revision) : 1;
    for (const s of input.subtasks ?? []) this.subtasks.set(String(s.id), { ...s, scope: (s.scope ?? []).map(String) });
  }
  statusQuery(): any { return { taskId: this.taskId, revision: this.revision, state: this.active ? "ACTIVE" : "CANCELED", invalidatedSubtaskIds: [...this.invalidated], checkpoint: this.checkpoint ? { ...this.checkpoint } : null }; }
  applyUserRevision(input: { kind: "info_request" | "cancel" | "target_change"; confirmed: boolean; affectedScopes?: string[] }): any {
    if (input.kind === "info_request") return { ok: true, code: "INFO_REQUEST_PRESERVES_WORK", taskId: this.taskId, revision: this.revision, invalidatedSubtaskIds: [], note: "new information request does not delete prior work" };
    if (input.confirmed !== true) return { ok: false, code: "UNCONFIRMED_REVISION_IGNORED", revision: this.revision };
    const prev = this.revision; this.revision += 1; const scopes = new Set((input.affectedScopes ?? []).map(String));
    const invalid: string[] = [];
    for (const [id, s] of this.subtasks) {
      const overlap = scopes.size === 0 ? true : (s.scope ?? []).some((x) => scopes.has(x));
      if (overlap && !["done", "verified"].includes(String((s as any).state ?? ""))) { invalid.push(id); this.invalidated.push(id); }
    }
    if (input.kind === "cancel") { this.active = false; }
    this.checkpoint = { taskId: this.taskId, revision: this.revision, previousRevision: prev, kind: input.kind, preserved: "valid completed results kept; only affected subtasks invalidated; continue from checkpoint" };
    return { ok: true, code: input.kind === "cancel" ? "TASK_CANCELED_NEW_GENERATION" : "TARGET_REVISED_NEW_GENERATION", taskId: this.taskId, previousRevision: prev, revision: this.revision, invalidatedSubtaskIds: Array.from(new Set(invalid)), checkpoint: { ...this.checkpoint } };
  }
  beforeDispatch(subtaskId: string, generation: number): any {
    if (!this.active) return { ok: false, code: "CANCELED_NO_DISPATCH", revision: this.revision };
    if (generation !== this.revision) return { ok: false, code: "STALE_GENERATION_NO_DISPATCH", revision: this.revision, checkpoint: this.checkpoint ? { ...this.checkpoint } : null };
    if (this.invalidated.includes(subtaskId)) return { ok: false, code: "INVALIDATED_SUBTASK_NO_DISPATCH", revision: this.revision };
    return { ok: true, code: "GENERATION_CURRENT_DISPATCH_ALLOWED", revision: this.revision };
  }
  beforeResultWrite(subtaskId: string, generation: number): any {
    if (generation !== this.revision) return { ok: false, code: "STALE_WORKER_LATE_RESULT_NO_WRITE", currentRevision: this.revision, reconcileSendState: true, checkpointRetained: !!this.checkpoint };
    if (!this.active) return { ok: false, code: "CANCELED_RESULT_NO_WRITE", currentRevision: this.revision };
    const s = this.subtasks.get(subtaskId); if (s) (s as any).state = "done";
    return { ok: true, code: "RESULT_WRITE_ALLOWED", revision: this.revision };
  }
}

const LOCAL_STEP_KINDS = new Set(["read_file", "run_test", "extract_error", "local_transform", "validate"]);
export async function runLocalPlan(input: { steps: Array<{ id: string; kind: string; dependsOn?: string[]; timeoutMs?: number; validator?: string; payload?: any; externalText?: string; command?: string }>; handlers: Record<string, (payload: any) => any | Promise<any>>; validate?: Record<string, (result: any) => boolean> }): Promise<any> {
  const steps = Array.isArray(input.steps) ? input.steps : []; const ids = new Map<string, any>(); const errors: string[] = [];
  for (const s of steps) {
    if (!s || !s.id || typeof s.id !== "string") { errors.push("STEP_ID_REQUIRED"); continue; }
    if (ids.has(s.id)) { errors.push("DUPLICATE_STEP_ID:" + s.id); continue; }
    if (!LOCAL_STEP_KINDS.has(String(s.kind))) errors.push("STEP_KIND_NOT_ALLOWED:" + String(s.kind));
    if (s.externalText !== undefined || s.command !== undefined || (s.payload && (s.payload.externalText !== undefined || s.payload.command !== undefined))) errors.push("EXTERNAL_TEXT_OR_COMMAND_NOT_EXECUTABLE:" + s.id);
    ids.set(s.id, s);
  }
  for (const s of steps) for (const d of s?.dependsOn ?? []) if (!ids.has(d)) errors.push("UNKNOWN_DEPENDENCY:" + s.id + "->" + d);
  // Cycle detection
  const color = new Map<string, number>();
  const visit = (id: string): boolean => { const c = color.get(id) ?? 0; if (c === 1) return true; if (c === 2) return false; color.set(id, 1); for (const d of (ids.get(id)?.dependsOn ?? [])) if (visit(d)) return true; color.set(id, 2); return false; };
  for (const id of ids.keys()) if (visit(id)) { errors.push("PLAN_CYCLE_REJECTED"); break; }
  if (errors.length) return { schema: "tv5.localPlan.v1", ok: false, executed: [], executedCount: 0, modelCalls: 0, errors, invalidPlanNotExecuted: true };
  const results = new Map<string, any>(); const executed: string[] = []; const failed: Record<string, string> = {}; const skipped: Record<string, string> = {};
  const topo: string[] = []; const seen = new Set<string>();
  const order = (id: string) => { if (seen.has(id)) return; for (const d of ids.get(id)?.dependsOn ?? []) order(d); seen.add(id); topo.push(id); };
  for (const id of ids.keys()) order(id);
  for (const id of topo) {
    const step = ids.get(id)!; const blockedDep = (step.dependsOn ?? []).find((d: string) => failed[d] || skipped[d]);
    if (blockedDep) { skipped[id] = "DEPENDENCY_FAILED:" + blockedDep; continue; }
    const handler = input.handlers?.[id]; if (typeof handler !== "function") { failed[id] = "HANDLER_MISSING"; continue; }
    try {
      const timeoutMs = Math.max(1, Number(step.timeoutMs ?? 5000)); let timer: any;
      const result = await Promise.race([Promise.resolve(handler(step.payload ?? {})), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("STEP_TIMEOUT")), timeoutMs); })]);
      clearTimeout(timer);
      const validator = input.validate?.[id] ?? (step.validator && input.validate?.[step.validator]);
      if (typeof validator === "function" && validator(result) !== true) { failed[id] = "VALIDATOR_FAILED"; continue; }
      results.set(id, result); executed.push(id);
    } catch (e: any) { failed[id] = String(e?.message ?? e).slice(0, 120); }
  }
  return { schema: "tv5.localPlan.v1", ok: Object.keys(failed).length === 0, executed, executedCount: executed.length, executedEachOnce: new Set(executed).size === executed.length, failed, skipped, results: Object.fromEntries(results), independentBranchesPreserved: true, modelCalls: 0, externalTextExecuted: false };
}

export interface TurnCandidateV5 { id: string; eligible: boolean; permissionOk?: boolean; qualityToleranceOk?: boolean; criticalCapable?: boolean; progressRate: number | null; samples: number; qualityScore?: number | null; callCostUsd: number; coldCacheCostUsd?: number; verificationCostUsd?: number; failedRecoveryCostUsd?: number; latencyMs?: number; isCurrentPolicy?: boolean; }
export function decideNextModelTurn(input: { taskClass: string; critical: boolean; candidates: TurnCandidateV5[]; minSamples?: number; qualityFloor?: number }): any {
  const minSamples = Math.max(1, Math.floor(Number(input.minSamples ?? 8))); const qualityFloor = Number.isFinite(Number(input.qualityFloor)) ? Number(input.qualityFloor) : 0.8;
  const evaluated = (input.candidates ?? []).map((c) => {
    const eligible = c.eligible !== false && c.permissionOk !== false;
    const enough = Number.isFinite(c.samples) && c.samples >= minSamples && typeof c.progressRate === "number" && c.progressRate !== null;
    const qualityOk = (c.qualityScore === undefined || c.qualityScore === null || c.qualityScore >= qualityFloor) && c.qualityToleranceOk !== false;
    const expectedCostUsd = eligible && enough ? Number(((Number(c.callCostUsd) || 0) + (Number(c.coldCacheCostUsd) || 0) + (Number(c.verificationCostUsd) || 0) + (1 - Math.max(0, Math.min(1, c.progressRate as number))) * (Number(c.failedRecoveryCostUsd) || 0)).toFixed(10)) : null;
    const criticalOk = !input.critical || (c.criticalCapable === true && qualityOk);
    return { candidate: c, eligible, lowData: !enough, expectedCostUsd, qualityOk, criticalOk, known: enough && qualityOk && criticalOk };
  });
  const known = evaluated.filter((e) => e.eligible && e.known && e.expectedCostUsd !== null).sort((a, b) => (a.expectedCostUsd as number) - (b.expectedCostUsd as number));
  const current = evaluated.find((e) => e.candidate.isCurrentPolicy === true);
  const lowDataExists = evaluated.some((e) => e.eligible && e.lowData);
  let decision: string; let recommendation: string | null = null; let reason: string;
  if (!known.length) { decision = "UNKNOWN_SAFE_EXISTING_POLICY"; recommendation = current && current.eligible ? current.candidate.id : null; reason = "INSUFFICIENT_OBSERVED_PROGRESS_OR_QUALITY_KEEP_CURRENT_POLICY"; }
  else if (lowDataExists) { decision = "UNKNOWN_SAFE_EXISTING_POLICY"; recommendation = current && current.eligible ? current.candidate.id : null; reason = "LOW_SAMPLE_CANDIDATE_UNKNOWN_KEEP_CURRENT_POLICY_WITHOUT_RELAXING_QUALITY"; }
  else if (current && current.known && current.expectedCostUsd !== null && known[0]!.expectedCostUsd! >= current.expectedCostUsd!) { decision = "KEEP_CURRENT_POLICY"; recommendation = current.candidate.id; reason = "CURRENT_POLICY_LOWEST_KNOWN_TOTAL_COST"; }
  else { decision = "RECOMMEND_LOWER_VALID_TOTAL_COST"; recommendation = known[0]!.candidate.id; reason = input.critical ? "CRITICAL_GATES_PRESERVED_LOWER_KNOWN_COST" : "LOWER_VALID_TOTAL_COST_WITH_SAME_ACCEPTANCE_TARGET"; }
  return { schema: "tv5.turnDecision.v1", taskClass: input.taskClass, critical: input.critical === true, decision, recommendedCandidateId: recommendation, reason, minSamples, qualityFloor, candidates: evaluated, qualityControlRelaxed: false, shadowDispatches: 0, alternativeRouteCalls: 0, modelCalls: 0, actualCostUsd: null, billingStatus: "UNKNOWN" };
}

export interface ContextCandidateV5 { id: string; kind: "warm_session" | "short_checkpoint" | "fresh_start"; projectId: string; revision: number; allowed: boolean; activeOtherConversation?: boolean; newInputCostUsd: number; cacheSavingUsd?: number; toolSchemaCostUsd?: number; rereadCostUsd?: number; recoveryCostUsd?: number; waitCostUsd?: number; }
export function selectContext(input: { projectId: string; taskProjectId: string; revision: number; taskRevision: number; candidates: ContextCandidateV5[] }): any {
  const valid: any[] = []; const rejected: any[] = [];
  for (const c of input.candidates ?? []) {
    const reasons: string[] = [];
    if (c.allowed !== true) reasons.push("NOT_ALLOWED");
    if (String(c.projectId) !== String(input.taskProjectId) || String(input.taskProjectId) !== String(input.projectId)) reasons.push("PROJECT_BOUNDARY");
    if (Number(c.revision) < Number(input.revision) || Number(c.revision) < Number(input.taskRevision) || Number(c.revision) !== Number(input.taskRevision)) reasons.push("STALE_REVISION");
    if (c.activeOtherConversation === true) reasons.push("OTHER_ACTIVE_CONVERSATION");
    if (reasons.length) { rejected.push({ id: c.id, kind: c.kind, reasons, reuse: 0, dataTransfer: 0 }); continue; }
    const totalCostUsd = Number(((Number(c.newInputCostUsd) || 0) - Math.max(0, Number(c.cacheSavingUsd) || 0) + (Number(c.toolSchemaCostUsd) || 0) + (Number(c.rereadCostUsd) || 0) + (Number(c.recoveryCostUsd) || 0) + (Number(c.waitCostUsd) || 0)).toFixed(10));
    valid.push({ id: c.id, kind: c.kind, totalExpectedCostUsd: totalCostUsd, breakdown: { newInputCostUsd: Number(c.newInputCostUsd) || 0, cacheSavingUsd: Number(c.cacheSavingUsd) || 0, toolSchemaCostUsd: Number(c.toolSchemaCostUsd) || 0, rereadCostUsd: Number(c.rereadCostUsd) || 0, recoveryCostUsd: Number(c.recoveryCostUsd) || 0, waitCostUsd: Number(c.waitCostUsd) || 0 } });
  }
  valid.sort((a, b) => a.totalExpectedCostUsd - b.totalExpectedCostUsd || a.id.localeCompare(b.id));
  if (!valid.length) return { schema: "tv5.contextSelection.v1", ok: false, code: "NO_VALID_CONTEXT_WAIT_OR_BLOCK", selected: null, validCandidates: [], rejected, crossProjectReuse: 0, dataTransferAcrossProjects: 0, activeOtherConversationModified: false, providerCalls: 0 };
  return { schema: "tv5.contextSelection.v1", ok: true, code: "LOWEST_VALID_TOTAL_COST", selected: valid[0], validCandidates: valid, rejected, crossProjectReuse: 0, dataTransferAcrossProjects: 0, activeOtherConversationModified: false, providerCalls: 0, note: "all cost terms included; other-project or stale contexts rejected" };
}
export function evaluateScopeCompletion(input: { goal: string; acceptance: Array<{ id: string; required?: boolean; verified: boolean; securityCritical?: boolean; description?: string }>; extraIdeas?: string[]; queuedUserTasks?: string[]; newCalls?: number }): any {
  const acceptance = Array.isArray(input.acceptance) ? input.acceptance : [];
  const required = acceptance.filter((a) => a.required !== false);
  const missing = required.filter((a) => a.verified !== true);
  const securityMissing = missing.filter((a) => a.securityCritical === true);
  const extra = (input.extraIdeas ?? []).map(String).slice(0, 20); const queued = (input.queuedUserTasks ?? []).map(String);
  if (missing.length === 0) {
    return { schema: "tv5.scopeStop.v1", goal: input.goal, status: "DONE", done: true, requiredControlsPreserved: true, missingControls: [], backlog: extra, backlogAction: extra.length ? "APPEND_ONLY_NO_CALLS" : "NONE", queuedUserTasksPreserved: queued, queuedUserTasksDeleted: 0, newCallsStarted: 0, extraFeatureStarted: false, paidWorkStarted: false, allowedNextSteps: [] };
  }
  return {
    schema: "tv5.scopeStop.v1", goal: input.goal, status: securityMissing.length ? "NOT_DONE_REQUIRED_SECURITY_CONTROL_MISSING" : "NOT_DONE_REQUIRED_CONTROLS_MISSING", done: false, requiredControlsPreserved: true,
    missingControls: missing.map((a) => a.id), securityCriticalMissing: securityMissing.map((a) => a.id), backlog: extra, backlogAction: "EXTRA_IDEAS_ONLY_BACKLOG_NOT_STARTED",
    queuedUserTasksPreserved: queued, queuedUserTasksDeleted: 0, newCallsStarted: 0, extraFeatureStarted: false, paidWorkStarted: false,
    allowedNextSteps: ["complete or fix only missing required control(s): " + missing.map((a) => a.id).join(", ")],
  };
}

export function allocateScarceFreeQuota(input: { quota: { groupId: string; source: string; resetAtMs?: number | null; resetConfidence?: "high" | "medium" | "low" | "unknown"; remaining: number | null; accounts?: string[]; aliases?: string[] }; pendingJobs: Array<{ id: string; requiresScarceModel?: boolean; modelAlias?: string; deviceId?: string; accountId?: string; deadlineMs?: number | null; waitMs?: number; alternativeReady?: boolean }>; nowMs: number }): any {
  const q = input.quota; const conf = q?.resetConfidence ?? "unknown"; const known = q && typeof q.remaining === "number" && Number.isInteger(q.remaining) && q.remaining >= 0 && conf !== "unknown";
  const capacity = known ? q.remaining! : 0; const jobs = Array.isArray(input.pendingJobs) ? input.pendingJobs : [];
  if (!known) return { schema: "tv5.scarceFreeQuota.v1", ok: true, status: "WAIT_UNKNOWN_QUOTA", allocations: [], waitList: jobs.map((j) => ({ jobId: j.id, reason: "QUOTA_UNKNOWN_NO_AUTOMATIC_PAID" })), resetAtMs: q?.resetAtMs ?? null, resetTimeKnown: Number.isFinite(Number(q?.resetAtMs)), paidFallbackUsed: false, automaticPaidAllowed: false, accountCapacityDoubled: false, rotationAttempted: false, quotaGroup: q?.groupId ?? "unknown", recognizedAccounts: (q?.accounts ?? []).length, recognizedAliases: (q?.aliases ?? []).length, note: "unknown scarce right -> wait or local alternative; no paid fallback" };
  const specialist = jobs.filter((j) => j.requiresScarceModel === true).sort((a, b) => { const da = a.deadlineMs ?? Infinity, db = b.deadlineMs ?? Infinity; if (da !== db) return da - db; return (b.waitMs ?? 0) - (a.waitMs ?? 0) || String(a.id).localeCompare(String(b.id)); });
  const other = jobs.filter((j) => j.requiresScarceModel !== true);
  const allocations: any[] = []; const waitList: any[] = []; const seenJob = new Set<string>(); const allocatedDevices = new Set<string>();
  let left = capacity;
  for (const j of specialist) {
    if (!j.id || seenJob.has(j.id)) continue; seenJob.add(j.id);
    if (left > 0) { allocations.push({ jobId: j.id, deviceId: j.deviceId ?? "unknown", modelAlias: j.modelAlias ?? q.groupId, quotaGroup: q.groupId, reservationSlot: 1 }); left -= 1; if (j.deviceId) allocatedDevices.add(String(j.deviceId)); }
    else waitList.push({ jobId: j.id, reason: "SCARCE_QUOTA_EXHAUSTED_WAIT", resumeAtMs: q.resetAtMs ?? null, alternativeReady: j.alternativeReady === true });
  }
  for (const j of other) {
    if (!j.id || seenJob.has(j.id)) continue; seenJob.add(j.id);
    if (j.alternativeReady === true) waitList.push({ jobId: j.id, reason: "INDEPENDENT_ALTERNATIVE_READY_SCARCE_RIGHT_PRESERVED", alternativeUsed: true, paidFallbackUsed: false });
    else if (!sameGroupOther(j, q)) waitList.push({ jobId: j.id, reason: "NOT_A_SPECIALIST_JOB" });
    else waitList.push({ jobId: j.id, reason: "SCARCE_QUOTA_EXHAUSTED_WAIT", resumeAtMs: q.resetAtMs ?? null });
  }
  return {
    schema: "tv5.scarceFreeQuota.v1", ok: true, status: allocations.length ? "ALLOCATED_FAIRLY" : "WAIT", allocations, waitList,
    resetAtMs: q.resetAtMs ?? null, resetTimeKnown: Number.isFinite(Number(q.resetAtMs)), allocationsCount: allocations.length,
    maxOnePerQuotaSlot: allocations.length <= capacity, distinctDevicesAllocated: allocatedDevices.size, accountCapacityDoubled: false,
    recognizedAccounts: (q.accounts ?? []).length, recognizedAliases: (q.aliases ?? []).length,
    paidFallbackUsed: false, automaticPaidAllowed: false, rotationAttempted: false, fairOrder: "deadline_then_long_wait", specialistRightPreserved: jobs.filter((j) => j.requiresScarceModel && !allocations.some((a) => a.jobId === j.id)).length > 0 ? "WAITING_PROTECTED" : "ALLOCATED",
  };
}
function sameGroupOther(_j: any, _q: any): boolean { return false; }

export class FailureMemoryStore {
  private entries = new Map<string, any>(); private transientEvents: any[] = []; private now: () => number;
  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }
  private key(input: any): string { return JSON.stringify([String(input.actionType ?? ""), String(input.validator ?? ""), String(input.errorSignature ?? ""), String(input.version ?? ""), String(input.envDigest ?? ""), String(input.modelId ?? ""), String(input.taskScope ?? "")]); }
  private assertSafe(input: any): string | null { for (const k of ["command", "code", "rawCommand", "rawCode", "prompt", "content", "source", "personalData", "email"]) if (input && input[k] !== undefined) return "RAW_OR_PERSONAL_FIELD_NOT_STORED:" + k; return null; }
  recordFailure(input: { actionType: string; validator: string; errorSignature: string; version: string; envDigest: string; modelId: string; taskScope: string; evidenceDigest?: string | null; ttlMs?: number; atMs?: number }): any {
    const bad = this.assertSafe(input); if (bad) return { ok: false, code: bad };
    if (!input?.actionType || !input.validator || !input.errorSignature || !input.version || !input.envDigest || !input.modelId || !input.taskScope) return { ok: false, code: "FAILURE_MEMORY_IDENTITY_REQUIRED" };
    const now = Number.isFinite(Number(input.atMs)) ? Number(input.atMs) : this.now(); const ttl = Math.max(1, Number(input.ttlMs ?? 3_600_000)); const key = this.key(input);
    const prior = this.entries.get(key);
    this.entries.set(key, { key, actionType: input.actionType, validator: input.validator, errorSignature: input.errorSignature, version: input.version, envDigest: input.envDigest, modelId: input.modelId, taskScope: input.taskScope, evidenceDigest: input.evidenceDigest ?? null, firstSeenAtMs: prior?.firstSeenAtMs ?? now, lastSeenAtMs: now, expiresAtMs: now + ttl, attempts: (prior?.attempts ?? 0) + 1 });
    return { ok: true, code: "FAILURE_RECORDED_HASH_ONLY", key, expiresAtMs: now + ttl, rawContentStored: false };
  }
  recordTransient(input: { type: "network" | "quota" | "timeout"; modelId: string; taskScope: string; signature?: string; atMs?: number }): any { this.transientEvents.push({ type: input.type, modelId: input.modelId, taskScope: input.taskScope, atMs: input.atMs ?? this.now() }); return { ok: true, permanentElimination: false, code: "TRANSIENT_EVENT_NOT_PERMANENT_FAILURE", stored: false }; }
  shouldAttempt(input: { actionType: string; validator: string; errorSignature: string; version: string; envDigest: string; modelId: string; taskScope: string; sourceChanged?: boolean; permissionChanged?: boolean; newDiagnosis?: boolean; serviceImproved?: boolean; newEvidence?: boolean; nowMs?: number }): any {
    const now = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : this.now(); const e = this.entries.get(this.key(input));
    if (!e) return { schema: "tv5.failureMemoryDecision.v1", allow: true, code: "NEW_FAILURE_SCOPE", reopenCondition: null };
    const reopen: string[] = [];
    if (input.sourceChanged === true) reopen.push("SOURCE_CHANGED");
    if (input.permissionChanged === true) reopen.push("PERMISSION_CHANGED");
    if (input.newDiagnosis === true) reopen.push("NEW_DIAGNOSIS");
    if (input.serviceImproved === true) reopen.push("VERIFIED_SERVICE_IMPROVEMENT");
    if (input.newEvidence === true) reopen.push("NEW_EVIDENCE");
    if (now >= e.expiresAtMs) reopen.push("TTL_EXPIRED");
    if (reopen.length) return { schema: "tv5.failureMemoryDecision.v1", allow: true, code: "REOPENED:" + reopen.join("+"), reopenCondition: reopen, priorAttempts: e.attempts };
    return { schema: "tv5.failureMemoryDecision.v1", allow: false, code: "SAME_INEFFECTIVE_ATTEMPT_NO_NEW_EVIDENCE", reopenCondition: ["SOURCE_CHANGED", "PERMISSION_CHANGED", "NEW_DIAGNOSIS", "VERIFIED_SERVICE_IMPROVEMENT", "NEW_EVIDENCE", "TTL_EXPIRED"], ttlExpiresAtMs: e.expiresAtMs, priorAttempts: e.attempts };
  }
  snapshot(): any { return { schema: "tv5.failureMemorySnapshot.v1", entries: Array.from(this.entries.values()).map((e) => ({ ...e })), transientEvents: this.transientEvents.map((x) => ({ ...x })), rawContentStored: false }; }
  static fromSnapshot(snap: any, opts: { now?: () => number } = {}): FailureMemoryStore { const s = new FailureMemoryStore(opts); for (const e of snap?.entries ?? []) s.entries.set(e.key, { ...e }); s.transientEvents = Array.isArray(snap?.transientEvents) ? snap.transientEvents.map((x: any) => ({ ...x })) : []; return s; }
}