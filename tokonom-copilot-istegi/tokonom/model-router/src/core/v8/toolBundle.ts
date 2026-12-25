/**
 * TV8-R-1225: single typed read-only tool bundle for V7 code graph / test impact / status /
 * diagnostics. Dependency levels and concurrency follow core/policy.bundle (max 4 per level;
 * weak PC 2). Every sub-step revalidates local authority and consistent snapshot/revision/symbol;
 * changed snapshot aborts without continuing stale results. Real errors are surfaced (never
 * masked), output is bounded by priority/location/error/recall references, and prevented model
 * turns are reported only when turn evidence is verified (otherwise UNKNOWN/null).
 */
import { bundle as bundlePolicy, type BundleOp } from "./policy.ts";

export interface BundleTrust {
  identityVerified: boolean;
  permissionAllowed: boolean;
  permissionEpoch: number;
  projectId: string;
  scope: string;
  revision: number;
  symbol: string;
  snapshotDigest: string;
}

export interface BundleOpInput extends BundleOp {
  payload?: unknown;
}

export interface BundleRequest {
  bundleId: string;
  revision: number;
  symbol: string;
  ops: BundleOpInput[];
  maxOutputTokens?: number;
  weakPc?: boolean;
}

export interface BundleHandlerResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  errorCode?: string;
  location?: { file?: string; start?: number; end?: number };
  recallRef?: string;
  priority?: number;
}

export type BundleHandler = (op: BundleOpInput, trust: BundleTrust) => Promise<BundleHandlerResult> | BundleHandlerResult;

export interface ToolBundleDeps {
  trust: BundleTrust;
  /** Revalidate local authority/snapshot before each substep. Return null when verification fails. */
  revalidate: (op: BundleOpInput) => Promise<BundleTrust | null> | BundleTrust | null;
  handlers: Partial<Record<string, BundleHandler>>;
  turnsEvidence?: { verified: boolean; preventedModelTurns?: number | null };
}

export interface BundleResultItem {
  id: number;
  kind: string;
  ok: true;
  value?: unknown;
  location?: { file?: string; start?: number; end?: number };
  recallRef?: string;
  priority: number;
  tokens: number;
  truncated?: boolean;
}

export interface BundleFailure {
  id: number;
  kind: string;
  ok: false;
  errorCode: string;
  error: string;
}

export interface ToolBundleResult {
  schema: "tv8.toolBundle.v1";
  ok: boolean;
  code: string;
  bundleId: string;
  groups: number[][];
  results: BundleResultItem[];
  failures: BundleFailure[];
  partial: boolean;
  stale: boolean;
  counters: { opsRequested: number; opsExecuted: number; opsFailed: number; opsSkipped: number; handlerCalls: number; maxConcurrency: number; outputTruncated: boolean; errorsMasked: 0 };
  modelTurnsSaved: number | null;
  modelTurnsSavedStatus: "VERIFIED_EVIDENCE" | "UNKNOWN";
  rawCommandsAllowed: false;
  rawContentStored: false;
}

const TRUST_FIELDS: readonly (keyof BundleTrust)[] = ["identityVerified", "permissionAllowed", "permissionEpoch", "projectId", "scope", "revision", "symbol", "snapshotDigest"];

function trustValid(t: BundleTrust | null | undefined): t is BundleTrust {
  return !!t && t.identityVerified === true && t.permissionAllowed === true && Number.isInteger(t.permissionEpoch) && t.permissionEpoch >= 0 &&
    typeof t.projectId === "string" && t.projectId.length > 0 && typeof t.scope === "string" && t.scope.length > 0 &&
    Number.isInteger(t.revision) && typeof t.symbol === "string" && t.symbol.length > 0 && typeof t.snapshotDigest === "string" && t.snapshotDigest.length > 0;
}

function sameTrust(a: BundleTrust, b: BundleTrust): boolean {
  for (const k of TRUST_FIELDS) if (a[k] !== b[k]) return false;
  return true;
}

function estTokens(v: unknown): number {
  try { return Math.ceil(Buffer.byteLength(JSON.stringify(v ?? null), "utf8") / 4); } catch { return 0; }
}

function modelTurnsEvidence(deps: ToolBundleDeps): { value: number | null; status: "VERIFIED_EVIDENCE" | "UNKNOWN" } {
  const ev = deps.turnsEvidence;
  if (ev && ev.verified === true && typeof ev.preventedModelTurns === "number" && Number.isFinite(ev.preventedModelTurns) && ev.preventedModelTurns >= 0) {
    return { value: Math.floor(ev.preventedModelTurns), status: "VERIFIED_EVIDENCE" };
  }
  return { value: null, status: "UNKNOWN" };
}

/**
 * Execute one typed bundle. Topological groups come from policy.bundle; independent ops in a
 * level run concurrently (bounded) while dependents wait. Any authority/snapshot change aborts
 * the whole response without returning stale results.
 */
