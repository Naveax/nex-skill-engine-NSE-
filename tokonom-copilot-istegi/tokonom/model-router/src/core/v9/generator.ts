/**
 * TV9-R-1225 W01/W06/W09: bounded local code generator from a trusted internal read-only API
 * contract. Produces real types, request definitions, a thin client adapter (no business logic or
 * ACL generation; per-route authorization stays in the host's existing authorized transport),
 * documentation and test inputs. Template store enforces allowlist/version/license/AST/content
 * digest, dry-run/diff in an isolated temp root, never overwrites manual edits, invalidates cache
 * on version change, surfaces only trusted id + verified parameters to the model, and detects
 * docs-vs-implementation drift without returning secret field names or values.
 * No external references, eval, shell, dynamic package loading, symlink or out-of-scope paths.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { generate, type V9GeneratedCase } from "./policy.ts";

const requireCjs = createRequire(import.meta.url);
type TsApi = typeof import("typescript");
let tsCache: TsApi | null | undefined;
function loadTs(): TsApi | null {
  if (tsCache !== undefined) return tsCache;
  try { tsCache = requireCjs("typescript") as TsApi; } catch { tsCache = null; }
  return tsCache;
}

export function v9Sha256(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TPL_RE = /^[a-z][a-z0-9-]{1,63}$/;
const VERSION_RE = /^[A-Za-z0-9_.-]{1,24}$/;
const LICENSE_RE = /^[A-Za-z0-9 ._+-]{2,64}$/;
const SECRET_KEY_RE = /(token|secret|password|passwd|pwd|cookie|authorization|api[_-]?key|credential|private[_-]?key|session[_-]?id)/i;
const EXTERNAL_REF_RE = /(https?:\/\/|file:\/\/|data:|javascript:|\beval\s*\(|\bnew\s+Function\b|\brequire\s*\(|\bimport\s*\(|\bchild_process\b|\bexecSync\b|\bspawnSync\b)/i;
const FORBIDDEN_CALLS = new Set(["eval", "Function", "require", "fetch", "exec", "execSync", "spawn", "spawnSync", "import"]);
const FORBIDDEN_GLOBALS = new Set(["process", "globalThis", "WebSocket", "XMLHttpRequest"]);

export interface V9TemplateEndpoint {
  id: string;
  method: "GET" | "HEAD";
  path: string;
  summary?: string;
  description?: string;
  responseKeys?: string[];
}
export interface V9TemplateDefinition {
  templateId: string;
  version: string;
  license: string;
  description: string;
  endpoints: V9TemplateEndpoint[];
}
export interface V9TemplateRecord {
  templateId: string;
  version: string;
  license: string;
  description: string;
  endpoints: V9TemplateEndpoint[];
  specFingerprint: string;
  definitionDigest: string;
}
export interface V9GeneratedFile {
  name: string;
  mediaType: string;
  content: string;
  sha256: string;
  bytes: number;
}
export interface V9GeneratedArtifact {
  templateId: string;
  version: string;
  license: string;
  specFingerprint: string;
  contentDigest: string;
  files: { client: V9GeneratedFile; requests: V9GeneratedFile; docs: V9GeneratedFile; cases: V9GeneratedFile };
  cases: V9GeneratedCase[];
  astValid: boolean;
  astCheckedFiles: string[];
  surface: {
    templateId: string;
    version: string;
    fingerprint: string;
    license: string;
    opIds: string[];
    params: { methods: ["GET", "HEAD"]; authorize: "host-existing"; ops: Array<{ id: string; method: string; path: string }> };
  };
}

/** Built-in trusted internal API contract: NEX sidecar read-only GET endpoints. */
export const V9_TRUSTED_SIDECAR_TEMPLATE: V9TemplateDefinition = {
  templateId: "sidecar-readonly-v1",
  version: "1.0.0",
  license: "Project-Internal-1.0",
  description: "Trusted read-only NEX sidecar internal API (GET/HEAD only)",
  endpoints: [
    { id: "health", method: "GET", path: "/health", summary: "Liveness", responseKeys: ["ok", "service", "version"] },
    { id: "models", method: "GET", path: "/v1/models", summary: "Available models", responseKeys: ["object", "data"] },
    { id: "providers", method: "GET", path: "/v1/providers", summary: "Provider catalog", responseKeys: ["object", "data"] },
    { id: "v1_health", method: "GET", path: "/v1/health", summary: "Local API health", responseKeys: ["ok", "service", "version", "local_api"] },
    { id: "v8_status", method: "GET", path: "/v1/v8/status", summary: "Preserved V8 runtime status", responseKeys: ["schema", "mode", "counters"] },
    { id: "v9_status", method: "GET", path: "/v1/v9/status", summary: "V9 runtime status", responseKeys: ["schema", "mode", "counters"] },
  ],
};

