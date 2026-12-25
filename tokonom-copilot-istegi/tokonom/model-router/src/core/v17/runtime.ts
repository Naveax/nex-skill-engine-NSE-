/**
 * V17 native intelligence runtime: composes the existing V15 cognitive runtime (which composes V14
 * fast/slow path + V13 execution kernel) with the four-profile policy contracts and the Dynamic
 * Hybrid controller. No duplicate kernel/router/scheduler/cache/ledger/verifier.
 *
 * Profiles only change objective weights, reasoning/verification depth, escalation and resource
 * policy; every profile passes the same mandatory verification gate. Learning records only
 * independently verified outcomes and never uses holdout records for selection.
 */
import type { ExecutionRequest, KernelBackend } from "../v13/kernel.ts";
import type { V15CognitiveRuntime, V15ExecutionResult, V15ExecuteOptions } from "../v15/cognition.ts";
import {
  DEFAULT_PROFILE, DynamicHybridController, ConstraintViolationError, VerificationGateError,
  evaluateVerificationGate, mergeChildConstraints, materializeProfilePolicy, resolveProfileName,
  type CoreProfileId, type EffectivePolicy, type HybridDecision, type ProfileId, type TaskSignalsV17,
  type UserHardConstraints,
} from "./profiles.ts";
import { OrganizationControlError, VerificationFailureError, type OrganizationAgentRecord, type OrganizationManager, type OrganizationTaskRecord } from "./organization.ts";

export interface V17OrganizationContext {
  manager?: OrganizationManager;
  orgId?: string;
  parentAgentId?: string;
  rootSessionId?: string | null;
  title?: string;
  workspace?: string | null;
  taskTitle?: string;
  actualModel?: string | null;
  simulated?: boolean;
  createOrganization?: boolean;
  createAgent?: boolean;
  taskId?: string;
}

export interface V17ExecuteOptions extends V15ExecuteOptions {
  profile?: string;
  constraints?: UserHardConstraints;
  userPinnedProfile?: Exclude<ProfileId, "dynamic-hybrid"> | null;
  taskSignals?: Partial<TaskSignalsV17>;
  organization?: V17OrganizationContext;
  split?: "train" | "validation" | "holdout";
  /** Disable profile outcome recording for pure dry runs (default records verified outcomes). */
  recordOutcome?: boolean;
}

export interface V17RuntimeOptions {
  v15: V15CognitiveRuntime;
  controller?: DynamicHybridController;
  constraints?: UserHardConstraints;
  defaultProfile?: string;
  now?: () => number;
}

export interface V17DecisionSummary {
  requestedProfile: string;
  virtualModel: string;
  effectiveProfile: ProfileId;
  selectedProfile: CoreProfileId | "computer-use";
  hybrid: boolean;
  selectedAt: string;
  userPinned: boolean;
  reasons: string[];
  scores: { economy: number; balanced: number; ultra: number };
  evidenceBasis: string;
  legacyAliasUsed: boolean;
  constraintsApplied: string[];
}

export interface V17RuntimeResult extends V15ExecutionResult {
  v17: {
    decision: V17DecisionSummary;
    policy: Omit<EffectivePolicy, "objective"> & { objective: EffectivePolicy["objective"] };
    effectiveRequest: { escalationPolicy: ExecutionRequest["escalationPolicy"]; maxCostUsd: number; maxTokens: number; maxWallMs: number; deadlineMs: number; permissionScope: string };
    verificationGate: { passed: boolean; requiredChecks: number; baseVerified: boolean; extraCheck: { ran: boolean; ok: boolean; evidence: string | null }; reason: string };
    accepted: boolean;
    profileOutcome: { recorded: boolean; reason: string };
    organization?: { orgId: string | null; agentId: string | null; taskId: string | null; error?: string };
  };
}

function deriveSignals(req: ExecutionRequest, extra?: Partial<TaskSignalsV17>): TaskSignalsV17 {
  const text = req.objective + " " + JSON.stringify(req.metadata ?? {});
  const md: any = req.metadata ?? {};
  return {
    text,
    estimatedTokens: Math.ceil((req.objective?.length ?? 0) / 4) + Object.keys(req.inputHashes ?? {}).length * 40,
    complexity: typeof md.complexity === "number" ? md.complexity : undefined,
    risk: typeof md.risk === "number" ? md.risk : undefined,
    verificationDifficulty: typeof md.verificationDifficulty === "number" ? md.verificationDifficulty : undefined,
    requiresTools: Array.isArray(req.requiredArtifacts) && req.requiredArtifacts.length > 0,
    requiresCode: /\.(py|ts|tsx|js|cpp|cc|c|h|rs|go|java)$/i.test(JSON.stringify(req.inputHashes ?? {})) || /\.(py|ts|tsx|js|cpp|cc|c|h|rs|go|java)\b/i.test(req.objective),
    deterministicOp: typeof req.deterministicOp === "string" && req.deterministicOp.length > 0,
    phase: "task",
    family: typeof md.family === "string" ? md.family : undefined,
    ...(extra ?? {}),
  };
}

