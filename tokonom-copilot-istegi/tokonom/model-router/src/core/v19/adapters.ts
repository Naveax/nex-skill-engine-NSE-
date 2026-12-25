/**
 * V19 WP735 Provider Adapter Contract + built-in protocol adapters.
 * Adapters are thin capability-negotiated execution/discovery adapters over the existing Model Router
 * authority; they do not implement routing, scheduling, cache, ledger or verification engines.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenCodeService } from "../service.ts";
import { OpenCodeNativeSessionAdapter } from "../v17/organization.ts";
import { assertResolvedEndpointSafe, emptyPricing, type ProviderModelPricing, type ProviderRecord, type ProviderType } from "./registry.ts";

export class UnsupportedProviderCapabilityError extends Error { constructor(m: string) { super(m); this.name = "UnsupportedProviderCapabilityError"; } }

export type ProviderErrorCategory = "rate_limit" | "auth" | "unavailable" | "timeout" | "invalid_request" | "not_found" | "quota_exhausted" | "unsupported" | "unknown";
export interface NormalizedProviderError { error: true; category: ProviderErrorCategory; code: string; message: string; status: number | null; retryable: boolean }

export interface AdapterCapabilities {
  discoverModels: boolean;
  chatCompletions: boolean;
  streaming: boolean;
  cancel: boolean;
  usage: boolean;
  quota: boolean;
  health: boolean;
  estimateCost: boolean;
  toolCalling: boolean | null;
  structuredOutput: boolean | null;
  notes: string[];
}
export interface AdapterContext { provider: ProviderRecord; secret?: string | null; timeoutMs?: number; fetchImpl?: typeof fetch }
export interface AdapterChatMessage { role: string; content: any; name?: string; tool_calls?: any[]; tool_call_id?: string }
export interface AdapterChatRequest { model: string; messages: AdapterChatMessage[]; tools?: unknown[]; tool_choice?: unknown; response_format?: unknown; max_tokens?: number; temperature?: number; top_p?: number; stop?: string | string[]; stream?: boolean; signal?: AbortSignal; metadata?: Record<string, unknown>; requestId?: string; /** V22: optional caller correlation metadata (never injected into prompt content) */ correlation?: { taskId?: string | null; agentId?: string | null } }
export interface AdapterUsage { inputTokens?: number; outputTokens?: number; totalTokens?: number; reasoningTokens?: number; cacheReadTokens?: number }
export interface AdapterChatResult { ok: true; text: string; reasoning?: string | null; toolCalls?: any[]; finishReason: string | null; servedModel: string; usage: AdapterUsage | null; raw?: unknown; streamed?: boolean; /** Real provider quota headers captured from the direct API response (never invented). */ quotaHeaders?: Record<string, string> }
export interface DiscoveredModel { actualModelId: string; displayName?: string; revision?: string | null; contextWindow?: number | null; maxOutput?: number | null; reasoning?: boolean | null; tools?: boolean | null; structuredOutput?: boolean | null; streaming?: boolean | null; vision?: boolean | null; inputModalities?: string[] | null; outputModalities?: string[] | null; pricing?: ProviderModelPricing; availability?: "available" | "unknown" | "unavailable"; tags?: string[]; metadata?: Record<string, unknown> }
export interface ProviderHealthResult { state: "HEALTHY" | "DEGRADED" | "RATE_LIMITED" | "QUOTA_EXHAUSTED" | "UNAVAILABLE" | "AUTH_REQUIRED" | "BLOCKED" | "DISABLED"; detail: string; latencyMs?: number | null }
export interface ModelCapabilityNegotiation { modelId: string; tools: boolean | null; streaming: boolean | null; structuredOutput: boolean | null; vision: boolean | null; reasoning: boolean | null; source: "provider-reported" | "configured" | "unknown"; notes: string[] }
export interface ProviderQuotaReport { state: "KNOWN" | "UNKNOWN"; limits: Record<string, number | null>; remaining?: Record<string, number | null>; resetAt?: number | null; detail: string }
export interface CostEstimateResult { listCostUsd: number | null; basis: "catalog-list-price" | "unknown"; detail: string }

export interface UniversalProviderAdapter {
  readonly kind: string;
  capabilities(ctx: AdapterContext): Promise<AdapterCapabilities> | AdapterCapabilities;
  discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]>;
  getCapabilities(modelId: string, ctx: AdapterContext): Promise<ModelCapabilityNegotiation>;
  healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult>;
  execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult>;
  stream?(req: AdapterChatRequest, ctx: AdapterContext, onEvent: (ev: { type: "delta"; text?: string; reasoning?: string; toolCalls?: any[]; finishReason?: string | null } | { type: "usage"; usage: AdapterUsage }) => void): Promise<AdapterChatResult>;
  cancel?(requestId: string, ctx: AdapterContext): Promise<boolean>;
  getUsage?(ctx: AdapterContext): Promise<AdapterUsage | null>;
  getQuota?(ctx: AdapterContext): Promise<ProviderQuotaReport | null>;
  estimateCost?(modelId: string, tokens: { inputTokens?: number; outputTokens?: number }, ctx: AdapterContext): Promise<CostEstimateResult>;
  normalizeError(error: any): NormalizedProviderError;
}

