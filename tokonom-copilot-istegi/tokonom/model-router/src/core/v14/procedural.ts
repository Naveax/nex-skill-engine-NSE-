/**
 * V14 WP511-WP515, WP519: procedural memory, skill synthesis, verified program synthesis,
 * procedure generalization, counterexample memory. Composes V13 artifact/proof types; no new
 * router/scheduler/cache/verification engine. All flags default OFF.
 */
import { createHash } from "node:crypto";
import { artifactTreeHashV13, hashTextV13, validateProofArtifact, type ArtifactBundleV13, type ProofCarryingArtifact } from "../v13/kernel.ts";

// ---------------- WP511 Procedural memory ----------------
export interface ProcedureContext {
  files: Record<string, string>;
  language?: string;
  repoRevision?: string;
  environment?: string;
  securityScope: string;
  taskFamily?: string;
  taskId?: string;
}
export interface ProcedureExecResult { ok: boolean; artifact?: ArtifactBundleV13; detail: string }
export interface ProcedureProvenance { source: string; experienceIds: string[]; license: string; createdAt: number; verifiedAt?: number; verificationEvidence?: string }
export interface ProcedureV14 {
  id: string; version: string; family: string; status: "candidate" | "verified" | "deprecated" | "quarantined";
  applicableProblemFamily: string;
  preconditions: string[];
  inputContract: string;
  requiredContext: string[];
  executionSteps: string[];
  toolRequirements: string[];
  outputContract: string;
  verificationMethod: string;
  knownFailureConditions: string[];
  provenance: ProcedureProvenance;
  securityScope: string;
  applicability: { predicate: (ctx: ProcedureContext) => { applicable: boolean; reason: string } };
  execute: (ctx: ProcedureContext) => ProcedureExecResult;
  rollback: string;
  reuseCount?: number;
  failureCount?: number;
}
export function validateProcedureSchema(p: Partial<ProcedureV14>): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const reqStr = (k: keyof ProcedureV14) => { const v = p[k]; if (typeof v !== "string" || !String(v).trim()) errors.push(String(k)); };
  for (const k of ["id", "version", "family", "applicableProblemFamily", "inputContract", "outputContract", "verificationMethod", "securityScope"] as const) reqStr(k);
  for (const k of ["preconditions", "requiredContext", "executionSteps", "toolRequirements", "knownFailureConditions"] as const) { const v = p[k]; if (!Array.isArray(v)) errors.push(k); }
  if (!p.provenance || !p.provenance.source || !p.provenance.license || !Array.isArray(p.provenance.experienceIds) || !p.provenance.experienceIds.length) errors.push("provenance(source/license/experienceIds)");
  if (!p.applicability || typeof p.applicability.predicate !== "function") errors.push("applicability.predicate");
  if (typeof p.execute !== "function") errors.push("execute");
  if (!p.rollback || !p.rollback.trim()) errors.push("rollback");
  return { valid: errors.length === 0, errors };
}
export interface ProcedureRegistryStats { registered: number; rejected: number; applied: number; reused: number; failedVerification: number; scopeRejected: number; notApplicable: number; deprecated: number }

