import { resolve } from "node:path";
import type { RouterStore } from "./store.ts";
import type { AdaptiveModePolicy, ModelRef, PrivacyClass, RouterMode, WorkModeOverride } from "./types.ts";
import { parseModelSpec } from "./util.ts";
import { findProjectOverride } from "./paths.ts";

export interface PressureThresholds {
  guarded: { rolling: number; weekly: number; monthly: number };
  critical: { rolling: number; weekly: number; monthly: number };
}

export type RoutingMode = "enforce" | "advise" | "shadow" | "off";
export type StepRoutingMode = "off" | "advise" | "enforce";

export interface RouterSettings {
  /** General master model (Muse Ember 1.1 per V3/V4 policy). DeepSeek stays available as specialist master. */
  defaultProvider: string;
  defaultModel: string;
  defaultVariant: string;
  mode: RouterMode;
  /** Legacy boolean: true means routingMode is not off. Kept for backward compatibility. */
  autoRouting: boolean;
  /** Rollout mode: shadow observes only, advise recommends via session instructions, enforce switches the session model. */
  routingMode: RoutingMode;
  /** Step-level routing: re-evaluate the model from live tool activity between steps. */
  stepRouting: StepRoutingMode;
  privacyDefault: PrivacyClass;
  routeAux: boolean;
  auxModels: {
    title: string;
    summary: string;
    compaction: string;
    generate: string | null;
  };
  switchMargin: number;
  cooldownMs: number;
  restoreOnIdle: boolean;
  autoLockManualSelection: boolean;
  planMonthlyUsd: number;
  reservePct: number;
  thresholds: PressureThresholds;
  benchPaidCapPct: number;
  maxRetries: number;
  freeCooldownMs: number;
  diversityBonus: number;
  switchCostWeight: number;
  /** Small UCB-style exploration bonus for under-sampled models on low-difficulty tasks (0 disables). */
  explorationWeight: number;
  /** Allow auto-routing to train-on-data models (e.g. Beam/Iceman contributor). Off by default: no training consent + workspace gateway blocks them. */
  allowTrainOnDataModels: boolean;
  /** V8 paid-only campaigns / free-outage resilience: when false, free models are ineligible. */
  allowFreeModels: boolean;
  /** Requests over which a master switch must pay back its cache/context transition cost. */
  switchSavingHorizon: number;
  /** Minimum quality gain that justifies a switch even if it increases per-request cost or has a long payback. */
  transitionQualityThreshold: number;
  /** Statistical decay half-life for verified runs (days). */
  decayHalfLifeDays: number;
  /** Weight of runs produced under a different model revision. */
  revisionMismatchWeight: number;
  /** Weight of runs without a recorded model revision (legacy data). */
  unknownRevisionWeight: number;
  /** Learn from deterministic verification commands run during real (unlocked, auto-routed) sessions. */
  learnFromRuntime: boolean;
  /** Penalty applied in recovery when a candidate shares a failed model's family and direct recovery evidence is scarce. */
  recoverySameFamilyPenalty: number;
  /** Minimum number of joint-failure opportunities before same-family candidates are judged on evidence alone. */
  recoveryEvidenceMin: number;
  /** Recovery bonus for models with a history of unique solves (sole solver on verified tasks). */
  uniqueSolveBonus: number;
  /** Enable the route_worker tool (isolated worker session on another/cheaper provider; parent session model unchanged). */
  workerDelegationEnabled: boolean;
  /** Max worker model attempts per delegation (free-limit / provider errors fall through to the next eligible model). */
  workerMaxAttempts: number;
  /** Default worker session timeout in seconds. */
  workerTimeoutSec: number;
  /** Keep worker sessions after the tool returns (default false: transcript is deleted, summary stays in SQLite). */
  workerKeepSessions: boolean;
  /** Automatically pick/validate the model of native subagent/task delegations for model-router role agents. */
  subagentAutoRoute: boolean;
  /** Extra score bonus for free models when selecting a delegated worker model (quality remains the base score). */
  workerFreeBonus: number;
  /** Record per-step trajectory telemetry (phase inference + model) even when step routing is off/advise. */
  telemetryEnabled: boolean;
  /** Timeout for a single free-model accessibility probe (seconds). */
  freeProbeTimeoutSec: number;
  /** Adaptive quota work-mode thresholds/policy (NORMAL/ECONOMY/CRITICAL/FREE). Thresholds are configurable. */
  adaptiveModes: AdaptiveModePolicy;
  /** Force a work mode (manual control) or 'auto' to derive it from live quota meters + burn rate. */
  workModeOverride: WorkModeOverride;
  /** Joint model+reasoning-variant optimization (live catalog variants only; invalid variants are never synthesized). */
  dynamicReasoning: boolean;
  /** ECONOMY mode: minimum task difficulty that may use a paid model (lower values are free/local first). */
  economyPaidMinDifficulty: number;
  /** CRITICAL mode: minimum task difficulty that may use a paid specialist (reserve stays protected otherwise). */
  criticalPaidMinDifficulty: number;
  /** Minimum task difficulty that counts as critical for paid escalation in ECONOMY/CRITICAL. */
  criticalTaskMinDifficulty: number;
  /** Automatically reconcile discovered free models from the live catalog into the candidate pool. */
  freePoolAutoDiscover: boolean;
  /** Budget for the minimal sufficient handoff packet injected on master switch (approx tokens). */
  handoffMaxTokens: number;
  /** Allow effort/variant escalation as a recovery action when verified evidence suggests reasoning insufficiency. */
  effortEscalationEnabled: boolean;
  /** Small priority bonus for free candidates on trivial tasks (difficulty <= 1) so paid masters are not called unnecessarily. */
  freePriorityBonus: number;
  /** V5/Tokonom Adaptive Optimization Controller rollout: observe records plans only; enforce may apply preview policies in isolated integration. */
  tokonomControllerMode: "observe" | "enforce";
  /** Optional path to a read-only Tokonom project/registry directory (no writes are made there). */
  tokonomDir: string | null;
}

