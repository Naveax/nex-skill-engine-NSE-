/**
 * V9 WP31: isolated workspaces + patch-based deterministic merge for git AND non-git projects.
 * Uses content hashes and per-file change sets; conflicts are detected before any base file is written.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const IGNORE = new Set([".git", "node_modules", ".bench_verify", "__pycache__", ".pytest_cache"]);
const MAX_PATCH_FILE_BYTES = 512_000;

export function fileSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function walkRelative(dir: string, base = ""): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE.has(e.name)) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkRelative(full, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

export type FileSnapshot = Record<string, { hash: string; size: number }>;

export function snapshotDir(dir: string): FileSnapshot {
  const snap: FileSnapshot = {};
  for (const rel of walkRelative(dir)) {
    const buf = readFileSync(join(dir, rel));
    snap[rel] = { hash: fileSha256(buf), size: buf.length };
  }
  return snap;
}

export function treeHashOf(snap: FileSnapshot): string {
  const h = createHash("sha256");
  for (const rel of Object.keys(snap).sort()) { h.update(rel); h.update("\0"); h.update(snap[rel].hash); h.update("\0"); }
  return h.digest("hex");
}

function isProbablyText(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

export interface FileChange {
  path: string;
  op: "add" | "modify" | "delete";
  beforeHash?: string;
  afterHash?: string;
  content?: string;
  binary?: boolean;
}

export interface PatchSet {
  id: string;
  agentId: string;
  taskId: string;
  baseTreeHash: string;
  workspaceId?: string;
  changes: FileChange[];
}

export function createPatchFromWorkspace(baseDir: string, workspaceDir: string, meta: { agentId: string; taskId: string; baseSnapshot?: FileSnapshot; workspaceId?: string }): PatchSet {
  const base = meta.baseSnapshot ?? snapshotDir(baseDir);
  const work = snapshotDir(workspaceDir);
  const changes: FileChange[] = [];
  const paths = new Set([...Object.keys(base), ...Object.keys(work)]);
  for (const path of Array.from(paths).sort()) {
    const b = base[path];
    const w = work[path];
    if (b && !w) { changes.push({ path, op: "delete", beforeHash: b.hash }); continue; }
    if (!b && w) {
      const buf = readFileSync(join(workspaceDir, path));
      const text = isProbablyText(buf) && buf.length <= MAX_PATCH_FILE_BYTES;
      changes.push({ path, op: "add", afterHash: w.hash, ...(text ? { content: buf.toString("utf8") } : { binary: true }) });
      continue;
    }
    if (b && w && b.hash !== w.hash) {
      const buf = readFileSync(join(workspaceDir, path));
      const text = isProbablyText(buf) && buf.length <= MAX_PATCH_FILE_BYTES;
      changes.push({ path, op: "modify", beforeHash: b.hash, afterHash: w.hash, ...(text ? { content: buf.toString("utf8") } : { binary: true }) });
    }
  }
  return { id: `patch:${meta.taskId}:${meta.agentId}`, agentId: meta.agentId, taskId: meta.taskId, baseTreeHash: treeHashOf(base), ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}), changes };
}

export interface MergeConflict {
  path: string;
  reason: "modify_modify" | "add_add" | "delete_modify" | "modify_delete" | "stale_base" | "missing_content";
  owners: string[];
  hashes: string[];
}

export interface MergeResult {
  merged: boolean;
  deterministicOrder: string[];
  applied: Array<{ path: string; op: FileChange["op"]; afterHash?: string; owners: string[] }>;
  deduplicated: Array<{ path: string; owners: string[]; afterHash: string }>;
  conflicts: MergeConflict[];
  filesChanged: number;
  treeHashBefore: string;
  treeHashAfter: string | null;
  rolledBack: boolean;
}

export class WorkspaceManager {
  readonly root: string;
  readonly baseDir: string;
  readonly agentsDir: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.baseDir = join(this.root, "base");
    this.agentsDir = join(this.root, "agents");
    mkdirSync(this.baseDir, { recursive: true });
    mkdirSync(this.agentsDir, { recursive: true });
  }

  initBaseFromFiles(files: Record<string, string>): FileSnapshot {
    rmSync(this.baseDir, { recursive: true, force: true });
    mkdirSync(this.baseDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = join(this.baseDir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    return snapshotDir(this.baseDir);
  }

  initBaseFromDirectory(sourceDir: string): FileSnapshot {
    rmSync(this.baseDir, { recursive: true, force: true });
    mkdirSync(this.baseDir, { recursive: true });
    cpSync(sourceDir, this.baseDir, { recursive: true, filter: (src) => !IGNORE.has(src.split(/[\\/]/).pop() ?? "") });
    return snapshotDir(this.baseDir);
  }

  createWorkspace(agentId: string): { workspaceId: string; dir: string } {
    const safe = agentId.replace(/[^A-Za-z0-9._-]+/g, "_");
    const dir = join(this.agentsDir, safe);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(this.baseDir, dir, { recursive: true });
    return { workspaceId: safe, dir };
  }

  workspaceDir(agentId: string): string {
    return join(this.agentsDir, agentId.replace(/[^A-Za-z0-9._-]+/g, "_"));
  }

  snapshot(agentId: string): FileSnapshot { return snapshotDir(this.workspaceDir(agentId)); }

  patch(agentId: string, taskId: string, baseSnapshot?: FileSnapshot): PatchSet {
    return createPatchFromWorkspace(this.baseDir, this.workspaceDir(agentId), { agentId, taskId, baseSnapshot });
  }
}

/** Deterministically merge patch sets onto targetDir (usually the base project dir). Non-git safe. */
export function mergePatchSets(targetDir: string, patches: PatchSet[], opts: { dryRun?: boolean; requireSameBase?: boolean } = {}): MergeResult {
  const baseSnap = snapshotDir(targetDir);
  const beforeHash = treeHashOf(baseSnap);
  const order = [...patches].sort((a, b) => a.taskId.localeCompare(b.taskId) || a.agentId.localeCompare(b.agentId) || a.id.localeCompare(b.id));
  const conflicts: MergeConflict[] = [];
  const byPath = new Map<string, Array<{ change: FileChange; agentId: string; taskId: string; baseMismatch: boolean }>>();
  for (const p of order) {
    if (opts.requireSameBase && p.baseTreeHash !== beforeHash) {
      conflicts.push({ path: "*", reason: "stale_base", owners: [p.agentId], hashes: [p.baseTreeHash, beforeHash] });
      continue;
    }
    for (const ch of p.changes) {
      const cur = baseSnap[ch.path];
      let baseMismatch = false;
      if (ch.op === "modify") baseMismatch = !cur || cur.hash !== ch.beforeHash;
      else if (ch.op === "delete") baseMismatch = !cur || cur.hash !== ch.beforeHash;
      else if (ch.op === "add") baseMismatch = !!cur;
      const arr = byPath.get(ch.path) ?? [];
      arr.push({ change: ch, agentId: p.agentId, taskId: p.taskId, baseMismatch });
      byPath.set(ch.path, arr);
    }
  }
  const toApply: FileChange[] = [];
  const applied: MergeResult["applied"] = [];
  const deduplicated: MergeResult["deduplicated"] = [];
  for (const path of Array.from(byPath.keys()).sort()) {
    const items = byPath.get(path)!;
    if (items.some((x) => x.baseMismatch)) {
      conflicts.push({ path, reason: "stale_base", owners: items.map((x) => x.agentId), hashes: items.map((x) => x.change.beforeHash ?? x.change.afterHash ?? "") });
      continue;
    }
    const distinct = new Map<string, { change: FileChange; owners: string[] }>();
    for (const it of items) {
      const key = `${it.change.op}:${it.change.afterHash ?? "deleted"}`;
      const cur = distinct.get(key);
      if (cur) { if (!cur.owners.includes(it.agentId)) cur.owners.push(it.agentId); }
      else distinct.set(key, { change: it.change, owners: [it.agentId] });
    }
    if (distinct.size > 1) {
      const ops = items.map((x) => x.change.op);
      const reason: MergeConflict["reason"] = ops.every((o) => o === "add") ? "add_add" : ops.includes("delete") ? (ops.includes("add") ? "add_add" : "delete_modify") : "modify_modify";
      conflicts.push({ path, reason, owners: items.map((x) => x.agentId), hashes: items.map((x) => x.change.afterHash ?? "deleted") });
      continue;
    }
    const only = Array.from(distinct.values())[0];
    if (items.length > 1) deduplicated.push({ path, owners: only.owners, afterHash: only.change.afterHash ?? "deleted" });
    if (only.change.afterHash) {
      // Binary changes cannot be represented by text content in this patch format.
      if (only.change.content === undefined) { conflicts.push({ path, reason: "missing_content", owners: only.owners, hashes: [only.change.afterHash] }); continue; }
      toApply.push({ ...only.change, content: only.change.content });
      applied.push({ path, op: only.change.op, afterHash: only.change.afterHash, owners: only.owners });
    } else {
      toApply.push(only.change);
      applied.push({ path, op: only.change.op, owners: only.owners });
    }
  }
  if (conflicts.length) {
    return { merged: false, deterministicOrder: order.map((p) => p.id), applied: [], deduplicated, conflicts, filesChanged: 0, treeHashBefore: beforeHash, treeHashAfter: beforeHash, rolledBack: true };
  }
  if (!opts.dryRun) {
    for (const ch of toApply) {
      const full = join(targetDir, ch.path);
      if (ch.op === "delete") { rmSync(full, { force: true }); continue; }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, ch.content ?? "", "utf8");
    }
  }
  const afterHash = opts.dryRun ? beforeHash : treeHashOf(snapshotDir(targetDir));
  return { merged: true, deterministicOrder: order.map((p) => p.id), applied, deduplicated, conflicts: [], filesChanged: toApply.length, treeHashBefore: beforeHash, treeHashAfter: afterHash, rolledBack: false };
}

/** Apply a single patch set to an isolated temp copy and return the resulting tree hash (for replay determinism tests). */
export function replayPatchSet(sourceDir: string, patches: PatchSet[], tempDir: string): { ok: boolean; treeHash: string | null; merge: MergeResult | null; error?: string } {
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  cpSync(sourceDir, tempDir, { recursive: true, filter: (src) => !IGNORE.has(src.split(/[\\/]/).pop() ?? "") });
  const merge = mergePatchSets(tempDir, patches, { dryRun: false });
  if (!merge.merged) return { ok: false, treeHash: null, merge, error: merge.conflicts.map((c) => `${c.path}:${c.reason}`).join(",") };
  return { ok: true, treeHash: merge.treeHashAfter, merge };
}
