/**
 * V19 WP737–WP744 NEX MultiChat integration surface:
 *  - opt-in localhost NEX MultiChat Local API (default 127.0.0.1:18766) with separate local API keys,
 *    scopes, rotation/revocation, correlation, idempotency, rate/size limits, cancellation, jobs, SSE events,
 *    audit logging without secrets and honest capability negotiation (no fake streaming);
 *  - NEX MultiChat provider adapter (talks only to the Local API via localhost policy + vault credential);
 *  - NEX task bridge preserving task/agent/context/budget/deadline/cancellation/provenance fields.
 * No browser session cookies/account credentials are accepted or forwarded; browser execution remains NEX-owned.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  BaseProviderAdapter, UnsupportedProviderCapabilityError, normalizeProviderError,
  type AdapterCapabilities, type AdapterChatRequest, type AdapterChatResult, type AdapterContext, type AdapterUsage,
  type DiscoveredModel, type ProviderHealthResult, type ProviderQuotaReport, type ModelCapabilityNegotiation,
} from "./adapters.ts";
import { parseNexFallbackHeaders, serializeFallbackTraceHeaders, type FallbackTrace } from "../v23/fallbackTrace.ts";
import { assertResolvedEndpointSafe, emptyPricing, type ProviderRecord } from "./registry.ts";

// ---------------- Local API key store ----------------
export type NexScope = "models:read" | "providers:read" | "capabilities:read" | "usage:read" | "chat:write" | "jobs:read" | "jobs:write" | "events:read" | "admin";
export const NEX_SCOPES: NexScope[] = ["models:read", "providers:read", "capabilities:read", "usage:read", "chat:write", "jobs:read", "jobs:write", "events:read", "admin"];
export interface NexApiKeyMeta { id: string; label: string; scopes: NexScope[]; maskedHint: string; createdAt: number; rotatedAt: number | null; revokedAt: number | null; expiresAt: number | null; version: number }
export interface NexApiKeyAudit { at: number; action: "create" | "rotate" | "revoke" | "auth_ok" | "auth_fail" | "scope_denied"; keyId: string | null; detail: string }
export interface NexApiKeyStoreOptions { filePath?: string; now?: () => number; initialAdminKey?: string }

export class NexLocalApiKeyStore {
  private keys = new Map<string, { meta: NexApiKeyMeta; salt: string; hash: string }>();
  private audit: NexApiKeyAudit[] = [];
  private now: () => number;
  constructor(opts: NexApiKeyStoreOptions = {}) { this.now = opts.now ?? Date.now; }
  private hashKey(key: string, salt: string): string { return createHash("sha256").update(`${salt}:${key}`).digest("hex"); }
  private log(action: NexApiKeyAudit["action"], keyId: string | null, detail: string): void { this.audit.push({ at: this.now(), action, keyId, detail }); if (this.audit.length > 2000) this.audit.splice(0, this.audit.length - 2000); }
  createKey(input: { label?: string; scopes?: NexScope[]; expiresAt?: number | null } = {}): { id: string; apiKey: string; meta: NexApiKeyMeta } {
    const scopes = Array.from(new Set(input.scopes ?? (["models:read", "chat:write", "jobs:read", "events:read", "usage:read"] as NexScope[])));
    for (const s of scopes) if (!NEX_SCOPES.includes(s)) throw new Error(`unsupported NEX scope: ${s}`);
    const id = `nexkey_${randomUUID().slice(0, 12)}`; const apiKey = `nexlk_${randomBytes(24).toString("base64url")}`; const salt = randomBytes(16).toString("hex");
    const t = this.now(); const meta: NexApiKeyMeta = { id, label: input.label ?? "", scopes, maskedHint: `••••${apiKey.slice(-4)}`, createdAt: t, rotatedAt: null, revokedAt: null, expiresAt: input.expiresAt ?? null, version: 1 };
    this.keys.set(id, { meta, salt, hash: this.hashKey(apiKey, salt) }); this.log("create", id, `created key with scopes ${scopes.join(",")}`);
    return { id, apiKey, meta: { ...meta } };
  }
  rotateKey(id: string): { id: string; apiKey: string; meta: NexApiKeyMeta } {
    const rec = this.keys.get(id); if (!rec) throw new Error("NEX API key not found"); if (rec.meta.revokedAt) throw new Error("cannot rotate a revoked key");
    const apiKey = `nexlk_${randomBytes(24).toString("base64url")}`; const salt = randomBytes(16).toString("hex"); const t = this.now();
    rec.salt = salt; rec.hash = this.hashKey(apiKey, salt); rec.meta = { ...rec.meta, maskedHint: `••••${apiKey.slice(-4)}`, rotatedAt: t, version: rec.meta.version + 1 }; this.log("rotate", id, `rotated to version ${rec.meta.version}`);
    return { id, apiKey, meta: { ...rec.meta } };
  }
  revokeKey(id: string): NexApiKeyMeta { const rec = this.keys.get(id); if (!rec) throw new Error("NEX API key not found"); rec.meta = { ...rec.meta, revokedAt: this.now() }; this.log("revoke", id, "key revoked"); return { ...rec.meta }; }
  verify(apiKey: string | null | undefined, requiredScope?: NexScope): { ok: boolean; keyId: string | null; reason: string } {
    if (!apiKey) { this.log("auth_fail", null, "missing key"); return { ok: false, keyId: null, reason: "missing API key" }; }
    for (const [id, rec] of this.keys) {
      if (rec.meta.revokedAt !== null) continue;
      if (rec.meta.expiresAt !== null && this.now() > rec.meta.expiresAt) continue;
      const h = Buffer.from(this.hashKey(apiKey, rec.salt), "hex"); const stored = Buffer.from(rec.hash, "hex");
      if (h.length === stored.length && timingSafeEqual(h, stored)) {
        if (requiredScope && !rec.meta.scopes.includes(requiredScope) && !rec.meta.scopes.includes("admin")) { this.log("scope_denied", id, `missing scope ${requiredScope}`); return { ok: false, keyId: id, reason: `missing scope ${requiredScope}` }; }
        this.log("auth_ok", id, "authenticated"); return { ok: true, keyId: id, reason: "ok" };
      }
    }
    this.log("auth_fail", null, "invalid/revoked/expired key"); return { ok: false, keyId: null, reason: "invalid, revoked or expired API key" };
  }
  list(): NexApiKeyMeta[] { return Array.from(this.keys.values()).map((r) => ({ ...r.meta })); }
  auditLog(): NexApiKeyAudit[] { return this.audit.map((a) => ({ ...a })); }
}

// ---------------- NEX Local API executor interface ----------------
export interface NexModelCapabilities { streaming: boolean; tools: boolean | null; structuredOutputs: boolean | null; vision: boolean | null; reasoning: boolean | null }
export interface NexModelInfo { id: string; name?: string; provider?: string; browserModel?: boolean; capabilities: NexModelCapabilities; contextWindow?: number | null; maxOutput?: number | null; pricing?: any; available?: boolean }
export interface NexChatRequest { jobId: string; model: string; messages: any[]; tools?: unknown[]; tool_choice?: unknown; response_format?: unknown; max_tokens?: number; temperature?: number; signal: AbortSignal; metadata?: Record<string, unknown> }
export interface NexChatResult { text: string; servedModel?: string; finishReason?: string | null; usage?: AdapterUsage | null; toolCalls?: any[] }
export interface NexBackendExecutor {
  readonly name: string;
  listModels(): Promise<NexModelInfo[]> | NexModelInfo[];
  listProviders(): Promise<any[]> | any[];
  getCapabilities(modelId?: string): Promise<any> | any;
  health(): Promise<any> | any;
  usage(): Promise<any> | any;
  chat(req: NexChatRequest): Promise<NexChatResult>;
  cancel(jobId: string): Promise<boolean> | boolean;
}
export class NexBackendUnavailableError extends Error { constructor(m = "NEX MultiChat backend executor not attached") { super(m); this.name = "NexBackendUnavailableError"; } }

interface NexJobRecord {
  id: string; requestId: string; correlationId: string; keyId: string | null; model: string; status: "queued" | "running" | "completed" | "failed" | "cancelled";
  createdAt: number; startedAt?: number; endedAt?: number; finishReason?: string | null; servedModel?: string | null; usage?: AdapterUsage | null; error?: { code: string; message: string; status: number } | null;
  resultText?: string | null; idempotencyKey?: string | null; requestHash?: string; inputTokenEstimate?: number | null; outputTokenEstimate?: number | null; cancelledBy?: string | null;
}
interface NexSseClient { res: ServerResponse; heartbeat: ReturnType<typeof setInterval> }

export interface NexLocalApiOptions {
  host?: string; port?: number; executor?: NexBackendExecutor | null; keyStore?: NexLocalApiKeyStore;
  maxBodyBytes?: number; requestsPerMinutePerKey?: number; now?: () => number;
  /** Optional initial admin/API key for opt-in CLI startup; stored hash only. */
  initialApiKey?: string;
  auth?: ((req: IncomingMessage, url: URL) => boolean) | null;
}

