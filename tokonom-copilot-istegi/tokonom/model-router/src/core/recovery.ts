import type { FailureClass, TaskProfile, WorkMode } from "./types.ts";

/** Classify a provider/execution error into the failure taxonomy. */
export function classifyProviderError(error: any): FailureClass {
  const msg = String(error?.message ?? error ?? "");
  const type = String(error?.type ?? "");
  const status = Number(error?.status ?? 0);
  const text = `${type} ${msg}`.toLowerCase();
  // OpenCode 2.6.x: a workspace with OpenCode Go active gets provider.go-active / FreeLimitGoActiveError when a
  // free model hits its free limit ("switch to an OpenCode Go model"). This is NOT Go quota exhaustion:
  // retrying the same free model never helps; mark that free model unhealthy and let the caller pick another model.
  if (/freelimitgoactiveerror|provider\.go-active|free usage limit reached|opencode go is active/.test(text)) {
    return { code: "free_limit_go_active", providerError: true, freeLimitGoActive: true };
  }
  if (/gousagelimiterror|usage limit reached|quota exceeded|insufficient quota|allowance/.test(text) || /usage.?limit/.test(type)) {
    return { code: "quota_exhausted", providerError: true, quota: true };
  }
  if (status === 429 || /rate.?limit|too many requests|overloaded/.test(text)) {
    return { code: "rate_limit", providerError: true, rateLimit: true };
  }
  if (/context.*(length|window)|too long|maximum context|context_length_exceeded/.test(text)) {
    return { code: "insufficient_context", providerError: true };
  }
  if (/invalid.*variant|unknown.*variant|reasoning.?effort/.test(text)) {
    return { code: "bad_reasoning_variant", providerError: true };
  }
  if (status === 401 || status === 403 || /unauthor|forbidden|credential|api key/.test(text)) {
    return { code: "provider_access_error", providerError: true };
  }
  if (/model.*not.*found|unknown model|model unavailable|model.*disabled|trains? on request data|switch to an opencode go model|freelimigoactiveerror|provider\.invalid-request/.test(text)) {
    return { code: "provider_access_error", providerError: true };
  }
  if (/timed? ?out|timeout|aborted/.test(text)) {
    return { code: "timeout", providerError: true };
  }
  if (/tool|function call/.test(text)) return { code: "tool_calling_error" };
  if (/compile|build failed|syntax error/.test(text)) return { code: "compile_error" };
  if (/test.*fail|assertion|expected .* received/.test(text)) return { code: "test_failure" };
  if (status >= 500 || /provider|network|connection|socket|unavailable/.test(text)) {
    return { code: "provider_access_error", providerError: true };
  }
  return { code: "unknown", providerError: false };
}

export function shouldCountModelFailure(fc: FailureClass): boolean {
  return fc.providerError === true && fc.code !== "quota_exhausted" && fc.code !== "rate_limit" && fc.code !== "timeout";
}

export type FailureSignature = "assertion" | "compile" | "timeout" | "missing_file" | "runtime_error" | "tool_error" | "import_error" | "unknown";

/** Deterministic failure-signature extraction from verifier/tool output (never model self-report). */
export function classifyFailureSignature(output: string | undefined | null): FailureSignature {
  const t = String(output ?? "");
  if (!t.trim()) return "unknown";
  if (/\b(assertionerror|assert(?:ion)? failed|expected .* (?:received|got)|toEqual|toBe\b|test failed|\d+ failed)\b/i.test(t)) return "assertion";
  if (/\b(compile error|compilation failed|syntaxerror|undefined reference|error TS\d+|cannot find symbol|type error)\b/i.test(t)) return "compile";
  if (/\b(timed? ?out|timeout|exceeded.*(?:time|limit)|deadline)\b/i.test(t)) return "timeout";
  if (/\b(no such file|enoent|not found: |cannot find module|modulenotfounderror|command not found)\b/i.test(t)) return "import_error";
  if (/\b(nosuchfile|file not found|missing file|permission denied)\b/i.test(t)) return "missing_file";
  if (/\b(traceback|exception|segmentation fault|panic:|runtimeerror|indexerror|keyerror|valueerror|typeerror|nullpointer)\b/i.test(t)) return "runtime_error";
  if (/\b(tool error|tool call failed|invalid tool|permission denied)\b/i.test(t)) return "tool_error";
  return "unknown";
}

export type RecoveryActionType =
  | "effort_escalate"
  | "same_model_variant"
  | "switch_free_model"
  | "switch_economical_model"
  | "paid_specialist"
  | "decompose_task"
  | "fix_context"
  | "fix_tool"
  | "independent_solution"
  | "rollback_checkpoint"
  | "block_safe_checkpoint";

export interface RecoveryAction {
  action: RecoveryActionType;
  rationale: string;
  /** Candidate pool hint for the router; never an unconditional model pick. */
  preference?: "free" | "economical" | "specialist" | "different_family";
  allowSameModelHigherEffort?: boolean;
}

export interface RecoveryPlanInput {
  failureCode?: string;
  signature?: FailureSignature;
  failedVariant?: string;
  workMode: WorkMode;
  profile: TaskProfile;
  failedAttempts: number;
  /** Maximum total recovery attempts allowed for this task chain (prevents infinite retry). */
  maxAttempts?: number;
  higherEffortAvailable?: boolean;
  effortEscalationEnabled?: boolean;
  freeCandidatesAvailable?: boolean;
  paidAllowedByMode?: boolean;
  hasCheckpoint?: boolean;
  independentAlternativeAvailable?: boolean;
  criticalPaidMinDifficulty?: number;
}

