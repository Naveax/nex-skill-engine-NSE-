/**
 * V19 WP733 Secure Credential Vault.
 * Windows: DPAPI (CurrentUser scope) via PowerShell stdin/stdout so plaintext never appears on a
 * command line, in logs, prompts, telemetry, registry exports, or audit entries. Only ciphertext is
 * persisted. Non-Windows: fail-closed unless an explicit secure provider is implemented.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "../paths.ts";

export class VaultError extends Error { constructor(m: string) { super(m); this.name = "VaultError"; } }
export class CredentialAccessError extends VaultError { constructor(m: string) { super(m); this.name = "CredentialAccessError"; } }
export class VaultUnavailableError extends VaultError { constructor(m: string) { super(m); this.name = "VaultUnavailableError"; } }

export interface VaultCredentialMeta {
  id: string;
  providerId: string | null;
  label: string;
  algorithm: "windows-dpapi-currentuser";
  maskedHint: string;
  keyVersion: number;
  createdAt: number;
  updatedAt: number;
  rotatedAt: number | null;
  byteLength: number;
}
export interface VaultAuditEntry { at: number; action: "create" | "update" | "rotate" | "delete" | "access" | "access_denied"; credentialId: string | null; providerId: string | null; actor: string; detail: string }
interface StoredRecord { meta: VaultCredentialMeta; ciphertext: string; providerBinding: string | null }

const ENTROPY = "model-router-v19-credential-vault-v1";
const PS_PROTECT = `Add-Type -AssemblyName System.Security
$plain=[Console]::In.ReadToEnd()
if ([string]::IsNullOrEmpty($plain)) { exit 3 }
$bytes=[Text.Encoding]::UTF8.GetBytes($plain)
$entropy=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$enc=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($enc))`;
const PS_UNPROTECT = `Add-Type -AssemblyName System.Security
$b64=[Console]::In.ReadToEnd().Trim()
if ([string]::IsNullOrEmpty($b64)) { exit 4 }
try {
  $entropy=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
  $plain=[System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b64),$entropy,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))
} catch { [Console]::Error.Write('dpapi_unprotect_failed'); exit 5 }`;

function dpapiProtect(secret: string): string {
  if (process.platform !== "win32") throw new VaultUnavailableError("Windows DPAPI unavailable; no secure OS credential store configured for this platform (fail-closed)");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_PROTECT], { input: secret, encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0 || !r.stdout || !/^[A-Za-z0-9+/=]+$/.test(r.stdout.trim())) throw new VaultUnavailableError("DPAPI protect failed (no secret logged)");
  return r.stdout.trim();
}
function dpapiUnprotect(ciphertext: string): string {
  if (process.platform !== "win32") throw new VaultUnavailableError("Windows DPAPI unavailable; fail-closed");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_UNPROTECT], { input: ciphertext, encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0 || r.stdout === undefined) throw new VaultUnavailableError("DPAPI unprotect failed (wrong user/machine or corrupted vault)");
  return r.stdout;
}
function maskSecret(secret: string): string {
  const s = String(secret ?? "");
  if (s.length < 8) return "••••";
  return `••••${s.slice(-4)}`;
}

export class CredentialVault {
  readonly filePath: string;
  private records = new Map<string, StoredRecord>();
  private audit: VaultAuditEntry[] = [];
  private readonly now: () => number;

  constructor(opts: { dir?: string; filePath?: string; now?: () => number } = {}) {
    this.filePath = opts.filePath ?? join(opts.dir ?? join(stateDir(), "v19"), "credential-vault.json");
    this.now = opts.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (raw && raw.version === 1 && raw.records && typeof raw.records === "object") {
        for (const [id, rec] of Object.entries<any>(raw.records)) this.records.set(id, rec as StoredRecord);
      }
    } catch { throw new VaultUnavailableError("credential vault file is corrupted"); }
  }
  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const obj = { version: 1, algorithm: "windows-dpapi-currentuser", records: Object.fromEntries(this.records.entries()), audit: this.audit.slice(-500) };
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try { renameSync(tmp, this.filePath); } catch { writeFileSync(this.filePath, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 }); }
  }
  private log(action: VaultAuditEntry["action"], credentialId: string | null, providerId: string | null, actor: string, detail: string): void {
    this.audit.push({ at: this.now(), action, credentialId, providerId, actor, detail });
    if (this.audit.length > 2000) this.audit.splice(0, this.audit.length - 2000);
  }
  auditLog(): VaultAuditEntry[] { return this.audit.map((a) => ({ ...a })); }
  private validateId(id: string): void { if (!id || !/^[a-zA-Z0-9._-]{3,80}$/.test(id)) throw new VaultError("credential id must be 3-80 chars [a-zA-Z0-9._-]"); }
  private validateSecret(secret: string): void { if (typeof secret !== "string" || secret.length < 8 || secret.length > 16384) throw new VaultError("secret must be a string of 8..16384 chars"); }
  private checkScope(rec: StoredRecord, providerId: string | undefined, actor: string): void {
    if (rec.providerBinding && providerId !== rec.providerBinding) {
      this.log("access_denied", rec.meta.id, providerId ?? null, actor, "provider binding mismatch");
      this.persist();
      throw new CredentialAccessError("credential is bound to a different provider");
    }
  }

  create(input: { id?: string; providerId: string; label?: string; secret: string; actor?: string }): VaultCredentialMeta {
    this.validateSecret(input.secret);
    const id = input.id ?? `cred_${randomUUID().slice(0, 12)}`;
    this.validateId(id);
    if (this.records.has(id)) throw new VaultError(`credential already exists: ${id}`);
    if (!input.providerId || !String(input.providerId).trim()) throw new VaultError("providerId is required for credential binding");
    const ciphertext = dpapiProtect(input.secret);
    const at = this.now();
    const meta: VaultCredentialMeta = { id, providerId: input.providerId, label: input.label ?? "", algorithm: "windows-dpapi-currentuser", maskedHint: maskSecret(input.secret), keyVersion: 1, createdAt: at, updatedAt: at, rotatedAt: null, byteLength: Buffer.byteLength(input.secret) };
    this.records.set(id, { meta, ciphertext, providerBinding: input.providerId });
    this.log("create", id, input.providerId, input.actor ?? "user", "credential encrypted with Windows DPAPI");
    this.persist();
    return { ...meta };
  }

  update(id: string, providerId: string, secret: string, actor = "user"): VaultCredentialMeta {
    this.validateSecret(secret);
    const rec = this.records.get(id); if (!rec) throw new VaultError("credential not found");
    this.checkScope(rec, providerId, actor);
    rec.ciphertext = dpapiProtect(secret);
    rec.meta = { ...rec.meta, maskedHint: maskSecret(secret), updatedAt: this.now(), byteLength: Buffer.byteLength(secret) };
    this.log("update", id, providerId, actor, "credential ciphertext replaced");
    this.persist();
    return { ...rec.meta };
  }

  rotate(id: string, providerId: string, newSecret?: string, actor = "user"): { meta: VaultCredentialMeta; generatedSecret?: string } {
    const rec = this.records.get(id); if (!rec) throw new VaultError("credential not found");
    this.checkScope(rec, providerId, actor);
    const secret = newSecret ?? `mr19_${randomBytes(24).toString("base64url")}`;
    this.validateSecret(secret);
    rec.ciphertext = dpapiProtect(secret);
    const at = this.now();
    rec.meta = { ...rec.meta, maskedHint: maskSecret(secret), updatedAt: at, rotatedAt: at, keyVersion: rec.meta.keyVersion + 1, byteLength: Buffer.byteLength(secret) };
    this.log("rotate", id, providerId, actor, `credential rotated to keyVersion ${rec.meta.keyVersion}`);
    this.persist();
    return { meta: { ...rec.meta }, ...(newSecret ? {} : { generatedSecret: secret }) };
  }

  getSecret(id: string, providerId: string, actor = "provider-runtime"): string {
    const rec = this.records.get(id); if (!rec) throw new VaultError("credential not found");
    this.checkScope(rec, providerId, actor);
    const secret = dpapiUnprotect(rec.ciphertext);
    this.log("access", id, providerId, actor, "decrypted in memory for provider runtime only");
    this.persist();
    return secret;
  }

  /** Verify existence/binding without decrypting. */
  referenceInfo(id: string, providerId: string): { exists: boolean; providerMatches: boolean; maskedHint: string | null } {
    const rec = this.records.get(id);
    if (!rec) return { exists: false, providerMatches: false, maskedHint: null };
    return { exists: true, providerMatches: !rec.providerBinding || rec.providerBinding === providerId, maskedHint: rec.meta.maskedHint };
  }

  delete(id: string, providerId: string, actor = "user"): { deleted: boolean } {
    const rec = this.records.get(id); if (!rec) return { deleted: false };
    this.checkScope(rec, providerId, actor);
    this.records.delete(id);
    this.log("delete", id, providerId, actor, "credential deleted");
    this.persist();
    return { deleted: true };
  }

  list(): VaultCredentialMeta[] { return Array.from(this.records.values()).map((r) => ({ ...r.meta })); }
  getMasked(id: string): string | null { const rec = this.records.get(id); return rec ? rec.meta.maskedHint : null; }
  size(): number { return this.records.size; }
}
