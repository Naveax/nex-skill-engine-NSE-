import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterStore } from "./store.ts";
import type { ModelEntry, TaskProfile, WorkMode } from "./types.ts";
import type { RouterSettings } from "./settings.ts";
import { clamp, round, sha256 } from "./util.ts";

/**
 * Adaptive Optimization Controller (V5 / Tokonom integration).
 *
 * Model Router remains the single owner of model/reasoning/quota/delegation decisions.
 * This controller owns token/context/skill/tool/compression/compaction/cache policies and
 * produces a deterministic, auditable plan. It never calls an LLM and never mutates the
 * Tokonom project; Tokonom is read as a read-only evidence/registry source. Applying a
 * plan to a live Tokonom plugin is an explicit preview/approval step (see tokonomPluginOptionsForPlan).
 */

export interface TokonomSkillEntry {
  id: string;
  name?: string;
  category?: string;
  subcategory?: string;
  license?: string;
  tokenEstimate?: number;
  decision?: string;
  verifiedBenefit?: string;
  expectedBenefit?: string;
  securityRisks?: string[];
  variants?: { minimal?: string; full?: string };
  supportedModels?: string[];
  minContext?: number;
  conflictWith?: string[];
  falseTriggerRate?: number;
  version?: string;
}

export interface SkillEvidence {
  skillId: string;
  modelKey?: string;
  category?: string;
  trials: number;
  successes: number;
  /** Measured benefit vs control (positive = better/saved); must come from verified evidence. */
  tokenSavingsPct?: number | null;
  successDeltaPct?: number | null;
  source?: string;
}

export interface TokonomSnapshot {
  dir: string;
  present: boolean;
  manifest?: { package?: string; version?: string; generatedAt?: string; status?: string; counts?: unknown };
  skills: TokonomSkillEntry[];
  tools: Array<{ id: string; name?: string; category?: string; type?: string; license?: string; decision?: string; tokenOverhead?: string; requiresPaidApi?: boolean; extraLlmCalls?: boolean }>;
  blockers: Array<{ id?: string; task?: string; reason?: string; status?: string }>;
  profiles: string[];
  evidence: {
    validConfigsOnly: boolean;
    surrogateModelOnly: boolean;
    targetRecords: number;
    contaminationNote: string;
    files: string[];
  };
  notes: string[];
}

export interface ModelOptimizationProfile {
  key: string;
  familyPattern: RegExp;
  maxChars: number;
  preservePrefix: boolean;
  cacheMechanism: string;
  contextStyle: "targeted" | "long-context" | "balanced";
  reasoningNote: string;
  tokenizerNote: string;
}

export interface OptimizationFeatures {
  toolCount?: number;
  mcpToolCount?: number;
  expectedToolOutputChars?: number;
  sessionTurns?: number;
  repeatedToolHistory?: boolean;
  repoFiles?: number;
  languages?: string[];
  needsSubagents?: boolean;
  needsSkills?: boolean;
  requiresFullSource?: boolean;
  toolHeavy?: boolean;
  localDeterministic?: boolean;
  requiresReasoning?: boolean;
  verifierRequestedExpansion?: boolean;
  missingContext?: boolean;
  skillBudgetTokens?: number;
}

export interface OptimizationInput {
  modelKey: string;
  variant?: string;
  model?: Partial<ModelEntry>;
  task: Pick<TaskProfile, "category" | "difficulty" | "privacy"> & { categories?: string[]; contextTokens?: number; estimatedInputTokens?: number; estimatedOutputTokens?: number };
  workMode?: WorkMode;
  features?: OptimizationFeatures;
  availableSkills?: TokonomSkillEntry[];
  skillEvidence?: SkillEvidence[];
  cache?: { prefixTokens?: number; cacheReadTokens?: number; switchingModel?: boolean; expectedQualityGain?: number; cacheReadPricePerM?: number; inputPricePerM?: number };
  quota?: { remainingUsd?: number; usableUsd?: number; pressure?: string };
  settings?: Pick<RouterSettings, "tokonomControllerMode" | "handoffMaxTokens">;
  now?: number;
}

export interface SkillChoice {
  id: string;
  version?: string;
  variant: "minimal" | "full";
  reason: string;
  tokenBudget: number;
}

