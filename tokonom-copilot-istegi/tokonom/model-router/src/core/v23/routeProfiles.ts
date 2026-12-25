/**
 * V23 route profiles + sourced route evidence (Google AI Studio / Gemini, PC-use).
 *
 * - Profile/type layer: Dynamic Hybrid, Economy, Balanced, Ultra, Computer Use + the limited
 *   Google AI Studio profile. The four original V17 virtual models remain intact; Computer Use is
 *   capability-gated (vision + tools + verified computer-use) and fails closed when nothing qualifies.
 * - Google research evidence separates official documentation from account-observed state and keeps
 *   unverified values as UNKNOWN / NOT_MEASURED (no invented per-model RPM/TPM/RPD or OSWorld scores).
 * - Primary route selection uses sustainable useful capacity (requests AND tokens AND average
 *   messages/tool calls per task within a quality floor), not raw request limits alone.
 */
import type { QuotaState } from "./quotaRouting.ts";

export type RouteProfileId =
  | "dynamic-hybrid"
  | "economy"
  | "balanced"
  | "ultra"
  | "computer-use"
  | "google-ai-studio-limited";

export interface RouteQualityFloor {
  /** Minimum verified task success rate (independent verified outcomes) required for primary selection. */
  minVerifiedSuccessRate: number;
  /** Minimum verified samples before a model can pass the quality floor. */
  minVerifiedSamples: number;
  requireIndependentVerification: true;
  note: string;
}

export const ROUTE_QUALITY_FLOOR: RouteQualityFloor = {
  minVerifiedSuccessRate: 0.8,
  minVerifiedSamples: 3,
  requireIndependentVerification: true,
  note: "Quality floor applies to verified task outcomes only; unverified models cannot be selected as a verified primary/fallback (fail closed, status BLOCKED_UNVERIFIED).",
};

export interface RouteProfilePolicy {
  id: RouteProfileId;
  label: string;
  kind: "general-hybrid" | "general-fixed" | "computer-use" | "limited";
  limited: boolean;
  virtualModelId: string | null;
  requiredCapabilities: { vision?: boolean; tools?: boolean; computerUse?: boolean; screenshotGrounding?: boolean };
  allowedProviders: string[] | null;
  allowedModelPrefixes: string[] | null;
  requiresAuthority: "nex_authoritative" | null;
  failClosed: true;
  notes: string[];
}

export const ROUTE_PROFILE_POLICIES: Record<RouteProfileId, RouteProfilePolicy> = {
  "dynamic-hybrid": {
    id: "dynamic-hybrid", label: "Dynamic Hybrid", kind: "general-hybrid", limited: false, virtualModelId: "model-router/dynamic-hybrid",
    requiredCapabilities: {}, allowedProviders: null, allowedModelPrefixes: null, requiresAuthority: null, failClosed: true,
    notes: ["Default hybrid controller picks Economy/Balanced/Ultra per task/subtask/agent/phase; excluded only by hard constraints, quota eligibility or capability gates."],
  },
  economy: {
    id: "economy", label: "Economy", kind: "general-fixed", limited: false, virtualModelId: "model-router/economy",
    requiredCapabilities: {}, allowedProviders: null, allowedModelPrefixes: null, requiresAuthority: null, failClosed: true,
    notes: ["Free/zero-list-price first with deterministic-first; mandatory verification remains."],
  },
  balanced: {
    id: "balanced", label: "Balanced", kind: "general-fixed", limited: false, virtualModelId: "model-router/balanced",
    requiredCapabilities: {}, allowedProviders: null, allowedModelPrefixes: null, requiresAuthority: null, failClosed: true,
    notes: ["Expected cost-to-verified-success with free-first and guarded paid escalation inside the finite cap."],
  },
  ultra: {
    id: "ultra", label: "Ultra", kind: "general-fixed", limited: false, virtualModelId: "model-router/ultra",
    requiredCapabilities: {}, allowedProviders: null, allowedModelPrefixes: null, requiresAuthority: null, failClosed: true,
    notes: ["Quality-first; deeper verification; still bounded by quota eligibility and hard constraints."],
  },
  "computer-use": {
    id: "computer-use", label: "Computer Use", kind: "computer-use", limited: true, virtualModelId: "model-router/computer-use",
    requiredCapabilities: { vision: true, tools: true, computerUse: true, screenshotGrounding: true },
    allowedProviders: null, allowedModelPrefixes: null, requiresAuthority: null, failClosed: true,
    notes: [
      "Requires registered vision=true AND tools=true AND verified computer-use qualification (metadata.pcUse.verified=true).",
      "Screenshot-based observe->act->verify only: no DOM/API/AT-SPI-only models; no capability-less text fallback.",
      "Fails closed (503/429 + Retry-After when quota-limited) when no qualified vision+tools model is eligible.",
      "Side-effectful tool calls are never replayed on failover.",
    ],
  },
  "google-ai-studio-limited": {
    id: "google-ai-studio-limited", label: "Google AI Studio (limited)", kind: "limited", limited: true, virtualModelId: null,
    requiredCapabilities: { tools: true }, allowedProviders: ["nex-multichat-live"], allowedModelPrefixes: ["nex-web/aistudio-"], requiresAuthority: "nex_authoritative", failClosed: true,
    notes: [
      "Only the five registered AI Studio web models; NEX shared/quota status is authoritative (router never double counts).",
      "Account observed rate-limited on all five AI Studio tabs (2026-12-25) with no Cloud project/API key/billing: official per-model RPM/TPM/RPD are UNKNOWN; profile remains limited/not eligible until authoritative NEX status reports availability.",
      "Aliases gemini-flash-latest / gemini-flash-lite-latest resolve to unverified hot-swapped targets and are not verified primary/fallback routes.",
    ],
  },
};

// ---------------- Google AI Studio / Gemini sourced evidence (retrieved 2026-12-25) ----------------

