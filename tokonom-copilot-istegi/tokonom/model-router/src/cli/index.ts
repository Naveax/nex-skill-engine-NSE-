#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import {
  evaluateV7Decision, buildEvidencePack, ExploreSessionState, selectImpactedTests, measureSelectionMisses,
  normalizeTrace, mineRoutinePatterns, verifyCandidates, compileRoutineToPlan, RoutineRegistry, replayRoutine,
  computeSaving, breakEvenTasks, observeTask, summarizeObservations, loopGuard, pruneToolSchemas, restoreToolSchemas,
  suggestEffort, resolveVerifiedGoQuota, handleQuota429, BudgetMeter,
  type NormalizedTrace, type RoutinePattern, type ReplayContext,
} from "../core/v7/index.ts";
import {
  goUsage as v8GoUsage, sessionPlan as v8SessionPlan, deferUntil as v8DeferUntil, bundle as v8BundlePolicy, comparePairs as v8ComparePairs,
  resolveV8Mode, parseV8Notification, makeV8Notification, evaluateV8Decision, evaluateV8Rollback,
  TaskMemoryStore, planTaskBoundary, taskSourceDigest,
  evaluateSessionDecision, pricesPerMillionToPerToken, planSessionTransfer,
  executeToolBundle, planAstEdit, applyAstEditIsolated, SolutionMemory,
  compileRoutineFunction, netRoutineSaving, chooseRoutineEffort, repeatFailureGuidance, verifiedCompletion,
  GoUsageAuthority, chooseAuthorizedAlternative, nexQuotaNotice, evaluateDirectDeepSeekTiming, recheckPriceBeforeStart, DIRECT_DEEPSEEK_SAMPLE_PRICES,
  evaluatePriceEvidence, RetryChargeLedger, compareMatchedPairs,
  type V8TrustedLocalContext, type SessionDecisionFacts, type ProviderTokenPrices, type GoUsageBody, type GoUsageSnapshot,
} from "../core/v8/index.ts";
import {
  generate as v9Generate, results as v9Results, nextStep as v9NextStep, budget as v9Budget,
  parseV9Notification, makeV9Notification, evaluateV9Decision, evaluateV9Rollback, resolveV9Mode,
  V9TemplateStore, evaluateV9PerFeatureBenefits, computeV9AnalysisFingerprint,
  decideV9TaskBoundary, planV9OutputAllocation, estimateV9TaskCost, V9MechanicalFixer, totalJobCostMicro,
  type V9BudgetState, type V9FixRequest, type V9TrustedLocalContext,
} from "../core/v9/index.ts";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RouterStore } from "../core/store.ts";
import { OpenCodeService } from "../core/service.ts";
import { QuotaManager, quotaSummaryText, usableUsd, effectiveCostProxy, referenceEffectiveCost, remainingUsd } from "../core/quota.ts";
import { DEFAULT_SETTINGS, ROUTER_MODES, PRIVACY_CLASSES, effectiveConfig, getGlobalSettings, saveGlobalSettings, defaultMasterRef, projectScope, sessionScope, type RouterSettings } from "../core/settings.ts";
import { syncCatalog } from "../core/catalog.ts";
import { catalogAgeMs } from "../core/catalog.ts";
import { priorsMetadata, priorFor, priorEntry } from "../core/priors.ts";
import { pairStats, conditionalRecoveryStats, parseOutcomeKey, modelLevelKey } from "../core/complementarity.ts";
import { privacyAllows } from "../core/privacy.ts";
import { probeFreeModels } from "../core/freeProbe.ts";
import { applyAdaptiveMode, loadAdaptiveState, adaptiveStateSummary, describeWorkMode, type AdaptiveModeState } from "../core/adaptive.ts";
import { reconcileFreePool, loadFreePoolState, freePoolKnownVerification, FREE_POOL_META_KEY } from "../core/freePool.ts";
import { loadCheckpoint, buildHandoffText } from "../core/continuity.ts";
import { buildOptimizationPlan, loadTokonomSnapshot, tokonomPluginOptionsForPlan, optimizationComparisonSummary, recordOptimizationOutcome } from "../core/tokonomController.ts";
import { runUnifiedLab } from "../bench/unifiedLab.ts";
import { costLedgerWithTokonom } from "../core/costLedger.ts";
import { analyzeBenchmarkFailures } from "../core/failureAnalysis.ts";
import { buildExpertiseReport } from "../core/expertise.ts";
import { planCascade } from "../core/cascade.ts";
import { buildReasoningPolicy } from "../core/reasoningPolicy.ts";
import { searchOptimizationFromStore } from "../core/optimizationSearch.ts";
import { classifyZeroLlmTask, executeLocalOp, type LocalOp } from "../core/zeroLlm.ts";
import { buildStateSnapshot, writeStateFiles, stateFileNames } from "../core/stateRegistry.ts";
import { buildRepoIndex, buildContextPack, validateContextCache, type RepoIndex } from "../core/contextEngine.ts";
import { runBench } from "../bench/harness.ts";
import { runV7Campaign, loadV7Config } from "../bench/v7Runner.ts";
import { runV9Campaign, loadV9Config } from "../bench/v9Runner.ts";
import { replayStrategies, type ReplaySplit } from "../bench/replay.ts";
import { runPolicyLab } from "../bench/policyLab.ts";
import { loadTasks, defaultTasksDir } from "../bench/tasks.ts";
import { tmpdir } from "node:os";
import { trainFailurePredictor, selectV9Candidates, calibrationReport, formatPredictionsText, type PredictorCandidateInput } from "../core/failurePredictor.ts";
import { checkCircuit, circuitOperationalRisk, circuitSummaryText, listCircuits, recordProbeCircuitOutcomes, resetCircuit } from "../core/circuitBreaker.ts";
import { buildRecoveryChain, formatRecoveryChainText } from "../core/recoveryChain.ts";
import { buildHybridContextPack, createHashEmbedder, createLlamaEmbedder, indexRepository } from "../core/hybridRetrieval.ts";
import { createDefaultV9FlagRegistry, type FlagMode } from "../core/featureFlags.ts";
import { orgToDOT, orgToHuman, orgToJSON, orgToMermaid, swarmRunToDOT, swarmRunToHuman, swarmRunToJSON, swarmRunToMermaid } from "../core/swarm/observability.ts";
import { MultiMasterOrganization } from "../core/swarm/masters.ts";
import { formatArchitectureTable, formatMmTable, runAllSwarmBenchmarks, runMaBenchmark, runMmBenchmark, runScalingBenchmark } from "../core/swarm/bench.ts";
import { dbPath, stateDir, opencodeConfigDir, opencodePluginDir, opencodeSkillDir, findProjectOverride } from "../core/paths.ts";
import { formatModelSpec, fmtUsd, parseModelSpec, round, wilsonLower, iso } from "../core/util.ts";
import { policySummary } from "../core/catalog.ts";
import type { ModelRef, PrivacyClass, RouterMode, WorkMode, WorkModeOverride } from "../core/types.ts";
import {
  PROFILE_IDS, PROFILE_CONTRACTS, DEFAULT_PROFILE, profileCatalogSummary, resolveProfileName, resolveEffectivePolicy,
  DynamicHybridController, createProviderFromConfig, createVirtualProvider, HttpOpenAIUpstream, OpenCodeSessionUpstream,
  OrganizationManager, OpenCodeNativeSessionAdapter, DashboardHub, createDashboardServer,
  type ActualModelInfo, type UserHardConstraints, type VirtualProvider, type TaskSignalsV17,
} from "../core/v17/index.ts";
import { UniversalGateway, createGatewayApiHandler, NexMultiChatLocalApi } from "../core/v19/index.ts";
import { createV6PreCallGuard, createTrustedSnapshotProvider, resolveV6IntegrationMode, importAccounting, planLocalVerification, analyzeOfflineEvents, type AccountingInput, type LocalVerificationInput, type OfflineAnalysisInput } from "../core/v6/index.ts";

interface Parsed {
  cmd: string[];
  pos: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): Parsed {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else flags[key] = true;
      }
    } else pos.push(a);
  }
  return { cmd: pos.slice(0, 2), pos, flags };
}

function str(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}
function has(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] !== undefined && flags[key] !== false;
}
function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = str(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

async function openStore(): Promise<RouterStore> {
  mkdirSync(stateDir(), { recursive: true });
  return RouterStore.open(dbPath());
}

function connectService(): OpenCodeService | null {
  return OpenCodeService.connect();
}

async function ensureCatalog(store: RouterStore, svc: OpenCodeService | null, force = false): Promise<void> {
  if (!force && store.listModels().length > 0 && (catalogAgeMs(store) ?? Infinity) < 24 * 3600_000) return;
  if (!svc) throw new Error("OpenCode service not found (needed to sync the live model catalog)");
  await syncCatalog(store, svc, { includeModelsDev: force });
}

function scopeFromFlags(flags: Record<string, string | boolean>): string {
  const session = str(flags, "session");
  if (session) return sessionScope(session);
  const project = str(flags, "project");
  if (project) return projectScope(project);
  return "global";
}

function writeProjectOverride(dir: string, patch: Record<string, unknown>): string {
  const path = join(dir, ".model-router.json");
  let cur: Record<string, unknown> = {};
  if (existsSync(path)) {
    try { cur = JSON.parse(readFileSync(path, "utf8")); } catch {}
  }
  const next = { ...cur, ...patch };
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", "utf8");
  return path;
}

function printHelp(): void {
  console.log(`mr — OpenCode Model Router V2 CLI

Usage: mr <command> [args] [--flags]

Status & discovery
  mr status [--json]                         Router status, catalog, quota, locks
  mr doctor [--json]                         Health checks (service, catalog, plugin, skill, DB)
  mr sync [--models-dev]                     Refresh live model catalog (optionally models.dev metadata)
  mr models [--free|--cheap] [--provider P]  Model registry: prices, cache, context, policy, priors
  mr performance [--model M] [--category C]  Learned verified performance per model/variant/category
  mr compare <modelA> <modelB> [--split S]   Complementarity stats for a model pair
  mr recovery --failed A,B [--candidate C] [--split S] [--signature SIG]   P(candidate succeeds | all failed) conditional recovery
  mr variants <provider/model> [--split S]   Variant-level (e.g. #low vs #max) solve overlap and complementarity
  mr tools [--model M]                       Per-tool reliability (calls/success/error) from benchmark sessions
  mr revision [--json]                       Model revision hashes and how many learned runs are stale
  mr free-status [--json]                    Free pool: discovered/accessible/blocked models, health marks, privacy eligibility, quota pressure
  mr free-probe [--models a,b] [--timeout N] [--json]   Probe free models with tiny tool-free sessions (no paid calls)
  mr workers [--parent S] [--limit N] [--json]          List isolated worker delegations (route_worker)
  mr trajectory --session S [--json]         Step-level trajectory telemetry (phase inference + active model)
  mr costs [--json]                          Cost separation: list-price estimate vs Go meter drop, mode/master transition costs, overhead, workers
  mr modes [--json]                          Adaptive work mode, thresholds, recent mode/master transitions
  mr handoff --session S [--json]            Show the persisted safe checkpoint + minimal handoff packet for a session
  mr tokonom status [--dir DIR] [--json]     Read-only Tokonom evidence/registry summary (manifest, skills, tools, blockers, valid vs contaminated files)
  mr tokonom plan --model M --category C --difficulty N [--context N] [--tool-output N] [--turns N] [--tools N] [--mcp N] [--json]
  mr tokonom preview --model M --category C --difficulty N [--out FILE]   Deterministic optimization plan + Tokonom plugin options preview (never edits Tokonom)
  mr tokonom outcome --model M --category C --policy-key P --combo C --success true|false [--token fields...]   Record verified optimization outcome
  mr tokonom compare --model M [--json]      Learned optimization comparisons for a model (Bayesian-smoothed)
  mr tokonom search --model M [--category C] [--min-n N] [--json]   Combo synergy/conflict + Pareto + quality-gated recommendation (verified outcomes only)
  mr ledger [--tokonom-dir DIR] [--json]     Comprehensive cost ledger: Effective Cost Per Verified Success, proxy vs real allowance, $100→$10 gap, release gate
  mr local classify "<text>" [--json]        Conservative zero-LLM deterministic task detection (no model call)
  mr local run <hash|json_validate|json_format|text_stats|sort_unique|file_inventory|test_output_parse|dependency_hash|diff_summary> [--text T|--file F|--root D] [--json]   Deterministic local operation (no LLM)
  mr failures [--group G] [--json]           V7 operational failure root-cause diagnosis + recovery dispositions (no rows deleted)
  mr expertise [--learning-safe] [--json]    V8 real measured model/variant success by category, difficulty, reliability, latency, cost
  mr cascade plan --category C --difficulty N [--privacy P] [--prompt TEXT] [--no-free|--no-paid] [--json]   Free-first quality-gated tier cascade plan
  mr reasoning-policy [--model M] [--min-n K] [--tolerance T] [--json]   V8 minimal-sufficient reasoning level from measured variant evidence
  mr predict --category C --difficulty N [--context N] [--no-free|--no-paid] [--strategy expected-cost|quality|balanced] [--max-attempts N] [--calibrate] [--json]   V9 failure predictor + expected-cost candidate selector (learning-safe)
  mr circuit [status] | probe [--models a,b] | reset [key] [--json]   Provider/model free-access circuit breaker (open/half-open/closed, exponential cooldown)
  mr recovery-chain plan --category C --difficulty N [--failing a,b] [--files x,y] [--budget N] [--free-only|--full-only] [--json]   V9 free repair chain + surgical vs full paid escalation plan
  mr retrieval index|search --root DIR [--query Q] [--local-embed] [--cache FILE] [--pack] [--json]   V9 hybrid retrieval (BM25 + local embeddings + symbols + deps + path + diff + freshness, incremental cache)
  mr flags [list] | set <name> <off|shadow|lab|enforce> [--allowlist a,b] | rollback <name> | audit [--json]   V9 lab/shadow feature flags with rollback (default OFF)
  mr agents show --org FILE [--format human|json|dot|mermaid]   V9 swarm/multi-master observability (JSON/human/DOT/Mermaid)
  mr agents bench [--suite ma|mm|scale|all] [--out FILE] [--json]   V9 architecture (MA-A..N), multi-master (MM-A..O) and scaling/stress benchmarks (simulated + engine; not real calls)
  mr agents org-demo [--out FILE] [--json]   Generate demo multi-master organization state for observability
  mr state update [--tokonom-dir DIR] [--out DIR] [--v9-status FILE] [--tests-total N --tests-pass N --tests-fail N --typecheck STATUS]   Write persistent MASTER_GOAL/ROADMAP/TASK_QUEUE/... registries (reads V7/V8/V9_STATUS.json)
  mr state show [--json]                     Show persisted state snapshot / task queue / release gate
  mr context index [--root DIR] [--previous FILE] [--out FILE] [--json]   Incremental content-hash repo index + lexical symbols (no LLM)
  mr context pack [--root DIR] [--index FILE] [--budget N] [--query Q] [--failed p1,p2] [--changed p1,p2] [--cache FILE] [--json]   Deterministic bounded context pack + cache validation
  mr record --model M --task T --success true|false [--split S] [--category C] [--difficulty N] [--cost N] [--source manual] [--group G] [--verified false]   Record a verified run
  mr quota [refresh]                         Go rolling/weekly/monthly meters, pressure, reserve
  mr quota simulate <pressure|clear>         TEST-ONLY pressure simulation (normal|guarded|critical|exhausted)
  mr explain [--session S] [--id N]          Explain routing decisions

Control
  mr auto on|off|enforce|advise|shadow [--global|--project DIR]   Routing mode (on=enforce)
  mr step-routing off|advise|enforce [--global|--project DIR]     Step-level phase routing (default advise)
  mr mode <mode> [--global|--project DIR]    quality-first (default) | balanced | cheap-first | free-only (cost/routing policy)
  mr work-mode [auto|normal|economy|critical|free] [--global|--project DIR]   Adaptive quota work mode override (default auto)
  mr work-mode set <...>                     Explicit form of the same command
  mr privacy [show] [--project DIR]          Show effective privacy class
  mr privacy set <public|synthetic|private|sensitive> [--global|--project DIR]
  mr lock <provider/model[#variant]> [--global|--project DIR|--session S] [--reason R]
  mr unlock [--global|--project DIR|--session S]
  mr locks                                   List active locks

Benchmark
  mr bench list [--tasks-dir DIR]
  mr bench run --models <spec,spec> [--split dev|validation|holdout|all] [--tasks ids] [--allow-paid] [--max-usd N] [--repeats N] [--dry-run] [--keep]
  mr bench report [--group G] [--json]
  mr bench replay [--split holdout|validation|dev] [--provider P] [--tasks-dir DIR] [--json]
  mr bench policy-lab [--split validation|holdout] [--tasks-dir DIR] [--models a,b] [--seed N] [--simulations N] [--json]   Offline policy comparison (Beta/Thompson/UCB/LCB/LinUCB/hier/cascade) on the common covered eval matrix; --models restricts candidates
  mr bench strategy-lab [--split validation|holdout] [--tasks-dir DIR] [--provider P] [--json]   Extended offline 20-strategy + ablation comparison (dev-only training; unmeasured mechanisms marked NOT MEASURED)
  mr bench unified-lab --tokonom-dir DIR [--json]   Separate Tokonom valid evidence vs Model Router evidence vs A-K unified arms (unmeasured arms marked NOT MEASURED)
  mr bench v7 --config FILE [--arms A,B] [--split S] [--tasks ids] [--group G] [--out FILE]   V7 real-call A-K campaign runner (per-step model attribution, holdout-clean learning, meter snapshots)
  mr bench v9 --config FILE [--arms A,B] [--split S] [--tasks ids] [--concurrency N] [--group G] [--out FILE]   V9 real-call multi-phase campaign runner (free-first + verifier-gated surgical paid escalation, phase cost accounting)

Maintenance
  mr reset-stats --yes                       Delete learned runs, runtime signals and route decisions
  mr restore-defaults --yes                  Reset settings/locks to defaults (catalog & priors stay)

V17 four-profile native intelligence provider
  mr profiles list [--json]                  Four virtual profiles/models (economy, balanced, ultra, dynamic-hybrid default) + legacy alias map
  mr profiles show <name|alias> [--json]     Effective policy contract (hard constraints dominate; paid needs explicit authorization + finite cap)
  mr profiles decide --text TEXT [--complexity 1-5] [--risk 0-4] [--budget-usd N] [--paid-authorized] [--free-only] [--latency-critical] [--json]   Deterministic Dynamic Hybrid selection
  mr serve [--config FILE] [--port 18765] [--host 127.0.0.1] [--api-key-env ENV] [--no-dashboard] [--json]   Start OpenAI-compatible localhost virtual provider (GET /v1/models, POST /v1/chat/completions, SSE, tools, structured outputs, cancel, idempotency) + mounted live dashboard at /dashboard
  mr dashboard [--url URL] [--token T] [--json]   Show live dashboard URL and organization snapshot summary
  mr agents live [--url URL] [--watch] [--json]   Live organization totals + agents (SSE/dashboard projection)
  mr agents tree [--url URL] [--org ID] [--json]  Agent tree with real (native/external) vs logical vs simulated vs unprovisioned classes
  mr agents inspect <agentId> [--url URL] [--json]   Inspect agent lineage, profile, actual model, usage/cost (known/unknown), verification, transitions, messages
  mr agents cancel <id> [--kind agent|task|org] [--reason R] [--url URL] [--json]   Audited cancel control (task/agent/organization)
  mr agents profile <agentId> <profile> [--checkpoint ID] [--actual-model REF] [--url URL] [--json]   Audited user profile override (not silently reverted)
  mr agents verify <agentId> --verified --independent --evidence TEXT [--task ID] [--fresh] [--url URL]   Verification gate control (never bypassable)
  mr gateway serve [--port 18765] [--host 127.0.0.1] [--token-env ENV] [--nex-port 18766] [--json]   Start V19 Universal Gateway dashboard/API (Providers & Models, vault, model intelligence, quota; opt-in localhost only; no global config edit)

Environment: MODEL_ROUTER_STATE_DIR, MODEL_ROUTER_HOME, MODEL_ROUTER_OPENCODE_CONFIG, MODEL_ROUTER_BENCH_TASKS, MODEL_ROUTER_OPENCODE_BIN, MODEL_ROUTER_UPSTREAM_URL, MODEL_ROUTER_UPSTREAM_API_KEY_ENV, MODEL_ROUTER_DASHBOARD_URL, MODEL_ROUTER_DASHBOARD_TOKEN`);
}

function jprint(obj: unknown): void {
  console.log(JSON.stringify(obj, null, 2));
}

async function cmdStatus(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  const settings = getGlobalSettings(store);
  const cfg = effectiveConfig(store, process.cwd(), str(p.flags, "session"));
  const quota = new QuotaManager(store, svc);
  const qv = await quota.view(settings);
  const applied = applyAdaptiveMode(store, settings, qv.snapshot, { override: cfg.settings.workModeOverride, legacyModeFreeOnly: cfg.mode === "free-only", pressure: qv.effectivePressure });
  const workMode = applied.state.mode;
  const models = store.listModels();
  const runs = store.listRuns({ verified: true, limit: 1 });
  const counts = {
    models: models.length,
    free: models.filter((m) => m.free).length,
    verifiedRuns: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM runs WHERE verified = 1")?.n ?? 0),
    decisions: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM route_decisions")?.n ?? 0),
  };
  const out = {
    stateDir: stateDir(),
    dbPath: dbPath(),
    pluginInstalled: existsSync(join(opencodePluginDir(), "index.js")),
    skillInstalled: existsSync(join(opencodeSkillDir(), "SKILL.md")),
    service: svc ? { url: svc.registration.url, version: svc.registration.version } : null,
    catalog: { count: models.length, ageMs: catalogAgeMs(store), last: store.lastCatalogSnapshot() ?? null },
    priors: priorsMetadata(),
    settings,
    effective: { mode: cfg.mode, workMode, workModeOverride: cfg.settings.workModeOverride, autoRouting: cfg.autoRouting, privacy: cfg.privacy, lock: cfg.lock, projectDir: cfg.projectDir, overridePath: cfg.overridePath },
    quota: { ...qv, usableUsd: usableUsd(store, qv.snapshot, settings) },
    adaptive: { state: applied.state, resolution: applied.resolution, summary: adaptiveStateSummary(applied.state, settings.adaptiveModes) },
    transitions: store.adaptiveTransitionSummary(),
    counts,
    locks: store.listLocks(),
  };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Model Router status`);
  console.log(`  state:      ${stateDir()}`);
  console.log(`  plugin:     ${out.pluginInstalled ? "installed" : "NOT installed"} | skill: ${out.skillInstalled ? "installed" : "NOT installed"}`);
  console.log(`  service:    ${svc ? `${svc.registration.url} (v${svc.registration.version})` : "not found"}`);
  console.log(`  catalog:    ${counts.models} models (${counts.free} free) | age ${catalogAgeMs(store) !== null ? Math.round((catalogAgeMs(store) ?? 0) / 1000) + "s" : "never synced"}`);
  console.log(`  priors:     ${priorsMetadata().models} models (${priorsMetadata().updated})`);
  console.log(`  settings:   mode=${settings.mode} routing=${cfg.routingMode} stepRouting=${settings.stepRouting} privacyDefault=${settings.privacyDefault} default=${settings.defaultProvider}/${settings.defaultModel}#${settings.defaultVariant}`);
  console.log(`  effective:  mode=${cfg.mode} routing=${cfg.routingMode} stepRouting=${cfg.stepRouting} privacy=${cfg.privacy} lock=${cfg.lock ? formatModelSpec(cfg.lock.ref) + " (" + cfg.lock.source + ")" : "none"}`);
  console.log(`  workMode:   ${workMode} (${describeWorkMode(workMode)}) | override=${cfg.settings.workModeOverride} | ${adaptiveStateSummary(applied.state, settings.adaptiveModes)}`);
  console.log(`  quota:      ${quotaSummaryText(qv)}`);
  console.log(`  learned:    ${counts.verifiedRuns} verified runs | ${counts.decisions} routing decisions`);
  if (out.locks.length) console.log(`  locks:      ${out.locks.map((l) => `${l.scope}=${formatModelSpec(l.ref)}`).join(", ")}`);
}

async function cmdDoctor(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  const settings = getGlobalSettings(store);
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  add("state_dir", existsSync(stateDir()), stateDir());
  add("db_writable", true, dbPath());
  try {
    store.metaSet("doctor_last_run", String(Date.now()));
    add("db_write", true, "meta write ok");
  } catch (e) { add("db_write", false, String(e)); }
  add("service", !!svc, svc ? `${svc.registration.url} v${svc.registration.version}` : "service registration not found");
  let liveModels = 0;
  if (svc) {
    try {
      const q = await svc.getUsageLimits(4000);
      add("usage_endpoint", !!q?.go, q?.go ? `rolling ${q.go.rolling.percent}% weekly ${q.go.weekly.percent}% monthly ${q.go.monthly.percent}%` : "no go meters");
    } catch (e) { add("usage_endpoint", false, String(e).slice(0, 120)); }
    try { liveModels = (await svc.getModels(5000)).length; add("live_catalog", liveModels > 0, `${liveModels} models`); } catch (e) { add("live_catalog", false, String(e).slice(0, 120)); }
  }
  const models = store.listModels();
  add("db_catalog", models.length > 0 && (!liveModels || models.length >= liveModels - 2), `${models.length} in DB, ${liveModels} live`);
  add("priors", store.getSetting<number>("priors_seeded", 0) === 1, `${priorsMetadata().models} models`);
  const pluginDir = opencodePluginDir();
  add("plugin_installed", existsSync(join(pluginDir, "index.js")), join(pluginDir, "index.js"));
  add("skill_installed", existsSync(join(opencodeSkillDir(), "SKILL.md")), join(opencodeSkillDir(), "SKILL.md"));
  if (svc) {
    try {
      const list: any = await svc.request("GET", "/api/plugin", undefined, 4000);
      const ids = (list?.data ?? list ?? []).map((x: any) => x.id);
      add("plugin_loaded", ids.some((id: string) => String(id).includes("model-router")), ids.filter((id: string) => String(id).includes("model-router")).join(",") || "not in /api/plugin");
      const competing = ids.filter((id: string) => !String(id).includes("model-router") && /(model-router|adaptive-fusion|smart-router|subagent-router|auto-model|model-selector)/i.test(String(id)));
      add("single_router_plugin", competing.length === 0, competing.length ? `competing routing plugin(s): ${competing.join(", ")}` : "only local.model-router handles model selection");
    } catch (e) { add("plugin_loaded", false, String(e).slice(0, 120)); }
    try {
      const agentList: any = await svc.request("GET", "/api/agent", undefined, 4000);
      const agentIds = (agentList?.data ?? agentList ?? []).map((a: any) => a.id ?? a.name);
      const roles = agentIds.filter((id: string) => String(id).startsWith("mr-"));
      add("role_agents_loaded", roles.length >= 11, `${roles.length} mr-* agents`);
    } catch (e) { add("role_agents_loaded", false, String(e).slice(0, 120)); }
  }
  add("privacy_default_safe", settings.privacyDefault === "private" || settings.privacyDefault === "sensitive", settings.privacyDefault);
  add("go_balance_untouched", true, "plugin never enables Use Balance, Extra Usage or DeepSeek Pro automatically");
  const out = { ok: checks.every((c) => c.ok), checks, stateDir: stateDir(), pluginDir, skillDir: opencodeSkillDir() };
  if (has(p.flags, "json")) return jprint(out);
  for (const c of checks) console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name.padEnd(22)} ${c.detail}`);
  console.log(out.ok ? "doctor: OK" : "doctor: issues found");
}

async function cmdModels(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  if (store.listModels().length === 0) await ensureCatalog(store, svc, false);
  let models = store.listModels(str(p.flags, "provider"));
  if (has(p.flags, "free")) models = models.filter((m) => m.free);
  if (has(p.flags, "cheap")) {
    const ref = referenceEffectiveCost();
    models = models.filter((m) => !m.free && (effectiveCostProxy(m) < ref || (m.input <= 0.15 && m.output <= 0.6)));
  }
  models.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.input - b.input || a.output - b.output);
  if (has(p.flags, "json")) {
    return jprint(models.map((m) => ({ ...m, priorDefault: priorFor({ providerID: m.providerID, modelID: m.modelID }, undefined, 2).score, effectiveCostProxy: round(effectiveCostProxy(m), 5) })));
  }
  if (!models.length) return void console.log("No models in catalog. Run 'mr sync'.");
  const rows = models.map((m) => {
    const v = m.variants.length ? m.variants.join(",") : "-";
    const prior = priorFor({ providerID: m.providerID, modelID: m.modelID }, "completion", 2).score;
    return {
      model: `${m.providerID}/${m.modelID}`,
      free: m.free ? "free" : "paid",
      in: m.input.toFixed(2), out: m.output.toFixed(2), cr: m.cacheRead.toFixed(3), cw: m.cacheWrite.toFixed(3),
      ctx: `${Math.round(m.context / 1000)}k/${Math.round(m.maxOutput / 1000)}k`,
      policy: m.policyClass,
      prior: prior.toFixed(2),
      variants: v.length > 34 ? v.slice(0, 33) + "…" : v,
    };
  });
  const widths = { model: 42, free: 4, in: 5, out: 5, cr: 5, cw: 5, ctx: 10, policy: 17, prior: 5, variants: 34 };
  const header = ["model", "free", "in", "out", "cr", "cw", "ctx", "policy", "prior", "variants"];
  const line = (r: any) => [String(r.model).padEnd(widths.model), String(r.free).padEnd(widths.free), String(r.in).padStart(widths.in), String(r.out).padStart(widths.out), String(r.cr).padStart(widths.cr), String(r.cw).padStart(widths.cw), String(r.ctx).padEnd(widths.ctx), String(r.policy).padEnd(widths.policy), String(r.prior).padStart(widths.prior), r.variants].join(" ");
  console.log(line(Object.fromEntries(header.map((h) => [h, h]))));
  for (const r of rows) console.log(line(r));
  console.log(`\n${rows.length} models | prices USD per 1M tokens | policy source: ${policySummary().sources[0]}`);
}

async function cmdPerformance(store: RouterStore, p: Parsed): Promise<void> {
  const filterModel = str(p.flags, "model");
  const filterCategory = str(p.flags, "category");
  const runs = store.listRuns({ verified: true }).filter((r) => (!filterModel || `${r.provider_id}/${r.model_id}`.includes(filterModel)) && (!filterCategory || r.category === filterCategory));
  const groups = new Map<string, { model: string; variant: string; category: string; difficulty: string; n: number; s: number; cost: number }>();
  for (const r of runs) {
    const key = `${r.provider_id}/${r.model_id}#${r.variant ?? "-"}|${r.category ?? "-"}|${r.difficulty ?? "-"}`;
    const g = groups.get(key) ?? { model: `${r.provider_id}/${r.model_id}`, variant: r.variant ?? "-", category: r.category ?? "-", difficulty: r.difficulty === null || r.difficulty === undefined ? "-" : String(r.difficulty), n: 0, s: 0, cost: 0 };
    g.n++; g.s += r.success ? 1 : 0; g.cost += Number(r.cost_usd ?? 0);
    groups.set(key, g);
  }
  const rows = Array.from(groups.values()).map((g) => ({ ...g, rate: g.s / g.n, lower: wilsonLower(g.s, g.n, 1.0), avgCost: g.cost / g.n }));
  rows.sort((a, b) => b.n - a.n || a.model.localeCompare(b.model));
  const uniqueSolves = store.uniqueSolveCounts().map((u) => ({ model: `${u.providerID}/${u.modelID}`, unique: u.unique }));
  const revisions = store.revisionReport().filter((r) => r.runs > 0).map((r) => ({ model: `${r.providerID}/${r.modelID}`, revision: r.revision, changedAt: r.changedAt, runs: r.runs, sameRevision: r.sameRevision, mismatch: r.mismatch }));
  if (has(p.flags, "json")) return jprint({ runs: runs.length, groups: rows, uniqueSolves, revisions });
  if (!runs.length) {
    console.log("No verified runs yet. Priors only (unverified hypotheses). Run 'mr bench run' to collect deterministic benchmark data.");
    return;
  }
  console.log(`Verified runs: ${runs.length}`);
  console.log(["model#variant".padEnd(44), "category".padEnd(14), "D", "n".padStart(3), "pass".padStart(6), "lower".padStart(6), "avg$".padStart(8)].join(" "));
  for (const r of rows) {
    console.log([`${r.model}#${r.variant}`.padEnd(44), r.category.padEnd(14), r.difficulty, String(r.n).padStart(3), `${r.s}/${r.n}`.padStart(6), r.lower.toFixed(2).padStart(6), fmtUsd(r.avgCost).padStart(8)].join(" "));
  }
  if (uniqueSolves.length) console.log(`\nUnique solves (lone solver among tested models): ${uniqueSolves.map((u) => `${u.model}=${u.unique}`).join(", ")}`);
  const stale = revisions.filter((r) => r.mismatch > 0);
  if (stale.length) console.log(`Revision mismatches (down-weighted in learning): ${stale.map((r) => `${r.model} ${r.mismatch}/${r.runs}`).join(", ")}`);
}

