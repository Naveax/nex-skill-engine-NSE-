/**
 * TV8-R-1225: compile V7 read-only routine candidates into versioned, allowlisted local functions;
 * net savings includes compilation, maintenance and failure costs; low-risk verified tasks try the
 * lowest supported sufficient reasoning effort in shadow first while high risk keeps quality;
 * repeated same error + unchanged revision surfaces missing precondition/test before another model
 * call; partial success is never counted as completion.
 */
import { createHash } from "node:crypto";
import { APPROVED_LOCAL_OPS, type RoutinePattern } from "../v7/routine.ts";

export interface CompiledRoutinePolicy {
  projectId: string;
  scope: string;
  revision: number;
  permissionEpoch: number;
  version: number;
  expiresAt: number;
  allowlist?: readonly string[];
}

export interface CompiledRoutineStep { index: number; op: string; slotTypes: string[]; }
export interface CompiledRoutineCallContext {
  projectId: string;
  scope: string;
  revision: number;
  permissionEpoch: number;
  now: number;
}
export interface CompiledRoutineExecution {
  ok: boolean;
  code: string;
  version: number;
  executed: number;
  steps: Array<{ index: number; op: string; ok: boolean; bytes: number; outputDigest: string | null }>;
  remainder: { kind: "model_escalation"; reason: string; budgetAuthority: false } | null;
  retries: 0;
  readOnly: true;
  contentStored: false;
}

export interface CompiledRoutineFunction {
  schema: "tv8.compiledRoutineFunction.v1";
  id: string;
  patternId: string;
  version: number;
  projectId: string;
  scope: string;
  revision: number;
  permissionEpoch: number;
  expiresAt: number;
  allowlist: string[];
  readOnly: true;
  steps: CompiledRoutineStep[];
  execute: (ctx: CompiledRoutineCallContext, inputs: Record<string, string | number>, executor: (step: { op: string; params: Record<string, string | number> }, index: number) => Promise<{ ok: boolean; value?: string; bytes?: number }> | { ok: boolean; value?: string; bytes?: number }, maxDurationMs?: number) => Promise<CompiledRoutineExecution>;
}

function digest(text: string): string { return createHash("sha256").update(text).digest("hex").slice(0, 16); }

/** Compile a V7 routine pattern only when every step is an approved read-only local op. */
export function compileRoutineFunction(pattern: RoutinePattern, policy: CompiledRoutinePolicy): { ok: boolean; code: string; fn: CompiledRoutineFunction | null } {
  if (!pattern || typeof pattern !== "object" || !Array.isArray(pattern.steps) || pattern.steps.length === 0) return { ok: false, code: "PATTERN_INVALID", fn: null };
  if (!policy || !policy.projectId || !policy.scope || !Number.isInteger(policy.revision) || !Number.isInteger(policy.permissionEpoch) || !Number.isInteger(policy.version) || !Number.isFinite(policy.expiresAt) || policy.expiresAt <= 0) return { ok: false, code: "POLICY_INVALID", fn: null };
  const allow = policy.allowlist ? policy.allowlist.filter((x) => (APPROVED_LOCAL_OPS as readonly string[]).includes(x)) : [...APPROVED_LOCAL_OPS];
  const steps: CompiledRoutineStep[] = [];
  for (let i = 0; i < pattern.steps.length; i++) {
    const s = pattern.steps[i];
    if (!s || !(APPROVED_LOCAL_OPS as readonly string[]).includes(s.op) || !allow.includes(s.op)) return { ok: false, code: "OP_NOT_READ_ONLY_ALLOWLISTED", fn: null };
    steps.push({ index: i, op: s.op, slotTypes: s.slots.map((x) => x.type) });
  }
  const id = `routinefn-${createHash("sha256").update(JSON.stringify({ patternId: pattern.id, projectId: policy.projectId, scope: policy.scope, revision: policy.revision, version: policy.version, steps })).digest("hex").slice(0, 16)}`;
  const fn: CompiledRoutineFunction = {
    schema: "tv8.compiledRoutineFunction.v1", id, patternId: pattern.id, version: policy.version,
    projectId: policy.projectId, scope: policy.scope, revision: policy.revision, permissionEpoch: policy.permissionEpoch,
    expiresAt: policy.expiresAt, allowlist: allow, readOnly: true, steps,
    execute: async (ctx, inputs, executor, maxDurationMs) => {
      const base: CompiledRoutineExecution = { ok: false, code: "NOT_STARTED", version: policy.version, executed: 0, steps: [], remainder: null, retries: 0, readOnly: true, contentStored: false };
      if (!ctx || ctx.projectId !== policy.projectId || ctx.scope !== policy.scope || ctx.revision !== policy.revision || ctx.permissionEpoch !== policy.permissionEpoch) return { ...base, code: "SCOPE_OR_PERMISSION_MISMATCH" };
      if (!Number.isFinite(ctx.now) || ctx.now >= policy.expiresAt) return { ...base, code: "EXPIRED" };
      if (typeof executor !== "function") return { ...base, code: "EXECUTOR_UNAVAILABLE" };
      const started = ctx.now;
      const outSteps: CompiledRoutineExecution["steps"] = [];
      let executed = 0;
      const stepStart = Date.now();
      let stepIndex = 0;
      for (const step of pattern.steps) {
        const currentIndex = stepIndex++;
        if (maxDurationMs !== undefined && Date.now() - stepStart > maxDurationMs) return { ...base, code: "CANCELED_TIMEOUT", executed, steps: outSteps };
        if (!(APPROVED_LOCAL_OPS as readonly string[]).includes(step.op) || !allow.includes(step.op)) return { ...base, code: "ESCALATE_TO_MODEL", executed, steps: outSteps, remainder: { kind: "model_escalation", reason: "unapproved_step", budgetAuthority: false } };
        const params: Record<string, string | number> = {};
        for (const slot of step.slots) {
          const v = inputs?.[slot.name];
          if (v === undefined || (slot.type.startsWith("number") && typeof v !== "number") || (slot.type.startsWith("string") && typeof v !== "string")) {
            return { ...base, code: "ESCALATE_TO_MODEL", executed, steps: outSteps, remainder: { kind: "model_escalation", reason: `unresolved_${slot.type}`, budgetAuthority: false } };
          }
          params[slot.name] = v;
        }
        let res: { ok: boolean; value?: string; bytes?: number };
        try { res = await executor({ op: step.op, params }, executed); } catch { return { ...base, code: "STEP_FAILED", executed, steps: outSteps }; }
        if (!res || res.ok !== true) return { ...base, code: "STEP_FAILED", executed, steps: outSteps };
        executed += 1;
        const value = typeof res.value === "string" ? res.value : "";
        outSteps.push({ index: currentIndex, op: step.op, ok: true, bytes: typeof res.bytes === "number" && res.bytes >= 0 ? Math.floor(res.bytes) : Buffer.byteLength(value, "utf8"), outputDigest: value ? digest(value) : null });
      }
      void started;
      return { ...base, ok: true, code: "COMPILED_ROUTINE_OK", executed, steps: outSteps };
    },
  };
  return { ok: true, code: "COMPILED", fn };
}

