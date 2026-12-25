/**
 * TV6-R-1225: profile schema and local fake-HTTP verification gate.
 * A profile stays closed unless model authorization and an exact finite price ceiling are verified
 * by server-owned fields (never request headers, user input or model-declared prices).
 */
import { chatRequest, destination, type ChatDestination, type ProviderProfile } from "./adapters.ts";
import { price } from "./economics.ts";

export interface ProfileGateProfile extends ProviderProfile {
  expectedModel: string;
  maxInputNanoPerMillion: number;
  maxOutputNanoPerMillion: number;
  ceilingNanoUsd: number;
  authVerified: boolean;
  priceVerified: boolean;
  allowTools?: boolean;
  timeoutMs?: number;
  maxTokens?: number;
}

export interface ProfileGateReport {
  schema: "tv6.profileGate.v1";
  open: boolean;
  reasons: string[];
  checks: Record<string, boolean>;
  httpProbes: number;
  contentStored: false;
}

export interface ProfileMessage {
  role?: string;
  content?: unknown;
  tool_calls?: ReadonlyArray<{ id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } | null }>;
  tool_call_id?: unknown;
}

export function validateProfileSchema(profile: ProfileGateProfile): ProfileGateReport {
  const reasons: string[] = [];
  const checks: Record<string, boolean> = {};
  let dest: ChatDestination | null = null;
  try {
    const raw = destination(profile);
    checks.destination = raw.kind === "chat";
    if (raw.kind !== "chat") reasons.push("NATIVE_PROFILE_REQUIRES_HOST_DELEGATION");
    else dest = raw;
  } catch {
    checks.destination = false;
    reasons.push("PROFILE_DESTINATION_INVALID");
  }
  const authOk = profile.authVerified === true && typeof profile.expectedModel === "string" && profile.expectedModel.length > 0 && profile.expectedModel.length <= 191 && dest !== null;
  checks.modelAuthorization = authOk;
  if (profile.authVerified !== true) reasons.push("MODEL_AUTH_UNVERIFIED");
  if (typeof profile.expectedModel !== "string" || !profile.expectedModel.trim()) reasons.push("MODEL_AUTH_UNVERIFIED");
  const ratesOk = [profile.maxInputNanoPerMillion, profile.maxOutputNanoPerMillion, profile.ceilingNanoUsd].every(
    (x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0,
  );
  const priceOk = profile.priceVerified === true && ratesOk;
  checks.priceCeiling = priceOk;
  if (profile.priceVerified !== true || !ratesOk) reasons.push("PRICE_CEILING_UNVERIFIED");
  const timeoutOk = profile.timeoutMs === undefined || (Number.isInteger(profile.timeoutMs) && profile.timeoutMs > 0 && profile.timeoutMs <= 120000);
  checks.timeout = timeoutOk;
  if (!timeoutOk) reasons.push("INVALID_TIMEOUT_BOUND");
  const maxTokensOk = profile.maxTokens === undefined || (Number.isSafeInteger(profile.maxTokens) && profile.maxTokens >= 1);
  checks.maxTokens = maxTokensOk;
  if (!profile.maxTokens || !maxTokensOk) reasons.push("MAX_TOKENS_UNVERIFIED");
  const unique = [...new Set(reasons)];
  return {
    schema: "tv6.profileGate.v1",
    open: unique.length === 0 && dest !== null,
    reasons: unique,
    checks,
    httpProbes: 0,
    contentStored: false,
  };
}

export interface ToolOrderResult {
  ok: boolean;
  errors: string[];
}

export function validateOutgoingToolOrder(messages: readonly ProfileMessage[]): ToolOrderResult {
  const errors: string[] = [];
  const pending = new Set<string>();
  let inToolSpan = false;
  let seenAssistantCalls = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as ProfileMessage;
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      if (pending.size > 0) errors.push(`UNANSWERED_TOOL_CALLS_BEFORE_NEW_ASSISTANT:${i}`);
      pending.clear();
      const local = new Set<string>();
      for (const tc of message.tool_calls) {
        const tcId = tc?.id;
        if (typeof tcId !== "string" || !tcId.length) {
          errors.push(`TOOL_CALL_ID_MISSING:${i}`);
          continue;
        }
        if (local.has(tcId)) errors.push(`DUPLICATE_TOOL_CALL_ID:${i}:${tcId}`);
        local.add(tcId);
        pending.add(tcId);
      }
      inToolSpan = true;
      seenAssistantCalls += 1;
    } else if (message.role === "tool") {
      if (!inToolSpan) errors.push(`TOOL_MESSAGE_WITHOUT_PRECEDING_ASSISTANT_CALLS:${i}`);
      const id = message.tool_call_id;
      if (typeof id !== "string" || !id.length || !pending.has(id)) errors.push(`UNKNOWN_OR_DUPLICATE_TOOL_CALL_ID:${i}`);
      else pending.delete(id);
    } else {
      if (pending.size > 0) errors.push(`UNANSWERED_TOOL_CALLS_BEFORE_ROLE:${i}`);
      pending.clear();
      inToolSpan = false;
    }
  }
  if (pending.size > 0) errors.push("UNANSWERED_TOOL_CALLS_AT_END");
  if (seenAssistantCalls === 0 && messages.some((m) => m.role === "tool")) errors.push("TOOL_MESSAGE_WITHOUT_ANY_ASSISTANT_CALL");
  return { ok: errors.length === 0, errors };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface UsageTokens {
  input: number;
  output: number;
}

