/**
 * TV6-R-1225: shared method library, test and build cost M071-M080.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/qa.mjs.
 */
export interface TestTarget {
  id: string;
  required?: boolean;
  files?: readonly string[];
}

export function affected(tests: readonly TestTarget[], changed: readonly string[]): string[] {
  return tests.filter((t) => t.required || !t.files?.length || t.files.some((f) => changed.includes(f))).map((t) => t.id);
}

export interface TestCaseCost {
  id: string;
  fail: number;
  ms: number;
}

export function failFirst(cases: readonly TestCaseCost[]): string[] {
  return [...cases].sort((a, b) => b.fail / Math.max(1, b.ms) - a.fail / Math.max(1, a.ms)).map((x) => x.id);
}

export function flaky(status: readonly string[]): "unknown" | "pass" | "flaky" | "fail" {
  return !status.length
    ? "unknown"
    : status.every((x) => x === "pass")
      ? "pass"
      : status.includes("pass") && status.includes("fail")
        ? "flaky"
        : status.includes("fail")
          ? "fail"
          : "unknown";
}

export function bisect(good: number, bad: number, skip: readonly number[]): number | null {
  const mid = Math.floor((good + bad) / 2);
  for (let i = 0; i < bad - good; i++) {
    for (const x of [mid - i, mid + i]) if (x > good && x < bad && !skip.includes(x)) return x;
  }
  return null;
}

export function shrink<T>(a: readonly T[], parts: number): T[][] {
  if (!Number.isInteger(parts) || parts < 2 || a.length < 2) return [];
  const step = Math.ceil(a.length / Math.min(parts, 16));
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += step) out.push(a.slice(0, i).concat(a.slice(i + step)));
  return out;
}

export interface BuildEvidence {
  verified?: boolean;
  exit?: number;
  source?: string;
  lock?: string;
  compiler?: string;
  env?: string;
  flags?: string;
  target?: string;
}

export function reuseBuild(a: BuildEvidence, b: BuildEvidence): boolean {
  return (
    a.verified === true &&
    a.exit === 0 &&
    (["source", "lock", "compiler", "env", "flags", "target"] as const).every((k) => {
      const av = a[k];
      return typeof av === "string" && av.length > 0 && av === b[k];
    })
  );
}

export interface CiJob {
  id: string;
  sha: string;
  workflow: string;
  digest: string;
  state: string;
}

export function ciRun(jobs: readonly CiJob[], sha: string, workflow: string, digest: string): string | null {
  return (
    jobs.find(
      (x) =>
        x.sha === sha &&
        x.workflow === workflow &&
        x.digest === digest &&
        ["queued", "in_progress", "waiting"].includes(x.state),
    )?.id ?? null
  );
}

export interface ShardCase {
  id: string;
  ms: number;
}

export function shard(cases: readonly ShardCase[], k: number): string[][] {
  if (!Number.isInteger(k) || k < 1 || k > 64) return [];
  const bins = Array.from({ length: k }, () => ({ ms: 0, ids: [] as string[] }));
  for (const t of [...cases].sort((a, b) => b.ms - a.ms)) {
    const b = bins.reduce((x, y) => (x.ms <= y.ms ? x : y));
    b.ids.push(t.id);
    b.ms += t.ms;
  }
  return bins.map((b) => b.ids);
}

export function risk(paths: readonly string[]): boolean {
  return paths.some((p) => /(auth|billing|budget|permission|quota|payment|identity|migration|secret|security)/i.test(p));
}

export interface AcceptanceCheck {
  required?: boolean;
  passed?: boolean;
}

export function stop(checks: readonly AcceptanceCheck[]): boolean {
  return checks.some((c) => c.required === true) && checks.every((c) => c.required === false || c.passed === true);
}