export interface RoutineCostsInput {
  grossSaving: number | null;
  compileCost: number | null;
  maintenanceCost: number | null;
  failureProbability: number | null;
  failureCost: number | null;
  unit?: string;
}

export interface RoutineNetSaving {
  schema: "tv8.routineNetSaving.v1";
  ok: boolean;
  code: string;
  unit: string | null;
  grossSaving: number | null;
  compileCost: number | null;
  maintenanceCost: number | null;
  expectedFailureCost: number | null;
  totalCost: number | null;
  netSaving: number | null;
  breakEvenTasks: number | null;
  partialSuccessCounted: false;
}

/** Gross saving minus compile, maintenance and expected failure cost; missing costs stay null/UNKNOWN. */
export function netRoutineSaving(input: RoutineCostsInput): RoutineNetSaving {
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const gross = num(input?.grossSaving), compile = num(input?.compileCost), maint = num(input?.maintenanceCost), fcost = num(input?.failureCost);
  const fprob = input?.failureProbability === null || input?.failureProbability === undefined ? null : (typeof input.failureProbability === "number" && Number.isFinite(input.failureProbability) && input.failureProbability >= 0 && input.failureProbability <= 1 ? input.failureProbability : null);
  const expectedFailure = fcost !== null && fprob !== null ? fcost * fprob : null;
  const totalCost = compile !== null && maint !== null && expectedFailure !== null ? compile + maint + expectedFailure : null;
  const net = gross !== null && totalCost !== null ? gross - totalCost : null;
  const fixedCosts = compile !== null && maint !== null ? compile + maint : null;
  const breakEven = fixedCosts !== null && gross !== null && expectedFailure !== null && gross > expectedFailure ? Math.ceil(fixedCosts / (gross - expectedFailure)) : null;
  const ok = net !== null;
  return {
    schema: "tv8.routineNetSaving.v1", ok, code: ok ? (net as number) > 0 ? "POSITIVE_NET_SAVING" : "NO_NET_SAVING" : "COST_EVIDENCE_INCOMPLETE",
    unit: typeof input?.unit === "string" ? input.unit.slice(0, 24) : null, grossSaving: gross, compileCost: compile, maintenanceCost: maint,
    expectedFailureCost: expectedFailure, totalCost: totalCost, netSaving: net, breakEvenTasks: breakEven, partialSuccessCounted: false,
  };
}

export interface RoutineEffortChoice {
  schema: "tv8.routineEffortChoice.v1";
  ok: boolean;
  code: string;
  effort: string | null;
  applied: false;
  shadow: true;
  changed: boolean;
  keptTrustedPolicy: boolean;
  reason: string;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "max"] as const;

