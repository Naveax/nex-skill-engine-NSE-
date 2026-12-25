/**
 * TV8-R-1225: durable, versioned, atomic local task-boundary memory.
 * Sensitive payloads are represented only by safe local references (id/digest/bytes); summaries
 * never grant authority. Restore always revalidates permission, file, source/revision and test
 * evidence against trusted local facts. No network, no OpenCode DB write, no live config.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const TASK_MEMORY_VERSION = 1 as const;
export const DEFAULT_TASK_TOKEN_BUDGET = 30000;
export const SUGGESTED_TASK_TOKEN_FLOOR = 15000;

export interface SafeLocalRef {
  kind: "local-ref";
  id: string;
  label: string;
  digest: string;
  bytes: number;
}

export interface TestEvidenceRef {
  name: string;
  passed: boolean;
  digest: string;
  revision: number;
}

export interface TaskBoundaryRecord {
  schema: "tv8.taskBoundary.v1";
  version: 1;
  taskId: string;
  projectId: string;
  worktreeDigest: string;
  head: string;
  dirtyDigest: string;
  permissionScope: string;
  permissionEpoch: number;
  userConstraints: string[];
  acceptanceCriteria: string[];
  decisions: string[];
  editedSymbols: string[];
  testEvidence: TestEvidenceRef[];
  failures: string[];
  nextJob: string;
  safeRefs: SafeLocalRef[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  revision: number;
  previousTaskId: string | null;
}

export interface MemoryTrust {
  identityVerified: boolean;
  permissionAllowed: boolean;
  permissionScope: string;
  permissionEpoch: number;
  projectId: string;
  worktreeDigest: string;
  head: string;
  dirtyDigest: string;
}

export interface TaskBoundaryInput {
  taskId: string;
  projectId?: string;
  worktreeDigest?: string;
  head?: string;
  dirtyDigest?: string;
  permissionScope?: string;
  permissionEpoch?: number;
  userConstraints?: string[];
  acceptanceCriteria?: string[];
  decisions?: string[];
  editedSymbols?: string[];
  testEvidence?: TestEvidenceRef[];
  failures?: string[];
  nextJob?: string;
  safeRefs?: SafeLocalRef[];
  previousTaskId?: string | null;
  revision?: number;
  /** Mandatory text that must fit the budget (e.g. critical constraints/tests/next job). */
  mandatoryTexts?: string[];
  budgetTokens?: number;
  ttlMs?: number | null;
}

export interface BoundaryPlan {
  ok: boolean;
  code: string;
  record: TaskBoundaryRecord | null;
  estimatedTokens: number;
  mandatoryTokens: number;
  budgetTokens: number;
  padded: false;
  truncated: false;
}

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/** Deterministic digest of the non-sensitive source/revision boundary fields for restore checks. */
export function taskSourceDigest(record: Pick<TaskBoundaryRecord, "taskId" | "projectId" | "worktreeDigest" | "head" | "dirtyDigest" | "editedSymbols" | "acceptanceCriteria">): string {
  return createHash("sha256").update(JSON.stringify({
    taskId: record.taskId, projectId: record.projectId, worktreeDigest: record.worktreeDigest, head: record.head,
    dirtyDigest: record.dirtyDigest, editedSymbols: record.editedSymbols, acceptanceCriteria: record.acceptanceCriteria,
  })).digest("hex");
}

function isSafeTextArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function makeSafeRef(content: string, label: string): SafeLocalRef {
  const digest = createHash("sha256").update(content).digest("hex");
  return { kind: "local-ref", id: `ref-${digest.slice(0, 16)}`, label: label.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 48), digest, bytes: Buffer.byteLength(content, "utf8") };
}

