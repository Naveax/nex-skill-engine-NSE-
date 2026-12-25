import type { PolicyClass, PrivacyClass } from "./types.ts";

const ORDER: Record<PrivacyClass, number> = { public: 0, synthetic: 1, private: 2, sensitive: 3 };

export function isPrivacyClass(value: unknown): value is PrivacyClass {
  return value === "public" || value === "synthetic" || value === "private" || value === "sensitive";
}

/** Returns the more restrictive of two privacy classes. */
export function mostRestrictive(a: PrivacyClass, b: PrivacyClass): PrivacyClass {
  return ORDER[a] >= ORDER[b] ? a : b;
}

export function privacyRank(p: PrivacyClass): number {
  return ORDER[p];
}

/**
 * Default policy matrix. Conservative:
 * - sensitive: zero-retention models only
 * - private: zero-retention + retained-no-train models; never train-on-data, not-ZDR or unknown retention
 * - public/synthetic: everything
 */
export function privacyAllows(modelPolicy: PolicyClass, taskPrivacy: PrivacyClass): boolean {
  if (taskPrivacy === "public" || taskPrivacy === "synthetic") return true;
  if (taskPrivacy === "private") return modelPolicy === "zero_retention" || modelPolicy === "retained_no_train";
  return modelPolicy === "zero_retention";
}

export function explainPolicyDenial(modelPolicy: PolicyClass, taskPrivacy: PrivacyClass): string {
  if (privacyAllows(modelPolicy, taskPrivacy)) return "";
  return `policy '${modelPolicy}' is not allowed for ${taskPrivacy} data`;
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-./+]{12,}/i,
  /\bAWS_SECRET_ACCESS_KEY\b/,
  /\b\d{3}-\d{2}-\d{4}\b/, // US SSN-like
];

/** Heuristic escalation: prompts containing credential-like material are treated as sensitive. */
export function detectSensitiveContent(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  for (const p of SENSITIVE_PATTERNS) if (p.test(t)) return true;
  return false;
}

export function projectPrivacyFromValue(value: unknown, fallback: PrivacyClass): PrivacyClass {
  return isPrivacyClass(value) ? value : fallback;
}

export function policyLabel(policy: PolicyClass): string {
  switch (policy) {
    case "zero_retention":
      return "zero-retention";
    case "retained_no_train":
      return "retained (no training)";
    case "retained_train":
      return "trains on data";
    case "not_zdr":
      return "not ZDR";
    default:
      return "unknown";
  }
}
