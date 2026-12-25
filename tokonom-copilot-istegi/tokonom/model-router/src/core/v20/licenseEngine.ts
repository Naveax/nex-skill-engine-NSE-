/**
 * V20 WP775/WP779: license compatibility engine + third-party source manifest validation.
 * Project distribution license is MIT (package.json). No copyleft/ambiguous component is ever
 * auto-adopted; verified permissive licenses are compatible with attribution obligations.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type CompatibilityStatus = "COMPATIBLE" | "COMPATIBLE_WITH_ATTRIBUTION" | "COMPATIBLE_WITH_CONDITIONS" | "REQUIRES_USER_DECISION" | "INCOMPATIBLE" | "UNKNOWN";
export type UseMode = "vendored" | "dependency" | "sidecar" | "reference";

export interface LicenseInfo {
  id: string;
  name: string;
  family: "permissive" | "weak-copyleft" | "strong-copyleft" | "network-copyleft" | "source-available" | "public-domain" | "unknown";
  patentClause: boolean;
  copyleft: "none" | "file" | "library" | "project" | "network" | "unknown";
}

export const KNOWN_LICENSES: Record<string, LicenseInfo> = {
  MIT: { id: "MIT", name: "MIT License", family: "permissive", patentClause: false, copyleft: "none" },
  "BSD-2-Clause": { id: "BSD-2-Clause", name: "BSD 2-Clause", family: "permissive", patentClause: false, copyleft: "none" },
  "BSD-3-Clause": { id: "BSD-3-Clause", name: "BSD 3-Clause", family: "permissive", patentClause: false, copyleft: "none" },
  ISC: { id: "ISC", name: "ISC License", family: "permissive", patentClause: false, copyleft: "none" },
  "Apache-2.0": { id: "Apache-2.0", name: "Apache License 2.0", family: "permissive", patentClause: true, copyleft: "none" },
  "MPL-2.0": { id: "MPL-2.0", name: "Mozilla Public License 2.0", family: "weak-copyleft", patentClause: true, copyleft: "file" },
  "LGPL-2.1-only": { id: "LGPL-2.1-only", name: "LGPL 2.1", family: "weak-copyleft", patentClause: false, copyleft: "library" },
  "LGPL-3.0-only": { id: "LGPL-3.0-only", name: "LGPL 3.0", family: "weak-copyleft", patentClause: true, copyleft: "library" },
  "GPL-2.0-only": { id: "GPL-2.0-only", name: "GPL 2.0", family: "strong-copyleft", patentClause: false, copyleft: "project" },
  "GPL-3.0-only": { id: "GPL-3.0-only", name: "GPL 3.0", family: "strong-copyleft", patentClause: true, copyleft: "project" },
  "AGPL-3.0-only": { id: "AGPL-3.0-only", name: "AGPL 3.0", family: "network-copyleft", patentClause: true, copyleft: "network" },
  "BUSL-1.1": { id: "BUSL-1.1", name: "Business Source License 1.1", family: "source-available", patentClause: false, copyleft: "unknown" },
  "SSPL-1.0": { id: "SSPL-1.0", name: "Server Side Public License 1.0", family: "source-available", patentClause: false, copyleft: "network" },
  "Elastic-2.0": { id: "Elastic-2.0", name: "Elastic License 2.0", family: "source-available", patentClause: false, copyleft: "unknown" },
  Unlicense: { id: "Unlicense", name: "The Unlicense", family: "public-domain", patentClause: false, copyleft: "none" },
  "CC0-1.0": { id: "CC0-1.0", name: "CC0 1.0", family: "public-domain", patentClause: false, copyleft: "none" },
  NOASSERTION: { id: "NOASSERTION", name: "No license assertion", family: "unknown", patentClause: false, copyleft: "unknown" },
  UNKNOWN: { id: "UNKNOWN", name: "Unknown license", family: "unknown", patentClause: false, copyleft: "unknown" },
};

export function normalizeLicenseId(raw: string | null | undefined): string {
  if (!raw) return "UNKNOWN";
  let s = String(raw).trim();
  // SPDX expressions with OR/AND are not auto-collapsed; keep them for user decision unless simple known alias.
  const low = s.toLowerCase().replace(/[_]/g, "-").replace(/\s+/g, " ");
  if (low === "mit" || low === "mit license" || low === "expat") return "MIT";
  if (low === "apache-2.0" || low === "apache 2.0" || low === "apache license 2.0" || low === "apache-2") return "Apache-2.0";
  if (low === "bsd-2-clause" || low === "bsd 2-clause" || low === "simplified bsd") return "BSD-2-Clause";
  if (low === "bsd-3-clause" || low === "bsd 3-clause" || low === "new bsd") return "BSD-3-Clause";
  if (low === "isc" || low === "isc license") return "ISC";
  if (low === "mpl-2.0" || low === "mozilla public license 2.0") return "MPL-2.0";
  if (low === "lgpl-2.1" || low === "lgpl-2.1-only" || low === "lgpl-2.1-or-later") return "LGPL-2.1-only";
  if (low === "lgpl-3.0" || low === "lgpl-3.0-only" || low === "lgpl-3.0-or-later") return "LGPL-3.0-only";
  if (low === "gpl-2.0" || low === "gpl-2.0-only" || low === "gpl-2.0-or-later") return "GPL-2.0-only";
  if (low === "gpl-3.0" || low === "gpl-3.0-only" || low === "gpl-3.0-or-later") return "GPL-3.0-only";
  if (low === "agpl-3.0" || low === "agpl-3.0-only" || low === "agpl-3.0-or-later") return "AGPL-3.0-only";
  if (low === "busl-1.1" || low === "business source license 1.1") return "BUSL-1.1";
  if (low === "sspl-1.0" || low === "server side public license") return "SSPL-1.0";
  if (low === "elastic-2.0" || low === "elastic license 2.0") return "Elastic-2.0";
  if (low === "unlicense" || low === "the unlicense") return "Unlicense";
  if (low === "cc0-1.0" || low === "cc0") return "CC0-1.0";
  if (low === "noassertion" || low === "none" || low === "other") return "NOASSERTION";
  const exact = Object.keys(KNOWN_LICENSES).find((k) => k.toLowerCase() === low);
  return exact ?? (s.length > 0 ? s : "UNKNOWN");
}

export function detectLicenseFromText(text: string): string {
  const t = text ?? "";
  if (/MIT License|Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t) && !/GNU (GENERAL PUBLIC|AFFERO)/i.test(t)) return "MIT";
  if (/Apache License,?\s+Version 2\.0/i.test(t)) return "Apache-2.0";
  if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(t)) return "AGPL-3.0-only";
  if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(t)) return /Version 2\.1/i.test(t) ? "LGPL-2.1-only" : "LGPL-3.0-only";
  if (/GNU GENERAL PUBLIC LICENSE/i.test(t)) return /Version 3/i.test(t) ? "GPL-3.0-only" : "GPL-2.0-only";
  if (/Mozilla Public License,?\s+Version 2\.0/i.test(t)) return "MPL-2.0";
  if (/Redistribution and use in source and binary forms/i.test(t)) return /3\.\s*Neither the name|Neither the name of/i.test(t) ? "BSD-3-Clause" : "BSD-2-Clause";
  if (/Permission to use, copy, modify, and\/or distribute/i.test(t)) return "ISC";
  if (/Business Source License/i.test(t)) return "BUSL-1.1";
  if (/Server Side Public License/i.test(t)) return "SSPL-1.0";
  if (/Elastic License 2\.0|\bELv2\b/i.test(t)) return "Elastic-2.0";
  if (/This is free and unencumbered software released into the public domain/i.test(t)) return "Unlicense";
  return "UNKNOWN";
}

export interface LicenseEvaluationInput {
  component: string;
  licenseId: string | null | undefined;
  licenseFileVerified: boolean;
  licenseText?: string | null;
  metadataLicense?: string | null;
  useMode: UseMode;
}

export interface LicenseEvaluation {
  component: string;
  projectLicense: string;
  licenseId: string;
  compatibility: CompatibilityStatus;
  autoAdoptable: boolean;
  reasons: string[];
  obligations: string[];
  requirements: { notice: boolean; licenseText: boolean; sourceDisclosure: boolean; patentClause: boolean; userDecision: boolean };
}

export function evaluateLicenseCompatibility(projectLicense: string, input: LicenseEvaluationInput): LicenseEvaluation {
  const project = normalizeLicenseId(projectLicense);
  let id = normalizeLicenseId(input.licenseId);
  const textDetected = input.licenseText ? detectLicenseFromText(input.licenseText) : "UNKNOWN";
  const reasons: string[] = [];
  const obligations: string[] = [];
  if (project !== "MIT") reasons.push(`project license is ${project}, not the audited MIT distribution assumptions`);
  if (input.metadataLicense && id !== "UNKNOWN" && input.metadataLicense.trim() && normalizeLicenseId(input.metadataLicense) !== id) {
    reasons.push(`license metadata mismatch: input=${id} vs metadata=${normalizeLicenseId(input.metadataLicense)}`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "REQUIRES_USER_DECISION", autoAdoptable: false, reasons, obligations: ["manual reconciliation of conflicting license metadata"], requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: false, userDecision: true } };
  }
  if (textDetected !== "UNKNOWN" && id !== "UNKNOWN" && id !== "NOASSERTION" && textDetected !== id) {
    reasons.push(`license text mismatch: metadata/id=${id} vs text-detected=${textDetected}`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "REQUIRES_USER_DECISION", autoAdoptable: false, reasons, obligations: ["manual license file review required"], requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: false, userDecision: true } };
  }
  if (input.licenseText && (id === "UNKNOWN" || id === "NOASSERTION")) id = textDetected;
  const info = KNOWN_LICENSES[id];
  if (!input.licenseFileVerified) {
    reasons.push("license file not verified at pinned revision; metadata-only license cannot be auto-adopted");
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "UNKNOWN", autoAdoptable: false, reasons, obligations: ["verify LICENSE file at pinned commit"], requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: false, userDecision: true } };
  }
  if (!info || info.family === "unknown") {
    reasons.push(`unknown or unasserted license (${id}); no automatic adoption`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "UNKNOWN", autoAdoptable: false, reasons, obligations: ["obtain explicit license grant or user decision"], requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: false, userDecision: true } };
  }
  if (info.family === "permissive" || info.family === "public-domain") {
    if (info.family === "public-domain") {
      obligations.push("retain provenance and license notice (public-domain dedication)");
      return { component: input.component, projectLicense: project, licenseId: id, compatibility: "COMPATIBLE_WITH_ATTRIBUTION", autoAdoptable: true, reasons: [`${id} is a permissive public-domain dedication compatible with MIT distribution`], obligations, requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: false, userDecision: false } };
    }
    obligations.push("retain copyright notice, license text and attribution in THIRD_PARTY_NOTICES / distribution");
    if (id === "Apache-2.0") obligations.push("include Apache-2.0 LICENSE, preserve NOTICE file if present, state modifications, patent termination applies");
    if (id === "BSD-3-Clause") obligations.push("do not use contributor names for endorsement without permission");
    reasons.push(`${id} is permissive and compatible with MIT distribution under attribution obligations`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "COMPATIBLE_WITH_ATTRIBUTION", autoAdoptable: true, reasons, obligations, requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: info.patentClause, userDecision: false } };
  }
  if (info.family === "weak-copyleft") {
    if (info.copyleft === "library" && input.useMode !== "sidecar" && input.useMode !== "reference") {
      reasons.push(`${id} library copyleft requires dynamic linking/separate-process conditions; in-process ${input.useMode} requires explicit user decision`);
      return { component: input.component, projectLicense: project, licenseId: id, compatibility: "REQUIRES_USER_DECISION", autoAdoptable: false, reasons, obligations: ["separate library/process boundary, license text, relinking rights/source disclosure obligations"], requirements: { notice: true, licenseText: true, sourceDisclosure: true, patentClause: info.patentClause, userDecision: true } };
    }
    obligations.push("file-level copyleft: preserve license notices; modified MPL files must remain under MPL with source available");
    reasons.push(`${id} is compatible with conditions (${info.copyleft} copyleft) — manual compliance review required before adoption`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "COMPATIBLE_WITH_CONDITIONS", autoAdoptable: false, reasons, obligations, requirements: { notice: true, licenseText: true, sourceDisclosure: info.copyleft !== "library", patentClause: info.patentClause, userDecision: false } };
  }
  if (info.family === "source-available") {
    reasons.push(`${id} is source-available with commercial/usage restrictions; requires user decision`);
    return { component: input.component, projectLicense: project, licenseId: id, compatibility: "REQUIRES_USER_DECISION", autoAdoptable: false, reasons, obligations: ["review commercial/use restrictions; do not auto-adopt"], requirements: { notice: true, licenseText: true, sourceDisclosure: false, patentClause: info.patentClause, userDecision: true } };
  }
  // strong / network copyleft (GPL/AGPL): never auto-banned and never auto-adopted.
  reasons.push(`${id} (${info.family}) imposes copyleft/network-source obligations on combined distribution; explicit user compatibility decision required before any adoption`);
  obligations.push(info.copyleft === "network" ? "network source offering obligations may apply; legal review required" : "derivative distribution likely must be licensed under compatible copyleft terms; legal review required");
  return { component: input.component, projectLicense: project, licenseId: id, compatibility: "REQUIRES_USER_DECISION", autoAdoptable: false, reasons, obligations, requirements: { notice: true, licenseText: true, sourceDisclosure: true, patentClause: info.patentClause, userDecision: true } };
}

export interface ThirdPartyComponentManifest {
  id: string; name: string; version: string; sourceType: "vendored" | "dependency" | "reference";
  repository: string; tag?: string | null; commitSha: string; subPath?: string | null;
  originalUrl?: string | null; originalSha256?: string | null; originalLicense?: string | null;
  licenseSpdx: string; licenseFile: string; localPaths: string[];
  attribution: string; modifications: string; securityReview: string; benchmarkEvidence: string[];
}
export interface SourceManifest {
  schema: string; generatedAt: string; projectLicense: string; components: ThirdPartyComponentManifest[];
}

export function sha256File(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }

export function validateSourceManifest(manifest: SourceManifest, root = process.cwd()): { ok: boolean; errors: string[]; warnings: string[]; componentsChecked: number; componentResults: Array<{ id: string; ok: boolean; licenseStatus: CompatibilityStatus; errors: string[] }> } {
  const errors: string[] = []; const warnings: string[] = []; const componentResults: Array<{ id: string; ok: boolean; licenseStatus: CompatibilityStatus; errors: string[] }> = [];
  if (manifest?.schema !== "v20.sourceManifest.v1") errors.push(`unsupported schema: ${manifest?.schema}`);
  for (const c of manifest?.components ?? []) {
    const cerr: string[] = [];
    if (!/^[0-9a-f]{40}$/i.test(c.commitSha)) cerr.push("commitSha must be a pinned 40-hex commit/tag object SHA");
    if (!/^[0-9a-f]{64}$/i.test(c.originalSha256 ?? "")) cerr.push("originalSha256 must be a 64-hex SHA-256");
    if (!c.attribution || c.attribution.trim().length < 5) cerr.push("attribution missing");
    if (!c.licenseFile || !existsSync(join(root, c.licenseFile))) cerr.push(`licenseFile missing: ${c.licenseFile}`);
    if (!Array.isArray(c.localPaths) || c.localPaths.length === 0) cerr.push("localPaths empty");
    for (const p of c.localPaths ?? []) { if (!existsSync(join(root, p))) cerr.push(`local file missing: ${p}`); }
    if (c.licenseFile && existsSync(join(root, c.licenseFile))) {
      const licText = readFileSync(join(root, c.licenseFile), "utf8");
      const detected = detectLicenseFromText(licText);
      if (detected !== "UNKNOWN" && normalizeLicenseId(c.licenseSpdx) !== detected) cerr.push(`license file text (${detected}) does not match licenseSpdx ${c.licenseSpdx}`);
    }
    const evalr = evaluateLicenseCompatibility(manifest.projectLicense, { component: c.name, licenseId: c.licenseSpdx, licenseFileVerified: !!(c.licenseFile && existsSync(join(root, c.licenseFile))), licenseText: c.licenseFile && existsSync(join(root, c.licenseFile)) ? readFileSync(join(root, c.licenseFile), "utf8") : null, useMode: c.sourceType === "vendored" ? "vendored" : c.sourceType === "dependency" ? "dependency" : "reference" });
    if (c.sourceType === "vendored" && !evalr.autoAdoptable) cerr.push(`vendored component is not auto-adoptable: ${evalr.compatibility}`);
    if (c.sourceType === "dependency" && !evalr.autoAdoptable) cerr.push(`dependency component is not auto-adoptable: ${evalr.compatibility}`);
    if (c.sourceType === "vendored" && !c.modifications) warnings.push(`${c.id}: modification summary empty (state unmodified if true)`);
    if (c.sourceType === "vendored") { if (!c.securityReview) cerr.push("securityReview missing for vendored component"); if (!Array.isArray(c.benchmarkEvidence) || c.benchmarkEvidence.length === 0) warnings.push(`${c.id}: benchmarkEvidence empty`); }
    const ok = cerr.length === 0; if (!ok) errors.push(...cerr.map((e) => `${c.id}: ${e}`)); componentResults.push({ id: c.id, ok, licenseStatus: evalr.compatibility, errors: cerr });
  }
  if ((manifest?.components ?? []).length === 0) errors.push("manifest has no components");
  return { ok: errors.length === 0, errors, warnings, componentsChecked: componentResults.length, componentResults };
}
