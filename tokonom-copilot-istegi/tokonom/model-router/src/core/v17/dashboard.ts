/**
 * V17 live organization dashboard + interactive controls (SSE + polling fallback, no duplicate state).
 * The OrganizationManager remains the single state authority; the dashboard only projects snapshots
 * and forwards audited control actions.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ConstraintViolationError } from "./profiles.ts";
import {
  OrganizationControlError, OrganizationLimitError, VerificationFailureError, type OrganizationManager, type OrganizationEvent,
} from "./organization.ts";

export interface DashboardProviderSummary {
  ledger: { summary(): any };
  metrics: Record<string, number>;
  inFlight(): Array<{ requestId: string; stream: boolean; startedAt?: number; status: string }>;
}

export interface DashboardOptions {
  accessToken?: string | null;
  title?: string;
  provider?: DashboardProviderSummary | (() => DashboardProviderSummary | undefined) | null;
  onEvent?: (ev: OrganizationEvent) => void;
  /** V19 extension hook (e.g. Universal Gateway provider/model/vault/quota API at /api/v19/*). */
  extraHandler?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean> | Promise<void> | void;
}

function escHtml(s: string): string { return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)); }

function dashboardHtml(title: string): string {
  const t = escHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${t}</title>
<style>
  :root { color-scheme: light dark; --bg:#0f172a; --card:#111c33; --line:#24324d; --text:#e6edf7; --muted:#94a3b8; --ok:#22c55e; --bad:#ef4444; --warn:#f59e0b; --info:#38bdf8; --sim:#a78bfa; }
  @media (prefers-color-scheme: light) { :root { --bg:#f1f5f9; --card:#ffffff; --line:#cbd5e1; --text:#0f172a; --muted:#475569; } }
  body { margin:0; font:13px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace; background:var(--bg); color:var(--text); }
  header { padding:12px 16px; border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  h1 { font-size:15px; margin:0 12px 0 0; } h2 { font-size:13px; margin:0 0 8px; }
  .badge { display:inline-block; padding:1px 6px; border-radius:9px; border:1px solid var(--line); font-size:11px; margin-right:4px; }
  .real { border-color:var(--ok); color:var(--ok); } .sim { border-color:var(--sim); color:var(--sim); } .logical { border-color:var(--info); color:var(--info); } .unprov { border-color:var(--warn); color:var(--warn); } .cancelled,.failed { border-color:var(--bad); color:var(--bad); } .completed,.verified,.passed { border-color:var(--ok); color:var(--ok); } .running,.pending { border-color:var(--info); color:var(--info); }
  .grid { display:grid; grid-template-columns: repeat(auto-fit,minmax(320px,1fr)); gap:12px; padding:12px 16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:10px 12px; overflow:auto; }
  table { border-collapse:collapse; width:100%; } th,td { text-align:left; padding:4px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.04em; }
  button,select,input[type=number],input[type=text] { background:transparent; color:var(--text); border:1px solid var(--line); border-radius:5px; padding:3px 7px; font:inherit; }
  button { cursor:pointer; } button:hover { border-color:var(--info); } button.danger { border-color:var(--bad); color:var(--bad); }
  .muted { color:var(--muted); } .mono { font-family:inherit; }
  .tree ul { list-style:none; margin:0; padding-left:16px; border-left:1px dashed var(--line); }
  .tree > ul { padding-left:0; border-left:none; } .tree li { margin:4px 0; }
  .small { font-size:11px; } .nowrap { white-space:nowrap; }
  #banner { padding:6px 16px; background:var(--card); border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  pre { margin:0; white-space:pre-wrap; word-break:break-word; }
</style>
</head>
<body>
<header>
  <h1>${t}</h1>
  <span id="conn" class="badge">connecting…</span>
  <span id="ver" class="muted small"></span>
  <span class="muted small">live projection of OrganizationManager state (SSE + polling fallback); no duplicate authority</span>
  <span class="small muted">Legend: NATIVE child session (real) · EXTERNAL session (real) · LOGICAL coordinator (no session) · SIMULATED bench agent (no session) · UNPROVISIONED (no session)</span>
</header>
<div id="banner">
  <span id="totals" class="small"></span>
  <span class="small" id="provider"></span>
</div>
<div class="grid">
  <div class="card"><h2>Organizations &amp; Agent Tree</h2><div id="tree" class="tree"></div></div>
  <div class="card"><h2>Tasks / Critical Path</h2><div id="tasks"></div></div>
  <div class="card"><h2>Typed Bus Messages</h2><div id="messages"></div></div>
  <div class="card"><h2>Profile Transitions &amp; Audit</h2><div id="audit"></div></div>
</div>
<div class="grid">
  <div class="card"><h2>Controls</h2>
    <div class="small muted">All controls are audited. Profile changes on running agents require a checkpointId. Constraint changes require explicit authorization.</div>
    <div style="margin-top:8px; display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
      <label>Org <select id="orgSel"></select></label>
      <button id="orgCancel" class="danger">Cancel org</button>
      <button id="freeOn">Free-only: ON</button>
      <button id="freeOff">Free-only: OFF (authorized)</button>
      <label>Max concurrency <input id="maxConc" type="number" min="1" value="4" style="width:56px"></label>
      <button id="applyConc">Apply concurrency</button>
      <label>Budget cap $ <input id="budget" type="number" min="0" step="0.01" style="width:76px"></label>
      <button id="applyBudget">Apply budget</button>
    </div>
    <div id="controlMsg" class="small muted" style="margin-top:6px;"></div>
  </div>
  <div class="card"><h2>Session / Verification Details</h2><div id="details" class="small muted">Select an agent in the tree to inspect session lineage, usage, verification evidence and controls.</div></div>
</div>
<div class="grid">
  <div class="card"><h2>Providers &amp; Models — V19 Universal Gateway</h2>
    <div id="v19Status" class="small muted">loading gateway extension…</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:8px 0;">
      <select id="v19Type" title="provider type"></select>
      <input id="v19Id" placeholder="provider id (optional)" style="width:120px" />
      <input id="v19Name" placeholder="name" style="width:110px" />
      <input id="v19Endpoint" placeholder="endpoint URL" style="width:210px" />
      <input id="v19ApiKey" type="password" placeholder="API key (DPAPI vault, optional)" style="width:210px" autocomplete="off" />
      <label class="small">group <input id="v19Group" style="width:72px" /></label>
      <label class="small">budget$ <input id="v19Budget" type="number" min="0" step="0.01" style="width:62px" /></label>
      <label class="small">conc <input id="v19Conc" type="number" min="1" value="4" style="width:48px" /></label>
      <label class="small">priority <input id="v19Prio" type="number" value="0" style="width:48px" /></label>
      <label class="small"><input id="v19Local" type="checkbox" /> allow localhost</label>
      <button id="v19Add">Add provider</button>
    </div>
    <div id="v19Msg" class="small muted"></div>
    <div id="v19Providers"></div>
  </div>
  <div class="card"><h2>Model Intelligence — Verified vs Unverified</h2><div id="v19Intel" class="small"></div>
    <h2 style="margin-top:10px">Credential Vault (masked only)</h2><div id="v19Vault" class="small"></div>
    <h2 style="margin-top:10px">Unified Quota &amp; Health</h2><div id="v19Quota" class="small"></div>
  </div>
</div>
<div class="grid">
  <div class="card"><h2>NEX MultiChat Live — V22 (sidecar Local API)</h2>
    <div id="v22NexStatus" class="small muted">loading V22 NEX live snapshot…</div>
    <div id="v22NexSummary" class="small" style="margin-top:6px;"></div>
    <div id="v22NexModels" class="small" style="margin-top:6px;"></div>
    <div id="v22NexJobs" class="small" style="margin-top:6px;"></div>
    <div class="small muted" style="margin-top:6px;">Sanitized metadata only. Browser requests are not counted as paid API savings; quota/usage estimates are not actual provider usage.</div>
  </div>
</div>
<script>
(() => {
  const state = { snap: null, es: null, selectedAgent: null, pollTimer: null, sseOk: false };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const btn = (label, cls, fn) => { const b = document.createElement("button"); b.textContent = label; if (cls) b.className = cls; b.addEventListener("click", fn); return b; };
  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    let j = null; try { j = await r.json(); } catch {}
    $("controlMsg").textContent = r.ok ? "OK: " + path : "ERROR " + r.status + ": " + (j?.error?.message ?? JSON.stringify(j));
    if (r.ok) setTimeout(load, 80);
    return { ok: r.ok, status: r.status, data: j };
  }
  function setConn(txt, ok) { const c = $("conn"); c.textContent = txt; c.className = "badge " + (ok ? "real" : "unprov"); }
  function renderTree(snap) {
    const tree = $("tree"); tree.innerHTML = "";
    const children = new Map();
    for (const a of snap.agents) { const k = a.parentId || "__root__"; if (!children.has(k)) children.set(k, []); children.get(k).push(a); }
    const renderAgent = (a) => {
      const li = document.createElement("li");
      const cls = a.executionClass === "simulated" ? "sim" : a.executionClass === "logical" ? "logical" : a.executionClass === "unprovisioned" ? "unprov" : "real";
      const ver = a.verification?.status === "passed" ? "passed" : a.verification?.status === "failed" ? "failed" : a.verification?.status || "n/a";
      const tok = a.usage?.tokensKnown && a.usage.tokens ? (a.usage.tokens.input + "↓/" + a.usage.tokens.output + "↑") : "unknown";
      const cost = a.usage?.costKnown ? ("$" + Number(a.usage.listCostUsd).toFixed(6) + " (list proxy)") : "unknown";
      li.innerHTML = '<span class="badge ' + cls + '">' + esc(a.executionClass) + '</span>' +
        '<strong>' + esc(a.role) + '</strong> ' + esc(a.title) + ' ' +
        '<span class="badge">' + esc(a.profileEffective) + (a.hybrid ? " / hybrid" : "") + '</span>' +
        '<span class="badge ' + esc(a.status) + '">' + esc(a.status) + '</span>' +
        '<span class="muted small nowrap"> session=' + esc(a.sessionId || "none") + ' · actual=' + esc(a.actualModel || "none") + ' · tokens=' + esc(tok) + ' · cost=' + esc(cost) + ' · verify=' + esc(ver) + '</span>';
      li.appendChild(document.createTextNode(" "));
      li.appendChild(btn("inspect", "", () => { state.selectedAgent = a.id; renderDetails(state.snap); }));
      if (a.status !== "cancelled" && a.status !== "completed" && a.status !== "failed") li.appendChild(btn("cancel", "danger", () => post("/api/agents/" + encodeURIComponent(a.id) + "/cancel", { reason: "dashboard user cancel" })));
      const sel = document.createElement("select");
      for (const p of ["economy", "balanced", "ultra", "dynamic-hybrid"]) { const o = document.createElement("option"); o.value = p; o.textContent = p; if (p === a.profileRequested) o.selected = true; sel.appendChild(o); }
      const cp = document.createElement("input"); cp.placeholder = "checkpointId (if running)"; cp.style.width = "130px";
      const apply = btn("set profile", "", () => post("/api/agents/" + encodeURIComponent(a.id) + "/profile", { profile: sel.value, checkpointId: cp.value || undefined, byUser: true, reason: "dashboard user profile override" }));
      if (a.ownedSession && a.sessionId) li.appendChild(btn("close session", "danger", () => post("/api/agents/" + encodeURIComponent(a.id) + "/close-session", { deleteSession: true })));
      li.appendChild(sel); li.appendChild(cp); li.appendChild(apply);
      li.appendChild(document.createTextNode(" "));
      const ul = document.createElement("ul");
      for (const c of (children.get(a.id) || [])) ul.appendChild(renderAgent(c));
      if (ul.children.length) li.appendChild(ul);
      return li;
    };
    const rootUl = document.createElement("ul");
    for (const a of (children.get("__root__") || [])) rootUl.appendChild(renderAgent(a));
    tree.appendChild(rootUl);
    // org selector
    const orgSel = $("orgSel"); const cur = orgSel.value; orgSel.innerHTML = "";
    for (const o of snap.organizations) { const opt = document.createElement("option"); opt.value = o.id; opt.textContent = o.title + " [" + o.id + "] " + o.status; orgSel.appendChild(opt); }
    if (cur && [...orgSel.options].some((o) => o.value === cur)) orgSel.value = cur;
  }
  function renderTasks(snap) {
    const el = $("tasks");
    let html = '<table><thead><tr><th>Task</th><th>Agent</th><th>Status</th><th>Deps</th><th>Critical</th><th>Verify</th><th>Actions</th></tr></thead><tbody>';
    for (const t of snap.tasks) {
      html += '<tr><td>' + esc(t.title) + '<div class="muted small">' + esc(t.id) + '</div></td><td>' + esc(t.assignedAgentId || "-") + '</td><td><span class="badge ' + esc(t.status) + '">' + esc(t.status) + '</span></td><td>' + esc((t.dependencies || []).join(", ") || "-") + '</td><td>' + (t.onCriticalPath ? "yes" : "") + '</td><td>' + esc(t.verification?.status || "") + '</td><td data-task="' + esc(t.id) + '"></td></tr>';
    }
    html += '</tbody></table>';
    el.innerHTML = html;
    for (const t of snap.tasks) {
      const cell = el.querySelector('[data-task="' + (window.CSS && CSS.escape ? CSS.escape(t.id) : t.id) + '"]'); if (!cell) continue;
      if (t.status !== "completed" && t.status !== "verified" && t.status !== "cancelled" && t.status !== "failed") cell.appendChild(btn("cancel", "danger", () => post("/api/tasks/" + encodeURIComponent(t.id) + "/cancel", { reason: "dashboard task cancel" })));
      if (t.status === "pending" || t.status === "failed") {
        const sel = document.createElement("select");
        for (const a of snap.agents.filter((x) => x.orgId === t.orgId && x.role === "WORKER")) { const o = document.createElement("option"); o.value = a.id; o.textContent = a.title; if (a.id === t.assignedAgentId) o.selected = true; sel.appendChild(o); }
        cell.appendChild(sel); cell.appendChild(btn("reassign", "", () => post("/api/tasks/" + encodeURIComponent(t.id) + "/reassign", { toAgentId: sel.value, reason: "dashboard reassignment" })));
      }
    }
  }
  function renderMessages(snap) {
    let html = '<table><thead><tr><th>At</th><th>Type</th><th>From → To</th><th>Payload</th></tr></thead><tbody>';
    for (const m of snap.messages.slice(-50)) html += '<tr><td class="nowrap">' + new Date(m.at).toLocaleTimeString() + '</td><td>' + esc(m.type) + '</td><td>' + esc(m.fromAgentId) + ' → ' + esc(m.toAgentId) + '</td><td><pre>' + esc(JSON.stringify(m.payload)) + '</pre></td></tr>';
    html += '</tbody></table>';
    $("messages").innerHTML = html;
  }
  function renderAudit(snap) {
    let html = '<table><thead><tr><th>At</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>';
    const rows = [...(snap.audits || [])].slice(-40).reverse();
    for (const a of rows) html += '<tr><td class="nowrap">' + new Date(a.at).toLocaleTimeString() + '</td><td>' + esc(a.actor) + '</td><td>' + esc(a.action) + '</td><td>' + esc(a.target) + '</td><td>' + esc(a.detail) + '</td></tr>';
    html += '</tbody></table>';
    for (const a of snap.agents) for (const tr of a.transitions) html += '';
    $("audit").innerHTML = html;
  }
  function renderDetails(snap) {
    const el = $("details"); if (!snap) return;
    const a = snap.agents.find((x) => x.id === state.selectedAgent);
    if (!a) { el.textContent = "Select an agent in the tree to inspect details."; return; }
    let html = '<div>';
    html += '<div><strong>' + esc(a.title) + '</strong> (' + esc(a.id) + ') <span class="badge ' + (a.executionClass === "simulated" ? "sim" : a.executionClass === "logical" ? "logical" : a.executionClass === "unprovisioned" ? "unprov" : "real") + '">' + esc(a.executionClass) + '</span></div>';
    html += '<div>parent=' + esc(a.parentId || "none") + ' · master=' + esc(a.masterId || "self/none") + ' · root=' + esc(a.rootId) + ' · depth=' + a.depth + ' · role=' + esc(a.role) + '</div>';
    html += '<div>session=' + esc(a.sessionId || "none") + ' · parentSession=' + esc(a.parentSessionId || "none") + ' · origin=' + esc(a.sessionOrigin) + ' · owned=' + a.ownedSession + (a.unprovisionedReason ? ' · reason=' + esc(a.unprovisionedReason) : '') + '</div>';
    html += '<div>profile requested=' + esc(a.profileRequested) + ' → effective=' + esc(a.profileEffective) + ' (' + esc(a.selectedProfile) + ') · hybrid=' + a.hybrid + ' · pinned=' + a.pinnedByUser + (a.pinnedProfile ? ' (' + esc(a.pinnedProfile) + ')' : '') + '</div>';
    html += '<div>actual model=' + esc(a.actualModel || "none") + ' · provider=' + esc(a.actualProvider || "none") + ' · reasoning=' + esc(a.reasoningEffort) + ' · workspace=' + esc(a.workspace || "none") + '</div>';
    html += '<div>usage tokens=' + esc(a.usage.tokensKnown && a.usage.tokens ? JSON.stringify(a.usage.tokens) : "unknown (not fabricated)") + ' · list cost=' + (a.usage.costKnown ? "$" + Number(a.usage.listCostUsd).toFixed(8) : "unknown") + ' · served=' + esc((a.usage.servedModels || []).join(",") || "unknown") + '</div>';
    html += '<div>tools=' + a.toolCalls + ' · messages=' + a.messages + ' · files=' + esc((a.files || []).join(", ") || "none") + ' · status=' + esc(a.status) + '</div>';
    html += '<div>verification: ' + esc(a.verification.status) + ' · independent=' + a.verification.independent + ' · evidence=' + esc(a.verification.evidence || "none") + ' · verifier=' + esc(a.verification.verifierId || "none") + '</div>';
    html += '<div>hard constraints: ' + esc(JSON.stringify(a.agentConstraints)) + '</div>';
    html += '<div>policy: freeOnly=' + a.policy.freeOnly + ' paidAllowed=' + a.policy.paidAllowed + ' maxConcurrency=' + a.policy.maxConcurrency + ' verificationChecks>=' + a.policy.verification.minIndependentChecks + '</div>';
    if (a.hybridReasons && a.hybridReasons.length) html += '<div>hybrid reasons: ' + esc(a.hybridReasons.join(" | ")) + '</div>';
    if (a.transitions.length) html += '<div>transitions: ' + esc(a.transitions.map((t) => t.fromProfile + "→" + t.toProfile + " (" + t.scope + (t.userOverride ? ", user" : "") + (t.checkpointId ? ", cp:" + t.checkpointId : "") + ")").join(" | ")) + '</div>';
    html += '</div>';
    el.innerHTML = html;
  }
  function render(snap) {
    state.snap = snap;
    $("ver").textContent = "v" + snap.version + " · " + new Date(snap.generatedAt).toLocaleTimeString();
    const t = snap.totals;
    $("totals").textContent = "orgs=" + t.organizations + " agents=" + t.agents + " (real=" + (t.physicalAgents) + ", logical=" + t.logicalAgents + ", simulated=" + t.simulatedAgents + ", unprovisioned=" + t.unprovisionedAgents + ") sessions=" + t.sessions + " tasks=" + t.tasks + " (run=" + t.tasksRunning + ", done=" + t.tasksCompleted + ", verified=" + t.tasksVerified + ", failed=" + t.tasksFailed + ", cancelled=" + t.tasksCancelled + ") tokens(KnownAgents=" + t.tokensKnownAgents + ")=" + t.tokens.input + "↓/" + t.tokens.output + "↑ costKnown=$" + Number(t.listCostKnownUsd).toFixed(6) + " unknownCostAgents=" + t.costUnknownAgents + " wallMs=" + t.wallClockMs;
    $("provider").textContent = snap.provider ? ("provider requests=" + (snap.provider.summary?.total ?? 0) + " completed=" + (snap.provider.summary?.completed ?? 0) + " inFlight=" + (snap.provider.inFlight?.length ?? 0)) : "";
    renderTree(snap); renderTasks(snap); renderMessages(snap); renderAudit(snap); renderDetails(snap);
  }
  async function load() {
    try { const r = await fetch("/api/state"); if (!r.ok) throw new Error("HTTP " + r.status); render(await r.json()); if (!state.sseOk) setConn("polling fallback", true); }
    catch (e) { setConn("disconnected: " + e.message, false); }
  }
  function connectSse() {
    try {
      const es = new EventSource("/api/events"); state.es = es;
      es.addEventListener("snapshot", (ev) => { state.sseOk = true; setConn("live SSE", true); try { render(JSON.parse(ev.data)); } catch {} });
      es.addEventListener("update", (ev) => { state.sseOk = true; setConn("live SSE", true); try { render(JSON.parse(ev.data)); } catch {} });
      es.onerror = () => { state.sseOk = false; setConn("SSE reconnecting / polling fallback", false); };
    } catch { setConn("polling fallback", true); }
  }
  // Controls
  $("orgCancel").addEventListener("click", () => { const id = $("orgSel").value; if (id) post("/api/organizations/" + encodeURIComponent(id) + "/cancel", { reason: "dashboard user cancel" }); });
  $("freeOn").addEventListener("click", () => { const id = $("orgSel").value; if (id) post("/api/organizations/" + encodeURIComponent(id) + "/constraints", { patch: { freeOnly: true }, authorized: true, reason: "dashboard free-only on" }); });
  $("freeOff").addEventListener("click", () => { const id = $("orgSel").value; if (id) post("/api/organizations/" + encodeURIComponent(id) + "/constraints", { patch: { freeOnly: false }, authorized: true, reason: "dashboard free-only off (authorized)" }); });
  $("applyConc").addEventListener("click", () => { const id = $("orgSel").value; const n = Number($("maxConc").value); if (id && Number.isFinite(n)) post("/api/organizations/" + encodeURIComponent(id) + "/constraints", { patch: { maxConcurrency: n }, authorized: true, reason: "dashboard concurrency change" }); });
  $("applyBudget").addEventListener("click", () => { const id = $("orgSel").value; const n = Number($("budget").value); if (id && Number.isFinite(n)) post("/api/organizations/" + encodeURIComponent(id) + "/constraints", { patch: { budgetCapUsd: n }, authorized: true, reason: "dashboard budget change" }); });
  // V19 Universal Gateway section (providers/models/vault/model intelligence/quota)
  async function v19Api(path, opts) { const r = await fetch(path, Object.assign({ headers: { "Content-Type": "application/json" } }, opts || {})); let j = null; try { j = await r.json(); } catch (e) {} if (!r.ok) throw new Error((j && j.error && j.error.message) || ("HTTP " + r.status)); return j; }
  let v19TemplatesLoaded = false;
  function v19Msg(text) { const m = $("v19Msg"); if (m) m.textContent = text; }
  function renderV19Providers(providers) {
    const el = $("v19Providers"); if (!el) return; el.innerHTML = "";
    if (!providers.length) { el.innerHTML = '<div class="small muted">No providers configured. Add a provider above (secrets go to DPAPI vault; raw secrets are never shown).</div>'; return; }
    for (const p of providers) {
      const div = document.createElement("div"); div.className = "card"; div.style.margin = "6px 0";
      const badge = p.enabled ? "completed" : "cancelled";
      const cred = p.credentialMaskedHint ? ("vault " + p.credentialMaskedHint) : (p.credentialRef ? p.credentialRef : "no credential");
      let html = '<div><strong>' + esc(p.name) + '</strong> <span class="muted">' + esc(p.id) + ' · ' + esc(p.type) + ' · ' + esc(p.protocol) + '</span> <span class="badge ' + badge + '">' + esc(p.lifecycleState) + '</span> <span class="badge">' + esc(p.health && p.health.state || "?") + '</span></div>';
      html += '<div class="small muted">endpoint=' + esc(p.endpoint || "(native service / none)") + ' · credential=' + esc(cred) + ' · adapter=' + esc(p.adapterKind || "n/a") + ' · quota=' + esc(p.quota && p.quota.state || "?") + ' · group=' + esc(p.quotaGroup || "-") + ' · priority=' + esc(p.priority) + ' · budget=' + esc(p.budgetUsd === null ? "none" : "$" + p.budgetUsd) + ' · conc=' + esc(p.maxConcurrency) + ' · localhost=' + p.allowLocalhost + '</div>';
      html += '<div class="small">models (' + (p.models ? p.models.length : 0) + '): ';
      for (const m of (p.models || [])) html += '<span class="badge ' + (m.enabled ? "completed" : "cancelled") + '" title="' + esc("tools=" + m.tools + " streaming=" + m.streaming + " structured=" + m.structuredOutput + " vision=" + m.vision + " price=" + JSON.stringify(m.pricing)) + '">' + esc(m.actualModelId) + ' · tools=' + esc(String(m.tools)) + ' · str=' + esc(String(m.streaming)) + ' · $' + esc(m.pricing && m.pricing.inputPerMillion !== null ? m.pricing.inputPerMillion + "/" + m.pricing.outputPerMillion : "?") + '</span> ';
      html += '</div>';
      div.innerHTML = html;
      const actions = document.createElement("div"); actions.style.marginTop = "6px";
      const mkBtn = (label, cls, fn) => { const b = document.createElement("button"); b.textContent = label; if (cls) b.className = cls; b.addEventListener("click", fn); return b; };
      actions.appendChild(mkBtn("Test connection", "", async () => { try { const r = await v19Api("/api/v19/providers/" + encodeURIComponent(p.id) + "/test", { method: "POST" }); v19Msg("test " + p.id + ": " + (r.result && r.result.state) + " — " + (r.result && r.result.detail)); await loadV19(); } catch (e) { v19Msg("test failed: " + e.message); } }));
      actions.appendChild(mkBtn("Discover models", "", async () => { try { const r = await v19Api("/api/v19/providers/" + encodeURIComponent(p.id) + "/discover", { method: "POST" }); v19Msg("discovered " + r.discovered + " models for " + p.id); await loadV19(); } catch (e) { v19Msg("discover failed: " + e.message); } }));
      actions.appendChild(mkBtn(p.enabled ? "Disable" : "Enable", "", async () => { try { await v19Api("/api/v19/providers/" + encodeURIComponent(p.id), { method: "PATCH", body: JSON.stringify({ enabled: !p.enabled }) }); await loadV19(); } catch (e) { v19Msg("update failed: " + e.message); } }));
      actions.appendChild(mkBtn("Delete provider", "danger", async () => { try { await v19Api("/api/v19/providers/" + encodeURIComponent(p.id), { method: "DELETE" }); v19Msg("provider removed: " + p.id); await loadV19(); } catch (e) { v19Msg("delete failed: " + e.message); } }));
      for (const m of (p.models || [])) actions.appendChild(mkBtn((m.enabled ? "Disable " : "Enable ") + m.actualModelId, "", async () => { try { await v19Api("/api/v19/models/" + encodeURIComponent(p.id) + "/" + encodeURIComponent(m.actualModelId), { method: "PATCH", body: JSON.stringify({ enabled: !m.enabled }) }); await loadV19(); } catch (e) { v19Msg("model update failed: " + e.message); } }));
      div.appendChild(actions); el.appendChild(div);
    }
  }
  function renderV19Intel(intel) {
    const el = $("v19Intel"); if (!el) return; el.innerHTML = "";
    const models = (intel && intel.models) || [];
    if (!models.length) { el.innerHTML = '<div class="muted">No model intelligence records yet. Only verified outcomes with evidence update verified capabilities.</div>'; return; }
    for (const m of models) {
      const div = document.createElement("div"); div.style.margin = "4px 0";
      const verifiedCats = Object.keys(m.verifiedCapabilities || {});
      let html = '<div><strong>' + esc(m.providerId + "/" + m.modelId) + '</strong> <span class="muted">rev=' + esc(m.revision || "unknown") + '</span> ' + (m.verifiedDataPresent ? '<span class="badge completed">verified evidence</span>' : '<span class="badge unprov">no verified evidence</span>') + '</div>';
      if (verifiedCats.length) { html += '<div class="small">'; for (const c of verifiedCats) { const s = m.verifiedCapabilities[c]; html += '<span class="badge completed">' + esc(c) + ': ' + s.verifiedSuccesses + '/' + s.sampleSize + ' (' + (s.successRate !== null ? Math.round(s.successRate * 100) : "?") + '%, wilson ' + (s.wilsonLower !== null ? s.wilsonLower.toFixed(2) : "?") + ', ' + s.confidence + ')</span> '; } html += '</div>'; }
      else html += '<div class="small muted">capabilities below are unknown/unverified; no name-based scores are generated.</div>';
      if ((m.unverifiedClaims || []).length) html += '<div class="small" style="color:var(--warn)">UNVERIFIED CLAIMS (not used for routing): ' + esc(m.unverifiedClaims.map(function(c){ return c.source + ": " + c.claim; }).join(" | ")) + '</div>';
      div.innerHTML = html; el.appendChild(div);
    }
  }
  function renderV19Vault(s) {
    const el = $("v19Vault"); if (!el) return; const keys = []; for (const p of s.providers) if (p.credentialRef && p.credentialRef.indexOf("vault:") === 0) keys.push({ providerId: p.id, ref: p.credentialRef, hint: p.credentialMaskedHint || "••••" });
    el.innerHTML = keys.length ? keys.map(function(k){ return '<div><span class="badge">' + esc(k.providerId) + '</span> ' + esc(k.ref) + ' · ' + esc(k.hint) + ' (masked; secret never displayed)</div>'; }).join("") : '<div class="muted">No vault credentials referenced. Add a provider with an API key to store it via Windows DPAPI.</div>';
  }
  function renderV19Quota(quota, health) {
    const el = $("v19Quota"); if (!el) return;
    let html = '<div class="small">'; for (const q of ((quota && quota.providers) || [])) html += '<div><span class="badge">' + esc(q.id) + '</span> quota=' + esc(q.state) + ' · limitsKnown=' + q.limitsKnown + ' · group=' + esc(q.sharedQuotaGroup || "-") + ' · counters=' + esc(JSON.stringify(q.counters || {})) + '</div>';
    html += '<div class="muted" style="margin-top:4px">' + esc((quota && quota.note) || "") + '</div></div>';
    const hs = (health && health.providers) || []; html += '<div class="small" style="margin-top:6px">'; for (const h of hs) html += '<div><span class="badge">' + esc(h.providerId) + '</span> health=' + esc(h.state) + ' · failures=' + h.consecutiveFailures + ' · latencyEwma=' + esc(h.latencyEwmaMs === null ? "unknown" : h.latencyEwmaMs + "ms") + ' · ' + esc(h.detail) + '</div>'; html += '</div>';
    el.innerHTML = html;
  }
  async function loadV19() {
    const status = $("v19Status"); if (!status) return;
    try {
      const s = await v19Api("/api/v19/snapshot");
      status.textContent = "gateway attached · providers=" + s.providers.length + " · models=" + s.models.length + " · attempts=" + s.metrics.attempts + " · successes=" + s.metrics.successes + " · failovers=" + s.metrics.failovers + " · template providers supported=" + Object.keys(s.templates || {}).length;
      if (!v19TemplatesLoaded) { const sel = $("v19Type"); sel.innerHTML = ""; Object.keys(s.templates || {}).forEach(function(k){ const o = document.createElement("option"); o.value = k; o.textContent = k; sel.appendChild(o); }); v19TemplatesLoaded = true; }
      renderV19Providers(s.providers || []); renderV19Intel(s.intelligence); renderV19Vault(s); renderV19Quota(s.quota, s.health);
    } catch (e) { status.textContent = "V19 gateway extension not attached (" + String(e.message || e) + ")"; }
  }
  const v19AddBtn = $("v19Add");
  if (v19AddBtn) v19AddBtn.addEventListener("click", async () => {
    const body = { type: $("v19Type").value, endpoint: $("v19Endpoint").value || undefined, name: $("v19Name").value || undefined, allowLocalhost: $("v19Local").checked };
    const id = $("v19Id").value.trim(); if (id) body.id = id;
    const apiKey = $("v19ApiKey").value; if (apiKey) body.apiKey = apiKey;
    const group = $("v19Group").value.trim(); if (group) body.quotaGroup = group;
    const budget = $("v19Budget").value; if (budget !== "") body.budgetUsd = Number(budget);
    const conc = Number($("v19Conc").value); if (Number.isFinite(conc) && conc > 0) body.maxConcurrency = conc;
    const prio = Number($("v19Prio").value); if (Number.isFinite(prio)) body.priority = prio;
    try { const r = await v19Api("/api/v19/providers", { method: "POST", body: JSON.stringify(body) }); $("v19ApiKey").value = ""; v19Msg("provider added: " + r.provider.id + " (secret masked; never logged)"); await loadV19(); } catch (e) { v19Msg("add provider failed: " + e.message); }
  });
  async function loadV22() {
    const status = $("v22NexStatus"); if (!status) return;
    try {
      const r = await fetch("/api/v22/nex/status", { headers: { "Accept": "application/json" } });
      if (!r.ok) { status.textContent = "V22 NEX monitor HTTP " + r.status; return; }
      const s = await r.json();
      const c = s.connection || {};
      status.textContent = (c.reachable ? "reachable" : "UNREACHABLE") + " · service=" + (c.service || "unknown") + " · extensionConnected=" + String(c.extensionConnected) + " · backendAvailable=" + String(c.backendAvailable) + " · models=" + ((s.models && s.models.count) || 0) + " (" + ((s.models && s.models.availableCount) || 0) + " available) · generated=" + (s.generatedAt || "");
      const sum = $("v22NexSummary"); if (sum) {
        const cost = s.cost || {}; const usage = s.usage || {};
        sum.innerHTML = '<span class="badge">providers ' + esc((s.providers && s.providers.count) || 0) + '</span>' +
          '<span class="badge">models with quota meta ' + esc((s.quota && s.quota.modelsWithQuota) || 0) + '</span>' +
          '<span class="badge">pending jobs ' + esc((s.jobs && s.jobs.pending) === null || (s.jobs && s.jobs.pending) === undefined ? "unknown" : s.jobs.pending) + '</span>' +
          '<span class="badge">incremental paid API $' + esc(cost.incrementalPaidApiCostUsd ?? "unknown") + '</span>' +
          '<span class="badge unprov">existing subscription ' + esc(cost.existingSubscriptionCost || "NOT_MEASURED") + '</span>' +
          '<span class="badge unprov">usage estimated=' + esc(String(usage.estimated)) + ' actual=' + esc(String(usage.actualProviderUsageAvailable)) + '</span>';
      }
      const modelsEl = $("v22NexModels"); if (modelsEl) {
        const items = (s.models && s.models.items) || [];
        modelsEl.innerHTML = items.slice(0, 24).map(function(m) {
          return '<div><span class="badge ' + (m.browserModel ? "sim" : "real") + '">' + esc(m.browserModel ? "browser-web" : "api/native") + '</span>' +
            '<strong>' + esc(m.modelId) + '</strong> · provider=' + esc(m.provider || "unknown") + ' · availability=' + esc(m.availability) + ' · tools=' + esc(String(m.tools)) + ' · structuredOutput=' + esc(String(m.structuredOutput)) + ' · role=' + esc(m.roleHint || "unreported") + '</div>';
        }).join("");
      }
      const jobsEl = $("v22NexJobs"); if (jobsEl) {
        const recent = (s.jobs && s.jobs.recent) || [];
        const pending = (s.jobs && s.jobs.pendingTasks) || [];
        const by = (s.jobs && s.jobs.byStatus) || {};
        const row = function(t, activeDefault) {
          const active = activeDefault || t.status === "queued" || t.status === "running" || t.status === "pending";
          return '<div><span class="badge ' + esc(t.status || "unknown") + '">' + esc(t.status || "unknown") + '</span>' +
            '<span class="nowrap">job=' + esc(t.id || "?") + ' · model=' + esc(t.model || "?") + ' · request=' + esc(t.requestId || "?") + ' · agent=' + esc(t.agentId || "?") + '</span> ' +
            (active && t.id ? '<button class="danger" data-v22-cancel="' + esc(t.id) + '">cancel</button>' : '') + '</div>';
        };
        jobsEl.innerHTML = '<div class="muted">pending jobs: ' + esc(pending.length) + ' · recent jobs: ' + esc(Object.keys(by).map(function(k){ return k + "=" + by[k]; }).join(", ") || "none") + '</div>' +
          pending.slice(0, 8).map(function(t) { return row(t, true); }).join("") +
          recent.slice(0, 12).map(function(t) { return row(t, false); }).join("");
        jobsEl.querySelectorAll("[data-v22-cancel]").forEach(function(b) {
          b.addEventListener("click", async function() {
            const id = b.getAttribute("data-v22-cancel");
            try { await fetch("/api/v22/nex/jobs/" + encodeURIComponent(id) + "/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch (e) { status.textContent = "cancel failed: " + String(e.message || e); }
            loadV22();
          });
        });
      }
    } catch (e) { status.textContent = "V22 NEX live monitor not attached (" + String(e.message || e) + ")"; }
  }
  load(); connectSse(); state.pollTimer = setInterval(load, 3000); loadV19(); setInterval(loadV19, 5000); loadV22(); setInterval(loadV22, 5000);
})();
</script>
</body>
</html>`;
}

export class DashboardHub {
  private clients = new Set<{ res: ServerResponse; heartbeat?: ReturnType<typeof setInterval> }>();
  private unsub: (() => void) | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private closed = false;
  constructor(readonly manager: OrganizationManager, private readonly opts: DashboardOptions = {}) {
    this.unsub = manager.subscribe(() => { this.dirty = true; this.scheduleBroadcast(); });
  }

  private providerSummary(): any {
    const p = typeof this.opts.provider === "function" ? this.opts.provider() : this.opts.provider;
    if (!p) return undefined;
    return { summary: p.ledger.summary(), metrics: { ...p.metrics }, inFlight: p.inFlight() };
  }
  snapshot(): any { return this.manager.snapshot({ provider: this.providerSummary() }); }

  private scheduleBroadcast(): void {
    if (this.closed || this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      if (this.closed || !this.clients.size) return;
      const payload = `event: update\ndata: ${JSON.stringify(this.snapshot())}\n\n`;
      for (const c of Array.from(this.clients)) {
        if (c.res.writableEnded) { this.clients.delete(c); continue; }
        try { c.res.write(payload); } catch { this.clients.delete(c); }
      }
      this.dirty = false;
    }, 40);
  }

  private checkAuth(req: IncomingMessage, url: URL): boolean {
    const token = this.opts.accessToken;
    if (!token) return true;
    const h = req.headers.authorization;
    if (typeof h === "string" && h === `Bearer ${token}`) return true;
    if (url.searchParams.get("token") === token) return true;
    return false;
  }

  private async readJson(req: IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => { size += c.length; if (size > 512 * 1024) { reject(new OrganizationControlError("body too large")); req.destroy(); return; } chunks.push(c); });
      req.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); if (!text.trim()) return resolve({}); try { resolve(JSON.parse(text)); } catch { reject(new OrganizationControlError("invalid JSON body")); } });
      req.on("error", (e) => reject(e));
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    if (res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(payload)), "Cache-Control": "no-store", ...headers });
    res.end(payload);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname; const method = (req.method ?? "GET").toUpperCase();
    if (!(path === "/dashboard" || path === "/" || path.startsWith("/api/"))) return false;
    if (!this.checkAuth(req, url)) { this.sendJson(res, 401, { error: { code: "unauthorized", message: "dashboard access token required" } }, { "WWW-Authenticate": "Bearer" }); return true; }
    if (this.opts.extraHandler && (path === "/api/v19" || path.startsWith("/api/v19/") || path === "/api/v22" || path.startsWith("/api/v22/"))) {
      const handled = await this.opts.extraHandler(req, res, url); if (handled === true) return true; if (res.writableEnded || res.headersSent) return true;
    }
    if (path === "/" || path === "/dashboard") {
      if (method !== "GET") { this.sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }); return true; }
      const html = dashboardHtml(this.opts.title ?? "Model Router V17 — Live Organization");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(Buffer.byteLength(html)), "Cache-Control": "no-store" });
      res.end(html);
      return true;
    }
    if (path === "/api/state" && method === "GET") {
      this.sendJson(res, 200, this.snapshot());
      return true;
    }
    if (path === "/api/events" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      const client = { res } as { res: ServerResponse; heartbeat?: ReturnType<typeof setInterval> };
      this.clients.add(client);
      try { res.write(`event: snapshot\ndata: ${JSON.stringify(this.snapshot())}\n\n`); } catch {}
      client.heartbeat = setInterval(() => { try { if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`); } catch {} }, 15000);
      client.heartbeat.unref?.();
      const cleanup = () => { if (client.heartbeat) clearInterval(client.heartbeat); this.clients.delete(client); };
      req.on("close", cleanup); res.on("close", cleanup);
      return true;
    }
    if (path === "/api/events/log" && method === "GET") {
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      this.sendJson(res, 200, { events: this.manager.eventLog(since), version: this.manager.snapshot().version });
      return true;
    }
    if (path === "/api/audit" && method === "GET") {
      this.sendJson(res, 200, { audit: this.manager.auditLog() });
      return true;
    }
    // ----- controls -----
    let m: RegExpMatchArray | null;
    try {
      if (method === "POST" && (m = path.match(/^\/api\/agents\/([^/]+)\/cancel$/))) {
        const body = await this.readJson(req); const agent = this.manager.cancelAgent(decodeURIComponent(m[1]), { actor: body.actor ?? "user", reason: body.reason });
        this.sendJson(res, 200, { ok: true, agent }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/agents\/([^/]+)\/profile$/))) {
        const body = await this.readJson(req);
        if (typeof body.profile !== "string" || !body.profile) { this.sendJson(res, 400, { error: { code: "invalid_profile", message: "profile is required" } }); return true; }
        const agent = this.manager.setAgentProfile(decodeURIComponent(m[1]), body.profile, { byUser: body.byUser !== false, checkpointId: body.checkpointId ?? null, reason: body.reason, actualModel: body.actualModel ?? null, signals: body.signals });
        this.sendJson(res, 200, { ok: true, agent }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/agents\/([^/]+)\/close-session$/))) {
        const body = await this.readJson(req); const out = await this.manager.closeAgentSession(decodeURIComponent(m[1]), { actor: body.actor ?? "user", deleteSession: body.deleteSession !== false });
        this.sendJson(res, 200, { ok: true, ...out }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/agents\/([^/]+)\/verify$/))) {
        const body = await this.readJson(req);
        const out = this.manager.completeVerification({ agentId: decodeURIComponent(m[1]), taskId: body.taskId, verified: body.verified === true, independent: body.independent === true, evidence: String(body.evidence ?? ""), fresh: body.fresh, verifierId: body.verifierId, artifacts: body.artifacts, files: body.files });
        this.sendJson(res, 200, { ok: true, ...out }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/tasks\/([^/]+)\/cancel$/))) {
        const body = await this.readJson(req); const task = this.manager.cancelTask(decodeURIComponent(m[1]), { actor: body.actor ?? "user", reason: body.reason });
        this.sendJson(res, 200, { ok: true, task }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/tasks\/([^/]+)\/reassign$/))) {
        const body = await this.readJson(req);
        if (typeof body.toAgentId !== "string" || !body.toAgentId) { this.sendJson(res, 400, { error: { code: "invalid_reassign", message: "toAgentId is required" } }); return true; }
        const task = this.manager.reassignTask(decodeURIComponent(m[1]), body.toAgentId, { actor: body.actor ?? "user", reason: body.reason, checkpointId: body.checkpointId ?? null });
        this.sendJson(res, 200, { ok: true, task }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/organizations\/([^/]+)\/cancel$/))) {
        const body = await this.readJson(req); const org = this.manager.cancelOrganization(decodeURIComponent(m[1]), { actor: body.actor ?? "user", reason: body.reason });
        this.sendJson(res, 200, { ok: true, organization: org }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/organizations\/([^/]+)\/constraints$/))) {
        const body = await this.readJson(req);
        if (body.authorized !== true) { this.sendJson(res, 403, { error: { code: "authorization_required", message: "explicit authorized:true is required for interactive constraint changes" } }); return true; }
        const patch = body.patch && typeof body.patch === "object" ? body.patch : (() => { const { authorized, actor, reason, ...rest } = body; return rest; })();
        const org = this.manager.updateOrganizationConstraints(decodeURIComponent(m[1]), patch, { actor: body.actor ?? "user", authorized: true, reason: body.reason });
        this.sendJson(res, 200, { ok: true, organization: org }); return true;
      }
      if (method === "POST" && (m = path.match(/^\/api\/organizations\/([^/]+)\/free-only$/))) {
        const body = await this.readJson(req);
        if (body.authorized !== true) { this.sendJson(res, 403, { error: { code: "authorization_required", message: "explicit authorized:true is required" } }); return true; }
        const org = this.manager.updateOrganizationConstraints(decodeURIComponent(m[1]), { freeOnly: body.freeOnly === true }, { actor: body.actor ?? "user", authorized: true, reason: body.reason ?? "dashboard free-only toggle" });
        this.sendJson(res, 200, { ok: true, organization: org }); return true;
      }
    } catch (e: any) {
      const status = e instanceof ConstraintViolationError ? 400 : e instanceof VerificationFailureError ? 422 : e instanceof OrganizationLimitError ? 409 : e instanceof OrganizationControlError ? 409 : 500;
      this.sendJson(res, status, { error: { code: e?.name ?? "control_error", message: String(e?.message ?? e) } });
      return true;
    }
    if (path.startsWith("/api/")) { this.sendJson(res, 404, { error: { code: "not_found", message: `no dashboard route ${method} ${path}` } }); return true; }
    return false;
  }

  close(): void {
    this.closed = true;
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    if (this.unsub) { this.unsub(); this.unsub = null; }
    for (const c of Array.from(this.clients)) { if (c.heartbeat) clearInterval(c.heartbeat); try { c.res.end(); } catch {} this.clients.delete(c); }
  }
}

