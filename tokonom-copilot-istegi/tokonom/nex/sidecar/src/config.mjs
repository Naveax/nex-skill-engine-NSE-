import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVICE_NAME = 'nex-autopilot-sidecar';
export const SERVICE_VERSION = '0.1.0';
export const LOOPBACK_HOST = '127.0.0.1';

export class HttpError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message || code);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

export function tokenSafeEqual(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !candidate || !expected) return false;
  // Hash both values first so comparison is length-independent and constant-time.
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function tokenPath(runtimeDir) {
  return path.join(runtimeDir, 'token');
}

/**
 * Read the local bearer token or create a fresh one with restrictive permissions.
 * The token value is never logged by this module.
 */
export function getOrCreateToken(runtimeDir) {
  const dir = path.resolve(runtimeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = tokenPath(dir);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(existing)) {
      throw new Error(`Invalid token file format: ${file}`);
    }
    return existing;
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e;
  }
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, fresh + '\n', { encoding: 'utf8' });
    } finally {
      fs.closeSync(fd);
    }
    return fresh;
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(existing)) throw new Error(`Invalid token file format: ${file}`);
      return existing;
    }
    throw e;
  }
}

/**
 * Replace the local bearer token with a fresh 64-hex value (mode 0600).
 * Returns the token file path only; never returns or logs the token value.
 */
