/**
 * V17 upstream adapters for the virtual provider. Actual model calls always use the concrete
 * underlying provider/model identity (never a virtual model-router/* id), preserve tool calls,
 * structured outputs, streaming deltas and real usage only. Tokens/cost/reasoning are never
 * fabricated: missing usage stays null/undefined and is reported as unknown.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreProfileId, EffectivePolicy, ProfileId } from "./profiles.ts";
import type { FallbackTrace } from "../v23/fallbackTrace.ts";
import type { OpenCodeService } from "../service.ts";
import { OpenCodeNativeSessionAdapter, parseActualModelRef } from "./organization.ts";

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | Array<{ type: string; text?: string; [k: string]: unknown }> | null;
  name?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  [k: string]: unknown;
}

export interface UsageV17 {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ActualModelInfo {
  /** Concrete upstream model reference, e.g. "opencode/deepseek-v4.1-flash-free" or "provider/model". */
  ref: string;
  provider: string;
  model: string;
  free: boolean;
  inputCostPerMillionUsd?: number | null;
  outputCostPerMillionUsd?: number | null;
  contextWindow?: number | null;
  qualityRank?: number;
  capabilities?: {
    tools?: boolean;
    structuredOutputs?: boolean;
    streaming?: boolean;
    reasoning?: boolean;
    /** Vision/screenshot input capability (required for Computer Use profile). */
    vision?: boolean;
    /** Verified computer-use qualification (official support alone is insufficient). */
    computerUse?: boolean;
  };
  tags?: string[];
}

export interface ActualModelSelection {
  entry: ActualModelInfo;
  score: number;
  reasons: string[];
  considered: number;
}

export interface UpstreamChatRequest {
  requestId: string;
  correlationId: string;
  virtualModel: string;
  profile: CoreProfileId | "computer-use";
  actualModel: ActualModelInfo;
  messages: ChatMessage[];
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  stream: boolean;
  signal: AbortSignal;
  /** Effective policy resolved by the virtual provider (optional for legacy upstreams). */
  policy?: EffectivePolicy;
  /** Cross-system fallback trace parsed from inbound headers (visited/hop/limit/mode). */
  fallbackTrace?: FallbackTrace;
}

export interface UpstreamCompletion {
  id?: string;
  created?: number;
  /** Actual served model identity reported by upstream (or concrete requested ref if upstream omits it). */
  servedModel: string;
  /** Concrete actual model/provider after any upstream failover; lets the provider attribute cost/tokens honestly. */
  actualModel?: ActualModelInfo;
  choices: Array<{
    index: number;
    message: { role: "assistant"; content: string | null; reasoning_content?: string | null; tool_calls?: ChatToolCall[] };
    finish_reason: string | null;
  }>;
  usage: UsageV17 | null;
  /** True when upstream streamed events via onEvent (provider must not synthesize duplicate deltas). */
  streamed: boolean;
  rawUsagePresent: boolean;
  /** Cross-system fallback outcome reported by the upstream (visited routes include served model). */
  fallback?: {
    visitedRoutes: string[];
    fallbackUsed: boolean;
    mode: string;
    origin: string;
    hop: number;
    maxHops: number;
    requestId: string | null;
  };
}

export interface UpstreamActualSelectionInput {
  catalog: ActualModelInfo[];
  policy: EffectivePolicy;
  profile: CoreProfileId | "computer-use";
  request: { messages: ChatMessage[]; tools?: unknown[]; response_format?: unknown; max_tokens?: number };
  fallbackTrace?: FallbackTrace;
}

export type UpstreamStreamEvent =
  | { type: "metadata"; id?: string; model?: string; created?: number }
  | {
      type: "delta";
      index?: number;
      role?: string;
      content?: string;
      reasoningContent?: string;
      toolCalls?: Array<{ index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
      finishReason?: string | null;
    }
  | { type: "usage"; usage: UsageV17 };

export interface ChatUpstream {
  readonly name: string;
  /** Optional endpoint description used by provider recursion-loop guard. */
  endpointOrigin?(): string | null;
  /** Optional authoritative selection hook (e.g. UniversalGateway multi-provider selection). */
  selectActual?(input: UpstreamActualSelectionInput): ActualModelSelection | Promise<ActualModelSelection>;
  execute(req: UpstreamChatRequest, onEvent?: (ev: UpstreamStreamEvent) => void): Promise<UpstreamCompletion>;
}

export class UpstreamError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  /** Provider/router supplied Retry-After duration in ms (only when evidenced; never fabricated). */
  readonly retryAfterMs: number | null;
  readonly nextEligibleAt: number | null;
  /** Cross-system visited routes accumulated before failure (for downstream loop prevention). */
  readonly visitedRoutes: string[];
  constructor(message: string, opts: { status?: number; code?: string; retryable?: boolean; retryAfterMs?: number | null; nextEligibleAt?: number | null; visitedRoutes?: string[] } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = opts.status ?? 502;
    this.code = opts.code ?? "upstream_error";
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0 ? opts.retryAfterMs : null;
    this.nextEligibleAt = typeof opts.nextEligibleAt === "number" && Number.isFinite(opts.nextEligibleAt) ? opts.nextEligibleAt : null;
    this.visitedRoutes = Array.isArray(opts.visitedRoutes) ? opts.visitedRoutes.filter((v) => typeof v === "string") : [];
  }
}

