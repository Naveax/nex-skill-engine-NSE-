/**
 * TV6-R-1225: shared method library, code and document access M041-M050.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/retrieval.mjs.
 */
export function scope(paths: readonly string[]): string[] {
  return paths.filter((p) => !/(^|[\\/])(dist|node_modules|vendor|build|coverage|\.git)([\\/]|$)|\.min\.(js|css)$/.test(p));
}

export interface SymbolDefinition {
  name: string;
  kind: string;
  file: string;
  start: number;
  end: number;
}

export function symbols(index: readonly SymbolDefinition[], name: string): Array<[string, number, number]> {
  return index.filter((x) => x.name === name && x.kind === "definition").map((x) => [x.file, x.start, x.end]);
}

export function dependents(edges: readonly (readonly [string, string])[], seeds: readonly string[]): string[] {
  const seen = new Set(seeds);
  for (const k of seen) {
    for (const [from, to] of edges) if (to === k) seen.add(from);
  }
  return [...seen];
}

export function mergeRanges(ranges: readonly (readonly [number, number])[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const prev = out.at(-1);
    if (prev && a <= prev[1] + 1) prev[1] = Math.max(b, prev[1]);
    else out.push([a, b]);
  }
  return out;
}

export function rank(lists: readonly (readonly string[])[], k = 60): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    [...new Set(list)].forEach((x, i) => scores.set(x, (scores.get(x) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
}

export interface Hit {
  file: string;
  id: string;
}

export function diverse(hits: readonly Hit[], cap: number): string[] {
  const counts = new Map<string, number>();
  return hits
    .filter((h) => {
      counts.set(h.file, (counts.get(h.file) ?? 0) + 1);
      return (counts.get(h.file) ?? 0) <= cap;
    })
    .map((h) => h.id);
}

export interface LexicalDoc {
  id: string;
  words: readonly string[];
}

export function lexical(docs: readonly LexicalDoc[], terms: readonly string[], n: number): string[] {
  return docs
    .map((x) => [x.id, [...new Set(terms)].filter((t) => x.words.includes(t)).length] as [string, number])
    .filter((x) => x[1])
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map((x) => x[0]);
}

export function indexDelta(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): { upsert: string[]; drop: string[] } {
  return {
    upsert: Object.keys(after).filter((k) => !Object.hasOwn(before, k) || before[k] !== after[k]),
    drop: Object.keys(before).filter((k) => !Object.hasOwn(after, k)),
  };
}

export function page(costs: readonly number[], start: number, budget: number): { end: number; next: number | null; oversize: boolean } | null {
  let i = start;
  if (!Number.isInteger(i) || i < 0 || i > costs.length) return null;
  while (i < costs.length && (costs[i] as number) <= budget) budget -= costs[i++] as number;
  return { end: i, next: i === costs.length ? null : i, oversize: i === start && i < costs.length };
}

export interface OutlineSymbol {
  exported: boolean;
  signature: string;
}

export function outline(symbols: readonly OutlineSymbol[]): string[] {
  return symbols.filter((s) => s.exported).map((s) => s.signature);
}
