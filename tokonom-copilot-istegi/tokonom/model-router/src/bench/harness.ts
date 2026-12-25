import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RouterStore } from "../core/store.ts";
import type { OpenCodeService, UsageLimits } from "../core/service.ts";
import { QuotaManager, costFor, pressureFrom, remainingUsd, usableUsd } from "../core/quota.ts";
import { chooseVariant } from "../core/router.ts";
import { getGlobalSettings } from "../core/settings.ts";
import { cleanupWorkspace, loadTasks, prepareWorkspace, runVerifier, type TaskSpec } from "./tasks.ts";
import { parseModelSpec, sha256 } from "../core/util.ts";
import type { ModelEntry } from "../core/types.ts";
import { extractToolStats, toolStatsSummary } from "../core/toolStats.ts";
import { classifyFailureSignature } from "../core/recovery.ts";
import { isModelMismatch } from "../core/failureAnalysis.ts";

export interface BenchRunOptions {
  store: RouterStore;
  service: OpenCodeService | null;
  tasksDir?: string;
  models: string[];
  taskFilter?: string[];
  split?: "dev" | "validation" | "holdout" | "all";
  allowPaid?: boolean;
  maxUsd?: number;
  runGroup?: string;
  keep?: boolean;
  repeats?: number;
  dryRun?: boolean;
  timeoutScale?: number;
  onProgress?: (line: string) => void;
}

export interface BenchRowResult {
  taskId: string;
  split: string;
  category: string;
  difficulty: number;
  modelSpec: string;
  providerID: string;
  modelID: string;
  variant?: string;
  free: boolean;
  success: boolean;
  verified: boolean;
  evidence: string;
  errorClass?: string;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  durationMs: number;
  sessionID?: string;
  actualModel?: string;
  skipped?: string;
}

export interface BenchRunResult {
  runGroup: string;
  runs: number;
  passed: number;
  failed: number;
  skipped: Array<{ taskId: string; model: string; reason: string }>;
  paidEstimatedUsd: number;
  results: BenchRowResult[];
  planned?: Array<{ taskId: string; model: string; free: boolean; estUsd: number }>;
}

function findOpencode(): { bin: string; shell: boolean } {
  if (process.env.MODEL_ROUTER_OPENCODE_BIN) return { bin: process.env.MODEL_ROUTER_OPENCODE_BIN, shell: false };
  if (process.platform === "win32") {
    const exe = join(process.env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(exe)) return { bin: exe, shell: false };
    const cmd = join(process.env.APPDATA ?? "", "npm", "opencode.cmd");
    if (existsSync(cmd)) return { bin: cmd, shell: true };
  }
  return { bin: "opencode", shell: false };
}

interface ParsedEvents {
  sessionID?: string;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  steps: number;
  errors: string[];
  lastText: string;
}

export function parseRunEvents(stdout: string): ParsedEvents {
  const out: ParsedEvents = { tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, steps: 0, errors: [], lastText: "" };
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      if (typeof ev.sessionID === "string") out.sessionID = ev.sessionID;
      if (ev.type === "step_finish" && ev.part) {
        const tk = ev.part.tokens ?? {};
        const cache = tk.cache ?? {};
        out.tokens.input += Number(tk.input ?? 0);
        out.tokens.output += Number(tk.output ?? 0);
        out.tokens.reasoning += Number(tk.reasoning ?? 0);
        out.tokens.cacheRead += Number(cache.read ?? 0);
        out.tokens.cacheWrite += Number(cache.write ?? 0);
        out.steps++;
      }
      if (ev.type === "text" && ev.part && typeof ev.part.text === "string") out.lastText = ev.part.text;
      if (ev.type === "error") out.errors.push(String(ev.error?.message ?? JSON.stringify(ev.error ?? {})).slice(0, 300));
    } catch {
      /* non-JSON line */
    }
  }
  return out;
}

function spawnCollect(bin: string, args: string[], opts: { cwd: string; timeoutMs: number; shell?: boolean; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}), MODEL_ROUTER_BENCH: "1" },
      shell: !!opts.shell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (code: number, timedOut: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, ms: Date.now() - started });
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill("SIGKILL");
      } catch {}
      finish(-1, true);
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => { stdout += String(d); if (stdout.length > 2_000_000) stdout = stdout.slice(-1_500_000); });
    child.stderr.on("data", (d) => { stderr += String(d); if (stderr.length > 200_000) stderr = stderr.slice(-150_000); });
    child.on("error", (err) => { stderr += String(err); finish(-1, false); });
    child.on("close", (code) => finish(code ?? -1, false));
  });
}

