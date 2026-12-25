/**
 * TV7-R-1225: Microsoft TokenEconomizer decision-layer port (microsoft/TokenEconomizer, MIT).
 * Adapted from:
 *   - tokeneconomizer/trace/opencode.py      -> trace/task observation and usage extraction
 *   - tokeneconomizer/plugin/accounting.py   -> effective token/cost accounting, missing invoice UNKNOWN
 *   - tokeneconomizer/loopguard/rules.py     -> progress vs loop/stuck gate (no paid judge)
 *   - tokeneconomizer/toolprune/stage.py     -> task-scoped tool schema pruning with on-demand restore
 * Changes: portable TypeScript, no Python agent/runner dependency, no paid judge, no unsupported
 * effort, Go quota only from verified provider data, unknown quota never zero/unlimited, idempotent
 * budget consumption so a failure never double-consumes budget.
 */
export const TOKEN_ECONOMIZER_ATTRIBUTION = "Adapted from microsoft/TokenEconomizer (MIT, Copyright Microsoft)";

export type ExecutionClass = "real_provider" | "real_local" | "simulation";

export interface TaskTraceInput {
  taskId: string;
  executionClass: ExecutionClass;
  success: boolean;
  durationMs: number | null;
  modelTurns: number;
  toolTurns: number;
  cacheHits: number;
  cacheMisses: number;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
  } | null;
  errors: number;
  invoice: { verified: boolean; usd: number | null } | null;
  updatedAtRevision?: number | null;
}

export interface TaskObservation {
  schema: "tv7.accounting.observation.v1";
  taskId: string;
  executionClass: ExecutionClass;
  success: boolean;
  durationMs: number | null;
  modelTurns: number;
  toolTurns: number;
  cacheHits: number;
  cacheMisses: number;
  inputTokens: number | null;
  outputTokens: number | null;
  effectiveTokens: number | null;
  errors: number;
  verifiableInvoiceUsd: number | null;
  costKnown: boolean;
  costPerSuccessfulTaskUsd: number | null;
  invoiceStatus: "UNKNOWN" | "VERIFIED";
  rawContentStored: false;
}

function nonNeg(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Port of accounting.py `effective`: fresh input + cache-read weighted 0.10 + cache-write 1.25 + output weight 6.0. */
export function effectiveTokens(usage: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens?: number | null; cacheWriteTokens?: number | null } | null): number | null {
  if (!usage) return null;
  const inp = nonNeg(usage.inputTokens);
  const out = nonNeg(usage.outputTokens);
  if (inp === null || out === null) return null;
  const cr = nonNeg(usage.cacheReadTokens ?? 0) ?? 0;
  const cw = nonNeg(usage.cacheWriteTokens ?? 0) ?? 0;
  return inp * 1.0 + cr * 0.1 + cw * 1.25 + out * 6.0;
}

/** Port of trace/opencode.py + accounting.py observation: zero raw content, usage/invoice explicit. */
export function observeTask(trace: TaskTraceInput): TaskObservation {
  const inp = trace.usage ? nonNeg(trace.usage.inputTokens) : null;
  const out = trace.usage ? nonNeg(trace.usage.outputTokens) : null;
  const invoiceVerified = trace.invoice?.verified === true && nonNeg(trace.invoice.usd) !== null;
  const invoiceUsd = invoiceVerified ? (trace.invoice?.usd as number) : null;
  return {
    schema: "tv7.accounting.observation.v1",
    taskId: trace.taskId,
    executionClass: trace.executionClass,
    success: trace.success === true,
    durationMs: nonNeg(trace.durationMs),
    modelTurns: Math.max(0, Math.floor(trace.modelTurns)),
    toolTurns: Math.max(0, Math.floor(trace.toolTurns)),
    cacheHits: Math.max(0, Math.floor(trace.cacheHits)),
    cacheMisses: Math.max(0, Math.floor(trace.cacheMisses)),
    inputTokens: inp,
    outputTokens: out,
    effectiveTokens: trace.usage ? effectiveTokens({ inputTokens: inp, outputTokens: out, cacheReadTokens: trace.usage.cacheReadTokens, cacheWriteTokens: trace.usage.cacheWriteTokens }) : null,
    errors: Math.max(0, Math.floor(trace.errors)),
    verifiableInvoiceUsd: invoiceUsd,
    costKnown: invoiceUsd !== null,
    costPerSuccessfulTaskUsd: invoiceUsd !== null && trace.success ? invoiceUsd : null,
    invoiceStatus: invoiceUsd !== null ? "VERIFIED" : "UNKNOWN",
    rawContentStored: false,
  };
}

