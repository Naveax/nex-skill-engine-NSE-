import type { RouterStore } from "./store.ts";
import type { RoutingDecision } from "./types.ts";
import { formatModelSpec } from "./util.ts";

export interface DecisionLogExtra {
  sessionID?: string;
  parentSessionID?: string;
  agent?: string;
  verifiedSwitch?: boolean | null;
  outcome?: string;
  projectDir?: string;
  /** Shadow/advise decisions are recorded without changing the session's actual model state. */
  virtual?: boolean;
  latencyMs?: number;
}

export function logDecision(store: RouterStore, d: RoutingDecision, extra: DecisionLogExtra = {}): number {
  const id = store.insertDecision({
    sessionID: extra.sessionID,
    parentSessionID: extra.parentSessionID,
    agent: extra.agent,
    kind: d.kind,
    category: d.profile.category,
    difficulty: d.profile.difficulty,
    privacy: d.profile.privacy,
    mode: d.mode,
    model: d.chosen,
    previous: d.previous,
    outcome: extra.outcome ?? (d.changed ? (d.auto ? "auto" : "manual") : "keep"),
    reason: d.reason,
    scores: d.scores.map((c) => ({ model: `${c.providerID}/${c.modelID}${c.variant ? "#" + c.variant : ""}`, score: c.score, quality: c.quality, costPenalty: c.costPenalty, prior: c.prior, n: c.empiricalN })),
    quota: {
      pressure: d.pressure,
      ...(d.workMode ? { workMode: d.workMode } : {}),
      ...(d.blocked ? { blocked: true } : {}),
      ...(d.recoveryAction ? { recoveryAction: d.recoveryAction } : {}),
      ...(d.transitionCostUsd ? { transitionCostUsd: d.transitionCostUsd } : {}),
    },
    locked: d.locked,
    auto: d.auto,
    verifiedSwitch: extra.verifiedSwitch ?? null,
    latencyMs: extra.latencyMs ?? null,
  });
  if (extra.sessionID) {
    store.upsertSessionState(extra.sessionID, {
      last_decision_id: id,
      ...(extra.virtual ? {} : { last_model_json: d.chosen ? JSON.stringify(d.chosen) : null }),
      ...(extra.parentSessionID !== undefined ? { parent_id: extra.parentSessionID } : {}),
      ...(extra.agent ? { agent: extra.agent } : {}),
      ...(extra.projectDir ? { project_dir: extra.projectDir } : {}),
      privacy: d.profile.privacy,
      ...(d.changed && !extra.virtual ? { last_switch_at: Date.now() } : {}),
    });
  }
  store.audit(d.kind === "primary" ? "route_decision" : "route_aux", { reason: d.reason, changed: d.changed, model: formatModelSpec(d.chosen), previous: formatModelSpec(d.previous), auto: d.auto, locked: d.locked }, extra.sessionID, extra.projectDir, formatModelSpec(d.chosen));
  return id;
}
