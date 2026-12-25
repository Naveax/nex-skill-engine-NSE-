/**
 * V6 NEX adaptation — context/cache suitability methods M031–M040.
 * Self-contained (no external packet/Router import); called by `v6-runtime.mjs` `/v1/v6/context/plan`
 * and tested in `test/v6-methods.test.mjs` / `v6-x-scenarios`.
 */
import { createHash } from 'node:crypto';

/** M031 • Common unchanged prefix length of two message histories */
export function prefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
  return i;
}

/** M032 • Put fixed schema blocks before variables in a new prompt draft */
export function layout(blocks) {
  return [...blocks.filter(x => x.fixed), ...blocks.filter(x => !x.fixed)].map(x => x.id);
}

/** M033 • Mask old read-only observations only when restorable to a reference */
export function mask(rows, keep) {
  return rows.map((r, i) => i < rows.length - keep && r.kind === 'observation' && r.ref && r.restorable === true && !r.pinned && !r.error ? { ref: r.ref } : r);
}

/** M034 • Pack by value per token while preserving pinned acceptance rows */
export function pack(rows, budget) {
  const must = rows.filter(x => x.pin);
  let n = budget - must.reduce((s, x) => s + x.tokens, 0);
  if (n < 0) return null;
  for (const r of rows.filter(x => !x.pin).sort((a, b) => b.gain / b.tokens - a.gain / a.tokens)) {
    if (r.tokens <= n) { must.push(r); n -= r.tokens; }
  }
  return rows.filter(r => must.includes(r)).map(x => x.id);
}

/** M035 • Compare summary cost with reread and reconstruction cost */
export function compact(summary, reads, refresh, savedPerRead) {
  return reads * savedPerRead > summary + refresh;
}

/** M036 • Pin required tools and select remaining schemas by task tags */
export function tools(items, tags) {
  return items.filter(x => x.required || x.tags.some(t => tags.includes(t))).map(x => x.id);
}

/** M037 • Separate stale copies of the same read-only source */
export function versions(a) {
  return a.filter((x, i) => x.pin || !x.immutable || !a.slice(i + 1).some(y => y.immutable && y.scope === x.scope && y.path === x.path && y.version > x.version)).map(x => x.id);
}

/** M038 • Cache key bounded to project, permission, revision, model, validator and content */
export function cacheKey(x) {
  const fields = ['project', 'permission', 'revision', 'model', 'validator', 'content'].map(k => x[k]);
  return fields.every(v => typeof v === 'string' && v.length) ? createHash('sha256').update(JSON.stringify(fields)).digest('hex') : null;
}

/** M039 • Preserve common head/tail and return changed line range */
export function delta(a, b) {
  const start = prefix(a, b);
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { start, remove: a.length - end - start, insert: b.slice(start, b.length - end) };
}

/** M040 • Rank warm session, checkpoint and fresh start by total local cost */
export function warm(x) {
  return x.filter(a => a.allowed === true)
    .map(a => [a.id, a.prompt + a.reopen + a.tools + a.recovery])
    .filter(a => Number.isFinite(a[1]))
    .sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
}