export class UpstreamAbortedError extends Error {
  constructor(message = "upstream request aborted") { super(message); this.name = "UpstreamAbortedError"; }
}

export class RecursionLoopError extends Error {
  constructor(message: string) { super(message); this.name = "RecursionLoopError"; }
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Normalize real upstream usage. Returns null when upstream reported no numeric usage (never fabricates). */
export function normalizeUsage(raw: any): UsageV17 | null {
  if (!raw || typeof raw !== "object") return null;
  const out: UsageV17 = {};
  const set = (key: keyof UsageV17, v: unknown) => { const n = num(v); if (n !== undefined) out[key] = n; };
  set("inputTokens", raw.prompt_tokens ?? raw.input_tokens);
  set("outputTokens", raw.completion_tokens ?? raw.output_tokens);
  set("totalTokens", raw.total_tokens);
  set("reasoningTokens", raw.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens);
  set("cacheReadTokens", raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens);
  set("cacheWriteTokens", raw.cache_creation_input_tokens);
  return Object.keys(out).length ? out : null;
}

/** Convert internal usage to OpenAI response usage object preserving only reported fields. */
export function toOpenAIUsage(usage: UsageV17 | null): Record<string, number> | undefined {
  if (!usage) return undefined;
  const out: Record<string, number> = {};
  if (usage.inputTokens !== undefined) out.prompt_tokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) out.completion_tokens = usage.outputTokens;
  if (usage.totalTokens !== undefined) out.total_tokens = usage.totalTokens;
  else if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) out.total_tokens = usage.inputTokens + usage.outputTokens;
  if (usage.reasoningTokens !== undefined) (out as any).completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  if (usage.cacheReadTokens !== undefined) (out as any).prompt_tokens_details = { cached_tokens: usage.cacheReadTokens };
  return Object.keys(out).length ? out : undefined;
}

/** Real list-price proxy from catalog pricing + reported usage. Null when pricing or required usage is unknown. */
export function estimateListCostUsd(model: ActualModelInfo, usage: UsageV17 | null): number | null {
  if (model.free) return 0;
  if (!usage) return null;
  const inPrice = model.inputCostPerMillionUsd;
  const outPrice = model.outputCostPerMillionUsd;
  const hasIn = typeof inPrice === "number" && Number.isFinite(inPrice);
  const hasOut = typeof outPrice === "number" && Number.isFinite(outPrice);
  if (!hasIn && !hasOut) return null;
  let cost = 0;
  let known = true;
  if (hasIn) {
    if (usage.inputTokens === undefined) known = false; else cost += (usage.inputTokens * inPrice!) / 1_000_000;
  }
  if (hasOut) {
    if (usage.outputTokens === undefined) known = false; else cost += (usage.outputTokens * outPrice!) / 1_000_000;
  }
  return known ? Number(cost.toFixed(8)) : null;
}

function normalizedBase(baseUrl: string): string {
  const s = baseUrl.replace(/\/+$/, "");
  if (s.endsWith("/chat/completions")) return s;
  if (/\/v\d+$/.test(s)) return `${s}/chat/completions`;
  return `${s}/chat/completions`;
}

function contentToText(content: unknown): string | null {
  if (content === null || content === undefined) return null;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content.filter((p: any) => p && p.type === "text" && typeof p.text === "string").map((p: any) => p.text);
    return parts.length ? parts.join("") : null;
  }
  return null;
}

