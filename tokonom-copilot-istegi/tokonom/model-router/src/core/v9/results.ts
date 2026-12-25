/**
 * TV9-R-1225 W03: reproducible local evidence report over the V9 policy `results()` contract.
 * Mandatory test list is fixed before execution; source alias, commit, runId and trusted local
 * evidence digests are bound by the host. Missing, duplicate, stale, foreign, fabricated or
 * unknown-status records can never yield success. Output contains only ids, statuses, digests,
 * key counts and markdown; no raw terminal output, user text or credentials.
 */
import { createHash } from "node:crypto";
import { results, type V9ResultStatus } from "./policy.ts";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COMMIT_RE = /^[a-f0-9]{7,64}$/;
const RUN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const STATUSES: readonly V9ResultStatus[] = ["PASS", "FAIL", "BLOCKED", "NOT_RUN"];

export interface V9EvidenceRecordInput {
  id: string;
  status: V9ResultStatus;
  source?: string;
  commit?: string;
  runId?: string;
  evidenceDigest?: string;
}
export interface V9EvidenceReportInput {
  required: unknown;
  records: unknown;
  source: unknown;
  commit: unknown;
  runId: unknown;
  trustedEvidenceDigests?: Record<string, string>;
  now?: number;
}
export interface V9EvidenceRejection {
  id: string | null;
  index: number;
  code: string;
}
export interface V9EvidenceReport {
  ok: true;
  schema: "tv9.evidenceReport.v1";
  accepted: boolean;
  totals: Record<V9ResultStatus, number>;
  required: string[];
  requiredCount: number;
  missing: string[];
  rejected: V9EvidenceRejection[];
  matrix: Array<{ id: string; status: V9ResultStatus; evidencePresent: boolean; verified: boolean }>;
  acceptedRecordCount: number;
  policyMarkdown: string;
  reportMarkdown: string;
  reportDigest: string;
  requiredDigest: string;
  generatedAtMs: number;
  localOnly: true;
  singleMachineEvidenceOnly: true;
  twoPhysicalPcs: false;
  rawContentIncluded: false;
  sourceIdentity: { source: string; commit: string; runId: string; locallyBound: true };
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function freezeV9RequiredTests(required: unknown): { ok: true; required: string[]; digest: string } | { ok: false; code: string } {
  if (!Array.isArray(required) || required.length < 1 || required.length > 512) return { ok: false, code: "invalid_required_list" };
  if (!required.every((x) => typeof x === "string" && ID_RE.test(x))) return { ok: false, code: "invalid_required_id" };
  if (new Set(required).size !== required.length) return { ok: false, code: "duplicate_required_id" };
  const frozen = Object.freeze([...required]) as unknown as string[];
  return { ok: true, required: [...frozen], digest: sha("tv9/required/v1 " + JSON.stringify(frozen)) };
}

/** Build a fail-closed reproducible local report. `now` never enters the markdown/digest. */
export function buildV9EvidenceReport(input: V9EvidenceReportInput): V9EvidenceReport | { ok: false; code: string } {
  const req = freezeV9RequiredTests(input?.required);
  if (!req.ok) return req;
  const source = input.source;
  const commit = input.commit;
  const runId = input.runId;
  if (typeof source !== "string" || !ID_RE.test(source)) return { ok: false, code: "invalid_source" };
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) return { ok: false, code: "invalid_commit" };
  if (typeof runId !== "string" || !RUN_RE.test(runId)) return { ok: false, code: "invalid_runid" };
  if (!Array.isArray(input.records) || input.records.length > 512) return { ok: false, code: "invalid_records" };
  const trusted = isObj(input.trustedEvidenceDigests) ? (input.trustedEvidenceDigests as Record<string, string>) : null;

  const requiredSet = new Set(req.required);
  const rejected: V9EvidenceRejection[] = [];
  const seen = new Set<string>();
  const verified = new Set<string>();
  const statusById = new Map<string, V9ResultStatus>();
  const acceptedRecords: Array<{ id: string; status: V9ResultStatus; source: string }> = [];

