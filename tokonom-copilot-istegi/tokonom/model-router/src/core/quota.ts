import type { RouterStore } from "./store.ts";
import type { OpenCodeService, UsageLimits } from "./service.ts";
import type { ModelEntry, Pressure, QuotaSnapshot } from "./types.ts";
import type { RouterSettings } from "./settings.ts";
import { clamp, round } from "./util.ts";

export interface TokenUsageLike {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function snapshotFromLimits(limits: UsageLimits): QuotaSnapshot {
  const go = limits.go;
  if (!go) throw new Error("usage limits response has no Go meters");
  return {
    capturedAt: Date.now(),
    rolling: { percent: Number(go.rolling.percent), limited: !!go.rolling.limited, resetsAt: Number(go.rolling.resetsAt) },
    weekly: { percent: Number(go.weekly.percent), limited: !!go.weekly.limited, resetsAt: Number(go.weekly.resetsAt) },
    monthly: { percent: Number(go.monthly.percent), limited: !!go.monthly.limited, resetsAt: Number(go.monthly.resetsAt) },
    source: "live",
  };
}

export function pressureFrom(snapshot: QuotaSnapshot | null, settings: RouterSettings): Pressure {
  if (!snapshot) return "guarded";
  if (snapshot.source === "unavailable") return "guarded";
  const g = settings.thresholds.guarded;
  const c = settings.thresholds.critical;
  if (snapshot.rolling.limited || snapshot.weekly.limited || snapshot.monthly.limited) return "exhausted";
  if (snapshot.rolling.percent >= 99 || snapshot.weekly.percent >= 99 || snapshot.monthly.percent >= 99) return "exhausted";
  if (snapshot.rolling.percent >= c.rolling || snapshot.weekly.percent >= c.weekly || snapshot.monthly.percent >= c.monthly) return "critical";
  if (snapshot.rolling.percent >= g.rolling || snapshot.weekly.percent >= g.weekly || snapshot.monthly.percent >= g.monthly) return "guarded";
  return "normal";
}

/**
 * Estimated remaining Go allowance in USD-equivalent list-price terms.
 * OpenCode Go docs: monthly limit matches the subscription price ($10 on Go),
 * 5-hour (rolling) limit = 20% and weekly limit = 50% of the monthly allowance.
 */
export function remainingUsd(snapshot: QuotaSnapshot | null, settings: RouterSettings): number {
  if (!snapshot || snapshot.source === "unavailable") return 0;
  const plan = settings.planMonthlyUsd;
  const parts = [
    { cap: plan * 0.2, pct: snapshot.rolling.percent, limited: snapshot.rolling.limited },
    { cap: plan * 0.5, pct: snapshot.weekly.percent, limited: snapshot.weekly.limited },
    { cap: plan * 1.0, pct: snapshot.monthly.percent, limited: snapshot.monthly.limited },
  ];
  let min = Number.POSITIVE_INFINITY;
  for (const p of parts) {
    const rem = p.limited ? 0 : p.cap * (1 - clamp(p.pct, 0, 100) / 100);
    if (rem < min) min = rem;
  }
  return Math.max(0, round(min, 4));
}

export function usableUsd(store: RouterStore, snapshot: QuotaSnapshot | null, settings: RouterSettings): number {
  const rem = remainingUsd(snapshot, settings);
  const usable = rem * (1 - clamp(settings.reservePct, 0, 95) / 100) - store.activeReservationTotal();
  return Math.max(0, round(usable, 4));
}

/** Choose the applicable price tier for an estimated context size. */
export function costFor(entry: ModelEntry, usage: TokenUsageLike, contextTokens = 0): number {
  let tier = { input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite };
  for (const t of entry.tiers ?? []) {
    if (contextTokens > (t.fromContext ?? Number.POSITIVE_INFINITY)) tier = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite };
  }
  return (
    (usage.input ?? 0) * tier.input +
    (usage.output ?? 0) * tier.output +
    (usage.cacheRead ?? 0) * tier.cacheRead +
    (usage.cacheWrite ?? 0) * tier.cacheWrite
  ) / 1_000_000;
}

/**
 * Relative effective cost proxy used for scoring (not billing):
 * 15% fresh input, 10% output, 75% cache read, plus cache-write weighting.
 * This approximates an agentic cache-heavy workload and exposes the true cache economics.
 */
