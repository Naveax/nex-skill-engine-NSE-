/**
 * V10 context economics (WP129-WP150): symbol-level context, lazy loading, deltas, inheritance,
 * verifier-gated compression hooks, information value, token/output/tool/schema budgets,
 * deterministic tool chains, batching, prefix stability, cache-aware routing, cross-session cache.
 * Deterministic planning engine only; no hidden calls.
 */
import { createHash } from "node:crypto";

export interface SymbolInfo { id: string; file: string; name: string; kind: "function" | "class" | "const" | "type" | "test" | "doc"; tokens: number; deps?: string[]; summary?: string }

export interface SymbolContextPlan {
  selected: string[];
  lazy: string[];
  skipped: string[];
  usedTokens: number;
  budgetTokens: number;
  informationValue: number;
  projectedTokenSavings: number;
  reasons: Record<string, string>;
}

function tokenize(text: string): string[] {
  return String(text ?? "").toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 1);
}

/** Symbol-level lazy loading: dependency closure for relevant symbols, value/token greedy pack. */
export function planSymbolContext(query: string, symbols: SymbolInfo[], opts: { tokenBudget: number; maxSymbols?: number; alwaysInclude?: string[] }): SymbolContextPlan {
  const byId = new Map(symbols.map((s) => [s.id, s]));
  const qTokens = new Set(tokenize(query));
  const direct = new Map<string, number>();
  for (const s of symbols) {
    const hay = new Set([...tokenize(s.name), ...tokenize(s.file), ...tokenize(s.summary ?? "")]);
    let overlap = 0;
    for (const w of qTokens) if (hay.has(w)) overlap++;
    const kindBoost = s.kind === "test" ? 0.15 : s.kind === "type" ? 0.3 : 0.25;
    direct.set(s.id, (overlap / Math.max(1, Math.min(6, qTokens.size))) + (overlap > 0 ? kindBoost : 0));
  }
  // Dependency closure: include direct deps of relevant symbols at reduced priority.
  const closure = new Map<string, number>(direct);
  for (const s of symbols) {
    if ((direct.get(s.id) ?? 0) <= 0.2) continue;
    for (const d of s.deps ?? []) {
      if (!byId.has(d)) continue;
      closure.set(d, Math.max(closure.get(d) ?? 0, (direct.get(s.id) ?? 0) * 0.45 + 0.1));
    }
  }
  for (const id of opts.alwaysInclude ?? []) if (byId.has(id)) closure.set(id, Math.max(closure.get(id) ?? 0, 1));
  const candidates = Array.from(closure.entries())
    .filter(([id]) => (closure.get(id) ?? 0) > 0)
    .map(([id, value]) => {
      const sym = byId.get(id)!;
      const tokens = Math.max(1, sym.tokens);
      return { id, sym, value, ratio: value / Math.sqrt(tokens) };
    })
    .sort((a, b) => b.ratio - a.ratio || b.value - a.value || a.id.localeCompare(b.id));
  const selected: string[] = [];
  const lazy: string[] = [];
  const skipped: string[] = [];
  const reasons: Record<string, string> = {};
  let used = 0;
  const maxSymbols = opts.maxSymbols ?? 1000;
  for (const c of candidates) {
    if (selected.length >= maxSymbols) { skipped.push(c.id); reasons[c.id] = "max symbols reached"; continue; }
    if (used + c.sym.tokens <= opts.tokenBudget) {
      selected.push(c.id); used += c.sym.tokens; reasons[c.id] = `selected (value=${c.value.toFixed(2)}, ratio=${c.ratio.toFixed(2)})`;
    } else {
      lazy.push(c.id); reasons[c.id] = "deferred: exceeds remaining budget (lazy load on demand)";
    }
  }
  const totalPossible = candidates.reduce((a, c) => a + c.sym.tokens, 0);
  const informationValue = selected.reduce((a, id) => a + (closure.get(id) ?? 0), 0);
  return { selected, lazy, skipped, usedTokens: used, budgetTokens: opts.tokenBudget, informationValue: Number(informationValue.toFixed(3)), projectedTokenSavings: Math.max(0, totalPossible - used), reasons };
}

