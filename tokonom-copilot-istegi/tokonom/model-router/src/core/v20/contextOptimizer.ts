/**
 * V20 WP791-WP799 / WP826 / WP853-WP854:
 * Context/tool-output cost optimizer built on EXISTING V8/V9 mechanisms:
 *  - reuses compressToolOutput (error-anchored signal retention + anchor gate),
 *  - reuses ContentAddressableStore (reversible CAS original retrieval) and estimateTokens,
 *  - reuses cacheIntelligence.withCacheCost for cache-aware compression decisions,
 *  - adds missing structural JSON projection, complete ECMA-48 ANSI stripping via vendored
 *    strip-ansi@8.0.0 (MIT), and carriage-return progress collapsing.
 * No provider call is made here; all numbers are local measurements / list-price proxies.
 */
import { createHash } from "node:crypto";
import stripAnsi from "../../../third_party/strip-ansi/index.ts";
import { compressToolOutput, type CompressionOptions } from "../outputCompression.ts";
import { ContentAddressableStore, estimateTokens, expandStoredCompression } from "../compressionStore.ts";
import type { CachePricing } from "../cacheIntelligence.ts";

export interface OptimizedToolOutput {
  mode: "terminal" | "json-projection" | "none";
  applied: boolean;
  reason: string;
  originalChars: number;
  outputChars: number;
  savedChars: number;
  savedPct: number;
  transforms: string[];
  anchorsTotal: number;
  anchorsKept: number;
  originalHash: string | null;
  reference: string | null;
  storedOriginal: boolean;
  output: string;
  estimatedTokensSaved: number;
  redactedSensitiveKeys?: number;
  missingPaths?: string[];
}

const SECRET_KEY_RE = /^(api[_-]?key|apikey|authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|private[_-]?key|credential|credentials)$/i;

function sha256Hex(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }
function pct(orig: number, out: number): number { return orig > 0 ? Number((((orig - out) / orig) * 100).toFixed(2)) : 0; }

export interface TerminalOptimizeOptions extends CompressionOptions {
  store?: ContentAddressableStore;
  charsPerToken?: number;
  verify?: (candidate: string, original: string) => boolean;
}

function normalizeTerminalText(raw: string): { text: string; transforms: string[] } {
  const transforms: string[] = [];
  let text = raw;
  const noAnsi = stripAnsi(text);
  if (noAnsi !== text) { transforms.push("strip-ansi"); text = noAnsi; }
  if (text.includes("\r")) {
    const lines = text.split("\n");
    let changed = false;
    const collapsed = lines.map((line) => {
      if (!line.includes("\r")) return line;
      changed = true;
      const parts = line.split("\r").map((p) => p.trimEnd()).filter((p) => p.length > 0);
      return parts.length ? parts[parts.length - 1]! : "";
    });
    if (changed) { transforms.push("carriage-return-progress-collapse"); text = collapsed.join("\n"); }
  }
  return { text, transforms };
}

