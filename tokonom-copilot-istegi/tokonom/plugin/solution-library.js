"use strict";
/**
 * TV4-R-1225 E48/E49: local solution candidate library with version/precondition/validator gates, automatic withdrawal
 * on negative-example false match, and project-scoped sanitized method transfer (no raw source, permissions,
 * private constants, project identity, cookies or customer data cross project boundaries).
 */
function semverTuple(v) { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? "")); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; }
function cmpSemver(a, b) { const A = semverTuple(a), B = semverTuple(b); if (!A || !B) return null; for (let i = 0; i < 3; i++) if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1; return 0; }
function uniqueStrings(a) { return Array.from(new Set((Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean))); }

class SolutionLibrary {
  constructor(opts = {}) { this.now = opts.now ?? Date.now; this.candidates = new Map(); this.riskRecords = []; this.projectRefs = new Map(); this.acceptedTasks = new Map(); this.payments = new Map(); }
  addCandidate(input = {}) {
    const id = String(input.id ?? "").trim();
    if (!/^[a-zA-Z0-9_.:-]{2,80}$/.test(id)) return { ok: false, code: "INVALID_CANDIDATE_ID" };
    if (this.candidates.has(id)) return { ok: false, code: "CANDIDATE_ID_EXISTS" };
    if (input.containsPrivateData === true || input.rawSource !== undefined || input.cookies !== undefined) return { ok: false, code: "PRIVATE_DATA_NOT_ALLOWED_IN_LIBRARY" };
    const range = input.versionRange || {}; if (!semverTuple(range.min) || (range.max !== undefined && range.max !== null && !semverTuple(range.max))) return { ok: false, code: "INVALID_VERSION_RANGE" };
    if (!input.taskClass || !input.precondition || !input.changeType || !input.rollback) return { ok: false, code: "CANDIDATE_FIELDS_REQUIRED" };
    const candidate = {
      id, taskClass: String(input.taskClass), permissionScope: uniqueStrings(input.permissionScope), versionRange: { min: range.min, max: range.max ?? null },
      precondition: String(input.precondition).slice(0, 200), changeType: String(input.changeType).slice(0, 80), validator: String(input.validator ?? "local_validator"),
      rollback: String(input.rollback).slice(0, 200), positiveExamples: Array.isArray(input.positiveExamples) ? input.positiveExamples.slice(0, 10) : [],
      negativeExamples: Array.isArray(input.negativeExamples) ? input.negativeExamples.slice(0, 10) : [], syntheticTests: Array.isArray(input.syntheticTests) ? input.syntheticTests.slice(0, 10) : [],
      inputSizeBytes: Number(input.inputSizeBytes ?? 0) || 0, falseMatchCount: Number(input.falseMatchCount ?? 0) || 0, status: "candidate",
      validatedDependencyVersion: null, validatedPreconditionHash: null, projectId: input.projectId ? String(input.projectId) : null,
      requiredPermissionClass: String(input.requiredPermissionClass ?? "write_source"), imported: false, originProjectRedacted: false,
    };
    this.candidates.set(id, candidate);
    return { ok: true, id, status: candidate.status };
  }
  getCandidate(id) { const c = this.candidates.get(id); return c ? JSON.parse(JSON.stringify(c)) : null; }
  validateAndApply(input = {}) {
    const c = this.candidates.get(String(input.candidateId ?? "")); if (!c) return { ok: false, code: "CANDIDATE_NOT_FOUND", applied: false };
    if (c.status === "withdrawn") return { ok: false, code: "CANDIDATE_WITHDRAWN", applied: false };
    const ctx = input.context || {};
    const dep = String(ctx.dependencyVersion ?? "");
    if (!semverTuple(dep)) return { ok: false, code: "DEPENDENCY_VERSION_INVALID", applied: false };
    if (cmpSemver(dep, c.versionRange.min) < 0 || (c.versionRange.max && cmpSemver(dep, c.versionRange.max) > 0)) {
      c.status = "needs_revalidation";
      return { ok: false, code: "DEPENDENCY_VERSION_CHANGED_REVALIDATION_REQUIRED", applied: false, status: c.status, candidateId: c.id, dependencyVersion: dep, allowedRange: { ...c.versionRange } };
    }
    if (c.validatedDependencyVersion && c.validatedDependencyVersion !== dep) c.status = "needs_revalidation";
    if (ctx.requiredTaskClass && String(ctx.requiredTaskClass) !== c.taskClass) return { ok: false, code: "TASK_CLASS_MISMATCH", applied: false };
    if (ctx.preconditionHolds !== true) return { ok: false, code: "PRECONDITION_FAILED", applied: false };
    const localPerms = new Set(uniqueStrings(ctx.localPermissions)); if (c.permissionScope.length && c.permissionScope.some((p) => !localPerms.has(p))) return { ok: false, code: "PERMISSION_DENIED_IN_PROJECT", applied: false };
    if (c.requiredPermissionClass === "write_source" && !localPerms.has("write")) return { ok: false, code: "PERMISSION_DENIED_IN_PROJECT", applied: false };
    if (input.permissionGrant && input.permissionGrant.projectId !== ctx.projectId) return { ok: false, code: "PERMISSION_GRANT_PROJECT_MISMATCH", applied: false };
    if (c.imported && ctx.revalidatedForEnvironment !== true) return { ok: false, code: "IMPORTED_RECIPE_ENVIRONMENT_REVALIDATION_REQUIRED", applied: false };
    const vr = input.validatorResult || {};
    if (vr.negativeMatches !== undefined && Number(vr.negativeMatches) > 0) {
      c.status = "withdrawn"; c.falseMatchCount += Number(vr.negativeMatches);
      const risk = { schema: "tv4.solutionRisk.v1", candidateId: c.id, taskClass: c.taskClass, code: "NEGATIVE_EXAMPLE_WRONG_MATCH", detail: "negative example produced a wrong match; recipe withdrawn before application", withdrawn: true, applied: false, atMs: this.now() };
      this.riskRecords.push(risk);
      return { ok: false, code: "NEGATIVE_EXAMPLE_WRONG_MATCH_RECIPE_WITHDRAWN", withdrawn: true, riskRecord: risk, applied: false, status: c.status };
    }
    if (vr.positiveAllPass !== true) return { ok: false, code: "POSITIVE_VALIDATOR_NOT_PASSED", applied: false, status: c.status };
    c.status = "limited"; c.validatedDependencyVersion = dep; this.candidates.set(c.id, c);
    return { ok: true, code: "VALIDATED_LIMITED_APPLICATION", applied: true, status: c.status, candidateId: c.id, dependencyVersion: dep, validator: c.validator, rollbackAvailable: !!c.rollback };
  }
  withdraw(id, reason = "manual_withdraw") {
    const c = this.candidates.get(id); if (!c) return { ok: false, code: "CANDIDATE_NOT_FOUND" };
    c.status = "withdrawn"; const risk = { schema: "tv4.solutionRisk.v1", candidateId: id, taskClass: c.taskClass, code: "WITHDRAWN", detail: String(reason).slice(0, 120), withdrawn: true, applied: false, atMs: this.now() };
    this.riskRecords.push(risk); return { ok: true, withdrawn: true, riskRecord: risk };
  }
  exportSanitizedRecipe(id) {
    const c = this.candidates.get(id); if (!c) return { ok: false, code: "CANDIDATE_NOT_FOUND" };
    // Allow-list only general recipe and synthetic tests; no source/project id/permissions/private constants/cookies/customer data.
    const payload = {
      schema: "tv4.sanitizedMethod.v1", methodId: "method-" + c.id.replace(/[^a-zA-Z0-9_.-]/g, "_"), taskClass: c.taskClass, versionRange: { ...c.versionRange },
      precondition: c.precondition, changeType: c.changeType, validatorKind: c.validator, rollbackSummary: c.rollback,
      syntheticTests: c.syntheticTests.map((t) => (typeof t === "string" ? t.slice(0, 160) : JSON.parse(JSON.stringify(t)))),
      negativePatterns: c.negativeExamples.map((t) => (typeof t === "string" ? t.slice(0, 160) : JSON.parse(JSON.stringify(t)))),
      requiredPermissionClass: c.requiredPermissionClass, environmentRevalidationRequired: true,
    };
    return { ok: true, payload, omittedFields: ["projectId", "permissionScope", "source", "cookies", "privateConstants", "customerData", "absolutePaths", "rawExamples"] };
  }
  importSanitizedRecipe(payload, opts = {}) {
    const allowed = new Set(["schema", "methodId", "taskClass", "versionRange", "precondition", "changeType", "validatorKind", "rollbackSummary", "syntheticTests", "negativePatterns", "requiredPermissionClass", "environmentRevalidationRequired"]);
    if (!payload || payload.schema !== "tv4.sanitizedMethod.v1") return { ok: false, code: "INVALID_SANITIZED_METHOD_SCHEMA" };
    for (const k of Object.keys(payload)) if (!allowed.has(k)) return { ok: false, code: "FORBIDDEN_FIELD_IN_SANITIZED_METHOD", field: k };
    if (!opts.projectId) return { ok: false, code: "TARGET_PROJECT_REQUIRED" };
    const id = String(payload.methodId); if (this.candidates.has(id)) return { ok: false, code: "CANDIDATE_ID_EXISTS" };
    const add = this.addCandidate({
      id, taskClass: payload.taskClass, permissionScope: uniqueStrings(opts.localPermissions), versionRange: payload.versionRange, precondition: payload.precondition,
      changeType: payload.changeType, validator: payload.validatorKind, rollback: payload.rollbackSummary, syntheticTests: payload.syntheticTests, negativeExamples: payload.negativePatterns,
      projectId: opts.projectId, requiredPermissionClass: payload.requiredPermissionClass,
    });
    if (!add.ok) return add;
    const c = this.candidates.get(id); c.imported = true; c.originProjectRedacted = true; c.status = "needs_revalidation"; c.validatedDependencyVersion = null;
    return { ok: true, importedId: id, status: c.status, environmentRevalidationRequired: true, oldProjectReferencesUsable: false, oldPermissionGrantUsable: false };
  }
  // E49 project-scoped local refs: same display name never shares refs; different projectId cannot resolve old ref.
  registerProjectReference(input = {}) {
    const projectId = String(input.projectId ?? ""), refId = String(input.refId ?? "ref-" + (this.projectRefs.size + 1)), projectDisplayName = String(input.projectDisplayName ?? "");
    if (!projectId) return { ok: false, code: "PROJECT_ID_REQUIRED" };
    this.projectRefs.set(refId, { refId, projectId, projectDisplayName, payloadHash: String(input.payloadHash ?? "opaque"), permissionGrant: uniqueStrings(input.permissionGrant) });
    return { ok: true, refId, projectId, projectDisplayName, permissionGrant: this.projectRefs.get(refId).permissionGrant };
  }
  resolveProjectReference(input = {}) {
    const ref = this.projectRefs.get(String(input.refId ?? "")); if (!ref) return { ok: false, code: "REF_NOT_FOUND" };
    if (ref.projectId !== String(input.projectId ?? "")) return { ok: false, code: "FOREIGN_PROJECT_REFERENCE", rawDataShared: false, oldPermissionUsable: false };
    const needed = uniqueStrings(input.requiredPermissions); const have = new Set(uniqueStrings(input.permissionGrant));
    if (needed.some((p) => !have.has(p))) return { ok: false, code: "INSUFFICIENT_PROJECT_PERMISSION", rawDataShared: false };
    return { ok: true, refId: ref.refId, projectId: ref.projectId, payloadHash: ref.payloadHash, rawDataShared: false };
  }
  // E49 cross-device acceptance: common task id accepted once; two real payments preserved separately.
  acceptTaskOnce(taskId, deviceId) {
    const id = String(taskId ?? ""); if (!id) return { ok: false, code: "TASK_ID_REQUIRED" };
    if (this.acceptedTasks.has(id)) return { ok: true, accepted: false, duplicate: true, code: "TASK_ALREADY_ACCEPTED_ONCE", acceptedBy: this.acceptedTasks.get(id) };
    this.acceptedTasks.set(id, String(deviceId ?? "unknown")); return { ok: true, accepted: true, duplicate: false, code: "TASK_ACCEPTED_ONCE" };
  }
  recordPayment(taskId, payment = {}) {
    const scope = String(payment.billingScope ?? ""), pid = String(payment.paymentId ?? ""), micros = Math.round(Number(payment.usd ?? 0) * 1_000_000);
    if (!scope || !pid || !Number.isFinite(micros) || micros < 0) return { ok: false, code: "INVALID_PAYMENT" };
    const key = scope + "|" + pid; const existing = this.payments.get(key);
    if (existing) { if (existing.micros === micros) return { ok: true, duplicate: true, paymentKey: key, micros }; return { ok: false, code: "PAYMENT_AMOUNT_CONFLICT", paymentKey: key }; }
    const rec = { paymentKey: key, billingScope: scope, paymentId: pid, micros, taskId: String(taskId ?? "") }; this.payments.set(key, rec);
    return { ok: true, duplicate: false, paymentKey: key, micros };
  }
  paymentsForTask(taskId) { return Array.from(this.payments.values()).filter((p) => p.taskId === String(taskId)); }
  snapshot() { return { schema: "tokonom.solutionLibrary.v1", candidates: Array.from(this.candidates.values()).map((c) => ({ ...c })), riskRecords: this.riskRecords.map((r) => ({ ...r })), acceptedTasks: Object.fromEntries(this.acceptedTasks), payments: Array.from(this.payments.values()).map((p) => ({ ...p })) }; }
}

module.exports = { SolutionLibrary, cmpSemver };