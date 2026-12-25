/**
 * V6 NEX adaptation — economic/measurement methods M081–M090.
 * Provides NEX-side content-free measurement helpers; no model/network call. Called by
 * `v6-runtime.mjs` `/v1/v6/metrics/report` and measured in the V6 experiment harness.
 * Unmeasured provider billing stays null/UNKNOWN; never converts unknown spend to zero/savings.
 */

/** M081 • Nearest-rank quantile for queue/first-token latency */
export function quantile(a, q) {
  return a.length && q >= 0 && q <= 1 ? [...a].sort((x, y) => x - y)[Math.max(0, Math.ceil(q * a.length) - 1)] : null;
}

/** M082 • Hourly capacity of unique verified jobs */
export function perHour(ids, ms) {
  return ms > 0 ? new Set(ids).size * 3600000 / ms : null;
}

/** M083 • Share of requests covered via Router vs outside Router */
export function coverage(events) {
  return events.length ? events.filter(x => x.viaRouter === true).length / events.length : null;
}

/** M084 • Cache-read cost share of total tokens/cost */
export function cacheShare(read, total) {
  return total > 0 && read >= 0 && read <= total ? read / total : null;
}

/** M085 • Net savings only for comparable, billed/known costs */
export function savings(base, next, comparable) {
  return comparable === true && Number.isFinite(base) && base > 0 && Number.isFinite(next) && next >= 0 ? 1 - next / base : null;
}

/** M086 • Total spend going to failed jobs */
export function residual(rows) {
  return rows.every(x => typeof x.ok === 'boolean' && Number.isFinite(x.cost) && x.cost >= 0) ? rows.reduce((s, x) => s + (x.ok ? 0 : x.cost), 0) : null;
}

/** M087 • Pair unique attempts with same task, revision and acceptance rule */
export function pair(a, b) {
  const key = x => JSON.stringify([x.id, x.revision, x.validator]);
  const map = r => {
    const m = new Map();
    for (const x of r) m.set(key(x), m.has(key(x)) ? null : x);
    return m;
  };
  const x = map(a), y = map(b);
  return [...x].filter(([k, t]) => t && t.id && t.revision != null && t.validator && y.get(k)).map(([k, t]) => [t, y.get(k)]);
}

/** M088 • Rank removed features that hurt quality: speed/cost contribution */
export function ablation(full, removed) {
  return removed.filter(x => x.quality >= full.quality && x.cost > full.cost).map(x => [x.id, x.cost - full.cost]).sort((a, b) => b[1] - a[1]);
}

/** M089 • Deduct validation, maintenance and recovery from repeated waste */
export function opportunity(n, waste, validation, maintenance, recovery) {
  return n * (waste - validation - recovery) - maintenance;
}

/** M090 • Evaluate a candidate with quality, capacity, latency and billing evidence */
export function gate(x) {
  return x.criticalLoss || x.duplicate || x.unauthorized ? 'reject'
    : x.criticalLoss !== 0 || x.duplicate !== 0 || x.unauthorized !== 0 || x.billed !== true || ![x.n, x.lower, x.speed, x.p95, x.saving].every(Number.isFinite) || x.n < 20 ? 'inconclusive'
      : x.lower >= -0.02 && x.speed >= 0.95 && x.p95 > 0 && x.p95 <= 1.2 && x.saving > 0 ? 'candidate' : 'reject';
}
