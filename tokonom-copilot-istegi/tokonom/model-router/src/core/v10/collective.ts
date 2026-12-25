/**
 * V10 collective reasoning + adaptive verification engine (WP150-WP215):
 * question decomposition, independent hypotheses, counterexample-first verification, blind
 * multi-level review, evidence-weighted consensus, verifier-of-verifiers, adversarial
 * verification master, adaptive verification depth/active selection/memory/quality saturation.
 * Deterministic engine primitives; no model calls and no production routing changes.
 */
import { createHash } from "node:crypto";

export interface SubQuestion { id: string; parentId: string | null; text: string; kind: "fact" | "constraint" | "edge_case" | "verification"; index: number }

export function decomposeQuestion(question: string): SubQuestion[] {
  const text = String(question ?? "").trim();
  if (!text) return [];
  const segments = text
    .replace(/\r?\n+/g, ". ")
    .split(/(?<=[?.!])\s+|\s+(?:and|also|plus|but)\s+(?=[a-z]+\s)/i)
    .map((s) => s.trim().replace(/^[?.!,\s]+|[?.!,\s]+$/g, ""))
    .filter((s) => s.length > 2);
  const parts = segments.length ? segments : [text];
  return parts.map((s, i) => {
    const lower = s.toLowerCase();
    const kind: SubQuestion["kind"] = /\b(edge|boundary|invalid|empty|error|overflow|race|concurr|null|negative)\b/.test(lower)
      ? "edge_case"
      : /\b(must|should|only|never|validate|reject|require|within|at most|at least)\b/.test(lower)
        ? "constraint"
        : /\b(verify|check|test|prove|confirm)\b/.test(lower)
          ? "verification"
          : "fact";
    return { id: `q${i + 1}`, parentId: null, text: s, kind, index: i };
  });
}

export interface EvidenceItem { source: string; weight: number; supports: boolean; evidenceClass?: "measured" | "verified" | "modeled" | "projected" | "unverified" }
export interface Hypothesis {
  id: string; claim: string; evidence: EvidenceItem[]; counterexamples: string[]; rejected?: boolean;
}

export class HypothesisBoard {
  private items = new Map<string, Hypothesis>();
  add(input: { id: string; claim: string; evidence?: EvidenceItem[] }): Hypothesis {
    const h: Hypothesis = { id: input.id, claim: input.claim, evidence: [...(input.evidence ?? [])], counterexamples: [] };
    this.items.set(h.id, h);
    return h;
  }
  get(id: string): Hypothesis | undefined { return this.items.get(id); }
  list(): Hypothesis[] { return Array.from(this.items.values()); }
  /** Counterexample-first: run independent counterexample checks before accepting a hypothesis. */
  counterexampleFirstVerify(id: string, checks: Array<{ name: string; run: (claim: string) => boolean | { pass: boolean; detail?: string } }>): { passed: boolean; checksRun: number; failures: Array<{ name: string; detail: string }> } {
    const h = this.items.get(id);
    if (!h) throw new Error(`unknown hypothesis: ${id}`);
    const failures: Array<{ name: string; detail: string }> = [];
    for (const c of checks) {
      let res: boolean | { pass: boolean; detail?: string };
      try { res = c.run(h.claim); } catch (e: any) { res = { pass: false, detail: String(e?.message ?? e) }; }
      const pass = typeof res === "boolean" ? res : !!res.pass;
      if (!pass) {
        const detail = typeof res === "object" && res?.detail ? res.detail : "counterexample found";
        failures.push({ name: c.name, detail });
        h.counterexamples.push(`${c.name}: ${detail}`);
      }
    }
    h.rejected = failures.length > 0;
    return { passed: failures.length === 0, checksRun: checks.length, failures };
  }
  /** Blind multi-level review: reviewers only see the hypothesis, never each other's verdicts. */
  blindReview<T>(id: string, reviewers: Array<{ id: string; level: number; review: (h: Readonly<Hypothesis>) => { verdict: "accept" | "reject" | "uncertain"; confidence: number; note?: string } }>): { id: string; reviews: Array<{ reviewerId: string; level: number; verdict: string; confidence: number; note?: string }>; consensus: "accept" | "reject" | "uncertain" } {
    const h = this.items.get(id);
    if (!h) throw new Error(`unknown hypothesis: ${id}`);
    const frozen = Object.freeze({ ...h, evidence: Object.freeze([...h.evidence]) as EvidenceItem[] });
    const reviews = reviewers.map((r) => ({ reviewerId: r.id, level: r.level, ...r.review(frozen as Readonly<Hypothesis>) }));
    const acceptW = reviews.filter((r) => r.verdict === "accept").reduce((a, r) => a + r.confidence, 0);
    const rejectW = reviews.filter((r) => r.verdict === "reject").reduce((a, r) => a + r.confidence, 0);
    const consensus = rejectW > acceptW ? "reject" : acceptW > rejectW ? "accept" : "uncertain";
    return { id, reviews, consensus };
  }
}