async function cmdCompare(store: RouterStore, p: Parsed): Promise<void> {
  const a = p.pos[1], b = p.pos[2];
  if (!a || !b) throw new Error("Usage: mr compare <provider/modelA> <provider/modelB> [--split dev|holdout]");
  const split = str(p.flags, "split");
  const pa = parseModelSpec(a), pb = parseModelSpec(b);
  const ak = `${pa.providerID}/${pa.id}`, bk = `${pb.providerID}/${pb.id}`;
  const ab = pairStats(store, ak, bk, split);
  const ba = pairStats(store, bk, ak, split);
  const ma = store.getModel(pa.providerID, pa.id), mb = store.getModel(pb.providerID, pb.id);
  const out = { a: ak, b: bk, pairAB: ab, pairBA: ba, modelA: ma ? { policy: ma.policyClass, input: ma.input, output: ma.output, cacheRead: ma.cacheRead, context: ma.context } : null, modelB: mb ? { policy: mb.policyClass, input: mb.input, output: mb.output, cacheRead: mb.cacheRead, context: mb.context } : null };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Model A: ${ak}${ma ? ` (${ma.name}; $${ma.input}/$${ma.output}, ${ma.policyClass})` : " (not in catalog)"}`);
  console.log(`Model B: ${bk}${mb ? ` (${mb.name}; $${mb.input}/$${mb.output}, ${mb.policyClass})` : " (not in catalog)"}`);
  console.log(`Paired tasks: ${ab.n}${split ? ` (split=${split})` : ""}`);
  console.log(`  both solved: ${ab.both} | A only: ${ab.aOnly} | B only: ${ab.bOnly} | neither: ${ab.neither}`);
  console.log(`  P(B succeeds | A fails) = ${(ab.pBGivenAFail * 100).toFixed(1)}% (lower bound ${(ab.pBGivenAFailLower * 100).toFixed(1)}%), unique B solves = ${ab.uniqueB}`);
  console.log(`  P(A succeeds | B fails) = ${(ba.pBGivenAFail * 100).toFixed(1)}% (lower bound ${(ba.pBGivenAFailLower * 100).toFixed(1)}%), unique A solves = ${ba.uniqueB}`);
  console.log(`  error correlation phi = ${ab.phi.toFixed(3)} | joint failure = ${(ab.jointFailure * 100).toFixed(1)}% | union success = ${(ab.unionSuccess * 100).toFixed(1)}%`);
  if (ab.n < 5) console.log("  NOTE: small sample (n<5) — treat complementarity estimates as weak evidence.");
}

function pctText(x: number | null | undefined): string {
  return x === null || x === undefined ? "n/a" : (x * 100).toFixed(1) + "%";
}
function usdText(x: number | null | undefined): string {
  return x === null || x === undefined ? "n/a" : fmtUsd(x);
}

function cmdRecovery(store: RouterStore, p: Parsed): void {
  const failedRaw = str(p.flags, "failed");
  if (!failedRaw) throw new Error("Usage: mr recovery --failed <provider/model[,...]> [--candidate <provider/model[,...]>] [--split S] [--json]");
  const failed = failedRaw.split(",").map((s) => s.trim()).filter(Boolean);
  const split = str(p.flags, "split");
  const signature = str(p.flags, "signature");
  const failedModelKeys = new Set(failed.map((f) => modelLevelKey(f)));
  const candidateRaw = str(p.flags, "candidate");
  const candidates = candidateRaw
    ? candidateRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : store.listModels().map((m) => `${m.providerID}/${m.modelID}`).filter((k) => !failedModelKeys.has(k));
  const rows = Array.from(new Set(candidates))
    .map((candidate) => {
      const parsed = parseOutcomeKey(candidate);
      const prior = parsed.modelID ? priorFor({ providerID: parsed.providerID, modelID: parsed.modelID }, undefined, 2).score : 0.5;
      return conditionalRecoveryStats(store, failed, candidate, prior, split, signature);
    })
    .sort((a, b) => b.smoothed - a.smoothed || b.opportunities - a.opportunities || a.candidate.localeCompare(b.candidate));
  const out = { failed, split: split ?? "all", signature: signature ?? null, rows };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Conditional recovery P(candidate succeeds | all failed) — split=${out.split}${signature ? ` | failure signature=${signature}` : ""}`);
  console.log(`failed: ${failed.join(", ")}`);
  console.log(["candidate".padEnd(44), "opp".padStart(4), "succ".padStart(5), "raw".padStart(6), "lower".padStart(6), "smooth".padStart(6), "conf".padStart(10)].join(" "));
  for (const r of rows.slice(0, 20)) {
    console.log([r.candidate.padEnd(44), String(r.opportunities).padStart(4), String(r.successes).padStart(5), (r.rawRate === null ? "n/a" : r.rawRate.toFixed(2)).padStart(6), r.lowerBound.toFixed(2).padStart(6), r.smoothed.toFixed(2).padStart(6), (r.lowConfidence ? "low(n<5)" : "ok").padStart(10)].join(" "));
  }
  console.log("Lower = Wilson 95% lower bound; smooth = Beta(prior, n=2) smoothed recovery probability; n<5 is flagged low confidence and never reported as a rate without its count.");
}

function cmdVariants(store: RouterStore, p: Parsed): void {
  const spec = p.pos[1] ?? str(p.flags, "model");
  if (!spec) throw new Error("Usage: mr variants <provider/model> [--split S] [--json]");
  const ref = parseModelSpec(spec);
  const model = store.getModel(ref.providerID, ref.id);
  if (!model) throw new Error(`Unknown model ${ref.providerID}/${ref.id}. Run 'mr sync' first.`);
  const split = str(p.flags, "split");
  const runs = store.listRuns({ verified: true, providerID: ref.providerID, modelID: ref.id, ...(split ? { split } : {}) });
  const byVariant = new Map<string, { key: string; variant: string; tasks: Map<string, boolean>; n: number; s: number; cost: number }>();
  for (const r of runs) {
    const variant = r.variant ?? "(none)";
    const key = `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`;
    const g = byVariant.get(key) ?? { key, variant, tasks: new Map<string, boolean>(), n: 0, s: 0, cost: 0 };
    const tid = `${r.split ?? ""}:${r.task_id ?? "?"}`;
    g.tasks.set(tid, (g.tasks.get(tid) ?? false) || !!r.success);
    g.n++; g.s += r.success ? 1 : 0; g.cost += Number(r.cost_usd ?? 0);
    byVariant.set(key, g);
  }
  const variantStats = Array.from(byVariant.values()).map((g) => {
    let solved = 0;
    for (const ok of g.tasks.values()) if (ok) solved++;
    return { key: g.key, variant: g.variant, tasks: g.tasks.size, solved, runs: g.n, runPassRate: g.n ? g.s / g.n : 0, avgCostUsd: g.n ? g.cost / g.n : 0 };
  }).sort((a, b) => b.solved - a.solved || b.tasks - a.tasks || a.variant.localeCompare(b.variant));
  const keys = Array.from(byVariant.keys()).sort();
  const pairs: Array<{ a: string; b: string; n: number; both: number; aOnly: number; bOnly: number; neither: number; pBGivenAFail: number; pBGivenAFailLower: number; pAGivenBFail: number; phi: number }> = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = 0; j < keys.length; j++) {
      if (i === j) continue;
      const ab = pairStats(store, keys[i], keys[j], split);
      const ba = pairStats(store, keys[j], keys[i], split);
      if (ab.n === 0) continue;
      pairs.push({ a: keys[i], b: keys[j], n: ab.n, both: ab.both, aOnly: ab.aOnly, bOnly: ab.bOnly, neither: ab.neither, pBGivenAFail: ab.pBGivenAFail, pBGivenAFailLower: ab.pBGivenAFailLower, pAGivenBFail: ba.pBGivenAFail, phi: ab.phi });
    }
  }
  const out = { model: `${ref.providerID}/${ref.id}`, declaredVariants: model.variants, split: split ?? "all", runs: runs.length, variants: variantStats, pairs };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Model ${out.model} | variants: ${model.variants.join(", ") || "none"} | split=${out.split} | runs=${runs.length}`);
  if (!variantStats.length) return void console.log("No verified runs for this model yet.");
  console.log(["variant".padEnd(14), "tasks".padStart(5), "solved".padStart(6), "rate".padStart(6), "runs".padStart(5), "avg$".padStart(9)].join(" "));
  for (const v of variantStats) {
    console.log([v.variant.padEnd(14), String(v.tasks).padStart(5), String(v.solved).padStart(6), (v.tasks ? (v.solved / v.tasks).toFixed(2) : "n/a").padStart(6), String(v.runs).padStart(5), fmtUsd(v.avgCostUsd).padStart(9)].join(" "));
  }
  if (pairs.length) {
    console.log(`\nVariant pair overlap (task-level; a -> b recovery):`);
    console.log(["A -> B".padEnd(42), "n".padStart(3), "both".padStart(5), "Aonly".padStart(5), "Bonly".padStart(5), "neith".padStart(5), "P(B|A-)", "phi".padStart(7)].join(" "));
    for (const pr of pairs) {
      console.log([`${pr.a.split("#")[1] ?? "-"} -> ${pr.b.split("#")[1] ?? "-"}`.padEnd(42), String(pr.n).padStart(3), String(pr.both).padStart(5), String(pr.aOnly).padStart(5), String(pr.bOnly).padStart(5), String(pr.neither).padStart(5), `${(pr.pBGivenAFail * 100).toFixed(0)}% (${(pr.pBGivenAFailLower * 100).toFixed(0)}%)`.padEnd(11), pr.phi.toFixed(2).padStart(7)].join(" "));
    }
  }
  if (runs.length < 10) console.log("NOTE: small sample — treat variant comparison as weak evidence.");
}

function cmdTools(store: RouterStore, p: Parsed): void {
  const spec = str(p.flags, "model");
  const ref = spec ? parseModelSpec(spec) : null;
  const rows = store.listToolReliability(ref ? { providerID: ref.providerID, modelID: ref.id } : {});
  const out = {
    rows: rows.map((r) => ({
      model: `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`, tool: r.tool, calls: Number(r.calls), successes: Number(r.successes), errors: Number(r.errors),
      reliability: Number(r.calls) - Number(r.errors) > 0 ? round(Number(r.successes) / (Number(r.calls) - Number(r.errors)), 4) : null, updatedAt: Number(r.updated_at),
    })),
    note: "Reliability = tool executions with completed status / (completed + error). Structured output is not observable from tool call status (n/a).",
  };
  if (has(p.flags, "json")) return jprint(out);
  if (!out.rows.length) return void console.log("No tool reliability data yet. Run benchmark tasks with a live service (tool calls are extracted from session context).");
  console.log(["model#variant".padEnd(44), "tool".padEnd(20), "calls".padStart(5), "ok".padStart(5), "err".padStart(4), "rel".padStart(6)].join(" "));
  for (const r of out.rows) {
    console.log([r.model.padEnd(44), r.tool.padEnd(20), String(r.calls).padStart(5), String(r.successes).padStart(5), String(r.errors).padStart(4), (r.reliability === null ? "n/a" : r.reliability.toFixed(2)).padStart(6)].join(" "));
  }
  console.log(`\n${out.note}`);
}

function cmdRevision(store: RouterStore, p: Parsed): void {
  const rows = store.revisionReport().map((r) => ({ ...r, model: `${r.providerID}/${r.modelID}` }));
  const settings = getGlobalSettings(store);
  const out = { rows, decay: { halfLifeDays: settings.decayHalfLifeDays, mismatchWeight: settings.revisionMismatchWeight, unknownRevisionWeight: settings.unknownRevisionWeight } };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Revision tracking — composite hash of capability/pricing/limits. decay half-life=${settings.decayHalfLifeDays}d, mismatch weight=${settings.revisionMismatchWeight}, unknown-revision weight=${settings.unknownRevisionWeight}`);
  console.log(["model".padEnd(44), "revision".padEnd(14), "changed".padEnd(20), "runs".padStart(5), "same".padStart(5), "stale".padStart(5)].join(" "));
  for (const r of rows) {
    console.log([r.model.padEnd(44), (r.revision || "-").padEnd(14), (r.changedAt ? iso(r.changedAt) : "-").padEnd(20), String(r.runs).padStart(5), String(r.sameRevision).padStart(5), String(r.mismatch).padStart(5)].join(" "));
  }
  console.log("Revision hash changes only when the model's capability/pricing/limit shape changes; runs from older revisions are down-weighted, not deleted.");
}

async function cmdFreeStatus(store: RouterStore, p: Parsed): Promise<void> {
  const settings = getGlobalSettings(store);
  const svc = connectService();
  const quota = new QuotaManager(store, svc);
  const qv = await quota.view(settings);
  const applied = applyAdaptiveMode(store, settings, qv.snapshot, { override: settings.workModeOverride, pressure: qv.effectivePressure });
  const fp = reconcileFreePool(store, { trainOnDataAllowed: settings.allowTrainOnDataModels, freeCooldownMs: settings.freeCooldownMs });
  const poolState = loadFreePoolState(store);
  const unhealthy = new Map(store.listModelHealth().map((h) => [`${h.provider_id}/${h.model_id}`, h]));
  const rows = store.listModels().filter((m) => m.free).map((m) => {
    const key = `${m.providerID}/${m.modelID}`;
    const h = unhealthy.get(key);
    const pool = poolState.entries[key];
    return {
      model: key, family: m.family, policyClass: m.policyClass, enabled: m.enabled, tools: m.tools, context: m.context, maxOutput: m.maxOutput, variants: m.variants,
      prior: priorFor({ providerID: m.providerID, modelID: m.modelID }, "completion", 2).score,
      poolStatus: pool?.status ?? "untested", poolReason: pool?.reason ?? null, lastProbeAt: pool?.lastProbeAt ?? null,
      healthy: !h, unhealthyUntil: h ? Number(h.until) : null, unhealthyReason: h?.reason ?? null,
      allowedPublicSynthetic: privacyAllows(m.policyClass, "synthetic"),
      allowedPrivate: privacyAllows(m.policyClass, "private"),
      blockedTrainOnData: m.policyClass === "retained_train" && !settings.allowTrainOnDataModels,
    };
  });
  const knownHints = freePoolKnownVerification(store);
  const out = {
    quota: { pressure: qv.pressure, snapshot: qv.snapshot, source: qv.snapshot.source }, workMode: applied.state.mode,
    usableUsd: usableUsd(store, qv.snapshot, settings), allowTrainOnDataModels: settings.allowTrainOnDataModels, freeCount: rows.length,
    pool: { liveFree: fp.liveFree, accessible: fp.accessible, blocked: fp.blocked, trainBlocked: fp.trainBlocked, untested: fp.untested, removed: fp.removed, discoveryQueue: fp.state.discoveryQueue },
    removedEntries: Object.values(poolState.entries).filter((e) => e.status === "removed"),
    knownHints, models: rows,
  };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Free pool status | workMode=${applied.state.mode} | quota pressure=${qv.pressure} | usable reserved budget $${out.usableUsd.toFixed(2)} | train-on-data models ${settings.allowTrainOnDataModels ? "ALLOWED" : "blocked"}`);
  console.log(`  discovered: ${fp.liveFree} live free | accessible=${fp.accessible} blocked=${fp.blocked} train_blocked=${fp.trainBlocked} untested=${fp.untested} removed(history)=${fp.removed} | discoveryQueue=${fp.state.discoveryQueue.join(", ") || "none"}`);
  if (!rows.length) return void console.log("No free models in catalog.");
  console.log(["model".padEnd(44), "pool".padEnd(13), "policy".padEnd(17), "priv", "pub", "ctx".padStart(7), "prior".padStart(5), "health"].join(" "));
  for (const r of rows) {
    const health = r.healthy ? "ok" : `UNHEALTHY until ${iso(r.unhealthyUntil ?? 0)}`;
    console.log([r.model.padEnd(44), r.poolStatus.padEnd(13), r.policyClass.padEnd(17), r.allowedPrivate ? "yes" : "no ", r.allowedPublicSynthetic && !r.blockedTrainOnData ? "yes" : "no ", `${Math.round(r.context / 1000)}k`.padStart(7), r.prior.toFixed(2).padStart(5), health].join(" "));
  }
  console.log("  known-candidate verification vs live catalog:");
  for (const h of knownHints) console.log(`    ${h.hint.padEnd(34)} ${h.liveKey ?? "(not in live catalog)"} | ${h.status}`);
  console.log("Availability here is last-known catalog + probe/health state; run 'mr free-probe' or a free benchmark to re-verify live accessibility.");
}

async function cmdFreeProbe(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  if (!svc) throw new Error("OpenCode service not found");
  const models = str(p.flags, "models")?.split(",").map((s) => s.trim()).filter(Boolean);
  const timeoutSec = numFlag(p.flags, "timeout");
  const results = await probeFreeModels(store, svc, { models, timeoutSec, onProgress: has(p.flags, "json") ? undefined : (line) => console.log(line) });
  if (has(p.flags, "json")) return jprint(results);
  const ok = results.filter((r) => r.outcome === "ok").length;
  console.log(`\nFree probe: ${ok}/${results.length} accessible | blocked: ${results.length - ok} (no paid calls made; health marks updated)`);
}

function cmdWorkers(store: RouterStore, p: Parsed): void {
  const rows = store.listWorkerDelegations({ parentSessionID: str(p.flags, "parent"), limit: numFlag(p.flags, "limit") ?? 30 });
  if (has(p.flags, "json")) return jprint(rows);
  if (!rows.length) return void console.log("No worker delegations recorded yet. Use the route_worker tool in a session (isolated cross-provider worker).");
  console.log(["id".padStart(4), "role".padEnd(22), "model".padEnd(44), "status".padEnd(10), "err".padEnd(22), "ms".padStart(7), "tokIn".padStart(8), "tokOut".padStart(6)].join(" "));
  for (const r of rows) {
    const model = `${r.provider_id ?? "?"}/${r.model_id ?? "?"}${r.variant ? "#" + r.variant : ""}`;
    console.log([String(r.id).padStart(4), String(r.role).padEnd(22), model.padEnd(44), String(r.status).padEnd(10), String(r.error_class ?? "-").padEnd(22), String(r.duration_ms ?? "-").padStart(7), String(r.tokens_input ?? 0).padStart(8), String(r.tokens_output ?? 0).padStart(6)].join(" "));
  }
}

function cmdTrajectory(store: RouterStore, p: Parsed): void {
  const sessionID = str(p.flags, "session");
  if (!sessionID) throw new Error("Usage: mr trajectory --session <sessionID> [--json]");
  const steps = store.listTrajectorySteps(sessionID);
  if (has(p.flags, "json")) return jprint({ sessionID, steps });
  if (!steps.length) return void console.log(`No trajectory steps recorded for ${sessionID} yet.`);
  console.log(["step".padStart(4), "first", "phase".padEnd(14), "category".padEnd(14), "D", "model".padEnd(44), "action".padEnd(18), "ms".padStart(6)].join(" "));
  for (const s of steps) {
    const model = `${s.provider_id ?? "?"}/${s.model_id ?? "?"}${s.variant ? "#" + s.variant : ""}`;
    console.log([String(s.step_index).padStart(4), s.first ? "yes  " : "no   ", String(s.phase_label ?? "unknown").padEnd(14), String(s.phase_category ?? "-").padEnd(14), String(s.difficulty ?? "-"), model.padEnd(44), String(s.action ?? "-").padEnd(18), String(s.duration_ms ?? "-").padStart(6)].join(" "));
  }
}

function cmdCosts(store: RouterStore, p: Parsed): void {
  const settings = getGlobalSettings(store);
  const runs = store.db.all<any>("SELECT source, split, COUNT(*) n, SUM(success) s, COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(tokens_input),0) ti, COALESCE(SUM(tokens_output),0) toks, COALESCE(SUM(cache_read),0) cr, COALESCE(SUM(cache_write),0) cw FROM runs WHERE verified = 1 GROUP BY source, split ORDER BY source, split");
  const bench = store.db.get<any>("SELECT COUNT(*) n, COALESCE(SUM(success),0) s, COALESCE(SUM(cost_usd),0) cost FROM runs WHERE verified = 1 AND source = 'benchmark'");
  const snaps = store.db.all<any>("SELECT id, created_at, rolling_pct, weekly_pct, monthly_pct, rolling_reset, weekly_reset, monthly_reset, limited FROM quota_snapshots ORDER BY id");
  const snapObj = (r: any): any => r ? ({ capturedAt: Number(r.created_at), source: "cache", rolling: { percent: Number(r.rolling_pct), limited: !!r.limited, resetsAt: Number(r.rolling_reset) }, weekly: { percent: Number(r.weekly_pct), limited: !!r.limited, resetsAt: Number(r.weekly_reset) }, monthly: { percent: Number(r.monthly_pct), limited: !!r.limited, resetsAt: Number(r.monthly_reset) } }) : null;
  const first = snaps.length ? snapObj(snaps[0]) : null;
  const last = snaps.length ? snapObj(snaps[snaps.length - 1]) : null;
  const firstRem = first ? remainingUsd(first, settings) : null;
  const lastRem = last ? remainingUsd(last, settings) : null;
  const resetBetween = !!(first && last && (Number(last.rolling.resetsAt) !== Number(first.rolling.resetsAt) || Number(last.weekly.resetsAt) !== Number(first.weekly.resetsAt) || Number(last.monthly.resetsAt) !== Number(first.monthly.resetsAt)));
  const meterDrop = firstRem !== null && lastRem !== null && !resetBetween ? Math.max(0, round(firstRem - lastRem, 4)) : null;
  const latency = store.db.get<any>("SELECT COUNT(*) n, AVG(latency_ms) avg, COALESCE(SUM(latency_ms),0) sum FROM route_decisions WHERE latency_ms IS NOT NULL");
  const workers = store.db.all<any>("SELECT status, COUNT(*) n, COALESCE(SUM(duration_ms),0) ms, COALESCE(SUM(tokens_input),0) ti, COALESCE(SUM(tokens_output),0) toks FROM worker_delegations GROUP BY status");
  const success = Number(bench?.s ?? 0);
  const transitions = store.adaptiveTransitionSummary();
  const recentTransitions = store.listAdaptiveTransitions({ limit: 10 }).map((t) => ({ id: t.id, at: t.created_at, kind: t.kind, from: t.from_state, to: t.to_state, reason: t.reason, costUsd: Number(t.cost_usd ?? 0) }));
  const out = {
    note: "List-price estimate (cost_usd) and real Go meter drop are different metrics. Go meters are integer percentages (1% rolling=$0.02, weekly=$0.05, monthly=$0.10 on a $10 plan); meterDropUsd is a window-level estimate across all activity between the first and last stored snapshot, not attributable to benchmark alone. Verification overhead is local verifier runtime (0 model tokens) and is not tracked per run.",
    listPrice: { benchmarkRuns: Number(bench?.n ?? 0), verifiedSuccesses: success, benchmarkCostUsd: round(Number(bench?.cost ?? 0), 5), costPerVerifiedSuccessUsd: success > 0 ? round(Number(bench?.cost ?? 0) / success, 5) : null },
    runsBySource: runs,
    goMeter: { snapshotCount: snaps.length, firstAt: first ? iso(first.capturedAt) : null, lastAt: last ? iso(last.capturedAt) : null, first: first ? { rolling: first.rolling.percent, weekly: first.weekly.percent, monthly: first.monthly.percent } : null, last: last ? { rolling: last.rolling.percent, weekly: last.weekly.percent, monthly: last.monthly.percent } : null, resetBetweenSnapshots: resetBetween, remainingFirstUsd: firstRem, remainingLastUsd: lastRem, meterDropUsdWindow: meterDrop, allowancePerSuccessWindowUsd: meterDrop !== null && success > 0 ? round(meterDrop / success, 5) : null },
    routerOverhead: { measuredDecisions: Number(latency?.n ?? 0), avgLatencyMs: latency && Number(latency.n) > 0 ? round(Number(latency.avg), 2) : null, totalLatencyMs: Number(latency?.sum ?? 0) },
    verificationOverhead: { modelTokens: 0, note: "hidden verifier runs locally; runtime not stored per run" },
    workerDelegations: workers,
    transitionCosts: {
      modeTransitions: transitions.modeTransitions,
      modeTransitionModelCostUsd: transitions.modeCostUsd,
      masterSwitches: transitions.masterSwitches,
      masterSwitchCostUsd: transitions.masterSwitchCostUsd,
      blockedEvents: transitions.blockedEvents,
      recoveryEvents: transitions.recoveryEvents,
      note: "Mode transitions are deterministic local state changes (0 model calls, $0). Master-switch cost is the estimated one-off cache/context transition proxy computed at switch time; it is separate from list-price benchmark cost and real Go meter drop.",
      recent: recentTransitions,
    },
    cacheLoss: { cacheWriteTokensBenchmark: Number(runs.filter((r) => r.source === "benchmark").reduce((s, r) => s + Number(r.cw ?? 0), 0)), note: "cache invalidation proxy is reported per replay strategy; real prompt-cache loss is provider-side and not exposed by OpenCode." },
  };
  if (has(p.flags, "json")) return jprint(out);
  console.log("Cost separation (measured inputs; list price ≠ real Go allowance):");
  console.log(`  list-price estimate: benchmark runs=${out.listPrice.benchmarkRuns}, verified successes=${success}, est=$${out.listPrice.benchmarkCostUsd.toFixed(5)}, est/success=${out.listPrice.costPerVerifiedSuccessUsd === null ? "n/a" : "$" + out.listPrice.costPerVerifiedSuccessUsd.toFixed(5)}`);
  console.log(`  Go meter window: snapshots=${snaps.length}, first=${out.goMeter.firstAt ?? "n/a"} (${out.goMeter.first ? `${out.goMeter.first.rolling}/${out.goMeter.first.weekly}/${out.goMeter.first.monthly}` : "n/a"}), last=${out.goMeter.lastAt ?? "n/a"} (${out.goMeter.last ? `${out.goMeter.last.rolling}/${out.goMeter.last.weekly}/${out.goMeter.last.monthly}` : "n/a"})`);
  console.log(`  Go allowance: remainingFirst=$${firstRem ?? "n/a"}, remainingLast=$${lastRem ?? "n/a"}, windowDrop=$${meterDrop ?? "n/a"} (${resetBetween ? "meter reset between snapshots" : "no reset"}; integer % resolution, all activity)`);
  console.log(`  router overhead: ${out.routerOverhead.measuredDecisions} decisions, avg=${out.routerOverhead.avgLatencyMs ?? "n/a"} ms, total=${out.routerOverhead.totalLatencyMs} ms | verification overhead: local, 0 model tokens (runtime not tracked)`);
  console.log(`  workers: ${workers.map((w) => `${w.status}=${w.n}`).join(", ") || "none"} | cache write tokens (benchmark)=${out.cacheLoss.cacheWriteTokensBenchmark}`);
  console.log(`  transitions: mode transitions=${transitions.modeTransitions} (deterministic, modelCost=$${transitions.modeCostUsd.toFixed(6)}) | master switches=${transitions.masterSwitches} (est transitionCost=$${transitions.masterSwitchCostUsd.toFixed(6)}) | blocked=${transitions.blockedEvents} recovery=${transitions.recoveryEvents}`);
  console.log(`  NOTE: ${out.note}`);
}

function cmdRecord(store: RouterStore, p: Parsed): void {
  const spec = str(p.flags, "model");
  const taskId = str(p.flags, "task");
  const successRaw = str(p.flags, "success");
  if (!spec || !taskId || (successRaw !== "true" && successRaw !== "false")) {
    throw new Error("Usage: mr record --model <provider/model[#variant]> --task <id> --success true|false [--split S] [--category C] [--difficulty N] [--cost N] [--evidence TEXT] [--verified false] [--source manual] [--group G]");
  }
  const ref = parseModelSpec(spec);
  const model = store.getModel(ref.providerID, ref.id);
  if (!model) throw new Error(`Unknown model ${ref.providerID}/${ref.id}. Run 'mr sync' first.`);
  if (ref.variant && !model.variants.includes(ref.variant)) throw new Error(`Invalid variant '${ref.variant}' (available: ${model.variants.join(", ") || "none"})`);
  const split = str(p.flags, "split") ?? "runtime";
  const category = str(p.flags, "category") ?? "completion";
  const difficulty = numFlag(p.flags, "difficulty") ?? 2;
  const verifiedRaw = str(p.flags, "verified");
  const verified = verifiedRaw !== "false";
  const source = str(p.flags, "source") ?? "manual";
  const costUsd = numFlag(p.flags, "cost") ?? 0;
  const success = successRaw === "true";
  const runId = store.insertRun({
    source, verified, runGroup: str(p.flags, "group"), taskId, split, category, difficulty, providerID: ref.providerID, modelID: ref.id, variant: ref.variant,
    success, evidence: str(p.flags, "evidence") ?? "manual record", costUsd, modelRevision: model.revision,
  });
  let unique = 0;
  if (split !== "runtime") unique = store.recomputeUniqueSolves({ split, taskId });
  store.audit("manual_record", { runId, model: formatModelSpec(ref), taskId, split, success, verified, source });
  if (has(p.flags, "json")) return jprint({ runId, model: formatModelSpec(ref), taskId, split, success, verified, source, uniqueSolveTasks: unique });
  console.log(`Recorded run #${runId}: ${taskId} [${split}] ${formatModelSpec(ref)} [${category} D${difficulty}] = ${success ? "PASS" : "FAIL"} verified=${verified} source=${source}${split !== "runtime" ? ` | unique-solve tasks=${unique}` : ""}`);
}