export function normalizeProviderError(error: any, fallbackStatus: number | null = null): NormalizedProviderError {
  const status = typeof error?.status === "number" ? error.status : fallbackStatus;
  const rawMsg = typeof error === "string" ? error : String(error?.message ?? "provider error");
  const msg = rawMsg.slice(0, 500);
  let category: ProviderErrorCategory = "unknown"; let code = typeof error?.code === "string" ? error.code : "provider_error"; let retryable = false;
  if (error?.name === "AbortError" || error?.name === "TimeoutError" || /timeout|timed out|aborted/i.test(msg)) { category = "timeout"; code = "timeout"; retryable = true; }
  else if (/unsupported|not supported/i.test(msg) || error?.name === "UnsupportedProviderCapabilityError") { category = "unsupported"; code = "unsupported_capability"; retryable = false; }
  else if (status === 401 || status === 403 || /unauthorized|invalid api key|auth/i.test(msg)) { category = "auth"; code = "auth_failed"; retryable = false; }
  else if (status === 429 || /rate.?limit|too many requests/i.test(msg)) { category = /quota/i.test(msg) ? "quota_exhausted" : "rate_limit"; code = category === "quota_exhausted" ? "quota_exhausted" : "rate_limited"; retryable = true; }
  else if (status === 404) { category = "not_found"; code = "not_found"; retryable = false; }
  else if (status !== null && status >= 400 && status < 500) { category = "invalid_request"; code = "invalid_request"; retryable = false; }
  else if (status === 503 || status === 502 || status === 504 || /unavailable|econnrefused|fetch failed|network/i.test(msg)) { category = "unavailable"; code = "unavailable"; retryable = true; }
  return { error: true, category, code, message: msg, status, retryable };
}

function asBoolOrNull(v: any): boolean | null { return typeof v === "boolean" ? v : null; }
function asNumOrNull(v: any): number | null { const n = typeof v === "string" ? Number(v) : v; return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null; }
function bytesLimit(text: string, limit = 4 * 1024 * 1024): void { if (Buffer.byteLength(text) > limit) throw Object.assign(new Error("provider response exceeds size limit"), { status: 502, code: "response_too_large" }); }
function safeHeaders(extra: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!extra || typeof extra !== "object") return out;
  for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || typeof v !== "string" || /[\r\n]/.test(v) || /authorization|x-api-key|cookie/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}
function captureQuotaHeaders(headers: Headers | Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const quotaRe = /^(retry-after|x-ratelimit-|ratelimit-|anthropic-ratelimit-|x-quota-)/i;
  if (typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") {
    (headers as Headers).forEach((value, key) => { if (quotaRe.test(key)) out[key.toLowerCase()] = String(value).slice(0, 300); });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (!quotaRe.test(key)) continue;
    const v = Array.isArray(value) ? value[0] : value;
    if (typeof v === "string") out[key.toLowerCase()] = v.slice(0, 300);
  }
  return out;
}
async function fetchWithTimeout(url: string, init: RequestInit, ctx: AdapterContext, reqSignal?: AbortSignal, requestId?: string, active?: Map<string, AbortController>): Promise<Response> {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(new Error("timeout")), ctx.timeoutMs ?? 60000);
  const onAbort = () => ac.abort(new Error("aborted")); if (reqSignal) { if (reqSignal.aborted) ac.abort(); else reqSignal.addEventListener("abort", onAbort, { once: true }); }
  if (requestId && active) active.set(requestId, ac);
  try {
    const res = await (ctx.fetchImpl ?? fetch)(url, { ...init, signal: ac.signal, redirect: "error" });
    return res;
  } finally {
    clearTimeout(timer); if (reqSignal) reqSignal.removeEventListener("abort", onAbort); if (requestId && active) active.delete(requestId);
  }
}
async function safeFetchJson(url: string, init: RequestInit, ctx: AdapterContext): Promise<{ status: number; text: string; json: any; quotaHeaders: Record<string, string> }> {
  const res = await fetchWithTimeout(url, init, ctx);
  const quotaHeaders = captureQuotaHeaders(res.headers);
  const text = await res.text(); bytesLimit(text);
  let json: any = null; try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = json?.error?.message ?? json?.message ?? text.slice(0, 400) ?? `HTTP ${res.status}`;
    throw { status: res.status, message: String(msg), code: json?.error?.code ?? json?.error?.type ?? "http_error", quotaHeaders };
  }
  return { status: res.status, text, json, quotaHeaders };
}

// ---------------- Base adapter ----------------
export abstract class BaseProviderAdapter implements UniversalProviderAdapter {
  abstract readonly kind: string;
  capabilities(_ctx: AdapterContext): AdapterCapabilities | Promise<AdapterCapabilities> {
    return { discoverModels: false, chatCompletions: false, streaming: false, cancel: false, usage: false, quota: false, health: true, estimateCost: false, toolCalling: null, structuredOutput: null, notes: [] };
  }
  async discoverModels(_ctx: AdapterContext): Promise<DiscoveredModel[]> { throw new UnsupportedProviderCapabilityError(`${this.kind}: discoverModels unsupported`); }
  async getCapabilities(modelId: string, ctx: AdapterContext): Promise<ModelCapabilityNegotiation> {
    const m = ctx.provider.models.find((x) => x.actualModelId === modelId);
    return { modelId, tools: m?.tools ?? null, streaming: m?.streaming ?? null, structuredOutput: m?.structuredOutput ?? null, vision: m?.vision ?? null, reasoning: m?.reasoning ?? null, source: m ? "configured" : "unknown", notes: ["static registry capability view; unverified values remain null"] };
  }
  async healthCheck(_ctx: AdapterContext): Promise<ProviderHealthResult> { return { state: "UNAVAILABLE", detail: `${this.kind}: healthCheck unsupported`, latencyMs: null }; }
  async execute(_req: AdapterChatRequest, _ctx: AdapterContext): Promise<AdapterChatResult> { throw new UnsupportedProviderCapabilityError(`${this.kind}: execute unsupported`); }
  async cancel(_requestId: string, _ctx: AdapterContext): Promise<boolean> { return false; }
  async getUsage(_ctx: AdapterContext): Promise<AdapterUsage | null> { return null; }
  async getQuota(_ctx: AdapterContext): Promise<ProviderQuotaReport | null> { return { state: "UNKNOWN", limits: {}, resetAt: null, detail: "provider quota not exposed" }; }
  async estimateCost(modelId: string, tokens: { inputTokens?: number; outputTokens?: number }, ctx: AdapterContext): Promise<CostEstimateResult> {
    const m = ctx.provider.models.find((x) => x.actualModelId === modelId);
    if (!m) return { listCostUsd: null, basis: "unknown", detail: "model not found in registry" };
    if (m.pricing.source === "unknown" || m.pricing.inputPerMillion === null && m.pricing.outputPerMillion === null) return { listCostUsd: null, basis: "unknown", detail: "pricing unknown; not fabricated" };
    const inp = m.pricing.inputPerMillion ?? 0, out = m.pricing.outputPerMillion ?? 0;
    if (m.pricing.inputPerMillion !== null && tokens.inputTokens === undefined && inp > 0) return { listCostUsd: null, basis: "unknown", detail: "input tokens unknown" };
    if (m.pricing.outputPerMillion !== null && tokens.outputTokens === undefined && out > 0) return { listCostUsd: null, basis: "unknown", detail: "output tokens unknown" };
    const cost = ((tokens.inputTokens ?? 0) * inp + (tokens.outputTokens ?? 0) * out) / 1_000_000;
    return { listCostUsd: Number(cost.toFixed(8)), basis: "catalog-list-price", detail: "list-price proxy only, not actual billing" };
  }
  normalizeError(error: any): NormalizedProviderError { return normalizeProviderError(error); }
}

