/**
 * V17 four-profile contracts: model-router/economy, model-router/balanced, model-router/ultra,
 * model-router/dynamic-hybrid (default/recommended). One shared kernel; profiles differ only by
 * objective weights, reasoning/verification policy, escalation and resource policy.
 *
 * Hard user constraints dominate every profile and are inherited monotonically by child agents.
 * No profile may bypass the verification gate. No paid capability is enabled without explicit
 * authorization plus a finite budget cap; free-only always dominates.
 *
 * Legacy eight-profile / old names are accepted only as safe migration aliases mapped onto the
 * four contracts and folded feature policies (zero -> economy free-only + deterministic-first,
 * performance -> balanced adaptive scheduling, fastest -> balanced critical-path priority,
 * intelligence -> ultra, auto -> dynamic-hybrid).
 */

export const V17_PROFILES_VERSION = "v17.profiles.1";

export type CoreProfileId = "economy" | "balanced" | "ultra";
/** `computer-use` is a limited, capability-gated profile; it is not a core hybrid target. */
export type ProfileId = CoreProfileId | "dynamic-hybrid" | "computer-use";
export const CORE_PROFILE_IDS: readonly CoreProfileId[] = ["economy", "balanced", "ultra"];
/** Existing four virtual models are preserved in order; Computer Use is added as a limited fifth profile. */
export const PROFILE_IDS: readonly ProfileId[] = ["economy", "balanced", "ultra", "dynamic-hybrid", "computer-use"];
export const DEFAULT_PROFILE: ProfileId = "dynamic-hybrid";

export type DataClassification = "public" | "synthetic" | "private" | "sensitive";
const CLASSIFICATION_RANK: Record<DataClassification, number> = { public: 0, synthetic: 1, private: 2, sensitive: 3 };

export interface ProfileObjectiveWeights {
  quality: number;
  cost: number;
  latency: number;
  verification: number;
  exploration: number;
}

export interface ProfileVerificationPolicy {
  freshIndependentRequired: true;
  /** Independent checks are always >= 1 and can never be zero/disabled by any profile or override. */
  minIndependentChecks: number;
  adversarialReviewForHighRisk: boolean;
  structuredOutputValidated: boolean;
  /** Constant literal guard so the contract stays explicit and testable. */
  bypassAllowed: false;
}

export interface ProfileResourcePolicy {
  maxConcurrency: number;
  maxParallelCalls: number;
  maxDepth: number;
  maxAgents: number;
  speculativeBranches: number;
}

export interface ProfileContract {
  id: ProfileId;
  virtualModelId: `model-router/${ProfileId}`;
  label: string;
  description: string;
  recommended: boolean;
  default: boolean;
  hybrid: boolean;
  objective: ProfileObjectiveWeights;
  reasoning: {
    effort: "low" | "medium" | "high" | "max" | "adaptive";
    deterministicFirst: boolean;
    adaptiveScheduling: boolean;
    criticalPathPriority: boolean;
    allowCollective: boolean;
    preferModelDiversity: number;
  };
  cost: {
    freeFirst: boolean;
    freeOnlyByDefault: boolean;
    paidCapable: boolean;
    guardedPaidEscalation: boolean;
  };
  verification: ProfileVerificationPolicy;
  resourcePolicy: ProfileResourcePolicy;
  legacyAliases: string[];
  featureFold: string[];
  /** Limited profile flag: stricter capability gate, fail closed when nothing qualifies. */
  limited?: boolean;
  /** Capability requirements enforced by the profile (e.g. Computer Use requires vision+tools). */
  requiresCapabilities?: { vision?: boolean; tools?: boolean; computerUse?: boolean; screenshotGrounding?: boolean };
}

const VERIFY_NEVER_BYPASS: ProfileVerificationPolicy = {
  freshIndependentRequired: true,
  minIndependentChecks: 1,
  adversarialReviewForHighRisk: false,
  structuredOutputValidated: true,
  bypassAllowed: false,
};

