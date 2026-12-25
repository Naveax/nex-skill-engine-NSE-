import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * V6 Zero-LLM execution engine (deterministic local operations + conservative task detector).
 * No network, no LLM, no code execution/eval. Only explicit, safe local operations are auto-classified;
 * ambiguous or risky tasks return solvable=false so the model router keeps normal control.
 */
export type LocalOp =
  | "hash"
  | "json_validate"
  | "json_format"
  | "text_stats"
  | "sort_unique"
  | "file_inventory"
  | "test_output_parse"
  | "dependency_hash"
  | "diff_summary";

export interface ZeroLlmClassification {
  solvable: boolean;
  op: LocalOp | null;
  confidence: "high" | "medium" | "low";
  reason: string;
  safety: "safe" | "needs_confirmation";
  estimatedModelCallsSaved: number;
  deterministic: true;
}

export function classifyZeroLlmTask(text: string): ZeroLlmClassification {
  const t = String(text ?? "").trim();
  const lower = t.toLowerCase();
  const no = (reason: string): ZeroLlmClassification => ({ solvable: false, op: null, confidence: "high", reason, safety: "safe", estimatedModelCallsSaved: 0, deterministic: true });
  if (!t) return no("empty input");
  if (/\b(delete|remove|drop|overwrite|deploy|publish|push|reset --hard|rm -rf|disk format|format-volume|shutdown|rotate|secret|password|token)\b/i.test(lower)) return no("destructive/sensitive wording: needs human/model decision, not auto zero-LLM execution");
  if (/\b(json)\b/i.test(lower) && /\b(validate|check|verify|parse)\b/i.test(lower)) return { solvable: true, op: "json_validate", confidence: "high", reason: "explicit JSON validation/parse request", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(json)\b/i.test(lower) && /\b(format|pretty|minify|canonicali[sz]e)\b/i.test(lower)) return { solvable: true, op: "json_format", confidence: "high", reason: "explicit deterministic JSON format request", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(list|inventory|count|hash|walk)\b/i.test(lower) && /\b(files?|directory|repo|workspace|folder)\b/i.test(lower) && !/\b(refactor|fix|edit|modify|create|implement)\b/i.test(lower) && !/\b(sha-?256|sha-?1|md5|checksum)\b/i.test(lower)) return { solvable: true, op: "file_inventory", confidence: "medium", reason: "explicit read-only file inventory request", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(sha-?256|sha-?1|md5|checksum|hash)\b/i.test(lower) && !/\b(design|choose|algorithm|hash map)\b/i.test(lower)) return { solvable: true, op: "hash", confidence: "high", reason: "explicit checksum/hash calculation", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(sort|dedup|deduplicate|unique lines|line count|word count|wc)\b/i.test(lower) && /\b(lines?|text|file|word|count|sort|unique|dedup)\b/i.test(lower)) return { solvable: true, op: "text_stats", confidence: "medium", reason: "explicit text statistics/sort/unique request", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(hash|checksum|fingerprint)\b/i.test(lower) && /\b(lock|dependenc|package|manifest|requirements)\b/i.test(lower)) return { solvable: true, op: "dependency_hash", confidence: "high", reason: "deterministic dependency/lockfile hash", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\btests?\b/i.test(lower) && /\b(fail|failed|failing|error|passed|summary|parse|output)\b/i.test(lower) && /\b(parse|extract|summari[sz]e|count|list)\b/i.test(lower)) return { solvable: true, op: "test_output_parse", confidence: "high", reason: "deterministic parse/extract of test output", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(diff|git status|changed files)\b/i.test(lower) && /\b(summari[sz]e|count|stat|list|parse)\b/i.test(lower)) return { solvable: true, op: "diff_summary", confidence: "medium", reason: "deterministic diff/status summary of provided text", safety: "safe", estimatedModelCallsSaved: 1, deterministic: true };
  if (/\b(parse|extract|count|validate|checksum|hash|format)\b/i.test(lower)) return { solvable: false, op: null, confidence: "low", reason: "deterministic verb without explicit concrete input/output contract; require user confirmation", safety: "needs_confirmation", estimatedModelCallsSaved: 0, deterministic: true };
  return no("task wording is not an explicit deterministic local operation; route normally");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function localHash(input: { text?: string; path?: string }): { sha256: string; bytes: number; source: string } {
  const buf = input.text !== undefined ? Buffer.from(input.text, "utf8") : readFileSync(resolve(String(input.path ?? "")));
  return { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length, source: input.path ? resolve(input.path) : "text" };
}

export function localJsonValidate(text: string): { valid: boolean; error?: string; type: string | null; keys?: number } {
  try {
    const v = JSON.parse(text);
    const type = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
    return { valid: true, type, ...(v && typeof v === "object" && !Array.isArray(v) ? { keys: Object.keys(v).length } : {}) };
  } catch (e) {
    return { valid: false, error: String((e as Error).message), type: null };
  }
}

export function localJsonFormat(text: string, minify = false): { ok: boolean; output?: string; error?: string } {
  const v = localJsonValidate(text);
  if (!v.valid) return { ok: false, error: v.error };
  return { ok: true, output: minify ? JSON.stringify(JSON.parse(text)) : JSON.stringify(JSON.parse(text), null, 2) };
}

export function localTextStats(text: string): { lines: number; nonEmptyLines: number; words: number; chars: number; sha256: string; uniqueLines: number; sortedUniqueLines?: string[] } {
  const lines = text.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.length > 0);
  return { lines: lines.length, nonEmptyLines: nonEmpty.length, words: text.trim() ? text.trim().split(/\s+/).length : 0, chars: text.length, sha256: sha256Text(text), uniqueLines: new Set(lines).size };
}

