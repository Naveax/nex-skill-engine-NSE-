/**
 * TV7-R-1225: Codebase Memory MCP test-impact port (DeusData/codebase-memory-mcp, MIT, commit from UPSTREAM.json).
 * Adapted from:
 *   - src/mcp/test_impact_engine_reach.c -> bounded reverse/forward reachability (te_walk/te_reached_names)
 *   - src/mcp/test_impact_policy.c       -> run-all/config/schema/dynamic/uncertainty policy widening
 *   - src/mcp/test_impact_classify.c     -> path/change classification hints
 *   - src/mcp/test_impact_select.c       -> deduplicated selection ordering + run-all predicate
 * Changes: portable TypeScript graph/policy model; no C engine/DB; acceptance tests are always kept;
 * selection misses are measured against the complete run instead of trusting the subset.
 */
export const CODEBASE_MEMORY_ATTRIBUTION = "Adapted from DeusData/codebase-memory-mcp (MIT, Copyright (c) 2025 DeusData)";

export type ImpactSymbolKind = "source" | "test" | "config" | "schema" | "index" | "doc";
export type ImpactEdgeKind = "calls" | "imports" | "references" | "tests" | "dynamic" | "config" | "schema" | "dependency";

export interface ImpactSymbol {
  id: string;
  name: string;
  file: string;
  kind: ImpactSymbolKind;
  /** Acceptance test that must always be part of the selected run. */
  acceptance?: boolean;
}

export interface ImpactEdge {
  /** Dependent node first: e.g. caller -> callee, test -> covered symbol/file. */
  from: string;
  to: string;
  kind: ImpactEdgeKind;
}

export interface ImpactGraph {
  symbols: ImpactSymbol[];
  edges: ImpactEdge[];
}

export type ChangeKind = "source" | "test" | "config" | "schema" | "index" | "docs" | "delete" | "move" | "dynamic" | "unknown";

export interface ChangedSet {
  changedSymbols?: readonly string[];
  changedFiles?: readonly string[];
  deletedFiles?: readonly string[];
  deletedSymbols?: readonly string[];
  moved?: ReadonlyArray<{ from: string; to: string }>;
  /** Host-declared uncertainty categories: dynamic dependency, schema, config, index, etc. */
  uncertainty?: readonly string[];
  changeKinds?: readonly ChangeKind[];
}

export interface TestSelectionPolicy {
  /** Rule matcher for files that force a complete run (mirrors builtin config/schema rules). */
  runAllPathPatterns?: readonly RegExp[];
  maxReachNodes?: number;
  maxReachEdges?: number;
  /** Always include acceptance tests even before widening. */
  keepAcceptanceTests?: boolean;
}

export interface TestSelectionResult {
  schema: "tv7.testImpact.v1";
  ok: boolean;
  code: string;
  widened: boolean;
  widenReasons: string[];
  selectedTests: string[];
  orderedTests: string[];
  affectedTests: string[];
  acceptanceTests: string[];
  affectedSymbols: string[];
  reach: { nodesVisited: number; edgesExamined: number; truncated: boolean };
  policy: { changeKinds: ChangeKind[]; runAllRule: string | null };
  skippedTests: number;
}

export interface TestRunRecord {
  id: string;
  ok: boolean;
  status?: "passed" | "failed" | "skipped" | "error";
}

export interface SelectionMissReport {
  schema: "tv7.testSelectionMiss.v1";
  selectedCount: number;
  fullCount: number;
  selectedFailures: number;
  fullFailures: number;
  missedFailures: number;
  missedFailedIds: string[];
  acceptanceTotal: number;
  acceptanceMissing: string[];
  acceptanceComplete: boolean;
  safe: boolean;
  code: "NO_MISS" | "SELECTION_MISS" | "ACCEPTANCE_MISSING";
}

const DEFAULT_RUN_ALL_PATTERNS: readonly RegExp[] = [
  /^\.codebase-memory\.json$/i,
  /(^|\/)(package\.json|package-lock\.json|tsconfig[^/]*\.json|pnpm-lock\.yaml|yarn\.lock)$/i,
  /(^|\/)[^/]*\.config\.[cm]?[jt]s$/i,
  /(^|\/)(schema|schemas|migrations?)(\/|\.)/i,
  /\.sql$/i,
];

