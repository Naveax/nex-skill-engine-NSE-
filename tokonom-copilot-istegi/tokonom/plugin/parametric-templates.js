"use strict";
/**
 * TV4-R-1225 E44: local parametric generators for new test matrices, schema skeletons and deterministic reports.
 * Deterministic same-input generation, user-region preservation, independent expected values and template economics.
 * No model calls, no dynamic model code execution, no raw user data.
 */
const GENERATED_START = "// @generated:start";
const GENERATED_END = "// @generated:end";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") { const out = {}; for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]); return out; }
  return value;
}
function stableJson(value) { return JSON.stringify(canonical(value)); }
function deepEqual(a, b) { return stableJson(a) === stableJson(b); }
function clip(value, max = 160) { const s = typeof value === "string" ? value : stableJson(value); return s.length > max ? s.slice(0, max) + "..." : s; }

function validateScenarioSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object") return ["SPEC_NOT_OBJECT"];
  if (!spec.suiteName || typeof spec.suiteName !== "string") errors.push("SUITE_NAME_REQUIRED");
  if (!Array.isArray(spec.scenarios) || !spec.scenarios.length) errors.push("SCENARIOS_REQUIRED");
  else spec.scenarios.forEach((s, i) => { if (!s || !s.name || typeof s.name !== "string") errors.push(`scenario[${i}]:name`); if (!("expected" in s)) errors.push(`scenario[${i}]:expected`); });
  return errors;
}

function generateTestMatrixFile(spec) {
  const errors = validateScenarioSpec(spec);
  if (errors.length) return { ok: false, code: "INVALID_SCENARIO_SPEC", errors };
  const scenarios = spec.scenarios.map((s) => ({ name: String(s.name), setup: s.setup ?? null, action: s.action ?? null, input: s.input ?? null, expected: s.expected }));
  return {
    ok: true, stable: true, generatorVersion: "1.0.0",
    content: [
      GENERATED_START,
      `// deterministic local test matrix generator v1.0.0 for ${String(spec.suiteName).slice(0, 60)}`,
      'const assert = require("node:assert/strict");',
      "const scenarios = " + stableJson(scenarios) + ";",
      "function runScenario(candidate, scenario) { const actual = candidate(JSON.parse(JSON.stringify(scenario.input))); assert.deepStrictEqual(actual, scenario.expected); return { name: scenario.name, pass: true }; }",
      "function runAll(candidate) { return scenarios.map((s) => runScenario(candidate, s)); }",
      "module.exports = { scenarios, runScenario, runAll };",
      GENERATED_END,
      "",
    ].join("\n"),
  };
}

function runTestMatrixAgainstCandidate(spec, candidateFn) {
  const errors = validateScenarioSpec(spec);
  if (errors.length) return { ok: false, allPassed: false, code: "INVALID_SCENARIO_SPEC", errors };
  if (typeof candidateFn !== "function") return { ok: false, allPassed: false, code: "CANDIDATE_FUNCTION_REQUIRED" };
  const details = []; let passed = 0, failed = 0;
  for (const s of spec.scenarios) {
    let actual, err = null;
    try { actual = candidateFn(s.input === undefined ? null : JSON.parse(JSON.stringify(s.input))); } catch (e) { err = String(e && e.message ? e.message : e).slice(0, 120); }
    const pass = err === null && deepEqual(actual, s.expected);
    if (pass) passed++; else { failed++; details.push({ name: s.name, pass: false, expected: clip(s.expected), actual: err ? "THROW:" + err : clip(actual) }); }
  }
  return { ok: true, allPassed: failed === 0, passed, failed, details, independentExpectedValues: true, fakePassPrevented: failed > 0 };
}

function generateSchemaSkeleton(spec) {
  const errors = [];
  if (!spec || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(spec.typeName ?? ""))) errors.push("INVALID_TYPE_NAME");
  if (!Array.isArray(spec?.fields) || !spec.fields.length) errors.push("FIELDS_REQUIRED");
  else spec.fields.forEach((f, i) => { if (!f || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(f.name ?? ""))) errors.push(`field[${i}]:name`); if (!f || !["string", "number", "boolean", "object", "array", "unknown"].includes(f.type)) errors.push(`field[${i}]:type`); });
  if (errors.length) return { ok: false, code: "INVALID_SCHEMA_SPEC", errors };
  const typeName = spec.typeName;
  const lines = [GENERATED_START, `// deterministic schema skeleton generator v1.0.0 for ${typeName}`, `export interface ${typeName} {`];
  for (const f of spec.fields) lines.push(`  ${f.name}${f.optional ? "?" : ""}: ${f.type === "unknown" ? "unknown" : f.type === "array" ? "unknown[]" : f.type};`);
  lines.push("}", `export function adapt${typeName}(raw: Record<string, unknown>): ${typeName} {`);
  for (const f of spec.fields) lines.push(`  // ${f.name}: verify at boundary; do not fabricate missing required values`);
  lines.push(`  return raw as unknown as ${typeName};`, "}", GENERATED_END, "");
  return { ok: true, stable: true, generatorVersion: "1.0.0", content: lines.join("\n"), interfaceName: typeName };
}