function readUsage(value: unknown): UsageTokens | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  return nonNegInt(input) && nonNegInt(output) ? { input, output } : null;
}

function priceWithinCeiling(profile: ProfileGateProfile, usage: UsageTokens): boolean {
  const cost = price(
    { input: usage.input, read: 0, write: 0, output: usage.output },
    { input: profile.maxInputNanoPerMillion, read: 0, write: 0, output: profile.maxOutputNanoPerMillion },
  );
  return cost !== null && cost <= profile.ceilingNanoUsd;
}

export interface ChatPayloadInspection {
  ok: boolean;
  reasons: string[];
  checks: Record<string, boolean>;
}

export function inspectChatPayload(profile: ProfileGateProfile, payload: unknown): ChatPayloadInspection {
  const reasons: string[] = [];
  const checks: Record<string, boolean> = {};
  const obj = asRecord(payload);
  const modelOk = obj !== null && typeof obj.model === "string" && obj.model.length > 0;
  checks.modelMetadata = modelOk;
  if (!modelOk) reasons.push("MISSING_MODEL_METADATA");
  else if (obj?.model !== profile.expectedModel) reasons.push("MODEL_AUTHORIZATION_MISMATCH");
  const choices = obj && Array.isArray(obj.choices) ? obj.choices : null;
  const choice = choices && choices.length ? asRecord(choices[0]) : null;
  const message = choice ? asRecord(choice.message) : null;
  const hasToolCalls = Array.isArray(message?.tool_calls) && (message?.tool_calls as unknown[]).length > 0;
  const contentOk = message !== null && (typeof message.content === "string" || hasToolCalls);
  checks.choiceShape = choice !== null && message !== null && contentOk;
  if (!checks.choiceShape) reasons.push("MISSING_OR_INVALID_CHOICE");
  let toolOk = true;
  if (hasToolCalls) {
    if (profile.allowTools !== true) {
      toolOk = false;
      reasons.push("TOOL_NOT_ALLOWED");
    }
    const ids = new Set<string>();
    for (const raw of message?.tool_calls as unknown[]) {
      const tc = asRecord(raw);
      const fn = tc ? asRecord(tc.function) : null;
      const tcId = tc?.id;
      const name = fn?.name;
      const args = fn?.arguments;
      if (typeof tcId !== "string" || !tcId.length || ids.has(tcId) || tc?.type !== "function" || typeof name !== "string" || !name.length || typeof args !== "string") {
        toolOk = false;
        reasons.push("TOOL_IDENTITY_INVALID");
        break;
      }
      ids.add(tcId);
    }
  }
  checks.toolIdentity = toolOk;
  const usage = readUsage(obj?.usage);
  checks.usageMetadata = usage !== null;
  if (!usage) reasons.push("UNKNOWN_FEE_METADATA");
  else {
    checks.feeWithinCeiling = priceWithinCeiling(profile, usage);
    if (!checks.feeWithinCeiling) reasons.push("PRICE_CEILING_EXCEEDED");
  }
  const unique = [...new Set(reasons)];
  return { ok: unique.length === 0, reasons: unique, checks };
}

