import { createHash, randomUUID } from "node:crypto";
import type { ModelRef } from "./types.ts";

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function round(value: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function shortHash(text: string | Buffer, len = 12): string {
  return sha256(text).slice(0, len);
}

export function randomId(prefix = ""): string {
  return prefix + randomUUID();
}

export function modelKey(ref: { providerID: string; id?: string; modelID?: string }): string {
  return `${ref.providerID}/${ref.id ?? ref.modelID ?? ""}`;
}

export function refKey(ref: ModelRef | null | undefined): string {
  if (!ref) return "none";
  return `${ref.providerID}/${ref.id}${ref.variant ? "#" + ref.variant : ""}`;
}

export function sameModel(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a || !b) return false;
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? undefined) === (b.variant ?? undefined);
}

/** Parse "provider/model#variant" (provider ends at the first slash, model may contain slashes). */
export function parseModelSpec(spec: string): ModelRef {
  const raw = String(spec ?? "").trim();
  if (!raw) throw new Error("Empty model spec");
  const hash = raw.indexOf("#");
  const body = hash >= 0 ? raw.slice(0, hash) : raw;
  const variant = hash >= 0 ? raw.slice(hash + 1) : undefined;
  const slash = body.indexOf("/");
  if (slash <= 0 || slash === body.length - 1) throw new Error(`Invalid model spec (expected provider/model[#variant]): ${spec}`);
  return { providerID: body.slice(0, slash), id: body.slice(slash + 1), ...(variant ? { variant } : {}) };
}

export function formatModelSpec(ref: ModelRef | null | undefined): string {
  if (!ref) return "none";
  return `${ref.providerID}/${ref.id}${ref.variant ? "#" + ref.variant : ""}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function nowMs(): number {
  return Date.now();
}

export function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  if (Math.abs(value) < 0.01) return `$${value.toFixed(5)}`;
  return `$${value.toFixed(3)}`;
}

export function fmtPct(value: number): string {
  return `${value.toFixed(1)}%`;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Wilson score lower bound for a binomial proportion. */
export function wilsonLower(successes: number, n: number, z = 1.0): number {
  if (n <= 0) return 0;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return Math.max(0, (centre - margin) / denom);
}

/** Stable JSON stringify with sorted object keys (for deterministic hashes). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}
