import crypto from 'node:crypto';
import { HttpError } from './config.mjs';
import { classifyQuotaFailure, buildResetKnowledge, buildExhaustionNotice } from './quota-knowledge.mjs';
import {
  BASE_PROVIDER_IDS,
  PROVIDER_BY_ID,
  PROVIDERS,
  PROVIDER_CAPABILITY_OVERRIDES,
  PROVIDER_PROMPT_HARD_CAPS,
  PROVIDER_PROMPT_PROFILES,
  normalizeWebReply,
  estimateTokens,
  fitWebPrompt,
  modelList,
  parseWebReply,
  resolveModel,
  ToolProtocolError,
  validateMessages,
  validateTools,
} from './protocol.mjs';
import {
  CrossSystemManager,
  FALLBACK_SYSTEM_NEX,
  captureResponseSnapshot,
  fingerprintBody,
  mergeVisitedRoutes,
  parseIdempotencyKey,
  sendSnapshotReplay,
  traceResponseHeaders,
  visitedWebProviderSet,
} from './cross-system.mjs';

function providerPromptCap(config, providerId) {
  const caps = [];
  const envCap = config && config.providerPromptMaxChars && Number.isFinite(config.providerPromptMaxChars[providerId])
    ? config.providerPromptMaxChars[providerId]
    : null;
  if (envCap !== null) caps.push(envCap);
  const hardCap = Number.isFinite(PROVIDER_PROMPT_HARD_CAPS[providerId]) ? PROVIDER_PROMPT_HARD_CAPS[providerId] : null;
  if (hardCap !== null) caps.push(hardCap);
  return caps.length ? Math.min(...caps) : null;
}

function modelCapabilities(providerId) {
  const override = PROVIDER_CAPABILITY_OVERRIDES[providerId] || {};
  return {
    ...MODEL_CAPABILITIES,
    ...override,
    input: [...MODEL_CAPABILITIES.input],
    output: [...MODEL_CAPABILITIES.output],
  };
}

function callId() {
  return 'call_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
}

// Static capability declaration for every NEX web model. Values that the web chat UI does not
// expose (context window, max output, reasoning) stay null instead of being guessed.
export const MODEL_CAPABILITIES = Object.freeze({
  chat_completions: true,
  streaming: true,
  streaming_live: false,
  tools: true,
  structured_outputs: false,
  // Model Router's NEX adapter reads the camelCase alias; OpenAI-compatible clients read snake_case.
  structuredOutputs: false,
  tool_protocol: 'nex_json_tool_calls_v1',
  vision: false,
  reasoning: null,
  input: Object.freeze(['text']),
  output: Object.freeze(['text']),
});

// Web chats have no per-token API list price. Zero list price keeps free-only routing usable;
// real limits are the user's provider web UI plan limits (never bypassed).
const ZERO_LIST_PRICING = Object.freeze({
  inputPerMillion: 0,
  outputPerMillion: 0,
  cacheReadPerMillion: 0,
  source: 'web-chat-zero-list-price',
  note: 'No token billing through this Local API; provider web UI plan limits still apply',
});

const ROLE_HINTS = new Map(PROVIDERS.map(p => [p.id, p.roleHint]));

function modelQuotaView(runner, provider) {
  if (!runner || typeof runner.providerQuotaView !== 'function') return null;
  try { return runner.providerQuotaView(provider); } catch { return null; }
}

function modelAvailability(runner, provider) {
  if (!runner || typeof runner.isConnected !== 'function') return { state: 'unknown', reasons: [] };
  if (!runner.isConnected()) return { state: 'unavailable', reasons: ['extension_unavailable'] };
  const quota = runner && typeof runner.providerQuota === 'function' ? runner.providerQuota(provider) : null;
  const view = modelQuotaView(runner, provider);
  if (view && view.probe_ready) {
    return {
      state: 'degraded',
      reasons: ['probe_ready'],
      quota_state: view.state,
      eligible: false,
      probe_ready: true,
      limit_reached: false,
      next_eligible_at: null,
      retry_after_seconds: null,
      reset_at: null,
    };
  }
  if (view && !view.eligible) {
    const localLimit = view.reason === 'local_session_limit' || view.reason === 'local_daily_limit';
    const reasonCode = localLimit ? 'provider_limit_reached' : (view.reason || 'provider_limit_reached');
    return {
      state: 'unavailable',
      reasons: [reasonCode],
      quota_state: view.state,
      eligible: false,
      probe_ready: false,
      limit_reached: localLimit || view.state === 'LIMITED' || view.state === 'COOLDOWN',
      next_eligible_at: view.next_eligible_at || null,
      retry_after_seconds: Number.isFinite(view.retry_after_seconds) ? view.retry_after_seconds : null,
      reset_at: view.reset_at || null,
    };
  }
  if (quota && (quota.session.remaining === 0 || quota.daily.remaining === 0)) {
    return { state: 'unavailable', reasons: ['provider_limit_reached'], limit_reached: true };
  }
  if (typeof runner.isAtCapacity === 'function' && runner.isAtCapacity()) {
    return { state: 'degraded', reasons: ['too_many_tasks'], eligible: true, probe_ready: false, limit_reached: false };
  }
  return { state: 'available', reasons: [], eligible: true, probe_ready: false, limit_reached: false };
}

/**
 * OpenAI-compatible model list enriched with NEX capability, availability, quota and
 * concurrency metadata. Also carries the field names expected by Model Router's NEX adapter
 * (name, browser_model, available, context_window, max_output, pricing, capabilities.structuredOutputs,
 * input_modalities, output_modalities). Extra fields are additive; standard clients keep using
 * id/object/owned_by.
 */
function supportedProviderIds(runner) {
  return runner && typeof runner.supportedProviderIds === 'function'
    ? runner.supportedProviderIds()
    : BASE_PROVIDER_IDS;
}

export function getModelsResponse({ config = null, runner = null } = {}) {
  const base = modelList(supportedProviderIds(runner));
  const globalMax = config && Number.isFinite(config.promptMaxChars) ? config.promptMaxChars : null;
  return {
    object: 'list',
    data: base.map(m => {
      const availability = modelAvailability(runner, m.provider);
      const roleHint = ROLE_HINTS.get(m.provider) || null;
      const providerCap = providerPromptCap(config, m.provider);
      const effectiveMax = globalMax !== null ? (providerCap !== null ? Math.min(globalMax, providerCap) : globalMax) : providerCap;
      const quota = runner && typeof runner.providerQuota === 'function' ? runner.providerQuota(m.provider) : null;
      const quotaStatus = modelQuotaView(runner, m.provider);
      const concurrency = runner && typeof runner.concurrency === 'function' ? runner.concurrency() : null;
      const available = !(quotaStatus && quotaStatus.probe_ready) && availability.state !== 'unavailable';
      const probeReady = availability.probe_ready === true || quotaStatus?.probe_ready === true;
      const limitReached = availability.limit_reached === true || quotaStatus?.state === 'LIMITED' || quotaStatus?.state === 'COOLDOWN';
      return {
        ...m,
        name: m.label,
        object: 'model',
        browser_model: true,
        role_hint: roleHint,
        // The model definition is enabled; live extension/quota/capacity state is reported in
        // `available`, top-level `availability`, `quota_state` and `nex.quota_status`.
        status: 'active',
        available,
        availability: availability.state,
        quota_state: quotaStatus?.state || null,
        eligible: quotaStatus ? !!quotaStatus.eligible : available,
        auto_eligible: quotaStatus ? !!quotaStatus.auto_eligible : available,
        probe_ready: probeReady,
        limit_reached: limitReached,
        next_eligible_at: quotaStatus?.next_eligible_at || availability.next_eligible_at || null,
        retry_after_seconds: Number.isFinite(quotaStatus?.retry_after_seconds)
          ? quotaStatus.retry_after_seconds
          : (Number.isFinite(availability.retry_after_seconds) ? availability.retry_after_seconds : null),
        quota_group: quotaStatus?.quota_group || null,
        context_window: null,
        context_length: null,
        max_output: null,
        pricing: { ...ZERO_LIST_PRICING },
        input_modalities: ['text'],
        output_modalities: ['text'],
        capabilities: modelCapabilities(m.provider),
        nex: {
          schema: 'nex.localapi.model.v1',
          provider: m.provider,
          role_hint: roleHint,
          availability,
          quota,
          quota_status: quotaStatus,
          quota_state: quotaStatus?.state || null,
          eligible: quotaStatus ? !!quotaStatus.eligible : available,
          auto_eligible: quotaStatus ? !!quotaStatus.auto_eligible : available,
          probe_ready: probeReady,
          limit_reached: limitReached,
          concurrency,
          prompt: {
            max_chars: globalMax,
            provider_max_chars: providerCap,
            effective_max_chars: effectiveMax,
            max_reply_chars: config && Number.isFinite(config.maxReplyChars) ? config.maxReplyChars : null,
            profile: PROVIDER_PROMPT_PROFILES[m.provider] || 'default',
          },
          request_timeout_ms: config && Number.isFinite(config.requestTimeoutMs) ? config.requestTimeoutMs : null,
          usage_estimated: true,
          streaming_replay: true,
          native_token_streaming: false,
        },
      };
    }),
  };
}

