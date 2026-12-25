import type { RouterStore } from "./store.ts";
import type { AdaptiveModePolicy, Pressure, QuotaSnapshot, TaskProfile, WorkMode, WorkModeOverride } from "./types.ts";
import type { RouterSettings } from "./settings.ts";
import { clamp } from "./util.ts";

export const WORK_MODES: WorkMode[] = ["NORMAL", "ECONOMY", "CRITICAL", "FREE"];

export interface AdaptiveModeState {
  mode: WorkMode;
  /** Timestamp when the current mode first became active (persisted, atomic). */
  since: number;
  /** Last actual mode transition timestamp (0 if never transitioned). */
  lastChangedAt: number;
  lastUpgradedAt?: number;
  lastDowngradedAt?: number;
  lastResetAt?: number;
  lastEvaluatedAt?: number;
  lastRollingPct?: number;
  lastWeeklyPct?: number;
  lastMonthlyPct?: number;
  lastRollingReset?: number;
  lastWeeklyReset?: number;
  lastMonthlyReset?: number;
  reason?: string;
}

export interface RenewalInfo {
  detected: boolean;
  meters: Array<"rolling" | "weekly" | "monthly">;
  reason: string;
}

export interface ModeResolution {
  mode: WorkMode;
  target: WorkMode;
  previous: WorkMode | null;
  changed: boolean;
  escalated: boolean;
  deescalated: boolean;
  hysteresisHeld: boolean;
  cooldownHeld: boolean;
  override: WorkModeOverride;
  resetDetected: boolean;
  limited: boolean;
  effectiveUsagePct: number;
  currentUsagePct: number;
  projectedUsagePct: number;
  burnRatePctPerMinute: number;
  reason: string;
}

export interface AdaptiveApplyResult {
  state: AdaptiveModeState;
  resolution: ModeResolution;
  previousMode: WorkMode | null;
  changed: boolean;
  initialized: boolean;
  resetDetected: boolean;
  burnRatePctPerMinute: number;
}

export function isWorkMode(v: unknown): v is WorkMode {
  return v === "NORMAL" || v === "ECONOMY" || v === "CRITICAL" || v === "FREE";
}

export function modeRank(mode: WorkMode): number {
  return mode === "NORMAL" ? 0 : mode === "ECONOMY" ? 1 : mode === "CRITICAL" ? 2 : 3;
}

export function moreRestrictiveMode(a: WorkMode, b: WorkMode): WorkMode {
  return modeRank(a) >= modeRank(b) ? a : b;
}

export function quotaUsagePct(snapshot: QuotaSnapshot): { rolling: number; weekly: number; monthly: number; max: number } {
  const rolling = clamp(Number(snapshot.rolling?.percent ?? 0), 0, 100);
  const weekly = clamp(Number(snapshot.weekly?.percent ?? 0), 0, 100);
  const monthly = clamp(Number(snapshot.monthly?.percent ?? 0), 0, 100);
  return { rolling, weekly, monthly, max: Math.max(rolling, weekly, monthly) };
}

export function isQuotaLimited(snapshot: QuotaSnapshot | null): boolean {
  if (!snapshot || snapshot.source === "unavailable") return false;
  return !!(snapshot.rolling?.limited || snapshot.weekly?.limited || snapshot.monthly?.limited);
}

/**
 * Detect an OpenCode Go renewal/reset from supported usage meter responses (no LLM call).
 * A renewal is indicated by an advanced resetsAt timestamp or a significant percent drop.
 */