// ---------------- OpenAI-compatible HTTP adapter ----------------
export function parseOpenAICompatibleModels(raw: any, now = Date.now()): DiscoveredModel[] {
  const arr = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw?.models) ? raw.models : (Array.isArray(raw) ? raw : []));
  const out: DiscoveredModel[] = [];
  for (const m of arr) {
    if (!m || typeof m !== "object") continue;
    const id = String(m.id ?? m.model ?? m.name ?? "").trim(); if (!id) continue;
    const caps = m.capabilities ?? {};
    const params: string[] = Array.isArray(m.supported_parameters) ? m.supported_parameters.map(String) : [];
    const inputMods = Array.isArray(caps.input) ? caps.input : (Array.isArray(m.input_modalities) ? m.input_modalities : (Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : (Array.isArray(m.modalities?.input) ? m.modalities.input : null)));
    const outputMods = Array.isArray(caps.output) ? caps.output : (Array.isArray(m.output_modalities) ? m.output_modalities : (Array.isArray(m.architecture?.output_modalities) ? m.architecture.output_modalities : (Array.isArray(m.modalities?.output) ? m.modalities.output : null)));
    let pricing: ProviderModelPricing = emptyPricing();
    if (m.pricing && typeof m.pricing === "object" && (typeof m.pricing.inputPerMillion === "number" || typeof m.pricing.outputPerMillion === "number" || typeof m.pricing.prompt === "number" || typeof m.pricing.completion === "number")) {
      if (typeof m.pricing.inputPerMillion === "number" || typeof m.pricing.outputPerMillion === "number") {
        pricing = { inputPerMillion: asNumOrNull(m.pricing.inputPerMillion), outputPerMillion: asNumOrNull(m.pricing.outputPerMillion), cacheReadPerMillion: asNumOrNull(m.pricing.cacheReadPerMillion), source: "discovered" };
      } else {
        // OpenRouter-style prices per token -> per million
        pricing = { inputPerMillion: typeof m.pricing.prompt === "number" ? Number((m.pricing.prompt * 1_000_000).toFixed(6)) : null, outputPerMillion: typeof m.pricing.completion === "number" ? Number((m.pricing.completion * 1_000_000).toFixed(6)) : null, cacheReadPerMillion: null, source: "discovered" };
      }
    } else if (Array.isArray(m.cost) && m.cost[0] && typeof m.cost[0] === "object") {
      const c = m.cost[0];
      if (typeof c.input === "number" || typeof c.output === "number") pricing = { inputPerMillion: asNumOrNull(c.input), outputPerMillion: asNumOrNull(c.output), cacheReadPerMillion: asNumOrNull(c.cache?.read), source: "discovered" };
    }
    const tools = typeof caps.tools === "boolean" ? caps.tools : (params.length ? params.some((p) => /tool|function/i.test(p)) : asBoolOrNull(m.tools));
    const structured = typeof caps.structured_outputs === "boolean" ? caps.structured_outputs : (typeof caps.structuredOutputs === "boolean" ? caps.structuredOutputs : (params.length ? params.some((p) => /response_format|structured/i.test(p)) : asBoolOrNull(m.structured_outputs)));
    const reasoning = typeof caps.reasoning === "boolean" ? caps.reasoning : (typeof m.reasoning === "boolean" ? m.reasoning : (params.length ? params.some((p) => /reason/i.test(p)) : null));
    const streaming = typeof caps.streaming === "boolean" ? caps.streaming : (typeof m.streaming === "boolean" ? m.streaming : (params.length ? params.includes("stream") || params.some((p) => /stream/i.test(p)) : null));
    const vision = typeof caps.vision === "boolean" ? caps.vision : (Array.isArray(inputMods) ? inputMods.includes("image") : null);
    out.push({
      actualModelId: id, displayName: String(m.name ?? m.display_name ?? id), revision: typeof m.revision === "string" ? m.revision : (typeof m.version === "string" ? m.version : null),
      contextWindow: asNumOrNull(m.context_length ?? m.context_window ?? m.max_context_length ?? m.limit?.context), maxOutput: asNumOrNull(m.max_output_tokens ?? m.max_completion_tokens ?? m.limit?.output),
      reasoning, tools, structuredOutput: structured, streaming, vision, inputModalities: inputMods, outputModalities: outputMods,
      pricing, availability: m.enabled === false || m.status === "disabled" || m.status === "offline" ? "unavailable" : (m.status === "active" || m.enabled === true || m.id ? "available" : "unknown"),
      tags: [m.family, m.owned_by, m.provider].filter((x) => typeof x === "string") as string[],
      metadata: { discoveredVia: "openai-compatible-models", rawRevision: m.revision ?? null, discoveredAt: now },
    });
  }
  return out;
}