function limitsDelta(before: UsageLimits | null, after: UsageLimits | null): { rolling: number | null; weekly: number | null; monthly: number | null } {
  if (!before?.go || !after?.go) return { rolling: null, weekly: null, monthly: null };
  const d = (a: number, b: number) => (b >= a ? Math.max(0, b - a) : null);
  return {
    rolling: d(before.go.rolling.percent, after.go.rolling.percent),
    weekly: d(before.go.weekly.percent, after.go.weekly.percent),
    monthly: d(before.go.monthly.percent, after.go.monthly.percent),
  };
}

export async function runBench(opts: BenchRunOptions): Promise<BenchRunResult> {
  const { store, service } = opts;
  const settings = getGlobalSettings(store);
  const log = opts.onProgress ?? (() => undefined);
  const tasks = (await loadTasks(opts.tasksDir))
    .filter((t) => (opts.split ?? "all") === "all" || t.split === opts.split)
    .filter((t) => !opts.taskFilter?.length || opts.taskFilter.includes(t.id));
  if (!tasks.length) throw new Error("No benchmark tasks matched the filter");
  const runGroup = opts.runGroup ?? `bench-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15)}`;
  const repeats = Math.max(1, opts.repeats ?? 1);
  const quota = new QuotaManager(store, service);
  const opencode = findOpencode();

  const modelEntries = opts.models.map((spec) => {
    const ref = parseModelSpec(spec);
    const model = store.getModel(ref.providerID, ref.id);
    if (!model) throw new Error(`Unknown model in catalog: ${ref.providerID}/${ref.id}. Run 'mr sync' first.`);
    if (ref.variant && !model.variants.includes(ref.variant)) throw new Error(`Invalid variant '${ref.variant}' for ${spec} (available: ${model.variants.join(", ") || "none"})`);
    return { ref, model };
  });

  const effectivePressure = async () => {
    if (!service) return "guarded" as const;
    const limits = await service.getUsageLimits().catch(() => null);
    if (!limits) return "guarded" as const;
    const snap = { capturedAt: Date.now(), rolling: { ...limits.go!.rolling, limited: !!limits.go!.rolling.limited }, weekly: { ...limits.go!.weekly }, monthly: { ...limits.go!.monthly }, source: "live" as const };
    return pressureFrom(snap as any, settings);
  };

  const result: BenchRunResult = { runGroup, runs: 0, passed: 0, failed: 0, skipped: [], paidEstimatedUsd: 0, results: [] };

  /** Explicit spec variant (e.g. provider/model#max) overrides the difficulty-mapped variant. */
  const variantFor = (entry: { ref: { variant?: string }; model: ModelEntry }, task: TaskSpec): string | undefined => entry.ref.variant ?? chooseVariant(entry.model, task.difficulty);

  if (opts.dryRun) {
    result.planned = [];
    for (const task of tasks) {
      for (const entry of modelEntries) {
        const { model } = entry;
        const variant = variantFor(entry, task);
        const est = model.free ? 0 : costFor(model, { input: 6000, output: 3000, cacheRead: 15000 }, 0);
        result.planned.push({ taskId: task.id, model: `${model.providerID}/${model.modelID}${variant ? "#" + variant : ""}`, free: model.free, estUsd: Number(est.toFixed(5)) });
      }
    }
    return result;
  }

  let capUsd = 0;
  if (opts.allowPaid) {
    const snap = await quota.snapshot({ refresh: true });
    const usable = usableUsd(store, snap, settings);
    const pctCap = usable * (settings.benchPaidCapPct / 100);
    capUsd = Math.max(0, Math.min(opts.maxUsd ?? Number.POSITIVE_INFINITY, pctCap));
    log(`bench budget: usable≈$${usable.toFixed(2)}, cap≈$${capUsd.toFixed(2)} (paid runs only), remaining≈$${remainingUsd(snap, settings).toFixed(2)}, pressure=${pressureFrom(snap, settings)}`);
  }

  for (const task of tasks) {
    for (const entry of modelEntries) {
      const { model } = entry;
      const variant = variantFor(entry, task);
      const spec = `${model.providerID}/${model.modelID}${variant ? "#" + variant : ""}`;
      for (let rep = 0; rep < repeats; rep++) {
        if (!model.free) {
          if (!opts.allowPaid) {
            result.skipped.push({ taskId: task.id, model: spec, reason: "paid model skipped (use --allow-paid; budget is protected)" });
            continue;
          }
          const pressure = await effectivePressure();
          if (pressure === "exhausted") {
            result.skipped.push({ taskId: task.id, model: spec, reason: "quota exhausted: paid benchmark blocked" });
            continue;
          }
          const snap = await quota.snapshot();
          const usable = usableUsd(store, snap, settings);
          const effCap = Math.min(capUsd, usable * (settings.benchPaidCapPct / 100));
          const est = costFor(model, { input: 6000, output: 3000, cacheRead: 15000 }, 0);
          const remainingCap = Math.max(0, effCap - result.paidEstimatedUsd);
          if (est > remainingCap) {
            result.skipped.push({ taskId: task.id, model: spec, reason: `paid budget cap reached (spent≈$${result.paidEstimatedUsd.toFixed(3)}, cap≈$${effCap.toFixed(3)})` });
            continue;
          }
          // Atomic reservation: active reservations + this estimate must stay inside the remaining bench budget.
          const reserve = store.reserve({ sessionID: `bench:${runGroup}`, label: `bench:${task.id}`, modelID: spec, estimatedUsd: est, ttlMs: 1000 * (task.timeoutSec * (opts.timeoutScale ?? 1)) + 120_000, capUsd: store.activeReservationTotal() + remainingCap });
          if (!reserve.ok) {
            result.skipped.push({ taskId: task.id, model: spec, reason: `paid budget cap reached (spent≈$${result.paidEstimatedUsd.toFixed(3)}, cap≈$${effCap.toFixed(3)})` });
            continue;
          }
          try {
            const row = await executeOne({ task, model, spec, variant, runGroup, repeat: rep, opts, opencode, service });
            result.results.push(row);
            finishRow(result, row);
            if (row.costUsd > 0) result.paidEstimatedUsd += row.costUsd;
            log(`[${runGroup}] ${task.id} | ${spec}${repeats > 1 ? ` rep${rep + 1}` : ""} | ${row.success ? "PASS" : "FAIL"} | ${row.durationMs}ms | est $${row.costUsd.toFixed(4)} | ${row.evidence.split(/\r?\n/).pop()?.slice(0, 70) ?? ""}`);
          } finally {
            if (reserve.id) store.releaseReservation(reserve.id);
          }
        } else {
          const row = await executeOne({ task, model, spec, variant, runGroup, repeat: rep, opts, opencode, service });
          result.results.push(row);
          finishRow(result, row);
          log(`[${runGroup}] ${task.id} | ${spec}${repeats > 1 ? ` rep${rep + 1}` : ""} | ${row.success ? "PASS" : "FAIL"} | ${row.durationMs}ms | free | ${row.evidence.split(/\r?\n/).pop()?.slice(0, 70) ?? ""}`);
        }
      }
    }
  }
  return result;
}

