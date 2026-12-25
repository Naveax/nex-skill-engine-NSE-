/**
 * Tokonom plugin for OpenCode V2 (v2.6.x).
 *
 * Deterministic, zero-LLM-call components:
 *   1. Skill router (prompt hook): appends a one-line pointer to up to N relevant hidden
 *      optional skills to the admitted user prompt. Uses a prebuilt keyword index
 *      (router-index.json) and only names skill IDs. Cache-friendly: the stable prefix
 *      (system, tools, earlier turns) is not modified; the hint is appended at the tail.
 *   2. Tool-output governor (tool execute.after hook): when available, delegates to the
 *      vendored MIT-licensed Chisle compressor (scrub / elide / dedup / command-aware filters,
 *      Read/Edit/Write never compressed, recovery spill under .tokonom/state/chisle).
 *      Falls back to a conservative head/tail shrink only for non-source tools.
 *   3. Delta-Read Receipts (optional, opt-in via `deltaReads: true`; research/delta_reads):
 *      inside the same tool execute.after hook, for the `read` tool only, identical re-reads
 *      (same sha256 + same offset/limit) of a file already read in this session collapse to a
 *      compact receipt; changed files get a one-line CHANGED prefix before the full content.
 *      Runs before the governor and is independent of Chisle (which never compresses `read`).
 *      Per-session in-memory Map only, bounded by deltaReadsMaxFiles (LRU) and
 *      deltaReadsMaxBytes (files above the cap keep only their sha256, never their text).
 *   4. Adaptive profile classifier (optional, opt-in via `adaptive: true`; research/adaptive_port):
 *      in the prompt hook computes the deterministic zero-LLM profile from the prompt text,
 *      emits telemetry event `adaptive` with {sessionID, profile, score}, and only caps router
 *      hints by profile (ULTRA-LITE/LITE/BALANCED -> 0 hints; ADVANCED/DEEP/AUDIT/RESEARCH ->
 *      at most 2). It never changes the model, tools or step limits from this hook.
 *   5. Compaction observation masking (optional, opt-in via `compactionMask: true`; default OFF;
 *      research/compaction_mask): inside the existing `compaction` hook, BEFORE OpenCode appends
 *      its summary prompt, deterministically masks OLD tool-output blocks in `event.messages`
 *      (the K most recent user turns, `compactionMaskKeepTurns` default 2, stay verbatim; old
 *      tool results keep their first lines + critical lines + last 2 lines + a marker; secret-like
 *      tokens in retained old text are redacted; JSON-shaped outputs are only compacted losslessly
 *      or left untouched). Emits telemetry event `compaction_mask`; never mutates when off.
 *
 * Verified against the V2 plugin docs (https://opencode.ai/docs/build/plugins/server/):
 *   export default Plugin.define({ id, setup(ctx) })
 *   ctx.session.hook("prompt", (event) => { event.prompt.text = ... })
 *   ctx.tool.hook("execute.after", (event) => { ... })
 * Live behavior inside OpenCode is verified separately by the installer smoke test.
 */
import { Plugin } from "@opencode/plugin"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { readFileSync, appendFileSync, mkdirSync, existsSync, copyFileSync, readdirSync, unlinkSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

type RouterEntry = { id: string; name: string; description: string; keywords: string[] }
type RouterIndex = { schema_version: number; skills: RouterEntry[] }

const STOPWORDS = new Set(
  ("the a an and or of to in on for with without from by as at is are be been being this that these those it its " +
    "we you they i he she them our your their my me not no do does did done have has had can could should would will " +
    "please help need needs needed want wants make makes let lets use using used into about over under again more most " +
    "some any all each every just only also than then there here what which who whom when where why how if else " +
    "bir ve veya ile icin bu su da de mi mu ama fakat gibi kadar sonra once daha en cok az olan olarak olarak " +
    "yap yapar misin musun lutfen bana beni bizim sizin icin icin").split(/\s+/),
)

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
}

function directoryOfModule(): string {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return process.cwd()
  }
}

function loadIndex(ctx: { location?: { directory?: string } }): RouterEntry[] {
  const candidates = [
    join(ctx.location?.directory ?? process.cwd(), ".opencode", "plugins", "tokonom", "router-index.json"),
    join(directoryOfModule(), "router-index.json"),
  ]
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as RouterIndex
      if (parsed && Array.isArray(parsed.skills)) {
        return parsed.skills.filter((s) => s && typeof s.id === "string" && Array.isArray(s.keywords))
      }
    } catch {
      // missing or invalid index: router stays silent
    }
  }
  return []
}

function loadRouterCore(): { pickSkills: (text: string, index: RouterEntry[], max: number, minScore: number) => RouterEntry[] } | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "router-core.js"))
    if (mod && typeof mod.pickSkills === "function") return mod
  } catch {
    // fall back to the baseline scorer below
  }
  return null
}

type AdaptiveCore = {
  classify: (
    text: string,
    opts?: { prevSteps?: number; failedAttempts?: number; repoFiles?: number | null },
  ) => { profile: string; score: number }
  hintCap: (profile: string, configuredMaxHints?: number) => number
}

function loadAdaptiveCore(): AdaptiveCore | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "adaptive-core.js")) as AdaptiveCore
    if (mod && typeof mod.classify === "function" && typeof mod.hintCap === "function") return mod
  } catch {
    // opt-in feature: stay inactive if the core module is missing or invalid
  }
  return null
}

function loadTaskCoreV2(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "task-core-v2.js"))
    if (mod && typeof mod.compactionPacket === "function" && typeof mod.planPromptReduction === "function") return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadTaskCoreV3(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "task-core-v3.js"))
    if (mod && typeof mod.planTargetedInitialContext === "function" && typeof mod.compactionPacketV3 === "function") return mod
  } catch {
    // opt-in feature: stay inactive if module is missing or invalid
  }
  return null
}

function loadTokonomV6(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "v6-context.js"))
    if (mod && typeof mod.tokonomHook === "function" && typeof mod.pack === "function") return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadTokonomV6Retrieval(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "v6-retrieval.js"))
    if (mod && typeof mod.AuthorizedV6ContextReader === "function") return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadTokonomV7(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "v7-core.js"))
    if (
      mod &&
      typeof mod.evaluateLocal === "function" &&
      typeof mod.normalizeTrace === "function" &&
      typeof mod.minePatterns === "function" &&
      typeof mod.RoutineRegistry === "function" &&
      typeof mod.replayApproved === "function" &&
      typeof mod.loopGuard === "function" &&
      typeof mod.pruneTools === "function"
    ) return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadTokonomV8(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "v8-policy.js"))
    if (
      mod &&
      typeof mod.goUsage === "function" &&
      typeof mod.sessionPlan === "function" &&
      typeof mod.deferUntil === "function" &&
      typeof mod.bundle === "function" &&
      typeof mod.comparePairs === "function" &&
      typeof mod.evaluateLocal === "function" &&
      typeof mod.applyPolicyRequest === "function"
    ) return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadTokonomV9(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "v9-policy.js"))
    if (
      mod &&
      typeof mod.generate === "function" &&
      typeof mod.results === "function" &&
      typeof mod.nextStep === "function" &&
      typeof mod.budget === "function" &&
      typeof mod.evaluateLocal === "function" &&
      typeof mod.applyPolicyRequest === "function"
    ) return mod
  } catch {
    // opt-in feature: stay inactive if the module is missing or invalid
  }
  return null
}

function loadShortEditRef(): any | null {
  try {
    const requireCjs = createRequire(import.meta.url)
    const mod = requireCjs(join(directoryOfModule(), "short-edit-ref.js"))
    if (mod && typeof mod.ShortEditReferenceRegistry === "function") return mod
  } catch {
    // opt-in feature: stay inactive if module is missing or invalid
  }
  return null
}

function pickSkills(text: string, index: RouterEntry[], max: number, minScore: number): RouterEntry[] {
  if (!index.length) return []
  const tokens = new Set(tokenize(text))
  const lower = text.toLowerCase()
  const scored: Array<{ entry: RouterEntry; score: number }> = []
  for (const entry of index) {
    let score = 0
    for (const kw of entry.keywords) {
      const k = String(kw).toLowerCase().trim()
      if (k.length < 3) continue
      if (k.includes(" ")) {
        if (lower.includes(k)) score += 3
      } else if (tokens.has(k)) {
        score += k.length >= 6 ? 2 : 1
      }
    }
    if (tokens.has(entry.id.toLowerCase())) continue // already named by the user
    if (score >= minScore) scored.push({ entry, score })
  }
  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
  return scored.slice(0, max).map((s) => s.entry)
}

const t = (v: unknown): string => (typeof v === "string" ? v : "")

type ChisleCore = {
  compressForOpencode: (
    toolName: string,
    text: string,
    opts: { mode?: string; sessionId?: string; callId?: string; command?: string; stateDir?: string },
  ) => string | null
}

