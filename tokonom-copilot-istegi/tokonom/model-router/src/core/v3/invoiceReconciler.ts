/**
 * TV3-R-1225 E19/E42 invoice reconciliation for two devices and all clients.
 * Pure offline, read-only ingestion; no network, no raw prompt content, integer micro-USD internally.
 * Device identity (work/home) is kept separate from billing/payment account scope (billing_scope).
 */
import { createHash } from "node:crypto";

export const RECONCILIATION_SCHEMA = "tv3.invoiceReconciliation.v1" as const;
export const MICRO_USD_PER_USD = 1_000_000;
export const PAYMENT_KEY_SEP = "|";

export interface RawObservationRow {
  dataset?: string; utc_day?: string; device?: string; billing_scope?: string; task_id?: string; attempt_id?: string;
  observation_id?: string; payment_id?: string; source?: string; event?: string; usd?: string | number | null; accepted?: string | number | boolean | null;
}
export interface ProviderExportRow { utc_day?: string; billing_scope?: string; payment_id?: string; amount_usd?: string | number | null; provider?: string; invoice_id?: string | null; }
export interface NormalizedObservation {
  dataset: string; utcDay: string; device: string; billingScope: string; taskId: string; attemptId: string; observationId: string;
  paymentId: string | null; source: string; event: string; usdMicros: number | null; accepted: boolean | null; digest: string; unauthorizedDevice: boolean;
}

export function microsToUsd(micros: number): number { return Number((micros / MICRO_USD_PER_USD).toFixed(6)); }
export function parseUsdToMicros(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const micros = Number(whole) * MICRO_USD_PER_USD + Number((frac + "000000").slice(0, 6));
  return Number.isFinite(micros) && micros >= 0 ? micros : null;
}
export function parseCsvRows(csvText: string): Record<string, string>[] {
  const rows: string[][] = []; let row: string[] = []; let field = ""; let inQuotes = false;
  const text = String(csvText ?? "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = ""; if (row.some((c) => c.trim() !== "")) rows.push(row); row = [];
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); if (row.some((c) => c.trim() !== "")) rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0]!.map((h) => h.trim());
  return rows.slice(1).map((cells) => { const obj: Record<string, string> = {}; for (let i = 0; i < header.length; i++) obj[header[i]!] = (cells[i] ?? "").trim(); return obj; });
}
export function parseUtcDay(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(day + "T00:00:00.000Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? ms : null;
}
export function isSevenFullUtcDays(startUtcDay: string, endExclusiveUtcDay: string): { ok: boolean; days: number; reason?: string } {
  const a = parseUtcDay(startUtcDay); const b = parseUtcDay(endExclusiveUtcDay);
  if (a === null || b === null) return { ok: false, days: 0, reason: "UTC_DAY_FORMAT_INVALID" };
  const diff = b - a;
  if (diff <= 0) return { ok: false, days: 0, reason: "WINDOW_NOT_POSITIVE" };
  if (diff !== 7 * 86400_000) return { ok: false, days: Math.round(diff / 86400_000), reason: diff < 7 * 86400_000 ? "WINDOW_SHORTER_THAN_7_FULL_UTC_DAYS" : "WINDOW_LONGER_THAN_7_FULL_UTC_DAYS" };
  return { ok: true, days: 7 };
}
function sha(text: string): string { return createHash("sha256").update(text).digest("hex"); }
function parseAccepted(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "accepted"].includes(s)) return true;
  if (["0", "false", "no", "rejected"].includes(s)) return false;
  return null;
}

export interface ReconcilerOptions {
  budgetScopeLabel?: string;
  authorizedPhysicalDevices?: string[];
  requiredSources?: string[];
  expectedWindow?: { startUtcDay: string; endExclusiveUtcDay: string };
}

export class InvoiceReconciler {
  readonly authorizedPhysicalDevices: Set<string>;
  readonly requiredSources: string[];
  readonly expectedWindow: { startUtcDay: string; endExclusiveUtcDay: string } | null;
  readonly budgetScopeLabel: string | null;
  private observations = new Map<string, NormalizedObservation>();
  private order: string[] = [];
  private duplicateObservations = 0;
  private observationConflicts: Array<{ source: string; observationId: string; reason: string }> = [];

