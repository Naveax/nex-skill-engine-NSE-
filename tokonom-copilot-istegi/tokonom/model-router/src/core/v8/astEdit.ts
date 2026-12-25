/**
 * TV8-R-1225: TypeScript-AST symbol/version-preconditioned minimal edit planning, isolated-copy
 * validation and solution-memory quarantine. Rejects ambiguous symbols, out-of-file edits, other
 * process changes, comment/encoding loss, parse/typecheck/test failures. Never executes shell or
 * eval; never writes the real project file (isolated copy only). No automatic live patch/reuse
 * without repeated success and independent verification.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const requireCjs = createRequire(import.meta.url);
type TsApi = typeof import("typescript");
let tsCache: TsApi | null | undefined;
function loadTs(): TsApi | null {
  if (tsCache !== undefined) return tsCache;
  try { tsCache = requireCjs("typescript") as TsApi; } catch { tsCache = null; }
  return tsCache;
}

function sha(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }

function collectComments(ts: TsApi, text: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  const out: string[] = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) out.push(scanner.getTokenText());
    token = scanner.scan();
  }
  return out;
}

function namedDeclarations(ts: TsApi, sourceFile: import("typescript").SourceFile, symbol: string): Array<{ start: number; end: number; kind: string }> {
  const out: Array<{ start: number; end: number; kind: string }> = [];
  const visit = (node: import("typescript").Node): void => {
    const anyNode = node as unknown as { name?: import("typescript").Node };
    if (anyNode.name && ts.isIdentifier(anyNode.name) && anyNode.name.text === symbol &&
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) ||
        ts.isVariableDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node))) {
      out.push({ start: node.getStart(sourceFile), end: node.getEnd(), kind: ts.SyntaxKind[node.kind] });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/** Deterministic symbol/version fingerprint used to key reusable solution templates. */
export function symbolFingerprint(file: string, symbol: string, source: string, baselineDigest?: string): string {
  const decls = (() => {
    const ts = loadTs();
    if (!ts) return "";
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    return JSON.stringify(namedDeclarations(ts, sf, symbol));
  })();
  return createHash("sha256").update(JSON.stringify({ file, symbol, baseline: baselineDigest ?? sha(source), decls })).digest("hex");
}

export interface AstEditPlanInput {
  file: string;
  symbol: string;
  source: string;
  oldText: string;
  newText: string;
  baselineDigest?: string;
}

export interface AstEditPlan {
  schema: "tv8.astEditPlan.v1";
  file: string;
  symbol: string;
  baselineDigest: string;
  symbolFingerprint: string;
  oldRange: { start: number; end: number };
  oldText: string;
  newText: string;
  diff: string;
  line: number;
}

export interface AstEditPlanResult {
  ok: boolean;
  code: string;
  plan: AstEditPlan | null;
  checks: { inFile: boolean; symbolUnique: boolean; oldTextUnique: boolean; parseBefore: boolean; parseAfter: boolean; commentsPreserved: boolean; encodingValid: boolean };
  quarantined?: boolean;
}