export function renewalDetected(previous: Pick<AdaptiveModeState, "lastRollingPct" | "lastWeeklyPct" | "lastMonthlyPct" | "lastRollingReset" | "lastWeeklyReset" | "lastMonthlyReset"> | null | undefined, current: QuotaSnapshot): RenewalInfo {
  if (!previous || current.source === "unavailable") return { detected: false, meters: [], reason: "" };
  const meters: Array<"rolling" | "weekly" | "monthly"> = [];
  const checks: Array<{ m: "rolling" | "weekly" | "monthly"; prevPct?: number; prevReset?: number; nowPct: number; nowReset: number; cap: number }> = [
    { m: "rolling", prevPct: previous.lastRollingPct, prevReset: previous.lastRollingReset, nowPct: Number(current.rolling.percent), nowReset: Number(current.rolling.resetsAt), cap: 0.2 },
    { m: "weekly", prevPct: previous.lastWeeklyPct, prevReset: previous.lastWeeklyReset, nowPct: Number(current.weekly.percent), nowReset: Number(current.weekly.resetsAt), cap: 0.5 },
    { m: "monthly", prevPct: previous.lastMonthlyPct, prevReset: previous.lastMonthlyReset, nowPct: Number(current.monthly.percent), nowReset: Number(current.monthly.resetsAt), cap: 1.0 },
  ];
  for (const c of checks) {
    const resetAdvanced = !!c.prevReset && c.nowReset > c.prevReset + 1000;
    const pctDropped = c.prevPct !== undefined && Number(c.prevPct) - c.nowPct >= 5;
    if (resetAdvanced || pctDropped) meters.push(c.m);
  }
  return { detected: meters.length > 0, meters, reason: meters.length ? `quota renewal detected (${meters.join(", ")})` : "" };
}

/** Local rolling-meter burn rate in percent per minute from stored snapshots; resets restart the segment. */
export function estimateRollingBurnPctPerMinute(snapshots: QuotaSnapshot[], now = Date.now(), windowMs = 10 * 60_000): number {
  const live = snapshots.filter((s) => s.source !== "unavailable" && Number.isFinite(Number(s.capturedAt))).sort((a, b) => Number(a.capturedAt) - Number(b.capturedAt));
  if (live.length < 2) return 0;
  let segment: QuotaSnapshot[] = [];
  for (const s of live) {
    const prev = segment[segment.length - 1];
    if (prev) {
      const reset = Number(s.rolling.resetsAt) > Number(prev.rolling.resetsAt) + 1000 || Number(s.rolling.percent) < Number(prev.rolling.percent) - 5;
      if (reset) segment = [];
    }
    segment.push(s);
  }
  const recent = segment.filter((s) => now - Number(s.capturedAt) <= windowMs);
  const use = recent.length >= 2 ? recent : segment.slice(-2);
  if (use.length < 2) return 0;
  const first = use[0], last = use[use.length - 1];
  const elapsedMin = (Number(last.capturedAt) - Number(first.capturedAt)) / 60_000;
  if (elapsedMin <= 0.001) return 0;
  const delta = Number(last.rolling.percent) - Number(first.rolling.percent);
  return Math.max(0, delta / elapsedMin);
}

export function projectRollingUsagePct(snapshot: QuotaSnapshot, burnRatePctPerMinute: number, horizonMinutes: number, now = Date.now()): number {
  const current = clamp(Number(snapshot.rolling?.percent ?? 0), 0, 100);
  if (burnRatePctPerMinute <= 0 || horizonMinutes <= 0) return current;
  const resetAt = Number(snapshot.rolling?.resetsAt ?? 0);
  let minutes = horizonMinutes;
  if (resetAt > now) minutes = Math.min(minutes, Math.max(0, (resetAt - now) / 60_000));
  if (minutes <= 0) return current;
  return clamp(current + burnRatePctPerMinute * minutes, 0, 100);
}

export interface ResolveModeInput {
  previous: AdaptiveModeState | null;
  snapshot: QuotaSnapshot;
  policy: AdaptiveModePolicy;
  override?: WorkModeOverride;
  legacyModeFreeOnly?: boolean;
  pressure?: Pressure;
  now?: number;
  burnRatePctPerMinute?: number;
  resetDetected?: boolean;
}

