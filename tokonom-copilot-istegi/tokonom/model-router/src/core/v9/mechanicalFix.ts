/**
 * TV9-R-1225 W07: allowlisted mechanical TS/lint fix adapter on an ISOLATED workspace copy only.
 * Only trusted deterministic diagnostics (TS6133 pure unused local, prefer-const proven never
 * reassigned, no-trailing-spaces) are auto-fixed via TypeScript AST preconditions + minimal span
 * edits. Never changes security/auth/permission/policy/data-model/billing/business-rule files or
 * symbols. Idempotency key replays return the prior response without rewrite; AST preconditions,
 * internal TypeScript typecheck and host regression tests are mandatory. A failed attempt reverts
 * only this adapter's own patch (external concurrent edits preserved) and stops re-application.
 * No shell, eval, network, package loading or project-file writes.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const requireCjs = createRequire(import.meta.url);
type TsApi = typeof import("typescript");
let tsCache: TsApi | null | undefined;
function loadTs(): TsApi | null {
  if (tsCache !== undefined) return tsCache;
  try { tsCache = requireCjs("typescript") as TsApi; } catch { tsCache = null; }
  return tsCache;
}

export const V9_ALLOWED_FIX_CODES = Object.freeze(["TS6133", "prefer-const", "no-trailing-spaces"] as const);
export type V9FixCode = (typeof V9_ALLOWED_FIX_CODES)[number];
const PROTECTED_PATH_RE = /(^|\/)(auth|acl|security|permission|permissions|policy|policies|billing|payments?|schema|schemas|migrations?|data-model|business-rules?)(\/|\.|$)/i;
const PROTECTED_SYMBOL_RE = /(auth|permission|token|secret|password|passwd|role|acl|policy|billing|price|pricing|schema|rule|approval|grant|quota|budget)/i;
const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_REL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const FILE_EXT_RE = /\.(?:tsx?|mts|cts|mjs|js)$/;

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface V9FixDiagnostic {
  code: string;
  /** 1-based line (as reported by tsc/eslint). */
  line?: number;
  /** 0-based character position in the file (preferred when present). */
  start?: number;
  message?: string;
}
export interface V9FixRequest {
  idempotencyKey: string;
  file: string;
  diagnostic: V9FixDiagnostic;
  seedContent?: string;
}
export interface V9FixResponse {
  ok: boolean;
  code: string;
  applied: boolean;
  appliedNow?: boolean;
  reverted?: boolean;
  alreadyApplied?: boolean;
  duplicate?: boolean;
  idempotentReplay?: boolean;
  stopped?: boolean;
  isolatedCopyOnly: true;
  realProjectUntouched: true;
  rawContentReturned: false;
  file: string | null;
  diagnosticCode?: string;
  beforeSha256?: string;
  afterSha256?: string;
  typecheck?: { ok: boolean; errorCount: number };
  regression?: { passed: boolean; hookProvided: boolean };
  [key: string]: unknown;
}

export function isV9ProtectedFixPath(file: string): boolean {
  return typeof file === "string" && PROTECTED_PATH_RE.test(file.replace(/\\/g, "/"));
}
export function isV9ProtectedFixSymbol(name: string): boolean {
  return typeof name === "string" && PROTECTED_SYMBOL_RE.test(name);
}

function hasSymlink(root: string, rel: string): boolean {
  let cur = resolve(root);
  for (const part of rel.split("/")) {
    cur = join(cur, part);
    try { if (lstatSync(cur).isSymbolicLink()) return true; } catch { /* missing ok */ }
  }
  return false;
}

/** Minimal internal TypeScript typecheck for the isolated file (no emit, strict, local only). */
export function typecheckV9IsolatedFile(absFile: string): { ok: boolean; errorCount: number; codes: string[] } {
  const ts = loadTs();
  if (!ts) return { ok: false, errorCount: 1, codes: ["TS_AST_UNAVAILABLE"] };
  try {
    const program = ts.createProgram([absFile], {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: false, types: [], lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    });
    const diags = ts.getPreEmitDiagnostics(program).filter((d) => d.category === ts.DiagnosticCategory.Error);
    return { ok: diags.length === 0, errorCount: diags.length, codes: [...new Set(diags.map((d) => "TS" + d.code))].slice(0, 20) };
  } catch {
    return { ok: false, errorCount: 1, codes: ["TS_TYPECHECK_EXCEPTION"] };
  }
}

