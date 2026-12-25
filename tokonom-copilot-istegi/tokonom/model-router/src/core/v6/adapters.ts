/**
 * TV6-R-1225: server-side provider profile contract and safe chat request builder.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/adapters.mjs.
 * Never reads user headers, keys or environment variables; the host owns transport, credentials and accounting.
 * Secret header values are not stored in this module.
 */
const FIXED: Readonly<Record<string, string>> = Object.freeze({
  openrouter: "https://openrouter.ai/api/v1",
  "auto-code": "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  portkey: "https://api.portkey.ai/v1",
  vercel: "https://ai-gateway.vercel.sh/v1",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
});

const LOCAL: Readonly<Record<string, string>> = Object.freeze({
  litellm: "/v1",
  bifrost: "/openai",
  headroom: "/v1",
  routellm: "/v1",
  omniroute: "/v1",
  "9router": "/v1",
  "vllm-semantic": "/v1",
});

export const adapters: readonly string[] = Object.freeze([
  ...Object.keys(FIXED),
  ...Object.keys(LOCAL),
  "databricks",
  "cloudflare",
  "nex",
  "opencode-go",
  "opencode-zen",
]);

export interface ProviderProfile {
  adapter: string;
  model?: string;
  port?: number;
  account?: string;
  workspace?: string;
  provider?: string;
}

export interface NativeDestination {
  readonly kind: "native";
  readonly name: string;
  readonly model: string;
}

export interface ChatDestination {
  readonly kind: "chat";
  readonly name: string;
  readonly model: string;
  readonly url: string;
  readonly secretHeader: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type Destination = NativeDestination | ChatDestination;

function checkProfileString(x: unknown, re: RegExp): string {
  if (typeof x !== "string" || !re.test(x)) throw Error("invalid server profile");
  return x;
}

function modelId(x: unknown): string {
  return checkProfileString(x, /^[a-zA-Z0-9_@][a-zA-Z0-9_@./:-]{0,190}$/);
}

export function destination(p: ProviderProfile): Destination {
  const name = p.adapter;
  if (typeof name !== "string" || !adapters.includes(name)) throw Error("unsupported adapter");
  const model = name === "auto-code" ? "openrouter/auto-code" : modelId(p.model);
  if (["nex", "opencode-go", "opencode-zen"].includes(name)) {
    return Object.freeze({ kind: "native" as const, name, model });
  }
  let base = FIXED[name];
  if (Object.hasOwn(LOCAL, name)) {
    if (!Number.isInteger(p.port) || (p.port as number) < 1024 || (p.port as number) > 65535) throw Error("invalid local port");
    base = `http://127.0.0.1:${p.port as number}${LOCAL[name] as string}`;
  }
  if (name === "databricks") {
    const host = checkProfileString(p.workspace, /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:azuredatabricks\.net|databricks\.com)$/);
    base = `https://${host}/ai-gateway/openai/v1`;
  }
  if (name === "cloudflare") {
    const account = checkProfileString(p.account, /^[a-f0-9]{32}$/);
    base = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1`;
  }
  const headers: Record<string, string> =
    name === "portkey" ? { "x-portkey-provider": checkProfileString(p.provider, /^@[a-zA-Z0-9_-]{1,64}$/) } : {};
  return Object.freeze({
    kind: "chat" as const,
    name,
    model,
    url: `${base as string}/chat/completions`,
    secretHeader: name === "portkey" ? "x-portkey-api-key" : "authorization",
    headers: Object.freeze(headers),
  });
}

export interface ChatRequestOptions {
  messages?: unknown;
  tools?: unknown;
  stream?: boolean;
  max_tokens?: number;
}

export interface ChatRequestSpec {
  readonly to: ChatDestination;
  readonly method: "POST";
  readonly redirect: "error";
  readonly body: {
    model: string;
    messages: unknown[];
    stream: boolean;
    max_tokens: number;
    tools?: unknown[];
  };
}

export function chatRequest(profile: ProviderProfile, options: ChatRequestOptions): ChatRequestSpec {
  const to = destination(profile);
  const { messages, tools, stream = false, max_tokens } = options;
  if (
    to.kind !== "chat" ||
    !Array.isArray(messages) ||
    !messages.length ||
    typeof stream !== "boolean" ||
    !Number.isSafeInteger(max_tokens) ||
    (max_tokens as number) < 1 ||
    (tools !== undefined && !Array.isArray(tools))
  ) {
    throw Error("unsupported request");
  }
  return {
    to,
    method: "POST",
    redirect: "error",
    body: structuredClone({
      model: to.model,
      messages,
      stream,
      max_tokens: max_tokens as number,
      ...(Array.isArray(tools) && tools.length ? { tools } : {}),
    }),
  };
}

export interface AdviceProvider {
  provider?: unknown;
  model?: unknown;
}

export interface AllowedRoute {
  id: string;
  provider: string;
  model: string;
  enabled: boolean;
}

export function notDiamondAdvice(answer: { providers?: unknown } | null | undefined, allowed: readonly AllowedRoute[]): string | null {
  const rows = answer?.providers;
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const pick = rows[0] as AdviceProvider | null | undefined;
  const hits = allowed.filter((x) => x.provider === pick?.provider && x.model === pick?.model && x.enabled === true);
  return hits.length === 1 ? hits[0].id : null;
}
