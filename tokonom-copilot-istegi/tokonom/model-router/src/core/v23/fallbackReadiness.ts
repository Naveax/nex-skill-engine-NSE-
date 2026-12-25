/**
 * TV2-R-1225 cross-system fallback readiness evaluator.
 * Separates: (1) Router implementation loaded, (2) peer API fallback configured/reported in NEX
 * quota contract, (3) actually live-tested per direction. Fail-closed on stale/missing/unsupported/
 * partially applied contracts. Never treats configured as live-tested and never emits a stale "pending" note.
 */
export type FallbackLiveTestStatus = "NOT_RUN" | "PASS" | "FAIL" | "UNKNOWN";
export type FallbackDirectionOverall = "BLOCKED" | "READY_CONFIGURED_NOT_LIVE_TESTED" | "LIVE_VERIFIED" | "LIVE_TEST_FAILED" | "UNKNOWN";

export interface NexFallbackContractSummary {
  present: boolean; valid: boolean; schema: string | null;
  modes: string[]; headers: string[]; responseHeaders: string[];
  hopLimitDefault: number | null; hopLimitHardMax: number | null;
  apiFallbackEnabled: boolean | null; apiFallbackModels: string[];
  singleQuotaAuthority: string | null; errors: string[];
}

function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => String(x).trim().toLowerCase())));
}
function rawList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => String(x).trim())));
}
function numOrNull(raw: unknown): number | null { return typeof raw === "number" && Number.isFinite(raw) ? raw : null; }

/** Parse the peer-declared `contract.fallback_contract` block from NEX /v1/quota into a bounded summary. */
export function summarizeNexFallbackContract(raw: unknown): NexFallbackContractSummary {
  const errors: string[] = [];
  const empty = (present: boolean): NexFallbackContractSummary => ({
    present, valid: false, schema: null, modes: [], headers: [], responseHeaders: [],
    hopLimitDefault: null, hopLimitHardMax: null, apiFallbackEnabled: null, apiFallbackModels: [],
    singleQuotaAuthority: null, errors,
  });
  if (raw === null || raw === undefined) { errors.push("fallback_contract_missing"); return empty(false); }
  if (typeof raw !== "object" || Array.isArray(raw)) { errors.push("fallback_contract_not_object"); return empty(true); }
  const r = raw as Record<string, unknown>;
  const summary: NexFallbackContractSummary = {
    present: true, valid: false,
    schema: typeof r.schema === "string" ? r.schema : null,
    modes: stringList(r.modes),
    headers: stringList(r.headers),
    responseHeaders: stringList(r.response_headers ?? r.responseHeaders),
    hopLimitDefault: numOrNull(r.hop_limit_default ?? r.hopLimitDefault),
    hopLimitHardMax: numOrNull(r.hop_limit_hard_max ?? r.hopLimitHardMax),
    apiFallbackEnabled: typeof r.api_fallback_enabled === "boolean" ? r.api_fallback_enabled : (typeof r.apiFallbackEnabled === "boolean" ? r.apiFallbackEnabled : null),
    apiFallbackModels: rawList(r.api_fallback_models ?? r.apiFallbackModels),
    singleQuotaAuthority: typeof r.single_quota_authority === "string" && r.single_quota_authority.trim() ? r.single_quota_authority.trim().slice(0, 400) : (typeof r.singleQuotaAuthority === "string" && r.singleQuotaAuthority.trim() ? r.singleQuotaAuthority.trim().slice(0, 400) : null),
    errors,
  };
  if (!summary.modes.length) errors.push("fallback_modes_missing");
  const requiredHeaders = ["x-fallback-request-id", "x-fallback-origin", "x-fallback-hop", "x-fallback-max-hops", "x-fallback-visited", "x-fallback-mode", "idempotency-key"];
  for (const h of requiredHeaders) if (!summary.headers.includes(h)) errors.push(`fallback_header_missing:${h}`);
  if (summary.hopLimitDefault === null || summary.hopLimitDefault < 0) errors.push("fallback_hop_limit_default_invalid");
  if (summary.hopLimitHardMax === null || summary.hopLimitHardMax < 0 || (summary.hopLimitDefault !== null && summary.hopLimitHardMax < summary.hopLimitDefault)) errors.push("fallback_hop_limit_hard_max_invalid");
  if (summary.apiFallbackEnabled === null) errors.push("api_fallback_enabled_missing");
  if (summary.apiFallbackEnabled === true && summary.apiFallbackModels.length === 0) errors.push("api_fallback_models_empty");
  if (summary.apiFallbackModels.some((m) => !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(m))) errors.push("api_fallback_model_invalid");
  if (!summary.singleQuotaAuthority) errors.push("single_quota_authority_missing");
  summary.valid = errors.length === 0;
  return summary;
}