function cloneEndpoints(eps: V9TemplateEndpoint[]): V9TemplateEndpoint[] {
  return eps.map((e) => ({
    id: e.id, method: e.method, path: e.path,
    ...(e.summary ? { summary: e.summary.slice(0, 120) } : {}),
    ...(e.description ? { description: e.description.slice(0, 200) } : {}),
    ...(Array.isArray(e.responseKeys) ? { responseKeys: [...e.responseKeys].sort() } : {}),
  }));
}

function validateEndpointObjects(def: unknown): { ok: true; def: V9TemplateDefinition } | { ok: false; code: string } {
  if (!isObj(def) || typeof def.templateId !== "string" || !TPL_RE.test(def.templateId)) return { ok: false, code: "invalid_template_id" };
  if (typeof def.version !== "string" || !VERSION_RE.test(def.version)) return { ok: false, code: "invalid_template_version" };
  if (typeof def.license !== "string" || !LICENSE_RE.test(def.license)) return { ok: false, code: "invalid_template_license" };
  if (typeof def.description !== "string" || !def.description.trim() || def.description.length > 200) return { ok: false, code: "invalid_template_description" };
  if (!Array.isArray(def.endpoints) || def.endpoints.length < 1 || def.endpoints.length > 64) return { ok: false, code: "invalid_template_endpoints" };
  const allowed = new Set(["id", "method", "path", "summary", "description", "responseKeys"]);
  for (const ep of def.endpoints) {
    if (!isObj(ep)) return { ok: false, code: "invalid_endpoint" };
    if (Object.keys(ep).some((k) => !allowed.has(k))) return { ok: false, code: "unexpected_endpoint_field" };
    if (typeof ep.summary === "string" && EXTERNAL_REF_RE.test(ep.summary)) return { ok: false, code: "external_reference_forbidden" };
    if (typeof ep.description === "string" && EXTERNAL_REF_RE.test(ep.description)) return { ok: false, code: "external_reference_forbidden" };
    if (ep.responseKeys !== undefined) {
      if (!Array.isArray(ep.responseKeys) || ep.responseKeys.length > 32 || ep.responseKeys.some((k) => typeof k !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k))) return { ok: false, code: "invalid_response_keys" };
      if (ep.responseKeys.some((k) => SECRET_KEY_RE.test(k as string))) return { ok: false, code: "secret_response_key_not_allowed_in_contract" };
    }
  }
  const flat = def.endpoints.map((e) => ({ id: (e as V9TemplateEndpoint).id, method: (e as V9TemplateEndpoint).method, path: (e as V9TemplateEndpoint).path }));
  try { generate(flat); } catch { return { ok: false, code: "unsafe_template_definition" }; }
  const clean: V9TemplateDefinition = {
    templateId: def.templateId, version: def.version, license: def.license, description: def.description,
    endpoints: cloneEndpoints(def.endpoints as V9TemplateEndpoint[]),
  };
  if (EXTERNAL_REF_RE.test(JSON.stringify(clean))) return { ok: false, code: "external_reference_forbidden" };
  return { ok: true, def: clean };
}

