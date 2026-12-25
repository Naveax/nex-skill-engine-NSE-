/**
 * TV7-N-1225 — Etchplan redaction / normalizer / registry / replay adaptation + local read-plan
 * exchange for NEX. Portions adapted from Egoist-Machines/etchplan (Apache-2.0; see LICENSE/NOTICE
 * in THIRD_PARTY_LICENSES) and from starter/bridge.mjs/codegraph-ranges.mjs (MIT).
 *
 * Safety properties:
 * - observed raw operations are never auto-executed;
 * - only allowlisted read-only ops with same project/scope/version/identity/permission/revision
 *   can execute; every use revalidates local identity/ACL/TTL;
 * - clipboard/message/DOM content is never recorded;
 * - transfer packets carry only schema/version/op types/opaque refs/TTL/anonymous counters;
 *   remote identity/approval grants no authority; local binding + local approval + conflict check
 *   + rollback are required;
 * - replay reports recorded baseline vs assumed estimates; missing costs stay null/UNKNOWN.
 */
import crypto from 'node:crypto';
import { dedupeRange } from './v7-plan-ranges.mjs';

export const V7_PLAN_SCHEMA = 'nex.v7.readPlan.v1';
export const V7_TRANSFER_SCHEMA = 'nex.v7.planTransfer.v1';
export const V7_READ_OPS = Object.freeze(['symbol', 'definition', 'callers', 'tests', 'inspect', 'readRange']);
export const V7_FORBIDDEN_RAW_KEYS = Object.freeze(['clipboard', 'clipboardText', 'clipboard_text', 'dom', 'domText', 'dom_text', 'message', 'messages', 'prompt', 'content', 'text', 'html', 'body', 'url', 'command', 'cmd', 'fileContent', 'sourceCode', 'reply', 'conversation']);
const SECRET_KEYS = new Set(['api_key', 'apikey', 'token', 'authorization', 'password', 'secret', 'cookie', 'set-cookie', 'auth', 'credential', 'credentials']);
const PII_KEYS = new Set(['email', 'phone', 'customer_name', 'address']);
const ID_RE = /^[A-Za-z0-9_.:{}\/-]{1,140}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:@{}\/-]{1,140}$/;
const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /\+?\d[\d ()-]{7,}\d/g;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function sha256(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function stableId(prefix, value) { return `${prefix}_${sha256(JSON.stringify(value)).slice(0, 24)}`; }
function iso(ms) { return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null; }
function validId(v) { return typeof v === 'string' && ID_RE.test(v); }
function flatMap(value, depth = 0, keyHint = '') {
  if (depth > 8) return { omitted: 'max_depth' };
  if (Array.isArray(value)) return value.slice(0, 100).map(v => flatMap(v, depth + 1));
  if (isObj(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 100)) out[String(k).slice(0, 80)] = flatMap(v, depth + 1, String(k));
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 2000);
  return value;
}

// ---- Etchplan redaction.py adaptation -------------------------------------
export function redactValue(value, depth = 0) {
  if (depth > 8) return '[OMITTED_DEPTH]';
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactValue(v, depth + 1));
  if (isObj(value)) {
    const out = {};
    for (const [key, nested] of Object.entries(value).slice(0, 100)) out[key] = redactField(key, nested, depth + 1);
    return out;
  }
  if (typeof value === 'string') {
    let s = value.slice(0, 2000);
    s = s.replace(URL_RE, '[REDACTED_URL]');
    s = s.replace(EMAIL_RE, '[REDACTED_EMAIL]');
    s = s.replace(PHONE_RE, '[REDACTED_PHONE]');
    return s;
  }
  return value;
}
export function redactField(key, value, depth = 0) {
  const lowered = String(key).toLowerCase();
  if (SECRET_KEYS.has(lowered)) return '[REDACTED_SECRET]';
  if (PII_KEYS.has(lowered)) return '[REDACTED_PII]';
  return redactValue(value, depth);
}
export function redactPayload(payload) {
  if (!isObj(payload)) return redactValue(payload);
  const out = {};
  for (const [key, value] of Object.entries(payload).slice(0, 100)) out[key] = redactField(key, value, 1);
  return out;
}
/** Drop raw conversation/clipboard/DOM/message fields entirely (never stored). */
export function dropRawContent(value, depth = 0, omitted = []) {
  if (depth > 8) return '[OMITTED_DEPTH]';
  if (Array.isArray(value)) return value.slice(0, 100).map(v => dropRawContent(v, depth + 1, omitted));
  if (isObj(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 100)) {
      if (V7_FORBIDDEN_RAW_KEYS.includes(k) || V7_FORBIDDEN_RAW_KEYS.includes(k.toLowerCase())) { omitted.push(k.slice(0, 40)); continue; }
      out[k] = dropRawContent(v, depth + 1, omitted);
    }
    if (omitted.length) out.__omitted_fields = [...new Set(omitted)].slice(0, 20);
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 2000);
  return value;
}

