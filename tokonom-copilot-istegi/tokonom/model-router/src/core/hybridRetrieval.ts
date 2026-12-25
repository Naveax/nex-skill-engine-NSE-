/**
 * V9 WP08: opt-in hybrid repository retrieval:
 *   lexical (BM25) + local semantic embeddings (pluggable; hash fallback or local llama-server)
 *   + AST-ish symbols + dependency graph + path terms + git diff + freshness + reranking.
 * Incremental/content-hash embedding cache avoids recomputing embeddings for unchanged chunks.
 * No network calls except an explicitly configured localhost embedding server.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";

export interface EmbeddingProvider {
  id: string;
  dimensions: number;
  embed(texts: string[], kind: "document" | "query"): Promise<number[][]>;
  close?(): Promise<void> | void;
}

function fnv1a(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function tokenizeCode(text: string): string[] {
  const out: string[] = [];
  const raw = String(text ?? "");
  // Split identifiers on camelCase, snake_case, punctuation.
  const spaced = raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  for (const m of spaced.matchAll(/[a-z0-9_]{2,}/g)) {
    const t = m[0];
    out.push(t);
    if (t.includes("_")) for (const p of t.split("_")) if (p.length >= 2) out.push(p);
  }
  return out;
}

/** Deterministic local feature-hashing embedder (no model files needed). Useful as fallback/tests. */
export function createHashEmbedder(dimensions = 256): EmbeddingProvider {
  return {
    id: `hash-embed-v1-${dimensions}`,
    dimensions,
    async embed(texts: string[], kind: "document" | "query"): Promise<number[][]> {
      return texts.map((text) => {
        const v = new Array<number>(dimensions).fill(0);
        const toks = tokenizeCode(text);
        for (let i = 0; i < toks.length; i++) {
          const t = toks[i];
          const h = fnv1a(`${kind}:${t}`);
          v[h % dimensions] += ((h >>> 16) & 1) ? 1 : -1;
          if (i + 1 < toks.length) {
            const hb = fnv1a(`${kind}:${t}_${toks[i + 1]}`);
            v[hb % dimensions] += (((hb >>> 16) & 1) ? 1 : -1) * 0.5;
          }
        }
        const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
        return v.map((x) => x / norm);
      });
    },
  };
}

export interface LlamaEmbedderOptions {
  serverPath: string;
  modelPath: string;
  port?: number;
  threads?: number;
  contextSize?: number;
  startupTimeoutMs?: number;
  dimensions?: number;
  id?: string;
}

