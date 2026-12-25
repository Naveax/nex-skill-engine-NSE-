/**
 * V10 WP84-WP110: deterministic-first zero-waste engine.
 * Computation elimination, no-op detection, semantic task reuse, verified solution cache,
 * negative knowledge cache, content-addressed artifact store, template library, algorithmic
 * synthesis, avoided-call ledger and zero-waste gate. Pure/offline engine (no model calls);
 * opt-in via V10 feature flags (default OFF).
 */
import { createHash } from "node:crypto";

export function hashText(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function normalizePrompt(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").replace(/[^a-z0-9 _.,:;/(){}[\]<>=-]/g, "").trim();
}

export function shingles(text: string, k = 3): Set<string> {
  const words = normalizePrompt(text).split(" ").filter(Boolean);
  const out = new Set<string>();
  if (!words.length) return out;
  if (words.length <= k) { out.add(words.join(" ")); return out; }
  for (let i = 0; i + k <= words.length; i++) out.add(words.slice(i, i + k).join(" "));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface ArtifactStoreStats { puts: number; deduped: number; bytesStored: number; logicalBytes: number; gets: number; misses: number }

export class ContentAddressableArtifactStore {
  private blobs = new Map<string, { content: string; bytes: number; refs: number }>();
  readonly stats: ArtifactStoreStats = { puts: 0, deduped: 0, bytesStored: 0, logicalBytes: 0, gets: 0, misses: 0 };
  put(content: string): { hash: string; deduped: boolean; bytes: number } {
    const hash = hashText(content);
    const bytes = Buffer.byteLength(content, "utf8");
    this.stats.puts++;
    this.stats.logicalBytes += bytes;
    const existing = this.blobs.get(hash);
    if (existing) { existing.refs++; this.stats.deduped++; return { hash, deduped: true, bytes }; }
    this.blobs.set(hash, { content, bytes, refs: 1 });
    this.stats.bytesStored += bytes;
    return { hash, deduped: false, bytes };
  }
  get(hash: string): string | null {
    this.stats.gets++;
    const b = this.blobs.get(hash);
    if (!b) { this.stats.misses++; return null; }
    return b.content;
  }
  has(hash: string): boolean { return this.blobs.has(hash); }
  size(): number { return this.blobs.size; }
}

export interface VerifiedSolutionEntry {
  fingerprint: string;
  taskSignature: string;
  solutionRef: string; // artifact hash
  verifierEvidence: string;
  verified: true;
  model?: string;
  costUsd: number;
  tokens: number;
  createdAt: number;
  reuseCount: number;
  tags: string[];
}

export interface VerifiedSolutionLookup { hit: boolean; entry?: VerifiedSolutionEntry; kind?: "exact" | "semantic"; similarity?: number; avoidedCalls: number; avoidedCostUsd: number }

export class VerifiedSolutionCache {
  private exact = new Map<string, VerifiedSolutionEntry>();
  private entries: VerifiedSolutionEntry[] = [];
  private shingleCache = new Map<string, Set<string>>();
  constructor(private opts: { semanticThreshold?: number; now?: () => number } = {}) {}
  private now() { return (this.opts.now ?? Date.now)(); }
  register(input: { taskSignature: string; prompt: string; solutionRef: string; verifierEvidence: string; verified: boolean; model?: string; costUsd?: number; tokens?: number; tags?: string[] }): VerifiedSolutionEntry | null {
    // Only verified solutions may enter the cache; unverified artifacts are rejected.
    if (!input.verified || !input.verifierEvidence.trim() || !input.solutionRef) return null;
    const fingerprint = hashText(`${normalizePrompt(input.taskSignature)}\n${input.solutionRef}`);
    if (this.exact.has(fingerprint)) return this.exact.get(fingerprint)!;
    const entry: VerifiedSolutionEntry = {
      fingerprint, taskSignature: input.taskSignature, solutionRef: input.solutionRef, verifierEvidence: input.verifierEvidence, verified: true,
      ...(input.model ? { model: input.model } : {}), costUsd: input.costUsd ?? 0, tokens: input.tokens ?? 0,
      createdAt: this.now(), reuseCount: 0, tags: input.tags ?? [],
    };
    this.exact.set(fingerprint, entry);
    this.entries.push(entry);
    return entry;
  }
  lookup(taskSignature: string, opts: { semantic?: boolean; threshold?: number } = {}): VerifiedSolutionLookup {
    const norm = normalizePrompt(taskSignature);
    const exactEntry = this.entries.find((e) => normalizePrompt(e.taskSignature) === norm);
    if (exactEntry) { exactEntry.reuseCount++; return { hit: true, entry: exactEntry, kind: "exact", similarity: 1, avoidedCalls: 1, avoidedCostUsd: exactEntry.costUsd }; }
    if (opts.semantic === false) return { hit: false, avoidedCalls: 0, avoidedCostUsd: 0 };
    const threshold = opts.threshold ?? this.opts.semanticThreshold ?? 0.92;
    let best: { entry: VerifiedSolutionEntry; sim: number } | null = null;
    let qs = this.shingleCache.get(norm);
    if (!qs) { qs = shingles(norm); this.shingleCache.set(norm, qs); }
    for (const e of this.entries) {
      const ek = normalizePrompt(e.taskSignature);
      let es = this.shingleCache.get(ek);
      if (!es) { es = shingles(ek); this.shingleCache.set(ek, es); }
      const sim = jaccard(qs, es);
      if (sim >= threshold && (!best || sim > best.sim || (sim === best.sim && e.reuseCount > best.entry.reuseCount))) best = { entry: e, sim };
    }
    if (!best) return { hit: false, avoidedCalls: 0, avoidedCostUsd: 0 };
    best.entry.reuseCount++;
    return { hit: true, entry: best.entry, kind: "semantic", similarity: Number(best.sim.toFixed(4)), avoidedCalls: 1, avoidedCostUsd: best.entry.costUsd };
  }
  list(): VerifiedSolutionEntry[] { return [...this.entries]; }
  size(): number { return this.entries.length; }
}

export interface NegativeKnowledgeEntry {
  signature: string;
  model: string;
  errorClass: string;
  failureSignature: string;
  attempts: number;
  lastSeen: number;
  advice: string;
  avoidForSimilar: boolean;
}

export class NegativeKnowledgeCache {
  private entries = new Map<string, NegativeKnowledgeEntry>();
  constructor(private now: () => number = Date.now) {}
  record(input: { taskSignature: string; model: string; errorClass: string; failureSignature?: string; advice?: string; avoidForSimilar?: boolean }): NegativeKnowledgeEntry {
    const key = `${normalizePrompt(input.taskSignature)}\n${input.model}\n${input.errorClass}\n${input.failureSignature ?? ""}`;
    const existing = this.entries.get(key);
    if (existing) { existing.attempts++; existing.lastSeen = this.now(); return existing; }
    const entry: NegativeKnowledgeEntry = {
      signature: key, model: input.model, errorClass: input.errorClass, failureSignature: input.failureSignature ?? "", attempts: 1,
      lastSeen: this.now(), advice: input.advice ?? `avoid repeating ${input.model} under ${input.errorClass}`, avoidForSimilar: input.avoidForSimilar ?? false,
    };
    this.entries.set(key, entry);
    return entry;
  }
  check(input: { taskSignature: string; model: string; errorClass?: string }): { blocked: boolean; entry?: NegativeKnowledgeEntry; reason: string } {
    for (const e of this.entries.values()) {
      if (e.model !== input.model) continue;
      if (input.errorClass && e.errorClass !== input.errorClass) continue;
      if (normalizePrompt(e.signature.split("\n")[0]) === normalizePrompt(input.taskSignature)) {
        return { blocked: true, entry: e, reason: `known failure (${e.attempts}x): ${e.advice}` };
      }
    }
    return { blocked: false, reason: "no matching negative knowledge" };
  }
  list(): NegativeKnowledgeEntry[] { return Array.from(this.entries.values()); }
  size(): number { return this.entries.size; }
}

export interface TemplateEntry { id: string; signature: string; slots: string[]; template: string; reuseCount: number }
export class TemplateLibrary {
  private templates = new Map<string, TemplateEntry>();
  register(input: { id: string; signature: string; template: string; slots?: string[] }): TemplateEntry {
    const slots = input.slots ?? Array.from(new Set(Array.from(input.template.matchAll(/\{\{(\w+)\}\}/g)).map((m) => m[1])));
    const entry = this.templates.get(input.id) ?? { id: input.id, signature: input.signature, slots, template: input.template, reuseCount: 0 };
    entry.signature = input.signature; entry.template = input.template; entry.slots = slots;
    this.templates.set(input.id, entry);
    return entry;
  }
  find(signature: string): TemplateEntry[];
  find(signature: string, opts: { semantic?: boolean; threshold?: number }): TemplateEntry[];
  find(signature: string, opts: { semantic?: boolean; threshold?: number } = {}): TemplateEntry[] {
    const norm = normalizePrompt(signature);
    const qs = shingles(norm);
    const out: TemplateEntry[] = [];
    for (const t of this.templates.values()) {
      if (normalizePrompt(t.signature) === norm) { out.push(t); continue; }
      if (opts.semantic !== false && jaccard(qs, shingles(t.signature)) >= (opts.threshold ?? 0.9)) out.push(t);
    }
    return out;
  }
  instantiate(id: string, values: Record<string, string | number>): { ok: boolean; text?: string; missing: string[] } {
    const t = this.templates.get(id);
    if (!t) return { ok: false, missing: ["template"] };
    const missing = t.slots.filter((s) => values[s] === undefined);
    if (missing.length) return { ok: false, missing };
    let text = t.template;
    for (const s of t.slots) text = text.replaceAll(`{{${s}}}`, String(values[s]));
    t.reuseCount++;
    return { ok: true, text, missing: [] };
  }
  list(): TemplateEntry[] { return Array.from(this.templates.values()); }
}

export type DeterministicOp = "hash" | "json_validate" | "json_format" | "sort_unique" | "text_stats" | "dedupe_stable" | "sum_integers";
export interface SynthesisResult { supported: boolean; op?: DeterministicOp; output?: unknown; note: string; modelCallsAvoided: number }

/** Small deterministic synthesizer: exact local computation for common operations. */
export function synthesizeDeterministic(op: string, input: unknown): SynthesisResult {
  const unsupported = (note: string): SynthesisResult => ({ supported: false, note, modelCallsAvoided: 0, });
  try {
    switch (op) {
      case "hash": return { supported: true, op, output: hashText(String(input)), note: "sha256 computed locally", modelCallsAvoided: 1 };
      case "json_validate": {
        const text = typeof input === "string" ? input : JSON.stringify(input);
        try { JSON.parse(text); return { supported: true, op: "json_validate", output: { valid: true }, note: "JSON validated deterministically", modelCallsAvoided: 1 }; }
        catch (e: any) { return { supported: true, op: "json_validate", output: { valid: false, error: String(e?.message ?? e) }, note: "invalid JSON detected deterministically", modelCallsAvoided: 1 }; }
      }
      case "json_format": {
        const obj = typeof input === "string" ? JSON.parse(input) : input;
        return { supported: true, op: "json_format", output: JSON.stringify(obj, null, 2), note: "canonical JSON formatting", modelCallsAvoided: 1 };
      }
      case "sort_unique": {
        if (!Array.isArray(input)) return unsupported("sort_unique expects an array");
        const sorted = Array.from(new Set(input.map((x) => JSON.stringify(x)))).map((s) => JSON.parse(s)).sort((a, b) => String(a).localeCompare(String(b)));
        return { supported: true, op, output: sorted, note: "sorted unique values deterministically", modelCallsAvoided: 1 };
      }
      case "dedupe_stable": {
        if (!Array.isArray(input)) return unsupported("dedupe_stable expects an array");
        const seen = new Set<string>(); const out: unknown[] = [];
        for (const x of input) { const k = JSON.stringify(x); if (!seen.has(k)) { seen.add(k); out.push(x); } }
        return { supported: true, op, output: out, note: "stable dedupe deterministically", modelCallsAvoided: 1 };
      }
      case "sum_integers": {
        const vals = Array.isArray(input) ? input : String(input).split(/[\s,]+/).filter(Boolean).map(Number);
        if (vals.some((v) => typeof v !== "number" || !Number.isFinite(v))) return unsupported("non-numeric input");
        return { supported: true, op, output: (vals as number[]).reduce((a, b) => a + b, 0), note: "integer sum computed locally", modelCallsAvoided: 1 };
      }
      case "text_stats": {
        const s = String(input ?? "");
        return { supported: true, op, output: { chars: s.length, words: s.split(/\s+/).filter(Boolean).length, lines: s ? s.split(/\r?\n/).length : 0 }, note: "text statistics computed locally", modelCallsAvoided: 1 };
      }
      default: return unsupported(`no deterministic synthesizer for ${op}`);
    }
  } catch (e: any) {
    return { supported: false, note: `synthesis error: ${String(e?.message ?? e)}`, modelCallsAvoided: 0 };
  }
}

export function detectNoOp(beforeHash: string, afterHash: string, changedFiles: string[] = []): { noOp: boolean; reason: string; avoidedCalls: number } {
  if (beforeHash === afterHash && changedFiles.length === 0) return { noOp: true, reason: "workspace unchanged: identical before/after hash and no changed files", avoidedCalls: 1 };
  return { noOp: false, reason: "changes detected", avoidedCalls: 0 };
}

export interface WasteEvaluationInput {
  taskSignature: string;
  prompt?: string;
  repoHash?: string;
  estimatedCostUsd?: number;
  estimatedTokens?: number;
  deterministicOp?: string;
  deterministicInput?: unknown;
  model?: string;
  errorClass?: string;
  beforeHash?: string;
  afterHash?: string;
  changedFiles?: string[];
  allowModelCall?: boolean;
}

export interface WasteDecision {
  action: "reuse_verified" | "negative_skip" | "deterministic_synthesis" | "noop" | "model_call";
  reason: string;
  avoidedModelCalls: number;
  avoidedCostUsd: number;
  avoidedTokens: number;
  detail?: unknown;
}

export interface WasteLedgerRow { at: number; taskSignature: string; action: WasteDecision["action"]; avoidedCalls: number; avoidedCostUsd: number; avoidedTokens: number; reason: string }

export class ZeroWasteEngine {
  readonly artifacts = new ContentAddressableArtifactStore();
  readonly solutions: VerifiedSolutionCache;
  readonly negative: NegativeKnowledgeCache;
  readonly templates = new TemplateLibrary();
  readonly ledger: WasteLedgerRow[] = [];
  private now: () => number;
  constructor(opts: { semanticThreshold?: number; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.solutions = new VerifiedSolutionCache({ semanticThreshold: opts.semanticThreshold, now: this.now });
    this.negative = new NegativeKnowledgeCache(this.now);
  }
  decide(input: WasteEvaluationInput): WasteDecision {
    const estCost = input.estimatedCostUsd ?? 0;
    const estTokens = input.estimatedTokens ?? 0;
    const key = input.repoHash ? `${input.taskSignature}\n${input.repoHash}` : input.taskSignature;
    const finish = (d: WasteDecision): WasteDecision => {
      this.ledger.push({ at: this.now(), taskSignature: input.taskSignature, action: d.action, avoidedCalls: d.avoidedModelCalls, avoidedCostUsd: d.avoidedCostUsd, avoidedTokens: d.avoidedTokens, reason: d.reason });
      return d;
    };
    // 1) no-op detection
    if (input.beforeHash && input.afterHash && detectNoOp(input.beforeHash, input.afterHash, input.changedFiles ?? []).noOp) {
      return finish({ action: "noop", reason: "no-op: workspace unchanged; skip re-computation/verification", avoidedModelCalls: 1, avoidedCostUsd: estCost, avoidedTokens: estTokens });
    }
    // 2) verified solution / semantic reuse first (zero-waste priority)
    const hit = this.solutions.lookup(key, { semantic: true });
    if (hit.hit) {
      return finish({ action: "reuse_verified", reason: `verified solution cache hit (${hit.kind}, sim=${hit.similarity})`, avoidedModelCalls: hit.avoidedCalls, avoidedCostUsd: estCost, avoidedTokens: estTokens, detail: { fingerprint: hit.entry?.fingerprint, evidence: hit.entry?.verifierEvidence } });
    }
    // 3) negative knowledge (avoid known failing repeated call)
    if (input.model) {
      const neg = this.negative.check({ taskSignature: key, model: input.model, errorClass: input.errorClass });
      if (neg.blocked) return finish({ action: "negative_skip", reason: neg.reason, avoidedModelCalls: 1, avoidedCostUsd: estCost, avoidedTokens: estTokens, detail: { signature: neg.entry?.signature, advice: neg.entry?.advice } });
    }
    // 4) deterministic synthesis
    if (input.deterministicOp) {
      const syn = synthesizeDeterministic(input.deterministicOp, input.deterministicInput);
      if (syn.supported) return finish({ action: "deterministic_synthesis", reason: syn.note, avoidedModelCalls: syn.modelCallsAvoided, avoidedCostUsd: estCost, avoidedTokens: estTokens, detail: { op: syn.op, output: syn.output } });
    }
    // 5) model call (no waste elimination applies)
    return finish({ action: "model_call", reason: "no verified cache, negative skip, no-op, or deterministic path applies", avoidedModelCalls: 0, avoidedCostUsd: 0, avoidedTokens: 0 });
  }
  stats() {
    const s = { evaluated: this.ledger.length, avoidedCalls: 0, avoidedCostUsd: 0, avoidedTokens: 0, byAction: {} as Record<string, number> };
    for (const r of this.ledger) {
      s.avoidedCalls += r.avoidedCalls; s.avoidedCostUsd += r.avoidedCostUsd; s.avoidedTokens += r.avoidedTokens;
      s.byAction[r.action] = (s.byAction[r.action] ?? 0) + 1;
    }
    s.avoidedCostUsd = Number(s.avoidedCostUsd.toFixed(6));
    return s;
  }
  /** Zero-waste gate: all repeat/duplicate work must be eliminated and cache only holds verified entries. */
  gate(): { pass: boolean; reasons: string[]; stats: ReturnType<ZeroWasteEngine["stats"]> } {
    const reasons: string[] = [];
    const s = this.stats();
    for (const e of this.solutions.list()) if (!e.verified || !e.verifierEvidence.trim()) reasons.push(`unverified entry in solution cache: ${e.fingerprint}`);
    for (const r of this.ledger) {
      if (r.action === "model_call" && r.avoidedCalls > 0) reasons.push("model_call row records avoided calls");
    }
    return { pass: reasons.length === 0, reasons, stats: s };
  }
}