export interface OptimizationPlan {
  controller: "adaptive-optimization-controller-v1";
  generatedAt: number;
  modelKey: string;
  modelFamily: string;
  variant?: string;
  task: { category: string; difficulty: number; privacy: string; contextTokens: number };
  workMode: WorkMode;
  modelProfile: Pick<ModelOptimizationProfile, "key" | "maxChars" | "preservePrefix" | "cacheMechanism" | "contextStyle" | "tokenizerNote">;
  skillPolicy: { mode: "none" | "lazy"; skills: SkillChoice[]; budgetTokens: number; reason: string };
  repoMap: { enabled: boolean; mode: "off" | "targeted"; languages: string[]; budgetTokens: number; reason: string };
  compression: { chisle: boolean; guardCriticalLines: boolean; maxChars: number; reason: string };
  compaction: { action: "native" | "hybrid-mask-optin"; mask: boolean; keepTurns: number; recommendOptIn: boolean; reason: string };
  profile: { name: "nx-build" | "nx-lite"; reason: string };
  toolPolicy: { catalog: "full" | "narrow"; mcp: "lazy" | "none"; codeMode: boolean; codeModeStatus: "off" | "candidate"; reason: string };
  contextPolicy: { mode: "targeted" | "preserve" | "expand"; budgetTokens: number; dedupe: boolean; incremental: boolean; reason: string };
  cachePolicy: { preservePrefix: boolean; avoidModelSwitch: boolean; estimatedCacheLossUsd: number; reason: string };
  localDeterministic: boolean;
  expected: {
    tokenSavingsRangePct: [number, number] | null;
    qualityRisk: "low" | "medium" | "high";
    confidence: "none" | "low" | "medium" | "high";
    evidenceBasis: string[];
    estimatedAllowanceCostUsd: number;
    costNote: string;
  };
  fallbackPlan: { compressionOff: boolean; compactionMaskOff: boolean; skillsOff: boolean; profile: "nx-build"; reason: string };
  policyKey: string;
  deterministic: true;
  llmCalls: 0;
  reasons: string[];
}

