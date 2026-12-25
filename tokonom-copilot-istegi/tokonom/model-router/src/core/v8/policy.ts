/**
 * TV8-R-1225: dependency-free portable TypeScript port of the Tokonom V8 input `core/policy.mjs`
 * (read-only starter). Language/data contract preserved exactly; no IO, credentials or dispatch.
 * Runtime/deployment never imports the temporary package folder; this file is self-contained.
 */
export type GoUsageState = "observed" | "blocked" | "unknown";
export interface GoMeter {
  status: "ok" | "rate-limited";
  percent: number;
  resetsAt: string;
}
export interface GoUsageBody {
  usage?: Partial<Record<"rolling" | "weekly" | "monthly", GoMeter | null>>;
}
export interface GoUsageResult {
  state: GoUsageState;
  maxUse?: number;
  recheckAt: number | null;
}
export type SessionAction = "hold" | "keep" | "propose-new";
export interface SessionPlanInput {
  authorized?: boolean;
  boundary?: boolean;
  idle?: boolean;
  complete?: boolean;
  recoverable?: boolean;
  revisionVerified?: boolean;
  unsettled?: boolean;
  qualityVerified?: boolean;
  history?: number;
  capsule?: number;
  turns?: number;
  hit?: number;
  miss?: number;
  overhead?: number;
  coldProbability?: number;
}
export interface DeferInput {
  now?: number;
  provider?: string;
  flexible?: boolean;
  tariffVerified?: boolean;
  chinaHoliday?: boolean;
  deadline?: number;
  duration?: number;
  maxWait?: number;
  costNow?: number;
  costLater?: number;
}
export interface BundleOp {
  id: number;
  kind: string;
  authorized?: boolean;
  snapshotVerified?: boolean;
  units?: number;
  after?: number[];
}
export interface ComparePairRow {
  id?: string;
  a?: number;
  b?: number;
  matched?: boolean;
  settled?: boolean;
  safe?: boolean;
  passA?: boolean;
  passB?: boolean;
  unit?: string;
}
export interface ComparePairsResult {
  state: "unknown" | "review" | "rollback";
  n?: number;
  perWinA?: number;
  perWinB?: number;
  change?: number;
}

const nat = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const money = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const unknown = (): GoUsageResult => ({ state: "unknown", recheckAt: null });

/** Port of core/policy.mjs goUsage — three shared Go meters, 60s freshness, check bounds. */
export function goUsage(body: GoUsageBody | null | undefined, sampled: number, now: number): GoUsageResult {
  if (![now, sampled].every(nat) || now < sampled || now - sampled > 60000) return unknown();
  let maxUse = 0;
  let lastBlock = 0;
  for (const name of ["rolling", "weekly", "monthly"] as const) {
    const m = body?.usage?.[name];
    if (!m || !["ok", "rate-limited"].includes(m.status) || !nat(m.percent) || m.percent > 100 ||
      typeof m.resetsAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(m.resetsAt)) return unknown();
    const end = Date.parse(m.resetsAt);
    if (!Number.isFinite(end) || end <= now || new Date(end).toISOString() !== m.resetsAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) return unknown();
    maxUse = Math.max(maxUse, m.percent);
    if (m.status === "rate-limited" || m.percent === 100) lastBlock = Math.max(lastBlock, end);
  }
  return { state: lastBlock ? "blocked" : "observed", maxUse, recheckAt: lastBlock || null };
}

/** Port of core/policy.mjs sessionPlan — 15% safety margin, 30k capsule ceiling, cost-based only. */
export function sessionPlan(s: SessionPlanInput | null | undefined): SessionAction {
  if (!s || s.authorized !== true) return "hold";
  if (s.boundary !== true || s.idle !== true || s.complete !== true || s.recoverable !== true ||
    s.revisionVerified !== true || s.unsettled !== false || s.qualityVerified !== true) return "keep";
  const { history, capsule, turns, hit, miss, overhead, coldProbability: p } = s;
  if (![history, capsule, turns].every(nat) || (turns as number) < 1 || !capsule || (capsule as number) > 30000 || (capsule as number) >= (history as number)) return "keep";
  if (![hit, miss, overhead, p].every(money) || !miss || (hit as number) > (miss as number) || (p as number) > 1) return "keep";
  const keep = (history as number) * ((turns as number) * (hit as number) + (p as number) * ((miss as number) - (hit as number)));
  const fresh = (capsule as number) * ((miss as number) + ((turns as number) - 1) * (hit as number)) + (overhead as number);
  return Number.isFinite(keep) && Number.isFinite(fresh) && fresh < 0.85 * keep ? "propose-new" : "keep";
}