function finishRow(result: BenchRunResult, row: BenchRowResult): void {
  result.runs++;
  if (row.success) result.passed++;
  else result.failed++;
}

async function executeOne(args: {
  task: TaskSpec;
  model: ModelEntry;
  spec: string;
  variant?: string;
  runGroup: string;
  repeat: number;
  opts: BenchRunOptions;
  opencode: { bin: string; shell: boolean };
  service: OpenCodeService | null;
}): Promise<BenchRowResult> {
  const { task, model, spec, variant, runGroup, repeat, opts, opencode, service } = args;
  const store = opts.store;
  const prep = await prepareWorkspace(task, { label: `${task.id}-${model.modelID}-${variant ?? "base"}` });
  const timeoutMs = Math.round(task.timeoutSec * (opts.timeoutScale ?? 1) * 1000);
  let beforeLimits: UsageLimits | null = null;
  let afterLimits: UsageLimits | null = null;
  if (service) beforeLimits = await service.getUsageLimits().catch(() => null);

  let runOutcome: { code: number; stdout: string; stderr: string; timedOut: boolean; ms: number };
  try {
    const argsList = ["run", "--format", "json", "--agent", "bench-worker", "--auto", "--model", spec, "--title", `bench:${task.id}:${model.modelID}:${variant ?? "base"}`, task.prompt];
    runOutcome = await spawnCollect(opencode.bin, argsList, { cwd: prep.dir, timeoutMs, shell: opencode.shell });
  } catch (error: any) {
    runOutcome = { code: -1, stdout: "", stderr: String(error), timedOut: false, ms: 0 };
  }

  const parsed = parseRunEvents(runOutcome.stdout);
  const verify = await runVerifier(task, prep.dir);
  if (service) afterLimits = await service.getUsageLimits().catch(() => null);
  const delta = limitsDelta(beforeLimits, afterLimits);

  // Prefer authoritative session record for actual model and cumulative tokens.
  let actualModel: string | undefined;
  let tokens = parsed.tokens;
  let sessionID = parsed.sessionID;
  let outcome = "";
  if (service && sessionID) {
    const info = await service.getSession(sessionID).catch(() => null);
    if (info) {
      if (info.model) actualModel = `${info.model.providerID}/${info.model.id}${info.model.variant ? "#" + info.model.variant : ""}`;
      if (info.tokens) {
        tokens = {
          input: Number(info.tokens.input ?? 0), output: Number(info.tokens.output ?? 0), reasoning: Number(info.tokens.reasoning ?? 0),
          cacheRead: Number(info.tokens.cache?.read ?? 0), cacheWrite: Number(info.tokens.cache?.write ?? 0),
        };
      }
      outcome = String(info.outcome ?? "");
    }
  }
  if (!actualModel) actualModel = model.providerID + "/" + model.modelID + (variant ? "#" + variant : "");

  let toolSummaryText = "";
  let toolNotes: string[] = [];
  if (service && sessionID) {
    const ctxItems = await service.getSessionContext(sessionID).catch(() => []);
    const ts = extractToolStats(ctxItems);
    if (ts.totalToolCalls > 0) {
      store.recordToolStats(model.providerID, model.modelID, variant, ts.stats);
      toolSummaryText = toolStatsSummary(ts);
      toolNotes = ts.notes;
    }
  }

  const usageCost = model.free ? 0 : costFor(model, { input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite }, 0);
  // Quality truth = hidden verifier result. A process timeout/agent error after a passing verifier is still a
  // verified quality pass, but is recorded as an operational incident (errorClass) so capability replay and
  // operational reporting can distinguish it. Failed runs remain in all cost accounting.
  const verifiedPass = verify.ran && verify.ok;
  const operationalClass: "timeout" | "agent_error" | undefined = runOutcome.timedOut ? "timeout" : (runOutcome.code !== 0 || parsed.errors.length > 0) ? "agent_error" : undefined;
  const success = verifiedPass;
  const errorClass = success ? operationalClass : (operationalClass ?? (verify.ran ? "verify_failed" : "unverified"));
  const lateVerifyPass = verifiedPass && runOutcome.timedOut;
  const cleanExit = !operationalClass;
  const evidence = verify.ran
    ? `verify exit=${verify.exitCode}: ${verify.output.replace(/\s+/g, " ").slice(-500)}`
    : `no verifier output; agent exit=${runOutcome.code}; ${runOutcome.stderr.slice(-300)}`;
  const meta = {
    repeat,
    gitSha: prep.gitSha,
    agentExit: runOutcome.code,
    agentTimedOut: runOutcome.timedOut,
    steps: parsed.steps,
    agentOutcome: outcome,
    actualModel,
    requestedModel: spec,
    modelMismatch: isModelMismatch(actualModel, spec),
    operationalIncident: !!operationalClass,
    cleanExit,
    verifiedPass,
    lateVerifyPass,
    verifyExit: verify.exitCode,
    stderrTail: runOutcome.stderr.slice(-500),
    errorEvents: parsed.errors.slice(0, 3),
    quotaBefore: beforeLimits?.go?.rolling?.percent ?? null,
    quotaAfter: afterLimits?.go?.rolling?.percent ?? null,
    toolSummary: toolSummaryText,
    toolNotes,
    selfClaimSuccess: runOutcome.code === 0 && !runOutcome.timedOut && parsed.errors.length === 0,
  };

  if (!opts.keep) await cleanupWorkspace(prep.dir);

  const stored = store.insertRun({
    source: "benchmark",
    verified: verify.ran,
    runGroup,
    taskId: task.id,
    split: task.split,
    category: task.category,
    difficulty: task.difficulty,
    providerID: model.providerID,
    modelID: model.modelID,
    variant,
    success,
    evidence: evidence.slice(0, 1200),
    errorClass,
    errorDetail: runOutcome.stderr.slice(-600),
    tokensInput: tokens.input,
    tokensOutput: tokens.output,
    tokensReasoning: tokens.reasoning,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
    costUsd: Number(usageCost.toFixed(6)),
    quotaDeltaRolling: delta.rolling,
    quotaDeltaWeekly: delta.weekly,
    quotaDeltaMonthly: delta.monthly,
    durationMs: runOutcome.ms,
    sessionID,
    modelRevision: model.revision,
    repoSha: prep.repoSha,
    failureSignature: success ? undefined : classifyFailureSignature(`${verify.output}\n${runOutcome.stderr}`),
    meta,
  });
  void stored;
  try {
    store.recomputeUniqueSolves({ split: task.split, taskId: task.id });
  } catch {}

  return {
    taskId: task.id,
    split: task.split,
    category: task.category,
    difficulty: task.difficulty,
    modelSpec: spec,
    providerID: model.providerID,
    modelID: model.modelID,
    variant,
    free: model.free,
    success,
    verified: verify.ran,
    evidence,
    errorClass,
    tokens,
    costUsd: Number(usageCost.toFixed(6)),
    durationMs: runOutcome.ms,
    sessionID,
    actualModel,
  };
}

export function benchRunId(): string {
  return `bench-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15)}-${sha256(String(Math.random())).slice(0, 4)}`;
}
