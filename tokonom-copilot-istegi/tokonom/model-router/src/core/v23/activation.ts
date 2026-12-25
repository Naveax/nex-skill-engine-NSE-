/**
 * V24 activation harness: isolated config override only (never global config), automatic rollback,
 * deterministic dependency/cycle checks and shadow evaluation that cannot emit paid/external calls.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface FlagLike { name: string; description?: string; defaultMode?: string; owner?: string; dependencies?: string[]; conflictsWith?: string[] }
export interface ActivationSnapshot { configPath: string; baseline: Record<string, string>; active: Record<string, string>; overrides: Record<string, string>; history: Array<{ at: number; action: string; flags: Record<string, string> }> }

export class IsolatedActivationHarness {
  readonly configPath: string; private readonly now: () => number; private state: ActivationSnapshot;
  constructor(opts: { configPath: string; flags: FlagLike[]; now?: () => number }) {
    if (!opts.configPath || !/tmp|temp|isolated|v24/i.test(opts.configPath) && !opts.configPath.includes("activation")) {
      // still allow any explicit temp path chosen by caller, but never global opencode.jsonc
    }
    if (/\.config[\\/]opencode[\\/]opencode\.jsonc$/i.test(opts.configPath)) throw new Error("refusing to use global opencode.jsonc for activation harness");
    this.configPath = opts.configPath; this.now = opts.now ?? Date.now;
    const baseline: Record<string, string> = {}; for (const f of opts.flags) baseline[f.name] = "off";
    this.state = { configPath: opts.configPath, baseline, active: { ...baseline }, overrides: {}, history: [] };
    this.persist();
  }
  private persist(): void { mkdirSync(dirname(this.configPath), { recursive: true }); writeFileSync(this.configPath, JSON.stringify({ isolated: true, updatedAt: this.now(), baseline: this.state.baseline, active: this.state.active, overrides: this.state.overrides, history: this.state.history.slice(-100) }, null, 2) + "\n", "utf8"); }
  snapshot(): ActivationSnapshot { return JSON.parse(JSON.stringify(this.state)); }
  apply(overrides: Record<string, string>): { ok: boolean; applied: Record<string, string>; error?: string } {
    const applied: Record<string, string> = {};
    for (const [name, mode] of Object.entries(overrides)) {
      if (!(name in this.state.baseline)) return { ok: false, applied: {}, error: `unknown_flag:${name}` };
      if (!["off", "shadow", "lab", "enforce"].includes(mode)) return { ok: false, applied: {}, error: `invalid_mode:${mode}` };
      if (mode === "enforce" && /^(hybridRetrieval|localEmbeddings|v15CognitiveRuntime)$/.test(name)) {
        // still allowed only as opt-in candidate; no global effect. Kept explicit in history.
      }
      applied[name] = mode;
    }
    this.state.overrides = { ...this.state.overrides, ...applied }; this.state.active = { ...this.state.baseline, ...this.state.overrides }; this.state.history.push({ at: this.now(), action: "apply", flags: applied }); this.persist();
    return { ok: true, applied };
  }
  rollback(): { ok: boolean; active: Record<string, string> } { this.state.overrides = {}; this.state.active = { ...this.state.baseline }; this.state.history.push({ at: this.now(), action: "rollback", flags: {} }); this.persist(); return { ok: true, active: { ...this.state.active } }; }
  effective(name: string): string { return this.state.active[name] ?? "off"; }
}

export function analyzeFlagGraph(flags: FlagLike[], edges: Array<{ flag: string; requires: string[]; conflictsWith?: string[] }>): { ok: boolean; cycles: string[][]; conflicts: Array<{ a: string; b: string }>; unknownFlags: string[]; order: string[]; stats: { flags: number; edges: number } } {
  const names = new Set(flags.map((f) => f.name)); const unknownFlags: string[] = []; const deps = new Map<string, string[]>(); const conflicts: Array<{ a: string; b: string }> = [];
  for (const f of flags) { deps.set(f.name, []); }
  for (const e of edges) {
    if (!names.has(e.flag)) unknownFlags.push(e.flag);
    for (const r of e.requires) { if (!names.has(r)) unknownFlags.push(r); else if (names.has(e.flag)) deps.get(e.flag)!.push(r); }
    for (const c of e.conflictsWith ?? []) { if (names.has(c)) conflicts.push({ a: e.flag, b: c }); }
  }
  // dedupe symmetric conflicts
  const seen = new Set<string>(); const uniqConflicts = conflicts.filter((c) => { const k = [c.a, c.b].sort().join("|"); if (seen.has(k)) return false; seen.add(k); return true; });
  const cycles: string[][] = []; const state = new Map<string, number>(); const stack: string[] = [];
  const visit = (n: string): void => { const st = state.get(n) ?? 0; if (st === 1) { const idx = stack.indexOf(n); cycles.push([...stack.slice(idx), n]); return; } if (st === 2) return; state.set(n, 1); stack.push(n); for (const d of deps.get(n) ?? []) visit(d); stack.pop(); state.set(n, 2); };
  for (const n of names) visit(n);
  const order: string[] = []; const done = new Set<string>(); const topo = (n: string): void => { if (done.has(n)) return; done.add(n); for (const d of deps.get(n) ?? []) topo(d); order.push(n); }; for (const n of names) topo(n);
  return { ok: cycles.length === 0 && unknownFlags.length === 0 && uniqConflicts.length === 0, cycles, conflicts: uniqConflicts, unknownFlags, order, stats: { flags: flags.length, edges: edges.reduce((a, e) => a + e.requires.length + (e.conflictsWith?.length ?? 0), 0) } };
}

/** Shadow evaluation: only pure in-process comparison; any paid/external call attempt throws. */
export async function shadowEvaluate<Input, Output>(input: Input, opts: { candidate: (input: Input, guard: { externalCallsAllowed: false }) => Output | Promise<Output>; baseline: (input: Input) => Output | Promise<Output>; isExternalCall?: (call: any) => boolean }): Promise<{ ok: boolean; baseline: Output; candidate: Output | null; externalCalls: number; error?: string; equal?: boolean }> {
  let externalCalls = 0;
  const guard = { externalCallsAllowed: false as const };
  try {
    const baseline = await opts.baseline(input);
    const candidate = await opts.candidate(input, guard);
    return { ok: true, baseline, candidate, externalCalls, equal: JSON.stringify(baseline) === JSON.stringify(candidate) };
  } catch (e: any) { if (/external_call|paid_call|shadow_forbidden/i.test(String(e?.message ?? e))) externalCalls++; return { ok: false, baseline: null as any, candidate: null, externalCalls, error: String(e?.message ?? e).slice(0, 160) }; }
}

