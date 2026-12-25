import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouterStore } from "./store.ts";
import type { OpenCodeService, UsageLimits } from "./service.ts";
import { parseSessionTranscript } from "./sessionParse.ts";
import { classifyProviderError } from "./recovery.ts";
import { getGlobalSettings } from "./settings.ts";
import { chooseVariant } from "./router.ts";
import { reconcileFreePool } from "./freePool.ts";
import type { ModelEntry } from "./types.ts";

export type FreeProbeOutcome = "ok" | "free_limit_go_active" | "train_on_data_blocked" | "rate_limit" | "quota_exhausted" | "timeout" | "error";

export interface FreeProbeResult {
  model: string;
  providerID: string;
  modelID: string;
  variant?: string;
  outcome: FreeProbeOutcome;
  errorType?: string;
  errorMessage?: string;
  latencyMs: number;
  tokensInput: number;
  tokensOutput: number;
  costUsd: number;
  reply?: string;
  goBefore?: { rolling: number; weekly: number; monthly: number } | null;
  goAfter?: { rolling: number; weekly: number; monthly: number } | null;
  sessionID?: string;
}

function goMeters(limits: UsageLimits | null | undefined): { rolling: number; weekly: number; monthly: number } | null {
  const go = limits?.go;
  if (!go) return null;
  return { rolling: Number(go.rolling?.percent ?? 0), weekly: Number(go.weekly?.percent ?? 0), monthly: Number(go.monthly?.percent ?? 0) };
}

/** Map a parsed worker/probe error to a deterministic probe outcome (never a model self-claim). */
export function probeOutcomeFromError(error: { type?: string; message?: string; status?: number } | null, timedOut = false): { outcome: FreeProbeOutcome; errorType?: string; errorMessage?: string } {
  if (timedOut) return { outcome: "timeout", errorType: "timeout", errorMessage: "probe wait timed out" };
  if (!error) return { outcome: "ok" };
  const fc = classifyProviderError(error);
  const msg = String(error.message ?? "").slice(0, 300);
  if (/trains on request data|train on request data/i.test(msg)) return { outcome: "train_on_data_blocked", errorType: error.type ?? "provider.invalid-request", errorMessage: msg };
  if (fc.code === "free_limit_go_active") return { outcome: "free_limit_go_active", errorType: error.type ?? "provider.go-active", errorMessage: msg };
  if (fc.code === "rate_limit") return { outcome: "rate_limit", errorType: error.type ?? "rate_limit", errorMessage: msg };
  if (fc.code === "quota_exhausted") return { outcome: "quota_exhausted", errorType: error.type ?? "quota", errorMessage: msg };
  return { outcome: "error", errorType: error.type ?? "error", errorMessage: msg };
}

/**
 * Probe free-model accessibility with one tiny, tool-free session per model (no paid calls).
 * Uses the official session API; deletes each probe session afterwards; stores the result and
 * marks a model unhealthy when the workspace free limit is exhausted (provider.go-active).
 */
