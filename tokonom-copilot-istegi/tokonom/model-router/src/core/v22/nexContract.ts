/**
 * V22 WP916/WP920/WP921: NEX MultiChat contract model normalization and capability-aware routing.
 * Unknown metadata fields remain null/unknown (never fabricated). Browser web models are kept as
 * distinct browser_text_specialist identities; structured output is never assumed; native tools are
 * never assumed for browser models even when the JSON tool protocol is advertised.
 */
export type NexAvailability = "available" | "degraded" | "unavailable" | "unknown";
export interface NexRawModel { id: string; object?: string; owned_by?: string; provider?: string; label?: string; name?: string; browser_model?: boolean; browserModel?: boolean; status?: string; available?: boolean; availability?: string; context_window?: number | null; context_length?: number | null; max_output?: number | null; input_modalities?: string[] | null; output_modalities?: string[] | null; pricing?: { inputPerMillion?: number | null; outputPerMillion?: number | null; cacheReadPerMillion?: number | null } | null; capabilities?: Record<string, any> | null; nex?: Record<string, any> | null }
export interface NexNormalizedModel {
  modelId: string; displayName: string; provider: string | null; browserModel: boolean; availability: NexAvailability; status: string | null;
  contextWindow: number | null; maxOutput: number | null; tools: boolean | null; structuredOutput: boolean | null; streaming: boolean | null; streamingLive: boolean | null; sseReplayStreaming: boolean | null;
  vision: boolean | null; reasoning: boolean | null; toolProtocol: string | null; usageEstimated: boolean | null; roleHint: string | null;
  quota: any | null; concurrency: any | null; pricing: { inputPerMillion: number | null; outputPerMillion: number | null; cacheReadPerMillion: number | null } | null;
  capabilitiesRaw: Record<string, any> | null; nexRaw: Record<string, any> | null; labels: string[];
}
function boolOrNull(v: unknown): boolean | null { return typeof v === "boolean" ? v : null; }
export function normalizeNexRawModel(raw: NexRawModel): NexNormalizedModel {
  const caps = raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : null; const browser = raw.browser_model === true || raw.browserModel === true;
  const availRaw = String(raw.availability ?? "").toLowerCase();
  const availability: NexAvailability = raw.available === true && (availRaw === "" || availRaw === "available") ? "available" : raw.available === false ? "unavailable" : (availRaw === "available" || availRaw === "degraded" || availRaw === "unavailable" || availRaw === "unknown" ? availRaw as NexAvailability : "unknown");
  const pricing = raw.pricing && typeof raw.pricing === "object" ? { inputPerMillion: typeof raw.pricing.inputPerMillion === "number" ? raw.pricing.inputPerMillion : null, outputPerMillion: typeof raw.pricing.outputPerMillion === "number" ? raw.pricing.outputPerMillion : null, cacheReadPerMillion: typeof raw.pricing.cacheReadPerMillion === "number" ? raw.pricing.cacheReadPerMillion : null } : null;
  const structured = caps ? (boolOrNull(caps.structuredOutputs) ?? boolOrNull(caps.structured_outputs)) : null;
  const tools = caps ? (boolOrNull(caps.tools)) : null;
  return {
    modelId: String(raw.id), displayName: String(raw.name ?? raw.label ?? raw.id), provider: typeof raw.provider === "string" ? raw.provider : null, browserModel: browser,
    availability, status: typeof raw.status === "string" ? raw.status : null,
    contextWindow: typeof raw.context_window === "number" ? raw.context_window : (typeof raw.context_length === "number" ? raw.context_length : null),
    maxOutput: typeof raw.max_output === "number" ? raw.max_output : null,
    tools, structuredOutput: structured, streaming: caps ? boolOrNull(caps.streaming) : null, streamingLive: caps ? boolOrNull(caps.streaming_live) : null, sseReplayStreaming: caps ? boolOrNull(caps.sse_replay_streaming) : null,
    vision: caps ? boolOrNull(caps.vision) : null, reasoning: caps ? boolOrNull(caps.reasoning) : null, toolProtocol: caps && typeof caps.tool_protocol === "string" ? caps.tool_protocol : null,
    usageEstimated: caps ? boolOrNull(caps.usage_estimated) : boolOrNull((raw as any).usage_estimated), roleHint: raw.nex && typeof raw.nex.role_hint === "string" ? raw.nex.role_hint : null,
    quota: raw.nex?.quota ?? null, concurrency: raw.nex?.concurrency ?? null, pricing, capabilitiesRaw: caps, nexRaw: raw.nex ?? null, labels: [browser ? "browser-web-model" : "api-or-native-model", "nex-multichat"],
  };
}