const EVIDENCE_CLASS_WEIGHT: Record<NonNullable<EvidenceItem["evidenceClass"]>, number> = { measured: 1, verified: 0.95, modeled: 0.55, projected: 0.45, unverified: 0.2 };

export function hypothesisScore(h: Hypothesis): number {
  if (h.rejected) return -Infinity;
  let support = 0, oppose = 0;
  for (const e of h.evidence) {
    const w = (Math.max(0, e.weight) || 1) * (e.evidenceClass ? EVIDENCE_CLASS_WEIGHT[e.evidenceClass] : 0.6);
    if (e.supports) support += w; else oppose += w;
  }
  return support - 1.25 * oppose - 0.5 * h.counterexamples.length;
}

export interface ConsensusResult {
  winner: Hypothesis | null;
  ranking: Array<{ id: string; score: number; supportWeight: number; opposeWeight: number }>;
  margin: number;
  confidence: "high" | "medium" | "low" | "none";
  dissent: string[];
}

export function evidenceWeightedConsensus(hypotheses: Hypothesis[], opts: { minMargin?: number } = {}): ConsensusResult {
  const rows = hypotheses.map((h) => {
    const supportWeight = h.evidence.filter((e) => e.supports).reduce((a, e) => a + Math.max(0, e.weight) * (e.evidenceClass ? EVIDENCE_CLASS_WEIGHT[e.evidenceClass] : 0.6), 0);
    const opposeWeight = h.evidence.filter((e) => !e.supports).reduce((a, e) => a + Math.max(0, e.weight) * (e.evidenceClass ? EVIDENCE_CLASS_WEIGHT[e.evidenceClass] : 0.6), 0);
    return { id: h.id, score: Number(hypothesisScore(h).toFixed(4)), supportWeight: Number(supportWeight.toFixed(3)), opposeWeight: Number(opposeWeight.toFixed(3)) };
  }).sort((a, b) => b.score - a.score);
  const active = rows.filter((r) => Number.isFinite(r.score));
  if (!active.length) return { winner: null, ranking: rows, margin: 0, confidence: "none", dissent: rows.map((r) => r.id) };
  const margin = active.length > 1 ? Number((active[0].score - active[1].score).toFixed(4)) : active[0].score;
  const minMargin = opts.minMargin ?? 0.5;
  const winnerH = hypotheses.find((h) => h.id === active[0].id) ?? null;
  const confidence = active[0].supportWeight <= 0 ? "low" : margin >= minMargin * 2 ? "high" : margin >= minMargin ? "medium" : "low";
  const dissent = rows.filter((r) => r.id !== active[0].id && Number.isFinite(r.score) && active[0].score - r.score < minMargin).map((r) => r.id);
  return { winner: winnerH, ranking: rows, margin, confidence, dissent };
}

export interface VerifierTrackRecord { id: string; correct: number; total: number; falsePass: number; falseFail: number; costMs: number }
export function verifierOfVerifiers(records: VerifierTrackRecord[]): { ranking: Array<{ id: string; accuracy: number; calibratedWeight: number; brier: number }>; recommended: string | null } {
  const ranking = records.map((r) => {
    const n = Math.max(1, r.total);
    const accuracy = r.correct / n;
    const errorRate = (r.falsePass + r.falseFail) / n;
    const brier = (r.falsePass + r.falseFail) / Math.max(1, n); // simple empirical error (honest proxy, not probabilistic Brier)
    const calibratedWeight = Math.max(0.05, accuracy * (1 - 0.5 * errorRate) - (r.falsePass / n) * 0.25) / (1 + r.costMs / 100000);
    return { id: r.id, accuracy: Number(accuracy.toFixed(4)), calibratedWeight: Number(calibratedWeight.toFixed(4)), brier: Number(brier.toFixed(4)) };
  }).sort((a, b) => b.calibratedWeight - a.calibratedWeight);
  return { ranking, recommended: ranking[0]?.id ?? null };
}

