import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterStore } from "../core/store.ts";
import { loadTokonomSnapshot } from "../core/tokonomController.ts";
import { round } from "../core/util.ts";

export interface TokonomArmSummary {
  file: string;
  profile: string;
  records: number;
  tasks: number;
  passRecords: number;
  passRate: number;
  avgEstimatedTokens: number;
  avgGrossTokens: number;
  avgCacheReadRatio: number;
  surrogateModel: string;
  targetRecords: number;
  errors: number;
}

function grossTokens(r: any): number {
  const t = r?.metrics?.session?.tokens ?? {};
  return Number(t.input ?? 0) + Number(t.output ?? 0) + Number(t.cache?.read ?? 0) + Number(t.cache?.write ?? 0);
}

export function summarizeTokonomJsonl(file: string, rootDir: string): TokonomArmSummary[] {
  const path = join(rootDir, file);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l.trim());
  const by = new Map<string, { recs: number; pass: number; est: number; gross: number; cacheRatio: number; tasks: Set<string>; models: Map<string, number>; target: number; errors: number }>();
  for (const line of lines) {
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    const profile = String(r.profile ?? "unknown");
    const cur = by.get(profile) ?? { recs: 0, pass: 0, est: 0, gross: 0, cacheRatio: 0, tasks: new Set<string>(), models: new Map<string, number>(), target: 0, errors: 0 };
    cur.recs += 1;
    if (r.task_id) cur.tasks.add(String(r.task_id));
    const passed = r.checks?.passed === true || r.status === "passed" || (r.status === "ok" && r.checks?.passed === true);
    if (passed) cur.pass += 1;
    if (r.status && r.status !== "ok" && r.status !== "passed" && r.status !== "failed") cur.errors += 1;
    if (r.error) cur.errors += 1;
    cur.est += Number(r.metrics?.usage?.estimatedTotal ?? 0);
    cur.gross += grossTokens(r);
    const sess = r.metrics?.session?.tokens ?? {};
    const prompt = Number(sess.input ?? 0) + Number(sess.cache?.read ?? 0) + Number(sess.cache?.write ?? 0);
    cur.cacheRatio += prompt > 0 ? Number(sess.cache?.read ?? 0) / prompt : 0;
    const sessionModel = r.metrics?.session?.model ? `${r.metrics.session.model.providerID}/${r.metrics.session.model.id}` : "unknown";
    const model = String(r.model_requested ?? sessionModel);
    cur.models.set(model, (cur.models.get(model) ?? 0) + 1);
    if (!/free/i.test(model)) cur.target += 0;
    by.set(profile, cur);
  }
  return Array.from(by.entries()).map(([profile, x]) => {
    const topModel = Array.from(x.models.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
    return {
      file, profile, records: x.recs, tasks: x.tasks.size, passRecords: x.pass,
      passRate: x.recs ? round(x.pass / x.recs, 4) : 0,
      avgEstimatedTokens: x.recs ? Math.round(x.est / x.recs) : 0,
      avgGrossTokens: x.recs ? Math.round(x.gross / x.recs) : 0,
      avgCacheReadRatio: x.recs ? round(x.cacheRatio / x.recs, 4) : 0,
      surrogateModel: topModel,
      targetRecords: x.target, errors: x.errors,
    };
  });
}

export interface UnifiedStrategyRow {
  id: string;
  strategy: string;
  status: "measured" | "partially_measured" | "not_measured";
  sources: string[];
  quality: string | null;
  tokens: string | null;
  allowance: string | null;
  caveats: string[];
}

export interface UnifiedLabReport {
  tokonomDir: string;
  tokonomPresent: boolean;
  tokonomEvidence: {
    validFiles: string[];
    excludedContaminated: string[];
    surrogateModel: string;
    targetRecords: number;
    arms: TokonomArmSummary[];
    blockers: Array<{ id?: string; task?: string; reason?: string }>;
    registry: { skills: number; tools: number; profiles: number };
  };
  modelRouterEvidence: {
    note: string;
    holdoutPaid?: { runs: number; passed: number; cleanFailed: number; operational: number; listPriceUsd: number };
    holdoutFree?: { runs: number; passed: number; operational: number; listPriceUsd: number };
    benchmarkTotal?: { runs: number; verifiedSuccesses: number; listPriceEstUsd: number };
    optimizationOutcomes?: { decisions: number; outcomes: number; verifiedOutcomes: number };
  };
  strategies: UnifiedStrategyRow[];
  ablations: Array<{ mechanism: string; status: string; evidence: string }>;
  notes: string[];
}

