import { openSqlite, type SqliteDriver } from "./sqlite.ts";
import { dbPath } from "./paths.ts";
import { nowMs, stableStringify, sha256 } from "./util.ts";
import type { ModelEntry, ModelRef, QuotaSnapshot } from "./types.ts";

export interface RunInput {
  source?: string;
  verified?: boolean;
  runGroup?: string;
  taskId?: string;
  split?: string;
  category?: string;
  difficulty?: number;
  providerID: string;
  modelID: string;
  variant?: string;
  success: boolean;
  evidence?: string;
  errorClass?: string;
  errorDetail?: string;
  tokensInput?: number;
  tokensOutput?: number;
  tokensReasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
  quotaDeltaRolling?: number | null;
  quotaDeltaWeekly?: number | null;
  quotaDeltaMonthly?: number | null;
  durationMs?: number;
  sessionID?: string;
  modelRevision?: string;
  repoSha?: string;
  failureSignature?: string;
  meta?: Record<string, unknown>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS models(
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
  free INTEGER NOT NULL DEFAULT 0, context INTEGER NOT NULL DEFAULT 0, max_output INTEGER NOT NULL DEFAULT 0,
  input_usd REAL NOT NULL DEFAULT 0, output_usd REAL NOT NULL DEFAULT 0, cache_read_usd REAL NOT NULL DEFAULT 0, cache_write_usd REAL NOT NULL DEFAULT 0,
  tiers_json TEXT NOT NULL DEFAULT '[]', variants_json TEXT NOT NULL DEFAULT '[]', modalities_json TEXT NOT NULL DEFAULT '[]',
  tools INTEGER NOT NULL DEFAULT 0, structured_output INTEGER NOT NULL DEFAULT 0, reasoning INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', enabled INTEGER NOT NULL DEFAULT 1, family TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '', policy_class TEXT NOT NULL DEFAULT 'unknown', policy_note TEXT NOT NULL DEFAULT '', policy_source TEXT NOT NULL DEFAULT '',
  revision TEXT NOT NULL DEFAULT '', revision_changed_at INTEGER,
  raw_json TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(provider_id, model_id));
CREATE TABLE IF NOT EXISTS catalog_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, source TEXT, count INTEGER, raw_json TEXT);
CREATE TABLE IF NOT EXISTS priors(provider_id TEXT NOT NULL, model_id TEXT NOT NULL, category TEXT NOT NULL, score REAL NOT NULL,
  uncertainty REAL NOT NULL DEFAULT 0.2, source TEXT, notes TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(provider_id, model_id, category));
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'benchmark', verified INTEGER NOT NULL DEFAULT 0,
  run_group TEXT, task_id TEXT, split TEXT, category TEXT, difficulty INTEGER, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT,
  success INTEGER NOT NULL, evidence TEXT, error_class TEXT, error_detail TEXT, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0,
  tokens_reasoning INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0, cache_write INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0,
  quota_delta_rolling REAL, quota_delta_weekly REAL, quota_delta_monthly REAL, duration_ms INTEGER, session_id TEXT,
  model_revision TEXT, repo_sha TEXT, failure_signature TEXT, meta_json TEXT);
CREATE INDEX IF NOT EXISTS idx_runs_model ON runs(provider_id, model_id, category, difficulty);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, split);
CREATE TABLE IF NOT EXISTS route_decisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, session_id TEXT, parent_session_id TEXT, agent TEXT, kind TEXT,
  category TEXT, difficulty INTEGER, privacy TEXT, mode TEXT, provider_id TEXT, model_id TEXT, variant TEXT,
  previous_model_json TEXT, outcome TEXT, reason TEXT, scores_json TEXT, quota_json TEXT, locked INTEGER NOT NULL DEFAULT 0,
  auto INTEGER NOT NULL DEFAULT 0, verified_switch INTEGER);
CREATE INDEX IF NOT EXISTS idx_dec_sess ON route_decisions(session_id, id);
CREATE TABLE IF NOT EXISTS session_state(session_id TEXT PRIMARY KEY, parent_id TEXT, project_dir TEXT, agent TEXT, privacy TEXT,
  last_decision_id INTEGER, last_switch_at INTEGER, last_model_json TEXT, last_prompt_kind TEXT, last_prompt_at INTEGER, updated_at INTEGER NOT NULL, meta_json TEXT);
