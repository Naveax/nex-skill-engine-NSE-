/**
 * V10 real-call runtime (WP72+): official OpenCode service session API with strict safety guards.
 *
 * Every call records requested/actual model, lineage, role, tokens, latency phases, server/list
 * cost, response hash, session id and safety checks. Workspaces are always isolated with a
 * project override (`autoRouting:false`, `privacy:"synthetic"`) and free-model calls are
 * rejected/flagged if the server serves any other (especially paid) model. Never touches
 * protected user sessions.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { OpenCodeService } from "../service.ts";
import type { RouterStore } from "../store.ts";
import { costFor } from "../quota.ts";
import { formatModelSpec, parseModelSpec, sha256 } from "../util.ts";

export interface TokenCounts {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export function zeroTokens(): TokenCounts {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addTokens(target: TokenCounts, add: Partial<TokenCounts>): TokenCounts {
  target.input += Number(add.input ?? 0);
  target.output += Number(add.output ?? 0);
  target.reasoning += Number(add.reasoning ?? 0);
  target.cacheRead += Number(add.cacheRead ?? 0);
  target.cacheWrite += Number(add.cacheWrite ?? 0);
  return target;
}

export function tokensOf(raw: any): TokenCounts {
  const tk = raw ?? {};
  const cache = tk.cache ?? {};
  return {
    input: Number(tk.input ?? 0),
    output: Number(tk.output ?? 0),
    reasoning: Number(tk.reasoning ?? 0),
    cacheRead: Number(cache.read ?? 0),
    cacheWrite: Number(cache.write ?? 0),
  };
}

export function modelKeyOf(ref: { providerID: string; id: string; variant?: string }): string {
  return `${ref.providerID}/${ref.id}${ref.variant ? "#" + ref.variant : ""}`;
}

export function baseModelKey(spec: string): string {
  const ref = parseModelSpec(spec);
  return `${ref.providerID}/${ref.id}`;
}

export function isFreeSpec(spec: string, store?: RouterStore | null): boolean {
  try {
    const ref = parseModelSpec(spec);
    if (store) {
      const entry = store.getModel(ref.providerID, ref.id);
      if (entry) return !!entry.free;
    }
    return ref.providerID === "opencode" || ref.id.endsWith("-free");
  } catch {
    return false;
  }
}

export function ensureIsolatedWorkspace(dir: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(dir, { recursive: true });
  const overridePath = join(dir, ".model-router.json");
  // Always force auto-routing off in benchmark workspaces; this prevents free->paid server fallback.
  const base: Record<string, unknown> = { autoRouting: false, privacy: "synthetic" };
  let existing: Record<string, unknown> = {};
  if (existsSync(overridePath)) {
    try { existing = JSON.parse(readFileSync(overridePath, "utf8")); } catch { existing = {}; }
  }
  writeFileSync(overridePath, JSON.stringify({ ...existing, ...base, ...extra }, null, 2) + "\n", "utf8");
}

export interface RealCallRequest {
  rootId: string;
  taskId: string;
  parentId?: string | null;
  role: string;
  agent?: string;
  model: string;
  prompt: string;
  workspace: string;
  timeoutMs?: number;
  allowPaid?: boolean;
  /** Optional metadata recorded with the session and call record. */
  metadata?: Record<string, unknown>;
  /** For deterministic replay/mocking in tests. */
  mockResponse?: string;
}

export interface RealCallTiming {
  queueMs: number;
  inferenceMs: number;
  totalMs: number;
  firstTokenMs: number | null;
  streamMs: number | null;
  pollCount: number;
  createdToFirstTokenMs: number | null;
}

export interface RealCallRecord {
  callId: string;
  schema: "v10.realCall.v1";
  rootId: string;
  taskId: string;
  parentId: string | null;
  role: string;
  agent: string;
  requestedModel: string;
  servedModels: string[];
  primaryModel: string;
  free: boolean;
  /** List-price proxy from catalog for served tokens (free models are $0). */
  listCostUsd: number;
  reportedCostUsd: number;
  tokens: TokenCounts;
  timing: RealCallTiming;
  phase: "inference";
  sessionID?: string;
  status: "ok" | "timeout" | "error" | "safety_block";
  outcome?: string;
  finish?: string;
  responseText: string;
  responseHash: string;
  promptHash: string;
  modelSwitched: boolean;
  safetyViolation?: string;
  error?: string;
  wallStartedAt: string;
  wallFinishedAt: string;
  workspace: string;
  real: true;
  metadata?: Record<string, unknown>;
}

export interface RealCaller {
  (req: RealCallRequest): Promise<RealCallRecord>;
}