export function parseOpenAIUsage(raw: any): AdapterUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const out: AdapterUsage = {};
  const set = (k: keyof AdapterUsage, v: any) => { const n = asNumOrNull(v); if (n !== null) out[k] = n; };
  set("inputTokens", raw.prompt_tokens ?? raw.input_tokens); set("outputTokens", raw.completion_tokens ?? raw.output_tokens); set("totalTokens", raw.total_tokens);
  set("reasoningTokens", raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens); set("cacheReadTokens", raw.prompt_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens);
  return Object.keys(out).length ? out : null;
}

export function parseOpenAIChatResponse(data: any, requestedModel: string): AdapterChatResult {
  if (data?.error) { const msg = typeof data.error === "string" ? data.error : String(data.error.message ?? "provider error"); throw { status: 502, message: msg.slice(0, 400), code: data.error.code ?? data.error.type ?? "provider_error" }; }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
  const msg = choice?.message ?? {};
  let text = "";
  if (typeof msg.content === "string") text = msg.content;
  else if (Array.isArray(msg.content)) text = msg.content.map((p: any) => typeof p?.text === "string" ? p.text : "").join("");
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : (typeof msg.reasoning === "string" ? msg.reasoning : null);
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : undefined;
  const finishReason = choice?.finish_reason ?? (toolCalls?.length ? "tool_calls" : null);
  const usage = parseOpenAIUsage(data?.usage);
  const servedModel = typeof data?.model === "string" && data.model.trim() ? data.model.trim() : requestedModel;
  return { ok: true, text, ...(reasoning !== null ? { reasoning } : {}), ...(toolCalls ? { toolCalls } : {}), finishReason, servedModel, usage };
}

