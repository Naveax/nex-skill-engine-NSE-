/**
 * TV6-R-1225: shared method library, workflow and recovery M061-M070.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/workflow.mjs.
 */
export interface WorkJob {
  id: string;
  readOnly?: boolean;
  scope?: string;
  digest?: string;
  needs: readonly string[];
}

export function coalesce(jobs: readonly WorkJob[]): string[] {
  const seen = new Map<string, string>();
  return jobs.map((j) => {
    if (!j.readOnly || !j.scope || !j.digest) return j.id;
    const k = JSON.stringify([j.scope, j.digest]);
    if (!seen.has(k)) seen.set(k, j.id);
    return seen.get(k) as string;
  });
}

export function ready(jobs: readonly WorkJob[], done: readonly string[], limit: number): string[] {
  return jobs
    .filter((j) => !done.includes(j.id) && j.needs.every((k) => done.includes(k)))
    .slice(0, Math.max(0, limit))
    .map((j) => j.id);
}

export function prune(jobs: readonly WorkJob[], deleted: readonly string[]): string[] {
  const bad = new Set(deleted);
  for (const k of bad) for (const j of jobs) if (j.needs.includes(k)) bad.add(j.id);
  return jobs.filter((j) => !bad.has(j.id)).map((j) => j.id);
}

export function loop(events: readonly unknown[], max = 6): number {
  for (let n = 1; n <= Math.min(max, events.length / 2); n++) {
    if (JSON.stringify(events.slice(-2 * n, -n)) === JSON.stringify(events.slice(-n))) return n;
  }
  return 0;
}

export interface CheckpointPoint {
  scope: string;
  rev: number | string;
  verified: boolean;
  step: number;
}

export function checkpoint(points: readonly CheckpointPoint[], scope: string, rev: number | string): number {
  return points.filter((x) => x.scope === scope && x.rev === rev && x.verified).sort((a, b) => b.step - a.step)[0]?.step ?? 0;
}

export type RecoveryAction = "done" | "reconcile" | "seek_alternative" | "wait";

export function recover(state: string, reason: string, hops: number): RecoveryAction {
  return state === "accepted" ? "done" : state !== "not_sent" ? "reconcile" : reason === "quota" && hops === 0 ? "seek_alternative" : "wait";
}

export function backedge(visited: readonly string[] | null | undefined, next: string, hops: number, max = 1): boolean {
  return !Array.isArray(visited) || visited.includes(next) || !Number.isInteger(hops) || hops < 0 || hops >= Math.min(1, max);
}

export type CancelAction = "release_if_reserved" | "preserve" | "reconcile";

export function cancel(state: string): CancelAction {
  return ["new", "not_sent"].includes(state) ? "release_if_reserved" : state === "settled" ? "preserve" : "reconcile";
}

export function timeout(now: number, deadline: number, verify: number, limit: number): number {
  return Math.max(0, Math.min(limit, deadline - now - verify));
}

export interface WriteWorker {
  id: string;
  files: readonly string[];
}

export function mergeWorkers(workers: readonly WriteWorker[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const w of workers) {
    if (!w.files.some((f) => used.has(f))) {
      out.push(w.id);
      for (const f of w.files) used.add(f);
    }
  }
  return out;
}