/** Deterministic terminal/tool-output optimization with reversible original reference. */
export function optimizeTerminalOutput(text: string, opts: TerminalOptimizeOptions = {}): OptimizedToolOutput {
  const raw = String(text ?? "");
  const normalized = normalizeTerminalText(raw);
  const base = compressToolOutput(normalized.text, opts);
  const transforms = [...normalized.transforms, ...base.transforms];
  const charsPerToken = opts.charsPerToken ?? 4;
  const fail = (reason: string): OptimizedToolOutput => ({
    mode: "terminal", applied: false, reason, originalChars: raw.length, outputChars: raw.length, savedChars: 0, savedPct: 0,
    transforms: [], anchorsTotal: base.anchorsTotal, anchorsKept: base.anchorsKept, originalHash: null, reference: null,
    storedOriginal: false, output: raw, estimatedTokensSaved: 0,
  });
  // If the compressor ran and failed its anchor gate, never fall back to lossy cleaned text.
  if (!base.applied && /anchor gate failed/i.test(base.reason)) return fail(base.reason);
  const candidate = base.applied ? base.compressed : normalized.text;
  if (candidate.length >= raw.length) return fail(base.applied ? "no net char reduction; original kept" : (base.reason || "no reduction"));
  if (opts.verify && opts.verify(candidate, raw) !== true) return fail("verifier rejected optimized output; reverted to original");
  let originalHash: string | null = null; let reference: string | null = null;
  if (opts.store) { originalHash = opts.store.put(raw); reference = `cas://${originalHash}`; }
  const savedChars = raw.length - candidate.length;
  return {
    mode: "terminal", applied: true, reason: `terminal output ${raw.length}->${candidate.length} chars (${pct(raw.length, candidate.length)}% saved)`,
    originalChars: raw.length, outputChars: candidate.length, savedChars, savedPct: pct(raw.length, candidate.length),
    transforms: Array.from(new Set(transforms)), anchorsTotal: base.anchorsTotal, anchorsKept: base.anchorsKept,
    originalHash, reference, storedOriginal: !!opts.store, output: candidate,
    estimatedTokensSaved: Math.max(0, estimateTokens(raw.length, charsPerToken) - estimateTokens(candidate.length, charsPerToken)),
  };
}

export interface JsonProjectionOptions {
  paths: string[];
  maxArrayItems?: number;
  allowSensitiveFields?: boolean;
}

function pickPath(value: any, segments: string[], present: Set<string>): any {
  if (segments.length === 0) return value;
  if (value === null || value === undefined || typeof value !== "object") return undefined;
  const seg = segments[0]!;
  const rest = segments.slice(1);
  if (seg.endsWith("[]")) {
    const key = seg.slice(0, -2);
    const arr = value[key];
    present.add(key);
    if (!Array.isArray(arr)) return undefined;
    return arr.map((item) => pickPath(item, rest, present));
  }
  if (seg === "*" && Array.isArray(value)) return value.map((item) => pickPath(item, rest, present));
  if (seg === "*" && value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) { const v = pickPath(value[k], rest, present); if (v !== undefined) out[k] = v; }
    return out;
  }
  if (!(seg in value)) return undefined;
  present.add(seg);
  const picked = pickPath(value[seg], rest, present);
  if (picked === undefined) return undefined;
  return { [seg]: picked };
}

function mergePicked(target: any, source: any): any {
  if (source === undefined) return target;
  if (Array.isArray(source)) return source.map((s) => mergePicked(Array.isArray(target) ? [] : {}, s));
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const out = target && typeof target === "object" && !Array.isArray(target) ? target : {};
    for (const [k, v] of Object.entries(source)) {
      if (k in out) out[k] = mergePicked(out[k], v);
      else out[k] = v;
    }
    return out;
  }
  return source;
}

function sanitizeSensitive(value: any, allowSensitiveFields: boolean): { value: any; redacted: number } {
  if (allowSensitiveFields) return { value, redacted: 0 };
  if (Array.isArray(value)) {
    let redacted = 0; const out = value.map((v) => { const r = sanitizeSensitive(v, false); redacted += r.redacted; return r.value; });
    return { value: out, redacted };
  }
  if (value && typeof value === "object") {
    let redacted = 0; const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) { redacted++; continue; }
      const r = sanitizeSensitive(v, false); redacted += r.redacted; out[k] = r.value;
    }
    return { value: out, redacted };
  }
  return { value, redacted: 0 };
}