export class OpenAICompatibleAdapter extends BaseProviderAdapter {
  readonly kind = "openai-compatible";
  private active = new Map<string, AbortController>();
  constructor(private readonly opts: { fetchImpl?: typeof fetch } = {}) { super(); }
  private endpoint(ctx: AdapterContext, suffix: string): string {
    const base = String(ctx.provider.endpoint ?? "").replace(/\/+$/, "");
    if (!base) throw new UnsupportedProviderCapabilityError("endpoint is not configured");
    return `${base}${suffix}`;
  }
  private headers(ctx: AdapterContext): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", ...safeHeaders(ctx.provider.metadata?.headers) };
    if (ctx.secret) h.Authorization = `Bearer ${ctx.secret}`;
    return h;
  }
  capabilities(): AdapterCapabilities { return { discoverModels: true, chatCompletions: true, streaming: true, cancel: true, usage: true, quota: true, health: true, estimateCost: true, toolCalling: true, structuredOutput: true, notes: ["OpenAI-compatible protocol; model-level features remain unknown unless discovered/verified"] }; }
  async discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]> {
    const url = this.endpoint(ctx, "/models");
    await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const { json } = await safeFetchJson(url, { method: "GET", headers: this.headers(ctx) }, { ...ctx, fetchImpl: this.opts.fetchImpl ?? ctx.fetchImpl });
    return parseOpenAICompatibleModels(json);
  }
  async getCapabilities(modelId: string, ctx: AdapterContext): Promise<ModelCapabilityNegotiation> {
    const m = ctx.provider.models.find((x) => x.actualModelId === modelId);
    if (!m) return { modelId, tools: null, streaming: null, structuredOutput: null, vision: null, reasoning: null, source: "unknown", notes: ["model not yet discovered/registered; capabilities unknown"] };
    const ov = m.capabilityOverrides ?? {};
    const pick = (k: string, v: boolean | null): boolean | null => typeof ov[k] === "boolean" ? ov[k] as boolean : (typeof v === "boolean" ? v : null);
    return { modelId, tools: pick("tools", m.tools), streaming: pick("streaming", m.streaming), structuredOutput: pick("structuredOutput", m.structuredOutput), vision: pick("vision", m.vision), reasoning: pick("reasoning", m.reasoning), source: "provider-reported", notes: ["unreported capabilities stay null; overrides applied only when explicitly configured"] };
  }
  async healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult> {
    const t0 = Date.now();
    try { const models = await this.discoverModels(ctx); return { state: "HEALTHY", detail: `models endpoint reachable; discovered=${models.length}`, latencyMs: Date.now() - t0 }; }
    catch (e: any) { const n = this.normalizeError(e); const state = n.category === "auth" ? "AUTH_REQUIRED" : n.category === "rate_limit" ? "RATE_LIMITED" : n.category === "quota_exhausted" ? "QUOTA_EXHAUSTED" : n.category === "timeout" ? "DEGRADED" : "UNAVAILABLE"; return { state, detail: `${n.category}: ${n.message.slice(0, 180)}`, latencyMs: Date.now() - t0 }; }
  }
  async execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult> {
    const url = this.endpoint(ctx, "/chat/completions");
    await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const body: Record<string, unknown> = { model: req.model, messages: req.messages, stream: false };
    if (req.tools?.length) { body.tools = req.tools; if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice; }
    if (req.response_format !== undefined) body.response_format = req.response_format;
    for (const k of ["max_tokens", "temperature", "top_p", "stop"] as const) if ((req as any)[k] !== undefined) body[k] = (req as any)[k];
    try {
      const ac = new AbortController(); const timer = setTimeout(() => ac.abort(new Error("timeout")), ctx.timeoutMs ?? 60000);
      const onAbort = () => ac.abort(new Error("aborted")); if (req.signal) { if (req.signal.aborted) ac.abort(); else req.signal.addEventListener("abort", onAbort, { once: true }); }
      if (req.requestId) this.active.set(req.requestId, ac);
      try {
        const res = await (this.opts.fetchImpl ?? ctx.fetchImpl ?? fetch)(url, { method: "POST", headers: this.headers(ctx), body: JSON.stringify(body), signal: ac.signal, redirect: "error" });
        const quotaHeaders = captureQuotaHeaders(res.headers);
        const text = await res.text(); bytesLimit(text); let data: any = null; try { data = text ? JSON.parse(text) : null; } catch {}
        if (!res.ok) throw { status: res.status, message: String(data?.error?.message ?? data?.message ?? text.slice(0, 300) ?? `HTTP ${res.status}`).slice(0, 400), code: data?.error?.code ?? data?.error?.type ?? "http_error", quotaHeaders };
        const parsed = parseOpenAIChatResponse(data, req.model);
        return Object.keys(quotaHeaders).length ? { ...parsed, quotaHeaders } : parsed;
      } finally { clearTimeout(timer); if (req.signal) req.signal.removeEventListener("abort", onAbort); if (req.requestId) this.active.delete(req.requestId); }
    } catch (e: any) { const n = this.normalizeError(e); throw Object.assign(new Error(n.message), { status: n.status, code: n.code, normalized: n, ...(e?.quotaHeaders ? { quotaHeaders: e.quotaHeaders } : {}) }); }
  }
  async stream(req: AdapterChatRequest, ctx: AdapterContext, onEvent: (ev: any) => void): Promise<AdapterChatResult> {
    // Real SSE parsing only when upstream returns text/event-stream; never fabricates token streaming from non-stream JSON.
    const url = this.endpoint(ctx, "/chat/completions");
    await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const body: Record<string, unknown> = { model: req.model, messages: req.messages, stream: true };
    if (req.tools?.length) body.tools = req.tools;
    if (req.response_format !== undefined) body.response_format = req.response_format;
    for (const k of ["max_tokens", "temperature", "top_p", "stop", "tool_choice"] as const) if ((req as any)[k] !== undefined) body[k] = (req as any)[k];
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(new Error("timeout")), ctx.timeoutMs ?? 120000);
    const onAbort = () => ac.abort(new Error("aborted")); if (req.signal) { if (req.signal.aborted) ac.abort(); else req.signal.addEventListener("abort", onAbort, { once: true }); }
    if (req.requestId) this.active.set(req.requestId, ac);
    try {
      const res = await (this.opts.fetchImpl ?? ctx.fetchImpl ?? fetch)(url, { method: "POST", headers: { ...this.headers(ctx), Accept: "text/event-stream" }, body: JSON.stringify(body), signal: ac.signal, redirect: "error" });
      const quotaHeaders = captureQuotaHeaders(res.headers);
      const ct = res.headers.get("content-type") ?? "";
      if (!res.ok) { const t = await res.text(); throw { status: res.status, message: t.slice(0, 300), code: "http_error", quotaHeaders }; }
      if (!ct.includes("text/event-stream") || !res.body) throw new UnsupportedProviderCapabilityError("upstream did not provide native event-stream; refusing to present non-streaming result as streamed tokens");
      let buffer = ""; let text = ""; let reasoning = ""; let finishReason: string | null = null; let servedModel = req.model; let usage: AdapterUsage | null = null; const toolCalls: any[] = [];
      const reader = res.body.getReader(); const dec = new TextDecoder();
      const handle = (block: string) => {
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue; const data = line.slice(5).trim(); if (!data || data === "[DONE]") continue;
          let chunk: any; try { chunk = JSON.parse(data); } catch { continue; }
          if (typeof chunk.model === "string") servedModel = chunk.model;
          if (chunk.usage) { usage = parseOpenAIUsage(chunk.usage); if (usage) onEvent({ type: "usage", usage }); }
          const ch = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined; if (!ch) continue; const d = ch.delta ?? {};
          if (typeof d.content === "string" && d.content) { text += d.content; onEvent({ type: "delta", text: d.content }); }
          if (typeof d.reasoning_content === "string" && d.reasoning_content) { reasoning += d.reasoning_content; onEvent({ type: "delta", reasoning: d.reasoning_content }); }
          if (Array.isArray(d.tool_calls)) { toolCalls.push(...d.tool_calls); onEvent({ type: "delta", toolCalls: d.tool_calls }); }
          if (ch.finish_reason) { finishReason = ch.finish_reason; onEvent({ type: "delta", finishReason }); }
        }
      };
      while (true) { const r = await reader.read(); if (r.done) break; buffer += dec.decode(r.value, { stream: true }); let idx: number; while ((idx = buffer.search(/\r?\n\r?\n/)) >= 0) { const block = buffer.slice(0, idx); buffer = buffer.slice(idx).replace(/^\r?\n\r?\n/, ""); handle(block); } }
      if (buffer.trim()) handle(buffer);
      return { ok: true, text, ...(reasoning ? { reasoning } : {}), ...(toolCalls.length ? { toolCalls } : {}), finishReason, servedModel, usage, streamed: true, ...(Object.keys(quotaHeaders).length ? { quotaHeaders } : {}) };
    } catch (e: any) { const n = this.normalizeError(e); throw Object.assign(new Error(n.message), { status: n.status, code: n.code, normalized: n, ...(e?.quotaHeaders ? { quotaHeaders: e.quotaHeaders } : {}) }); }
    finally { clearTimeout(timer); if (req.signal) req.signal.removeEventListener("abort", onAbort); if (req.requestId) this.active.delete(req.requestId); }
  }
  async cancel(requestId: string, _ctx: AdapterContext): Promise<boolean> { const ac = this.active.get(requestId); if (ac) { ac.abort(new Error("cancelled")); return true; } return false; }
  async getUsage(_ctx: AdapterContext): Promise<AdapterUsage | null> { return null; }
  async getQuota(_ctx: AdapterContext): Promise<ProviderQuotaReport | null> { return { state: "UNKNOWN", limits: {}, resetAt: null, detail: "provider quota API not queried; unknown kept UNKNOWN" }; }
}

