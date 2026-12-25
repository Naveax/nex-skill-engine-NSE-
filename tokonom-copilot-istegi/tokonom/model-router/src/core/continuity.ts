import type { RouterStore } from "./store.ts";
import type { ModelRef } from "./types.ts";
import { formatModelSpec } from "./util.ts";

export interface WorkCheckpoint {
  version: 1;
  goal?: string;
  plan: string[];
  acceptanceCriteria: string[];
  completed: string[];
  pending: string[];
  activeWorkers: Array<{ sessionID?: string; role: string; model?: string; status: string }>;
  files: string[];
  tests: Array<{ at: number; success: boolean; category?: string; evidence?: string }>;
  failures: string[];
  decisions: string[];
  safety: string[];
  updatedAt: number;
}

export const CONTINUITY_META_KEY = "continuity";

export function emptyCheckpoint(now = Date.now()): WorkCheckpoint {
  return { version: 1, plan: [], acceptanceCriteria: [], completed: [], pending: [], activeWorkers: [], files: [], tests: [], failures: [], decisions: [], safety: [], updatedAt: now };
}

function uniqLimit(items: string[], limit = 20): string[] {
  return Array.from(new Set(items.map((x) => String(x)).filter(Boolean))).slice(-limit);
}

export function getSessionMeta(store: RouterStore, sessionID: string): any {
  try {
    const st = store.getSessionState(sessionID);
    return st?.meta_json ? JSON.parse(st.meta_json) : {};
  } catch {
    return {};
  }
}

export function setSessionMeta(store: RouterStore, sessionID: string, meta: any): void {
  store.upsertSessionState(sessionID, { meta });
}

export function loadCheckpoint(store: RouterStore, sessionID: string): WorkCheckpoint {
  const meta = getSessionMeta(store, sessionID);
  const c = meta[CONTINUITY_META_KEY];
  if (!c || typeof c !== "object") return emptyCheckpoint();
  return {
    ...emptyCheckpoint(),
    ...c,
    plan: Array.isArray(c.plan) ? c.plan : [],
    acceptanceCriteria: Array.isArray(c.acceptanceCriteria) ? c.acceptanceCriteria : [],
    completed: Array.isArray(c.completed) ? c.completed : [],
    pending: Array.isArray(c.pending) ? c.pending : [],
    activeWorkers: Array.isArray(c.activeWorkers) ? c.activeWorkers : [],
    files: Array.isArray(c.files) ? c.files : [],
    tests: Array.isArray(c.tests) ? c.tests : [],
    failures: Array.isArray(c.failures) ? c.failures : [],
    decisions: Array.isArray(c.decisions) ? c.decisions : [],
    safety: Array.isArray(c.safety) ? c.safety : [],
  };
}

export function updateCheckpoint(store: RouterStore, sessionID: string, patch: Partial<WorkCheckpoint>): WorkCheckpoint {
  const cur = loadCheckpoint(store, sessionID);
  const next: WorkCheckpoint = {
    ...cur,
    ...patch,
    goal: patch.goal ?? cur.goal,
    plan: patch.plan ? uniqLimit(patch.plan) : cur.plan,
    acceptanceCriteria: patch.acceptanceCriteria ? uniqLimit(patch.acceptanceCriteria) : cur.acceptanceCriteria,
    completed: patch.completed ? uniqLimit(patch.completed) : cur.completed,
    pending: patch.pending ? uniqLimit(patch.pending) : cur.pending,
    activeWorkers: patch.activeWorkers ?? cur.activeWorkers,
    files: patch.files ? uniqLimit(patch.files, 40) : cur.files,
    tests: patch.tests ?? cur.tests,
    failures: patch.failures ? uniqLimit(patch.failures) : cur.failures,
    decisions: patch.decisions ? uniqLimit(patch.decisions) : cur.decisions,
    safety: patch.safety ? uniqLimit(patch.safety) : cur.safety,
    updatedAt: Date.now(),
  };
  const meta = getSessionMeta(store, sessionID);
  meta[CONTINUITY_META_KEY] = next;
  setSessionMeta(store, sessionID, meta);
  return next;
}

export interface CapturedContinuity extends WorkCheckpoint {
  handoff: string;
}