function classifyPath(file: string): ChangeKind {
  const f = file.replace(/\\/g, "/");
  if (/(^|\/)(\.codebase-memory\.json|index(es)?)(\/|\.|$)/i.test(f)) return "index";
  if (/(^|\/)(schema|schemas|migrations?)(\/|\.)/i.test(f) || /\.sql$/i.test(f)) return "schema";
  if (/(^|\/)(package\.json|tsconfig[^/]*\.json|[^/]*\.config\.[cm]?[jt]s|[^/]*\.ya?ml)$/i.test(f)) return "config";
  if (/(^|\/)tests?(\/|\.)|\.(test|spec)\.[cm]?[jt]sx?$/i.test(f)) return "test";
  if (/\.(md|mdx|txt|rst)$/i.test(f)) return "docs";
  return "source";
}

/** Port of test_impact_classify.c hints: classify changed paths into policy categories. */
export function classifyChanges(changes: ChangedSet): ChangeKind[] {
  const kinds = new Set<ChangeKind>();
  for (const f of changes.changedFiles ?? []) kinds.add(classifyPath(f));
  for (const f of changes.deletedFiles ?? []) {
    kinds.add("delete");
    kinds.add(classifyPath(f));
  }
  for (const s of changes.deletedSymbols ?? []) if (s) kinds.add("delete");
  for (const m of changes.moved ?? []) {
    if (m && (m.from || m.to)) {
      kinds.add("move");
      if (m.from) kinds.add(classifyPath(m.from));
      if (m.to) kinds.add(classifyPath(m.to));
    }
  }
  for (const u of changes.uncertainty ?? []) {
    const lower = String(u).toLowerCase();
    if (lower.includes("dynamic")) kinds.add("dynamic");
    else if (lower.includes("schema")) kinds.add("schema");
    else if (lower.includes("config")) kinds.add("config");
    else if (lower.includes("index")) kinds.add("index");
    else if (lower.includes("delete")) kinds.add("delete");
    else if (lower.includes("move")) kinds.add("move");
    else kinds.add("unknown");
  }
  for (const k of changes.changeKinds ?? []) kinds.add(k);
  const hasSymbolOnly = (changes.changedSymbols?.length ?? 0) > 0 && (changes.changedFiles?.length ?? 0) === 0 && (changes.deletedFiles?.length ?? 0) === 0 && (changes.deletedSymbols?.length ?? 0) === 0 && (changes.moved?.length ?? 0) === 0 && (changes.uncertainty?.length ?? 0) === 0 && (changes.changeKinds?.length ?? 0) === 0;
  if (kinds.size === 0 && !hasSymbolOnly) kinds.add("unknown");
  return Array.from(kinds);
}

/**
 * Port of test_impact_engine_reach.c: from changed symbols/files walk reverse dependency edges to
 * find affected tests. Bounded by max nodes/edges; truncation widens the run.
 */
export function computeImpactReach(
  graph: ImpactGraph,
  changed: ChangedSet,
  policy: TestSelectionPolicy = {},
): { affectedSymbols: string[]; affectedTests: string[]; nodesVisited: number; edgesExamined: number; truncated: boolean; seeds: string[] } {
  const maxNodes = Math.max(1, Math.min(5000, Math.floor(policy.maxReachNodes ?? 500)));
  const maxEdges = Math.max(0, Math.min(20000, Math.floor(policy.maxReachEdges ?? 4000)));
  const symbols = new Map(graph.symbols.map((s) => [s.id, s]));
  const reverse = new Map<string, ImpactEdge[]>();
  for (const e of graph.edges) {
    const list = reverse.get(e.to) ?? [];
    list.push(e);
    reverse.set(e.to, list);
  }
  const seeds = new Set<string>();
  for (const s of changed.changedSymbols ?? []) if (s) seeds.add(s);
  for (const f of changed.changedFiles ?? []) {
    if (f) seeds.add(f);
    for (const sym of graph.symbols) if (sym.file === f) seeds.add(sym.id);
  }
  for (const f of [...(changed.deletedFiles ?? []), ...(changed.moved?.map((m) => m.from) ?? [])]) if (f) seeds.add(f);
  for (const s of changed.deletedSymbols ?? []) if (s) seeds.add(s);
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const s of seeds) {
    if (seen.size >= maxNodes) break;
    seen.add(s);
    queue.push(s);
  }
  let edgesExamined = 0;
  let truncated = false;
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi] as string;
    for (const e of reverse.get(cur) ?? []) {
      if (edgesExamined >= maxEdges) {
        truncated = true;
        break;
      }
      edgesExamined += 1;
      if (seen.has(e.from)) continue;
      if (seen.size >= maxNodes) {
        truncated = true;
        break;
      }
      seen.add(e.from);
      queue.push(e.from);
    }
    if (truncated) break;
  }
  const affectedSymbols: string[] = [];
  const affectedTests: string[] = [];
  for (const id of seen) {
    const sym = symbols.get(id);
    if (!sym) continue;
    affectedSymbols.push(id);
    if (sym.kind === "test") affectedTests.push(id);
  }
  return { affectedSymbols, affectedTests, nodesVisited: seen.size, edgesExamined, truncated, seeds: Array.from(seeds) };
}