export const MODEL_OPTIMIZATION_PROFILES: ModelOptimizationProfile[] = [
  { key: "muse-ember", familyPattern: /muse[-_]?ember/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "stable prefix; append-only conversation; no dynamic timestamps in system/tool prefix", contextStyle: "balanced", reasoningNote: "general coordinator: targeted context and repo map for discovery; avoid redundant high/max effort", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "deepseek", familyPattern: /deepseek/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "automatic disk cache on independent prefix units; stable system/tool prefix required", contextStyle: "targeted", reasoningNote: "profiles/deepseek.jsonc: max adds tokens without measured pass gain over high in Tokonom evidence; escalate only on quality failures", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "subq", familyPattern: /subq/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "preserve stable prefix; 4M window reduces need for aggressive compaction", contextStyle: "long-context", reasoningNote: "long-context free candidate; prefer targeted retrieval, avoid unnecessary compression", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "hy4", familyPattern: /hy[-_]?4|hy4/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "stable prefix preferred", contextStyle: "balanced", reasoningNote: "cheap/low-cost family; context budget matters", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "mimo", familyPattern: /mimo/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "stable prefix preferred", contextStyle: "balanced", reasoningNote: "multimodal family; do not compress images", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "iceman", familyPattern: /iceman/i, maxChars: 6000, preservePrefix: true, cacheMechanism: "stable prefix preferred", contextStyle: "balanced", reasoningNote: "free/stealth candidate with no variants; conservative context", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
  { key: "generic", familyPattern: /.*/, maxChars: 6000, preservePrefix: true, cacheMechanism: "stable prefix; append-only conversation", contextStyle: "balanced", reasoningNote: "conservative generic profile", tokenizerNote: "bytes/4 heuristic (tokenizer not verified)" },
];

export function modelOptimizationProfile(modelKey: string): ModelOptimizationProfile {
  return MODEL_OPTIMIZATION_PROFILES.find((p) => p.familyPattern.test(modelKey)) ?? MODEL_OPTIMIZATION_PROFILES[MODEL_OPTIMIZATION_PROFILES.length - 1];
}

const RISKY_CATEGORIES = new Set(["planning", "architecture", "testing", "security", "concurrency", "debugging", "repo_analysis", "error_recovery"]);
const SIMPLE_CATEGORIES = new Set(["completion", "documentation", "python", "javascript", "typescript", "csharp", "powershell", "backend", "frontend", "cicd"]);
const REPO_MAP_LANGUAGES = new Set(["python", "javascript", "typescript", "rust"]);

export function loadTokonomSnapshot(tokonomDir: string): TokonomSnapshot {
  const notes: string[] = [];
  const dir = tokonomDir;
  const manifestPath = join(dir, "manifest.json");
  const present = existsSync(manifestPath);
  let manifest: TokonomSnapshot["manifest"] | undefined;
  if (present) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest = { package: m.package, version: m.package_version, generatedAt: m.generated_at, status: m.status, counts: m.counts };
    } catch (e) { notes.push(`manifest unreadable: ${String(e)}`); }
  } else notes.push(`Tokonom manifest not found at ${manifestPath}; using built-in conservative defaults only`);
  const skills: TokonomSkillEntry[] = [];
  const skillsPath = join(dir, "SKILLS.json");
  if (existsSync(skillsPath)) {
    try {
      const s = JSON.parse(readFileSync(skillsPath, "utf8"));
      for (const x of Array.isArray(s?.skills) ? s.skills : []) {
        skills.push({
          id: String(x.id ?? ""), name: x.name, category: x.category, subcategory: x.subcategory, license: x.license,
          tokenEstimate: Number(x.token_estimate ?? 0) || 0, decision: x.decision, verifiedBenefit: x.verified_benefit, expectedBenefit: x.expected_benefit,
          securityRisks: Array.isArray(x.security_risks) ? x.security_risks.map(String) : [], version: x.version ?? x.last_updated ?? undefined,
        });
      }
    } catch (e) { notes.push(`SKILLS.json unreadable: ${String(e)}`); }
  } else notes.push("SKILLS.json not found");
  const tools: TokonomSnapshot["tools"] = [];
  const toolsPath = join(dir, "TOOLS.json");
  if (existsSync(toolsPath)) {
    try {
      const t = JSON.parse(readFileSync(toolsPath, "utf8"));
      for (const x of Array.isArray(t?.tools) ? t.tools : []) {
        tools.push({ id: String(x.id ?? ""), name: x.name, category: x.category, type: x.type, license: x.license, decision: x.decision, tokenOverhead: x.token_overhead_estimate, requiresPaidApi: !!x.requires_paid_api, extraLlmCalls: !!x.extra_llm_calls });
      }
    } catch (e) { notes.push(`TOOLS.json unreadable: ${String(e)}`); }
  }
  const blockers: TokonomSnapshot["blockers"] = [];
  const blockPath = join(dir, "STATE", "BLOCKERS.json");
  if (existsSync(blockPath)) {
    try {
      const b = JSON.parse(readFileSync(blockPath, "utf8"));
      for (const x of Array.isArray(b?.blockers) ? b.blockers : []) blockers.push({ id: x.id, task: x.task, reason: x.reason, status: x.status });
    } catch {}
  }
  const profiles: string[] = [];
  const profilesDir = join(dir, "profiles");
  if (existsSync(profilesDir)) {
    try {
      for (const f of readdirSync(profilesDir)) if (f.endsWith(".jsonc")) profiles.push(f);
    } catch {}
  }
  const validFiles = ["benchmark/results/isolation-valid-3x.jsonl", "benchmark/results/champion-fullset.jsonl", "benchmark/results/nxlite.jsonl"].filter((f) => existsSync(join(dir, f)));
  notes.push("Tokonom evidence is read-only; valid-config and contaminated sources must stay separated; model-calling Tokonom evidence is surrogate DeepSeek unless explicitly re-measured.");
  notes.push("Contaminated sources excluded by design: invalid-JSONC D/E/F/C_chisle/R r1-r3 and heavy-isolation-3x; target free model records = 0.");
  return {
    dir, present, manifest, skills, tools, blockers, profiles,
    evidence: { validConfigsOnly: true, surrogateModelOnly: true, targetRecords: 0, contaminationNote: "Invalid-JSONC arms contaminated; valid isolation rerun + champion full-set + nxlite are separate valid datasets under surrogate deepseek-v4.1-flash.", files: validFiles },
    notes,
  };
}

const SAFE_LICENSES = /^(MIT|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|ISC)$/i;

