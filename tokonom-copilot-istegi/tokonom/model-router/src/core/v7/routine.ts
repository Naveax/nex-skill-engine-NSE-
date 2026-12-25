/**
 * TV7-R-1225: Etchplan routine-mining port (Egoist-Machines/etchplan, Apache-2.0, commit 11109b592b9a8).
 * Adapted from:
 *   - packages/etchplan-ingest/etchplan_ingest/{normalizer,redaction,slotter}.py
 *   - packages/etchplan-miner/etchplan_miner/{fingerprints,sequence_mining}.py
 *   - packages/etchplan-compiler/etchplan_compiler/{routine_plan,candidates}.py
 *   - packages/etchplan-validator/etchplan_validator/replay.py
 *   - packages/etchplan-runtime/etchplan_runtime/{registry,savings}.py
 *   - examples/cost_model/break_even.py
 * Changes: portable TypeScript, no Python/DB/model dependency; raw event values are never stored;
 * same-session repeats count once; only allowlisted read-only local ops can execute; deterministic
 * local parts run locally while unresolved/uncertain parts escalate to the existing budgeted model;
 * timeout/revision/permission changes cancel; missing cost/invoice stays UNKNOWN/null.
 * Apache-2.0 NOTICE and change notes are preserved in third_party/v7/ and THIRD_PARTY_NOTICES.
 */
import { createHash } from "node:crypto";

export const ETCHPLAN_ATTRIBUTION = "Adapted from Egoist-Machines/etchplan (Apache-2.0, Copyright Egoist-Machines; NOTICE preserved)";

export const APPROVED_LOCAL_OPS = ["read_file", "list_files", "search_text"] as const;
export type ApprovedLocalOp = (typeof APPROVED_LOCAL_OPS)[number];
export const PATTERN_OPS = ["read_file", "list_files", "search_text", "symbol_lookup", "test_select"] as const;
export type PatternOp = (typeof PATTERN_OPS)[number];

export type SlotType = "string_path" | "string_pattern" | "string_query" | "number_offset" | "number_limit" | "string_id";
export interface TypedSlot {
  name: string;
  type: SlotType;
}

export interface NormalizedEvent {
  index: number;
  op: PatternOp | "other";
  toolClass: string;
  status: "completed" | "failed" | "unknown";
  success: boolean;
  slots: TypedSlot[];
  argShape: Record<string, SlotType>;
}

export interface NormalizedTrace {
  schema: "tv7.etchplan.trace.v1";
  source: string;
  taskId: string;
  sessionId: string;
  success: boolean;
  events: NormalizedEvent[];
  eventCount: number;
  redactedFields: number;
  rawStored: false;
}

export interface RoutinePatternStep {
  op: PatternOp;
  slots: TypedSlot[];
  approvedLocal: boolean;
}

export interface RoutinePattern {
  schema: "tv7.routinePattern.v1";
  id: string;
  version: 1;
  mode: "shadow";
  fingerprint: string;
  steps: RoutinePatternStep[];
  supportSessions: number;
  supportTasks: number;
  readOnly: boolean;
  observedValuesStored: false;
}

export interface RoutinePlanStep {
  index: number;
  op: PatternOp;
  params: TypedSlot[];
  approvedLocal: boolean;
}

export interface RoutinePlan {
  schema: "tv7.routinePlan.v1";
  patternId: string;
  version: 1;
  steps: RoutinePlanStep[];
  localSteps: number;
  escalationRequired: boolean;
  arbitraryCommandsAllowed: false;
}

export interface VerificationResult {
  patternId: string;
  verified: boolean;
  holdoutTasks: number;
  holdoutSessions: number;
  scopeMatch: boolean;
  outputVerified: boolean;
  buildRequired: boolean | null;
  maintenanceCostMs: number | null;
  reasons: string[];
}

export interface RegistryEntry {
  pattern: RoutinePattern;
  status: "candidate" | "verified" | "approved" | "suspended";
  projectId: string | null;
  revision: number | null;
  permissionEpoch: number | null;
  scope: string | null;
  expiresAt: number | null;
  approvedAt: number | null;
  maintenanceCostMs: number | null;
}