export const DEFAULT_SETTINGS: RouterSettings = {
  defaultProvider: "opencode-go",
  defaultModel: "muse-ember-1.1",
  defaultVariant: "medium",
  mode: "quality-first",
  autoRouting: true,
  routingMode: "enforce",
  stepRouting: "advise",
  privacyDefault: "private",
  routeAux: true,
  auxModels: {
    title: "opencode-go/hy4-flash#high",
    summary: "opencode-go/hy4-flash#high",
    compaction: "opencode-go/deepseek-v4.1-flash#high",
    generate: null,
  },
  switchMargin: 0.06,
  cooldownMs: 30_000,
  restoreOnIdle: true,
  autoLockManualSelection: true,
  planMonthlyUsd: 10,
  reservePct: 40,
  thresholds: {
    guarded: { rolling: 70, weekly: 75, monthly: 80 },
    critical: { rolling: 85, weekly: 85, monthly: 90 },
  },
  benchPaidCapPct: 25,
  maxRetries: 2,
  freeCooldownMs: 30 * 60_000,
  diversityBonus: 0.03,
  switchCostWeight: 0.015,
  explorationWeight: 0.01,
  allowTrainOnDataModels: false,
  allowFreeModels: true,
  switchSavingHorizon: 6,
  transitionQualityThreshold: 0.08,
  decayHalfLifeDays: 45,
  revisionMismatchWeight: 0.15,
  unknownRevisionWeight: 0.5,
  learnFromRuntime: true,
  recoverySameFamilyPenalty: 0.12,
  recoveryEvidenceMin: 3,
  uniqueSolveBonus: 0.03,
  workerDelegationEnabled: true,
  workerMaxAttempts: 2,
  workerTimeoutSec: 120,
  workerKeepSessions: false,
  subagentAutoRoute: true,
  workerFreeBonus: 0.05,
  telemetryEnabled: true,
  freeProbeTimeoutSec: 30,
  adaptiveModes: {
    economyPct: 70,
    criticalPct: 90,
    freePct: 100,
    hysteresisPct: 5,
    cooldownMs: 120_000,
    freeRecoveryCooldownMs: 60_000,
    burnProjectionMinutes: 30,
    freeProtectionMs: 300_000,
  },
  workModeOverride: "auto",
  dynamicReasoning: true,
  economyPaidMinDifficulty: 2,
  criticalPaidMinDifficulty: 3,
  criticalTaskMinDifficulty: 3,
  freePoolAutoDiscover: true,
  handoffMaxTokens: 1200,
  effortEscalationEnabled: true,
  freePriorityBonus: 0.06,
  tokonomControllerMode: "observe",
  tokonomDir: null,
};

export const ROUTER_MODES: RouterMode[] = ["quality-first", "balanced", "cheap-first", "free-only"];
export const PRIVACY_CLASSES: PrivacyClass[] = ["public", "synthetic", "private", "sensitive"];

