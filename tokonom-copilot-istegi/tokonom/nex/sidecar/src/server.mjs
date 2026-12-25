import crypto from 'node:crypto';
import http from 'node:http';
import {
  SERVICE_NAME,
  SERVICE_VERSION,
  HttpError,
  ensureToken,
  loadConfig,
  tokenSafeEqual,
} from './config.mjs';
import {
  getCapabilitiesResponse,
  getHealthResponse,
  getModelsResponse,
  getProvidersResponse,
  getQuotaResponse,
  getUsageResponse,
  handleChatCompletions,
  sendHttpError,
} from './openai.mjs';
import { WebRunner } from './runner.mjs';
import { CrossSystemManager, fingerprintBody } from './cross-system.mjs';
import { createSnapshot, readTargeted } from './targeted-read.mjs';
import { builtinRecipes, runRecipe } from './read-recipes.mjs';
import { ReadCoalescer } from './read-coalescer.mjs';
import { planObservation, verifyClickTarget } from './pc-use.mjs';
import { reconcileCsv, reconcileDeviceRows } from './device-reconciliation.mjs';
import { WsServer } from './ws.mjs';
import { V5Runtime } from './v5-runtime.mjs';
import { V6Runtime } from './v6-runtime.mjs';
import { V7Runtime } from './v7-runtime.mjs';
import { V8Runtime } from './v8-runtime.mjs';
import { V9Runtime } from './v9-runtime.mjs';
import { adviseQuotaAllocation, buildExhaustionNotice, classifyQuotaFailure } from './quota-knowledge.mjs';

function makeLogger(config, logger) {
  if (logger) return logger;
  const safe = (m, meta) => {
    if (config.quiet) return;
    const tail = meta && Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
    console.error(`[nex-autopilot] ${m}${tail}`);
  };
  return { info: safe, error: safe };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function readJsonBody(req, maxBytes, { allowEmpty = false } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const fail = e => {
      if (done) return;
      done = true;
      reject(e);
    };
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(new HttpError(413, 'body_too_large', 'request body exceeds size limit'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        if (allowEmpty) {
          done = true;
          resolve({});
        } else {
          fail(new HttpError(400, 'empty_body', 'JSON body required'));
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail(new HttpError(400, 'invalid_json', 'request body is not valid JSON'));
        return;
      }
      done = true;
      resolve(parsed);
    });
    req.on('aborted', () => fail(new HttpError(400, 'request_aborted', 'request aborted')));
    req.on('error', () => fail(new HttpError(400, 'request_error', 'request stream error')));
  });
}

function isAllowedOrigin(origin) {
  return typeof origin === 'string' && origin.startsWith('chrome-extension://');
}

function hostIsLoopback(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const lower = hostHeader.trim().toLowerCase();
  let name = lower;
  if (lower.startsWith('[')) return false; // we bind IPv4 loopback only
  const idx = lower.lastIndexOf(':');
  if (idx >= 0) name = lower.slice(0, idx);
  return name === '127.0.0.1' || name === 'localhost';
}

function bearerToken(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(h);
  return m ? m[1] : null;
}

/**
 * Create the localhost sidecar. Call start() to listen on 127.0.0.1 only.
 */
