/**
 * V22 WP917/WP920/WP932/WP934: live NEX sidecar monitor + dashboard API integration helper.
 * Uses the existing NEX MultiChat Local API; no second gateway/scheduler. Token is held only in
 * memory and never returned/logged; all responses are recursively sanitized.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeNexRawModel, type NexRawModel, type NexNormalizedModel } from "./nexContract.ts";

export interface NexLiveMonitorOptions { baseUrl: string; token: string; fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number }
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/.*)?$/i;
function sanitizeValue(value: any, token: string): any {
  if (typeof value === "string") return token && value.includes(token) ? value.split(token).join("<REDACTED>") : value;
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, token));
  if (value && typeof value === "object") { const out: Record<string, unknown> = {}; for (const [k, v] of Object.entries(value)) { if (/^(authorization|token|apiKey|api_key|secret|password|cookie)$/i.test(k)) continue; out[k] = sanitizeValue(v, token); } return out; }
  return value;
}
function numOrNull(v: unknown): number | null { return typeof v === "number" && Number.isFinite(v) ? v : null; }

export class NexLiveMonitor {
  private readonly baseUrl: string; private readonly token: string; private readonly fetchImpl?: typeof fetch; private readonly now: () => number; private readonly timeoutMs: number;
  constructor(opts: NexLiveMonitorOptions) {
    if (!opts || typeof opts.baseUrl !== "string" || !LOOPBACK.test(opts.baseUrl)) throw new Error("NEX live monitor baseUrl must be loopback http://127.0.0.1 or localhost");
    if (typeof opts.token !== "string" || opts.token.length < 8) throw new Error("NEX live monitor token missing");
    const normalized = opts.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
    this.baseUrl = normalized; this.token = opts.token; this.fetchImpl = opts.fetchImpl; this.now = opts.now ?? Date.now; this.timeoutMs = Math.min(60000, Math.max(500, opts.timeoutMs ?? 8000));
  }
  private async request(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(new Error("timeout")), this.timeoutMs);
    try {
      const res = await (this.fetchImpl ?? fetch)(`${this.baseUrl}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal, redirect: "error" });
      const text = await res.text(); let data: any = null; try { data = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) return { ok: false, status: res.status, data: sanitizeValue(data, this.token), error: String((data && data.error && (data.error.code || data.error.type)) || data?.error?.message || `http_${res.status}`).slice(0, 160) };
      return { ok: true, status: res.status, data: sanitizeValue(data, this.token) };
    } catch (e: any) { return { ok: false, status: 0, data: null, error: String(e?.message ?? e).slice(0, 160) }; }
    finally { clearTimeout(timer); }
  }
  async getHealth() { const r = await this.request("GET", "/v1/health"); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  async getModels() { const r = await this.request("GET", "/v1/models"); const raw: NexRawModel[] = Array.isArray(r.data?.data) ? r.data.data : []; return { ok: r.ok, status: r.status, rawCount: raw.length, models: raw.map(normalizeNexRawModel), error: r.error ?? null }; }
  async getProviders() { const r = await this.request("GET", "/v1/providers"); const raw: any[] = Array.isArray(r.data?.data) ? r.data.data : []; return { ok: r.ok, status: r.status, providers: raw.map((p: any) => ({ id: p.id ?? null, name: p.name ?? null, browser: p.browser === true, status: p.status ?? null, available: p.available ?? null, note: p.note ?? null })), error: r.error ?? null }; }
  async getCapabilities(model?: string) { const r = await this.request("GET", `/v1/capabilities${model ? `?model=${encodeURIComponent(model)}` : ""}`); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  async getUsage() { const r = await this.request("GET", "/v1/usage"); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  async getStatus() { const r = await this.request("GET", "/autopilot/status"); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  async getJob(id: string) { const r = await this.request("GET", `/v1/jobs/${encodeURIComponent(id)}`); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  async cancelJob(id: string) { const r = await this.request("POST", `/v1/jobs/${encodeURIComponent(id)}/cancel`, {}); return { ok: r.ok, status: r.status, data: r.data, error: r.error ?? null }; }
  static normalizeTask(t: any, fallbackStatus: string | null = null): any {
    const status = t.status ?? t.state ?? (typeof t.ok === "boolean" ? (t.ok ? "completed" : (t.code === "cancelled" ? "cancelled" : t.code === "timeout" ? "timed_out" : "failed")) : fallbackStatus);
    return {
      id: t.taskId ?? t.id ?? t.jobId ?? null, status, ok: typeof t.ok === "boolean" ? t.ok : null, errorCode: t.code ?? t.errorCode ?? t.error_code ?? null,
      model: t.model ?? null, provider: t.provider ?? null, requestId: t.clientTaskId ?? t.requestId ?? t.request_id ?? null, agentId: t.agentId ?? t.agent_id ?? null,
      webTaskId: t.taskId ?? t.webTaskId ?? t.web_task_id ?? null, startedAt: t.startedAt ?? t.started_at ?? null, finishedAt: t.endedAt ?? t.finishedAt ?? t.finished_at ?? null,
      durationMs: t.durationMs ?? t.duration_ms ?? null, sent: typeof t.sent === "boolean" ? t.sent : null, uncertain: typeof t.uncertain === "boolean" ? t.uncertain : null,
    };
  }
  async snapshot(): Promise<any> {
    const [health, models, providers, usage, status] = await Promise.all([this.getHealth(), this.getModels(), this.getProviders(), this.getUsage(), this.getStatus()]);
    const h = health.data ?? {}; const st = status.data && typeof status.data === "object" ? status.data : {}; const u = usage.data && typeof usage.data === "object" ? usage.data : {};
    const pendingItems = Array.isArray(st.pendingTasks) ? st.pendingTasks.slice(0, 50).map((t: any) => NexLiveMonitor.normalizeTask(t, "running")) : [];
    const recent = Array.isArray(st.recentTasks) ? st.recentTasks.slice(0, 20).map((t: any) => NexLiveMonitor.normalizeTask(t, "unknown")) : [];
    const pending = Array.isArray(st.pendingTasks) ? pendingItems.length : (typeof st.pendingTasks === "number" ? st.pendingTasks : (typeof st.pendingRequests === "number" ? st.pendingRequests : null));
    const byStatus = recent.reduce((acc: Record<string, number>, t: any) => { const k = String(t.status ?? "unknown"); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
    const usageNote = u.usage_note ?? "Web UIs do not expose real billing token usage; NEX completion usage estimates/null are not actual provider usage.";
    const modelItems: NexNormalizedModel[] = models.models;
    const configuredLimits = st.limits && typeof st.limits === "object" ? st.limits : (u.limits && typeof u.limits === "object" ? u.limits : null);
    return {
      schema: "v22.nexLiveSnapshot.v1", generatedAt: new Date(this.now()).toISOString(), baseUrl: this.baseUrl, endpoint: `${this.baseUrl}/v1`,
      connection: { reachable: health.ok, httpStatus: health.status, service: h.service ?? null, version: h.version ?? null, localApi: h.local_api ?? null, backend: h.backend ?? null, backendAvailable: h.backendAvailable ?? null, extensionConnected: h.extensionConnected ?? null, capabilities: h.capabilities ?? null, error: health.error ?? null },
      models: { count: modelItems.length, availableCount: modelItems.filter((m) => m.availability === "available").length, items: modelItems },
      providers: { count: providers.providers.length, items: providers.providers },
      jobs: { pending, recentCount: recent.length, byStatus, recent, pendingTasks: pendingItems, note: "sanitized task metadata only; prompt/reply content excluded" },
      quota: { status: "UNKNOWN_UNLESS_PROVIDER_METADATA", configuredPolicyLimits: configuredLimits, concurrency: st.concurrency && typeof st.concurrency === "object" ? st.concurrency : (u.concurrency ?? null), extensionVersion: st.extensionVersion ?? null, extensionCapabilities: Array.isArray(st.extensionCapabilities) ? st.extensionCapabilities : null, modelsWithQuota: modelItems.filter((m) => m.quota !== null).length, perProviderQuotaSample: modelItems.slice(0, 4).map((m) => ({ modelId: m.modelId, provider: m.provider, availability: m.availability, quota: m.quota, concurrency: m.concurrency })) },
      usage: { rawUsage: u.usage ?? null, usageNote, tasks: u.tasks ?? null, providerUsage: u.providerUsage ?? st.providerUsage ?? null, estimated: true, actualProviderUsageAvailable: false },
      cost: { incrementalPaidApiCostUsd: 0, existingSubscriptionCost: "NOT_MEASURED", additionalSubscriptionCost: "NOT_MEASURED", localResourceCost: "NOT_MEASURED", browserRequestEqualsPaidApiSaving: false, note: "NEX browser requests are not automatically equivalent to paid API savings; quota/plan consumption not exposed as invoice." },
      statusRawKeys: status.ok ? Object.keys(st).slice(0, 30) : [], errors: [health, models, providers, usage, status].filter((x) => !x.ok).map((x) => x.error).filter(Boolean),
    };
  }
}

export function createNexLiveDashboardHandler(monitor: NexLiveMonitor): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const send = (res: ServerResponse, status: number, body: any) => { if (res.writableEnded) return; const s = JSON.stringify(body); res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(s)), "Cache-Control": "no-store" }); res.end(s); };
  return async function handle(req, res, url) {
    const method = String(req.method ?? "GET").toUpperCase(); const path = url.pathname;
    if (!(path === "/api/v22/nex/status" || path.startsWith("/api/v22/nex/"))) return false;
    try {
      if (path === "/api/v22/nex/status" && method === "GET") { send(res, 200, await monitor.snapshot()); return true; }
      const m = path.match(/^\/api\/v22\/nex\/jobs\/([^/]+)\/cancel$/);
      if (m && method === "POST") { const r = await monitor.cancelJob(decodeURIComponent(m[1]!)); send(res, r.status || (r.ok ? 200 : 502), r); return true; }
      const g = path.match(/^\/api\/v22\/nex\/jobs\/([^/]+)$/);
      if (g && method === "GET") { const r = await monitor.getJob(decodeURIComponent(g[1]!)); send(res, r.status || (r.ok ? 200 : 502), r); return true; }
      send(res, 404, { error: { code: "not_found", message: `no v22 nex route ${method} ${path}` } }); return true;
    } catch (e: any) { send(res, 503, { error: { code: "nex_monitor_error", message: String(e?.message ?? e).slice(0, 200) } }); return true; }
  };
}