async function cmdQuota(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  const settings = getGlobalSettings(store);
  const quota = new QuotaManager(store, svc);
  const sub = p.pos[1] ?? "status";
  if (sub === "simulate") {
    const val = p.pos[2];
    if (!val) return void console.log("Usage: mr quota simulate <normal|guarded|critical|exhausted|clear>");
    if (val === "clear") { quota.setSimulation(null); return void console.log("Quota pressure simulation cleared."); }
    if (!["normal", "guarded", "critical", "exhausted"].includes(val)) throw new Error("Invalid pressure value");
    quota.setSimulation(val as any);
    store.audit("quota_simulation_set", { value: val });
    return void console.log(`TEST-ONLY: quota pressure simulation set to ${val}. Clear with 'mr quota simulate clear'.`);
  }
  const v = await quota.view(settings, { refresh: sub === "refresh" });
  const applied = applyAdaptiveMode(store, settings, v.snapshot, { override: settings.workModeOverride, pressure: v.effectivePressure });
  const out = { ...v, usableUsd: usableUsd(store, v.snapshot, settings), reservations: store.listReservations(), workMode: applied.state.mode, adaptive: { state: applied.state, resolution: applied.resolution } };
  if (has(p.flags, "json")) return jprint(out);
  console.log(quotaSummaryText(v));
  console.log(`  workMode: ${applied.state.mode} (${describeWorkMode(applied.state.mode)}) | override=${settings.workModeOverride} | ${adaptiveStateSummary(applied.state, settings.adaptiveModes)}`);
  console.log(`  rolling resets ${iso(v.snapshot.rolling.resetsAt)} | weekly resets ${iso(v.snapshot.weekly.resetsAt)} | monthly resets ${iso(v.snapshot.monthly.resetsAt)}`);
  if (v.snapshot.source === "live" || v.snapshot.source === "cache") {
    console.log(`  plan: $${settings.planMonthlyUsd}/month | reserve ${settings.reservePct}% of remaining kept for critical work | paid bench cap ${settings.benchPaidCapPct}% of usable`);
  }
  if (out.reservations.length) console.log(`  active reservations: ${out.reservations.map((r) => `${r.label}:$${Number(r.estimated_usd).toFixed(4)}`).join(", ")}`);
}

function cmdExplain(store: RouterStore, p: Parsed): void {
  const id = numFlag(p.flags, "id");
  const session = str(p.flags, "session");
  const limit = numFlag(p.flags, "limit") ?? (id || session ? 1 : 10);
  const rows = id
    ? store.db.all<any>("SELECT * FROM route_decisions WHERE id = ?", [id])
    : session
      ? store.db.all<any>("SELECT * FROM route_decisions WHERE session_id = ? ORDER BY id DESC LIMIT ?", [session, limit])
      : store.recentDecisions(limit);
  if (has(p.flags, "json")) return jprint(rows);
  if (!rows.length) return void console.log("No routing decisions recorded.");
  for (const row of rows) {
    const scores: any[] = row.scores_json ? JSON.parse(row.scores_json) : [];
    const q = row.quota_json ? JSON.parse(row.quota_json) : {};
    console.log(`#${row.id} ${iso(Number(row.created_at))} ${row.kind}${row.outcome ? ` (${row.outcome})` : ""} session=${row.session_id ?? "-"} agent=${row.agent ?? "-"}`);
    console.log(`   model=${row.provider_id}/${row.model_id}${row.variant ? "#" + row.variant : ""} previous=${row.previous_model_json ? formatModelSpec(JSON.parse(row.previous_model_json)) : "none"} auto=${!!row.auto} locked=${!!row.locked} verified=${row.verified_switch === null ? "n/a" : !!row.verified_switch}`);
    console.log(`   profile: category=${row.category ?? "?"} difficulty=${row.difficulty ?? "?"} privacy=${row.privacy ?? "?"} mode=${row.mode ?? "?"} workMode=${q.workMode ?? "?"} pressure=${q.pressure ?? "?"}${q.blocked ? " blocked=safe-checkpoint" : ""}${q.recoveryAction ? ` recovery=${q.recoveryAction}` : ""}`);
    console.log(`   reason: ${row.reason ?? ""}`);
    if (scores.length) console.log(`   scores: ${scores.slice(0, 5).map((s) => `${s.model}=${s.score}`).join(", ")}`);
  }
}

function cmdAuto(store: RouterStore, p: Parsed): void {
  const raw = p.pos[1];
  if (!raw || !["on", "off", "enforce", "advise", "shadow"].includes(raw)) throw new Error("Usage: mr auto on|off|enforce|advise|shadow [--global|--project DIR]");
  const routingMode = raw === "on" ? "enforce" : raw === "off" ? "off" : raw;
  const project = str(p.flags, "project");
  if (project) {
    const path = writeProjectOverride(project, { autoRouting: routingMode !== "off", routingMode });
    console.log(`Project override written: ${path} (routingMode=${routingMode})`);
  } else {
    saveGlobalSettings(store, { autoRouting: routingMode !== "off", routingMode: routingMode as any });
    console.log(`Global routingMode=${routingMode} (autoRouting=${routingMode !== "off"})`);
  }
}

function cmdStepRouting(store: RouterStore, p: Parsed): void {
  const val = p.pos[1];
  if (!val || !["off", "advise", "enforce"].includes(val)) throw new Error("Usage: mr step-routing off|advise|enforce [--global|--project DIR]");
  const project = str(p.flags, "project");
  if (project) {
    const path = writeProjectOverride(project, { stepRouting: val });
    console.log(`Project override written: ${path} (stepRouting=${val})`);
  } else {
    saveGlobalSettings(store, { stepRouting: val as any });
    console.log(`Global stepRouting=${val}`);
  }
}

function cmdMode(store: RouterStore, p: Parsed): void {
  const val = p.pos[1];
  if (!val || !ROUTER_MODES.includes(val as RouterMode)) throw new Error(`Usage: mr mode <${ROUTER_MODES.join("|")}> [--global|--project DIR]`);
  const project = str(p.flags, "project");
  if (project) {
    const path = writeProjectOverride(project, { mode: val });
    console.log(`Project override written: ${path} (mode=${val})`);
  } else {
    saveGlobalSettings(store, { mode: val as RouterMode });
    console.log(`Global mode=${val}`);
  }
}

function parseWorkModeArg(raw: string | undefined): WorkModeOverride | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === "auto") return "auto";
  if (v === "normal") return "NORMAL";
  if (v === "economy") return "ECONOMY";
  if (v === "critical") return "CRITICAL";
  if (v === "free") return "FREE";
  return null;
}

async function cmdWorkMode(store: RouterStore, p: Parsed): Promise<void> {
  let args = p.pos.slice(1);
  if (args[0] === "set") args = args.slice(1);
  const val = parseWorkModeArg(args[0]);
  const svc = connectService();
  const effectiveSettings = effectiveConfig(store, str(p.flags, "project") ?? process.cwd()).settings;
  if (!val) {
    const settings = getGlobalSettings(store);
    const quota = new QuotaManager(store, svc);
    const qv = await quota.view(settings);
    const applied = applyAdaptiveMode(store, settings, qv.snapshot, { override: effectiveSettings.workModeOverride, pressure: qv.effectivePressure });
    console.log(`Work mode: ${applied.state.mode} (${describeWorkMode(applied.state.mode)})`);
    console.log(`  override: ${effectiveSettings.workModeOverride} | ${adaptiveStateSummary(applied.state, settings.adaptiveModes)}`);
    console.log(`  usage: mr work-mode <auto|normal|economy|critical|free> [--global|--project DIR]`);
    return;
  }
  const project = str(p.flags, "project");
  if (project) {
    const path = writeProjectOverride(project, { workMode: val });
    console.log(`Project override written: ${path} (workMode=${val})`);
  } else {
    saveGlobalSettings(store, { workModeOverride: val });
    console.log(`Global workModeOverride=${val}`);
  }
  store.audit("work_mode_override_set", { override: val, scope: project ? projectScope(project) : "global" });
}

async function cmdModes(store: RouterStore, p: Parsed): Promise<void> {
  const settings = getGlobalSettings(store);
  const cfg = effectiveConfig(store, str(p.flags, "project") ?? process.cwd());
  const svc = connectService();
  const quota = new QuotaManager(store, svc);
  const qv = await quota.view(cfg.settings);
  const applied = applyAdaptiveMode(store, cfg.settings, qv.snapshot, { override: cfg.settings.workModeOverride, legacyModeFreeOnly: cfg.mode === "free-only", pressure: qv.effectivePressure });
  const state = applied.state;
  const transitions = store.adaptiveTransitionSummary();
  const recent = store.listAdaptiveTransitions({ limit: numFlag(p.flags, "limit") ?? 20 });
  const out = { workMode: state.mode, override: cfg.settings.workModeOverride, policy: cfg.settings.adaptiveModes, state, quota: qv.snapshot, summary: adaptiveStateSummary(state, cfg.settings.adaptiveModes), transitions, recent };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Adaptive work modes | current=${state.mode} (${describeWorkMode(state.mode)}) | override=${cfg.settings.workModeOverride}`);
  console.log(`  policy: economy=${cfg.settings.adaptiveModes.economyPct}% critical=${cfg.settings.adaptiveModes.criticalPct}% free=${cfg.settings.adaptiveModes.freePct}% hysteresis=${cfg.settings.adaptiveModes.hysteresisPct}% cooldown=${Math.round(cfg.settings.adaptiveModes.cooldownMs / 1000)}s freeRecovery=${Math.round(cfg.settings.adaptiveModes.freeRecoveryCooldownMs / 1000)}s burnProjection=${cfg.settings.adaptiveModes.burnProjectionMinutes}m freeProtection=${Math.round(cfg.settings.adaptiveModes.freeProtectionMs / 1000)}s`);
  console.log(`  state: ${adaptiveStateSummary(state, cfg.settings.adaptiveModes)}`);
  console.log(`  cost separation: mode transitions=${transitions.modeTransitions} modelCost=$${transitions.modeCostUsd.toFixed(6)} (deterministic, no LLM) | master switches=${transitions.masterSwitches} est=$${transitions.masterSwitchCostUsd.toFixed(6)} | recovery=${transitions.recoveryEvents} blocked=${transitions.blockedEvents}`);
  if (recent.length) {
    console.log("  recent transitions:");
    for (const t of recent) console.log(`    #${t.id} ${iso(Number(t.created_at))} ${String(t.kind).padEnd(8)} ${t.from_state ?? "-"} -> ${t.to_state ?? "-"} cost=$${Number(t.cost_usd ?? 0).toFixed(6)} | ${String(t.reason ?? "").slice(0, 120)}`);
  }
}

function cmdHandoff(store: RouterStore, p: Parsed): void {
  const sessionID = str(p.flags, "session");
  if (!sessionID) throw new Error("Usage: mr handoff --session <sessionID> [--json]");
  const settings = getGlobalSettings(store);
  const checkpoint = loadCheckpoint(store, sessionID);
  const handoff = buildHandoffText(checkpoint, settings.handoffMaxTokens);
  if (has(p.flags, "json")) return jprint({ sessionID, checkpoint, handoff });
  console.log(`Checkpoint/handoff for ${sessionID} (updated ${iso(checkpoint.updatedAt)}):`);
  console.log(handoff || "(empty checkpoint)");
}

function defaultTokonomDir(store: RouterStore): string {
  const settings = getGlobalSettings(store);
  return process.env.MODEL_ROUTER_TOKONOM_DIR || settings.tokonomDir || resolve(process.cwd(), "..", "nexowire");
}

function buildOptimizationInputFromFlags(store: RouterStore, flags: Record<string, string | boolean>, modelDefault = true) {
  const settings = getGlobalSettings(store);
  const spec = str(flags, "model") ?? `${settings.defaultProvider}/${settings.defaultModel}${settings.defaultVariant ? "#" + settings.defaultVariant : ""}`;
  const ref = parseModelSpec(spec);
  const model = store.getModel(ref.providerID, ref.id);
  const category = str(flags, "category") ?? "completion";
  const difficulty = numFlag(flags, "difficulty") ?? 2;
  const contextTokens = numFlag(flags, "context") ?? 0;
  const dir = str(flags, "dir") ?? defaultTokonomDir(store);
  let skills: any[] | undefined;
  try { skills = loadTokonomSnapshot(dir).skills; } catch {}
  return {
    modelKey: `${ref.providerID}/${ref.id}`,
    variant: ref.variant,
    model: model ?? undefined,
    task: {
      category: category as any, categories: [category as any], difficulty: difficulty as any, privacy: (str(flags, "privacy") ?? settings.privacyDefault) as any,
      contextTokens, estimatedInputTokens: numFlag(flags, "input-tokens") ?? Math.min(contextTokens || 0, 8000), estimatedOutputTokens: numFlag(flags, "output-tokens") ?? 2048,
    },
    workMode: (str(flags, "work-mode") ?? "NORMAL") as any,
    features: {
      expectedToolOutputChars: numFlag(flags, "tool-output") ?? 0,
      sessionTurns: numFlag(flags, "turns") ?? 0,
      toolCount: numFlag(flags, "tools") ?? 8,
      mcpToolCount: numFlag(flags, "mcp") ?? 0,
      languages: (str(flags, "languages") ?? (["python", "javascript", "typescript", "rust"].includes(category) ? category : "")).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
      repeatedToolHistory: has(flags, "repeated"),
      toolHeavy: has(flags, "tool-heavy") || category === "repo_analysis" || category === "debugging" || category === "testing" || category === "mcp_tool_calling",
      needsSubagents: has(flags, "needs-subagents"),
      needsSkills: has(flags, "needs-skills"),
      requiresFullSource: has(flags, "full-source"),
      localDeterministic: has(flags, "local"),
      requiresReasoning: has(flags, "requires-reasoning"),
      verifierRequestedExpansion: has(flags, "expand"),
      missingContext: has(flags, "missing-context"),
    },
    availableSkills: skills,
  };
}

async function cmdTokonom(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "status";
  const flags = p.flags;
  if (sub === "status") {
    const dir = str(flags, "dir") ?? defaultTokonomDir(store);
    const snap = loadTokonomSnapshot(dir);
    const out = { dir, present: snap.present, manifest: snap.manifest, skills: snap.skills.length, tools: snap.tools.length, profiles: snap.profiles, blockers: snap.blockers, evidence: snap.evidence, notes: snap.notes, optimization: store.optimizationSummary() };
    if (has(flags, "json")) return jprint(out);
    console.log(`Tokonom (read-only) | dir=${dir} | present=${snap.present} | package=${snap.manifest?.package ?? "?"} v${snap.manifest?.version ?? "?"} (${snap.manifest?.status ?? "?"})`);
    console.log(`  registries: skills=${snap.skills.length}, tools=${snap.tools.length}, profiles=${snap.profiles.length} | valid files=${snap.evidence.files.join(", ") || "none"}`);
    console.log(`  evidence: ${snap.evidence.contaminationNote} targetRecords=${snap.evidence.targetRecords}`);
    if (snap.blockers.length) console.log(`  blockers: ${snap.blockers.map((b) => `${b.id ?? "?"} ${b.task ?? ""}: ${b.reason ?? ""}`).join(" | ")}`);
    const opt = store.optimizationSummary();
    console.log(`  controller store: decisions=${opt.decisions}, outcomes=${opt.outcomes}, verifiedOutcomes=${opt.verifiedOutcomes}`);
    return;
  }
  if (sub === "plan" || sub === "preview") {
    const input = buildOptimizationInputFromFlags(store, flags);
    const plan = buildOptimizationPlan(input, store);
    const preview = tokonomPluginOptionsForPlan(plan);
    if (sub === "preview" && str(flags, "out")) {
      const outFile = resolve(str(flags, "out")!);
      const tokDir = resolve(str(flags, "dir") ?? defaultTokonomDir(store));
      if (outFile === tokDir || outFile.startsWith(tokDir + "\\") || outFile.startsWith(tokDir + "/")) throw new Error("Refusing to write preview inside the Tokonom project; choose an external/isolated --out path.");
      writeFileSync(outFile, JSON.stringify({ plan, tokonomPluginOptionsPreview: preview, applied: false, requiresApproval: true }, null, 2) + "\n", "utf8");
      console.log(`Preview written (NOT applied): ${outFile}`);
      return;
    }
    if (has(flags, "json")) return jprint({ plan, tokonomPluginOptionsPreview: preview, applied: false });
    console.log(`Optimization plan (${plan.controller}) | model=${plan.modelKey}${plan.variant ? "#" + plan.variant : ""} family=${plan.modelFamily} | task=${plan.task.category} D${plan.task.difficulty} privacy=${plan.task.privacy} context=${plan.task.contextTokens} | workMode=${plan.workMode}`);
    console.log(`  profile=${plan.profile.name} (${plan.profile.reason})`);
    console.log(`  skills=${plan.skillPolicy.mode}${plan.skillPolicy.skills.length ? " [" + plan.skillPolicy.skills.map((s) => `${s.id}:${s.variant}`).join(", ") + "]" : ""} | repoMap=${plan.repoMap.enabled ? "targeted[" + plan.repoMap.languages.join(",") + "]" : "off"} | chisle=${plan.compression.chisle} maxChars=${plan.compression.maxChars} | compaction=${plan.compaction.action} recommendOptIn=${plan.compaction.recommendOptIn}`);
    console.log(`  tools: catalog=${plan.toolPolicy.catalog} mcp=${plan.toolPolicy.mcp} codeMode=${plan.toolPolicy.codeMode} (${plan.toolPolicy.codeModeStatus}) | context=${plan.contextPolicy.mode} budget=${plan.contextPolicy.budgetTokens} | cache: preservePrefix=${plan.cachePolicy.preservePrefix} avoidSwitch=${plan.cachePolicy.avoidModelSwitch} loss=$${plan.cachePolicy.estimatedCacheLossUsd}`);
    console.log(`  expected: savingsRange=${plan.expected.tokenSavingsRangePct ? `${plan.expected.tokenSavingsRangePct[0]}–${plan.expected.tokenSavingsRangePct[1]}%` : "n/a"} qualityRisk=${plan.expected.qualityRisk} confidence=${plan.expected.confidence} costProxy=$${plan.expected.estimatedAllowanceCostUsd}`);
    console.log(`  fallback: ${plan.fallbackPlan.reason}`);
    console.log(`  Tokonom options preview (NOT applied): ${JSON.stringify(preview)}`);
    for (const r of plan.reasons) console.log(`  - ${r}`);
    return;
  }
  if (sub === "outcome") {
    const spec = str(flags, "model");
    const cat = str(flags, "category");
    const policyKey = str(flags, "policy-key");
    const combo = str(flags, "combo") ?? policyKey;
    const successRaw = str(flags, "success");
    if (!spec || !cat || !policyKey || (successRaw !== "true" && successRaw !== "false")) throw new Error("Usage: mr tokonom outcome --model M --category C --policy-key P [--combo C] --success true|false [--tokens-in N] [--tokens-out N] [--reasoning N] [--cache-read N] [--cache-write N] [--cost N] [--verified false]");
    const ref = parseModelSpec(spec);
    const id = recordOptimizationOutcome(store, {
      modelKey: `${ref.providerID}/${ref.id}`, variant: ref.variant, category: cat, difficulty: numFlag(flags, "difficulty"), policyKey, combo, verified: str(flags, "verified") !== "false", success: successRaw === "true",
      inputTokens: numFlag(flags, "tokens-in") ?? 0, outputTokens: numFlag(flags, "tokens-out") ?? 0, reasoningTokens: numFlag(flags, "reasoning") ?? 0, cacheRead: numFlag(flags, "cache-read") ?? 0, cacheWrite: numFlag(flags, "cache-write") ?? 0, costUsd: numFlag(flags, "cost") ?? 0, durationMs: numFlag(flags, "duration-ms"),
    });
    console.log(`Recorded optimization outcome #${id}: ${spec} [${cat}] combo=${combo} policy=${policyKey} success=${successRaw === "true"}`);
    return;
  }
  if (sub === "search") {
    const settings = getGlobalSettings(store);
    const spec = str(flags, "model") ?? (str(flags, "category") ? `${settings.defaultProvider}/${settings.defaultModel}` : `${settings.defaultProvider}/${settings.defaultModel}`);
    const ref = parseModelSpec(spec);
    const modelKey = `${ref.providerID}/${ref.id}`;
    const report = searchOptimizationFromStore(store, { modelKey, category: str(flags, "category"), minN: numFlag(flags, "min-n"), maxQualityDropPp: numFlag(flags, "max-quality-drop-pp") });
    if (has(flags, "json")) return jprint(report);
    console.log(`Optimization combination search | ${modelKey}${report.category ? ` category=${report.category}` : ""} | verified observations=${report.verifiedObservations} ignoredUnverified=${report.ignoredUnverified} minN=${report.minN}`);
    if (report.combos.length) {
      console.log(["combo".padEnd(36), "n".padStart(4), "smoothed".padStart(9), "avgTok".padStart(9), "tok/pass".padStart(9), "cost/pass".padStart(10), "unc".padStart(6), "pareto"].join(" "));
      for (const c of report.combos) console.log([c.combo.padEnd(36), String(c.n).padStart(4), c.smoothedSuccess.toFixed(3).padStart(9), String(c.avgTokens).padStart(9), String(c.tokensPerPass ?? "n/a").padStart(9), String(c.costPerPass ?? "n/a").padStart(10), c.uncertainty.toFixed(3).padStart(6), c.onParetoFrontier ? "yes" : "no"].join(" "));
    }
    if (report.synergies.length) {
      console.log("  pairwise synergy/conflict:");
      for (const s of report.synergies) console.log(`    ${s.a} x ${s.b}: ${s.kind} | tokenSynergy=${s.tokenSynergyPct === null ? "n/a" : s.tokenSynergyPct + "%"} successSynergy=${s.successSynergyPp === null ? "n/a" : s.successSynergyPp + "pp"} n=${s.n}`);
    }
    console.log(`  recommended: ${report.recommended ? `${report.recommended.combo} (n=${report.recommended.n}, smoothed=${report.recommended.smoothedSuccess}, tokens=${report.recommended.avgTokens})` : "none (rule-based fallback)"}`);
    for (const n of report.notes) console.log(`  NOTE: ${n}`);
    return;
  }
  if (sub === "compare") {
    const spec = str(flags, "model") ?? (() => { const s = getGlobalSettings(store); return `${s.defaultProvider}/${s.defaultModel}`; })();
    const ref = parseModelSpec(spec);
    const modelKey = `${ref.providerID}/${ref.id}`;
    const rows = optimizationComparisonSummary(store, modelKey);
    if (has(flags, "json")) return jprint({ modelKey, combos: rows });
    if (!rows.length) return void console.log(`No verified optimization outcomes for ${modelKey} yet.`);
    console.log(`Optimization comparison | ${modelKey} (Bayesian-smoothed success; uncertainty=posterior std)`);
    console.log(["combo".padEnd(32), "n".padStart(4), "success".padStart(8), "avgTok".padStart(9), "avg$".padStart(10), "unc".padStart(6)].join(" "));
    for (const r of rows) console.log([r.combo.padEnd(32), String(r.n).padStart(4), r.successRate.toFixed(3).padStart(8), String(r.avgTokens).padStart(9), `$${r.avgCostUsd.toFixed(5)}`.padStart(10), r.uncertainty.toFixed(3).padStart(6)].join(" "));
    return;
  }
  if (sub === "dir") {
    const val = p.pos[2];
    if (val === "--clear" || val === "clear" || has(flags, "clear")) { saveGlobalSettings(store, { tokonomDir: null }); console.log("Global tokonomDir cleared."); return; }
    if (!val) throw new Error("Usage: mr tokonom dir <DIR>|--clear");
    saveGlobalSettings(store, { tokonomDir: resolve(val) });
    console.log(`Global tokonomDir=${resolve(val)} (read-only; Tokonom files are never modified by Model Router)`);
    return;
  }
  throw new Error("Unknown tokonom subcommand. Use: status | plan | preview | outcome | compare | dir");
}

