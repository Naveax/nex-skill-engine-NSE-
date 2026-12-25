import { readFileSync, existsSync } from "node:fs";
import { serviceRegistrationPaths } from "./paths.ts";
import type { ModelRef } from "./types.ts";

export interface ServiceRegistration {
  url: string;
  password: string;
  version?: string;
  pid?: number;
  id?: string;
}

export interface UsageLimits {
  workspace?: { id: string; name?: string; usageURL?: string };
  go?: {
    rolling: { percent: number; limited: boolean; resetsAt: number };
    weekly: { percent: number; limited: boolean; resetsAt: number };
    monthly: { percent: number; limited: boolean; resetsAt: number };
  };
  budgets?: unknown[];
}

export function discoverService(): ServiceRegistration | null {
  if (process.env.MODEL_ROUTER_OFFLINE === "1") return null;
  for (const p of serviceRegistrationPaths()) {
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      if (raw && typeof raw.url === "string" && typeof raw.password === "string") {
        return { url: raw.url.replace(/\/$/, ""), password: raw.password, version: raw.version, pid: raw.pid, id: raw.id };
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

export class OpenCodeService {
  readonly registration: ServiceRegistration;

  constructor(registration: ServiceRegistration) {
    this.registration = registration;
  }

  static connect(): OpenCodeService | null {
    const reg = discoverService();
    return reg ? new OpenCodeService(reg) : null;
  }

  private headers(): Record<string, string> {
    const token = Buffer.from(`opencode:${this.registration.password}`, "utf8").toString("base64");
    return { Authorization: `Basic ${token}`, "Content-Type": "application/json" };
  }

  async request<T = any>(method: string, path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.registration.url + path, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`OpenCode API ${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as unknown as T;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async getUsageLimits(timeoutMs = 2500): Promise<UsageLimits> {
    const res = await this.request<{ data: UsageLimits }>("GET", "/api/experimental/usage/limits", undefined, timeoutMs);
    return res?.data ?? (res as unknown as UsageLimits);
  }

  async getModels(timeoutMs = 8000): Promise<any[]> {
    const res = await this.request<{ data: any[] }>("GET", "/api/model", undefined, timeoutMs);
    return Array.isArray(res?.data) ? res.data : [];
  }

  async getSession(sessionID: string, timeoutMs = 3000): Promise<any> {
    const res = await this.request<{ data: any }>("GET", `/api/session/${encodeURIComponent(sessionID)}`, undefined, timeoutMs);
    return res?.data ?? res;
  }

  async getSessionContext(sessionID: string, timeoutMs = 5000): Promise<any[]> {
    try {
      const res = await this.request<any>("GET", `/api/session/${encodeURIComponent(sessionID)}/context`, undefined, timeoutMs);
      const data = Array.isArray(res) ? res : res?.data;
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  /** Official V2 API: create a standalone or child session with an explicit agent/model (any provider). */
  async createSession(input: { title?: string; parentID?: string; agent?: string; model?: ModelRef; location?: { directory: string }; metadata?: Record<string, unknown>; permissions?: unknown }, timeoutMs = 10000): Promise<any> {
    const res = await this.request<{ data: any }>("POST", "/api/session", input, timeoutMs);
    return res?.data ?? res;
  }

  async promptSession(sessionID: string, text: string, opts: { resume?: boolean; delivery?: "steer" | "queue"; metadata?: Record<string, unknown> } = {}, timeoutMs = 10000): Promise<any> {
    const body = { text, ...(opts.resume === undefined ? {} : { resume: opts.resume }), ...(opts.delivery ? { delivery: opts.delivery } : {}), ...(opts.metadata ? { metadata: opts.metadata } : {}) };
    const res = await this.request<{ data: any }>("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body, timeoutMs);
    return res?.data ?? res;
  }

  /** Wait until the session stops running; returns false on timeout (caller should interrupt). */
  async waitSession(sessionID: string, timeoutMs = 60000): Promise<boolean> {
    try {
      await this.request("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, Math.max(100, timeoutMs));
      return true;
    } catch {
      return false;
    }
  }

  async interruptSession(sessionID: string, timeoutMs = 5000): Promise<any> {
    try {
      const res = await this.request<any>("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, undefined, timeoutMs);
      return res?.data ?? res;
    } catch {
      return null;
    }
  }

  async getSessionMessages(sessionID: string, timeoutMs = 5000): Promise<any[]> {
    try {
      const res = await this.request<any>("GET", `/api/session/${encodeURIComponent(sessionID)}/message`, undefined, timeoutMs);
      const data = Array.isArray(res) ? res : res?.data;
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  async deleteSession(sessionID: string, timeoutMs = 5000): Promise<boolean> {
    try {
      await this.request("DELETE", `/api/session/${encodeURIComponent(sessionID)}`, undefined, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  async getContextUsage(sessionID: string, timeoutMs = 3000): Promise<any | null> {
    try {
      const res = await this.request<{ data: any }>("GET", `/api/session/${encodeURIComponent(sessionID)}/context/usage`, undefined, timeoutMs);
      return res?.data ?? res ?? null;
    } catch {
      return null;
    }
  }

  async switchModel(sessionID: string, model: ModelRef, timeoutMs = 4000): Promise<void> {
    const body = { model: { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) } };
    await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/model`, body, timeoutMs);
  }

  async getStats(params: { directory?: string; from?: number; to?: number } = {}, timeoutMs = 5000): Promise<any> {
    const q = new URLSearchParams();
    if (params.directory) q.set("directory", params.directory);
    if (params.from !== undefined) q.set("from", String(params.from));
    if (params.to !== undefined) q.set("to", String(params.to));
    const suffix = q.toString() ? `?${q.toString()}` : "";
    const res = await this.request<{ data: any }>("GET", `/api/experimental/session/stats${suffix}`, undefined, timeoutMs);
    return res?.data ?? res;
  }

  async listActive(timeoutMs = 3000): Promise<any> {
    const res = await this.request<any>("GET", "/api/session/active", undefined, timeoutMs);
    return res?.data ?? res;
  }
}