export interface DashboardServer {
  server: Server; url: string; port: number;
  listen(port?: number, host?: string): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

/** Standalone dashboard server (for tests/demos); provider can also mount hub.handle via attachHandler. */
export function createDashboardServer(manager: OrganizationManager, opts: DashboardOptions & { port?: number; host?: string } = {}): DashboardServer {
  const hub = new DashboardHub(manager, opts);
  const host = opts.host ?? "127.0.0.1"; let port = opts.port ?? 18766;
  const server = createServer((req, res) => {
    let url: URL; try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`); } catch { res.writeHead(400); res.end("bad url"); return; }
    void hub.handle(req, res, url).then((handled) => { if (!handled && !res.writableEnded) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } })); } }).catch((e) => { if (!res.writableEnded) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { code: "internal", message: String(e?.message ?? e) } })); } });
  });
  const ds: DashboardServer = {
    server, get url() { return `http://${host}:${port}`; }, get port() { return port; },
    async listen(p?: number, h?: string) {
      const listenPort = p ?? opts.port ?? 18766;
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(listenPort, h ?? host, () => { server.off("error", reject); resolve(); }); });
      const addr = server.address(); if (addr && typeof addr === "object") port = addr.port;
      return { url: `http://${h ?? host}:${port}`, port };
    },
    async close() { hub.close(); await new Promise<void>((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } setTimeout(resolve, 1000).unref?.(); }); },
  };
  return ds;
}

/** Mount helper for provider.attachHandler: returns a handler bound to the hub. */
export function createDashboardHandler(manager: OrganizationManager, opts: DashboardOptions = {}): { handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>; hub: DashboardHub } {
  const hub = new DashboardHub(manager, opts);
  return { hub, handle: (req, res, url) => hub.handle(req, res, url) };
}
