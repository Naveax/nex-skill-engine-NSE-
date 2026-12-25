/**
 * V17 native virtual provider: an OpenAI-compatible localhost HTTP server exposing exactly four
 * virtual models (model-router/economy, balanced, ultra, dynamic-hybrid). Virtual identity is
 * separated from the actual underlying provider/model chosen per effective profile policy.
 *
 * Composes the existing router/profile/verification/ledger logic; does not duplicate any engine.
 * Fail-closed behavior:
 *  - no eligible actual model -> 503, never fabricates an answer/model/token count/cost
 *  - free-only / unpaid authorization enforced from hard constraints
 *  - recursion loop guards (self-upstream, internal/recursive headers, virtual identity from upstream)
 *  - verification-independent budgets, concurrency limiter, idempotency, cancellation, SSE/non-SSE,
 *    tools/tool results and structured-output validation.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_PROFILE, PROFILE_IDS, PROFILE_CONTRACTS, CORE_PROFILE_IDS,
  DynamicHybridController, resolveProfileName, UnknownProfileError,
  evaluateVerificationGate, type CoreProfileId, type EffectivePolicy, type HybridDecision, type ProfileScoresV17,
  type LegacyPolicyModifiers, type ProfileId, type TaskSignalsV17, type UserHardConstraints,
  mergeChildConstraints,
} from "./profiles.ts";
import {
  HttpOpenAIUpstream, NoEligibleModelError, RecursionLoopError, UpstreamAbortedError, UpstreamError,
  estimateListCostUsd, normalizeUsage, selectActualModel, toOpenAIUsage,
  type ActualModelInfo, type ChatMessage, type ChatToolCall, type ChatUpstream, type UpstreamCompletion,
  type UpstreamStreamEvent, type UsageV17,
} from "./upstream.ts";
import {
  FALLBACK_SYSTEM_ROUTER, checkTraceLoop, fallbackResponseHeaders, mergeVisitedRoutes, parseFallbackTrace,
  type FallbackTrace,
} from "../v23/fallbackTrace.ts";

export const VIRTUAL_PROVIDER_VERSION = "v17.virtualProvider.1";

// ---------------- Ledger (real request/usage/cost accounting; never fabricated) ----------------

export interface ProviderErrorInfo { status: number; code: string; message: string; type?: string }

export interface ProviderRequestRecord {
  requestId: string;
  correlationId: string;
  receivedAt: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  virtualModel: string;
  requestedModel: string;
  requestedProfile: string;
  effectiveProfile: ProfileId | "none";
  selectedProfile?: CoreProfileId | "computer-use";
  legacyAliasUsed: boolean;
  hybrid: boolean;
  hybridDecision?: {
    selectedAt: string;
    reasons: string[];
    scores: ProfileScoresV17;
    evidenceBasis: string;
    constraintsApplied: string[];
    userPinned: boolean;
  };
  actualModel: string | null;
  actualProvider: string | null;
  servedModel: string | null;
  modelIdentityMismatch: boolean;
  stream: boolean;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "rejected";
  finishReason: string | null;
  usage: UsageV17 | null;
  usageKnown: boolean;
  listCostUsd: number | null;
  costKnown: boolean;
  error: ProviderErrorInfo | null;
  toolCalls: number;
  structuredOutput: boolean;
  structuredOutputValid: boolean | null;
  recursionDepth: number;
  idempotencyKey: string | null;
  idempotentReplayOf: string | null;
  partial: boolean;
  eventsEmitted: number;
  bytesSent: number;
  policy?: {
    freeOnly: boolean;
    paidAllowed: boolean;
    budgetCapUsd: number | null;
    maxConcurrency: number;
    verificationMinIndependentChecks: number;
    appliedHardConstraints: string[];
    explanation: string[];
  };
}

export class ProviderLedger {
  private records = new Map<string, ProviderRequestRecord>();
  private order: string[] = [];
  knownListCostUsd = 0;
  unknownCostRequests = 0;
  paidAuthorizedCompleted = 0;

  add(rec: ProviderRequestRecord): ProviderRequestRecord {
    this.records.set(rec.requestId, rec);
    this.order.push(rec.requestId);
    return rec;
  }
  get(id: string): ProviderRequestRecord | undefined { return this.records.get(id); }
  has(id: string): boolean { return this.records.has(id); }
  list(limit = 100): ProviderRequestRecord[] {
    const ids = this.order.slice(-Math.max(1, limit));
    return ids.map((id) => this.records.get(id)!).filter(Boolean);
  }
  update(id: string, patch: Partial<ProviderRequestRecord>): ProviderRequestRecord | undefined {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    Object.assign(rec, patch);
    return rec;
  }
  accountCompletion(rec: ProviderRequestRecord): void {
    if (rec.status === "completed" && rec.listCostUsd !== null) this.knownListCostUsd = Number((this.knownListCostUsd + rec.listCostUsd).toFixed(8));
    if (rec.status === "completed" && rec.listCostUsd === null && rec.actualModel && rec.actualProvider) this.unknownCostRequests++;
    if (rec.status === "completed" && rec.policy && rec.policy.paidAllowed === false) { /* zero-paid */ }
    if (rec.status === "completed" && rec.actualModel && rec.usageKnown) {
      // paidAuthorizedCompleted tracked only if model known non-free via list cost > 0
      if ((rec.listCostUsd ?? 0) > 0) this.paidAuthorizedCompleted++;
    }
  }
  summary() {
    const all = Array.from(this.records.values());
    const byStatus: Record<string, number> = {};
    for (const r of all) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const withUsage = all.filter((r) => r.usageKnown);
    const missingUsage = all.filter((r) => r.status === "completed" && !r.usageKnown);
    const sum = (fn: (u: UsageV17) => number | undefined) => withUsage.reduce((a, r) => a + (fn(r.usage!) ?? 0), 0);
    const completed = all.filter((r) => r.status === "completed");
    return {
      total: all.length,
      byStatus,
      completed: completed.length,
      completedWithUsage: withUsage.length,
      completedMissingUsage: missingUsage.length,
      missingUsageNote: "missing upstream usage is reported as unknown and never fabricated",
      tokensReported: {
        input: sum((u) => u.inputTokens),
        output: sum((u) => u.outputTokens),
        reasoning: sum((u) => u.reasoningTokens),
        cacheRead: sum((u) => u.cacheReadTokens),
        total: sum((u) => u.totalTokens),
      },
      knownListCostUsd: Number(this.knownListCostUsd.toFixed(8)),
      unknownCostRequests: this.unknownCostRequests,
      paidPositiveCostCompletions: this.paidAuthorizedCompleted,
      costNote: "list-price proxy only; not actual billing. Free models report $0; unknown pricing/usage reports null.",
      hybridDecisions: completed.filter((r) => r.hybrid).length,
      requests: all.map((r) => ({ ...r })),
    };
  }
}

// ---------------- Validation + helpers ----------------

type ErrorType = "invalid_request_error" | "authentication_error" | "not_found_error" | "rate_limit_error" | "server_error" | "recursion_guard_error" | "insufficient_quota";

function openAIError(status: number, message: string, type: ErrorType, code: string, param: string | null = null) {
  return { error: { message, type, code, param } };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}
function sendError(res: ServerResponse, status: number, message: string, type: ErrorType, code: string, headers: Record<string, string> = {}, param: string | null = null): void {
  sendJson(res, status, openAIError(status, message, type, code, param), headers);
}

function safeHeader(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > max || /[\r\n]/.test(s)) return null;
  return s;
}
function sha256(s: string | Buffer): string { return createHash("sha256").update(s).digest("hex"); }
function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest(); const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

const VALID_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);

