/**
 * V9 real-call campaign runner.
 * Adds harness-level multi-phase execution to measure free-first + verifier-gated surgical paid
 * escalation (incremental cost) against full-solve baselines. Every phase's tokens/cost are kept
 * in the single per-task DB row meta.phases and summed into costUsd (failed attempts included).
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterStore } from "../core/store.ts";
import type { OpenCodeService } from "../core/service.ts";
import type { ModelEntry } from "../core/types.ts";
import { costFor } from "../core/quota.ts";
import { parseModelSpec } from "../core/util.ts";
import { classifyFailureSignature } from "../core/recovery.ts";
import { isModelMismatch, normalizeActualModel } from "../core/failureAnalysis.ts";
import { cleanupWorkspace, loadTasks, prepareWorkspace, runVerifier, type TaskSpec } from "./tasks.ts";

export interface V9PhaseSpec {
  id: string;
  model: string;
  agent?: string;
  /** task: original prompt (and multi-turn turns); surgical_repair: failing-check repair prompt; full_resolve: fresh full task with failure context. */
  promptTemplate?: "task" | "surgical_repair" | "full_resolve";
  /** Optional max seconds override factor relative to task.timeoutSec. */
  timeoutScale?: number;
}

export interface V9Arm {
  id: string;
  name: string;
  startModel: string;
  agent: string;
  router: Record<string, unknown>;
  categoryOverrides?: Record<string, Record<string, unknown>>;
  phases?: V9PhaseSpec[];
  extraEnv?: Record<string, string>;
}

export interface V9CampaignConfig {
  campaignId: string;
  arms: V9Arm[];
  tasksDir: string;
  split?: "dev" | "validation" | "holdout" | "all";
  taskIds?: string[];
  timeoutScale?: number;
  concurrency?: number;
  maxAttemptsPerTask?: number;
  runPrefix?: string;
}

export interface V9PhaseRow {
  phaseId: string;
  requestedModel: string;
  agent: string;
  modelsServed: Array<{ model: string; steps: number; free: boolean; costUsd: number; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } }>;
  actualModel: string;
  finalSessionModel: string;
  free: boolean;
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  durationMs: number;
  verified: boolean;
  verifyExit: number;
  verifyOutput: string;
  operationalIncident: boolean;
  errorClass?: string;
  errorEvents: string[];
  notes: string[];
  sessionID?: string;
}

export interface V9AttemptRow {
  taskId: string;
  split: string;
  category: string;
  difficulty: number;
  armId: string;
  runGroup: string;
  success: boolean;
  verified: boolean;
  operationalIncident: boolean;
  errorClass?: string;
  actualModel: string;
  actualProviderID: string;
  actualModelID: string;
  actualVariant?: string;
  free: boolean;
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  durationMs: number;
  sessionID?: string;
  phases: V9PhaseRow[];
  turnsPlanned?: number;
  turnsCompleted?: number;
  verifyOutput: string;
  failureSignature?: string;
  quotaBefore?: any;
  quotaAfter?: any;
  meta: Record<string, unknown>;
}

export interface V9ArmSummary {
  armId: string; name: string; tasks: number; solved: number; passRate: number;
  listPriceUsd: number; listPricePerSolvedUsd: number | null; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  operationalIncidents: number; operationalTasks: number; phasesExecuted: number; tasksWithPaidEscalation: number;
  paidPhaseCostUsd: number; freePhaseCostUsd: number; avgDurationMs: number; modelsUsed: string[];
}