export function localSortUnique(text: string): string[] {
  return Array.from(new Set(text.split(/\r?\n/).filter((l) => l.length > 0))).sort();
}

export function localTestOutputParse(output: string): { passed: number | null; failed: number | null; errors: number | null; skipped: number | null; status: "pass" | "fail" | "unknown"; evidence: string } {
  const t = String(output ?? "");
  const num = (re: RegExp) => { const m = t.match(re); return m ? Number(m[1]) : null; };
  const passed = num(/(\d+)\s+passed/i);
  const failed = num(/(\d+)\s+failed/i);
  const errors = num(/(\d+)\s+errors?/i);
  const skipped = num(/(\d+)\s+skipped/i);
  const failSignal = (failed !== null && failed > 0) || (errors !== null && errors > 0) || /traceback|assertionerror|test.*fail|build failed|compilation failed/i.test(t);
  const passSignal = passed !== null && passed > 0 && !failSignal;
  const status = failSignal ? "fail" : passSignal ? "pass" : /all tests passed|0 failed|build succeeded/i.test(t) ? "pass" : "unknown";
  return { passed, failed, errors, skipped, status, evidence: t.split(/\r?\n/).filter((l) => /(passed|failed|errors?|skipped|traceback|assertionerror|build failed)/i.test(l)).slice(0, 6).join("\n").slice(0, 800) };
}

export function localFileInventory(root: string, opts: { limit?: number; skipDirs?: string[] } = {}): { root: string; files: Array<{ path: string; rel: string; bytes: number; sha256: string }>; totalFiles: number; totalBytes: number; truncated: boolean } {
  const base = resolve(root);
  const limit = Math.max(1, Math.min(5000, opts.limit ?? 1000));
  const skip = new Set(opts.skipDirs ?? [".git", "node_modules", "dist", "build", ".tokonom", ".opencode", "target", "__pycache__"]);
  const out: Array<{ path: string; rel: string; bytes: number; sha256: string }> = [];
  let totalFiles = 0, totalBytes = 0, truncated = false;
  const walk = (dir: string) => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries.sort()) {
      if (skip.has(name)) continue;
      const p = join(dir, name);
      let st: any;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      totalFiles += 1; totalBytes += st.size;
      if (out.length >= limit) { truncated = true; continue; }
      let hash = "";
      try { hash = createHash("sha256").update(readFileSync(p)).digest("hex"); } catch {}
      out.push({ path: p, rel: relative(base, p).replace(/\\/g, "/"), bytes: st.size, sha256: hash });
    }
  };
  walk(base);
  return { root: base, files: out, totalFiles, totalBytes, truncated };
}

