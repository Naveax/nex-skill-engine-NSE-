"use strict"
/**
 * Adaptive Efficiency Engine — deterministic zero-LLM profile classifier.
 *
 * Zero-dependency CommonJS port of research/adaptive_engine/classify.py
 * (Branch D prototype). Mirrors the Python reference feature-for-feature:
 *
 *   - Eight feature groups: L length 0-4, F file mentions 0-3, C command
 *     mentions 0-2, V task verbs/hard groups/scope 0-5, E error presence 0/2,
 *     R repo-size hint 0-3 (prompt floor 2), S previous steps 0-3,
 *     X failed attempts 0/2/3. score = L+F+C+V+E+R+S+X (max 25).
 *   - Precedence: manual override -> RESEARCH -> AUDIT -> DEEP -> ADVANCED ->
 *     BALANCED -> ULTRA-LITE (guarded) -> LITE.
 *   - The seven-profile matrix lives in the single PROFILES object so it can be
 *     tuned without touching the classifier logic.
 *   - Turkish ASCII folding matches the Python implementation; keyword and
 *     Unicode word-boundary semantics use JS Unicode property escapes
 *     (\p{L}\p{N}_) to approximate Python's Unicode \w.
 *
 * Public API:
 *   asciiFoldTurkish(text) -> string
 *   features(text, { prevSteps, failedAttempts, repoFiles }) -> feature dict
 *   classify(text, { prevSteps, failedAttempts, repoFiles, override })
 *     -> { profile, score, features, reason }
 *   hintCap(profile, configuredMaxHints) -> capped router hint count
 *   PROFILES / PROFILE_ORDER / DEFAULT_TOOLS_COUNT / DEFAULT_STEPS
 *
 * All regexes are compiled once at module load. No I/O, no network, no model calls.
 */

// ---------------------------------------------------------------------------
// Profile matrix (single tuning surface) — mirrors classify.py PROFILES
// ---------------------------------------------------------------------------

const PROFILE_ORDER = [
  "ULTRA-LITE",
  "LITE",
  "BALANCED",
  "ADVANCED",
  "DEEP",
  "AUDIT",
  "RESEARCH",
]