export interface ContextDelta { added: string[]; removed: string[]; unchanged: string[]; prefixStable: boolean; addedTokens: number; removedTokens: number; cacheHitProjected: boolean; deltaRatio: number }

/** Context deltas for incremental multi-turn/multi-step packs; prefix stability signals cache reuse. */
export function computeContextDelta(previous: SymbolInfo[], next: SymbolInfo[]): ContextDelta {
  const prev = new Map(previous.map((s) => [s.id, s]));
  const nextMap = new Map(next.map((s) => [s.id, s]));
  const added = next.filter((s) => !prev.has(s.id)).map((s) => s.id);
  const removed = previous.filter((s) => !nextMap.has(s.id)).map((s) => s.id);
  const unchanged = next.filter((s) => prev.get(s.id)?.tokens === s.tokens && prev.has(s.id)).map((s) => s.id);
  let prefixLen = 0;
  const max = Math.min(previous.length, next.length);
  while (prefixLen < max && previous[prefixLen].id === next[prefixLen].id) prefixLen++;
  const prefixStable = prefixLen > 0;
  const addedTokens = next.filter((s) => added.includes(s.id)).reduce((a, s) => a + s.tokens, 0);
  const removedTokens = previous.filter((s) => removed.includes(s.id)).reduce((a, s) => a + s.tokens, 0);
  const total = Math.max(1, next.reduce((a, s) => a + s.tokens, 0));
  return { added, removed, unchanged, prefixStable, addedTokens, removedTokens, cacheHitProjected: prefixStable && added.length + removed.length > 0, deltaRatio: Number((addedTokens / total).toFixed(4)) };
}

/** Child context inheritance: inherit parent symbols minus exclusions plus child additions (deltas only). */
export function inheritContext(parent: SymbolInfo[], childAdditions: SymbolInfo[], opts: { excludeIds?: string[] } = {}): { effective: SymbolInfo[]; deltaAdded: string[]; inherited: number } {
  const exclude = new Set(opts.excludeIds ?? []);
  const effective = parent.filter((s) => !exclude.has(s.id));
  const seen = new Set(effective.map((s) => s.id));
  const deltaAdded: string[] = [];
  for (const s of childAdditions) {
    if (!seen.has(s.id) && !exclude.has(s.id)) { effective.push(s); seen.add(s.id); deltaAdded.push(s.id); }
  }
  return { effective, deltaAdded, inherited: effective.length - deltaAdded.length };
}

export interface BudgetAllocation { context: number; output: number; tools: number; schema: number; reserve: number; total: number; overBudget: boolean }
/** Token budget allocation across context/output/tools/schema with safety reserve. */
export function allocateTokenBudget(input: { totalTokens: number; weights?: Partial<Record<"context" | "output" | "tools" | "schema", number>>; reservePct?: number }): BudgetAllocation {
  const total = Math.max(0, Math.floor(input.totalTokens));
  const reserve = Math.floor(total * (input.reservePct ?? 0.15));
  const usable = Math.max(0, total - reserve);
  const w = { context: 0.5, output: 0.25, tools: 0.15, schema: 0.1, ...(input.weights ?? {}) } as Record<"context" | "output" | "tools" | "schema", number>;
  const sum = w.context + w.output + w.tools + w.schema || 1;
  const context = Math.floor((usable * w.context) / sum);
  const output = Math.floor((usable * w.output) / sum);
  const tools = Math.floor((usable * w.tools) / sum);
  const schema = Math.max(0, usable - context - output - tools);
  return { context, output, tools, schema, reserve, total, overBudget: context + output + tools + schema + reserve > total };
}