/** AST-check generated TypeScript: parse clean, no imports/external refs/eval/shell/process. */
export function verifyGeneratedAst(files: Array<{ name: string; content: string }>): { ok: boolean; issues: string[]; checked: string[] } {
  const issues: string[] = [];
  const checked: string[] = [];
  const ts = loadTs();
  for (const f of files) {
    checked.push(f.name);
    if (EXTERNAL_REF_RE.test(f.content)) issues.push(`${f.name}:external_reference_or_forbidden_token`);
    if (f.name.endsWith(".json")) {
      try { JSON.parse(f.content); } catch { issues.push(`${f.name}:invalid_json`); }
      continue;
    }
    if (!ts) { issues.push("typescript_ast_unavailable"); continue; }
    const sf = ts.createSourceFile(f.name, f.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const diags = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
    if (Array.isArray(diags) && diags.length > 0) issues.push(`${f.name}:parse_error`);
    const visit = (node: import("typescript").Node): void => {
      if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) issues.push(`${f.name}:import_not_allowed`);
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (expr.kind === ts.SyntaxKind.ImportKeyword) issues.push(`${f.name}:dynamic_import_not_allowed`);
        if (ts.isIdentifier(expr) && FORBIDDEN_CALLS.has(expr.text)) issues.push(`${f.name}:forbidden_call_${expr.text}`);
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && FORBIDDEN_CALLS.has(node.expression.text)) issues.push(`${f.name}:forbidden_new_${node.expression.text}`);
      if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) issues.push(`${f.name}:forbidden_global_${node.text}`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { ok: issues.length === 0, issues: [...new Set(issues)], checked };
}

function renderArtifact(def: V9TemplateDefinition): V9GeneratedArtifact {
  const ops = cloneEndpoints(def.endpoints).sort((a, b) => (a.id < b.id ? -1 : 1));
  const spec = ops.map((e) => ({ id: e.id, method: e.method, path: e.path }));
  const generated = generate(spec);
  const typeRows = ops.map((e) => `  ${JSON.stringify(e.id)}: { method: ${JSON.stringify(e.method)}; path: ${JSON.stringify(e.path)}; responseKeys: readonly [${(e.responseKeys ?? []).map((k) => JSON.stringify(k)).join(", ")}] };`).join("\n");
  const opEntries = ops.map((e) => `  ${JSON.stringify(e.id)}: Object.freeze({ id: ${JSON.stringify(e.id)}, method: ${JSON.stringify(e.method)}, path: ${JSON.stringify(e.path)}, responseKeys: Object.freeze([${(e.responseKeys ?? []).map((k) => JSON.stringify(k)).join(", ")}] as const) }),`).join("\n");
  const client = [
    "// Generated thin read-only API client adapter (trusted template; no business logic or ACL rules).",
    "// Per-route authorization is preserved: the host's existing authorized transport must apply",
    "// identity/permission checks before dispatching any request; this adapter never embeds secrets.",
    "export type ApiMethod = \"GET\" | \"HEAD\";",
    "export interface ApiOperationMap {",
    typeRows,
    "}",
    "export type ApiOperationId = keyof ApiOperationMap;",
    "export interface ApiRequest<Id extends ApiOperationId> {",
    "  readonly op: Id; readonly method: ApiOperationMap[Id][\"method\"]; readonly path: ApiOperationMap[Id][\"path\"];",
    "  readonly query?: Readonly<Record<string, string>>; readonly headers?: Readonly<Record<string, string>>;",
    "  readonly authorization: \"host-existing\";",
    "}",
    "export const OPERATIONS = Object.freeze({",
    opEntries,
    "} as const);",
    "export function describe<Id extends ApiOperationId>(id: Id): { readonly id: Id; readonly method: ApiOperationMap[Id][\"method\"]; readonly path: ApiOperationMap[Id][\"path\"]; readonly responseKeys: ApiOperationMap[Id][\"responseKeys\"] } {",
    "  if (!Object.prototype.hasOwnProperty.call(OPERATIONS, id)) throw new Error(\"unknown operation\");",
    "  const op = OPERATIONS[id];",
    "  return Object.freeze({ id, method: op.method, path: op.path, responseKeys: op.responseKeys });",
    "}",
    "export function buildRequest<Id extends ApiOperationId>(id: Id, params: { readonly query?: Readonly<Record<string, string>>; readonly headers?: Readonly<Record<string, string>> } = {}): ApiRequest<Id> {",
    "  const op = OPERATIONS[id];",
    "  if (!Object.prototype.hasOwnProperty.call(OPERATIONS, id)) throw new Error(\"unknown operation\");",
    "  const query = params.query ? Object.freeze({ ...params.query }) : undefined;",
    "  const headers = params.headers ? Object.freeze({ ...params.headers }) : undefined;",
    "  return Object.freeze({ op: id, method: op.method, path: op.path, ...(query ? { query } : {}), ...(headers ? { headers } : {}), authorization: \"host-existing\" as const });",
    "}",
    "",
  ].join("\n");
  const requests = [
    "// Generated request definitions from trusted internal API contract (GET/HEAD only).",
    `export const TEMPLATE_ID = ${JSON.stringify(def.templateId)};`,
    `export const TEMPLATE_VERSION = ${JSON.stringify(def.version)};`,
    `export const TEMPLATE_LICENSE = ${JSON.stringify(def.license)};`,
    `export const SPEC_FINGERPRINT = ${JSON.stringify(generated.fingerprint)};`,
    `export const REQUEST_DEFINITIONS = Object.freeze([`,
    ...ops.map((e) => `  Object.freeze({ id: ${JSON.stringify(e.id)}, method: ${JSON.stringify(e.method)}, path: ${JSON.stringify(e.path)}, authorization: "host-existing" as const, responseKeys: Object.freeze([${(e.responseKeys ?? []).map((k) => JSON.stringify(k)).join(", ")}] as const) }),`),
    `] as const);`,
    "",
  ].join("\n");
  const docs = [
    `# ${def.templateId} (${def.version})`,
    "", def.description, "", `License: ${def.license}. Authorization: host-existing per-route authorization preserved; no ACL logic generated.`, "",
    "| İşlem | Yöntem | Yol | Özet | Beklenen alanlar |", "|---|---|---|---|---|",
    ...ops.map((e) => `| ${e.id} | ${e.method} | ${e.path} | ${(e.summary ?? "").replace(/\|/g, "/")} | ${(e.responseKeys ?? []).join(", ")} |`),
    "", generated.docs.trimEnd(), "",
  ].join("\n");
  const casesObj = {
    templateId: def.templateId, version: def.version, fingerprint: generated.fingerprint,
    harness: { methods: ["GET", "HEAD"], authorize: "host-existing", generatedTestInputsOnly: true },
    cases: generated.cases.map((c) => ({ id: c.id, kind: c.kind, expectedOracle: "independent_fixture_required" })),
  };
  const cases = JSON.stringify(casesObj, null, 2) + "\n";
  const fileList: V9GeneratedFile[] = [
    { name: "client.ts", mediaType: "text/typescript", content: client, sha256: v9Sha256(client), bytes: Buffer.byteLength(client) },
    { name: "requests.ts", mediaType: "text/typescript", content: requests, sha256: v9Sha256(requests), bytes: Buffer.byteLength(requests) },
    { name: "docs.md", mediaType: "text/markdown", content: docs, sha256: v9Sha256(docs), bytes: Buffer.byteLength(docs) },
    { name: "cases.json", mediaType: "application/json", content: cases, sha256: v9Sha256(cases), bytes: Buffer.byteLength(cases) },
  ];
  const ast = verifyGeneratedAst([{ name: "client.ts", content: client }, { name: "requests.ts", content: requests }, { name: "cases.json", content: cases }]);
  const contentDigest = v9Sha256(fileList.map((f) => `${f.name}:${f.sha256}`).join("\n"));
  return {
    templateId: def.templateId, version: def.version, license: def.license, specFingerprint: generated.fingerprint,
    contentDigest, files: { client: fileList[0], requests: fileList[1], docs: fileList[2], cases: fileList[3] },
    cases: generated.cases, astValid: ast.ok, astCheckedFiles: ast.checked,
    surface: {
      templateId: def.templateId, version: def.version, fingerprint: generated.fingerprint, license: def.license,
      opIds: ops.map((e) => e.id),
      params: { methods: ["GET", "HEAD"], authorize: "host-existing", ops: ops.map((e) => ({ id: e.id, method: e.method, path: e.path })) },
    },
  };
}

function simpleDiff(name: string, before: string | null, after: string): string {
  if (before === after) return "";
  if (before === null) return `--- /dev/null\n+++ b/${name}\n@@ new file (${after.split("\n").length} lines) @@\n`;
  const a = before.split("\n");
  const b = after.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const removed = a.slice(i, a.length - j);
  const added = b.slice(i, b.length - j);
  return [`--- a/${name}`, `+++ b/${name}`, `@@ -${i + 1},${removed.length} +${i + 1},${added.length} @@`, ...removed.map((l) => "-" + l), ...added.map((l) => "+" + l), ""].join("\n");
}

function safeChild(root: string, name: string): string | null {
  if (!/^[a-z][a-z0-9-]{1,40}\.(?:ts|md|json)$/.test(name)) return null;
  const abs = resolve(root, name);
  if (dirname(abs) !== resolve(root)) return null;
  return abs;
}

function hasSymlinkOnPath(root: string, rel: string): boolean {
  const parts = rel.split("/");
  let cur = resolve(root);
  for (const part of parts) {
    cur = join(cur, part);
    try { if (lstatSync(cur).isSymbolicLink()) return true; } catch { /* missing is fine */ }
  }
  return false;
}

export interface V9TemplateGenerateResult {
  ok: boolean;
  code?: string;
  templateId?: string;
  version?: string;
  fingerprint?: string;
  license?: string;
  contentDigest?: string;
  cacheHit?: boolean;
  cacheInvalidated?: boolean;
  artifact?: V9GeneratedArtifact;
  surface?: V9GeneratedArtifact["surface"];
  cacheKey?: string;
}

export interface V9WriteResult {
  ok: boolean;
  code?: string;
  dryRun: boolean;
  templateId: string;
  version?: string;
  fingerprint?: string;
  contentDigest?: string;
  written: string[];
  unchanged: string[];
  preserved: Array<{ name: string; reason: string }>;
  diff: string;
  files: Array<{ name: string; sha256: string; bytes: number; action: string }>;
  manualEditPreserved: boolean;
  runtimeCodeCompilation: false;
}

export class V9TemplateStore {
  private readonly allowlist = new Map<string, V9TemplateRecord>();
  private readonly cache = new Map<string, { version: string; contentDigest: string; specFingerprint: string; artifact: V9GeneratedArtifact }>();
  private readonly lastWritten = new Map<string, Record<string, string>>();
  readonly counters = { generations: 0, cacheHits: 0, cacheInvalidations: 0, filesWritten: 0, manualEditsPreserved: 0, driftChecks: 0, driftFindings: 0, rejectedTemplates: 0 };

  constructor(definitions: V9TemplateDefinition[] = [V9_TRUSTED_SIDECAR_TEMPLATE]) {
    for (const def of definitions) this.registerTemplate(def);
  }

  registerTemplate(input: unknown): { ok: boolean; templateId?: string; version?: string; definitionDigest?: string; code?: string } {
    const v = validateEndpointObjects(input);
    if (!v.ok) { this.counters.rejectedTemplates += 1; return { ok: false, code: v.code }; }
    const artifact = renderArtifact(v.def);
    if (!artifact.astValid) { this.counters.rejectedTemplates += 1; return { ok: false, code: "generated_ast_check_failed" }; }
    const prev = this.allowlist.get(v.def.templateId);
    const definitionDigest = v9Sha256(JSON.stringify(v.def));
    if (prev && prev.version !== v.def.version) this.counters.cacheInvalidations += 1;
    const rec: V9TemplateRecord = { ...v.def, specFingerprint: artifact.specFingerprint, definitionDigest };
    this.allowlist.set(v.def.templateId, rec);
    return { ok: true, templateId: v.def.templateId, version: v.def.version, definitionDigest };
  }

  /** Only allowlisted template ids/versions can generate; definition copies are immutable. */
  getTemplate(templateId: string): V9TemplateRecord | null {
    const rec = this.allowlist.get(templateId);
    return rec ? { ...rec, endpoints: cloneEndpoints(rec.endpoints) } : null;
  }
  listTemplates(): Array<{ templateId: string; version: string; license: string; description: string; opIds: string[]; specFingerprint: string }> {
    return [...this.allowlist.values()].map((r) => ({ templateId: r.templateId, version: r.version, license: r.license, description: r.description, opIds: r.endpoints.map((e) => e.id).sort(), specFingerprint: r.specFingerprint }));
  }
  currentCacheKey(templateId: string): string | null {
    const c = this.cache.get(templateId);
    return c ? `${c.version}|${c.contentDigest}` : null;
  }

  generateTemplate(templateId: string): V9TemplateGenerateResult {
    const rec = this.allowlist.get(templateId);
    if (!rec) return { ok: false, code: "template_not_allowlisted" };
    const artifact = renderArtifact(rec);
    if (!artifact.astValid) return { ok: false, code: "generated_ast_check_failed" };
    const prev = this.cache.get(templateId) ?? null;
    const cacheHit = !!prev && prev.version === rec.version && prev.contentDigest === artifact.contentDigest && prev.specFingerprint === artifact.specFingerprint;
    const cacheInvalidated = !!prev && !cacheHit;
    if (cacheHit) this.counters.cacheHits += 1;
    else {
      this.counters.generations += 1;
      if (cacheInvalidated) this.counters.cacheInvalidations += 1;
      this.cache.set(templateId, { version: rec.version, contentDigest: artifact.contentDigest, specFingerprint: artifact.specFingerprint, artifact });
    }
    return {
      ok: true, templateId, version: rec.version, fingerprint: artifact.specFingerprint, license: rec.license,
      contentDigest: artifact.contentDigest, cacheHit, cacheInvalidated,
      artifact, surface: artifact.surface, cacheKey: `${rec.version}|${artifact.contentDigest}`,
    };
  }

  /** Surface only trusted template id + verified parameters to the model (never full file output). */
  surfaceForModel(templateId: string): V9GeneratedArtifact["surface"] | null {
    const g = this.generateTemplate(templateId);
    return g.ok && g.surface ? g.surface : null;
  }

  /** Dry-run or write files into a fresh/own isolated root; manual edits are never overwritten. */
  writeOutput(templateId: string, rootDir: string, opts: { dryRun?: boolean } = {}): V9WriteResult {
    const dryRun = opts.dryRun !== false;
    const root = resolve(rootDir);
    const full = this.generateTemplate(templateId);
    const empty: V9WriteResult = { ok: false, code: full.code ?? "generate_failed", dryRun, templateId, written: [], unchanged: [], preserved: [], diff: "", files: [], manualEditPreserved: false, runtimeCodeCompilation: false };
    if (!full.ok || !full.artifact) return empty;
    const artifact = full.artifact;
    const rec = this.allowlist.get(templateId);
    if (!rec) return { ...empty, code: "template_not_allowlisted" };
    if (hasSymlinkOnPath(root, "")) return { ...empty, code: "symlink_root_rejected" };
    try {
      let st = null; try { st = lstatSync(root); } catch { st = null; }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) return { ...empty, code: "root_not_directory_or_symlink" };
    } catch { return { ...empty, code: "root_stat_failed" }; }
    const last = this.lastWritten.get(templateId) ?? {};
    const names = [artifact.files.client, artifact.files.requests, artifact.files.docs, artifact.files.cases];
    const written: string[] = [];
    const unchanged: string[] = [];
    const preserved: Array<{ name: string; reason: string }> = [];
    const files: V9WriteResult["files"] = [];
    const diffs: string[] = [];
    const nextLast: Record<string, string> = { ...last };
    for (const f of names) {
      const abs = safeChild(root, f.name);
      if (!abs) return { ...empty, code: "out_of_scope_output_name" };
      if (hasSymlinkOnPath(root, f.name)) return { ...empty, code: "symlink_output_rejected" };
      let existing: string | null = null;
      try { existing = readFileSync(abs, "utf8"); } catch { existing = null; }
      if (existing === f.content) {
        unchanged.push(f.name); files.push({ name: f.name, sha256: f.sha256, bytes: f.bytes, action: "unchanged" });
        nextLast[f.name] = f.sha256;
        continue;
      }
      if (existing !== null) {
        const existingSha = v9Sha256(existing);
        if (existingSha !== last[f.name]) {
          preserved.push({ name: f.name, reason: "manual_edit_preserved" });
          files.push({ name: f.name, sha256: f.sha256, bytes: f.bytes, action: "preserved_manual_edit" });
          this.counters.manualEditsPreserved += 1;
          continue;
        }
        files.push({ name: f.name, sha256: f.sha256, bytes: f.bytes, action: dryRun ? "would_update_previous_generated" : "updated" });
      } else {
        files.push({ name: f.name, sha256: f.sha256, bytes: f.bytes, action: dryRun ? "would_create" : "created" });
      }
      diffs.push(simpleDiff(f.name, existing, f.content));
      if (!dryRun) {
        mkdirSync(root, { recursive: true });
        const tmp = join(root, `.${f.name}.tmp-${process.pid}-${Date.now().toString(36)}`);
        writeFileSync(tmp, f.content, "utf8");
        renameSync(tmp, abs);
        this.counters.filesWritten += 1;
        written.push(f.name);
      }
      nextLast[f.name] = f.sha256;
    }
    if (!dryRun) this.lastWritten.set(templateId, nextLast);
    return {
      ok: true, dryRun, templateId, version: rec.version, fingerprint: artifact.specFingerprint,
      contentDigest: artifact.contentDigest, written, unchanged, preserved, diff: diffs.join(""), files,
      manualEditPreserved: preserved.length > 0, runtimeCodeCompilation: false,
    };
  }

  /**
   * W09: compare trusted docs/contract with sanitized observed implementations. Never returns raw
   * values, header values, query strings or secret-like field names; only expected key names/status.
   */
  detectDocsDrift(templateId: string, observations: unknown): {
    ok: boolean; code?: string; templateId: string; version?: string; fingerprint?: string; docsSha256?: string;
    checkedEndpoints: number; observations: number; drifts: Array<Record<string, unknown>>; driftCount: number;
    sanitized: true; rawValuesIncluded: false; secretsRedacted: true; redactedFieldCount: number;
  } {
    const rec = this.allowlist.get(templateId);
    if (!rec) return { ok: false, code: "template_not_allowlisted", templateId, checkedEndpoints: 0, observations: 0, drifts: [], driftCount: 0, sanitized: true, rawValuesIncluded: false, secretsRedacted: true, redactedFieldCount: 0 };
    const artifact = renderArtifact(rec);
    this.counters.driftChecks += 1;
    const obs = Array.isArray(observations) ? observations.slice(0, 128) : [];
    let redactedFieldCount = 0;
    const safeObs: Array<{ id: string | null; method: string | null; path: string | null; status: number; bodyKeys: string[] }> = [];
    for (const o of obs) {
      if (!isObj(o)) continue;
      let rawKeys: unknown[] = [];
      if (Array.isArray(o.bodyKeys)) rawKeys = o.bodyKeys;
      else if (isObj(o.body)) rawKeys = Object.keys(o.body);
      else if (Array.isArray(o.keys)) rawKeys = o.keys;
      const keys: string[] = [];
      for (const k of rawKeys.slice(0, 128)) {
        if (typeof k !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) continue;
        if (SECRET_KEY_RE.test(k)) { redactedFieldCount += 1; continue; }
        if (!keys.includes(k)) keys.push(k);
      }
      safeObs.push({
        id: typeof o.id === "string" && ID_RE.test(o.id) ? o.id : null,
        method: o.method === "GET" || o.method === "HEAD" ? o.method : null,
        path: typeof o.path === "string" && o.path.length <= 200 && /^([/][a-z0-9_-]+)+$/.test(o.path) ? o.path : null,
        status: Number.isSafeInteger(o.status) ? (o.status as number) : 0,
        bodyKeys: keys.sort(),
      });
    }
    const drifts: Array<Record<string, unknown>> = [];
    for (const ep of [...rec.endpoints].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const found = safeObs.find((o) => o.id === ep.id) ?? safeObs.find((o) => o.method === ep.method && o.path === ep.path);
      if (!found) { drifts.push({ code: "missing_implementation_endpoint", endpoint_id: ep.id, method: ep.method, path: ep.path }); continue; }
      if (found.method !== ep.method || found.path !== ep.path) { drifts.push({ code: "route_shape_drift", endpoint_id: ep.id, expected_method: ep.method, expected_path: ep.path }); continue; }
      if (found.status !== 200) { drifts.push({ code: "unexpected_status", endpoint_id: ep.id, status: found.status, expected_status: 200 }); continue; }
      const missingKeys = (ep.responseKeys ?? []).filter((k) => !found.bodyKeys.includes(k));
      if (missingKeys.length) drifts.push({ code: "response_shape_drift", endpoint_id: ep.id, missing_keys: missingKeys });
    }
    for (const o of safeObs) {
      const declared = (o.id !== null && rec.endpoints.some((e) => e.id === o.id)) ||
        (o.method !== null && o.path !== null && rec.endpoints.some((e) => e.method === o.method && e.path === o.path));
      if (declared) continue;
      if (!o.id && !(o.method && o.path)) drifts.push({ code: "unidentifiable_observation" });
      else drifts.push({ code: "undeclared_documented_endpoint_missing", ...(o.id ? { endpoint_id: o.id } : {}), ...(o.method ? { method: o.method } : {}), ...(o.path ? { path: o.path } : {}), status: o.status });
    }
    if (drifts.length) this.counters.driftFindings += drifts.length;
    return {
      ok: drifts.length === 0, templateId, version: rec.version, fingerprint: artifact.specFingerprint,
      docsSha256: artifact.files.docs.sha256, checkedEndpoints: rec.endpoints.length, observations: safeObs.length,
      drifts, driftCount: drifts.length, sanitized: true, rawValuesIncluded: false, secretsRedacted: true, redactedFieldCount,
    };
  }
}

export { simpleDiff as v9LineDiff };
