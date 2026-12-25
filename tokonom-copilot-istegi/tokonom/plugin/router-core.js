/**
 * improved_router_core.js — standalone, zero-dependency deterministic skill router.
 *
 * Drop-in compatible with plugins/tokonom/router-index.json entries:
 *   { id, name, description, keywords }
 *
 * Public API (CommonJS):
 *   buildTokenSet(text) -> Set<string>       stemmed content tokens (ASCII-folded)
 *   pickSkills(text, index, maxHints, minScore) -> RouterEntry[]  (sorted by score desc, id asc)
 *   formatHint(ids) -> string                exact plugin hint suffix, "" for no ids
 *   HINT_PREFIX                               exact plugin hint prefix
 *   buildHint(ids, picks) -> string          formatHint(ids)
 *   scoreSkills(text, index) -> [{entry, score, matched}]   diagnostic helper
 *
 * Improvements over the plugin baseline (pickSkills in plugins/tokonom/index.ts):
 *   1. Unicode NFKC + Turkish-aware case handling (İ/I/ı) + diacritic folding
 *      (ç,ğ,ö,ş,ü,â,î → c,g,o,s,u,a,i; ı → i). "KISACA", "kısaca", "kisaca" all fold to "kisaca".
 *   2. Token-boundary phrase n-gram matching over stemmed content tokens (no raw substring
 *      `includes`), with optional function-word gaps ("review the code" == "review code").
 *      "kısa yazma" therefore never matches the phrase keyword "kısa yaz".
 *   3. Light stemming via bounded BFS over suffix-removal rules:
 *      Turkish nominal/verbal suffixes (lar/ler, lari/leri→..., ıyor→yor, abilir/ebilir,
 *      mak/mek, mali/meli, diği→gi/ti chains, case/possessive suffixes, etc.) and English
 *      plural / -ing / -ed / -ied / -ies / -ly rules. Roots must be >= 3 chars.
 *   4. Calibrated keyword weights: phrase = 2.0 (+0.25 per extra token, cap 2.5); single
 *      keywords are strong (2.0), medium (1.0) or weak (0.25). Ambiguous phrases/singles are
 *      overridden to weak/medium so they cannot fire alone. Default minScore = 2.0, so
 *      one strong cue / two medium cues fire, but weak generic words ("session", "compact",
 *      "tokens", "coverage", "benchmark", "log", "verbose", ...) never fire by themselves.
 *   5. Per-skill + per-keyword overrides and context suppression for shared keywords
 *      (e.g. "kısalt" is strong for caveman but weak for instruction-auditor and is ignored
 *      for caveman when the text is about instruction artifacts).
 *   6. Explicit negation/stop cues (folded-text regexes) zero a skill when the user
 *      explicitly rejects it ("kısaca yazma", "no need to write a handoff", ...).
 *   7. Same id-named skip rule as the plugin, top-N cap, deterministic tie-break by id.
 */

"use strict"

const HINT_PREFIX =
  "\n\n[tokonom:skills] Possibly relevant optional skills (call the skill tool with an exact id only if needed): "

function formatHint(ids) {
  const list = Array.isArray(ids) ? ids.filter((x) => typeof x === "string" && x.length > 0) : []
  if (!list.length) return ""
  return HINT_PREFIX + list.join(", ")
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function fold(text) {
  return String(text == null ? "" : text)
    .normalize("NFKC")
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/ı/g, "i")
}

function words(text) {
  const m = fold(text).match(/[a-z0-9]+/g)
  return m || []
}

// Broad content stopwords (ASCII-folded): removed before single-keyword matching and from
// buildTokenSet output. Phrase matching uses PHRASE_FILLERS instead (narrower).
const STOPWORDS = new Set(
  (
    "the a an and or of to in on for with without from by as at is are be been being this that these those it its " +
    "we you they i he she them our your their my me not no do does did done have has had can could should would will " +
    "please help need needs needed want wants make makes let lets use using used into about over under again more most " +
    "some any all each every just only also than then there here what which who whom when where why how if else " +
    "bir ve veya ile icin bu su da de mi mu ama fakat gibi kadar sonra once daha en cok az olan olarak yap yapar " +
    "misin musun misiniz musunuz miyim miyiz lutfen bana beni bizim sizin"
  ).split(/\s+/),
)