export const RESEARCH_DATE = "2026-12-25";
export const GOOGLE_DOC_URLS = {
  models: "https://ai.google.dev/gemini-api/docs/models",
  rateLimits: "https://ai.google.dev/gemini-api/docs/rate-limits",
  pricing: "https://ai.google.dev/gemini-api/docs/pricing",
  computerUse: "https://ai.google.dev/gemini-api/docs/computer-use",
  helium: "https://ai.google.dev/gemini-api/docs/models/gemini-helium",
  flash38: "https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash",
  flashLite35: "https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite",
  studioRateLimit: "https://aistudio.google.com/rate-limit?timeRange=last-28-days",
  studioProjects: "https://aistudio.google.com/projects",
  studioApiKeys: "https://aistudio.google.com/app/apikey",
  studioBilling: "https://aistudio.google.com/billing",
  osworldHome: "https://os-world.github.io/",
  osworldVerifiedBlog: "https://xlang.ai/blog/osworld-verified",
  osworldV2: "https://osworld-v2.xlang.ai/",
  osworldPaper: "https://arxiv.org/abs/2404.07972",
  osworldV2Paper: "https://arxiv.org/abs/2606.29537",
} as const;

export interface GoogleAiStudioModelEvidence {
  key: string;
  nexModelId: string;
  apiModelId: string;
  displayName: string;
  releaseStage: "stable" | "latest-alias-unverified";
  official: {
    modelCode: string;
    releaseStatus: string;
    description: string;
    contextWindow: number | null;
    maxOutput: number | null;
    inputModalities: string[];
    outputModalities: string[];
    computerUse: boolean;
    functionCalling: boolean;
    structuredOutputs: boolean;
    thinking: string | null;
    caching: string | null;
    freeTier: "free-of-charge" | "UNKNOWN";
    paidInputPerMillionUsd: number | null;
    paidOutputPerMillionUsd: number | null;
    priceNote: string | null;
    source: { url: string; retrievedAt: string; scope: string; confidence: "high" | "medium" | "low" | "unknown" };
  };
  officialRateLimits: {
    verified: false;
    rpm: null; tpm: null; rpd: null;
    note: string;
    source: { url: string; retrievedAt: string; scope: string; confidence: "high" | "medium" | "low" | "unknown" };
  };
  accountObserved: {
    state: "limited";
    signal: string;
    observedAt: string;
    source: string;
    eligibility: false;
    confidence: "medium";
  };
  capacity: {
    rpm: null; tpm: null; rpd: null; tokensPerDay: null;
    avgMessagesPerTask: null; avgTokensPerTask: null; avgToolCallsPerTask: null;
    estimatedSuccessfulTasksPerDay: null;
    bottleneck: "UNKNOWN";
    latencyMs: null; errorRate: null;
    note: string;
  };
  pcUse: {
    officialSupported: boolean;
    screenshotBased: boolean;
    toolCallingOfficial: boolean;
    structuredGroundingOfficial: boolean;
    pcUseVerified: false;
    osworldScores: { model: string; osWorldVersion: string; score: null; status: "NOT_MEASURED" }[];
    note: string;
    source: { url: string; retrievedAt: string; scope: string; confidence: "high" | "medium" | "low" | "unknown" };
  };
}

const ACCOUNT_OBSERVED_AT = "2026-12-25T06:04:38.016Z";
const GOOGLE_ACCOUNT_OBSERVATION = {
  state: "limited" as const,
  signal: "AI Studio web UI tabs for all five models show: \"You've reached your rate limit. Please try again later.\" /rate-limit?timeRange=last-28-days shows \"No Cloud Projects Available\"; /projects empty; /app/apikey has no keys; /billing shows \"No billing account\".",
  observedAt: ACCOUNT_OBSERVED_AT,
  source: "Google AI Studio web UI via existing authorized Chrome session (read-only observation; no API key, no project import, no billing activation)",
  eligibility: false as const,
  confidence: "medium" as const,
};

function officialRateLimitNote(): string {
  return "Official rate-limit docs describe per-project RPM + TPM + RPD (each can trigger 429) and RPD reset at midnight Pacific; exact per-model/per-tier limits are only shown in the AI Studio Rate Limit page, which is unavailable for this account (no Cloud project imported). Per-model RPM/TPM/RPD, rolling spend, and daily token caps remain UNKNOWN for this account.";
}

function capacityNote(): string {
  return "UNKNOWN: no verified direct API quota headers, no project quota page, no average messages/tokens/tool-calls per task measured; requests alone are insufficient for sustainable capacity, so estimated successful tasks/day is NOT_MEASURED.";
}

