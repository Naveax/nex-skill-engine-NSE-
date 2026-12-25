/**
 * TV3-R-1225 E20/E21 two-device shared budget authority + offline allocations + task ownership/transfer.
 * Single reservation authority for both physical devices; a shared 0.30 USD monthly cap covers online and
 * offline leases. Expired/unreconciled offline shares stay held (never redistributed without reconciliation).
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CostReservationLedger, MONTHLY_030_USD_NANO, monthKeyFor, type CostModeId } from "../v23/costReservationLedger.ts";

export const DEVICE_BUDGET_SCHEMA = "tv3.deviceBudget.v1";
export type DeviceId = string;
export interface OfflineLease {
  leaseId: string; deviceId: string; budgetScope: string; monthKey: string; amountNanoUsd: number; issuedAt: number; expiresAt: number;
  ledgerReservationId: string; state: "active" | "reconciled" | "uncertain" | "expired_unreconciled";
}
export interface OfflineReceipt { receiptId: string; leaseId: string; deviceId: string; attemptId: string; amountNanoUsd: number; status: "settled" | "uncertain"; observedAt: number; }
export interface OfflineReceiptInput { attemptId: string; deviceId: string; amountNanoUsd: number; status?: "settled" | "uncertain"; observedAt?: number; }

export class OfflineLeaseWallet {
  readonly lease: OfflineLease; private now: () => number; private skewToleranceMs: number; private lastNow: number | null = null; private receipts = new Map<string, OfflineReceipt>(); private spentNanoUsd = 0;
  constructor(lease: OfflineLease, opts: { now?: () => number; clockSkewToleranceMs?: number } = {}) { this.lease = { ...lease }; this.now = opts.now ?? Date.now; this.skewToleranceMs = Math.max(0, Number(opts.clockSkewToleranceMs ?? 60_000)); }
  spend(input: { attemptId: string; amountNanoUsd: number; status?: "settled" | "uncertain"; now?: number; deviceId?: string; observedAt?: number }): { ok: boolean; code?: string; receipt?: OfflineReceipt } {
    if (!input || typeof input.attemptId !== "string" || !input.attemptId.trim()) return { ok: false, code: "ATTEMPT_ID_REQUIRED" };
    if (input.deviceId !== undefined && (input as any).deviceId !== this.lease.deviceId) return { ok: false, code: "LEASE_DEVICE_MISMATCH" };
    const now = input.now ?? this.now();
    if (this.lastNow !== null && now < this.lastNow - this.skewToleranceMs) return { ok: false, code: "CLOCK_ROLLBACK_DETECTED" };
    this.lastNow = this.lastNow === null ? now : Math.max(this.lastNow, now);
    if (this.lease.state !== "active") return { ok: false, code: "LEASE_NOT_ACTIVE" };
    if (now > this.lease.expiresAt) return { ok: false, code: "LEASE_EXPIRED" };
    if (!Number.isInteger(input.amountNanoUsd) || input.amountNanoUsd < 0) return { ok: false, code: "INVALID_AMOUNT" };
    if (this.receipts.has(input.attemptId)) { const p = this.receipts.get(input.attemptId)!; if (p.amountNanoUsd === input.amountNanoUsd) return { ok: true, receipt: p }; return { ok: false, code: "RECEIPT_IDEMPOTENCY_CONFLICT" }; }
    if (this.spentNanoUsd + input.amountNanoUsd > this.lease.amountNanoUsd) return { ok: false, code: "OFFLINE_LEASE_EXCEEDED" };
    const receipt: OfflineReceipt = { receiptId: `rcpt_${this.lease.leaseId}_${input.attemptId}`, leaseId: this.lease.leaseId, deviceId: this.lease.deviceId, attemptId: input.attemptId, amountNanoUsd: input.amountNanoUsd, status: input.status === "uncertain" ? "uncertain" : "settled", observedAt: input.observedAt ?? now };
    this.receipts.set(input.attemptId, receipt); this.spentNanoUsd += input.amountNanoUsd;
    return { ok: true, receipt };
  }
  spent(): number { return this.spentNanoUsd; }
  remaining(): number { return Math.max(0, this.lease.amountNanoUsd - this.spentNanoUsd); }
  exportReceipts(): OfflineReceipt[] { return Array.from(this.receipts.values()).map((r) => ({ ...r })); }
}

export interface DeviceBudgetOptions { budgetScope?: string; monthlyCapNanoUsd?: number; allowedDevices?: string[]; now?: () => number; leasePath?: string; mode?: CostModeId; clockSkewToleranceMs?: number; }

export class DeviceBudgetAuthority {
  readonly budgetScope: string; readonly monthlyCapNanoUsd: number; readonly allowedDevices: Set<string>; readonly ledger: CostReservationLedger;
  readonly leaseDbPath: string; readonly clockSkewToleranceMs: number; private leaseDb: DatabaseSync | null = null; private now: () => number;
  constructor(ledgerPath: string, opts: DeviceBudgetOptions = {}) {
    this.budgetScope = opts.budgetScope ?? "shared-account";
    this.clockSkewToleranceMs = Math.max(0, Number(opts.clockSkewToleranceMs ?? 60_000));
    this.monthlyCapNanoUsd = Number.isFinite(opts.monthlyCapNanoUsd) ? Math.max(0, Math.floor(Number(opts.monthlyCapNanoUsd))) : MONTHLY_030_USD_NANO;
    this.allowedDevices = new Set((opts.allowedDevices ?? ["work", "home"]).map((d) => String(d).toLowerCase()));
    this.now = opts.now ?? Date.now;
    this.ledger = new CostReservationLedger(ledgerPath, { now: this.now });
    this.leaseDbPath = opts.leasePath ?? `${ledgerPath}.leases.sqlite`;
  }
  private openLeases(): DatabaseSync {
    if (this.leaseDb) return this.leaseDb;
    if (this.leaseDbPath !== ":memory:") mkdirSync(dirname(resolve(this.leaseDbPath)), { recursive: true });
    const db = new DatabaseSync(this.leaseDbPath);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=15000;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS offline_leases (
          lease_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, budget_scope TEXT NOT NULL, month_key TEXT NOT NULL,
          amount_nano_usd INTEGER NOT NULL CHECK(amount_nano_usd >= 0), issued_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
          ledger_reservation_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','reconciled','uncertain','expired_unreconciled')),
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS offline_receipts (
          lease_id TEXT NOT NULL, attempt_id TEXT NOT NULL, device_id TEXT NOT NULL, amount_nano_usd INTEGER NOT NULL CHECK(amount_nano_usd >= 0),
          status TEXT NOT NULL CHECK(status IN ('settled','uncertain')), observed_at_ms INTEGER NOT NULL,
          PRIMARY KEY (lease_id, attempt_id)
        );
      `);
      this.leaseDb = db; return db;
    } catch (e) { try { db.close(); } catch {} throw e; }
  }
  private leaseFromRow(r: any): OfflineLease {
    return { leaseId: String(r.lease_id), deviceId: String(r.device_id), budgetScope: String(r.budget_scope), monthKey: String(r.month_key), amountNanoUsd: Number(r.amount_nano_usd), issuedAt: Number(r.issued_at_ms), expiresAt: Number(r.expires_at_ms), ledgerReservationId: String(r.ledger_reservation_id), state: String(r.state) as OfflineLease["state"] };
  }
  private assertDevice(deviceId: string): boolean { return typeof deviceId === "string" && this.allowedDevices.has(deviceId.toLowerCase()); }
  private failure(e: any): { ok: false; code: string; localWorkAllowed: true; localWorkContinues: true; reason: string } {
    const msg = String(e?.message ?? e).slice(0, 180);
    return { ok: false, code: e?.code === "LEDGER_UNAVAILABLE" || /unable to open|readonly|disk|corrupt/i.test(msg) ? "PAYMENT_AUTHORITY_UNAVAILABLE" : "BUDGET_AUTHORITY_ERROR", localWorkAllowed: true, localWorkContinues: true, reason: msg };
  }
  reserveOnline(deviceId: string, input: { attemptId: string; upperNanoUsd: number; traceId?: string; taskId?: string }): any {
    const dev = String(deviceId ?? "").toLowerCase();
    if (!this.assertDevice(dev)) return { ok: false, code: "UNAUTHORIZED_DEVICE", localWorkAllowed: true, localWorkContinues: true };
    if (!input || !input.attemptId || !Number.isFinite(Number(input.upperNanoUsd)) || Number(input.upperNanoUsd) < 0) return { ok: false, code: "INVALID_RESERVATION", localWorkAllowed: true, localWorkContinues: true };
    const now = this.now(); const monthKey = monthKeyFor(now); const upper = Math.ceil(Number(input.upperNanoUsd));
    try {
      const r = this.ledger.reserve({
        monthKey, taskId: input.taskId ?? null, attemptId: input.attemptId, traceId: input.traceId ?? input.attemptId, origin: `device:${dev}`,
        idempotencyKey: `online:${this.budgetScope}:${input.attemptId}`, bodyHash: `online:${dev}:${upper}:${monthKey}`,
        providerId: `device:${dev}`, modelId: "shared-online", upperBoundNanoUsd: upper, additionalFixedNanoUsd: 0, billingSource: "router_upper_bound",
      }, { enforceCap: true, capNanoUsd: this.monthlyCapNanoUsd, now });
      if (r.ok && r.replay) return { ok: false, code: r.code ?? "IDEMPOTENCY_REPLAY", duplicate: true, reservationId: r.reservationId, state: r.state, reason: r.reason, continuation: r.continuation, localWorkAllowed: true };
      return { ...r, deviceId: dev, budgetScope: this.budgetScope, localWorkAllowed: true };
    } catch (e: any) { return this.failure(e); }
  }
  settleOnline(deviceId: string, reservationId: string, input: { chargedNanoUsd: number | null; billingSource?: string }): any {
    const dev = String(deviceId ?? "").toLowerCase(); if (!this.assertDevice(dev)) return { ok: false, code: "UNAUTHORIZED_DEVICE" };
    const row = this.ledger.getByReservationId(reservationId); if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND" };
    if (row.origin !== `device:${dev}`) return { ok: false, code: "RESERVATION_DEVICE_MISMATCH" };
    try { return this.ledger.settle(reservationId, { chargedNanoUsd: input.chargedNanoUsd, billingSource: input.billingSource ?? "provider_evidence", now: this.now() }); }
    catch (e: any) { return this.failure(e); }
  }
  issueOfflineLease(deviceId: string, input: { amountNanoUsd: number; ttlMs: number; leaseId?: string }): any {
    const dev = String(deviceId ?? "").toLowerCase();
    if (!this.assertDevice(dev)) return { ok: false, code: "UNAUTHORIZED_DEVICE" };
    const amount = Number(input?.amountNanoUsd); const ttl = Number(input?.ttlMs);
    if (!Number.isInteger(amount) || amount <= 0 || !Number.isFinite(ttl) || ttl <= 0) return { ok: false, code: "INVALID_LEASE_REQUEST" };
    const now = this.now(); const expiresAt = now + Math.floor(ttl); const monthKey = monthKeyFor(now);
    const leaseId = typeof input.leaseId === "string" && input.leaseId.trim() ? input.leaseId.trim() : `lease_${now.toString(36)}_${dev}_${Math.random().toString(36).slice(2, 8)}`;
    let db: DatabaseSync;
    try { db = this.openLeases(); } catch (e: any) { return this.failure(e); }
    const priorRow = db.prepare("SELECT * FROM offline_leases WHERE lease_id = ?").get(leaseId) as any;
    if (priorRow) {
      const prior = this.leaseFromRow(priorRow);
      if (prior.deviceId === dev && prior.amountNanoUsd === amount && prior.budgetScope === this.budgetScope) return { ok: true, idempotent: true, lease: prior, message: "existing lease reused; restored/retried lease does not create new money" };
      return { ok: false, code: "LEASE_ID_CONFLICT", reason: "lease id already exists with different device/amount/scope" };
    }
    // Reserve the entire offline upper bound as a hold in the shared ledger before giving anything to the device.
    const r = this.ledger.reserve({
      monthKey, taskId: null, attemptId: `offline-lease:${leaseId}`, traceId: leaseId, origin: `device:${dev}`,
      idempotencyKey: `lease:${this.budgetScope}:${leaseId}`, bodyHash: `lease:${dev}:${amount}:${expiresAt}:${monthKey}`,
      providerId: `device:${dev}`, modelId: "offline-lease", upperBoundNanoUsd: amount, additionalFixedNanoUsd: 0, billingSource: "router_upper_bound", reason: "offline lease hold",
    }, { enforceCap: true, capNanoUsd: this.monthlyCapNanoUsd, now });
    if (!r.ok) return { ...r, deviceId: dev, localWorkAllowed: true };
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO offline_leases(lease_id, device_id, budget_scope, month_key, amount_nano_usd, issued_at_ms, expires_at_ms, ledger_reservation_id, state, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,'active',?)").run(leaseId, dev, this.budgetScope, monthKey, amount, now, expiresAt, r.reservationId!, now);
      db.exec("COMMIT");
    } catch (e: any) {
      try { db.exec("ROLLBACK"); } catch {}
      try { this.ledger.release(r.reservationId!, { reason: "offline lease insert failed before device delivery", now }); } catch {}
      return this.failure(e);
    }
    return { ok: true, idempotent: false, lease: this.getLease(leaseId), reservationId: r.reservationId, localWorkAllowed: true };
  }
  getLease(leaseId: string): OfflineLease | null {
    const db = this.openLeases(); const r = db.prepare("SELECT * FROM offline_leases WHERE lease_id = ?").get(leaseId) as any;
    return r ? this.leaseFromRow(r) : null;
  }
  listLeases(): OfflineLease[] {
    const db = this.openLeases(); return (db.prepare("SELECT * FROM offline_leases ORDER BY issued_at_ms ASC, lease_id ASC").all() as any[]).map((r) => this.leaseFromRow(r));
  }
  expireLeases(now = this.now()): number {
    const db = this.openLeases(); const r = db.prepare("UPDATE offline_leases SET state='expired_unreconciled', updated_at_ms=? WHERE state='active' AND expires_at_ms < ?").run(now, now) as any;
    return Number(r?.changes ?? 0);
  }
  private receiptsForLease(leaseId: string, deviceId: string): OfflineReceiptInput[] {
    const db = this.openLeases(); return (db.prepare("SELECT * FROM offline_receipts WHERE lease_id = ? ORDER BY observed_at_ms ASC, attempt_id ASC").all(leaseId) as any[]).map((r) => ({ attemptId: String(r.attempt_id), deviceId: String(r.device_id), amountNanoUsd: Number(r.amount_nano_usd), status: String(r.status) as "settled" | "uncertain", observedAt: Number(r.observed_at_ms) })).filter((r) => r.deviceId === deviceId);
  }
  reconcileLease(leaseId: string, input: { receipts: OfflineReceiptInput[]; complete: boolean; now?: number }): any {
    const now = input?.now ?? this.now();
    let db: DatabaseSync; try { db = this.openLeases(); } catch (e: any) { return this.failure(e); }
    const lease = this.getLease(leaseId); if (!lease) return { ok: false, code: "LEASE_NOT_FOUND" };
    if (!this.assertDevice(lease.deviceId)) return { ok: false, code: "LEASE_DEVICE_UNAUTHORIZED" };
    if (lease.state === "reconciled") {
      const r = this.ledger.getByReservationId(lease.ledgerReservationId);
      return { ok: true, idempotent: true, status: "ALREADY_RECONCILED", chargedNanoUsd: r?.chargedNanoUsd ?? null, lease };
    }
    const incoming = Array.isArray(input?.receipts) ? input.receipts : [];
    // Persistent receipts already recorded on the authority (e.g. after restart) are included for cumulative checks.
    const existing = this.receiptsForLease(leaseId, lease.deviceId);
    const all = new Map<string, OfflineReceiptInput>();
    for (const r of [...existing, ...incoming]) {
      if (!r || typeof r.attemptId !== "string" || !r.attemptId.trim()) return { ok: false, code: "INVALID_RECEIPT" };
      if (String(r.deviceId ?? "").toLowerCase() !== lease.deviceId) return { ok: false, code: "RECEIPT_DEVICE_MISMATCH" };
      if (!Number.isInteger(r.amountNanoUsd) || r.amountNanoUsd < 0) return { ok: false, code: "INVALID_RECEIPT_AMOUNT" };
      const prior = all.get(r.attemptId);
      if (prior) { if (prior.amountNanoUsd !== r.amountNanoUsd || prior.deviceId !== r.deviceId || (prior.status ?? "settled") !== (r.status ?? "settled")) return { ok: false, code: "RECEIPT_IDEMPOTENCY_CONFLICT" }; continue; }
      all.set(r.attemptId, { attemptId: r.attemptId, deviceId: lease.deviceId, amountNanoUsd: r.amountNanoUsd, status: r.status === "uncertain" ? "uncertain" : "settled", observedAt: r.observedAt ?? now });
    }
    const receipts = Array.from(all.values());
    for (const r of receipts) {
      const obsAt = r.observedAt ?? now;
      if (obsAt > lease.expiresAt + this.clockSkewToleranceMs) return { ok: false, code: "RECEIPT_AFTER_LEASE_EXPIRY_CLOCK_SKEW", observedAt: obsAt, expiresAt: lease.expiresAt };
      if (obsAt < lease.issuedAt - this.clockSkewToleranceMs) return { ok: false, code: "RECEIPT_BEFORE_LEASE_ISSUED_CLOCK_SKEW", observedAt: obsAt, issuedAt: lease.issuedAt };
    }
    const total = receipts.reduce((n, r) => n + r.amountNanoUsd, 0);
    if (total > lease.amountNanoUsd) {
      // Never settle beyond the reserved upper bound; keep full hold and surface overspend.
      try { this.ledger.markUncertain(lease.ledgerReservationId, { reason: "offline receipts exceed lease upper bound", now }); db.prepare("UPDATE offline_leases SET state='uncertain', updated_at_ms=? WHERE lease_id=?").run(now, leaseId); } catch {}
      return { ok: false, code: "LEASE_OVERSPEND", leaseAmountNanoUsd: lease.amountNanoUsd, receiptTotalNanoUsd: total, status: "UNCERTAIN_HOLD_RETAINED" };
    }
    try {
      db.exec("BEGIN IMMEDIATE");
      for (const r of receipts) {
        db.prepare("INSERT OR IGNORE INTO offline_receipts(lease_id, attempt_id, device_id, amount_nano_usd, status, observed_at_ms) VALUES (?,?,?,?,?,?)").run(leaseId, r.attemptId, r.deviceId, r.amountNanoUsd, r.status ?? "settled", r.observedAt ?? now);
      }
      db.exec("COMMIT");
    } catch (e: any) { try { db.exec("ROLLBACK"); } catch {} return this.failure(e); }
    if (input?.complete !== true) {
      return { ok: false, code: "OFFLINE_LEASE_UNRECONCILED_HOLD_RETAINED", status: "UNRECONCILED_HOLD_RETAINED", lease, storedReceipts: receipts.length, totalReceiptNanoUsd: total, continuation: "complete receipt export required; unspent share is not redistributed" };
    }
    const hasUncertain = receipts.some((r) => r.status === "uncertain");
    if (hasUncertain) {
      try {
        const m = this.ledger.markUncertain(lease.ledgerReservationId, { reason: "offline receipt uncertain", now });
        db.prepare("UPDATE offline_leases SET state='uncertain', updated_at_ms=? WHERE lease_id=?").run(now, leaseId);
        return { ok: true, status: "UNCERTAIN_HOLD_RETAINED", lease: this.getLease(leaseId), ledger: m, continuation: "reconcile uncertain offline receipt with provider evidence" };
      } catch (e: any) { return this.failure(e); }
    }
    try {
      const settled = this.ledger.settle(lease.ledgerReservationId, { chargedNanoUsd: total, billingSource: "offline_receipts_reconciled", reason: "offline lease reconciled", now });
      if (!settled.ok) return { ok: false, code: settled.code ?? "LEDGER_SETTLE_FAILED", reason: settled.reason, status: "HOLD_RETAINED" };
      db.prepare("UPDATE offline_leases SET state='reconciled', updated_at_ms=? WHERE lease_id=?").run(now, leaseId);
      return { ok: true, status: total === 0 ? "RECONCILED_NO_SPEND_RELEASED" : "RECONCILED", chargedNanoUsd: total, unusedReleasedNanoUsd: lease.amountNanoUsd - total, lease: this.getLease(leaseId) };
    } catch (e: any) { return this.failure(e); }
  }
  status(monthKey = monthKeyFor(this.now())): any {
    const db = this.openLeases(); const leaseRows = (db.prepare("SELECT state, COUNT(*) c, COALESCE(SUM(amount_nano_usd),0) total FROM offline_leases WHERE month_key=? GROUP BY state").all(monthKey) as any[]) ?? [];
    const leasesByState: Record<string, { count: number; amountNanoUsd: number }> = {};
    for (const r of leaseRows) leasesByState[String(r.state)] = { count: Number(r.c), amountNanoUsd: Number(r.total) };
    const summary = this.ledger.summary(monthKey);
    const committed = summary.settledNanoUsd + summary.reservedNanoUsd + summary.sentNanoUsd + summary.uncertainNanoUsd;
    return {
      schema: DEVICE_BUDGET_SCHEMA, budgetScope: this.budgetScope, monthKey, monthlyCapNanoUsd: this.monthlyCapNanoUsd,
      ledgerSummary: summary, leasesByState, totalCommittedNanoUsd: committed, capRespected: committed <= this.monthlyCapNanoUsd,
      availableNanoUsd: Math.max(0, this.monthlyCapNanoUsd - committed),
      offlineUnreconciledHeldNanoUsd: (leasesByState.active?.amountNanoUsd ?? 0) + (leasesByState.expired_unreconciled?.amountNanoUsd ?? 0) + (leasesByState.uncertain?.amountNanoUsd ?? 0),
      localWorkAllowedWithoutPaymentAuthority: true,
    };
  }
  close(): void { try { this.leaseDb?.close(); } catch {} this.leaseDb = null; this.ledger.close(); }
}

export interface TaskOwnershipRecord { taskId: string; ownerDevice: string; epoch: number; checkpointDigest: string | null; result: { epoch: number; deviceId: string; resultDigest: string; acceptedAt: number } | null; }

export class TaskOwnershipAuthority {
  private tasks = new Map<string, TaskOwnershipRecord>();
  private now: () => number;
  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }
  claim(taskId: string, deviceId: string): any {
    if (!taskId || !deviceId) return { ok: false, code: "TASK_AND_DEVICE_REQUIRED" };
    const cur = this.tasks.get(taskId);
    if (!cur) { const rec: TaskOwnershipRecord = { taskId, ownerDevice: deviceId, epoch: 1, checkpointDigest: null, result: null }; this.tasks.set(taskId, rec); return { ok: true, ownerDevice: deviceId, epoch: 1, alreadyOwned: false }; }
    if (cur.ownerDevice === deviceId) return { ok: true, ownerDevice: deviceId, epoch: cur.epoch, alreadyOwned: true };
    return { ok: false, code: "ALREADY_OWNED_BY_OTHER_DEVICE", ownerDevice: cur.ownerDevice, epoch: cur.epoch };
  }
  transfer(taskId: string, input: { fromDevice: string; toDevice: string; verifiedCheckpoint: { digest: string; verified: boolean; sourceDigest?: string } }): any {
    const cur = this.tasks.get(taskId); if (!cur) return { ok: false, code: "TASK_NOT_FOUND" };
    if (cur.ownerDevice !== input?.fromDevice) return { ok: false, code: "NOT_CURRENT_OWNER", ownerDevice: cur.ownerDevice };
    if (!input.toDevice || input.toDevice === input.fromDevice) return { ok: false, code: "INVALID_TRANSFER_TARGET" };
    if (!input.verifiedCheckpoint || input.verifiedCheckpoint.verified !== true || typeof input.verifiedCheckpoint.digest !== "string" || !input.verifiedCheckpoint.digest.trim()) return { ok: false, code: "VERIFIED_CHECKPOINT_REQUIRED" };
    if (cur.result) return { ok: false, code: "TASK_ALREADY_HAS_ACCEPTED_RESULT" };
    cur.ownerDevice = input.toDevice; cur.epoch += 1; cur.checkpointDigest = input.verifiedCheckpoint.digest;
    return { ok: true, taskId, ownerDevice: cur.ownerDevice, epoch: cur.epoch, checkpointDigest: cur.checkpointDigest };
  }
  submitResult(taskId: string, input: { deviceId: string; epoch: number; resultDigest: string; verified: boolean; sendState?: "settled" | "sent" | "uncertain" }): any {
    const cur = this.tasks.get(taskId); if (!cur) return { ok: false, code: "TASK_NOT_FOUND" };
    if (input?.sendState === "uncertain") return { ok: false, code: "UNCERTAIN_SEND_BLOCKED_NO_AUTO_RETRY", continuation: "reconcile with provider evidence; do not auto-retry" };
    if (!input || input.deviceId !== cur.ownerDevice) return { ok: false, code: "STALE_OR_WRONG_OWNER", currentOwner: cur.ownerDevice, currentEpoch: cur.epoch };
    if (input.epoch !== cur.epoch) return { ok: false, code: "STALE_OWNER_EPOCH", currentOwner: cur.ownerDevice, currentEpoch: cur.epoch };
    if (!input.resultDigest || typeof input.resultDigest !== "string") return { ok: false, code: "RESULT_DIGEST_REQUIRED" };
    if (cur.result) return { ok: false, code: "RESULT_ALREADY_ACCEPTED", resultEpoch: cur.result.epoch };
    if (input.verified !== true) return { ok: false, code: "RESULT_NOT_VERIFIED" };
    cur.result = { epoch: input.epoch, deviceId: input.deviceId, resultDigest: input.resultDigest, acceptedAt: this.now() };
    return { ok: true, taskId, acceptedEpoch: cur.epoch, resultDigest: input.resultDigest };
  }
  getState(taskId: string): TaskOwnershipRecord | null { const c = this.tasks.get(taskId); return c ? { ...c, result: c.result ? { ...c.result } : null } : null; }
  snapshot(): any { return { schema: "tv3.taskOwnershipSnapshot.v1", tasks: Array.from(this.tasks.values()).map((t) => ({ ...t, result: t.result ? { ...t.result } : null })) }; }
  static fromSnapshot(snap: any, opts: { now?: () => number } = {}): TaskOwnershipAuthority {
    const a = new TaskOwnershipAuthority(opts);
    for (const t of snap?.tasks ?? []) if (t && typeof t.taskId === "string") a.tasks.set(t.taskId, { ...t, result: t.result ? { ...t.result } : null });
    return a;
  }
}