import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";


export function homeDir(): string {
  return process.env.MODEL_ROUTER_HOME || homedir();
}

/** Durable state directory (DB, backups, logs). */
export function stateDir(): string {
  return process.env.MODEL_ROUTER_STATE_DIR || join(homeDir(), ".local", "state", "opencode-model-router");
}

export function dbPath(): string {
  return join(stateDir(), "router.db");
}

export function logPath(): string {
  return join(stateDir(), "router.log");
}

/** OpenCode global configuration directory used by this installation. */
export function opencodeConfigDir(): string {
  return process.env.MODEL_ROUTER_OPENCODE_CONFIG || join(homeDir(), ".config", "opencode");
}

export function opencodePluginDir(): string {
  return join(opencodeConfigDir(), "plugins", "model-router");
}

export function opencodeSkillDir(): string {
  return join(opencodeConfigDir(), "skills", "model-router");
}

/** Candidate locations of the OpenCode background service registration. */
export function serviceRegistrationPaths(): string[] {
  const out: string[] = [];
  if (process.env.MODEL_ROUTER_SERVICE_FILE) out.push(process.env.MODEL_ROUTER_SERVICE_FILE);
  out.push(join(homeDir(), ".local", "state", "opencode", "service.json"));
  if (process.env.LOCALAPPDATA) out.push(join(process.env.LOCALAPPDATA, "opencode", "state", "service.json"));
  if (process.env.XDG_STATE_HOME) out.push(join(process.env.XDG_STATE_HOME, "opencode", "service.json"));
  return out.filter((p, i) => out.indexOf(p) === i);
}

export function projectOverridePaths(projectDir: string): string[] {
  return [join(projectDir, ".model-router.json"), join(projectDir, ".opencode", "model-router.json")];
}

export function findProjectOverride(projectDir: string): { path: string; data: any } | null {
  for (const p of projectOverridePaths(projectDir)) {
    if (existsSync(p)) {
      try {
        return { path: p, data: JSON.parse(readFileSync(p, "utf8")) };
      } catch {
        return null;
      }
    }
  }
  return null;
}
