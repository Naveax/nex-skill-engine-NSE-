/**
 * TV5-R-1225 E57/E58: pre-execution command parse (installed PowerShell parser, no command execution)
 * and environment/permission/device preflight. Parse success is never execution authority.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

export interface CommandPreflightResult {
  ok: boolean; code: string; shellType: string; parser: string; executionPerformed: false; providerCalls: 0; modelTurns: 0;
  requiresExecutionAuthorization: true; commandDeniedIsTaskSuccess: false; diagnosticsReturned: number; firstError: { message: string; errorId?: string; line?: number; column?: number } | null;
  diagnostics: Array<{ message: string; errorId?: string; line?: number; column?: number }>; note: string;
}
const PS_PARSE_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$src=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TV5_COMMAND_B64))",
  "$tokens=$null; $errors=$null",
  "[System.Management.Automation.Language.Parser]::ParseInput($src,[ref]$tokens,[ref]$errors) | Out-Null",
  "$out=[ordered]@{ok=($errors.Count -eq 0); errors=@($errors | ForEach-Object { [ordered]@{message=(([string]$_.Message) -replace '[\\x00-\\x1F\\x7F]+',' '); errorId=[string]$_.ErrorId; line=[int]$_.Extent.StartLineNumber; column=[int]$_.Extent.StartColumnNumber} })}",
  "$out | ConvertTo-Json -Compress -Depth 5",
].join("; ");

export function preflightPowerShellCommand(command: string, opts: { shellType?: string; timeoutMs?: number } = {}): CommandPreflightResult {
  const shellType = String(opts.shellType ?? "powershell").toLowerCase();
  const base = { shellType, parser: "System.Management.Automation.Language.Parser.ParseInput", executionPerformed: false as const, providerCalls: 0 as const, modelTurns: 0 as const, requiresExecutionAuthorization: true as const, commandDeniedIsTaskSuccess: false as const, diagnosticsReturned: 0 };
  if (shellType !== "powershell" && shellType !== "pwsh") return { ...base, ok: false, code: "SHELL_TYPE_MISMATCH", firstError: { message: `command was authored for ${shellType}, PowerShell parser refuses mismatch` }, diagnostics: [], note: "parse not attempted; no execution" };
  if (typeof command !== "string") return { ...base, ok: false, code: "COMMAND_NOT_STRING", firstError: { message: "command must be a string" }, diagnostics: [], note: "no execution" };
  const exe = process.platform === "win32" ? (process.env.TV5_POWERSHELL_EXE || "pwsh") : "pwsh";
  const encoded = Buffer.from(command, "utf8").toString("base64");
  const env = { ...process.env, TV5_COMMAND_B64: encoded };
  const res = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", PS_PARSE_SCRIPT], { env, encoding: "utf8", timeout: Math.max(500, Number(opts.timeoutMs ?? 15000)), windowsHide: true });
  if (res.error) {
    return { ...base, ok: false, code: "PARSER_UNAVAILABLE", firstError: { message: String((res.error as any).message ?? res.error).slice(0, 200) }, diagnostics: [], note: "installed PowerShell parser unavailable; fail closed, no execution" };
  }
  if (res.status !== 0) {
    return { ...base, ok: false, code: "PARSER_PROCESS_ERROR", firstError: { message: (res.stderr || res.stdout || `parser exit ${res.status}`).trim().slice(0, 240) }, diagnostics: [], note: "parser process error; no execution" };
  }
  let parsed: any;
  try { parsed = JSON.parse(String(res.stdout || "").trim()); } catch { return { ...base, ok: false, code: "PARSER_OUTPUT_INVALID", firstError: { message: String(res.stdout).slice(0, 200) }, diagnostics: [], note: "parser output unreadable; no execution" }; }
  const rawErrors = Array.isArray(parsed.errors) ? parsed.errors : parsed.errors ? [parsed.errors] : [];
  const diagnostics = rawErrors.map((e: any) => ({ message: String(e?.message ?? e).slice(0, 240), errorId: e?.errorId ? String(e.errorId) : undefined, line: Number.isFinite(Number(e?.line)) ? Number(e.line) : undefined, column: Number.isFinite(Number(e?.column)) ? Number(e.column) : undefined }));
  if (!parsed.ok || diagnostics.length > 0) {
    return { ...base, ok: false, code: "SHELL_PARSE_ERROR", firstError: diagnostics[0] ?? { message: "parse failed" }, diagnostics, diagnosticsReturned: diagnostics.length > 0 ? 1 : 0, note: "first diagnostic returned; no execution, no model turn; command rejection is not task success" };
  }
  return { ...base, ok: true, code: "SHELL_PARSE_OK", firstError: null, diagnostics: [], diagnosticsReturned: 0, note: "syntax parsed only; this is not execution permission or authorization" };
}

export interface EnvPreflightInput {
  workspaceRoot: string; taskRoot: string; cwd: string;
  requiredPermissions: string[]; grantedPermissions: string[]; grantEpoch: number; cachedGrantEpoch?: number | null;
  deviceId?: string | null; taskDeviceId?: string | null; tabId?: string | null; taskTabId?: string | null;
  pageRevision?: number | null; expectedRevision?: number | null;
  requiredTools: string[]; installedTools: string[]; requiredVersion?: string | null; installedVersion?: string | null;
  manifestDigest?: string | null; expectedManifestDigest?: string | null;
}
export function preflightEnvironment(input: EnvPreflightInput): any {
  const reasons: string[] = [];
  const resolveRoot = (p: unknown) => { try { return resolve(String(p ?? "")); } catch { return ""; } };
  const ws = resolveRoot(input.workspaceRoot), task = resolveRoot(input.taskRoot), cwd = resolveRoot(input.cwd || input.workspaceRoot);
  const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  if (!ws || !task || !cwd) reasons.push("MISSING_ROOT_OR_CWD");
  else { if (!within(task, ws)) reasons.push("TASK_ROOT_OUTSIDE_WORKSPACE"); if (!within(cwd, ws)) reasons.push("CWD_OUTSIDE_WORKSPACE"); }
  const required = Array.from(new Set((input.requiredPermissions ?? []).map(String)));
  const granted = new Set((input.grantedPermissions ?? []).map(String));
  const missingPermissions = required.filter((p) => !granted.has(p));
  if (missingPermissions.length) reasons.push(`PERMISSION_DENIED:${missingPermissions.join(",")}`);
  if (typeof input.grantEpoch !== "number" || !Number.isFinite(input.grantEpoch) || input.grantEpoch <= 0) reasons.push("INVALID_GRANT_EPOCH");
  if (input.cachedGrantEpoch !== undefined && input.cachedGrantEpoch !== null && input.grantEpoch < Number(input.cachedGrantEpoch)) reasons.push("GRANT_EPOCH_REGRESSED");
  if (!input.deviceId || !input.taskDeviceId || String(input.deviceId) !== String(input.taskDeviceId)) reasons.push("DEVICE_MISMATCH");
  if (!input.tabId || !input.taskTabId || String(input.tabId) !== String(input.taskTabId)) reasons.push("TAB_CHANGED");
  if (!Number.isFinite(Number(input.pageRevision)) || !Number.isFinite(Number(input.expectedRevision)) || Number(input.pageRevision) !== Number(input.expectedRevision)) reasons.push("PAGE_REVISION_STALE");
  const installed = new Set((input.installedTools ?? []).map(String));
  const missingTools = Array.from(new Set((input.requiredTools ?? []).map(String))).filter((t) => !installed.has(t));
  if (missingTools.length) reasons.push(`TOOL_MISSING:${missingTools.join(",")}`);
  if (input.requiredVersion && input.installedVersion !== input.requiredVersion) reasons.push("TOOL_VERSION_MISMATCH");
  if (input.expectedManifestDigest && input.manifestDigest !== input.expectedManifestDigest) reasons.push("MANIFEST_MISMATCH");
  return {
    schema: "tv5.envPreflight.v1", allow: reasons.length === 0, code: reasons.length ? reasons[0] : "ENV_PREFLIGHT_OK", reasons,
    providerCalls: 0, paidHealthProbe: false, sideEffects: 0, autoInstallPerformed: false, permissionBypassed: false,
    readOnlyHealthCheck: true, note: "local preflight only; no automatic dependency install, no permission bypass, no provider call",
  };
}
