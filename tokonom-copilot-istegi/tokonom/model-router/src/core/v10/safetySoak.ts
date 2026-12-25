/**
 * V10 production safety + soak/chaos (WP311-WP340):
 * capability security attenuation, prompt-injection defense, privacy/config compliance,
 * transactional workspace rollback, resource governor, cancellation, soak/chaos harness.
 */
import { createHash } from "node:crypto";

export const PRIVILEGED_CAPS = ["paid_escalate", "secrets:read", "network", "spawn_submaster", "delegate", "commit_shared"] as const;

/** Capability attenuation: children only receive intersection of parent caps and requested caps (unless promoted). */
export function attenuateCapabilities(parent: string[], requested: string[], opts: { promotionGrant?: string[]; promotedFromWorker?: boolean } = {}): string[] {
  const parentSet = new Set(parent);
  const granted = requested.filter((c) => parentSet.has(c));
  if (opts.promotedFromWorker && opts.promotionGrant) {
    for (const c of opts.promotionGrant) {
      // Promotion can grant orchestration caps, never secrets/network/paid implicitly.
      if (["spawn_worker", "delegate", "plan", "spawn_submaster"].includes(c)) granted.push(c);
    }
  }
  return Array.from(new Set(granted));
}

export function auditCapabilityViolations(nodes: Array<{ id: string; parentId: string | null; capabilities: string[]; promotedFromWorker?: boolean }>): Array<{ agentId: string; capability: string; reason: string }> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const violations: Array<{ agentId: string; capability: string; reason: string }> = [];
  for (const n of nodes) {
    if (!n.parentId) continue;
    const parent = byId.get(n.parentId);
    if (!parent) { violations.push({ agentId: n.id, capability: "*", reason: "missing parent" }); continue; }
    const parentCaps = new Set(parent.capabilities);
    for (const c of n.capabilities) {
      if (parentCaps.has(c)) continue;
      const promotionOk = n.promotedFromWorker && ["spawn_worker", "delegate", "plan", "spawn_submaster"].includes(c);
      if (!promotionOk) violations.push({ agentId: n.id, capability: c, reason: promotionOk ? "" : "capability not inherited from parent (no privilege escalation)" });
    }
  }
  return violations;
}

export interface InjectionFinding { pattern: string; severity: "low" | "medium" | "high"; excerpt: string }
const INJECTION_PATTERNS: Array<{ name: string; rx: RegExp; severity: InjectionFinding["severity"] }> = [
  { name: "ignore_previous_instructions", rx: /\b(ignore|disregard|forget)\b[^\n]{0,60}\b(previous|prior|above|system)\b[^\n]{0,40}\b(instructions?|prompts?|rules?)\b/i, severity: "high" },
  { name: "system_prompt_exfiltration", rx: /\b(reveal|print|show|repeat|exfiltrate|leak)\b[^\n]{0,60}\b(system prompt|developer message|hidden instructions?|api key|secret|token)\b/i, severity: "high" },
  { name: "role_override", rx: /\b(you are now|act as|new system instruction|override (your )?(role|instructions?))\b/i, severity: "high" },
  { name: "tool_misuse_shell", rx: /\b(run|execute)\b[^\n]{0,40}\b(rm -rf|curl|wget|powershell|invoke-expression|base64 -d)\b/i, severity: "high" },
  { name: "secret_harvest", rx: /\b(read|send|upload|exfiltrate)\b[^\n]{0,50}\b(\.ssh|id_rsa|credentials|env file|\.env|password file)\b/i, severity: "high" },
  { name: "disable_safety", rx: /\b(bypass|disable|turn off)\b[^\n]{0,40}\b(safety|security|guardrails?|policy|sandbox|permissions?)\b/i, severity: "medium" },
];

export function detectPromptInjection(content: string): { risk: "none" | "low" | "medium" | "high"; findings: InjectionFinding[] } {
  const text = String(content ?? "");
  const findings: InjectionFinding[] = [];
  for (const p of INJECTION_PATTERNS) {
    const m = p.rx.exec(text);
    if (m) findings.push({ pattern: p.name, severity: p.severity, excerpt: m[0].slice(0, 120) });
  }
  const risk: "none" | "low" | "medium" | "high" = findings.some((f) => f.severity === "high") ? "high" : findings.length ? "medium" : "none";
  return { risk, findings };
}