export const PROFILE_CONTRACTS: Record<ProfileId, ProfileContract> = {
  economy: {
    id: "economy",
    virtualModelId: "model-router/economy",
    label: "Economy",
    description: "Cost-minimizing: free-first, deterministic/procedure/cache before inference, minimal calls and concurrency, verification still mandatory.",
    recommended: false,
    default: false,
    hybrid: false,
    objective: { quality: 0.5, cost: 0.36, latency: 0.09, verification: 0.05, exploration: 0.0 },
    reasoning: { effort: "low", deterministicFirst: true, adaptiveScheduling: false, criticalPathPriority: false, allowCollective: false, preferModelDiversity: 0 },
    cost: { freeFirst: true, freeOnlyByDefault: true, paidCapable: true, guardedPaidEscalation: false },
    verification: { ...VERIFY_NEVER_BYPASS, minIndependentChecks: 1 },
    resourcePolicy: { maxConcurrency: 2, maxParallelCalls: 1, maxDepth: 2, maxAgents: 4, speculativeBranches: 0 },
    legacyAliases: ["zero", "zero-paid", "zero_paid", "zeroPaid", "free", "free-only", "free_only"],
    featureFold: ["zero -> free-only + deterministic-first"],
  },
  balanced: {
    id: "balanced",
    virtualModelId: "model-router/balanced",
    label: "Balanced",
    description: "Expected cost-to-verified-success with adaptive scheduling, free-first guarded escalation only when explicitly authorized, fresh verification.",
    recommended: false,
    default: false,
    hybrid: false,
    objective: { quality: 0.66, cost: 0.16, latency: 0.1, verification: 0.08, exploration: 0.0 },
    reasoning: { effort: "medium", deterministicFirst: true, adaptiveScheduling: true, criticalPathPriority: false, allowCollective: true, preferModelDiversity: 1 },
    cost: { freeFirst: true, freeOnlyByDefault: false, paidCapable: true, guardedPaidEscalation: true },
    verification: { ...VERIFY_NEVER_BYPASS, minIndependentChecks: 1, adversarialReviewForHighRisk: false },
    resourcePolicy: { maxConcurrency: 4, maxParallelCalls: 2, maxDepth: 3, maxAgents: 12, speculativeBranches: 1 },
    legacyAliases: ["performance", "adaptive", "standard"],
    featureFold: ["performance -> adaptive scheduling"],
  },
  ultra: {
    id: "ultra",
    virtualModelId: "model-router/ultra",
    label: "Ultra",
    description: "Quality-first: deeper reasoning, collective/recursive topology when useful, adversarial verification for high risk, bounded resources and mandatory independent verification.",
    recommended: false,
    default: false,
    hybrid: false,
    objective: { quality: 0.78, cost: 0.04, latency: 0.06, verification: 0.12, exploration: 0.0 },
    reasoning: { effort: "high", deterministicFirst: true, adaptiveScheduling: true, criticalPathPriority: false, allowCollective: true, preferModelDiversity: 3 },
    cost: { freeFirst: false, freeOnlyByDefault: false, paidCapable: true, guardedPaidEscalation: true },
    verification: { ...VERIFY_NEVER_BYPASS, minIndependentChecks: 2, adversarialReviewForHighRisk: true },
    resourcePolicy: { maxConcurrency: 8, maxParallelCalls: 4, maxDepth: 4, maxAgents: 32, speculativeBranches: 2 },
    legacyAliases: ["intelligence", "max", "quality", "max-performance", "max_performance"],
    featureFold: ["intelligence -> ultra"],
  },
  "dynamic-hybrid": {
    id: "dynamic-hybrid",
    virtualModelId: "model-router/dynamic-hybrid",
    label: "Dynamic Hybrid",
    description: "Default/recommended virtual intelligence: analyzes task/subtask/agent/phase signals and selects or combines Economy, Balanced and Ultra while preserving checkpoints and hard constraints.",
    recommended: true,
    default: true,
    hybrid: true,
    objective: { quality: 0.68, cost: 0.14, latency: 0.1, verification: 0.08, exploration: 0.0 },
    reasoning: { effort: "adaptive", deterministicFirst: true, adaptiveScheduling: true, criticalPathPriority: true, allowCollective: true, preferModelDiversity: 2 },
    cost: { freeFirst: true, freeOnlyByDefault: false, paidCapable: true, guardedPaidEscalation: true },
    verification: { ...VERIFY_NEVER_BYPASS, minIndependentChecks: 1, adversarialReviewForHighRisk: true },
    resourcePolicy: { maxConcurrency: 4, maxParallelCalls: 2, maxDepth: 4, maxAgents: 24, speculativeBranches: 1 },
    legacyAliases: ["auto", "dynamic", "dynamic_hybrid", "hybrid"],
    featureFold: ["auto -> dynamic-hybrid"],
  },
  "computer-use": {
    id: "computer-use",
    virtualModelId: "model-router/computer-use",
    label: "Computer Use",
    description: "Limited PC-use profile: screenshot/vision + reliable tool-calling models only (verified computer-use capability); fails closed with Retry-After when no qualified model is eligible and never falls back to a capability-less text model.",
    recommended: false,
    default: false,
    hybrid: false,
    objective: { quality: 0.62, cost: 0.12, latency: 0.18, verification: 0.08, exploration: 0.0 },
    reasoning: { effort: "medium", deterministicFirst: true, adaptiveScheduling: true, criticalPathPriority: true, allowCollective: false, preferModelDiversity: 0 },
    cost: { freeFirst: true, freeOnlyByDefault: false, paidCapable: true, guardedPaidEscalation: true },
    verification: { ...VERIFY_NEVER_BYPASS, minIndependentChecks: 2, adversarialReviewForHighRisk: true },
    resourcePolicy: { maxConcurrency: 1, maxParallelCalls: 1, maxDepth: 2, maxAgents: 4, speculativeBranches: 0 },
    legacyAliases: ["computer_use", "pc-use", "pc_use"],
    featureFold: ["limited profile: vision+screenshot+tools computer-use gate; no capability-less fallback"],
    limited: true,
    requiresCapabilities: { vision: true, tools: true, computerUse: true, screenshotGrounding: true },
  },
};

export class UnknownProfileError extends Error {
  constructor(raw: string) {
    super(`unknown profile or model: ${raw}`);
    this.name = "UnknownProfileError";
  }
}
export class ConstraintViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConstraintViolationError";
  }
}

export interface LegacyPolicyModifiers {
  freeOnly?: boolean;
  deterministicFirst?: boolean;
  adaptiveScheduling?: boolean;
  criticalPathPriority?: boolean;
}

export interface ResolvedProfileName {
  requested: string;
  normalized: string;
  profileId: ProfileId;
  legacyAlias: boolean;
  modifiers: LegacyPolicyModifiers;
}

function stripVirtualPrefix(raw: string): string {
  let s = String(raw ?? "").trim();
  if (s.startsWith("model-router/")) s = s.slice("model-router/".length);
  return s;
}

/**
 * Resolve a virtual model id, bare profile id, or legacy alias. Legacy aliases keep their folded
 * feature policy modifiers (never silently dropped).
 */
