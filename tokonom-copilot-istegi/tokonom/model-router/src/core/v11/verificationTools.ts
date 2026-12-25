/**
 * V11 WP405/WP406: incremental dependency-aware verification + read-only tool acceleration.
 * Keeps the mandatory full regression gate at integration; measures test-selection misses and
 * cache stale-rejections rather than assuming correctness.
 */
import { createHash } from "node:crypto";

export interface TestDef { id: string; watches: string[]; always?: boolean; costMs?: number; run: (ctx: { changed: string[]; full: boolean }) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string } }
export interface TestCacheEntry { testId: string; fileHash: string; ok: boolean; detail?: string; at: number }
export interface IncrementalVerificationResult {
  mode: "incremental" | "full"; selected: string[]; skipped: string[]; passed: number; failed: number; cacheHits: number; executed: number; failures: Array<{ testId: string; detail: string }>; durationMs: number;
}
export class IncrementalVerifier {
  private tests = new Map<string, TestDef>();
  private cache = new Map<string, TestCacheEntry>();
  private now: () => number;
  metrics = { incrementalRuns: 0, fullRuns: 0, testsExecuted: 0, testsSkipped: 0, cacheHits: 0, selectionMisses: 0, fullGateCalls: 0 };
  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }
  register(t: TestDef): void { this.tests.set(t.id, t); }
  private selected(changed: string[]): string[] {
    const ch = new Set(changed);
    return Array.from(this.tests.values()).filter((t) => t.always || t.watches.some((w) => ch.has(w) || changed.some((c) => c.startsWith(w + "/") || w.startsWith(c + "/")))).map((t) => t.id).sort();
  }
  private async runSelected(ids: string[], ctx: { changed: string[]; full: boolean }, useCache: boolean, fileHash: string): Promise<{ selected: string[]; skipped: string[]; passed: number; failed: number; cacheHits: number; executed: number; failures: Array<{ testId: string; detail: string }> }> {
    const selectedSet = new Set(ids);
    const skipped = Array.from(this.tests.keys()).filter((id) => !selectedSet.has(id)).sort();
    const results = await Promise.all(ids.map(async (id) => {
      const t = this.tests.get(id)!;
      if (useCache && !ctx.full) { const cached = this.cache.get(id); if (cached && cached.fileHash === fileHash) { return { id, ok: cached.ok, detail: cached.detail, cached: true }; } }
      const r = await t.run(ctx);
      this.cache.set(id, { testId: id, fileHash, ok: r.ok, detail: r.detail, at: this.now() });
      return { id, ok: r.ok, detail: r.detail, cached: false };
    }));
    const failures = results.filter((r) => !r.ok).map((r) => ({ testId: r.id, detail: r.detail ?? "failed" }));
    return { selected: ids, skipped, passed: results.filter((r) => r.ok).length, failed: failures.length, cacheHits: results.filter((r) => r.cached).length, executed: results.filter((r) => !r.cached).length, failures };
  }
  /** Incremental verification: select affected tests, skip unaffected with content-hash cache; never claims full coverage. */
  async verifyIncremental(changedFiles: string[], fileHash: string): Promise<IncrementalVerificationResult> {
    const t0 = this.now(); this.metrics.incrementalRuns++;
    const ids = this.selected(changedFiles);
    const r = await this.runSelected(ids, { changed: changedFiles, full: false }, true, fileHash);
    this.metrics.testsExecuted += r.executed; this.metrics.testsSkipped += r.skipped.length; this.metrics.cacheHits += r.cacheHits;
    return { mode: "incremental", ...r, durationMs: this.now() - t0 };
  }
  /** Mandatory full regression/integration gate; also detects selection misses from prior incremental runs (false negatives). */
  async verifyFull(changedFiles: string[], fileHash: string): Promise<IncrementalVerificationResult & { selectionMisses: string[] }> {
    const t0 = this.now(); this.metrics.fullRuns++; this.metrics.fullGateCalls++;
    const ids = Array.from(this.tests.keys()).sort();
    const r = await this.runSelected(ids, { changed: changedFiles, full: true }, false, fileHash);
    // Selection miss: test passes now? No: miss = a test that incremental would skip (unaffected) fails in full -> missed failure.
    const affected = new Set(this.selected(changedFiles));
    const selectionMisses = r.failures.filter((f) => !affected.has(f.testId)).map((f) => f.testId);
    this.metrics.selectionMisses += selectionMisses.length; this.metrics.testsExecuted += r.executed;
    return { mode: "full", ...r, durationMs: this.now() - t0, selectionMisses };
  }
  cacheSnapshot() { return Array.from(this.cache.values()); }
  invalidate(testId?: string): void { if (testId) this.cache.delete(testId); else this.cache.clear(); }
}