const PROFILES = {
  "ULTRA-LITE": {
    order: 1,
    trigger: "score <= 2 AND guard (F <= 2, C == 0, no hard group, E == 0, X == 0, not pure audit/research)",
    variant: "low",
    fallback_variant: null,
    subagent_variants: {},
    tools: ["read", "glob", "grep", "edit", "write"],
    tools_denied: ["shell", "execute", "webfetch", "websearch", "skill", "subagent", "question"],
    tools_conditional: {},
    steps: 6,
    hints: { enabled: false, skill_tool: false, max_hints: 0, min_score: null },
    compaction: { auto: true, background: false, keep: 8000, buffer: "10%", trigger_pct_200k: 90 },
    subagents: {
      enabled: false,
      max_total: 0,
      max_concurrent: 0,
      allowed_agents: [],
      quota: {},
      writers: false,
      depth: 1,
    },
    behavior: "Answer or smallest edit; no plan file, no shell; escalate via LITE/BALANCED on failure.",
  },
  LITE: {
    order: 2,
    trigger: "score 3-5, or score <= 2 failing the ULTRA-LITE guard",
    variant: "low",
    fallback_variant: null,
    subagent_variants: {},
    tools: ["read", "glob", "grep", "edit", "write", "shell", "execute"],
    tools_denied: ["webfetch", "websearch", "skill", "subagent", "question"],
    tools_conditional: {},
    steps: 12,
    hints: { enabled: false, skill_tool: false, max_hints: 0, min_score: null },
    compaction: { auto: true, background: false, keep: 10000, buffer: "15%", trigger_pct_200k: 85 },
    subagents: {
      enabled: false,
      max_total: 0,
      max_concurrent: 0,
      allowed_agents: [],
      quota: {},
      writers: false,
      depth: 1,
    },
    behavior: "Bounded single-file/small fix; run narrow tests; no web, no subagents.",
  },
  BALANCED: {
    order: 3,
    trigger: "score 6-8",
    variant: "high",
    fallback_variant: null,
    subagent_variants: {},
    tools: [
      "read", "glob", "grep", "edit", "write", "shell", "execute",
      "webfetch", "skill", "question",
    ],
    tools_denied: ["websearch", "subagent"],
    tools_conditional: {},
    steps: 40,
    hints: { enabled: false, skill_tool: true, max_hints: 0, min_score: null },
    compaction: { auto: true, background: false, keep: 12000, buffer: "20%", trigger_pct_200k: 80 },
    subagents: {
      enabled: false,
      max_total: 0,
      max_concurrent: 0,
      allowed_agents: [],
      quota: {},
      writers: false,
      depth: 1,
    },
    behavior: "Default coding workhorse; no delegation; auto-hints off (skill tool only for explicit @skill-id).",
  },
  ADVANCED: {
    order: 4,
    trigger: "score 9-12",
    variant: "high",
    fallback_variant: null,
    subagent_variants: { "nx-scout": "low", explore: "low", "nx-verifier": "high" },
    tools: [
      "read", "glob", "grep", "edit", "write", "shell", "execute",
      "webfetch", "skill", "question", "subagent",
    ],
    tools_denied: ["websearch"],
    tools_conditional: {},
    steps: 60,
    hints: { enabled: true, skill_tool: true, max_hints: 2, min_score: 2.0 },
    compaction: { auto: true, background: false, keep: 16000, buffer: "20%", trigger_pct_200k: 80 },
    subagents: {
      enabled: true,
      max_total: 3,
      max_concurrent: 2,
      allowed_agents: ["nx-scout", "explore", "nx-verifier"],
      quota: { "nx-scout": 2, explore: 2, "nx-verifier": 1 },
      writers: false,
      depth: 1,
    },
    behavior: "Broad reads via read-only scouts; clean verifier after multi-file/risky edits; primary writes only.",
  },
  DEEP: {
    order: 5,
    trigger: "score >= 13 OR failed_attempts >= 2 OR deep_cue",
    variant: "max",
    fallback_variant: "high",
    subagent_variants: { "nx-scout": "low", explore: "low", "nx-verifier": "high" },
    tools: [
      "read", "glob", "grep", "edit", "write", "shell", "execute",
      "webfetch", "skill", "question", "subagent",
    ],
    tools_denied: ["websearch"],
    tools_conditional: {},
    steps: 80,
    hints: { enabled: true, skill_tool: true, max_hints: 2, min_score: 2.0 },
    compaction: { auto: true, background: false, keep: 20000, buffer: "20%", trigger_pct_200k: 80 },
    subagents: {
      enabled: true,
      max_total: 4,
      max_concurrent: 3,
      allowed_agents: ["nx-scout", "explore", "nx-verifier"],
      quota: { "nx-scout": 3, explore: 3, "nx-verifier": 1 },
      writers: false,
      depth: 1,
    },
    behavior: "Plan artifact, reproduction, independent verification; after two failures change approach or report blocker; max only here (fallback/opt-out high).",
  },
  AUDIT: {
    order: 6,
    trigger: "pure audit/review intent and no edit intent (precedence override)",
    variant: "high",
    fallback_variant: null,
    subagent_variants: { "nx-verifier": "high", explore: "low" },
    tools: ["read", "glob", "grep", "shell", "execute", "webfetch", "skill", "subagent"],
    tools_denied: ["edit", "write", "websearch", "question"],
    tools_conditional: {},
    steps: 24,
    hints: { enabled: true, skill_tool: true, max_hints: 2, min_score: 2.0 },
    compaction: { auto: true, background: false, keep: 16000, buffer: "20%", trigger_pct_200k: 80 },
    subagents: {
      enabled: true,
      max_total: 2,
      max_concurrent: 2,
      allowed_agents: ["nx-verifier", "explore"],
      quota: { "nx-verifier": 2, explore: 2 },
      writers: false,
      depth: 1,
    },
    behavior: "Findings only: PASS/FAIL/INCONCLUSIVE with evidence, file:line, reproduction/fix direction; no edits, no report file.",
  },
  RESEARCH: {
    order: 7,
    trigger: "pure research/comparison intent and no edit intent (precedence override)",
    variant: "high",
    fallback_variant: null,
    subagent_variants: { "nx-scout": "low", explore: "low", "nx-verifier": "high" },
    tools: ["read", "glob", "grep", "shell", "execute", "webfetch", "skill", "subagent"],
    tools_denied: ["edit", "write", "websearch", "question"],
    tools_conditional: { websearch: "only if a search provider is configured (baseline websearch=false)" },
    steps: 48,
    hints: { enabled: true, skill_tool: true, max_hints: 2, min_score: 2.0 },
    compaction: { auto: true, background: false, keep: 12000, buffer: "25%", trigger_pct_200k: 75 },
    subagents: {
      enabled: true,
      max_total: 5,
      max_concurrent: 5,
      allowed_agents: ["nx-scout", "explore", "nx-verifier"],
      quota: { "nx-scout": 5, explore: 5, "nx-verifier": 1, total_cap: 5 },
      writers: false,
      depth: 1,
    },
    behavior: "3-5 parallel read-only scouts on independent sub-questions; Lead synthesizes with citations; optional clean verifier; no code edits.",
  },
}

// Current package default (nx-build inherits the session model; 11 tools, 60 steps).
const DEFAULT_TOOLS_COUNT = 11
const DEFAULT_STEPS = 60

// ---------------------------------------------------------------------------
// Turkish ASCII folding and normalization
// ---------------------------------------------------------------------------
// ı->i, İ->i, ş/Ş->s, ğ/Ğ->g, ü/Ü->u, ö/Ö->o, ç/Ç->c; then lowercase.
const TR_FOLD_TABLE = {
  "ı": "i", "İ": "i", "I": "i",
  "ş": "s", "Ş": "s",
  "ğ": "g", "Ğ": "g",
  "ü": "u", "Ü": "u",
  "ö": "o", "Ö": "o",
  "ç": "c", "Ç": "c",
}
const TR_FOLD_RE = /[ıİIşŞğĞüÜöÖçÇ]/g

function asciiFoldTurkish(text) {
  if (!text) return ""
  let folded = String(text).replace(TR_FOLD_RE, (ch) => TR_FOLD_TABLE[ch]).toLowerCase()
  if (folded.includes("\u0307")) folded = folded.replace(/\u0307/g, "")
  folded = folded.replace(/\u2019/g, "'").replace(/\u2018/g, "'")
  return folded
}