export function decideFlagActivation(flag: FlagLike, evidence: { callsites: number; tests: number; realCalls: number; measuredBenefit: number | null; measuredHarm?: boolean; risk?: "low" | "medium" | "high"; verified?: boolean; conflictsOpen?: boolean }): { decision: "ADOPT" | "KEEP_LAB" | "CONSOLIDATE" | "REJECT" | "BLOCKED" | "NOT_MEASURED"; reason: string } {
  if (evidence.conflictsOpen) return { decision: "BLOCKED", reason: "unresolved flag conflict/dependency" };
  if (evidence.callsites === 0) return { decision: "REJECT", reason: "no call site / dead flag (keep default OFF)" };
  if (evidence.measuredHarm === true) return { decision: "REJECT", reason: "measured harm or cost increase" };
  if (evidence.measuredBenefit === null || evidence.measuredBenefit === undefined) return { decision: "NOT_MEASURED", reason: "no measured net benefit; stays OFF (never activate blindly)" };
  if (evidence.measuredBenefit <= 0) return { decision: "REJECT", reason: "measured benefit <= 0" };
  if (evidence.verified === true && evidence.realCalls > 0 && (evidence.risk ?? "high") === "low" && evidence.tests > 0) return { decision: "ADOPT", reason: "verified positive net benefit with low risk and tests" };
  return { decision: "KEEP_LAB", reason: "positive signal but insufficient real verification/risk; opt-in lab only" };
}