function validateChatBody(body: any): { ok: true; value: ChatRequestParsed } | { ok: false; error: string; code: string; param?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "request body must be a JSON object", code: "invalid_body" };
  if (typeof body.model !== "string" || !body.model.trim()) return { ok: false, error: "model is required", code: "model_required", param: "model" };
  if (!Array.isArray(body.messages) || body.messages.length === 0) return { ok: false, error: "messages must be a non-empty array", code: "invalid_messages", param: "messages" };
  const messages: ChatMessage[] = [];
  for (let i = 0; i < body.messages.length; i++) {
    const m = body.messages[i];
    if (!m || typeof m !== "object") return { ok: false, error: `messages[${i}] must be an object`, code: "invalid_messages", param: `messages[${i}]` };
    if (!VALID_ROLES.has(m.role)) return { ok: false, error: `messages[${i}].role invalid`, code: "invalid_messages", param: `messages[${i}].role` };
    if (m.role === "tool") {
      if (typeof m.tool_call_id !== "string" || !m.tool_call_id.trim()) return { ok: false, error: `messages[${i}] tool message requires tool_call_id`, code: "invalid_tool_message", param: `messages[${i}].tool_call_id` };
    }
    if (m.content !== undefined && m.content !== null && typeof m.content !== "string" && !Array.isArray(m.content)) {
      return { ok: false, error: `messages[${i}].content must be string, array or null`, code: "invalid_messages", param: `messages[${i}].content` };
    }
    if (m.role === "assistant" && m.tool_calls !== undefined) {
      if (!Array.isArray(m.tool_calls)) return { ok: false, error: `messages[${i}].tool_calls must be an array`, code: "invalid_messages", param: `messages[${i}].tool_calls` };
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc !== "object" || typeof tc.id !== "string" || !tc.id || !tc.function || typeof tc.function.name !== "string" || typeof tc.function.arguments !== "string") {
          return { ok: false, error: `messages[${i}].tool_calls entries require id and function{name,arguments}`, code: "invalid_tool_call", param: `messages[${i}].tool_calls` };
        }
      }
    }
    messages.push(m as ChatMessage);
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return { ok: false, error: "tools must be an array", code: "invalid_tools", param: "tools" };
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      if (!t || typeof t !== "object" || t.type !== "function" || !t.function || typeof t.function !== "object" || typeof t.function.name !== "string" || !t.function.name.trim()) {
        return { ok: false, error: `tools[${i}] must be a function tool with function.name`, code: "invalid_tools", param: `tools[${i}]` };
      }
      if (t.function.parameters !== undefined && (typeof t.function.parameters !== "object" || t.function.parameters === null)) {
        return { ok: false, error: `tools[${i}].function.parameters must be a JSON schema object`, code: "invalid_tools", param: `tools[${i}].function.parameters` };
      }
    }
  }
  if (body.response_format !== undefined) {
    const rf = body.response_format;
    if (!rf || typeof rf !== "object" || !["text", "json_object", "json_schema"].includes(rf.type)) {
      return { ok: false, error: "response_format.type must be text|json_object|json_schema", code: "invalid_response_format", param: "response_format" };
    }
    if (rf.type === "json_schema") {
      const js = rf.json_schema;
      if (!js || typeof js !== "object" || typeof js.name !== "string" || !js.name || typeof js.schema !== "object" || js.schema === null) {
        return { ok: false, error: "json_schema response_format requires json_schema{name,schema}", code: "invalid_response_format", param: "response_format.json_schema" };
      }
    }
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") return { ok: false, error: "stream must be boolean", code: "invalid_stream", param: "stream" };
  if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0)) return { ok: false, error: "max_tokens must be a positive integer", code: "invalid_max_tokens", param: "max_tokens" };
  if (body.temperature !== undefined && (typeof body.temperature !== "number" || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) return { ok: false, error: "temperature must be a number in [0,2]", code: "invalid_temperature", param: "temperature" };
  if (body.top_p !== undefined && (typeof body.top_p !== "number" || !Number.isFinite(body.top_p) || body.top_p < 0 || body.top_p > 1)) return { ok: false, error: "top_p must be a number in [0,1]", code: "invalid_top_p", param: "top_p" };
  if (body.stop !== undefined && typeof body.stop !== "string" && !(Array.isArray(body.stop) && body.stop.every((s: unknown) => typeof s === "string"))) return { ok: false, error: "stop must be string or string[]", code: "invalid_stop", param: "stop" };
  return { ok: true, value: { model: body.model, messages, tools: body.tools, tool_choice: body.tool_choice, response_format: body.response_format, max_tokens: body.max_tokens, temperature: body.temperature, top_p: body.top_p, stop: body.stop, stream: body.stream === true } };
}

interface ChatRequestParsed {
  model: string;
  messages: ChatMessage[];
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: any;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  stream: boolean;
}

/** Minimal JSON-schema validation sufficient for structured-output contract enforcement (no invented coercions). */
export function validateJsonSchema(value: any, schema: any, path = "$"): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const visit = (v: any, s: any, p: string) => {
    if (!s || typeof s !== "object") return;
    if (s.enum && !s.enum.some((e: any) => JSON.stringify(e) === JSON.stringify(v))) { errors.push(`${p}: not in enum`); return; }
    if (s.type) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      const ok = types.some((t: string) => {
        if (t === "null") return v === null;
        if (t === "array") return Array.isArray(v);
        if (t === "object") return v !== null && typeof v === "object" && !Array.isArray(v);
        if (t === "integer") return typeof v === "number" && Number.isInteger(v);
        if (t === "number") return typeof v === "number" && Number.isFinite(v);
        if (t === "string") return typeof v === "string";
        if (t === "boolean") return typeof v === "boolean";
        return true;
      });
      if (!ok) { errors.push(`${p}: expected ${types.join("|")}`); return; }
    }
    if (typeof v === "string") {
      if (typeof s.minLength === "number" && v.length < s.minLength) errors.push(`${p}: shorter than minLength`);
      if (typeof s.maxLength === "number" && v.length > s.maxLength) errors.push(`${p}: longer than maxLength`);
    }
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) errors.push(`${p}: below minimum`);
      if (typeof s.maximum === "number" && v > s.maximum) errors.push(`${p}: above maximum`);
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === "number" && v.length < s.minItems) errors.push(`${p}: fewer than minItems`);
      if (s.items) v.forEach((item, i) => visit(item, s.items, `${p}[${i}]`));
    }
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      if (Array.isArray(s.required)) for (const k of s.required) if (!(k in v)) errors.push(`${p}.${k}: required`);
      if (s.properties) {
        for (const [k, sub] of Object.entries(s.properties)) if (k in v) visit(v[k], sub, `${p}.${k}`);
        if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in s.properties)) errors.push(`${p}.${k}: additional property not allowed`);
      }
    }
  };
  visit(value, schema, path);
  return { valid: errors.length === 0, errors };
}

function validateStructuredOutput(responseFormat: any, text: string | null, hasToolCalls: boolean): { valid: boolean; error?: string } {
  if (!responseFormat || responseFormat.type === "text") return { valid: true };
  if (hasToolCalls) return { valid: true }; // tool calls are a separate protocol branch; no fabricated content
  if (typeof text !== "string" || !text.trim()) return { valid: false, error: "structured output required but response content was empty" };
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return { valid: false, error: "response content is not valid JSON under response_format" }; }
  if (responseFormat.type === "json_object") {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { valid: false, error: "json_object response must be a JSON object" };
    return { valid: true };
  }
  if (responseFormat.type === "json_schema") {
    const schema = responseFormat.json_schema?.schema;
    const v = validateJsonSchema(parsed, schema);
    if (!v.valid) return { valid: false, error: `json_schema mismatch: ${v.errors.slice(0, 3).join("; ")}` };
    return { valid: true };
  }
  return { valid: false, error: `unsupported response_format type ${String(responseFormat.type)}` };
}

function extractLastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join(" ");
  }
  return "";
}

// ---------------- Bounded concurrency limiter ----------------

class QueueFullError extends Error { constructor(msg: string) { super(msg); this.name = "QueueFullError"; } }
class Limiter {
  private active = 0;
  private queue: Array<{ resolve: () => void; reject: (e: Error) => void; onAbort?: () => void; signal?: AbortSignal }> = [];
  peak = 0;
  constructor(private readonly max: number, private readonly maxQueue: number) {}
  get stats() { return { active: this.active, queued: this.queue.length, max: this.max, peak: this.peak }; }
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new UpstreamAbortedError("request cancelled while queued"));
    if (this.active < this.max) {
      this.active++; this.peak = Math.max(this.peak, this.active);
      return Promise.resolve(() => this.release());
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new QueueFullError("provider concurrency queue is full"));
    return new Promise((resolve, reject) => {
      const entry: Limiter["queue"][number] = { resolve: () => { cleanup(); this.active++; this.peak = Math.max(this.peak, this.active); resolve(() => this.release()); }, reject, signal };
      const onAbort = () => { const idx = this.queue.indexOf(entry); if (idx >= 0) this.queue.splice(idx, 1); cleanup(); reject(new UpstreamAbortedError("request cancelled while queued")); };
      const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };
      entry.onAbort = onAbort;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
    });
  }
  private release() {
    this.active = Math.max(0, this.active - 1);
    while (this.queue.length) {
      const next = this.queue.shift()!;
      if (next.signal?.aborted) { next.onAbort?.(); continue; }
      next.resolve();
      break;
    }
  }
}

// ---------------- Provider options + server ----------------

export interface VirtualProviderOptions {
  host?: string; // default 127.0.0.1
  port?: number; // default 18765
  apiKey?: string | null;
  apiKeyEnv?: string;
  upstream: ChatUpstream;
  catalog: ActualModelInfo[];
  policies?: UserHardConstraints;
  controller?: DynamicHybridController;
  /** Recursion guard: max accepted x-model-router-hop (default 1 -> hop 0 allowed, hop >=1 rejected). */
  maxRecursionDepth?: number;
  maxConcurrency?: number; // default 8
  maxQueue?: number; // default 64
  maxBodyBytes?: number; // default 2 MiB
  requestTimeoutMs?: number; // default 180000
  idempotencyTtlMs?: number; // default 10 minutes
  now?: () => number;
  onEvent?: (ev: ProviderEvent) => void;
  /** Optional attached handler (e.g. dashboard) invoked before 404 fallback. Return true if handled. */
  attachHandler?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
}

export type ProviderEvent =
  | { type: "request.received" | "request.queued" | "request.started" | "request.completed" | "request.failed" | "request.cancelled" | "request.rejected" | "request.replayed"; at: number; record: ProviderRequestRecord }
  | { type: "provider.listening"; at: number; host: string; port: number; virtualModels: string[] }
  | { type: "provider.closed"; at: number };

export interface IdempotencySnapshot { status: number; headers: Record<string, string>; body: string; kind: "json" | "sse"; requestId: string; createdAt: number }

interface InFlight {
  requestId: string;
  controller: AbortController;
  stream: boolean;
  cancelled: boolean;
  cancelReason: string | null;
  timedOut: boolean;
  finalized: boolean;
  started: boolean;
  createdAt: number;
  done: Promise<void>;
}

