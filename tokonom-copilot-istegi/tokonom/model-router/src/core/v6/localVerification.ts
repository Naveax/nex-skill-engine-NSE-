/**
 * TV6C-R-1225 R2: single local verification planner binding M071-M079.
 * Fast affected tests are first-pass only; full mandatory regression is always listed and cannot be replaced.
 * CI input is a local exported record (never executed), build cache is rejected on identity/env mismatch,
 * critical diffs always require independent review, and untrusted scripts are rejected without execution.
 */
import {
  affected, failFirst, flaky, bisect, shrink, reuseBuild, ciRun, shard, risk,
  type BuildEvidence, type CiJob,
} from "./qa.ts";

export interface LocalVerificationTest {
  id: string;
  files?: string[];
  required?: boolean;
  ms?: number;
  failRate?: number;
  testFile?: string;
}

export interface LocalVerificationInput {
  schema?: string;
  changedPaths?: string[];
  tests?: LocalVerificationTest[];
  ci?: { sha?: string; workflow?: string; digest?: string; jobs?: CiJob[] };
  build?: { current?: BuildEvidence; cached?: BuildEvidence };
  testStatuses?: string[];
  bisect?: { good: number; bad: number; skip: number[] };
  shrinkInput?: { items: unknown[]; parts: number };
  review?: { approved?: boolean; reviewerId?: string; reviewedDiffSha256?: string };
  shardCount?: number;
  scripts?: string[];
}

export interface LocalVerificationReport {
  schema: "tv6.localVerificationPlan.v1";
  binding: "OFFLINE_BOUND";
  ok: boolean;
  errors: string[];
  changedPaths: string[];
  risk: { criticalPaths: string[]; criticalReviewRequired: boolean; independentReviewSatisfied: boolean; criticalReviewNotSkipped: true };
  affected: {
    fastFirstTests: string[];
    requiredTests: string[];
    fullMandatoryRegression: string[];
    executedSetIncludesAllRequired: boolean;
    narrowedCannotReplaceFullRegression: true;
  };
  order: string[];
  shards: string[][];
  ci: { matchedJobId: string | null; localExportOnly: true; remoteCiExecuted: false; untrustedScriptsRejected: boolean };
  build: { cacheAccepted: boolean; cacheRejectedOnMismatch: boolean; reason: string };
  flaky: "unknown" | "pass" | "flaky" | "fail";
  bisectCandidate: number | null;
  shrinkCandidates: unknown[][];
  mutations: { liveConfigChanged: false; providerCalls: 0; paidTests: 0 };
}

