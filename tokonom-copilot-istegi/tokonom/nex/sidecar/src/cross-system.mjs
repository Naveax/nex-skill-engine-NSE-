import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './config.mjs';
import { IdempotencyStore } from './idempotency-store.mjs';
import { TransitionCostTracker } from './transition-costs.mjs';

/**
 * NEX MultiChat <-> Model Router cross-system fallback contract helpers.
 *
 * NEX implements the same fallback trace used by Model Router's v23.fallbackTrace.v1:
 *  - common correlation/request id: X-Fallback-Request-Id / X-Request-Id / X-NEX-Task-Id / X-Correlation-Id
 *  - visited routes:                X-Fallback-Visited (comma separated; includes system:nex-multichat,
 *                                   system:model-router, nex-web/<provider>, API actual routes)
 *  - hop limit:                     X-Fallback-Hop / X-Fallback-Max-Hops (default 1, hard max 3)
 *  - mode:                          X-Fallback-Mode: auto | strict (pinned/off normalize to strict)
 *  - idempotency:                   Idempotency-Key (memory-only replay cache, no double execution)
 *
 * NEX is the single authority for NEX web quotas (quota-state.json + GET /v1/quota). When all eligible
 * web models are unavailable, NEX may call one explicitly configured loopback Router API fallback
 * endpoint. Router remains the quota authority for its API providers; NEX never reserves/counts
 * Router API quota locally.
 */
export const FALLBACK_SYSTEM_ROUTER = 'system:model-router';
export const FALLBACK_SYSTEM_NEX = 'system:nex-multichat';
export const FALLBACK_DEFAULT_MAX_HOPS = 1;
export const FALLBACK_HARD_MAX_HOPS = 3;
export const FALLBACK_MAX_VISITED = 64;
export const FALLBACK_TRACE_SCHEMA = 'v23.fallbackTrace.v1';

const TOKEN_RE = /^[A-Za-z0-9_.:@\/-]{1,160}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:@\/-]{1,120}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,200}$/;
const MAX_IDEMPOTENCY_BODY_BYTES = 4 * 1024 * 1024;

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v === null || v === undefined ? null : String(v).trim() || null;
  }
  let raw = headers[name] ?? headers[name.toLowerCase()];
  if (raw === undefined) {
    const key = Object.keys(headers).find(k => k.toLowerCase() === name.toLowerCase());
    if (key) raw = headers[key];
  }
  if (Array.isArray(raw)) raw = raw[0];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function firstHeader(headers, names) {
  for (const n of names) {
    const v = readHeader(headers, n);
    if (v !== null) return v;
  }
  return null;
}

export function mergeVisitedRoutes(base = [], extra = []) {
  const out = [];
  for (const raw of [...(Array.isArray(base) ? base : []), ...(Array.isArray(extra) ? extra : [])]) {
    const v = String(raw ?? '').trim();
    if (!v || !TOKEN_RE.test(v) || out.includes(v)) continue;
    if (out.length >= FALLBACK_MAX_VISITED) break;
    out.push(v);
  }
  return out;
}

function parseVisited(raw) {
  const out = [];
  if (raw === null) return { ok: true, visited: out };
  if (raw.length > 8192) return { ok: false, message: 'x-fallback-visited header too large' };
  for (const part of raw.split(',')) {
    const t = part.trim();
    if (!t) continue;
    if (!TOKEN_RE.test(t)) return { ok: false, message: 'x-fallback-visited contains an invalid route token' };
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > FALLBACK_MAX_VISITED) return { ok: false, message: `x-fallback-visited exceeds ${FALLBACK_MAX_VISITED} entries` };
  return { ok: true, visited: out };
}

function parseMode(value) {
  if (value === null) return null;
  const v = String(value).trim().toLowerCase();
  if (['strict', 'pinned', 'off', 'false', '0', 'manual'].includes(v)) return 'strict';
  if (['auto', 'on', 'true', '1'].includes(v)) return 'auto';
  return null;
}

/**
 * Parse and validate inbound NEX fallback trace headers. Fails closed on malformed values and
 * on hop limits. Does not mutate state.
 */