// Narrow phrase fillers: dropped when comparing phrase n-grams, so "review the code"
// matches "review code" and "PR'ı review" matches "pr review". Degree/negation words
// ("daha", "az", "no", "before", "too", "many", "önce", "not") are intentionally NOT fillers.
const PHRASE_FILLERS = new Set(
  (
    "the a an some my your our their his her its this that these those of to for in on at with and or but " +
    "please can could would should will you i we they he she it is are am was were be been being do does did " +
    "have has had me us them him let lets just also " +
    "bir bu su ve veya ile icin mi mu misin musun misiniz musunuz miyim miyiz lutfen bana beni bize bizi sana seni " +
    "sizin bizim onun bunu sunu onu da de ise acaba hem ya u"
  ).split(/\s+/),
)

// Turkish suffix inventory (ASCII-folded). Applied only when the remaining root has >= 3 chars.
const TR_SUFFIXES = [
  // 4+ chars
  "abilir", "ebilir", "acak", "ecek", "mali", "meli", "digi", "dugu", "tigi", "tugu",
  "imiz", "iniz", "umuz", "unuz", "alim", "elim",
  // 3 chars
  "lar", "ler", "dan", "den", "tan", "ten", "nin", "nun", "yor", "mak", "mek",
  "dir", "dur", "tir", "tur", "tik", "tuk", "dik", "duk", "yle", "yla",
  "yim", "yum", "yiz", "yuz", "sin", "sun", "siz", "suz",
  // 2 chars
  "yi", "yu", "ya", "ye", "si", "su", "ni", "nu", "na", "ne", "in", "un", "de", "da",
  "te", "ta", "la", "le", "im", "um", "gi", "gu", "ti", "tu", "di", "du", "ca", "ce",
  "ar", "er", "ir", "ur", "ki",
  // 1 char (vowel)
  "a", "e", "i", "u",
]
const TR_ORDERED = TR_SUFFIXES.slice().sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))

function englishNext(w) {
  const out = []
  if (w.length >= 5 && w.endsWith("ies")) out.push(w.slice(0, -3) + "y")
  if (w.length >= 5 && /(ches|shes|xes|zes|ses)$/.test(w)) out.push(w.slice(0, -2))
  if (w.length >= 4 && w.endsWith("s") && !/(ss|us|is|as|os)$/.test(w)) out.push(w.slice(0, -1))
  if (w.length >= 6 && w.endsWith("ing")) {
    const r = w.slice(0, -3)
    if (r.length >= 3) {
      out.push(r)
      if (r.length >= 4 && r[r.length - 1] === r[r.length - 2] && !"lsz".includes(r[r.length - 1])) out.push(r.slice(0, -1))
    }
  }
  if (w.length >= 5 && w.endsWith("ied")) out.push(w.slice(0, -3) + "y")
  if (w.length >= 5 && w.endsWith("ed")) {
    const r = w.slice(0, -2)
    if (r.length >= 3) {
      out.push(r)
      if (r.length >= 4 && r[r.length - 1] === r[r.length - 2] && !"lsz".includes(r[r.length - 1])) out.push(r.slice(0, -1))
    }
  }
  if (w.length >= 5 && w.endsWith("ly")) {
    const r = w.slice(0, -2)
    if (r.length >= 3) out.push(r)
  }
  return out
}

/**
 * Return all suffix-stripped forms of a single lowercase ASCII token (including itself),
 * explored with bounded BFS over Turkish + English suffix removals. Deterministic.
 */
function stemForms(token) {
  const tok = String(token || "")
  if (!tok || /[0-9]/.test(tok)) return tok ? [tok] : []
  const seen = new Set([tok])
  const queue = [tok]
  let head = 0
  while (head < queue.length && seen.size < 64) {
    const w = queue[head++]
    const next = []
    for (const suf of TR_ORDERED) {
      if (w.length - suf.length >= 3 && w.endsWith(suf)) next.push(w.slice(0, -suf.length))
    }
    for (const n of englishNext(w)) next.push(n)
    for (const n of next) {
      if (n && !seen.has(n)) {
        seen.add(n)
        queue.push(n)
      }
    }
  }
  return Array.from(seen)
}

// ---------------------------------------------------------------------------
// Keyword calibration
// ---------------------------------------------------------------------------