/** Pure deterministic mode resolver with immediate escalation, hysteresis/cooldown on de-escalation, and manual override. */
export function resolveAdaptiveMode(input: ResolveModeInput): ModeResolution {
  const now = input.now ?? Date.now();
  const policy = input.policy;
  const snapshot = input.snapshot;
  const override: WorkModeOverride = input.override ?? "auto";
  const previous = input.previous?.mode ?? null;
  const currentUsagePct = quotaUsagePct(snapshot).max;
  const limited = isQuotaLimited(snapshot) || input.pressure === "exhausted";
  const resetDetected = !!input.resetDetected;
  const burnRate = Math.max(0, Number(input.burnRatePctPerMinute ?? 0));
  const projectedRolling = snapshot.source === "unavailable" ? currentUsagePct : projectRollingUsagePct(snapshot, burnRate, policy.burnProjectionMinutes, now);
  const projectedUsagePct = Math.max(currentUsagePct, projectedRolling);
  const effectiveUsagePct = clamp(Math.max(currentUsagePct, projectedUsagePct), 0, 100);

  let target: WorkMode;
  const hardFree = limited || (snapshot.source !== "unavailable" && currentUsagePct >= policy.freePct);
  if (hardFree) {
    target = "FREE";
  } else if (input.legacyModeFreeOnly && override === "auto") {
    target = "FREE";
  } else if (override !== "auto") {
    target = override;
  } else if (snapshot.source === "unavailable") {
    // Unknown quota: stay conservative, never silently re-enable paid spend above ECONOMY.
    target = previous ? moreRestrictiveMode(previous, "ECONOMY") : "ECONOMY";
  } else {
    const usage = effectiveUsagePct;
    target = usage >= policy.criticalPct ? "CRITICAL" : usage >= policy.economyPct ? "ECONOMY" : "NORMAL";
  }

  let mode = target;
  let hysteresisHeld = false;
  let cooldownHeld = false;
  let reason = "";
  const manual = override !== "auto" || !!input.legacyModeFreeOnly;
  if (previous && target !== previous) {
    const deescalating = modeRank(target) < modeRank(previous);
    if (deescalating && !manual) {
      // De-escalation safety: use instantaneous usage (not projected burn) and require margin below
      // the threshold that triggered the more restrictive previous mode.
      const prevThreshold = previous === "FREE" ? policy.freePct : previous === "CRITICAL" ? policy.criticalPct : policy.economyPct;
      const marginOk = !limited && currentUsagePct <= prevThreshold - policy.hysteresisPct;
      const lastChange = Number(input.previous?.lastChangedAt ?? 0);
      const effectiveCooldown = resetDetected ? Math.min(policy.cooldownMs, policy.freeRecoveryCooldownMs) : policy.cooldownMs;
      const cooldownOk = !lastChange || now - lastChange >= effectiveCooldown;
      if (!marginOk) {
        mode = previous;
        hysteresisHeld = true;
        reason = `hysteresis holds ${previous}: usage ${currentUsagePct.toFixed(1)}% must be <= ${(prevThreshold - policy.hysteresisPct).toFixed(1)}% to de-escalate toward ${target}`;
      } else if (!cooldownOk) {
        mode = previous;
        cooldownHeld = true;
        reason = `cooldown holds ${previous} for ${Math.ceil((effectiveCooldown - (now - lastChange)) / 1000)}s before de-escalating toward ${target}`;
      }
    }
  }

  const changed = previous !== null && mode !== previous;
  const escalated = changed && modeRank(mode) > modeRank(previous!);
  const deescalated = changed && modeRank(mode) < modeRank(previous!);
  if (!reason) {
    if (hardFree) reason = limited ? `quota limited/exhausted -> FREE (usage ${currentUsagePct.toFixed(1)}%)` : `meter at/above free threshold ${policy.freePct}% -> FREE (usage ${effectiveUsagePct.toFixed(1)}%)`;
    else if (override !== "auto") reason = `manual work-mode override -> ${mode}` + (target !== override ? ` (safety: ${target})` : "");
    else if (input.legacyModeFreeOnly) reason = `router mode free-only -> FREE`;
    else if (snapshot.source === "unavailable") reason = `quota unavailable -> conservative ${mode}`;
    else if (resetDetected) reason = `quota renewal detected -> ${mode} (usage ${currentUsagePct.toFixed(1)}%)`;
    else reason = `${mode}: usage ${currentUsagePct.toFixed(1)}% (projected ${projectedUsagePct.toFixed(1)}%, burn ${burnRate.toFixed(2)}%/min) thresholds ${policy.economyPct}/${policy.criticalPct}/${policy.freePct}`;
  }
  return {
    mode,
    target,
    previous,
    changed,
    escalated,
    deescalated,
    hysteresisHeld,
    cooldownHeld,
    override,
    resetDetected,
    limited,
    effectiveUsagePct,
    currentUsagePct,
    projectedUsagePct,
    burnRatePctPerMinute: burnRate,
    reason,
  };
}

