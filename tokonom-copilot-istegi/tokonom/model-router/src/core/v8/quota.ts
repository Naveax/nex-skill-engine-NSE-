/**
 * TV8-R-1225: shared Go usage authority with injected read-only adapter (no live API/secrets),
 * single authoritative counter, 60s TTL, concurrent request coalescing, temporary reservations,
 * shared quota across Go models; authorized alternative needs task adequacy + privacy; NEX gets
 * only status/reason. Also direct DeepSeek timing/cache-loss break-even using offline sample
 * tariffs only (never Go/other providers) with mandatory price recheck before starting a job.
 */
import { goUsage, deferUntil, type GoUsageBody, type GoUsageResult } from "./policy.ts";

export interface UsageReadAdapter {
  read(): Promise<GoUsageBody | null> | GoUsageBody | null;
}

export class AuthoritativeQuotaCounter {
  private readonly reservations = new Map<string, { units: number; status: "held" | "committed" | "released"; group: string; modelId: string | null }>();
  private committedUnits = 0;

  reserve(id: string, units: number, opts: { group: string; modelId?: string | null }): { ok: boolean; code: string } {
    if (!id || !Number.isFinite(units) || units <= 0) return { ok: false, code: "INVALID_RESERVATION" };
    const existing = this.reservations.get(id);
    if (existing) return { ok: existing.status === "held", code: existing.status === "held" ? "ALREADY_HELD_SAME_COUNTER" : `ALREADY_${existing.status.toUpperCase()}` };
    this.reservations.set(id, { units, status: "held", group: opts.group, modelId: opts.modelId ?? null });
    return { ok: true, code: "RESERVED_SHARED_COUNTER" };
  }

  commit(id: string): { ok: boolean; code: string; units: number } {
    const e = this.reservations.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", units: 0 };
    if (e.status === "committed") return { ok: true, code: "ALREADY_COMMITTED", units: e.units };
    if (e.status !== "held") return { ok: false, code: `CANNOT_COMMIT_${e.status.toUpperCase()}`, units: 0 };
    e.status = "committed";
    this.committedUnits += e.units;
    return { ok: true, code: "COMMITTED", units: e.units };
  }

  release(id: string): { ok: boolean; code: string; units: number } {
    const e = this.reservations.get(id);
    if (!e) return { ok: false, code: "NOT_RESERVED", units: 0 };
    if (e.status === "committed") return { ok: false, code: "ALREADY_COMMITTED", units: 0 };
    if (e.status === "released") return { ok: true, code: "ALREADY_RELEASED", units: 0 };
    e.status = "released";
    return { ok: true, code: "RELEASED", units: e.units };
  }

  snapshot(): { groups: string[]; held: number; committedUnits: number; entries: number } {
    const groups = new Set<string>();
    let held = 0;
    for (const e of this.reservations.values()) {
      groups.add(e.group);
      if (e.status === "held") held += e.units;
    }
    return { groups: Array.from(groups), held, committedUnits: this.committedUnits, entries: this.reservations.size };
  }
}

export interface GoUsageAuthorityOptions {
  adapter: UsageReadAdapter;
  ttlMs?: number;
  now?: () => number;
  quotaGroup?: string;
  counter?: AuthoritativeQuotaCounter;
}

export interface GoUsageSnapshot {
  schema: "tv8.goUsageSnapshot.v1";
  state: GoUsageResult["state"];
  maxUse: number | null;
  recheckAt: number | null;
  sampledAt: number | null;
  ageMs: number | null;
  ttlMs: number;
  fromCache: boolean;
  adapterCalls: number;
  coalescedRequests: number;
  failed: boolean;
  quotaGroup: string;
  counter: ReturnType<AuthoritativeQuotaCounter["snapshot"]>;
}

/**
 * One authoritative Go usage authority for all Go models: one adapter read, TTL bounded (<=60s),
 * concurrent calls coalesce onto a single in-flight read, reservations live in one shared counter.
 */
export class GoUsageAuthority {
  private readonly adapter: UsageReadAdapter;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly quotaGroup: string;
  readonly counter: AuthoritativeQuotaCounter;
  private cached: { body: GoUsageBody | null; sampled: number; failed: boolean } | null = null;
  private inflight: Promise<GoUsageSnapshot> | null = null;
  private adapterCalls = 0;
  private coalesced = 0;

  constructor(opts: GoUsageAuthorityOptions) {
    this.adapter = opts.adapter;
    this.ttlMs = Math.max(1, Math.min(60000, Math.floor(opts.ttlMs ?? 60000)));
    this.now = opts.now ?? Date.now;
    this.quotaGroup = opts.quotaGroup ?? "opencode-go-shared";
    this.counter = opts.counter ?? new AuthoritativeQuotaCounter();
  }

