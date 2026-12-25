/**
 * V19 Universal AI Gateway composition layer (WP731–WP770):
 * provider/model registry + secure vault + capability-negotiated adapters + model intelligence +
 * unified quota/health + cross-provider failover/selection + dashboard API + NEX bridge.
 * It does not implement a duplicate execution engine/scheduler/cache/verifier; it selects and
 * invokes adapters under hard constraints and delegates task execution/verification to existing runtime.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { OpenCodeService } from "../service.ts";
import { DynamicHybridController, type CoreProfileId, type TaskSignalsV17 } from "../v17/profiles.ts";
import { CredentialVault } from "./vault.ts";
import {
  ProviderRegistry, PROVIDER_TYPE_DEFAULTS, validateProviderEndpoint, defaultEndpointPolicy,
  type ProviderRecord, type ProviderInput, type RegisteredModel, type DataClassificationV19,
} from "./registry.ts";
import {
  BaseProviderAdapter, OpenAICompatibleAdapter, OpenCodeNativeAdapter, AnthropicAdapter, GeminiAdapter, ensureAdapterSupports,
  normalizeProviderError, UnsupportedProviderCapabilityError, type AdapterCapabilities, type AdapterChatRequest, type AdapterChatResult, type AdapterContext, type AdapterUsage,
  type ProviderHealthResult, type UniversalProviderAdapter,
} from "./adapters.ts";
import { ModelIntelligenceRegistry, UnifiedQuotaManager, ProviderHealthMonitor, type ModelCapabilityCategory, type VerifiedOutcomeInput } from "./intelligence.ts";
import { NexMultiChatLocalApi, NexMultiChatAdapter, NexTaskBridge, NexLocalApiKeyStore, type NexBackendExecutor, type NexLocalApiOptions } from "./nex.ts";
import { QuotaAuthority, classifyGatewayErrorClass, type QuotaEligibility } from "../v23/quotaRouting.ts";
import { ROUTE_PROFILE_POLICIES, type RouteProfileId } from "../v23/routeProfiles.ts";
import {
  FALLBACK_SYSTEM_NEX, FALLBACK_SYSTEM_ROUTER, buildOutboundFallbackTrace, defaultFallbackTrace, mergeVisitedRoutes,
  type FallbackTrace,
} from "../v23/fallbackTrace.ts";
import { parseV7Notification, type V7Notification } from "../v7/contract.ts";
import { parseV8Notification, type V8Notification } from "../v8/contract.ts";
import { parseV9Notification, type V9Notification } from "../v9/contract.ts";

export class GatewayError extends Error { readonly code: string; readonly status: number; constructor(message: string, code = "gateway_error", status = 400) { super(message); this.name = "GatewayError"; this.code = code; this.status = status; } }
export class NoEligibleProviderError extends GatewayError {
  readonly excluded: string[];
  readonly retryAfterMs: number | null;
  readonly nextEligibleAt: number | null;
  readonly quotaLimited: boolean;
  constructor(message: string, excluded: string[], opts: { retryAfterMs?: number | null; nextEligibleAt?: number | null; quotaLimited?: boolean } = {}) {
    super(message, "no_eligible_provider", 503);
    this.name = "NoEligibleProviderError";
    this.excluded = excluded;
    this.retryAfterMs = typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0 ? opts.retryAfterMs : null;
    this.nextEligibleAt = typeof opts.nextEligibleAt === "number" && Number.isFinite(opts.nextEligibleAt) ? opts.nextEligibleAt : null;
    this.quotaLimited = opts.quotaLimited === true;
  }
}

export interface UserHardConstraintsV19 {
  freeOnly?: boolean;
  paidAuthorized?: boolean;
  budgetCapUsd?: number | null;
  localOnly?: boolean;
  externalContextAllowed?: boolean;
  forcedProviderId?: string | null;
  forcedModelId?: string | null;
  deniedProviderIds?: string[];
  deniedModelIds?: string[];
  allowedProviderIds?: string[] | null;
  allowedModelIds?: string[] | null;
  maxConcurrency?: number | null;
  deadlineMs?: number | null;
  dataClassification?: DataClassificationV19;
  // V23: limited/route profile constraint (e.g. "computer-use", "google-ai-studio-limited")
  routeProfile?: string | null;
  // V23 cross-system fallback safety (NEX <-> Router contract; fallbackTrace.ts)
  strictMode?: boolean;
  fallbackMode?: string | null;
  fallbackOrigin?: string | null;
  fallbackHop?: number;
  visitedRoutes?: string[];
  // WP763 task-specific profile override
  profileOverride?: string | null;
  maxCalls?: number | null;
}

export interface ProviderSelectionRequest {
  profile?: string; // economy|balanced|ultra|dynamic-hybrid|legacy alias
  category?: ModelCapabilityCategory | string;
  taskRisk?: 0 | 1 | 2 | 3 | 4;
  requiredCapabilities?: { tools?: boolean; streaming?: boolean; structuredOutput?: boolean; vision?: boolean; reasoning?: boolean };
  signals?: Partial<TaskSignalsV17>;
  estimatedInputTokens?: number;
  maxOutputTokens?: number;
  constraints?: UserHardConstraintsV19;
  context?: { checkpointId?: string | null; artifactHashes?: string[]; dataClassification?: DataClassificationV19; externalContext?: boolean };
}

export interface ProviderSelection {
  provider: ProviderRecord;
  model: RegisteredModel;
  adapter: UniversalProviderAdapter;
  score: number;
  reasons: string[];
  profileDecision?: { requested: string; effective: string; hybrid: boolean; reasons: string[] };
  adapterCapabilities: AdapterCapabilities;
  /** V23 quota eligibility captured at selection time. */
  quota?: QuotaEligibility;
}
export interface ProviderExclusion { providerId: string; modelId?: string | null; reason: string }
export interface SelectionResult { selected: ProviderSelection[]; excluded: ProviderExclusion[]; profileDecision?: ProviderSelection["profileDecision"]; constraintsApplied: string[]; nextEligibleAt?: number | null; retryAfterMs?: number | null }

export interface GatewayExecutionAttempt { providerId: string; providerType: string; modelId: string; ok: boolean; wallMs: number; error?: { category: string; code: string; message: string; status: number | null; retryAfterMs?: number | null; nextEligibleAt?: number | null } | null; usage: AdapterUsage | null; listCostUsd: number | null; costBasis: string; servedModel?: string; }
export interface GatewayExecutionResult {
  ok: boolean; text?: string; reasoning?: string | null; toolCalls?: any[]; finishReason?: string | null;
  providerId?: string; providerType?: string; modelId?: string; servedModel?: string; usage?: AdapterUsage | null; listCostUsd?: number | null; costBasis?: string;
  attempts: GatewayExecutionAttempt[]; profileDecision?: ProviderSelection["profileDecision"];
  preserved: { checkpointId: string | null; artifactHashes: string[]; remainingBudgetUsd: number | null; dataClassification: string | null };
  error?: { category: string; code: string; message: string; retryAfterMs?: number | null; nextEligibleAt?: number | null; retryAt?: string | null } | null;
  excluded?: any[];
  /** TV6C: V6 pre-call guard observation/enforcement evidence (no prompt/secret content). */
  v6Guard?: unknown;
  v6Observation?: { mode: "observe"; code: string; observedDecision?: unknown; proposal?: unknown } | null;
  v6SelectionLocked?: boolean;
  v6Selection?: { enforced: boolean; route: string; providerId: string; modelId: string; group: string; ceiling: number; matched?: number; reasons?: string[] } | null;
  /** TV7: optional versioned V7 advisory notification. Absent in off mode; V6C fields unchanged. */
  v7?: V7Notification;
  /** TV8: optional versioned V8 advisory notification. Absent in off mode; V7/V6C fields unchanged. */
  v8?: V8Notification;
  /** TV9: optional versioned V9 advisory notification. Absent in off mode; V8/V7/V6C fields unchanged. */
  v9?: V9Notification;
  /** Current reset/retry timestamp. Unknown reset stays null (never 1970 epoch or immediate retry). */
  nextResetAt?: number | null;
  /** Cross-system fallback trace (visited routes incl. systems/providers/models attempted). */
  visitedRoutes?: string[];
  fallbackUsed?: boolean;
  fallbackMode?: "auto" | "strict";
}

export interface GatewayCostEntry { at: number; providerId: string; modelId: string; ok: boolean; usage: AdapterUsage | null; usageKnown: boolean; listCostUsd: number | null; costBasis: string; wallMs: number; error?: string | null }

/** V20 WP857 budget guard contract (e.g., src/core/v20/costGuard.ts BudgetGuard). Optional; no change when absent. */
export interface GatewayBudgetGuard {
  reserve(input: {
    estimatedMaxUsd: number | null; priceKnown: boolean; taskId?: string | null; agentId?: string | null; purpose?: string | null;
    requestId?: string | null; attemptId?: string | null; traceId?: string | null; idempotencyKey?: string | null;
    bodyHash?: string | null; additionalFixedNanoUsd?: number; isFree?: boolean; priceVersion?: string | null; monthKey?: string;
  }): { ok: boolean; reservationId?: string; deniedReason?: string; deniedCode?: string; nextEligibleAt?: string | null; retryAfterMs?: number | null; continuation?: string; shadow?: boolean };
  approveSend?(reservationId: string): { ok: boolean; reason?: string };
  reconcile(reservationId: string, actualUsd: number, opts?: { costKnown?: boolean; billingSource?: string; usage?: AdapterUsage | null }): { ok: boolean; error?: string };
  release(reservationId: string): boolean | void;
}

export interface UniversalGatewayOptions {
  registry?: ProviderRegistry; vault?: CredentialVault; intelligence?: ModelIntelligenceRegistry; quota?: UnifiedQuotaManager; health?: ProviderHealthMonitor;
  adapters?: Record<string, UniversalProviderAdapter>; adapterFactory?: (provider: ProviderRecord) => UniversalProviderAdapter | null;
  openCodeService?: OpenCodeService | null; fetchImpl?: typeof fetch; now?: () => number; defaultTimeoutMs?: number;
  nexApi?: NexMultiChatLocalApi | null; nexExecutor?: NexBackendExecutor | null;
  budgetGuard?: GatewayBudgetGuard | null;
  /** TV5 opt-in local pre-call guard; runs before selection/reservation and never calls providers itself. */
  preCallGuard?: ((req: any, ctx: { now: number; requestId?: string | null }) => any | Promise<any>) | null;
  quotaAuthority?: QuotaAuthority | null;
  taskId?: string | null; agentId?: string | null;
}