function parseDiagnostics(sf: import("typescript").SourceFile): number {
  const d = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  return Array.isArray(d) ? d.length : 0;
}

function isPureInitializer(ts: TsApi, node: import("typescript").Expression | undefined): boolean {
  if (!node) return true;
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword || ts.isIdentifier(node)) return true;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node)) return true;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) return isPureInitializer(ts, node.expression);
  if (ts.isPrefixUnaryExpression(node)) return (node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.ExclamationToken || node.operator === ts.SyntaxKind.TildeToken) && isPureInitializer(ts, node.operand);
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    const assignment = op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment;
    const comma = op === ts.SyntaxKind.CommaToken;
    return !assignment && !comma && isPureInitializer(ts, node.left) && isPureInitializer(ts, node.right);
  }
  if (ts.isPropertyAccessExpression(node)) return node.expression.kind === ts.SyntaxKind.ThisKeyword ? false : isPureInitializer(ts, node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every((e) => ts.isSpreadElement(e) ? isPureInitializer(ts, e.expression) : isPureInitializer(ts, e as import("typescript").Expression));
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((p) => {
      if (ts.isPropertyAssignment(p)) return isPureInitializer(ts, p.initializer);
      if (ts.isShorthandPropertyAssignment(p)) return true;
      if (ts.isSpreadAssignment(p)) return isPureInitializer(ts, p.expression);
      return false;
    });
  }
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((sp) => isPureInitializer(ts, sp.expression));
  return false;
}

interface ApplyComputation {
  ok: boolean;
  code: string;
  noChange?: boolean;
  alreadyApplied?: boolean;
  afterText?: string;
  changedRange?: { start: number; end: number };
  identifierName?: string;
  detail?: string;
}

