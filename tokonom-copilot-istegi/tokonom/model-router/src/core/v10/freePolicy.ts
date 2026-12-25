/**
 * V10 free-model portfolio + paid-call-prevention policy (WP216-WP234).
 * Continuous free discovery/specialization/complementarity, adaptive cascade, free surgical
 * repair planning, paid-call prevention guard, micro-escalation, consultant/batch consultation,
 * context distillation, reasoning optimization, model racing, meta policy, Pareto frontier.
 */
import { parseModelSpec } from "../util.ts";

export interface FreeModelProfile {
  id: string; providerID: string; modelID: string; family: string; free: true;
  context: number; maxOutput: number; capabilities: { tools: boolean; input: string[] };
  health: "closed" | "half_open" | "open"; avgLatencyMs: number; successRate: number;
  strengths: string[]; observedCostUsd: 0;
}
export interface CatalogLike { providerID?: string; provider?: string; id?: string; modelID?: string; name?: string; family?: string; free?: boolean; context?: number; limit?: { context?: number; output?: number }; maxOutput?: number; capabilities?: { tools?: boolean; input?: string[] }; cost?: Array<{ input?: number; output?: number }> }

/** Continuous free-model discovery: catalog filtering only (no spend, no network beyond supplied catalog). */
export function discoverFreeModels(catalog: CatalogLike[], opts: { openCircuits?: string[] } = {}): FreeModelProfile[] {
  const open = new Set(opts.openCircuits ?? []);
  const out: FreeModelProfile[] = [];
  for (const raw of catalog) {
    const providerID = String(raw.providerID ?? raw.provider ?? "");
    const modelID = String(raw.id ?? raw.modelID ?? "");
    if (!providerID || !modelID) continue;
    const costZero = Array.isArray(raw.cost) && raw.cost.length > 0 && raw.cost.every((c) => Number(c.input ?? 0) === 0 && Number(c.output ?? 0) === 0);
    const isFree = raw.free === true || costZero || modelID.endsWith("-free") || providerID === "opencode";
    if (!isFree) continue;
    const id = `${providerID}/${modelID}`;
    const strengths: string[] = [];
    const lower = `${modelID} ${raw.family ?? ""} ${raw.name ?? ""}`.toLowerCase();
    if (/subq|savant/.test(lower)) strengths.push("coding", "repair", "long_context");
    if (/iceman/.test(lower)) strengths.push("general", "fast");
    if (/muse/.test(lower)) strengths.push("multimodal", "patches");
    if (/deepseek/.test(lower)) strengths.push("coding", "reasoning");
    if (!strengths.length) strengths.push("general");
    const health: FreeModelProfile["health"] = open.has(id) ? "open" : "closed";
    out.push({
      id, providerID, modelID, family: String(raw.family ?? modelID.split("-")[0]), free: true,
      context: Number(raw.context ?? raw.limit?.context ?? 128000), maxOutput: Number(raw.maxOutput ?? raw.limit?.output ?? 32000),
      capabilities: { tools: raw.capabilities?.tools ?? true, input: raw.capabilities?.input ?? ["text"] },
      health, avgLatencyMs: 2000, successRate: 0.8, strengths, observedCostUsd: 0,
    });
  }
  // Deduplicate provider/model id.
  const seen = new Set<string>();
  return out.filter((p) => { if (seen.has(p.id)) return false; seen.add(p.id); return true; });
}

export function specializeForTask(task: { category?: string; prompt?: string; requiresTools?: boolean; minContext?: number }, profiles: FreeModelProfile[]): Array<{ profile: FreeModelProfile; score: number; reason: string }> {
  const category = String(task.category ?? "").toLowerCase();
  const text = String(task.prompt ?? "").toLowerCase();
  const needs = [category, ...(text.match(/\b(rust|python|csharp|cpp|typescript|javascript|security|concurrency|sql|refactor|long context|debug)\b/g) ?? [])].filter(Boolean);
  return profiles.map((p) => {
    let score = p.successRate * 2 - Math.min(1, p.avgLatencyMs / 30000);
    if (p.health === "open") score -= 10;
    const reasons: string[] = [];
    const codingCats = new Set(["rust", "python", "csharp", "cpp", "typescript", "javascript", "security", "concurrency", "refactor", "refactoring", "debug", "sql", "testing"]);
    for (const n of new Set(needs)) {
      if (p.strengths.includes(n) || (codingCats.has(n) && p.strengths.includes("coding")) || ((n === "long context" || n === "long_context") && p.strengths.includes("long_context"))) { score += 1.2; reasons.push(`strength:${n}`); }
    }
    if (task.requiresTools && !p.capabilities.tools) { score -= 5; reasons.push("no tools"); }
    if (task.minContext && p.context < task.minContext) { score -= 3; reasons.push("context too small"); }
    if (!reasons.length) reasons.push("generic free fallback");
    return { profile: p, score: Number(score.toFixed(3)), reason: reasons.join(", ") };
  }).sort((a, b) => b.score - a.score || a.profile.avgLatencyMs - b.profile.avgLatencyMs);
}

