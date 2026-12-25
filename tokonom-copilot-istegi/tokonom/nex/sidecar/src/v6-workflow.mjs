/**
 * V6 NEX adaptation — workflow and recovery methods M061–M070.
 * Self-contained; called by `v6-runtime.mjs` `/v1/v6/workflow/plan` and the V6 observe/isolated gate;
 * tested by `test/v6-methods.test.mjs` and resilience tests.
 */

/** M061 • Bind equivalent read-only jobs to one executor id */
export function coalesce(jobs) {
  const seen = new Map();
  return jobs.map(j => {
    if (!j.readOnly || !j.scope || !j.digest) return j.id;
    const k = JSON.stringify([j.scope, j.digest]);
    if (!seen.has(k)) seen.set(k, j.id);
    return seen.get(k);
  });
}

/** M062 • Ready jobs with completed dependencies up to a parallel limit */
export function ready(jobs, done, limit) {
  return jobs.filter(j => !done.includes(j.id) && j.needs.every(k => done.includes(k))).slice(0, Math.max(0, limit)).map(j => j.id);
}

/** M063 • Invalidate only dependent sub-work of canceled jobs */
export function prune(jobs, deleted) {
  const bad = new Set(deleted);
  for (const k of bad) for (const j of jobs) if (j.needs.includes(k)) bad.add(j.id);
  return jobs.filter(j => !bad.has(j.id)).map(j => j.id);
}

/** M064 • Detect repeated cycles of the same action/evidence sequence */
export function loop(events, max = 6) {
  for (let n = 1; n <= Math.min(max, events.length / 2); n++) {
    if (JSON.stringify(events.slice(-2 * n, -n)) === JSON.stringify(events.slice(-n))) return n;
  }
  return 0;
}

/** M065 • Resume from the last verified compatible checkpoint */
export function checkpoint(points, scope, rev) {
  return points.filter(x => x.scope === scope && x.rev === rev && x.verified).sort((a, b) => b.step - a.step)[0]?.step ?? 0;
}

/** M066 • Stop repeat while send state is uncertain; allow one handoff only on quota rejection */
export function recover(state, reason, hops) {
  return state === 'accepted' ? 'done' : state !== 'not_sent' ? 'reconcile' : reason === 'quota' && hops === 0 ? 'seek_alternative' : 'wait';
}

/** M067 • Cut back edges to visited targets and excess handoffs */
export function backedge(visited, next, hops, max = 1) {
  return !Array.isArray(visited) || visited.includes(next) || !Number.isInteger(hops) || hops < 0 || hops >= Math.min(1, max);
}

/** M068 • Separate pre-send cancellation from possible spend */
export function cancel(state) {
  return ['new', 'not_sent'].includes(state) ? 'release_if_reserved' : state === 'settled' ? 'preserve' : 'reconcile';
}

/** M069 • Keep final verification budget out of network time */
export function timeout(now, deadline, verify, limit) {
  return Math.max(0, Math.min(limit, deadline - now - verify));
}

/** M070 • Do not run overlapping file writers in the same wave */
export function mergeWorkers(workers) {
  const used = new Set(), out = [];
  for (const w of workers) {
    if (!w.files.some(f => used.has(f))) {
      out.push(w.id);
      for (const f of w.files) used.add(f);
    }
  }
  return out;
}
