/**
 * TV7-R-1225: versioned V7 decision contract shared by the Router transport, CLI, bridge and plugin.
 *
 * The V7 notification is advisory data only. It never grants identity, permission, spend or dispatch
 * authority; every caller re-validates trust facts locally. Unknown/legacy payloads are ignored so a
 * V7-unaware or older peer keeps exact V6C behaviour. Default mode is `off`.
 */
export type V7Mode = "off" | "shadow" | "active";
export type V7Decision = "baseline" | "local" | "route" | "hold";

export const V7_RUN = "TV7-1225" as const;
export const V7_CONTRACT_VERSION = "7.0" as const;
export const V7_HANDSHAKE_SCHEMA = "tv7.router_nex_handshake.v1" as const;

export interface V7Notification {
  v: 7;
  run: typeof V7_RUN;
  mode: V7Mode;
  skillId: string | null;
  decision: V7Decision;
  reason: string;
  usageKnown: boolean;
}

export interface V7ParseResult {
  kind: "absent" | "valid" | "legacy_version" | "unknown_version" | "unknown_run" | "unknown_mode" | "malformed";
  ignored: boolean;
  authoritative: false;
  notification: V7Notification | null;
  detail: string;
}

export interface V7PermissionFacts {
  allowed: boolean;
  epoch: number | null;
  aclDigest: string | null;
}

export interface V7IdentityFacts {
  id: string | null;
  authenticated: boolean;
  scope: string | null;
}

export interface V7RevisionFacts {
  current: number | null;
  seen: number | null;
  clean: boolean;
  worktreeDigest: string | null;
  indexTrusted: boolean;
}

export interface V7FileFacts {
  digest: string | null;
  expectedDigest: string | null;
  worktreeDigest: string | null;
  dirty: boolean;
}

export interface V7EvidenceFacts {
  sufficient: boolean;
  kinds: string[];
  missing: string[];
  usageKnown: boolean;
  providerVerifiedUsage: boolean;
  routeRequested: string | null;
  routeVerified: boolean;
}

/**
 * Server/host-owned trust facts. These are never derived from a notification, prompt body, model
 * output or provider text. Missing members are treated as unknown and hold under `active`.
 */
export interface V7TrustedLocalContext {
  identity: V7IdentityFacts | null;
  permission: V7PermissionFacts | null;
  projectId: string | null;
  sessionId: string | null;
  expectedSessionId?: string | null;
  expectedPermissionEpoch?: number | null;
  revision: V7RevisionFacts | null;
  file?: V7FileFacts | null;
  canceled?: boolean;
  alreadyProcessed?: boolean;
  duplicateEvent?: boolean;
  alreadyDispatched?: boolean;
  offline?: boolean;
  coordinatorReachable?: boolean;
  trustedLocalOwnership?: boolean;
  evidence: V7EvidenceFacts | null;
}

export interface V7DecisionOptions {
  /** Server-owned mode. Defaults to environment resolution (off). Ignored from notification claims. */
  mode?: V7Mode;
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional incoming wire notification to sanitize/echo; it never changes mode or authority. */
  incoming?: unknown;
}

export interface V7RollbackInput {
  qualityDegraded?: boolean;
  privacyDegraded?: boolean;
  costDegraded?: boolean;
  latencyDegraded?: boolean;
  currentMode?: V7Mode;
}

export interface V7RollbackResult {
  schema: "tv7.rollback.v1";
  rollbackRequired: boolean;
  reasons: string[];
  rollbackMode: "off";
  featureDefault: "off";
  liveConfigTouched: false;
  activeOnlyInIsolatedTest: true;
}

/**
 * Y09 rollback rule: any quality/privacy/cost/latency degradation requires rolling the affected
 * feature back to `off`. This function never mutates live configuration; it only reports the
 * required safe mode (off) and the default remains off.
 */
export function evaluateV7Rollback(input: V7RollbackInput): V7RollbackResult {
  const reasons: string[] = [];
  if (input.qualityDegraded === true) reasons.push("quality_degraded");
  if (input.privacyDegraded === true) reasons.push("privacy_degraded");
  if (input.costDegraded === true) reasons.push("cost_degraded");
  if (input.latencyDegraded === true) reasons.push("latency_degraded");
  return {
    schema: "tv7.rollback.v1",
    rollbackRequired: reasons.length > 0,
    reasons,
    rollbackMode: "off",
    featureDefault: "off",
    liveConfigTouched: false,
    activeOnlyInIsolatedTest: true,
  };
}