// ---- Etchplan slotter.py adaptation --------------------------------------
const SLOT_PATTERNS = [
  ['customer_id', /\bcust_[A-Za-z0-9_-]+\b/g],
  ['order_id', /\bord_[A-Za-z0-9_-]+\b/g],
  ['refund_id', /\brf_[A-Za-z0-9_-]+\b/g],
  ['task_id', /\b(?:task|wa|app|tau)_[A-Za-z0-9_-]+\b/g],
  ['uuid', /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g],
  ['ip_address', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g],
];
export class V7Slotter {
  constructor() { this.slotValues = new Map(); }
  _slotString(s) {
    let out = s;
    for (const [slotName, pattern] of SLOT_PATTERNS) {
      out = out.replace(pattern, concrete => {
        if (!this.slotValues.has(concrete)) this.slotValues.set(concrete, `{{${slotName}_${this.slotValues.size + 1}}}`);
        return this.slotValues.get(concrete);
      });
    }
    return out;
  }
  _slotValue(value, depth = 0) {
    if (depth > 8) return '[OMITTED_DEPTH]';
    if (Array.isArray(value)) return value.slice(0, 100).map(v => this._slotValue(v, depth + 1));
    if (isObj(value)) {
      const out = {};
      for (const [k, v] of Object.entries(value).slice(0, 100)) out[k] = this._slotValue(v, depth + 1);
      return out;
    }
    return typeof value === 'string' ? this._slotString(value.slice(0, 2000)) : value;
  }
  slotPayload(payload) {
    const before = new Map(this.slotValues);
    const slotted = this._slotValue(payload);
    const observed = {};
    for (const [value, slot] of this.slotValues) if (before.get(value) !== slot) observed[value] = slot;
    return { slotted, observed };
  }
  mappingCount() { return this.slotValues.size; }
}

