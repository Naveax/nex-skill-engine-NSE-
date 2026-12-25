/**
 * V7 operational-failure diagnosis.
 *
 * Reads persisted benchmark rows and assigns a root cause + safe recovery action. It never deletes
 * failed runs and never reclassifies a failed solution as a quality pass: verified passes remain
 * quality passes even when the agent process timed out or errored, while operational incidents
 * (timeout / provider error) are still reported separately.
 */

export type FailureRootCause =
  | "pass_after_timeout" // verifier passed, process exceeded timeout
  | "timeout_incomplete" // process timed out, verifier failed/not run
  | "provider_route_blocked" // free route blocked (e.g. OpenCode Go active / free limit)
  | "provider_overloaded" // provider overloaded / rate limited (transient)
  | "empty_response" // provider returned empty response after retries
  | "provider_transport_other" // other provider/agent transport failure
  | "verify_failed_assertion"
  | "verify_failed_compile"
  | "verify_failed_runtime"
  | "verify_failed_other"
  | "unverified";

export type RecoveryDisposition =
  | "accept_verified_workspace" // tests passed; record operational timeout and accept quality
  | "retry_higher_timeout" // unfinished due to timeout; rerun with larger timeout
  | "fallback_model" // free-route/access block; switch to another eligible model
  | "retry_once_transient" // overload/empty/transient provider error; one bounded retry
  | "no_retry_quality" // wrong solution; do not waste retries on same model, escalate/route
  | "increase_effort_or_route"; // compile/runtime/assertion quality failure

export interface FailureDiagnosis {
  rootCause: FailureRootCause;
  operational: boolean;
  qualityPass: boolean;
  retriable: boolean;
  disposition: RecoveryDisposition;
  detail: string;
}

export interface FailureRowInput {
  taskId?: string | null;
  model?: string | null;
  variant?: string | null;
  split?: string | null;
  errorClass?: string | null;
  errorDetail?: string | null;
  failureSignature?: string | null;
  evidence?: string | null;
  meta?: any;
}

