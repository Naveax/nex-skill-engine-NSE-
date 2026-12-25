/**
 * TV6C-R-1225 R2: local accounting import and report binding M022, M024, M026-M030.
 * All amounts are integer nano-USD; missing invoice is UNKNOWN (never zero); predictions/estimates never
 * grant reservation authority. Pure local file processing; no provider/network/ledger reservation.
 */
import { usage, dedupBill, subscriptions, breakUses, projection, pace, reconcile } from "./economics.ts";

export interface AccountingUsageRow {
  id: string;
  device?: string;
  model?: string;
  inputTokens?: number;
  cachedReadTokens?: number;
  cacheInclusive?: boolean;
  reasoningTokens?: number;
  reasoningIncludedInOutput?: boolean;
  outputTokens?: number;
}

export interface AccountingPayment {
  scope: string;
  id: string;
  amountNanoUsd: number;
  currency?: string;
  period?: string;
  device?: string;
  late?: boolean;
}

export interface AccountingSubscription {
  account: string;
  plan?: string;
  period?: string;
  feeNanoUsd?: number;
  currency?: string;
  device?: string;
}

export interface AccountingInput {
  schema?: string;
  currency?: string;
  period?: { monthKey?: string; start?: string; end?: string };
  usageRows?: AccountingUsageRow[];
  payments?: AccountingPayment[];
  subscriptions?: AccountingSubscription[];
  setup?: { costNanoUsd?: number; savedNanoUsdPerUse?: number; extraNanoUsdPerUse?: number; usesSoFar?: number };
  spend?: { spentNanoUsd?: number; elapsedDays?: number; totalDays?: number };
  budget?: { remainingNanoUsd?: number; weights?: number[] };
  invoice?: { amountNanoUsd?: number | null; currency?: string; period?: string; device?: string } | null;
  ledgerTotalNanoUsd?: number | null;
  predictions?: Array<{ id: string; predictedNanoUsd?: number; canReserve?: boolean }>;
}

export interface AccountingReport {
  schema: "tv6.accountingReport.v1";
  binding: "OFFLINE_BOUND";
  ok: boolean;
  errors: string[];
  warnings: string[];
  period: { monthKey: string | null; currency: string };
  tokenUsage: {
    rows: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    reasoningIncludedInOutputRows: number;
    reasoningDoubleCountPrevented: boolean;
    cacheCountingMode: "inclusive_exclusive_separated";
  };
  payments: { count: number; totalNanoUsd: number | null; lateDuplicatesIgnored: number; dedupConflict: boolean };
  subscriptions: { rows: number; totalNanoUsd: number | null; twoDeviceSingleCount: boolean };
  breakEven: { firstProfitableUse: number | null; usesSoFar: number; reached: boolean };
  projection: { projectedMonthNanoUsd: number | null; estimateOnly: true; canReserve: false };
  pace: { allocationsNanoUsd: number[]; estimateOnly: true; canReserve: false };
  reconciliation: { billingStatus: "KNOWN" | "UNKNOWN"; invoiceNanoUsd: number | null; ledgerNanoUsd: number | null; differenceNanoUsd: number | null; reason: string };
  predictions: { count: number; reservationRejected: boolean; canGrantReservation: false };
  liveAuthority: false;
}

const nat = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

