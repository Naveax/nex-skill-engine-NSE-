/**
 * V9 WP16: source-level research review beyond star counts: license classification, source/tests
 * presence, primary-source preference, freshness and explicit reject/review reasons. No code is
 * copied or bundled; this module only scores candidate sources for research decisions.
 */

export type LicenseDecision = "allow" | "review" | "reject";

const ALLOW = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0", "0BSD", "Unlicense"]);
const REVIEW = new Set(["LGPL-2.1", "LGPL-3.0", "GPL-2.0", "GPL-3.0", "AGPL-3.0", "CC-BY-4.0", "CC-BY-SA-4.0", "MIT OR Apache-2.0", "Apache-2.0 OR MIT", "MIT/Apache-2.0"]);
const REJECT = new Set(["NOASSERTION", "UNKNOWN", "NONE", "CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "BUSL-1.1", "SSPL-1.0", "Proprietary"]);

export function classifyLicense(license: string | null | undefined): { decision: LicenseDecision; normalized: string; reason: string } {
  const raw = String(license ?? "").trim();
  const normalized = raw.replace(/^licen[cs]e[:\s]*/i, "").trim();
  if (!normalized) return { decision: "reject", normalized: "", reason: "missing license" };
  if (ALLOW.has(normalized)) return { decision: "allow", normalized, reason: "permissive license in allowlist" };
  if (REJECT.has(normalized) || /(^|\b)(NC|NonCommercial|NOASSERTION|UNKNOWN|NONE|BUSL|SSPL)(\b|$)/i.test(normalized)) return { decision: "reject", normalized, reason: "non-commercial/unknown/proprietary license excluded" };
  if (REVIEW.has(normalized) || /GPL|AGPL|LGPL|MPL|CC-BY/i.test(normalized)) return { decision: "review", normalized, reason: "copyleft/ambiguous license requires manual legal review before any code reuse" };
  return { decision: "review", normalized, reason: "unrecognized license string requires manual review" };
}

export interface SourceCandidate {
  id: string;
  repo: string;
  url?: string;
  license: string | null;
  stars?: number;
  hasSource: boolean;
  hasTests: boolean;
  primarySource: boolean;
  officialDocs?: boolean;
  lastCommitDaysAgo?: number;
  notes?: string;
}

export interface SourceReviewResult {
  id: string;
  repo: string;
  decision: "accept" | "reject" | "needs_review";
  score: number;
  checks: {
    license: { decision: LicenseDecision; normalized: string; reason: string };
    source: boolean;
    tests: boolean;
    primarySource: boolean;
    freshness: "fresh" | "aging" | "stale" | "unknown";
    starsNotDecisive: true;
  };
  reasons: string[];
}

export function reviewSourceCandidate(c: SourceCandidate): SourceReviewResult {
  const lic = classifyLicense(c.license);
  const reasons: string[] = [];
  let decision: SourceReviewResult["decision"] = "accept";
  if (lic.decision === "reject") { decision = "reject"; reasons.push(`license: ${lic.reason}`); }
  else if (lic.decision === "review") { decision = "needs_review"; reasons.push(`license: ${lic.reason}`); }
  if (!c.hasSource) { decision = "reject"; reasons.push("no inspectable source code"); }
  if (!c.hasTests) { if (decision === "accept") decision = "needs_review"; reasons.push("no tests found in source review"); }
  if (!c.primarySource && !c.officialDocs) { if (decision === "accept") decision = "needs_review"; reasons.push("not a primary source or official documentation"); }
  const freshness: SourceReviewResult["checks"]["freshness"] = c.lastCommitDaysAgo === undefined ? "unknown" : c.lastCommitDaysAgo <= 180 ? "fresh" : c.lastCommitDaysAgo <= 540 ? "aging" : "stale";
  if (freshness === "stale") reasons.push("last commit older than 540 days");
  let score = 0;
  if (lic.decision === "allow") score += 30; else if (lic.decision === "review") score += 10;
  if (c.hasSource) score += 20;
  if (c.hasTests) score += 20;
  if (c.primarySource) score += 15;
  if (c.officialDocs) score += 5;
  if (freshness === "fresh") score += 10; else if (freshness === "aging") score += 5;
  // Stars are recorded but never decisive (explicitly excluded from score).
  if (decision === "accept" && reasons.length === 0) reasons.push("license allowlisted, source and tests present, primary source, acceptable freshness");
  return { id: c.id, repo: c.repo, decision, score, checks: { license: lic, source: c.hasSource, tests: c.hasTests, primarySource: c.primarySource, freshness, starsNotDecisive: true }, reasons };
}

export function rankSourceCandidates(candidates: SourceCandidate[]): SourceReviewResult[] {
  const order = { accept: 0, needs_review: 1, reject: 2 } as const;
  return candidates.map(reviewSourceCandidate).sort((a, b) => order[a.decision] - order[b.decision] || b.score - a.score || a.id.localeCompare(b.id));
}

export function buildSourceResearchPlan(candidates: SourceCandidate[], opts: { maxAccepted?: number } = {}): { accepted: SourceReviewResult[]; needsReview: SourceReviewResult[]; rejected: SourceReviewResult[]; notes: string[] } {
  const ranked = rankSourceCandidates(candidates);
  const accepted = ranked.filter((r) => r.decision === "accept").slice(0, opts.maxAccepted ?? 10);
  return {
    accepted, needsReview: ranked.filter((r) => r.decision === "needs_review"), rejected: ranked.filter((r) => r.decision === "reject"),
    notes: [
      "Star counts are never used as a quality signal; license, source availability, tests, primary-source status and freshness drive decisions.",
      "Copyleft/ambiguous licenses require manual review; GPL/AGPL/NC/NOASSERTION are excluded from code reuse.",
      "Accepted sources still require independent verification of claims and tests before adopting any mechanism.",
    ],
  };
}
