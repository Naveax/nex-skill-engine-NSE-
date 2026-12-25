/**
 * V19 WP731/WP734/WP736 Universal Provider Registry + model registry + endpoint policy + config import/export.
 * Extends the existing Model Router provider/model authority; no new execution engine or scheduler.
 * Provider records store credential REFERENCES only (vault:<id> / env:NAME); secret values never enter
 * registry files, exports, audit entries or logs.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "../paths.ts";
import type { CredentialVault } from "./vault.ts";

export const V19_REGISTRY_SCHEMA = "v19.providerRegistry.v1";

export const PROVIDER_TYPES = [
  "opencode-native", "openai-compatible", "openai", "anthropic", "google-gemini", "openrouter", "deepseek", "qwen",
  "mistral", "xai", "ollama", "lm-studio", "llama-cpp", "vllm", "nex-multichat-local", "custom",
] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export type ProviderProtocol = "openai-compatible" | "anthropic-messages" | "google-gemini" | "opencode-native" | "nex-multichat-local" | "custom";
export type DataClassificationV19 = "public" | "synthetic" | "private" | "sensitive";

export interface ProviderTypeDefault {
  protocol: ProviderProtocol;
  localFriendly: boolean;
  discovery: "openai-models" | "opencode-native" | "nex-multichat" | "anthropic-models" | "gemini-models" | "manual";
  defaultBaseUrl?: string;
  description: string;
}

export const PROVIDER_TYPE_DEFAULTS: Record<ProviderType, ProviderTypeDefault> = {
  "opencode-native": { protocol: "opencode-native", localFriendly: true, discovery: "opencode-native", description: "Trusted local OpenCode 2.6.x native session API / model registry" },
  "openai-compatible": { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", description: "Generic OpenAI-compatible /v1 endpoint" },
  openai: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://api.openai.com/v1", description: "OpenAI official API" },
  anthropic: { protocol: "anthropic-messages", localFriendly: false, discovery: "anthropic-models", defaultBaseUrl: "https://api.anthropic.com", description: "Anthropic Messages API" },
  "google-gemini": { protocol: "google-gemini", localFriendly: false, discovery: "gemini-models", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta", description: "Google Gemini API" },
  openrouter: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://openrouter.ai/api/v1", description: "OpenRouter OpenAI-compatible API" },
  deepseek: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://api.deepseek.com/v1", description: "DeepSeek API" },
  qwen: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", description: "Qwen / DashScope OpenAI-compatible API" },
  mistral: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://api.mistral.ai/v1", description: "Mistral API" },
  xai: { protocol: "openai-compatible", localFriendly: false, discovery: "openai-models", defaultBaseUrl: "https://api.x.ai/v1", description: "xAI API" },
  ollama: { protocol: "openai-compatible", localFriendly: true, discovery: "openai-models", defaultBaseUrl: "http://127.0.0.1:11434/v1", description: "Local Ollama OpenAI-compatible server" },
  "lm-studio": { protocol: "openai-compatible", localFriendly: true, discovery: "openai-models", defaultBaseUrl: "http://127.0.0.1:1234/v1", description: "Local LM Studio server" },
  "llama-cpp": { protocol: "openai-compatible", localFriendly: true, discovery: "openai-models", defaultBaseUrl: "http://127.0.0.1:8080/v1", description: "Local llama.cpp server" },
  vllm: { protocol: "openai-compatible", localFriendly: true, discovery: "openai-models", defaultBaseUrl: "http://127.0.0.1:8000/v1", description: "Local vLLM OpenAI-compatible server" },
  "nex-multichat-local": { protocol: "nex-multichat-local", localFriendly: true, discovery: "nex-multichat", defaultBaseUrl: "http://127.0.0.1:18766/v1", description: "NEX MultiChat authorized Local API" },
  custom: { protocol: "custom", localFriendly: false, discovery: "manual", description: "User-supplied custom provider adapter (explicit registration required)" },
};

export interface ProviderModelPricing { inputPerMillion: number | null; outputPerMillion: number | null; cacheReadPerMillion: number | null; cacheWritePerMillion?: number | null; source: "discovered" | "configured" | "unknown"; currency?: string }
export interface RegisteredModel {
  providerId: string;
  actualModelId: string;
  displayName: string;
  revision: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  reasoning: boolean | null;
  tools: boolean | null;
  structuredOutput: boolean | null;
  streaming: boolean | null;
  vision: boolean | null;
  inputModalities: string[] | null;
  outputModalities: string[] | null;
  pricing: ProviderModelPricing;
  quotaGroup: string;
  availability: "available" | "unknown" | "unavailable";
  enabled: boolean;
  tags: string[];
  capabilityOverrides: Partial<Record<string, boolean | string | number | null>>;
  discoveredAt: number | null;
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

export interface ProviderCapabilityDeclaration {
  modelDiscovery: boolean;
  chatCompletions: boolean;
  streaming: boolean | null;
  tools: boolean | null;
  structuredOutputs: boolean | null;
  vision: boolean | null;
  nativeSession: boolean;
  localOnly: boolean;
  browserModel: boolean | null;
}

export interface ProviderRecord {
  id: string;
  type: ProviderType;
  name: string;
  protocol: ProviderProtocol;
  endpoint: string | null;
  credentialRef: string | null;
  credentialEnv: string | null;
  capabilities: ProviderCapabilityDeclaration;
  quotaGroup: string | null;
  budgetUsd: number | null;
  maxConcurrency: number;
  priority: number;
  enabled: boolean;
  lifecycleState: "active" | "disabled" | "deleted" | "blocked";
  allowLocalhost: boolean;
  allowPrivateNetwork: boolean;
  requireTls: boolean;
  externalContextAllowed: boolean;
  allowedDataClassifications: DataClassificationV19[];
  models: RegisteredModel[];
  createdAt: number;
  updatedAt: number;
  lastDiscoveryAt: number | null;
  metadata?: Record<string, unknown>;
}

export interface ProviderAuditEntry { at: number; actor: string; action: string; providerId: string | null; modelId?: string | null; detail: string; changedFields?: string[] }
export class ProviderRegistryError extends Error { constructor(m: string) { super(m); this.name = "ProviderRegistryError"; } }
export class DuplicateProviderError extends ProviderRegistryError { constructor(m: string) { super(m); this.name = "DuplicateProviderError"; } }
export class EndpointPolicyError extends ProviderRegistryError { constructor(m: string) { super(m); this.name = "EndpointPolicyError"; } }

export interface EndpointPolicyFlags { allowLocalhost: boolean; allowPrivateNetwork: boolean; requireTls: boolean }
export function defaultEndpointPolicy(type: ProviderType): EndpointPolicyFlags {
  const d = PROVIDER_TYPE_DEFAULTS[type];
  return { allowLocalhost: d.localFriendly, allowPrivateNetwork: false, requireTls: !d.localFriendly };
}
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
function isPrivateIp(ip: string): boolean {
  const v = ip.replace(/^\[|\]$/g, "").toLowerCase();
  if (v === "::1" || v === "::") return true;
  if (v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80")) return true;
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** Validate endpoint syntax + localhost/private/TLS policy (literal host/IP; async DNS check is in adapters). */
export function validateProviderEndpoint(endpoint: string, policy: EndpointPolicyFlags): { url: URL; normalized: string } {
  let u: URL;
  try { u = new URL(endpoint); } catch { throw new EndpointPolicyError("endpoint must be a valid URL"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new EndpointPolicyError("endpoint protocol must be http or https");
  if (u.username || u.password) throw new EndpointPolicyError("endpoint must not contain embedded credentials");
  if (u.hash) throw new EndpointPolicyError("endpoint must not contain a fragment");
  const host = u.hostname.toLowerCase();
  const local = LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
  if (local && !policy.allowLocalhost) throw new EndpointPolicyError(`localhost endpoint '${host}' requires allowLocalhost=true`);
  if (isPrivateIp(host) && !policy.allowPrivateNetwork) {
    // Loopback is covered by allowLocalhost; other private/loopback IP literals require allowPrivateNetwork.
    if (!(local && policy.allowLocalhost) || (local && policy.allowLocalhost && host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]" && host !== "0.0.0.0")) throw new EndpointPolicyError(`private/loopback address '${host}' requires explicit allowPrivateNetwork/allowLocalhost policy`);
  }
  if (u.protocol === "http:" && policy.requireTls && !local) throw new EndpointPolicyError("non-local endpoints require https (requireTls=true)");
  const normalized = u.toString().replace(/\/+$/, "");
  return { url: u, normalized };
}

export async function assertResolvedEndpointSafe(endpoint: string, policy: EndpointPolicyFlags): Promise<void> {
  const { url, normalized } = validateProviderEndpoint(endpoint, policy);
  const host = url.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host) || isPrivateIp(host)) return;
  try {
    const dns = await import("node:dns/promises");
    const addrs = await dns.lookup(host, { all: true });
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        if (a.address.startsWith("127.") || a.address === "::1") { if (!policy.allowLocalhost) throw new EndpointPolicyError(`host ${host} resolves to loopback; requires allowLocalhost=true`); }
        else if (!policy.allowPrivateNetwork) throw new EndpointPolicyError(`host ${host} resolves to private address; requires allowPrivateNetwork=true`);
      }
    }
  } catch (e: any) {
    if (e instanceof EndpointPolicyError) throw e;
    // unresolved host: allow validation to fail later in adapter without secret leakage; do not mark safe
  }
  void normalized;
}

