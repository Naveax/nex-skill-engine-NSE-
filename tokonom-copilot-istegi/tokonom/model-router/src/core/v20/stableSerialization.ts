/**
 * V20 WP854: cache-stable serialization reusing the vendored MIT fast-json-stable-stringify@2.1.0
 * module. Stable key order + deterministic hashing for prompt/tool/context cache-prefix units.
 */
import { createHash } from "node:crypto";
import stableStringify from "../../../third_party/fast-json-stable-stringify/index.ts";

export function stableSerialize(value: unknown): string {
  const out = stableStringify(value);
  return out === undefined ? "null" : out;
}

export function stableHash(value: unknown): string {
  return createHash("sha256").update(stableSerialize(value), "utf8").digest("hex");
}

/** Deterministic prompt payload representation for cache-stable ordering (no provider call). */
export function buildPromptCacheUnit(input: {
  model: string;
  system?: string | null;
  tools?: unknown[];
  messages?: Array<{ role: string; content: unknown }>;
  params?: Record<string, unknown>;
  context?: unknown;
}): { payload: string; hash: string; bytes: number } {
  const normalized = {
    model: input.model,
    system: input.system ?? null,
    tools: input.tools ?? [],
    messages: input.messages ?? [],
    params: input.params ?? {},
    context: input.context ?? null,
  };
  const payload = stableSerialize(normalized);
  return { payload, hash: createHash("sha256").update(payload, "utf8").digest("hex"), bytes: Buffer.byteLength(payload, "utf8") };
}