export function parseFallbackTrace(headers, opts = {}) {
  const defaultMaxHops = Number.isInteger(opts.defaultMaxHops) ? Math.max(0, Math.min(FALLBACK_HARD_MAX_HOPS, opts.defaultMaxHops)) : FALLBACK_DEFAULT_MAX_HOPS;
  const defaultMode = opts.defaultMode === 'strict' ? 'strict' : 'auto';
  const defaultOrigin = typeof opts.defaultOrigin === 'string' && opts.defaultOrigin ? opts.defaultOrigin : 'client';

  const requestIdRaw = firstHeader(headers, ['x-fallback-request-id', 'x-request-id', 'x-nex-task-id']);
  const correlationRaw = firstHeader(headers, ['x-correlation-id', 'x-nex-correlation-id']);
  const agentRaw = firstHeader(headers, ['x-nex-agent-id', 'x-agent-id']);
  if (requestIdRaw !== null && !REQUEST_ID_RE.test(requestIdRaw)) {
    return { ok: false, status: 400, code: 'invalid_fallback_request_id', message: 'x-fallback-request-id / x-request-id / x-nex-task-id is malformed' };
  }
  if (correlationRaw !== null && !REQUEST_ID_RE.test(correlationRaw)) {
    return { ok: false, status: 400, code: 'invalid_fallback_correlation_id', message: 'x-correlation-id is malformed' };
  }
  if (agentRaw !== null && !REQUEST_ID_RE.test(agentRaw)) {
    return { ok: false, status: 400, code: 'invalid_fallback_agent_id', message: 'x-agent-id / x-nex-agent-id is malformed' };
  }
  const originRaw = readHeader(headers, 'x-fallback-origin');
  const origin = originRaw ?? defaultOrigin;
  if (!TOKEN_RE.test(origin) || origin.length > 64) {
    return { ok: false, status: 400, code: 'invalid_fallback_origin', message: 'x-fallback-origin is malformed' };
  }
  const maxHopsRaw = readHeader(headers, 'x-fallback-max-hops');
  let maxHops = defaultMaxHops;
  if (maxHopsRaw !== null) {
    if (!/^\d+$/.test(maxHopsRaw)) return { ok: false, status: 400, code: 'invalid_fallback_max_hops', message: 'x-fallback-max-hops must be a non-negative integer' };
    const n = Number(maxHopsRaw);
    if (!Number.isFinite(n) || n > FALLBACK_HARD_MAX_HOPS) {
      return { ok: false, status: 400, code: 'invalid_fallback_max_hops', message: `x-fallback-max-hops must be <= ${FALLBACK_HARD_MAX_HOPS}` };
    }
    maxHops = n;
  }
  const hopRaw = readHeader(headers, 'x-fallback-hop');
  let hop = 0;
  if (hopRaw !== null) {
    if (!/^\d+$/.test(hopRaw)) return { ok: false, status: 400, code: 'invalid_fallback_hop', message: 'x-fallback-hop must be a non-negative integer' };
    hop = Number(hopRaw);
    if (!Number.isFinite(hop) || hop > 1000) return { ok: false, status: 400, code: 'invalid_fallback_hop', message: 'x-fallback-hop is out of range' };
  }
  const visitedRaw = firstHeader(headers, ['x-fallback-visited', 'x-model-router-visited-routes', 'x-nex-visited-routes']);
  const visitedParsed = parseVisited(visitedRaw);
  if (!visitedParsed.ok) return { ok: false, status: 400, code: 'invalid_fallback_visited', message: visitedParsed.message };

  const modeRaw = firstHeader(headers, ['x-fallback-mode', 'x-model-router-fallback-mode']);
  let mode = defaultMode;
  if (modeRaw !== null) {
    const parsedMode = parseMode(modeRaw);
    if (!parsedMode) return { ok: false, status: 400, code: 'invalid_fallback_mode', message: 'x-fallback-mode must be auto|strict' };
    mode = parsedMode;
  }
  const strictHeader = readHeader(headers, 'x-model-router-strict');
  if (strictHeader !== null && ['1', 'true', 'yes', 'on'].includes(strictHeader.toLowerCase())) mode = 'strict';

  if (hop > maxHops) {
    return {
      ok: false, status: 508, code: 'fallback_hop_limit_exceeded',
      message: `fallback hop ${hop} exceeds maxHops ${maxHops}; failing closed (no further retry/fallback)`,
      trace: { requestId: requestIdRaw, correlationId: correlationRaw ?? requestIdRaw, agentId: agentRaw, origin, hop, maxHops, visited: visitedParsed.visited, mode },
    };
  }
  const trace = {
    requestId: requestIdRaw,
    correlationId: correlationRaw ?? requestIdRaw,
    agentId: agentRaw,
    origin,
    hop,
    maxHops,
    visited: visitedParsed.visited,
    mode,
  };
  // Re-entering NEX after it already participated in the chain is a cross-system loop. A first
  // Router -> NEX entry (origin=model-router, visited has system:model-router but not NEX) is allowed.
  if (hop >= 1 && trace.visited.includes(FALLBACK_SYSTEM_NEX)) {
    return {
      ok: false, status: 508, code: 'fallback_loop_detected',
      message: `fallback loop detected: NEX MultiChat already visited in this request chain (hop=${hop}, maxHops=${maxHops})`,
      trace,
    };
  }
  return { ok: true, trace };
}

export function isRouterBackEdgeBlocked(trace) {
  if (!trace) return false;
  return trace.origin === 'model-router' || trace.visited.includes(FALLBACK_SYSTEM_ROUTER);
}

export function buildNexOutboundTrace(trace, opts = {}) {
  const base = trace || {
    requestId: opts.requestId ?? null, correlationId: opts.requestId ?? null, agentId: null,
    origin: 'client', hop: 0, maxHops: FALLBACK_DEFAULT_MAX_HOPS, visited: [], mode: 'auto',
  };
  const requestId = opts.requestId ?? base.requestId ?? null;
  const next = {
    ...base,
    requestId,
    correlationId: base.correlationId ?? requestId ?? null,
    origin: 'nex-multichat',
    hop: base.hop + 1,
    maxHops: base.maxHops,
    mode: base.mode === 'strict' ? 'strict' : 'auto',
    visited: mergeVisitedRoutes(base.visited, [FALLBACK_SYSTEM_NEX, ...(opts.additions ?? [])]),
  };
  const headers = serializeOutboundTraceHeaders(next);
  return { ok: next.hop <= next.maxHops, trace: next, headers };
}

export function serializeOutboundTraceHeaders(trace) {
  const headers = {
    'x-fallback-origin': trace.origin,
    'x-fallback-hop': String(trace.hop),
    'x-fallback-max-hops': String(trace.maxHops),
    'x-fallback-mode': trace.mode,
    'x-fallback-visited': trace.visited.join(','),
    'x-model-router-visited-routes': trace.visited.join(','),
    'x-nex-visited-routes': trace.visited.join(','),
  };
  if (trace.requestId) {
    headers['x-fallback-request-id'] = trace.requestId;
    headers['x-request-id'] = trace.requestId;
    headers['x-nex-task-id'] = trace.requestId;
    headers['x-correlation-id'] = trace.correlationId ?? trace.requestId;
  }
  if (trace.agentId) {
    headers['x-nex-agent-id'] = trace.agentId;
    headers['x-agent-id'] = trace.agentId;
  }
  return headers;
}

