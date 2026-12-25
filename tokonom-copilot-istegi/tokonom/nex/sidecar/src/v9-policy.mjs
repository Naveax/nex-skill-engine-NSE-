// TV9-N-1225 — adapted dependency-safe reference policy (pure, no IO/network/authorization).
// Adapted from Tokonom-V9 package core/policy.mjs; production code does not import the package.
import { createHash } from 'node:crypto';
const nat = n => Number.isSafeInteger(n) && n >= 0;
const ident = s => typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s);
const bounded = (a, n) => Array.isArray(a) && a.length > 0 && a.length <= n;
const ensure = b => { if (!b) throw new TypeError('TV9 invalid input'); };
const digest = s => createHash('sha256').update(s).digest('hex');

export function generate(spec) {
  ensure(bounded(spec, 128));
  const ids = new Set(), paths = new Set(), ops = [];
  for (const row of spec) {
    ensure(row && Object.keys(row).length === 3);
    const { id, method, path } = row;
    ensure(ident(id) && !ids.has(id) && ['GET', 'HEAD'].includes(method));
    ensure(typeof path === 'string' && path.length <= 200 && /^([/][a-z0-9_-]+)+$/.test(path));
    ensure(!paths.has(method + ' ' + path));
    ids.add(id); paths.add(method + ' ' + path); ops.push({ id, method, path });
  }
  ops.sort((a, b) => a.id < b.id ? -1 : 1);
  const manifest = JSON.stringify(ops);
  const client = 'const ops = ' + manifest + '\n' +
    'export function describe(id){ const op=ops.find(x=>x.id===id); if(!op) throw Error("unknown operation"); return {...op} }\n';
  const docs = ['| İşlem | Yöntem | Yol |', '|---|---|---|', ...ops.map(r => '| ' + r.id + ' | ' + r.method + ' | ' + r.path + ' |')].join('\n') + '\n';
  const cases = ops.flatMap(({ id }) => ['allowed', 'denied', 'invalid'].map(kind => ({ id, kind })));
  return { fingerprint: digest('tv9/v1 ' + manifest), client, docs, cases };
}

export function results(required, records, source) {
  ensure(bounded(required, 512) && bounded(records, 512) && ident(source));
  const want = new Set(required);
  ensure(want.size === required.length && Array.from(want).every(ident));
  const totals = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
  for (const r of records) {
    ensure(r && r.source === source && want.delete(r.id) && Object.hasOwn(totals, r.status) && typeof r.status === 'string');
    totals[r.status]++;
  }
  totals.NOT_RUN += want.size;
  const accepted = totals.PASS === required.length;
  return { accepted, totals, markdown: Object.entries(totals).map(([s, n]) => '- ' + s + ' ' + n).join('\n') + '\n' };
}

export function nextStep(s) {
  if (s?.authorized !== true || s?.settled !== true) return 'hold';
  if (s.regression === true) return 'rollback-v8';
  if (s.accepted === true && s.independent === true && s.current === true &&
    s.openItems === 0 && s.delivered === true && s.regression === false) return 'stop-optional';
  if (!nat(s.failures) || !nat(s.maxFailures) || s.failures >= s.maxFailures) return 'hold';
  if (s.progress === false && s.repeated === true) return 'replan';
  return 'baseline';
}

export function budget(s) {
  const keys = ['remaining', 'inputCost', 'reserve', 'fixedLocal', 'modelCost', 'perToken', 'minOut', 'maxOut'];
  if (!s || !keys.every(k => nat(s[k])) || !s.perToken || !s.minOut || s.maxOut < s.minOut) return { action: 'unknown' };
  const spend = s.remaining - s.reserve;
  if (s.verifiedTemplate === true && s.fixedLocal < s.modelCost && s.fixedLocal <= spend) return { action: 'local' };
  const cap = Math.min(s.maxOut, Math.floor((spend - s.inputCost) / s.perToken));
  return cap < s.minOut ? { action: 'hold' } : { action: 'review', cap };
}

export default { generate, results, nextStep, budget };
