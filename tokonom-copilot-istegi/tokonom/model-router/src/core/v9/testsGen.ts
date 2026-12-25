/**
 * TV9-R-1225 W02: generated boundary/error/authority/old-version test descriptors with an
 * independent golden oracle (trusted fixture, not derived from generator output). Includes a
 * faulty-version probe that must be caught. Runner returns only ids/statuses/counts (no raw body).
 */
import { generate } from "./policy.ts";
import type { V9GeneratedArtifact } from "./generator.ts";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface V9OracleOp {
  method: "GET" | "HEAD";
  path: string;
  allowedStatus: number;
  deniedStatus: number;
  wrongScopeStatus: number;
  invalidMethodStatus: number;
  upstreamErrorStatus: number;
  oldVersionStatus: number;
  requiredKeys: string[];
}
export interface V9GoldenOracle {
  schema: "tv9.oracle.v1";
  owner: "independent-golden-fixture";
  templateId: string;
  templateVersion: string;
  ops: Record<string, V9OracleOp>;
  boundary: { unknownOpStatus: number; maxPathLength: number; maxOpsPerContract: number };
  faultyVersion: { id: string; description: string; mode: "auth_bypass" | "missing_required_keys" | "missing_operation" };
}

export type V9TestCategory = "allowed" | "denied" | "invalid" | "boundary" | "error" | "authority" | "old-version";
export interface V9TestRequest {
  id?: string | null;
  method: string;
  path: string;
  token?: "valid" | "invalid" | "none" | "wrong-scope";
  headers?: Record<string, string>;
  caseKind?: string;
}
export type V9Expected =
  | { kind: "status"; status: number; requiredKeys?: string[] }
  | { kind: "status_non_200" }
  | { kind: "generator_reject" };
export interface V9GeneratedTest {
  testId: string;
  opId: string;
  category: V9TestCategory;
  request: V9TestRequest;
  expected: V9Expected;
  specInput?: unknown;
}
export interface V9TestSuite {
  schema: "tv9.testSuite.v1";
  templateId: string;
  version: string;
  fingerprint: string;
  oracleOwner: "independent-golden-fixture";
  oracleIndependent: true;
  categories: V9TestCategory[];
  generatorCaseCount: number;
  tests: V9GeneratedTest[];
  faultyVersion: V9GoldenOracle["faultyVersion"];
}
export interface V9InvokeResult {
  status: number;
  bodyKeys?: string[];
  error?: string;
}
export interface V9GeneratedTestResult {
  testId: string;
  opId: string;
  category: V9TestCategory;
  ok: boolean;
  expected: string;
  actualStatus: number | null;
  actualKeys?: string[];
}
export interface V9GeneratedTestRun {
  ok: boolean;
  total: number;
  pass: number;
  fail: number;
  oracleIndependent: true;
  rawContentReturned: false;
  results: V9GeneratedTestResult[];
  failures: Array<{ testId: string; opId: string; category: V9TestCategory; expected: string; actualStatus: number | null }>;
}

export function validateV9GoldenOracle(raw: unknown): { ok: true; oracle: V9GoldenOracle } | { ok: false; code: string } {
  if (!isObj(raw) || raw.schema !== "tv9.oracle.v1" || raw.owner !== "independent-golden-fixture") return { ok: false, code: "invalid_oracle" };
  if (typeof raw.templateId !== "string" || !ID_RE.test(raw.templateId.replace(/-/g, "_")) && !/^[a-z][a-z0-9-]{1,63}$/.test(raw.templateId)) return { ok: false, code: "invalid_oracle_template" };
  if (typeof raw.templateVersion !== "string" || !/^[A-Za-z0-9_.-]{1,24}$/.test(raw.templateVersion)) return { ok: false, code: "invalid_oracle_version" };
  if (!isObj(raw.ops) || Object.keys(raw.ops).length < 1 || Object.keys(raw.ops).length > 64) return { ok: false, code: "invalid_oracle_ops" };
  for (const [id, op] of Object.entries(raw.ops)) {
    if (!ID_RE.test(id) || !isObj(op)) return { ok: false, code: "invalid_oracle_op" };
    if (op.method !== "GET" && op.method !== "HEAD") return { ok: false, code: "invalid_oracle_method" };
    if (typeof op.path !== "string" || op.path.length > 200 || !/^([/][a-z0-9_-]+)+$/.test(op.path)) return { ok: false, code: "invalid_oracle_path" };
    for (const k of ["allowedStatus", "deniedStatus", "wrongScopeStatus", "invalidMethodStatus", "upstreamErrorStatus", "oldVersionStatus"] as const) {
      if (!Number.isSafeInteger(op[k]) || (op[k] as number) < 100 || (op[k] as number) > 599) return { ok: false, code: "invalid_oracle_status" };
    }
    if (!Array.isArray(op.requiredKeys) || op.requiredKeys.length > 32 || op.requiredKeys.some((k) => typeof k !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k))) return { ok: false, code: "invalid_oracle_keys" };
  }
  const b = raw.boundary;
  if (!isObj(b) || !Number.isSafeInteger(b.unknownOpStatus) || !Number.isSafeInteger(b.maxPathLength) || b.maxPathLength !== 200 || b.maxOpsPerContract !== 128) return { ok: false, code: "invalid_oracle_boundary" };
  const f = raw.faultyVersion;
  if (!isObj(f) || typeof f.id !== "string" || !ID_RE.test(f.id) || typeof f.description !== "string" || !["auth_bypass", "missing_required_keys", "missing_operation"].includes(String(f.mode))) return { ok: false, code: "invalid_oracle_faulty_version" };
  return { ok: true, oracle: raw as unknown as V9GoldenOracle };
}