export interface FallbackReadinessProbe {
  available: boolean; httpStatus?: number | null; contractVersion?: string | number | null;
  stale?: boolean; clockSkewDetected?: boolean; reason?: string | null;
  applied?: { appliedScopes?: number; appliedModels?: number; rejected?: number } | null;
  fallbackContract?: unknown; parseErrors?: string[]; warnings?: string[];
}
export interface FallbackLiveEvidence { routerToNex?: FallbackLiveTestStatus; nexToRouter?: FallbackLiveTestStatus; source?: string | null; observedAt?: string | null; }
export interface FallbackReadinessInput {
  nexProbe: FallbackReadinessProbe;
  routerImplementation?: { implemented?: boolean; fallbackTraceSchema?: string | null; modes?: string[]; headers?: string[] };
  liveEvidence?: FallbackLiveEvidence | null;
}
export interface FallbackDirectionReadiness {
  direction: "router_to_nex" | "nex_to_router";
  implementation: "IMPLEMENTED" | "MISSING";
  peerConfigured: boolean | null;
  peerConfiguredDetail: string;
  localIntegrationTests: "PASS_FIXTURE" | "UNKNOWN";
  liveTested: FallbackLiveTestStatus;
  liveEvidenceSource: string | null;
  overall: FallbackDirectionOverall;
  blockers: string[];
}
export interface FallbackReadiness {
  schema: "v23.fallbackReadiness.v1";
  evaluatedAt: string;
  contract: {
    available: boolean; httpStatus: number | null; version: string | null; versionSupported: boolean;
    stale: boolean; clockSkewDetected: boolean; state: "CONTRACT_FRESH_APPLIED" | "BLOCKED_CONTRACT_UNAVAILABLE" | "BLOCKED_UNSUPPORTED_VERSION" | "BLOCKED_STALE" | "BLOCKED_CLOCK_SKEW" | "BLOCKED_PARTIAL_APPLY";
    freshApplied: boolean; realIntegration: string; appliedScopes: number; appliedModels: number; rejected: number; reason: string;
  };
  routerImplementation: "IMPLEMENTED" | "MISSING";
  peerApiFallback: NexFallbackContractSummary;
  directions: { routerToNex: FallbackDirectionReadiness; nexToRouter: FallbackDirectionReadiness };
  blockers: string[];
  summary: string;
}

function normalizeSummary(raw: unknown): NexFallbackContractSummary {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as any).present === "boolean" && typeof (raw as any).valid === "boolean") {
    const r = raw as any;
    return {
      present: r.present === true, valid: r.valid === true, schema: typeof r.schema === "string" ? r.schema : null,
      modes: stringList(r.modes), headers: stringList(r.headers), responseHeaders: stringList(r.responseHeaders ?? r.response_headers),
      hopLimitDefault: numOrNull(r.hopLimitDefault), hopLimitHardMax: numOrNull(r.hopLimitHardMax),
      apiFallbackEnabled: typeof r.apiFallbackEnabled === "boolean" ? r.apiFallbackEnabled : null,
      apiFallbackModels: rawList(r.apiFallbackModels), singleQuotaAuthority: typeof r.singleQuotaAuthority === "string" ? r.singleQuotaAuthority : null,
      errors: Array.isArray(r.errors) ? r.errors.map(String) : [],
    };
  }
  return summarizeNexFallbackContract(raw);
}