export const GOOGLE_AI_STUDIO_MODELS: GoogleAiStudioModelEvidence[] = [
  {
    key: "gemini-helium",
    nexModelId: "nex-web/aistudio-gemini-helium",
    apiModelId: "gemini-helium",
    displayName: "Gemini Helium",
    releaseStage: "stable",
    official: {
      modelCode: "gemini-helium",
      releaseStatus: "Stable (Gemini 4 family)",
      description: "Best-in-class intelligence with speed and efficiency for high-volume workloads, parallel subagents, and complex everyday tasks; unified 1M-token context with five configurable thinking levels.",
      contextWindow: 1_048_576,
      maxOutput: 1_048_576,
      inputModalities: ["text", "image", "video", "audio", "documents (PDF, Office, OpenDocument)"],
      outputModalities: ["text"],
      computerUse: true,
      functionCalling: true,
      structuredOutputs: true,
      thinking: "minimal, low, medium, high, xhigh",
      caching: "implicit only (explicit caching not supported)",
      freeTier: "free-of-charge",
      paidInputPerMillionUsd: 1.5,
      paidOutputPerMillionUsd: 7.5,
      priceNote: "Output price includes thinking tokens; per 1M tokens USD.",
      source: { url: GOOGLE_DOC_URLS.helium, retrievedAt: RESEARCH_DATE, scope: "Official Gemini API model page (gemini-helium)", confidence: "high" },
    },
    officialRateLimits: { verified: false, rpm: null, tpm: null, rpd: null, note: officialRateLimitNote(), source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE, scope: "Official rate-limits overview (no per-model values for gemini-helium)", confidence: "high" } },
    accountObserved: GOOGLE_ACCOUNT_OBSERVATION,
    capacity: {
      rpm: null, tpm: null, rpd: null, tokensPerDay: null, avgMessagesPerTask: null, avgTokensPerTask: null, avgToolCallsPerTask: null,
      estimatedSuccessfulTasksPerDay: null, bottleneck: "UNKNOWN", latencyMs: null, errorRate: null,
      note: capacityNote(),
    },
    pcUse: {
      officialSupported: true, screenshotBased: true, toolCallingOfficial: true, structuredGroundingOfficial: true, pcUseVerified: false,
      osworldScores: [{ model: "gemini-helium", osWorldVersion: "OSWorld 1.0 / Verified / 2.0 (v2026.06.24 & v2026.08.08 / v2.1 rows) leaderboards", score: null, status: "NOT_MEASURED" }],
      note: "Official computer-use page lists Helium as supported (screenshot-based client-executed actions, intents, safety policies). No OSWorld score for gemini-helium appears in the checked public leaderboards; PC-use qualification NOT verified.",
      source: { url: GOOGLE_DOC_URLS.computerUse, retrievedAt: RESEARCH_DATE, scope: "Official Computer Use model-versions list", confidence: "high" },
    },
  },
  {
    key: "gemini-3-8-flash",
    nexModelId: "nex-web/aistudio-gemini-3-8-flash",
    apiModelId: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    releaseStage: "stable",
    official: {
      modelCode: "gemini-3.8-flash",
      releaseStatus: "Stable (previous-generation Flash per models overview; documented stable model version)",
      description: "Most intelligent Flash model engineered for long-horizon software engineering, autonomous agents, and complex enterprise workflows with Flash speed/cost efficiency.",
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ["text", "image", "video", "audio", "pdf"],
      outputModalities: ["text"],
      computerUse: true,
      functionCalling: true,
      structuredOutputs: true,
      thinking: "low, medium, high (minimal not supported)",
      caching: "supported (see pricing page caching rate)",
      freeTier: "free-of-charge",
      paidInputPerMillionUsd: 0.75,
      paidOutputPerMillionUsd: 3.75,
      priceNote: "$0.75 input / $3.75 output through 2026-12-31; $1.50 / $7.50 from 2027-01-01. Output price includes thinking tokens.",
      source: { url: GOOGLE_DOC_URLS.flash38, retrievedAt: RESEARCH_DATE, scope: "Official Gemini API model page (gemini-3.8-flash) + pricing page", confidence: "high" },
    },
    officialRateLimits: { verified: false, rpm: null, tpm: null, rpd: null, note: officialRateLimitNote(), source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE, scope: "Official rate-limits overview (no per-model values for gemini-3.8-flash)", confidence: "high" } },
    accountObserved: GOOGLE_ACCOUNT_OBSERVATION,
    capacity: {
      rpm: null, tpm: null, rpd: null, tokensPerDay: null, avgMessagesPerTask: null, avgTokensPerTask: null, avgToolCallsPerTask: null,
      estimatedSuccessfulTasksPerDay: null, bottleneck: "UNKNOWN", latencyMs: null, errorRate: null,
      note: capacityNote(),
    },
    pcUse: {
      officialSupported: true, screenshotBased: true, toolCallingOfficial: true, structuredGroundingOfficial: true, pcUseVerified: false,
      osworldScores: [{ model: "gemini-3.8-flash", osWorldVersion: "OSWorld 1.0 / Verified / 2.0 (v2026.06.24 & v2026.08.08 / v2.1 rows) leaderboards", score: null, status: "NOT_MEASURED" }],
      note: "Official computer-use page lists 3.8 Flash as supported. No OSWorld score for gemini-3.8-flash appears in the checked public leaderboards; PC-use qualification NOT verified.",
      source: { url: GOOGLE_DOC_URLS.computerUse, retrievedAt: RESEARCH_DATE, scope: "Official Computer Use model-versions list", confidence: "high" },
    },
  },
  {
    key: "gemini-3-5-flash-lite",
    nexModelId: "nex-web/aistudio-gemini-3-5-flash-lite",
    apiModelId: "gemini-3.5-flash-lite",
    displayName: "Gemini 3.5 Flash-Lite",
    releaseStage: "stable",
    official: {
      modelCode: "gemini-3.5-flash-lite",
      releaseStatus: "Stable (latest update July 2026 per model page)",
      description: "Low-latency, cost-effective multimodal model optimized for high-throughput, low-cost execution for subagent tasks and document parsing.",
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ["text", "image", "video", "audio", "pdf"],
      outputModalities: ["text"],
      computerUse: true,
      functionCalling: true,
      structuredOutputs: true,
      thinking: "supported",
      caching: "supported (context caching price listed)",
      freeTier: "free-of-charge",
      paidInputPerMillionUsd: 0.3,
      paidOutputPerMillionUsd: 2.5,
      priceNote: "$0.30 input (text/image/video/audio) / $2.50 output including thinking tokens.",
      source: { url: GOOGLE_DOC_URLS.flashLite35, retrievedAt: RESEARCH_DATE, scope: "Official Gemini API model page (gemini-3.5-flash-lite) + pricing page", confidence: "high" },
    },
    officialRateLimits: { verified: false, rpm: null, tpm: null, rpd: null, note: officialRateLimitNote(), source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE, scope: "Official rate-limits overview (no per-model values for gemini-3.5-flash-lite)", confidence: "high" } },
    accountObserved: GOOGLE_ACCOUNT_OBSERVATION,
    capacity: {
      rpm: null, tpm: null, rpd: null, tokensPerDay: null, avgMessagesPerTask: null, avgTokensPerTask: null, avgToolCallsPerTask: null,
      estimatedSuccessfulTasksPerDay: null, bottleneck: "UNKNOWN", latencyMs: null, errorRate: null,
      note: capacityNote(),
    },
    pcUse: {
      officialSupported: true, screenshotBased: true, toolCallingOfficial: true, structuredGroundingOfficial: true, pcUseVerified: false,
      osworldScores: [{ model: "gemini-3.5-flash-lite", osWorldVersion: "OSWorld 1.0 / Verified / 2.0 (v2026.06.24 & v2026.08.08 / v2.1 rows) leaderboards", score: null, status: "NOT_MEASURED" }],
      note: "Official computer-use page lists 3.5 Flash-Lite as supported. No OSWorld score for gemini-3.5-flash-lite appears in the checked public leaderboards; PC-use qualification NOT verified.",
      source: { url: GOOGLE_DOC_URLS.computerUse, retrievedAt: RESEARCH_DATE, scope: "Official Computer Use model-versions list", confidence: "high" },
    },
  },
  {
    key: "gemini-flash-latest",
    nexModelId: "nex-web/aistudio-gemini-flash-latest",
    apiModelId: "gemini-flash-latest",
    displayName: "Gemini Flash Latest (alias)",
    releaseStage: "latest-alias-unverified",
    official: {
      modelCode: "gemini-flash-latest",
      releaseStatus: "Latest alias (hot-swapped; 2-week email notice before target changes); resolved target UNVERIFIED; dedicated model doc page returned 404",
      description: "Alias pointing to the latest release for a model variation (can be stable, preview or experimental). Resolved target and its capabilities/limits are not independently verified.",
      contextWindow: null,
      maxOutput: null,
      inputModalities: [],
      outputModalities: [],
      computerUse: false,
      functionCalling: false,
      structuredOutputs: false,
      thinking: null,
      caching: null,
      freeTier: "UNKNOWN",
      paidInputPerMillionUsd: null,
      paidOutputPerMillionUsd: null,
      priceNote: "UNKNOWN while alias target is unverified; no dedicated model page (404).",
      source: { url: GOOGLE_DOC_URLS.models, retrievedAt: RESEARCH_DATE, scope: "Official models page alias definition (#latest); /docs/models/gemini-flash-latest -> 404", confidence: "medium" },
    },
    officialRateLimits: { verified: false, rpm: null, tpm: null, rpd: null, note: officialRateLimitNote(), source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE, scope: "Official rate-limits overview (alias target unverified)", confidence: "high" } },
    accountObserved: GOOGLE_ACCOUNT_OBSERVATION,
    capacity: {
      rpm: null, tpm: null, rpd: null, tokensPerDay: null, avgMessagesPerTask: null, avgTokensPerTask: null, avgToolCallsPerTask: null,
      estimatedSuccessfulTasksPerDay: null, bottleneck: "UNKNOWN", latencyMs: null, errorRate: null,
      note: capacityNote(),
    },
    pcUse: {
      officialSupported: false, screenshotBased: false, toolCallingOfficial: false, structuredGroundingOfficial: false, pcUseVerified: false,
      osworldScores: [{ model: "gemini-flash-latest", osWorldVersion: "OSWorld 1.0 / Verified / 2.0", score: null, status: "NOT_MEASURED" }],
      note: "Alias target is unverified; cannot claim vision/tool/computer-use capability for an unresolved alias. Not qualified for PC-use routing.",
      source: { url: GOOGLE_DOC_URLS.models, retrievedAt: RESEARCH_DATE, scope: "Official models page alias definition", confidence: "medium" },
    },
  },
  {
    key: "gemini-flash-lite-latest",
    nexModelId: "nex-web/aistudio-gemini-flash-lite-latest",
    apiModelId: "gemini-flash-lite-latest",
    displayName: "Gemini Flash-Lite Latest (alias)",
    releaseStage: "latest-alias-unverified",
    official: {
      modelCode: "gemini-flash-lite-latest",
      releaseStatus: "Latest alias (hot-swapped; 2-week email notice before target changes); resolved target UNVERIFIED; dedicated model doc page returned 404",
      description: "Alias pointing to the latest release for a model variation. Resolved target and its capabilities/limits are not independently verified.",
      contextWindow: null,
      maxOutput: null,
      inputModalities: [],
      outputModalities: [],
      computerUse: false,
      functionCalling: false,
      structuredOutputs: false,
      thinking: null,
      caching: null,
      freeTier: "UNKNOWN",
      paidInputPerMillionUsd: null,
      paidOutputPerMillionUsd: null,
      priceNote: "UNKNOWN while alias target is unverified; no dedicated model page (404).",
      source: { url: GOOGLE_DOC_URLS.models, retrievedAt: RESEARCH_DATE, scope: "Official models page alias definition (#latest); no dedicated doc page", confidence: "medium" },
    },
    officialRateLimits: { verified: false, rpm: null, tpm: null, rpd: null, note: officialRateLimitNote(), source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE, scope: "Official rate-limits overview (alias target unverified)", confidence: "high" } },
    accountObserved: GOOGLE_ACCOUNT_OBSERVATION,
    capacity: {
      rpm: null, tpm: null, rpd: null, tokensPerDay: null, avgMessagesPerTask: null, avgTokensPerTask: null, avgToolCallsPerTask: null,
      estimatedSuccessfulTasksPerDay: null, bottleneck: "UNKNOWN", latencyMs: null, errorRate: null,
      note: capacityNote(),
    },
    pcUse: {
      officialSupported: false, screenshotBased: false, toolCallingOfficial: false, structuredGroundingOfficial: false, pcUseVerified: false,
      osworldScores: [{ model: "gemini-flash-lite-latest", osWorldVersion: "OSWorld 1.0 / Verified / 2.0", score: null, status: "NOT_MEASURED" }],
      note: "Alias target is unverified; cannot claim vision/tool/computer-use capability for an unresolved alias. Not qualified for PC-use routing.",
      source: { url: GOOGLE_DOC_URLS.models, retrievedAt: RESEARCH_DATE, scope: "Official models page alias definition", confidence: "medium" },
    },
  },
];