/**
 * GET /v1/health body (public, no secrets). Compatible with Model Router's NEX adapter health
 * probe (`backendAvailable`) and the existing sidecar health fields.
 */
export function getHealthResponse({ config = null, runner = null } = {}) {
  const connected = !!(runner && typeof runner.isConnected === 'function' && runner.isConnected());
  return {
    ok: true,
    service: 'nex-autopilot-sidecar',
    version: config && typeof config.version === 'string' ? config.version : null,
    local_api: 'nex-multichat-local-api-compatible',
    api_version: 'v1',
    backend: 'nex-autopilot-webchat',
    backendAvailable: connected,
    extensionConnected: connected,
    capabilities: {
      models: true,
      chat_completions: true,
      providers: true,
      capabilities: true,
      usage: true,
      jobs: true,
      events: true,
      cancellation: true,
      tool_calling: true,
      structured_outputs: false,
      native_token_streaming: false,
      sse_replay_streaming: true,
      quota: true,
      quota_schema: 'nex.multichat.quota.v1',
      cross_system_fallback: config && config.fallbackMode === 'strict' ? 'strict' : 'auto',
      api_fallback_enabled: !!(config && config.apiFallback && config.apiFallback.enabled),
      api_fallback_models: config && config.apiFallback && config.apiFallback.enabled && Array.isArray(config.apiFallback.models)
        ? [...config.apiFallback.models]
        : [],
    },
  };
}

/** GET /v1/providers body: each logged-in web chat provider and its live availability. */
export function getProvidersResponse({ runner = null } = {}) {
  const connected = !!(runner && typeof runner.isConnected === 'function' && runner.isConnected());
  const ids = new Set(supportedProviderIds(runner));
  return {
    object: 'list',
    data: PROVIDERS.filter(p => ids.has(p.id)).map(p => {
      const quota = runner && typeof runner.providerQuota === 'function' ? runner.providerQuota(p.id) : null;
      const view = modelQuotaView(runner, p.id);
      const legacyLimit = !!(quota && (quota.session.remaining === 0 || quota.daily.remaining === 0));
      const probeReady = view?.probe_ready === true;
      const limitReached = legacyLimit || !!(view && !view.probe_ready && (view.state === 'LIMITED' || view.state === 'COOLDOWN' || view.reason === 'local_session_limit' || view.reason === 'local_daily_limit'));
      const unavailable = !!(view && !view.eligible && !limitReached && !probeReady);
      const available = connected && !!view && view.eligible && !limitReached;
      return {
        id: p.id,
        object: 'provider',
        name: p.label,
        model: p.model,
        role_hint: p.roleHint,
        kind: 'browser-webchat',
        browser_model: true,
        owned_by: 'nex-web',
        connected,
        available,
        status: !connected ? 'offline' : (limitReached ? 'quota_exhausted' : (probeReady ? 'degraded' : (unavailable ? (view?.state || 'unavailable').toLowerCase() : 'available'))),
        quota,
        quota_state: view?.state || null,
        eligible: view ? !!view.eligible : available,
        probe_ready: probeReady,
        limit_reached: limitReached,
        next_eligible_at: view?.next_eligible_at || null,
        retry_after_seconds: Number.isFinite(view?.retry_after_seconds) ? view.retry_after_seconds : null,
        quota_group: view?.quota_group || null,
        quota_status: view,
      };
    }),
  };
}

/** GET /v1/capabilities[?model=nex-web/...] body. */
export function getCapabilitiesResponse({ config = null, runner = null, model = null } = {}) {
  const models = getModelsResponse({ config, runner }).data;
  const protocol = {
    chat_completions: '/v1/chat/completions',
    streaming: 'sse_replay_after_completion',
    native_token_streaming: false,
    tools: 'nex_json_tool_calls_v1',
    structured_outputs: false,
  };
  if (model) {
    const found = models.find(m => m.id === model);
    if (!found) throw new HttpError(404, 'model_not_found', 'unknown NEX web model');
    return {
      object: 'capabilities',
      backend: 'nex-autopilot-webchat',
      model: found.id,
      provider: found.provider,
      capabilities: found.capabilities,
      availability: found.nex.availability,
      quota: found.nex.quota,
      quota_status: found.nex.quota_status,
      quota_state: found.nex.quota_state,
      eligible: found.nex.eligible,
      auto_eligible: found.nex.auto_eligible,
      probe_ready: found.nex.probe_ready,
      limit_reached: found.nex.limit_reached,
      next_eligible_at: found.next_eligible_at,
      retry_after_seconds: found.retry_after_seconds,
      route_reason: found.nex.quota_status?.route_reason || null,
      protocol,
    };
  }
  return {
    object: 'capabilities',
    backend: 'nex-autopilot-webchat',
    protocol,
    data: models.map(m => ({
      id: m.id,
      provider: m.provider,
      capabilities: m.capabilities,
      availability: m.nex.availability,
      quota: m.nex.quota,
      quota_status: m.nex.quota_status,
      quota_state: m.nex.quota_state,
      eligible: m.nex.eligible,
      auto_eligible: m.nex.auto_eligible,
      probe_ready: m.nex.probe_ready,
      limit_reached: m.nex.limit_reached,
      next_eligible_at: m.next_eligible_at,
      retry_after_seconds: m.retry_after_seconds,
    })),
  };
}

/**
 * GET /v1/usage body. Real billing token usage is not exposed by web chat UIs, so `usage` stays
 * null; task/quota counters are local sanitized metadata only.
 */
export function getUsageResponse({ config = null, runner = null } = {}) {
  if (!runner || typeof runner.status !== 'function') {
    return { object: 'usage', backend: 'nex-autopilot-webchat', usage: null, usage_note: 'runner not attached' };
  }
  const st = runner.status();
  const quota = {};
  const ids = new Set(supportedProviderIds(runner));
  for (const p of PROVIDERS) {
    if (!ids.has(p.id)) continue;
    quota[p.id] = typeof runner.providerQuota === 'function' ? runner.providerQuota(p.id) : null;
  }
  return {
    object: 'usage',
    backend: 'nex-autopilot-webchat',
    usage: null,
    usage_note: 'Web chat UIs do not expose real billing token usage. Completion usage fields are character-based estimates; task/quota counters here are sanitized local metadata.',
    request_timeout_ms: config && Number.isFinite(config.requestTimeoutMs) ? config.requestTimeoutMs : null,
    tasks: {
      pending: st.pendingRequests,
      recent: st.recentTasks.length,
      max_concurrent_tasks: st.limits.maxConcurrentTasks,
    },
    concurrency: st.concurrency,
    limits: st.limits,
    providerUsage: st.providerUsage,
    quota,
    quota_schema: 'nex.multichat.quota.v1',
    quota_summary: st.quota_summary || null,
    quota_state: runner && typeof runner.quotaStatus === 'function' ? runner.quotaStatus() : null,
  };
}

/**
 * GET /v1/quota[?model=...] and /v1/quota/:model contract response.
 * Versioned, additive, sanitized quota/eligibility contract for Model Router and UI consumers.
 */
