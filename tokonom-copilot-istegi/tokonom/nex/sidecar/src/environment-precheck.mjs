/**
 * V5 E58 (NEX side) — local environment & permission precheck before any web dispatch.
 *
 * Checks adapter presence/version, supported tools/capabilities, tab ownership, page revision,
 * origin and access/login state. Results carry an environment digest and TTL; a cached pass is
 * invalidated immediately when permission is revoked or the tab/context changes. Missing
 * dependencies are reported, never auto-installed; permission denial is never bypassed; the check
 * itself makes zero provider calls (health checks are local and free).
 */
import crypto from 'node:crypto';
import { canonicalJson } from './file-lock.mjs';

export const ENV_PRECHECK_SCHEMA = 'nex.environmentPrecheck.v1';
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const REV_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const TOOL_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;

function sha(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function iso(ms) { return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null; }

function parseSemver(v) {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverLt(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] < pb[i]; }
  return false;
}
function sortedStrings(v) {
  return Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean))].sort() : [];
}

export function computeEnvironmentDigest(input = {}) {
  const adapter = isObj(input.adapter) ? input.adapter : {};
  const tab = isObj(input.tab) ? input.tab : {};
  const owner = isObj(tab.owner) ? tab.owner : {};
  const access = isObj(input.access) ? input.access : {};
  return sha(canonicalJson({
    device_id: input.device_id ?? input.deviceId ?? null,
    adapter: { id: adapter.id ?? null, version: adapter.version ?? null, installed: adapter.installed !== false, supported: adapter.supported !== false },
    supported_tools: sortedStrings(input.supported_tools ?? input.supportedTools),
    supported_capabilities: sortedStrings(input.supported_capabilities ?? input.supportedCapabilities ?? adapter.capabilities),
    tab: {
      tab_id: tab.tab_id ?? tab.tabId ?? null, origin: tab.origin ?? null,
      owner_tab_id: owner.tab_id ?? owner.tabId ?? null, owner_device_id: owner.device_id ?? owner.deviceId ?? null,
      page_revision: tab.page_revision ?? tab.pageRevision ?? null, navigation_version: tab.navigation_version ?? tab.navigationVersion ?? null,
    },
    access: { state: access.state ?? null, scopes: sortedStrings(access.scopes), login_identity_ref: access.login_identity_ref ?? null },
  }));
}

