/**
 * E46/P3 — at most three bounded, parameter-validated, read-only local operations.
 *
 * These are explicit opt-in replacements for ad-hoc helper scripts answering the most common
 * read-only questions: page readiness, changed section, and response ownership (which conversation
 * / request a response belongs to). They never write files, never execute scripts, never send/click/
 * purchase/delete/change accounts, and return small typed results (no raw page text dumps).
 */
import crypto from 'node:crypto';
import { diffSnapshots, verifyTargetReference } from './targeted-read.mjs';

export const LOCAL_OPS_SCHEMA = 'nex.localOps.v1';
export const LOCAL_OPS_MAX = 3;
export const LOCAL_OPS = Object.freeze([
  Object.freeze({
    id: 'page_ready', read_only: true, timeout_ms_default: 200, timeout_ms_max: 1000,
    description: 'Check whether a targeted page element is visible, enabled and matches the expected readiness value/revision.',
    params: { pageId: 'id', sessionId: 'id', target: 'ref', expect: 'optional-short-string', expectedContext: 'optional-context', deadlineMs: 'optional-timeout' },
    returns: ['ok', 'ready', 'status', 'revision', 'page_id', 'target', 'evidence_ref', 'code'],
  }),
  Object.freeze({
    id: 'section_changed', read_only: true, timeout_ms_default: 200, timeout_ms_max: 1000,
    description: 'Report changed fields and refs between two snapshots of the same page context, scoped to a target element.',
    params: { pageId: 'id', sessionId: 'id', target: 'ref', baseline: 'snapshot', current: 'snapshot', deadlineMs: 'optional-timeout' },
    returns: ['ok', 'target_changed', 'changed_fields', 'changed_refs', 'revision', 'page_id', 'target', 'evidence_ref', 'code'],
  }),
  Object.freeze({
    id: 'response_owner', read_only: true, timeout_ms_default: 200, timeout_ms_max: 1000,
    description: 'Verify an observed response belongs to the expected request, tab, origin, navigation version and conversation.',
    params: { pageId: 'id', expected: 'owner-context', observed: 'owner-context', deadlineMs: 'optional-timeout' },
    returns: ['ok', 'match', 'status', 'mismatched_fields', 'conversation_id', 'request_id', 'page_id', 'evidence_ref', 'code'],
  }),
]);
const OP_IDS = new Set(LOCAL_OPS.map(o => o.id));
const FORBIDDEN = new Set(['chat_send', 'send', 'write', 'click', 'fill', 'purchase', 'pay', 'delete', 'remove', 'account_change', 'rotate_account', 'login', 'submit']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_ELEMENTS = 200;

function hash(text, len = 16) { return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, len); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function validId(v, max = 100) { return typeof v === 'string' && ID_RE.test(v) && v.length <= max; }
function validSnapshot(s) {
  return isObj(s) && isObj(s.context) && Array.isArray(s.elements) && isObj(s.hashes) && s.elements.length <= MAX_ELEMENTS;
}
function validateKeys(args, allowed) {
  if (!isObj(args)) return { ok: false, errors: ['args_must_be_object'] };
  const errors = [];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) errors.push(`unknown_param:${key}`);
  return errors.length ? { ok: false, errors } : { ok: true };
}
function checkDeadline(args, ctx, now) {
  const raw = args.deadlineMs === undefined ? 200 : Number(args.deadlineMs);
  if (!Number.isFinite(raw) || raw < 0 || raw > 1000) return { ok: false, code: 'invalid_params', errors: ['deadlineMs_must_be_0_to_1000'] };
  const elapsed = Math.max(0, now() - ctx.startedAt);
  if (elapsed > raw) return { ok: false, code: 'deadline_exceeded', elapsed_ms: elapsed, deadline_ms: raw };
  return { ok: true, deadlineMs: raw };
}
function sanitizeScalar(v, max = 120) {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return typeof v === 'string' ? v.slice(0, max) : null;
}

