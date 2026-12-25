/**
 * Cross-system fallback safety contract (Model Router <-> NEX MultiChat).
 *
 * Enables quota-aware automatic fallback in both directions over the existing versioned local
 * APIs (NEX Local API `nex.localapi.*` / `nex.multichat.quota.v1` and Model Router virtual provider)
 * while preventing recursion loops, double spending and double side effects:
 *
 *   - common correlation/request id: X-Fallback-Request-Id / X-Request-Id / X-NEX-Task-Id / X-Correlation-Id
 *   - visited route/provider set:    X-Fallback-Visited (comma separated; includes `system:model-router`,
 *                                    `system:nex-multichat`, and route refs such as `provider/model` or `nex-web/qwen`)
 *   - hop limit:                     X-Fallback-Hop / X-Fallback-Max-Hops (default 1, hard max 3)
 *   - mode:                          X-Fallback-Mode: auto | strict  (strict/pinned = never switch model silently)
 *   - idempotency:                   Idempotency-Key (per outbound hop; no replay of side-effectful calls)
 *
 * Loop rule: a request chain crosses NEX <-> Router at most once by default (hop=1). A system that
 * already appears in `visited` with the same origin must not be re-entered (508 fallback_loop_detected);
 * a hop beyond maxHops fails closed (508 fallback_hop_limit_exceeded). Router acts as a back-edge
 * blocker: a NEX-origin request (origin=nex-multichat, visited includes system:nex-multichat) may
 * only fall back to Router API providers, never call back into NEX models.
 */
export type FallbackMode = "auto" | "strict";

export interface FallbackTrace {
  requestId: string | null;
  correlationId: string | null;
  agentId: string | null;
  origin: string;
  hop: number;
  maxHops: number;
  visited: string[];
  mode: FallbackMode;
}

export const FALLBACK_SYSTEM_ROUTER = "system:model-router";
export const FALLBACK_SYSTEM_NEX = "system:nex-multichat";
export const FALLBACK_DEFAULT_MAX_HOPS = 1;
export const FALLBACK_HARD_MAX_HOPS = 3;
export const FALLBACK_MAX_VISITED = 64;
const TOKEN_RE = /^[A-Za-z0-9_.:@\/-]{1,160}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:@\/-]{1,120}$/;

export type HeaderBag = Record<string, string | string[] | undefined> | Headers;

function readHeader(headers: HeaderBag | null | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    const v = (headers as Headers).get(name);
    return v === null || v === undefined ? null : String(v);
  }
  const h = headers as Record<string, string | string[] | undefined>;
  let raw = h[name] ?? h[name.toLowerCase()];
  if (raw === undefined) {
    const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
    if (key) raw = h[key];
  }
  if (Array.isArray(raw)) raw = raw[0];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function firstHeader(headers: HeaderBag | null | undefined, names: string[]): string | null {
  for (const n of names) {
    const v = readHeader(headers, n);
    if (v !== null) return v;
  }
  return null;
}

export interface ParseTraceOptions {
  defaultOrigin?: string;
  defaultMaxHops?: number;
}

export type ParseTraceResult =
  | { ok: true; trace: FallbackTrace }
  | { ok: false; status: number; code: string; message: string };