/** Account-level evidence captured 2026-12-25 (no PII, no secrets). */
export const GOOGLE_ACCOUNT_EVIDENCE = {
  observedAt: ACCOUNT_OBSERVED_AT,
  accountPlan: { billingAccount: "none observed (/billing shows 'No billing account')", paidPlanActivated: false, cloudProjectsImported: 0, apiKeys: 0 },
  rateLimitPage: "https://aistudio.google.com/rate-limit?timeRange=last-28-days -> 'No Cloud Projects Available'",
  webModelTabs: "gemini-helium, gemini-3.8-flash, gemini-3.5-flash-lite, gemini-flash-latest, gemini-flash-lite-latest all returned 'You've reached your rate limit. Please try again later.'",
  perProjectApiLimits: "NOT_MEASURED (no imported/authorized Cloud project or API key; official per-model RPM/TPM/RPD unavailable)",
  officialGeneralLimitsOnly: {
    freeTierSharedLimitsDoc: "RPM, TPM, RPD applied per project and each can trigger rate limits; RPD resets at midnight Pacific; exact model/tier limits shown in AI Studio Rate Limit page; spent-based rolling 10-minute limits (Free: N/A); Google Search grounding default 1,500 RPD on Gemini 3+ models; priority 0.3x standard; batch separate.",
    source: { url: GOOGLE_DOC_URLS.rateLimits, retrievedAt: RESEARCH_DATE },
  },
};

