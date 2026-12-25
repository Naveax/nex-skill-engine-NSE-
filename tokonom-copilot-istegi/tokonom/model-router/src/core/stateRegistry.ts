import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterStore } from "./store.ts";
import { costLedgerWithTokonom } from "./costLedger.ts";
import { runUnifiedLab } from "../bench/unifiedLab.ts";
import { optimizationComparisonSummary } from "./tokonomController.ts";
import { priorFor } from "./priors.ts";
import { opencodeConfigDir } from "./paths.ts";

export interface TaskQueueItem {
  id: string;
  priority: "P0" | "P1" | "P2" | "P3";
  dependencies: string[];
  hypothesis: string;
  acceptance: string;
  status: "PENDING" | "IN_PROGRESS" | "PASS" | "FAIL" | "BLOCKED" | "REJECTED" | "NOT_MEASURED";
  cost: string;
  evidence: string[];
  next: string;
}

export interface StateSnapshot {
  generatedAt: string;
  MASTER_GOAL: Record<string, unknown>;
  ROADMAP: Record<string, unknown>;
  TASK_QUEUE: TaskQueueItem[];
  BLOCKERS: Array<Record<string, unknown>>;
  RESEARCH_REGISTRY: Array<Record<string, unknown>>;
  EVIDENCE_REGISTRY: Array<Record<string, unknown>>;
  EXPERIMENT_REGISTRY: Array<Record<string, unknown>>;
  COST_LEDGER: ReturnType<typeof costLedgerWithTokonom>;
  MODEL_CAPABILITY_MATRIX: Array<Record<string, unknown>>;
  OPTIMIZATION_MATRIX: Record<string, unknown>;
  REGRESSION_REGISTRY: Record<string, unknown>;
  SECURITY_REVIEW: Record<string, unknown>;
  CHECKPOINT: Record<string, unknown>;
  NEXT_ACTIONS: Array<Record<string, unknown>>;
  RELEASE_GATE: Record<string, unknown>;
}

export interface V7StatusInput {
  phase?: string;
  tasks?: Record<string, { status?: TaskQueueItem["status"]; evidence?: string[]; note?: string }>;
  blockers?: Array<Record<string, unknown>>;
  nextActions?: Array<Record<string, unknown>>;
  evidenceFiles?: string[];
}