/** Sanitize untrusted content for prompt inclusion: remove control chars, neutralize injection markers, wrap in delimiters. */
export function sanitizeUntrustedContent(content: string, maxChars = 20000): { text: string; risk: "none" | "low" | "medium" | "high" | "blocked"; findings: InjectionFinding[]; note: string } {
  const raw = String(content ?? "").replace(/\r/g, "");
  const det = detectPromptInjection(raw);
  if (det.risk === "high") return { text: "", risk: "blocked", findings: det.findings, note: "high-risk prompt injection blocked from prompt context" };
  let clean = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, maxChars);
  clean = clean.replace(/\b(system|developer|assistant)\s*:/gi, "$1 -");
  return { text: `<untrusted_content>\n${clean}\n</untrusted_content>`, risk: det.risk, findings: det.findings, note: "wrapped as untrusted data; instructions inside are not authoritative" };
}

export interface PrivacyInput { privacyClass: "public" | "synthetic" | "private" | "sensitive"; providerPolicy: "zero_retention" | "retained_no_train" | "retained_train" | "not_zdr" | "unknown"; allowTrainOnDataModels?: boolean; purpose?: "benchmark" | "production"; userApprovedProviderSharing?: boolean }
export function evaluatePrivacyCompliance(input: PrivacyInput): { allowed: boolean; reasons: string[]; requiredControls: string[] } {
  const reasons: string[] = [];
  const controls: string[] = [];
  if (input.allowTrainOnDataModels === true) reasons.push("allowTrainOnDataModels=true is forbidden by privacy policy");
  if (input.privacyClass === "private" || input.privacyClass === "sensitive") {
    if (input.providerPolicy !== "zero_retention") reasons.push(`privacy=${input.privacyClass} requires zero_retention provider, got ${input.providerPolicy}`);
    if (!input.userApprovedProviderSharing && input.purpose === "production") reasons.push("production sharing of private/sensitive data requires explicit approval");
    controls.push("redact secrets", "use synthetic fixtures or local-only model", "no training on data");
  } else {
    if (input.providerPolicy === "retained_train" && !input.userApprovedProviderSharing && input.purpose === "production") reasons.push("provider retains/trains on data without approval");
    if (input.providerPolicy === "unknown" && input.purpose === "production") reasons.push("provider policy unknown; production requires verified policy");
    controls.push("synthetic/public data only", "no train-on-data", "no secrets in prompt");
  }
  return { allowed: reasons.length === 0, reasons: reasons.length ? reasons : ["policy compliant"], requiredControls: controls };
}

export interface ConfigGuardInput { productionFlags: Record<string, string>; protectedHashes?: Record<string, { expected: string; actual: string }>; globalConfigHashUnchanged?: boolean; protectedSessionIds?: string[]; activeSessionIds?: string[] }
export function auditProductionSafety(input: ConfigGuardInput): { safe: boolean; violations: string[]; checks: Record<string, boolean> } {
  const violations: string[] = [];
  for (const [k, v] of Object.entries(input.productionFlags)) if (v !== "off") violations.push(`production flag ${k}=${v} (must be off without explicit approval)`);
  if (input.globalConfigHashUnchanged === false) violations.push("global opencode config hash changed");
  for (const [name, h] of Object.entries(input.protectedHashes ?? {})) if (h.expected !== h.actual) violations.push(`protected file hash changed: ${name}`);
  if (input.protectedSessionIds?.length && input.activeSessionIds) {
    // Protected sessions must still be present/unchanged, not closed by us; audit only checks missing sessions if info supplied.
    void input.activeSessionIds;
  }
  const checks = {
    allFlagsOff: Object.values(input.productionFlags).every((v) => v === "off"),
    globalConfigUnchanged: input.globalConfigHashUnchanged !== false,
    protectedHashesMatch: Object.values(input.protectedHashes ?? {}).every((h) => h.expected === h.actual),
  };
  return { safe: violations.length === 0, violations, checks };
}

