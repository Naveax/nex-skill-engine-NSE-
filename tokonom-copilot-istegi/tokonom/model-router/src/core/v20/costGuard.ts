/**
 * V20 WP857-WP858: hard monthly/daily/per-task/per-agent budget guard with atomic reservations
 * and unknown-price blocking. Complements (does not replace) existing RouterStore reservations and
 * the V19 gateway cost ledger: this is a synchronous policy preflight/reconciliation layer that the
 * gateway can call before paid attempts; actual ledger/usage accounting remains in existing layers.
 * All USD amounts are list-price proxies; actual billing is NEVER inferred here.
 */

export interface BudgetPolicy {
  monthlyLimitUsd: number;
  dailyLimitUsd?: number | null;
  perTaskLimitUsd?: number | null;
  perAgentLimitUsd?: number | null;
  emergencyReserveUsd?: number | null;
  currency?: "USD";
  /** Optional operational labels only; no secret values. */
  policyId?: string;
}

export interface SpendRecord { at: number; usd: number; taskId: string | null; agentId: string | null; reservationId: string; purpose: string | null }
export interface BudgetReservationInput { estimatedMaxUsd: number | null | undefined; priceKnown: boolean; taskId?: string | null; agentId?: string | null; purpose?: string | null }
export interface BudgetReservationDecision { ok: boolean; reservationId?: string; deniedReason?: string; estimatedMaxUsd?: number; remaining?: { monthlyRemainingUsd: number; dailyRemainingUsd: number | null; taskRemainingUsd: number | null; agentRemainingUsd: number | null } }
export interface BudgetSnapshot {
  policyId: string; monthlyLimitUsd: number; dailyLimitUsd: number | null; perTaskLimitUsd: number | null; perAgentLimitUsd: number | null; emergencyReserveUsd: number;
  monthlySpentUsd: number; dailySpentUsd: number; activeReservedUsd: number; activeReservations: number; monthlyRemainingUsd: number; dailyRemainingUsd: number | null;
  totalSpendRecords: number; currency: "USD"; pricingBasis: "catalog-list-price-proxy"; actualBilling: "NOT_MEASURED";
}
export interface BudgetEvent { at: number; action: "reserve_allowed" | "reserve_denied" | "reconcile" | "release"; reservationId: string | null; detail: string; estimatedMaxUsd?: number; actualUsd?: number }