/** Deterministic compaction of output schema / tool schemas. */
export function compactJsonSchema(schema: unknown, opts: { stripDescriptions?: boolean; maxDescriptionChars?: number } = {}): { value: unknown; estimatedTokens: number; originalBytes: number; compactedBytes: number } {
  const original = JSON.stringify(schema ?? null);
  const maxDesc = opts.maxDescriptionChars ?? 120;
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) {
      if (key === "description" && opts.stripDescriptions) continue;
      if (key === "description" && typeof v[key] === "string") { out[key] = v[key].slice(0, maxDesc); continue; }
      if (["$schema", "examples", "default"].includes(key)) continue;
      out[key] = walk(v[key]);
    }
    return out;
  };
  const compacted = JSON.stringify(walk(schema ?? null));
  return { value: JSON.parse(compacted), estimatedTokens: Math.ceil(compacted.length / 4), originalBytes: Buffer.byteLength(original), compactedBytes: Buffer.byteLength(compacted) };
}

export interface ToolCallSpec { id: string; tool: string; deterministic: boolean; dependsOn?: string[]; args: Record<string, unknown>; groupKey?: string }
export interface ToolBatch { calls: ToolCallSpec[]; parallel: boolean; batchIndex: number; reason: string }
/** Deterministic tool chains + batching of independent same-tool calls; dependency barriers preserved. */
export function planToolBatches(calls: ToolCallSpec[], opts: { maxBatchSize?: number; maxParallel?: number } = {}): { batches: ToolBatch[]; deterministicFirst: boolean; projectedRoundTrips: number; reasons: string[] } {
  const maxBatch = opts.maxBatchSize ?? 8;
  const maxParallel = opts.maxParallel ?? 4;
  const remaining = new Map(calls.map((c) => [c.id, c]));
  const done = new Set<string>();
  const batches: ToolBatch[] = [];
  const reasons: string[] = [];
  let idx = 0;
  let safety = 0;
  while (remaining.size && safety++ < 10000) {
    const ready = Array.from(remaining.values()).filter((c) => (c.dependsOn ?? []).every((d) => done.has(d)));
    if (!ready.length) { reasons.push("dependency cycle or missing dependency; remaining calls deferred"); break; }
    ready.sort((a, b) => Number(b.deterministic) - Number(a.deterministic) || a.id.localeCompare(b.id));
    // If deterministic calls exist, run deterministic ones before model-dependent calls when independent.
    const det = ready.filter((c) => c.deterministic);
    const primary = det.length ? det : ready;
    const groups = new Map<string, ToolCallSpec[]>();
    for (const c of primary) {
      const key = c.groupKey ?? c.tool;
      const arr = groups.get(key) ?? [];
      if (arr.length < maxBatch) { arr.push(c); groups.set(key, arr); }
    }
    const chosen: ToolCallSpec[] = [];
    let parallel = true;
    for (const arr of groups.values()) {
      if (chosen.length >= maxParallel) break;
      // Only batch calls with no dependencies between each other.
      const idsInChosen = new Set(chosen.map((c) => c.id));
      const arrReady = arr.filter((c) => (c.dependsOn ?? []).every((d) => !idsInChosen.has(d)));
      if (!arrReady.length) continue;
      chosen.push(...arrReady);
      if (arrReady.some((c) => (c.dependsOn ?? []).length > 0 && (c.dependsOn ?? []).some((d) => arrReady.some((x) => x.id === d)))) parallel = false;
    }
    if (!chosen.length) { chosen.push(primary[0]); parallel = false; }
    for (const c of chosen) { remaining.delete(c.id); done.add(c.id); }
    batches.push({ calls: chosen, parallel: parallel && chosen.length > 1, batchIndex: idx++, reason: chosen.some((c) => c.deterministic) ? "deterministic-first batch" : "model/tool batch after deterministic dependencies" });
  }
  return { batches, deterministicFirst: calls.some((c) => c.deterministic), projectedRoundTrips: batches.length + (batches.some((b) => !b.calls.every((c) => c.deterministic)) ? 1 : 0), reasons };
}

export interface PrefixFingerprint { hash: string; stablePrefixChars: number; totalChars: number; stableRatio: number }
export function fingerprintPrefix(systemPrefix: string, variableSuffix: string): PrefixFingerprint {
  const p = String(systemPrefix ?? "");
  const s = String(variableSuffix ?? "");
  const hash = createHash("sha256").update(p).digest("hex").slice(0, 24);
  return { hash, stablePrefixChars: p.length, totalChars: p.length + s.length, stableRatio: Number((p.length / Math.max(1, p.length + s.length)).toFixed(4)) };
}