export interface StreamInspection {
  ok: boolean;
  reasons: string[];
  checks: Record<string, boolean>;
  sawDone: boolean;
}

export function inspectStreamText(profile: ProfileGateProfile, text: string): StreamInspection {
  const reasons: string[] = [];
  const checks: Record<string, boolean> = {};
  let sawDone = false;
  let sawContent = false;
  let finishReason: string | null = null;
  let modelOk = false;
  let usage: UsageTokens | null = null;
  let invalidJson = false;
  const toolById = new Map<number, { id: string; name: string; arguments: string }>();
  const seenToolIds = new Set<string>();
  let toolInvalid = false;
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === "[DONE]") {
        sawDone = true;
        continue;
      }
      let chunk: Record<string, unknown> | null;
      try {
        chunk = asRecord(JSON.parse(data));
      } catch {
        invalidJson = true;
        continue;
      }
      if (!chunk) continue;
      if (typeof chunk.model === "string" && chunk.model === profile.expectedModel) modelOk = true;
      if (chunk.usage) usage = readUsage(chunk.usage) ?? usage;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const rawChoice of choices) {
        const choice = asRecord(rawChoice);
        if (!choice) continue;
        if (typeof choice.finish_reason === "string" && choice.finish_reason.length) finishReason = choice.finish_reason;
        const delta = asRecord(choice.delta);
        if (!delta) continue;
        if (typeof delta.content === "string" && delta.content.length) sawContent = true;
        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            const tc = asRecord(rawTc);
            const index = typeof tc?.index === "number" && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : -1;
            const fn = tc ? asRecord(tc.function) : null;
            const tcId = typeof tc?.id === "string" && tc.id.length ? tc.id : null;
            const name = typeof fn?.name === "string" && fn.name.length ? fn.name : null;
            const argsPart = typeof fn?.arguments === "string" ? fn.arguments : "";
            if (index < 0) {
              toolInvalid = true;
              continue;
            }
            const current = toolById.get(index) ?? { id: "", name: "", arguments: "" };
            if (tcId) {
              if (seenToolIds.has(tcId) && current.id !== tcId) toolInvalid = true;
              seenToolIds.add(tcId);
              current.id = tcId;
            }
            if (name) current.name = name;
            current.arguments += argsPart;
            toolById.set(index, current);
            sawContent = sawContent || Boolean(tcId || name || argsPart);
          }
        }
      }
    }
  }
  for (const tc of toolById.values()) if (!tc.id || !tc.name || !tc.arguments) toolInvalid = true;
  checks.streamJson = !invalidJson;
  if (invalidJson) reasons.push("STREAM_SCHEMA_INVALID");
  checks.streamModelMetadata = modelOk;
  if (!modelOk) reasons.push("MISSING_MODEL_METADATA");
  checks.streamContent = sawContent;
  if (!sawContent) reasons.push("EMPTY_STREAM");
  checks.streamCompletion = sawDone || finishReason !== null;
  if (!sawDone && finishReason === null) reasons.push("PARTIAL_ACK_UNCERTAIN");
  checks.toolIdentity = !toolInvalid;
  if (toolInvalid) reasons.push("TOOL_IDENTITY_INVALID");
  checks.streamUsage = usage !== null;
  if (!usage) reasons.push("UNKNOWN_FEE_METADATA");
  else {
    checks.feeWithinCeiling = priceWithinCeiling(profile, usage);
    if (!checks.feeWithinCeiling) reasons.push("PRICE_CEILING_EXCEEDED");
  }
  const unique = [...new Set(reasons)];
  return { ok: unique.length === 0, reasons: unique, checks, sawDone };
}

export interface VerifyProfileHttpOptions {
  fetchImpl?: typeof fetch;
  messages?: readonly ProfileMessage[];
  /** Test-only transport override; defaults to local profile destination URL. */
  timeoutMs?: number;
}

export interface ProfileHttpGateReport extends ProfileGateReport {
  checks: Record<string, boolean>;
  reasons: string[];
}