export interface V9CampaignResult {
  campaignId: string; runPrefix: string; startedAt: string; finishedAt: string;
  config: { tasksDir: string; split?: string; taskIds?: string[]; timeoutScale: number; arms: string[] };
  quotaStart: any; quotaEnd: any;
  activeSession?: { id: string; tokensStart: any; tokensEnd: any } | null;
  rows: V9AttemptRow[]; arms: V9ArmSummary[]; notes: string[];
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
    const child = spawn(bin, args, { cwd: opts.cwd, env: { ...process.env, ...(opts.env ?? {}), MODEL_ROUTER_BENCH: "1" }, shell: !!opts.shell, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = ""; let stderr = ""; let done = false;
    const finish = (code: number, timedOut: boolean) => { if (done) return; done = true; clearTimeout(timer); resolvePromise({ code, stdout, stderr, timedOut, ms: Date.now() - started }); };
    const timer = setTimeout(() => { try { if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); else child.kill("SIGKILL"); } catch {} finish(-1, true); }, opts.timeoutMs);
    child.stdout.on("data", (d) => { stdout += String(d); if (stdout.length > 2_000_000) stdout = stdout.slice(-1_500_000); });
    child.stderr.on("data", (d) => { stderr += String(d); if (stderr.length > 200_000) stderr = stderr.slice(-150_000); });
    child.on("error", (err) => { stderr += String(err); finish(-1, false); });
    child.on("close", (code) => finish(code ?? -1, false));
  });
}

function zeroTokens() { return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }; }
function addTokens(a: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }, b: typeof a) {
  a.input += b.input; a.output += b.output; a.reasoning += b.reasoning; a.cacheRead += b.cacheRead; a.cacheWrite += b.cacheWrite; return a;
}

function parseRunEvents(stdout: string): { sessionID?: string; tokens: ReturnType<typeof zeroTokens>; steps: number; errors: string[]; lastText: string } {
  const out: any = { tokens: zeroTokens(), steps: 0, errors: [], lastText: "" };
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim(); if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      if (typeof ev.sessionID === "string") out.sessionID = ev.sessionID;
      if (ev.type === "step_finish" && ev.part) {
        const tk = ev.part.tokens ?? {}; const cache = tk.cache ?? {};
        out.tokens.input += Number(tk.input ?? 0); out.tokens.output += Number(tk.output ?? 0); out.tokens.reasoning += Number(tk.reasoning ?? 0);
        out.tokens.cacheRead += Number(cache.read ?? 0); out.tokens.cacheWrite += Number(cache.write ?? 0); out.steps++;
      }
      if (ev.type === "text" && ev.part && typeof ev.part.text === "string") out.lastText = ev.part.text;
      if (ev.type === "error") out.errors.push(String(ev.error?.message ?? JSON.stringify(ev.error ?? {})).slice(0, 300));
      if (ev.error && ev.type !== "error") out.errors.push(String(ev.error?.message ?? ev.error).slice(0, 300));
    } catch { /* ignore non-JSON */ }
  }
  return out;
}

function quotaSnapshot(limits: any): any {
  const g = limits?.go; if (!g) return null;
  return { rolling: { percent: Number(g.rolling?.percent ?? 0), resetsAt: g.rolling?.resetsAt ?? null, limited: !!g.rolling?.limited }, weekly: { percent: Number(g.weekly?.percent ?? 0), resetsAt: g.weekly?.resetsAt ?? null, limited: !!g.weekly?.limited }, monthly: { percent: Number(g.monthly?.percent ?? 0), resetsAt: g.monthly?.resetsAt ?? null, limited: !!g.monthly?.limited }, capturedAt: Date.now() };
}

function surgicalPrompt(task: TaskSpec, previousVerifyOutput: string, previousPhase: V9PhaseRow | undefined): string {
  const clean = String(previousVerifyOutput ?? "").replace(/\r/g, "").slice(-2200);
  const lastText = previousPhase ? previousPhase.notes.filter((n) => n.startsWith("lastText:")).map((n) => n.slice(9)).join("\n").slice(-1200) : "";
  return [
    "A previous attempt to solve this task failed the hidden verifier. This is a SURGICAL REPAIR step: fix only the failing checks below; do not rewrite unrelated passing code or tests.",
    "",
    `Task title: ${task.title}`,
    `Original task (for context): ${task.prompt.slice(0, 1800)}`,
    lastText ? `\nPrevious assistant summary (may be incomplete):\n${lastText}` : "",
    "",
    "Failing verifier output:",
    clean || "(no verifier output captured)",
    "",
    "Make the smallest correct edit in the current workspace so the verifier passes, then finish with a concise summary.",
  ].join("\n");
}