export interface ProjectOverride {
  privacy?: PrivacyClass;
  mode?: RouterMode;
  autoRouting?: boolean;
  routingMode?: RoutingMode;
  stepRouting?: StepRoutingMode;
  workMode?: WorkModeOverride;
  masterLock?: string;
  lock?: string;
  switchMargin?: number;
  routeAux?: boolean;
  auxModels?: Partial<RouterSettings["auxModels"]>;
  /** V7 isolated-lab feature toggles: allow per-workspace ablations without changing global settings. */
  dynamicReasoning?: boolean;
  tokonomControllerMode?: "observe" | "enforce";
  tokonomDir?: string | null;
  workerDelegationEnabled?: boolean;
  subagentAutoRoute?: boolean;
  effortEscalationEnabled?: boolean;
  freePoolAutoDiscover?: boolean;
  stepRoutingEnabled?: boolean;
  explorationWeight?: number;
  learnFromRuntime?: boolean;
  freePriorityBonus?: number;
  diversityBonus?: number;
  /** Cache-aware switch guard weight; set 0 to ablate cache/transition cost optimization. */
  switchCostWeight?: number;
  cooldownMs?: number;
  /** When false, free models are excluded (paid-only / free-outage test campaigns). */
  allowFreeModels?: boolean;
}

export interface EffectiveConfig {
  settings: RouterSettings;
  privacy: PrivacyClass;
  mode: RouterMode;
  autoRouting: boolean;
  routingMode: RoutingMode;
  stepRouting: StepRoutingMode;
  lock: { ref: ModelRef; scope: string; source: "session" | "project-db" | "project-file" | "global" } | null;
  projectDir: string;
  overridePath?: string;
}

export function normalizeProjectDir(dir: string): string {
  return resolve(dir).replace(/\\/g, "/");
}

export function projectScope(projectDir: string): string {
  return "project:" + normalizeProjectDir(projectDir);
}

export function sessionScope(sessionID: string): string {
  return "session:" + sessionID;
}

export function defaultMasterRef(settings: RouterSettings): ModelRef {
  return { providerID: settings.defaultProvider, id: settings.defaultModel, ...(settings.defaultVariant ? { variant: settings.defaultVariant } : {}) };
}

export function getGlobalSettings(store: RouterStore): RouterSettings {
  const saved = store.getSetting<Partial<RouterSettings>>("settings", {});
  const merged: RouterSettings = {
    ...DEFAULT_SETTINGS, ...saved,
    auxModels: { ...DEFAULT_SETTINGS.auxModels, ...(saved.auxModels ?? {}) },
    thresholds: { guarded: { ...DEFAULT_SETTINGS.thresholds.guarded, ...(saved.thresholds?.guarded ?? {}) }, critical: { ...DEFAULT_SETTINGS.thresholds.critical, ...(saved.thresholds?.critical ?? {}) } },
    adaptiveModes: { ...DEFAULT_SETTINGS.adaptiveModes, ...(saved.adaptiveModes ?? {}) },
  };
  if (saved.autoRouting === false && saved.routingMode === undefined) merged.routingMode = "off";
  if (merged.routingMode === "off") merged.autoRouting = false;
  else if (saved.autoRouting === true && saved.routingMode === undefined) merged.routingMode = "enforce";
  return merged;
}

export function saveGlobalSettings(store: RouterStore, patch: Partial<RouterSettings>): RouterSettings {
  const cur = getGlobalSettings(store);
  const next: RouterSettings = {
    ...cur,
    ...patch,
    auxModels: patch.auxModels ? { ...cur.auxModels, ...patch.auxModels } : cur.auxModels,
    thresholds: patch.thresholds ? { guarded: { ...cur.thresholds.guarded, ...(patch.thresholds.guarded ?? {}) }, critical: { ...cur.thresholds.critical, ...(patch.thresholds.critical ?? {}) } } : cur.thresholds,
    adaptiveModes: patch.adaptiveModes ? { ...cur.adaptiveModes, ...patch.adaptiveModes } : cur.adaptiveModes,
  };
  store.setSetting("settings", next);
  return next;
}

export function getProjectOverride(projectDir: string): ProjectOverride | null {
  const found = findProjectOverride(projectDir);
  if (!found || typeof found.data !== "object" || !found.data) return null;
  return found.data as ProjectOverride;
}