function direction(input: {
  name: "router_to_nex" | "nex_to_router"; implementation: boolean; contractState: FallbackReadiness["contract"]["state"];
  freshApplied: boolean; peerConfigured: boolean | null; peerConfiguredDetail: string; live: FallbackLiveTestStatus; liveSource: string | null; contractBlocker: string | null;
}): FallbackDirectionReadiness {
  const blockers: string[] = [];
  let overall: FallbackDirectionOverall;
  if (!input.implementation) { blockers.push("IMPLEMENTATION_MISSING"); overall = "BLOCKED"; }
  else if (!input.freshApplied) { if (input.contractBlocker) blockers.push(input.contractBlocker); overall = "BLOCKED"; }
  else if (input.peerConfigured !== true) { blockers.push("PEER_FALLBACK_NOT_CONFIGURED"); overall = "BLOCKED"; }
  else if (input.live === "PASS") { overall = "LIVE_VERIFIED"; }
  else if (input.live === "FAIL") { blockers.push("LIVE_TEST_FAILED"); overall = "LIVE_TEST_FAILED"; }
  else if (input.live === "NOT_RUN") { overall = "READY_CONFIGURED_NOT_LIVE_TESTED"; }
  else { blockers.push("LIVE_TEST_EVIDENCE_UNKNOWN"); overall = "UNKNOWN"; }
  return {
    direction: input.name,
    implementation: input.implementation ? "IMPLEMENTED" : "MISSING",
    peerConfigured: input.peerConfigured, peerConfiguredDetail: input.peerConfiguredDetail,
    localIntegrationTests: input.implementation ? "PASS_FIXTURE" : "UNKNOWN",
    liveTested: input.live, liveEvidenceSource: input.liveSource,
    overall, blockers,
  };
}

