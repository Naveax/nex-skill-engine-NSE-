/**
 * TV6-R-1225: unified V6 pre-call proposal, host binding and hook bridges.
 * Ported from Tokonom-V6-20261225-6e4639b1/index.mjs to explicit NodeNext TypeScript contracts.
 * No provider call, network access, secret read or live authority is created by this module.
 */
import { destination, type Destination, type ProviderProfile } from "./adapters.ts";
import * as quota from "./quota.ts";
import * as routing from "./routing.ts";
import * as workflow from "./workflow.ts";
import * as economics from "./economics.ts";
import * as context from "./context.ts";
import * as metrics from "./metrics.ts";
import * as qa from "./qa.ts";
import type { RouteAdvisorInput } from "./routeAdvisor.ts";

const nat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const id = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(x);

export interface RouterBudget {
  cap?: number;
  spent?: number;
  held?: number;
  uncertain?: number;
  review?: number;
}

export interface RouterRoute extends ProviderProfile {
  id: string;
  /** Server-owned provider id when it differs from V6 route id; gateway isolated selection requires exact provider-id match. */
  providerId?: string;
  group: string;
  scope?: string;
  skills?: readonly string[];
  enabled?: boolean;
  healthy?: boolean;
  allowed?: boolean;
  bounded?: boolean;
  singleAttempt?: boolean;
  ms?: number;
  window?: number;
  expected?: number;
  ceiling?: number;
  quality?: number;
  at?: number;
  ttl?: number;
  left?: number;
  reserve?: number;
  noOverage?: boolean;
  readyAt?: number;
  criticalApproved?: boolean;
  expertJob?: boolean;
}

export interface RouterSnapshot {
  task: string;
  project: string;
  rev: number;
  current: number;
  scope: string;
  guard: boolean;
  permission: boolean;
  canceled: boolean;
  now: number;
  deadline: number;
  reviewMs: number;
  input: number;
  output: number;
  critical: boolean;
  paid: boolean;
  skills: readonly string[];
  floor: number;
  state: string;
  hops: number;
  visited: readonly string[];
  previous?: string | null;
  nexDecision?: string;
  budget?: RouterBudget | null;
  routes: readonly RouterRoute[];
  fixed?: string | null;
  checks?: readonly qa.AcceptanceCheck[];
  events?: readonly unknown[];
  /** Optional server-owned route-advisor input; enables M002-M009 recommendation report in the pre-call guard. */
  routeAdvisor?: RouteAdvisorInput;
}

export type StopAction = "BLOCK" | "WAIT" | "RECONCILE" | "SUPERSEDED" | "DONE" | "BYPASS" | "ACCEPTED";

export interface StopDecision {
  readonly action: StopAction;
  readonly reason: string;
}

export interface ProposeDecision {
  readonly action: "PROPOSE";
  readonly task: string;
  readonly revision: number;
  readonly scope: string;
  readonly project: string;
  readonly route: string;
  readonly providerId: string;
  readonly group: string;
  readonly destination: Destination;
  readonly ceiling: number;
  readonly expected: number;
  readonly deadline: number;
  readonly reason: "COST_PER_ACCEPT" | "ZERO_INCREMENT";
}

export type Proposal = StopDecision | ProposeDecision;

const stop = (action: StopAction, reason: string): StopDecision => Object.freeze({ action, reason });