export function importAccounting(input: AccountingInput): AccountingReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const currency = typeof input.currency === "string" && input.currency ? input.currency : "USD";
  const monthKey = typeof input.period?.monthKey === "string" ? input.period.monthKey : null;
  if (!input || typeof input !== "object" || input.schema !== "tv6.accountingImport.v1") errors.push("SCHEMA_INVALID:expected tv6.accountingImport.v1");
  if (currency !== "USD") errors.push(`CURRENCY_UNSUPPORTED:${currency}`);
  if (!monthKey || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) errors.push("PERIOD_MONTH_KEY_INVALID");
  if (input.period?.start !== undefined && (typeof input.period.start !== "string" || Number.isNaN(Date.parse(input.period.start)))) errors.push("PERIOD_START_INVALID");
  if (input.period?.end !== undefined && (typeof input.period.end !== "string" || Number.isNaN(Date.parse(input.period.end)))) errors.push("PERIOD_END_INVALID");
  if (typeof input.period?.start === "string" && typeof input.period?.end === "string" && Date.parse(input.period.start) > Date.parse(input.period.end)) errors.push("PERIOD_RANGE_INVALID");
  const checkCurrencyAndPeriod = (row: { currency?: string; period?: string }, label: string): void => {
    if (row.currency !== undefined && row.currency !== currency) errors.push(`CURRENCY_MISMATCH:${label}`);
    if (row.period !== undefined && monthKey !== null && row.period !== monthKey) errors.push(`PERIOD_MISMATCH:${label}`);
  };

  // M022 usage: cache inclusive/exclusive normalization and reasoning-in-output double-count prevention.
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, reasoningDoubleRows = 0;
  const usageRows = Array.isArray(input.usageRows) ? input.usageRows : [];
  for (const row of usageRows) {
    const rawInput = row.inputTokens;
    const cached = row.cachedReadTokens ?? 0;
    const inclusive = row.cacheInclusive === true;
    const normalized = usage(rawInput as number, cached, inclusive);
    if (!normalized) {
      errors.push(`USAGE_INVALID:${row.id}`);
      continue;
    }
    inputTokens += normalized.input;
    cacheReadTokens += normalized.read;
    const reasoning = row.reasoningTokens ?? 0;
    const baseOutput = row.outputTokens ?? 0;
    if (!nat(reasoning) || !nat(baseOutput)) {
      errors.push(`OUTPUT_TOKEN_INVALID:${row.id}`);
      continue;
    }
    if (row.reasoningIncludedInOutput === true) {
      reasoningDoubleRows += 1;
      outputTokens += baseOutput; // reasoning already included in outputTokens; never add again
    } else if (row.reasoningIncludedInOutput === false) {
      outputTokens += baseOutput + reasoning;
    } else if (reasoning > 0) {
      errors.push(`REASONING_INCLUSION_FLAG_REQUIRED:${row.id}`);
    } else {
      outputTokens += baseOutput;
    }
  }
  if (!nat(inputTokens) || !nat(cacheReadTokens) || !nat(outputTokens)) errors.push("TOKEN_TOTAL_INVALID");

  // M024 dedupBill: duplicate late payment with same scope+id+amount ignored; conflicting amount is explicit error.
  const payments = Array.isArray(input.payments) ? input.payments : [];
  const billRows = payments.map((p, i) => {
    checkCurrencyAndPeriod(p, `payment:${p.id || i}`);
    if (!nat(p.amountNanoUsd)) errors.push(`PAYMENT_AMOUNT_INVALID:${p.id || i}`);
    return { scope: p.scope, id: p.id, amount: p.amountNanoUsd };
  });
  const paymentTotal = dedupBill(billRows);
  let lateDuplicatesIgnored = 0;
  {
    const seen = new Map<string, number>();
    for (const p of payments) {
      const k = JSON.stringify([p.scope, p.id]);
      if (seen.has(k)) {
        if (seen.get(k) === p.amountNanoUsd) lateDuplicatesIgnored += 1;
        else errors.push(`PAYMENT_CONFLICT:${p.id}`);
      } else seen.set(k, p.amountNanoUsd);
    }
  }
  if (paymentTotal === null) errors.push("PAYMENT_DEDUP_CONFLICT");

  // M026 subscriptions: same account+plan+period across two devices counted once.
  const subsIn = Array.isArray(input.subscriptions) ? input.subscriptions : [];
  for (const [i, s] of subsIn.entries()) checkCurrencyAndPeriod(s, `subscription:${i}`);
  const subTotal = subscriptions(subsIn.map((s) => {
    if (!nat(s.feeNanoUsd)) errors.push(`SUBSCRIPTION_FEE_INVALID:${s.device ?? s.account}`);
    return { account: s.account, plan: s.plan, period: s.period, fee: s.feeNanoUsd as number };
  }));
  if (subTotal === null) errors.push("SUBSCRIPTION_CONFLICT");

  // M027 breakUses: setup payback uses; informational only, not a reservation permission.
  let firstProfitableUse: number | null = null;
  const usesSoFar = nat(input.setup?.usesSoFar) ? input.setup?.usesSoFar as number : 0;
  if (input.setup) {
    const setupCost = input.setup.costNanoUsd;
    const saved = input.setup.savedNanoUsdPerUse;
    const extra = input.setup.extraNanoUsdPerUse ?? 0;
    if (!nat(setupCost) || !nat(saved) || !nat(extra)) errors.push("BREAK_USES_INPUT_INVALID");
    else firstProfitableUse = breakUses(setupCost, saved, extra);
  }

  // M028 projection: linear spend-rate estimate; predictions cannot reserve.
  let projected: number | null = null;
  if (input.spend) {
    const spent = input.spend.spentNanoUsd;
    const elapsed = input.spend.elapsedDays;
    const days = input.spend.totalDays;
    if (!nat(spent) || !nat(elapsed) || !nat(days)) errors.push("PROJECTION_INPUT_INVALID");
    else {
      projected = projection(spent, elapsed, days);
      if (projected === null) errors.push("PROJECTION_INVALID_RANGE");
      else if (!Number.isFinite(projected)) { projected = null; errors.push("PROJECTION_NOT_FINITE"); }
    }
  }

  // M029 pace: remaining budget allocation estimate; never authorizes reservation.
  let allocations: number[] = [];
  if (input.budget) {
    const rem = input.budget.remainingNanoUsd;
    const weights = input.budget.weights;
    if (!nat(rem) || !Array.isArray(weights) || weights.length === 0 || !weights.every((w) => Number.isInteger(w) && w >= 0)) errors.push("PACE_INPUT_INVALID");
    else allocations = pace(rem, weights);
  }

  // M030 reconcile: missing invoice stays UNKNOWN and null, never zero or fabricated.
  let billingStatus: "KNOWN" | "UNKNOWN" = "UNKNOWN";
  let invoiceAmount: number | null = null;
  let ledgerAmount: number | null = nat(input.ledgerTotalNanoUsd) ? input.ledgerTotalNanoUsd as number : null;
  let difference: number | null = null;
  let reconcileReason = "MISSING_INVOICE_UNKNOWN";
  if (input.invoice) {
    checkCurrencyAndPeriod(input.invoice, "invoice");
    if (!nat(input.invoice.amountNanoUsd)) {
      reconcileReason = "INVOICE_AMOUNT_MISSING_UNKNOWN";
    } else if (ledgerAmount === null) {
      reconcileReason = "LEDGER_TOTAL_MISSING_UNKNOWN";
    } else {
      invoiceAmount = input.invoice.amountNanoUsd as number;
      difference = reconcile(invoiceAmount, ledgerAmount);
      if (difference === null) reconcileReason = "RECONCILE_INPUT_INVALID";
      else { billingStatus = "KNOWN"; reconcileReason = difference === 0 ? "EXACT_MATCH" : "UNEXPLAINED_DIFFERENCE"; }
    }
  } else if (ledgerAmount !== null) {
    reconcileReason = "MISSING_INVOICE_UNKNOWN";
  }

  // Predictions never grant reservation authority.
  const predictions = Array.isArray(input.predictions) ? input.predictions : [];
  const reservationRejected = predictions.some((p) => p?.canReserve === true);
  if (reservationRejected) errors.push("PREDICTION_RESERVATION_NOT_ALLOWED");

  return {
    schema: "tv6.accountingReport.v1",
    binding: "OFFLINE_BOUND",
    ok: errors.length === 0,
    errors,
    warnings,
    period: { monthKey, currency },
    tokenUsage: {
      rows: usageRows.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      reasoningIncludedInOutputRows: reasoningDoubleRows,
      reasoningDoubleCountPrevented: reasoningDoubleRows > 0,
      cacheCountingMode: "inclusive_exclusive_separated",
    },
    payments: { count: payments.length, totalNanoUsd: paymentTotal, lateDuplicatesIgnored, dedupConflict: paymentTotal === null },
    subscriptions: { rows: subsIn.length, totalNanoUsd: subTotal, twoDeviceSingleCount: subTotal !== null && subsIn.length > 1 && subTotal === subsIn[0]?.feeNanoUsd },
    breakEven: { firstProfitableUse, usesSoFar, reached: firstProfitableUse !== null && usesSoFar >= firstProfitableUse },
    projection: { projectedMonthNanoUsd: projected, estimateOnly: true, canReserve: false },
    pace: { allocationsNanoUsd: allocations, estimateOnly: true, canReserve: false },
    reconciliation: { billingStatus, invoiceNanoUsd: invoiceAmount, ledgerNanoUsd: ledgerAmount, differenceNanoUsd: difference, reason: reconcileReason },
    predictions: { count: predictions.length, reservationRejected, canGrantReservation: false },
    liveAuthority: false,
  };
}