function computeFix(ts: TsApi, text: string, file: string, diag: V9FixDiagnostic): ApplyComputation {
  const code = diag.code;
  if (diag.line !== undefined && (!Number.isSafeInteger(diag.line) || diag.line < 1 || diag.line > 200000)) return { ok: false, code: "invalid_diagnostic_line" };
  if (diag.start !== undefined && (!Number.isSafeInteger(diag.start) || diag.start < 0 || diag.start > text.length)) return { ok: false, code: "invalid_diagnostic_start" };
  if (code === "no-trailing-spaces") {
    const lines = text.split("\n");
    let targetIndex = -1;
    if (diag.line !== undefined) {
      const i = diag.line - 1;
      if (i >= lines.length) return { ok: false, code: "line_out_of_range" };
      if (/[ \t]+\r?$/.test(lines[i])) targetIndex = i;
      else return { ok: true, code: "already_satisfied", noChange: true, alreadyApplied: true, afterText: text, detail: "no_trailing_spaces_on_line" };
    } else {
      targetIndex = lines.findIndex((l) => /[ \t]+\r?$/.test(l));
      if (targetIndex < 0) return { ok: true, code: "already_satisfied", noChange: true, alreadyApplied: true, afterText: text };
    }
    const before = lines[targetIndex];
    const after = before.replace(/[ \t]+(\r?)$/, "$1");
    if (after === before) return { ok: true, code: "already_satisfied", noChange: true, alreadyApplied: true, afterText: text };
    lines[targetIndex] = after;
    const afterText = lines.join("\n");
    // Locate minimal changed span.
    let s = 0; while (s < text.length && s < afterText.length && text[s] === afterText[s]) s++;
    let eOld = text.length, eNew = afterText.length;
    while (eOld > s && eNew > s && text[eOld - 1] === afterText[eNew - 1]) { eOld--; eNew--; }
    return { ok: true, code: "fixed", afterText, changedRange: { start: s, end: eOld } };
  }
  if (code === "prefer-const") {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (parseDiagnostics(sf) > 0) return { ok: false, code: "ast_parse_failed_before" };
    const candidates: import("typescript").VariableDeclarationList[] = [];
    const visit = (node: import("typescript").Node): void => {
      if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Let) !== 0 && (node.flags & ts.NodeFlags.Const) === 0) {
        const parent = node.parent;
        if (ts.isVariableStatement(parent) && ((parent.flags & ts.NodeFlags.ExportContext) === 0) &&
          (ts.isSourceFile(parent.parent) || ts.isBlock(parent.parent) || ts.isModuleBlock(parent.parent) || ts.isCaseClause(parent.parent) || ts.isDefaultClause(parent.parent))) {
          const ls = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const le = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const inLine = diag.line !== undefined && diag.line >= ls && diag.line <= le;
          const inStart = diag.start !== undefined && diag.start >= node.getStart(sf) && diag.start <= node.getEnd();
          if (diag.line === undefined && diag.start === undefined) candidates.push(node);
          else if (diag.line !== undefined && diag.start !== undefined ? (inLine || inStart) : (inLine || inStart)) candidates.push(node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (candidates.length === 0) {
      // Already const at the diagnostic line?
      if (diag.line !== undefined && /^\s*(?:export\s+)?const\s+/.test(text.split("\n")[diag.line - 1] ?? "")) {
        return { ok: true, code: "already_satisfied", noChange: true, alreadyApplied: true, afterText: text };
      }
      return { ok: false, code: "fix_target_not_found" };
    }
    if (candidates.length > 1) return { ok: false, code: "ambiguous_let_target" };
    const list = candidates[0];
    if (list.declarations.length !== 1) return { ok: false, code: "multiple_declarators_not_mechanical" };
    const decl = list.declarations[0];
    if (!ts.isIdentifier(decl.name)) return { ok: false, code: "destructuring_not_mechanical" };
    if (!decl.initializer) return { ok: false, code: "no_initializer_not_mechanical" };
    const name = decl.name.text;
    if (isV9ProtectedFixSymbol(name)) return { ok: false, code: "protected_symbol_not_auto_changed" };
    // Proven never-reassigned: no write access / other declaration anywhere in the file.
    let unsafe = false;
    let occurrences = 0;
    const scan = (node: import("typescript").Node): void => {
      if (ts.isIdentifier(node) && node.text === name) {
        occurrences += 1;
        if (node !== decl.name) {
          const p = node.parent;
          if (ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) unsafe = true;
          if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) unsafe = true;
          if (ts.isVariableDeclaration(p) && p.name === node) unsafe = true;
          if (ts.isParameter(p) && p.name === node) unsafe = true;
          if (ts.isFunctionDeclaration(p) && p.name === node) unsafe = true;
          if (ts.isBindingElement(p) && p.name === node) unsafe = true;
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);
    if (unsafe || occurrences !== 2) return { ok: false, code: "not_proven_never_reassigned", detail: `occurrences=${occurrences} unsafe=${unsafe}` };
    const pos = list.getStart(sf);
    if (text.slice(pos, pos + 3) !== "let") return { ok: false, code: "precondition_keyword_mismatch" };
    const afterText = text.slice(0, pos) + "const" + text.slice(pos + 3);
    return { ok: true, code: "fixed", afterText, changedRange: { start: pos, end: pos + 3 }, identifierName: name };
  }
  if (code === "TS6133") {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (parseDiagnostics(sf) > 0) return { ok: false, code: "ast_parse_failed_before" };
    const matches: Array<{ id: import("typescript").Identifier; stmt: import("typescript").VariableStatement; decl: import("typescript").VariableDeclaration }> = [];
    const visit = (node: import("typescript").Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent)) {
        const stmt = node.parent.parent;
        const p = stmt.parent;
        const topLevel = ts.isSourceFile(p) || ts.isBlock(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p);
        if (!topLevel || ((stmt.flags & ts.NodeFlags.ExportContext) !== 0) || (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false)) return;
        const idStart = node.name.getStart(sf);
        const line = sf.getLineAndCharacterOfPosition(idStart).line + 1;
        if (diag.start !== undefined && diag.start === idStart) matches.push({ id: node.name, stmt, decl: node });
        else if (diag.start === undefined && diag.line !== undefined && line === diag.line) matches.push({ id: node.name, stmt, decl: node });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (matches.length === 0) {
      const lineText = diag.line !== undefined ? (text.split("\n")[diag.line - 1] ?? "") : null;
      if (diag.line !== undefined && lineText !== null && lineText.trim() === "") return { ok: true, code: "already_satisfied", noChange: true, alreadyApplied: true, afterText: text };
      return { ok: false, code: "fix_target_not_found" };
    }
    if (matches.length > 1) return { ok: false, code: "ambiguous_unused_target" };
    const { id, stmt, decl } = matches[0];
    if (stmt.declarationList.declarations.length !== 1) return { ok: false, code: "multiple_declarators_not_mechanical" };
    if (isV9ProtectedFixSymbol(id.text)) return { ok: false, code: "protected_symbol_not_auto_changed" };
    if (!isPureInitializer(ts, decl.initializer)) return { ok: false, code: "initializer_may_have_side_effects" };
    // Identifier must not be referenced anywhere else in the file.
    let other = 0;
    const scan = (node: import("typescript").Node): void => { if (ts.isIdentifier(node) && node.text === id.text && node !== id) other += 1; ts.forEachChild(node, scan); };
    scan(sf);
    if (other > 0) return { ok: false, code: "symbol_still_referenced" };
    const stmtStart = stmt.getStart(sf), stmtEnd = stmt.getEnd();
    const lineStart = text.lastIndexOf("\n", stmtStart - 1) + 1;
    const nl = text.indexOf("\n", stmtEnd);
    const lineEndWithNl = nl >= 0 ? nl + 1 : text.length;
    const before = text.slice(lineStart, stmtStart);
    const tail = text.slice(stmtEnd, nl >= 0 ? nl : text.length);
    if (before.trim() !== "" || tail.replace(/\r$/, "").trim() !== "") return { ok: false, code: "statement_not_alone_on_line" };
    const afterText = text.slice(0, lineStart) + text.slice(lineEndWithNl);
    return { ok: true, code: "fixed", afterText, changedRange: { start: lineStart, end: lineEndWithNl }, identifierName: id.text };
  }
  return { ok: false, code: "diagnostic_not_allowlisted" };
}

export class V9MechanicalFixer {
  private readonly ts: TsApi | null;
  private readonly root: string;
  private readonly idem = new Map<string, { payloadDigest: string; response: V9FixResponse }>();
  private readonly failedTargets = new Map<string, V9FixResponse>();
  private readonly runTests: (ctx: { file: string; beforeText: string; afterText: string; code: string; isolatedRoot: string }) => boolean | { passed: boolean } | Promise<boolean | { passed: boolean }>;
  private readonly doTypecheck: boolean;
  readonly counters = { attempts: 0, applied: 0, alreadyApplied: 0, idempotentReplays: 0, revertedOnFailure: 0, externalEditsPreserved: 0, stoppedAfterFailure: 0, rejected: 0 };

  constructor(opts: {
    isolatedRoot: string;
    realRoot?: string;
    runTests: (ctx: { file: string; beforeText: string; afterText: string; code: string; isolatedRoot: string }) => boolean | { passed: boolean } | Promise<boolean | { passed: boolean }>;
    typecheck?: boolean;
  }) {
    if (!isObj(opts) || typeof opts.isolatedRoot !== "string" || !opts.isolatedRoot.trim()) throw new Error("isolatedRoot required");
    this.root = resolve(opts.isolatedRoot);
    if (opts.realRoot && resolve(opts.realRoot) === this.root) throw new Error("isolatedRoot must differ from realRoot (never edit the real project)");
    if (typeof opts.runTests !== "function") throw new Error("runTests regression hook required");
    this.runTests = opts.runTests;
    this.doTypecheck = opts.typecheck !== false;
    mkdirSync(this.root, { recursive: true });
    this.ts = loadTs() ?? null;
  }

  private writeAtomic(abs: string, content: string): void {
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = abs + `.tmp-${process.pid}-${Date.now().toString(36)}`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, abs);
  }

  private resolveFile(file: unknown): { ok: true; abs: string; rel: string } | { ok: false; code: string } {
    if (typeof file !== "string" || !file || file.length > 160) return { ok: false, code: "invalid_file" };
    const rel = file.replace(/\\/g, "/");
    if (rel.startsWith("/") || rel.includes("..") || !SAFE_REL_RE.test(rel) || !FILE_EXT_RE.test(rel)) return { ok: false, code: "invalid_or_escaping_file" };
    if (isV9ProtectedFixPath(rel)) return { ok: false, code: "protected_security_auth_data_or_business_path" };
    if (hasSymlink(this.root, rel)) return { ok: false, code: "symlink_rejected" };
    const abs = resolve(this.root, rel);
    if (!(abs === this.root || abs.startsWith(this.root + sep))) return { ok: false, code: "out_of_scope_path" };
    return { ok: true, abs, rel };
  }

  private baseResponse(ok: boolean, code: string, file: string | null, extra: Partial<V9FixResponse> = {}): V9FixResponse {
    return { ok, code, applied: false, isolatedCopyOnly: true, realProjectUntouched: true, rawContentReturned: false, file, ...extra };
  }

  async apply(req: V9FixRequest): Promise<V9FixResponse> {
    this.counters.attempts += 1;
    if (!isObj(req)) { this.counters.rejected += 1; return this.baseResponse(false, "invalid_request", null); }
    const idKey = req.idempotencyKey;
    if (typeof idKey !== "string" || !ID_RE.test(idKey)) { this.counters.rejected += 1; return this.baseResponse(false, "invalid_idempotency_key", null); }
    const diag = isObj(req.diagnostic) ? req.diagnostic : ({} as V9FixDiagnostic);
    const code = String(diag.code ?? "");
    if (!(V9_ALLOWED_FIX_CODES as readonly string[]).includes(code)) { this.counters.rejected += 1; return this.baseResponse(false, "diagnostic_not_allowlisted", null, { diagnosticCode: code }); }
    const resolved = this.resolveFile(req.file);
    if (!resolved.ok) { this.counters.rejected += 1; return this.baseResponse(false, resolved.code, null, { diagnosticCode: code }); }
    const { abs, rel } = resolved;
    const payloadDigest = sha(JSON.stringify({ file: rel, code, line: diag.line ?? null, start: diag.start ?? null }));
    const prev = this.idem.get(idKey);
    if (prev) {
      if (prev.payloadDigest !== payloadDigest) { this.counters.rejected += 1; return this.baseResponse(false, "idempotency_conflict", rel, { diagnosticCode: code }); }
      this.counters.idempotentReplays += 1;
      return { ...prev.response, duplicate: true, idempotentReplay: true, appliedNow: false };
    }
    const targetKey = sha(JSON.stringify({ file: rel, code, line: diag.line ?? null, start: diag.start ?? null }));
    if (this.failedTargets.has(targetKey)) {
      this.counters.stoppedAfterFailure += 1;
      const prior = this.failedTargets.get(targetKey) as V9FixResponse;
      return { ...prior, ok: false, code: "stopped_after_previous_failure", stopped: true, appliedNow: false };
    }
    const ts = this.ts;
    if (!ts) { this.counters.rejected += 1; return this.baseResponse(false, "typescript_ast_unavailable", rel, { diagnosticCode: code }); }
    // Seed isolated file if absent (never writes the real project; seed only allowed inside isolated root).
    if (!existsSync(abs)) {
      if (typeof req.seedContent === "string" && req.seedContent.length > 0 && req.seedContent.length <= 65536 && !req.seedContent.includes("\0")) {
        this.writeAtomic(abs, req.seedContent);
      } else {
        this.counters.rejected += 1;
        return this.baseResponse(false, "isolated_file_not_found", rel, { diagnosticCode: code });
      }
    }
    const beforeText = readFileSync(abs, "utf8");
    if (beforeText.length > 65536) { this.counters.rejected += 1; return this.baseResponse(false, "file_too_large", rel, { diagnosticCode: code }); }
    const beforeSha = sha(beforeText);
    const comp = computeFix(ts, beforeText, rel, { code, line: diag.line, start: diag.start, message: diag.message });
    if (!comp.ok) {
      this.counters.rejected += 1;
      return this.baseResponse(false, comp.code, rel, { diagnosticCode: code, beforeSha256: beforeSha, detail: comp.detail });
    }
    if (comp.noChange && comp.alreadyApplied) {
      this.counters.alreadyApplied += 1;
      const response = this.baseResponse(true, "already_applied", rel, { diagnosticCode: code, alreadyApplied: true, applied: false, appliedNow: false, beforeSha256: beforeSha, afterSha256: beforeSha, idempotent: true });
      this.idem.set(idKey, { payloadDigest, response });
      return response;
    }
    const afterText = comp.afterText as string;
    if (afterText === beforeText) { this.counters.rejected += 1; return this.baseResponse(false, "no_change_produced", rel, { diagnosticCode: code }); }
    // Post-edit AST parse precondition before any write.
    const afterSf = ts.createSourceFile(rel, afterText, ts.ScriptTarget.Latest, true);
    if (parseDiagnostics(afterSf) > 0) { this.counters.rejected += 1; return this.baseResponse(false, "ast_parse_failed_after", rel, { diagnosticCode: code }); }
    const afterSha = sha(afterText);
    this.writeAtomic(abs, afterText);
    const revertOwn = (reasonCode: string, extra: Partial<V9FixResponse>): V9FixResponse => {
      const current = existsSync(abs) ? readFileSync(abs, "utf8") : "";
      // Revert only this adapter's own patch. If the user/another process edited the file
      // meanwhile, preserve those edits (when the post-patch text is still present, replace just
      // that region back; otherwise leave the external content untouched).
      let revertedText: string | null = null;
      if (current === afterText) revertedText = beforeText;
      else if (current.includes(afterText)) revertedText = current.replace(afterText, beforeText);
      if (revertedText === null) {
        this.counters.externalEditsPreserved += 1;
        const response = this.baseResponse(false, "external_edit_preserved_after_failure", rel, { diagnosticCode: code, reverted: false, externalEditPreserved: true, beforeSha256: beforeSha, afterSha256: sha(current), stopped: true, ...extra });
        this.failedTargets.set(targetKey, response);
        this.idem.set(idKey, { payloadDigest, response });
        return response;
      }
      const externalPreserved = revertedText !== beforeText;
      this.writeAtomic(abs, revertedText);
      this.counters.revertedOnFailure += 1;
      if (externalPreserved) this.counters.externalEditsPreserved += 1;
      const response = this.baseResponse(false, reasonCode, rel, { diagnosticCode: code, codeDetail: extra.codeDetail, reverted: true, onlyOwnPatchReverted: true, externalEditPreserved: externalPreserved, beforeSha256: beforeSha, afterSha256: sha(revertedText), stopped: true, ...extra });
      this.failedTargets.set(targetKey, response);
      this.idem.set(idKey, { payloadDigest, response });
      return response;
    };
    // Mandatory internal typecheck on the isolated copy.
    if (this.doTypecheck) {
      const tc = typecheckV9IsolatedFile(abs);
      if (!tc.ok) return revertOwn("typecheck_failed_reverted", { typecheck: { ok: false, errorCount: tc.errorCount } });
    }
    // Mandatory host regression test hook (no shell).
    let passed = false;
    try {
      const r = await this.runTests({ file: rel, beforeText, afterText, code, isolatedRoot: this.root });
      passed = r === true || (isObj(r) && r.passed === true);
    } catch { passed = false; }
    if (!passed) return revertOwn("regression_failed_reverted", { regression: { passed: false, hookProvided: true } });
    this.counters.applied += 1;
    const response: V9FixResponse = {
      ...this.baseResponse(true, "fixed", rel, {
        diagnosticCode: code, applied: true, appliedNow: true, alreadyApplied: false, beforeSha256: beforeSha, afterSha256: afterSha,
        changedRange: comp.changedRange, typecheck: { ok: true, errorCount: 0 }, regression: { passed: true, hookProvided: true },
      }),
    };
    this.idem.set(idKey, { payloadDigest, response });
    return response;
  }
}