  constructor(opts: ReconcilerOptions = {}) {
    this.authorizedPhysicalDevices = new Set((opts.authorizedPhysicalDevices ?? ["work", "home"]).map((x) => x.toLowerCase()));
    this.requiredSources = (opts.requiredSources ?? ["router", "client", "provider"]).map((x) => x.toLowerCase());
    this.expectedWindow = opts.expectedWindow ?? null;
    this.budgetScopeLabel = opts.budgetScopeLabel ?? null;
  }

  ingest(raw: RawObservationRow): { ok: boolean; status: string; key?: string; reason?: string } {
    const dataset = String(raw.dataset ?? "UNKNOWN").trim() || "UNKNOWN";
    const utcDay = String(raw.utc_day ?? "").trim();
    const deviceRaw = String(raw.device ?? "").trim().toLowerCase();
    const device = deviceRaw || "unknown";
    const billingScope = String(raw.billing_scope ?? "").trim();
    const taskId = String(raw.task_id ?? "").trim();
    const attemptId = String(raw.attempt_id ?? "").trim();
    const observationId = String(raw.observation_id ?? "").trim();
    const paymentIdRaw = String(raw.payment_id ?? "").trim();
    const source = String(raw.source ?? "").trim().toLowerCase();
    const event = String(raw.event ?? "").trim().toLowerCase();
    if (!parseUtcDay(utcDay) || !billingScope || !taskId || !attemptId || !observationId || !source || !event) {
      return { ok: false, status: "REJECTED_INVALID_ROW", reason: "missing required identifying field" };
    }
    const physical = this.authorizedPhysicalDevices.has(device);
    const unknownDevice = device === "unknown";
    const unauthorizedDevice = !physical && !unknownDevice;
    const usdMicros = parseUsdToMicros(raw.usd);
    const accepted = parseAccepted(raw.accepted);
    const digest = sha(JSON.stringify({ dataset, utcDay, device, billingScope, taskId, attemptId, observationId, paymentId: paymentIdRaw || null, source, event, usdMicros, accepted }));
    const key = `${source}${PAYMENT_KEY_SEP}${observationId}`;
    const prior = this.observations.get(key);
    if (prior) {
      if (prior.digest === digest) { this.duplicateObservations += 1; return { ok: true, status: "DUPLICATE_OBSERVATION_IGNORED", key }; }
      this.observationConflicts.push({ source, observationId, reason: "same source+observation_id with different content; first kept" });
      return { ok: false, status: "OBSERVATION_CONFLICT", key, reason: "observation already imported with different payload" };
    }
    const obs: NormalizedObservation = {
      dataset, utcDay, device, billingScope, taskId, attemptId, observationId, paymentId: paymentIdRaw || null, source, event, usdMicros, accepted, digest, unauthorizedDevice,
    };
    this.observations.set(key, obs); this.order.push(key);
    return { ok: true, status: unauthorizedDevice ? "STORED_UNAUTHORIZED_DEVICE_EXCLUDED" : "IMPORTED", key };
  }

  ingestMany(rows: RawObservationRow[]): { imported: number; duplicates: number; rejected: number; unauthorizedExcluded: number } {
    let imported = 0, duplicates = 0, rejected = 0, unauthorizedExcluded = 0;
    for (const row of rows) {
      const r = this.ingest(row);
      if (r.status === "IMPORTED") imported++;
      else if (r.status === "DUPLICATE_OBSERVATION_IGNORED") duplicates++;
      else { rejected++; if (r.status === "STORED_UNAUTHORIZED_DEVICE_EXCLUDED") unauthorizedExcluded++; }
    }
    return { imported, duplicates, rejected, unauthorizedExcluded };
  }

  ingestCsv(csvText: string) { return this.ingestMany(parseCsvRows(csvText) as unknown as RawObservationRow[]); }

