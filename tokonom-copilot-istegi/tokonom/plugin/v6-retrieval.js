"use strict";
/**
 * TV6C-R-1225 R2: authorized local source reading and context preparation in Tokonom,
 * binding M041-M050 (scope, symbols, dependents, mergeRanges, rank, diverse, lexical,
 * indexDelta, page, outline). Default OFF in the plugin; operates only inside an explicitly
 * authorized synthetic/local project root. Never copies content across projects, never follows
 * escaping symlinks, rejects sensitive paths and stale indexes, and keeps critical text when
 * a reference cannot be safely restored.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function scope(paths) {
  return paths.filter((p) => !/(^|[\\/])(dist|node_modules|vendor|build|coverage|\.git)([\\/]|$)|\.min\.(js|css)$/.test(p));
}
function symbols(index, name) {
  return index.filter((x) => x.name === name && x.kind === "definition").map((x) => [x.file, x.start, x.end]);
}
function dependents(edges, seeds) {
  const seen = new Set(seeds);
  for (const k of seen) for (const [from, to] of edges) if (to === k) seen.add(from);
  return [...seen];
}
function mergeRanges(ranges) {
  const out = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const prev = out.at(-1);
    if (prev && a <= prev[1] + 1) prev[1] = Math.max(b, prev[1]);
    else out.push([a, b]);
  }
  return out;
}
function rank(lists, k = 60) {
  const scores = new Map();
  for (const list of lists) [...new Set(list)].forEach((x, i) => scores.set(x, (scores.get(x) ?? 0) + 1 / (k + i + 1)));
  return [...scores].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
}
function diverse(hits, cap) {
  const counts = new Map();
  return hits.filter((h) => { counts.set(h.file, (counts.get(h.file) ?? 0) + 1); return counts.get(h.file) <= cap; }).map((h) => h.id);
}
function lexical(docs, terms, n) {
  return docs.map((x) => [x.id, [...new Set(terms)].filter((t) => x.words.includes(t)).length]).filter((x) => x[1]).sort((a, b) => b[1] - a[1]).slice(0, n).map((x) => x[0]);
}
function indexDelta(before, after) {
  return { upsert: Object.keys(after).filter((k) => !Object.hasOwn(before, k) || before[k] !== after[k]), drop: Object.keys(before).filter((k) => !Object.hasOwn(after, k)) };
}
function page(costs, start, budget) {
  let i = start;
  if (!Number.isInteger(i) || i < 0 || i > costs.length) return null;
  while (i < costs.length && costs[i] <= budget) budget -= costs[i++];
  return { end: i, next: i === costs.length ? null : i, oversize: i === start && i < costs.length };
}
function outline(symbols) {
  return symbols.filter((s) => s.exported).map((s) => s.signature);
}

const SENSITIVE_RE = /(^|[\\/])(\.env(\.|$)|id_rsa|id_ed25519|credentials?|secrets?|tokens?|passwords?)|\.(pem|key|p12|pfx)$/i;
const TEXT_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".py", ".rs", ".go", ".java", ".c", ".h", ".css", ".html", ".yaml", ".yml", ".toml"]);
const DEF_RE = /^(\s*)(export\s+)?(?:async\s+)?(function|class|const|let|var|interface|type)\s+([A-Za-z_$][\w$]*)/;
const IMPORT_RE = /(?:from\s+|require\()\s*['"](\.[^'"]+)['"]/g;

function sha256(text) { return crypto.createHash("sha256").update(String(text)).digest("hex"); }
function tokenizeWords(text) {
  return [...new Set(String(text).toLowerCase().match(/[a-z0-9_$]{2,}/g) ?? [])].sort();
}
function estimateTokens(text) { return Math.max(1, Math.ceil(Buffer.byteLength(String(text), "utf8") / 4)); }

class AuthorizedV6ContextReader {
  constructor(opts = {}) {
    this.rootInput = typeof opts.root === "string" ? opts.root : "";
    if (!this.rootInput) throw Error("AUTHORIZED_ROOT_REQUIRED");
    this.root = fs.realpathSync(path.resolve(this.rootInput));
    if (!fs.statSync(this.root).isDirectory()) throw Error("AUTHORIZED_ROOT_NOT_DIRECTORY");
    this.projectId = String(opts.projectId ?? "");
    if (!this.projectId) throw Error("PROJECT_ID_REQUIRED");
    this.permissionEpoch = Number.isInteger(opts.permissionEpoch) && opts.permissionEpoch > 0 ? opts.permissionEpoch : 1;
    this.ignored = new Set([".git", "node_modules", "dist", "build", "vendor", "coverage", ".tokonom"]);
    this.index = {};
    this.fileText = new Map();
    this.edges = [];
    this.indexBuiltAt = 0;
    this.buildIndex();
  }

  relativeInsideRoot(fullPath) {
    const real = fs.realpathSync(fullPath);
    const rel = path.relative(this.root, real);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw Error("PATH_ESCAPE_REJECTED");
    return rel.replace(/\\/g, "/");
  }

  readAuthorizedText(relPath, auth = {}) {
    this.checkAuth(auth);
    if (typeof relPath !== "string" || !relPath.length) return { ok: false, code: "PATH_INVALID" };
    if (SENSITIVE_RE.test(relPath)) return { ok: false, code: "SENSITIVE_FILE_REJECTED" };
    let full;
    try { full = path.resolve(this.root, relPath); } catch { return { ok: false, code: "PATH_INVALID" }; }
    const lexicalRel = path.relative(this.root, full);
    if (!lexicalRel || lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) return { ok: false, code: "PATH_ESCAPE_REJECTED" };
    let real;
    try { real = fs.realpathSync(full); } catch { return { ok: false, code: "FILE_NOT_FOUND" }; }
    let rel;
    try { rel = this.relativeInsideRoot(real); } catch (e) { return { ok: false, code: String(e.message || e) }; }
    if (SENSITIVE_RE.test(rel)) return { ok: false, code: "SENSITIVE_FILE_REJECTED" };
    if (!fs.statSync(real).isFile()) return { ok: false, code: "NOT_A_FILE" };
    return { ok: true, rel, content: fs.readFileSync(real, "utf8") };
  }

  checkAuth(auth = {}) {
    if (auth.projectId !== undefined && String(auth.projectId) !== this.projectId) throw Error("PROJECT_MISMATCH_REJECTED");
    if (auth.permissionEpoch !== undefined && Number(auth.permissionEpoch) !== this.permissionEpoch) throw Error("PERMISSION_CHANGED_REJECTED");
  }

  buildIndex() {
    const seen = {};
    const texts = new Map();
    const definitions = [];
    const edges = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (this.ignored.has(entry.name) || SENSITIVE_RE.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          // Skip symlinks during indexing; reads validate realpath separately and reject escaping links.
          continue;
        }
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_EXT.has(ext)) continue;
        const rel = path.relative(this.root, full).replace(/\\/g, "/");
        if (scope([rel]).length === 0) continue;
        let text;
        try { text = fs.readFileSync(full, "utf8"); } catch { continue; }
        if (text.includes("\u0000")) continue;
        const rawHash = sha256(text);
        seen[rel] = rawHash;
        texts.set(rel, text);
        const lines = text.split(/\r?\n/);
        let offset = 0;
        const startLines = [];
        for (const line of lines) { startLines.push(offset); offset += line.length + 1; }
        lines.forEach((line, i) => {
          const m = DEF_RE.exec(line);
          if (!m) return;
          const name = m[4];
          const start = startLines[i] + line.indexOf(m[3]);
          let end = start + line.length;
          if (m[3] === "function" || m[3] === "class" || m[3] === "interface") {
            let depth = 0; let opened = false;
            for (let j = i; j < lines.length; j++) {
              const l = lines[j];
              for (const ch of l) { if (ch === "{") { depth++; opened = true; } else if (ch === "}") depth--; }
              if (opened && depth <= 0) { end = startLines[j] + l.length; break; }
            }
          }
          const exported = m[2] !== undefined || /^\s*export\s+/.test(line);
          definitions.push({ name, kind: "definition", file: rel, start, end, line: i + 1, exported, signature: `${m[3]} ${name}` });
        });
        for (const match of text.matchAll(IMPORT_RE)) {
          const target = match[1];
          const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target));
          const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, base.replace(/\/$/, "") + "/index.ts", base.replace(/\/$/, "") + "/index.js"];
          edges.push({ from: rel, candidates });
        }
      }
    };
    walk(this.root);
    const resolvedEdges = [];
    for (const edge of edges) {
      const hit = edge.candidates.find((c) => Object.hasOwn(seen, c));
      if (hit) resolvedEdges.push([edge.from, hit]);
    }
    const delta = indexDelta(this.index, seen);
    this.index = seen;
    this.fileText = texts;
    this.definitions = definitions;
    this.edgePairs = resolvedEdges;
    this.indexBuiltAt = Date.now();
    return { files: Object.keys(seen).length, delta, definitions: definitions.length };
  }

  refreshIndex() { return this.buildIndex(); }
  indexDelta() { return indexDelta(this.index, Object.fromEntries(Object.entries(this.index))); }

  searchSymbols(name) { return symbols(this.definitions, name); }
  definitionsFor(name) { return this.definitions.filter((d) => d.name === name); }
  outlineFor(rel) {
    return outline(this.definitions.filter((d) => d.file === rel));
  }
  dependentsFor(seeds) { return dependents(this.edgePairs, seeds); }
  mergedRangesFor(rel, ranges) { return mergeRanges(ranges); }

  readSymbolRange(name, auth = {}) {
    this.checkAuth(auth);
    const defs = this.definitionsFor(name);
    if (!defs.length) return { ok: false, code: "SYMBOL_NOT_FOUND", candidates: [] };
    if (defs.length > 1) return { ok: false, code: "AMBIGUOUS_SYMBOL", candidates: defs.map((d) => ({ file: d.file, start: d.start, end: d.end })) };
    const d = defs[0];
    let text = null;
    try { text = fs.readFileSync(path.join(this.root, d.file), "utf8"); } catch { return { ok: false, code: "FILE_NOT_FOUND", candidates: [{ file: d.file, start: d.start, end: d.end }] }; }
    const current = sha256(text);
    if (current !== this.index[d.file]) return { ok: false, code: "STALE_INDEX_REREAD_REQUIRED", candidates: [{ file: d.file, start: d.start, end: d.end }] };
    return { ok: true, code: "INDEX_CURRENT", symbol: { file: d.file, start: d.start, end: d.end, name }, text: text.slice(d.start, d.end) };
  }

  safeObservationRows(rows, keep, auth = {}) {
    this.checkAuth(auth);
    return rows.map((r, i) => {
      const canMask = i < rows.length - keep && r.kind === "observation" && r.ref && r.restorable === true && !r.pinned && !r.error && r.projectId === this.projectId && r.permissionEpoch === this.permissionEpoch;
      return canMask ? { ref: r.ref } : r;
    });
  }

  buildContext(input = {}) {
    this.checkAuth(input);
    if (!Number.isInteger(input.budgetTokens) || input.budgetTokens < 0) return { ok: false, code: "BUDGET_INVALID", items: [], nextCursor: null };
    if (this.indexBuiltAt === 0) this.refreshIndex();
    const queryTerms = Array.isArray(input.terms) ? input.terms.map((t) => String(t).toLowerCase()) : tokenizeWords(input.query ?? "");
    const files = Object.keys(this.index).sort();
    // M047 lexical over allowed files only; M050 outline; M044 merged ranges; M045 rank combines lexical + dependency lists; M046 diverse caps repeats per file.
    const docs = files.map((rel) => ({ id: rel, words: tokenizeWords(this.fileText.get(rel) ?? "") }));
    const lexicalIds = lexical(docs, queryTerms, files.length);
    const dependentIds = input.seedFiles ? this.dependentsFor(input.seedFiles).filter((x) => files.includes(x)) : [];
    const ranked = rank([lexicalIds, [...dependentIds].sort(), [...files]], 60);
    const hits = ranked.map((file) => ({ id: file, file }));
    const diverseIds = diverse(hits, Number.isInteger(input.perFileCap) && input.perFileCap > 0 ? input.perFileCap : 1);
    const start = Number.isInteger(input.cursor) && input.cursor >= 0 ? input.cursor : 0;
    const costs = diverseIds.map((rel) => {
      const outlineText = this.outlineFor(rel).join("; ");
      return Math.max(1, estimateTokens(outlineText || rel));
    });
    const paged = page(costs, start, input.budgetTokens);
    if (!paged) return { ok: false, code: "CURSOR_INVALID", items: [], nextCursor: null };
    if (paged.oversize) return { ok: true, code: "BUDGET_TOO_SMALL_FOR_NEXT_ITEM", items: [], nextCursor: start, oversize: true, totalCandidates: diverseIds.length, messageOrderChanged: false };
    const selected = diverseIds.slice(start, paged.end).map((rel) => ({
      id: rel, file: rel, tokens: costs[diverseIds.indexOf(rel)],
      outline: this.outlineFor(rel),
      ranges: this.mergedRangesFor(rel, this.definitionsFor(rel).filter((d) => d.name !== "").map((d) => [d.start, d.end]).slice(0, 16)),
      hash: this.index[rel],
    }));
    return { ok: true, code: paged.next === null ? "CONTEXT_COMPLETE" : "CONTEXT_PAGE", items: selected, nextCursor: paged.next, oversize: false, totalCandidates: diverseIds.length, contentTransferredAcrossProjects: 0, messageOrderChanged: false };
  }
}

module.exports = {
  scope, symbols, dependents, mergeRanges, rank, diverse, lexical, indexDelta, page, outline,
  AuthorizedV6ContextReader,
};
