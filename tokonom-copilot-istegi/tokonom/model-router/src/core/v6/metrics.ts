/**
 * TV6-R-1225: shared method library, economic measurement M081-M090.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/metrics.mjs.
 * All measurements are descriptive only; no live acceptance authority is granted here.
 */
export function quantile(a: readonly number[], q: number): number | null {
  return a.length && q >= 0 && q <= 1 ? [...a].sort((x, y) => x - y)[Math.max(0, Math.ceil(q * a.length) - 1)] ?? null : null;
}

export function perHour(ids: readonly string[], ms: number): number | null {
  return ms > 0 ? (new Set(ids).size * 3600000) / ms : null;
}

export interface CoverageEvent {
  viaRouter?: boolean;
}

export function coverage(events: readonly CoverageEvent[]): number | null {
  return events.length ? events.filter((x) => x.viaRouter === true).length / events.length : null;
}

export function cacheShare(read: number, total: number): number | null {
  return total > 0 && read >= 0 && read <= total ? read / total : null;
}

export function savings(base: number | null | undefined, next: number | null | undefined, comparable: boolean): number | null {
  return comparable === true &&
    typeof base === "number" &&
    Number.isFinite(base) &&
    base > 0 &&
    typeof next === "number" &&
    Number.isFinite(next) &&
    next >= 0
    ? 1 - next / base
    : null;
}

export interface ResidualRow {
  ok?: boolean;
  cost: number;
}

export function residual(rows: readonly ResidualRow[]): number | null {
  return rows.every((x) => typeof x.ok === "boolean" && Number.isFinite(x.cost) && x.cost >= 0)
    ? rows.reduce((s, x) => s + (x.ok ? 0 : x.cost), 0)
    : null;
}

export interface PairRow {
  id: string;
  revision: number | string;
  validator: string;
  ok?: boolean;
  billed?: boolean;
  cost?: number | null;
  ms?: number;
  viaRouter?: boolean;
}

export function pair<T extends PairRow>(a: readonly T[], b: readonly T[]): Array<[T, T]> {
  const key = (x: PairRow): string => JSON.stringify([x.id, x.revision, x.validator]);
  const index = (rows: readonly T[]): Map<string, T | null> => {
    const m = new Map<string, T | null>();
    for (const x of rows) m.set(key(x), m.has(key(x)) ? null : x);
    return m;
  };
  const x = index(a);
  const y = index(b);
  return [...x]
    .filter((entry): entry is [string, T] => entry[1] !== null && Boolean(entry[1].id) && entry[1].revision != null && Boolean(entry[1].validator) && Boolean(y.get(entry[0])))
    .map(([k, t]) => [t, y.get(k) as T]);
}

export interface AblationRow {
  id: string;
  quality: number;
  cost: number;
}

export function ablation(full: AblationRow, removed: readonly AblationRow[]): Array<[string, number]> {
  return removed
    .filter((x) => x.quality >= full.quality && x.cost > full.cost)
    .map((x) => [x.id, x.cost - full.cost] as [string, number])
    .sort((a, b) => b[1] - a[1]);
}

export function opportunity(n: number, waste: number, validation: number, maintenance: number, recovery: number): number {
  return n * (waste - validation - recovery) - maintenance;
}

export interface GateInput {
  criticalLoss?: number | null;
  duplicate?: number | null;
  unauthorized?: number | null;
  billed?: boolean;
  n?: number;
  lower?: number;
  speed?: number;
  p95?: number;
  saving?: number;
}

export function gate(x: GateInput): "reject" | "inconclusive" | "candidate" {
  if (x.criticalLoss || x.duplicate || x.unauthorized) return "reject";
  if (
    x.criticalLoss !== 0 ||
    x.duplicate !== 0 ||
    x.unauthorized !== 0 ||
    x.billed !== true ||
    ![x.n, x.lower, x.speed, x.p95, x.saving].every((v) => typeof v === "number" && Number.isFinite(v)) ||
    (x.n as number) < 20
  ) {
    return "inconclusive";
  }
  return (x.lower as number) >= -0.02 && (x.speed as number) >= 0.95 && (x.p95 as number) > 0 && (x.p95 as number) <= 1.2 && (x.saving as number) > 0
    ? "candidate"
    : "reject";
}