export const localOpSchemas = () => LOCAL_OPS.map(op => ({ id: op.id, read_only: op.read_only, params: op.params, returns: op.returns }));

function opPageReady(args, ctx) {
  const allowed = ['pageId', 'sessionId', 'target', 'expect', 'expectedContext', 'deadlineMs', 'snapshot'];
  const kv = validateKeys(args, allowed); if (!kv.ok) return { ok: false, code: 'invalid_params', errors: kv.errors };
  const errors = [];
  if (!validId(args.pageId)) errors.push('invalid_pageId');
  if (!validId(args.sessionId)) errors.push('invalid_sessionId');
  if (!validId(args.target)) errors.push('invalid_target');
  if (args.expect !== undefined && (typeof args.expect !== 'string' || args.expect.length > 80)) errors.push('invalid_expect');
  if (!validSnapshot(args.snapshot)) errors.push('snapshot_required');
  if (errors.length) return { ok: false, code: 'invalid_params', errors };
  if (args.expectedContext !== undefined && (!isObj(args.expectedContext) || JSON.stringify(args.expectedContext).length > 1200)) return { ok: false, code: 'invalid_params', errors: ['invalid_expectedContext'] };
  const snapshot = args.snapshot;
  const d = checkDeadline(args, ctx, ctx.now);
  if (!d.ok) return d;
  const ref = verifyTargetReference(snapshot, args.target, args.expectedContext || null);
  if (!ref.ok) return { ok: false, code: ref.code, status: ref.code === 'stale_reference' ? 'stale' : 'missing', page_id: args.pageId, target: args.target, evidence_ref: `op:${args.pageId}:${args.target}` };
  const el = ref.element;
  const observed = el.value !== undefined && el.value !== null ? String(el.value) : (el.state && typeof el.state === 'object' && el.state.status !== undefined ? String(el.state.status) : '');
  const ready = ref.visible && ref.enabled && (args.expect === undefined ? observed.length > 0 : observed === args.expect);
  const revision = el.state && typeof el.state === 'object' && el.state.revision !== undefined ? String(el.state.revision).slice(0, 40) : snapshot.context.navigationVersion;
  return {
    schema: LOCAL_OPS_SCHEMA, op: 'page_ready', ok: true, ready,
    status: ready ? 'ready' : 'not_ready',
    revision, page_id: args.pageId, target: args.target,
    evidence_ref: `snap:${snapshot.context.tabId}:${snapshot.context.navigationVersion}:${snapshot.hashes[args.target]?.slice(0, 8) || 'nohash'}`,
  };
}

function opSectionChanged(args, ctx) {
  const allowed = ['pageId', 'sessionId', 'target', 'baseline', 'current', 'deadlineMs'];
  const kv = validateKeys(args, allowed); if (!kv.ok) return { ok: false, code: 'invalid_params', errors: kv.errors };
  const errors = [];
  if (!validId(args.pageId)) errors.push('invalid_pageId');
  if (!validId(args.sessionId)) errors.push('invalid_sessionId');
  if (!validId(args.target)) errors.push('invalid_target');
  if (!validSnapshot(args.baseline)) errors.push('invalid_baseline');
  if (!validSnapshot(args.current)) errors.push('invalid_current');
  if (errors.length) return { ok: false, code: 'invalid_params', errors };
  const d = checkDeadline(args, ctx, ctx.now);
  if (!d.ok) return d;
  const diff = diffSnapshots(args.baseline, args.current);
  if (!diff.ok) return { ok: false, code: diff.code, status: 'stale', mismatched_fields: diff.mismatched || [], page_id: args.pageId, target: args.target, evidence_ref: `op:${args.pageId}:${args.target}` };
  const inBaseline = args.baseline.hashes[args.target];
  const inCurrent = args.current.hashes[args.target];
  if (inBaseline === undefined && inCurrent === undefined) return { ok: false, code: 'element_not_found', page_id: args.pageId, target: args.target, evidence_ref: `op:${args.pageId}:${args.target}` };
  const targetChanged = inBaseline !== inCurrent;
  const changedFields = [];
  if (targetChanged) {
    for (const key of ['role', 'name', 'value', 'state', 'bounds', 'visible', 'disabled', 'focused', 'selected']) {
      const a = args.baseline.elements.find(e => e.refId === args.target);
      const b = args.current.elements.find(e => e.refId === args.target);
      if (JSON.stringify(a ? a[key] : null) !== JSON.stringify(b ? b[key] : null)) changedFields.push(key);
    }
  }
  return {
    schema: LOCAL_OPS_SCHEMA, op: 'section_changed', ok: true,
    target_changed: targetChanged,
    changed_fields: changedFields,
    changed_refs: [...diff.added, ...diff.changed, ...diff.removed].slice(0, 50),
    revision: args.current.context.navigationVersion,
    page_id: args.pageId, target: args.target,
    evidence_ref: `snap:${args.current.context.tabId}:${args.current.context.navigationVersion}:${args.current.hashes[args.target]?.slice(0, 8) || 'absent'}`,
  };
}