function cloneSpec(spec: unknown): unknown {
  return JSON.parse(JSON.stringify(spec)) as unknown;
}

/** Build test descriptors from generator cases + independent oracle expectations. */
export function generateV9Tests(artifact: V9GeneratedArtifact, rawOracle: unknown): { ok: true; suite: V9TestSuite } | { ok: false; code: string } {
  const ov = validateV9GoldenOracle(rawOracle);
  if (!ov.ok) return ov;
  const oracle = ov.oracle;
  if (oracle.templateId !== artifact.templateId || oracle.templateVersion !== artifact.version) return { ok: false, code: "oracle_template_mismatch" };
  const artifactOps = artifact.surface.params.ops;
  const ids = Object.keys(oracle.ops).sort();
  if (JSON.stringify(ids) !== JSON.stringify(artifactOps.map((o) => o.id).sort())) return { ok: false, code: "oracle_ops_mismatch" };
  for (const op of artifactOps) {
    const o = oracle.ops[op.id];
    if (!o || o.method !== op.method || o.path !== op.path) return { ok: false, code: "oracle_route_mismatch" };
  }
  const tests: V9GeneratedTest[] = [];
  for (const op of [...artifactOps].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const o = oracle.ops[op.id];
    tests.push({ testId: `${op.id}:allowed`, opId: op.id, category: "allowed", request: { id: op.id, method: op.method, path: op.path, token: "valid", caseKind: "allowed" }, expected: { kind: "status", status: o.allowedStatus, requiredKeys: o.requiredKeys } });
    tests.push({ testId: `${op.id}:denied`, opId: op.id, category: "denied", request: { id: op.id, method: op.method, path: op.path, token: "none", caseKind: "denied" }, expected: { kind: "status", status: o.deniedStatus } });
    tests.push({ testId: `${op.id}:authority_wrong_scope`, opId: op.id, category: "authority", request: { id: op.id, method: op.method, path: op.path, token: "wrong-scope", headers: { "X-V9-Scope": "other" }, caseKind: "denied" }, expected: { kind: "status", status: o.wrongScopeStatus } });
    tests.push({ testId: `${op.id}:invalid_method`, opId: op.id, category: "invalid", request: { id: op.id, method: "POST", path: op.path, token: "valid", caseKind: "invalid" }, expected: { kind: "status", status: o.invalidMethodStatus } });
    tests.push({ testId: `${op.id}:error_upstream`, opId: op.id, category: "error", request: { id: op.id, method: op.method, path: op.path, token: "valid", headers: { "X-V9-Simulate-Error": "upstream_503" }, caseKind: "error" }, expected: { kind: "status", status: o.upstreamErrorStatus } });
    tests.push({ testId: `${op.id}:old_version_contract`, opId: op.id, category: "old-version", request: { id: op.id, method: op.method, path: op.path, token: "valid", headers: { "X-NEX-V9-Contract": "8.0" }, caseKind: "old-version" }, expected: { kind: "status", status: o.oldVersionStatus, requiredKeys: o.requiredKeys } });
  }
  // Boundary/invalid generator inputs must be rejected before any execution.
  const baseOp = artifactOps[0];
  const boundary: Array<{ testId: string; spec: unknown }> = [
    { testId: "boundary:empty_contract", spec: [] },
    { testId: "boundary:unknown_method", spec: [{ id: "x", method: "POST", path: "/x" }] },
    { testId: "boundary:duplicate_id", spec: [baseOp, baseOp] },
    { testId: "boundary:path_traversal", spec: [{ id: "escape", method: "GET", path: "/a/../b" }] },
    { testId: "boundary:path_too_long", spec: [{ id: "long", method: "GET", path: "/" + "a".repeat(oracle.boundary.maxPathLength) }] },
    { testId: "boundary:too_many_ops", spec: Array.from({ length: oracle.boundary.maxOpsPerContract + 1 }, (_, i) => ({ id: `op${i}`, method: "GET", path: `/p${i}` })) },
  ];
  for (const b of boundary) {
    tests.push({ testId: b.testId, opId: "contract", category: "boundary", request: { method: "GET", path: "/invalid" }, expected: { kind: "generator_reject" }, specInput: b.spec });
  }
  // Baseline generator cases must be represented (allowed/denied/invalid per op).
  const represented = new Set(tests.flatMap((t) => (t.category === "allowed" || t.category === "denied" || t.category === "invalid" ? [`${t.opId}:${t.category}`] : [])));
  for (const c of artifact.cases) {
    if (!represented.has(`${c.id}:${c.kind}`)) return { ok: false, code: "generator_cases_not_covered" };
  }
  return {
    ok: true,
    suite: {
      schema: "tv9.testSuite.v1", templateId: artifact.templateId, version: artifact.version, fingerprint: artifact.specFingerprint,
      oracleOwner: "independent-golden-fixture", oracleIndependent: true,
      categories: ["boundary", "error", "authority", "old-version", "allowed", "denied", "invalid"],
      generatorCaseCount: artifact.cases.length, tests, faultyVersion: oracle.faultyVersion,
    },
  };
}