export function projectStructuredValue(value: unknown, opts: JsonProjectionOptions): { ok: boolean; value: unknown; missingPaths: string[]; redactedSensitiveKeys: number } {
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) return { ok: false, value: undefined, missingPaths: [], redactedSensitiveKeys: 0 };
  let merged: any = {};
  const missingPaths: string[] = [];
  for (const p of opts.paths) {
    const present = new Set<string>();
    const picked = pickPath(value, p.split(".").filter(Boolean), present);
    if (picked === undefined) missingPaths.push(p); else merged = mergePicked(merged, picked);
  }
  // support maxArrayItems truncation notice retained only when requested and arrays exceed cap
  if (typeof opts.maxArrayItems === "number" && opts.maxArrayItems >= 0) {
    const cap = (v: any): any => {
      if (Array.isArray(v)) return v.slice(0, opts.maxArrayItems).map(cap);
      if (v && typeof v === "object") { const o: any = {}; for (const [k, x] of Object.entries(v)) o[k] = cap(x); return o; }
      return v;
    };
    merged = cap(merged);
  }
  const clean = sanitizeSensitive(merged, opts.allowSensitiveFields === true);
  return { ok: true, value: clean.value, missingPaths, redactedSensitiveKeys: clean.redacted };
}

export function optimizeStructuredResult(text: string, opts: TerminalOptimizeOptions & { projection: JsonProjectionOptions }): OptimizedToolOutput {
  const raw = String(text ?? "");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return optimizeTerminalOutput(raw, opts); }
  const projected = projectStructuredValue(parsed, opts.projection);
  const fail = (reason: string): OptimizedToolOutput => ({
    mode: "json-projection", applied: false, reason, originalChars: raw.length, outputChars: raw.length, savedChars: 0, savedPct: 0, transforms: [],
    anchorsTotal: 0, anchorsKept: 0, originalHash: null, reference: null, storedOriginal: false, output: raw, estimatedTokensSaved: 0,
    redactedSensitiveKeys: projected.redactedSensitiveKeys, missingPaths: projected.missingPaths,
  });
  if (!projected.ok) return fail("no projection paths provided");
  const candidate = JSON.stringify(projected.value);
  if (candidate === undefined || candidate.length >= raw.length) return fail("projection did not reduce size; original kept");
  if (opts.verify && opts.verify(candidate, raw) !== true) return fail("verifier rejected projected output; reverted to original");
  let originalHash: string | null = null; let reference: string | null = null;
  if (opts.store) { originalHash = opts.store.put(raw); reference = `cas://${originalHash}`; }
  const charsPerToken = opts.charsPerToken ?? 4;
  return {
    mode: "json-projection", applied: true, reason: `JSON projection ${raw.length}->${candidate.length} chars (${pct(raw.length, candidate.length)}% saved)`,
    originalChars: raw.length, outputChars: candidate.length, savedChars: raw.length - candidate.length, savedPct: pct(raw.length, candidate.length),
    transforms: ["json-field-projection", ...(projected.redactedSensitiveKeys > 0 ? ["sensitive-key-redaction"] : [])],
    anchorsTotal: 0, anchorsKept: 0, originalHash, reference, storedOriginal: !!opts.store, output: candidate,
    estimatedTokensSaved: Math.max(0, estimateTokens(raw.length, charsPerToken) - estimateTokens(candidate.length, charsPerToken)),
    redactedSensitiveKeys: projected.redactedSensitiveKeys, missingPaths: projected.missingPaths,
  };
}

export function optimizeToolResult(text: string, opts: TerminalOptimizeOptions & { projection?: JsonProjectionOptions } = {}): OptimizedToolOutput {
  if (opts.projection) return optimizeStructuredResult(text, { ...opts, projection: opts.projection });
  return optimizeTerminalOutput(text, opts);
}

export function restoreOriginalToolOutput(store: ContentAddressableStore, hashOrReference: string): string {
  return expandStoredCompression(store, hashOrReference);
}

export interface CacheCompressionDecisionInput {
  cachedPrefixTokens: number;
  uncachedTokens: number;
  savedTokens: number;
  /** Optional explicit split of where the saved tokens come from (prefix vs uncached). */
  savedPrefixTokens?: number;
  savedUncachedTokens?: number;
  remainingTurns?: number;
  pricing: CachePricing;
}
export interface CacheCompressionDecision {
  decision: "compress" | "keep_cache" | "no_saving" | "pricing_unknown";
  keepCacheCostUsd: number | null;
  compressCostUsd: number | null;
  deltaUsd: number | null;
  reason: string;
  tokenReductionOnly: boolean;
  pricingBasis: "catalog-list-price-proxy";
}