export interface V7DecisionResult {
  schema: "tv7.decision.v1";
  run: typeof V7_RUN;
  contractVersion: typeof V7_CONTRACT_VERSION;
  mode: V7Mode;
  /** True only when the V7 layer is allowed to enforce a hold (active isolated mode). */
  enforced: boolean;
  applies: boolean;
  decision: V7Decision;
  reason: string;
  /** Whether the unchanged V6C path may proceed. Shadow/off are always true here. */
  allowV6C: boolean;
  stop: boolean;
  localAction: "none" | "record" | "allow_local" | "hold";
  extraApiCalls: 0;
  extraReservations: 0;
  doubleWrites: 0;
  newRemoteConnections: 0;
  usageKnown: boolean;
  offline: boolean;
  incoming: V7ParseResult;
  notification: V7Notification | null;
}

const REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const MODES: readonly V7Mode[] = ["off", "shadow", "active"];
const DECISIONS: readonly V7Decision[] = ["baseline", "local", "route", "hold"];

export function safeReason(value: unknown, fallback = "unspecified"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return REASON_RE.test(raw) ? raw : fallback;
}

function safeSkillId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  return SKILL_RE.test(value) ? value : null;
}

export function resolveV7Mode(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicit?: string | null,
): V7Mode {
  const raw = explicit ?? env.MODEL_ROUTER_V7_MODE ?? env.NEX_AP_V7_MODE;
  return raw === "shadow" || raw === "active" || raw === "off" ? raw : "off";
}

export function makeV7Notification(input: {
  mode: V7Mode;
  decision: V7Decision;
  reason: unknown;
  skillId?: string | null;
  usageKnown?: boolean;
}): V7Notification {
  const mode = MODES.includes(input.mode) ? input.mode : "off";
  const decision = DECISIONS.includes(input.decision) ? input.decision : "baseline";
  return {
    v: 7,
    run: V7_RUN,
    mode,
    skillId: safeSkillId(input.skillId ?? null),
    decision,
    reason: safeReason(input.reason, "missing_evidence"),
    usageKnown: input.usageKnown === true,
  };
}

/**
 * Parse an optional wire notification. Older/unknown versions and malformed values are ignored and
 * never produce authority. Even a valid notification carries `authoritative: false`.
 */
export function parseV7Notification(raw: unknown): V7ParseResult {
  const no = (kind: V7ParseResult["kind"], detail: string): V7ParseResult => ({
    kind,
    ignored: true,
    authoritative: false,
    notification: null,
    detail,
  });
  if (raw === undefined || raw === null) return { kind: "absent", ignored: true, authoritative: false, notification: null, detail: "no_v7_field" };
  if (typeof raw !== "object" || Array.isArray(raw)) return no("malformed", "v7_payload_not_object");
  const rec = raw as Record<string, unknown>;
  const v = rec.v;
  if (typeof v !== "number" || !Number.isInteger(v)) return no("malformed", "v7_version_not_integer");
  if (v < 7) return no("legacy_version", `legacy_version_${v}`);
  if (v !== 7) return no("unknown_version", `unknown_version_${v}`);
  if (rec.run !== V7_RUN) return no("unknown_run", "run_label_mismatch");
  if (typeof rec.mode !== "string" || !MODES.includes(rec.mode as V7Mode)) return no("unknown_mode", "mode_not_allowed");
  if (typeof rec.decision !== "string" || !DECISIONS.includes(rec.decision as V7Decision)) return no("malformed", "decision_not_allowed");
  if (typeof rec.reason !== "string" || !REASON_RE.test(rec.reason)) return no("malformed", "reason_not_safe_code");
  if (rec.skillId !== null && (typeof rec.skillId !== "string" || !SKILL_RE.test(rec.skillId))) return no("malformed", "skill_id_not_safe");
  if (typeof rec.usageKnown !== "boolean") return no("malformed", "usage_known_not_boolean");
  return {
    kind: "valid",
    ignored: false,
    authoritative: false,
    notification: {
      v: 7,
      run: V7_RUN,
      mode: rec.mode as V7Mode,
      skillId: rec.skillId as string | null,
      decision: rec.decision as V7Decision,
      reason: rec.reason,
      usageKnown: rec.usageKnown,
    },
    detail: "valid_advisory_only",
  };
}