function mapOpenAIMessage(msg: any): UpstreamCompletion["choices"][number]["message"] {
  const out: UpstreamCompletion["choices"][number]["message"] = {
    role: "assistant",
    content: contentToText(msg?.content),
  };
  const reasoning = msg?.reasoning_content ?? msg?.reasoning;
  if (typeof reasoning === "string") out.reasoning_content = reasoning;
  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) {
    out.tool_calls = msg.tool_calls.map((tc: any, i: number) => ({
      id: String(tc?.id ?? `call_${i}`),
      type: "function",
      function: { name: String(tc?.function?.name ?? ""), arguments: typeof tc?.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}) },
    }));
  }
  return out;
}

function mapCompletionResponse(data: any, actualRef: string): UpstreamCompletion {
  if (!data || typeof data !== "object") throw new UpstreamError("upstream returned non-object completion", { status: 502, code: "invalid_upstream_response" });
  if (data.error) {
    const msg = typeof data.error === "string" ? data.error : String(data.error.message ?? "upstream error");
    throw new UpstreamError(msg.slice(0, 500), { status: 502, code: String(data.error.code ?? data.error.type ?? "upstream_error") });
  }
  const choicesRaw = Array.isArray(data.choices) ? data.choices : [];
  if (!choicesRaw.length) throw new UpstreamError("upstream returned no choices", { status: 502, code: "invalid_upstream_response" });
  const rawModel = typeof data.model === "string" && data.model.trim() ? data.model.trim() : actualRef;
  if (rawModel.startsWith("model-router/")) throw new RecursionLoopError(`upstream reported virtual model identity '${rawModel}'`);
  const usage = normalizeUsage(data.usage);
  return {
    id: typeof data.id === "string" ? data.id : undefined,
    created: typeof data.created === "number" ? data.created : undefined,
    servedModel: rawModel,
    choices: choicesRaw.map((c: any, i: number) => ({
      index: typeof c?.index === "number" ? c.index : i,
      message: mapOpenAIMessage(c?.message),
      finish_reason: c?.finish_reason ?? null,
    })),
    usage,
    streamed: false,
    rawUsagePresent: !!data.usage,
  };
}

export interface HttpUpstreamOptions {
  /** OpenAI-compatible base URL including /v1 (e.g. http://127.0.0.1:9000/v1) or full .../chat/completions. */
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** Origins that must never be called (the virtual provider itself) to prevent recursion loops. */
  forbiddenOrigins?: string[];
  timeoutMs?: number;
}

/** Real OpenAI-compatible HTTP upstream: forwards actual model id, tools, structured outputs, streaming and usage. */
export class HttpOpenAIUpstream implements ChatUpstream {
  readonly name = "http-openai-compatible";
  private readonly endpoint: string;
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly forbiddenOrigins: Set<string>;

  constructor(private readonly opts: HttpUpstreamOptions) {
    let u: URL;
    try { u = new URL(normalizedBase(opts.baseUrl)); } catch { throw new UpstreamError("invalid upstream baseUrl", { status: 500, code: "invalid_upstream_config" }); }
    this.endpoint = u.toString();
    this.origin = u.origin;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 120000;
    this.forbiddenOrigins = new Set((opts.forbiddenOrigins ?? []).map((o) => { try { return new URL(o).origin; } catch { return o.replace(/\/+$/, ""); } }));
  }

  endpointOrigin(): string | null { return this.origin; }

  private resolveKey(): string | undefined {
    if (this.opts.apiKey) return this.opts.apiKey;
    if (this.opts.apiKeyEnv && process.env[this.opts.apiKeyEnv]) return process.env[this.opts.apiKeyEnv];
    return undefined;
  }

  async execute(req: UpstreamChatRequest, onEvent?: (ev: UpstreamStreamEvent) => void): Promise<UpstreamCompletion> {
    if (this.forbiddenOrigins.has(this.origin)) throw new RecursionLoopError(`upstream origin ${this.origin} is the virtual provider itself`);
    if (req.actualModel.ref.startsWith("model-router/")) throw new RecursionLoopError("internal upstream call attempted with virtual model identity");
    const body: Record<string, unknown> = {
      model: req.actualModel.ref,
      messages: req.messages,
      stream: req.stream,
    };
    if (req.tools && req.tools.length) { body.tools = req.tools; if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice; }
    if (req.response_format !== undefined) body.response_format = req.response_format;
    if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (req.stop !== undefined) body.stop = req.stop;
    if (req.stream) body.stream_options = { include_usage: true };

    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: req.stream ? "text/event-stream" : "application/json", ...(this.opts.extraHeaders ?? {}) };
    const key = this.resolveKey();
    if (key) headers.Authorization = `Bearer ${key}`;
    headers["X-Correlation-Id"] = req.correlationId;
    headers["X-Model-Router-Request-Id"] = req.requestId;