/** Complementarity between free models based on distinct strengths/provider and observed specialization. */
export function complementarityScores(profiles: FreeModelProfile[]): Array<{ a: string; b: string; score: number; distinctProvider: boolean }> {
  const out: Array<{ a: string; b: string; score: number; distinctProvider: boolean }> = [];
  for (let i = 0; i < profiles.length; i++) for (let j = i + 1; j < profiles.length; j++) {
    const A = profiles[i], B = profiles[j];
    const setA = new Set(A.strengths), setB = new Set(B.strengths);
    const inter = [...setA].filter((x) => setB.has(x)).length;
    const union = new Set([...setA, ...setB]).size || 1;
    const jaccard = inter / union;
    const distinctProvider = A.providerID !== B.providerID;
    const score = Number(((1 - jaccard) * 0.7 + (distinctProvider ? 0.3 : 0) + (A.family !== B.family ? 0.1 : 0)).toFixed(3));
    out.push({ a: A.id, b: B.id, score, distinctProvider });
  }
  return out.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
}

export interface CascadeStep { order: number; kind: "free_primary" | "free_alternate" | "free_repair" | "independent_verify" | "paid_micro_escalation"; model: string; variant?: string; promptMode: "full" | "surgical_failing_checks" | "verify_only" | "micro_patch"; timeoutMs: number; stopOn: "verified" | "exhausted" }
export interface CascadePlanV10 { taskId: string; steps: CascadeStep[]; paidEscalationAllowed: boolean; paidGuardReasons: string[]; freeCallsPlanned: number; paidCallsMax: number; notes: string[] }

export interface PaidEscalationInput {
  allowPaid: boolean;
  freeAttempts: number;
  freeOptionsRemaining: number;
  failingChecks: string[];
  verificationEvidence: string;
  estimatedCostUsd: number;
  spentTodayUsd: number;
  benchCapUsd: number;
  reserveRemainingUsd: number;
  freeRepairAttempts: number;
  minFreeAttempts?: number;
  minFreeRepairAttempts?: number;
  evidenceVerified?: boolean;
}
export interface PaidGuardResult { allowed: boolean; reasons: string[]; requiresManualApproval: boolean }

/** Paid-call prevention guard: paid escalation is denied unless every free option and evidence gate is satisfied. */
export function evaluatePaidEscalationGuard(input: PaidEscalationInput): PaidGuardResult {
  const reasons: string[] = [];
  if (!input.allowPaid) reasons.push("allowPaid=false (free-only policy)");
  const minFree = input.minFreeAttempts ?? 2;
  const minRepair = input.minFreeRepairAttempts ?? 1;
  if (input.freeAttempts < minFree) reasons.push(`freeAttempts=${input.freeAttempts} < ${minFree}`);
  if (input.freeRepairAttempts < minRepair) reasons.push(`freeRepairAttempts=${input.freeRepairAttempts} < ${minRepair}`);
  if (input.freeOptionsRemaining > 0) reasons.push(`${input.freeOptionsRemaining} free model/repair option(s) still available`);
  if (!input.failingChecks.length) reasons.push("no failing checks evidence");
  if (!input.verificationEvidence.trim()) reasons.push("no verifier evidence");
  if (input.evidenceVerified === false) reasons.push("verification evidence is not verified/measured");
  if (!(input.estimatedCostUsd > 0)) reasons.push("estimated cost must be > 0");
  if (input.spentTodayUsd + input.estimatedCostUsd > input.benchCapUsd + 1e-9) reasons.push(`would exceed bench cap (${input.spentTodayUsd}+${input.estimatedCostUsd} > ${input.benchCapUsd})`);
  if (input.estimatedCostUsd > input.reserveRemainingUsd) reasons.push("would consume protected quota reserve");
  return { allowed: reasons.length === 0, reasons, requiresManualApproval: true };
}