/** Port of core/policy.mjs deferUntil — direct DeepSeek only, weekday UTC peak windows, no uncertain delay. */
export function deferUntil(s: DeferInput | null | undefined): number | null {
  if (!s || s.provider !== "deepseek-direct" || s.flexible !== true || s.tariffVerified !== true ||
    s.chinaHoliday !== false || ![s.now, s.deadline, s.duration, s.maxWait].every(nat) ||
    !s.duration || !money(s.costNow) || !money(s.costLater) || (s.costLater as number) >= (s.costNow as number)) return null;
  const d = new Date(s.now as number);
  if (!Number.isFinite(d.getTime()) || [0, 6].includes(d.getUTCDay())) return null;
  const h = d.getUTCHours();
  const end = h >= 1 && h < 4 ? 4 : h >= 6 && h < 10 ? 10 : 0;
  if (!end) return null;
  const next = d.setUTCHours(end, 0, 0, 0);
  if (next - (s.now as number) > (s.maxWait as number) || next + (s.duration as number) > (s.deadline as number) || (end === 4 && (s.duration as number) > 7200000)) return null;
  return next;
}

/** Non-executable op allowlist. Caller resolves args inside authorized local handlers. */
export const V8_BUNDLE_ALLOWED_OPS = Object.freeze(["symbol", "readSpan", "callers", "diagnostics", "testImpact", "diffSummary", "resultDigest"]);
const allow = new Set<string>(V8_BUNDLE_ALLOWED_OPS);

/** Port of core/policy.mjs bundle — dependency grouping, max 4 per level, 16k units cap. */
export function bundle(ops: readonly BundleOp[] | null | undefined): number[][] | null {
  if (!Array.isArray(ops) || !ops.length || ops.length > 32) return null;
  const seen = new Set<number>();
  const levels = new Map<number, number>();
  const groups: number[][] = [];
  let units = 0;
  for (const op of ops) {
    if (!op || !nat(op.id) || seen.has(op.id) || !allow.has(op.kind) || op.authorized !== true ||
      op.snapshotVerified !== true || !nat(op.units) || !op.units || (units += op.units) > 16000 ||
      !Array.isArray(op.after) || op.after.length > 32) return null;
    let level = 0;
    for (const dep of op.after) {
      if (!seen.has(dep)) return null;
      level = Math.max(level, (levels.get(dep) ?? 0) + 1);
    }
    while ((groups[level]?.length ?? 0) >= 4) level++;
    seen.add(op.id);
    levels.set(op.id, level);
    (groups[level] ??= []).push(op.id);
  }
  return groups;
}

/** Port of core/policy.mjs comparePairs — same-unit matched/settled integer micro-cost rows only. */
export function comparePairs(rows: readonly ComparePairRow[] | null | undefined): ComparePairsResult {
  if (!Array.isArray(rows) || !rows.length) return { state: "unknown" };
  const seen = new Set<string>();
  let a = 0, b = 0, wa = 0, wb = 0;
  let loss = false;
  for (const r of rows) {
    if (!r || typeof r.id !== "string" || !r.id.trim() || seen.has(r.id) || r.matched !== true ||
      r.settled !== true || ![r.a, r.b].every(nat) || typeof r.passA !== "boolean" ||
      typeof r.passB !== "boolean" || typeof r.safe !== "boolean") return { state: "unknown" };
    seen.add(r.id);
    a += r.a as number;
    b += r.b as number;
    wa += Number(r.passA);
    wb += Number(r.passB);
    if (!r.safe || (r.passA && !r.passB)) loss = true;
  }
  if (loss) return { state: "rollback" };
  if (!wa || !wb || !a || !nat(a) || !nat(b)) return { state: "unknown" };
  return {
    state: b / wb > a / wa ? "rollback" : "review",
    n: rows.length, perWinA: a / wa, perWinB: b / wb, change: 1 - (b / wb) / (a / wa),
  };
}
