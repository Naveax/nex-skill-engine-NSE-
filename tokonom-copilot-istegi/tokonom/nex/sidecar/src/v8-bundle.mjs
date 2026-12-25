/**
 * TV8-N-1225 — typed local read-only tool bundle executor built on policy `bundle()`.
 * Handlers are local deterministic read-only functions; browser actions, message sends,
 * shell/code execution and file writes are not allowed kinds and are rejected by bundle().
 * Only status/error codes/opaque evidence digests are returned — never raw tool output.
 */
import crypto from 'node:crypto';
import { bundle, V8_ALLOWED_BUNDLE_KINDS } from './v8-policy.mjs';

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const SAFE_REF = /^(?:sha256:[a-f0-9]{64}|ev:[A-Za-z0-9_.:-]{1,160}|v7:[A-Za-z0-9_.:-]{1,160})$/;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,120}$/;
const ALLOW = new Set(V8_ALLOWED_BUNDLE_KINDS);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

function defaultHandler(kind) {
  return async op => ({
    ok: true,
    evidence_ref: 'sha256:' + sha(JSON.stringify({ kind, op_id: op.id, snapshot: op.snapshotDigest || 'local', units: op.units })),
  });
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }));
  return results;
}

export class V8BundleExecutor {
  constructor({ maxConcurrency = 4, weakConcurrency = 2, weakWorkPc = false, handlers = {} } = {}) {
    this.maxConcurrency = Math.max(1, Math.min(4, Number.isInteger(maxConcurrency) ? maxConcurrency : 4));
    this.weakConcurrency = Math.max(1, Math.min(2, Number.isInteger(weakConcurrency) ? weakConcurrency : 2));
    this.weakWorkPc = weakWorkPc === true;
    this.handlers = {};
    for (const k of V8_ALLOWED_BUNDLE_KINDS) this.handlers[k] = defaultHandler(k);
    this.setHandlers(handlers);
  }

  setHandlers(handlers = {}) {
    if (!isObj(handlers)) return;
    for (const [k, fn] of Object.entries(handlers)) {
      if (ALLOW.has(k) && typeof fn === 'function') this.handlers[k] = fn;
    }
  }

  concurrencyFor(totalUnits, opts = {}) {
    const weak = opts.weakPc === true || this.weakWorkPc;
    let limit = weak ? this.weakConcurrency : this.maxConcurrency;
    // Reduce concurrency for heavier read-only workloads; never exceed 4.
    if (totalUnits > 12000) limit -= 1;
    else if (weak && totalUnits > 9000) limit -= 1;
    return Math.max(1, Math.min(4, limit));
  }

  async run(ops, { handlers = null, weakPc = false, concurrency = null } = {}) {
    if (!Array.isArray(ops) || !ops.length) return { ok: false, code: 'invalid_bundle', steps: [], summary: { total: 0 } };
    if (ops.some(op => !isObj(op) || !ALLOW.has(op.kind))) return { ok: false, code: 'read_only_allowlist_violation', steps: [], summary: { total: 0 } };
    const groups = bundle(ops.map(op => ({
      id: op.id, kind: op.kind, authorized: op.authorized, snapshotVerified: op.snapshotVerified,
      units: op.units, after: op.after,
    })));
    if (!groups) return { ok: false, code: 'invalid_bundle', steps: [], summary: { total: 0 } };
    const byId = new Map(ops.map(op => [op.id, op]));
    const totalUnits = ops.reduce((n, op) => n + op.units, 0);
    const requested = Number.isInteger(concurrency) && concurrency >= 1 ? Math.min(4, concurrency) : this.concurrencyFor(totalUnits, { weakPc });
    const limit = Math.max(1, Math.min(4, requested));
    const localHandlers = { ...this.handlers };
    if (isObj(handlers)) for (const [k, fn] of Object.entries(handlers)) if (ALLOW.has(k) && typeof fn === 'function') localHandlers[k] = fn;
    const status = new Map();
    const steps = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const ids = groups[gi] || [];
      const results = await runPool(ids, limit, async id => {
        const op = byId.get(id);
        const deps = op.after || [];
        const blockedBy = deps.find(d => status.get(d) !== 'ok');
        if (blockedBy !== undefined) {
          return { id, kind: op.kind, status: 'blocked', reason: 'blocked_by_dependency', blocked_by: blockedBy, evidence_ref: null, units: op.units };
        }
        try {
          const r = await localHandlers[op.kind](op);
          if (isObj(r) && r.ok === true) {
            const ref = typeof r.evidence_ref === 'string' && SAFE_REF.test(r.evidence_ref)
              ? r.evidence_ref : 'sha256:' + sha(JSON.stringify({ id, kind: op.kind, snapshot: op.snapshotDigest || 'local' }));
            return { id, kind: op.kind, status: 'ok', reason: null, evidence_ref: ref, units: op.units };
          }
          const code = isObj(r) && typeof r.error_code === 'string' && SAFE_CODE.test(r.error_code) ? r.error_code : 'handler_failed';
          return { id, kind: op.kind, status: 'failed', reason: code, evidence_ref: null, units: op.units };
        } catch (e) {
          const code = typeof e?.code === 'string' && SAFE_CODE.test(e.code) ? e.code : 'handler_exception';
          return { id, kind: op.kind, status: 'failed', reason: code, evidence_ref: null, units: op.units };
        }
      });
      for (const step of results) {
        status.set(step.id, step.status);
        steps.push({ ...step, group: gi });
      }
    }
    const okCount = steps.filter(s => s.status === 'ok').length;
    const failed = steps.filter(s => s.status === 'failed').length;
    const blocked = steps.filter(s => s.status === 'blocked').length;
    return {
      ok: failed === 0 && blocked === 0,
      partial_success: failed > 0 || blocked > 0,
      schema: 'nex.v8.bundleResult.v1',
      groups_count: groups.length,
      concurrency_used: limit,
      total_units: totalUnits,
      read_only: true,
      raw_output_stored: false,
      steps,
      summary: { total: steps.length, ok: okCount, failed, blocked, skipped: 0 },
    };
  }
}

export default { V8BundleExecutor };