function assess(s: RouterSnapshot): Proposal {
  if (
    !s ||
    !id(s.task) ||
    !id(s.project) ||
    !nat(s.rev) ||
    !id(s.scope) ||
    !nat(s.now) ||
    !nat(s.deadline) ||
    !nat(s.reviewMs) ||
    !nat(s.input) ||
    !nat(s.output) ||
    s.output <= 0 ||
    !nat(s.hops) ||
    s.hops > 1 ||
    !Array.isArray(s.visited) ||
    !s.visited.every(id) ||
    !Array.isArray(s.routes) ||
    s.routes.length > 256 ||
    !Array.isArray(s.skills) ||
    !s.skills.every(id) ||
    typeof s.critical !== "boolean" ||
    typeof s.paid !== "boolean" ||
    !Number.isFinite(s.floor) ||
    s.floor < 0 ||
    s.floor > 1
  ) {
    return stop("BLOCK", "INVALID_SNAPSHOT");
  }
  if (s.state !== "not_sent") return stop(s.state === "accepted" ? "DONE" : "RECONCILE", "LEDGER");
  if (s.rev !== s.current || s.canceled !== false) return stop("SUPERSEDED", "REVISION");
  if (s.guard !== true || s.permission !== true) return stop("BLOCK", "V5_GUARD");
  if (s.checks?.length && qa.stop(s.checks)) return stop("DONE", "ACCEPTANCE");
  if (s.events?.length && workflow.loop(s.events)) return stop("WAIT", "NO_PROGRESS");
  if (s.hops === 1 && (!s.visited.length || s.previous !== "quota_not_sent")) return stop("BLOCK", "UNSAFE_HANDOFF");
  const time = workflow.timeout(s.now, s.deadline, s.reviewMs, Number.MAX_SAFE_INTEGER);
  if (!time) return stop("WAIT", "DEADLINE");
  const b = s.budget ?? {};
  const left = economics.available(b.cap, b.spent, b.held, b.uncertain, b.review);
  const valid: Array<{ id: string; providerId: string; p: number; ms: number; cost: number; dest: Destination; group: string; ceiling: number }> = [];
  const seen = new Set<string>();
  const groupLeft = new Map<string, number>();
  for (const r of s.routes) {
    if (!id(r.id) || seen.has(r.id) || !id(r.group)) return stop("BLOCK", "ROUTE_KEY");
    seen.add(r.id);
    groupLeft.set(r.group, Math.min(groupLeft.get(r.group) ?? Number.POSITIVE_INFINITY, nat(r.left) ? r.left : 0));
  }
  for (const r of s.routes) {
    if (s.fixed != null && r.id !== s.fixed) continue;
    if (
      s.visited.includes(r.id) ||
      s.visited.includes(r.group) ||
      r.enabled !== true ||
      r.allowed !== true ||
      r.scope !== s.scope ||
      !Array.isArray(r.skills) ||
      !routing.eligible([{ id: r.id, skills: r.skills }], s.skills).length ||
      r.healthy !== true ||
      r.bounded !== true ||
      r.singleAttempt !== true ||
      !nat(r.ceiling) ||
      !nat(r.expected) ||
      r.expected > r.ceiling ||
      !nat(r.window) ||
      s.input + s.output > r.window ||
      !nat(r.ms) ||
      r.ms > time ||
      !nat(r.ttl) ||
      !quota.fresh(r.at ?? 0, s.now, r.ttl) ||
      !nat(r.readyAt) ||
      r.readyAt > s.now ||
      !nat(r.reserve) ||
      typeof r.quality !== "number" ||
      !Number.isFinite(r.quality) ||
      r.quality < s.floor ||
      r.quality > 1 ||
      r.quality <= 0 ||
      (s.critical && r.criticalApproved !== true)
    ) {
      continue;
    }
    if (!quota.holdRare(groupLeft.get(r.group) ?? 0, r.reserve, r.expertJob !== true)) continue;
    if (r.ceiling > 0 && (!s.paid || r.ceiling > left)) continue;
    if (r.ceiling === 0 && r.noOverage !== true) continue;
    const dest = destination(r);
    if (dest.name === "nex" && (s.nexDecision !== "DISPATCH" || r.ceiling !== 0)) continue;
    valid.push({ id: r.id, providerId: typeof r.providerId === "string" && r.providerId.length ? r.providerId : r.id, p: r.quality, ms: r.ms, cost: r.expected, dest, group: r.group, ceiling: r.ceiling });
  }
  const best = routing.choose(valid, time);
  if (!best) return stop("WAIT", "NO_ELIGIBLE_ROUTE");
  const route = valid.find((x) => x.id === best) as (typeof valid)[number];
  return Object.freeze({
    action: "PROPOSE" as const,
    task: s.task,
    revision: s.rev,
    scope: s.scope,
    project: s.project,
    route: route.id,
    providerId: route.providerId,
    group: route.group,
    destination: route.dest,
    ceiling: route.ceiling,
    expected: route.cost,
    deadline: s.deadline - s.reviewMs,
    reason: route.ceiling ? "COST_PER_ACCEPT" : "ZERO_INCREMENT",
  });
}

export function propose(snapshot: RouterSnapshot | null | undefined): Proposal {
  try {
    if (!snapshot) return stop("BLOCK", "MALFORMED_PROFILE");
    return assess(snapshot);
  } catch {
    return stop("BLOCK", "MALFORMED_PROFILE");
  }
}

export type BindMode = "off" | "observe" | "isolated";

export interface HostDispatchResult {
  state?: string;
  task?: string;
  rev?: number;
  route?: string;
}

export interface V6Host {
  snapshot(key: string): Promise<RouterSnapshot> | RouterSnapshot;
  compareAndDispatch?(key: string, proposal: ProposeDecision): Promise<unknown> | unknown;
  isolated?: boolean;
}

export interface ObserveResult {
  action: "OBSERVE";
  proposal: Proposal;
}