export function percentile(values: readonly number[], p: number): number | null {
  const vals = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (vals.length === 0) return null;
  const rank = Math.ceil((p / 100) * vals.length);
  return vals[Math.max(0, Math.min(vals.length - 1, rank - 1))] ?? null;
}

export function median(values: readonly number[]): number | null {
  const vals = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (vals.length === 0) return null;
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 === 1 ? (vals[mid] as number) : ((vals[mid - 1] as number) + (vals[mid] as number)) / 2;
}

export interface ObservationSummary {
  schema: "tv7.accounting.summary.v1";
  n: number;
  successCount: number;
  errorTotal: number;
  modelTurnsTotal: number;
  toolTurnsTotal: number;
  cacheHitsTotal: number;
  cacheMissesTotal: number;
  inputTokensTotal: number | null;
  outputTokensTotal: number | null;
  verifiableInvoiceTotalUsd: number | null;
  costPerSuccessfulTaskUsd: number | null;
  durationMedianMs: number | null;
  durationP95Ms: number | null;
  invoiceStatus: "UNKNOWN" | "VERIFIED" | "PARTIAL";
  executionClass: ExecutionClass;
  percentagesSummed: false;
}

/** Summarize observations without mixing execution classes or inventing missing fees. */
export function summarizeObservations(records: readonly TaskObservation[]): ObservationSummary {
  const classes = new Set(records.map((r) => r.executionClass));
  if (classes.size > 1) throw new Error("cannot mix execution classes in one summary");
  const n = records.length;
  const knownInvoice = records.filter((r) => r.costKnown);
  const allInvoiceKnown = n > 0 && knownInvoice.length === n;
  const invoiceTotal = knownInvoice.length > 0 ? knownInvoice.reduce((s, r) => s + (r.verifiableInvoiceUsd ?? 0), 0) : null;
  const successCount = records.filter((r) => r.success).length;
  const costPerSuccess = knownInvoice.length > 0 && records.every((r) => r.costKnown)
    ? invoiceTotal !== null && successCount > 0 ? invoiceTotal / successCount : null
    : null;
  const inputKnown = records.every((r) => r.inputTokens !== null);
  const outputKnown = records.every((r) => r.outputTokens !== null);
  return {
    schema: "tv7.accounting.summary.v1",
    n,
    successCount,
    errorTotal: records.reduce((s, r) => s + r.errors, 0),
    modelTurnsTotal: records.reduce((s, r) => s + r.modelTurns, 0),
    toolTurnsTotal: records.reduce((s, r) => s + r.toolTurns, 0),
    cacheHitsTotal: records.reduce((s, r) => s + r.cacheHits, 0),
    cacheMissesTotal: records.reduce((s, r) => s + r.cacheMisses, 0),
    inputTokensTotal: inputKnown ? records.reduce((s, r) => s + (r.inputTokens ?? 0), 0) : null,
    outputTokensTotal: outputKnown ? records.reduce((s, r) => s + (r.outputTokens ?? 0), 0) : null,
    verifiableInvoiceTotalUsd: invoiceTotal,
    costPerSuccessfulTaskUsd: costPerSuccess,
    durationMedianMs: median(records.map((r) => r.durationMs).filter((v): v is number => v !== null)),
    durationP95Ms: percentile(records.map((r) => r.durationMs).filter((v): v is number => v !== null), 95),
    invoiceStatus: n === 0 ? "UNKNOWN" : allInvoiceKnown ? "VERIFIED" : knownInvoice.length > 0 ? "PARTIAL" : "UNKNOWN",
    executionClass: (Array.from(classes)[0] as ExecutionClass | undefined) ?? "real_local",
    percentagesSummed: false,
  };
}

export type LoopEventKind = "wait" | "poll" | "tool" | "token" | "revision" | "failure" | "cancel" | "status" | "rollback";
export interface LoopEvent {
  kind: LoopEventKind;
  signature?: string;
  revision?: number;
  producedTokens?: number;
  resultDigest?: string;
  tool?: string;
}