function extractGeneratedBlock(text) {
  const s = String(text ?? ""); const a = s.indexOf(GENERATED_START); const b = s.indexOf(GENERATED_END);
  if (a < 0 || b < 0 || b < a) return null;
  return { prefix: s.slice(0, a), block: s.slice(a, b + GENERATED_END.length), suffix: s.slice(b + GENERATED_END.length) };
}
function mergeGeneratedSkeleton(existing, generated) {
  const gen = extractGeneratedBlock(generated); if (!gen) return { ok: false, code: "GENERATED_BLOCK_MARKERS_MISSING_IN_NEW_CONTENT" };
  const curText = String(existing ?? "");
  if (curText.trim() === "") return { ok: true, content: generated, changed: true, userRegionPreserved: true, userRegionBytes: 0, code: "CREATED_FROM_GENERATOR" };
  const cur = extractGeneratedBlock(curText);
  if (!cur) return { ok: false, code: "EXISTING_USER_FILE_WITHOUT_MARKERS_REFUSED", userRegionPreserved: true, note: "do not overwrite user-authored file; suggest diff only" };
  const content = cur.prefix + gen.block + cur.suffix; const changed = content !== curText;
  return { ok: true, content, changed, userRegionPreserved: true, userRegionBytes: Buffer.byteLength(cur.prefix + cur.suffix, "utf8"), code: changed ? "GENERATED_REGION_UPDATED_USER_REGION_PRESERVED" : "STABLE_NO_DIFF_SECOND_RUN" };
}

function generateDeterministicReport(input = {}) {
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const counts = { total: tests.length, passed: tests.filter((t) => t.status === "passed").length, failed: tests.filter((t) => t.status === "failed" || t.status === "error").length, skipped: tests.filter((t) => t.status === "skipped").length };
  const failed = tests.filter((t) => t.status === "failed" || t.status === "error").map((t) => ({ id: String(t.id), reason: t.reason ? String(t.reason).slice(0, 80) : null })).sort((a, b) => a.id.localeCompare(b.id));
  const diff = (Array.isArray(input.diffRows) ? input.diffRows : []).map((r) => ({ file: String(r.file ?? "").slice(0, 120), added: Number(r.added ?? 0), removed: Number(r.removed ?? 0) })).sort((a, b) => a.file.localeCompare(b.file));
  const report = { schema: "tokonom.localReport.v1", generatorVersion: "1.0.0", version: String(input.version ?? "unknown"), counts, failed, diff, modelGeneratedNumbers: false };
  return { ok: true, stable: true, report, markdown: ["# Local test report", `version: ${report.version}`, `total=${counts.total} passed=${counts.passed} failed=${counts.failed} skipped=${counts.skipped}`, ...failed.map((f) => `- FAIL ${f.id}${f.reason ? " (" + f.reason + ")" : ""}`), ...diff.map((d) => `- ${d.file}: +${d.added} -${d.removed}`)].join("\n") };
}

function templateEconomics(input = {}) {
  const vals = [input.printCostUnits, input.normalSolveCostUnits, input.localApplyVerifyCostUnits, input.expectedRecoveryCostUnits];
  if (!vals.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) return { ok: false, code: "INVALID_ECONOMICS_INPUT" };
  const perUseSaving = input.normalSolveCostUnits - input.localApplyVerifyCostUnits - input.expectedRecoveryCostUnits;
  if (perUseSaving <= 0) return { ok: true, perUseSavingUnits: Number(perUseSaving.toFixed(6)), breakEvenUses: null, firstProfitableUse: null, decision: "NEVER_PAYBACK", note: "modeled units only; not real money" };
  const breakEvenUses = Math.ceil(input.printCostUnits / perUseSaving);
  const exactBreakEven = input.printCostUnits / perUseSaving;
  return {
    ok: true, printCostUnits: input.printCostUnits, normalSolveCostUnits: input.normalSolveCostUnits, localApplyVerifyCostUnits: input.localApplyVerifyCostUnits, expectedRecoveryCostUnits: input.expectedRecoveryCostUnits,
    perUseSavingUnits: Number(perUseSaving.toFixed(6)), breakEvenUses, exactBreakEvenUses: Number(exactBreakEven.toFixed(6)),
    breakEvenIsExactTie: Math.abs(exactBreakEven - breakEvenUses) < 1e-12, firstProfitableUse: breakEvenUses + 1, decision: "PAYBACK_AFTER_BREAK_EVEN", modeledOnly: true, actualBilling: "UNKNOWN",
  };
}

function classifyLargeWrites(records = []) {
  const list = Array.isArray(records) ? records : []; const out = { total: list.length, totalBytes: 0, eligibleTemplates: [], ineligible: [], note: "large past write alone is not proof it was unnecessary" };
  for (const r of list) {
    const bytes = Number(r.bytes ?? 0) || 0; out.totalBytes += bytes;
    const kind = String(r.kind ?? "unknown");
    const eligible = ["test_matrix", "report", "schema_skeleton"].includes(kind) && r.hasUserData !== true && r.repeatedPattern !== false;
    const item = { id: r.id ?? null, kind, bytes, patternEligible: eligible, reason: eligible ? "GENERATOR_OR_TEMPLATE_ELIGIBLE" : (r.kind === "product_logic" ? "UNIQUE_PRODUCT_LOGIC_KEEP_MODEL" : r.hasUserData ? "USER_DATA_OR_CUSTOM_REGION_KEEP" : "NOT_A_TEMPLATE_PATTERN") };
    if (eligible) out.eligibleTemplates.push(item); else out.ineligible.push(item);
  }
  return out;
}

module.exports = {
  GENERATED_START, GENERATED_END, generateTestMatrixFile, runTestMatrixAgainstCandidate, generateSchemaSkeleton, mergeGeneratedSkeleton,
  generateDeterministicReport, templateEconomics, classifyLargeWrites, deepEqual,
};