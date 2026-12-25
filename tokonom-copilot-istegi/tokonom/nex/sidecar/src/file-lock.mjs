/**
 * Small cross-process file lock and atomic JSON helpers used by the NEX quota authority
 * and durable idempotency store. Lock critical sections are short, synchronous read-modify-write
 * blocks. No network, no tokens, no prompt/reply content is written here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export class LockTimeoutError extends Error {
  constructor(lockPath, code = 'lock_timeout') {
    super(`timed out waiting for file lock (${path.basename(lockPath)})`);
    this.name = 'LockTimeoutError';
    this.code = code;
    this.lockPath = lockPath;
  }
}

export function sleepSync(ms) {
  const wait = Math.max(1, Math.min(250, Math.floor(Number(ms) || 1)));
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, wait);
  } catch {
    const until = Date.now() + wait;
    while (Date.now() < until) { /* short spin fallback */ }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.nonce === 'string') return parsed;
    return { invalid: true, at: fs.statSync(lockPath).mtimeMs };
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { invalid: true, at: Date.now() };
  }
}

function tryBreakStaleLock(lockPath, staleMs) {
  let stat;
  try { stat = fs.statSync(lockPath); } catch (e) { return e?.code === 'ENOENT'; }
  const info = readLockInfo(lockPath);
  if (!info) return true;
  const now = Date.now();
  const age = now - (Number.isFinite(info.at) ? info.at : stat.mtimeMs);
  const ownerDead = Number.isInteger(info.pid) && !pidAlive(info.pid);
  const invalid = info.invalid === true;
  // Never steal a fresh lock from a live owner. Break only when the owner process is gone,
  // the lock content is invalid, or the lease age exceeds the stale threshold.
  if (ownerDead || (invalid && age >= 50) || age > staleMs) {
    try {
      const current = readLockInfo(lockPath);
      if (current && current.nonce === info.nonce) fs.unlinkSync(lockPath);
      return true;
    } catch (e) {
      return e?.code === 'ENOENT';
    }
  }
  return false;
}

/**
 * Run fn while holding an exclusive lock file. Throws LockTimeoutError if the lock cannot be
 * acquired before timeoutMs; callers must fail closed on this error (no split-brain fallback).
 */
export function withFileLock(lockPath, fn, { timeoutMs = 3000, staleMs = 5000 } = {}) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + Math.max(10, Number(timeoutMs) || 3000);
  let acquired = false;
  let lastError = null;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }));
        try { fs.fsyncSync(fd); } catch {}
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') { lastError = e; break; }
      if (tryBreakStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) throw new LockTimeoutError(lockPath);
      sleepSync(4 + Math.floor(Math.random() * 18));
    }
  }
  if (!acquired) {
    if (lastError && lastError.code !== 'EEXIST') throw lastError;
    throw new LockTimeoutError(lockPath);
  }
  try {
    return fn();
  } finally {
    try {
      const current = readLockInfo(lockPath);
      if (current && current.nonce === nonce) fs.unlinkSync(lockPath);
    } catch {}
  }
}

/**
 * Atomically persist JSON: temp file in the same directory, fsync, rename over target.
 */
export function writeJsonAtomic(filePath, value, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = JSON.stringify(value, null, 2) + '\n';
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, text, { encoding: 'utf8' });
    try { fs.fsyncSync(fd); } catch {}
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}