export function effectiveCostProxy(entry: ModelEntry): number {
  const tier = entry.tiers && entry.tiers.length ? entry.tiers[entry.tiers.length - 1] : null;
  void tier;
  return 0.15 * entry.input + 0.1 * entry.output + 0.75 * entry.cacheRead + 0.15 * entry.cacheWrite;
}

export function referenceEffectiveCost(): number {
  // DeepSeek V4.1 Flash list price ($0.15 / $0.60 / $0.003 / $0 cache write): proxy = 0.08475
  return 0.15 * 0.15 + 0.1 * 0.6 + 0.75 * 0.003 + 0.15 * 0;
}

export class QuotaManager {
  private cache: QuotaSnapshot | null = null;
  private cacheAt = 0;
  readonly ttlMs = 30_000;

  constructor(private readonly store: RouterStore, private readonly service: OpenCodeService | null) {}

  setService(service: OpenCodeService | null): void {
    (this as any).service = service;
  }

  /** Latest snapshot, live if possible, otherwise cached/DB, or unavailable. */
  async snapshot(opts: { refresh?: boolean } = {}): Promise<QuotaSnapshot> {
    const now = Date.now();
    if (!opts.refresh && this.cache && now - this.cacheAt < this.ttlMs) return this.cache;
    if (this.service) {
      try {
        const limits = await this.service.getUsageLimits();
        const snap = snapshotFromLimits(limits);
        this.cache = snap;
        this.cacheAt = now;
        try {
          this.store.insertQuotaSnapshot(snap);
        } catch {}
        return snap;
      } catch {
        /* fall through to cache */
      }
    }
    const last = this.store.lastQuotaSnapshot();
    if (last && now - last.capturedAt < 30 * 60_000) {
      this.cache = { ...last, source: "cache" };
      this.cacheAt = now;
      return this.cache;
    }
    const unavailable: QuotaSnapshot = {
      capturedAt: now,
      rolling: { percent: 0, limited: false, resetsAt: 0 },
      weekly: { percent: 0, limited: false, resetsAt: 0 },
      monthly: { percent: 0, limited: false, resetsAt: 0 },
      source: "unavailable",
    };
    this.cache = unavailable;
    this.cacheAt = now;
    return unavailable;
  }

  /** Test-only pressure simulation stored in settings (`quota_simulation`). */
  simulation(): Pressure | null {
    const v = this.store.getSetting<string | null>("quota_simulation", null);
    return v === "normal" || v === "guarded" || v === "critical" || v === "exhausted" ? v : null;
  }
  setSimulation(value: Pressure | null): void {
    if (value === null) this.store.deleteSetting("quota_simulation");
    else this.store.setSetting("quota_simulation", value);
  }

  async view(settings: RouterSettings, opts: { refresh?: boolean } = {}): Promise<{ snapshot: QuotaSnapshot; pressure: Pressure; effectivePressure: Pressure; remainingUsd: number; usableUsd: number; activeReservationsUsd: number; simulation: Pressure | null }> {
    const snapshot = await this.snapshot(opts);
    const pressure = pressureFrom(snapshot, settings);
    const simulation = this.simulation();
    const effectivePressure = simulation ?? pressure;
    return {
      snapshot,
      pressure,
      effectivePressure,
      remainingUsd: remainingUsd(snapshot, settings),
      usableUsd: usableUsd(this.store, snapshot, settings),
      activeReservationsUsd: this.store.activeReservationTotal(),
      simulation,
    };
  }
}

export function quotaSummaryText(v: { snapshot: QuotaSnapshot; effectivePressure: Pressure; remainingUsd: number; usableUsd: number; activeReservationsUsd: number; simulation?: Pressure | null }): string {
  const s = v.snapshot;
  const meters = `rolling ${s.rolling.percent}% (${Math.max(0, Math.round((s.rolling.resetsAt - Date.now()) / 60000))}m) | weekly ${s.weekly.percent}% | monthly ${s.monthly.percent}%`;
  return `${meters} | pressure=${v.effectivePressure}${v.simulation ? " (simulated)" : ""} | remaining≈$${v.remainingUsd.toFixed(2)} | usable≈$${v.usableUsd.toFixed(2)} | reserved≈$${v.activeReservationsUsd.toFixed(2)} | source=${s.source}`;
}