// ---------------- OSWorld evidence (retrieved 2026-12-25) ----------------

export const OSWORLD_EVIDENCE = {
  retrievedAt: RESEARCH_DATE,
  versions: {
    v1: { name: "OSWorld (v1)", tasks: 369, note: "8 Google Drive tasks may require manual setup or may be excluded for a 361-task evaluation; original paper reports best model 12.24% vs human 72.36% (paper abstract).", source: [GOOGLE_DOC_URLS.osworldHome, GOOGLE_DOC_URLS.osworldPaper] },
    verified: {
      name: "OSWorld-Verified (blog 2025-07-28)",
      note: "Refined benchmark with 300+ fixes, AWS support, verified default leaderboard. Blog reports agentic frameworks 45-61%, advanced foundation models 35-44%, specialized 25-40%; CoACT-1 60.76% best; Claude 4 Sonnet 43.9% among foundation models. Step settings vary by model; see leaderboard/harness for exact step budget.",
      source: [GOOGLE_DOC_URLS.osworldVerifiedBlog],
    },
    v2: {
      name: "OSWorld 2.0 (paper/leaderboard; page notes '2026-06-26 OSWorld 2.0 is now available')",
      tasks: 108,
      harnessNotes: "Long-horizon workflows; median human time ~1.6h; >250 average agent steps; 27.25 avg scoring checkpoints; primary metric in abstract: binary completion at 500 steps (plus partial reward). Leaderboard 'Version' column includes v2026.06.24, v2026.08.08 and v2.1 rows; do not mix versions/metrics.",
      leaderboardFullSetRendered: [
        { rank: 1, model: "Claude Opus 5", effort: "max", version: "v2026.08.08", outputTokens: "103K", binaryReward: 0.314, partialReward: 0.683, harness: "Batched tool (per detailed table)" },
        { rank: 2, model: "Claude Opus 5", effort: "xhigh", version: "v2026.08.08", outputTokens: "73.1K", binaryReward: 0.302, partialReward: 0.677 },
        { rank: 3, model: "Claude Opus 5", effort: "high", version: "v2026.08.08", outputTokens: "56.8K", binaryReward: 0.290, partialReward: 0.638 },
        { rank: 4, model: "GPT-5.6 Sol", effort: "max", version: "v2026.08.08", outputTokens: "36.1K", binaryReward: 0.273, partialReward: 0.627 },
        { rank: 5, model: "Claude Opus 5", effort: "medium", version: "v2026.08.08", outputTokens: "40.8K", binaryReward: 0.253, partialReward: 0.605 },
        { rank: 7, model: "Claude Opus 4.8", effort: "max", version: "v2026.06.24", outputTokens: "244K", binaryReward: 0.206, partialReward: 0.548, note: "Abstract reports 20.6% binary at 500 steps, 54.8% partial" },
        { rank: 13, model: "GPT-5.5", effort: "xhigh", version: "v2026.06.24", outputTokens: "38.6K", binaryReward: 0.139, partialReward: 0.475, note: "Abstract: GPT-5.5 plateaus near 14%" },
        { rank: 14, model: "Claude Opus 5", effort: "low", version: "v2.1", outputTokens: "", binaryReward: 0.1881, partialReward: 0.5909, note: "Detailed table lists 'Low / Batch tool / v2.1' 18.81% binary / 59.09% partial (different version v2.1; not comparable to v2026.08.08 rows)" },
        { rank: 17, model: "MuseSpark 1.2", effort: "xhigh", version: "v2.1", binaryReward: 0.1584, partialReward: 0.4408 },
        { rank: 18, model: "Kimi 2.6", effort: "enabled", version: "v2026.06.24", binaryReward: 0.046, partialReward: 0.221, costUsd: 6.6 },
        { rank: 19, model: "MiniMax M3", effort: "enabled", version: "v2026.06.24", binaryReward: 0.046, partialReward: 0.223, costUsd: 2.4 },
        { rank: 20, model: "Qwen 3.7-Plus", effort: "thinking", version: "v2026.06.24", binaryReward: 0.028, partialReward: 0.215, costUsd: 3.8 },
      ],
      geminiModelsOnPublicTable: "None of gemini-helium, gemini-3.8-flash, gemini-3.5-flash-lite, gemini-flash-latest, gemini-flash-lite-latest appear in the checked OSWorld 2.0 rendered leaderboard; scores NOT_MEASURED. Do not borrow scores from other Gemini versions or other benchmarks.",
      source: [GOOGLE_DOC_URLS.osworldV2, GOOGLE_DOC_URLS.osworldV2Paper],
    },
  },
  localPcUseSampleMatrixNote: "Local controlled Windows sample tasks via Nexowire (authorized 2026-12-24, DESKTOP-ONDD84S) are recorded separately in research/live-integration evidence; they validate observe->act->verify mechanics and are not OSWorld benchmark scores.",
} as const;