  snapshot(): any {
    return {
      schema: "tv3.invoiceReconcilerSnapshot.v1",
      options: { budgetScopeLabel: this.budgetScopeLabel, authorizedPhysicalDevices: Array.from(this.authorizedPhysicalDevices), requiredSources: [...this.requiredSources], expectedWindow: this.expectedWindow },
      observations: this.order.map((k) => ({ key: k, ...this.observations.get(k)! })),
      duplicateObservations: this.duplicateObservations, observationConflicts: [...this.observationConflicts],
    };
  }
  static fromSnapshot(snap: any): InvoiceReconciler {
    const r = new InvoiceReconciler({
      budgetScopeLabel: snap?.options?.budgetScopeLabel ?? null,
      authorizedPhysicalDevices: snap?.options?.authorizedPhysicalDevices ?? ["work", "home"],
      requiredSources: snap?.options?.requiredSources ?? ["router", "client", "provider"],
      expectedWindow: snap?.options?.expectedWindow ?? null,
    });
    for (const o of snap?.observations ?? []) {
      if (!o || typeof o.key !== "string") continue;
      const obs: NormalizedObservation = {
        dataset: String(o.dataset ?? "UNKNOWN"), utcDay: String(o.utcDay ?? ""), device: String(o.device ?? "unknown"), billingScope: String(o.billingScope ?? ""),
        taskId: String(o.taskId ?? ""), attemptId: String(o.attemptId ?? ""), observationId: String(o.observationId ?? ""), paymentId: o.paymentId ? String(o.paymentId) : null,
        source: String(o.source ?? ""), event: String(o.event ?? ""), usdMicros: typeof o.usdMicros === "number" ? o.usdMicros : null, accepted: typeof o.accepted === "boolean" ? o.accepted : null,
        digest: String(o.digest ?? ""), unauthorizedDevice: o.unauthorizedDevice === true,
      };
      r.observations.set(o.key, obs); r.order.push(o.key);
    }
    r.duplicateObservations = Number(snap?.duplicateObservations ?? 0);
    r.observationConflicts = Array.isArray(snap?.observationConflicts) ? snap.observationConflicts.map((x: any) => ({ ...x })) : [];
    return r;
  }
  buildReport(): any {
    const unauthorizedRows: any[] = [];
    const uncertainRows: any[] = [];
    const amountConflicts: any[] = [];
    const deviceConflicts: any[] = [];
    const payments = new Map<string, { key: string; billingScope: string; paymentId: string; observations: NormalizedObservation[]; amounts: number[]; devices: string[]; tasks: string[]; sources: string[]; acceptedAny: boolean }>();
    const taskPayments = new Map<string, Set<string>>();
    const acceptedTasks = new Set<string>();
    const sourcesSeen = new Set<string>();
    const deviceRowCounts: Record<string, number> = {};
    let outOfWindowRows = 0;
    for (const key of this.order) {
      const obs = this.observations.get(key)!;
      if (obs.unauthorizedDevice) { unauthorizedRows.push({ observationId: obs.observationId, device: obs.device, source: obs.source, reason: "UNAUTHORIZED_DEVICE_NOT_ATTRIBUTED" }); continue; }
      if (this.expectedWindow) {
        const day = parseUtcDay(obs.utcDay); const start = parseUtcDay(this.expectedWindow.startUtcDay); const end = parseUtcDay(this.expectedWindow.endExclusiveUtcDay);
        if (day === null || start === null || end === null || day < start || day >= end) { outOfWindowRows += 1; continue; }
      }
      sourcesSeen.add(obs.source);
      deviceRowCounts[obs.device] = (deviceRowCounts[obs.device] ?? 0) + 1;
      if (obs.accepted === true) acceptedTasks.add(obs.taskId);
      if (obs.event !== "settled" || !obs.paymentId || obs.usdMicros === null) {
        uncertainRows.push({
          observationId: obs.observationId, source: obs.source, device: obs.device, billingScope: obs.billingScope, taskId: obs.taskId, attemptId: obs.attemptId, event: obs.event,
          reason: obs.event !== "settled" ? "EVENT_UNCERTAIN_OR_NOT_SETTLED" : !obs.paymentId ? "MISSING_PAYMENT_ID" : "MISSING_USD", amountKnown: obs.usdMicros !== null,
        });
        continue;
      }
      const pkey = `${obs.billingScope}${PAYMENT_KEY_SEP}${obs.paymentId}`;
      let g = payments.get(pkey);
      if (!g) { g = { key: pkey, billingScope: obs.billingScope, paymentId: obs.paymentId, observations: [], amounts: [], devices: [], tasks: [], sources: [], acceptedAny: false }; payments.set(pkey, g); }
      g.observations.push(obs);
      if (!g.amounts.includes(obs.usdMicros)) g.amounts.push(obs.usdMicros);
      if (!g.devices.includes(obs.device)) g.devices.push(obs.device);
      if (!g.tasks.includes(obs.taskId)) g.tasks.push(obs.taskId);
      if (!g.sources.includes(obs.source)) g.sources.push(obs.source);
      if (obs.accepted === true) g.acceptedAny = true;
      let tp = taskPayments.get(obs.taskId); if (!tp) { tp = new Set<string>(); taskPayments.set(obs.taskId, tp); } tp.add(pkey);
    }

    let knownTotalMicros = 0, workMicros = 0, homeMicros = 0, unmatchedMicros = 0;
    let samePaymentMergedObservations = 0, samePaymentDifferentSources = 0;
    const acceptedPaymentKeys = new Set<string>();
    const paymentBreakdown: any[] = [];
    for (const g of payments.values()) {
      if (g.amounts.length > 1) {
        amountConflicts.push({ paymentKey: g.key, amountsUsd: g.amounts.map(microsToUsd), reason: "PAYMENT_AMOUNT_CONFLICT_NOT_COUNTED" });
        continue;
      }
      const amountMicros = g.amounts[0]!;
      const physical = g.devices.filter((d) => this.authorizedPhysicalDevices.has(d));
      let deviceClass: "work" | "home" | "unmatched";
      if (physical.length === 1) deviceClass = physical[0] as "work" | "home";
      else if (physical.length === 0) deviceClass = "unmatched";
      else { deviceClass = "unmatched"; deviceConflicts.push({ paymentKey: g.key, devices: physical, reason: "PAYMENT_LINKED_TO_MULTIPLE_DEVICES_NOT_ATTRIBUTED" }); }
      knownTotalMicros += amountMicros;
      if (deviceClass === "work") workMicros += amountMicros; else if (deviceClass === "home") homeMicros += amountMicros; else unmatchedMicros += amountMicros;
      if (g.observations.length > 1) samePaymentMergedObservations += g.observations.length - 1;
      if (g.sources.length > 1) samePaymentDifferentSources += 1;
      if (g.acceptedAny) acceptedPaymentKeys.add(g.key);
      paymentBreakdown.push({
        paymentKey: g.key, billingScope: g.billingScope, paymentId: g.paymentId, amountUsd: microsToUsd(amountMicros), amountMicros, deviceClass,
        devices: [...g.devices], sources: [...g.sources], tasks: [...g.tasks], observationCount: g.observations.length, acceptedAny: g.acceptedAny,
      });
    }
    const multiplePaymentTasks: any[] = [];
    for (const [taskId, keys] of taskPayments.entries()) {
      if (keys.size <= 1) continue;
      const entries = Array.from(keys).map((k) => paymentBreakdown.find((p) => p.paymentKey === k)).filter(Boolean);
      const possibleWaste = entries.filter((p) => !p.acceptedAny).map((p) => p.paymentKey);
      multiplePaymentTasks.push({ taskId, paymentKeys: entries.map((p) => p.paymentKey), amountsUsd: entries.map((p) => p.amountUsd), possibleWastePaymentKeys: possibleWaste, note: "multiple real payments preserved; rejected/unaccepted attempts flagged as possible waste" });
    }
    const uniqueAcceptedTasks = acceptedTasks.size;
    const knownTotalUsd = microsToUsd(knownTotalMicros);
    const costPerAcceptedUsd = uniqueAcceptedTasks > 0 ? Number((knownTotalMicros / MICRO_USD_PER_USD / uniqueAcceptedTasks).toFixed(6)) : null;
    const missingSources = this.requiredSources.filter((s) => !sourcesSeen.has(s));
    let windowCheck: any = null;
    if (this.expectedWindow) {
      const seven = isSevenFullUtcDays(this.expectedWindow.startUtcDay, this.expectedWindow.endExclusiveUtcDay);
      windowCheck = { ...seven, startUtcDay: this.expectedWindow.startUtcDay, endExclusiveUtcDay: this.expectedWindow.endExclusiveUtcDay, outOfWindowRows };
    }
    const accountScopes = Array.from(new Set(Array.from(this.observations.values()).filter((o) => !o.unauthorizedDevice).map((o) => o.billingScope))).sort();
    return {
      schema: RECONCILIATION_SCHEMA,
      budgetScopeLabel: this.budgetScopeLabel,
      datasetSummary: { datasets: Array.from(new Set(Array.from(this.observations.values()).map((o) => o.dataset))).sort() },
      window: windowCheck,
      deviceVsAccount: {
        physicalDeviceIds: Array.from(this.authorizedPhysicalDevices), billingScopesSeen: accountScopes,
        note: "Physical device (work/home) is separate from billing_scope/account identifier; account scope never merged into device identity.",
      },
      observations: {
        storedObservations: this.order.length, sourcesSeen: Array.from(sourcesSeen).sort(), duplicateSourceObservationsIgnored: this.duplicateObservations,
        observationConflicts: [...this.observationConflicts], unauthorizedDeviceRows: unauthorizedRows, outOfWindowRows,
      },
      uniquePayments: {
        count: paymentBreakdown.length, knownTotalUsd, workUsd: microsToUsd(workMicros), homeUsd: microsToUsd(homeMicros), unmatchedUsd: microsToUsd(unmatchedMicros),
        samePaymentMergedObservations, samePaymentDifferentSources, amountConflicts, deviceConflicts, breakdown: paymentBreakdown,
      },
      uncertainRows,
      tasks: {
        uniqueTasks: new Set(Array.from(this.observations.values()).filter((o) => !o.unauthorizedDevice).map((o) => o.taskId)).size,
        uniqueAcceptedTasks, acceptedTaskIds: Array.from(acceptedTasks).sort(), knownCostPerAcceptedUsd: costPerAcceptedUsd,
        acceptedKnownPaymentCount: acceptedPaymentKeys.size, multiplePaymentTasks,
      },
      sources: { required: [...this.requiredSources], seen: Array.from(sourcesSeen).sort(), missing: missingSources },
      deviceRowCounts,
      rawContentIncluded: false,
    };
  }

