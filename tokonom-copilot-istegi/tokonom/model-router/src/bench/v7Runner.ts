import { spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RouterStore } from "../core/store.ts";
import type { OpenCodeService } from "../core/service.ts";
import type { ModelEntry } from "../core/types.ts";
import { costFor } from "../core/quota.ts";
import { parseModelSpec } from "../core/util.ts";
import { extractToolStats } from "../core/toolStats.ts";
import { classifyFailureSignature } from "../core/recovery.ts";
import { isModelMismatch, normalizeActualModel, recoveryActionForOperationalError } from "../core/failureAnalysis.ts";
import { cleanupWorkspace, loadTasks, prepareWorkspace, runVerifier, type TaskSpec } from "./tasks.ts";

export interface V7Arm {
  id: string;
  name: string;
  /** Model passed to `opencode run --model` when the session is created. */
  startModel: string;
  /** Agent to use. `nx-build` for Tokonom profiles; `build` for clean OpenCode baselines; `bench-worker` optional. */
  agent: string;
  /** Tokonom profile overlay directory name under <tokonomDir>/benchmark/configs/<profile>/.opencode (isolated copy only). */
  tokonomProfile?: string | null;
  /** Written to <workspace>/.model-router.json. Baselines use {autoRouting:false,privacy:"synthetic"}. */
  router: Record<string, unknown>;
  /** Optional per-task-category router override merges (V8 category-aware policy experiments). */
  categoryOverrides?: Record<string, Record<string, unknown>>;
  /** Optional fallback model chain used only when retryOperational is true (harness-level safe recovery). */
  fallbackModels?: string[];
  retryOperational?: boolean;
  extraEnv?: Record<string, string>;
}

export interface V7CampaignConfig {
  campaignId: string;
  arms: V7Arm[];
  tasksDir: string;
  split?: "dev" | "validation" | "holdout" | "all";
  taskIds?: string[];
  timeoutScale?: number;
  tokonomDir?: string;
  concurrency?: number;
  maxAttemptsPerTask?: number;
}

export interface V7AttemptRow {
  taskId: string;
  split: string;
  category: string;
  difficulty: number;
  armId: string;
  attempt: number;
  startModel: string;
  requestedModel: string;
  actualModel: string;
  actualProviderID: string;
  actualModelID: string;
  actualVariant?: string;
  finalSessionModel?: string;
  modelsServed?: Array<{ model: string; steps: number; free: boolean; costUsd: number; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } }>;
  free: boolean;
  success: boolean;
  verified: boolean;
  cleanExit: boolean;
  operationalIncident: boolean;
  lateVerifyPass: boolean;
  errorClass?: string;
  errorEvents: string[];
  costUsd: number;
  listPriceUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  durationMs: number;
  sessionID?: string;
  routerDecisions: number;
  optimizationDecisions: number;
  tokonomTelemetry?: Record<string, unknown>;
  quotaBefore?: any;
  quotaAfter?: any;
  verifyOutput: string;
  failureSignature?: string;
  fallbackFrom?: string;
  turnsPlanned?: number;
  turnsCompleted?: number;
}

export interface V7TaskSummary {
  taskId: string;
  armId: string;
  solved: boolean;
  attempts: number;
  operationalIncidents: number;
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  durationMs: number;
  modelsUsed: string[];
  errorClasses: string[];
}

export interface V7ArmSummary {
  armId: string;
  name: string;
  tasks: number;
  solved: number;
  passRate: number;
  cleanExitTasks: number;
  operationalIncidents: number;
  operationalTasks: number;
  listPriceUsd: number;
  effectiveListPricePerSolvedUsd: number | null;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  avgDurationMs: number;
  modelsUsed: string[];
  tokonomEvents: number;
  routerDecisions: number;
}

export interface V7CampaignResult {
  campaignId: string;
  runPrefix: string;
  startedAt: string;
  finishedAt: string;
  config: { tasksDir: string; split?: string; taskIds?: string[]; tokonomDir?: string; timeoutScale: number; arms: string[] };
  quotaStart: any;
  quotaEnd: any;
  activeSession?: { id: string | null; tokensStart: any; tokensEnd: any } | null;
  rows: V7AttemptRow[];
  tasks: V7TaskSummary[];
  arms: V7ArmSummary[];
  notes: string[];
}

