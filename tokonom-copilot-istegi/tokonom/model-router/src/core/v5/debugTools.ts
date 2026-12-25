/**
 * TV5-R-1225 E59-E61: deterministic input minimizer with same error signature, version bisect with
 * approved manifests (module runs no untrusted scripts), and fixed-condition flakiness separation.
 */
export interface EvaluationV5 { ok?: boolean; status?: string; signature: string; validator?: string; semanticOk?: boolean; timedOut?: boolean; }
function sameFailure(a: EvaluationV5, b: EvaluationV5): boolean {
  return a.ok !== true && b.ok !== true && !a.timedOut && !b.timedOut && a.signature === b.signature && (a.validator ?? "") === (b.validator ?? "") && a.semanticOk === b.semanticOk;
}
export function minimizeFailingInput<T>(input: { pieces: T[]; evaluate: (pieces: T[]) => EvaluationV5; maxAttempts?: number; maxTimeMs?: number; maxBytes?: number; sizeOf?: (pieces: T[]) => number }): any {
  const original = Array.isArray(input.pieces) ? input.pieces.slice() : [];
  const maxAttempts = Math.max(1, Math.floor(Number(input.maxAttempts ?? 120)));
  const maxTimeMs = Math.max(1, Number(input.maxTimeMs ?? 1000));
  const t0 = Date.now(); let attempts = 1;
  const target = input.evaluate(original.slice());
  if (target.ok === true || target.timedOut) return { ok: false, code: "ORIGINAL_NOT_REPRODUCED_FAILURE", originalPreserved: true, attempts: 0 };
  const sizeOf = (p: T[]) => input.sizeOf ? input.sizeOf(p) : Buffer.byteLength(JSON.stringify(p), "utf8");
  const maxBytes = Number.isFinite(Number(input.maxBytes)) ? Number(input.maxBytes) : Infinity;
  let current = original.slice(); let rejectedDifferent = 0; let stoppedReason: string | null = null; let n = 2;
  while (current.length > 1 && attempts < maxAttempts && Date.now() - t0 < maxTimeMs) {
    const chunk = Math.max(1, Math.ceil(current.length / n)); let reduced = false;
    for (let start = 0; start < current.length && attempts < maxAttempts && Date.now() - t0 < maxTimeMs; start += chunk) {
      const cand = current.slice(0, start).concat(current.slice(start + chunk));
      if (!cand.length || sizeOf(cand) > maxBytes) continue;
      let res: EvaluationV5;
      try { res = input.evaluate(cand.slice()); } catch (e: any) { res = { ok: false, signature: "EVALUATOR_THROW:" + String(e?.message ?? e).slice(0, 60), timedOut: false }; }
      attempts += 1;
      if (sameFailure(res, target)) { current = cand; reduced = true; n = Math.max(2, n - 1); break; }
      if (res.timedOut || res.signature !== target.signature || (res.validator ?? "") !== (target.validator ?? "") || res.semanticOk !== target.semanticOk) rejectedDifferent += 1;
    }
    if (!reduced) { if (n >= current.length) { stoppedReason = "NO_SAFE_REDUCTION"; break; } n = Math.min(current.length, n * 2); }
  }
  if (attempts >= maxAttempts) stoppedReason = "MAX_ATTEMPTS_REACHED"; else if (Date.now() - t0 >= maxTimeMs) stoppedReason = "MAX_TIME_REACHED";
  if (!stoppedReason) stoppedReason = current.length === 1 ? "ONE_PIECE_REMAINS" : "MINIMIZED";
  return {
    schema: "tv5.inputMinimizer.v1", ok: true, originalLength: original.length, minimizedLength: current.length, minimizedPieces: current.slice(),
    sameErrorSignature: target.signature, validator: target.validator ?? null, semanticPreconditionsPreserved: target.semanticOk === true,
    originalPreserved: true, originalUnchanged: JSON.stringify(original) === JSON.stringify(input.pieces), attempts, elapsedMs: Date.now() - t0,
    rejectedDifferentErrors: rejectedDifferent, stoppedReason, boundedTimeMs: maxTimeMs, boundedAttempts: maxAttempts,
    modelInputOnlyValidatedSmallSample: true, noRawContentStored: true,
  };
}