// Phrase weight overrides (key = folded content tokens joined by single spaces, fillers removed).
const PHRASE_WEIGHTS = {
  "context window": 1.0, // token-budget-auditor + context-triage: config edits mention this
  "large files": 1.0, // generic-subagent: normal coding tasks mention large files
  "large file": 1.0, // context-triage
  "stack trace": 1.0, // tool-output-budget: parsing a stack trace != budgeting output
  "son kontrol": 1.0, // requesting-code-review: generic "final check"
  "system prompt": 1.0, // instruction-auditor: writing a system prompt != auditing one
  "sistem promptu": 1.0,
  "state management": 1.0, // memory-designer: React/Terraform state management
  "durum yonetimi": 1.0,
  "tool output": 1.0, // tool-output-budget
  "test ciktisi": 1.0, // tool-output-budget: redirecting test output != summarizing it
  "satir sayisi": 1.0, // tool-output-budget
  "ara ver": 1.0, // checkpoint-resume: taking a break
}

// Single keyword weights (key = folded token). Unlisted singles default to 1.0 (medium).
const SINGLE_WEIGHTS = {
  // caveman
  caveman: 2.0, terse: 2.0, tersely: 2.0, concise: 2.0, brevity: 2.0, kisaca: 2.0, kisalt: 2.0,
  verbose: 0.25, filler: 0.25,
  // generic-subagent
  delegate: 2.0, subagent: 2.0, delegation: 1.0, kesif: 1.0,
  // memory-designer
  hafiza: 2.0, remembers: 2.0, unutuyor: 2.0, forgetting: 1.0, bellek: 0.25,
  // token-budget-auditor
  tokens: 0.25,
  // white-box-red-testing
  coverage: 0.25,
  // checkpoint-resume
  handoff: 2.0, checkpoint: 1.0, resume: 0.25, compact: 0.25, session: 0.25, devir: 0.25, kaydet: 0.25,
  // context-triage
  log: 0.25, grep: 0.25, baglam: 0.25, okuma: 0.25,
  // token-accounting
  tokenizer: 2.0, cacheread: 2.0, tiktoken: 2.0, olcum: 0.25, benchmark: 0.25,
  // tool-output-budget
  truncate: 0.25, filtrele: 0.25,
  // verify-before-claim
  kanit: 2.0, dogrula: 2.0, iddia: 2.0, verify: 1.0, evidence: 1.0, tamamlandi: 1.0, worked: 0.25, fixed: 0.25,
}

// Per-skill override for a shared single keyword: "kısalt" is a direct terse-answer request
// for caveman, but only supporting evidence for instruction-auditor (needs artifact context).
const SKILL_KEYWORD_WEIGHTS = {
  "instruction-auditor|kisalt": 0.25,
}

// Context-sensitive suppression of a single keyword's contribution (not the whole skill).
const CONTEXT_SUPPRESS = {
  "caveman|kisalt": "agents\\.md|claude\\.md|system prompt|sistem promptu|kural|talimat|instruction|prompt bloat",
}

