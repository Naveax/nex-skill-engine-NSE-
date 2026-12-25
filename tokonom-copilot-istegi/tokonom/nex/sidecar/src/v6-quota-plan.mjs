/**
 * V6 NEX adaptation — quota/time planning methods M011–M020.
 *
 * Self-contained adaptation of the V6 method library for NEX; no live import dependency on the
 * external Tokonom-V6 package or Router source tree. Called by the real V6 runtime/handlers
 * (`v6-runtime.mjs` -> `/v1/v6/quota/plan`) and covered by `test/v6-methods.test.mjs`.
 */

/** M011 • Retry-After seconds and HTTP-date to the same timestamp */
export function retryAt(value, now) {
  if (typeof value !== 'string') return null;
  const t = /^\d+$/.test(value) ? now + Number(value) * 1000 : /GMT$/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(t) && t >= now ? t : null;
}

/** M012 • Earliest free entitlement in a rolling window */
export function rolling(times, limit, period, now) {
  const a = times.filter(x => x > now - period).sort((x, y) => x - y);
  return limit <= 0 ? null : a.length < limit ? now : a[a.length - limit] + period;
}

/** M013 • Bottleneck from per-minute request, token and daily limits */
export function quotaFloor(rpm, tpm, rpd, perCall) {
  return [rpm, tpm, rpd, perCall].every(x => Number.isSafeInteger(x) && x >= 0) && perCall > 0
    ? Math.min(rpm, rpd, Math.floor(tpm / perCall)) : 0;
}

/** M014 • Two PCs sharing a quota group count once with conservative capacity */
export function pool(a) {
  const groups = new Map();
  for (const x of a) groups.set(x.group, Math.min(groups.get(x.group) ?? Infinity, Number.isSafeInteger(x.left) ? Math.max(0, x.left) : 0));
  return [...groups.values()].reduce((s, v) => s + v, 0);
}

/** M015 • Keep specialist quota away from simple movable work */
export function holdRare(left, expertQueue, canMove) {
  return Math.max(0, left - (canMove ? expertQueue : 0));
}

/** M016 • Compare post-reset wait with the task deadline */
export function waitBudget(reset, now, deadline, p95) {
  return Number.isFinite(reset) && Math.max(reset, now) + p95 <= deadline;
}

/** M017 • Promote long-waiting jobs by priority/age */
export function ageQueue(jobs, now, step) {
  return [...jobs].sort((a, b) => b.priority - a.priority + Math.floor((now - b.at) / step) - Math.floor((now - a.at) / step)).map(j => j.id);
}

/** M018 • Bounded jitter spreading for concurrent retries */
export function backoff(attempt, base, cap, random) {
  return Math.floor(Math.min(cap, base * 2 ** Math.min(30, attempt)) * Math.max(0, Math.min(1, random)));
}

/** M019 • Single health-probe candidate after circuit breaker */
export function probe(errors, threshold, until, now, owned) {
  return errors < threshold ? 'ready' : now >= until && !owned ? 'probe' : 'wait';
}

/** M020 • Reject stale quota info and future clock skew */
export function fresh(observed, now, ttl, skew = 0) {
  return Number.isSafeInteger(observed) && observed <= now + skew && now - observed < ttl;
}