export function buildSurgicalRepairPrompt(input: { taskTitle: string; originalPrompt: string; failingChecks: string[]; maxPromptChars?: number }): { prompt: string; omittedChars: number; mode: "surgical_failing_checks" } {
  const max = input.maxPromptChars ?? 2500;
  const clean = input.failingChecks.map((s) => String(s).replace(/\r/g, "").trim()).filter(Boolean).join("\n");
  const base = [
    "SURGICAL REPAIR: fix only the failing checks below; do not rewrite unrelated passing code.",
    `Task: ${input.taskTitle}`,
    `Original task (context only): ${input.originalPrompt}`,
    "Failing checks / verifier output:",
    clean || "(no verifier output)",
    "Make the smallest correct edit in the workspace, then finish with a concise summary.",
  ].join("\n");
  if (base.length <= max) return { prompt: base, omittedChars: 0, mode: "surgical_failing_checks" };
  // Preserve failing checks tail and task title; omit middle of original prompt.
  const checksPart = `\nFailing checks / verifier output:\n${clean.slice(-Math.floor(max * 0.55))}`;
  const head = `SURGICAL REPAIR: fix only the failing checks below; do not rewrite unrelated passing code.\nTask: ${input.taskTitle}\nOriginal task (truncated): ${input.originalPrompt.slice(0, Math.max(100, max - checksPart.length - 220))}`;
  const prompt = (head + checksPart).slice(0, max);
  return { prompt, omittedChars: Math.max(0, base.length - prompt.length), mode: "surgical_failing_checks" };
}

export function planAdaptiveCascade(input: { taskId: string; category?: string; difficulty?: number; profiles: FreeModelProfile[]; allowPaid: boolean; paidGuard?: PaidEscalationInput; paidModel?: string; timeoutMs?: number }): CascadePlanV10 {
  const ranked = specializeForTask({ category: input.category, requiresTools: true }, input.profiles).filter((r) => r.profile.health === "closed");
  const steps: CascadeStep[] = [];
  let order = 0;
  const primary = ranked[0]?.profile;
  if (primary) {
    steps.push({ order: ++order, kind: "free_primary", model: primary.id, variant: (input.difficulty ?? 2) >= 3 ? "high" : "low", promptMode: "full", timeoutMs: input.timeoutMs ?? 120000, stopOn: "verified" });
    const alt = ranked.find((r) => r.profile.id !== primary.id && (r.profile.providerID !== primary.providerID || r.profile.family !== primary.family)) ?? ranked.find((r) => r.profile.id !== primary.id);
    if (alt) steps.push({ order: ++order, kind: "free_alternate", model: alt.profile.id, variant: "low", promptMode: "surgical_failing_checks", timeoutMs: input.timeoutMs ?? 120000, stopOn: "verified" });
    steps.push({ order: ++order, kind: "free_repair", model: primary.id, variant: "high", promptMode: "surgical_failing_checks", timeoutMs: input.timeoutMs ?? 120000, stopOn: "verified" });
    steps.push({ order: ++order, kind: "independent_verify", model: alt?.profile.id ?? primary.id, promptMode: "verify_only", timeoutMs: 60000, stopOn: "exhausted" });
  }
  let paidAllowed = false;
  const reasons: string[] = [];
  if (input.allowPaid && input.paidGuard && input.paidModel) {
    const effectiveGuard: PaidEscalationInput = { ...input.paidGuard, allowPaid: true, freeAttempts: Math.max(input.paidGuard.freeAttempts, steps.filter((s) => s.kind.startsWith("free")).length), freeRepairAttempts: Math.max(input.paidGuard.freeRepairAttempts, 1), freeOptionsRemaining: 0 };
    const g = evaluatePaidEscalationGuard(effectiveGuard);
    paidAllowed = g.allowed;
    reasons.push(...g.reasons);
    if (g.allowed) steps.push({ order: ++order, kind: "paid_micro_escalation", model: input.paidModel, variant: "medium", promptMode: "surgical_failing_checks", timeoutMs: input.timeoutMs ?? 120000, stopOn: "verified" });
  } else {
    reasons.push(!input.allowPaid ? "allowPaid=false" : "paid guard or paidModel not supplied");
  }
  return {
    taskId: input.taskId, steps, paidEscalationAllowed: paidAllowed, paidGuardReasons: reasons,
    freeCallsPlanned: steps.filter((s) => s.kind.startsWith("free") || s.kind === "independent_verify").length,
    paidCallsMax: steps.filter((s) => s.kind === "paid_micro_escalation").length,
    notes: ["Free cascade always executes before any paid step.", "Surgical steps receive failing-check output only.", "Independent verification is recorded separately from solver summary."],
  };
}