export function evaluateEnvironmentPrecheck(input = {}, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs ?? input.now_ms)) ? Number(opts.nowMs ?? input.now_ms) : Date.now();
  const maxAgeMs = Math.max(50, Math.min(3600000, Number(opts.maxAgeMs ?? input.max_age_ms) || 30000));
  if (!isObj(input)) return { ok: false, allowed: false, code: 'invalid_params', errors: ['input_must_be_object'], provider_calls: 0, auto_install: false, side_effects: 0 };
  const errors = [];
  const deviceId = input.device_id ?? input.deviceId;
  if (!ID_RE.test(String(deviceId || ''))) errors.push('invalid_device_id');
  const adapter = isObj(input.adapter) ? input.adapter : null;
  const tab = isObj(input.tab) ? input.tab : null;
  const access = isObj(input.access) ? input.access : null;
  const required = isObj(input.required) ? input.required : {};
  if (errors.length) return { ok: false, allowed: false, code: 'invalid_params', errors, provider_calls: 0, auto_install: false, side_effects: 0 };

  const reasons = [];
  const checks = {};
  // Adapter / dependency presence and version (never auto-install).
  if (!adapter || adapter.installed === false || !adapter.id) {
    checks.adapter = { ok: false, code: 'missing_dependency' };
    reasons.push('missing_dependency:adapter');
  } else if (adapter.supported === false) {
    checks.adapter = { ok: false, code: 'adapter_unsupported' };
    reasons.push('adapter_unsupported');
  } else if (typeof adapter.version !== 'string' || !adapter.version.trim()) {
    checks.adapter = { ok: false, code: 'missing_dependency' };
    reasons.push('missing_dependency:adapter_version');
  } else if (required.adapter_version_min) {
    const lt = semverLt(adapter.version, String(required.adapter_version_min));
    if (lt === true) { checks.adapter = { ok: false, code: 'adapter_version_too_old' }; reasons.push('adapter_version_too_old'); }
    else if (lt === null) { checks.adapter = { ok: false, code: 'invalid_adapter_version' }; reasons.push('invalid_adapter_version'); }
    else checks.adapter = { ok: true, version: adapter.version };
  } else checks.adapter = { ok: true, version: adapter.version };

  // Supported tools / capabilities.
  const supportedTools = sortedStrings(input.supported_tools ?? input.supportedTools);
  const requiredTools = sortedStrings(required.tools);
  const missingTools = requiredTools.filter(t => !supportedTools.includes(t) || !TOOL_RE.test(t));
  if (missingTools.length) {
    checks.tools = { ok: false, code: 'unsupported_tool', missing: missingTools.slice(0, 10) };
    reasons.push('unsupported_tool');
  } else checks.tools = { ok: true, required: requiredTools };
  const supportedCaps = sortedStrings(input.supported_capabilities ?? input.supportedCapabilities ?? adapter.capabilities);
  const requiredCaps = sortedStrings(required.capabilities);
  const missingCaps = requiredCaps.filter(c => !supportedCaps.includes(c));
  if (missingCaps.length) reasons.push(`missing_capability:${missingCaps.slice(0, 5).join(',')}`);

  // Access/login/permissions.
  if (!access || access.state !== 'granted') {
    const state = access?.state || 'missing';
    const code = state === 'login_required' ? 'login_required' : (state === 'denied' || state === 'revoked' ? 'permission_denied' : 'access_state_unverified');
    checks.access = { ok: false, code, state };
    reasons.push(code);
  } else {
    const scopes = sortedStrings(access.scopes);
    const requiredScopes = sortedStrings(required.permissions);
    const missingScopes = requiredScopes.filter(s => !scopes.includes(s));
    if (missingScopes.length) {
      checks.access = { ok: false, code: 'permission_scope_missing', missing: missingScopes };
      reasons.push('permission_scope_missing');
    } else checks.access = { ok: true, scopes };
  }

  // Tab ownership and page revision.
  const tabId = tab?.tab_id ?? tab?.tabId;
  const owner = isObj(tab?.owner) ? tab.owner : null;
  const ownerTabId = owner?.tab_id ?? owner?.tabId;
  const ownerDeviceId = owner?.device_id ?? owner?.deviceId;
  if (!tab || !ID_RE.test(String(tabId || '')) || !owner || String(ownerTabId || '') !== String(tabId)) {
    checks.tab_ownership = { ok: false, code: 'tab_not_owned' };
    reasons.push('tab_not_owned');
  } else if (ownerDeviceId && String(ownerDeviceId) !== String(deviceId)) {
    checks.tab_ownership = { ok: false, code: 'tab_owned_by_other_device' };
    reasons.push('tab_owned_by_other_device');
  } else if (input.expected_tab_id !== undefined && String(input.expected_tab_id) !== String(tabId)) {
    checks.tab_ownership = { ok: false, code: 'tab_changed' };
    reasons.push('tab_changed');
  } else checks.tab_ownership = { ok: true, tab_id: String(tabId) };

  const pageRevision = tab?.page_revision ?? tab?.pageRevision;
  if (!tab || !REV_RE.test(String(pageRevision || ''))) {
    checks.page_revision = { ok: false, code: 'page_revision_missing' };
    reasons.push('page_revision_missing');
  } else if (input.expected_page_revision !== undefined && String(input.expected_page_revision) !== String(pageRevision)) {
    checks.page_revision = { ok: false, code: 'page_revision_changed' };
    reasons.push('page_revision_changed');
  } else if (tab.navigation_version !== undefined && tab.page_revision !== undefined && input.expected_navigation_version !== undefined && String(tab.navigation_version) !== String(input.expected_navigation_version)) {
    checks.page_revision = { ok: false, code: 'page_revision_changed' };
    reasons.push('page_revision_changed');
  } else checks.page_revision = { ok: true, revision: String(pageRevision) };

  const allowedOrigins = Array.isArray(required.allowed_origins) ? required.allowed_origins : null;
  if (allowedOrigins && !allowedOrigins.includes(String(tab?.origin || ''))) reasons.push('origin_not_allowed');

  // TTL validity: caller-provided cached timestamps expire; environment changes invalidate.
  const checkedAtMs = Number.isFinite(Number(input.checked_at_ms)) ? Number(input.checked_at_ms) : nowMs;
  const validUntilMs = checkedAtMs + maxAgeMs;
  let ttlOk = true;
  if (input.cached_at_ms !== undefined) {
    const cachedAge = nowMs - Number(input.cached_at_ms);
    if (!Number.isFinite(cachedAge) || cachedAge > maxAgeMs) { ttlOk = false; reasons.push('precheck_stale_recheck_required'); }
  }
  if (nowMs > validUntilMs && input.cached_at_ms !== undefined) { ttlOk = false; if (!reasons.includes('precheck_stale_recheck_required')) reasons.push('precheck_stale_recheck_required'); }
  checks.ttl = { ok: ttlOk, checked_at_ms: checkedAtMs, valid_until_ms: validUntilMs, max_age_ms: maxAgeMs };

  const environmentDigest = computeEnvironmentDigest(input);
  const hasPrefix = p => reasons.some(r => r === p || String(r).startsWith(`${p}:`));
  const allowed = reasons.length === 0;
  const primaryCode = allowed ? 'precheck_passed'
    : (hasPrefix('missing_dependency') ? 'missing_dependency'
      : (reasons.includes('adapter_unsupported') || reasons.includes('adapter_version_too_old') ? reasons.find(r => r.startsWith('adapter_')) 
        : (reasons.includes('unsupported_tool') ? 'unsupported_tool'
          : (reasons.includes('permission_denied') || reasons.includes('permission_scope_missing') ? 'permission_denied'
            : (reasons.includes('login_required') ? 'login_required'
              : (reasons.includes('tab_not_owned') || reasons.includes('tab_owned_by_other_device') ? 'tab_not_owned'
                : (reasons.includes('tab_changed') ? 'tab_changed'
                  : (reasons.includes('page_revision_changed') ? 'page_revision_changed'
                    : (reasons.includes('page_revision_missing') ? 'page_revision_missing'
                      : (reasons.includes('precheck_stale_recheck_required') ? 'precheck_stale_recheck_required' : reasons[0] || 'precheck_failed'))))))))));
  return {
    schema: ENV_PRECHECK_SCHEMA,
    ok: true,
    allowed,
    code: primaryCode,
    reasons: [...new Set(reasons)],
    checks,
    environment_digest: environmentDigest,
    checked_at_ms: checkedAtMs,
    checked_at: iso(checkedAtMs),
    valid_until_ms: validUntilMs,
    valid_until: iso(validUntilMs),
    provider_calls: 0,
    auto_install: false,
    side_effects: 0,
    bypassed: false,
  };
}

