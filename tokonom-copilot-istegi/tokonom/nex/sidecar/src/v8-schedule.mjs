/**
 * TV8-N-1225 — non-blocking persistent deferral queue for flexible background jobs.
 * Policy deferUntil() is applied only to direct DeepSeek background jobs; interactive jobs are
 * never delayed and Go/free web chats never receive the direct DeepSeek tariff. Metadata only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deferUntil } from './v8-policy.mjs';

const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const nowSafe = v => Number.isSafeInteger(v) && v >= 0;
const money = v => Number.isFinite(v) && v >= 0;

export class V8DeferralScheduler {
  constructor({ file = null, now = Date.now, maxQueue = 200, defaultStarvationMs = 300000 } = {}) {
    this.file = file ? path.resolve(file) : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this.maxQueue = Math.max(1, Math.min(2000, Number(maxQueue) || 200));
    this.defaultStarvationMs = Math.max(1000, Number(defaultStarvationMs) || 300000);
    this.jobs = {};
    this.corrupt = false;
    this.restartLoaded = false;
    this._load();
  }
  _nowMs() { const n = Number(this._now()); return Number.isFinite(n) ? Math.trunc(n) : Date.now(); }
  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isObj(data) || data.schema !== 'nex.v8.deferredQueue.v1' || !isObj(data.jobs)) { this.corrupt = true; return; }
      for (const [id, job] of Object.entries(data.jobs)) {
        if (!isObj(job) || job.jobId !== id || !ID_RE.test(id)) { this.corrupt = true; this.jobs = {}; return; }
        job.needs_restart_recheck = ['deferred'].includes(job.state);
      }
      this.jobs = data.jobs;
      this.restartLoaded = true;
    } catch { this.corrupt = true; this.jobs = {}; }
  }
  _save() {
    if (!this.file || this.corrupt) return;
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const persisted = {};
    for (const [id, job] of Object.entries(this.jobs)) {
      const copy = { ...job };
      delete copy.needs_restart_recheck;
      persisted[id] = copy;
    }
    const tmp = path.join(dir, `.v8-deferred-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ schema: 'nex.v8.deferredQueue.v1', saved_at_ms: this._nowMs(), jobs: persisted }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);
  }
  _trim() {
    const ids = Object.keys(this.jobs);
    if (ids.length <= this.maxQueue) return;
    ids.sort((a, b) => (this.jobs[a].submittedAt || 0) - (this.jobs[b].submittedAt || 0));
    for (const id of ids.slice(0, ids.length - this.maxQueue)) {
      if (this.jobs[id].state === 'deferred') continue;
      delete this.jobs[id];
    }
  }
  _view(job) {
    const now = this._nowMs();
    return { ...job, queue_age_ms: Math.max(0, now - (job.submittedAt ?? now)), due: job.state === 'deferred' && now >= (job.eligibleAt ?? Infinity), needs_restart_recheck: job.needs_restart_recheck === true };
  }
  status() {
    const counts = {};
    for (const j of Object.values(this.jobs)) counts[j.state] = (counts[j.state] || 0) + 1;
    return {
      schema: 'nex.v8.deferredQueue.status.v1', corrupt: this.corrupt, counts,
      pending: Object.values(this.jobs).filter(j => j.state === 'deferred').length,
      ready: Object.values(this.jobs).filter(j => j.state === 'ready').length,
      blocked: Object.values(this.jobs).filter(j => ['recheck_required', 'held'].includes(j.state)).length,
      non_blocking: true, interactive_jobs_queued: 0, metadata_only: true, direct_deepseek_only: true,
    };
  }
  list() {
    return { ok: !this.corrupt, corrupt: this.corrupt, jobs: Object.values(this.jobs).filter(j => j.state !== 'immediate').map(j => this._view(j)), ...this.status() };
  }
  get(jobId) { return this.corrupt ? null : (this.jobs[String(jobId || '')] ? this._view(this.jobs[String(jobId || '')]) : null); }

  submit(body = {}) {
    if (this.corrupt) return { ok: false, code: 'deferred_queue_corrupt', corrupt: true, queued: false };
    const b = isObj(body) ? body : {};
    const jobId = b.jobId ?? b.job_id;
    if (typeof jobId !== 'string' || !ID_RE.test(jobId)) return { ok: false, code: 'invalid_job_id', queued: false };
    if (this.jobs[jobId]) return { ok: true, duplicate: true, queued: this.jobs[jobId].state === 'deferred', ...this._view(this.jobs[jobId]) };
    const now = this._nowMs();
    const kind = b.kind === 'interactive' ? 'interactive' : (b.kind === 'background' ? 'background' : 'unknown');
    const base = {
      schema: 'nex.v8.deferredJob.v1', jobId, kind, provider: typeof b.provider === 'string' && ID_RE.test(b.provider) ? b.provider : 'unknown',
      submittedAt: now, revision: Number.isSafeInteger(b.revision) ? b.revision : null, ownerId: typeof b.ownerId === 'string' && ID_RE.test(b.ownerId) ? b.ownerId : null,
      revision_verified: b.revisionVerified === true, ownership_verified: b.ownershipVerified === true,
      flexible: b.flexible === true, deferrable: b.deferrable === true, tariffVerified: b.tariffVerified === true,
      chinaHoliday: b.chinaHoliday, starvationMs: Number.isSafeInteger(b.maxQueueDelayMs) && b.maxQueueDelayMs > 0 ? Math.min(b.maxQueueDelayMs, 86400000) : this.defaultStarvationMs,
      eligibleAt: null, state: 'immediate', reason: null, code: null, needs_restart_recheck: false, history: [],
    };
    const immediate = (code, reason = code) => {
      base.state = 'immediate'; base.code = code; base.reason = reason; base.history.push({ action: 'immediate', at_ms: now, code });
      this.jobs[jobId] = base; this._trim(); this._save();
      return { ok: true, queued: false, state: 'immediate', code, reason, eligible_at_ms: null, job: this._view(base) };
    };
    if (kind === 'interactive') return immediate('interactive_never_delayed', 'Interactive user work is never delayed.');
    if (kind !== 'background') return immediate('not_background', 'Only explicit background jobs can be evaluated.');
    if (!base.flexible || !base.deferrable) return immediate('not_flexible_or_not_deferrable');
    if (base.provider !== 'deepseek-direct') return immediate('direct_deepseek_tariff_not_applicable', 'Direct DeepSeek tariff is never applied to Go/free web or other providers.');
    if (b.chinaHoliday !== true && b.chinaHoliday !== false) return immediate('china_holiday_status_unknown');
    const starvationDeadline = now + base.starvationMs;
    const next = deferUntil({
      now, provider: base.provider, flexible: base.flexible, tariffVerified: base.tariffVerified, chinaHoliday: base.chinaHoliday,
      deadline: b.deadline, duration: b.duration, maxWait: b.maxWait, costNow: b.costNow, costLater: b.costLater,
    });
    if (!nowSafe(next) || next <= now) return immediate('defer_policy_rejected');
    if (next > starvationDeadline) return immediate('starvation_guard_immediate', 'Proposed deferral exceeds starvation bound; run now.');
    base.state = 'deferred'; base.eligibleAt = next; base.reason = 'off_peak_deferral_verified'; base.code = null;
    base.policy = {
      deadline: b.deadline, duration: b.duration, maxWait: b.maxWait, costNow: b.costNow, costLater: b.costLater,
      starvationDeadline, tariffVersion: typeof b.tariffVersion === 'string' ? b.tariffVersion.slice(0, 60) : null,
    };
    base.history.push({ action: 'deferred', at_ms: now, code: 'eligible_at_utc', eligible_at_ms: next });
    this.jobs[jobId] = base; this._trim(); this._save();
    return {
      ok: true, queued: true, state: 'deferred', code: 'deferred_off_peak', eligible_at_ms: next,
      eligible_at_utc: new Date(next).toISOString(), eligible_at_local_display: new Date(next).toString(),
      now_utc: new Date(now).toISOString(), queue_age_ms: 0, non_blocking: true, job: this._view(base),
    };
  }

  recheck(jobId, facts = {}) {
    if (this.corrupt) return { ok: false, code: 'deferred_queue_corrupt', corrupt: true };
    const job = this.jobs[String(jobId || '')];
    if (!job) return { ok: false, code: 'job_not_found' };
    if (job.state === 'cancelled') return { ok: false, code: 'job_cancelled', state: job.state };
    if (job.state === 'done') return { ok: true, duplicate: true, state: job.state, executed: false };
    const f = isObj(facts) ? facts : {};
    const now = this._nowMs();
    const tariffOk = f.tariffVerified === true && (f.priceVersion === undefined || job.policy?.tariffVersion === undefined || String(f.priceVersion) === String(job.policy.tariffVersion));
    const ownershipOk = f.ownershipVerified === true && (f.ownerId === undefined || job.ownerId === null || f.ownerId === job.ownerId);
    const costOk = (f.costNow === undefined && f.costLater === undefined) || (money(f.costNow) && money(f.costLater) && f.costLater < f.costNow);
    if (!ownershipOk) {
      job.state = 'held'; job.needs_restart_recheck = true; job.code = 'ownership_recheck_failed'; job.reason = 'Ownership could not be revalidated; job is held (not executed).';
      job.history.push({ action: 'recheck_failed', at_ms: now, code: job.code }); this._save();
      return { ok: false, code: job.code, state: job.state, executed: false, job: this._view(job) };
    }
    if (!tariffOk) {
      job.state = 'recheck_required'; job.needs_restart_recheck = true; job.code = 'tariff_recheck_failed'; job.reason = 'Tariff/price evidence missing or changed; job is not executed.';
      job.history.push({ action: 'recheck_failed', at_ms: now, code: job.code }); this._save();
      return { ok: false, code: job.code, state: job.state, executed: false, job: this._view(job) };
    }
    if (!costOk) {
      job.state = 'recheck_required'; job.needs_restart_recheck = true; job.code = 'price_recheck_failed'; job.reason = 'Deferral no longer cheaper (costLater >= costNow); not deferred.';
      job.history.push({ action: 'recheck_failed', at_ms: now, code: job.code }); this._save();
      return { ok: false, code: job.code, state: job.state, executed: false, job: this._view(job) };
    }
    if (f.revisionVerified === false || (f.revision !== undefined && job.revision !== null && f.revision !== job.revision)) {
      job.state = 'recheck_required'; job.needs_restart_recheck = true; job.code = 'revision_recheck_failed';
      job.history.push({ action: 'recheck_failed', at_ms: now, code: job.code }); this._save();
      return { ok: false, code: job.code, state: job.state, executed: false, job: this._view(job) };
    }
    job.tariffVerified = true; job.ownership_verified = true; job.needs_restart_recheck = false; job.code = null; job.reason = 'recheck_passed';
    const starvationDeadline = job.policy?.starvationDeadline ?? (job.submittedAt + job.starvationMs);
    if (now >= starvationDeadline || now >= job.eligibleAt) { job.state = 'ready'; job.reason = now >= starvationDeadline && now < job.eligibleAt ? 'starvation_guard_due' : 'off_peak_due_rechecked'; }
    else job.state = 'deferred';
    job.history.push({ action: 'rechecked', at_ms: now, code: job.state }); this._save();
    return { ok: true, code: job.code || job.state, state: job.state, executed: false, ready: job.state === 'ready', job: this._view(job) };
  }

  /** Non-blocking evaluation: mark due/starved jobs ready; restart or unverified jobs need explicit recheck. */
  evaluateDue(now = null) {
    if (this.corrupt) return { ok: false, code: 'deferred_queue_corrupt', corrupt: true, jobs: [] };
    const t = nowSafe(now) ? now : this._nowMs();
    const ready = [];
    for (const job of Object.values(this.jobs)) {
      if (job.state !== 'deferred') continue;
      if (job.needs_restart_recheck === true) { job.state = 'recheck_required'; job.code = 'restart_recheck_required'; job.reason = 'Restart: tariff and ownership must be rechecked before execution.'; job.history.push({ action: 'restart_recheck_required', at_ms: t, code: job.code }); continue; }
      if (!job.ownership_verified || !job.tariffVerified) { job.state = 'recheck_required'; job.code = 'evidence_recheck_required'; job.reason = 'Ownership/tariff evidence missing before execution.'; job.history.push({ action: 'recheck_required', at_ms: t, code: job.code }); continue; }
      const starvationDeadline = job.policy?.starvationDeadline ?? (job.submittedAt + job.starvationMs);
      if (t >= starvationDeadline && t >= (job.eligibleAt ?? Infinity)) { job.state = 'ready'; job.reason = 'starvation_guard_due'; job.history.push({ action: 'ready', at_ms: t, code: job.reason }); ready.push(this._view(job)); }
      else if (t >= (job.eligibleAt ?? Infinity)) { job.state = 'ready'; job.reason = 'off_peak_due'; job.history.push({ action: 'ready', at_ms: t, code: job.reason }); ready.push(this._view(job)); }
    }
    this._save();
    return { ok: true, now_utc: new Date(t).toISOString(), ready, blocked: Object.values(this.jobs).filter(j => ['recheck_required', 'held'].includes(j.state)).map(j => this._view(j)), status: this.status() };
  }

  cancel(jobId, body = {}) {
    if (this.corrupt) return { ok: false, code: 'deferred_queue_corrupt', corrupt: true };
    const job = this.jobs[String(jobId || '')];
    if (!job) return { ok: false, code: 'job_not_found' };
    if (job.state === 'done') return { ok: false, code: 'already_done', executed: true };
    if (job.state !== 'cancelled') {
      job.state = 'cancelled'; job.code = 'cancelled_by_user_or_system';
      job.reason = typeof body.reason === 'string' ? body.reason.slice(0, 120) : 'cancelled';
      job.history.push({ action: 'cancelled', at_ms: this._nowMs(), code: job.code }); this._save();
    }
    return { ok: true, duplicate: job.history.filter(h => h.action === 'cancelled').length > 1, state: 'cancelled', executed: false, job: this._view(job) };
  }

  markDispatched(jobId) {
    if (this.corrupt) return { ok: false, code: 'deferred_queue_corrupt', corrupt: true };
    const job = this.jobs[String(jobId || '')];
    if (!job) return { ok: false, code: 'job_not_found' };
    if (job.state !== 'ready') return { ok: false, code: 'job_not_ready', state: job.state };
    job.state = 'done'; job.reason = 'dispatched_once'; job.history.push({ action: 'dispatched', at_ms: this._nowMs(), code: 'once' }); this._save();
    return { ok: true, state: 'done', dispatched: true, job: this._view(job) };
  }
}

export default { V8DeferralScheduler };