function loadChisle(ctx: { location?: { directory?: string } }): ChisleCore | null {
  const requireCjs = createRequire(import.meta.url)
  const candidates = [
    join(directoryOfModule(), "vendor", "chisle", "chisle-compress-output.js"),
    join(ctx.location?.directory ?? process.cwd(), ".opencode", "plugins", "tokonom", "vendor", "chisle", "chisle-compress-output.js"),
  ]
  for (const file of candidates) {
    try {
      const mod = requireCjs(file) as ChisleCore
      if (mod && typeof mod.compressForOpencode === "function") return mod
    } catch {
      // try next candidate
    }
  }
  return null
}

// Conservative fallback only; never touch read/edit/write/patch results.
const LEGACY_SAFE_TOOLS = new Set(["shell", "bash", "webfetch", "websearch", "grep", "glob", "list"])

function shrinkString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.65)
  const tail = maxChars - head
  const omitted = text.length - maxChars
  return (
    text.slice(0, head) +
    `\n[... tokonom governor: ${omitted} chars omitted; re-run the command with a narrower filter or redirect output to a file and grep it ...]\n` +
    text.slice(text.length - tail)
  )
}

function shrinkResultLegacy(event: any, maxChars: number): number {
  const tool = t(event?.tool).toLowerCase()
  if (!LEGACY_SAFE_TOOLS.has(tool)) return 0
  const result = event?.result
  if (!result || typeof result !== "object") return 0
  let saved = 0
  for (const key of ["content", "output", "text"]) {
    const v = result[key]
    if (typeof v === "string" && v.length > maxChars) {
      const next = shrinkString(v, maxChars)
      saved += v.length - next.length
      result[key] = next
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === "object" && typeof item.text === "string" && item.text.length > maxChars) {
          const next = shrinkString(item.text, maxChars)
          saved += item.text.length - next.length
          item.text = next
        }
      }
    }
  }
  return saved
}

// Critical diagnostic lines that must not disappear into a lossy elision.
// The final alternative retains diagnostic-location lines anchored at line start with a
// known code-file extension: compiler/Rust `--> src/ledger.rs:42:5`, Go/test
// `ledger_test.go:42: msg`, stack frames `/srv/app/ledger.go:42 +0x1d`, Windows
// `C:\repo\file.ts:12:3`. URLs, times and versions do not match (no known extension).
const CRITICAL_LINE = /(?<![A-Za-z0-9])(?:FATAL|ERRORS?|FAIL(?:ED|S|ING|URES?)?|PANIC(?:KED|S)?|CRITICAL|WARNINGS?|WARN)(?![A-Za-z0-9])|\b[A-Z][A-Za-z0-9_]*(?:Errors?|Exceptions?|Faults?)\b|\b(?:TRACEBACK|EXCEPTIONS?|ASSERTIONERROR)\b|^\s*E\s+|^\s*>\s+assert\b|^not ok \d+\b|^\s*[✗✘×✕]\s|\b(?:KR[İI]T[İI]K|HATASI|HATA|BAŞARISIZLIK|BAŞARISIZ|BASARISIZLIK|BASARISIZ|ÖLÜMCÜL|OLUMCUL)\b|^\s*File ".*", line \d+|^\s*at\s+\S.*:\d+(?::\d+)?\)?\s*$|\bexit(?:ed)?(?:\s+with)?(?:\s+exit)?\s+(?:code|status)\s*[:=]?\s*[1-9]\d*\b|\bexit_?code\b["']?\s*[:=]\s*["']?[1-9]\d*\b|\b(?:segfault|segmentation fault|core dumped|oom[- ]killer|out of memory|killed)\b|\bSIG(?:SEGV|KILL|ABRT|BUS|ILL|TERM|QUIT)\b|\btimed?[ _-]?out\b|\btimeout\b|\b(?:returned|exited)\s+non-?zero\b|\b(?:undefined reference|unresolved external|undefined symbol|undefined|cannot find|not found|ld returned [1-9]\d*)\b|\bERR!|\\+n(?:ERROR|FATAL|FAILED|FAILURE|CRITICAL|WARNINGS?|WARN|TRACEBACK|EXCEPTION|PANIC)\b|\b(?:SEGV|ABORT)\b|\bE_[A-Z0-9_]{2,}\b|^\s*(?:-->\s*)?(?:[A-Za-z]:)?[^\s:()\[\]]+\.(?:py|rs|js|jsx|ts|tsx|java|cs|go|rb|php|lua|luau|cpp|cc|c|h|hpp):\d+(?::\d+)?(?::|\s|$)/i
// Output that must never be compressed or spilled: credential/secret material, SQL migrations, stack traces.
const SENSITIVE_OUTPUT = /-----BEGIN [A-Z ]*(?:PRIVATE KEY(?: BLOCK)?|CERTIFICATE|OPENSSH|PGP)-----|\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b|\b(?:sk|rk)[_-](?:live|test|proj)[_-][A-Za-z0-9_-]{4,}|\bgithub_pat_[A-Za-z0-9_]{10,}|\bglpat-[A-Za-z0-9_-]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAIza[0-9A-Za-z_-]{10,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:postgres(?:ql)?(?:\+[a-z0-9]+)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|mssql|amqp|amqps|https?):\/\/[^\s:@\/]*:[^\s@\/]+@|\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*[A-Za-z0-9/+=]{16,}|(?:^|["'])\s*(?:CREATE|ALTER|DROP|TRUNCATE)\s+(?:OR\s+REPLACE\s+|UNIQUE\s+|TEMP(?:ORARY)?\s+|MATERIALIZED\s+)?(?:TABLE|INDEX|VIEW|SCHEMA)\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*['"][^'"\s]{8,}['"]|\b(?=[A-Za-z0-9+/]{60,}={0,2}\b)(?=[A-Za-z0-9+/]*[+/=])[A-Za-z0-9+/]+={0,2}\b/im

const ANSI_ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

function normalizeForCompare(text: string): string {
  return text
    .normalize("NFKC")
    .replace(ANSI_ESCAPES, "")                 // full CSI (incl. private modes) + OSC escapes
    .replace(/[\u200B-\u200D\uFEFF]/g, "")      // zero-width chars
    .replace(/\s+/g, " ")
    .trim()
}

function criticalLines(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r\n|\r|\n/)) {
    const s = normalizeForCompare(line)
    if (s && CRITICAL_LINE.test(s)) out.push(s)
  }
  return out
}

function hasSpillMarker(text: string): boolean {
  return /\bFull output:\s+\S+/.test(text)
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Delta-Read Receipts: pure helpers (mirrored by research/delta_reads/mirror_test.cjs)
// ---------------------------------------------------------------------------

type DeltaReadEntry = {
  sha256: string
  /** Full text, or null when the read exceeded deltaReadsMaxBytes (hash only). */
  text: string | null
  bytes: number
  reads: number
  /** Normalized "offset:limit" window of the last stored read. */
  range: string
}

const DELTA_RECEIPT_PREFIX = "[tokonom delta-read]"

function deltaNormRangeValue(v: unknown): string {
  if (v === undefined || v === null || v === "") return ""
  const n = Number(v)
  return Number.isFinite(n) ? String(n) : String(v)
}

function deltaRangeKey(input: any): string {
  return `${deltaNormRangeValue(input?.offset)}:${deltaNormRangeValue(input?.limit)}`
}

/**
 * Extracts the text of a `read` tool result (string, {type:'text'} array, or a single text
 * part) and returns a function that rewrites the same shape with new text. Returns null on
 * any unexpected shape so callers skip instead of throwing.
 */
function extractReadParts(content: unknown): { text: string; apply: (next: string) => unknown } | null {
  if (typeof content === "string") {
    return { text: content, apply: (next) => next }
  }
  const isTextPart = (p: any): boolean => !!p && typeof p === "object" && p.type === "text" && typeof p.text === "string"
  if (Array.isArray(content)) {
    const textParts = content.filter(isTextPart)
    if (textParts.length === 0) return null
    const text = textParts.map((p: any) => p.text as string).join("")
    return {
      text,
      apply: (next) => {
        const out: unknown[] = []
        let placed = false
        for (const part of content) {
          if (isTextPart(part)) {
            if (!placed) {
              out.push({ ...(part as any), text: next })
              placed = true
            }
            // extra text parts are folded into the single rewritten text part
          } else {
            out.push(part)
          }
        }
        return out
      },
    }
  }
  if (isTextPart(content)) {
    const part = content as any
    return { text: part.text as string, apply: (next) => ({ ...part, text: next }) }
  }
  return null
}

// ---------------------------------------------------------------------------
// Compaction observation masking: pure helpers (opt-in via `compactionMask: true`)
//
// Mirrors R28-MASK-MODEL's Policy A `stub-old-tools` K=2 + deterministic secret redaction
// (research/observation_masking/mask.py, research/masking_model), applied to OpenCode's
// compaction request (`event.messages`, `@opencode/ai/effect` Message objects in hook shape)
// before the summary prompt is appended. Default OFF: when the option is not exactly `true`
// this code never runs and `event.messages` is untouched.
// ---------------------------------------------------------------------------

const COMPACTION_MASK_PLACEHOLDER = "<redacted-secret>"
const COMPACTION_MASK_HEAD_LINES = 4 // first line ("$ command" / first output line) + next 3 lines
const COMPACTION_MASK_TAIL_LINES = 2
// R28 Policy A critical-line signals (case-sensitive, as in mask.py) on top of the plugin's
// diagnostic CRITICAL_LINE regex above: checksum/sha/migration/pool_max/API-version lines.
const COMPACTION_MASK_EXTRA_CRITICAL = /checksum|sha|migration|pool_max|\/v[0-9]/
const COMPACTION_MASK_MARKER = (lines: number, chars: number) =>
  `[tokonom: ${lines} lines / ${chars} chars masked before compaction; full output remains in session history/spill]`
const COMPACTION_MASK_ALREADY_MASKED = /\[tokonom: \d+ lines \/ \d+ chars masked before compaction; full output remains in session history\/spill\]\s*$/

// Ordered secret-shape rules (same family as the Chisle guard SENSITIVE_OUTPUT regex: private
// key blocks, JWT, provider tokens, Bearer/Basic credentials, URL credentials, key=value
// secrets, long base64). Shape-based only; no transcript-specific literals.
const COMPACTION_MASK_SECRET_RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY(?: BLOCK)?|OPENSSH|PGP|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*-----/g, COMPACTION_MASK_PLACEHOLDER],
  [/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY(?: BLOCK)?|OPENSSH|PGP|CERTIFICATE)-----/g, COMPACTION_MASK_PLACEHOLDER],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\b(?:sk|rk)[_-](?:live|test|proj)[_-][A-Za-z0-9_-]{4,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bglpat-[A-Za-z0-9_-]{8,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b/g, COMPACTION_MASK_PLACEHOLDER],
  [/\bAIza[0-9A-Za-z_-]{10,}/g, COMPACTION_MASK_PLACEHOLDER],
  [/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1$2${COMPACTION_MASK_PLACEHOLDER}`],
  [/\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|mssql|amqp|amqps|https?):\/\/[^\s:@\/]*:)[^\s@\/]+@/g, `$1${COMPACTION_MASK_PLACEHOLDER}@`],
  [/\b([A-Za-z0-9_.-]*?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|token(?![A-Za-z0-9_-]))[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|(?!\$\{|\$[A-Za-z_]|\{\{|<|%[A-Za-z_]+%|[xX*]{3,}(?![A-Za-z0-9]))[^\s'"`,;]{8,})/gi, `$1${COMPACTION_MASK_PLACEHOLDER}`],
  [/(?<![A-Za-z0-9+/=])(?=[A-Za-z0-9+/]{60,}={0,2}(?![A-Za-z0-9+/=]))(?=[A-Za-z0-9+/]*[+/=])[A-Za-z0-9+/]+={0,2}/g, COMPACTION_MASK_PLACEHOLDER],
]

