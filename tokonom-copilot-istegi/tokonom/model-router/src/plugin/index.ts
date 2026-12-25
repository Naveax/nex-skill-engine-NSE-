import type { Plugin as PluginTypes } from "@opencode/plugin";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { RouterStore } from "../core/store.ts";
import { OpenCodeService } from "../core/service.ts";
import { QuotaManager, quotaSummaryText, usableUsd, costFor } from "../core/quota.ts";
import { effectiveConfig, defaultMasterRef, type EffectiveConfig } from "../core/settings.ts";
import { decide, defaultProfile, refExists, eligibilityRejectReason, chooseVariant, transitionCostUsdFor } from "../core/router.ts";
import { logDecision } from "../core/decisions.ts";
import { buildProfile, isContinuationPrompt, isRoleId, roleProfile, profileFromTaskMeta } from "../core/classifier.ts";
import { classifyProviderError, classifyFailureSignature, planRecovery, shouldCountModelFailure } from "../core/recovery.ts";
import { applyAdaptiveMode, loadAdaptiveState, freeProtectionActive, adaptiveStateSummary, describeWorkMode, type AdaptiveModeState } from "../core/adaptive.ts";
import { captureContinuity, handoffForSwitch, updateCheckpoint, loadCheckpoint, getSessionMeta as getStoredSessionMeta } from "../core/continuity.ts";
import { workModeAllowsPaid } from "../core/adaptive.ts";
import { buildOptimizationPlan, persistOptimizationPlan, loadTokonomSnapshot, tokonomPluginOptionsForPlan, type OptimizationPlan, type TokonomSnapshot } from "../core/tokonomController.ts";
import { mostRestrictive } from "../core/privacy.ts";
import { syncCatalog, catalogAgeMs } from "../core/catalog.ts";
import { seedPriors } from "../core/priors.ts";
import { ROLE_DEFINITIONS } from "./roles.ts";
import { modelLevelKey } from "../core/complementarity.ts";
import { workerModelCandidates, workerProfile, subagentProfile, buildWorkerPrompt, isWorkerRole, WORKER_ROLES } from "../core/worker.ts";
import { parseSessionTranscript } from "../core/sessionParse.ts";
import type { ModelRef, PrivacyClass, RoutingDecision, TaskProfile, WorkMode } from "../core/types.ts";
import { clamp, formatModelSpec, parseModelSpec, sameModel, sha256, sleep } from "../core/util.ts";
import { stateDir } from "../core/paths.ts";

export const ID = "local.model-router";

const goalControlRe = /^<opencode-goal-(continuation|control) v="3"/;

function toRef(raw: any): ModelRef | null {
  if (!raw) return null;
  const id = raw.id ?? raw.model;
  const providerID = raw.providerID ?? raw.provider;
  if (typeof id !== "string" || typeof providerID !== "string") return null;
  return { providerID, id, ...(raw.variant ? { variant: String(raw.variant) } : {}) };
}

function truncate(text: string, max = 300): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

async function bestEffort<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: any;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function filePathsFromToolInput(tool: string, input: any): string[] {
  const out: string[] = [];
  if (input && typeof input === "object") {
    for (const key of ["filePath", "path", "file_path", "target", "filename", "file"]) {
      if (typeof input[key] === "string") out.push(input[key]);
    }
    if (typeof input.patchText === "string") {
      for (const line of input.patchText.split(/\r?\n/)) {
        const m = line.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/) || line.match(/^\+\+\+ b\/(.+)$/);
        if (m) out.push(m[1].trim());
      }
    }
  }
  void tool;
  return Array.from(new Set(out));
}

