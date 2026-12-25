/**
 * TV7-N-1225 — Read-range dedupe helpers ported from Colby Mchenry CodeGraph
 * `src/mcp/explore-dedup.ts` (MIT, Copyright (c) 2026 Colby Mchenry; see THIRD_PARTY_LICENSES).
 * Adapted to standalone ESM for NEX read-plan validation; no semantic-index authority is granted
 * here. Callers must validate identity/scope/revision/permission before calling.
 */
export function mergeRanges(ranges) {
  const valid = (Array.isArray(ranges) ? ranges : [])
    .filter(r => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start && r.start >= 1)
    .map(r => ({ start: Math.floor(r.start), end: Math.floor(r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [];
  for (const r of valid) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

export function intersectRange(range, served) {
  const out = [];
  for (const s of Array.isArray(served) ? served : []) {
    if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    const start = Math.max(range.start, s.start);
    const end = Math.min(range.end, s.end);
    if (end >= start) out.push({ start, end });
  }
  return mergeRanges(out);
}

export function subtractRange(range, cut) {
  const out = [];
  let cursor = range.start;
  for (const c of mergeRanges(cut)) {
    if (c.end < cursor) continue;
    if (c.start > range.end) break;
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start - 1, range.end) });
    cursor = Math.max(cursor, c.end + 1);
    if (cursor > range.end) break;
  }
  if (cursor <= range.end) out.push({ start: cursor, end: range.end });
  return out;
}

export function dedupeRange(range, served, minCovered = 8) {
  if (!Array.isArray(served) || served.length === 0 || range.end < range.start) return { emit: [range], covered: [] };
  const covered = intersectRange(range, served).filter(r => r.end - r.start + 1 >= minCovered);
  if (covered.length === 0) return { emit: [range], covered: [] };
  return { emit: subtractRange(range, covered), covered };
}

export default { mergeRanges, intersectRange, subtractRange, dedupeRange };