function parseMeta(raw: any): any {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

/** Normalize actualModel/requestedModel from OpenCode session info. OpenCode appends `#default` to models without variants. */
export function normalizeActualModel(actual: string | undefined | null, requested: string | undefined | null): string | null {
  if (!actual) return null;
  const req = String(requested ?? "");
  let a = String(actual);
  if (a.endsWith("#default")) {
    const reqVariant = req.includes("#") ? req.slice(req.indexOf("#") + 1) : "";
    if (!reqVariant || reqVariant === "default") a = a.slice(0, -"#default".length);
  }
  return a;
}

export function isModelMismatch(actual: string | undefined | null, requested: string | undefined | null): boolean {
  if (!actual || !requested) return false;
  return normalizeActualModel(actual, requested) !== String(requested);
}

/** Classify a single failed/operational row. */
export function diagnoseFailure(row: FailureRowInput): FailureDiagnosis {
  const meta = parseMeta(row.meta);
  const ev = Array.isArray(meta.errorEvents) ? meta.errorEvents.map((x: any) => String(x)) : [];
  const errorText = `${(row.errorDetail ?? "")} ${ev.join(" ")} ${meta.stderrTail ?? ""}`.toLowerCase();
  const errClass = String(row.errorClass ?? "");
  const verifyExit = meta.verifyExit;
  const verifyPassed = typeof verifyExit === "number" ? verifyExit === 0 : !!meta.verifiedPass;

  if (errClass === "timeout") {
    if (verifyPassed) {
      return {
        rootCause: "pass_after_timeout",
        operational: true,
        qualityPass: true,
        retriable: false,
        disposition: "accept_verified_workspace",
        detail: "workspace verifier passed after agent process hit timeout; quality counts, operational incident recorded",
      };
    }
    return {
      rootCause: "timeout_incomplete",
      operational: true,
      qualityPass: false,
      retriable: true,
      disposition: "retry_higher_timeout",
      detail: "agent process hit timeout before verifier passed; rerun with a larger timeout and same task contract",
    };
  }

  if (/opencode go is active|freelimitgoactiveerror|free usage limit reached/.test(errorText)) {
    return {
      rootCause: "provider_route_blocked",
      operational: true,
      qualityPass: verifyPassed,
      retriable: true,
      disposition: "fallback_model",
      detail: "free route refused while Go subscription active; do not retry same free model — switch to another accessible free model or eligible paid fallback",
    };
  }

  if (/overloaded|too many requests|rate.?limit|429|503|service unavailable/.test(errorText)) {
    return {
      rootCause: "provider_overloaded",
      operational: true,
      qualityPass: verifyPassed,
      retriable: true,
      disposition: "fallback_model",
      detail: "provider overloaded/rate-limited; bounded retry or fallback to a different eligible model",
    };
  }

  if (/response remained empty|empty response/.test(errorText)) {
    return {
      rootCause: "empty_response",
      operational: true,
      qualityPass: verifyPassed,
      retriable: true,
      disposition: "retry_once_transient",
      detail: "provider returned empty response after continuations; one bounded retry/fallback later, not an infinite loop",
    };
  }

  if (errClass === "agent_error") {
    return {
      rootCause: "provider_transport_other",
      operational: true,
      qualityPass: verifyPassed,
      retriable: true,
      disposition: "retry_once_transient",
      detail: "agent/provider transport error (not a solution-quality verdict)",
    };
  }

  if (errClass === "unverified") {
    return {
      rootCause: "unverified",
      operational: true,
      qualityPass: false,
      retriable: false,
      disposition: "no_retry_quality",
      detail: "verifier did not run; fix harness/environment rather than model",
    };
  }

  // Remaining are verified quality failures (errorClass=verify_failed or success=0 with verifier run).
  const sig = String(row.failureSignature ?? "");
  if (sig === "compile") {
    return { rootCause: "verify_failed_compile", operational: false, qualityPass: false, retriable: false, disposition: "increase_effort_or_route", detail: "solution compile/syntax/type error; route to stronger model or higher effort, do not count as operational" };
  }
  if (sig === "runtime_error") {
    return { rootCause: "verify_failed_runtime", operational: false, qualityPass: false, retriable: false, disposition: "increase_effort_or_route", detail: "runtime error/exception; quality failure, route/escalate" };
  }
  if (sig === "assertion" || errClass === "verify_failed") {
    return { rootCause: "verify_failed_assertion", operational: false, qualityPass: false, retriable: false, disposition: "no_retry_quality", detail: "hidden verifier assertion/edge-case failure; quality failure, avoid blind retries" };
  }
  return { rootCause: "verify_failed_other", operational: false, qualityPass: false, retriable: false, disposition: "increase_effort_or_route", detail: "other verifier failure; quality failure" };
}

export interface FailureBreakdown {
  totalRows: number;
  failedRows: number;
  operationalFailures: number;
  operationalIncidents: number;
  qualityPassesWithOperationalIncident: number;
  cleanQualityFailures: number;
  modelMismatchReal: number;
  modelMismatchNormalized: number;
  byRootCause: Array<{ rootCause: FailureRootCause; count: number; operational: boolean; qualityPass: boolean; disposition: RecoveryDisposition; detail: string }>;
  byModel: Array<{ model: string; failed: number; operational: number; rootCauses: Record<string, number> }>;
  failures: Array<{ id?: number; taskId: string; split: string; model: string; errorClass: string | null; rootCause: FailureRootCause; disposition: RecoveryDisposition; detail: string }>;
}

/** Analyze all benchmark rows in the store (does not modify rows). `scope` can filter by SQL WHERE. */
export function analyzeBenchmarkFailures(store: { db: { all: <T = any>(sql: string, params?: any[]) => T[] } }, opts: { where?: string; params?: unknown[] } = {}): FailureBreakdown {
  const where = opts.where ? ` AND (${opts.where})` : "";
  const rows = store.db.all<any>(`SELECT * FROM runs WHERE source='benchmark' AND verified=1${where} ORDER BY id`, opts.params ?? []);
  const out: FailureBreakdown = {
    totalRows: rows.length, failedRows: 0, operationalFailures: 0, operationalIncidents: 0, qualityPassesWithOperationalIncident: 0,
    cleanQualityFailures: 0, modelMismatchReal: 0, modelMismatchNormalized: 0, byRootCause: [], byModel: [], failures: [],
  };
  const rcMap = new Map<FailureRootCause, { count: number; operational: boolean; qualityPass: boolean; disposition: RecoveryDisposition; detail: string }>();
  const modelMap = new Map<string, { failed: number; operational: number; rootCauses: Record<string, number> }>();
  for (const r of rows) {
    const meta = parseMeta(r.meta_json);
    const requested = meta.requestedModel ?? `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`;
    const actual = meta.actualModel;
    // Router-enforced sessions intentionally reroute from the start model; that is not a mismatch.
    // V7 rows carry explicit meta.modelMismatch computed by the runner for non-router baselines.
    const routerEnforced = meta.routerOverride?.autoRouting === true || meta.routerOverride?.routingMode === "enforce";
    if (!routerEnforced && actual && isModelMismatch(actual, requested)) {
      if (meta.modelMismatch === true || meta.modelMismatch === undefined) out.modelMismatchReal += 1;
    } else if (!routerEnforced && actual && /#default$/.test(String(actual))) {
      out.modelMismatchNormalized += 1;
    }
    const ok = !!r.success;
    const opClass = r.error_class === "timeout" || r.error_class === "agent_error";
    const operationalIncident = opClass || meta.operationalIncident === true;
    if (operationalIncident) out.operationalIncidents += 1;
    if (ok && operationalIncident) out.qualityPassesWithOperationalIncident += 1;
    if (ok) continue;
    out.failedRows += 1;
    if (opClass) out.operationalFailures += 1;
    const diag = diagnoseFailure({
      taskId: r.task_id, model: `${r.provider_id}/${r.model_id}`, variant: r.variant, split: r.split,
      errorClass: r.error_class, errorDetail: r.error_detail, failureSignature: r.failure_signature, evidence: r.evidence, meta,
    });
    if (!diag.operational) out.cleanQualityFailures += 1;
    const cur = rcMap.get(diag.rootCause) ?? { count: 0, operational: diag.operational, qualityPass: diag.qualityPass, disposition: diag.disposition, detail: diag.detail };
    cur.count += 1;
    rcMap.set(diag.rootCause, cur);
    const modelKey = `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`;
    const mm = modelMap.get(modelKey) ?? { failed: 0, operational: 0, rootCauses: {} };
    mm.failed += 1;
    if (diag.operational) mm.operational += 1;
    mm.rootCauses[diag.rootCause] = (mm.rootCauses[diag.rootCause] ?? 0) + 1;
    modelMap.set(modelKey, mm);
    out.failures.push({
      id: r.id, taskId: r.task_id ?? "", split: r.split ?? "", model: modelKey,
      errorClass: r.error_class ?? null, rootCause: diag.rootCause, disposition: diag.disposition, detail: diag.detail,
    });
  }
  out.byRootCause = Array.from(rcMap.entries()).map(([rootCause, v]) => ({ rootCause, ...v })).sort((a, b) => b.count - a.count);
  out.byModel = Array.from(modelMap.entries()).map(([model, v]) => ({ model, ...v })).sort((a, b) => b.failed - a.failed);
  return out;
}

/**
 * Safe recovery decision for a live run error (harness-side fallback). Bounded: caller controls attempt count.
 * Quality/verifier failures return null (no retry).
 */
export function recoveryActionForOperationalError(errorText: string): { action: "retry_once" | "fallback_model" | "none"; reason: string } {
  const t = String(errorText ?? "").toLowerCase();
  if (/opencode go is active|freelimitgoactiveerror|free usage limit reached/.test(t)) return { action: "fallback_model", reason: "free route blocked while Go active" };
  if (/overloaded|too many requests|rate.?limit|429|503/.test(t)) return { action: "fallback_model", reason: "provider overloaded/rate-limited" };
  if (/response remained empty|empty response/.test(t)) return { action: "retry_once", reason: "empty response (bounded single retry)" };
  if (/timed? ?out|timeout/.test(t)) return { action: "retry_once", reason: "timeout (higher timeout/bounded retry)" };
  return { action: "none", reason: "not a recognized operational error" };
}
