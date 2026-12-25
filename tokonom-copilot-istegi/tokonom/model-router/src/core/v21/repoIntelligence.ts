/**
 * V21 WP901: graph-ranked repository context extension (clean-room implementation inspired by
 * Aider repo-map graph ranking; no Aider/tree-sitter code copied or new parser dependency).
 * Reuses existing V6 contextEngine index/context pack; deterministic PageRank-style weighting over
 * relative import edges. Does not replace the default contextEngine path.
 */
import type { RepoIndex, RepoFileIndex, ContextItem } from "../contextEngine.ts";
import { buildContextPack } from "../contextEngine.ts";

const IMPORT_PATTERNS = [
  /from\s+["'](\.[^"']+)["']/g,
  /import\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
  /require\(\s*["'](\.[^"']+)["']\s*\)/g,
  /import\s+["'](\.[^"']+)["']/g,
];

function normalizeRel(p: string): string { return p.replace(/\\/g, "/").replace(/^\.\/+/, ""); }
function resolveImport(fromRel: string, spec: string, known: Set<string>): string | null {
  const baseParts = normalizeRel(fromRel).split("/"); baseParts.pop();
  const specParts = normalizeRel(spec).split("/");
  for (const p of specParts) { if (p === "." || p === "") continue; if (p === "..") baseParts.pop(); else baseParts.push(p); }
  const base = baseParts.join("/");
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`];
  for (const c of candidates) if (known.has(c)) return c;
  return null;
}

export interface RepoImportGraph { nodes: string[]; edges: Array<{ from: string; to: string }>; outDegree: Record<string, number> }
export function buildRepoImportGraph(index: RepoIndex, filesContent: Record<string, string>): RepoImportGraph {
  const known = new Set(index.files.map((f) => normalizeRel(f.rel)));
  const edges: Array<{ from: string; to: string }> = []; const seen = new Set<string>();
  for (const [relRaw, content] of Object.entries(filesContent)) {
    const rel = normalizeRel(relRaw); if (!known.has(rel)) continue;
    for (const re of IMPORT_PATTERNS) { re.lastIndex = 0; let m: RegExpExecArray | null; while ((m = re.exec(content))) { const to = resolveImport(rel, m[1]!, known); if (to && to !== rel && !seen.has(`${rel}->${to}`)) { seen.add(`${rel}->${to}`); edges.push({ from: rel, to }); } } }
  }
  const outDegree: Record<string, number> = {}; for (const n of known) outDegree[n] = 0; for (const e of edges) outDegree[e.from] = (outDegree[e.from] ?? 0) + 1;
  return { nodes: Array.from(known).sort(), edges, outDegree };
}

export interface RankedFile { rel: string; rank: number; normalizedRank: number; inDegree: number }
export function rankRepositoryFiles(graph: RepoImportGraph, opts: { damping?: number; iterations?: number } = {}): RankedFile[] {
  const nodes = graph.nodes; const n = nodes.length; if (n === 0) return [];
  const damping = Math.min(0.99, Math.max(0, opts.damping ?? 0.85)); const iterations = Math.max(1, Math.min(100, opts.iterations ?? 24));
  const incoming = new Map<string, string[]>(); for (const node of nodes) incoming.set(node, []); for (const e of graph.edges) incoming.get(e.to)?.push(e.from);
  let rank = new Map<string, number>(nodes.map((x) => [x, 1 / n]));
  for (let it = 0; it < iterations; it++) {
    const next = new Map<string, number>(); let dangling = 0;
    for (const node of nodes) { const r = rank.get(node)!; if ((graph.outDegree[node] ?? 0) === 0) dangling += r; }
    for (const node of nodes) {
      let sum = 0; for (const src of incoming.get(node) ?? []) { const od = graph.outDegree[src] ?? 0; if (od > 0) sum += (rank.get(src) ?? 0) / od; }
      next.set(node, (1 - damping) / n + damping * sum + damping * (dangling / n));
    }
    rank = next;
  }
  const max = Math.max(...Array.from(rank.values()), 1e-12); const inDeg = new Map<string, number>(); for (const node of nodes) inDeg.set(node, incoming.get(node)?.length ?? 0);
  return nodes.map((rel) => ({ rel, rank: Number((rank.get(rel) ?? 0).toFixed(8)), normalizedRank: Number(((rank.get(rel) ?? 0) / max).toFixed(6)), inDegree: inDeg.get(rel) ?? 0 })).sort((a, b) => b.rank - a.rank || a.rel.localeCompare(b.rel));
}

export interface GraphRankedSelection { items: Array<ContextItem & { baselineOrder: number; graphRank: number; combinedScore: number }>; graphStats: { nodes: number; edges: number }; baselineTop: string[]; graphTop: string[]; droppedByBudget: number; note: string }
/**
 * Optional graph-reranked selection built on existing buildContextPack candidates + import graph.
 * Baseline relevance (0.7) + graph rank (0.3) weighted; not wired as default (no real task quality claim).
 */
export function selectGraphRankedContext(index: RepoIndex, filesContent: Record<string, string>, opts: { budgetTokens?: number; query?: string; candidates?: number; graphWeight?: number } = {}): GraphRankedSelection {
  const budget = Math.max(64, opts.budgetTokens ?? 8000); const candidatesLimit = Math.max(10, Math.min(400, opts.candidates ?? 120));
  const pool = buildContextPack(index, { budgetTokens: 10_000_000, query: opts.query ?? "" });
  const candidates = pool.items.slice(0, candidatesLimit);
  const graph = buildRepoImportGraph(index, filesContent); const ranked = rankRepositoryFiles(graph); const rankMap = new Map(ranked.map((r) => [r.rel, r]));
  const gw = Math.max(0, Math.min(1, opts.graphWeight ?? 0.3)); const denom = Math.max(1, candidates.length - 1);
  const scored = candidates.map((item, i) => {
    const baselineRelevance = 1 - i / denom; const g = rankMap.get(normalizeRel(item.rel))?.normalizedRank ?? 0; const combinedScore = Number(((1 - gw) * baselineRelevance + gw * g).toFixed(6));
    return { ...item, baselineOrder: i, graphRank: g, combinedScore };
  }).sort((a, b) => b.combinedScore - a.combinedScore || a.baselineOrder - b.baselineOrder);
  const selected: typeof scored = []; let used = 0;
  for (const item of scored) { if (used + item.estimatedTokens > budget) continue; selected.push(item); used += item.estimatedTokens; }
  return { items: selected, graphStats: { nodes: graph.nodes.length, edges: graph.edges.length }, baselineTop: candidates.slice(0, 10).map((c) => c.rel), graphTop: ranked.slice(0, 10).map((r) => r.rel), droppedByBudget: scored.length - selected.length, note: "optional graph-rerank extension; existing contextEngine default unchanged; real task success not benchmarked" };
}

export function filesForGraphFromIndex(index: RepoIndex, readFile: (rel: string) => string | null): Record<string, string> {
  const out: Record<string, string> = {}; for (const f of index.files as RepoFileIndex[]) { const content = readFile(f.rel); if (content !== null && content.length <= 300000) out[normalizeRel(f.rel)] = content; } return out;
}
