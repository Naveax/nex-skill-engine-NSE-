/**
 * V11 WP396: calibrated free-model specialization from development + independent holdout evidence.
 * Prevents overfitting to tiny dev samples (e.g., V10 Iceman 3/5 dev vs 0/3 unseen recovery) by
 * requiring independent holdout data, Beta-smoothed posteriors, Wilson lower bounds, and a
 * minimum evidence threshold before specialization/adoption decisions.
 */
export interface ModelOutcomeEvidence {
  model: string;
  category: string;
  split: "dev" | "holdout" | "live";
  attempts: number;
  successes: number;
  failures?: number;
  notes?: string;
}
export interface BetaPosterior { alpha: number; beta: number; mean: number; variance: number; sd: number; credibleLower95: number }
export function betaPosterior(successes: number, failures: number, prior?: { alpha: number; beta: number }): BetaPosterior {
  const a0 = prior?.alpha ?? 1, b0 = prior?.beta ?? 1;
  const alpha = a0 + Math.max(0, successes), beta = b0 + Math.max(0, failures);
  const mean = alpha / (alpha + beta);
  const variance = (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
  const sd = Math.sqrt(variance);
  // Normal approximation lower 95% bound, clamped to [0,1]; honest uncertainty indicator.
  const lower = Math.max(0, Math.min(1, mean - 1.645 * sd));
  return { alpha, beta, mean: Number(mean.toFixed(4)), variance: Number(variance.toFixed(6)), sd: Number(sd.toFixed(4)), credibleLower95: Number(lower.toFixed(4)) };
}
export function wilsonLowerBound(successes: number, n: number, z = 1.645): number {
  if (n <= 0) return 0;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return Math.max(0, (centre - margin) / denom);
}
export interface SpecializationDecision {
  model: string;
  category: string;
  devRate: number | null;
  holdoutRate: number | null;
  holdoutAttempts: number;
  posteriorHoldout: BetaPosterior | null;
  wilsonLower95: number | null;
  calibratedUncertaintyWidth: number | null;
  decision: "adopt" | "holdout_only" | "reject" | "insufficient_evidence";
  reason: string;
}
export function evaluateSpecialization(evidence: ModelOutcomeEvidence[], opts: { minHoldoutAttempts?: number; minWilsonLower?: number; minPosteriorMean?: number } = {}): SpecializationDecision[] {
  const minN = opts.minHoldoutAttempts ?? 8;
  const minLower = opts.minWilsonLower ?? 0.5;
  const minMean = opts.minPosteriorMean ?? 0.6;
  const keys = Array.from(new Set(evidence.map((e) => `${e.model}::${e.category}`)));
  return keys.map((k) => {
    const [model, category] = k.split("::");
    const all = evidence.filter((e) => e.model === model && e.category === category);
    const dev = all.filter((e) => e.split === "dev");
    const hold = all.filter((e) => e.split === "holdout" || e.split === "live");
    const devN = dev.reduce((a, e) => a + e.attempts, 0), devS = dev.reduce((a, e) => a + e.successes, 0);
    const hN = hold.reduce((a, e) => a + e.attempts, 0), hS = hold.reduce((a, e) => a + e.successes, 0);
    const post = hN > 0 ? betaPosterior(hS, hN - hS) : null;
    const lower = hN > 0 ? wilsonLowerBound(hS, hN) : null;
    const width = post ? Number((2 * 1.645 * post.sd).toFixed(4)) : null;
    let decision: SpecializationDecision["decision"]; let reason: string;
    if (devN > 0 && hN === 0) { decision = "insufficient_evidence"; reason = `dev evidence only (${devS}/${devN}); no independent holdout evidence — do not specialize from dev sample`; }
    else if (hN < minN) { decision = "holdout_only"; reason = `holdout n=${hN} < ${minN} required; insufficient power (dev ${devS}/${devN}, holdout ${hS}/${hN})`; }
    else if ((lower ?? 0) < minLower) { decision = "reject"; reason = `holdout Wilson lower95 ${lower?.toFixed(3)} < ${minLower} or rate too low; reject specialization`; }
    else if ((post?.mean ?? 0) < minMean) { decision = "reject"; reason = `holdout posterior mean ${post?.mean} < ${minMean}; reject specialization`; }
    else { decision = "adopt"; reason = `holdout evidence sufficient (${hS}/${hN}), Wilson lower95 ${lower?.toFixed(3)} >= ${minLower}, posterior mean ${post?.mean} >= ${minMean}`; }
    return { model, category, devRate: devN ? Number((devS / devN).toFixed(4)) : null, holdoutRate: hN ? Number((hS / hN).toFixed(4)) : null, holdoutAttempts: hN, posteriorHoldout: post, wilsonLower95: lower === null ? null : Number(lower.toFixed(4)), calibratedUncertaintyWidth: width, decision, reason };
  });
}
/** Conditional recovery probability with calibrated uncertainty given model/category/failure context. */
export function conditionalRecoveryProbability(evidence: { successes: number; failures: number }, opts: { priorAlpha?: number; priorBeta?: number } = {}): BetaPosterior & { probabilityAtLeast: (threshold: number) => number } {
  const post = betaPosterior(evidence.successes, evidence.failures, { alpha: opts.priorAlpha ?? 1, beta: opts.priorBeta ?? 1 });
  // Normal approximation tail probability; useful ranking, uncertainty stays explicit.
  const tail = (threshold: number) => { const z = (threshold - post.mean) / Math.max(1e-6, post.sd); return Math.max(0, Math.min(1, 1 - 0.5 * (1 + erf(z / Math.sqrt(2))))); };
  return { ...post, probabilityAtLeast: tail };
}
function erf(x: number): number { const s = Math.sign(x); const ax = Math.abs(x); const t = 1 / (1 + 0.3275911 * ax); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax); return s * y; }
/** Compare dev-only selection vs holdout-calibrated selection. */
export function overfittingGap(dev: { successes: number; attempts: number } | null, holdout: { successes: number; attempts: number } | null): { gap: number | null; warning: string } {
  if (!dev || !holdout || !dev.attempts || !holdout.attempts) return { gap: null, warning: "missing dev or holdout evidence" };
  const gap = Number((dev.successes / dev.attempts - holdout.successes / holdout.attempts).toFixed(4));
  return { gap, warning: gap >= 0.3 ? `overfitting warning: dev rate exceeds holdout rate by ${(gap * 100).toFixed(1)}pp` : "no large dev/holdout gap detected" };
}