// ---------------- OpenCode native adapter (existing trusted service authority) ----------------
export function mapOpenCodeRawModels(rawModels: any[], now = Date.now()): DiscoveredModel[] {
  const out: DiscoveredModel[] = [];
  for (const m of rawModels ?? []) {
    const id = String(m?.modelID ?? m?.id ?? "").trim(); if (!id) continue;
    const c0 = Array.isArray(m.cost) ? m.cost[0] : null;
    const pricing: ProviderModelPricing = c0 && (typeof c0.input === "number" || typeof c0.output === "number")
      ? { inputPerMillion: asNumOrNull(c0.input), outputPerMillion: asNumOrNull(c0.output), cacheReadPerMillion: asNumOrNull(c0.cache?.read), source: "discovered" }
      : emptyPricing();
    const caps = m.capabilities ?? {};
    const input = Array.isArray(caps.input) ? caps.input : null; const output = Array.isArray(caps.output) ? caps.output : null;
    out.push({
      actualModelId: id, displayName: String(m.name ?? id), revision: null,
      contextWindow: asNumOrNull(m.limit?.context), maxOutput: asNumOrNull(m.limit?.output),
      reasoning: typeof caps.reasoning === "boolean" ? caps.reasoning : null,
      tools: typeof caps.tools === "boolean" ? caps.tools : null,
      structuredOutput: null,
      streaming: null,
      vision: Array.isArray(input) ? input.includes("image") : null,
      inputModalities: input, outputModalities: output, pricing,
      availability: m.enabled === false || m.status === "disabled" ? "unavailable" : (m.status === "active" ? "available" : "unknown"),
      tags: [m.providerID, m.family, m.status].filter((x) => typeof x === "string"),
      metadata: { opencodeProviderId: m.providerID, variants: Array.isArray(m.variants) ? m.variants.map((v: any) => v.id) : [], discoveredVia: "opencode-native-api" },
    });
  }
  return out;
}

export interface NativeAdapterReceipt { at: number; requestId: string | null; providerId: string; model: string; actualRef: string; sessionId: string | null; workspaceRemoved: boolean; deleted: boolean; ok: boolean; servedModel: string | null; tokensKnown: boolean; tokens: AdapterUsage | null; error: string | null; wallMs: number }
export class OpenCodeNativeAdapter extends BaseProviderAdapter {
  readonly kind = "opencode-native";
  readonly receipts: NativeAdapterReceipt[] = [];
  private sessions: OpenCodeNativeSessionAdapter | null;
  constructor(private readonly opts: { service: OpenCodeService | null; pollIntervalMs?: number; timeoutMs?: number; titlePrefix?: string }) {
    super(); this.sessions = opts.service ? new OpenCodeNativeSessionAdapter({ service: opts.service, pollIntervalMs: opts.pollIntervalMs ?? 300 }) : null;
  }
  capabilities(): AdapterCapabilities { return { discoverModels: true, chatCompletions: true, streaming: false, cancel: false, usage: true, quota: false, health: true, estimateCost: true, toolCalling: false, structuredOutput: false, notes: ["OpenCode native session API; OpenAI tool schema and native token streaming are not bridged (reported unsupported, not faked)"] }; }
  private requireService(): OpenCodeService { if (!this.opts.service) throw new UnsupportedProviderCapabilityError("OpenCode native adapter requires active trusted service registration"); return this.opts.service; }
  async discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]> {
    void ctx; const svc = this.requireService(); const raw = await svc.getModels(10000); return mapOpenCodeRawModels(raw);
  }
  async healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult> { const t0 = Date.now(); try { const models = await this.discoverModels(ctx); return { state: "HEALTHY", detail: `OpenCode service reachable; models=${models.length}`, latencyMs: Date.now() - t0 }; } catch (e: any) { const n = this.normalizeError(e); return { state: n.category === "unavailable" ? "UNAVAILABLE" : "DEGRADED", detail: n.message.slice(0, 180), latencyMs: Date.now() - t0 }; } }
  async getCapabilities(modelId: string, ctx: AdapterContext): Promise<ModelCapabilityNegotiation> {
    const m = ctx.provider.models.find((x) => x.actualModelId === modelId);
    return { modelId, tools: m?.tools ?? null, streaming: m?.streaming ?? null, structuredOutput: m?.structuredOutput ?? null, vision: m?.vision ?? null, reasoning: m?.reasoning ?? null, source: m ? "provider-reported" : "unknown", notes: ["OpenCode registered model capabilities; adapter-level OpenAI tool protocol not bridged"] };
  }
  async execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult> {
    if (!this.sessions) throw new UnsupportedProviderCapabilityError("OpenCode native adapter requires active trusted service registration");
    if (ctx.provider.endpoint) await assertResolvedEndpointSafe(ctx.provider.endpoint, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls }).catch(() => undefined);
    const model = ctx.provider.models.find((x) => x.actualModelId === req.model);
    const ocProvider = typeof model?.metadata?.opencodeProviderId === "string" ? model.metadata.opencodeProviderId : (typeof ctx.provider.metadata?.opencodeProviderId === "string" ? ctx.provider.metadata.opencodeProviderId : "opencode");
    const variant = typeof ctx.provider.metadata?.defaultVariant === "string" ? ctx.provider.metadata.defaultVariant : null;
    const actualRef = `${ocProvider}/${req.model}${variant ? `#${variant}` : ""}`;
    const ws = mkdtempSync(join(tmpdir(), "mr-v19-opencode-"));
    let sessionId: string | null = null; let deleted = false; let receiptOk = false; let receiptServed: string | null = null; let receiptUsage: AdapterUsage | null = null; let receiptTokensKnown = false; let receiptError: string | null = null; let workspaceRemoved = false; const started = Date.now();
    try {
      const created = await this.sessions.createSession({ title: `${this.opts.titlePrefix ?? "mr-v19"}:${req.requestId ?? Date.now()}`, workspace: ws, actualModel: actualRef, metadata: { v19: true, requestId: req.requestId ?? null, model: req.model } });
      sessionId = created.sessionId;
      const prompt = req.messages.map((m) => typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p?.text ?? "").join("") : "").join("\n\n");
      const r = await this.sessions.promptSession(sessionId, prompt, { timeoutMs: ctx.timeoutMs ?? this.opts.timeoutMs ?? 90000, signal: req.signal, metadata: { v19: true, requestId: req.requestId ?? null } });
      if (!r.ok) { receiptError = r.error ?? "native session failed"; throw { status: /timeout/i.test(r.error ?? "") ? 504 : 502, message: r.error ?? "native session failed", code: /cancelled/i.test(r.finishReason ?? "") ? "cancelled" : "native_session_failed" }; }
      const usage: AdapterUsage | null = r.tokensKnown && r.tokens ? { inputTokens: r.tokens.input, outputTokens: r.tokens.output, reasoningTokens: r.tokens.reasoning, cacheReadTokens: r.tokens.cacheRead } : null;
      receiptOk = true; receiptServed = r.servedModels[0] ?? actualRef; receiptUsage = usage; receiptTokensKnown = r.tokensKnown === true;
      return { ok: true, text: r.outputText ?? "", finishReason: r.finishReason ?? "stop", servedModel: receiptServed, usage };
    } catch (e: any) { const n = this.normalizeError(e); receiptError = n.message; throw Object.assign(new Error(n.message), { status: n.status, code: n.code, normalized: n }); }
    finally {
      if (sessionId) { try { deleted = await this.sessions.deleteSession(sessionId); } catch {} if (!deleted) { try { await this.opts.service!.getSession(sessionId, 3000); } catch (e: any) { if (/404|SessionNotFound|not found/i.test(String(e?.message ?? e))) deleted = true; } } }
      try { rmSync(ws, { recursive: true, force: true }); workspaceRemoved = true; } catch {}
      this.receipts.push({ at: started, requestId: req.requestId ?? null, providerId: ctx.provider.id, model: req.model, actualRef, sessionId, workspaceRemoved, deleted, ok: receiptOk && deleted, servedModel: receiptServed, tokensKnown: receiptTokensKnown, tokens: receiptUsage, error: receiptError, wallMs: Date.now() - started });
      if (this.receipts.length > 500) this.receipts.splice(0, this.receipts.length - 500);
    }
  }
}