function findOpencode(): { bin: string; shell: boolean } {
  if (process.env.MODEL_ROUTER_OPENCODE_BIN) return { bin: process.env.MODEL_ROUTER_OPENCODE_BIN, shell: false };
  if (process.platform === "win32") {
    const exe = join(process.env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(exe)) return { bin: exe, shell: false };
  }
  return { bin: "opencode", shell: false };
}

function spawnCollect(bin: string, args: string[], opts: { cwd: string; timeoutMs: number; shell?: boolean; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; ms: number }> {
  return new Promise((resolvePromise) => {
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
      resolvePromise({ code, stdout, stderr, timedOut, ms: Date.now() - started });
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

function parseRunEvents(stdout: string): { sessionID?: string; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }; steps: number; errors: string[]; lastText: string } {
  const out = { tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, steps: 0, errors: [] as string[], lastText: "" } as any;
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
      if (ev.error && ev.type !== "error") out.errors.push(String(ev.error?.message ?? ev.error).slice(0, 300));
    } catch { /* ignore non-JSON */ }
  }
  return out;
}

function quotaSnapshot(limits: any): any {
  const g = limits?.go;
  if (!g) return null;
  return {
    rolling: { percent: Number(g.rolling?.percent ?? 0), resetsAt: g.rolling?.resetsAt ?? null, limited: !!g.rolling?.limited },
    weekly: { percent: Number(g.weekly?.percent ?? 0), resetsAt: g.weekly?.resetsAt ?? null, limited: !!g.weekly?.limited },
    monthly: { percent: Number(g.monthly?.percent ?? 0), resetsAt: g.monthly?.resetsAt ?? null, limited: !!g.monthly?.limited },
    capturedAt: Date.now(),
  };
}

function readTokonomTelemetry(workspace: string): Record<string, unknown> | undefined {
  const files = [join(workspace, ".tokonom", "telemetry", "events.jsonl")];
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      const lines = readFileSync(f, "utf8").split(/\r?\n/).filter((l) => l.trim());
      const events: any[] = [];
      for (const l of lines) { try { events.push(JSON.parse(l)); } catch {} }
      return {
        events: events.length,
        routerFired: events.filter((e) => e.event === "router" && e.fired).length,
        routerTotal: events.filter((e) => e.event === "router").length,
        toolCalls: events.filter((e) => e.event === "tool.call").length,
        chisleCompressedTools: events.filter((e) => e.event === "tool.call" && e.changed).length,
        spillCalls: events.filter((e) => e.event === "tool.call" && e.spill).length,
        guardFallbacks: events.filter((e) => e.event === "chisle.guard_fallback").length,
        skillRequested: Array.from(new Set(events.filter((e) => e.event === "skill.requested").map((e) => e.skillId))).slice(0, 20),
      };
    } catch { return undefined; }
  }
  return undefined;
}

function applyTokonomOverlay(workspace: string, tokonomDir: string | undefined, profile: string | null | undefined): { applied: boolean; profile?: string; files: string[] } {
  if (!profile) return { applied: false, files: [] };
  if (!tokonomDir) throw new Error(`arm requests Tokonom profile ${profile} but no --tokonom-dir was provided`);
  const root = resolve(tokonomDir);
  // Safety: overlays must come from the isolated lab copy, never directly from an active project path unless explicitly passed.
  const src = join(root, "benchmark", "configs", profile, ".opencode");
  if (!existsSync(src)) throw new Error(`Tokonom profile overlay not found: ${src}`);
  const dst = join(workspace, ".opencode");
  const files: string[] = [];
  const walk = (from: string, to: string, rel: string) => {
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const f = join(from, e.name), t = join(to, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(f, t, r);
      else { cpSync(f, t); files.push(r); }
    }
  };
  walk(src, dst, "");
  return { applied: true, profile, files };
}

function selectArms(all: V7Arm[], requested?: string[]): V7Arm[] {
  if (!requested?.length) return all;
  const ids = new Set(requested);
  const out = all.filter((a) => ids.has(a.id));
  const missing = requested.filter((id) => !out.some((a) => a.id === id));
  if (missing.length) throw new Error(`Unknown arm id(s): ${missing.join(", ")} (available: ${all.map((a) => a.id).join(", ")})`);
  return out;
}

