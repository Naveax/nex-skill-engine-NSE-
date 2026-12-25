/**
 * TV3-R-1225 E42 two-device acceptance report, 2x2 feature extraction, capacity/queue/failure and backward repricing.
 * Uses reconciled system-wide unique payments + accepted unique tasks; no double counting across devices/accounts.
 */
import { computeTokenCost, type OutputReasoningMapping } from "./cacheForensics.ts";

export const TWO_DEVICE_REPORT_SCHEMA = "tv3.twoDeviceAcceptance.v1" as const;

function percentile(sorted: number[], p: number): number | null { if (!sorted.length) return null; const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1)); return sorted[idx] ?? null; }

export function extractAccountingFeatures(report: any): Record<string, number | boolean | null> {
  const u = report?.uniquePayments ?? {}; const t = report?.tasks ?? {};
  return {
    uniquePayments: Number(u.count ?? 0), knownTotalUsd: Number(u.knownTotalUsd ?? 0), workUsd: Number(u.workUsd ?? 0), homeUsd: Number(u.homeUsd ?? 0), unmatchedUsd: Number(u.unmatchedUsd ?? 0),
    uniqueAcceptedTasks: Number(t.uniqueAcceptedTasks ?? 0), costPerAcceptedUsd: t.knownCostPerAcceptedUsd === null || t.knownCostPerAcceptedUsd === undefined ? null : Number(t.knownCostPerAcceptedUsd),
    multiplePaymentTasks: Array.isArray(t.multiplePaymentTasks) ? t.multiplePaymentTasks.length : 0,
    uncertainRows: Array.isArray(report?.uncertainRows) ? report.uncertainRows.length : 0,
    missingSources: Array.isArray(report?.sources?.missing) ? report.sources.missing.length : 0,
    hasWasteFlag: Array.isArray(t.multiplePaymentTasks) && t.multiplePaymentTasks.some((x: any) => (x.possibleWastePaymentKeys ?? []).length > 0),
    samePaymentMergedObservations: Number(u.samePaymentMergedObservations ?? 0),
  };
}

export function buildTwoDeviceAcceptanceReport(input: {
  reconciliation: any;
  operations?: Array<{ utcDay: string; device?: string; queueMs?: number | null; failures?: number; verifiedAccepted?: number; activeHours?: number; wallHours?: number }>;
}): any {
  const rec = input.reconciliation;
  if (!rec || rec.schema !== "tv3.invoiceReconciliation.v1") return { ok: false, code: "RECONCILIATION_REPORT_REQUIRED" };
  const ops = Array.isArray(input.operations) ? input.operations : [];
  const queueSamples = ops.map((o) => o.queueMs).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  let failures = 0, verifiedAccepted = 0, activeHours = 0, wallHours = 0;
  for (const o of ops) { failures += Math.max(0, Number(o.failures ?? 0)); verifiedAccepted += Math.max(0, Number(o.verifiedAccepted ?? 0)); activeHours += Math.max(0, Number(o.activeHours ?? 0)); wallHours += Math.max(0, Number(o.wallHours ?? 0)); }
  const days = new Set(ops.map((o) => o.utcDay).filter(Boolean));
  if (wallHours === 0 && days.size > 0) wallHours = days.size * 24;
  return {
    ok: true, schema: TWO_DEVICE_REPORT_SCHEMA,
    systemWide: {
      uniquePayments: rec.uniquePayments.count, knownTotalUsd: rec.uniquePayments.knownTotalUsd, workUsd: rec.uniquePayments.workUsd, homeUsd: rec.uniquePayments.homeUsd, unmatchedUsd: rec.uniquePayments.unmatchedUsd,
      uniqueAcceptedTasks: rec.tasks.uniqueAcceptedTasks, knownCostPerAcceptedTaskUsd: rec.tasks.knownCostPerAcceptedUsd,
      missingSources: rec.sources.missing, uncertainRows: rec.uncertainRows.length,
    },
    queue: { samples: queueSamples.length, p50Ms: percentile(queueSamples, 0.5), p95Ms: percentile(queueSamples, 0.95), maxMs: queueSamples.length ? queueSamples[queueSamples.length - 1] : null },
    failures: { count: failures, perAcceptedTask: rec.tasks.uniqueAcceptedTasks > 0 ? Number((failures / rec.tasks.uniqueAcceptedTasks).toFixed(6)) : null },
    capacity: {
      verifiedAccepted, activeHours: Number(activeHours.toFixed(6)), wallHours: Number(wallHours.toFixed(6)),
      verifiedAcceptedPerActiveHour: activeHours > 0 ? Number((verifiedAccepted / activeHours).toFixed(6)) : null,
      verifiedAcceptedPerWallHour: wallHours > 0 ? Number((verifiedAccepted / wallHours).toFixed(6)) : null,
      wallHourSemantics: "wallHours = observed days * 24; activeHours = device effective hours supplied by local counters",
    },
    deviceBreakdown: {
      workRows: rec.deviceRowCounts?.work ?? 0, homeRows: rec.deviceRowCounts?.home ?? 0, unknownDeviceRows: rec.deviceRowCounts?.unknown ?? 0,
      homeDeviceMeasured: (rec.deviceRowCounts?.home ?? 0) > 0,
    },
    accountingRules: {
      knownChargeAccounting: "work + home + unmatched equals known unique settled payments; same payment observed by router+client merged by billing_scope+payment_id",
      separateAccountNote: "payment identity is (billing_scope, payment_id); same payment_id in different billing scopes is a different payment",
      actualBilling: "UNKNOWN unless matched to an authorized provider invoice/export",
    },
    rawContentIncluded: false,
  };
}

