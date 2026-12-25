/**
 * TV8-R-1225: measurement helpers — price evidence UNKNOWN, retry/charge accounting without double
 * charging the same result, unit-safe comparePairs wrapper, and paired V7/V8 comparison records.
 * Failed attempts are included in total cost; modeled gains are never reported as observed.
 */
import { comparePairs, type ComparePairRow, type ComparePairsResult } from "./policy.ts";

export interface PriceEvidence {
  known: boolean;
  currency: string | null;
  costMicro: number | null;
  invoiceVerified: boolean;
  reasons: string[];
  state: "KNOWN" | "UNKNOWN";
}

const isMicro = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Missing price/invoice evidence stays UNKNOWN/null; never zero-filled. */
export function evaluatePriceEvidence(input: { priceKnown?: boolean; costMicro?: number | null; currency?: string | null; invoiceVerified?: boolean } | null | undefined): PriceEvidence {
  const reasons: string[] = [];
  if (!input || input.priceKnown !== true) reasons.push("price_unknown");
  if (!input || input.invoiceVerified !== true) reasons.push("invoice_unverified");
  if (!input || typeof input.currency !== "string" || !input.currency.trim()) reasons.push("currency_missing");
  if (!input || !isMicro(input.costMicro)) reasons.push("cost_micro_missing_or_invalid");
  const ok = reasons.length === 0;
  return { known: ok, currency: ok ? (input?.currency as string) : null, costMicro: ok ? (input?.costMicro as number) : null, invoiceVerified: ok, reasons, state: ok ? "KNOWN" : "UNKNOWN" };
}

export interface AttemptChargeResult {
  ok: boolean;
  code: string;
  duplicate: boolean;
  chargedMicro: number;
  retries: number;
  totalChargedMicro: number | null;
  unit: string | null;
}

/** Attempt/charge ledger: retries are distinct attempts; duplicate settlement of one attempt never double-charges. */
export class RetryChargeLedger {
  private readonly jobs = new Map<string, { attempts: Map<string, { chargedMicro: number | null; currency: string | null }>; order: string[] }>();

  private job(key: string) {
    let j = this.jobs.get(key);
    if (!j) { j = { attempts: new Map(), order: [] }; this.jobs.set(key, j); }
    return j;
  }

  recordAttempt(key: string, attemptId: string): { ok: boolean; code: string; retries: number; duplicate: boolean } {
    if (!key || !attemptId) return { ok: false, code: "INVALID_ATTEMPT", retries: 0, duplicate: false };
    const j = this.job(key);
    if (j.attempts.has(attemptId)) return { ok: true, code: "DUPLICATE_ATTEMPT_IGNORED", retries: Math.max(0, j.order.length - 1), duplicate: true };
    j.attempts.set(attemptId, { chargedMicro: null, currency: null });
    j.order.push(attemptId);
    return { ok: true, code: "ATTEMPT_RECORDED", retries: Math.max(0, j.order.length - 1), duplicate: false };
  }

  recordCharge(key: string, attemptId: string, charge: { costMicro: number | null; currency: string | null }): AttemptChargeResult {
    const j = this.job(key);
    if (!j.attempts.has(attemptId)) return { ok: false, code: "ATTEMPT_NOT_RECORDED", duplicate: false, chargedMicro: 0, retries: Math.max(0, j.order.length - 1), totalChargedMicro: this.total(key).total, unit: this.total(key).unit };
    const a = j.attempts.get(attemptId)!;
    if (a.chargedMicro !== null || a.currency !== null) {
      return { ok: true, code: "DUPLICATE_CHARGE_IGNORED", duplicate: true, chargedMicro: 0, retries: Math.max(0, j.order.length - 1), totalChargedMicro: this.total(key).total, unit: this.total(key).unit };
    }
    if (charge.costMicro === null || charge.costMicro === undefined) {
      return { ok: false, code: "CHARGE_UNKNOWN_NOT_ZERO", duplicate: false, chargedMicro: 0, retries: Math.max(0, j.order.length - 1), totalChargedMicro: this.total(key).total, unit: this.total(key).unit };
    }
    if (!isMicro(charge.costMicro) || typeof charge.currency !== "string" || !charge.currency.trim()) {
      return { ok: false, code: "INVALID_CHARGE", duplicate: false, chargedMicro: 0, retries: Math.max(0, j.order.length - 1), totalChargedMicro: this.total(key).total, unit: this.total(key).unit };
    }
    a.chargedMicro = charge.costMicro;
    a.currency = charge.currency;
    const t = this.total(key);
    return { ok: true, code: "CHARGED_ONCE", duplicate: false, chargedMicro: a.chargedMicro, retries: Math.max(0, j.order.length - 1), totalChargedMicro: t.total, unit: t.unit };
  }

  total(key: string): { attempts: number; retries: number; total: number | null; unit: string | null; unknownAttempts: number } {
    const j = this.jobs.get(key);
    if (!j) return { attempts: 0, retries: 0, total: 0, unit: null, unknownAttempts: 0 };
    let sum = 0, unknown = 0;
    const currencies = new Set<string>();
    for (const id of j.order) {
      const a = j.attempts.get(id)!;
      if (a.chargedMicro === null || a.currency === null) unknown += 1;
      else { sum += a.chargedMicro; currencies.add(a.currency); }
    }
    const unit = currencies.size === 1 ? Array.from(currencies)[0] as string : null;
    return { attempts: j.order.length, retries: Math.max(0, j.order.length - 1), total: unknown === 0 && currencies.size <= 1 ? sum : null, unit, unknownAttempts: unknown };
  }

  attempts(key: string): string[] { return [...(this.jobs.get(key)?.order ?? [])]; }
}