export function evaluateFallbackReadiness(input: FallbackReadinessInput, opts: { now?: number } = {}): FallbackReadiness {
  const probe = input.nexProbe ?? { available: false };
  const now = opts.now ?? Date.now();
  const implInput = input.routerImplementation ?? {};
  const implOk = implInput.implemented !== false
    && (implInput.fallbackTraceSchema === undefined || implInput.fallbackTraceSchema === "v23.fallbackTrace.v1")
    && (implInput.modes === undefined || (implInput.modes.includes("auto") && implInput.modes.includes("strict")));
  const peer = normalizeSummary(probe.fallbackContract);
  const available = probe.available === true;
  const stale = probe.stale === true;
  const skew = probe.clockSkewDetected === true;
  const appliedScopes = Math.max(0, Math.floor(Number(probe.applied?.appliedScopes ?? 0) || 0));
  const appliedModels = Math.max(0, Math.floor(Number(probe.applied?.appliedModels ?? 0) || 0));
  const rejected = Math.max(0, Math.floor(Number(probe.applied?.rejected ?? 0) || 0));
  const errors = [...(probe.parseErrors ?? []), ...(probe.reason ? [String(probe.reason)] : [])];
  const unsupported = errors.some((e) => /unsupported|legacy_usage|invalid_contract/i.test(e));
  const partialApply = available && !stale && !skew && (rejected > 0 || appliedScopes === 0 || appliedModels === 0);

  let contractState: FallbackReadiness["contract"]["state"];
  let realIntegration: string;
  let contractBlocker: string | null = null;
  if (!available) {
    contractState = unsupported ? "BLOCKED_UNSUPPORTED_VERSION" : "BLOCKED_CONTRACT_UNAVAILABLE";
    realIntegration = unsupported ? "BLOCKED_UNSUPPORTED_VERSION" : "BLOCKED_CONTRACT_UNAVAILABLE";
    contractBlocker = unsupported ? "CONTRACT_UNSUPPORTED_VERSION" : "CONTRACT_UNAVAILABLE";
  } else if (stale) {
    contractState = "BLOCKED_STALE"; realIntegration = "FAIL_CLOSED_STALE_OR_SKEW"; contractBlocker = "CONTRACT_STALE";
  } else if (skew) {
    contractState = "BLOCKED_CLOCK_SKEW"; realIntegration = "FAIL_CLOSED_STALE_OR_SKEW"; contractBlocker = "CONTRACT_CLOCK_SKEW";
  } else if (partialApply) {
    contractState = "BLOCKED_PARTIAL_APPLY"; realIntegration = "FAIL_CLOSED_PARTIAL_APPLY"; contractBlocker = "CONTRACT_PARTIAL_APPLY";
  } else {
    contractState = "CONTRACT_FRESH_APPLIED"; realIntegration = "CONTRACT_APPLIED";
  }
  const freshApplied = contractState === "CONTRACT_FRESH_APPLIED";
  const contractBlockerForDirection = contractBlocker;

  const routerToNexHeaders = ["x-fallback-request-id", "x-fallback-origin", "x-fallback-hop", "x-fallback-max-hops", "x-fallback-visited", "x-fallback-mode", "idempotency-key"];
  const missingHeaders = routerToNexHeaders.filter((h) => !peer.headers.includes(h));
  let routerToNexConfigured: boolean | null = null;
  let routerToNexDetail = "not evaluated: contract not fresh/applied";
  if (freshApplied) {
    routerToNexConfigured = peer.valid && missingHeaders.length === 0 && peer.modes.includes("auto");
    routerToNexDetail = !peer.present
      ? "blocked: peer contract has no fallback_contract declaration"
      : !peer.valid ? `blocked: fallback_contract invalid (${peer.errors.join(",")})`
      : missingHeaders.length ? `blocked: missing fallback headers (${missingHeaders.join(",")})`
      : !peer.modes.includes("auto") ? "blocked: auto mode not declared"
      : `configured: inbound fallback trace accepted (modes=${peer.modes.join(",")}, headers=ok)`;
  }
  let nexToRouterConfigured: boolean | null = null;
  let nexToRouterDetail = "not evaluated: contract not fresh/applied";
  if (freshApplied) {
    const routerModels = peer.apiFallbackModels.filter((m) => /^model-router\//i.test(m));
    nexToRouterConfigured = peer.valid && peer.apiFallbackEnabled === true && routerModels.length > 0 && !!peer.singleQuotaAuthority;
    nexToRouterDetail = !peer.present
      ? "blocked: peer contract has no fallback_contract declaration"
      : !peer.valid ? `blocked: fallback_contract invalid (${peer.errors.join(",")})`
      : peer.apiFallbackEnabled !== true ? "blocked: peer api_fallback_enabled is not true"
      : routerModels.length === 0 ? "blocked: peer api_fallback_models has no model-router/* allowlist entry"
      : `configured: api_fallback_enabled=true models=${routerModels.join(",")} (configured, not a live-test proof)`;
  }
  const ev = input.liveEvidence ?? {};
  const routerToNexLive: FallbackLiveTestStatus = ev.routerToNex ?? "NOT_RUN";
  const nexToRouterLive: FallbackLiveTestStatus = ev.nexToRouter ?? "NOT_RUN";
  const source = ev.source ?? null;

  const r2n = direction({ name: "router_to_nex", implementation: implOk, contractState, freshApplied, peerConfigured: routerToNexConfigured, peerConfiguredDetail: routerToNexDetail, live: routerToNexLive, liveSource: source, contractBlocker: contractBlockerForDirection });
  const n2r = direction({ name: "nex_to_router", implementation: implOk, contractState, freshApplied, peerConfigured: nexToRouterConfigured, peerConfiguredDetail: nexToRouterDetail, live: nexToRouterLive, liveSource: source, contractBlocker: contractBlockerForDirection });

  const blockers = Array.from(new Set([...(contractBlockerForDirection ? [contractBlockerForDirection] : []), ...r2n.blockers, ...n2r.blockers]));
  const version = probe.contractVersion !== null && probe.contractVersion !== undefined ? String(probe.contractVersion) : null;
  const reason = String(probe.reason ?? (freshApplied ? "contract_ok" : contractState.toLowerCase()));
  const summary = buildFallbackReadinessNote({
    contractState, contractBlocker: contractBlockerForDirection, contractVersion: version, appliedScopes, appliedModels, rejected,
    implementation: implOk ? "IMPLEMENTED" : "MISSING",
    peerPresent: peer.present, peerValid: peer.valid,
    routerToNexConfigured, nexToRouterConfigured,
    routerToNexDetail, nexToRouterDetail,
    routerToNexLive, nexToRouterLive, liveSource: source,
  });
  return {
    schema: "v23.fallbackReadiness.v1",
    evaluatedAt: new Date(now).toISOString(),
    contract: { available, httpStatus: probe.httpStatus ?? null, version, versionSupported: available && !unsupported, stale, clockSkewDetected: skew, state: contractState, freshApplied, realIntegration, appliedScopes, appliedModels, rejected, reason },
    routerImplementation: implOk ? "IMPLEMENTED" : "MISSING",
    peerApiFallback: peer,
    directions: { routerToNex: r2n, nexToRouter: n2r },
    blockers,
    summary,
  };
}

export function buildFallbackReadinessNote(v: {
  contractState: string; contractBlocker?: string | null; contractVersion: string | null; appliedScopes: number; appliedModels: number; rejected: number;
  implementation: "IMPLEMENTED" | "MISSING"; peerPresent: boolean; peerValid: boolean;
  routerToNexConfigured: boolean | null; nexToRouterConfigured: boolean | null;
  routerToNexDetail: string; nexToRouterDetail: string;
  routerToNexLive: FallbackLiveTestStatus; nexToRouterLive: FallbackLiveTestStatus; liveSource: string | null;
}): string {
  const liveSuffix = (s: FallbackLiveTestStatus) => s === "PASS" && v.liveSource ? `PASS (${v.liveSource})` : s;
  if (v.contractState !== "CONTRACT_FRESH_APPLIED") {
    return `Cross-system fallback readiness BLOCKED: ${v.contractState}${v.contractBlocker ? ` [${v.contractBlocker}]` : ""} (version=${v.contractVersion ?? "unknown"}, applied=${v.appliedScopes} scopes/${v.appliedModels} models, rejected=${v.rejected}). Router implementation=${v.implementation}; peer fallback configured=not verified; live tests are not counted as ready. Ignored live-test claims while blocked (not counted as ready): router_to_nex=${liveSuffix(v.routerToNexLive)}, nex_to_router=${liveSuffix(v.nexToRouterLive)}.`;
  }
  return `Cross-system fallback readiness: contract version=${v.contractVersion ?? "unknown"} fresh and applied (${v.appliedScopes} scopes/${v.appliedModels} models, rejected=${v.rejected}). Router implementation=${v.implementation} for both directions. NEX->Router API fallback ${v.nexToRouterConfigured === true ? "CONFIGURED" : "NOT_CONFIGURED"} (${v.nexToRouterDetail}). Router->NEX inbound fallback ${v.routerToNexConfigured === true ? "CONFIGURED" : "NOT_CONFIGURED"} (${v.routerToNexDetail}). Configured does not equal live-tested. Live tests: Router->NEX=${liveSuffix(v.routerToNexLive)}, NEX->Router=${liveSuffix(v.nexToRouterLive)}.`;
}