export interface ConsultationRequest { id: string; prompt: string; urgent?: boolean; maxTokens?: number }
/** Batch consultation: combine non-urgent questions to the same free consultant in one call to reduce latency/calls. */
export function planBatchConsultation(requests: ConsultationRequest[], opts: { maxBatch?: number; consultantFree?: boolean } = {}): { batches: Array<{ ids: string[]; combinedPrompt: string; urgent: boolean; callsSaved: number }>; calls: number; callsSaved: number } {
  const maxBatch = Math.max(1, opts.maxBatch ?? 4);
  const urgent = requests.filter((r) => r.urgent);
  const normal = requests.filter((r) => !r.urgent);
  const batches: Array<{ ids: string[]; combinedPrompt: string; urgent: boolean; callsSaved: number }> = [];
  for (const u of urgent) batches.push({ ids: [u.id], combinedPrompt: u.prompt, urgent: true, callsSaved: 0 });
  for (let i = 0; i < normal.length; i += maxBatch) {
    const chunk = normal.slice(i, i + maxBatch);
    const combinedPrompt = [
      "Answer each independent question separately; label answers Q1..Qn and keep them concise.",
      ...chunk.map((c, idx) => `Q${idx + 1} [${c.id}]: ${c.prompt}`),
    ].join("\n\n");
    batches.push({ ids: chunk.map((c) => c.id), combinedPrompt, urgent: false, callsSaved: Math.max(0, chunk.length - 1) });
  }
  const callsSaved = batches.reduce((a, b) => a + b.callsSaved, 0);
  return { batches, calls: batches.length, callsSaved };
}

/** Distill context to a token budget retaining high-value lines (failing checks, definitions, errors). */
export function distillContext(items: Array<{ text: string; importance?: number; source?: string }>, tokenBudget: number): { text: string; included: number; dropped: number; estimatedTokens: number; savedTokens: number } {
  const budgetChars = Math.max(0, tokenBudget * 4);
  const scored = items.map((it, i) => {
    const t = String(it.text ?? "");
    const heuristic = /\b(error|fail|assert|exception|traceback|def |class |function |must|should)\b/i.test(t) ? 0.35 : 0;
    const importance = (it.importance ?? 0.5) + heuristic;
    return { it, i, importance, valueRatio: importance / Math.max(20, t.length) };
  }).sort((a, b) => b.valueRatio - a.valueRatio || a.i - b.i);
  let used = 0; const chosen: Array<{ i: number; text: string }> = [];
  let dropped = 0;
  for (const s of scored) {
    const line = `[${s.it.source ?? `item${s.i}`}] ${s.it.text}`.trim();
    const cost = line.length + 1;
    if (used + cost <= budgetChars) { chosen.push({ i: s.i, text: line }); used += cost; } else dropped++;
  }
  chosen.sort((a, b) => a.i - b.i);
  const text = chosen.map((c) => c.text).join("\n");
  const originalTokens = Math.ceil(items.reduce((a, it) => a + String(it.text ?? "").length, 0) / 4);
  return { text, included: chosen.length, dropped, estimatedTokens: Math.ceil(text.length / 4), savedTokens: Math.max(0, originalTokens - Math.ceil(text.length / 4)) };
}

export function chooseReasoningEffort(task: { difficulty?: number; category?: string; prompt?: string; attempts?: number; risk?: number }): { effort: "low" | "medium" | "high" | "max"; reason: string } {
  const difficulty = task.difficulty ?? 2;
  const text = String(task.prompt ?? "");
  const complex = difficulty >= 3 || /prove|security|concurren|rust|lifetime|borrow|refactor|race|injection|compiler|optimi[sz]e/i.test(text);
  if ((task.attempts ?? 0) >= 2 || (task.risk ?? 0) >= 0.8) return { effort: "max", reason: "repeated failures or high risk" };
  if (complex) return { effort: "high", reason: "hard/risky task requires high reasoning" };
  if (difficulty >= 2) return { effort: "medium", reason: "moderate difficulty" };
  return { effort: "low", reason: "simple task; low reasoning effort preserves budget" };
}