function isLocalEndpoint(endpoint: string | null): boolean {
  if (!endpoint) return true;
  try { const u = new URL(endpoint); const h = u.hostname.toLowerCase(); return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost") || h.startsWith("127."); } catch { return false; }
}
function isZeroPricedModel(m: RegisteredModel): boolean {
  const p = m.pricing;
  return p.source !== "unknown" && p.inputPerMillion === 0 && p.outputPerMillion === 0 && (p.cacheReadPerMillion === null || p.cacheReadPerMillion === 0);
}
interface V6IsolatedConstraint {
  task: string; revision: number; project: string; scope: string;
  route: string; providerId: string; model: string; group: string; ceiling: number; expected: number; deadline: number;
}
function v6IsolatedConstraint(value: any): V6IsolatedConstraint | null {
  if (!value || typeof value !== "object" || value.action !== "PROPOSE") return null;
  const dest = value.destination;
  if (!dest || typeof dest !== "object" || typeof dest.model !== "string" || !dest.model.length) return null;
  const strings = [value.task, value.project, value.scope, value.route, value.providerId, value.group, dest.model];
  if (!strings.every((x) => typeof x === "string" && x.length > 0 && x.length <= 191)) return null;
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) return null;
  if (!Number.isSafeInteger(value.ceiling) || value.ceiling < 0 || !Number.isSafeInteger(value.expected) || value.expected < 0 || value.expected > value.ceiling) return null;
  if (!Number.isSafeInteger(value.deadline) || value.deadline <= 0) return null;
  return { task: value.task, revision: value.revision, project: value.project, scope: value.scope, route: value.route, providerId: value.providerId, model: dest.model, group: value.group, ceiling: value.ceiling, expected: value.expected, deadline: value.deadline };
}
function v6CandidateRejectionReason(cand: ProviderSelection, c: V6IsolatedConstraint, req: { messages?: unknown[]; max_tokens?: number }, nowMs: number, constraints: UserHardConstraintsV19): string | null {
  if (cand.provider.id !== c.providerId) return "PROVIDER_ID";
  if (cand.model.actualModelId !== c.model) return "MODEL_ID";
  if ((cand.provider.quotaGroup ?? null) !== c.group) return "QUOTA_GROUP";
  const meta = cand.provider.metadata as Record<string, unknown> | undefined;
  if (typeof meta?.scope === "string" && meta.scope !== c.scope) return "SCOPE";
  if (typeof meta?.project === "string" && meta.project !== c.project) return "PROJECT";
  if (c.deadline < nowMs) return "DEADLINE_EXPIRED";
  if (c.ceiling === 0) {
    if (!isZeroPricedModel(cand.model)) return "FREE_ROUTE_NOT_VERIFIED_ZERO";
  } else {
    if (constraints.paidAuthorized !== true) return "PAID_NOT_AUTHORIZED";
    const p = cand.model.pricing;
    if (p.source === "unknown" || p.inputPerMillion === null || p.outputPerMillion === null) return "PRICE_UNKNOWN";
    const inTokens = Math.ceil(JSON.stringify(req.messages ?? []).length / 4) + 64;
    const outTokens = Math.max(1, req.max_tokens ?? 1024);
    const estNano = Math.ceil(inTokens * p.inputPerMillion * 1000 + outTokens * p.outputPerMillion * 1000);
    if (!Number.isFinite(estNano) || estNano > c.ceiling) return "CEILING_EXCEEDED";
  }
  return null;
}
function round(x: number, n = 6): number { return Number(x.toFixed(n)); }

export class UniversalGateway {
  readonly registry: ProviderRegistry; readonly vault: CredentialVault; readonly intelligence: ModelIntelligenceRegistry;
  readonly quota: UnifiedQuotaManager; readonly health: ProviderHealthMonitor; readonly now: () => number;
  readonly adapters = new Map<string, UniversalProviderAdapter>();
  private builtinAdapters = new Map<string, UniversalProviderAdapter>();
  private adapterFactory?: (provider: ProviderRecord) => UniversalProviderAdapter | null;
  private openCodeService: OpenCodeService | null; private fetchImpl?: typeof fetch; private timeoutMs: number;
  readonly ledger: GatewayCostEntry[] = [];
  readonly audit: Array<{ at: number; actor: string; action: string; target: string; detail: string }> = [];
  readonly execMetrics = { attempts: 0, successes: 0, failures: 0, failovers: 0, quotaDenials: 0, sideEffectReplayBlocked: 0, providerModelSelections: new Map<string, number>() };
  readonly quotaAuthority: QuotaAuthority;
  nexApi: NexMultiChatLocalApi | null; nexTaskBridge: NexTaskBridge;
  budgetGuard: GatewayBudgetGuard | null; preCallGuard: ((req: any, ctx: { now: number; requestId?: string | null }) => any | Promise<any>) | null; taskId: string | null; agentId: string | null;

  constructor(opts: UniversalGatewayOptions = {}) {
    this.vault = opts.vault ?? new CredentialVault();
    this.registry = opts.registry ?? new ProviderRegistry({ vault: this.vault });
    this.intelligence = opts.intelligence ?? new ModelIntelligenceRegistry({ filePath: join(this.registry.filePath, "..", "model-intelligence.json") });
    this.quota = opts.quota ?? new UnifiedQuotaManager({ now: opts.now });
    this.health = opts.health ?? new ProviderHealthMonitor({ now: opts.now });
    this.now = opts.now ?? Date.now; this.fetchImpl = opts.fetchImpl; this.timeoutMs = opts.defaultTimeoutMs ?? 90000;
    this.quotaAuthority = opts.quotaAuthority ?? new QuotaAuthority({ now: this.now });
    this.adapterFactory = opts.adapterFactory; if (opts.openCodeService !== undefined) this.openCodeService = opts.openCodeService; else { try { this.openCodeService = OpenCodeService.connect(); } catch { this.openCodeService = null; } }
    for (const [k, v] of Object.entries(opts.adapters ?? {})) this.adapters.set(k, v);
    const nexExec = opts.nexExecutor ?? (opts.nexApi ? this.createNexExecutorFromApi(opts.nexApi) : null);
    this.nexApi = opts.nexApi ?? null; this.nexTaskBridge = new NexTaskBridge({ executor: nexExec });
    this.budgetGuard = opts.budgetGuard ?? null; this.preCallGuard = opts.preCallGuard ?? null; this.taskId = opts.taskId ?? null; this.agentId = opts.agentId ?? null;
    this.syncRegistryProvidersToQuota();
  }
  makeSelfNexExecutor(): NexBackendExecutor { return this.createNexExecutorFromApi(null); }
  private createNexExecutorFromApi(api: NexMultiChatLocalApi | null): NexBackendExecutor {
    void api;
    // Backend executor for the gateway's own NEX Local API: uses this gateway's existing provider runtime, no browser session access.
    return {
      name: "gateway-provider-executor",
      listModels: async () => Array.from(this.registry.listProviders()).filter((p) => p.protocol === "opencode-native" || p.type === "opencode-native").flatMap((p) => p.models.filter((m) => m.enabled).map((m) => ({ id: `${p.id}/${m.actualModelId}`, name: `${p.name} / ${m.displayName}`, provider: "Model Router", browserModel: false, capabilities: { streaming: false, tools: m.tools ?? false, structuredOutputs: m.structuredOutput ?? false, vision: m.vision ?? null, reasoning: m.reasoning ?? null }, contextWindow: m.contextWindow, maxOutput: m.maxOutput, pricing: m.pricing }))),
      listProviders: async () => [{ id: "model-router-provider-executor", name: "Model Router authorized provider executor", browserModel: false }],
      getCapabilities: async () => ({ streaming: false, note: "NEX Local API exposes only capabilities supported by attached executor; non-stream completion is never advertised as token streaming" }),
      health: async () => ({ state: "HEALTHY", backend: "model-router-provider-executor" }),
      usage: async () => ({ ledgerEntries: this.ledger.length }),
      chat: async (req) => {
        const slash = req.model.indexOf("/"); const providerId = slash > 0 ? req.model.slice(0, slash) : null; const modelId = slash > 0 ? req.model.slice(slash + 1) : req.model;
        const r = await this.executeWithFailover({ model: modelId, messages: req.messages, tools: req.tools, response_format: req.response_format, max_tokens: req.max_tokens, temperature: req.temperature, signal: req.signal, requestId: req.jobId, profile: "dynamic-hybrid", constraints: { forcedProviderId: providerId, forcedModelId: modelId, freeOnly: true, paidAuthorized: false, externalContextAllowed: false } });
        if (!r.ok) throw Object.assign(new Error(r.error?.message ?? "gateway execution failed"), { code: r.error?.code ?? "gateway_execution_failed", status: 502 });
        return { text: r.text ?? "", servedModel: r.servedModel, finishReason: r.finishReason, usage: r.usage };
      },
      cancel: async () => false,
    };
  }
  private syncRegistryProvidersToQuota(): void {
    for (const p of this.registry.listProviders({ includeDeleted: false })) {
      const limits = (p.metadata as any)?.quotaLimits ?? undefined;
      this.quota.registerProvider(p.id, { sharedQuotaGroup: p.quotaGroup, limits });
      this.syncQuotaAuthorityProvider(p);
    }
  }
  /** V23: register provider/group scope and any model-level shared scopes (e.g. Google AI Studio group). */
  private syncQuotaAuthorityProvider(p: ProviderRecord): void {
    const isNex = p.type === "nex-multichat-local";
    const metadata = (p.metadata ?? {}) as any;
    const modelScopes: Record<string, string> = {};
    for (const m of p.models) {
      const ms = (m.metadata as any)?.sharedQuotaScope;
      if (typeof ms === "string" && ms.trim()) modelScopes[m.actualModelId] = ms.trim();
    }
    if (metadata.quotaRouting?.modelScopes && typeof metadata.quotaRouting.modelScopes === "object") {
      for (const [k, v] of Object.entries(metadata.quotaRouting.modelScopes)) if (typeof v === "string" && v.trim()) modelScopes[k] = v.trim();
    }
    const authority = metadata.quotaRouting?.authority === "router_local" || metadata.quotaRouting?.authority === "direct_api" || metadata.quotaRouting?.authority === "nex_authoritative"
      ? metadata.quotaRouting.authority
      : (isNex ? "nex_authoritative" : "direct_api");
    this.quotaAuthority.registerProvider({
      providerId: p.id,
      sharedQuotaGroup: p.quotaGroup,
      authority,
      modelIds: p.models.map((m) => m.actualModelId),
      maxConcurrency: p.maxConcurrency,
      staleAfterMs: typeof metadata.quotaRouting?.staleAfterMs === "number" ? metadata.quotaRouting.staleAfterMs : (isNex ? 10 * 60_000 : null),
      modelScopes,
      modelAuthorities: metadata.quotaRouting?.modelAuthorities,
    });
  }
  /** Re-register a provider's models after model updates (quota scopes are idempotent). */
  refreshQuotaRegistration(providerId: string): void {
    const p = this.registry.getProvider(providerId);
    if (p && p.lifecycleState !== "deleted") this.syncQuotaAuthorityProvider(p);
  }
  private sanitizeProvider(p: ProviderRecord) {
    return { ...p, credentialRef: p.credentialRef, credentialMaskedHint: p.credentialRef?.startsWith("vault:") ? this.vault.getMasked(p.credentialRef.replace(/^vault:/, "")) : null, credentialValue: undefined };
  }
  providerView(p: ProviderRecord): any {
    const c = this.sanitizeProvider(p); const health = this.health.get(p.id); const quota = this.quota.check(p.id, { now: this.now() });
    return { ...c, health: { ...health }, quota: { state: quota.state, allowed: quota.allowed, limitsKnown: !!p.metadata?.quotaLimits, group: quota.group, reasons: quota.reasons }, adapterKind: p.lifecycleState === "deleted" ? null : this.resolveAdapterSafe(p)?.kind ?? null };
  }
  private resolveAdapterSafe(p: ProviderRecord): UniversalProviderAdapter | null { try { return this.resolveAdapter(p); } catch { return null; } }
  resolveAdapter(p: ProviderRecord): UniversalProviderAdapter {
    for (const key of [p.id, p.type]) { const a = this.adapters.get(key); if (a) return a; }
    if (this.adapterFactory) { const a = this.adapterFactory(p); if (a) return a; }
    const cached = this.builtinAdapters.get(p.id); if (cached && cached.kind === (p.type === "opencode-native" ? "opencode-native" : p.type === "nex-multichat-local" ? "nex-multichat-local" : p.type === "anthropic" ? "anthropic" : p.type === "google-gemini" ? "google-gemini" : "openai-compatible")) return cached;
    let created: UniversalProviderAdapter;
    switch (p.type) {
      case "opencode-native": created = new OpenCodeNativeAdapter({ service: this.openCodeService, timeoutMs: this.timeoutMs }); break;
      case "nex-multichat-local": created = new NexMultiChatAdapter({ fetchImpl: this.fetchImpl }); break;
      case "anthropic": created = new AnthropicAdapter({ fetchImpl: this.fetchImpl }); break;
      case "google-gemini": created = new GeminiAdapter({ fetchImpl: this.fetchImpl }); break;
      case "custom": throw new UnsupportedProviderCapabilityError(`custom provider '${p.id}' requires an explicitly registered adapter (adapters map/adapterFactory)`);
      default: created = new OpenAICompatibleAdapter({ fetchImpl: this.fetchImpl }); break;
    }
    this.builtinAdapters.set(p.id, created); return created;
  }
  private secretFor(p: ProviderRecord): string | undefined {
    if (p.credentialRef?.startsWith("vault:")) return this.vault.getSecret(p.credentialRef.slice(6), p.id, "gateway-provider");
    if (p.credentialRef?.startsWith("env:")) return process.env[p.credentialRef.slice(4)];
    if (p.credentialEnv) return process.env[p.credentialEnv];
    return undefined;
  }
  private ctx(p: ProviderRecord): AdapterContext { return { provider: p, secret: this.secretFor(p), timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl }; }
  private auditLog(actor: string, action: string, target: string, detail: string): void { this.audit.push({ at: this.now(), actor, action, target, detail }); if (this.audit.length > 2000) this.audit.splice(0, this.audit.length - 2000); }