export function traceResponseHeaders(trace, opts = {}) {
  if (!trace) return {};
  const visited = mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX, ...(opts.extraVisited ?? [])]);
  const h = {
    'X-Fallback-Mode': trace.mode === 'strict' ? 'strict' : 'auto',
    'X-Fallback-Origin': trace.origin,
    'X-Fallback-Hop': String(trace.hop),
    'X-Fallback-Max-Hops': String(trace.maxHops),
    'X-Fallback-Visited': visited.join(','),
    'X-NEX-Visited-Routes': visited.join(','),
  };
  if (trace.requestId) h['X-Fallback-Request-Id'] = trace.requestId;
  if (opts.fallbackUsed !== undefined && opts.fallbackUsed !== null) h['X-Fallback-Used'] = opts.fallbackUsed ? 'true' : 'false';
  return h;
}

export function visitedWebProviderSet(trace, providerIds = []) {
  const tokens = new Set(trace?.visited ?? []);
  const out = new Set();
  for (const id of providerIds) {
    const candidates = [
      `nex-web/${id}`,
      `route:nex-web/${id}`,
      `model:nex-web/${id}`,
      `provider:${id}`,
      `nex-provider:${id}`,
      `nex-multichat-live/nex-web/${id}`,
      `nex-multichat/nex-web/${id}`,
    ];
    if (candidates.some(t => tokens.has(t))) out.add(id);
  }
  return out;
}

export function isApiModelVisited(trace, modelId) {
  const tokens = new Set(trace?.visited ?? []);
  return [
    modelId,
    `model:${modelId}`,
    `route:${modelId}`,
    `router:${modelId}`,
    `model-router-live/${modelId}`,
    `model-router-api/${modelId}`,
  ].some(t => tokens.has(t));
}

export function parseIdempotencyKey(headers) {
  const raw = firstHeader(headers, ['idempotency-key']);
  if (raw === null) return { ok: true, key: null };
  if (!IDEMPOTENCY_KEY_RE.test(raw)) {
    return { ok: false, status: 400, code: 'invalid_idempotency_key', message: 'Idempotency-Key must be 1..200 printable ASCII characters' };
  }
  return { ok: true, key: raw };
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function fingerprintBody(body) {
  return crypto.createHash('sha256').update(stableStringify(body)).digest('hex');
}

function parseRetryAfterValue(value, nowMs) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Math.min(365 * 24 * 3600, Number(s));
  const ms = Date.parse(s);
  if (Number.isFinite(ms) && ms > nowMs) return Math.min(365 * 24 * 3600, Math.ceil((ms - nowMs) / 1000));
  return null;
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value >= 1e12 ? value : (value >= 1e9 ? value * 1000 : null);
  if (typeof value === 'string' && value.trim()) return Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
  return null;
}

function sanitizeModelRouterMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const out = {};
  for (const key of ['request_id', 'correlation_id', 'actual_model', 'actual_provider', 'served_model', 'fallback_used', 'fallback_mode', 'fallback_origin', 'fallback_hop', 'visited_routes', 'list_cost_usd', 'cost_note']) {
    const v = meta[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') out[key] = v.slice(0, 240);
    else if (typeof v === 'number' || typeof v === 'boolean') out[key] = v;
    else if (Array.isArray(v)) out[key] = mergeVisitedRoutes([], v);
  }
  return Object.keys(out).length ? out : null;
}