// ---------------- Anthropic / Gemini thin adapters (official API shapes; real calls require authorization) ----------------
export class AnthropicAdapter extends BaseProviderAdapter {
  readonly kind = "anthropic";
  constructor(private readonly opts: { fetchImpl?: typeof fetch; apiVersion?: string } = {}) { super(); }
  capabilities(): AdapterCapabilities { return { discoverModels: true, chatCompletions: true, streaming: false, cancel: false, usage: true, quota: false, health: true, estimateCost: true, toolCalling: true, structuredOutput: null, notes: ["Anthropic Messages API; native streaming not implemented (reported unsupported)"] }; }
  private headers(ctx: AdapterContext): Record<string, string> { const h: Record<string, string> = { "Content-Type": "application/json", "anthropic-version": this.opts.apiVersion ?? "2023-06-01", ...safeHeaders(ctx.provider.metadata?.headers) }; if (ctx.secret) h["x-api-key"] = ctx.secret; return h; }
  private base(ctx: AdapterContext): string { const base = String(ctx.provider.endpoint ?? "https://api.anthropic.com").replace(/\/+$/, ""); return /\/v1$/.test(base) ? base : `${base}/v1`; }
  async discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]> {
    const url = `${this.base(ctx)}/models`; await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const { json } = await safeFetchJson(url, { method: "GET", headers: this.headers(ctx) }, { ...ctx, fetchImpl: this.opts.fetchImpl ?? ctx.fetchImpl });
    const arr = Array.isArray(json?.data) ? json.data : [];
    return arr.map((m: any) => ({ actualModelId: String(m.id), displayName: String(m.display_name ?? m.id), revision: typeof m.version === "string" ? m.version : null, contextWindow: asNumOrNull(m.context_window ?? m.max_input_tokens), maxOutput: asNumOrNull(m.max_tokens ?? m.max_output_tokens), reasoning: /thinking/i.test(JSON.stringify(m.capabilities ?? "")) ? true : null, tools: null, structuredOutput: null, streaming: null, vision: null, inputModalities: null, outputModalities: null, pricing: emptyPricing(), availability: "available", tags: ["anthropic"] }));
  }
  async healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult> { const t0 = Date.now(); try { const m = await this.discoverModels(ctx); return { state: "HEALTHY", detail: `models reachable; count=${m.length}`, latencyMs: Date.now() - t0 }; } catch (e: any) { const n = this.normalizeError(e); return { state: n.category === "auth" ? "AUTH_REQUIRED" : "UNAVAILABLE", detail: n.message.slice(0, 180), latencyMs: Date.now() - t0 }; } }
  async execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult> {
    const url = `${this.base(ctx)}/messages`; await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const sys = req.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const msgs = req.messages.filter((m) => m.role !== "system" && m.role !== "developer").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }));
    const body: any = { model: req.model, max_tokens: req.max_tokens ?? 1024, messages: msgs, ...(sys ? { system: sys } : {}) };
    if (req.tools?.length) body.tools = (req.tools as any[]).map((t: any) => ({ name: t.function?.name ?? t.name, description: t.function?.description ?? t.description, input_schema: t.function?.parameters ?? t.input_schema ?? { type: "object" } }));
    const { json } = await safeFetchJson(url, { method: "POST", headers: this.headers(ctx), body: JSON.stringify(body) }, { ...ctx, fetchImpl: this.opts.fetchImpl ?? ctx.fetchImpl });
    const blocks = Array.isArray(json?.content) ? json.content : [];
    const text = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text ?? "").join("");
    const toolCalls = blocks.filter((b: any) => b.type === "tool_use").map((b: any) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
    const usage: AdapterUsage | null = json?.usage ? { inputTokens: asNumOrNull(json.usage.input_tokens) ?? undefined, outputTokens: asNumOrNull(json.usage.output_tokens) ?? undefined } : null;
    return { ok: true, text, ...(toolCalls.length ? { toolCalls } : {}), finishReason: json?.stop_reason ?? null, servedModel: json?.model ?? req.model, usage: usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined) ? usage : null };
  }
}

