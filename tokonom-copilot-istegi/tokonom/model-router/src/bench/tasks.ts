import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import type { TaskCategory } from "../core/types.ts";

export type TaskSplit = "dev" | "validation" | "holdout";

export interface TaskSpec {
  id: string;
  split: TaskSplit;
  category: TaskCategory;
  difficulty: 0 | 1 | 2 | 3 | 4;
  privacy?: "public" | "synthetic";
  title: string;
  prompt: string;
  /** V9 multi-turn tasks: sequential user prompts sent in the same session (prompt is the joined display text). */
  turns?: string[];
  timeoutSec: number;
  verifyCommand: string[];
  dir: string;
}

export function defaultTasksDir(): string {
  if (process.env.MODEL_ROUTER_BENCH_TASKS) return process.env.MODEL_ROUTER_BENCH_TASKS;
  const cwdTasks = resolve(process.cwd(), "bench", "tasks");
  if (existsSync(cwdTasks)) return cwdTasks;
  try {
    const home = process.env.MODEL_ROUTER_HOME || homedir();
    const installed = join(home, ".local", "share", "opencode-model-router", "bench", "tasks");
    if (existsSync(installed)) return installed;
  } catch {}
  return cwdTasks;
}

export async function listTaskDirs(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name)).sort();
}

export async function loadTasks(root = defaultTasksDir()): Promise<TaskSpec[]> {
  const tasks: TaskSpec[] = [];
  for (const dir of await listTaskDirs(root)) {
    const file = join(dir, "task.json");
    if (!existsSync(file)) continue;
    const raw = JSON.parse(await readFile(file, "utf8"));
    const split: TaskSplit = raw.split === "holdout" ? "holdout" : raw.split === "validation" ? "validation" : "dev";
    const task: TaskSpec = {
      id: String(raw.id ?? dir.split(/[\\/]/).pop()),
      split,
      category: raw.category,
      difficulty: Number(raw.difficulty) as TaskSpec["difficulty"],
      privacy: raw.privacy === "public" ? "public" : "synthetic",
      title: String(raw.title ?? ""),
      prompt: String(raw.prompt ?? ""),
      ...(Array.isArray(raw.turns) && raw.turns.length ? { turns: raw.turns.map(String) } : {}),
      timeoutSec: Number(raw.timeoutSec ?? 150),
      verifyCommand: Array.isArray(raw.verifyCommand) ? raw.verifyCommand.map(String) : [],
      dir,
    };
    tasks.push(task);
  }
  return tasks;
}

async function walk(dir: string, base = ""): Promise<Array<{ rel: string; full: string }>> {
  const out: Array<{ rel: string; full: string }> = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, rel)));
    else if (e.isFile()) out.push({ rel, full });
  }
  return out;
}

export async function treeHash(dir: string): Promise<string> {
  const files = (await walk(dir)).sort((a, b) => a.rel.localeCompare(b.rel));
  const h = createHash("sha256");
  for (const f of files) {
    h.update(f.rel);
    h.update("\0");
    h.update(await readFile(f.full));
    h.update("\0");
  }
  return h.digest("hex");
}

function runCmd(bin: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try {
        if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill("SIGKILL");
      } catch {}
      finish(-1, true);
    }, timeoutMs);
    const finish = (code: number, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    };
    child.stdout.on("data", (d) => { stdout += String(d); if (stdout.length > 400_000) stdout = stdout.slice(-300_000); });
    child.stderr.on("data", (d) => { stderr += String(d); if (stderr.length > 100_000) stderr = stderr.slice(-80_000); });
    child.on("error", (err) => { stderr += String(err); finish(-1); });
    child.on("close", (code) => finish(code ?? -1));
  });
}

export interface PreparedWorkspace {
  dir: string;
  repoSha: string;
  gitSha: string | null;
  task: TaskSpec;
}

