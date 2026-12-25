/**
 * V10 real-organization runtime primitives (WP72+): lineage graph, promotion/demotion,
 * inter-agent messages, deterministic artifact diff/merge for isolated workspaces, and
 * JSON plan parsing. Deterministic; all actual model calls are performed by realRuntime and
 * recorded separately. Production router/scheduler are not replaced by this module.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { createHash } from "node:crypto";

export type OrgRoleV10 =
  | "ROOT_MASTER" | "DOMAIN_MASTER" | "PROJECT_MASTER" | "SUB_MASTER"
  | "VERIFICATION_MASTER" | "REPAIR_MASTER" | "INTEGRATION_MASTER"
  | "WORKER" | "RESEARCH_WORKER" | "VERIFICATION_WORKER";

export type OrgMessageTypeV10 =
  | "TASK_ASSIGNMENT" | "STATUS" | "QUESTION" | "ANSWER" | "PLAN"
  | "ARTIFACT_READY" | "VERIFICATION_REQUEST" | "VERIFICATION_RESULT" | "PROMOTION" | "MERGE_RESULT";

export interface OrgNodeV10 {
  id: string;
  role: OrgRoleV10;
  parentId: string | null;
  rootId: string;
  model: string;
  workspace: string;
  status: "active" | "done" | "failed" | "promoted";
  promotedFrom?: OrgRoleV10;
  capabilities: string[];
  createdAt: string;
}

export interface OrgMessageV10 {
  id: string;
  at: string;
  taskId: string;
  from: string;
  to: string;
  type: OrgMessageTypeV10;
  body: string;
  callId?: string;
  artifactHash?: string;
}

export interface FileSnapshotEntry {
  sha256: string;
  bytes: number;
}

export type FileSnapshot = Record<string, FileSnapshotEntry>;

export interface ArtifactRecordV10 {
  id: string;
  agentId: string;
  path: string;
  change: "added" | "modified" | "deleted";
  sha256: string | null;
  bytes: number;
  sourcePath: string | null;
}

export interface MergeConflictV10 {
  path: string;
  existingSha256: string | null;
  incomingSha256: string | null;
  incomingAgentId: string;
  winner: "existing" | "incoming";
}

export interface MergeResultV10 {
  merged: ArtifactRecordV10[];
  conflicts: MergeConflictV10[];
  filesWritten: string[];
}

const EXCLUDED_DIRS = new Set([".git", ".bench_verify", ".opencode", "__pycache__", "node_modules"]);
const EXCLUDED_FILES = new Set([".model-router.json", "ANSWER.md"]);

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walk(dir: string, base = ""): Array<{ rel: string; full: string }> {
  const out: Array<{ rel: string; full: string }> = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (EXCLUDED_DIRS.has(name)) continue;
    const full = join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, rel));
    else if (st.isFile()) {
      if (!base && EXCLUDED_FILES.has(name)) continue;
      out.push({ rel, full });
    }
  }
  return out;
}

export function snapshotWorkspace(dir: string): FileSnapshot {
  const snap: FileSnapshot = {};
  for (const f of walk(dir)) snap[f.rel] = { sha256: sha256File(f.full), bytes: statSync(f.full).size };
  return snap;
}

export function collectChangedArtifacts(baselineDir: string, workspaceDir: string, agentId: string): ArtifactRecordV10[] {
  const base = snapshotWorkspace(baselineDir);
  const cur = snapshotWorkspace(workspaceDir);
  const out: ArtifactRecordV10[] = [];
  for (const rel of Object.keys(cur).sort()) {
    const c = cur[rel];
    const b = base[rel];
    if (!b) {
      out.push({ id: `${agentId}:${rel}`, agentId, path: rel, change: "added", sha256: c.sha256, bytes: c.bytes, sourcePath: join(workspaceDir, rel) });
    } else if (b.sha256 !== c.sha256) {
      out.push({ id: `${agentId}:${rel}`, agentId, path: rel, change: "modified", sha256: c.sha256, bytes: c.bytes, sourcePath: join(workspaceDir, rel) });
    }
  }
  for (const rel of Object.keys(base).sort()) {
    if (!cur[rel]) out.push({ id: `${agentId}:${rel}`, agentId, path: rel, change: "deleted", sha256: null, bytes: 0, sourcePath: null });
  }
  return out;
}

function safeTarget(targetDir: string, relPath: string): string {
  const norm = normalize(relPath.replace(/\\/g, "/"));
  if (isAbsolute(norm) || norm.startsWith("..") || norm.split("/").includes("..")) throw new Error(`unsafe artifact path: ${relPath}`);
  const target = join(targetDir, norm);
  const relCheck = relative(targetDir, target);
  if (relCheck.startsWith("..") || isAbsolute(relCheck)) throw new Error(`artifact escapes target: ${relPath}`);
  return target;
}

/** Deterministic artifact merge with conflict detection. Existing target content wins on conflict. */
export function mergeArtifacts(opts: { baselineDir: string; targetDir: string; artifacts: ArtifactRecordV10[] }): MergeResultV10 {
  const { baselineDir, targetDir, artifacts } = opts;
  const baseline = snapshotWorkspace(baselineDir);
  const merged: ArtifactRecordV10[] = [];
  const conflicts: MergeConflictV10[] = [];
  const filesWritten: string[] = [];
  for (const art of artifacts) {
    const target = safeTarget(targetDir, art.path);
    const baseSha = baseline[art.path]?.sha256 ?? null;
    const existingSha = existsSync(target) ? sha256File(target) : null;
    const existingModified = existingSha !== baseSha;
    if (existingModified && existingSha !== art.sha256) {
      conflicts.push({ path: art.path, existingSha256: existingSha, incomingSha256: art.sha256, incomingAgentId: art.agentId, winner: "existing" });
      continue;
    }
    if (existingSha === art.sha256) continue;
    if (art.change === "deleted") {
      if (existsSync(target)) rmSync(target, { force: true });
      merged.push(art);
      filesWritten.push(art.path);
      continue;
    }
    if (!art.sourcePath || !existsSync(art.sourcePath)) continue;
    // Verify artifact content hash before copying (content-addressed integrity).
    if (art.sha256 && sha256File(art.sourcePath) !== art.sha256) throw new Error(`artifact hash mismatch for ${art.path}`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(art.sourcePath, target);
    merged.push(art);
    filesWritten.push(art.path);
  }
  return { merged, conflicts, filesWritten };
}

export class OrganizationGraph {
  readonly nodes = new Map<string, OrgNodeV10>();
  readonly messages: OrgMessageV10[] = [];
  private msgCounter = 0;
  readonly taskId: string;

  constructor(taskId: string) {
    this.taskId = taskId;
  }

  addRoot(input: { id: string; model: string; workspace: string }): OrgNodeV10 {
    if (this.nodes.size) throw new Error("root already exists");
    const node: OrgNodeV10 = {
      id: input.id, role: "ROOT_MASTER", parentId: null, rootId: input.id, model: input.model,
      workspace: input.workspace, status: "active", capabilities: ["plan", "delegate", "spawn_submaster", "spawn_worker", "verify", "integrate"],
      createdAt: new Date().toISOString(),
    };
    this.nodes.set(node.id, node);
    return node;
  }

  private canSpawn(parent: OrgNodeV10, kind: "submaster" | "worker"): boolean {
    if (parent.status !== "active" && parent.status !== "promoted") return false;
    const master = ["ROOT_MASTER", "DOMAIN_MASTER", "PROJECT_MASTER", "SUB_MASTER", "VERIFICATION_MASTER", "REPAIR_MASTER", "INTEGRATION_MASTER"].includes(parent.role);
    if (!master) return false;
    if (kind === "submaster") return parent.capabilities.includes("spawn_submaster");
    return parent.capabilities.includes("spawn_worker") || parent.capabilities.includes("delegate");
  }

  addAgent(input: { id: string; role: OrgRoleV10; parentId: string; model: string; workspace: string; capabilities?: string[] }): OrgNodeV10 {
    if (this.nodes.has(input.id)) throw new Error(`duplicate agent id: ${input.id}`);
    const parent = this.nodes.get(input.parentId);
    if (!parent) throw new Error(`unknown parent: ${input.parentId}`);
    const isWorker = input.role.includes("WORKER");
    if (!this.canSpawn(parent, isWorker ? "worker" : "submaster")) throw new Error(`${parent.role} cannot spawn ${input.role}`);
    if (isWorker && !input.parentId) throw new Error("worker needs parent");
    // Least privilege: children never inherit paid/secret/network capabilities implicitly.
    const caps = input.capabilities ?? (isWorker ? ["read", "write_workspace", "run_tests"] : ["plan", "delegate", "spawn_worker", "read", "write_workspace"]);
    const node: OrgNodeV10 = {
      id: input.id, role: input.role, parentId: input.parentId, rootId: parent.rootId, model: input.model,
      workspace: input.workspace, status: "active", capabilities: caps, createdAt: new Date().toISOString(),
    };
    this.nodes.set(node.id, node);
    return node;
  }

  /** Promote a worker into a master role, granting specified capabilities (e.g. spawn_worker). */
  promote(agentId: string, newRole: OrgRoleV10, extraCapabilities: string[] = []): OrgNodeV10 {
    const node = this.nodes.get(agentId);
    if (!node) throw new Error(`unknown agent: ${agentId}`);
    if (!node.role.includes("WORKER")) throw new Error("only workers can be promoted");
    if (newRole.includes("WORKER")) throw new Error("promotion target must be a master role");
    const from = node.role;
    node.promotedFrom = from;
    node.role = newRole;
    node.status = "active";
    node.capabilities = Array.from(new Set([...node.capabilities, "plan", "delegate", "spawn_worker", ...extraCapabilities]));
    this.addMessage({ from: "system", to: agentId, type: "PROMOTION", body: `promoted ${from} -> ${newRole}` });
    return node;
  }

  lineage(agentId: string): string[] {
    const path: string[] = [];
    let cur = this.nodes.get(agentId);
    const seen = new Set<string>();
    while (cur) {
      if (seen.has(cur.id)) throw new Error("cycle in lineage");
      seen.add(cur.id);
      path.unshift(cur.id);
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined;
    }
    return path;
  }

  addMessage(input: { from: string; to: string; type: OrgMessageTypeV10; body: string; callId?: string; artifactHash?: string }): OrgMessageV10 {
    if (this.nodes.size && input.from !== "system" && !this.nodes.has(input.from)) throw new Error(`unknown sender ${input.from}`);
    if (this.nodes.size && input.to !== "broadcast" && !this.nodes.has(input.to)) throw new Error(`unknown recipient ${input.to}`);
    const msg: OrgMessageV10 = {
      id: `msg_${++this.msgCounter}`, at: new Date().toISOString(), taskId: this.taskId,
      from: input.from, to: input.to, type: input.type, body: input.body,
      ...(input.callId ? { callId: input.callId } : {}),
      ...(input.artifactHash ? { artifactHash: input.artifactHash } : {}),
    };
    this.messages.push(msg);
    return msg;
  }

  snapshot() {
    return { taskId: this.taskId, nodes: Array.from(this.nodes.values()), messages: [...this.messages] };
  }
}

export function parseJsonObject<T = Record<string, unknown>>(text: string): T {
  const cleaned = String(text ?? "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates: string[] = [];
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(cleaned);
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(cleaned.slice(first, last + 1));
  for (const c of candidates) {
    try { return JSON.parse(c) as T; } catch { /* try next */ }
  }
  throw new Error(`no JSON object found in response: ${cleaned.slice(0, 200)}`);
}

export function writeOrgEvidence(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}