    const controller = new AbortController();
    const onAbort = () => controller.abort(req.signal.reason ?? new Error("aborted"));
    if (req.signal.aborted) throw new UpstreamAbortedError();
    req.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("upstream_timeout")), this.timeoutMs);

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
      } catch (e: any) {
        if (req.signal.aborted) throw new UpstreamAbortedError();
        if (e?.name === "AbortError" || /abort|timeout/i.test(String(e?.message ?? ""))) throw new UpstreamError("upstream request timed out or aborted", { status: 504, code: "upstream_timeout", retryable: true });
        throw new UpstreamError(`upstream network error: ${String(e?.message ?? e).slice(0, 200)}`, { status: 502, code: "upstream_network_error", retryable: true });
      }
      if (!res.ok) {
        let text = ""; try { text = await res.text(); } catch {}
        let message = text.slice(0, 400);
        try { const j = JSON.parse(text); message = String(j?.error?.message ?? j?.message ?? message); } catch {}
        const status = res.status === 429 ? 429 : res.status === 400 || res.status === 404 || res.status === 422 ? res.status : res.status === 503 ? 503 : 502;
        throw new UpstreamError(`upstream HTTP ${res.status}: ${message.slice(0, 400)}`, { status, code: res.status === 429 ? "upstream_rate_limited" : "upstream_http_error", retryable: res.status === 429 || res.status >= 500 });
      }
      const ctype = res.headers.get("content-type") ?? "";
      if (req.stream && onEvent && ctype.includes("text/event-stream")) {
        return await this.consumeSse(res, req, onEvent);
      }
      // Upstream may ignore stream=true and return JSON; handle both.
      if (req.stream && ctype.includes("application/json")) {
        const data = await res.json();
        const completion = mapCompletionResponse(data, req.actualModel.ref);
        if (onEvent) completion.streamed = false;
        return completion;
      }
      if (!req.stream && ctype.includes("text/event-stream")) {
        // Non-streaming request but upstream sent SSE: accumulate silently.
        const completion = await this.consumeSse(res, { ...req, stream: true }, () => {});
        return { ...completion, streamed: false };
      }
      let data: any;
      try { data = await res.json(); } catch { throw new UpstreamError("upstream returned invalid JSON", { status: 502, code: "invalid_upstream_response" }); }
      return mapCompletionResponse(data, req.actualModel.ref);
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onAbort);
    }
  }

  private async consumeSse(res: Response, req: UpstreamChatRequest, onEvent: (ev: UpstreamStreamEvent) => void): Promise<UpstreamCompletion> {
    if (!res.body) throw new UpstreamError("upstream streaming response has no body", { status: 502, code: "invalid_upstream_response" });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let id: string | undefined, created: number | undefined, servedModel: string | undefined;
    let content = "", reasoning = "", finishReason: string | null = null;
    const toolCalls = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>();
    let usage: UsageV17 | null = null;
    let rawUsagePresent = false;
    let sawDone = false;
    let sawAny = false;
    let abortedByReader = false;

    const handleEventBlock = (block: string) => {
      const lines = block.split(/\r?\n/).filter((l) => l.startsWith("data:"));
      for (const line of lines) {
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") { sawDone = true; return; }
        let chunk: any;
        try { chunk = JSON.parse(payload); } catch { continue; }
        sawAny = true;
        if (chunk?.error) {
          const msg = typeof chunk.error === "string" ? chunk.error : String(chunk.error.message ?? "upstream stream error");
          throw new UpstreamError(msg.slice(0, 400), { status: 502, code: "upstream_stream_error" });
        }
        if (typeof chunk?.id === "string") { id = chunk.id; onEvent({ type: "metadata", id, model: typeof chunk.model === "string" ? chunk.model : servedModel, created: typeof chunk.created === "number" ? chunk.created : created }); }
        if (typeof chunk?.model === "string" && chunk.model) {
          if (chunk.model.startsWith("model-router/")) throw new RecursionLoopError(`upstream stream reported virtual model identity '${chunk.model}'`);
          servedModel = chunk.model;
        }
        if (typeof chunk?.created === "number") created = chunk.created;
        if (chunk?.usage) {
          const u = normalizeUsage(chunk.usage);
          if (u) { usage = u; rawUsagePresent = true; onEvent({ type: "usage", usage: u }); }
        }
        const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined;
        if (!choice) continue;
        const delta = choice.delta ?? {};
        const deltaEvent: Extract<UpstreamStreamEvent, { type: "delta" }> = { type: "delta", index: typeof choice.index === "number" ? choice.index : 0 };
        let emit = false;
        if (typeof delta.role === "string") { deltaEvent.role = delta.role; emit = true; }
        if (typeof delta.content === "string" && delta.content.length) { content += delta.content; deltaEvent.content = delta.content; emit = true; }
        const rc = delta.reasoning_content ?? delta.reasoning;
        if (typeof rc === "string" && rc.length) { reasoning += rc; deltaEvent.reasoningContent = rc; emit = true; }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          deltaEvent.toolCalls = [];
          for (const tc of delta.tool_calls) {
            const idx = typeof tc?.index === "number" ? tc.index : 0;
            const cur = toolCalls.get(idx) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
            if (typeof tc?.id === "string" && tc.id) cur.id = tc.id;
            if (typeof tc?.function?.name === "string" && tc.function.name) cur.function.name += tc.function.name;
            if (typeof tc?.function?.arguments === "string") cur.function.arguments += tc.function.arguments;
            toolCalls.set(idx, cur);
            deltaEvent.toolCalls.push({ index: idx, id: typeof tc?.id === "string" ? tc.id : undefined, type: tc?.type, function: { name: typeof tc?.function?.name === "string" ? tc.function.name : undefined, arguments: typeof tc?.function?.arguments === "string" ? tc.function.arguments : undefined } });
            emit = true;
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) { finishReason = String(choice.finish_reason); deltaEvent.finishReason = finishReason; emit = true; }
        if (emit) onEvent(deltaEvent);
      }
    };

    try {
      while (true) {
        let chunk: any;
        try { chunk = await reader.read(); } catch (e: any) {
          if (req.signal.aborted) { abortedByReader = true; throw new UpstreamAbortedError(); }
          throw new UpstreamError(`upstream stream read failed: ${String(e?.message ?? e).slice(0, 200)}`, { status: 502, code: "upstream_stream_error" });
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let sepIndex: number;
        while ((sepIndex = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const block = buffer.slice(0, sepIndex);
          const sepLen = buffer.slice(sepIndex).match(/^\r?\n\r?\n/)![0].length;
          buffer = buffer.slice(sepIndex + sepLen);
          handleEventBlock(block);
          if (sawDone) break;
        }
        if (sawDone) break;
      }
      if (!sawDone && buffer.trim()) handleEventBlock(buffer);
    } finally {
      try { await reader.cancel(); } catch {}
    }
    if (req.signal.aborted || abortedByReader) throw new UpstreamAbortedError();
    if (!sawAny) throw new UpstreamError("upstream stream ended without events", { status: 502, code: "upstream_empty_stream" });
    if (!sawDone && !finishReason && !toolCalls.size) throw new UpstreamError("upstream stream ended prematurely before completion", { status: 502, code: "upstream_stream_truncated", retryable: true });
    const tc = Array.from(toolCalls.entries()).sort((a, b) => a[0] - b[0]).map(([, v], i) => ({ id: v.id || `call_${i}`, type: "function" as const, function: { name: v.function.name, arguments: v.function.arguments } }));
    const message: UpstreamCompletion["choices"][number]["message"] = { role: "assistant", content: content.length ? content : (tc.length ? null : "") };
    if (reasoning.length) message.reasoning_content = reasoning;
    if (tc.length) message.tool_calls = tc;
    if (servedModel?.startsWith("model-router/")) throw new RecursionLoopError("upstream stream served virtual model identity");
    return {
      id, created, servedModel: servedModel || req.actualModel.ref,
      choices: [{ index: 0, message, finish_reason: finishReason ?? (tc.length ? "tool_calls" : (sawDone ? "stop" : null)) }],
      usage, streamed: true, rawUsagePresent,
    };
  }
}

// ---------------- Real OpenCode native-session upstream (runtime integration; no duplicate engine) ----------------

export interface OpenCodeSessionReceipt {
  requestId: string;
  virtualModel: string;
  profile: CoreProfileId | "computer-use";
  actualModelRequested: string;
  sessionId: string | null;
  parentSessionId: string | null;
  workspace: string;
  workspaceRemoved: boolean;
  deleted: boolean;
  ok: boolean;
  servedModels: string[];
  tokensKnown: boolean;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number } | null;
  costKnown: boolean;
  listCostUsd: number | null;
  assistantMessages: number;
  toolCalls: number;
  finishReason: string | null;
  error: string | null;
  aborted: boolean;
  createdAt: number;
  finishedAt: number;
  wallMs: number;
  openAIToolsIgnored: number;
}

