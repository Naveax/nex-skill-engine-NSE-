/**
 * V21 WP898: auxiliary paid-call elimination policy. Reuses existing V6 zero-LLM deterministic
 * operations and V8 deterministic compressor; ladder is deterministic -> verified reuse -> local ->
 * authorized free -> authorized subscription -> explicit paid fallback (never bypassed).
 */
import { classifyZeroLlmTask, localDiffSummary, localJsonValidate, localTestOutputParse, localTextStats, localSortUnique, executeLocalOp } from "../zeroLlm.ts";
import { compressToolOutput } from "../outputCompression.ts";

export type AuxiliaryTaskKind = "classification" | "routing" | "extraction" | "embedding" | "compression" | "log_analysis" | "verification" | "json_validation" | "diff_summary";
export type AuxiliaryBackend = "deterministic" | "verified_reuse" | "local_model" | "authorized_free_provider" | "authorized_subscription" | "paid_fallback";
export interface AuxiliaryAvailability { deterministic?: boolean; verifiedReuse?: boolean; localModel?: boolean; authorizedFreeProvider?: boolean; authorizedSubscription?: boolean; paidAuthorized?: boolean; paidBudgetCapUsd?: number | null }
export interface AuxiliaryPlan { kind: AuxiliaryTaskKind; ladder: AuxiliaryBackend[]; selectedBackend: AuxiliaryBackend | "defer_or_fail_closed"; paidFallbackAllowed: boolean; reason: string }

const ORDER: AuxiliaryBackend[] = ["deterministic", "verified_reuse", "local_model", "authorized_free_provider", "authorized_subscription", "paid_fallback"];
const DETERMINISTIC_SUPPORT: Record<AuxiliaryTaskKind, boolean> = { classification: true, routing: true, extraction: true, embedding: false, compression: true, log_analysis: true, verification: true, json_validation: true, diff_summary: true };

export function planAuxiliaryExecution(kind: AuxiliaryTaskKind, avail: AuxiliaryAvailability = {}): AuxiliaryPlan {
  const a: AuxiliaryAvailability = { deterministic: DETERMINISTIC_SUPPORT[kind], ...avail };
  const paidOk = a.paidAuthorized === true && typeof a.paidBudgetCapUsd === "number" && Number.isFinite(a.paidBudgetCapUsd) && a.paidBudgetCapUsd > 0;
  const available: Record<AuxiliaryBackend, boolean> = { deterministic: a.deterministic === true, verified_reuse: a.verifiedReuse === true, local_model: a.localModel === true, authorized_free_provider: a.authorizedFreeProvider === true, authorized_subscription: a.authorizedSubscription === true, paid_fallback: paidOk };
  const ladder = ORDER.filter((b) => available[b]);
  let selected: AuxiliaryBackend | "defer_or_fail_closed";
  if (ladder.length === 0) selected = "defer_or_fail_closed"; else selected = ladder[0]!;
  return { kind, ladder, selectedBackend: selected, paidFallbackAllowed: paidOk && selected === "paid_fallback", reason: selected === "defer_or_fail_closed" ? "no authorized/deterministic backend available: defer instead of uncontrolled paid call" : `selected cheapest authorized backend: ${selected}` };
}

export interface DeterministicAuxResult { ok: boolean; method: "deterministic_zero_llm"; kind: AuxiliaryTaskKind; result?: unknown; error?: string; modelCalls: 0; costUsd: 0; note: string }

export function executeDeterministicAuxiliary(kind: AuxiliaryTaskKind, input: { text?: string; path?: string; minify?: boolean }): DeterministicAuxResult {
  const text = input.text ?? "";
  const base = { method: "deterministic_zero_llm" as const, kind, modelCalls: 0 as const, costUsd: 0 as const };
  try {
    switch (kind) {
      case "classification": { const r = classifyZeroLlmTask(text); return { ...base, ok: true, result: r, note: "deterministic local task classification" }; }
      case "routing": { const r = classifyZeroLlmTask(text); return { ...base, ok: r.solvable, result: r, ...(r.solvable ? {} : { error: r.reason }), note: "local deterministic routing hint; ambiguous tasks return to normal router" }; }
      case "json_validation": { const r = localJsonValidate(text); return { ...base, ok: r.valid, result: r, ...(r.valid ? {} : { error: r.error }), note: "local JSON validation; no model call" }; }
      case "log_analysis": { const r = localTestOutputParse(text); return { ...base, ok: r.status !== "unknown", result: r, note: "local test/log output parse" }; }
      case "verification": { const r = /(passed|failed|passed:|failed:)/i.test(text) ? localTestOutputParse(text) : localJsonValidate(text); return { ...base, ok: true, result: r, note: "deterministic verification evidence only; not a substitute for independent model review when semantics require it" }; }
      case "diff_summary": { const r = localDiffSummary(text); return { ...base, ok: true, result: r, note: "local diff summary" }; }
      case "extraction": { const lines = localSortUnique(text); const stats = localTextStats(text); return { ...base, ok: true, result: { uniqueLines: lines, stats }, note: "local text stats/unique extraction" }; }
      case "compression": { const r = compressToolOutput(text, { minify: input.minify } as any); return { ...base, ok: true, result: r, note: "existing V8 deterministic signal-preserving compression" }; }
      case "embedding": return { ...base, ok: false, error: "no local deterministic embedding configured; requires local model/embedding backend (do not call paid API without plan)", note: "unsupported deterministic" };
      default: return { ...base, ok: false, error: `unsupported auxiliary kind: ${String(kind)}`, note: "fail-closed" };
    }
  } catch (e: any) { return { ...base, ok: false, error: String(e?.message ?? e).slice(0, 200), note: "deterministic auxiliary failed; fall through ladder" }; }
}

export function auxiliaryEliminationSummary(kinds: AuxiliaryTaskKind[], avail: AuxiliaryAvailability = {}): Array<{ kind: AuxiliaryTaskKind; selected: string; paidFallbackAllowed: boolean }> {
  return kinds.map((k) => { const p = planAuxiliaryExecution(k, avail); return { kind: k, selected: p.selectedBackend, paidFallbackAllowed: p.paidFallbackAllowed }; });
}

export { executeLocalOp };