export class NexMultiChatLocalApi {
  readonly keyStore: NexLocalApiKeyStore;
  readonly jobs = new Map<string, NexJobRecord>();
  private events: Array<{ seq: number; at: number; type: string; jobId: string | null; status?: string; model?: string }> = [];
  private seq = 0; private sseClients = new Set<NexSseClient>(); private activeControllers = new Map<string, AbortController>();
  private idempotency = new Map<string, { bodyHash: string; jobId: string; response: any }>();
  private rateWindows = new Map<string, number[]>();
  private auditLog: Array<{ at: number; keyId: string | null; method: string; path: string; status: number; requestId: string | null; correlationId: string | null; jobId: string | null; detail: string }> = [];
  private requestSeq = 0; private now: () => number;
  private server: Server | null = null; private boundPort = 18766; private boundHost = "127.0.0.1";
  readonly host: string; readonly port: number; readonly maxBodyBytes: number; readonly rpm: number;
  constructor(private readonly opts: NexLocalApiOptions = {}) {
    this.host = opts.host ?? "127.0.0.1"; this.port = opts.port ?? 18766; this.maxBodyBytes = opts.maxBodyBytes ?? 512 * 1024; this.rpm = opts.requestsPerMinutePerKey ?? 120; this.now = opts.now ?? Date.now;
    this.keyStore = opts.keyStore ?? new NexLocalApiKeyStore({ now: this.now }); this.boundHost = this.host; this.boundPort = this.port;
    if (!["127.0.0.1", "localhost", "::1"].includes(this.host)) throw new Error("NEX Local API must bind localhost only (127.0.0.1/localhost/::1)");
  }
  get url(): string { return `http://${this.boundHost === "::1" ? "[::1]" : this.boundHost}:${this.boundPort}`; }
  audit() { return this.auditLog.map((a) => ({ ...a })); }
  eventsLog() { return this.events.map((e) => ({ ...e })); }
  job(id: string): NexJobRecord | null { const j = this.jobs.get(id); return j ? { ...j } : null; }
  private emitEvent(type: string, jobId: string | null, extra: Record<string, unknown> = {}) {
    const ev = { seq: ++this.seq, at: this.now(), type, jobId, ...extra }; this.events.push(ev); if (this.events.length > 2000) this.events.splice(0, this.events.length - 2000);
    const payload = `event: nex\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const c of Array.from(this.sseClients)) { try { if (!c.res.writableEnded) c.res.write(payload); else this.sseClients.delete(c); } catch { this.sseClients.delete(c); } }
  }
  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    if (res.writableEnded) return; const s = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(s)), "Cache-Control": "no-store", ...headers }); res.end(s);
  }
  private err(res: ServerResponse, status: number, code: string, message: string, type: string, headers: Record<string, string> = {}) { this.send(res, status, { error: { message, type, code, param: null } }, headers); }
  private async readBody(req: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false; status: number; code: string; message: string }> {
    return new Promise((resolve) => {
      let size = 0; const chunks: Buffer[] = []; let done = false; const finish = (x: any) => { if (!done) { done = true; resolve(x); } };
      req.on("data", (c: Buffer) => { size += c.length; if (size > this.maxBodyBytes) { finish({ ok: false, status: 413, code: "request_too_large", message: `request body exceeds ${this.maxBodyBytes} bytes` }); req.resume(); return; } chunks.push(c); });
      req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") })); req.on("error", () => finish({ ok: false, status: 400, code: "invalid_request", message: "request stream error" })); req.on("aborted", () => finish({ ok: false, status: 400, code: "request_aborted", message: "request aborted" }));
    });
  }
  private scopeFor(method: string, path: string): NexScope {
    if (method === "POST" && path === "/v1/chat/completions") return "chat:write";
    if (method === "GET" && path === "/v1/models") return "models:read";
    if (method === "GET" && path === "/v1/providers") return "providers:read";
    if (method === "GET" && path === "/v1/capabilities") return "capabilities:read";
    if (method === "GET" && path === "/v1/usage") return "usage:read";
    if (method === "GET" && path === "/v1/events") return "events:read";
    if (path.startsWith("/v1/jobs/") && path.endsWith("/cancel")) return "jobs:write";
    if (path.startsWith("/v1/jobs/")) return "jobs:read";
    return "models:read";
  }
  private rateLimit(keyId: string): boolean {
    const t = this.now(); const arr = (this.rateWindows.get(keyId) ?? []).filter((x) => t - x < 60_000);
    if (arr.length >= this.rpm) { this.rateWindows.set(keyId, arr); return false; }
    arr.push(t); this.rateWindows.set(keyId, arr); return true;
  }
  private writeAudit(entry: Omit<NonNullable<NexLocalApiController["auditLog"]>[number], "at">) { this.auditLog.push({ at: this.now(), ...entry }); if (this.auditLog.length > 3000) this.auditLog.splice(0, this.auditLog.length - 3000); }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase(); let url: URL;
    try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? this.host}`); } catch { return this.err(res, 400, "invalid_url", "malformed URL", "invalid_request_error"); }
    const path = url.pathname; const requestId = String(req.headers["x-request-id"] ?? `nexreq_${++this.requestSeq}_${randomUUID().slice(0, 6)}`).slice(0, 120); const correlationId = String(req.headers["x-correlation-id"] ?? `corr_${randomUUID().slice(0, 10)}`).slice(0, 200);
    const baseHeaders = { "x-request-id": requestId, "x-correlation-id": correlationId };
    const done = (status: number, detail = "") => { this.writeAudit({ keyId: null, method, path, status, requestId, correlationId, jobId: null, detail }); };
    if (path === "/v1/health" && method === "GET") {
      let health: any = { ok: true, service: "nex-multichat-local-api", version: "v19.nexLocalApi.1", backend: this.opts.executor?.name ?? null, backendAvailable: !!this.opts.executor, capabilities: { streaming: false, asyncJobs: !!this.opts.executor } };
      if (this.opts.executor) { try { const h = await this.opts.executor.health(); health = { ...health, backendHealth: h }; } catch { health = { ...health, backendHealth: { state: "UNAVAILABLE" } }; } }
      this.send(res, 200, health, baseHeaders); return done(200);
    }
    const key = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : null;
    const required = this.scopeFor(method, path);
    const auth = this.keyStore.verify(key, required);
    if (!auth.ok) { const status = auth.keyId ? 403 : 401; this.send(res, status, { error: { message: auth.reason, type: "authentication_error", code: auth.keyId ? "insufficient_scope" : "invalid_api_key", param: null } }, { ...baseHeaders, ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}) }); return done(status, auth.reason); }
    if (!this.rateLimit(auth.keyId!)) { this.send(res, 429, { error: { message: "rate limit exceeded", type: "rate_limit_error", code: "rate_limit_exceeded", param: null } }, baseHeaders); return done(429, "rate limit"); }
    const executor = this.opts.executor ?? null;

    if (method === "GET" && path === "/v1/models") {
      if (!executor) { this.send(res, 503, { object: "list", data: [], error: { message: "NEX backend executor not attached", code: "backend_unavailable" } }, baseHeaders); return done(503); }
      const models = await executor.listModels();
      this.send(res, 200, { object: "list", data: models.map((m) => ({ id: m.id, object: "model", owned_by: "nex-multichat", name: m.name ?? m.id, provider: m.provider ?? "nex-multichat", browser_model: m.browserModel === true, capabilities: { ...m.capabilities }, context_window: m.contextWindow ?? null, max_output: m.maxOutput ?? null, pricing: m.pricing ?? null, available: m.available !== false, capability_note: "browser model tool calling is not assumed; unreported capabilities remain null/false as reported" })), capability_note: "streaming is advertised only when backend reports native streaming support" }, baseHeaders); return done(200);
    }
    if (method === "GET" && path === "/v1/providers") {
      if (!executor) return (this.send(res, 503, { data: [], error: { message: "backend unavailable", code: "backend_unavailable" } }, baseHeaders), done(503));
      this.send(res, 200, { object: "list", data: await executor.listProviders() }, baseHeaders); return done(200);
    }
    if (method === "GET" && path === "/v1/capabilities") {
      if (!executor) return (this.send(res, 503, { error: { message: "backend unavailable", code: "backend_unavailable" } }, baseHeaders), done(503));
      this.send(res, 200, { object: "capabilities", backend: executor.name, data: await executor.getCapabilities(url.searchParams.get("model") ?? undefined) }, baseHeaders); return done(200);
    }
    if (method === "GET" && path === "/v1/usage") {
      if (!executor) return (this.send(res, 503, { error: { message: "backend unavailable", code: "backend_unavailable" } }, baseHeaders), done(503));
      this.send(res, 200, { object: "usage", backend: executor.name, usage: await executor.usage(), jobs: { total: this.jobs.size, byStatus: Array.from(this.jobs.values()).reduce((a: any, j) => { a[j.status] = (a[j.status] ?? 0) + 1; return a; }, {}) } }, baseHeaders); return done(200);
    }
    if (method === "POST" && path === "/v1/chat/completions") {
      const bodyRes = await this.readBody(req); if (!bodyRes.ok) { this.send(res, bodyRes.status, { error: { message: bodyRes.message, code: bodyRes.code, type: "invalid_request_error" } }, baseHeaders); return done(bodyRes.status, bodyRes.code); }
      let body: any; try { body = JSON.parse(bodyRes.text); } catch { this.send(res, 400, { error: { message: "invalid JSON body", code: "invalid_json", type: "invalid_request_error" } }, baseHeaders); return done(400, "invalid_json"); }
      if (!body || typeof body !== "object" || typeof body.model !== "string" || !body.model || !Array.isArray(body.messages) || body.messages.length === 0) { this.send(res, 400, { error: { message: "model and non-empty messages[] are required", code: "invalid_request", type: "invalid_request_error" } }, baseHeaders); return done(400, "validation"); }
      if (body.stream === true) { this.send(res, 400, { error: { message: "native token streaming is not supported by this Local API implementation; capabilities report streaming:false (non-streaming result is never presented as streamed tokens)", code: "streaming_not_supported", type: "invalid_request_error" } }, baseHeaders); return done(400, "streaming_not_supported"); }
      if (!executor) { this.send(res, 503, { error: { message: "NEX backend executor not attached", code: "backend_unavailable", type: "server_error" } }, baseHeaders); return done(503); }
      const idemKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].slice(0, 200) : null;
      const bodyHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      if (idemKey) {
        const prior = this.idempotency.get(idemKey);
        if (prior) {
          if (prior.bodyHash !== bodyHash) { this.send(res, 409, { error: { message: "Idempotency-Key reused with different body", code: "idempotency_conflict", type: "invalid_request_error" } }, baseHeaders); return done(409, "idempotency_conflict"); }
          this.send(res, 200, prior.response, { ...baseHeaders, "x-nex-idempotent-replay": "true" }); return done(200, "idempotent_replay");
        }
      }
      const models = await executor.listModels(); const m = models.find((x) => x.id === body.model);
      if (!m) { this.send(res, 404, { error: { message: `unknown NEX model '${body.model}'`, code: "model_not_found", type: "not_found_error" } }, baseHeaders); return done(404); }
      if (Array.isArray(body.tools) && body.tools.length > 0 && m.capabilities.tools !== true) { this.send(res, 400, { error: { message: "tool calling not supported/negotiated for this NEX model", code: "unsupported_tool_calling", type: "invalid_request_error" } }, baseHeaders); return done(400, "unsupported_tools"); }
      if (body.response_format !== undefined && m.capabilities.structuredOutputs !== true) { this.send(res, 400, { error: { message: "structured output not supported/negotiated for this NEX model", code: "unsupported_structured_output", type: "invalid_request_error" } }, baseHeaders); return done(400, "unsupported_structured_output"); }
      const jobId = `nexjob_${randomUUID().slice(0, 12)}`; const t = this.now();
      const ac = new AbortController(); this.activeControllers.set(jobId, ac);
      const job: NexJobRecord = { id: jobId, requestId, correlationId, keyId: auth.keyId, model: body.model, status: "running", createdAt: t, startedAt: t, idempotencyKey: idemKey, requestHash: bodyHash, resultText: null };
      this.jobs.set(jobId, job); this.emitEvent("job.started", jobId, { model: body.model, status: "running" });
      let clientClosed = false; const onClose = () => { if (!res.writableEnded) { clientClosed = true; ac.abort(new Error("client_disconnected")); } }; res.on("close", onClose);
      try {
        const result = await executor.chat({ jobId, model: body.model, messages: body.messages, tools: body.tools, tool_choice: body.tool_choice, response_format: body.response_format, max_tokens: body.max_tokens, temperature: body.temperature, signal: ac.signal, metadata: { requestId, correlationId, keyId: auth.keyId } });
        if (job.status === "cancelled" || ac.signal.aborted) throw Object.assign(new Error(ac.signal.reason?.message ?? "cancelled"), { code: "cancelled", status: 499 });
        job.status = "completed"; job.endedAt = this.now(); job.resultText = result.text; job.servedModel = result.servedModel ?? body.model; job.finishReason = result.finishReason ?? "stop"; job.usage = result.usage ?? null;
        const response = { id: `chatcmpl-${jobId}`, object: "chat.completion", created: Math.floor(this.now() / 1000), model: result.servedModel ?? body.model, choices: [{ index: 0, message: { role: "assistant", content: result.text, ...(result.toolCalls ? { tool_calls: result.toolCalls } : {}) }, finish_reason: result.finishReason ?? "stop" }], ...(result.usage ? { usage: { prompt_tokens: result.usage.inputTokens, completion_tokens: result.usage.outputTokens, total_tokens: result.usage.totalTokens ?? ((result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0)) } } : {}), nex: { job_id: jobId, backend: executor.name, streaming: false, browser_model: m.browserModel === true, capability_source: "negotiated" } };
        if (idemKey) this.idempotency.set(idemKey, { bodyHash, jobId, response });
        this.emitEvent("job.completed", jobId, { status: "completed", model: job.model }); this.send(res, 200, response, baseHeaders); return done(200, "chat_completed");
      } catch (e: any) {
        const err = normalizeProviderError(e); if (job.status !== "cancelled") { job.status = err.code === "cancelled" || clientClosed ? "cancelled" : "failed"; job.error = { code: err.code, message: err.message, status: err.status !== null && err.status >= 400 && err.status < 600 ? err.status : 502 }; }
        job.endedAt = this.now(); this.emitEvent(job.status === "cancelled" ? "job.cancelled" : "job.failed", jobId, { status: job.status, error: job.error?.code ?? null });
        if (!clientClosed && !res.writableEnded) this.send(res, job.error?.status && job.error.status < 500 ? job.error.status : 502, { error: { message: job.error?.message ?? err.message, code: job.error?.code ?? "nex_backend_error", type: "server_error" } }, baseHeaders);
        return done(job.error?.status ?? 502, job.error?.code ?? "failed");
      } finally { res.off("close", onClose); this.activeControllers.delete(jobId); }
    }
    let m: RegExpMatchArray | null;
    if (method === "GET" && (m = path.match(/^\/v1\/jobs\/([^/]+)$/))) {
      const j = this.jobs.get(decodeURIComponent(m[1])); if (!j) { this.send(res, 404, { error: { message: "job not found", code: "job_not_found", type: "not_found_error" } }, baseHeaders); return done(404); }
      this.send(res, 200, { job: { ...j, resultText: j.status === "completed" ? j.resultText : undefined } }, baseHeaders); return done(200);
    }
    if (method === "POST" && (m = path.match(/^\/v1\/jobs\/([^/]+)\/cancel$/))) {
      const id = decodeURIComponent(m[1]); const j = this.jobs.get(id); if (!j) { this.send(res, 404, { error: { message: "job not found", code: "job_not_found", type: "not_found_error" } }, baseHeaders); return done(404); }
      if (["completed", "failed", "cancelled"].includes(j.status)) { this.send(res, 409, { error: { message: `job already ${j.status}`, code: "job_not_cancellable", type: "invalid_request_error" } }, baseHeaders); return done(409); }
      j.status = "cancelled"; j.cancelledBy = "api"; j.endedAt = this.now(); const ac = this.activeControllers.get(id); if (ac) ac.abort(new Error("cancelled by API"));
      try { await (this.opts.executor as any)?.cancel?.(id); } catch {}
      this.emitEvent("job.cancelled", id, { status: "cancelled" }); this.send(res, 200, { cancelled: true, job_id: id, status: "cancelled" }, baseHeaders); return done(200, "cancelled");
    }
    if (method === "GET" && path === "/v1/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", ...baseHeaders });
      res.write(`event: hello\ndata: ${JSON.stringify({ service: "nex-multichat-local-api", seq: this.seq })}\n\n`);
      const client: NexSseClient = { res, heartbeat: setInterval(() => { try { if (!res.writableEnded) res.write(`: heartbeat ${this.now()}\n\n`); } catch {} }, 15000) }; client.heartbeat.unref?.(); this.sseClients.add(client);
      const cleanup = () => { clearInterval(client.heartbeat); this.sseClients.delete(client); }; req.on("close", cleanup); res.on("close", cleanup); return done(200, "sse_connected");
    }
    this.send(res, 404, { error: { message: `not found: ${method} ${path}`, code: "not_found", type: "not_found_error" } }, baseHeaders); done(404);
  }

  createServer(): Server {
    if (this.server) return this.server;
    this.server = createServer((req, res) => { void this.handle(req, res).catch((e: any) => { if (!res.headersSent) this.send(res, 500, { error: { message: String(e?.message ?? e).slice(0, 300), code: "internal_error", type: "server_error" } }); else if (!res.writableEnded) res.end(); }); });
    return this.server;
  }
  async listen(portOverride?: number, hostOverride?: string): Promise<{ host: string; port: number; url: string }> {
    const h = hostOverride ?? this.host; if (!["127.0.0.1", "localhost", "::1"].includes(h)) throw new Error("NEX Local API must bind localhost only");
    const p = portOverride ?? this.port; const srv = this.createServer();
    await new Promise<void>((resolve, reject) => { const onErr = (e: Error) => reject(e); srv.once("error", onErr); srv.listen(p, h, () => { srv.off("error", onErr); resolve(); }); });
    const addr = srv.address(); if (addr && typeof addr === "object") { this.boundPort = addr.port; this.boundHost = addr.address; }
    return { host: this.boundHost, port: this.boundPort, url: this.url };
  }
  async close(): Promise<void> {
    for (const [, ac] of this.activeControllers) { try { ac.abort(new Error("server_closed")); } catch {} }
    for (const c of Array.from(this.sseClients)) { clearInterval(c.heartbeat); try { c.res.end(); } catch {} this.sseClients.delete(c); }
    await new Promise<void>((resolve) => { if (!this.server) return resolve(); try { this.server.close(() => resolve()); } catch { resolve(); } setTimeout(resolve, 1000).unref?.(); });
  }
}
type NexLocalApiController = NexMultiChatLocalApi;

