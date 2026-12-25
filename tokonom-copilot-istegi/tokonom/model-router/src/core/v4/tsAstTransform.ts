/**
 * TV5 recovery for E31: structural TypeScript/JavaScript identifier transform using the installed
 * TypeScript parser. Comments, strings, template literals and property names remain untouched.
 */
import ts from "typescript";

export function astRenameIdentifier(source: string, input: { from: string; to: string; language?: "ts" | "js" | "tsx" | "jsx" }): any {
  const from = String(input?.from ?? ""); const to = String(input?.to ?? "");
  const ident = /^[A-Za-z_$][A-Za-z0-9_$]*$/; if (!ident.test(from) || !ident.test(to)) return { ok: false, code: "INVALID_IDENTIFIER" };
  if (from === to) return { ok: false, code: "NO_OP_TRANSFORM" };
  const text = String(source ?? ""); const kind = input?.language === "js" ? ts.ScriptKind.JS : input?.language === "tsx" ? ts.ScriptKind.TSX : input?.language === "jsx" ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(`input.${input?.language ?? "ts"}`, text, ts.ScriptTarget.Latest, true, kind);
  const positions: Array<{ start: number; end: number }> = []; let skippedPropertyNames = 0;
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === from) {
      const p: any = node.parent;
      const isPropertyName = (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) ||
        (ts.isMethodDeclaration(p) && p.name === node) || (ts.isPropertyDeclaration(p) && p.name === node) || (ts.isShorthandPropertyAssignment(p) && p.name === node);
      if (isPropertyName) skippedPropertyNames++; else positions.push({ start: node.getStart(sf), end: node.getEnd() });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = text; for (const pos of positions.sort((a, b) => b.start - a.start)) out = out.slice(0, pos.start) + to + out.slice(pos.end);
  const parsed = ts.createSourceFile(`out.${input?.language ?? "ts"}`, out, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = ((parsed as any).parseDiagnostics ?? []) as any[];
  if (diagnostics.length > 0) return { ok: false, code: "AST_TRANSFORM_SYNTAX_INVALID", parser: "typescript", structuralValidation: true, diagnostics: diagnostics.slice(0, 3).map((d) => String(ts.flattenDiagnosticMessageText(d.messageText, " ")).slice(0, 160)), transformed: null };
  return { ok: true, code: positions.length ? "AST_IDENTIFIER_RENAMED" : "AST_NO_MATCH_NOOP", transformed: out, replacements: positions.length, skippedPropertyNames, parser: "typescript", parserVersion: ts.version, structuralValidation: true, commentsAndStringsUntouched: true, lexicalFallbackNotUsed: true };
}