/**
 * Port of test_impact_policy.c: widen to the complete test suite on config/schema/index/dynamic/
 * delete/move/unknown uncertainty, runner/main changes, truncation, or policy run-all paths.
 */
export function evaluateTestImpactPolicy(
  graph: ImpactGraph,
  changed: ChangedSet,
  reachTruncated: boolean,
  policy: TestSelectionPolicy = {},
): { widened: boolean; runAllRule: string | null; reasons: string[]; changeKinds: ChangeKind[] } {
  const changeKinds = classifyChanges(changed);
  const reasons: string[] = [];
  let runAllRule: string | null = null;
  const widenKinds: ChangeKind[] = ["config", "schema", "index", "dynamic", "delete", "move", "unknown"];
  for (const k of changeKinds) {
    if (widenKinds.includes(k)) {
      reasons.push(`change_kind_${k}`);
      if (!runAllRule && k === "config") runAllRule = "builtin:test-impact-config";
      if (!runAllRule && k === "schema") runAllRule = "builtin:test-impact-schema";
      if (!runAllRule && k === "index") runAllRule = "builtin:test-impact-index";
    }
  }
  const patterns = policy.runAllPathPatterns ?? DEFAULT_RUN_ALL_PATTERNS;
  for (const f of [...(changed.changedFiles ?? []), ...(changed.deletedFiles ?? [])]) {
    const norm = f.replace(/\\/g, "/");
    for (const re of patterns) {
      if (re.test(norm)) {
        reasons.push(`run_all_path:${re.source.slice(0, 40)}`);
        if (!runAllRule) runAllRule = `path:${re.source.slice(0, 60)}`;
        break;
      }
    }
  }
  if (reachTruncated) reasons.push("reach_truncated");
  const edgesDynamic = graph.edges.some((e) => e.kind === "dynamic");
  if (edgesDynamic) reasons.push("graph_has_dynamic_edges");
  // A changed test file itself is already selected; a changed runner/entry-like symbol forces all.
  for (const id of changed.changedSymbols ?? []) {
    if (/runner|acceptance|main/i.test(id)) reasons.push("runner_or_acceptance_symbol_changed");
  }
  const widened = reasons.length > 0;
  return { widened, runAllRule, reasons: Array.from(new Set(reasons)), changeKinds };
}

export interface SelectionOptions {
  policy?: TestSelectionPolicy;
  /** Optional extra test IDs (e.g. newly added tests) that must be included. */
  extraTests?: readonly string[];
}

/**
 * Port of test_impact_select.c: dedupe likely affected tests, keep all acceptance tests, order
 * affected tests first, and widen to all tests when policy demands it. Never drops acceptance tests.
 */