/** Prepare a boundary record without padding small inputs; reject when mandatory info exceeds budget. */
export function planTaskBoundary(input: TaskBoundaryInput, now = Date.now()): BoundaryPlan {
  const budgetTokens = Math.max(1, Math.min(30000, Math.floor(Number.isFinite(input.budgetTokens) ? (input.budgetTokens as number) : DEFAULT_TASK_TOKEN_BUDGET)));
  const mandatoryTexts = Array.isArray(input.mandatoryTexts) ? input.mandatoryTexts.filter((x) => typeof x === "string") : [];
  const mandatoryTokens = estimateTokens(JSON.stringify(mandatoryTexts));
  const baseRecord: TaskBoundaryRecord = {
    schema: "tv8.taskBoundary.v1",
    version: TASK_MEMORY_VERSION,
    taskId: typeof input.taskId === "string" && input.taskId.trim() ? input.taskId.trim().slice(0, 120) : "",
    projectId: typeof input.projectId === "string" ? input.projectId.slice(0, 120) : "",
    worktreeDigest: typeof input.worktreeDigest === "string" ? input.worktreeDigest : "",
    head: typeof input.head === "string" ? input.head.slice(0, 120) : "",
    dirtyDigest: typeof input.dirtyDigest === "string" ? input.dirtyDigest : "",
    permissionScope: typeof input.permissionScope === "string" ? input.permissionScope.slice(0, 120) : "",
    permissionEpoch: Number.isInteger(input.permissionEpoch) && (input.permissionEpoch as number) >= 0 ? (input.permissionEpoch as number) : 0,
    userConstraints: isSafeTextArray(input.userConstraints) ? input.userConstraints.slice(0, 64) : [],
    acceptanceCriteria: isSafeTextArray(input.acceptanceCriteria) ? input.acceptanceCriteria.slice(0, 64) : [],
    decisions: isSafeTextArray(input.decisions) ? input.decisions.slice(0, 64) : [],
    editedSymbols: isSafeTextArray(input.editedSymbols) ? input.editedSymbols.slice(0, 64) : [],
    testEvidence: Array.isArray(input.testEvidence) ? input.testEvidence.filter((t) => t && typeof t.name === "string" && typeof t.digest === "string").map((t) => ({ name: t.name.slice(0, 120), passed: t.passed === true, digest: t.digest.slice(0, 80), revision: Number.isInteger(t.revision) ? t.revision : 0 })).slice(0, 64) : [],
    failures: isSafeTextArray(input.failures) ? input.failures.slice(0, 64) : [],
    nextJob: typeof input.nextJob === "string" ? input.nextJob.slice(0, 200) : "",
    safeRefs: Array.isArray(input.safeRefs) ? input.safeRefs.filter((r) => r && r.kind === "local-ref" && typeof r.id === "string" && typeof r.digest === "string").slice(0, 64).map((r) => ({ kind: "local-ref" as const, id: r.id.slice(0, 80), label: String(r.label ?? "").slice(0, 48), digest: r.digest.slice(0, 80), bytes: Math.max(0, Math.floor(Number(r.bytes) || 0)) })) : [],
    createdAt: now,
    updatedAt: now,
    expiresAt: typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0 ? now + Math.floor(input.ttlMs) : null,
    revision: Number.isInteger(input.revision) && (input.revision as number) >= 0 ? (input.revision as number) : 1,
    previousTaskId: typeof input.previousTaskId === "string" ? input.previousTaskId.slice(0, 120) : null,
  };
  if (!baseRecord.taskId) return { ok: false, code: "TASK_ID_REQUIRED", record: null, estimatedTokens: 0, mandatoryTokens, budgetTokens, padded: false, truncated: false };
  if (mandatoryTokens > budgetTokens) return { ok: false, code: "MANDATORY_INFO_EXCEEDS_BUDGET", record: null, estimatedTokens: 0, mandatoryTokens, budgetTokens, padded: false, truncated: false };
  const estimatedTokens = estimateTokens(JSON.stringify(baseRecord));
  if (estimatedTokens > budgetTokens) return { ok: false, code: "RECORD_EXCEEDS_BUDGET", record: null, estimatedTokens, mandatoryTokens, budgetTokens, padded: false, truncated: false };
  return { ok: true, code: estimatedTokens > SUGGESTED_TASK_TOKEN_FLOOR ? "PLANNED_FULL" : "PLANNED_COMPACT_NO_PADDING", record: baseRecord, estimatedTokens, mandatoryTokens, budgetTokens, padded: false, truncated: false };
}