export function selectLazySkills(input: OptimizationInput, evidence: SkillEvidence[]): { mode: "none" | "lazy"; skills: SkillChoice[]; budgetTokens: number; reason: string } {
  const budgetTokens = Math.max(0, Math.min(2000, Number(input.features?.skillBudgetTokens ?? 800)));
  const registry = input.availableSkills ?? [];
  const categoryTags = new Set([input.task.category, ...(input.task.categories ?? [])]);
  if (!registry.length) return { mode: "none", skills: [], budgetTokens, reason: "no skill registry entries supplied; lazy skill loading stays off" };
  const selected: SkillChoice[] = [];
  let used = 0;
  const ranked: Array<{ skill: TokonomSkillEntry; ev: SkillEvidence; variant: "minimal" | "full"; benefit: number; reason: string }> = [];
  for (const skill of registry) {
    if (!skill.id) continue;
    if (skill.decision && !/accept|active|merged/i.test(skill.decision)) continue;
    if (skill.license && !SAFE_LICENSES.test(skill.license)) continue;
    if ((skill.securityRisks ?? []).some((r) => /critical|high|secret|exfiltrat/i.test(String(r)))) continue;
    if (skill.supportedModels?.length && !skill.supportedModels.some((m) => input.modelKey.includes(m) || m === "*")) continue;
    if (skill.category && !categoryTags.has(skill.category) && !categoryTags.has("completion")) continue;
    const ev = evidence.find((e) => e.skillId === skill.id && (!e.modelKey || e.modelKey === input.modelKey) && (!e.category || e.category === input.task.category));
    if (!ev || ev.trials < 3) continue; // no measured benefit -> do not auto-load
    const smoothedSuccess = (ev.successes + 4 * 0.5) / (ev.trials + 4);
    const tokenSaving = ev.tokenSavingsPct ?? 0;
    const successDelta = ev.successDeltaPct ?? 0;
    if (ev.successes / ev.trials < 0.5 && successDelta < 0) continue;
    if (tokenSaving <= 0 && successDelta <= 0) continue;
    if ((skill.falseTriggerRate ?? 0) > 0.25) continue;
    const variant: "minimal" | "full" = input.task.difficulty <= 1 || (input.task.contextTokens ?? 0) < 4000 ? "minimal" : "full";
    const tokenCost = Math.max(0, Number(skill.tokenEstimate ?? 0));
    // Token cost is an overhead; allow only if measured benefit exceeds estimated prompt-load cost.
    const netBenefit = (tokenSaving - (tokenCost / Math.max(1000, input.task.contextTokens ?? 8000)) * 100) + successDelta * 0.5;
    if (netBenefit <= 0) continue;
    ranked.push({ skill, ev, variant, benefit: netBenefit, reason: `verified evidence n=${ev.trials} (${ev.successes}/${ev.trials}); tokenSaving=${round(tokenSaving, 2)}% successDelta=${round(successDelta, 2)}pp` });
  }
  ranked.sort((a, b) => b.benefit - a.benefit || a.skill.id.localeCompare(b.skill.id));
  for (const r of ranked) {
    if (selected.some((s) => (r.skill.conflictWith ?? []).includes(s.id))) continue;
    const cost = Math.max(0, Number(r.skill.tokenEstimate ?? 0));
    if (used + cost > budgetTokens) continue;
    used += cost;
    selected.push({ id: r.skill.id, version: r.skill.version, variant: r.variant, tokenBudget: cost, reason: r.reason });
  }
  return { mode: selected.length ? "lazy" : "none", skills: selected, budgetTokens, reason: selected.length ? `lazy-loaded ${selected.length} evidence-backed skill(s); unused skills stay out of context` : "no skill has sufficient verified net benefit; loading none avoids fixed prompt overhead" };
}

export function skillEvidenceFromStore(store: RouterStore): SkillEvidence[] {
  const rows = store.db.all<any>("SELECT meta_json, success FROM optimization_outcomes WHERE verified = 1");
  const map = new Map<string, SkillEvidence>();
  for (const r of rows) {
    let meta: any = {};
    try { meta = r.meta_json ? JSON.parse(r.meta_json) : {}; } catch {}
    const skillId = meta.skillId ? String(meta.skillId) : null;
    if (!skillId) continue;
    const key = `${skillId}|${meta.modelKey ?? ""}|${meta.category ?? ""}`;
    const cur = map.get(key) ?? { skillId, modelKey: meta.modelKey, category: meta.category, trials: 0, successes: 0, tokenSavingsPct: 0, successDeltaPct: 0, source: "optimization_outcomes" };
    const n = cur.trials;
    cur.trials += 1;
    cur.successes += r.success ? 1 : 0;
    if (typeof meta.tokenSavingsPct === "number") cur.tokenSavingsPct = ((cur.tokenSavingsPct ?? 0) * n + meta.tokenSavingsPct) / (n + 1);
    if (typeof meta.successDeltaPct === "number") cur.successDeltaPct = ((cur.successDeltaPct ?? 0) * n + meta.successDeltaPct) / (n + 1);
    map.set(key, cur);
  }
  return Array.from(map.values());
}