/** Parse inbound fallback/correlation headers. Fails closed on malformed hop/visited/mode values. */
export function parseFallbackTrace(headers: HeaderBag | null | undefined, opts: ParseTraceOptions = {}): ParseTraceResult {
  const requestIdRaw = firstHeader(headers, ["x-fallback-request-id", "x-request-id", "x-nex-task-id"]);
  const correlationRaw = firstHeader(headers, ["x-correlation-id", "x-nex-correlation-id"]);
  const agentRaw = firstHeader(headers, ["x-nex-agent-id", "x-agent-id"]);
  if (requestIdRaw !== null && !REQUEST_ID_RE.test(requestIdRaw)) return { ok: false, status: 400, code: "invalid_fallback_request_id", message: "x-fallback-request-id / x-request-id is malformed" };
  if (correlationRaw !== null && !REQUEST_ID_RE.test(correlationRaw)) return { ok: false, status: 400, code: "invalid_fallback_correlation_id", message: "x-correlation-id is malformed" };
  if (agentRaw !== null && !REQUEST_ID_RE.test(agentRaw)) return { ok: false, status: 400, code: "invalid_fallback_agent_id", message: "x-agent-id / x-nex-agent-id is malformed" };
  const originRaw = readHeader(headers, "x-fallback-origin");
  const origin = originRaw ?? opts.defaultOrigin ?? "client";
  if (!TOKEN_RE.test(origin) || origin.length > 64) return { ok: false, status: 400, code: "invalid_fallback_origin", message: "x-fallback-origin is malformed" };
  const maxHopsRaw = readHeader(headers, "x-fallback-max-hops");
  let maxHops = opts.defaultMaxHops ?? FALLBACK_DEFAULT_MAX_HOPS;
  if (maxHopsRaw !== null) {
    if (!/^\d+$/.test(maxHopsRaw)) return { ok: false, status: 400, code: "invalid_fallback_max_hops", message: "x-fallback-max-hops must be a non-negative integer" };
    const n = Number(maxHopsRaw);
    if (!Number.isFinite(n) || n > FALLBACK_HARD_MAX_HOPS) return { ok: false, status: 400, code: "invalid_fallback_max_hops", message: `x-fallback-max-hops must be <= ${FALLBACK_HARD_MAX_HOPS}` };
    maxHops = n;
  }
  const hopRaw = readHeader(headers, "x-fallback-hop");
  let hop = 0;
  if (hopRaw !== null) {
    if (!/^\d+$/.test(hopRaw)) return { ok: false, status: 400, code: "invalid_fallback_hop", message: "x-fallback-hop must be a non-negative integer" };
    hop = Number(hopRaw);
    if (!Number.isFinite(hop) || hop > 1_000) return { ok: false, status: 400, code: "invalid_fallback_hop", message: "x-fallback-hop is out of range" };
  }
  const visitedRaw = firstHeader(headers, ["x-fallback-visited", "x-model-router-visited-routes", "x-nex-visited-routes"]);
  const visited: string[] = [];
  if (visitedRaw !== null) {
    if (visitedRaw.length > 8_192) return { ok: false, status: 400, code: "invalid_fallback_visited", message: "x-fallback-visited header too large" };
    for (const part of visitedRaw.split(",")) {
      const t = part.trim();
      if (!t) continue;
      if (!TOKEN_RE.test(t)) return { ok: false, status: 400, code: "invalid_fallback_visited", message: "x-fallback-visited contains an invalid route token" };
      if (!visited.includes(t)) visited.push(t);
    }
    if (visited.length > FALLBACK_MAX_VISITED) return { ok: false, status: 400, code: "invalid_fallback_visited", message: `x-fallback-visited exceeds ${FALLBACK_MAX_VISITED} entries` };
  }
  const modeRaw = firstHeader(headers, ["x-fallback-mode", "x-model-router-fallback-mode"]);
  let mode: FallbackMode = "auto";
  if (modeRaw !== null) {
    const v = modeRaw.toLowerCase();
    if (["strict", "pinned", "off", "false", "0", "manual"].includes(v)) mode = "strict";
    else if (["auto", "on", "true", "1"].includes(v)) mode = "auto";
    else return { ok: false, status: 400, code: "invalid_fallback_mode", message: "x-fallback-mode must be auto|strict" };
  }
  const strictHeader = readHeader(headers, "x-model-router-strict");
  if (strictHeader === "1" || strictHeader === "true" || strictHeader === "yes") mode = "strict";
  if (hop > maxHops) return { ok: false, status: 508, code: "fallback_hop_limit_exceeded", message: `fallback hop ${hop} exceeds maxHops ${maxHops}; failing closed (no further retry/fallback)` };
  return {
    ok: true,
    trace: { requestId: requestIdRaw, correlationId: correlationRaw ?? requestIdRaw, agentId: agentRaw, origin, hop, maxHops, visited, mode },
  };
}

export interface LoopCheckResult { blocked: boolean; status?: number; code?: string; message?: string }