// Python re.escape equivalent for keyword literals (only regex-special chars).
function regexEscape(word) {
  return String(word).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Unicode word-char class matching Python's Unicode \w (alphanumerics + "_").
const WORD = "\\p{L}\\p{N}_"
const NW_BEFORE = "(?<![" + WORD + "])"
const NW_AFTER = "(?![" + WORD + "])"

function kwRegex(words) {
  const items = Array.from(new Set(words)).sort((a, b) => (b.length - a.length) || (a < b ? -1 : a > b ? 1 : 0))
  const body = items.map(regexEscape).join("|")
  return new RegExp(NW_BEFORE + "(?:" + body + ")" + NW_AFTER, "gu")
}

// ---------------------------------------------------------------------------
// Feature vocabularies (Branch D JSON: adaptive_engine.classifier_rules)
// ---------------------------------------------------------------------------
const ACTION_VERBS = [
  // English (35)
  "fix", "add", "implement", "update", "change", "edit", "write", "create",
  "build", "refactor", "remove", "delete", "rename", "migrate", "upgrade",
  "patch", "repair", "configure", "scaffold", "generate", "replace",
  "rewrite", "extract", "bump", "convert", "debug", "investigate", "trace",
  "review", "audit", "verify", "validate", "profile", "optimize", "run",
  // Turkish, ASCII-folded (25)
  "duzelt", "ekle", "uygula", "guncelle", "degistir", "yaz", "olustur",
  "gelistir", "kaldir", "sil", "yeniden adlandir", "tasi", "onar",
  "calistir", "yapilandir", "incele", "denetle", "dogrula", "duzeltilmis",
  "onlem",
]

const HARD_GROUPS = {
  debug: [
    "debug", "root cause", "investigate", "trace", "diagnose", "why",
    "flaky", "race condition", "intermittent", "regression", "troubleshoot",
    "hata ayikla", "kok neden", "neden", "arastir", "teshis",
  ],
  design: [
    "architecture", "architect", "redesign", "migrate", "migration",
    "breaking change", "schema change", "schema design", "data model",
    "api design", "large refactor", "monorepo", "plan", "refactor",
    "mimari", "yeniden tasarla", "goc",
  ],
  risk: [
    "concurrency", "concurrent", "race", "deadlock", "distributed",
    "security", "vulnerability", "vulnerabilities", "threat model",
    "authentication", "authorization", "auth", "permission", "performance",
    "profiling", "memory leak", "scaling", "complexity", "o(n2)",
    "nested loop", "injection", "ssrf", "toctou", "exploit", "unsafe",
    "es zaman", "es zamanli", "dagitik", "guvenlik", "zafiyet",
    "yetkilendirme", "performans", "bellek sizintisi", "acik", "acigi",
    "sql enjeksiyon",
  ],
}

const SCOPE_KEYWORDS = [
  "across", "end-to-end", "end to end", "cross-cutting", "multi-service",
  "full-stack", "all files", "all routes", "all services", "all tests",
  "all call sites", "all callers", "every file", "every service",
  "every route", "every call", "entire repo", "entire codebase",
  "entire project", "whole repo", "everywhere", "bastan sona", "tum dosya",
  "tum servis", "tum test", "tum proje", "tum kod", "butun",
]

const EDIT_VERBS = [
  "fix", "add", "implement", "update", "change", "edit", "write", "create",
  "build", "refactor", "remove", "delete", "rename", "migrate", "upgrade",
  "patch", "repair", "configure", "scaffold", "generate", "replace",
  "rewrite", "extract", "bump", "convert", "apply",
  // Turkish, ASCII-folded
  "duzelt", "ekle", "uygula", "guncelle", "degistir", "yaz", "olustur",
  "gelistir", "kaldir", "sil", "yeniden adlandir", "tasi", "onar",
  "donustur",
]

const COMMAND_STARTERS = new Set([
  "npm", "pnpm", "yarn", "bun", "npx", "node", "deno", "python",
  "python3", "pytest", "pip", "uv", "poetry", "go", "cargo", "rustc",
  "dotnet", "git", "gh", "pwsh", "powershell", "bash", "sh", "zsh",
  "docker", "kubectl", "helm", "make", "cmake", "ninja", "ruff", "mypy",
  "pyright", "tsc", "eslint", "prettier", "jest", "vitest", "playwright",
  "cypress", "rg", "grep", "find", "curl", "wget",
])

const FILE_EXTENSIONS =
  "py|tsx?|jsx?|mjs|cjs|jsonc?|md|ya?ml|toml|ps1|sh|bash|zsh|go|rs|java|" +
  "kt|kts|c|h|cc|cpp|hpp|cs|rb|php|sql|html|css|scss|vue|svelte|swift|" +
  "lua|r|dart|ex|exs|tf|xml|ini|cfg|conf|env|lock|txt|csv|jsonl"

const FILE_DENY = new Set([
  "node.js", "next.js", "vue.js", "nuxt.js", "react.js", "three.js",
  "d3.js", "express.js", "angular.js", "ember.js", "deno.js", "jest.js",
])

const REPO_SIZE_FLOOR_CUES = [
  "monorepo", "large repo", "large codebase", "entire repo",
  "entire codebase", "whole repo", "all files",
]

const RETRY_CUES = [
  "still fails", "still failing", "still failed", "still broken",
  "still doesn't work", "still doesnt work", "still not working",
  "already tried", "already attempted", "tried that", "tried that already",
  "keeps failing", "keep failing", "fails again", "failed again",
  "failing again", "same error", "same failure", "second attempt",
  "third attempt", "ikinci deneme", "ucuncu deneme", "hala calismiyor",
  "hala basarisiz", "hala ayni hata", "yine basarisiz", "yine ayni hata",
  "tekrar dene", "bir daha dene",
]

const AUDIT_KEYWORDS = [
  "audit", "security review", "code review", "security weaknesses",
  "security vulnerabilities", "vulnerability", "vulnerabilities",
  "threat model", "license audit", "denetim", "guvenlik incelemesi",
  "kod incelemesi", "guvenlik acigi", "guvenlik acigini", "zafiyet",
  "acigi siniflandir",
]

const RESEARCH_KEYWORDS = [
  "research", "survey", "literature review", "trade-off between",
  "trade-offs between", "tradeoff between", "tradeoffs between",
  "state of the art", "literatur",
]

const DEEP_KEYWORDS = [
  "deep dive", "deep-dive", "multi-service", "kok neden analizi",
  "mimariyi yeniden",
]

// ---------------------------------------------------------------------------
// Compiled patterns
// ---------------------------------------------------------------------------
const WS_RE = /\s+/g

// F: URL/email stripping happens on a copy of the original-cased text.
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi
const EMAIL_RE = new RegExp("[\\p{L}\\p{N}_.+-]+@[\\p{L}\\p{N}_-]+(?:\\.[\\p{L}\\p{N}_-]+)+", "gu")
// Pathological-token guard: no plausible path token is >= 300 chars; capping
// run length keeps the path regex linear on adversarial input.
const LONG_RUN_RE = /[\p{L}\p{N}_.@+-]{300,}/gu
const FILE_RE = new RegExp(
  "(?<![\\p{L}\\p{N}_/@])((?:[\\p{L}\\p{N}_.@+-]+/)*[\\p{L}\\p{N}_.@+-]+\\.(?:" +
    FILE_EXTENSIONS +
    ")(?![\\p{L}\\p{N}_]))",
  "giu",
)

// C: fenced blocks first, then inline backtick spans.
const FENCE_RE = /```[^\n`]*\n?([\s\S]*?)```/g
const INLINE_CODE_RE = /`([^`\n]+)`/g

// V
const ACTION_RE = kwRegex(ACTION_VERBS)
const HARD_RES = Object.entries(HARD_GROUPS).map(([name, words]) => [name, kwRegex(words)])
const SCOPE_RE = kwRegex(SCOPE_KEYWORDS)

// R / X
const REPO_FLOOR_RE = kwRegex(REPO_SIZE_FLOOR_CUES)
const RETRY_RE = kwRegex(RETRY_CUES)

// Intent flags
const EDIT_RE = kwRegex(EDIT_VERBS)
const NEGATED_EDIT_RE = new RegExp(
  NW_BEFORE +
    "(?:do not|don't|dont|never|without|no)\\s+" +
    "(?:edit|modif[" + WORD + "]*|chang[" + WORD + "]*|writ[" + WORD + "]*|creat[" + WORD + "]*|" +
    "touch[" + WORD + "]*|implement[" + WORD + "]*|apply|applying|refactor[" + WORD + "]*|" +
    "rewrit[" + WORD + "]*|remov[" + WORD + "]*|delet[" + WORD + "]*|add[" + WORD + "]*)" +
    NW_AFTER +
    "[^.,;!?\\n]*",
  "gu",
)
const RECOMMENDATION_RE = new RegExp(
  NW_BEFORE +
    "what should\\s+(?:i\\s+|we\\s+|you\\s+)?(?:replace|fix|change|edit|modify)" +
    NW_AFTER +
    "[^?.;!?\\n]*",
  "gu",
)
const FIX_NOUN_RE = new RegExp(
  NW_BEFORE +
    "fix\\s+(?:patterns?|approaches?|recommendations?|suggestions?|examples?|" +
    "snippets?|directions?|strateg(?:y|ies)|guidance)" +
    NW_AFTER,
  "gu",
)
const AUDIT_KW_RE = kwRegex(AUDIT_KEYWORDS)
const AUDIT_PATTERNS = [
  [
    "review",
    new RegExp(
      NW_BEFORE +
        "review\\s+(?:(?:this|the|my|a|an|our)\\s+)?(?:" +
        "pr" + NW_AFTER + "|pull request" + NW_AFTER + "|diff" + NW_AFTER + "|changes?" + NW_AFTER + "|" +
        "patch" + NW_AFTER + "|commit" + NW_AFTER + "|code" + NW_AFTER + "|" +
        "implementation" + NW_AFTER + "|fix" + NW_AFTER + "|file" + NW_AFTER + "|" +
        "[" + WORD + "./-]+\\.[" + WORD + "]+)",
      "u",
    ),
  ],
  ["dependency_audit", new RegExp(NW_BEFORE + "dependenc(?:y|ies)\\s+(?:audit|review)" + NW_AFTER, "u")],
  ["compliance_audit", new RegExp(NW_BEFORE + "compliance\\s+(?:audit|check)" + NW_AFTER, "u")],
  [
    "verify_artifact",
    new RegExp(
      NW_BEFORE +
        "verify\\s+(?:(?:this|the|my|a|an)\\s+)?(?:diff|changes?|implementation|fix|patch)" +
        NW_AFTER,
      "u",
    ),
  ],
  ["denetle", new RegExp(NW_BEFORE + "denetle[" + WORD + "]*", "u")],
  ["gozden_gecir", new RegExp(NW_BEFORE + "gozden gecir[" + WORD + "]*", "u")],
  ["dogrula", new RegExp(NW_BEFORE + "dogrula[" + WORD + "]*", "u")],
  ["guvenlik_acisindan_incele", new RegExp(NW_BEFORE + "guvenlik acisindan incele[" + WORD + "]*", "u")],
]
const RESEARCH_KW_RE = kwRegex(RESEARCH_KEYWORDS)
const RESEARCH_PATTERNS = [
  ["research", new RegExp(NW_BEFORE + "research(?:es|ed|ing)?" + NW_AFTER, "u")],
  [
    "compare",
    new RegExp(
      NW_BEFORE +
        "compare\\s+(?:the\\s+|these\\s+|those\\s+|all\\s+)?" +
        "(?:options|approaches|tools|libraries|frameworks|them)" + NW_AFTER,
      "u",
    ),
  ],
  [
    "evaluate",
    new RegExp(
      NW_BEFORE +
        "evaluat(?:e|ing)\\s+(?:the\\s+|these\\s+|those\\s+|all\\s+)?" +
        "(?:options|approaches|tools|libraries|frameworks)" + NW_AFTER,
      "u",
    ),
  ],
  [
    "which_should",
    new RegExp(NW_BEFORE + "which\\s+(?:library|framework|tool|approach)\\s+should" + NW_AFTER, "u"),
  ],
  ["arastir", new RegExp(NW_BEFORE + "arastir[" + WORD + "]*", "u")],
  ["karsilastir", new RegExp(NW_BEFORE + "karsilastir[" + WORD + "]*", "u")],
  ["alternatif_degerlendir", new RegExp(NW_BEFORE + "alternatifleri degerlendir[" + WORD + "]*", "u")],
]
const DEEP_KW_RE = kwRegex(DEEP_KEYWORDS)
const DEEP_PATTERNS = [
  [
    "redesign_architecture",
    new RegExp(NW_BEFORE + "(?:redesign|overhaul)\\s+(?:the\\s+|of the\\s+|our\\s+)?architecture" + NW_AFTER, "u"),
  ],
  ["end_to_end_feature_migration", new RegExp(NW_BEFORE + "end[\\s-]to[\\s-]end\\s+(?:feature|migration)" + NW_AFTER, "u")],
  ["distributed_system", new RegExp(NW_BEFORE + "distributed systems?" + NW_AFTER, "u")],
  ["cross_cutting_refactor", new RegExp(NW_BEFORE + "cross-cutting refactors?" + NW_AFTER, "u")],
  ["full_stack_feature", new RegExp(NW_BEFORE + "full-stack features?" + NW_AFTER, "u")],
  ["uctan_uca", new RegExp(NW_BEFORE + "uctan uca\\s+(?:ozellik|goc)[" + WORD + "]*", "u")],
]

// E: strong error symptoms, matched on folded text with word boundaries.
const ERROR_PATTERNS = [
  ["traceback", new RegExp(NW_BEFORE + "traceback" + NW_AFTER, "u")],
  ["stack_frame", new RegExp("(?<![\\p{L}\\p{N}_.])at\\s+[\\p{L}\\p{N}_.$<>\\[\\]]+\\s*\\([^()\\n]*\\)", "u")],
  ["py_frame", new RegExp(NW_BEFORE + 'file\\s+"[^"\\n]+",\\s+line\\s+\\d+', "u")],
  // "error"/"errors" and *Error class names (ValueError, TypeError, ImportError...).
  ["error", new RegExp(NW_BEFORE + "[" + WORD + "]*errors?" + NW_AFTER, "u")],
  ["exception", new RegExp(NW_BEFORE + "exceptions?" + NW_AFTER, "u")],
  ["panic", new RegExp(NW_BEFORE + "panic(?:ked|s)?" + NW_AFTER, "u")],
  ["fatal", new RegExp(NW_BEFORE + "fatal" + NW_AFTER, "u")],
  ["fail", new RegExp(NW_BEFORE + "fail(?:s|ed|ing|ure)?" + NW_AFTER, "u")],
  ["exit_code", new RegExp(NW_BEFORE + "exit\\s+code\\s+[1-9]\\d*" + NW_AFTER, "u")],
  ["eacces", new RegExp(NW_BEFORE + "eacces" + NW_AFTER, "u")],
  ["econnrefused", new RegExp(NW_BEFORE + "econnrefused" + NW_AFTER, "u")],
  ["enoent", new RegExp(NW_BEFORE + "enoent" + NW_AFTER, "u")],
  ["nullpointer", new RegExp(NW_BEFORE + "nullpointerexception" + NW_AFTER, "u")],
  ["segfault", new RegExp(NW_BEFORE + "segmentation fault" + NW_AFTER, "u")],
  ["stack_trace", new RegExp(NW_BEFORE + "stack trace" + NW_AFTER, "u")],
  ["assertion", new RegExp(NW_BEFORE + "assertion\\s?error" + NW_AFTER, "u")],
  ["expected_got", new RegExp(NW_BEFORE + "expected" + NW_AFTER + "[^\\n]{0,80}?" + NW_BEFORE + "(?:got|received)" + NW_AFTER, "u")],
  ["bug", new RegExp(NW_BEFORE + "bugs?" + NW_AFTER, "u")],
  ["crash", new RegExp(NW_BEFORE + "crash(?:es|ed|ing)?" + NW_AFTER, "u")],
  ["regression", new RegExp(NW_BEFORE + "regressions?" + NW_AFTER, "u")],
  ["flaky", new RegExp(NW_BEFORE + "flaky" + NW_AFTER, "u")],
  ["wrong", new RegExp(NW_BEFORE + "wrong(?:ly)?" + NW_AFTER, "u")],
  ["doesnt_work", new RegExp(NW_BEFORE + "does\\s*(?:n't|nt|not)\\s+work" + NW_AFTER, "u")],
  ["prints_different", new RegExp(NW_BEFORE + "print(?:s|ed|ing)?\\s+(?:a\\s+|an\\s+)?(?:different|wrong)" + NW_AFTER, "u")],
  // Turkish (ASCII-folded, word boundaries)
  ["hata", new RegExp(NW_BEFORE + "hata" + NW_AFTER, "u")],
  ["basarisiz", new RegExp(NW_BEFORE + "basarisiz" + NW_AFTER, "u")],
  ["calismiyor", new RegExp(NW_BEFORE + "calismiyor" + NW_AFTER, "u")],
  ["cokuyor", new RegExp(NW_BEFORE + "cokuyor" + NW_AFTER, "u")],
  ["hatali", new RegExp(NW_BEFORE + "hatali" + NW_AFTER, "u")],
  ["guvenlik_acigi", new RegExp(NW_BEFORE + "guvenlik acigi[" + WORD + "]*", "u")],
  ["acigi", new RegExp(NW_BEFORE + "acigi[" + WORD + "]*", "u")],
  ["vulnerab", new RegExp(NW_BEFORE + "vulnerab[" + WORD + "]*", "u")],
]

// ---------------------------------------------------------------------------
// Feature extraction helpers
// ---------------------------------------------------------------------------
// Python int(): numbers truncate toward zero, booleans are 0/1, decimal
// strings parse, everything else (None, "3.0", NaN...) raises -> null here.
function pyInt(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null
    return Math.trunc(value)
  }
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string") {
    const s = value.trim()
    if (/^[+-]?\d+$/.test(s)) return parseInt(s, 10)
    return null
  }
  return null
}