export class TaskMemoryStore {
  private readonly filePath: string;
  private readonly now: () => number;

  constructor(filePath: string, opts: { now?: () => number } = {}) {
    this.filePath = filePath;
    this.now = opts.now ?? Date.now;
  }

  static safeReference(content: string, label: string): SafeLocalRef {
    return makeSafeRef(content, label);
  }

  private load(): { schema: "tv8.taskMemoryStore.v1"; version: 1; tasks: Record<string, TaskBoundaryRecord> } {
    if (!existsSync(this.filePath)) return { schema: "tv8.taskMemoryStore.v1", version: 1, tasks: {} };
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      const rec = parsed && typeof parsed === "object" ? (parsed as { tasks?: unknown }) : null;
      if (parsed && typeof parsed === "object" && (parsed as { schema?: string }).schema === "tv8.taskMemoryStore.v1" && rec?.tasks && typeof rec.tasks === "object" && !Array.isArray(rec.tasks)) {
        return parsed as { schema: "tv8.taskMemoryStore.v1"; version: 1; tasks: Record<string, TaskBoundaryRecord> };
      }
    } catch { /* corrupt store is handled as empty, caller receives explicit save error if needed */ }
    return { schema: "tv8.taskMemoryStore.v1", version: 1, tasks: {} };
  }

  private saveAtomic(data: unknown): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
      renameSync(tmp, this.filePath);
    } catch (error) {
      try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  save(record: TaskBoundaryRecord, trust: MemoryTrust): { ok: boolean; code: string; record?: TaskBoundaryRecord } {
    if (!trust || trust.identityVerified !== true || trust.permissionAllowed !== true) return { ok: false, code: "UNTRUSTED_BOUNDARY" };
    if (record.projectId !== trust.projectId || record.permissionScope !== trust.permissionScope || record.permissionEpoch !== trust.permissionEpoch) return { ok: false, code: "BOUNDARY_TRUST_MISMATCH" };
    if (record.worktreeDigest !== trust.worktreeDigest || record.head !== trust.head || record.dirtyDigest !== trust.dirtyDigest) return { ok: false, code: "BOUNDARY_CONTEXT_MISMATCH" };
    const data = this.load();
    const now = this.now();
    const stored: TaskBoundaryRecord = { ...record, updatedAt: now };
    data.tasks[stored.taskId] = stored;
    this.saveAtomic(data);
    return { ok: true, code: "SAVED_ATOMIC", record: stored };
  }

  get(taskId: string, opts: { includeExpired?: boolean } = {}): TaskBoundaryRecord | null {
    const rec = this.load().tasks[taskId] ?? null;
    if (!rec) return null;
    if (!opts.includeExpired && typeof rec.expiresAt === "number" && this.now() >= rec.expiresAt) return null;
    return rec;
  }

  list(): TaskBoundaryRecord[] {
    const now = this.now();
    return Object.values(this.load().tasks).filter((r) => typeof r.expiresAt !== "number" || now < r.expiresAt);
  }

  deleteTask(taskId: string): boolean {
    const data = this.load();
    if (!(taskId in data.tasks)) return false;
    delete data.tasks[taskId];
    this.saveAtomic(data);
    return true;
  }

  prune(now = this.now()): string[] {
    const data = this.load();
    const removed: string[] = [];
    for (const [id, rec] of Object.entries(data.tasks)) {
      if (typeof rec.expiresAt === "number" && now >= rec.expiresAt) {
        delete data.tasks[id];
        removed.push(id);
      }
    }
    if (removed.length) this.saveAtomic(data);
    return removed;
  }

  /** Content-free summary; summary fields are data only and never authority. */
  summarize(record: TaskBoundaryRecord): {
    schema: "tv8.memorySummary.v1"; taskId: string; version: number; revision: number; estimatedTokens: number;
    constraints: number; acceptanceCriteria: number; decisions: number; editedSymbols: number; tests: number; failures: number;
    safeRefIds: string[]; nextJob: string; authority: false; canGrantPermission: false; canGrantSpend: false; expiresAt: number | null;
  } {
    return {
      schema: "tv8.memorySummary.v1", taskId: record.taskId, version: record.version, revision: record.revision,
      estimatedTokens: estimateTokens(JSON.stringify(record)), constraints: record.userConstraints.length,
      acceptanceCriteria: record.acceptanceCriteria.length, decisions: record.decisions.length, editedSymbols: record.editedSymbols.length,
      tests: record.testEvidence.length, failures: record.failures.length, safeRefIds: record.safeRefs.map((r) => r.id),
      nextJob: record.nextJob.slice(0, 120), authority: false, canGrantPermission: false, canGrantSpend: false, expiresAt: record.expiresAt,
    };
  }

  /** Restore only after re-verifying permission, files, source/revision and test evidence. */
  restore(taskId: string, trust: MemoryTrust, evidence: { fileDigests?: Record<string, string>; sourceDigest?: string; testEvidence?: Array<{ name: string; passed: boolean; digest: string; revision: number }> }): {
    ok: boolean; code: string; record: TaskBoundaryRecord | null; authority: false;
    checks: { permission: boolean; file: boolean; revision: boolean; source: boolean; testEvidence: boolean };
  } {
    const rec = this.get(taskId);
    const checks = { permission: false, file: false, revision: false, source: false, testEvidence: false };
    if (!rec) return { ok: false, code: "NOT_FOUND_OR_EXPIRED", record: null, authority: false, checks };
    if (!trust || trust.identityVerified !== true || trust.permissionAllowed !== true || trust.permissionScope !== rec.permissionScope || trust.permissionEpoch !== rec.permissionEpoch || trust.projectId !== rec.projectId) {
      return { ok: false, code: "PERMISSION_REVALIDATION_FAILED", record: rec, authority: false, checks };
    }
    checks.permission = true;
    const fileDigests = evidence?.fileDigests ?? {};
    const fileDigestValues = Object.values(fileDigests);
    const fileRefs = rec.safeRefs.filter((r) => r.label.startsWith("file:"));
    checks.file = fileRefs.every((r) => fileDigestValues.includes(r.digest));
    if (!checks.file) return { ok: false, code: "FILE_EVIDENCE_CHANGED", record: rec, authority: false, checks };
    checks.revision = trust.worktreeDigest === rec.worktreeDigest && trust.head === rec.head && trust.dirtyDigest === rec.dirtyDigest;
    if (!checks.revision) return { ok: false, code: "REVISION_OR_WORKTREE_CHANGED", record: rec, authority: false, checks };
    checks.source = typeof evidence?.sourceDigest === "string" && evidence.sourceDigest === taskSourceDigest(rec);
    if (!checks.source) return { ok: false, code: "SOURCE_DIGEST_MISMATCH", record: rec, authority: false, checks };
    const currentTests = evidence?.testEvidence ?? [];
    checks.testEvidence = rec.testEvidence.length > 0
      ? rec.testEvidence.every((stored) => currentTests.some((cur) => cur.name === stored.name && cur.passed === true && cur.digest === stored.digest && cur.revision === stored.revision))
      : currentTests.length > 0;
    if (!checks.testEvidence) return { ok: false, code: "TEST_EVIDENCE_CHANGED", record: rec, authority: false, checks };
    return { ok: true, code: "RESTORED_REVALIDATED", record: rec, authority: false, checks };
  }
}