export function getQuotaResponse({ config = null, runner = null, ref = null } = {}) {
  if (!runner || typeof runner.quotaStatus !== 'function') {
    throw new HttpError(503, 'quota_unavailable', 'quota state is not available');
  }
  const status = runner.quotaStatus();
  const common = {
    schema: status.schema,
    schema_version: status.schema_version,
    generated_at: status.generated_at,
    connected: status.connected,
    persistence: status.persistence,
    state_file: status.state_file,
    recovered_reservations: status.recovered_reservations,
  };
  if (ref) {
    const found = typeof runner.quotaView === 'function' ? runner.quotaView(ref) : null;
    if (!found) throw new HttpError(404, 'quota_model_not_found', 'unknown quota provider/model reference');
    return {
      ...common,
      object: 'quota.model',
      provider: found.provider,
      quota_group: found.view.quota_group,
      model: found.view,
      routing_hint: found.view.eligible
        ? (found.view.state === 'DEGRADED' ? 'probe_ready' : 'eligible')
        : (found.view.state === 'LIMITED' || found.view.state === 'COOLDOWN' ? 'LIMIT_REACHED' : found.view.reason),
    };
  }
  return {
    ...status,
    object: 'quota.status',
    contract: {
      schema: status.schema,
      schema_version: status.schema_version,
      auth: 'Authorization: Bearer <local token from runtime token file>',
      endpoint: 'GET /v1/quota (optional ?model=nex-web/<id>) or GET /v1/quota/{model-or-provider}',
      stability: 'versioned additive fields; legacy /v1/models nex.quota and /v1/usage quota stay compatible',
      states: ['AVAILABLE', 'LIMITED', 'COOLDOWN', 'DEGRADED', 'UNAVAILABLE', 'UNKNOWN'],
      eligibility_semantics: 'eligible=true means state AVAILABLE and safe for automatic selection/fallback. DEGRADED + probe_ready=true means a controlled single probe is allowed only when that model is explicitly requested (or sent manually to /v1/chat/completions); never use probe-ready models as automatic fallback.',
      retry_semantics: 'Honor next_eligible_at/retry_after_seconds/probe_after_at. Never replay a sent/uncertain side-effecting request. LIMITED/COOLDOWN/UNKNOWN/UNAVAILABLE models are registered with eligible=false.',
      router_usage: 'Select only eligible=true; prefer highest quota_score among capability-compatible models; on LIMIT_REACHED honor Retry-After. Optionally issue one explicit low-cost probe to a probe_ready model.',
      state_file_note: status.persistence === 'atomic_json_file' ? 'Atomic JSON persistence in the NEX runtime directory; basename only, never credentials.' : 'Memory-only mode.',
      fallback_contract: {
        schema: 'v23.fallbackTrace.v1',
        modes: ['auto', 'strict'],
        headers: ['x-fallback-request-id', 'x-request-id', 'x-nex-task-id', 'x-correlation-id', 'x-fallback-origin', 'x-fallback-hop', 'x-fallback-max-hops', 'x-fallback-visited', 'x-fallback-mode', 'idempotency-key'],
        response_headers: ['x-fallback-mode', 'x-fallback-origin', 'x-fallback-hop', 'x-fallback-max-hops', 'x-fallback-visited', 'x-fallback-used', 'x-fallback-request-id', 'x-nex-fallback-kind', 'x-nex-api-model', 'x-nex-api-actual-model', 'x-nex-api-visited-routes'],
        hop_limit_default: 1,
        hop_limit_hard_max: 3,
        api_fallback_enabled: !!(config && config.apiFallback && config.apiFallback.enabled),
        api_fallback_models: config && config.apiFallback && config.apiFallback.enabled && Array.isArray(config.apiFallback.models) ? [...config.apiFallback.models] : [],
        single_quota_authority: 'NEX owns web quotas (/v1/quota nex.multichat.quota.v1); Model Router owns API quotas; NEX never reserves Router API windows locally.',
      },
    },
  };
}

export const CORRELATION_ID_RE = /^[A-Za-z0-9_.:@/-]{1,100}$/;

/**
 * Optional Model Router correlation headers. `X-NEX-Task-Id` (or standard `X-Request-Id`)
 * identifies the caller's task for status/cancel; `X-NEX-Agent-Id` (or `X-Agent-Id`) identifies
 * the calling agent. Metadata only - never part of the web prompt.
 */
export function readCorrelationHeaders(req) {
  const headers = (req && req.headers) || {};
  const pick = (names, code) => {
    for (const name of names) {
      const raw = headers[name];
      if (raw === undefined) continue;
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (typeof value === 'string' && CORRELATION_ID_RE.test(value.trim())) return value.trim();
      throw new HttpError(400, code, `invalid ${name} header`);
    }
    return null;
  };
  return {
    clientTaskId: pick(['x-nex-task-id', 'x-request-id'], 'invalid_task_id'),
    agentId: pick(['x-nex-agent-id', 'x-agent-id'], 'invalid_agent_id'),
  };
}

export function normalizeChatRequest(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_request', 'JSON body must be an object');
  }
  const modelInfo = resolveModel(body.model);
  if (!modelInfo) throw new HttpError(404, 'model_not_found', 'unknown NEX web model');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new HttpError(400, 'invalid_stream', 'stream must be boolean');
  }
  if (body.response_format !== undefined && body.response_format !== null) {
    throw new HttpError(400, 'unsupported_structured_output', 'response_format is not supported by NEX web chat models');
  }
  const stream = body.stream === true;
  const includeUsage = stream && body.stream_options && body.stream_options.include_usage === true;
  const messages = validateMessages(body.messages);
  let tools = validateTools(body.tools);
  if (tools.length && modelCapabilities(modelInfo.id).tools !== true) {
    throw new HttpError(400, 'tools_not_supported', 'model does not support tool calls through this bridge');
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const name = body.tool_choice.function && body.tool_choice.function.name;
    const match = tools.filter(t => t.name === name);
    if (!match.length) throw new HttpError(400, 'invalid_tool_choice', 'tool_choice references an unknown tool');
    tools = match;
  } else if (body.tool_choice === 'none') {
    tools = [];
  }
  // Context management: keep protected system/developer instructions, the latest user message
  // and the tool protocol intact; if the composed prompt would exceed the configured web
  // composer limit, compact older/tool history explicitly (inline markers + notice line) and
  // return a sanitized report for response headers/logs. Never silently truncates.
  // An optional per-provider cap (or measured hard web-UI composer cap) can only lower the
  // effective limit; protected content that cannot fit fails closed with 413 prompt_too_large.
  const composed = composePrompt(modelInfo, messages, tools, config);
  return {
    modelInfo, model: body.model, stream, includeUsage, messages, tools,
    prompt: composed.prompt, context: composed.context, profile: composed.profile,
  };
}

function composePrompt(modelInfo, messages, tools, config) {
  const providerCap = providerPromptCap(config, modelInfo.id);
  const effectiveMaxChars = providerCap !== null ? Math.min(config.promptMaxChars, providerCap) : config.promptMaxChars;
  const profile = PROVIDER_PROMPT_PROFILES[modelInfo.id] || 'default';
  const fitted = fitWebPrompt(messages, tools, { maxChars: effectiveMaxChars, profile });
  return { prompt: fitted.prompt, context: fitted.report, profile, effectiveMaxChars };
}