export type CompactionMaskStats = {
  messages: number
  toolBlocksSeen: number
  maskedBlocks: number
  beforeChars: number
  afterChars: number
  savedChars: number
  keptCriticalLines: number
}

function compactionMaskEmptyStats(messages: number): CompactionMaskStats {
  return { messages, toolBlocksSeen: 0, maskedBlocks: 0, beforeChars: 0, afterChars: 0, savedChars: 0, keptCriticalLines: 0 }
}

/** Deterministic shape-based secret redaction for text that remains in the compaction request. */
export function redactCompactionSecrets(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text
  let out = text
  for (const [pattern, replacement] of COMPACTION_MASK_SECRET_RULES) {
    pattern.lastIndex = 0
    out = out.replace(pattern, replacement)
  }
  return out
}

function redactJsonStrings(value: unknown): unknown {
  if (typeof value === "string") return redactCompactionSecrets(value)
  if (Array.isArray(value)) return value.map(redactJsonStrings)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactJsonStrings(item)
    return out
  }
  return value
}

function compactionMaskCriticalLine(line: string): boolean {
  return CRITICAL_LINE.test(line) || COMPACTION_MASK_EXTRA_CRITICAL.test(line)
}

type CompactionToolTextResult = {
  text: string
  changed: boolean
  masked: boolean
  criticalKept: number
  redacted: boolean
}

/**
 * Mask one old tool-result text block. Never larger: returns the original text unless the
 * replacement is strictly shorter. JSON-shaped text (object/array) is never line-stubbed:
 * string values are redacted and the compact JSON is used only if strictly shorter and still
 * parses back; otherwise the block is left untouched.
 */
function maskCompactionToolText(text: string): CompactionToolTextResult {
  const unchanged: CompactionToolTextResult = { text, changed: false, masked: false, criticalKept: 0, redacted: false }
  if (typeof text !== "string" || text.length === 0) return unchanged
  // Already masked by this plugin (e.g. a compaction hook re-run on the same request): keep as is.
  if (COMPACTION_MASK_ALREADY_MASKED.test(text)) return unchanged
  const trimmed = text.trim()
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === "object") {
        const compactOriginal = JSON.stringify(parsed)
        const compactRedacted = JSON.stringify(redactJsonStrings(parsed))
        if (typeof compactRedacted === "string" && tryJson(compactRedacted) !== undefined && compactRedacted.length < text.length) {
          return {
            text: compactRedacted,
            changed: true,
            masked: false,
            criticalKept: 0,
            redacted: compactRedacted !== compactOriginal,
          }
        }
        return unchanged
      }
    } catch {
      // not valid JSON after all: fall through to plain-text masking
    }
  }
  const redactedText = redactCompactionSecrets(text)
  const redacted = redactedText !== text
  const lines = redactedText.split("\n")
  const n = lines.length
  let next = redactedText
  let masked = false
  let criticalKept = 0
  if (n > COMPACTION_MASK_HEAD_LINES + COMPACTION_MASK_TAIL_LINES) {
    const keep = new Set<number>()
    for (let i = 0; i < COMPACTION_MASK_HEAD_LINES; i++) keep.add(i)
    for (let i = n - COMPACTION_MASK_TAIL_LINES; i < n; i++) keep.add(i)
    for (let i = COMPACTION_MASK_HEAD_LINES; i < n - COMPACTION_MASK_TAIL_LINES; i++) {
      if (compactionMaskCriticalLine(lines[i])) {
        keep.add(i)
        criticalKept += 1
      }
    }
    let omittedLines = 0
    let omittedChars = 0
    for (let i = 0; i < n; i++) {
      if (!keep.has(i)) {
        omittedLines += 1
        omittedChars += lines[i].length
      }
    }
    if (omittedLines > 0) {
      const kept: string[] = []
      for (let i = 0; i < n; i++) if (keep.has(i)) kept.push(lines[i])
      kept.push(COMPACTION_MASK_MARKER(omittedLines, omittedChars))
      next = kept.join("\n")
      masked = true
    }
  }
  if (next.length >= text.length) return unchanged
  return { text: next, changed: true, masked, criticalKept, redacted }
}

/**
 * Pure compaction-request masking. `messages` is the array OpenCode passes to the `compaction`
 * hook (hook-shape LLM messages with role "user" | "assistant" | "tool" | "system"; tool results
 * are `{type:"tool-result", result:{type:"text"|"content"|"json"|"error", value}}` parts).
 *
 * A tool-result part is OLD when at least `keepTurns` user-role messages come strictly after its
 * message. Old text-bearing tool-result parts (result.type "text" | "content") are stubbed +
 * redacted; recent tool-result parts, JSON/error results, non-tool parts and every other field
 * (ids, roles, tool-call/result pairing, order, provider metadata) are never touched. The input
 * is never mutated: unchanged messages keep their identity, changed messages/parts are copied.
 */
