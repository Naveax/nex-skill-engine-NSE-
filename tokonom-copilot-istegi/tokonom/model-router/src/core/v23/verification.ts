/**
 * V23 WP952-WP957: task-type verification pipeline using the workspace tool authority.
 * Ordered syntax -> build/typecheck -> hidden/unit test -> diff invariant checks. Real commands only for
 * languages whose toolchain exists; missing toolchains surface as failed checks (never fabricated passes).
 */
import { createHash } from "node:crypto";
import { WorkspaceToolAuthority, type WorkspaceToolResult } from "./workspaceTools.ts";

export type VerificationLanguage = "python" | "javascript" | "typescript" | "rust" | "csharp" | "cpp";
export interface VerificationCheck { name: string; ok: boolean; command?: string; args?: string[]; exitCode?: number | null; durationMs?: number; stdout?: string; stderr?: string; error?: string }
export interface VerificationReport { language: VerificationLanguage; checks: VerificationCheck[]; allPassed: boolean; failedChecks: string[] }

export function syntaxCommands(language: VerificationLanguage, file: string): Array<{ name: string; command: string; args: string[] }> {
  switch (language) {
    case "python": return [{ name: "python_syntax", command: "python", args: ["-m", "py_compile", file] }];
    case "javascript": return [{ name: "js_syntax", command: "node", args: ["--check", file] }];
    case "typescript": return [{ name: "ts_typecheck_project", command: "node", args: ["scripts/v23-typecheck.mjs"] }];
    case "rust": return [{ name: "cargo_check", command: "cargo", args: ["check", "--offline"] }];
    default: return [];
  }
}
export function testCommands(language: VerificationLanguage, testTarget: string): Array<{ name: string; command: string; args: string[] }> {
  switch (language) {
    case "python": return [{ name: "python_tests", command: "python", args: ["-m", "unittest", testTarget] }];
    case "javascript": return [{ name: "node_tests", command: "node", args: ["--test", testTarget] }];
    case "rust": return [{ name: "cargo_tests", command: "cargo", args: ["test", "--offline"] }];
    default: return [];
  }
}

export async function runVerification(authority: WorkspaceToolAuthority, opts: { language: VerificationLanguage; sourceFile?: string; testTarget?: string; extra?: Array<{ name: string; command: string; args: string[]; cwd?: string }>; timeoutMs?: number }): Promise<VerificationReport> {
  const checks: VerificationCheck[] = [];
  const runOne = async (c: { name: string; command: string; args: string[]; cwd?: string }) => {
    try {
      const r = await authority.runCommand({ command: c.command, args: c.args, cwd: c.cwd, timeoutMs: opts.timeoutMs ?? 20000 });
      const ok = r.exitCode === 0 && !r.timedOut; const outCap = (s: string) => s.slice(0, 1200);
      checks.push({ name: c.name, ok, command: c.command, args: c.args, exitCode: r.exitCode, durationMs: r.durationMs, stdout: outCap(r.stdout), stderr: outCap(r.stderr), error: r.timedOut ? "timeout" : (ok ? undefined : "exit_nonzero") });
    } catch (e: any) { checks.push({ name: c.name, ok: false, command: c.command, args: c.args, error: String(e?.message ?? e).slice(0, 200) }); }
  };
  if (opts.sourceFile) for (const c of syntaxCommands(opts.language, opts.sourceFile)) await runOne(c);
  if (opts.testTarget) for (const c of testCommands(opts.language, opts.testTarget)) await runOne(c);
  for (const c of opts.extra ?? []) await runOne(c);
  const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
  return { language: opts.language, checks, allPassed: checks.length > 0 && failedChecks.length === 0, failedChecks };
}

/** Diff invariant verifier: expected substrings present/absent and workspace paths unchanged in scope. */
export function verifyDiffInvariants(authority: WorkspaceToolAuthority, input: { file: string; mustContain?: string[]; mustNotContain?: string[]; expectedSha256?: string }): { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }> } {
  const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
  try {
    const r = authority.readFile(input.file); const content = r.content;
    for (const s of input.mustContain ?? []) checks.push({ name: `contains:${s.slice(0, 24)}`, ok: content.includes(s) });
    for (const s of input.mustNotContain ?? []) checks.push({ name: `not_contains:${s.slice(0, 24)}`, ok: !content.includes(s) });
    if (input.expectedSha256) { checks.push({ name: "sha256", ok: createHash("sha256").update(content).digest("hex") === input.expectedSha256 }); }
    return { ok: checks.length > 0 && checks.every((c) => c.ok), checks };
  } catch (e: any) { return { ok: false, checks: [{ name: "read_file", ok: false, detail: String(e?.message ?? e).slice(0, 120) }] }; }
}

export async function executeToolPlan(authority: WorkspaceToolAuthority, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): Promise<WorkspaceToolResult[]> {
  const out: WorkspaceToolResult[] = []; for (const c of calls) out.push(await authority.executeTool(c)); return out;
}