  private evaluate(body: GoUsageBody | null, sampled: number, failed: boolean, now: number, fromCache: boolean): GoUsageSnapshot {
    const r: GoUsageResult = failed || !body ? { state: "unknown", recheckAt: null } : goUsage(body, sampled, now);
    return {
      schema: "tv8.goUsageSnapshot.v1", state: r.state, maxUse: r.maxUse ?? null, recheckAt: r.recheckAt ?? null,
      sampledAt: sampled, ageMs: now - sampled, ttlMs: this.ttlMs, fromCache, adapterCalls: this.adapterCalls,
      coalescedRequests: this.coalesced, failed, quotaGroup: this.quotaGroup, counter: this.counter.snapshot(),
    };
  }

  async sample(opts: { force?: boolean } = {}): Promise<GoUsageSnapshot> {
    const now = this.now();
    if (!opts.force && this.cached && now >= this.cached.sampled && now - this.cached.sampled <= this.ttlMs) {
      if (this.cached.failed) return this.evaluate(null, this.cached.sampled, true, now, true);
      const evaluated = this.cached.body ? goUsage(this.cached.body, this.cached.sampled, now) : { state: "unknown" as const, recheckAt: null };
      if (evaluated.state !== "unknown") return this.evaluate(this.cached.body, this.cached.sampled, false, now, true);
    }
    if (this.inflight) {
      this.coalesced += 1;
      return this.inflight;
    }
    this.adapterCalls += 1;
    const sampled = now;
    this.inflight = (async (): Promise<GoUsageSnapshot> => {
      let body: GoUsageBody | null = null;
      let failed = false;
      try { body = await this.adapter.read(); if (!body || typeof body !== "object") failed = true; } catch { failed = true; }
      const endNow = this.now();
      this.cached = { body: failed ? null : body, sampled: failed ? endNow : sampled, failed };
      return this.evaluate(failed ? null : body, failed ? endNow : sampled, failed, endNow, false);
    })();
    try { return await this.inflight; } finally { this.inflight = null; }
  }

  /** Only observed state may reserve; blocked/unknown never grant capacity. */
  async reserve(id: string, units: number, modelId: string): Promise<{ ok: boolean; code: string; snapshot: GoUsageSnapshot; reservationId: string | null }> {
    const snap = await this.sample();
    if (snap.state !== "observed") return { ok: false, code: snap.state === "blocked" ? "GO_QUOTA_BLOCKED" : "GO_QUOTA_UNKNOWN", snapshot: snap, reservationId: null };
    const r = this.counter.reserve(id, units, { group: this.quotaGroup, modelId });
    return { ok: r.ok, code: r.code, snapshot: snap, reservationId: r.ok ? id : null };
  }

  commit(id: string): { ok: boolean; code: string; units: number } { return this.counter.commit(id); }
  release(id: string): { ok: boolean; code: string; units: number } { return this.counter.release(id); }
}

export interface QuotaAlternative {
  id: string;
  provider: string;
  model: string;
  eligible: boolean;
  taskAdequate: boolean;
  privacyAllowed: boolean;
  requiresPaid: boolean;
}

export interface AlternativeDecision {
  action: "advance_to_authorized_alternative" | "wait";
  chosen: QuotaAlternative | null;
  rejected: Array<{ id: string; reason: string }>;
  autoPaidAllowed: false;
}

/** Pick a verified authorized alternative only when task adequacy and privacy are both locally true. */
export function chooseAuthorizedAlternative(status: GoUsageSnapshot, alternatives: readonly QuotaAlternative[], opts: { paidAuthorized?: boolean } = {}): AlternativeDecision {
  const rejected: Array<{ id: string; reason: string }> = [];
  let chosen: QuotaAlternative | null = null;
  for (const a of alternatives ?? []) {
    if (!a || typeof a.id !== "string") continue;
    if (a.eligible !== true) { rejected.push({ id: a.id, reason: "not_eligible" }); continue; }
    if (a.taskAdequate !== true) { rejected.push({ id: a.id, reason: "task_not_adequate" }); continue; }
    if (a.privacyAllowed !== true) { rejected.push({ id: a.id, reason: "privacy_not_allowed" }); continue; }
    if (a.requiresPaid === true && opts.paidAuthorized !== true) { rejected.push({ id: a.id, reason: "paid_not_authorized" }); continue; }
    if (!chosen) chosen = a;
  }
  if (status.state === "observed" && !chosen) return { action: "wait", chosen: null, rejected, autoPaidAllowed: false };
  if (!chosen) return { action: "wait", chosen: null, rejected, autoPaidAllowed: false };
  return { action: "advance_to_authorized_alternative", chosen, rejected, autoPaidAllowed: false };
}