export interface OpenCodeSessionUpstreamOptions {
  service: OpenCodeService;
  defaultVariant?: string;
  timeoutMs?: number;
  workspaceRoot?: string | null;
  pollIntervalMs?: number;
  titlePrefix?: string;
}

/**
 * ChatUpstream backed by REAL OpenCode native sessions (active trusted service API).
 * Each provider request creates a scratch-workspace native session with the concrete actual free
 * model, prompts messages, records observable session/token/cost receipts, and deletes the session.
 * No engine/kernel duplication; OpenAI tool definitions are not bridged here (recorded count only).
 */
export class OpenCodeSessionUpstream implements ChatUpstream {
  readonly name = "opencode-session-native";
  private readonly adapter: OpenCodeNativeSessionAdapter;
  private readonly timeoutMs: number;
  private readonly workspaceRoot: string | null;
  private readonly defaultVariant: string | undefined;
  private readonly titlePrefix: string;
  readonly receipts: OpenCodeSessionReceipt[] = [];
  constructor(private readonly opts: OpenCodeSessionUpstreamOptions) {
    this.adapter = new OpenCodeNativeSessionAdapter({ service: opts.service, pollIntervalMs: opts.pollIntervalMs ?? 300 });
    this.timeoutMs = opts.timeoutMs ?? 120000;
    this.workspaceRoot = opts.workspaceRoot ?? null;
    this.defaultVariant = opts.defaultVariant;
    this.titlePrefix = opts.titlePrefix ?? "mr-v18-upstream";
  }
  endpointOrigin(): string | null { return null; }