function validOwnerCtx(o) {
  if (!isObj(o)) return false;
  if (!(typeof o.origin === 'string' && /^https?:\/\/[^\s]{1,180}$/.test(o.origin))) return false;
  for (const k of ['requestId', 'tabId', 'navigationVersion', 'conversationId', 'pageId']) if (!validId(o[k])) return false;
  return true;
}

function opResponseOwner(args, ctx) {
  const allowed = ['expected', 'observed', 'deadlineMs'];
  const kv = validateKeys(args, allowed); if (!kv.ok) return { ok: false, code: 'invalid_params', errors: kv.errors };
  const errors = [];
  if (!validOwnerCtx(args.expected)) errors.push('invalid_expected');
  if (!validOwnerCtx(args.observed)) errors.push('invalid_observed');
  if (errors.length) return { ok: false, code: 'invalid_params', errors };
  const d = checkDeadline(args, ctx, ctx.now);
  if (!d.ok) return d;
  const keys = ['requestId', 'tabId', 'origin', 'navigationVersion', 'conversationId', 'pageId'];
  const mismatched = keys.filter(k => String(args.expected[k]) !== String(args.observed[k]));
  const match = mismatched.length === 0;
  return {
    schema: LOCAL_OPS_SCHEMA, op: 'response_owner', ok: match, match,
    status: match ? 'owned' : 'mismatched',
    ...(match ? {} : { code: 'response_owner_mismatch' }),
    mismatched_fields: mismatched,
    conversation_id: args.observed.conversationId, request_id: args.observed.requestId, page_id: args.observed.pageId,
    evidence_ref: `owner:${hash(`${args.expected.requestId}|${args.observed.requestId}|${args.expected.conversationId}|${args.observed.conversationId}`)}`,
  };
}

/** Bounded dispatcher: only the three whitelisted read-only operations can run. */
export function invokeLocalOp(name, args = {}, { now = Date.now } = {}) {
  if (typeof name !== 'string' || FORBIDDEN.has(name) || !OP_IDS.has(name)) {
    return { ok: false, code: FORBIDDEN.has(name) ? 'not_read_only' : 'unknown_local_op', allowed_ops: [...OP_IDS] };
  }
  const startedAt = now();
  const ctx = { now, startedAt };
  if (name === 'page_ready') {
    if (!isObj(args)) return { ok: false, code: 'invalid_params', errors: ['args_must_be_object'] };
    // allow snapshot passed separately without echoing it
    const clean = { ...args, snapshot: args.snapshot };
    return opPageReady(clean, ctx);
  }
  if (name === 'section_changed') return opSectionChanged(args, ctx);
  return opResponseOwner(args, ctx);
}