export async function runV7Campaign(cfg: V7CampaignConfig, opts: {
  store: RouterStore;
  service: OpenCodeService | null;
  armFilter?: string[];
  runPrefix?: string;
  onProgress?: (line: string) => void;
  onRow?: (row: V7AttemptRow) => void;
  now?: () => number;
}): Promise<V7CampaignResult> {
  const { store, service } = opts;
  const log = opts.onProgress ?? (() => undefined);
  const startedAt = new Date().toISOString();
  const runPrefix = opts.runPrefix ?? `v7-${cfg.campaignId}`;
  const arms = selectArms(cfg.arms, opts.armFilter);
  const timeoutScale = cfg.timeoutScale ?? 1.5;
  const opencode = findOpencode();
  let tasks = await loadTasks(cfg.tasksDir);
  if (cfg.split && cfg.split !== "all") tasks = tasks.filter((t) => t.split === cfg.split);
  if (cfg.taskIds?.length) { const want = new Set(cfg.taskIds); tasks = tasks.filter((t) => want.has(t.id)); }
  if (!tasks.length) throw new Error("No tasks matched V7 campaign configuration");
  if (!arms.length) throw new Error("No arms selected");
  const quotaStart = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
  // Background consumption isolation: the active build session itself consumes Go quota while the campaign runs.
  // Snapshot its cumulative tokens so meter deltas can be interpreted honestly (not silently attributed to benchmarks).
  const activeSessionID = process.env.OPENCODE_SESSION_ID ?? null;
  const activeSessionStart = service && activeSessionID ? await service.getSession(activeSessionID).then((i) => i?.tokens ?? null).catch(() => null) : null;

  const rows: V7AttemptRow[] = [];
  const taskSummaries: V7TaskSummary[] = [];
  const jobs: Array<{ task: TaskSpec; arm: V7Arm }> = [];
  for (const arm of arms) for (const task of tasks) jobs.push({ task, arm });

  const runOne = async (job: { task: TaskSpec; arm: V7Arm }): Promise<void> => {
    const { task, arm } = job;
    const runGroup = `${runPrefix}-${arm.id}`;
    const prep = await prepareWorkspace(task, { label: `v7-${arm.id}-${task.id}` });
    let attemptIndex = 0;
    const taskRows: V7AttemptRow[] = [];
    try {
      // Tokonom overlay first (so its config/agents exist), then router project override.
      const overlay = applyTokonomOverlay(prep.dir, cfg.tokonomDir, arm.tokonomProfile);
      const routerOverride = { privacy: "synthetic", ...(arm.router ?? {}), ...(arm.categoryOverrides?.[task.category] ?? {}) };
      writeFileSync(join(prep.dir, ".model-router.json"), JSON.stringify(routerOverride, null, 2) + "\n", "utf8");

      const chain: Array<{ model: string; from?: string }> = [{ model: arm.startModel }];
      if (arm.retryOperational && arm.fallbackModels?.length) {
        for (const m of arm.fallbackModels) chain.push({ model: m, from: arm.startModel });
      }
      let ci = 0;
      let triesForCandidate = 0;
      const maxAttempts = cfg.maxAttemptsPerTask ?? 3;
      while (attemptIndex < maxAttempts && ci < chain.length) {
        const candidate = chain[ci];
        const modelSpec = candidate.model;
        const timeoutMs = Math.round(task.timeoutSec * timeoutScale * (1 + 0.5 * triesForCandidate) * 1000);
        const qBefore = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
        // V9: sequential turns share one session; single-prompt tasks behave exactly as before.
        const turnPrompts = task.turns?.length ? task.turns : [task.prompt];
        const outcome: { code: number; stdout: string; stderr: string; timedOut: boolean; ms: number } = { code: 0, stdout: "", stderr: "", timedOut: false, ms: 0 };
        const parsed = parseRunEvents("");
        const turnResults: Array<{ turn: number; code: number; timedOut: boolean; errors: string[]; sessionID?: string }> = [];
        for (let ti = 0; ti < turnPrompts.length; ti++) {
          const args = ["run", "--format", "json", "--auto", "--archived", "--model", modelSpec, "--agent", arm.agent,
            ...(ti === 0 ? ["--title", `v7:${cfg.campaignId}:${arm.id}:${task.id}:a${attemptIndex + 1}`] : ["--session", parsed.sessionID ?? ""]),
            turnPrompts[ti]];
          let turnOutcome: { code: number; stdout: string; stderr: string; timedOut: boolean; ms: number };
          try {
            turnOutcome = await spawnCollect(opencode.bin, args, { cwd: prep.dir, timeoutMs, shell: opencode.shell, env: arm.extraEnv });
          } catch (error: any) {
            turnOutcome = { code: -1, stdout: "", stderr: String(error), timedOut: false, ms: 0 };
          }
          const tp = parseRunEvents(turnOutcome.stdout);
          outcome.code = turnOutcome.code; outcome.timedOut = outcome.timedOut || turnOutcome.timedOut; outcome.ms += turnOutcome.ms;
          outcome.stderr = [outcome.stderr, turnOutcome.stderr].filter(Boolean).join("\n").slice(-150_000);
          outcome.stdout = turnOutcome.stdout;
          parsed.tokens.input += tp.tokens.input; parsed.tokens.output += tp.tokens.output; parsed.tokens.reasoning += tp.tokens.reasoning;
          parsed.tokens.cacheRead += tp.tokens.cacheRead; parsed.tokens.cacheWrite += tp.tokens.cacheWrite;
          parsed.steps += tp.steps; parsed.errors.push(...tp.errors); if (tp.lastText) parsed.lastText = tp.lastText;
          if (tp.sessionID) parsed.sessionID = tp.sessionID;
          turnResults.push({ turn: ti + 1, code: turnOutcome.code, timedOut: turnOutcome.timedOut, errors: tp.errors.slice(0, 4), ...(parsed.sessionID ? { sessionID: parsed.sessionID } : {}) });
          if (turnOutcome.timedOut || turnOutcome.code !== 0) break;
          if (ti + 1 < turnPrompts.length && !parsed.sessionID) { parsed.errors.push("multi-turn aborted: no sessionID from turn " + (ti + 1)); outcome.code = -1; break; }
        }

        // Authoritative session record for tokens/outcome, plus per-step assistant context for model attribution.
        // The router may switch the model and later idle-restore to the default; the session's final `model` is
        // therefore NOT the model that served the tokens. Per-message assistant context carries model+tokens.
        let finalSessionModel = modelSpec;
        let tokens = { ...parsed.tokens };
        let sessionOutcome = "";
        let sessionID = parsed.sessionID;
        if (service && sessionID) {
          const info = await service.getSession(sessionID).catch(() => null);
          if (info) {
            if (info.model) finalSessionModel = `${info.model.providerID}/${info.model.id}${info.model.variant ? "#" + info.model.variant : ""}`;
            if (info.tokens) {
              tokens = {
                input: Number(info.tokens.input ?? 0), output: Number(info.tokens.output ?? 0), reasoning: Number(info.tokens.reasoning ?? 0),
                cacheRead: Number(info.tokens.cache?.read ?? 0), cacheWrite: Number(info.tokens.cache?.write ?? 0),
              };
            }
            sessionOutcome = String(info.outcome ?? "");
          }
        }
        const ctxItems = service && sessionID ? await service.getSessionContext(sessionID).catch(() => []) : [];
        // Persist final assistant text as ANSWER.md for answer-based benchmark tasks (Tokonom-format / V8).
        try {
          const assistants = (ctxItems as any[]).filter((i) => i?.type === "assistant" && Array.isArray(i.content));
          const withText = assistants.filter((a) => a.content.some((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.trim()));
          const chosen = [...withText].reverse().find((a) => a.finish === "stop") ?? withText[withText.length - 1];
          const answerText = chosen ? chosen.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n") : (parsed.lastText ?? "");
          if (answerText && String(answerText).trim()) writeFileSync(join(prep.dir, "ANSWER.md"), String(answerText), "utf8");
        } catch { /* answer extraction is best-effort */ }
        const verify = await runVerifier(task, prep.dir);
        const qAfter = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
        const zeroTok = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
        const servedMap = new Map<string, { providerID: string; modelID: string; variant?: string; modelKey: string; steps: number; tokens: ReturnType<typeof zeroTok>; free: boolean; costUsd: number }>();
        for (const item of ctxItems as any[]) {
          if (item?.type !== "assistant" || !item?.model?.providerID || !item?.model?.id) continue;
          const m = item.model;
          const modelKey = `${m.providerID}/${m.id}${m.variant ? "#" + m.variant : ""}`;
          const cur = servedMap.get(modelKey) ?? { providerID: m.providerID, modelID: m.id, variant: m.variant, modelKey, steps: 0, tokens: zeroTok(), free: false, costUsd: 0 };
          const tk = item.tokens ?? {};
          cur.steps += 1;
          cur.tokens.input += Number(tk.input ?? 0);
          cur.tokens.output += Number(tk.output ?? 0);
          cur.tokens.reasoning += Number(tk.reasoning ?? 0);
          cur.tokens.cacheRead += Number(tk.cache?.read ?? 0);
          cur.tokens.cacheWrite += Number(tk.cache?.write ?? 0);
          servedMap.set(modelKey, cur);
        }
        let servedModels = Array.from(servedMap.values());
        const ctxSum = servedModels.reduce((t, s) => ({ input: t.input + s.tokens.input, output: t.output + s.tokens.output, reasoning: t.reasoning + s.tokens.reasoning, cacheRead: t.cacheRead + s.tokens.cacheRead, cacheWrite: t.cacheWrite + s.tokens.cacheWrite }), zeroTok());
        const ctxHasTokens = ctxSum.input + ctxSum.output + ctxSum.reasoning + ctxSum.cacheRead + ctxSum.cacheWrite > 0;
        if (ctxHasTokens) tokens = ctxSum;
        let totalAttemptCost = 0;
        for (const s of servedModels) {
          const entry = store.getModel(s.providerID, s.modelID);
          s.free = !!entry?.free;
          s.costUsd = entry && !s.free ? costFor(entry, s.tokens, 0) : 0;
          totalAttemptCost += s.costUsd;
        }
        servedModels.sort((a, b) => b.costUsd - a.costUsd || (b.tokens.input + b.tokens.output + b.tokens.cacheRead) - (a.tokens.input + a.tokens.output + a.tokens.cacheRead));
        // Primary served model: paid model with most cost, else the model that served the most tokens.
        let primaryModelSpec = servedModels[0]?.modelKey ?? finalSessionModel;
        let actualModel = primaryModelSpec;
        if (!servedModels.length) {
          // Fallback when context messages were unavailable: attribute to the final session model.
          const fallbackRef = parseModelSpec(finalSessionModel);
          const fe = store.getModel(fallbackRef.providerID, fallbackRef.id);
          totalAttemptCost = fe && !fe.free ? costFor(fe, tokens, 0) : 0;
        }
        const actualRef = parseModelSpec(normalizeActualModel(actualModel, modelSpec) ?? modelSpec);
        let actualEntry: ModelEntry | undefined = store.getModel(actualRef.providerID, actualRef.id);
        if (!actualEntry) {
          const reqRef = parseModelSpec(modelSpec);
          actualEntry = store.getModel(reqRef.providerID, reqRef.id);
        }
        const requestEntry = store.getModel(parseModelSpec(modelSpec).providerID, parseModelSpec(modelSpec).id);
        const free = actualEntry ? actualEntry.free : !!requestEntry?.free;
        const pricingModel = actualEntry ?? requestEntry;
        const attemptCost = totalAttemptCost;

        const verifiedPass = verify.ran && verify.ok;
        const opClass: "timeout" | "agent_error" | undefined = outcome.timedOut ? "timeout" : (outcome.code !== 0 || parsed.errors.length > 0) ? "agent_error" : undefined;
        const success = verifiedPass;
        const errorClass = success ? opClass : (opClass ?? (verify.ran ? "verify_failed" : "unverified"));
        const errorText = `${parsed.errors.join(" ")} ${outcome.stderr}`;
        // Router observability: ignore post-task idle_restore when listing serving decisions.
        const routerDecisions = store.db.all<any>("SELECT kind, provider_id, model_id, variant, outcome, reason FROM route_decisions WHERE session_id = ? ORDER BY id", [sessionID ?? ""]);
        const optDecisions = store.db.all<any>("SELECT id, profile, policy_key FROM optimization_decisions WHERE session_id = ? ORDER BY id", [sessionID ?? ""]);
        const telemetry = arm.tokonomProfile ? readTokonomTelemetry(prep.dir) : undefined;
        const modelMismatch = arm.router?.autoRouting === false ? isModelMismatch(actualModel, modelSpec) : false;
        const failureSignature = success ? undefined : classifyFailureSignature(`${verify.output}\n${outcome.stderr}`);

        const meta: Record<string, unknown> = {
          campaign: "v7", campaignId: cfg.campaignId, arm: arm.id, armName: arm.name, attempt: attemptIndex + 1,
          startModel: arm.startModel, requestedModel: modelSpec, actualModel, finalSessionModel,
          modelsServed: servedModels.map((s) => ({ model: s.modelKey, steps: s.steps, free: s.free, costUsd: Number(s.costUsd.toFixed(6)), tokens: s.tokens })),
          modelMismatch,
          tokonomProfile: arm.tokonomProfile ?? null, routerOverride, tokonomOverlay: overlay.applied ? overlay.profile : null,
          operationalIncident: !!opClass, cleanExit: !opClass, verifiedPass, lateVerifyPass: verifiedPass && outcome.timedOut,
          agentExit: outcome.code, agentTimedOut: outcome.timedOut, agentOutcome: sessionOutcome, steps: parsed.steps,
          errorEvents: parsed.errors.slice(0, 4), stderrTail: outcome.stderr.slice(-500), verifyExit: verify.exitCode,
          selfClaimSuccess: outcome.code === 0 && !outcome.timedOut && parsed.errors.length === 0,
          quotaBefore: qBefore, quotaAfter: qAfter,
          routerDecisions: routerDecisions.slice(0, 8),
          routerChosen: Array.from(new Set(routerDecisions.map((d) => `${d.provider_id}/${d.model_id}${d.variant ? "#" + d.variant : ""}:${d.kind}:${d.outcome ?? ""}`))),
          optimizationDecisions: optDecisions.length,
          tokonomTelemetry: telemetry,
          fallbackFrom: candidate.from ?? null,
          turnsPlanned: turnPrompts.length,
          turnsCompleted: turnResults.filter((t) => t.code === 0 && !t.timedOut).length,
          turnResults,
        };
        const inserted = store.insertRun({
          source: "benchmark", verified: true, runGroup,
          taskId: task.id, split: task.split, category: task.category, difficulty: task.difficulty,
          providerID: actualRef.providerID, modelID: actualRef.id, variant: actualRef.variant,
          success, evidence: (verify.ran ? `verify exit=${verify.exitCode}: ${verify.output.replace(/\s+/g, " ")}` : `no verifier output; ${outcome.stderr}`).slice(0, 1200),
          errorClass, errorDetail: outcome.stderr.slice(-600), failureSignature,
          tokensInput: tokens.input, tokensOutput: tokens.output, tokensReasoning: tokens.reasoning, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite,
          costUsd: Number(attemptCost.toFixed(6)),
          quotaDeltaRolling: qBefore && qAfter ? Math.max(0, qAfter.rolling.percent - qBefore.rolling.percent) : null,
          quotaDeltaWeekly: qBefore && qAfter ? Math.max(0, qAfter.weekly.percent - qBefore.weekly.percent) : null,
          quotaDeltaMonthly: qBefore && qAfter ? Math.max(0, qAfter.monthly.percent - qBefore.monthly.percent) : null,
          durationMs: outcome.ms, sessionID, modelRevision: (pricingModel as any)?.revision ?? undefined, repoSha: prep.repoSha, meta,
        });
        void inserted;
        const row: V7AttemptRow = {
          taskId: task.id, split: task.split, category: task.category, difficulty: task.difficulty, armId: arm.id, attempt: attemptIndex + 1,
          startModel: arm.startModel, requestedModel: modelSpec, actualModel, actualProviderID: actualRef.providerID, actualModelID: actualRef.id, actualVariant: actualRef.variant,
          finalSessionModel, modelsServed: servedModels.map((s) => ({ model: s.modelKey, steps: s.steps, free: s.free, costUsd: Number(s.costUsd.toFixed(6)), tokens: s.tokens })),
          free, success, verified: verify.ran, cleanExit: !opClass, operationalIncident: !!opClass, lateVerifyPass: verifiedPass && outcome.timedOut,
          errorClass, errorEvents: parsed.errors.slice(0, 4), costUsd: Number(attemptCost.toFixed(6)), listPriceUsd: Number(attemptCost.toFixed(6)), tokens,
          durationMs: outcome.ms, sessionID, routerDecisions: routerDecisions.length, optimizationDecisions: optDecisions.length, tokonomTelemetry: telemetry,
          quotaBefore: qBefore, quotaAfter: qAfter, verifyOutput: verify.output.slice(-400), failureSignature, fallbackFrom: candidate.from,
          turnsPlanned: turnPrompts.length, turnsCompleted: turnResults.filter((t) => t.code === 0 && !t.timedOut).length,
        };
        rows.push(row); taskRows.push(row); opts.onRow?.(row);
        log(`[${cfg.campaignId}] ${task.id} | ${arm.id} | ${actualRef.providerID}/${actualRef.id}${actualRef.variant ? "#" + actualRef.variant : ""} | ${success ? "PASS" : "FAIL"}${opClass ? ` (op=${opClass})` : ""} | ${outcome.ms}ms | $${attemptCost.toFixed(5)} | in=${tokens.input} out=${tokens.output} cacheR=${tokens.cacheRead} | try=${attemptIndex + 1}`);
        attemptIndex++;
        if (success) break;
        // Safe operational recovery only; verified quality failures are never retried as operational errors.
        if (!opClass) break;
        const action = recoveryActionForOperationalError(errorText);
        if (arm.retryOperational) {
          if (action.action === "retry_once" && triesForCandidate < 1) { triesForCandidate++; continue; }
          if (ci + 1 < chain.length && (action.action === "fallback_model" || action.action === "retry_once")) {
            const prevModel = chain[ci].model;
            ci++; triesForCandidate = 0; chain[ci].from = prevModel; continue;
          }
        }
        break;
      }
    } finally {
      const solved = taskRows.some((r) => r.success);
      taskSummaries.push({
        taskId: task.id, armId: arm.id, solved, attempts: taskRows.length,
        operationalIncidents: taskRows.filter((r) => r.operationalIncident).length,
        costUsd: Number(taskRows.reduce((s, r) => s + r.costUsd, 0).toFixed(6)),
        tokens: taskRows.reduce((t, r) => ({ input: t.input + r.tokens.input, output: t.output + r.tokens.output, reasoning: t.reasoning + r.tokens.reasoning, cacheRead: t.cacheRead + r.tokens.cacheRead, cacheWrite: t.cacheWrite + r.tokens.cacheWrite }), { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
        durationMs: taskRows.reduce((s, r) => s + r.durationMs, 0),
        modelsUsed: Array.from(new Set(taskRows.map((r) => r.actualModel))),
        errorClasses: taskRows.map((r) => r.errorClass).filter((x): x is string => !!x),
      });
      await cleanupWorkspace(prep.dir);
    }
  };

  const concurrency = Math.max(1, Math.min(8, cfg.concurrency ?? 1));
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= jobs.length) return;
      await runOne(jobs[idx]);
    }
  });
  await Promise.all(workers);

  const quotaEnd = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
  const activeSessionEnd = service && activeSessionID ? await service.getSession(activeSessionID).then((i) => i?.tokens ?? null).catch(() => null) : null;
  const finishedAt = new Date().toISOString();

  const armSummaries: V7ArmSummary[] = arms.map((arm) => {
    const ts = taskSummaries.filter((t) => t.armId === arm.id);
    const rs = rows.filter((r) => r.armId === arm.id);
    const solved = ts.filter((t) => t.solved).length;
    const listPriceUsd = Number(rs.reduce((s, r) => s + r.costUsd, 0).toFixed(6));
    const tokensInput = rs.reduce((s, r) => s + r.tokens.input, 0);
    const tokensOutput = rs.reduce((s, r) => s + r.tokens.output, 0);
    const tokensReasoning = rs.reduce((s, r) => s + r.tokens.reasoning, 0);
    const cacheRead = rs.reduce((s, r) => s + r.tokens.cacheRead, 0);
    const cacheWrite = rs.reduce((s, r) => s + r.tokens.cacheWrite, 0);
    return {
      armId: arm.id, name: arm.name, tasks: ts.length, solved, passRate: ts.length ? solved / ts.length : 0,
      cleanExitTasks: ts.filter((t) => t.operationalIncidents === 0).length,
      operationalIncidents: rs.filter((r) => r.operationalIncident).length,
      operationalTasks: ts.filter((t) => t.operationalIncidents > 0).length,
      listPriceUsd, effectiveListPricePerSolvedUsd: solved ? Number((listPriceUsd / solved).toFixed(6)) : null,
      tokensInput, tokensOutput, tokensReasoning, cacheRead, cacheWrite, totalTokens: tokensInput + tokensOutput + tokensReasoning + cacheRead + cacheWrite,
      avgDurationMs: rs.length ? Math.round(rs.reduce((s, r) => s + r.durationMs, 0) / rs.length) : 0,
      modelsUsed: Array.from(new Set(rs.map((r) => r.actualModel))),
      tokonomEvents: rs.reduce((s, r) => s + (Number((r.tokonomTelemetry as any)?.events ?? 0) || 0), 0),
      routerDecisions: rs.reduce((s, r) => s + r.routerDecisions, 0),
    };
  });

  const notes = [
    "V7 campaign: real OpenCode sessions on deterministic hidden-verifier tasks. Every attempt row stays in cost accounting (failed/fallback/retry attempts included).",
    "Quality truth = hidden verifier result. Operational incidents (timeout/agent/provider error) are reported separately and never erase a verified pass; unverified/verify-failed rows remain failures.",
    "List-price cost is computed from actual session model (after router enforcement) and measured session tokens; free models cost $0 list price. This is not real Go allowance; real allowance is read from meter snapshots before/after each attempt (integer percent resolution).",
    "Holdout rows are excluded from router learning stats by store.stats/variantStats unless explicitly requested; dev/validation rows may train the router.",
    "No production config, active user session, or original Tokonom project was modified; Tokonom overlays come only from the isolated lab copy.",
  ];
  store.audit("v7_campaign_complete", { campaignId: cfg.campaignId, runPrefix, startedAt, finishedAt, arms: armSummaries.map((a) => ({ id: a.armId, tasks: a.tasks, solved: a.solved, listPriceUsd: a.listPriceUsd, operationalIncidents: a.operationalIncidents })) });
  try { store.recomputeUniqueSolves(); } catch {}
  return {
    campaignId: cfg.campaignId, runPrefix, startedAt, finishedAt,
    config: { tasksDir: cfg.tasksDir, split: cfg.split, taskIds: cfg.taskIds, tokonomDir: cfg.tokonomDir, timeoutScale, arms: arms.map((a) => a.id) },
    quotaStart, quotaEnd,
    activeSession: activeSessionID ? { id: activeSessionID, tokensStart: activeSessionStart, tokensEnd: activeSessionEnd } : null,
    rows, tasks: taskSummaries, arms: armSummaries, notes,
  };
}