/** Low-risk verified -> lowest supported sufficient effort in shadow first; high risk keeps current policy. */
export function chooseRoutineEffort(input: { risk: "low" | "high" | "unknown"; verified: boolean; supportedEfforts: readonly string[] | null; trustedPolicyEffort?: string | null }): RoutineEffortChoice {
  const base = { schema: "tv8.routineEffortChoice.v1" as const, applied: false as const, shadow: true as const };
  if (!Array.isArray(input?.supportedEfforts) || input.supportedEfforts.length === 0) return { ...base, ok: false, code: "EFFORT_UNSUPPORTED", effort: null, changed: false, keptTrustedPolicy: true, reason: "effort_unsupported_by_model" };
  const supported = input.supportedEfforts.map((x) => String(x).toLowerCase()).filter((x) => (EFFORT_ORDER as readonly string[]).includes(x));
  if (supported.length === 0) return { ...base, ok: false, code: "EFFORT_UNSUPPORTED", effort: null, changed: false, keptTrustedPolicy: true, reason: "no_known_supported_effort" };
  if (input.risk !== "low" || input.verified !== true) {
    return { ...base, ok: true, code: "KEEP_TRUSTED_POLICY", effort: input.trustedPolicyEffort ?? null, changed: false, keptTrustedPolicy: true, reason: "high_risk_or_unverified_keep_quality" };
  }
  const sorted = supported.sort((a, b) => EFFORT_ORDER.indexOf(a as (typeof EFFORT_ORDER)[number]) - EFFORT_ORDER.indexOf(b as (typeof EFFORT_ORDER)[number]));
  const lowest = sorted[0] as string;
  const trusted = (input.trustedPolicyEffort ?? "").toLowerCase();
  const changed = !trusted || EFFORT_ORDER.indexOf(lowest as (typeof EFFORT_ORDER)[number]) < EFFORT_ORDER.indexOf(trusted as (typeof EFFORT_ORDER)[number]);
  return { ...base, ok: true, code: changed ? "SHADOW_LOWEST_SUFFICIENT_EFFORT" : "TRUSTED_ALREADY_LOWEST", effort: changed ? lowest : trusted || lowest, changed, keptTrustedPolicy: !changed, reason: changed ? "low_risk_verified_shadow_first" : "trusted_already_lowest" };
}

export interface FailureTraceEntry { errorCode: string; revision: number; partial?: boolean; }

export interface RepeatFailureGuidance {
  schema: "tv8.repeatFailureGuidance.v1";
  repeated: boolean;
  action: "show_missing_precondition_or_test" | "allow_model_call";
  newModelCallAllowed: boolean;
  errorCode: string | null;
  revision: number | null;
  repetitions: number;
  suggestions: string[];
  partialCompletionClaimed: false;
}

/** Same error + unchanged revision repeated => show missing precondition/test before a new model call. */
export function repeatFailureGuidance(history: readonly FailureTraceEntry[], opts: { threshold?: number } = {}): RepeatFailureGuidance {
  const threshold = Math.max(2, Math.floor(opts.threshold ?? 2));
  const list = Array.isArray(history) ? history.filter((h) => h && typeof h.errorCode === "string" && Number.isInteger(h.revision)) : [];
  const last = list[list.length - 1];
  if (!last) return { schema: "tv8.repeatFailureGuidance.v1", repeated: false, action: "allow_model_call", newModelCallAllowed: true, errorCode: null, revision: null, repetitions: 0, suggestions: [], partialCompletionClaimed: false };
  let reps = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i] as FailureTraceEntry;
    if (h.errorCode === last.errorCode && h.revision === last.revision) reps += 1;
    else break;
  }
  if (reps < threshold) return { schema: "tv8.repeatFailureGuidance.v1", repeated: false, action: "allow_model_call", newModelCallAllowed: true, errorCode: last.errorCode, revision: last.revision, repetitions: reps, suggestions: [], partialCompletionClaimed: false };
  return {
    schema: "tv8.repeatFailureGuidance.v1", repeated: true, action: "show_missing_precondition_or_test", newModelCallAllowed: false,
    errorCode: last.errorCode, revision: last.revision, repetitions: reps, suggestions: ["show_missing_precondition", "show_missing_test", "verify_revision_unchanged"], partialCompletionClaimed: false,
  };
}

/** Partial success is not completion; all acceptance criteria and test evidence must be verified. */
export function verifiedCompletion(input: { partial?: boolean; acceptanceCriteriaPassed: boolean; testsPassed: boolean; testEvidenceCount?: number; requiredTestCount?: number }): { complete: boolean; code: string; partialCounted: false } {
  const tests = input.testsPassed === true && (input.requiredTestCount === undefined || (input.testEvidenceCount ?? 0) >= input.requiredTestCount);
  const complete = input.partial !== true && input.acceptanceCriteriaPassed === true && tests;
  return { complete, code: complete ? "VERIFIED_COMPLETE" : input.partial === true ? "PARTIAL_NOT_COMPLETE" : "ACCEPTANCE_OR_TESTS_INCOMPLETE", partialCounted: false };
}