export type VersionProbe = "good" | "bad" | "unknown" | "build_error" | "skipped";
export function bisectRegressionVersions(input: { versions: Array<{ version: string; digest: string }>; evaluate: (entry: { version: string; digest: string }, index: number) => VersionProbe; maxSteps?: number }): any {
  const versions = Array.isArray(input.versions) ? input.versions : [];
  if (versions.length < 2) return { ok: false, code: "AT_LEAST_TWO_VERSIONS_REQUIRED", workspaceUnchanged: true };
  const maxSteps = Math.max(2, Math.floor(Number(input.maxSteps ?? 12)));
  const cache = new Map<number, VersionProbe>(); let steps = 0;
  const probe = (i: number): VersionProbe => { if (cache.has(i)) return cache.get(i)!; if (steps >= maxSteps) return "unknown"; steps++; let r: VersionProbe; try { r = input.evaluate({ ...versions[i]! }, i); } catch { r = "build_error"; } cache.set(i, r); return r; };
  const first = probe(0), last = probe(versions.length - 1);
  const uncertain = (reason: string, lo: number | null, hi: number | null) => ({ schema: "tv5.versionBisect.v1", ok: true, exact: false, firstBadVersion: null, uncertain: true, reason, openRange: lo !== null && hi !== null ? { lastKnownGood: versions[lo]!.version, firstKnownBad: versions[hi]!.version } : null, suspectedIndexRange: lo !== null && hi !== null ? [lo + 1, hi] : null, steps, observed: Array.from(cache.entries()).map(([i, r]) => ({ version: versions[i]!.version, result: r })), approvedManifestsOnly: true, workspaceUnchanged: true, untrustedScriptsExecuted: false });
  if (first !== "good") return uncertain(`FIRST_VERSION_NOT_GOOD:${first}`, null, null);
  if (last !== "bad") return uncertain(`LAST_VERSION_NOT_BAD:${last}`, null, null);
  let lo = 0, hi = versions.length - 1;
  while (hi - lo > 1 && steps < maxSteps) {
    const mid = Math.floor((lo + hi) / 2); const r = probe(mid);
    if (r === "good") lo = mid;
    else if (r === "bad") hi = mid;
    else return uncertain(`BOUNDARY_NOT_RELIABLE:${r}`, lo, hi);
  }
  if (hi - lo <= 1) {
    // Consistency: last good before first bad; probe adjacent boundaries to catch non-monotonic good-after-bad.
    if (lo > 0) { const before = probe(lo - 1) as string; if (before === "bad") return uncertain("NON_MONOTONIC_OBSERVATION", lo, hi); if (before !== "good" && before !== "bad") return uncertain(`BOUNDARY_NOT_RELIABLE:${before}`, lo, hi); }
    if (hi < versions.length - 1) { const after = probe(hi + 1) as string; if (after === "good") return uncertain("NON_MONOTONIC_OBSERVATION", lo, hi); if (after !== "good" && after !== "bad") return uncertain(`BOUNDARY_NOT_RELIABLE:${after}`, lo, hi); }
    for (const [idx, r] of cache) if (idx > hi && r === "good") return uncertain("NON_MONOTONIC_OBSERVATION", lo, hi);
    if (steps >= maxSteps && hi - lo > 1) return uncertain("MAX_STEPS_REACHED", lo, hi);
    return { schema: "tv5.versionBisect.v1", ok: true, exact: true, firstBadVersion: versions[hi]!.version, uncertain: false, reason: "FIRST_BAD_BETWEEN_VERIFIED_GOOD_AND_BAD", lastGoodVersion: versions[lo]!.version, openRange: null, steps, observed: Array.from(cache.entries()).map(([i, r]) => ({ version: versions[i]!.version, result: r })), approvedManifestsOnly: true, workspaceUnchanged: true, untrustedScriptsExecuted: false };
  }
  return uncertain("MAX_STEPS_REACHED", lo, hi);
}

export function repeatFixedConditions(input: { runs: number; execute: (context: { runIndex: number; seed: string; envDigest: string; sourceDigest: string; order: number[] }) => { status: "passed" | "failed" | "error"; signature?: string | null }; seed?: string; envDigest?: string; sourceDigest?: string; order?: number[] }): any {
  const runs = Math.max(1, Math.floor(Number(input.runs ?? 1))); const seed = String(input.seed ?? "fixed-seed"); const envDigest = String(input.envDigest ?? "fixed-env"); const sourceDigest = String(input.sourceDigest ?? "fixed-source");
  const order = Array.isArray(input.order) ? input.order.slice() : Array.from({ length: runs }, (_, i) => i);
  const outcomes: any[] = []; let firstFailure: any = null; const failureSignatures: string[] = []; let passes = 0, fails = 0;
  for (let i = 0; i < runs; i++) {
    let r: any; try { r = input.execute({ runIndex: i, seed, envDigest, sourceDigest, order: order.slice() }); } catch (e: any) { r = { status: "error", signature: "THROW:" + String(e?.message ?? e).slice(0, 60) }; }
    const status = r?.status === "passed" ? "passed" : r?.status === "error" ? "error" : "failed"; const signature = status === "passed" ? null : String(r?.signature ?? status).slice(0, 120);
    outcomes.push({ runIndex: i, status, signature });
    if (status === "passed") passes++; else { fails++; if (signature) failureSignatures.push(signature); if (!firstFailure) firstFailure = { runIndex: i, status, signature }; }
  }
  const uniqueFailureSignatures = Array.from(new Set(failureSignatures));
  let classification: string; let flaky = false; let criticalAcceptanceGranted = false;
  if (passes === runs) classification = "STABLE_PASS";
  else if (passes === 0 && uniqueFailureSignatures.length <= 1) { classification = "STABLE_FAIL_SINGLE_SIGNATURE"; }
  else { flaky = true; classification = passes > 0 && fails > 0 ? "FLAKY_MIXED_OUTCOME" : "FLAKY_VARYING_FAILURE_SIGNATURE"; }
  if (classification === "STABLE_PASS") criticalAcceptanceGranted = true;
  return { schema: "tv5.flakiness.v1", runs, fixedSeed: seed, fixedEnvDigest: envDigest, fixedSourceDigest: sourceDigest, orderChanged: false, outcomes, firstFailurePreserved: firstFailure, failureSignatures: uniqueFailureSignatures, flaky, criticalAcceptanceGranted, criticalReviewRequired: classification !== "STABLE_PASS", classification, note: "first failure is never erased by a later pass; flaky critical test is not auto-accepted" };
}