function safeKeys(v: unknown): string[] {
  const out: string[] = [];
  if (Array.isArray(v)) for (const k of v.slice(0, 128)) if (typeof k === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k) && !out.includes(k)) out.push(k);
  return out.sort();
}

/** Execute descriptors. Only status numbers and key names are inspected; raw output is never returned. */
export async function runGeneratedV9Tests(suite: V9TestSuite, invoke: (req: V9TestRequest) => Promise<V9InvokeResult> | V9InvokeResult): Promise<V9GeneratedTestRun> {
  const results: V9GeneratedTestResult[] = [];
  for (const t of suite.tests) {
    if (t.expected.kind === "generator_reject") {
      let rejected = false;
      try { generate(cloneSpec(t.specInput)); } catch { rejected = true; }
      results.push({ testId: t.testId, opId: t.opId, category: t.category, ok: rejected, expected: "generator_reject", actualStatus: null });
      continue;
    }
    let status = 0;
    let actualKeys: string[] = [];
    try {
      const r = await invoke(cloneSpec(t.request) as V9TestRequest);
      status = Number.isSafeInteger(r?.status) ? Number(r.status) : 0;
      actualKeys = safeKeys(r?.bodyKeys);
    } catch {
      status = 0;
    }
    let ok = false;
    let expectedLabel = "";
    if (t.expected.kind === "status") {
      expectedLabel = `status:${t.expected.status}`;
      if (t.expected.status === 200) ok = status === 200 && (t.expected.requiredKeys ?? []).every((k) => actualKeys.includes(k));
      else ok = status === t.expected.status;
    } else {
      expectedLabel = "status_non_200";
      ok = status > 0 && status !== 200 && status < 600;
    }
    results.push({ testId: t.testId, opId: t.opId, category: t.category, ok, expected: expectedLabel, actualStatus: status, ...(actualKeys.length ? { actualKeys } : {}) });
  }
  const failures = results.filter((r) => !r.ok).map((r) => ({ testId: r.testId, opId: r.opId, category: r.category, expected: r.expected, actualStatus: r.actualStatus }));
  return { ok: failures.length === 0 && results.length > 0, total: results.length, pass: results.length - failures.length, fail: failures.length, oracleIndependent: true, rawContentReturned: false, results, failures };
}

/**
 * Faulty-version probe: wrap an otherwise working handler with a version-specific defect and
 * confirm the generated suite actually catches it (at least one failing independent assertion).
 */
export async function runFaultyVersionProbe(suite: V9TestSuite, workingInvoke: (req: V9TestRequest) => Promise<V9InvokeResult> | V9InvokeResult): Promise<{
  faultyVersionId: string;
  faultyMode: string;
  caught: boolean;
  faultyPass: number;
  faultyFail: number;
  failingTestIds: string[];
  workingOk: boolean;
}> {
  const mode = suite.faultyVersion.mode;
  const faultyInvoke = async (req: V9TestRequest): Promise<V9InvokeResult> => {
    const r = await workingInvoke(req);
    if (mode === "auth_bypass") {
      if (req.token === "none" || req.token === "wrong-scope") return { status: 200, bodyKeys: ["ok"] };
      return r;
    }
    if (mode === "missing_required_keys") {
      if (req.token === "valid") return { ...r, bodyKeys: (r.bodyKeys ?? []).filter((k) => k === "ok") };
      return r;
    }
    // missing_operation: older version lacks the last declared route
    if (req.path === "/v1/v9/status" || req.path === "/v1/health") return { status: 404 };
    return r;
  };
  const working = await runGeneratedV9Tests(suite, workingInvoke);
  const faulty = await runGeneratedV9Tests(suite, faultyInvoke);
  const failingTestIds = faulty.failures.map((f) => f.testId);
  return { faultyVersionId: suite.faultyVersion.id, faultyMode: mode, caught: faulty.fail > 0, faultyPass: faulty.pass, faultyFail: faulty.fail, failingTestIds, workingOk: working.ok };
}