export class ProcedureRegistry {
  private procs = new Map<string, ProcedureV14>();
  private history: Array<{ at: number; id: string; action: string; detail: string }> = [];
  readonly stats: ProcedureRegistryStats = { registered: 0, rejected: 0, applied: 0, reused: 0, failedVerification: 0, scopeRejected: 0, notApplicable: 0, deprecated: 0 };
  register(p: ProcedureV14): { ok: boolean; reason: string } {
    const v = validateProcedureSchema(p);
    if (!v.valid) { this.stats.rejected++; return { ok: false, reason: `invalid procedure schema: ${v.errors.join(",")}` }; }
    if (p.status !== "verified") { this.stats.rejected++; return { ok: false, reason: "only verified procedures may enter the registry" }; }
    if (!p.provenance.verificationEvidence || !p.provenance.verificationEvidence.trim()) { this.stats.rejected++; return { ok: false, reason: "missing verification evidence" }; }
    if (this.procs.has(p.id)) { this.stats.rejected++; return { ok: false, reason: `procedure id exists: ${p.id}` }; }
    this.procs.set(p.id, { ...p, reuseCount: 0, failureCount: 0 });
    this.stats.registered++; this.history.push({ at: Date.now(), id: p.id, action: "register", detail: `v${p.version} family=${p.family}` });
    return { ok: true, reason: "verified procedure registered" };
  }
  promote(candidate: ProcedureV14, verification: { ok: boolean; evidence: string }, verifierVersion = "v14.verifier.1"): { ok: boolean; procedure?: ProcedureV14; reason: string } {
    if (!verification.ok || !verification.evidence.trim()) { this.stats.rejected++; return { ok: false, reason: "fresh procedure verification failed or missing evidence" }; }
    const verified: ProcedureV14 = { ...candidate, status: "verified", provenance: { ...candidate.provenance, verifiedAt: Date.now(), verificationEvidence: `${verification.evidence} [${verifierVersion}]` } };
    const r = this.register(verified);
    return r.ok ? { ok: true, procedure: verified, reason: r.reason } : { ok: false, reason: r.reason };
  }
  get(id: string): ProcedureV14 | undefined { return this.procs.get(id); }
  list(): ProcedureV14[] { return Array.from(this.procs.values()); }
  findApplicable(family: string, ctx: ProcedureContext): Array<{ procedure: ProcedureV14; applicable: boolean; reason: string }> {
    return this.list().filter((p) => p.status === "verified" && p.family === family && p.securityScope === ctx.securityScope).map((p) => ({ procedure: p, ...p.applicability.predicate(ctx) }));
  }
  async apply(id: string, ctx: ProcedureContext, verifyFresh: (artifact: ArtifactBundleV13) => Promise<{ ok: boolean; evidence: string }>, opts: { recordReuse?: boolean } = {}): Promise<{ used: boolean; artifact?: ArtifactBundleV13; reason: string; evidence?: string }> {
    const p = this.procs.get(id); if (!p) return { used: false, reason: "procedure not found" };
    if (p.status !== "verified") { this.stats.deprecated++; return { used: false, reason: `procedure status ${p.status}` }; }
    if (p.securityScope !== ctx.securityScope) { this.stats.scopeRejected++; return { used: false, reason: "security scope mismatch" }; }
    let app: { applicable: boolean; reason: string };
    try { app = p.applicability.predicate(ctx); } catch (e: any) { app = { applicable: false, reason: `applicability error: ${String(e?.message ?? e)}` }; }
    if (!app.applicable) { this.stats.notApplicable++; return { used: false, reason: `preconditions not met: ${app.reason}` }; }
    this.stats.applied++;
    let ex: ProcedureExecResult;
    try { ex = p.execute(ctx); } catch (e: any) { this.stats.failedVerification++; p.failureCount = (p.failureCount ?? 0) + 1; return { used: false, reason: `execution error: ${String(e?.message ?? e)}` }; }
    if (!ex.ok || !ex.artifact) { this.stats.failedVerification++; p.failureCount = (p.failureCount ?? 0) + 1; return { used: false, reason: `execution failed: ${ex.detail}` }; }
    let v: { ok: boolean; evidence: string };
    try { v = await verifyFresh(ex.artifact); } catch (e: any) { v = { ok: false, evidence: `verification error: ${String(e?.message ?? e)}` }; }
    if (!v.ok) { this.stats.failedVerification++; p.failureCount = (p.failureCount ?? 0) + 1; this.history.push({ at: Date.now(), id, action: "verification_failed", detail: v.evidence.slice(0, 200) }); return { used: false, reason: `fresh verification failed: ${v.evidence}`, artifact: ex.artifact }; }
    if (opts.recordReuse !== false) { p.reuseCount = (p.reuseCount ?? 0) + 1; this.stats.reused++; this.history.push({ at: Date.now(), id, action: "reuse_verified", detail: v.evidence.slice(0, 200) }); }
    return { used: true, artifact: ex.artifact, reason: "procedure applied and independently verified", evidence: v.evidence };
  }
  invalidate(id: string, reason: string): boolean {
    const p = this.procs.get(id); if (!p) return false; p.status = "deprecated"; this.stats.deprecated++; this.history.push({ at: Date.now(), id, action: "deprecated", detail: reason }); return true;
  }
  auditLog(): Array<{ at: number; id: string; action: string; detail: string }> { return [...this.history]; }
}

// ---------------- WP511/WP513/WP514 procedure synthesis from verified experience ----------------
export interface VerifiedDiffFile { path: string; baseline: string; after: string }
export interface SynthesisOutcome { ok: boolean; procedure?: ProcedureV14; reason: string }