  private buildPrompt(req: UpstreamChatRequest): string {
    const parts: string[] = [];
    for (const m of req.messages) {
      const content = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((p: any) => typeof p?.text === "string" ? p.text : "").join("") : "");
      if (m.role === "system" || m.role === "developer") { if (content.trim()) parts.push(content.trim()); }
      else if (m.role === "user") parts.push(content);
      else if (m.role === "assistant") { const tcs = Array.isArray(m.tool_calls) && m.tool_calls.length ? `\n[assistant tool_calls] ${JSON.stringify(m.tool_calls)}` : ""; if (content || tcs) parts.push(`[previous assistant response]\n${content}${tcs}`); }
      else if (m.role === "tool") parts.push(`[tool result ${m.tool_call_id ?? ""}]\n${content}`);
    }
    return parts.join("\n\n");
  }

  async execute(req: UpstreamChatRequest, _onEvent?: (ev: UpstreamStreamEvent) => void): Promise<UpstreamCompletion> {
    if (req.actualModel.ref.startsWith("model-router/")) throw new RecursionLoopError("internal native-session upstream call attempted with virtual model identity");
    const parsed = parseActualModelRef(req.actualModel.ref);
    const withVariant = { ...parsed, variant: parsed.variant ?? this.defaultVariant };
    const createdAt = Date.now(); const t0 = performance.now();
    const workspace = mkdtempSync(join(this.workspaceRoot ?? tmpdir(), "mr-opencode-upstream-"));
    let sessionId: string | null = null; let deleted = false; let workspaceRemoved = false; let aborted = false;
    let result: Awaited<ReturnType<OpenCodeNativeSessionAdapter["promptSession"]>> | null = null;
    let errMessage: string | null = null;
    try {
      const created = await this.adapter.createSession({
        title: `${this.titlePrefix}:${req.requestId.slice(0, 24)}`, workspace,
        actualModel: `${withVariant.providerID}/${withVariant.id}${withVariant.variant ? `#${withVariant.variant}` : ""}`,
        metadata: { v18: true, requestId: req.requestId, correlationId: req.correlationId, virtualModel: req.virtualModel, profile: req.profile },
      });
      sessionId = created.sessionId;
      result = await this.adapter.promptSession(sessionId, this.buildPrompt(req), { timeoutMs: this.timeoutMs, signal: req.signal, metadata: { v18: true, requestId: req.requestId, profile: req.profile } });
      if (!result.ok) {
        aborted = req.signal.aborted || result.finishReason === "cancelled";
        errMessage = result.error ?? `native session prompt failed (${result.finishReason ?? "unknown"})`;
      }
    } catch (e: any) {
      aborted = req.signal.aborted; errMessage = String(e?.message ?? e).slice(0, 400);
    } finally {
      if (sessionId) { try { deleted = await this.adapter.deleteSession(sessionId); } catch { deleted = false; } }
      try { rmSync(workspace, { recursive: true, force: true }); workspaceRemoved = true; } catch {}
      const finishedAt = Date.now();
      const served = result?.servedModels ?? [];
      const receipt: OpenCodeSessionReceipt = {
        requestId: req.requestId, virtualModel: req.virtualModel, profile: req.profile, actualModelRequested: req.actualModel.ref,
        sessionId, parentSessionId: null, workspace, workspaceRemoved, deleted, ok: !!result?.ok && !errMessage,
        servedModels: served, tokensKnown: result?.tokensKnown === true, tokens: result?.tokens ?? null,
        costKnown: result?.costKnown === true, listCostUsd: result?.listCostUsd ?? null,
        assistantMessages: result?.assistantMessages ?? 0, toolCalls: result?.toolCalls ?? 0,
        finishReason: result?.finishReason ?? null, error: errMessage, aborted, createdAt, finishedAt,
        wallMs: Math.round(performance.now() - t0), openAIToolsIgnored: Array.isArray(req.tools) ? req.tools.length : 0,
      };
      this.receipts.push(receipt);
    }
    if (aborted) throw new UpstreamAbortedError(errMessage ?? "native session aborted");
    if (!result || !result.ok || errMessage) throw new UpstreamError(errMessage ?? "native session upstream failed", { status: /timed out|timeout/i.test(errMessage ?? "") ? 504 : 502, code: /timed out|timeout/i.test(errMessage ?? "") ? "upstream_timeout" : "native_session_upstream_error", retryable: false });
    const text = result.outputText ?? "";
    if (!text.trim()) throw new UpstreamError("native session returned empty output", { status: 502, code: "upstream_empty_output" });
    const baseRequested = `${parsed.providerID}/${parsed.id}`;
    let servedModel = result.servedModels[0] || req.actualModel.ref;
    if (result.servedModels.some((m) => m === baseRequested || m === req.actualModel.ref)) servedModel = req.actualModel.ref;
    if (servedModel.startsWith("model-router/")) throw new RecursionLoopError("native session reported virtual model identity");
    const usage: UsageV17 | null = result.tokensKnown && result.tokens ? {
      inputTokens: result.tokens.input, outputTokens: result.tokens.output, reasoningTokens: result.tokens.reasoning, cacheReadTokens: result.tokens.cacheRead,
    } : null;
    return {
      id: `native_${sessionId ?? req.requestId}`, created: Math.floor(createdAt / 1000), servedModel,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: result.finishReason ?? "stop" }],
      usage, streamed: false, rawUsagePresent: result.tokensKnown,
    };
  }
}