export interface VirtualProvider {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly ledger: ProviderLedger;
  readonly controller: DynamicHybridController;
  readonly metrics: { requestsReceived: number; requestsCompleted: number; requestsFailed: number; requestsCancelled: number; requestsRejected: number; idempotentReplays: number; recursionBlocked: number; structuredOutputRejected: number; usageMissing: number; maxObservedConcurrency: number };
  inFlight(): Array<{ requestId: string; stream: boolean; startedAt?: number; status: string }>;
  cancelRequest(requestId: string, reason?: string): { ok: boolean; status: string };
  listen(portOverride?: number): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  /** Direct fetch-compatible handler for in-process tests (no socket required). */
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function createVirtualProvider(opts: VirtualProviderOptions): VirtualProvider {
  const host = opts.host ?? "127.0.0.1";
  const defaultPort = opts.port ?? 18765;
  const now = opts.now ?? Date.now;
  const maxBodyBytes = opts.maxBodyBytes ?? 2 * 1024 * 1024;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 180000;
  const idempotencyTtlMs = opts.idempotencyTtlMs ?? 10 * 60 * 1000;
  const maxRecursionDepth = opts.maxRecursionDepth ?? 1;
  const maxConcurrency = Math.max(1, opts.maxConcurrency ?? 8);
  const limiter = new Limiter(maxConcurrency, opts.maxQueue ?? 64);
  const ledger = new ProviderLedger();
  const controller = opts.controller ?? new DynamicHybridController();
  const inFlightMap = new Map<string, InFlight>();
  const idempotency = new Map<string, { bodyHash: string; state: "in_flight" | "completed"; requestId: string; snapshot?: IdempotencySnapshot; done: Promise<IdempotencySnapshot | null>; resolve: (s: IdempotencySnapshot | null) => void; cleanup?: ReturnType<typeof setTimeout> }>();
  const expectedKey = opts.apiKey ?? (opts.apiKeyEnv ? process.env[opts.apiKeyEnv] : undefined);
  const metrics = { requestsReceived: 0, requestsCompleted: 0, requestsFailed: 0, requestsCancelled: 0, requestsRejected: 0, idempotentReplays: 0, recursionBlocked: 0, structuredOutputRejected: 0, usageMissing: 0, maxObservedConcurrency: 0 };
  let boundHost = host; let boundPort = defaultPort; let selfOrigin: string | null = null; let closed = false;

  const emit = (ev: ProviderEvent) => { try { opts.onEvent?.(ev); } catch { /* event subscriber must not break serving */ } };
  const baseHeaders = (requestId: string, correlationId: string, extra: Record<string, string> = {}) => ({ "x-request-id": requestId, "x-correlation-id": correlationId, ...extra });

  function checkAuth(req: IncomingMessage): { ok: boolean; reason?: string } {
    if (!expectedKey) return { ok: true };
    const h = req.headers.authorization;
    const bearer = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : null;
    const alt = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : null;
    const supplied = bearer ?? alt;
    if (!supplied) return { ok: false, reason: "missing bearer API key" };
    return constantTimeEquals(supplied, expectedKey) ? { ok: true } : { ok: false, reason: "invalid API key" };
  }

  function makeRecord(partial: Partial<ProviderRequestRecord> & { requestId: string; correlationId: string }): ProviderRequestRecord {
    return {
      receivedAt: now(), virtualModel: "model-router/unknown", requestedModel: "", requestedProfile: "unknown", effectiveProfile: "none",
      legacyAliasUsed: false, hybrid: false, actualModel: null, actualProvider: null, servedModel: null, modelIdentityMismatch: false,
      stream: false, status: "queued", finishReason: null, usage: null, usageKnown: false, listCostUsd: null, costKnown: false,
      error: null, toolCalls: 0, structuredOutput: false, structuredOutputValid: null, recursionDepth: 0, idempotencyKey: null,
      idempotentReplayOf: null, partial: false, eventsEmitted: 0, bytesSent: 0, ...partial,
    };
  }

  function recordRejection(rec: ProviderRequestRecord, status: number, code: string, message: string, type: ErrorType, headers: Record<string, string>, res: ServerResponse): void {
    rec.status = "rejected"; rec.endedAt = now(); rec.durationMs = rec.endedAt - rec.receivedAt;
    rec.error = { status, code, message, type };
    ledger.add(rec); metrics.requestsRejected++;
    emit({ type: "request.rejected", at: now(), record: rec });
    sendError(res, status, message, type, code, headers);
  }

  function deriveSignals(body: ChatRequestParsed, req: IncomingMessage): TaskSignalsV17 {
    const text = extractLastUserText(body.messages);
    const est = Math.ceil(body.messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0) / 4);
    const parseNum = (name: string, lo: number, hi: number): number | undefined => {
      const raw = req.headers[name]; if (typeof raw !== "string" || !raw.trim()) return undefined;
      const n = Number(raw); return Number.isFinite(n) && n >= lo && n <= hi ? n : undefined;
    };
    const complexity = parseNum("x-model-router-complexity", 1, 5);
    const risk = parseNum("x-model-router-risk", 0, 4);
    const verDiff = parseNum("x-model-router-verification-difficulty", 1, 5);
    const phaseRaw = req.headers["x-model-router-phase"]; const phase = typeof phaseRaw === "string" && ["task", "subtask", "agent", "phase"].includes(phaseRaw) ? phaseRaw as TaskSignalsV17["phase"] : "task";
    const latencyCritical = req.headers["x-model-router-latency-critical"] === "1" || req.headers["x-model-router-latency-critical"] === "true";
    return {
      text, estimatedTokens: est, complexity: complexity as TaskSignalsV17["complexity"] | undefined, risk: risk as TaskSignalsV17["risk"] | undefined,
      verificationDifficulty: verDiff as TaskSignalsV17["verificationDifficulty"] | undefined,
      requiresTools: Array.isArray(body.tools) && body.tools.length > 0, requiresCode: /\b(code|implement|fix|bug|python|typescript|c\+\+|javascript|rust|go|refactor)\b/i.test(text),
      deterministicOp: /\b(deterministic|exact transform|mechanical|without inference|dsl)\b/i.test(text),
      latencyCritical, phase, family: typeof req.headers["x-model-router-family"] === "string" ? String(req.headers["x-model-router-family"]).slice(0, 80) : undefined,
    };
  }

  function mergeRequestConstraints(base: UserHardConstraints, req: IncomingMessage): { constraints: UserHardConstraints; errors: string[] } {
    const tightening: UserHardConstraints = {};
    const errors: string[] = [];
    const fo = req.headers["x-model-router-free-only"];
    if (fo === "1" || fo === "true") tightening.freeOnly = true;
    const bud = req.headers["x-model-router-budget-usd"];
    if (typeof bud === "string" && bud.trim()) {
      const n = Number(bud);
      if (!Number.isFinite(n) || n < 0) errors.push("x-model-router-budget-usd must be a non-negative number");
      else tightening.budgetCapUsd = n;
    }
    const dl = req.headers["x-model-router-deadline-ms"];
    if (typeof dl === "string" && dl.trim()) {
      const n = Number(dl);
      if (!Number.isFinite(n) || n <= 0) errors.push("x-model-router-deadline-ms must be a positive number");
      else tightening.deadlineMs = n;
    }
    if (errors.length) return { constraints: base, errors };
    // Request headers can only tighten; mergeChildConstraints throws on attempts to broaden scope/perms.
    try {
      if (Object.keys(tightening).length === 0) return { constraints: { ...base }, errors: [] };
      // Use an unconstrained parent shape with base as the authority.
      const merged = mergeChildConstraints(base, tightening);
      return { constraints: merged.constraints, errors: [] };
    } catch (e: any) {
      return { constraints: base, errors: [String(e?.message ?? e)] };
    }
  }

