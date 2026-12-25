import type { RouterStore } from "./store.ts";
import type { RouterSettings } from "./settings.ts";
import { defaultProfile, scoreCandidate, eligibilityRejectReason, chooseVariant } from "./router.ts";
import { roleProfile } from "./classifier.ts";
import { effectiveCostProxy } from "./quota.ts";
import { formatModelSpec, round } from "./util.ts";
import type { ModelEntry, ModelRef, Pressure, PrivacyClass, RouterMode, TaskProfile, WorkMode } from "./types.ts";

/** Read-only role agents that may run in an isolated cross-provider worker session (no file edits). */
export const WORKER_ROLES = ["mr-researcher", "mr-repo-analyst", "mr-planner", "mr-verifier", "mr-alt-solver", "mr-security-reviewer"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export function isWorkerRole(role: string): role is WorkerRole {
  return (WORKER_ROLES as readonly string[]).includes(role);
}

export interface WorkerCandidate {
  ref: ModelRef;
  model: ModelEntry;
  score: number;
  free: boolean;
  reasons: string[];
}

export function workerProfile(role: WorkerRole, privacy: PrivacyClass, contextTokens = 0, taskText = ""): TaskProfile {
  const r = roleProfile(role);
  return defaultProfile({
    category: r.category,
    categories: [r.category, "completion"],
    difficulty: r.difficulty,
    privacy,
    contextTokens,
    estimatedInputTokens: Math.max(500, Math.ceil(taskText.length / 4)),
    estimatedOutputTokens: r.difficulty >= 3 ? 8192 : 4096,
    role,
    ...(r.preferDifferentFamily ? { preferDifferentFamily: true } : {}),
  });
}

/** Session-level profile for routing a native subagent child session of one of our role agents. */
export function subagentProfile(agentId: string, privacy: PrivacyClass, parentContextTokens = 0): TaskProfile {
  const role = isWorkerRole(agentId) ? agentId : "mr-repo-analyst";
  const r = roleProfile(role);
  return defaultProfile({
    category: r.category,
    categories: [r.category, "completion"],
    difficulty: r.difficulty,
    privacy,
    contextTokens: parentContextTokens,
    estimatedInputTokens: 3000,
    estimatedOutputTokens: r.difficulty >= 3 ? 4096 : 2048,
    role,
    ...(r.preferDifferentFamily ? { preferDifferentFamily: true } : {}),
  });
}

/**
 * Cross-provider worker model candidates. Unlike re-master routing, worker sessions are independent
 * sessions created with an explicit model, so every provider is allowed (subject to privacy policy,
 * train-on-data block, quota pressure, health marks and context limits).
 */
export function workerModelCandidates(
  store: RouterStore,
  profile: TaskProfile,
  settings: RouterSettings,
  opts: { mode: RouterMode; pressure: Pressure; workMode?: WorkMode; exclude?: string[]; preferred?: ModelRef | null; preferFree?: boolean },
): WorkerCandidate[] {
  const excluded = new Set((opts.exclude ?? []).map((k) => k.split("#")[0]));
  const workMode: WorkMode = opts.workMode ?? (opts.mode === "free-only" || opts.pressure === "exhausted" ? "FREE" : "NORMAL");
  const preferFree = opts.preferFree !== false;
  const out: WorkerCandidate[] = [];
  for (const m of store.listModels()) {
    const key = `${m.providerID}/${m.modelID}`;
    if (excluded.has(key)) continue;
    const variant = chooseVariant(m, profile.difficulty);
    const ref: ModelRef = { providerID: m.providerID, id: m.modelID, ...(variant ? { variant } : {}) };
    const rej = eligibilityRejectReason(store, m, {
      mode: opts.mode, pressure: opts.pressure, workMode, settings, privacy: profile.privacy, profile,
      excludeKeys: profile.excludeModels, allowTrainOnData: settings.allowTrainOnDataModels,
    });
    if (rej) continue;
    const scored = scoreCandidate(store, m, variant, profile, {
      mode: opts.mode, pressure: opts.pressure, settings, workMode, current: null, allowExploration: false,
      preferDifferentFamily: profile.preferDifferentFamily,
    });
    // Work-mode free preference: ECONOMY/CRITICAL/FREE prioritize free workers; NORMAL keeps a modest bonus.
    const modeBonus = m.free ? (workMode === "ECONOMY" ? 0.08 : workMode === "CRITICAL" ? 0.12 : workMode === "FREE" ? 0.08 : 0) : 0;
    const bonus = (preferFree && m.free ? settings.workerFreeBonus : 0) + modeBonus;
    // Recent live accessibility evidence (free_access_probes): skip blocked models, reward verified-accessible ones.
    let probeBonus = 0;
    const probe = store.listFreeProbes({ providerID: m.providerID, modelID: m.modelID, limit: 1 })[0];
    if (probe) {
      const age = Date.now() - Number(probe.created_at);
      const outcome = String(probe.outcome);
      if (outcome === "train_on_data_blocked") continue;
      if ((outcome === "free_limit_go_active" || outcome === "rate_limit" || outcome === "quota_exhausted") && age < settings.freeCooldownMs) continue;
      if (outcome === "ok" && age < 6 * 3600_000) probeBonus = 0.08;
    }
    out.push({
      ref, model: m, free: m.free, score: round(scored.score + bonus + probeBonus, 4),
      reasons: [...scored.reasons, ...(bonus ? [`workerFreeBonus=+${round(bonus, 3)} (free/worker/work-mode)`] : []), ...(probeBonus ? [`recentProbeOk=+${probeBonus}`] : [])],
    });
  }
  out.sort((a, b) => b.score - a.score || effectiveCostProxy(a.model) - effectiveCostProxy(b.model) || a.model.modelID.localeCompare(b.model.modelID));
  // Explicitly requested/preferred model goes first when it is eligible.
  if (opts.preferred) {
    const idx = out.findIndex((c) => c.ref.providerID === opts.preferred!.providerID && c.ref.id === opts.preferred!.id);
    if (idx > 0) {
      const [hit] = out.splice(idx, 1);
      out.unshift(hit);
    }
  }
  return out;
}

export function buildWorkerPrompt(role: string, task: string, description?: string): string {
  return [
    `You are a delegated worker session (role: ${role}${description ? `; task: ${description}` : ""}) spawned by another session.`,
    "Work only inside the current workspace. Do not ask questions. Do not spawn subagents. Do not edit or write files unless your role explicitly allows it.",
    "Complete the task below, verify what you can with the available tools, and finish with a concise factual report (findings, commands run, uncertainty).",
    "",
    "TASK:",
    task,
  ].join("\n");
}

/** Human-readable candidate string for logs/errors (never includes prompt text). */
export function workerCandidateLabel(c: WorkerCandidate): string {
  return `${formatModelSpec(c.ref)} (score ${c.score}${c.free ? ", free" : ""})`;
}
