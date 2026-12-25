/**
 * TV7-R-1225: CodeGraph evidence port (colbymchenry/codegraph, MIT, commit 7e146f142).
 * Adapted from:
 *   - src/mcp/explore-dedup.ts          -> range algebra, fingerprinted back-references
 *   - src/mcp/explore-session-state.ts  -> ExploreSessionState / served range equivalence
 *   - src/mcp/explore-one-symbol.ts     -> bounded symbol definition selection
 *   - src/graph/traversal.ts            -> bounded GraphTraverser
 *   - src/search/query-paths.ts         -> query path extraction
 *   - starter/codegraph-ranges.mjs, starter/bridge.mjs -> merge/intersect/subtract/dedupe + planRead
 * Changes: portable TypeScript, no index/MCP dependency, caller supplies trusted index + ACL,
 * path/symlink/file-size/node/time limits, dirty/stale/different-worktree never deduped.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";

/** MIT license notice retained in THIRD_PARTY_NOTICES and third_party/v7/. */
export const CODEGRAPH_ATTRIBUTION = "Adapted from colbymchenry/codegraph (MIT, Copyright (c) 2026 Colby Mchenry)";

export interface LineRange {
  start: number;
  end: number;
}

export interface PlanReadMeta {
  project: string;
  session: string;
  generation: string;
  scope: string;
  revision: string;
  file: string;
  digest: string;
  allowReuse?: boolean;
  pinned?: boolean;
}

export interface HeldRead extends PlanReadMeta {
  retained?: boolean;
  recoverable?: boolean;
  lines?: LineRange[];
}

const MAX_HELD_LINES = 256;

function validLineRange(r: unknown): r is LineRange {
  if (!r || typeof r !== "object") return false;
  const x = r as { start?: unknown; end?: unknown };
  return (
    typeof x.start === "number" &&
    typeof x.end === "number" &&
    Number.isSafeInteger(x.start) &&
    Number.isSafeInteger(x.end) &&
    x.start >= 1 &&
    x.end >= x.start &&
    x.end < Number.MAX_SAFE_INTEGER
  );
}

