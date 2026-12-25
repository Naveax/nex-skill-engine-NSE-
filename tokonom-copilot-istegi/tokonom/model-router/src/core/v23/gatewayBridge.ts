/**
 * V23 live integration bridge: composes the existing V17 virtual provider/profile contract with the
 * existing V19 UniversalGateway multi-provider registry, vault, health, quota and failover runtime.
 *
 * No duplicate provider engine, scheduler, ledger or gateway is introduced here: the bridge is a
 * thin ChatUpstream adapter that delegates concrete actual-model selection and execution to
 * UniversalGateway.selectProviders()/executeWithFailover(), and maps results back to the V17
 * upstream completion contract (including post-failover actual-model attribution).
 */
import {
  NoEligibleModelError,
  UpstreamAbortedError,
  UpstreamError,
  type ActualModelInfo,
  type ActualModelSelection,
  type ChatToolCall,
  type ChatUpstream,
  type UpstreamActualSelectionInput,
  type UpstreamChatRequest,
  type UpstreamCompletion,
  type UpstreamStreamEvent,
  type UsageV17,
} from "../v17/upstream.ts";
import type { EffectivePolicy } from "../v17/profiles.ts";
import {
  NoEligibleProviderError, UniversalGateway,
  type ProviderSelectionRequest, type UserHardConstraintsV19,
} from "../v19/gateway.ts";
import type { DataClassificationV19, ProviderRecord, RegisteredModel } from "../v19/registry.ts";
import type { FallbackTrace } from "./fallbackTrace.ts";

export interface GatewayBridgeOptions {
  /** Default data classification used for selection and privacy filtering. */
  dataClassification?: DataClassificationV19;
  /** Optional bridge-level provider/model allow/deny restrictions (intersect with request policy). */
  allowedProviderIds?: string[] | null;
  deniedProviderIds?: string[];
  allowedModelIds?: string[] | null;
  deniedModelIds?: string[];
  allowFailover?: boolean;
  maxAttempts?: number;
  /** Explicit authorization to send data to non-local providers/contexts (default false / fail-closed). */
  allowExternalContext?: boolean;
  /** Optional explicit V23 route profile (e.g. "google-ai-studio-limited", "computer-use"). */
  routeProfile?: string | null;
  /** Used only if an execute call lacks a policy (normal VirtualProvider calls always pass one). */
  defaultConstraints?: UserHardConstraintsV19;
}

function isZeroPriced(m: RegisteredModel): boolean {
  const p = m.pricing;
  return p.source !== "unknown" && p.inputPerMillion === 0 && p.outputPerMillion === 0 && (p.cacheReadPerMillion === null || p.cacheReadPerMillion === 0);
}

export function actualModelInfoFromRegistered(provider: ProviderRecord, model: RegisteredModel): ActualModelInfo {
  return {
    ref: `${provider.id}/${model.actualModelId}`,
    provider: provider.id,
    model: model.actualModelId,
    free: isZeroPriced(model),
    inputCostPerMillionUsd: model.pricing.inputPerMillion,
    outputCostPerMillionUsd: model.pricing.outputPerMillion,
    contextWindow: model.contextWindow,
    qualityRank: model.reasoning ? 8 : 6,
    capabilities: {
      tools: model.tools === true,
      structuredOutputs: model.structuredOutput === true,
      streaming: model.streaming === true,
      reasoning: model.reasoning === true,
      vision: model.vision === true,
      computerUse: (model.metadata as any)?.pcUse?.verified === true,
    },
    tags: [provider.type, ...(model.tags ?? [])].filter(Boolean),
  };
}

