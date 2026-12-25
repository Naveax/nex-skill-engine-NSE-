/**
 * TV6-R-1225: shared method library, quota and time planning M011-M020.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/quota.mjs.
 */
export function retryAt(value: unknown, now: number): number | null {
  if (typeof value !== "string") return null;
  const t = /^\d+$/.test(value) ? now + Number(value) * 1000 : /GMT$/.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isSafeInteger(t) && t >= now ? t : null;
}

export function rolling(times: readonly number[], limit: number, period: number, now: number): number | null {
  const a = times.filter((x) => x > now - period).sort((x, y) => x - y);
  return limit <= 0 ? null : a.length < limit ? now : a[a.length - limit] + period;
}

export function quotaFloor(rpm: number, tpm: number, rpd: number, perCall: number): number {
  return [rpm, tpm, rpd, perCall].every((x) => Number.isSafeInteger(x) && x >= 0) && perCall > 0
    ? Math.min(rpm, rpd, Math.floor(tpm / perCall))
    : 0;
}

export interface PoolEntry {
  group: string;
  left?: number;
}

export function pool(a: readonly PoolEntry[]): number {
  const groups = new Map<string, number>();
  for (const x of a) {
    const current = groups.get(x.group) ?? Number.POSITIVE_INFINITY;
    const left = Number.isSafeInteger(x.left) ? Math.max(0, x.left as number) : 0;
    groups.set(x.group, Math.min(current, left));
  }
  return [...groups.values()].reduce((s, v) => s + v, 0);
}

export function holdRare(left: number, expertQueue: number, canMove: boolean): number {
  return Math.max(0, left - (canMove ? expertQueue : 0));
}

export function waitBudget(reset: number, now: number, deadline: number, p95: number): boolean {
  return Number.isFinite(reset) && Math.max(reset, now) + p95 <= deadline;
}

export interface QueueJob {
  id: string;
  priority: number;
  at: number;
}

export function ageQueue(jobs: readonly QueueJob[], now: number, step: number): string[] {
  return [...jobs]
    .sort((a, b) => b.priority - a.priority + Math.floor((now - b.at) / step) - Math.floor((now - a.at) / step))
    .map((j) => j.id);
}

export function backoff(attempt: number, base: number, cap: number, random: number): number {
  return Math.floor(Math.min(cap, base * 2 ** Math.min(30, attempt)) * Math.max(0, Math.min(1, random)));
}

export function probe(errors: number, threshold: number, until: number, now: number, owned: boolean): "ready" | "probe" | "wait" {
  return errors < threshold ? "ready" : now >= until && !owned ? "probe" : "wait";
}

export function fresh(observed: number, now: number, ttl: number, skew = 0): boolean {
  return Number.isSafeInteger(observed) && observed <= now + skew && now - observed < ttl;
}