export function effectiveConfig(store: RouterStore, projectDir: string, sessionID?: string): EffectiveConfig {
  const base = getGlobalSettings(store);
  const override = getProjectOverride(projectDir);
  const settings: RouterSettings = { ...base };
  if (override?.mode && ROUTER_MODES.includes(override.mode)) settings.mode = override.mode;
  if (override?.privacy && PRIVACY_CLASSES.includes(override.privacy)) settings.privacyDefault = override.privacy;
  // V7 per-workspace ablation toggles (isolated benchmark configs; never require changing global settings).
  if (typeof override?.dynamicReasoning === "boolean") settings.dynamicReasoning = override.dynamicReasoning;
  if (override?.tokonomControllerMode && ["observe", "enforce"].includes(override.tokonomControllerMode)) settings.tokonomControllerMode = override.tokonomControllerMode;
  if (override && "tokonomDir" in override) settings.tokonomDir = override.tokonomDir ?? null;
  if (typeof override?.workerDelegationEnabled === "boolean") settings.workerDelegationEnabled = override.workerDelegationEnabled;
  if (typeof override?.subagentAutoRoute === "boolean") settings.subagentAutoRoute = override.subagentAutoRoute;
  if (typeof override?.effortEscalationEnabled === "boolean") settings.effortEscalationEnabled = override.effortEscalationEnabled;
  if (typeof override?.freePoolAutoDiscover === "boolean") settings.freePoolAutoDiscover = override.freePoolAutoDiscover;
  if (typeof override?.explorationWeight === "number") settings.explorationWeight = override.explorationWeight;
  if (typeof override?.learnFromRuntime === "boolean") settings.learnFromRuntime = override.learnFromRuntime;
  if (typeof override?.freePriorityBonus === "number") settings.freePriorityBonus = override.freePriorityBonus;
  if (typeof override?.diversityBonus === "number") settings.diversityBonus = override.diversityBonus;
  if (typeof override?.switchCostWeight === "number") settings.switchCostWeight = override.switchCostWeight;
  if (typeof override?.cooldownMs === "number") settings.cooldownMs = override.cooldownMs;
  if (typeof override?.allowFreeModels === "boolean") settings.allowFreeModels = override.allowFreeModels;
  if (typeof override?.autoRouting === "boolean") {
    settings.autoRouting = override.autoRouting;
    if (override.routingMode === undefined) settings.routingMode = override.autoRouting ? "enforce" : "off";
  }
  if (override?.routingMode && ["enforce", "advise", "shadow", "off"].includes(override.routingMode)) {
    settings.routingMode = override.routingMode;
    settings.autoRouting = override.routingMode !== "off";
  }
  if (override?.stepRouting && ["off", "advise", "enforce"].includes(override.stepRouting)) settings.stepRouting = override.stepRouting;
  if (typeof override?.switchMargin === "number") settings.switchMargin = override.switchMargin;
  if (override?.workMode && ["auto", "NORMAL", "ECONOMY", "CRITICAL", "FREE"].includes(override.workMode)) settings.workModeOverride = override.workMode;
  if (typeof override?.routeAux === "boolean") settings.routeAux = override.routeAux;
  if (override?.auxModels) settings.auxModels = { ...settings.auxModels, ...override.auxModels };

  let lock: EffectiveConfig["lock"] = null;
  if (sessionID) {
    const s = store.getLock(sessionScope(sessionID));
    if (s) lock = { ref: s.ref, scope: sessionScope(sessionID), source: "session" };
  }
  if (!lock) {
    const p = store.getLock(projectScope(projectDir));
    if (p) lock = { ref: p.ref, scope: projectScope(projectDir), source: "project-db" };
  }
  if (!lock && (override?.masterLock || override?.lock)) {
    try {
      lock = { ref: parseModelSpec(override.masterLock || override.lock || ""), scope: projectScope(projectDir), source: "project-file" };
    } catch {}
  }
  if (!lock) {
    const g = store.getLock("global");
    if (g) lock = { ref: g.ref, scope: "global", source: "global" };
  }

  const routingMode: RoutingMode = settings.autoRouting ? settings.routingMode : "off";
  return {
    settings,
    privacy: settings.privacyDefault,
    mode: settings.mode,
    autoRouting: routingMode !== "off",
    routingMode,
    stepRouting: settings.stepRouting,
    lock,
    projectDir: normalizeProjectDir(projectDir),
    overridePath: override ? findProjectOverride(projectDir)?.path : undefined,
  };
}