interface TrustFailure {
  reason: string;
  detail: string;
}

/**
 * Local trust validation. Missing/unknown identity or permission always fails closed. Revision,
 * session, permission-epoch, duplicate/cancel and file content are rechecked on every call.
 */
export function validateTrustedLocal(ctx: V7TrustedLocalContext | null | undefined): { ok: true; offline: boolean } | { ok: false; failure: TrustFailure } {
  if (!ctx || typeof ctx !== "object") return { ok: false, failure: { reason: "identity_unknown", detail: "no_local_context" } };
  const id = ctx.identity;
  if (!id || typeof id.id !== "string" || !id.id.trim() || typeof id.scope !== "string" || !id.scope.trim()) {
    return { ok: false, failure: { reason: "identity_unknown", detail: "identity_missing" } };
  }
  if (id.authenticated !== true) return { ok: false, failure: { reason: "identity_unauthenticated", detail: "identity_not_verified_locally" } };
  const perm = ctx.permission;
  if (!perm || typeof perm.allowed !== "boolean" || perm.epoch === null || !Number.isInteger(perm.epoch) || perm.epoch < 0) {
    return { ok: false, failure: { reason: "permission_unknown", detail: "permission_facts_missing" } };
  }
  if (!perm.allowed) return { ok: false, failure: { reason: "permission_denied", detail: "local_acl_denied" } };
  if (ctx.expectedPermissionEpoch !== undefined && ctx.expectedPermissionEpoch !== null && perm.epoch !== ctx.expectedPermissionEpoch) {
    return { ok: false, failure: { reason: "stale_permission", detail: `epoch_${perm.epoch}_expected_${ctx.expectedPermissionEpoch}` } };
  }
  if (typeof ctx.projectId !== "string" || !ctx.projectId.trim()) return { ok: false, failure: { reason: "project_unknown", detail: "project_missing" } };
  if (typeof ctx.sessionId !== "string" || !ctx.sessionId.trim()) return { ok: false, failure: { reason: "session_unknown", detail: "session_missing" } };
  if (typeof ctx.expectedSessionId === "string" && ctx.expectedSessionId && ctx.sessionId !== ctx.expectedSessionId) {
    return { ok: false, failure: { reason: "wrong_session", detail: "session_mismatch" } };
  }
  if (ctx.canceled === true) return { ok: false, failure: { reason: "canceled", detail: "locally_canceled" } };
  if (ctx.duplicateEvent === true || ctx.alreadyProcessed === true) return { ok: false, failure: { reason: "duplicate_event", detail: "event_already_processed" } };
  if (ctx.alreadyDispatched === true) return { ok: false, failure: { reason: "already_dispatched", detail: "reconcile_before_any_retry" } };
  const rev = ctx.revision;
  if (!rev || rev.current === null || rev.seen === null || !Number.isInteger(rev.current) || !Number.isInteger(rev.seen)) {
    return { ok: false, failure: { reason: "revision_unknown", detail: "revision_missing" } };
  }
  if (rev.seen !== rev.current) return { ok: false, failure: { reason: "stale_revision", detail: `seen_${rev.seen}_current_${rev.current}` } };
  if (typeof rev.worktreeDigest !== "string" || !rev.worktreeDigest.trim()) return { ok: false, failure: { reason: "worktree_unknown", detail: "worktree_digest_missing" } };
  if (rev.clean !== true) return { ok: false, failure: { reason: "dirty_worktree", detail: "evidence_from_dirty_tree_not_equivalent" } };
  const file = ctx.file;
  if (file) {
    if (file.dirty === true) return { ok: false, failure: { reason: "dirty_file", detail: "dirty_content_not_equivalent" } };
    if (!file.digest || !file.expectedDigest || file.digest !== file.expectedDigest) {
      return { ok: false, failure: { reason: "stale_file", detail: "content_digest_mismatch" } };
    }
    if (file.worktreeDigest && file.worktreeDigest !== rev.worktreeDigest) {
      return { ok: false, failure: { reason: "different_worktree", detail: "worktree_digest_mismatch" } };
    }
  }
  const offline = ctx.offline === true;
  if (offline && ctx.trustedLocalOwnership !== true) {
    return { ok: false, failure: { reason: "offline_unverified_ownership", detail: "home_or_coordinator_offline_and_local_ownership_unproven" } };
  }
  return { ok: true, offline };
}