/** Start a local llama-server embedding endpoint and return an EmbeddingProvider that closes it on close(). */
export async function createLlamaEmbedder(opts: LlamaEmbedderOptions): Promise<EmbeddingProvider & { close: () => Promise<void> }> {
  if (!existsSync(opts.serverPath) || !existsSync(opts.modelPath)) throw new Error("llama-server or embedding model missing");
  const port = opts.port ?? 18110;
  const base = `http://127.0.0.1:${port}`;
  const existing = await fetch(`${base}/health`).then((r) => r.ok).catch(() => false);
  let child: ReturnType<typeof spawn> | null = null;
  const kill = () => {
    if (!child) return;
    try {
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill("SIGKILL");
    } catch { /* ignore */ }
    child = null;
  };
  if (!existing) {
    child = spawn(opts.serverPath, ["-m", opts.modelPath, "--embedding", "--pooling", "mean", "-c", String(opts.contextSize ?? 2048), "--host", "127.0.0.1", "--port", String(port), "-t", String(opts.threads ?? 6)], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    let up = false;
    const deadline = Date.now() + (opts.startupTimeoutMs ?? 45_000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      if (await fetch(`${base}/health`).then((r) => r.ok).catch(() => false)) { up = true; break; }
    }
    if (!up) { kill(); throw new Error("local embedding server did not become healthy"); }
  }
  let dims = opts.dimensions ?? 768;
  let probed = false;
  return {
    id: opts.id ?? "nomic-embed-text-v1.5-Q8_0-local",
    get dimensions() { return dims; },
    async embed(texts: string[], kind: "document" | "query"): Promise<number[][]> {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 16) {
        const batch = texts.slice(i, i + 16).map((t) => `${kind === "query" ? "search_query" : "search_document"}: ${t.slice(0, 8000)}`);
        const r = await fetch(`${base}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: batch }) });
        if (!r.ok) throw new Error(`local embedding HTTP ${r.status}`);
        const j: any = await r.json();
        for (const d of j.data ?? []) { out.push(d.embedding as number[]); if (!probed && Array.isArray(d.embedding)) { dims = d.embedding.length; probed = true; } }
      }
      return out;
    },
    async close() { kill(); },
  };
}

export interface EmbeddingCache {
  modelId: string;
  dimensions: number;
  entries: Record<string, number[]>;
}

export function loadEmbeddingCache(path: string, modelId: string, dimensions: number): EmbeddingCache {
  if (existsSync(path)) {
    try {
      const j = JSON.parse(readFileSync(path, "utf8"));
      if (j && j.modelId === modelId && j.dimensions === dimensions && j.entries && typeof j.entries === "object") return j as EmbeddingCache;
    } catch { /* corrupt cache -> rebuild */ }
  }
  return { modelId, dimensions, entries: {} };
}

export function saveEmbeddingCache(path: string, cache: EmbeddingCache): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cache), "utf8");
}

export function contentHash(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }

export interface EmbedWithCacheResult {
  vectors: number[][];
  cacheHits: number;
  cacheMisses: number;
  cache: EmbeddingCache;
}

export async function embedWithCache(texts: string[], kind: "document" | "query", embedder: EmbeddingProvider, cache: EmbeddingCache): Promise<EmbedWithCacheResult> {
  if (cache.modelId !== embedder.id || cache.dimensions !== embedder.dimensions) throw new Error("embedding cache model/dimension mismatch");
  const keys = texts.map((t) => contentHash(`${kind}\u0000${t}`));
  const missing: Array<{ idx: number; text: string; key: string }> = [];
  let hits = 0;
  const vectors: number[][] = new Array(texts.length);
  for (let i = 0; i < texts.length; i++) {
    const cached = cache.entries[keys[i]];
    if (cached && Array.isArray(cached)) { vectors[i] = cached; hits++; }
    else missing.push({ idx: i, text: texts[i], key: keys[i] });
  }
  const misses = missing.length;
  if (misses > 0) {
    const fresh = await embedder.embed(missing.map((m) => m.text), kind);
    if (fresh.length !== missing.length) throw new Error(`embedder returned ${fresh.length} vectors for ${missing.length} texts`);
    for (let j = 0; j < missing.length; j++) {
      const m = missing[j];
      cache.entries[m.key] = fresh[j];
      vectors[m.idx] = fresh[j];
    }
    if (Object.keys(cache.entries).length > 20_000) {
      // bound cache size by dropping oldest-inserted keys
      const keysAll = Object.keys(cache.entries);
      for (const k of keysAll.slice(0, keysAll.length - 20_000)) delete cache.entries[k];
    }
  }
  return { vectors, cacheHits: hits, cacheMisses: misses, cache };
}

// ---------------- Repository indexing ----------------

const DEFAULT_IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".cache", ".bench_verify", "vendor", "target", "bin", "obj", ".venv", "__pycache__"]);
const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".py": "python", ".rs": "rust", ".cs": "csharp", ".cpp": "cpp", ".cc": "cpp", ".c": "c", ".h": "cpp", ".hpp": "cpp",
  ".json": "json", ".md": "markdown", ".txt": "text", ".yml": "yaml", ".yaml": "yaml", ".css": "css", ".html": "html", ".sql": "sql",
};
const TEXT_EXTS = new Set(Object.keys(LANGUAGE_BY_EXT));

export interface RepoChunk {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
  language: string;
  symbols: string[];
  imports: string[];
  pathTokens: string[];
  mtimeMs: number;
  tokens: string[];
  tokenFreq: Record<string, number>;
  embedding?: number[];
}

export interface RepoIndex {
  root: string;
  generatedAt: string;
  embedderId: string | null;
  embeddingsEnabled: boolean;
  chunks: RepoChunk[];
  docFreq: Record<string, number>;
  avgDocLen: number;
  fileHashes: Record<string, string>;
  dependencies: Record<string, string[]>;
  changedFiles: string[];
  stats: {
    files: number; chunks: number; embeddedChunks: number; cacheHits: number; cacheMisses: number; skippedFiles: number; ms: number;
    incremental: boolean; unchangedFiles: number; changedFilesDetected: string[];
  };
}

export interface IndexOptions {
  embedder?: EmbeddingProvider | null;
  cachePath?: string;
  previous?: RepoIndex | null;
  chunkLines?: number;
  overlapLines?: number;
  maxFileBytes?: number;
  ignoreDirs?: string[];
  changedFiles?: string[];
}

function walkFiles(root: string, ignore: Set<string>, maxFileBytes: number): { files: string[]; skipped: number } {
  const files: string[] = [];
  let skipped = 0;
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (ignore.has(e.name)) continue;
        walk(join(dir, e.name));
      } else if (e.isFile()) {
        const full = join(dir, e.name);
        const ext = extname(e.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) { skipped++; continue; }
        try { if (statSync(full).size > maxFileBytes) { skipped++; continue; } } catch { skipped++; continue; }
        files.push(full);
      }
    }
  };
  walk(root);
  return { files: files.sort(), skipped };
}

export function extractSymbols(text: string, language: string): string[] {
  const out = new Set<string>();
  const add = (s: string | undefined) => { if (s && s.length >= 2) out.add(s); };
  if (language === "python") {
    for (const m of text.matchAll(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm)) add(m[1]);
    for (const m of text.matchAll(/^\s*class\s+([A-Za-z_]\w*)/gm)) add(m[1]);
  } else if (language === "typescript" || language === "javascript") {
    for (const m of text.matchAll(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of text.matchAll(/\b(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of text.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) add(m[1]);
    for (const m of text.matchAll(/^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)) add(m[1]);
  } else if (language === "rust") {
    for (const m of text.matchAll(/\b(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/g)) add(m[1]);
    for (const m of text.matchAll(/\b(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/g)) add(m[1]);
  } else if (language === "csharp") {
    for (const m of text.matchAll(/\b(?:public|private|internal|protected)?\s*(?:static\s+|async\s+|sealed\s+|partial\s+)*(?:class|struct|interface|enum)\s+([A-Za-z_]\w*)/g)) add(m[1]);
    for (const m of text.matchAll(/\b(?:public|private|internal|protected)\s+(?:static\s+|async\s+|virtual\s+|override\s+)*[\w<>\[\], ?]+\s+([A-Za-z_]\w*)\s*\(/g)) add(m[1]);
  } else if (language === "cpp" || language === "c") {
    for (const m of text.matchAll(/\b(?:struct|class)\s+([A-Za-z_]\w*)/g)) add(m[1]);
    for (const m of text.matchAll(/^\s*(?:[\w:<>,&*]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/gm)) add(m[1]);
  }
  return Array.from(out).sort();
}

export function extractImports(text: string, language: string): string[] {
  const out = new Set<string>();
  if (language === "python") {
    for (const m of text.matchAll(/^\s*from\s+([.\w]+)\s+import\b/gm)) out.add(m[1]);
    for (const m of text.matchAll(/^\s*import\s+([.\w]+)/gm)) out.add(m[1]);
  } else if (language === "typescript" || language === "javascript") {
    for (const m of text.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) out.add(m[1]);
    for (const m of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) out.add(m[1]);
    for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.add(m[1]);
  } else if (language === "rust") {
    for (const m of text.matchAll(/^\s*(?:pub\s+)?use\s+([^;]+);/gm)) out.add(m[1].trim());
  } else if (language === "csharp") {
    for (const m of text.matchAll(/^\s*using\s+([\w.]+)\s*;/gm)) out.add(m[1]);
  } else if (language === "cpp" || language === "c") {
    for (const m of text.matchAll(/^\s*#include\s+[<"]([^>"]+)[>"]/gm)) out.add(m[1]);
  }
  return Array.from(out).sort();
}

export function gitChangedFiles(root: string): string[] {
  const changed = new Set<string>();
  try {
    const r1 = spawnSync("git", ["-C", root, "diff", "--name-only", "HEAD"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (r1.status === 0) for (const l of String(r1.stdout || "").split(/\r?\n/)) if (l.trim()) changed.add(l.trim().replace(/\\/g, "/"));
    const r2 = spawnSync("git", ["-C", root, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (r2.status === 0) for (const l of String(r2.stdout || "").split(/\r?\n/)) if (l.trim()) changed.add(l.trim().replace(/\\/g, "/"));
  } catch { /* non-git or git unavailable -> no changed files */ }
  return Array.from(changed).sort();
}

function resolveDependency(fromFile: string, spec: string, allFiles: Set<string>): string | null {
  const candidates: string[] = [];
  if (spec.startsWith(".")) {
    const base = join(dirname(fromFile), spec).replace(/\\/g, "/");
    candidates.push(base, base + ".ts", base + ".tsx", base + ".js", base + ".mjs", base + ".cjs", base + ".py", base + "/index.ts", base + "/index.js");
  } else if (/^[.\w]+$/.test(spec) && !spec.includes("/")) {
    const p = spec.replace(/\./g, "/");
    candidates.push(p + ".py", p + "/__init__.py", p + ".ts", p + ".js");
  }
  for (const c of candidates) {
    const clean = c.replace(/^\.\//, "");
    if (allFiles.has(clean)) return clean;
  }
  return null;
}

function chunkFile(rel: string, content: string, language: string, mtimeMs: number, chunkLines: number, overlap: number): RepoChunk[] {
  const lines = content.split(/\r?\n/);
  const chunks: RepoChunk[] = [];
  const step = Math.max(1, chunkLines - overlap);
  const pathTokens = tokenizeCode(rel);
  // For short files emit a single chunk; for long files use sliding windows.
  if (lines.length <= chunkLines) {
    const text = content.trimEnd();
    if (!text.trim()) return [];
    chunks.push(makeChunk(rel, 1, lines.length, text, language, mtimeMs, pathTokens));
    return chunks;
  }
  for (let start = 1; start <= lines.length; start += step) {
    const end = Math.min(lines.length, start + chunkLines - 1);
    const text = lines.slice(start - 1, end).join("\n");
    if (text.trim()) chunks.push(makeChunk(rel, start, end, text, language, mtimeMs, pathTokens));
    if (end >= lines.length) break;
  }
  return chunks;
}

function makeChunk(file: string, startLine: number, endLine: number, text: string, language: string, mtimeMs: number, pathTokens: string[]): RepoChunk {
  const symbols = extractSymbols(text, language);
  const imports = extractImports(text, language);
  const tokens = tokenizeCode(text);
  const tokenFreq: Record<string, number> = {};
  for (const t of tokens) tokenFreq[t] = (tokenFreq[t] ?? 0) + 1;
  return {
    id: `${file}:${startLine}-${endLine}`, file, startLine, endLine, text: text.slice(0, 24_000), hash: contentHash(text), language,
    symbols, imports, pathTokens, mtimeMs, tokens, tokenFreq,
  };
}

export async function indexRepository(root: string, opts: IndexOptions = {}): Promise<RepoIndex> {
  const started = performance.now();
  const absRoot = resolve(root);
  const ignore = new Set([...DEFAULT_IGNORE_DIRS, ...(opts.ignoreDirs ?? [])]);
  const { files, skipped } = walkFiles(absRoot, ignore, opts.maxFileBytes ?? 200_000);
  const chunkLines = opts.chunkLines ?? 45;
  const overlap = opts.overlapLines ?? 8;
  const prev = opts.previous ?? null;
  const prevByFile = new Map<string, RepoChunk[]>();
  if (prev) for (const c of prev.chunks) { const a = prevByFile.get(c.file); if (a) a.push(c); else prevByFile.set(c.file, [c]); }
  const embedder = opts.embedder ?? null;
  const cache = embedder ? loadEmbeddingCache(opts.cachePath ?? join(absRoot, ".mr-embed-cache.json"), embedder.id, embedder.dimensions) : null;
  if (embedder && cache && prev) {
    // Reuse previous in-memory embeddings as cache seeds when no disk cache exists.
    for (const c of prev.chunks) if (c.embedding) { const key = contentHash(`document\u0000${c.text}`); if (!cache.entries[key]) cache.entries[key] = c.embedding; }
  }
  const chunks: RepoChunk[] = [];
  const fileHashes: Record<string, string> = {};
  const relFiles: string[] = [];
  let unchangedFiles = 0;
  let embeddedChunks = 0, cacheHits = 0, cacheMisses = 0;
  const toEmbed: RepoChunk[] = [];
  for (const full of files) {
    const rel = relative(absRoot, full).replace(/\\/g, "/");
    relFiles.push(rel);
    let content: string;
    try { content = readFileSync(full, "utf8"); } catch { continue; }
    const fh = contentHash(content);
    fileHashes[rel] = fh;
    const language = LANGUAGE_BY_EXT[extname(full).toLowerCase()] ?? "text";
    const prevChunks = prevByFile.get(rel);
    if (prev && prev.fileHashes[rel] === fh && prevChunks?.length) {
      unchangedFiles++;
      chunks.push(...prevChunks);
      if (embedder) { for (const c of prevChunks) if (c.embedding) embeddedChunks++; }
      continue;
    }
    let mtimeMs = 0;
    try { mtimeMs = statSync(full).mtimeMs; } catch { /* ignore */ }
    const fileChunks = chunkFile(rel, content, language, mtimeMs, chunkLines, overlap);
    chunks.push(...fileChunks);
    if (embedder) for (const c of fileChunks) if (!c.embedding) toEmbed.push(c);
  }
  // Deduplicate chunks needing embeddings by hash so identical content is embedded once.
  if (embedder && cache && toEmbed.length) {
    const unique = new Map<string, RepoChunk[]>();
    for (const c of toEmbed) { const k = contentHash(`document\u0000${c.text}`); const a = unique.get(k); if (a) a.push(c); else unique.set(k, [c]); }
    const keys = Array.from(unique.keys());
    const texts = keys.map((k) => {
      const hash = k.split("\u0000")[1];
      return unique.get(k)![0].text;
    });
    const missingKeys: string[] = [];
    let hits = 0;
    for (let i = 0; i < keys.length; i++) {
      const v = cache.entries[keys[i]];
      if (v) { hits++; for (const c of unique.get(keys[i])!) { c.embedding = v; embeddedChunks++; } }
      else missingKeys.push(keys[i]);
    }
    cacheHits += hits;
    cacheMisses += missingKeys.length;
    if (missingKeys.length) {
      const missingTexts = missingKeys.map((k) => unique.get(k)![0].text);
      const fresh = await embedder.embed(missingTexts, "document");
      if (fresh.length !== missingKeys.length) throw new Error(`embedder returned ${fresh.length} vectors for ${missingKeys.length} chunks`);
      for (let i = 0; i < missingKeys.length; i++) {
        cache.entries[missingKeys[i]] = fresh[i];
        for (const c of unique.get(missingKeys[i])!) { c.embedding = fresh[i]; embeddedChunks++; }
      }
      if (opts.cachePath) saveEmbeddingCache(opts.cachePath, cache);
    } else if (opts.cachePath) saveEmbeddingCache(opts.cachePath, cache);
  }
  // Drop cached embeddings for chunks that were removed? Keep cache bounded.
  const docFreq: Record<string, number> = {};
  let totalLen = 0;
  for (const c of chunks) {
    totalLen += c.tokens.length;
    for (const t of Object.keys(c.tokenFreq)) docFreq[t] = (docFreq[t] ?? 0) + 1;
  }
  const allFiles = new Set(relFiles);
  const dependencies: Record<string, string[]> = {};
  for (const rel of relFiles) {
    const deps = new Set<string>();
    for (const c of chunks.filter((x) => x.file === rel)) for (const spec of c.imports) { const r = resolveDependency(rel, spec, allFiles); if (r) deps.add(r); }
    dependencies[rel] = Array.from(deps).sort();
  }
  const changed = opts.changedFiles ?? gitChangedFiles(absRoot);
  const ms = Math.round(performance.now() - started);
  return {
    root: absRoot, generatedAt: new Date().toISOString(), embedderId: embedder?.id ?? null, embeddingsEnabled: !!embedder,
    chunks, docFreq, avgDocLen: chunks.length ? totalLen / chunks.length : 0, fileHashes, dependencies, changedFiles: changed,
    stats: { files: relFiles.length, chunks: chunks.length, embeddedChunks, cacheHits, cacheMisses, skippedFiles: skipped, ms, incremental: !!prev, unchangedFiles, changedFilesDetected: changed },
  };
}

// ---------------- Hybrid search + rerank ----------------

export interface RetrievalWeights { lexical: number; semantic: number; symbol: number; path: number; freshness: number; changedFile: number }
export const DEFAULT_HYBRID_WEIGHTS: RetrievalWeights = { lexical: 0.28, semantic: 0.42, symbol: 0.12, path: 0.08, freshness: 0.04, changedFile: 0.06 };
export const LEXICAL_ONLY_WEIGHTS: RetrievalWeights = { lexical: 0.55, semantic: 0, symbol: 0.2, path: 0.15, freshness: 0.05, changedFile: 0.05 };

export interface HybridSearchOptions {
  topK?: number;
  weights?: Partial<RetrievalWeights>;
  changedFiles?: string[];
  embedder?: EmbeddingProvider | null;
  cachePath?: string;
  cache?: EmbeddingCache | null;
  queryEmbedding?: number[] | null;
  preferFresh?: boolean;
}

export interface HybridSearchHit {
  id: string; file: string; startLine: number; endLine: number; score: number; language: string; symbols: string[];
  breakdown: { lexical: number; semantic: number; symbol: number; path: number; freshness: number; changed: number };
  snippet: string;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

export async function hybridSearch(index: RepoIndex, query: string, opts: HybridSearchOptions = {}): Promise<{ query: string; hits: HybridSearchHit[]; weights: RetrievalWeights; semanticUsed: boolean }> {
  const topK = opts.topK ?? 10;
  const semanticEnabled = !!opts.embedder && index.chunks.some((c) => c.embedding);
  const baseWeights = semanticEnabled ? DEFAULT_HYBRID_WEIGHTS : LEXICAL_ONLY_WEIGHTS;
  const weights: RetrievalWeights = { ...baseWeights, ...(opts.weights ?? {}) };
  if (!semanticEnabled) weights.semantic = 0;
  const qTokens = tokenizeCode(query);
  const qSet = Array.from(new Set(qTokens));
  const qLower = query.toLowerCase();
  const changed = new Set(opts.changedFiles ?? index.changedFiles);
  let qEmb: number[] | null = opts.queryEmbedding ?? null;
  if (!qEmb && semanticEnabled && opts.embedder) {
    // Query embeddings are cheap and cacheable by text hash when a cachePath is configured.
    if (opts.cachePath) {
      const cache = opts.cache ?? loadEmbeddingCache(opts.cachePath, opts.embedder.id, opts.embedder.dimensions);
      const r = await embedWithCache([query], "query", opts.embedder, cache);
      qEmb = r.vectors[0];
      if (r.cacheMisses > 0) saveEmbeddingCache(opts.cachePath, cache);
      if (opts.cache) Object.assign(opts.cache.entries, cache.entries);
    } else {
      const vecs = await opts.embedder.embed([query], "query");
      qEmb = vecs[0] ?? null;
    }
  }
  const N = index.chunks.length || 1;
  // 1. BM25 lexical scores
  const k1 = 1.2, b = 0.75;
  const rawLex = index.chunks.map((c) => {
    let s = 0;
    const dl = c.tokens.length || 1;
    for (const t of qSet) {
      const tf = c.tokenFreq[t] ?? 0;
      if (!tf) continue;
      const df = index.docFreq[t] ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      s += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / Math.max(1, index.avgDocLen)))));
    }
    return s;
  });
  const maxLex = Math.max(1e-9, ...rawLex);
  // 2. freshness relative to newest chunk in index
  const maxMtime = Math.max(1, ...index.chunks.map((c) => c.mtimeMs || 0));
  const now = Date.now();
  const normQ = new Set(qTokens.filter((t) => t.length >= 3));
  const hits: HybridSearchHit[] = index.chunks.map((c, i) => {
    const lexical = rawLex[i] / maxLex;
    const semantic = qEmb && c.embedding ? Math.max(0, cosine(qEmb, c.embedding)) : 0;
    // symbol score: exact symbol name in query or identifier overlap
    let symbol = 0;
    if (c.symbols.length) {
      const cSymLower = c.symbols.map((s) => s.toLowerCase());
      const exact = cSymLower.filter((s) => qLower.includes(s)).length;
      const overlap = cSymLower.filter((s) => tokenizeCode(s).some((t) => normQ.has(t))).length;
      symbol = Math.min(1, exact * 1.0 + overlap * 0.35);
    }
    const pathHit = new Set(c.pathTokens.filter((t) => normQ.has(t))).size;
    const pathScore = Math.min(1, pathHit / Math.max(1, Math.min(3, normQ.size || 1)));
    const ageDays = Math.max(0, (now - (c.mtimeMs || now)) / 86_400_000);
    const freshness = opts.preferFresh ? Math.max(0, 1 - ageDays / 30) : Math.min(1, 0.5 + 0.5 * Math.exp(-ageDays / 30)) * ((c.mtimeMs || 0) >= maxMtime * 0.999 ? 1 : 1);
    const changedScore = changed.has(c.file) ? 1 : 0;
    const score = weights.lexical * lexical + weights.semantic * semantic + weights.symbol * symbol + weights.path * pathScore + weights.freshness * freshness + weights.changedFile * changedScore;
    return {
      id: c.id, file: c.file, startLine: c.startLine, endLine: c.endLine, score: Number(score.toFixed(6)), language: c.language, symbols: c.symbols,
      breakdown: { lexical: Number(lexical.toFixed(4)), semantic: Number(semantic.toFixed(4)), symbol: Number(symbol.toFixed(4)), path: Number(pathScore.toFixed(4)), freshness: Number(freshness.toFixed(4)), changed: changedScore },
      snippet: c.text.slice(0, 500),
    };
  });
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { query, hits: hits.slice(0, topK), weights, semanticUsed: semanticEnabled && !!qEmb };
}

/** Build a deterministic hybrid context pack (bounded tokens) from a repo directory, reusing an optional previous index. */
export async function buildHybridContextPack(root: string, query: string, opts: IndexOptions & HybridSearchOptions & { budgetChars?: number; previous?: RepoIndex | null } = {}): Promise<{ pack: string; indexStats: RepoIndex["stats"]; hits: HybridSearchHit[]; semanticUsed: boolean }> {
  const index = await indexRepository(root, opts);
  const res = await hybridSearch(index, query, opts);
  const budget = opts.budgetChars ?? 8000;
  const parts: string[] = [];
  let used = 0;
  for (const h of res.hits) {
    const header = `--- ${h.file}:${h.startLine}-${h.endLine} (score ${h.score}) ---\n`;
    const body = h.snippet;
    if (used + header.length + body.length > budget) {
      const remain = budget - used - header.length;
      if (remain > 120) parts.push(header + body.slice(0, remain));
      break;
    }
    parts.push(header + body);
    used += header.length + body.length;
  }
  return { pack: parts.join("\n"), indexStats: index.stats, hits: res.hits, semanticUsed: res.semanticUsed };
}
