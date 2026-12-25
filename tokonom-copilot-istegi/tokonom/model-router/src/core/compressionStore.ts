/**
 * V9 WP09: verifier-gated tool-output compression with a reversible content-addressable store and
 * explicit cost/latency accounting. Builds on the V8 deterministic compressor. NOT wired into
 * default routing; opt-in lab mechanism only.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { compressToolOutput, type CompressionOptions, type CompressionResult } from "./outputCompression.ts";

export interface CompressionStoreStats { dir: string; entries: number; totalBytes: number }

export class ContentAddressableStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = resolve(dir);
    mkdirSync(this.dir, { recursive: true });
  }
  hash(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }
  private pathFor(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid content hash");
    return join(this.dir, hash.slice(0, 2), hash + ".txt");
  }
  has(hash: string): boolean { try { return existsSync(this.pathFor(hash)); } catch { return false; } }
  put(text: string): string {
    const hash = this.hash(text);
    const file = this.pathFor(hash);
    if (!existsSync(file)) {
      mkdirSync(join(this.dir, hash.slice(0, 2)), { recursive: true });
      writeFileSync(file, text, "utf8");
    }
    return hash;
  }
  get(hash: string): string | null {
    const file = this.pathFor(hash);
    if (!existsSync(file)) return null;
    return readFileSync(file, "utf8");
  }
  stats(): CompressionStoreStats {
    let entries = 0, totalBytes = 0;
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (name.endsWith(".txt")) { entries++; totalBytes += st.size; }
      }
    };
    walk(this.dir);
    return { dir: this.dir, entries, totalBytes };
  }
}

export interface CompressionPricing { inputPerMillionUsd: number; outputPerMillionUsd?: number }

export interface GatedCompressionAccounting {
  originalChars: number;
  compressedChars: number;
  savedPct: number;
  estimatedOriginalTokens: number;
  estimatedCompressedTokens: number;
  estimatedTokensSaved: number;
  estimatedInputCostSavedUsd: number;
  latencyMs: number;
  verifierProvided: boolean;
  verifierRan: boolean;
  verifierPassed: boolean | null;
  reverted: boolean;
  storedOriginalHash: string | null;
  reference: string | null;
  transforms: string[];
  anchorsTotal: number;
  anchorsKept: number;
}

export interface GatedCompressionResult {
  applied: boolean;
  reason: string;
  compressed: string;
  accounting: GatedCompressionAccounting;
  base: CompressionResult;
}

export interface GatedCompressionOptions extends CompressionOptions {
  store?: ContentAddressableStore;
  /** Deterministic verifier gate. Return true to accept the compressed output; false reverts to original. */
  verify?: (compressed: string, original: string, base: CompressionResult) => boolean | Promise<boolean>;
  pricing?: CompressionPricing;
  /** Rough chars-per-token estimator for accounting (default 4). */
  charsPerToken?: number;
  now?: () => number;
}

export function estimateTokens(chars: number, charsPerToken = 4): number {
  return Math.max(0, Math.ceil(chars / Math.max(1, charsPerToken)));
}

export async function verifierGatedCompress(text: string, opts: GatedCompressionOptions = {}): Promise<GatedCompressionResult> {
  const original = String(text ?? "");
  const charsPerToken = opts.charsPerToken ?? 4;
  const started = performance.now();
  const base = compressToolOutput(original, opts);
  const pricing = opts.pricing;
  const tokensOrig = estimateTokens(original.length, charsPerToken);
  const accountBase: GatedCompressionAccounting = {
    originalChars: original.length, compressedChars: base.compressed.length, savedPct: base.savedPct,
    estimatedOriginalTokens: tokensOrig, estimatedCompressedTokens: estimateTokens(base.compressed.length, charsPerToken),
    estimatedTokensSaved: Math.max(0, tokensOrig - estimateTokens(base.compressed.length, charsPerToken)),
    estimatedInputCostSavedUsd: pricing ? Number((Math.max(0, tokensOrig - estimateTokens(base.compressed.length, charsPerToken)) / 1_000_000 * pricing.inputPerMillionUsd).toFixed(8)) : 0,
    latencyMs: 0, verifierProvided: !!opts.verify, verifierRan: false, verifierPassed: null, reverted: false, storedOriginalHash: null, reference: null,
    transforms: base.transforms, anchorsTotal: base.anchorsTotal, anchorsKept: base.anchorsKept,
  };
  if (!base.applied) {
    accountBase.latencyMs = Number((performance.now() - started).toFixed(3));
    return { applied: false, reason: base.reason, compressed: original, accounting: accountBase, base };
  }
  // Base compressor already enforces the anchor gate; an additional verifier gate can reject the output.
  let passed = true;
  if (opts.verify) {
    accountBase.verifierRan = true;
    try {
      passed = (await opts.verify(base.compressed, original, base)) === true;
    } catch {
      passed = false;
    }
    accountBase.verifierPassed = passed;
  }
  if (!passed) {
    accountBase.reverted = true;
    accountBase.compressedChars = original.length;
    accountBase.savedPct = 0;
    accountBase.estimatedCompressedTokens = tokensOrig;
    accountBase.estimatedTokensSaved = 0;
    accountBase.estimatedInputCostSavedUsd = 0;
    accountBase.latencyMs = Number((performance.now() - started).toFixed(3));
    return { applied: false, reason: "additional verifier gate rejected compressed output; reverted to original", compressed: original, accounting: accountBase, base };
  }
  if (opts.store) {
    const hash = opts.store.put(original);
    accountBase.storedOriginalHash = hash;
    accountBase.reference = `cas://${hash}`;
  }
  accountBase.latencyMs = Number((performance.now() - started).toFixed(3));
  return { applied: true, reason: base.reason, compressed: base.compressed, accounting: accountBase, base };
}

/** Expand a reference produced by verifierGatedCompress back to the exact original text. */
export function expandStoredCompression(store: ContentAddressableStore, hashOrReference: string): string {
  const hash = hashOrReference.startsWith("cas://") ? hashOrReference.slice(6) : hashOrReference;
  const text = store.get(hash);
  if (text === null) throw new Error(`compressed reference not found: ${hash}`);
  return text;
}

export function summarizeCompressionAccounting(results: GatedCompressionResult[]): {
  n: number; applied: number; reverted: number; savedChars: number; savedPctOfApplied: number;
  estimatedTokensSaved: number; estimatedInputCostSavedUsd: number; avgLatencyMs: number; verifierFailures: number;
} {
  const applied = results.filter((r) => r.applied);
  const origApplied = applied.reduce((s, r) => s + r.accounting.originalChars, 0);
  const compApplied = applied.reduce((s, r) => s + r.accounting.compressedChars, 0);
  return {
    n: results.length, applied: applied.length,
    reverted: results.filter((r) => r.accounting.reverted).length,
    savedChars: origApplied - compApplied,
    savedPctOfApplied: origApplied > 0 ? Number((((origApplied - compApplied) / origApplied) * 100).toFixed(2)) : 0,
    estimatedTokensSaved: applied.reduce((s, r) => s + r.accounting.estimatedTokensSaved, 0),
    estimatedInputCostSavedUsd: Number(applied.reduce((s, r) => s + r.accounting.estimatedInputCostSavedUsd, 0).toFixed(8)),
    avgLatencyMs: results.length ? Number((results.reduce((s, r) => s + r.accounting.latencyMs, 0) / results.length).toFixed(3)) : 0,
    verifierFailures: results.filter((r) => r.accounting.verifierRan && r.accounting.verifierPassed === false).length,
  };
}