const CPP_CLASS_RE = /class\s+(\w+)[^{]*\{([\s\S]*?)\};/g;
function cppNeedsVirtualDtor(content: string): Array<{ name: string }> {
  const out: Array<{ name: string }> = []; const re = new RegExp(CPP_CLASS_RE.source, "g"); let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    const name = m[1], body = m[2];
    const hasPure = /\bvirtual\b[^;{}]*=\s*0\s*;/.test(body);
    const hasVdtor = new RegExp(`virtual\\s+~\\s*${name}\\s*\\(`).test(body);
    if (hasPure && !hasVdtor) out.push({ name });
  }
  return out;
}
function addVirtualDtors(content: string): { content: string; changed: string[] } {
  const changed: string[] = []; const re = new RegExp(CPP_CLASS_RE.source, "g");
  const next = content.replace(re, (full, name: string, body: string) => {
    const hasPure = /\bvirtual\b[^;{}]*=\s*0\s*;/.test(body);
    const hasVdtor = new RegExp(`virtual\\s+~\\s*${name}\\s*\\(`).test(body);
    if (!hasPure || hasVdtor) return full;
    changed.push(name);
    const pub = /public:\s*\n?/.exec(body);
    const insert = `    virtual ~${name}() = default;\n`;
    const newBody = pub ? body.slice(0, pub.index + pub[0].length) + insert + body.slice(pub.index + pub[0].length) : `\n${insert}${body}`;
    return full.replace(body, newBody);
  });
  return { content: next, changed };
}
function makeArtifact(files: Record<string, string>): ArtifactBundleV13 {
  const a: ArtifactBundleV13 = { treeHash: "", files, summary: `procedure artifact (${Object.keys(files).join(",")})` };
  a.treeHash = artifactTreeHashV13(a); return a;
}
export function synthesizeVirtualDtorProcedure(diffs: VerifiedDiffFile[], opts: { experienceIds: string[]; source: string; license?: string }): SynthesisOutcome {
  // Family-constrained template synthesis: requires a verified experience whose diff added a missing virtual destructor in a polymorphic class.
  let evidenceClass: string | null = null;
  for (const d of diffs) {
    if (!/\.(h|hpp|hxx)$/i.test(d.path)) continue;
    const needBefore = cppNeedsVirtualDtor(d.baseline); if (!needBefore.length) continue;
    if (d.after === d.baseline) continue;
    const stillMissing = cppNeedsVirtualDtor(d.after);
    if (stillMissing.length === 0) { evidenceClass = needBefore[0].name; break; }
  }
  if (!evidenceClass || !opts.experienceIds?.length) return { ok: false, reason: "no verified experience showing a fixed missing virtual destructor in a C++ header" };
  const p: ProcedureV14 = {
    id: "proc_cpp_virtual_destructor_v1", version: "1.0.0", family: "cpp_virtual_destructor", status: "candidate",
    applicableProblemFamily: "C++ polymorphic class missing virtual destructor",
    preconditions: ["language=cpp", "header file (*.h/*.hpp/*.hxx)", "class contains at least one pure virtual method (= 0)", "class has no virtual destructor", "securityScope matches implementation scope"],
    inputContract: "files map of C++ headers; classes and method bodies preserved except inserted virtual destructor",
    requiredContext: ["all class declaration lines for the target header"], executionSteps: ["locate class declarations", "test pure virtual method presence and missing virtual destructor", "insert `virtual ~ClassName() = default;` inside public section (or class start)"],
    toolRequirements: ["deterministic text transformation only; no network/model calls"],
    outputContract: "artifact bundle with modified header files only; existing methods/signatures unchanged",
    verificationMethod: "hidden independent verifier in fresh workspace (policy/compile check); model majority is never accepted",
    knownFailureConditions: ["class uses macros for virtual declarations", "class is not polymorphic", "destructor already virtual", "header extension not matched"],
    provenance: { source: opts.source, experienceIds: [...opts.experienceIds], license: opts.license ?? "internal-synthetic", createdAt: Date.now() },
    securityScope: "synthetic:read-write",
    applicability: {
      predicate: (ctx) => {
        if (ctx.language && ctx.language !== "cpp") return { applicable: false, reason: `language ${ctx.language} != cpp` };
        const headers = Object.entries(ctx.files).filter(([f]) => /\.(h|hpp|hxx)$/i.test(f));
        if (!headers.length) return { applicable: false, reason: "no C++ header files in context" };
        const needs = headers.flatMap(([f, c]) => cppNeedsVirtualDtor(c).map((x) => ({ file: f, name: x.name })));
        if (!needs.length) return { applicable: false, reason: "no polymorphic class with missing virtual destructor (preconditions not met)" };
        return { applicable: true, reason: `preconditions met for ${needs.map((n) => `${n.file}:class ${n.name}`).join(", ")}` };
      },
    },
    execute: (ctx) => {
      const out: Record<string, string> = {}; const changedAll: string[] = [];
      for (const [f, content] of Object.entries(ctx.files)) {
        if (!/\.(h|hpp|hxx)$/i.test(f)) continue;
        const r = addVirtualDtors(content);
        if (r.changed.length) { out[f] = r.content; changedAll.push(`${f}:${r.changed.join(",")}`); }
      }
      if (!Object.keys(out).length) return { ok: false, detail: "no headers changed" };
      return { ok: true, artifact: makeArtifact(out), detail: `inserted virtual destructor for ${changedAll.join("; ")}` };
    },
    rollback: "discard generated artifact; baseline workspace files are never modified in place by the procedure",
  };
  return { ok: true, procedure: p, reason: `synthesized from verified experience class ${evidenceClass}` };
}

