export interface ParsedSessionMessageError {
  type: string;
  message: string;
  status?: number;
}

export interface ParsedSessionTranscript {
  outcome: "succeeded" | "failed" | "interrupted" | "unknown";
  reply: string;
  assistantModel: string | null;
  error: ParsedSessionMessageError | null;
  assistantMessages: number;
  toolCalls: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n")
    .trim();
}

/**
 * Parse OpenCode session messages (GET /api/session/:id/message or session.context) into a deterministic summary.
 * Never trusts model self-claims: outcome comes from the session's idle/error records.
 */
export function parseSessionTranscript(raw: any): ParsedSessionTranscript {
  const msgs: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.data?.data) ? raw.data.data : [];
  let outcome: ParsedSessionTranscript["outcome"] = "unknown";
  let reply = "";
  let assistantModel: string | null = null;
  let error: ParsedSessionMessageError | null = null;
  let assistantMessages = 0;
  let toolCalls = 0;
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const type = m.type ?? m.role;
    if (type === "idle" || type === "session.idle" || m.outcome) {
      if (m.outcome === "succeeded" || m.outcome === "failed" || m.outcome === "interrupted") outcome = m.outcome;
    }
    if (m.error && !error) {
      const e = m.error;
      error = { type: String(e.type ?? e.code ?? "error"), message: String(e.message ?? e.data?.message ?? JSON.stringify(e)).slice(0, 400), ...(typeof e.status === "number" ? { status: e.status } : {}) };
    }
    if (type === "assistant") {
      assistantMessages++;
      const text = textOf(m.content);
      if (text) reply = text;
      if (m.model) {
        const bare = `${m.model.providerID}/${m.model.id ?? m.model.modelID ?? ""}`;
        assistantModel = m.model.variant ? `${bare}#${m.model.variant}` : bare;
      }
      const content = Array.isArray(m.content) ? m.content : [];
      toolCalls += content.filter((c: any) => c && c.type === "tool").length;
      if (m.tokens) {
        tokens.input += Number(m.tokens.input ?? 0);
        tokens.output += Number(m.tokens.output ?? 0);
        tokens.reasoning += Number(m.tokens.reasoning ?? 0);
        tokens.cacheRead += Number(m.tokens.cache?.read ?? m.tokens.cacheRead ?? 0);
        tokens.cacheWrite += Number(m.tokens.cache?.write ?? m.tokens.cacheWrite ?? 0);
      }
    }
  }
  if (outcome === "unknown" && error) outcome = "failed";
  return { outcome, reply, assistantModel, error, assistantMessages, toolCalls, tokens };
}

/** Last assistant text from a context/items array (used by worker/tool results). */
export function lastAssistantText(raw: any): string {
  return parseSessionTranscript(raw).reply;
}