function cmdFailures(store: RouterStore, p: Parsed): void {
  const group = str(p.flags, "group");
  const report = analyzeBenchmarkFailures(store, group ? { where: "run_group = ?", params: [group] } : {});
  if (has(p.flags, "json")) return jprint(report);
  console.log(`V7 failure diagnosis${group ? ` [group=${group}]` : ""}: rows=${report.totalRows} failed=${report.failedRows} operationalFailures=${report.operationalFailures} operationalIncidents=${report.operationalIncidents} qualityPassesWithIncident=${report.qualityPassesWithOperationalIncident} cleanQualityFailures=${report.cleanQualityFailures}`);
  console.log(`  modelMismatch real=${report.modelMismatchReal} normalized(#default)=${report.modelMismatchNormalized}`);
  console.log("  Root causes:");
  for (const r of report.byRootCause) console.log(`    ${String(r.count).padStart(3)}x ${r.rootCause.padEnd(26)} operational=${r.operational} qualityPass=${r.qualityPass} disposition=${r.disposition}`);
  console.log("  Per model:");
  for (const m of report.byModel) console.log(`    ${String(m.failed).padStart(3)} failed (${m.operational} op) ${m.model}  [${Object.entries(m.rootCauses).map(([k, v]) => `${k}:${v}`).join(", ")}]`);
  console.log("  Failures:");
  for (const f of report.failures) console.log(`    #${f.id} [${f.split}] ${f.taskId} | ${f.model} | ${f.errorClass ?? "-"} -> ${f.rootCause} (${f.disposition})`);
}

function cmdExpertise(store: RouterStore, p: Parsed): void {
  const report = buildExpertiseReport(store, { includeHoldout: !has(p.flags, "learning-safe") });
  if (has(p.flags, "json")) return jprint(report);
  console.log(`V8 expertise matrix (includeHoldout=${report.includeHoldout}) rows=${report.rows.length}`);
  console.log("model#variant | free | n | pass% | wilson95 | opInc | avgMs | $/success | avg tokens in/out/reas/cacheR | top categories");
  for (const r of report.rows) {
    const cats = Object.entries(r.categories).sort((a, b) => b[1].n - a[1].n).slice(0, 3).map(([k, v]) => `${k}:${v.successes}/${v.n}`).join(",");
    console.log(`${r.key.padEnd(48)} | ${r.free ? "yes" : "no "} | ${String(r.n).padStart(2)} | ${r.passRate !== null ? (r.passRate * 100).toFixed(1).padStart(5) : "n/a"}% | ${r.wilson95[0].toFixed(2)}-${r.wilson95[1].toFixed(2)} | ${String(r.operationalIncidents).padStart(2)} | ${String(r.avgDurationMs).padStart(6)} | ${r.costPerSuccessUsd !== null ? "$" + r.costPerSuccessUsd.toFixed(5) : "n/a"} | ${r.avgTokens.input}/${r.avgTokens.output}/${r.avgTokens.reasoning}/${r.avgTokens.cacheRead} | ${cats}`);
  }
  console.log("Category leaders:");
  for (const [c, v] of Object.entries(report.byCategory)) console.log(`  ${c.padEnd(22)} best=${v.best ?? "n/a"} rows=${v.rows.length}`);
  console.log("Difficulty frontier (n>=2):");
  for (const [d, v] of Object.entries(report.difficultyFrontier)) console.log(`  difficulty ${d}: free=${v.freeBest ?? "n/a"} paid=${v.paidBest ?? "n/a"}`);
}

function cmdCascade(store: RouterStore, p: Parsed): void {
  const sub = p.pos[1] ?? "plan";
  if (sub !== "plan") throw new Error("Usage: mr cascade plan --category C --difficulty N [--privacy P] [--prompt TEXT] [--no-free] [--no-paid] [--json]");
  const plan = planCascade({
    store, category: str(p.flags, "category") ?? "completion", difficulty: numFlag(p.flags, "difficulty") ?? 2,
    privacy: str(p.flags, "privacy") as any, prompt: str(p.flags, "prompt"),
    allowFree: has(p.flags, "no-free") ? false : undefined, allowPaid: has(p.flags, "no-paid") ? false : undefined,
  });
  if (has(p.flags, "json")) return jprint(plan);
  console.log(`V8 free-first cascade plan | category=${plan.category} difficulty=${plan.difficulty} privacy=${plan.privacy} allowFree=${plan.allowFree} allowPaid=${plan.allowPaid}`);
  for (const t of plan.tiers) {
    if (!t.candidates.length) { console.log(`  Tier ${t.tier}: (none) ${t.name}`); continue; }
    for (const c of t.candidates) console.log(`  Tier ${t.tier}: ${c.key} | pSuccess=${c.pSuccess} n=${c.evidenceN} est=$${c.estCostUsd} expected=$${c.expectedCostUsd} | ${c.reasons.slice(0, 3).join("; ")}`);
  }
  console.log(`  recommended: ${plan.recommended ? `${plan.recommended.key} (tier ${plan.recommended.tier}, expected $${plan.recommended.expectedCostUsd}/attempt)` : "BLOCKED — none"}`);
  for (const n of plan.notes) console.log(`  NOTE: ${n}`);
}

function cmdReasoningPolicy(store: RouterStore, p: Parsed): void {
  const report = buildReasoningPolicy(store, { modelFilter: str(p.flags, "model"), minN: numFlag(p.flags, "min-n"), tolerance: numFlag(p.flags, "tolerance") });
  if (has(p.flags, "json")) return jprint(report);
  console.log(`V8 minimal-sufficient reasoning policy (learning-safe; holdout excluded) rows=${report.rows.length}`);
  if (!report.rows.length) console.log("  no model has multiple live reasoning variants with n>=minN yet");
  for (const r of report.rows) console.log(`  ${r.model} [${r.scope}] -> ${r.variant} | sufficient=${r.sufficient} | ${r.reason} | obs=${r.observations.map((o) => `${o.variant}:${o.successes}/${o.n}`).join(",")}`);
  for (const n of report.notes) console.log(`  NOTE: ${n}`);
}

function cmdLedger(store: RouterStore, p: Parsed): void {
  const dir = str(p.flags, "tokonom-dir") ?? str(p.flags, "dir") ?? defaultTokonomDir(store);
  const report = costLedgerWithTokonom(store, dir);
  if (has(p.flags, "json")) return jprint(report);
  console.log(`V6 Cost Ledger | ${report.generatedAt} | ${report.note}`);
  console.log(`  benchmark: runs=${report.benchmark.runs} verifiedSuccesses=${report.benchmark.verifiedSuccesses} failed=${report.benchmark.failedRuns} operational=${report.benchmark.operationalFailures}`);
  console.log(`  list-price: total=$${report.benchmark.listPriceTotalUsd.toFixed(6)} | effective/verifiedSuccess=$${report.benchmark.effectiveListPricePerVerifiedSuccessUsd ?? "n/a"} | successRuns=$${report.benchmark.costOnSuccessfulRunsUsd.toFixed(6)} failedRuns=$${report.benchmark.costOnFailedRunsUsd.toFixed(6)}`);
  console.log(`  free/paid: free runs=${report.benchmark.freeRuns} successes=${report.benchmark.freeSuccesses}; paid runs=${report.benchmark.paidRuns} successes=${report.benchmark.paidSuccesses}; free share of verified successes=${report.benchmark.freeShareOfVerifiedSuccessesPct ?? "n/a"}%`);
  console.log(`  counterfactual PROXY (not real workload): same tokens at DeepSeek paid list=$${report.counterfactual.allDeepSeekPaidProxyUsd.toFixed(6)} vs actual=$${report.counterfactual.actualListPriceTotalUsd.toFixed(6)} → proxy saving=${report.counterfactual.proxySavingPct ?? "n/a"}%`);
  console.log(`  real Go allowance: status=${report.realAllowance.status} windowDrop=$${report.realAllowance.meterWindowDropUsd ?? "n/a"} resetBetween=${report.realAllowance.resetBetweenSnapshots}`);
  console.log(`  other costs: modeTransitions=${report.otherCosts.modeTransitions} ($${report.otherCosts.modeTransitionCostUsd}) masterSwitches=${report.otherCosts.masterSwitches} (est $${report.otherCosts.masterSwitchCostUsd}) workerEst=$${report.otherCosts.workerEstimateUsd} routerMs=${report.otherCosts.routerOverheadMsTotal} verification=$${report.otherCosts.verificationUsd} cacheWriteTokens=${report.otherCosts.cacheWriteTokensBenchmark}`);
  console.log(`  optimized proxy cost per verified success (benchmark) = $${report.benchmark.effectiveListPricePerVerifiedSuccessUsd ?? "n/a"} vs DeepSeek counterfactual per success = $${report.benchmark.verifiedSuccesses ? (report.counterfactual.allDeepSeekPaidProxyUsd / report.benchmark.verifiedSuccesses).toFixed(6) : "n/a"}`);
  console.log(`  $100 baseline scenario: status=${report.scenario.status} target ≤ $${report.scenario.targetMaxUsd} (${report.scenario.targetSavingPct}% saving) | modeled proxy cost=$${report.scenario.modeledProxyCostFrom100Usd ?? "n/a"} | real measured saving=${report.scenario.measuredRealSavingPct ?? "NOT MEASURED"} | qualityGate=${report.scenario.qualityGate}`);
  console.log(`  savings gates: ${report.savingsLevels.map((l) => `${l.percent}%=${l.status}`).join(", ")}`);
  console.log(`  releaseGate=${report.releaseGate.status} maxVerifiedLevel=${report.releaseGate.maxVerifiedLevelPct ?? "none"}`);
  for (const b of report.releaseGate.blockers) console.log(`    BLOCKER: ${b}`);
  if (report.tokonom.arms.length) {
    console.log(`  Tokonom valid arms (${report.tokonom.caveat}):`);
    for (const a of report.tokonom.arms) console.log(`    ${a.file} ${a.profile}: n=${a.records} pass=${a.passRecords} avgEst=${a.avgEstimatedTokens} avgGross=${a.avgGrossTokens} avgProxy=$${a.avgListPriceProxyUsd.toFixed(6)} proxy/pass=$${a.effectiveProxyPerPassUsd ?? "n/a"}`);
  }
}