const PY_ALLOWLIST_DEF_RE = /def\s+(is_\w+_allowed)\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\)\s*:/;
export function findPythonAllowlistBug(files: Record<string, string>): { path: string; fn: string; arg: string; allowed: string } | null {
  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith(".py")) continue;
    const m = PY_ALLOWLIST_DEF_RE.exec(content);
    if (!m) continue;
    if (!/\.startswith\s*\(/.test(content)) continue;
    return { path, fn: m[1], arg: m[2], allowed: m[3] };
  }
  return null;
}
function replacePythonFunction(content: string, fnName: string, replacement: string): string | null {
  const lines = content.split(/\r?\n/); const start = lines.findIndex((l) => new RegExp(`^def\\s+${fnName}\\s*\\(`).test(l));
  if (start < 0) return null;
  let end = start + 1; while (end < lines.length && (lines[end].trim() === "" || /^\s+/.test(lines[end]))) end++;
  const before = lines.slice(0, start); const after = lines.slice(end);
  return [...before, ...replacement.split("\n"), ...after].join("\n").replace(/\n+$/, "\n");
}
function exactAllowlistBody(fn: string, arg: string, allowed: string): string {
  return [`def ${fn}(${arg}, ${allowed}):`, `    if not isinstance(${arg}, str) or not isinstance(${allowed}, list):`, `        return False`, `    if "*" in ${allowed}:`, `        return True`, `    return ${arg} in ${allowed}`].join("\n");
}
export function synthesizeExactAllowlistProcedure(diffs: VerifiedDiffFile[], opts: { experienceIds: string[]; source: string; license?: string }): SynthesisOutcome {
  let found: { path: string; fn: string; arg: string; allowed: string } | null = null;
  for (const d of diffs) {
    if (!d.path.endsWith(".py")) continue;
    const before = findPythonAllowlistBug({ [d.path]: d.baseline });
    if (!before) continue;
    if (d.after === d.baseline) continue;
    if (/\.startswith\s*\(/.test(d.after)) continue;
    if (!/\bin\b|==/.test(d.after)) continue;
    found = before; break;
  }
  if (!found || !opts.experienceIds?.length) return { ok: false, reason: "no verified experience showing a fixed exact-allowlist startswith bug" };
  const p: ProcedureV14 = {
    id: "proc_py_exact_allowlist_v1", version: "1.0.0", family: "python_exact_allowlist", status: "candidate",
    applicableProblemFamily: "Python exact allowlist function with prefix/startswith bug",
    preconditions: ["language=python", "file *.py", "function named is_<x>_allowed(arg, allowed_<x>s)", "current body uses startswith prefix check", "securityScope matches implementation scope"],
    inputContract: "files map containing a Python module with the buggy allowlist function",
    requiredContext: ["the function signature and body"], executionSteps: ["extract function name and parameter names", "replace body with exact-membership contract", "reject non-string input or non-list allowlist", "support '*' wildcard for string inputs"],
    toolRequirements: ["deterministic source transformation only; no model calls"],
    outputContract: "artifact bundle with modified solution.py only; exact membership semantics with type validation",
    verificationMethod: "hidden independent behavioral verifier in fresh workspace (including wildcard/type/negative cases)",
    knownFailureConditions: ["different contract semantics", "function name does not follow family pattern", "module uses imports/state required by original body"],
    provenance: { source: opts.source, experienceIds: [...opts.experienceIds], license: opts.license ?? "internal-synthetic", createdAt: Date.now() },
    securityScope: "synthetic:read-write",
    applicability: {
      predicate: (ctx) => {
        if (ctx.language && ctx.language !== "python") return { applicable: false, reason: `language ${ctx.language} != python` };
        const bug = findPythonAllowlistBug(ctx.files);
        if (!bug) return { applicable: false, reason: "no Python is_<x>_allowed function with startswith bug (preconditions not met)" };
        return { applicable: true, reason: `preconditions met for ${bug.path}:${bug.fn}(${bug.arg}, ${bug.allowed})` };
      },
    },
    execute: (ctx) => {
      const bug = findPythonAllowlistBug(ctx.files); if (!bug) return { ok: false, detail: "preconditions not met" };
      const replaced = replacePythonFunction(ctx.files[bug.path], bug.fn, exactAllowlistBody(bug.fn, bug.arg, bug.allowed));
      if (!replaced) return { ok: false, detail: "failed to replace function body" };
      return { ok: true, artifact: makeArtifact({ [bug.path]: replaced }), detail: `rewrote ${bug.path}:${bug.fn} to exact allowlist contract` };
    },
    rollback: "discard generated artifact; original buggy file remains in baseline workspace",
  };
  return { ok: true, procedure: p, reason: `synthesized from verified experience ${found.path}:${found.fn}` };
}

// ---------------- WP515 Procedure generalization ----------------
export interface GeneralizationCase { id: string; split: "in_distribution" | "out_of_distribution" | "boundary" | "adversarial" | "version"; context: ProcedureContext; expectApplicable: boolean }
export interface GeneralizationReport { total: number; applied: number; verifiedPass: number; falseApplicable: number; falseRejected: number; falseGeneralizationRate: number; bySplit: Record<string, { total: number; pass: number; falseApplicable: number; falseRejected: number }>; note: string }
export async function evaluateProcedureGeneralization(proc: ProcedureV14, cases: GeneralizationCase[], verifyFresh: (ctx: ProcedureContext, artifact: ArtifactBundleV13) => Promise<{ ok: boolean; evidence: string }>): Promise<GeneralizationReport> {
  const bySplit: Record<string, { total: number; pass: number; falseApplicable: number; falseRejected: number }> = {};
  let applied = 0, verifiedPass = 0, falseApplicable = 0, falseRejected = 0;
  for (const c of cases) {
    const b = bySplit[c.split] ?? { total: 0, pass: 0, falseApplicable: 0, falseRejected: 0 }; bySplit[c.split] = b; b.total++;
    let app: { applicable: boolean; reason: string }; try { app = proc.applicability.predicate(c.context); } catch { app = { applicable: false, reason: "error" }; }
    if (!c.expectApplicable) {
      if (app.applicable) { falseApplicable++; b.falseApplicable++; } else { b.pass++; }
      continue;
    }
    if (!app.applicable) { falseRejected++; b.falseRejected++; continue; }
    applied++;
    let ex: ProcedureExecResult; try { ex = proc.execute(c.context); } catch (e: any) { ex = { ok: false, detail: String(e?.message ?? e) }; }
    if (!ex.ok || !ex.artifact) { b.falseRejected++; falseRejected++; continue; }
    let v: { ok: boolean; evidence: string }; try { v = await verifyFresh(c.context, ex.artifact); } catch (e: any) { v = { ok: false, evidence: String(e?.message ?? e) }; }
    if (v.ok) { verifiedPass++; b.pass++; }
  }
  const negativeTotal = cases.filter((c) => !c.expectApplicable).length;
  return { total: cases.length, applied, verifiedPass, falseApplicable, falseRejected, falseGeneralizationRate: negativeTotal ? Number((falseApplicable / negativeTotal).toFixed(4)) : 0, bySplit, note: "Generalization is only accepted after fresh independent verification per case; falseApplicable on negative cases is a false generalization, falseRejected is under-generalization." };
}

// ---------------- WP519 Counterexample memory ----------------
export interface CounterexampleEntryV14 {
  id: string; family: string; violatedInvariant: string; failureSignature: string; minimalReproducer: unknown;
  relevantModelStrategy: string; correctiveProcedure?: string; verificationEvidence: string;
  provenance: { source: string; experienceId?: string; repoRevision?: string }; securityScope: string; createdAt: number;
  test?: (candidateArtifact: ArtifactBundleV13) => Promise<{ ok: boolean; detail: string }>;
}
export class CounterexampleMemory {
  private entries: CounterexampleEntryV14[] = [];
  metrics = { recorded: 0, rejected: 0, suggested: 0, preExecutionPass: 0, preExecutionFail: 0 };
  constructor(private now: () => number = Date.now) {}
  record(e: Omit<CounterexampleEntryV14, "id" | "createdAt">): { ok: boolean; entry?: CounterexampleEntryV14; reason: string } {
    if (!e.family || !e.violatedInvariant || !e.failureSignature || e.minimalReproducer === undefined || !e.verificationEvidence?.trim() || !e.provenance?.source || !e.securityScope) { this.metrics.rejected++; return { ok: false, reason: "counterexample requires invariant, failure signature, minimal reproducer, verification evidence, provenance and security scope" }; }
    const entry: CounterexampleEntryV14 = { ...e, id: `cx_${this.entries.length + 1}`, createdAt: this.now() };
    this.entries.push(entry); this.metrics.recorded++; return { ok: true, entry, reason: "recorded minimal counterexample" };
  }
  suggestForFamily(family: string, opts: { securityScope?: string } = {}): CounterexampleEntryV14[] {
    const out = this.entries.filter((e) => e.family === family && (!opts.securityScope || e.securityScope === opts.securityScope));
    if (out.length) this.metrics.suggested++; return out;
  }
  list(): CounterexampleEntryV14[] { return [...this.entries]; }
  async runPreExecutionTests(family: string, artifact: ArtifactBundleV13, securityScope: string): Promise<{ ok: boolean; ran: number; failures: string[] }> {
    const tests = this.suggestForFamily(family, { securityScope }).filter((e) => typeof e.test === "function"); const failures: string[] = []; let ran = 0;
    for (const t of tests) { ran++; const r = await t.test!(artifact).catch((e: any) => ({ ok: false, detail: String(e?.message ?? e) })); if (!r.ok) failures.push(`${t.id}: ${r.detail}`); }
    if (failures.length) this.metrics.preExecutionFail++; else if (ran) this.metrics.preExecutionPass++;
    return { ok: failures.length === 0, ran, failures };
  }
}

// ---------------- WP513 Automatic skill synthesis ----------------
export interface SkillCandidateV14 {
  id: string; name: string; version: string; generatedFrom: string[]; operations: string[];
  tests: Array<{ id: string; input: unknown; expected: unknown }>;
  negativeTests: Array<{ id: string; input: unknown; shouldReject: true; reason: string }>;
  securityAudit: { ok: boolean; findings: string[]; testedAt?: number };
  licenseVerification: { ok: boolean; license: string; provenance: string };
  benchmark: { measured: boolean; trials: number; msPerOp: number; at?: number };
  applicabilityBoundary: string[];
  rollback: string;
  status: "candidate" | "verified" | "rejected";
  validationReasons?: string[];
}
export function synthesizeSkillCandidates(opLog: Array<{ experienceId: string; opSignature: string; verified: boolean }>, opts: { minOccurrences?: number; rollback?: string } = {}): SkillCandidateV14[] {
  const min = opts.minOccurrences ?? 2; const groups = new Map<string, Array<{ experienceId: string }>>();
  for (const row of opLog) if (row.verified) { const arr = groups.get(row.opSignature) ?? []; arr.push({ experienceId: row.experienceId }); groups.set(row.opSignature, arr); }
  const out: SkillCandidateV14[] = [];
  for (const [opSignature, rows] of groups) if (rows.length >= min) {
    const name = opSignature.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 48) || "skill";
    out.push({ id: `skill_candidate_${name}_${rows.length}`, name, version: "0.1.0-candidate", generatedFrom: Array.from(new Set(rows.map((r) => r.experienceId))).sort(), operations: opSignature.split("->").map((s) => s.trim()).filter(Boolean), tests: [], negativeTests: [], securityAudit: { ok: false, findings: ["not audited"] }, licenseVerification: { ok: false, license: "", provenance: "" }, benchmark: { measured: false, trials: 0, msPerOp: 0 }, applicabilityBoundary: [], rollback: opts.rollback ?? "", status: "candidate" });
  }
  return out;
}
export async function validateSkillCandidate(c: SkillCandidateV14, ctx: {
  runIndependentTest: (c: SkillCandidateV14, t: SkillCandidateV14["tests"][number]) => Promise<{ ok: boolean; detail?: string }>;
  runNegativeTest: (c: SkillCandidateV14, t: SkillCandidateV14["negativeTests"][number]) => Promise<{ ok: boolean; detail?: string }>;
  securityAudit: (c: SkillCandidateV14) => Promise<{ ok: boolean; findings: string[] }>;
  licenseVerify: (c: SkillCandidateV14) => Promise<{ ok: boolean; license: string; provenance: string }>;
  benchmark: (c: SkillCandidateV14) => Promise<{ trials: number; msPerOp: number }>;
}): Promise<{ verified: boolean; candidate: SkillCandidateV14; reasons: string[] }> {
  const reasons: string[] = [];
  if (!c.generatedFrom.length) reasons.push("missing verified experience provenance");
  if (!c.tests.length) reasons.push("no independent tests");
  if (!c.negativeTests.length) reasons.push("no negative tests");
  if (!c.rollback || !c.rollback.trim()) reasons.push("missing rollback");
  // Independent tests
  let indFail = 0; for (const t of c.tests) { const r = await ctx.runIndependentTest(c, t).catch((e: any) => ({ ok: false, detail: String(e?.message ?? e) })); if (!r.ok) indFail++; }
  if (indFail) reasons.push(`${indFail} independent test(s) failed`);
  // Negative tests: must reject unsafe/malformed inputs (or fail safely)
  let negFail = 0; for (const t of c.negativeTests) { const r = await ctx.runNegativeTest(c, t).catch((e: any) => ({ ok: false, detail: String(e?.message ?? e) })); if (!r.ok) negFail++; }
  if (negFail) reasons.push(`${negFail} negative test(s) failed`);
  const sec = await ctx.securityAudit(c).catch((e: any) => ({ ok: false, findings: [String(e?.message ?? e)] }));
  c.securityAudit = { ...sec, testedAt: Date.now() }; if (!sec.ok) reasons.push(`security audit failed: ${sec.findings.join("; ")}`);
  const lic = await ctx.licenseVerify(c).catch((e: any) => ({ ok: false, license: "", provenance: String(e?.message ?? e) }));
  c.licenseVerification = { ok: lic.ok, license: lic.license, provenance: lic.provenance }; if (!lic.ok) reasons.push("license verification failed");
  const bench = await ctx.benchmark(c).catch(() => ({ trials: 0, msPerOp: NaN }));
  c.benchmark = { measured: bench.trials > 0 && Number.isFinite(bench.msPerOp), trials: bench.trials, msPerOp: Number(bench.msPerOp.toFixed ? bench.msPerOp.toFixed(4) : bench.msPerOp), at: Date.now() };
  if (!c.benchmark.measured) reasons.push("runtime benchmark not measured");
  if (!c.applicabilityBoundary.length) reasons.push("missing applicability boundary");
  c.validationReasons = reasons;
  c.status = reasons.length === 0 ? "verified" : "rejected";
  return { verified: c.status === "verified", candidate: c, reasons };
}
export function executeVerifiedSkill(c: SkillCandidateV14, payload: unknown, executor: (payload: unknown) => unknown): { ok: boolean; output?: unknown; reason: string } {
  if (c.status !== "verified") return { ok: false, reason: "refusing to execute unverified skill candidate" };
  if (!c.securityAudit.ok || !c.licenseVerification.ok || !c.benchmark.measured || !c.applicabilityBoundary.length || !c.rollback) return { ok: false, reason: "verified skill missing required validation fields" };
  try { return { ok: true, output: executor(payload), reason: "verified skill executed" }; } catch (e: any) { return { ok: false, reason: `skill execution failed: ${String(e?.message ?? e)}` }; }
}