// Explicit negation / stop cues (regexes over folded text). If any matches, that skill is zeroed.
const NEGATIVE_CUES = {
  caveman: [
    "kisaca yazma",
    "kisa yazma",
    "kisaca anlatma",
    "kisa cevap verme",
    "kisaca cevap verme",
    "uzun (ve )?detayli (bir sekilde )?(anlat|yaz|acikla)",
    "detayli anlat",
    "ayrintili anlat",
    "ayrintili yaz",
    "(don'?t|do not|dont) (be |switch to |use )?(terse|brief|concise)",
    "avoid terse",
    "avoid brief answers",
    "not terse",
    "no need to be (terse|brief|concise)",
    "(don'?t|do not|dont|avoid|no) (use |switch to )?caveman",
    "caveman (kullanma|kullanmayin|istemiyorum|isteme|olmasin|modunu kullanma)",
    "(don'?t|do not|dont|no need to) shorten (the )?response",
  ],
  "instruction-auditor": [
    "(agents\\.md|claude\\.md|sistem promptu|system prompt|talimat|kural|instruction).{0,45}(denetleme|denetlemeyin|denetlemiyoruz|audit etme|audit yapma|review etme|gozden gecirme|\\bkisaltma\\b|shorten etme|degistirme|dokunma)",
    "(denetleme|audit etme|audit yapma|review etme|gozden gecirme).{0,35}(agents\\.md|claude\\.md|sistem promptu|system prompt)",
  ],
  "token-budget-auditor": [
    "token sayisini (\\bolcme\\b|\\bhesaplama\\b|\\braporlama\\b)",
    "token (budget|butcesi).{0,25}(\\bolcme\\b|\\bhesaplama\\b|gerek yok|istemiyorum|\\byapma\\b)",
    "(no need to|don'?t|do not|dont) (count|measure|audit) tokens",
    "token (audit|olcumu) (yapma|istemiyorum|gerek yok)",
  ],
  "token-accounting": [
    "token sayisini (\\bolcme\\b|\\bhesaplama\\b|\\braporlama\\b)",
    "token sayimini (\\bolcme\\b|\\byapma\\b|istemiyorum)",
    "token (count|sayisini).{0,20}(\\bolcme\\b|\\bhesaplama\\b)",
    "(no need to|don'?t|do not|dont) (count|measure) tokens",
    "token (accounting|olcumu|sayimi) (yapma|istemiyorum|gerek yok)",
  ],
  "requesting-code-review": [
    "(kod incelemesi|kod inceleme|kod review|code review|pr review|pull request review|inceleme|review).{0,45}(istemiyorum|istemiyoruz|istemeyin|istemez|isteme\\b|yapma\\b|yapmayin|etme\\b|etmeyin|gerek yok)",
    "(no need for|no|skip|without) (a |the )?(code |pull request |pr )?review",
    "(don'?t|do not|dont) review",
    "merge oncesi (kontrol )?istemiyorum",
  ],
  "generic-subagent": [
    "(alt ajan|subagent|sub-agent|delege|delegate|delegation|gorev devri).{0,30}(kullanma|kullanmayin|istemiyorum|isteme\\b|yapma\\b|etme\\b|gerek yok)",
    "(don'?t|do not|dont|avoid|no need to|without) (use |using )?(a |any )?(subagent|sub-agent|delegate|delegation|alt ajan)",
  ],
  "checkpoint-resume": [
    "checkpoint.{0,25}(gerek yok|istemiyorum|isteme\\b|alma\\b|yapma\\b|gerekmiyor)",
    "handoff.{0,25}(gerek yok|istemiyorum|isteme\\b|yapma\\b|gerekmiyor)",
    "(no need to (write|create|prepare)|no need for|skip the|don'?t (write|create|save)|without a) (a |the )?(handoff|checkpoint)",
    "\\bno (handoff|checkpoint)\\b",
  ],
  "verify-before-claim": [
    "verify.{0,25}(gerek yok|istemiyorum|isteme\\b)",
    "(no need to|don'?t|do not|dont) verify",
  ],
}

function compileEntry(entry) {
  const content = []
  const seen = new Set()
  for (const rawKw of entry.keywords || []) {
    const f = fold(String(rawKw).trim())
    const rawTokens = f.match(/[a-z0-9]+/g) || []
    if (!rawTokens.length) continue
    const contentToks = rawTokens.filter((t) => !PHRASE_FILLERS.has(t))
    if (!contentToks.length) continue
    const signature = contentToks.join(" ")
    const isSingle = contentToks.length === 1
    const sigKey = (isSingle ? "S|" : "P|") + signature
    if (seen.has(sigKey)) continue
    seen.add(sigKey)
    const tokenForms = contentToks.map((t) => stemForms(t))
    if (isSingle) {
      const sk = entry.id + "|" + signature
      const w = Object.prototype.hasOwnProperty.call(SKILL_KEYWORD_WEIGHTS, sk)
        ? SKILL_KEYWORD_WEIGHTS[sk]
        : Object.prototype.hasOwnProperty.call(SINGLE_WEIGHTS, signature)
          ? SINGLE_WEIGHTS[signature]
          : 1.0
      // A single keyword only matches via a shared form at least (raw keyword length - 1) chars:
      // allows English plural/3sg ("remembers" ~ "remember") and Turkish suffixes ("hafıza" ~ "hafızayı")
      // while rejecting collisions with short derived stems ("kısaca" !~ "kısa", "unutuyor" !~ "unu").
      const minFormLen = Math.max(3, contentToks[0].length - 1)
      content.push({ type: "single", signature, tokenForms, weight: w, minFormLen })
    } else {
      let w
      if (Object.prototype.hasOwnProperty.call(PHRASE_WEIGHTS, signature)) w = PHRASE_WEIGHTS[signature]
      else w = 2.0 + 0.25 * Math.min(2, Math.max(0, contentToks.length - 2))
      content.push({ type: "phrase", signature, tokenForms, weight: w })
    }
  }
  const cues = (NEGATIVE_CUES[entry.id] || []).map((src) => new RegExp(src))
  return { entry, content, cues }
}