/** Detect a re-entry loop for the receiving system (origin system already in visited at hop>=1). */
export function checkTraceLoop(trace: FallbackTrace, receivingSystem: "model-router" | "nex-multichat"): LoopCheckResult {
  const ownToken = receivingSystem === "model-router" ? FALLBACK_SYSTEM_ROUTER : FALLBACK_SYSTEM_NEX;
  const originSystem = trace.origin === "model-router" ? "model-router" : trace.origin === "nex-multichat" ? "nex-multichat" : null;
  if (trace.hop > trace.maxHops) {
    return { blocked: true, status: 508, code: "fallback_hop_limit_exceeded", message: `fallback hop ${trace.hop} exceeds maxHops ${trace.maxHops}; failing closed` };
  }
  if (originSystem === receivingSystem && trace.visited.includes(ownToken) && trace.hop >= 1) {
    return { blocked: true, status: 508, code: "fallback_loop_detected", message: `fallback loop detected: origin=${trace.origin} already visited ${ownToken} (hop=${trace.hop}, maxHops=${trace.maxHops})` };
  }
  return { blocked: false };
}

export interface OutboundTraceUpdate {
  trace: FallbackTrace;
  headers: Record<string, string>;
}

/**
 * Prepare headers/trace for an outbound cross-system call. Hop increments by 1 and the calling
 * system plus attempted/visited route tokens are added to the visited set.
 */
export function buildOutboundFallbackTrace(trace: FallbackTrace, opts: { fromSystem: "model-router" | "nex-multichat"; additions?: string[]; requestId?: string | null }): OutboundTraceUpdate {
  const systemToken = opts.fromSystem === "model-router" ? FALLBACK_SYSTEM_ROUTER : FALLBACK_SYSTEM_NEX;
  const requestId = opts.requestId ?? trace.requestId ?? null;
  const visited: string[] = [];
  for (const t of [...trace.visited, systemToken, ...(opts.additions ?? [])]) {
    const v = String(t).trim();
    if (!v || !TOKEN_RE.test(v) || visited.includes(v)) continue;
    if (visited.length >= FALLBACK_MAX_VISITED) break;
    visited.push(v);
  }
  const next: FallbackTrace = {
    ...trace,
    requestId: requestId ?? trace.requestId,
    correlationId: trace.correlationId ?? requestId ?? null,
    origin: opts.fromSystem,
    hop: trace.hop + 1,
    visited,
  };
  const headers: Record<string, string> = {
    "x-fallback-origin": next.origin,
    "x-fallback-hop": String(next.hop),
    "x-fallback-max-hops": String(next.maxHops),
    "x-fallback-mode": next.mode,
    "x-fallback-visited": next.visited.join(","),
    "x-model-router-visited-routes": next.visited.join(","),
  };
  if (next.requestId) {
    headers["x-fallback-request-id"] = next.requestId;
    headers["x-request-id"] = next.requestId;
    headers["x-nex-task-id"] = next.requestId;
    headers["x-correlation-id"] = next.correlationId ?? next.requestId;
  }
  if (next.agentId) {
    headers["x-nex-agent-id"] = next.agentId;
    headers["x-agent-id"] = next.agentId;
  }
  return { trace: next, headers };
}

/** Serialize an already-built outbound FallbackTrace to headers (used by adapters given metadata.fallbackTrace). */
export function serializeFallbackTraceHeaders(trace: FallbackTrace): Record<string, string> {
  const headers: Record<string, string> = {
    "x-fallback-origin": trace.origin,
    "x-fallback-hop": String(trace.hop),
    "x-fallback-max-hops": String(trace.maxHops),
    "x-fallback-mode": trace.mode,
    "x-fallback-visited": trace.visited.join(","),
    "x-model-router-visited-routes": trace.visited.join(","),
  };
  if (trace.requestId) {
    headers["x-fallback-request-id"] = trace.requestId;
    headers["x-request-id"] = trace.requestId;
    headers["x-nex-task-id"] = trace.requestId;
    headers["x-correlation-id"] = trace.correlationId ?? trace.requestId;
  }
  if (trace.agentId) {
    headers["x-nex-agent-id"] = trace.agentId;
    headers["x-agent-id"] = trace.agentId;
  }
  return headers;
}

/** Build a fresh default client trace (for direct Router API calls without inbound fallback headers). */
export function defaultFallbackTrace(requestId: string | null, mode: FallbackMode = "auto", extra: Partial<FallbackTrace> = {}): FallbackTrace {
  return {
    requestId, correlationId: requestId, agentId: null, origin: "client", hop: 0,
    maxHops: FALLBACK_DEFAULT_MAX_HOPS, visited: [], mode, ...extra,
  };
}