  async function readBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; status: number; code: string; message: string }> {
    return new Promise((resolve) => {
      let size = 0; const chunks: Buffer[] = []; let done = false;
      const finish = (r: any) => { if (!done) { done = true; resolve(r); } };
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { finish({ ok: false, status: 413, code: "payload_too_large", message: `request body exceeds ${maxBytes} bytes` }); req.resume(); return; }
        chunks.push(chunk);
      });
      req.on("end", () => { if (!done) finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }); });
      req.on("error", (e: any) => finish({ ok: false, status: 400, code: "invalid_request", message: `request stream error: ${String(e?.message ?? e).slice(0, 120)}` }));
      req.on("aborted", () => finish({ ok: false, status: 400, code: "request_aborted", message: "request aborted while reading body" }));
    });
  }

  function replaySnapshot(res: ServerResponse, snap: IdempotencySnapshot, correlationId: string, requestIdHeader: string): void {
    const headers: Record<string, string> = { ...snap.headers, "x-request-id": requestIdHeader, "x-correlation-id": correlationId, "x-model-router-idempotent-replay": "true", "x-model-router-replayed-from": snap.requestId };
    if (res.writableEnded) return;
    res.writeHead(snap.status, headers);
    res.end(snap.body);
  }

  function finishIdempotency(key: string, entry: any, snapshot: IdempotencySnapshot | null): void {
    const cur = idempotency.get(key);
    if (cur !== entry) { entry.resolve(snapshot); return; }
    if (snapshot) {
      entry.state = "completed"; entry.snapshot = snapshot;
      entry.cleanup = setTimeout(() => { if (idempotency.get(key) === entry) idempotency.delete(key); }, idempotencyTtlMs);
      if (entry.cleanup.unref) entry.cleanup.unref();
      entry.resolve(snapshot);
    } else {
      idempotency.delete(key);
      entry.resolve(null);
    }
  }

  async function handleChat(req: IncomingMessage, res: ServerResponse, reqIdFromHeader: string | null, correlationId: string): Promise<void> {
    const requestId = reqIdFromHeader ?? `mrv_${now().toString(36)}_${randomUUID().slice(0, 8)}`;
    let rec: ProviderRequestRecord | null = null;
    let headers = baseHeaders(requestId, correlationId);
    metrics.requestsReceived++;

    // Cross-system fallback safety headers (visited routes, hop limit, mode; NEX <-> Router).
    const traceParsed = parseFallbackTrace(req.headers, { defaultOrigin: "client" });
    if (!traceParsed.ok) {
      rec = makeRecord({ requestId, correlationId, recursionDepth: 0 });
      return recordRejection(rec, traceParsed.status, traceParsed.code, traceParsed.message, traceParsed.status === 508 ? "recursion_guard_error" : "invalid_request_error", headers, res);
    }
    const fallbackTrace: FallbackTrace = {
      ...traceParsed.trace,
      requestId: traceParsed.trace.requestId ?? requestId,
      correlationId: traceParsed.trace.correlationId ?? correlationId,
    };
    const fallbackLoop = checkTraceLoop(fallbackTrace, "model-router");
    headers = { ...headers, ...fallbackResponseHeaders(fallbackTrace) };
    if (fallbackLoop.blocked) {
      metrics.recursionBlocked++;
      rec = makeRecord({ requestId, correlationId, recursionDepth: fallbackTrace.hop, status: "rejected" });
      rec.error = { status: fallbackLoop.status ?? 508, code: fallbackLoop.code ?? "fallback_loop_detected", message: fallbackLoop.message ?? "fallback loop blocked", type: "recursion_guard_error" };
      rec.endedAt = now(); rec.durationMs = 0;
      ledger.add(rec); metrics.requestsRejected++;
      emit({ type: "request.rejected", at: now(), record: rec });
      return sendError(res, rec.error.status, rec.error.message, "recursion_guard_error", rec.error.code, headers);
    }
    const fallbackHeaderBase = fallbackResponseHeaders(fallbackTrace, { extraVisited: [FALLBACK_SYSTEM_ROUTER] });

    // Recursion guard headers (inbound internal/recursive calls must use actual models directly).
    const internalHeader = req.headers["x-model-router-internal"];
    const hopRaw = req.headers["x-model-router-hop"] ?? req.headers["x-model-router-depth"];
    let hop = 0;
    if (typeof hopRaw === "string" && hopRaw.trim()) {
      const n = Number(hopRaw);
      if (!Number.isInteger(n) || n < 0) {
        rec = makeRecord({ requestId, correlationId, recursionDepth: 0 });
        return recordRejection(rec, 400, "invalid_recursion_header", "x-model-router-hop must be a non-negative integer", "invalid_request_error", headers, res);
      }
      hop = n;
    }
    if (internalHeader !== undefined || hop >= maxRecursionDepth) {
      metrics.recursionBlocked++;
      rec = makeRecord({ requestId, correlationId, recursionDepth: hop, status: "rejected" });
      rec.error = { status: 508, code: "recursion_detected", message: `recursive virtual provider call blocked (internal=${internalHeader !== undefined}, hop=${hop}, maxDepth=${maxRecursionDepth}); internal calls must use the actual provider/model`, type: "recursion_guard_error" };
      rec.endedAt = now(); rec.durationMs = 0;
      ledger.add(rec); metrics.requestsRejected++;
      emit({ type: "request.rejected", at: now(), record: rec });
      return sendError(res, 508, rec.error.message, "recursion_guard_error", "recursion_detected", headers);
    }
    const earlyIdemKey = safeHeader(req.headers["idempotency-key"], 200);
    if (reqIdFromHeader && !(earlyIdemKey && idempotency.has(earlyIdemKey)) && (inFlightMap.has(reqIdFromHeader) || ledger.has(reqIdFromHeader))) {
      rec = makeRecord({ requestId: `mrv_dup_${randomUUID().slice(0, 8)}`, correlationId, recursionDepth: hop });
      rec.status = "rejected"; rec.error = { status: 409, code: "duplicate_request_id", message: "x-request-id was already used; duplicate in-flight/completed request rejected", type: "invalid_request_error" };
      rec.endedAt = now(); rec.durationMs = 0; ledger.add(rec); metrics.requestsRejected++;
      emit({ type: "request.rejected", at: now(), record: rec });
      return sendError(res, 409, rec.error.message, "invalid_request_error", "duplicate_request_id", headers);
    }

    const bodyResult = await readBody(req, maxBodyBytes);
    if (!bodyResult.ok) {
      rec = makeRecord({ requestId, correlationId, recursionDepth: hop });
      const type: ErrorType = bodyResult.status === 413 ? "invalid_request_error" : "invalid_request_error";
      return recordRejection(rec, bodyResult.status, bodyResult.code, bodyResult.message, type, headers, res);
    }
    let rawBody: any;
    try { rawBody = JSON.parse(bodyResult.text); } catch {
      rec = makeRecord({ requestId, correlationId, recursionDepth: hop });
      return recordRejection(rec, 400, "invalid_json", "request body is not valid JSON", "invalid_request_error", headers, res);
    }
    const validated = validateChatBody(rawBody);
    if (!validated.ok) {
      rec = makeRecord({ requestId, correlationId, recursionDepth: hop });
      return recordRejection(rec, 400, validated.code, validated.error, "invalid_request_error", headers, res);
    }
    const body = validated.value;
    const bodyHash = sha256(JSON.stringify(rawBody));
    const idemKey = safeHeader(req.headers["idempotency-key"], 200);

    // Resolve virtual model -> profile (legacy aliases migrate safely; unknown -> 404).
    let resolved: ReturnType<typeof resolveProfileName>;
    try { resolved = resolveProfileName(body.model); } catch (e) {
      if (e instanceof UnknownProfileError) {
        rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, stream: body.stream, idempotencyKey: idemKey });
        return recordRejection(rec, 404, "model_not_found", `unknown virtual model '${body.model}'; available: ${PROFILE_IDS.map((p) => `model-router/${p}`).join(", ")}`, "not_found_error", headers, res);
      }
      throw e;
    }
    const virtualModel = `model-router/${resolved.profileId}`;

    // Idempotency lookup / coalescing before doing expensive work.
    if (idemKey) {
      const existing = idempotency.get(idemKey);
      if (existing) {
        if (existing.bodyHash !== bodyHash) {
          rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, requestedProfile: resolved.profileId, legacyAliasUsed: resolved.legacyAlias, stream: body.stream, idempotencyKey: idemKey });
          return recordRejection(rec, 409, "idempotency_conflict", "Idempotency-Key was already used with a different request body", "invalid_request_error", headers, res);
        }
        if (existing.state === "completed" && existing.snapshot) {
          metrics.idempotentReplays++;
          const replayRec = makeRecord({ requestId: existing.requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, requestedProfile: resolved.profileId, effectiveProfile: resolved.profileId, legacyAliasUsed: resolved.legacyAlias, stream: body.stream, idempotencyKey: idemKey, idempotentReplayOf: existing.requestId, status: "completed", endedAt: now() });
          replayRec.durationMs = 0; ledger.add(replayRec);
          emit({ type: "request.replayed", at: now(), record: replayRec });
          return replaySnapshot(res, existing.snapshot, correlationId, reqIdFromHeader ?? requestId);
        }
        // In-flight: wait for original completion, then replay success or report prior failure.
        const snap = await existing.done;
        if (snap) {
          metrics.idempotentReplays++;
          const replayRec = makeRecord({ requestId: existing.requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, requestedProfile: resolved.profileId, effectiveProfile: resolved.profileId, legacyAliasUsed: resolved.legacyAlias, stream: body.stream, idempotencyKey: idemKey, idempotentReplayOf: existing.requestId, status: "completed", endedAt: now() });
          replayRec.durationMs = 0; ledger.add(replayRec);
          emit({ type: "request.replayed", at: now(), record: replayRec });
          return replaySnapshot(res, snap, correlationId, reqIdFromHeader ?? requestId);
        }
        rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, requestedProfile: resolved.profileId, stream: body.stream, idempotencyKey: idemKey });
        return recordRejection(rec, 409, "idempotency_previous_failed", "idempotent request did not complete successfully; retry without a completed snapshot", "invalid_request_error", headers, res);
      }
    }
    let idemEntry: any = null;
    if (idemKey) {
      let resolveDone!: (s: IdempotencySnapshot | null) => void;
      const done = new Promise<IdempotencySnapshot | null>((resolve) => { resolveDone = resolve; });
      idemEntry = { bodyHash, state: "in_flight", requestId, done, resolve: resolveDone };
      idempotency.set(idemKey, idemEntry);
    }

    // Constraints + hybrid/effective profile policy.
    const mergedConstraints = mergeRequestConstraints(opts.policies ?? {}, req);
    if (mergedConstraints.errors.length) {
      rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, stream: body.stream, idempotencyKey: idemKey });
      if (idemEntry) finishIdempotency(idemKey!, idemEntry, null);
      return recordRejection(rec, 400, "invalid_constraints", mergedConstraints.errors.join("; "), "invalid_request_error", headers, res);
    }
    const signals = deriveSignals(body, req);
    const pinnedHeader = req.headers["x-model-router-pinned-profile"];
    let userPinnedProfile: Exclude<ProfileId, "dynamic-hybrid"> | null = null;
    if (typeof pinnedHeader === "string" && pinnedHeader.trim()) {
      try {
        const pr = resolveProfileName(pinnedHeader);
        if (pr.profileId !== "dynamic-hybrid") userPinnedProfile = pr.profileId;
        else { rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, stream: body.stream, idempotencyKey: idemKey }); if (idemEntry) finishIdempotency(idemKey!, idemEntry, null); return recordRejection(rec, 400, "invalid_pinned_profile", "pinned profile must be a concrete core profile (economy|balanced|ultra)", "invalid_request_error", headers, res); }
      } catch { rec = makeRecord({ requestId, correlationId, recursionDepth: hop, requestedModel: body.model, virtualModel, stream: body.stream, idempotencyKey: idemKey }); if (idemEntry) finishIdempotency(idemKey!, idemEntry, null); return recordRejection(rec, 400, "invalid_pinned_profile", "unknown pinned profile", "invalid_request_error", headers, res); }
    }
    const decision: HybridDecision = controller.decide({ requestedProfile: body.model, constraints: mergedConstraints.constraints, signals, userPinnedProfile });
    const policy = decision.policy;
    const structuredOutput = !!body.response_format && body.response_format.type !== "text";
    rec = makeRecord({
      requestId, correlationId, recursionDepth: hop, virtualModel, requestedModel: body.model, requestedProfile: decision.requestedProfile,
      effectiveProfile: decision.effectiveProfile, selectedProfile: decision.selectedProfile, legacyAliasUsed: resolved.legacyAlias,
      hybrid: decision.hybrid, hybridDecision: { selectedAt: decision.selectedAt, reasons: decision.reasons, scores: decision.scores, evidenceBasis: decision.evidenceBasis, constraintsApplied: decision.constraintsApplied, userPinned: decision.userPinned },
      stream: body.stream, structuredOutput, idempotencyKey: idemKey,
      policy: { freeOnly: policy.freeOnly, paidAllowed: policy.paidAllowed, budgetCapUsd: policy.budgetCapUsd, maxConcurrency: policy.maxConcurrency, verificationMinIndependentChecks: policy.verification.minIndependentChecks, appliedHardConstraints: policy.appliedHardConstraints, explanation: policy.explanation },
    });
    ledger.add(rec);
    emit({ type: "request.received", at: now(), record: rec });

    // Choose actual underlying model from catalog (never virtual identity; paid excluded unless authorized).
    // A delegating upstream (e.g. V23 UniversalGateway bridge) may own authoritative multi-provider selection.
    let selection;
    try {
      if (typeof opts.upstream.selectActual === "function") {
        selection = await opts.upstream.selectActual({
          catalog: opts.catalog, policy, profile: decision.selectedProfile,
          request: { messages: body.messages, tools: body.tools, response_format: body.response_format, max_tokens: body.max_tokens },
          fallbackTrace,
        });
      } else {
        selection = selectActualModel(opts.catalog, policy, { messages: body.messages, tools: body.tools, response_format: body.response_format, max_tokens: body.max_tokens });
      }
    } catch (e: any) {
      const ne = e instanceof NoEligibleModelError;
      const quotaLimited = ne && e.quotaLimited === true;
      rec.status = ne ? "rejected" : "failed";
      rec.endedAt = now(); rec.durationMs = rec.endedAt - rec.receivedAt;
      const status = ne ? (quotaLimited ? 429 : 503) : 500;
      const code = ne ? (quotaLimited ? "no_eligible_model_quota_limited" : "no_eligible_model") : "model_selection_error";
      const errType: ErrorType = quotaLimited ? "rate_limit_error" : "server_error";
      const message = ne ? `${e.message}: ${e.excluded.slice(0, 6).join(", ")}${e.excluded.length > 6 ? ", ..." : ""}` : String(e?.message ?? e);
      const retryExtra: Record<string, string> = {};
      if (ne && e.retryAfterMs !== null) retryExtra["Retry-After"] = String(Math.max(0, Math.ceil(e.retryAfterMs / 1000)));
      if (ne && e.nextEligibleAt !== null) retryExtra["x-model-router-next-eligible-at"] = new Date(e.nextEligibleAt).toISOString();
      rec.error = { status, code, message, type: errType };
      rec.policy && (rec.policy.explanation = [...rec.policy.explanation, ...(ne ? [`selection excluded: ${e.excluded.slice(0, 6).join("; ")}`] : [])]);
      if (ne) metrics.requestsRejected++; else metrics.requestsFailed++;
      if (idemEntry) finishIdempotency(idemKey!, idemEntry, null);
      emit({ type: ne ? "request.rejected" : "request.failed", at: now(), record: rec });
      return sendError(res, status, message, errType, code, baseHeaders(requestId, correlationId, { "x-model-router-profile": decision.effectiveProfile, "x-model-router-virtual-model": virtualModel, ...fallbackHeaderBase, ...retryExtra }));
    }
    const actual = selection.entry;
    let reportedActual: ActualModelInfo = actual;
    rec.actualModel = actual.ref; rec.actualProvider = actual.provider;

    // Cumulative budget check (only when budget cap set and paid models eligible).
    if (policy.budgetCapUsd !== null && !actual.free) {
      const estInput = Math.ceil(body.messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0) / 4);
      const estCall = ((estInput * (actual.inputCostPerMillionUsd ?? 0)) + ((body.max_tokens ?? 1024) * (actual.outputCostPerMillionUsd ?? 0))) / 1_000_000;
      if (ledger.unknownCostRequests > 0) {
        rec.status = "rejected"; rec.endedAt = now(); rec.durationMs = 0; rec.error = { status: 402, code: "budget_integrity_unknown", message: "paid call blocked: prior paid call had unknown cost; budget cap cannot be safely enforced", type: "insufficient_quota" };
        metrics.requestsRejected++; ledger.accountCompletion(rec); if (idemEntry) finishIdempotency(idemKey!, idemEntry, null); emit({ type: "request.rejected", at: now(), record: rec });
        return sendError(res, 402, rec.error.message, "insufficient_quota", "budget_integrity_unknown", baseHeaders(requestId, correlationId, { "x-model-router-profile": decision.effectiveProfile }));
      }
      if (ledger.knownListCostUsd + estCall > policy.budgetCapUsd + 1e-12) {
        rec.status = "rejected"; rec.endedAt = now(); rec.durationMs = 0; rec.error = { status: 402, code: "budget_exceeded", message: `budget cap $${policy.budgetCapUsd} would be exceeded (known list cost $${ledger.knownListCostUsd.toFixed(6)} + estimate $${estCall.toFixed(6)})`, type: "insufficient_quota" };
        metrics.requestsRejected++; ledger.accountCompletion(rec); if (idemEntry) finishIdempotency(idemKey!, idemEntry, null); emit({ type: "request.rejected", at: now(), record: rec });
        return sendError(res, 402, rec.error.message, "insufficient_quota", "budget_exceeded", baseHeaders(requestId, correlationId, { "x-model-router-profile": decision.effectiveProfile }));
      }
    }

    // Recursion loop guard: upstream endpoint must not be the virtual provider itself.
    const upOrigin = opts.upstream.endpointOrigin?.() ?? null;
    if (upOrigin && selfOrigin && upOrigin === selfOrigin) {
      metrics.recursionBlocked++; rec.status = "rejected"; rec.endedAt = now(); rec.durationMs = 0;
      rec.error = { status: 508, code: "recursion_detected", message: "upstream endpoint origin equals the virtual provider origin; self-recursion blocked", type: "recursion_guard_error" };
      metrics.requestsRejected++; ledger.accountCompletion(rec); if (idemEntry) finishIdempotency(idemKey!, idemEntry, null); emit({ type: "request.rejected", at: now(), record: rec });
      return sendError(res, 508, rec.error.message, "recursion_guard_error", "recursion_detected", baseHeaders(requestId, correlationId));
    }

    // Set up cancellation + timeout + limiter.
    const ac = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let clientDisconnected = false;
    const cancel = (reason: string) => {
      const flight = inFlightMap.get(requestId);
      if (!flight || flight.finalized) return;
      flight.cancelled = true; flight.cancelReason = reason;
      ac.abort(new Error(reason));
    };
    const flight: InFlight = { requestId, controller: ac, stream: body.stream, cancelled: false, cancelReason: null, timedOut: false, finalized: false, started: false, createdAt: now(), done: Promise.resolve() };
    inFlightMap.set(requestId, flight);
    const onResClose = () => { if (!res.writableEnded && !flight.finalized) { clientDisconnected = true; cancel("client_disconnected"); } };
    res.on("close", onResClose);
    const onClientAbort = () => cancel("client_aborted");
    req.on("aborted", onClientAbort);

    let releaseSlot: (() => void) | null = null;
    let startedHeadersSent = false;
    let responseVisited: string[] = mergeVisitedRoutes(fallbackTrace.visited, [FALLBACK_SYSTEM_ROUTER]);
    let completionFallback: UpstreamCompletion["fallback"] | undefined;
    const respHeaders = (extra: Record<string, string> = {}) => baseHeaders(requestId, correlationId, {
      "x-model-router-virtual-model": virtualModel, "x-model-router-profile": decision.effectiveProfile,
      "x-model-router-hybrid": String(decision.hybrid), "x-model-router-actual-model": reportedActual.ref,
      ...fallbackResponseHeaders(fallbackTrace, { extraVisited: responseVisited, fallbackUsed: completionFallback?.fallbackUsed }),
      ...extra,
    });

    const retryHeaders = (e: UpstreamError): Record<string, string> => {
      const h: Record<string, string> = {};
      if (e.retryAfterMs !== null) h["Retry-After"] = String(Math.max(0, Math.ceil(e.retryAfterMs / 1000)));
      if (e.nextEligibleAt !== null) h["x-model-router-next-eligible-at"] = new Date(e.nextEligibleAt).toISOString();
      return h;
    };
    const failBeforeHeaders = (status: number, code: string, message: string, type: ErrorType, extraHeaders: Record<string, string> = {}) => {
      if (flight.finalized) return;
      flight.finalized = true;
      const wasCancelled = flight.cancelled;
      const isRejected = code === "recursion_detected";
      rec!.status = wasCancelled ? "cancelled" : isRejected ? "rejected" : "failed";
      rec!.endedAt = now(); rec!.durationMs = rec!.endedAt - (rec!.startedAt ?? rec!.receivedAt);
      rec!.error = { status, code, message, type };
      rec!.partial = false;
      if (wasCancelled) metrics.requestsCancelled++; else if (isRejected) metrics.requestsRejected++; else metrics.requestsFailed++;
      if (!wasCancelled) ledger.accountCompletion(rec!);
      if (idemEntry) finishIdempotency(idemKey!, idemEntry, null);
      emit({ type: wasCancelled ? "request.cancelled" : isRejected ? "request.rejected" : "request.failed", at: now(), record: rec! });
      if (!clientDisconnected && !res.headersSent && !res.writableEnded) {
        const h = respHeaders(extraHeaders);
        if (wasCancelled) sendError(res, 499, `request cancelled: ${flight.cancelReason ?? "unknown"}`, "invalid_request_error", "cancelled", h);
        else sendError(res, status, message, type, code, h);
      } else if (!res.writableEnded && !clientDisconnected) {
        // Streaming headers already sent: signal failure in-band without fabricating a completion.
        try { res.write(`data: ${JSON.stringify(openAIError(status, message, type, code))}\n\n`); res.write("data: [DONE]\n\n"); res.end(); } catch {}
      }
    };

    const finalizeSuccess = (completion: UpstreamCompletion, responseBody: any, snapshot?: { kind: "json" | "sse"; headers: Record<string, string>; body: string }) => {
      if (flight.finalized) return;
      flight.finalized = true;
      const effectiveActual = completion.actualModel ?? actual; reportedActual = effectiveActual;
      const usage = completion.usage;
      const listCost = estimateListCostUsd(effectiveActual, usage);
      rec!.actualModel = effectiveActual.ref; rec!.actualProvider = effectiveActual.provider;
      rec!.status = "completed"; rec!.endedAt = now(); rec!.durationMs = rec!.endedAt - (rec!.startedAt ?? rec!.receivedAt);
      rec!.servedModel = completion.servedModel;
      rec!.modelIdentityMismatch = completion.servedModel !== effectiveActual.ref;
      rec!.finishReason = completion.choices[0]?.finish_reason ?? null;
      rec!.usage = usage; rec!.usageKnown = !!usage; rec!.listCostUsd = listCost; rec!.costKnown = listCost !== null;
      rec!.toolCalls = completion.choices.reduce((a, c) => a + (c.message.tool_calls?.length ?? 0), 0);
      rec!.structuredOutputValid = structuredOutput ? responseBody?.model_router?.structured_output_valid ?? true : null;
      if (!usage) metrics.usageMissing++;
      metrics.requestsCompleted++;
      ledger.accountCompletion(rec!);
      emit({ type: "request.completed", at: now(), record: rec! });
      if (idemEntry) finishIdempotency(idemKey!, idemEntry, snapshot ? { status: 200, headers: snapshot.headers, body: snapshot.body, kind: snapshot.kind, requestId, createdAt: now() } : null);
    };

    try {
      try {
        releaseSlot = await limiter.acquire(ac.signal);
      } catch (e: any) {
        if (e instanceof QueueFullError) return failBeforeHeaders(429, "concurrency_limit", e.message, "rate_limit_error");
        return failBeforeHeaders(499, "cancelled", `request cancelled while queued: ${flight.cancelReason ?? "aborted"}`, "invalid_request_error");
      }
      flight.started = true;
      rec.startedAt = now(); rec.status = "running";
      metrics.maxObservedConcurrency = Math.max(metrics.maxObservedConcurrency, limiter.stats.active);
      emit({ type: "request.started", at: now(), record: rec });
      timeoutHandle = setTimeout(() => { flight.timedOut = true; ac.abort(new Error("upstream_timeout")); }, requestTimeoutMs);

      const upstreamReq = {
        requestId, correlationId, virtualModel, profile: decision.selectedProfile, actualModel: actual, messages: body.messages,
        tools: body.tools, tool_choice: body.tool_choice, response_format: body.response_format, max_tokens: body.max_tokens,
        temperature: body.temperature, top_p: body.top_p, stop: body.stop, stream: body.stream, signal: ac.signal,
        policy, fallbackTrace,
      };

      const completionId = `chatcmpl-${requestId}`;
      const created = Math.floor(now() / 1000);
      const meta = (extra: Record<string, unknown> = {}) => ({
        request_id: requestId, correlation_id: correlationId, requested_profile: decision.requestedProfile,
        effective_profile: decision.effectiveProfile, selected_profile: decision.selectedProfile, hybrid: decision.hybrid,
        hybrid_selected_at: decision.selectedAt, hybrid_reasons: decision.hybrid ? decision.reasons : undefined,
        legacy_alias_used: resolved.legacyAlias, actual_model: reportedActual.ref, actual_provider: reportedActual.provider,
        served_model: completion?.servedModel ?? null, usage_known: !!completion?.usage, list_cost_usd: estimateListCostUsd(reportedActual, completion?.usage ?? null),
        list_cost_known: estimateListCostUsd(reportedActual, completion?.usage ?? null) !== null,
        cost_note: "list-price proxy only, not billing", verification_gate: "independent verifier required for any task/artifact acceptance (provider generation itself is not task verification)",
        fallback_used: completionFallback?.fallbackUsed === true,
        fallback_mode: completionFallback?.mode ?? fallbackTrace.mode,
        fallback_origin: fallbackTrace.origin,
        fallback_hop: fallbackTrace.hop,
        visited_routes: mergeVisitedRoutes(responseVisited, completionFallback?.visitedRoutes ?? []),
        ...extra,
      });
      let completion: UpstreamCompletion | null = null;

      // ---------- streaming path (except structured outputs which are buffered until validated) ----------
      if (body.stream && !structuredOutput) {
        let headersWritten = false;
        let roleSent = false;
        let finishSent = false;
        let sawDelta = false;
        let pendingUsage: UsageV17 | null = null;
        const captured: string[] = [];
        const sseHeaders = () => respHeaders({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        const writeRaw = (s: string) => { captured.push(s); rec!.bytesSent += Buffer.byteLength(s); if (!res.writableEnded) res.write(s); };
        const ensureHeaders = () => {
          if (headersWritten) return;
          res.writeHead(200, sseHeaders()); headersWritten = true; startedHeadersSent = true;
        };
        const chunk = (choices: any[], extra: Record<string, unknown> = {}, metaExtra: Record<string, unknown> = {}) => ({ id: completionId, object: "chat.completion.chunk", created, model: virtualModel, choices, model_router: meta(metaExtra), ...extra });
        const emitEvent = (payload: any) => { writeRaw(`data: ${JSON.stringify(payload)}\n\n`); rec!.eventsEmitted++; };
        const onEvent = (ev: UpstreamStreamEvent) => {
          if (flight.finalized || flight.cancelled) return;
          if (ev.type === "metadata") return;
          if (ev.type === "usage") { pendingUsage = ev.usage; return; }
          if (ev.type !== "delta") return;
          if (!sawDelta) { ensureHeaders(); }
          sawDelta = true;
          const delta: any = {};
          if (ev.role) { delta.role = ev.role; roleSent = true; }
          if (ev.content !== undefined) delta.content = ev.content;
          if (ev.reasoningContent !== undefined) delta.reasoning_content = ev.reasoningContent;
          if (ev.toolCalls !== undefined) delta.tool_calls = ev.toolCalls;
          const hasPayload = ev.content !== undefined || ev.toolCalls !== undefined || ev.reasoningContent !== undefined || !!ev.role;
          if (!roleSent && hasPayload) { delta.role = "assistant"; roleSent = true; }
          if (!hasPayload && (ev.finishReason === undefined || ev.finishReason === null)) return;
          emitEvent(chunk([{ index: ev.index ?? 0, delta, finish_reason: ev.finishReason ?? null }], {}, { streamed: true }));
          if (ev.finishReason !== undefined && ev.finishReason !== null) finishSent = true;
        };
        try {
          completion = await opts.upstream.execute(upstreamReq, onEvent);
        } catch (e: any) {
          if (flight.cancelled) return failBeforeHeaders(499, "cancelled", `request cancelled: ${flight.cancelReason ?? "upstream aborted"}`, "invalid_request_error");
          if (flight.timedOut || e instanceof UpstreamAbortedError) return failBeforeHeaders(flight.timedOut ? 504 : 499, flight.timedOut ? "upstream_timeout" : "cancelled", flight.timedOut ? "upstream request timed out" : `request cancelled: ${flight.cancelReason ?? "upstream aborted"}`, flight.timedOut ? "server_error" : "invalid_request_error");
          if (e instanceof RecursionLoopError) { metrics.recursionBlocked++; return failBeforeHeaders(508, "recursion_detected", e.message, "recursion_guard_error"); }
          if (e instanceof UpstreamError) return failBeforeHeaders(e.status, e.code, e.message, e.status === 429 ? "rate_limit_error" : "server_error", { ...retryHeaders(e), ...fallbackResponseHeaders(fallbackTrace, { extraVisited: e.visitedRoutes.length ? e.visitedRoutes : responseVisited, fallbackUsed: true }) });
          return failBeforeHeaders(502, "upstream_error", String(e?.message ?? e).slice(0, 300), "server_error");
        }
        if (flight.cancelled) return failBeforeHeaders(499, "cancelled", `request cancelled: ${flight.cancelReason ?? "cancelled"}`, "invalid_request_error");
        completionFallback = completion.fallback;
        if (completion.fallback?.visitedRoutes?.length) responseVisited = mergeVisitedRoutes(responseVisited, completion.fallback.visitedRoutes);
        if (completion.actualModel) reportedActual = completion.actualModel;
        if (completion.usage && !pendingUsage) pendingUsage = completion.usage;
        // Non-streaming upstream (or upstream ignored stream): emit completion as SSE deltas now.
        if (!completion.streamed) {
          ensureHeaders();
          for (const c of completion.choices) {
            const msg = c.message;
            const delta: any = { role: roleSent ? undefined : "assistant", content: msg.content ?? "" };
            roleSent = true;
            if (msg.reasoning_content) delta.reasoning_content = msg.reasoning_content;
            if (msg.tool_calls?.length) { delta.content = msg.content ?? null; delta.tool_calls = msg.tool_calls.map((tc, i) => ({ index: i, id: tc.id, type: tc.type, function: tc.function })); }
            sawDelta = true;
            emitEvent(chunk([{ index: c.index, delta, finish_reason: null }], {}, { streamed: false, synthesized_transport_chunks: true }));
          }
        } else if (!sawDelta) {
          ensureHeaders();
          emitEvent(chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }], {}, { streamed: true }));
          sawDelta = true;
        }
        const finalFinish = completion.choices[0]?.finish_reason ?? (completion.choices[0]?.message?.tool_calls?.length ? "tool_calls" : "stop");
        if (!finishSent) emitEvent(chunk([{ index: 0, delta: {}, finish_reason: finalFinish }], {}, { streamed: completion.streamed, synthesized_transport_chunks: !completion.streamed }));
        const usageObj = toOpenAIUsage(pendingUsage);
        if (usageObj) emitEvent(chunk([], { usage: usageObj }, { usage_known: true }));
        writeRaw("data: [DONE]\n\n");
        if (!res.writableEnded) res.end();
        const sseBody = captured.join("");
        const responseBody = { id: completionId, model: virtualModel, model_router: meta() };
        finalizeSuccess(completion, responseBody, { kind: "sse", headers: sseHeaders(), body: sseBody });
        return;
      }

      // ---------- non-streaming path (and buffered structured-output streaming) ----------
      const collected: Extract<UpstreamStreamEvent, { type: "delta" }>[] = [];
      try {
        completion = await opts.upstream.execute(upstreamReq, body.stream ? (ev) => { if (ev.type === "delta") collected.push(ev); } : undefined);
      } catch (e: any) {
        if (flight.cancelled) return failBeforeHeaders(499, "cancelled", `request cancelled: ${flight.cancelReason ?? "upstream aborted"}`, "invalid_request_error");
        if (flight.timedOut || e instanceof UpstreamAbortedError) return failBeforeHeaders(flight.timedOut ? 504 : 499, flight.timedOut ? "upstream_timeout" : "cancelled", flight.timedOut ? "upstream request timed out" : `request cancelled: ${flight.cancelReason ?? "upstream aborted"}`, flight.timedOut ? "server_error" : "invalid_request_error");
        if (e instanceof RecursionLoopError) { metrics.recursionBlocked++; return failBeforeHeaders(508, "recursion_detected", e.message, "recursion_guard_error"); }
        if (e instanceof UpstreamError) return failBeforeHeaders(e.status, e.code, e.message, e.status === 429 ? "rate_limit_error" : "server_error", { ...retryHeaders(e), ...fallbackResponseHeaders(fallbackTrace, { extraVisited: e.visitedRoutes.length ? e.visitedRoutes : responseVisited, fallbackUsed: true }) });
        return failBeforeHeaders(502, "upstream_error", String(e?.message ?? e).slice(0, 300), "server_error");
      }
      if (flight.cancelled) return failBeforeHeaders(499, "cancelled", `request cancelled: ${flight.cancelReason ?? "cancelled"}`, "invalid_request_error");
      completionFallback = completion.fallback;
      if (completion.fallback?.visitedRoutes?.length) responseVisited = mergeVisitedRoutes(responseVisited, completion.fallback.visitedRoutes);
      if (completion.actualModel) reportedActual = completion.actualModel;
      if (completion.choices.some((c) => c.message.content && c.message.content.includes("model-router/")) && completion.servedModel.startsWith("model-router/")) {
        metrics.recursionBlocked++; return failBeforeHeaders(508, "recursion_detected", "upstream returned virtual identity", "recursion_guard_error");
      }
      const primary = completion.choices[0];
      const hasTools = (primary?.message.tool_calls?.length ?? 0) > 0;
      let structuredValid: boolean | null = null;
      if (structuredOutput) {
        const sv = validateStructuredOutput(body.response_format, primary?.message.content ?? null, hasTools);
        structuredValid = sv.valid;
        if (!sv.valid) {
          metrics.structuredOutputRejected++;
          rec.structuredOutputValid = false;
          return failBeforeHeaders(502, "structured_output_invalid", sv.error ?? "structured output validation failed", "server_error", { "x-model-router-structured-output-valid": "false" });
        }
      }

      if (body.stream) {
        // Buffered structured-output streaming: validate complete JSON/schema first, then emit SSE.
        const sseHeaders = respHeaders({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
        const captured: string[] = [];
        const writeRaw = (s: string) => { captured.push(s); rec!.bytesSent += Buffer.byteLength(s); };
        const emitEvent = (payload: any) => { writeRaw(`data: ${JSON.stringify(payload)}\n\n`); rec!.eventsEmitted++; };
        const content = primary?.message.content ?? "";
        const parts: string[] = [];
        for (let i = 0; i < content.length; i += 128) parts.push(content.slice(i, i + 128));
        if (!parts.length) parts.push("");
        let first = true;
        for (const part of parts) {
          emitEvent({ id: completionId, object: "chat.completion.chunk", created, model: virtualModel, choices: [{ index: 0, delta: { role: first ? "assistant" : undefined, content: part }, finish_reason: null }], model_router: meta({ buffered_structured_output: true }) });
          first = false;
        }
        if (primary?.message.tool_calls?.length) {
          emitEvent({ id: completionId, object: "chat.completion.chunk", created, model: virtualModel, choices: [{ index: 0, delta: { tool_calls: primary.message.tool_calls.map((tc, i) => ({ index: i, id: tc.id, type: tc.type, function: tc.function })) }, finish_reason: null }], model_router: meta({ buffered_structured_output: true }) });
        }
        emitEvent({ id: completionId, object: "chat.completion.chunk", created, model: virtualModel, choices: [{ index: 0, delta: {}, finish_reason: primary?.finish_reason ?? "stop" }], model_router: meta({ structured_output_valid: structuredValid, buffered_structured_output: true }) });
        const usageObj = toOpenAIUsage(completion.usage);
        if (usageObj) emitEvent({ id: completionId, object: "chat.completion.chunk", created, model: virtualModel, choices: [], usage: usageObj, model_router: meta({ usage_known: true }) });
        writeRaw("data: [DONE]\n\n");
        const sseBody = captured.join("");
        if (!res.writableEnded) { res.writeHead(200, sseHeaders); res.end(sseBody); }
        rec!.bytesSent = Buffer.byteLength(sseBody);
        finalizeSuccess(completion, { model_router: { structured_output_valid: true } }, { kind: "sse", headers: sseHeaders, body: sseBody });
        return;
      }

      // Standard non-streaming JSON response.
      const responseChoices = completion.choices.map((c) => {
        const msg: any = { role: "assistant", content: c.message.content };
        if (c.message.reasoning_content !== undefined && c.message.reasoning_content !== null) msg.reasoning_content = c.message.reasoning_content;
        if (c.message.tool_calls?.length) msg.tool_calls = c.message.tool_calls;
        return { index: c.index, message: msg, finish_reason: c.finish_reason ?? (c.message.tool_calls?.length ? "tool_calls" : "stop") };
      });
      const openAIUsage = toOpenAIUsage(completion.usage);
      const responseBody: any = {
        id: completionId, object: "chat.completion", created, model: virtualModel, choices: responseChoices,
        ...(openAIUsage ? { usage: openAIUsage } : {}),
        model_router: meta({ structured_output_valid: structuredValid, recursion_guard: { accepted_hop: hop, max_depth: maxRecursionDepth } }),
      };
      const bodyStr = JSON.stringify(responseBody);
      const jsonHeaders = respHeaders({ "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(bodyStr)) });
      if (!res.writableEnded) { res.writeHead(200, jsonHeaders); res.end(bodyStr); }
      rec!.bytesSent = Buffer.byteLength(bodyStr);
      finalizeSuccess(completion, responseBody, { kind: "json", headers: jsonHeaders, body: bodyStr });
    } catch (e: any) {
      if (!flight.finalized) {
        if (flight.cancelled) failBeforeHeaders(499, "cancelled", `request cancelled: ${flight.cancelReason ?? "cancelled"}`, "invalid_request_error");
        else if (flight.timedOut) failBeforeHeaders(504, "upstream_timeout", "upstream request timed out", "server_error");
        else failBeforeHeaders(500, "internal_provider_error", String(e?.message ?? e).slice(0, 300), "server_error");
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (releaseSlot) { try { releaseSlot(); } catch {} }
      res.off("close", onResClose);
      req.off("aborted", onClientAbort);
      const cur = inFlightMap.get(requestId);
      if (cur && cur.finalized) inFlightMap.delete(requestId);
      if (!flight.finalized) {
        flight.finalized = true;
        inFlightMap.delete(requestId);
        if (idemEntry) finishIdempotency(idemKey!, idemEntry, null);
      }
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    let url: URL;
    try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`); } catch { return sendError(res, 400, "malformed URL", "invalid_request_error", "invalid_url"); }
    const path = url.pathname;
    const reqIdHeader = safeHeader(req.headers["x-request-id"], 120);
    const correlationId = safeHeader(req.headers["x-correlation-id"], 200) ?? `corr_${now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const hdr = baseHeaders(reqIdHeader ?? `mrv_${randomUUID().slice(0, 8)}`, correlationId);

    if (path === "/health" && method === "GET") {
      return sendJson(res, 200, {
        ok: true, service: "model-router.virtual-provider", version: VIRTUAL_PROVIDER_VERSION,
        virtualModels: PROFILE_IDS.map((p) => `model-router/${p}`), defaultProfile: DEFAULT_PROFILE,
        upstream: { name: opts.upstream.name, configured: true, endpointOrigin: opts.upstream.endpointOrigin?.() ?? null },
        catalog: { actualModels: opts.catalog.length, freeModels: opts.catalog.filter((m) => m.free).length },
        authRequired: !!expectedKey, recursionGuard: { maxRecursionDepth }, concurrency: limiter.stats,
        policies: { freeOnly: opts.policies?.freeOnly === true, paidAuthorized: opts.policies?.paidAuthorized === true, budgetCapUsd: opts.policies?.budgetCapUsd ?? null },
        requests: { inFlight: inFlightMap.size, total: ledger.list(100000).length },
      }, hdr);
    }
    if (path === "/" && method === "GET") {
      return sendJson(res, 200, { service: "model-router.virtual-provider", version: VIRTUAL_PROVIDER_VERSION, endpoints: ["/health", "/v1/models", "/v1/chat/completions", "/v1/requests", "/v1/requests/:id", "/v1/requests/:id/cancel"], models: PROFILE_IDS.map((p) => `model-router/${p}`) }, hdr);
    }
    // Optional dashboard / extra handler (handles its own auth/paths if needed).
    if (opts.attachHandler && path !== "/v1" && !path.startsWith("/v1/")) {
      try { const handled = await opts.attachHandler(req, res, url); if (handled) return; } catch (e: any) { if (!res.headersSent) return sendError(res, 500, String(e?.message ?? e).slice(0, 200), "server_error", "dashboard_error", hdr); return; }
    }
    if (path.startsWith("/v1/")) {
      const auth = checkAuth(req);
      if (!auth.ok) return sendError(res, 401, `unauthorized: ${auth.reason}`, "authentication_error", "invalid_api_key", { ...hdr, "WWW-Authenticate": "Bearer" });
    }
    if (path === "/v1/models" && method === "GET") {
      return sendJson(res, 200, { object: "list", data: PROFILE_IDS.map((id) => {
        const c = PROFILE_CONTRACTS[id];
        return { id: c.virtualModelId, object: "model", created: Math.floor(now() / 1000), owned_by: "model-router", name: c.label, description: c.description, recommended: c.recommended, default: c.default, profile: id, capabilities: { streaming: true, tools: true, structured_outputs: true, cancellation: true } };
      }) }, hdr);
    }
    if (path === "/v1/requests" && method === "GET") {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
      return sendJson(res, 200, { object: "list", inFlight: virtualProvider.inFlight(), summary: ledger.summary(), data: ledger.list(limit) }, hdr);
    }
    const reqMatch = path.match(/^\/v1\/requests\/([^/]+)$/);
    if (reqMatch && method === "GET") {
      const r = ledger.get(decodeURIComponent(reqMatch[1]));
      if (!r) return sendError(res, 404, "request not found", "not_found_error", "request_not_found", hdr);
      return sendJson(res, 200, r, hdr);
    }
    const cancelMatch = path.match(/^\/v1\/requests\/([^/]+)\/cancel$/);
    if (cancelMatch && (method === "POST" || method === "DELETE")) {
      const id = decodeURIComponent(cancelMatch[1]);
      const r = virtualProvider.cancelRequest(id, method === "DELETE" ? "cancelled_via_delete" : "cancelled_via_api");
      if (!r.ok) return sendError(res, 409, `request not in flight (${r.status})`, "invalid_request_error", "not_in_flight", hdr);
      return sendJson(res, 200, { cancelled: true, requestId: id, status: r.status }, hdr);
    }
    if (path === "/v1/chat/completions") {
      if (method !== "POST") return sendError(res, 405, "method not allowed; use POST", "invalid_request_error", "method_not_allowed", { ...hdr, Allow: "POST" });
      return handleChat(req, res, reqIdHeader, correlationId);
    }
    if (path === "/v1/chat/completions/cancel" && method === "POST") {
      // Convenience body {request_id}
      const body = await readBody(req, 16384);
      if (!body.ok) return sendError(res, body.status, body.message, "invalid_request_error", body.code, hdr);
      try { const j = JSON.parse(body.text); const id = String(j.request_id ?? j.requestId ?? ""); const r = virtualProvider.cancelRequest(id, "cancelled_via_api"); if (!r.ok) return sendError(res, 409, `request not in flight (${r.status})`, "invalid_request_error", "not_in_flight", hdr); return sendJson(res, 200, { cancelled: true, requestId: id }, hdr); }
      catch { return sendError(res, 400, "invalid cancel request body", "invalid_request_error", "invalid_json", hdr); }
    }
    return sendError(res, 404, `not found: ${method} ${path}`, "not_found_error", "not_found", hdr);
  }

  const server: Server = createServer((req, res) => { void handleRequest(req, res); });

  const virtualProvider: VirtualProvider = {
    server, host, port: defaultPort, url: `http://${host}:${defaultPort}`, ledger, controller, metrics,
    inFlight: () => Array.from(inFlightMap.values()).map((f) => ({ requestId: f.requestId, stream: f.stream, startedAt: (ledger.get(f.requestId)?.startedAt), status: f.cancelled ? "cancelling" : f.started ? "running" : "queued" })),
    handleRequest,
    cancelRequest(requestId: string, reason = "cancelled_by_user") {
      const rec = ledger.get(requestId);
      const flight = inFlightMap.get(requestId);
      if (flight && !flight.finalized) { flight.cancelled = true; flight.cancelReason = reason; flight.controller.abort(new Error(reason)); return { ok: true, status: "cancelling" }; }
      if (rec?.status === "cancelled") return { ok: false, status: "cancelled" };
      if (rec?.status === "completed") return { ok: false, status: "completed" };
      if (rec?.status === "failed" || rec?.status === "rejected") return { ok: false, status: rec.status };
      return { ok: false, status: rec?.status ?? "unknown" };
    },
    async listen(portOverride?: number) {
      if (closed) throw new Error("provider is closed");
      const port = portOverride ?? defaultPort;
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => reject(e);
        server.once("error", onError);
        server.listen(port, host, () => { server.off("error", onError); resolve(); });
      });
      const addr = server.address();
      if (addr && typeof addr === "object") { boundHost = addr.address; boundPort = addr.port; }
      const displayHost = boundHost === "::" || boundHost === "0.0.0.0" ? "127.0.0.1" : boundHost;
      selfOrigin = `http://${displayHost}:${boundPort}`;
      (virtualProvider as any).port = boundPort; (virtualProvider as any).host = boundHost; (virtualProvider as any).url = `http://${displayHost}:${boundPort}`;
      emit({ type: "provider.listening", at: now(), host: boundHost, port: boundPort, virtualModels: PROFILE_IDS.map((p) => `model-router/${p}`) });
      return { host: boundHost, port: boundPort, url: `http://${displayHost}:${boundPort}` };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const [id, flight] of inFlightMap) { flight.cancelled = true; flight.cancelReason = "provider_closed"; try { flight.controller.abort(new Error("provider_closed")); } catch {} inFlightMap.delete(id); }
      for (const [, entry] of idempotency) { if (entry.cleanup) clearTimeout(entry.cleanup); try { entry.resolve(null); } catch {} }
      idempotency.clear();
      await new Promise<void>((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } setTimeout(resolve, 1500).unref?.(); });
      emit({ type: "provider.closed", at: now() });
    },
  };
  return virtualProvider;
}