/**
 * Deterministic, failure-cause-aware recovery planner. Provider/access/rate/quota/tool/context
 * failures are fixed as such (never blind reasoning escalation); reasoning/assertion failures may
 * escalate effort when a higher supported variant exists. Falls back to a safe BLOCKED checkpoint
 * after the retry budget is exhausted.
 */
export function planRecovery(input: RecoveryPlanInput): RecoveryAction[] {
  const maxAttempts = Math.max(1, Number(input.maxAttempts ?? 3));
  if (input.failedAttempts >= maxAttempts) {
    return [{ action: "block_safe_checkpoint", rationale: `retry budget exhausted (${input.failedAttempts}/${maxAttempts}); record safe checkpoint and mark BLOCKED` }];
  }
  const actions: RecoveryAction[] = [];
  const push = (a: RecoveryAction) => { if (!actions.some((x) => x.action === a.action)) actions.push(a); };
  const code = input.failureCode ?? "unknown";
  const sig = input.signature ?? "unknown";
  const mode = input.workMode;
  const freeAllowed = input.freeCandidatesAvailable !== false;
  const paidAllowed = mode === "FREE" ? false : mode === "CRITICAL" ? false : input.paidAllowedByMode !== false;
  const criticalPaidAllowed = mode === "CRITICAL" && input.paidAllowedByMode !== false && input.profile.difficulty >= (input.criticalPaidMinDifficulty ?? 3) && !!input.higherEffortAvailable;

  if (code === "free_limit_go_active" || code === "rate_limit" || code === "quota_exhausted") {
    if (code === "quota_exhausted" || mode === "FREE") {
      if (freeAllowed) push({ action: "switch_free_model", rationale: "quota/free-limit refusal: do not retry in place; try another accessible free model after cooldown", preference: "different_family" });
    } else {
      push({ action: "switch_free_model", rationale: "rate/free limit: cool down and prefer a different free model (no blind reasoning escalation)", preference: "different_family" });
      if (paidAllowed) push({ action: "switch_economical_model", rationale: "if no free alternative is accessible, use an economical eligible model", preference: "economical" });
    }
    if (!actions.length) push({ action: "block_safe_checkpoint", rationale: "no eligible model remains under the active quota/work mode; checkpoint and mark BLOCKED" });
    return actions;
  }
  if (code === "provider_access_error" || code === "timeout") {
    if (freeAllowed) push({ action: "switch_free_model", rationale: `${code}: provider/access or timeout failure; switch to another eligible family after cooldown (no reasoning escalation)`, preference: "different_family" });
    if (paidAllowed) push({ action: "switch_economical_model", rationale: `${code}: if free candidates are unavailable, use an eligible economical model`, preference: "economical" });
    if (!actions.length) push({ action: "block_safe_checkpoint", rationale: `${code}: no eligible fallback in work mode ${mode}` });
    return actions;
  }
  if (code === "bad_reasoning_variant") {
    push({ action: "same_model_variant", rationale: "provider rejected the reasoning variant: choose another live-supported variant, not an unsupported one" });
    return actions;
  }
  if (code === "tool_calling_error") {
    push({ action: "fix_tool", rationale: "tool failure is not reasoning insufficiency: repair tool/context first" });
    if (freeAllowed) push({ action: "switch_free_model", rationale: "if the tool failure is model-specific, try a free model with better tool reliability", preference: "different_family" });
    return actions;
  }
  if (code === "insufficient_context" || sig === "import_error" || sig === "missing_file") {
    push({ action: "fix_context", rationale: "context/file retrieval failure: restore minimal missing context or fix path before switching models" });
    if (input.hasCheckpoint) push({ action: "rollback_checkpoint", rationale: "return to the last verified checkpoint if the context is inconsistent" });
    return actions;
  }
  if (code === "compile_error" && input.failedAttempts === 0) {
    // Compile errors are often mechanical; fix context/tooling before spending more reasoning or paid quota.
    push({ action: "fix_context", rationale: "compile error: inspect the build diagnostics and repair the change before escalating effort" });
  }
  // Reasoning / assertion / test / unknown failure: failure-cause-aware escalation options.
  if ((input.effortEscalationEnabled ?? false) && input.higherEffortAvailable && (sig === "assertion" || code === "test_failure" || code === "wrong_algorithm" || code === "wrong_assumption" || code === "compile_error" || sig === "runtime_error" || sig === "unknown")) {
    push({ action: "effort_escalate", rationale: "quality/reasoning failure with a live higher variant available: escalate reasoning effort on the same model only when diagnosis indicates insufficient reasoning", allowSameModelHigherEffort: true });
  }
  if (freeAllowed) push({ action: "switch_free_model", rationale: "independent free model from a different family for complementarity", preference: "different_family" });
  if (input.independentAlternativeAvailable) push({ action: "independent_solution", rationale: "produce an independent alternative approach instead of repeating the failed approach" });
  if (paidAllowed) push({ action: "switch_economical_model", rationale: "economical eligible model", preference: "economical" });
  if (paidAllowed) push({ action: "paid_specialist", rationale: "stronger paid specialist after cheaper alternatives fail", preference: "specialist" });
  if (criticalPaidAllowed) push({ action: "paid_specialist", rationale: "CRITICAL mode: paid specialist reserved for this critical task (reserve policy still applies)", preference: "specialist" });
  if (actions.length > 2) push({ action: "decompose_task", rationale: "split the task into smaller verifiable parts when repeated full-task attempts fail" });
  if (input.hasCheckpoint) push({ action: "rollback_checkpoint", rationale: "restore the last verified checkpoint before another attempt" });
  if (!actions.length) actions.push({ action: "block_safe_checkpoint", rationale: `no allowed recovery option in work mode ${mode}; checkpoint and mark BLOCKED` });
  return actions;
}