export const ADAPTIVE_STATE_META_KEY = "adaptive_mode_state";

export function loadAdaptiveState(store: RouterStore): AdaptiveModeState | null {
  try {
    const raw = store.metaGet(ADAPTIVE_STATE_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !isWorkMode(parsed.mode)) return null;
    return parsed as AdaptiveModeState;
  } catch {
    return null;
  }
}

/**
 * Atomically evaluate + persist the work mode. Multiple OpenCode instances share one SQLite state;
 * BEGIN IMMEDIATE + re-read inside the transaction makes transitions single-writer and idempotent.
 */
export function applyAdaptiveMode(
  store: RouterStore,
  settings: RouterSettings,
  snapshot: QuotaSnapshot,
  opts: { override?: WorkModeOverride; legacyModeFreeOnly?: boolean; pressure?: Pressure; now?: number; sessionID?: string } = {},
): AdaptiveApplyResult {
  return store.transaction(() => {
    const now = opts.now ?? Date.now();
    const previous = loadAdaptiveState(store);
    const renew = renewalDetected(previous, snapshot);
    const recent = store.recentQuotaSnapshots(24);
    if (!recent.length || Number(recent[recent.length - 1].capturedAt) !== Number(snapshot.capturedAt)) recent.push(snapshot);
    const burn = estimateRollingBurnPctPerMinute(recent, now);
    const resolution = resolveAdaptiveMode({
      previous,
      snapshot,
      policy: settings.adaptiveModes,
      override: opts.override ?? settings.workModeOverride ?? "auto",
      legacyModeFreeOnly: opts.legacyModeFreeOnly,
      pressure: opts.pressure,
      now,
      burnRatePctPerMinute: burn,
      resetDetected: renew.detected,
    });
    const initialized = !previous;
    const changed = !initialized && resolution.changed;
    const state: AdaptiveModeState = {
      mode: resolution.mode,
      since: changed || initialized ? now : previous!.since,
      lastChangedAt: changed ? now : previous?.lastChangedAt ?? 0,
      lastUpgradedAt: changed && resolution.deescalated ? now : previous?.lastUpgradedAt,
      lastDowngradedAt: changed && resolution.escalated ? now : previous?.lastDowngradedAt,
      lastResetAt: renew.detected ? now : previous?.lastResetAt,
      lastEvaluatedAt: now,
      lastRollingPct: Number(snapshot.rolling.percent),
      lastWeeklyPct: Number(snapshot.weekly.percent),
      lastMonthlyPct: Number(snapshot.monthly.percent),
      lastRollingReset: Number(snapshot.rolling.resetsAt),
      lastWeeklyReset: Number(snapshot.weekly.resetsAt),
      lastMonthlyReset: Number(snapshot.monthly.resetsAt),
      reason: resolution.reason,
    };
    store.metaSet(ADAPTIVE_STATE_META_KEY, JSON.stringify(state));
    if (changed) {
      store.insertAdaptiveTransition({
        kind: "mode",
        sessionID: opts.sessionID,
        fromState: previous!.mode,
        toState: state.mode,
        reason: resolution.reason,
        costUsd: 0,
        snapshot: { rolling: snapshot.rolling.percent, weekly: snapshot.weekly.percent, monthly: snapshot.monthly.percent, source: snapshot.source },
        meta: {
          target: resolution.target,
          escalated: resolution.escalated,
          deescalated: resolution.deescalated,
          hysteresisHeld: resolution.hysteresisHeld,
          cooldownHeld: resolution.cooldownHeld,
          resetDetected: renew.detected,
          derivedFrom: "quota_api_meter",
          llmCalls: 0,
        },
      });
      store.audit("work_mode_transition", {
        from: previous!.mode,
        to: state.mode,
        reason: resolution.reason,
        resetDetected: renew.detected,
        hysteresisHeld: resolution.hysteresisHeld,
        cooldownHeld: resolution.cooldownHeld,
      }, opts.sessionID);
    }
    if (renew.detected) store.audit("quota_renewal_detected", { meters: renew.meters, mode: state.mode, reason: resolution.reason }, opts.sessionID);
    return { state, resolution, previousMode: previous?.mode ?? null, changed, initialized, resetDetected: renew.detected, burnRatePctPerMinute: burn };
  });
}