export async function createAutopilotServer({ config = loadConfig(), token = null, logger = null, now = null } = {}) {
  const cfg = { ...config };
  if (token) cfg.token = token;
  ensureToken(cfg);
  const log = makeLogger(cfg, logger);
  const runner = new WebRunner({
    token: cfg.token,
    requestTimeoutMs: cfg.requestTimeoutMs,
    maxConcurrentTasks: cfg.maxConcurrentTasks,
    providerSessionTaskLimit: cfg.providerSessionTaskLimit,
    providerDailyTaskLimit: cfg.providerDailyTaskLimit,
    runtimeDir: cfg.runtimeDir,
    quotaStateFile: cfg.quotaStateFile,
    quotaAuthorityMode: cfg.quotaAuthorityMode,
    quotaAuthorityFile: cfg.quotaAuthorityFile,
    quotaAuthorityLockTimeoutMs: cfg.quotaAuthorityLockTimeoutMs,
    maxClockSkewMs: cfg.maxClockSkewMs,
    deviceId: cfg.deviceId,
    paymentScope: cfg.paymentScope,
    quotaPersist: cfg.quotaPersist !== false,
    quotaSeedInitialStates: cfg.quotaSeedInitialStates !== false,
    quotaReservationTtlMs: cfg.quotaReservationTtlMs,
    quotaProbeBaseMs: cfg.quotaProbeBaseMs,
    quotaProbeMaxMs: cfg.quotaProbeMaxMs,
    queueEnabled: cfg.queueEnabled !== false,
    queueMaxLength: cfg.queueMaxLength,
    queueMaxWaitMs: cfg.queueMaxWaitMs,
    queueBackgroundMaxWaitMs: cfg.queueBackgroundMaxWaitMs,
    queueAgingMs: cfg.queueAgingMs,
    providerConcurrency: cfg.providerConcurrency,
    firstTokenTimeoutMs: cfg.firstTokenTimeoutMs,
    now: typeof now === 'function' ? now : Date.now,
    logger: log,
  });
  const crossSystem = new CrossSystemManager({
    config: cfg,
    now: typeof now === 'function' ? now : Date.now,
    logger: log,
  });
  const v5 = new V5Runtime({ config: cfg, runner, crossSystem, now: typeof now === 'function' ? now : Date.now });
  const v6 = new V6Runtime({ config: cfg, runner, crossSystem, v5, now: typeof now === 'function' ? now : Date.now });
  const v7 = new V7Runtime({ config: cfg, runner, v5, v6, now: typeof now === 'function' ? now : Date.now });
  const v8 = new V8Runtime({ config: cfg, runner, v5, v6, v7, now: typeof now === 'function' ? now : Date.now });
  const v9 = new V9Runtime({ config: cfg, runner, v5, v6, v7, v8, now: typeof now === 'function' ? now : Date.now });
  // Real task lifecycle events feed V6 actual-dispatch/outcome observation (no prompt/reply content).
  if (cfg.v6Mode && cfg.v6Mode !== 'off' && typeof runner.on === 'function') {
    runner.on('task', ev => { try { v6.noteTaskEvent(ev); } catch {} });
  }
  // V7 shadow/active queue observation (off: no listener, V6C/V5 behavior byte-for-byte unchanged).
  if (cfg.v7Mode && cfg.v7Mode !== 'off' && typeof runner.on === 'function') {
    runner.on('task', ev => { try { v7.noteTaskEvent(ev); } catch {} });
  }
  // V8 observation/measurement (off: no listener, V7/V6C/V5 behavior byte-for-byte unchanged).
  if (cfg.v8Mode && cfg.v8Mode !== 'off' && typeof runner.on === 'function') {
    runner.on('task', ev => { try { v8.noteTaskEvent(ev); } catch {} });
  }
  // V9 observation/retry/measurement (off: no listener, V8/V7/V6C/V5 behavior byte-for-byte unchanged).
  if (cfg.v9Mode && cfg.v9Mode !== 'off' && typeof runner.on === 'function') {
    runner.on('task', ev => { try { v9.noteTaskEvent(ev); } catch {} });
  }
  const readSmall = (req, maxBytes = 512 * 1024) => readJsonBody(req, Math.min(cfg.maxBodyBytes, maxBytes));
  const readCoalescer = new ReadCoalescer({ now: typeof now === 'function' ? now : Date.now, maxFreshnessMs: cfg.readCoalesceMaxFreshnessMs || 30000 });
  const readRecipes = () => {
    const base = builtinRecipes();
    if (Array.isArray(cfg.extraReadRecipes)) return [...base, ...cfg.extraReadRecipes];
    return base;
  };

  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (!isAllowedOrigin(origin)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Request-Id, X-Correlation-Id, X-NEX-Task-Id, X-NEX-V6-Task-Id, X-NEX-Task-Revision, X-NEX-Subwork-Id, X-NEX-V7-Owner, X-NEX-V7-Fence, X-NEX-V7-Session, X-NEX-V7-Revision, X-NEX-V8-Session, X-NEX-V9-Idempotency-Key, X-NEX-V9-Optional, X-NEX-V9-Contract, X-NEX-Agent-Id, X-NEX-Priority, X-NEX-Deadline-Ms, X-NEX-Project-Id, X-Project-Id, Idempotency-Key, X-Fallback-Request-Id, X-Fallback-Origin, X-Fallback-Hop, X-Fallback-Max-Hops, X-Fallback-Mode, X-Fallback-Visited, X-Model-Router-Visited-Routes, X-NEX-Visited-Routes, X-Model-Router-Fallback-Mode, X-Model-Router-Strict');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Should-Retry, X-NEX-V7-Notification, X-NEX-V8-Notification, X-NEX-V9-Notification, X-NEX-Read-Coalesced, X-NEX-Read-Execution-Id, X-NEX-Context-Truncated, X-NEX-Context-Report, X-NEX-Web-Task-Id, X-NEX-Client-Task-Id, X-NEX-Agent-Id, X-NEX-Limit-Reached, X-NEX-Next-Eligible-At, X-NEX-Fallback-Used, X-NEX-Fallback-Kind, X-NEX-Fallback-Reason, X-NEX-Route-Reason, X-NEX-Requested-Model, X-NEX-Served-Model, X-NEX-Requested-State, X-NEX-Requested-Next-Eligible-At, X-NEX-Requested-Retry-After, X-NEX-API-Model, X-NEX-API-Actual-Model, X-NEX-API-Visited-Routes, X-NEX-Visited-Routes, X-NEX-Idempotent-Replay, X-NEX-Idempotency-State, X-NEX-Queue-Wait-Ms, X-NEX-Queue-Priority, X-NEX-Actual-Backend, X-NEX-Selected-Model, X-NEX-Wait-Reason, X-Fallback-Used, X-Fallback-Mode, X-Fallback-Origin, X-Fallback-Hop, X-Fallback-Max-Hops, X-Fallback-Visited, X-Fallback-Request-Id, X-Model-Router-Visited-Routes');
    res.setHeader('Access-Control-Max-Age', '60');
    return true;
  }

  // Local event stream for job lifecycle metadata (no prompt/reply content). SSE heartbeat keeps
  // proxies/readers alive; listeners are removed on close.
  function streamEvents(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(`event: hello\ndata: ${JSON.stringify({ service: SERVICE_NAME, stream: 'events', seq: 0 })}\n\n`);
    let seq = 0;
    const onTask = ev => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: nex\ndata: ${JSON.stringify({ seq: ++seq, ...ev })}\n\n`);
      } catch {}
    };
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {}
    }, 15000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    runner.on('task', onTask);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      runner.off('task', onTask);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  async function handleRequest(req, res) {
    if (!hostIsLoopback(req.headers.host)) {
      sendJson(res, 403, { error: { message: 'loopback Host header required', type: 'forbidden_host', code: 'forbidden_host' } });
      return;
    }
    if (!applyCors(req, res)) {
      sendJson(res, 403, { error: { message: 'origin not allowed', type: 'forbidden_origin', code: 'forbidden_origin' } });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: { message: 'bad request URL', type: 'bad_url', code: 'bad_url' } });
      return;
    }
    const pathname = url.pathname;

    if (pathname === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        extensionConnected: runner.isConnected(),
      });
      return;
    }
    if (pathname === '/v1/health') {
      // Public health probe (no secrets) compatible with Model Router's NEX adapter healthCheck.
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, getHealthResponse({ config: cfg, runner }));
      return;
    }

    const presented = bearerToken(req);
    if (!presented || !tokenSafeEqual(presented, cfg.token)) {
      sendJson(res, 401, { error: { message: 'missing or invalid bearer token', type: 'unauthorized', code: 'unauthorized' } }, {
        'WWW-Authenticate': 'Bearer realm="nex-autopilot"',
      });
      return;
    }

    if (pathname === '/v1/models') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, getModelsResponse({ config: cfg, runner }));
      return;
    }
    if (pathname === '/v1/providers') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, getProvidersResponse({ runner }));
      return;
    }
    if (pathname === '/v1/capabilities') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const model = url.searchParams.get('model') || null;
        sendJson(res, 200, getCapabilitiesResponse({ config: cfg, runner, model }));
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    if (pathname === '/v1/queue' || pathname === '/v1/metrics') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, {
        schema: 'nex.queue.status.v1',
        generated_at: new Date().toISOString(),
        queue: runner.queueInfo(),
        metrics: runner.metricsSnapshot(),
        providers: runner.supportedProviderIds(),
      });
      return;
    }
    if (pathname === '/v1/usage') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, getUsageResponse({ config: cfg, runner }));
      return;
    }
    if (pathname === '/v1/quota') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const ref = url.searchParams.get('model') || url.searchParams.get('provider') || null;
        sendJson(res, 200, getQuotaResponse({ config: cfg, runner, ref }));
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    const quotaMatch = pathname.match(/^\/v1\/quota\/(.+)$/);
    if (quotaMatch && !['knowledge', 'advice', 'notice'].includes(quotaMatch[1])) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      let ref;
      try {
        ref = decodeURIComponent(quotaMatch[1]);
      } catch {
        ref = '';
      }
      try {
        sendJson(res, 200, getQuotaResponse({ config: cfg, runner, ref }));
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    if (pathname === '/v1/events') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      streamEvents(req, res);
      return;
    }
    const jobCancelMatch = pathname.match(/^\/v1\/jobs\/([^/]+)\/cancel$/);
    if (jobCancelMatch) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      let id;
      try {
        id = decodeURIComponent(jobCancelMatch[1]);
      } catch {
        id = '';
      }
      const existing = id ? runner.job(id) : null;
      if (!existing) {
        sendJson(res, 404, { error: { message: 'job not found', type: 'not_found_error', code: 'job_not_found' } });
        return;
      }
      if (existing.status !== 'running' && existing.status !== 'queued') {
        sendJson(res, 409, { error: { message: `job already ${existing.status}`, type: 'invalid_request_error', code: 'job_not_cancellable' } });
        return;
      }
      const cancelled = runner.cancelById(id, 'cancelled_by_api');
      if (!cancelled) {
        sendJson(res, 409, { error: { message: 'job already finished', type: 'invalid_request_error', code: 'job_not_cancellable' } });
        return;
      }
      sendJson(res, 200, { cancelled: true, job_id: existing.id, status: 'cancelled' });
      return;
    }
    const jobMatch = pathname.match(/^\/v1\/jobs\/([^/]+)$/);
    if (jobMatch) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      let id;
      try {
        id = decodeURIComponent(jobMatch[1]);
      } catch {
        id = '';
      }
      const job = id ? runner.job(id) : null;
      if (!job) {
        sendJson(res, 404, { error: { message: 'job not found', type: 'not_found_error', code: 'job_not_found' } });
        return;
      }
      sendJson(res, 200, { job });
      return;
    }
    if (pathname === '/v1/idempotency/status') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 262144));
        const key = typeof body.key === 'string' ? body.key : null;
        if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) {
          throw new HttpError(400, 'invalid_idempotency_key', 'key must be 1..200 printable ASCII characters');
        }
        const rawProject = req.headers['x-nex-project-id'] ?? req.headers['x-project-id'];
        let projectId = null;
        if (rawProject !== undefined) {
          if (typeof rawProject !== 'string' || !/^[A-Za-z0-9_.:@\/-]{1,100}$/.test(rawProject)) {
            throw new HttpError(400, 'invalid_project_id', 'X-NEX-Project-Id must be 1..100 printable identifier characters');
          }
          projectId = rawProject;
        }
        const rawAgent = req.headers['x-nex-agent-id'] ?? req.headers['x-agent-id'];
        let agentId = null;
        if (rawAgent !== undefined) {
          if (typeof rawAgent !== 'string' || !/^[A-Za-z0-9_.:@\/-]{1,100}$/.test(rawAgent)) {
            throw new HttpError(400, 'invalid_agent_id', 'X-NEX-Agent-Id must be 1..100 printable identifier characters');
          }
          agentId = rawAgent;
        }
        let bodyFingerprint = null;
        if (typeof body.body_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(body.body_fingerprint)) bodyFingerprint = body.body_fingerprint;
        else if (body.body && typeof body.body === 'object' && !Array.isArray(body.body)) bodyFingerprint = fingerprintBody(body.body);
        const model = typeof body.model === 'string' ? body.model.slice(0, 120) : (body.body && typeof body.body.model === 'string' ? body.body.model.slice(0, 120) : null);
        const status = crossSystem.statusIdempotency({
          key, bodyFingerprint, authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : '',
          identity: projectId || '', agentId, projectId, model,
        });
        sendJson(res, 200, { schema: 'nex.idempotency.status.v1', ...status });
      } catch (e) {
        const err = e instanceof HttpError ? e : (e && e.name === 'IdempotencyStoreError'
          ? new HttpError(e.statusCode || 503, e.code || 'idempotency_store_unavailable', e.message, { ...(e.extra || {}), failover_safe: false })
          : e);
        sendHttpError(res, err);
      }
      return;
    }
    if (pathname === '/v1/read/recipes') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, { schema: 'nex.webRecipeList.v1', read_only: true, recipes: readRecipes() });
      return;
    }
    if (pathname === '/v1/read/stats') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, {
        schema: 'nex.readService.v1',
        coalescer: readCoalescer.status(),
        recipes: readRecipes().map(r => ({ id: r.id, version: r.version, read_only: r.read_only === true })),
      });
      return;
    }
    if (pathname === '/v1/read/execute') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      const ac = new AbortController();
      const onClose = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onClose);
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 1024 * 1024));
        const principal = 'tok:' + crypto.createHash('sha256').update(String(req.headers.authorization || '')).digest('hex').slice(0, 24);
        const coalesceReq = {
          read_only: body.read_only === true,
          operation: body.operation,
          workspace: body.workspace,
          project: body.project,
          source: body.source,
          conversation: body.conversation,
          recipe_id: body.recipe_id,
          recipe_version: body.recipe_version,
          query: body.query ?? body.params ?? null,
          data_version: body.data_version,
          time_scope: body.time_scope,
          freshness_ms: body.freshness_ms,
          payload_digest: typeof body.payload_digest === 'string' ? body.payload_digest : fingerprintBody({ snapshot: body.snapshot ?? null, snapshots: body.snapshots ?? null, recipe: body.recipe ?? null }),
        };
        const out = await readCoalescer.request(coalesceReq, async ({ signal }) => {
          if (signal && signal.aborted) {
            const err = new Error('aborted'); err.name = 'AbortError'; throw err;
          }
          if (body.operation === 'snapshot.read') {
            const built = body.snapshot && body.snapshot.schema === 'nex.targetedRead.v1' && body.snapshot.hashes
              ? { ok: true, snapshot: body.snapshot }
              : createSnapshot(body.snapshot || {});
            if (!built.ok) return built;
            return readTargeted(built.snapshot, body.query || {});
          }
          if (body.operation === 'recipe.run') {
            const recipes = readRecipes();
            const recipe = body.recipe || recipes.find(r => r.id === body.recipe_id && (!body.recipe_version || r.version === body.recipe_version));
            if (!recipe) return { ok: false, code: 'recipe_not_found' };
            let idx = 0;
            const list = Array.isArray(body.snapshots) ? body.snapshots : (body.snapshot ? [body.snapshot] : []);
            const adapter = {
              async getSnapshot(meta) {
                if (meta && meta.phase === 'after' && body.afterSnapshot) {
                  const rawAfter = Array.isArray(body.afterSnapshot) ? body.afterSnapshot[Math.max(0, meta.stepIndex)] : body.afterSnapshot;
                  if (!rawAfter) return null;
                  return rawAfter.schema === 'nex.targetedRead.v1' && rawAfter.hashes ? rawAfter : createSnapshot(rawAfter);
                }
                const raw = list[idx++];
                if (!raw || raw.ok === false) return null;
                return raw.context && Array.isArray(raw.elements) && raw.hashes ? raw : createSnapshot(raw);
              },
            };
            return runRecipe(recipe, { params: body.params || {}, adapter, context: body.context || null });
          }
          return { ok: false, code: 'unsupported_operation' };
        }, { principal, signal: ac.signal });
        if (res.writableEnded || res.destroyed) return;
        if (!out.ok) {
          sendJson(res, out.status || 400, { ok: false, error: { code: out.code || 'read_failed', message: out.code || 'read request rejected', type: out.code || 'read_failed' } }, { 'X-NEX-Read-Coalesced': 'false' });
          return;
        }
        const result = out.result;
        const headers = { 'X-NEX-Read-Coalesced': out.coalesced ? 'true' : 'false', 'X-NEX-Read-Execution-Id': out.execution_id || '' };
        if (result && result.ok === false) {
          const statusMap = {
            stale_reference: 409, element_not_found: 404, expected_state_mismatch: 409,
            invalid_recipe: 400, invalid_params: 400, invalid_context: 400, invalid_snapshot: 400, invalid_changed_since: 400,
            recipe_not_found: 404, recipe_page_unavailable: 503, recipe_page_unavailable_after: 503,
            recipe_state_mismatch: 409, recipe_precondition_failed: 409, selector_required: 400,
          };
          sendJson(res, statusMap[result.code] || 422, {
            ok: false, schema: 'nex.readResult.v1', coalesced: out.coalesced, cache_hit: out.cache_hit, execution_id: out.execution_id,
            error: { code: result.code || 'read_failed', message: 'read operation failed closed', type: result.code || 'read_failed', meta: result },
          }, headers);
          return;
        }
        sendJson(res, 200, {
          schema: 'nex.readResult.v1', ok: true, coalesced: out.coalesced, cache_hit: out.cache_hit, execution_id: out.execution_id, result,
        }, headers);
      } catch (e) {
        if (!res.writableEnded && !res.destroyed) sendHttpError(res, e instanceof HttpError ? e : new HttpError(400, 'read_request_failed', String(e?.message || e).slice(0, 200)));
      } finally {
        res.off('close', onClose);
      }
      return;
    }
    if (pathname === '/v1/pc-use/verify-click') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 512 * 1024));
        const built = body.snapshot && body.snapshot.schema === 'nex.targetedRead.v1' && body.snapshot.hashes
          ? { ok: true, snapshot: body.snapshot }
          : createSnapshot(body.snapshot || {});
        if (!built.ok) { sendJson(res, 400, { ok: false, error: { code: built.code || 'invalid_snapshot', message: 'invalid snapshot' } }); return; }
        const verification = verifyClickTarget(built.snapshot, {
          refId: body.refId, context: body.context || null, expected: body.expected || {},
          dpi: body.dpi, viewport: body.viewport || null, minTargetSizePx: body.minTargetSizePx,
        });
        sendJson(res, 200, { schema: 'nex.pcUse.v1', ok: verification.ok === true, clicked: false, verification });
      } catch (e) {
        sendHttpError(res, e instanceof HttpError ? e : new HttpError(400, 'invalid_request', String(e?.message || e).slice(0, 200)));
      }
      return;
    }
    if (pathname === '/v1/pc-use/observation-plan') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 65536));
        const plan = planObservation({
          question: body.question, semanticAvailable: body.semanticAvailable, semanticSufficient: body.semanticSufficient,
          requiresVisual: body.requiresVisual === true, targetBounds: body.targetBounds || null, viewport: body.viewport || null,
          previousTierFailed: body.previousTierFailed || null, allowFullImage: body.allowFullImage !== false,
        });
        sendJson(res, 200, { schema: 'nex.pcUse.v1', ...plan });
      } catch (e) {
        sendHttpError(res, e instanceof HttpError ? e : new HttpError(400, 'invalid_request', 'invalid request'));
      }
      return;
    }
    if (pathname === '/v1/device/reconcile') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 1024 * 1024));
        let out;
        if (typeof body.csv === 'string') out = reconcileCsv(body.csv);
        else if (Array.isArray(body.rows)) out = { ok: true, ...reconcileDeviceRows(body.rows) };
        else out = { ok: false, code: 'csv_or_rows_required' };
        if (!out.ok) { sendJson(res, 400, { ok: false, error: { code: out.code || 'reconcile_failed', message: 'invalid reconciliation input' } }); return; }
        const { ok: _ok, ...payload } = out;
        sendJson(res, 200, { ok: true, ...payload });
      } catch (e) {
        sendHttpError(res, e instanceof HttpError ? e : new HttpError(400, 'invalid_request', 'invalid request'));
      }
      return;
    }
    if (pathname === '/v1/transition-costs') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, crossSystem.transitionCostSummary());
      return;
    }
    // ---- TV5-N-1225 additive V5 handlers (bearer required above; default-off chat gate below) ----
    if (pathname === '/v1/v5/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v5.status());
      return;
    }
    if (pathname === '/v1/quota/knowledge') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const ref = url.searchParams.get('model') || url.searchParams.get('provider') || null;
        sendJson(res, 200, v5.quotaKnowledgeSnapshot({ ref }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/quota/advice') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 256 * 1024);
        sendJson(res, 200, adviseQuotaAllocation(body, { nowMs: typeof now === 'function' ? now() : Date.now() }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/quota/notice') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const nowMs = typeof now === 'function' ? now() : Date.now();
        const base = { ...body };
        if (body.failure && typeof body.failure === 'object') {
          const classification = classifyQuotaFailure(body.failure, { nowMs, maxSkewMs: cfg.maxClockSkewMs });
          base.affectedModel = base.affectedModel || body.failure.model || body.failure.provider;
          base.quotaGroup = base.quotaGroup || body.failure.quota_group;
          base.reset = classification.reset;
          base.decision = base.decision || (classification.reset_trustworthy ? 'WAIT' : 'BLOCK');
          base.waitReason = base.waitReason || classification.state;
          sendJson(res, 200, { schema: 'nex.quotaKnowledge.v1', classification, notice: buildExhaustionNotice(base, { nowMs }) });
          return;
        }
        const reset = body.reset || {};
        sendJson(res, 200, buildExhaustionNotice({ ...body, reset }, { nowMs }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/environment/precheck') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const out = v5.evaluateEnvironment(body);
        sendJson(res, out.ok === false ? 400 : 200, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/environment/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v5.environmentCache.status());
      return;
    }
    if (pathname === '/v1/errors/minimize') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 512 * 1024);
        const out = v5.minimizeError(body);
        sendJson(res, out.code === 'invalid_scenario' || out.code === 'invalid_params' ? 400 : 200, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tests/stability') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 256 * 1024);
        const out = v5.stabilityCheck(body);
        sendJson(res, out.code === 'stability_input_required' ? 400 : 200, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tasks') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        const out = v5.taskRegistry.createTask({ taskId: body.taskId ?? body.task_id, revision: body.revision, goal: body.goal ?? null, goalDigest: body.goalDigest ?? body.goal_digest ?? null, dependencies: body.dependencies, acceptanceIds: body.acceptanceIds ?? body.acceptance_ids });
        sendJson(res, out.ok ? 200 : (out.code === 'task_not_found' ? 404 : 400), out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tasks/subwork') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        const out = v5.taskRegistry.registerSubwork(body.taskId ?? body.task_id, { subworkId: body.subworkId ?? body.subwork_id, kind: body.kind, scope: body.scope, deadlineAtMs: body.deadlineAtMs ?? body.deadline_at_ms });
        sendJson(res, out.ok ? 200 : (out.code === 'task_not_found' ? 404 : 409), out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tasks/revision') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        const out = v5.taskRegistry.applyUserRevision({ taskId: body.taskId ?? body.task_id, kind: body.kind, newRevision: body.newRevision ?? body.new_revision, affectedScopes: body.affectedScopes ?? body.affected_scopes, affectedSubworkIds: body.affectedSubworkIds ?? body.affected_subwork_ids, noteDigest: body.noteDigest ?? body.note_digest, verifiedByUser: body.verifiedByUser ?? body.verified_by_user });
        sendJson(res, out.ok ? 200 : (out.code === 'task_not_found' ? 404 : (out.code === 'invalid_params' ? 400 : 409)), out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tasks/dispatch') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        const taskId = body.taskId ?? body.task_id, subworkId = body.subworkId ?? body.subwork_id;
        let out;
        if (body.action === 'mark') out = v5.taskRegistry.markSubworkState(taskId, subworkId, { state: body.state, generation: body.generation ?? null, fence: body.fence ?? null });
        else if (body.action === 'reconcile') out = v5.taskRegistry.reconcile(taskId, subworkId);
        else out = v5.taskRegistry.beginSubwork(taskId, subworkId, { generation: body.generation ?? null, ownerInstance: body.ownerInstance ?? body.owner_instance ?? null });
        const st = out.ok ? 200 : (out.code === 'subwork_not_found' || out.code === 'task_not_found' ? 404 : (out.code === 'invalid_state' ? 400 : 409));
        sendJson(res, st, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/tasks/result') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        const out = v5.taskRegistry.recordResult(body.taskId ?? body.task_id, body.subworkId ?? body.subwork_id, { generation: body.generation ?? null, fence: body.fence ?? null, resultDigest: body.resultDigest ?? body.result_digest });
        sendJson(res, out.accepted ? 200 : (out.code === 'task_not_found' || out.code === 'subwork_not_found' ? 404 : 409), out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    const taskGetMatch = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
    if (taskGetMatch) {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      let id; try { id = decodeURIComponent(taskGetMatch[1]); } catch { id = ''; }
      const task = id ? v5.taskRegistry.getTask(id) : null;
      if (!task) { sendJson(res, 404, { ok: false, code: 'task_not_found' }); return; }
      sendJson(res, 200, { ok: true, task });
      return;
    }
    if (pathname === '/v1/local/plan/validate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 512 * 1024);
        const out = v5.localPlanValidate(body);
        sendJson(res, out.ok ? 200 : 400, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/local/plan/execute') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 512 * 1024);
        const out = await v5.localPlanExecute(body);
        sendJson(res, out.code === 'invalid_plan' || out.code === 'plan_rejected' ? 400 : 200, out);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    for (const [p, handler] of [
      ['/v1/context/suitability', body => v5.contextSuitability(body)],
      ['/v1/context/cost-signal', body => v5.contextCostSignal(body)],
      ['/v1/context/evaluate', body => v5.contextEvaluate(body)],
    ]) {
      if (pathname !== p) continue;
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 512 * 1024);
        sendJson(res, 200, handler(body));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/scope/evaluate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const r = v5.scopeEvaluate(body);
        sendJson(res, r.status, r.body);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/failure-memory/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v5.failureMemory.status());
      return;
    }
    if (pathname === '/v1/failure-memory/check' || pathname === '/v1/failure-memory/record' || pathname === '/v1/failure-memory/success') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 64 * 1024);
        let out;
        if (pathname === '/v1/failure-memory/check') out = v5.failureMemory.evaluate(body.action, body.context || {});
        else if (pathname === '/v1/failure-memory/record') out = v5.failureMemory.recordFailure(body.action, body.meta || {});
        else out = v5.failureMemory.recordSuccess(body.action);
        const bad = out && out.ok === false && ['invalid_action', 'raw_content_not_allowed', 'action_must_be_object'].includes(out.code);
        const unavailable = out && out.ok === false && String(out.code || '').startsWith('failure_memory_');
        sendJson(res, bad ? 400 : (unavailable ? 503 : 200), out);
      } catch (e) {
        sendHttpError(res, e instanceof HttpError ? e : new HttpError(503, e?.code || 'failure_memory_error', 'failure memory error'));
      }
      return;
    }
    if (pathname === '/v1/decision/evaluate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        sendJson(res, 200, v5.evaluateDecision(body));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/exchange/recipe/export' || pathname === '/v1/exchange/recipe/import' || pathname === '/v1/exchange/method/import') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 512 * 1024);
        const r = pathname === '/v1/exchange/recipe/export' ? v5.exchangeRecipeExport(body)
          : (pathname === '/v1/exchange/recipe/import' ? v5.exchangeRecipeImport(body) : v5.exchangeMethodImport(body));
        sendJson(res, r.status, r.body);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/review/evaluate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 256 * 1024);
        sendJson(res, 200, v5.reviewEvaluate(body));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    // ---- TV6-N-1225 additive V6 handlers (bearer; V6 mode default off) ----
    if (pathname === '/v1/v6/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v6.status());
      return;
    }
    if (['/v1/v6/quota/plan', '/v1/v6/context/plan', '/v1/v6/tools/plan', '/v1/v6/workflow/plan', '/v1/v6/metrics/report', '/v1/v6/hook/evaluate'].includes(pathname)) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, pathname === '/v1/v6/tools/plan' ? 512 * 1024 : 256 * 1024);
        const handler = pathname === '/v1/v6/quota/plan' ? () => v6.quotaPlan(body)
          : pathname === '/v1/v6/context/plan' ? () => v6.contextPlan(body)
            : pathname === '/v1/v6/tools/plan' ? () => v6.toolsPlan(body)
              : pathname === '/v1/v6/workflow/plan' ? () => v6.workflowPlan(body)
                : pathname === '/v1/v6/metrics/report' ? () => v6.metricsReport(body)
                  : () => v6.hookEvaluate(body);
        const out = handler();
        let finalOut = pathname === '/v1/v6/hook/evaluate' && cfg.v7Mode && cfg.v7Mode !== 'off' ? v7.transportField(out) : out;
        if (pathname === '/v1/v6/hook/evaluate' && cfg.v8Mode && cfg.v8Mode !== 'off') finalOut = v8.transportField(finalOut);
        if (pathname === '/v1/v6/hook/evaluate' && cfg.v9Mode && cfg.v9Mode !== 'off') finalOut = v9.transportField(finalOut);
        sendJson(res, 200, finalOut);
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    // ---- TV7-N-1225 additive V7 handlers (bearer; V7 mode default off/optional versioned field) ----
    if (pathname === '/v1/v7/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v7.status());
      return;
    }
    if (pathname === '/v1/v7/quota/visibility') {
      if (!['GET', 'POST'].includes(req.method)) { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        if (req.method === 'POST') await readSmall(req, 64 * 1024);
        sendJson(res, 200, { ok: true, ...v7.quotaVisibility() });
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/router/decide') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const msg = body.message ?? body.routerMessage ?? body.v7 ?? body.notification ?? body;
        const facts = body.localFacts && typeof body.localFacts === 'object' && !Array.isArray(body.localFacts) ? body.localFacts : {};
        sendJson(res, 200, { ok: true, ...v7.consumeRouterDecision(msg, facts) });
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/workflows/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v7.workflow.status());
      return;
    }
    if (pathname === '/v1/v7/workflows/pipeline') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, await v7.runPipeline(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    const v7WfAction = pathname.match(/^\/v1\/v7\/workflows\/(claim|phase|renew|cancel|resume|reconcile|uncertain|coordinator)$/);
    if (v7WfAction) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const act = v7WfAction[1] === 'phase' ? 'phase' : v7WfAction[1];
        sendJson(res, 200, v7.workflowAction({ ...body, action: act }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/workflows' || pathname === '/v1/v7/workflows/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); if (!body.action && pathname === '/v1/v7/workflows') body.action = 'claim'; sendJson(res, 200, v7.workflowAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    const v7WorkflowMatch = pathname.match(/^\/v1\/v7\/workflows\/([^/]+)$/);
    if (v7WorkflowMatch) {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      let id = ''; try { id = decodeURIComponent(v7WorkflowMatch[1]); } catch { id = ''; }
      sendJson(res, 200, v7.workflowAction({ action: 'status', taskId: id }));
      return;
    }
    if (pathname === '/v1/v7/routines/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v7.routineAction({ action: 'status' }));
      return;
    }
    const v7RoutineAlias = pathname.match(/^\/v1\/v7\/routines\/(candidate|outcome|approve|suspend|use|rollback)$/);
    if (v7RoutineAlias) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v7.routineAction({ ...body, action: v7RoutineAlias[1] })); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/routines/event' || pathname === '/v1/v7/routines/observe') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v7.observeEvent(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/routines/tools') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v7.toolsAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/routines') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v7.routineAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/events/normalize') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 256 * 1024); sendJson(res, 200, v7.normalizeEvent(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/redact') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 256 * 1024); sendJson(res, 200, v7.redact(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    const v7PlanAlias = pathname.match(/^\/v1\/v7\/plans\/(validate|create|execute|export|import|rollback|replay)$/);
    if (v7PlanAlias) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 512 * 1024); sendJson(res, 200, v7.planAction(body, v7PlanAlias[1])); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v7/plans') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 512 * 1024); sendJson(res, 200, v7.planAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    // ---- TV8-N-1225 additive V8 handlers (bearer; V8 mode default off, advisory field only) ----
    if (pathname === '/v1/v8/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v8.status());
      return;
    }
    if (pathname === '/v1/v8/router/decide') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const msg = body.message ?? body.routerMessage ?? body.v8 ?? body.notification ?? body;
        const facts = body.localFacts && typeof body.localFacts === 'object' && !Array.isArray(body.localFacts) ? body.localFacts : {};
        sendJson(res, 200, { ok: true, ...v8.consumeRouterDecision(msg, facts) });
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/policy') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 256 * 1024); sendJson(res, 200, v8.policyEvaluate(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/measure/compare') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 256 * 1024); sendJson(res, 200, v8.comparePairs(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/measure/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v8.mode, ...v8.measurement() });
      return;
    }
    if (pathname === '/v1/v8/quota/status') {
      if (!['GET', 'POST'].includes(req.method)) { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = req.method === 'POST' ? await readSmall(req, 128 * 1024) : {};
        sendJson(res, 200, v8.quotaStatus(body));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    const v8QuotaControl = pathname.match(/^\/v1\/v8\/quota\/controls?\/(cancel|select_alternative|select|continue_without_wait|continue|accept_target)$/);
    if (pathname === '/v1/v8/quota/control' || pathname === '/v1/v8/quota/controls' || v8QuotaControl) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v8.quotaControl(v8QuotaControl ? v8QuotaControl[1] : body.action, body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/sessions/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, ...v8.sessions.status(), mode: v8.mode });
      return;
    }
    const v8SessionAlias = pathname.match(/^\/v1\/v8\/sessions\/(prepare|verify|create|create_target|ready|commit|move|cancel|close|timeout|rollback|reconcile|late[-_]?ack|plan|get)$/);
    if (pathname === '/v1/v8/sessions' || pathname === '/v1/v8/sessions/action' || v8SessionAlias) {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 256 * 1024);
        const act = v8SessionAlias ? v8SessionAlias[1].replace('late_ack', 'lateAck').replace('late-ack', 'lateAck').replace('latack', 'lateAck') : body.action;
        sendJson(res, 200, await v8.sessionAction({ ...body, action: act || 'status' }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    const v8SessionGet = pathname.match(/^\/v1\/v8\/sessions\/([^/]+)$/);
    if (v8SessionGet) {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      let id = ''; try { id = decodeURIComponent(v8SessionGet[1]); } catch { id = ''; }
      sendJson(res, 200, await v8.sessionAction({ action: 'get', transferId: id }));
      return;
    }
    if (pathname === '/v1/v8/bundles/run' || pathname === '/v1/v8/bundle/run') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 512 * 1024); sendJson(res, 200, await v8.runBundle(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/routines/bundle') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 512 * 1024); sendJson(res, 200, await v8.runV7RoutineBundle(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/ownership/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v8.ownershipAction({ action: 'status' }));
      return;
    }
    if (pathname === '/v1/v8/ownership' || pathname === '/v1/v8/ownership/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v8.ownershipAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/schedule/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v8.scheduleAction({ action: 'status' }));
      return;
    }
    if (pathname === '/v1/v8/schedule' || pathname === '/v1/v8/schedule/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v8.scheduleAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/rollback-guard') {
      if (!['GET', 'POST'].includes(req.method)) { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = req.method === 'POST' ? await readSmall(req, 64 * 1024) : {}; sendJson(res, 200, v8.rollbackGuard(req.method === 'GET' ? 'status' : (body.action || 'degrade'), body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v8/memory/cache' || pathname === '/v1/v8/memory/transport') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, pathname.endsWith('/cache') ? v8.cacheAction(body) : v8.transportAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    // ---- TV9-N-1225 additive V9 handlers (bearer; V9 mode default off; V8/V7 preserved) ----
    if (pathname === '/v1/v9/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, v9.status());
      return;
    }
    if (pathname === '/v1/v9/router/decide') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = await readSmall(req, 128 * 1024);
        const msg = body.message ?? body.routerMessage ?? body.v9 ?? body.notification ?? body;
        const facts = body.localFacts && typeof body.localFacts === 'object' && !Array.isArray(body.localFacts) ? body.localFacts : {};
        sendJson(res, 200, { ok: true, ...v9.consumeRouterDecision(msg, facts) });
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/policy') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 512 * 1024); sendJson(res, 200, v9.policyEvaluate(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/docs') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      const tid = url.searchParams.get('templateId') || url.searchParams.get('template_id') || 'sidecar-readonly-v1';
      const r = v9.templateAction({ action: 'docs', templateId: tid });
      sendJson(res, 200, r);
      return;
    }
    const v9TemplateAlias = pathname.match(/^\/v1\/v9\/templates\/(list|generate|refresh|docs|manifest|info|drift|describe)$/);
    if (pathname === '/v1/v9/templates' || pathname === '/v1/v9/templates/action' || v9TemplateAlias) {
      if (!['GET', 'POST'].includes(req.method)) { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try {
        const body = req.method === 'POST' ? await readSmall(req, 256 * 1024) : {};
        const action = v9TemplateAlias ? v9TemplateAlias[1] : (req.method === 'GET' ? 'list' : body.action);
        sendJson(res, 200, v9.templateAction({ ...body, action: action || 'list' }));
      } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/report') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 256 * 1024); sendJson(res, 200, v9.reportAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/budget/plan') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v9.budgetPlan(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/budget/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v9.mode, ...v9.budget.status() }); return;
    }
    if (pathname === '/v1/v9/cost/estimate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v9.costEstimate(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/completion/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v9.mode, ...v9.completion.status() }); return;
    }
    if (pathname === '/v1/v9/completion' || pathname === '/v1/v9/completion/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v9.completionAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/retry/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v9.mode, ...v9.retry.status() }); return;
    }
    if (pathname === '/v1/v9/retry' || pathname === '/v1/v9/retry/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v9.retryAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/fixes/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v9.mode, ...v9.fixAction({ action: 'status' }) }); return;
    }
    if (pathname === '/v1/v9/fixes/apply') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, v9.fixAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/analysis/status') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      sendJson(res, 200, { ok: true, mode: v9.mode, ...v9.analysis.status() }); return;
    }
    if (pathname === '/v1/v9/analysis' || pathname === '/v1/v9/analysis/action') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = await readSmall(req, 128 * 1024); sendJson(res, 200, await v9.analysisAction(body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/v9/rollback-guard') {
      if (!['GET', 'POST'].includes(req.method)) { sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } }); return; }
      try { const body = req.method === 'POST' ? await readSmall(req, 64 * 1024) : {}; sendJson(res, 200, v9.rollbackGuard(req.method === 'GET' ? 'status' : (body.action || 'degrade'), body)); } catch (e) { sendHttpError(res, e); }
      return;
    }
    if (pathname === '/v1/responses') {
      // No Responses API adapter: state it explicitly instead of a generic 404.
      sendJson(res, 501, {
        error: {
          message: 'POST /v1/responses is not supported by NEX Autopilot; use POST /v1/chat/completions (OpenAI-compatible, streaming and tool_calls)',
          type: 'not_implemented',
          code: 'responses_not_supported',
        },
      }, { 'X-Should-Retry': 'false' });
      return;
    }
    if (pathname === '/v1/chat/completions') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, cfg.maxBodyBytes);
        if (cfg.v5DecisionEnabled === true) {
          const gate = v5.preDispatchChat(req, body);
          if (!gate.allow_dispatch) {
            sendJson(res, gate.status, gate.body, gate.headers);
            return;
          }
        }
        let gate6 = null;
        if (cfg.v6Mode && cfg.v6Mode !== 'off') {
          gate6 = v6.preDispatchChat(req, body);
          if (gate6.headers) for (const [k, v] of Object.entries(gate6.headers)) { try { res.setHeader(k, v); } catch {} }
          if (!gate6.allow) {
            sendJson(res, gate6.status, gate6.body, gate6.headers || {});
            return;
          }
        }
        let gate7 = null;
        if (cfg.v7Mode && cfg.v7Mode !== 'off') {
          gate7 = v7.preDispatchChat(req, body, { v6Observation: gate6?.observation || null });
          if (gate7.headers) for (const [k, v] of Object.entries(gate7.headers)) { try { res.setHeader(k, v); } catch {} }
          if (!gate7.allow) {
            sendJson(res, gate7.status, gate7.body, gate7.headers || {});
            return;
          }
        }
        let gate8 = null;
        if (cfg.v8Mode && cfg.v8Mode !== 'off') {
          gate8 = v8.preDispatchChat(req, body, { v6Observation: gate6?.observation || null, v7Observation: gate7?.observation || null, v7Notification: gate7?.notification || null });
          if (gate8.headers) for (const [k, v] of Object.entries(gate8.headers)) { try { res.setHeader(k, v); } catch {} }
          if (!gate8.allow) {
            sendJson(res, gate8.status, gate8.body, gate8.headers || {});
            return;
          }
        }
        if (cfg.v9Mode && cfg.v9Mode !== 'off') {
          const gate9 = v9.preDispatchChat(req, body, { v8Observation: gate8?.observation || null, v8Notification: gate8?.notification || null });
          if (gate9.headers) for (const [k, v] of Object.entries(gate9.headers)) { try { res.setHeader(k, v); } catch {} }
          if (!gate9.allow) {
            sendJson(res, gate9.status, gate9.body, gate9.headers || {});
            return;
          }
        }
        await handleChatCompletions(req, res, body, { runner, config: cfg, logger: log, crossSystem, v6 });
      } catch (e) {
        const err = sendHttpError(res, e);
        log.error('request failed', { code: err.code, status: err.statusCode });
      }
      return;
    }
    if (pathname === '/autopilot/status') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 200, runner.status());
      return;
    }
    if (pathname === '/autopilot/activity') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 8192));
        const activity = runner.recordActivity(body);
        sendJson(res, 200, { ok: true, activity });
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    if (pathname === '/autopilot/roster') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, Math.min(cfg.maxBodyBytes, 8192));
        const roster = runner.setRoster(body);
        sendJson(res, 200, { ok: true, roster });
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    if (pathname === '/autopilot/cancel') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { message: 'method not allowed', type: 'method_not_allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const body = await readJsonBody(req, cfg.maxBodyBytes, { allowEmpty: true });
        let cancelled = 0;
        const hasId = body && typeof body === 'object' && !Array.isArray(body)
          && Object.prototype.hasOwnProperty.call(body, 'id') && body.id !== undefined;
        if (hasId) {
          // An explicit id only ever targets that one task (by web task id or client correlation
          // id); an unknown/malformed id must never fall back to cancelling every pending task.
          if (typeof body.id !== 'string' || body.id.length < 1 || body.id.length > 100) {
            throw new HttpError(400, 'invalid_id', 'id must be a non-empty string up to 100 characters');
          }
          cancelled = runner.cancelById(body.id, 'cancelled_by_api') ? 1 : 0;
        } else {
          cancelled = runner.cancelAll('cancelled_by_api');
        }
        sendJson(res, 200, { ok: true, cancelled });
      } catch (e) {
        sendHttpError(res, e);
      }
      return;
    }
    sendJson(res, 404, { error: { message: 'not found', type: 'not_found', code: 'not_found' } });
  }

  const httpServer = http.createServer((req, res) => {
    handleRequest(req, res).catch(e => {
      const err = e instanceof HttpError ? e : new HttpError(500, 'internal_error', 'internal error');
      log.error('unhandled request error', { code: err.code, status: err.statusCode });
      if (res.headersSent) {
        try { res.end(); } catch {}
      } else {
        sendHttpError(res, err);
      }
    });
  });
  httpServer.on('clientError', (_err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
  });

  const wsServer = new WsServer({
    server: httpServer,
    path: '/bridge',
    maxPayload: cfg.maxBridgePayloadBytes,
    heartbeatMs: 30000,
  });
  wsServer.on('connection', (conn, req) => {
    const remote = req.socket && req.socket.remoteAddress;
    if (remote && !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(remote)) {
      conn.close(4403, 'loopback only');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      conn.close(4403, 'origin not allowed');
      return;
    }
    runner.attachConnection(conn, req);
  });

  let port = cfg.port;
  let started = false;
  const api = {
    config: cfg,
    runner,
    crossSystem,
    readCoalescer,
    v5,
    v6,
    v7,
    v8,
    v9,
    token: cfg.token,
    get port() { return port; },
    get url() { return `http://127.0.0.1:${port}`; },
    get bridgeUrl() { return `ws://127.0.0.1:${port}/bridge`; },
    async start() {
      if (started) return api;
      await new Promise((resolve, reject) => {
        const onError = err => reject(err);
        httpServer.once('error', onError);
        httpServer.listen(cfg.port, cfg.host, () => {
          httpServer.off('error', onError);
          resolve();
        });
      });
      port = httpServer.address().port;
      cfg.port = port;
      started = true;
      wsServer.startHeartbeat();
      log.info('sidecar listening', { host: cfg.host, port });
      return api;
    },
    async stop() {
      if (!started) return;
      started = false;
      runner.cancelAll('server_stopping');
      wsServer.close();
      await new Promise(resolve => {
        try { httpServer.close(() => resolve()); } catch { resolve(); }
        if (typeof httpServer.closeAllConnections === 'function') {
          // Close lingering keep-alive/SSE sockets after canceling tasks.
          setImmediate(() => httpServer.closeAllConnections());
        }
        const t = setTimeout(resolve, 2000);
        if (typeof t.unref === 'function') t.unref();
      });
    },
  };
  return api;
}