/** Response headers echoing the effective fallback chain for downstream hops/clients. */
export function fallbackResponseHeaders(trace: FallbackTrace | null | undefined, opts: { extraVisited?: string[]; fallbackUsed?: boolean; servedModel?: string | null; actualRoute?: string | null } = {}): Record<string, string> {
  if (!trace) return {};
  const visited: string[] = [];
  for (const t of [...trace.visited, ...(opts.extraVisited ?? []), ...(opts.actualRoute ? [opts.actualRoute] : []), ...(opts.servedModel ? [opts.servedModel] : [])]) {
    const v = String(t).trim();
    if (!v || !TOKEN_RE.test(v) || visited.includes(v)) continue;
    if (visited.length >= FALLBACK_MAX_VISITED) break;
    visited.push(v);
  }
  const h: Record<string, string> = {
    "x-fallback-mode": trace.mode,
    "x-fallback-origin": trace.origin,
    "x-fallback-hop": String(trace.hop),
    "x-fallback-max-hops": String(trace.maxHops),
    "x-fallback-visited": visited.join(","),
    "x-model-router-visited-routes": visited.join(","),
  };
  if (trace.requestId) h["x-fallback-request-id"] = trace.requestId;
  if (opts.fallbackUsed !== undefined) h["x-fallback-used"] = String(opts.fallbackUsed);
  return h;
}

/** Merge visited tokens from trace + extra tokens (order preserved, deduped, validated). */
export function mergeVisitedRoutes(base: string[] = [], extra: string[] = []): string[] {
  const out: string[] = [];
  for (const t of [...base, ...extra]) {
    const v = String(t).trim();
    if (!v || !TOKEN_RE.test(v) || out.includes(v)) continue;
    if (out.length >= FALLBACK_MAX_VISITED) break;
    out.push(v);
  }
  return out;
}

function parseTimeMaybe(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v >= 1e12 ? v : v >= 1e9 ? v * 1000 : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && /^\d+(\.\d+)?$/.test(v.trim())) return n >= 1e12 ? n : n >= 1e9 ? n * 1000 : null;
    const d = Date.parse(v);
    if (Number.isFinite(d)) return d;
  }
  return null;
}

export interface NexFallbackResponseInfo {
  fallbackUsed: boolean;
  requestedModel: string | null;
  servedModel: string | null;
  requestedState: string | null;
  requestedNextEligibleAt: number | null;
  requestedRetryAfterSeconds: number | null;
  limitReached: boolean;
  routeReason: string | null;
  fallbackReason: string | null;
  clientTaskId: string | null;
  webTaskId: string | null;
  servedModelOverride: string | null;
}

/** Parse NEX fallback/correlation response headers (read-only, sanitized). */
export function parseNexFallbackHeaders(headers: HeaderBag | null | undefined, now = Date.now()): NexFallbackResponseInfo {
  const fallbackUsed = readHeader(headers, "x-nex-fallback-used") === "true";
  const requestedModel = readHeader(headers, "x-nex-requested-model");
  const servedModel = readHeader(headers, "x-nex-served-model");
  const requestedState = readHeader(headers, "x-nex-requested-state");
  const requestedNext = parseTimeMaybe(readHeader(headers, "x-nex-requested-next-eligible-at"));
  const retryRaw = readHeader(headers, "x-nex-requested-retry-after");
  const requestedRetryAfterSeconds = retryRaw !== null && /^\d+$/.test(retryRaw) ? Number(retryRaw) : null;
  const limitReached = readHeader(headers, "x-nex-limit-reached") === "true" || fallbackUsed;
  const routeReason = readHeader(headers, "x-nex-route-reason");
  const fallbackReason = readHeader(headers, "x-nex-fallback-reason");
  const clientTaskId = readHeader(headers, "x-nex-client-task-id");
  const webTaskId = readHeader(headers, "x-nex-web-task-id");
  // Only trust served-model override when it is a concrete NEX web model id.
  const servedModelOverride = servedModel && /^nex-web\/[A-Za-z0-9_.-]+$/.test(servedModel) ? servedModel : null;
  void now;
  return {
    fallbackUsed, requestedModel, servedModel, requestedState,
    requestedNextEligibleAt: requestedNext, requestedRetryAfterSeconds, limitReached,
    routeReason, fallbackReason, clientTaskId, webTaskId, servedModelOverride,
  };
}
