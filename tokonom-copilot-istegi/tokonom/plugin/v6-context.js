"use strict";
/**
 * TV6-R-1225: Tokonom V6 context/compaction module (CommonJS, zero network, zero model calls).
 * Ports M031-M040 context methods and provides the tokonomHook bridge over the real task-core-v3
 * compactionPacketV3 output. Default OFF in plugins/tokonom/index.ts (opt-in `tokonomV6: true`).
 * It never rewrites messages, tool call/response pairs or provider payloads.
 */
const { createHash } = require("node:crypto");

/** M031: unchanged prefix count. */
function prefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
  return i;
}
/** M032: fixed schema blocks before variable blocks. */
function layout(blocks) {
  return [...blocks.filter((x) => x.fixed), ...blocks.filter((x) => !x.fixed)].map((x) => x.id);
}
/** M033: mask only old, unpinned, reversible observation rows. */
function mask(rows, keep) {
  return rows.map((r, i) =>
    i < rows.length - keep && r.kind === "observation" && r.ref && r.restorable === true && !r.pinned && !r.error ? { ref: r.ref } : r,
  );
}
/** M034: pack rows by value per token while preserving pinned rows. */
function pack(rows, budget) {
  const must = rows.filter((x) => x.pin);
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
/** M035: compaction only when saved reads exceed summary + refresh. */
function compact(summary, reads, refresh, savedPerRead) {
  return reads * savedPerRead > summary + refresh;
}
/** M036: required tools pinned; rest fetched by task tags. */
function tools(items, tags) {
  return items.filter((x) => x.required || x.tags.some((t) => tags.includes(t))).map((x) => x.id);
}
/** M037: drop superseded immutable read-only versions (pinned rows preserved). */
function versions(a) {
  return a
    .filter(
      (x, i) =>
        x.pin ||
        !x.immutable ||
        !a.slice(i + 1).some((y) => y.immutable && y.scope === x.scope && y.path === x.path && y.version > x.version),
    )
    .map((x) => x.id);
}
/** M038: cache key bound to project, permission, revision, model, validator and content. */
function cacheKey(x) {
  const fields = [x.project, x.permission, x.revision, x.model, x.validator, x.content];
  return fields.every((v) => typeof v === "string" && v.length)
    ? createHash("sha256").update(JSON.stringify(fields)).digest("hex")
    : null;
}
/** M039: delta with unchanged prefix/suffix preserved. */
function delta(a, b) {
  const start = prefix(a, b);
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { start, remove: a.length - end - start, insert: b.slice(start, b.length - end) };
}
/** M040: warm/checkpoint/reopen total cost ranking. */
function warm(x) {
  return (
    x
      .filter((a) => a.allowed === true)
      .map((a) => [a.id, a.prompt + a.reopen + a.tools + a.recovery])
      .filter((a) => Number.isFinite(a[1]))
      .sort((a, b) => a[1] - b[1])[0]?.[0] ?? null
  );
}

const ID_RE = /^[a-zA-Z0-9_.:-]{1,160}$/;
const nat = (x) => Number.isSafeInteger(x) && x >= 0;
const stop = (action, reason) => ({ schema: "tokonom.v6Hook.v1", action, reason, rawContentStored: false, realMessageOrderChanged: false, providerCalls: 0 });

/**
 * V6 tokonomHook: validates server-owned draft context metadata, invokes the real task-core-v3
 * compactionPacketV3 for content-free digest, and packs only the supplied draft block candidates.
 * The caller's messages array is never mutated; no raw content is stored in the result.
 */
function tokonomHook(core, messages, blocks, limit) {
  if (
    !nat(limit) ||
    !Array.isArray(blocks) ||
    !blocks.every((x) => x && ID_RE.test(String(x.id ?? "")) && nat(x.tokens) && x.tokens > 0 && Number.isFinite(x.gain) && typeof x.pin === "boolean") ||
    new Set(blocks.map((b) => b.id)).size !== blocks.length
  ) {
    return stop("BLOCK", "CONTEXT_METADATA");
  }
  if (!core || typeof core.compactionPacketV3 !== "function") return stop("BLOCK", "PACKET");
  const packet = core.compactionPacketV3({ messages });
  if (!packet || packet.rawContentStored !== false) return stop("BLOCK", "PACKET");
  const ids = pack(blocks, limit);
  if (ids === null) return stop("WAIT", "PINNED_OVERFLOW");
  return {
    schema: "tokonom.v6Hook.v1",
    action: "OBSERVE",
    ids,
    digest: typeof packet.transcriptDigest === "string" ? packet.transcriptDigest : "",
    rawContentStored: false,
    realMessageOrderChanged: false,
    providerCalls: 0,
  };
}

/** Safe ordered draft view: fixed blocks first, superseded versions removed, no message mutation. */
function orderedDraftBlocks(blocks, existingVersions, budget) {
  const orderedIds = layout(blocks);
  const versionRows = Array.isArray(existingVersions) ? existingVersions : [];
  const trackedIds = new Set(versionRows.map((x) => x.id));
  const alive = new Set(versions(versionRows));
  const map = new Map(blocks.map((b) => [b.id, b]));
  const filtered = orderedIds.map((id) => map.get(id)).filter((b) => b && (!trackedIds.has(b.id) || alive.has(b.id)));
  const ids = pack(filtered, budget);
  return { ids: ids === null ? null : ids, pinnedOverflow: ids === null, messageOrderChanged: false };
}

module.exports = {
  prefix,
  layout,
  mask,
  pack,
  compact,
  tools,
  versions,
  cacheKey,
  delta,
  warm,
  tokonomHook,
  orderedDraftBlocks,
  SCHEMA: "tokonom.v6Hook.v1",
};