/** Merge valid ranges. Port of explore-dedup.ts `mergeRanges` / starter `mergeRanges`. */
export function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const valid = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start && r.start >= 1)
    .map((r) => ({ start: Math.floor(r.start), end: Math.floor(r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out: LineRange[] = [];
  for (const r of valid) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** The parts of `range` covered by `served`. */
export function intersectRange(range: LineRange, served: readonly LineRange[]): LineRange[] {
  const out: LineRange[] = [];
  for (const s of served) {
    const start = Math.max(range.start, s.start);
    const end = Math.min(range.end, s.end);
    if (end >= start) out.push({ start, end });
  }
  return mergeRanges(out);
}

/** The parts of `range` NOT covered by `cut`. */
export function subtractRange(range: LineRange, cut: readonly LineRange[]): LineRange[] {
  const out: LineRange[] = [];
  let cursor = range.start;
  for (const c of mergeRanges(cut as LineRange[])) {
    if (c.end < cursor) continue;
    if (c.start > range.end) break;
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start - 1, range.end) });
    cursor = Math.max(cursor, c.end + 1);
    if (cursor > range.end) break;
  }
  if (cursor <= range.end) out.push({ start: cursor, end: range.end });
  return out;
}

/** Fraction/total line count covered by served ranges. */
export function rangesCover(range: LineRange, served: readonly LineRange[]): number {
  return intersectRange(range, served).reduce((sum, r) => sum + (r.end - r.start + 1), 0);
}

/**
 * Split one intended span into emitted fragments and covered spans (min 8 covered by default,
 * matching starter/codegraph-ranges.mjs).
 */
export function dedupeRange(
  range: LineRange,
  served: readonly LineRange[],
  minCovered = 8,
): { emit: LineRange[]; covered: LineRange[] } {
  if (!validLineRange(range)) return { emit: [], covered: [] };
  if (served.length === 0 || range.end < range.start) return { emit: [range], covered: [] };
  const normalized = served.filter(validLineRange);
  const covered = intersectRange(range, normalized).filter((r) => r.end - r.start + 1 >= minCovered);
  if (covered.length === 0) return { emit: [range], covered: [] };
  return { emit: subtractRange(range, covered), covered };
}

export function fileFingerprint(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

const PLAN_FIELDS = ["project", "session", "generation", "scope", "revision", "file", "digest"] as const;

/**
 * Port of starter/bridge.mjs `planRead`. A trusted local caller must still validate ACL/path.
 * Reuse is only allowed for an unpinned, reusable, retained, recoverable held range whose
 * project/session/generation/scope/revision/file/digest all match exactly and has <= 256 lines.
 */
export function planRead(now: PlanReadMeta, held: HeldRead | null | undefined, range: LineRange): { emit: LineRange[]; covered: LineRange[] } {
  if (!validLineRange(range)) throw new RangeError("invalid lines");
  const full: { emit: LineRange[]; covered: LineRange[] } = { emit: [{ start: range.start, end: range.end }], covered: [] };
  if (now.pinned !== false || now.allowReuse !== true || held?.retained !== true || held?.recoverable !== true) return full;
  if (!PLAN_FIELDS.every((k) => typeof now[k] === "string" && now[k].trim().length > 0 && now[k] === held[k])) return full;
  if (!Array.isArray(held.lines) || held.lines.length > MAX_HELD_LINES || !Array.from(held.lines).every(validLineRange)) return full;
  return dedupeRange(range, held.lines);
}

export interface ServedFileEntry {
  file: string;
  digest: string;
  revision: number;
  worktreeDigest: string;
  clean: boolean;
  generation: number;
  lines: LineRange[];
  symbols: string[];
  bytesServed: number;
}

interface SessionScopeEntry {
  project: string;
  session: string;
  generation: number;
  files: Map<string, ServedFileEntry>;
  createdAt: number;
}

export interface ServedRangeQuery {
  project: string;
  session: string;
  revision: number;
  worktreeDigest: string;
  clean: boolean;
  file: string;
  digest: string;
}

/**
 * Port of explore-session-state.ts `ExploreSessionState`.
 * One in-memory instance belongs to one session; state is never persisted. File content is
 * represented by digest only, never stored. Old revision, different worktree, dirty content and
 * missing history are never equivalent.
 */
export class ExploreSessionState {
  private readonly scopes = new Map<string, SessionScopeEntry>();
  private readonly sessionId: string;
  private generation = 0;

  constructor(sessionId: string) {
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("ExploreSessionState requires sessionId");
    this.sessionId = sessionId;
  }

  private key(project: string, scope = "default"): string {
    return `${scope}\u0000${project}`;
  }

  private entry(project: string, scope: string, create: boolean): SessionScopeEntry | null {
    const k = this.key(project, scope);
    let found = this.scopes.get(k) ?? null;
    if (!found && create) {
      found = { project, session: this.sessionId, generation: ++this.generation, files: new Map(), createdAt: Date.now() };
      this.scopes.set(k, found);
    }
    return found;
  }

  generationFor(project: string, scope = "default"): number {
    return this.entry(project, scope, false)?.generation ?? 0;
  }

  /** Record that these ranges of a file were actually emitted in this session. */
  recordServed(
    meta: { project: string; scope?: string; revision: number; worktreeDigest: string; clean: boolean },
    file: string,
    digest: string,
    ranges: readonly LineRange[],
    symbols: readonly string[] = [],
    bytesServed = 0,
    scope = meta.scope ?? "default",
  ): void {
    if (!meta.clean || typeof meta.worktreeDigest !== "string" || !meta.worktreeDigest.trim()) return;
    if (!Array.isArray(ranges) || ranges.length === 0) return;
    const entry = this.entry(meta.project, scope, true);
    if (!entry) return;
    const prev = entry.files.get(file);
    const sameVersion = prev && prev.digest === digest && prev.revision === meta.revision && prev.worktreeDigest === meta.worktreeDigest && prev.clean === meta.clean;
    const merged = mergeRanges([...(sameVersion ? prev.lines : []), ...ranges.filter(validLineRange)]);
    // Keep references bounded to 256 ranges by dropping the oldest/lowest ranges deterministically.
    const bounded = merged.slice(-MAX_HELD_LINES);
    entry.files.set(file, {
      file,
      digest,
      revision: meta.revision,
      worktreeDigest: meta.worktreeDigest,
      clean: meta.clean,
      generation: sameVersion && prev ? prev.generation : entry.generation,
      lines: bounded,
      symbols: Array.from(new Set([...(sameVersion && prev ? prev.symbols : []), ...symbols])).slice(0, 64),
      bytesServed: (sameVersion && prev ? prev.bytesServed : 0) + Math.max(0, Math.floor(bytesServed)),
    });
  }

  /** Return held ranges only under exact equivalence; otherwise null with a reason. */
  lookupServed(q: ServedRangeQuery, scope = "default"): { equivalent: boolean; reason: string; entry: ServedFileEntry | null; generation: number } {
    const entry = this.entry(q.project, scope, false);
    const generation = entry?.generation ?? 0;
    if (!entry || !entry.files.has(q.file)) return { equivalent: false, reason: "missing_history", entry: null, generation };
    const held = entry.files.get(q.file) as ServedFileEntry;
    if (entry.session !== q.session) return { equivalent: false, reason: "wrong_session", entry: null, generation };
    if (!q.clean || !held.clean) return { equivalent: false, reason: "dirty_content", entry: null, generation };
    if (held.revision !== q.revision) return { equivalent: false, reason: "stale_revision", entry: null, generation };
    if (held.worktreeDigest !== q.worktreeDigest) return { equivalent: false, reason: "different_worktree", entry: null, generation };
    if (held.digest !== q.digest) return { equivalent: false, reason: "content_changed", entry: null, generation };
    return { equivalent: true, reason: "verified_current", entry: held, generation };
  }

  /** Build a verifiable recall reference for a covered span (no raw content). */
  recallReference(
    meta: { project: string; scope?: string; session: string; revision: number; worktreeDigest: string; clean: boolean },
    file: string,
    digest: string,
    covered: readonly LineRange[],
    symbols: readonly string[],
    scope = meta.scope ?? "default",
  ): RecallReference {
    const look = this.lookupServed({
      project: meta.project,
      session: meta.session,
      revision: meta.revision,
      worktreeDigest: meta.worktreeDigest,
      clean: meta.clean,
      file,
      digest,
    }, scope);
    const spans = mergeRanges(covered as LineRange[]).slice(0, MAX_HELD_LINES);
    const verify = createHash("sha256")
      .update(JSON.stringify({ project: meta.project, session: meta.session, scope, revision: meta.revision, worktreeDigest: meta.worktreeDigest, file, digest, spans, generation: look.generation }))
      .digest("hex");
    return {
      kind: "recall_reference",
      file,
      symbols: Array.from(new Set(symbols)).slice(0, 32),
      spans,
      digest,
      revision: meta.revision,
      worktreeDigest: meta.worktreeDigest,
      project: meta.project,
      session: meta.session,
      scope,
      generation: look.generation,
      verify,
      text: `[already delivered in this conversation and still current: ${file} ${spans.map((s) => `L${s.start}-L${s.end}`).join(", ")}; digest=${digest.slice(0, 12)}; revision=${meta.revision}; verify=${verify.slice(0, 12)}]`,
    };
  }

  clear(): void {
    this.scopes.clear();
  }

  contentFreeSummary(): { sessions: number; files: number; generation: number } {
    let files = 0;
    for (const e of this.scopes.values()) files += e.files.size;
    return { sessions: this.scopes.size, files, generation: this.generation };
  }
}

export interface RecallReference {
  kind: "recall_reference";
  file: string;
  symbols: string[];
  spans: LineRange[];
  digest: string;
  revision: number;
  worktreeDigest: string;
  project: string;
  session: string;
  scope: string;
  generation: number;
  verify: string;
  text: string;
}

export interface TraversalOptions {
  maxNodes?: number;
  maxEdges?: number;
  maxDepth?: number;
  timeoutMs?: number;
  now?: () => number;
}

export interface TraversalResult {
  start: string[];
  visited: string[];
  edges: Array<{ from: string; to: string; kind: string }>;
  truncated: boolean;
  timedOut: boolean;
  nodesVisited: number;
  edgesExamined: number;
}

export interface GraphEdgeLike {
  from: string;
  to: string;
  kind?: string;
}

/**
 * Port of traversal.ts `GraphTraverser`: breadth-first bounded traversal with node/edge/depth/time
 * caps. Caller owns authorization and the index.
 */
export class GraphTraverser {
  private readonly forward = new Map<string, GraphEdgeLike[]>();
  private readonly reverse = new Map<string, GraphEdgeLike[]>();

  constructor(edges: readonly GraphEdgeLike[]) {
    for (const e of edges) {
      if (!e || typeof e.from !== "string" || typeof e.to !== "string" || !e.from || !e.to) continue;
      const copy: GraphEdgeLike = { from: e.from, to: e.to, kind: typeof e.kind === "string" ? e.kind : "edge" };
      const f = this.forward.get(e.from) ?? [];
      f.push(copy);
      this.forward.set(e.from, f);
      const r = this.reverse.get(e.to) ?? [];
      r.push(copy);
      this.reverse.set(e.to, r);
    }
  }

  walk(starts: readonly string[], direction: "forward" | "reverse" = "forward", opts: TraversalOptions = {}): TraversalResult {
    const maxNodes = Math.max(1, Math.min(2000, Math.floor(opts.maxNodes ?? 200)));
    const maxEdges = Math.max(0, Math.min(8000, Math.floor(opts.maxEdges ?? 1000)));
    const maxDepth = Math.max(0, Math.min(16, Math.floor(opts.maxDepth ?? 3)));
    const timeoutMs = Math.max(1, Math.min(60000, Math.floor(opts.timeoutMs ?? 250)));
    const now = opts.now ?? Date.now;
    const startedAt = now();
    const map = direction === "reverse" ? this.reverse : this.forward;
    const visited: string[] = [];
    const seen = new Set<string>();
    const queue: Array<{ node: string; depth: number }> = [];
    for (const s of starts) {
      if (typeof s !== "string" || !s || seen.has(s)) continue;
      if (seen.size >= maxNodes) break;
      seen.add(s);
      visited.push(s);
      queue.push({ node: s, depth: 0 });
    }
    const outEdges: Array<{ from: string; to: string; kind: string }> = [];
    let edgesExamined = 0;
    let truncated = false;
    let timedOut = false;
    let qi = 0;
    while (qi < queue.length) {
      if (now() - startedAt > timeoutMs) {
        timedOut = true;
        break;
      }
      const cur = queue[qi++] as { node: string; depth: number };
      if (cur.depth >= maxDepth) continue;
      const list = map.get(cur.node) ?? [];
      for (const e of list) {
        if (now() - startedAt > timeoutMs) {
          timedOut = true;
          break;
        }
        if (edgesExamined >= maxEdges) {
          truncated = true;
          break;
        }
        edgesExamined += 1;
        const next = direction === "reverse" ? e.from : e.to;
        outEdges.push({ from: e.from, to: e.to, kind: e.kind ?? "edge" });
        if (seen.has(next)) continue;
        if (seen.size >= maxNodes) {
          truncated = true;
          break;
        }
        seen.add(next);
        visited.push(next);
        queue.push({ node: next, depth: cur.depth + 1 });
      }
      if (truncated || timedOut) break;
    }
    return { start: [...starts], visited, edges: outEdges, truncated, timedOut, nodesVisited: visited.length, edgesExamined };
  }
}

/** Port of query-paths.ts `queryMightContainPaths`. */
export function queryMightContainPaths(query: string): boolean {
  return (
    /[/\\]/.test(query) ||
    /\.[A-Za-z][A-Za-z0-9]{0,7}(?=[\s,;:)\]'"`]|$)/.test(query) ||
    /(?:^|[^-\w])[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+(?=[^-\w]|$)/.test(query)
  );
}

export interface QueryPathExtraction {
  strippedQuery: string;
  pinnedFiles: string[];
  unresolvedPathSpans: string[];
  lineAnchors: Array<{ file: string; line: number }>;
  setAsideMatches: string[];
  symbolTokens: string[];
}

/**
 * Bounded port of query-paths.ts `extractQueryPaths`: pins indexed files named by the query and
 * extracts qualified/precise symbol tokens. Never touches the filesystem; missing index entries are
 * reported as unresolved and left to the normal authorized read path.
 */
export function extractQueryPaths(
  query: string,
  indexedPaths: readonly string[],
  opts: { maxPins?: number; maxMatchesPerSpan?: number; symbolFiles?: (symbol: string) => Iterable<string> } = {},
): QueryPathExtraction {
  const maxPins = Math.max(1, Math.min(32, Math.floor(opts.maxPins ?? 8)));
  const maxMatchesPerSpan = Math.max(1, Math.min(8, Math.floor(opts.maxMatchesPerSpan ?? 3)));
  const passthrough: QueryPathExtraction = {
    strippedQuery: query,
    pinnedFiles: [],
    unresolvedPathSpans: [],
    lineAnchors: [],
    setAsideMatches: [],
    symbolTokens: [],
  };
  if (!query.trim() || indexedPaths.length === 0) return passthrough;
  const lowerToOriginal = new Map<string, string>();
  for (const p of indexedPaths) lowerToOriginal.set(p.replace(/\\/g, "/").toLowerCase(), p.replace(/\\/g, "/"));
  const tokens = query.split(/\s+/).filter(Boolean);
  const pinned: string[] = [];
  const pinnedSeen = new Set<string>();
  const unresolved: string[] = [];
  const setAside: string[] = [];
  const anchors: Array<{ file: string; line: number }> = [];
  const symbolTokens: string[] = [];
  const lineRef = /^(.+?):(\d+)$/;
  let consumed = 0;
  for (const rawToken of tokens) {
    if (pinned.length >= maxPins) break;
    const cleaned = rawToken.replace(/^[("'`\[{]+|[)"'`\]},;:.!?]+$/g, "");
    if (!cleaned || cleaned.length > 240) continue;
    const lineMatch = lineRef.exec(cleaned);
    const candidate = (lineMatch ? lineMatch[1] : cleaned).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!candidate) continue;
    const low = candidate.toLowerCase();
    const exact = lowerToOriginal.get(low);
    const suffixMatches: string[] = [];
    if (!exact && queryMightContainPaths(cleaned)) {
      for (const [k, orig] of lowerToOriginal) {
        if (k.endsWith(`/${low}`) || low.endsWith(`/${k}`)) {
          suffixMatches.push(orig);
          if (suffixMatches.length >= maxMatchesPerSpan + 1) break;
        }
      }
    }
    let chosen: string | null = exact ?? null;
    if (!chosen && suffixMatches.length === 1) chosen = suffixMatches[0] as string;
    if (!chosen && suffixMatches.length > 1) {
      // Fall back to indexed symbol affinity when available, otherwise set aside ambiguous matches.
      const syms = [...symbolTokens];
      let preferred: string | null = null;
      if (opts.symbolFiles && syms.length) {
        try {
          for (const sym of syms) {
            for (const f of opts.symbolFiles(sym)) {
              const norm = f.replace(/\\/g, "/");
              if (suffixMatches.includes(norm)) {
                preferred = norm;
                break;
              }
            }
            if (preferred) break;
          }
        } catch {
          preferred = null;
        }
      }
      if (preferred) chosen = preferred;
      for (const m of suffixMatches.slice(0, maxMatchesPerSpan)) if (m !== chosen) setAside.push(m);
      if (!chosen && cleaned.match(/^[A-Za-z_$][\w$]*(?:(?:::|\.)[\w$]+)*$/)) {
        // Could be a symbol, not an unresolved path.
      } else if (!chosen) unresolved.push(cleaned);
    } else if (!chosen && queryMightContainPaths(cleaned) && (cleaned.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(cleaned))) {
      unresolved.push(cleaned);
    }
    if (chosen) {
      if (!pinnedSeen.has(chosen)) {
        pinnedSeen.add(chosen);
        pinned.push(chosen);
      }
      if (lineMatch) anchors.push({ file: chosen, line: Math.max(1, Math.floor(Number(lineMatch[2]))) });
      consumed += 1;
    }
    const symMatch = /^[A-Za-z_$][\w$]*(?:(?:::|\.)[\w$]+)*$/.exec(cleaned);
    if (symMatch && !exact && (/[._$]|::/.test(cleaned) || /[a-z][A-Z]/.test(cleaned) || /^[A-Z]/.test(cleaned))) {
      if (!symbolTokens.includes(cleaned)) symbolTokens.push(cleaned);
    }
  }
  const stripped = consumed > 0 ? query : query;
  return {
    strippedQuery: stripped,
    pinnedFiles: pinned,
    unresolvedPathSpans: Array.from(new Set(unresolved)).slice(0, 8),
    lineAnchors: anchors.slice(0, 16),
    setAsideMatches: Array.from(new Set(setAside)).slice(0, 16),
    symbolTokens: symbolTokens.slice(0, 16),
  };
}

export interface IndexSymbol {
  name: string;
  file: string;
  start: number;
  end: number;
  kind: "definition" | "caller" | "test" | "reference";
  node?: string;
}

export interface EvidenceIndex {
  symbols: IndexSymbol[];
  edges: GraphEdgeLike[];
}

export interface EvidenceLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxNodes: number;
  maxEdges: number;
  maxDepth: number;
  timeoutMs: number;
  maxLinesPerRange: number;
  maxRangesPerFile: number;
  maxBudgetChars: number;
  maxHeldRangesPerFile: number;
}

export const DEFAULT_EVIDENCE_LIMITS: EvidenceLimits = {
  maxFiles: 12,
  maxFileBytes: 262144,
  maxNodes: 200,
  maxEdges: 1000,
  maxDepth: 3,
  timeoutMs: 500,
  maxLinesPerRange: 120,
  maxRangesPerFile: 24,
  maxBudgetChars: 24000,
  maxHeldRangesPerFile: 256,
};

export interface EvidenceCriticalSections {
  diffs?: readonly string[];
  errors?: readonly string[];
  userRequested?: readonly string[];
}

export interface BuildEvidenceInput {
  root: string;
  projectId: string;
  sessionId: string;
  scope?: string;
  revision: number;
  worktreeDigest: string;
  clean: boolean;
  query: string;
  symbol?: string;
  index: EvidenceIndex;
  allowedPaths?: readonly string[];
  deniedPaths?: readonly string[];
  session?: ExploreSessionState;
  limits?: Partial<EvidenceLimits>;
  budgetChars?: number;
  critical?: EvidenceCriticalSections;
  /** Requested path for fallback normal authorized read. */
  requestedPath?: string | null;
  recordServed?: boolean;
  now?: () => number;
}

export interface EvidenceSegment {
  file: string;
  kind: IndexSymbol["kind"];
  symbol: string;
  range: LineRange;
  digest: string;
  text: string;
  truncatedForBudget?: boolean;
}

export interface EvidencePack {
  schema: "tv7.evidencePack.v1";
  ok: boolean;
  code: string;
  mode: "indexed" | "authorized_fallback";
  projectId: string;
  sessionId: string;
  scope: string;
  revision: number;
  worktreeDigest: string;
  clean: boolean;
  symbol: string | null;
  query: string;
  fallback: { kind: "normal_authorized_read"; reason: string; candidates?: string[] } | null;
  segments: EvidenceSegment[];
  backReferences: RecallReference[];
  critical: Array<{ label: string; text: string; bytes: number }>;
  stats: {
    filesRead: number;
    filesSkipped: number;
    nodesVisited: number;
    edgesExamined: number;
    traversalTruncated: boolean;
    timedOut: boolean;
    emittedChars: number;
    dedupedCharsSaved: number;
    estimatedTokens: number;
    budgetChars: number;
    criticalPreserved: boolean;
    skippedForBudget: number;
    dedupeRejectReasons: string[];
    rejectedPaths: string[];
    symlinksRejected: number;
  };
  usageKnown: false;
  contentStoredOnWire: false;
}

interface LoadedFile {
  rel: string;
  real: string;
  content: string;
  digest: string;
  lines: string[];
}

function pathAllowed(rel: string, allowed: readonly string[] | undefined, denied: readonly string[] | undefined): boolean {
  const norm = rel.replace(/\\/g, "/");
  if (norm.includes("\u0000")) return false;
  if (norm.split("/").some((p) => p === ".." || p === ".git" || p === "node_modules")) return false;
  if (/(^|\/)(\.env|credentials|secrets?|id_rsa|id_ed25519)(\.|$)/i.test(norm)) return false;
  if (/\.(pem|key|p12|pfx)$/i.test(norm)) return false;
  if (denied?.some((d) => norm === d || norm.startsWith(`${d.replace(/\\/g, "/").replace(/\/$/, "")}/`))) return false;
  if (allowed && allowed.length > 0) {
    return allowed.some((a) => {
      const an = a.replace(/\\/g, "/").replace(/\/$/, "");
      return norm === an || norm.startsWith(`${an}/`);
    });
  }
  return true;
}

function loadAuthorizedFile(root: string, relInput: string, limits: EvidenceLimits, allowed?: readonly string[], denied?: readonly string[]): { ok: true; file: LoadedFile } | { ok: false; reason: "path_rejected" | "symlink_rejected" | "too_large" | "missing" | "outside_root" } {
  const rel = relInput.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rel || isAbsolute(relInput) || !pathAllowed(rel, allowed, denied)) return { ok: false, reason: "path_rejected" };
  const norm = normalize(rel);
  if (norm.startsWith("..") || isAbsolute(norm)) return { ok: false, reason: "path_rejected" };
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(root);
    const target = resolve(realRoot, norm);
    const relCheck = relative(realRoot, target);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) return { ok: false, reason: "outside_root" };
    // Reject symlink at the file itself; intermediate symlink escapes are caught by realpath containment.
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" };
    realTarget = realpathSync(target);
    const relReal = relative(realRoot, realTarget);
    if (relReal.startsWith("..") || isAbsolute(relReal)) return { ok: false, reason: "outside_root" };
    const stReal = lstatSync(realTarget);
    if (!stReal.isFile() || stReal.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" };
    if (stReal.size > limits.maxFileBytes) return { ok: false, reason: "too_large" };
  } catch {
    return { ok: false, reason: "missing" };
  }
  let content: string;
  try {
    const buf = readFileSync(realTarget);
    if (buf.byteLength > limits.maxFileBytes) return { ok: false, reason: "too_large" };
    content = buf.toString("utf8");
  } catch {
    return { ok: false, reason: "missing" };
  }
  return { ok: true, file: { rel, real: realTarget, content, digest: fileFingerprint(content), lines: content.split(/\r?\n/) } };
}

function sliceRange(file: LoadedFile, range: LineRange): { text: string; range: LineRange } {
  const start = Math.max(1, Math.min(range.start, file.lines.length));
  const end = Math.max(start, Math.min(range.end, file.lines.length));
  return { text: file.lines.slice(start - 1, end).join("\n"), range: { start, end } };
}

/** Length of a line range without allocating/joining the text (used for dedupe byte accounting). */
function rangeCharLength(file: LoadedFile, range: LineRange): number {
  const start = Math.max(1, Math.min(range.start, file.lines.length));
  const end = Math.max(start, Math.min(range.end, file.lines.length));
  let len = 0;
  for (let i = start - 1; i < end; i++) len += (file.lines[i] as string).length + (i > start - 1 ? 1 : 0);
  return len;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function nodeIdFor(sym: IndexSymbol): string {
  return sym.node ?? `${sym.file}:${sym.name}`;
}

/**
 * Build the smallest verified evidence pack: symbol -> definition -> callers -> related tests ->
 * minimal source ranges. Ranges already held in the same conversation/session/revision/worktree/
 * clean tree/digest are replaced by a verifiable recall reference; any mismatch re-emits full text.
 * Ambiguous or missing index entries fall back to the normal authorized read path.
 */
export function buildEvidencePack(input: BuildEvidenceInput): EvidencePack {
  const limits: EvidenceLimits = { ...DEFAULT_EVIDENCE_LIMITS, ...(input.limits ?? {}) };
  const now = input.now ?? Date.now;
  const started = now();
  const budgetChars = Math.max(0, Math.min(limits.maxBudgetChars, Math.floor(input.budgetChars ?? limits.maxBudgetChars)));
  const scope = input.scope ?? "default";
  const stats: EvidencePack["stats"] = {
    filesRead: 0,
    filesSkipped: 0,
    nodesVisited: 0,
    edgesExamined: 0,
    traversalTruncated: false,
    timedOut: false,
    emittedChars: 0,
    dedupedCharsSaved: 0,
    estimatedTokens: 0,
    budgetChars,
    criticalPreserved: false,
    skippedForBudget: 0,
    dedupeRejectReasons: [],
    rejectedPaths: [],
    symlinksRejected: 0,
  };
  const criticalList: EvidencePack["critical"] = [];
  const critical = input.critical ?? {};
  for (const d of critical.diffs ?? []) criticalList.push({ label: "diff", text: String(d), bytes: Buffer.byteLength(String(d), "utf8") });
  for (const e of critical.errors ?? []) criticalList.push({ label: "error", text: String(e), bytes: Buffer.byteLength(String(e), "utf8") });
  for (const u of critical.userRequested ?? []) criticalList.push({ label: "user_requested", text: String(u), bytes: Buffer.byteLength(String(u), "utf8") });
  stats.criticalPreserved = criticalList.length > 0;

  const base = {
    schema: "tv7.evidencePack.v1" as const,
    projectId: input.projectId,
    sessionId: input.sessionId,
    scope,
    revision: input.revision,
    worktreeDigest: input.worktreeDigest,
    clean: input.clean,
    query: input.query,
    critical: criticalList,
    usageKnown: false as const,
    contentStoredOnWire: false as const,
  };

  const indexedPaths = Array.from(new Set(input.index.symbols.map((s) => s.file)));
  const extraction = extractQueryPaths(input.query ?? "", indexedPaths, {
    symbolFiles: (sym) => input.index.symbols.filter((s) => s.name === sym).map((s) => s.file),
  });
  const symbolName = typeof input.symbol === "string" && input.symbol.trim()
    ? input.symbol.trim()
    : extraction.symbolTokens[0] ?? null;

  const fallback = (reason: string, candidates?: string[]): EvidencePack => {
    const segments: EvidenceSegment[] = [];
    const filesRead = new Set<string>();
    // Only an explicitly requested authorized path is read in fallback; candidates are never auto-guessed.
    const candidateFiles = new Set<string>();
    if (input.requestedPath) candidateFiles.add(input.requestedPath.replace(/\\/g, "/"));
    for (const rel of candidateFiles) {
      if (segments.length >= limits.maxRangesPerFile || filesRead.size >= Math.min(1, limits.maxFiles)) break;
      if (now() - started > limits.timeoutMs) {
        stats.timedOut = true;
        break;
      }
      const loaded = loadAuthorizedFile(input.root, rel, limits, input.allowedPaths, input.deniedPaths);
      if (!loaded.ok) {
        stats.filesSkipped += 1;
        if (loaded.reason === "symlink_rejected") stats.symlinksRejected += 1;
        if (loaded.reason === "path_rejected" || loaded.reason === "outside_root") stats.rejectedPaths.push(rel.slice(0, 120));
        continue;
      }
      const file = loaded.file;
      filesRead.add(file.rel);
      const fullRange = { start: 1, end: Math.min(file.lines.length, limits.maxLinesPerRange) };
      const text = sliceRange(file, fullRange);
      segments.push({ file: file.rel, kind: "reference", symbol: symbolName ?? "", range: text.range, digest: file.digest, text: text.text });
      if (input.session && input.recordServed !== false && input.clean) {
        input.session.recordServed({ project: input.projectId, scope, revision: input.revision, worktreeDigest: input.worktreeDigest, clean: input.clean }, file.rel, file.digest, [text.range], symbolName ? [symbolName] : [], text.text.length, scope);
      }
    }
    stats.filesRead = filesRead.size;
    stats.emittedChars = segments.reduce((s, x) => s + x.text.length, 0);
    stats.estimatedTokens = estimateTokens(segments.map((s) => s.text).join("\n"));
    return {
      ...base,
      ok: true,
      code: input.clean ? "AUTHORIZED_FALLBACK_READ" : "AUTHORIZED_FALLBACK_READ_DIRTY_FULL_TEXT",
      mode: "authorized_fallback",
      symbol: symbolName,
      fallback: { kind: "normal_authorized_read", reason, ...(candidates && candidates.length ? { candidates: candidates.slice(0, 8) } : {}) },
      segments,
      backReferences: [],
      stats,
    };
  };

  if (!input.clean || !input.worktreeDigest || !Number.isInteger(input.revision)) {
    if (!input.clean) stats.dedupeRejectReasons.push("dirty_content");
    return fallback("untrusted_revision_or_dirty_worktree");
  }
  if (!symbolName) return fallback("missing_symbol");
  const defs = input.index.symbols.filter((s) => s.name === symbolName && s.kind === "definition");
  const defFiles = Array.from(new Set(defs.map((d) => d.file)));
  if (defs.length === 0) {
    if (extraction.pinnedFiles.length > 0) return fallback("symbol_not_in_index", extraction.pinnedFiles);
    return fallback("symbol_not_in_index");
  }
  if (defFiles.length > 1) return fallback("ambiguous_symbol", [...defFiles, ...extraction.pinnedFiles]);

  const traverser = new GraphTraverser(input.index.edges);
  const defNodes = defs.map(nodeIdFor);
  // Edges point dependent -> dependency (caller -> callee, test -> covered), so callers/tests are reached in reverse.
  const forwardWalk = traverser.walk(defNodes, "reverse", {
    maxNodes: limits.maxNodes,
    maxEdges: limits.maxEdges,
    maxDepth: limits.maxDepth,
    timeoutMs: limits.timeoutMs,
    now,
  });
  stats.nodesVisited += forwardWalk.nodesVisited;
  stats.edgesExamined += forwardWalk.edgesExamined;
  stats.traversalTruncated = stats.traversalTruncated || forwardWalk.truncated;
  stats.timedOut = stats.timedOut || forwardWalk.timedOut;
  if (now() - started > limits.timeoutMs) stats.timedOut = true;

  // Minimal ranges: definition ranges first, then direct/test callers, then related tests.
  const chosen: IndexSymbol[] = [];
  const byNode = new Map<string, IndexSymbol>();
  for (const s of input.index.symbols) byNode.set(nodeIdFor(s), s);
  for (const d of defs) chosen.push({ ...d, kind: "definition" });
  const testFiles = new Set<string>();
  const visitedSet = new Set(forwardWalk.visited);
  for (const node of forwardWalk.visited) {
    if (defNodes.includes(node)) continue;
    const sym = byNode.get(node);
    if (sym) {
      const kind: IndexSymbol["kind"] = sym.kind === "test" || /(^|[\\/_.-])test(s)?([\\/_.-]|$)/i.test(sym.file) ? "test" : "caller";
      if (kind === "test") testFiles.add(sym.file);
      chosen.push({ ...sym, kind });
    } else {
      const filePart = node.includes(":") ? node.split(":")[0] ?? "" : "";
      if (filePart && /(^|[\\/_.-])test(s)?([\\/_.-]|$)/i.test(filePart)) testFiles.add(filePart);
    }
  }
  // Related tests explicitly indexed for this symbol/file.
  for (const sym of input.index.symbols) {
    if (sym.kind === "test" && (sym.name === symbolName || testFiles.has(sym.file))) {
      if (!chosen.some((c) => c.file === sym.file && c.name === sym.name && c.start === sym.start)) chosen.push({ ...sym, kind: "test" });
      testFiles.add(sym.file);
    }
  }
  // Add edges' test targets directly for callers.
  for (const e of forwardWalk.edges) {
    if (e.kind !== "tests" && e.kind !== "test") continue;
    const sym = byNode.get(e.to);
    if (sym && !chosen.some((c) => c.file === sym.file && c.name === sym.name && c.start === sym.start)) chosen.push({ ...sym, kind: "test" });
  }

  const segments: EvidenceSegment[] = [];
  const backReferences: RecallReference[] = [];
  const fileCache = new Map<string, LoadedFile | null>();
  const rangesByFile = new Map<string, number>();
  let usedChars = criticalList.reduce((s, c) => s + c.text.length, 0);
  const ordered = chosen
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const rank = (k: IndexSymbol["kind"]) => (k === "definition" ? 0 : k === "caller" ? 1 : k === "test" ? 2 : 3);
      return rank(a.s.kind) - rank(b.s.kind) || a.i - b.i;
    })
    .map((x) => x.s);

  for (const sym of ordered) {
    if (now() - started > limits.timeoutMs) {
      stats.timedOut = true;
      break;
    }
    const rangeCount = rangesByFile.get(sym.file) ?? 0;
    if (rangeCount >= limits.maxRangesPerFile) continue;
    const rawRange: LineRange = {
      start: Math.max(1, Math.floor(sym.start)),
      end: Math.max(Math.floor(sym.start), Math.floor(sym.end)),
    };
    if (rawRange.end - rawRange.start + 1 > limits.maxLinesPerRange) rawRange.end = rawRange.start + limits.maxLinesPerRange - 1;
    let loaded = fileCache.get(sym.file);
    if (loaded === undefined) {
      const r = loadAuthorizedFile(input.root, sym.file, limits, input.allowedPaths, input.deniedPaths);
      if (!r.ok) {
        stats.filesSkipped += 1;
        if (r.reason === "symlink_rejected") stats.symlinksRejected += 1;
        if (r.reason === "path_rejected" || r.reason === "outside_root") stats.rejectedPaths.push(sym.file.slice(0, 120));
        loaded = null;
      } else {
        loaded = r.file;
      }
      fileCache.set(sym.file, loaded);
    }
    if (!loaded) continue;
    const file = loaded;
    let emitRanges: LineRange[] = [rawRange];
    let coveredSpans: LineRange[] = [];
    if (input.session) {
      const look = input.session.lookupServed({
        project: input.projectId,
        session: input.sessionId,
        revision: input.revision,
        worktreeDigest: input.worktreeDigest,
        clean: input.clean,
        file: sym.file,
        digest: file.digest,
      }, scope);
      if (look.equivalent && look.entry) {
        const plan = planRead(
          {
            project: input.projectId,
            session: input.sessionId,
            generation: String(look.generation),
            scope,
            revision: String(input.revision),
            file: sym.file,
            digest: file.digest,
            allowReuse: true,
            pinned: false,
          },
          {
            project: input.projectId,
            session: input.sessionId,
            generation: String(look.generation),
            scope,
            revision: String(input.revision),
            file: sym.file,
            digest: file.digest,
            allowReuse: true,
            pinned: false,
            retained: true,
            recoverable: true,
            lines: look.entry.lines,
          },
          rawRange,
        );
        emitRanges = plan.emit.filter(validLineRange);
        coveredSpans = plan.covered.filter(validLineRange);
        if (coveredSpans.length > 0) {
          const ref = input.session.recallReference(
            { project: input.projectId, scope, session: input.sessionId, revision: input.revision, worktreeDigest: input.worktreeDigest, clean: input.clean },
            sym.file,
            file.digest,
            coveredSpans,
            [sym.name],
            scope,
          );
          backReferences.push(ref);
          const originalChars = rangeCharLength(file, rawRange);
          const remainingChars = emitRanges.reduce((s, r) => s + rangeCharLength(file, r), 0);
          stats.dedupedCharsSaved += Math.max(0, originalChars - remainingChars);
        }
      } else {
        const why = look.reason;
        if (!stats.dedupeRejectReasons.includes(why)) stats.dedupeRejectReasons.push(why);
      }
    }
    for (const r of emitRanges.slice(0, limits.maxRangesPerFile - rangeCount)) {
      const slice = sliceRange(file, r);
      if (usedChars + slice.text.length > budgetChars) {
        stats.skippedForBudget += 1;
        continue;
      }
      usedChars += slice.text.length;
      segments.push({ file: sym.file, kind: sym.kind, symbol: sym.name, range: slice.range, digest: file.digest, text: slice.text });
      rangesByFile.set(sym.file, (rangesByFile.get(sym.file) ?? 0) + 1);
      if (input.session && input.recordServed !== false) {
        input.session.recordServed({ project: input.projectId, scope, revision: input.revision, worktreeDigest: input.worktreeDigest, clean: input.clean }, sym.file, file.digest, [slice.range], [sym.name], slice.text.length, scope);
      }
    }
    if ((rangesByFile.get(sym.file) ?? 0) >= limits.maxRangesPerFile) continue;
  }
  stats.filesRead = Array.from(fileCache.values()).filter((x): x is LoadedFile => x !== null).length;
  stats.emittedChars = segments.reduce((s, x) => s + x.text.length, 0);
  stats.estimatedTokens = estimateTokens(segments.map((s) => s.text).join("\n"));
  const ok = segments.length > 0 || backReferences.length > 0 || criticalList.length > 0;
  return {
    ...base,
    ok,
    code: stats.timedOut ? "EVIDENCE_PACK_PARTIAL_TIMEOUT" : ok ? "EVIDENCE_PACK_READY" : "EVIDENCE_PACK_EMPTY",
    mode: "indexed",
    symbol: symbolName,
    fallback: null,
    segments,
    backReferences,
    stats,
  };
}
