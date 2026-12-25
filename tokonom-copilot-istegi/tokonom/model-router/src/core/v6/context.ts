/**
 * TV6-R-1225: shared method library, context and cache M031-M040.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/context.mjs.
 */
import { createHash } from "node:crypto";

export function prefix<T>(a: readonly T[], b: readonly T[]): number {
  let i = 0;
  while (i < a.length && i < b.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
  return i;
}

export interface LayoutBlock {
  id: string;
  fixed: boolean;
}

export function layout(blocks: readonly LayoutBlock[]): string[] {
  return [...blocks.filter((x) => x.fixed), ...blocks.filter((x) => !x.fixed)].map((x) => x.id);
}

export interface MaskRow {
  id?: string;
  kind?: string;
  ref?: string;
  restorable?: boolean;
  pinned?: boolean;
  error?: boolean;
  [key: string]: unknown;
}

export function mask<T extends MaskRow>(rows: readonly T[], keep: number): Array<T | { ref: string }> {
  return rows.map((r, i) =>
    i < rows.length - keep && r.kind === "observation" && r.ref && r.restorable === true && !r.pinned && !r.error ? { ref: r.ref } : r,
  );
}

export interface PackRow {
  id: string;
  pin: boolean;
  tokens: number;
  gain: number;
}

export function pack(rows: readonly PackRow[], budget: number): string[] | null {
  const must: PackRow[] = rows.filter((x) => x.pin);
  let n = budget - must.reduce((s, x) => s + x.tokens, 0);
  if (n < 0) return null;
  for (const r of rows.filter((x) => !x.pin).sort((a, b) => b.gain / b.tokens - a.gain / a.tokens)) {
    if (r.tokens <= n) {
      must.push(r);
      n -= r.tokens;
    }
  }
  return rows.filter((r) => must.includes(r)).map((x) => x.id);
}

export function compact(summary: number, reads: number, refresh: number, savedPerRead: number): boolean {
  return reads * savedPerRead > summary + refresh;
}

export interface ToolItem {
  id: string;
  required: boolean;
  tags: readonly string[];
}

export function tools(items: readonly ToolItem[], tags: readonly string[]): string[] {
  return items.filter((x) => x.required || x.tags.some((t) => tags.includes(t))).map((x) => x.id);
}

export interface VersionedItem {
  id: string;
  pin?: boolean;
  immutable?: boolean;
  scope?: string;
  path?: string;
  version?: number;
}

export function versions(a: readonly VersionedItem[]): string[] {
  return a
    .filter(
      (x, i) =>
        x.pin ||
        !x.immutable ||
        !a.slice(i + 1).some((y) => y.immutable && y.scope === x.scope && y.path === x.path && (y.version ?? 0) > (x.version ?? 0)),
    )
    .map((x) => x.id);
}

export interface CacheKeyInput {
  project?: string;
  permission?: string;
  revision?: string;
  model?: string;
  validator?: string;
  content?: string;
}

export function cacheKey(x: CacheKeyInput): string | null {
  const fields = [x.project, x.permission, x.revision, x.model, x.validator, x.content];
  return fields.every((v) => typeof v === "string" && v.length > 0)
    ? createHash("sha256").update(JSON.stringify(fields)).digest("hex")
    : null;
}

export function delta<T>(a: readonly T[], b: readonly T[]): { start: number; remove: number; insert: T[] } {
  const start = prefix(a, b);
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { start, remove: a.length - end - start, insert: b.slice(start, b.length - end) };
}

export interface WarmOption {
  id: string;
  allowed?: boolean;
  prompt: number;
  reopen: number;
  tools: number;
  recovery: number;
}

export function warm(x: readonly WarmOption[]): string | null {
  return (
    x
      .filter((a) => a.allowed === true)
      .map((a) => [a.id, a.prompt + a.reopen + a.tools + a.recovery] as [string, number])
      .filter((a) => Number.isFinite(a[1]))
      .sort((a, b) => a[1] - b[1])[0]?.[0] ?? null
  );
}