export interface RepricingRow { id?: string; utcTimestamp: string; inputUncached: number | null; cacheRead: number | null; output: number | null; reasoning?: number | null; outputReasoningMapping: OutputReasoningMapping; accepted?: boolean; }
export interface PricePoint { version: string; validFromUtc: string; validToUtc?: string | null; inputPerMillionUsd: number; cacheReadPerMillionUsd: number; outputPerMillionUsd: number; verified: boolean; note?: string; }
export function findVerifiedPriceAt(schedule: PricePoint[], utcTimestamp: string): PricePoint | null {
  const t = Date.parse(utcTimestamp); if (!Number.isFinite(t)) return null;
  const matches = (schedule ?? []).filter((p) => {
    if (!p || p.verified !== true) return false; const s = Date.parse(p.validFromUtc); const e = p.validToUtc ? Date.parse(p.validToUtc) : Infinity;
    return Number.isFinite(s) && t >= s && t < e && Number.isFinite(p.inputPerMillionUsd) && Number.isFinite(p.cacheReadPerMillionUsd) && Number.isFinite(p.outputPerMillionUsd) && p.inputPerMillionUsd >= 0 && p.cacheReadPerMillionUsd >= 0 && p.outputPerMillionUsd >= 0;
  });
  if (!matches.length) return null;
  matches.sort((a, b) => Date.parse(b.validFromUtc) - Date.parse(a.validFromUtc));
  return matches[0]!;
}
export function repriceUsageRows(rows: RepricingRow[], schedule: PricePoint[]): any {
  let total = 0, pricedRows = 0; const unpriced: any[] = []; const byVersion: Record<string, { rows: number; usd: number }> = {};
  for (let i = 0; i < (rows ?? []).length; i++) {
    const r = rows[i]!; const price = findVerifiedPriceAt(schedule, r.utcTimestamp);
    if (!price) { unpriced.push({ index: i, id: r.id ?? null, reason: "NO_VERIFIED_PRICE_AT_TIMESTAMP" }); continue; }
    const c = computeTokenCost({
      inputUncached: r.inputUncached, cacheRead: r.cacheRead, output: r.output, reasoning: r.reasoning ?? null,
      pricing: { inputPerMillionUsd: price.inputPerMillionUsd, cacheReadPerMillionUsd: price.cacheReadPerMillionUsd, outputPerMillionUsd: price.outputPerMillionUsd },
      outputReasoningMapping: r.outputReasoningMapping, billingSource: "modeled_backward_repricing",
    });
    if (c.usd === null) { unpriced.push({ index: i, id: r.id ?? null, reason: c.status }); continue; }
    pricedRows++; total += c.usd;
    const bv = byVersion[price.version] ?? { rows: 0, usd: 0 }; bv.rows++; bv.usd += c.usd; byVersion[price.version] = bv;
  }
  return {
    schema: "tv3.backwardRepricing.v1", rows: rows?.length ?? 0, pricedRows, unpricedRows: unpriced.length, unpriced,
    totalUsd: Number(total.toFixed(10)), byPriceVersion: Object.fromEntries(Object.entries(byVersion).map(([k, v]) => [k, { rows: v.rows, usd: Number(v.usd.toFixed(10)) }])),
    note: "repriced with verified price windows valid at each event timestamp; expired campaigns are not extended; unpriced rows stay UNKNOWN and are not guessed",
  };
}

export function build2x2FeatureMatrix(reconciler: any, scenarios: Array<{ name: string; accountModel: "shared_scope" | "separate_scopes"; homeAvailability: "both_online" | "home_missing"; rows: any[] }>, opts: { budgetScopeLabel?: string } = {}): any {
  const cells = scenarios.map((s) => {
    const r = new reconciler({ budgetScopeLabel: opts.budgetScopeLabel ?? null, requiredSources: s.homeAvailability === "home_missing" ? ["router", "client", "provider", "home_device"] : ["router", "client", "provider"] });
    const ingest = r.ingestMany(s.rows); const report = r.buildReport();
    return { scenario: s.name, accountModel: s.accountModel, homeAvailability: s.homeAvailability, ingest, features: extractAccountingFeatures(report), report };
  });
  return { schema: "tv3.twoByTwoMatrix.v1", cells, distinctFeatureVectors: new Set(cells.map((c) => JSON.stringify(c.features))).size, note: "2x2 = shared/separate account scope x both-online/home-missing; features include missing source, device split, unmatched and unique accepted task cost" };
}