function contextHeaders(context) {
  if (!context || !context.truncated) return {};
  const stats = {
    omittedMessages: context.omittedMessages,
    shortenedToolResults: context.shortenedToolResults,
    shortenedMessages: context.shortenedMessages,
    omittedChars: context.omittedChars,
    shortenedChars: context.shortenedChars,
    originalChars: context.originalChars,
    finalChars: context.finalChars,
    maxChars: context.maxChars,
  };
  return {
    'X-NEX-Context-Truncated': 'true',
    'X-NEX-Context-Report': JSON.stringify(stats),
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sseData(res, obj) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function httpErrorFrom(e) {
  if (e instanceof HttpError) return e;
  if (e instanceof ToolProtocolError) return new HttpError(422, 'invalid_tool_protocol', e.message);
  if (e && e.name === 'AbortError') return new HttpError(499, 'client_aborted', 'request aborted by client');
  return new HttpError(500, 'internal_error', 'internal error');
}

function retryAfterFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  let seconds = null;
  if (typeof meta.retry_after_seconds === 'number' && Number.isFinite(meta.retry_after_seconds) && meta.retry_after_seconds >= 0) {
    seconds = Math.ceil(meta.retry_after_seconds);
  } else if (typeof meta.retry_after_seconds === 'string' && /^\d+$/.test(meta.retry_after_seconds.trim())) {
    seconds = Number(meta.retry_after_seconds.trim());
  }
  if (seconds === null) {
    for (const key of ['next_eligible_at', 'requested_next_eligible_at', 'next_probe_at']) {
      if (typeof meta[key] === 'string' && meta[key].trim()) {
        const ms = Date.parse(meta[key]);
        if (Number.isFinite(ms) && ms > Date.now()) {
          const candidate = Math.ceil((ms - Date.now()) / 1000);
          if (seconds === null || candidate < seconds) seconds = candidate;
        }
      }
    }
  }
  return seconds === null ? null : Math.max(0, Math.min(seconds, 365 * 24 * 3600));
}

export function sendHttpError(res, e) {
  const err = httpErrorFrom(e);
  const safe = {
    message: err.message || 'internal error',
    type: err.code,
    code: err.code,
  };
  const headers = { 'X-Should-Retry': 'false' };
  if (err.extra && Object.keys(err.extra).length) {
    safe.meta = err.extra;
    // Retry-After is only safe before any web/API send and only for quota/limit errors. A
    // sent/uncertain task or a policy/loop error (e.g. 508) stays non-retryable without Retry-After.
    const retryEligible = err.extra.limit_reached === true
      || err.extra.failure_category === 'quota'
      || (err.extra.failure_category === 'local_budget' || err.extra.local_budget === true);
    if (err.extra.sent !== true && retryEligible) {
      const retryAfter = retryAfterFromMeta(err.extra);
      if (retryAfter !== null) headers['Retry-After'] = String(retryAfter);
      if (err.extra.limit_reached === true) headers['X-NEX-Limit-Reached'] = 'true';
      if (typeof err.extra.next_eligible_at === 'string') headers['X-NEX-Next-Eligible-At'] = err.extra.next_eligible_at;
      if (typeof err.extra.fallback_reason === 'string') headers['X-NEX-Fallback-Reason'] = err.extra.fallback_reason.slice(0, 300);
    }
  }
  // A web prompt may already have been sent to the provider. OpenCode/AI SDK honors this
  // header and will not auto-retry the request (no duplicate web sends). Task-level failures
  // also use non-retryable 422 status for other clients; 503/429 remain for pre-dispatch
  // admission errors (extension unavailable / capacity).
  if (err.code === 'queue_timeout' || (err.code === 'too_many_tasks' && err.extra?.queue_full === true)) {
    headers['X-Should-Retry'] = 'true';
    headers['Retry-After'] = String(Math.max(1, Math.min(60, Math.ceil(Number(err.extra?.retry_after_seconds) || 1))));
    headers['X-NEX-Queue-Backpressure'] = 'true';
  }
  sendJson(res, err.statusCode, { error: safe }, headers);
  return err;
}

/**
 * Handle POST /v1/chat/completions. Body is already parsed.
 */
function fallbackHeaders(route, apiResult = null) {
  if (!route || !route.fallback_used) return {};
  const h = {
    'X-NEX-Fallback-Used': 'true',
    'X-NEX-Requested-Model': String(route.requested_model || ''),
    'X-NEX-Served-Model': String(route.selected_model || ''),
    'X-NEX-Route-Reason': String(route.route_reason || '').slice(0, 300),
    'X-NEX-Requested-State': String(route.requested_state || 'UNKNOWN').slice(0, 40),
    'X-NEX-Limit-Reached': route.requested_limit_reached || route.fallback_used ? 'true' : 'false',
  };
  if (route.requested_next_eligible_at) {
    h['X-NEX-Requested-Next-Eligible-At'] = String(route.requested_next_eligible_at).slice(0, 48);
  }
  if (Number.isFinite(route.requested_retry_after_seconds)) {
    h['X-NEX-Requested-Retry-After'] = String(Math.max(0, Math.ceil(route.requested_retry_after_seconds)));
  }
  if (route.fallback_reason) h['X-NEX-Fallback-Reason'] = String(route.fallback_reason).slice(0, 300);
  if (route.fallback_kind === 'api' || apiResult) {
    const actual = apiResult?.actualModel || route.selected_actual_model || route.selected_model || '';
    const apiModel = apiResult?.apiModel || route.selected_model || '';
    h['X-NEX-Fallback-Kind'] = 'api';
    h['X-NEX-Served-Model'] = String(actual).slice(0, 200);
    h['X-NEX-API-Model'] = String(apiModel).slice(0, 120);
    h['X-NEX-API-Actual-Model'] = String(actual).slice(0, 200);
    h['X-NEX-API-Visited-Routes'] = mergeVisitedRoutes([], apiResult?.routerVisitedRoutes || route.router_visited_routes || []).join(',').slice(0, 4000);
  } else {
    h['X-NEX-Fallback-Kind'] = 'web';
  }
  return h;
}

function strictModeQuotaError(err, provider, runner) {
  const meta = err && typeof err === 'object' && err.extra && typeof err.extra === 'object' ? err.extra : {};
  let view = null;
  try { view = runner && typeof runner.providerQuotaView === 'function' ? runner.providerQuotaView(provider) : null; } catch {}
  if (meta.failure_category === 'quota' && meta.sent !== true && meta.uncertain !== true && meta.local_budget !== true) {
    const reason = meta.reason || meta.code || view?.reason || 'quota_limited';
    const retryAfter = Number.isFinite(meta.retry_after_seconds)
      ? meta.retry_after_seconds
      : (Number.isFinite(view?.retry_after_seconds) ? view.retry_after_seconds : null);
    const nextEligible = view?.next_eligible_at || meta.next_eligible_at || null;
    return new HttpError(view?.state === 'UNAVAILABLE' ? 503 : 429, view?.state === 'UNAVAILABLE' ? 'provider_unavailable' : 'provider_limit_reached',
      `${provider} is quota-limited in strict mode: ${reason}`, {
        provider,
        state: meta.state || view?.state || 'LIMITED',
        reason,
        eligible: false,
        next_eligible_at: nextEligible,
        retry_after_seconds: retryAfter,
        reset_at: meta.reset_at || view?.reset_at || null,
        reset_kind: meta.reset_kind || view?.reset_kind || null,
        quota_group: view?.quota_group || null,
        window: view?.window || null,
        limit: view?.limit ?? null,
        remaining: view?.remaining ?? null,
        limit_reached: true,
        local_budget: false,
        quota: true,
        failover_safe: false,
        failure_category: 'quota',
        sent: false,
        uncertain: false,
        fallback_mode: 'strict',
        strict_mode: true,
      });
  }
  if (err && typeof err === 'object') {
    if (!err.extra || typeof err.extra !== 'object') err.extra = {};
    err.extra.fallback_mode = 'strict';
    err.extra.strict_mode = true;
  }
  return err;
}

function buildApiFallbackRoute(reqView, res, requestedModel, requestedProvider, webErr) {
  const state = reqView?.state || 'UNKNOWN';
  const reason = reqView?.reason || 'no_eligible_web_model';
  const actual = res.actualModel || res.servedModel || res.apiModel;
  return {
    requested_model: requestedModel,
    requested_provider: requestedProvider,
    requested_state: state,
    requested_reason: reason,
    requested_next_eligible_at: reqView?.next_eligible_at || null,
    requested_retry_after_seconds: Number.isFinite(reqView?.retry_after_seconds) ? reqView.retry_after_seconds : null,
    requested_quota_group: reqView?.quota_group || null,
    requested_window: reqView?.window || null,
    requested_limit: reqView?.limit ?? null,
    requested_remaining: reqView?.remaining ?? null,
    requested_reset_at: reqView?.reset_at || null,
    requested_limit_reached: true,
    selected_provider: 'model-router-api',
    selected_model: res.apiModel,
    selected_actual_model: actual,
    selected_actual_provider: res.actualProvider || null,
    selected_probe: false,
    fallback_used: true,
    fallback_kind: 'api',
    fallback_reason: `no eligible NEX web model; allowed API fallback ${res.apiModel} served ${actual}`,
    route_reason: `fallback_selected_allowed_api_router;requested_${state.toLowerCase()}:${reason}`,
    router_visited_routes: mergeVisitedRoutes([], res.routerVisitedRoutes || res.visitedRoutes || []),
    api_fallback: {
      api_model: res.apiModel,
      actual_model: res.actualModel,
      actual_provider: res.actualProvider || null,
      http_status: res.httpStatus,
      router_meta: res.routerMeta || null,
      visited_routes: res.visitedRoutes || [],
      elapsed_ms: res.elapsedMs ?? null,
      web_error_code: webErr?.code || null,
    },
    candidates_considered: [],
    eligible_candidates: 0,
  };
}

function buildApiFallbackError(apiErr, webErr, reqView, requestedModel, requestedProvider, nowMs) {
  const webMeta = webErr && typeof webErr === 'object' && webErr.extra && typeof webErr.extra === 'object' ? webErr.extra : {};
  const quotaLike = apiErr.failure_category === 'quota' || apiErr.limit_reached === true;
  const rawTimes = quotaLike
    ? [apiErr.next_eligible_at, reqView?.next_eligible_at, webMeta.next_eligible_at, webMeta.requested_next_eligible_at]
    : [apiErr.next_eligible_at];
  const futureMs = [];
  for (const raw of rawTimes) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > nowMs) futureMs.push(ms);
  }
  const soonest = futureMs.length ? Math.min(...futureMs) : null;
  const retryCandidates = (quotaLike
    ? [apiErr.retry_after_seconds, reqView?.retry_after_seconds, webMeta.retry_after_seconds, webMeta.requested_retry_after_seconds]
    : [apiErr.retry_after_seconds]).filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  let retryAfter = soonest !== null ? Math.ceil((soonest - nowMs) / 1000) : null;
  if (retryAfter === null && retryCandidates.length) retryAfter = Math.min(...retryCandidates);
  const nextEligibleAt = soonest !== null
    ? new Date(soonest).toISOString()
    : (apiErr.next_eligible_at || (quotaLike ? (reqView?.next_eligible_at || webMeta.next_eligible_at || null) : null));
  const status = Number.isInteger(apiErr.status) ? apiErr.status : 503;
  const code = typeof apiErr.code === 'string' && apiErr.code ? apiErr.code : 'api_fallback_unavailable';
  const limitReached = quotaLike || apiErr.failure_category === 'quota';
  const meta = {
    ...apiErr,
    requested_model: requestedModel,
    requested_provider: requestedProvider,
    requested_state: reqView?.state || 'UNKNOWN',
    requested_reason: reqView?.reason || 'no_eligible_web_model',
    requested_next_eligible_at: reqView?.next_eligible_at || null,
    requested_retry_after_seconds: Number.isFinite(reqView?.retry_after_seconds) ? reqView.retry_after_seconds : null,
    requested_quota_group: reqView?.quota_group || null,
    requested_limit_reached: true,
    next_eligible_at: nextEligibleAt || null,
    retry_after_seconds: quotaLike ? retryAfter : (apiErr.retry_after_seconds ?? null),
    limit_reached: limitReached,
    fallback_used: false,
    fallback_mode: 'auto',
    api_fallback_attempted: true,
    api_fallback: {
      attempted: true,
      skipped_reason: null,
      model: apiErr.api_model_requested || null,
      actual_model: apiErr.actual_model || null,
      http_status: apiErr.router_status ?? null,
      router_code: apiErr.router_code || null,
      visited_routes: Array.isArray(apiErr.visited_routes) ? apiErr.visited_routes : [],
      cooldown_cached: apiErr.cooldown_cached === true,
    },
    web_error_code: webErr?.code || null,
  };
  return new HttpError(status, code, apiErr.message || 'API fallback failed', meta);
}

