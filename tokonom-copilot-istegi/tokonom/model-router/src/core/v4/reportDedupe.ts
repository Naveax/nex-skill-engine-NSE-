/**
 * TV4-R-1225 E45: single-source test reports, duplicate import suppression and independent-check verification.
 * No raw prompt/source content; only statuses, counts and digests.
 */
import { createHash } from "node:crypto";

export type TestStatusV4 = "passed" | "failed" | "skipped" | "error";
export interface TestResultRowV4 { id: string; status: TestStatusV4; reasonCode?: string | null; }
export interface ReportInputV4 { reportId: string; toolVersion?: string | null; tests: TestResultRowV4[]; }
export interface StoredReportV4 { reportId: string; digest: string; toolVersion: string | null; tests: TestResultRowV4[]; counts: { total: number; passed: number; failed: number; skipped: number; error: number }; importedAtMs: number; }

export function canonicalTests(tests: TestResultRowV4[]): TestResultRowV4[] {
  return (Array.isArray(tests) ? tests : []).map((t) => ({ id: String(t?.id ?? ""), status: String(t?.status ?? "").toLowerCase() as TestStatusV4, reasonCode: t?.reasonCode ? String(t.reasonCode).slice(0, 80) : null })).sort((a, b) => a.id.localeCompare(b.id));
}
export function reportDigest(tests: TestResultRowV4[]): string { return createHash("sha256").update(JSON.stringify(canonicalTests(tests))).digest("hex"); }
export function countStatuses(tests: TestResultRowV4[]): StoredReportV4["counts"] {
  const c = { total: 0, passed: 0, failed: 0, skipped: 0, error: 0 };
  for (const t of tests) { c.total += 1; if (t.status === "passed") c.passed++; else if (t.status === "failed") c.failed++; else if (t.status === "skipped") c.skipped++; else if (t.status === "error") c.error++; }
  return c;
}
function validateTests(tests: any[]): string[] {
  const errors: string[] = []; if (!Array.isArray(tests)) return ["tests_not_array"];
  const seen = new Set<string>();
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i]; if (!t || typeof t.id !== "string" || !t.id.trim()) { errors.push(`tests[${i}]:missing_id`); continue; }
    if (seen.has(t.id)) errors.push(`tests[${i}]:duplicate_id`); seen.add(t.id);
    if (!["passed", "failed", "skipped", "error"].includes(String(t.status))) errors.push(`tests[${i}]:invalid_status`);
  }
  return errors;
}

export class TestReportLedger {
  private reports = new Map<string, StoredReportV4>();
  private digestIndex = new Map<string, string>();
  private conflicts: Array<{ reportId: string; reason: string; incomingDigest: string; storedDigest: string }> = [];
  private duplicateImports = 0;
  private now: () => number;
  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }

  ingest(input: ReportInputV4): { ok: boolean; status: string; duplicate?: boolean; conflict?: boolean; reportId?: string; digest?: string; counts?: any; reason?: string; note?: string } {
    const reportId = String(input?.reportId ?? "").trim();
    if (!reportId) return { ok: false, status: "REJECTED", reason: "REPORT_ID_REQUIRED" };
    const errors = validateTests(input?.tests);
    if (errors.length) return { ok: false, status: "REJECTED", reason: errors.slice(0, 4).join(",") };
    const tests = canonicalTests(input.tests); const digest = reportDigest(tests);
    const existing = this.reports.get(reportId);
    if (existing) {
      if (existing.digest === digest) { this.duplicateImports += 1; return { ok: true, status: "DUPLICATE_REPORT_IGNORED", duplicate: true, reportId, digest, counts: existing.counts, note: "previous failures/skips preserved" }; }
      this.conflicts.push({ reportId, reason: "SAME_REPORT_ID_DIFFERENT_RESULTS", incomingDigest: digest, storedDigest: existing.digest });
      return { ok: false, status: "REPORT_ID_CONFLICT_FIRST_PRESERVED", duplicate: false, conflict: true, reportId, digest, counts: existing.counts, reason: "same reportId with different results; stored report kept, no overwrite/no fake pass" };
    }
    const byDigest = this.digestIndex.get(digest);
    if (byDigest && byDigest !== reportId) { this.duplicateImports += 1; return { ok: true, status: "DUPLICATE_RESULTS_UNDER_NEW_ID_IGNORED", duplicate: true, reportId, digest, counts: this.reports.get(byDigest)?.counts, note: `same result digest already stored as ${byDigest}` }; }
    const stored: StoredReportV4 = { reportId, digest, toolVersion: input.toolVersion ? String(input.toolVersion).slice(0, 60) : null, tests, counts: countStatuses(tests), importedAtMs: this.now() };
    this.reports.set(reportId, stored); this.digestIndex.set(digest, reportId);
    return { ok: true, status: "IMPORTED", reportId, digest, counts: stored.counts };
  }
  get(reportId: string): StoredReportV4 | null { const r = this.reports.get(reportId); return r ? { ...r, tests: r.tests.map((t) => ({ ...t })), counts: { ...r.counts } } : null; }
  summary(): any {
    const reports = Array.from(this.reports.values());
    return {
      schema: "tv4.reportLedger.v1", uniqueReports: reports.length, duplicateImportsIgnored: this.duplicateImports, conflicts: [...this.conflicts],
      totals: reports.reduce((acc, r) => { acc.total += r.counts.total; acc.passed += r.counts.passed; acc.failed += r.counts.failed; acc.skipped += r.counts.skipped; acc.error += r.counts.error; return acc; }, { total: 0, passed: 0, failed: 0, skipped: 0, error: 0 }),
      failedTests: reports.flatMap((r) => r.tests.filter((t) => t.status === "failed" || t.status === "error").map((t) => ({ reportId: r.reportId, id: t.id, status: t.status }))),
      skippedTests: reports.flatMap((r) => r.tests.filter((t) => t.status === "skipped").map((t) => ({ reportId: r.reportId, id: t.id }))),
    };
  }
  snapshot(): any { return { schema: "tv4.reportLedgerSnapshot.v1", reports: Array.from(this.reports.values()).map((r) => ({ ...r, tests: r.tests.map((t) => ({ ...t })), counts: { ...r.counts } })), conflicts: [...this.conflicts], duplicateImports: this.duplicateImports }; }
  static fromSnapshot(snap: any, opts: { now?: () => number } = {}): TestReportLedger {
    const l = new TestReportLedger(opts);
    for (const r of snap?.reports ?? []) { l.reports.set(r.reportId, { ...r, tests: r.tests.map((t: any) => ({ ...t })), counts: { ...r.counts } }); l.digestIndex.set(r.digest, r.reportId); }
    l.conflicts = Array.isArray(snap?.conflicts) ? snap.conflicts.map((x: any) => ({ ...x })) : []; l.duplicateImports = Number(snap?.duplicateImports ?? 0); return l;
  }
}