export function localDependencyHash(root: string): { files: Array<{ rel: string; sha256: string; bytes: number }>; combined: string } {
  const base = resolve(root);
  const candidates = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt", "poetry.lock", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "pom.xml", "build.gradle", "*.csproj"];
  const files: Array<{ rel: string; sha256: string; bytes: number }> = [];
  for (const c of candidates) {
    if (c.includes("*")) continue;
    try {
      const p = join(base, c);
      const st = statSync(p);
      if (!st.isFile()) continue;
      const buf = readFileSync(p);
      files.push({ rel: c, sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length });
    } catch {}
  }
  const combined = sha256Text(files.map((f) => `${f.rel}:${f.sha256}`).join("\n"));
  return { files, combined };
}

export function localDiffSummary(diffText: string): { files: Array<{ path: string; additions: number; deletions: number }>; totalAdditions: number; totalDeletions: number; hunks: number } {
  const map = new Map<string, { path: string; additions: number; deletions: number }>();
  let cur: { path: string; additions: number; deletions: number } | null = null;
  let hunks = 0, totalAdd = 0, totalDel = 0;
  for (const line of String(diffText ?? "").split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/) || line.match(/^\+\+\+ b\/(.+)$/);
    if (m) {
      const path = m[2] ?? m[1];
      cur = map.get(path) ?? { path, additions: 0, deletions: 0 };
      map.set(path, cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) hunks += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) { cur.additions += 1; totalAdd += 1; }
    else if (line.startsWith("-") && !line.startsWith("---")) { cur.deletions += 1; totalDel += 1; }
  }
  return { files: Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path)), totalAdditions: totalAdd, totalDeletions: totalDel, hunks };
}

export function executeLocalOp(op: LocalOp, input: { text?: string; path?: string; root?: string; minify?: boolean }): { ok: boolean; op: LocalOp; result?: unknown; error?: string } {
  try {
    switch (op) {
      case "hash": return { ok: true, op, result: localHash({ text: input.text, path: input.path }) };
      case "json_validate": {
        const text = input.text ?? (input.path ? readFileSync(resolve(input.path), "utf8") : "");
        const r = localJsonValidate(text);
        return { ok: r.valid, op, result: r, ...(r.error ? { error: r.error } : {}) };
      }
      case "json_format": {
        const text = input.text ?? (input.path ? readFileSync(resolve(input.path), "utf8") : "");
        const r = localJsonFormat(text, !!input.minify);
        return r.ok ? { ok: true, op, result: { output: r.output } } : { ok: false, op, error: r.error };
      }
      case "text_stats":
      case "sort_unique": {
        const text = input.text ?? (input.path ? readFileSync(resolve(input.path), "utf8") : "");
        return { ok: true, op, result: op === "text_stats" ? localTextStats(text) : localSortUnique(text) };
      }
      case "test_output_parse": return { ok: true, op, result: localTestOutputParse(input.text ?? "") };
      case "file_inventory": return { ok: true, op, result: localFileInventory(input.root ?? input.path ?? process.cwd()) };
      case "dependency_hash": return { ok: true, op, result: localDependencyHash(input.root ?? input.path ?? process.cwd()) };
      case "diff_summary": return { ok: true, op, result: localDiffSummary(input.text ?? "") };
    }
  } catch (e) {
    return { ok: false, op, error: String((e as Error).message ?? e) };
  }
}