  (input.records as unknown[]).forEach((raw, index) => {
    if (!isObj(raw) || typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
      rejected.push({ id: isObj(raw) && typeof raw.id === "string" ? raw.id.slice(0, 64) : null, index, code: "invalid_record" });
      return;
    }
    const id = raw.id;
    if (seen.has(id)) { rejected.push({ id, index, code: "duplicate_record" }); return; }
    if (!requiredSet.has(id)) { rejected.push({ id, index, code: "unexpected_record_not_in_required" }); return; }
    if (raw.source !== source) { rejected.push({ id, index, code: "source_mismatch" }); return; }
    if (typeof raw.commit !== "string" || raw.commit !== commit) { rejected.push({ id, index, code: "stale_or_unverified_commit" }); return; }
    if (raw.runId === undefined) { rejected.push({ id, index, code: "missing_runid" }); return; }
    if (raw.runId !== runId) { rejected.push({ id, index, code: "runid_mismatch" }); return; }
    if (typeof raw.status !== "string" || !(STATUSES as readonly string[]).includes(raw.status)) { rejected.push({ id, index, code: "unknown_status" }); return; }
    const digest = raw.evidenceDigest;
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) { rejected.push({ id, index, code: "missing_or_invalid_evidence_digest" }); return; }
    if (!trusted || typeof trusted[id] !== "string" || trusted[id] !== digest) { rejected.push({ id, index, code: "fabricated_or_untrusted_evidence_digest" }); return; }
    seen.add(id); verified.add(id); statusById.set(id, raw.status as V9ResultStatus);
    acceptedRecords.push({ id, status: raw.status as V9ResultStatus, source });
  });

  let policyResult: { accepted: boolean; totals: Record<V9ResultStatus, number>; markdown: string } | null = null;
  let policyError: string | null = null;
  if (acceptedRecords.length > 0) {
    try { policyResult = results(req.required, acceptedRecords, source); } catch (e) { policyError = e instanceof Error ? e.message : "results_input_rejected"; }
  }
  if (!policyResult) {
    const totals: Record<V9ResultStatus, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
    for (const r of acceptedRecords) totals[r.status] += 1;
    for (const id of req.required) if (!seen.has(id)) totals.NOT_RUN += 1;
    policyResult = { accepted: false, totals, markdown: Object.entries(totals).map(([s, n]) => "- " + s + " " + n).join("\n") + "\n" };
  }
  const missing = req.required.filter((id) => !seen.has(id));
  const accepted = policyResult.accepted === true && rejected.length === 0 && policyError === null && missing.length === 0;
  const matrix = req.required.map((id) => ({ id, status: statusById.get(id) ?? "NOT_RUN", evidencePresent: seen.has(id), verified: verified.has(id) }));
  const lines = [
    "# TV9-R-1225 Evidence Report (" + source + ")",
    "",
    "Local source alias: `" + source + "` · commit: `" + commit + "` · runId: `" + runId + "`",
    "Required list digest: `" + req.digest + "`",
    "Accepted: **" + String(accepted) + "**",
    "",
    "## Summary",
    ...Object.entries(policyResult.totals).map(([s, n]) => "- " + s + ": " + n),
    "",
    "## Feature matrix",
    "| Test | Status | Evidence present | Evidence digest verified |",
    "|---|---|---|---|",
    ...matrix.map((m) => "| " + m.id + " | " + m.status + " | " + (m.evidencePresent ? "yes" : "no") + " | " + (m.verified ? "yes" : "no") + " |"),
    "",
    "## Missing work",
    ...(missing.length ? missing.map((id) => "- " + id) : ["- none"]),
    "",
    "## Rejected evidence",
    ...(rejected.length ? rejected.map((r) => "- " + (r.id ?? "record") + ": " + r.code) : ["- none"]),
    "",
    "## Scope",
    "- Single-machine local evidence only; not two physical PCs.",
    "- No raw terminal output, user text, URL query, clipboard content or credentials included.",
    "",
  ];
  const reportMarkdown = lines.join("\n");
  return {
    ok: true, schema: "tv9.evidenceReport.v1", accepted, totals: policyResult.totals, required: req.required,
    requiredCount: req.required.length, missing, rejected, matrix, acceptedRecordCount: acceptedRecords.length,
    policyMarkdown: policyResult.markdown, reportMarkdown, reportDigest: sha(reportMarkdown), requiredDigest: req.digest,
    generatedAtMs: typeof input.now === "number" && Number.isFinite(input.now) ? Math.trunc(input.now) : 0,
    localOnly: true, singleMachineEvidenceOnly: true, twoPhysicalPcs: false, rawContentIncluded: false,
    sourceIdentity: { source, commit, runId, locallyBound: true },
  };
}

/** Deterministic local statistics for repeated runs; null for empty input, never NaN. */
export function localStatistics(values: unknown): { count: number; min: number | null; max: number | null; mean: number | null; p50: number | null; p95: number | null } {
  const nums = Array.isArray(values) ? values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)) : [];
  if (!nums.length) return { count: 0, min: null, max: null, mean: null, p50: null, p95: null };
  const sorted = [...nums].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  const atP = (p: number) => sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))];
  const m = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
  return {
    count: sorted.length, min: round(sorted[0]), max: round(sorted[sorted.length - 1]),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length), p50: round(median), p95: round(atP(0.95)),
  };
}

/** Compare repeated report builds: identical markdown/digest/totals => reproducible. */
export function verifyReportReproducible(a: V9EvidenceReport, b: V9EvidenceReport): { reproducible: boolean; digestA: string; digestB: string; acceptedSame: boolean; totalsSame: boolean } {
  return {
    reproducible: a.reportDigest === b.reportDigest && a.reportMarkdown === b.reportMarkdown && a.accepted === b.accepted,
    digestA: a.reportDigest, digestB: b.reportDigest, acceptedSame: a.accepted === b.accepted,
    totalsSame: JSON.stringify(a.totals) === JSON.stringify(b.totals),
  };
}