export function maskCompactionMessages(
  messages: any[],
  keepTurns: number = 2,
): { messages: any[]; stats: CompactionMaskStats; changed: boolean } {
  if (!Array.isArray(messages)) return { messages, stats: compactionMaskEmptyStats(0), changed: false }
  const stats = compactionMaskEmptyStats(messages.length)
  if (messages.length === 0) return { messages, stats, changed: false }
  const k = Number.isFinite(Number(keepTurns)) ? Math.max(0, Math.floor(Number(keepTurns))) : 2
  // ages[i] = number of user-role messages strictly after message i.
  const ages = new Array<number>(messages.length).fill(0)
  let usersAfter = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    ages[i] = usersAfter
    const message = messages[i]
    if (message && typeof message === "object" && message.role === "user") usersAfter += 1
  }
  let anyChanged = false
  const nextMessages = messages.map((message, index) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) return message
    const old = ages[index] >= k
    let messageChanged = false
    const nextContent = message.content.map((part: any) => {
      if (!part || typeof part !== "object" || part.type !== "tool-result" || part.running === true) return part
      stats.toolBlocksSeen += 1
      if (!old) return part
      const result = part.result
      if (!result || typeof result !== "object") return part
      if (result.type === "text" && typeof result.value === "string") {
        const before = result.value.length
        const maskedText = maskCompactionToolText(result.value)
        stats.beforeChars += before
        stats.afterChars += maskedText.text.length
        if (!maskedText.changed) return part
        if (maskedText.masked) {
          stats.maskedBlocks += 1
          stats.keptCriticalLines += maskedText.criticalKept
        }
        messageChanged = true
        return { ...part, result: { ...result, value: maskedText.text } }
      }
      if (result.type === "content" && Array.isArray(result.value)) {
        let contentChanged = false
        let anyMasked = false
        let critical = 0
        const nextValue = result.value.map((item: any) => {
          if (!item || typeof item !== "object" || item.type !== "text" || typeof item.text !== "string") return item
          const before = item.text.length
          const maskedText = maskCompactionToolText(item.text)
          stats.beforeChars += before
          stats.afterChars += maskedText.text.length
          if (!maskedText.changed) return item
          contentChanged = true
          if (maskedText.masked) {
            anyMasked = true
            critical += maskedText.criticalKept
          }
          return { ...item, text: maskedText.text }
        })
        if (!contentChanged) return part
        if (anyMasked) {
          stats.maskedBlocks += 1
          stats.keptCriticalLines += critical
        }
        messageChanged = true
        return { ...part, result: { ...result, value: nextValue } }
      }
      // result.type "json" is already structured (never re-serialized here), "error" carries a
      // SessionError payload, anything unknown is skipped: leave the part untouched.
      return part
    })
    if (!messageChanged) return message
    anyChanged = true
    return { ...message, content: nextContent }
  })
  stats.savedChars = stats.beforeChars - stats.afterChars
  return { messages: anyChanged ? nextMessages : messages, stats, changed: anyChanged }
}