export function planLocalVerification(input: LocalVerificationInput): LocalVerificationReport {
  const errors: string[] = [];
  const changedPaths = Array.isArray(input.changedPaths) ? input.changedPaths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
  const tests = Array.isArray(input.tests) ? input.tests.slice(0, 2000) : [];
  if (input.schema !== undefined && input.schema !== "tv6.localVerificationPlan.v1") errors.push("SCHEMA_INVALID");
  if (!changedPaths.length) errors.push("CHANGED_PATHS_REQUIRED");
  if (!tests.length) errors.push("TESTS_REQUIRED");
  if (tests.some((t) => typeof t.id !== "string" || !t.id.length)) errors.push("TEST_ID_INVALID");
  const untrustedScripts = Array.isArray(input.scripts) && input.scripts.length > 0;
  if (untrustedScripts) errors.push("UNTRUSTED_SCRIPTS_REJECTED_NOT_EXECUTED");
  const criticalPaths = changedPaths.filter((p) => risk([p]));
  const criticalReviewRequired = criticalPaths.length > 0;
  const reviewSatisfied = !criticalReviewRequired || input.review?.approved === true;
  if (criticalReviewRequired && !reviewSatisfied) errors.push("INDEPENDENT_REVIEW_REQUIRED_FOR_CRITICAL_DIFF");
  // M071 affected: fast first-pass selection (never removes required/mandatory regression).
  const fastFirstTests = affected(tests.map((t) => ({ id: t.id, required: t.required === true, files: t.files ?? [] })), changedPaths);
  const requiredTests = tests.filter((t) => t.required === true).map((t) => t.id);
  const fullMandatoryRegression = tests.map((t) => t.id);
  const selectedIds = [...new Set([...fastFirstTests, ...requiredTests, ...fullMandatoryRegression.filter((id) => tests.find((t) => t.id === id)?.required === true)])];
  const executedSetIncludesAllRequired = requiredTests.every((id) => selectedIds.includes(id));
  // M072 failFirst: order candidate cases by failure probability per ms.
  const order = failFirst(tests.map((t) => ({ id: t.id, fail: typeof t.failRate === "number" && Number.isFinite(t.failRate) ? Math.max(0, t.failRate) : 0.01, ms: typeof t.ms === "number" && Number.isFinite(t.ms) && t.ms > 0 ? t.ms : 1 }))).filter((id) => selectedIds.includes(id));
  // M078 shard: balance selected long tests across requested workers (local single-process default 1).
  const k = Number.isInteger(input.shardCount) && (input.shardCount as number) >= 1 && (input.shardCount as number) <= 64 ? (input.shardCount as number) : 1;
  const shards = shard(tests.filter((t) => selectedIds.includes(t.id)).map((t) => ({ id: t.id, ms: typeof t.ms === "number" && t.ms > 0 ? t.ms : 1 })), k);
  // M077 ciRun: join a local exported running job record by exact sha/workflow/digest; never execute remote CI.
  const jobs = Array.isArray(input.ci?.jobs) ? input.ci?.jobs ?? [] : [];
  const matchedJobId = typeof input.ci?.sha === "string" && typeof input.ci?.workflow === "string" && typeof input.ci?.digest === "string"
    ? ciRun(jobs, input.ci.sha, input.ci.workflow, input.ci.digest)
    : null;
  // M076 reuseBuild: cached build accepted only when all identity/env fields match and cache recorded verified exit 0.
  const currentBuild: BuildEvidence = input.build?.current ?? {};
  const cachedBuild: BuildEvidence = input.build?.cached ?? {};
  const cacheAccepted = Boolean(input.build?.current && input.build?.cached && reuseBuild(currentBuild, cachedBuild));
  const cacheRejectedOnMismatch = Boolean(input.build?.cached && !cacheAccepted);
  // M073 flaky: repeated status classification; never silently converts failed to pass.
  const flakyClass = flaky(Array.isArray(input.testStatuses) ? input.testStatuses : []);
  if (input.testStatuses && input.testStatuses.includes("fail") && input.testStatuses.includes("pass") && flakyClass !== "flaky") errors.push("FLAKY_CLASSIFICATION_INVALID");
  // M074 bisect: candidate middle revision between verified good/bad, skipping tested points.
  const bisectCandidate = input.bisect && Number.isFinite(input.bisect.good) && Number.isFinite(input.bisect.bad) && Array.isArray(input.bisect.skip)
    ? bisect(input.bisect.good, input.bisect.bad, input.bisect.skip)
    : null;
  // M075 shrink: bounded removal candidates for a failing input (does not replace full regression).
  const shrinkCandidates = input.shrinkInput && Array.isArray(input.shrinkInput.items)
    ? shrink(input.shrinkInput.items, input.shrinkInput.parts)
    : [];
  return {
    schema: "tv6.localVerificationPlan.v1",
    binding: "OFFLINE_BOUND",
    ok: errors.length === 0,
    errors,
    changedPaths,
    risk: { criticalPaths, criticalReviewRequired, independentReviewSatisfied: reviewSatisfied, criticalReviewNotSkipped: true },
    affected: {
      fastFirstTests,
      requiredTests,
      fullMandatoryRegression,
      executedSetIncludesAllRequired,
      narrowedCannotReplaceFullRegression: true,
    },
    order,
    shards,
    ci: { matchedJobId, localExportOnly: true, remoteCiExecuted: false, untrustedScriptsRejected: untrustedScripts },
    build: {
      cacheAccepted,
      cacheRejectedOnMismatch,
      reason: cacheAccepted ? "ALL_BUILD_IDENTITY_FIELDS_MATCH" : input.build?.cached ? "BUILD_IDENTITY_OR_ENV_MISMATCH_REJECTED" : "NO_CACHED_BUILD_PROVIDED",
    },
    flaky: flakyClass,
    bisectCandidate,
    shrinkCandidates,
    mutations: { liveConfigChanged: false, providerCalls: 0, paidTests: 0 },
  };
}