export function buildOptimizationPlan(input: OptimizationInput, store?: RouterStore): OptimizationPlan {
  const now = input.now ?? Date.now();
  const f = input.features ?? {};
  const task = input.task;
  const workMode: WorkMode = input.workMode ?? "NORMAL";
  const mp = modelOptimizationProfile(input.modelKey);
  const contextTokens = Math.max(0, Number(task.contextTokens ?? 0));
  const estOutput = Math.max(256, Number(task.estimatedOutputTokens ?? 2048));
  const toolCount = Math.max(0, Number(f.toolCount ?? 8));
  const mcpCount = Math.max(0, Number(f.mcpToolCount ?? 0));
  const outChars = Math.max(0, Number(f.expectedToolOutputChars ?? 0));
  const turns = Math.max(0, Number(f.sessionTurns ?? 0));
  const languages = (f.languages ?? []).map((x) => x.toLowerCase());
  const reasons: string[] = [];
  const evidenceBasis: string[] = [];

  const localDeterministic = f.localDeterministic === true || (task.difficulty === 0 && ["completion", "documentation"].includes(task.category) && !f.requiresReasoning && contextTokens < 4000);
  if (localDeterministic) reasons.push("local deterministic handling is sufficient; avoid unnecessary LLM/master call (Model Router still decides the actual model)");

  // 1) Lazy skills: no evidence => none (global adaptive skill router gate failed in Tokonom; no keyword-only loading).
  const skillEvidence = input.skillEvidence ?? (store ? skillEvidenceFromStore(store) : []);
  const skillPolicy = localDeterministic
    ? { mode: "none" as const, skills: [], budgetTokens: 0, reason: "local deterministic path: no optional skill loaded" }
    : selectLazySkills(input, skillEvidence);
  if (skillPolicy.skills.length) evidenceBasis.push("verified lazy-skill evidence (outcome table)");
  reasons.push(skillPolicy.reason);

  // 2) Repo map for targeted analysis; never blocks full source when required.
  const repoLangEligible = languages.some((l) => REPO_MAP_LANGUAGES.has(l));
  const repoCategoryEligible = ["repo_analysis", "refactoring", "debugging", "architecture", "planning", "security", "testing"].includes(task.category);
  const repoMapEnabled = !localDeterministic && !f.requiresFullSource && repoLangEligible && (repoCategoryEligible || (f.repoFiles ?? 0) >= 40) && contextTokens >= 4000;
  const repoMapBudget = Math.max(600, Math.min(2000, Math.round(Math.max(1, contextTokens) * 0.12)));
  const repoMapReason = localDeterministic ? "skipped on local deterministic path" : f.requiresFullSource ? "full source is required for this task; do not block raw source reads" : repoMapEnabled ? `targeted lexical repo map (Tokonom R42/R48 adopted for JS/TS/Rust and Python AST); budget ${repoMapBudget} tokens; use file:line hints then read source` : "no targeted repo map needed for this task/context/language";
  if (repoMapEnabled) evidenceBasis.push("Tokonom R42/R48 valid repo-map gate PASS (lexical outline)");
  reasons.push(repoMapReason);

  // 3) Chisle compression: only for heavy/repeated tool outputs. Broad mix evidence was worse; heavy isolation valid modest gross +4.90%, estimated +21.10% (surrogate).
  const heavyOutput = outChars >= Math.max(mp.maxChars, 6000) || (turns >= 6 && outChars >= 4000) || (f.repeatedToolHistory === true && outChars >= 4000);
  const chisle = !localDeterministic && heavyOutput && !f.requiresFullSource;
  const compressionReason = chisle
    ? `large/repeated tool output (${outChars} chars, ${turns} turns): Chisle with critical-line guard; Tokonom valid heavy isolation E vs B estimated +21.10% / gross +4.90% (surrogate, 4 tasks), not a broad-mix default`
    : outChars > 0 && outChars < 6000 ? `tool output ${outChars} chars below threshold: keep raw to avoid information loss` : "no heavy tool-output evidence for this task: Chisle off (broad-mix valid run did not show a gross win)";
  if (chisle) evidenceBasis.push("Tokonom valid heavy isolation E vs B (estimated +21.10%, gross +4.90%, 4 heavy tasks, surrogate)");
  reasons.push(compressionReason);

  // 4) nx-lite only for easy, self-contained tasks; excludes planning/test-authoring/hard regressions observed in Tokonom.
  const nxLite = !localDeterministic && task.difficulty <= 1 && SIMPLE_CATEGORIES.has(task.category) && !RISKY_CATEGORIES.has(task.category) && !f.needsSubagents && !f.needsSkills && toolCount <= 12 && contextTokens < 32000 && !f.toolHeavy;
  const profileReason = nxLite
    ? "easy/self-contained task: nx-lite candidate (Tokonom nxlite valid: 28.35% estimated / 24.07% gross geomean savings, but regressions on planning/test-authoring/hard; restricted here)"
    : `nx-build profile: ${task.category} D${task.difficulty}${f.needsSubagents ? ", subagents needed" : ""}${f.needsSkills ? ", skills needed" : ""}; nx-lite not safe here`;
  if (nxLite) evidenceBasis.push("Tokonom nxlite valid surrogate (28.35% estimated / 24.07% gross, easy/self-contained only)");
  reasons.push(profileReason);

  // 5) Compaction / Hybrid Compaction Mask: default native; synthetic evidence only -> opt-in recommendation, never default mask.
  const recommendMask = turns >= 12 && f.repeatedToolHistory === true && (contextTokens >= 60000 || outChars >= 6000);
  const maskEvidence = store ? store.listOptimizationOutcomes({ modelKey: input.modelKey, category: task.category, limit: 200 }).filter((o: any) => /mask/i.test(String(o.combo)) && Number(o.verified) === 1) : [];
  const maskProven = maskEvidence.length >= 3 && maskEvidence.filter((o: any) => Number(o.success) === 1).length / maskEvidence.length >= 0.9;
  const mask = recommendMask && maskProven;
  const compactionReason = mask
    ? "long session + growing tool history + verified opt-in mask outcomes: enable hybrid mask with keepTurns=2"
    : recommendMask
      ? "long session suggests hybrid compaction mask as opt-in candidate, but Tokonom evidence is small synthetic (n=3) / no verified local outcome: keep mask OFF by default"
      : "native compaction; mask off (opt-in only after real task verification)";
  if (mask) evidenceBasis.push("verified local compaction-mask outcomes");
  reasons.push(compactionReason);

  // 6) Tool policy: full catalog by default; tool schema diet rejected; Code Mode V3 only candidate for MCP/tool-heavy catalogs.
  const catalogHeavy = mcpCount >= 20 || toolCount >= 40;
  const codeMode = !localDeterministic && catalogHeavy && (task.category === "mcp_tool_calling" || f.toolHeavy === true || mcpCount >= 20);
  const toolReason = codeMode
    ? `large MCP/tool catalog (${mcpCount} MCP, ${toolCount} tools): Code Mode V3 candidate (Tokonom R32 candidate for MCP/search/plugin-heavy catalogs); keep dynamic tools lazy`
    : `standard catalog (${mcpCount} MCP, ${toolCount} tools): full/narrow native policy, Code Mode off; no measured benefit for small catalogs`;
  if (codeMode) evidenceBasis.push("Tokonom R32 Code Mode V3 candidate (MCP/search-heavy catalogs only)");
  reasons.push(toolReason);

  // 7) Context/cache policy.
  const contextMode: OptimizationPlan["contextPolicy"]["mode"] = f.verifierRequestedExpansion || f.missingContext ? "expand" : (repoMapEnabled || task.category === "repo_analysis" || task.category === "debugging") ? "targeted" : (turns >= 4 || contextTokens >= 100000) ? "preserve" : "targeted";
  const modelContextLimit = Number(input.model?.context ?? 0) || 1_000_000;
  const contextBudgetTokens = Math.max(1024, Math.min(modelContextLimit - estOutput, Math.max(4096, Math.round(contextTokens > 0 ? Math.max(contextTokens, Math.min(modelContextLimit * 0.5, 64000)) : 8192))));
  const contextReason = contextMode === "expand" ? "verifier/context gap requested more context: expand with minimal targeted evidence; never drop acceptance criteria" : contextMode === "preserve" ? "long session / large context: preserve stable prefix and compact history; avoid model switch cache loss" : "targeted retrieval: read only needed files/symbols; expand if verification fails";
  reasons.push(contextReason);

  const prefixTokens = Math.max(0, Number(input.cache?.prefixTokens ?? Math.min(contextTokens, 8000)));
  const inPrice = Number(input.cache?.inputPricePerM ?? input.model?.input ?? 0);
  const cachePrice = Number(input.cache?.cacheReadPricePerM ?? input.model?.cacheRead ?? 0);
  const cacheLossUsd = input.cache?.switchingModel ? Math.max(0, prefixTokens * Math.max(0, inPrice - cachePrice) / 1_000_000) : 0;
  const savingsPctMid = chisle ? 0.13 : nxLite ? 0.24 : repoMapEnabled ? 0.05 : 0;
  const savingsUsd = (prefixTokens * Math.max(inPrice, cachePrice) / 1_000_000) * savingsPctMid;
  const qualityGain = Number(input.cache?.expectedQualityGain ?? 0);
  const avoidModelSwitch = !!input.cache?.switchingModel && cacheLossUsd > 0 && cacheLossUsd > savingsUsd && qualityGain < 0.08;
  const cacheReason = !input.cache?.switchingModel ? "no model switch proposed; keep stable cache prefix" : avoidModelSwitch ? `cache-aware guard: estimated prefix cache loss $${cacheLossUsd.toFixed(5)} exceeds expected optimization savings $${savingsUsd.toFixed(5)} and quality gain < 0.08: avoid switch` : "switching has a clear quality/cost case; still prefer stable prefix and append-only messages";
  reasons.push(cacheReason);

  // Expected ranges are ranges from source evidence, not fabricated point predictions; explicitly null without direct evidence.
  let tokenSavingsRangePct: [number, number] | null = null;
  if (chisle) tokenSavingsRangePct = [4.9, 21.1];
  if (nxLite) tokenSavingsRangePct = [24.07, 28.35];
  const qualityRisk: OptimizationPlan["expected"]["qualityRisk"] = localDeterministic ? "low" : nxLite ? "medium" : mask ? "medium" : "low";
  const confidence = (chisle && evidenceBasis.length > 0) || nxLite ? "medium" : skillPolicy.skills.length ? "medium" : "low";
  const estInputTokens = Math.max(0, Number(task.estimatedInputTokens ?? Math.min(contextTokens || 4000, 8000)));
  const estimatedAllowanceCostUsd = input.model && input.model.input !== undefined ? round((estInputTokens * inPrice + estOutput * Number(input.model.output ?? 0)) / 1_000_000, 6) : 0;
  const costNote = "List-price proxy from supplied model price metadata; not real Go allowance. Tokonom surrogate evidence is not model-independent.";

  const skillReason = skillPolicy.reason;
  const planCore = {
    chisle, nxLite, repoMapEnabled, contextMode, skillMode: skillPolicy.mode, skillIds: skillPolicy.skills.map((s) => `${s.id}:${s.variant}`), codeMode, mask,
  };
  const policyKey = sha256(JSON.stringify(planCore)).slice(0, 12);
  const plan: OptimizationPlan = {
    controller: "adaptive-optimization-controller-v1",
    generatedAt: now,
    modelKey: input.modelKey,
    modelFamily: mp.key,
    ...(input.variant ? { variant: input.variant } : {}),
    task: { category: task.category, difficulty: task.difficulty, privacy: task.privacy, contextTokens },
    workMode,
    modelProfile: { key: mp.key, maxChars: mp.maxChars, preservePrefix: mp.preservePrefix, cacheMechanism: mp.cacheMechanism, contextStyle: mp.contextStyle, tokenizerNote: mp.tokenizerNote },
    skillPolicy: { ...skillPolicy, reason: skillReason },
    repoMap: { enabled: repoMapEnabled, mode: repoMapEnabled ? "targeted" : "off", languages: languages.filter((l) => REPO_MAP_LANGUAGES.has(l)), budgetTokens: repoMapEnabled ? repoMapBudget : 0, reason: repoMapReason },
    compression: { chisle, guardCriticalLines: true, maxChars: mp.maxChars, reason: compressionReason },
    compaction: { action: mask ? "hybrid-mask-optin" : "native", mask, keepTurns: 2, recommendOptIn: recommendMask, reason: compactionReason },
    profile: { name: nxLite ? "nx-lite" : "nx-build", reason: profileReason },
    toolPolicy: { catalog: nxLite ? "narrow" : "full", mcp: mcpCount > 0 ? "lazy" : "none", codeMode, codeModeStatus: codeMode ? "candidate" : "off", reason: toolReason },
    contextPolicy: { mode: contextMode, budgetTokens: contextBudgetTokens, dedupe: true, incremental: true, reason: contextReason },
    cachePolicy: { preservePrefix: mp.preservePrefix, avoidModelSwitch, estimatedCacheLossUsd: round(cacheLossUsd, 6), reason: cacheReason },
    localDeterministic,
    expected: { tokenSavingsRangePct, qualityRisk, confidence, evidenceBasis: Array.from(new Set(evidenceBasis)), estimatedAllowanceCostUsd, costNote },
    fallbackPlan: { compressionOff: true, compactionMaskOff: true, skillsOff: true, profile: "nx-build", reason: "safe fallback if any optimization shows quality regression or token increase: disable non-native optimizations and restore nx-build" },
    policyKey,
    deterministic: true,
    llmCalls: 0,
    reasons,
  };
  return plan;
}

