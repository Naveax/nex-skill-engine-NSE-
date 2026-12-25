/**
 * V6 NEX adaptation — tool output and PC-use methods M051–M060.
 * Self-contained; called by `v6-runtime.mjs` `/v1/v6/tools/plan` on isolated synthetic DOM/log/test
 * inputs (never real tabs, clipboard, accounts or network) and tested in `test/v6-methods.test.mjs`.
 */

/** M051 • Collapse repeated log lines with counts */
export function collapse(lines) {
  const out = [];
  for (const line of lines) {
    if (out.at(-1)?.line === line && out.length) out.at(-1).n++;
    else out.push({ line, n: 1 });
  }
  return out;
}

/** M052 • Deduplicate compiler diagnostics by location and message */
export function diagnostics(rows) {
  return [...new Map(rows.map(r => [JSON.stringify([r.file, r.line, r.column, r.code, r.message]), r])).values()];
}

/** M053 • Send only successful test count, keep failures/skips */
export function testDigest(rows) {
  return { pass: rows.filter(x => x.ok === true).length, other: rows.filter(x => x.ok !== true) };
}

/** M054 • Carry only selected fields of a large JSON result */
export function project(obj, keys) {
  return Object.fromEntries(keys.filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]));
}

/** M055 • Head/tail windows and hidden-line count for truncated output */
export function chunk(a, k) {
  return { head: a.slice(0, k), tail: a.slice(Math.max(k, a.length - k)), hidden: Math.max(0, a.length - 2 * k) };
}

/** M056 • Single accessible target bound to tab and page revision */
export function dom(nodes, tab, rev, role, label) {
  const a = nodes.filter(x => x.tab === tab && x.rev === rev && x.role === role && x.label === label && x.visible === true);
  return a.length === 1 ? a[0].id : null;
}

/** M057 • Bound a screenshot to the union rectangle of changed regions */
export function rect(r) {
  return r.length ? [Math.min(...r.map(x => x[0])), Math.min(...r.map(x => x[1])), Math.max(...r.map(x => x[2])), Math.max(...r.map(x => x[3]))] : null;
}

/** M058 • Wait for a page event instead of a query turn when state is unchanged */
export function watch(prev, next, now, deadline) {
  return now >= deadline ? 'timeout' : prev && prev === next ? 'wait' : 'inspect';
}

/** M059 • Apply a quiet window to transient UI changes */
export function stable(events, now, quiet) {
  return events.length > 0 && now - Math.max(...events) >= quiet;
}

/** M060 • Candidate local recipes from frequently repeated read-only tools */
export function toolPlan(items, min) {
  const n = new Map();
  for (const x of items) if (x.readOnly && x.verified) n.set(x.id, (n.get(x.id) ?? 0) + 1);
  return [...n].filter(x => x[1] >= min).map(x => x[0]);
}