/** Cache of pass results bound to environment digest + TTL; revocation/tab change invalidates. */
export class EnvironmentPrecheckCache {
  constructor({ now = Date.now, maxAgeMs = 30000 } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.maxAgeMs = Math.max(50, Math.min(3600000, Number(maxAgeMs) || 30000));
    this.entries = new Map();
    this.invalidations = 0;
  }

  _key(input) {
    const required = isObj(input.required) ? input.required : {};
    return sha(canonicalJson({
      device_id: input.device_id ?? input.deviceId ?? null,
      required: {
        tools: sortedStrings(required.tools), capabilities: sortedStrings(required.capabilities),
        permissions: sortedStrings(required.permissions), adapter_version_min: required.adapter_version_min ?? null,
        allowed_origins: Array.isArray(required.allowed_origins) ? [...required.allowed_origins].sort() : null,
      },
    }));
  }

  check(input = {}) {
    const nowMs = this._now();
    const key = this._key(input);
    const prior = this.entries.get(key) || null;
    const fresh = evaluateEnvironmentPrecheck(input, { nowMs, maxAgeMs: this.maxAgeMs });
    if (!fresh.ok || !fresh.allowed) {
      let invalidated = false;
      if (prior) {
        this.entries.delete(key);
        this.invalidations += 1;
        invalidated = true;
      }
      return { ...fresh, cached: false, cache_invalidated: invalidated, prior_environment_digest: prior?.environment_digest ?? null, refreshed: true };
    }
    const same = prior && prior.environment_digest === fresh.environment_digest && nowMs <= prior.valid_until_ms;
    if (same) {
      return { ...fresh, cached: true, cache_hit: true, cache_invalidated: false, valid_until_ms: prior.valid_until_ms, valid_until: iso(prior.valid_until_ms), refreshed: false };
    }
    const changed = prior && prior.environment_digest !== fresh.environment_digest;
    if (changed) this.invalidations += 1;
    this.entries.set(key, { environment_digest: fresh.environment_digest, valid_until_ms: fresh.valid_until_ms, checked_at_ms: fresh.checked_at_ms });
    return { ...fresh, cached: false, cache_hit: false, cache_invalidated: changed, prior_environment_digest: prior?.environment_digest ?? null, refreshed: true };
  }

  status() {
    return { schema: ENV_PRECHECK_SCHEMA, entries: this.entries.size, invalidations: this.invalidations, max_age_ms: this.maxAgeMs, auto_install: false, provider_calls: 0 };
  }
}