export interface ToolCall { id: string; tool: string; readOnly: boolean; args: Record<string, unknown>; run: () => Promise<unknown>; paths?: string[] }
export interface ToolCacheEntry { key: string; tool: string; result: unknown; workspaceStateHash: string; bytes: number; at: number }
/** Content-addressed cache for READ-ONLY tool calls only; rejects stale entries when workspace hash changes. */
export class ReadOnlyToolCache {
  private cache = new Map<string, ToolCacheEntry>();
  metrics = { calls: 0, hits: 0, misses: 0, staleRejected: 0, nonReadOnlyRefused: 0, batches: 0, parallelPeak: 0 };
  constructor(private maxEntries = 200) {}
  private key(tool: string, args: Record<string, unknown>): string { return createHash("sha256").update(tool + "\n" + JSON.stringify(args, Object.keys(args).sort())).digest("hex"); }
  async invoke(call: ToolCall, workspaceStateHash: string): Promise<{ result: unknown; cached: boolean; staleRejected?: boolean }> {
    this.metrics.calls++;
    if (!call.readOnly) { this.metrics.nonReadOnlyRefused++; return { result: await call.run(), cached: false }; }
    const k = this.key(call.tool, call.args);
    const hit = this.cache.get(k);
    let stale = false;
    if (hit) {
      if (hit.workspaceStateHash !== workspaceStateHash) { this.metrics.staleRejected++; stale = true; this.cache.delete(k); }
      else { this.metrics.hits++; return { result: hit.result, cached: true }; }
    }
    this.metrics.misses++;
    const result = await call.run();
    const bytes = Buffer.byteLength(JSON.stringify(result ?? null));
    this.cache.set(k, { key: k, tool: call.tool, result, workspaceStateHash, bytes, at: Date.now() });
    if (this.cache.size > this.maxEntries) { const first = this.cache.keys().next().value as string; this.cache.delete(first); }
    return { result, cached: false, ...(stale ? { staleRejected: true } : {}) };
  }
  /** Batch independent read-only calls with bounded parallelism (incremental retrieval/tool acceleration). */
  async batch(calls: ToolCall[], workspaceStateHash: string, opts: { maxParallel?: number } = {}): Promise<Array<{ id: string; result: unknown; cached: boolean }>> {
    this.metrics.batches++;
    const maxParallel = Math.max(1, opts.maxParallel ?? 4);
    const out: Array<{ id: string; result: unknown; cached: boolean }> = new Array(calls.length);
    let next = 0; let active = 0;
    const worker = async () => {
      while (true) {
        const i = next++; if (i >= calls.length) return;
        active++; this.metrics.parallelPeak = Math.max(this.metrics.parallelPeak, active);
        try { const r = await this.invoke(calls[i], workspaceStateHash); out[i] = { id: calls[i].id, result: r.result, cached: r.cached }; }
        finally { active--; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(maxParallel, calls.length) }, () => worker()));
    return out;
  }
  size(): number { return this.cache.size; }
  clear(): void { this.cache.clear(); }
}