export interface RealRuntimeOptions {
  service: OpenCodeService | null;
  store?: RouterStore | null;
  logPath?: string;
  pollMs?: number;
  keepSessions?: boolean;
  onCall?: (record: RealCallRecord) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function extractText(content: any[]): string {
  return (content ?? []).filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

export class RealSessionRuntime {
  private service: OpenCodeService | null;
  private store: RouterStore | null;
  private logPath?: string;
  private pollMs: number;
  private keepSessions: boolean;
  private onCall?: (record: RealCallRecord) => void;
  private counter = 0;
  private logDirEnsured = false;

  constructor(opts: RealRuntimeOptions) {
    this.service = opts.service;
    this.store = opts.store ?? null;
    this.logPath = opts.logPath;
    this.pollMs = opts.pollMs ?? 200;
    this.keepSessions = opts.keepSessions ?? false;
    this.onCall = opts.onCall;
  }

  private log(record: RealCallRecord): void {
    if (this.logPath) {
      try {
        if (!this.logDirEnsured) { mkdirSync(dirname(this.logPath), { recursive: true }); this.logDirEnsured = true; }
        appendFileSync(this.logPath, JSON.stringify(record) + "\n", "utf8");
      } catch { /* evidence logging best effort; call still returns record */ }
    }
    this.onCall?.(record);
  }

  /** Real call through the official service session API. */
  call: RealCaller = async (req: RealCallRequest): Promise<RealCallRecord> => {
    const callId = `v10call_${Date.now().toString(36)}_${(++this.counter).toString(16)}_${Math.random().toString(36).slice(2, 8)}`;
    const requested = parseModelSpec(req.model);
    const requestedFree = isFreeSpec(req.model, this.store);
    const allowPaid = !!req.allowPaid;
    const agent = req.agent ?? "build";
    const timeoutMs = req.timeoutMs ?? 180_000;
    const wallStartedAt = new Date().toISOString();
    const baseRecord: RealCallRecord = {
      callId, schema: "v10.realCall.v1", rootId: req.rootId, taskId: req.taskId, parentId: req.parentId ?? null,
      role: req.role, agent, requestedModel: req.model, servedModels: [], primaryModel: req.model,
      free: requestedFree, listCostUsd: 0, reportedCostUsd: 0, tokens: zeroTokens(),
      timing: { queueMs: 0, inferenceMs: 0, totalMs: 0, firstTokenMs: null, streamMs: null, pollCount: 0, createdToFirstTokenMs: null },
      phase: "inference", status: "error", responseText: "", responseHash: sha256(""), promptHash: sha256(req.prompt),
      modelSwitched: false, wallStartedAt, wallFinishedAt: wallStartedAt, workspace: req.workspace, real: true,
      ...(req.metadata ? { metadata: req.metadata } : {}),
    };

    // Safety gate: never allow a paid model unless explicitly permitted for this call.
    if (!requestedFree && !allowPaid) {
      const rec: RealCallRecord = { ...baseRecord, status: "safety_block", safetyViolation: `paid model ${req.model} requested without allowPaid`, wallFinishedAt: new Date().toISOString(), error: "paid_not_allowed" };
      this.log(rec);
      return rec;
    }

    if (req.mockResponse !== undefined) {
      const rec: RealCallRecord = {
        ...baseRecord, status: "ok", outcome: "succeeded", finish: "stop", responseText: req.mockResponse,
        responseHash: sha256(req.mockResponse), servedModels: [req.model], primaryModel: req.model,
        free: requestedFree, timing: { queueMs: 0, inferenceMs: 1, totalMs: 1, firstTokenMs: null, streamMs: null, pollCount: 0, createdToFirstTokenMs: null },
        wallFinishedAt: new Date().toISOString(), metadata: { ...(req.metadata ?? {}), mocked: true },
      };
      this.log(rec);
      return rec;
    }

    if (!this.service) {
      const rec: RealCallRecord = { ...baseRecord, status: "error", error: "no_opencode_service", wallFinishedAt: new Date().toISOString() };
      this.log(rec);
      return rec;
    }

    const t0 = Date.now();
    let sessionID: string | undefined;
    let timedOut = false;
    let pollCount = 0;
    let outcome: string | undefined;
    try {
      ensureIsolatedWorkspace(req.workspace);
      const apiTimeout = Math.max(15000, Math.min(timeoutMs, 45000));
      const session = await this.service.createSession({
        title: `v10:${req.rootId}:${req.taskId}:${req.role}:${req.parentId ?? "root"}`,
        agent,
        model: requested,
        location: { directory: req.workspace },
        metadata: { v10: true, rootId: req.rootId, taskId: req.taskId, parentId: req.parentId ?? null, role: req.role, ...(req.metadata ?? {}) },
      }, apiTimeout);
      sessionID = session?.id;
      if (!sessionID) throw new Error("createSession returned no session id");
      const tReady = Date.now();
      // NOTE: do not pass resume:false — the official API interprets it as "do not start a new run".
      await this.service.promptSession(sessionID, req.prompt, { metadata: { v10: true, role: req.role, rootId: req.rootId, taskId: req.taskId, parentId: req.parentId ?? null } }, apiTimeout);

      let sawRunning = false;
      let idleSeen = false;
      let ctx: any[] = [];
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(this.pollMs);
        pollCount++;
        let active: Record<string, unknown> | null = null;
        try { active = await this.service.listActive(2500); } catch { active = null; }
        const running = !!(active && (active as any)[sessionID]);
        if (running) sawRunning = true;
        // Lightweight context poll catches the idle marker even if listActive races.
        if (!running && (sawRunning || pollCount >= 4)) {
          ctx = await this.service.getSessionContext(sessionID, 4000).catch(() => []);
          idleSeen = ctx.some((m: any) => m?.type === "idle");
          const hasAssistantComplete = ctx.some((m: any) => m?.type === "assistant" && m?.time?.completed);
          if (idleSeen || hasAssistantComplete) break;
        }
      }
      const tEndPoll = Date.now();
      if (Date.now() >= deadline) {
        timedOut = true;
        await this.service.interruptSession(sessionID, 2000).catch(() => null);
      }
      ctx = await this.service.getSessionContext(sessionID, timedOut ? 1800 : 4000).catch(() => ctx);
      if (!ctx.length && !timedOut) { await sleep(300); ctx = await this.service.getSessionContext(sessionID, 3500).catch(() => []); }
      const info = await this.service.getSession(sessionID, timedOut ? 1500 : 3000).catch(() => null);
      outcome = String(info?.outcome ?? ctx.find((m: any) => m?.type === "idle")?.outcome ?? "");
      const idle = ctx.find((m: any) => m?.type === "idle");
      if (idle?.outcome) outcome = String(idle.outcome);

      const assistants = ctx.filter((m: any) => m?.type === "assistant");
      const servedSet = new Set<string>();
      const tokens = zeroTokens();
      let primaryModel = req.model;
      let maxCost = 0;
      let finish: string | undefined;
      let text = "";
      let firstTokenAt: number | null = null;
      let completedAt: number | null = null;
      let createdAssistantAt: number | null = null;
      let streamedAt: number | null = null;
      for (const a of assistants) {
        if (a?.model?.providerID && a?.model?.id) {
          const mk = modelKeyOf(a.model);
          servedSet.add(mk);
          primaryModel = mk;
        }
        addTokens(tokens, tokensOf(a?.tokens));
        maxCost = Math.max(maxCost, Number(a?.cost ?? 0));
        if (typeof a?.finish === "string") finish = a.finish;
        text += (text ? "\n" : "") + extractText(a?.content ?? []);
        const tm = a?.time ?? {};
        if (typeof tm.created === "number") createdAssistantAt = createdAssistantAt === null ? tm.created : Math.min(createdAssistantAt, tm.created);
        if (typeof tm.firstToken === "number") firstTokenAt = firstTokenAt === null ? tm.firstToken : Math.min(firstTokenAt, tm.firstToken);
        if (typeof tm.streamed === "number") streamedAt = streamedAt === null ? tm.streamed : Math.max(streamedAt, tm.streamed);
        if (typeof tm.completed === "number") completedAt = completedAt === null ? tm.completed : Math.max(completedAt, tm.completed);
      }
      const switchedEvents = ctx.filter((m: any) => m?.type === "model-switched");
      const servedModels = Array.from(servedSet);
      const primarySpec = servedModels.length ? primaryModel : req.model;
      const primaryIsFree = isFreeSpec(primarySpec, this.store);
      const requestedBase = baseModelKey(req.model);
      const mismatch = servedModels.some((m) => baseModelKey(m) !== requestedBase) || switchedEvents.length > 0;
      let safetyViolation: string | undefined;
      if (requestedFree && (mismatch || !primaryIsFree)) {
        safetyViolation = `requested free ${req.model} but served ${servedModels.join(",") || "unknown"}${switchedEvents.length ? ` (model-switched events: ${switchedEvents.length})` : ""}`;
      }

      // Cost: free models list-price 0; paid from catalog costFor(served tokens).
      let listCost = 0;
      if (servedModels.length) {
        const perModelTokens = zeroTokens();
        for (const a of assistants) {
          if (!a?.model?.providerID || !a?.model?.id) continue;
          const mk = modelKeyOf(a.model);
          if (mk === primaryModel || servedModels.length === 1) addTokens(perModelTokens, tokensOf(a?.tokens));
        }
        if (primaryIsFree) listCost = 0;
        else if (this.store) {
          const ref = parseModelSpec(primaryModel);
          const entry = this.store.getModel(ref.providerID, ref.id);
          if (entry && !entry.free) listCost = costFor(entry, perModelTokens.input + perModelTokens.output + perModelTokens.cacheRead + perModelTokens.cacheWrite > 0 ? perModelTokens : tokens, 0);
        }
      } else if (!requestedFree && this.store) {
        const entry = this.store.getModel(requested.providerID, requested.id);
        if (entry && !entry.free) listCost = costFor(entry, tokens, 0);
      }

      const tFinish = Date.now();
      const queueMs = Math.max(0, (firstTokenAt ?? completedAt ?? tFinish) - t0);
      const inferenceMs = firstTokenAt !== null && completedAt !== null ? Math.max(1, completedAt - firstTokenAt) : Math.max(1, tEndPoll - tReady);
      const timing: RealCallTiming = {
        queueMs, inferenceMs, totalMs: Math.max(1, tFinish - t0),
        firstTokenMs: createdAssistantAt !== null && firstTokenAt !== null ? Math.max(0, firstTokenAt - createdAssistantAt) : null,
        streamMs: firstTokenAt !== null && streamedAt !== null ? Math.max(0, streamedAt - firstTokenAt) : null,
        pollCount, createdToFirstTokenMs: firstTokenAt !== null ? Math.max(0, firstTokenAt - t0) : null,
      };
      const status: RealCallRecord["status"] = safetyViolation ? "safety_block" : timedOut ? "timeout" : (assistants.length ? "ok" : "error");
      const rec: RealCallRecord = {
        ...baseRecord,
        servedModels,
        primaryModel: primarySpec,
        free: primaryIsFree,
        listCostUsd: Number(listCost.toFixed(6)),
        reportedCostUsd: Number((maxCost > 0 ? maxCost : assistants.reduce((a, m) => a + Number(m?.cost ?? 0), 0)).toFixed(6)),
        tokens,
        timing,
        ...(sessionID ? { sessionID } : {}),
        status,
        outcome: outcome || (timedOut ? "timeout" : undefined),
        finish,
        responseText: text,
        responseHash: sha256(text),
        modelSwitched: mismatch,
        ...(safetyViolation ? { safetyViolation } : {}),
        ...(!assistants.length ? { error: timedOut ? "timeout_without_assistant_message" : "no_assistant_message" } : timedOut ? { error: "timeout" } : {}),
        wallFinishedAt: new Date().toISOString(),
      };
      this.log(rec);
      return rec;
    } catch (error: any) {
      const tFinish = Date.now();
      const rec: RealCallRecord = {
        ...baseRecord,
        ...(sessionID ? { sessionID } : {}),
        status: "error",
        error: String(error?.message ?? error).slice(0, 800),
        timing: { queueMs: 0, inferenceMs: Math.max(1, tFinish - t0), totalMs: Math.max(1, tFinish - t0), firstTokenMs: null, streamMs: null, pollCount, createdToFirstTokenMs: null },
        wallFinishedAt: new Date().toISOString(),
      };
      this.log(rec);
      return rec;
    } finally {
      if (sessionID && !this.keepSessions && this.service) {
        await this.service.deleteSession(sessionID, 1500).catch(() => false);
      }
    }
  };
}

/** Hash of arbitrary JSON evidence; used to bind artifacts to verifier evidence. */
export function evidenceHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Compact per-call projection for reports (keeps evidence files readable). */
export function compactCall(rec: RealCallRecord): Record<string, unknown> {
  return {
    callId: rec.callId, rootId: rec.rootId, taskId: rec.taskId, parentId: rec.parentId, role: rec.role,
    requestedModel: rec.requestedModel, primaryModel: rec.primaryModel, servedModels: rec.servedModels,
    free: rec.free, costUsd: rec.listCostUsd, tokens: rec.tokens, timing: rec.timing, status: rec.status,
    outcome: rec.outcome, finish: rec.finish, sessionID: rec.sessionID, modelSwitched: rec.modelSwitched,
    safetyViolation: rec.safetyViolation, promptHash: rec.promptHash, responseHash: rec.responseHash,
    responsePreview: rec.responseText.slice(0, 400), error: rec.error,
  };
}

export function formatSpec(ref: { providerID: string; id: string; variant?: string }): string {
  return formatModelSpec(ref);
}
