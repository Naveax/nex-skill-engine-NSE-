/**
 * TV6C-R-1225: trusted, server-owned snapshot store for the opt-in V6 gateway guard.
 * Binds a snapshot record to taskId + requestId + revision + project + paymentScope and rejects:
 * missing/corrupt store, stale/future/changed records, overlong TTL, wrong task/revision/project,
 * and untrusted client price/permission claims in request metadata. Only locally supplied lookup keys
 * are read from the request; all authorization, price, scope and revision facts come from the store.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RouterSnapshot } from "./decision.ts";

export interface TrustedSnapshotRecord {
  taskId: string;
  requestId: string;
  revision: number;
  project: string;
  scope: string;
  paymentScope: string;
  observedAt: number;
  expiresAt: number;
  snapshot: RouterSnapshot;
}

export interface TrustedSnapshotStore {
  schema: "tv6.trustedSnapshotStore.v1";
  storeVersion?: string;
  records: TrustedSnapshotRecord[];
}

export interface SnapshotRequestLike {
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SnapshotLoadResult {
  ok: boolean;
  store?: TrustedSnapshotStore;
  reason?: string;
}

const CLIENT_CLAIM_FIELDS = [
  "price",
  "pricing",
  "pricePerMillion",
  "inputPrice",
  "outputPrice",
  "ceiling",
  "maxPrice",
  "paid",
  "paidAuthorized",
  "permission",
  "guard",
  "allowed",
  "snapshot",
  "authorization",
  "quotaOverride",
] as const;

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function loadTrustedSnapshotStore(filePath: string): SnapshotLoadResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, reason: "V6_SNAPSHOT_STORE_MISSING_OR_UNREADABLE" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "V6_SNAPSHOT_STORE_INVALID_JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "V6_SNAPSHOT_STORE_INVALID" };
  const obj = parsed as Partial<TrustedSnapshotStore>;
  if (obj.schema !== "tv6.trustedSnapshotStore.v1" || !Array.isArray(obj.records)) return { ok: false, reason: "V6_SNAPSHOT_STORE_SCHEMA_MISMATCH" };
  if (obj.records.length > 512) return { ok: false, reason: "V6_SNAPSHOT_STORE_TOO_MANY_RECORDS" };
  for (const record of obj.records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) return { ok: false, reason: "V6_SNAPSHOT_RECORD_INVALID" };
    if (!asString(record.taskId) || !asString(record.requestId) || !isInt(record.revision) || record.revision < 1 || !asString(record.project) || !asString(record.scope) || !asString(record.paymentScope)) {
      return { ok: false, reason: "V6_SNAPSHOT_RECORD_IDENTITY_INVALID" };
    }
    if (!isInt(record.observedAt) || !isInt(record.expiresAt) || record.expiresAt <= record.observedAt) return { ok: false, reason: "V6_SNAPSHOT_RECORD_TIME_INVALID" };
    if (!record.snapshot || typeof record.snapshot !== "object") return { ok: false, reason: "V6_SNAPSHOT_RECORD_SNAPSHOT_INVALID" };
  }
  return { ok: true, store: obj as TrustedSnapshotStore };
}

export interface TrustedSnapshotProviderOptions {
  filePath: string;
  now?: () => number;
  /** Maximum allowed TTL for a record (default 10 minutes). */
  maxTtlMs?: number;
  /** Small allowed clock skew only for future-observed rejection (default 1000 ms). */
  clockSkewMs?: number;
  /** Optional max age from observedAt to now independent of expiresAt (defaults to maxTtlMs). */
  maxAgeMs?: number;
}

/**
 * Returns a server-owned snapshot provider. Any failure throws a typed V6_SNAPSHOT_* error:
 * observe mode treats this as non-blocking observation loss; isolated mode fails closed.
 */
export function createTrustedSnapshotProvider(options: TrustedSnapshotProviderOptions): (req: SnapshotRequestLike, ctx: { now: number; requestId?: string | null }) => RouterSnapshot {
  const nowFn = options.now ?? Date.now;
  const maxTtlMs = Math.max(1, options.maxTtlMs ?? 10 * 60_000);
  const maxAgeMs = Math.max(1, options.maxAgeMs ?? maxTtlMs);
  const skewMs = Math.max(0, options.clockSkewMs ?? 1000);
  const seenDigestByRequest = new Map<string, string>();
  return function trustedSnapshot(req: SnapshotRequestLike, _ctx: { now: number; requestId?: string | null }): RouterSnapshot {
    const metadata = req.metadata && typeof req.metadata === "object" ? req.metadata : {};
    for (const field of CLIENT_CLAIM_FIELDS) {
      if (Object.hasOwn(metadata, field)) throw Error("V6_UNTRUSTED_CLIENT_CLAIM_FIELD");
    }
    const taskId = asString(metadata.taskId);
    const project = asString(metadata.projectId);
    const paymentScope = asString(metadata.paymentScope);
    const revision = metadata.revision;
    const requestId = asString(req.requestId) ?? asString(metadata.requestId);
    if (!taskId || !project || !paymentScope || !isInt(revision) || revision < 1 || !requestId) throw Error("V6_SNAPSHOT_IDENTITY_REQUIRED");
    const loaded = loadTrustedSnapshotStore(options.filePath);
    if (!loaded.ok || !loaded.store) throw Error(loaded.reason ?? "V6_SNAPSHOT_STORE_INVALID");
    const now = typeof _ctx.now === "number" && Number.isFinite(_ctx.now) ? _ctx.now : nowFn();
    const key = JSON.stringify([taskId, requestId, revision, project, paymentScope]);
    const record = loaded.store.records.find(
      (r) => r.taskId === taskId && r.requestId === requestId && r.revision === revision && r.project === project && r.paymentScope === paymentScope,
    );
    if (!record) throw Error("V6_SNAPSHOT_NOT_FOUND_FOR_REQUEST");
    const digest = createHash("sha256").update(JSON.stringify(record.snapshot)).digest("hex");
    const prior = seenDigestByRequest.get(key);
    if (prior !== undefined && prior !== digest) throw Error("V6_SNAPSHOT_CHANGED_FOR_SAME_REQUEST");
    if (prior === undefined) {
      if (seenDigestByRequest.size >= 512) seenDigestByRequest.clear();
      seenDigestByRequest.set(key, digest);
    }
    if (record.observedAt > now + skewMs) throw Error("V6_SNAPSHOT_FUTURE");
    if (record.expiresAt <= now) throw Error("V6_SNAPSHOT_EXPIRED");
    if (record.expiresAt - record.observedAt > maxTtlMs) throw Error("V6_SNAPSHOT_TTL_TOO_LONG");
    if (now - record.observedAt > maxAgeMs) throw Error("V6_SNAPSHOT_TOO_OLD");
    const snapshot = structuredClone(record.snapshot);
    if (snapshot.task !== taskId || snapshot.project !== project || snapshot.rev !== revision || snapshot.current !== revision || snapshot.scope !== record.scope) {
      throw Error("V6_SNAPSHOT_IDENTITY_MISMATCH");
    }
    if (typeof snapshot.now !== "number" || !Number.isFinite(snapshot.now) || snapshot.now > now + skewMs) throw Error("V6_SNAPSHOT_TIME_INVALID");
    return snapshot;
  };
}
