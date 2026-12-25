/**
 * TV6-R-1225: shared method library, tool output and PC use M051-M060.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/tools.mjs.
 */
export interface CollapsedLine {
  line: string;
  n: number;
}

export function collapse(lines: readonly string[]): CollapsedLine[] {
  const out: CollapsedLine[] = [];
  for (const line of lines) {
    if (out.at(-1)?.line === line && out.length) (out.at(-1) as CollapsedLine).n++;
    else out.push({ line, n: 1 });
  }
  return out;
}

export interface DiagnosticRow {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
}

export function diagnostics<T extends DiagnosticRow>(rows: readonly T[]): T[] {
  return [...new Map(rows.map((r) => [JSON.stringify([r.file, r.line, r.column, r.code, r.message]), r])).values()];
}

export interface TestRow {
  ok?: boolean;
  id?: string;
}

export function testDigest<T extends TestRow>(rows: readonly T[]): { pass: number; other: T[] } {
  return { pass: rows.filter((x) => x.ok === true).length, other: rows.filter((x) => x.ok !== true) };
}

export function project(obj: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]));
}

export function chunk<T>(a: readonly T[], k: number): { head: T[]; tail: T[]; hidden: number } {
  return { head: a.slice(0, k), tail: a.slice(Math.max(k, a.length - k)), hidden: Math.max(0, a.length - 2 * k) };
}

export interface DomNode {
  id: string;
  tab: string;
  rev: number | string;
  role: string;
  label: string;
  visible: boolean;
}

export function dom(nodes: readonly DomNode[], tab: string, rev: number | string, role: string, label: string): string | null {
  const a = nodes.filter((x) => x.tab === tab && x.rev === rev && x.role === role && x.label === label && x.visible === true);
  return a.length === 1 ? a[0].id : null;
}

export type Rect = readonly [number, number, number, number];

export function rect(r: readonly Rect[]): [number, number, number, number] | null {
  return r.length
    ? [
        Math.min(...r.map((x) => x[0])),
        Math.min(...r.map((x) => x[1])),
        Math.max(...r.map((x) => x[2])),
        Math.max(...r.map((x) => x[3])),
      ]
    : null;
}

export function watch(prev: unknown, next: unknown, now: number, deadline: number): "timeout" | "wait" | "inspect" {
  return now >= deadline ? "timeout" : prev && prev === next ? "wait" : "inspect";
}

export function stable(events: readonly number[], now: number, quiet: number): boolean {
  return events.length > 0 && now - Math.max(...events) >= quiet;
}

export interface ToolUsageItem {
  id: string;
  readOnly: boolean;
  verified: boolean;
}

export function toolPlan(items: readonly ToolUsageItem[], min: number): string[] {
  const n = new Map<string, number>();
  for (const x of items) if (x.readOnly && x.verified) n.set(x.id, (n.get(x.id) ?? 0) + 1);
  return [...n].filter((x) => x[1] >= min).map((x) => x[0]);
}