// ---------------- Google AI Studio primary/fallback selection ----------------

export interface GoogleRouteObservation {
  modelKey: string;
  eligible: boolean;
  quotaState: QuotaState;
  verifiedQuality: number | null;
  verifiedSamples: number | null;
  windows?: Array<{ kind: string; limit: number | null; remaining: number | null; windowMs: number | null; unit: "requests" | "tokens" | "usd" | "count" }>;
  avgMessagesPerTask?: number | null;
  avgTokensPerTask?: number | null;
  avgToolCallsPerTask?: number | null;
  latencyMs?: number | null;
  errorRate?: number | null;
}

export interface GoogleRouteEvaluation {
  modelKey: string;
  nexModelId: string;
  releaseStage: GoogleAiStudioModelEvidence["releaseStage"];
  meetsQualityFloor: boolean;
  qualityReasons: string[];
  quotaUsable: boolean;
  estimatedSuccessfulTasksPerDay: number | null;
  bottleneck: string;
  estimatedDailyRequests: number | null;
  estimatedDailyTokens: number | null;
  avgMessagesPerTask: number | null;
  avgTokensPerTask: number | null;
  avgToolCallsPerTask: number | null;
  latencyMs: number | null;
  errorRate: number | null;
  reasons: string[];
}

export interface GoogleRouteSelection {
  status: "SELECTED" | "BLOCKED_UNVERIFIED" | "NO_CAPACITY";
  primary: GoogleRouteEvaluation | null;
  backups: GoogleRouteEvaluation[];
  provisionalOrder: string[];
  qualityFloor: RouteQualityFloor;
  evaluations: GoogleRouteEvaluation[];
  methodology: string[];
}

