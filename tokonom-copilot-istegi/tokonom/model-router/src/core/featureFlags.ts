/**
 * V9 WP17: lab/shadow feature flags with rollback and audit. Defaults are OFF; production
 * behavior is unchanged unless a flag is explicitly enabled in an isolated lab/project context.
 */

export type FlagMode = "off" | "shadow" | "lab" | "enforce";

export interface FeatureFlagDefinition {
  name: string;
  description: string;
  defaultMode: FlagMode;
  /** Optional allowlist of workspace labels/project dirs where lab/enforce modes apply. Empty = all when explicitly enabled. */
  allowlist?: string[];
  owner?: string;
  rollbackNotes?: string;
}

export interface FeatureFlagRecord {
  name: string;
  mode: FlagMode;
  enabledAt: number | null;
  updatedAt: number;
  allowlist: string[];
  rollbackTo: FlagMode;
  history: Array<{ at: number; from: FlagMode; to: FlagMode; reason: string; actor: string }>;
}

export interface FlagEvaluation {
  name: string;
  declaredMode: FlagMode;
  effectiveMode: FlagMode;
  shadow: boolean;
  allowed: boolean;
  reason: string;
}

export const V9_FLAGS: FeatureFlagDefinition[] = [
  { name: "hybridRetrieval", description: "Opt-in hybrid lexical+local-embedding retrieval for context packs", defaultMode: "off", owner: "v9" },
  { name: "verifierGatedCompression", description: "Compress tool outputs only when verifier passes; reversible content-addressable store", defaultMode: "off", owner: "v9" },
  { name: "cacheIntelligence", description: "Cache-aware TTL/stickiness planning for long/multi-turn sessions", defaultMode: "off", owner: "v9" },
  { name: "failurePredictorSelector", description: "Use V9 expected-success-cost selector in lab routing", defaultMode: "off", owner: "v9" },
  { name: "circuitBreaker", description: "Provider/model circuit breaker for free-model access failures", defaultMode: "off", owner: "v9" },
  { name: "surgicalEscalation", description: "Verifier-gated surgical paid patch before full paid re-solve", defaultMode: "off", owner: "v9" },
  { name: "recursiveSwarm", description: "Recursive free-agent swarm orchestration", defaultMode: "off", owner: "v9" },
  { name: "multiMasterOrg", description: "Hierarchical recursive multi-master organizations", defaultMode: "off", owner: "v9" },
  { name: "localEmbeddings", description: "Use local nomic-embed server for semantic retrieval", defaultMode: "off", owner: "v9" },
  { name: "tokonomAdaptive", description: "Tokonom adaptive optimization controller default enablement (still unproven)", defaultMode: "off", owner: "v9" },
];

export class FeatureFlagRegistry {
  private defs = new Map<string, FeatureFlagDefinition>();
  private records = new Map<string, FeatureFlagRecord>();
  private auditLog: Array<{ at: number; flag: string; from: FlagMode; to: FlagMode; reason: string; actor: string }> = [];
  private now: () => number;

  constructor(defs: FeatureFlagDefinition[] = V9_FLAGS, now: () => number = () => Date.now()) {
    this.now = now;
    for (const d of defs) {
      this.defs.set(d.name, d);
      this.records.set(d.name, { name: d.name, mode: d.defaultMode, enabledAt: null, updatedAt: this.now(), allowlist: [...(d.allowlist ?? [])], rollbackTo: d.defaultMode, history: [] });
    }
  }

  list(): Array<FeatureFlagRecord & { description: string }> {
    return Array.from(this.defs.values()).map((d) => ({ ...this.records.get(d.name)!, description: d.description }));
  }

  get(name: string): FeatureFlagRecord | undefined { return this.records.get(name); }

  set(name: string, mode: FlagMode, opts: { allowlist?: string[]; reason?: string; actor?: string; rollbackTo?: FlagMode } = {}): FeatureFlagRecord {
    const d = this.defs.get(name);
    if (!d) throw new Error(`unknown feature flag: ${name}`);
    const rec = this.records.get(name)!;
    const from = rec.mode;
    const at = this.now();
    rec.mode = mode;
    rec.updatedAt = at;
    rec.enabledAt = mode === "off" ? null : (rec.enabledAt ?? at);
    if (opts.allowlist) rec.allowlist = [...opts.allowlist];
    if (opts.rollbackTo) rec.rollbackTo = opts.rollbackTo;
    const reason = opts.reason ?? "manual";
    const actor = opts.actor ?? "mr";
    rec.history.push({ at, from, to: mode, reason, actor });
    if (rec.history.length > 50) rec.history.splice(0, rec.history.length - 50);
    this.auditLog.push({ at, flag: name, from, to: mode, reason, actor });
    return rec;
  }

  /** Roll back to the recorded safe mode (default off) and log the reason. */
  rollback(name: string, reason = "rollback", actor = "mr"): FeatureFlagRecord {
    const rec = this.records.get(name);
    if (!rec) throw new Error(`unknown feature flag: ${name}`);
    const target = rec.rollbackTo === "enforce" || rec.rollbackTo === "lab" ? "off" : rec.rollbackTo;
    return this.set(name, target, { reason: `rollback: ${reason}`, actor });
  }

  evaluate(name: string, ctx: { workspace?: string } = {}): FlagEvaluation {
    const d = this.defs.get(name);
    if (!d) return { name, declaredMode: "off", effectiveMode: "off", shadow: false, allowed: false, reason: "unknown flag treated as off" };
    const rec = this.records.get(name)!;
    if (rec.mode === "off") return { name, declaredMode: rec.mode, effectiveMode: "off", shadow: false, allowed: false, reason: "flag off" };
    if (rec.mode === "shadow") return { name, declaredMode: rec.mode, effectiveMode: "shadow", shadow: true, allowed: true, reason: "shadow observes only" };
    const allow = rec.allowlist.length === 0 || (ctx.workspace !== undefined && rec.allowlist.some((a) => ctx.workspace === a || ctx.workspace!.startsWith(a)));
    if (!allow) return { name, declaredMode: rec.mode, effectiveMode: "off", shadow: false, allowed: false, reason: `workspace not in allowlist (${ctx.workspace ?? "none"})` };
    return { name, declaredMode: rec.mode, effectiveMode: rec.mode, shadow: false, allowed: true, reason: `mode ${rec.mode} allowed for workspace` };
  }

  audit(): Array<{ at: number; flag: string; from: FlagMode; to: FlagMode; reason: string; actor: string }> { return [...this.auditLog]; }

  snapshot(): { flags: Array<FeatureFlagRecord & { description: string }>; audit: Array<{ at: number; flag: string; from: FlagMode; to: FlagMode; reason: string; actor: string }> } {
    return { flags: this.list(), audit: this.audit() };
  }
}

export function createDefaultV9FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry(V9_FLAGS, now);
}