// ---- Etchplan normalizer.py adaptation -----------------------------------
export function parseTime(value, fallbackMs = Date.now()) {
  if (value === null || value === undefined) return { ok: true, ms: fallbackMs, iso: iso(fallbackMs) };
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? { ok: true, ms, iso: iso(ms) } : { ok: false, ms: fallbackMs, iso: iso(fallbackMs) };
}
export function normalizeEvent(raw = {}, { traceId = null, index = 0, slotter = null, nowMs = Date.now() } = {}) {
  if (!isObj(raw)) return { ok: false, code: 'invalid_event' };
  const t = parseTime(raw.timestamp, nowMs);
  const eventId = validId(raw.event_id) ? raw.event_id : stableId('ev', { traceId, index, kind: raw.kind || 'event', name: raw.name || '' });
  const omitted = [];
  // Raw content fields are dropped before any redaction/slotting; only opaque structure remains.
  const cleanInput = dropRawContent(isObj(raw.input) ? raw.input : {}, 0, omitted);
  const cleanOutput = dropRawContent(isObj(raw.output) ? raw.output : {}, 0, omitted);
  const redacted = { input: redactPayload(cleanInput), output: redactPayload(cleanOutput) };
  const slotterInst = slotter instanceof V7Slotter ? slotter : new V7Slotter();
  const slottedIn = slotterInst.slotPayload(redacted.input);
  const slottedOut = slotterInst.slotPayload(redacted.output);
  const toolRaw = isObj(raw.tool) ? raw.tool : null;
  const tool = toolRaw ? {
    name: validId(toolRaw.name) ? toolRaw.name : 'unknown',
    version: typeof toolRaw.version === 'string' ? toolRaw.version.slice(0, 30) : 'local',
    mutability: toolRaw.mutability === 'read_only' ? 'read_only' : (toolRaw.mutability === 'external_side_effect' ? 'external_side_effect' : 'read_only'),
    read_only: toolRaw.mutability === undefined ? true : toolRaw.mutability === 'read_only',
  } : null;
  const cost = isObj(raw.cost) ? Object.fromEntries(['usd', 'latency_ms', 'input_tokens', 'output_tokens', 'tool_calls', 'llm_calls'].filter(k => Number.isFinite(raw.cost[k])).map(k => [k, raw.cost[k]])) : {};
  const norm = {
    schema: 'nex.v7.normalizedEvent.v1', event_id: eventId, trace_id: typeof traceId === 'string' ? traceId.slice(0, 80) : stableId('tr', { index }),
    event_index: Number.isSafeInteger(raw.event_index) ? raw.event_index : index, timestamp: t.iso,
    kind: typeof raw.kind === 'string' && /^[a-z0-9_]{1,40}$/.test(raw.kind) ? raw.kind : 'event',
    actor: typeof raw.actor === 'string' ? raw.actor.slice(0, 40) : 'agent',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 80) : 'event',
    status: raw.status === 'failure' || raw.ok === false ? 'failure' : 'success',
    input: slottedIn.slotted, output: slottedOut.slotted, input_schema_hash: sha256(JSON.stringify(slottedIn.slotted)), output_schema_hash: sha256(JSON.stringify(slottedOut.slotted)),
    tool, cost: Object.keys(cost).length ? cost : { usd: null, latency_ms: null, note: 'UNKNOWN_IF_NOT_RECORDED' },
    omitted_fields: [...new Set(omitted)].slice(0, 20), no_raw_content_stored: true,
  };
  norm.event_digest = sha256(JSON.stringify(norm));
  return { ok: true, event: norm, slots_observed: Object.keys(slottedIn.observed).length + Object.keys(slottedOut.observed).length };
}

// ---- Etchplan registry.py adaptation -------------------------------------
export class PolicyViolation extends Error { constructor(message) { super(message); this.name = 'PolicyViolation'; this.code = 'POLICY_VIOLATION'; } }
export class UnknownBindingError extends Error { constructor(message) { super(message); this.name = 'UnknownBindingError'; this.code = 'UNKNOWN_BINDING'; } }
export class V7PlanRegistry {
  constructor() { this.tools = new Map(); this.functions = new Map(); this.templates = new Map(); this.policies = new Map(); this.calls = []; }
  registerTool(name, handler, { readOnly = false } = {}) {
    if (!validId(name) || typeof handler !== 'function') return { ok: false, code: 'invalid_tool_registration' };
    this.tools.set(name, { handler, readOnly: readOnly === true });
    return { ok: true, name, read_only: readOnly === true };
  }
  registerFunction(name, handler) {
    if (!validId(name) || typeof handler !== 'function') return { ok: false, code: 'invalid_function_registration' };
    this.functions.set(name, handler); return { ok: true, name };
  }
  registerTemplate(name, handler) {
    if (!validId(name) || typeof handler !== 'function') return { ok: false, code: 'invalid_template_registration' };
    this.templates.set(name, handler); return { ok: true, name };
  }
  registerPolicy(name, handler) {
    if (!validId(name) || typeof handler !== 'function') return { ok: false, code: 'invalid_policy_registration' };
    this.policies.set(name, handler); return { ok: true, name };
  }
  callReadOnlyTool(name, args) {
    const entry = this.tools.get(name);
    if (!entry) throw new UnknownBindingError(`no read-only tool registered for ${name}`);
    if (!entry.readOnly) throw new PolicyViolation(`tool ${name} is not read-only`);
    this.calls.push({ name, at_ms: Date.now(), read_only: true });
    return entry.handler(args);
  }
  callFunction(name, args) {
    const fn = this.functions.get(name);
    if (!fn) throw new UnknownBindingError(`no function registered for ${name}`);
    this.calls.push({ name, at_ms: Date.now(), read_only: true });
    return fn(args);
  }
  renderTemplate(name, args) {
    const fn = this.templates.get(name);
    if (!fn) throw new UnknownBindingError(`no template registered for ${name}`);
    return fn(args);
  }
  checkPolicy(name, payload) {
    const fn = this.policies.get(name);
    if (!fn) throw new UnknownBindingError(`no policy registered for ${name}`);
    fn(payload);
  }
}