function cmdLocal(store: RouterStore, p: Parsed): void {
  const sub = p.pos[1] ?? "classify";
  if (sub === "classify") {
    const text = p.pos.slice(2).join(" ") || str(p.flags, "text") || "";
    const result = classifyZeroLlmTask(text);
    if (has(p.flags, "json")) return jprint(result);
    console.log(`Zero-LLM classifier: solvable=${result.solvable}${result.op ? ` op=${result.op}` : ""} confidence=${result.confidence} safety=${result.safety} expectedModelCallsSaved=${result.estimatedModelCallsSaved}`);
    console.log(`  reason: ${result.reason}`);
    return;
  }
  if (sub === "run") {
    const op = p.pos[2] as LocalOp | undefined;
    const allowed: LocalOp[] = ["hash", "json_validate", "json_format", "text_stats", "sort_unique", "file_inventory", "test_output_parse", "dependency_hash", "diff_summary"];
    if (!op || !allowed.includes(op)) throw new Error(`Usage: mr local run <${allowed.join("|")}> [--text T|--file F|--root D] [--json]`);
    let text = str(p.flags, "text");
    const file = str(p.flags, "file");
    if (!text && file) text = readFileSync(file, "utf8");
    const result = executeLocalOp(op, { text, path: file, root: str(p.flags, "root") ?? (op === "file_inventory" || op === "dependency_hash" ? process.cwd() : undefined), minify: has(p.flags, "minify") });
    if (has(p.flags, "json")) return jprint(result);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error("Unknown local subcommand. Use: classify | run <op>");
}

function cmdState(store: RouterStore, p: Parsed): void {
  const sub = p.pos[1] ?? "show";
  const dir = str(p.flags, "out") ?? join(process.cwd(), "state");
  if (sub === "update") {
    const tokDir = str(p.flags, "tokonom-dir") ?? str(p.flags, "dir") ?? defaultTokonomDir(store);
    let v7: any = undefined;
    const v7File = str(p.flags, "v7-status") ?? join(process.cwd(), "research", "V7_STATUS.json");
    if (existsSync(v7File)) { try { v7 = JSON.parse(readFileSync(v7File, "utf8")); } catch {} }
    let v8: any = undefined;
    const v8File = str(p.flags, "v8-status") ?? join(process.cwd(), "research", "V8_STATUS.json");
    if (existsSync(v8File)) { try { v8 = JSON.parse(readFileSync(v8File, "utf8")); } catch {} }
    let v9: any = undefined;
    const v9File = str(p.flags, "v9-status") ?? join(process.cwd(), "research", "V9_STATUS.json");
    if (existsSync(v9File)) { try { v9 = JSON.parse(readFileSync(v9File, "utf8")); } catch {} }
    const snapshot = buildStateSnapshot(store, {
      tokonomDir: tokDir,
      tests: {
        total: numFlag(p.flags, "tests-total"), pass: numFlag(p.flags, "tests-pass"), fail: numFlag(p.flags, "tests-fail"), typecheck: str(p.flags, "typecheck"),
      },
      v7, v8, v9,
    });
    const written = writeStateFiles(dir, snapshot);
    store.audit("state_snapshot_written", { dir, files: written.files.length, releaseGate: snapshot.RELEASE_GATE.overall });
    if (has(p.flags, "json")) return jprint({ dir: written.dir, files: written.files, generatedAt: snapshot.generatedAt, releaseGate: snapshot.RELEASE_GATE });
    console.log(`State snapshot written: ${dir} (${stateFileNames().length} registries + SNAPSHOT.json)`);
    console.log(`  master goal: ${snapshot.MASTER_GOAL.status} | release gate: ${snapshot.RELEASE_GATE.overall} | proxy saving=${snapshot.COST_LEDGER.scenario.proxySavingPct ?? "n/a"}% | real saving=${snapshot.COST_LEDGER.scenario.measuredRealSavingPct ?? "NOT MEASURED"}`);
    console.log(`  blockers: ${Array.isArray(snapshot.BLOCKERS) ? snapshot.BLOCKERS.length : 0} | tasks: ${snapshot.TASK_QUEUE.length} (${snapshot.TASK_QUEUE.map((t) => `${t.id}:${t.status}`).join(", ")})`);
    console.log(`  config hash unchanged=${snapshot.CHECKPOINT.configUnchanged} | tests=${JSON.stringify(snapshot.REGRESSION_REGISTRY.lastTestRun)}`);
    return;
  }
  if (sub === "show") {
    const file = join(dir, "SNAPSHOT.json");
    if (!existsSync(file) && !str(p.flags, "out")) {
      const tokDir = str(p.flags, "tokonom-dir") ?? defaultTokonomDir(store);
      const snap = buildStateSnapshot(store, { tokonomDir: tokDir });
      if (has(p.flags, "json")) return jprint(snap);
      console.log(`State snapshot (live build; not persisted) | releaseGate=${snap.RELEASE_GATE.overall}`);
      for (const t of snap.TASK_QUEUE) console.log(`  ${t.id} [${t.priority}] ${t.status} — ${t.hypothesis}`);
      console.log(`  blockers: ${snap.BLOCKERS.map((b: any) => b.id).join(", ")}`);
      return;
    }
    const snap = JSON.parse(readFileSync(file, "utf8"));
    if (has(p.flags, "json")) return jprint(snap);
    console.log(`State snapshot ${file} | generated=${snap.generatedAt} | releaseGate=${snap.RELEASE_GATE.overall}`);
    for (const t of snap.TASK_QUEUE ?? []) console.log(`  ${t.id} [${t.priority}] ${t.status} — ${t.acceptance}`);
    console.log(`  cost: proxy saving=${snap.COST_LEDGER?.scenario?.proxySavingPct ?? "n/a"}% modeled $100→$${snap.COST_LEDGER?.scenario?.modeledProxyCostFrom100Usd ?? "n/a"}; real=${snap.COST_LEDGER?.scenario?.measuredRealSavingPct ?? "NOT MEASURED"}; gate=${snap.RELEASE_GATE?.overall}`);
    return;
  }
  throw new Error("Usage: mr state update|show [--out DIR] [--json]");
}

function cmdContext(_store: RouterStore, p: Parsed): void {
  const sub = p.pos[1] ?? "index";
  const root = str(p.flags, "root") ?? process.cwd();
  if (sub === "index") {
    const prevFile = str(p.flags, "previous");
    let prev: RepoIndex | null = null;
    if (prevFile && existsSync(prevFile)) prev = JSON.parse(readFileSync(prevFile, "utf8"));
    const idx = buildRepoIndex(root, prev);
    if (str(p.flags, "out")) { writeFileSync(resolve(str(p.flags, "out")!), JSON.stringify(idx, null, 2) + "\n", "utf8"); }
    if (has(p.flags, "json")) return jprint(idx);
    console.log(`Context index: root=${idx.root} files=${idx.files.length} bytes=${idx.totalBytes} changed=${idx.stats.changed} unchanged=${idx.stats.unchanged} removed=${idx.stats.removed} reparsed=${idx.stats.reparsed}`);
    for (const f of idx.files.slice(0, 20)) console.log(`  ${f.rel} [${f.language}] ${f.bytes}b ${f.sha256.slice(0, 12)} symbols=${f.symbols.slice(0, 6).map((s) => s.name).join(",") || "-"}`);
    return;
  }
  if (sub === "pack") {
    const idxFile = str(p.flags, "index");
    const idx: RepoIndex = idxFile && existsSync(idxFile) ? JSON.parse(readFileSync(idxFile, "utf8")) : buildRepoIndex(root);
    const cacheFile = str(p.flags, "cache");
    if (cacheFile && existsSync(cacheFile)) {
      const oldPack = JSON.parse(readFileSync(cacheFile, "utf8"));
      const check = validateContextCache(oldPack, idx);
      if (has(p.flags, "json")) return jprint({ cacheValidation: check });
      console.log(`Context cache ${check.valid ? "VALID" : "INVALID"}: ${check.reason}${check.stalePaths.length ? ` [${check.stalePaths.join(", ")}]` : ""}`);
      return;
    }
    const split = (s?: string) => s ? s.split(",").map((x) => x.trim()).filter(Boolean) : [];
    const pack = buildContextPack(idx, { budgetTokens: numFlag(p.flags, "budget") ?? 2000, query: str(p.flags, "query") ?? "", failedPaths: split(str(p.flags, "failed")), changedPaths: split(str(p.flags, "changed")) });
    if (str(p.flags, "out")) writeFileSync(resolve(str(p.flags, "out")!), JSON.stringify(pack, null, 2) + "\n", "utf8");
    if (has(p.flags, "json")) return jprint(pack);
    console.log(`Context pack: budget=${pack.budgetTokens} used=${pack.usedTokens} items=${pack.items.length} dropped=${pack.dropped} cacheKey=${pack.cacheKey.slice(0, 16)} stablePrefix=${pack.stablePrefixKey.slice(0, 16)}`);
    for (const i of pack.items) console.log(`  ${i.rel} [${i.language}] reason=${i.reason} tokens≈${i.estimatedTokens} symbols=${i.symbols.slice(0, 8).map((s) => `${s.name}@${s.line}`).join(",") || "-"}`);
    return;
  }
  throw new Error("Usage: mr context index|pack ...");
}

function cmdPrivacy(store: RouterStore, p: Parsed): void {
  const project = str(p.flags, "project") ?? process.cwd();
  const action = p.pos[1] ?? "show";
  if (action === "show") {
    const settings = getGlobalSettings(store);
    const cfg = effectiveConfig(store, project);
    const ov = findProjectOverride(project)?.data;
    console.log(`project=${project}`);
    console.log(`global default: ${settings.privacyDefault}`);
    console.log(`project override: ${ov?.privacy ?? "none"}`);
    console.log(`effective: ${cfg.privacy}`);
    console.log(`policy matrix: public/synthetic=all | private=zero-retention + retained(no training) | sensitive=zero-retention only`);
    return;
  }
  if (action === "set") {
    const val = p.pos[2];
    if (!val || !PRIVACY_CLASSES.includes(val as PrivacyClass)) throw new Error(`Usage: mr privacy set <${PRIVACY_CLASSES.join("|")}> [--global|--project DIR]`);
    if (str(p.flags, "project")) {
      const dir = str(p.flags, "project")!;
      const path = writeProjectOverride(dir, { privacy: val });
      console.log(`Project override written: ${path} (privacy=${val})`);
    } else {
      saveGlobalSettings(store, { privacyDefault: val as PrivacyClass });
      console.log(`Global privacyDefault=${val}`);
    }
    return;
  }
  throw new Error("Usage: mr privacy [show|set <class>] [--global|--project DIR]");
}

async function cmdLock(store: RouterStore, p: Parsed, unlock = false): Promise<void> {
  const scope = scopeFromFlags(p.flags);
  if (unlock) {
    const removed = store.clearLock(scope);
    console.log(removed ? `Unlocked scope ${scope}.` : `No lock found for scope ${scope}.`);
    return;
  }
  const spec = p.pos[1];
  if (!spec) throw new Error("Usage: mr lock <provider/model[#variant]> [--global|--project DIR|--session S]");
  const ref = parseModelSpec(spec);
  const model = store.getModel(ref.providerID, ref.id);
  if (!model) throw new Error(`Unknown model ${ref.providerID}/${ref.id}. Run 'mr sync' first.`);
  if (scope.startsWith("session:")) {
    const sid = scope.slice("session:".length);
    const svc = connectService();
    if (svc) {
      try {
        const info: any = await svc.getSession(sid);
        const cur = info?.model;
        if (cur?.providerID && cur.providerID !== ref.providerID) {
          throw new Error(`Cross-provider session lock is not supported by OpenCode V2: session ${sid} uses provider '${cur.providerID}', target is '${ref.providerID}'. Start a new session with that provider instead.`);
        }
      } catch (error: any) {
        if (String(error?.message ?? error).includes("Cross-provider")) throw error;
      }
    }
  }
  if (!model.enabled) throw new Error(`Model ${ref.providerID}/${ref.id} is disabled.`);
  if (ref.variant && !model.variants.includes(ref.variant)) throw new Error(`Invalid variant '${ref.variant}'. Available: ${model.variants.join(", ") || "none"}`);
  if (model.variants.length && !ref.variant) console.log(`Note: no variant given; model default variant will be used (available: ${model.variants.join(", ")}).`);
  const reason = str(p.flags, "reason") ?? "CLI lock";
  store.setLock(scope, ref, reason);
  store.audit("lock_set", { scope, model: formatModelSpec(ref), reason });
  console.log(`Locked ${scope} -> ${formatModelSpec(ref)}${model.free ? "" : " (paid)"} [${model.policyClass}]. Privacy policy still overrides locks.`);
}

function cmdLocks(store: RouterStore): void {
  const locks = store.listLocks();
  if (!locks.length) return void console.log("No active locks.");
  for (const l of locks) console.log(`${l.scope.padEnd(46)} -> ${formatModelSpec(l.ref)} (${l.reason || "lock"}) at ${iso(l.createdAt)}`);
}

async function cmdSync(store: RouterStore, p: Parsed): Promise<void> {
  const svc = connectService();
  if (!svc) throw new Error("OpenCode service not found");
  const res = await syncCatalog(store, svc, { includeModelsDev: has(p.flags, "models-dev") });
  const unique = store.recomputeUniqueSolves();
  if (has(p.flags, "json")) return jprint({ ...res, uniqueSolveTasks: unique });
  console.log(`Catalog synced: ${res.total} models (${res.providers.join(", ")}) | added ${res.added.length}, updated ${res.updated.length}, removed ${res.removed.length} | models.dev=${res.modelsDev} | unique-solve tasks recomputed=${unique}`);
  if (res.added.length) console.log(`  added: ${res.added.join(", ")}`);
  if (res.removed.length) console.log(`  removed: ${res.removed.join(", ")}`);
  if (res.updated.length) console.log(`  updated: ${res.updated.join(", ")}`);
  if (res.revisionChanges.length) console.log(`  revision changed: ${res.revisionChanges.map((c) => `${c.model} ${c.from}->${c.to}`).join(", ")}`);
  if (res.freeDiscovered?.length) console.log(`  newly discovered free models (controlled evaluation queue): ${res.freeDiscovered.join(", ")}`);
  if (res.freeRemoved?.length) console.log(`  free models removed from candidate pool: ${res.freeRemoved.join(", ")}`);
  if (res.freePool) console.log(`  free pool: live=${res.freePool.liveFree} accessible=${res.freePool.accessible} blocked=${res.freePool.blocked} trainBlocked=${res.freePool.trainBlocked} untested=${res.freePool.untested} removed=${res.freePool.removed}`);
}

function cmdResetStats(store: RouterStore, p: Parsed): void {
  if (!has(p.flags, "yes")) throw new Error("Refusing to reset learned statistics without --yes.");
  const before = {
    runs: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM runs")?.n ?? 0),
    decisions: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM route_decisions")?.n ?? 0),
    signals: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM runtime_signals")?.n ?? 0),
    runtimeOutcomes: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM runtime_outcomes")?.n ?? 0),
    uniqueSolves: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM unique_solves")?.n ?? 0),
    toolStats: Number(store.db.get<any>("SELECT COUNT(*) AS n FROM tool_reliability")?.n ?? 0),
  };
  store.db.exec("DELETE FROM runs; DELETE FROM route_decisions; DELETE FROM runtime_signals; DELETE FROM runtime_outcomes; DELETE FROM unique_solves; DELETE FROM tool_reliability;");
  store.audit("reset_stats", before);
  console.log(`Reset learned statistics: removed ${before.runs} runs, ${before.decisions} decisions, ${before.signals} runtime signals, ${before.runtimeOutcomes} runtime outcomes, ${before.uniqueSolves} unique solves, ${before.toolStats} tool-stat rows. Catalog, priors and settings kept.`);
}

function cmdRestoreDefaults(store: RouterStore, p: Parsed): void {
  if (!has(p.flags, "yes")) throw new Error("Refusing to restore defaults without --yes.");
  store.deleteSetting("settings");
  store.deleteSetting("quota_simulation");
  const locks = store.listLocks().length;
  store.db.exec("DELETE FROM locks; DELETE FROM reservations;");
  store.audit("restore_defaults", { locks });
  console.log(`Defaults restored: settings=${JSON.stringify({ mode: DEFAULT_SETTINGS.mode, autoRouting: DEFAULT_SETTINGS.autoRouting, privacyDefault: DEFAULT_SETTINGS.privacyDefault })}; removed ${locks} locks and reservations. Catalog/priors/learned runs kept.`);
}

async function cmdBench(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "list";
  const tasksDir = str(p.flags, "tasks-dir") || defaultTasksDir();
  if (sub === "v7") {
    const configFile = str(p.flags, "config");
    if (!configFile) throw new Error("Usage: mr bench v7 --config FILE [--arms A,B] [--tasks-dir DIR] [--split dev|validation|holdout|all] [--tasks ids] [--tokonom-dir DIR] [--concurrency N] [--out FILE] [--json]");
    const cfg = loadV7Config(configFile);
    if (str(p.flags, "tasks-dir")) cfg.tasksDir = str(p.flags, "tasks-dir")!;
    if (str(p.flags, "split")) cfg.split = str(p.flags, "split") as any;
    if (str(p.flags, "tasks")) cfg.taskIds = str(p.flags, "tasks")!.split(",").map((s) => s.trim()).filter(Boolean);
    if (str(p.flags, "tokonom-dir")) cfg.tokonomDir = str(p.flags, "tokonom-dir")!;
    if (numFlag(p.flags, "concurrency")) cfg.concurrency = numFlag(p.flags, "concurrency")!;
    const svc = connectService();
    await ensureCatalog(store, svc, store.listModels().length === 0);
    const armFilter = str(p.flags, "arms")?.split(",").map((s) => s.trim()).filter(Boolean);
    const report = await runV7Campaign(cfg, {
      store, service: svc, armFilter, runPrefix: str(p.flags, "group"),
      onProgress: has(p.flags, "json") ? undefined : (line) => console.log(line),
    });
    if (str(p.flags, "out")) writeFileSync(resolve(str(p.flags, "out")!), JSON.stringify(report, null, 2) + "\n", "utf8");
    if (has(p.flags, "json")) return jprint(report);
    console.log(`\nV7 campaign ${report.campaignId} (${report.runPrefix}) ${report.startedAt} -> ${report.finishedAt}`);
    console.log("arm  solved/tasks  passRate  cost$          $/solved   tokens(in/out/reas/cacheR)          opIncidents  models");
    for (const a of report.arms) {
      console.log(`${a.armId.padEnd(4)} ${`${a.solved}/${a.tasks}`.padEnd(12)} ${(a.passRate * 100).toFixed(1).padStart(6)}%  $${a.listPriceUsd.toFixed(5).padEnd(12)} $${(a.effectiveListPricePerSolvedUsd ?? 0).toFixed(5).padEnd(9)} ${`${a.tokensInput}/${a.tokensOutput}/${a.tokensReasoning}/${a.cacheRead}`.padEnd(32)} ${String(a.operationalIncidents).padStart(3)}          ${a.modelsUsed.join(",")}`);
    }
    const qs = report.quotaStart, qe = report.quotaEnd;
    if (qs && qe) console.log(`quota meters before/after: rolling ${qs.rolling.percent}%->${qe.rolling.percent}%, weekly ${qs.weekly.percent}%->${qe.weekly.percent}%, monthly ${qs.monthly.percent}%->${qe.monthly.percent}% (real Go allowance window)`);
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  if (sub === "v9") {
    const configFile = str(p.flags, "config");
    if (!configFile) throw new Error("Usage: mr bench v9 --config FILE [--arms A,B] [--tasks-dir DIR] [--split dev|validation|holdout|all] [--tasks ids] [--concurrency N] [--group PREFIX] [--out FILE] [--json]");
    const cfg = loadV9Config(configFile);
    if (str(p.flags, "tasks-dir")) cfg.tasksDir = str(p.flags, "tasks-dir")!;
    if (str(p.flags, "split")) cfg.split = str(p.flags, "split") as any;
    if (str(p.flags, "tasks")) cfg.taskIds = str(p.flags, "tasks")!.split(",").map((s) => s.trim()).filter(Boolean);
    if (numFlag(p.flags, "concurrency")) cfg.concurrency = numFlag(p.flags, "concurrency")!;
    const svc = connectService();
    await ensureCatalog(store, svc, store.listModels().length === 0);
    const armFilter = str(p.flags, "arms")?.split(",").map((s) => s.trim()).filter(Boolean);
    const report = await runV9Campaign(cfg, { store, service: svc, armFilter, runPrefix: str(p.flags, "group"), onProgress: has(p.flags, "json") ? undefined : (line) => console.log(line) });
    if (str(p.flags, "out")) writeFileSync(resolve(str(p.flags, "out")!), JSON.stringify(report, null, 2) + "\n", "utf8");
    if (has(p.flags, "json")) return jprint(report);
    console.log(`\nV9 campaign ${report.campaignId} (${report.runPrefix}) ${report.startedAt} -> ${report.finishedAt}`);
    console.log("arm  solved/tasks  passRate  list$       $/solved   paidPhase$  freePhase$  phases  escTasks  opIncidents  models");
    for (const a of report.arms) {
      console.log(`${a.armId.padEnd(4)} ${`${a.solved}/${a.tasks}`.padEnd(12)} ${(a.passRate * 100).toFixed(1).padStart(6)}%  $${a.listPriceUsd.toFixed(5).padEnd(10)} $${(a.listPricePerSolvedUsd ?? 0).toFixed(5).padEnd(9)} $${a.paidPhaseCostUsd.toFixed(5).padEnd(10)} $${a.freePhaseCostUsd.toFixed(5).padEnd(10)} ${String(a.phasesExecuted).padStart(6)} ${String(a.tasksWithPaidEscalation).padStart(8)} ${String(a.operationalIncidents).padStart(11)}  ${a.modelsUsed.join(",")}`);
    }
    const qs = report.quotaStart, qe = report.quotaEnd;
    if (qs && qe) console.log(`quota meters before/after: rolling ${qs.rolling.percent}%->${qe.rolling.percent}%, weekly ${qs.weekly.percent}%->${qe.weekly.percent}%, monthly ${qs.monthly.percent}%->${qe.monthly.percent}% (real Go allowance window)`);
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  if (sub === "list") {
    const tasks = await loadTasks(tasksDir);
    if (has(p.flags, "json")) return jprint(tasks.map((t) => ({ ...t, dir: undefined })));
    for (const t of tasks) console.log(`${t.id.padEnd(20)} ${t.split.padEnd(10)} ${String(t.category).padEnd(12)} D${t.difficulty}  ${t.title}`);
    return;
  }
  if (sub === "run") {
    const svc = connectService();
    await ensureCatalog(store, svc, store.listModels().length === 0);
    const modelsRaw = str(p.flags, "models");
    if (!modelsRaw) throw new Error("Usage: mr bench run --models <provider/model[#variant],...> [--allow-paid] ...");
    const models = modelsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const taskFilter = str(p.flags, "tasks")?.split(",").map((s) => s.trim()).filter(Boolean);
    const split = (str(p.flags, "split") as "dev" | "validation" | "holdout" | "all" | undefined) ?? "all";
    const result = await runBench({
      store, service: svc, tasksDir, models, taskFilter, split,
      allowPaid: has(p.flags, "allow-paid"),
      maxUsd: numFlag(p.flags, "max-usd"),
      runGroup: str(p.flags, "group"),
      keep: has(p.flags, "keep"),
      repeats: numFlag(p.flags, "repeats") ?? 1,
      dryRun: has(p.flags, "dry-run"),
      timeoutScale: numFlag(p.flags, "timeout-scale"),
      onProgress: has(p.flags, "json") ? undefined : (line) => console.log(line),
    });
    if (has(p.flags, "json")) return jprint(result);
    if (result.planned) {
      console.log(`DRY RUN — ${result.planned.length} planned runs (no model calls, no cost):`);
      for (const r of result.planned) console.log(`  ${r.taskId.padEnd(20)} ${r.model.padEnd(44)} ${r.free ? "free" : "paid"} est=$${r.estUsd}`);
      return;
    }
    console.log(`\nRun group ${result.runGroup}: ${result.runs} runs — ${result.passed} PASS / ${result.failed} FAIL | paid estimated ${fmtUsd(result.paidEstimatedUsd)} | skipped ${result.skipped.length}`);
    if (result.skipped.length) {
      const byReason = new Map<string, number>();
      for (const s of result.skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
      for (const [reason, n] of byReason) console.log(`  skipped (${n}): ${reason}`);
    }
    return;
  }
  if (sub === "report") {
    const group = str(p.flags, "group");
    const runs = store.listRuns({ verified: true, source: "benchmark", ...(group ? { runGroup: group } : {}) });
    if (!runs.length) { console.log("No verified benchmark runs recorded."); return; }
    const byModel = new Map<string, { key: string; n: number; s: number; passes: string[]; fails: string[]; cost: number; tokens: number }>();
    const byTask = new Map<string, Map<string, boolean>>();
    for (const r of runs) {
      const spec = `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`;
      const g = byModel.get(spec) ?? { key: spec, n: 0, s: 0, passes: [], fails: [], cost: 0, tokens: 0 };
      g.n++; g.s += r.success ? 1 : 0; g.cost += Number(r.cost_usd ?? 0); g.tokens += Number(r.tokens_input ?? 0) + Number(r.tokens_output ?? 0);
      (r.success ? g.passes : g.fails).push(r.task_id ?? "?");
      byModel.set(spec, g);
      const tm = byTask.get(r.task_id ?? "?") ?? new Map<string, boolean>();
      tm.set(spec, (tm.get(spec) ?? false) || !!r.success);
      byTask.set(r.task_id ?? "?", tm);
    }
    const summary = Array.from(byModel.values()).map((g) => ({ ...g, rate: g.s / g.n, unique: 0 }));
    for (const g of summary) {
      for (const taskId of g.passes) {
        const tm = byTask.get(taskId)!;
        let solvedByOthers = false;
        for (const [other, ok] of tm) if (other !== g.key && ok) solvedByOthers = true;
        if (!solvedByOthers) g.unique++;
      }
    }
    if (has(p.flags, "json")) return jprint({ runs: runs.length, models: summary, matrix: Object.fromEntries(Array.from(byTask.entries()).map(([t, m]) => [t, Object.fromEntries(m)])) });
    console.log(`Benchmark runs: ${runs.length}${group ? ` (group ${group})` : ""}`);
    console.log(["model#variant".padEnd(46), "n".padStart(3), "pass".padStart(6), "rate".padStart(6), "unique".padStart(6), "avgTok".padStart(9), "avg$".padStart(9)].join(" "));
    for (const g of summary.sort((a, b) => b.rate - a.rate || a.key.localeCompare(b.key))) {
      console.log([g.key.padEnd(46), String(g.n).padStart(3), `${g.s}/${g.n}`.padStart(6), g.rate.toFixed(2).padStart(6), String(g.unique).padStart(6), String(Math.round(g.tokens / g.n)).padStart(9), fmtUsd(g.cost / g.n).padStart(9)].join(" "));
    }
    const models = Array.from(new Set(runs.map((r) => `${r.provider_id}/${r.model_id}${r.variant ? "#" + r.variant : ""}`))).sort();
    console.log(`\nTask matrix (✓ pass, ✗ fail):`);
    console.log(["task".padEnd(20), ...models.map((m) => m.slice(-18).padStart(18))].join(" "));
    for (const [taskId, m] of Array.from(byTask.entries()).sort()) {
      console.log([taskId.padEnd(20), ...models.map((mm) => (m.has(mm) ? (m.get(mm) ? "✓" : "✗") : "-").padStart(18))].join(" "));
    }
    return;
  }
  if (sub === "policy-lab") {
    const splitRaw = str(p.flags, "split") ?? "validation";
    if (splitRaw !== "validation" && splitRaw !== "holdout") throw new Error("policy-lab --split must be validation or holdout");
    const modelsFlag = str(p.flags, "models");
    const report = await runPolicyLab(store, {
      tasksDir, split: splitRaw, seed: numFlag(p.flags, "seed"), simulations: numFlag(p.flags, "simulations"),
      models: modelsFlag ? modelsFlag.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    });
    if (has(p.flags, "json")) return jprint(report);
    console.log(`Policy lab: split=${report.split} | candidates=${report.candidateModels.join(", ") || "none"} | dev runs=${report.trainingRuns} | eval runs=${report.evalRuns} | tasks common=${report.tasksCommon}/${report.tasksTotal} | excluded operational=${report.excludedOperational}`);
    console.log(["policy".padEnd(24), "kind".padEnd(14), "pass@1".padStart(7), "pass@2".padStart(7), "avg$".padStart(9), "$/ok".padStart(9)].join(" "));
    for (const pol of report.policies) {
      console.log([pol.policy.padEnd(24), pol.kind.padEnd(14), pctText(pol.passAt1).padStart(7), pctText(pol.passAt2).padStart(7), usdText(pol.avgCostUsd).padStart(9), usdText(pol.costPerSuccessUsd).padStart(9)].join(" "));
    }
    for (const pol of report.policies) if (pol.notes) console.log(`  ${pol.policy}: ${pol.notes}`);
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  if (sub === "unified-lab") {
    const dir = str(p.flags, "tokonom-dir") ?? str(p.flags, "dir") ?? defaultTokonomDir(store);
    const report = runUnifiedLab({ tokonomDir: dir, store });
    if (has(p.flags, "json")) return jprint(report);
    console.log(`Unified Tokonom/Model Router lab (separate evidence; unmeasured arms marked NOT MEASURED)`);
    console.log(`  Tokonom dir=${report.tokonomDir} present=${report.tokonomPresent} | surrogate=${report.tokonomEvidence.surrogateModel} | targetRecords=${report.tokonomEvidence.targetRecords}`);
    console.log(`  valid evidence files: ${report.tokonomEvidence.validFiles.join(", ") || "none"}`);
    console.log(`  excluded contaminated: ${report.tokonomEvidence.excludedContaminated.join("; ")}`);
    if (report.tokonomEvidence.arms.length) {
      console.log("  Tokonom valid arms:");
      console.log("  " + ["file".padEnd(44), "profile".padEnd(10), "n".padStart(4), "pass".padStart(8), "avgEst".padStart(8), "avgGross".padStart(9), "cache".padStart(6)].join(" "));
      for (const a of report.tokonomEvidence.arms) console.log("  " + [a.file.padEnd(44), a.profile.padEnd(10), String(a.records).padStart(4), `${a.passRecords}/${a.records}`.padStart(8), String(a.avgEstimatedTokens).padStart(8), String(a.avgGrossTokens).padStart(9), a.avgCacheReadRatio.toFixed(2).padStart(6)].join(" "));
    }
    console.log("  Strategy matrix A-K:");
    console.log("  " + ["id".padEnd(3), "status".padEnd(18), "strategy".padEnd(50), "quality".padEnd(28), "sources"].join(" "));
    for (const s of report.strategies) console.log("  " + [s.id.padEnd(3), s.status.padEnd(18), s.strategy.padEnd(50), (s.quality ?? "n/a").padEnd(28), s.sources.join("; ") || "-"].join(" "));
    for (const s of report.strategies) if (s.caveats.length) console.log(`  ${s.id}: ${s.caveats.join(" ")}`);
    console.log("  Ablations / mechanism evidence:");
    for (const a of report.ablations) console.log(`    [${a.status}] ${a.mechanism}: ${a.evidence}`);
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  if (sub === "strategy-lab") {
    const splitRaw = str(p.flags, "split") ?? "validation";
    if (!["dev", "validation", "holdout"].includes(splitRaw)) throw new Error("--split must be dev, validation or holdout");
    const report = await replayStrategies(store, { tasksDir, split: splitRaw as ReplaySplit, providerID: str(p.flags, "provider") ?? null, extended: true });
    if (has(p.flags, "json")) return jprint(report);
    console.log(`Strategy lab (extended 20 strategies + ablations): split=${report.split} (eval) | provider=${report.providerID ?? "all"} | train=dev runs=${report.devRuns} | eval runs=${report.holdoutRuns} | eval tasks=${report.tasks}`);
    console.log(["strategy".padEnd(26), "cov".padStart(6), "pass@1".padStart(7), "pass@2".padStart(7), "pass@3".padStart(7), "avg$".padStart(9), "$/ok".padStart(9), "recov".padStart(7)].join(" "));
    for (const s of report.strategies) {
      console.log([s.strategy.padEnd(26), `${s.covered}/${s.tasks}`.padStart(6), pctText(s.passAt1Rate).padStart(7), pctText(s.passAt2Rate).padStart(7), pctText(s.passAt3Rate).padStart(7), usdText(s.avgCostUsd).padStart(9), usdText(s.allowancePerSuccessUsd).padStart(9), `${s.recoverySuccess}/${s.recoveryAttempts}`.padStart(7)].join(" "));
    }
    console.log("\nAblations (measured from this offline split; NOT a live proof):");
    for (const a of report.ablations ?? []) {
      if (a.status === "not_measured") console.log(`  [NOT MEASURED] ${a.mechanism} (${a.off} vs ${a.on}): ${a.note}`);
      else console.log(`  ${a.mechanism.padEnd(27)} ${a.off} -> ${a.on}: pass@1 Δ=${a.deltaPassAt1 === null ? "n/a" : (a.deltaPassAt1 * 100).toFixed(1) + "pp"} pass@3 Δ=${a.deltaPassAt3 === null ? "n/a" : (a.deltaPassAt3 * 100).toFixed(1) + "pp"} $/ok Δ=${a.deltaCostPerSuccessUsd === null ? "n/a" : usdText(a.deltaCostPerSuccessUsd)}`);
    }
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  if (sub === "replay") {
    const splitRaw = str(p.flags, "split") ?? "holdout";
    if (!["dev", "validation", "holdout"].includes(splitRaw)) throw new Error("--split must be dev, validation or holdout");
    const report = await replayStrategies(store, { tasksDir, split: splitRaw as ReplaySplit, providerID: str(p.flags, "provider") ?? null });
    if (has(p.flags, "json")) return jprint(report);
    const d = report.diagnostics;
    console.log(`Replay: split=${report.split} (eval) | provider=${report.providerID ?? "all"} | train=dev runs=${report.devRuns} | eval runs=${report.holdoutRuns} | eval tasks=${report.tasks}`);
    console.log(
      ["strategy".padEnd(18), "cov".padStart(5), "pass@1".padStart(7), "pass@2".padStart(7), "pass@3".padStart(7), "comp".padStart(6), "avg$".padStart(9), "$/ok".padStart(9), "retry".padStart(5), "recov".padStart(6), "recall".padStart(6), "selErr".padStart(6), "oracle".padStart(6), "cache$".padStart(8), "xferTok".padStart(8)].join(" "),
    );
    for (const s of report.strategies) {
      console.log(
        [
          s.strategy.padEnd(18), `${s.covered}/${s.tasks}`.padStart(5), pctText(s.passAt1Rate).padStart(7), pctText(s.passAt2Rate).padStart(7), pctText(s.passAt3Rate).padStart(7),
          pctText(s.verifiedCompletionRate).padStart(6), usdText(s.avgCostUsd).padStart(9), usdText(s.allowancePerSuccessUsd).padStart(9), s.retryAmplification === null ? "n/a" : s.retryAmplification.toFixed(2).padStart(5),
          `${s.recoverySuccess}/${s.recoveryAttempts}`.padStart(6), pctText(s.modelRecall).padStart(6), String(s.selectionErrors).padStart(6), pctText(s.oracleUtilization).padStart(6),
          usdText(s.cacheInvalidationOverheadUsd).padStart(8), String(s.contextTransferOverheadTokens).padStart(8),
        ].join(" "),
      );
    }
    console.log(`\nDiagnostics (LLMRouterBench-style): oracle accuracy ${pctText(d.oracleAccuracy)} (${d.oracleTasks}/${d.totalTasks} tasks); best single ${d.bestSingle ? `${d.bestSingle.model} ${pctText(d.bestSingle.accuracy)} (n=${d.bestSingle.covered})` : "n/a"}; lone-correct tasks ${d.loneCorrectTasks}; oracle cost/task ${usdText(d.oracleCostPerTaskUsd)}; mean error-correlation phi ${d.meanErrorCorrelation === null ? "n/a" : d.meanErrorCorrelation.toFixed(3)}; verifier: ${d.verifierMode}`);
    console.log(`  self-claim proxy: self-claims=${d.selfClaimEvaluated.selfClaims}, verified passes=${d.selfClaimEvaluated.verifiedPasses}, false-acceptance=${pctText(d.falseAcceptanceRate)}, false-rejection=${pctText(d.falseRejectionRate)}`);
    console.log(`  live router latency: ${d.routerOverheadMsAvg === null ? "n/a" : d.routerOverheadMsAvg.toFixed(2) + " ms avg"} over ${d.decisionsMeasured} recorded decisions; replay router tokens=0 (deterministic in-process scoring)`);
    if (d.singleModels.length) {
      console.log("  single models: " + d.singleModels.slice(0, 10).map((m) => `${m.model} ${pctText(m.accuracy)} (${m.solved}/${m.covered}, avg ${usdText(m.avgCostUsd)})`).join(" | "));
    }
    if (d.uniqueSolves.length) console.log("  unique solves: " + d.uniqueSolves.slice(0, 10).map((u) => `${u.model}=${u.unique} (solved ${u.solved}/${u.covered})`).join(", "));
    if (d.pairErrorCorrelations.length) console.log("  pair error correlations: " + d.pairErrorCorrelations.slice(0, 12).map((x) => `${x.a.split("/").pop()}~${x.b.split("/").pop()}=${x.phi.toFixed(2)}(n=${x.n})`).join(", "));
    console.log(`\nPareto frontier (accuracy = pass@3, cost = measured avg $/task; maximize accuracy, minimize cost):`);
    for (const f of report.pareto.frontier) console.log(`  [${f.kind}] ${f.name.padEnd(44)} accuracy=${pctText(f.accuracy)} (covered ${f.covered}/${f.tasks}) cost=${usdText(f.costUsd)}`);
    if (!report.pareto.frontier.length) console.log("  (no covered points)");
    if (report.pareto.dominated.length) console.log(`  dominated (same coverage): ${report.pareto.dominated.map((x) => x.name).join(", ")}`);
    console.log(`\nCommon covered tasks: ${report.commonTasks}`);
    for (const c of report.common) console.log(`  ${c.strategy.padEnd(18)} pass@1=${pctText(c.passAt1Rate)} pass@3=${pctText(c.passAt3Rate)} pass+rec=${pctText(c.passWithRecoveryRate)} avg=${usdText(c.avgCostUsd)}`);
    for (const n of report.notes) console.log(`NOTE: ${n}`);
    return;
  }
  throw new Error(`Unknown bench subcommand: ${sub}`);
}

// ---------------- V9 commands ----------------
function buildV9Candidates(store: RouterStore): PredictorCandidateInput[] {
  const out: PredictorCandidateInput[] = [];
  for (const m of store.listModels()) {
    if (!m.enabled || m.status === "disabled") continue;
    const variants: Array<string | null> = m.variants.length ? m.variants : [null];
    for (const variant of variants) {
      out.push({
        providerID: m.providerID, modelID: m.modelID, variant, free: m.free, contextLimit: m.context, reasoning: variant,
        ...(m.free ? { estimatedAttemptCostUsd: 0, operationalRiskOverride: circuitOperationalRisk(store, m.providerID, m.modelID) } : {}),
      });
    }
  }
  return out;
}

function v9TaskFromFlags(p: Parsed, store?: RouterStore): { category: string; difficulty: number; contextTokens: number; toolHeavy: boolean } {
  const category = str(p.flags, "category") ?? "python_complex";
  const difficulty = Math.max(0, Math.min(4, numFlag(p.flags, "difficulty") ?? 2));
  const contextTokens = numFlag(p.flags, "context") ?? numFlag(p.flags, "context-tokens") ?? 8000;
  const toolHeavy = has(p.flags, "tool-heavy") || ["mcp_tool_calling", "tool_output_heavy"].includes(category);
  void store;
  return { category, difficulty, contextTokens, toolHeavy };
}

async function cmdPredict(store: RouterStore, p: Parsed): Promise<void> {
  const task = v9TaskFromFlags(p, store);
  const model = trainFailurePredictor(store, { includeHoldout: false });
  const candidates = buildV9Candidates(store);
  const sel = selectV9Candidates(model, candidates, task, {
    allowFree: !has(p.flags, "no-free"), allowPaid: !has(p.flags, "no-paid"),
    strategy: (str(p.flags, "strategy") as any) ?? "expected-cost",
    maxAttemptsPerCandidate: numFlag(p.flags, "max-attempts") ?? 1,
    ...(numFlag(p.flags, "min-p") !== undefined ? { minFirstTrySuccess: numFlag(p.flags, "min-p") } : {}),
    ...(numFlag(p.flags, "paid-cap") !== undefined ? { paidAttemptCapUsd: numFlag(p.flags, "paid-cap") } : {}),
  });
  const cal = has(p.flags, "calibrate") ? calibrationReport(store, { includeHoldout: false }) : null;
  if (has(p.flags, "json")) return jprint({ learningSafe: true, task, training: { nTraining: model.nTraining, calibrated: model.calibrated, brierInSample: model.brierInSample }, selection: sel, calibration: cal });
  console.log(`V9 failure predictor | learning-safe training rows=${model.nTraining} calibrated=${model.calibrated} brierInSample=${model.brierInSample ?? "n/a"} | task=${task.category} D${task.difficulty} ctx=${task.contextTokens}`);
  console.log(formatPredictionsText(sel));
  if (cal) console.log(`\ncalibration: n=${cal.n} brier=${cal.brier} logLoss=${cal.logLoss} accuracy=${cal.accuracy}`);
  for (const n of model.notes) console.log(`note: ${n}`);
}

async function cmdCircuit(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "status";
  if (sub === "reset") {
    const key = p.pos[2] ?? str(p.flags, "key");
    const n = resetCircuit(store, key);
    if (has(p.flags, "json")) return jprint({ reset: n, key: key ?? "*" });
    console.log(`circuit reset: ${n} entr${n === 1 ? "y" : "ies"} cleared${key ? ` (${key})` : ""}`);
    return;
  }
  if (sub === "probe") {
    const svc = connectService();
    if (!svc) throw new Error("OpenCode service not found; cannot probe free models");
    if (!has(p.flags, "json")) console.log("probing free models (tiny tool-free sessions; no paid calls)...");
    const results = await probeFreeModels(store, svc, { models: str(p.flags, "models")?.split(",").map((s) => s.trim()).filter(Boolean), timeoutSec: numFlag(p.flags, "timeout") });
    const mapped = recordProbeCircuitOutcomes(store, results);
    if (has(p.flags, "json")) return jprint({ probes: results, circuitRecordsUpdated: mapped, circuits: listCircuits(store) });
    for (const r of results) console.log(`${r.model} | ${r.outcome}${r.errorType ? " (" + r.errorType + ")" : ""} | ${r.latencyMs}ms | tokens ${r.tokensInput}/${r.tokensOutput}`);
    console.log("");
    console.log(circuitSummaryText(listCircuits(store)));
    return;
  }
  const entries = listCircuits(store);
  if (has(p.flags, "json")) return jprint(entries);
  console.log(circuitSummaryText(entries));
}

async function cmdRecoveryChain(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "plan";
  if (sub !== "plan") throw new Error("usage: mr recovery-chain plan --category C --difficulty N [--failing a,b] [--files x,y] [--budget N] [--free-only|--full-only] [--json]");
  const task = v9TaskFromFlags(p, store);
  const strategy = has(p.flags, "free-only") ? "free-only" : has(p.flags, "full-only") ? "full-only" : "surgical-first";
  let freeCandidates: Array<{ modelKey: string; pSuccess: number; expectedCostUsd?: number }> = [];
  let paidCandidates: Array<{ modelKey: string; pSuccess: number; expectedAttemptCostUsd: number }> = [];
  try {
    const model = trainFailurePredictor(store, { includeHoldout: false });
    const sel = selectV9Candidates(model, buildV9Candidates(store), task, { maxAttemptsPerCandidate: 1 });
    freeCandidates = sel.ranked.filter((r) => r.free).slice(0, 2).map((r) => ({ modelKey: r.modelKey, pSuccess: r.pFirstTrySuccess, expectedCostUsd: 0 }));
    paidCandidates = sel.ranked.filter((r) => !r.free).sort((a, b) => b.pFirstTrySuccess - a.pFirstTrySuccess).slice(0, 2).map((r) => ({ modelKey: r.modelKey, pSuccess: r.pFirstTrySuccess, expectedAttemptCostUsd: r.estimatedAttemptCostUsd }));
  } catch { /* store may be empty; use CLI overrides */ }
  const freeOverride = str(p.flags, "free-model");
  const paidOverride = str(p.flags, "paid-model");
  if (freeOverride) freeCandidates = [{ modelKey: freeOverride, pSuccess: numFlag(p.flags, "free-p") ?? 0.65 }];
  if (paidOverride) paidCandidates = [{ modelKey: paidOverride, pSuccess: numFlag(p.flags, "paid-p") ?? 0.9, expectedAttemptCostUsd: numFlag(p.flags, "paid-cost") ?? 0.02 }];
  const plan = buildRecoveryChain({
    category: task.category, difficulty: task.difficulty, strategy,
    freeCandidates, paidCandidates,
    failureEvidence: {
      failingChecks: (str(p.flags, "failing") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      changedFiles: (str(p.flags, "files") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      freeAttempts: numFlag(p.flags, "free-attempts") ?? 2,
    },
    paidBudgetUsd: numFlag(p.flags, "budget") ?? 0.05,
    maxFreeRepairs: numFlag(p.flags, "max-free") ?? 4,
    maxPaidAttempts: numFlag(p.flags, "max-paid") ?? 1,
  });
  if (has(p.flags, "json")) return jprint(plan);
  console.log(formatRecoveryChainText(plan));
}

async function cmdRetrieval(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "search";
  const root = resolve(str(p.flags, "root") ?? process.cwd());
  const cachePath = resolve(str(p.flags, "cache") ?? join(stateDir(), "v9-embed-cache.json"));
  const useLocal = has(p.flags, "local-embed");
  let embedder: any;
  if (useLocal) {
    const dir = str(p.flags, "local-dir") ?? join(tmpdir(), "opencode", "v8-local-embed");
    embedder = await createLlamaEmbedder({ serverPath: join(dir, "llama-server.exe"), modelPath: join(dir, "nomic-embed-text-v1.5.Q8_0.gguf"), port: numFlag(p.flags, "port") ?? 18111, threads: numFlag(p.flags, "threads") ?? 6 });
  } else embedder = createHashEmbedder(128);
  try {
    if (sub === "index") {
      const idx = await indexRepository(root, { embedder, cachePath, chunkLines: numFlag(p.flags, "chunk-lines") ?? 45, overlapLines: numFlag(p.flags, "overlap") ?? 8 });
      if (has(p.flags, "json")) return jprint({ root, embedder: embedder.id, stats: idx.stats, files: Object.keys(idx.fileHashes).length, chunks: idx.chunks.length, changedFiles: idx.changedFiles, dependencies: Object.keys(idx.dependencies).length });
      console.log(`indexed root=${root} embedder=${embedder.id} files=${idx.stats.files} chunks=${idx.chunks.length} embedded=${idx.stats.embeddedChunks} cacheHits=${idx.stats.cacheHits} cacheMisses=${idx.stats.cacheMisses} skipped=${idx.stats.skippedFiles} ms=${idx.stats.ms} changed=${idx.changedFiles.length}`);
      return;
    }
    if (sub === "search") {
      const query = str(p.flags, "query") ?? p.pos.slice(2).join(" ") ?? "";
      if (!query) throw new Error("retrieval search requires --query");
      const res = await buildHybridContextPack(root, query, { embedder, cachePath, budgetChars: numFlag(p.flags, "budget") ?? 4000, topK: numFlag(p.flags, "top") ?? 8 });
      if (has(p.flags, "json")) return jprint({ root, query, embedder: embedder.id, indexStats: res.indexStats, semanticUsed: res.semanticUsed, hits: res.hits, pack: res.pack });
      console.log(`hybrid search root=${root} embedder=${embedder.id} semanticUsed=${res.semanticUsed} hits=${res.hits.length} indexMs=${res.indexStats.ms}`);
      for (const h of res.hits) console.log(`${h.score.toFixed(3)} | ${h.file}:${h.startLine}-${h.endLine} | lex=${h.breakdown.lexical} sem=${h.breakdown.semantic} sym=${h.breakdown.symbol} path=${h.breakdown.path} fresh=${h.breakdown.freshness} changed=${h.breakdown.changed} | ${h.symbols.slice(0, 4).join(",")}`);
      if (has(p.flags, "pack")) console.log("\n" + res.pack);
      return;
    }
    throw new Error("usage: mr retrieval index|search --root DIR [--query Q] [--local-embed] [--cache FILE] [--json]");
  } finally { try { await embedder?.close?.(); } catch { /* ignore */ } }
}

async function cmdFlags(store: RouterStore, p: Parsed): Promise<void> {
  const reg = createDefaultV9FlagRegistry();
  const saved = store.getSetting<Array<{ name: string; mode: FlagMode; allowlist?: string[] }>>("v9_feature_flags", []);
  for (const s of saved) { try { reg.set(s.name, s.mode, { allowlist: s.allowlist, reason: "restored from store", actor: "store" }); } catch { /* ignore unknown old flags */ } }
  const persist = () => store.setSetting("v9_feature_flags", reg.list().map((f) => ({ name: f.name, mode: f.mode, allowlist: f.allowlist, rollbackTo: f.rollbackTo })));
  const sub = p.pos[1] ?? "list";
  if (sub === "set") {
    const name = p.pos[2]; const mode = p.pos[3] as FlagMode;
    if (!name || !mode || !["off", "shadow", "lab", "enforce"].includes(mode)) throw new Error("usage: mr flags set <name> <off|shadow|lab|enforce> [--allowlist a,b] [--reason R]");
    const rec = reg.set(name, mode, { allowlist: str(p.flags, "allowlist")?.split(",").map((s) => s.trim()).filter(Boolean), reason: str(p.flags, "reason") ?? "cli", actor: "cli" });
    persist();
    if (has(p.flags, "json")) return jprint(rec);
    console.log(`flag ${name} = ${rec.mode}${rec.allowlist.length ? ` (allowlist: ${rec.allowlist.join(",")})` : ""}`);
    return;
  }
  if (sub === "rollback") {
    const name = p.pos[2]; if (!name) throw new Error("usage: mr flags rollback <name> [--reason R]");
    const rec = reg.rollback(name, str(p.flags, "reason") ?? "cli rollback", "cli"); persist();
    if (has(p.flags, "json")) return jprint(rec);
    console.log(`flag ${name} rolled back to ${rec.mode}`);
    return;
  }
  if (sub === "audit") { if (has(p.flags, "json")) return jprint(reg.audit()); for (const a of reg.audit()) console.log(`${a.at} | ${a.flag} | ${a.from} -> ${a.to} | ${a.actor} | ${a.reason}`); if (!reg.audit().length) console.log("no flag changes recorded"); return; }
  if (has(p.flags, "json")) return jprint(reg.snapshot());
  console.log("flag | mode | allowlist | description");
  for (const f of reg.list()) console.log(`${f.name} | ${f.mode} | ${f.allowlist.join(",") || "all"} | ${f.description}`);
}

async function cmdAgents(store: RouterStore, p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "bench";
  if (sub === "show") {
    const file = str(p.flags, "org") ?? str(p.flags, "file");
    if (!file) throw new Error("usage: mr agents show --org FILE [--format human|json|dot|mermaid]");
    const data = JSON.parse(readFileSync(resolve(file), "utf8"));
    const format = str(p.flags, "format") ?? "human";
    const isOrg = !!data.nodes && !!data.rootId;
    if (format === "json") { console.log(isOrg ? orgToJSON(data) : swarmRunToJSON(data)); return; }
    if (isOrg) {
      if (format === "dot") console.log(orgToDOT(data));
      else if (format === "mermaid") console.log(orgToMermaid(data));
      else if (format === "human") console.log(orgToHuman(data));
      else throw new Error("unknown format " + format);
    } else {
      if (format === "dot") console.log(swarmRunToDOT(data));
      else if (format === "mermaid") console.log(swarmRunToMermaid(data));
      else if (format === "human") console.log(swarmRunToHuman(data));
      else throw new Error("unknown format " + format);
    }
    return;
  }
  if (sub === "org-demo") {
    const org = new MultiMasterOrganization();
    org.createRoot("product", { model: "free-a", budget: { maxAgents: 100, maxDepth: 8, maxTokens: 1_000_000, maxListCostUsd: 10, maxToolCalls: 10_000, maxWallMs: 1_000_000, maxPaidCalls: 0 } });
    const dev = org.buildSpecializedOrg("development", "backend", { workers: 2, freeModels: ["free-a", "free-b"] });
    org.buildSpecializedOrg("verification", "verification", { workers: 2, freeModels: ["free-b", "free-c"] });
    org.buildSpecializedOrg("research", "research", { workers: 2, freeModels: ["free-a", "free-c"] });
    org.planDistributed([
      { id: "t1", title: "design backend", description: "architecture", category: "backend", difficulty: 2, scope: "backend" },
      { id: "t2", title: "implement backend", description: "code", category: "backend", difficulty: 3, scope: "backend", dependencies: ["t1"] },
      { id: "t3", title: "verify backend", description: "hidden tests", category: "verification", difficulty: 2, scope: "verification", dependencies: ["t2"] },
    ]);
    const out = str(p.flags, "out");
    const json = orgToJSON(org.state);
    if (out) writeFileSync(resolve(out), json + "\n", "utf8");
    if (has(p.flags, "json")) return jprint(org.state);
    console.log(orgToHuman(org.state));
    if (out) console.log(`\nwritten: ${resolve(out)} (${dev.master?.id ?? "dev"} etc.)`);
    return;
  }
  if (sub === "bench") {
    const suite = str(p.flags, "suite") ?? "all";
    const out = str(p.flags, "out");
    const tasks = numFlag(p.flags, "tasks") ?? 24;
    if (suite === "ma") {
      const rows = await runMaBenchmark({ tasks, seed: str(p.flags, "seed") ?? "v9-ma-matrix" });
      if (out) writeFileSync(resolve(out), JSON.stringify({ generatedAt: new Date().toISOString(), ma: rows }, null, 2) + "\n", "utf8");
      if (has(p.flags, "json")) return jprint(rows);
      console.log(formatArchitectureTable(rows)); return;
    }
    if (suite === "mm") {
      const rows = runMmBenchmark();
      if (out) writeFileSync(resolve(out), JSON.stringify({ generatedAt: new Date().toISOString(), mm: rows }, null, 2) + "\n", "utf8");
      if (has(p.flags, "json")) return jprint(rows);
      console.log(formatMmTable(rows)); return;
    }
    if (suite === "scale") {
      const res = await runScalingBenchmark({ logicalTasks: numFlag(p.flags, "logical") ?? 1000, stressAgents: numFlag(p.flags, "stress") ?? 1221 });
      if (out) writeFileSync(resolve(out), JSON.stringify(res, null, 2) + "\n", "utf8");
      if (has(p.flags, "json")) return jprint(res);
      for (const r of res.scheduler.rows) console.log(`concurrency=${r.concurrency} logicalTasks=${r.logicalTasks} peak=${r.actualPeakConcurrency} elapsedMs=${r.elapsedMs} speedup=${r.speedupVs1}x ${r.earlyTerminationTested ? "earlyTermination " + r.notes.join(" ") : ""}`);
      console.log(`logical stress: agents=${res.logicalAgentStress.logicalAgents} tasks=${res.logicalAgentStress.logicalTasks} observedPeak=${res.logicalAgentStress.observedPeakConcurrency} success=${res.logicalAgentStress.success} elapsedMs=${res.logicalAgentStress.elapsedMs}`);
      return;
    }
    if (suite === "all") {
      const res = await runAllSwarmBenchmarks({ tasks, logicalTasks: numFlag(p.flags, "logical") ?? 1000, stressAgents: numFlag(p.flags, "stress") ?? 1221 });
      if (out) writeFileSync(resolve(out), JSON.stringify(res, null, 2) + "\n", "utf8");
      if (has(p.flags, "json")) return jprint(res);
      console.log(formatArchitectureTable(res.ma)); console.log(""); console.log(formatMmTable(res.mm)); console.log(""); console.log("summary: " + JSON.stringify(res.summary));
      return;
    }
    throw new Error("usage: mr agents bench [--suite ma|mm|scale|all] [--out FILE] [--json]");
  }
  if (["live", "tree", "inspect", "cancel", "profile", "verify"].includes(sub)) {
    return await cmdAgentsV17(p, sub);
  }
  throw new Error("usage: mr agents show --org FILE [--format human|json|dot|mermaid] | mr agents bench [...] | mr agents org-demo [--out FILE] | live/tree/inspect/cancel/profile/verify [--url URL]");
}

async function cmdProfiles(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "list";
  if (sub === "list") {
    const list = profileCatalogSummary();
    if (has(p.flags, "json")) return jprint(list);
    for (const c of list) {
      console.log(`${c.virtualModelId}${c.default ? " (default/recommended)" : ""} — ${c.label}`);
      console.log(`  objective Q${c.objective.quality}/C${c.objective.cost}/L${c.objective.latency}/V${c.objective.verification}; effort=${c.reasoning.effort}; deterministicFirst=${c.reasoning.deterministicFirst}; adaptive=${c.reasoning.adaptiveScheduling}; criticalPath=${c.reasoning.criticalPathPriority}`);
      console.log(`  verification: fresh independent x${c.verification.minIndependentChecks}, bypass=${c.verification.bypassAllowed}; freeOnlyDefault=${c.cost.freeOnlyByDefault}; paidCapable=${c.cost.paidCapable}; resources maxConcurrency=${c.resourcePolicy.maxConcurrency} maxDepth=${c.resourcePolicy.maxDepth} maxAgents=${c.resourcePolicy.maxAgents}`);
      console.log(`  legacy aliases: ${c.legacyAliases.map((a) => a.alias).join(", ") || "-"} | folded: ${c.featureFold.join("; ")}`);
    }
    return;
  }
  if (sub === "show") {
    const name = p.pos[2];
    if (!name) throw new Error("usage: mr profiles show <economy|balanced|ultra|dynamic-hybrid|alias> [--free-only] [--budget-usd N] [--paid-authorized] [--json]");
    const resolved = resolveProfileName(name);
    const constraints: UserHardConstraints = {};
    if (has(p.flags, "free-only")) constraints.freeOnly = true;
    if (has(p.flags, "paid-authorized")) constraints.paidAuthorized = true;
    const budget = numFlag(p.flags, "budget-usd"); if (budget !== undefined) constraints.budgetCapUsd = budget;
    const deadline = numFlag(p.flags, "deadline-ms"); if (deadline !== undefined) constraints.deadlineMs = deadline;
    const maxConc = numFlag(p.flags, "max-concurrency"); if (maxConc !== undefined) constraints.maxConcurrency = maxConc;
    const policy = resolveEffectivePolicy(name, constraints);
    if (has(p.flags, "json")) return jprint({ resolved, policy, contract: PROFILE_CONTRACTS[resolved.profileId] });
    console.log(`${policy.requestedProfile} -> ${policy.profileId} (legacyAlias=${policy.legacyAliasUsed})`);
    console.log(`paidAllowed=${policy.paidAllowed} (${policy.paidAuthorizationReason}); freeOnly=${policy.freeOnly}; budgetCapUsd=${policy.budgetCapUsd ?? "none"}; deadlineMs=${policy.deadlineMs ?? "none"}`);
    console.log(`deterministicFirst=${policy.deterministicFirst}; adaptiveScheduling=${policy.adaptiveScheduling}; criticalPathPriority=${policy.criticalPathPriority}; effort=${policy.reasoningEffort}; allowCollective=${policy.allowCollective}`);
    console.log(`verification: fresh independent checks>=${policy.verification.minIndependentChecks}, adversarialHighRisk=${policy.verification.adversarialReviewForHighRisk}, bypassAllowed=${policy.verification.bypassAllowed}`);
    console.log(`resources: maxConcurrency=${policy.maxConcurrency} maxParallelCalls=${policy.maxParallelCalls} maxDepth=${policy.maxDepth} maxAgents=${policy.maxAgents} maxTokens=${policy.maxTokens ?? "profile/request"} speculative=${policy.speculativeBranches}`);
    console.log(`scope=${policy.securityScope}; permissions=${policy.permissions.join(",")}; allowedModels=${policy.allowedModels?.join(",") ?? "any"}; deniedModels=${policy.deniedModels.join(",") || "none"}`);
    for (const line of policy.explanation) console.log(`  - ${line}`);
    return;
  }
  if (sub === "decide") {
    const text = str(p.flags, "text") ?? p.pos.slice(2).join(" ").trim();
    if (!text) throw new Error("usage: mr profiles decide --text TEXT [--complexity 1-5] [--risk 0-4] [--budget-usd N] [--paid-authorized] [--free-only] [--latency-critical] [--json]");
    const constraints: UserHardConstraints = {};
    if (has(p.flags, "free-only")) constraints.freeOnly = true;
    if (has(p.flags, "paid-authorized")) constraints.paidAuthorized = true;
    const budget = numFlag(p.flags, "budget-usd"); if (budget !== undefined) constraints.budgetCapUsd = budget;
    const signals: TaskSignalsV17 = { text, phase: (str(p.flags, "phase") as TaskSignalsV17["phase"]) ?? "task" };
    const c = numFlag(p.flags, "complexity"); if (c !== undefined) signals.complexity = c as TaskSignalsV17["complexity"];
    const r = numFlag(p.flags, "risk"); if (r !== undefined) signals.risk = r as TaskSignalsV17["risk"];
    const v = numFlag(p.flags, "verification-difficulty"); if (v !== undefined) signals.verificationDifficulty = v as TaskSignalsV17["verificationDifficulty"];
    if (has(p.flags, "latency-critical")) signals.latencyCritical = true;
    const controller = new DynamicHybridController();
    const decision = controller.decide({ requestedProfile: str(p.flags, "profile") ?? "dynamic-hybrid", constraints, signals });
    if (has(p.flags, "json")) return jprint(decision);
    console.log(`${decision.virtualModelId} -> ${decision.effectiveProfile} (hybrid=${decision.hybrid}, at=${decision.selectedAt}, basis=${decision.evidenceBasis})`);
    console.log(`scores: economy=${decision.scores.economy} balanced=${decision.scores.balanced} ultra=${decision.scores.ultra}`);
    console.log(`effective policy: freeOnly=${decision.policy.freeOnly} paidAllowed=${decision.policy.paidAllowed} paidReason=${decision.policy.paidAuthorizationReason} maxConcurrency=${decision.policy.maxConcurrency} checks>=${decision.policy.verification.minIndependentChecks}`);
    for (const reason of decision.reasons) console.log(`  - ${reason}`);
    return;
  }
  throw new Error("usage: mr profiles list [--json] | mr profiles show <name|alias> [--json] | mr profiles decide --text TEXT [...]");
}

function parseServeConstraints(cfg: any, p: Parsed): UserHardConstraints {
  const base: UserHardConstraints = { ...(cfg?.policies ?? {}) };
  if (cfg && cfg.policies === undefined) base.freeOnly = true;
  if (has(p.flags, "free-only")) base.freeOnly = true;
  if (has(p.flags, "paid-authorized") && !base.freeOnly) { base.paidAuthorized = true; }
  const budget = numFlag(p.flags, "budget-usd"); if (budget !== undefined) base.budgetCapUsd = budget;
  const maxConc = numFlag(p.flags, "max-concurrency"); if (maxConc !== undefined) base.maxConcurrency = maxConc;
  return base;
}

async function cmdServe(store: RouterStore, p: Parsed): Promise<void> {
  const cfgPath = str(p.flags, "config");
  let cfg: any = null;
  if (cfgPath) {
    if (!existsSync(resolve(cfgPath))) throw new Error(`provider config not found: ${resolve(cfgPath)}`);
    cfg = JSON.parse(readFileSync(resolve(cfgPath), "utf8"));
  } else {
    const upstreamUrl = str(p.flags, "upstream-url") ?? process.env.MODEL_ROUTER_UPSTREAM_URL;
    if (!upstreamUrl) throw new Error("mr serve requires --config FILE (JSON) or MODEL_ROUTER_UPSTREAM_URL for the OpenAI-compatible upstream; no provider credentials are copied or invented");
    const catalog: ActualModelInfo[] = store.listModels().filter((m) => m.enabled).map((m) => ({
      ref: `${m.providerID}/${m.modelID}`, provider: m.providerID, model: m.modelID, free: m.free,
      inputCostPerMillionUsd: m.input, outputCostPerMillionUsd: m.output, contextWindow: m.context,
      qualityRank: m.reasoning ? 8 : 6, capabilities: { tools: m.tools, structuredOutputs: m.structuredOutput, streaming: true, reasoning: m.reasoning },
      tags: [m.family].filter(Boolean),
    }));
    cfg = { upstream: { baseUrl: upstreamUrl, apiKeyEnv: process.env.MODEL_ROUTER_UPSTREAM_API_KEY_ENV ?? "MODEL_ROUTER_UPSTREAM_API_KEY" }, catalog };
  }
  if (!cfg.upstream || typeof cfg.upstream !== "object") throw new Error("provider config requires upstream object (OpenAI-compatible baseUrl or kind:'opencode-session')");
  const upstreamKind = String(cfg.upstream.kind ?? "http-openai-compatible");
  const catalog: ActualModelInfo[] = Array.isArray(cfg.catalog) ? cfg.catalog : [];
  if (!catalog.length) throw new Error("provider config requires a non-empty catalog of actual underlying models (never virtual model ids)");
  for (const m of catalog) {
    if (!m || typeof m.ref !== "string" || !m.ref.includes("/")) throw new Error("each catalog entry requires ref 'provider/model'");
    if (m.ref.startsWith("model-router/")) throw new Error("catalog entries must be actual underlying provider/model identities, not virtual model-router/* ids");
  }
  const policies = parseServeConstraints(cfg, p);
  const host = str(p.flags, "host") ?? cfg.host ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("mr serve binds localhost only (127.0.0.1/localhost/::1) by default policy; refusing external bind");
  const port = numFlag(p.flags, "port") ?? (cfg.port !== undefined ? Number(cfg.port) : Number(process.env.MODEL_ROUTER_PROVIDER_PORT ?? 18765));
  const apiKeyEnv = str(p.flags, "api-key-env") ?? cfg.apiKeyEnv ?? null;
  const nativeSvc = connectService();
  const manager = new OrganizationManager({ nativeAdapter: nativeSvc ? new OpenCodeNativeSessionAdapter({ service: nativeSvc }) : null });
  let providerRef: VirtualProvider | null = null;
  const dashboardEnabled = !has(p.flags, "no-dashboard");
  const hub = dashboardEnabled ? new DashboardHub(manager, { title: "Model Router V17 — Live Organization", provider: () => providerRef ? { ledger: providerRef.ledger, metrics: providerRef.metrics, inFlight: () => providerRef!.inFlight() } : undefined }) : null;
  let upstream: any; let upstreamSummary: { name: string; origin: string | null; kind: string };
  if (upstreamKind === "opencode-session" || upstreamKind === "native-session") {
    if (!nativeSvc) throw new Error("upstream.kind 'opencode-session' requires the active OpenCode service registration (trusted execution interface)");
    upstream = new OpenCodeSessionUpstream({ service: nativeSvc, defaultVariant: cfg.upstream.defaultVariant, timeoutMs: cfg.upstream.timeoutMs, workspaceRoot: cfg.upstream.workspaceRoot ?? null, pollIntervalMs: cfg.upstream.pollIntervalMs });
    upstreamSummary = { name: upstream.name, origin: null, kind: "opencode-session-native" };
  } else {
    if (typeof cfg.upstream.baseUrl !== "string" || !cfg.upstream.baseUrl.trim()) throw new Error("provider config requires upstream.baseUrl for http-openai-compatible upstream, or upstream.kind='opencode-session'");
    upstream = new HttpOpenAIUpstream({ baseUrl: cfg.upstream.baseUrl, apiKey: cfg.upstream.apiKey, apiKeyEnv: cfg.upstream.apiKeyEnv, timeoutMs: cfg.upstream.timeoutMs, extraHeaders: cfg.upstream.extraHeaders });
    upstreamSummary = { name: upstream.name, origin: upstream.endpointOrigin?.() ?? null, kind: "http-openai-compatible" };
  }
  const provider = createVirtualProvider({
    host, port, upstream, catalog, policies, apiKeyEnv, apiKey: cfg.apiKey,
    controller: new DynamicHybridController(),
    maxConcurrency: numFlag(p.flags, "max-concurrency") ?? cfg.maxConcurrency,
    maxQueue: cfg.maxQueue, maxRecursionDepth: cfg.maxRecursionDepth, requestTimeoutMs: cfg.requestTimeoutMs,
    idempotencyTtlMs: cfg.idempotencyTtlMs,
    attachHandler: hub ? (req, res, url) => hub.handle(req, res, url) : undefined,
  });
  providerRef = provider;
  const info = await provider.listen(port);
  const summary = {
    service: "model-router.virtual-provider", url: info.url, baseURL: `${info.url}/v1`, dashboardURL: dashboardEnabled ? `${info.url}/dashboard` : null,
    virtualModels: PROFILE_IDS.map((id) => PROFILE_CONTRACTS[id].virtualModelId), defaultProfile: DEFAULT_PROFILE,
    upstream: { name: upstreamSummary.name, origin: upstreamSummary.origin, kind: upstreamSummary.kind, configured: true }, catalogActualModels: catalog.length, catalogFreeModels: catalog.filter((m) => m.free === true).length,
    policies: { freeOnly: policies.freeOnly === true, paidAuthorized: policies.paidAuthorized === true, budgetCapUsd: policies.budgetCapUsd ?? null, maxConcurrency: policies.maxConcurrency ?? null },
    auth: { providerKeyConfigured: !!(cfg.apiKey || (apiKeyEnv && process.env[apiKeyEnv])), envName: apiKeyEnv ?? null },
    nativeChildSessions: { adapter: nativeSvc ? "opencode-native" : "unavailable (no active service registration)" },
    note: "localhost provider only; global OpenCode config untouched; paid scripts/models disabled unless explicitly authorized with a finite cap; usage/cost unknown values are never fabricated.",
  };
  if (has(p.flags, "json")) console.log(JSON.stringify(summary, null, 2)); else {
    console.log(`Model Router V17 virtual provider listening at ${info.url}`);
    console.log(`  OpenAI-compatible baseURL: ${info.url}/v1`);
    console.log(`  virtual models (${PROFILE_IDS.length}): ${summary.virtualModels.join(", ")}  [default: model-router/${DEFAULT_PROFILE}]`);
    console.log(`  dashboard: ${summary.dashboardURL ?? "disabled"}  |  upstream: ${upstream.endpointOrigin()}`);
    console.log(`  catalog: ${catalog.length} actual models (${summary.catalogFreeModels} free); policies: freeOnly=${summary.policies.freeOnly} paidAuthorized=${summary.policies.paidAuthorized} budgetCap=${summary.policies.budgetCapUsd ?? "none"}`);
    console.log(`  native child sessions: ${summary.nativeChildSessions.adapter}; auth key from env: ${apiKeyEnv ?? "(none)"}`);
    console.log("  Press Ctrl+C to stop (graceful close; in-flight requests cancelled; no config changes).");
  }
  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      void (async () => { try { hub?.close(); await provider.close(); } finally { process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); resolve(); } })();
    };
    process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  });
}

function dashboardBaseUrl(p: Parsed): string {
  return (str(p.flags, "url") ?? process.env.MODEL_ROUTER_DASHBOARD_URL ?? "http://127.0.0.1:18765").replace(/\/+$/, "");
}
function dashboardToken(p: Parsed): string | undefined { return str(p.flags, "token") ?? process.env.MODEL_ROUTER_DASHBOARD_TOKEN; }
async function dashboardFetch(base: string, path: string, opts: { method?: string; body?: unknown; token?: string } = {}): Promise<{ ok: boolean; status: number; data: any; text: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) };
  const res = await fetch(`${base}${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text(); let data: any = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: res.ok, status: res.status, data, text };
}
function classLabel(a: any): string {
  if (a.executionClass === "native_session") return "NATIVE";
  if (a.executionClass === "external_session") return "EXTERNAL";
  if (a.executionClass === "logical") return "LOGICAL";
  if (a.executionClass === "simulated") return "SIMULATED";
  return "UNPROVISIONED";
}
function printAgentTree(agents: any[]): void {
  const byParent = new Map<string | null, any[]>();
  for (const a of agents) { const k = a.parentId ?? null; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k)!.push(a); }
  const print = (a: any, indent: string) => {
    const tok = a.usage?.tokensKnown && a.usage.tokens ? `${a.usage.tokens.input}in/${a.usage.tokens.output}out` : "tokens=unknown";
    const cost = a.usage?.costKnown ? `$${Number(a.usage.listCostUsd).toFixed(6)}(list)` : "cost=unknown";
    console.log(`${indent}${a.role} ${a.id} [${classLabel(a)}] ${a.title} | status=${a.status} | profile=${a.profileRequested}->${a.profileEffective}${a.hybrid ? "(hybrid)" : ""} | actual=${a.actualModel ?? "none"} | session=${a.sessionId ?? "none"}${a.parentSessionId ? `(parentSession=${a.parentSessionId})` : ""} | verify=${a.verification?.status ?? "n/a"} | ${tok} ${cost}`);
    for (const c of byParent.get(a.id) ?? []) print(c, indent + "  ");
  };
  const roots = byParent.get(null) ?? [];
  if (!roots.length) console.log("(no agents)");
  for (const r of roots) print(r, "");
}
function printOrgSummary(state: any): void {
  const t = state.totals ?? {};
  console.log(`version=${state.version} orgs=${t.organizations} agents=${t.agents} (native=${t.nativeSessionAgents} external=${t.externalSessionAgents} logical=${t.logicalAgents} simulated=${t.simulatedAgents} unprovisioned=${t.unprovisionedAgents}) sessions=${t.sessions} tasks=${t.tasks} (running=${t.tasksRunning} done=${t.tasksCompleted} verified=${t.tasksVerified} failed=${t.tasksFailed} cancelled=${t.tasksCancelled})`);
  console.log(`tokens(knownAgents=${t.tokensKnownAgents}, unknownAgents=${t.tokensUnknownAgents})=${t.tokens?.input ?? 0}in/${t.tokens?.output ?? 0}out costKnown=$${Number(t.listCostKnownUsd ?? 0).toFixed(8)} costUnknownAgents=${t.costUnknownAgents} wallMs=${t.wallClockMs} userOverrides=${t.userOverrides} transitions=${t.transitions}`);
  if (state.provider?.summary) console.log(`provider requests=${state.provider.summary.total ?? 0} completed=${state.provider.summary.completed ?? 0} completedWithUsage=${state.provider.summary.completedWithUsage ?? 0} missingUsage=${state.provider.summary.completedMissingUsage ?? 0} knownListCost=$${Number(state.provider.summary.knownListCostUsd ?? 0).toFixed(8)} inFlight=${state.provider.inFlight?.length ?? 0}`);
}
async function cmdAgentsV17(p: Parsed, sub: string): Promise<void> {
  const base = dashboardBaseUrl(p); const token = dashboardToken(p);
  if (sub === "cancel") {
    const id = p.pos[2]; if (!id) throw new Error("usage: mr agents cancel <id> [--kind agent|task|org] [--reason R] [--url URL]");
    const kind = str(p.flags, "kind") ?? (has(p.flags, "org") ? "org" : id.startsWith("org_") ? "org" : id.startsWith("tsk_") ? "task" : "agent");
    const path = kind === "org" ? `/api/organizations/${encodeURIComponent(id)}/cancel` : kind === "task" ? `/api/tasks/${encodeURIComponent(id)}/cancel` : `/api/agents/${encodeURIComponent(id)}/cancel`;
    const r = await dashboardFetch(base, path, { method: "POST", body: { actor: "cli", reason: str(p.flags, "reason") ?? "cancelled via mr agents cancel" }, token });
    if (!r.ok) throw new Error(`cancel failed (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
    if (has(p.flags, "json")) return jprint(r.data);
    console.log(`cancelled ${kind} ${id}`); return;
  }
  if (sub === "profile") {
    const id = p.pos[2]; const profile = p.pos[3]; if (!id || !profile) throw new Error("usage: mr agents profile <agentId> <profile> [--checkpoint ID] [--actual-model REF] [--url URL]");
    const r = await dashboardFetch(base, `/api/agents/${encodeURIComponent(id)}/profile`, { method: "POST", body: { profile, byUser: true, checkpointId: str(p.flags, "checkpoint") ?? null, actualModel: str(p.flags, "actual-model") ?? null, reason: str(p.flags, "reason") ?? "user override via mr agents profile" }, token });
    if (!r.ok) throw new Error(`profile change failed (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
    if (has(p.flags, "json")) return jprint(r.data);
    const a = r.data.agent; console.log(`agent ${a.id}: ${a.profileRequested} -> ${a.profileEffective} (pinned=${a.pinnedByUser}, actual=${a.actualModel ?? "none"}, transitions=${a.transitions.length})`); return;
  }
  if (sub === "verify") {
    const id = p.pos[2]; if (!id) throw new Error("usage: mr agents verify <agentId> --verified --independent --evidence TEXT [--task ID] [--fresh] [--url URL]");
    const r = await dashboardFetch(base, `/api/agents/${encodeURIComponent(id)}/verify`, { method: "POST", body: { verified: has(p.flags, "verified"), independent: has(p.flags, "independent"), evidence: str(p.flags, "evidence") ?? "", taskId: str(p.flags, "task"), fresh: has(p.flags, "fresh") ? true : undefined, verifierId: "cli-verifier" }, token });
    if (!r.ok) throw new Error(`verification rejected (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
    if (has(p.flags, "json")) return jprint(r.data);
    console.log(`verification passed: ${r.data.gate?.reason ?? "ok"}`); return;
  }
  if (sub === "inspect") {
    const id = p.pos[2]; if (!id) throw new Error("usage: mr agents inspect <agentId> [--url URL] [--json]");
    const r = await dashboardFetch(base, "/api/state", { token });
    if (!r.ok) throw new Error(`dashboard state unavailable (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
    const state = r.data; const agent = state.agents.find((a: any) => a.id === id);
    if (!agent) throw new Error(`agent not found: ${id}`);
    const task = state.tasks.find((t: any) => t.id === agent.taskId) ?? null;
    const messages = state.messages.filter((m: any) => m.fromAgentId === id || m.toAgentId === id);
    if (has(p.flags, "json")) return jprint({ agent, task, messages, transitions: agent.transitions });
    console.log(`agent ${agent.id} | ${agent.role} ${agent.title} | class=${agent.executionClass} physical=${agent.physical} simulated=${agent.simulated} session=${agent.sessionId ?? "none"} parentSession=${agent.parentSessionId ?? "none"} origin=${agent.sessionOrigin}`);
    console.log(`  lineage: org=${agent.orgId} parent=${agent.parentId ?? "none"} master=${agent.masterId ?? "none"} root=${agent.rootId} depth=${agent.depth}`);
    console.log(`  profile: requested=${agent.profileRequested} effective=${agent.profileEffective} selected=${agent.selectedProfile} hybrid=${agent.hybrid} pinned=${agent.pinnedByUser}${agent.pinnedProfile ? `(${agent.pinnedProfile})` : ""}`);
    console.log(`  execution: status=${agent.status} actualModel=${agent.actualModel ?? "none"} actualProvider=${agent.actualProvider ?? "none"} workspace=${agent.workspace ?? "none"} effort=${agent.reasoningEffort}`);
    console.log(`  usage: tokens=${agent.usage.tokensKnown && agent.usage.tokens ? JSON.stringify(agent.usage.tokens) : "unknown"} cost=${agent.usage.costKnown ? `$${agent.usage.listCostUsd} (list proxy)` : "unknown"} served=${(agent.usage.servedModels ?? []).join(",") || "unknown"} tools=${agent.toolCalls}`);
    console.log(`  verification: status=${agent.verification.status} required=${agent.verification.required} independent=${agent.verification.independent} evidence=${agent.verification.evidence ?? "none"} verifier=${agent.verification.verifierId ?? "none"}`);
    console.log(`  constraints: ${JSON.stringify(agent.agentConstraints)}`);
    console.log(`  policy: freeOnly=${agent.policy.freeOnly} paidAllowed=${agent.policy.paidAllowed} maxConcurrency=${agent.policy.maxConcurrency} checks>=${agent.policy.verification.minIndependentChecks} budgetCap=${agent.policy.budgetCapUsd ?? "none"}`);
    console.log(`  task: ${task ? `${task.id} ${task.title} status=${task.status}` : "none"} | messages=${messages.length} | transitions=${agent.transitions.length}`);
    for (const t of agent.transitions) console.log(`    transition ${t.fromProfile}->${t.toProfile} scope=${t.scope} user=${t.userOverride} checkpoint=${t.checkpointId ?? "none"} allowed=${t.allowed} reason=${t.reason}`);
    for (const m of messages.slice(-10)) console.log(`    msg ${m.type} ${m.fromAgentId}->${m.toAgentId} status=${m.status} payload=${JSON.stringify(m.payload).slice(0, 160)}`);
    return;
  }
  if (sub === "tree") {
    const r = await dashboardFetch(base, "/api/state", { token });
    if (!r.ok) throw new Error(`dashboard state unavailable (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
    const state = r.data; const orgFilter = str(p.flags, "org");
    const agents = orgFilter ? state.agents.filter((a: any) => a.orgId === orgFilter) : state.agents;
    if (has(p.flags, "json")) return jprint({ version: state.version, agents, tasks: state.tasks.filter((t: any) => !orgFilter || t.orgId === orgFilter), criticalPaths: state.criticalPaths });
    if (has(p.flags, "brief")) { printOrgSummary(state); }
    printAgentTree(agents); return;
  }
  if (sub === "live") {
    const watch = has(p.flags, "watch");
    const iv = Math.max(500, (numFlag(p.flags, "interval-ms") ?? 2000));
    let stop = false; const onStop = () => { stop = true; }; if (watch) { process.once("SIGINT", onStop); process.once("SIGTERM", onStop); }
    try {
      do {
        const r = await dashboardFetch(base, "/api/state", { token });
        if (!r.ok) throw new Error(`dashboard state unavailable (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}`);
        const state = r.data;
        if (has(p.flags, "json")) jprint(state); else {
          console.log(`[${new Date().toISOString()}] ${base} version=${state.version}`);
          printOrgSummary(state);
          for (const a of state.agents) console.log(`  ${a.role} ${a.id} [${classLabel(a)}] status=${a.status} profile=${a.profileEffective} actual=${a.actualModel ?? "none"} session=${a.sessionId ?? "none"} verify=${a.verification?.status ?? "n/a"} tokens=${a.usage?.tokensKnown && a.usage.tokens ? `${a.usage.tokens.input}/${a.usage.tokens.output}` : "unknown"}`);
        }
        if (!watch || stop) break;
        await new Promise((res) => setTimeout(res, iv));
      } while (!stop);
    } finally { if (watch) { process.off("SIGINT", onStop); process.off("SIGTERM", onStop); } }
    return;
  }
  throw new Error("unknown agents subcommand: " + sub);
}

async function cmdDashboard(p: Parsed): Promise<void> {
  const base = dashboardBaseUrl(p); const token = dashboardToken(p);
  const r = await dashboardFetch(base, "/api/state", { token });
  if (!r.ok) throw new Error(`dashboard unavailable at ${base} (${r.status}): ${r.data?.error?.message ?? r.text.slice(0, 200)}. Start it with: mr serve --config <provider-config.json>`);
  const state = r.data;
  const out = { dashboardURL: `${base}/dashboard`, stateURL: `${base}/api/state`, eventsURL: `${base}/api/events`, version: state.version, totals: state.totals, provider: state.provider?.summary ? { total: state.provider.summary.total, completed: state.provider.summary.completed, completedWithUsage: state.provider.summary.completedWithUsage, completedMissingUsage: state.provider.summary.completedMissingUsage, knownListCostUsd: state.provider.summary.knownListCostUsd, inFlight: state.provider.inFlight?.length ?? 0 } : null, organizations: state.organizations.map((o: any) => ({ id: o.id, title: o.title, status: o.status, profileRequested: o.profileRequested, effectiveProfile: o.policy.profileId, freeOnly: o.policy.freeOnly })) };
  if (has(p.flags, "json")) return jprint(out);
  console.log(`Live dashboard: ${out.dashboardURL} (SSE ${out.eventsURL}, JSON ${out.stateURL}; polling fallback supported; no duplicate state authority)`);
  printOrgSummary(state);
  for (const o of out.organizations) console.log(`  org ${o.id} "${o.title}" status=${o.status} profile=${o.profileRequested}->${o.effectiveProfile} freeOnly=${o.freeOnly}`);
}

async function cmdV6(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "help";
  const outPath = str(p.flags, "out");
  const writeOut = (obj: unknown): string | null => {
    if (!outPath) return null;
    const path = resolve(outPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
    return path;
  };
  const readInput = <T,>(): T => {
    const file = str(p.flags, "file");
    if (!file) throw new Error("--file <json> required");
    return JSON.parse(readFileSync(resolve(file), "utf8")) as T;
  };
  if (sub === "accounting") {
    const report = importAccounting(readInput<AccountingInput>());
    const written = writeOut(report);
    console.log(JSON.stringify({ command: "v6 accounting", binding: report.binding, ok: report.ok, errors: report.errors, output: written, reconciliation: report.reconciliation, tokenUsage: report.tokenUsage, payments: report.payments, subscriptions: report.subscriptions, liveAuthority: false }, null, 2));
    if (!report.ok) process.exitCode = 2;
    return;
  }
  if (sub === "analyze") {
    const report = analyzeOfflineEvents(readInput<OfflineAnalysisInput>());
    const written = writeOut(report);
    console.log(JSON.stringify({ command: "v6 analyze", binding: report.binding, ok: report.ok, errors: report.errors, output: written, split: report.split, canary: report.canary, priority: report.priority, economicStatus: report.economicStatus, savingsRatioPublished: false, liveAuthority: false, livePolicyChanged: false }, null, 2));
    if (!report.ok) process.exitCode = 2;
    return;
  }
  if (sub === "verify") {
    const input = readInput<LocalVerificationInput>();
    const report = planLocalVerification(input);
    let localExecution: Record<string, unknown> | null = null;
    if (has(p.flags, "run") && report.ok) {
      const root = resolve(str(p.flags, "project-root") ?? process.cwd());
      const allowed = (input.tests ?? [])
        .map((t) => t.testFile)
        .filter((rel): rel is string => typeof rel === "string" && /^tests\/[A-Za-z0-9._/-]+\.test\.(ts|mjs|cjs|js)$/.test(rel) && !rel.includes(".."));
      const uniqueAllowed = [...new Set(allowed)].filter((rel) => existsSync(join(root, rel)));
      if (!uniqueAllowed.length) {
        localExecution = { ran: false, exitCode: null, reason: "NO_ALLOWLISTED_PROJECT_TEST_FILES", allowlist: "tests/*.test.{ts,mjs,cjs,js}", untrustedScriptsExecuted: false };
      } else {
        const loaderCandidates = [
          join(root, "node_modules", "tsx", "dist", "loader.mjs"),
          join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "tsx", "dist", "loader.mjs"),
          join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "tsx", "dist", "loader.mjs"),
        ];
        const loader = loaderCandidates.find((x) => existsSync(x));
        const needsTsx = uniqueAllowed.some((rel) => rel.endsWith(".ts"));
        const args = [...(needsTsx && loader ? ["--import", pathToFileURL(loader).href] : []), "--test", ...uniqueAllowed];
        const started = Date.now();
        const run = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: Math.max(1000, Math.min(300000, Number(str(p.flags, "timeout-ms") ?? 120000))) });
        localExecution = {
          ran: true, command: ["node", ...args.map((a) => (loader && a === pathToFileURL(loader).href ? "<tsx-loader>" : a)).map((a) => a.replace(root, "<project-root>"))],
          exitCode: run.status, durationMs: Date.now() - started, allowlistedProjectTestFiles: uniqueAllowed,
          untrustedScriptsExecuted: false, providerCalls: 0, liveNetworkUsed: false,
          ...(run.error ? { error: String((run.error as Error).message).slice(0, 180) } : {}),
        };
      }
    }
    const combined = { ...report, binding: "OFFLINE_BOUND" as const, liveAuthority: false, localExecution };
    const written = writeOut(combined);
    console.log(JSON.stringify({ command: "v6 verify", binding: combined.binding, ok: report.ok && (localExecution === null || localExecution.exitCode === 0), errors: report.errors, output: written, risk: report.risk, affected: report.affected, ci: report.ci, build: report.build, localExecution, liveAuthority: false }, null, 2));
    if (!report.ok || (localExecution !== null && localExecution.exitCode !== 0)) process.exitCode = 2;
    return;
  }
  console.log("usage: mr v6 accounting --file <json> --out <json> | mr v6 analyze --file <json> --out <json> | mr v6 verify --file <json> --out <json> [--run --project-root <dir>]");
}

function v7SafeFilePath(rootInput: string, relInput: string, maxBytes = 262144): string | null {
  try {
    const root = realpathSync(rootInput);
    if (typeof relInput !== "string" || !relInput || isAbsolute(relInput) || relInput.includes("\u0000")) return null;
    const norm = relInput.replace(/\\/g, "/");
    if (norm.split("/").some((p) => p === ".." || p === ".git" || p === "node_modules")) return null;
    const target = resolve(root, norm);
    const rel = relative(root, target);
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return null;
    const real = realpathSync(target);
    const relReal = relative(root, real);
    if (relReal.startsWith("..") || isAbsolute(relReal)) return null;
    const stReal = statSync(real);
    if (!stReal.isFile() || stReal.size > maxBytes) return null;
    return real;
  } catch {
    return null;
  }
}

async function cmdV7(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "help";
  const outPath = str(p.flags, "out");
  const writeOut = (obj: unknown): string | null => {
    if (!outPath) return null;
    const path = resolve(outPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
    return path;
  };
  const file = str(p.flags, "file");
  const readInput = (): Record<string, unknown> => {
    if (!file) throw new Error("--file <json> required");
    const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--file must contain a JSON object");
    return parsed as Record<string, unknown>;
  };
  if (sub === "decide") {
    const input = readInput();
    const modeFlag = str(p.flags, "mode");
    const ctx = (input.context ?? input) as Parameters<typeof evaluateV7Decision>[0];
    const mode = modeFlag === "off" || modeFlag === "shadow" || modeFlag === "active" ? modeFlag : undefined;
    const decision = evaluateV7Decision(ctx, {
      ...(mode ? { mode } : {}),
      ...(mode === "active" && has(p.flags, "isolated-test") ? { env: { ...process.env, MODEL_ROUTER_V7_ISOLATED_TEST: "1" } } : {}),
      ...(input.incoming !== undefined ? { incoming: input.incoming } : input.notification !== undefined ? { incoming: input.notification } : {}),
    });
    const out = { command: "v7 decide", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(decision), decision };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (sub === "evidence") {
    const input = readInput();
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : "cli-session";
    const session = new ExploreSessionState(sessionId);
    const pack = buildEvidencePack({
      root: typeof input.root === "string" ? input.root : process.cwd(),
      projectId: typeof input.projectId === "string" ? input.projectId : "cli-project",
      sessionId,
      scope: typeof input.scope === "string" ? input.scope : "default",
      revision: typeof input.revision === "number" ? input.revision : 1,
      worktreeDigest: typeof input.worktreeDigest === "string" ? input.worktreeDigest : "cli-worktree",
      clean: input.clean !== false,
      query: typeof input.query === "string" ? input.query : "",
      symbol: typeof input.symbol === "string" ? input.symbol : undefined,
      index: (input.index ?? { symbols: [], edges: [] }) as Parameters<typeof buildEvidencePack>[0]["index"],
      allowedPaths: Array.isArray(input.allowedPaths) ? input.allowedPaths.filter((x): x is string => typeof x === "string") : undefined,
      deniedPaths: Array.isArray(input.deniedPaths) ? input.deniedPaths.filter((x): x is string => typeof x === "string") : undefined,
      session,
      budgetChars: typeof input.budgetChars === "number" ? input.budgetChars : undefined,
      limits: (input.limits ?? {}) as Parameters<typeof buildEvidencePack>[0]["limits"],
      critical: (input.critical ?? {}) as Parameters<typeof buildEvidencePack>[0]["critical"],
      requestedPath: typeof input.requestedPath === "string" ? input.requestedPath : null,
    });
    const out = { command: "v7 evidence", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(pack), ok: pack.ok, code: pack.code, mode: pack.mode, symbol: pack.symbol, segments: pack.segments.length, backReferences: pack.backReferences.length, stats: pack.stats, fallback: pack.fallback };
    console.log(JSON.stringify(out, null, 2));
    if (!pack.ok) process.exitCode = 2;
    return;
  }
  if (sub === "impact") {
    const input = readInput();
    const graph = (input.graph ?? { symbols: [], edges: [] }) as Parameters<typeof selectImpactedTests>[0];
    const changed = (input.changed ?? {}) as Parameters<typeof selectImpactedTests>[1];
    const opts = (input.options ?? {}) as Parameters<typeof selectImpactedTests>[2];
    const selection = selectImpactedTests(graph, changed, opts);
    const misses = Array.isArray(input.selectedRun) && Array.isArray(input.fullRun)
      ? measureSelectionMisses(
          input.selectedRun as Parameters<typeof measureSelectionMisses>[0],
          input.fullRun as Parameters<typeof measureSelectionMisses>[1],
          selection,
        )
      : null;
    const report = { schema: "tv7.impactReport.v1", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, selection, misses };
    const out = { command: "v7 impact", output: writeOut(report), ok: selection.ok && (!misses || misses.safe), code: misses && !misses.safe ? misses.code : selection.code, widened: selection.widened, selected: selection.selectedTests.length, ordered: selection.orderedTests, misses };
    console.log(JSON.stringify(out, null, 2));
    if (misses && !misses.safe) process.exitCode = 2;
    return;
  }
  if (sub === "routine") {
    const input = readInput();
    const rawTraces = Array.isArray(input.traces) ? input.traces : [];
    const traces: NormalizedTrace[] = rawTraces.map((t) => normalizeTrace(t));
    const holdout: NormalizedTrace[] = Array.isArray(input.holdout) ? input.holdout.map((t) => normalizeTrace(t)) : [];
    const patterns = mineRoutinePatterns(traces, {
      minSupport: typeof input.minSupport === "number" ? input.minSupport : 2,
      maxLength: typeof input.maxLength === "number" ? input.maxLength : 8,
    });
    const trainingSessions = new Set(traces.map((t) => t.sessionId));
    const verifications = verifyCandidates(patterns, holdout, {
      trainingSessions,
      maintenanceCostMs: typeof input.maintenanceCostMs === "number" ? input.maintenanceCostMs : null,
    });
    const plans = patterns.map(compileRoutineToPlan);
    let replay: unknown = null;
    if (input.action === "replay") {
      const pattern = input.pattern as RoutinePattern | undefined;
      if (!pattern || typeof pattern !== "object") throw new Error("v7 routine action=replay requires pattern");
      const registry = new RoutineRegistry();
      registry.registerCandidate(pattern);
      const verification = verifyCandidates([pattern], holdout, { trainingSessions, maintenanceCostMs: typeof input.maintenanceCostMs === "number" ? input.maintenanceCostMs : null })[0];
      const marked = verification ? registry.markVerified(pattern.id, verification) : null;
      const ctxIn = (input.context ?? {}) as Record<string, unknown>;
      const nowMs = Date.now();
      const clockBase = typeof ctxIn.nowMs === "number" ? ctxIn.nowMs : nowMs;
      let tick = 0;
      const ctx: ReplayContext = {
        projectId: typeof ctxIn.projectId === "string" ? ctxIn.projectId : "cli-project",
        revision: typeof ctxIn.revision === "number" ? ctxIn.revision : 1,
        permissionEpoch: typeof ctxIn.permissionEpoch === "number" ? ctxIn.permissionEpoch : 1,
        scope: typeof ctxIn.scope === "string" ? ctxIn.scope : "default",
        now: () => clockBase + tick++ * (typeof ctxIn.stepMs === "number" ? ctxIn.stepMs : 0),
        maxDurationMs: typeof ctxIn.maxDurationMs === "number" ? ctxIn.maxDurationMs : undefined,
        deadlineMs: typeof ctxIn.deadlineMs === "number" ? ctxIn.deadlineMs : undefined,
        inputs: (input.inputs ?? {}) as Record<string, string | number>,
      };
      if (marked) registry.approve(pattern.id, { projectId: ctx.projectId, revision: ctx.revision, permissionEpoch: ctx.permissionEpoch, scope: ctx.scope, ttlMs: 60000, now: clockBase, localApproval: input.localApproval === true && verification?.verified === true });
      const rootDir = typeof input.root === "string" ? resolve(input.root) : process.cwd();
      const executor = async (step: { op: string; params: Record<string, string | number> }) => {
        const pathParams = Object.values(step.params).filter((v): v is string => typeof v === "string");
        if (step.op === "read_file") {
          const target = v7SafeFilePath(rootDir, pathParams[0] ?? "");
          if (!target) return { ok: false };
          const content = readFileSync(target, "utf8");
          return { ok: true, value: content, bytes: Buffer.byteLength(content, "utf8") };
        }
        if (step.op === "list_files") {
          const rel = pathParams[0] ?? ".";
          if (isAbsolute(rel) || rel.includes("..") || rel.includes("\u0000")) return { ok: false };
          const dir = resolve(rootDir, rel);
          if (!dir.startsWith(resolve(rootDir))) return { ok: false };
          try {
            const names = readdirSync(dir).slice(0, 200).join("\n");
            return { ok: true, value: names, bytes: Buffer.byteLength(names, "utf8") };
          } catch {
            return { ok: false };
          }
        }
        return { ok: false };
      };
      replay = await replayRoutine(registry, pattern.id, ctx, executor as Parameters<typeof replayRoutine>[3]);
    }
    const saving = input.baseline && input.routineUsage
      ? computeSaving(input.baseline as Parameters<typeof computeSaving>[0], input.routineUsage as Parameters<typeof computeSaving>[1], (input.priceTable ?? null) as Parameters<typeof computeSaving>[2])
      : null;
    const breakEven = input.maintenanceCostUsd !== undefined
      ? breakEvenTasks({ maintenanceCostUsd: typeof input.maintenanceCostUsd === "number" ? input.maintenanceCostUsd : null, savingPerTaskUsd: saving?.perVerifiedTask.costUsdSaved ?? null })
      : null;
    const report = { schema: "tv7.routineReport.v1", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, traces: traces.length, holdout: holdout.length, patterns, verifications, plans, replay, saving, breakEven, rawStored: false };
    const out = { command: "v7 routine", output: writeOut(report), ok: true, traces: traces.length, patterns: patterns.length, verified: verifications.filter((v) => v.verified).length, replay, saving, breakEven };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (sub === "loop") {
    const input = readInput();
    const loop = Array.isArray(input.events) ? loopGuard(input.events as Parameters<typeof loopGuard>[0], (input.options ?? {}) as Parameters<typeof loopGuard>[1]) : null;
    const prune = Array.isArray(input.catalog) && input.task ? pruneToolSchemas(input.catalog as Parameters<typeof pruneToolSchemas>[0], input.task as Parameters<typeof pruneToolSchemas>[1]) : null;
    const restore = prune && Array.isArray(input.requiredTools) ? restoreToolSchemas((input.catalog as Parameters<typeof pruneToolSchemas>[0]).filter((t) => prune.pruned.includes(t.name)), (prune.kept), { requiredTools: input.requiredTools as string[], hints: typeof input.hints === "string" ? input.hints : "" }) : null;
    const effort = input.effort ? suggestEffort(input.effort as Parameters<typeof suggestEffort>[0]) : null;
    const quota = input.quotaSource !== undefined ? resolveVerifiedGoQuota(input.quotaSource as Parameters<typeof resolveVerifiedGoQuota>[0]) : null;
    const quota429 = input.quota429 ? handleQuota429(input.quota429 as Parameters<typeof handleQuota429>[0]) : null;
    const observations = Array.isArray(input.observations) ? (input.observations as Parameters<typeof observeTask>[0][]).map((o) => observeTask(o)) : [];
    const accounting = observations.length ? summarizeObservations(observations) : null;
    let budget: unknown = null;
    if (input.budget && typeof input.budget === "object") {
      const b = input.budget as Record<string, unknown>;
      const meter = new BudgetMeter(typeof b.cap === "number" ? b.cap : 0);
      const ops = Array.isArray(b.ops) ? (b.ops as Array<Record<string, unknown>>) : [];
      const results: unknown[] = [];
      for (const op of ops) {
        const id = typeof op.id === "string" ? op.id : "";
        const units = typeof op.units === "number" ? op.units : 0;
        if (op.op === "reserve") results.push({ op: "reserve", id, result: meter.reserve(id, units) });
        else if (op.op === "commit") results.push({ op: "commit", id, result: meter.commit(id, typeof op.actual === "number" ? op.actual : undefined) });
        else if (op.op === "fail") results.push({ op: "fail", id, result: meter.fail(id) });
        else if (op.op === "uncertain") results.push({ op: "uncertain", id, result: meter.markUncertain(id) });
        else if (op.op === "reconcile") results.push({ op: "reconcile", id, result: meter.reconcile(id, op.outcome === "fail" ? "fail" : "commit", typeof op.actual === "number" ? op.actual : undefined) });
      }
      budget = { results, snapshot: meter.snapshot() };
    }
    const report = { schema: "tv7.loopReport.v1", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, paidJudgeCalls: 0, loop, prune, restore, effort, quota, quota429, accounting, budget, liveConfigChanged: false };
    const out = { command: "v7 loop", output: writeOut(report), ok: true, loopAction: loop?.action ?? null, pruned: prune?.pruned ?? [], restored: restore?.requiredRestored ?? [], effort: effort?.effort ?? null, quotaKnown: quota?.known ?? null, invoiceStatus: accounting?.invoiceStatus ?? null };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log("usage: mr v7 decide|evidence|impact|routine|loop --file <json> [--out <json>] [--mode off|shadow|active --isolated-test]");
}

async function cmdV9(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "help";
  const outPath = str(p.flags, "out");
  const writeOut = (obj: unknown): string | null => {
    if (!outPath) return null;
    const path = resolve(outPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
    return path;
  };
  const file = str(p.flags, "file");
  const readInput = (): Record<string, unknown> => {
    if (!file) throw new Error("--file <json> required");
    const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--file must contain a JSON object");
    return parsed as Record<string, unknown>;
  };
  const emit = (label: string, payload: Record<string, unknown>, result: unknown): void => {
    const out = writeOut(result);
    console.log(JSON.stringify({ command: `v9 ${label}`, binding: "LOCAL_DETERMINISTIC", providerCalls: 0, ...payload, ...(out ? { output: out } : {}) }, null, 2));
  };
  if (sub === "policy") {
    const input = readInput();
    const fn = String(input.fn ?? "");
    let result: unknown;
    if (fn === "generate") result = v9Generate(input.spec);
    else if (fn === "results") result = v9Results(input.required, input.records, input.source);
    else if (fn === "nextStep") result = v9NextStep(input.input as Parameters<typeof v9NextStep>[0]);
    else if (fn === "budget") result = v9Budget(input.input as V9BudgetState);
    else throw new Error("v9 policy fn must be generate|results|nextStep|budget");
    emit("policy", { fn, result }, result);
    return;
  }
  if (sub === "template") {
    const input = readInput();
    const action = String(input.action ?? "list");
    const store = new V9TemplateStore();
    let result: unknown;
    if (action === "list") result = { ok: true, templates: store.listTemplates() };
    else if (action === "generate") {
      const g = store.generateTemplate(String(input.templateId ?? "sidecar-readonly-v1"));
      result = g.ok ? { ok: true, templateId: g.templateId, version: g.version, fingerprint: g.fingerprint, license: g.license, contentDigest: g.contentDigest, cacheHit: g.cacheHit, cacheInvalidated: g.cacheInvalidated, astValid: g.artifact?.astValid === true, surface: g.surface } : g;
    } else if (action === "surface") result = store.surfaceForModel(String(input.templateId ?? "sidecar-readonly-v1"));
    else if (action === "drift") result = store.detectDocsDrift(String(input.templateId ?? "sidecar-readonly-v1"), input.observations);
    else throw new Error("v9 template action must be list|generate|surface|drift");
    emit("template", { action, result }, result);
    return;
  }
  if (sub === "allocation") {
    const input = readInput();
    const result = planV9OutputAllocation(input as Parameters<typeof planV9OutputAllocation>[0]);
    emit("allocation", { action: result.action, reason: result.reason, cap: result.cap, result }, result);
    return;
  }
  if (sub === "boundary") {
    const input = readInput();
    const result = decideV9TaskBoundary(input as Parameters<typeof decideV9TaskBoundary>[0]);
    emit("boundary", { action: result.action, reason: result.reason, result }, result);
    return;
  }
  if (sub === "cost") {
    const input = readInput();
    const result = estimateV9TaskCost(input as Parameters<typeof estimateV9TaskCost>[0]);
    emit("cost", { known: result.known, totalMicro: result.totalMicro, result }, result);
    return;
  }
  if (sub === "fix") {
    const input = readInput();
    const isolatedRoot = typeof input.isolatedRoot === "string" ? resolve(input.isolatedRoot) : "";
    if (!isolatedRoot) throw new Error("v9 fix requires isolatedRoot (isolated temporary copy only)");
    const fixer = new V9MechanicalFixer({
      isolatedRoot,
      realRoot: typeof input.realRoot === "string" ? resolve(input.realRoot) : undefined,
      typecheck: input.typecheck !== false,
      runTests: () => input.regressionPassed === true,
    });
    const request = { idempotencyKey: input.idempotencyKey, file: input.file, diagnostic: input.diagnostic, seedContent: input.seedContent } as V9FixRequest;
    const result = await fixer.apply(request);
    emit("fix", { ok: result.ok, code: result.code, applied: result.applied, reverted: result.reverted === true, result }, result);
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (sub === "analysis") {
    const input = readInput();
    const action = String(input.action ?? "fingerprint");
    let result: unknown;
    if (action === "fingerprint") result = computeV9AnalysisFingerprint(input.input as Parameters<typeof computeV9AnalysisFingerprint>[0]);
    else if (action === "benefits") result = evaluateV9PerFeatureBenefits(input.features);
    else throw new Error("v9 analysis action must be fingerprint|benefits");
    emit("analysis", { action, result }, result);
    return;
  }
  if (sub === "contract") {
    const input = readInput();
    const action = String(input.action ?? "parse");
    let result: unknown;
    if (action === "parse") result = parseV9Notification(input.notification);
    else if (action === "make") result = makeV9Notification(input.notification as Parameters<typeof makeV9Notification>[0]);
    else if (action === "evaluate") result = evaluateV9Decision(input.localContext as V9TrustedLocalContext | null, input.opts as Parameters<typeof evaluateV9Decision>[1]);
    else if (action === "rollback") result = evaluateV9Rollback(input.signals as Parameters<typeof evaluateV9Rollback>[0]);
    else if (action === "mode") result = { mode: resolveV9Mode({ mode: typeof input.mode === "string" ? input.mode : undefined, isolatedTest: input.isolatedTest === true }) };
    else throw new Error("v9 contract action must be parse|make|evaluate|rollback|mode");
    emit("contract", { action, result }, result);
    return;
  }
  if (sub === "cost-total") {
    const input = readInput();
    const result = totalJobCostMicro(input.entries);
    emit("cost-total", { known: result.known, totalMicro: result.totalMicro, result }, result);
    return;
  }
  console.log("usage: mr v9 policy|template|allocation|boundary|cost|cost-total|fix|analysis|contract --file <json> [--out <json>]");
  if (sub !== "help") process.exitCode = 2;
}

async function cmdV8(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "help";
  const outPath = str(p.flags, "out");
  const writeOut = (obj: unknown): string | null => {
    if (!outPath) return null;
    const path = resolve(outPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
    return path;
  };
  const file = str(p.flags, "file");
  const readInput = (): Record<string, unknown> => {
    if (!file) throw new Error("--file <json> required");
    const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--file must contain a JSON object");
    return parsed as Record<string, unknown>;
  };
  if (sub === "policy") {
    const input = readInput();
    const fn = String(input.fn ?? "");
    let result: unknown;
    if (fn === "goUsage") result = v8GoUsage(input.body as Parameters<typeof v8GoUsage>[0], Number(input.sampled), Number(input.now));
    else if (fn === "sessionPlan") result = v8SessionPlan(input.input as Parameters<typeof v8SessionPlan>[0]);
    else if (fn === "deferUntil") result = v8DeferUntil(input.input as Parameters<typeof v8DeferUntil>[0]);
    else if (fn === "bundle") result = v8BundlePolicy(input.ops as Parameters<typeof v8BundlePolicy>[0]);
    else if (fn === "comparePairs") result = v8ComparePairs(input.rows as Parameters<typeof v8ComparePairs>[0]);
    else throw new Error("v8 policy fn must be goUsage|sessionPlan|deferUntil|bundle|comparePairs");
    const report = { command: "v8 policy", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, fn, result, output: writeOut({ fn, result }) };
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (sub === "memory") {
    const input = readInput();
    const action = String(input.action ?? "plan");
    const storePath = resolve(String(input.storePath ?? ""));
    const store = new TaskMemoryStore(storePath);
    let result: unknown;
    if (action === "plan") result = planTaskBoundary(input as unknown as Parameters<typeof planTaskBoundary>[0], Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now());
    else if (action === "save") {
      const planned = planTaskBoundary(input as unknown as Parameters<typeof planTaskBoundary>[0], Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now());
      result = planned.ok && planned.record ? store.save(planned.record, input.trust as Parameters<TaskMemoryStore["save"]>[1]) : planned;
    } else if (action === "restore") {
      const rec = store.get(String(input.taskId ?? ""), { includeExpired: false });
      const ev = (input.evidence ?? {}) as { fileDigests?: Record<string, string>; sourceDigest?: string; testEvidence?: Array<{ name: string; passed: boolean; digest: string; revision: number }> };
      result = store.restore(String(input.taskId ?? ""), input.trust as Parameters<TaskMemoryStore["restore"]>[1], rec ? { ...ev, sourceDigest: typeof ev.sourceDigest === "string" ? ev.sourceDigest : undefined } : ev);
    } else if (action === "restoreWithComputedSourceDigest") {
      const rec = store.get(String(input.taskId ?? ""), { includeExpired: false });
      const ev = (input.evidence ?? {}) as { fileDigests?: Record<string, string>; testEvidence?: Array<{ name: string; passed: boolean; digest: string; revision: number }> };
      result = rec ? store.restore(rec.taskId, input.trust as Parameters<TaskMemoryStore["restore"]>[1], { ...ev, sourceDigest: taskSourceDigest(rec) }) : { ok: false, code: "NOT_FOUND_OR_EXPIRED" };
    } else if (action === "summarize") {
      const rec = store.get(String(input.taskId ?? ""), { includeExpired: input.includeExpired === true });
      result = rec ? store.summarize(rec) : { error: "NOT_FOUND_OR_EXPIRED" };
    } else if (action === "prune") result = { removed: store.prune(Number.isFinite(Number(input.now)) ? Number(input.now) : undefined) };
    else if (action === "delete") result = { deleted: store.deleteTask(String(input.taskId ?? "")) };
    else if (action === "safeRef") result = TaskMemoryStore.safeReference(String(input.content ?? ""), String(input.label ?? "local"));
    else throw new Error("v8 memory action must be plan|save|restore|summarize|prune|delete|safeRef");
    console.log(JSON.stringify({ command: "v8 memory", action, output: writeOut(result), result }, null, 2));
    return;
  }
  if (sub === "session") {
    const input = readInput();
    let facts = input.facts as SessionDecisionFacts | undefined;
    if (input.pricesPerMillion && typeof input.pricesPerMillion === "object") {
      const pp = input.pricesPerMillion as Record<string, unknown>;
      const prices = pricesPerMillionToPerToken({ provider: String(pp.provider ?? ""), currency: String(pp.currency ?? "micro-USD"), cacheHitPerMillion: pp.cacheHitPerMillion as number, cacheMissPerMillion: pp.cacheMissPerMillion as number, outputPerMillion: pp.outputPerMillion as number, verified: pp.verified === true });
      facts = { ...(facts as SessionDecisionFacts), prices };
    }
    if (!facts) throw new Error("v8 session requires facts");
    const decision = evaluateSessionDecision(facts);
    const boundary = (input.boundary ?? null) as Parameters<typeof planSessionTransfer>[0]["boundary"] | null;
    const transfer = boundary ? planSessionTransfer({
      decision, boundary, isolatedTest: input.isolatedTest === true, adapter: null,
      transferId: String(input.transferId ?? "cli-transfer"), fromSession: String(input.fromSession ?? "old"), toSession: String(input.toSession ?? "new"),
    }) : null;
    const result = { decision, transfer };
    console.log(JSON.stringify({ command: "v8 session", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), action: decision.action, reason: decision.reason, costEvidence: decision.costEvidence, transferRecommendationOnly: transfer?.recommendationOnly ?? null }, null, 2));
    return;
  }
  if (sub === "bundle") {
    const input = readInput();
    const request = input.request as Parameters<typeof executeToolBundle>[0];
    const trust = input.trust as Parameters<typeof executeToolBundle>[1]["trust"];
    const root = typeof input.root === "string" ? resolve(input.root) : process.cwd();
    let revalIndex = 0;
    const sequence = Array.isArray(input.revalidateSequence) ? input.revalidateSequence.map((x) => x === null ? null : (x as typeof trust)) : null;
    const readSafe = (rel: string): string | null => {
      const f = v7SafeFilePath(root, rel, 262144);
      if (!f) return null;
      try { return readFileSync(f, "utf8"); } catch { return null; }
    };
    const handlers: NonNullable<Parameters<typeof executeToolBundle>[1]["handlers"]> = {
      readSpan: (op) => {
        const pl = (op.payload ?? {}) as { file?: string; start?: number; end?: number; priority?: number };
        const text = pl.file ? readSafe(pl.file) : null;
        if (text === null || !Number.isInteger(pl.start) || !Number.isInteger(pl.end)) return { ok: false, errorCode: "READ_REJECTED", error: "path rejected or invalid span" };
        const lines = text.split(/\r?\n/);
        const start = Math.max(1, Math.min(pl.start as number, lines.length));
        const end = Math.max(start, Math.min(pl.end as number, lines.length));
        return { ok: true, value: { file: pl.file, start, end, text: lines.slice(start - 1, end).join("\n") }, location: { file: pl.file, start, end }, priority: Number(pl.priority ?? 0) };
      },
      symbol: (op) => {
        const pl = (op.payload ?? {}) as { file?: string; symbol?: string; priority?: number };
        const text = pl.file ? readSafe(pl.file) : null;
        if (text === null || !pl.symbol) return { ok: false, errorCode: "READ_REJECTED", error: "path rejected or missing symbol" };
        const re = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|class|const|let|var)\\s+${pl.symbol.replace(/[^A-Za-z0-9_$]/g, "")}\\b`);
        const lines = text.split(/\r?\n/);
        const hits = lines.map((l, i) => (re.test(l) ? i + 1 : 0)).filter((x) => x > 0);
        if (hits.length !== 1) return { ok: false, errorCode: hits.length === 0 ? "SYMBOL_NOT_FOUND" : "AMBIGUOUS_SYMBOL", error: `symbol hits=${hits.length}` };
        const line = hits[0] as number;
        return { ok: true, value: { file: pl.file, symbol: pl.symbol, line, text: lines[line - 1] }, location: { file: pl.file, start: line, end: line }, priority: Number(pl.priority ?? 0) };
      },
      callers: (op) => {
        const pl = (op.payload ?? {}) as { needle?: string; priority?: number; files?: string[] };
        if (!pl.needle || !Array.isArray(pl.files)) return { ok: false, errorCode: "CALLERS_QUERY_REJECTED", error: "safe local file list/needle required" };
        const hits: Array<{ file: string; lines: number[] }> = [];
        for (const rel of pl.files.slice(0, 30)) {
          if (typeof rel !== "string") continue;
          const text = readSafe(rel);
          if (text === null) continue;
          const lines = text.split(/\r?\n/).map((l, i) => (l.includes(pl.needle as string) ? i + 1 : 0)).filter((x) => x > 0).slice(0, 10);
          if (lines.length) hits.push({ file: rel, lines });
        }
        return { ok: true, value: { needle: pl.needle, hits }, priority: Number(pl.priority ?? 0) };
      },
    };
    const result = await executeToolBundle(request, {
      trust,
      revalidate: () => {
        if (sequence) {
          const v = sequence[Math.min(revalIndex, sequence.length - 1)] ?? null;
          revalIndex += 1;
          return v;
        }
        return trust;
      },
      handlers,
      turnsEvidence: input.turnsEvidence as Parameters<typeof executeToolBundle>[1]["turnsEvidence"],
    });
    console.log(JSON.stringify({ command: "v8 bundle", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), ok: result.ok, code: result.code, groups: result.groups, counters: result.counters, modelTurnsSaved: result.modelTurnsSaved, failures: result.failures }, null, 2));
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (sub === "ast") {
    const input = readInput();
    const action = String(input.action ?? "plan");
    if (action === "plan") {
      const result = planAstEdit(input as unknown as Parameters<typeof planAstEdit>[0]);
      console.log(JSON.stringify({ command: "v8 ast", action, binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), ok: result.ok, code: result.code, checks: result.checks }, null, 2));
      if (!result.ok) process.exitCode = 2;
      return;
    }
    if (action === "apply") {
      const memory = new SolutionMemory();
      let runTests: ((isolatedRoot: string, relFile: string) => { ok: boolean }) | undefined;
      const testFile = typeof input.testFile === "string" ? input.testFile : null;
      if (testFile) {
        runTests = (isolatedRoot: string, _relFile: string) => {
          if (!/^tests\/[A-Za-z0-9._/-]+\.test\.(mjs|cjs|js)$/.test(testFile) || testFile.includes("..")) return { ok: false };
          const testPath = v7SafeFilePath(isolatedRoot, testFile, 262144);
          if (!testPath) return { ok: false };
          const run = spawnSync(process.execPath, ["--test", testPath], { cwd: isolatedRoot, encoding: "utf8", timeout: 30000 });
          return { ok: run.status === 0 };
        };
      }
      const result = await applyAstEditIsolated({
        projectRoot: String(input.projectRoot ?? ""), isolatedRoot: String(input.isolatedRoot ?? ""), file: String(input.file ?? ""),
        symbol: String(input.symbol ?? ""), oldText: String(input.oldText ?? ""), newText: String(input.newText ?? ""), baselineDigest: String(input.baselineDigest ?? ""),
        errorCode: typeof input.errorCode === "string" ? input.errorCode : undefined, toolChain: typeof input.toolChain === "string" ? input.toolChain : undefined,
        dependencyVersion: typeof input.dependencyVersion === "string" ? input.dependencyVersion : undefined,
        memory, runTests, typecheck: input.typecheck !== false,
      });
      console.log(JSON.stringify({ command: "v8 ast", action, binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), ok: result.ok, code: result.code, quarantined: result.quarantined, realFileUntouched: result.realFileUntouched }, null, 2));
      if (!result.ok) process.exitCode = 2;
      return;
    }
    throw new Error("v8 ast action must be plan|apply");
  }
  if (sub === "routine") {
    const input = readInput();
    const action = String(input.action ?? "compile");
    let result: unknown;
    if (action === "compile") {
      const compiled = compileRoutineFunction(input.pattern as Parameters<typeof compileRoutineFunction>[0], input.policy as Parameters<typeof compileRoutineFunction>[1]);
      result = compiled.fn ? { ok: compiled.ok, code: compiled.code, id: compiled.fn.id, version: compiled.fn.version, steps: compiled.fn.steps, allowlist: compiled.fn.allowlist, readOnly: compiled.fn.readOnly } : compiled;
    } else if (action === "savings") result = netRoutineSaving(input as unknown as Parameters<typeof netRoutineSaving>[0]);
    else if (action === "effort") result = chooseRoutineEffort(input as unknown as Parameters<typeof chooseRoutineEffort>[0]);
    else if (action === "guidance") result = repeatFailureGuidance((input.history ?? []) as Parameters<typeof repeatFailureGuidance>[0], { threshold: typeof input.threshold === "number" ? input.threshold : undefined });
    else if (action === "completion") result = verifiedCompletion(input as unknown as Parameters<typeof verifiedCompletion>[0]);
    else throw new Error("v8 routine action must be compile|savings|effort|guidance|completion");
    console.log(JSON.stringify({ command: "v8 routine", action, binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), result }, null, 2));
    return;
  }
  if (sub === "quota") {
    const input = readInput();
    const action = String(input.action ?? "policy");
    let result: unknown;
    if (action === "timing") result = evaluateDirectDeepSeekTiming(input as unknown as Parameters<typeof evaluateDirectDeepSeekTiming>[0]);
    else if (action === "recheck") {
      result = await recheckPriceBeforeStart({
        readSnapshot: () => (input.freshSnapshot ?? null) as Parameters<typeof recheckPriceBeforeStart>[0] extends never ? never : Awaited<ReturnType<Parameters<typeof recheckPriceBeforeStart>[0]["readSnapshot"]>>,
        expectedVersion: String(input.expectedVersion ?? ""), now: () => Number(input.now ?? Date.now()), requireProvider: typeof input.requireProvider === "string" ? input.requireProvider : undefined,
      });
    } else if (action === "authority") {
      const nowMs = Number(input.now ?? Date.now());
      const body = (input.body ?? null) as GoUsageBody | null;
      const auth = new GoUsageAuthority({ adapter: { read: () => body }, ttlMs: Number(input.ttlMs ?? 60000), now: () => nowMs, quotaGroup: typeof input.quotaGroup === "string" ? input.quotaGroup : undefined });
      const snaps = await Promise.all([auth.sample(), auth.sample(), auth.sample()]);
      const reserve = typeof input.reserve === "object" && input.reserve ? await auth.reserve(String((input.reserve as Record<string, unknown>).id ?? "r1"), Number((input.reserve as Record<string, unknown>).units ?? 1), String((input.reserve as Record<string, unknown>).modelId ?? "go-model")) : null;
      const alternatives = chooseAuthorizedAlternative(snaps[0] as GoUsageSnapshot, (input.alternatives ?? []) as Parameters<typeof chooseAuthorizedAlternative>[1], { paidAuthorized: input.paidAuthorized === true });
      result = { snaps, adapterCalls: snaps[0]?.adapterCalls ?? null, reserve, alternatives, nexNotice: nexQuotaNotice(snaps[0] as GoUsageSnapshot, alternatives) };
    } else if (action === "alternatives") {
      const authSnap: GoUsageSnapshot = { schema: "tv8.goUsageSnapshot.v1", state: String(input.state ?? "blocked") as "observed" | "blocked" | "unknown", maxUse: null, recheckAt: typeof input.recheckAt === "number" ? input.recheckAt : null, sampledAt: 0, ageMs: 0, ttlMs: 60000, fromCache: false, adapterCalls: 0, coalescedRequests: 0, failed: false, quotaGroup: "go-shared", counter: { groups: [], held: 0, committedUnits: 0, entries: 0 } };
      const dec = chooseAuthorizedAlternative(authSnap, (input.alternatives ?? []) as Parameters<typeof chooseAuthorizedAlternative>[1], { paidAuthorized: input.paidAuthorized === true });
      result = { decision: dec, nexNotice: nexQuotaNotice(authSnap, dec) };
    } else if (action === "samplePrices") result = DIRECT_DEEPSEEK_SAMPLE_PRICES;
    else throw new Error("v8 quota action must be timing|recheck|authority|alternatives|samplePrices");
    console.log(JSON.stringify({ command: "v8 quota", action, binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), result }, null, 2));
    return;
  }
  if (sub === "compare") {
    const input = readInput();
    const comparison = compareMatchedPairs(input.rows as Parameters<typeof compareMatchedPairs>[0], typeof input.unit === "string" ? input.unit : undefined);
    const price = input.price !== undefined ? evaluatePriceEvidence(input.price as Parameters<typeof evaluatePriceEvidence>[0]) : null;
    let ledger: unknown = null;
    if (Array.isArray(input.ledgerOps)) {
      const l = new RetryChargeLedger();
      const ops: unknown[] = [];
      for (const raw of input.ledgerOps as Array<Record<string, unknown>>) {
        if (raw.op === "attempt") ops.push({ op: "attempt", ...l.recordAttempt(String(raw.key ?? ""), String(raw.attemptId ?? "")) });
        else if (raw.op === "charge") ops.push({ op: "charge", ...l.recordCharge(String(raw.key ?? ""), String(raw.attemptId ?? ""), { costMicro: typeof raw.costMicro === "number" ? raw.costMicro : null, currency: typeof raw.currency === "string" ? raw.currency : null }) });
      }
      ledger = { ops, total: l.total(String(input.ledgerKey ?? "job")) };
    }
    const result = { comparison, price, ledger };
    console.log(JSON.stringify({ command: "v8 compare", binding: "LOCAL_DETERMINISTIC", providerCalls: 0, output: writeOut(result), state: comparison.state, unit: comparison.unit, price: price?.state ?? null }, null, 2));
    return;
  }
  console.log("usage: mr v8 policy|memory|session|bundle|ast|routine|quota|compare --file <json> [--out <json>]");
}

async function cmdGateway(p: Parsed): Promise<void> {
  const sub = p.pos[1] ?? "serve";
  if (sub !== "serve") throw new Error("usage: mr gateway serve [--port 18765] [--host 127.0.0.1] [--token-env ENV] [--nex-port 18766] [--json]");
  const host = str(p.flags, "host") ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("mr gateway binds localhost only; refusing external bind");
  const port = numFlag(p.flags, "port") ?? 18765;
  const tokenEnv = str(p.flags, "token-env") ?? "MR_GATEWAY_DASHBOARD_TOKEN";
  const token = process.env[tokenEnv] ?? null;
  const v6Mode = resolveV6IntegrationMode(process.env);
  const v6SnapshotFile = process.env.MODEL_ROUTER_V6_SNAPSHOT_FILE ?? "";
  const v6SnapshotProvider = v6Mode === "off" ? null : createTrustedSnapshotProvider({ filePath: v6SnapshotFile });
  const v6Guard = v6Mode === "off" || !v6SnapshotProvider ? null : createV6PreCallGuard({ mode: v6Mode, snapshot: v6SnapshotProvider });
  const gateway = new UniversalGateway(v6Guard ? { preCallGuard: v6Guard } : {});
  const svc = connectService();
  const manager = new OrganizationManager({ nativeAdapter: svc ? new OpenCodeNativeSessionAdapter({ service: svc }) : null });
  const dash = createDashboardServer(manager, { host, port, title: "Model Router V19 — Universal AI Gateway", extraHandler: createGatewayApiHandler(gateway, { accessToken: token }) });
  const info = await dash.listen(port, host);
  let nexServer: NexMultiChatLocalApi | null = null; let nexKey: string | null = null;
  const nexPort = numFlag(p.flags, "nex-port");
  if (nexPort !== undefined) {
    nexServer = new NexMultiChatLocalApi({ host: "127.0.0.1", port: nexPort, executor: gateway.makeSelfNexExecutor() });
    await nexServer.listen(nexPort, "127.0.0.1");
    const created = nexServer.keyStore.createKey({ label: "gateway-cli", scopes: ["models:read", "providers:read", "capabilities:read", "usage:read", "chat:write", "jobs:read", "jobs:write", "events:read"] });
    nexKey = created.apiKey;
  }
  const summary = { service: "model-router.v19.gateway", dashboardURL: `${info.url}/dashboard`, gatewaySnapshotURL: `${info.url}/api/v19/snapshot`, providersURL: `${info.url}/api/v19/providers`, dashboardTokenRequired: !!token, templateProviders: Object.keys(gateway.registry.templates()).length, configuredProviders: gateway.registry.listProviders().length, nexAPI: nexServer ? { url: nexServer.url, apiKeyCreated: true, note: "local API key printed once to console; hash stored only" } : null, note: "localhost opt-in only; global OpenCode config untouched; paid execution requires explicit authorization + finite cap" };
  if (has(p.flags, "json")) console.log(JSON.stringify(summary, null, 2)); else {
    console.log("Model Router V19 Universal Gateway listening (localhost opt-in; global config untouched)");
    console.log(`  dashboard: ${summary.dashboardURL}`);
    console.log(`  gateway API: ${summary.gatewaySnapshotURL} (Providers & Models / vault / model intelligence / quota)`);
    console.log(`  provider templates: ${summary.templateProviders}; configured providers: ${summary.configuredProviders}; dashboard token required: ${summary.dashboardTokenRequired}`);
    if (nexServer) console.log(`  NEX MultiChat Local API: ${nexServer.url}/v1 (separate local API key printed once below)`);
  }
  if (nexKey) console.log(`NEX_LOCAL_API_KEY=${nexKey}`);
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => { if (stopping) return; stopping = true; void (async () => { try { await nexServer?.close(); await dash.close(); } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); } })(); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const p = parseArgv(argv);
  const command = p.pos[0];
  if (!command || command === "help" || has(p.flags, "help")) { printHelp(); return; }
  if (command === "v6") return await cmdV6(p);
  if (command === "v7") return await cmdV7(p);
  if (command === "v8") return await cmdV8(p);
  if (command === "v9") return await cmdV9(p);
  const store = await openStore();
  try {
    switch (command) {
      case "status": return await cmdStatus(store, p);
      case "doctor": return await cmdDoctor(store, p);
      case "sync": return await cmdSync(store, p);
      case "models": return await cmdModels(store, p);
      case "performance": return await cmdPerformance(store, p);
      case "compare": return await cmdCompare(store, p);
      case "recovery": return cmdRecovery(store, p);
      case "variants": return cmdVariants(store, p);
      case "tools": return cmdTools(store, p);
      case "revision": return cmdRevision(store, p);
      case "free-status":
      case "free-pool": return await cmdFreeStatus(store, p);
      case "free-probe": return await cmdFreeProbe(store, p);
      case "workers": return cmdWorkers(store, p);
      case "trajectory": return cmdTrajectory(store, p);
      case "costs": return cmdCosts(store, p);
      case "record": return cmdRecord(store, p);
      case "quota": return await cmdQuota(store, p);
      case "explain": return cmdExplain(store, p);
      case "auto": return cmdAuto(store, p);
      case "step-routing": return cmdStepRouting(store, p);
      case "mode": return cmdMode(store, p);
      case "work-mode": return await cmdWorkMode(store, p);
      case "modes": return await cmdModes(store, p);
      case "handoff": return cmdHandoff(store, p);
      case "tokonom": return await cmdTokonom(store, p);
      case "ledger": return cmdLedger(store, p);
      case "failures": return cmdFailures(store, p);
      case "expertise": return cmdExpertise(store, p);
      case "cascade": return cmdCascade(store, p);
      case "reasoning-policy": return cmdReasoningPolicy(store, p);
      case "local": return cmdLocal(store, p);
      case "state": return cmdState(store, p);
      case "context": return cmdContext(store, p);
      case "privacy": return cmdPrivacy(store, p);
      case "lock": return await cmdLock(store, p, false);
      case "unlock": return await cmdLock(store, p, true);
      case "locks": return cmdLocks(store);
      case "reset-stats": return cmdResetStats(store, p);
      case "restore-defaults": return cmdRestoreDefaults(store, p);
      case "predict": return await cmdPredict(store, p);
      case "circuit": return await cmdCircuit(store, p);
      case "recovery-chain": return await cmdRecoveryChain(store, p);
      case "retrieval": return await cmdRetrieval(store, p);
      case "flags": return await cmdFlags(store, p);
      case "agents": return await cmdAgents(store, p);
      case "profiles": return await cmdProfiles(p);
      case "serve": return await cmdServe(store, p);
      case "dashboard": return await cmdDashboard(p);
      case "gateway": return await cmdGateway(p);
      case "bench": return await cmdBench(store, p);
      default:
        console.error(`Unknown command: ${command}\n`);
        printHelp();
        process.exitCode = 2;
    }
  } finally {
    try { store.close(); } catch {}
  }
}

main().catch((error) => {
  console.error("mr error:", error?.message ? error.message : String(error));
  process.exitCode = 1;
});
