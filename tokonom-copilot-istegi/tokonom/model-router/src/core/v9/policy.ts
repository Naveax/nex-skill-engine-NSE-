/**
 * TV9-R-1225: dependency-free TypeScript port of Tokonom V9 input `core/policy.mjs`.
 * Inputs are trusted/scoped by the host; these functions perform no IO, execution, network,
 * state mutation or authorization. Behaviour matches the starter reference exactly (parity-tested).
 */
import { createHash } from "node:crypto";

export const V9_RUN = "TV9-1225" as const;
export const V9_CONTRACT_VERSION = "9.0" as const;
export const V9_HANDSHAKE_SCHEMA = "tv9.router_nex_handshake.v1" as const;
export const V9_MODES = Object.freeze(["off", "shadow", "active"] as const);
export const V9_ACTIONS = Object.freeze(["baseline", "local", "review", "hold", "replan", "stop-optional", "rollback-v8"] as const);

export type V9Mode = (typeof V9_MODES)[number];
export type V9Action = (typeof V9_ACTIONS)[number];
export type V9ApiMethod = "GET" | "HEAD";
export type V9CaseKind = "allowed" | "denied" | "invalid";
export type V9ResultStatus = "PASS" | "FAIL" | "BLOCKED" | "NOT_RUN";
export type V9NextStep = "hold" | "rollback-v8" | "stop-optional" | "baseline" | "replan";

export interface V9ApiOp {
  id: string;
  method: V9ApiMethod;
  path: string;
}
export interface V9GeneratedCase {
  id: string;
  kind: V9CaseKind;
}
export interface V9GeneratedApi {
  fingerprint: string;
  client: string;
  docs: string;
  cases: V9GeneratedCase[];
}
export interface V9ResultRecord {
  id: string;
  status: V9ResultStatus;
  source?: string;
}
export interface V9ResultsOutput {
  accepted: boolean;
  totals: Record<V9ResultStatus, number>;
  markdown: string;
}
export interface V9NextStepState {
  authorized?: boolean;
  settled?: boolean;
  regression?: boolean;
  accepted?: boolean;
  independent?: boolean;
  current?: boolean;
  openItems?: number;
  delivered?: boolean;
  failures?: number;
  maxFailures?: number;
  progress?: boolean;
  repeated?: boolean;
  [key: string]: unknown;
}
export interface V9BudgetState {
  remaining?: number;
  inputCost?: number;
  reserve?: number;
  fixedLocal?: number;
  modelCost?: number;
  perToken?: number;
  minOut?: number;
  maxOut?: number;
  verifiedTemplate?: boolean;
  [key: string]: unknown;
}
export type V9BudgetResult =
  | { action: "unknown" }
  | { action: "local" }
  | { action: "hold" }
  | { action: "review"; cap: number };

const nat = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const ident = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s);
const bounded = (a: unknown, n: number): a is unknown[] => Array.isArray(a) && a.length > 0 && a.length <= n;
function ensure(b: unknown): asserts b { if (!b) throw new TypeError("TV9 invalid input"); }
const digest = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Port of core/policy.mjs generate — bounded unique GET/HEAD ops, stable order, immutable client. */
export function generate(spec: unknown): V9GeneratedApi {
  ensure(bounded(spec, 128));
  const rows = spec as unknown[];
  const ids = new Set<string>();
  const paths = new Set<string>();
  const ops: V9ApiOp[] = [];
  for (const row of rows) {
    ensure(row && typeof row === "object" && !Array.isArray(row) && Object.keys(row as object).length === 3);
    const { id, method, path } = row as { id?: unknown; method?: unknown; path?: unknown };
    ensure(ident(id) && !ids.has(id) && (method === "GET" || method === "HEAD"));
    ensure(typeof path === "string" && path.length <= 200 && /^([/][a-z0-9_-]+)+$/.test(path));
    ensure(!paths.has((method as string) + " " + path));
    ids.add(id as string);
    paths.add((method as string) + " " + (path as string));
    ops.push({ id: id as string, method: method as V9ApiMethod, path: path as string });
  }
  ops.sort((a, b) => (a.id < b.id ? -1 : 1));
  const manifest = JSON.stringify(ops);
  const client =
    "const ops = " + manifest + "\n" +
    'export function describe(id){ const op=ops.find(x=>x.id===id); if(!op) throw Error("unknown operation"); return {...op} }\n';
  const docs =
    ["| İşlem | Yöntem | Yol |", "|---|---|---|", ...ops.map((r) => "| " + r.id + " | " + r.method + " | " + r.path + " |")].join("\n") + "\n";
  // Test inputs only. An independent fixture or trusted handler must supply the oracle.
  const cases: V9GeneratedCase[] = ops.flatMap(({ id }) =>
    (["allowed", "denied", "invalid"] as V9CaseKind[]).map((kind) => ({ id, kind })),
  );
  return { fingerprint: digest("tv9/v1 " + manifest), client, docs, cases };
}