// ---------------- Actual model catalog selection (free-only fail-closed; quality/cost/latency policy) ----------------

export class NoEligibleModelError extends Error {
  readonly considered: number;
  readonly excluded: string[];
  readonly retryAfterMs: number | null;
  readonly nextEligibleAt: number | null;
  readonly quotaLimited: boolean;
  constructor(message: string, considered: number, excluded: string[], opts: { retryAfterMs?: number | null; nextEligibleAt?: number | null; quotaLimited?: boolean } = {}) {
    super(message);
    this.name = "NoEligibleModelError";
    this.considered = considered;
    this.excluded = excluded;
    this.retryAfterMs = typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0 ? opts.retryAfterMs : null;
    this.nextEligibleAt = typeof opts.nextEligibleAt === "number" && Number.isFinite(opts.nextEligibleAt) ? opts.nextEligibleAt : null;
    this.quotaLimited = opts.quotaLimited === true;
  }
}

function priceProxy(m: ActualModelInfo): number {
  const a = m.inputCostPerMillionUsd;
  const b = m.outputCostPerMillionUsd;
  if (typeof a !== "number" && typeof b !== "number") return m.free ? 0 : 10;
  return (typeof a === "number" ? a : 0) + (typeof b === "number" ? b : 0);
}

export function selectActualModel(catalog: ActualModelInfo[], policy: EffectivePolicy, req: { messages: ChatMessage[]; tools?: unknown[]; response_format?: unknown; max_tokens?: number }): ActualModelSelection {
  const textLen = req.messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
  const estInputTokens = Math.ceil(textLen / 4);
  const excluded: string[] = [];
  const allow = policy.allowedModels ? new Set(policy.allowedModels) : null;
  const deny = new Set(policy.deniedModels);
  const scored: Array<{ entry: ActualModelInfo; score: number; reasons: string[] }> = [];

  for (const e of catalog) {
    const keys = [e.ref, e.model, `${e.provider}/${e.model}`];
    if (allow && !keys.some((k) => allow.has(k))) { excluded.push(`${e.ref}:not_in_allowlist`); continue; }
    if (keys.some((k) => deny.has(k))) { excluded.push(`${e.ref}:denied`); continue; }
    const zeroPriced = e.free || ((e.inputCostPerMillionUsd ?? 0) === 0 && (e.outputCostPerMillionUsd ?? 0) === 0 && (typeof e.inputCostPerMillionUsd === "number" || typeof e.outputCostPerMillionUsd === "number"));
    if (!policy.paidAllowed && !zeroPriced) { excluded.push(`${e.ref}:paid_not_authorized`); continue; }
    if (policy.freeOnly && !zeroPriced) { excluded.push(`${e.ref}:free_only`); continue; }
    if (policy.budgetCapUsd !== null && policy.budgetCapUsd <= 0 && !zeroPriced) { excluded.push(`${e.ref}:budget_cap`); continue; }
    // Limited Computer Use profile: vision + tools + verified computer-use qualification are hard gates.
    // No capability-less text fallback is ever permitted.
    if (policy.profileId === "computer-use") {
      if (e.capabilities?.vision !== true) { excluded.push(`${e.ref}:computer_use_vision_not_verified`); continue; }
      if (e.capabilities?.tools !== true) { excluded.push(`${e.ref}:computer_use_tools_not_verified`); continue; }
      if (e.capabilities?.computerUse !== true) { excluded.push(`${e.ref}:computer_use_capability_not_verified`); continue; }
    }
    if (req.tools?.length && e.capabilities?.tools === false) { excluded.push(`${e.ref}:tools_unsupported`); continue; }
    if (req.response_format && e.capabilities?.structuredOutputs === false) { excluded.push(`${e.ref}:structured_outputs_unsupported`); continue; }
    if (e.contextWindow && estInputTokens + (req.max_tokens ?? 1024) > e.contextWindow) { excluded.push(`${e.ref}:context_window`); continue; }
    if (policy.budgetCapUsd !== null && !zeroPriced) {
      // Conservative pre-call upper estimate: input estimate + max output tokens at list price.
      const inP = e.inputCostPerMillionUsd ?? 0; const outP = e.outputCostPerMillionUsd ?? 0;
      const est = (estInputTokens * inP) / 1_000_000 + ((req.max_tokens ?? 1024) * outP) / 1_000_000;
      if (est > policy.budgetCapUsd) { excluded.push(`${e.ref}:budget_cap_estimate`); continue; }
    }
    const q = e.qualityRank ?? 5;
    const p = priceProxy(e);
    const reasons: string[] = [];
    let score = 0;
    if (policy.profileId === "economy") {
      score = (zeroPriced ? 1.0 : 0) + q * 0.02 - Math.min(0.5, p * 0.02);
      if (zeroPriced) reasons.push("zero-cost");
      reasons.push(`economy qualityRank=${q}`);
    } else if (policy.profileId === "computer-use") {
      score = q * 0.08 + (e.capabilities?.vision && e.capabilities?.computerUse ? 0.4 : 0) + (e.capabilities?.reasoning ? 0.1 : 0) - Math.min(0.25, p * 0.004);
      reasons.push("computer-use limited profile: vision+tools+verified pc-use capability gated");
    } else if (policy.profileId === "ultra") {
      score = q * 0.1 + (e.capabilities?.reasoning ? 0.15 : 0) + (zeroPriced ? 0.12 : 0) - Math.min(0.3, p * 0.005);
      reasons.push(`ultra quality-first rank=${q}`);
      if (e.capabilities?.reasoning) reasons.push("reasoning-capable");
    } else {
      score = q * 0.06 + (zeroPriced ? 0.45 : 0) - Math.min(0.4, p * 0.01);
      if (zeroPriced) reasons.push("zero-cost bonus");
      if (e.capabilities?.reasoning) score += 0.05;
      reasons.push(`balanced quality/cost rank=${q}`);
    }
    scored.push({ entry: e, score: Number(score.toFixed(6)), reasons });
  }
  if (!scored.length) throw new NoEligibleModelError(`no eligible actual model (freeOnly=${policy.freeOnly}, paidAllowed=${policy.paidAllowed}, denied=${excluded.length})`, catalog.length, excluded);
  scored.sort((a, b) => b.score - a.score || priceProxy(a.entry) - priceProxy(b.entry) || a.entry.ref.localeCompare(b.entry.ref));
  const best = scored[0];
  best.reasons.push(`chosen from ${scored.length}/${catalog.length} eligible actual models`);
  return { entry: best.entry, score: best.score, reasons: best.reasons, considered: catalog.length };
}