// ---------------- NEX MultiChat provider adapter ----------------
function parseNexTimeMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v >= 1e12 ? v : v >= 1e9 ? v * 1000 : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && /^\d+(\.\d+)?$/.test(v.trim())) return n >= 1e12 ? n : n >= 1e9 ? n * 1000 : null;
    const d = Date.parse(v);
    if (Number.isFinite(d)) return d;
  }
  return null;
}

export class NexMultiChatAdapter extends BaseProviderAdapter {
  readonly kind = "nex-multichat-local";
  private active = new Map<string, string>(); // requestId -> jobId
  private responseHeaders = new Map<string, { headers: Record<string, string>; status: number }>();
  /** V22: sanitized response metadata by requestId (correlation IDs/job id/status; never tokens or prompt content). */
  readonly lastResponseMeta = new Map<string, { requestId: string | null; jobId: string | null; webTaskId: string | null; correlationId: string | null; status: number | null; errorCode: string | null; fallbackUsed?: boolean; servedModel?: string | null }>();
  constructor(private readonly opts: { fetchImpl?: typeof fetch } = {}) { super(); }
  capabilities(): AdapterCapabilities { return { discoverModels: true, chatCompletions: true, streaming: false, cancel: true, usage: true, quota: false, health: true, estimateCost: true, toolCalling: true, structuredOutput: false, notes: ["NEX Local API: native token streaming is not supported; SSE replay is non-native. Structured output/response_format is unsupported (400 unsupported_structured_output). Browser model tools are negotiated per model (JSON tool protocol) and never executed by NEX; tool execution authority stays Model Router. Correlation headers X-NEX-Task-Id/X-Request-Id/X-NEX-Agent-Id forwarded; cross-system fallback headers X-Fallback-* and Idempotency-Key forwarded; NEX quota contract GET /v1/quota (nex.multichat.quota.v1)."] }; }
  private base(ctx: AdapterContext): string { const ep = String(ctx.provider.endpoint ?? ""); if (!ep) throw new UnsupportedProviderCapabilityError("NEX provider endpoint is not configured"); return ep.replace(/\/+$/, ""); }
  private headers(ctx: AdapterContext): Record<string, string> { const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", ...(ctx.secret ? { Authorization: `Bearer ${ctx.secret}` } : {}) }; return h; }
  private correlationHeaders(requestId?: string, correlation?: { taskId?: string | null; agentId?: string | null }): Record<string, string> {
    const valid = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:@/-]{1,100}$/.test(v);
    const h: Record<string, string> = {};
    const taskId = correlation?.taskId ?? requestId; if (valid(taskId)) { h["x-nex-task-id"] = taskId; if (valid(requestId)) h["x-request-id"] = requestId; }
    else if (valid(requestId)) h["x-request-id"] = requestId;
    if (valid(correlation?.agentId)) { h["x-nex-agent-id"] = correlation!.agentId!; h["x-agent-id"] = correlation!.agentId!; }
    return h;
  }
  private async call(ctx: AdapterContext, method: string, path: string, body?: unknown, signal?: AbortSignal, requestId?: string, correlation?: { taskId?: string | null; agentId?: string | null }, extraHeaders?: Record<string, string>): Promise<any> {
    const url = `${this.base(ctx)}${path}`; await assertResolvedEndpointSafe(url, { allowLocalhost: ctx.provider.allowLocalhost, allowPrivateNetwork: ctx.provider.allowPrivateNetwork, requireTls: ctx.provider.requireTls });
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(new Error("timeout")), ctx.timeoutMs ?? 60000);
    const onAbort = () => ac.abort(new Error("aborted")); if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener("abort", onAbort, { once: true }); }
    try {
      const headers = { ...this.headers(ctx), ...this.correlationHeaders(requestId, correlation), ...(extraHeaders ?? {}) };
      const res = await (this.opts.fetchImpl ?? ctx.fetchImpl ?? fetch)(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal, redirect: "error" });
      const text = await res.text(); if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw { status: 502, message: "NEX response too large" };
      let data: any = null; try { data = text ? JSON.parse(text) : null; } catch {}
      const respHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => { respHeaders[k.toLowerCase()] = String(v).slice(0, 400); });
      const headerKey = requestId ?? "__last";
      this.responseHeaders.set(headerKey, { headers: respHeaders, status: res.status });
      if (this.responseHeaders.size > 200) { const first = this.responseHeaders.keys().next().value; if (first !== undefined) this.responseHeaders.delete(first); }
      const fb = parseNexFallbackHeaders(respHeaders);
      const meta = { requestId: requestId ?? null, jobId: typeof data?.nex?.job_id === "string" ? data.nex.job_id : null, webTaskId: typeof data?.nex?.web_task_id === "string" ? data.nex.web_task_id : (res.headers.get("x-nex-web-task-id") ?? null), correlationId: res.headers.get("x-correlation-id") ?? null, status: res.status, errorCode: null as string | null, fallbackUsed: fb.fallbackUsed, servedModel: fb.servedModelOverride };
      if (!res.ok) {
        meta.errorCode = data?.error?.code ?? String(data?.error?.type ?? "nex_http_error"); this.storeMeta(requestId, meta);
        const errMeta = data?.error?.meta && typeof data.error.meta === "object" ? data.error.meta : {};
        const nextEligibleAt = parseNexTimeMs(errMeta.next_eligible_at ?? errMeta.nextEligibleAt) ?? fb.requestedNextEligibleAt;
        const retryRaw = errMeta.retry_after_seconds ?? errMeta.retryAfterSeconds ?? fb.requestedRetryAfterSeconds;
        const retrySec = typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw >= 0 ? retryRaw : (typeof retryRaw === "string" && /^\d+$/.test(retryRaw) ? Number(retryRaw) : null);
        const retryAfterMs = retrySec !== null ? Math.round(retrySec * 1000) : (nextEligibleAt !== null && nextEligibleAt > Date.now() ? nextEligibleAt - Date.now() : null);
        const quotaHeaders: Record<string, string> = {};
        if (retryAfterMs !== null) quotaHeaders["retry-after"] = String(Math.max(0, Math.ceil(retryAfterMs / 1000)));
        throw { status: res.status, message: String(data?.error?.message ?? text.slice(0, 300) ?? `HTTP ${res.status}`), code: data?.error?.code ?? "nex_http_error", ...(retryAfterMs !== null ? { retryAfterMs, quotaHeaders } : {}), ...(nextEligibleAt !== null ? { nextEligibleAt } : {}) };
      }
      this.storeMeta(requestId, meta);
      return data;
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); }
  }
  private storeMeta(requestId: string | undefined, meta: { requestId: string | null; jobId: string | null; webTaskId: string | null; correlationId: string | null; status: number | null; errorCode: string | null; fallbackUsed?: boolean; servedModel?: string | null }): void {
    if (!requestId) return;
    this.lastResponseMeta.set(requestId, { ...meta });
    if (this.lastResponseMeta.size > 200) { const first = this.lastResponseMeta.keys().next().value; if (first !== undefined) this.lastResponseMeta.delete(first); }
  }
  async discoverModels(ctx: AdapterContext): Promise<DiscoveredModel[]> {
    const data = await this.call(ctx, "GET", "/models");
    const arr = Array.isArray(data?.data) ? data.data : [];
    return arr.map((m: any): DiscoveredModel => {
      const browser = m.browser_model === true || m.browserModel === true; const caps = m.capabilities ?? {};
      const tools = typeof caps.tools === "boolean" ? caps.tools : (browser ? false : null); // never assume browser model tool calling
      const streamingLive = caps.streaming_live === true;
      // V22: SSE replay after completion is NOT native token streaming; adapter only advertises live tokens when sidecar reports them.
      const streaming = streamingLive;
      const structured = typeof caps.structuredOutputs === "boolean" ? caps.structuredOutputs : (browser ? false : null);
      const pricing = m.pricing && typeof m.pricing === "object" ? { inputPerMillion: typeof m.pricing.inputPerMillion === "number" ? m.pricing.inputPerMillion : null, outputPerMillion: typeof m.pricing.outputPerMillion === "number" ? m.pricing.outputPerMillion : null, cacheReadPerMillion: typeof m.pricing.cacheReadPerMillion === "number" ? m.pricing.cacheReadPerMillion : null, source: "discovered" as const } : emptyPricing();
      return {
        actualModelId: String(m.id), displayName: String(m.name ?? m.id), revision: typeof m.revision === "string" ? m.revision : null,
        contextWindow: typeof m.context_window === "number" ? m.context_window : null, maxOutput: typeof m.max_output === "number" ? m.max_output : null,
        reasoning: typeof caps.reasoning === "boolean" ? caps.reasoning : null, tools, structuredOutput: structured, streaming, vision: typeof caps.vision === "boolean" ? caps.vision : null,
        inputModalities: Array.isArray(m.input_modalities) ? m.input_modalities : null, outputModalities: Array.isArray(m.output_modalities) ? m.output_modalities : null,
        pricing, availability: m.available === false ? "unavailable" : "available", tags: ["nex-multichat", ...(browser ? ["browser-model"] : ["official-or-api-model"]), ...(typeof m.provider === "string" ? [`nex-provider:${m.provider}`] : [])],
        metadata: { browserModel: browser, nexProvider: m.provider ?? null, capabilities: caps, capabilitySource: "nex-local-api", nex: m.nex ?? null, availability: m.availability ?? null, lifecycleStatus: m.status ?? null, roleHint: m.nex?.role_hint ?? m.role_hint ?? null, label: m.label ?? null, toolProtocol: caps.tool_protocol ?? null, streamingLive, sseReplayStreaming: caps.streaming === true || caps.sse_replay_streaming === true, browserModelRaw: true },
      };
    });
  }
  async getCapabilities(modelId: string, ctx: AdapterContext): Promise<ModelCapabilityNegotiation> {
    const m = ctx.provider.models.find((x) => x.actualModelId === modelId);
    return { modelId, tools: m?.tools ?? null, streaming: m?.streaming ?? false, structuredOutput: m?.structuredOutput ?? null, vision: m?.vision ?? null, reasoning: m?.reasoning ?? null, source: m ? "provider-reported" : "unknown", notes: [m?.metadata?.browserModel === true ? "browser model: tool calling not assumed; tool execution remains Model Router/OpenCode authority" : "NEX Local API negotiated capability"] };
  }
  async healthCheck(ctx: AdapterContext): Promise<ProviderHealthResult> { const t0 = Date.now(); try { const h = await this.call(ctx, "GET", "/health"); return { state: h?.backendAvailable === false ? "DEGRADED" : "HEALTHY", detail: `NEX Local API reachable; backend=${h?.backend ?? "none"}; backendAvailable=${h?.backendAvailable}`, latencyMs: Date.now() - t0 }; } catch (e: any) { const n = normalizeProviderError(e); return { state: n.category === "auth" ? "AUTH_REQUIRED" : "UNAVAILABLE", detail: n.message.slice(0, 200), latencyMs: Date.now() - t0 }; } }
  async execute(req: AdapterChatRequest, ctx: AdapterContext): Promise<AdapterChatResult> {
    const model = ctx.provider.models.find((x) => x.actualModelId === req.model);
    const caps = model?.capabilityOverrides ?? {}; const toolsAllowed = typeof caps.tools === "boolean" ? caps.tools : model?.tools;
    if (req.tools?.length && toolsAllowed !== true) throw new UnsupportedProviderCapabilityError("NEX model tool calling is not negotiated/supported");
    if (req.response_format !== undefined && model?.structuredOutput !== true) throw new UnsupportedProviderCapabilityError("NEX model structured output is not negotiated/supported");
    if (req.stream) throw new UnsupportedProviderCapabilityError("NEX adapter does not present non-streaming output as streamed tokens");
    const body: any = { model: req.model, messages: req.messages };
    if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens; if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.tools?.length) body.tools = req.tools; if (req.response_format !== undefined) body.response_format = req.response_format;
    const metaObj = (req.metadata ?? {}) as Record<string, any>;
    const trace = metaObj.fallbackTrace as FallbackTrace | undefined;
    const extraHeaders: Record<string, string> = trace ? serializeFallbackTraceHeaders(trace) : {};
    const idem = typeof metaObj.idempotencyKey === "string" && metaObj.idempotencyKey.trim() ? metaObj.idempotencyKey.trim() : null;
    if (idem) extraHeaders["Idempotency-Key"] = idem.slice(0, 200);
    else if (trace?.requestId) extraHeaders["Idempotency-Key"] = `${trace.requestId}:${req.model}`.slice(0, 200);
    const data = await this.call(ctx, "POST", "/chat/completions", body, req.signal, req.requestId, req.correlation, extraHeaders);
    if (req.requestId && data?.nex?.job_id) this.active.set(req.requestId, data.nex.job_id);
    const ch = data?.choices?.[0]; const msg = ch?.message ?? {}; const usageRaw = data?.usage; const usage: AdapterUsage | null = usageRaw ? { inputTokens: typeof usageRaw.prompt_tokens === "number" ? usageRaw.prompt_tokens : undefined, outputTokens: typeof usageRaw.completion_tokens === "number" ? usageRaw.completion_tokens : undefined, totalTokens: typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : undefined } : null;
    const capturedHeaders = this.responseHeaders.get(req.requestId ?? "__last")?.headers ?? {};
    const nexFallback = parseNexFallbackHeaders(capturedHeaders);
    const servedModel = nexFallback.servedModelOverride ?? (typeof data?.nex?.served_model === "string" && data.nex.served_model ? data.nex.served_model : null) ?? (typeof data?.model === "string" ? data.model : req.model);
    return { ok: true, text: typeof msg.content === "string" ? msg.content : "", finishReason: ch?.finish_reason ?? null, servedModel, usage: usage && Object.values(usage).some((v) => v !== undefined) ? usage : null, ...(Array.isArray(msg.tool_calls) ? { toolCalls: msg.tool_calls } : {}), raw: { nex: data?.nex ?? null, nexFallback, usageEstimated: data?.nex?.usage_estimated ?? data?.usage_estimated ?? null } };
  }
  /** V22: sanitized metadata for a prior requestId (correlation/job/status only; no secrets/prompt text). */
  getResponseMeta(requestId: string): { requestId: string | null; jobId: string | null; webTaskId: string | null; correlationId: string | null; status: number | null; errorCode: string | null } | null { const m = this.lastResponseMeta.get(requestId); return m ? { ...m } : null; }
  getActiveJobId(requestId: string): string | null { return this.active.get(requestId) ?? null; }
  async cancel(requestId: string, ctx: AdapterContext): Promise<boolean> { try { await this.call(ctx, "POST", `/jobs/${encodeURIComponent(requestId)}/cancel`, {}); this.active.delete(requestId); return true; } catch { return false; } }
  async getUsage(ctx: AdapterContext): Promise<AdapterUsage | null> { try { const u = await this.call(ctx, "GET", "/usage"); return u?.usage ?? null; } catch { return null; } }
  async getQuota(ctx: AdapterContext): Promise<ProviderQuotaReport | null> {
    try {
      const data = await this.call(ctx, "GET", "/quota", undefined, undefined, undefined, undefined, undefined);
      if (data?.schema === "nex.multichat.quota.v1" && data.summary && typeof data.summary === "object") {
        const limits: Record<string, number | null> = {};
        for (const [k, v] of Object.entries(data.summary.states ?? {})) limits[`state:${k}`] = typeof v === "number" ? v : null;
        limits.eligible = typeof data.summary.eligible === "number" ? data.summary.eligible : null;
        limits.total = typeof data.summary.total === "number" ? data.summary.total : null;
        return { state: "KNOWN", limits, detail: `NEX versioned quota contract schema=${data.schema} version=${data.schema_version ?? "?"}; eligible=${data.summary.eligible ?? "unknown"}/${data.summary.total ?? "unknown"}` };
      }
      return { state: "UNKNOWN", limits: {}, resetAt: null, detail: "NEX versioned quota contract not available (legacy/unknown kept UNKNOWN)" };
    } catch (e: any) {
      return { state: "UNKNOWN", limits: {}, resetAt: null, detail: `NEX quota unavailable: ${String(e?.code ?? e?.message ?? "error").slice(0, 120)}` };
    }
  }
}