/** Port of core/policy.mjs results — strict source/identity matching, mandatory missing => NOT_RUN. */
export function results(required: unknown, records: unknown, source: unknown): V9ResultsOutput {
  ensure(bounded(required, 512) && bounded(records, 512) && ident(source));
  const reqArr = required as unknown[];
  const recArr = records as unknown[];
  const src = source as string;
  const want = new Set<unknown>(reqArr);
  ensure(want.size === reqArr.length && Array.from(want).every(ident));
  const totals: Record<V9ResultStatus, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
  for (const r of recArr) {
    const rec = r as { id?: unknown; status?: unknown; source?: unknown } | null;
    ensure(
      rec && rec.source === src && want.delete(rec.id) &&
      typeof rec.status === "string" && Object.prototype.hasOwnProperty.call(totals, rec.status),
    );
    totals[(rec as { status: V9ResultStatus }).status]++;
  }
  totals.NOT_RUN += want.size;
  const accepted = totals.PASS === reqArr.length;
  const markdown = Object.entries(totals).map(([s, n]) => "- " + s + " " + n).join("\n") + "\n";
  return { accepted, totals, markdown };
}

/** Port of core/policy.mjs nextStep — authority/regression first; optional stops need full acceptance. */
export function nextStep(s: V9NextStepState | null | undefined): V9NextStep {
  if (s?.authorized !== true || s?.settled !== true) return "hold";
  if (s.regression === true) return "rollback-v8";
  if (
    s.accepted === true && s.independent === true && s.current === true &&
    s.openItems === 0 && s.delivered === true && s.regression === false
  ) return "stop-optional";
  if (!nat(s.failures) || !nat(s.maxFailures) || (s.failures as number) >= (s.maxFailures as number)) return "hold";
  if (s.progress === false && s.repeated === true) return "replan";
  return "baseline";
}

/**
 * Port of core/policy.mjs budget — integer micro-units only; reserve protected; missing price =>
 * unknown (never authorizes new paid work). `verifiedTemplate` local path only when strictly cheaper.
 */
export function budget(s: V9BudgetState | null | undefined): V9BudgetResult {
  const keys = ["remaining", "inputCost", "reserve", "fixedLocal", "modelCost", "perToken", "minOut", "maxOut"] as const;
  if (!s || !keys.every((k) => nat(s[k])) || !s.perToken || !s.minOut || (s.maxOut as number) < (s.minOut as number)) {
    return { action: "unknown" };
  }
  const spend = (s.remaining as number) - (s.reserve as number);
  if (s.verifiedTemplate === true && (s.fixedLocal as number) < (s.modelCost as number) && (s.fixedLocal as number) <= spend) {
    return { action: "local" };
  }
  const cap = Math.min(s.maxOut as number, Math.floor((spend - (s.inputCost as number)) / (s.perToken as number)));
  return cap < (s.minOut as number) ? { action: "hold" } : { action: "review", cap };
}