export interface LoopGuardResult {
  schema: "tv7.loopGuard.v1";
  action: "continue" | "warn" | "pause";
  reason: string;
  loopCount: number;
  progressCount: number;
  noProgressStreak: number;
  protectedTool: boolean;
  paidJudgeCalls: 0;
  nudge?: string;
}

const PROTECTED_TOOLS = new Set(["cancel", "status", "rollback", "task_cancel", "task_status", "rollback_change", "revert"]);

/**
 * Port of loopguard/rules.py logic: separate productive progress (new token, new tool result,
 * revision change) from repeated waiting/polling/failures. The nudge is emitted locally, no paid
 * judge call. Cancel/status/rollback tools are never suppressed.
 */
export function loopGuard(events: readonly LoopEvent[], opts: { repeatThreshold?: number; minTurns?: number } = {}): LoopGuardResult {
  const threshold = Math.max(2, Math.floor(opts.repeatThreshold ?? 3));
  const minTurns = Math.max(1, Math.floor(opts.minTurns ?? 1));
  let progressCount = 0;
  let lastRevision: number | null = null;
  const seenResultDigests = new Set<string>();
  let lastWaitSig: string | null = null;
  let waitStreak = 0;
  let failureSig: string | null = null;
  let failureStreak = 0;
  let noProgress = 0;
  let loopCount = 0;
  let protectedTool = false;
  let processed = 0;
  let pending: { action: "pause" | "warn"; reason: string; nudge: string } | null = null;
  for (const ev of events) {
    processed += 1;
    const toolName = typeof ev.tool === "string" ? ev.tool.toLowerCase() : "";
    if (ev.kind === "cancel" || ev.kind === "status" || ev.kind === "rollback" || PROTECTED_TOOLS.has(toolName)) {
      // Protected controls are never suppressed and do not count as stalled turns.
      protectedTool = true;
      waitStreak = 0;
      failureStreak = 0;
      noProgress = 0;
      pending = null;
      continue;
    }
    const rev = typeof ev.revision === "number" && Number.isFinite(ev.revision) ? ev.revision : null;
    const tokens = typeof ev.producedTokens === "number" && ev.producedTokens > 0 ? ev.producedTokens : 0;
    const newResult = typeof ev.resultDigest === "string" && ev.resultDigest.length > 0 && !seenResultDigests.has(ev.resultDigest);
    if (ev.resultDigest) seenResultDigests.add(ev.resultDigest);
    const revChanged = rev !== null && rev !== lastRevision;
    const progress = tokens > 0 || newResult || revChanged || (ev.kind === "tool" && newResult);
    if (rev !== null) lastRevision = rev;
    if (progress) {
      // New token, new tool result or revision change counts as genuine progress and clears a pending stall.
      progressCount += 1;
      waitStreak = 0;
      failureStreak = 0;
      noProgress = 0;
      pending = null;
      continue;
    }
    if (processed < minTurns) continue;
    if (ev.kind === "failure") {
      const sig = ev.signature ?? "failure";
      if (failureSig === sig) failureStreak += 1;
      else {
        failureSig = sig;
        failureStreak = 1;
      }
      noProgress += 1;
      if (failureStreak >= threshold) {
        loopCount += 1;
        pending = { action: "pause", reason: "repeated_failure_no_progress", nudge: "Repeated identical failure without progress; pause and change approach locally." };
      }
    } else if (ev.kind === "wait" || ev.kind === "poll") {
      const sig = ev.signature ?? `${ev.kind}:${rev ?? "unknown"}`;
      if (lastWaitSig === sig) waitStreak += 1;
      else {
        lastWaitSig = sig;
        waitStreak = 1;
      }
      noProgress += 1;
      if (waitStreak >= threshold) {
        loopCount += 1;
        pending = { action: "pause", reason: "repeated_wait_no_progress", nudge: "Repeated wait/poll without new token, tool result or revision; pause instead of continuing." };
      }
    } else {
      noProgress += 1;
      if (noProgress >= threshold + 1 && !pending) {
        pending = { action: "warn", reason: "no_progress_warning", nudge: "No new token/tool result/revision observed; re-plan before more turns." };
      }
    }
  }
  if (pending) {
    return {
      schema: "tv7.loopGuard.v1",
      action: pending.action,
      reason: pending.reason,
      loopCount,
      progressCount,
      noProgressStreak: noProgress,
      protectedTool,
      paidJudgeCalls: 0,
      nudge: pending.nudge,
    };
  }
  return {
    schema: "tv7.loopGuard.v1",
    action: "continue",
    reason: progressCount > 0 ? "progress_evidence_present" : "insufficient_turns",
    loopCount,
    progressCount,
    noProgressStreak: noProgress,
    protectedTool,
    paidJudgeCalls: 0,
  };
}