function finitePositive(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Evaluate a Google AI Studio model observation for sustainable useful capacity.
 * Tasks/day = min over windows of request/token budget divided by per-task averages; raw requests alone
 * are not accepted as capacity (token window and per-task token average are mandatory, otherwise
 * estimated tasks/day stays null and the model cannot be primary).
 */
export function evaluateGoogleRoute(input: GoogleRouteObservation): GoogleRouteEvaluation {
  const meta = GOOGLE_AI_STUDIO_MODELS.find((m) => m.key === input.modelKey);
  const qualityReasons: string[] = [];
  const reasons: string[] = [];
  const samples = input.verifiedSamples ?? 0;
  const quality = input.verifiedQuality;
  let meetsQualityFloor = true;
  if (quality === null || quality === undefined) { meetsQualityFloor = false; qualityReasons.push("no verified quality outcomes (UNKNOWN)"); }
  else if (samples < ROUTE_QUALITY_FLOOR.minVerifiedSamples) { meetsQualityFloor = false; qualityReasons.push(`verified samples ${samples} < floor ${ROUTE_QUALITY_FLOOR.minVerifiedSamples}`); }
  else if (quality < ROUTE_QUALITY_FLOOR.minVerifiedSuccessRate) { meetsQualityFloor = false; qualityReasons.push(`verified quality ${quality} < floor ${ROUTE_QUALITY_FLOOR.minVerifiedSuccessRate}`); }
  const quotaUsable = input.eligible && input.quotaState !== "limited" && input.quotaState !== "cooldown" && input.quotaState !== "unavailable" && input.quotaState !== "degraded";
  if (!quotaUsable) reasons.push(`quota state ${input.quotaState}${input.eligible ? "" : " (ineligible)"}`);
  if (meta?.releaseStage === "latest-alias-unverified") reasons.push("unresolved hot-swapped alias target (unverified)");
  const avgMessagesPerTask = finitePositive(input.avgMessagesPerTask);
  const avgTokensPerTask = finitePositive(input.avgTokensPerTask);
  const avgToolCallsPerTask = input.avgToolCallsPerTask ?? null;
  if (avgMessagesPerTask === null) reasons.push("average messages per task UNKNOWN (requests-only capacity insufficient)");
  if (avgTokensPerTask === null) reasons.push("average tokens per task UNKNOWN (token capacity cannot be computed)");
  const windows = input.windows ?? [];
  if (!windows.some((w) => w.unit === "tokens" && (w.remaining ?? w.limit) !== null)) reasons.push("token window UNKNOWN (limits unverified)");
  if (!windows.some((w) => w.unit === "requests" && (w.remaining ?? w.limit) !== null)) reasons.push("request window UNKNOWN (limits unverified)");
  let dailyRequests: number | null = null;
  let dailyTokens: number | null = null;
  const dailyTaskCandidates: Array<{ tasks: number; bottleneck: string }> = [];
  for (const w of windows) {
    const budget = w.remaining !== null ? w.remaining : w.limit;
    if (budget === null || budget === undefined) continue;
    const wm = w.windowMs;
    if (wm !== null && wm !== undefined && wm !== 86_400_000) {
      if (wm <= 0) continue;
      const perDay = 86_400_000 / wm;
      const fullBudget = w.limit !== null ? w.limit * perDay : budget * perDay;
      if (w.unit === "requests") {
        dailyRequests = dailyRequests === null ? fullBudget : Math.min(dailyRequests, fullBudget);
        if (avgMessagesPerTask !== null) dailyTaskCandidates.push({ tasks: fullBudget / avgMessagesPerTask, bottleneck: `${w.kind} (${w.limit ?? budget} per ${Math.round(wm / 1000)}s)` });
      } else if (w.unit === "tokens") {
        dailyTokens = dailyTokens === null ? fullBudget : Math.min(dailyTokens, fullBudget);
        if (avgTokensPerTask !== null) dailyTaskCandidates.push({ tasks: fullBudget / avgTokensPerTask, bottleneck: `${w.kind} (${w.limit ?? budget} tokens per ${Math.round(wm / 1000)}s)` });
      }
      continue;
    }
    if (w.unit === "requests") {
      dailyRequests = dailyRequests === null ? budget : Math.min(dailyRequests, budget);
      if (avgMessagesPerTask !== null) dailyTaskCandidates.push({ tasks: Math.floor(budget / avgMessagesPerTask), bottleneck: `${w.kind} requests` });
    } else if (w.unit === "tokens") {
      dailyTokens = dailyTokens === null ? budget : Math.min(dailyTokens, budget);
      if (avgTokensPerTask !== null) dailyTaskCandidates.push({ tasks: Math.floor(budget / avgTokensPerTask), bottleneck: `${w.kind} tokens` });
    }
  }
  let estimated: number | null = null;
  let bottleneck = "UNKNOWN";
  if (dailyTaskCandidates.length >= 2 && dailyTaskCandidates.some((c) => c.bottleneck.includes("token") || c.bottleneck.includes("tokens")) && dailyTaskCandidates.some((c) => c.bottleneck.includes("request"))) {
    const worst = dailyTaskCandidates.reduce((a, b) => (b.tasks < a.tasks ? b : a));
    estimated = Math.max(0, Math.floor(worst.tasks));
    bottleneck = worst.bottleneck;
  }
  if (estimated === null) reasons.push("estimated successful tasks/day NOT_MEASURED (needs verified request AND token windows plus per-task averages)");
  return {
    modelKey: input.modelKey,
    nexModelId: meta?.nexModelId ?? "",
    releaseStage: meta?.releaseStage ?? "latest-alias-unverified",
    meetsQualityFloor,
    qualityReasons,
    quotaUsable,
    estimatedSuccessfulTasksPerDay: estimated,
    bottleneck,
    estimatedDailyRequests: dailyRequests,
    estimatedDailyTokens: dailyTokens,
    avgMessagesPerTask,
    avgTokensPerTask,
    avgToolCallsPerTask,
    latencyMs: input.latencyMs ?? null,
    errorRate: input.errorRate ?? null,
    reasons: [...qualityReasons, ...reasons],
  };
}

/**
 * Select primary + verified backups. Primary requires: meets quality floor, usable quota AND a
 * computed sustainable estimatedSuccessfulTasksPerDay (requests AND tokens considered). Backups are
 * kept only if they also pass the quality floor + quota usability (verified), ranked by tasks/day,
 * then latency, then lower known cost per million output tokens.
 */
export function selectGoogleAiStudioRoute(observations: GoogleRouteObservation[]): GoogleRouteSelection {
  const evaluations = observations.map(evaluateGoogleRoute);
  const priceOf = (key: string): number => GOOGLE_AI_STUDIO_MODELS.find((m) => m.key === key)?.official.paidOutputPerMillionUsd ?? Number.POSITIVE_INFINITY;
  const ranked = [...evaluations].sort((a, b) => {
    const at = a.estimatedSuccessfulTasksPerDay ?? -1;
    const bt = b.estimatedSuccessfulTasksPerDay ?? -1;
    if (bt !== at) return bt - at;
    const al = a.latencyMs ?? Number.POSITIVE_INFINITY;
    const bl = b.latencyMs ?? Number.POSITIVE_INFINITY;
    if (al !== bl) return al - bl;
    const ap = priceOf(a.modelKey);
    const bp = priceOf(b.modelKey);
    if (ap !== bp) return ap - bp;
    return a.modelKey.localeCompare(b.modelKey);
  });
  const eligiblePrimary = ranked.filter((e) => e.meetsQualityFloor && e.quotaUsable && e.estimatedSuccessfulTasksPerDay !== null && e.releaseStage !== "latest-alias-unverified");
  const verifiedBackups = ranked.filter((e) => e.meetsQualityFloor && e.quotaUsable && e.estimatedSuccessfulTasksPerDay !== null && e.releaseStage !== "latest-alias-unverified");
  const provisionalOrder = [...evaluations]
    .sort((a, b) => {
      const stageRank = (s: string) => (s === "stable" ? 0 : 1);
      const sr = stageRank(a.releaseStage) - stageRank(b.releaseStage);
      if (sr !== 0) return sr;
      const pr = priceOf(a.modelKey) - priceOf(b.modelKey);
      if (pr !== 0) return pr;
      return a.modelKey.localeCompare(b.modelKey);
    })
    .map((e) => e.modelKey);
  const hasAnyQuotaUsable = evaluations.some((e) => e.quotaUsable);
  const anyQuality = evaluations.some((e) => e.meetsQualityFloor);
  let status: GoogleRouteSelection["status"];
  if (eligiblePrimary.length) status = "SELECTED";
  else if (!hasAnyQuotaUsable || !anyQuality) status = "BLOCKED_UNVERIFIED";
  else status = "NO_CAPACITY";
  const primary = eligiblePrimary[0] ?? null;
  const backups = primary ? verifiedBackups.filter((e) => e.modelKey !== primary.modelKey) : [];
  return {
    status,
    primary,
    backups,
    provisionalOrder,
    qualityFloor: ROUTE_QUALITY_FLOOR,
    evaluations,
    methodology: [
      "1) Quality floor: verified task success >= 80% over >= 3 independently verified outcomes; unverified models never selected as primary/fallback.",
      "2) Quota usability: state available/unknown with router/NEX eligibility; limited/cooldown/degraded/unavailable excluded.",
      "3) Sustainable capacity: estimated tasks/day = min(requests/day / avg messages per task, tokens/day / avg tokens per task) with token windows and per-task token averages REQUIRED; requests alone are insufficient.",
      "4) Tie-breakers: lower latency, then lower known paid output price; unresolved hot-swapped aliases excluded from verified primary/fallback.",
      "5) Fixed/rolling distinctions retained: non-daily rolling/fixed windows are normalized to 24h only when windowMs is known; timezone reset kept in the window metadata; unknown stays null.",
    ],
  };
}

// ---------------- PC-use capability gate + ranking ----------------

export interface PcUseCandidate {
  ref: string;
  providerId: string;
  modelId: string;
  vision: boolean | null;
  tools: boolean | null;
  adapterToolCalling?: boolean | null;
  computerUseVerified: boolean;
  screenshotGroundingVerified?: boolean;
  quotaEligible: boolean;
  quotaState: QuotaState;
  quotaRemainingRatio?: number | null;
  quotaRemaining?: number | null;
  verifiedSuccessRate?: number | null;
  verifiedSamples?: number | null;
  latencyMs?: number | null;
  toolReliability?: number | null;
  pcUseTaskSuccess?: number | null;
}

export interface PcUseRanking {
  status: "SELECTED" | "NO_QUALIFIED_PC_USE_MODEL";
  primary: { ref: string; score: number; reasons: string[] } | null;
  fallback: Array<{ ref: string; score: number; reasons: string[] }>;
  qualified: Array<{ ref: string; score: number; reasons: string[] }>;
  rejected: Array<{ ref: string; reasons: string[] }>;
  requirements: string[];
}

/**
 * Rank PC-use routes strictly: vision + reliable tool calling + verified computer-use capability are
 * mandatory hard gates (no capability-less fallback). Ranking then combines quota headroom, verified
 * success, latency and tool reliability.
 */
export function rankPcUseCandidates(candidates: PcUseCandidate[]): PcUseRanking {
  const qualified: Array<{ ref: string; score: number; reasons: string[] }> = [];
  const rejected: Array<{ ref: string; reasons: string[] }> = [];
  for (const c of candidates) {
    const reasons: string[] = [];
    if (c.vision !== true) reasons.push("vision/screenshot capability not verified true");
    if (c.tools !== true) reasons.push("tool calling not reported true");
    if (c.adapterToolCalling === false) reasons.push("adapter toolCalling not negotiated");
    if (c.computerUseVerified !== true) reasons.push("computer-use qualification not verified (no capability-less fallback)");
    if (c.screenshotGroundingVerified === false) reasons.push("screenshot grounding not verified");
    if (c.quotaEligible !== true) reasons.push(`quota state ${c.quotaState} (ineligible)`);
    if (reasons.length) { rejected.push({ ref: c.ref, reasons }); continue; }
    const quotaScore = c.quotaState === "available" ? (c.quotaRemainingRatio ?? 0.6) * 0.30 + (c.quotaRemaining !== null && c.quotaRemaining !== undefined ? 0.05 : 0) : c.quotaState === "unknown" ? 0.12 : 0;
    const successScore = (c.pcUseTaskSuccess ?? c.verifiedSuccessRate ?? 0.5) * (c.verifiedSamples && c.verifiedSamples >= ROUTE_QUALITY_FLOOR.minVerifiedSamples ? 0.35 : 0.15);
    const latencyScore = c.latencyMs && c.latencyMs > 0 ? Math.max(0, 0.15 - Math.min(0.15, c.latencyMs / 60_000 * 0.15)) : 0.05;
    const toolScore = (c.toolReliability ?? (c.verifiedSamples && c.verifiedSamples >= 3 ? 0.6 : 0.35)) * 0.20;
    const score = Number((quotaScore + successScore + latencyScore + toolScore).toFixed(4));
    const why = [`quota=${c.quotaState}`, `vision=true`, `tools=true`, `computerUseVerified=true`, `success=${c.pcUseTaskSuccess ?? c.verifiedSuccessRate ?? "UNKNOWN"}`, `latencyMs=${c.latencyMs ?? "UNKNOWN"}`, `toolReliability=${c.toolReliability ?? "UNKNOWN"}`];
    qualified.push({ ref: c.ref, score, reasons: why });
  }
  qualified.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
  return {
    status: qualified.length ? "SELECTED" : "NO_QUALIFIED_PC_USE_MODEL",
    primary: qualified[0] ?? null,
    fallback: qualified.slice(1),
    qualified,
    rejected,
    requirements: ["vision/screenshot=true", "tools=true", "computerUseVerified=true", "quota eligible", "no capability-less fallback"],
  };
}

/** Current registered-model capability summary used by live status: no model passes the PC-use gate yet. */
export function gatingSummaryForRegisteredModels(models: Array<{ ref: string; vision: boolean | null; tools: boolean | null; computerUseVerified?: boolean }>): PcUseRanking {
  return rankPcUseCandidates(models.map((m) => ({
    ref: m.ref, providerId: m.ref.split("/")[0] ?? "", modelId: m.ref, vision: m.vision, tools: m.tools,
    computerUseVerified: m.computerUseVerified === true, quotaEligible: false, quotaState: "unknown" as QuotaState,
  })));
}
