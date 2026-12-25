/**
 * TV4-R-1225 E53: learned model selection keyed by task class x provider x model x version x capability.
 * Quota exhaustion and network errors are eligibility events, never quality failures. Low-sample routes are
 * not permanently excluded; degraded versions are quarantined only in the affected task class; no paid exploration.
 */
export const LEARNED_ROUTING_SCHEMA = "tv4.learnedRouting.v1" as const;
export type AttemptOutcomeV4 = "quality_success" | "quality_failure" | "quota_exhausted" | "network_error" | "policy_blocked";
export interface RouteCandidateV4 { providerId: string; modelId: string; modelVersion: string; capabilityOk?: boolean; permissionsOk?: boolean; paid?: boolean; }
export interface RouteStatsV4 {
  taskClass: string; providerId: string; modelId: string; modelVersion: string;
  qualityAttempts: number; qualitySuccesses: number; qualityFailures: number;
  quotaExhaustedEvents: number; networkErrors: number; policyBlockedEvents: number;
  eligibleUntilMs: number; quarantineUntilMs: number; quarantineReason: string | null; updatedAtMs: number;
}
function statKey(taskClass: string, providerId: string, modelId: string, modelVersion: string): string { return [taskClass, providerId, modelId, modelVersion].map((x) => String(x)).join("|"); }