// ---------------- WP514 Verified program synthesis (DSL) ----------------
export type DslOp = "trim" | "upper" | "lower" | "reverse" | "collapse_spaces" | "dedupe_words";
export const DSL_OPS: DslOp[] = ["trim", "upper", "lower", "reverse", "collapse_spaces", "dedupe_words"];
function applyDslOp(s: string, op: DslOp): string {
  switch (op) {
    case "trim": return s.trim();
    case "upper": return s.toUpperCase();
    case "lower": return s.toLowerCase();
    case "reverse": return [...s].reverse().join("");
    case "collapse_spaces": return s.replace(/\s+/g, " ").trim();
    case "dedupe_words": { const seen = new Set<string>(); return s.split(/\s+/).filter(Boolean).filter((w) => (seen.has(w) ? false : (seen.add(w), true))).join(" "); }
  }
}
export function runDslProgram(ops: DslOp[], input: string): string { let s = input; for (const op of ops) s = applyDslOp(s, op); return s; }
export interface DslSynthesisWitness { input: string; a: string; b: string }
export interface DslSynthesisAlternative { ops: DslOp[]; witness?: DslSynthesisWitness }
export interface DslSynthesisResult {
  found: boolean;
  ops?: DslOp[];
  candidatesChecked: number;
  examplesMatched: number;
  verificationEvidence?: string;
  reason: string;
  /** True when a behaviorally distinct program also matches examples + independent verifier. */
  ambiguous?: boolean;
  /** Distinct alternative program(s) with a concrete distinguishing witness input when available. */
  alternatives?: DslSynthesisAlternative[];
  /** False when ambiguity exists (the stated examples/properties do not uniquely determine behavior). */
  contractComplete?: boolean;
  ambiguityPolicy?: "first" | "reject";
  probeCount?: number;
}