  reconcileProviderExport(rows: ProviderExportRow[]): any {
    const local = this.buildReport();
    const prov = new Map<string, { scope: string; paymentId: string; micros: number }>();
    const conflicts: any[] = []; let providerRows = 0, duplicateRows = 0;
    for (const r of rows ?? []) {
      const scope = String(r.billing_scope ?? "").trim(); const pid = String(r.payment_id ?? "").trim(); const micros = parseUsdToMicros(r.amount_usd);
      if (!scope || !pid || micros === null) { conflicts.push({ row: providerRows, reason: "PROVIDER_ROW_INVALID" }); continue; }
      providerRows++;
      const k = `${scope}${PAYMENT_KEY_SEP}${pid}`; const prior = prov.get(k);
      if (prior) { if (prior.micros === micros) duplicateRows++; else conflicts.push({ paymentKey: k, reason: "PROVIDER_DUPLICATE_AMOUNT_CONFLICT" }); continue; }
      prov.set(k, { scope, paymentId: pid, micros });
    }
    let providerTotal = 0; for (const p of prov.values()) providerTotal += p.micros;
    const localKeys = new Set<string>(local.uniquePayments.breakdown.map((p: any) => p.paymentKey));
    const unmatchedProviderPayments = Array.from(prov.keys()).filter((k) => !localKeys.has(k));
    const missingFromProvider = Array.from(localKeys).filter((k) => !prov.has(k));
    const localMicros = Math.round(local.uniquePayments.knownTotalUsd * MICRO_USD_PER_USD);
    const delta = providerTotal - localMicros;
    const countDelta = prov.size - localKeys.size;
    return {
      schema: "tv3.providerReconciliation.v1", providerRows, providerUniquePayments: prov.size, providerDuplicateRowsIgnored: duplicateRows,
      providerTotalUsd: microsToUsd(providerTotal), localKnownTotalUsd: local.uniquePayments.knownTotalUsd, countDelta, amountDeltaUsd: microsToUsd(Math.abs(delta)),
      signedAmountDeltaUsd: Number((delta / MICRO_USD_PER_USD).toFixed(6)), status: delta === 0 && countDelta === 0 && conflicts.length === 0 ? "MATCH" : "MISMATCH",
      unmatchedProviderPayments, missingFromProvider, conflicts,
    };
  }
}