function fullResolvePrompt(task: TaskSpec, previousVerifyOutput: string): string {
  return [
    "A previous attempt failed verification. Re-solve the task in the current workspace from scratch if necessary.",
    "",
    task.prompt,
    "",
    "Previous failing verifier output (for debugging):",
    String(previousVerifyOutput ?? "").slice(-1200),
  ].join("\n");
}

function selectArms(all: V9Arm[], requested?: string[]): V9Arm[] {
  if (!requested?.length) return all;
  const ids = new Set(requested);
  const out = all.filter((a) => ids.has(a.id));
  const missing = requested.filter((id) => !out.some((a) => a.id === id));
  if (missing.length) throw new Error(`Unknown arm id(s): ${missing.join(", ")} (available: ${all.map((a) => a.id).join(", ")})`);
  return out;
}

function modelKeyOf(providerID: string, id: string, variant?: string): string { return `${providerID}/${id}${variant ? "#" + variant : ""}`; }

export async function runV9Campaign(cfg: V9CampaignConfig, opts: {
  store: RouterStore; service: OpenCodeService | null; armFilter?: string[]; runPrefix?: string; onProgress?: (line: string) => void; onRow?: (row: V9AttemptRow) => void;
}): Promise<V9CampaignResult> {
  const { store, service } = opts;
  const log = opts.onProgress ?? (() => undefined);
  const startedAt = new Date().toISOString();
  const runPrefix = opts.runPrefix ?? cfg.runPrefix ?? `v9-${cfg.campaignId}`;
  const arms = selectArms(cfg.arms, opts.armFilter);
  const timeoutScale = cfg.timeoutScale ?? 1.5;
  const opencode = findOpencode();
  let tasks = await loadTasks(cfg.tasksDir);
  if (cfg.split && cfg.split !== "all") tasks = tasks.filter((t) => t.split === cfg.split);
  if (cfg.taskIds?.length) { const want = new Set(cfg.taskIds); tasks = tasks.filter((t) => want.has(t.id)); }
  if (!tasks.length) throw new Error("No tasks matched V9 campaign configuration");
  if (!arms.length) throw new Error("No arms selected");
  const quotaStart = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
  const activeSessionID = process.env.OPENCODE_SESSION_ID ?? null;
  const activeSessionStart = service && activeSessionID ? await service.getSession(activeSessionID).then((i) => i?.tokens ?? null).catch(() => null) : null;

  const rows: V9AttemptRow[] = [];
  const jobs: Array<{ task: TaskSpec; arm: V9Arm }> = [];
  for (const arm of arms) for (const task of tasks) jobs.push({ task, arm });
  let jobIndex = 0;

  const runOne = async (job: { task: TaskSpec; arm: V9Arm }): Promise<void> => {
    const { task, arm } = job;
    const runGroup = `${runPrefix}-${arm.id}`;
    const prep = await prepareWorkspace(task, { label: `v9-${arm.id}-${task.id}` });
    const phasesSpec: V9PhaseSpec[] = arm.phases?.length ? arm.phases : [{ id: "single", model: arm.startModel, agent: arm.agent, promptTemplate: "task" }];
    const phaseRows: V9PhaseRow[] = [];
    const meta: Record<string, unknown> = { campaign: "v9", campaignId: cfg.campaignId, arm: arm.id, armName: arm.name, phases: phasesSpec.map((x) => x.id), attempt: 1 };
    let lastVerifyOutput = "";
    let finalRow: V9AttemptRow | undefined;
    try {
      const routerOverride = { privacy: "synthetic", ...(arm.router ?? {}), ...(arm.categoryOverrides?.[task.category] ?? {}) };
      writeFileSync(join(prep.dir, ".model-router.json"), JSON.stringify(routerOverride, null, 2) + "\n", "utf8");
      const qBefore = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
      let prevPhaseRow: V9PhaseRow | undefined;
      let previousSessionID: string | undefined;

      for (let pi = 0; pi < phasesSpec.length; pi++) {
        const phase = phasesSpec[pi];
        const template = phase.promptTemplate ?? (pi === 0 ? "task" : "full_resolve");
        const agent = phase.agent ?? arm.agent;
        const timeoutMs = Math.round(task.timeoutSec * timeoutScale * (phase.timeoutScale ?? 1) * 1000);
        const isTaskTurns = template === "task" && task.turns?.length;
        const firstPrompt = template === "task" ? task.prompt : template === "surgical_repair" ? surgicalPrompt(task, lastVerifyOutput, prevPhaseRow) : fullResolvePrompt(task, lastVerifyOutput);
        // Build prompt sequence (multi-turn tasks use all turns in phase 1; repair prompts are single-step).
        const prompts: string[] = template === "task" && task.turns?.length ? [...task.turns] : [firstPrompt];
        const phaseTokens = zeroTokens();
        const phaseErrors: string[] = [];
        let phaseLastText = "";
        let phaseSteps = 0;
        let phaseTimedOut = false;
        let phaseCode = 0;
        let phaseStderr = "";
        let phaseDuration = 0;
        let phaseSessionID: string | undefined;
        let phaseParsed: ReturnType<typeof parseRunEvents> | undefined;
        for (let ti = 0; ti < prompts.length; ti++) {
          const args = ["run", "--format", "json", "--auto", "--archived", "--model", phase.model, "--agent", agent,
            ...(ti === 0 ? ["--title", `v9:${cfg.campaignId}:${arm.id}:${task.id}:${phase.id}`] : ["--session", phaseSessionID ?? ""]),
            prompts[ti]];
          let o: { code: number; stdout: string; stderr: string; timedOut: boolean; ms: number };
          try { o = await spawnCollect(opencode.bin, args, { cwd: prep.dir, timeoutMs, shell: opencode.shell, env: arm.extraEnv }); }
          catch (error: any) { o = { code: -1, stdout: "", stderr: String(error), timedOut: false, ms: 0 }; }
          const pr = parseRunEvents(o.stdout);
          phaseParsed = pr;
          phaseDuration += o.ms; phaseCode = o.code; phaseStderr = [phaseStderr, o.stderr].filter(Boolean).join("\n").slice(-150_000); phaseTimedOut = phaseTimedOut || o.timedOut;
          addTokens(phaseTokens, pr.tokens); phaseSteps += pr.steps; phaseErrors.push(...pr.errors); if (pr.lastText) phaseLastText = pr.lastText;
          if (pr.sessionID) phaseSessionID = pr.sessionID;
          if (o.timedOut || o.code !== 0) break;
          if (ti + 1 < prompts.length && !phaseSessionID) { phaseErrors.push("multi-turn aborted: no sessionID from turn " + (ti + 1)); phaseCode = -1; break; }
        }
        const parsed = phaseParsed ?? parseRunEvents("");
        let finalSessionModel = phase.model;
        let tokens = { ...phaseTokens };
        let sessionOutcome = "";
        if (service && phaseSessionID) {
          const info = await service.getSession(phaseSessionID).catch(() => null);
          if (info) {
            if (info.model) finalSessionModel = modelKeyOf(info.model.providerID, info.model.id, info.model.variant);
            if (info.tokens) tokens = { input: Number(info.tokens.input ?? 0), output: Number(info.tokens.output ?? 0), reasoning: Number(info.tokens.reasoning ?? 0), cacheRead: Number(info.tokens.cache?.read ?? 0), cacheWrite: Number(info.tokens.cache?.write ?? 0) };
            sessionOutcome = String(info.outcome ?? "");
          }
        }
        if (sessionOutcome === "failed" && !phaseErrors.length) phaseErrors.push("session outcome failed");
        const ctxItems = service && phaseSessionID ? await service.getSessionContext(phaseSessionID).catch(() => []) : [];
        // ANSWER.md extraction for tasks that rely on final answer files.
        try {
          const assistants = (ctxItems as any[]).filter((i) => i?.type === "assistant" && Array.isArray(i.content));
          const withText = assistants.filter((a) => a.content.some((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.trim()));
          const chosen = [...withText].reverse().find((a) => a.finish === "stop") ?? withText[withText.length - 1];
          const answerText = chosen ? chosen.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n") : (parsed.lastText ?? "");
          if (answerText && String(answerText).trim()) writeFileSync(join(prep.dir, "ANSWER.md"), String(answerText), "utf8");
        } catch { /* best effort */ }
        const verify = await runVerifier(task, prep.dir);
        lastVerifyOutput = verify.output;
        const servedMap = new Map<string, { providerID: string; modelID: string; variant?: string; modelKey: string; steps: number; tokens: ReturnType<typeof zeroTokens>; free: boolean; costUsd: number }>();
        for (const item of ctxItems as any[]) {
          if (item?.type !== "assistant" || !item?.model?.providerID || !item?.model?.id) continue;
          const m = item.model; const key = modelKeyOf(m.providerID, m.id, m.variant);
          const cur = servedMap.get(key) ?? { providerID: m.providerID, modelID: m.id, variant: m.variant, modelKey: key, steps: 0, tokens: zeroTokens(), free: false, costUsd: 0 };
          const tk = item.tokens ?? {}; cur.steps += 1;
          cur.tokens.input += Number(tk.input ?? 0); cur.tokens.output += Number(tk.output ?? 0); cur.tokens.reasoning += Number(tk.reasoning ?? 0); cur.tokens.cacheRead += Number(tk.cache?.read ?? 0); cur.tokens.cacheWrite += Number(tk.cache?.write ?? 0);
          servedMap.set(key, cur);
        }
        let servedModels = Array.from(servedMap.values());
        const ctxSum = servedModels.reduce((t, s) => addTokens(t, s.tokens), zeroTokens());
        if (ctxSum.input + ctxSum.output + ctxSum.reasoning + ctxSum.cacheRead + ctxSum.cacheWrite > 0) tokens = ctxSum;
        let phaseCost = 0;
        for (const s of servedModels) {
          const entry = store.getModel(s.providerID, s.modelID);
          s.free = !!entry?.free; s.costUsd = entry && !s.free ? costFor(entry, s.tokens, 0) : 0; phaseCost += s.costUsd;
        }
        servedModels.sort((a, b) => b.costUsd - a.costUsd || (b.tokens.input + b.tokens.output + b.tokens.cacheRead) - (a.tokens.input + a.tokens.output + a.tokens.cacheRead));
        let primarySpec = servedModels[0]?.modelKey ?? finalSessionModel;
        if (!servedModels.length) {
          const ref = parseModelSpec(finalSessionModel); const fe = store.getModel(ref.providerID, ref.id);
          phaseCost = fe && !fe.free ? costFor(fe, tokens, 0) : 0;
        }
        const actualRef = parseModelSpec(normalizeActualModel(primarySpec, phase.model) ?? phase.model);
        let actualEntry: ModelEntry | undefined = store.getModel(actualRef.providerID, actualRef.id);
        if (!actualEntry) { const rq = parseModelSpec(phase.model); actualEntry = store.getModel(rq.providerID, rq.id); }
        const reqParsed = parseModelSpec(phase.model);
        const requestEntry = store.getModel(reqParsed.providerID, reqParsed.id);
        const free = actualEntry ? actualEntry.free : !!requestEntry?.free;
        const verifiedPass = verify.ran && verify.ok;
        const opClass: "timeout" | "agent_error" | undefined = phaseTimedOut ? "timeout" : (phaseCode !== 0 || phaseErrors.length > 0) ? "agent_error" : undefined;
        const errorClass = verifiedPass ? opClass : (opClass ?? (verify.ran ? "verify_failed" : "unverified"));
        const notes: string[] = [];
        if (phaseLastText) notes.push("lastText:" + phaseLastText.slice(-1500));
        const prow: V9PhaseRow = {
          phaseId: phase.id, requestedModel: phase.model, agent,
          modelsServed: servedModels.map((s) => ({ model: s.modelKey, steps: s.steps, free: s.free, costUsd: Number(s.costUsd.toFixed(6)), tokens: s.tokens })),
          actualModel: primarySpec, finalSessionModel, free, costUsd: Number(phaseCost.toFixed(6)), tokens, durationMs: phaseDuration,
          verified: verifiedPass, verifyExit: verify.exitCode, verifyOutput: verify.output.slice(-1200),
          operationalIncident: !!opClass, ...(errorClass ? { errorClass } : {}), errorEvents: phaseErrors.slice(0, 4), notes,
          ...(phaseSessionID ? { sessionID: phaseSessionID } : {}),
        };
        phaseRows.push(prow);
        prevPhaseRow = prow;
        if (phaseSessionID) previousSessionID = phaseSessionID;
        log(`[${cfg.campaignId}] ${task.id} | ${arm.id}/${phase.id} | ${prow.actualModel} | ${verifiedPass ? "PASS" : "FAIL"}${opClass ? ` (op=${opClass})` : ""} | ${phaseDuration}ms | $${phaseCost.toFixed(5)}`);
        if (verifiedPass) break;
      }
      const qAfter = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
      const last = phaseRows[phaseRows.length - 1];
      const success = phaseRows.some((p) => p.verified);
      const totalCost = phaseRows.reduce((a, p) => a + p.costUsd, 0);
      const totalTokens = phaseRows.reduce((t, p) => addTokens(t, p.tokens), zeroTokens());
      const totalDuration = phaseRows.reduce((a, p) => a + p.durationMs, 0);
      const sessIDs = phaseRows.map((p) => p.sessionID).filter(Boolean);
      const sessionID = last?.sessionID ?? previousSessionID ?? sessIDs[sessIDs.length - 1];
      const operationalIncident = phaseRows.some((p) => p.operationalIncident);
      const anyOpTimeout = phaseRows.some((p) => p.errorClass === "timeout");
      const errorClass = success ? (operationalIncident ? (anyOpTimeout ? "timeout" : "agent_error") : undefined) : (last?.errorClass ?? "verify_failed");
      const lastPhase = last;
      const failureSignature = success ? undefined : classifyFailureSignature(`${lastVerifyOutput}\n${phaseRows.map((p) => p.errorEvents.join(" ")).join(" ")}`);
      const paidPhases = phaseRows.filter((p) => !p.free);
      const freePhases = phaseRows.filter((p) => p.free);
      Object.assign(meta, {
        operationalIncident, cleanExit: !operationalIncident, verifiedPass: success, agentTimeout: phaseRows.some((p) => p.errorClass === "timeout"),
        phaseDetails: phaseRows.map((p) => ({ phaseId: p.phaseId, requestedModel: p.requestedModel, actualModel: p.actualModel, free: p.free, costUsd: p.costUsd, tokens: p.tokens, verified: p.verified, errorClass: p.errorClass ?? null, operationalIncident: p.operationalIncident, durationMs: p.durationMs })),
        freePhaseCostUsd: Number(freePhases.reduce((a, p) => a + p.costUsd, 0).toFixed(6)),
        paidPhaseCostUsd: Number(paidPhases.reduce((a, p) => a + p.costUsd, 0).toFixed(6)),
        phasesExecuted: phaseRows.length, escalatedToPaid: paidPhases.length > 0,
        routerOverride, modelMismatch: arm.router?.autoRouting === false ? phaseRows.map((p) => isModelMismatch(p.actualModel, p.requestedModel)) : [],
        quotaBefore: qBefore, quotaAfter: qAfter, turnsPlanned: task.turns?.length ?? 1, turnResults: [],
        surgicalPromptUsed: phasesSpec.some((x) => x.promptTemplate === "surgical_repair") && phaseRows.some((p) => p.phaseId === phasesSpec.find((x) => x.promptTemplate === "surgical_repair")?.id),
      });
      const finalRef = parseModelSpec(normalizeActualModel(lastPhase?.actualModel ?? arm.startModel, arm.startModel) ?? arm.startModel);
      const row: V9AttemptRow = {
        taskId: task.id, split: task.split, category: task.category, difficulty: task.difficulty, armId: arm.id, runGroup, success, verified: true, operationalIncident,
        ...(errorClass ? { errorClass } : {}), actualModel: lastPhase?.actualModel ?? arm.startModel, actualProviderID: finalRef.providerID, actualModelID: finalRef.id, ...(finalRef.variant ? { actualVariant: finalRef.variant } : {}),
        free: lastPhase?.free ?? false, costUsd: Number(totalCost.toFixed(6)), tokens: totalTokens, durationMs: totalDuration, ...(sessionID ? { sessionID } : {}),
        phases: phaseRows, ...(task.turns?.length ? { turnsPlanned: task.turns.length, turnsCompleted: success ? task.turns.length : 0 } : {}),
        verifyOutput: lastVerifyOutput.slice(-800), ...(failureSignature ? { failureSignature } : {}), quotaBefore: qBefore, quotaAfter: qAfter, meta,
      };
      const inserted = store.insertRun({
        source: "benchmark", verified: true, runGroup, taskId: task.id, split: task.split, category: task.category, difficulty: task.difficulty,
        providerID: row.actualProviderID, modelID: row.actualModelID, variant: row.actualVariant, success, evidence: (lastPhase?.verifyOutput ?? "").replace(/\s+/g, " ").slice(0, 1000),
        errorClass, errorDetail: phaseRows.map((p) => p.errorEvents.join(" ")).join(" ").slice(-600), failureSignature,
        tokensInput: row.tokens.input, tokensOutput: row.tokens.output, tokensReasoning: row.tokens.reasoning, cacheRead: row.tokens.cacheRead, cacheWrite: row.tokens.cacheWrite,
        costUsd: row.costUsd,
        quotaDeltaRolling: qBefore && qAfter ? Math.max(0, qAfter.rolling.percent - qBefore.rolling.percent) : null,
        quotaDeltaWeekly: qBefore && qAfter ? Math.max(0, qAfter.weekly.percent - qBefore.weekly.percent) : null,
        quotaDeltaMonthly: qBefore && qAfter ? Math.max(0, qAfter.monthly.percent - qBefore.monthly.percent) : null,
        durationMs: totalDuration, sessionID, modelRevision: store.getModel(row.actualProviderID, row.actualModelID)?.revision ?? undefined, repoSha: prep.repoSha, meta,
      });
      void inserted;
      finalRow = row;
      rows.push(row); opts.onRow?.(row);
    } catch (error: any) {
      const opRow: V9AttemptRow = {
        taskId: task.id, split: task.split, category: task.category, difficulty: task.difficulty, armId: arm.id, runGroup, success: false, verified: true, operationalIncident: true, errorClass: "agent_error",
        actualModel: arm.startModel, actualProviderID: parseModelSpec(arm.startModel).providerID, actualModelID: parseModelSpec(arm.startModel).id, free: false, costUsd: 0, tokens: zeroTokens(), durationMs: 0, phases: phaseRows,
        verifyOutput: String(error?.message ?? error).slice(-800), meta: { ...meta, harnessError: String(error?.message ?? error) },
      };
      rows.push(opRow); opts.onRow?.(opRow);
      log(`[${cfg.campaignId}] ${task.id} | ${arm.id} | HARNESS ERROR: ${String(error?.message ?? error).slice(0, 200)}`);
    } finally {
      await cleanupWorkspace(prep.dir);
    }
    void finalRow;
  };

  // Simple bounded concurrency worker pool.
  const concurrency = Math.max(1, cfg.concurrency ?? 3);
  const worker = async () => {
    while (true) {
      const my = jobIndex++;
      if (my >= jobs.length) return;
      await runOne(jobs[my]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

  const quotaEnd = service ? quotaSnapshot(await service.getUsageLimits().catch(() => null)) : null;
  const activeSessionEnd = service && activeSessionID ? await service.getSession(activeSessionID).then((i) => i?.tokens ?? null).catch(() => null) : null;

  const armSummaries: V9ArmSummary[] = arms.map((arm) => {
    const rs = rows.filter((r) => r.armId === arm.id);
    const solved = rs.filter((r) => r.success).length;
    const tokens = rs.reduce((t, r) => addTokens(t, r.tokens), zeroTokens());
    const listCost = rs.reduce((a, r) => a + r.costUsd, 0);
    const phases = rs.flatMap((r) => r.phases);
    const paidCost = phases.filter((p) => !p.free).reduce((a, p) => a + p.costUsd, 0);
    const freeCost = phases.filter((p) => p.free).reduce((a, p) => a + p.costUsd, 0);
    const models = Array.from(new Set(rs.flatMap((r) => r.phases.flatMap((p) => p.modelsServed.map((s) => s.model)).concat([r.actualModel]))));
    return {
      armId: arm.id, name: arm.name, tasks: rs.length, solved, passRate: rs.length ? Number((solved / rs.length).toFixed(4)) : 0,
      listPriceUsd: Number(listCost.toFixed(6)), listPricePerSolvedUsd: solved ? Number((listCost / solved).toFixed(6)) : null, tokens,
      operationalIncidents: rs.filter((r) => r.operationalIncident).length, operationalTasks: rs.filter((r) => r.operationalIncident).length,
      phasesExecuted: phases.length, tasksWithPaidEscalation: rs.filter((r) => r.phases.length > 1 && r.phases.some((p) => !p.free)).length,
      paidPhaseCostUsd: Number(paidCost.toFixed(6)), freePhaseCostUsd: Number(freeCost.toFixed(6)),
      avgDurationMs: rs.length ? Math.round(rs.reduce((a, r) => a + r.durationMs, 0) / rs.length) : 0, modelsUsed: models,
    };
  });
  const result: V9CampaignResult = {
    campaignId: cfg.campaignId, runPrefix, startedAt, finishedAt: new Date().toISOString(),
    config: { tasksDir: cfg.tasksDir, split: cfg.split, taskIds: cfg.taskIds, timeoutScale, arms: arms.map((a) => a.id) },
    quotaStart, quotaEnd,
    activeSession: activeSessionID ? { id: activeSessionID, tokensStart: activeSessionStart, tokensEnd: activeSessionEnd } : null,
    rows, arms: armSummaries,
    notes: [
      "All attempts/phases remain in per-task costUsd and meta.phaseDetails; failed attempts are never dropped.",
      "Costs are list-price proxies from measured tokens; free model calls have $0 list-price cost but may consume provider latency/quota.",
      "Harness-level surgical escalation is measured as the paid phase cost; full-solve baseline cost is the single-phase paid arm on the same task.",
      `Run group prefix: ${runPrefix}; each arm has its own runGroup (v9 rows carry source=benchmark, verified=1).`,
    ],
  };
  return result;
}

export function loadV9Config(file: string): V9CampaignConfig {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!raw.campaignId || !Array.isArray(raw.arms) || !raw.tasksDir) throw new Error("V9 config requires campaignId, tasksDir, arms[]");
  const arms: V9Arm[] = raw.arms.map((a: any, i: number) => ({
    id: String(a.id ?? `arm${i + 1}`), name: String(a.name ?? a.id ?? `Arm ${i + 1}`), startModel: String(a.startModel ?? a.phases?.[0]?.model ?? "opencode-go/subq-savant-1.4-free#high"),
    agent: String(a.agent ?? "build"), router: a.router ?? { autoRouting: false, privacy: "synthetic" },
    ...(a.categoryOverrides && typeof a.categoryOverrides === "object" ? { categoryOverrides: a.categoryOverrides } : {}),
    ...(Array.isArray(a.phases) && a.phases.length ? { phases: a.phases.map((p: any) => ({ id: String(p.id ?? "phase"), model: String(p.model), agent: p.agent ? String(p.agent) : undefined, promptTemplate: p.promptTemplate ?? "task", ...(typeof p.timeoutScale === "number" ? { timeoutScale: p.timeoutScale } : {}) })) } : {}),
    ...(a.extraEnv && typeof a.extraEnv === "object" ? { extraEnv: a.extraEnv } : {}),
  }));
  return { campaignId: String(raw.campaignId), tasksDir: String(raw.tasksDir), split: raw.split, taskIds: Array.isArray(raw.taskIds) ? raw.taskIds.map(String) : undefined, timeoutScale: Number(raw.timeoutScale ?? 1.5), concurrency: Number(raw.concurrency ?? 3), maxAttemptsPerTask: 1, runPrefix: raw.runPrefix ? String(raw.runPrefix) : undefined, arms };
}