export function runUnifiedLab(opts: { tokonomDir: string; store?: RouterStore }): UnifiedLabReport {
  const snap = loadTokonomSnapshot(opts.tokonomDir);
  const arms: TokonomArmSummary[] = [
    ...summarizeTokonomJsonl("benchmark/results/champion-fullset.jsonl", opts.tokonomDir),
    ...summarizeTokonomJsonl("benchmark/results/isolation-valid-3x.jsonl", opts.tokonomDir),
    ...summarizeTokonomJsonl("benchmark/results/nxlite.jsonl", opts.tokonomDir),
  ];
  const notes: string[] = [
    "All Tokonom model-calling evidence below is SURROGATE opencode-go/deepseek-v4.1-flash (v2.6.0); target free model has 0 records. Not evidence about Muse Ember, SubQ or target models.",
    "Contaminated invalid-JSONC arms (full-set r1-r3 D/E/F/C_chisle/R, heavy-isolation-3x) are excluded by filename; only valid-config files are parsed.",
    "Model Router evidence uses different tasks/task suites (v1/suite-v2); it is NOT directly comparable to Tokonom's task set. No cross-system benefit is claimed.",
    "Unified A-K arms E-K require the integrated Model Router + Tokonom lab on the same tasks; they are NOT MEASURED here. Controller unit tests/plans are not benchmark evidence.",
  ];
  const find = (file: string, profile: string) => arms.find((a) => a.file === file && a.profile === profile);
  const a = find("benchmark/results/champion-fullset.jsonl", "A");
  const c = find("benchmark/results/champion-fullset.jsonl", "C_chisle");
  const isoB = find("benchmark/results/isolation-valid-3x.jsonl", "B");
  const isoC = find("benchmark/results/isolation-valid-3x.jsonl", "C_chisle");
  const isoE = find("benchmark/results/isolation-valid-3x.jsonl", "E");
  const isoR = find("benchmark/results/isolation-valid-3x.jsonl", "R");
  const nlB = find("benchmark/results/nxlite.jsonl", "B");
  const nlL = find("benchmark/results/nxlite.jsonl", "L_lite");

  let modelRouterEvidence: UnifiedLabReport["modelRouterEvidence"] = {
    note: "Model Router evidence is on suite-v1/v2 tasks (different from Tokonom's 120-task set); no direct cross-suite comparison.",
  };
  if (opts.store) {
    const paid = opts.store.db.get<any>("SELECT COUNT(*) n, COALESCE(SUM(success),0) s, COALESCE(SUM(cost_usd),0) c FROM runs WHERE verified=1 AND run_group='v2-paid-holdout'");
    const free = opts.store.db.get<any>("SELECT COUNT(*) n, COALESCE(SUM(success),0) s, COALESCE(SUM(cost_usd),0) c FROM runs WHERE verified=1 AND run_group='v2-free-holdout'");
    const total = opts.store.db.get<any>("SELECT COUNT(*) n, COALESCE(SUM(success),0) s, COALESCE(SUM(cost_usd),0) c FROM runs WHERE verified=1 AND source='benchmark'");
    const opt = opts.store.optimizationSummary();
    if (Number(paid?.n ?? 0) > 0) {
      const fails = opts.store.db.all<any>("SELECT error_class FROM runs WHERE verified=1 AND run_group='v2-paid-holdout' AND success=0");
      const operational = fails.filter((r) => r.error_class === "timeout" || r.error_class === "agent_error").length;
      modelRouterEvidence.holdoutPaid = { runs: Number(paid.n), passed: Number(paid.s), cleanFailed: fails.length - operational, operational, listPriceUsd: round(Number(paid.c ?? 0), 6) };
    }
    if (Number(free?.n ?? 0) > 0) {
      const operational = Number(opts.store.db.get<any>("SELECT COUNT(*) n FROM runs WHERE verified=1 AND run_group='v2-free-holdout' AND error_class IN ('timeout','agent_error')")?.n ?? 0);
      modelRouterEvidence.holdoutFree = { runs: Number(free.n), passed: Number(free.s), operational, listPriceUsd: round(Number(free.c ?? 0), 6) };
    }
    if (Number(total?.n ?? 0) > 0) modelRouterEvidence.benchmarkTotal = { runs: Number(total.n), verifiedSuccesses: Number(total.s), listPriceEstUsd: round(Number(total.c ?? 0), 6) };
    modelRouterEvidence.optimizationOutcomes = { decisions: opt.decisions, outcomes: opt.outcomes, verifiedOutcomes: opt.verifiedOutcomes };
  }

  const strategies: UnifiedStrategyRow[] = [
    {
      id: "A", strategy: "clean OpenCode + DeepSeek (surrogate paid)", status: a ? "measured" : "not_measured",
      sources: a ? ["Tokonom champion-fullset.jsonl profile A (120 tasks, surrogate)"] : [],
      quality: a ? `${a.passRecords}/${a.records} = ${(a.passRate * 100).toFixed(1)}%` : null,
      tokens: a ? `estimated avg ${a.avgEstimatedTokens}, gross avg ${a.avgGrossTokens}` : null,
      allowance: "Tokonom catalog cost $0 for free target; surrogate Go usage not real allowance",
      caveats: ["SURROGATE DeepSeek paid, not target free; Tokonom task set; not Muse Ember"],
    },
    {
      id: "B", strategy: "clean OpenCode + Muse Ember", status: "not_measured", sources: [],
      quality: null, tokens: null, allowance: null,
      caveats: ["No Muse Ember benchmark evidence exists (Tokonom used DeepSeek surrogate; Model Router holdout paid used DeepSeek)."],
    },
    {
      id: "C", strategy: "existing Tokonom", status: (c || isoC || nlL) ? "measured" : "not_measured",
      sources: ["Tokonom champion-fullset.jsonl profile C_chisle (120 tasks, surrogate)", "isolation-valid-3x.jsonl profiles B/C_chisle/E/R (4 heavy tasks x3, surrogate)", "nxlite.jsonl profiles B/L_lite (12 tasks, surrogate)"],
      quality: c ? `C_chisle full-set ${c.passRecords}/${c.records} (${(c.passRate * 100).toFixed(1)}%) vs A ${(a?.passRate ?? 0) * 100}%` : (nlL ? `L_lite ${nlL.passRecords}/${nlL.records}` : null),
      tokens: c ? `C_chisle full-set gross avg ${c.avgGrossTokens} vs A ${a?.avgGrossTokens}; valid heavy iso E avg est ${isoE?.avgEstimatedTokens} vs B ${isoB?.avgEstimatedTokens}` : null,
      allowance: "Surrogate list-price/catalog; real allowance not isolated",
      caveats: ["Chisle broad-mix did not win gross (C_chisle vs A significantly worse on cumulative gross); heavy-output tasks showed estimated +21.10%, gross +4.90% (E vs B, surrogate); nx-lite easy-only +28.35% estimated but small pass regression."],
    },
    {
      id: "D", strategy: "existing Model Router", status: modelRouterEvidence.holdoutPaid || modelRouterEvidence.benchmarkTotal ? "partially_measured" : "not_measured",
      sources: ["Model Router v1/suite-v2 benchmark DB (different task set)"],
      quality: modelRouterEvidence.holdoutPaid ? `suite-v2 holdout paid DeepSeek ${modelRouterEvidence.holdoutPaid.passed}/${modelRouterEvidence.holdoutPaid.runs} (clean fail ${modelRouterEvidence.holdoutPaid.cleanFailed}, operational ${modelRouterEvidence.holdoutPaid.operational})` : null,
      tokens: null,
      allowance: modelRouterEvidence.holdoutPaid ? `list-price est $${modelRouterEvidence.holdoutPaid.listPriceUsd.toFixed(5)} (not real Go allowance)` : null,
      caveats: ["Different tasks from Tokonom; no direct quality/token comparison. Muse/final-router not measured on complete holdout."],
    },
    {
      id: "E", strategy: "Tokonom + Model Router, static optimization", status: "not_measured",
      sources: ["controller plan preview only (no live combined run)"], quality: null, tokens: null, allowance: null,
      caveats: ["Production Tokonom config was not modified; isolated integration is required before claiming a combined effect."],
    },
    {
      id: "F", strategy: "Tokonom + Model Router, adaptive optimization", status: "not_measured",
      sources: ["controller unit tests / plan preview only"], quality: null, tokens: null, allowance: null,
      caveats: ["No live combined benchmark; Tokonom surrogate evidence does not transfer automatically."],
    },
    { id: "G", strategy: "unified: dynamic reasoning off", status: "not_measured", sources: [], quality: null, tokens: null, allowance: null, caveats: ["Ablation not run on unified system."] },
    { id: "H", strategy: "unified: dynamic skill off", status: "not_measured", sources: [], quality: null, tokens: null, allowance: null, caveats: ["Lazy skill controller unit-tested; no live unified ablation."] },
    { id: "I", strategy: "unified: context optimization off", status: "not_measured", sources: [], quality: null, tokens: null, allowance: null, caveats: ["Context policy ablation not run."] },
    { id: "J", strategy: "unified: free worker optimization off", status: "not_measured", sources: [], quality: null, tokens: null, allowance: null, caveats: ["Free-worker ablation not run on unified system."] },
    { id: "K", strategy: "final learning unified system", status: "not_measured", sources: ["optimization_outcomes store only (learning infrastructure)"], quality: null, tokens: null, allowance: null, caveats: ["No verified learning-loop benchmark evidence; production-ready not claimed."] },
  ];

  const ablations = [
    { mechanism: "Chisle tool-output compression", status: "measured_surrogate_scope_limited", evidence: `Valid heavy isolation E vs B: estimated +21.10% [15.68,26.16], gross +4.90% [0.10,9.47] (4 heavy tasks x3, surrogate). Broad 120-task champion C_chisle vs A: estimated -2.22%, gross -8.33% (worse, CI excludes 0). Controller enables only for heavy/repeated tool outputs.` },
    { mechanism: "nx-lite profile", status: "measured_surrogate_scope_limited", evidence: "Tokonom nxlite: 12 tasks, 24 pairs; estimated geomean +28.35% [24.61,32.72], gross +24.07% [16.92,30.54], pass 18/24 vs 19/24; regressions planning/test-authoring/hard -> easy/self-contained only." },
    { mechanism: "repo-map targeted outlines", status: "measured_lexical_only", evidence: "Tokonom R42 JS/TS and R48 Rust lexical repo-map gate PASS (not full parser; Python AST exists). Controller uses targeted outline only when language/category/context indicate." },
    { mechanism: "compaction mask", status: "candidate_opt_in_not_default", evidence: "Tokonom R40: 12/12 valid synthetic live A/B (3 transcripts x2x2, surrogate), 3/3 cheaper, geomean +31.85%, facts 119/120 vs 118/120, leaks 0; default OFF pending real agentic sessions. Controller recommends opt-in only." },
    { mechanism: "Adaptive Skill Router / advertised skills", status: "rejected_default_off", evidence: "Tokonom R27 2x2 gate FAIL; P2-S3 ceiling; R45/R46 skill subsets gate FAIL. Controller lazy-loads only evidence-backed skills (n>=3 positive net benefit), default none." },
    { mechanism: "tool schema diet / context-mode / DCP / CBM / superpowers", status: "rejected_not_default", evidence: "Tokonom R30 non-inferiority/gross gate FAIL; R43 context-mode dropped; ChatGPT-stack reviews reject DCP/context-mode/CBM/Superpowers; controller keeps Code Mode V3 only as MCP/tool-heavy candidate." },
    { mechanism: "adaptive classifier", status: "not_adopted", evidence: "Tokonom R27 gate FAIL; Model Router classifier remains deterministic profile features." },
    { mechanism: "dynamic reasoning on unified system", status: "not_measured", evidence: "No unified benchmark; Model Router unit tests only." },
    { mechanism: "free worker optimization on unified system", status: "not_measured", evidence: "No unified benchmark on same tasks." },
  ];

  return {
    tokonomDir: opts.tokonomDir,
    tokonomPresent: snap.present,
    tokonomEvidence: {
      validFiles: snap.evidence.files,
      excludedContaminated: ["benchmark/results/full-set-r1-surrogate.jsonl (mixed contaminated arms)", "benchmark/results/heavy-isolation-3x.jsonl (invalid JSONC)", "benchmark/results/full-set-r2.* / r3.* (contaminated arms)"],
      surrogateModel: "opencode-go/deepseek-v4.1-flash (SURROGATE; 0 target-model records)",
      targetRecords: 0,
      arms,
      blockers: snap.blockers,
      registry: { skills: snap.skills.length, tools: snap.tools.length, profiles: snap.profiles.length },
    },
    modelRouterEvidence,
    strategies,
    ablations,
    notes,
  };
}