export interface ReplayContext {
  projectId: string;
  revision: number;
  permissionEpoch: number;
  scope: string;
  now?: () => number;
  deadlineMs?: number;
  maxDurationMs?: number;
  /** Optional live checks performed before each deterministic step. */
  permissionCheck?: () => { permissionEpoch: number; revision: number };
  /** Runtime values supplied by the caller at execution time; never persisted in patterns. */
  inputs?: Record<string, string | number>;
}

export interface ReplayStepResult {
  index: number;
  op: PatternOp;
  ok: boolean;
  outputDigest: string | null;
  bytes: number;
}

export interface ReplayResult {
  schema: "tv7.routineReplay.v1";
  ok: boolean;
  code: string;
  patternId: string;
  executed: number;
  steps: ReplayStepResult[];
  remainder: { kind: "model_escalation"; reason: string; budgetAuthority: false } | null;
  retries: 0;
  contentStored: false;
}

export type RoutineExecutor = (step: { op: ApprovedLocalOp; params: Record<string, string | number> }, index: number) => { ok: boolean; value?: string; bytes?: number } | Promise<{ ok: boolean; value?: string; bytes?: number }>;

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?[^\s"',;]+/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /https?:\/\/[^\s"'<>]+/gi,
];

/** Port of redaction.py `redact_value`/`redact_payload`: returns redacted scalar/object. */
export function redactValue(value: unknown): { value: unknown; redactions: number } {
  if (typeof value === "string") {
    let out = value;
    let redactions = 0;
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, () => {
        redactions += 1;
        return "[REDACTED]";
      });
    }
    return { value: out, redactions };
  }
  if (Array.isArray(value)) {
    let redactions = 0;
    const arr = value.map((x) => {
      const r = redactValue(x);
      redactions += r.redactions;
      return r.value;
    });
    return { value: arr, redactions };
  }
  if (value && typeof value === "object") {
    let redactions = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/secret|token|password|passwd|authorization|cookie|api[_-]?key|prompt|content|command|url|email/i.test(k)) {
        redactions += 1;
        out[k] = "[REDACTED]";
        continue;
      }
      const r = redactValue(v);
      redactions += r.redactions;
      out[k] = r.value;
    }
    return { value: out, redactions };
  }
  return { value, redactions: 0 };
}

export function redactPayload(payload: Record<string, unknown>): { payload: Record<string, unknown>; redactions: number } {
  const r = redactValue(payload);
  return { payload: (r.value && typeof r.value === "object" && !Array.isArray(r.value) ? r.value : {}) as Record<string, unknown>, redactions: r.redactions };
}

/** Port of slotter.py: replaces concrete argument values with typed named slots. */
export class Slotter {
  private counter = 0;
  private readonly valueToSlot = new Map<string, TypedSlot>();
  slotPayload(payload: unknown): { value: unknown; slots: TypedSlot[]; redactions: number } {
    const slots: TypedSlot[] = [];
    let redactions = 0;
    const walk = (v: unknown, key: string): unknown => {
      if (v === null || v === undefined) return null;
      const type: SlotType | null =
        typeof v === "number"
          ? /offset|limit|start|end|line/i.test(key) ? (key.toLowerCase().includes("offset") ? "number_offset" : "number_limit") : "number_limit"
          : typeof v === "string"
            ? /path|file/i.test(key)
              ? "string_path"
              : /pattern|regex|query|search/i.test(key)
                ? /query/i.test(key) ? "string_query" : "string_pattern"
                : "string_id"
            : null;
      if (!type) {
        if (Array.isArray(v)) return v.map((x) => walk(x, key));
        if (typeof v === "object") {
          const o: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = walk(val, k);
          return o;
        }
        redactions += 1;
        return "[REDACTED]";
      }
      const keyId = `${type}:${typeof v === "string" ? redactValue(v).value : v}`;
      let slot = this.valueToSlot.get(keyId);
      if (!slot) {
        slot = { name: `p${this.counter++}`, type };
        this.valueToSlot.set(keyId, slot);
      }
      if (!slots.some((s) => s.name === slot!.name && s.type === slot!.type)) slots.push({ ...slot });
      // The normalized trace stores only the slot token, never the observed value.
      return `{${slot.name}}`;
    };
    const value = walk(payload ?? {}, "payload");
    return { value, slots, redactions };
  }
}