export interface CrossSessionCacheEntry { prefixHash: string; model: string; tokensSaved: number; hits: number; lastUsedAt: number }
export class CacheAwareContextRouter {
  private cache = new Map<string, CrossSessionCacheEntry>();
  constructor(private now: () => number = Date.now) {}
  plan(input: { prefixHash: string; sessionSticky: boolean; model: string; prefixTokens: number; stickySessionId?: string; currentSessionId?: string; ttlMs?: number; variableSuffixTokens?: number }): { route: "reuse_session" | "cross_session_cache" | "new_prefix"; sticky: boolean; projectedSavedTokens: number; reason: string; cacheHits: number } {
    const ttl = input.ttlMs ?? 30 * 60_000;
    const key = `${input.prefixHash}::${input.model}`;
    const entry = this.cache.get(key);
    const valid = !!entry && (this.now() - entry.lastUsedAt) <= ttl;
    const sticky = input.sessionSticky && (!!input.stickySessionId && input.stickySessionId === input.currentSessionId);
    if (sticky) { if (entry) { entry.hits++; entry.lastUsedAt = this.now(); } return { route: "reuse_session", sticky: true, projectedSavedTokens: input.prefixTokens + (input.variableSuffixTokens ?? 0), reason: "sticky session keeps stable prefix cache hot", cacheHits: entry?.hits ?? 0 }; }
    if (valid) { entry!.hits++; entry!.lastUsedAt = this.now(); return { route: "cross_session_cache", sticky: false, projectedSavedTokens: input.prefixTokens, reason: "cross-session prefix cache hit for same model+prefix", cacheHits: entry!.hits }; }
    const newEntry: CrossSessionCacheEntry = { prefixHash: input.prefixHash, model: input.model, tokensSaved: 0, hits: 1, lastUsedAt: this.now() };
    this.cache.set(key, newEntry);
    return { route: "new_prefix", sticky: false, projectedSavedTokens: 0, reason: "no cached prefix for model; establish stable prefix for future hits", cacheHits: 0 };
  }
  list(): CrossSessionCacheEntry[] { return Array.from(this.cache.values()); }
}

export interface ContextPackPlan {
  budget: BudgetAllocation;
  symbols: SymbolContextPlan;
  prefix: PrefixFingerprint;
  route: ReturnType<CacheAwareContextRouter["plan"]>;
  batches: ReturnType<typeof planToolBatches>;
  projectedTokenSavings: number;
  projectedRoundTripSavings: number;
}
export function planContextPack(input: { query: string; symbols: SymbolInfo[]; totalTokens: number; systemPrefix: string; variableSuffix: string; model: string; sessionSticky: boolean; stickySessionId?: string; currentSessionId?: string; toolCalls?: ToolCallSpec[]; router?: CacheAwareContextRouter }): ContextPackPlan {
  const budget = allocateTokenBudget({ totalTokens: input.totalTokens });
  const sym = planSymbolContext(input.query, input.symbols, { tokenBudget: budget.context });
  const prefix = fingerprintPrefix(input.systemPrefix, input.variableSuffix);
  const router = input.router ?? new CacheAwareContextRouter();
  const route = router.plan({ prefixHash: prefix.hash, sessionSticky: input.sessionSticky, model: input.model, prefixTokens: Math.ceil(input.systemPrefix.length / 4), stickySessionId: input.stickySessionId, currentSessionId: input.currentSessionId });
  const batches = planToolBatches(input.toolCalls ?? []);
  const naiveCalls = (input.toolCalls ?? []).length;
  return { budget, symbols: sym, prefix, route, batches, projectedTokenSavings: sym.projectedTokenSavings + route.projectedSavedTokens, projectedRoundTripSavings: Math.max(0, naiveCalls - batches.projectedRoundTrips) };
}