export type BindResult = StopDecision | ObserveResult;

export function bindHost(host: V6Host, { mode = "off" }: { mode?: BindMode } = {}): (key: string) => Promise<BindResult> {
  if (!["off", "observe", "isolated"].includes(mode)) throw Error("mode");
  const active = new Map<string, boolean>();
  return async function decide(key: string): Promise<BindResult> {
    if (mode === "off") return stop("BYPASS", "V6_OFF");
    if (!id(key)) return stop("BLOCK", "KEY");
    if (active.has(key)) return stop("WAIT", "IN_FLIGHT");
    active.set(key, true);
    let entered = false;
    try {
      const s = await host.snapshot(key);
      if (!s || s.task !== key) return stop("BLOCK", "IDENTITY");
      const p = propose(s);
      if (mode === "observe") return { action: "OBSERVE", proposal: p };
      if (p.action !== "PROPOSE") return p;
      if (host.isolated !== true || typeof host.compareAndDispatch !== "function") return stop("BLOCK", "HOST");
      entered = true;
      const raw = await host.compareAndDispatch(key, p);
      const result = raw && typeof raw === "object" ? (raw as HostDispatchResult) : {};
      if (result.state === "accepted" && result.task === key && result.rev === p.revision && result.route === p.route) {
        return stop("ACCEPTED", "HOST_CONFIRMED");
      }
      if (result.state === "not_sent" && result.task === key && result.rev === p.revision && result.route === p.route) {
        return stop("WAIT", "HOST_NOT_SENT");
      }
      return stop("RECONCILE", "UNCERTAIN");
    } catch {
      return entered ? stop("RECONCILE", "HOST_ACK") : stop("BLOCK", "HOST_READ");
    } finally {
      active.delete(key);
    }
  };
}

export interface V5GuardInput {
  requestId?: string;
  taskId: string;
  revision?: number;
  currentRevision?: number;
  canceled?: boolean;
  [key: string]: unknown;
}

export interface V5GuardLike {
  allow?: boolean;
  code?: string;
  schema?: string;
  [key: string]: unknown;
}

function guardRecord(value: unknown): V5GuardLike {
  return value && typeof value === "object" ? (value as V5GuardLike) : {};
}

export function routerHook(
  evaluatePreCallGuard: (input: V5GuardInput) => unknown,
  snapshot: RouterSnapshot,
  guardInput: Partial<V5GuardInput> = {},
): Proposal {
  const input: V5GuardInput = { ...guardInput, taskId: snapshot.task, revision: snapshot.rev, currentRevision: snapshot.current, canceled: snapshot.canceled };
  const guard = guardRecord(evaluatePreCallGuard(input));
  if (snapshot.state !== "not_sent") return propose(snapshot);
  if (guard.code === "DONE_NO_NEW_MODEL_CALL") return stop("DONE", "V5_DONE");
  const v6Guard = snapshot.guard === true && guard.allow === true && guard.schema === "tv5.preCallGuard.v1";
  return propose({ ...snapshot, guard: v6Guard });
}

export interface NexLocalDecision {
  schema?: string;
  nex_grants_paid_route?: boolean;
  decision?: string;
  reason_code?: string;
  [key: string]: unknown;
}