export function workModeCostWeightMultiplier(mode: WorkMode): number {
  // NORMAL quality-first; ECONOMY/CRITICAL shift weight to free/cheap options; FREE blocks paid.
  return mode === "NORMAL" ? 1 : mode === "ECONOMY" ? 1.5 : mode === "CRITICAL" ? 2.2 : 1;
}

/**
 * Whether a paid model may be used for this task under the active work mode (hard gates, before scoring).
 * Private/sensitive data cannot use the free pool (unknown/not-ZDR/train-on-data policies), so ECONOMY/CRITICAL
 * keep policy-safe paid models available there; public/synthetic tasks use the difficulty gates.
 */
export function workModeAllowsPaid(mode: WorkMode, profile: TaskProfile, settings: RouterSettings): boolean {
  if (mode === "FREE") return false;
  const privateData = profile.privacy === "private" || profile.privacy === "sensitive";
  if (mode === "ECONOMY") return privateData || profile.difficulty >= settings.economyPaidMinDifficulty;
  if (mode === "CRITICAL") return privateData || profile.difficulty >= settings.criticalPaidMinDifficulty;
  return true;
}

/** True if a just-upgraded mode should protect a working free master for a short window (avoids FREE->NORMAL churn). */
export function freeProtectionActive(state: AdaptiveModeState | null, settings: RouterSettings, now = Date.now()): boolean {
  if (!state) return false;
  const lastUp = Number(state.lastUpgradedAt ?? 0);
  return modeRank(state.mode) < 3 && lastUp > 0 && now - lastUp < settings.adaptiveModes.freeProtectionMs;
}

export function describeWorkMode(mode: WorkMode): string {
  switch (mode) {
    case "NORMAL": return "quality-first dynamic master; free workers preferred";
    case "ECONOMY": return "free priority; paid only for complex tasks";
    case "CRITICAL": return "free master preferred; paid reserved for critical needs";
    case "FREE": return "free-only accessible/policy-safe models; paid blocked";
  }
}

export function adaptiveStateSummary(state: AdaptiveModeState | null, policy: AdaptiveModePolicy): string {
  const thresholds = `thresholds economy=${policy.economyPct}% critical=${policy.criticalPct}% free=${policy.freePct}% hysteresis=${policy.hysteresisPct}%`;
  if (!state) return `workMode=uninitialized | ${thresholds}`;
  return `workMode=${state.mode} since=${new Date(state.since).toISOString()} | ${thresholds} | ${state.reason ?? ""}`;
}