export class LearnedModelRouter {
  private stats = new Map<string, RouteStatsV4>();
  private minSamples: number; private failureRateThreshold: number; private quarantineMs: number; private quotaDefaultMs: number;
  constructor(opts: { minSamples?: number; failureRateThreshold?: number; quarantineMs?: number; quotaDefaultCooldownMs?: number } = {}) {
    this.minSamples = Math.max(1, Math.floor(Number(opts.minSamples ?? 8)));
    this.failureRateThreshold = Math.max(0, Math.min(1, Number(opts.failureRateThreshold ?? 0.5)));
    this.quarantineMs = Math.max(0, Number(opts.quarantineMs ?? 3_600_000));
    this.quotaDefaultMs = Math.max(0, Number(opts.quotaDefaultCooldownMs ?? 60_000));
  }
  private blank(taskClass: string, providerId: string, modelId: string, modelVersion: string): RouteStatsV4 {
    return { taskClass, providerId, modelId, modelVersion, qualityAttempts: 0, qualitySuccesses: 0, qualityFailures: 0, quotaExhaustedEvents: 0, networkErrors: 0, policyBlockedEvents: 0, eligibleUntilMs: 0, quarantineUntilMs: 0, quarantineReason: null, updatedAtMs: 0 };
  }
  recordAttempt(input: { taskClass: string; providerId: string; modelId: string; modelVersion: string; outcome: AttemptOutcomeV4; atMs?: number; quotaResetAtMs?: number; }): any {
    const at = Number.isFinite(Number(input?.atMs)) ? Number(input.atMs) : 0;
    const key = statKey(input.taskClass, input.providerId, input.modelId, input.modelVersion);
    const s = this.stats.get(key) ?? this.blank(input.taskClass, input.providerId, input.modelId, input.modelVersion);
    if (input.outcome === "quality_success") { s.qualityAttempts += 1; s.qualitySuccesses += 1; }
    else if (input.outcome === "quality_failure") { s.qualityAttempts += 1; s.qualityFailures += 1; }
    else if (input.outcome === "quota_exhausted") { s.quotaExhaustedEvents += 1; s.eligibleUntilMs = Math.max(s.eligibleUntilMs, Number.isFinite(Number(input.quotaResetAtMs)) ? Number(input.quotaResetAtMs) : at + this.quotaDefaultMs); }
    else if (input.outcome === "network_error") { s.networkErrors += 1; }
    else if (input.outcome === "policy_blocked") { s.policyBlockedEvents += 1; }
    else return { ok: false, code: "INVALID_OUTCOME" };
    // Only quality outcomes can trigger a class-scoped temporary quarantine; quota/network never lower quality.
    if ((input.outcome === "quality_failure" || input.outcome === "quality_success") && s.qualityAttempts >= this.minSamples) {
      const failureRate = s.qualityFailures / s.qualityAttempts;
      if (failureRate >= this.failureRateThreshold) { s.quarantineUntilMs = Math.max(s.quarantineUntilMs, at + this.quarantineMs); s.quarantineReason = "QUALITY_REGRESSION_TASK_CLASS"; }
      else if (s.quarantineReason && at >= s.quarantineUntilMs) s.quarantineReason = null;
    }
    s.updatedAtMs = at; this.stats.set(key, s);
    return { ok: true, key, qualityScore: this.qualityScore(s), quotaExhaustedEvents: s.quotaExhaustedEvents, networkErrors: s.networkErrors, eligibleUntilMs: s.eligibleUntilMs, quarantineUntilMs: s.quarantineUntilMs };
  }
  private qualityScore(s: RouteStatsV4): number | null { return s.qualityAttempts >= this.minSamples ? Number((s.qualitySuccesses / s.qualityAttempts).toFixed(4)) : null; }
  getStats(taskClass: string, providerId: string, modelId: string, modelVersion: string): any {
    const s = this.stats.get(statKey(taskClass, providerId, modelId, modelVersion));
    if (!s) return { known: false, qualityScore: null, qualityStatus: "UNKNOWN_NO_SAMPLES", stats: null };
    const score = this.qualityScore(s); const enough = s.qualityAttempts >= this.minSamples;
    return { known: true, qualityScore: score, qualityStatus: enough ? "KNOWN" : "UNKNOWN_LOW_SAMPLE", sampleSufficient: enough, stats: { ...s } };
  }
  isEligible(taskClass: string, candidate: RouteCandidateV4, nowMs: number): { eligible: boolean; reasons: string[] } {
    const s = this.stats.get(statKey(taskClass, candidate.providerId, candidate.modelId, candidate.modelVersion));
    if (!s) return { eligible: true, reasons: [] };
    const reasons: string[] = [];
    if (s.eligibleUntilMs > nowMs) reasons.push("QUOTA_COOLDOWN");
    if (s.quarantineUntilMs > nowMs) reasons.push("CLASS_SCOPED_QUALITY_QUARANTINE");
    return { eligible: reasons.length === 0, reasons };
  }
  selectRoute(input: { taskClass: string; candidates: RouteCandidateV4[]; nowMs: number; allowPaidExploration?: boolean }): any {
    const scored: any[] = []; const excluded: any[] = [];
    for (const c of input.candidates ?? []) {
      const taskClass = input.taskClass; const candidate = { ...c };
      if (candidate.capabilityOk === false) { excluded.push({ candidate, reason: "CAPABILITY_MISSING" }); continue; }
      if (candidate.permissionsOk === false) { excluded.push({ candidate, reason: "PERMISSION_DENIED" }); continue; }
      const elig = this.isEligible(taskClass, candidate, input.nowMs);
      if (!elig.eligible) { excluded.push({ candidate, reasons: elig.reasons }); continue; }
      const st = this.stats.get(statKey(taskClass, candidate.providerId, candidate.modelId, candidate.modelVersion));
      const score = st ? this.qualityScore(st) : null;
      const paid = candidate.paid !== false;
      if (score === null && paid && input.allowPaidExploration !== true) {
        excluded.push({ candidate, reason: st ? "UNKNOWN_LOW_SAMPLE_PAID_EXPLORATION_NOT_ALLOWED" : "NEW_VERSION_OR_MODEL_NO_PAID_EXPLORATION", qualityStatus: st ? "UNKNOWN_LOW_SAMPLE" : "UNKNOWN_NO_SAMPLES", explorationRequiresExplicitAuthorization: true });
        continue;
      }
      scored.push({ candidate, qualityScore: score, qualityStatus: score === null ? (st ? "UNKNOWN_LOW_SAMPLE" : "UNKNOWN_NO_SAMPLES") : "KNOWN", quotaExhaustedEvents: st?.quotaExhaustedEvents ?? 0 });
    }
    scored.sort((a, b) => (b.qualityScore ?? -1) - (a.qualityScore ?? -1) || String(a.candidate.modelId).localeCompare(String(b.candidate.modelId)));
    if (!scored.length) return { ok: false, selected: null, excluded, code: "NO_ELIGIBLE_CANDIDATE" };
    return { ok: true, selected: scored[0].candidate, selectedQuality: { score: scored[0].qualityScore, status: scored[0].qualityStatus }, eligibleCandidates: scored, excluded };
  }
  snapshot(): any { return { schema: "tv4.learnedRoutingSnapshot.v1", stats: Array.from(this.stats.values()).map((s) => ({ ...s })), config: { minSamples: this.minSamples, failureRateThreshold: this.failureRateThreshold, quarantineMs: this.quarantineMs, quotaDefaultMs: this.quotaDefaultMs } }; }
  static fromSnapshot(snap: any): LearnedModelRouter {
    const cfg = snap?.config ?? {}; const r = new LearnedModelRouter(cfg);
    for (const s of snap?.stats ?? []) r.stats.set(statKey(s.taskClass, s.providerId, s.modelId, s.modelVersion), { ...s });
    return r;
  }
}