export function emptyPricing(): ProviderModelPricing { return { inputPerMillion: null, outputPerMillion: null, cacheReadPerMillion: null, source: "unknown" }; }

export function normalizeDiscoveredModel(provider: ProviderRecord, raw: Partial<RegisteredModel> & { actualModelId: string }, now: number): RegisteredModel {
  const existing = provider.models.find((m) => m.actualModelId === raw.actualModelId);
  const pick = <T>(incoming: T | undefined | null, old: T | null | undefined, fallback: T | null): T | null => incoming !== undefined && incoming !== null ? incoming : (old !== undefined && old !== null ? old : fallback);
  return {
    providerId: provider.id,
    actualModelId: raw.actualModelId,
    displayName: raw.displayName ?? existing?.displayName ?? raw.actualModelId,
    revision: raw.revision ?? existing?.revision ?? null,
    contextWindow: pick(raw.contextWindow, existing?.contextWindow, null),
    maxOutput: pick(raw.maxOutput, existing?.maxOutput, null),
    reasoning: pick(raw.reasoning, existing?.reasoning, null),
    tools: pick(raw.tools, existing?.tools, null),
    structuredOutput: pick(raw.structuredOutput, existing?.structuredOutput, null),
    streaming: pick(raw.streaming, existing?.streaming, null),
    vision: pick(raw.vision, existing?.vision, null),
    inputModalities: raw.inputModalities ?? existing?.inputModalities ?? null,
    outputModalities: raw.outputModalities ?? existing?.outputModalities ?? null,
    pricing: raw.pricing ?? existing?.pricing ?? emptyPricing(),
    quotaGroup: raw.quotaGroup ?? existing?.quotaGroup ?? provider.quotaGroup ?? provider.id,
    availability: raw.availability ?? existing?.availability ?? "unknown",
    enabled: existing?.enabled ?? true,
    tags: Array.from(new Set([...(existing?.tags ?? []), ...(raw.tags ?? [])])),
    capabilityOverrides: existing?.capabilityOverrides ?? {},
    discoveredAt: now,
    updatedAt: now,
    metadata: { ...(existing?.metadata ?? {}), ...(raw.metadata ?? {}) },
  };
}