export interface ComparisonRow extends ComparePairRow {
  unit?: string;
  /** explicit unknown marker for unverified prices; rows with unknown price must not enter comparePairs */
  priceUnknown?: boolean;
}

export interface ComparisonResult extends ComparePairsResult {
  unit: string | null;
  compared: boolean;
  code?: string;
  rowsRejected: number;
}

/**
 * Unit-safe comparePairs wrapper: only same-unit, matched, settled, priced rows enter the policy
 * contract; missing price becomes UNKNOWN rather than review/rollback/savings.
 */
export function compareMatchedPairs(rows: readonly ComparisonRow[] | null | undefined, expectedUnit?: string): ComparisonResult {
  if (!Array.isArray(rows) || rows.length === 0) return { state: "unknown", unit: null, compared: false, code: "no_rows", rowsRejected: 0 };
  if (rows.some((r) => r?.priceUnknown === true || (r && r.unit !== undefined && r.unit === "UNKNOWN"))) return { state: "unknown", unit: null, compared: false, code: "price_unknown", rowsRejected: rows.length };
  const units = new Set(rows.map((r) => r?.unit));
  if (units.size > 1) return { state: "unknown", unit: null, compared: false, code: "unit_mismatch", rowsRejected: rows.length };
  const unit = units.size === 1 && units.has(undefined) ? null : (rows[0]?.unit ?? null);
  if (expectedUnit !== undefined && unit !== expectedUnit) return { state: "unknown", unit, compared: false, code: "unit_mismatch", rowsRejected: rows.length };
  const result = comparePairs(rows);
  return { ...result, unit, compared: result.state === "review" || result.state === "rollback", ...(result.state === "unknown" ? { code: "incomplete_or_unsettled_or_duplicate" } : {}), rowsRejected: 0 };
}

export interface PairedTaskMetrics {
  taskId: string;
  variant: "v7" | "v8";
  revisionHash: string;
  runOrder: "forward" | "reverse";
  success: boolean;
  errors: number;
  retries: number;
  modelTurns: number;
  toolTurns: number;
  readTokens: number | null;
  reloads: number;
  cpuMs: number | null;
  ramMb: number | null;
  durationMs: number;
  settledCostMicro: number | null;
  unit: string | null;
  invoiceVerified: boolean;
  priceEvidenceState: "KNOWN" | "UNKNOWN";
  executionClass: "REAL_LOCAL_DETERMINISTIC" | "SIMULATION";
}

/** Include failed attempts in total cost; unknown costs stay null/UNKNOWN. Never claim modeled as observed. */
export function summarizePairedVariant(rows: readonly PairedTaskMetrics[]): {
  variant: string | null; n: number; successCount: number; errors: number; retries: number; modelTurns: number; toolTurns: number;
  readTokens: number | null; reloads: number; cpuMsMedian: number | null; ramMbMedian: number | null;
  durationMedianMs: number | null; durationP95Ms: number | null; totalSettledCostMicro: number | null; costPerSuccessfulMicro: number | null;
  unit: string | null; priceEvidence: "KNOWN" | "UNKNOWN" | "MIXED"; failedAttemptCostIncluded: true; executionClass: string | null;
} {
  const n = rows.length;
  const successCount = rows.filter((r) => r.success).length;
  const knownUnits = new Set(rows.map((r) => r.unit).filter((u): u is string => typeof u === "string"));
  const allCostsKnown = n > 0 && rows.every((r) => r.priceEvidenceState === "KNOWN" && typeof r.settledCostMicro === "number" && Number.isFinite(r.settledCostMicro));
  const totalCost = allCostsKnown && knownUnits.size === 1 ? rows.reduce((s, r) => s + (r.settledCostMicro as number), 0) : null;
  const durations = rows.map((r) => r.durationMs).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const med = (vals: number[]): number | null => vals.length === 0 ? null : vals.length % 2 ? (vals[Math.floor(vals.length / 2)] as number) : ((vals[vals.length / 2 - 1] as number) + (vals[vals.length / 2] as number)) / 2;
  const p95 = durations.length ? (durations[Math.max(0, Math.min(durations.length - 1, Math.ceil(0.95 * durations.length) - 1))] as number) : null;
  const readKnown = n > 0 && rows.every((r) => typeof r.readTokens === "number");
  const cpuVals = rows.map((r) => r.cpuMs).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  const ramVals = rows.map((r) => r.ramMb).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  return {
    variant: rows[0]?.variant ?? null, n, successCount, errors: rows.reduce((s, r) => s + r.errors, 0), retries: rows.reduce((s, r) => s + r.retries, 0),
    modelTurns: rows.reduce((s, r) => s + r.modelTurns, 0), toolTurns: rows.reduce((s, r) => s + r.toolTurns, 0),
    readTokens: readKnown ? rows.reduce((s, r) => s + (r.readTokens as number), 0) : null, reloads: rows.reduce((s, r) => s + r.reloads, 0),
    cpuMsMedian: med(cpuVals), ramMbMedian: med(ramVals), durationMedianMs: med(durations), durationP95Ms: p95,
    totalSettledCostMicro: totalCost, costPerSuccessfulMicro: totalCost !== null && successCount > 0 ? totalCost / successCount : null,
    unit: knownUnits.size === 1 ? Array.from(knownUnits)[0] as string : null,
    priceEvidence: n === 0 ? "UNKNOWN" : rows.every((r) => r.priceEvidenceState === "KNOWN") ? "KNOWN" : rows.every((r) => r.priceEvidenceState === "UNKNOWN") ? "UNKNOWN" : "MIXED",
    failedAttemptCostIncluded: true, executionClass: rows[0]?.executionClass ?? null,
  };
}