export interface ToolSchema {
  name: string;
  required?: boolean;
  protected?: boolean;
  tokens: number;
  tags?: string[];
  lastUsedTurn?: number;
}

export interface PruneTaskContext {
  taskKind: "local_verified" | "code" | "web" | "unknown";
  neededTags?: string[];
  hints?: string;
  currentTurn?: number;
}

export interface ToolPruningResult {
  schema: "tv7.toolPrune.v1";
  kept: string[];
  pruned: string[];
  restorable: string[];
  savedSchemaTokens: number;
  providerCalls: 0;
  requiredRestored?: string[];
}

const ALWAYS_PROTECTED_TOOLS = new Set(["cancel", "status", "rollback", "task_cancel", "task_status", "rollback_change", "revert"]);

/** Port of toolprune/stage.py: prune unnecessary schemas for the task, keep protected/required tools. */
export function pruneToolSchemas(catalog: readonly ToolSchema[], task: PruneTaskContext): ToolPruningResult {
  const needed = new Set<string>((task.neededTags ?? []).map((t) => t.toLowerCase()));
  if (task.taskKind === "web") needed.add("web");
  if (task.taskKind === "code" || task.taskKind === "local_verified") needed.add("code");
  const hints = (task.hints ?? "").toLowerCase();
  const kept: string[] = [];
  const pruned: string[] = [];
  let saved = 0;
  for (const tool of catalog) {
    const name = tool.name;
    const low = name.toLowerCase();
    const tags = (tool.tags ?? []).map((t) => t.toLowerCase());
    const isProtected = tool.protected === true || tool.required === true || ALWAYS_PROTECTED_TOOLS.has(low);
    const mentioned = hints.includes(low) || tags.some((t) => hints.includes(t));
    const recent = typeof tool.lastUsedTurn === "number" && typeof task.currentTurn === "number" && task.currentTurn - tool.lastUsedTurn <= 2;
    const useful = tags.some((t) => needed.has(t)) || mentioned || recent || task.taskKind === "unknown";
    if (isProtected || useful) {
      kept.push(name);
    } else {
      pruned.push(name);
      saved += Math.max(0, Math.floor(tool.tokens));
    }
  }
  return {
    schema: "tv7.toolPrune.v1",
    kept,
    pruned,
    restorable: [...pruned],
    savedSchemaTokens: saved,
    providerCalls: 0,
  };
}

/** Restore pruned schemas on demand (explicit request or mention); never restores protected-only restriction. */
export function restoreToolSchemas(pruned: readonly ToolSchema[], current: readonly string[], req: { requiredTools?: readonly string[]; hints?: string }): ToolPruningResult & { requiredRestored: string[]; restored: string[] } {
  const want = new Set<string>((req.requiredTools ?? []).map((x) => x.toLowerCase()));
  const hints = (req.hints ?? "").toLowerCase();
  const restored: string[] = [];
  let restoreTokens = 0;
  for (const tool of pruned) {
    const low = tool.name.toLowerCase();
    if (want.has(low) || (hints && hints.includes(low))) {
      restored.push(tool.name);
    }
  }
  for (const tool of pruned) {
    if (restored.includes(tool.name)) restoreTokens += Math.max(0, Math.floor(tool.tokens));
  }
  return {
    schema: "tv7.toolPrune.v1",
    kept: Array.from(new Set([...current, ...restored])),
    pruned: pruned.filter((p) => !restored.includes(p.name)).map((p) => p.name),
    restorable: restored,
    savedSchemaTokens: 0,
    providerCalls: 0,
    requiredRestored: restored,
    restored,
  };
}

export interface ModelEffortSupport {
  supportedEfforts: readonly string[] | null;
  currentEffort: string | null;
}