// ---- local read-plan exchange --------------------------------------------
function scanForbiddenRaw(obj, hits = [], path = '') {
  if (Array.isArray(obj)) { obj.slice(0, 100).forEach((v, i) => scanForbiddenRaw(v, hits, `${path}[${i}]`)); return hits; }
  if (isObj(obj)) {
    for (const [k, v] of Object.entries(obj).slice(0, 100)) {
      if (V7_FORBIDDEN_RAW_KEYS.includes(k) || V7_FORBIDDEN_RAW_KEYS.includes(String(k).toLowerCase())) hits.push(`${path}.${k}`.slice(0, 120));
      scanForbiddenRaw(v, hits, `${path}.${k}`);
    }
  }
  return hits;
}
function cleanOpArgs(args) {
  if (!isObj(args)) return null;
  const out = {};
  for (const [k, v] of Object.entries(args).slice(0, 30)) {
    if (V7_FORBIDDEN_RAW_KEYS.includes(k) || V7_FORBIDDEN_RAW_KEYS.includes(String(k).toLowerCase())) return null;
    if (typeof v === 'string') {
      if (!SAFE_TOKEN_RE.test(v.slice(0, 140))) return null;
      out[k] = v.slice(0, 140);
    } else if (Number.isSafeInteger(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
    else return null;
  }
  return out;
}
export function validateReadPlanStatic(plan, { nowMs = Date.now(), maxTtlMs = 3600000 } = {}) {
  if (!isObj(plan)) return { ok: false, code: 'plan_not_object' };
  if (plan.schema !== V7_PLAN_SCHEMA || Number(plan.version) !== 7) return { ok: false, code: 'unsupported_plan_version' };
  if (plan.read_only !== true) return { ok: false, code: 'plan_must_be_read_only' };
  if (!validId(plan.plan_id) || !validId(plan.plan_version_id)) return { ok: false, code: 'invalid_plan_id' };
  if (!validId(plan.project) || !validId(plan.scope) || !validId(plan.source_version)) return { ok: false, code: 'invalid_scope' };
  if (!Array.isArray(plan.ops) || plan.ops.length < 1 || plan.ops.length > 20) return { ok: false, code: 'invalid_ops_count' };
  const ops = [];
  for (const raw of plan.ops) {
    if (!isObj(raw) || !validId(raw.id) || !V7_READ_OPS.includes(raw.op)) return { ok: false, code: 'op_not_allowlisted_read_only' };
    const args = cleanOpArgs(raw.args);
    if (!args) return { ok: false, code: 'op_args_reject_raw_or_invalid' };
    // readRange is validated through the dedicated starter bridge only.
    ops.push({ id: raw.id, op: raw.op, args });
  }
  const ttlMs = Number(plan.ttl_ms);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > maxTtlMs) return { ok: false, code: 'invalid_ttl' };
  const createdAtMs = Number.isFinite(Number(plan.created_at_ms)) ? Number(plan.created_at_ms) : nowMs;
  const expiresAtMs = Number.isFinite(Number(plan.expires_at_ms)) ? Number(plan.expires_at_ms) : createdAtMs + ttlMs;
  if (expiresAtMs <= createdAtMs || expiresAtMs - createdAtMs > maxTtlMs) return { ok: false, code: 'invalid_expiry_window' };
  if (expiresAtMs <= nowMs) return { ok: false, code: 'plan_expired' };
  const rawHits = scanForbiddenRaw(plan);
  if (rawHits.length) return { ok: false, code: 'raw_content_forbidden', hits: rawHits.slice(0, 5) };
  return { ok: true, plan: { ...plan, ops, ttl_ms: ttlMs, created_at_ms: createdAtMs, expires_at_ms: expiresAtMs, read_only: true }, expires_at_ms: expiresAtMs };
}

/** starter/bridge.mjs planRead: reuse only if same identity/scope/revision/digest and restorable. */
export function planRead(now = {}, held = {}, range = {}) {
  const valid = r => !!r && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 1 && r.end >= r.start && r.end < Number.MAX_SAFE_INTEGER;
  if (!valid(range)) throw new RangeError('invalid lines');
  const fields = ['project', 'session', 'generation', 'scope', 'revision', 'file', 'digest'];
  const full = { emit: [range], covered: [] };
  if (!(now?.pinned === false || now?.allowReuse === true) || held?.retained !== true || held?.recoverable !== true) return full;
  if (!fields.every(k => typeof now[k] === 'string' && now[k].trim() && now[k] === held[k])) return full;
  if (!Array.isArray(held.lines) || held.lines.length > 256 || !held.lines.every(valid)) return full;
  return dedupeRange(range, held.lines);
}

export class V7PlanExchange {
  constructor({ now = Date.now, maxPlans = 100, maxTtlMs = 3600000 } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.maxPlans = Math.max(1, Math.min(1000, Number(maxPlans) || 100));
    this.maxTtlMs = Math.max(1000, Math.min(86400000, Number(maxTtlMs) || 3600000));
    this.plans = new Map();
    this.packets = new Map();
  }
  createPlan({ planId = null, project, scope, sourceVersion = '1', ops, ttlMs = 60000, session = null, generation = null, revision = null } = {}) {
    const now = this._now();
    const base = {
      schema: V7_PLAN_SCHEMA, version: 7, read_only: true,
      plan_id: validId(planId) ? planId : stableId('plan', { project, scope, sourceVersion, ops, at: now }),
      plan_version_id: stableId('planver', { project, scope, sourceVersion, ops }),
      project, scope, source_version: sourceVersion, ops, ttl_ms: ttlMs, created_at_ms: now, expires_at_ms: now + Number(ttlMs),
      ...(session ? { session } : {}), ...(generation !== null ? { generation } : {}), ...(revision !== null ? { revision } : {}),
    };
    const v = validateReadPlanStatic(base, { nowMs: now, maxTtlMs: this.maxTtlMs });
    if (!v.ok) return v;
    return { ok: true, plan: v.plan };
  }
  /** Execute only a locally validated, locally approved read-only plan after revalidating identity. */
  execute(plan, { context = {}, registry = null, localApproval = null, params = {} } = {}) {
    const now = this._now();
    const v = validateReadPlanStatic(plan, { nowMs: now, maxTtlMs: this.maxTtlMs });
    if (!v.ok) return { ok: false, code: v.code, executed: false };
    if (!isObj(context)) return { ok: false, code: 'missing_local_context', executed: false };
    if (context.identityVerified !== true) return { ok: false, code: 'identity_unverified', executed: false };
    if (context.permissionOk !== true || context.permissionRevoked === true) return { ok: false, code: 'permission_denied_or_stale', executed: false };
    if (context.revisionOk !== true || (context.revision !== undefined && plan.revision !== undefined && context.revision !== plan.revision)) return { ok: false, code: 'stale_revision', executed: false };
    if (context.project !== plan.project || context.scope !== plan.scope) return { ok: false, code: 'project_or_scope_mismatch', executed: false };
    if (context.sourceVersion !== plan.source_version) return { ok: false, code: 'version_mismatch', executed: false };
    if (context.session !== undefined && plan.session && context.session !== plan.session) return { ok: false, code: 'wrong_session', executed: false };
    if (context.generation !== undefined && plan.generation !== undefined && Number(context.generation) !== Number(plan.generation)) return { ok: false, code: 'wrong_generation', executed: false };
    if (!isObj(localApproval) || localApproval.approved !== true || !validId(localApproval.by)) return { ok: false, code: 'local_approval_required', executed: false };
    if (!(registry instanceof V7PlanRegistry)) return { ok: false, code: 'registry_required', executed: false };
    if (plan.plan_id && this.plans.has(plan.plan_id) && this.plans.get(plan.plan_id).rolled_back === true) return { ok: false, code: 'plan_rolled_back', executed: false };
    // Re-resolve opaque args locally if a transfer plan refers to opaque params.
    const executed = [];
    const outputDigests = [];
    const rangePlans = [];
    for (const op of v.plan.ops) {
      if (op.op === 'readRange') {
        try {
          const r = planRead(context.nowPlan || {}, context.held || {}, op.args);
          rangePlans.push({ id: op.id, ...r });
          outputDigests.push(sha256(JSON.stringify(r)));
        } catch { return { ok: false, code: 'invalid_range', executed: false, op: op.id }; }
        executed.push(op.id);
        continue;
      }
      const args = { ...op.args };
      for (const [k, val] of Object.entries(args)) {
        if (typeof val === 'string' && val.startsWith('{{ref_')) {
          const bound = params && typeof params[val] === 'string' && SAFE_TOKEN_RE.test(params[val]) ? params[val] : null;
          if (!bound) return { ok: false, code: 'local_binding_required', executed: false, op: op.id, ref: val.slice(0, 20) };
          args[k] = bound;
        }
      }
      let result;
      try { result = registry.callFunction(op.op, args); }
      catch (e) {
        return { ok: false, code: e?.code === 'UNKNOWN_BINDING' ? 'unknown_binding' : 'read_op_failed', executed: false, op: op.id, completed: executed, forbidden_reason: e?.code || 'error' };
      }
      if (isObj(result) && result.ok === false) return { ok: false, code: 'read_op_failed', executed: false, op: op.id, completed: executed };
      executed.push(op.id);
      outputDigests.push(sha256(JSON.stringify(result === undefined ? null : result)));
    }
    this.plans.set(v.plan.plan_id, { ...v.plan, local_approved: true, local_approval: { by: localApproval.by, at_ms: now }, rolled_back: false });
    return { ok: true, executed: true, plan_id: v.plan.plan_id, executed_ops: executed, range_plans: rangePlans, output_digests: outputDigests, local_approval_verified: true, revalidated_at_ms: now, unknown_content_returned: false };
  }

  /** Export anonymous transfer packet (no raw values/identities). */
  exportPacket(plan, { ttlMs = null, packetId = null } = {}) {
    const now = this._now();
    const v = validateReadPlanStatic(plan, { nowMs: now, maxTtlMs: this.maxTtlMs });
    if (!v.ok) return { ok: false, code: v.code };
    const ttl = ttlMs === null ? Math.min(v.plan.ttl_ms, this.maxTtlMs) : Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > this.maxTtlMs) return { ok: false, code: 'invalid_ttl' };
    const ops = v.plan.ops.map((op, i) => ({ id_hash: sha256(op.id).slice(0, 24), op: op.op, ref_token: `{{ref_${i + 1}}}`, args_digest: sha256(JSON.stringify(op.args)).slice(0, 32) }));
    const packet = {
      schema: V7_TRANSFER_SCHEMA, version: 7, run: 'TV7-1225', packet_id: validId(packetId) ? packetId : stableId('pkt', { plan: v.plan.plan_id, at: now }),
      plan_id_hash: sha256(v.plan.plan_id).slice(0, 32), plan_version_hash: sha256(v.plan.plan_version_id).slice(0, 32),
      project_ref: sha256(v.plan.project).slice(0, 32), scope_ref: sha256(v.plan.scope).slice(0, 32), source_version: v.plan.source_version,
      op_count: ops.length, ops, ttl_ms: ttl, created_at_ms: now, expires_at_ms: now + ttl, anonymous_counters_only: true, no_raw_content: true,
      remote_approval_grants_authority: false,
    };
    packet.packet_digest = sha256(JSON.stringify(packet));
    return { ok: true, packet };
  }

  /** Import only with same local project/scope/version + local approval + bindings; checks conflict. */
  importPacket(packet, { localContext = {}, localApproval = null, localBindings = null } = {}) {
    const now = this._now();
    if (!isObj(packet) || packet.schema !== V7_TRANSFER_SCHEMA || Number(packet.version) !== 7) return { ok: false, code: 'unsupported_packet_contract' };
    const rawHits = scanForbiddenRaw(packet);
    if (rawHits.length) return { ok: false, code: 'packet_has_raw_content', hits: rawHits.slice(0, 5) };
    const ttl = Number(packet.ttl_ms);
    const createdAt = Number(packet.created_at_ms), expiresAt = Number(packet.expires_at_ms);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > this.maxTtlMs || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return { ok: false, code: 'invalid_packet_ttl' };
    if (createdAt > now + 300000) return { ok: false, code: 'packet_created_in_future' };
    if (expiresAt <= now) return { ok: false, code: 'packet_expired' };
    if (!Array.isArray(packet.ops) || packet.ops.length < 1 || packet.ops.length > 20) return { ok: false, code: 'invalid_packet_ops' };
    if (!packet.ops.every(o => isObj(o) && V7_READ_OPS.includes(o.op) && validId(o.id_hash) && typeof o.ref_token === 'string' && /^\{\{ref_[0-9]+\}\}$/.test(o.ref_token))) return { ok: false, code: 'packet_op_not_allowlisted' };
    if (!isObj(localContext) || !validId(localContext.project) || !validId(localContext.scope) || !validId(localContext.sourceVersion)) return { ok: false, code: 'local_context_required' };
    if (sha256(localContext.project).slice(0, 32) !== packet.project_ref) return { ok: false, code: 'project_scope_mismatch' };
    if (sha256(localContext.scope).slice(0, 32) !== packet.scope_ref) return { ok: false, code: 'project_scope_mismatch' };
    if (localContext.sourceVersion !== packet.source_version) return { ok: false, code: 'version_mismatch' };
    if (!isObj(localApproval) || localApproval.approved !== true || !validId(localApproval.by)) return { ok: false, code: 'local_approval_required' };
    if (!isObj(localBindings)) return { ok: false, code: 'local_binding_required' };
    const ops = [];
    for (const op of packet.ops) {
      const bound = localBindings[op.ref_token];
      if (!isObj(bound) || !cleanOpArgs(bound)) return { ok: false, code: 'local_binding_required', ref: op.ref_token };
      ops.push({ id: op.id_hash, op: op.op, args: cleanOpArgs(bound) });
    }
    const plan = {
      schema: V7_PLAN_SCHEMA, version: 7, read_only: true,
      plan_id: stableId('plan', { p: packet.plan_id_hash, project: localContext.project }), plan_version_id: stableId('planver', { v: packet.plan_version_hash, project: localContext.project }),
      project: localContext.project, scope: localContext.scope, source_version: localContext.sourceVersion,
      ops, ttl_ms: Math.min(ttl, Math.max(1, expiresAt - now)), created_at_ms: now, expires_at_ms: expiresAt,
      imported: true, requires_local_approval: true, packet_digest: packet.packet_digest,
    };
    const v = validateReadPlanStatic(plan, { nowMs: now, maxTtlMs: this.maxTtlMs });
    if (!v.ok) return { ok: false, code: v.code };
    for (const [pid, existing] of this.packets) {
      if (existing.packet_id === packet.packet_id || existing.packet.packet_id === packet.packet_id) {
        if (existing.packet_digest === packet.packet_digest) return { ok: true, duplicate: true, plan_id: existing.plan_id, requires_revalidation: true };
        return { ok: false, code: 'plan_conflict' };
      }
    }
    for (const [pid, existing] of this.plans) {
      if (pid === v.plan.plan_id && existing.packet_digest && existing.packet_digest !== packet.packet_digest) return { ok: false, code: 'plan_conflict' };
    }
    if (this.plans.size >= this.maxPlans) return { ok: false, code: 'plan_limit_reached' };
    this.plans.set(v.plan.plan_id, { ...v.plan, imported: true, local_approved: true, local_approval: { by: localApproval.by, at_ms: now }, local_bindings_provided: true, rolled_back: false });
    this.packets.set(v.plan.plan_id, { packet_id: packet.packet_id, packet_digest: packet.packet_digest, plan_id: v.plan.plan_id, packet });
    return { ok: true, plan: v.plan, plan_id: v.plan.plan_id, requires_revalidation: true, imported_identity_grants_no_authority: true, conflict: false, duplicate: false };
  }

  rollback(planId) {
    const p = this.plans.get(planId);
    if (!p) return { ok: false, code: 'plan_not_found' };
    if (p.rolled_back) return { ok: true, rolled_back: true, already: true, plan_id: planId };
    p.rolled_back = true; p.rolled_back_at_ms = this._now();
    return { ok: true, rolled_back: true, plan_id: planId, future_execute: 'rejected' };
  }
  getPlan(planId) { const p = this.plans.get(planId); return p ? { ...p } : null; }

  /** Etchplan replay.py adaptation: recorded baseline vs plan static validation, no live execution. */
  replay(plan, { observations = [], nowMs = null } = {}) {
    const now = nowMs === null ? this._now() : Number(nowMs);
    const v = validateReadPlanStatic(plan, { nowMs: now, maxTtlMs: this.maxTtlMs });
    const errors = v.ok ? [] : [v.code];
    const obs = Array.isArray(observations) ? observations.filter(isObj).slice(0, 1000) : [];
    const successObs = obs.filter(o => o.ok === true);
    const toolCalls = obs.reduce((s, o) => s + (Number.isFinite(o.toolCalls) ? o.toolCalls : 0), 0);
    const llmCalls = obs.reduce((s, o) => s + (Number.isFinite(o.llmCalls) ? o.llmCalls : 0), 0);
    const knownCosts = obs.map(o => o.costUsd).filter(Number.isFinite);
    const costUsd = knownCosts.length === obs.length && obs.length > 0 ? knownCosts.reduce((s, x) => s + x, 0) : null;
    const baselineSuccessRate = obs.length ? Number((successObs.length / obs.length).toFixed(4)) : null;
    const compiledToolCalls = v.ok ? v.plan.ops.length : null;
    const costDelta = costUsd !== null && v.ok ? null : null; // compressed-side real cost not measured here
    return {
      ok: errors.length === 0, status: errors.length === 0 ? 'VALIDATED_STATIC' : 'INVALID', static_errors: errors,
      measurement_mode: obs.length ? 'recorded_local_readonly_baseline_no_live_execution' : 'estimated_static_no_traces',
      traces_evaluated: obs.length,
      baseline: { success_rate: baselineSuccessRate, tool_calls: toolCalls, llm_calls: llmCalls, cost_usd: costUsd === null ? null : Number(costUsd.toFixed(6)), cost_provenance: costUsd === null ? 'UNKNOWN' : 'recorded_local' },
      compiled_plan: { op_count: compiledToolCalls, success_delta: null, cost_delta: costDelta, note: 'read-only plan ops are counted statically; no live execution replay or savings ratio is claimed' },
      savings_ratio: null, real_cost_usd: costUsd === null ? 'UNKNOWN' : undefined,
      unknown_costs_stay_null: costUsd === null, safety_violations: errors, duplicate_writes: 0,
      live_execution: false, paid_judge_calls: 0,
    };
  }
}

export default V7PlanExchange;