const DSL_WITNESS_PROBES: string[] = (() => {
  const alphabet = ["a", "A", " ", "b"];
  const probes: string[] = [""];
  let frontier: string[] = [""];
  for (let len = 1; len <= 4; len++) {
    const next: string[] = [];
    for (const prefix of frontier) for (const ch of alphabet) next.push(prefix + ch);
    probes.push(...next);
    frontier = next;
  }
  probes.push("  AbC  def  AbC ", " Z  z ", "  Foo  bar  Foo ", "a  A  a", " A b  B  a ", "x\ty\tx", "  Hello   World  Hello ");
  return probes;
})();
const dslWitnessCache = new Map<string, DslSynthesisWitness | null>();

/**
 * Find a concrete input on which two DSL programs behave differently. Returns null when no probe
 * distinguishes them (checked over exhaustive short strings + curated mixed-case/duplicate probes).
 */
export function findDslWitness(a: DslOp[], b: DslOp[]): DslSynthesisWitness | null {
  const key = `${a.join(">")}|${b.join(">")}`;
  if (dslWitnessCache.has(key)) return dslWitnessCache.get(key)!;
  let witness: DslSynthesisWitness | null = null;
  for (const input of DSL_WITNESS_PROBES) {
    const outA = runDslProgram(a, input);
    const outB = runDslProgram(b, input);
    if (outA !== outB) { witness = { input, a: outA, b: outB }; break; }
  }
  dslWitnessCache.set(key, witness);
  return witness;
}

