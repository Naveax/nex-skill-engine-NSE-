/**
 * V19 Model Intelligence Registry (WP745–WP750), Unified Quota Manager (WP751), Provider Health Monitor (WP752).
 * Only verified outcomes with evidence update verified capabilities. Unverified claims/null values are
 * kept separate and never turned into invented scores. Model weight training is not claimed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NormalizedProviderError } from "./adapters.ts";

export const MODEL_CAPABILITY_CATEGORIES = [
  "Python", "Rust", "C++", "C#", "JavaScript", "TypeScript", "PowerShell", "SQL", "Frontend", "Backend", "System architecture",
  "Cybersecurity", "Debugging", "Refactoring", "Algorithms", "Mathematics", "Logical reasoning", "Research", "Documentation",
  "Long-context analysis", "Vision", "Tool execution", "Structured output", "Independent verification",
] as const;
export type ModelCapabilityCategory = (typeof MODEL_CAPABILITY_CATEGORIES)[number];

export interface CapabilityStat {
  verifiedSuccesses: number; failures: number; sampleSize: number;
  successRate: number | null; wilsonLower: number | null;
  firstPassSamples: number; firstPassSuccesses: number; firstPassAccuracy: number | null;
  finalVerifiedAccuracy: number | null;
  avgLatencyMs: number | null; avgListCostUsd: number | null;
  lastVerifiedAt: number | null; confidence: "none" | "low" | "medium" | "high";
}
export interface UnverifiedCapabilityClaim { source: string; claim: string; at: number; note: string }
export interface ModelIntelligenceRecord {
  providerId: string; modelId: string; revision: string | null;
  verified: Record<string, CapabilityStat>;
  unverifiedClaims: UnverifiedCapabilityClaim[];
  previousRevisions: Array<{ revision: string; archivedAt: number; verified: Record<string, CapabilityStat>; reason: string }>;
  updatedAt: number;
}
export interface VerifiedOutcomeInput {
  providerId: string; modelId: string; revision?: string | null; category: ModelCapabilityCategory | string;
  verifiedSuccess: boolean; firstPass?: boolean | null; latencyMs?: number | null; listCostUsd?: number | null;
  evidenceRef: string; taskId: string; at?: number;
}

function wilsonLowerBound(successes: number, n: number, z = 1.96): number | null {
  if (n <= 0) return null;
  const p = successes / n; const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n); const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (centre - margin) / denom);
}
function emptyStat(): CapabilityStat {
  return { verifiedSuccesses: 0, failures: 0, sampleSize: 0, successRate: null, wilsonLower: null, firstPassSamples: 0, firstPassSuccesses: 0, firstPassAccuracy: null, finalVerifiedAccuracy: null, avgLatencyMs: null, avgListCostUsd: null, lastVerifiedAt: null, confidence: "none" };
}
function confidenceFor(n: number): CapabilityStat["confidence"] { return n >= 30 ? "high" : n >= 10 ? "medium" : n >= 3 ? "low" : "none"; }

export class ModelIntelligenceRegistry {
  readonly filePath: string | null; readonly now: () => number;
  private records = new Map<string, ModelIntelligenceRecord>();
  readonly rejected = { missingEvidence: 0, unverifiedClaimsNotMerged: 0 };
  constructor(opts: { filePath?: string | null; now?: () => number } = {}) { this.filePath = opts.filePath ?? null; this.now = opts.now ?? Date.now; this.load(); }
  private key(providerId: string, modelId: string): string { return `${providerId}/${modelId}`; }
  private load(): void { if (!this.filePath || !existsSync(this.filePath)) return; try { const raw = JSON.parse(readFileSync(this.filePath, "utf8")); if (raw?.schema === "v19.modelIntelligence.v1" && Array.isArray(raw.records)) for (const r of raw.records) this.records.set(this.key(r.providerId, r.modelId), r); } catch {} }
  private persist(): void { if (!this.filePath) return; mkdirSync(dirname(this.filePath), { recursive: true }); writeFileSync(this.filePath, JSON.stringify({ schema: "v19.modelIntelligence.v1", generatedAt: this.now(), records: Array.from(this.records.values()) }, null, 2) + "\n", "utf8"); }
  private getOrCreate(providerId: string, modelId: string, revision: string | null): ModelIntelligenceRecord {
    const k = this.key(providerId, modelId); let r = this.records.get(k);
    if (!r) { r = { providerId, modelId, revision, verified: {}, unverifiedClaims: [], previousRevisions: [], updatedAt: this.now() }; this.records.set(k, r); }
    else if (revision !== null && revision !== undefined && r.revision !== revision && Object.keys(r.verified).length > 0) {
      r.previousRevisions.push({ revision: r.revision ?? "unknown-before", archivedAt: this.now(), verified: JSON.parse(JSON.stringify(r.verified)), reason: "model revision changed; prior verified evidence archived and not reused" });
      r.verified = {}; r.revision = revision;
    } else if (revision !== null && revision !== undefined && r.revision === null) r.revision = revision;
    return r;
  }
  /** Record a verified task outcome. Requires verified evidence reference + taskId; otherwise ignored. */
  recordVerifiedOutcome(input: VerifiedOutcomeInput): { accepted: boolean; stat: CapabilityStat | null; reason: string } {
    if (!input.evidenceRef || !String(input.evidenceRef).trim() || !input.taskId) { this.rejected.missingEvidence++; return { accepted: false, stat: null, reason: "verified outcome requires evidenceRef and taskId" }; }
    const r = this.getOrCreate(input.providerId, input.modelId, input.revision ?? null);
    const cat = String(input.category); const st = r.verified[cat] ?? emptyStat(); const at = input.at ?? this.now();
    st.sampleSize++;
    if (input.verifiedSuccess) st.verifiedSuccesses++; else st.failures++;
    st.successRate = st.verifiedSuccesses / st.sampleSize;
    st.wilsonLower = wilsonLowerBound(st.verifiedSuccesses, st.sampleSize);
    st.finalVerifiedAccuracy = st.successRate;
    if (typeof input.firstPass === "boolean") { st.firstPassSamples++; if (input.firstPass) st.firstPassSuccesses++; st.firstPassAccuracy = st.firstPassSuccesses / st.firstPassSamples; }
    if (typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs)) st.avgLatencyMs = st.avgLatencyMs === null ? input.latencyMs : Number(((st.avgLatencyMs * (st.sampleSize - 1) + input.latencyMs) / st.sampleSize).toFixed(2));
    if (typeof input.listCostUsd === "number" && Number.isFinite(input.listCostUsd)) st.avgListCostUsd = st.avgListCostUsd === null ? input.listCostUsd : Number(((st.avgListCostUsd * (st.sampleSize - 1) + input.listCostUsd) / st.sampleSize).toFixed(8));
    st.lastVerifiedAt = at; st.confidence = confidenceFor(st.sampleSize);
    r.verified[cat] = st; r.updatedAt = at; this.persist();
    return { accepted: true, stat: { ...st }, reason: "verified outcome recorded" };
  }
  /** Store an explicitly UNVERIFIED claim; never creates verified scores and never enters verified stats. */
  addUnverifiedClaim(input: { providerId: string; modelId: string; source: string; claim: string }): { recorded: boolean; reason: string } {
    if (!input.claim || !input.source) return { recorded: false, reason: "claim/source required" };
    const r = this.getOrCreate(input.providerId, input.modelId, null);
    r.unverifiedClaims.push({ source: input.source, claim: input.claim.slice(0, 500), at: this.now(), note: "UNVERIFIED CLAIM — not used for routing score" });
    r.updatedAt = this.now(); this.rejected.unverifiedClaimsNotMerged++; this.persist();
    return { recorded: true, reason: "stored separately as unverified; not merged into verified capability stats" };
  }
  getRecord(providerId: string, modelId: string): ModelIntelligenceRecord | null { const r = this.records.get(this.key(providerId, modelId)); return r ? JSON.parse(JSON.stringify(r)) : null; }
  getCapability(providerId: string, modelId: string, category: ModelCapabilityCategory | string): CapabilityStat | null { const r = this.records.get(this.key(providerId, modelId)); const s = r?.verified[String(category)]; return s ? { ...s } : null; }
  /** Dashboard view: verified stats separated from unverified claims/unknown capability values. */
  snapshot(providers: Array<{ providerId: string; modelId: string; displayName?: string; revision?: string | null; knownCapabilities?: Record<string, boolean | null> }> = []) {
    const keys = new Set<string>([...this.records.keys(), ...providers.map((p) => this.key(p.providerId, p.modelId))]);
    return {
      schema: "v19.modelIntelligence.snapshot.v1", generatedAt: this.now(), categories: [...MODEL_CAPABILITY_CATEGORIES], rejected: { ...this.rejected },
      models: Array.from(keys).map((k) => {
        const [providerId, ...rest] = k.split("/"); const modelId = rest.join("/"); const r = this.records.get(k); const meta = providers.find((p) => p.providerId === providerId && p.modelId === modelId);
        return {
          providerId, modelId, displayName: meta?.displayName ?? modelId, revision: r?.revision ?? meta?.revision ?? null,
          verifiedCapabilities: r ? Object.fromEntries(Object.entries(r.verified).map(([cat, st]) => [cat, { ...st }])) : {},
          verifiedStrengthCategories: r ? Object.entries(r.verified).filter(([, st]) => st.sampleSize >= 3 && (st.wilsonLower ?? 0) >= 0.5).sort((a, b) => (b[1].wilsonLower ?? 0) - (a[1].wilsonLower ?? 0)).map(([cat]) => cat) : [],
          verifiedWeakCategories: r ? Object.entries(r.verified).filter(([, st]) => st.sampleSize >= 3 && (st.wilsonLower ?? 0) < 0.5).map(([cat]) => cat) : [],
          unknownOrUnverifiedCapabilities: meta?.knownCapabilities ?? null,
          unverifiedClaims: r?.unverifiedClaims ?? [],
          previousRevisions: r?.previousRevisions ?? [],
          updatedAt: r?.updatedAt ?? null, verifiedDataPresent: !!(r && Object.keys(r.verified).length > 0),
        };
      }),
    };
  }
  /** Recommend verified models for a category (verified-only by default). Cold-start models are returned separately. */
  recommendForCategory(input: { providerId?: string; category: ModelCapabilityCategory | string; minSamples?: number; candidateKeys?: Array<{ providerId: string; modelId: string }> }) {
    const minSamples = input.minSamples ?? 1; const ranked: any[] = []; const coldStart: any[] = [];
    const candidates = input.candidateKeys ?? Array.from(this.records.values()).map((r) => ({ providerId: r.providerId, modelId: r.modelId }));
    for (const c of candidates) {
      const r = this.records.get(this.key(c.providerId, c.modelId)); const st = r?.verified[String(input.category)];
      if (!st || st.sampleSize === 0) { coldStart.push({ ...c, reason: "no verified evidence in category; cold-start exploration policy applies" }); continue; }
      if (st.sampleSize < minSamples) continue;
      ranked.push({ ...c, sampleSize: st.sampleSize, successRate: st.successRate, wilsonLower: st.wilsonLower, avgLatencyMs: st.avgLatencyMs, avgListCostUsd: st.avgListCostUsd, confidence: st.confidence });
    }
    ranked.sort((a, b) => (b.wilsonLower ?? 0) - (a.wilsonLower ?? 0) || (b.sampleSize - a.sampleSize) || ((a.avgListCostUsd ?? Infinity) - (b.avgListCostUsd ?? Infinity)));
    return { category: input.category, verifiedRanking: ranked, coldStartCandidates: coldStart, note: "ranking uses only verified evidence; no name-based scores" };
  }
  /** WP748 exploratory cold-start policy for models with insufficient verified evidence. */
  explorationPolicy(input: { providerId: string; modelId: string; category: string; taskRisk: 0 | 1 | 2 | 3 | 4; maxBudgetUsd: number; requestedCalls?: number }): { allowed: boolean; maxCalls: number; maxBudgetUsd: number; requireIndependentVerification: true; reason: string; coldStart: boolean } {
    const st = this.getCapability(input.providerId, input.modelId, input.category); const n = st?.sampleSize ?? 0; const cold = n < 3;
    if (!cold) return { allowed: true, maxCalls: Math.max(1, Math.min(input.requestedCalls ?? 1, 3)), maxBudgetUsd: Math.max(0, input.maxBudgetUsd), requireIndependentVerification: true, reason: `verified samples=${n}; normal routing permitted with verification`, coldStart: false };
    if (input.taskRisk >= 2) return { allowed: false, maxCalls: 0, maxBudgetUsd: 0, requireIndependentVerification: true, reason: `cold-start model (verified samples=${n}) cannot be sole executor for risk>=2/security/production task`, coldStart: true };
    return { allowed: true, maxCalls: 1, maxBudgetUsd: Math.min(Math.max(0, input.maxBudgetUsd), 0), requireIndependentVerification: true, reason: `cold-start exploration restricted to low-risk (${input.taskRisk}) single-call task with independent verification, zero paid budget`, coldStart: true };
  }
  /** WP749 pairwise error correlation (phi) over shared tasks; consensus is never treated as proof. */
  errorCorrelation(outcomes: Array<{ taskId: string; providerId: string; modelId: string; success: boolean }>) {
    const models = Array.from(new Set(outcomes.map((o) => `${o.providerId}/${o.modelId}`)));
    const map = new Map<string, Map<string, boolean>>();
    for (const o of outcomes) { const k = `${o.providerId}/${o.modelId}`; if (!map.has(k)) map.set(k, new Map()); map.get(k)!.set(o.taskId, o.success); }
    const pairs: any[] = [];
    for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
      const a = models[i], b = models[j]; const ta = map.get(a)!, tb = map.get(b)!; const shared = Array.from(ta.keys()).filter((t) => tb.has(t));
      if (!shared.length) continue;
      let bothFail = 0, bothSuccess = 0, aOnly = 0, bOnly = 0;
      for (const t of shared) { const sa = ta.get(t)!, sb = tb.get(t)!; if (sa && sb) bothSuccess++; else if (!sa && !sb) bothFail++; else if (sa) aOnly++; else bOnly++; }
      const n = shared.length; const num = bothSuccess * (n - bothSuccess - aOnly - bOnly) - aOnly * bOnly; const den = Math.sqrt((bothSuccess + aOnly) * (bothSuccess + bOnly) * (bothFail + aOnly) * (bothFail + bOnly));
      const phi = den > 0 ? Number((num / den).toFixed(4)) : null;
      pairs.push({ a, b, sharedTasks: n, bothFail, bothSuccess, aOnly, bOnly, phi, highCorrelation: phi !== null && phi >= 0.7, note: "high error correlation / consensus is not independent verification proof" });
    }
    return { pairs, note: "error correlation computed over shared verified task outcomes; model consensus is never treated as proof" };
  }
  /** WP749 diversity selection: prefer distinct provider/model family; do not add unnecessary models beyond n. */
  selectDiverseModels(input: { candidates: Array<{ providerId: string; modelId: string; score: number }>; n: number }): { selected: Array<{ providerId: string; modelId: string; score: number; reason: string }>; skipped: Array<{ providerId: string; modelId: string; reason: string }> } {
    const sorted = [...input.candidates].sort((a, b) => b.score - a.score); const selected: any[] = []; const skipped: any[] = [];
    const familyOf = (m: { modelId: string }) => m.modelId.toLowerCase().replace(/[-_.]?(free|chat|instruct|latest|\d+(\.\d+)*)$/g, "").split(/[-_.]/)[0] || m.modelId.toLowerCase();
    for (const c of sorted) {
      if (selected.length >= Math.max(0, input.n)) { skipped.push({ ...c, reason: "enough models selected (avoid unnecessary model count)" }); continue; }
      const sameFamily = selected.find((s) => s.providerId === c.providerId && familyOf(s) === familyOf(c));
      const sameProvider = selected.find((s) => s.providerId === c.providerId && s.modelId === c.modelId);
      if (sameProvider) { skipped.push({ ...c, reason: "duplicate model" }); continue; }
      if (sameFamily && sorted.some((x) => x.providerId !== c.providerId && !selected.some((s) => s.providerId === x.providerId && familyOf(s) === familyOf(x)) && x.score >= c.score * 0.7)) { skipped.push({ ...c, reason: "correlated same-family model skipped in favor of independent family" }); continue; }
      selected.push({ ...c, reason: selected.length === 0 ? "top scored" : "diverse provider/model family" });
    }
    return { selected, skipped };
  }
}