/** NEX receives only status/reason; no secrets, prompts, provider payloads or raw content. */
export function nexQuotaNotice(status: GoUsageSnapshot, decision?: AlternativeDecision): {
  meter: "observed" | "blocked" | "unknown"; maxUse: number | null; recheckAt: number | null;
  alternativeId: string | null; action: string; reason: string; extraCalls: 0; rawContent: false;
} {
  return {
    meter: status.state, maxUse: status.maxUse, recheckAt: status.recheckAt,
    alternativeId: decision?.chosen?.id ?? null, action: decision?.action ?? (status.state === "observed" ? "continue_on_verified_quota" : "wait"),
    reason: status.failed ? "usage_adapter_failed_unknown" : status.state === "blocked" ? "quota_blocked_known_reset" : status.state === "unknown" ? "quota_unknown_no_auto_pay" : decision?.chosen ? "authorized_alternative_selected" : "quota_observed",
    extraCalls: 0, rawContent: false,
  };
}

// ---- Direct DeepSeek offline sample tariff (03_KAYNAKLAR.md offline example; direct-provider only) ----
export interface DirectTariff { cacheHitPerMillion: number; cacheMissPerMillion: number; outputPerMillion: number; }
export const DIRECT_DEEPSEEK_SAMPLE_PRICES: Readonly<{ currency: string; unit: string; peak: DirectTariff; offPeak: DirectTariff; note: string }> = Object.freeze({
  currency: "USD", unit: "per 1M tokens",
  peak: { cacheHitPerMillion: 0.006, cacheMissPerMillion: 0.30, outputPerMillion: 1.20 },
  offPeak: { cacheHitPerMillion: 0.003, cacheMissPerMillion: 0.15, outputPerMillion: 0.60 },
  note: "Offline direct DeepSeek sample only; never use for Go or other providers. Recheck tariff/holiday/price before starting work.",
});

export interface PriceSnapshot {
  provider: string;
  version: string;
  verified: boolean;
  fetchedAt: number;
  ttlMs: number;
  peakTariff: DirectTariff | null;
  offPeakTariff: DirectTariff | null;
}