/** Convenience helper to build a provider wired to a standard HTTP upstream + catalog from config. */
export function createProviderFromConfig(config: {
  host?: string; port?: number;
  upstream: { baseUrl: string; apiKey?: string; apiKeyEnv?: string; extraHeaders?: Record<string, string>; timeoutMs?: number };
  catalog: ActualModelInfo[];
  policies?: UserHardConstraints;
  apiKey?: string; apiKeyEnv?: string;
  maxConcurrency?: number; maxQueue?: number; maxRecursionDepth?: number; requestTimeoutMs?: number;
  controller?: DynamicHybridController; onEvent?: (ev: ProviderEvent) => void;
  attachHandler?: VirtualProviderOptions["attachHandler"];
}): VirtualProvider {
  const upstream = new HttpOpenAIUpstream({ baseUrl: config.upstream.baseUrl, apiKey: config.upstream.apiKey, apiKeyEnv: config.upstream.apiKeyEnv, extraHeaders: config.upstream.extraHeaders, timeoutMs: config.upstream.timeoutMs });
  return createVirtualProvider({
    host: config.host, port: config.port, upstream, catalog: config.catalog, policies: config.policies,
    apiKey: config.apiKey, apiKeyEnv: config.apiKeyEnv, maxConcurrency: config.maxConcurrency, maxQueue: config.maxQueue,
    maxRecursionDepth: config.maxRecursionDepth, requestTimeoutMs: config.requestTimeoutMs, controller: config.controller,
    onEvent: config.onEvent, attachHandler: config.attachHandler,
  });
}

export { CORE_PROFILE_IDS, PROFILE_CONTRACTS };