const EPS = 1e-12;
function finiteNonNeg(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v) && v >= 0; }
function utcDay(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
function utcMonth(ms: number): string { return new Date(ms).toISOString().slice(0, 7); }

interface InternalReservation { id: string; estimatedMaxUsd: number; taskId: string | null; agentId: string | null; purpose: string | null; at: number; expiresAt: number }

export class BudgetGuard {
  readonly policy: BudgetPolicy; readonly now: () => number; readonly defaultTtlMs: number;
  private reservations = new Map<string, InternalReservation>();
  private spend: SpendRecord[] = [];
  private events: BudgetEvent[] = [];
  private seq = 0;

  constructor(policy: BudgetPolicy, opts: { now?: () => number; ttlMs?: number } = {}) {
    if (!policy || !finiteNonNeg(policy.monthlyLimitUsd)) throw new Error("monthlyLimitUsd must be a finite non-negative USD number");
    for (const [k, v] of [["dailyLimitUsd", policy.dailyLimitUsd], ["perTaskLimitUsd", policy.perTaskLimitUsd], ["perAgentLimitUsd", policy.perAgentLimitUsd], ["emergencyReserveUsd", policy.emergencyReserveUsd]] as const) {
      if (v !== undefined && v !== null && !finiteNonNeg(v)) throw new Error(`${k} must be a finite non-negative USD number or null`);
    }
    if ((policy.emergencyReserveUsd ?? 0) > policy.monthlyLimitUsd) throw new Error("emergencyReserveUsd cannot exceed monthlyLimitUsd");
    this.policy = { ...policy, currency: "USD" }; this.now = opts.now ?? Date.now; this.defaultTtlMs = Math.max(1000, opts.ttlMs ?? 5 * 60 * 1000);
  }

  private purgeExpired(nowMs: number): void { for (const [id, r] of this.reservations) if (r.expiresAt <= nowMs) this.reservations.delete(id); }
  private activeReserved(total: (r: InternalReservation) => boolean = () => true): number { let s = 0; for (const r of this.reservations.values()) if (total(r)) s += r.estimatedMaxUsd; return Number(s.toFixed(10)); }
  private spentIn(nowMs: number, filter: (s: SpendRecord) => boolean): number {
    const day = utcDay(nowMs); const month = utcMonth(nowMs);
    let s = 0; for (const rec of this.spend) { const at = rec.at; if (utcMonth(at) !== month) continue; if (!filter(rec)) continue; s += rec.usd; void day; }
    return Number(s.toFixed(10));
  }
  private dailySpent(nowMs: number, filter: (s: SpendRecord) => boolean = () => true): number {
    const day = utcDay(nowMs); let s = 0; for (const rec of this.spend) if (utcDay(rec.at) === day && filter(rec)) s += rec.usd; return Number(s.toFixed(10));
  }
  private monthlySpent(nowMs: number, filter: (s: SpendRecord) => boolean = () => true): number {
    const month = utcMonth(nowMs); let s = 0; for (const rec of this.spend) if (utcMonth(rec.at) === month && filter(rec)) s += rec.usd; return Number(s.toFixed(10));
  }
  private remaining(nowMs: number, taskId: string | null, agentId: string | null) {
    const reserve = this.policy.emergencyReserveUsd ?? 0;
    const monthlyUsed = this.monthlySpent(nowMs) + this.activeReserved(); const monthlyRemaining = Math.max(0, Number((this.policy.monthlyLimitUsd - reserve - monthlyUsed).toFixed(10)));
    const dailyLimit = this.policy.dailyLimitUsd ?? null; const dailyUsed = this.dailySpent(nowMs) + this.activeReserved(); const dailyRemaining = dailyLimit === null ? null : Math.max(0, Number((dailyLimit - dailyUsed).toFixed(10)));
    const taskLimit = this.policy.perTaskLimitUsd ?? null; const taskUsed = taskId ? this.monthlySpent(nowMs, (s) => s.taskId === taskId) + this.activeReserved((r) => r.taskId === taskId) : 0; const taskRemaining = taskLimit === null ? null : (taskId ? Math.max(0, Number((taskLimit - taskUsed).toFixed(10))) : taskLimit);
    const agentLimit = this.policy.perAgentLimitUsd ?? null; const agentUsed = agentId ? this.monthlySpent(nowMs, (s) => s.agentId === agentId) + this.activeReserved((r) => r.agentId === agentId) : 0; const agentRemaining = agentLimit === null ? null : (agentId ? Math.max(0, Number((agentLimit - agentUsed).toFixed(10))) : agentLimit);
    return { monthlyRemainingUsd: monthlyRemaining, dailyRemainingUsd: dailyRemaining, taskRemainingUsd: taskRemaining, agentRemainingUsd: agentRemaining };
  }

  /** Synchronous atomic reservation check+insert (single JS turn, no await between check and insert). */
  reserve(input: BudgetReservationInput): BudgetReservationDecision {
    const nowMs = this.now(); this.purgeExpired(nowMs);
    const taskId = input.taskId ?? null; const agentId = input.agentId ?? null;
    if (!input.priceKnown || input.estimatedMaxUsd === null || input.estimatedMaxUsd === undefined || !finiteNonNeg(input.estimatedMaxUsd)) {
      const reason = "unknown_price_blocked: paid execution with unknown price is denied by default";
      this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason });
      return { ok: false, deniedReason: reason, remaining: this.remaining(nowMs, taskId, agentId) };
    }
    const estimated = Number(input.estimatedMaxUsd.toFixed(10));
    const rem = this.remaining(nowMs, taskId, agentId);
    if (estimated > 0) {
      if (this.policy.monthlyLimitUsd <= 0) { const reason = "monthly_budget_zero_or_exhausted"; this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason }); return { ok: false, deniedReason: reason, remaining: rem }; }
      if (estimated > rem.monthlyRemainingUsd + EPS) { const reason = `monthly_budget_exceeded: need ${estimated} remaining ${rem.monthlyRemainingUsd}`; this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason }); return { ok: false, deniedReason: reason, remaining: rem }; }
      if (rem.dailyRemainingUsd !== null && estimated > rem.dailyRemainingUsd + EPS) { const reason = `daily_budget_exceeded: need ${estimated} remaining ${rem.dailyRemainingUsd}`; this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason }); return { ok: false, deniedReason: reason, remaining: rem }; }
      if (rem.taskRemainingUsd !== null && taskId && estimated > rem.taskRemainingUsd + EPS) { const reason = `per_task_budget_exceeded: need ${estimated} remaining ${rem.taskRemainingUsd}`; this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason }); return { ok: false, deniedReason: reason, remaining: rem }; }
      if (rem.agentRemainingUsd !== null && agentId && estimated > rem.agentRemainingUsd + EPS) { const reason = `per_agent_budget_exceeded: need ${estimated} remaining ${rem.agentRemainingUsd}`; this.events.push({ at: nowMs, action: "reserve_denied", reservationId: null, detail: reason }); return { ok: false, deniedReason: reason, remaining: rem }; }
    }
    const id = `bgr_${nowMs.toString(36)}_${++this.seq}`;
    this.reservations.set(id, { id, estimatedMaxUsd: estimated, taskId, agentId, purpose: input.purpose ?? null, at: nowMs, expiresAt: nowMs + this.defaultTtlMs });
    this.events.push({ at: nowMs, action: "reserve_allowed", reservationId: id, detail: `reserved $${estimated}`, estimatedMaxUsd: estimated });
    return { ok: true, reservationId: id, estimatedMaxUsd: estimated, remaining: this.remaining(nowMs, taskId, agentId) };
  }

  reconcile(reservationId: string, actualUsd: number): { ok: boolean; actualUsd?: number; error?: string } {
    const r = this.reservations.get(reservationId); if (!r) return { ok: false, error: "reservation_not_found" };
    if (!finiteNonNeg(actualUsd)) return { ok: false, error: "actual_cost_must_be_finite_non_negative" };
    this.reservations.delete(reservationId);
    const nowMs = this.now();
    this.spend.push({ at: nowMs, usd: Number(actualUsd.toFixed(10)), taskId: r.taskId, agentId: r.agentId, reservationId, purpose: r.purpose });
    this.events.push({ at: nowMs, action: "reconcile", reservationId, detail: `actual $${actualUsd} vs reserved $${r.estimatedMaxUsd}`, estimatedMaxUsd: r.estimatedMaxUsd, actualUsd });
    return { ok: true, actualUsd };
  }

  release(reservationId: string): boolean {
    const r = this.reservations.get(reservationId); if (!r) return false;
    this.reservations.delete(reservationId);
    this.events.push({ at: this.now(), action: "release", reservationId, detail: "reservation released without spend", estimatedMaxUsd: r.estimatedMaxUsd });
    return true;
  }

  snapshot(): BudgetSnapshot {
    const nowMs = this.now(); this.purgeExpired(nowMs);
    const rem = this.remaining(nowMs, null, null);
    return {
      policyId: this.policy.policyId ?? "default", monthlyLimitUsd: this.policy.monthlyLimitUsd, dailyLimitUsd: this.policy.dailyLimitUsd ?? null,
      perTaskLimitUsd: this.policy.perTaskLimitUsd ?? null, perAgentLimitUsd: this.policy.perAgentLimitUsd ?? null, emergencyReserveUsd: this.policy.emergencyReserveUsd ?? 0,
      monthlySpentUsd: this.monthlySpent(nowMs), dailySpentUsd: this.dailySpent(nowMs), activeReservedUsd: this.activeReserved(), activeReservations: this.reservations.size,
      monthlyRemainingUsd: rem.monthlyRemainingUsd, dailyRemainingUsd: rem.dailyRemainingUsd, totalSpendRecords: this.spend.length, currency: "USD",
      pricingBasis: "catalog-list-price-proxy", actualBilling: "NOT_MEASURED",
    };
  }
  auditLog(): BudgetEvent[] { return this.events.map((e) => ({ ...e })); }
  spendRecords(): SpendRecord[] { return this.spend.map((s) => ({ ...s })); }

  /** V21 WP897: crash-recovery snapshot of in-memory policy state (reservations + reconciled spend). */
  exportState(): { schema: "v20.budgetGuardState.v1"; exportedAt: number; policyId: string; seq: number; reservations: InternalReservation[]; spend: SpendRecord[]; events: BudgetEvent[] } {
    return { schema: "v20.budgetGuardState.v1", exportedAt: this.now(), policyId: this.policy.policyId ?? "default", seq: this.seq, reservations: Array.from(this.reservations.values()).map((r) => ({ ...r })), spend: this.spend.map((s) => ({ ...s })), events: this.events.map((e) => ({ ...e })) };
  }
  importState(state: any): { ok: boolean; error?: string } {
    if (!state || state.schema !== "v20.budgetGuardState.v1" || !Array.isArray(state.reservations) || !Array.isArray(state.spend) || !Array.isArray(state.events)) return { ok: false, error: "invalid_budget_guard_state_schema" };
    const reservations = new Map<string, InternalReservation>();
    for (const r of state.reservations) {
      if (!r || typeof r.id !== "string" || !finiteNonNeg(r.estimatedMaxUsd) || !finiteNonNeg(r.at) || !finiteNonNeg(r.expiresAt)) return { ok: false, error: "invalid_reservation_in_state" };
      reservations.set(r.id, { id: r.id, estimatedMaxUsd: r.estimatedMaxUsd, taskId: typeof r.taskId === "string" ? r.taskId : null, agentId: typeof r.agentId === "string" ? r.agentId : null, purpose: typeof r.purpose === "string" ? r.purpose : null, at: r.at, expiresAt: r.expiresAt });
    }
    const spend: SpendRecord[] = [];
    for (const s of state.spend) {
      if (!s || !finiteNonNeg(s.usd) || !finiteNonNeg(s.at) || typeof s.reservationId !== "string") return { ok: false, error: "invalid_spend_in_state" };
      spend.push({ at: s.at, usd: s.usd, taskId: typeof s.taskId === "string" ? s.taskId : null, agentId: typeof s.agentId === "string" ? s.agentId : null, reservationId: s.reservationId, purpose: typeof s.purpose === "string" ? s.purpose : null });
    }
    this.reservations = reservations; this.spend = spend; this.events = state.events.filter((e: any) => e && typeof e.action === "string").map((e: any) => ({ ...e })); this.seq = Number.isInteger(state.seq) && state.seq >= 0 ? state.seq : this.seq;
    return { ok: true };
  }
}