function hashId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

const TOOL_TO_OP: Readonly<Partial<Record<string, PatternOp>>> = {
  read: "read_file",
  read_file: "read_file",
  readfile: "read_file",
  list: "list_files",
  ls: "list_files",
  list_files: "list_files",
  grep: "search_text",
  search: "search_text",
  search_text: "search_text",
  symbol: "symbol_lookup",
  symbol_lookup: "symbol_lookup",
  test_select: "test_select",
  testimpact: "test_select",
};

/** Port of normalizer.py `normalize_event`: whitelist op/status/shape; values become typed slots. */
export function normalizeEvent(raw: unknown, index: number, slotter: Slotter): NormalizedEvent {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawTool = typeof rec.op === "string" ? rec.op : typeof rec.tool === "string" ? rec.tool : typeof rec.name === "string" ? rec.name : "unknown";
  const opKey = rawTool.toLowerCase().replace(/[\s-]+/g, "_");
  const op: PatternOp | "other" = TOOL_TO_OP[opKey] ?? "other";
  const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : typeof rec.ok === "boolean" ? (rec.ok ? "completed" : "failed") : "unknown";
  const status = rawStatus === "completed" || rawStatus === "success" || rawStatus === "ok" ? "completed" : rawStatus === "failed" || rawStatus === "error" ? "failed" : "unknown";
  const input = rec.input ?? rec.args ?? rec.arguments ?? {};
  const slotResult = slotter.slotPayload(input);
  const argShape: Record<string, SlotType> = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const key of Object.keys(input as Record<string, unknown>)) {
      const found = slotResult.slots.find((s) => /path|file/i.test(key) ? s.type === "string_path" : true);
      argShape[key.slice(0, 32)] = found?.type ?? "string_id";
    }
  }
  return {
    index,
    op,
    toolClass: op === "other" ? "unapproved" : op,
    status,
    success: status === "completed" && rec.success !== false,
    slots: slotResult.slots,
    argShape,
  };
}

/** Port of normalizer.py `normalize_trace`: clean/redact OpenCode-style events before mining. */
export function normalizeTrace(raw: unknown, source = "opencode"): NormalizedTrace {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawEvents = Array.isArray(rec.events) ? rec.events : [];
  const slotter = new Slotter();
  const events = rawEvents.slice(0, 2048).map((e, i) => normalizeEvent(e, i, slotter));
  let redactedFields = 0;
  for (const e of rawEvents.slice(0, 2048)) {
    if (e && typeof e === "object") redactedFields += redactValue(e).redactions;
  }
  const taskRaw = typeof rec.taskId === "string" ? rec.taskId : typeof rec.task_id === "string" ? rec.task_id : `task-${events.length}`;
  const sessionRaw = typeof rec.sessionId === "string" ? rec.sessionId : typeof rec.session_id === "string" ? rec.session_id : "session-unknown";
  return {
    schema: "tv7.etchplan.trace.v1",
    source: typeof rec.source === "string" ? rec.source.slice(0, 40) : source,
    taskId: hashId(taskRaw),
    sessionId: hashId(sessionRaw),
    success: rec.success === true || (rec.success === undefined && events.length > 0 && events.every((e) => e.success)),
    events,
    eventCount: events.length,
    redactedFields,
    rawStored: false,
  };
}

/** Port of fingerprints.py `argument_shape`/`canonical_action`/`fingerprint_event`. */
export function argumentShape(ev: Pick<NormalizedEvent, "slots">): string {
  return ev.slots.map((s) => `${s.type}`).sort().join(",");
}

export function canonicalAction(ev: Pick<NormalizedEvent, "op">): string {
  return ev.op;
}