export interface EffortSuggestion {
  schema: "tv7.effort.v1";
  effort: string | null;
  sendEffort: boolean;
  changed: boolean;
  keptTrustedPolicy: boolean;
  reason: string;
  providerCalls: 0;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "max"];

/**
 * Suggest lower reasoning effort only for simple, verified, low-risk tasks with strong evidence on
 * a model that explicitly supports effort selection. High risk / weak evidence keeps the trusted
 * current policy. Unsupported models never receive an effort field.
 */
export function suggestEffort(input: {
  complexity: "simple" | "complex" | "unknown";
  verified: boolean;
  risk: "low" | "high" | "unknown";
  evidenceStrong: boolean;
  model: ModelEffortSupport;
  trustedPolicyEffort?: string | null;
}): EffortSuggestion {
  const supported = Array.isArray(input.model.supportedEfforts) ? input.model.supportedEfforts.map((x) => x.toLowerCase()) : null;
  if (!supported || supported.length === 0) {
    return { schema: "tv7.effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "effort_unsupported_by_model", providerCalls: 0 };
  }
  if (input.risk !== "low" || input.verified !== true || input.evidenceStrong !== true || input.complexity !== "simple") {
    return { schema: "tv7.effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "keep_trusted_policy_high_risk_or_weak_evidence", providerCalls: 0 };
  }
  const base = (input.trustedPolicyEffort ?? input.model.currentEffort ?? "").toLowerCase();
  const lowerCandidates = supported.filter((e) => EFFORT_ORDER.includes(e) && EFFORT_ORDER.indexOf(e) <= EFFORT_ORDER.indexOf("medium"));
  lowerCandidates.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const lowest = lowerCandidates[0] ?? null;
  if (!lowest) {
    return { schema: "tv7.effort.v1", effort: null, sendEffort: false, changed: false, keptTrustedPolicy: true, reason: "no_lower_effort_supported", providerCalls: 0 };
  }
  if (base && EFFORT_ORDER.indexOf(lowest) >= EFFORT_ORDER.indexOf(base) && base !== "") {
    return { schema: "tv7.effort.v1", effort: base, sendEffort: true, changed: false, keptTrustedPolicy: false, reason: "current_effort_already_low", providerCalls: 0 };
  }
  return { schema: "tv7.effort.v1", effort: lowest, sendEffort: true, changed: true, keptTrustedPolicy: false, reason: "simple_verified_low_risk_lower_effort", providerCalls: 0 };
}

export interface VerifiedQuotaSource {
  source: string;
  remaining: number | null;
  limit?: number | null;
  resetAt?: number | string | null;
  capturedAt?: number;
  unlimited?: boolean;
}

export interface GoQuotaFact {
  schema: "tv7.goQuota.v1";
  known: boolean;
  remaining: number | null;
  limit: number | null;
  resetAt: number | null;
  unlimited: boolean;
  zeroCost: boolean;
  source: string;
  reason: string;
}

/**
 * Go quota comes only from verified provider data. Unknown/unverified data is never interpreted as
 * zero-cost or unlimited. Reset timestamps are only returned when a valid timestamp is known.
 */
export function resolveVerifiedGoQuota(input: VerifiedQuotaSource | null | undefined): GoQuotaFact {
  const unknown: GoQuotaFact = {
    schema: "tv7.goQuota.v1",
    known: false,
    remaining: null,
    limit: null,
    resetAt: null,
    unlimited: false,
    zeroCost: false,
    source: "unverified",
    reason: "quota_unknown_not_zero_or_unlimited",
  };
  if (!input || typeof input !== "object") return unknown;
  const verifiedSource = input.source === "provider_api" || input.source === "provider_response_headers" || input.source === "provider_go_endpoint";
  if (!verifiedSource) return { ...unknown, source: String(input.source ?? "unverified").slice(0, 40) };
  const remaining = nonNeg(input.remaining);
  if (remaining === null) return { ...unknown, source: input.source };
  let resetAt: number | null = null;
  if (typeof input.resetAt === "number" && Number.isFinite(input.resetAt) && input.resetAt > 0) resetAt = Math.floor(input.resetAt);
  else if (typeof input.resetAt === "string" && input.resetAt.trim()) {
    const parsed = Date.parse(input.resetAt);
    if (Number.isFinite(parsed) && parsed > 0) resetAt = Math.floor(parsed);
  }
  return {
    schema: "tv7.goQuota.v1",
    known: true,
    remaining,
    limit: nonNeg(input.limit),
    resetAt,
    unlimited: input.unlimited === true,
    zeroCost: false,
    source: input.source,
    reason: "verified_provider_quota_data",
  };
}

export interface Quota429Result {
  schema: "tv7.quota429.v1";
  action: "wait" | "wait_or_advance";
  resetKnown: boolean;
  nextEligibleAt: number | null;
  waitMs: number | null;
  retryAfterSource: "header_seconds" | "header_http_date" | "header_ms" | "verified_quota_reset" | "unknown";
  reason: string;
  eligibleAlternatives: Array<{ id: string; eligible: true }>;
  blockedAlternatives: Array<{ id: string; reason: string }>;
  unknownQuotaTreatedAsUnlimited: false;
  unknownQuotaTreatedAsZeroCost: false;
  paidFallback: false;
  extraCalls: 0;
  budgetDoubleConsumed: false;
}

/**
 * Handle 429 Retry-After / known verified renewal. Unknown reset remains null (no invented time).
 * Eligible alternatives are surfaced but never dispatched here; no paid fallback or extra call.
 */
export function handleQuota429(input: {
  status: number;
  retryAfterHeader?: string | null;
  retryAfterMs?: number | null;
  verifiedQuota?: GoQuotaFact | null;
  now: number;
  alternatives?: ReadonlyArray<{ id: string; eligible: boolean; reason?: string }>;
}): Quota429Result {
  let resetAt: number | null = null;
  let source: Quota429Result["retryAfterSource"] = "unknown";
  if (input.status === 429 && typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0) {
    resetAt = Math.floor(input.now + input.retryAfterMs);
    source = "header_ms";
  }
  if (resetAt === null && typeof input.retryAfterHeader === "string" && input.retryAfterHeader.trim()) {
    const raw = input.retryAfterHeader.trim();
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const secs = Number(raw);
      if (Number.isFinite(secs) && secs >= 0) {
        resetAt = Math.floor(input.now + secs * 1000);
        source = "header_seconds";
      }
    } else {
      const at = Date.parse(raw);
      if (Number.isFinite(at) && at > 0) {
        resetAt = Math.floor(at);
        source = "header_http_date";
      }
    }
  }
  if (resetAt === null && input.verifiedQuota?.known === true && input.verifiedQuota.resetAt !== null && input.verifiedQuota.resetAt > 0) {
    resetAt = input.verifiedQuota.resetAt;
    source = "verified_quota_reset";
  }
  if (resetAt !== null && resetAt < input.now) {
    // Past timestamp is not treated as "retry now"; keep it visible but wait at least 0? Unknown if invalid.
    resetAt = null;
    source = "unknown";
  }
  const eligible = (input.alternatives ?? []).filter((a) => a.eligible === true).map((a) => ({ id: a.id, eligible: true as const }));
  const blocked = (input.alternatives ?? []).filter((a) => a.eligible !== true).map((a) => ({ id: a.id, reason: a.reason ?? "ineligible" }));
  const resetKnown = resetAt !== null;
  return {
    schema: "tv7.quota429.v1",
    action: eligible.length > 0 ? "wait_or_advance" : "wait",
    resetKnown,
    nextEligibleAt: resetAt,
    waitMs: resetAt !== null ? Math.max(0, resetAt - input.now) : null,
    retryAfterSource: source,
    reason: resetKnown ? "retry_after_or_verified_reset_known" : "reset_unknown_no_invented_time",
    eligibleAlternatives: eligible,
    blockedAlternatives: blocked,
    unknownQuotaTreatedAsUnlimited: false,
    unknownQuotaTreatedAsZeroCost: false,
    paidFallback: false,
    extraCalls: 0,
    budgetDoubleConsumed: false,
  };
}

interface BudgetEntry {
  id: string;
  estimatedUnits: number;
  consumedUnits: number;
  status: "reserved" | "committed" | "failed" | "uncertain";
}

/** Idempotent budget reservation/commit/release: retries or failures never double-consume. */
export class BudgetMeter {
  private readonly entries = new Map<string, BudgetEntry>();
  private readonly cap: number;

  constructor(cap: number) {
    if (!Number.isFinite(cap) || cap < 0) throw new Error("invalid budget cap");
    this.cap = cap;
  }

  private consumed(): number {
    let sum = 0;
    for (const e of this.entries.values()) if (e.status === "committed") sum += e.consumedUnits;
    return sum;
  }

  reserve(id: string, estimatedUnits: number): { ok: boolean; duplicate?: boolean; code?: string; heldUsd?: number } {
    if (!id || !Number.isFinite(estimatedUnits) || estimatedUnits < 0) return { ok: false, code: "INVALID_RESERVATION" };
    const existing = this.entries.get(id);
    if (existing) return { ok: existing.status === "reserved", duplicate: true, code: existing.status === "reserved" ? "ALREADY_RESERVED" : `ALREADY_${existing.status.toUpperCase()}` };
    if (this.consumed() + estimatedUnits > this.cap) return { ok: false, code: "BUDGET_EXCEEDED" };
    this.entries.set(id, { id, estimatedUnits, consumedUnits: 0, status: "reserved" });
    return { ok: true };
  }

  commit(id: string, actualUnits?: number): { ok: boolean; duplicate?: boolean; code?: string; consumedUsd: number } {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 };
    if (e.status === "committed") return { ok: true, duplicate: true, code: "ALREADY_COMMITTED", consumedUsd: e.consumedUnits };
    if (e.status !== "reserved") return { ok: false, code: `CANNOT_COMMIT_${e.status.toUpperCase()}`, consumedUsd: 0 };
    const actual = actualUnits === undefined ? e.estimatedUnits : actualUnits;
    if (!Number.isFinite(actual) || actual < 0) return { ok: false, code: "INVALID_ACTUAL", consumedUsd: 0 };
    if (this.consumed() + actual > this.cap) return { ok: false, code: "BUDGET_EXCEEDED", consumedUsd: 0 };
    e.consumedUnits = actual;
    e.status = "committed";
    return { ok: true, consumedUsd: actual };
  }

  /** Failure release: no consumption; a later duplicate commit is rejected, not charged twice. */
  fail(id: string): { ok: boolean; code?: string; consumedUsd: number } {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 };
    if (e.status === "failed") return { ok: true, code: "ALREADY_FAILED", consumedUsd: 0 };
    if (e.status === "committed") return { ok: false, code: "ALREADY_COMMITTED", consumedUsd: 0 };
    e.status = "failed";
    e.consumedUnits = 0;
    return { ok: true, consumedUsd: 0 };
  }

  /** Uncertain send: keep reservation for reconciliation; never auto-retry or double-charge. */
  markUncertain(id: string): { ok: boolean; code?: string; reconcileRequired: boolean } {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", reconcileRequired: false };
    if (e.status === "reserved") {
      e.status = "uncertain";
      return { ok: true, reconcileRequired: true };
    }
    return { ok: e.status === "uncertain", code: `STATE_${e.status.toUpperCase()}`, reconcileRequired: e.status === "uncertain" };
  }

  reconcile(id: string, outcome: "commit" | "fail", actualUnits?: number): { ok: boolean; code?: string; consumedUsd: number } {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", consumedUsd: 0 };
    if (e.status !== "uncertain") return { ok: false, code: `NOT_UNCERTAIN_${e.status.toUpperCase()}`, consumedUsd: e.consumedUnits };
    e.status = "reserved";
    return outcome === "commit" ? this.commit(id, actualUnits) : this.fail(id);
  }

  snapshot(): { cap: number; consumedUsd: number; entries: Array<Pick<BudgetEntry, "id" | "status" | "estimatedUnits" | "consumedUnits">> } {
    return {
      cap: this.cap,
      consumedUsd: this.consumed(),
      entries: Array.from(this.entries.values()).map((e) => ({ id: e.id, status: e.status, estimatedUnits: e.estimatedUnits, consumedUnits: e.consumedUnits })),
    };
  }
}

/** Safe decision reason for NEX (no raw prompt/content/tool data). */
export function decisionReasonForNex(mode: string, decision: string, reason: string): string {
  const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9_.:-]/g, "_").slice(0, 48);
  return `v7:${safe(mode)}:${safe(decision)}:${safe(reason)}`;
}