/** Preview mapping to Tokonom plugin options. Never applies/writes Tokonom config by itself. */
export function tokonomPluginOptionsForPlan(plan: OptimizationPlan): Record<string, unknown> {
  return {
    router: false,
    governor: plan.compression.chisle,
    chisleMaxChars: plan.compression.maxChars,
    chisleGuard: true,
    deltaReads: false,
    adaptive: false,
    compactionMask: plan.compaction.mask,
    compactionMaskKeepTurns: plan.compaction.keepTurns,
    handoffSnapshot: true,
    telemetry: true,
  };
}

export function persistOptimizationPlan(store: RouterStore, plan: OptimizationPlan, sessionID?: string): number {
  return store.insertOptimizationDecision({
    sessionID,
    modelKey: plan.modelKey,
    variant: plan.variant,
    category: plan.task.category,
    difficulty: plan.task.difficulty,
    contextTokens: plan.task.contextTokens,
    workMode: plan.workMode,
    profile: plan.profile.name,
    policyKey: plan.policyKey,
    plan,
    reason: plan.reasons.join(" | ").slice(0, 1000),
  });
}

export function recordOptimizationOutcome(store: RouterStore, input: { decisionID?: number; plan?: OptimizationPlan; modelKey: string; variant?: string; category?: string; difficulty?: number; policyKey?: string; combo?: string; verified?: boolean; success: boolean; inputTokens?: number; outputTokens?: number; reasoningTokens?: number; cacheRead?: number; cacheWrite?: number; costUsd?: number; durationMs?: number; meta?: Record<string, unknown> }): number {
  const policyKey = input.policyKey ?? input.plan?.policyKey ?? "default";
  return store.insertOptimizationOutcome({
    decisionID: input.decisionID,
    modelKey: input.modelKey,
    variant: input.variant ?? input.plan?.variant,
    category: input.category ?? input.plan?.task.category,
    difficulty: input.difficulty ?? input.plan?.task.difficulty,
    policyKey,
    combo: input.combo ?? policyKey,
    verified: input.verified,
    success: input.success,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    reasoningTokens: input.reasoningTokens,
    cacheRead: input.cacheRead,
    cacheWrite: input.cacheWrite,
    costUsd: input.costUsd,
    durationMs: input.durationMs,
    meta: input.meta,
  });
}