export function selectImpactedTests(graph: ImpactGraph, changed: ChangedSet, opts: SelectionOptions = {}): TestSelectionResult {
  const policy = opts.policy ?? {};
  const reach = computeImpactReach(graph, changed, policy);
  const policyResult = evaluateTestImpactPolicy(graph, changed, reach.truncated, policy);
  const allTests = graph.symbols.filter((s) => s.kind === "test").map((s) => s.id);
  const acceptanceTests = graph.symbols.filter((s) => s.kind === "test" && s.acceptance === true).map((s) => s.id);
  const testSet = new Set(allTests);
  const affectedOrdered = reach.affectedTests.filter((t) => testSet.has(t));
  const selectedSet = new Set<string>();
  for (const t of affectedOrdered) selectedSet.add(t);
  if (policy.keepAcceptanceTests !== false) for (const t of acceptanceTests) selectedSet.add(t);
  for (const t of opts.extraTests ?? []) if (testSet.has(t)) selectedSet.add(t);
  const reasons = [...policyResult.reasons];
  if (policyResult.widened) {
    for (const t of allTests) selectedSet.add(t);
  }
  // A changed test itself is likely affected even without graph edges.
  for (const f of changed.changedFiles ?? []) {
    for (const sym of graph.symbols) {
      if (sym.kind === "test" && sym.file === f) {
        selectedSet.add(sym.id);
        if (!affectedOrdered.includes(sym.id)) affectedOrdered.push(sym.id);
      }
    }
  }
  const selected = Array.from(selectedSet);
  // Ordering: likely affected first (deduped), then remaining acceptance, then rest.
  const ordered: string[] = [];
  const add = (id: string) => {
    if (selectedSet.has(id) && !ordered.includes(id)) ordered.push(id);
  };
  for (const id of affectedOrdered) add(id);
  for (const id of acceptanceTests) add(id);
  for (const id of selected) add(id);
  return {
    schema: "tv7.testImpact.v1",
    ok: true,
    code: policyResult.widened ? "RUN_ALL_WIDENED" : "SELECTED_LIKELY_TESTS",
    widened: policyResult.widened,
    widenReasons: reasons,
    selectedTests: selected,
    orderedTests: ordered,
    affectedTests: Array.from(new Set(affectedOrdered)),
    acceptanceTests,
    affectedSymbols: reach.affectedSymbols,
    reach: { nodesVisited: reach.nodesVisited, edgesExamined: reach.edgesExamined, truncated: reach.truncated },
    policy: { changeKinds: policyResult.changeKinds, runAllRule: policyResult.runAllRule },
    skippedTests: Math.max(0, allTests.length - selected.length),
  };
}

/** Predicate mirroring cbm_test_selection_run_all. */
export function selectionRequiresRunAll(selection: Pick<TestSelectionResult, "widened" | "selectedTests" | "acceptanceTests">, allTestIds: readonly string[]): boolean {
  if (selection.widened) return true;
  for (const a of selection.acceptanceTests) if (!selection.selectedTests.includes(a)) return true;
  return allTestIds.length > 0 && selection.selectedTests.length >= allTestIds.length;
}

/**
 * Measure selection misses against the complete run. A full-run failure omitted by the selected set
 * is a miss; missing acceptance tests or skipped results are also unsafe.
 */
export function measureSelectionMisses(
  selectedRun: readonly TestRunRecord[],
  fullRun: readonly TestRunRecord[],
  selected: Pick<TestSelectionResult, "selectedTests" | "acceptanceTests">,
): SelectionMissReport {
  const selectedById = new Map(selectedRun.map((r) => [r.id, r]));
  const fullFailures = fullRun.filter((r) => r.ok !== true);
  const fullFailureIds = new Set(fullFailures.map((r) => r.id));
  const selectedIds = new Set(selected.selectedTests);
  const missedFailedIds = fullFailures.filter((r) => !selectedIds.has(r.id)).map((r) => r.id);
  const acceptanceMissing = selected.acceptanceTests.filter((id) => !selectedById.has(id));
  const selectedFailures = selectedRun.filter((r) => r.ok !== true).length;
  const acceptanceComplete = acceptanceMissing.length === 0;
  const safe = missedFailedIds.length === 0 && acceptanceComplete;
  return {
    schema: "tv7.testSelectionMiss.v1",
    selectedCount: selectedRun.length,
    fullCount: fullRun.length,
    selectedFailures,
    fullFailures: fullFailures.length,
    missedFailures: missedFailedIds.length,
    missedFailedIds,
    acceptanceTotal: selected.acceptanceTests.length,
    acceptanceMissing,
    acceptanceComplete,
    safe,
    code: !acceptanceComplete ? "ACCEPTANCE_MISSING" : missedFailedIds.length > 0 ? "SELECTION_MISS" : "NO_MISS",
  };
}

/** Report helper: full-run failure IDs that the selected run also caught vs missed. */
export function compareSelectionToFull(selectedRun: readonly TestRunRecord[], fullRun: readonly TestRunRecord[]): { caughtFailureIds: string[]; missedFailureIds: string[]; fullFailureIds: string[] } {
  const selectedFailed = new Set(selectedRun.filter((r) => !r.ok).map((r) => r.id));
  const fullFailed = fullRun.filter((r) => !r.ok).map((r) => r.id);
  return {
    caughtFailureIds: fullFailed.filter((id) => selectedFailed.has(id)),
    missedFailureIds: fullFailed.filter((id) => !selectedFailed.has(id)),
    fullFailureIds: fullFailed,
  };
}