// ---------------- WP751 Unified Quota Management ----------------

export interface QuotaLimits {
  requestsPerMinute?: number | null; tokensPerMinute?: number | null; requestsPerDay?: number | null; tokensPerMonth?: number | null;
  concurrentRequests?: number | null; subscriptionAllowance?: number | null; resetAt?: number | null;
}
export interface QuotaCheckResult { allowed: boolean; state: "ok" | "rate_limited" | "quota_exhausted" | "unknown"; reasons: string[]; unknownQuota: boolean; group?: string | null }
interface QuotaCounter { windowStart: number; requests: number; tokens: number; dayStart: number; dayRequests: number; monthStart: number; monthTokens: number; active: number }
function freshCounter(now: number): QuotaCounter { return { windowStart: now, requests: 0, tokens: 0, dayStart: new Date(now).setUTCHours(0, 0, 0, 0), dayRequests: 0, monthStart: Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1), monthTokens: 0, active: 0 }; }

export class UnifiedQuotaManager {
  private providerGroups = new Map<string, string>();
  private limits = new Map<string, QuotaLimits>();
  private counters = new Map<string, QuotaCounter>();
  readonly now: () => number;
  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }
  registerProvider(providerId: string, opts: { sharedQuotaGroup?: string | null; limits?: QuotaLimits } = {}): void {
    if (opts.sharedQuotaGroup) this.providerGroups.set(providerId, opts.sharedQuotaGroup);
    if (opts.limits) this.setLimits(providerId, opts.limits);
    if (!this.counters.has(providerId)) this.counters.set(providerId, freshCounter(this.now()));
  }
  /** Set limits for a provider id or for a shared group using id 'group:<name>'. */
  setLimits(id: string, limits: QuotaLimits): void { this.limits.set(id, { ...this.limits.get(id), ...limits }); if (!this.counters.has(id)) this.counters.set(id, freshCounter(this.now())); }
  private resetCounter(c: QuotaCounter, now: number): void {
    if (now - c.windowStart >= 60_000) { c.windowStart = now; c.requests = 0; c.tokens = 0; }
    const dayStart = new Date(now).setUTCHours(0, 0, 0, 0); if (dayStart !== c.dayStart) { c.dayStart = dayStart; c.dayRequests = 0; }
    const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1); if (monthStart !== c.monthStart) { c.monthStart = monthStart; c.monthTokens = 0; }
  }
  private ownersFor(providerId: string): Array<{ kind: "provider" | "group"; id: string }> {
    const owners: Array<{ kind: "provider" | "group"; id: string }> = [{ kind: "provider", id: providerId }];
    const g = this.providerGroups.get(providerId); if (g) owners.push({ kind: "group", id: `group:${g}` });
    return owners;
  }
  check(providerId: string, opts: { estimatedTokens?: number | null; now?: number } = {}): QuotaCheckResult {
    const now = opts.now ?? this.now(); const tokens = opts.estimatedTokens ?? 0; const reasons: string[] = []; let allowed = true; let state: QuotaCheckResult["state"] = "ok"; let anyKnown = false; let anyUnknown = false;
    for (const owner of this.ownersFor(providerId)) {
      const lim = this.limits.get(owner.id) ?? (owner.kind === "provider" ? this.limits.get(providerId) : undefined);
      if (!lim) { anyUnknown = true; continue; }
      const c = this.counters.get(owner.id) ?? freshCounter(now); this.counters.set(owner.id, c); this.resetCounter(c, now);
      const label = owner.id;
      const hasAny = [lim.requestsPerMinute, lim.tokensPerMinute, lim.requestsPerDay, lim.tokensPerMonth, lim.concurrentRequests].some((v) => typeof v === "number");
      if (!hasAny) { anyUnknown = true; continue; }
      anyKnown = true;
      if (typeof lim.requestsPerMinute === "number" && c.requests + 1 > lim.requestsPerMinute) { allowed = false; state = "rate_limited"; reasons.push(`${label}: requestsPerMinute exceeded (${c.requests}/${lim.requestsPerMinute})`); }
      if (typeof lim.tokensPerMinute === "number" && c.tokens + tokens > lim.tokensPerMinute) { allowed = false; state = state === "ok" ? "rate_limited" : state; reasons.push(`${label}: tokensPerMinute exceeded (${c.tokens + tokens}/${lim.tokensPerMinute})`); }
      if (typeof lim.requestsPerDay === "number" && c.dayRequests + 1 > lim.requestsPerDay) { allowed = false; state = "quota_exhausted"; reasons.push(`${label}: requestsPerDay exceeded`); }
      if (typeof lim.tokensPerMonth === "number" && c.monthTokens + tokens > lim.tokensPerMonth) { allowed = false; state = "quota_exhausted"; reasons.push(`${label}: tokensPerMonth exceeded`); }
      if (typeof lim.concurrentRequests === "number" && c.active + 1 > lim.concurrentRequests) { allowed = false; state = "rate_limited"; reasons.push(`${label}: concurrentRequests limit (${c.active}/${lim.concurrentRequests})`); }
    }
    if (!allowed) return { allowed: false, state, reasons, unknownQuota: anyUnknown, group: this.providerGroups.get(providerId) ?? null };
    if (!anyKnown) return { allowed: true, state: "unknown", reasons: ["quota limits unknown; capacity is UNKNOWN and must not be reported as independent unlimited capacity"], unknownQuota: true, group: this.providerGroups.get(providerId) ?? null };
    return { allowed: true, state: "ok", reasons: ["within configured quota"], unknownQuota: anyUnknown, group: this.providerGroups.get(providerId) ?? null };
  }
  recordRequest(providerId: string, opts: { tokens?: number; now?: number } = {}): void {
    const now = opts.now ?? this.now(); const tokens = Math.max(0, opts.tokens ?? 0);
    for (const owner of this.ownersFor(providerId)) {
      const c = this.counters.get(owner.id) ?? freshCounter(now); this.counters.set(owner.id, c); this.resetCounter(c, now);
      c.requests++; c.tokens += tokens; c.dayRequests++; c.monthTokens += tokens;
    }
  }
  reserveConcurrency(providerId: string, opts: { now?: number } = {}): { ok: boolean; release: () => void; reason: string } {
    const chk = this.check(providerId, { now: opts.now }); if (!chk.allowed) return { ok: false, release: () => {}, reason: chk.reasons.join("; ") };
    const owners = this.ownersFor(providerId); const now = opts.now ?? this.now();
    for (const owner of owners) { const c = this.counters.get(owner.id) ?? freshCounter(now); this.counters.set(owner.id, c); this.resetCounter(c, now); c.active++; }
    let released = false;
    return { ok: true, reason: "reserved", release: () => { if (released) return; released = true; for (const owner of owners) { const c = this.counters.get(owner.id); if (c) c.active = Math.max(0, c.active - 1); } } };
  }
  snapshot(opts: { providerIds?: string[] } = {}) {
    const now = this.now(); const ids = opts.providerIds ?? Array.from(new Set([...this.counters.keys(), ...this.limits.keys(), ...this.providerGroups.keys()]));
    return {
      schema: "v19.quota.snapshot.v1", generatedAt: now,
      providers: ids.map((id) => { const c = this.counters.get(id); if (c) this.resetCounter(c, now); const lim = this.limits.get(id) ?? null; const check = this.check(id, { now }); return { id, sharedQuotaGroup: this.providerGroups.get(id) ?? null, limits: lim, limitsKnown: !!lim && Object.values(lim).some((v) => typeof v === "number"), state: check.state, allowed: check.allowed, counters: c ? { minuteRequests: c.requests, minuteTokens: c.tokens, dayRequests: c.dayRequests, monthTokens: c.monthTokens, activeConcurrent: c.active } : null }; }),
      note: "shared quota groups are aggregated once; unknown quota remains UNKNOWN and is not summed as independent capacity",
    };
  }
}