function nonnegInt(value) {
  const n = pyInt(value)
  return n === null || n < 0 ? 0 : n
}

function lengthPoints(chars) {
  if (chars < 80) return 0
  if (chars < 200) return 1
  if (chars < 500) return 2
  if (chars < 1200) return 3
  return 4
}

function extractFiles(text) {
  // Distinct lowercase path-like tokens with code/doc extensions.
  let cleaned = text.replace(URL_RE, " ")
  // Strip pathological runs before the email/path regexes: both start with an
  // unbounded character class, so a single 100k-char token would otherwise
  // make the scan quadratic. No realistic address/path token is >= 300 chars.
  cleaned = cleaned.replace(LONG_RUN_RE, " ")
  cleaned = cleaned.replace(EMAIL_RE, " ")
  const found = []
  const seen = new Set()
  FILE_RE.lastIndex = 0
  let match
  while ((match = FILE_RE.exec(cleaned)) !== null) {
    const token = match[1].toLowerCase()
    if (FILE_DENY.has(token) || seen.has(token)) continue
    seen.add(token)
    found.push(token)
  }
  return found
}

const HEAD_PREFIXES = new Set(["$", ">", "PS>", "ps>", "PS", "C:\\>", "%"])

function stripChars(s, chars) {
  let start = 0
  let end = s.length
  while (start < end && chars.includes(s[start])) start += 1
  while (end > start && chars.includes(s[end - 1])) end -= 1
  return s.slice(start, end)
}