export function fingerprintEvent(ev: Pick<NormalizedEvent, "op" | "slots">, level: "action" | "action_shape" = "action_shape"): string {
  const base = canonicalAction(ev);
  return createHash("sha256").update(level === "action" ? base : `${base}|${argumentShape(ev)}`).digest("hex").slice(0, 24);
}

export function fingerprintTrace(trace: Pick<NormalizedTrace, "events">, level: "action" | "action_shape" = "action_shape"): string {
  return createHash("sha256")
    .update(trace.events.map((e) => fingerprintEvent(e, level)).join(">"))
    .digest("hex")
    .slice(0, 32);
}

function patternId(steps: RoutinePatternStep[]): string {
  return "routine-" + createHash("sha256").update(steps.map((s) => `${s.op}:${argumentShape(s)}`).join(">")).digest("hex").slice(0, 16);
}

function isApprovedLocal(op: PatternOp): op is ApprovedLocalOp {
  return (APPROVED_LOCAL_OPS as readonly string[]).includes(op);
}

/** Port of sequence_mining.py `mine_patterns`: repeated read-only sequences across distinct successful sessions. */
export function mineRoutinePatterns(
  traces: readonly NormalizedTrace[],
  opts: { minSupport?: number; minTasks?: number; maxLength?: number } = {},
): RoutinePattern[] {
  const minSupport = Math.max(2, Math.floor(opts.minSupport ?? 2));
  const minTasks = Math.max(2, Math.floor(opts.minTasks ?? 2));
  const maxLength = Math.max(2, Math.min(16, Math.floor(opts.maxLength ?? 8)));
  // Same-session repeats are never independent successes: collapse to one successful trace per session.
  const bySession = new Map<string, NormalizedTrace>();
  for (const t of traces) {
    if (!t || t.success !== true || !Array.isArray(t.events) || t.events.length === 0) continue;
    // Traces containing writes/arbitrary tools are excluded, not learned.
    if (t.events.some((e) => e.op === "other" || !(PATTERN_OPS as readonly string[]).includes(e.op))) continue;
    const prev = bySession.get(t.sessionId);
    if (!prev) bySession.set(t.sessionId, t);
    else {
      // Same session repeated: keep one independent count; merge disjoint task trace fingerprints not needed for support.
      // Prefer a trace whose sequence contains the union of ops, otherwise keep the first deterministically.
      if (fingerprintTrace(t) === fingerprintTrace(prev)) continue;
    }
  }
  const independent = Array.from(bySession.values());
  interface Cand {
    steps: RoutinePatternStep[];
    sessions: Set<string>;
    tasks: Set<string>;
  }
  const cands = new Map<string, Cand>();
  for (const trace of independent) {
    const evs = trace.events;
    const seenInTrace = new Set<string>();
    for (let len = Math.min(maxLength, evs.length); len >= 2; len--) {
      for (let start = 0; start + len <= evs.length; start++) {
        const slice = evs.slice(start, start + len);
        if (slice.some((e) => !e.success)) continue;
        const steps: RoutinePatternStep[] = slice.map((e) => ({
          op: e.op as PatternOp,
          slots: e.slots.map((s) => ({ ...s })),
          approvedLocal: isApprovedLocal(e.op as PatternOp),
        }));
        const id = patternId(steps);
        if (seenInTrace.has(id)) continue;
        seenInTrace.add(id);
        let c = cands.get(id);
        if (!c) {
          c = { steps, sessions: new Set(), tasks: new Set() };
          cands.set(id, c);
        }
        c.sessions.add(trace.sessionId);
        c.tasks.add(trace.taskId);
      }
    }
  }
  const out: RoutinePattern[] = [];
  for (const [id, c] of cands) {
    if (c.sessions.size >= minSupport && c.tasks.size >= minTasks) {
      out.push({
        schema: "tv7.routinePattern.v1",
        id,
        version: 1,
        mode: "shadow",
        fingerprint: fingerprintTrace({ events: c.steps.map((s, i) => ({ index: i, op: s.op, toolClass: s.op, status: "completed", success: true, slots: s.slots, argShape: {} })) }),
        steps: c.steps,
        supportSessions: c.sessions.size,
        supportTasks: c.tasks.size,
        readOnly: c.steps.every((s) => isApprovedLocal(s.op) || s.op === "symbol_lookup" || s.op === "test_select"),
        observedValuesStored: false,
      });
    }
  }
  // Prefer longer/more-supported routines, deterministic order, and drop strict sub-patterns fully covered by a longer one with >= support.
  out.sort((a, b) => b.steps.length - a.steps.length || b.supportSessions - a.supportSessions || a.id.localeCompare(b.id));
  const kept: RoutinePattern[] = [];
  for (const p of out) {
    const seq = p.steps.map((s) => `${s.op}:${s.slots.map((x) => x.type).join(",")}`).join(">");
    const subsumed = kept.some((k) => k.supportSessions >= p.supportSessions && k.steps.map((s) => `${s.op}:${s.slots.map((x) => x.type).join(",")}`).join(">").includes(seq));
    if (!subsumed) kept.push(p);
  }
  return kept;
}