export function rotateToken(runtimeDir) {
  const dir = path.resolve(runtimeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = tokenPath(dir);
  const fresh = crypto.randomBytes(32).toString('hex');
  const tmp = path.join(dir, `.token-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, fresh + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function intEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}, env) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw))) throw new Error(`${name} must be a non-negative integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} out of range`);
  return n;
}

function boolEnv(name, fallback, env) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`${name} must be a boolean (1/0/true/false)`);
}

// Optional per-provider web prompt caps: "deepseek=24000,gemini=18000". A provider cap can only
// lower (never raise) the global NEX_AP_PROMPT_MAX_CHARS limit; providers without an entry use the
// global limit. Keys are provider ids (deepseek, gemini, chatgpt, claude, qwen, grok, glm, mistral).
function parseProviderPromptMaxChars(raw) {
  const out = {};
  if (raw === undefined || raw === null || String(raw).trim() === '') return out;
  for (const part of String(raw).split(',')) {
    const item = part.trim();
    if (!item) continue;
    const m = /^([a-z0-9_-]{1,32})=(\d{1,7})$/.exec(item);
    if (!m) throw new Error('NEX_AP_PROVIDER_PROMPT_MAX_CHARS must be a comma-separated list of provider=chars');
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n < 200 || n > 200000) throw new Error('NEX_AP_PROVIDER_PROMPT_MAX_CHARS out of range');
    out[m[1]] = n;
  }
  return out;
}

export const V8_FEATURE_NAMES = Object.freeze(['contract', 'session', 'bundle', 'ownership', 'quota', 'schedule', 'memory', 'measure']);
export const V9_FEATURE_NAMES = Object.freeze(['contract', 'templates', 'report', 'budget', 'completion', 'cost', 'retry', 'fix', 'analysis']);
function parseFeatureList(raw, allowed) {
  if (Array.isArray(raw)) return raw.map(x => String(x).trim().toLowerCase()).filter(x => allowed.includes(x));
  if (raw === undefined || raw === null || String(raw).trim() === '') return [];
  return [...new Set(String(raw).split(',').map(x => x.trim().toLowerCase()).filter(x => allowed.includes(x)))];
}
function parseV8DisabledFeatures(raw) { return parseFeatureList(raw, V8_FEATURE_NAMES); }
function parseV9DisabledFeatures(raw) { return parseFeatureList(raw, V9_FEATURE_NAMES); }

export function loadConfig(env = process.env, overrides = {}) {
  const runtimeDir = path.resolve(overrides.runtimeDir || env.NEX_AP_RUNTIME_DIR || path.join(os.homedir(), '.nex-autopilot'));
  const port = overrides.port !== undefined ? overrides.port : intEnv('NEX_AP_PORT', 43127, { max: 65535 }, env);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port out of range');
  const quotaPersist = overrides.quotaPersist ?? boolEnv('NEX_AP_QUOTA_PERSIST', true, env);
  const rawStateFile = overrides.quotaStateFile ?? (env.NEX_AP_QUOTA_STATE_FILE && String(env.NEX_AP_QUOTA_STATE_FILE).trim());
  const quotaStateFile = rawStateFile ? path.resolve(runtimeDir, rawStateFile) : path.join(runtimeDir, 'quota-state.json');
  const quotaAuthorityModeRaw = overrides.quotaAuthorityMode ?? (env.NEX_AP_QUOTA_AUTHORITY_MODE !== undefined ? String(env.NEX_AP_QUOTA_AUTHORITY_MODE).trim().toLowerCase() : '');
  if (quotaAuthorityModeRaw && !['shared', 'local'].includes(quotaAuthorityModeRaw)) {
    throw new Error('NEX_AP_QUOTA_AUTHORITY_MODE must be shared or local');
  }
  const quotaAuthorityMode = quotaAuthorityModeRaw || (quotaPersist ? 'shared' : 'local');
  const rawAuthorityFile = overrides.quotaAuthorityFile ?? (env.NEX_AP_QUOTA_AUTHORITY_FILE ? String(env.NEX_AP_QUOTA_AUTHORITY_FILE).trim() : '');
  const quotaAuthorityFile = rawAuthorityFile ? path.resolve(runtimeDir, rawAuthorityFile) : null;
  const quotaAuthorityLockTimeoutMs = overrides.quotaAuthorityLockTimeoutMs ?? intEnv('NEX_AP_QUOTA_AUTHORITY_LOCK_TIMEOUT_MS', 3000, { min: 50, max: 60000 }, env);
  const maxClockSkewMs = overrides.maxClockSkewMs ?? intEnv('NEX_AP_QUOTA_MAX_CLOCK_SKEW_MS', 300000, { min: 0, max: 86400000 }, env);
  const deviceIdRaw = overrides.deviceId ?? (env.NEX_AP_DEVICE_ID ?? 'local');
  const deviceId = String(deviceIdRaw).trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(deviceId)) throw new Error('NEX_AP_DEVICE_ID must be 1..64 of A-Za-z0-9_.-');
  const paymentScopeRaw = overrides.paymentScope ?? (env.NEX_AP_PAYMENT_SCOPE ?? '');
  const paymentScope = String(paymentScopeRaw).trim() || null;
  if (paymentScope && !/^[A-Za-z0-9_.:-]{1,64}$/.test(paymentScope)) throw new Error('NEX_AP_PAYMENT_SCOPE must be 1..64 of A-Za-z0-9_.:-');
  const quotaSeedInitialStates = overrides.quotaSeedInitialStates ?? boolEnv('NEX_AP_QUOTA_SEED_INITIAL_STATES', true, env);
  const quotaReservationTtlMs = overrides.quotaReservationTtlMs ?? intEnv('NEX_AP_QUOTA_RESERVATION_TTL_MS', 180000, { min: 1000, max: 3600000 }, env);
  const quotaProbeBaseMs = overrides.quotaProbeBaseMs ?? intEnv('NEX_AP_QUOTA_PROBE_BASE_MS', 60000, { min: 1000, max: 3600000 }, env);
  const quotaProbeMaxMs = overrides.quotaProbeMaxMs ?? intEnv('NEX_AP_QUOTA_PROBE_MAX_MS', 1800000, { min: 1000, max: 86400000 }, env);
  if (quotaProbeMaxMs < quotaProbeBaseMs) throw new Error('NEX_AP_QUOTA_PROBE_MAX_MS must be >= NEX_AP_QUOTA_PROBE_BASE_MS');
  const quotaMaxFailoverAttempts = overrides.quotaMaxFailoverAttempts ?? intEnv('NEX_AP_QUOTA_MAX_FAILOVER_ATTEMPTS', 12, { min: 1, max: 32 }, env);
  const fallbackModeRaw = overrides.fallbackMode ?? env.NEX_AP_FALLBACK_MODE ?? 'auto';
  const fallbackMode = String(fallbackModeRaw).trim().toLowerCase();
  if (!['auto', 'strict'].includes(fallbackMode)) throw new Error('NEX_AP_FALLBACK_MODE must be auto or strict');
  const fallbackMaxHops = overrides.fallbackMaxHops ?? intEnv('NEX_AP_FALLBACK_MAX_HOPS', 1, { min: 0, max: 3 }, env);
  const apiOverride = overrides.apiFallback && typeof overrides.apiFallback === 'object' && !Array.isArray(overrides.apiFallback) ? overrides.apiFallback : {};
  const apiEnabled = apiOverride.enabled ?? boolEnv('NEX_AP_API_FALLBACK_ENABLED', false, env);
  const apiUrlRaw = apiOverride.url ?? (env.NEX_AP_API_FALLBACK_URL ? String(env.NEX_AP_API_FALLBACK_URL).trim() : '');
  const apiTokenRaw = apiOverride.tokenFile ?? (env.NEX_AP_API_FALLBACK_TOKEN_FILE ? String(env.NEX_AP_API_FALLBACK_TOKEN_FILE).trim() : '');
  const apiModelsRaw = apiOverride.models ?? (env.NEX_AP_API_FALLBACK_MODELS ?? 'model-router/balanced');
  const apiModels = (Array.isArray(apiModelsRaw) ? apiModelsRaw : String(apiModelsRaw).split(','))
    .map(s => String(s).trim()).filter(Boolean);
  for (const m of apiModels) {
    if (!/^[A-Za-z0-9_.:\/-]{1,120}$/.test(m)) throw new Error('NEX_AP_API_FALLBACK_MODELS contains an invalid model id');
  }
  const apiTimeoutMs = apiOverride.timeoutMs ?? intEnv('NEX_AP_API_FALLBACK_TIMEOUT_MS', 120000, { min: 1000, max: 600000 }, env);
  const apiAllowTools = apiOverride.allowTools ?? boolEnv('NEX_AP_API_FALLBACK_ALLOW_TOOLS', true, env);
  const apiAllowRemote = apiOverride.allowRemote ?? boolEnv('NEX_AP_API_FALLBACK_ALLOW_REMOTE', false, env);
  let apiUrl = null;
  let apiTokenFile = null;
  if (apiEnabled) {
    if (!apiUrlRaw) throw new Error('NEX_AP_API_FALLBACK_URL is required when API fallback is enabled');
    let parsedUrl;
    try {
      parsedUrl = new URL(apiUrlRaw);
    } catch {
      throw new Error('NEX_AP_API_FALLBACK_URL must be a valid http(s) URL');
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('NEX_AP_API_FALLBACK_URL must use http or https');
    if (!apiAllowRemote && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUrl.hostname)) {
      throw new Error('NEX_AP_API_FALLBACK_URL must be loopback unless NEX_AP_API_FALLBACK_ALLOW_REMOTE=1');
    }
    if (!apiTokenRaw) throw new Error('NEX_AP_API_FALLBACK_TOKEN_FILE is required when API fallback is enabled');
    if (apiModels.length === 0) throw new Error('NEX_AP_API_FALLBACK_MODELS must contain at least one allowed API model');
    apiUrl = parsedUrl.toString();
    apiTokenFile = path.resolve(runtimeDir, apiTokenRaw);
  }
  const fallbackIdempotencyTtlMs = overrides.fallbackIdempotencyTtlMs ?? intEnv('NEX_AP_FALLBACK_IDEMPOTENCY_TTL_MS', 600000, { min: 1000, max: 86400000 }, env);
  const fallbackIdempotencyMaxEntries = overrides.fallbackIdempotencyMaxEntries ?? intEnv('NEX_AP_FALLBACK_IDEMPOTENCY_MAX_ENTRIES', 200, { min: 1, max: 5000 }, env);
  const fallbackIdempotencyPersist = overrides.fallbackIdempotencyPersist ?? (
    env.NEX_AP_FALLBACK_IDEMPOTENCY_PERSIST !== undefined && env.NEX_AP_FALLBACK_IDEMPOTENCY_PERSIST !== ''
      ? boolEnv('NEX_AP_FALLBACK_IDEMPOTENCY_PERSIST', true, env)
      : quotaPersist
  );
  const rawIdempotencyFile = overrides.fallbackIdempotencyFile ?? (env.NEX_AP_FALLBACK_IDEMPOTENCY_FILE ? String(env.NEX_AP_FALLBACK_IDEMPOTENCY_FILE).trim() : 'idempotency-state.json');
  const fallbackIdempotencyFile = rawIdempotencyFile ? path.resolve(runtimeDir, rawIdempotencyFile) : path.join(runtimeDir, 'idempotency-state.json');
  const fallbackIdempotencyLeaseMs = overrides.fallbackIdempotencyLeaseMs ?? intEnv('NEX_AP_FALLBACK_IDEMPOTENCY_LEASE_MS', 180000, { min: 1000, max: 86400000 }, env);
  const queueEnabled = overrides.queueEnabled ?? boolEnv('NEX_AP_QUEUE_ENABLED', true, env);
  const queueMaxLength = overrides.queueMaxLength ?? intEnv('NEX_AP_QUEUE_MAX_LENGTH', 64, { min: 0, max: 1024 }, env);
  const queueMaxWaitMs = overrides.queueMaxWaitMs ?? intEnv('NEX_AP_QUEUE_MAX_WAIT_MS', 30000, { min: 50, max: 600000 }, env);
  const queueBackgroundMaxWaitMs = overrides.queueBackgroundMaxWaitMs ?? intEnv('NEX_AP_QUEUE_BACKGROUND_MAX_WAIT_MS', 120000, { min: 50, max: 3600000 }, env);
  const queueAgingMs = overrides.queueAgingMs ?? intEnv('NEX_AP_QUEUE_AGING_MS', 5000, { min: 100, max: 600000 }, env);
  const providerConcurrency = overrides.providerConcurrency ?? intEnv('NEX_AP_PROVIDER_CONCURRENCY', 1, { min: 1, max: 16 }, env);
  const firstTokenTimeoutMs = overrides.firstTokenTimeoutMs ?? intEnv('NEX_AP_FIRST_TOKEN_TIMEOUT_MS', 45000, { min: 0, max: 900000 }, env);
  const readCoalesceMaxFreshnessMs = overrides.readCoalesceMaxFreshnessMs ?? intEnv('NEX_AP_READ_COALESCE_MAX_FRESHNESS_MS', 30000, { min: 0, max: 300000 }, env);
  // V5 local decision layer and optional features stay OFF by default so existing clients and V2-V4
  // behavior are unchanged unless the operator explicitly opts in.
  const v5DecisionEnabled = overrides.v5DecisionEnabled ?? boolEnv('NEX_AP_V5_DECISION_ENABLED', false, env);
  const rawV5FailureMemoryFile = overrides.v5FailureMemoryFile ?? (env.NEX_AP_V5_FAILURE_MEMORY_FILE ? String(env.NEX_AP_V5_FAILURE_MEMORY_FILE).trim() : 'v5-failure-memory.json');
  const v5FailureMemoryFile = rawV5FailureMemoryFile ? path.resolve(runtimeDir, rawV5FailureMemoryFile) : path.join(runtimeDir, 'v5-failure-memory.json');
  const v5FailureMemoryTtlMs = overrides.v5FailureMemoryTtlMs ?? intEnv('NEX_AP_V5_FAILURE_MEMORY_TTL_MS', 600000, { min: 1000, max: 86400000 }, env);
  // V6 is opt-in and default OFF; observe/isolated never grant API budget or paid routes.
  const v6ModeRaw = String(overrides.v6Mode ?? env.NEX_AP_V6_MODE ?? 'off').trim().toLowerCase();
  if (!['off', 'observe', 'isolated'].includes(v6ModeRaw)) throw new Error('NEX_AP_V6_MODE must be off, observe or isolated');
  const v6Mode = v6ModeRaw;
  // V7 is opt-in and default OFF; active is allowed only in isolated tests (no live config change).
  const v7ModeRaw = String(overrides.v7Mode ?? env.NEX_AP_V7_MODE ?? 'off').trim().toLowerCase();
  if (!['off', 'shadow', 'active'].includes(v7ModeRaw)) throw new Error('NEX_AP_V7_MODE must be off, shadow or active');
  if (v7ModeRaw === 'active' && v6ModeRaw !== 'isolated') throw new Error('NEX_AP_V7_MODE=active is allowed only with NEX_AP_V6_MODE=isolated isolated test mode');
  const v7Mode = v7ModeRaw;
  const rawV7WorkflowFile = overrides.v7WorkflowFile ?? (env.NEX_AP_V7_WORKFLOW_FILE ? String(env.NEX_AP_V7_WORKFLOW_FILE).trim() : 'v7-workflow-state.json');
  const v7WorkflowFile = rawV7WorkflowFile ? path.resolve(runtimeDir, rawV7WorkflowFile) : path.join(runtimeDir, 'v7-workflow-state.json');
  // V8 is opt-in and default OFF; invalid values and active outside isolated tests fall back to OFF.
  const v8ModeRaw = String(overrides.v8Mode ?? env.NEX_AP_V8_MODE ?? 'off').trim().toLowerCase();
  const v8Mode = ['off', 'shadow', 'active'].includes(v8ModeRaw) && !(v8ModeRaw === 'active' && v6ModeRaw !== 'isolated') ? v8ModeRaw : 'off';
  const v8DisabledFeatures = parseV8DisabledFeatures(overrides.v8DisabledFeatures ?? env.NEX_AP_V8_DISABLED_FEATURES ?? '');
  const rawV8SessionFile = overrides.v8SessionFile ?? (env.NEX_AP_V8_SESSION_FILE ? String(env.NEX_AP_V8_SESSION_FILE).trim() : 'v8-session-state.json');
  const v8SessionFile = rawV8SessionFile ? path.resolve(runtimeDir, rawV8SessionFile) : path.join(runtimeDir, 'v8-session-state.json');
  const rawV8ScheduleFile = overrides.v8ScheduleFile ?? (env.NEX_AP_V8_SCHEDULE_FILE ? String(env.NEX_AP_V8_SCHEDULE_FILE).trim() : 'v8-deferred-queue.json');
  const v8ScheduleFile = rawV8ScheduleFile ? path.resolve(runtimeDir, rawV8ScheduleFile) : path.join(runtimeDir, 'v8-deferred-queue.json');
  // V9 is opt-in and default OFF; invalid values and active outside isolated tests fall back to OFF.
  const v9ModeRaw = String(overrides.v9Mode ?? env.NEX_AP_V9_MODE ?? 'off').trim().toLowerCase();
  const v9Mode = ['off', 'shadow', 'active'].includes(v9ModeRaw) && !(v9ModeRaw === 'active' && v6ModeRaw !== 'isolated') ? v9ModeRaw : 'off';
  const v9DisabledFeatures = parseV9DisabledFeatures(overrides.v9DisabledFeatures ?? env.NEX_AP_V9_DISABLED_FEATURES ?? '');
  const v9SourceAliasRaw = String(overrides.v9SourceAlias ?? env.NEX_AP_V9_SOURCE_ALIAS ?? 'nex-work').trim();
  const v9SourceAlias = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v9SourceAliasRaw) ? v9SourceAliasRaw : 'nex-work';
  const v9SourceCommitRaw = String(overrides.v9SourceCommit ?? env.NEX_AP_V9_SOURCE_COMMIT ?? '').trim().toLowerCase();
  const v9SourceCommit = /^[a-f0-9]{7,64}$/.test(v9SourceCommitRaw) ? v9SourceCommitRaw : null;
  const v9RunIdRaw = String(overrides.v9RunId ?? env.NEX_AP_V9_RUN_ID ?? '').trim();
  const v9RunId = /^[A-Za-z0-9_.:-]{1,128}$/.test(v9RunIdRaw) ? v9RunIdRaw : null;
  const rawV9TemplateDir = overrides.v9TemplateDir ?? (env.NEX_AP_V9_TEMPLATE_DIR ? String(env.NEX_AP_V9_TEMPLATE_DIR).trim() : 'v9-templates');
  const v9TemplateDir = rawV9TemplateDir ? path.resolve(runtimeDir, rawV9TemplateDir) : path.join(runtimeDir, 'v9-templates');
  const rawV9FixRoot = overrides.v9FixRoot ?? (env.NEX_AP_V9_FIX_ROOT ? String(env.NEX_AP_V9_FIX_ROOT).trim() : 'v9-isolated');
  const v9FixRoot = rawV9FixRoot ? path.resolve(runtimeDir, rawV9FixRoot) : path.join(runtimeDir, 'v9-isolated');
  const rawV9AnalysisFile = overrides.v9AnalysisFile ?? (env.NEX_AP_V9_ANALYSIS_FILE ? String(env.NEX_AP_V9_ANALYSIS_FILE).trim() : 'v9-analysis-cache.json');
  const v9AnalysisFile = rawV9AnalysisFile ? path.resolve(runtimeDir, rawV9AnalysisFile) : path.join(runtimeDir, 'v9-analysis-cache.json');
  const config = {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    host: LOOPBACK_HOST,
    port,
    runtimeDir,
    token: overrides.token || null,
    requestTimeoutMs: overrides.requestTimeoutMs ?? intEnv('NEX_AP_REQUEST_TIMEOUT_MS', 180000, { min: 1000, max: 900000 }, env),
    promptMaxChars: overrides.promptMaxChars ?? intEnv('NEX_AP_PROMPT_MAX_CHARS', 32000, { min: 200, max: 200000 }, env),
    providerPromptMaxChars: overrides.providerPromptMaxChars ?? parseProviderPromptMaxChars(env.NEX_AP_PROVIDER_PROMPT_MAX_CHARS),
    maxReplyChars: overrides.maxReplyChars ?? intEnv('NEX_AP_MAX_REPLY_CHARS', 200000, { min: 100, max: 2000000 }, env),
    maxBodyBytes: overrides.maxBodyBytes ?? intEnv('NEX_AP_MAX_BODY_BYTES', 1048576, { min: 1024, max: 16 * 1048576 }, env),
    maxConcurrentTasks: overrides.maxConcurrentTasks ?? intEnv('NEX_AP_MAX_CONCURRENT_TASKS', 8, { min: 1, max: 64 }, env),
    providerSessionTaskLimit: overrides.providerSessionTaskLimit ?? intEnv('NEX_AP_PROVIDER_SESSION_LIMIT', 200, { min: 0, max: 100000 }, env),
    providerDailyTaskLimit: overrides.providerDailyTaskLimit ?? intEnv('NEX_AP_PROVIDER_DAILY_LIMIT', 500, { min: 0, max: 1000000 }, env),
    quotaPersist,
    quotaStateFile,
    quotaAuthorityMode,
    quotaAuthorityFile,
    quotaAuthorityLockTimeoutMs,
    maxClockSkewMs,
    deviceId,
    paymentScope,
    quotaSeedInitialStates,
    quotaReservationTtlMs,
    quotaProbeBaseMs,
    quotaProbeMaxMs,
    quotaMaxFailoverAttempts,
    fallbackMode,
    fallbackMaxHops,
    apiFallback: {
      enabled: apiEnabled,
      url: apiUrl || apiUrlRaw || null,
      tokenFile: apiTokenFile,
      models: apiModels,
      timeoutMs: apiTimeoutMs,
      allowTools: apiAllowTools,
      allowRemote: apiAllowRemote,
    },
    fallbackIdempotencyTtlMs,
    fallbackIdempotencyMaxEntries,
    fallbackIdempotencyPersist,
    fallbackIdempotencyFile,
    fallbackIdempotencyLeaseMs,
    queueEnabled,
    queueMaxLength,
    queueMaxWaitMs,
    queueBackgroundMaxWaitMs,
    queueAgingMs,
    providerConcurrency,
    firstTokenTimeoutMs,
    readCoalesceMaxFreshnessMs,
    v5DecisionEnabled,
    v5FailureMemoryFile,
    v5FailureMemoryTtlMs,
    v6Mode,
    v7Mode,
    v7WorkflowFile,
    v7WorkflowMaxTasks: overrides.v7WorkflowMaxTasks ?? intEnv('NEX_AP_V7_WORKFLOW_MAX_TASKS', 200, { min: 1, max: 2000 }, env),
    v8Mode,
    v8DisabledFeatures,
    v8SessionFile,
    v8ScheduleFile,
    v8NegativeCacheTtlMs: overrides.v8NegativeCacheTtlMs ?? intEnv('NEX_AP_V8_NEGATIVE_CACHE_TTL_MS', 30000, { min: 1000, max: 60000 }, env),
    v8BundleConcurrency: overrides.v8BundleConcurrency ?? intEnv('NEX_AP_V8_BUNDLE_CONCURRENCY', 4, { min: 1, max: 4 }, env),
    v8WeakWorkPc: overrides.v8WeakWorkPc ?? boolEnv('NEX_AP_V8_WEAK_WORK_PC', false, env),
    v8StarvationMs: overrides.v8StarvationMs ?? intEnv('NEX_AP_V8_STARVATION_MS', 300000, { min: 1000, max: 86400000 }, env),
    v8IdempotencyTtlMs: overrides.v8IdempotencyTtlMs ?? intEnv('NEX_AP_V8_IDEMPOTENCY_TTL_MS', 600000, { min: 1000, max: 3600000 }, env),
    v9Mode,
    v9DisabledFeatures,
    v9SourceAlias,
    v9SourceCommit,
    v9RunId,
    v9TemplateDir,
    v9FixRoot,
    v9AnalysisFile,
    v9AnalysisTtlMs: overrides.v9AnalysisTtlMs ?? intEnv('NEX_AP_V9_ANALYSIS_TTL_MS', 30000, { min: 100, max: 3600000 }, env),
    v9MaxRetries: overrides.v9MaxRetries ?? intEnv('NEX_AP_V9_MAX_RETRIES', 2, { min: 0, max: 10 }, env),
    v9Offline: overrides.v9Offline ?? boolEnv('NEX_AP_V9_OFFLINE', false, env),
    maxBridgePayloadBytes: overrides.maxBridgePayloadBytes ?? 8 * 1024 * 1024,
    quiet: overrides.quiet ?? (env.NEX_AP_QUIET === '1'),
  };
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('Invalid port');
  return config;
}

export function ensureToken(config) {
  if (!config.token) config.token = getOrCreateToken(config.runtimeDir);
  return config.token;
}