const BENCH_AGENT_MD = `---
description: Bounded benchmark worker (fixed model, limited steps, edits and shell allowed)
mode: primary
steps: 14
permissions:
  - action: "subagent"
    resource: "*"
    effect: "deny"
  - action: "edit"
    resource: "*"
    effect: "allow"
  - action: "shell"
    resource: "git push*"
    effect: "deny"
  - action: "shell"
    resource: "rm -rf*"
    effect: "deny"
  - action: "shell"
    resource: "curl*"
    effect: "deny"
  - action: "shell"
    resource: "wget*"
    effect: "deny"
  - action: "shell"
    resource: "*"
    effect: "allow"
---

You are solving a small, self-contained benchmark task inside the current workspace.
Work only in this workspace. Read the task instructions in the user message, modify the repository files directly, run quick checks if useful, and finish with a concise report of what you changed and what you verified. Do not ask questions; do not use the network; do not spawn subagents.
`;

export async function prepareWorkspace(task: TaskSpec, opts: { root?: string; label?: string } = {}): Promise<PreparedWorkspace> {
  const root = opts.root ?? join(tmpdir(), "opencode", "model-router-bench");
  await mkdir(root, { recursive: true });
  const safeLabel = (opts.label ?? `${task.id}`).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);
  const dir = join(root, `${safeLabel}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  const repoDir = join(task.dir, "repo");
  if (!existsSync(repoDir)) throw new Error(`Task ${task.id} has no repo/ directory`);
  await cp(repoDir, dir, { recursive: true });
  const repoSha = await treeHash(dir);

  // Deterministic git baseline commit so agents can use git diff/status.
  let gitSha: string | null = null;
  const gitEnv = {
    GIT_AUTHOR_NAME: "model-router-bench", GIT_AUTHOR_EMAIL: "bench@example.invalid",
    GIT_COMMITTER_NAME: "model-router-bench", GIT_COMMITTER_EMAIL: "bench@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const init = await runCmd("git", ["init", "-q"], dir, gitEnv, 15_000);
  if (init.code === 0) {
    await runCmd("git", ["add", "-A"], dir, gitEnv, 15_000);
    const commit = await runCmd("git", ["commit", "-q", "-m", "bench baseline"], dir, gitEnv, 15_000);
    if (commit.code === 0) {
      const rev = await runCmd("git", ["rev-parse", "HEAD"], dir, gitEnv, 15_000);
      if (rev.code === 0) gitSha = rev.stdout.trim();
    }
  }

  // Force fixed-model, privacy-safe benchmark conditions via project override.
  await mkdir(join(dir, ".opencode", "agents"), { recursive: true });
  await writeFile(join(dir, ".opencode", "agents", "bench-worker.md"), BENCH_AGENT_MD, "utf8");
  await writeFile(join(dir, ".model-router.json"), JSON.stringify({ autoRouting: false, privacy: task.privacy ?? "synthetic" }, null, 2) + "\n", "utf8");
  return { dir, repoSha, gitSha, task };
}

export async function runVerifier(task: TaskSpec, workspace: string, timeoutMs = 90_000): Promise<{ ran: boolean; ok: boolean; exitCode: number; output: string }> {
  const verifySrc = join(task.dir, "verify");
  if (!existsSync(verifySrc)) return { ran: false, ok: false, exitCode: -1, output: "no verify directory" };
  const dest = join(workspace, ".bench_verify");
  await rm(dest, { recursive: true, force: true });
  await cp(verifySrc, dest, { recursive: true });
  if (!task.verifyCommand.length) return { ran: false, ok: false, exitCode: -1, output: "no verifyCommand" };
  const [bin, ...args] = task.verifyCommand;
  const res = await runCmd(bin, args, workspace, {}, timeoutMs);
  const output = (res.stdout + (res.stderr ? "\n" + res.stderr : "")).trim();
  return { ran: true, ok: res.code === 0 && !res.timedOut, exitCode: res.timedOut ? -2 : res.code, output: output.slice(-1500) };
}

export async function cleanupWorkspace(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