export async function verifyProfileHttp(profile: ProfileGateProfile, opts: VerifyProfileHttpOptions = {}): Promise<ProfileHttpGateReport> {
  const schema = validateProfileSchema(profile);
  const reasons = [...schema.reasons];
  const checks: Record<string, boolean> = { ...schema.checks };
  let probes = 0;
  if (!schema.open) return { ...schema, checks, reasons: [...new Set(reasons)], httpProbes: probes };
  const messages: readonly ProfileMessage[] = opts.messages ?? [{ role: "user", content: "synthetic profile check" }];
  const order = validateOutgoingToolOrder(messages);
  checks.toolMessageOrder = order.ok;
  if (!order.ok) reasons.push("TOOL_MESSAGE_ORDER_INVALID");
  if (!order.ok) return { ...schema, open: false, checks, reasons: [...new Set(reasons)], httpProbes: probes };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? profile.timeoutMs ?? 2500;
  const maxTokens = profile.maxTokens as number;
  let dest: ChatDestination;
  try {
    const spec = chatRequest(profile, { messages, stream: false, max_tokens: maxTokens, ...(profile.allowTools === true ? { tools: [{ type: "function", function: { name: "read_file", description: "synthetic read-only probe", parameters: { type: "object" } } }] } : {}) });
    dest = spec.to;
  } catch {
    reasons.push("PROFILE_DESTINATION_INVALID");
    return { ...schema, open: false, checks, reasons: [...new Set(reasons)], httpProbes: probes };
  }
  const headersFor = (spec: ReturnType<typeof chatRequest>): Record<string, string> => ({
    "Content-Type": "application/json",
    Accept: spec.body.stream ? "text/event-stream" : "application/json",
    ...spec.to.headers,
    [spec.to.secretHeader]: "profile-probe-test-only",
  });
  const timeoutError = (error: unknown): boolean => {
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "";
    return name === "TimeoutError" || name === "AbortError";
  };
  // 1) Non-stream probe: model metadata, choice/tool identity, usage, exact fee ceiling.
  try {
    const spec = chatRequest(profile, { messages, stream: false, max_tokens: maxTokens, ...(profile.allowTools === true ? { tools: [{ type: "function", function: { name: "read_file", description: "synthetic read-only probe", parameters: { type: "object" } } }] } : {}) });
    probes += 1;
    const res = await fetchImpl(dest.url, {
      method: "POST",
      headers: headersFor(spec),
      body: JSON.stringify(spec.body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    checks.httpStatus = res.ok;
    if (!res.ok) reasons.push("PROFILE_HTTP_STATUS");
    else {
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      const inspected = inspectChatPayload(profile, payload);
      Object.assign(checks, inspected.checks);
      reasons.push(...inspected.reasons);
    }
  } catch (error) {
    checks.timeout = timeoutError(error) ? false : checks.timeout ?? true;
    reasons.push(timeoutError(error) ? "PROFILE_TIMEOUT" : "PROFILE_HTTP_ERROR");
  }
  // 2) Stream probe: SSE chunks, finish/[DONE] completion, partial ACK detection, tool identity, usage/fee.
  try {
    const spec = chatRequest(profile, {
      messages: [{ role: "user", content: "synthetic stream probe" }],
      stream: true,
      max_tokens: maxTokens,
      ...(profile.allowTools === true ? { tools: [{ type: "function", function: { name: "read_file", description: "synthetic read-only probe", parameters: { type: "object" } } }] } : {}),
    });
    probes += 1;
    const res = await fetchImpl(dest.url, {
      method: "POST",
      headers: headersFor(spec),
      body: JSON.stringify(spec.body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    checks.streamHttpStatus = res.ok;
    checks.streamContentType = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    if (!res.ok) reasons.push("PROFILE_STREAM_HTTP_STATUS");
    else if (!checks.streamContentType) reasons.push("STREAM_NOT_SUPPORTED_BY_PROFILE");
    else {
      const text = await res.text();
      const inspected = inspectStreamText(profile, text);
      Object.assign(checks, inspected.checks);
      reasons.push(...inspected.reasons);
    }
  } catch (error) {
    if (timeoutError(error)) checks.timeout = false;
    reasons.push(timeoutError(error) ? "PROFILE_TIMEOUT" : "PROFILE_STREAM_HTTP_ERROR");
  }
  const unique = [...new Set(reasons)];
  return {
    schema: "tv6.profileGate.v1",
    open: unique.length === 0,
    reasons: unique,
    checks,
    httpProbes: probes,
    contentStored: false,
  };
}