/** Plan a minimal single-text replacement inside one uniquely named AST declaration. No writes. */
export function planAstEdit(input: AstEditPlanInput): AstEditPlanResult {
  const checks = { inFile: false, symbolUnique: false, oldTextUnique: false, parseBefore: false, parseAfter: false, commentsPreserved: false, encodingValid: false };
  const ts = loadTs();
  if (!ts) return { ok: false, code: "TYPESCRIPT_UNAVAILABLE", plan: null, checks };
  const source = typeof input?.source === "string" ? input.source : "";
  const file = typeof input?.file === "string" && input.file ? input.file : "input.ts";
  const oldText = typeof input?.oldText === "string" ? input.oldText : "";
  const newText = typeof input?.newText === "string" ? input.newText : "";
  if (!oldText || !newText || oldText === newText || !input?.symbol) return { ok: false, code: "INVALID_EDIT_INPUT", plan: null, checks };
  checks.encodingValid = !source.includes("\uFFFD") && !oldText.includes("\uFFFD") && !newText.includes("\uFFFD") && Buffer.from(source, "utf8").toString("utf8") === source;
  if (!checks.encodingValid) return { ok: false, code: "ENCODING_LOSS", plan: null, checks };
  if (input.baselineDigest && sha(source) !== input.baselineDigest) return { ok: false, code: "STALE_BASELINE_DIGEST", plan: null, checks };
  const sfBefore = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const diagBefore = (sfBefore as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
  checks.parseBefore = diagBefore.length === 0;
  if (!checks.parseBefore) return { ok: false, code: "PARSE_BEFORE_FAILED", plan: null, checks };
  const decls = namedDeclarations(ts, sfBefore, input.symbol);
  checks.symbolUnique = decls.length === 1;
  if (!checks.symbolUnique) return { ok: false, code: decls.length === 0 ? "SYMBOL_NOT_FOUND" : "AMBIGUOUS_SYMBOL", plan: null, checks };
  const decl = decls[0] as { start: number; end: number };
  const pos = source.indexOf(oldText);
  checks.oldTextUnique = pos >= 0 && source.indexOf(oldText, pos + 1) === -1;
  if (!checks.oldTextUnique) return { ok: false, code: pos < 0 ? "OLD_TEXT_NOT_FOUND" : "AMBIGUOUS_OLD_TEXT", plan: null, checks };
  checks.inFile = pos >= 0 && pos >= decl.start && pos + oldText.length <= decl.end;
  if (!checks.inFile) return { ok: false, code: "EDIT_OUTSIDE_UNIQUE_SYMBOL_OR_FILE", plan: null, checks };
  const newSource = source.slice(0, pos) + newText + source.slice(pos + oldText.length);
  const sfAfter = ts.createSourceFile(file, newSource, ts.ScriptTarget.Latest, true);
  const diagAfter = (sfAfter as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
  checks.parseAfter = diagAfter.length === 0;
  if (!checks.parseAfter) return { ok: false, code: "PARSE_AFTER_FAILED", plan: null, checks };
  const declarationsAfter = namedDeclarations(ts, sfAfter, input.symbol);
  checks.symbolUnique = checks.symbolUnique && declarationsAfter.length === 1;
  if (!checks.symbolUnique) return { ok: false, code: "SYMBOL_UNIQUENESS_LOST", plan: null, checks };
  const commentsBefore = collectComments(ts, source);
  const commentsAfter = collectComments(ts, newSource);
  checks.commentsPreserved = commentsBefore.length === commentsAfter.length && commentsBefore.every((c, i) => c === commentsAfter[i]);
  if (!checks.commentsPreserved) return { ok: false, code: "COMMENT_LOSS_OR_CHANGE", plan: null, checks };
  const line = source.slice(0, pos).split(/\r?\n/).length;
  const diff = `--- a/${file}\n+++ b/${file}\n@@ -${line},1 +${line},1 @@\n-${oldText.split(/\r?\n/).join("\n-")}\n+${newText.split(/\r?\n/).join("\n+")}\n`;
  const plan: AstEditPlan = {
    schema: "tv8.astEditPlan.v1", file, symbol: input.symbol, baselineDigest: sha(source),
    symbolFingerprint: symbolFingerprint(file, input.symbol, source, input.baselineDigest ?? sha(source)),
    oldRange: { start: pos, end: pos + oldText.length }, oldText, newText, diff, line,
  };
  return { ok: true, code: "PLAN_READY", plan, checks };
}

export interface SolutionTemplate {
  errorCode: string;
  toolChain: string;
  dependencyVersion: string;
  symbolFingerprint: string;
  oldText: string;
  newText: string;
  version: number;
}

interface SolutionEntry {
  template: SolutionTemplate;
  successCount: number;
  failureCount: number;
  independentVerified: boolean;
  quarantined: boolean;
  reason: string | null;
  updatedAt: number;
}

export function solutionKey(t: Pick<SolutionTemplate, "errorCode" | "toolChain" | "dependencyVersion" | "symbolFingerprint">): string {
  return createHash("sha256").update(JSON.stringify({ errorCode: t.errorCode, toolChain: t.toolChain, dependencyVersion: t.dependencyVersion, symbolFingerprint: t.symbolFingerprint })).digest("hex");
}

/** Stores successful templates keyed by error chain/dependency/symbol fingerprint; failed ones are quarantined. */
export class SolutionMemory {
  private readonly entries = new Map<string, SolutionEntry>();

  recordOutcome(template: SolutionTemplate, outcome: { success: boolean; independentVerified?: boolean; reason?: string }, now = Date.now()): SolutionEntry {
    const key = solutionKey(template);
    const prev = this.entries.get(key);
    const entry: SolutionEntry = prev ?? { template, successCount: 0, failureCount: 0, independentVerified: false, quarantined: false, reason: null, updatedAt: now };
    entry.template = { ...template };
    entry.updatedAt = now;
    if (outcome.success === true) {
      entry.successCount += 1;
      if (outcome.independentVerified === true) entry.independentVerified = true;
    } else {
      entry.failureCount += 1;
      entry.quarantined = true;
      entry.reason = outcome.reason ?? "SOLUTION_FAILED";
      entry.independentVerified = false;
    }
    this.entries.set(key, entry);
    return entry;
  }

  quarantine(template: Pick<SolutionTemplate, "errorCode" | "toolChain" | "dependencyVersion" | "symbolFingerprint">, reason: string, now = Date.now()): void {
    const key = solutionKey(template);
    const existing = this.entries.get(key);
    if (existing) {
      existing.quarantined = true;
      existing.reason = reason.slice(0, 120);
      existing.updatedAt = now;
    } else {
      this.entries.set(key, { template: { ...(template as SolutionTemplate), oldText: "", newText: "", version: 1 }, successCount: 0, failureCount: 1, independentVerified: false, quarantined: true, reason: reason.slice(0, 120), updatedAt: now });
    }
  }

  getReusable(key: string, opts: { minSuccesses?: number; requireIndependent?: boolean } = {}): SolutionTemplate | null {
    const e = this.entries.get(key);
    if (!e || e.quarantined) return null;
    const min = Math.max(2, Math.floor(opts.minSuccesses ?? 2));
    if (e.successCount < min) return null;
    if (opts.requireIndependent !== false && e.independentVerified !== true) return null;
    return { ...e.template };
  }

  get(key: string): SolutionEntry | null { return this.entries.get(key) ?? null; }
  listQuarantined(): Array<{ key: string; reason: string | null }> {
    return Array.from(this.entries.entries()).filter(([, e]) => e.quarantined).map(([key, e]) => ({ key, reason: e.reason }));
  }
}

export interface IsolatedApplyInput {
  projectRoot: string;
  isolatedRoot: string;
  file: string;
  symbol: string;
  oldText: string;
  newText: string;
  baselineDigest: string;
  turnsEvidence?: string;
  dependencyVersion?: string;
  toolChain?: string;
  errorCode?: string;
  memory?: SolutionMemory;
  runTests?: (isolatedRoot: string, file: string) => Promise<{ ok: boolean; output?: string }> | { ok: boolean; output?: string };
  typecheck?: boolean;
}

export interface IsolatedApplyResult {
  schema: "tv8.astIsolatedApply.v1";
  ok: boolean;
  code: string;
  isolatedFile: string | null;
  realFileUntouched: true;
  plan: AstEditPlan | null;
  typecheck: { ran: boolean; ok: boolean; diagnostics: number } | null;
  tests: { ran: boolean; ok: boolean } | null;
  quarantined: boolean;
  solutionReusable: boolean;
  rawContentStored: false;
}

/** Validate diff/parse/typecheck/test and apply ONLY inside an isolated working copy. */
export async function applyAstEditIsolated(input: IsolatedApplyInput): Promise<IsolatedApplyResult> {
  const base: IsolatedApplyResult = {
    schema: "tv8.astIsolatedApply.v1", ok: false, code: "NOT_APPLIED", isolatedFile: null, realFileUntouched: true, plan: null,
    typecheck: null, tests: null, quarantined: false, solutionReusable: false, rawContentStored: false,
  };
  const ts = loadTs();
  if (!ts) return { ...base, code: "TYPESCRIPT_UNAVAILABLE" };
  if (!input.projectRoot || !input.isolatedRoot || !input.file) return { ...base, code: "INVALID_PATHS" };
  const realRoot = resolve(input.projectRoot);
  const isoRoot = resolve(input.isolatedRoot);
  if (realRoot === isoRoot) return { ...base, code: "ISOLATION_REQUIRED" };
  const rel = relative(realRoot, resolve(realRoot, input.file));
  if (!rel || rel.startsWith("..") || resolve(realRoot, input.file).startsWith(isoRoot)) return { ...base, code: "FILE_OUTSIDE_PROJECT" };
  const realFile = resolve(realRoot, input.file);
  const isoFile = resolve(isoRoot, input.file);
  const relIso = relative(isoRoot, isoFile);
  if (!relIso || relIso.startsWith("..")) return { ...base, code: "FILE_OUTSIDE_ISOLATED_COPY" };
  if (realFile === isoFile) return { ...base, code: "ISOLATION_REQUIRED" };
  if (!existsSync(realFile) || !existsSync(isoFile)) return { ...base, code: "FILE_MISSING" };
  const realBefore = readFileSync(realFile, "utf8");
  const isoBefore = readFileSync(isoFile, "utf8");
  if (isoBefore !== realBefore) return { ...base, code: "ISOLATED_COPY_DRIFT", plan: null };
  const currentDigest = sha(realBefore);
  if (currentDigest !== input.baselineDigest) return { ...base, code: "OTHER_PROCESS_CHANGED_BASELINE", plan: null };
  const planned = planAstEdit({ file: input.file, symbol: input.symbol, source: isoBefore, oldText: input.oldText, newText: input.newText, baselineDigest: currentDigest });
  if (!planned.ok || !planned.plan) return { ...base, code: planned.code, plan: planned.plan, quarantined: planned.code === "PARSE_AFTER_FAILED" };
  const plan = planned.plan;
  const newSource = isoBefore.slice(0, plan.oldRange.start) + plan.newText + isoBefore.slice(plan.oldRange.end);
  const key = solutionKey({ errorCode: input.errorCode ?? "EDIT", toolChain: input.toolChain ?? "ast-edit", dependencyVersion: input.dependencyVersion ?? ts.version, symbolFingerprint: plan.symbolFingerprint });
  const template: SolutionTemplate = { errorCode: input.errorCode ?? "EDIT", toolChain: input.toolChain ?? "ast-edit", dependencyVersion: input.dependencyVersion ?? ts.version, symbolFingerprint: plan.symbolFingerprint, oldText: plan.oldText, newText: plan.newText, version: 1 };
  const restore = (): void => { try { writeFileSync(isoFile, isoBefore, "utf8"); } catch { /* best effort */ } };
  mkdirSync(dirname(isoFile), { recursive: true });
  const tmp = `${isoFile}.${process.pid}.${Date.now()}.tmp`;
  try { writeFileSync(tmp, newSource, "utf8"); renameSync(tmp, isoFile); } catch { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } restore(); return { ...base, code: "ISOLATED_WRITE_FAILED", plan }; }
  try {
    let typecheck: { ran: boolean; ok: boolean; diagnostics: number } | null = null;
    if (input.typecheck !== false) {
      const program = ts.createProgram([isoFile], { noEmit: true, strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: true, allowImportingTsExtensions: true, types: [] });
      const diags = ts.getPreEmitDiagnostics(program).filter((d) => !d.file || resolve(d.file.fileName) === isoFile);
      typecheck = { ran: true, ok: diags.length === 0, diagnostics: diags.length };
      if (!typecheck.ok) {
        restore();
        input.memory?.recordOutcome(template, { success: false, reason: "TYPECHECK_FAILED" });
        return { ...base, code: "TYPECHECK_FAILED", plan, typecheck, quarantined: true };
      }
    }
    let tests: { ran: boolean; ok: boolean } | null = null;
    if (typeof input.runTests === "function") {
      let out: { ok: boolean; output?: string };
      try { out = await input.runTests(isoRoot, input.file); } catch { out = { ok: false }; }
      tests = { ran: true, ok: out?.ok === true };
      if (!tests.ok) {
        restore();
        input.memory?.recordOutcome(template, { success: false, reason: "TESTS_FAILED" });
        return { ...base, code: "TESTS_FAILED", plan, typecheck, tests, quarantined: true };
      }
    }
    const realAfter = readFileSync(realFile, "utf8");
    if (realAfter !== realBefore) {
      restore();
      input.memory?.recordOutcome(template, { success: false, reason: "REAL_FILE_CHANGED_DURING_ISOLATION" });
      return { ...base, code: "REAL_FILE_CHANGED_DURING_ISOLATION", plan, typecheck, tests, quarantined: true };
    }
    input.memory?.recordOutcome(template, { success: true, independentVerified: false });
    const reusable = input.memory ? input.memory.getReusable(key) !== null : false;
    return { ...base, ok: true, code: "ISOLATED_EDIT_VALIDATED", isolatedFile: isoFile, plan, typecheck, tests, quarantined: false, solutionReusable: reusable };
  } catch {
    restore();
    input.memory?.recordOutcome(template, { success: false, reason: "ISOLATED_VALIDATION_EXCEPTION" });
    return { ...base, code: "ISOLATED_VALIDATION_EXCEPTION", plan, quarantined: true };
  }
}