/** Load a campaign config JSON (arms + tasks settings). CLI flags can override tasksDir/split/taskIds/tokonomDir. */
export function loadV7Config(file: string): V7CampaignConfig {
  const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
  if (!Array.isArray(raw.arms) || !raw.arms.length) throw new Error(`V7 config ${file} must contain non-empty arms[]`);
  const arms: V7Arm[] = raw.arms.map((a: any) => {
    if (!a.id || !a.startModel || !a.agent) throw new Error(`Invalid arm in ${file}: missing id/startModel/agent`);
    return {
      id: String(a.id), name: String(a.name ?? a.id), startModel: String(a.startModel), agent: String(a.agent),
      tokonomProfile: a.tokonomProfile ?? null, router: a.router ?? { autoRouting: false, privacy: "synthetic" },
      categoryOverrides: a.categoryOverrides && typeof a.categoryOverrides === "object" ? a.categoryOverrides : undefined,
      fallbackModels: Array.isArray(a.fallbackModels) ? a.fallbackModels.map(String) : undefined,
      retryOperational: !!a.retryOperational, extraEnv: a.extraEnv ?? undefined,
    };
  });
  return {
    campaignId: String(raw.campaignId ?? `c${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`),
    arms, tasksDir: String(raw.tasksDir ?? "bench/suite-v2/tasks"),
    split: raw.split, taskIds: Array.isArray(raw.taskIds) ? raw.taskIds.map(String) : undefined,
    timeoutScale: typeof raw.timeoutScale === "number" ? raw.timeoutScale : 1.5,
    tokonomDir: raw.tokonomDir ? String(raw.tokonomDir) : undefined,
    concurrency: typeof raw.concurrency === "number" ? raw.concurrency : 1,
    maxAttemptsPerTask: typeof raw.maxAttemptsPerTask === "number" ? raw.maxAttemptsPerTask : 3,
  };
}