function formsIntersect(a, b) {
  for (const x of a) {
    for (const y of b) if (x === y) return true
  }
  return false
}

/**
 * Stemmed content token set of `text` (stopwords removed, suffix-stripped forms expanded).
 * @param {string} text
 * @returns {Set<string>}
 */
function buildTokenSet(text) {
  const tokens = words(text)
  const out = new Set()
  for (const tok of tokens) {
    if (STOPWORDS.has(tok)) continue
    for (const f of stemForms(tok)) out.add(f)
  }
  return out
}

function analyze(text) {
  const folded = fold(text)
  const rawTokens = folded.match(/[a-z0-9]+/g) || []
  const contentRaw = new Set()
  const contentForms = new Set()
  const phraseSeq = []
  for (const tok of rawTokens) {
    if (!STOPWORDS.has(tok)) {
      contentRaw.add(tok)
      const forms = stemForms(tok)
      for (const f of forms) contentForms.add(f)
    }
    if (PHRASE_FILLERS.has(tok)) continue
    phraseSeq.push(stemForms(tok))
  }
  return { folded, rawTokens, contentRaw, contentForms, phraseSeq }
}

function keywordMatches(kw, analysis) {
  if (kw.type === "single") {
    // require a shared stem form long enough to be morphological inflection, not a short
    // derivational collision (see compileEntry minFormLen)
    for (const f of kw.tokenForms[0]) {
      if (f.length >= kw.minFormLen && analysis.contentForms.has(f)) return true
    }
    return false
  }
  const seq = kw.tokenForms
  const n = seq.length
  if (n === 1) return seq[0].some((f) => analysis.contentForms.has(f))
  const textSeq = analysis.phraseSeq
  if (textSeq.length < n) return false
  for (let i = 0; i + n <= textSeq.length; i++) {
    let ok = true
    for (let j = 0; j < n; j++) {
      if (!formsIntersect(textSeq[i + j], seq[j])) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

function normalizeIndex(index) {
  const arr = Array.isArray(index) ? index : index && Array.isArray(index.skills) ? index.skills : []
  return arr.filter((s) => s && typeof s.id === "string" && Array.isArray(s.keywords))
}

function scoreSkills(text, index, minScore) {
  const entries = normalizeIndex(index)
  if (!entries.length) return []
  const threshold = Number.isFinite(Number(minScore)) ? Number(minScore) : 2.0
  const analysis = analyze(text)
  const out = []
  for (const entry of entries) {
    // Already named by the user (including multi-word ids such as "token-budget-auditor"
    // or "@token-budget-auditor"): never self-activate from the id's own words (Branch F finding).
    if (analysis.contentRaw.has(entry.id.toLowerCase()) || analysis.folded.includes(entry.id.toLowerCase())) continue
    const compiled = compileEntry(entry)
    if (compiled.cues.some((re) => re.test(analysis.folded))) continue
    let score = 0
    const matched = []
    for (const kw of compiled.content) {
      if (kw.type === "single") {
        const cs = CONTEXT_SUPPRESS[entry.id + "|" + kw.signature]
        if (cs && new RegExp(cs).test(analysis.folded)) continue
      }
      if (keywordMatches(kw, analysis)) {
        score += kw.weight
        matched.push({ keyword: kw.signature, weight: kw.weight })
      }
    }
    if (score >= threshold) out.push({ entry, score, matched })
  }
  out.sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
  return out
}

/**
 * Pick up to maxHints skills scoring >= minScore.
 * @param {string} text
 * @param {Array} index  router-index entries (or {skills:[...]})
 * @param {number} [maxHints=3]
 * @param {number} [minScore=2.0]
 * @returns {Array} matched RouterEntry objects
 */
function pickSkills(text, index, maxHints, minScore) {
  const max = Number.isFinite(Number(maxHints)) ? Math.max(0, Math.floor(Number(maxHints))) : 3
  const scored = scoreSkills(text, index, minScore)
  return scored.slice(0, max).map((s) => s.entry)
}

function buildHint(ids) {
  return formatHint(ids)
}

module.exports = {
  HINT_PREFIX,
  formatHint,
  buildHint,
  buildTokenSet,
  pickSkills,
  scoreSkills,
  // exported for tests / porters
  _internals: { fold, words, stemForms, STOPWORDS, PHRASE_FILLERS, SINGLE_WEIGHTS, PHRASE_WEIGHTS, NEGATIVE_CUES },
}
