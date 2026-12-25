/** tokonom.usage.v2 contract validator + builder (anonymous per-attempt cost events; null = not measured). */
export const USAGE_V2_SCHEMA = "tokonom.usage.v2" as const;
export type UsageOriginV2 = "router" | "nex" | "opencode-direct" | "plugin" | "cli" | "subagent" | "child" | "retry" | "fallback-router" | "fallback-nex" | "unknown";
export type UsageOutcomeV2 = "reserved" | "sent" | "settled" | "released" | "uncertain" | "not_run" | "blocked" | "failed" | "succeeded";
export type UsageBillingSourceV2 = "provider_invoice" | "provider_usage" | "subscription_allowance" | "local_cost_field" | "router_upper_bound" | "simulated_fixture" | "unknown";
export interface TokonomUsageEventV2 {
  schema: "tokonom.usage.v2"; event_id: string; trace_id: string; task_id: string; attempt_id: string;
  origin: UsageOriginV2; requested: string; served: string | null; level: string | null; work_class: string;
  source_digest: string | null; price_version: string | null;
  input_uncached: number | null; cache_read: number | null; cache_write: number | null; output: number | null; reasoning: number | null;
  reasoning_in_output: boolean | null; allowance_delta: number | null;
  reserved_nano_usd: number; charged_nano_usd: number | null; billing_source: UsageBillingSourceV2;
  latency_ms: number | null; queue_ms: number | null; outcome: UsageOutcomeV2; verified: boolean;
  verified_success?: boolean | null; failure_reason?: string | null; next_eligible_at?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}
const REQUIRED = ["schema","event_id","trace_id","task_id","attempt_id","origin","requested","served","level","work_class","source_digest","price_version","input_uncached","cache_read","cache_write","output","reasoning","reasoning_in_output","allowance_delta","reserved_nano_usd","charged_nano_usd","billing_source","latency_ms","queue_ms","outcome","verified"] as const;
const ALLOWED = new Set<string>([...REQUIRED,"verified_success","failure_reason","next_eligible_at","metadata"]);
const ORIGINS = new Set(["router","nex","opencode-direct","plugin","cli","subagent","child","retry","fallback-router","fallback-nex","unknown"]);
const OUTCOMES = new Set(["reserved","sent","settled","released","uncertain","not_run","blocked","failed","succeeded"]);
const SOURCES = new Set(["provider_invoice","provider_usage","subscription_allowance","local_cost_field","router_upper_bound","simulated_fixture","unknown"]);
const TOKEN_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;
const FORBIDDEN_KEYS = /^(content|prompt|messages|text|cookie|token|secret|api_key|authorization|email|account|user|password|raw|body)$/i;
export function validateUsageEventV2(obj: any): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, errors: ["not_object"] };
  for (const k of REQUIRED) if (!(k in obj)) errors.push(`missing:${k}`);
  for (const k of Object.keys(obj)) { if (!ALLOWED.has(k)) errors.push(`forbidden_extra:${k}`); if (FORBIDDEN_KEYS.test(k)) errors.push(`forbidden_sensitive_key:${k}`); }
  if (obj.schema !== USAGE_V2_SCHEMA) errors.push("schema_mismatch");
  for (const k of ["event_id","trace_id","task_id","attempt_id"] as const) if (typeof obj[k] !== "string" || !TOKEN_RE.test(obj[k])) errors.push(`invalid_id:${k}`);
  for (const k of ["origin","requested","served","level","work_class","source_digest","price_version"] as const) { const v = obj[k]; if (v !== null && typeof v !== "string") errors.push(`invalid_string:${k}`); }
  if (typeof obj.requested === "string" && obj.requested.length > 160) errors.push("requested_too_long");
  if (typeof obj.work_class === "string" && obj.work_class.length > 80) errors.push("work_class_too_long");
  if (!ORIGINS.has(obj.origin)) errors.push("invalid_origin");
  for (const k of ["input_uncached","cache_read","cache_write","output","reasoning","allowance_delta"] as const) if (obj[k] !== null && !(Number.isInteger(obj[k]) && obj[k] >= 0)) errors.push(`invalid_count:${k}`);
  if (!(Number.isInteger(obj.reserved_nano_usd) && obj.reserved_nano_usd >= 0)) errors.push("invalid_reserved_nano_usd");
  if (obj.charged_nano_usd !== null && !(Number.isInteger(obj.charged_nano_usd) && obj.charged_nano_usd >= 0)) errors.push("invalid_charged_nano_usd");
  if (typeof obj.reasoning_in_output !== "boolean" && obj.reasoning_in_output !== null) errors.push("invalid_reasoning_in_output");
  for (const k of ["latency_ms","queue_ms"] as const) if (obj[k] !== null && !(Number.isInteger(obj[k]) && obj[k] >= 0)) errors.push(`invalid_integer:${k}`);
  if (!SOURCES.has(obj.billing_source)) errors.push("invalid_billing_source");
  if (!OUTCOMES.has(obj.outcome)) errors.push("invalid_outcome");
  if (typeof obj.verified !== "boolean") errors.push("invalid_verified");
  if (obj.metadata !== undefined) { if (!obj.metadata || typeof obj.metadata !== "object" || Array.isArray(obj.metadata)) errors.push("invalid_metadata"); else for (const [k,v] of Object.entries(obj.metadata)) { if (FORBIDDEN_KEYS.test(k)) errors.push(`forbidden_metadata_key:${k}`); if (!["string","number","boolean"].includes(typeof v) && v !== null) errors.push(`invalid_metadata_value:${k}`); } }
  return { ok: errors.length === 0, errors };
}
export function buildUsageEventV2(input: Partial<TokonomUsageEventV2> & Pick<TokonomUsageEventV2,"event_id"|"trace_id"|"task_id"|"attempt_id"|"origin"|"requested"|"work_class">): TokonomUsageEventV2 {
  return {
    schema: USAGE_V2_SCHEMA, served: null, level: null, source_digest: null, price_version: null,
    input_uncached: null, cache_read: null, cache_write: null, output: null, reasoning: null, reasoning_in_output: null, allowance_delta: null,
    reserved_nano_usd: 0, charged_nano_usd: null, billing_source: "unknown", latency_ms: null, queue_ms: null, outcome: "not_run", verified: false,
    ...input,
  };
}
export function buildUsageEventFromLedgerRow(row: any, input: { eventId: string; requested: string; served?: string | null; level?: string | null; workClass?: string; sourceDigest?: string | null; outcome?: UsageOutcomeV2; verified?: boolean; latencyMs?: number | null; queueMs?: number | null }): TokonomUsageEventV2 {
  const outcome: UsageOutcomeV2 = input.outcome ?? (row.state === "settled" ? "settled" : row.state === "uncertain" ? "uncertain" : row.state === "released" ? "released" : row.state === "sent" ? "sent" : "reserved");
  return buildUsageEventV2({
    event_id: input.eventId, trace_id: row.traceId ?? row.reservationId, task_id: row.taskId ?? "unknown", attempt_id: row.attemptId,
    origin: "router", requested: input.requested, served: input.served ?? null, level: input.level ?? null, work_class: input.workClass ?? "unknown",
    source_digest: input.sourceDigest ?? null, price_version: row.priceVersion ?? null,
    reserved_nano_usd: row.reservedNanoUsd, charged_nano_usd: row.chargedNanoUsd, billing_source: row.billingSource === "router_upper_bound" ? "router_upper_bound" : (row.isFree ? "subscription_allowance" : "unknown"),
    latency_ms: input.latencyMs ?? null, queue_ms: input.queueMs ?? null, outcome, verified: input.verified === true,
  });
}