export interface ProviderRegistryOptions { filePath?: string; vault?: CredentialVault | null; now?: () => number }
export interface ProviderInput {
  id?: string; type: ProviderType; name?: string; protocol?: ProviderProtocol; endpoint?: string | null; credentialRef?: string | null; credentialEnv?: string | null;
  capabilities?: Partial<ProviderCapabilityDeclaration>; quotaGroup?: string | null; budgetUsd?: number | null; maxConcurrency?: number; priority?: number; enabled?: boolean;
  allowLocalhost?: boolean; allowPrivateNetwork?: boolean; requireTls?: boolean; externalContextAllowed?: boolean; allowedDataClassifications?: DataClassificationV19[];
  models?: Array<Partial<RegisteredModel> & { actualModelId: string }>; metadata?: Record<string, unknown>; actor?: string;
}

export class ProviderRegistry {
  readonly filePath: string;
  readonly vault: CredentialVault | null;
  readonly now: () => number;
  private providers = new Map<string, ProviderRecord>();
  private audit: ProviderAuditEntry[] = [];

  constructor(opts: ProviderRegistryOptions = {}) {
    this.filePath = opts.filePath ?? join(stateDir(), "v19", "providers.json");
    this.vault = opts.vault ?? null; this.now = opts.now ?? Date.now;
    this.load();
  }
  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (raw?.schema === V19_REGISTRY_SCHEMA && Array.isArray(raw.providers)) for (const p of raw.providers) this.providers.set(p.id, p);
      if (Array.isArray(raw?.audit)) this.audit = raw.audit.slice(-2000);
    } catch { throw new ProviderRegistryError("provider registry file is corrupted"); }
  }
  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const obj = { schema: V19_REGISTRY_SCHEMA, generatedAt: this.now(), providers: Array.from(this.providers.values()), audit: this.audit.slice(-2000) };
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try { renameSync(tmp, this.filePath); } catch { writeFileSync(this.filePath, JSON.stringify(obj, null, 2) + "\n", "utf8"); }
  }
  private log(actor: string, action: string, providerId: string | null, detail: string, modelId?: string | null, changedFields?: string[]): void {
    this.audit.push({ at: this.now(), actor, action, providerId, ...(modelId ? { modelId } : {}), detail, ...(changedFields ? { changedFields } : {}) });
    if (this.audit.length > 2000) this.audit.splice(0, this.audit.length - 2000);
  }
  auditLog(): ProviderAuditEntry[] { return this.audit.map((a) => ({ ...a })); }
  getProvider(id: string): ProviderRecord | undefined { const p = this.providers.get(id); return p ? this.cloneProvider(p) : undefined; }
  private cloneProvider(p: ProviderRecord): ProviderRecord { return { ...p, capabilities: { ...p.capabilities }, allowedDataClassifications: [...p.allowedDataClassifications], models: p.models.map((m) => ({ ...m, pricing: { ...m.pricing }, tags: [...m.tags], capabilityOverrides: { ...m.capabilityOverrides }, inputModalities: m.inputModalities ? [...m.inputModalities] : null, outputModalities: m.outputModalities ? [...m.outputModalities] : null })) }; }
  listProviders(opts: { includeDeleted?: boolean } = {}): ProviderRecord[] { return Array.from(this.providers.values()).filter((p) => opts.includeDeleted || p.lifecycleState !== "deleted").map((p) => this.cloneProvider(p)); }
  listModels(providerId?: string): RegisteredModel[] { const ps = providerId ? [this.providers.get(providerId)].filter(Boolean) as ProviderRecord[] : Array.from(this.providers.values()); return ps.filter((p) => p.lifecycleState !== "deleted").flatMap((p) => p.models.map((m) => ({ ...m, pricing: { ...m.pricing }, tags: [...m.tags], capabilityOverrides: { ...m.capabilityOverrides } }))); }

  private assertCredentialRef(ref: string | null | undefined, providerId: string): void {
    if (!ref) return;
    if (ref.startsWith("env:")) { if (!/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw new ProviderRegistryError("env credential reference must look like env:ENV_VAR_NAME"); return; }
    if (ref.startsWith("vault:") || ref.startsWith("vault/")) {
      const id = ref.replace(/^vault[:/]/, "");
      if (!this.vault) throw new ProviderRegistryError("vault credential reference used but no credential vault is configured");
      const info = this.vault.referenceInfo(id, providerId);
      if (!info.exists) throw new ProviderRegistryError("vault credential reference does not exist");
      if (!info.providerMatches) throw new ProviderRegistryError("vault credential is bound to a different provider");
      return;
    }
    throw new ProviderRegistryError("credentialRef must be 'vault:<credentialId>' or 'env:ENV_VAR'; raw secrets are never stored in provider records");
  }
  private assertNumericLimits(input: { budgetUsd?: number | null; maxConcurrency?: number; priority?: number }): void {
    if (input.budgetUsd !== undefined && input.budgetUsd !== null && (!Number.isFinite(input.budgetUsd) || input.budgetUsd < 0)) throw new ProviderRegistryError("budgetUsd must be a non-negative finite number");
    if (input.maxConcurrency !== undefined && (!Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1 || input.maxConcurrency > 256)) throw new ProviderRegistryError("maxConcurrency must be an integer 1..256");
    if (input.priority !== undefined && (!Number.isFinite(input.priority))) throw new ProviderRegistryError("priority must be finite");
  }

  addProvider(input: ProviderInput): ProviderRecord {
    if (!input || !(PROVIDER_TYPES as readonly string[]).includes(input.type)) throw new ProviderRegistryError(`unsupported provider type '${String(input?.type)}'`);
    const id = input.id ?? `${input.type.replace(/[^a-z0-9-]/gi, "-")}-${randomUUID().slice(0, 8)}`;
    if (!/^[a-zA-Z0-9._-]{2,64}$/.test(id)) throw new ProviderRegistryError("provider id must be 2..64 chars [a-zA-Z0-9._-]");
    if (this.providers.has(id) && this.providers.get(id)!.lifecycleState !== "deleted") throw new DuplicateProviderError(`provider id already exists: ${id}`);
    const defaults = PROVIDER_TYPE_DEFAULTS[input.type];
    const protocol = input.protocol ?? defaults.protocol;
    const endpointInput = input.endpoint ?? defaults.defaultBaseUrl ?? null;
    const policy = { allowLocalhost: input.allowLocalhost ?? defaultEndpointPolicy(input.type).allowLocalhost, allowPrivateNetwork: input.allowPrivateNetwork ?? defaultEndpointPolicy(input.type).allowPrivateNetwork, requireTls: input.requireTls ?? defaultEndpointPolicy(input.type).requireTls };
    let endpoint: string | null = null; let capabilities: ProviderCapabilityDeclaration;
    const discoverySupported = defaults.discovery !== "manual";
    capabilities = {
      modelDiscovery: discoverySupported, chatCompletions: protocol !== "custom", streaming: null, tools: null, structuredOutputs: null, vision: null,
      nativeSession: protocol === "opencode-native", localOnly: defaults.localFriendly, browserModel: protocol === "nex-multichat-local" ? null : false,
      ...(input.capabilities ?? {}),
    };
    if (endpointInput) { const v = validateProviderEndpoint(endpointInput, policy); endpoint = v.normalized; }
    if (protocol !== "custom" && protocol !== "opencode-native" && !endpoint) throw new EndpointPolicyError(`provider type ${input.type} requires an endpoint`);
    const normalizedEndpoint = endpoint;
    const credentialKey = (p: { credentialRef?: string | null; credentialEnv?: string | null }) => p.credentialRef ?? (p.credentialEnv ? `env:${p.credentialEnv}` : null);
    if (normalizedEndpoint) {
      const incomingCredential = credentialKey(input);
      // Independent accounts/keys may legitimately share the same API base URL when each has its own
      // credential reference. Missing credentials, matching credentials, or endpoint-only duplicates
      // remain rejected to preserve the original duplicate-provider safety contract.
      const dup = Array.from(this.providers.values()).find((p) => {
        if (p.lifecycleState === "deleted" || p.type !== input.type || p.endpoint !== normalizedEndpoint || p.id === id) return false;
        const existing = credentialKey(p);
        return incomingCredential === null || existing === null || existing === incomingCredential;
      });
      if (dup) throw new DuplicateProviderError(`duplicate provider detected: ${dup.id} already uses ${input.type} endpoint ${normalizedEndpoint} with a missing or identical credential reference`);
    }
    this.assertCredentialRef(input.credentialRef, id);
    this.assertNumericLimits({ budgetUsd: input.budgetUsd, maxConcurrency: input.maxConcurrency, priority: input.priority });
    const at = this.now();
    const rec: ProviderRecord = {
      id, type: input.type, name: input.name ?? `${input.type}:${id}`, protocol, endpoint, credentialRef: input.credentialRef ?? null, credentialEnv: input.credentialEnv ?? null,
      capabilities, quotaGroup: input.quotaGroup ?? null, budgetUsd: input.budgetUsd ?? null, maxConcurrency: input.maxConcurrency ?? 4, priority: input.priority ?? 0,
      enabled: input.enabled !== false, lifecycleState: input.enabled === false ? "disabled" : "active",
      allowLocalhost: policy.allowLocalhost, allowPrivateNetwork: policy.allowPrivateNetwork, requireTls: policy.requireTls,
      externalContextAllowed: input.externalContextAllowed === true, allowedDataClassifications: input.allowedDataClassifications ?? ["public", "synthetic"],
      models: [], createdAt: at, updatedAt: at, lastDiscoveryAt: null, metadata: input.metadata,
    };
    for (const m of input.models ?? []) rec.models.push(normalizeDiscoveredModel(rec, m, at));
    rec.models = Array.from(new Map(rec.models.map((m) => [m.actualModelId, m])).values());
    this.providers.set(id, rec);
    this.log(input.actor ?? "user", "provider.add", id, `added provider type=${rec.type} endpoint=${rec.endpoint ?? "(none)"}`, null, Object.keys(input));
    this.persist();
    return this.cloneProvider(rec);
  }

  updateProvider(id: string, patch: Partial<ProviderInput> & { lifecycleState?: ProviderRecord["lifecycleState"] }, actor = "user"): ProviderRecord {
    const p = this.providers.get(id); if (!p || p.lifecycleState === "deleted") throw new ProviderRegistryError("provider not found");
    // Never accept raw secrets in registry records.
    if ((patch as any).apiKey || (patch as any).secret || (patch as any).password || (patch as any).token) throw new ProviderRegistryError("raw secret fields are rejected; use credential vault (vault:<id>) or env:<NAME>");
    const nextPolicy = { allowLocalhost: patch.allowLocalhost ?? p.allowLocalhost, allowPrivateNetwork: patch.allowPrivateNetwork ?? p.allowPrivateNetwork, requireTls: patch.requireTls ?? p.requireTls };
    let nextEndpoint = p.endpoint;
    if (patch.endpoint !== undefined) {
      const ep = patch.endpoint ?? null;
      if (ep) { const v = validateProviderEndpoint(ep, nextPolicy); nextEndpoint = v.normalized; } else nextEndpoint = null;
      if (p.protocol !== "custom" && p.protocol !== "opencode-native" && !nextEndpoint) throw new EndpointPolicyError("endpoint is required for this provider protocol");
    } else if (patch.allowLocalhost !== undefined || patch.allowPrivateNetwork !== undefined || patch.requireTls !== undefined) {
      if (nextEndpoint) { const v = validateProviderEndpoint(nextEndpoint, nextPolicy); nextEndpoint = v.normalized; }
    }
    if (nextEndpoint && nextEndpoint !== p.endpoint) {
      const credentialKey = (x: { credentialRef?: string | null; credentialEnv?: string | null }) => x.credentialRef ?? (x.credentialEnv ? `env:${x.credentialEnv}` : null);
      const incoming = { credentialRef: patch.credentialRef !== undefined ? patch.credentialRef : p.credentialRef, credentialEnv: patch.credentialEnv !== undefined ? patch.credentialEnv : p.credentialEnv };
      const incomingKey = credentialKey(incoming);
      const dup = Array.from(this.providers.values()).find((x) => {
        if (x.id === id || x.lifecycleState === "deleted" || x.type !== p.type || x.endpoint !== nextEndpoint) return false;
        const existing = credentialKey(x);
        return incomingKey === null || existing === null || existing === incomingKey;
      });
      if (dup) throw new DuplicateProviderError(`duplicate provider endpoint ${nextEndpoint} already used by ${dup.id} with a missing or identical credential reference`);
    }
    if (patch.credentialRef !== undefined) this.assertCredentialRef(patch.credentialRef, id);
    this.assertNumericLimits({ budgetUsd: patch.budgetUsd, maxConcurrency: patch.maxConcurrency, priority: patch.priority });
    const changed: string[] = [];
    for (const k of ["name", "credentialRef", "credentialEnv", "quotaGroup", "budgetUsd", "maxConcurrency", "priority", "enabled", "lifecycleState", "externalContextAllowed", "allowedDataClassifications", "metadata"] as const) {
      if (patch[k] !== undefined) { (p as any)[k] = patch[k]; changed.push(k); }
    }
    if (patch.endpoint !== undefined) { p.endpoint = nextEndpoint; changed.push("endpoint"); }
    if (patch.allowLocalhost !== undefined) { p.allowLocalhost = nextPolicy.allowLocalhost; changed.push("allowLocalhost"); }
    if (patch.allowPrivateNetwork !== undefined) { p.allowPrivateNetwork = nextPolicy.allowPrivateNetwork; changed.push("allowPrivateNetwork"); }
    if (patch.requireTls !== undefined) { p.requireTls = nextPolicy.requireTls; changed.push("requireTls"); }
    if (patch.capabilities) { p.capabilities = { ...p.capabilities, ...patch.capabilities }; changed.push("capabilities"); }
    if (patch.enabled === true && p.lifecycleState === "disabled") p.lifecycleState = "active";
    if (patch.enabled === false && p.lifecycleState === "active") p.lifecycleState = "disabled";
    if (patch.lifecycleState === "deleted") { p.enabled = false; }
    p.updatedAt = this.now();
    this.log(actor, "provider.update", id, `updated fields: ${changed.join(",") || "none"}`, null, changed);
    this.persist();
    return this.cloneProvider(p);
  }

  removeProvider(id: string, opts: { hard?: boolean; actor?: string } = {}): { removed: boolean; mode: "deleted" | "tombstoned" } {
    const p = this.providers.get(id); if (!p) throw new ProviderRegistryError("provider not found");
    const actor = opts.actor ?? "user";
    if (opts.hard) { this.providers.delete(id); this.log(actor, "provider.remove.hard", id, "provider record deleted"); this.persist(); return { removed: true, mode: "deleted" }; }
    p.lifecycleState = "deleted"; p.enabled = false; p.updatedAt = this.now();
    this.log(actor, "provider.remove", id, "provider tombstoned (models not routed)"); this.persist();
    return { removed: true, mode: "tombstoned" };
  }

  upsertModels(providerId: string, rawModels: Array<Partial<RegisteredModel> & { actualModelId: string }>, actor = "discovery"): RegisteredModel[] {
    const p = this.providers.get(providerId); if (!p || p.lifecycleState === "deleted") throw new ProviderRegistryError("provider not found");
    const at = this.now();
    for (const raw of rawModels) {
      if (!raw || typeof raw.actualModelId !== "string" || !raw.actualModelId.trim()) throw new ProviderRegistryError("model requires actualModelId");
      const existingIdx = p.models.findIndex((m) => m.actualModelId === raw.actualModelId);
      const norm = normalizeDiscoveredModel(p, raw, at);
      if (existingIdx >= 0) p.models[existingIdx] = norm; else p.models.push(norm);
    }
    p.lastDiscoveryAt = at; p.updatedAt = at;
    this.log(actor, "models.upsert", providerId, `upserted ${rawModels.length} discovered models; total=${p.models.length}`);
    this.persist();
    return p.models.map((m) => ({ ...m }));
  }

  updateModel(providerId: string, modelId: string, patch: Partial<Pick<RegisteredModel, "enabled" | "displayName" | "capabilityOverrides" | "pricing" | "availability" | "quotaGroup" | "tags">> & { capabilityOverride?: Record<string, boolean | string | number | null> }, actor = "user"): RegisteredModel {
    const p = this.providers.get(providerId); if (!p || p.lifecycleState === "deleted") throw new ProviderRegistryError("provider not found");
    const idx = p.models.findIndex((m) => m.actualModelId === modelId); if (idx < 0) throw new ProviderRegistryError(`model not found: ${providerId}/${modelId}`);
    const m = p.models[idx];
    if (patch.enabled !== undefined) m.enabled = patch.enabled === true;
    if (patch.displayName !== undefined) m.displayName = String(patch.displayName);
    if (patch.availability !== undefined) m.availability = patch.availability;
    if (patch.quotaGroup !== undefined) m.quotaGroup = patch.quotaGroup;
    if (patch.pricing !== undefined) m.pricing = { ...m.pricing, ...patch.pricing };
    if (patch.tags !== undefined) m.tags = Array.from(new Set(patch.tags));
    if (patch.capabilityOverrides !== undefined || patch.capabilityOverride !== undefined) m.capabilityOverrides = { ...m.capabilityOverrides, ...(patch.capabilityOverrides ?? patch.capabilityOverride) };
    m.updatedAt = this.now(); p.updatedAt = m.updatedAt;
    this.log(actor, "model.update", providerId, `model ${modelId} updated`, modelId, Object.keys(patch));
    this.persist();
    return { ...m, pricing: { ...m.pricing }, capabilityOverrides: { ...m.capabilityOverrides } };
  }

  recordProviderHealthSnapshot(providerId: string, snapshot: { at: number; state: string; detail: string }): void {
    const p = this.providers.get(providerId); if (!p) return; p.metadata = { ...(p.metadata ?? {}), lastHealth: snapshot }; p.updatedAt = this.now(); this.persist();
  }

  /** Export configuration only; raw secret values can never be exported (records only hold references). */
  exportConfig(opts: { includeCredentialRefs?: boolean; providerIds?: string[] } = {}) {
    const includeRefs = opts.includeCredentialRefs !== false;
    const providers = this.listProviders().filter((p) => !opts.providerIds || opts.providerIds.includes(p.id)).map((p) => ({
      id: p.id, type: p.type, name: p.name, protocol: p.protocol, endpoint: p.endpoint,
      credentialRef: includeRefs ? p.credentialRef : null, credentialEnv: includeRefs ? p.credentialEnv : null,
      capabilities: p.capabilities, quotaGroup: p.quotaGroup, budgetUsd: p.budgetUsd, maxConcurrency: p.maxConcurrency, priority: p.priority, enabled: p.enabled,
      allowLocalhost: p.allowLocalhost, allowPrivateNetwork: p.allowPrivateNetwork, requireTls: p.requireTls, externalContextAllowed: p.externalContextAllowed,
      allowedDataClassifications: p.allowedDataClassifications, metadata: p.metadata,
      models: p.models.map((m) => ({ actualModelId: m.actualModelId, displayName: m.displayName, revision: m.revision, contextWindow: m.contextWindow, maxOutput: m.maxOutput, reasoning: m.reasoning, tools: m.tools, structuredOutput: m.structuredOutput, streaming: m.streaming, vision: m.vision, inputModalities: m.inputModalities, outputModalities: m.outputModalities, pricing: m.pricing, quotaGroup: m.quotaGroup, enabled: m.enabled, tags: m.tags, capabilityOverrides: m.capabilityOverrides, availability: m.availability })),
    }));
    return { schema: "v19.providerConfig.v1", exportedAt: this.now(), containsSecrets: false, note: "Only credential references (vault:<id> / env:NAME) are exported; never secret values.", providers };
  }

  /** Import JSON config; raw secret fields are rejected; env references are preserved as names only. */
  importConfig(config: any, opts: { actor?: string; merge?: boolean; skipDuplicates?: boolean } = {}): { imported: string[]; skipped: string[]; errors: Array<{ id?: string; error: string }> } {
    if (!config || typeof config !== "object" || !Array.isArray(config.providers)) throw new ProviderRegistryError("import config requires providers[]");
    const version = config.schema ?? "unknown";
    if (!["v19.providerConfig.v1", "v19.providerConfig.v0"].includes(version)) throw new ProviderRegistryError(`unsupported provider config schema: ${version}`);
    const imported: string[] = []; const skipped: string[] = []; const errors: Array<{ id?: string; error: string }> = [];
    for (const raw of config.providers) {
      try {
        for (const forbidden of ["apiKey", "secret", "password", "token", "bearer"]) if (raw && raw[forbidden] !== undefined) throw new ProviderRegistryError(`raw secret field '${forbidden}' rejected in import config; use credentialRef/env`);
        const ref = raw.credentialRef ?? (raw.credentialEnv ? `env:${raw.credentialEnv}` : null);
        const existingById = raw.id ? this.providers.get(raw.id) : undefined;
        if (existingById && existingById.lifecycleState !== "deleted" && !opts.merge) { if (opts.skipDuplicates) { skipped.push(raw.id); continue; } throw new DuplicateProviderError(`provider already exists: ${raw.id}`); }
        if (existingById && opts.merge) {
          const updated = this.updateProvider(raw.id, { name: raw.name, endpoint: raw.endpoint, credentialRef: ref, quotaGroup: raw.quotaGroup, budgetUsd: raw.budgetUsd, maxConcurrency: raw.maxConcurrency, priority: raw.priority, enabled: raw.enabled, allowLocalhost: raw.allowLocalhost, allowPrivateNetwork: raw.allowPrivateNetwork, requireTls: raw.requireTls, externalContextAllowed: raw.externalContextAllowed, allowedDataClassifications: raw.allowedDataClassifications, capabilities: raw.capabilities }, opts.actor ?? "import");
          if (Array.isArray(raw.models)) this.upsertModels(updated.id, raw.models, opts.actor ?? "import");
          imported.push(updated.id);
        } else {
          const added = this.addProvider({ ...raw, credentialRef: ref, actor: opts.actor ?? "import" });
          imported.push(added.id);
        }
      } catch (e: any) { errors.push({ id: raw?.id, error: String(e?.message ?? e) }); }
    }
    this.log(opts.actor ?? "user", "registry.import", null, `imported=${imported.length} skipped=${skipped.length} errors=${errors.length}`);
    this.persist();
    return { imported, skipped, errors };
  }

  templates(): Record<string, any> {
    const out: Record<string, any> = {};
    for (const type of PROVIDER_TYPES) {
      const d = PROVIDER_TYPE_DEFAULTS[type];
      out[type] = { type, protocol: d.protocol, endpoint: d.defaultBaseUrl ?? null, credentialRef: "env:PROVIDER_API_KEY", quotaGroup: type, maxConcurrency: d.localFriendly ? 2 : 4, priority: 0, enabled: true, allowLocalhost: d.localFriendly, allowPrivateNetwork: false, requireTls: !d.localFriendly, externalContextAllowed: false, allowedDataClassifications: ["public", "synthetic"], description: d.description, discovery: d.discovery };
    }
    return out;
  }
}
