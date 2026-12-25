/**
 * V22 WP925: Model Router local tool authority bridge for NEX browser models.
 * Browser/web models never execute tools themselves; they may only request allowlisted deterministic
 * local tools via NEX JSON tool protocol. Unknown tools, malformed args, arbitrary commands or
 * oversized inputs fail closed. Results are minimized and returned to the model; no secrets.
 */
import { performance } from "node:perf_hooks";
import { executeLocalOp, localDiffSummary, localJsonValidate, localSortUnique, localTextStats } from "../zeroLlm.ts";

export interface LocalToolDefinition { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
export const LOCAL_TOOL_DEFINITIONS: LocalToolDefinition[] = [
  { type: "function", function: { name: "get_text_stats", description: "Deterministic local text statistics (lines, chars, hash). No network or code execution.", parameters: { type: "object", properties: { text: { type: "string", description: "Text to analyze (max 50000 chars)" } }, required: ["text"], additionalProperties: false } } },
  { type: "function", function: { name: "validate_json", description: "Validate a JSON string locally; returns valid/type/keys/error.", parameters: { type: "object", properties: { text: { type: "string", description: "JSON text to validate" } }, required: ["text"], additionalProperties: false } } },
  { type: "function", function: { name: "summarize_diff", description: "Summarize a unified diff locally (files/additions/deletions).", parameters: { type: "object", properties: { text: { type: "string", description: "Unified diff text" } }, required: ["text"], additionalProperties: false } } },
  { type: "function", function: { name: "hash_text", description: "Compute local SHA-256 hash of provided text.", parameters: { type: "object", properties: { text: { type: "string", description: "Text to hash" } }, required: ["text"], additionalProperties: false } } },
  { type: "function", function: { name: "sort_unique_lines", description: "Return sorted unique non-empty lines from text.", parameters: { type: "object", properties: { text: { type: "string", description: "Text lines" } }, required: ["text"], additionalProperties: false } } },
];
const KNOWN_TOOLS = new Set(LOCAL_TOOL_DEFINITIONS.map((t) => t.function.name));
const MAX_TEXT = 50_000;

export interface ParsedToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface ToolExecutionResult { ok: boolean; tool: string; callId: string; executed: boolean; result?: unknown; error?: string; durationMs: number; truncated?: boolean }

export function parseNexToolCalls(rawToolCalls: unknown): { ok: boolean; calls: ParsedToolCall[]; error?: string } {
  if (!Array.isArray(rawToolCalls)) return { ok: false, calls: [], error: "tool_calls_must_be_array" };
  if (rawToolCalls.length > 4) return { ok: false, calls: [], error: "too_many_tool_calls" };
  const calls: ParsedToolCall[] = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc: any = rawToolCalls[i]; const fn = tc && (tc.function ?? tc); const name = typeof fn?.name === "string" ? fn.name : null;
    if (!name || !/^[A-Za-z0-9_.:-]{1,100}$/.test(name)) return { ok: false, calls: [], error: `invalid_tool_name_at_${i}` };
    let args: any = fn.arguments ?? tc.arguments ?? {};
    if (typeof args === "string") { try { args = args.trim() ? JSON.parse(args) : {}; } catch { return { ok: false, calls: [], error: `invalid_tool_arguments_json_at_${i}` }; } }
    if (!args || typeof args !== "object" || Array.isArray(args)) return { ok: false, calls: [], error: `tool_arguments_must_be_object_at_${i}` };
    calls.push({ id: typeof tc?.id === "string" && tc.id ? tc.id.slice(0, 100) : `call_${i + 1}`, name, arguments: args });
  }
  return { ok: true, calls };
}