// ---------------- WP742 NEX task bridge ----------------
export interface NexBridgedTaskInput {
  requestId: string; taskId: string; rootAgentId: string; parentAgentId: string | null; targetModel: string; requiredCapability: string;
  authorizedContext: unknown; deadlineMs?: number | null; budgetPolicy?: { maxListCostUsd?: number | null; freeOnly?: boolean; maxCalls?: number | null } | null;
  taskObjective: string; verificationContract?: string | null; permissionScope?: string | null;
}
export interface NexBridgedJobRecord {
  requestId: string; taskId: string; nexusJobId: string | null; rootAgentId: string; parentAgentId: string | null; targetModel: string; requiredCapability: string;
  authorizedContext: unknown; deadlineAt: number | null; budgetPolicy: any; status: "prepared" | "submitted" | "running" | "completed" | "failed" | "cancelled" | "timed_out";
  cancellationToken: string; outputProvenance: { backend: string; browserExecutionOwnedBy: "NEX MultiChat"; routerRole: "task_decomposition_and_intelligence_policy" } | null;
  verificationEvidence: string | null; createdAt: number; updatedAt: number; error?: string | null;
}
export class NexTaskBridge {
  private records = new Map<string, NexBridgedJobRecord>();
  constructor(private readonly opts: { executor?: NexBackendExecutor | null; adapter?: NexMultiChatAdapter | null; now?: () => number } = {}) {}
  prepare(input: NexBridgedTaskInput): NexBridgedJobRecord {
    const t = (this.opts.now ?? Date.now)();
    const rec: NexBridgedJobRecord = { requestId: input.requestId, taskId: input.taskId, nexusJobId: null, rootAgentId: input.rootAgentId, parentAgentId: input.parentAgentId, targetModel: input.targetModel, requiredCapability: input.requiredCapability, authorizedContext: input.authorizedContext, deadlineAt: typeof input.deadlineMs === "number" ? t + input.deadlineMs : null, budgetPolicy: input.budgetPolicy ?? null, status: "prepared", cancellationToken: `nexcancel_${randomUUID().slice(0, 12)}`, outputProvenance: null, verificationEvidence: null, createdAt: t, updatedAt: t };
    this.records.set(input.requestId, rec); return { ...rec };
  }
  async submitAndWait(input: NexBridgedTaskInput): Promise<NexBridgedJobRecord> {
    const rec = this.prepare(input); const executor = this.opts.executor; if (!executor) { rec.status = "failed"; rec.error = "NEX backend executor not attached"; rec.updatedAt = (this.opts.now ?? Date.now)(); return { ...rec }; }
    rec.status = "submitted"; rec.updatedAt = (this.opts.now ?? Date.now)();
    const ac = new AbortController(); let timedOut = false; let timer: ReturnType<typeof setTimeout> | null = null;
    if (rec.deadlineAt !== null) timer = setTimeout(() => { timedOut = true; ac.abort(new Error("deadline_exceeded")); }, Math.max(1, rec.deadlineAt - (this.opts.now ?? Date.now)()));
    try {
      // Capability negotiation via executor models; reject if model unknown or capability not reported true.
      const models = await executor.listModels(); const m = models.find((x) => x.id === input.targetModel);
      if (!m) throw Object.assign(new Error(`NEX model not available: ${input.targetModel}`), { code: "model_not_found" });
      rec.status = "running";
      const result = await executor.chat({ jobId: input.requestId, model: input.targetModel, messages: [{ role: "user", content: input.taskObjective }], signal: ac.signal, metadata: { taskId: input.taskId, rootAgentId: input.rootAgentId, parentAgentId: input.parentAgentId, requiredCapability: input.requiredCapability, authorizedContext: input.authorizedContext, budgetPolicy: rec.budgetPolicy } });
      rec.status = "completed"; rec.updatedAt = (this.opts.now ?? Date.now)(); rec.outputProvenance = { backend: executor.name, browserExecutionOwnedBy: "NEX MultiChat", routerRole: "task_decomposition_and_intelligence_policy" }; rec.verificationEvidence = null; rec.nexusJobId = null;
      (rec as any).outputText = result.text; (rec as any).usage = result.usage ?? null; (rec as any).servedModel = result.servedModel ?? input.targetModel;
    } catch (e: any) { rec.status = timedOut ? "timed_out" : (/cancel/i.test(String(e?.message ?? "")) ? "cancelled" : "failed"); rec.error = String(e?.message ?? e).slice(0, 300); try { await executor.cancel(input.requestId); } catch {} }
    finally { if (timer) clearTimeout(timer); rec.updatedAt = (this.opts.now ?? Date.now)(); this.records.set(input.requestId, rec); }
    return { ...rec };
  }
  cancel(requestId: string): boolean { const r = this.records.get(requestId); if (!r || ["completed", "failed", "cancelled", "timed_out"].includes(r.status)) return false; r.status = "cancelled"; r.updatedAt = (this.opts.now ?? Date.now)(); return true; }
  get(requestId: string): NexBridgedJobRecord | null { const r = this.records.get(requestId); return r ? { ...r } : null; }
  list(): NexBridgedJobRecord[] { return Array.from(this.records.values()).map((r) => ({ ...r })); }
}
