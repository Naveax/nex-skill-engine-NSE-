import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { sha256Text } from "./zeroLlm.ts";

/**
 * V6 incremental repository index + deterministic context pack builder + cache validation.
 * Local only, no LLM, no source code persisted in the index (paths/hashes/symbol outlines only).
 * This is a deterministic prototype; quality impact must be measured before default enablement.
 */
export interface RepoFileIndex {
  rel: string;
  bytes: number;
  sha256: string;
  language: string;
  symbols: Array<{ name: string; kind: string; line: number }>;
}

export interface RepoIndex {
  schema_version: 1;
  root: string;
  generatedAt: number;
  files: RepoFileIndex[];
  totalBytes: number;
  stats: { changed: number; unchanged: number; removed: number; reparsed: number };
}

export interface ContextItem {
  rel: string;
  sha256: string;
  language: string;
  reason: string;
  symbols: Array<{ name: string; kind: string; line: number }>;
  estimatedTokens: number;
}

export interface ContextPack {
  schema_version: 1;
  cacheKey: string;
  stablePrefixKey: string;
  budgetTokens: number;
  usedTokens: number;
  items: ContextItem[];
  dropped: number;
  errors: string[];
}

const IGNORE = new Set([".git", "node_modules", "dist", "build", ".tokonom", ".opencode", "target", "__pycache__", ".pytest_cache", ".next"]);
const LANG: Record<string, string> = { ".py": "python", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript", ".ts": "typescript", ".tsx": "typescript", ".rs": "rust", ".cs": "csharp", ".go": "go", ".java": "java", ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp", ".ps1": "powershell", ".psm1": "powershell", ".json": "json", ".jsonc": "json", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".sql": "sql", ".md": "markdown" };

export function languageForPath(rel: string): string {
  const i = rel.lastIndexOf(".");
  return i >= 0 ? LANG[rel.slice(i).toLowerCase()] ?? "text" : "text";
}

/** Lexical symbol extractor (not a parser); language-aware enough for context hints with file:line verification. */
export function extractSymbols(content: string, language: string, max = 80): Array<{ name: string; kind: string; line: number }> {
  const out: Array<{ name: string; kind: string; line: number }> = [];
  const lines = content.split(/\r?\n/);
  const push = (name: string, kind: string, idx: number) => {
    if (!name || out.length >= max) return;
    if (out.some((s) => s.name === name && s.line === idx + 1)) return;
    out.push({ name, kind, line: idx + 1 });
  };
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const line = lines[i];
    let m: RegExpMatchArray | null = null;
    if (language === "python" && (m = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) push(m[1], "function", i);
    else if (language === "python" && (m = line.match(/^\s*class\s+([A-Za-z_]\w*)/))) push(m[1], "class", i);
    else if (["javascript", "typescript"].includes(language) && (m = line.match(/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/))) push(m[1], "function", i);
    else if (["javascript", "typescript"].includes(language) && (m = line.match(/^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/))) push(m[1], "class", i);
    else if (language === "typescript" && (m = line.match(/^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/))) push(m[1], "type", i);
    else if (language === "typescript" && (m = line.match(/^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/))) push(m[1], "function", i);
    else if (language === "rust" && (m = line.match(/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/))) push(m[1], "function", i);
    else if (language === "rust" && (m = line.match(/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/))) push(m[1], "type", i);
    else if (language === "csharp" && (m = line.match(/^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:class|interface|struct|record)\s+([A-Za-z_]\w*)/))) push(m[1], "type", i);
    else if (language === "go" && (m = line.match(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/))) push(m[1], "function", i);
    else if (language === "go" && (m = line.match(/^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/))) push(m[1], "type", i);
    else if (language === "java" && (m = line.match(/^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum)\s+([A-Za-z_]\w*)/))) push(m[1], "type", i);
    else if (["c", "cpp"].includes(language) && (m = line.match(/^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct|enum)\s+([A-Za-z_]\w*)/))) push(m[1], "type", i);
    else if (language === "powershell" && (m = line.match(/^\s*function\s+([A-Za-z_][\w-]*)/i))) push(m[1], "function", i);
    else if (language === "sql" && (m = line.match(/^\s*CREATE\s+(?:TABLE|VIEW|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)/i))) push(m[1], "sql", i);
  }
  return out;
}

export function buildRepoIndex(root: string, previous?: RepoIndex | null, opts: { maxFiles?: number; maxFileBytes?: number; now?: number } = {}): RepoIndex {
  const base = resolve(root);
  const maxFiles = Math.max(1, Math.min(20000, opts.maxFiles ?? 5000));
  const maxBytes = Math.max(1024, opts.maxFileBytes ?? 512_000);
  const prevMap = new Map((previous?.files ?? []).map((f) => [f.rel, f]));
  const files: RepoFileIndex[] = [];
  let changed = 0, unchanged = 0, reparsed = 0, totalBytes = 0;
  const walk = (dir: string) => {
    if (files.length >= maxFiles) return;
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (files.length >= maxFiles) return;
      if (IGNORE.has(name)) continue;
      const p = join(dir, name);
      let st: any;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      if (!st.isFile()) continue;
      const rel = relative(base, p).replace(/\\/g, "/");
      let buf: Buffer;
      try { buf = readFileSync(p); } catch { continue; }
      const hash = createHash("sha256").update(buf).digest("hex");
      const old = prevMap.get(rel);
      const language = languageForPath(rel);
      let symbols: Array<{ name: string; kind: string; line: number }> = [];
      if (old && old.sha256 === hash) {
        symbols = old.symbols;
        unchanged += 1;
      } else {
        changed += 1;
        if (buf.length <= maxBytes && !rel.match(/\.(lock|map|min\.js|min\.css|png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|exe|dll)$/i)) {
          symbols = extractSymbols(buf.toString("utf8"), language);
          reparsed += 1;
        }
      }
      files.push({ rel, bytes: buf.length, sha256: hash, language, symbols });
      totalBytes += buf.length;
    }
  };
  walk(base);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const present = new Set(files.map((f) => f.rel));
  const removed = (previous?.files ?? []).filter((f) => !present.has(f.rel)).length;
  return { schema_version: 1, root: base, generatedAt: opts.now ?? Date.now(), files, totalBytes, stats: { changed, unchanged, removed, reparsed } };
}