/** WP794/WP853: never modify a warm cached prefix if cache-read advantage outweighs compression saving. */
export function decideCacheStableCompression(input: CacheCompressionDecisionInput): CacheCompressionDecision {
  const p = input.pricing;
  const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
  if (!finite(p.inputPerMillionUsd) || !finite(p.cacheReadPerMillionUsd)) return { decision: "pricing_unknown", keepCacheCostUsd: null, compressCostUsd: null, deltaUsd: null, reason: "prompt/cache pricing unknown; cannot claim dollar saving", tokenReductionOnly: true, pricingBasis: "catalog-list-price-proxy" };
  const prefix = Math.max(0, input.cachedPrefixTokens); const uncached = Math.max(0, input.uncachedTokens); const saved = Math.max(0, input.savedTokens); const turns = Math.max(1, Math.floor(input.remainingTurns ?? 2));
  const writePrice = finite(p.cacheWritePerMillionUsd) ? p.cacheWritePerMillionUsd : p.inputPerMillionUsd;
  if (saved <= 0) return { decision: "no_saving", keepCacheCostUsd: 0, compressCostUsd: 0, deltaUsd: 0, reason: "no token saving", tokenReductionOnly: true, pricingBasis: "catalog-list-price-proxy" };
  const savedPrefix = typeof input.savedPrefixTokens === "number" || typeof input.savedUncachedTokens === "number"
    ? Math.max(0, Math.min(prefix, input.savedPrefixTokens ?? 0))
    : Math.min(saved, prefix);
  const savedUncached = typeof input.savedUncachedTokens === "number"
    ? Math.max(0, Math.min(uncached, input.savedUncachedTokens))
    : Math.max(0, Math.min(uncached, saved - savedPrefix));
  const newPrefix = prefix - savedPrefix; const newUncached = uncached - savedUncached;
  // keep = warm cache read on existing prefix for each remaining turn + full input price for uncached content.
  const keepCost = (turns * (prefix * p.cacheReadPerMillionUsd + uncached * p.inputPerMillionUsd)) / 1_000_000;
  // compress: changed prefix loses warm cache on first remaining turn (cache-miss/write price) then cacheRead again; uncached savings pay input price.
  const firstTurn = savedPrefix > 0
    ? (newPrefix * writePrice + newUncached * p.inputPerMillionUsd) / 1_000_000
    : (prefix * p.cacheReadPerMillionUsd + newUncached * p.inputPerMillionUsd) / 1_000_000;
  const laterTurn = (newPrefix * p.cacheReadPerMillionUsd + newUncached * p.inputPerMillionUsd) / 1_000_000;
  const compressCost = firstTurn + (turns - 1) * laterTurn;
  const delta = Number((keepCost - compressCost).toFixed(10));
  const keepUsd = Number(keepCost.toFixed(10)); const compressUsd = Number(compressCost.toFixed(10));
  if (delta <= 1e-12) return { decision: savedPrefix > 0 ? "keep_cache" : "no_saving", keepCacheCostUsd: keepUsd, compressCostUsd: compressUsd, deltaUsd: delta, reason: savedPrefix > 0 ? "modifying warm cached prefix costs more than compression saving; keep cache stable" : "no list-price savings at current pricing (tokens only)", tokenReductionOnly: true, pricingBasis: "catalog-list-price-proxy" };
  return { decision: "compress", keepCacheCostUsd: keepUsd, compressCostUsd: compressUsd, deltaUsd: delta, reason: `compression projected list-price delta $${delta} over ${turns} turn(s)`, tokenReductionOnly: false, pricingBasis: "catalog-list-price-proxy" };
}

export function originalHashOf(text: string): string { return sha256Hex(text); }