export function buildPlugin(): PluginTypes.Plugin {
  return {
    id: ID,
    async setup(ctx: PluginTypes.Context) {
      await mkdir(stateDir(), { recursive: true });
      const store = await RouterStore.open();
      if (store.getSetting<number>("priors_seeded", 0) === 0) {
        try {
          seedPriors(store);
          store.setSetting("priors_seeded", 1);
        } catch {}
      }
      let service: OpenCodeService | null = OpenCodeService.connect();
      const quota = new QuotaManager(store, service);
      let closed = false;
      const abort = new AbortController();

      const infoCache = new Map<string, { at: number; info: SessionInfo }>();
      const promptMeta = new Map<string, { at: number; profile: TaskProfile; continuation: boolean; projectDir: string }>();
      const activeDecision = new Map<string, RoutingDecision & { decisionId?: number }>();
      const pendingRecovery = new Map<string, string>();
      const expectedSwitches = new Map<string, { ref: ModelRef; at: number }>();
      const auxRecent = new Map<string, number>();
      const contextCache = new Map<string, { at: number; tokens: number }>();
      const retryStamps = new Map<string, number[]>();
      let lastCatalogSync = 0;
      // Sessions created by route_worker (isolated cross-provider workers). They are never auto-routed, locked or idle-restored.
      const workerSessionIds = new Set<string>();
      const isWorkerSessionId = (sid: string | undefined | null): boolean => !!sid && (workerSessionIds.has(sid) || store.isWorkerSession(sid));
      const stepCounts = new Map<string, number>();
      const toolOutputTotals = new Map<string, number>();
      let tokonomCache: { dir: string; at: number; snap: TokonomSnapshot } | null = null;
      function tokonomSkillsFor(cfg: EffectiveConfig): TokonomSnapshot["skills"] | undefined {
        const dir = cfg.settings.tokonomDir || process.env.MODEL_ROUTER_TOKONOM_DIR || "";
        if (!dir) return undefined;
        if (tokonomCache && tokonomCache.dir === dir && Date.now() - tokonomCache.at < 10 * 60_000) return tokonomCache.snap.skills;
        try {
          const snap = loadTokonomSnapshot(dir);
          tokonomCache = { dir, at: Date.now(), snap };
          return snap.skills;
        } catch {
          return undefined;
        }
      }
      function computeAndStoreOptimizationPlan(sessionID: string, info: SessionInfo, cfg: EffectiveConfig, decision: RoutingDecision): OptimizationPlan | null {
        try {
          const chosen = decision.chosen;
          if (!chosen) return null;
          const profile = decision.profile;
          const model = store.getModel(chosen.providerID, chosen.id);
          const turns = stepCounts.get(sessionID) ?? 0;
          const outChars = toolOutputTotals.get(sessionID) ?? 0;
          const langMap: Record<string, string> = { python: "python", javascript: "javascript", typescript: "typescript", rust: "rust", repo_analysis: "python" };
          const languages = Array.from(new Set([profile.category, ...(profile.categories ?? [])].map((c) => langMap[c]).filter(Boolean)));
          const checkpoint = loadCheckpoint(store, sessionID);
          const plan = buildOptimizationPlan({
            modelKey: `${chosen.providerID}/${chosen.id}`,
            variant: chosen.variant,
            model: model ?? undefined,
            task: { category: profile.category, categories: profile.categories, difficulty: profile.difficulty, privacy: profile.privacy, contextTokens: profile.contextTokens, estimatedInputTokens: profile.estimatedInputTokens, estimatedOutputTokens: profile.estimatedOutputTokens },
            workMode: decision.workMode ?? "NORMAL",
            settings: cfg.settings,
            features: {
              languages, sessionTurns: turns, repoFiles: checkpoint.files.length, repeatedToolHistory: turns >= 4 && outChars >= 4000,
              expectedToolOutputChars: outChars, toolCount: 8, mcpToolCount: 0,
              needsSubagents: false, needsSkills: false, toolHeavy: ["repo_analysis", "debugging", "testing", "mcp_tool_calling"].includes(profile.category),
            },
            availableSkills: tokonomSkillsFor(cfg),
            cache: { prefixTokens: profile.contextTokens, switchingModel: !!decision.changed, inputPricePerM: model?.input ?? 0, cacheReadPricePerM: model?.cacheRead ?? 0, expectedQualityGain: 0 },
          }, store);
          const id = persistOptimizationPlan(store, plan, sessionID);
          updateSessionMeta(sessionID, { lastOptimizationPlan: { id, at: Date.now(), policyKey: plan.policyKey, profile: plan.profile.name, chisle: plan.compression.chisle, repoMap: plan.repoMap.enabled, skills: plan.skillPolicy.skills.map((s) => s.id), codeMode: plan.toolPolicy.codeMode, mask: plan.compaction.mask, preview: tokonomPluginOptionsForPlan(plan) }, optimizationMode: cfg.settings.tokonomControllerMode });
          if (cfg.settings.tokonomControllerMode === "enforce") store.audit("optimization_plan_enforced", { sessionID, policyKey: plan.policyKey, preview: tokonomPluginOptionsForPlan(plan), plan: { profile: plan.profile.name, chisle: plan.compression.chisle, repoMap: plan.repoMap.enabled, skills: plan.skillPolicy.skills.map((s) => s.id), codeMode: plan.toolPolicy.codeMode, mask: plan.compaction.mask } }, sessionID, info.projectDir, `${chosen.providerID}/${chosen.id}`);
          return plan;
        } catch (error) {
          store.audit("optimization_plan_error", { error: truncate(String(error)) }, sessionID, info.projectDir);
          return null;
        }
      }
      // Crash recovery: reap expired leases/reservations and stale running worker delegations at plugin startup.
      try {
        const reaped = store.reapStaleState();
        if (reaped.claims || reaped.reservations || reaped.workers) store.audit("stale_state_reaped", reaped);
      } catch {}
      const switchQueues = new Map<string, Promise<any>>();
      function serializeSwitch<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
        const prev = switchQueues.get(sessionID) ?? Promise.resolve();
        const run = prev.catch(() => {}).then(fn);
        const guard = run.catch(() => {});
        switchQueues.set(sessionID, guard);
        guard.finally(() => { if (switchQueues.get(sessionID) === guard) switchQueues.delete(sessionID); });
        return run;
      }

      interface SessionInfo {
        id: string;
        parentID?: string;
        agent?: string;
        model: ModelRef | null;
        projectDir: string;
        metadata?: Record<string, unknown>;
      }
      function isInternalMetadataSession(info: SessionInfo | null | undefined): boolean {
        const md = info?.metadata;
        return !!(md && (md.modelRouterProbe || md.modelRouterWorker));
      }
      // Multi-instance failure-event dedupe: OpenCode broadcasts events to every plugin instance; only one may
      // perform recovery for the same failure. Uses an atomic SQLite transaction on session meta.
      function claimFailureEvent(sessionID: string, key: string): boolean {
        try {
          return store.transaction(() => {
            const st = store.getSessionState(sessionID);
            let meta: any = {};
            try { meta = st?.meta_json ? JSON.parse(st.meta_json) : {}; } catch {}
            const last = meta.lastFailureEvent;
            const now = Date.now();
            if (last && last.key === key && now - Number(last.at ?? 0) < 3000) return false;
            meta.lastFailureEvent = { key, at: now };
            store.upsertSessionState(sessionID, { meta });
            return true;
          });
        } catch {
          return true;
        }
      }

      store.audit("plugin_loaded", { version: "0.1.0", pid: process.pid, bun: !!(process as any).versions?.bun });

      try {
        if (service && (store.listModels().length === 0 || (catalogAgeMs(store) ?? Infinity) > 6 * 3600_000)) {
          await bestEffort(syncCatalog(store, service), 10_000);
          lastCatalogSync = Date.now();
        }
      } catch (error) {
        store.audit("catalog_sync_failed", { error: truncate(String(error)) });
      }

      async function getSessionInfo(sessionID: string, force = false): Promise<SessionInfo> {
        const cached = infoCache.get(sessionID);
        if (!force && cached && Date.now() - cached.at < 5_000) return cached.info;
        let info: SessionInfo = { id: sessionID, model: null, projectDir: ctx.location?.directory ?? process.cwd() };
        try {
          const raw: any = await bestEffort((ctx.session as any).get({ sessionID }), 2500);
          const data = raw?.data ?? raw;
          if (data) {
            info = {
              id: sessionID,
              parentID: typeof data.parentID === "string" ? data.parentID : undefined,
              agent: typeof data.agent === "string" ? data.agent : undefined,
              model: toRef(data.model),
              projectDir: data.location?.directory ?? data.location?.project?.directory ?? info.projectDir,
              ...(data.metadata && typeof data.metadata === "object" ? { metadata: data.metadata } : {}),
            };
          } else {
            const st = store.getSessionState(sessionID);
            if (st) info = { ...info, parentID: st.parent_id ?? undefined, agent: st.agent ?? undefined, projectDir: st.project_dir ?? info.projectDir };
          }
        } catch {
          const st = store.getSessionState(sessionID);
          if (st) info = { ...info, parentID: st.parent_id ?? undefined, agent: st.agent ?? undefined, projectDir: st.project_dir ?? info.projectDir };
        }
        infoCache.set(sessionID, { at: Date.now(), info });
        return info;
      }

      async function getContextTokens(sessionID: string): Promise<number> {
        const c = contextCache.get(sessionID);
        if (c && Date.now() - c.at < 15_000) return c.tokens;
        let tokens = 0;
        if (service) {
          const usage = await bestEffort(service.getContextUsage(sessionID), 1500);
          tokens = Number(usage?.window?.measured ?? usage?.estimatedTotal ?? 0) || 0;
        }
        contextCache.set(sessionID, { at: Date.now(), tokens });
        return tokens;
      }

      /** Discovery-only roles use economy routing under quality-first; the master verifies their output. */
      function roleMode(role: string | undefined, configured: "quality-first" | "balanced" | "cheap-first" | "free-only") {
        if (configured === "quality-first" && (role === "mr-researcher" || role === "mr-repo-analyst")) return "cheap-first" as const;
        return configured;
      }

      function sessionPrivacy(cfg: EffectiveConfig, sessionID: string): PrivacyClass {
        const st = store.getSessionState(sessionID);
        let p = cfg.privacy;
        if (st?.privacy) p = mostRestrictive(p, st.privacy as PrivacyClass);
        return p;
      }

      function lastProfileFromDb(sessionID: string, privacy: PrivacyClass): TaskProfile {
        const row = store.lastPrimaryDecision(sessionID);
        if (row && row.category) {
          return profileFromTaskMeta({
            category: row.category,
            difficulty: Number(row.difficulty ?? 2),
            privacy: mostRestrictive(privacy, (row.privacy as PrivacyClass) ?? privacy),
          });
        }
        return defaultProfile({ privacy });
      }

      function childProfile(info: SessionInfo, cfg: EffectiveConfig): TaskProfile {
        const roleId = info.agent && isRoleId(info.agent) ? info.agent : "mr-developer";
        const role = roleProfile(roleId);
        const parentID = info.parentID;
        const parentActive = parentID ? activeDecision.get(parentID) : undefined;
        const parentPrompt = parentID ? promptMeta.get(parentID) : undefined;
        const parentRow = parentID ? store.lastPrimaryDecision(parentID) : undefined;
        const parentDiff = parentActive?.profile.difficulty ?? parentPrompt?.profile.difficulty ?? (parentRow?.difficulty !== undefined ? Number(parentRow.difficulty) : 2);
        const parentPrivacy = parentActive?.profile.privacy ?? parentPrompt?.profile.privacy ?? ((parentRow?.privacy as PrivacyClass | undefined) ?? cfg.privacy);
        const privacy = mostRestrictive(cfg.privacy, mostRestrictive(parentPrivacy, sessionPrivacy(cfg, info.id)));
        const scout = roleId === "mr-researcher" || roleId === "mr-repo-analyst" || roleId === "mr-planner" || roleId === "mr-architect";
        const difficulty = scout ? clamp(Math.round(parentDiff) - 1, 0, 2) : Math.max(role.difficulty, clamp(Math.round(parentDiff), 0, 4));
        const category = roleId === "mr-alt-solver" ? (parentActive?.profile.category ?? parentPrompt?.profile.category ?? "completion") : role.category;
        return {
          category,
          categories: [category, "completion"],
          difficulty: difficulty as TaskProfile["difficulty"],
          privacy,
          requiresVision: false,
          contextTokens: parentActive?.profile.contextTokens ?? parentPrompt?.profile.contextTokens ?? 0,
          estimatedInputTokens: 3000,
          estimatedOutputTokens: difficulty >= 3 ? 4096 : 2048,
          role: roleId,
          ...(role.preferDifferentFamily ? { preferDifferentFamily: true } : {}),
        };
      }

      async function quotaView(cfg: EffectiveConfig, sessionID?: string) {
        if (!service) {
          service = OpenCodeService.connect();
          quota.setService(service);
        }
        const qv = await quota.view(cfg.settings);
        // Adaptive work mode is derived deterministically from the supported usage-limit meters + local burn-rate
        // snapshots (no LLM call). State transitions are atomic in SQLite and shared across instances.
        const applied = applyAdaptiveMode(store, cfg.settings, qv.snapshot, {
          override: cfg.settings.workModeOverride,
          legacyModeFreeOnly: cfg.mode === "free-only",
          pressure: qv.effectivePressure,
          sessionID,
        });
        return {
          ...qv,
          workMode: applied.state.mode,
          adaptiveState: applied.state,
          adaptiveChanged: applied.changed,
          adaptiveInitialized: applied.initialized,
          resetDetected: applied.resetDetected,
          resolution: applied.resolution,
        };
      }

      function sessionWorkModeMeta(av: { workMode: WorkMode; adaptiveState: AdaptiveModeState; resetDetected: boolean; resolution: any }): Record<string, unknown> {
        return {
          workMode: av.workMode,
          workModeState: av.adaptiveState,
          modeResetDetected: av.resetDetected,
          modeHysteresisHeld: av.resolution?.hysteresisHeld ?? false,
          modeCooldownHeld: av.resolution?.cooldownHeld ?? false,
        };
      }

      async function saveBlockedCheckpoint(sessionID: string, info: SessionInfo, reason: string, meta: Record<string, unknown> = {}): Promise<void> {
        try {
          const cp = captureContinuity(store, sessionID);
          updateCheckpoint(store, sessionID, { pending: ["BLOCKED: " + reason.slice(0, 200)] });
          updateSessionMeta(sessionID, { blocked: { at: Date.now(), reason: reason.slice(0, 500), ...meta } });
          store.insertAdaptiveTransition({ kind: "blocked", sessionID, toState: "BLOCKED", reason: reason.slice(0, 1000), meta: { ...meta, checkpoint: cp } });
          store.audit("task_blocked_safe_checkpoint", { reason: reason.slice(0, 500), ...meta }, sessionID, info.projectDir, formatModelSpec(info.model));
          await setHandoff(sessionID, `Model Router BLOCKED (safe checkpoint saved): ${reason}. Completed work, files, tests and pending plan are preserved; no further retries will be attempted until the blocker is resolved.`);
        } catch {}
      }

      function getSessionMeta(sessionID: string): any {
        try {
          const st = store.getSessionState(sessionID);
          return st?.meta_json ? JSON.parse(st.meta_json) : {};
        } catch {
          return {};
        }
      }

      function updateSessionMeta(sessionID: string, patch: Record<string, unknown>): void {
        const meta = { ...getSessionMeta(sessionID), ...patch };
        for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];
        store.upsertSessionState(sessionID, { meta });
      }

      /** Outcomes that represent an actually enforced/applied master model (not shadow/advise virtual rows). */
      function isEnforcedOutcome(outcome: string | undefined | null): boolean {
        return ["switched", "keep", "step_route", "manual_tool", "failure_recovery", "resolved_override", "resolved_keep", "lock_enforced"].includes(String(outcome ?? ""));
      }

      async function applySwitch(sessionID: string, ref: ModelRef): Promise<{ ok: boolean; verified: boolean; actual: ModelRef | null; error?: string }> {
        const clean: ModelRef = { providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}) };
        expectedSwitches.set(sessionID, { ref: clean, at: Date.now() });
        // DB-backed marker: OpenCode may load the plugin once per location while events are broadcast to every
        // instance. All instances must recognise this model change as router-initiated, not a manual user choice.
        updateSessionMeta(sessionID, { lastRouterSwitch: { providerID: clean.providerID, id: clean.id, variant: clean.variant ?? null, at: Date.now() } });
        try {
          await (ctx.session as any).switchModel({ sessionID, model: { providerID: clean.providerID, id: clean.id, ...(clean.variant ? { variant: clean.variant } : {}) } });
        } catch (error) {
          store.audit("switch_failed", { target: formatModelSpec(clean), error: truncate(String(error)) }, sessionID);
          return { ok: false, verified: false, actual: null, error: truncate(String(error)) };
        }
        let actual: ModelRef | null = null;
        for (let i = 0; i < 3; i++) {
          const info = await getSessionInfo(sessionID, true);
          actual = info.model;
          if (sameModel(actual, clean)) break;
          await sleep(40);
        }
        const verified = sameModel(actual, clean);
        store.audit(verified ? "switch_verified" : "switch_unverified", { target: formatModelSpec(clean), actual: formatModelSpec(actual) }, sessionID);
        return { ok: true, verified, actual };
      }

      function decisionSummary(d: RoutingDecision): string {
        const prev = formatModelSpec(d.previous);
        const chosen = formatModelSpec(d.chosen);
        return `${prev} -> ${chosen} | ${d.reason}`;
      }

      async function persistAndApply(sessionID: string, info: SessionInfo, decision: RoutingDecision, extra: { parentSessionID?: string; outcome?: string; latencyMs?: number } = {}): Promise<RoutingDecision & { decisionId?: number }> {
        // Serialize model switches per session so concurrent hooks/retries cannot race the same session model.
        return serializeSwitch(sessionID, async () => {
          let d: RoutingDecision & { decisionId?: number } = { ...decision };
          const id = logDecision(store, d, {
            sessionID,
            parentSessionID: extra.parentSessionID ?? info.parentID,
            agent: info.agent,
            projectDir: info.projectDir,
            verifiedSwitch: null,
            outcome: extra.outcome ?? (d.changed ? "switching" : "keep"),
            latencyMs: extra.latencyMs,
          });
          d.decisionId = id;
          if (d.chosen && d.changed) {
            const res = await applySwitch(sessionID, d.chosen);
            d.verified = res.verified;
            d.actual = res.actual;
            store.updateDecision(id, {
              outcome: res.verified ? (extra.outcome && extra.outcome !== "switching" ? extra.outcome : "switched") : "switch_unverified",
              verifiedSwitch: res.verified,
              ...(res.actual ? { actual: res.actual } : {}),
              ...(res.error ? { reason: (d.reason + ` | switch error: ${res.error}`).slice(0, 1000) } : {}),
            });
            if (res.actual) {
              infoCache.set(sessionID, { at: Date.now(), info: { ...(infoCache.get(sessionID)?.info ?? info), model: res.actual } });
            }
            if (res.verified) {
              const cfg = effectiveConfig(store, info.projectDir, sessionID);
              // Task continuity: capture a safe checkpoint + minimal handoff before/while switching, and inject it
              // for the new master so completed work, plan, files, tests, active workers and failures are preserved.
              const fromRef = d.previous ?? info.model;
              let handoffText = "";
              try {
                const handoff = handoffForSwitch(store, sessionID, fromRef, res.actual ?? d.chosen, d.reason, cfg.settings.handoffMaxTokens);
                handoffText = handoff.handoff;
                updateSessionMeta(sessionID, { lastHandoff: { at: Date.now(), from: formatModelSpec(fromRef), to: formatModelSpec(res.actual ?? d.chosen), chars: handoffText.length }, blocked: undefined });
                await setHandoff(sessionID, handoffText);
              } catch (error) {
                store.audit("handoff_capture_failed", { error: truncate(String(error)) }, sessionID, info.projectDir);
              }
              // Master-switch cost is recorded separately from deterministic mode transitions (both measured/estimated).
              let switchCostUsd = Number(d.transitionCostUsd ?? 0);
              if (!switchCostUsd && fromRef) {
                try {
                  const fromModel = store.getModel(fromRef.providerID, fromRef.id);
                  const toModel = store.getModel(d.chosen.providerID, d.chosen.id);
                  if (fromModel && toModel) switchCostUsd = transitionCostUsdFor(fromModel, toModel, d.profile.contextTokens ?? 0);
                } catch {}
              }
              try {
                store.insertAdaptiveTransition({
                  kind: "master",
                  sessionID,
                  fromState: formatModelSpec(fromRef),
                  toState: formatModelSpec(d.chosen),
                  reason: d.reason,
                  costUsd: switchCostUsd,
                  meta: {
                    outcome: extra.outcome ?? "switched",
                    verified: res.verified,
                    workMode: d.workMode ?? null,
                    pressure: d.pressure,
                    contextTokens: d.profile.contextTokens,
                    transitionCostUsd: Math.round(switchCostUsd * 1e6) / 1e6,
                    handoffChars: handoffText.length,
                    freeToPaid: !!(fromRef && store.getModel(fromRef.providerID, fromRef.id)?.free && !store.getModel(d.chosen.providerID, d.chosen.id)?.free),
                  },
                });
                store.audit("master_switch", { from: formatModelSpec(fromRef), to: formatModelSpec(d.chosen), costUsd: Math.round(switchCostUsd * 1e6) / 1e6, workMode: d.workMode ?? null, handoffChars: handoffText.length }, sessionID, info.projectDir, formatModelSpec(d.chosen));
              } catch {}
            }
          } else {
            store.updateDecision(id, { outcome: d.locked ? "locked_keep" : (extra.outcome ?? "keep") });
          }
          activeDecision.set(sessionID, d);
          if (d.chosen) {
            store.upsertSessionState(sessionID, {
              last_decision_id: id,
              last_model_json: JSON.stringify(d.chosen),
              ...(d.changed ? { last_switch_at: Date.now() } : {}),
              agent: info.agent,
              parent_id: info.parentID,
              project_dir: info.projectDir,
              privacy: d.profile.privacy,
            });
            if (!d.blocked) {
              try {
                const optCfg = effectiveConfig(store, info.projectDir, sessionID);
                computeAndStoreOptimizationPlan(sessionID, info, optCfg, d);
              } catch {}
            }
          }
          return d;
        });
      }

      function getRecoveryChain(sessionID: string): string[] {
        const meta = getSessionMeta(sessionID);
        return Array.isArray(meta.recoveryFailedKeys) ? meta.recoveryFailedKeys.map(String) : [];
      }
      function addRecoveryFailure(sessionID: string, failedKey: string): string[] {
        const chain = Array.from(new Set([...getRecoveryChain(sessionID), modelLevelKey(failedKey)]));
        updateSessionMeta(sessionID, { recoveryFailedKeys: chain });
        return chain;
      }
      function clearRecoveryChain(sessionID: string): void {
        if (getRecoveryChain(sessionID).length) updateSessionMeta(sessionID, { recoveryFailedKeys: undefined });
      }

      async function setAdvice(sessionID: string, text: string): Promise<void> {
        try {
          await (ctx.session as any).instructions?.entry?.put({ sessionID, key: "model-router-advice", value: text });
        } catch {}
      }

      async function clearAdvice(sessionID: string): Promise<void> {
        try {
          await (ctx.session as any).instructions?.entry?.remove({ sessionID, key: "model-router-advice" });
        } catch {}
      }

      async function setHandoff(sessionID: string, text: string): Promise<void> {
        try {
          await (ctx.session as any).instructions?.entry?.put({ sessionID, key: "model-router-handoff", value: text });
        } catch {}
      }

      async function clearHandoff(sessionID: string): Promise<void> {
        try {
          await (ctx.session as any).instructions?.entry?.remove({ sessionID, key: "model-router-handoff" });
        } catch {}
      }

      async function routeFirstStep(sessionID: string, event: any): Promise<void> {
        const startedAt = Date.now();
        const info = await getSessionInfo(sessionID, true);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        const qv = await quotaView(cfg, sessionID);
        const pressure = qv.effectivePressure;
        const workMode = qv.workMode;
        const meta = promptMeta.get(sessionID);
        const current = info.model;
        const isChild = !!info.parentID;
        // Routing off: never pick a model automatically; only an explicit user lock is applied.
        if (cfg.routingMode === "off" && !cfg.lock) return;
        const sessionProvider = current?.providerID ?? cfg.settings.defaultProvider;
        let profile: TaskProfile;
        if (isChild) {
          profile = childProfile(info, cfg);
        } else if (meta && !meta.continuation) {
          profile = { ...meta.profile, contextTokens: Math.max(meta.profile.contextTokens, await getContextTokens(sessionID)) };
          profile.privacy = mostRestrictive(profile.privacy, sessionPrivacy(cfg, sessionID));
        } else if (meta) {
          profile = { ...meta.profile, privacy: mostRestrictive(meta.profile.privacy, sessionPrivacy(cfg, sessionID)) };
        } else {
          profile = lastProfileFromDb(sessionID, sessionPrivacy(cfg, sessionID));
        }

        if (!isChild) profile = { ...profile, contextTokens: Math.max(profile.contextTokens, await getContextTokens(sessionID)) };
        const recoveryChain = isChild ? [] : getRecoveryChain(sessionID);
        const lock = cfg.lock?.ref ?? null;
        let mode = isChild ? roleMode(info.agent, cfg.mode) : cfg.mode;
        // A fresh user prompt / fresh child context is routed from scratch (switch-cost penalty still applies in scoring).
        // Continuations keep the current master unless it becomes ineligible or clearly loses (hysteresis + cooldown).
        const freshTask = isChild || !meta || !meta.continuation;
        // After a FREE -> paid-capable renewal, protect a working free master unless a paid challenger shows a clear advantage.
        const preserveFree = recoveryChain.length === 0 && !!current && !!store.getModel(current.providerID, current.id)?.free && freeProtectionActive(qv.adaptiveState, cfg.settings);
        let decision = decide(store, {
          sessionID,
          providerID: sessionProvider,
          profile,
          current,
          kind: "primary",
          settings: cfg.settings,
          pressure,
          mode,
          workMode,
          workModeState: qv.adaptiveState,
          preserveFreeCurrent: preserveFree,
          lock,
          recoveryFailedKeys: recoveryChain.length ? recoveryChain : undefined,
          continuation: !isChild && !freshTask && recoveryChain.length === 0,
          bypassHysteresis: (freshTask && !preserveFree) || recoveryChain.length > 0,
        });
        const decisionMs = Date.now() - startedAt;

        if (decision.blocked || !decision.chosen) {
          if (cfg.routingMode === "shadow") {
            logDecision(store, { ...decision, auto: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "shadow_blocked", virtual: true });
          } else if (cfg.routingMode === "advise") {
            logDecision(store, { ...decision, auto: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "advised_blocked", virtual: true });
            await setAdvice(sessionID, `Model Router: BLOCKED — ${decision.reason}. Safe checkpoint required; no allowed model under work mode ${workMode}.`);
          } else {
            await persistAndApply(sessionID, info, decision, { outcome: "blocked_safe_checkpoint", latencyMs: decisionMs });
            await saveBlockedCheckpoint(sessionID, info, decision.reason, { workMode, pressure });
          }
          return;
        }

        // Shadow / advise are observation modes: record the decision and, for advise, publish a session instruction.
        // Explicit user locks are configuration, not routing, so they are still applied.
        if (cfg.routingMode === "shadow" && !decision.locked) {
          logDecision(store, { ...decision, auto: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "shadow_decision", virtual: true });
          return;
        }
        if (cfg.routingMode === "advise" && !decision.locked) {
          const changed = !!decision.chosen && !sameModel(decision.chosen, current);
          logDecision(store, { ...decision, auto: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: changed ? "advised" : "advised_keep", virtual: true });
          if (changed && decision.chosen) {
            await setAdvice(sessionID, `Model Router advice: ${formatModelSpec(decision.chosen)} is recommended instead of ${formatModelSpec(current)}. Reason: ${decision.reason}. Apply it with route_model({target:"${formatModelSpec(decision.chosen)}"}) if you agree; otherwise continue and explain why.`);
          } else {
            await clearAdvice(sessionID);
          }
          return;
        }

        // Child subagents: atomically reserve estimated paid cost; if the budget is exhausted choose a free fallback.
        if (cfg.routingMode === "enforce" && isChild && decision.chosen && !decision.locked) {
          const chosenModel = store.getModel(decision.chosen.providerID, decision.chosen.id);
          if (chosenModel && !chosenModel.free) {
            const estUsd = costFor(chosenModel, { input: 15_000, output: 4_000, cacheRead: 0 }, profile.contextTokens);
            const cap = usableUsd(store, qv.snapshot, cfg.settings);
            const reserve = store.reserve({ sessionID, label: `subagent:${info.agent ?? "child"}`, modelID: choiceKey(decision.chosen), estimatedUsd: estUsd, ttlMs: 300_000, capUsd: cap });
            if (!reserve.ok) {
              store.audit("subagent_reservation_denied", { wanted: formatModelSpec(decision.chosen), estUsd, cap }, sessionID, info.projectDir);
              const freeDecision = decide(store, { sessionID, providerID: sessionProvider, profile, current, kind: "primary", settings: cfg.settings, pressure, mode: "free-only", workMode: "FREE", workModeState: qv.adaptiveState, lock: null, recoveryFailedKeys: recoveryChain.length ? recoveryChain : undefined, bypassHysteresis: true });
              if (freeDecision.chosen) {
                decision = { ...freeDecision, reason: `reservation denied for ${formatModelSpec(decision.chosen)}; free fallback: ${freeDecision.reason}` };
              } else {
                decision = { ...decision, reason: decision.reason + " | reservation denied; no eligible free fallback" };
              }
            }
          }
        }

        await persistAndApply(sessionID, info, decision, { latencyMs: decisionMs });
      }

      function choiceKey(ref: ModelRef): string {
        return `${ref.providerID}/${ref.id}${ref.variant ? "#" + ref.variant : ""}`;
      }

      async function resolvePrimaryModel(event: any): Promise<void> {
        const sessionID: string = event.sessionID;
        const info = await getSessionInfo(sessionID);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        const qv = await quotaView(cfg, sessionID);
        const pressure = qv.effectivePressure;
        const workMode = qv.workMode;
        const requestRef = toRef(event.model);
        if (!requestRef) return;
        const priv = sessionPrivacy(cfg, sessionID);
        // Auxiliary (title/summary/compaction) rows must never hide the last primary decision.
        const dbLast = store.lastPrimaryDecision(sessionID);
        const dbLastEnforced = !!(dbLast && isEnforcedOutcome(dbLast.outcome) && dbLast.model_id);
        const dbLastRef: ModelRef | null = dbLastEnforced ? { providerID: dbLast.provider_id, id: dbLast.model_id, ...(dbLast.variant ? { variant: dbLast.variant } : {}) } : null;
        const active = activeDecision.get(sessionID);
        let profile: TaskProfile = active?.profile ?? promptMeta.get(sessionID)?.profile ?? (dbLast?.category ? profileFromTaskMeta({ category: dbLast.category, difficulty: Number(dbLast.difficulty ?? 2), privacy: mostRestrictive(priv, (dbLast.privacy as PrivacyClass) ?? priv) }) : lastProfileFromDb(sessionID, priv));
        profile = { ...profile, privacy: mostRestrictive(profile.privacy, priv) };

        const lock = cfg.lock?.ref ?? null;
        const providerID = requestRef.providerID;

        if (cfg.routingMode !== "enforce") {
          // Auto routing is disabled, shadow, or advise-only. Only deterministic safety is enforced here: user lock, privacy policy, quota exhaustion.
          if (lock) {
            const d = decide(store, { sessionID, providerID, profile, current: requestRef, kind: "primary", settings: cfg.settings, pressure, mode: cfg.mode, workMode, workModeState: qv.adaptiveState, lock, bypassHysteresis: true });
            if (d.chosen && d.chosen.providerID === providerID && !sameModel(d.chosen, requestRef)) {
              event.model = { providerID: d.chosen.providerID, id: d.chosen.id, ...(d.chosen.variant ? { variant: d.chosen.variant } : {}) };
              logDecision(store, { ...d, auto: false, changed: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: true, outcome: "lock_enforced" });
              activeDecision.set(sessionID, { ...d, changed: true, auto: false, verified: true, actual: d.chosen });
            }
            return;
          }
          const model = store.getModel(requestRef.providerID, requestRef.id);
          const privacyViolation = !model || !privacyAllowsLocal(model.policyClass, profile.privacy);
          if (privacyViolation) {
            const d = decide(store, { sessionID, providerID, profile, current: requestRef, kind: "primary", settings: cfg.settings, pressure, mode: cfg.mode, workMode, workModeState: qv.adaptiveState, lock: null, bypassHysteresis: true });
            if (d.chosen && d.chosen.providerID === providerID && !sameModel(d.chosen, requestRef)) {
              event.model = { providerID: d.chosen.providerID, id: d.chosen.id, ...(d.chosen.variant ? { variant: d.chosen.variant } : {}) };
              logDecision(store, { ...d, auto: false, changed: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: true, outcome: "privacy_enforced" });
            }
          } else if ((workMode === "FREE" || pressure === "exhausted") && !model.free) {
            const d = decide(store, { sessionID, providerID, profile, current: requestRef, kind: "primary", settings: cfg.settings, pressure, mode: cfg.mode, workMode: "FREE", workModeState: qv.adaptiveState, lock: null, bypassHysteresis: true });
            if (d.chosen && d.chosen.providerID === providerID && !sameModel(d.chosen, requestRef)) {
              event.model = { providerID: d.chosen.providerID, id: d.chosen.id, ...(d.chosen.variant ? { variant: d.chosen.variant } : {}) };
              logDecision(store, { ...d, auto: false, changed: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: true, outcome: "quota_fallback" });
            }
          }
          return;
        }

        // 1) Enforce a valid active decision (in-memory or DB-backed for multi-instance locations) when it belongs to the same provider.
        const activeChosen = active?.chosen ?? dbLastRef;
        if (activeChosen && activeChosen.providerID === providerID) {
          const model = store.getModel(activeChosen.providerID, activeChosen.id);
          if (model && refExists(model, activeChosen.variant)) {
            const rej = eligibilityRejectReason(store, model, { mode: cfg.mode, pressure, workMode, settings: cfg.settings, privacy: profile.privacy, profile, allowTrainOnData: cfg.settings.allowTrainOnDataModels });
            if (!rej) {
              event.model = { providerID: activeChosen.providerID, id: activeChosen.id, ...(activeChosen.variant ? { variant: activeChosen.variant } : {}) };
              return;
            }
          }
        }

        // 2) Same-provider deterministic decision (fallback enforcement / child sessions / resumed sessions).
        if (info.parentID && !activeChosen) {
          profile = childProfile(info, cfg);
        }
        const decision = decide(store, {
          sessionID,
          providerID,
          profile,
          current: requestRef,
          kind: "primary",
          settings: cfg.settings,
          pressure,
          mode: info.parentID ? roleMode(info.agent, cfg.mode) : cfg.mode,
          workMode,
          workModeState: qv.adaptiveState,
          lock,
          recoveryFailedKeys: getRecoveryChain(sessionID).length ? getRecoveryChain(sessionID) : undefined,
          bypassHysteresis: true,
        });
        if (decision.blocked && !decision.chosen && workMode === "FREE") {
          const id = logDecision(store, { ...decision, auto: true, changed: false }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "blocked_free_resolve" });
          if (id) store.audit("blocked_free_resolve", { reason: decision.reason }, sessionID, info.projectDir, formatModelSpec(requestRef));
        }
        if (decision.chosen) {
          const ref = decision.chosen;
          const changed = !sameModel(ref, requestRef);
          event.model = { providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}) };
          if (changed || !activeChosen) {
            const id = logDecision(store, { ...decision, auto: true, changed }, {
              sessionID,
              parentSessionID: info.parentID,
              agent: info.agent,
              projectDir: info.projectDir,
              verifiedSwitch: true,
              outcome: changed ? "resolved_override" : "resolved_keep",
            });
            activeDecision.set(sessionID, { ...decision, changed, auto: true, decisionId: id, verified: true, actual: ref });
          }
        }
      }

      async function resolveAuxModel(event: any): Promise<void> {
        const sessionID: string = event.sessionID;
        const info = await getSessionInfo(sessionID);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        if (!cfg.autoRouting || !cfg.settings.routeAux || cfg.lock) return;
        const qv = await quotaView(cfg, sessionID);
        if (qv.effectivePressure === "exhausted") return;
        const requestRef = toRef(event.model);
        if (!requestRef) return;
        const aux = cfg.settings.auxModels;
        const spec = event.kind === "title" ? aux.title : event.kind === "summary" ? aux.summary : event.kind === "compaction" ? aux.compaction : aux.generate;
        if (!spec) return;
        let ref: ModelRef;
        try {
          ref = parseModelSpec(spec);
        } catch {
          return;
        }
        if (ref.providerID !== requestRef.providerID) return;
        const model = store.getModel(ref.providerID, ref.id);
        if (!model || !model.enabled || !refExists(model, ref.variant)) return;
        const priv = sessionPrivacy(cfg, sessionID);
        if (!privacyAllowsLocal(model.policyClass, priv)) return;
        const auxProfile = defaultProfile({ category: "completion", difficulty: 1, privacy: priv, estimatedOutputTokens: 1024 });
        let targetRef: ModelRef = ref;
        // Master-overhead minimization: in ECONOMY/CRITICAL/FREE prefer a free or cheapest eligible same-provider
        // auxiliary model for title/summary/compaction instead of spending the paid master on routine work.
        if (qv.workMode !== "NORMAL") {
          const cands = workerModelCandidates(store, auxProfile, cfg.settings, { mode: cfg.mode, pressure: qv.effectivePressure, workMode: qv.workMode, preferFree: true });
          const pick = cands.find((c) => c.ref.providerID === requestRef.providerID);
          if (!pick) return;
          targetRef = pick.ref;
        } else if (!model.free && !workModeAllowsPaid(qv.workMode, auxProfile, cfg.settings)) {
          return;
        }
        if (sameModel(targetRef, requestRef)) return;
        event.model = { providerID: targetRef.providerID, id: targetRef.id, ...(targetRef.variant ? { variant: targetRef.variant } : {}) };
        const key = `${sessionID}:${event.kind}`;
        const last = auxRecent.get(key) ?? 0;
        if (Date.now() - last > 60_000) {
          auxRecent.set(key, Date.now());
          store.insertDecision({
            sessionID,
            parentSessionID: info.parentID,
            agent: info.agent,
            kind: event.kind,
            privacy: priv,
            mode: cfg.mode,
            model: targetRef,
            previous: requestRef,
            outcome: "aux_override",
            reason: `aux policy ${event.kind} (${qv.workMode}) -> ${formatModelSpec(targetRef)}`,
            auto: true,
            verifiedSwitch: true,
          });
        }
      }

      function privacyAllowsLocal(policy: string, privacy: PrivacyClass): boolean {
        if (privacy === "public" || privacy === "synthetic") return true;
        if (privacy === "private") return policy === "zero_retention" || policy === "retained_no_train";
        return policy === "zero_retention";
      }

      async function handleFailure(sessionID: string, error: any): Promise<void> {
        try {
          const info = await getSessionInfo(sessionID, true);
          if (isInternalMetadataSession(info)) return;
          const cfg = effectiveConfig(store, info.projectDir, sessionID);
          // Internal/probe/benchmark/off sessions must never trigger recovery switches.
          if (cfg.routingMode === "off") return;
          const fc = classifyProviderError(error);
          const eventKey = `${info.model ? formatModelSpec(info.model) : "?"}|${fc.code}|${truncate(error?.message ?? String(error), 120)}`;
          if (!claimFailureEvent(sessionID, eventKey)) return;
          store.audit("execution_failed", { code: fc.code, providerError: !!fc.providerError, quota: !!fc.quota, rateLimit: !!fc.rateLimit, message: truncate(error?.message ?? String(error)) }, sessionID, info.projectDir, formatModelSpec(info.model));
          store.insertRuntimeSignal({ sessionID, agent: info.agent, providerID: info.model?.providerID, modelID: info.model?.id, variant: info.model?.variant, finish: `failed:${fc.code}`, meta: { code: fc.code, type: error?.type, status: error?.status } });
          store.releaseClaimsForSession(sessionID);
          store.releaseReservationsForSession(sessionID);
          if (fc.quota) {
            await quota.snapshot({ refresh: true }).catch(() => undefined);
            const qv = await quotaView(cfg, sessionID);
            if (qv.workMode === "FREE" && info.model && !store.getModel(info.model.providerID, info.model.id)?.free) {
              const active = activeDecision.get(sessionID);
              const priv = sessionPrivacy(cfg, sessionID);
              const profile = active?.profile ?? lastProfileFromDb(sessionID, priv);
              const failedKey = `${info.model.providerID}/${info.model.id}`;
              const chain = Array.from(new Set([...getRecoveryChain(sessionID), failedKey]));
              const metaNow = getSessionMeta(sessionID);
              const failedVariants = { ...(metaNow.failedVariants ?? {}), ...(info.model.variant ? { [failedKey]: info.model.variant } : {}) };
              const chainWithVariants = chain.map((k) => failedVariants[k] ? `${k}#${failedVariants[k]}` : k);
              const decision = decide(store, {
                sessionID,
                providerID: info.model.providerID,
                profile,
                current: info.model,
                kind: "primary",
                settings: cfg.settings,
                pressure: qv.effectivePressure,
                mode: cfg.mode,
                workMode: "FREE",
                workModeState: qv.adaptiveState,
                lock: cfg.lock?.ref ?? null,
                recoveryFailedKeys: chainWithVariants,
                bypassHysteresis: true,
              });
              if (decision.chosen && !sameModel(decision.chosen, info.model)) {
                updateSessionMeta(sessionID, { recoveryFailedKeys: chain, failedVariants });
                store.insertAdaptiveTransition({ kind: "recovery", sessionID, fromState: formatModelSpec(info.model), toState: formatModelSpec(decision.chosen), reason: `quota exhaustion -> ${qv.workMode} fallback: ${decision.reason}`, costUsd: Number(decision.transitionCostUsd ?? 0), meta: { failureCode: fc.code, action: "switch_free_model" } });
                await persistAndApply(sessionID, info, { ...decision, reason: `failure recovery (${fc.code}) action=switch_free_model: ${decision.reason}` }, { outcome: "failure_recovery" });
              } else if (qv.workMode === "FREE") {
                await saveBlockedCheckpoint(sessionID, info, `quota exhausted and no eligible free fallback (${decision.reason})`, { workMode: qv.workMode, failureCode: fc.code });
              }
            }
            return;
          }
          if (fc.providerError && fc.code !== "rate_limit" && fc.code !== "timeout" && !(Number(error?.status) >= 500) && info.model) {
            store.setModelHealth(info.model.providerID, info.model.id, Date.now() + 30 * 60_000, fc.code);
          }
          if (fc.providerError && fc.code !== "rate_limit" && fc.code !== "timeout" && info.model) {
            const active = activeDecision.get(sessionID);
            const priv = sessionPrivacy(cfg, sessionID);
            const profile = active?.profile ?? lastProfileFromDb(sessionID, priv);
            const qv = await quotaView(cfg, sessionID);
            const failedKey = `${info.model.providerID}/${info.model.id}`;
            const chain = Array.from(new Set([...getRecoveryChain(sessionID), failedKey]));
            const metaNow = getSessionMeta(sessionID);
            const failedVariants = { ...(metaNow.failedVariants ?? {}), ...(info.model.variant ? { [failedKey]: info.model.variant } : {}) };
            const chainWithVariants = chain.map((k) => failedVariants[k] ? `${k}#${failedVariants[k]}` : k);
            const signature = classifyFailureSignature(error?.message ?? String(error));
            const currentModel = store.getModel(info.model.providerID, info.model.id);
            const higher = !!currentModel && (currentModel.variants ?? []).some((v) => v !== info.model?.variant);
            const paidAllowed = !!currentModel && (currentModel.free || workModeAllowsPaid(qv.workMode, profile, cfg.settings));
            const plan = planRecovery({
              failureCode: fc.code,
              signature,
              failedVariant: info.model.variant,
              workMode: qv.workMode,
              profile,
              failedAttempts: chain.length,
              maxAttempts: Math.max(1, cfg.settings.maxRetries + 1),
              higherEffortAvailable: higher,
              effortEscalationEnabled: cfg.settings.effortEscalationEnabled,
              freeCandidatesAvailable: store.listModels().some((m) => m.free && m.enabled),
              paidAllowedByMode: paidAllowed,
              hasCheckpoint: true,
              independentAlternativeAvailable: false,
              criticalPaidMinDifficulty: cfg.settings.criticalPaidMinDifficulty,
            });
            const firstAction = plan[0];
            store.insertAdaptiveTransition({ kind: "recovery", sessionID, fromState: formatModelSpec(info.model), toState: firstAction?.action ?? "none", reason: `failure recovery (${fc.code}/${signature}): ${firstAction?.rationale ?? "no plan"}`, costUsd: 0, meta: { failureCode: fc.code, signature, workMode: qv.workMode, action: firstAction?.action ?? null, plannedActions: plan.map((p) => p.action), failedAttempts: chain.length } });
            if (firstAction?.action === "block_safe_checkpoint") {
              await saveBlockedCheckpoint(sessionID, info, `${fc.code}/${signature}: ${firstAction.rationale}`, { workMode: qv.workMode, failureCode: fc.code, signature });
              return;
            }
            const decision = decide(store, {
              sessionID,
              providerID: info.model.providerID,
              profile,
              current: info.model,
              kind: "primary",
              settings: cfg.settings,
              pressure: qv.effectivePressure,
              mode: cfg.mode,
              workMode: qv.workMode,
              workModeState: qv.adaptiveState,
              lock: cfg.lock?.ref ?? null,
              recoveryFailedKeys: chainWithVariants,
              recoverySignature: fc.providerError ? undefined : signature,
              bypassHysteresis: true,
            });
            if (decision.chosen && !sameModel(decision.chosen, info.model)) {
              updateSessionMeta(sessionID, { recoveryFailedKeys: chain, failedVariants, lastRecoverySignature: signature, lastRecoveryAt: Date.now() });
              await persistAndApply(sessionID, info, { ...decision, reason: `failure recovery (${fc.code}) action=${firstAction?.action ?? "model_switch"} signature=${signature}: ${decision.reason}` }, { outcome: "failure_recovery" });
            } else if (decision.blocked) {
              await saveBlockedCheckpoint(sessionID, info, `recovery failed: ${decision.reason}`, { workMode: qv.workMode, failureCode: fc.code, signature });
            }
          }
        } catch (err) {
          store.audit("failure_handler_error", { error: truncate(String(err)) }, sessionID);
        }
      }

      /** Default master within the session's own provider (cross-provider session switches are not supported by OpenCode). */
      function defaultRefForProvider(settings: EffectiveConfig["settings"], current: ModelRef): ModelRef | null {
        const def = defaultMasterRef(settings);
        if (def.providerID === current.providerID) return def;
        if (current.providerID === "opencode") {
          const m = store.getModel("opencode", "deepseek-v4.1-flash-free");
          if (m && m.enabled) {
            const v = chooseVariant(m, 2);
            return { providerID: m.providerID, id: m.modelID, ...(v ? { variant: v } : {}) };
          }
        }
        return null;
      }

      async function restoreDefaultOnIdle(sessionID: string, background: any[]): Promise<void> {
        try {
          const info = await getSessionInfo(sessionID, true);
          if (info.parentID) return;
          const cfg = effectiveConfig(store, info.projectDir, sessionID);
          if (cfg.routingMode !== "enforce" || !cfg.settings.restoreOnIdle || cfg.lock) return;
          if (Array.isArray(background) && background.length > 0) return;
          if (!info.model) return;
          // Multi-instance safe: rely on the persisted last decision, not on per-instance memory.
          const lastRow = store.lastPrimaryDecision(sessionID);
          const active = activeDecision.get(sessionID);
          const routed = !!active || !!(lastRow && isEnforcedOutcome(lastRow.outcome));
          if (!routed) return;
          const qv = await quotaView(cfg, sessionID);
          if (qv.effectivePressure === "exhausted") return;
          const priv = sessionPrivacy(cfg, sessionID);
          const profile = active?.profile ?? (lastRow?.category ? profileFromTaskMeta({ category: lastRow.category, difficulty: Number(lastRow.difficulty ?? 2), privacy: priv }) : lastProfileFromDb(sessionID, priv));
          let def = defaultRefForProvider(cfg.settings, info.model);
          if (def) {
            const candidate = store.getModel(def.providerID, def.id);
            if (!candidate || !candidate.enabled || !refExists(candidate, def.variant) || !privacyAllowsLocal(candidate.policyClass, priv) || (!candidate.free && !workModeAllowsPaid(qv.workMode, profile, cfg.settings))) {
              def = null;
            }
          }
          if (!def) {
            // In FREE/ECONOMY/CRITICAL work modes (or when the general master is not allowed), restore to the best eligible model for this provider.
            const fallback = decide(store, {
              sessionID, providerID: info.model.providerID, profile, current: info.model, kind: "primary",
              settings: cfg.settings, pressure: qv.effectivePressure, mode: cfg.mode, workMode: qv.workMode, workModeState: qv.adaptiveState,
              lock: null, bypassHysteresis: true,
            });
            if (fallback.blocked || !fallback.chosen) return;
            def = fallback.chosen;
          }
          if (sameModel(info.model, def)) {
            activeDecision.delete(sessionID);
            return;
          }
          const model = store.getModel(def.providerID, def.id);
          if (!model || !model.enabled || !refExists(model, def.variant)) return;
          const res = await serializeSwitch(sessionID, async () => {
            const r = await applySwitch(sessionID, def!);
            let handoffChars = 0;
            if (r.verified) {
              try {
                const h = handoffForSwitch(store, sessionID, info.model, r.actual ?? def!, `idle restore to default ${formatModelSpec(def)}`, cfg.settings.handoffMaxTokens);
                handoffChars = h.handoff.length;
                updateSessionMeta(sessionID, { lastHandoff: { at: Date.now(), from: formatModelSpec(info.model), to: formatModelSpec(r.actual ?? def), chars: handoffChars } });
                await setHandoff(sessionID, h.handoff);
                const fromModel = info.model ? store.getModel(info.model.providerID, info.model.id) : undefined;
                const toModel = def ? store.getModel(def.providerID, def.id) : undefined;
                const costUsd = fromModel && toModel ? transitionCostUsdFor(fromModel, toModel, profile.contextTokens ?? 0) : 0;
                store.insertAdaptiveTransition({ kind: "master", sessionID, fromState: formatModelSpec(info.model), toState: formatModelSpec(def), reason: "idle restore to default/eligible master", costUsd, meta: { outcome: "idle_restore", workMode: qv.workMode, handoffChars } });
                store.audit("master_switch", { from: formatModelSpec(info.model), to: formatModelSpec(def), costUsd, workMode: qv.workMode, reason: "idle_restore", handoffChars }, sessionID, info.projectDir, formatModelSpec(def));
              } catch {}
            }
            return r;
          });
          const decision: RoutingDecision = {
            kind: "primary",
            chosen: def,
            previous: info.model,
            changed: true,
            auto: true,
            locked: false,
            mode: cfg.mode,
            workMode: qv.workMode,
            pressure: qv.effectivePressure,
            profile,
            reason: `idle restore to default ${formatModelSpec(def)} after task completion (was ${formatModelSpec(info.model)})`,
            scores: [],
            verified: res.verified,
            actual: res.actual,
          };
          logDecision(store, decision, { sessionID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: res.verified, outcome: res.verified ? "idle_restore" : "idle_restore_unverified" });
          clearRecoveryChain(sessionID);
          activeDecision.delete(sessionID);
        } catch (err) {
          store.audit("idle_restore_error", { error: truncate(String(err)) }, sessionID);
        }
      }

      // ---------------- role agents (dynamic registration via agent transform) ----------------
      try {
        await ctx.agent.transform((editor) => {
          for (const role of ROLE_DEFINITIONS) {
            editor.update(role.id, (agent: any) => {
              agent.description = role.description;
              agent.mode = "subagent";
              agent.hidden = false;
              agent.color = role.color;
              agent.steps = role.steps;
              agent.instructions = role.instructions;
              agent.permissions = role.permissions;
            });
          }
        });
      } catch (error) {
        store.audit("agent_registration_failed", { error: truncate(String(error)) });
      }

      // ---------------- tools ----------------
      await ctx.tool.transform((tools) => {
        const add = (tool: any) => tools.add(tool as any);
        add({
          name: "route_model",
          description: "Model Router: switch this session's master model. target: 'default' (Muse Ember 1.1 general master), 'deep' (DeepSeek Flash #max specialist/temporary master), 'muse' (Muse Ember general master), 'cheap', 'free' (FREE work mode), 'pro' (needs eligibility), 'recover' (best failure-cause-aware complementarity recovery) or an explicit 'provider/model[#variant]'. Deterministic privacy/quota rules are still enforced.",
          input: {
            type: "object",
            properties: {
              target: { type: "string", minLength: 1 },
              reason: { type: "string" },
            },
            required: ["target"],
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: async (input: { target: string; reason?: string }, executionContext: { sessionID: string }) => {
            try {
              return { content: await runRouteModelTool(input, executionContext.sessionID) };
            } catch (error) {
              return { content: `route_model error: ${truncate(String(error))}` };
            }
          },
        });
        add({
          name: "route_status",
          description: "Model Router: show current session model, routing mode, privacy class, lock, quota pressure and last decision.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options: { codemode: false },
          execute: async (_input: any, executionContext: { sessionID: string }) => {
            try {
              return { content: await runRouteStatusTool(executionContext.sessionID) };
            } catch (error) {
              return { content: `route_status error: ${truncate(String(error))}` };
            }
          },
        });
        add({
          name: "route_explain",
          description: "Model Router: explain the last routing decision (or a specific decisionId) for this session: why this model was chosen, scores and quota pressure.",
          input: {
            type: "object",
            properties: { decisionId: { type: "integer", minimum: 1 } },
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: async (input: { decisionId?: number }, executionContext: { sessionID: string }) => {
            try {
              return { content: runRouteExplainTool(executionContext.sessionID, input?.decisionId) };
            } catch (error) {
              return { content: `route_explain error: ${truncate(String(error))}` };
            }
          },
        });
        add({
          name: "route_quota",
          description: "Model Router: show OpenCode Go rolling/weekly/monthly usage meters, pressure, remaining estimate, reserve and active reservations.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options: { codemode: false },
          execute: async (_input: any, executionContext: { sessionID: string }) => {
            try {
              const info = await getSessionInfo(executionContext.sessionID);
              const cfg = effectiveConfig(store, info.projectDir, executionContext.sessionID);
              const v = await quotaView(cfg, executionContext.sessionID);
              return { content: `${quotaSummaryText(v)}\nwork mode: ${v.workMode} — ${describeWorkMode(v.workMode)}\n${adaptiveStateSummary(v.adaptiveState, cfg.settings.adaptiveModes)}` };
            } catch (error) {
              return { content: `route_quota error: ${truncate(String(error))}` };
            }
          },
        });
        add({
          name: "route_optimization",
          description: "Model Router V5 / Tokonom Adaptive Optimization Controller: show the deterministic token/context/skill/tool/compression/cache plan for this session (model/reasoning/quota stay owned by Model Router; Tokonom project is not modified).",
          input: { type: "object", properties: { refresh: { type: "boolean" } }, additionalProperties: false },
          options: { codemode: false },
          execute: async (input: { refresh?: boolean }, executionContext: { sessionID: string }) => {
            try {
              return { content: await runRouteOptimizationTool(executionContext.sessionID, !!input?.refresh) };
            } catch (error) {
              return { content: `route_optimization error: ${truncate(String(error))}` };
            }
          },
        });
        add({
          name: "route_worker",
          description: "Model Router: delegate a read-only subtask to an isolated worker session that may run on a cheaper or different-provider model (for example an accessible free model in public/synthetic projects) WITHOUT changing this session's model or provider. The worker returns its final report as this tool's result; verify its claims yourself. Allowed roles: mr-researcher, mr-repo-analyst, mr-planner, mr-verifier, mr-alt-solver, mr-security-reviewer. Uses the official OpenCode session API with privacy, quota and health checks.",
          input: {
            type: "object",
            properties: {
              prompt: { type: "string", minLength: 1 },
              role: { type: "string" },
              description: { type: "string" },
              model: { type: "string" },
              timeoutSec: { type: "integer", minimum: 10, maximum: 300 },
            },
            required: ["prompt"],
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: async (input: { prompt: string; role?: string; description?: string; model?: string; timeoutSec?: number }, executionContext: { sessionID: string }) => {
            try {
              return { content: await runRouteWorkerTool(input, executionContext.sessionID) };
            } catch (error) {
              return { content: `route_worker error: ${truncate(String(error))}` };
            }
          },
        });
      });

      async function runRouteStatusTool(sessionID: string): Promise<string> {
        const info = await getSessionInfo(sessionID, true);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        const v = await quotaView(cfg, sessionID);
        const st = store.getSessionState(sessionID);
        const last = activeDecision.get(sessionID) ?? store.lastDecision(sessionID);
        const lines = [
          `model: ${formatModelSpec(info.model)} | agent: ${info.agent ?? "?"} | session: ${sessionID}${info.parentID ? ` (child of ${info.parentID})` : ""}`,
          `general master: ${formatModelSpec(defaultMasterRef(cfg.settings))} | specialist master: ${cfg.settings.defaultProvider}/deepseek-v4.1-flash | free master candidate: opencode-go/subq-savant-1.4-free`,
          `mode: ${cfg.mode} | work mode: ${v.workMode} (${describeWorkMode(v.workMode)}) | override: ${cfg.settings.workModeOverride}`,
          `autoRouting: ${cfg.autoRouting} | privacy: ${sessionPrivacy(cfg, sessionID)}${cfg.overridePath ? ` | project override: ${cfg.overridePath}` : ""}`,
          `lock: ${cfg.lock ? `${formatModelSpec(cfg.lock.ref)} (${cfg.lock.source})` : "none"}`,
          `quota: ${quotaSummaryText(v)}`,
          `adaptive: ${adaptiveStateSummary(v.adaptiveState, cfg.settings.adaptiveModes)}`,
          `last decision: ${last ? `#${last.id ?? last.decision_id ?? "?"} ${last.reason ?? ""}` : "none"}`,
        ];
        if (st?.agent && !info.agent) lines.push(`state agent: ${st.agent}`);
        return lines.join("\n");
      }

      async function runRouteOptimizationTool(sessionID: string, refresh = false): Promise<string> {
        const info = await getSessionInfo(sessionID, true);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        let row: any = null;
        if (!refresh) row = store.db.get<any>("SELECT * FROM optimization_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 1", [sessionID]);
        if (!row) {
          const active = activeDecision.get(sessionID);
          const lastRow = store.lastPrimaryDecision(sessionID);
          const chosen = active?.chosen ?? (lastRow?.model_id ? { providerID: lastRow.provider_id, id: lastRow.model_id, ...(lastRow.variant ? { variant: lastRow.variant } : {}) } : info.model);
          const profile = active?.profile ?? (lastRow?.category ? profileFromTaskMeta({ category: lastRow.category, difficulty: Number(lastRow.difficulty ?? 2), privacy: (lastRow.privacy as PrivacyClass) ?? sessionPrivacy(cfg, sessionID) }) : lastProfileFromDb(sessionID, sessionPrivacy(cfg, sessionID)));
          if (!chosen) return "No optimization plan yet: no active model/decision for this session.";
          const synthetic: RoutingDecision = { kind: "primary", chosen, previous: info.model, changed: false, auto: false, locked: false, mode: cfg.mode, pressure: "normal", profile, workMode: (cfg.settings.workModeOverride !== "auto" ? cfg.settings.workModeOverride : (loadAdaptiveState(store)?.mode ?? "NORMAL")), reason: "optimization preview", scores: [] };
          const plan = computeAndStoreOptimizationPlan(sessionID, info, cfg, synthetic);
          if (!plan) return "Optimization plan could not be computed.";
          row = store.db.get<any>("SELECT * FROM optimization_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 1", [sessionID]);
        }
        if (!row) return "No optimization plan recorded for this session yet.";
        let plan: any = {};
        try { plan = row.plan_json ? JSON.parse(row.plan_json) : {}; } catch {}
        return [
          `Optimization plan #${row.id} | mode=${cfg.settings.tokonomControllerMode} | policy=${row.policy_key} | model=${row.model_key}${row.variant ? "#" + row.variant : ""} | profile=${row.profile ?? "?"}`,
          `task: category=${row.category ?? "?"} difficulty=${row.difficulty ?? "?"} context=${row.context_tokens ?? 0} | workMode=${row.work_mode ?? "?"}`,
          `skills: ${plan.skillPolicy?.mode ?? "?"} (${(plan.skillPolicy?.skills ?? []).map((s: any) => `${s.id}:${s.variant}`).join(", ") || "none"}) | repoMap=${plan.repoMap?.enabled ? "targeted" : "off"} | chisle=${plan.compression?.chisle ? "on" : "off"} | compactionMask=${plan.compaction?.mask ? "on" : "off"}`,
          `tools: catalog=${plan.toolPolicy?.catalog ?? "?"} mcp=${plan.toolPolicy?.mcp ?? "?"} codeMode=${plan.toolPolicy?.codeMode ?? false} | context=${plan.contextPolicy?.mode ?? "?"} | cache avoidSwitch=${plan.cachePolicy?.avoidModelSwitch ?? false}`,
          `fallback: ${plan.fallbackPlan?.reason ?? "n/a"}`,
          `preview Tokonom options (NOT applied): ${JSON.stringify(tokonomPluginOptionsForPlan(plan))}`,
          `reasons: ${(plan.reasons ?? []).join(" | ")}`,
        ].join("\n");
      }

      function runRouteExplainTool(sessionID: string, decisionId?: number): string {
        let row: any;
        if (decisionId) row = store.db.get<any>("SELECT * FROM route_decisions WHERE id = ?", [decisionId]);
        else row = store.lastDecision(sessionID);
        if (!row) return "No routing decision recorded for this session yet.";
        const scores: any[] = row.scores_json ? JSON.parse(row.scores_json) : [];
        const lines = [
          `decision #${row.id} at ${new Date(Number(row.created_at)).toISOString()} — ${row.kind}${row.outcome ? ` (${row.outcome})` : ""}`,
          `model: ${row.provider_id}/${row.model_id}${row.variant ? "#" + row.variant : ""} | previous: ${row.previous_model_json ? formatModelSpec(JSON.parse(row.previous_model_json)) : "none"}`,
          `profile: category=${row.category ?? "?"} difficulty=${row.difficulty ?? "?"} privacy=${row.privacy ?? "?"} mode=${row.mode ?? "?"} pressure=${row.quota_json ? (JSON.parse(row.quota_json).pressure ?? "?") : "?"}`,
          `reason: ${row.reason ?? ""}`,
        ];
        if (scores.length) {
          lines.push("scores:");
          for (const s of scores.slice(0, 6)) lines.push(`  - ${s.model}: score=${s.score} quality=${s.quality} costPenalty=${s.costPenalty} prior=${s.prior} n=${s.n}`);
        }
        return lines.join("\n");
      }

      async function runRouteModelTool(input: { target: string; reason?: string }, sessionID: string): Promise<string> {
        const info = await getSessionInfo(sessionID, true);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        const qv = await quotaView(cfg, sessionID);
        const pressure = qv.effectivePressure;
        const priv = sessionPrivacy(cfg, sessionID);
        const active = activeDecision.get(sessionID);
        let profile: TaskProfile = active?.profile ?? promptMeta.get(sessionID)?.profile ?? lastProfileFromDb(sessionID, priv);
        profile = { ...profile, privacy: mostRestrictive(profile.privacy, priv), contextTokens: await getContextTokens(sessionID) };
        const target = String(input.target ?? "").trim();
        if (!target) return "route_model: target is required.";
        const lock = cfg.lock?.ref ?? null;
        const sessionProvider = info.model?.providerID ?? cfg.settings.defaultProvider;
        const base = { sessionID, kind: "primary" as const, settings: cfg.settings, pressure, mode: cfg.mode, workMode: qv.workMode, workModeState: qv.adaptiveState, profile, current: info.model };

        if (lock) {
          // User locks are hard: only an explicit request to the locked model is allowed.
          const spec = target === "default" || target === "muse" ? defaultMasterRef(cfg.settings) : target;
          const allowByAlias = target === "recover" || target === "free" || target === "cheap";
          if (!allowByAlias) {
            try {
              const ref = typeof spec === "string" ? parseModelSpec(spec) : spec;
              if (!sameModel(ref, lock)) return `route_model rejected: session/project is locked to ${formatModelSpec(lock)}. Unlock with 'mr unlock' or /model manually.`;
            } catch {}
          } else {
            return `route_model rejected: locked to ${formatModelSpec(lock)}.`;
          }
        }

        let decision: RoutingDecision | null = null;
        let explicit: ModelRef | null = null;

        if (target === "recover") {
          const activeFailed = active?.chosen ?? info.model;
          const failedSpec = activeFailed ? `${activeFailed.providerID}/${activeFailed.id}${activeFailed.variant ? "#" + activeFailed.variant : ""}` : "";
          const chain = Array.from(new Set([...getRecoveryChain(sessionID), ...(failedSpec ? [failedSpec] : [])]));
          const meta = getSessionMeta(sessionID);
          decision = decide(store, { ...base, providerID: sessionProvider, kind: "primary", recoveryFailedKeys: chain.length ? chain : undefined, recoverySignature: meta.lastRecoverySignature ?? undefined, bypassHysteresis: true, lock: lock ?? undefined, profile: { ...profile } });
        } else if (target === "free") {
          decision = decide(store, { ...base, providerID: sessionProvider, mode: "free-only", workMode: "FREE", bypassHysteresis: true, lock: lock ?? undefined });
        } else if (target === "cheap") {
          decision = decide(store, { ...base, providerID: sessionProvider, mode: "cheap-first", bypassHysteresis: true, lock: lock ?? undefined });
        } else if (target === "default") {
          explicit = defaultMasterRef(cfg.settings);
        } else if (target === "muse") {
          explicit = { providerID: "opencode-go", id: "muse-ember-1.1", variant: "medium" };
        } else if (target === "deep") {
          explicit = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" };
        } else if (target === "pro") {
          explicit = { providerID: "opencode-go", id: "deepseek-v4-pro", variant: "max" };
        } else {
          try {
            explicit = parseModelSpec(target);
          } catch (error) {
            return `route_model: ${truncate(String(error))}`;
          }
        }

        if (explicit) {
          if (info.model && explicit.providerID !== info.model.providerID) {
            return `route_model rejected: cross-provider session switch is not supported (session uses ${info.model.providerID}, target ${explicit.providerID}). Start a new session with --model ${formatModelSpec(explicit)} or choose a same-provider target.`;
          }
          const model = store.getModel(explicit.providerID, explicit.id);
          if (!model || !model.enabled) return `route_model rejected: unknown or disabled model ${formatModelSpec(explicit)}.`;
          if (!refExists(model, explicit.variant)) return `route_model rejected: invalid variant '${explicit.variant ?? ""}' for ${explicit.providerID}/${explicit.id} (available: ${model.variants.join(", ") || "none"}).`;
          const rej = eligibilityRejectReason(store, model, { mode: cfg.mode, pressure, workMode: qv.workMode, settings: cfg.settings, privacy: profile.privacy, profile, allowTrainOnData: cfg.settings.allowTrainOnDataModels });
          if (rej) return `route_model rejected: ${formatModelSpec(explicit)} — ${rej}.`;
          const prev = info.model;
          decision = {
            sessionID,
            kind: "primary",
            chosen: explicit,
            previous: prev,
            changed: !sameModel(explicit, prev),
            auto: false,
            locked: false,
            mode: cfg.mode,
            workMode: qv.workMode,
            profile,
            pressure,
            reason: `explicit tool request${input.reason ? ` (${truncate(input.reason, 120)})` : ""}: ${target}`,
            scores: [],
          };
        }

        if (!decision || !decision.chosen) {
          const why = decision?.reason ?? "no eligible model for the requested target";
          if (decision?.blocked) {
            await saveBlockedCheckpoint(sessionID, info, why, { workMode: qv.workMode, target });
            return `route_model BLOCKED: ${why}`;
          }
          return `route_model: could not route to '${target}'. ${why}`;
        }
        if (sameModel(decision.chosen, info.model)) {
          if (cfg.routingMode === "enforce") activeDecision.set(sessionID, { ...decision, decisionId: undefined });
          return `Already on ${formatModelSpec(info.model)}. ${decision.reason}`;
        }
        if (cfg.routingMode === "shadow") {
          logDecision(store, { ...decision, auto: false, changed: true }, { sessionID, parentSessionID: info.parentID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "shadow_tool_recommendation", virtual: true });
          return `shadow mode: recommendation only — would route to ${formatModelSpec(decision.chosen)} (previous ${formatModelSpec(info.model)}); no switch applied. Switch routingMode to enforce (or advise) to allow changes. ${decision.reason}`;
        }
        const applied = await persistAndApply(sessionID, info, { ...decision, auto: false }, { outcome: "manual_tool" });
        const verifiedText = applied.verified ? "verified" : "NOT VERIFIED";
        return `Routed to ${formatModelSpec(applied.chosen)} (previous ${formatModelSpec(info.model)}) — switch ${verifiedText}. ${applied.reason}`;
      }

      async function waitForWorkerSession(sid: string, timeoutMs: number): Promise<boolean> {
        const startedAt = Date.now();
        const waitFn = (ctx.session as any).wait;
        if (typeof waitFn === "function") {
          let timer: any;
          let waited = false;
          try {
            waited = await Promise.race([
              Promise.resolve().then(() => waitFn({ sessionID: sid })).then(() => true).catch(() => false),
              new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
          if (waited) return true;
          if (Date.now() - startedAt >= timeoutMs - 50) return false;
          // wait() failed immediately (e.g. signature mismatch in a host version): poll the session info instead.
        }
        const end = Date.now() + Math.max(1000, timeoutMs - (Date.now() - startedAt));
        while (Date.now() < end) {
          try {
            const raw: any = await (ctx.session as any).get({ sessionID: sid });
            const info = raw?.data ?? raw;
            if (info && (["succeeded", "failed", "interrupted"].includes(String(info.outcome ?? "")) || info.time?.idle)) return true;
          } catch {}
          await sleep(500);
        }
        return false;
      }

      async function runRouteWorkerTool(input: { prompt?: string; role?: string; model?: string; description?: string; timeoutSec?: number }, sessionID: string): Promise<string> {
        const info = await getSessionInfo(sessionID, true);
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        if (!cfg.settings.workerDelegationEnabled) return "route_worker disabled: workerDelegationEnabled=false in router settings.";
        if (cfg.routingMode === "shadow") return "route_worker refused: routingMode is shadow (observation only). Switch to enforce/advise/off to delegate workers.";
        const task = String(input?.prompt ?? "").trim();
        if (!task) return "route_worker: prompt is required.";
        const role = String(input?.role ?? "mr-researcher").trim();
        if (!isWorkerRole(role)) return `route_worker: unsupported role '${role}'. Allowed read-only roles: ${WORKER_ROLES.join(", ")}.`;
        const priv = sessionPrivacy(cfg, sessionID);
        const qv = await quotaView(cfg, sessionID);
        const profile = workerProfile(role, priv, Math.min(2000, Math.ceil(task.length / 4)), task.slice(0, 4000));
        let preferred: ModelRef | null = null;
        if (input?.model && String(input.model).trim()) {
          try {
            preferred = parseModelSpec(String(input.model).trim());
          } catch (error) {
            return `route_worker: invalid model '${input.model}': ${truncate(String(error))}`;
          }
          const pm = store.getModel(preferred.providerID, preferred.id);
          if (!pm || !pm.enabled) return `route_worker rejected: unknown or disabled model ${formatModelSpec(preferred)}.`;
          if (preferred.variant && !pm.variants.includes(preferred.variant)) return `route_worker rejected: invalid variant '${preferred.variant}' for ${preferred.providerID}/${preferred.id} (available: ${pm.variants.join(", ") || "none"}).`;
          const rej = eligibilityRejectReason(store, pm, { mode: cfg.mode, pressure: qv.effectivePressure, workMode: qv.workMode, settings: cfg.settings, privacy: priv, profile, allowTrainOnData: cfg.settings.allowTrainOnDataModels });
          if (rej) return `route_worker rejected: ${formatModelSpec(preferred)} — ${rej}.`;
        }
        const candidates = workerModelCandidates(store, profile, cfg.settings, {
          mode: cfg.mode, pressure: qv.effectivePressure, workMode: qv.workMode, preferred, preferFree: true,
        });
        if (!candidates.length) return `route_worker: no eligible worker model for role ${role} (privacy=${priv}, pressure=${qv.effectivePressure}, mode=${cfg.mode}). Parent session model was not changed.`;
        const maxAttempts = Math.max(1, Math.min(3, Number(cfg.settings.workerMaxAttempts) || 2));
        const timeoutMs = Math.max(10, Math.min(300, Number(input?.timeoutSec ?? cfg.settings.workerTimeoutSec ?? 120))) * 1000;
        const keepWorker = !!cfg.settings.workerKeepSessions;
        const promptHash = sha256(task).slice(0, 12);
        const desc = truncate(String(input?.description ?? `${role} worker`), 60);
        const workerPrompt = buildWorkerPrompt(role, task, input?.description);
        const attempted: string[] = [];
        const failures: Array<{ model: string; status: string; errorCode?: string; errorType?: string }> = [];
        const cleanup = async (sid: string): Promise<void> => {
          workerSessionIds.delete(sid);
          try {
            if (!keepWorker) await (ctx.session as any).remove({ sessionID: sid });
          } catch {}
        };

        const seenModels = new Set<string>();
        for (const cand of candidates) {
          if (failures.length >= maxAttempts) break;
          const mk = `${cand.ref.providerID}/${cand.ref.id}`;
          if (seenModels.has(mk)) continue;
          seenModels.add(mk);
          attempted.push(formatModelSpec(cand.ref));
          const started = Date.now();
          const delegationId = store.insertWorkerDelegation({ parentSessionID: sessionID, role, providerID: cand.ref.providerID, modelID: cand.ref.id, variant: cand.ref.variant, promptHash, description: desc, status: "running" });
          let workerSid: string | undefined;
          let reservationId: number | undefined;
          try {
            const created: any = await (ctx.session as any).create({
              title: `worker:${role}: ${desc}`.slice(0, 84),
              agent: role,
              model: { providerID: cand.ref.providerID, id: cand.ref.id, ...(cand.ref.variant ? { variant: cand.ref.variant } : {}) },
              location: { directory: info.projectDir },
              metadata: { modelRouterWorker: true, parentSessionID: sessionID, role },
            });
            workerSid = created?.id ?? created?.data?.id;
            if (!workerSid) throw new Error("worker session create returned no id");
            workerSessionIds.add(workerSid);
            store.updateWorkerDelegation(delegationId, { workerSessionID: workerSid });
            if (!cand.model.free) {
              const est = costFor(cand.model, { input: Math.max(3000, profile.estimatedInputTokens + 2000), output: Math.max(1500, profile.estimatedOutputTokens) }, 0);
              const cap = usableUsd(store, qv.snapshot, cfg.settings);
              const reservation = store.reserve({ sessionID: workerSid, label: `worker:${role}`, modelID: formatModelSpec(cand.ref), estimatedUsd: est, ttlMs: timeoutMs + 60_000, capUsd: cap });
              if (!reservation.ok) {
                store.updateWorkerDelegation(delegationId, { status: "budget_denied", errorClass: "budget_denied", durationMs: Date.now() - started, evidence: `reservation denied est=$${est.toFixed(4)} cap=$${cap.toFixed(2)}` });
                failures.push({ model: formatModelSpec(cand.ref), status: "budget_denied", errorCode: "budget_denied" });
                await cleanup(workerSid);
                continue;
              }
              reservationId = reservation.id;
            }
            await (ctx.session as any).prompt({ sessionID: workerSid, text: workerPrompt });
            const waited = await waitForWorkerSession(workerSid, timeoutMs);
            let winfo: any = null;
            let msgs: any[] = [];
            if (waited) {
              const rawInfo: any = await (ctx.session as any).get({ sessionID: workerSid }).catch(() => null);
              winfo = rawInfo?.data ?? rawInfo;
              const rawCtx: any = await (ctx.session as any).context({ sessionID: workerSid }).catch(() => []);
              msgs = Array.isArray(rawCtx) ? rawCtx : Array.isArray(rawCtx?.data) ? rawCtx.data : [];
            } else {
              try { await (ctx.session as any).interrupt?.({ sessionID: workerSid }); } catch {}
            }
            const parsed = parseSessionTranscript(msgs);
            const durationMs = Date.now() - started;
            const tokens = winfo?.tokens ?? parsed.tokens ?? {};
            const tokensInput = Number(tokens.input ?? tokens.tokensInput ?? 0) || 0;
            const tokensOutput = Number(tokens.output ?? tokens.tokensOutput ?? 0) || 0;
            const outcome = waited ? (winfo?.outcome ?? parsed.outcome) : "timeout";
            const failed = !waited || outcome === "failed" || outcome === "interrupted" || (outcome !== "succeeded" && !parsed.reply);
            if (!failed && parsed.reply) {
              if (reservationId) store.releaseReservation(reservationId);
              store.clearModelHealth(cand.ref.providerID, cand.ref.id);
              store.updateWorkerDelegation(delegationId, { status: "ok", durationMs, tokensInput, tokensOutput, evidence: parsed.reply.slice(0, 800) });
              store.audit("worker_delegation", { role, model: formatModelSpec(cand.ref), free: cand.model.free, status: "ok", durationMs, tokensIn: tokensInput, tokensOut: tokensOutput, workerSession: workerSid, attempts: failures.length + 1 }, sessionID, info.projectDir, formatModelSpec(cand.ref));
              await cleanup(workerSid);
              return `Worker [${role}] on ${formatModelSpec(cand.ref)} completed in ${(durationMs / 1000).toFixed(1)}s (session outcome succeeded; parent session model unchanged):\n\n${parsed.reply}`;
            }
            const errSource = parsed.error ?? { type: !waited ? "timeout" : String(outcome ?? "worker_error"), message: !waited ? `worker timeout after ${Math.round(timeoutMs / 1000)}s` : "worker did not produce a reply" };
            const fc = classifyProviderError(errSource);
            if (reservationId) store.releaseReservation(reservationId);
            const cooldown = fc.code === "free_limit_go_active" || fc.code === "rate_limit" || fc.code === "quota_exhausted" ? cfg.settings.freeCooldownMs : fc.providerError && fc.code !== "timeout" ? 30 * 60_000 : 0;
            if (cooldown > 0) store.setModelHealth(cand.ref.providerID, cand.ref.id, Date.now() + cooldown, `worker: ${fc.code}`);
            store.updateWorkerDelegation(delegationId, { status: !waited ? "timeout" : String(outcome ?? "failed"), errorClass: fc.code, durationMs, tokensInput, tokensOutput, evidence: truncate(String(errSource?.message ?? ""), 400), meta: { errorType: errSource?.type ?? null, fcCode: fc.code } });
            store.audit("worker_delegation_failed", { role, model: formatModelSpec(cand.ref), status: !waited ? "timeout" : String(outcome ?? "failed"), code: fc.code, errorType: errSource?.type ?? null, durationMs }, sessionID, info.projectDir, formatModelSpec(cand.ref));
            failures.push({ model: formatModelSpec(cand.ref), status: !waited ? "timeout" : String(outcome ?? "failed"), errorCode: fc.code, errorType: errSource?.type });
            await cleanup(workerSid);
          } catch (error: any) {
            if (reservationId) store.releaseReservation(reservationId);
            store.updateWorkerDelegation(delegationId, { status: "error", errorClass: "worker_exception", durationMs: Date.now() - started, evidence: truncate(String(error?.message ?? error), 400) });
            failures.push({ model: formatModelSpec(cand.ref), status: "error", errorCode: "worker_exception" });
            if (workerSid) await cleanup(workerSid);
          }
        }
        store.audit("worker_delegation_exhausted", { role, attempts: failures.length, failed: failures.map((f) => `${f.model}:${f.status}${f.errorCode ? ":" + f.errorCode : ""}`) }, sessionID, info.projectDir);
        return `route_worker failed after ${failures.length} attempt(s): ${failures.map((f) => `${f.model}: ${f.status}${f.errorCode ? " (" + f.errorCode + ")" : ""}`).join("; ")}. Parent session model was not changed.`;
      }

      // ---------------- step-level routing (phase from live tool activity) ----------------
      const stepCheckAt = new Map<string, number>();

      function toolOutputFromContext(c: any): string {
        try {
          const s = c?.state ?? {};
          const out = s.output ?? s.content ?? s.metadata?.content;
          if (typeof out === "string") return out.slice(0, 4000);
          if (Array.isArray(out)) return out.map((x: any) => (typeof x === "string" ? x : String(x?.text ?? ""))).join("\n").slice(0, 4000);
          const txt = s.metadata?.content?.[0]?.text;
          return typeof txt === "string" ? txt.slice(0, 4000) : "";
        } catch {
          return "";
        }
      }

      /**
       * Deterministic phase inference from recent assistant tool activity. Labels: analysis, planning, coding, testing,
       * verification, debugging (the category used for routing is unchanged where it existed: testing/verification -> testing).
       */
      function inferPhaseFromContext(items: any[]): { category: TaskProfile["category"]; difficulty: TaskProfile["difficulty"]; label: string } | null {
        if (!Array.isArray(items)) return null;
        const recent = items.slice(-5).filter((x) => x?.type === "assistant");
        const tools: Array<{ name: string; input: any; status: string; output: string }> = [];
        let lastText = "";
        for (const m of recent) {
          if (!Array.isArray(m.content)) continue;
          for (const c of m.content) {
            if (c?.type === "tool") tools.push({ name: String(c.name ?? "").toLowerCase(), input: c.state?.input ?? c.input ?? {}, status: String(c.state?.status ?? c.status ?? "").toLowerCase(), output: toolOutputFromContext(c) });
            if (c?.type === "text" && typeof c.text === "string") lastText = c.text;
          }
        }
        const last6 = tools.slice(-6);
        const isShell = (n: string) => /(^|[_.\-/])(shell|bash|exec|terminal)$/.test(n);
        const isEdit = (n: string) => /(^|[_.\-/])(edit|write|patch|apply_patch)$/.test(n);
        const isRead = (n: string) => /(^|[_.\-/])(read|glob|grep|webfetch|websearch|skill|list)$/.test(n);
        const isError = (t: { status: string }) => t.status === "error" || t.status === "failed";
        const TEST_RE = /\b(pytest|vitest|jest|node --test|npm (run )?test|cargo test|go test|npm run build|tsc\b|make\b|dotnet test)\b/i;
        const isTest = (t: { name: string; input: any }) => isShell(t.name) && TEST_RE.test(String(t.input?.command ?? t.input?.cmd ?? ""));
        const FAIL_OUT = /\b(\d+\s+(?:failed|failing|errors?)|failed|failing|failure|assertionerror|traceback|error:)\b/i;
        const PASS_OUT = /\b(\d+\s+passed|all tests passed|all \d+ checks passed|tests? (?:ok|passed)|pass\b|0 failed|build succeeded|compiled successfully)\b/i;
        const last = last6[last6.length - 1];
        if (!last) {
          if (/\b(plan|next steps|approach|steps:)\b/i.test(lastText)) return { category: "planning", difficulty: 2, label: "planning" };
          return null;
        }
        if (isTest(last)) {
          if (isError(last) || FAIL_OUT.test(last.output)) return { category: "debugging", difficulty: 3, label: "debugging" };
          if (last.status === "completed" && PASS_OUT.test(last.output)) return { category: "testing", difficulty: 2, label: "verification" };
          return { category: "testing", difficulty: 2, label: "testing" };
        }
        if (isEdit(last.name)) {
          if (isError(last)) return { category: "debugging", difficulty: 3, label: "debugging" };
          return { category: "completion", difficulty: 2, label: "coding" };
        }
        if (isError(last)) return { category: "debugging", difficulty: 3, label: "debugging" };
        if (isRead(last.name)) return { category: "repo_analysis", difficulty: 1, label: "analysis" };
        if (/\b(plan|next steps|approach|steps:)\b/i.test(lastText)) return { category: "planning", difficulty: 2, label: "planning" };
        // Fall back to a test signal in the recent window (e.g. test run followed by a read of output).
        const recentTest = [...last6].reverse().find((t) => isTest(t));
        if (recentTest) {
          if (isError(recentTest) || FAIL_OUT.test(recentTest.output)) return { category: "debugging", difficulty: 3, label: "debugging" };
          if (recentTest.status === "completed" && PASS_OUT.test(recentTest.output)) return { category: "testing", difficulty: 2, label: "verification" };
          return { category: "testing", difficulty: 2, label: "testing" };
        }
        return null;
      }

      async function routeStep(sessionID: string): Promise<void> {
        const info = await getSessionInfo(sessionID);
        if (info.parentID) return;
        const cfg = effectiveConfig(store, info.projectDir, sessionID);
        if (cfg.routingMode === "off" || cfg.stepRouting === "off" || cfg.lock || !info.model) return;
        const now = Date.now();
        if (now - (stepCheckAt.get(sessionID) ?? 0) < 4000) return;
        stepCheckAt.set(sessionID, now);
        const st = store.getSessionState(sessionID);
        if (st?.last_switch_at && now - Number(st.last_switch_at) < 5000) return;
        const raw: any = await bestEffort((ctx.session as any).context({ sessionID }), 2500);
        const items = Array.isArray(raw) ? raw : raw?.data ?? [];
        const phase = inferPhaseFromContext(items);
        if (!phase) return;
        const base = activeDecision.get(sessionID)?.profile ?? promptMeta.get(sessionID)?.profile ?? lastProfileFromDb(sessionID, sessionPrivacy(cfg, sessionID));
        const difficulty = Math.max(base.difficulty, phase.difficulty) as TaskProfile["difficulty"];
        if (base.category === phase.category && base.difficulty === difficulty) return;
        const profile: TaskProfile = {
          ...base,
          category: phase.category,
          categories: [phase.category, ...base.categories.filter((c) => c !== phase.category).slice(0, 3)],
          difficulty,
          contextTokens: Math.max(base.contextTokens, await getContextTokens(sessionID)),
          privacy: mostRestrictive(base.privacy, sessionPrivacy(cfg, sessionID)),
        };
        const qv = await quotaView(cfg, sessionID);
        const decision = decide(store, {
          sessionID,
          providerID: info.model.providerID,
          profile,
          current: info.model,
          kind: "primary",
          settings: cfg.settings,
          pressure: qv.effectivePressure,
          mode: cfg.mode,
          workMode: qv.workMode,
          workModeState: qv.adaptiveState,
          lock: null,
          bypassHysteresis: false,
        });
        if (decision.blocked || !decision.chosen || !decision.changed) return;
        const reason = `step-level phase=${phase.label}: ${decision.reason}`;
        if (cfg.routingMode === "shadow") {
          logDecision(store, { ...decision, auto: true, reason }, { sessionID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "shadow_step", virtual: true });
          return;
        }
        if (cfg.routingMode === "advise" || cfg.stepRouting === "advise") {
          logDecision(store, { ...decision, auto: true, reason }, { sessionID, agent: info.agent, projectDir: info.projectDir, verifiedSwitch: null, outcome: "advised_step", virtual: true });
          await setAdvice(sessionID, `Model Router step advice (${phase.label}): ${formatModelSpec(decision.chosen)} is recommended instead of ${formatModelSpec(info.model)}. ${decision.reason}. Apply with route_model({target:"${formatModelSpec(decision.chosen)}"}) if you agree.`);
          return;
        }
        const meta = promptMeta.get(sessionID);
        await persistAndApply(sessionID, info, { ...decision, auto: true, reason }, { outcome: "step_route" });
        if (meta) promptMeta.set(sessionID, { ...meta, profile });
        stepCheckAt.set(sessionID, Date.now());
      }

      /**
       * Policy enforcement + optional model assignment for the native built-in `subagent` tool (OpenCode 2.6.6 supports
       * `model: "provider/model#variant"` overrides: child session is created with the explicit model on any provider).
       * The parent session model/provider never changes. Explicit overrides are validated against privacy, train-on-data
       * and quota rules; when omitted for one of our read-only role agents we inject an eligible (usually free) model.
       */
      async function guardSubagentTool(event: any): Promise<void> {
        const input = event?.input;
        if (!input || typeof input !== "object") return;
        const parentSid = String(event.sessionID ?? "");
        if (!parentSid || isWorkerSessionId(parentSid)) return;
        const info = await getSessionInfo(parentSid, true);
        const cfg = effectiveConfig(store, info.projectDir, parentSid);
        const priv = sessionPrivacy(cfg, parentSid);
        const qv = await quotaView(cfg, parentSid);
        const agentId = String(input.agent ?? "");
        const modelStr = typeof input.model === "string" ? input.model.trim() : "";
        if (modelStr) {
          let ref: ModelRef;
          try {
            ref = parseModelSpec(modelStr);
          } catch (error) {
            store.audit("subagent_model_blocked", { agent: agentId, model: modelStr, reason: "invalid model reference", privacy: priv }, parentSid, info.projectDir);
            throw new Error(`Model Router: subagent model '${modelStr}' is invalid: ${truncate(String(error))}`);
          }
          const model = store.getModel(ref.providerID, ref.id);
          if (!model || !model.enabled) {
            store.audit("subagent_model_blocked", { agent: agentId, model: formatModelSpec(ref), reason: "unknown or disabled", privacy: priv }, parentSid, info.projectDir);
            throw new Error(`Model Router: subagent model ${formatModelSpec(ref)} is unknown or disabled.`);
          }
          if (ref.variant && !model.variants.includes(ref.variant)) {
            store.audit("subagent_model_blocked", { agent: agentId, model: formatModelSpec(ref), reason: "invalid variant", privacy: priv }, parentSid, info.projectDir);
            throw new Error(`Model Router: subagent model ${formatModelSpec(ref)} has invalid variant '${ref.variant}' (available: ${model.variants.join(", ") || "none"}).`);
          }
          const profile = subagentProfile(agentId, priv);
          const rej = eligibilityRejectReason(store, model, { mode: cfg.mode, pressure: qv.effectivePressure, workMode: qv.workMode, settings: cfg.settings, privacy: priv, profile, allowTrainOnData: cfg.settings.allowTrainOnDataModels });
          if (rej) {
            store.audit("subagent_model_blocked", { agent: agentId, model: formatModelSpec(ref), reason: rej, privacy: priv, pressure: qv.effectivePressure, workMode: qv.workMode }, parentSid, info.projectDir, formatModelSpec(ref));
            throw new Error(`Model Router: subagent model ${formatModelSpec(ref)} rejected: ${rej}.`);
          }
          store.audit("subagent_model_allowed", { agent: agentId, model: formatModelSpec(ref), privacy: priv }, parentSid, info.projectDir, formatModelSpec(ref));
          return;
        }
        if (!input.sessionID && cfg.settings.subagentAutoRoute && cfg.routingMode !== "shadow" && isWorkerRole(agentId)) {
          const profile = subagentProfile(agentId, priv);
          const cands = workerModelCandidates(store, profile, cfg.settings, { mode: cfg.mode, pressure: qv.effectivePressure, workMode: qv.workMode, preferFree: true });
          const pick = cands.find((c) => !sameModel(c.ref, info.model));
          if (pick) {
            event.input = { ...input, model: formatModelSpec(pick.ref) };
            store.audit("subagent_model_auto", { agent: agentId, model: formatModelSpec(pick.ref), score: pick.score, free: pick.free, privacy: priv, pressure: qv.effectivePressure, workMode: qv.workMode }, parentSid, info.projectDir, formatModelSpec(pick.ref));
          } else if (qv.workMode === "FREE") {
            store.audit("subagent_model_blocked", { agent: agentId, reason: "no eligible free worker under FREE work mode", privacy: priv, workMode: qv.workMode }, parentSid, info.projectDir);
            throw new Error(`Model Router: no eligible free worker model for agent ${agentId} under FREE work mode (privacy=${priv}); task blocked safely.`);
          }
        }
      }

      // ---------------- hooks ----------------
      await ctx.session.hook("prompt", async (event: any) => {
        if (closed) return;
        try {
          const sessionID: string = event.sessionID;
          if (isWorkerSessionId(sessionID)) return;
          const text = typeof event.prompt?.text === "string" ? event.prompt.text : "";
          const info = await getSessionInfo(sessionID);
          if (isInternalMetadataSession(info)) return;
          const cfg = effectiveConfig(store, info.projectDir, sessionID);
          const prevState = store.getSessionState(sessionID);
          const prevPrivacy: PrivacyClass = (prevState?.privacy as PrivacyClass) ?? cfg.privacy;
          const continuation = isContinuationPrompt(text) || goalControlRe.test(text) || text.length === 0;
          const attachments = Array.isArray(event.prompt?.files) ? event.prompt.files.map((f: any) => String(f?.mediaType ?? f?.mime ?? f?.type ?? f?.uri ?? "")) : [];

          let profile: TaskProfile;
          if (goalControlRe.test(text)) {
            profile = lastProfileFromDb(sessionID, mostRestrictive(cfg.privacy, prevPrivacy));
            profile = { ...profile, privacy: mostRestrictive(cfg.privacy, prevPrivacy) };
          } else if (info.parentID) {
            profile = childProfile(info, cfg);
          } else if (continuation && prevState?.last_prompt_at) {
            profile = lastProfileFromDb(sessionID, mostRestrictive(cfg.privacy, prevPrivacy));
            profile = { ...profile, privacy: mostRestrictive(profile.privacy, prevPrivacy) };
          } else {
            const ctxTokens = await getContextTokens(sessionID);
            profile = buildProfile(text, {
              projectPrivacy: cfg.privacy,
              sessionPrivacy: prevPrivacy,
              attachments,
              contextTokens: ctxTokens,
              role: info.agent && isRoleId(info.agent) ? info.agent : undefined,
            });
          }
          const mergedPrivacy = mostRestrictive(cfg.privacy, mostRestrictive(prevPrivacy, profile.privacy));
          profile = { ...profile, privacy: mergedPrivacy };
          if (!continuation) {
            clearRecoveryChain(sessionID);
            stepCounts.set(sessionID, 0);
            await clearHandoff(sessionID);
            try {
              updateCheckpoint(store, sessionID, {
                goal: `task: ${profile.category} (difficulty ${profile.difficulty})`,
                plan: [], completed: [], pending: [], failures: [], files: [], tests: [], decisions: [], activeWorkers: [], acceptanceCriteria: [],
                safety: ["privacy policy enforced", "manual locks respected", "subscription-only: no extra paid spend"],
              });
              updateSessionMeta(sessionID, { blocked: undefined, lastRecoverySignature: undefined, failedVariants: undefined });
            } catch {}
          }
          promptMeta.set(sessionID, { at: Date.now(), profile, continuation, projectDir: info.projectDir });
          store.upsertSessionState(sessionID, {
            project_dir: info.projectDir,
            agent: info.agent,
            parent_id: info.parentID,
            privacy: mergedPrivacy,
            last_prompt_kind: continuation ? "continuation" : "new",
            last_prompt_at: Date.now(),
            ...(continuation ? {} : { last_switch_at: 0 }),
          });
        } catch (error) {
          store.audit("prompt_hook_error", { error: truncate(String(error)) }, event?.sessionID);
        }
      });

      await ctx.session.hook("experimental.step", async (event: any) => {
        if (closed || !event?.sessionID) return;
        const sid: string = event.sessionID;
        if (isWorkerSessionId(sid)) return;
        const preInfo = await getSessionInfo(sid);
        if (isInternalMetadataSession(preInfo)) return;
        const startedAt = Date.now();
        try {
          if (event.first) await routeFirstStep(sid, event);
          else await routeStep(sid);
        } catch (error) {
          store.audit("step_hook_error", { error: truncate(String(error)) }, sid);
        }
        // Trajectory telemetry: deterministic phase inference + active model + action, recorded even when routing is off/advise.
        try {
          const info = await getSessionInfo(sid);
          const cfg = effectiveConfig(store, info.projectDir, sid);
          if (cfg.settings.telemetryEnabled) {
            let phase: { category: TaskProfile["category"]; difficulty: TaskProfile["difficulty"]; label: string } | null = null;
            if (event.first) {
              const meta = promptMeta.get(sid);
              phase = meta ? { category: meta.profile.category, difficulty: meta.profile.difficulty, label: "start" } : null;
            } else {
              const raw: any = await bestEffort((ctx.session as any).context({ sessionID: sid }), 2500);
              const items = Array.isArray(raw) ? raw : raw?.data ?? [];
              phase = inferPhaseFromContext(items);
            }
            const idx = stepCounts.get(sid) ?? 0;
            stepCounts.set(sid, idx + 1);
            const last = store.lastPrimaryDecision(sid);
            const recentOutcome = last && Date.now() - Number(last.created_at) < 3000 ? String(last.outcome ?? "") : "";
            const model = info.model;
            store.insertTrajectoryStep({
              sessionID: sid, stepIndex: idx, first: !!event.first, phaseCategory: phase?.category, phaseLabel: phase?.label ?? (event.first ? "start" : "unknown"),
              difficulty: phase?.difficulty, providerID: model?.providerID, modelID: model?.id, variant: model?.variant,
              action: recentOutcome || (event.first ? "first_step" : "none"),
              detail: { agent: info.agent, decisionOutcome: recentOutcome || null, decisionId: last && recentOutcome ? last.id : null },
              durationMs: Date.now() - startedAt,
            });
          }
        } catch {}
      });

      await ctx.session.hook("experimental.model.resolve", async (event: any) => {
        if (closed) return;
        try {
          if (isWorkerSessionId(event?.sessionID)) return;
          if (event.kind === "primary") await resolvePrimaryModel(event);
          else await resolveAuxModel(event);
        } catch (error) {
          store.audit("model_resolve_hook_error", { error: truncate(String(error)), kind: event?.kind }, event?.sessionID);
        }
      });

      await ctx.session.hook("experimental.idle", async (event: any) => {
        if (closed) return;
        try {
          if (isWorkerSessionId(event?.sessionID)) return;
          store.audit("idle_hook_seen", { background: Array.isArray(event.background) ? event.background.length : -1, hasActive: activeDecision.has(event.sessionID) }, event.sessionID);
          store.releaseClaimsForSession(event.sessionID);
          store.releaseReservationsForSession(event.sessionID);
          await restoreDefaultOnIdle(event.sessionID, event.background ?? []);
        } catch (error) {
          store.audit("idle_hook_error", { error: truncate(String(error)) }, event?.sessionID);
        }
      });

      await ctx.session.hook("retry", async (event: any) => {
        if (closed) return;
        try {
          const fc = classifyProviderError(event.error);
          const sid = String(event.sessionID ?? "");
          if (isWorkerSessionId(sid)) {
            event.decision = { retry: false };
            return;
          }
          const now = Date.now();
          const stamps = (retryStamps.get(sid) ?? []).filter((t) => now - t < 60_000);
          stamps.push(now);
          retryStamps.set(sid, stamps);
          const infoForRetry = await getSessionInfo(sid);
          if (isInternalMetadataSession(infoForRetry)) return;
          const cfg = effectiveConfig(store, infoForRetry.projectDir, sid);
          if (cfg.routingMode === "off") return;
          const maxRetries = cfg.settings.maxRetries;
          if (fc.quota) {
            event.decision = { retry: false };
            await quota.snapshot({ refresh: true }).catch(() => undefined);
            const qv = await quotaView(cfg, sid).catch(() => null);
            store.audit("retry_denied_quota", { message: truncate(event.error?.message ?? ""), workMode: qv?.workMode ?? null }, sid);
            return;
          }
          if (fc.code === "free_limit_go_active") {
            // Free-tier limit in a Go-active workspace: switching models is the only fix; never retry in place.
            event.decision = { retry: false };
            if (event.model) store.setModelHealth(event.model.providerID, event.model.id, now + cfg.settings.freeCooldownMs, "free_limit_go_active");
            store.audit("retry_denied_free_limit", { message: truncate(event.error?.message ?? ""), model: event.model ? formatModelSpec(event.model) : null, cooldownMs: cfg.settings.freeCooldownMs }, sid);
            return;
          }
          const transientServer = Number(event.error?.status) >= 500;
          if (fc.code === "bad_reasoning_variant" || (fc.code === "provider_access_error" && !transientServer)) {
            event.decision = { retry: false };
            if (event.model) store.setModelHealth(event.model.providerID, event.model.id, now + 30 * 60_000, fc.code);
            store.audit("retry_denied_access", { code: fc.code, message: truncate(event.error?.message ?? "") }, sid);
            return;
          }
          if (stamps.length >= 5 || event.attempt >= maxRetries) {
            event.decision = { retry: false };
            store.audit("retry_storm_guard", { attempt: event.attempt, retriesInMinute: stamps.length }, sid);
            return;
          }
          if (fc.code === "rate_limit") {
            event.decision = { retry: true, delay: Math.min(20_000, 3000 * event.attempt) };
            return;
          }
          if (fc.providerError && event.attempt < maxRetries) {
            event.decision = { retry: true, delay: Math.min(15_000, 1000 * 2 ** (event.attempt - 1)) };
          }
        } catch (error) {
          store.audit("retry_hook_error", { error: truncate(String(error)) });
        }
      });

      await ctx.tool.hook("execute.before", async (event: any) => {
        if (closed) return;
        try {
          const tool = String(event.tool ?? "");
          if (/(^|[_.\-/])subagent$/i.test(tool)) {
            await guardSubagentTool(event);
            return;
          }
          if (!/(^|[_.\-/])(edit|write|patch)$/i.test(tool)) return;
          const info = await getSessionInfo(event.sessionID);
          const paths = filePathsFromToolInput(tool, event.input);
          for (const p of paths) {
            const resolved = p.startsWith(info.projectDir) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") ? p : join(info.projectDir, p);
            const claim = store.claimFile(resolved, event.sessionID, event.agent);
            if (!claim.ok) {
              store.audit("file_conflict_blocked", { path: resolved, owner: claim.owner, tool }, event.sessionID, info.projectDir);
              throw new Error(`Model Router: file ${p} is currently owned by another active session (${claim.owner}). Use an isolated worktree or wait for that agent to finish.`);
            }
          }
        } catch (error) {
          if (String(error).includes("Model Router:")) throw error;
          store.audit("tool_guard_error", { error: truncate(String(error)) }, event?.sessionID);
        }
      });

      // ---------------- runtime learning from deterministic verification commands ----------------
      const VERIFY_CMD_RE = /\b(pytest|npm\s+(?:run\s+)?test|node\s+--test|vitest|jest|cargo\s+test|go\s+test|dotnet\s+test|npm\s+run\s+build|tsc(?:\s+--noEmit)?|python[^\n]*verify|node[^\n]*check)\b/i;
      function toolResultText(result: any): string {
        try {
          if (!result) return "";
          if (typeof result === "string") return result;
          const c = result.content ?? result.output ?? result.text;
          if (typeof c === "string") return c;
          if (Array.isArray(c)) return c.map((x: any) => (typeof x === "string" ? x : String(x?.text ?? ""))).join("\n");
          return JSON.stringify(result).slice(0, 4000);
        } catch {
          return "";
        }
      }

      await ctx.tool.hook("execute.after", async (event: any) => {
        if (closed) return;
        try {
          const anySid = String(event.sessionID ?? "");
          if (anySid && !isWorkerSessionId(anySid)) {
            try {
              const len = toolResultText(event.result ?? event.error ?? "").length;
              if (len > 0) toolOutputTotals.set(anySid, (toolOutputTotals.get(anySid) ?? 0) + len);
            } catch {}
          }
          const tool = String(event.tool ?? "");
          if (!/(^|[_.\-/])(shell|bash|exec|terminal)$/i.test(tool)) return;
          const cmd = String(event.input?.command ?? event.input?.cmd ?? event.input?.script ?? "");
          if (!cmd || !VERIFY_CMD_RE.test(cmd)) return;
          const sid = String(event.sessionID ?? "");
          if (!sid || isWorkerSessionId(sid)) return;
          const info = await getSessionInfo(sid);
          const cfg = effectiveConfig(store, info.projectDir, sid);
          // Learn only from real, auto-routed, unlocked sessions (never from locked/dev or benchmark sessions).
          if (!cfg.settings.learnFromRuntime || cfg.lock || cfg.routingMode !== "enforce") return;
          const output = toolResultText(event.result ?? event.error ?? "").slice(0, 12000);
          const failSignals = /\b(\d+\s+(?:failed|failing|errors?)|failed|failure|traceback|assertionerror|build failed|compilation failed)\b/i.test(output) && !/\b0 failed\b/i.test(output);
          const passSignals = /\b(\d+\s+passed|all tests passed|all \d+ checks passed|passed|pass\b|build succeeded|compiled successfully|0 failed)\b/i.test(output);
          let success: boolean | null = null;
          if (event.status === "error") success = false;
          else if (failSignals) success = /0 failed/i.test(output) && passSignals ? true : false;
          else if (passSignals) success = true;
          if (success === null) return;
          const modelRef = info.model;
          if (!modelRef) return;
          const last = store.lastPrimaryDecision(sid);
          if (!last || !isEnforcedOutcome(last.outcome) || last.model_id !== modelRef.id || last.provider_id !== modelRef.providerID) return;
          const category = last.category ?? "completion";
          const difficulty = last.difficulty === null || last.difficulty === undefined ? 2 : Number(last.difficulty);
          const commandHash = sha256(cmd).slice(0, 12);
          store.insertRuntimeOutcome({ sessionID: sid, providerID: modelRef.providerID, modelID: modelRef.id, variant: modelRef.variant, category, difficulty, verified: true, success, evidence: `runtime verify #${commandHash}: ${success ? "pass signals" : "fail signals"}`, commandHash, meta: { tool } });
          store.insertRun({
            source: "runtime", verified: true, taskId: `runtime:${sid}:${commandHash}`, split: "runtime", category, difficulty,
            providerID: modelRef.providerID, modelID: modelRef.id, variant: modelRef.variant, success,
            evidence: `runtime verification #${commandHash}: ${success ? "ok" : "failed"}`, sessionID: sid,
            modelRevision: store.getModel(modelRef.providerID, modelRef.id)?.revision, meta: { tool, commandHash },
          });
          store.audit("runtime_learning", { success, commandHash, model: formatModelSpec(modelRef), category }, sid, info.projectDir);
        } catch (error) {
          store.audit("runtime_learning_error", { error: truncate(String(error)) }, event?.sessionID);
        }
      });

      // ---------------- event stream ----------------
      const perSession = new Map<string, Promise<void>>();
      function enqueue(sessionID: string, fn: () => Promise<void>): void {
        const prev = perSession.get(sessionID) ?? Promise.resolve();
        const next = prev.catch(() => {}).then(fn).catch((error) => store.audit("event_handler_error", { error: truncate(String(error)) }, sessionID));
        perSession.set(sessionID, next);
        next.finally(() => {
          if (perSession.get(sessionID) === next) perSession.delete(sessionID);
        });
      }

      const subscribe = (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
            if (closed) break;
            const type: string = event?.type ?? "";
            const data: any = (event as any)?.data ?? {};
            const sid: string | undefined = data.sessionID;
            if (sid && isWorkerSessionId(sid)) continue;
            if (type === "session.model.selected" && sid) {
              enqueue(sid, async () => {
                const exp = expectedSwitches.get(sid);
                const ref = toRef(data.model);
                // A switch initiated by this plugin is not a manual user selection. Compare provider+model only
                // (event payloads do not always carry variants), and check the DB marker so every plugin
                // instance/location recognises router-initiated changes.
                const meta = getSessionMeta(sid);
                const lrs = meta.lastRouterSwitch;
                const expectedMatch = !!exp && Date.now() - exp.at < 20_000 && !!ref && exp.ref.providerID === ref.providerID && exp.ref.id === ref.id;
                const dbMatch = !!lrs && !!ref && lrs.providerID === ref.providerID && lrs.id === ref.id && Date.now() - Number(lrs.at ?? 0) < 60_000;
                if (expectedMatch || dbMatch) {
                  expectedSwitches.delete(sid);
                  return;
                }
                expectedSwitches.delete(sid);
                if (!ref) return;
                // Initial model selection when a session is created is not a manual user change.
                if (!data.previous) return;
                const info = await getSessionInfo(sid, true);
                const cfg = effectiveConfig(store, info.projectDir, sid);
                if (!cfg.settings.autoLockManualSelection || cfg.lock) return;
                store.setLock(`session:${sid}`, ref, "manual model selection detected");
                store.audit("manual_selection_lock", { model: formatModelSpec(ref), previous: data.previous ? formatModelSpec(toRef(data.previous) ?? undefined) : null }, sid, info.projectDir);
              });
              continue;
            }
            if (type === "session.execution.failed" && sid) {
              enqueue(sid, () => handleFailure(sid, data.error));
              continue;
            }
            if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
              if (!sid) continue;
              enqueue(sid, async () => {
                store.releaseClaimsForSession(sid);
                store.releaseReservationsForSession(sid);
                if (type === "session.execution.succeeded") clearRecoveryChain(sid);
                const info = await getSessionInfo(sid, true);
                const active = activeDecision.get(sid);
                store.insertRuntimeSignal({
                  sessionID: sid, agent: info.agent, providerID: info.model?.providerID, modelID: info.model?.id, variant: info.model?.variant,
                  finish: type === "session.execution.succeeded" ? "succeeded" : "interrupted",
                  meta: { decisionId: active?.decisionId, changed: active?.changed },
                });
                if (type === "session.execution.interrupted") {
                  store.audit("execution_interrupted", { model: formatModelSpec(info.model) }, sid, info.projectDir);
                }
              });
              continue;
            }
            if (type === "session.deleted" && sid) {
              enqueue(sid, async () => {
                store.releaseClaimsForSession(sid);
                store.releaseReservationsForSession(sid);
                activeDecision.delete(sid);
                promptMeta.delete(sid);
                infoCache.delete(sid);
                expectedSwitches.delete(sid);
              });
              continue;
            }
            if ((type === "model.updated" || type === "config.updated" || type === "credential.switched") && Date.now() - lastCatalogSync > 120_000) {
              lastCatalogSync = Date.now();
              enqueue("__catalog__", async () => {
                if (!service) return;
                try {
                  await syncCatalog(store, service);
                } catch {}
              });
            }
          }
        } catch (error) {
          if (!closed) store.audit("event_stream_error", { error: truncate(String(error)) });
        }
      })();

      // Periodic dynamic catalog/policy refresh (free model availability, rate limits, pricing changes).
      const syncTimer = setInterval(async () => {
        if (closed || !service || Date.now() - lastCatalogSync < 6 * 3600_000) return;
        lastCatalogSync = Date.now();
        try {
          await syncCatalog(store, service);
        } catch {}
      }, 30 * 60_000);
      (syncTimer as any).unref?.();

      return async () => {
        closed = true;
        clearInterval(syncTimer);
        abort.abort();
        await subscribe.catch(() => {});
        try {
          store.audit("plugin_unloaded", {});
        } catch {}
        try {
          store.close();
        } catch {}
      };
    },
  };
}

export default buildPlugin();
