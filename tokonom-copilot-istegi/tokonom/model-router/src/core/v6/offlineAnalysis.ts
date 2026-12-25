/**
 * TV6C-R-1225 R2: versioned offline analysis and candidate/rollback report binding M091-M100.
 * Reads anonymous local event records only. No live policy change, no provider call, no fabricated savings:
 * output is explicitly OFFLINE_BOUND and liveAuthority=false.
 */
import { split, drift, ema, quarantine, novel, template, outlier, regret, canary, priority } from "./experiments.ts";
import { quantile } from "./metrics.ts";

export interface OfflineEvent {
  id: string;
  project: string;
  candidateId?: string;
  model?: string;
  revision?: string;
  taskClass?: string;
  task?: string;
  passed: boolean;
  verified?: boolean;
  billed?: boolean;
  costNanoUsd?: number | null;
  ms?: number;
  reason?: "quality" | "quota" | "network" | "provider" | "timeout" | "other";
  validated?: boolean;
  quotaRejected?: boolean;
  criticalFailure?: boolean;
  p95Ratio?: number;
  pattern?: string;
}

export interface OfflineAnalysisInput {
  schema?: string;
  eventLogVersion?: string;
  seed?: string | number;
  events?: OfflineEvent[];
  baselineErrorRate?: number;
  driftLimit?: number;
  quarantineMinFailures?: number;
  templateMinTasks?: number;
  nowIndex?: number;
}

export interface OfflineAnalysisReport {
  schema: "tv6.offlineAnalysisReport.v1";
  binding: "OFFLINE_BOUND";
  ok: boolean;
  errors: string[];
  version: { eventLogVersion: string; sourceSchema: string };
  split: { trainProjects: string[]; holdoutProjects: string[]; holdoutEvents: number; trainEvents: number };
  drift: { flagged: string[]; byClass: Record<string, { oldRate: number; recentRate: number; drop: number; withdraw: boolean }> };
  emaSuccess: Record<string, number | null>;
  quarantine: { quarantined: string[]; qualityFailures: number; quotaRejectionsSeparated: number; quotaIsNotQualityFailure: true };
  novelty: { nonNovelKeys: string[]; reopenRequiresNewEvidence: true };
  templates: string[];
  outlierCostsNanoUsd: number[];
  regret: { maxNanoUsd: number | null; byClass: Record<string, number | null> };
  canary: { rollback: string[]; observe: string[]; recommendation: "ROLLBACK" | "OBSERVE" | "NO_DATA" };
  priority: { ranked: string[]; candidates: Array<{ id: string; safe: boolean; net: number; hours: number; recommendation: "CANDIDATE" | "REJECT" | "ROLLBACK" | "WITHDRAW" }> };
  economicStatus: "UNKNOWN_NO_REAL_INVOICE";
  savingsRatioPublished: false;
  livePolicyChanged: false;
  automaticActivation: false;
  liveAuthority: false;
}