export async function probeFreeModels(
  store: RouterStore,
  service: OpenCodeService,
  opts: { models?: string[]; timeoutSec?: number; workspaceDir?: string; onProgress?: (line: string) => void } = {},
): Promise<FreeProbeResult[]> {
  const settings = getGlobalSettings(store);
  const timeoutMs = Math.max(5, opts.timeoutSec ?? settings.freeProbeTimeoutSec) * 1000;
  const dir = opts.workspaceDir ?? join(tmpdir(), "opencode", "mr-free-probe");
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, ".model-router.json"), JSON.stringify({ autoRouting: false, privacy: "public", routingMode: "off" }) + "\n", "utf8");
  } catch {}
  // Refresh discovered free models before probing so newly listed models are evaluated and removed ones skipped.
  try { reconcileFreePool(store, { trainOnDataAllowed: settings.allowTrainOnDataModels, freeCooldownMs: settings.freeCooldownMs }); } catch {}
  const filter = opts.models?.length ? new Set(opts.models.map((s) => s.replace(/#.*$/, ""))) : null;
  const free = store.listModels().filter((m) => m.free && m.enabled && m.status !== "disabled" && (!filter || filter.has(`${m.providerID}/${m.modelID}`)));
  const results: FreeProbeResult[] = [];
  for (const m of free) {
    const variant = chooseVariant(m as ModelEntry, 1);
    const ref = { providerID: m.providerID, id: m.modelID, ...(variant ? { variant } : {}) };
    const label = `${m.providerID}/${m.modelID}${variant ? "#" + variant : ""}`;
    const goBefore = goMeters(await service.getUsageLimits(3000).catch(() => null));
    const started = Date.now();
    let sessionID: string | undefined;
    let result: FreeProbeResult;
    try {
      const created = await service.createSession({ title: `mr-free-probe:${m.providerID}/${m.modelID}`, agent: "mr-researcher", model: ref, location: { directory: dir }, metadata: { modelRouterProbe: true } });
      sessionID = created?.id;
      if (!sessionID) throw new Error("session create returned no id");
      await service.promptSession(sessionID, "Do not use any tools. Reply with exactly: OK", {}, 8000);
      const waited = await service.waitSession(sessionID, timeoutMs);
      let info: any = null;
      let msgs: any[] = [];
      if (waited) {
        info = await service.getSession(sessionID).catch(() => null);
        msgs = await service.getSessionMessages(sessionID).catch(() => []);
      } else {
        await service.interruptSession(sessionID);
      }
      const parsed = parseSessionTranscript(msgs.length ? msgs : []);
      const failed = !waited || info?.outcome === "failed" || info?.outcome === "interrupted" || (!info?.outcome && parsed.outcome !== "succeeded");
      const err = failed ? (parsed.error ?? { type: "probe_failed", message: info?.outcome ? `session outcome ${info.outcome}` : "no clean completion" }) : null;
      const mapped = probeOutcomeFromError(err, !waited);
      const tokens = info?.tokens ?? parsed.tokens ?? {};
      result = {
        model: label, providerID: m.providerID, modelID: m.modelID, ...(variant ? { variant } : {}),
        outcome: mapped.outcome, ...(mapped.errorType ? { errorType: mapped.errorType } : {}), ...(mapped.errorMessage ? { errorMessage: mapped.errorMessage } : {}),
        latencyMs: Date.now() - started,
        tokensInput: Number(tokens.input ?? 0), tokensOutput: Number(tokens.output ?? 0), costUsd: Number(info?.cost ?? 0),
        ...(parsed.reply ? { reply: parsed.reply.slice(0, 200) } : {}),
        ...(sessionID ? { sessionID } : {}),
      };
    } catch (error: any) {
      const mapped = probeOutcomeFromError({ type: "probe_error", message: String(error?.message ?? error) });
      result = { model: label, providerID: m.providerID, modelID: m.modelID, ...(variant ? { variant } : {}), outcome: mapped.outcome, errorType: mapped.errorType, errorMessage: mapped.errorMessage, latencyMs: Date.now() - started, tokensInput: 0, tokensOutput: 0, costUsd: 0, ...(sessionID ? { sessionID } : {}) };
    }
    result.goBefore = goBefore;
    result.goAfter = goMeters(await service.getUsageLimits(3000).catch(() => null));
    try {
      store.insertFreeProbe({ providerID: m.providerID, modelID: m.modelID, variant, outcome: result.outcome, errorType: result.errorType, latencyMs: result.latencyMs, tokensInput: result.tokensInput, tokensOutput: result.tokensOutput, costUsd: result.costUsd, detail: { errorMessage: result.errorMessage, reply: result.reply, goBefore: result.goBefore, goAfter: result.goAfter } });
      if (result.outcome === "ok") store.clearModelHealth(m.providerID, m.modelID);
      else if (result.outcome === "free_limit_go_active" || result.outcome === "rate_limit" || result.outcome === "quota_exhausted") {
        store.setModelHealth(m.providerID, m.modelID, Date.now() + settings.freeCooldownMs, `free probe: ${result.outcome}`);
      }
      store.audit("free_probe", { model: label, outcome: result.outcome, errorType: result.errorType ?? null, latencyMs: result.latencyMs }, undefined, dir, label);
    } catch {}
    if (sessionID) await service.deleteSession(sessionID).catch(() => false);
    results.push(result);
    opts.onProgress?.(`${label} | ${result.outcome}${result.errorType ? " (" + result.errorType + ")" : ""} | ${result.latencyMs}ms | tokens ${result.tokensInput}/${result.tokensOutput}${result.errorMessage ? " | " + result.errorMessage.slice(0, 90) : ""}`);
  }
  try { reconcileFreePool(store, { trainOnDataAllowed: settings.allowTrainOnDataModels, freeCooldownMs: settings.freeCooldownMs }); } catch {}
  return results;
}