// ---------------- WP752 Provider Health Monitoring ----------------
export type ProviderHealthState = "HEALTHY" | "DEGRADED" | "RATE_LIMITED" | "QUOTA_EXHAUSTED" | "UNAVAILABLE" | "AUTH_REQUIRED" | "BLOCKED" | "DISABLED";
export interface ProviderHealthRecord { providerId: string; state: ProviderHealthState; detail: string; consecutiveFailures: number; successes: number; failures: number; latencyEwmaMs: number | null; lastChangeAt: number; lastCheckedAt: number | null; cooldownUntil: number | null }

export class ProviderHealthMonitor {
  private records = new Map<string, ProviderHealthRecord>();
  readonly now: () => number; private cooldownMs: number;
  constructor(opts: { now?: () => number; cooldownMs?: number } = {}) { this.now = opts.now ?? Date.now; this.cooldownMs = opts.cooldownMs ?? 30_000; }
  private getOrCreate(providerId: string): ProviderHealthRecord { let r = this.records.get(providerId); if (!r) { const t = this.now(); r = { providerId, state: "HEALTHY", detail: "not yet checked", consecutiveFailures: 0, successes: 0, failures: 0, latencyEwmaMs: null, lastChangeAt: t, lastCheckedAt: null, cooldownUntil: null }; this.records.set(providerId, r); } return r; }
  setState(providerId: string, state: ProviderHealthState, detail: string): ProviderHealthRecord { const r = this.getOrCreate(providerId); const t = this.now(); if (r.state !== state) { r.state = state; r.lastChangeAt = t; } r.detail = detail.slice(0, 300); r.lastCheckedAt = t; if (state === "RATE_LIMITED" || state === "DEGRADED") r.cooldownUntil = t + this.cooldownMs; else if (state === "HEALTHY") r.cooldownUntil = null; return { ...r }; }
  recordSuccess(providerId: string, latencyMs?: number | null): ProviderHealthRecord {
    const r = this.getOrCreate(providerId); const t = this.now(); r.successes++; r.consecutiveFailures = 0; r.lastCheckedAt = t; r.state = "HEALTHY"; r.detail = "last operation succeeded"; r.cooldownUntil = null;
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) r.latencyEwmaMs = r.latencyEwmaMs === null ? latencyMs : Number((r.latencyEwmaMs * 0.7 + latencyMs * 0.3).toFixed(1));
    return { ...r };
  }
  recordFailure(providerId: string, err: NormalizedProviderError): ProviderHealthRecord {
    const r = this.getOrCreate(providerId); const t = this.now(); r.failures++; r.consecutiveFailures++; r.lastCheckedAt = t; r.detail = `${err.category}: ${err.message}`.slice(0, 300);
    let next: ProviderHealthState;
    if (err.category === "rate_limit") next = "RATE_LIMITED";
    else if (err.category === "quota_exhausted") next = "QUOTA_EXHAUSTED";
    else if (err.category === "auth") next = "AUTH_REQUIRED";
    else if (err.category === "unsupported") next = "DEGRADED";
    else if (r.consecutiveFailures >= 2 || err.category === "unavailable" || err.category === "timeout") next = "UNAVAILABLE";
    else next = "DEGRADED";
    if (r.state !== next) { r.state = next; r.lastChangeAt = t; }
    r.cooldownUntil = (next === "RATE_LIMITED" || next === "DEGRADED") ? t + this.cooldownMs : null;
    return { ...r };
  }
  get(providerId: string): ProviderHealthRecord { return { ...this.getOrCreate(providerId) }; }
  availableForRouting(providerId: string, opts: { now?: number; allowDegraded?: boolean } = {}): { available: boolean; state: ProviderHealthState; reason: string } {
    const r = this.getOrCreate(providerId); const now = opts.now ?? this.now();
    if (r.state === "HEALTHY") return { available: true, state: r.state, reason: "healthy" };
    if (r.state === "DEGRADED") {
      if (r.cooldownUntil !== null && now < r.cooldownUntil) return { available: false, state: r.state, reason: "degraded cooldown active" };
      if (opts.allowDegraded) return { available: true, state: r.state, reason: "degraded but fallback allowed" };
      return { available: false, state: r.state, reason: "degraded" };
    }
    if (r.state === "RATE_LIMITED" && r.cooldownUntil !== null && now >= r.cooldownUntil) return { available: true, state: "HEALTHY", reason: "rate-limit cooldown elapsed; probe permitted" };
    return { available: false, state: r.state, reason: `state ${r.state}` };
  }
  snapshot(): { schema: string; generatedAt: number; providers: ProviderHealthRecord[] } { return { schema: "v19.providerHealth.v1", generatedAt: this.now(), providers: Array.from(this.records.values()).map((r) => ({ ...r })) }; }
}