function evidenceDecision(ctx: V7TrustedLocalContext, mode: V7Mode): { decision: V7Decision; reason: string; usageKnown: boolean; localAction: V7DecisionResult["localAction"] } {
  const ev = ctx.evidence;
  if (!ev || ev.sufficient !== true) {
    return { decision: "baseline", reason: "missing_evidence", usageKnown: false, localAction: mode === "active" ? "none" : "record" };
  }
  const kinds = Array.isArray(ev.kinds) ? ev.kinds.filter((k) => typeof k === "string" && REASON_RE.test(k)) : [];
  if (kinds.length === 0) return { decision: "baseline", reason: "missing_evidence", usageKnown: false, localAction: "record" };
  const usageKnown = ev.usageKnown === true && ev.providerVerifiedUsage === true;
  if (ev.routeRequested) {
    if (ev.routeVerified === true) return { decision: "route", reason: "route_locally_verified", usageKnown, localAction: mode === "active" ? "allow_local" : "record" };
    return { decision: "baseline", reason: "route_unverified", usageKnown, localAction: "record" };
  }
  return { decision: "local", reason: "local_evidence_verified", usageKnown, localAction: mode === "active" ? "allow_local" : "record" };
}

/**
 * Evaluate the V7 advisory layer against trusted local facts.
 * - off: no V7 effects at all (exact V6C path).
 * - shadow: records only; never blocks/changes V6C, zero extra calls/reservations/writes.
 * - active: isolated use only; locally unverified identity/permission/revision holds the call.
 */
export function evaluateV7Decision(
  ctx: V7TrustedLocalContext | null | undefined,
  opts: V7DecisionOptions = {},
): V7DecisionResult {
  const mode = opts.mode ?? resolveV7Mode(opts.env ?? process.env);
  const incoming = parseV7Notification(opts.incoming);
  const base = {
    schema: "tv7.decision.v1" as const,
    run: V7_RUN,
    contractVersion: V7_CONTRACT_VERSION,
    mode,
    extraApiCalls: 0 as const,
    extraReservations: 0 as const,
    doubleWrites: 0 as const,
    newRemoteConnections: 0 as const,
    incoming,
  };
  if (mode === "off") {
    return {
      ...base,
      enforced: false,
      applies: false,
      decision: "baseline",
      reason: "v7_off",
      allowV6C: true,
      stop: false,
      localAction: "none",
      usageKnown: false,
      offline: ctx?.offline === true,
      notification: null,
    };
  }
  const trust = validateTrustedLocal(ctx);
  if (!trust.ok) {
    const hold: V7DecisionResult = {
      ...base,
      enforced: mode === "active",
      applies: true,
      decision: "hold",
      reason: trust.failure.reason,
      allowV6C: mode !== "active",
      stop: mode === "active",
      localAction: mode === "active" ? "hold" : "record",
      usageKnown: false,
      offline: ctx?.offline === true,
      notification: makeV7Notification({ mode, decision: "hold", reason: trust.failure.reason, usageKnown: false }),
    };
    return hold;
  }
  const ev = evidenceDecision(ctx as V7TrustedLocalContext, mode);
  const enforced = mode === "active";
  const notification = makeV7Notification({
    mode,
    decision: ev.decision,
    reason: ev.reason,
    usageKnown: ev.usageKnown,
  });
  return {
    ...base,
    enforced,
    applies: true,
    decision: ev.decision,
    reason: ev.reason,
    allowV6C: true,
    stop: false,
    localAction: ev.localAction,
    usageKnown: ev.usageKnown,
    offline: trust.offline,
    notification,
  };
}