/** Deterministically capture a safe checkpoint from persisted state (no LLM summarization, no raw prompt copying). */
export function captureContinuity(store: RouterStore, sessionID: string, extra: { goal?: string; files?: string[]; plan?: string[]; pending?: string[]; completed?: string[]; safety?: string[]; acceptanceCriteria?: string[] } = {}): WorkCheckpoint {
  const cur = loadCheckpoint(store, sessionID);
  const meta = getSessionMeta(store, sessionID);
  const chain: string[] = Array.isArray(meta.recoveryFailedKeys) ? meta.recoveryFailedKeys.map(String) : [];
  const workers = store.listWorkerDelegations({ parentSessionID: sessionID, limit: 50 }).filter((w) => w.status === "running" || w.status === "ok" || w.status === "timeout");
  const activeWorkers = workers.slice(0, 8).map((w) => ({
    sessionID: w.worker_session_id ?? undefined,
    role: String(w.role ?? "worker"),
    model: w.provider_id && w.model_id ? `${w.provider_id}/${w.model_id}${w.variant ? "#" + w.variant : ""}` : undefined,
    status: String(w.status ?? "unknown"),
  }));
  const tests = store.db.all<any>("SELECT created_at, success, category, evidence FROM runs WHERE session_id = ? AND source = 'runtime' AND verified = 1 ORDER BY id DESC LIMIT 8", [sessionID]).map((r) => ({ at: Number(r.created_at), success: !!r.success, category: r.category ?? undefined, evidence: String(r.evidence ?? "").slice(0, 160) }));
  const decs = store.db.all<any>("SELECT model_id, variant, outcome, reason FROM route_decisions WHERE session_id = ? ORDER BY id DESC LIMIT 6", [sessionID]);
  const claims = store.db.all<any>("SELECT path FROM file_claims WHERE session_id = ?", [sessionID]).map((r) => String(r.path));
  const processedFiles = Array.isArray(meta.continuity?.files) ? meta.continuity.files : [];
  const next = updateCheckpoint(store, sessionID, {
    goal: extra.goal ?? cur.goal,
    plan: extra.plan ? uniqLimit([...cur.plan, ...extra.plan]) : cur.plan,
    pending: extra.pending ? uniqLimit(extra.pending) : cur.pending,
    completed: extra.completed ? uniqLimit(extra.completed) : cur.completed,
    acceptanceCriteria: extra.acceptanceCriteria ? uniqLimit(extra.acceptanceCriteria) : cur.acceptanceCriteria,
    safety: extra.safety ? uniqLimit([...cur.safety, ...extra.safety]) : (cur.safety.length ? cur.safety : ["privacy policy enforced", "manual locks respected", "subscription-only: no extra paid spend"]),
    activeWorkers,
    files: uniqLimit([...processedFiles, ...claims, ...(extra.files ?? [])], 40),
    tests: tests.length ? tests : cur.tests,
    failures: chain.length ? uniqLimit(chain) : cur.failures,
    decisions: uniqLimit(decs.map((d) => `${d.model_id ?? "?"}${d.variant ? "#" + d.variant : ""} ${d.outcome ?? ""}`), 10),
  });
  return next;
}

/** Minimal sufficient handoff packet bounded by approximate token budget (maxTokens * 4 chars). */
export function buildHandoffText(checkpoint: WorkCheckpoint, maxTokens = 1200): string {
  const limit = Math.max(200, Math.round(maxTokens * 4));
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    if (!items.length) return;
    const trimmed = items.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (trimmed.length) lines.push(`${title}:`, ...trimmed.map((x) => `- ${x.slice(0, 240)}`));
  };
  if (checkpoint.goal) lines.push(`GOAL: ${checkpoint.goal.slice(0, 300)}`);
  section("PLAN", checkpoint.plan);
  section("ACCEPTANCE", checkpoint.acceptanceCriteria);
  section("COMPLETED (do not repeat)", checkpoint.completed);
  section("PENDING", checkpoint.pending);
  section("FILES / SYMBOLS", checkpoint.files);
  section("RECENT VERIFIED TESTS", checkpoint.tests.map((t) => `${t.success ? "PASS" : "FAIL"}${t.category ? ` [${t.category}]` : ""} ${t.evidence ?? ""}`));
  section("PREVIOUS FAILURES (avoid repeating same approach)", checkpoint.failures);
  section("ACTIVE / RECENT WORKERS", checkpoint.activeWorkers.map((w) => `${w.role} ${w.model ?? ""} ${w.status}${w.sessionID ? ` (${w.sessionID})` : ""}`));
  section("TECHNICAL DECISIONS", checkpoint.decisions);
  section("SAFETY", checkpoint.safety);
  const body = lines.join("\n");
  if (body.length <= limit) return body;
  return body.slice(0, limit - 40).trimEnd() + "\n…[handoff truncated to budget]";
}

export function handoffForSwitch(store: RouterStore, sessionID: string, from: ModelRef | null, to: ModelRef | null, reason: string, maxTokens = 1200): { checkpoint: WorkCheckpoint; handoff: string } {
  const checkpoint = captureContinuity(store, sessionID);
  const header = `Handoff checkpoint (master switch ${formatModelSpec(from)} -> ${formatModelSpec(to)}):\n${reason}\n\n`;
  const body = buildHandoffText(checkpoint, maxTokens);
  return { checkpoint, handoff: header + body };
}