/**
 * Handle POST /v1/chat/completions. Body is already parsed.
 */
export async function handleChatCompletions(req, res, body, { runner, config, logger = null, crossSystem = null, v6 = null } = {}) {
  const xs = crossSystem || new CrossSystemManager({ config, logger });
  const capture = captureResponseSnapshot(res);
  let idemKey = null;
  let idemFingerprint = null;
  let idemActive = false;
  const idemErrorToHttp = e => {
    if (e instanceof HttpError) return e;
    if (e && (e.name === 'IdempotencyStoreError' || /^idempotency_/.test(String(e.code || '')))) {
      return new HttpError(e.statusCode || 503, e.code || 'idempotency_store_unavailable', e.message || 'idempotency store unavailable', { ...(e.extra || {}), failover_safe: false });
    }
    return e;
  };
  let trace = null;
  let strictMode = false;
  let corr = { clientTaskId: null, agentId: null };
  let queueInfo = null;
  let headersStarted = false;
  let finalFailure = null;
  let onCloseHandler = null;
  let onCloseRegistered = false;
  let visitedExtra = [];
  let fallbackUsedFlag = false;

  const setTraceHeaders = () => {
    if (!trace) return;
    try {
      const headers = traceResponseHeaders(trace, { extraVisited: visitedExtra, fallbackUsed: fallbackUsedFlag });
      for (const [k, v] of Object.entries(headers)) {
        if (typeof v === 'string') res.setHeader(k, v);
      }
    } catch {}
  };

  try {
    corr = readCorrelationHeaders(req);
    const traceParsed = xs.parseInboundTrace(req.headers);
    if (!traceParsed.ok) {
      if (traceParsed.trace) {
        trace = traceParsed.trace;
        setTraceHeaders();
      }
      throw new HttpError(traceParsed.status, traceParsed.code, traceParsed.message, traceParsed.trace ? {
        hop: traceParsed.trace.hop,
        max_hops: traceParsed.trace.maxHops,
        visited: traceParsed.trace.visited,
        fallback_mode: traceParsed.trace.mode,
        fallback_origin: traceParsed.trace.origin,
      } : {});
    }
    trace = { ...traceParsed.trace };
    if (!corr.clientTaskId && trace.requestId) corr = { ...corr, clientTaskId: trace.requestId };
    if (!corr.agentId && trace.agentId) corr = { ...corr, agentId: trace.agentId };
    const logicalRequestId = corr.clientTaskId || trace.requestId || `nexreq_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    trace.requestId = logicalRequestId;
    trace.correlationId = trace.correlationId || logicalRequestId;
    if (!trace.agentId && corr.agentId) trace.agentId = corr.agentId;
    strictMode = trace.mode === 'strict';
    setTraceHeaders();

    const idemParsed = parseIdempotencyKey(req.headers);
    if (!idemParsed.ok) {
      throw new HttpError(idemParsed.status, idemParsed.code, idemParsed.message, { fallback_mode: trace.mode });
    }
    const rawProjectHeader = req.headers['x-nex-project-id'] ?? req.headers['x-project-id'];
    let idemProjectId = null;
    if (rawProjectHeader !== undefined) {
      if (typeof rawProjectHeader !== 'string' || !/^[A-Za-z0-9_.:@\/-]{1,100}$/.test(rawProjectHeader)) {
        throw new HttpError(400, 'invalid_project_id', 'X-NEX-Project-Id must be 1..100 printable identifier characters', { fallback_mode: trace.mode });
      }
      idemProjectId = rawProjectHeader;
    }
    const idemAuthorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    idemKey = idemParsed.key;
    if (idemKey) {
      idemFingerprint = fingerprintBody(body);
      let begin;
      try {
        begin = xs.beginIdempotency({
          key: idemKey,
          bodyFingerprint: idemFingerprint,
          authorization: idemAuthorization,
          identity: idemProjectId || '',
          agentId: corr.agentId,
          projectId: idemProjectId,
          model: typeof body?.model === 'string' ? body.model : null,
          requestId: logicalRequestId,
        });
      } catch (e) {
        throw idemErrorToHttp(e);
      }
      if (begin.mode === 'replay') {
        sendSnapshotReplay(res, begin.snapshot);
        return;
      }
      if (begin.mode === 'conflict') {
        throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key was already used with a different request, identity, project, model or authorization scope', {
          idempotency_conflict: true, idempotency_state: 'conflict', failover_safe: false, fallback_mode: trace.mode,
        });
      }
      if (begin.mode === 'in_progress') {
        throw new HttpError(409, 'idempotency_in_progress', 'a request with this Idempotency-Key is already in progress', {
          idempotency_in_progress: true, idempotency_state: 'in_progress', idempotency_reconcile: begin.reconcile || null, failover_safe: false, retryable: false, automatic_resend_allowed: false, fallback_mode: trace.mode,
        });
      }
      if (begin.mode === 'uncertain') {
        throw new HttpError(409, 'idempotency_result_uncertain', 'previous request with this Idempotency-Key may have reached a provider and was not confirmed; automatic retry is blocked', {
          idempotency_state: 'uncertain', idempotency_reconcile: begin.reconcile || null, retryable: false, failover_safe: false, automatic_resend_allowed: false, fallback_mode: trace.mode,
        });
      }
      if (begin.mode === 'completed_unavailable') {
        const prior = begin.entry || {};
        throw new HttpError(409, 'idempotency_result_not_replayable', 'this Idempotency-Key already completed in an earlier process; the reply body is not persisted, so it is not replayed or re-executed', {
          idempotency_state: 'completed',
          prior_response_status: prior.response_status ?? null,
          prior_response_sha256: prior.response_sha256 ?? null,
          idempotency_reconcile: begin.reconcile || null,
          replayable: false, retryable: false, failover_safe: false,
          fallback_mode: trace.mode,
        });
      }
      idemActive = true;
    }

    const rawPriority = req.headers['x-nex-priority'];
    let requestPriority = 'interactive';
    if (rawPriority !== undefined) {
      const v = String(rawPriority).trim().toLowerCase();
      if (v !== 'interactive' && v !== 'background') {
        throw new HttpError(400, 'invalid_priority', 'X-NEX-Priority must be interactive or background', { fallback_mode: trace.mode });
      }
      requestPriority = v;
    }
    let requestDeadlineMs = null;
    const rawDeadline = req.headers['x-nex-deadline-ms'];
    if (rawDeadline !== undefined) {
      const s = String(rawDeadline).trim();
      if (!/^\d{1,7}$/.test(s) || Number(s) < 50 || Number(s) > 600000) {
        throw new HttpError(400, 'invalid_deadline', 'X-NEX-Deadline-Ms must be an integer between 50 and 600000 milliseconds', { fallback_mode: trace.mode });
      }
      requestDeadlineMs = Number(s);
    }
    const parsed = normalizeChatRequest(body, config);
    runner.ensureConnected();
    runner.ensureCapacity();
    // Preserve the existing contract: a model not advertised by the connected controller fails
    // closed before any routing/fallback, never silently reaching an unapproved provider.
    if (!runner.supportedProviderIds().includes(parsed.modelInfo.id)) {
      throw new HttpError(400, 'provider_not_supported', 'provider is not advertised by the connected controller');
    }

    const { modelInfo: requestedModelInfo, model, stream, includeUsage, messages, tools } = parsed;
    const requestedProvider = requestedModelInfo.id;
    const requiresTools = tools.length > 0;
    const supportedProviders = runner.supportedProviderIds();
    const initialVisitedWeb = visitedWebProviderSet(trace, supportedProviders);
    const excludedWeb = new Set([...initialVisitedWeb].filter(id => id !== requestedProvider));
    const attemptedWebTokens = [];
    const attempts = [];
    let apiResult = null;
    let webTaskId = null;
    let finalProvider = requestedProvider;
    let finalInfo = requestedModelInfo;
    let finalPrompt = parsed.prompt;
    let finalContext = parsed.context;
    let finalProfile = parsed.profile || PROVIDER_PROMPT_PROFILES[requestedProvider] || 'default';
    let finalReplyText = null;
    let finalRoute = null;

    // Correlation/tracking headers are additive; no prompt/reply content is ever added.
    const correlationHeaders = () => {
      const h = {};
      if (webTaskId) h['X-NEX-Web-Task-Id'] = webTaskId;
      if (corr.clientTaskId) h['X-NEX-Client-Task-Id'] = corr.clientTaskId;
      if (corr.agentId) h['X-NEX-Agent-Id'] = corr.agentId;
      return h;
    };
    const responseHeaders = () => {
      const h = {
        ...traceResponseHeaders(trace, { extraVisited: visitedExtra, fallbackUsed: fallbackUsedFlag }),
        ...contextHeaders(finalContext),
        ...fallbackHeaders(finalRoute, apiResult),
        ...correlationHeaders(),
        ...visibilityHeaders(),
      };
      return h;
    };
    const visibilityHeaders = () => {
      const h = {};
      if (queueInfo) {
        h['X-NEX-Queue-Wait-Ms'] = String(queueInfo.queuedMs);
        h['X-NEX-Queue-Priority'] = String(queueInfo.priority || requestPriority);
      }
      const backend = apiResult ? (apiResult.actualModel || apiResult.actualProvider || 'model-router-api') : finalProvider;
      h['X-NEX-Actual-Backend'] = String(backend).slice(0, 160);
      const selectedModel = apiResult ? (apiResult.apiModel || model) : (PROVIDER_BY_ID.get(finalProvider)?.model || model);
      h['X-NEX-Selected-Model'] = String(selectedModel).slice(0, 160);
      const waitReason = apiResult
        ? (finalRoute?.requested_reason || 'no_eligible_web_model')
        : (finalRoute?.selected_probe ? 'probe_required' : (finalRoute?.fallback_used ? (finalRoute.requested_reason || 'requested_ineligible') : null));
      if (waitReason) h['X-NEX-Wait-Reason'] = String(waitReason).slice(0, 120);
      return h;
    };
    const nexMeta = () => {
      if (apiResult) {
        const mergedVisited = mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX, ...visitedExtra]);
        const meta = {
          provider: apiResult.actualProvider || 'model-router-api',
          selected_model: requestedModelInfo?.model || model,
          actual_backend: apiResult.actualModel || apiResult.actualProvider || 'model-router-api',
          wait_reason: finalRoute?.requested_reason || 'no_eligible_web_model',
          auto_switch: true,
          ...(queueInfo ? { queue_wait_ms: queueInfo.queuedMs, queue_priority: queueInfo.priority } : {}),
          ...(corr.clientTaskId ? { client_task_id: corr.clientTaskId } : {}),
          ...(corr.agentId ? { agent_id: corr.agentId } : {}),
          streaming_replay: stream,
          native_token_streaming: false,
          usage_estimated: apiResult.usageEstimated === true,
          fallback_used: true,
          fallback_kind: 'api',
          limit_reached: true,
          requested_model: model,
          requested_provider: requestedProvider,
          served_model: apiResult.actualModel || apiResult.apiModel,
          route_reason: finalRoute?.route_reason || 'fallback_selected_allowed_api_router',
          fallback_reason: finalRoute?.fallback_reason || 'no eligible NEX web model; API fallback used',
          requested_state: finalRoute?.requested_state || 'UNKNOWN',
          requested_reason: finalRoute?.requested_reason || 'no_eligible_web_model',
          requested_next_eligible_at: finalRoute?.requested_next_eligible_at || null,
          requested_retry_after_seconds: Number.isFinite(finalRoute?.requested_retry_after_seconds) ? finalRoute.requested_retry_after_seconds : null,
          ...(finalRoute?.requested_quota_group ? { requested_quota_group: finalRoute.requested_quota_group } : {}),
          attempt_count: attempts.length + 1,
          fallback_mode: trace.mode,
          fallback_origin: trace.origin,
          fallback_hop: trace.hop,
          fallback_max_hops: trace.maxHops,
          visited_routes: mergedVisited,
          api_model_requested: apiResult.apiModel,
          api_actual_model: apiResult.actualModel || null,
          api_actual_provider: apiResult.actualProvider || null,
          api_fallback_http_status: apiResult.httpStatus || null,
          ...(apiResult.routerMeta ? { router: apiResult.routerMeta } : {}),
          ...(apiResult.responseHeaders && Object.keys(apiResult.responseHeaders).length ? { api_response_headers: apiResult.responseHeaders } : {}),
        };
        return meta;
      }
      const meta = {
        provider: finalProvider,
        selected_model: finalInfo?.model || model,
        actual_backend: finalProvider,
        ...(finalRoute?.selected_probe ? { wait_reason: 'probe_required' } : (finalRoute?.fallback_used ? { wait_reason: finalRoute.requested_reason || 'requested_ineligible' } : {})),
        ...(queueInfo ? { queue_wait_ms: queueInfo.queuedMs, queue_priority: queueInfo.priority } : {}),
        ...(webTaskId ? { job_id: webTaskId } : {}),
        ...(corr.clientTaskId ? { client_task_id: corr.clientTaskId } : {}),
        ...(corr.agentId ? { agent_id: corr.agentId } : {}),
        streaming_replay: stream,
        native_token_streaming: false,
        usage_estimated: true,
      };
      if (finalRoute && finalRoute.fallback_used) {
        meta.fallback_used = true;
        meta.fallback_kind = 'web';
        meta.limit_reached = true;
        meta.requested_model = finalRoute.requested_model || model;
        meta.requested_provider = requestedProvider;
        meta.served_model = finalInfo.model;
        meta.route_reason = finalRoute.route_reason;
        meta.fallback_reason = finalRoute.fallback_reason || finalRoute.route_reason;
        meta.requested_state = finalRoute.requested_state;
        meta.requested_reason = finalRoute.requested_reason;
        meta.requested_next_eligible_at = finalRoute.requested_next_eligible_at || null;
        meta.requested_retry_after_seconds = Number.isFinite(finalRoute.requested_retry_after_seconds)
          ? finalRoute.requested_retry_after_seconds
          : null;
        if (finalRoute.requested_quota_group) meta.requested_quota_group = finalRoute.requested_quota_group;
        meta.attempt_count = attempts.length;
        meta.fallback_mode = trace.mode;
        meta.fallback_origin = trace.origin;
        meta.fallback_hop = trace.hop;
        meta.visited_routes = mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX, ...visitedExtra]);
      } else if (finalRoute && finalRoute.selected_probe) {
        meta.route_reason = 'requested_probe_available';
        meta.probe_used = true;
      } else if (finalRoute && finalRoute.route_reason === 'requested_probe_available') {
        meta.route_reason = 'requested_probe_available';
      }
      return meta;
    };

    const maxReplyChars = Number.isFinite(config.maxReplyChars) ? config.maxReplyChars : 200000;
    const id = 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '');
    const created = Math.floor(Date.now() / 1000);
    const controller = new AbortController();
    const onClose = () => {
      // A client disconnect closes the response before the server finished it; res.destroyed may
      // already be true, so only writableEnded distinguishes normal completion from an abort.
      if (!res.writableEnded) controller.abort();
    };
    onCloseHandler = onClose;
    res.on('close', onClose);
    onCloseRegistered = true;

    const chunk = (delta, finishReason = null) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const writeChunk = (delta, finishReason = null) => sseData(res, chunk(delta, finishReason));
    const usage = (promptText, replyText) => {
      const promptTokens = estimateTokens(promptText);
      const completionTokens = estimateTokens(replyText);
      return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    };

    let streamed = '';
    const pendingDeltas = [];
    const startSse = () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...responseHeaders(),
      });
      headersStarted = true;
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      writeChunk({ role: 'assistant' }, null);
    };

    const collectDelta = stream && !tools.length
      ? text => {
          if (streamed.length + text.length > maxReplyChars) {
            throw new HttpError(422, 'reply_too_large', `web reply exceeds configured limit (${maxReplyChars} chars)`, {
              limit: maxReplyChars,
              received: streamed.length + text.length,
            });
          }
          streamed += text;
          pendingDeltas.push(text);
        }
      : null;

    const tryApiFallback = async webErr => {
      const webMeta = webErr && typeof webErr === 'object' && webErr.extra && typeof webErr.extra === 'object' ? webErr.extra : {};
      if (strictMode) throw webErr;
      const r = await xs.callApiFallback({
        trace,
        triedWebRoutes: mergeVisitedRoutes(attemptedWebTokens, []),
        requiresTools,
        inboundIdempotencyKey: idemKey,
        requestBody: body && typeof body === 'object' ? body : {},
        requestId: trace.requestId,
        signal: controller.signal,
      });
      if (r && r.ok) {
        apiResult = r;
        webTaskId = null;
        visitedExtra = mergeVisitedRoutes(visitedExtra, r.visitedRoutes || []);
        fallbackUsedFlag = true;
        const reqView = runner.providerQuotaView(requestedProvider);
        finalRoute = buildApiFallbackRoute(reqView, r, model, requestedProvider, webErr);
        finalProvider = 'model-router-api';
        finalContext = null;
        setTraceHeaders();
        return true;
      }
      if (r && r.error) {
        visitedExtra = mergeVisitedRoutes(visitedExtra, r.error.visited_routes || []);
        fallbackUsedFlag = false;
        setTraceHeaders();
        const reqView = runner.providerQuotaView(requestedProvider);
        throw buildApiFallbackError(r.error, webErr, reqView, model, requestedProvider, Date.now());
      }
      const mergedVisited = mergeVisitedRoutes(trace.visited, [FALLBACK_SYSTEM_NEX, ...visitedExtra, ...attemptedWebTokens]);
      const meta = {
        ...webMeta,
        api_fallback: {
          ...(r?.apiFallback || xs.apiFallbackInfo()),
          attempted: false,
          skipped_reason: r?.reason || 'api_fallback_unavailable',
        },
        fallback_mode: trace.mode,
        fallback_origin: trace.origin,
        fallback_hop: trace.hop,
        fallback_max_hops: trace.maxHops,
        visited_routes: mergedVisited,
      };
      throw new HttpError(webErr?.statusCode || 503, webErr?.code || 'no_eligible_model',
        webErr?.message || `no eligible model available (${r?.reason || 'api_fallback_unavailable'})`, meta);
    };

    const configuredAttempts = Math.max(1, Math.floor(Number(config.quotaMaxFailoverAttempts) || 12));
    const maxAttempts = Math.max(1, Math.min(configuredAttempts, supportedProviders.length));
    let decision = null;
    try {
      decision = runner.selectQuotaRoute({ requestedProvider, requiresTools, excluded: [...excludedWeb], strict: strictMode });
    } catch (e) {
      if (!strictMode && e instanceof HttpError && e.code === 'no_eligible_model') {
        await tryApiFallback(e);
      } else {
        throw e;
      }
    }

    while (!apiResult) {
      const candidateProvider = decision.selected_provider;
      const candidateInfo = PROVIDER_BY_ID.get(candidateProvider);
      if (!candidateInfo) throw new HttpError(500, 'internal_error', 'routed provider missing from catalog');
      let composed;
      try {
        composed = attempts.length === 0 && candidateProvider === requestedProvider
          ? { prompt: parsed.prompt, context: parsed.context, profile: parsed.profile }
          : composePrompt(candidateInfo, messages, tools, config);
      } catch (e) {
        if (candidateProvider !== requestedProvider && e instanceof HttpError && e.code === 'prompt_too_large') {
          attempts.push({ provider: candidateProvider, model: candidateInfo.model, ok: false, error: 'prompt_too_large', sent: false });
          excludedWeb.add(candidateProvider);
          visitedExtra = mergeVisitedRoutes(visitedExtra, [`nex-web/${candidateProvider}`]);
          attemptedWebTokens.push(`nex-web/${candidateProvider}`);
          try {
            decision = runner.selectQuotaRoute({ requestedProvider, requiresTools, excluded: [...excludedWeb], strict: strictMode });
          } catch (re) {
            if (!strictMode && re instanceof HttpError && re.code === 'no_eligible_model') {
              await tryApiFallback(re);
              if (apiResult) break;
              continue;
            }
            throw re;
          }
          continue;
        }
        throw e;
      }
      attempts.push({ provider: candidateProvider, model: candidateInfo.model });
      const attempt = attempts[attempts.length - 1];
      visitedExtra = mergeVisitedRoutes(visitedExtra, [`nex-web/${candidateProvider}`]);
      attemptedWebTokens.push(`nex-web/${candidateProvider}`);
      streamed = '';
      pendingDeltas.length = 0;
      try {
        // V6C: verify the actually selected provider against live quota authority before dispatch.
        // Observe mode records only; isolated blocks only if the live check fails. The lower layer's
        // selectQuotaRoute + quotaManager.reserve stays the single authoritative admission path.
        if (v6 && v6.mode && v6.mode !== 'off' && typeof v6.verifyProviderSelection === 'function') {
          const vr = v6.verifyProviderSelection({
            provider: candidateProvider, route: decision, req, body,
            requestId: trace.requestId, taskId: corr.clientTaskId, requiresTools,
          });
          if (vr && vr.allow === false) {
            throw new HttpError(vr.status || 503, vr.code || 'v6_selection_not_eligible', vr.message || 'V6 selection verification rejected provider', {
              ...(vr.meta || {}), sent: false, failover_safe: false, automatic_resend_allowed: false,
            });
          }
        }
        const replyText = await runner.chat({
          provider: candidateProvider,
          prompt: composed.prompt,
          signal: controller.signal,
          onDelta: collectDelta,
          model: candidateInfo.model,
          clientTaskId: corr.clientTaskId,
          agentId: corr.agentId,
          onCreated: taskId => { webTaskId = taskId; },
          priority: requestPriority,
          maxWaitMs: requestDeadlineMs,
          onQueueInfo: info => { queueInfo = info; },
          beforeDispatch: v6 && v6.mode && v6.mode !== 'off' && typeof v6.verifyBeforeDispatch === 'function'
            ? info => v6.verifyBeforeDispatch({ ...info, req })
            : null,
          route: decision.fallback_used || decision.selected_probe || decision.requested_state !== 'AVAILABLE' ? {
            requested_model: decision.requested_model,
            requested_provider: decision.requested_provider,
            fallback_used: decision.fallback_used,
            selected_probe: decision.selected_probe === true,
            route_reason: decision.route_reason,
            fallback_reason: decision.fallback_reason,
            requested_state: decision.requested_state,
            requested_next_eligible_at: decision.requested_next_eligible_at,
          } : null,
        });
        finalProvider = candidateProvider;
        finalInfo = candidateInfo;
        finalPrompt = composed.prompt;
        finalContext = composed.context;
        finalProfile = composed.profile || PROVIDER_PROMPT_PROFILES[candidateProvider] || 'default';
        finalRoute = decision;
        finalReplyText = replyText;
        attempt.ok = true;
        break;
      } catch (e) {
        const meta = e && e.extra && typeof e.extra === 'object' ? e.extra : {};
        attempt.ok = false;
        attempt.error = e && e.code ? String(e.code) : 'error';
        attempt.sent = meta.sent === true;
        const quotaFailure = meta.failure_category === 'quota' && meta.quota === true && meta.local_budget !== true;
        const safeToFailover = quotaFailure && meta.sent !== true && meta.uncertain !== true && meta.failover_safe !== false;
        // Never replay a request that was sent, became uncertain, or emitted any streamed text.
        if (!safeToFailover || meta.sent === true || streamed || pendingDeltas.length) {
          if (strictMode) throw strictModeQuotaError(e, candidateProvider, runner);
          throw e;
        }
        if (strictMode) throw strictModeQuotaError(e, candidateProvider, runner);
        excludedWeb.add(candidateProvider);
        if (attempts.length >= maxAttempts) {
          let nextRoute = null;
          let routeErr = null;
          try {
            nextRoute = runner.selectQuotaRoute({ requestedProvider, requiresTools, excluded: [...excludedWeb], strict: strictMode });
          } catch (re) {
            routeErr = re;
          }
          if (routeErr) {
            if (!strictMode && routeErr instanceof HttpError && routeErr.code === 'no_eligible_model') {
              await tryApiFallback(routeErr);
              if (apiResult) break;
            }
            throw routeErr;
          }
          throw new HttpError(503, 'failover_attempts_exhausted', `quota failover attempts exhausted (${attempts.length})`, {
            requested_model: model,
            requested_provider: requestedProvider,
            requested_state: nextRoute.requested_state,
            requested_reason: nextRoute.requested_reason,
            requested_next_eligible_at: nextRoute.requested_next_eligible_at,
            requested_retry_after_seconds: nextRoute.requested_retry_after_seconds,
            ...(nextRoute.requested_quota_group ? { requested_quota_group: nextRoute.requested_quota_group } : {}),
            route_reason: nextRoute.route_reason,
            fallback_reason: nextRoute.fallback_reason || nextRoute.route_reason,
            next_eligible_at: nextRoute.requested_next_eligible_at || null,
            retry_after_seconds: nextRoute.requested_retry_after_seconds,
            attempts: attempts.map(a => ({ provider: a.provider, error: a.error || null, sent: !!a.sent })),
            limit_reached: true,
            eligible_candidates: nextRoute.eligible_candidates,
            failure_category: 'quota',
            sent: false,
            failover_safe: false,
          });
        }
        try {
          decision = runner.selectQuotaRoute({ requestedProvider, requiresTools, excluded: [...excludedWeb], strict: strictMode });
        } catch (re) {
          if (!strictMode && re instanceof HttpError && re.code === 'no_eligible_model') {
            await tryApiFallback(re);
            if (apiResult) break;
            continue;
          }
          throw re;
        }
      }
    }

    if (!apiResult && (finalReplyText === null || !finalInfo)) {
      throw new HttpError(500, 'internal_error', 'routing produced no web reply');
    }

    let replyText = null;
    let outToolCalls = null;
    let finalText = '';
    let finishReason = 'stop';
    let usageOverride = null;
    let truncatedContext = false;
    let contextForResponse = finalContext;

    if (apiResult) {
      if (apiResult.toolCalls) {
        outToolCalls = apiResult.toolCalls.map(c => ({
          id: c.id || callId(),
          type: 'function',
          function: { name: c.function.name, arguments: c.function.arguments },
        }));
        finishReason = apiResult.finishReason || 'tool_calls';
      } else {
        finalText = apiResult.content || '';
        finishReason = apiResult.finishReason || 'stop';
      }
      usageOverride = apiResult.usage || null;
      contextForResponse = null;
      finalContext = null;
      truncatedContext = false;
    } else {
      replyText = finalReplyText;
      const profile = finalProfile;
      const context = finalContext;
      truncatedContext = !!(context && context.truncated);
      if (truncatedContext) {
        // Sanitized metadata only (counts/lengths); never prompt or tool content.
        try {
          logger?.info?.('context compacted', {
            omittedMessages: context.omittedMessages,
            shortenedToolResults: context.shortenedToolResults,
            shortenedMessages: context.shortenedMessages,
            omittedChars: context.omittedChars,
            shortenedChars: context.shortenedChars,
            originalChars: context.originalChars,
            finalChars: context.finalChars,
            maxChars: context.maxChars,
          });
        } catch {}
      }
      if (replyText.length > maxReplyChars) {
        throw new HttpError(422, 'reply_too_large', `web reply exceeds configured limit (${maxReplyChars} chars)`, {
          limit: maxReplyChars,
          received: replyText.length,
        });
      }
      const reply = parseWebReply(replyText, tools, { profile });
      if (reply.toolCalls) {
        outToolCalls = reply.toolCalls.map(c => ({
          id: callId(),
          type: 'function',
          function: { name: c.name, arguments: c.argumentsJson },
        }));
        finishReason = 'tool_calls';
      } else {
        finalText = reply.text ?? '';
        finishReason = 'stop';
      }
      contextForResponse = context;
    }

    const usageReplyText = apiResult ? JSON.stringify(apiResult.toolCalls || apiResult.content || '') : replyText;
    const responseUsage = usageOverride || usage(finalPrompt, usageReplyText);

    if (outToolCalls && outToolCalls.length) {
      if (stream) {
        startSse();
        writeChunk({
          role: 'assistant',
          content: null,
          tool_calls: outToolCalls.map((tc, index) => ({ index, ...tc })),
        }, finishReason);
        if (includeUsage) {
          sseData(res, {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [],
            usage: responseUsage,
          });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return;
      }
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: outToolCalls }, finish_reason: finishReason }],
        usage: responseUsage,
        nex: nexMeta(),
        ...(truncatedContext ? { nex_context: contextForResponse } : {}),
      }, responseHeaders());
      return;
    }

    if (stream) {
      const normalizedStreamed = streamed ? normalizeWebReply(streamed, { profile: finalProfile }) : '';
      if (streamed && !finalText.startsWith(normalizedStreamed)) {
        throw new HttpError(422, 'reply_stream_mismatch', 'web reply changed after streaming deltas');
      }
      startSse();
      if (normalizedStreamed !== streamed) {
        if (normalizedStreamed) writeChunk({ content: normalizedStreamed }, null);
      } else {
        for (const d of pendingDeltas) writeChunk({ content: d }, null);
      }
      const rest = finalText.slice(normalizedStreamed.length);
      if (rest) writeChunk({ content: rest }, null);
      writeChunk({}, finishReason);
      if (includeUsage) {
        sseData(res, {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: responseUsage,
        });
      }
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: finalText }, finish_reason: finishReason }],
      usage: responseUsage,
      nex: nexMeta(),
      ...(truncatedContext ? { nex_context: contextForResponse } : {}),
    }, responseHeaders());
  } catch (e) {
    const err = httpErrorFrom(e);
    // V5 E67: attach an honest user-visible exhaustion notice to quota/limit errors. Never says
    // "routed" (transition not started in this error path); reset time only when trustworthy.
    try {
      const meta = err.extra && typeof err.extra === 'object' ? err.extra : (err.extra = {});
      const isQuotaErr = meta.limit_reached === true || meta.failure_category === 'quota' || ['no_eligible_model', 'provider_limit_reached', 'failover_attempts_exhausted'].includes(err.code);
      if (isQuotaErr && !meta.quota_knowledge) {
        const nowMs = Date.now();
        const clsCode = ['no_eligible_model', 'failover_attempts_exhausted'].includes(err.code)
          ? (meta.requested_reason || meta.wait_reason || 'web_rate_limited') : err.code;
        const cls = classifyQuotaFailure({
          code: clsCode, status: err.statusCode, message: err.message,
          extra: { ...meta, provider: meta.requested_provider || meta.provider, model: meta.requested_model, quota_group: meta.requested_quota_group },
        }, { nowMs });
        let reset = cls.reset;
        if (!reset.known && (meta.requested_next_eligible_at || meta.reset_at || meta.retry_after_seconds)) {
          reset = buildResetKnowledge({
            providerResponse: {
              status: err.statusCode === 429 ? 429 : 503, message: '',
              extra: { reset_at: meta.requested_next_eligible_at || meta.reset_at, retry_after_seconds: meta.retry_after_seconds },
              observed_at_ms: nowMs,
            },
          }, { nowMs });
        }
        const decision = (err.statusCode === 429 || reset.trustworthy === true) ? 'WAIT' : 'BLOCK';
        const notice = buildExhaustionNotice({
          affectedModel: meta.requested_model || meta.model || meta.requested_provider || 'nex-web',
          quotaGroup: meta.requested_quota_group || meta.quota_group || null,
          decision, transitionState: 'not_started', selectedAlternative: null,
          waitReason: meta.requested_reason || meta.wait_reason || meta.route_reason || err.code,
          reset,
        }, { nowMs });
        meta.quota_knowledge = {
          state: cls.state, reset_source: reset.source, reset_trustworthy: reset.trustworthy === true,
          reset_at: reset.trustworthy ? reset.at : null, notice,
        };
      }
    } catch {}
    finalFailure = err;
    try { logger?.error?.('chat completion failed', { code: err.code, status: err.statusCode }); } catch {}
    setTraceHeaders();
    if (!headersStarted) {
      sendHttpError(res, err);
    } else {
      // SSE already committed: emit an explicit error event, finish the stream, never pretend success.
      sseData(res, { error: { message: err.message, type: err.code, code: err.code } });
      if (!res.writableEnded && !res.destroyed) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  } finally {
    if (idemActive && idemKey) {
      try {
        // An error response after a possible send (sent/uncertain) must not be recorded as a
        // completed idempotent result: a restart must reconcile it as uncertain and never replay
        // an error body or execute a second send/payment.
        const clientGone = !res.writableEnded || finalFailure?.statusCode === 499 || finalFailure?.code === 'client_aborted';
        const uncertainFailure = !!(finalFailure && (finalFailure.extra?.uncertain === true || finalFailure.extra?.sent === true));
        if (res.writableEnded && !uncertainFailure) {
          xs.completeIdempotency(idemKey, idemFingerprint, capture.snapshot());
        } else {
          // Half-stream/client disconnect or post-send failure: durable state becomes uncertain;
          // never auto-deleted or retried because the provider may already have executed the task.
          xs.abortIdempotency(idemKey, uncertainFailure && !clientGone ? 'failure_after_possible_send'
            : (headersStarted ? 'stream_incomplete_or_client_disconnect' : 'request_aborted_before_completion'));
        }
      } catch (e) {
        try { logger?.info?.('idempotency finalize failed', { code: String(e?.code || 'error') }); } catch {}
      }
    }
    if (onCloseRegistered && onCloseHandler) {
      try { res.off('close', onCloseHandler); } catch {}
    }
    try { capture.restore(); } catch {}
  }
}