export function optimizationComparisonSummary(store: RouterStore, modelKey: string): Array<{ combo: string; n: number; successRate: number; avgTokens: number; avgCostUsd: number; uncertainty: number }> {
  const rows = store.listOptimizationOutcomes({ modelKey, verified: true, limit: 2000 });
  const groups = new Map<string, any[]>();
  for (const r of rows) groups.set(String(r.combo), [...(groups.get(String(r.combo)) ?? []), r]);
  return Array.from(groups.entries()).map(([combo, rs]) => {
    const n = rs.length;
    const successes = rs.filter((r) => Number(r.success) === 1).length;
    const tokens = rs.reduce((s, r) => s + Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0) + Number(r.reasoning_tokens ?? 0) + Number(r.cache_read ?? 0) + Number(r.cache_write ?? 0), 0);
    const cost = rs.reduce((s, r) => s + Number(r.cost_usd ?? 0), 0);
    return { combo, n, successRate: round((successes + 2) / (n + 4), 4), avgTokens: Math.round(tokens / n), avgCostUsd: round(cost / n, 6), uncertainty: round(Math.sqrt(((successes + 2) / (n + 4)) * (1 - (successes + 2) / (n + 4)) / (n + 5)), 4) };
  }).sort((a, b) => b.successRate - a.successRate || a.avgTokens - b.avgTokens);
}
