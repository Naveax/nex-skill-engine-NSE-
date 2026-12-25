/**
 * TV6-R-1225: shared method library, routing M001-M010.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/routing.mjs into the Router project boundary.
 */
export interface SkillModel {
  id: string;
  skills: readonly string[];
}

export function eligible<T extends SkillModel>(models: readonly T[], needs: readonly string[]): string[] {
  return models.filter((m) => needs.every((x) => m.skills.includes(x))).map((m) => m.id);
}

export function fitWindow(windows: readonly number[], input: number, tools: number, output: number): number | null {
  return windows.filter((w) => w >= input + tools + output).sort((a, b) => a - b)[0] ?? null;
}

export function breakEven(cheap: number, recovery: number, direct: number): number | null {
  return recovery > 0 ? 1 - (direct - cheap) / recovery : null;
}

export interface EffortLevel {
  id: string;
  n: number;
  quality: number;
  cost: number;
}

export function effort(levels: readonly EffortLevel[], floor: number, minN: number): string | null {
  return levels.filter((x) => x.n >= minN && x.quality >= floor).sort((a, b) => a.cost - b.cost)[0]?.id ?? null;
}

export interface FrontierPoint {
  id: string;
  cost: number;
  ms: number;
  q: number;
}

export function frontier(a: readonly FrontierPoint[]): string[] {
  return a
    .filter((x) => !a.some((y) => y.cost <= x.cost && y.ms <= x.ms && y.q >= x.q && (y.cost < x.cost || y.ms < x.ms || y.q > x.q)))
    .map((x) => x.id);
}

export function stick(current: number, next: number, cold: number, margin: number): "switch" | "stay" {
  return next + cold + margin < current ? "switch" : "stay";
}

export function delegate(direct: number, worker: number, brief: number, check: number, merge: number): number {
  return direct - (worker + brief + check + merge);
}

export function qualityFloor(wins: number, n: number, z = 1.96): number | null {
  if (!(n > 0 && wins >= 0 && wins <= n)) return null;
  const p = wins / n;
  return Math.max(0, (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n));
}

export interface LadderStep {
  cost: number;
  success: number;
}

export function ladder(steps: readonly LadderStep[]): number {
  let p = 1;
  let c = 0;
  for (const s of steps) {
    c += p * s.cost;
    p *= 1 - s.success;
  }
  return c;
}

export interface ChooseCandidate {
  id: string;
  p: number;
  ms: number;
  cost: number;
}

export function choose(a: readonly ChooseCandidate[], ms: number): string | null {
  return (
    a
      .filter((x) => x.p > 0 && x.p <= 1 && x.ms <= ms && x.cost >= 0)
      .sort((x, y) => x.cost / x.p - y.cost / y.p || x.ms - y.ms)[0]?.id ?? null
  );
}