export function buildStateSnapshot(store: RouterStore, opts: { tokonomDir?: string | null; tests?: { total?: number; pass?: number; fail?: number; typecheck?: string }; v7?: V7StatusInput; v8?: V7StatusInput; v9?: V7StatusInput } = {}): StateSnapshot {
  const testsInput = opts.tests ?? {};
  const v7 = opts.v7 ?? {};
  const v8 = opts.v8 ?? {};
  const v9 = opts.v9 ?? {};
  const ledger = costLedgerWithTokonom(store, opts.tokonomDir ?? null);
  const tokDir = opts.tokonomDir ?? "";
  const unified = tokDir ? runUnifiedLab({ tokonomDir: tokDir, store }) : null;
  const models = store.listModels();
  const benchmark = store.db.all<any>("SELECT provider_id, model_id, COUNT(*) runs, COALESCE(SUM(success),0) successes, COALESCE(SUM(cost_usd),0) cost, COALESCE(AVG(duration_ms),0) avg_ms FROM runs WHERE verified=1 AND source='benchmark' GROUP BY provider_id, model_id");
  const bm = new Map(benchmark.map((r: any) => [`${r.provider_id}/${r.model_id}`, r]));
  const matrix = models.map((m) => {
    const key = `${m.providerID}/${m.modelID}`;
    const b = bm.get(key) as any;
    return {
      model: key, provider: m.providerID, modelID: m.modelID, free: m.free, policyClass: m.policyClass, family: m.family,
      context: m.context, maxOutput: m.maxOutput, variants: m.variants, tools: m.tools, status: m.status, revision: m.revision ?? "",
      priorD2: priorFor({ providerID: m.providerID, modelID: m.modelID }, "completion", 2).score,
      benchmarkRuns: Number(b?.runs ?? 0), verifiedSuccesses: Number(b?.successes ?? 0), listPriceCostUsd: Number(b?.cost ?? 0), avgDurationMs: Math.round(Number(b?.avg_ms ?? 0)),
      evidenceStatus: Number(b?.runs ?? 0) > 0 ? "MEASURED_PARTIAL" : "PRIOR_ONLY_NOT_BENCHMARKED",
    };
  });
  let blockers: Array<Record<string, unknown>> = [
    { id: "BLK-QUOTA", status: "open", reason: "OpenCode Go quota critical (weekly/monthly near limit); no additional paid benchmark without reserve/cap and approval", impact: "real Go allowance per verified success not isolated" },
    { id: "BLK-REAL", status: "open", reason: ledger.realAllowance.reason, impact: "release gate 90% cannot PASS on real allowance" },
    { id: "BLK-QUALITY", status: "open", reason: "Muse Ember-only, dynamic reasoning, complementarity and final unified router not measured on complete fresh holdout against DeepSeek-only", impact: "quality parity/higher-success unverified" },
    { id: "BLK-TOKONOM-TARGET", status: "open", reason: "Tokonom surrogate DeepSeek; target free model has 0 records (go_active blocker)", impact: "Tokonom valid evidence cannot transfer to free/Muse/SubQ" },
    { id: "BLK-T0", status: "open", reason: "Combined Tokonom + Model Router A–K arms E–K have no live benchmark on same tasks", impact: "combined benefit not measured" },
    { id: "BLK-APPROVAL", status: "open", reason: "Active Tokonom project/config unchanged; production activation requires explicit user approval and isolated-lab trial", impact: "integration isolated/observe-only" },
  ];
  if (unified?.tokonomEvidence.blockers?.length) for (const b of unified.tokonomEvidence.blockers) blockers.push({ id: b.id ?? "TOKONOM-BLOCKER", status: "external", reason: `${b.task ?? ""}: ${b.reason ?? ""}`, impact: "from read-only Tokonom STATE/BLOCKERS.json" });
  if (v7.blockers?.length) blockers = v7.blockers;
  if (v8.blockers?.length) blockers = v8.blockers;
  if (v9.blockers?.length) blockers = v9.blockers;

  const v7Defs: Array<{ id: string; priority: TaskQueueItem["priority"]; deps: string[]; hypothesis: string; acceptance: string; cost: string; evidence: string[]; next: string }> = [
    { id: "V7-1", priority: "P0", deps: [], hypothesis: "Operational failures are classified by root cause and handled by bounded safe recovery without removing failed runs from cost.", acceptance: "mr failures classifies legacy 30 failures; verified-pass vs operational-incident separated; no blind retry on quality failures; unit tests", cost: "local CPU; $0 API", evidence: ["research/V7_OPERATIONAL_FAILURE_ANALYSIS.md", "src/core/failureAnalysis.ts"], next: "monitor V7 incident rate" },
    { id: "V7-2", priority: "P0", deps: [], hypothesis: "A filtered isolated Tokonom copy allows combined activation without touching the active project.", acceptance: "lab/tokonom-isolated created; source hashes unchanged; dry-run works; real combined sessions run via isolated overlay", cost: "local copy; $0 API", evidence: ["lab/tokonom-isolated/ISOLATION_MANIFEST.json", "research/V7_PROGRESS.md"], next: "keep original read-only; lab writes only under lab/" },
    { id: "V7-3", priority: "P0", deps: ["V7-2"], hypothesis: "Real-call validation campaign A–K measures quality/tokens/cost/operational incidents before holdout.", acceptance: "11 arms x validation tasks with new plugin; every attempt persisted; model attribution from session context", cost: "real model calls; metered in ledger", evidence: ["research/raw/v7_akval2.json"], next: "use findings only to tune/train; holdout stays clean" },
    { id: "V7-4", priority: "P0", deps: ["V7-3"], hypothesis: "Holdout A–K benchmark establishes real quality parity and cost per solved task for DeepSeek-only, Muse-only, Tokonom, Router and combined arms.", acceptance: "all arms measured on suite-v2 holdout with real calls; holdout excluded from router learning; C0/K0/K_nocache attribution arms run", cost: "real model calls; metered in ledger", evidence: ["research/raw/v7_holdout1.json", "research/V7_HOLDOUT_EVIDENCE.md"], next: "evaluate gates and iterate on failures" },
    { id: "V7-5", priority: "P1", deps: ["V7-4"], hypothesis: "Individual free models have measurably different real task success; free pool measurement guides router learning.", acceptance: "free-model holdout campaign real calls per model; solved/tokens/operational incidents recorded", cost: "$0 list price; real request limits", evidence: ["research/raw/v7_free_holdout.json"], next: "feed verified successes/failures into router evidence" },
    { id: "V7-6", priority: "P1", deps: ["V7-4"], hypothesis: "Dynamic reasoning, dynamic skill router, context optimization, cache-aware guard and worker delegation each have separable contributions.", acceptance: "F vs G (reasoning), F vs H (skills), H/K vs I vs C0/K0 (Tokonom context), K vs K_nocache (cache guard), F vs J (worker) measured on holdout; untriggered mechanisms reported NOT_TRIGGERED", cost: "real model calls", evidence: ["research/V7_HOLDOUT_EVIDENCE.md"], next: "keep only mechanisms with verified benefit; disable/leave opt-in otherwise" },
    { id: "V7-7", priority: "P2", deps: [], hypothesis: "Local hardware/model inference on RX 570/Ryzen 2600X can replace paid calls only if quality parity holds.", acceptance: "hardware probed; Vulkan/CPU throughput measured; single-turn hidden-verifier probe measured; adopt only on quality+cost gate", cost: "local GPU/CPU + 1.1GB temp download; $0 API", evidence: ["research/V7_RESEARCH_EXTENSION.md", "research/raw/v7_local_task_probe.json"], next: "local 1.5B failed 0/4 → not adopted; embeddings/rerankers remain optional research" },
    { id: "V7-8", priority: "P0", deps: ["V7-4", "V7-6"], hypothesis: "90% real-cost saving ($100→≤$10) with equal/higher verified quality is achievable and measurable.", acceptance: "independent holdout quality >= baseline; real Go meter window recorded with active-session background separated; 30/50/70/80/90/95 gates evaluated honestly", cost: "measured real calls + meter snapshots", evidence: ["research/raw/v7_holdout1.gates.json", "state/RELEASE_GATE.json"], next: "do not mark real gate PASS without clean real-allowance isolation" },
  ];
  const v7Tasks: TaskQueueItem[] = v7Defs.map((d) => {
    const ov = v7.tasks?.[d.id];
    return {
      id: d.id, priority: d.priority, dependencies: d.deps, hypothesis: d.hypothesis, acceptance: d.acceptance,
      status: ov?.status ?? "IN_PROGRESS",
      cost: d.cost,
      evidence: ov?.evidence ?? d.evidence,
      next: ov?.note ?? d.next,
    };
  });
  const v6Tasks: TaskQueueItem[] = [
    { id: "V6-1", priority: "P0", dependencies: [], hypothesis: "Comprehensive cost ledger separates list price, real Go allowance and modeled $100 scenario while retaining failed-run costs.", acceptance: "costLedger unit tests pass; Effective Cost Per Verified Success reported; failed costs kept; gates cannot PASS on proxy", status: "PASS", cost: "local deterministic; $0 API", evidence: ["tests/v6.test.ts cost ledger", "mr ledger"], next: "re-run on real isolated workload when quota allows" },
    { id: "V6-2", priority: "P0", dependencies: ["V5"], hypothesis: "Bayesian-smoothed combo search detects synergy/conflict and recommends only quality-safe Pareto combos with n>=minN.", acceptance: "unit factorial test: synergy >5%, conflict <-5%, unverified ignored, cheap low-quality combo not recommended; CLI search works", status: "PASS", cost: "local deterministic; $0 API", evidence: ["tests/v6.test.ts optimization search", "src/core/optimizationSearch.ts"], next: "collect verified combined outcomes in isolated lab" },
    { id: "V6-3", priority: "P1", dependencies: [], hypothesis: "Conservative zero-LLM detector + local deterministic operations safely handle explicit deterministic subtasks without LLM calls.", acceptance: "unit tests classify/execute hash, JSON validate/format, text stats, test-output parse, file inventory, dependency hash, diff summary; ambiguous/destructive rejected", status: "PASS", cost: "local CPU only; $0 API", evidence: ["tests/v6.test.ts zero-LLM", "src/core/zeroLlm.ts"], next: "wire explicit deterministic tool path in plugin with user-safe confirmation only" },
    { id: "V6-4", priority: "P1", dependencies: ["V6-1"], hypothesis: "Persistent state/evidence/cost/gate registries make progress auditable without fabricating PASS.", acceptance: "state/*.json generated from DB/evidence; release gate NOT_MEASURED until real allowance+quality", status: "PASS", cost: "local deterministic; $0 API", evidence: ["state/MASTER_GOAL.json", "state/RELEASE_GATE.json"], next: "update after every benchmark/experiment" },
    { id: "V6-5", priority: "P0", dependencies: ["V5", "V6-4"], hypothesis: "Unified A-K benchmark on same tasks (clean OpenCode, Tokonom, Model Router, static/adaptive combined, ablations) proves combined savings and quality non-regression.", acceptance: "E-K measured on same deterministic task set; quality >= baseline; effective cost <=10% baseline", status: "PASS", cost: "real V7 calls (holdout + validation + free-model campaigns); $0 extra spend", evidence: ["research/V7_HOLDOUT_EVIDENCE.md", "research/raw/v7_holdout1.json", "research/raw/v7_fresh_holdout.json"], next: "superseded by V7-4: A-K 6/7 parity, K $0 list price; n=7+3, shared security ambiguity; real allowance gate NOT_MEASURED" },
    { id: "V6-6", priority: "P2", dependencies: ["V6-5"], hypothesis: "Local hardware/model inference or additional free endpoints can displace paid calls for classification/extraction/retrieval.", acceptance: "hardware probe + local benchmark + energy/cost; only adopt if verified quality and lower effective cost", status: "PASS", cost: "local hardware + 1.1 GB temp download; $0 API; temp files removed", evidence: ["research/V7_RESEARCH_EXTENSION.md", "research/raw/v7_local_task_probe.json"], next: "measured: Qwen2.5-Coder-1.5B Q4_K_M 25-37 t/s Vulkan but 0/4 hidden-verifier tasks → REJECTED; embeddings/rerankers optional research" },
    { id: "V6-7", priority: "P1", dependencies: [], hypothesis: "Incremental repository/context/cache layer lowers repeated context cost without quality loss.", acceptance: "deterministic incremental hash/index tests; cache invalidation tests; measured token/quality delta in unified lab", status: "PASS", cost: "local deterministic tests + real V7 ablation calls", evidence: ["research/V7_HOLDOUT_EVIDENCE.md", "tests/context.test.ts"], next: "measured: Tokonom/Chisle no incremental benefit on suite-v2; cache ablation confounded; context/cache prototype stays off by default" },
    { id: "V6-8", priority: "P0", dependencies: ["V6-5", "V6-6"], hypothesis: "90% saving ($100 → ≤$10) with equal/higher verified quality is achievable.", acceptance: "real allowance (not proxy) and quality non-regression on independent holdout; security/cache/integrity gates PASS", status: "NOT_MEASURED", cost: "not yet measured", evidence: ["state/COST_LEDGER.json", "state/RELEASE_GATE.json"], next: "do not claim until V6-5/V6-6 produce evidence" },
  ];
  const v8Defs: Array<{ id: string; priority: TaskQueueItem["priority"]; deps: string[]; hypothesis: string; acceptance: string; cost: string; evidence: string[]; next: string }> = [
    { id: "V8-1", priority: "P0", deps: [], hypothesis: "A staged independent benchmark expands far beyond V7's 7+3 tasks with non-easy difficulty distribution and predeclared spec validity.", acceptance: "150 converted Tokonom tasks (50 holdout: 22 hard/27 medium/1 easy, 13 categories, 1/9 two-turn); 100 validation; 50/50 holdout fail unchanged fixtures via predeclared validity rule; 20/50 progression", cost: "local conversion; $0 API", evidence: ["bench/v8-tokonom/manifest.json", "research/raw/v8_initial_verification_holdout.json"], next: "expand to 100+ via validation pool and new tasks for later stages" },
    { id: "V8-2", priority: "P0", deps: ["V8-1"], hypothesis: "Free-first unified routing retains quality parity vs paid baselines on a 50-task independent holdout.", acceptance: "V8-50 holdout A/B/K/G real calls; solved/cost per solved/tokens by category and difficulty", cost: "real calls; paid baseline A/B capped", evidence: ["research/raw/v8_holdout50.json"], next: "evaluate per-category specialization and failure taxonomy" },
    { id: "V8-3", priority: "P1", deps: ["V8-2"], hypothesis: "Free models have measurable category/difficulty/variant specialization and must not be treated as one pool.", acceptance: "mr expertise learning-safe matrix with Wilson intervals, incidents, latency, $/success; free-model comparison campaign", cost: "$0 list price free calls", evidence: ["src/core/expertise.ts", "tests/v8.test.ts", "research/raw/v8_expertise_after.json"], next: "learn task-level free-model preference from verified evidence" },
    { id: "V8-4", priority: "P0", deps: ["V8-2"], hypothesis: "Free-first cascade with quality gates and paid-only fallback preserves economics when free models are unavailable.", acceptance: "mr cascade plan tiers 0-5 + paid-only router campaign (allowFreeModels=false) measured vs A/B baselines; no free candidates in paid-only plan", cost: "real paid calls (small cap)", evidence: ["src/core/cascade.ts", "research/raw/v8_paidonly.json"], next: "tune escalation thresholds with paid-only expected cost" },
    { id: "V8-5", priority: "P1", deps: ["V8-2"], hypothesis: "Minimal-sufficient reasoning levels reduce tokens without quality loss; dynamic reasoning OFF may be superior for some tasks.", acceptance: "mr reasoning-policy learning-safe; V8-50 K vs G (dynamicReasoning on/off) and variant evidence", cost: "real calls; free tiers $0", evidence: ["src/core/reasoningPolicy.ts", "research/raw/v8_holdout50.json"], next: "validate recommended minimal level on larger n before default change" },
    { id: "V8-6", priority: "P1", deps: ["V8-1"], hypothesis: "Tokonom/output-compression mechanisms must trigger on heavy tool-output tasks to earn default enablement.", acceptance: "heavy-task 6×5-arm real campaign with Chisle/skills/governor telemetry and tokens; offline verifier-gated compression prototype with anchor gate tests", cost: "free real calls + local CPU", evidence: ["research/raw/v8_heavy.json", "research/raw/v8_compression_bench.json", "tests/v8-compression.test.ts"], next: "adopt only if measured net quality/cost win" },
    { id: "V8-7", priority: "P2", deps: [], hypothesis: "Local auxiliary models/embeddings add value when measured on retrieval/classification even if local coding model fails.", acceptance: "dxdiag dedicated VRAM verified; local nomic embedding retrieval vs lexical; local code model 0/4; adopt only measured wins", cost: "local CPU/GPU + temp models (removed)", evidence: ["research/V8_RESEARCH_AND_LOCAL.md", "research/raw/v8_local_embed_bench.json"], next: "prototype opt-in hybrid BM25+local-embeddings context selection in lab" },
    { id: "V8-8", priority: "P0", deps: ["V8-2", "V8-4"], hypothesis: "Near-zero marginal API cost with quality parity and resilient paid-only fallback approaches the 100→≤10 (stretch ≤5) goal.", acceptance: "holdout quality parity + measured real cost; paid-only resilience; 30/50/70/80/90/95 gates evaluated; real allowance gate NOT_MEASURED stays explicit", cost: "real calls + meter windows", evidence: ["research/V8_BENCHMARK_EVIDENCE.md"], next: "do not claim release gate until real allowance, larger-n and resilience evidence complete" },
  ];
  const v8Tasks: TaskQueueItem[] = v8Defs.map((d) => {
    const ov = v8.tasks?.[d.id];
    return { id: d.id, priority: d.priority, dependencies: d.deps, hypothesis: d.hypothesis, acceptance: d.acceptance, status: ov?.status ?? "IN_PROGRESS", cost: d.cost, evidence: ov?.evidence ?? d.evidence, next: ov?.note ?? d.next };
  });
  const v9Defs: Array<{ id: string; priority: TaskQueueItem["priority"]; deps: string[]; hypothesis: string; acceptance: string; cost: string; evidence: string[]; next: string }> = [
    { id: "V9-1", priority: "P0", deps: [], hypothesis: "All 794 V7/V8 lab runs can be analyzed by task/model/variant/category/difficulty/cost/failure/optimal combo without re-running skipped baselines.", acceptance: "scripts/v9-analyze.ts produces research/raw/v9_analysis.json + research/V9_ANALYSIS.md; 794 rows reconciled ($0.465778, 619 solved, 516 free/278 paid)", cost: "local SQLite analysis; $0 API", evidence: ["scripts/v9-analyze.ts", "research/raw/v9_analysis.json", "research/V9_ANALYSIS.md"], next: "reuse evidence for V10 design; V8-50 stays development data" },
    { id: "V9-2", priority: "P0", deps: ["V9-1"], hypothesis: "A new unused independent holdout of >=50 and >=20 hard tasks with explicit specs + hidden verifiers can be built and expanded toward 100/250/500/1000+.", acceptance: "56 holdout (39 hard, 14 families) all initial-fail + reference-pass; stage catalog 100/250/500/1000 procedural tasks validity-swept; predeclared rules frozen", cost: "local fixture generation; $0 API", evidence: ["bench/v9/manifest.json", "research/raw/v9_holdout_initial_verification.json", "bench/v9/stage/manifest.json", "research/raw/v9_stage_validation.json"], next: "use holdout once per predeclared arm; procedural stage pool for future independent sets" },
    { id: "V9-3", priority: "P0", deps: ["V9-1"], hypothesis: "Lightweight learning-based failure prediction, expected-success-cost selection and provider-aware circuit breakers beat blind free-first retries on cost/availability.", acceptance: "failurePredictor (logistic calibration + Bayesian smoothing + risks + expected retry/total cost), circuitBreaker (go_active/rate-limit half-open probes/backoff), CLI mr predict/mr circuit, unit tests; real probe trips opencode/deepseek-free and keeps SubQ accessible", cost: "local training + tiny free probes; $0 paid", evidence: ["src/core/failurePredictor.ts", "src/core/circuitBreaker.ts", "tests/v9.test.ts"], next: "validate calibrated predictions on future real holdout rows" },
    { id: "V9-4", priority: "P0", deps: ["V9-3"], hypothesis: "Free deterministic/quality repairs + verifier-gated surgical paid patch reduce escalation cost vs full re-solve while preserving quality.", acceptance: "recoveryChain planner + surgical vs full comparison tests; real V9 holdout arms F/S/M/A/P measure phase costs and surgical incremental cost", cost: "real model calls (free + capped paid); metered in ledger", evidence: ["src/core/recoveryChain.ts", "tests/v9.test.ts", "research/raw/v9_holdout56.json"], next: "evaluate paired gates vs DeepSeek-only baseline" },
    { id: "V9-5", priority: "P0", deps: ["V9-2", "V9-4"], hypothesis: "Free-first + surgical paid escalation reaches same/higher verified quality as DeepSeek-only baseline at >=90% lower list-price cost on the new independent holdout.", acceptance: "paired non-inferiority gate (5pp margin), list-price savings gate, failed/retry costs included; real Go allowance gate remains NOT_MEASURED unless isolated", cost: "real calls; list-price proxy + meter snapshots", evidence: ["research/raw/v9_holdout56.json", "research/raw/v9_holdout56.gates.json"], next: "report honest PASS/FAIL per gate; never substitute proxy for real allowance" },
    { id: "V9-6", priority: "P1", deps: ["V9-2"], hypothesis: "Paid-only build-agent path works without Tokonom/nx-build overlay and gives paid-only optimization baseline.", acceptance: "arm P (Muse medium build agent, no Tokonom overlay) and A (DeepSeek high build agent) measured on V9 holdout; no free models served", cost: "real paid calls; capped", evidence: ["research/raw/v9_holdout56.json", "bench/v9/arms-v9-holdout.json"], next: "use as paid-only comparison in V10" },
    { id: "V9-7", priority: "P1", deps: [], hypothesis: "Opt-in hybrid retrieval (BM25 + local embeddings + symbols/deps/path/diff/freshness + incremental cache) outperforms lexical-only retrieval at low local cost.", acceptance: "v9-retrieval-bench real local nomic run improves R@1/R@3/MRR; incremental cache re-embeds 0 unchanged chunks; unit tests; flag default OFF", cost: "local CPU/Vulkan + 146MB nomic model; $0 API", evidence: ["src/core/hybridRetrieval.ts", "scripts/v9-retrieval-bench.ts", "research/raw/v9_retrieval_bench.json"], next: "keep opt-in until measured on real multi-file agent tasks" },
    { id: "V9-8", priority: "P2", deps: ["V9-7"], hypothesis: "Local 3B/4B/7B code models on the 8GB RX 570 may or may not beat the rejected 1.5B; adoption requires verified task success.", acceptance: "1.5B rejection retained; 3B/4B/7B feasibility + available real local probes recorded; no adoption without hidden-verifier quality", cost: "local GPU/CPU + temp GGUF downloads; $0 API", evidence: ["research/V9_RESEARCH.md", "research/raw/v9_local_3b_probe.json"], next: "only adopt local coding models if they solve verified tasks and fit VRAM" },
    { id: "V9-9", priority: "P1", deps: [], hypothesis: "Verifier-gated tool-output compression with a reversible content-addressable store preserves verified quality while lowering input cost.", acceptance: "compressionStore + CAS round-trip + verifier rejection revert + safe-mode tests; synthetic benchmark; real heavy paid tasks still NOT_MEASURED unless run", cost: "local prototype; $0 API", evidence: ["src/core/compressionStore.ts", "tests/v9-retrieval.test.ts"], next: "run compressed vs uncompressed on real heavy paid tasks before default enablement" },
    { id: "V9-10", priority: "P2", deps: [], hypothesis: "Cache intelligence (TTL/stickiness/prefix reuse/switch tradeoff) reduces modeled list-price input cost for long/multi-turn/switch scenarios.", acceptance: "planCacheIntelligence + cacheAwareSwitchDecision tests; savings model for long/multi-turn/prefix/switch; real cache-hit measurement separate", cost: "local model; $0 API", evidence: ["src/core/cacheIntelligence.ts", "tests/v9-retrieval.test.ts"], next: "collect real provider cache hit data in long sessions" },
    { id: "V9-11", priority: "P0", deps: [], hypothesis: "Recursive free-agent swarm with dynamic delegation, DAG scheduler, messaging, blackboard, independent verification/repair, capability security and workspace merge works with no artificial free-agent limits.", acceptance: "unit tests for delegation/lineage/blackboard/verification/repair/escalation denial/paid gating/budget/dedup/loop/explosion/cancel/deep recursion; messaging protocol; scheduler critical path/work stealing/adaptive concurrency/early termination; non-git patch merge", cost: "local deterministic engine + simulated calls; $0 API", evidence: ["src/core/swarm/swarm.ts", "src/core/swarm/scheduler.ts", "src/core/swarm/workspace.ts", "tests/v9-swarm.test.ts"], next: "pilot real multi-agent API calls in V10 with cap" },
    { id: "V9-12", priority: "P0", deps: ["V9-11"], hypothesis: "Hierarchical recursive multi-master organizations (dynamic promotion/demotion, federated policy, distributed planning, verification/security/repair/integration swarms, adversarial review, succession, dedup, context minimization, org learning, cost/restructuring) pass all MM-A..O scenarios.", acceptance: "src/core/swarm/masters.ts + observability; tests; MM-A..MM-O 15/15 PASS; security audit clean where expected", cost: "local deterministic engine; $0 API", evidence: ["src/core/swarm/masters.ts", "tests/v9-masters.test.ts", "research/raw/v9_swarm_bench.json"], next: "pilot real hierarchical org on one task in V10" },
    { id: "V9-13", priority: "P1", deps: ["V9-11", "V9-12"], hypothesis: "Architecture matrix MA-A..N, multi-master matrix MM-A..O, concurrency 1..64 scaling and 1000+ logical-agent stress are measurable with logical count separate from actual concurrency.", acceptance: "bench results written; MA-A..N simulated + engine; MM 15/15 PASS; scaling rows 1/2/4/8/16/32/64; RecursiveSwarm stress >=1000 logical agents success; evidence labeled simulated not real calls", cost: "local CPU (timers/engine); $0 API", evidence: ["src/core/swarm/bench.ts", "scripts/v9-swarm-bench.ts", "research/raw/v9_swarm_bench.json"], next: "treat speed targets as labels, not guarantees" },
    { id: "V9-14", priority: "P0", deps: ["V9-5", "V9-13"], hypothesis: "Feature flags default OFF with rollback, paired statistical gates, version/price/availability re-evaluation, source review, mr agents observability and honest 30-gate acceptance status.", acceptance: "flags/gates/reevaluation/sourceReview tests + CLI; WP70 30 gates recorded PASS/FAIL/BLOCKED/NOT_MEASURED; real allowance gate not fabricated; production activation requires explicit approval; install/reload/config-hash/locks verified", cost: "local tests + final install check; $0 API", evidence: ["src/core/featureFlags.ts", "src/core/statGates.ts", "src/core/reevaluation.ts", "src/core/sourceReview.ts", "src/core/swarm/observability.ts", "research/V9_ACCEPTANCE_GATES.json"], next: "V10: real-allowance gate isolation, real multi-agent pilot, compressed heavy paid benchmark" },
  ];
  const v9Tasks: TaskQueueItem[] = v9Defs.map((d) => {
    const ov = v9.tasks?.[d.id];
    return { id: d.id, priority: d.priority, dependencies: d.deps, hypothesis: d.hypothesis, acceptance: d.acceptance, status: ov?.status ?? "IN_PROGRESS", cost: d.cost, evidence: ov?.evidence ?? d.evidence, next: ov?.note ?? d.next };
  });
  const taskQueue: TaskQueueItem[] = [...v9Tasks, ...v8Tasks, ...v7Tasks, ...v6Tasks];

  const registryJson = (p: string) => (existsSync(p) ? "present" : "missing");
  const evidenceFiles = ["research/V3_V4_ADAPTIVE_ROUTER.md", "research/V5_TOKONOM_INTEGRATION.md", "research/EVIDENCE_REGISTRY.md", "research/benchmark_results.md", "research/LIVE_VERIFICATION.md", "research/raw/unified_lab.txt", "research/raw/tokonom_status.txt", ...(v7.evidenceFiles ?? []), ...(v8.evidenceFiles ?? []), ...(v9.evidenceFiles ?? [])];
  const cfg = join(opencodeConfigDir(), "opencode.jsonc");
  let cfgHash = "not_found";
  try { if (existsSync(cfg)) cfgHash = createHash("sha256").update(readFileSync(cfg)).digest("hex"); } catch {}
  const tests = {
    ...(testsInput.total !== undefined ? { total: testsInput.total } : {}),
    ...(testsInput.pass !== undefined ? { pass: testsInput.pass } : {}),
    ...(testsInput.fail !== undefined ? { fail: testsInput.fail } : {}),
    typecheck: testsInput.typecheck ?? "NOT_RECORDED_IN_THIS_SNAPSHOT (run npx tsc --noEmit separately)",
  };
  return {
    generatedAt: new Date().toISOString(),
    MASTER_GOAL: {
      statement: "Standard OpenCode workload costing $100 must complete with same or higher verified quality at maximum $10 total cost (>=90% saving); target levels 30/50/70/80/90/95 are gates, not achieved claims.",
      primaryMetric: "Effective Cost Per Verified Successful Task = total real cost / verified successful tasks",
      baselineUsd: 100, targetMaxUsd: 10, targetSavingPct: 90, speedWeightPct: 0, extraSpendAllowedUsd: 0,
      status: "NOT_MEASURED", notes: "Proxy/modeled values must remain separate from real Go allowance; failed/operational tasks are not dropped.",
    },
    ROADMAP: {
      phases: [
        { phase: "V1", status: "PASS (historical v1 benchmarks/replay)" },
        { phase: "V3/V4", status: "PASS implementation+unit/live smoke; quality/saving targets NOT_MEASURED" },
        { phase: "V5", status: "PASS isolated controller/ledger/read-only Tokonom bridge; production config unchanged; combined E-K NOT_MEASURED" },
        { phase: "V6", status: "PASS (measurements completed in V7): ledger, combo search, zero-LLM, context/cache prototype, state registries implemented/tested; V6-5/6/7 resolved by real calls and local model probe; V6-8 real allowance gate NOT_MEASURED" },
        { phase: "V7", status: v7.phase ?? "IN_PROGRESS: isolated Tokonom copy + real-call A–K validation/holdout campaign + failure/recovery + local-model probe" },
        { phase: "V8", status: v8.phase ?? "IN_PROGRESS: 150-task expanded catalog, 50-task holdout A/B/K/G, paid-only cascade, dynamic reasoning variants, Tokonom heavy mechanisms, local aux embeddings" },
        { phase: "V8/V∞", status: "CONTINUOUS: stage toward 100/250/500+ tasks; adopt only verified quality+cost; real gate NOT_MEASURED until proven" },
      ],
      rule: "A mechanism is enabled by default only if verified benefit and quality/security gates pass; otherwise observe/off/opt-in.",
    },
    TASK_QUEUE: taskQueue,
    BLOCKERS: blockers,
    RESEARCH_REGISTRY: [
      { id: "RES-TOKONOM", source: "Tokonom FINAL_REPORT/KNOWN_LIMITATIONS/RESEARCH/BENCHMARK/ARCHITECTURE/STATE + research/*", type: "local repository evidence", status: "reviewed", finding: "surrogate DeepSeek only, target free model 0 records, contaminated files excluded, several optimizations gate FAIL or opt-in" },
      { id: "RES-MR", source: "Model Router research/, benchmark_results, CROSS_PROVIDER_RESEARCH, V3-V5 logs", type: "local repository evidence", status: "reviewed", finding: "adaptive modes/effort/recovery/continuity implemented; fresh suite-v2 holdout subset paid 6/7 vs free SubQ 4/7; Muse and final combined not measured" },
      { id: "RES-ZERO-LLM", source: "local deterministic operations (hash/json/test-parse/inventory/diff) in src/core/zeroLlm.ts", type: "implementation hypothesis", status: "unit-tested", finding: "safe explicit deterministic subtasks handled with 0 model calls; ambiguous/destructive rejected; not yet live-deducted from benchmark workload" },
      { id: "RES-COMBO", source: "Bayesian-smoothed factorial observations in src/core/optimizationSearch.ts", type: "statistical validation", status: "unit-tested", finding: "synergy/conflict/Pareto/quality gate works on synthetic factorial data; needs verified combined outcomes" },
      { id: "RES-EXTERNAL", source: "prior Tokonom research reviews (Syntavra, ChatGPT stack, DCP/CBM/Superpowers/context-mode/RTK) and existing evidence registry", type: "prior evidence synthesis (not re-benchmarked)", status: "reviewed", finding: "do not revive rejected tools without new version/evidence; lazy skill/tool/MCP policies stay evidence-gated" },
    ],
    EVIDENCE_REGISTRY: evidenceFiles.map((f) => ({ path: f, state: registryJson(f), role: f.includes("V5") ? "Tokonom integration log" : f.includes("V3") ? "V3/V4 adaptive router" : f.includes("unified") ? "unified lab raw output (E-K NOT MEASURED)" : "supporting evidence log" })),
    EXPERIMENT_REGISTRY: [
      { id: "EXP-MR-HOLDOUT", source: "Model Router suite-v2 holdout subset", status: "MEASURED_PARTIAL", design: "paid DeepSeek 6/7; free SubQ 4/7 (2 operational); Nemotron 2 clean; no tuning on holdout", cost: ledger.benchmark.listPriceTotalUsd, caveat: "different tasks from Tokonom; Muse/final router not measured" },
      { id: "EXP-TOKONOM-VALID", source: "Tokonom valid config JSONL files parsed by unified lab", status: "MEASURED_SURROGATE", design: "A/C_chisle 120 tasks; B/C/E/R 4 heavy tasks x3; B/L_lite 12 tasks x2", cost: "surrogate DeepSeek, target free model 0 records", caveat: "not transferable to target models; contaminated invalid-JSONC arms excluded" },
      { id: "EXP-V6-UNIT", source: "tests/v6.test.ts", status: "PASS_UNIT", design: "cost ledger invariants, synthetic factorial combo search, zero-LLM operations", cost: "$0", caveat: "unit/synthetic only; not production workload proof" },
      { id: "EXP-UNIFIED-AK", source: "state/OPTIMIZATION_MATRIX.json / mr bench unified-lab", status: "NOT_MEASURED", design: "E-K combined arms on same deterministic task set pending", cost: "not spent", caveat: "requires isolated lab + approval; do not claim combined savings" },
    ],
    COST_LEDGER: ledger,
    MODEL_CAPABILITY_MATRIX: matrix,
    OPTIMIZATION_MATRIX: {
      unifiedLab: unified ? { tokonomPresent: unified.tokonomPresent, arms: unified.tokonomEvidence.arms, strategies: unified.strategies, ablations: unified.ablations } : null,
      controller: { summary: store.optimizationSummary(), comparisons: store.optimizationSummary().combos },
      tokonomPolicyDecisions: [
        { mechanism: "chisle", decision: "ADAPT conditional heavy/repeated tool outputs, guard on, default off otherwise", evidence: "valid heavy isolation E vs B estimated +21.10%, gross +4.90% (surrogate); broad 120-task gross -8.33% worse" },
        { mechanism: "nx-lite", decision: "ADAPT restricted easy/self-contained non-risky tasks", evidence: "nxlite estimated +28.35%, gross +24.07%, pass 18/24 vs 19/24; planning/test-authoring/hard regressions" },
        { mechanism: "repo-map", decision: "ADOPT targeted lexical/outline only; never block full source", evidence: "R42 JS/TS, R48 Rust gate PASS; Python AST" },
        { mechanism: "compactionMask", decision: "OPTIONAL opt-in default off; enable only after >=3 verified local mask outcomes", evidence: "R40 synthetic 12/12, n=3 transcripts, +31.85%" },
        { mechanism: "adaptiveSkillRouter", decision: "REJECT/keep off; lazy skill loading only with verified net-benefit evidence", evidence: "R27/R45/R46 gate FAIL; P2-S3 ceiling; skills registry 351 with license/risk filters" },
        { mechanism: "toolSchemaDiet/contextMode/DCP/CBM/Superpowers/RTK", decision: "REJECT from defaults / optional only", evidence: "Tokonom gate FAIL/drop/reviews; no new local evidence" },
        { mechanism: "CodeModeV3", decision: "OPTIONAL candidate only for large MCP/tool-heavy catalogs", evidence: "R32 candidate; standard catalog off" },
      ],
    },
    REGRESSION_REGISTRY: {
      lastTestRun: tests, testCommand: "node --import tsx --test tests/*.test.ts", typecheckCommand: "npx tsc --noEmit", testsRecordedExternally: "state snapshot takes CLI flags; it does not run tests itself",
      preservedInvariants: ["opencode.jsonc hash unchanged", "active user session lock preserved", "no paid calls/no balance/extra-usage toggles", "Tokonom project read-only", "folder/toxic benchmark files excluded", "failed/operational runs not dropped from cost ledger"],
      pluginReload: "official POST /api/location/reload 204; mr doctor OK (last verification)",
    },
    SECURITY_REVIEW: {
      privacyDefault: "private", trainOnDataModels: "blocked (allowTrainOnDataModels=false)", secretsInRegistry: "no raw prompts/keys; only paths, hashes, metrics; prompt text not persisted",
      paidUpgradeMechanism: "none; plugin never enables Use Balance/Extra Usage/DeepSeek Pro", humanApprovalRequired: ["production Tokonom config change", "any paid benchmark/spend", "enabling tokonomControllerMode=enforce", "installing local models/downloads"],
      openReviewItems: ["live hook ordering with active Tokonom plugin not changed/activated", "compaction mask / skills need real-session verification before defaults"],
    },
    CHECKPOINT: {
      generatedAt: new Date().toISOString(), activeProject: "model-router", tokonomProjectReadOnly: opts.tokonomDir ?? null,
      globalConfigHash: cfgHash, expectedGlobalConfigHash: "d0e4321dda9b6c702eb3b2925c126994c8dd1893449226ea8fe3daec9cffa00f", configUnchanged: cfgHash === "d0e4321dda9b6c702eb3b2925c126994c8dd1893449226ea8fe3daec9cffa00f" || cfgHash === "not_found",
      resume: "read state/MASTER_GOAL.json, TASK_QUEUE.json, BLOCKERS.json, RELEASE_GATE.json; run npm test; continue V6-5 (isolated unified A-K lab) only within user approval/quota; keep Tokonom read-only until approved",
      lastVerifiedTests: tests, ledgerStatus: ledger.scenario.status, releaseGate: ledger.releaseGate.status,
    },
    NEXT_ACTIONS: v8.nextActions?.length ? v8.nextActions : v7.nextActions?.length ? v7.nextActions : [
      { id: "NA-1", priority: "P0", action: "Obtain/confirm isolated Tokonom copy and approval; run A-K same-task pilot (free/local or capped paid) with quality gate", blocker: "BLK-T0/BLK-APPROVAL" },
      { id: "NA-2", priority: "P0", action: "Isolate real Go allowance measurement on a clean batch/window without reset and separate from active session", blocker: "BLK-QUOTA/BLK-REAL" },
      { id: "NA-3", priority: "P1", action: "Benchmark Muse Ember, dynamic reasoning, final router on complete fresh holdout vs DeepSeek-only", blocker: "BLK-QUALITY" },
      { id: "NA-4", priority: "P1", action: "Implement incremental repo/context/cache index prototype with invalidation tests, then measure token/quality delta", blocker: "none (local dev)" },
      { id: "NA-5", priority: "P2", action: "Probe local hardware/runtimes and evaluate local classifier/retrieval only if measured lower effective cost", blocker: "none (probe first)" },
      { id: "NA-6", priority: "P1", action: "Feed verified combined outcomes into optimizationSearch and controller; promote only quality-safe Pareto combos", blocker: "depends on NA-1" },
    ],
    RELEASE_GATE: {
      goal: "100 USD baseline -> <=10 USD with same/higher verified quality (>=90% saving), $0 extra spend, weight 0 speed",
      gate30: "NOT_MEASURED", gate50: "NOT_MEASURED", gate70: "NOT_MEASURED", gate80: "NOT_MEASURED", gate90: "NOT_MEASURED", gate95: "NOT_MEASURED",
      realAllowanceGate: ledger.realAllowance.status, qualityGate: ledger.scenario.qualityGate, securityGate: "PASS for unchanged config/privacy/read-only isolation; live combined security review pending",
      overall: ledger.releaseGate.status, blockers: ledger.releaseGate.blockers,
      proxySavingPct: ledger.scenario.proxySavingPct, modeledProxyCostFrom100Usd: ledger.scenario.modeledProxyCostFrom100Usd,
    },
  };
}

export function stateFileNames(): string[] {
  return ["MASTER_GOAL", "ROADMAP", "TASK_QUEUE", "BLOCKERS", "RESEARCH_REGISTRY", "EVIDENCE_REGISTRY", "EXPERIMENT_REGISTRY", "COST_LEDGER", "MODEL_CAPABILITY_MATRIX", "OPTIMIZATION_MATRIX", "REGRESSION_REGISTRY", "SECURITY_REVIEW", "CHECKPOINT", "NEXT_ACTIONS", "RELEASE_GATE"];
}

export function writeStateFiles(dir: string, snapshot: StateSnapshot): { dir: string; files: string[] } {
  mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  for (const name of stateFileNames()) {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify((snapshot as any)[name], null, 2) + "\n", "utf8");
    files.push(path);
  }
  writeFileSync(join(dir, "SNAPSHOT.json"), JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  files.push(join(dir, "SNAPSHOT.json"));
  return { dir, files };
}
