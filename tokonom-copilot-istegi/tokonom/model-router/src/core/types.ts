export type PrivacyClass = "public" | "synthetic" | "private" | "sensitive";
export type RouterMode = "quality-first" | "balanced" | "cheap-first" | "free-only";
export type Pressure = "normal" | "guarded" | "critical" | "exhausted";
/** Adaptive quota work mode: NORMAL (quality-first), ECONOMY (free priority), CRITICAL (free master / paid reserved), FREE (free only). */
export type WorkMode = "NORMAL" | "ECONOMY" | "CRITICAL" | "FREE";
export type WorkModeOverride = WorkMode | "auto";
export interface AdaptiveModePolicy {
  /** Initial thresholds are configurable (not immutable rules). A meter at/above a threshold escalates the mode. */
  economyPct: number;
  criticalPct: number;
  freePct: number;
  /** Margin below a threshold required before de-escalating (prevents NORMAL <-> FREE flapping). */
  hysteresisPct: number;
  cooldownMs: number;
  freeRecoveryCooldownMs: number;
  /** How far ahead (minutes) local rolling burn rate is projected to escalate early; 0 disables projection. */
  burnProjectionMinutes: number;
  /** After a FREE -> paid-capable upgrade, keep a working free master unless the paid candidate shows a clear advantage. */
  freeProtectionMs: number;
}
export type PolicyClass = "zero_retention" | "retained_no_train" | "retained_train" | "not_zdr" | "unknown";

export const CATEGORIES = [
  "planning",
  "architecture",
  "algorithms",
  "math_logic",
  "rust",
  "python",
  "cpp",
  "csharp",
  "javascript",
  "typescript",
  "powershell",
  "backend",
  "frontend",
  "repo_analysis",
  "long_context",
  "refactoring",
  "debugging",
  "memory_management",
  "concurrency",
  "security",
  "testing",
  "cicd",
  "mcp_tool_calling",
  "documentation",
  "visual",
  "instruction_following",
  "error_recovery",
  "completion",
] as const;
export type TaskCategory = (typeof CATEGORIES)[number];

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface ModelCostTier {
  fromContext?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelEntry {
  providerID: string;
  modelID: string;
  name: string;
  free: boolean;
  context: number;
  maxOutput: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers: ModelCostTier[];
  variants: string[];
  modalities: string[];
  tools: boolean;
  structuredOutput: boolean;
  reasoning: boolean;
  status: string;
  enabled: boolean;
  /** Set when removed from the live catalog or disabled for candidate selection; persisted state is kept for history. */
  family: string;
  description: string;
  policyClass: PolicyClass;
  policyNote: string;
  policySource: string;
  /** Hash of the capability/pricing/limit shape used to detect model revisions (version changes). */
  revision?: string;
  /** Raw provider/model API record when available. */
  raw?: any;
}

export interface TaskProfile {
  category: TaskCategory;
  categories: TaskCategory[];
  difficulty: 0 | 1 | 2 | 3 | 4;
  privacy: PrivacyClass;
  requiresVision: boolean;
  contextTokens: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  agent?: string;
  role?: string;
  preferDifferentFamily?: boolean;
  excludeModels?: string[];
  excludeFamilies?: string[];
}

export interface QuotaMeter {
  percent: number;
  limited: boolean;
  resetsAt: number;
}

export interface QuotaSnapshot {
  capturedAt: number;
  rolling: QuotaMeter;
  weekly: QuotaMeter;
  monthly: QuotaMeter;
  source: "live" | "cache" | "unavailable";
}

export interface ModelRunStats {
  providerID: string;
  modelID: string;
  variant?: string;
  n: number;
  successes: number;
  failures: number;
  successRate: number;
  costUsdAvg: number;
  lastUpdated: number;
}

export interface Candidate {
  providerID: string;
  modelID: string;
  variant?: string;
  model: ModelEntry;
  score: number;
  quality: number;
  costPenalty: number;
  costNorm: number;
  prior: number;
  empiricalN: number;
  /** Abstract reasoning effort label for the model+variant candidate. */
  effort?: string;
  /** Expected verified-success probability (joint model-effort estimate). */
  expectedSuccess?: number;
  /** Expected total allowance estimate (USD list-price proxy) for the attempt + recovery. */
  expectedCostUsd?: number;
  reasons: string[];
}

export interface RoutingDecision {
  sessionID?: string;
  kind: "primary" | "compaction" | "title" | "generate";
  chosen: ModelRef | null;
  previous: ModelRef | null;
  changed: boolean;
  auto: boolean;
  locked: boolean;
  mode: RouterMode;
  profile: TaskProfile;
  pressure: Pressure;
  reason: string;
  scores: Candidate[];
  verified?: boolean;
  actual?: ModelRef | null;
  decisionId?: number;
  /** Estimated cache/context cost of switching to the chosen model (USD list-price proxy). */
  transitionCostUsd?: number;
  /** Adaptive quota work mode at decision time. */
  workMode?: WorkMode;
  /** True when no allowed candidate exists (e.g. FREE mode with no accessible/policy-safe free model); caller must checkpoint and stop. */
  blocked?: boolean;
  /** Deterministic recovery action chosen for a failure (if any). */
  recoveryAction?: string;
}

export interface FailureClass {
  code:
    | "wrong_algorithm"
    | "missing_requirement"
    | "wrong_file_or_symbol"
    | "insufficient_context"
    | "tool_calling_error"
    | "compile_error"
    | "test_failure"
    | "wrong_assumption"
    | "infinite_loop"
    | "rate_limit"
    | "quota_exhausted"
    | "free_limit_go_active"
    | "provider_access_error"
    | "bad_reasoning_variant"
    | "timeout"
    | "unknown";
  providerError?: boolean;
  quota?: boolean;
  rateLimit?: boolean;
  /** Free-tier refusal on a workspace with OpenCode Go active (provider.go-active): switch to a Go model, never retry in place. */
  freeLimitGoActive?: boolean;
}

export interface PairStats {
  a: string;
  b: string;
  n: number;
  aOnly: number;
  bOnly: number;
  both: number;
  neither: number;
  pBGivenAFail: number;
  pBGivenAFailLower: number;
  uniqueB: number;
  jointFailure: number;
  phi: number;
  lift: number;
  unionSuccess: number;
}