/** Port of routine_plan.py/candidates.py: build typed plan; only approved local ops are executable. */
export function compileRoutineToPlan(pattern: RoutinePattern): RoutinePlan {
  const steps: RoutinePlanStep[] = pattern.steps.map((s, index) => ({
    index,
    op: s.op,
    params: s.slots.map((x) => ({ ...x })),
    approvedLocal: isApprovedLocal(s.op),
  }));
  const allApproved = steps.every((s) => s.approvedLocal);
  return {
    schema: "tv7.routinePlan.v1",
    patternId: pattern.id,
    version: 1,
    steps,
    localSteps: steps.filter((s) => s.approvedLocal).length,
    escalationRequired: !allApproved,
    arbitraryCommandsAllowed: false,
  };
}

export function eliminateDeadReads(plan: RoutinePlan): RoutinePlan | null {
  const seen = new Set<string>();
  const steps: RoutinePlanStep[] = [];
  for (const s of plan.steps) {
    if (s.op === "read_file" || s.op === "list_files" || s.op === "search_text") {
      const key = `${s.op}:${s.params.map((p) => p.type).join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    steps.push(s);
  }
  if (steps.length === 0) return null;
  return {
    ...plan,
    steps: steps.map((s, i) => ({ ...s, index: i })),
    localSteps: steps.filter((s) => s.approvedLocal).length,
    escalationRequired: steps.some((s) => !s.approvedLocal),
  };
}

function matchPatternToTrace(pattern: Pick<RoutinePattern, "steps">, trace: NormalizedTrace): { matched: boolean; matchedCount: number } {
  const evs = trace.events.filter((e) => e.success);
  let wi = 0;
  let matched = 0;
  for (const ev of evs) {
    const step = pattern.steps[wi];
    if (!step) break;
    if (ev.op === step.op && ev.slots.length === step.slots.length && ev.slots.every((s, i) => s.type === step.slots[i]?.type)) {
      wi += 1;
      matched += 1;
    }
  }
  return { matched: wi === pattern.steps.length, matchedCount: matched };
}

/**
 * Port of validator/replay.py + candidates ranking: verify candidates on a separate holdout set.
 * Training sessions may be supplied to exclude overlap. Output/build/maintenance metrics stay
 * explicit; missing maintenance cost is null (UNKNOWN), never invented.
 */
export function verifyCandidates(
  candidates: readonly RoutinePattern[],
  holdoutTraces: readonly NormalizedTrace[],
  opts: { trainingSessions?: ReadonlySet<string>; maintenanceCostMs?: number | null } = {},
): VerificationResult[] {
  const holdout = holdoutTraces.filter((t) => t && t.success === true && (!opts.trainingSessions || !opts.trainingSessions.has(t.sessionId)));
  const sessions = new Set(holdout.map((t) => t.sessionId));
  return candidates.map((cand) => {
    const plan = compileRoutineToPlan(cand);
    const matches = holdout.map((t) => matchPatternToTrace(cand, t)).filter((m) => m.matched);
    const allApproved = plan.steps.every((s) => s.approvedLocal);
    const reasons: string[] = [];
    if (!allApproved) reasons.push("unapproved_op_requires_model");
    if (holdout.length === 0) reasons.push("no_independent_holdout");
    if (matches.length === 0) reasons.push("no_holdout_match");
    const outputVerified = holdout.length > 0 && matches.length === holdout.length && holdout.every((t) => t.events.every((e) => e.op !== "other"));
    if (!outputVerified) reasons.push("output_not_verified_on_holdout");
    const verified = allApproved && outputVerified && holdout.length > 0;
    return {
      patternId: cand.id,
      verified,
      holdoutTasks: holdout.length,
      holdoutSessions: sessions.size,
      scopeMatch: matches.length === holdout.length,
      outputVerified,
      buildRequired: allApproved ? false : null,
      maintenanceCostMs: typeof opts.maintenanceCostMs === "number" && Number.isFinite(opts.maintenanceCostMs) && opts.maintenanceCostMs >= 0 ? opts.maintenanceCostMs : null,
      reasons: Array.from(new Set(reasons)),
    };
  });
}

/** Port of registry.py: scope/revision/permission-checked registry with local approval and expiry. */
export class RoutineRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  registerCandidate(pattern: RoutinePattern): RegistryEntry {
    const entry: RegistryEntry = {
      pattern,
      status: "candidate",
      projectId: null,
      revision: null,
      permissionEpoch: null,
      scope: null,
      expiresAt: null,
      approvedAt: null,
      maintenanceCostMs: null,
    };
    this.entries.set(pattern.id, entry);
    return entry;
  }

  markVerified(patternId: string, verification: VerificationResult): RegistryEntry | null {
    const e = this.entries.get(patternId);
    if (!e || !verification.verified || verification.patternId !== patternId) return null;
    e.status = "verified";
    e.maintenanceCostMs = verification.maintenanceCostMs;
    return e;
  }

  /** Local approval is required; transfer/notification identity never approves. */
  approve(
    patternId: string,
    binding: { projectId: string; revision: number; permissionEpoch: number; scope: string; ttlMs: number; now?: number; localApproval?: boolean },
  ): RegistryEntry | null {
    const e = this.entries.get(patternId);
    if (!e || e.status !== "verified" || binding.localApproval !== true) return null;
    if (!binding.projectId || !binding.scope || !Number.isFinite(binding.revision) || !Number.isFinite(binding.permissionEpoch)) return null;
    const now = binding.now ?? Date.now();
    if (!Number.isFinite(binding.ttlMs) || binding.ttlMs <= 0) return null;
    e.status = "approved";
    e.projectId = binding.projectId;
    e.revision = binding.revision;
    e.permissionEpoch = binding.permissionEpoch;
    e.scope = binding.scope;
    e.expiresAt = now + Math.floor(binding.ttlMs);
    e.approvedAt = now;
    return e;
  }

  /** Exact project/revision/permission/scope match, not expired. Mismatch suspends the entry. */
  lookup(
    patternId: string,
    ctx: { projectId: string; revision: number; permissionEpoch: number; scope: string; now?: number },
  ): RegistryEntry | null {
    const e = this.entries.get(patternId);
    if (!e) return null;
    if (e.status !== "approved") return null;
    const now = ctx.now ?? Date.now();
    if (e.expiresAt !== null && now >= e.expiresAt) {
      e.status = "suspended";
      return null;
    }
    if (e.projectId !== ctx.projectId || e.revision !== ctx.revision || e.permissionEpoch !== ctx.permissionEpoch || e.scope !== ctx.scope) {
      e.status = "suspended";
      return null;
    }
    return e;
  }

  revoke(patternId: string): boolean {
    const e = this.entries.get(patternId);
    if (!e) return false;
    e.status = "suspended";
    return true;
  }

  get(patternId: string): RegistryEntry | null {
    return this.entries.get(patternId) ?? null;
  }
}

/**
 * Port of runtime replay: only exact locally approved, in-scope, unexpired plans execute; each
 * approved read-only local step runs once. Uncertain remainder escalates to the existing budgeted
 * model without generating commands. Timeout/revision/permission changes cancel immediately.
 */
export async function replayRoutine(
  registry: RoutineRegistry,
  patternId: string,
  ctx: ReplayContext,
  executor: RoutineExecutor,
): Promise<ReplayResult> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const base: ReplayResult = {
    schema: "tv7.routineReplay.v1",
    ok: false,
    code: "NOT_APPROVED",
    patternId,
    executed: 0,
    steps: [],
    remainder: null,
    retries: 0,
    contentStored: false,
  };
  const entry = registry.lookup(patternId, {
    projectId: ctx.projectId,
    revision: ctx.revision,
    permissionEpoch: ctx.permissionEpoch,
    scope: ctx.scope,
    now: now(),
  });
  if (!entry) return { ...base, code: "NOT_APPROVED_OR_SCOPE_MISMATCH" };
  const plan = compileRoutineToPlan(entry.pattern);
  const steps: ReplayStepResult[] = [];
  let executed = 0;
  for (const step of plan.steps) {
    if (ctx.maxDurationMs !== undefined && now() - started > ctx.maxDurationMs) {
      return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
    }
    if (ctx.deadlineMs !== undefined && now() >= ctx.deadlineMs) {
      return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
    }
    if (ctx.permissionCheck) {
      const live = ctx.permissionCheck();
      if (live.permissionEpoch !== ctx.permissionEpoch) return { ...base, code: "CANCELED_PERMISSION_CHANGED", executed, steps };
      if (live.revision !== ctx.revision) return { ...base, code: "CANCELED_REVISION_CHANGED", executed, steps };
    }
    if (!step.approvedLocal) {
      return {
        ...base,
        code: "ESCALATE_TO_MODEL",
        executed,
        steps,
        remainder: { kind: "model_escalation", reason: `unapproved_step_${step.op}`, budgetAuthority: false },
      };
    }
    const params: Record<string, string | number> = {};
    for (const p of step.params) {
      const val = ctx.inputs?.[p.name];
      if (val === undefined || (p.type.startsWith("number") && typeof val !== "number") || (p.type.startsWith("string") && typeof val !== "string")) {
        return {
          ...base,
          code: "ESCALATE_TO_MODEL",
          executed,
          steps,
          remainder: { kind: "model_escalation", reason: `unresolved_slot_${p.type}`, budgetAuthority: false },
        };
      }
      params[p.name] = val;
    }
    let result: { ok: boolean; value?: string; bytes?: number };
    try {
      result = await executor({ op: step.op as ApprovedLocalOp, params }, executed);
    } catch {
      return { ...base, code: "STEP_FAILED", executed, steps };
    }
    if (!result || result.ok !== true) return { ...base, code: "STEP_FAILED", executed, steps };
    executed += 1;
    const value = typeof result.value === "string" ? result.value : "";
    steps.push({
      index: step.index,
      op: step.op,
      ok: true,
      outputDigest: value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : null,
      bytes: typeof result.bytes === "number" && Number.isFinite(result.bytes) ? result.bytes : Buffer.byteLength(value, "utf8"),
    });
    if (ctx.maxDurationMs !== undefined && now() - started > ctx.maxDurationMs) {
      return { ...base, code: "CANCELED_TIMEOUT", executed, steps };
    }
  }
  return { ...base, ok: true, code: "REPLAY_OK", executed, steps };
}

export interface UsageCostInput {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  toolCalls?: number | null;
  wallMs?: number | null;
  cacheHits?: number | null;
  cacheMisses?: number | null;
  verifiedTasks: number;
}

export interface PriceTable {
  inputPerMillion: number | null;
  outputPerMillion: number | null;
  cacheReadPerMillion?: number | null;
}

export interface SavingResult {
  schema: "tv7.saving.v1";
  scopeTokens: { baseline: number | null; routine: number | null; saved: number | null };
  outputTokens: { baseline: number | null; routine: number | null; saved: number | null };
  costUsd: { baseline: number | null; routine: number | null; savedPerTask: number | null };
  invoiceStatus: "UNKNOWN" | "KNOWN_PRICE_TABLE_ESTIMATE";
  verifiedTasks: number;
  perVerifiedTask: { tokensSaved: number | null; costUsdSaved: number | null; latencyMsSaved: number | null };
  percentagesSummed: false;
}

function finiteNonNeg(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function costFor(u: UsageCostInput, price: PriceTable | null | undefined): number | null {
  if (!price) return null;
  const inp = finiteNonNeg(u.inputTokens);
  const out = finiteNonNeg(u.outputTokens);
  const pin = finiteNonNeg(price.inputPerMillion);
  const pout = finiteNonNeg(price.outputPerMillion);
  if (inp === null || out === null || pin === null || pout === null) return null;
  const cacheRead = finiteNonNeg(u.cacheReadTokens ?? 0) ?? 0;
  const pcache = finiteNonNeg(price.cacheReadPerMillion ?? 0) ?? 0;
  return (inp * pin + out * pout + cacheRead * pcache) / 1_000_000;
}

/** Port of savings.py `price_usage`/`compute_saving` with explicit UNKNOWN invoice semantics. */
export function computeSaving(baseline: UsageCostInput, routine: UsageCostInput, priceTable?: PriceTable | null): SavingResult {
  const baseIn = finiteNonNeg(baseline.inputTokens);
  const routIn = finiteNonNeg(routine.inputTokens);
  const baseOut = finiteNonNeg(baseline.outputTokens);
  const routOut = finiteNonNeg(routine.outputTokens);
  const savedIn = baseIn !== null && routIn !== null ? baseIn - routIn : null;
  const savedOut = baseOut !== null && routOut !== null ? baseOut - routOut : null;
  const baseCost = costFor(baseline, priceTable);
  const routCost = costFor(routine, priceTable);
  const savedCost = baseCost !== null && routCost !== null ? baseCost - routCost : null;
  const tasks = Math.max(0, Math.floor(baseline.verifiedTasks));
  const routineTasks = Math.max(0, Math.floor(routine.verifiedTasks));
  const verifiedTasks = Math.min(tasks, routineTasks);
  const per = verifiedTasks > 0
    ? {
        tokensSaved: savedIn !== null && savedOut !== null ? (savedIn + savedOut) / verifiedTasks : null,
        costUsdSaved: savedCost !== null ? savedCost / verifiedTasks : null,
        latencyMsSaved: finiteNonNeg(baseline.wallMs) !== null && finiteNonNeg(routine.wallMs) !== null ? ((baseline.wallMs as number) - (routine.wallMs as number)) / verifiedTasks : null,
      }
    : { tokensSaved: null, costUsdSaved: null, latencyMsSaved: null };
  return {
    schema: "tv7.saving.v1",
    scopeTokens: { baseline: baseIn, routine: routIn, saved: savedIn },
    outputTokens: { baseline: baseOut, routine: routOut, saved: savedOut },
    costUsd: { baseline: baseCost, routine: routCost, savedPerTask: savedCost !== null && verifiedTasks > 0 ? savedCost / verifiedTasks : null },
    invoiceStatus: priceTable && baseCost !== null && routCost !== null ? "KNOWN_PRICE_TABLE_ESTIMATE" : "UNKNOWN",
    verifiedTasks,
    perVerifiedTask: per,
    percentagesSummed: false,
  };
}

/** Port of break_even.py math (not SVG): maintenance/build cost / saving per verified task. */
export function breakEvenTasks(input: { maintenanceCostUsd: number | null; savingPerTaskUsd: number | null }): { breakEvenTasks: number | null; code: "KNOWN" | "UNKNOWN"; reason: string } {
  const cost = finiteNonNeg(input.maintenanceCostUsd);
  const per = input.savingPerTaskUsd;
  if (cost === null) return { breakEvenTasks: null, code: "UNKNOWN", reason: "maintenance_cost_unknown" };
  if (per === null || !Number.isFinite(per)) return { breakEvenTasks: null, code: "UNKNOWN", reason: "saving_per_task_unknown" };
  if (per <= 0) return { breakEvenTasks: null, code: "UNKNOWN", reason: "no_positive_saving" };
  return { breakEvenTasks: Math.ceil(cost / per), code: "KNOWN", reason: "computed_from_verified_unit_costs" };
}