/** Build a V17 actual-model catalog strictly from enabled providers/models in the V19 registry. */
export function buildGatewayCatalog(gateway: UniversalGateway, opts: { includeUnavailable?: boolean } = {}): ActualModelInfo[] {
  const out: ActualModelInfo[] = [];
  for (const p of gateway.registry.listProviders()) {
    if (!p.enabled || p.lifecycleState !== "active") continue;
    for (const m of p.models) {
      if (!m.enabled) continue;
      if (!opts.includeUnavailable && m.availability === "unavailable") continue;
      out.push(actualModelInfoFromRegistered(p, m));
    }
  }
  return out;
}

function mapUsage(u: any): UsageV17 | null {
  if (!u || typeof u !== "object") return null;
  const out: UsageV17 = {};
  for (const k of ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const v = (u as any)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeToolCalls(raw: any): ChatToolCall[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: ChatToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tc: any = raw[i];
    if (!tc || typeof tc !== "object") continue;
    const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
    const name = fn?.name ?? tc.name;
    if (typeof name !== "string" || !name.trim()) continue;
    const args = fn?.arguments ?? tc.arguments;
    out.push({
      id: String(tc.id ?? `call_${i}`),
      type: "function",
      function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
    });
  }
  return out.length ? out : undefined;
}

function approxInputTokens(messages: unknown[]): number {
  let chars = 0;
  for (const m of messages ?? []) {
    const c = (m as any)?.content;
    chars += typeof c === "string" ? c.length : JSON.stringify(c ?? "").length;
  }
  return Math.ceil(chars / 4);
}

function gatewayErrorStatus(category: string | null | undefined, attemptStatus?: number | null, code?: string | null): number {
  if (code === "fallback_loop_detected" || code === "fallback_hop_limit_exceeded") return 508;
  if (typeof attemptStatus === "number" && attemptStatus >= 400 && attemptStatus < 600) return attemptStatus;
  switch (category) {
    case "rate_limit": return 429;
    case "quota_exhausted": return 402;
    case "auth": return 401;
    case "timeout": return 504;
    case "unavailable": return 503;
    case "invalid_request": return 400;
    default: return 502;
  }
}

export class GatewayChatUpstream implements ChatUpstream {
  readonly name = "universal-gateway";
  readonly gateway: UniversalGateway;
  readonly catalog: ActualModelInfo[];
  private readonly byRef = new Map<string, ActualModelInfo>();

  constructor(private readonly opts: { gateway: UniversalGateway; catalog?: ActualModelInfo[] } & GatewayBridgeOptions) {
    this.gateway = opts.gateway;
    this.catalog = opts.catalog ?? buildGatewayCatalog(opts.gateway);
    for (const e of this.catalog) this.byRef.set(e.ref, e);
  }

  /** Multi-provider concrete model selection delegated to UniversalGateway.selectProviders(). */
  selectActual(input: UpstreamActualSelectionInput): ActualModelSelection {
    const isComputerUse = input.profile === "computer-use" || input.policy?.profileId === "computer-use";
    const constraints = this.constraintsFor(input.policy, input.fallbackTrace);
    if (isComputerUse) constraints.routeProfile = "computer-use";
    const classification = this.classificationFor(input.policy);
    const req = input.request;
    const requiredCapabilities = {
      ...(Array.isArray(req.tools) && req.tools.length ? { tools: true } : {}),
      ...(req.response_format !== undefined ? { structuredOutput: true } : {}),
      ...(isComputerUse ? { vision: true, tools: true } : {}),
    };
    try {
      const result = this.gateway.selectProviders({
        profile: input.profile,
        constraints,
        context: { dataClassification: classification, externalContext: false },
        requiredCapabilities,
        estimatedInputTokens: approxInputTokens(req.messages as unknown[]),
        maxOutputTokens: req.max_tokens ?? 1024,
      });
      const top = result.selected[0];
      const ref = `${top.provider.id}/${top.model.actualModelId}`;
      const entry = this.byRef.get(ref) ?? actualModelInfoFromRegistered(top.provider, top.model);
      return { entry, score: top.score, reasons: top.reasons, considered: Math.max(input.catalog.length, this.catalog.length) };
    } catch (e: any) {
      if (e instanceof NoEligibleProviderError) throw new NoEligibleModelError(e.message, this.catalog.length, e.excluded, { retryAfterMs: e.retryAfterMs, nextEligibleAt: e.nextEligibleAt, quotaLimited: e.quotaLimited });
      throw e;
    }
  }

  async execute(req: UpstreamChatRequest, _onEvent?: (ev: UpstreamStreamEvent) => void): Promise<UpstreamCompletion> {
    if (req.signal?.aborted) throw new UpstreamAbortedError();
    const policy = req.policy;
    const trace = req.fallbackTrace;
    const constraints = policy ? this.constraintsFor(policy, trace) : { ...(this.opts.defaultConstraints ?? {}) };
    if (trace) this.applyFallbackTrace(constraints, trace);
    if (this.opts.routeProfile && !constraints.routeProfile) constraints.routeProfile = this.opts.routeProfile;
    const classification = this.classificationFor(policy);
    const isComputerUseProfile = req.profile === "computer-use" || req.policy?.profileId === "computer-use" || constraints.routeProfile === "computer-use";
    if (isComputerUseProfile) constraints.routeProfile = "computer-use";
    const requiredCapabilities = {
      ...(Array.isArray(req.tools) && req.tools.length ? { tools: true } : {}),
      ...(req.response_format !== undefined ? { structuredOutput: true } : {}),
      ...(isComputerUseProfile ? { vision: true, tools: true } : {}),
    };
    const selection: ProviderSelectionRequest = {
      profile: req.profile,
      constraints,
      context: { dataClassification: classification, externalContext: false },
      requiredCapabilities,
      estimatedInputTokens: approxInputTokens(req.messages as unknown[]),
      maxOutputTokens: req.max_tokens ?? 1024,
    };
    let res;
    try {
      res = await this.gateway.executeWithFailover({
        requestId: req.requestId,
        correlation: { taskId: req.correlationId, agentId: "virtual-provider" },
        messages: req.messages as any,
        tools: req.tools, tool_choice: req.tool_choice, response_format: req.response_format,
        max_tokens: req.max_tokens, temperature: req.temperature, top_p: req.top_p, stop: req.stop,
        signal: req.signal, metadata: { virtualModel: req.virtualModel, profile: req.profile },
        constraints, context: { dataClassification: classification, externalContext: false },
      } as any, { selection, allowFailover: this.opts.allowFailover !== false && trace?.mode !== "strict", maxAttempts: this.opts.maxAttempts });
    } catch (e: any) {
      if (req.signal?.aborted) throw new UpstreamAbortedError();
      throw new UpstreamError(String(e?.message ?? e).slice(0, 300), { status: e?.status === 508 ? 508 : 502, code: e?.code ?? "gateway_bridge_error", visitedRoutes: trace?.visited });
    }
    if (req.signal?.aborted) throw new UpstreamAbortedError();
    if (!res.ok) {
      const failed = [...(res.attempts ?? [])].reverse().find((a) => !a.ok);
      const category = res.error?.category ?? failed?.error?.category ?? null;
      const code = res.error?.code ?? failed?.error?.code ?? "gateway_execution_failed";
      const message = res.error?.message ?? failed?.error?.message ?? "gateway execution failed";
      const retryAfterMs = res.error?.retryAfterMs ?? failed?.error?.retryAfterMs ?? null;
      const nextEligibleAt = res.error?.nextEligibleAt ?? failed?.error?.nextEligibleAt ?? null;
      const status = gatewayErrorStatus(category, failed?.error?.status, code);
      throw new UpstreamError(String(message).slice(0, 300), { status, code, retryAfterMs, nextEligibleAt, visitedRoutes: res.visitedRoutes ?? trace?.visited });
    }
    const providerId = res.providerId ?? "";
    const modelId = res.modelId ?? "";
    const actualRef = `${providerId}/${modelId}`;
    const servedModel = res.servedModel ?? modelId;
    const servedRef = servedModel && servedModel !== modelId ? `${providerId}/${servedModel}` : actualRef;
    const actualEntry = this.byRef.get(servedRef) ?? this.byRef.get(actualRef) ?? (req.actualModel.ref === actualRef ? req.actualModel : undefined);
    if (!actualEntry) throw new UpstreamError(`gateway returned unregistered actual model reference: ${actualRef}`, { status: 502, code: "gateway_actual_model_unregistered", visitedRoutes: res.visitedRoutes ?? trace?.visited });
    const toolCalls = normalizeToolCalls(res.toolCalls);
    const usage = mapUsage(res.usage);
    const content = res.text === undefined || res.text === null ? (toolCalls ? null : "") : String(res.text);
    return {
      id: `gw_${req.requestId}`,
      created: Math.floor(Date.now() / 1000),
      servedModel: actualEntry.ref,
      actualModel: actualEntry,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(res.reasoning !== undefined && res.reasoning !== null ? { reasoning_content: String(res.reasoning) } : {}),
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: res.finishReason ?? (toolCalls ? "tool_calls" : "stop"),
      }],
      usage,
      streamed: false,
      rawUsagePresent: res.usage !== undefined && res.usage !== null,
      fallback: {
        visitedRoutes: res.visitedRoutes ?? trace?.visited ?? [],
        fallbackUsed: res.fallbackUsed === true,
        mode: res.fallbackMode ?? trace?.mode ?? "auto",
        origin: trace?.origin ?? "client",
        hop: trace?.hop ?? 0,
        maxHops: trace?.maxHops ?? 1,
        requestId: trace?.requestId ?? req.requestId,
      },
    };
  }

  private applyFallbackTrace(c: UserHardConstraintsV19, trace?: FallbackTrace | null): void {
    if (!trace) return;
    c.strictMode = trace.mode === "strict";
    c.fallbackMode = trace.mode;
    c.fallbackOrigin = trace.origin;
    c.fallbackHop = trace.hop;
    c.visitedRoutes = [...trace.visited];
  }

  private classificationFor(policy?: EffectivePolicy): DataClassificationV19 {
    return this.opts.dataClassification ?? policy?.dataClassification ?? "public";
  }

  private constraintsFor(policy: EffectivePolicy, trace?: FallbackTrace | null): UserHardConstraintsV19 {
    const c: UserHardConstraintsV19 = {
      freeOnly: policy.freeOnly === true,
      paidAuthorized: policy.paidAllowed === true,
      budgetCapUsd: policy.budgetCapUsd ?? null,
      deadlineMs: policy.deadlineMs ?? null,
      dataClassification: this.classificationFor(policy),
      externalContextAllowed: this.opts.allowExternalContext === true,
    };
    if (trace) this.applyFallbackTrace(c, trace);
    if (policy.allowedModels) c.allowedModelIds = [...policy.allowedModels];
    if (policy.deniedModels?.length) c.deniedModelIds = [...policy.deniedModels];
    if (policy.profileId === "computer-use") c.routeProfile = "computer-use";
    else if (this.opts.routeProfile) c.routeProfile = this.opts.routeProfile;
    if (this.opts.allowedModelIds && this.opts.allowedModelIds.length) {
      c.allowedModelIds = c.allowedModelIds ? c.allowedModelIds.filter((x) => this.opts.allowedModelIds!.includes(x)) : [...this.opts.allowedModelIds];
    }
    if (this.opts.deniedModelIds?.length) c.deniedModelIds = [...(c.deniedModelIds ?? []), ...this.opts.deniedModelIds];
    if (this.opts.allowedProviderIds !== undefined) c.allowedProviderIds = this.opts.allowedProviderIds;
    if (this.opts.deniedProviderIds?.length) c.deniedProviderIds = [...this.opts.deniedProviderIds];
    return c;
  }
}
