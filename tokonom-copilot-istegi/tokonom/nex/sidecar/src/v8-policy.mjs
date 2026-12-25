/**
 * TV8-N-1225 — adapted dependency-free policy functions.
 * Ported from the V8 starter core/policy.mjs (no runtime import from package input).
 * Pure functions only: no IO, credentials, network, reservations or dispatch.
 */
const nat = n => Number.isSafeInteger(n) && n >= 0;
const money = n => Number.isFinite(n) && n >= 0;
const unknown = () => ({ state: 'unknown', recheckAt: null });

export const V8_ALLOWED_BUNDLE_KINDS = Object.freeze([
  'symbol', 'readSpan', 'callers', 'diagnostics', 'testImpact', 'diffSummary', 'resultDigest',
]);

/** Three-meter Go usage snapshot (rolling/weekly/monthly) with 60s freshness. */
export function goUsage(body, sampled, now) {
  if (![now, sampled].every(nat) || now < sampled || now - sampled > 60000) return unknown();
  let maxUse = 0, lastBlock = 0;
  for (const name of ['rolling', 'weekly', 'monthly']) {
    const m = body?.usage?.[name];
    if (!m || !['ok', 'rate-limited'].includes(m.status) || !nat(m.percent) || m.percent > 100 ||
      typeof m.resetsAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(m.resetsAt)) return unknown();
    const end = Date.parse(m.resetsAt);
    if (!Number.isFinite(end) || end <= now || new Date(end).toISOString() !== m.resetsAt.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')) return unknown();
    maxUse = Math.max(maxUse, m.percent);
    if (m.status === 'rate-limited' || m.percent === 100) lastBlock = Math.max(lastBlock, end);
  }
  return { state: lastBlock ? 'blocked' : 'observed', maxUse, recheckAt: lastBlock || null };
}

/** Cold/warm session continuation plan; same currency unit for hit/miss/overhead. */
export function sessionPlan(s) {
  if (!s || s.authorized !== true) return 'hold';
  if (s.boundary !== true || s.idle !== true || s.complete !== true || s.recoverable !== true ||
    s.revisionVerified !== true || s.unsettled !== false || s.qualityVerified !== true) return 'keep';
  const { history, capsule, turns, hit, miss, overhead, coldProbability: p } = s;
  if (![history, capsule, turns].every(nat) || turns < 1 || !capsule || capsule > 30000 || capsule >= history ||
    ![hit, miss, overhead, p].every(money) || !miss || hit > miss || p > 1) return 'keep';
  const keep = history * (turns * hit + p * (miss - hit));
  const fresh = capsule * (miss + (turns - 1) * hit) + overhead;
  return Number.isFinite(keep) && Number.isFinite(fresh) && fresh < 0.85 * keep ? 'propose-new' : 'keep';
}

/** Direct DeepSeek-only off-peak deferral; UTC weekday/peak windows, deadline/duration/maxWait. */
export function deferUntil(s) {
  if (!s || s.provider !== 'deepseek-direct' || s.flexible !== true || s.tariffVerified !== true ||
    s.chinaHoliday !== false || ![s.now, s.deadline, s.duration, s.maxWait].every(nat) ||
    !s.duration || !money(s.costNow) || !money(s.costLater) || s.costLater >= s.costNow) return null;
  const d = new Date(s.now);
  if (!Number.isFinite(d.getTime()) || [0, 6].includes(d.getUTCDay())) return null;
  const h = d.getUTCHours();
  const end = h >= 1 && h < 4 ? 4 : h >= 6 && h < 10 ? 10 : 0;
  if (!end) return null;
  const next = d.setUTCHours(end, 0, 0, 0);
  if (next - s.now > s.maxWait || next + s.duration > s.deadline || (end === 4 && s.duration > 7200000)) return null;
  return next;
}

const BUNDLE_ALLOW = new Set(V8_ALLOWED_BUNDLE_KINDS);
/** Non-executable typed local read-only op IDs grouped by dependency level (cap 4 per group). */
export function bundle(ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 32) return null;
  const seen = new Set(), levels = new Map(), groups = [];
  let units = 0;
  for (const op of ops) {
    if (!op || !nat(op.id) || seen.has(op.id) || !BUNDLE_ALLOW.has(op.kind) || op.authorized !== true ||
      op.snapshotVerified !== true || !nat(op.units) || !op.units || (units += op.units) > 16000 ||
      !Array.isArray(op.after) || op.after.length > 32) return null;
    let level = 0;
    for (const dep of op.after) {
      if (!seen.has(dep)) return null;
      level = Math.max(level, levels.get(dep) + 1);
    }
    while ((groups[level]?.length ?? 0) >= 4) level++;
    seen.add(op.id); levels.set(op.id, level); (groups[level] ??= []).push(op.id);
  }
  return groups;
}

/** Matched-pair micro-unit cost/quality compare. Unmatched/unsettled/unknown => unknown. */
export function comparePairs(rows) {
  if (!Array.isArray(rows) || !rows.length) return { state: 'unknown' };
  const seen = new Set();
  let a = 0, b = 0, wa = 0, wb = 0, loss = false;
  for (const r of rows) {
    if (!r || typeof r.id !== 'string' || !r.id.trim() || seen.has(r.id) || r.matched !== true ||
      r.settled !== true || ![r.a, r.b].every(nat) || typeof r.passA !== 'boolean' ||
      typeof r.passB !== 'boolean' || typeof r.safe !== 'boolean') return { state: 'unknown' };
    seen.add(r.id); a += r.a; b += r.b; wa += Number(r.passA); wb += Number(r.passB);
    if (!r.safe || (r.passA && !r.passB)) loss = true;
  }
  if (loss) return { state: 'rollback' };
  if (!wa || !wb || !a || !nat(a) || !nat(b)) return { state: 'unknown' };
  return { state: b / wb > a / wa ? 'rollback' : 'review', n: rows.length, perWinA: a / wa, perWinB: b / wb, change: 1 - (b / wb) / (a / wa) };
}

export default { goUsage, sessionPlan, deferUntil, bundle, comparePairs, V8_ALLOWED_BUNDLE_KINDS };