function deterministicTerms(text: string): string[] {
  return Array.from(new Set(String(text ?? "").toLowerCase().split(/[^a-z0-9_./-]+/).filter((t) => t.length >= 3))).slice(0, 30);
}

/** Deterministic context pack: paths+symbols+hashes only; prioritizes changed/failed files and term matches; budget bounded. */
export function buildContextPack(index: RepoIndex, opts: { budgetTokens?: number; query?: string; changedPaths?: string[]; failedPaths?: string[]; includeTests?: boolean } = {}): ContextPack {
  const budget = Math.max(64, Math.min(200_000, opts.budgetTokens ?? 2000));
  const terms = deterministicTerms(opts.query ?? "");
  const changed = new Set((opts.changedPaths ?? []).map((p) => p.replace(/\\/g, "/").toLowerCase()));
  const failed = new Set((opts.failedPaths ?? []).map((p) => p.replace(/\\/g, "/").toLowerCase()));
  const scored = index.files.map((f) => {
    const relLower = f.rel.toLowerCase();
    let score = 0;
    let reason = "outline";
    if (failed.has(relLower) || Array.from(failed).some((fp) => fp && relLower.endsWith(fp))) { score += 100; reason = "test-failure"; }
    if (changed.has(relLower) || Array.from(changed).some((cp) => cp && relLower.endsWith(cp))) { score += 50; if (reason === "outline") reason = "changed"; }
    const symMatches = f.symbols.filter((s) => terms.some((t) => s.name.toLowerCase() === t || s.name.toLowerCase().includes(t))).length;
    const pathMatches = terms.filter((t) => relLower.includes(t)).length;
    if (symMatches) { score += 20 + symMatches * 5; reason = "symbol-match"; }
    if (pathMatches) { score += 10 + pathMatches * 2; reason = reason === "outline" ? "path-match" : reason; }
    // Prefer source/code over huge docs/configs for code tasks.
    if (["python", "typescript", "javascript", "rust", "csharp", "go", "java", "c", "cpp", "powershell"].includes(f.language)) score += 3;
    return { f, score, reason };
  }).filter(({ f }) => opts.includeTests !== false || !/(^|\/)(tests?|__tests__)\//i.test(f.rel));
  scored.sort((a, b) => b.score - a.score || a.f.rel.localeCompare(b.f.rel));
  const items: ContextItem[] = [];
  let used = 0, dropped = 0;
  const stableEntries: Array<{ rel: string; sha256: string; symbols: string }> = [];
  for (const { f, reason } of scored) {
    const outline = f.symbols.slice(0, 20).map((s) => `${s.kind}:${s.name}@${s.line}`);
    const estimatedTokens = Math.max(8, Math.ceil((f.rel.length + outline.join(",").length + f.sha256.length + 20) / 4));
    if (used + estimatedTokens > budget) { dropped += 1; continue; }
    used += estimatedTokens;
    items.push({ rel: f.rel, sha256: f.sha256, language: f.language, reason, symbols: f.symbols.slice(0, 20), estimatedTokens });
    stableEntries.push({ rel: f.rel, sha256: f.sha256, symbols: outline.join("|") });
  }
  const sortedStable = stableEntries.sort((a, b) => a.rel.localeCompare(b.rel));
  const stablePrefixKey = sha256Text(JSON.stringify(sortedStable));
  const cacheKey = sha256Text(JSON.stringify({ v: 1, budget, queryTerms: terms.sort(), items: sortedStable, changed: Array.from(changed).sort(), failed: Array.from(failed).sort() }));
  return { schema_version: 1, cacheKey, stablePrefixKey, budgetTokens: budget, usedTokens: used, items, dropped, errors: [] };
}

/** Validate a previously built context pack against current index; invalidates when file hash/symbols change or files disappear. */
export function validateContextCache(pack: ContextPack, currentIndex: RepoIndex): { valid: boolean; stalePaths: string[]; reason: string } {
  const map = new Map(currentIndex.files.map((f) => [f.rel, f]));
  const stale: string[] = [];
  for (const item of pack.items) {
    const cur = map.get(item.rel);
    if (!cur) { stale.push(item.rel); continue; }
    if (cur.sha256 !== item.sha256) stale.push(item.rel);
  }
  return { valid: stale.length === 0, stalePaths: stale, reason: stale.length ? `context cache invalidated: ${stale.length} file(s) changed/removed` : "context cache valid: all referenced files match content hashes" };
}