export interface NexRouteRequirement { tools?: boolean; structuredOutput?: boolean; streaming?: boolean; streamingLive?: boolean; vision?: boolean; reasoning?: boolean }
export interface NexCapabilityDecision { allowed: boolean; mode: "browser_text_specialist" | "api_or_native" | "rejected"; reasons: string[]; localValidationRequired: boolean; nativeToolCallingAssumed: boolean; nativeStructuredOutputAssumed: boolean; toolProtocol: string | null; browserModel: boolean }

/** Capability-aware routing: never assume structured output or browser native tools. */
export function decideNexCapabilityRoute(model: NexNormalizedModel, required: NexRouteRequirement = {}): NexCapabilityDecision {
  const reasons: string[] = [];
  if (required.structuredOutput && model.structuredOutput !== true) reasons.push("structured_output_not_supported_by_model");
  if (required.tools && model.tools !== true) reasons.push("tools_not_advertised_by_model");
  if (required.streaming && model.streaming !== true) reasons.push("streaming_not_supported_by_model");
  if (required.streamingLive && model.streamingLive !== true) reasons.push("native_token_streaming_not_supported_sse_replay_only");
  if (required.vision && model.vision !== true) reasons.push("vision_not_supported");
  if (required.reasoning && model.reasoning !== true) reasons.push("reasoning_not_reported");
  if (model.availability === "unavailable") reasons.push("model_unavailable");
  if (reasons.length) return { allowed: false, mode: "rejected", reasons, localValidationRequired: true, nativeToolCallingAssumed: false, nativeStructuredOutputAssumed: false, toolProtocol: model.toolProtocol, browserModel: model.browserModel };
  const browser = model.browserModel;
  return {
    allowed: true, mode: browser ? "browser_text_specialist" : "api_or_native", reasons: browser ? ["browser_model_text_specialist", "tool_execution_authority_remains_local_router", model.structuredOutput === true ? "structured_output_reported" : "structured_output_not_assumed"] : ["api_or_native_identity"],
    localValidationRequired: browser || model.structuredOutput !== true, nativeToolCallingAssumed: !browser && model.tools === true, nativeStructuredOutputAssumed: model.structuredOutput === true, toolProtocol: model.toolProtocol, browserModel: browser,
  };
}

export interface NexContractAudit { contractCompatible: boolean; gaps: string[]; notes: string[]; adapterCapabilities: any }
export function auditNexAdapterContract(input: { health: any; models: NexRawModel[]; usage: any; status: any; adapterCapabilities: any; adapterStructuredOutput: boolean }): NexContractAudit {
  const gaps: string[] = []; const notes: string[] = [];
  if (!input.health || typeof input.health !== "object") gaps.push("health_missing"); else { if (!("extensionConnected" in input.health)) gaps.push("health_extensionConnected_missing"); if (!("backendAvailable" in input.health)) gaps.push("health_backendAvailable_missing"); }
  if (!Array.isArray(input.models)) gaps.push("models_not_array");
  for (const m of input.models ?? []) { if (typeof m.id !== "string") gaps.push("model_id_missing"); if (typeof m.browser_model !== "boolean" && typeof m.browserModel !== "boolean") gaps.push(`model_browser_flag_missing:${String(m.id)}`); if (!m.capabilities || typeof m.capabilities !== "object") gaps.push(`model_capabilities_missing:${String(m.id)}`); }
  if (input.adapterCapabilities?.structuredOutput === true && input.adapterStructuredOutput === false) gaps.push("adapter_capability_overclaims_structuredOutput_true_while_contract_unsupported");
  if (input.adapterCapabilities?.streaming === true) gaps.push("adapter_claims_native_streaming_but_contract_is_sse_replay_only");
  if (!input.usage || typeof input.usage !== "object") gaps.push("usage_missing"); else if (!("usage" in input.usage)) gaps.push("usage_field_missing");
  if (input.status && typeof input.status === "object") notes.push("autopilot_status_available"); else notes.push("autopilot_status_not_provided");
  return { contractCompatible: gaps.length === 0, gaps, notes, adapterCapabilities: input.adapterCapabilities };
}