function headToken(span) {
  const s = span.trim()
  if (!s) return null
  const parts = s.split(/\s+/)
  if (!parts.length) return null
  let head = parts[0]
  if (HEAD_PREFIXES.has(head) && parts.length > 1) head = parts[1]
  head = stripChars(head, "();,:").toLowerCase()
  if (head.endsWith(".exe")) head = head.slice(0, -4)
  return head
}

// Python str.splitlines() line boundaries.
const SPLITLINES_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g

function extractCommands(text) {
  // Distinct command heads from backticked inline spans and fenced blocks.
  const found = []
  const seen = new Set()
  const add = (span) => {
    const head = headToken(span)
    if (head && COMMAND_STARTERS.has(head) && !seen.has(head)) {
      seen.add(head)
      found.push(head)
    }
  }
  FENCE_RE.lastIndex = 0
  let fence
  while ((fence = FENCE_RE.exec(text)) !== null) {
    const lines = fence[1].split(SPLITLINES_RE)
    for (let line of lines) {
      line = line.trim()
      if (!line || line.startsWith("#") || line.startsWith("//")) continue
      add(line)
    }
  }
  const remainder = text.replace(FENCE_RE, " ")
  INLINE_CODE_RE.lastIndex = 0
  let span
  while ((span = INLINE_CODE_RE.exec(remainder)) !== null) {
    add(span[1])
  }
  return found
}