function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (let i = 0; i < raw.length && out.length < 64; i++) {
    const tc = raw[i];
    if (!tc || typeof tc !== 'object') continue;
    const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
    const name = typeof fn?.name === 'string' ? fn.name.slice(0, 120) : null;
    if (!name) continue;
    let args = fn.arguments;
    if (typeof args !== 'string') args = JSON.stringify(args ?? {});
    out.push({
      id: typeof tc.id === 'string' && tc.id ? tc.id.slice(0, 120) : `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'function',
      function: { name, arguments: args.slice(0, 100000) },
    });
  }
  return out.length ? out : null;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (...keys) => {
    for (const k of keys) {
      if (typeof raw[k] === 'number' && Number.isFinite(raw[k]) && raw[k] >= 0) return Math.floor(raw[k]);
    }
    return null;
  };
  const prompt = pick('prompt_tokens', 'input_tokens', 'inputTokens');
  const completion = pick('completion_tokens', 'output_tokens', 'outputTokens');
  let total = pick('total_tokens', 'totalTokens');
  if (total === null && prompt !== null && completion !== null) total = prompt + completion;
  if (prompt === null && completion === null && total === null) return null;
  return { prompt_tokens: prompt ?? 0, completion_tokens: completion ?? 0, total_tokens: total ?? 0 };
}

/**
 * Memory-only idempotency replay cache + response snapshot capture. Never persisted; no prompt or
 * reply content is written to logs/state files.
 */
export function captureResponseSnapshot(res) {
  const originalWriteHead = res.writeHead;
  const originalWrite = res.write;
  const originalEnd = res.end;
  const chunks = [];
  let total = 0;
  let writeHeadHeaders = {};
  const capture = chunk => {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
    try {
      let buf;
      if (Buffer.isBuffer(chunk)) buf = chunk;
      else if (chunk instanceof Uint8Array) buf = Buffer.from(chunk);
      else buf = Buffer.from(String(chunk), 'utf8');
      chunks.push(buf);
      total += buf.length;
    } catch {}
  };
  res.writeHead = function (statusCode, statusMessage, maybeHeaders) {
    let h = {};
    if (statusMessage && typeof statusMessage === 'object') h = statusMessage;
    else if (maybeHeaders && typeof maybeHeaders === 'object') h = maybeHeaders;
    for (const [k, v] of Object.entries(h || {})) {
      if (v !== undefined) writeHeadHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    return originalWriteHead.apply(res, arguments);
  };
  res.write = function (chunk, encoding, cb) {
    capture(chunk);
    return originalWrite.apply(res, arguments);
  };
  res.end = function (chunk, encoding, cb) {
    capture(chunk);
    return originalEnd.apply(res, arguments);
  };
  return {
    snapshot() {
      const headers = {};
      const got = typeof res.getHeaders === 'function' ? res.getHeaders() : {};
      for (const [k, v] of Object.entries(got)) {
        if (v === undefined) continue;
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      for (const [k, v] of Object.entries(writeHeadHeaders)) headers[k.toLowerCase()] = v;
      return {
        status: res.statusCode || 200,
        headers,
        bodyBase64: Buffer.concat(chunks).toString('base64'),
        bytes: total,
        capturedAt: new Date().toISOString(),
      };
    },
    bytes() { return total; },
    restore() {
      res.writeHead = originalWriteHead;
      res.write = originalWrite;
      res.end = originalEnd;
    },
  };
}

export function sendSnapshotReplay(res, snapshot) {
  if (res.writableEnded || res.destroyed) return false;
  const headers = {};
  for (const [k, v] of Object.entries(snapshot.headers || {})) {
    const lower = k.toLowerCase();
    if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer'].includes(lower)) continue;
    headers[lower] = v;
  }
  headers['x-nex-idempotent-replay'] = 'true';
  const body = Buffer.from(snapshot.bodyBase64 || '', 'base64');
  headers['content-length'] = String(body.length);
  res.writeHead(snapshot.status || 200, headers);
  res.end(body);
  return true;
}

export class CrossSystemManager {
  constructor({ config = {}, now = Date.now, fetchImpl = null, logger = null } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    this.logger = logger;
    this.defaultMode = config.fallbackMode === 'strict' ? 'strict' : 'auto';
    this.defaultMaxHops = Number.isInteger(config.fallbackMaxHops) ? Math.max(0, Math.min(FALLBACK_HARD_MAX_HOPS, config.fallbackMaxHops)) : FALLBACK_DEFAULT_MAX_HOPS;
    const api = config.apiFallback && typeof config.apiFallback === 'object' && !Array.isArray(config.apiFallback) ? config.apiFallback : {};
    const models = Array.isArray(api.models)
      ? api.models
      : (typeof api.models === 'string' ? api.models.split(',') : []);
    this.api = {
      enabled: api.enabled === true,
      url: typeof api.url === 'string' && api.url ? api.url : null,
      tokenFile: typeof api.tokenFile === 'string' && api.tokenFile ? api.tokenFile : null,
      models: models.map(s => String(s).trim()).filter(s => /^[A-Za-z0-9_.:\/-]{1,120}$/.test(s)),
      timeoutMs: Number.isFinite(Number(api.timeoutMs)) ? Math.max(1000, Math.min(600000, Number(api.timeoutMs))) : 120000,
      allowTools: api.allowTools !== false,
      allowRemote: api.allowRemote === true,
    };
    this.idempotencyTtlMs = Number.isFinite(Number(config.fallbackIdempotencyTtlMs)) ? Math.max(1000, Number(config.fallbackIdempotencyTtlMs)) : 600000;
    this.idempotencyMaxEntries = Number.isFinite(Number(config.fallbackIdempotencyMaxEntries)) ? Math.max(1, Math.min(5000, Math.floor(Number(config.fallbackIdempotencyMaxEntries)))) : 200;
    const idemFile = config.fallbackIdempotencyFile
      || (config.runtimeDir ? path.join(config.runtimeDir, 'idempotency-state.json') : null);
    const idemPersist = config.fallbackIdempotencyPersist !== undefined ? config.fallbackIdempotencyPersist === true : !!idemFile;
    const leaseDefault = Math.max(180000, this.api.timeoutMs + 60000);
    const leaseMs = Number.isFinite(Number(config.fallbackIdempotencyLeaseMs)) ? Math.max(1000, Number(config.fallbackIdempotencyLeaseMs)) : leaseDefault;
    this.idempotencyStore = new IdempotencyStore({
      file: idemFile,
      persist: idemPersist,
      ttlMs: this.idempotencyTtlMs,
      leaseMs,
      maxEntries: this.idempotencyMaxEntries,
      hmacSecret: config.idempotencySecret || this._stableIdempotencySecret(config, idemPersist, idemFile),
      now: this.now,
      lockTimeoutMs: Number.isFinite(Number(config.quotaAuthorityLockTimeoutMs)) ? Number(config.quotaAuthorityLockTimeoutMs) : 3000,
    });
    this._idemBindings = new Map();
    // Bounded in-memory cooldown hints for authoritative Router 429/402 responses. Router remains
    // the API quota authority; this only prevents hammering it before the advertised reset.
    this.apiCooldown = new Map();
    this._lastApiError = null;
    this._lastApiSuccess = null;
    this._apiColdSeen = new Set();
    this.transitionCosts = new TransitionCostTracker({ now: this.now });
    this.deviceId = config.deviceId || 'local';
  }

  transitionCostSummary() {
    return {
      ...this.transitionCosts.summary(),
      device: this.deviceId || null,
      handoff_policy: 'sent_or_uncertain_never_cross_device; Router remains economic authority',
    };
  }

  _stableIdempotencySecret(config, persist, idemFile) {
    // Stable across restarts/token rotation; stored in a 0600 file next to the durable idempotency
    // store so entries cannot be re-executed merely because the bearer token rotated. Never logged.
    try {
      if (persist && idemFile) {
        const dir = path.dirname(idemFile);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'idempotency.key');
        try {
          const existing = fs.readFileSync(file, 'utf8').trim();
          if (/^[a-f0-9]{32,128}$/.test(existing)) return existing;
        } catch (e) {
          if (!e || e.code !== 'ENOENT') { /* fall through to fresh */ }
        }
        const fresh = crypto.randomBytes(32).toString('hex');
        try {
          const fd = fs.openSync(file, 'wx', 0o600);
          try { fs.writeFileSync(fd, fresh + '\n', { encoding: 'utf8' }); } finally { fs.closeSync(fd); }
          return fresh;
        } catch (e) {
          if (e && e.code === 'EEXIST') {
            // Another sidecar may be writing the first secret at the same instant; wait briefly so
            // both processes converge on the same HMAC secret instead of generating divergent ones.
            const sleeper = new Int32Array(new SharedArrayBuffer(4));
            for (let i = 0; i < 40; i++) {
              try {
                const existing = fs.readFileSync(file, 'utf8').trim();
                if (/^[a-f0-9]{32,128}$/.test(existing)) return existing;
              } catch {}
              try { Atomics.wait(sleeper, 0, 0, 5); } catch { break; }
            }
          }
        }
      }
    } catch {}
    return crypto.randomBytes(32).toString('hex');
  }

  parseInboundTrace(headers) {
    return parseFallbackTrace(headers, { defaultMode: this.defaultMode, defaultMaxHops: this.defaultMaxHops, defaultOrigin: 'client' });
  }

  safeConfig() {
    return {
      schema: FALLBACK_TRACE_SCHEMA,
      default_mode: this.defaultMode,
      default_max_hops: this.defaultMaxHops,
      hard_max_hops: FALLBACK_HARD_MAX_HOPS,
      api_fallback: {
        enabled: this.api.enabled,
        configured: !!(this.api.enabled && this.api.url && this.api.tokenFile && this.api.models.length),
        models: [...this.api.models],
        timeout_ms: this.api.timeoutMs,
        allow_tools: this.api.allowTools,
      },
      state_file: null,
      single_quota_authority: {
        web_quota: 'nex-multichat (quota.mjs + GET /v1/quota)',
        api_quota: 'model-router (NEX never reserves/counts Router API windows locally)',
      },
    };
  }

  apiFallbackInfo() {
    return this.safeConfig().api_fallback;
  }

  beginIdempotency(opts, legacyFingerprint = undefined) {
    const o = typeof opts === 'string'
      ? { key: opts, bodyFingerprint: legacyFingerprint }
      : (opts && typeof opts === 'object' ? opts : {});
    const res = this.idempotencyStore.begin(o);
    if (res.mode === 'new' && o.key && res.bindingHash) this._idemBindings.set(o.key, res.bindingHash);
    return res;
  }

  completeIdempotency(key, fingerprintOrSnapshot = null, maybeSnapshot = undefined) {
    if (!key) return false;
    const snapshot = maybeSnapshot !== undefined ? maybeSnapshot : fingerprintOrSnapshot;
    const bindingHash = this._idemBindings.get(key) || null;
    const ok = this.idempotencyStore.complete({ key, bindingHash, snapshot });
    this._idemBindings.delete(key);
    return ok;
  }

  abortIdempotency(key, reason = 'aborted_or_stream_incomplete') {
    if (!key) return false;
    const bindingHash = this._idemBindings.get(key) || null;
    const ok = this.idempotencyStore.markUncertain({ key, bindingHash, reason });
    this._idemBindings.delete(key);
    return ok;
  }

  statusIdempotency(opts = {}) {
    return this.idempotencyStore.status(opts);
  }

  _readApiToken() {
    if (!this.api.tokenFile) return { ok: false, reason: 'token_file_not_configured' };
    try {
      const token = fs.readFileSync(this.api.tokenFile, 'utf8').trim();
      if (!token) return { ok: false, reason: 'token_file_empty' };
      return { ok: true, token };
    } catch (e) {
      return { ok: false, reason: 'token_file_unreadable' };
    }
  }

  _validateApiUrl() {
    if (!this.api.url) return { ok: false, reason: 'api_url_not_configured' };
    try {
      const u = new URL(this.api.url);
      if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, reason: 'api_url_unsupported_protocol' };
      if (!this.api.allowRemote && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return { ok: false, reason: 'api_url_non_loopback_blocked' };
      return { ok: true, url: u.toString() };
    } catch {
      return { ok: false, reason: 'api_url_invalid' };
    }
  }

  /**
   * Attempt allowed Router/API fallback after NEX web models are exhausted. Returns a structured
   * result; never retries by itself.
   */
  async callApiFallback({
    trace, triedWebRoutes = [], requiresTools = false, inboundIdempotencyKey = null,
    requestBody = {}, requestId = null, signal = null, waitForApi = true,
  } = {}) {
    if (!this.api.enabled) return { ok: false, skipped: true, reason: 'api_fallback_disabled', apiFallback: this.apiFallbackInfo() };
    if (!trace || typeof trace !== 'object') return { ok: false, skipped: true, reason: 'fallback_trace_missing' };
    if (trace.mode === 'strict') return { ok: false, skipped: true, reason: 'strict_mode_no_hidden_switch' };
    if (isRouterBackEdgeBlocked(trace)) {
      return { ok: false, skipped: true, reason: 'nex_to_router_back_edge_forbidden', apiFallback: this.apiFallbackInfo() };
    }
    if (trace.hop + 1 > trace.maxHops) {
      return {
        ok: false, skipped: false, hopBlocked: true,
        error: {
          status: 508, code: 'fallback_hop_limit_exceeded',
          message: `fallback hop ${trace.hop + 1} exceeds maxHops ${trace.maxHops}; failing closed (no API fallback)`,
          failure_category: 'policy', failover_safe: false, sent: false, uncertain: false,
          visited_routes: mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX]),
        },
      };
    }
    const urlInfo = this._validateApiUrl();
    if (!urlInfo.ok) {
      return {
        ok: false, skipped: false,
        error: { status: 503, code: 'api_fallback_unavailable', message: `API fallback is unavailable (${urlInfo.reason})`, reason: urlInfo.reason, failure_category: 'unavailable', failover_safe: false, sent: false, uncertain: false, visited_routes: mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX]) },
      };
    }
    const skippedCandidates = [];
    const usable = [];
    for (const model of this.api.models) {
      if (isApiModelVisited(trace, model)) {
        skippedCandidates.push({ model, reason: 'visited_route_already_tried_in_fallback_chain' });
        this.transitionCosts.recordSkip(model, 'visited_route_already_tried_in_fallback_chain');
        continue;
      }
      if (requiresTools && !this.api.allowTools) {
        skippedCandidates.push({ model, reason: 'capability_tools_unsupported_by_api_fallback' });
        this.transitionCosts.record({ candidate: model, outcome: 'capability_rejected', elapsedMs: 0, capability: { rejected: true, reason: 'tools_not_supported' }, reason: 'tools_not_supported' });
        continue;
      }
      usable.push(model);
    }
    if (!usable.length) {
      return {
        ok: false, skipped: true, reason: 'no_eligible_api_fallback_candidate',
        apiFallback: { ...this.apiFallbackInfo(), candidates: skippedCandidates },
      };
    }
    const candidate = usable[0];
    const cooldownKey = `${urlInfo.url}|${candidate}`;
    const cachedCooldown = this.apiCooldown.get(cooldownKey);
    if (cachedCooldown) {
      const nowMs = this.now();
      if (nowMs < cachedCooldown.untilMs) {
        const remaining = Math.max(0, Math.ceil((cachedCooldown.untilMs - nowMs) / 1000));
        const known = cachedCooldown.knownTime === true;
        const error = {
          ...cachedCooldown.error,
          sent: false, uncertain: false, failover_safe: false,
          retry_after_seconds: known ? remaining : null,
          next_eligible_at: known ? cachedCooldown.nextEligibleAt : null,
          reset_at: known ? cachedCooldown.nextEligibleAt : null,
          cooldown_cached: true,
        };
        return { ok: false, skipped: false, error };
      }
      this.apiCooldown.delete(cooldownKey);
    }
    const tokenInfo = this._readApiToken();
    if (!tokenInfo.ok) {
      return {
        ok: false, skipped: false,
        error: { status: 503, code: 'api_fallback_unavailable', message: `API fallback is unavailable (${tokenInfo.reason})`, reason: tokenInfo.reason, failure_category: 'unavailable', failover_safe: false, sent: false, uncertain: false, api_model_requested: candidate, visited_routes: mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX]) },
      };
    }
    const effectiveRequestId = requestId || trace.requestId || `nex_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const outbound = buildNexOutboundTrace(trace, { additions: [...triedWebRoutes, candidate], requestId: effectiveRequestId });
    if (!outbound.ok) {
      return {
        ok: false, skipped: false, hopBlocked: true,
        error: { status: 508, code: 'fallback_hop_limit_exceeded', message: `fallback hop ${outbound.trace.hop} exceeds maxHops ${outbound.trace.maxHops}; failing closed`, failure_category: 'policy', failover_safe: false, sent: false, uncertain: false, visited_routes: outbound.trace.visited },
      };
    }
    const outboundIdem = (inboundIdempotencyKey ? `${inboundIdempotencyKey}:nex-to-router:${candidate}` : `${effectiveRequestId}:nex-to-router:${candidate}`).slice(0, 200);
    const outboundBody = { model: candidate, messages: requestBody.messages, stream: false };
    for (const k of ['tools', 'tool_choice', 'max_tokens', 'temperature', 'top_p', 'stop']) {
      if (requestBody[k] !== undefined) outboundBody[k] = requestBody[k];
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${tokenInfo.token}`,
      'Idempotency-Key': outboundIdem,
      ...outbound.headers,
    };
    const ac = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => ac.abort(new Error('client_aborted'));
    if (signal) {
      if (signal.aborted) ac.abort(new Error('client_aborted'));
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const coldStart = !this._apiColdSeen.has(candidate);
    const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('api_fallback_timeout')); }, this.api.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let startedAt = this.now();
    try {
      if (ac.signal.aborted) throw Object.assign(new Error('client_aborted'), { name: 'AbortError' });
      const res = await this.fetchImpl(urlInfo.url, {
        method: 'POST', headers, body: JSON.stringify(outboundBody), signal: ac.signal, redirect: 'error',
      });
      const text = await res.text();
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) {
        return {
          ok: false, skipped: false,
          error: { status: 502, code: 'api_fallback_response_too_large', message: 'API fallback response too large', failure_category: 'network_or_transient', failover_safe: false, sent: true, uncertain: true, api_model_requested: candidate, visited_routes: outbound.trace.visited, idempotency_key: outboundIdem },
        };
      }
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch {}
      const respHeaders = {};
      if (res.headers && typeof res.headers.forEach === 'function') res.headers.forEach((v, k) => { respHeaders[String(k).toLowerCase()] = String(v).slice(0, 500); });
      const routerVisited = mergeVisitedRoutes([], [
        ...String(respHeaders['x-fallback-visited'] || '').split(',').map(s => s.trim()).filter(Boolean),
        ...String(respHeaders['x-model-router-visited-routes'] || '').split(',').map(s => s.trim()).filter(Boolean),
        ...(Array.isArray(data?.model_router?.visited_routes) ? data.model_router.visited_routes : []),
      ]);
      const actualModel = (typeof respHeaders['x-model-router-actual-model'] === 'string' && respHeaders['x-model-router-actual-model'].trim())
        ? respHeaders['x-model-router-actual-model'].trim().slice(0, 160)
        : (typeof data?.model_router?.actual_model === 'string' && data.model_router.actual_model.trim() ? data.model_router.actual_model.trim().slice(0, 160) : null);
      const actualProvider = (typeof data?.model_router?.actual_provider === 'string' && data.model_router.actual_provider)
        ? data.model_router.actual_provider.slice(0, 80)
        : (actualModel && actualModel.includes('/') ? actualModel.split('/')[0].slice(0, 80) : null);
      const visitedRoutes = mergeVisitedRoutes(outbound.trace.visited, [
        ...routerVisited,
        ...(actualModel ? [actualModel] : []),
      ]);
      const queueWaitMs = parseQueueWaitHeaders(respHeaders);
      if (!res.ok) {
        const routerCode = typeof data?.error?.code === 'string' ? data.error.code.slice(0, 120) : `http_${res.status}`;
        const message = typeof data?.error?.message === 'string' && data.error.message.trim()
          ? data.error.message.trim().slice(0, 300)
          : `API fallback returned HTTP ${res.status}`;
        const retryHeaderSec = parseRetryAfterValue(respHeaders['retry-after'] ?? null, this.now());
        const nextHeader = parseTimeMs(respHeaders['x-model-router-next-eligible-at'] ?? data?.error?.meta?.next_eligible_at ?? null);
        let retryAfterSeconds = retryHeaderSec;
        let nextEligibleMs = nextHeader;
        if (nextEligibleMs === null && retryAfterSeconds !== null) nextEligibleMs = this.now() + retryAfterSeconds * 1000;
        if (retryAfterSeconds === null && nextEligibleMs !== null && nextEligibleMs > this.now()) retryAfterSeconds = Math.ceil((nextEligibleMs - this.now()) / 1000);
        let status; let code; let category; let failoverSafe = false; let sent = false; let uncertain = false;
        if (res.status === 508 || routerCode === 'fallback_loop_detected' || routerCode === 'fallback_hop_limit_exceeded') {
          status = 508; code = routerCode === 'fallback_hop_limit_exceeded' ? 'fallback_hop_limit_exceeded' : 'fallback_loop_detected'; category = 'policy';
        } else if (res.status === 429 || res.status === 402 || ['no_eligible_model_quota_limited', 'rate_limit_exceeded', 'quota_exhausted'].includes(routerCode)) {
          status = 429; code = 'no_eligible_model'; category = 'quota';
        } else if (res.status === 401 || res.status === 403) {
          status = 503; code = 'api_fallback_unavailable'; category = 'auth';
        } else if (res.status === 400 || res.status === 404 || res.status === 409 || res.status === 422) {
          status = res.status; code = `api_fallback_${routerCode}`.slice(0, 80); category = 'invalid_request';
        } else {
          status = 503; code = 'api_fallback_unavailable'; category = 'network_or_transient'; sent = true; uncertain = true;
        }
        const error = {
          status, code, message, failure_category: category, failover_safe: failoverSafe, sent, uncertain,
          router_status: res.status, router_code: routerCode,
          retry_after_seconds: retryAfterSeconds, next_eligible_at: nextEligibleMs !== null ? new Date(nextEligibleMs).toISOString() : null,
          reset_at: nextEligibleMs !== null ? new Date(nextEligibleMs).toISOString() : null,
          api_model_requested: candidate, actual_model: actualModel, actual_provider: actualProvider,
          visited_routes: visitedRoutes, idempotency_key: outboundIdem,
          router_visited_routes: routerVisited,
          ...(res.status === 508 || res.status === 429 || res.status === 402 ? { limit_reached: res.status !== 508 } : {}),
        };
        if (status === 429) {
          const nowMs = this.now();
          const knownUntil = nextEligibleMs !== null && nextEligibleMs > nowMs
            ? nextEligibleMs
            : (retryAfterSeconds !== null && retryAfterSeconds > 0 ? nowMs + retryAfterSeconds * 1000 : null);
          const untilMs = knownUntil ?? (nowMs + 15000);
          this.apiCooldown.set(cooldownKey, {
            untilMs,
            knownTime: knownUntil !== null,
            nextEligibleAt: nextEligibleMs !== null ? new Date(nextEligibleMs).toISOString() : null,
            error: { ...error },
          });
        }
        this._apiColdSeen.add(candidate);
        this.transitionCosts.record({
          candidate, outcome: 'failed', elapsedMs: Math.max(0, this.now() - startedAt), coldStart, queueWaitMs,
          reason: routerCode || `http_${res.status}`, capability: { rejected: false, tools_required: requiresTools, allow_tools: this.api.allowTools },
        });
        return { ok: false, skipped: false, error };
      }
      if (!data || !Array.isArray(data.choices) || !data.choices[0] || typeof data.choices[0] !== 'object') {
        this._apiColdSeen.add(candidate);
        this.transitionCosts.record({ candidate, outcome: 'failed', elapsedMs: Math.max(0, this.now() - startedAt), coldStart, queueWaitMs, reason: 'invalid_response' });
        return {
          ok: false, skipped: false,
          error: { status: 502, code: 'api_fallback_invalid_response', message: 'API fallback returned an invalid chat completion payload', failure_category: 'network_or_transient', failover_safe: false, sent: true, uncertain: true, api_model_requested: candidate, actual_model: actualModel, visited_routes: visitedRoutes, idempotency_key: outboundIdem },
        };
      }
      const choice = data.choices[0];
      const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};
      const content = typeof msg.content === 'string' ? msg.content : (msg.content === null || msg.content === undefined ? '' : null);
      const toolCalls = normalizeToolCalls(msg.tool_calls);
      if (content === null && !toolCalls) {
        this._apiColdSeen.add(candidate);
        this.transitionCosts.record({ candidate, outcome: 'failed', elapsedMs: Math.max(0, this.now() - startedAt), coldStart, queueWaitMs, reason: 'invalid_response' });
        return {
          ok: false, skipped: false,
          error: { status: 502, code: 'api_fallback_invalid_response', message: 'API fallback message has neither text nor tool_calls', failure_category: 'network_or_transient', failover_safe: false, sent: true, uncertain: true, api_model_requested: candidate, actual_model: actualModel, visited_routes: visitedRoutes, idempotency_key: outboundIdem },
        };
      }
      const usage = normalizeUsage(data.usage);
      const routerMeta = sanitizeModelRouterMeta(data.model_router);
      this.apiCooldown.delete(cooldownKey);
      const elapsedMs = Math.max(0, this.now() - startedAt);
      this._apiColdSeen.add(candidate);
      this.transitionCosts.record({
        candidate, outcome: 'ok', elapsedMs, coldStart, queueWaitMs,
        capability: { rejected: false, tools_required: requiresTools, allow_tools: this.api.allowTools },
      });
      return {
        ok: true,
        provider: 'model-router-api',
        apiModel: candidate,
        actualModel: actualModel || (typeof data.model === 'string' ? data.model.slice(0, 160) : candidate),
        actualProvider,
        servedModel: actualModel || (typeof data.model === 'string' ? data.model.slice(0, 160) : candidate),
        content: content ?? '',
        toolCalls,
        finishReason: toolCalls ? (choice.finish_reason || 'tool_calls') : (choice.finish_reason || 'stop'),
        usage,
        usageEstimated: !usage,
        routerMeta,
        visitedRoutes,
        routerVisitedRoutes: routerVisited,
        idempotencyKey: outboundIdem,
        httpStatus: res.status,
        elapsedMs,
        responseHeaders: retryHeadersFromResponse(respHeaders),
        apiFallback: this.apiFallbackInfo(),
      };
    } catch (e) {
      const abortedByClient = signal?.aborted === true;
      const isTimeout = timedOut || e?.name === 'TimeoutError' || /api_fallback_timeout/.test(String(e?.message || ''));
      this.transitionCosts.record({
        candidate, outcome: 'failed', elapsedMs: Math.max(0, this.now() - startedAt), coldStart,
        reason: abortedByClient ? 'client_aborted' : (isTimeout ? 'timeout' : 'network_error'),
      });
      if (abortedByClient) {
        return {
          ok: false, skipped: false,
          error: { status: 499, code: 'client_aborted', message: 'request aborted by client during API fallback', failure_category: 'cancelled', failover_safe: false, sent: true, uncertain: true, api_model_requested: candidate, visited_routes: outbound.trace.visited, idempotency_key: outboundIdem },
        };
      }
      return {
        ok: false, skipped: false,
        error: {
          status: isTimeout ? 504 : 502,
          code: isTimeout ? 'api_fallback_timeout' : 'api_fallback_network_error',
          message: isTimeout ? `API fallback timed out after ${this.api.timeoutMs}ms` : 'API fallback network error',
          failure_category: 'network_or_transient', failover_safe: false, sent: true, uncertain: true,
          api_model_requested: candidate, visited_routes: outbound.trace.visited, idempotency_key: outboundIdem,
        },
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function parseQueueWaitHeaders(respHeaders) {
  for (const key of ['x-model-router-queue-ms', 'x-queue-wait-ms', 'x-nex-queue-wait-ms']) {
    const raw = respHeaders[key];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
      return Math.min(600000, Number(raw));
    }
  }
  return null;
}

function retryHeadersFromResponse(respHeaders) {
  const out = {};
  if (typeof respHeaders['retry-after'] === 'string') out['retry-after'] = respHeaders['retry-after'].slice(0, 80);
  if (typeof respHeaders['x-model-router-next-eligible-at'] === 'string') out['x-model-router-next-eligible-at'] = respHeaders['x-model-router-next-eligible-at'].slice(0, 80);
  return out;
}

export default CrossSystemManager;