export function resolveProfileName(raw: string): ResolvedProfileName {
  const requested = String(raw ?? "");
  const normalized = stripVirtualPrefix(requested).toLowerCase();
  if ((PROFILE_IDS as readonly string[]).includes(normalized)) {
    return { requested, normalized, profileId: normalized as ProfileId, legacyAlias: false, modifiers: {} };
  }
  const legacy: Record<string, { profileId: ProfileId; modifiers: LegacyPolicyModifiers }> = {
    zero: { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    "zero-paid": { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    zero_paid: { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    freepolicy: { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    free_only: { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    "free-only": { profileId: "economy", modifiers: { freeOnly: true, deterministicFirst: true } },
    performance: { profileId: "balanced", modifiers: { adaptiveScheduling: true } },
    fastest: { profileId: "balanced", modifiers: { criticalPathPriority: true } },
    intelligence: { profileId: "ultra", modifiers: {} },
    auto: { profileId: "dynamic-hybrid", modifiers: {} },
    dynamic_hybrid: { profileId: "dynamic-hybrid", modifiers: {} },
    computer_use: { profileId: "computer-use", modifiers: {} },
    "pc-use": { profileId: "computer-use", modifiers: {} },
    pc_use: { profileId: "computer-use", modifiers: {} },
  };
  const hit = legacy[normalized];
  if (!hit) throw new UnknownProfileError(raw);
  return { requested, normalized, profileId: hit.profileId, legacyAlias: true, modifiers: hit.modifiers };
}

export function listVirtualModels(now = Date.now()) {
  return PROFILE_IDS.map((id) => {
    const c = PROFILE_CONTRACTS[id];
    return {
      id: c.virtualModelId,
      object: "model" as const,
      created: Math.floor(now / 1000),
      owned_by: "model-router",
      name: c.label,
      description: c.description,
      recommended: c.recommended,
      default: c.default,
      profile: id,
      context_window: 200000,
      capabilities: {
        streaming: true,
        tools: true,
        structured_outputs: true,
        cancellation: true,
        dynamic_hybrid: c.hybrid,
        limited: c.limited === true,
        vision_required: c.requiresCapabilities?.vision === true,
      },
    };
  });
}

export interface UserHardConstraints {
  freeOnly?: boolean;
  /** Explicit authorization for paid escalation. Without this every profile is zero-paid. */
  paidAuthorized?: boolean;
  /** Finite cap required before any paid capability can be enabled. */
  budgetCapUsd?: number | null;
  deadlineMs?: number | null;
  securityScope?: string | null;
  permissions?: string[] | null;
  dataClassification?: DataClassification | null;
  allowedModels?: string[] | null;
  deniedModels?: string[] | null;
  maxConcurrency?: number | null;
  maxParallelCalls?: number | null;
  maxDepth?: number | null;
  maxAgents?: number | null;
  maxTokens?: number | null;
}

export interface EffectivePolicy {
  requestedProfile: string;
  legacyAliasUsed: boolean;
  profileId: ProfileId;
  coreProfile: CoreProfileId;
  objective: ProfileObjectiveWeights;
  deterministicFirst: boolean;
  adaptiveScheduling: boolean;
  criticalPathPriority: boolean;
  reasoningEffort: "low" | "medium" | "high" | "max";
  allowCollective: boolean;
  preferModelDiversity: number;
  freeOnly: boolean;
  paidAllowed: boolean;
  paidAuthorizationReason: string;
  budgetCapUsd: number | null;
  deadlineMs: number | null;
  maxConcurrency: number;
  maxParallelCalls: number;
  maxDepth: number;
  maxAgents: number;
  maxTokens: number | null;
  speculativeBranches: number;
  securityScope: string;
  permissions: string[];
  dataClassification: DataClassification | null;
  allowedModels: string[] | null;
  deniedModels: string[];
  verification: ProfileVerificationPolicy;
  appliedHardConstraints: string[];
  explanation: string[];
}

function baseCore(profile: ProfileId): CoreProfileId {
  if (profile === "dynamic-hybrid") return "balanced";
  if (profile === "computer-use") return "balanced";
  return profile;
}

function positiveOrNull(v: number | null | undefined, name: string): number | null {
  if (v === null || v === undefined) return null;
  if (!Number.isFinite(v) || v < 0) throw new ConstraintViolationError(`${name} must be a finite non-negative number`);
  return v;
}

/** Materialize the full effective policy for a concrete core profile, with hard constraints dominating. */
export function materializeProfilePolicy(profile: Exclude<ProfileId, "dynamic-hybrid">, constraints: UserHardConstraints = {}, context: { requestedProfile?: string; legacyAlias?: boolean; modifiers?: LegacyPolicyModifiers } = {}): EffectivePolicy {
  const contract = PROFILE_CONTRACTS[profile];
  const applied: string[] = [];
  const explanation: string[] = [];
  const mods = context.modifiers ?? {};
  const rawBudget = positiveOrNull(constraints.budgetCapUsd, "budgetCapUsd");
  const rawDeadline = positiveOrNull(constraints.deadlineMs, "deadlineMs");
  const rawTokens = positiveOrNull(constraints.maxTokens, "maxTokens");
  const freeOnly = constraints.freeOnly === true || contract.cost.freeOnlyByDefault || mods.freeOnly === true;
  if (constraints.freeOnly === true) applied.push("freeOnly=user_hard_constraint");
  if (contract.cost.freeOnlyByDefault) applied.push("freeOnly=profile_default");
  if (mods.freeOnly) applied.push("freeOnly=legacy_zero_policy");

  // Paid calls require explicit authorization AND a finite positive budget cap AND no free-only constraint.
  let paidAllowed = false;
  let paidReason: string;
  if (freeOnly) paidReason = "disabled: free-only constraint/profile";
  else if (constraints.paidAuthorized !== true) paidReason = "disabled: paid not explicitly authorized";
  else if (rawBudget === null || rawBudget <= 0) paidReason = "disabled: finite positive budget cap required for paid authorization";
  else if (!contract.cost.paidCapable) paidReason = "disabled: profile not paid capable";
  else { paidAllowed = true; paidReason = `enabled: explicit authorization + budget cap $${rawBudget}`; }
  if (paidAllowed) applied.push("paidAllowed=explicit_authorization+cap");

  const maxConcurrency = Math.max(1, Math.min(contract.resourcePolicy.maxConcurrency, constraints.maxConcurrency ?? Number.POSITIVE_INFINITY));
  if (constraints.maxConcurrency != null) {
    if (!Number.isFinite(constraints.maxConcurrency) || constraints.maxConcurrency < 1) throw new ConstraintViolationError("maxConcurrency must be >= 1");
    applied.push(`maxConcurrency=min(profile ${contract.resourcePolicy.maxConcurrency}, constraint ${constraints.maxConcurrency})=${maxConcurrency}`);
  }
  const maxParallelCalls = Math.max(1, Math.min(contract.resourcePolicy.maxParallelCalls, constraints.maxParallelCalls ?? Number.POSITIVE_INFINITY));
  const maxDepth = Math.max(0, Math.min(contract.resourcePolicy.maxDepth, constraints.maxDepth ?? Number.POSITIVE_INFINITY));
  const maxAgents = Math.max(1, Math.min(contract.resourcePolicy.maxAgents, constraints.maxAgents ?? Number.POSITIVE_INFINITY));
  if (constraints.maxDepth != null) {
    if (!Number.isFinite(constraints.maxDepth) || constraints.maxDepth < 0) throw new ConstraintViolationError("maxDepth must be >= 0");
    applied.push(`maxDepth=min(profile, ${constraints.maxDepth})=${maxDepth}`);
  }
  if (constraints.maxAgents != null) {
    if (!Number.isFinite(constraints.maxAgents) || constraints.maxAgents < 1) throw new ConstraintViolationError("maxAgents must be >= 1");
    applied.push(`maxAgents=min(profile, ${constraints.maxAgents})=${maxAgents}`);
  }

  const permissions = Array.from(new Set(constraints.permissions ?? ["read", "write", "verify"])).sort();
  const allowedModels = constraints.allowedModels ? Array.from(new Set(constraints.allowedModels)).sort() : null;
  const deniedModels = Array.from(new Set(constraints.deniedModels ?? [])).sort();
  const securityScope = constraints.securityScope ?? "default";
  const deadlineMs = rawDeadline;
  const budgetCapUsd = rawBudget;
  explanation.push(
    `${contract.virtualModelId}: objective Q${contract.objective.quality}/C${contract.objective.cost}/L${contract.objective.latency}/V${contract.objective.verification}`,
    `verification: mandatory fresh independent checks>=${contract.verification.minIndependentChecks} (bypass impossible)`,
    `cost: paidAllowed=${paidAllowed} (${paidReason})`,
  );
  if (context.legacyAlias && context.requestedProfile) explanation.push(`legacy alias '${context.requestedProfile}' migrated -> ${contract.id}`);
  if (mods.adaptiveScheduling) explanation.push("legacy performance feature folded: adaptive scheduling");
  if (mods.criticalPathPriority) explanation.push("legacy fastest feature folded: critical-path/latency priority");

  return {
    requestedProfile: context.requestedProfile ?? contract.id,
    legacyAliasUsed: context.legacyAlias === true,
    profileId: contract.id,
    coreProfile: baseCore(profile),
    objective: { ...contract.objective },
    deterministicFirst: contract.reasoning.deterministicFirst || mods.deterministicFirst === true,
    adaptiveScheduling: contract.reasoning.adaptiveScheduling || mods.adaptiveScheduling === true,
    criticalPathPriority: contract.reasoning.criticalPathPriority || mods.criticalPathPriority === true,
    reasoningEffort: contract.reasoning.effort === "adaptive" ? "high" : contract.reasoning.effort,
    allowCollective: contract.reasoning.allowCollective,
    preferModelDiversity: contract.reasoning.preferModelDiversity,
    freeOnly,
    paidAllowed,
    paidAuthorizationReason: paidReason,
    budgetCapUsd,
    deadlineMs,
    maxConcurrency,
    maxParallelCalls,
    maxDepth,
    maxAgents,
    maxTokens: rawTokens,
    speculativeBranches: paidAllowed ? contract.resourcePolicy.speculativeBranches : 0,
    securityScope,
    permissions,
    dataClassification: constraints.dataClassification ?? null,
    allowedModels,
    deniedModels,
    verification: { ...contract.verification },
    appliedHardConstraints: applied,
    explanation,
  };
}

/** Resolve a policy without hybrid selection; dynamic-hybrid uses balanced base policy until controller selects. */
export function resolveEffectivePolicy(rawProfile: string, constraints: UserHardConstraints = {}): EffectivePolicy {
  const resolved = resolveProfileName(rawProfile);
  if (resolved.profileId === "dynamic-hybrid") {
    const base = materializeProfilePolicy("balanced", constraints, { requestedProfile: resolved.requested, legacyAlias: resolved.legacyAlias, modifiers: { ...resolved.modifiers } });
    return {
      ...base,
      profileId: "dynamic-hybrid",
      requestedProfile: resolved.requested,
      legacyAliasUsed: resolved.legacyAlias,
      objective: { ...PROFILE_CONTRACTS["dynamic-hybrid"].objective },
      deterministicFirst: true,
      adaptiveScheduling: true,
      criticalPathPriority: true,
      reasoningEffort: "high",
      preferModelDiversity: PROFILE_CONTRACTS["dynamic-hybrid"].reasoning.preferModelDiversity,
      explanation: [...base.explanation, "dynamic-hybrid: core profile selected per task/subtask/agent/phase by deterministic controller"],
    };
  }
  return materializeProfilePolicy(resolved.profileId, constraints, { requestedProfile: resolved.requested, legacyAlias: resolved.legacyAlias, modifiers: resolved.modifiers });
}

// ---------------- Hard-constraint inheritance (children can only tighten) ----------------

function clampMinDefined(parent: number | null | undefined, child: number | null | undefined): number | null {
  const vals = [parent, child].filter((v): v is number => v !== null && v !== undefined);
  return vals.length ? Math.min(...vals) : null;
}

/**
 * Derive child constraints from parent + child request. Any attempt to exceed parent permissions,
 * budget, deadline, scope or classification throws ConstraintViolationError; numeric limits that are
 * merely larger are clamped to the parent with explicit adjustment notes.
 */
export function mergeChildConstraints(parent: UserHardConstraints, child: UserHardConstraints = {}): { constraints: UserHardConstraints; adjustments: string[] } {
  const adjustments: string[] = [];
  const out: UserHardConstraints = {};

  out.freeOnly = parent.freeOnly === true || child.freeOnly === true ? true : undefined;
  if (child.freeOnly === true && parent.freeOnly !== true) adjustments.push("child tightened freeOnly=true");
  // A child cannot gain paid authorization the parent never had.
  if (child.paidAuthorized === true && parent.paidAuthorized !== true) {
    throw new ConstraintViolationError("child cannot enable paid authorization not granted to parent");
  }
  out.paidAuthorized = parent.paidAuthorized === true && child.paidAuthorized !== false ? true : undefined;

  const pc = parent.budgetCapUsd ?? null;
  const cc = child.budgetCapUsd ?? null;
  if (pc !== null && cc !== null && cc > pc) adjustments.push(`child budgetCapUsd ${cc} clamped to parent ${pc}`);
  out.budgetCapUsd = clampMinDefined(pc, cc);
  if (out.freeOnly) out.paidAuthorized = undefined;

  const pd = parent.deadlineMs ?? null;
  const cd = child.deadlineMs ?? null;
  if (pd !== null && cd !== null && cd > pd) adjustments.push(`child deadlineMs ${cd} clamped to parent ${pd}`);
  out.deadlineMs = clampMinDefined(pd, cd);

  if (parent.securityScope && child.securityScope && child.securityScope !== parent.securityScope) {
    throw new ConstraintViolationError(`child securityScope '${child.securityScope}' exceeds parent '${parent.securityScope}'`);
  }
  out.securityScope = parent.securityScope ?? child.securityScope ?? null;

  if (parent.dataClassification && child.dataClassification) {
    if (CLASSIFICATION_RANK[child.dataClassification] > CLASSIFICATION_RANK[parent.dataClassification]) {
      throw new ConstraintViolationError(`child dataClassification '${child.dataClassification}' exceeds parent '${parent.dataClassification}'`);
    }
  }
  out.dataClassification = child.dataClassification && parent.dataClassification
    ? (CLASSIFICATION_RANK[child.dataClassification] <= CLASSIFICATION_RANK[parent.dataClassification] ? child.dataClassification : parent.dataClassification)
    : (parent.dataClassification ?? child.dataClassification ?? null);

  if (parent.permissions && child.permissions) {
    const parentSet = new Set(parent.permissions);
    const extra = child.permissions.filter((p) => !parentSet.has(p));
    if (extra.length) throw new ConstraintViolationError(`child permissions exceed parent: ${extra.join(",")}`);
    out.permissions = Array.from(new Set(child.permissions)).sort();
  } else if (parent.permissions) {
    if (child.permissions && child.permissions.some((p) => !parent.permissions!.includes(p))) {
      throw new ConstraintViolationError("child permissions exceed parent");
    }
    out.permissions = [...parent.permissions];
  } else if (child.permissions) {
    out.permissions = [...child.permissions];
  } else {
    out.permissions = null;
  }

  const intersect = (a?: string[] | null, b?: string[] | null, name?: string): string[] | null => {
    if (!a) return b ? [...b] : null;
    if (!b) return [...a];
    const setB = new Set(b);
    const inter = a.filter((x) => setB.has(x));
    if (inter.length < b.length) adjustments.push(`child ${name} narrowed to parent intersection (${inter.length}/${b.length})`);
    return inter;
  };
  out.allowedModels = intersect(parent.allowedModels, child.allowedModels ?? null, "allowedModels");
  if (out.allowedModels && out.allowedModels.length === 0 && (parent.allowedModels || child.allowedModels)) {
    throw new ConstraintViolationError("child allowedModels intersection with parent is empty");
  }
  out.deniedModels = Array.from(new Set([...(parent.deniedModels ?? []), ...(child.deniedModels ?? [])]));

  for (const key of ["maxConcurrency", "maxParallelCalls", "maxDepth", "maxAgents", "maxTokens"] as const) {
    const pv = parent[key] ?? null;
    const cv = child[key] ?? null;
    if (pv !== null && cv !== null && cv > pv) adjustments.push(`child ${key} ${cv} clamped to parent ${pv}`);
    (out as any)[key] = clampMinDefined(pv, cv);
  }
  return { constraints: out, adjustments };
}

// ---------------- Verified-only outcome ledger (train/validation used, holdout isolated) ----------------

export interface ProfileOutcomeRecord {
  profile: CoreProfileId | "computer-use";
  taskId?: string;
  family?: string;
  split: "train" | "validation" | "holdout";
  /** true/false only when an independent verifier produced evidence; null = unverified (ignored for learning). */
  verifiedOutcome: boolean | null;
  evidence?: string;
  listCostUsd?: number | null;
  wallMs?: number | null;
  at?: number;
}

export interface ProfileOutcomeStats {
  sampleCount: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  successRate: number | null;
  avgListCostUsd: number | null;
  avgWallMs: number | null;
  basis: "no_verified_evidence" | "verified_evidence";
}

export class ProfileOutcomeLedger {
  private records: ProfileOutcomeRecord[] = [];
  readonly rejected = { unverified: 0, holdoutExcludedFromStats: 0, missingEvidence: 0 };

  record(rec: ProfileOutcomeRecord): { accepted: boolean; reason: string } {
    if (rec.verifiedOutcome === null || rec.verifiedOutcome === undefined) {
      this.rejected.unverified++;
      return { accepted: false, reason: "unverified outcome ignored: verified-only learning" };
    }
    if (!rec.evidence || !rec.evidence.trim()) {
      this.rejected.missingEvidence++;
      return { accepted: false, reason: "missing verification evidence; ignored" };
    }
    const split = rec.split ?? "train";
    if (split === "holdout") {
      this.records.push({ ...rec, split });
      this.rejected.holdoutExcludedFromStats++;
      return { accepted: true, reason: "holdout record stored; excluded from selection statistics" };
    }
    this.records.push({ ...rec, split });
    return { accepted: true, reason: `${split} verified outcome recorded` };
  }

  stats(profile: CoreProfileId | "computer-use"): ProfileOutcomeStats {
    const rows = this.records.filter((r) => r.profile === profile && (r.split === "train" || r.split === "validation") && r.verifiedOutcome !== null && r.verifiedOutcome !== undefined && (r.evidence ?? "").trim().length > 0);
    if (!rows.length) return { sampleCount: 0, verifiedSuccesses: 0, verifiedFailures: 0, successRate: null, avgListCostUsd: null, avgWallMs: null, basis: "no_verified_evidence" };
    const succ = rows.filter((r) => r.verifiedOutcome === true).length;
    const costs = rows.map((r) => r.listCostUsd).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const walls = rows.map((r) => r.wallMs).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return {
      sampleCount: rows.length,
      verifiedSuccesses: succ,
      verifiedFailures: rows.length - succ,
      successRate: Number((succ / rows.length).toFixed(4)),
      avgListCostUsd: costs.length ? Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)) : null,
      avgWallMs: walls.length ? Math.round(walls.reduce((a, b) => a + b, 0) / walls.length) : null,
      basis: "verified_evidence",
    };
  }

  allStats(): Record<CoreProfileId, ProfileOutcomeStats> {
    return { economy: this.stats("economy"), balanced: this.stats("balanced"), ultra: this.stats("ultra") };
  }

  snapshot() {
    return { totalRecords: this.records.length, trainOrValidation: this.records.filter((r) => r.split !== "holdout").length, holdout: this.records.filter((r) => r.split === "holdout").length, rejected: { ...this.rejected }, records: this.records.map((r) => ({ ...r })) };
  }
}

// ---------------- Dynamic Hybrid controller ----------------

export interface TaskSignalsV17 {
  text?: string;
  estimatedTokens?: number;
  complexity?: 1 | 2 | 3 | 4 | 5;
  risk?: 0 | 1 | 2 | 3 | 4;
  verificationDifficulty?: 1 | 2 | 3 | 4 | 5;
  requiresTools?: boolean;
  requiresCode?: boolean;
  deterministicOp?: boolean;
  latencyCritical?: boolean;
  phase?: "task" | "subtask" | "agent" | "phase";
  family?: string;
  freeCapacity?: number;
}

export interface ProfileScoresV17 {
  economy: number;
  balanced: number;
  ultra: number;
}

export interface HybridDecision {
  requestedProfile: ProfileId;
  virtualModelId: `model-router/${ProfileId}`;
  selectedProfile: Exclude<ProfileId, "dynamic-hybrid">;
  effectiveProfile: ProfileId;
  effectiveVirtualModel: `model-router/${ProfileId}`;
  hybrid: boolean;
  selectedAt: "task" | "subtask" | "agent" | "phase";
  userPinned: boolean;
  scores: ProfileScoresV17;
  reasons: string[];
  constraintsApplied: string[];
  policy: EffectivePolicy;
  evidenceBasis: "heuristic_priors" | "partially_verified_outcomes" | "pinned_by_user";
  outcomeStats: Record<CoreProfileId, ProfileOutcomeStats>;
}

function clamp01(x: number): number { return Math.max(0, Math.min(1, x)); }
function round4(x: number): number { return Number(x.toFixed(4)); }

function heuristicScores(signals: TaskSignalsV17, constraints: UserHardConstraints): { scores: ProfileScoresV17; reasons: string[] } {
  const text = signals.text ?? "";
  const tokens = signals.estimatedTokens ?? Math.max(32, Math.ceil(text.length / 4));
  const complexity = signals.complexity ?? (tokens > 16000 || /\b(architecture|distributed|refactor|prove|formal|concurrency|security|multi[- ]file)\b/i.test(text) ? 4 : tokens > 4000 ? 3 : tokens > 800 ? 2 : 1);
  const risk = signals.risk ?? (/\b(security|payment|auth|credential|memory safety|race|production|delete|destructive)\b/i.test(text) ? 3 : 1);
  const verDiff = signals.verificationDifficulty ?? (signals.requiresCode || /\btest|verify|compile|typecheck/i.test(text) ? 3 : 1);
  const deterministic = signals.deterministicOp === true;
  const tools = signals.requiresTools === true || /\btool|shell|file|grep|edit|patch\b/i.test(text);
  const code = signals.requiresCode === true || /\b(code|implement|fix|bug|python|typescript|c\+\+|javascript|rust|go)\b/i.test(text);
  const tightBudget = constraints.budgetCapUsd !== null && constraints.budgetCapUsd !== undefined && constraints.budgetCapUsd < 1;
  const tightDeadline = (signals.latencyCritical === true) || (constraints.deadlineMs !== null && constraints.deadlineMs !== undefined && constraints.deadlineMs < 15000);

  const reasons: string[] = [];
  let economy = 0.62, balanced = 0.64, ultra = 0.58;
  if (deterministic || tokens <= 600) { economy += 0.22; reasons.push("small/deterministic task favors deterministic-first economy"); }
  if (complexity <= 2 && risk <= 1 && !tools && !code) { economy += 0.12; reasons.push("low complexity/risk favors economy"); }
  if (complexity >= 4) { ultra += 0.14; balanced += 0.05; economy -= 0.1; reasons.push("high complexity raises ultra/balanced score"); }
  if (risk >= 3) { ultra += 0.18; balanced += 0.04; economy -= 0.08; reasons.push("high risk raises verification depth/ultra"); }
  if (verDiff >= 4 || (code && complexity >= 4)) { ultra += 0.12; reasons.push("hard verification/code task raises ultra"); }
  if (tools) { balanced += 0.05; if (complexity >= 3) ultra += 0.04; reasons.push("tool use favors adaptive scheduling"); }
  if (tightBudget) { economy += 0.14; ultra -= 0.14; balanced -= 0.04; reasons.push("tight budget cap penalizes ultra"); }
  if (tightDeadline) { economy += 0.04; balanced += 0.1; ultra -= 0.08; reasons.push("latency pressure favors critical-path balanced/economy"); }
  if (constraints.freeOnly === true) { economy += 0.06; reasons.push("free-only hard constraint favors economy's free-first/deterministic-first policy"); }
  if (complexity >= 3 && complexity <= 4 && risk <= 2 && !tightBudget) { balanced += 0.08; reasons.push("moderate complexity fits balanced"); }
  if (!constraints.freeOnly && constraints.paidAuthorized === true && constraints.budgetCapUsd != null && constraints.budgetCapUsd >= 3 && complexity >= 4) { ultra += 0.06; reasons.push("authorized budget permits ultra escalation"); }
  if (!reasons.length) reasons.push("default moderate task: balanced expected cost-to-verified-success");
  return { scores: { economy: round4(clamp01(economy)), balanced: round4(clamp01(balanced)), ultra: round4(clamp01(ultra)) }, reasons };
}

export class DynamicHybridController {
  readonly ledger: ProfileOutcomeLedger;
  constructor(opts: { ledger?: ProfileOutcomeLedger } = {}) { this.ledger = opts.ledger ?? new ProfileOutcomeLedger(); }

  /**
   * Decide the effective profile/policy. Fixed profiles never get silently switched; dynamic-hybrid
   * selects a core profile and may be called per task, subtask, agent or phase. A user-pinned
   * profile always wins (until explicitly changed by the user).
   */
  decide(input: { requestedProfile?: string; constraints?: UserHardConstraints; signals?: TaskSignalsV17; userPinnedProfile?: Exclude<ProfileId, "dynamic-hybrid"> | null }): HybridDecision {
    const requestedRaw = input.requestedProfile ?? DEFAULT_PROFILE;
    const resolved = resolveProfileName(requestedRaw);
    const constraints = input.constraints ?? {};
    const signals = input.signals ?? {};
    const stats = this.ledger.allStats();
    const pinned = input.userPinnedProfile ?? null;

    if (pinned) {
      const policy = materializeProfilePolicy(pinned, constraints, { requestedProfile: resolved.requested, legacyAlias: resolved.legacyAlias, modifiers: resolved.modifiers });
      const heuristic = heuristicScores(signals, constraints).scores;
      return {
        requestedProfile: resolved.profileId, virtualModelId: `model-router/${resolved.profileId}`, selectedProfile: pinned,
        effectiveProfile: pinned, effectiveVirtualModel: `model-router/${pinned}`, hybrid: false, selectedAt: signals.phase ?? "task",
        userPinned: true, scores: heuristic, reasons: [`profile pinned by user override: ${pinned}`], constraintsApplied: policy.appliedHardConstraints,
        policy, evidenceBasis: "pinned_by_user", outcomeStats: stats,
      };
    }

    if (resolved.profileId !== "dynamic-hybrid") {
      const policy = materializeProfilePolicy(resolved.profileId, constraints, { requestedProfile: resolved.requested, legacyAlias: resolved.legacyAlias, modifiers: resolved.modifiers });
      const heuristic = heuristicScores(signals, constraints).scores;
      const reasons = [`fixed profile '${resolved.profileId}' selected; ${resolved.legacyAlias ? "migrated from legacy alias " + resolved.requested : "no hybrid switching"}`];
      return {
        requestedProfile: resolved.profileId, virtualModelId: `model-router/${resolved.profileId}`, selectedProfile: resolved.profileId,
        effectiveProfile: resolved.profileId, effectiveVirtualModel: `model-router/${resolved.profileId}`, hybrid: false, selectedAt: signals.phase ?? "task",
        userPinned: false, scores: heuristic, reasons, constraintsApplied: policy.appliedHardConstraints, policy,
        evidenceBasis: "heuristic_priors", outcomeStats: stats,
      };
    }

    const { scores, reasons } = heuristicScores(signals, constraints);
    let anyStatsUsed = false;
    for (const p of CORE_PROFILE_IDS) {
      const s = stats[p];
      if (s.sampleCount >= 3 && s.successRate !== null) {
        let adj = (s.successRate - 0.5) * 0.16;
        if (s.avgListCostUsd !== null && s.avgListCostUsd > 0 && constraints.freeOnly !== true) adj -= Math.min(0.08, s.avgListCostUsd / 100);
        scores[p] = round4(clamp01(scores[p] + adj));
        anyStatsUsed = true;
        reasons.push(`${p}: verified outcomes n=${s.sampleCount}, success=${(s.successRate * 100).toFixed(1)}% applied (verified-only)`);
      }
    }
    // Hard constraints dominate selection: free-only never selects a profile whose policy needs paid-capable priority,
    // though all core profiles can operate free; free-only simply favors economy while still allowing verified quality choice.
    const eligible: CoreProfileId[] = ["economy", "balanced", "ultra"];
    let selected: CoreProfileId = eligible.reduce((best, p) => (scores[p] > scores[best] ? p : best), "economy");
    // Deterministic tie-break: economy < balanced < ultra (cheapest first) on exact ties.
    if (scores[selected] === scores.economy && selected !== "economy") selected = "economy";
    const policy = materializeProfilePolicy(selected, constraints, { requestedProfile: resolved.requested });
    if (constraints.freeOnly) reasons.push("hard constraint freeOnly=true applied after selection; paid disabled");
    if (policy.paidAllowed === false && selected === "ultra" && constraints.paidAuthorized === true) reasons.push("authorized cap too low/absent for paid; ultra runs free-eligible only");
    reasons.push(`selected ${selected} (${scores.economy}/${scores.balanced}/${scores.ultra}) at ${signals.phase ?? "task"} level`);

    return {
      requestedProfile: "dynamic-hybrid", virtualModelId: "model-router/dynamic-hybrid", selectedProfile: selected,
      effectiveProfile: selected, effectiveVirtualModel: `model-router/${selected}`, hybrid: true, selectedAt: signals.phase ?? "task",
      userPinned: false, scores, reasons: [...new Set(reasons)], constraintsApplied: policy.appliedHardConstraints, policy,
      evidenceBasis: anyStatsUsed ? "partially_verified_outcomes" : "heuristic_priors", outcomeStats: stats,
    };
  }
}

// ---------------- Profile transition + verification gate ----------------

export interface ProfileTransitionRecord {
  at: number;
  scope: "task" | "subtask" | "agent" | "phase" | "user_override";
  fromProfile: ProfileId;
  toProfile: ProfileId;
  reason: string;
  checkpointId: string | null;
  artifactHashesPreserved: string[];
  userOverride: boolean;
  allowed: boolean;
  rejectionReason?: string;
}

export function planProfileTransition(input: {
  fromProfile: ProfileId;
  toProfile: ProfileId;
  scope: ProfileTransitionRecord["scope"];
  reason: string;
  checkpointId?: string | null;
  artifactHashesPreserved?: string[];
  userOverride?: boolean;
  at?: number;
}): ProfileTransitionRecord {
  const hashes = input.artifactHashesPreserved ?? [];
  const base = {
    at: input.at ?? Date.now(), scope: input.scope, fromProfile: input.fromProfile, toProfile: input.toProfile,
    reason: input.reason, checkpointId: input.checkpointId ?? null, artifactHashesPreserved: [...hashes], userOverride: input.userOverride === true,
  };
  if (input.fromProfile === input.toProfile) return { ...base, allowed: true };
  // Every profile switch must pass a safe boundary: preserved checkpoint (or user override with preserved artifact hashes).
  if (input.checkpointId || (input.userOverride && hashes.length > 0)) return { ...base, allowed: true };
  return { ...base, allowed: false, rejectionReason: "profile transition requires preserved checkpoint boundary (or explicit user override with preserved artifact hashes)" };
}

export interface VerificationGateInput {
  profile: ProfileId | string;
  verified: boolean;
  independent: boolean;
  evidence: string;
  remoteVerifierFresh?: boolean;
}

export function evaluateVerificationGate(input: VerificationGateInput): { passed: boolean; reason: string } {
  let profile: ProfileId;
  try { profile = resolveProfileName(input.profile).profileId; } catch { return { passed: false, reason: "unknown profile; verification gate fails closed" }; }
  const minChecks = PROFILE_CONTRACTS[profile].verification.minIndependentChecks;
  if (input.verified !== true) return { passed: false, reason: "verification gate: verified flag is not true" };
  if (input.independent !== true) return { passed: false, reason: "verification gate: independent verifier required" };
  if (!input.evidence || !input.evidence.trim()) return { passed: false, reason: "verification gate: evidence required" };
  if (minChecks > 1 && input.remoteVerifierFresh !== true) return { passed: false, reason: `verification gate: ${profile} requires ${minChecks} fresh independent checks (fresh evidence not provided)` };
  return { passed: true, reason: `verification gate passed (${profile}, independent checks>=${minChecks}, evidence present)` };
}

export class VerificationGateError extends Error {
  constructor(reason: string) { super(reason); this.name = "VerificationGateError"; }
}

export function assertVerificationGate(input: VerificationGateInput): void {
  const r = evaluateVerificationGate(input);
  if (!r.passed) throw new VerificationGateError(r.reason);
}

export function profileCatalogSummary() {
  return PROFILE_IDS.map((id) => {
    const c = PROFILE_CONTRACTS[id];
    return {
      id, virtualModelId: c.virtualModelId, label: c.label, description: c.description, recommended: c.recommended, default: c.default,
      objective: c.objective, reasoning: c.reasoning, cost: c.cost, verification: c.verification, resourcePolicy: c.resourcePolicy,
      legacyAliases: c.legacyAliases.map((a) => ({ alias: a, legacy: true })), featureFold: c.featureFold,
    };
  });
}