export class V17IntelligenceRuntime {
  readonly v15: V15CognitiveRuntime;
  readonly controller: DynamicHybridController;
  readonly constraints: UserHardConstraints;
  readonly defaultProfile: string;
  readonly metrics = { executed: 0, accepted: 0, rejectedByVerificationGate: 0, extraUltraVerifications: 0, profileOutcomesRecorded: 0, profileOutcomesIgnored: 0, hybridSelections: 0, legacyAliasesMigrated: 0 };

  constructor(opts: V17RuntimeOptions) {
    this.v15 = opts.v15;
    this.controller = opts.controller ?? new DynamicHybridController();
    this.constraints = { ...(opts.constraints ?? {}) };
    this.defaultProfile = opts.defaultProfile ?? DEFAULT_PROFILE;
  }

  private resolveRequested(opts: V17ExecuteOptions, req: ExecutionRequest): string {
    if (opts.profile) return opts.profile;
    const md = req.metadata ?? {};
    if (typeof md.profile === "string" && md.profile) return md.profile;
    if (typeof md.model === "string" && md.model) return md.model;
    return this.defaultProfile;
  }

  private async extraVerification(req: ExecutionRequest, result: V15ExecutionResult, backend: KernelBackend | undefined): Promise<{ ran: boolean; ok: boolean; evidence: string | null }> {
    if (!backend?.verify || !result.artifact) return { ran: false, ok: false, evidence: null };
    try {
      const v = await backend.verify(req, result.artifact, { freshWorkspace: true, kind: "fresh" });
      return { ran: true, ok: v.ok === true, evidence: v.evidence ?? null };
    } catch (e: any) { return { ran: true, ok: false, evidence: `verification error: ${String(e?.message ?? e).slice(0, 200)}` }; }
  }