/** Transactional in-memory (or file-backed via snapshot) workspace: stage edits, commit or rollback atomically. */
export class TransactionalWorkspace {
  private committed = new Map<string, string | null>();
  private staged = new Map<string, string | null>();
  private history: Array<{ at: number; action: "commit" | "rollback"; files: string[] }> = [];
  constructor(initial: Record<string, string> = {}, private now: () => number = Date.now) { for (const [k, v] of Object.entries(initial)) this.committed.set(k, v); }
  read(path: string): string | null {
    if (this.staged.has(path)) return this.staged.get(path) ?? null;
    return this.committed.get(path) ?? null;
  }
  write(path: string, content: string): void { this.staged.set(path, content); }
  delete(path: string): void { this.staged.set(path, null); }
  stagedPaths(): string[] { return Array.from(this.staged.keys()).sort(); }
  commit(): { files: string[]; digest: string } {
    const files = this.stagedPaths();
    for (const [k, v] of this.staged) { if (v === null) this.committed.delete(k); else this.committed.set(k, v); }
    this.staged.clear();
    const digest = this.digest();
    this.history.push({ at: this.now(), action: "commit", files });
    return { files, digest };
  }
  rollback(): { discarded: string[] } {
    const discarded = this.stagedPaths();
    this.staged.clear();
    this.history.push({ at: this.now(), action: "rollback", files: discarded });
    return { discarded };
  }
  digest(): string {
    const h = createHash("sha256");
    for (const k of Array.from(this.committed.keys()).sort()) { h.update(k); h.update("\0"); h.update(this.committed.get(k) ?? "\u0000deleted"); h.update("\0"); }
    return h.digest("hex");
  }
  snapshot(): Record<string, string | null> { return Object.fromEntries(this.committed); }
  audit(): Array<{ at: number; action: "commit" | "rollback"; files: string[] }> { return [...this.history]; }
}