export class LocalToolAuthority {
  private readonly allowlist: Set<string>; private readonly audit: Array<{ at: number; tool: string; callId: string; ok: boolean; executed: boolean; error?: string; durationMs: number }> = [];
  constructor(opts: { allowlist?: string[] } = {}) { this.allowlist = new Set((opts.allowlist ?? Array.from(KNOWN_TOOLS)).filter((n) => KNOWN_TOOLS.has(n))); }
  listToolDefinitions(): LocalToolDefinition[] { return LOCAL_TOOL_DEFINITIONS.filter((t) => this.allowlist.has(t.function.name)).map((t) => JSON.parse(JSON.stringify(t))); }
  auditLog() { return this.audit.map((a) => ({ ...a })); }
  execute(call: ParsedToolCall): ToolExecutionResult {
    const started = performance.now(); this.audit.push({ at: Date.now(), tool: call.name, callId: call.id, ok: false, executed: false, durationMs: 0 }); const entry = this.audit[this.audit.length - 1]!;
    const done = (r: ToolExecutionResult): ToolExecutionResult => { entry.ok = r.ok; entry.executed = r.executed; entry.error = r.error; entry.durationMs = r.durationMs; return r; };
    if (!this.allowlist.has(call.name) || !KNOWN_TOOLS.has(call.name)) return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: "tool_not_allowlisted", durationMs: Number((performance.now() - started).toFixed(3)) });
    const args = call.arguments; const keys = Object.keys(args); if (keys.length !== 1 || keys[0] !== "text") return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: "only_text_argument_allowed", durationMs: Number((performance.now() - started).toFixed(3)) });
    const text = (args as any).text; if (typeof text !== "string") return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: "text_must_be_string", durationMs: Number((performance.now() - started).toFixed(3)) });
    if (text.length > MAX_TEXT) return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: `text_too_large_max_${MAX_TEXT}`, durationMs: Number((performance.now() - started).toFixed(3)) });
    let result: unknown; let truncated = false;
    try {
      switch (call.name) {
        case "get_text_stats": result = localTextStats(text); break;
        case "validate_json": result = localJsonValidate(text); break;
        case "summarize_diff": result = localDiffSummary(text); break;
        case "hash_text": { const r = executeLocalOp("hash", { text }); result = r.ok ? r.result : { error: r.error ?? "hash_failed" }; break; }
        case "sort_unique_lines": { const lines = localSortUnique(text); result = { count: lines.length, lines: lines.slice(0, 200), truncated: lines.length > 200 }; truncated = lines.length > 200; break; }
        default: return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: "tool_not_implemented", durationMs: Number((performance.now() - started).toFixed(3)) });
      }
      return done({ ok: true, tool: call.name, callId: call.id, executed: true, result, durationMs: Number((performance.now() - started).toFixed(3)), truncated });
    } catch (e: any) { return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: String(e?.message ?? e).slice(0, 120), durationMs: Number((performance.now() - started).toFixed(3)) }); }
  }
}

export interface ToolLoopMessage { role: string; content: any; tool_calls?: any[]; tool_call_id?: string; name?: string }
export interface ToolLoopModelResponse { text?: string; toolCalls?: any[]; finishReason?: string | null; usage?: any; raw?: any }
export interface ToolLoopResult { ok: boolean; text: string; rounds: number; toolResults: ToolExecutionResult[]; finishReason: string | null; error?: string; finalRaw?: any }
/** Multi-round loop: model may request allowlisted local tools; authority executes them and returns minimized results; no arbitrary commands. */
export async function runLocalToolLoop(input: { messages: ToolLoopMessage[]; authority: LocalToolAuthority; callModel: (messages: ToolLoopMessage[], tools: LocalToolDefinition[]) => Promise<ToolLoopModelResponse>; maxRounds?: number }): Promise<ToolLoopResult> {
  const maxRounds = Math.max(1, Math.min(4, input.maxRounds ?? 2)); const tools = input.authority.listToolDefinitions(); const msgs: ToolLoopMessage[] = input.messages.map((m) => ({ ...m })); const toolResults: ToolExecutionResult[] = []; let last: ToolLoopModelResponse = {};
  for (let round = 1; round <= maxRounds; round++) {
    last = await input.callModel(msgs.map((m) => ({ ...m })), tools);
    const rawCalls = last.toolCalls ?? [];
    if (!rawCalls.length) return { ok: true, text: String(last.text ?? ""), rounds: round, toolResults, finishReason: last.finishReason ?? null, finalRaw: last.raw };
    if (round === maxRounds) return { ok: false, text: String(last.text ?? ""), rounds: round, toolResults, finishReason: last.finishReason ?? "tool_limit", error: "max_tool_rounds_reached" };
    const parsed = parseNexToolCalls(rawCalls); if (!parsed.ok) return { ok: false, text: String(last.text ?? ""), rounds: round, toolResults, finishReason: last.finishReason ?? null, error: parsed.error };
    const assistantToolCalls = parsed.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
    msgs.push({ role: "assistant", content: String(last.text ?? ""), tool_calls: assistantToolCalls });
    for (const c of parsed.calls) {
      const exec = input.authority.execute(c); toolResults.push(exec);
      const content = JSON.stringify(exec.ok ? exec.result : { error: exec.error, tool: exec.tool }).slice(0, 8000);
      msgs.push({ role: "tool", tool_call_id: c.id, name: c.name, content });
    }
  }
  return { ok: false, text: String(last.text ?? ""), rounds: maxRounds, toolResults, finishReason: last.finishReason ?? null, error: "tool_loop_exhausted" };
}
