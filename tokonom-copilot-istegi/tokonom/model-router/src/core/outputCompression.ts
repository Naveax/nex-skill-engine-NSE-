/**
 * V8 isolated prototype: deterministic, verifier-gated tool-output compression.
 * Independent implementation of ideas reviewed from squeeze/otf/TokenSieve research
 * (error-anchored signal retention, safe-mode pass-through, head/tail budget, template collapse).
 * NOT wired into default routing/Tokonom; a prototype to be measured on tool-heavy tasks first.
 */
export interface CompressionResult {
  applied: boolean;
  safeMode: boolean;
  reason: string;
  originalChars: number;
  compressedChars: number;
  savedPct: number;
  transforms: string[];
  anchorsTotal: number;
  anchorsKept: number;
  droppedLines: number;
  compressed: string;
}

export interface CompressionOptions {
  minChars?: number;
  maxChars?: number;
  maxLines?: number;
  collapseTemplateMin?: number;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const SIGNAL_RE = /(?:^|\b)(?:error|errors|failed|failure|fail|exception|traceback|assertionerror|assert|fatal|panic|warning|err!|FAIL|ERROR)(?:\b|:)|^E\s+|File ".*", line \d+|\.(?:py|ts|tsx|js|mjs|cjs|cs|go|rs|java|cpp|c|h):\d+(?::\d+)?|^\s*at\s+\S+|exit code\s*-?\d+|returned non-zero|expected .* (?:to be|got|received)|Traceback \(most recent call last\)/i;
const SAFE_MODE_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*\S+|Traceback \(most recent call last\):|(?:DROP|ALTER|CREATE)\s+TABLE\s+/i;
const NOISE_RE = /^\s*(?:\d+(?:\.\d+)?%|\[\s*\d+%\]|PASS\b|PASSED\b|ok\b|✓|✔|\.{3,}|-{3,}|={3,})\s*/;

function templateOf(line: string): string {
  return line.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

export function compressToolOutput(text: string, opts: CompressionOptions = {}): CompressionResult {
  const orig = String(text ?? "");
  const minChars = opts.minChars ?? 1500;
  const maxChars = opts.maxChars ?? 6000;
  const maxLines = opts.maxLines ?? 160;
  const collapseMin = opts.collapseTemplateMin ?? 5;
  const base: CompressionResult = {
    applied: false, safeMode: false, reason: "", originalChars: orig.length, compressedChars: orig.length, savedPct: 0,
    transforms: [], anchorsTotal: 0, anchorsKept: 0, droppedLines: 0, compressed: orig,
  };
  if (orig.length < minChars) return { ...base, reason: `below minChars (${orig.length} < ${minChars})` };
  if (SAFE_MODE_RE.test(orig)) return { ...base, safeMode: true, reason: "safe-mode pass-through (secret/PEM/SQL DDL/stack trace detected)" };
  // Structured JSON is left intact in this prototype (structural columnar compression is a separate research item).
  try {
    const trimmed = orig.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      JSON.parse(trimmed);
      return { ...base, safeMode: true, reason: "safe-mode pass-through (valid JSON output left intact for structural compressor)" };
    }
  } catch { /* not JSON */ }
  const transforms: string[] = [];
  let work = orig;
  const clean = work.replace(ANSI_RE, "");
  if (clean !== work) { transforms.push("strip-ansi"); work = clean; }
  const lines = work.split(/\r?\n/);
  const isSignal = lines.map((l) => SIGNAL_RE.test(l));
  const anchorsTotal = isSignal.filter(Boolean).length;
  const keep = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (!isSignal[i]) continue;
    keep[i] = true;
    if (i - 1 >= 0) keep[i - 1] = true;
    if (i + 1 < lines.length) keep[i + 1] = true;
  }
  // Collapse consecutive duplicate lines (anchor lines are never dropped; duplicates collapsed with a count marker).
  const out: string[] = [];
  let droppedLines = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const count = j - i;
    if (count >= 2 && line.trim().length > 0 && !isSignal[i]) {
      out.push(`${line}  [x${count}]`);
      transforms.push("collapse-consecutive-duplicates");
      droppedLines += count - 1;
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  // Collapse large clusters of identical-template noisy non-signal lines.
  const templateCounts = new Map<string, number>();
  const outLines = out;
  const outSignal = outLines.map((l) => SIGNAL_RE.test(l));
  for (let k = 0; k < outLines.length; k++) {
    if (outSignal[k]) continue;
    const t = templateOf(outLines[k]);
    if (t.length >= 8) templateCounts.set(t, (templateCounts.get(t) ?? 0) + 1);
  }
  const noisyTemplates = new Set(Array.from(templateCounts.entries()).filter(([, n]) => n >= collapseMin).map(([t]) => t));
  let collapsed: string[] = [];
  if (noisyTemplates.size) {
    const seen = new Map<string, number>();
    const totalByTemplate = new Map<string, number>();
    for (let k = 0; k < outLines.length; k++) {
      if (outSignal[k]) continue;
      const t = templateOf(outLines[k]);
      if (noisyTemplates.has(t)) totalByTemplate.set(t, (totalByTemplate.get(t) ?? 0) + 1);
    }
    const emittedMarker = new Map<string, boolean>();
    for (let k = 0; k < outLines.length; k++) {
      if (!outSignal[k]) {
        const t = templateOf(outLines[k]);
        if (noisyTemplates.has(t)) {
          const n = totalByTemplate.get(t) ?? 0;
          if (!emittedMarker.get(t)) {
            collapsed.push(outLines[k]);
            collapsed.push(`[... ${n - 1} similar non-signal line(s) omitted; template hash ${Math.abs(t.split("").reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7))} ...]`);
            emittedMarker.set(t, true);
            droppedLines += n - 1;
            transforms.push("collapse-repeated-template-noise");
            continue;
          }
          continue;
        }
      }
      collapsed.push(outLines[k]);
    }
  } else collapsed = outLines;
  // Enforce char/line budget: keep all signal lines (+ neighbours), then fill non-signal from head and tail.
  const signalIdx = collapsed.map((l) => SIGNAL_RE.test(l));
  let budgetChars = maxChars;
  const chosen = new Array<boolean>(collapsed.length).fill(false);
  for (let k = 0; k < collapsed.length; k++) {
    if (signalIdx[k]) { chosen[k] = true; budgetChars -= collapsed[k].length + 1; }
  }
  if (chosen.filter(Boolean).length > maxLines) {
    // too many signal lines: keep first/last signal lines within budget but never drop anchors -> gate will fail and revert if needed
  }
  // fill neighbours of signals first (only if budget allows)
  for (let k = 0; k < collapsed.length; k++) {
    if (!signalIdx[k]) continue;
    for (const d of [-1, 1]) {
      const q = k + d;
      if (q < 0 || q >= collapsed.length || chosen[q]) continue;
      const len = collapsed[q].length + 1;
      if (budgetChars - len >= 0) { chosen[q] = true; budgetChars -= len; }
    }
  }
  // fill from head then tail
  const tryFill = (k: number) => {
    if (chosen[k]) return;
    const len = collapsed[k].length + 1;
    if (budgetChars - len < 0) return;
    chosen[k] = true; budgetChars -= len;
  };
  for (let k = 0; k < collapsed.length; k++) tryFill(k);
  for (let k = collapsed.length - 1; k >= 0; k--) tryFill(k);
  let finalLines: string[] = [];
  for (let k = 0; k < collapsed.length; k++) {
    if (chosen[k]) finalLines.push(collapsed[k]);
    else { droppedLines += 1; transforms.push("budget-trim"); }
  }
  let compressed = finalLines.join("\n");
  // Anchor gate: every original SIGNAL line text must survive somewhere in compressed output.
  const signalTexts = lines.filter((l) => SIGNAL_RE.test(l) && l.trim().length > 0);
  const anchorsKept = signalTexts.filter((l) => compressed.includes(l.trim())).length;
  if (anchorsKept < anchorsTotal) {
    return { ...base, anchorsTotal, anchorsKept, transforms, droppedLines, reason: `anchor gate failed (${anchorsKept}/${anchorsTotal}); reverted to original` };
  }
  if (compressed.length >= orig.length) return { ...base, anchorsTotal, anchorsKept, transforms, droppedLines, reason: "no net char reduction; original kept" };
  const savedPct = Number((((orig.length - compressed.length) / orig.length) * 100).toFixed(2));
  return {
    applied: true, safeMode: false, reason: `compressed ${orig.length}->${compressed.length} chars with all ${anchorsTotal} signal anchors retained`,
    originalChars: orig.length, compressedChars: compressed.length, savedPct, transforms: Array.from(new Set(transforms)), anchorsTotal, anchorsKept, droppedLines, compressed,
  };
}
