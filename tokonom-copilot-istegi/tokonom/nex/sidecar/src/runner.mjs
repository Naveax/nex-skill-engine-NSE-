import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HttpError, SERVICE_NAME, SERVICE_VERSION, tokenSafeEqual } from './config.mjs';
import { BASE_PROVIDER_IDS, PROVIDER_BY_ID, PROVIDERS, validateWebEvent } from './protocol.mjs';
import { QuotaManager } from './quota.mjs';

const MAX_ACTIVITY = 50;
const RECENT_ACTIVITY_LIMIT = 30;
const MAX_RECENT_TASKS = 50;

function abortError() {
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted', 'AbortError');
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * WebRunner owns authenticated extension connections and in-flight web tasks.
 * No prompt/reply/token content is written to logs.
 */
export class WebRunner extends EventEmitter {
  constructor({
    token,
    requestTimeoutMs = 180000,
    maxConcurrentTasks = 8,
    providerSessionTaskLimit = 200,
    providerDailyTaskLimit = 500,
    runtimeDir = null,
    quotaStateFile = null,
    quotaAuthorityMode = null,
    quotaAuthorityFile = null,
    quotaAuthorityLockTimeoutMs = 3000,
    maxClockSkewMs = 300000,
    deviceId = 'local',
    paymentScope = null,
    quotaPersist = true,
    quotaSeedInitialStates = true,
    quotaReservationTtlMs = 180000,
    quotaProbeBaseMs = 60000,
    quotaProbeMaxMs = 30 * 60 * 1000,
    queueEnabled = true,
    queueMaxLength = 64,
    queueMaxWaitMs = 30000,
    queueBackgroundMaxWaitMs = 120000,
    queueAgingMs = 5000,
    providerConcurrency = 1,
    firstTokenTimeoutMs = 45000,
    quota = null,
    now = Date.now,
    logger = null,
  } = {}) {
    super();
    if (!token) throw new Error('token required');
    this.token = token;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxConcurrentTasks = maxConcurrentTasks;
    this.queueEnabled = queueEnabled !== false && Number(queueMaxLength) > 0;
    this.queueMaxLength = Math.max(0, Math.floor(Number(queueMaxLength) || 0));
    this.queueMaxWaitMs = Math.max(50, Math.floor(Number(queueMaxWaitMs) || 30000));
    this.queueBackgroundMaxWaitMs = Math.max(50, Math.floor(Number(queueBackgroundMaxWaitMs) || 120000));
    this.queueAgingMs = Math.max(100, Math.floor(Number(queueAgingMs) || 5000));
    this.providerConcurrency = Math.max(1, Math.min(16, Math.floor(Number(providerConcurrency) || 1)));
    this.firstTokenTimeoutMs = Math.max(0, Math.min(900000, Math.floor(Number(firstTokenTimeoutMs) || 0)));
    this.queue = [];
    this.providerActive = new Map();
    this.metrics = {
      startedAt: this._now ? this._now() : Date.now(),
      tasks: 0, ok: 0, failed: 0, cancelled: 0, queueRejected: 0, queueTimeouts: 0,
      queueWaitSamples: [], serviceSamples: [], firstTokenSamples: [], records: [],
    };
    this.providerSessionTaskLimit = providerSessionTaskLimit;
    this.providerDailyTaskLimit = providerDailyTaskLimit;
    this._now = typeof now === 'function' ? now : Date.now;
    this.metrics.startedAt = this._now();
    this.logger = logger;
    this.sessionId = crypto.randomUUID();
    this.startedAt = this._now();
    this.connection = null;
    this.pending = new Map();
    this.recentTasks = [];
    this.opencodeActivity = [];
    this.agentRoster = null;
    this.quotaManager = quota || new QuotaManager({
      runtimeDir,
      stateFile: quotaStateFile,
      persist: quotaPersist,
      now: this._now,
      sessionLimit: providerSessionTaskLimit,
      dailyLimit: providerDailyTaskLimit,
      sessionId: this.sessionId,
      logger: this.logger,
      reservationTtlMs: Math.max(Number(quotaReservationTtlMs) || 180000, requestTimeoutMs + 30000),
      probeBaseMs: quotaProbeBaseMs,
      probeMaxMs: quotaProbeMaxMs,
      seedInitialStates: quotaSeedInitialStates,
      ...(quotaAuthorityMode ? { authorityMode: quotaAuthorityMode } : {}),
      ...(quotaAuthorityFile ? { authorityFile: quotaAuthorityFile } : {}),
      authorityLockTimeoutMs: quotaAuthorityLockTimeoutMs,
      maxClockSkewMs,
      deviceId,
      paymentScope,
    });
  }

  /**
   * Read-only legacy quota view for one provider (session/daily task counters).
   * Rich quota state/windows/eligibility live in providerQuotaView() and GET /v1/quota.
   */
  providerQuota(provider) {
    return this.quotaManager.quotaSummary(provider);
  }

  providerQuotaView(provider) {
    return this.quotaManager.providerView(provider, {
      supportedProviderIds: this.supportedProviderIds(),
      connected: this.isConnected(),
    });
  }

  quotaView(ref) {
    return this.quotaManager.providerViewByIdOrModel(ref, {
      supportedProviderIds: this.supportedProviderIds(),
      connected: this.isConnected(),
    });
  }

  quotaStatus() {
    return this.quotaManager.status({
      supportedProviderIds: this.supportedProviderIds(),
      connected: this.isConnected(),
    });
  }

  selectQuotaRoute({ requestedProvider, requiresTools = false, excluded = [], strict = false } = {}) {
    return this.quotaManager.selectRoute({
      requestedProvider,
      candidates: this.supportedProviderIds(),
      requiresTools,
      excluded,
      strict,
    });
  }

  isAtCapacity() {
    return this.pending.size >= this.maxConcurrentTasks;
  }

  concurrency() {
    return {
      pending: this.pending.size,
      maxConcurrentTasks: this.maxConcurrentTasks,
      availableSlots: Math.max(0, this.maxConcurrentTasks - this.pending.size),
    };
  }

  _providerActive(provider) {
    return this.providerActive.get(provider) || 0;
  }

  _hasDispatchCapacity(provider) {
    if (this.pending.size >= this.maxConcurrentTasks) return false;
    if (this.queueEnabled && this._providerActive(provider) >= this.providerConcurrency) return false;
    return true;
  }

  _acquireProviderSlot(provider) {
    this.providerActive.set(provider, this._providerActive(provider) + 1);
  }

  _releaseProviderSlot(provider) {
    const next = this._providerActive(provider) - 1;
    if (next <= 0) this.providerActive.delete(provider);
    else this.providerActive.set(provider, next);
  }

  _waitLimitMs(priority, maxWaitMs) {
    const raw = Number(maxWaitMs);
    const fallback = priority === 'background' ? this.queueBackgroundMaxWaitMs : this.queueMaxWaitMs;
    const chosen = Number.isFinite(raw) && raw > 0 ? raw : fallback;
    return Math.max(50, Math.min(600000, Math.floor(chosen)));
  }

  queueInfo() {
    const now = this._now();
    const queuedByProvider = {};
    let interactive = 0;
    let background = 0;
    let oldestWaitMs = 0;
    for (const e of this.queue) {
      if (!e || e.settled) continue;
      queuedByProvider[e.provider] = (queuedByProvider[e.provider] || 0) + 1;
      if (e.priority === 'background') background += 1; else interactive += 1;
      oldestWaitMs = Math.max(oldestWaitMs, Math.max(0, now - e.enqueuedAt));
    }
    return {
      enabled: this.queueEnabled,
      length: this.queue.filter(e => e && !e.settled).length,
      maxLength: this.queueMaxLength,
      agingMs: this.queueAgingMs,
      maxWaitMs: this.queueMaxWaitMs,
      backgroundMaxWaitMs: this.queueBackgroundMaxWaitMs,
      providerConcurrency: this.providerConcurrency,
      activeByProvider: Object.fromEntries([...this.providerActive.entries()]),
      queuedByProvider,
      interactiveQueued: interactive,
      backgroundQueued: background,
      oldestWaitMs,
    };
  }

  _percentile(sorted, p) {
    if (!sorted.length) return null;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
  }

  _summary(samples) {
    const values = samples.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
    if (!values.length) return { count: 0, p50: null, p95: null, max: null, mean: null };
    const sum = values.reduce((a, b) => a + b, 0);
    return {
      count: values.length,
      p50: this._percentile(values, 50),
      p95: this._percentile(values, 95),
      max: values[values.length - 1],
      mean: Number((sum / values.length).toFixed(2)),
    };
  }

  metricsSnapshot() {
    const m = this.metrics;
    const byProvider = {};
    const serviceByProvider = {};
    const queueByPriority = { interactive: [], background: [] };
    for (const s of m.queueWaitSamples) {
      if (!byProvider[s.provider]) byProvider[s.provider] = [];
      byProvider[s.provider].push(s.ms);
      if (s.priority === 'background') queueByPriority.background.push(s.ms);
      else queueByPriority.interactive.push(s.ms);
    }
    for (const s of m.serviceSamples) {
      if (!serviceByProvider[s.provider]) serviceByProvider[s.provider] = [];
      serviceByProvider[s.provider].push(s.ms);
    }
    const queueByProvider = {};
    for (const [provider, arr] of Object.entries(byProvider)) queueByProvider[provider] = this._summary(arr);
    const service = {};
    for (const [provider, arr] of Object.entries(serviceByProvider)) service[provider] = this._summary(arr);
    const firstTokenByProvider = {};
    for (const s of m.firstTokenSamples || []) {
      if (!firstTokenByProvider[s.provider]) firstTokenByProvider[s.provider] = [];
      firstTokenByProvider[s.provider].push(s.ms);
    }
    const firstToken = {};
    for (const [provider, arr] of Object.entries(firstTokenByProvider)) firstToken[provider] = this._summary(arr);
    return {
      schema: 'nex.queue.metrics.v1',
      started_at: new Date(m.startedAt).toISOString(),
      uptime_ms: Math.max(0, this._now() - m.startedAt),
      tasks: { total: m.tasks, ok: m.ok, failed: m.failed, cancelled: m.cancelled, queue_rejected: m.queueRejected, queue_timeouts: m.queueTimeouts },
      queue: this.queueInfo(),
      queue_wait_ms: {
        overall: this._summary(m.queueWaitSamples.map(s => s.ms)),
        interactive: this._summary(queueByPriority.interactive),
        background: this._summary(queueByPriority.background),
        by_provider: queueByProvider,
      },
      service_ms: { overall: this._summary(m.serviceSamples.map(s => s.ms)), by_provider: service },
      first_token_ms: { overall: this._summary((m.firstTokenSamples || []).map(s => s.ms)), by_provider: firstToken },
      recent: m.records.slice(-50),
    };
  }

  _recordOutcome(record) {
    const m = this.metrics;
    m.records.push({ at: new Date(this._now()).toISOString(), ...record });
    if (m.records.length > 500) m.records.splice(0, m.records.length - 500);
  }

  _taskSummary(p, outcome = null) {
    const base = {
      taskId: p.id,
      clientTaskId: p.clientTaskId || null,
      agentId: p.agentId || null,
      provider: p.provider,
      model: p.model || null,
      startedAt: new Date(p.startedAt).toISOString(),
      sent: !!p.sent,
      ...(p.route ? { route: p.route } : {}),
    };
    if (!outcome) return base;
    return {
      ...base,
      endedAt: outcome.endedAt,
      durationMs: outcome.durationMs,
      ok: outcome.ok === true,
      code: outcome.code || null,
      uncertain: outcome.uncertain === true,
    };
  }

  _recordTask(p, outcome) {
    const endedAtMs = this._now();
    const entry = this._taskSummary(p, {
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs: Math.max(0, endedAtMs - p.startedAt),
      ok: outcome.ok === true,
      code: outcome.code || null,
      uncertain: outcome.uncertain === true,
    });
    this.recentTasks.push(entry);
    if (this.recentTasks.length > MAX_RECENT_TASKS) {
      this.recentTasks.splice(0, this.recentTasks.length - MAX_RECENT_TASKS);
    }
  }

  // Sanitized job lifecycle event for /v1/events subscribers. Never includes prompt or reply text.
  _emitTaskEvent(type, p, extra = {}) {
    const ev = {
      type,
      jobId: p.id,
      requestId: p.clientTaskId || null,
      agentId: p.agentId || null,
      provider: p.provider,
      model: p.model || null,
      at: new Date(this._now()).toISOString(),
      ...extra,
    };
    try {
      this.emit('task', ev);
    } catch {}
  }

  /**
   * Look up a task by sidecar web task id or caller correlation id (X-NEX-Task-Id / X-Request-Id).
   * Returns a sanitized job view compatible with the Model Router NEX Local API job shape, or null.
   * Never returns prompt/reply content or the final reply text.
   */
  job(id) {
    if (typeof id !== 'string' || !id) return null;
    for (const p of this.pending.values()) {
      if (p.settled) continue;
      if (p.id !== id && p.clientTaskId !== id) continue;
      const s = this._taskSummary(p);
      return {
        id: s.taskId,
        status: 'running',
        requestId: s.clientTaskId,
        agentId: s.agentId,
        provider: s.provider,
        model: s.model,
        createdAt: s.startedAt,
        startedAt: s.startedAt,
        endedAt: null,
        sent: s.sent,
        ok: null,
        code: null,
        uncertain: false,
      };
    }
    for (let i = 0; i < this.queue.length; i++) {
      const e = this.queue[i];
      if (!e || e.settled) continue;
      if (e.id !== id && e.clientTaskId !== id) continue;
      return {
        id: e.id,
        status: 'queued',
        requestId: e.clientTaskId || null,
        agentId: e.agentId || null,
        provider: e.provider,
        model: e.model || null,
        createdAt: new Date(e.enqueuedAt).toISOString(),
        startedAt: null,
        endedAt: null,
        sent: false,
        ok: null,
        code: null,
        uncertain: false,
        priority: e.priority,
        queuePosition: i + 1,
      };
    }
    for (let i = this.recentTasks.length - 1; i >= 0; i--) {
      const t = this.recentTasks[i];
      if (t.taskId !== id && t.clientTaskId !== id) continue;
      const cancelled = t.code === 'web_cancelled' || t.code === 'client_aborted' || t.code === 'server_stopping';
      const status = t.ok ? 'completed' : (cancelled ? 'cancelled' : 'failed');
      return {
        id: t.taskId,
        status,
        requestId: t.clientTaskId,
        agentId: t.agentId,
        provider: t.provider,
        model: t.model,
        createdAt: t.startedAt,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        durationMs: t.durationMs,
        sent: t.sent,
        ok: t.ok,
        code: t.code,
        uncertain: t.uncertain,
        ...(t.ok ? {} : { error: { code: t.code || 'error' } }),
      };
    }
    return null;
  }

  /**
   * Record the sanitized OpenCode agent roster (one primary master + subagents) reported by the
   * project-local plugin. Only id/name/mode/modelId are accepted and exposed to the panel.
   */
  setRoster(input) {
    const d = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (!Array.isArray(d.agents) || d.agents.length < 1 || d.agents.length > 16) {
      throw new HttpError(400, 'invalid_roster', 'agents must contain 1..16 entries');
    }
    const seen = new Set();
    const agents = [];
    for (const raw of d.agents) {
      const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const id = typeof a.id === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(a.id) ? a.id : null;
      const name = typeof a.name === 'string' && a.name.trim() && a.name.length <= 120 && !/[\u0000-\u001f]/.test(a.name) ? a.name.trim() : null;
      const mode = a.mode === 'primary' || a.mode === 'subagent' ? a.mode : null;
      const modelId = typeof a.modelId === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(a.modelId) ? a.modelId : null;
      if (!id || !name || !mode || !modelId || seen.has(id)) throw new HttpError(400, 'invalid_roster', 'invalid roster entry');
      seen.add(id);
      agents.push({ id, name, mode, modelId });
    }
    const primaries = agents.filter(a => a.mode === 'primary');
    if (primaries.length !== 1) throw new HttpError(400, 'invalid_roster', 'roster must contain exactly one primary agent');
    const defaultAgent = typeof d.defaultAgent === 'string' && seen.has(d.defaultAgent) ? d.defaultAgent : primaries[0].id;
    const roster = { receivedAt: new Date(this._now()).toISOString(), defaultAgent, agents };
    this.agentRoster = roster;
    if (this.isConnected()) this._send(this.connection, { type: 'roster', roster });
    return roster;
  }

  /**
   * Record bounded, sanitized OpenCode agent-step metadata sent by the project-local plugin.
   * Only sessionId/agent/kind/modelId are accepted; prompts, replies, tool text and tokens are
   * never stored or broadcast.
   */
  recordActivity(input) {
    const d = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const sessionId = typeof d.sessionId === 'string' && /^[A-Za-z0-9_.:-]{4,100}$/.test(d.sessionId) ? d.sessionId : null;
    const agent = typeof d.agent === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(d.agent) ? d.agent : null;
    const kind = typeof d.kind === 'string' && /^[A-Za-z0-9_.:-]{1,30}$/.test(d.kind) ? d.kind : null;
    if (!sessionId || !agent || !kind) throw new HttpError(400, 'invalid_activity', 'invalid activity metadata');
    const modelId = typeof d.modelId === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(d.modelId) ? d.modelId : null;
    const entry = { at: new Date(this._now()).toISOString(), sessionId, agent, kind };
    if (modelId) entry.modelId = modelId;
    this.opencodeActivity.push(entry);
    if (this.opencodeActivity.length > MAX_ACTIVITY) this.opencodeActivity.splice(0, this.opencodeActivity.length - MAX_ACTIVITY);
    if (this.isConnected()) this._send(this.connection, { type: 'activity', activity: entry });
    return entry;
  }

  _log(message, meta) {
    try { this.logger?.info?.(message, meta); } catch {}
  }

  isConnected() {
    return !!(this.connection && !this.connection.closed && this.connection.authenticated);
  }

  /**
   * Provider ids currently advertised by the connected controller, or the baseline 8 when no
   * explicit `provider:<id>` capabilities are advertised (real extension / disconnected).
   */
  supportedProviderIds() {
    if (this.isConnected() && Array.isArray(this.connection.supportedProviders)) {
      return this.connection.supportedProviders.slice();
    }
    return BASE_PROVIDER_IDS.slice();
  }

  ensureCapacity() {
    if (this.pending.size >= this.maxConcurrentTasks) {
      if (this.queueEnabled && this.queue.length < this.queueMaxLength) return;
      throw new HttpError(429, 'too_many_tasks', 'too many concurrent web tasks', {
        ...(this.queueEnabled ? { queue_full: true, queue_length: this.queue.length, queue_max: this.queueMaxLength, retry_after_seconds: 1 } : {}),
        max_concurrent: this.maxConcurrentTasks,
        failover_safe: false,
      });
    }
  }

  ensureConnected() {
    if (!this.isConnected()) {
      throw new HttpError(503, 'extension_unavailable', 'NEX Autopilot extension is not connected');
    }
    return this.connection;
  }

  status() {
    const supportedIds = this.supportedProviderIds();
    const supportedById = new Map(PROVIDERS.map(p => [p.id, p]));
    const providerUsage = {};
    for (const id of supportedIds) {
      const p = supportedById.get(id);
      if (!p) continue;
      const used = this.quotaManager.localUsage(p.id);
      providerUsage[p.id] = { session: used.session, daily: used.daily };
    }
    const quota = this.quotaStatus();
    const compactQuota = {
      schema: quota.schema,
      schema_version: quota.schema_version,
      generated_at: quota.generated_at,
      connected: quota.connected,
      persistence: quota.persistence,
      recovered_reservations: quota.recovered_reservations,
      summary: quota.summary,
      quota_groups: quota.quota_groups,
      routing: quota.routing,
      models: quota.models.map(m => ({
        provider: m.provider,
        model: m.model,
        label: m.label,
        state: m.state,
        eligible: m.eligible,
        auto_eligible: m.auto_eligible,
        probe_ready: m.probe_ready,
        selectable: m.selectable,
        advertised: m.advertised,
        registered_only: m.registered_only,
        reason: m.reason,
        route_reason: m.route_reason,
        limit_reached: m.state === 'LIMITED' || m.state === 'COOLDOWN',
        next_eligible_at: m.next_eligible_at,
        retry_after_seconds: m.retry_after_seconds,
        reset_at: m.reset_at,
        limit: m.limit,
        remaining: m.remaining,
        window: m.window,
        quota_group: m.quota_group,
        plan: m.plan,
        quota_score: m.quota_score,
        confidence: m.confidence,
        access_status: m.access_status,
        verification: m.verification,
        updated_at: m.updated_at,
        last_seen: m.last_seen,
      })),
    };
    return {
      connected: this.isConnected(),
      extensionVersion: this.isConnected() ? this.connection.clientVersion || null : null,
      extensionCapabilities: this.isConnected() ? this.connection.capabilities || [] : [],
      pendingRequests: this.pending.size,
      sessionId: this.sessionId,
      startedAt: new Date(this.startedAt).toISOString(),
      providers: supportedIds,
      limits: {
        maxConcurrentTasks: this.maxConcurrentTasks,
        providerSessionTaskLimit: this.providerSessionTaskLimit,
        providerDailyTaskLimit: this.providerDailyTaskLimit,
      },
      providerUsage,
      quota_summary: quota.summary,
      quota: compactQuota,
      concurrency: this.concurrency(),
      queue: this.queueInfo(),
      queuedRequests: this.queue.filter(e => e && !e.settled).length,
      metrics: this.metricsSnapshot(),
      pendingTasks: [...this.pending.values()].filter(p => !p.settled).map(p => this._taskSummary(p)),
      queuedTasks: this.queue.filter(e => e && !e.settled).map((e, i) => ({
        taskId: e.id,
        clientTaskId: e.clientTaskId || null,
        agentId: e.agentId || null,
        provider: e.provider,
        model: e.model || null,
        priority: e.priority,
        queuePosition: i + 1,
        enqueuedAt: new Date(e.enqueuedAt).toISOString(),
        waitedMs: Math.max(0, this._now() - e.enqueuedAt),
        deadlineAt: new Date(e.deadlineAt).toISOString(),
      })),
      recentTasks: this.recentTasks.map(t => ({ ...t })),
      opencodeActivity: this.opencodeActivity.slice(-RECENT_ACTIVITY_LIMIT),
      agentRoster: this.agentRoster,
    };
  }

  attachConnection(conn, req = null) {
    conn.authenticated = false;
    conn.clientVersion = null;
    conn.capabilities = [];
    conn.authTimer = setTimeout(() => {
      if (!conn.authenticated) conn.close(4401, 'auth timeout');
    }, 10000);
    if (typeof conn.authTimer.unref === 'function') conn.authTimer.unref();
    conn.on('message', text => this._onMessage(conn, text));
    conn.on('close', () => this._onClose(conn));
  }

  _send(conn, obj) {
    if (!conn || conn.closed) return false;
    try {
      return conn.sendText(JSON.stringify(obj));
    } catch {
      return false;
    }
  }

  _protocolClose(conn, reason, code = 4400) {
    this._send(conn, { type: 'error', code: 'protocol_error', message: 'invalid message' });
    conn.close(code, String(reason || 'protocol_error').slice(0, 120));
  }

  _onMessage(conn, text) {
    if (conn.closed) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this._protocolClose(conn, 'invalid_json');
      return;
    }
    if (!conn.authenticated) {
      const tokenOk = msg && msg.type === 'hello' && msg.role === 'extension' && tokenSafeEqual(msg.token, this.token);
      if (!tokenOk) {
        this._send(conn, { type: 'error', code: 'unauthorized', message: 'invalid hello or token' });
        conn.close(4401, 'unauthorized');
        return;
      }
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
      conn.authenticated = true;
      conn.clientVersion = typeof msg.version === 'string' ? msg.version.slice(0, 40) : 'unknown';
      conn.capabilities = Array.isArray(msg.capabilities)
        ? msg.capabilities.filter(s => typeof s === 'string' && s.length <= 60).slice(0, 32)
        : [];
      // A controller may advertise extended provider support as `provider:<id>` capabilities.
      // Controllers that advertise none keep the baseline 8-provider catalog (backward compatible
      // with the real extension). Unknown provider ids are ignored.
      const providerCaps = conn.capabilities.filter(s => s.startsWith('provider:'));
      if (providerCaps.length > 0) {
        const advertised = [];
        for (const cap of providerCaps) {
          const id = cap.slice('provider:'.length);
          if (PROVIDER_BY_ID.has(id) && !advertised.includes(id)) advertised.push(id);
        }
        conn.supportedProviders = advertised;
      } else {
        conn.supportedProviders = null;
      }
      const old = this.connection;
      this.connection = conn;
      if (old && old !== conn) {
        this._failPendingForConn(old, 422, 'extension_replaced', 'extension connection replaced');
        try { old.close(4001, 'replaced'); } catch {}
      }
      this._send(conn, {
        type: 'hello_ack',
        server: SERVICE_NAME,
        version: SERVICE_VERSION,
        sessionId: this.sessionId,
      });
      this._log('extension connected', { version: conn.clientVersion, capabilities: conn.capabilities.length });
      this.emit('connected', conn);
      return;
    }

    if (!msg || typeof msg.type !== 'string') {
      this._protocolClose(conn, 'invalid_message');
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'ping') {
      this._send(conn, { type: 'pong', ts: Date.now() });
      return;
    }
    if (msg.type === 'web_event') {
      const ev = validateWebEvent(msg);
      if (!ev) {
        this._protocolClose(conn, 'invalid_web_event');
        return;
      }
      this._onWebEvent(conn, ev);
      return;
    }
    this._protocolClose(conn, 'unknown_type');
  }

  _onClose(conn) {
    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }
    if (this.connection === conn) {
      this.connection = null;
      this._log('extension disconnected', {});
      this.emit('disconnected');
    }
    this._failPendingForConn(conn, 422, 'extension_disconnected', 'extension disconnected before web task finished');
  }

  _failPendingForConn(conn, statusCode, code, message) {
    for (const p of [...this.pending.values()]) {
      if (p.conn !== conn) continue;
      p.settleReject(new HttpError(statusCode, code, message, { uncertain: p.sent }));
    }
  }

  _sendCancel(p, reason) {
    if (p.conn && !p.conn.closed) this._send(p.conn, { type: 'web_cancel', id: p.id, reason });
  }

  _onWebEvent(conn, ev) {
    const p = this.pending.get(ev.id);
    if (!p || p.conn !== conn || p.settled) return;
    const d = ev.data || {};
    if (ev.event === 'accepted' || ev.event === 'status') return;
    if (ev.event === 'sent') {
      p.sent = true;
      if (typeof p.armFirstToken === 'function') p.armFirstToken();
      return;
    }
    if (ev.event === 'reply_delta') {
      if (typeof p.markFirstToken === 'function') p.markFirstToken();
      p.deltaText += d.text;
      if (p.onDelta) {
        try {
          p.onDelta(d.text);
        } catch (e) {
          this._sendCancel(p, 'delta_consumer_error');
          p.settleReject(e);
        }
      }
      return;
    }
    if (ev.event === 'reply_final') {
      if (typeof p.markFirstToken === 'function') p.markFirstToken();
      const finalText = d.text;
      if (p.deltaText && !finalText.startsWith(p.deltaText)) {
        p.settleReject(new HttpError(422, 'reply_stream_mismatch', 'streamed web reply did not match final reply text'));
        return;
      }
      p.settleResolve(finalText);
      return;
    }
    if (ev.event === 'error') {
      if (typeof p.clearFirstToken === 'function') p.clearFirstToken();
      const code = typeof d.code === 'string' ? d.code : 'web_error';
      const uncertain = !!(p.sent || code === 'uncertain' || code === 'send_uncertain');
      const extra = { uncertain };
      // Optional sanitized quota hints from the controller (never arbitrary prompt/reply text).
      for (const key of ['retryAfterSeconds', 'retry_after_seconds']) {
        if (typeof d[key] === 'number' && Number.isFinite(d[key]) && d[key] >= 0) {
          extra.retryAfterSeconds = Math.min(d[key], 365 * 24 * 3600);
          break;
        }
      }
      for (const key of ['reset_at', 'resetAt', 'next_eligible_at']) {
        if (typeof d[key] === 'string' && d[key].length <= 48) { extra.reset_at = d[key]; break; }
      }
      if (typeof d.quota_scope === 'string' && ['provider', 'quota_group', 'shared'].includes(d.quota_scope)) {
        extra.quota_scope = d.quota_scope;
      }
      if (d.shared === true) extra.shared = true;
      if (typeof d.evidence === 'string' && d.evidence.trim()) extra.evidence = d.evidence.slice(0, 300);
      p.settleReject(new HttpError(422, code, d.message || 'web provider task failed', extra));
      return;
    }
    if (ev.event === 'cancelled') {
      if (typeof p.clearFirstToken === 'function') p.clearFirstToken();
      p.settleReject(new HttpError(422, 'web_cancelled', d.message || 'web task cancelled', { uncertain: p.sent }));
    }
  }

  /**
   * Run one web chat task through the connected extension.
   * Admission is guarded by the persistent quota manager: a reservation is taken before dispatch
   * and either committed on success or released (with conservative usage retention) on failure.
   * Resolves to the final reply text. Rejects with HttpError on failure.
   */
  chat({ provider, prompt, signal = null, onDelta = null, model = null, clientTaskId = null, agentId = null, onCreated = null, route = null, priority = 'interactive', maxWaitMs = null, onQueueInfo = null, beforeDispatch = null } = {}) {
    if (!PROVIDER_BY_ID.has(provider)) return Promise.reject(new HttpError(400, 'unknown_provider', 'unknown provider'));
    if (typeof prompt !== 'string' || !prompt.trim()) return Promise.reject(new HttpError(400, 'empty_prompt', 'prompt is empty'));
    if (signal && signal.aborted) return Promise.reject(abortError());
    try {
      this.ensureConnected();
    } catch (e) {
      return Promise.reject(e);
    }
    if (!this.supportedProviderIds().includes(provider)) {
      return Promise.reject(new HttpError(400, 'provider_not_supported', 'provider is not advertised by the connected controller'));
    }
    const prio = priority === 'background' ? 'background' : 'interactive';
    const args = { provider, prompt, signal, onDelta, model, clientTaskId, agentId, onCreated, route, priority: prio, onQueueInfo, beforeDispatch: typeof beforeDispatch === 'function' ? beforeDispatch : null };
    if (this._hasDispatchCapacity(provider)) {
      this._acquireProviderSlot(provider);
      return this._dispatchTask(args, { queuedMs: 0, priority: prio, slotAcquired: true });
    }
    if (!this.queueEnabled) {
      return Promise.reject(new HttpError(429, 'too_many_tasks', 'too many concurrent web tasks'));
    }
    if (this.queue.filter(e => e && !e.settled).length >= this.queueMaxLength) {
      this.metrics.queueRejected += 1;
      this.metrics.failed += 1;
      this._recordOutcome({ provider, priority: prio, outcome: 'queue_rejected' });
      return Promise.reject(new HttpError(429, 'too_many_tasks', 'web task queue is full', {
        queue_full: true, queue_length: this.queue.length, queue_max: this.queueMaxLength,
        retry_after_seconds: 1, failover_safe: false,
      }));
    }
    return this._enqueueTask(args, this._waitLimitMs(prio, maxWaitMs));
  }

  _queueScore(entry, nowMs) {
    const base = entry.priority === 'background' ? 0 : 50;
    const waited = Math.max(0, nowMs - entry.enqueuedAt);
    return base + (waited / this.queueAgingMs) * 100;
  }

  _cleanupQueueEntry(entry) {
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.signal && entry.onAbort) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
    }
    entry.onAbort = null;
  }

  _enqueueTask(args, waitMs) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const now = this._now();
      const entry = {
        ...args, id, enqueuedAt: now, deadlineAt: now + waitMs, waitLimitMs: waitMs,
        settled: false, started: false, resolve, reject,
      };
      const removeFromQueue = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        removeFromQueue();
        entry.settled = true;
        this._cleanupQueueEntry(entry);
        const waited = Math.max(0, this._now() - entry.enqueuedAt);
        this.metrics.queueTimeouts += 1;
        this.metrics.failed += 1;
        this._recordOutcome({ provider: entry.provider, priority: entry.priority, outcome: 'queue_timeout', queued_ms: waited });
        this._emitTaskEvent('job.queue_timeout', {
          id: entry.id, provider: entry.provider, model: entry.model || null,
          clientTaskId: entry.clientTaskId || null, agentId: entry.agentId || null,
        }, { status: 'queue_timeout', priority: entry.priority, queued_ms: waited });
        reject(new HttpError(503, 'queue_timeout', `web task waited ${waited}ms for a provider slot; no dispatch occurred`, {
          queue_timeout: true, waited_ms: waited, wait_limit_ms: waitMs, sent: false,
          retry_after_seconds: 1, failover_safe: false, provider: entry.provider, priority: entry.priority,
        }));
      }, waitMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      if (args.signal) {
        if (args.signal.aborted) {
          entry.settled = true;
          this._cleanupQueueEntry(entry);
          reject(abortError());
          return;
        }
        entry.onAbort = () => {
          if (entry.settled) return;
          removeFromQueue();
          entry.settled = true;
          this._cleanupQueueEntry(entry);
          const waited = Math.max(0, this._now() - entry.enqueuedAt);
          this.metrics.cancelled += 1;
          this._recordOutcome({ provider: entry.provider, priority: entry.priority, outcome: 'cancelled_queued', queued_ms: waited });
          this._emitTaskEvent('job.cancelled', {
            id: entry.id, provider: entry.provider, model: entry.model || null,
            clientTaskId: entry.clientTaskId || null, agentId: entry.agentId || null,
          }, { status: 'cancelled', code: 'client_aborted', queued: true, priority: entry.priority, queued_ms: waited });
          reject(abortError());
        };
        args.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.queue.push(entry);
      this._emitTaskEvent('job.queued', {
        id: entry.id, provider: entry.provider, model: entry.model || null,
        clientTaskId: entry.clientTaskId || null, agentId: entry.agentId || null,
      }, { status: 'queued', priority: entry.priority, queue_length: this.queue.length, wait_limit_ms: waitMs });
    });
  }

  _pumpQueue() {
    if (!this.queueEnabled) return;
    for (;;) {
      this.queue = this.queue.filter(e => e && !e.settled);
      if (!this.queue.length || this.pending.size >= this.maxConcurrentTasks) break;
      const now = this._now();
      // A blocked/saturated provider is skipped so it never stalls other providers' queued work.
      const candidates = this.queue.filter(e => this._providerActive(e.provider) < this.providerConcurrency);
      if (!candidates.length) break;
      candidates.sort((a, b) => {
        const diff = this._queueScore(b, now) - this._queueScore(a, now);
        return diff !== 0 ? diff : ((a.enqueuedAt - b.enqueuedAt) || (a.id < b.id ? -1 : 1));
      });
      const entry = candidates[0];
      const idx = this.queue.indexOf(entry);
      if (idx >= 0) this.queue.splice(idx, 1);
      entry.started = true;
      this._cleanupQueueEntry(entry);
      const queuedMs = Math.max(0, this._now() - entry.enqueuedAt);
      this.metrics.queueWaitSamples.push({ provider: entry.provider, priority: entry.priority, ms: queuedMs });
      if (this.metrics.queueWaitSamples.length > 1000) this.metrics.queueWaitSamples.splice(0, this.metrics.queueWaitSamples.length - 1000);
      this._emitTaskEvent('job.dequeued', {
        id: entry.id, provider: entry.provider, model: entry.model || null,
        clientTaskId: entry.clientTaskId || null, agentId: entry.agentId || null,
      }, { status: 'dequeued', priority: entry.priority, queued_ms: queuedMs, queue_length: this.queue.length });
      this._acquireProviderSlot(entry.provider);
      let dispatchPromise;
      try {
        dispatchPromise = this._dispatchTask({
          provider: entry.provider, prompt: entry.prompt, signal: entry.signal, onDelta: entry.onDelta,
          model: entry.model, clientTaskId: entry.clientTaskId, agentId: entry.agentId, onCreated: entry.onCreated,
          route: entry.route, priority: entry.priority, onQueueInfo: entry.onQueueInfo,
          beforeDispatch: typeof entry.beforeDispatch === 'function' ? entry.beforeDispatch : null,
        }, { queuedMs, priority: entry.priority, slotAcquired: true, taskId: entry.id });
      } catch (e) {
        this._releaseProviderSlot(entry.provider);
        if (!entry.settled) { entry.settled = true; entry.reject(e); }
        continue;
      }
      dispatchPromise.then(
        text => { if (!entry.settled) { entry.settled = true; entry.resolve(text); } },
        err => { if (!entry.settled) { entry.settled = true; entry.reject(err); } },
      );
    }
  }

  _dispatchTask({ provider, prompt, signal = null, onDelta = null, model = null, clientTaskId = null, agentId = null, onCreated = null, route = null, priority = 'interactive', onQueueInfo = null, beforeDispatch = null } = {}, meta = {}) {
    const queuedMs = Math.max(0, Number(meta.queuedMs) || 0);
    const slotHeld = meta.slotAcquired !== false;
    const releaseSlot = () => {
      if (!slotHeld) return;
      this._releaseProviderSlot(provider);
      this._pumpQueue();
    };
    let conn;
    try {
      conn = this.ensureConnected();
      if (!this.supportedProviderIds().includes(provider)) {
        throw new HttpError(400, 'provider_not_supported', 'provider is not advertised by the connected controller');
      }
    } catch (e) {
      releaseSlot();
      this.metrics.failed += 1;
      this._recordOutcome({ provider, priority, outcome: 'dispatch_unavailable', code: e?.code || 'error', queued_ms: queuedMs });
      return Promise.reject(e);
    }
    // Opt-in immediate pre-dispatch verification (V6C). Runs right before the lower layer's
    // authoritative quotaManager.reserve; it never creates a reservation of its own.
    if (typeof beforeDispatch === 'function') {
      try {
        const verified = beforeDispatch({ provider, requestId: clientTaskId || null, model, route });
        if (verified && verified.allow === false) {
          throw new HttpError(verified.status || 409, verified.code || 'v6_pre_dispatch_blocked', verified.message || 'V6 immediate pre-dispatch verification blocked', {
            ...(verified.meta && typeof verified.meta === 'object' ? verified.meta : {}),
            sent: false, failover_safe: false, automatic_resend_allowed: false,
          });
        }
      } catch (e) {
        const err = e instanceof HttpError ? e : new HttpError(503, 'v6_pre_dispatch_error', String(e?.message || e).slice(0, 180), { sent: false, failover_safe: false });
        releaseSlot();
        this.metrics.failed += 1;
        this._recordOutcome({ provider, priority, outcome: 'v6_pre_dispatch_blocked', code: err.code || 'v6_blocked', queued_ms: queuedMs });
        return Promise.reject(err);
      }
    }
    let reservation;
    try {
      reservation = this.quotaManager.reserve({ provider, requestId: clientTaskId || null });
    } catch (e) {
      releaseSlot();
      this.metrics.failed += 1;
      this._recordOutcome({ provider, priority, outcome: 'reserve_failed', code: e?.code || 'error', queued_ms: queuedMs });
      return Promise.reject(e);
    }
    if (reservation.idempotent) {
      // Never replay an active request id: the existing task owns the quota reservation and its
      // single web send. Quota usage is not double-counted.
      releaseSlot();
      this.metrics.failed += 1;
      this._recordOutcome({ provider, priority, outcome: 'duplicate_active_request', code: 'duplicate_active_request', queued_ms: queuedMs });
      return Promise.reject(new HttpError(409, 'duplicate_active_request', 'an active task already holds this request id', {
        provider,
        reservation_id: reservation.id,
        request_id: clientTaskId || null,
        sent: false,
        failover_safe: false,
      }));
    }
    const reservationId = reservation.id;
    this.metrics.tasks += 1;
    if (typeof onQueueInfo === 'function') {
      try {
        onQueueInfo({ queuedMs, priority, queueLength: this.queue.length, dispatchedAt: new Date(this._now()).toISOString() });
      } catch {}
    }
    return new Promise((resolve, reject) => {
      const id = typeof meta.taskId === 'string' && meta.taskId ? meta.taskId : crypto.randomUUID();
      let timer = null;
      let firstTokenTimer = null;
      let onAbort = null;
      let quotaFinalized = false;
      let slotReleased = false;
      const releaseProviderSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        releaseSlot();
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (firstTokenTimer) clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const recordMetrics = (ok, code, uncertain) => {
        const nowMs = this._now();
        const serviceMs = Math.max(0, nowMs - p.startedAt);
        this.metrics.serviceSamples.push({ provider, ms: serviceMs });
        if (this.metrics.serviceSamples.length > 1000) this.metrics.serviceSamples.splice(0, this.metrics.serviceSamples.length - 1000);
        const cancelled = code === 'web_cancelled' || code === 'client_aborted' || code === 'server_stopping';
        if (ok) this.metrics.ok += 1;
        else if (cancelled) this.metrics.cancelled += 1;
        else this.metrics.failed += 1;
        this._recordOutcome({
          provider, priority, outcome: ok ? 'ok' : (cancelled ? 'cancelled' : (code || 'error')),
          code: code || null, sent: !!p.sent, uncertain: !!uncertain, queued_ms: queuedMs,
          service_ms: serviceMs, first_token_ms: p.firstTokenMs ?? null,
        });
      };
      const p = {
        id,
        conn,
        provider,
        model: typeof model === 'string' && model ? model.slice(0, 80) : null,
        clientTaskId: typeof clientTaskId === 'string' && clientTaskId ? clientTaskId.slice(0, 100) : null,
        agentId: typeof agentId === 'string' && agentId ? agentId.slice(0, 100) : null,
        startedAt: this._now(),
        priority,
        queuedMs,
        onDelta: typeof onDelta === 'function' ? onDelta : null,
        route: route && typeof route === 'object' ? {
          requested_model: typeof route.requested_model === 'string' ? route.requested_model.slice(0, 80) : null,
          requested_provider: typeof route.requested_provider === 'string' ? route.requested_provider.slice(0, 80) : null,
          fallback_used: route.fallback_used === true,
          selected_probe: route.selected_probe === true,
          ...(typeof route.route_reason === 'string' ? { route_reason: route.route_reason.slice(0, 240) } : {}),
          ...(typeof route.fallback_reason === 'string' ? { fallback_reason: route.fallback_reason.slice(0, 240) } : {}),
          ...(typeof route.requested_state === 'string' ? { requested_state: route.requested_state.slice(0, 40) } : {}),
          ...(typeof route.requested_next_eligible_at === 'string' ? { requested_next_eligible_at: route.requested_next_eligible_at.slice(0, 48) } : {}),
        } : null,
        sent: false,
        deltaText: '',
        firstTokenMs: null,
        settled: false,
        settleResolve: text => {
          if (p.settled) return;
          p.settled = true;
          cleanup();
          if (!quotaFinalized) {
            quotaFinalized = true;
            try { this.quotaManager.commit(reservationId); } catch (e) {
              this._log('quota commit failed', { provider, error: String(e?.code || 'error') });
            }
          }
          recordMetrics(true, null, false);
          this._recordTask(p, { ok: true });
          this._emitTaskEvent('job.completed', p, { status: 'completed', queued_ms: queuedMs, priority });
          releaseProviderSlot();
          resolve(text);
        },
        settleReject: rawErr => {
          if (p.settled) return;
          p.settled = true;
          cleanup();
          let err = rawErr;
          if (!err || typeof err !== 'object') err = new HttpError(500, 'error', String(err || 'web task failed'));
          if (err.name === 'AbortError' && !(err instanceof HttpError)) {
            err = new HttpError(499, 'client_aborted', 'request aborted by client', { uncertain: p.sent });
          }
          if (!err.extra || typeof err.extra !== 'object') err.extra = {};
          const code = typeof err.code === 'string' && err.code
            ? String(err.code)
            : (err.name === 'AbortError' ? 'client_aborted' : 'error');
          const uncertain = !!(err.extra.uncertain || p.sent && code === 'uncertain');
          if (!quotaFinalized) {
            quotaFinalized = true;
            try {
              const refund = !p.sent && !uncertain;
              const safeError = {
                name: err.name,
                code: err.code,
                message: typeof err.message === 'string' ? err.message.slice(0, 1000) : '',
                statusCode: err.statusCode,
                extra: { ...err.extra, sent: !!p.sent, uncertain },
              };
              const released = this.quotaManager.release(reservationId, {
                refund,
                error: safeError,
                sent: !!p.sent,
                code,
              });
              const cl = released && released.classification;
              err.extra.sent = !!p.sent;
              err.extra.uncertain = uncertain;
              if (cl) {
                err.extra.failure_category = cl.category;
                err.extra.quota = !!cl.quota;
                err.extra.failover_safe = !!cl.failoverSafe;
                if (cl.reason) err.extra.reason = cl.reason;
                if (cl.reset_kind) err.extra.reset_kind = cl.reset_kind;
                if (cl.local) err.extra.local_budget = true;
                if (Number.isFinite(cl.retry_after_seconds)) err.extra.retry_after_seconds = cl.retry_after_seconds;
                if (cl.reset_at) err.extra.reset_at = cl.reset_at;
              }
            } catch (e) {
              this._log('quota release failed', { provider, error: String(e?.code || 'error') });
              err.extra.sent = !!p.sent;
              err.extra.uncertain = uncertain;
            }
          }
          recordMetrics(false, code, uncertain);
          this._recordTask(p, { ok: false, code, uncertain });
          const cancelled = code === 'web_cancelled' || code === 'client_aborted' || code === 'server_stopping';
          this._emitTaskEvent(cancelled ? 'job.cancelled' : 'job.failed', p, {
            status: cancelled ? 'cancelled' : 'failed',
            code,
            uncertain,
            queued_ms: queuedMs,
            priority,
          });
          releaseProviderSlot();
          reject(err);
        },
      };
      p.clearFirstToken = () => {
        if (firstTokenTimer) clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      };
      p.markFirstToken = () => {
        if (p.firstTokenMs === null) {
          p.firstTokenMs = Math.max(0, this._now() - p.startedAt);
          if (!Array.isArray(this.metrics.firstTokenSamples)) this.metrics.firstTokenSamples = [];
          this.metrics.firstTokenSamples.push({ provider, ms: p.firstTokenMs });
          if (this.metrics.firstTokenSamples.length > 1000) this.metrics.firstTokenSamples.splice(0, this.metrics.firstTokenSamples.length - 1000);
        }
        p.clearFirstToken();
      };
      p.armFirstToken = () => {
        p.clearFirstToken();
        if (!(this.firstTokenTimeoutMs > 0)) return;
        firstTokenTimer = setTimeout(() => {
          if (p.settled) return;
          this._sendCancel(p, 'first_token_timeout');
          p.settleReject(new HttpError(422, 'first_token_timeout', `provider did not emit a first token within ${this.firstTokenTimeoutMs}ms`, {
            first_token_timeout: true, first_token_timeout_ms: this.firstTokenTimeoutMs, frontier: 'first_token',
            sent: p.sent, uncertain: p.sent,
          }));
        }, this.firstTokenTimeoutMs);
        if (typeof firstTokenTimer.unref === 'function') firstTokenTimer.unref();
      };
      timer = setTimeout(() => {
        if (p.settled) return;
        this._sendCancel(p, 'timeout');
        p.settleReject(new HttpError(422, 'web_timeout', 'web provider did not finish before timeout', { uncertain: p.sent }));
      }, this.requestTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      if (signal) {
        onAbort = () => {
          if (p.settled) return;
          this._sendCancel(p, 'client_abort');
          p.settleReject(abortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, p);
      if (typeof onCreated === 'function') {
        try { onCreated(id); } catch {}
      }
      this._emitTaskEvent('job.started', p, { status: 'running', queued_ms: queuedMs, priority });
      p.armFirstToken();
      const sent = this._send(conn, {
        type: 'web_request',
        id,
        provider,
        prompt,
        timeoutMs: this.requestTimeoutMs,
      });
      if (!sent) {
        p.settleReject(new HttpError(503, 'extension_unavailable', 'failed to send request to extension'));
      }
    });
  }

  cancelById(id, reason = 'cancelled_by_client') {
    let p = this.pending.get(id);
    if (!p) {
      for (const cand of this.pending.values()) {
        if (cand.clientTaskId && cand.clientTaskId === id) { p = cand; break; }
      }
    }
    if (p) {
      this._sendCancel(p, reason);
      p.settleReject(new HttpError(422, 'web_cancelled', 'web task cancelled by client', { uncertain: p.sent }));
      return true;
    }
    for (const e of [...this.queue]) {
      if (!e || e.settled) continue;
      if (e.id !== id && e.clientTaskId !== id) continue;
      const idx = this.queue.indexOf(e);
      if (idx >= 0) this.queue.splice(idx, 1);
      e.settled = true;
      this._cleanupQueueEntry(e);
      const waited = Math.max(0, this._now() - e.enqueuedAt);
      this.metrics.cancelled += 1;
      this._recordOutcome({ provider: e.provider, priority: e.priority, outcome: 'cancelled_queued', code: 'web_cancelled', queued_ms: waited });
      this._emitTaskEvent('job.cancelled', {
        id: e.id, provider: e.provider, model: e.model || null,
        clientTaskId: e.clientTaskId || null, agentId: e.agentId || null,
      }, { status: 'cancelled', code: 'web_cancelled', queued: true, priority: e.priority, queued_ms: waited });
      e.reject(new HttpError(422, 'web_cancelled', 'web task cancelled by client', { sent: false, queued: true }));
      return true;
    }
    return false;
  }

  cancelAll(reason = 'cancelled_by_server') {
    let count = 0;
    for (const p of [...this.pending.values()]) {
      if (p.settled) continue;
      this._sendCancel(p, reason);
      p.settleReject(new HttpError(422, 'web_cancelled', 'web task cancelled', { uncertain: p.sent }));
      count++;
    }
    for (const e of [...this.queue]) {
      if (!e || e.settled) continue;
      const idx = this.queue.indexOf(e);
      if (idx >= 0) this.queue.splice(idx, 1);
      e.settled = true;
      this._cleanupQueueEntry(e);
      const waited = Math.max(0, this._now() - e.enqueuedAt);
      this.metrics.cancelled += 1;
      this._recordOutcome({ provider: e.provider, priority: e.priority, outcome: 'cancelled_queued', code: 'web_cancelled', queued_ms: waited });
      e.reject(new HttpError(422, 'web_cancelled', 'web task cancelled', { sent: false, queued: true }));
      count++;
    }
    return count;
  }
}