export class GeminiAdapter extends BaseProviderAdapter {
  readonly kind = "google-gemini";
  constructor(private readonly opts: { fetchImpl?: typeof fetch } = {}) { super(); }
  capabilities(): AdapterCapabilities { return { discoverModels: true, chatCompletions: true, streaming: false, cancel: false, usage: true, quota: false, health: true, estimateCost: true, toolCalling: true, structuredOutput: null, notes: ["Gemini generateContent API; streaming not implemented"] }; }
  private headers(ctx: AdapterContext): Record<string, string> { const h: Record<string, string> = { "Content-Type": "application/json", ...safeHeaders(ctx.provider.metadata?.headers) }; if (ctx.secret) h["x-goog-api-key"] = ctx.secret; return h; }
  async discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]> {
    const base = String(ctx.provider.endpoint ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const url = `${base}/models`; await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const { json } = await safeFetchJson(url, { method: "GET", headers: this.headers(ctx) }, { ...ctx, fetchImpl: this.opts.fetchImpl ?? ctx.fetchImpl });
    return (Array.isArray(json?.models) ? json.models : []).map((m: any) => { const id = String(m.name ?? "").replace(/^models\//, ""); const methods: string[] = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []; return { actualModelId: id, displayName: String(m.displayName ?? id), revision: typeof m.version === "string" ? m.version : null, contextWindow: asNumOrNull(m.inputTokenLimit), maxOutput: asNumOrNull(m.outputTokenLimit), reasoning: null, tools: null, structuredOutput: null, streaming: methods.some((x) => /stream/i.test(x)) ? true : null, vision: Array.isArray(m.supportedModalities) ? m.supportedModalities.includes("image") : null, inputModalities: null, outputModalities: null, pricing: emptyPricing(), availability: methods.includes("generateContent") ? "available" : "unknown", tags: ["gemini"] }; });
  }
  async healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult> { const t0 = Date.now(); try { const m = await this.discoverModels(ctx); return { state: "HEALTHY", detail: `models reachable; count=${m.length}`, latencyMs: Date.now() - t0 }; } catch (e: any) { const n = this.normalizeError(e); return { state: n.category === "auth" ? "AUTH_REQUIRED" : "UNAVAILABLE", detail: n.message.slice(0, 180), latencyMs: Date.now() - t0 }; } }
  async execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult> {
    const base = String(ctx.provider.endpoint ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const url = `${base}/models/${encodeURIComponent(req.model)}:generateContent`; await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const contents = req.messages.filter((m) => m.role !== "system" && m.role !== "developer").map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }] }));
    const sys = req.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const body: any = { contents, ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}) };
    if (req.max_tokens !== undefined || req.temperature !== undefined) body.generationConfig = { ...(req.max_tokens !== undefined ? { maxOutputTokens: req.max_tokens } : {}), ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) };
    const { json, quotaHeaders } = await safeFetchJson(url, { method: "POST", headers: this.headers(ctx), body: JSON.stringify(body) }, { ...ctx, fetchImpl: this.opts.fetchImpl ?? ctx.fetchImpl });
    const cand = Array.isArray(json?.candidates) ? json.candidates[0] : undefined;
    const text = Array.isArray(cand?.content?.parts) ? cand.content.parts.map((p: any) => typeof p?.text === "string" ? p.text : "").join("") : "";
    const meta = json?.usageMetadata; const usage: AdapterUsage | null = meta ? { inputTokens: asNumOrNull(meta.promptTokenCount) ?? undefined, outputTokens: asNumOrNull(meta.candidatesTokenCount) ?? undefined, totalTokens: asNumOrNull(meta.totalTokenCount) ?? undefined, reasoningTokens: asNumOrNull(meta.thoughtsTokenCount) ?? undefined } : null;
    return { ok: true, text, finishReason: cand?.finishReason ?? null, servedModel: json?.modelVersion ?? req.model, usage: usage && Object.values(usage).some((v) => v !== undefined) ? usage : null, ...(Object.keys(quotaHeaders).length ? { quotaHeaders } : {}) };
  }
}

/** Custom adapter factory hook: users can register adapters without rewriting router, as long as contract is implemented. */
export function validateAdapterContract(adapter: any, kind: string): UniversalProviderAdapter {
  if (!adapter || typeof adapter !== "object") throw new UnsupportedProviderCapabilityError("custom adapter must be an object");
  for (const fn of ["capabilities", "discoverModels", "getCapabilities", "healthCheck", "execute", "normalizeError"]) if (typeof adapter[fn] !== "function") throw new UnsupportedProviderCapabilityError(`custom adapter '${kind}' missing required method ${fn}`);
  return adapter as UniversalProviderAdapter;
}

export async function ensureAdapterSupports(adapter: UniversalProviderAdapter, ctx: AdapterContext, method: "discoverModels" | "execute" | "healthCheck" | "stream" | "cancel" | "getUsage" | "getQuota" | "estimateCost"): Promise<void> {
  const caps = await adapter.capabilities(ctx);
  const ok = method === "discoverModels" ? caps.discoverModels && typeof adapter.discoverModels === "function"
    : method === "execute" ? caps.chatCompletions
    : method === "healthCheck" ? caps.health
    : method === "stream" ? caps.streaming && typeof (adapter as any).stream === "function"
    : method === "cancel" ? caps.cancel && typeof adapter.cancel === "function"
    : method === "getUsage" ? caps.usage && typeof adapter.getUsage === "function"
    : method === "getQuota" ? caps.quota && typeof adapter.getQuota === "function"
    : caps.estimateCost && typeof adapter.estimateCost === "function";
  if (!ok) throw new UnsupportedProviderCapabilityError(`adapter ${adapter.kind} does not support capability '${method}' for provider ${ctx.provider.id}`);
}