/** Local deterministic report derived from single test results; model not used to reproduce numbers. */
export function buildLocalTestReport(input: { reportId: string; toolVersion: string; tests: TestResultRowV4[] }): { ok: boolean; errors: string[]; markdown?: string; digest?: string; counts?: any; modelTokensForNumbers?: number } {
  const errors = validateTests(input?.tests);
  if (!input?.reportId || errors.length) return { ok: false, errors: input?.reportId ? errors : ["REPORT_ID_REQUIRED"] };
  const tests = canonicalTests(input.tests); const counts = countStatuses(tests); const digest = reportDigest(tests);
  const failed = tests.filter((t) => t.status === "failed" || t.status === "error").map((t) => `- FAIL ${t.id}${t.reasonCode ? ` (${t.reasonCode})` : ""}`);
  const skipped = tests.filter((t) => t.status === "skipped").map((t) => `- SKIP ${t.id}`);
  const markdown = [`# Local test report ${input.reportId}`, `tool_version: ${input.toolVersion}`, `digest: ${digest.slice(0, 16)}`, `counts: total=${counts.total} passed=${counts.passed} failed=${counts.failed} skipped=${counts.skipped} error=${counts.error}`, ...(failed.length ? ["## Failed", ...failed] : []), ...(skipped.length ? ["## Skipped", ...skipped] : [])].join("\n");
  return { ok: true, errors: [], markdown, digest, counts, modelTokensForNumbers: 0 };
}

/** E45 independent check: single source must match report counts/digest; check cannot be replaced by copied model report. */
export function verifyReportAgainstSource(input: { report: { digest?: string; counts?: any; tests?: TestResultRowV4[] }; sourceTests: TestResultRowV4[]; independentCheck: { verified: boolean; sourceDigest?: string | null; checker?: string | null } }): any {
  if (input?.independentCheck?.verified !== true) return { ok: false, code: "INDEPENDENT_CHECK_NOT_VERIFIED", independentReviewPreserved: true };
  const sourceTests = canonicalTests(input.sourceTests); const sourceDigest = reportDigest(sourceTests); const sourceCounts = countStatuses(sourceTests);
  const reportDigestVal = input.report?.digest ?? (Array.isArray(input.report?.tests) ? reportDigest(input.report.tests) : null);
  const counts = input.report?.counts ?? (Array.isArray(input.report?.tests) ? countStatuses(canonicalTests(input.report.tests)) : null);
  const digestMatches = reportDigestVal === sourceDigest;
  const countsMatch = counts && ["total", "passed", "failed", "skipped", "error"].every((k) => Number(counts[k] ?? 0) === Number((sourceCounts as any)[k]));
  if (!digestMatches || !countsMatch) return { ok: false, code: "REPORT_SOURCE_MISMATCH", digestMatches, countsMatch, sourceDigest, reportDigest: reportDigestVal, independentReviewPreserved: true };
  if (input.independentCheck.sourceDigest && input.independentCheck.sourceDigest !== sourceDigest) return { ok: false, code: "CHECKER_SOURCE_DIGEST_MISMATCH", independentReviewPreserved: true };
  return { ok: true, code: "REPORT_VERIFIED_FROM_SINGLE_SOURCE", digest: sourceDigest, counts: sourceCounts, independentCheckBy: input.independentCheck.checker ?? "unspecified", copiedReportCostAvoided: true };
}