/**
 * Synthesize a DSL program from examples + an independent property verifier.
 * Contract clarification (WP664): if two behaviorally distinct programs both satisfy the examples
 * and the verifier, the specification is ambiguous. Default `ambiguityPolicy: "first"` preserves
 * legacy behavior while reporting `ambiguous: true` and a concrete witness; `"reject"` fails closed
 * (`found: false`) and requires distinguishing examples/property cases instead of guessing.
 */
export function synthesizeDslProgram(input: { examples: Array<{ input: string; output: string }>; verifier: (ops: DslOp[]) => { ok: boolean; evidence: string }; maxLength?: number; allowedOps?: DslOp[]; maxCandidates?: number; ambiguityPolicy?: "first" | "reject" }): DslSynthesisResult {
  const maxLen = Math.max(1, input.maxLength ?? 3); const opsList = input.allowedOps ?? DSL_OPS; const maxCandidates = input.maxCandidates ?? 5000;
  const ambiguityPolicy = input.ambiguityPolicy ?? "first";
  let checked = 0, matched = 0;
  const limit = Math.min(maxLen, 3);
  let first: { seq: DslOp[]; evidence: string } | null = null;
  const alternatives: DslSynthesisAlternative[] = [];
  outer: for (let len = 1; len <= limit; len++) {
    const seqs: DslOp[][] = [];
    const build = (cur: DslOp[]) => { if (cur.length === len) { seqs.push([...cur]); return; } for (const op of opsList) { cur.push(op); build(cur); cur.pop(); } };
    build([]);
    for (const seq of seqs) {
      if (checked >= maxCandidates) {
        if (!first) return { found: false, candidatesChecked: checked, examplesMatched: matched, reason: "candidate limit reached before verified program found", ambiguous: false, contractComplete: false, ambiguityPolicy, probeCount: DSL_WITNESS_PROBES.length };
        break outer;
      }
      checked++;
      try { if (!input.examples.every((ex) => runDslProgram(seq, ex.input) === ex.output)) continue; } catch { continue; }
      matched++;
      let v: { ok: boolean; evidence: string };
      try { v = input.verifier(seq); } catch { continue; }
      if (!v || !v.ok || !String(v.evidence ?? "").trim()) continue;
      if (!first) {
        first = { seq, evidence: v.evidence };
        if (ambiguityPolicy === "reject") {
          // Keep scanning to detect any behaviorally distinct verified candidate before accepting.
        }
        continue;
      }
      if (alternatives.length < 8) {
        const witness = findDslWitness(first.seq, seq);
        if (witness) {
          alternatives.push({ ops: seq, witness });
          if (ambiguityPolicy === "reject") break outer;
        }
      }
    }
  }
  if (!first) return { found: false, candidatesChecked: checked, examplesMatched: matched, reason: "no candidate satisfied examples and independent verifier", ambiguous: false, contractComplete: false, ambiguityPolicy, probeCount: DSL_WITNESS_PROBES.length };
  const ambiguous = alternatives.length > 0;
  const alternativesOut: DslSynthesisAlternative[] = alternatives.length ? alternatives : (ambiguityPolicy === "reject" ? [] : []);
  if (ambiguous && ambiguityPolicy === "reject") {
    return {
      found: false, candidatesChecked: checked, examplesMatched: matched, verificationEvidence: first.evidence,
      reason: `ambiguous contract: ${alternatives.length + 1}+ behaviorally distinct programs satisfy examples and property verifier (e.g. ${first.seq.join(" -> ")} vs ${alternatives[0].ops.join(" -> ")} on ${JSON.stringify(alternatives[0].witness?.input)}: ${JSON.stringify(alternatives[0].witness?.a)} vs ${JSON.stringify(alternatives[0].witness?.b)}); add distinguishing examples/property tests`,
      ambiguous: true, alternatives: alternativesOut, contractComplete: false, ambiguityPolicy, probeCount: DSL_WITNESS_PROBES.length,
    };
  }
  return {
    found: true, ops: first.seq, candidatesChecked: checked, examplesMatched: matched, verificationEvidence: first.evidence,
    reason: ambiguous
      ? `candidate matches examples and passed independent property verification, but contract is ambiguous: behaviorally distinct alternative ${alternatives[0].ops.join(" -> ")} also passed (witness ${JSON.stringify(alternatives[0].witness?.input)} -> ${JSON.stringify(alternatives[0].witness?.a)} vs ${JSON.stringify(alternatives[0].witness?.b)}); add distinguishing cases or use ambiguityPolicy="reject"`
      : "candidate matches examples and passed independent property verification; no behaviorally distinct alternative found on probe corpus",
    ambiguous, alternatives: alternativesOut, contractComplete: !ambiguous, ambiguityPolicy, probeCount: DSL_WITNESS_PROBES.length,
  };
}
export function buildPropertyVerifier(ops: DslOp[], testCases: Array<{ input: string; expected: string }>): { ok: boolean; evidence: string } {
  const failures: string[] = [];
  for (const t of testCases) { const got = runDslProgram(ops, t.input); if (got !== t.expected) failures.push(`${JSON.stringify(t.input)} -> ${JSON.stringify(got)} expected ${JSON.stringify(t.expected)}`); }
  return failures.length ? { ok: false, evidence: `property failures: ${failures.slice(0, 3).join("; ")}` } : { ok: true, evidence: `independent property tests PASS (${testCases.length} cases): ${ops.join(" -> ")}` };
}

// ---------------- WP516 Equality saturation research (separate research-only module) ----------------
export { runEqualitySaturationResearch, type EGraphResearchCase, type ExprLike } from "./egraph.ts";
export function hashProcedure(p: ProcedureV14): string { return hashTextV13(JSON.stringify({ id: p.id, version: p.version, family: p.family, preconditions: p.preconditions, securityScope: p.securityScope })); }