export default Plugin.define({
  id: "tokonom",
  async setup(ctx) {
    const opts = (ctx.options ?? {}) as Record<string, unknown>
    const routerEnabled = opts.router !== false
    const governorEnabled = opts.governor !== false
    const maxHints = Number.isFinite(Number(opts.maxSkillHints)) ? Math.max(0, Math.min(5, Number(opts.maxSkillHints))) : 3
    const minScore = Number.isFinite(Number(opts.minRouterScore)) ? Number(opts.minRouterScore) : 2
    const governorChars = Number.isFinite(Number(opts.governorChars)) ? Math.max(4000, Number(opts.governorChars)) : 24000
    const chisleMaxChars = Number.isFinite(Number(opts.chisleMaxChars)) ? Math.max(2000, Math.min(32000, Number(opts.chisleMaxChars))) : 6000
    const compressorMode = t(opts.compressorMode) || "default"
    const telemetryEnabled = opts.telemetry !== false
    const guardEnabled = opts.chisleGuard !== false
    const handoffSnapshot = opts.handoffSnapshot !== false
    const deltaReadsEnabled = opts.deltaReads === true
    const adaptiveOptIn = opts.adaptive === true
    const taskCoreV2Enabled = opts.taskCoreV2 === true
    const taskCoreV3Enabled = opts.taskCoreV3 === true
    const tokonomV6Enabled = opts.tokonomV6 === true
    const tokonomV6RetrievalEnabled = opts.tokonomV6Retrieval === true
    const tokonomV7Enabled = opts.tokonomV7 === true
    const tokonomV7IsolatedTest = opts.tokonomV7IsolatedTest === true
    const tokonomV7RequestedMode = typeof opts.tokonomV7Mode === "string" ? opts.tokonomV7Mode : (process.env.NEX_AP_V7_MODE ?? process.env.MODEL_ROUTER_V7_MODE ?? "off")
    const tokonomV8Enabled = opts.tokonomV8 === true
    const tokonomV8IsolatedTest = opts.tokonomV8IsolatedTest === true
    const tokonomV8RequestedMode = typeof opts.tokonomV8Mode === "string" ? opts.tokonomV8Mode : (process.env.NEX_AP_V8_MODE ?? process.env.MODEL_ROUTER_V8_MODE ?? "off")
    const tokonomV9Enabled = opts.tokonomV9 === true
    const tokonomV9IsolatedTest = opts.tokonomV9IsolatedTest === true
    const tokonomV9RequestedMode = typeof opts.tokonomV9Mode === "string" ? opts.tokonomV9Mode : (process.env.MODEL_ROUTER_V9_MODE ?? process.env.NEX_AP_V9_MODE ?? "off")
    const shortEditRefsEnabled = opts.shortEditRefs === true
    const compactionMaskEnabled = opts.compactionMask === true
    const rawMaskKeepTurns = opts.compactionMaskKeepTurns
    const compactionMaskKeepTurns =
      rawMaskKeepTurns === undefined || rawMaskKeepTurns === null || rawMaskKeepTurns === "" || !Number.isFinite(Number(rawMaskKeepTurns))
        ? 2
        : Math.max(0, Math.floor(Number(rawMaskKeepTurns)))
    const deltaReadsMaxFiles = Number.isFinite(Number(opts.deltaReadsMaxFiles)) ? Math.max(1, Math.floor(Number(opts.deltaReadsMaxFiles))) : 200
    const deltaReadsMaxBytes = Number.isFinite(Number(opts.deltaReadsMaxBytes)) ? Math.max(0, Math.floor(Number(opts.deltaReadsMaxBytes))) : 262144
    const baseDir = ctx.location?.directory ?? process.cwd()
    const stateDir = join(baseDir, ".tokonom", "state", "chisle")
    const shortEdit = shortEditRefsEnabled ? loadShortEditRef() : null
    const shortEditRegistry = shortEdit ? new shortEdit.ShortEditReferenceRegistry({ projectSalt: createHash("sha256").update(baseDir).digest("hex") }) : null
    const telemetryFile = opts.telemetryDir
      ? join(t(opts.telemetryDir), "events.jsonl")
      : join(baseDir, ".tokonom", "telemetry", "events.jsonl")
    let toolCharsSaved = 0
    let toolCalls = 0
    let deltaCharsSaved = 0
    // Per-session, in-memory only: sessionID -> (path -> last read entry). Never persisted.
    const deltaStores = new Map<string, Map<string, DeltaReadEntry>>()

    const emit = (event: string, data: Record<string, unknown>) => {
      if (!telemetryEnabled) return
      try {
        mkdirSync(dirname(telemetryFile), { recursive: true })
        appendFileSync(telemetryFile, JSON.stringify({ ts: new Date().toISOString(), plugin: "tokonom", event, ...data }) + "\n", "utf8")
      } catch {
        // telemetry must never break a request
      }
    }

    const index = routerEnabled ? loadIndex(ctx as any) : []
    const chisle = governorEnabled ? loadChisle(ctx as any) : null
    const routerCore = routerEnabled ? loadRouterCore() : null
    const adaptive = adaptiveOptIn ? loadAdaptiveCore() : null
    const adaptiveEnabled = adaptive !== null
    const taskCoreV2 = taskCoreV2Enabled ? loadTaskCoreV2() : null
    const taskCoreV3 = taskCoreV3Enabled ? loadTaskCoreV3() : null
    const tokonomV6 = tokonomV6Enabled ? loadTokonomV6() : null
    const tokonomV6Retrieval = tokonomV6RetrievalEnabled ? loadTokonomV6Retrieval() : null
    const tokonomV7 = tokonomV7Enabled ? loadTokonomV7() : null
    const tokonomV7Mode = tokonomV7
      ? tokonomV7.resolveMode({ mode: tokonomV7RequestedMode, env: process.env, isolatedTest: tokonomV7IsolatedTest })
      : "off"
    const tokonomV8 = tokonomV8Enabled ? loadTokonomV8() : null
    const tokonomV8Mode = tokonomV8
      ? tokonomV8.resolveMode({ mode: tokonomV8RequestedMode, env: process.env, isolatedTest: tokonomV8IsolatedTest })
      : "off"
    const tokonomV9 = tokonomV9Enabled ? loadTokonomV9() : null
    const tokonomV9Mode = tokonomV9
      ? tokonomV9.resolveMode({ mode: tokonomV9RequestedMode, env: process.env, isolatedTest: tokonomV9IsolatedTest })
      : "off"
    emit("plugin.loaded", { router: routerEnabled, routerEntries: index.length, routerCore: routerCore ? "improved" : "baseline", governor: governorEnabled, compressor: chisle ? "chisle" : "legacy", chisleMaxChars, telemetry: telemetryEnabled, deltaReads: deltaReadsEnabled, deltaReadsMaxFiles, deltaReadsMaxBytes, taskCoreV2: taskCoreV2 !== null, taskCoreV2Flag: taskCoreV2Enabled, taskCoreV3: taskCoreV3 !== null, taskCoreV3Flag: taskCoreV3Enabled, tokonomV6: tokonomV6 !== null, tokonomV6Flag: tokonomV6Enabled, tokonomV6Retrieval: tokonomV6Retrieval !== null, tokonomV6RetrievalFlag: tokonomV6RetrievalEnabled, ...(tokonomV7Enabled ? { tokonomV7: tokonomV7 !== null, tokonomV7Flag: tokonomV7Enabled, tokonomV7Mode, tokonomV7IsolatedTest } : {}), ...(tokonomV8Enabled ? { tokonomV8: tokonomV8 !== null, tokonomV8Flag: tokonomV8Enabled, tokonomV8Mode, tokonomV8IsolatedTest } : {}), ...(tokonomV9Enabled ? { tokonomV9: tokonomV9 !== null, tokonomV9Flag: tokonomV9Enabled, tokonomV9Mode, tokonomV9IsolatedTest } : {}), shortEditRefs: shortEditRegistry !== null, shortEditRefsFlag: shortEditRefsEnabled, ...(adaptiveEnabled ? { adaptive: true } : {}), ...(compactionMaskEnabled ? { compactionMask: true, compactionMaskKeepTurns } : {}) })

    const deltaStoreFor = (sessionKey: string): Map<string, DeltaReadEntry> => {
      let store = deltaStores.get(sessionKey)
      if (!store) {
        store = new Map<string, DeltaReadEntry>()
        deltaStores.set(sessionKey, store)
      }
      return store
    }

    // Map insertion order is the LRU order: every touch re-inserts at the end, eviction pops the front.
    const deltaTouch = (store: Map<string, DeltaReadEntry>, pathKey: string, entry: DeltaReadEntry): void => {
      if (store.has(pathKey)) store.delete(pathKey)
      store.set(pathKey, entry)
      while (store.size > deltaReadsMaxFiles) {
        const oldest = store.keys().next().value
        if (oldest === undefined) break
        store.delete(oldest)
      }
    }

    /**
     * Delta-Read Receipts for the `read` tool only. Runs before the governor; Chisle's OpenCode
     * allowlist never includes `read`, so a receipt or prefixed read is never compressed again.
     * Always passes through unchanged for first reads, different offset/limit windows, non-read
     * tools, failed calls, or anything unexpected (try/catch below).
     */
    const processDeltaRead = (event: any): void => {
      const tool = t(event?.tool)
      if (tool.toLowerCase() !== "read") return
      const sessionID = t(event?.sessionID)
      const pathValue = t(event?.input?.path) || t(event?.input?.filePath) || t(event?.input?.file_path)
      let beforeChars = 0
      try {
        const status = t(event?.status) || "unknown"
        const result = event?.result
        const parts = result && typeof result === "object" ? extractReadParts(result.content) : null
        beforeChars = parts ? parts.text.length : 0
        if (status !== "completed" || !result || typeof result !== "object") {
          emit("delta_read", { sessionID, tool, path: pathValue, action: "skipped", beforeChars, afterChars: beforeChars, savedChars: 0, reason: "not_completed" })
          return
        }
        if (!pathValue) {
          emit("delta_read", { sessionID, tool, path: pathValue, action: "skipped", beforeChars, afterChars: beforeChars, savedChars: 0, reason: "missing_path" })
          return
        }
        if (!parts) {
          emit("delta_read", { sessionID, tool, path: pathValue, action: "skipped", beforeChars: 0, afterChars: 0, savedChars: 0, reason: "no_text" })
          return
        }
        const text = parts.text
        const bytes = Buffer.byteLength(text, "utf8")
        const sha256 = createHash("sha256").update(text, "utf8").digest("hex")
        const sha12 = sha256.slice(0, 12)
        const range = deltaRangeKey(event?.input)
        const store = deltaStoreFor(sessionID)
        const prev = store.get(pathValue)
        const storedText = bytes <= deltaReadsMaxBytes ? text : null
        const finish = (action: "first" | "unchanged" | "changed" | "skipped", nextText: string, newContent: unknown, extra?: Record<string, unknown>) => {
          const afterChars = nextText.length
          const savedChars = beforeChars - afterChars
          if (newContent !== undefined) event.result = { ...result, content: newContent }
          if (savedChars > 0) deltaCharsSaved += savedChars
          emit("delta_read", {
            sessionID, tool, path: pathValue, action, beforeChars, afterChars,
            savedChars, bytes, sha256: sha12, reads: extra?.reads ?? (prev ? prev.reads + 1 : 1),
            ...(extra ?? {}),
          })
        }

        if (prev && prev.range === range) {
          if (prev.sha256 === sha256) {
            // Identical re-read (same content hash, same offset/limit window).
            const receipt = `${DELTA_RECEIPT_PREFIX} ${pathValue} unchanged since your last read (${bytes} bytes, sha256 ${sha12}). Re-read a specific line range if you need it again.`
            deltaTouch(store, pathValue, { sha256, text: storedText, bytes, reads: prev.reads + 1, range })
            if (receipt.length < beforeChars) {
              finish("unchanged", receipt, parts.apply(receipt))
            } else {
              // Receipt is not shorter than the original: pass the original through untouched.
              finish("skipped", text, undefined, { reason: "receipt_not_shorter" })
            }
            return
          }
          // Same window, different content hash: file changed since the stored read.
          const prefix = `${DELTA_RECEIPT_PREFIX} ${pathValue} CHANGED since your last read (old sha ${prev.sha256.slice(0, 12)}, new sha ${sha12}); the full new content follows.`
          const nextText = prefix + "\n" + text
          deltaTouch(store, pathValue, { sha256, text: storedText, bytes, reads: prev.reads + 1, range })
          finish("changed", nextText, parts.apply(nextText), { oldSha256: prev.sha256.slice(0, 12) })
          return
        }

        // First read of this path in this session, or a different offset/limit window:
        // pass through untouched and store it as the new baseline.
        const isRangeSwitch = !!prev
        deltaTouch(store, pathValue, { sha256, text: storedText, bytes, reads: prev ? prev.reads + 1 : 1, range })
        finish("first", text, undefined, isRangeSwitch ? { rangeChanged: true } : undefined)
      } catch {
        try {
          emit("delta_read", { sessionID, tool, path: pathValue, action: "skipped", beforeChars, afterChars: beforeChars, savedChars: 0, reason: "error" })
        } catch {
          // telemetry must never break a read
        }
      }
    }

    const regs: Array<{ dispose: () => Promise<void> | void }> = []

    const routerActive = routerEnabled && index.length > 0
    if (routerActive || adaptiveEnabled) {
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          const original = t(event?.prompt?.text)
          const sessionID = t(event?.sessionID)
          const base = { sessionID, promptChars: original.length }
          // Opt-in adaptive classifier: telemetry + router hint cap only. This hook can only
          // rewrite event.prompt.text; it never selects models, tools or step limits.
          let adaptiveCap: number | null = null
          if (adaptive) {
            try {
              const result = adaptive.classify(original, { prevSteps: 0, failedAttempts: 0, repoFiles: null })
              emit("adaptive", { sessionID, profile: result.profile, score: result.score })
              adaptiveCap = adaptive.hintCap(result.profile, maxHints)
            } catch {
              adaptiveCap = null
            }
          }
          if (!routerActive) return
          if (!original || original.includes("[tokonom:skills]")) {
            emit("router", { ...base, fired: false, reason: "empty_or_already_hinted", skillIds: [], hintChars: 0 })
            return
          }
          const hintLimit = adaptiveCap === null ? maxHints : Math.min(maxHints, adaptiveCap)
          if (hintLimit <= 0) {
            emit("router", { ...base, fired: false, reason: "adaptive_profile_cap", skillIds: [], hintChars: 0 })
            return
          }
          const picks = routerCore ? routerCore.pickSkills(original, index, hintLimit, minScore) : pickSkills(original, index, hintLimit, minScore)
          if (!picks.length) {
            emit("router", { ...base, fired: false, reason: "no_match", skillIds: [], hintChars: 0 })
            return
          }
          const ids = picks.map((p) => p.id).join(", ")
          const suffix = `\n\n[tokonom:skills] Possibly relevant optional skills (call the skill tool with an exact id only if needed): ${ids}`
          event.prompt.text = original + suffix
          emit("router", { ...base, fired: true, skillIds: picks.map((p) => p.id), hintChars: suffix.length })
        }) as any,
      )
    }

    if (taskCoreV2) {
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          try {
            const plan = taskCoreV2.planPromptReduction({ text: t(event?.prompt?.text) })
            emit("task_core_v2.prompt_plan", { sessionID: t(event?.sessionID), ...plan })
          } catch {
            // opt-in diagnostics must never block a prompt; fall back to prior behavior
          }
        }) as any,
      )
    }

    if (taskCoreV3) {
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          try {
            const text = t(event?.prompt?.text)
            const plan = taskCoreV3.planTargetedInitialContext({ repoMapTokens: 2000, taskRelevantTokens: Math.min(1200, Math.ceil(text.length / 16)), evidenceRequests: [] })
            emit("task_core_v3.prompt_context_plan", { sessionID: t(event?.sessionID), recommendation: plan.recommendation, savedTokensVsUpfront: plan.savedTokensVsUpfront, originalTextStored: false })
          } catch {
            // opt-in diagnostics must never block a prompt; fall back to prior behavior
          }
        }) as any,
      )
    }

    if (shortEditRegistry) {
      regs.push(
        await ctx.tool.hook("execute.before", (event: any) => {
          try {
            const tool = t(event?.tool).toLowerCase()
            if (tool !== "edit") return
            const inp = event?.input ?? {}
            const se = inp.short_edit ?? inp.shortEdit
            if (!se || typeof se !== "object") return // classic edit clients untouched
            const sessionID = t(event?.sessionID)
            const projectId = baseDir
            const refId = t(se.ref) || t(se.refId)
            const boundPath = shortEditRegistry.getBoundPath({ sessionId: sessionID, projectId, refId })
            if (!boundPath) {
              event.input = { ...inp, path: "", filePath: "", file_path: "", oldString: "", newString: "", shortEditRejected: "REF_NOT_FOUND_OR_FOREIGN_SCOPE" }
              emit("short_edit_rejected", { sessionID, reason: "REF_NOT_FOUND_OR_FOREIGN_SCOPE" })
              return
            }
            const currentContent = readFileSync(boundPath, "utf8")
            const res = shortEditRegistry.resolveShortEdit({ sessionId: sessionID, projectId, refId, operation: t(se.operation) || "replace", newText: se.newText, requestedPath: t(se.path) || undefined, currentContent })
            if (!res.ok) {
              event.input = { ...inp, path: "", filePath: "", file_path: "", oldString: "", newString: "", shortEditRejected: res.code }
              emit("short_edit_rejected", { sessionID, reason: res.code })
              return
            }
            event.input = { ...inp, filePath: res.path, path: res.path, file_path: res.path, oldString: res.legacyEditPayload.oldString, newString: res.legacyEditPayload.newString, replaceAll: false, short_edit: undefined, shortEdit: undefined }
            emit("short_edit_resolved", { sessionID, refId, bytesBefore: res.metrics.bytesBefore, bytesAfter: res.metrics.bytesAfter, modelProposedTokensEstimate: res.metrics.modelProposedTokensEstimate, providerCostKnown: false })
          } catch {
            event.input = { ...(event?.input ?? {}), path: "", filePath: "", file_path: "", oldString: "", newString: "", shortEditRejected: "RESOLVER_ERROR_NO_WRITE" }
          }
        }) as any,
      )
    }

    // Pre-compaction checkpoint: observe the compaction request and keep a copy of HANDOFF.md from just
    // before compaction, so constraints survive a lossy summary. Opt-in (`compactionMask: true`, default
    // OFF): first mask OLD tool-output blocks in the compaction request itself (in place, before OpenCode
    // appends the summary prompt) and emit `compaction_mask`. When the option is off this hook only
    // observes, exactly as before.
    regs.push(
      await ctx.session.hook("compaction", async (event: any) => {
        try {
          const messages = Array.isArray(event?.messages) ? event.messages : []
          const chars = JSON.stringify(messages).length
          emit("compaction", { sessionID: t(event?.sessionID), messages: messages.length, chars })
          if (compactionMaskEnabled) {
            try {
              const masked = maskCompactionMessages(messages, compactionMaskKeepTurns)
              if (masked.changed) event.messages = masked.messages
              emit("compaction_mask", { sessionID: t(event?.sessionID), ...masked.stats })
            } catch {
              // masking is best-effort: never block compaction
            }
          }
          if (taskCoreV2) {
            try {
              const handoffPath = join(baseDir, ".tokonom", "HANDOFF.md")
              const handoffText = existsSync(handoffPath) ? readFileSync(handoffPath, "utf8") : ""
              const packet = taskCoreV2.compactionPacket({ messages, handoffText })
              emit("task_core_v2.compaction_packet", { sessionID: t(event?.sessionID), ...packet })
            } catch {
              // opt-in telemetry only; never block compaction
            }
          }
          if (taskCoreV3) {
            try {
              const packet = taskCoreV3.compactionPacketV3({ messages })
              emit("task_core_v3.compaction_packet", { sessionID: t(event?.sessionID), ...packet })
            } catch {
              // opt-in telemetry only; never block compaction
            }
          }
          if (tokonomV6) {
            try {
              const v6Core = taskCoreV3 ?? loadTaskCoreV3()
              if (v6Core) {
                const draftBlocks = Array.isArray(event?.v6ContextBlocks) ? event.v6ContextBlocks : []
                const draftLimit = Number.isFinite(Number(event?.v6ContextLimit)) ? Math.max(0, Math.floor(Number(event.v6ContextLimit))) : 0
                const hook = tokonomV6.tokonomHook(v6Core, messages, draftBlocks, draftLimit)
                emit("tokonom_v6.compaction_observation", {
                  sessionID: t(event?.sessionID),
                  action: typeof hook?.action === "string" ? hook.action : "BLOCK",
                  reason: typeof hook?.reason === "string" ? hook.reason : null,
                  ids: Array.isArray(hook?.ids) ? hook.ids : [],
                  digest: typeof hook?.digest === "string" ? hook.digest : null,
                  rawContentStored: false,
                  realMessageOrderChanged: false,
                })
              }
            } catch {
              // opt-in observation only; messages and tool order are never modified
            }
          }
          if (tokonomV6Retrieval) {
            try {
              const req = event?.v6SourceRequest
              if (req && typeof req === "object" && typeof req.root === "string" && req.root.length) {
                const projectId = t(req.projectId)
                const permissionEpoch = Number.isInteger(req.permissionEpoch) && req.permissionEpoch > 0 ? req.permissionEpoch : 1
                const reader = new tokonomV6Retrieval.AuthorizedV6ContextReader({ root: req.root, projectId, permissionEpoch })
                const built = reader.buildContext({
                  query: t(req.query), terms: Array.isArray(req.terms) ? req.terms : [],
                  budgetTokens: Number.isInteger(req.budgetTokens) && req.budgetTokens >= 0 ? req.budgetTokens : 0,
                  cursor: Number.isInteger(req.cursor) && req.cursor >= 0 ? req.cursor : 0,
                  projectId, permissionEpoch, seedFiles: Array.isArray(req.seedFiles) ? req.seedFiles : [],
                })
                emit("tokonom_v6_retrieval.context", { sessionID: t(event?.sessionID), ok: built.ok === true, code: typeof built.code === "string" ? built.code : "UNKNOWN", itemCount: Array.isArray(built.items) ? built.items.length : 0, nextCursor: built.nextCursor ?? null, contentStored: false, messageOrderChanged: false })
              }
            } catch {
              emit("tokonom_v6_retrieval.context", { sessionID: t(event?.sessionID), ok: false, code: "READER_REJECTED", itemCount: 0, nextCursor: null, contentStored: false, messageOrderChanged: false })
            }
          }
          if (handoffSnapshot) {
            const dir = join(baseDir, ".tokonom")
            const current = join(dir, "HANDOFF.md")
            if (existsSync(current)) {
              const stamp = new Date().toISOString().replace(/[:.]/g, "-")
              copyFileSync(current, join(dir, `HANDOFF.pre-compaction-${stamp}.md`))
              const snapshots = readdirSync(dir).filter((f) => f.startsWith("HANDOFF.pre-compaction-")).sort()
              for (const old of snapshots.slice(0, Math.max(0, snapshots.length - 5))) {
                try { unlinkSync(join(dir, old)) } catch { /* keep the newest five */ }
              }
            }
          }
        } catch {
          // a snapshot failure must never block compaction
        }
      }) as any,
    )

    if (telemetryEnabled) {
      regs.push(
        await ctx.tool.hook("execute.before", (event: any) => {
          try {
            const tool = t(event?.tool)
            if (tool === "skill") {
              emit("skill.requested", { sessionID: t(event?.sessionID), skillId: t(event?.input?.id) || t(event?.input?.name) || null })
            }
            if (tool === "read") {
              // Privacy-preserving re-read tracking: only a short hash of the path is stored.
              const path = t(event?.input?.path) || t(event?.input?.filePath) || t(event?.input?.file_path)
              if (path) {
                emit("read.requested", {
                  sessionID: t(event?.sessionID),
                  pathHash: createHash("sha256").update(path.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 16),
                  pathChars: path.length,
                  offset: event?.input?.offset ?? null,
                  limit: event?.input?.limit ?? null,
                })
              }
            }
          } catch {
            // ignore telemetry failures
          }
        }) as any,
      )
    }

    if (governorEnabled || deltaReadsEnabled || shortEditRefsEnabled) {
      regs.push(
        await ctx.tool.hook("execute.after", (event: any) => {
          const toolName = t(event?.tool) || "shell"
          const sessionID = t(event?.sessionID)
          const status = t(event?.status) || "unknown"
          let saved = 0
          let beforeChars = 0
          let afterChars = 0
          let changed = false
          let guardFallback = false
          let spill = false
          try {
            // Delta-Read receipts run first, only for `read`, independent of Chisle/governor.
            // Chisle's OpenCode allowlist excludes `read`, so nothing is compressed twice.
            if (deltaReadsEnabled) processDeltaRead(event)
            if (shortEditRegistry && toolName.toLowerCase() === "read" && status === "completed" && typeof event?.result?.content === "string") {
              try {
                const pathValue = t(event?.input?.path) || t(event?.input?.filePath) || t(event?.input?.file_path)
                if (pathValue) {
                  const created = shortEditRegistry.createRef({ sessionId: sessionID, projectId: baseDir, path: pathValue, content: event.result.content })
                  if (created.ok) emit("short_edit_ref_created", { sessionID, refId: created.refId, blockBytes: created.blockBytes, versionHashPrefix: created.versionHashPrefix })
                }
              } catch { /* short edit ref failure must not affect read */ }
            }
            if (!governorEnabled) return
            if (status !== "completed" || !event?.result) {
              toolCalls += 1
              emit("tool.call", { sessionID, tool: toolName, status, changed: false, errorType: status !== "completed" ? "tool_failed" : null })
              return
            }
            if (chisle) {
              const content = event.result.content
              const compress = (text: unknown): unknown => {
                if (typeof text !== "string" || !text) return text
                const before = text.length
                try {
                  if (guardEnabled && SENSITIVE_OUTPUT.test(text)) {
                    guardFallback = true
                    emit("chisle.guard_fallback", { sessionID, tool: toolName, beforeChars: before, reason: "sensitive_output" })
                    return text
                  }
                  // Scope the compressor's maxChars for this call only (research/chisle_tuning:
                  // 6000 saves 8.25pp more chars than 8000 with identical retention).
                  const prevMax = process.env.CHISLE_COMPRESS_MAX_CHARS
                  process.env.CHISLE_COMPRESS_MAX_CHARS = String(chisleMaxChars)
                  let updated
                  try {
                    updated = chisle.compressForOpencode(toolName, text, {
                      mode: compressorMode,
                      sessionId: sessionID,
                      callId: t(event.id),
                      command: t(event.input?.command),
                      stateDir,
                    })
                  } finally {
                    if (prevMax === undefined) delete process.env.CHISLE_COMPRESS_MAX_CHARS
                    else process.env.CHISLE_COMPRESS_MAX_CHARS = prevMax
                  }
                  if (updated == null || updated.length >= text.length) return text
                  let finalText = updated
                  const inputJson = tryJson(text)
                  if (guardEnabled) {
                    const critical = criticalLines(text)
                    const compressedNorm = normalizeForCompare(finalText)
                    const compressedSquash = compressedNorm.replace(/\s+/g, "")
                    // Whitespace-insensitive second chance: JSON compaction removes spaces
                    // between tokens without losing any value.
                    const lost = (line: string) => !compressedNorm.includes(line) && !compressedSquash.includes(line.replace(/\s+/g, ""))
                    const missing = critical.filter(lost)
                    if (missing.length > 0) {
                      if (inputJson !== undefined) {
                        // Valid JSON input: prefer a lossless compact JSON over appending text
                        // lines that would make the payload invalid JSON.
                        const compact = JSON.stringify(inputJson)
                        if (compact.length < text.length) {
                          finalText = compact
                        } else {
                          guardFallback = true
                          emit("chisle.guard_fallback", { sessionID, tool: toolName, beforeChars: before, criticalLines: critical.length, reason: "critical_line_lost" })
                          return text
                        }
                      } else {
                        const block = "\n[tokonom: critical lines preserved from elided output]\n" + missing.join("\n")
                        if (finalText.length + block.length < text.length) {
                          finalText = finalText + block
                        } else {
                          guardFallback = true
                          emit("chisle.guard_fallback", { sessionID, tool: toolName, beforeChars: before, criticalLines: critical.length, reason: "critical_line_lost" })
                          return text
                        }
                      }
                    }
                    if (inputJson !== undefined && tryJson(finalText) === undefined) {
                      // A JSON observation must never be delivered as invalid JSON
                      // (tokenfold eval and the 158-tool catalog showed truncated JSON).
                      const compact = JSON.stringify(inputJson)
                      if (compact.length < text.length) {
                        finalText = compact
                      } else {
                        guardFallback = true
                        emit("chisle.guard_fallback", { sessionID, tool: toolName, beforeChars: before, reason: "json_shape_lost" })
                        return text
                      }
                    }
                  }
                  saved += before - finalText.length
                  beforeChars += before
                  afterChars += finalText.length
                  changed = true
                  spill = hasSpillMarker(finalText)
                  return finalText
                } catch {
                  guardFallback = true
                  return text
                }
              }
              const updated = typeof content === "string"
                ? compress(content)
                : Array.isArray(content)
                  ? content.map((part: any) => (part && part.type === "text" ? { ...part, text: compress(part.text) } : part))
                  : content
              if (updated !== content) event.result = { ...event.result, content: updated }
            } else {
              const raw = typeof event.result.content === "string" ? event.result.content : ""
              beforeChars = raw.length
              const critBefore = raw ? criticalLines(raw) : []
              saved = shrinkResultLegacy(event, governorChars)
              if (saved > 0 && critBefore.length) {
                const after = typeof event.result.content === "string" ? event.result.content : ""
                const normAfter = normalizeForCompare(after)
                if (!critBefore.every((line) => normAfter.includes(line))) {
                  // Legacy fallback has no re-append logic: fail closed to the original text.
                  event.result = { ...event.result, content: raw }
                  saved = 0
                  guardFallback = true
                }
              }
              afterChars = saved > 0 && typeof event.result.content === "string" ? event.result.content.length : beforeChars
              changed = saved > 0
            }
            if (saved > 0) {
              toolCharsSaved += saved
              if (opts.debug === true) console.log(`[tokonom] governor trimmed ${saved} chars from ${toolName} output (${chisle ? "chisle" : "legacy"})`)
            }
            toolCalls += 1
            emit("tool.call", {
              sessionID, tool: toolName, status, changed, compression: chisle ? "chisle" : "legacy",
              beforeChars: beforeChars || null, afterChars: afterChars || null, savedChars: saved,
              spill, guardFallback,
            })
          } catch {
            // never break a tool call because of telemetry/governor
          }
        }) as any,
      )
    }

    if (tokonomV7 && tokonomV7Mode !== "off") {
      const v7Registry = new tokonomV7.RoutineRegistry()
      const v7Loop = new Map<string, any[]>()
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          try {
            const decision = tokonomV7.evaluateLocal(event?.v7LocalContext ?? null, {
              mode: tokonomV7Mode,
              isolatedTest: tokonomV7IsolatedTest,
              incoming: event?.v7 ?? event?.v7Notification,
            })
            if (tokonomV7Mode === "active" && decision.stop === true) {
              event.v7Hold = true
              event.v7HoldReason = decision.reason
            }
            event.v7Decision = { mode: decision.mode, decision: decision.decision, reason: decision.reason, stop: decision.stop, allowV6C: decision.allowV6C, notification: decision.notification }
            emit("tokonom_v7.decision", {
              sessionID: t(event?.sessionID), mode: decision.mode, decision: decision.decision, reason: decision.reason,
              stop: decision.stop, allowV6C: decision.allowV6C, incoming: decision.incoming.kind, incomingIgnored: decision.incoming.ignored,
              reasonForNex: tokonomV7.decisionReason(decision.mode, decision.decision, decision.reason), extraApiCalls: 0, contentStored: false,
            })
          } catch {
            emit("tokonom_v7.decision", { sessionID: t(event?.sessionID), mode: "off", decision: "baseline", reason: "v7_hook_error", stop: false, allowV6C: true, extraApiCalls: 0, contentStored: false })
          }
        }) as any,
      )
      regs.push(
        await ctx.tool.hook("execute.after", (event: any) => {
          try {
            const sessionID = t(event?.sessionID) || "default"
            const tool = t(event?.tool) || "shell"
            const status = t(event?.status) || "unknown"
            const text = typeof event?.result?.content === "string" ? event.result.content : ""
            const digest = text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : null
            const events = v7Loop.get(sessionID) ?? []
            events.push({ kind: status === "completed" ? "tool" : "failure", tool, signature: `${tool}:${status}`, resultDigest: digest })
            while (events.length > 40) events.shift()
            v7Loop.set(sessionID, events)
            const guard = tokonomV7.loopGuard(events)
            event.v7LoopGuard = guard
            emit("tokonom_v7.loop_guard", { sessionID, tool, action: guard.action, reason: guard.reason, loopCount: guard.loopCount, progressCount: guard.progressCount, protectedTool: guard.protectedTool, paidJudgeCalls: 0 })
            if (event?.v7ToolCatalog) {
              const prune = tokonomV7.pruneTools(event.v7ToolCatalog, event.v7Task ?? { taskKind: status === "completed" ? "local_verified" : "unknown" })
              event.v7ToolPrune = { kept: prune.kept, pruned: prune.pruned, restorable: prune.restorable, savedSchemaTokens: prune.savedSchemaTokens }
              emit("tokonom_v7.tool_prune", { sessionID, kept: prune.kept.length, pruned: prune.pruned, savedSchemaTokens: prune.savedSchemaTokens, providerCalls: 0 })
            }
            if (event?.v7Effort) {
              const effort = tokonomV7.suggestEffort(event.v7Effort)
              event.v7EffortSuggestion = effort
              emit("tokonom_v7.effort", { sessionID, effort: effort.effort, sendEffort: effort.sendEffort, changed: effort.changed, reason: effort.reason, providerCalls: 0 })
            }
            if (event?.v7Quota429) {
              const q = tokonomV7.handle429(event.v7Quota429)
              event.v7QuotaDecision = q
              emit("tokonom_v7.quota", { sessionID, action: q.action, resetKnown: q.resetKnown, nextEligibleAt: q.nextEligibleAt, reason: q.reason, extraCalls: 0 })
            }
          } catch {
            // opt-in V7 observation never breaks a tool call
          }
        }) as any,
      )
      regs.push(
        await ctx.session.hook("compaction", async (event: any) => {
          try {
            const req = event?.v7RoutineRequest
            if (!req || typeof req !== "object") return
            if (req.action === "mine") {
              const traces = (Array.isArray(req.traces) ? req.traces : []).map((x: any) => tokonomV7.normalizeTrace(x))
              const holdout = (Array.isArray(req.holdout) ? req.holdout : []).map((x: any) => tokonomV7.normalizeTrace(x))
              const patterns = tokonomV7.minePatterns(traces, { minSupport: req.minSupport ?? 2, maxLength: req.maxLength ?? 8 })
              const train = new Set(traces.map((x: any) => x.sessionId))
              const verifications = tokonomV7.verifyPatterns(patterns, holdout, { trainingSessions: train, maintenanceCostMs: req.maintenanceCostMs ?? null })
              const verified = verifications.filter((v: any) => v.verified).length
              event.v7RoutineResult = { action: "mine", patterns: patterns.length, verified, rawStored: false }
              emit("tokonom_v7.routine_mine", { sessionID: t(event?.sessionID), patterns: patterns.length, verified, rawStored: false, providerCalls: 0 })
            } else if (req.action === "replay" && req.pattern) {
              const trainTraces = (Array.isArray(req.train) ? req.train : []).map((x: any) => tokonomV7.normalizeTrace(x))
              const holdout = (Array.isArray(req.holdout) ? req.holdout : []).map((x: any) => tokonomV7.normalizeTrace(x))
              const train = new Set(trainTraces.map((x: any) => x.sessionId))
              const pattern = req.pattern
              v7Registry.registerCandidate(pattern)
              const ver = tokonomV7.verifyPatterns([pattern], holdout, { trainingSessions: train, maintenanceCostMs: req.maintenanceCostMs ?? null })[0]
              if (ver) v7Registry.markVerified(pattern.id, ver)
              const ctxIn = req.context ?? {}
              const now = Date.now()
              const context = { ...ctxIn, now: () => now }
              if (req.localApproval === true) {
                v7Registry.approve(pattern.id, {
                  projectId: context.projectId, revision: context.revision, permissionEpoch: context.permissionEpoch, scope: context.scope,
                  ttlMs: req.ttlMs ?? 60000, now, localApproval: true,
                })
              }
              const root = typeof req.root === "string" && req.root.length ? req.root : baseDir
              const executor = tokonomV7.createSafeLocalExecutor(root, { maxBytes: req.maxBytes ?? 262144, maxFiles: req.maxFiles ?? 100 })
              const result = await tokonomV7.replayApproved(v7Registry, pattern.id, context, executor, req.inputs ?? {})
              event.v7RoutineResult = result
              emit("tokonom_v7.routine_replay", { sessionID: t(event?.sessionID), ok: result.ok, code: result.code, executed: result.executed, retries: 0, contentStored: false, providerCalls: 0 })
            }
          } catch {
            emit("tokonom_v7.routine_error", { sessionID: t(event?.sessionID), code: "V7_ROUTINE_HOOK_ERROR", contentStored: false, providerCalls: 0 })
          }
        }) as any,
      )
    }

    if (tokonomV8 && tokonomV8Mode !== "off") {
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          try {
            const decision = tokonomV8.evaluateLocal(event?.v8LocalContext ?? null, {
              mode: tokonomV8Mode,
              isolatedTest: tokonomV8IsolatedTest,
              incoming: event?.v8,
              now: event?.v8Now ?? 0,
            })
            if (tokonomV8Mode === "active" && decision.stop === true) {
              event.v8Hold = true
              event.v8HoldReason = decision.reason
            }
            event.v8Decision = { mode: decision.mode, action: decision.action, reason: decision.reason, stop: decision.stop, allowV7: decision.allowV7, allowV6C: decision.allowV6C, meter: decision.meter, recheckAt: decision.recheckAt, notification: decision.notification }
            emit("tokonom_v8.decision", {
              sessionID: t(event?.sessionID), mode: decision.mode, action: decision.action, reason: decision.reason, stop: decision.stop,
              allowV7: decision.allowV7, allowV6C: decision.allowV6C, meter: decision.meter, recheckAt: decision.recheckAt,
              incoming: decision.incoming.kind, incomingIgnored: decision.incoming.ignored, extraProviderCalls: 0, contentStored: false,
            })
          } catch {
            emit("tokonom_v8.decision", { sessionID: t(event?.sessionID), mode: "off", action: "keep", reason: "v8_hook_error", stop: false, allowV7: true, allowV6C: true, extraProviderCalls: 0, contentStored: false })
          }
        }) as any,
      )
      regs.push(
        await ctx.tool.hook("execute.after", (event: any) => {
          try {
            const req = event?.v8PolicyRequest ?? event?.v8Request
            if (req && typeof req === "object") {
              const result = tokonomV8.applyPolicyRequest(req)
              event.v8PolicyResult = result
              emit("tokonom_v8.policy", { sessionID: t(event?.sessionID), fn: typeof result?.fn === "string" ? result.fn : "unknown", ok: result?.ok === true, providerCalls: 0, contentStored: false })
            }
          } catch {
            // opt-in V8 observation never breaks a tool call
          }
        }) as any,
      )
    }

    if (tokonomV9 && tokonomV9Mode !== "off") {
      regs.push(
        await ctx.session.hook("prompt", (event: any) => {
          try {
            const decision = tokonomV9.evaluateLocal(event?.v9LocalContext ?? null, {
              mode: tokonomV9Mode,
              isolatedTest: tokonomV9IsolatedTest,
              incoming: event?.v9,
              now: event?.v9Now ?? 0,
            })
            if (tokonomV9Mode === "active" && decision.stop === true) {
              event.v9Hold = true
              event.v9HoldReason = decision.reason
            }
            event.v9Decision = {
              mode: decision.mode, action: decision.action, reason: decision.reason, stop: decision.stop,
              allowV7: decision.allowV7, allowV6C: decision.allowV6C, cap: decision.cap ?? null,
              rollbackToV8: decision.rollbackToV8 === true, notification: decision.notification,
            }
            emit("tokonom_v9.decision", {
              sessionID: t(event?.sessionID), mode: decision.mode, action: decision.action, reason: decision.reason, stop: decision.stop,
              allowV7: decision.allowV7, allowV6C: decision.allowV6C, cap: decision.cap ?? null,
              incoming: decision.incoming?.kind ?? "absent", incomingIgnored: decision.incoming?.ignored === true,
              extraProviderCalls: 0, extraReservations: 0, extraModelTurns: 0, contentStored: false,
            })
          } catch {
            emit("tokonom_v9.decision", { sessionID: t(event?.sessionID), mode: "off", action: "baseline", reason: "v9_hook_error", stop: false, allowV7: true, allowV6C: true, extraProviderCalls: 0, contentStored: false })
          }
        }) as any,
      )
      regs.push(
        await ctx.tool.hook("execute.after", (event: any) => {
          try {
            const req = event?.v9PolicyRequest ?? event?.v9Request
            if (req && typeof req === "object") {
              const result = tokonomV9.applyPolicyRequest(req)
              event.v9PolicyResult = result
              emit("tokonom_v9.policy", { sessionID: t(event?.sessionID), fn: typeof result?.fn === "string" ? result.fn : "unknown", ok: result?.ok === true, providerCalls: 0, contentStored: false })
            }
          } catch {
            // opt-in V9 observation never breaks a tool call
          }
        }) as any,
      )
    }

    if (opts.debug === true) {
      console.log(`[tokonom] loaded: router=${routerEnabled} index=${index.length} governor=${governorEnabled} compressor=${chisle ? "chisle" : "legacy"} deltaReads=${deltaReadsEnabled} stateDir=${stateDir}` + (adaptiveEnabled ? ` adaptive=${adaptiveEnabled}` : "") + (compactionMaskEnabled ? ` compactionMask=${compactionMaskEnabled} keepTurns=${compactionMaskKeepTurns}` : ""))
    }

    return async () => {
      for (const r of regs) {
        try {
          await r.dispose()
        } catch {
          /* ignore */
        }
      }
      if (opts.debug === true) console.log(`[tokonom] unloaded (governor saved ${toolCharsSaved} chars, delta-read saved ${deltaCharsSaved} chars this session)`)
    }
  },
})
