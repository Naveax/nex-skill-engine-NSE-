/**
 * V23 WP942-WP950/WP958/WP1150-WP1153: workspace tool authority with real read/write/patch/terminal tools.
 * - All paths are relative to an explicit workspace root; traversal, absolute paths, symlink escapes and
 *   secret-named files are rejected. Outputs redact high-confidence secret patterns.
 * - Write/patch operations are transactional with in-memory checkpoints and rollback.
 * - Terminal execution uses argv allowlists (no shell), cwd confinement, timeout, output caps, process-tree
 *   kill on timeout, and a filtered environment. This is NOT a full OS filesystem/network sandbox; OS-level
 *   isolation status is reported separately (see probeOsSandbox) and never claimed as enforced.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { parseNexToolCalls } from "../v22/toolAuthority.ts";

export interface WorkspaceAuthorityOptions {
  root: string;
  allowWrite?: boolean;
  allowExecute?: boolean;
  maxFileBytes?: number;
  maxOutputBytes?: number;
  commandAllowlist?: string[];
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  now?: () => number;
}
export interface WorkspaceToolDefinition { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface WorkspaceToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface WorkspaceToolResult {
  ok: boolean; tool: string; callId: string; executed: boolean; result?: unknown; error?: string; durationMs: number; checkpointId?: string | null;
}
interface CheckpointEntry { rel: string; existed: boolean; contentBase64: string | null }
interface AuditEntry { at: number; tool: string; callId: string; ok: boolean; executed: boolean; error?: string; durationMs: number }

const SECRET_BASENAME = /^(\.env(\..*)?|.*secret.*|.*credential.*|token|token\.(txt|json|log)|id_rsa|id_ed25519|.*\.(pem|key|pfx|p12|kdbx)|\.netrc|\.npmrc)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "target", ".next", "dist"]);
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-[A-Za-z0-9_-]{12,}/g, "<REDACTED_SK>"],
  [/nexlk_[A-Za-z0-9_-]{8,}/g, "<REDACTED_NEXKEY>"],
  [/ghp_[A-Za-z0-9]{20,}/g, "<REDACTED_GH>"],
  [/AKIA[0-9A-Z]{16}/g, "<REDACTED_AWS>"],
  [/Bearer\s+[A-Za-z0-9._:-]{16,}/gi, "Bearer <REDACTED>"],
];

export function redactSecretPatterns(text: string): string {
  let out = String(text ?? "");
  for (const [rx, rep] of SECRET_PATTERNS) out = out.replace(rx, rep);
  return out;
}

export function probeOsSandbox(): { enforced: boolean; platform: string; backend: string | null; reason: string; notes: string[] } {
  return {
    enforced: false, platform: process.platform, backend: null,
    reason: "No OS-level filesystem/network sandbox backend (AppContainer/Job Object + FS isolation/container) is configured in this environment; argv allowlist + path confinement + process-tree kill are tool-authority controls, not an OS sandbox.",
    notes: ["Prompt permissions are never counted as sandbox enforcement.", "WSL had no installed distro; no gcc/clang/cl on PATH; Windows csc.exe exists for C# compile/runtime tasks only."],
  };
}

function toPosix(p: string): string { return p.replace(/\\/g, "/"); }
function hasSymlinkComponent(rootReal: string, rel: string): boolean {
  const parts = toPosix(rel).split("/").filter(Boolean); let cur = rootReal;
  for (const part of parts) {
    cur = resolve(cur, part);
    try { if (lstatSync(cur).isSymbolicLink()) return true; } catch { return false; }
  }
  return false;
}

export class WorkspaceToolAuthority {
  readonly root: string;
  readonly allowWrite: boolean;
  readonly allowExecute: boolean;
  readonly maxFileBytes: number;
  readonly maxOutputBytes: number;
  readonly commandAllowlist: string[];
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
  private readonly now: () => number;
  private checkpoints = new Map<string, CheckpointEntry[]>();
  private checkpointSeq = 0;
  private readonly audit: AuditEntry[] = [];

  constructor(opts: WorkspaceAuthorityOptions) {
    if (!opts || typeof opts.root !== "string" || !opts.root) throw new Error("workspace root is required");
    const abs = resolve(opts.root);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error("workspace root must be an existing directory");
    this.root = realpathSync(abs);
    this.allowWrite = opts.allowWrite === true; this.allowExecute = opts.allowExecute === true;
    this.maxFileBytes = Math.max(1024, Math.min(2 * 1024 * 1024, opts.maxFileBytes ?? 256 * 1024));
    this.maxOutputBytes = Math.max(1024, Math.min(1024 * 1024, opts.maxOutputBytes ?? 64 * 1024));
    this.commandAllowlist = [...(opts.commandAllowlist ?? ["node", "python", "python3", "cargo"])];
    this.defaultTimeoutMs = Math.max(100, Math.min(60000, opts.defaultTimeoutMs ?? 10000));
    this.maxTimeoutMs = Math.max(this.defaultTimeoutMs, Math.min(60000, opts.maxTimeoutMs ?? 30000));
    this.now = opts.now ?? Date.now;
  }

  private resolveSafe(rel: unknown, forWrite = false): string {
    if (typeof rel !== "string" || !rel.trim()) throw new Error("path_required");
    if (rel.includes("\0")) throw new Error("path_null_byte_rejected");
    if (/^[A-Za-z]:/.test(rel) || rel.startsWith("/") || rel.startsWith("\\")) throw new Error("absolute_path_rejected");
    const norm = toPosix(rel);
    if (norm.split("/").some((s) => s === "..")) throw new Error("path_traversal_rejected");
    if (norm.startsWith(".nex-autopilot") || norm.includes("/.nex-autopilot")) throw new Error("protected_path_rejected");
    const base = norm.split("/").pop() ?? "";
    if (SECRET_BASENAME.test(base)) throw new Error("secret_path_rejected");
    const abs = resolve(this.root, norm);
    const r = toPosix(relative(this.root, abs));
    if (r.startsWith("..") || r === "") { if (r === "") throw new Error("path_is_workspace_root"); throw new Error("path_escape_rejected"); }
    if (r.split("/").some((s) => s === "..")) throw new Error("path_escape_rejected");
    if (hasSymlinkComponent(this.root, norm)) throw new Error("symlink_path_rejected");
    if (existsSync(abs)) {
      const real = realpathSync(abs);
      if (real !== this.root && !real.startsWith(this.root + sep)) throw new Error("symlink_escape_rejected");
    } else {
      let parent = dirname(abs); while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
      const parentReal = realpathSync(parent);
      if (parentReal !== this.root && !parentReal.startsWith(this.root + sep)) throw new Error("symlink_escape_rejected");
    }
    return abs;
  }

  private relOf(abs: string): string { return toPosix(relative(this.root, abs)); }
  private checkpoint(entries: Array<{ rel: string; abs: string }>): string {
    const id = `cp_${++this.checkpointSeq}`; const saved: CheckpointEntry[] = [];
    for (const e of entries) {
      if (!saved.some((s) => s.rel === e.rel)) {
        saved.push({ rel: e.rel, existed: existsSync(e.abs), contentBase64: existsSync(e.abs) && statSync(e.abs).isFile() ? readFileSync(e.abs).toString("base64") : null });
      }
    }
    this.checkpoints.set(id, saved); return id;
  }
  checkpointIds(): string[] { return Array.from(this.checkpoints.keys()); }
  rollbackCheckpoint(id: string): { ok: boolean; restored: string[]; error?: string } {
    const saved = this.checkpoints.get(id); if (!saved) return { ok: false, restored: [], error: "checkpoint_not_found" };
    const restored: string[] = [];
    try {
      for (const e of saved) {
        const abs = resolve(this.root, e.rel);
        if (!toPosix(relative(this.root, abs)).startsWith("..")) {
          if (e.existed && e.contentBase64 !== null) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, Buffer.from(e.contentBase64, "base64")); }
          else if (existsSync(abs)) rmSync(abs, { force: true });
          restored.push(e.rel);
        }
      }
      return { ok: true, restored };
    } catch (err: any) { return { ok: false, restored, error: String(err?.message ?? err).slice(0, 160) }; }
  }
  auditLog(): AuditEntry[] { return this.audit.map((a) => ({ ...a })); }

  toolDefinitions(): WorkspaceToolDefinition[] {
    const defs: WorkspaceToolDefinition[] = [
      { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file inside the workspace; secrets are redacted and secret-named files are rejected.", parameters: { type: "object", properties: { path: { type: "string" }, startLine: { type: "integer" }, endLine: { type: "integer" } }, required: ["path"], additionalProperties: false } } },
      { type: "function", function: { name: "list_files", description: "List workspace files matching an optional glob (workspace-relative, secrets skipped).", parameters: { type: "object", properties: { pattern: { type: "string" }, maxDepth: { type: "integer" }, limit: { type: "integer" } }, additionalProperties: false } } },
      { type: "function", function: { name: "grep_text", description: "Search workspace text files for a regex or literal; bounded results, secret patterns redacted.", parameters: { type: "object", properties: { query: { type: "string" }, literal: { type: "boolean" }, maxResults: { type: "integer" } }, required: ["query"], additionalProperties: false } } },
    ];
    if (this.allowWrite) {
      defs.push({ type: "function", function: { name: "write_file", description: "Create or overwrite a workspace file with a checkpoint (rollback supported).", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false } } });
      defs.push({ type: "function", function: { name: "edit_file", description: "Replace an exact oldText substring with newText in a workspace file (checkpoint/rollback; ambiguous match rejected unless replaceAll=true).", parameters: { type: "object", properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" }, replaceAll: { type: "boolean" } }, required: ["path", "oldText", "newText"], additionalProperties: false } } });
      defs.push({ type: "function", function: { name: "apply_patch", description: "Apply a unified diff patch (a/ b/ prefixes) atomically inside the workspace with checkpoint/rollback.", parameters: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"], additionalProperties: false } } });
    }
    if (this.allowExecute) {
      defs.push({ type: "function", function: { name: "run_command", description: "Run an allowlisted argv command (no shell) inside the workspace with timeout/output caps.", parameters: { type: "object", properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } }, cwd: { type: "string" }, timeoutMs: { type: "integer" } }, required: ["command"], additionalProperties: false } } });
    }
    return defs;
  }

  readFile(rel: string, opts: { startLine?: number; endLine?: number } = {}): { path: string; content: string; bytes: number; lines: number; truncated: boolean } {
    const abs = this.resolveSafe(rel, false);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error("file_not_found");
    const st = statSync(abs); if (st.size > this.maxFileBytes) throw new Error(`file_too_large_max_${this.maxFileBytes}`);
    const buf = readFileSync(abs); if (buf.includes(0)) throw new Error("binary_file_rejected");
    const text = redactSecretPatterns(buf.toString("utf8"));
    if (opts.startLine === undefined && opts.endLine === undefined) return { path: this.relOf(abs), content: text, bytes: buf.length, lines: text.split("\n").length, truncated: false };
    const all = text.split(/\r?\n/);
    let start = opts.startLine === undefined ? 1 : Math.max(1, Math.floor(opts.startLine)); let end = opts.endLine === undefined ? all.length : Math.min(all.length, Math.floor(opts.endLine));
    if (end < start) { start = 1; end = 0; }
    const slice = all.slice(start - 1, end);
    return { path: this.relOf(abs), content: slice.join("\n"), bytes: buf.length, lines: slice.length, truncated: slice.length < all.length };
  }
  listFiles(pattern?: string, opts: { maxDepth?: number; limit?: number } = {}): { files: string[]; count: number; truncated: boolean } {
    const maxDepth = Math.max(0, Math.min(10, opts.maxDepth ?? 4)); const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
    const rx = pattern ? new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]") + "$") : null;
    const out: string[] = []; let truncated = false;
    const walk = (dir: string, rel: string, depth: number): void => {
      let names: string[]; try { names = readdirSync(dir).sort(); } catch { return; }
      for (const name of names) {
        if (out.length >= limit) { truncated = true; return; }
        if (SKIP_DIRS.has(name) || SECRET_BASENAME.test(name)) continue;
        const abs = resolve(dir, name); const r = rel ? rel + "/" + name : name;
        let st: any; try { st = lstatSync(abs); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) { if (depth < maxDepth) walk(abs, r, depth + 1); }
        else if (st.isFile() && (!rx || rx.test(r))) out.push(r);
      }
    };
    walk(this.root, "", 0);
    return { files: out, count: out.length, truncated };
  }
  grepText(query: string, opts: { literal?: boolean; maxResults?: number } = {}): { matches: Array<{ file: string; line: number; text: string }>; count: number; truncated: boolean; regexError?: string } {
    if (typeof query !== "string" || !query) throw new Error("query_required");
    let rx: RegExp; try { rx = new RegExp(opts.literal ? query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : query, opts.literal === false ? "" : "i"); } catch (e: any) { return { matches: [], count: 0, truncated: false, regexError: String(e?.message ?? e).slice(0, 120) }; }
    const maxResults = Math.max(1, Math.min(500, opts.maxResults ?? 50)); const all = this.listFiles(undefined, { maxDepth: 8, limit: 2000 }).files; const matches: Array<{ file: string; line: number; text: string }> = []; let truncated = false;
    for (const rel of all) {
      if (matches.length >= maxResults) { truncated = true; break; }
      let abs: string; try { abs = this.resolveSafe(rel, false); } catch { continue; }
      const st = statSync(abs); if (st.size > 512 * 1024) continue; const buf = readFileSync(abs); if (buf.includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (rx.test(lines[i]!)) { matches.push({ file: rel, line: i + 1, text: redactSecretPatterns(lines[i]!).slice(0, 400) }); if (matches.length >= maxResults) { truncated = true; break; } }
      }
    }
    return { matches, count: matches.length, truncated };
  }
  writeFile(rel: string, content: unknown): { path: string; bytes: number; checkpointId: string } {
    if (!this.allowWrite) throw new Error("write_permission_denied");
    if (typeof content !== "string") throw new Error("content_must_be_string");
    if (content.length > this.maxFileBytes * 4) throw new Error("content_too_large");
    const abs = this.resolveSafe(rel, true); const r = this.relOf(abs); const checkpointId = this.checkpoint([{ rel: r, abs }]);
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = abs + `.tmp_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, content, "utf8"); renameSync(tmp, abs);
    return { path: r, bytes: Buffer.byteLength(content), checkpointId };
  }

  editFile(rel: string, oldText: unknown, newText: unknown, replaceAll = false): { path: string; replacements: number; checkpointId: string } {
    if (!this.allowWrite) throw new Error("write_permission_denied");
    if (typeof oldText !== "string" || !oldText) throw new Error("oldText_required");
    if (typeof newText !== "string") throw new Error("newText_must_be_string");
    const current = this.readFile(rel); let content = current.content; let count = 0; let idx = 0;
    while ((idx = content.indexOf(oldText, idx)) !== -1) { count++; idx += oldText.length; }
    if (count === 0) throw new Error("oldText_not_found");
    if (count > 1 && !replaceAll) throw new Error("oldText_ambiguous_multiple_matches");
    const next = replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, () => newText);
    const w = this.writeFile(rel, next);
    return { path: w.path, replacements: replaceAll ? count : 1, checkpointId: w.checkpointId };
  }

  applyUnifiedPatch(patchText: unknown): { files: string[]; additions: number; deletions: number; checkpointId: string } {
    if (!this.allowWrite) throw new Error("write_permission_denied");
    if (typeof patchText !== "string" || !patchText.trim()) throw new Error("patch_required");
    if (patchText.length > this.maxFileBytes * 8) throw new Error("patch_too_large");
    const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
    // Tolerate markdown code fences around diffs produced by models/agents; ignore fence-only lines.
    const lines = rawLines.filter((l) => !/^\s*```/.test(l));
    interface FilePatch { oldPath: string | null; newPath: string | null; hunks: Array<{ oldStart: number; oldLines: string[]; newLines: string[] }> }
    const patches: FilePatch[] = []; let cur: FilePatch | null = null; let i = 0;
    const cleanPath = (s: string) => s.trim().split("\t")[0]!.replace(/^a\//, "").replace(/^b\//, "");
    while (i < lines.length) {
      const line = lines[i]!;
      if (line.startsWith("--- ")) {
        if (cur) patches.push(cur);
        const oldPath = cleanPath(line.slice(4)); const plus = lines[i + 1] ?? "";
        if (!plus.startsWith("+++ ")) throw new Error("invalid_patch_header");
        const newPath = cleanPath(plus.slice(4));
        cur = { oldPath: oldPath === "/dev/null" ? null : oldPath, newPath: newPath === "/dev/null" ? null : newPath, hunks: [] }; i += 2; continue;
      }
      if (line.startsWith("@@ ")) {
        if (!cur) throw new Error("patch_hunk_without_file");
        const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/); if (!m) throw new Error("invalid_patch_hunk_header");
        const oldCount = m[2] !== undefined ? Number(m[2]) : 1; const newCount = m[4] !== undefined ? Number(m[4]) : 1;
        i++; const oldLines: string[] = []; const newLines: string[] = [];
        while (i < lines.length) {
          const l = lines[i]!;
          if (l.startsWith("@@ ") || l.startsWith("--- ") || l.startsWith("diff --git")) break;
          if (l.startsWith("\\ No newline")) { i++; continue; }
          if (l === "" ) { // trailing empty context line sometimes stripped
            if (oldLines.length < oldCount) { oldLines.push(""); newLines.push(""); i++; continue; } break;
          }
          const tag = l[0]; const body = l.slice(1);
          if (tag === " ") { oldLines.push(body); newLines.push(body); }
          else if (tag === "-") oldLines.push(body);
          else if (tag === "+") newLines.push(body);
          else break; // unknown trailing line ends hunk; strict context matching below still guards application
          i++;
        }
        if (oldLines.length === 0 && newLines.length === 0) throw new Error("empty_patch_hunk");
        if (!m[1] || !m[3]) throw new Error("invalid_patch_range");
        cur.hunks.push({ oldStart: Number(m[1]), oldLines, newLines });
        continue;
      }
      if (line.startsWith("diff --git") || line.startsWith("index ") || line === "") { i++; continue; }
      // Ignore non-patch commentary outside hunks; only headers/hunks are interpreted.
      i++; continue;
    }
    if (cur) patches.push(cur);
    if (!patches.length) throw new Error("no_file_patches_found");
    interface Planned { rel: string; content: string; originalExists: boolean }
    const planned = new Map<string, Planned>(); let additions = 0; let deletions = 0;
    for (const fp of patches) {
      const target = fp.newPath ?? fp.oldPath; if (!target) throw new Error("invalid_patch_target");
      const abs = this.resolveSafe(target, true); const rel = this.relOf(abs);
      let baseText: string;
      if (planned.has(rel)) baseText = planned.get(rel)!.content;
      else if (fp.newPath === null) { if (fp.oldPath === null) throw new Error("invalid_patch_delete"); if (!existsSync(abs)) throw new Error("patch_target_missing"); baseText = readFileSync(abs, "utf8"); }
      else if (fp.oldPath === null) { if (existsSync(abs)) throw new Error("patch_create_target_exists"); baseText = ""; }
      else { if (!existsSync(abs)) throw new Error("patch_target_missing"); baseText = readFileSync(abs, "utf8"); }
      const hadTrailingNl = baseText.endsWith("\n"); const doc = baseText.replace(/\r\n/g, "\n").split("\n"); if (hadTrailingNl || baseText === "") doc.pop();
      for (const h of fp.hunks) {
        let idx = -1; const startIdx = Math.max(0, h.oldStart - 1);
        if (h.oldLines.length === 0) idx = startIdx;
        else {
          const matchAt = (off: number) => { if (off < 0 || off + h.oldLines.length > doc.length) return false; for (let k = 0; k < h.oldLines.length; k++) if (doc[off + k] !== h.oldLines[k]) return false; return true; };
          if (!matchAt(startIdx)) { for (let p = 0; p + h.oldLines.length <= doc.length; p++) if (matchAt(p)) { idx = p; break; } } else idx = startIdx;
        }
        if (idx < 0) throw new Error("patch_context_mismatch");
        doc.splice(idx, h.oldLines.length, ...h.newLines);
        deletions += h.oldLines.length; additions += h.newLines.length;
      }
      let out = doc.join("\n"); if (doc.length && (hadTrailingNl || fp.newPath !== null)) out += "\n";
      if (fp.newPath === null) out = "";
      planned.set(rel, { rel, content: out, originalExists: existsSync(abs) });
    }
    const checkpointId = this.checkpoint(Array.from(planned.values()).map((p) => ({ rel: p.rel, abs: resolve(this.root, p.rel) })));
    try {
      for (const p of planned.values()) {
        const abs = resolve(this.root, p.rel); const target = p.content === "" && patches.some((fp) => fp.newPath === null && cleanPath(fp.oldPath ?? "") === p.rel);
        if (target) { if (existsSync(abs)) rmSync(abs, { force: true }); continue; }
        mkdirSync(dirname(abs), { recursive: true }); const tmp = abs + `.tmp_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tmp, p.content, "utf8"); renameSync(tmp, abs);
      }
    } catch (e: any) { this.rollbackCheckpoint(checkpointId); throw new Error(`patch_apply_failed: ${String(e?.message ?? e).slice(0, 140)}`); }
    return { files: Array.from(planned.keys()), additions, deletions, checkpointId };
  }

  private validateCommand(command: unknown, args: unknown, cwdRel: unknown): { command: string; args: string[]; cwd: string } {
    if (typeof command !== "string" || !this.commandAllowlist.includes(command)) throw new Error("command_not_allowlisted");
    if (!Array.isArray(args) || args.length > 50 || args.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("invalid_args");
    const argv = args as string[];
    const base = command.split(/[\\/]/).pop()!.toLowerCase();
    const firstPositional = argv.find((a) => !a.startsWith("-")) ?? null;
    const safeRelArg = (a: string) => { if (/^[A-Za-z]:/.test(a) || a.startsWith("/") || a.startsWith("\\") || a.split(/[\\/]/).includes("..")) return false; return true; };
    if (base === "node") {
      if (argv.some((a) => /^(-e|--eval|-p|--print|-r|--require|--import|--loader|--experimental-loader)$/.test(a) || a.startsWith("--eval=") || a.startsWith("--import="))) throw new Error("inline_code_or_loader_rejected");
      if (firstPositional === null || !safeRelArg(firstPositional) || !/\.(js|mjs|cjs)$/i.test(firstPositional)) throw new Error("script_path_required");
      for (const a of argv) if (!a.startsWith("-") && (!safeRelArg(a) || !/\.(js|mjs|cjs)$/i.test(a))) throw new Error("script_path_outside_workspace_or_bad_ext");
    } else if (base === "python" || base === "python3") {
      if (argv.some((a) => a === "-c" || a.startsWith("-c"))) throw new Error("inline_code_rejected");
      const mIdx = argv.indexOf("-m");
      if (mIdx >= 0) { const mod = argv[mIdx + 1]; if (!["unittest", "pytest", "py_compile"].includes(String(mod))) throw new Error("module_not_allowlisted"); }
      else if (firstPositional === null || !safeRelArg(firstPositional) || !/\.py$/i.test(firstPositional)) throw new Error("script_path_required");
      for (let i = 0; i < argv.length; i++) if (argv[i] === "-m") { for (const a of argv.slice(i + 2)) if (a.startsWith("-")) continue; else if (!safeRelArg(a)) throw new Error("path_outside_workspace_rejected"); }
      for (const a of argv) if (!a.startsWith("-") && a !== "-m" && a !== "unittest" && a !== "pytest" && a !== "py_compile" && !safeRelArg(a)) throw new Error("path_outside_workspace_rejected");
    } else if (base === "cargo") {
      if (!argv.length || !["test", "build", "check", "run"].includes(argv[0]!)) throw new Error("cargo_subcommand_not_allowlisted");
      for (const a of argv) if (a.includes("..") || /^[A-Za-z]:/.test(a)) throw new Error("path_outside_workspace_rejected");
    } else if (base === "csc.exe") {
      if (argv.length > 40) throw new Error("too_many_args");
      for (const a of argv) {
        if (a === "/nologo" || a === "/target:exe" || a === "/optimize+" || a === "/optimize-") continue;
        if (/^\/out:[^/\\:]+\.exe$/i.test(a) && safeRelArg(a.slice(5))) continue;
        if (safeRelArg(a) && /\.cs$/i.test(a)) continue;
        throw new Error("csc_arg_not_allowlisted");
      }
    } else {
      for (const a of argv) if (a.includes("..") || /^[A-Za-z]:/.test(a) || a.startsWith("/") || a.startsWith("\\")) throw new Error("path_outside_workspace_rejected");
    }
    const cwdAbs = cwdRel === undefined || cwdRel === null || cwdRel === "" || cwdRel === "." ? this.root : this.resolveSafe(cwdRel, false);
    if (!existsSync(cwdAbs) || !statSync(cwdAbs).isDirectory()) throw new Error("cwd_not_directory");
    return { command, args: argv, cwd: cwdAbs };
  }

  async runCommand(input: { command: unknown; args?: unknown; cwd?: unknown; timeoutMs?: unknown; stdin?: unknown }): Promise<{ command: string; args: string[]; cwd: string; exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; durationMs: number }> {
    if (!this.allowExecute) throw new Error("execute_permission_denied");
    const v = this.validateCommand(input.command, input.args ?? [], input.cwd); const timeoutMs = Math.max(100, Math.min(this.maxTimeoutMs, typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : this.defaultTimeoutMs));
    const env: Record<string, string> = {}; for (const [k, val] of Object.entries(process.env)) { if (val === undefined) continue; if (/TOKEN|KEY|SECRET|PASSWORD|AUTH|COOKIE|CREDENTIAL/i.test(k)) continue; if (["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CARGO_HOME", "RUSTUP_HOME", "ComSpec", "PATHEXT", "WINDIR"].includes(k)) env[k] = val; }
    const t0 = performance.now(); const child: ChildProcess = spawn(v.command, v.args, { cwd: v.cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let truncated = false; let timedOut = false; let settled = false;
    const append = (which: "out" | "err", chunk: Buffer) => { const s = chunk.toString("utf8"); if (which === "out") { const room = this.maxOutputBytes - Buffer.byteLength(stdout); if (room <= 0) { truncated = true; return; } stdout += Buffer.from(s).subarray(0, room).toString("utf8"); if (Buffer.byteLength(s) > room) truncated = true; } else { const room = this.maxOutputBytes - Buffer.byteLength(stderr); if (room <= 0) { truncated = true; return; } stderr += Buffer.from(s).subarray(0, room).toString("utf8"); if (Buffer.byteLength(s) > room) truncated = true; } };
    child.stdout?.on("data", (d: Buffer) => append("out", d)); child.stderr?.on("data", (d: Buffer) => append("err", d));
    const killTree = () => { try { if (child.pid && process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} try { child.kill("SIGKILL"); } catch {} };
    const result = await new Promise<{ exitCode: number | null; signal: string | null }>((resolveP) => {
      const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
      child.on("error", (err) => { if (settled) return; settled = true; clearTimeout(timer); stderr += `\nspawn_error:${String(err?.message ?? err).slice(0, 120)}`; resolveP({ exitCode: null, signal: null }); });
      child.on("close", (code, signal) => { if (settled) return; settled = true; clearTimeout(timer); resolveP({ exitCode: code, signal: signal ?? null }); });
      if (typeof input.stdin === "string") { try { child.stdin?.end(input.stdin); } catch {} } else { try { child.stdin?.end(); } catch {} }
    });
    return { command: v.command, args: v.args, cwd: this.relOf(v.cwd) || ".", exitCode: result.exitCode, signal: result.signal, stdout: redactSecretPatterns(stdout), stderr: redactSecretPatterns(stderr), timedOut, truncated, durationMs: Math.round(performance.now() - t0) };
  }

  async executeTool(call: WorkspaceToolCall): Promise<WorkspaceToolResult> {
    const t0 = performance.now(); const entry: AuditEntry = { at: this.now(), tool: call.name, callId: call.id, ok: false, executed: false, durationMs: 0 }; this.audit.push(entry);
    const done = (r: WorkspaceToolResult): WorkspaceToolResult => { entry.ok = r.ok; entry.executed = r.executed; entry.error = r.error; entry.durationMs = r.durationMs; return r; };
    const keysAllowed = (args: Record<string, unknown>, allowed: string[]): boolean => Object.keys(args).every((k) => allowed.includes(k));
    try {
      const args = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) ? call.arguments : null; if (!args) return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: "invalid_arguments", durationMs: 0 });
      let result: unknown; let checkpointId: string | null = null;
      switch (call.name) {
        case "read_file": if (!keysAllowed(args, ["path", "startLine", "endLine"])) throw new Error("unexpected_argument"); result = this.readFile(String(args.path ?? ""), { startLine: typeof args.startLine === "number" ? args.startLine : undefined, endLine: typeof args.endLine === "number" ? args.endLine : undefined }); break;
        case "list_files": if (!keysAllowed(args, ["pattern", "maxDepth", "limit"])) throw new Error("unexpected_argument"); result = this.listFiles(typeof args.pattern === "string" ? args.pattern : undefined, { maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined, limit: typeof args.limit === "number" ? args.limit : undefined }); break;
        case "grep_text": if (!keysAllowed(args, ["query", "literal", "maxResults"])) throw new Error("unexpected_argument"); result = this.grepText(String(args.query ?? ""), { literal: args.literal === true, maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined }); break;
        case "write_file": { if (!keysAllowed(args, ["path", "content"])) throw new Error("unexpected_argument"); const w = this.writeFile(String(args.path ?? ""), args.content); result = w; checkpointId = w.checkpointId; break; }
        case "edit_file": { if (!keysAllowed(args, ["path", "oldText", "newText", "replaceAll"])) throw new Error("unexpected_argument"); const e = this.editFile(String(args.path ?? ""), args.oldText, args.newText, args.replaceAll === true); result = e; checkpointId = e.checkpointId; break; }
        case "apply_patch": { if (!keysAllowed(args, ["patch"])) throw new Error("unexpected_argument"); const p = this.applyUnifiedPatch(args.patch); result = p; checkpointId = p.checkpointId; break; }
        case "run_command": { if (!keysAllowed(args, ["command", "args", "cwd", "timeoutMs"])) throw new Error("unexpected_argument"); result = await this.runCommand({ command: args.command, args: args.args ?? [], cwd: args.cwd, timeoutMs: args.timeoutMs }); break; }
        default: throw new Error("tool_not_available");
      }
      return done({ ok: true, tool: call.name, callId: call.id, executed: true, result, checkpointId, durationMs: Number((performance.now() - t0).toFixed(3)) });
    } catch (e: any) {
      return done({ ok: false, tool: call.name, callId: call.id, executed: false, error: String(e?.message ?? e).slice(0, 160), durationMs: Number((performance.now() - t0).toFixed(3)) });
    }
  }
}

export interface WorkspaceToolLoopOptions {
  messages: Array<{ role: string; content: any; tool_calls?: any[]; tool_call_id?: string; name?: string }>;
  authority: WorkspaceToolAuthority; maxRounds?: number; maxToolCalls?: number;
  callModel: (messages: any[], tools: WorkspaceToolDefinition[]) => Promise<{ text?: string; toolCalls?: any[]; finishReason?: string | null; raw?: any }>;
}
export interface WorkspaceToolLoopResult { ok: boolean; text: string; rounds: number; toolResults: WorkspaceToolResult[]; finishReason: string | null; error?: string; finalRaw?: any }
export async function runWorkspaceToolLoop(input: WorkspaceToolLoopOptions): Promise<WorkspaceToolLoopResult> {
  const maxRounds = Math.max(1, Math.min(10, input.maxRounds ?? 6)); const maxToolCalls = Math.max(1, Math.min(32, input.maxToolCalls ?? 12)); const tools = input.authority.toolDefinitions(); const msgs = input.messages.map((m) => ({ ...m })); const results: WorkspaceToolResult[] = []; let last: any = {}; let totalCalls = 0;
  for (let round = 1; round <= maxRounds; round++) {
    last = await input.callModel(msgs.map((m) => ({ ...m })), tools); const rawCalls = last?.toolCalls ?? [];
    if (!rawCalls.length) return { ok: true, text: String(last?.text ?? ""), rounds: round, toolResults: results, finishReason: last?.finishReason ?? null, finalRaw: last?.raw };
    if (round === maxRounds) return { ok: false, text: String(last?.text ?? ""), rounds: round, toolResults: results, finishReason: last?.finishReason ?? "tool_limit", error: "max_tool_rounds_reached" };
    const parsed = parseNexToolCalls(rawCalls); if (!parsed.ok) return { ok: false, text: String(last?.text ?? ""), rounds: round, toolResults: results, finishReason: last?.finishReason ?? null, error: parsed.error };
    if (totalCalls + parsed.calls.length > maxToolCalls) return { ok: false, text: String(last?.text ?? ""), rounds: round, toolResults: results, finishReason: last?.finishReason ?? "tool_limit", error: "max_tool_calls_exceeded" };
    const assistantCalls = parsed.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
    msgs.push({ role: "assistant", content: String(last?.text ?? ""), tool_calls: assistantCalls });
    for (const c of parsed.calls) {
      totalCalls++; const exec = await input.authority.executeTool({ id: c.id, name: c.name, arguments: c.arguments }); results.push(exec);
      const content = JSON.stringify(exec.ok ? { ok: true, result: exec.result } : { ok: false, error: exec.error, tool: exec.tool }).slice(0, 8000);
      msgs.push({ role: "tool", tool_call_id: c.id, name: c.name, content });
    }
  }
  return { ok: false, text: String(last?.text ?? ""), rounds: maxRounds, toolResults: results, finishReason: last?.finishReason ?? null, error: "tool_loop_exhausted" };
}
