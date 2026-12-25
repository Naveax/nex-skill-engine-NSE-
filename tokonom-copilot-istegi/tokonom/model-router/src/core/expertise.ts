/**
 * V8 expertise matrix: real measured per-model / per-variant performance by category and difficulty,
 * plus operational reliability, latency and token profile. Read-only; never edits runs.
 * `includeHoldout` defaults to true for reporting; routing/cascade learning callers must pass false.
 */
export interface ExpertiseBucket {
  n: number;
  successes: number;
  passRate: number | null;
  operationalIncidents: number;
}

export interface ExpertiseRow {
  key: string;
  model: string;
  providerID: string;
  modelID: string;
  variant: string | null;
  free: boolean;
  n: number;
  successes: number;
  passRate: number | null;
  wilson95: [number, number];
  operationalIncidents: number;
  incidentRate: number | null;
  avgDurationMs: number;
  listPriceCostUsd: number;
  costPerSuccessUsd: number | null;
  avgTokens: { input: number; output: number; reasoning: number; cacheRead: number };
  cacheReadRatio: number;
  categories: Record<string, ExpertiseBucket>;
  difficulties: Record<string, ExpertiseBucket>;
  lastRunAt: number | null;
}

export interface ExpertiseReport {
  generatedAt: string;
  includeHoldout: boolean;
  rows: ExpertiseRow[];
  byCategory: Record<string, { best: string | null; rows: Array<{ key: string; n: number; passRate: number | null; successes: number }> }>;
  difficultyFrontier: Record<string, { freeBest: string | null; paidBest: string | null; rows: Array<{ key: string; n: number; passRate: number | null; free: boolean }> }>;
  notes: string[];
}

export function wilsonInterval(successes: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 0];
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (center - margin) / denom), Math.min(1, (center + margin) / denom)];
}