CREATE TABLE IF NOT EXISTS locks(scope TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT, created_at INTEGER NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reservations(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  session_id TEXT, label TEXT, model_id TEXT, estimated_usd REAL NOT NULL, spent_usd REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS quota_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, rolling_pct REAL, weekly_pct REAL,
  monthly_pct REAL, rolling_reset INTEGER, weekly_reset INTEGER, monthly_reset INTEGER, limited INTEGER, source TEXT, raw_json TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, kind TEXT NOT NULL, session_id TEXT, project_dir TEXT, model TEXT, detail_json TEXT);
CREATE TABLE IF NOT EXISTS runtime_signals(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, session_id TEXT, agent TEXT,
  provider_id TEXT, model_id TEXT, variant TEXT, finish TEXT, tokens_json TEXT, duration_ms INTEGER, meta_json TEXT);
CREATE TABLE IF NOT EXISTS file_claims(path TEXT NOT NULL, session_id TEXT NOT NULL, agent TEXT, claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(path, session_id));
CREATE TABLE IF NOT EXISTS model_health(provider_id TEXT NOT NULL, model_id TEXT NOT NULL, until INTEGER NOT NULL, reason TEXT, hits INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(provider_id, model_id));
CREATE TABLE IF NOT EXISTS unique_solves(task_id TEXT NOT NULL, split TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT, created_at INTEGER NOT NULL, run_group TEXT,
  PRIMARY KEY(task_id, split, provider_id, model_id));
CREATE TABLE IF NOT EXISTS tool_reliability(provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT NOT NULL DEFAULT '', tool TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  PRIMARY KEY(provider_id, model_id, variant, tool));
CREATE TABLE IF NOT EXISTS runtime_outcomes(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, session_id TEXT, provider_id TEXT, model_id TEXT, variant TEXT,
  category TEXT, difficulty INTEGER, verified INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0, evidence TEXT, command_hash TEXT, meta_json TEXT);
CREATE TABLE IF NOT EXISTS worker_delegations(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, parent_session_id TEXT, worker_session_id TEXT, role TEXT,
  provider_id TEXT, model_id TEXT, variant TEXT, prompt_hash TEXT, description TEXT, status TEXT, error_class TEXT, duration_ms INTEGER,
  tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, evidence TEXT, meta_json TEXT);
CREATE INDEX IF NOT EXISTS idx_worker_parent ON worker_delegations(parent_session_id, id);
CREATE INDEX IF NOT EXISTS idx_worker_session ON worker_delegations(worker_session_id);
CREATE TABLE IF NOT EXISTS free_access_probes(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  variant TEXT, outcome TEXT NOT NULL, error_type TEXT, latency_ms INTEGER, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0,
  detail_json TEXT);
CREATE INDEX IF NOT EXISTS idx_free_probes_model ON free_access_probes(provider_id, model_id, id);
CREATE TABLE IF NOT EXISTS trajectory_steps(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, session_id TEXT NOT NULL, step_index INTEGER NOT NULL,
  first INTEGER NOT NULL DEFAULT 0, phase_category TEXT, phase_label TEXT, difficulty INTEGER, provider_id TEXT, model_id TEXT, variant TEXT,
  action TEXT, detail_json TEXT, duration_ms INTEGER);
CREATE INDEX IF NOT EXISTS idx_traj_session ON trajectory_steps(session_id, step_index, id);
CREATE TABLE IF NOT EXISTS adaptive_transitions(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, kind TEXT NOT NULL,
  session_id TEXT, from_state TEXT, to_state TEXT, reason TEXT, cost_usd REAL DEFAULT 0, snapshot_json TEXT, meta_json TEXT);
CREATE INDEX IF NOT EXISTS idx_adaptive_trans_kind ON adaptive_transitions(kind, id);
CREATE TABLE IF NOT EXISTS optimization_decisions(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, session_id TEXT,
  model_key TEXT NOT NULL, variant TEXT, category TEXT, difficulty INTEGER, context_tokens INTEGER, work_mode TEXT,
  tool_output_chars INTEGER, session_turns INTEGER, profile TEXT, policy_key TEXT, plan_json TEXT, reason TEXT);
CREATE INDEX IF NOT EXISTS idx_opt_dec_model ON optimization_decisions(model_key, category, id);
CREATE TABLE IF NOT EXISTS optimization_outcomes(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, decision_id INTEGER,
  model_key TEXT NOT NULL, variant TEXT, category TEXT, difficulty INTEGER, policy_key TEXT, combo TEXT,
  verified INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0, cache_write INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0,
  duration_ms INTEGER, meta_json TEXT);
CREATE INDEX IF NOT EXISTS idx_opt_out_model ON optimization_outcomes(model_key, variant, category, policy_key);
`;

const MIGRATIONS: string[] = [
  "ALTER TABLE models ADD COLUMN revision TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE models ADD COLUMN revision_changed_at INTEGER",
  "ALTER TABLE route_decisions ADD COLUMN latency_ms INTEGER",
  "ALTER TABLE route_decisions ADD COLUMN meta_json TEXT",
  "ALTER TABLE runs ADD COLUMN failure_signature TEXT",
];

function bool(v: unknown): boolean {
  return !!Number(v);
}

export class RouterStore {
  readonly db: SqliteDriver;

  constructor(db: SqliteDriver) {
    this.db = db;
    this.db.exec(SCHEMA);
    for (const sql of MIGRATIONS) {
      try {
        this.db.exec(sql);
      } catch {
        /* column already exists */
      }
    }
  }

  static async open(path: string = dbPath()): Promise<RouterStore> {
    const driver = await openSqlite(path);
    return new RouterStore(driver);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  // ---- meta ----
  metaGet(key: string): string | undefined {
    return this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])?.value;
  }
  metaSet(key: string, value: string): void {
    this.db.run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
  }

  // ---- models ----
  upsertModel(m: ModelEntry): void {
    const old = this.db.get<any>("SELECT revision FROM models WHERE provider_id = ? AND model_id = ?", [m.providerID, m.modelID]);
    const revision = m.revision || "";
    const changedAt = old && old.revision && revision && old.revision !== revision ? nowMs() : old?.revision_changed_at ?? null;
    this.db.run(
      `INSERT INTO models(provider_id, model_id, name, free, context, max_output, input_usd, output_usd, cache_read_usd, cache_write_usd,
        tiers_json, variants_json, modalities_json, tools, structured_output, reasoning, status, enabled, family, description,
        policy_class, policy_note, policy_source, revision, revision_changed_at, raw_json, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(provider_id, model_id) DO UPDATE SET
         name=excluded.name, free=excluded.free, context=excluded.context, max_output=excluded.max_output,
         input_usd=excluded.input_usd, output_usd=excluded.output_usd, cache_read_usd=excluded.cache_read_usd, cache_write_usd=excluded.cache_write_usd,
         tiers_json=excluded.tiers_json, variants_json=excluded.variants_json, modalities_json=excluded.modalities_json, tools=excluded.tools,
         structured_output=excluded.structured_output, reasoning=excluded.reasoning, status=excluded.status, enabled=excluded.enabled,
         family=excluded.family, description=excluded.description, policy_class=excluded.policy_class, policy_note=excluded.policy_note,
         policy_source=excluded.policy_source, revision=excluded.revision, revision_changed_at=excluded.revision_changed_at,
         raw_json=excluded.raw_json, updated_at=excluded.updated_at`,
      [
        m.providerID, m.modelID, m.name, m.free ? 1 : 0, m.context, m.maxOutput, m.input, m.output, m.cacheRead, m.cacheWrite,
        JSON.stringify(m.tiers ?? []), JSON.stringify(m.variants ?? []), JSON.stringify(m.modalities ?? []), m.tools ? 1 : 0,
        m.structuredOutput ? 1 : 0, m.reasoning ? 1 : 0, m.status, m.enabled ? 1 : 0, m.family ?? "", m.description ?? "",
        m.policyClass, m.policyNote ?? "", m.policySource ?? "", revision, changedAt, JSON.stringify(m.raw ?? null), nowMs(),
      ],
    );
  }

  upsertModels(models: ModelEntry[]): void {
    this.transaction(() => {
      for (const m of models) this.upsertModel(m);
    });
  }

  listModels(providerID?: string): ModelEntry[] {
    const rows = providerID
      ? this.db.all<any>("SELECT * FROM models WHERE provider_id = ? ORDER BY provider_id, input_usd, model_id", [providerID])
      : this.db.all<any>("SELECT * FROM models ORDER BY provider_id, input_usd, model_id");
    return rows.map((r) => this.rowToModel(r));
  }

  getModel(providerID: string, modelID: string): ModelEntry | undefined {
    const r = this.db.get<any>("SELECT * FROM models WHERE provider_id = ? AND model_id = ?", [providerID, modelID]);
    return r ? this.rowToModel(r) : undefined;
  }

  deleteModelsNotIn(providerID: string, keep: string[]): void {
    const existing = this.listModels(providerID);
    for (const m of existing) {
      if (!keep.includes(m.modelID)) this.db.run("DELETE FROM models WHERE provider_id = ? AND model_id = ?", [providerID, m.modelID]);
    }
  }

  private rowToModel(r: any): ModelEntry {
    return {
      providerID: r.provider_id,
      modelID: r.model_id,
      name: r.name,
      free: bool(r.free),
      context: Number(r.context),
      maxOutput: Number(r.max_output),
      input: Number(r.input_usd),
      output: Number(r.output_usd),
      cacheRead: Number(r.cache_read_usd),
      cacheWrite: Number(r.cache_write_usd),
      tiers: JSON.parse(r.tiers_json || "[]"),
      variants: JSON.parse(r.variants_json || "[]"),
      modalities: JSON.parse(r.modalities_json || "[]"),
      tools: bool(r.tools),
      structuredOutput: bool(r.structured_output),
      reasoning: bool(r.reasoning),
      status: r.status,
      enabled: bool(r.enabled),
      family: r.family ?? "",
      description: r.description ?? "",
      policyClass: r.policy_class as ModelEntry["policyClass"],
      policyNote: r.policy_note ?? "",
      policySource: r.policy_source ?? "",
      revision: r.revision ?? "",
      raw: r.raw_json ? JSON.parse(r.raw_json) : undefined,
    };
  }

  saveCatalogSnapshot(count: number, rawJson: string, source = "live"): void {
    this.db.run("INSERT INTO catalog_snapshots(created_at, source, count, raw_json) VALUES(?,?,?,?)", [nowMs(), source, count, rawJson]);
  }
  lastCatalogSnapshot(): { createdAt: number; source: string; count: number } | undefined {
    const r = this.db.get<any>("SELECT created_at, source, count FROM catalog_snapshots ORDER BY id DESC LIMIT 1");
    return r ? { createdAt: Number(r.created_at), source: r.source, count: Number(r.count) } : undefined;
  }

  // ---- priors ----
  upsertPrior(providerID: string, modelID: string, category: string, score: number, uncertainty: number, source: string, notes: string): void {
    this.db.run(
      `INSERT INTO priors(provider_id, model_id, category, score, uncertainty, source, notes, updated_at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(provider_id, model_id, category) DO UPDATE SET score=excluded.score, uncertainty=excluded.uncertainty, source=excluded.source, notes=excluded.notes, updated_at=excluded.updated_at`,
      [providerID, modelID, category, score, uncertainty, source, notes, nowMs()],
    );
  }
  getPrior(providerID: string, modelID: string, category: string): { score: number; uncertainty: number; source: string; notes: string } | undefined {
    const r = this.db.get<any>("SELECT score, uncertainty, source, notes FROM priors WHERE provider_id = ? AND model_id = ? AND category = ?", [providerID, modelID, category]);
    return r ? { score: Number(r.score), uncertainty: Number(r.uncertainty), source: r.source ?? "", notes: r.notes ?? "" } : undefined;
  }

  // ---- settings ----
  getSetting<T = any>(key: string, fallback?: T): T {
    const r = this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [key]);
    if (!r) return fallback as T;
    try {
      return JSON.parse(r.value) as T;
    } catch {
      return fallback as T;
    }
  }
  setSetting(key: string, value: unknown): void {
    this.db.run("INSERT INTO settings(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [key, JSON.stringify(value), nowMs()]);
  }
  deleteSetting(key: string): void {
    this.db.run("DELETE FROM settings WHERE key = ?", [key]);
  }

  // ---- locks ----
  setLock(scope: string, ref: ModelRef, reason = ""): void {
    this.db.run(
      "INSERT INTO locks(scope, provider_id, model_id, variant, created_at, reason) VALUES(?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET provider_id=excluded.provider_id, model_id=excluded.model_id, variant=excluded.variant, created_at=excluded.created_at, reason=excluded.reason",
      [scope, ref.providerID, ref.id, ref.variant ?? null, nowMs(), reason],
    );
  }
  getLock(scope: string): { ref: ModelRef; createdAt: number; reason: string } | undefined {
    const r = this.db.get<any>("SELECT provider_id, model_id, variant, created_at, reason FROM locks WHERE scope = ?", [scope]);
    if (!r) return undefined;
    return { ref: { providerID: r.provider_id, id: r.model_id, ...(r.variant ? { variant: r.variant } : {}) }, createdAt: Number(r.created_at), reason: r.reason ?? "" };
  }
  clearLock(scope: string): boolean {
    const before = this.db.get<any>("SELECT scope FROM locks WHERE scope = ?", [scope]);
    this.db.run("DELETE FROM locks WHERE scope = ?", [scope]);
    return !!before;
  }
  listLocks(): Array<{ scope: string; ref: ModelRef; createdAt: number; reason: string }> {
    return this.db.all<any>("SELECT * FROM locks ORDER BY created_at").map((r) => ({
      scope: r.scope,
      ref: { providerID: r.provider_id, id: r.model_id, ...(r.variant ? { variant: r.variant } : {}) },
      createdAt: Number(r.created_at),
      reason: r.reason ?? "",
    }));
  }

  // ---- decisions ----
  insertDecision(d: {
    sessionID?: string; parentSessionID?: string; agent?: string; kind: string; category?: string; difficulty?: number; privacy?: string;
    mode?: string; model?: ModelRef | null; previous?: ModelRef | null; outcome?: string; reason?: string; scores?: unknown; quota?: unknown;
    locked?: boolean; auto?: boolean; verifiedSwitch?: boolean | null; latencyMs?: number | null;
  }): number {
    const r = this.db.run(
      `INSERT INTO route_decisions(created_at, session_id, parent_session_id, agent, kind, category, difficulty, privacy, mode,
        provider_id, model_id, variant, previous_model_json, outcome, reason, scores_json, quota_json, locked, auto, verified_switch, latency_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        nowMs(), d.sessionID ?? null, d.parentSessionID ?? null, d.agent ?? null, d.kind, d.category ?? null, d.difficulty ?? null,
        d.privacy ?? null, d.mode ?? null, d.model?.providerID ?? null, d.model?.id ?? null, d.model?.variant ?? null,
        d.previous ? JSON.stringify(d.previous) : null, d.outcome ?? null, d.reason ?? null, JSON.stringify(d.scores ?? null),
        JSON.stringify(d.quota ?? null), d.locked ? 1 : 0, d.auto ? 1 : 0, d.verifiedSwitch === null || d.verifiedSwitch === undefined ? null : d.verifiedSwitch ? 1 : 0,
        d.latencyMs ?? null,
      ],
    );
    return r.lastInsertRowid;
  }
  updateDecision(id: number, patch: { outcome?: string; actual?: ModelRef | null; verifiedSwitch?: boolean; reason?: string }): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.outcome !== undefined) { sets.push("outcome = ?"); params.push(patch.outcome); }
    if (patch.actual !== undefined) { sets.push("provider_id = ?", "model_id = ?", "variant = ?"); params.push(patch.actual?.providerID ?? null, patch.actual?.id ?? null, patch.actual?.variant ?? null); }
    if (patch.verifiedSwitch !== undefined) { sets.push("verified_switch = ?"); params.push(patch.verifiedSwitch ? 1 : 0); }
    if (patch.reason !== undefined) { sets.push("reason = ?"); params.push(patch.reason); }
    if (!sets.length) return;
    params.push(id);
    this.db.run(`UPDATE route_decisions SET ${sets.join(", ")} WHERE id = ?`, params);
  }
  lastDecision(sessionID: string): any | undefined {
    return this.db.get<any>("SELECT * FROM route_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 1", [sessionID]);
  }
  /** Latest primary routing decision for a session (ignores auxiliary title/summary/compaction rows). */
  lastPrimaryDecision(sessionID: string): any | undefined {
    return this.db.get<any>("SELECT * FROM route_decisions WHERE session_id = ? AND kind = 'primary' ORDER BY id DESC LIMIT 1", [sessionID]);
  }
  recentDecisions(limit = 20): any[] {
    return this.db.all<any>("SELECT * FROM route_decisions ORDER BY id DESC LIMIT ?", [limit]);
  }

  // ---- session state ----
  getSessionState(sessionID: string): any | undefined {
    return this.db.get<any>("SELECT * FROM session_state WHERE session_id = ?", [sessionID]);
  }
  upsertSessionState(sessionID: string, patch: Record<string, unknown>): void {
    const cur = this.getSessionState(sessionID);
    const cols = ["parent_id", "project_dir", "agent", "privacy", "last_decision_id", "last_switch_at", "last_model_json", "last_prompt_kind", "last_prompt_at", "meta_json"];
    const map: Record<string, unknown> = {
      parent_id: cur?.parent_id ?? null, project_dir: cur?.project_dir ?? null, agent: cur?.agent ?? null, privacy: cur?.privacy ?? null,
      last_decision_id: cur?.last_decision_id ?? null, last_switch_at: cur?.last_switch_at ?? null, last_model_json: cur?.last_model_json ?? null,
      last_prompt_kind: cur?.last_prompt_kind ?? null, last_prompt_at: cur?.last_prompt_at ?? null, meta_json: cur?.meta_json ?? null,
    };
    for (const [k, v] of Object.entries(patch)) {
      if (k === "lastModel") map.last_model_json = v ? JSON.stringify(v) : null;
      else if (k === "meta") map.meta_json = v ? JSON.stringify(v) : null;
      else if (cols.includes(k)) map[k] = v;
    }
    const vals = cols.map((c) => map[c] ?? null);
    this.db.run(
      `INSERT INTO session_state(session_id, parent_id, project_dir, agent, privacy, last_decision_id, last_switch_at, last_model_json, last_prompt_kind, last_prompt_at, meta_json, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET parent_id=excluded.parent_id, project_dir=excluded.project_dir, agent=excluded.agent, privacy=excluded.privacy,
         last_decision_id=excluded.last_decision_id, last_switch_at=excluded.last_switch_at, last_model_json=excluded.last_model_json,
         last_prompt_kind=excluded.last_prompt_kind, last_prompt_at=excluded.last_prompt_at, meta_json=excluded.meta_json, updated_at=excluded.updated_at`,
      [sessionID, ...vals, nowMs()],
    );
  }

  // ---- runs ----
  insertRun(r: RunInput): number {
    const res = this.db.run(
      `INSERT INTO runs(created_at, source, verified, run_group, task_id, split, category, difficulty, provider_id, model_id, variant, success, evidence,
        error_class, error_detail, tokens_input, tokens_output, tokens_reasoning, cache_read, cache_write, cost_usd, quota_delta_rolling, quota_delta_weekly,
        quota_delta_monthly, duration_ms, session_id, model_revision, repo_sha, failure_signature, meta_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        nowMs(), r.source ?? "benchmark", r.verified === false ? 0 : 1, r.runGroup ?? null, r.taskId ?? null, r.split ?? null, r.category ?? null,
        r.difficulty ?? null, r.providerID, r.modelID, r.variant ?? null, r.success ? 1 : 0, r.evidence ?? null, r.errorClass ?? null, r.errorDetail ?? null,
        r.tokensInput ?? 0, r.tokensOutput ?? 0, r.tokensReasoning ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0, r.costUsd ?? 0,
        r.quotaDeltaRolling ?? null, r.quotaDeltaWeekly ?? null, r.quotaDeltaMonthly ?? null, r.durationMs ?? null, r.sessionID ?? null,
        r.modelRevision ?? null, r.repoSha ?? null, r.failureSignature ?? null, r.meta ? JSON.stringify(r.meta) : null,
      ],
    );
    return res.lastInsertRowid;
  }

  listRuns(filter: { providerID?: string; modelID?: string; variant?: string; category?: string; difficulty?: number; split?: string; taskId?: string; source?: string; verified?: boolean; since?: number; limit?: number; runGroup?: string } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    const eq: Array<[string, unknown]> = [
      ["provider_id", filter.providerID], ["model_id", filter.modelID], ["variant", filter.variant], ["category", filter.category],
      ["split", filter.split], ["task_id", filter.taskId], ["source", filter.source], ["run_group", filter.runGroup],
    ];
    for (const [col, val] of eq) if (val !== undefined) { where.push(`${col} = ?`); params.push(val); }
    if (filter.difficulty !== undefined) { where.push("difficulty = ?"); params.push(filter.difficulty); }
    if (filter.verified !== undefined) { where.push("verified = ?"); params.push(filter.verified ? 1 : 0); }
    if (filter.since !== undefined) { where.push("created_at >= ?"); params.push(filter.since); }
    let sql = "SELECT * FROM runs" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC";
    if (filter.limit) { sql += " LIMIT ?"; params.push(filter.limit); }
    return this.db.all<any>(sql, params);
  }

  /**
   * Hierarchical, decayed statistics: exact variant+category+difficulty -> variant+category ->
   * category+difficulty -> category -> variant. No all-category fallback.
   * Runs from a different model revision and older runs are down-weighted (statistical decay),
   * and runtime-source runs carry less weight than deterministic benchmark runs.
   */
  stats(providerID: string, modelID: string, variant: string | undefined, category: string | undefined, difficulty: number | undefined, split?: string, opts: { includeHoldout?: boolean } = {}): { n: number; successes: number; avgCost: number; avgDuration: number; rawN: number; revisionMismatch: number } {
    const current = this.getModel(providerID, modelID);
    const settings = this.getSetting<any>("settings", {}) ?? {};
    const halfLifeDays = Number(settings.decayHalfLifeDays ?? 45) || 45;
    const mismatchWeight = Number(settings.revisionMismatchWeight ?? 0.15);
    const unknownRevisionWeight = Number(settings.unknownRevisionWeight ?? 0.5);
    const now = nowMs();
    let rows: any[];
    // V7 integrity: holdout benchmark rows must never influence router learning/scoring unless explicitly requested
    // (e.g. by a reporting/offline tool via includeHoldout or an explicit split filter).
    if (split) rows = this.db.all<any>("SELECT success, variant, category, difficulty, created_at, model_revision, source, cost_usd, duration_ms FROM runs WHERE provider_id = ? AND model_id = ? AND verified = 1 AND split = ? AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'", [providerID, modelID, split]);
    else if (opts.includeHoldout) rows = this.db.all<any>("SELECT success, variant, category, difficulty, created_at, model_revision, source, cost_usd, duration_ms FROM runs WHERE provider_id = ? AND model_id = ? AND verified = 1 AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'", [providerID, modelID]);
    else rows = this.db.all<any>("SELECT success, variant, category, difficulty, created_at, model_revision, source, cost_usd, duration_ms FROM runs WHERE provider_id = ? AND model_id = ? AND verified = 1 AND COALESCE(split,'') != 'holdout' AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'", [providerID, modelID]);
    if (!rows.length) return { n: 0, successes: 0, avgCost: 0, avgDuration: 0, rawN: 0, revisionMismatch: 0 };
    const levels: Array<(r: any) => boolean> = [];
    if (variant && category && difficulty !== undefined) levels.push((r) => r.variant === variant && r.category === category && r.difficulty === difficulty);
    if (variant && category) levels.push((r) => r.variant === variant && r.category === category);
    if (category && difficulty !== undefined) levels.push((r) => r.category === category && r.difficulty === difficulty);
    if (category) levels.push((r) => r.category === category);
    if (variant) levels.push((r) => r.variant === variant);
    // Deliberately no all-category fallback: verified runs in one category must not inflate unrelated categories.
    for (const pred of levels) {
      const subset = rows.filter(pred);
      if (!subset.length) continue;
      let n = 0, s = 0, cost = 0, dur = 0, mismatch = 0;
      for (const r of subset) {
        const ageDays = Math.max(0, (now - Number(r.created_at ?? now)) / 86_400_000);
        const decay = Math.pow(0.5, ageDays / halfLifeDays);
        let rev = 1;
        if (current?.revision) {
          if (!r.model_revision) rev = unknownRevisionWeight;
          else if (r.model_revision !== current.revision) { rev = mismatchWeight; mismatch++; }
        }
        const sourceWeight = r.source === "runtime" ? 0.35 : 1;
        const w = decay * rev * sourceWeight;
        n += w;
        if (r.success) s += w;
        cost += w * Number(r.cost_usd ?? 0);
        dur += w * Number(r.duration_ms ?? 0);
      }
      if (n > 0) return { n, successes: s, avgCost: cost / n, avgDuration: dur / n, rawN: subset.length, revisionMismatch: mismatch };
    }
    return { n: 0, successes: 0, avgCost: 0, avgDuration: 0, rawN: 0, revisionMismatch: 0 };
  }

  /**
   * Variant-exact evidence for joint model+effort selection. Unlike `stats`, this never borrows quality from
   * another reasoning variant of the same model; if the selected variant has no verified runs we return n=0
   * so scoring falls back to prior + effort alignment until measured.
   */
  variantStats(providerID: string, modelID: string, variant: string, category: string | undefined, difficulty: number | undefined, opts: { includeHoldout?: boolean } = {}): { n: number; successes: number; rawN: number } {
    const rows = opts.includeHoldout
      ? this.db.all<any>("SELECT success, category, difficulty, created_at, model_revision, source FROM runs WHERE provider_id = ? AND model_id = ? AND variant = ? AND verified = 1 AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'", [providerID, modelID, variant])
      : this.db.all<any>("SELECT success, category, difficulty, created_at, model_revision, source FROM runs WHERE provider_id = ? AND model_id = ? AND variant = ? AND verified = 1 AND COALESCE(split,'') != 'holdout' AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'", [providerID, modelID, variant]);
    if (!rows.length) return { n: 0, successes: 0, rawN: 0 };
    const current = this.getModel(providerID, modelID);
    const settings = this.getSetting<any>("settings", {}) ?? {};
    const halfLifeDays = Number(settings.decayHalfLifeDays ?? 45) || 45;
    const mismatchWeight = Number(settings.revisionMismatchWeight ?? 0.15);
    const unknownRevisionWeight = Number(settings.unknownRevisionWeight ?? 0.5);
    const now = nowMs();
    const levels: Array<(r: any) => boolean> = [];
    if (category && difficulty !== undefined) levels.push((r) => r.category === category && Number(r.difficulty) === Number(difficulty));
    if (category) levels.push((r) => r.category === category);
    for (const pred of levels) {
      const subset = rows.filter(pred);
      if (!subset.length) continue;
      let n = 0, s = 0;
      for (const r of subset) {
        const ageDays = Math.max(0, (now - Number(r.created_at ?? now)) / 86_400_000);
        const decay = Math.pow(0.5, ageDays / halfLifeDays);
        let rev = 1;
        if (current?.revision) {
          if (!r.model_revision) rev = unknownRevisionWeight;
          else if (r.model_revision !== current.revision) rev = mismatchWeight;
        }
        const w = decay * rev * (r.source === "runtime" ? 0.35 : 1);
        n += w;
        if (r.success) s += w;
      }
      if (n > 0) return { n, successes: s, rawN: subset.length };
    }
    return { n: 0, successes: 0, rawN: 0 };
  }

  /** Recompute unique solves for verified, non-operational benchmark runs. */
  recomputeUniqueSolves(filter: { split?: string; taskId?: string } = {}): number {
    const rows = this.db.all<any>("SELECT task_id, split, provider_id, model_id, variant, run_group, success, error_class FROM runs WHERE verified = 1 AND task_id IS NOT NULL AND source NOT LIKE 'v7_aborted%' AND source NOT LIKE 'v8_aborted%'");
    const groups = new Map<string, { taskId: string; split: string; models: Map<string, { success: boolean; variant?: string; runGroup?: string }> }>();
    for (const r of rows) {
      if (filter.split && r.split !== filter.split) continue;
      if (filter.taskId && r.task_id !== filter.taskId) continue;
      if (r.error_class === "timeout" || r.error_class === "agent_error") continue;
      const key = `${r.split ?? ""}:${r.task_id}`;
      const g = groups.get(key) ?? { taskId: r.task_id, split: r.split ?? "", models: new Map() };
      const mk = `${r.provider_id}/${r.model_id}`;
      const prev = g.models.get(mk);
      g.models.set(mk, { success: (prev?.success ?? false) || !!r.success, variant: r.variant ?? prev?.variant, runGroup: r.run_group ?? prev?.runGroup });
      groups.set(key, g);
    }
    this.transaction(() => {
      for (const g of groups.values()) {
        this.db.run("DELETE FROM unique_solves WHERE split = ? AND task_id = ?", [g.split, g.taskId]);
        if (g.models.size < 2) continue; // no comparison population
        const winners = Array.from(g.models.entries()).filter(([, v]) => v.success);
        if (winners.length !== 1) continue;
        const [mk, v] = winners[0];
        const slash = mk.indexOf("/");
        this.db.run("INSERT OR REPLACE INTO unique_solves(task_id, split, provider_id, model_id, variant, created_at, run_group) VALUES(?,?,?,?,?,?,?)", [g.taskId, g.split, mk.slice(0, slash), mk.slice(slash + 1), v.variant ?? null, nowMs(), v.runGroup ?? null]);
      }
    });
    return Array.from(groups.values()).filter((g) => {
      if (g.models.size < 2) return false;
      return Array.from(g.models.values()).filter((v) => v.success).length === 1;
    }).length;
  }

  listUniqueSolves(filter: { split?: string; providerID?: string; modelID?: string } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.split) { where.push("split = ?"); params.push(filter.split); }
    if (filter.providerID) { where.push("provider_id = ?"); params.push(filter.providerID); }
    if (filter.modelID) { where.push("model_id = ?"); params.push(filter.modelID); }
    return this.db.all<any>(`SELECT * FROM unique_solves${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY split, task_id`, params);
  }

  uniqueSolveCounts(split?: string, opts: { excludeHoldout?: boolean } = {}): Array<{ providerID: string; modelID: string; unique: number }> {
    const rows = split
      ? this.db.all<any>("SELECT provider_id, model_id, COUNT(*) AS n FROM unique_solves WHERE split = ? GROUP BY provider_id, model_id ORDER BY n DESC", [split])
      : opts.excludeHoldout
        ? this.db.all<any>("SELECT provider_id, model_id, COUNT(*) AS n FROM unique_solves WHERE COALESCE(split,'') != 'holdout' GROUP BY provider_id, model_id ORDER BY n DESC")
        : this.db.all<any>("SELECT provider_id, model_id, COUNT(*) AS n FROM unique_solves GROUP BY provider_id, model_id ORDER BY n DESC");
    return rows.map((r) => ({ providerID: r.provider_id, modelID: r.model_id, unique: Number(r.n) }));
  }

  // ---- tool reliability & runtime outcomes ----
  recordToolStats(providerID: string, modelID: string, variant: string | undefined, stats: Record<string, { calls: number; successes: number; errors: number }>): void {
    const v = variant ?? "";
    this.transaction(() => {
      for (const [tool, s] of Object.entries(stats)) {
        if (!s.calls) continue;
        this.db.run(
          `INSERT INTO tool_reliability(provider_id, model_id, variant, tool, calls, successes, errors, updated_at) VALUES(?,?,?,?,?,?,?,?)
           ON CONFLICT(provider_id, model_id, variant, tool) DO UPDATE SET calls = calls + excluded.calls, successes = successes + excluded.successes, errors = errors + excluded.errors, updated_at = excluded.updated_at`,
          [providerID, modelID, v, tool, s.calls, s.successes, s.errors, nowMs()],
        );
      }
    });
  }

  listToolReliability(filter: { providerID?: string; modelID?: string } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.providerID) { where.push("provider_id = ?"); params.push(filter.providerID); }
    if (filter.modelID) { where.push("model_id = ?"); params.push(filter.modelID); }
    return this.db.all<any>(`SELECT * FROM tool_reliability${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY provider_id, model_id, variant, tool`, params);
  }

  insertRuntimeOutcome(o: { sessionID?: string; providerID?: string; modelID?: string; variant?: string; category?: string; difficulty?: number; verified: boolean; success: boolean; evidence: string; commandHash?: string; meta?: unknown }): number {
    const r = this.db.run(
      "INSERT INTO runtime_outcomes(created_at, session_id, provider_id, model_id, variant, category, difficulty, verified, success, evidence, command_hash, meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [nowMs(), o.sessionID ?? null, o.providerID ?? null, o.modelID ?? null, o.variant ?? null, o.category ?? null, o.difficulty ?? null, o.verified ? 1 : 0, o.success ? 1 : 0, o.evidence, o.commandHash ?? null, JSON.stringify(o.meta ?? null)],
    );
    return r.lastInsertRowid;
  }

  /** Hash of the capability/pricing/limit shape; changes when a model revision is likely. */
  static computeRevision(m: Pick<ModelEntry, "context" | "maxOutput" | "input" | "output" | "cacheRead" | "cacheWrite" | "tiers" | "variants" | "modalities" | "tools" | "structuredOutput" | "reasoning" | "family">): string {
    return sha256(stableStringify({ c: m.context, o: m.maxOutput, i: m.input, ou: m.output, cr: m.cacheRead, cw: m.cacheWrite, t: m.tiers, v: m.variants, mod: m.modalities, tl: m.tools, so: m.structuredOutput, r: m.reasoning, f: m.family })).slice(0, 12);
  }

  revisionReport(): Array<{ providerID: string; modelID: string; revision: string; changedAt: number | null; runs: number; sameRevision: number; mismatch: number }> {
    return this.db.all<any>("SELECT provider_id, model_id, revision, revision_changed_at FROM models ORDER BY provider_id, model_id").map((m) => {
      const rows = this.db.all<any>("SELECT model_revision FROM runs WHERE provider_id = ? AND model_id = ? AND verified = 1", [m.provider_id, m.model_id]);
      let same = 0, mismatch = 0;
      for (const r of rows) {
        if (!r.model_revision) continue;
        if (r.model_revision === m.revision) same++;
        else mismatch++;
      }
      return { providerID: m.provider_id, modelID: m.model_id, revision: m.revision ?? "", changedAt: m.revision_changed_at ?? null, runs: rows.length, sameRevision: same, mismatch };
    });
  }

  deleteRuns(scope: "all" | "learned" | "benchmark" = "learned"): number {
    const before = Number(this.db.get<any>("SELECT COUNT(*) AS n FROM runs")?.n ?? 0);
    if (scope === "all") this.db.exec("DELETE FROM runs");
    else if (scope === "benchmark") this.db.run("DELETE FROM runs WHERE source = 'benchmark'");
    else this.db.run("DELETE FROM runs WHERE source NOT IN ('prior')");
    const after = Number(this.db.get<any>("SELECT COUNT(*) AS n FROM runs")?.n ?? 0);
    return before - after;
  }

  // ---- reservations ----
  reserve(input: { sessionID?: string; label: string; modelID?: string; estimatedUsd: number; ttlMs?: number; capUsd?: number }): { ok: boolean; id?: number; activeUsd: number } {
    const now = nowMs();
    const ttl = input.ttlMs ?? 120_000;
    return this.transaction(() => {
      this.db.run("DELETE FROM reservations WHERE expires_at < ?", [now]);
      const active = Number(this.db.get<any>("SELECT COALESCE(SUM(estimated_usd),0) AS s FROM reservations")?.s ?? 0);
      if (input.capUsd !== undefined && active + input.estimatedUsd > input.capUsd) return { ok: false, activeUsd: active };
      const r = this.db.run("INSERT INTO reservations(created_at, expires_at, session_id, label, model_id, estimated_usd) VALUES(?,?,?,?,?,?)", [now, now + ttl, input.sessionID ?? null, input.label, input.modelID ?? null, input.estimatedUsd]);
      return { ok: true, id: r.lastInsertRowid, activeUsd: active + input.estimatedUsd };
    });
  }
  releaseReservation(id: number): void {
    this.db.run("DELETE FROM reservations WHERE id = ?", [id]);
  }
  releaseReservationsForSession(sessionID: string): number {
    const r = this.db.run("DELETE FROM reservations WHERE session_id = ?", [sessionID]);
    return r.changes;
  }
  activeReservationTotal(): number {
    this.db.run("DELETE FROM reservations WHERE expires_at < ?", [nowMs()]);
    return Number(this.db.get<any>("SELECT COALESCE(SUM(estimated_usd),0) AS s FROM reservations")?.s ?? 0);
  }
  listReservations(): any[] {
    this.db.run("DELETE FROM reservations WHERE expires_at < ?", [nowMs()]);
    return this.db.all<any>("SELECT * FROM reservations ORDER BY id");
  }

  // ---- quota snapshots ----
  insertQuotaSnapshot(s: QuotaSnapshot): void {
    this.db.run(
      "INSERT INTO quota_snapshots(created_at, rolling_pct, weekly_pct, monthly_pct, rolling_reset, weekly_reset, monthly_reset, limited, source) VALUES(?,?,?,?,?,?,?,?,?)",
      [s.capturedAt, s.rolling.percent, s.weekly.percent, s.monthly.percent, s.rolling.resetsAt, s.weekly.resetsAt, s.monthly.resetsAt, s.rolling.limited || s.weekly.limited || s.monthly.limited ? 1 : 0, s.source],
    );
  }
  lastQuotaSnapshot(): QuotaSnapshot | undefined {
    const r = this.db.get<any>("SELECT * FROM quota_snapshots ORDER BY id DESC LIMIT 1");
    if (!r) return undefined;
    return {
      capturedAt: Number(r.created_at),
      rolling: { percent: Number(r.rolling_pct), limited: !!r.limited, resetsAt: Number(r.rolling_reset) },
      weekly: { percent: Number(r.weekly_pct), limited: !!r.limited, resetsAt: Number(r.weekly_reset) },
      monthly: { percent: Number(r.monthly_pct), limited: !!r.limited, resetsAt: Number(r.monthly_reset) },
      source: "cache",
    };
  }

  // ---- audit / signals / health / claims ----
  /** Recent stored quota snapshots (oldest first) for local burn-rate estimation; no LLM calls. */
  recentQuotaSnapshots(limit = 24): QuotaSnapshot[] {
    const rows = this.db.all<any>("SELECT * FROM quota_snapshots ORDER BY id DESC LIMIT ?", [Math.max(1, Math.min(500, limit))]);
    return rows.reverse().map((r) => ({
      capturedAt: Number(r.created_at),
      rolling: { percent: Number(r.rolling_pct ?? 0), limited: !!Number(r.limited ?? 0), resetsAt: Number(r.rolling_reset ?? 0) },
      weekly: { percent: Number(r.weekly_pct ?? 0), limited: !!Number(r.limited ?? 0), resetsAt: Number(r.weekly_reset ?? 0) },
      monthly: { percent: Number(r.monthly_pct ?? 0), limited: !!Number(r.limited ?? 0), resetsAt: Number(r.monthly_reset ?? 0) },
      source: r.source === "live" || r.source === "cache" ? r.source : "unavailable",
    }));
  }

  insertAdaptiveTransition(t: { kind: "mode" | "master" | "blocked" | "recovery"; sessionID?: string; fromState?: string | null; toState?: string | null; reason?: string; costUsd?: number; snapshot?: unknown; meta?: unknown }): number {
    const res = this.db.run(
      "INSERT INTO adaptive_transitions(created_at, kind, session_id, from_state, to_state, reason, cost_usd, snapshot_json, meta_json) VALUES(?,?,?,?,?,?,?,?,?)",
      [nowMs(), t.kind, t.sessionID ?? null, t.fromState ?? null, t.toState ?? null, (t.reason ?? "").slice(0, 1000), Number(t.costUsd ?? 0), t.snapshot ? JSON.stringify(t.snapshot) : null, t.meta ? JSON.stringify(t.meta) : null],
    );
    return res.lastInsertRowid;
  }

  listAdaptiveTransitions(filter: { kind?: string; sessionID?: string; limit?: number } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.kind) { where.push("kind = ?"); params.push(filter.kind); }
    if (filter.sessionID) { where.push("session_id = ?"); params.push(filter.sessionID); }
    const limit = Math.max(1, Math.min(1000, Number(filter.limit ?? 50)));
    return this.db.all<any>(`SELECT * FROM adaptive_transitions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, [...params, limit]);
  }

  /** Separate measured/estimated cost accounting for deterministic mode transitions and master switches. */
  adaptiveTransitionSummary(sinceMs = 0): { modeTransitions: number; modeCostUsd: number; masterSwitches: number; masterSwitchCostUsd: number; blockedEvents: number; recoveryEvents: number } {
    const rows = this.db.all<any>("SELECT kind, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM adaptive_transitions WHERE created_at >= ? GROUP BY kind", [sinceMs]);
    const by = new Map(rows.map((r) => [String(r.kind), { n: Number(r.n ?? 0), cost: Number(r.cost ?? 0) }]));
    return {
      modeTransitions: by.get("mode")?.n ?? 0,
      modeCostUsd: Math.round((by.get("mode")?.cost ?? 0) * 1e6) / 1e6,
      masterSwitches: by.get("master")?.n ?? 0,
      masterSwitchCostUsd: Math.round((by.get("master")?.cost ?? 0) * 1e6) / 1e6,
      blockedEvents: by.get("blocked")?.n ?? 0,
      recoveryEvents: by.get("recovery")?.n ?? 0,
    };
  }

  // ---- Tokonom / adaptive optimization controller learning (model+variant+opt policy+category) ----
  insertOptimizationDecision(d: { sessionID?: string; modelKey: string; variant?: string; category?: string; difficulty?: number; contextTokens?: number; workMode?: string; toolOutputChars?: number; sessionTurns?: number; profile?: string; policyKey: string; plan: unknown; reason?: string }): number {
    const r = this.db.run(
      `INSERT INTO optimization_decisions(created_at, session_id, model_key, variant, category, difficulty, context_tokens, work_mode, tool_output_chars, session_turns, profile, policy_key, plan_json, reason)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [nowMs(), d.sessionID ?? null, d.modelKey, d.variant ?? null, d.category ?? null, d.difficulty ?? null, d.contextTokens ?? 0, d.workMode ?? null, d.toolOutputChars ?? 0, d.sessionTurns ?? 0, d.profile ?? null, d.policyKey, JSON.stringify(d.plan ?? null), (d.reason ?? "").slice(0, 1000)],
    );
    return r.lastInsertRowid;
  }
  insertOptimizationOutcome(o: { decisionID?: number; modelKey: string; variant?: string; category?: string; difficulty?: number; policyKey: string; combo?: string; verified?: boolean; success: boolean; inputTokens?: number; outputTokens?: number; reasoningTokens?: number; cacheRead?: number; cacheWrite?: number; costUsd?: number; durationMs?: number; meta?: unknown }): number {
    const r = this.db.run(
      `INSERT INTO optimization_outcomes(created_at, decision_id, model_key, variant, category, difficulty, policy_key, combo, verified, success, input_tokens, output_tokens, reasoning_tokens, cache_read, cache_write, cost_usd, duration_ms, meta_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [nowMs(), o.decisionID ?? null, o.modelKey, o.variant ?? null, o.category ?? null, o.difficulty ?? null, o.policyKey, o.combo ?? o.policyKey, o.verified === false ? 0 : 1, o.success ? 1 : 0, o.inputTokens ?? 0, o.outputTokens ?? 0, o.reasoningTokens ?? 0, o.cacheRead ?? 0, o.cacheWrite ?? 0, o.costUsd ?? 0, o.durationMs ?? null, o.meta ? JSON.stringify(o.meta) : null],
    );
    return r.lastInsertRowid;
  }
  listOptimizationOutcomes(filter: { modelKey?: string; variant?: string; category?: string; policyKey?: string; verified?: boolean; limit?: number } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.modelKey) { where.push("model_key = ?"); params.push(filter.modelKey); }
    if (filter.variant !== undefined) { where.push("variant = ?"); params.push(filter.variant); }
    if (filter.category) { where.push("category = ?"); params.push(filter.category); }
    if (filter.policyKey) { where.push("policy_key = ?"); params.push(filter.policyKey); }
    if (filter.verified !== undefined) { where.push("verified = ?"); params.push(filter.verified ? 1 : 0); }
    const limit = Math.max(1, Math.min(5000, filter.limit ?? 1000));
    return this.db.all<any>(`SELECT * FROM optimization_outcomes ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, [...params, limit]);
  }
  optimizationSummary(): { decisions: number; outcomes: number; verifiedOutcomes: number; combos: Array<{ combo: string; n: number; successes: number; avgTokens: number; avgCostUsd: number }> } {
    const decisions = Number(this.db.get<any>("SELECT COUNT(*) AS n FROM optimization_decisions")?.n ?? 0);
    const outcomes = Number(this.db.get<any>("SELECT COUNT(*) AS n FROM optimization_outcomes")?.n ?? 0);
    const verifiedOutcomes = Number(this.db.get<any>("SELECT COUNT(*) AS n FROM optimization_outcomes WHERE verified = 1")?.n ?? 0);
    const combos = this.db.all<any>(
      `SELECT combo, COUNT(*) AS n, COALESCE(SUM(success),0) AS successes,
              COALESCE(AVG(input_tokens + output_tokens + reasoning_tokens + cache_read + cache_write),0) AS avgTokens,
              COALESCE(AVG(cost_usd),0) AS avgCostUsd
       FROM optimization_outcomes WHERE verified = 1 GROUP BY combo ORDER BY n DESC LIMIT 50`,
    ).map((r) => ({ combo: String(r.combo), n: Number(r.n), successes: Number(r.successes), avgTokens: Math.round(Number(r.avgTokens)), avgCostUsd: Number(r.avgCostUsd) }));
    return { decisions, outcomes, verifiedOutcomes, combos };
  }

  /** Reap expired leases and abandoned running worker rows (crash recovery). Idempotent. */
  reapStaleState(now = nowMs()): { claims: number; reservations: number; workers: number } {
    return this.transaction(() => {
      const claims = this.db.run("DELETE FROM file_claims WHERE expires_at <= ?", [now]).changes;
      const reservations = this.db.run("DELETE FROM reservations WHERE expires_at <= ?", [now]).changes;
      // A worker row still marked running after 30 minutes is abandoned (plugin crash / lost process).
      const workers = this.db.run("UPDATE worker_delegations SET status = 'abandoned', error_class = 'crash_recovery', evidence = COALESCE(evidence, 'stale running delegation reaped') WHERE status = 'running' AND created_at <= ?", [now - 30 * 60_000]).changes;
      return { claims, reservations, workers };
    });
  }

  audit(kind: string, detail: Record<string, unknown> = {}, sessionID?: string, projectDir?: string, model?: string): void {
    this.db.run("INSERT INTO audit(created_at, kind, session_id, project_dir, model, detail_json) VALUES(?,?,?,?,?,?)", [nowMs(), kind, sessionID ?? null, projectDir ?? null, model ?? null, JSON.stringify(detail)]);
  }
  recentAudit(limit = 20): any[] {
    return this.db.all<any>("SELECT * FROM audit ORDER BY id DESC LIMIT ?", [limit]);
  }
  insertRuntimeSignal(sig: { sessionID?: string; agent?: string; providerID?: string; modelID?: string; variant?: string; finish?: string; tokens?: unknown; durationMs?: number; meta?: unknown }): void {
    this.db.run("INSERT INTO runtime_signals(created_at, session_id, agent, provider_id, model_id, variant, finish, tokens_json, duration_ms, meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
      [nowMs(), sig.sessionID ?? null, sig.agent ?? null, sig.providerID ?? null, sig.modelID ?? null, sig.variant ?? null, sig.finish ?? null, JSON.stringify(sig.tokens ?? null), sig.durationMs ?? null, JSON.stringify(sig.meta ?? null)]);
  }
  setModelHealth(providerID: string, modelID: string, until: number, reason: string): void {
    this.db.run(
      "INSERT INTO model_health(provider_id, model_id, until, reason, hits) VALUES(?,?,?,?,1) ON CONFLICT(provider_id, model_id) DO UPDATE SET until=excluded.until, reason=excluded.reason, hits=model_health.hits+1",
      [providerID, modelID, until, reason],
    );
  }
  isModelUnhealthy(providerID: string, modelID: string, now = nowMs()): boolean {
    const r = this.db.get<any>("SELECT until FROM model_health WHERE provider_id = ? AND model_id = ?", [providerID, modelID]);
    return !!r && Number(r.until) > now;
  }
  clearModelHealth(providerID: string, modelID: string): void {
    this.db.run("DELETE FROM model_health WHERE provider_id = ? AND model_id = ?", [providerID, modelID]);
  }
  listModelHealth(now = nowMs()): any[] {
    return this.db.all<any>("SELECT * FROM model_health WHERE until > ?", [now]);
  }
  claimFile(path: string, sessionID: string, agent: string | undefined, ttlMs = 120_000): { ok: boolean; owner?: string } {
    const now = nowMs();
    return this.transaction(() => {
      this.db.run("DELETE FROM file_claims WHERE expires_at < ? OR session_id = ?", [now, sessionID]);
      const other = this.db.get<any>("SELECT session_id FROM file_claims WHERE path = ? AND session_id <> ? LIMIT 1", [path, sessionID]);
      if (other) return { ok: false, owner: other.session_id };
      this.db.run("INSERT INTO file_claims(path, session_id, agent, claimed_at, expires_at) VALUES(?,?,?,?,?) ON CONFLICT(path, session_id) DO UPDATE SET claimed_at=excluded.claimed_at, expires_at=excluded.expires_at", [path, sessionID, agent ?? null, now, now + ttlMs]);
      return { ok: true };
    });
  }
  releaseClaimsForSession(sessionID: string): number {
    return this.db.run("DELETE FROM file_claims WHERE session_id = ?", [sessionID]).changes;
  }

  // ---- worker delegations (isolated cross-provider worker sessions; parent session stays unchanged) ----
  insertWorkerDelegation(d: { parentSessionID?: string; workerSessionID?: string; role: string; providerID?: string; modelID?: string; variant?: string; promptHash?: string; description?: string; status: string; errorClass?: string; durationMs?: number; tokensInput?: number; tokensOutput?: number; evidence?: string; meta?: unknown }): number {
    const r = this.db.run(
      `INSERT INTO worker_delegations(created_at, parent_session_id, worker_session_id, role, provider_id, model_id, variant, prompt_hash, description, status, error_class, duration_ms, tokens_input, tokens_output, evidence, meta_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [nowMs(), d.parentSessionID ?? null, d.workerSessionID ?? null, d.role, d.providerID ?? null, d.modelID ?? null, d.variant ?? null, d.promptHash ?? null, d.description ?? null, d.status, d.errorClass ?? null, d.durationMs ?? null, d.tokensInput ?? 0, d.tokensOutput ?? 0, d.evidence ?? null, d.meta ? JSON.stringify(d.meta) : null],
    );
    return r.lastInsertRowid;
  }
  updateWorkerDelegation(id: number, patch: { status?: string; errorClass?: string; durationMs?: number; tokensInput?: number; tokensOutput?: number; evidence?: string; workerSessionID?: string; meta?: unknown }): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    const col: Record<string, string> = { status: "status", errorClass: "error_class", durationMs: "duration_ms", tokensInput: "tokens_input", tokensOutput: "tokens_output", evidence: "evidence", workerSessionID: "worker_session_id" };
    for (const [k, c] of Object.entries(col)) {
      const v = (patch as any)[k];
      if (v !== undefined) { sets.push(`${c} = ?`); params.push(v); }
    }
    if (patch.meta !== undefined) { sets.push("meta_json = ?"); params.push(JSON.stringify(patch.meta)); }
    if (!sets.length) return;
    params.push(id);
    this.db.run(`UPDATE worker_delegations SET ${sets.join(", ")} WHERE id = ?`, params);
  }
  listWorkerDelegations(filter: { parentSessionID?: string; workerSessionID?: string; limit?: number } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.parentSessionID) { where.push("parent_session_id = ?"); params.push(filter.parentSessionID); }
    if (filter.workerSessionID) { where.push("worker_session_id = ?"); params.push(filter.workerSessionID); }
    let sql = "SELECT * FROM worker_delegations" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC";
    if (filter.limit) { sql += " LIMIT ?"; params.push(filter.limit); }
    return this.db.all<any>(sql, params);
  }
  isWorkerSession(sessionID: string): boolean {
    if (!sessionID) return false;
    return !!this.db.get<any>("SELECT id FROM worker_delegations WHERE worker_session_id = ? LIMIT 1", [sessionID]);
  }

  // ---- free-model accessibility probes ----
  insertFreeProbe(p: { providerID: string; modelID: string; variant?: string; outcome: string; errorType?: string; latencyMs?: number; tokensInput?: number; tokensOutput?: number; costUsd?: number; detail?: unknown }): number {
    const r = this.db.run(
      "INSERT INTO free_access_probes(created_at, provider_id, model_id, variant, outcome, error_type, latency_ms, tokens_input, tokens_output, cost_usd, detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      [nowMs(), p.providerID, p.modelID, p.variant ?? null, p.outcome, p.errorType ?? null, p.latencyMs ?? null, p.tokensInput ?? 0, p.tokensOutput ?? 0, p.costUsd ?? 0, p.detail ? JSON.stringify(p.detail) : null],
    );
    return r.lastInsertRowid;
  }
  listFreeProbes(filter: { providerID?: string; modelID?: string; limit?: number } = {}): any[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.providerID) { where.push("provider_id = ?"); params.push(filter.providerID); }
    if (filter.modelID) { where.push("model_id = ?"); params.push(filter.modelID); }
    let sql = "SELECT * FROM free_access_probes" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC";
    sql += " LIMIT ?";
    params.push(Math.min(filter.limit ?? 100, 500));
    return this.db.all<any>(sql, params);
  }

  // ---- trajectory telemetry (step-level phase inference) ----
  insertTrajectoryStep(s: { sessionID: string; stepIndex: number; first?: boolean; phaseCategory?: string; phaseLabel?: string; difficulty?: number; providerID?: string; modelID?: string; variant?: string; action?: string; detail?: unknown; durationMs?: number }): number {
    const r = this.db.run(
      "INSERT INTO trajectory_steps(created_at, session_id, step_index, first, phase_category, phase_label, difficulty, provider_id, model_id, variant, action, detail_json, duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [nowMs(), s.sessionID, s.stepIndex, s.first ? 1 : 0, s.phaseCategory ?? null, s.phaseLabel ?? null, s.difficulty ?? null, s.providerID ?? null, s.modelID ?? null, s.variant ?? null, s.action ?? null, s.detail ? JSON.stringify(s.detail) : null, s.durationMs ?? null],
    );
    return r.lastInsertRowid;
  }
  listTrajectorySteps(sessionID: string, limit = 500): any[] {
    return this.db.all<any>("SELECT * FROM trajectory_steps WHERE session_id = ? ORDER BY step_index, id LIMIT ?", [sessionID, limit]);
  }
}