  async execute(req: ExecutionRequest, opts: V17ExecuteOptions = {}): Promise<V17RuntimeResult> {
    this.metrics.executed++;
    const requestedRaw = this.resolveRequested(opts, req);
    const resolved = resolveProfileName(requestedRaw);
    if (resolved.legacyAlias) this.metrics.legacyAliasesMigrated++;

    // Build effective constraints: runtime-level constraints are tightened (never loosened) by request constraints/request fields.
    const reqConstraints: UserHardConstraints = {
      ...(opts.constraints ?? {}),
      ...(req.escalationPolicy !== "guarded_paid" ? { freeOnly: true } : {}),
      budgetCapUsd: req.resourceBudget.maxCostUsd,
      deadlineMs: req.deadlineMs,
      securityScope: req.permissionScope,
      dataClassification: req.dataClassification,
      ...(Array.isArray((req.metadata as any)?.allowedModels) ? { allowedModels: (req.metadata as any).allowedModels as string[] } : {}),
      ...(Array.isArray((req.metadata as any)?.deniedModels) ? { deniedModels: (req.metadata as any).deniedModels as string[] } : {}),
    };
    // If a caller passes explicit constraints with different scope/perms, mergeChildConstraints enforces monotonicity.
    const base = { ...this.constraints };
    let merged;
    try { merged = mergeChildConstraints(base, reqConstraints); } catch (e) {
      if (e instanceof ConstraintViolationError) throw e;
      throw e;
    }
    const constraints = merged.constraints;
    const signals = deriveSignals(req, opts.taskSignals);
    const decision: HybridDecision = this.controller.decide({ requestedProfile: requestedRaw, constraints, signals, userPinnedProfile: opts.userPinnedProfile ?? null });
    if (decision.hybrid) this.metrics.hybridSelections++;
    const policy = decision.policy;

    // Adapt execution request to policy (same kernel; only escalation/budget/deadline fields change).
    const deadlineMs = Math.max(1, Math.min(req.deadlineMs, policy.deadlineMs ?? Number.POSITIVE_INFINITY));
    const adaptedReq: ExecutionRequest = {
      ...req,
      escalationPolicy: policy.paidAllowed && req.escalationPolicy === "guarded_paid" ? "guarded_paid" : "never_paid",
      deadlineMs,
      resourceBudget: {
        ...req.resourceBudget,
        maxCostUsd: policy.paidAllowed ? Math.min(req.resourceBudget.maxCostUsd ?? Number.POSITIVE_INFINITY, policy.budgetCapUsd ?? Number.POSITIVE_INFINITY) : 0,
        maxTokens: Math.min(req.resourceBudget.maxTokens, policy.maxTokens ?? Number.POSITIVE_INFINITY),
        maxWallMs: Math.min(req.resourceBudget.maxWallMs, deadlineMs),
        ...(req.resourceBudget.maxCalls !== undefined ? { maxCalls: req.resourceBudget.maxCalls } : {}),
      },
      metadata: {
        ...(req.metadata ?? {}),
        v17: { requestedProfile: decision.requestedProfile, effectiveProfile: decision.effectiveProfile, selectedProfile: decision.selectedProfile, hybrid: decision.hybrid, legacyAlias: resolved.legacyAlias, freeOnly: policy.freeOnly, paidAllowed: policy.paidAllowed, objective: policy.objective, verificationMinChecks: policy.verification.minIndependentChecks },
      },
    };

    // Emit legacy folded modifiers for aliases that tighten policy (zero -> freeOnly already folded into V17 policy; adaptedReq forces never_paid).
    const result = await this.v15.execute(adaptedReq, opts as V15ExecuteOptions);

    // Mandatory verification gate: profiles cannot bypass it. Ultra requires a second independent fresh verification via existing backend.
    const requiredChecks = policy.verification.minIndependentChecks;
    const baseVerified = !!(result.success && result.verified && typeof result.evidence === "string" && result.evidence.trim().length > 0);
    let extra = { ran: false, ok: false, evidence: null as string | null };
    if (requiredChecks > 1) {
      if (baseVerified) {
        extra = await this.extraVerification(adaptedReq, result, this.v15.backend);
        if (extra.ran) this.metrics.extraUltraVerifications++;
      }
    }
    const checksSatisfied = requiredChecks <= 1 || (baseVerified && extra.ran && extra.ok);
    const combinedEvidence = [result.evidence, extra.evidence].filter((s): s is string => !!(s && String(s).trim())).join("; ");
    const gate = evaluateVerificationGate({
      profile: decision.effectiveProfile,
      verified: baseVerified && checksSatisfied,
      independent: baseVerified,
      evidence: combinedEvidence,
      remoteVerifierFresh: requiredChecks > 1 ? (extra.ran ? extra.ok : false) : true,
    });
    const accepted = result.success === true && result.verified === true && gate.passed;
    if (!gate.passed) this.metrics.rejectedByVerificationGate++;
    else this.metrics.accepted++;

    // Verified-only learning: record only outcomes with verifier evidence; map non-train/validation splits to holdout (never used for selection).
    let profileOutcome = { recorded: false, reason: "not recorded" };
    if (opts.recordOutcome !== false) {
      const rawSplit = String((opts as any).split ?? opts.learningSplit ?? "train");
      const split: "train" | "validation" | "holdout" = rawSplit === "train" ? "train" : rawSplit === "validation" ? "validation" : "holdout";
      const verifiedOutcome: boolean | null = gate.passed ? (accepted ? true : false) : false;
      const rec = this.controller.ledger.record({
        profile: decision.selectedProfile, taskId: req.taskId, family: signals.family, split,
        verifiedOutcome: combinedEvidence.trim() ? verifiedOutcome : null, evidence: combinedEvidence,
        listCostUsd: typeof result.listCostUsd === "number" ? result.listCostUsd : null, wallMs: result.wallMs, at: Date.now(),
      });
      profileOutcome = { recorded: rec.accepted, reason: rec.reason };
      if (rec.accepted) this.metrics.profileOutcomesRecorded++; else this.metrics.profileOutcomesIgnored++;
    }

    const decisionSummary: V17DecisionSummary = {
      requestedProfile: decision.requestedProfile, virtualModel: decision.virtualModelId, effectiveProfile: decision.effectiveProfile,
      selectedProfile: decision.selectedProfile, hybrid: decision.hybrid, selectedAt: decision.selectedAt, userPinned: decision.userPinned,
      reasons: [...decision.reasons], scores: { ...decision.scores }, evidenceBasis: decision.evidenceBasis, legacyAliasUsed: resolved.legacyAlias,
      constraintsApplied: [...decision.constraintsApplied],
    };

    // Optional organization projection (logical agent records for orchestration; no unnecessary native sessions created here).
    let organization: V17RuntimeResult["v17"]["organization"];
    const o = opts.organization;
    if (o?.manager) {
      const mgr = o.manager;
      try {
        let orgId = o.orgId ?? null; let parentAgentId = o.parentAgentId ?? null;
        if (!orgId && o.createOrganization !== false) {
          const org = await mgr.createOrganization({ title: o.title ?? `task:${req.taskId}`, objective: req.objective, profileRequested: requestedRaw, constraints, workspace: o.workspace ?? null, rootSessionId: o.rootSessionId ?? null, rootTask: req.objective, simulated: o.simulated === true, logicalRoot: true, metadata: { createdBy: "V17IntelligenceRuntime", taskId: req.taskId } });
          orgId = org.id; parentAgentId = org.rootAgentId;
        }
        let agent: OrganizationAgentRecord | null = null; let task: OrganizationTaskRecord | null = null;
        if (orgId && o.createAgent !== false) {
          const served = result.calls.map((c) => c.servedModel || c.model).filter(Boolean);
          const actualRef = o.actualModel ?? served[0] ?? null;
          agent = await mgr.createAgent({
            orgId, parentId: parentAgentId, role: "WORKER", title: o.taskTitle ?? `execute ${req.taskId}`, taskText: req.objective,
            profileRequested: requestedRaw, constraints: opts.constraints ?? {}, actualModel: actualRef, workspace: o.workspace ?? null,
            simulated: o.simulated === true, physical: false, // execution happened through V15 backend; do not create an unused duplicate session
            requiresVerification: true, signals: opts.taskSignals, metadata: { runtimeTaskId: req.taskId, executionPath: result.path },
          });
          task = mgr.createTask({ orgId, id: o.taskId ?? req.taskId, title: o.taskTitle ?? req.taskId, description: req.objective, assignedAgentId: agent.id, checkpointId: null });
          const tokens = result.tokens ? { input: result.tokens.input, output: result.tokens.output, reasoning: result.tokens.reasoning, cacheRead: result.tokens.cacheRead } : null;
          mgr.completeAgent(agent.id, {
            status: accepted ? "completed" : "failed", evidence: result.evidence ?? null,
            tokens, tokensKnown: result.calls.length > 0 && !!tokens, listCostUsd: typeof result.listCostUsd === "number" ? result.listCostUsd : null, costKnown: result.calls.length > 0 && typeof result.listCostUsd === "number",
            toolCalls: 0, files: Object.keys(result.artifact?.files ?? {}), servedModels: served,
            error: accepted ? null : (gate.reason ?? result.error ?? "verification gate not passed"),
          });
          try {
            if (accepted) {
              mgr.completeVerification({ agentId: agent.id, taskId: task.id, verified: true, independent: baseVerified, evidence: combinedEvidence || result.evidence || gate.reason, fresh: requiredChecks > 1 ? extra.ok : undefined, verifierId: "v15-runtime-independent-verifier" });
            } else {
              mgr.completeVerification({ agentId: agent.id, taskId: task.id, verified: false, independent: baseVerified, evidence: combinedEvidence || gate.reason, fresh: requiredChecks > 1 ? extra.ok : undefined, verifierId: "v15-runtime-independent-verifier" });
            }
          } catch (e) { if (!(e instanceof VerificationFailureError)) throw e; }
        }
        organization = { orgId, agentId: agent?.id ?? null, taskId: task?.id ?? req.taskId };
      } catch (e: any) {
        organization = { orgId: o.orgId ?? null, agentId: null, taskId: req.taskId, error: String(e?.message ?? e).slice(0, 300) };
      }
    }

    return {
      ...result,
      v17: {
        decision: decisionSummary, policy, effectiveRequest: { escalationPolicy: adaptedReq.escalationPolicy, maxCostUsd: adaptedReq.resourceBudget.maxCostUsd, maxTokens: adaptedReq.resourceBudget.maxTokens, maxWallMs: adaptedReq.resourceBudget.maxWallMs, deadlineMs, permissionScope: adaptedReq.permissionScope },
        verificationGate: { passed: gate.passed, requiredChecks, baseVerified, extraCheck: extra, reason: gate.reason }, accepted,
        profileOutcome, organization,
      },
    };
  }
}

/** Helper to create a zero-paid V17 runtime policy for lab use. */
export function freeOnlyConstraints(extra: UserHardConstraints = {}): UserHardConstraints {
  return { freeOnly: true, paidAuthorized: false, ...extra };
}

export { materializeProfilePolicy };
