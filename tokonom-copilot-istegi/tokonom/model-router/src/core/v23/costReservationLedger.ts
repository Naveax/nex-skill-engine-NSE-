/**
 * V23 durable cost reservation ledger (Tokonom V2 / task TV2-R-1225).
 * Integer nano-USD (1 USD = 1_000_000_000 nano-USD). SQLite single writer per month key via
 * BEGIN IMMEDIATE transactions. States: reserved -> sent -> settled; reserved -> released (pre-send only);
 * sent -> uncertain -> settled (reconcile). No double charge on duplicate callback; no auto retry.
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const NANO_USD_PER_USD = 1_000_000_000;
export const MONTHLY_030_USD_NANO = 300_000_000;

export type ReservationState = "reserved" | "sent" | "settled" | "released" | "uncertain";
export type CostModeId = "observe" | "zero-extra-free" | "monthly-0.30";

export interface IsolatedCostProfile {
  id: CostModeId; featureFlag: string; enabledByDefault: false; capNanoUsd: number | null;
  enforceCap: boolean; allowPaid: boolean; allowVerifiedFree: true; description: string;
}
export const ISOLATED_COST_PROFILES: Record<CostModeId, IsolatedCostProfile> = {
  observe: { id: "observe", featureFlag: "tokonom.cost.observe", enabledByDefault: false, capNanoUsd: null, enforceCap: false, allowPaid: true, allowVerifiedFree: true, description: "Observation-only: records decisions/attempts without changing traffic; never blocks." },
  "zero-extra-free": { id: "zero-extra-free", featureFlag: "tokonom.cost.zeroExtraFree", enabledByDefault: false, capNanoUsd: 0, enforceCap: true, allowPaid: false, allowVerifiedFree: true, description: "Zero extra fee: only verified zero-priced free routes allowed; paid routes fail closed." },
  "monthly-0.30": { id: "monthly-0.30", featureFlag: "tokonom.cost.monthly030", enabledByDefault: false, capNanoUsd: MONTHLY_030_USD_NANO, enforceCap: true, allowPaid: true, allowVerifiedFree: true, description: "Opt-in isolated monthly cap 0.30 USD (300,000,000 nano-USD); verified free work continues when cap is exhausted." },
};

export interface ReservationRow {
  reservationId: string; monthKey: string; taskId: string | null; attemptId: string; traceId: string | null; origin: string;
  idempotencyKey: string; bodyHash: string; providerId: string; modelId: string; priceVersion: string | null;
  upperBoundNanoUsd: number; reservedNanoUsd: number; additionalFixedNanoUsd: number; chargedNanoUsd: number | null;
  state: ReservationState; isFree: boolean; billingSource: string; reason: string | null; createdAtMs: number; updatedAtMs: number;
  sentAtMs: number | null; settledAtMs: number | null;
}
export interface LedgerReserveInput {
  monthKey?: string; taskId?: string | null; attemptId: string; traceId?: string | null; origin?: string;
  idempotencyKey: string; bodyHash: string; providerId: string; modelId: string; priceVersion?: string | null;
  upperBoundNanoUsd: number; additionalFixedNanoUsd?: number; isFree?: boolean; billingSource?: string; reason?: string | null;
}
export interface LedgerReserveResult {
  ok: boolean; reservationId?: string; replay?: boolean; state?: ReservationState; code?: string; reason: string;
  continuation?: string; nextEligibleAt?: string | null; monthKey: string; committedNanoUsd?: number; capNanoUsd?: number | null;
}
export interface LedgerSummary {
  monthKey: string; settledNanoUsd: number; reservedNanoUsd: number; uncertainNanoUsd: number; sentNanoUsd: number; releasedNanoUsd: number; rows: Record<ReservationState, number>;
}
export interface PendingReservationView {
  reservationId: string; monthKey: string; taskId: string | null; attemptId: string; traceId: string | null; providerId: string; modelId: string;
  state: ReservationState; heldNanoUsd: number; reason: string; continuation: string; updatedAtMs: number;
}
export interface CostReservationLedgerOptions { now?: () => number; busyTimeoutMs?: number; }

function utcMonthKey(ms: number): string { const d = new Date(ms); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; }
export function monthKeyFor(ms: number): string { return utcMonthKey(ms); }
export function nextMonthKey(monthKey: string): string { const m = /^(\d{4})-(\d{2})$/.exec(monthKey); if (!m) throw new Error("invalid monthKey"); return utcMonthKey(Date.UTC(Number(m[1]), Number(m[2]), 1, 0, 0, 0)); }
export function firstInstantOfNextMonthIso(monthKey: string): string { const m = /^(\d{4})-(\d{2})$/.exec(monthKey); if (!m) throw new Error("invalid monthKey"); return new Date(Date.UTC(Number(m[1]), Number(m[2]), 1, 0, 0, 0)).toISOString(); }

export class CostLedgerError extends Error { readonly code: string; constructor(code: string, message: string) { super(message); this.name = "CostLedgerError"; this.code = code; } }
function rowFromDb(r: any): ReservationRow {
  return { reservationId: String(r.reservation_id), monthKey: String(r.month_key), taskId: r.task_id ?? null, attemptId: String(r.attempt_id), traceId: r.trace_id ?? null, origin: String(r.origin), idempotencyKey: String(r.idempotency_key), bodyHash: String(r.body_hash), providerId: String(r.provider_id), modelId: String(r.model_id), priceVersion: r.price_version ?? null, upperBoundNanoUsd: Number(r.upper_bound_nano_usd), reservedNanoUsd: Number(r.reserved_nano_usd), additionalFixedNanoUsd: Number(r.additional_fixed_nano_usd ?? 0), chargedNanoUsd: r.charged_nano_usd === null || r.charged_nano_usd === undefined ? null : Number(r.charged_nano_usd), state: String(r.state) as ReservationState, isFree: Number(r.is_free) === 1, billingSource: String(r.billing_source ?? "unknown"), reason: r.reason ?? null, createdAtMs: Number(r.created_at_ms), updatedAtMs: Number(r.updated_at_ms), sentAtMs: r.sent_at_ms === null || r.sent_at_ms === undefined ? null : Number(r.sent_at_ms), settledAtMs: r.settled_at_ms === null || r.settled_at_ms === undefined ? null : Number(r.settled_at_ms) };
}

export class CostReservationLedger {
  readonly dbPath: string; readonly now: () => number; private readonly busyTimeoutMs: number;
  private db: DatabaseSync | null = null; private unavailableReason: string | null = null; private seq = 0;
  constructor(dbPath: string, opts: CostReservationLedgerOptions = {}) { this.dbPath = dbPath; this.now = opts.now ?? Date.now; this.busyTimeoutMs = opts.busyTimeoutMs ?? 15000; }
  private open(): DatabaseSync {
    if (this.db) return this.db;
    try {
      if (this.dbPath !== ":memory:") mkdirSync(dirname(resolve(this.dbPath)), { recursive: true });
      const db = new DatabaseSync(this.dbPath);
      try {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=${Math.max(100, Math.floor(this.busyTimeoutMs))}; PRAGMA foreign_keys=ON;`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS ledger_reservations (
          reservation_id TEXT PRIMARY KEY, month_key TEXT NOT NULL, task_id TEXT, attempt_id TEXT NOT NULL, trace_id TEXT, origin TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE, body_hash TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, price_version TEXT,
          upper_bound_nano_usd INTEGER NOT NULL CHECK(upper_bound_nano_usd >= 0), reserved_nano_usd INTEGER NOT NULL CHECK(reserved_nano_usd >= 0),
          additional_fixed_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK(additional_fixed_nano_usd >= 0), charged_nano_usd INTEGER,
          state TEXT NOT NULL CHECK(state IN ('reserved','sent','settled','released','uncertain')), is_free INTEGER NOT NULL DEFAULT 0,
          billing_source TEXT NOT NULL DEFAULT 'unknown', reason TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          sent_at_ms INTEGER, settled_at_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_month_state ON ledger_reservations(month_key, state);
        CREATE TABLE IF NOT EXISTS ledger_events (id INTEGER PRIMARY KEY AUTOINCREMENT, reservation_id TEXT NOT NULL, at_ms INTEGER NOT NULL, type TEXT NOT NULL, detail TEXT);
      `);
      this.db = db; this.unavailableReason = null; return db;
      } catch (inner: any) { try { db.close(); } catch {} throw inner; }
    } catch (e: any) { this.unavailableReason = String(e?.message ?? e).slice(0, 200); this.db = null; throw new CostLedgerError("LEDGER_UNAVAILABLE", `cost ledger unavailable: ${this.unavailableReason}`); }
  }
  healthCheck(): { ok: boolean; error?: string } { try { const db = this.open(); db.prepare("SELECT 1 AS ok").get(); return { ok: true }; } catch (e: any) { return { ok: false, error: String(e?.code ?? e?.message ?? e).slice(0, 200) }; } }
  private withImmediateTx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.open(); let begun = false;
    try { db.exec("BEGIN IMMEDIATE"); begun = true; const out = fn(db); db.exec("COMMIT"); begun = false; return out; }
    catch (e: any) {
      if (begun) { try { db.exec("ROLLBACK"); } catch {} }
      if (e instanceof CostLedgerError) throw e;
      const msg = String(e?.message ?? e);
      if (/readonly|disk|full|unable to open|SQLITE_IOERR|SQLITE_FULL|SQLITE_CORRUPT/i.test(msg)) { this.unavailableReason = msg.slice(0, 200); throw new CostLedgerError("LEDGER_UNAVAILABLE", `cost ledger write failed: ${msg.slice(0, 160)}`); }
      throw new CostLedgerError("LEDGER_ERROR", msg.slice(0, 200));
    }
  }
  private event(db: DatabaseSync, reservationId: string, type: string, detail: string | null): void { db.prepare("INSERT INTO ledger_events(reservation_id, at_ms, type, detail) VALUES (?,?,?,?)").run(reservationId, this.now(), type, detail ? detail.slice(0, 400) : null); }
  private getRowByIdem(db: DatabaseSync, key: string): ReservationRow | null { const r = db.prepare("SELECT * FROM ledger_reservations WHERE idempotency_key = ?").get(key); return r ? rowFromDb(r) : null; }
  getByReservationId(id: string): ReservationRow | null { const db = this.open(); const r = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(id); return r ? rowFromDb(r) : null; }
  getByIdempotencyKey(key: string): ReservationRow | null { const db = this.open(); return this.getRowByIdem(db, key); }
  private committedForMonth(db: DatabaseSync, monthKey: string, excludeReservationId?: string): number {
    const row = db.prepare(`SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(charged_nano_usd, reserved_nano_usd) WHEN state IN ('reserved','sent','uncertain') THEN reserved_nano_usd ELSE 0 END), 0) AS committed FROM ledger_reservations WHERE month_key = ? ${excludeReservationId ? "AND reservation_id <> ?" : ""}`).get(...(excludeReservationId ? [monthKey, excludeReservationId] : [monthKey])) as any;
    return Number(row?.committed ?? 0);
  }
  reserve(input: LedgerReserveInput, opts: { capNanoUsd?: number | null; enforceCap?: boolean; now?: number } = {}): LedgerReserveResult {
    const now = opts.now ?? this.now(); const monthKey = input.monthKey ?? utcMonthKey(now);
    if (!/^\d{4}-\d{2}$/.test(monthKey)) return { ok: false, code: "INVALID_MONTH_KEY", reason: "monthKey must be YYYY-MM", monthKey };
    if (!input.idempotencyKey || !input.bodyHash || !input.attemptId || !input.providerId || !input.modelId) return { ok: false, code: "INVALID_RESERVATION", reason: "idempotencyKey, bodyHash, attemptId, providerId, modelId are required", monthKey };
    const upper = Math.max(0, Math.ceil(Number(input.upperBoundNanoUsd))); const fixed = Math.max(0, Math.ceil(Number(input.additionalFixedNanoUsd ?? 0)));
    if (!Number.isFinite(upper) || !Number.isFinite(fixed)) return { ok: false, code: "INVALID_AMOUNT", reason: "upper bound must be finite non-negative nano-USD", monthKey };
    if (input.isFree === true && upper + fixed !== 0) return { ok: false, code: "FREE_ROUTE_NONZERO_QUOTE", reason: "verified free route must have zero upper bound", monthKey };
    const capNanoUsd = typeof opts.capNanoUsd === "number" && Number.isFinite(opts.capNanoUsd) ? Math.max(0, Math.floor(opts.capNanoUsd)) : null; const enforceCap = opts.enforceCap === true;
    return this.withImmediateTx((db) => {
      const prior = this.getRowByIdem(db, input.idempotencyKey);
      if (prior) {
        if (prior.bodyHash !== input.bodyHash) { this.event(db, prior.reservationId, "idempotency_conflict", `month=${monthKey}`); return { ok: false, reservationId: prior.reservationId, code: "IDEMPOTENCY_CONFLICT", reason: "idempotency key already used with a different body hash", continuation: "use a new idempotency key for a different request body", monthKey, state: prior.state }; }
        this.event(db, prior.reservationId, "idempotency_replay", `state=${prior.state}`);
        return { ok: prior.state !== "released", reservationId: prior.reservationId, replay: true, state: prior.state, code: prior.state === "released" ? "RESERVATION_RELEASED" : "IDEMPOTENCY_REPLAY", reason: prior.state === "released" ? "prior reservation was cancelled before send; use a new idempotency key to retry" : `existing reservation state=${prior.state} (no new reservation/charge)`, continuation: prior.state === "released" ? "use a new idempotency key to retry after pre-send release" : prior.state === "settled" ? "return stored result; do not resend" : "await existing attempt outcome; do not resend", monthKey, capNanoUsd };
      }
      const reserved = upper + fixed; let committed = this.committedForMonth(db, monthKey);
      if (enforceCap && capNanoUsd !== null && committed + reserved > capNanoUsd) {
        return { ok: false, code: "BUDGET_CAP_EXCEEDED", reason: `monthly cap exceeded for ${monthKey}: committed=${committed} + requested=${reserved} > cap=${capNanoUsd} nano-USD`, continuation: `wait for month rollover ${nextMonthKey(monthKey)} (${firstInstantOfNextMonthIso(monthKey)}) or reconcile/release pending holds; verified free routes remain allowed`, nextEligibleAt: firstInstantOfNextMonthIso(monthKey), monthKey, committedNanoUsd: committed, capNanoUsd };
      }
      const reservationId = `res_${now.toString(36)}_${process.pid.toString(36)}_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`;
      db.prepare(`INSERT INTO ledger_reservations(reservation_id, month_key, task_id, attempt_id, trace_id, origin, idempotency_key, body_hash, provider_id, model_id, price_version, upper_bound_nano_usd, reserved_nano_usd, additional_fixed_nano_usd, charged_nano_usd, state, is_free, billing_source, reason, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,'reserved',?,?,?,?,?)`).run(reservationId, monthKey, input.taskId ?? null, input.attemptId, input.traceId ?? null, input.origin ?? "router", input.idempotencyKey, input.bodyHash, input.providerId, input.modelId, input.priceVersion ?? null, upper, reserved, fixed, input.isFree === true ? 1 : 0, input.billingSource ?? "unknown", input.reason ?? null, now, now);
      this.event(db, reservationId, "reserved", `upper=${reserved} fixed=${fixed} cap=${capNanoUsd ?? "none"} enforce=${enforceCap}`);
      committed += reserved; return { ok: true, reservationId, replay: false, state: "reserved", reason: `reserved ${reserved} nano-USD for ${monthKey}`, monthKey, committedNanoUsd: committed, capNanoUsd };
    });
  }
  approveSend(reservationId: string, opts: { now?: number } = {}): { ok: boolean; state?: ReservationState; code?: string; reason: string } {
    const now = opts.now ?? this.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(reservationId) as any;
      if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "reservation not found" };
      if (row.state === "sent") return { ok: true, state: "sent", code: "ALREADY_SENT", reason: "send already approved (idempotent)" };
      if (row.state !== "reserved") return { ok: false, state: row.state, code: "INVALID_STATE", reason: `cannot approve send from state=${row.state}` };
      db.prepare("UPDATE ledger_reservations SET state='sent', sent_at_ms=?, updated_at_ms=? WHERE reservation_id=?").run(now, now, reservationId);
      this.event(db, reservationId, "send_approved", null); return { ok: true, state: "sent", reason: "send approved" };
    });
  }
  settle(reservationId: string, input: { chargedNanoUsd: number | null; billingSource?: string; reason?: string | null; now?: number }): { ok: boolean; state?: ReservationState; duplicate?: boolean; discrepancy?: boolean; overage?: boolean; code?: string; reason: string } {
    const now = input.now ?? this.now(); const charged = input.chargedNanoUsd === null || input.chargedNanoUsd === undefined ? null : Math.max(0, Math.ceil(Number(input.chargedNanoUsd)));
    if (charged !== null && !Number.isFinite(charged)) return { ok: false, code: "INVALID_AMOUNT", reason: "chargedNanoUsd must be finite" };
    return this.withImmediateTx((db) => {
      const row = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(reservationId) as any;
      if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "reservation not found" };
      if (row.state === "settled") { const prev = Number(row.charged_nano_usd ?? 0); if (charged !== null && prev !== charged) { this.event(db, reservationId, "settlement_discrepancy", `prev=${prev} late=${charged}`); return { ok: true, state: "settled", duplicate: true, discrepancy: true, reason: `duplicate settlement ignored (existing ${prev}, callback ${charged}); reconcile manually` }; } return { ok: true, state: "settled", duplicate: true, reason: "duplicate settlement ignored (already settled)" }; }
      if (row.state === "released") { this.event(db, reservationId, "late_settlement_on_released", `charged=${charged}`); return { ok: false, state: "released", code: "LATE_SETTLEMENT_ON_RELEASED", reason: "reservation was released before send; use reconcile with evidence if late charge exists" }; }
      if (charged === null) { db.prepare("UPDATE ledger_reservations SET state='uncertain', billing_source=?, updated_at_ms=? WHERE reservation_id=?").run(input.billingSource ?? row.billing_source ?? "unknown", now, reservationId); this.event(db, reservationId, "uncertain", input.reason ?? "actual charge unknown"); return { ok: true, state: "uncertain", reason: "actual charge unknown; hold remains until reconciliation" }; }
      const reserved = Number(row.reserved_nano_usd ?? 0); const overage = charged > reserved;
      db.prepare("UPDATE ledger_reservations SET state='settled', charged_nano_usd=?, billing_source=?, reason=COALESCE(?, reason), settled_at_ms=?, updated_at_ms=? WHERE reservation_id=?").run(charged, input.billingSource ?? "provider_usage", input.reason ?? null, now, now, reservationId);
      this.event(db, reservationId, "settled", `charged=${charged} reserved=${reserved}${overage ? " overage" : ""}`); return { ok: true, state: "settled", overage, reason: `settled charged=${charged} nano-USD` };
    });
  }  markUncertain(reservationId: string, input: { reason?: string; now?: number } = {}): { ok: boolean; state?: ReservationState; code?: string; reason: string } {
    const now = input.now ?? this.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(reservationId) as any;
      if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "reservation not found" };
      if (row.state === "uncertain") return { ok: true, state: "uncertain", reason: "already uncertain (hold retained)" };
      if (row.state !== "sent" && row.state !== "reserved") return { ok: false, state: row.state, code: "INVALID_STATE", reason: `cannot mark uncertain from state=${row.state}` };
      db.prepare("UPDATE ledger_reservations SET state='uncertain', reason=COALESCE(?, reason), updated_at_ms=? WHERE reservation_id=?").run(input.reason ?? null, now, reservationId);
      this.event(db, reservationId, "uncertain", input.reason ?? null);
      return { ok: true, state: "uncertain", reason: "uncertain hold retained; no automatic retry" };
    });
  }
  release(reservationId: string, input: { reason?: string; now?: number } = {}): { ok: boolean; state?: ReservationState; released?: boolean; code?: string; reason: string } {
    const now = input.now ?? this.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(reservationId) as any;
      if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "reservation not found" };
      if (row.state === "released") return { ok: true, state: "released", released: true, reason: "already released (idempotent)" };
      if (row.state === "reserved") {
        db.prepare("UPDATE ledger_reservations SET state='released', reason=COALESCE(?, reason), updated_at_ms=? WHERE reservation_id=?").run(input.reason ?? null, now, reservationId);
        this.event(db, reservationId, "released", input.reason ?? "pre-send release");
        return { ok: true, state: "released", released: true, reason: "released before send" };
      }
      if (row.state === "sent" || row.state === "uncertain") {
        db.prepare("UPDATE ledger_reservations SET state='uncertain', reason=COALESCE(?, reason), updated_at_ms=? WHERE reservation_id=?").run(input.reason ? `post-send release refused: ${input.reason}` : "post-send release refused; outcome uncertain", now, reservationId);
        this.event(db, reservationId, "post_send_release_refused", input.reason ?? null);
        return { ok: false, state: "uncertain", released: false, code: "CANNOT_RELEASE_AFTER_SEND", reason: "send already approved; hold retained as uncertain (no automatic retry; reconcile with provider evidence)" };
      }
      return { ok: false, state: row.state, released: false, code: "INVALID_STATE", reason: `cannot release from state=${row.state}` };
    });
  }
  reconcile(reservationId: string, input: { chargedNanoUsd: number; billingSource?: string; reason?: string; now?: number }): { ok: boolean; state?: ReservationState; duplicate?: boolean; code?: string; reason: string } {
    const charged = Math.max(0, Math.ceil(Number(input.chargedNanoUsd))); if (!Number.isFinite(charged)) return { ok: false, code: "INVALID_AMOUNT", reason: "chargedNanoUsd must be finite" };
    const now = input.now ?? this.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare("SELECT * FROM ledger_reservations WHERE reservation_id = ?").get(reservationId) as any;
      if (!row) return { ok: false, code: "RESERVATION_NOT_FOUND", reason: "reservation not found" };
      if (row.state === "settled") { const prev = Number(row.charged_nano_usd ?? 0); return prev === charged ? { ok: true, state: "settled", duplicate: true, reason: "reconcile replay ignored (already settled)" } : { ok: false, state: "settled", code: "SETTLEMENT_CONFLICT", reason: `already settled at ${prev}, cannot reconcile to ${charged}; open dispute` }; }
      db.prepare("UPDATE ledger_reservations SET state='settled', charged_nano_usd=?, billing_source=?, reason=COALESCE(?, reason), settled_at_ms=?, updated_at_ms=? WHERE reservation_id=?").run(charged, input.billingSource ?? "provider_evidence", input.reason ?? "reconciled", now, now, reservationId);
      this.event(db, reservationId, "reconciled", `charged=${charged} from=${row.state} reason=${input.reason ?? ""}`);
      return { ok: true, state: "settled", reason: `reconciled charged=${charged} nano-USD` };
    });
  }
  summary(monthKey: string): LedgerSummary {
    const db = this.open();
    const rows = db.prepare("SELECT state, COUNT(*) c, COALESCE(SUM(CASE WHEN state='settled' THEN COALESCE(charged_nano_usd,reserved_nano_usd) ELSE reserved_nano_usd END),0) total FROM ledger_reservations WHERE month_key=? GROUP BY state").all(monthKey) as any[];
    const byState: Record<ReservationState, number> = { reserved: 0, sent: 0, settled: 0, released: 0, uncertain: 0 };
    let settled = 0, reserved = 0, uncertain = 0, sent = 0, released = 0;
    for (const r of rows) { const st = String(r.state) as ReservationState; byState[st] = Number(r.c ?? 0); const total = Number(r.total ?? 0); if (st === "settled") settled += total; else if (st === "reserved") reserved += total; else if (st === "sent") sent += total; else if (st === "uncertain") uncertain += total; else if (st === "released") released += total; }
    return { monthKey, settledNanoUsd: settled, reservedNanoUsd: reserved, uncertainNanoUsd: uncertain, sentNanoUsd: sent, releasedNanoUsd: released, rows: byState };
  }
  listPending(): PendingReservationView[] {
    const db = this.open();
    const rows = db.prepare("SELECT * FROM ledger_reservations WHERE state IN ('reserved','sent','uncertain') ORDER BY created_at_ms ASC").all() as any[];
    return rows.map((r) => {
      const row = rowFromDb(r);
      const continuation = row.state === "reserved" ? "awaiting send approval or pre-send cancellation/release" : row.state === "sent" ? "awaiting provider ACK/settlement; duplicate callbacks are idempotent; do not auto-retry send" : "dispatch outcome uncertain; reconcile with provider evidence; no automatic retry";
      return { reservationId: row.reservationId, monthKey: row.monthKey, taskId: row.taskId, attemptId: row.attemptId, traceId: row.traceId, providerId: row.providerId, modelId: row.modelId, state: row.state, heldNanoUsd: row.reservedNanoUsd, reason: row.reason ?? (row.state === "sent" ? "dispatched, settlement pending" : row.state === "uncertain" ? "uncertain send/settlement" : "reserved, not sent yet"), continuation, updatedAtMs: row.updatedAtMs };
    });
  }
  close(): void { try { this.db?.close(); } catch {} this.db = null; }
}

export interface GuardReserveRequest {
  estimatedMaxUsd: number | null; priceKnown: boolean; taskId?: string | null; agentId?: string | null; purpose?: string | null;
  requestId?: string | null; attemptId?: string | null; traceId?: string | null; idempotencyKey?: string | null; bodyHash?: string | null;
  additionalFixedNanoUsd?: number; isFree?: boolean; priceVersion?: string | null; monthKey?: string;
}
export interface GuardReserveDecision {
  ok: boolean; reservationId?: string; deniedReason?: string; deniedCode?: string; retryAfterMs?: number | null; nextEligibleAt?: string | null;
  continuation?: string; mode?: CostModeId; shadow?: boolean;
}

/** Adapter exposing CostReservationLedger through UniversalGateway's budgetGuard interface. Opt-in isolated profiles only. */
export class ReservationLedgerBudgetGuard {
  readonly ledger: CostReservationLedger; readonly mode: IsolatedCostProfile; readonly featureFlagEnabled: boolean; readonly now: () => number;
  private localSeq = 0;
  constructor(ledger: CostReservationLedger, opts: { mode?: CostModeId; featureFlagEnabled?: boolean; now?: () => number } = {}) {
    this.ledger = ledger; this.mode = ISOLATED_COST_PROFILES[opts.mode ?? "monthly-0.30"]; this.featureFlagEnabled = opts.featureFlagEnabled !== false; this.now = opts.now ?? ledger.now;
  }
  reserve(input: GuardReserveRequest): GuardReserveDecision {
    if (!this.featureFlagEnabled) return { ok: false, deniedCode: "FEATURE_FLAG_OFF", deniedReason: `isolated cost profile ${this.mode.id} feature flag ${this.mode.featureFlag} is off`, mode: this.mode.id, nextEligibleAt: null };
    const now = this.now(); const monthKey = input.monthKey ?? monthKeyFor(now); const isFree = input.isFree === true;
    if (this.mode.id === "observe") {
      try {
        const upper = input.estimatedMaxUsd !== null && Number.isFinite(input.estimatedMaxUsd) ? Math.ceil(Math.max(0, input.estimatedMaxUsd) * NANO_USD_PER_USD) : null;
        if (upper !== null) this.ledger.reserve({ monthKey, taskId: input.taskId ?? null, attemptId: input.attemptId ?? `${input.requestId ?? "req"}#a${++this.localSeq}`, traceId: input.traceId ?? input.requestId ?? null, origin: "router", idempotencyKey: input.idempotencyKey ?? `${input.requestId ?? "req"}#${input.purpose ?? "route"}#${++this.localSeq}`, bodyHash: input.bodyHash ?? "unknown", providerId: String(input.purpose ?? "unknown").split("/")[0] ?? "unknown", modelId: String(input.purpose ?? "unknown").split("/").slice(1).join("/") || "unknown", priceVersion: input.priceVersion ?? null, upperBoundNanoUsd: isFree ? 0 : upper, additionalFixedNanoUsd: isFree ? 0 : (input.additionalFixedNanoUsd ?? 0), isFree, reason: "observe mode" }, { enforceCap: false, now });
      } catch {}
      return { ok: true, reservationId: `observe_${now.toString(36)}_${++this.localSeq}`, shadow: true, mode: this.mode.id };
    }
    if (isFree) {
      try {
        const r = this.ledger.reserve({ monthKey, taskId: input.taskId ?? null, attemptId: input.attemptId ?? `${input.requestId ?? "req"}#free${++this.localSeq}`, traceId: input.traceId ?? input.requestId ?? null, origin: "router", idempotencyKey: input.idempotencyKey ?? `${input.requestId ?? "req"}#${input.purpose ?? "route"}#free${++this.localSeq}`, bodyHash: input.bodyHash ?? "free", providerId: String(input.purpose ?? "unknown").split("/")[0] ?? "unknown", modelId: String(input.purpose ?? "unknown").split("/").slice(1).join("/") || "unknown", priceVersion: input.priceVersion ?? null, upperBoundNanoUsd: 0, additionalFixedNanoUsd: 0, isFree: true, billingSource: "simulated_fixture", reason: "verified zero-price free route" }, { enforceCap: false, now });
        if (r.ok && r.reservationId) return { ok: true, reservationId: r.reservationId, mode: this.mode.id };
        if (r.code === "IDEMPOTENCY_CONFLICT" || r.code === "IDEMPOTENCY_REPLAY" || r.code === "RESERVATION_RELEASED") return { ok: false, deniedCode: r.code, deniedReason: r.reason, continuation: r.continuation, mode: this.mode.id };
      } catch {}
      return { ok: true, reservationId: `free_${now.toString(36)}_${++this.localSeq}`, shadow: true, mode: this.mode.id };
    }
    if (this.mode.id === "zero-extra-free") return { ok: false, deniedCode: "ZERO_EXTRA_PAID_BLOCKED", deniedReason: "zero-extra-free isolated profile allows only verified zero-priced free routes; paid route blocked", continuation: "use a verified free route or switch isolated profile explicitly", mode: this.mode.id, nextEligibleAt: null };
    if (!input.priceKnown || input.estimatedMaxUsd === null || input.estimatedMaxUsd === undefined || !Number.isFinite(input.estimatedMaxUsd) || input.estimatedMaxUsd < 0) return { ok: false, deniedCode: "QUOTE_INCOMPLETE", deniedReason: "paid route blocked: documented input/max-output upper bound or price is unknown", continuation: "provide verified price_version and finite upper-bound estimate; unknown price is never treated as zero", mode: this.mode.id, nextEligibleAt: null };
    const baseUpper = Math.ceil(input.estimatedMaxUsd * NANO_USD_PER_USD);
    const fixedNano = Math.max(0, Math.ceil(input.additionalFixedNanoUsd ?? 0));
    const attemptId = input.attemptId ?? `${input.requestId ?? "req"}#a${++this.localSeq}`; const idemKey = input.idempotencyKey ?? `${input.requestId ?? "req"}#${input.purpose ?? "route"}#${attemptId}`;
    try {
      const r = this.ledger.reserve({ monthKey, taskId: input.taskId ?? null, attemptId, traceId: input.traceId ?? input.requestId ?? null, origin: "router", idempotencyKey: idemKey, bodyHash: input.bodyHash ?? "body-unknown", providerId: String(input.purpose ?? "unknown").split("/")[0] ?? "unknown", modelId: String(input.purpose ?? "unknown").split("/").slice(1).join("/") || "unknown", priceVersion: input.priceVersion ?? null, upperBoundNanoUsd: baseUpper, additionalFixedNanoUsd: fixedNano, isFree: false, billingSource: "router_upper_bound" }, { enforceCap: true, capNanoUsd: this.mode.capNanoUsd, now });
      if (r.ok && r.replay) return { ok: false, reservationId: r.reservationId, deniedCode: r.code ?? "IDEMPOTENCY_REPLAY", deniedReason: `duplicate dispatch blocked: ${r.reason}`, continuation: r.continuation, mode: this.mode.id };
      if (r.ok) return { ok: true, reservationId: r.reservationId, mode: this.mode.id };
      return { ok: false, deniedCode: r.code ?? "LEDGER_RESERVE_DENIED", deniedReason: r.reason, continuation: r.continuation, nextEligibleAt: r.nextEligibleAt ?? null, retryAfterMs: r.nextEligibleAt ? Math.max(0, Date.parse(r.nextEligibleAt) - now) : null, mode: this.mode.id };
    } catch (e: any) { return { ok: false, deniedCode: e?.code === "LEDGER_UNAVAILABLE" ? "LEDGER_UNAVAILABLE" : "LEDGER_ERROR", deniedReason: `paid route blocked: ${String(e?.message ?? e).slice(0, 160)}`, continuation: "restore ledger storage (disk/permissions) or use a verified free route; no automatic retry", mode: this.mode.id }; }
  }
  approveSend(reservationId: string): { ok: boolean; reason?: string } {
    if (reservationId.startsWith("free_") || reservationId.startsWith("observe_")) return { ok: true };
    try { const r = this.ledger.approveSend(reservationId, { now: this.now() }); return { ok: r.ok, reason: r.reason }; } catch (e: any) { return { ok: false, reason: String(e?.message ?? e).slice(0, 160) }; }
  }
  reconcile(reservationId: string, actualUsd: number | null, opts: { costKnown?: boolean; billingSource?: string } = {}): { ok: boolean; error?: string } {
    if (reservationId.startsWith("free_") || reservationId.startsWith("observe_")) return { ok: true };
    try { const known = opts.costKnown === true && typeof actualUsd === "number" && Number.isFinite(actualUsd) && actualUsd >= 0; const charged = known ? Math.ceil(actualUsd! * NANO_USD_PER_USD) : null; const r = this.ledger.settle(reservationId, { chargedNanoUsd: charged, billingSource: known ? (opts.billingSource ?? "provider_usage") : "unknown", now: this.now() }); return { ok: r.ok, error: r.ok ? undefined : r.reason }; } catch (e: any) { return { ok: false, error: String(e?.message ?? e).slice(0, 180) }; }
  }
  release(reservationId: string): boolean | void {
    if (reservationId.startsWith("free_") || reservationId.startsWith("observe_")) return true;
    try { const r = this.ledger.release(reservationId, { now: this.now(), reason: "gateway attempt failed/aborted" }); return r.released === true; } catch { return false; }
  }
}
/** Split a request's pre-dispatch upper bound into input, max-output and fixed-fee parts (integer nano-USD, rounded up). */
export interface RequestUpperBoundParts { inputNanoUsd: number; maxOutputNanoUsd: number; fixedFeeNanoUsd: number; totalNanoUsd: number; }
export function computeRequestUpperBoundNanoUsd(input: {
  inputTokens: number; maxOutputTokens: number; inputPerMillionUsd: number | null; outputPerMillionUsd: number | null; fixedFeeUsd?: number | null;
}): RequestUpperBoundParts | null {
  const it = Math.ceil(Number(input.inputTokens)); const ot = Math.ceil(Number(input.maxOutputTokens));
  const ip = input.inputPerMillionUsd; const op = input.outputPerMillionUsd; const fixedUsd = input.fixedFeeUsd ?? 0;
  if (!Number.isFinite(it) || it < 0 || !Number.isFinite(ot) || ot < 0) return null;
  if (typeof ip !== "number" || !Number.isFinite(ip) || ip < 0 || typeof op !== "number" || !Number.isFinite(op) || op < 0) return null;
  if (typeof fixedUsd !== "number" || !Number.isFinite(fixedUsd) || fixedUsd < 0) return null;
  const inputNanoUsd = Math.ceil(it * ip * 1000); const maxOutputNanoUsd = Math.ceil(ot * op * 1000); const fixedFeeNanoUsd = Math.ceil(fixedUsd * NANO_USD_PER_USD);
  return { inputNanoUsd, maxOutputNanoUsd, fixedFeeNanoUsd, totalNanoUsd: inputNanoUsd + maxOutputNanoUsd + fixedFeeNanoUsd };
}