  // ---------- provider management ----------
  addProvider(input: ProviderInput & { apiKey?: string; apiKeySecret?: string }): any {
    const id = input.id ?? `${input.type.replace(/[^a-z0-9-]/gi, "-")}-${Math.random().toString(36).slice(2, 10)}`;
    const plaintext = input.apiKey ?? input.apiKeySecret;
    let credentialRef = input.credentialRef ?? null;
    if (plaintext !== undefined) {
      const credId = `cred_${id}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 70);
      // create credential bound to provider id; if id exists rotate/update via vault API separately
      const meta = this.vault.create({ id: credId, providerId: id, label: `${id} API key`, secret: plaintext, actor: input.actor ?? "user" });
      credentialRef = `vault:${meta.id}`;
    }
    const { apiKey, apiKeySecret, ...rest } = input; void apiKey; void apiKeySecret;
    try {
      const p = this.registry.addProvider({ ...rest, id, credentialRef, actor: input.actor ?? "user" });
      const quotaLimits = (p.metadata as any)?.quotaLimits;
      this.quota.registerProvider(p.id, { sharedQuotaGroup: p.quotaGroup, limits: quotaLimits });
      this.syncQuotaAuthorityProvider(p);
      this.health.setState(p.id, p.enabled ? "HEALTHY" : "DISABLED", p.enabled ? "provider added; not yet tested" : "provider disabled");
      this.auditLog(input.actor ?? "user", "provider.add", p.id, `type=${p.type} endpoint=${p.endpoint ?? "(none)"} credential=${p.credentialRef ? "referenced" : "none"}`);
      return this.providerView(p);
    } catch (e) { if (plaintext !== undefined && credentialRef?.startsWith("vault:")) { try { this.vault.delete(credentialRef.slice(6), id, "rollback"); } catch {} } throw e; }
  }
  updateProvider(id: string, patch: Partial<ProviderInput> & { apiKey?: string; lifecycleState?: ProviderRecord["lifecycleState"] }, actor = "user"): any {
    const p = this.registry.getProvider(id); if (!p) throw new GatewayError("provider not found", "provider_not_found", 404);
    if (patch.apiKey !== undefined) {
      const existing = p.credentialRef?.startsWith("vault:") ? p.credentialRef.slice(6) : null;
      if (existing) this.vault.update(existing, id, patch.apiKey, actor);
      else { const credId = `cred_${id}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 70); const meta = this.vault.create({ id: credId, providerId: id, label: `${id} API key`, secret: patch.apiKey, actor }); patch.credentialRef = `vault:${meta.id}`; }
    }
    const { apiKey, ...rest } = patch; void apiKey;
    const updated = this.registry.updateProvider(id, rest as any, actor);
    const ql = (updated.metadata as any)?.quotaLimits; this.quota.registerProvider(updated.id, { sharedQuotaGroup: updated.quotaGroup, limits: ql });
    this.syncQuotaAuthorityProvider(updated);
    if (updated.lifecycleState === "deleted") this.health.setState(id, "DISABLED", "deleted/disabled");
    else if (!updated.enabled) this.health.setState(id, "DISABLED", "disabled by configuration");
    else if (this.health.get(id).state === "DISABLED") this.health.setState(id, "HEALTHY", "enabled; not yet tested");
    this.auditLog(actor, "provider.update", id, `fields=${Object.keys(rest).join(",") || "credential"}`);
    return this.providerView(updated);
  }
  removeProvider(id: string, opts: { hard?: boolean; actor?: string } = {}): any { const r = this.registry.removeProvider(id, { hard: opts.hard, actor: opts.actor }); this.health.setState(id, "DISABLED", "provider removed"); this.auditLog(opts.actor ?? "user", "provider.remove", id, r.mode); return r; }
  updateModel(providerId: string, modelId: string, patch: any, actor = "user"): RegisteredModel { const m = this.registry.updateModel(providerId, modelId, patch, actor); this.syncQuotaAuthorityProvider(this.registry.getProvider(providerId)!); this.auditLog(actor, "model.update", `${providerId}/${modelId}`, `fields=${Object.keys(patch).join(",")}`); return m; }
  async testConnection(providerId: string): Promise<ProviderHealthResult> {
    const p = this.registry.getProvider(providerId); if (!p || p.lifecycleState === "deleted") throw new GatewayError("provider not found", "provider_not_found", 404);
    if (!p.enabled) { const r: ProviderHealthResult = { state: "DISABLED", detail: "provider disabled", latencyMs: null }; this.health.setState(providerId, "DISABLED", r.detail); return r; }
    const adapter = this.resolveAdapter(p); const caps = await adapter.capabilities(this.ctx(p));
    if (!caps.health) { const r: ProviderHealthResult = { state: "DEGRADED", detail: `${adapter.kind}: health check unsupported`, latencyMs: null }; this.health.setState(providerId, "DEGRADED", r.detail); return r; }
    const r = await adapter.healthCheck(this.ctx(p)); const h = this.health.setState(providerId, r.state, r.detail); if (r.latencyMs) h.latencyEwmaMs = r.latencyMs;
    this.registry.recordProviderHealthSnapshot(providerId, { at: this.now(), state: r.state, detail: r.detail });
    this.auditLog("gateway", "provider.test", providerId, `state=${r.state}`);
    return r;
  }
  async discoverModels(providerId: string): Promise<{ providerId: string; adapterKind: string; discovered: number; models: RegisteredModel[] }> {
    const p = this.registry.getProvider(providerId); if (!p || p.lifecycleState === "deleted") throw new GatewayError("provider not found", "provider_not_found", 404);
    const adapter = this.resolveAdapter(p); const c = this.ctx(p);
    await ensureAdapterSupports(adapter, c, "discoverModels");
    try {
      const found = await adapter.discoverModels(c); const upserted = this.registry.upsertModels(providerId, found, "discovery");
      this.health.recordSuccess(providerId); this.auditLog("gateway", "provider.discover", providerId, `discovered=${found.length}, totalModels=${upserted.length}`);
      return { providerId, adapterKind: adapter.kind, discovered: found.length, models: upserted };
    } catch (e: any) { const n = adapter.normalizeError(e); this.health.recordFailure(providerId, n); throw new GatewayError(n.message, n.code, n.status && n.status >= 400 && n.status < 600 ? n.status : 502); }
  }
  async refreshHealth(actor = "gateway"): Promise<Record<string, ProviderHealthResult>> { const out: Record<string, ProviderHealthResult> = {}; for (const p of this.registry.listProviders()) { if (!p.enabled) { out[p.id] = { state: "DISABLED", detail: "disabled", latencyMs: null }; continue; } try { out[p.id] = await this.testConnection(p.id); } catch (e: any) { out[p.id] = { state: "UNAVAILABLE", detail: String(e?.message ?? e).slice(0, 200), latencyMs: null }; } } this.auditLog(actor, "providers.refreshHealth", "all", `providers=${Object.keys(out).length}`); return out; }

  // ---------- selection (hard constraints dominate; model intelligence verified-only; no name scores) ----------
  selectProviders(req: ProviderSelectionRequest): SelectionResult {
    const constraints = req.constraints ?? {}; const cApplied: string[] = []; const excluded: ProviderExclusion[] = [];
    const profileRaw = constraints.profileOverride ?? req.profile ?? "dynamic-hybrid";
    let profileDecision: ProviderSelection["profileDecision"] | undefined;
    const signals: TaskSignalsV17 = { text: `${req.category ?? ""} ${(req.signals?.text ?? "")}`, complexity: req.signals?.complexity ?? (req.taskRisk !== undefined ? Math.max(1, Math.min(5, req.taskRisk + 1)) as any : undefined), risk: req.signals?.risk ?? req.taskRisk, requiresTools: req.requiredCapabilities?.tools === true || req.signals?.requiresTools, ...req.signals, phase: req.signals?.phase ?? "task" };
    let effectiveProfile: string = profileRaw;
    if (profileRaw === "dynamic-hybrid" || profileRaw === "auto" || profileRaw === "model-router/dynamic-hybrid") {
      const dec = new DynamicHybridController().decide({ requestedProfile: "dynamic-hybrid", constraints: { freeOnly: constraints.freeOnly, paidAuthorized: constraints.paidAuthorized, budgetCapUsd: constraints.budgetCapUsd ?? null, deadlineMs: constraints.deadlineMs ?? null, dataClassification: constraints.dataClassification ?? null }, signals });
      effectiveProfile = dec.effectiveProfile; profileDecision = { requested: "dynamic-hybrid", effective: dec.effectiveProfile, hybrid: true, reasons: dec.reasons };
    } else if (profileRaw.startsWith("model-router/")) effectiveProfile = profileRaw.slice("model-router/".length);
    else if (profileRaw === "zero") effectiveProfile = "economy";
    else if (profileRaw === "intelligence") effectiveProfile = "ultra";
    else if (profileRaw === "performance" || profileRaw === "fastest") effectiveProfile = "balanced";
    cApplied.push(`profile=${effectiveProfile}${profileDecision ? " (hybrid)" : ""}`);
    const routeProfileRaw = typeof constraints.routeProfile === "string" && constraints.routeProfile.trim() ? constraints.routeProfile.trim() : null;
    const routePolicy = routeProfileRaw ? ROUTE_PROFILE_POLICIES[routeProfileRaw as RouteProfileId] : null;
    if (routeProfileRaw && !routePolicy) throw new GatewayError(`unknown route profile: ${routeProfileRaw}`, "unknown_route_profile", 400);
    const isComputerUse = effectiveProfile === "computer-use" || routePolicy?.id === "computer-use";
    if (routeProfileRaw) cApplied.push(`routeProfile=${routeProfileRaw}`);
    if (isComputerUse) cApplied.push("computerUseGate=vision+tools+pcUseVerified(no capability-less fallback)");
    const visitedRoutes = new Set((constraints.visitedRoutes ?? []).map((v) => String(v).trim()).filter(Boolean));
    const strictMode = constraints.strictMode === true || constraints.fallbackMode === "strict";
    if (strictMode) cApplied.push("fallbackMode=strict(no hidden model switch)");
    if (visitedRoutes.size) cApplied.push(`visitedRoutes=${visitedRoutes.size}`);
    if (constraints.fallbackOrigin && constraints.fallbackOrigin !== "client") cApplied.push(`fallbackOrigin=${constraints.fallbackOrigin}@hop${constraints.fallbackHop ?? 0}`);
    // Loop prevention: router-origin request re-entering Router after a cross-system hop is a loop.
    if (constraints.fallbackOrigin === "model-router" && (constraints.fallbackHop ?? 0) >= 1 && visitedRoutes.has(FALLBACK_SYSTEM_ROUTER)) {
      throw new GatewayError("fallback loop detected: model-router already visited in this request chain; failing closed", "fallback_loop_detected", 508);
    }
    // NEX -> Router inbound: Router may fall back to Router-owned API providers only, never back into NEX models.
    const nexOriginBackEdgeBlocked = constraints.fallbackOrigin === "nex-multichat" || (visitedRoutes.has(FALLBACK_SYSTEM_NEX) && constraints.fallbackOrigin === "nex-multichat");
    const retryCandidates: number[] = [];
    const freeOnly = constraints.freeOnly === true; const paidAuthorized = constraints.paidAuthorized === true; const budgetCap = constraints.budgetCapUsd ?? null;
    const paidAllowed = !freeOnly && paidAuthorized && typeof budgetCap === "number" && Number.isFinite(budgetCap) && budgetCap > 0;
    if (freeOnly) cApplied.push("freeOnly=true");
    if (budgetCap !== null) cApplied.push(`budgetCapUsd=${budgetCap}`);
    if (constraints.localOnly) cApplied.push("localOnly=true");
    if (constraints.externalContextAllowed === false) cApplied.push("externalContextAllowed=false");
    if (constraints.forcedProviderId) cApplied.push(`forcedProviderId=${constraints.forcedProviderId}`);
    if (constraints.forcedModelId) cApplied.push(`forcedModelId=${constraints.forcedModelId}`);
    if (constraints.profileOverride) cApplied.push(`userProfileOverride=${constraints.profileOverride}`);
    const classification = constraints.dataClassification ?? req.context?.dataClassification ?? "public";
    const deniedP = new Set(constraints.deniedProviderIds ?? []); const deniedM = new Set(constraints.deniedModelIds ?? []);
    const allowedP = constraints.allowedProviderIds ? new Set(constraints.allowedProviderIds) : null; const allowedM = constraints.allowedModelIds ? new Set(constraints.allowedModelIds) : null;
    const selected: ProviderSelection[] = [];
    for (const p of this.registry.listProviders()) {
      if (!p.enabled || p.lifecycleState !== "active") { excluded.push({ providerId: p.id, reason: `provider ${p.lifecycleState}/disabled` }); continue; }
      if (nexOriginBackEdgeBlocked && (p.type === "nex-multichat-local" || p.id.startsWith("nex-"))) {
        excluded.push({ providerId: p.id, reason: "nex_to_router_back_edge_forbidden: Router must not call NEX inside a NEX-origin fallback chain (loop prevention)" });
        continue;
      }
      if (deniedP.has(p.id) || deniedP.has(p.type)) { excluded.push({ providerId: p.id, reason: "provider denied by user constraint" }); continue; }
      if (allowedP && !allowedP.has(p.id) && !allowedP.has(p.type)) { excluded.push({ providerId: p.id, reason: "provider not in allowlist" }); continue; }
      if (routePolicy?.allowedProviders && !routePolicy.allowedProviders.includes(p.id) && !routePolicy.allowedProviders.includes(p.type)) { excluded.push({ providerId: p.id, reason: `route profile ${routePolicy.id} provider allowlist` }); continue; }
      if (constraints.forcedProviderId && p.id !== constraints.forcedProviderId && p.type !== constraints.forcedProviderId) { excluded.push({ providerId: p.id, reason: "forcedProviderId constraint" }); continue; }
      const local = isLocalEndpoint(p.endpoint) || PROVIDER_TYPE_DEFAULTS[p.type].localFriendly;
      if (constraints.localOnly && !local) { excluded.push({ providerId: p.id, reason: "localOnly constraint" }); continue; }
      if (req.context?.externalContext === true && !local && constraints.externalContextAllowed !== true) { excluded.push({ providerId: p.id, reason: "external context sharing not authorized" }); continue; }
      if (!local && (classification === "private" || classification === "sensitive") && constraints.externalContextAllowed !== true) { excluded.push({ providerId: p.id, reason: `dataClassification=${classification} cannot leave local providers without externalContextAllowed=true` }); continue; }
      if (!p.allowedDataClassifications.includes(classification) && !(local && classification === "public")) { excluded.push({ providerId: p.id, reason: `provider data classification policy excludes ${classification}` }); continue; }
      let adapter: UniversalProviderAdapter; let caps: AdapterCapabilities;
      try {
        adapter = this.resolveAdapter(p); const rawCaps: any = adapter.capabilities(this.ctx(p));
        if (rawCaps && typeof rawCaps.then === "function") { excluded.push({ providerId: p.id, reason: "adapter capabilities are async; selectProviders requires synchronous capability negotiation" }); continue; }
        caps = rawCaps as AdapterCapabilities;
      } catch (e: any) { excluded.push({ providerId: p.id, reason: `adapter unavailable: ${e?.message ?? e}` }); continue; }
      const avail = this.health.availableForRouting(p.id, { now: this.now(), allowDegraded: false });
      const healthBlocked = !avail.available;
      const healthBlockReason = `health state ${avail.state}: ${avail.reason}`;
      const q = this.quota.check(p.id, { now: this.now(), estimatedTokens: (req.estimatedInputTokens ?? 0) + (req.maxOutputTokens ?? 0) }); if (!q.allowed) { excluded.push({ providerId: p.id, reason: `quota ${q.state}: ${q.reasons.join("; ")}` }); continue; }
      for (const m of p.models) {
        if (!m.enabled) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "model disabled" }); continue; }
        if (m.availability === "unavailable") { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "model unavailable" }); continue; }
        if (constraints.forcedModelId && m.actualModelId !== constraints.forcedModelId) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "forcedModelId constraint" }); continue; }
        if (deniedM.has(m.actualModelId) || deniedM.has(`${p.id}/${m.actualModelId}`)) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "model denied by user constraint" }); continue; }
        if (allowedM && !allowedM.has(m.actualModelId) && !allowedM.has(`${p.id}/${m.actualModelId}`)) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "model not in allowlist" }); continue; }
        if (routePolicy?.allowedModelPrefixes && !routePolicy.allowedModelPrefixes.some((pre) => m.actualModelId.startsWith(pre) || `${p.id}/${m.actualModelId}`.startsWith(pre))) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: `route profile ${routePolicy.id} model allowlist` }); continue; }
        // Cross-system fallback: never revisit a route/provider/model already in the visited set.
        if (["provider:" + p.id, "route:" + p.id + "/" + m.actualModelId, p.id + "/" + m.actualModelId, m.actualModelId, "model:" + m.actualModelId].some((t) => visitedRoutes.has(t))) {
          excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "visited_route_already_tried_in_fallback_chain" });
          continue;
        }
        const zero = isZeroPricedModel(m);
        if (freeOnly && !zero) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "freeOnly=true requires verified zero list price" }); continue; }
        if (!paidAllowed && !zero) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "paid execution not authorized with finite cap (zero-price free model required)" }); continue; }
        const rc = req.requiredCapabilities ?? {};
        const ov = m.capabilityOverrides ?? {};
        const capOf = (k: string, base: boolean | null): boolean | null => typeof (ov as any)[k] === "boolean" ? (ov as any)[k] : base;
        if (rc.tools && !(capOf("tools", m.tools) === true && caps.toolCalling === true)) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "required tools capability not negotiated" }); continue; }
        if (rc.streaming && !(capOf("streaming", m.streaming) === true && caps.streaming === true)) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "required streaming capability not negotiated" }); continue; }
        if (rc.structuredOutput && !(capOf("structuredOutput", m.structuredOutput) === true && caps.structuredOutput === true)) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "required structured output capability not negotiated" }); continue; }
        if (rc.vision && capOf("vision", m.vision) !== true) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "required vision capability not reported" }); continue; }
        if (rc.reasoning && capOf("reasoning", m.reasoning) !== true) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "required reasoning capability not reported" }); continue; }
        // V23 limited Computer Use profile: hard capability gate (vision/screenshot + tools + verified computer-use); no capability-less fallback.
        if (isComputerUse) {
          const effVision = capOf("vision", m.vision);
          const effTools = capOf("tools", m.tools);
          const pcVerified = (m.metadata as any)?.pcUse?.verified === true;
          if (effVision !== true) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "computer-use requires vision/screenshot capability=true (no capability-less fallback)" }); continue; }
          if (effTools !== true || caps.toolCalling !== true) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "computer-use requires verified native tool calling (no capability-less fallback)" }); continue; }
          if (!pcVerified) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "computer-use requires verified computer-use qualification (metadata.pcUse.verified=true)" }); continue; }
        }
        // V23 quota-aware eligibility: limited/cooldown/degraded/unavailable scopes are excluded with reason + estimated reopen.
        const quotaElig = this.quotaAuthority.evaluate({ providerId: p.id, modelId: m.actualModelId, now: this.now() });
        if (!quotaElig.eligible) {
          excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: `quota ${quotaElig.state}: ${quotaElig.reason}` });
          if (quotaElig.nextEligibleAt !== null) retryCandidates.push(quotaElig.nextEligibleAt);
          continue;
        }
        // Health cooldown from a prior rate-limit/quota failure must not outlive an evidenced quota reset:
        // when the quota reopen time is reached (controlled single probe), a RATE_LIMITED/QUOTA_EXHAUSTED
        // provider may be probed; any other health block stays fail-closed.
        if (healthBlocked) {
          const probeOverride = quotaElig.controlledProbe && (avail.state === "RATE_LIMITED" || avail.state === "QUOTA_EXHAUSTED" || avail.state === "DEGRADED");
          if (!probeOverride) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: healthBlockReason }); continue; }
        }
        if (routePolicy?.id === "google-ai-studio-limited") {
          const hasFreshNexContract = quotaElig.scopes.some((s) => s.authority === "nex_authoritative") && quotaElig.evidence.source === "nex_status_contract" && !quotaElig.stale;
          if (!hasFreshNexContract) {
            excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: "route profile google-ai-studio-limited requires fresh authoritative NEX status contract" });
            continue;
          }
        }
        // model intelligence (verified only) + exploration policy
        const stat = req.category ? this.intelligence.getCapability(p.id, m.actualModelId, req.category) : null;
        const verScore = stat && stat.sampleSize > 0 ? (stat.wilsonLower ?? 0) : null;
        const risk = (req.taskRisk ?? 1) as 0 | 1 | 2 | 3 | 4;
        if (req.category && stat && stat.sampleSize >= 3 && (stat.wilsonLower ?? 0) < 0.35 && risk >= 2) { excluded.push({ providerId: p.id, modelId: m.actualModelId, reason: `verified low success in ${req.category} (wilsonLower=${stat.wilsonLower}) for risk>=2 task` }); continue; }
        const explore = req.category ? this.intelligence.explorationPolicy({ providerId: p.id, modelId: m.actualModelId, category: String(req.category), taskRisk: risk, maxBudgetUsd: budgetCap ?? 0 }) : { allowed: true, maxCalls: 1, maxBudgetUsd: budgetCap ?? 0, reason: "", coldStart: true, requireIndependentVerification: true as const };
        const reasons: string[] = [`provider=${p.id}(${p.type})`, `model=${m.actualModelId}`, zero ? "verified zero list price" : (paidAllowed ? "paid authorized within finite cap" : "paid excluded")];
        let score = 0;
        const priority = p.priority ?? 0; const latencyPenalty = (this.health.get(p.id).latencyEwmaMs ?? 2000) / 100000;
        const priceSum = (m.pricing.inputPerMillion ?? 0) + (m.pricing.outputPerMillion ?? 0);
        if (effectiveProfile === "economy") { score = (zero ? 4.0 : -2.5 - Math.min(2, priceSum * 0.02)) + priority * 0.03 + (verScore ?? 0) * 1.2 - latencyPenalty; reasons.push("economy: zero-cost + verified success priority"); }
        else if (effectiveProfile === "computer-use") { score = (verScore !== null ? verScore * 2.0 + 0.3 : 0.3) + priority * 0.02 - latencyPenalty * 0.8; reasons.push("computer-use limited profile: capability-gated quality/quota/latency"); }
        else if (effectiveProfile === "ultra") { score = (verScore !== null ? verScore * 3.0 + 0.5 : 0.1) + priority * 0.02 - Math.min(0.5, priceSum * 0.002) - latencyPenalty * 0.5; reasons.push("ultra: verified quality priority"); }
        else { score = (verScore !== null ? verScore * 1.8 + 0.2 : 0.15) + (zero ? 0.6 : -Math.min(1, priceSum * 0.005)) + priority * 0.04 - latencyPenalty; reasons.push("balanced: verified quality/cost/latency"); }
        if (quotaElig.state === "available" && quotaElig.remaining !== null) { score += 0.05; reasons.push(`quota available remaining=${quotaElig.remaining}`); }
        else if (quotaElig.state === "unknown") { score -= 0.02; reasons.push("quota state unknown (not counted as unlimited capacity)"); }
        if (quotaElig.controlledProbe) { score -= 0.2; reasons.push("controlled reopen probe candidate (single probe)"); }
        reasons.push(`quotaEligible=true state=${quotaElig.state} confidence=${quotaElig.confidence}`);
        if (explore.coldStart) { score -= 0.35; reasons.push("cold-start: unverified model penalized / low-risk exploration only"); }
        if (stat && stat.sampleSize > 0) reasons.push(`verified ${req.category}: n=${stat.sampleSize} wilsonLower=${stat.wilsonLower}`); else reasons.push(`no verified ${req.category ?? "category"} evidence (prior/neutral only)`);
        if (p.maxConcurrency <= 1) { score -= 0.05; }
        selected.push({ provider: p, model: m, adapter, score: round(score), reasons, profileDecision, adapterCapabilities: caps, quota: quotaElig });
      }
    }
    selected.sort((a, b) => b.score - a.score || b.provider.priority - a.provider.priority || a.provider.id.localeCompare(b.provider.id) || a.model.actualModelId.localeCompare(b.model.actualModelId));
    const nextEligibleAt = retryCandidates.length ? Math.min(...retryCandidates) : null;
    const retryAfterMs = nextEligibleAt !== null ? Math.max(0, nextEligibleAt - this.now()) : null;
    if (!selected.length) {
      const suffix = nextEligibleAt !== null ? `; earliest quota reopen at ${new Date(nextEligibleAt).toISOString()} (${retryAfterMs}ms)` : "";
      const quotaLimited = excluded.some((e) => typeof e.reason === "string" && e.reason.startsWith("quota "));
      throw new NoEligibleProviderError(`no eligible provider/model under hard constraints (excluded=${excluded.length}${suffix})`, excluded.slice(0, 12).map((e) => `${e.providerId}${e.modelId ? "/" + e.modelId : ""}: ${e.reason}`), { retryAfterMs, nextEligibleAt, quotaLimited });
    }
    return { selected, excluded, profileDecision, constraintsApplied: cApplied, nextEligibleAt, retryAfterMs };
  }

  // ---------- execution + failover (each provider tried at most once; hard constraints dominate) ----------
  async executeWithFailover(req: Omit<AdapterChatRequest, "model"> & { model?: string; profile?: string; category?: ModelCapabilityCategory | string; taskRisk?: 0 | 1 | 2 | 3 | 4; constraints?: UserHardConstraintsV19; context?: ProviderSelectionRequest["context"]; requiredCapabilities?: ProviderSelectionRequest["requiredCapabilities"] },
    opts: { selection?: ProviderSelectionRequest; allowFailover?: boolean; maxAttempts?: number } = {}): Promise<GatewayExecutionResult> {
    const constraints = req.constraints ?? {}; const preserved = { checkpointId: req.context?.checkpointId ?? null, artifactHashes: [...(req.context?.artifactHashes ?? [])], remainingBudgetUsd: constraints.budgetCapUsd ?? null, dataClassification: req.context?.dataClassification ?? constraints.dataClassification ?? null };
    const incomingTrace = ((req.metadata as any)?.fallbackTrace ?? null) as FallbackTrace | null;
    const baseVisited = mergeVisitedRoutes([...(incomingTrace?.visited ?? []), ...(constraints.visitedRoutes ?? []), FALLBACK_SYSTEM_ROUTER]);
    // TV5/TV6C: opt-in local pre-call guard executes before quota selection, reservation or provider dispatch.
    let v6GuardResult: any = null; let v6Constraint: V6IsolatedConstraint | null = null; let v6Observation: GatewayExecutionResult["v6Observation"] = null;
    // TV7: optional versioned V7 notification carried through the V6C transport; absent/ignored when off.
    let v7Notification: V7Notification | null = null;
    // TV8: independent optional V8 notification carried alongside (never replacing) V7 fields.
    let v8Notification: V8Notification | null = null;
    // TV9: optional V9 notification carried alongside (never replacing) V8/V7 fields; absent when off.
    let v9Notification: V9Notification | null = null;
    const withV7 = (result: GatewayExecutionResult): GatewayExecutionResult => {
      let out: GatewayExecutionResult = v7Notification ? { ...result, v7: v7Notification } : result;
      if (v8Notification) out = { ...out, v8: v8Notification };
      if (v9Notification) out = { ...out, v9: v9Notification };
      return out;
    };
    if (this.preCallGuard) {
      let g: any;
      try { g = await this.preCallGuard(req, { now: this.now(), requestId: req.requestId ?? null }); }
      catch (e: any) { g = { allow: false, code: "PRECALL_GUARD_ERROR", waitReason: String(e?.message ?? e).slice(0, 180), nextStep: "remediate_precall_guard" }; }
      const parsedV7 = parseV7Notification(g?.v7);
      v7Notification = parsedV7.kind === "valid" ? parsedV7.notification : null;
      const parsedV8 = parseV8Notification(g?.v8);
      v8Notification = parsedV8.kind === "valid" ? parsedV8.notification : null;
      const parsedV9 = parseV9Notification(g?.v9);
      v9Notification = parsedV9.kind === "valid" ? parsedV9.notification : null;
      if (!g || g.allow !== true) {
        const rawNextReset = g?.nextResetAt ?? g?.nextEligibleAt ?? null;
        const nextResetAt = typeof rawNextReset === "number" && Number.isFinite(rawNextReset) && rawNextReset > 0 ? rawNextReset : null;
        const explicitRetry = typeof g?.retryAfterMs === "number" && Number.isFinite(g.retryAfterMs) && g.retryAfterMs >= 0 ? g.retryAfterMs : null;
        const retryAfterMs = explicitRetry !== null ? explicitRetry : nextResetAt !== null ? Math.max(0, nextResetAt - this.now()) : null;
        const error: any = { category: g?.category ?? "policy", code: g?.code ?? "PRECALL_BLOCKED", message: g?.waitReason ?? g?.message ?? "pre-call guard blocked", retryAfterMs, nextEligibleAt: nextResetAt };
        if (nextResetAt !== null) error.retryAt = new Date(nextResetAt).toISOString();
        return withV7({ ok: false, attempts: [], preserved, error, excluded: [], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", waitReason: g?.waitReason ?? error.message, nextResetAt, nextStep: g?.nextStep ?? null, decisionPhases: Array.isArray(g?.phasesRun) ? g.phasesRun : [], v5Guard: g, v6Guard: g } as any);
      }
      v6GuardResult = g;
      if (g?.schema === "tv6.preCallGuard.v1") {
        if (g?.mode === "observe") {
          // Observe mode records only; it never alters selection, reservation or dispatch.
          v6Observation = { mode: "observe", code: typeof g.code === "string" ? g.code : "V6_OBSERVE_ONLY", observedDecision: g.decision ?? null, proposal: g.proposal ?? null };
        } else if (g?.mode === "isolated") {
          if (g?.selectionEnforced !== true) {
            const error = { category: "policy", code: "V6_ISOLATED_SELECTION_NOT_ENFORCED", message: "V6 isolated guard allowed without an enforceable selection proposal", retryAfterMs: null, nextEligibleAt: null };
            return withV7({ ok: false, attempts: [], preserved, error, excluded: [], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", v6Guard: g, v6Selection: null } as any);
          }
          const constraint = v6IsolatedConstraint(g?.proposal);
          if (!constraint) {
            const error = { category: "policy", code: "V6_PROPOSAL_INVALID", message: "V6 isolated proposal is malformed or unbounded; refusing selection/dispatch", retryAfterMs: null, nextEligibleAt: null };
            return withV7({ ok: false, attempts: [], preserved, error, excluded: [], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", v6Guard: g, v6Selection: null } as any);
          }
          v6Constraint = constraint;
        } else {
          const error = { category: "policy", code: "V6_MODE_INVALID", message: "V6 pre-call guard returned unknown mode", retryAfterMs: null, nextEligibleAt: null };
          return withV7({ ok: false, attempts: [], preserved, error, excluded: [], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", v6Guard: g, v6Selection: null } as any);
        }
      }
    }
    let selection: SelectionResult;
    try { selection = this.selectProviders(opts.selection ?? { profile: req.profile, category: req.category, taskRisk: req.taskRisk, constraints, context: req.context, requiredCapabilities: req.requiredCapabilities, signals: { text: req.metadata?.taskText as string | undefined } }); }
    catch (e: any) {
      const ne = e instanceof NoEligibleProviderError;
      const quotaLimited = ne && (e.retryAfterMs !== null || e.quotaLimited === true);
      const fallbackBlocked = e instanceof GatewayError && (e.code === "fallback_loop_detected" || e.code === "fallback_hop_limit_exceeded");
      const error: GatewayExecutionResult["error"] = ne
        ? { category: quotaLimited ? "rate_limit" : "invalid_request", code: e.code, message: e.message, ...(quotaLimited ? { retryAfterMs: e.retryAfterMs, nextEligibleAt: e.nextEligibleAt, retryAt: e.nextEligibleAt !== null ? new Date(e.nextEligibleAt).toISOString() : null } : {}) }
        : fallbackBlocked ? { category: "policy", code: e.code, message: e.message } : { category: "unknown", code: e?.code ?? "selection_error", message: String(e?.message ?? e) };
      return withV7({ ok: false, attempts: [], preserved, error, excluded: ne ? e.excluded : [], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", v6Guard: v6GuardResult, v6Observation } as any);
    }
    let v6SelectionLocked = false;
    let v6SelectionEvidence: GatewayExecutionResult["v6Selection"] = null;
    if (v6Constraint) {
      const matched: ProviderSelection[] = [];
      const rejectionReasons: string[] = [];
      for (const candidate of selection.selected) {
        const reason = v6CandidateRejectionReason(candidate, v6Constraint, req, this.now(), constraints);
        if (reason === null) matched.push(candidate);
        else rejectionReasons.push(`${candidate.provider.id}/${candidate.model.actualModelId}:${reason}`);
      }
      v6SelectionEvidence = { enforced: true, route: v6Constraint.route, providerId: v6Constraint.providerId, modelId: v6Constraint.model, group: v6Constraint.group, ceiling: v6Constraint.ceiling, matched: matched.length, reasons: rejectionReasons.slice(0, 8) };
      if (matched.length !== 1) {
        const code = matched.length === 0 ? "V6_ISOLATED_SELECTION_MISMATCH" : "V6_ISOLATED_SELECTION_AMBIGUOUS";
        const error: GatewayExecutionResult["error"] = {
          category: "policy", code,
          message: `V6 isolated proposal ${v6Constraint.route} (${v6Constraint.providerId}/${v6Constraint.model}, group=${v6Constraint.group}, ceiling=${v6Constraint.ceiling}) matched ${matched.length} authorized candidate(s); refusing dispatch${rejectionReasons.length ? `; rejected=${rejectionReasons.slice(0, 4).join(",")}` : ""}`.slice(0, 400),
          retryAfterMs: null, nextEligibleAt: null,
        };
        return withV7({ ok: false, attempts: [], preserved, error, excluded: [...selection.excluded, ...rejectionReasons.slice(0, 8).map((r) => ({ providerId: r.split("/")[0] ?? "unknown", reason: r }))], visitedRoutes: baseVisited, fallbackMode: constraints.strictMode === true || constraints.fallbackMode === "strict" ? "strict" : "auto", v6Guard: v6GuardResult, v6SelectionLocked: false, v6Selection: v6SelectionEvidence } as any);
      }
      // Lock to exactly the V6 proposal candidate: no failover to a different provider/model/route.
      selection = { ...selection, selected: [matched[0] as ProviderSelection] };
      v6SelectionLocked = true;
    }
    const attempts: GatewayExecutionAttempt[] = [];
    const candidates = v6SelectionLocked ? selection.selected.slice(0, 1) : selection.selected.slice(0, Math.max(1, Math.min(opts.maxAttempts ?? 4, selection.selected.length)));
    const strictMode = constraints.strictMode === true || constraints.fallbackMode === "strict" || incomingTrace?.mode === "strict";
    const allowFailover = !v6SelectionLocked && opts.allowFailover !== false && !constraints.forcedProviderId && !constraints.forcedModelId && !strictMode;
    const visitedSoFar = (extra: string[] = []): string[] => mergeVisitedRoutes(baseVisited, [...attempts.map((a) => `${a.providerId}/${a.modelId}`), ...(extra ?? [])]);
    const seIds = (req.metadata as any)?.sideEffectfulToolCallIds;
    const seCalls = (req.metadata as any)?.sideEffectfulToolCalls;
    const noSideEffectReplay = req.metadata?.noSideEffectfulReplay === true || req.metadata?.sideEffectful === true
      || (Array.isArray(seIds) && seIds.length > 0) || (Array.isArray(seCalls) && seCalls.length > 0);
    const waitRetry: number[] = [];
    let lastErr: any = null; let attempted = 0; let budgetDenied: string | null = null; let budgetDeniedCode: string | null = null; let budgetDeniedRetry: { retryAfterMs: number | null; nextEligibleAt: number | null } | null = null;
    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      if (attempted > 0 && !allowFailover) break;
      if (!allowFailover && ci > 0) break; // strict/pinned/forced: never slide to another candidate
      const p = cand.provider; const m = cand.model;
      // V23: atomic quota reservation + idempotency before any adapter invocation. Denied candidates are skipped without calling the adapter.
      const estInTokens = Math.ceil(JSON.stringify(req.messages ?? []).length / 4) + 64;
      const maxOutTokens = Math.max(1, req.max_tokens ?? 1024);
      let estUsd: number | null = 0;
      if (!isZeroPricedModel(m)) {
        if (m.pricing.source !== "unknown" && m.pricing.inputPerMillion !== null && m.pricing.outputPerMillion !== null) estUsd = (estInTokens * m.pricing.inputPerMillion + maxOutTokens * m.pricing.outputPerMillion) / 1_000_000;
        else estUsd = null;
      }
      const idemBase = typeof req.metadata?.idempotencyKey === "string" && req.metadata.idempotencyKey ? req.metadata.idempotencyKey : (req.requestId ? String(req.requestId) : `exec_${this.now()}_${ci}`);
      const quotaReserve = this.quotaAuthority.reserve({
        requestId: `${idemBase}#attempt${ci}`,
        idempotencyKey: `${idemBase}#${p.id}/${m.actualModelId}#attempt${ci}`,
        providerId: p.id, modelId: m.actualModelId,
        estimatedTokens: estInTokens + maxOutTokens, estimatedUsd: estUsd ?? 0,
        maxConcurrency: p.maxConcurrency, now: this.now(),
      });
      if (!quotaReserve.ok) {
        this.execMetrics.quotaDenials++;
        if (quotaReserve.nextEligibleAt !== null) waitRetry.push(quotaReserve.nextEligibleAt);
        attempts.push({ providerId: p.id, providerType: p.type, modelId: m.actualModelId, ok: false, wallMs: 0, error: { category: quotaReserve.state === "limited" || quotaReserve.state === "unavailable" ? "quota_exhausted" : "rate_limit", code: quotaReserve.code ?? "quota_reservation_denied", message: quotaReserve.reason, status: 429, retryAfterMs: quotaReserve.retryAfterMs ?? null, nextEligibleAt: quotaReserve.nextEligibleAt }, usage: null, listCostUsd: null, costBasis: "unknown" });
        this.auditLog("quota", "quota.denied", `${p.id}/${m.actualModelId}`, quotaReserve.reason.slice(0, 180));
        continue;
      }
      const quotaReservationId = quotaReserve.reservationId!;
      let quotaReservationActive = true;
      const reserve = this.quota.reserveConcurrency(p.id, { now: this.now() });
      if (!reserve.ok) {
        this.quotaAuthority.release(quotaReservationId, { allowRetrySameKey: false }); quotaReservationActive = false;
        attempts.push({ providerId: p.id, providerType: p.type, modelId: m.actualModelId, ok: false, wallMs: 0, error: { category: "rate_limit", code: "concurrency_limit", message: reserve.reason, status: 429, retryAfterMs: null, nextEligibleAt: null }, usage: null, listCostUsd: null, costBasis: "unknown" });
        continue;
      }
      // V20 WP857: optional atomic USD budget guard preflight (paid/unknown-price calls) before any adapter call.
      let budgetReservationId: string | null = null; let budgetEstimateUsd: number | null = 0;
      if (this.budgetGuard) {
        const zeroPriced = isZeroPricedModel(m);
        const priceKnown = zeroPriced || (m.pricing.source !== "unknown" && m.pricing.inputPerMillion !== null && m.pricing.outputPerMillion !== null && (m.pricing.cacheReadPerMillion === null || typeof m.pricing.cacheReadPerMillion === "number"));
        let est: number | null = 0;
        if (!zeroPriced) {
          if (priceKnown) {
            const inTokens = Math.ceil(JSON.stringify(req.messages ?? []).length / 4) + 64; const outTokens = Math.max(1, req.max_tokens ?? 1024);
            est = (inTokens * (m.pricing.inputPerMillion ?? 0) + outTokens * (m.pricing.outputPerMillion ?? 0)) / 1_000_000;
            if (!Number.isFinite(est) || est < 0) est = null;
          } else est = null;
        }
        let decision: { ok: boolean; reservationId?: string; deniedReason?: string; deniedCode?: string; nextEligibleAt?: string | null; retryAfterMs?: number | null; continuation?: string; shadow?: boolean };
        const budgetBodyHash = createHash("sha256").update(JSON.stringify({ messages: req.messages ?? [], tools: req.tools ?? null, response_format: req.response_format ?? null, max_tokens: req.max_tokens ?? null, model: m.actualModelId })).digest("hex");
        const fixedFeeNano = typeof (m.metadata as any)?.fixedFeeNanoUsd === "number" && Number.isFinite((m.metadata as any)?.fixedFeeNanoUsd) ? Math.max(0, Math.ceil((m.metadata as any).fixedFeeNanoUsd)) : 0;
        try {
          decision = this.budgetGuard.reserve({
            estimatedMaxUsd: est, priceKnown, taskId: this.taskId, agentId: this.agentId, purpose: `${p.id}/${m.actualModelId}`,
            requestId: req.requestId ?? idemBase, attemptId: `${idemBase}#${p.id}/${m.actualModelId}#attempt${ci}`, traceId: incomingTrace?.requestId ?? req.requestId ?? idemBase,
            idempotencyKey: `${idemBase}#${p.id}/${m.actualModelId}#budget#attempt${ci}`, bodyHash: budgetBodyHash,
            additionalFixedNanoUsd: fixedFeeNano, isFree: zeroPriced, priceVersion: typeof (m.metadata as any)?.priceVersion === "string" ? (m.metadata as any).priceVersion : null,
          });
        } catch (e: any) { decision = { ok: false, deniedReason: `budget_guard_error: ${String(e?.message ?? e).slice(0, 200)}`, deniedCode: "budget_guard_error" }; }
        if (!decision.ok) {
          budgetDenied = (decision.deniedReason ?? "budget_denied") + (decision.continuation ? ` | continuation: ${decision.continuation}` : "");
          budgetDeniedCode = decision.deniedCode ?? "budget_denied";
          const nextAt = decision.nextEligibleAt ? Date.parse(decision.nextEligibleAt) : NaN;
          budgetDeniedRetry = { retryAfterMs: typeof decision.retryAfterMs === "number" ? decision.retryAfterMs : (Number.isFinite(nextAt) ? Math.max(0, nextAt - this.now()) : null), nextEligibleAt: Number.isFinite(nextAt) ? nextAt : null };
          if (Number.isFinite(nextAt)) waitRetry.push(nextAt);
          attempts.push({ providerId: p.id, providerType: p.type, modelId: m.actualModelId, ok: false, wallMs: 0, error: { category: "quota_exhausted", code: budgetDeniedCode, message: budgetDenied, status: 402, retryAfterMs: budgetDeniedRetry.retryAfterMs, nextEligibleAt: budgetDeniedRetry.nextEligibleAt }, usage: null, listCostUsd: null, costBasis: "unknown" });
          this.auditLog("budget_guard", "budget.denied", `${p.id}/${m.actualModelId}`, budgetDenied);
          this.quotaAuthority.release(quotaReservationId, { allowRetrySameKey: false }); quotaReservationActive = false;
          reserve.release(); continue;
        }
        budgetReservationId = decision.reservationId ?? null; budgetEstimateUsd = est;
      }
      attempted++; this.execMetrics.attempts++; const t0 = performance.now();
      try {
        await ensureAdapterSupports(cand.adapter, this.ctx(p), "execute");
        const adapterReq: AdapterChatRequest = { ...req, model: m.actualModelId };
        // Cross-system fallback trace for NEX provider calls: hop+1, visited routes, shared request/correlation, mode, idempotency.
        if (p.type === "nex-multichat-local") {
          const priorAttempts = attempts.filter((a) => a.providerId).map((a) => `${a.providerId}/${a.modelId}`);
          const outboundBase: FallbackTrace = incomingTrace
            ? { ...incomingTrace, mode: strictMode ? "strict" : incomingTrace.mode, visited: mergeVisitedRoutes(incomingTrace.visited, constraints.visitedRoutes ?? []) }
            : defaultFallbackTrace(req.requestId ?? idemBase, strictMode ? "strict" : "auto", { origin: constraints.fallbackOrigin ?? "client", hop: constraints.fallbackHop ?? 0, visited: [...(constraints.visitedRoutes ?? [])] });
          const outbound = buildOutboundFallbackTrace(outboundBase, {
            fromSystem: "model-router",
            additions: [...priorAttempts, `${p.id}/${m.actualModelId}`],
            requestId: outboundBase.requestId ?? req.requestId ?? idemBase,
          });
          adapterReq.metadata = { ...(adapterReq.metadata ?? {}), fallbackTrace: outbound.trace, idempotencyKey: `${idemBase}:${p.id}/${m.actualModelId}`, ...outbound.headers };
        }
        // Capability-safe request: do not pass tools/response_format when adapter/model does not support them.
        if ((!req.tools || req.tools.length === 0)) delete adapterReq.tools;
        if (this.budgetGuard?.approveSend && budgetReservationId) {
          const ap = this.budgetGuard.approveSend(budgetReservationId);
          if (!ap.ok) throw Object.assign(new Error(`budget send approval failed: ${ap.reason ?? "denied"}`), { status: 402, code: "budget_send_approval_failed" });
        }
        const result: AdapterChatResult = await cand.adapter.execute(adapterReq, { ...this.ctx(p), timeoutMs: constraints.deadlineMs ? Math.min(this.timeoutMs, constraints.deadlineMs) : this.timeoutMs });
        const wallMs = Math.round(performance.now() - t0); const usage = result.usage ?? null; const tokensForQuota = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
        this.quota.recordRequest(p.id, { tokens: tokensForQuota, now: this.now() });
        // V23: real direct-API quota headers update the quota authority; probe success clears cooldown (controlled re-enable).
        this.quotaAuthority.commit(quotaReservationId, { success: true, headers: (result as any).quotaHeaders ?? null, usage: { requests: 1, tokens: tokensForQuota } });
        quotaReservationActive = false;
        let listCostUsd: number | null = null; let costBasis = "unknown";
        if (typeof (cand.adapter as any).estimateCost === "function" && usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
          try { const est = await (cand.adapter as any).estimateCost(m.actualModelId, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }, this.ctx(p)); listCostUsd = est?.listCostUsd ?? null; costBasis = est?.basis ?? "unknown"; } catch { listCostUsd = null; }
        } else if (isZeroPricedModel(m)) { listCostUsd = 0; costBasis = "catalog-list-price"; }
        if (this.budgetGuard && budgetReservationId) {
          const knownCost = listCostUsd !== null && Number.isFinite(listCostUsd);
          this.budgetGuard.reconcile(budgetReservationId, knownCost ? (listCostUsd as number) : (budgetEstimateUsd ?? 0), { costKnown: knownCost, billingSource: knownCost ? "catalog_list_price" : "unknown", usage });
          budgetReservationId = null;
        }
        const entry: GatewayCostEntry = { at: this.now(), providerId: p.id, modelId: m.actualModelId, ok: true, usage, usageKnown: !!usage, listCostUsd, costBasis, wallMs };
        this.ledger.push(entry); this.health.recordSuccess(p.id, wallMs); this.execMetrics.successes++; const key = `${p.id}/${m.actualModelId}`; this.execMetrics.providerModelSelections.set(key, (this.execMetrics.providerModelSelections.get(key) ?? 0) + 1);
        const nexFallback = (result.raw as any)?.nexFallback ?? null;
        const servedModelForVisit = typeof result.servedModel === "string" ? result.servedModel : m.actualModelId;
        const extraVisited = servedModelForVisit && servedModelForVisit !== m.actualModelId ? [servedModelForVisit, `${p.id}/${servedModelForVisit}`] : [];
        attempts.push({ providerId: p.id, providerType: p.type, modelId: m.actualModelId, ok: true, wallMs, usage, listCostUsd, costBasis, servedModel: result.servedModel });
        const fallbackUsed = attempts.some((a) => !a.ok) || nexFallback?.fallbackUsed === true || (incomingTrace?.hop ?? constraints.fallbackHop ?? 0) > 0;
        return withV7({ ok: true, text: result.text, reasoning: result.reasoning ?? null, toolCalls: result.toolCalls, finishReason: result.finishReason, providerId: p.id, providerType: p.type, modelId: m.actualModelId, servedModel: result.servedModel, usage, listCostUsd, costBasis, attempts, profileDecision: selection.profileDecision, preserved, excluded: selection.excluded, visitedRoutes: visitedSoFar(extraVisited), fallbackUsed, fallbackMode: strictMode ? "strict" : "auto", v6Guard: v6GuardResult, v6Observation, v6SelectionLocked, v6Selection: v6SelectionEvidence });
      } catch (e: any) {
        if (this.budgetGuard && budgetReservationId) { this.budgetGuard.release(budgetReservationId); budgetReservationId = null; }
        const wallMs = Math.round(performance.now() - t0); const n = normalizeProviderError(e); this.execMetrics.failures++; lastErr = n;
        // V23: separate quota / auth / network / policy / tool errors; only quota/auth observations change quota state.
        const errorClass = classifyGatewayErrorClass(n.category, n.code, n.message);
        if (quotaReservationActive) {
          this.quotaAuthority.commit(quotaReservationId, { success: false, headers: (e as any)?.quotaHeaders ?? null, errorClass, errorMessage: n.message });
          quotaReservationActive = false;
        }
        const qAfter = this.quotaAuthority.evaluate({ providerId: p.id, modelId: m.actualModelId, now: this.now() });
        if ((errorClass === "quota" || n.status === 429) && qAfter.nextEligibleAt !== null) waitRetry.push(qAfter.nextEligibleAt);
        const retryInfo = qAfter.nextEligibleAt !== null ? { retryAfterMs: qAfter.retryAfterMs, nextEligibleAt: qAfter.nextEligibleAt, retryAt: new Date(qAfter.nextEligibleAt).toISOString() } : {};
        // V22: local capability/request validation errors (unsupported structured output/streaming, invalid request emitted before network)
        // must not mark an otherwise healthy provider degraded; only actual provider/transport failures affect health.
        if (n.category !== "unsupported" && n.category !== "invalid_request") this.health.recordFailure(p.id, n);
        const entry: GatewayCostEntry = { at: this.now(), providerId: p.id, modelId: m.actualModelId, ok: false, usage: null, usageKnown: false, listCostUsd: null, costBasis: "unknown", wallMs, error: `${n.category}:${n.code}` }; this.ledger.push(entry);
        attempts.push({ providerId: p.id, providerType: p.type, modelId: m.actualModelId, ok: false, wallMs, error: { category: n.category, code: n.code, message: n.message, status: n.status, ...(qAfter.nextEligibleAt !== null ? { retryAfterMs: qAfter.retryAfterMs, nextEligibleAt: qAfter.nextEligibleAt } : {}) }, usage: null, listCostUsd: null, costBasis: "unknown" });
        // Side-effectful tool calls must never be replayed across failover: fail closed after the first invoked attempt.
        if (noSideEffectReplay && attempted >= 1) {
          this.execMetrics.sideEffectReplayBlocked++;
          this.auditLog("gateway", "failover.blocked_side_effect_replay", `${p.id}/${m.actualModelId}`, `error=${n.category}:${n.code}`);
          return withV7({ ok: false, attempts, profileDecision: selection.profileDecision, preserved, error: { category: n.category, code: "side_effectful_replay_blocked", message: `failover blocked after ${n.category}:${n.code} to avoid replaying side-effectful tool calls (${n.message})`.slice(0, 300), ...retryInfo }, excluded: selection.excluded, visitedRoutes: visitedSoFar(), fallbackUsed: attempts.length > 1, fallbackMode: strictMode ? "strict" : "auto", v6Guard: v6GuardResult, v6Observation, v6SelectionLocked, v6Selection: v6SelectionEvidence });
        }
        if (attempted >= 1 && allowedToFailover(n, allowFailover)) { this.execMetrics.failovers++; continue; } else if (!allowedToFailover(n, allowFailover)) return withV7({ ok: false, attempts, profileDecision: selection.profileDecision, preserved, error: { category: n.category, code: n.code, message: n.message, ...retryInfo }, excluded: selection.excluded, visitedRoutes: visitedSoFar(), fallbackUsed: attempts.length > 1, fallbackMode: strictMode ? "strict" : "auto", v6Guard: v6GuardResult, v6Observation, v6SelectionLocked, v6Selection: v6SelectionEvidence }); else continue;
      } finally {
        if (quotaReservationActive) { try { this.quotaAuthority.release(quotaReservationId, { allowRetrySameKey: false }); } catch {} }
        if (this.budgetGuard && budgetReservationId) this.budgetGuard.release(budgetReservationId);
        reserve.release();
      }
    }
    let finalRetry: { retryAfterMs: number; nextEligibleAt: number; retryAt: string } | null = null;
    const retryTimes = waitRetry.filter((n) => typeof n === "number" && Number.isFinite(n));
    if (!retryTimes.length) {
      for (const c of candidates) {
        const e = this.quotaAuthority.evaluate({ providerId: c.provider.id, modelId: c.model.actualModelId, now: this.now() });
        if ((e.state === "limited" || e.state === "cooldown" || e.state === "degraded") && e.nextEligibleAt !== null) retryTimes.push(e.nextEligibleAt);
      }
    }
    if (retryTimes.length) {
      const next = Math.min(...retryTimes);
      finalRetry = { retryAfterMs: Math.max(0, next - this.now()), nextEligibleAt: next, retryAt: new Date(next).toISOString() };
    }
    const allQuotaLimited = attempts.length > 0 && attempts.every((a) => a.error?.category === "rate_limit" || a.error?.category === "quota_exhausted");
    const baseErr = lastErr
      ? { category: lastErr.category, code: lastErr.code, message: lastErr.message }
      : (budgetDenied ? { category: "quota_exhausted", code: budgetDeniedCode ?? "budget_denied", message: budgetDenied, ...(budgetDeniedRetry ?? {}) } : (allQuotaLimited ? { category: "rate_limit", code: "quota_limited_no_candidate", message: "all eligible candidates were quota-limited before invocation" } : { category: "unknown", code: "all_candidates_failed", message: "all provider candidates failed" }));
    const error = { ...baseErr, ...(finalRetry ?? {}), ...(allQuotaLimited && !finalRetry ? { message: `${baseErr.message} (quota-limited; reopen time UNKNOWN)` } : {}) };
    return withV7({ ok: false, attempts, profileDecision: selection.profileDecision, preserved, error, excluded: selection.excluded, visitedRoutes: visitedSoFar(), fallbackUsed: attempts.length > 1 || attempts.some((a) => !a.ok) || (incomingTrace?.hop ?? constraints.fallbackHop ?? 0) > 0, fallbackMode: strictMode ? "strict" : "auto", v6Guard: v6GuardResult, v6Observation, v6SelectionLocked, v6Selection: v6SelectionEvidence });
  }

  async discoverAll(): Promise<Record<string, any>> { const out: Record<string, any> = {}; for (const p of this.registry.listProviders()) { if (!p.enabled) continue; try { out[p.id] = { ok: true, ...(await this.discoverModels(p.id)) }; } catch (e: any) { out[p.id] = { ok: false, error: String(e?.message ?? e).slice(0, 250) }; } } return out; }
  recordVerifiedOutcome(input: Omit<VerifiedOutcomeInput, "evidenceRef" | "taskId"> & { evidenceRef: string; taskId: string }) { const r = this.intelligence.recordVerifiedOutcome(input); this.auditLog("verifier", "intelligence.outcome", `${input.providerId}/${input.modelId}`, `category=${input.category} verifiedSuccess=${input.verifiedSuccess} accepted=${r.accepted}`); return r; }
  snapshot() {
    return {
      schema: "v19.gateway.snapshot.v1", generatedAt: this.now(),
      providers: this.registry.listProviders().map((p) => this.providerView(p)),
      models: this.registry.listModels(),
      intelligence: this.intelligence.snapshot(this.registry.listModels().map((m) => ({ providerId: m.providerId, modelId: m.actualModelId, displayName: m.displayName, revision: m.revision, knownCapabilities: { tools: m.tools, streaming: m.streaming, structuredOutput: m.structuredOutput, vision: m.vision, reasoning: m.reasoning } }))),
      quota: this.quota.snapshot(), health: this.health.snapshot(),
      ledger: this.ledgerSummary(),
      templates: this.registry.templates(),
      nex: this.nexApi ? { running: true, url: this.nexApi.url, jobs: this.nexApi.jobs.size, keys: this.nexApi.keyStore.list() } : { running: false },
      metrics: { attempts: this.execMetrics.attempts, successes: this.execMetrics.successes, failures: this.execMetrics.failures, failovers: this.execMetrics.failovers, selections: Object.fromEntries(this.execMetrics.providerModelSelections) },
      audit: this.audit.slice(-200),
    };
  }
  ledgerSummary() {
    const entries = this.ledger; const withUsage = entries.filter((e) => e.usageKnown); const sum = (fn: (u: AdapterUsage) => number | undefined) => withUsage.reduce((a, e) => a + (fn(e.usage!) ?? 0), 0);
    const knownCosts = entries.filter((e) => e.listCostUsd !== null).reduce((a, e) => a + (e.listCostUsd ?? 0), 0);
    return {
      schema: "v19.costLedger.snapshot.v1", generatedAt: this.now(), attempts: entries.length, succeeded: entries.filter((e) => e.ok).length, failed: entries.filter((e) => !e.ok).length,
      usageKnownEntries: withUsage.length, usageUnknownEntries: entries.filter((e) => e.ok && !e.usageKnown).length,
      tokens: { input: sum((u) => u.inputTokens), output: sum((u) => u.outputTokens), reasoning: sum((u) => u.reasoningTokens), cacheRead: sum((u) => u.cacheReadTokens) },
      knownListPriceCostUsd: round(knownCosts, 8), unknownCostEntries: entries.filter((e) => e.ok && e.listCostUsd === null).length,
      byProvider: Array.from(new Set(entries.map((e) => e.providerId))).map((pid) => ({ providerId: pid, attempts: entries.filter((e) => e.providerId === pid).length, successes: entries.filter((e) => e.providerId === pid && e.ok).length, failures: entries.filter((e) => e.providerId === pid && !e.ok).length })),
      actualBilling: "NOT_MEASURED", listPriceProxyOnly: true, note: "usage absent stays unknown; costs are catalog list-price proxy only, never fabricated or equated to real billing",
    };
  }
}
function allowedToFailover(n: ReturnType<typeof normalizeProviderError>, allowFailover: boolean): boolean { if (!allowFailover) return false; return ["unavailable", "timeout", "rate_limit", "quota_exhausted", "not_found", "unsupported"].includes(n.category) || (n.retryable && n.category !== "invalid_request"); }

// ---------------- V19 dashboard HTTP API (mounted on existing dashboard / standalone) ----------------
export interface GatewayApiOptions { accessToken?: string | null }
function readJsonBody(req: IncomingMessage, limit = 512 * 1024): Promise<any> { return new Promise((resolve, reject) => { let size = 0; const chunks: Buffer[] = []; req.on("data", (c: Buffer) => { size += c.length; if (size > limit) { reject(new GatewayError("request body too large", "request_too_large", 413)); req.destroy(); return; } chunks.push(c); }); req.on("end", () => { const t = Buffer.concat(chunks).toString("utf8"); if (!t.trim()) return resolve({}); try { resolve(JSON.parse(t)); } catch { reject(new GatewayError("invalid JSON body", "invalid_json", 400)); } }); req.on("error", (e) => reject(e)); }); }
function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void { if (res.writableEnded) return; const s = JSON.stringify(body); res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(s)), "Cache-Control": "no-store", ...headers }); res.end(s); }
export function createGatewayApiHandler(gateway: UniversalGateway, opts: GatewayApiOptions = {}) {
  const token = opts.accessToken;
  function auth(req: IncomingMessage, url: URL): boolean {
    if (!token) return true; const h = req.headers.authorization; const supplied = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7) : url.searchParams.get("token");
    if (!supplied) return false; const a = Buffer.from(supplied); const b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b);
  }
  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname; if (!(path === "/api/v19" || path.startsWith("/api/v19/"))) return false;
    if (!auth(req, url)) { sendJson(res, 401, { error: { code: "unauthorized", message: "gateway API access token required" } }, { "WWW-Authenticate": "Bearer" }); return true; }
    const method = (req.method ?? "GET").toUpperCase();
    try {
      if (path === "/api/v19/snapshot" && method === "GET") { sendJson(res, 200, gateway.snapshot()); return true; }
      if (path === "/api/v19/providers" && method === "GET") { sendJson(res, 200, { object: "list", data: gateway.registry.listProviders().map((p) => gateway.providerView(p)), templates: gateway.registry.templates() }); return true; }
      if (path === "/api/v19/providers" && method === "POST") { const body = await readJsonBody(req); if (!body || typeof body !== "object") throw new GatewayError("provider body required", "invalid_provider", 400); const created = gateway.addProvider({ ...body, actor: "dashboard" }); sendJson(res, 201, { ok: true, provider: created }); return true; }
      let m: RegExpMatchArray | null;
      if ((m = path.match(/^\/api\/v19\/providers\/([^/]+)\/test$/)) && method === "POST") { const r = await gateway.testConnection(decodeURIComponent(m[1])); sendJson(res, 200, { ok: r.state === "HEALTHY" || r.state === "DEGRADED", result: r }); return true; }
      if ((m = path.match(/^\/api\/v19\/providers\/([^/]+)\/discover$/)) && method === "POST") { const r = await gateway.discoverModels(decodeURIComponent(m[1])); sendJson(res, 200, { ok: true, ...r }); return true; }
      if ((m = path.match(/^\/api\/v19\/providers\/([^/]+)$/)) && method === "PATCH") { const body = await readJsonBody(req); const updated = gateway.updateProvider(decodeURIComponent(m[1]), body, "dashboard"); sendJson(res, 200, { ok: true, provider: updated }); return true; }
      if ((m = path.match(/^\/api\/v19\/providers\/([^/]+)$/)) && method === "DELETE") { const id = decodeURIComponent(m[1]); const r = gateway.removeProvider(id, { actor: "dashboard", hard: url.searchParams.get("hard") === "true" }); if (url.searchParams.get("deleteCredential") === "true") { const p = gateway.registry.getProvider(id); if (p?.credentialRef?.startsWith("vault:")) { try { gateway.vault.delete(p.credentialRef.slice(6), id, "dashboard"); } catch {} } } sendJson(res, 200, { ok: true, ...r }); return true; }
      if ((m = path.match(/^\/api\/v19\/models\/([^/]+)\/(.+)$/)) && method === "PATCH") { const body = await readJsonBody(req); const updated = gateway.updateModel(decodeURIComponent(m[1]), decodeURIComponent(m[2]), body, "dashboard"); sendJson(res, 200, { ok: true, model: updated }); return true; }
      if (path === "/api/v19/models/intelligence" && method === "GET") { sendJson(res, 200, gateway.intelligence.snapshot(gateway.registry.listModels().map((mm) => ({ providerId: mm.providerId, modelId: mm.actualModelId, displayName: mm.displayName, revision: mm.revision, knownCapabilities: { tools: mm.tools, streaming: mm.streaming, structuredOutput: mm.structuredOutput, vision: mm.vision, reasoning: mm.reasoning } })))); return true; }
      if (path === "/api/v19/quota" && method === "GET") { sendJson(res, 200, { quota: gateway.quota.snapshot(), health: gateway.health.snapshot() }); return true; }
      if (path === "/api/v19/health/refresh" && method === "POST") { const r = await gateway.refreshHealth("dashboard"); sendJson(res, 200, { ok: true, results: r }); return true; }
      if (path === "/api/v19/ledger" && method === "GET") { sendJson(res, 200, gateway.ledgerSummary()); return true; }
      if (path === "/api/v19/templates" && method === "GET") { sendJson(res, 200, { object: "list", templates: gateway.registry.templates() }); return true; }
      if (path === "/api/v19/export" && method === "GET") { sendJson(res, 200, gateway.registry.exportConfig({ includeCredentialRefs: url.searchParams.get("refs") !== "false" })); return true; }
      if (path === "/api/v19/import" && method === "POST") { const body = await readJsonBody(req); const r = gateway.registry.importConfig(body.config ?? body, { actor: "dashboard", merge: body.merge === true, skipDuplicates: body.skipDuplicates === true }); sendJson(res, 200, { ok: r.errors.length === 0, ...r }); return true; }
      if (path === "/api/v19/vault/keys" && method === "GET") { sendJson(res, 200, { object: "list", data: gateway.vault.list() }); return true; }
      if (path === "/api/v19/vault/keys" && method === "POST") { const body = await readJsonBody(req); if (typeof body.secret !== "string" || typeof body.providerId !== "string") throw new GatewayError("providerId and secret required", "invalid_credential", 400); const meta = gateway.vault.create({ id: body.id, providerId: body.providerId, label: body.label, secret: body.secret, actor: "dashboard" }); sendJson(res, 201, { ok: true, credential: meta }); return true; }
      if ((m = path.match(/^\/api\/v19\/vault\/keys\/([^/]+)\/rotate$/)) && method === "POST") { const body = await readJsonBody(req); const id = decodeURIComponent(m[1]); const rec = gateway.vault.list().find((x) => x.id === id); if (!rec?.providerId) throw new GatewayError("credential not found", "credential_not_found", 404); const r = gateway.vault.rotate(id, rec.providerId, body.newSecret, "dashboard"); sendJson(res, 200, { ok: true, meta: r.meta, ...(r.generatedSecret ? { generatedSecret: r.generatedSecret } : {}) }); return true; }
      if ((m = path.match(/^\/api\/v19\/vault\/keys\/([^/]+)$/)) && method === "DELETE") { const id = decodeURIComponent(m[1]); const rec = gateway.vault.list().find((x) => x.id === id); if (!rec?.providerId) throw new GatewayError("credential not found", "credential_not_found", 404); const r = gateway.vault.delete(id, rec.providerId, "dashboard"); sendJson(res, 200, { ok: true, ...r }); return true; }
      sendJson(res, 404, { error: { code: "not_found", message: `no v19 gateway route ${method} ${path}` } }); return true;
    } catch (e: any) {
      const status = typeof e?.status === "number" ? e.status : (e?.name === "DuplicateProviderError" ? 409 : e?.name === "EndpointPolicyError" || e?.name === "ProviderRegistryError" || e?.name === "VaultError" ? 400 : e?.name === "CredentialAccessError" ? 403 : 500);
      sendJson(res, status, { error: { code: e?.code ?? e?.name ?? "gateway_error", message: String(e?.message ?? e).slice(0, 500) } });
      return true;
    }
  };
}

export { CredentialVault, ProviderRegistry, ProviderHealthMonitor, UnifiedQuotaManager, ModelIntelligenceRegistry, NexMultiChatLocalApi, NexMultiChatAdapter, NexTaskBridge, NexLocalApiKeyStore, OpenAICompatibleAdapter, OpenCodeNativeAdapter, AnthropicAdapter, GeminiAdapter };