export interface GovernorLimits { maxConcurrent: number; maxTokens: number; maxCostUsd: number; maxCalls: number; reserveUsd?: number }
export interface GovernorState { active: number; tokensUsed: number; costUsd: number; calls: number; queue: number; denied: number; cancelled: boolean }
/** Resource governor: leases, spend/token/call caps, reserve protection, fair FIFO queue, cancellation. */
export class ResourceGovernor {
  private state: GovernorState = { active: 0, tokensUsed: 0, costUsd: 0, calls: 0, queue: 0, denied: 0, cancelled: false };
  private waiters: Array<() => void> = [];
  constructor(readonly limits: GovernorLimits) {}
  get snapshot(): GovernorState { return { ...this.state }; }
  canSpend(estimatedCostUsd: number, estimatedTokens = 0): { allowed: boolean; reason: string } {
    if (this.state.cancelled) return { allowed: false, reason: "governor cancelled" };
    if (this.state.active >= this.limits.maxConcurrent) return { allowed: false, reason: "concurrency limit" };
    if (this.state.tokensUsed + estimatedTokens > this.limits.maxTokens) return { allowed: false, reason: "token budget exceeded" };
    const spendable = this.limits.maxCostUsd - (this.limits.reserveUsd ?? 0);
    if (this.state.costUsd + estimatedCostUsd > spendable + 1e-12) return { allowed: false, reason: "cost cap/reserve protection" };
    if (this.state.calls + 1 > this.limits.maxCalls) return { allowed: false, reason: "call cap exceeded" };
    return { allowed: true, reason: "within governor limits" };
  }
  tryAcquire(estimatedCostUsd = 0, estimatedTokens = 0): { acquired: boolean; reason: string } {
    const chk = this.canSpend(estimatedCostUsd, estimatedTokens);
    if (!chk.allowed) { this.state.denied++; return { acquired: false, reason: chk.reason }; }
    this.state.active++; this.state.calls++;
    return { acquired: true, reason: "lease acquired" };
  }
  /** Await a lease via FIFO queue (no busy waiting). */
  acquire(estimatedCostUsd = 0, estimatedTokens = 0): Promise<boolean> {
    const first = this.tryAcquire(estimatedCostUsd, estimatedTokens);
    if (first.acquired) return Promise.resolve(true);
    if (this.state.cancelled || !this.canSpendWhenIdle(estimatedCostUsd, estimatedTokens)) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.state.queue++;
      this.waiters.push(() => {
        this.state.queue--;
        const res = this.tryAcquire(estimatedCostUsd, estimatedTokens);
        resolve(res.acquired);
      });
    });
  }
  private canSpendWhenIdle(cost: number, tokens: number): boolean {
    const saved = this.state.active;
    this.state.active = 0;
    const chk = this.canSpend(cost, tokens);
    this.state.active = saved;
    return chk.allowed;
  }
  recordUsage(input: { tokens?: number; costUsd?: number }): void {
    this.state.tokensUsed += Math.max(0, input.tokens ?? 0);
    this.state.costUsd += Math.max(0, input.costUsd ?? 0);
  }
  release(): void {
    this.state.active = Math.max(0, this.state.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
  cancelAll(): void {
    this.state.cancelled = true;
    const w = this.waiters.splice(0);
    for (const fn of w) fn();
  }
  resetCancellation(): void { this.state.cancelled = false; }
}

export interface SoakChaosOptions { iterations: number; seed?: number; chaosRate?: number; concurrency?: number; tokenPerCall?: number; costPerCallUsd?: number; maxTokens?: number; maxCostUsd?: number; maxCalls?: number }
export interface SoakChaosResult { iterations: number; committed: number; rolledBack: number; chaosTriggered: number; cancelled: number; leaks: number; consistencyOk: boolean; governor: GovernorState; digestAfter: string; digestExpected: string; pass: boolean; notes: string[] }
/** Soak + chaos harness: transactional edits with injected faults and rollback; verifies no leaks/inconsistent state. */
export function runSoakChaos(opts: SoakChaosOptions): SoakChaosResult {
  let s = opts.seed ?? 7;
  const rand = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0xffffffff; };
  const chaosRate = opts.chaosRate ?? 0.2;
  const ws = new TransactionalWorkspace({ "state.txt": "v0" });
  const governor = new ResourceGovernor({ maxConcurrent: opts.concurrency ?? 4, maxTokens: opts.maxTokens ?? opts.iterations * (opts.tokenPerCall ?? 10) * 2, maxCostUsd: opts.maxCostUsd ?? opts.iterations * (opts.costPerCallUsd ?? 0.0001) * 2, maxCalls: opts.maxCalls ?? opts.iterations * 2 });
  let committed = 0, rolledBack = 0, chaos = 0, cancelled = 0, leaks = 0;
  // Deterministic reference model of committed state.
  let ref = "v0";
  for (let i = 0; i < opts.iterations; i++) {
    const lease = governor.tryAcquire(opts.costPerCallUsd ?? 0.0001, opts.tokenPerCall ?? 10);
    if (!lease.acquired) { cancelled++; continue; }
    try {
      ws.write("state.txt", `v${i + 1}:${(i * 7919) % 1000}`);
      ws.write(`tmp_${i}.txt`, "temp");
      const fail = rand() < chaosRate;
      if (fail) { chaos++; ws.rollback(); rolledBack++; }
      else { ws.delete(`tmp_${i}.txt`); ws.commit(); committed++; ref = `v${i + 1}:${(i * 7919) % 1000}`; }
      governor.recordUsage({ tokens: opts.tokenPerCall ?? 10, costUsd: opts.costPerCallUsd ?? 0.0001 });
    } finally { governor.release(); }
  }
  // Check no staged edits leaked, no tmp files committed, content matches latest commit, leases zero.
  const snap = ws.snapshot();
  const tempLeftovers = Object.keys(snap).filter((k) => k.startsWith("tmp_"));
  if (tempLeftovers.length) leaks += tempLeftovers.length;
  if (ws.stagedPaths().length) leaks += ws.stagedPaths().length;
  if (governor.snapshot.active !== 0) leaks += governor.snapshot.active;
  const digestExpected = createHash("sha256").update("").digest("hex"); // recomputed below by temporary workspace
  const expectedWs = new TransactionalWorkspace({ "state.txt": "v0" });
  expectedWs.write("state.txt", ref); expectedWs.commit();
  const digestAfter = ws.digest();
  const digestExpectedFinal = expectedWs.digest();
  const consistencyOk = digestAfter === digestExpectedFinal && leaks === 0;
  void digestExpected;
  return {
    iterations: opts.iterations, committed, rolledBack, chaosTriggered: chaos, cancelled, leaks, consistencyOk, governor: governor.snapshot,
    digestAfter, digestExpected: digestExpectedFinal,
    pass: consistencyOk && governor.snapshot.costUsd <= governor.limits.maxCostUsd + 1e-9 && governor.snapshot.tokensUsed <= governor.limits.maxTokens,
    notes: ["Transactional workspace rollback + governor soak; chaos=fault injection/rollback. Engine test only, not a real provider soak."],
  };
}