export interface NexTaskFacts {
  task?: { task_id?: unknown; revision?: unknown; dispatch_state?: string; [key: string]: unknown };
  environment?: { allowed?: boolean; [key: string]: unknown };
  quota?: { decision?: string; [key: string]: unknown };
  scope?: { done?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}

export interface NexTrace {
  origin?: string;
  requestId?: string;
  hop?: number;
  visited?: readonly unknown[];
  maxHops?: number;
  [key: string]: unknown;
}

export interface NexHookModule {
  decideLocalCall?: (facts: NexTaskFacts) => NexLocalDecision | null | undefined;
  isRouterBackEdgeBlocked?: (trace: NexTrace) => boolean;
  buildNexOutboundTrace?: (trace: NexTrace, opts: { requestId: string }) => { ok?: boolean; trace?: NexTrace } | null | undefined;
}

export type NexHookResult = StopDecision | { action: "REQUEST_ROUTER_REVIEW"; trace: NexTrace };

export function nexHook(nex: NexHookModule, facts?: NexTaskFacts | null, trace?: NexTrace | null): NexHookResult {
  if (!facts?.task || !id(facts.task.task_id) || !nat(facts.task.revision)) return stop("BLOCK", "INVALID_TASK");
  if (typeof nex.decideLocalCall !== "function") return stop("BLOCK", "NEX_VERSION");
  const local = nex.decideLocalCall(facts);
  if (local?.schema !== "nex.localDecision.v1" || local.nex_grants_paid_route !== false) return stop("BLOCK", "NEX_VERSION");
  if (local.decision !== "DISPATCH") return stop(local.decision as StopAction, String(local.reason_code ?? local.decision ?? "NEX_DECISION"));
  if (
    facts.task.dispatch_state !== "not_sent" ||
    facts.environment?.allowed !== true ||
    facts.quota?.decision !== "DISPATCH" ||
    !trace ||
    trace.hop !== 0 ||
    !id(trace.requestId) ||
    !Array.isArray(trace.visited) ||
    trace.visited.some((x) => !id(x)) ||
    trace.visited.includes("system:nex-multichat") ||
    (typeof nex.isRouterBackEdgeBlocked === "function" && nex.isRouterBackEdgeBlocked(trace)) ||
    typeof nex.buildNexOutboundTrace !== "function"
  ) {
    return stop("BLOCK", "BACKEDGE");
  }
  const out = nex.buildNexOutboundTrace(trace, { requestId: trace.requestId as string });
  if (!out?.ok || !out.trace || out.trace.hop !== 1) return stop("BLOCK", "HOPS");
  return { action: "REQUEST_ROUTER_REVIEW", trace: out.trace };
}

export interface TokonomCore {
  compactionPacketV3(input: { messages: readonly unknown[] }): { rawContentStored?: boolean; transcriptDigest?: string } | null | undefined;
}

export interface ContextBlock {
  id: string;
  tokens: number;
  gain: number;
  pin: boolean;
}

export type TokonomHookResult = StopDecision | { action: "OBSERVE"; ids: string[]; digest: string };

export function tokonomHook(core: TokonomCore, messages: readonly unknown[], blocks: readonly ContextBlock[], limit: number): TokonomHookResult {
  if (
    !nat(limit) ||
    !blocks.every((x) => id(x.id) && nat(x.tokens) && x.tokens > 0 && Number.isFinite(x.gain) && typeof x.pin === "boolean") ||
    new Set(blocks.map((b) => b.id)).size !== blocks.length
  ) {
    return stop("BLOCK", "CONTEXT_METADATA");
  }
  if (typeof core?.compactionPacketV3 !== "function") return stop("BLOCK", "PACKET");
  const packet = core.compactionPacketV3({ messages });
  if (packet?.rawContentStored !== false) return stop("BLOCK", "PACKET");
  const ids = context.pack(blocks, limit);
  return ids === null ? stop("WAIT", "PINNED_OVERFLOW") : { action: "OBSERVE", ids, digest: packet.transcriptDigest ?? "" };
}

export interface CompareRow {
  id: string;
  revision: number | string;
  validator: string;
  ok?: boolean;
  billed?: boolean;
  cost?: number | null;
  ms?: number;
  viaRouter?: boolean;
}

export interface CompareSummary {
  tasks: number;
  cost: number | null;
  costPerSuccess: number | null;
  p95: number | null;
  coverage: number | null;
}

export interface CompareResult {
  paired: number;
  control: CompareSummary;
  candidate: CompareSummary;
  savings: number | null;
  quality: number | null;
  decision: "REVIEW_REQUIRED";
}

export function compare(a: readonly CompareRow[], b: readonly CompareRow[]): CompareResult {
  const pairs = metrics.pair(a, b);
  const covered = pairs.length > 0 && pairs.length === a.length && pairs.length === b.length;
  const summarize = (rows: readonly CompareRow[]): CompareSummary => {
    const tasks = new Set(rows.filter((x) => x.ok === true).map((x) => x.id));
    const measured = rows.length > 0
      ? rows.every((x) => x.billed === true && nat(x.cost) && typeof x.ok === "boolean")
      : false;
    const total = rows.reduce((s, x) => s + (typeof x.cost === "number" ? x.cost : Number.NaN), 0);
    const cost = measured && nat(total) ? total : null;
    return {
      tasks: tasks.size,
      cost,
      costPerSuccess: economics.costPerWin(cost, [...tasks]),
      p95: rows.length > 0 && rows.every((x) => nat(x.ms)) ? metrics.quantile(rows.map((x) => x.ms as number), 0.95) : null,
      coverage: metrics.coverage(rows),
    };
  };
  const control = summarize(a);
  const candidate = summarize(b);
  return {
    paired: pairs.length,
    control,
    candidate,
    savings: metrics.savings(control.costPerSuccess, candidate.costPerSuccess, covered),
    quality: covered ? candidate.tasks - control.tasks : null,
    decision: "REVIEW_REQUIRED",
  };
}