export function analyzeOfflineEvents(input: OfflineAnalysisInput): OfflineAnalysisReport {
  const errors: string[] = [];
  const events = Array.isArray(input.events) ? input.events.slice(0, 100000) : [];
  const eventLogVersion = typeof input.eventLogVersion === "string" && input.eventLogVersion.length ? input.eventLogVersion : "unknown";
  if (input.schema !== undefined && input.schema !== "tv6.offlineEventLog.v1") errors.push("SCHEMA_INVALID");
  if (!events.length) errors.push("EVENTS_REQUIRED");
  const seed = input.seed ?? "tv6c-seed";
  const nowIndex = Number.isInteger(input.nowIndex) && (input.nowIndex as number) >= 0 ? (input.nowIndex as number) : events.length;
  const driftLimit = typeof input.driftLimit === "number" && Number.isFinite(input.driftLimit) && input.driftLimit >= 0 ? input.driftLimit : 0.1;
  const quarantineMin = Number.isInteger(input.quarantineMinFailures) && (input.quarantineMinFailures as number) > 0 ? (input.quarantineMinFailures as number) : 2;
  const templateMin = Number.isInteger(input.templateMinTasks) && (input.templateMinTasks as number) > 1 ? (input.templateMinTasks as number) : 2;
  const baselineErrorRate = typeof input.baselineErrorRate === "number" && Number.isFinite(input.baselineErrorRate) ? input.baselineErrorRate : 0.1;

  // M091 split: project-level train/holdout separation; no project appears in both.
  const trainProjects: string[] = [];
  const holdoutProjects: string[] = [];
  for (const project of [...new Set(events.map((e) => e.project).filter((p): p is string => typeof p === "string" && p.length > 0))].sort()) {
    if (split(project, seed) === "holdout") holdoutProjects.push(project);
    else trainProjects.push(project);
  }
  const holdoutSet = new Set(holdoutProjects);
  const holdoutEvents = events.filter((e) => holdoutSet.has(e.project)).length;

  // Quota rejections are separated from quality defects everywhere below.
  const quotaEvents = events.filter((e) => e.quotaRejected === true || e.reason === "quota");
  const qualityEvents = events.filter((e) => e.quotaRejected !== true && e.reason !== "quota");
  const validatedQualityFailures = qualityEvents.filter((e) => e.passed !== true && e.reason === "quality" && e.validated === true);
  const quotaRejectionsSeparated = quotaEvents.length;

  // Group key prefers explicit candidateId/model; taskClass for drift/ema.
  const groupOf = (e: OfflineEvent): string => e.candidateId || e.model || e.taskClass || "unknown";
  const groups = [...new Set(qualityEvents.map(groupOf))].sort();

  // M092 drift and M093 ema per candidate/group + task class using chronological event order.
  const byClass = new Map<string, OfflineEvent[]>();
  for (const e of qualityEvents) {
    const cls = `${groupOf(e)}|${e.taskClass || "general"}`;
    const arr = byClass.get(cls) ?? [];
    arr.push(e);
    byClass.set(cls, arr);
  }
  const driftByClass: Record<string, { oldRate: number; recentRate: number; drop: number; withdraw: boolean }> = {};
  const emaSuccess: Record<string, number | null> = {};
  const driftFlagged: string[] = [];
  for (const cls of [...byClass.keys()].sort()) {
    const list = byClass.get(cls) ?? [];
    const success = list.filter((e) => e.verified === true && e.passed === true).length / Math.max(1, list.length);
    let sage: number | null = 0.5;
    for (const e of list) sage = ema(sage, e.passed === true ? 1 : 0, 0.25);
    emaSuccess[cls] = Number(sage.toFixed(6));
    const mid = Math.max(1, Math.floor(list.length / 2));
    const oldList = list.slice(0, mid);
    const recentList = list.slice(mid);
    const oldRate = oldList.filter((e) => e.passed === true).length / Math.max(1, oldList.length);
    const recentRate = recentList.length ? recentList.filter((e) => e.passed === true).length / Math.max(1, recentList.length) : oldRate;
    const drop = Number((oldRate - recentRate).toFixed(6));
    const withdraw = recentList.length > 0 && drift(oldRate, recentRate, driftLimit);
    driftByClass[cls] = { oldRate, recentRate, drop, withdraw };
    if (withdraw) driftFlagged.push(cls);
  }

  // M094 quarantine: only validated quality failures count; quota/provider/network never quarantine a model.
  const quarantined: string[] = [];
  for (const g of groups) {
    const evs = qualityEvents.filter((e) => groupOf(e) === g);
    if (quarantine(evs.map((e) => ({ reason: e.reason, validated: e.validated })), quarantineMin)) quarantined.push(g);
  }

  // M095 novel: same failed key with no new evidence remains suppressed; quota failures do not create quality suppression.
  const history: Array<{ key: string; until: number; failed?: boolean }> = [];
  events.forEach((e, i) => {
    if (e.passed !== true && e.reason === "quality" && e.validated === true) {
      history.push({ key: `${groupOf(e)}|${e.taskClass ?? "general"}|${e.revision ?? "unknown"}`, until: i + 20, failed: true });
    }
  });
  const nonNovelKeys: string[] = [];
  for (const key of new Set(history.map((h) => h.key))) {
    if (!novel(history, key, nowIndex)) nonNovelKeys.push(key);
  }

  // M096 template: verified patterns repeated across >= min distinct tasks.
  const templates = template(
    qualityEvents.filter((e) => e.verified === true && e.passed === true && typeof e.pattern === "string" && e.pattern.length).map((e) => ({ valid: true, pattern: e.pattern, task: e.task ?? e.id })),
    templateMin,
  );

  // M097 outlier: IQR cost spikes among billed known costs.
  const knownCosts = qualityEvents
    .filter((e) => e.billed === true && typeof e.costNanoUsd === "number" && Number.isFinite(e.costNanoUsd) && e.costNanoUsd >= 0)
    .map((e) => e.costNanoUsd as number);
  const outlierCosts = outlier(knownCosts);

  // M098 regret: observed best valid alternative per task class; missing alternatives -> null.
  const regretByClass: Record<string, number | null> = {};
  let maxRegret: number | null = null;
  for (const cls of [...byClass.keys()].sort()) {
    const list = byClass.get(cls) ?? [];
    const values: number[] = [];
    for (const e of list) {
      if (typeof e.costNanoUsd !== "number" || !Number.isFinite(e.costNanoUsd)) continue;
      const observed = list.filter((x) => x.id !== e.id).map((x) => ({ passed: x.passed === true && x.verified === true, sameTask: true, cost: x.costNanoUsd }));
      const r = regret(e.costNanoUsd, observed);
      if (r !== null) values.push(r);
    }
    const avg = values.length ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)) : null;
    regretByClass[cls] = avg;
    if (avg !== null && (maxRegret === null || avg > maxRegret)) maxRegret = avg;
  }

  // M099 canary and M100 priority per candidate/group.
  const rollback: string[] = [];
  const observe: string[] = [];
  const candidateRows: Array<{ id: string; safe: boolean; net: number; hours: number; recommendation: "CANDIDATE" | "REJECT" | "ROLLBACK" | "WITHDRAW" }> = [];
  for (const g of groups) {
    const evs = qualityEvents.filter((e) => groupOf(e) === g);
    const criticalLoss = evs.filter((e) => e.criticalFailure === true).length;
    const failures = evs.filter((e) => e.passed !== true).length;
    const errorRate = failures / Math.max(1, evs.length);
    const p95Values = evs.map((e) => e.p95Ratio).filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x > 0);
    const p95Ratio = p95Values.length ? quantile(p95Values, 0.95) ?? 0 : 1;
    const canaryDecision = canary(criticalLoss, errorRate, baselineErrorRate, p95Ratio);
    if (canaryDecision === "rollback") rollback.push(g); else observe.push(g);
    const driftWithdraw = Object.entries(driftByClass).some(([key, d]) => d.withdraw && key.startsWith(`${g}|`));
    const quarantinedGroup = quarantined.includes(g);
    const nonNovel = nonNovelKeys.some((k) => k.startsWith(`${g}|`));
    const verifiedSuccesses = evs.filter((e) => e.verified === true && e.passed === true).length;
    const costs = evs.filter((e) => e.billed === true && typeof e.costNanoUsd === "number" && Number.isFinite(e.costNanoUsd)).map((e) => e.costNanoUsd as number);
    const avgCost = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
    const msList = evs.map((e) => e.ms).filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0);
    const totalMs = msList.reduce((a, b) => a + b, 0);
    // Modeled offline net score (arbitrary unit, never USD savings): verified successes * 100 minus nanodollar cost proxy / 1e6.
    const net = Number((verifiedSuccesses * 100 - avgCost / 1_000_000).toFixed(3));
    const hours = Math.max(1, Number((totalMs / 3_600_000).toFixed(4)));
    const safe = !quarantinedGroup && canaryDecision !== "rollback" && !driftWithdraw;
    const recommendation: "CANDIDATE" | "REJECT" | "ROLLBACK" | "WITHDRAW" = canaryDecision === "rollback" ? "ROLLBACK" : driftWithdraw ? "WITHDRAW" : quarantinedGroup || nonNovel ? "REJECT" : "CANDIDATE";
    candidateRows.push({ id: g, safe, net, hours, recommendation });
  }
  // M100 priority ranks only safe positive-net candidates; unsafe candidates remain visible but never ranked.
  const ranked = priority(candidateRows.map((c) => ({ id: c.id, safe: c.safe, net: c.net, hours: c.hours })));
  const recommendationOverall: "ROLLBACK" | "OBSERVE" | "NO_DATA" = !candidateRows.length ? "NO_DATA" : rollback.length ? "ROLLBACK" : "OBSERVE";

  return {
    schema: "tv6.offlineAnalysisReport.v1",
    binding: "OFFLINE_BOUND",
    ok: errors.length === 0,
    errors,
    version: { eventLogVersion, sourceSchema: "tv6.offlineEventLog.v1" },
    split: { trainProjects, holdoutProjects, holdoutEvents, trainEvents: events.length - holdoutEvents },
    drift: { flagged: driftFlagged, byClass: driftByClass },
    emaSuccess,
    quarantine: { quarantined, qualityFailures: validatedQualityFailures.length, quotaRejectionsSeparated, quotaIsNotQualityFailure: true },
    novelty: { nonNovelKeys, reopenRequiresNewEvidence: true },
    templates,
    outlierCostsNanoUsd: outlierCosts,
    regret: { maxNanoUsd: maxRegret, byClass: regretByClass },
    canary: { rollback, observe, recommendation: recommendationOverall },
    priority: { ranked, candidates: candidateRows },
    economicStatus: "UNKNOWN_NO_REAL_INVOICE",
    savingsRatioPublished: false,
    livePolicyChanged: false,
    automaticActivation: false,
    liveAuthority: false,
  };
}