/** Model racing: pick diverse candidates, run in parallel up to maxRacers, cancel losers on first verified. */
export function planModelRace(candidates: FreeModelProfile[], opts: { maxRacers?: number; raceBudgetUsd?: number; requireFree?: boolean } = {}): { racers: Array<{ model: string; variant: string; reason: string }>; cancelledOnFirstVerified: boolean; maxConcurrent: number; notes: string[] } {
  const maxRacers = Math.max(1, opts.maxRacers ?? 2);
  const eligible = candidates.filter((c) => c.health === "closed" && (!opts.requireFree || c.free));
  const picked: Array<{ model: string; variant: string; reason: string }> = [];
  const seenProviderFamily = new Set<string>();
  for (const c of [...eligible].sort((a, b) => b.successRate - a.successRate || a.avgLatencyMs - b.avgLatencyMs)) {
    if (picked.length >= maxRacers) break;
    const key = `${c.providerID}/${c.family}`;
    if (picked.length > 0 && seenProviderFamily.has(key)) continue;
    seenProviderFamily.add(key);
    picked.push({ model: c.id, variant: "low", reason: `success=${c.successRate}, latency=${c.avgLatencyMs}ms, strengths=${c.strengths.join("/")}` });
  }
  if (!picked.length && eligible.length) picked.push({ model: eligible[0].id, variant: "low", reason: "fallback free candidate" });
  return { racers: picked, cancelledOnFirstVerified: true, maxConcurrent: picked.length, notes: ["Only free racers unless explicitly configured otherwise", "Cancel remaining racers as soon as a verified solution arrives; retain all call costs"] };
}

export interface MetaPolicyState {
  hasVerifiedCache: boolean;
  deterministicFeasible: boolean;
  freeHealthyCount: number;
  freeFailures: number;
  verificationFailed: boolean;
  allowPaid: boolean;
  remainingUsd: number;
  risk: number;
}
export function metaPolicy(state: MetaPolicyState): { strategy: "reuse" | "deterministic" | "free_only" | "free_surgical" | "free_race" | "escalation_eligible" | "human_block"; reason: string; paidAllowed: boolean } {
  if (state.hasVerifiedCache) return { strategy: "reuse", reason: "verified cache hit avoids all calls", paidAllowed: false };
  if (state.deterministicFeasible) return { strategy: "deterministic", reason: "deterministic synthesis feasible", paidAllowed: false };
  if (state.freeHealthyCount <= 0) return { strategy: "human_block", reason: "no healthy free model; paid disabled unless explicitly approved", paidAllowed: false };
  if (state.verificationFailed && state.freeFailures >= 2) return { strategy: state.allowPaid && state.remainingUsd > 0 ? "escalation_eligible" : "free_race", reason: "free failures with verifier evidence; escalate only if guard approves otherwise race free candidates", paidAllowed: state.allowPaid && state.remainingUsd > 0 };
  if (state.verificationFailed) return { strategy: "free_surgical", reason: "verifier failed: targeted free surgical repair first", paidAllowed: false };
  if (state.risk >= 0.75 && state.freeHealthyCount >= 2) return { strategy: "free_race", reason: "high risk: race diverse free candidates", paidAllowed: false };
  return { strategy: "free_only", reason: "default free-first cascade", paidAllowed: false };
}

export interface ParetoPoint { id: string; quality: number; costUsd: number; latencyMs: number }
export function paretoFrontier(points: ParetoPoint[]): { frontier: ParetoPoint[]; dominated: string[] } {
  const dominates = (a: ParetoPoint, b: ParetoPoint) =>
    a.quality >= b.quality && a.costUsd <= b.costUsd && a.latencyMs <= b.latencyMs && (a.quality > b.quality || a.costUsd < b.costUsd || a.latencyMs < b.latencyMs);
  const frontier = points.filter((p) => !points.some((q) => q.id !== p.id && dominates(q, p)));
  const dominated = points.filter((p) => !frontier.includes(p)).map((p) => p.id);
  return { frontier: frontier.sort((a, b) => b.quality - a.quality || a.costUsd - b.costUsd), dominated };
}

export function verifyFreeModelId(spec: string): { providerID: string; modelID: string; looksFree: boolean } {
  const ref = parseModelSpec(spec);
  return { providerID: ref.providerID, modelID: ref.id, looksFree: ref.providerID === "opencode" || ref.id.endsWith("-free") };
}