export function isUtcPeak(now: number): boolean {
  const d = new Date(now);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

function tariffCost(work: { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number }, tariff: DirectTariff): number | null {
  const vals = [work.cacheHitTokens, work.cacheMissTokens, work.outputTokens, tariff.cacheHitPerMillion, tariff.cacheMissPerMillion, tariff.outputPerMillion];
  if (!vals.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) return null;
  return (work.cacheHitTokens * tariff.cacheHitPerMillion + work.cacheMissTokens * tariff.cacheMissPerMillion + work.outputTokens * tariff.outputPerMillion) / 1_000_000;
}

export interface DirectTimingDecision {
  schema: "tv8.directTimingDecision.v1";
  action: "start_now" | "defer";
  deferUntil: number | null;
  costNowUsd: number | null;
  costLaterUsd: number | null;
  cacheLossCostUsd: number | null;
  deferralFavorable: boolean;
  reason: string;
  autoDefer: boolean;
  priceEvidence: "offline_sample_verified_snapshot" | "unknown";
  recheckRequiredBeforeStart: true;
}

/**
 * Direct DeepSeek break-even across a peak->off-peak UTC hour boundary including expected cache
 * loss/rehydration cost. Uncertain holiday/tariff/price/deadline => no automatic delay.
 */
export function evaluateDirectDeepSeekTiming(input: {
  now: number;
  provider: string;
  flexible: boolean;
  tariffVerified: boolean;
  chinaHoliday: boolean | null;
  duration: number;
  deadline: number;
  maxWait: number;
  priceSnapshot: PriceSnapshot | null;
  work: { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number };
  cacheLossProbability: number;
  rehydrateTokens?: number;
}): DirectTimingDecision {
  const base: DirectTimingDecision = {
    schema: "tv8.directTimingDecision.v1", action: "start_now", deferUntil: null, costNowUsd: null, costLaterUsd: null, cacheLossCostUsd: null,
    deferralFavorable: false, reason: "tariff_or_price_uncertain_no_auto_defer", autoDefer: false, priceEvidence: "unknown", recheckRequiredBeforeStart: true,
  };
  if (input.provider !== "deepseek-direct" || input.tariffVerified !== true || input.chinaHoliday !== false) return { ...base, reason: input.provider !== "deepseek-direct" ? "not_direct_deepseek" : input.chinaHoliday !== false ? "holiday_unknown_no_auto_defer" : "tariff_unverified" };
  const snap = input.priceSnapshot;
  if (!snap || snap.verified !== true || snap.provider !== "deepseek-direct" || !snap.peakTariff || !snap.offPeakTariff || !Number.isFinite(snap.fetchedAt) || snap.fetchedAt > input.now || input.now - snap.fetchedAt > snap.ttlMs) return base;
  const peak = isUtcPeak(input.now);
  const currentTariff = peak ? snap.peakTariff : snap.offPeakTariff;
  const laterTariff = peak ? snap.offPeakTariff : snap.peakTariff;
  const costNow = tariffCost(input.work, currentTariff);
  const baseLater = tariffCost(input.work, laterTariff);
  if (costNow === null || baseLater === null) return base;
  const prob = Number.isFinite(input.cacheLossProbability) && input.cacheLossProbability >= 0 && input.cacheLossProbability <= 1 ? input.cacheLossProbability : null;
  const rehydrate = input.rehydrateTokens ?? input.work.cacheHitTokens;
  if (prob === null || !Number.isFinite(rehydrate) || rehydrate < 0) return { ...base, costNowUsd: costNow };
  const cacheLoss = prob * (rehydrate * (laterTariff.cacheMissPerMillion - laterTariff.cacheHitPerMillion)) / 1_000_000;
  const costLater = baseLater + cacheLoss;
  if (!peak) return { ...base, costNowUsd: costNow, costLaterUsd: costLater, cacheLossCostUsd: cacheLoss, reason: "already_off_peak_start_now", priceEvidence: "offline_sample_verified_snapshot" };
  const boundary = deferUntil({
    now: input.now, provider: "deepseek-direct", flexible: input.flexible, tariffVerified: input.tariffVerified, chinaHoliday: input.chinaHoliday,
    deadline: input.deadline, duration: input.duration, maxWait: input.maxWait, costNow, costLater,
  });
  const favorable = costLater < costNow && boundary !== null;
  return {
    schema: "tv8.directTimingDecision.v1", action: favorable ? "defer" : "start_now", deferUntil: favorable ? boundary : null,
    costNowUsd: costNow, costLaterUsd: costLater, cacheLossCostUsd: cacheLoss, deferralFavorable: favorable,
    reason: !input.flexible ? "not_flexible_start_now" : favorable ? "offpeak_plus_cache_loss_cheaper" : costLater >= costNow ? "cache_loss_outweighs_offpeak_saving_or_timing_rejected" : "timing_constraints_reject_defer",
    autoDefer: false, priceEvidence: "offline_sample_verified_snapshot", recheckRequiredBeforeStart: true,
  };
}

/** Mandatory fresh price/tariff recheck immediately before starting a transaction; no stale snapshot use. */
export async function recheckPriceBeforeStart(input: {
  readSnapshot: () => Promise<PriceSnapshot | null> | PriceSnapshot | null;
  expectedVersion: string;
  now: () => number;
  requireProvider?: string;
}): Promise<{ ok: boolean; code: string; startAllowed: boolean; snapshot: PriceSnapshot | null; ageMs: number | null }> {
  let fresh: PriceSnapshot | null = null;
  try { fresh = await input.readSnapshot(); } catch { return { ok: false, code: "PRICE_RECHECK_ADAPTER_ERROR", startAllowed: false, snapshot: null, ageMs: null }; }
  const now = input.now();
  if (!fresh || fresh.verified !== true) return { ok: false, code: "PRICE_RECHECK_UNVERIFIED", startAllowed: false, snapshot: fresh, ageMs: null };
  if (input.requireProvider && fresh.provider !== input.requireProvider) return { ok: false, code: "PRICE_RECHECK_PROVIDER_CHANGED", startAllowed: false, snapshot: fresh, ageMs: now - fresh.fetchedAt };
  if (fresh.version !== input.expectedVersion) return { ok: false, code: "PRICE_VERSION_CHANGED", startAllowed: false, snapshot: fresh, ageMs: now - fresh.fetchedAt };
  const age = now - fresh.fetchedAt;
  if (!Number.isFinite(age) || age < 0 || age > fresh.ttlMs) return { ok: false, code: "PRICE_SNAPSHOT_STALE", startAllowed: false, snapshot: fresh, ageMs: age };
  return { ok: true, code: "PRICE_RECHECKED", startAllowed: true, snapshot: fresh, ageMs: age };
}