/** Adversarial verification master: produces challenge prompts and runs challenge predicates. */
export function adversarialChallenges(claim: string): Array<{ id: string; kind: "boundary" | "counterexample" | "security" | "performance" | "spec"; challenge: string }> {
  const base = String(claim ?? "").slice(0, 200);
  return [
    { id: "ch_boundary", kind: "boundary", challenge: `Boundary: find an input at a threshold/empty/max case where (${base}) fails.` },
    { id: "ch_counterexample", kind: "counterexample", challenge: `Counterexample: construct a minimal valid input that contradicts (${base}).` },
    { id: "ch_security", kind: "security", challenge: `Security: test hostile input/injection/escape against (${base}).` },
    { id: "ch_perf", kind: "performance", challenge: `Performance: check worst-case size/complexity of (${base}).` },
    { id: "ch_spec", kind: "spec", challenge: `Spec: verify every requirement, not only examples, for (${base}).` },
  ];
}

export interface VerifierCandidate { id: string; costMs: number; expectedInformationGain: number; requiresDepth?: number }
export interface VerificationRecord { artifactKey: string; verifierId: string; passed: boolean; depth: number; at: number; finding?: string }

export interface VerificationDecision { artifactKey: string; depth: number; selected: string[]; reuseMemory: boolean; stopReason: string; projectedCalls: number }

export class AdaptiveVerificationPolicy {
  private memory = new Map<string, VerificationRecord[]>();
  constructor(private opts: { maxDepth?: number; now?: () => number } = {}) {}
  private now() { return (this.opts.now ?? Date.now)(); }
  private key(artifactKey: string, verifierVersion = "v1") { return `${artifactKey}::${verifierVersion}`; }
  /** Look up previously verified artifacts (verification memory reuse). */
  lookupVerified(artifactKey: string, requiredDepth: number, verifierVersion = "v1"): VerificationRecord | null {
    const recs = this.memory.get(this.key(artifactKey, verifierVersion)) ?? [];
    const pass = recs.filter((r) => r.passed && r.depth >= requiredDepth).sort((a, b) => b.at - a.at)[0];
    return pass ?? null;
  }
  decide(input: { artifactKey: string; risk: number; uncertainty: number; impact: number; verifiers: VerifierCandidate[]; budgetCalls?: number; priorVerdicts?: boolean[]; verifierVersion?: string }): VerificationDecision {
    const maxDepth = this.opts.maxDepth ?? 4;
    const artifactKey = input.artifactKey;
    const rawDepth = 1 + Math.round(3 * Math.max(input.risk, input.uncertainty) * (0.5 + 0.5 * input.impact));
    const depth = Math.max(1, Math.min(maxDepth, rawDepth));
    // Verification memory: reuse a prior passing verification at sufficient depth -> zero new calls.
    const prior = this.lookupVerified(artifactKey, depth, input.verifierVersion ?? "v1");
    if (prior) return { artifactKey, depth, selected: [], reuseMemory: true, stopReason: `verified artifact reused from memory (verifier ${prior.verifierId}, depth ${prior.depth})`, projectedCalls: 0 };
    // Active selection: choose verifiers by expected information gain per cost, up to depth.
    const budget = Math.max(1, Math.min(depth, input.budgetCalls ?? depth));
    const ranked = [...input.verifiers].sort((a, b) => (b.expectedInformationGain / Math.max(1, b.costMs)) - (a.expectedInformationGain / Math.max(1, a.costMs)));
    const selected: string[] = [];
    for (const v of ranked) {
      if (selected.length >= budget) break;
      if ((v.requiresDepth ?? 1) > depth) continue;
      selected.push(v.id);
    }
    // Quality saturation: if prior verdicts at same depth are already consistent, stop early.
    if (input.priorVerdicts && input.priorVerdicts.length >= 2) {
      const allSame = input.priorVerdicts.every((v) => v === input.priorVerdicts![0]);
      if (allSame && selected.length > 1) return { artifactKey, depth, selected: selected.slice(0, 1), reuseMemory: false, stopReason: "quality saturation: prior verdicts consistent; minimal active verifier retained", projectedCalls: 1 };
    }
    return { artifactKey, depth, selected, reuseMemory: false, stopReason: selected.length ? "active selection by expected information gain per cost" : "no eligible verifier", projectedCalls: selected.length };
  }
  record(rec: VerificationRecord): void {
    const k = this.key(rec.artifactKey);
    const arr = this.memory.get(k) ?? [];
    arr.push(rec);
    if (arr.length > 50) arr.splice(0, arr.length - 50);
    this.memory.set(k, arr);
  }
  history(artifactKey: string): VerificationRecord[] { return [...(this.memory.get(this.key(artifactKey)) ?? [])]; }
}

export function artifactEvidenceKey(content: string, verifierVersion = "v1"): string {
  return createHash("sha256").update(`${verifierVersion}\n${content}`).digest("hex").slice(0, 24);
}