export async function executeToolBundle(request: BundleRequest, deps: ToolBundleDeps): Promise<ToolBundleResult> {
  const maxOutputTokens = Math.max(64, Math.min(16000, Math.floor(request.maxOutputTokens ?? 4000)));
  const maxConcurrency = request.weakPc === true ? 2 : 4;
  const counters = { opsRequested: request.ops?.length ?? 0, opsExecuted: 0, opsFailed: 0, opsSkipped: 0, handlerCalls: 0, maxConcurrency, outputTruncated: false, errorsMasked: 0 as const };
  const base: ToolBundleResult = {
    schema: "tv8.toolBundle.v1", ok: false, code: "BUNDLE_NOT_RUN", bundleId: String(request.bundleId ?? ""), groups: [], results: [], failures: [],
    partial: false, stale: false, counters, modelTurnsSaved: null, modelTurnsSavedStatus: "UNKNOWN", rawCommandsAllowed: false, rawContentStored: false,
  };
  if (!trustValid(deps.trust)) return { ...base, code: "HOLD_UNVERIFIED_AUTHORITY" };
  const trust = deps.trust;
  if (request.revision !== trust.revision || request.symbol !== trust.symbol) return { ...base, code: "HOLD_SNAPSHOT_MISMATCH" };
  const groups = bundlePolicy(request.ops);
  if (!groups) return { ...base, code: "BUNDLE_POLICY_REJECTED" };
  const opsById = new Map<number, BundleOpInput>();
  for (const op of request.ops) opsById.set(op.id, op);
  const results: BundleResultItem[] = [];
  const failures: BundleFailure[] = [];
  const failedIds = new Set<number>();
  const skippedIds = new Set<number>();
  let stale = false;
  let staleReason = "";
  const evidence = modelTurnsEvidence(deps);

  for (const group of groups) {
    if (stale) break;
    for (let i = 0; i < group.length; i += maxConcurrency) {
      if (stale) break;
      const chunk = group.slice(i, i + maxConcurrency);
      const runOp = async (id: number): Promise<void> => {
        if (stale) return;
        const op = opsById.get(id) as BundleOpInput;
        const failedDep = op.after?.find((d) => failedIds.has(d) || skippedIds.has(d));
        if (failedDep !== undefined) {
          skippedIds.add(id);
          counters.opsSkipped += 1;
          failures.push({ id, kind: op.kind, ok: false, errorCode: "DEPENDENCY_FAILED", error: `dependency ${failedDep} failed; dependent op not executed` });
          return;
        }
        let reval: BundleTrust | null = null;
        try { reval = await deps.revalidate(op); } catch { reval = null; }
        if (!reval || !sameTrust(trust, reval)) {
          stale = true;
          staleReason = "TRUST_OR_SNAPSHOT_CHANGED";
          return;
        }
        const handler = deps.handlers[op.kind];
        if (typeof handler !== "function") {
          failedIds.add(id);
          counters.opsFailed += 1;
          failures.push({ id, kind: op.kind, ok: false, errorCode: "HANDLER_UNAVAILABLE", error: `no authorized local handler for ${op.kind}` });
          return;
        }
        counters.handlerCalls += 1;
        let out: BundleHandlerResult;
        try {
          out = await handler(op, trust);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          out = { ok: false, errorCode: "HANDLER_EXCEPTION", error: msg.slice(0, 200) };
        }
        if (!out || out.ok !== true) {
          failedIds.add(id);
          counters.opsFailed += 1;
          failures.push({ id, kind: op.kind, ok: false, errorCode: out?.errorCode ?? "HANDLER_ERROR", error: String(out?.error ?? "handler failed").slice(0, 240) });
          return;
        }
        counters.opsExecuted += 1;
        const value = out.value;
        results.push({
          id, kind: op.kind, ok: true, value,
          ...(out.location ? { location: out.location } : {}),
          ...(out.recallRef ? { recallRef: out.recallRef } : {}),
          priority: Number.isFinite(out.priority) ? (out.priority as number) : 0,
          tokens: estTokens(value),
        });
      };
      if (chunk.length === 1) await runOp(chunk[0] as number);
      else await Promise.all(chunk.map((id) => runOp(id)));
    }
  }
  if (stale) {
    return { ...base, code: staleReason || "STALE_SNAPSHOT", groups, results: [], failures, stale: true, partial: true, modelTurnsSaved: evidence.value, modelTurnsSavedStatus: evidence.status };
  }
  // Bound output: failures are always kept in full; successful results sorted by priority and trimmed to budget.
  results.sort((a, b) => b.priority - a.priority || a.id - b.id);
  let total = results.reduce((n, r) => n + r.tokens, 0);
  if (total > maxOutputTokens) {
    counters.outputTruncated = true;
    const kept: BundleResultItem[] = [];
    let used = 0;
    for (const r of results) {
      if (used + r.tokens <= maxOutputTokens) {
        kept.push(r);
        used += r.tokens;
      } else {
        // Keep location/recall reference/priority metadata but omit oversized value; mark truncated.
        const metaOnly: BundleResultItem = { id: r.id, kind: r.kind, ok: true, priority: r.priority, tokens: 0, truncated: true, ...(r.location ? { location: r.location } : {}), ...(r.recallRef ? { recallRef: r.recallRef } : {}) };
        kept.push(metaOnly);
      }
    }
    results.length = 0;
    results.push(...kept);
  }
  results.sort((a, b) => a.id - b.id);
  const ok = failures.length === 0 && skippedIds.size === 0;
  return {
    ...base, ok,
    code: ok ? "BUNDLE_OK" : "BUNDLE_PARTIAL_FAILURE",
    groups, results, failures, partial: !ok, stale: false,
    counters, modelTurnsSaved: evidence.value, modelTurnsSavedStatus: evidence.status,
  };
}