function matchesKw(regex, text) {
  regex.lastIndex = 0
  const out = []
  let m
  while ((m = regex.exec(text)) !== null) {
    out.push(m[0])
    if (m[0] === "") regex.lastIndex += 1
  }
  return out
}

function matchesPatterns(patterns, text) {
  const labels = []
  for (const [label, regex] of patterns) {
    if (!labels.includes(label) && regex.test(text)) labels.push(label)
  }
  return labels
}

function repoPoints(repoFiles) {
  if (repoFiles === null || repoFiles === undefined) return 0
  if (repoFiles <= 200) return 0
  if (repoFiles <= 2000) return 1
  if (repoFiles <= 10000) return 2
  return 3
}

function stepsPoints(prevSteps) {
  if (prevSteps <= 2) return 0
  if (prevSteps <= 7) return 1
  if (prevSteps <= 14) return 2
  return 3
}

function failedPoints(effectiveFailed) {
  if (effectiveFailed <= 0) return 0
  if (effectiveFailed === 1) return 2
  return 3
}

// Rust/C#/JS style repr helpers for Python-identical reason strings.
function pyStrRepr(s) {
  const str = String(s)
  const quote = str.includes("'") && !str.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of str) {
    if (ch === "\\") out += "\\\\"
    else if (ch === quote) out += "\\" + quote
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else out += ch
  }
  return out + quote
}

function pyListRepr(list) {
  return "[" + Array.from(list).map((v) => (typeof v === "string" ? pyStrRepr(v) : pyRepr(v))).join(", ") + "]"
}

function pyRepr(value) {
  if (value === null || value === undefined) return "None"
  if (typeof value === "boolean") return value ? "True" : "False"
  if (typeof value === "string") return pyStrRepr(value)
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(value)
  if (Array.isArray(value)) return pyListRepr(value)
  if (typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .map(([k, v]) => `${pyStrRepr(k)}: ${pyRepr(v)}`)
        .join(", ") +
      "}"
    )
  }
  return String(value)
}

