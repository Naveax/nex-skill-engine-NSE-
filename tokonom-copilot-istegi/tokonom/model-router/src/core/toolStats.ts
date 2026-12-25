export interface ToolStat {
  calls: number;
  successes: number;
  errors: number;
}

export interface ExtractedToolStats {
  stats: Record<string, ToolStat>;
  parallelBatches: number;
  totalToolCalls: number;
  notes: string[];
}

const BUILTIN_TOOL_MAP: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  write: "Write",
  patch: "Edit",
  apply_patch: "Edit",
  shell: "Bash",
  bash: "Bash",
  exec: "Bash",
  grep: "Grep",
  glob: "Glob",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  subagent: "Subagent delegation",
  task: "Subagent delegation",
  delegate_task: "Subagent delegation",
  skill: "Skill",
  todo: "Todo",
  todowrite: "Todo",
  question: "Question",
};

function add(stats: Record<string, ToolStat>, tool: string, ok: boolean, error: boolean): void {
  const s = stats[tool] ?? { calls: 0, successes: 0, errors: 0 };
  s.calls++;
  if (ok) s.successes++;
  if (error) s.errors++;
  stats[tool] = s;
}

/**
 * Extract per-tool reliability from an OpenCode session context (assistant tool calls).
 * Tool outcomes are the tool execution results (completed vs error), not the final task result.
 * Unknown tools are treated as MCP/custom tools; "Structured output" is not observable from tool
 * calls and is therefore not reported (honest n/a).
 */
export function extractToolStats(contextItems: any[]): ExtractedToolStats {
  const stats: Record<string, ToolStat> = {};
  const notes: string[] = [];
  let parallelBatches = 0;
  let totalToolCalls = 0;
  if (!Array.isArray(contextItems)) return { stats, parallelBatches, totalToolCalls, notes };
  for (const item of contextItems) {
    if (!item || item.type !== "assistant" || !Array.isArray(item.content)) continue;
    const calls = item.content.filter((c: any) => c && c.type === "tool");
    if (!calls.length) continue;
    if (calls.length > 1) {
      parallelBatches++;
      add(stats, "Parallel tool calls", calls.every((c: any) => (c.state?.status ?? c.status) === "completed"), calls.some((c: any) => {
        const st = String(c.state?.status ?? c.status ?? "");
        return st === "error" || st === "failed";
      }));
    }
    for (const c of calls) {
      totalToolCalls++;
      const rawName = String(c.name ?? "").trim();
      const lower = rawName.toLowerCase();
      const base = BUILTIN_TOOL_MAP[lower];
      const tool = base ?? (/mcp/i.test(rawName) ? "MCP" : "Other");
      const status = String(c.state?.status ?? c.status ?? "").toLowerCase();
      const ok = status === "completed";
      const error = status === "error" || status === "failed";
      if (ok || error) add(stats, tool, ok, error);
      else add(stats, tool, false, false);
    }
  }
  if (!stats["Structured output"] && !stats["structured_output"]) notes.push("Structured output reliability is not observable from tool call status; reported as n/a (not measured).");
  return { stats, parallelBatches, totalToolCalls, notes };
}

export function toolStatsSummary(stats: ExtractedToolStats): string {
  return Object.entries(stats.stats)
    .map(([tool, s]) => `${tool} ${s.successes}/${s.calls}${s.errors ? ` (${s.errors} err)` : ""}`)
    .join(", ") || "no tool calls observed";
}