export function buildExpertiseReport(store: { db: { all: <T = any>(sql: string, params?: any[]) => T[] }; getModel: (p: string, m: string) => any }, opts: { includeHoldout?: boolean } = {}): ExpertiseReport {
  const includeHoldout = opts.includeHoldout !== false;
  const rowsDb = store.db.all<any>(
    `SELECT provider_id, model_id, variant, category, difficulty, success, cost_usd, error_class, duration_ms, meta_json, tokens_input, tokens_output, tokens_reasoning, cache_read, cache_write, created_at
     FROM runs WHERE verified = 1 AND source = 'benchmark' AND source NOT LIKE 'v7_aborted%' ${includeHoldout ? "" : "AND COALESCE(split,'') != 'holdout'"} ORDER BY id`,
  );
  const map = new Map<string, ExpertiseRow & { _durSum: number; _cat: Record<string, { n: number; s: number; op: number }>; _diff: Record<string, { n: number; s: number; op: number }> }>();
  for (const r of rowsDb) {
    let meta: any = {};
    try { meta = JSON.parse(r.meta_json ?? "{}"); } catch {}
    const entry = store.getModel(r.provider_id, r.model_id);
    const free = !!entry?.free;
    const variant = r.variant ?? null;
    const key = `${r.provider_id}/${r.model_id}${variant ? "#" + variant : ""}`;
    const cur = map.get(key) ?? {
      key, model: `${r.provider_id}/${r.model_id}`, providerID: r.provider_id, modelID: r.model_id, variant, free,
      n: 0, successes: 0, passRate: null, wilson95: [0, 0] as [number, number], operationalIncidents: 0, incidentRate: null,
      avgDurationMs: 0, listPriceCostUsd: 0, costPerSuccessUsd: null,
      avgTokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, cacheReadRatio: 0, categories: {}, difficulties: {}, lastRunAt: null,
      _durSum: 0, _cat: {}, _diff: {},
    };
    const ok = !!r.success;
    const opInc = meta.operationalIncident === true || r.error_class === "timeout" || r.error_class === "agent_error";
    cur.n += 1;
    if (ok) cur.successes += 1;
    if (opInc) cur.operationalIncidents += 1;
    cur._durSum += Number(r.duration_ms ?? 0);
    cur.listPriceCostUsd += Number(r.cost_usd ?? 0);
    cur.avgTokens.input += Number(r.tokens_input ?? 0);
    cur.avgTokens.output += Number(r.tokens_output ?? 0);
    cur.avgTokens.reasoning += Number(r.tokens_reasoning ?? 0);
    cur.avgTokens.cacheRead += Number(r.cache_read ?? 0);
    cur.lastRunAt = Math.max(cur.lastRunAt ?? 0, Number(r.created_at ?? 0));
    const cat = String(r.category ?? "unknown");
    const catMap = cur._cat as Record<string, { n: number; s: number; op: number }>;
    const c = catMap[cat] ?? { n: 0, s: 0, op: 0 };
    c.n += 1; if (ok) c.s += 1; if (opInc) c.op += 1; catMap[cat] = c;
    const diff = String(r.difficulty ?? "?");
    const diffMap = cur._diff as Record<string, { n: number; s: number; op: number }>;
    const d = diffMap[diff] ?? { n: 0, s: 0, op: 0 };
    d.n += 1; if (ok) d.s += 1; if (opInc) d.op += 1; diffMap[diff] = d;
    map.set(key, cur);
  }
  const rows: ExpertiseRow[] = [];
  for (const m of map.values()) {
    const promptTokens = m.avgTokens.input + m.avgTokens.cacheRead;
    const { _durSum, _cat, _diff, ...base } = m;
    base.passRate = m.n > 0 ? m.successes / m.n : null;
    base.wilson95 = wilsonInterval(m.successes, m.n);
    base.incidentRate = m.n > 0 ? m.operationalIncidents / m.n : null;
    base.avgDurationMs = m.n > 0 ? Math.round(_durSum / m.n) : 0;
    base.costPerSuccessUsd = m.successes > 0 ? Number((m.listPriceCostUsd / m.successes).toFixed(6)) : null;
    base.avgTokens = { input: Math.round(m.avgTokens.input / m.n), output: Math.round(m.avgTokens.output / m.n), reasoning: Math.round(m.avgTokens.reasoning / m.n), cacheRead: Math.round(m.avgTokens.cacheRead / m.n) };
    base.cacheReadRatio = promptTokens > 0 ? Number((m.avgTokens.cacheRead / promptTokens).toFixed(4)) : 0;
    base.categories = Object.fromEntries(Object.entries(_cat).map(([k, v]) => [k, { n: v.n, successes: v.s, passRate: v.n ? v.s / v.n : null, operationalIncidents: v.op }]));
    base.difficulties = Object.fromEntries(Object.entries(_diff).map(([k, v]) => [k, { n: v.n, successes: v.s, passRate: v.n ? v.s / v.n : null, operationalIncidents: v.op }]));
    rows.push(base);
  }
  rows.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));

  const byCategory: ExpertiseReport["byCategory"] = {};
  const cats = new Set<string>();
  for (const r of rows) for (const c of Object.keys(r.categories)) cats.add(c);
  for (const c of Array.from(cats).sort()) {
    const list = rows.filter((r) => r.categories[c]?.n).map((r) => ({ key: r.key, n: r.categories[c].n, passRate: r.categories[c].passRate, successes: r.categories[c].successes }));
    list.sort((a, b) => b.n - a.n || (b.passRate ?? 0) - (a.passRate ?? 0));
    const best = list.filter((x) => x.n >= 2).sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0) || b.n - a.n)[0]?.key ?? null;
    byCategory[c] = { best, rows: list };
  }
  const difficultyFrontier: ExpertiseReport["difficultyFrontier"] = {};
  const diffs = new Set<string>();
  for (const r of rows) for (const d of Object.keys(r.difficulties)) diffs.add(d);
  for (const d of Array.from(diffs).sort()) {
    const list = rows.filter((r) => r.difficulties[d]?.n).map((r) => ({ key: r.key, n: r.difficulties[d].n, passRate: r.difficulties[d].passRate, free: r.free }));
    const freeBest = list.filter((x) => x.free && x.n >= 2).sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0) || b.n - a.n)[0]?.key ?? null;
    const paidBest = list.filter((x) => !x.free && x.n >= 2).sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0) || b.n - a.n)[0]?.key ?? null;
    difficultyFrontier[d] = { freeBest, paidBest, rows: list };
  }
  return {
    generatedAt: new Date().toISOString(), includeHoldout, rows, byCategory, difficultyFrontier,
    notes: [
      "Pass rate is raw verified hidden-verifier success over benchmark rows; Wilson 95% intervals are in wilson95 (small n => wide intervals).",
      includeHoldout ? "Includes holdout rows for reporting only; routing/cascade learning must use includeHoldout=false." : "Holdout excluded (learning-safe view).",
      "Operational incidents count timeout/agent_error even when the task still verified; they are not folded into pass rate.",
      "Free models have $0 list-price cost; token/cache profile still matters for latency and provider limits.",
    ],
  };
}