function optsValue(opts, camel, snake, fallback) {
  if (!opts || typeof opts !== "object") return fallback
  if (opts[camel] !== undefined) return opts[camel]
  if (snake && opts[snake] !== undefined) return opts[snake]
  return fallback
}

// ---------------------------------------------------------------------------
// Public feature extractor
// ---------------------------------------------------------------------------
function features(prompt, options) {
  const opts = options && typeof options === "object" ? options : {}
  const prevStepsIn = optsValue(opts, "prevSteps", "prev_steps", 0)
  const failedAttemptsIn = optsValue(opts, "failedAttempts", "failed_attempts", 0)
  const repoFilesIn = optsValue(opts, "repoFiles", "repo_files", null)

  let raw
  if (typeof prompt === "string") raw = prompt
  else if (prompt === null || prompt === undefined) raw = ""
  else raw = String(prompt)

  const text = raw.trim().replace(WS_RE, " ")
  // Python len() counts Unicode code points, matching "collapsed code points".
  const chars = Array.from(text).length
  const folded = asciiFoldTurkish(text)

  // --- L: prompt length -------------------------------------------------
  const L = lengthPoints(chars)

  // --- F: file/path mentions -------------------------------------------
  const files = extractFiles(text)
  const fCount = files.length
  let F
  if (fCount === 0) F = 0
  else if (fCount <= 2) F = 1
  else if (fCount <= 5) F = 2
  else F = 3

  // --- C: command mentions (raw text preserves fenced-block newlines) ----
  const commands = extractCommands(raw)
  const cCount = commands.length
  const C = cCount === 0 ? 0 : cCount === 1 ? 1 : 2

  // --- V: task verbs + hard groups + scope ------------------------------
  const actions = matchesKw(ACTION_RE, folded)
  const actionPoints = actions.length === 0 ? 0 : actions.length === 1 ? 1 : 2
  const hardHits = {}
  for (const [groupName, regex] of HARD_RES) {
    const hits = matchesKw(regex, folded)
    if (hits.length) hardHits[groupName] = hits
  }
  const hardPoints = Math.min(2, Object.keys(hardHits).length)
  const scopeHits = matchesKw(SCOPE_RE, folded)
  const scopePoints = scopeHits.length ? 1 : 0
  const V = Math.min(5, actionPoints + hardPoints + scopePoints)

  // --- E: error presence ------------------------------------------------
  const errorLabels = matchesPatterns(ERROR_PATTERNS, folded)
  const E = errorLabels.length ? 2 : 0

  // --- R: repo size hint + prompt floor ---------------------------------
  const repoFilesNorm = repoFilesIn === null || repoFilesIn === undefined ? null : nonnegInt(repoFilesIn)
  const baseR = repoPoints(repoFilesNorm)
  const floorHits = matchesKw(REPO_FLOOR_RE, folded)
  const promptFloor = floorHits.length > 0
  const R = promptFloor ? Math.max(baseR, 2) : baseR

  // --- S: previous step count -------------------------------------------
  const prevStepsNorm = nonnegInt(prevStepsIn)
  const S = stepsPoints(prevStepsNorm)

  // --- X: failed attempts (runtime vs prompt retry cue) -----------------
  const runtimeFailed = nonnegInt(failedAttemptsIn)
  const retryHits = matchesKw(RETRY_RE, folded)
  const effectiveFailed = Math.max(runtimeFailed, retryHits.length ? 1 : 0)
  const X = failedPoints(effectiveFailed)

  const score = L + F + C + V + E + R + S + X

  // --- Intent flags (folded text) ---------------------------------------
  let masked = folded.replace(NEGATED_EDIT_RE, " ")
  masked = masked.replace(RECOMMENDATION_RE, " ")
  masked = masked.replace(FIX_NOUN_RE, " ")
  const editVerbs = matchesKw(EDIT_RE, masked)
  const editIntent = editVerbs.length > 0

  const auditCueLabels = matchesKw(AUDIT_KW_RE, folded)
  for (const [label, regex] of AUDIT_PATTERNS) {
    if (regex.test(folded)) auditCueLabels.push(label)
  }
  const auditCue = auditCueLabels.length > 0

  const researchCueLabels = matchesKw(RESEARCH_KW_RE, folded)
  for (const [label, regex] of RESEARCH_PATTERNS) {
    if (regex.test(folded)) researchCueLabels.push(label)
  }
  const researchCue = researchCueLabels.length > 0

  const deepCueLabels = matchesKw(DEEP_KW_RE, folded)
  for (const [label, regex] of DEEP_PATTERNS) {
    if (regex.test(folded)) deepCueLabels.push(label)
  }
  const deepCue = deepCueLabels.length > 0

  const pureAudit = auditCue && !editIntent
  const pureResearch = researchCue && !editIntent

  const flags = {
    edit_intent: editIntent,
    audit_cue: auditCue,
    pure_audit: pureAudit,
    research_cue: researchCue,
    pure_research: pureResearch,
    deep_cue: deepCue,
    hard_groups_hit: Object.keys(hardHits),
    retry_cue: retryHits.length > 0,
  }

  const detail = {
    L: { chars },
    F: { count: fCount, files },
    C: { count: cCount, commands },
    V: {
      actions,
      action_points: actionPoints,
      hard_groups: hardHits,
      hard_points: hardPoints,
      scope: scopeHits,
      scope_points: scopePoints,
    },
    E: { labels: errorLabels },
    R: {
      repo_files: repoFilesNorm,
      base_points: baseR,
      prompt_floor: promptFloor,
      prompt_floor_hits: floorHits,
    },
    S: { prev_steps: prevStepsNorm },
    X: {
      runtime_failed: runtimeFailed,
      retry_cue: retryHits.length > 0,
      retry_hits: retryHits,
      effective: effectiveFailed,
    },
    flags: {
      edit_verbs: editVerbs,
      audit_cues: auditCueLabels,
      research_cues: researchCueLabels,
      deep_cues: deepCueLabels,
    },
  }

  return { L, F, C, V, E, R, S, X, score, flags, detail }
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------
function normalizeOverride(override) {
  if (typeof override !== "string") {
    throw new Error("override must be a profile name, got " + pyRepr(override))
  }
  let key = override.trim().toUpperCase().replace(/[\s_]+/g, "-")
  if (key === "ULTRALITE") key = "ULTRA-LITE"
  if (!Object.prototype.hasOwnProperty.call(PROFILES, key)) {
    throw new Error("unknown profile override " + pyStrRepr(override) + "; valid profiles: " + PROFILE_ORDER.join(", "))
  }
  return key
}

function classify(prompt, options) {
  const opts = options && typeof options === "object" ? options : {}
  const prevSteps = optsValue(opts, "prevSteps", "prev_steps", 0)
  const failedAttempts = optsValue(opts, "failedAttempts", "failed_attempts", 0)
  const repoFiles = optsValue(opts, "repoFiles", "repo_files", null)
  const override = optsValue(opts, "override", null, null)

  const feat = features(prompt, { prevSteps, failedAttempts, repoFiles })
  const score = feat.score
  const flags = feat.flags
  const detail = feat.detail
  const xEff = detail.X.effective

  if (override !== null && override !== undefined) {
    const profile = normalizeOverride(override)
    return {
      profile,
      score,
      features: feat,
      reason: `manual_override: forced ${profile} (computed score ${score} ignored)`,
    }
  }

  if (flags.pure_research) {
    const cues = detail.flags.research_cues
    return {
      profile: "RESEARCH",
      score,
      features: feat,
      reason: `pure_research: research cue ${pyListRepr(cues)} and no edit verb remained (score ${score} ignored by precedence 2)`,
    }
  }

  if (flags.pure_audit) {
    const cues = detail.flags.audit_cues
    return {
      profile: "AUDIT",
      score,
      features: feat,
      reason: `pure_audit: audit cue ${pyListRepr(cues)} and no edit verb remained (score ${score} ignored by precedence 3)`,
    }
  }

  const deepTriggers = []
  if (xEff >= 2) deepTriggers.push(`failed_attempts=${xEff} (X>=2)`)
  if (flags.deep_cue) deepTriggers.push(`deep_cue ${pyListRepr(detail.flags.deep_cues)}`)
  if (score >= 13) deepTriggers.push(`score=${score}>=13`)
  if (deepTriggers.length) {
    return {
      profile: "DEEP",
      score,
      features: feat,
      reason: "DEEP: " + deepTriggers.join("; ") + " (precedence 4)",
    }
  }

  if (score >= 9) {
    return {
      profile: "ADVANCED",
      score,
      features: feat,
      reason: `ADVANCED: score ${score} in 9..12 (precedence 5)`,
    }
  }
  if (score >= 6) {
    return {
      profile: "BALANCED",
      score,
      features: feat,
      reason: `BALANCED: score ${score} in 6..8 (precedence 6)`,
    }
  }

  const guardFailures = []
  if (score > 2) guardFailures.push(`score=${score}>2`)
  if (feat.F > 2) guardFailures.push(`F=${feat.F}>2`)
  if (feat.C !== 0) guardFailures.push(`C=${feat.C}>0`)
  if (flags.hard_groups_hit.length) guardFailures.push(`hard_groups=${pyListRepr(flags.hard_groups_hit)}`)
  if (feat.E !== 0) guardFailures.push("E>0")
  if (xEff !== 0) guardFailures.push(`X=${xEff}>0`)

  if (!guardFailures.length) {
    return {
      profile: "ULTRA-LITE",
      score,
      features: feat,
      reason:
        `ULTRA-LITE: score ${score} <= 2 and guard passed ` +
        "(F<=2, C==0, no hard group, E==0, X==0) (precedence 7)",
    }
  }
  return {
    profile: "LITE",
    score,
    features: feat,
    reason: `LITE: score ${score} <= 5; guard failed: ${guardFailures.join(", ")} (precedence 8)`,
  }
}

// ---------------------------------------------------------------------------
// Router hint cap helper (used by the opt-in plugin wiring)
// ---------------------------------------------------------------------------
/**
 * Maximum router hints allowed for a profile, intersected with the configured
 * plugin maxSkillHints. ULTRA-LITE/LITE/BALANCED have hints disabled in the
 * matrix -> 0; ADVANCED/DEEP/AUDIT/RESEARCH -> min(configuredMax, 2).
 */
function hintCap(profile, configuredMaxHints) {
  const p = Object.prototype.hasOwnProperty.call(PROFILES, profile) ? PROFILES[profile] : null
  if (!p || !p.hints || !p.hints.enabled) return 0
  const n = pyInt(configuredMaxHints)
  if (n === null) return p.hints.max_hints
  return Math.max(0, Math.min(n, p.hints.max_hints))
}

module.exports = {
  PROFILES,
  PROFILE_ORDER,
  DEFAULT_TOOLS_COUNT,
  DEFAULT_STEPS,
  asciiFoldTurkish,
  // Python-name alias for porters / parity tools.
  ascii_fold_turkish: asciiFoldTurkish,
  features,
  classify,
  normalizeOverride,
  hintCap,
}
