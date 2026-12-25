import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";
import { V10_FLAGS } from "../v10/flags.ts";
import { V11_FLAGS } from "../v11/flags.ts";
import { V12_FLAGS } from "../v12/flags.ts";

/**
 * V13 flags: all default OFF. V13 composes existing V10/V11/V12 engines behind one typed
 * Intelligence Kernel; none of these flags are enabled in production. Activation requires
 * explicit user approval after the V13 acceptance gates pass (currently fail-closed).
 */
export const V13_FLAGS: FeatureFlagDefinition[] = [
  { name: "v13IntelligenceKernel", description: "Single typed ExecutionKernel composing existing V10-V12 scheduler/router/actor/graph/verification mechanisms", defaultMode: "off", owner: "v13" },
  { name: "v13TypedExecutionContract", description: "Validated ExecutionRequest contract with budget/lineage/permission/verification fields", defaultMode: "off", owner: "v13" },
  { name: "v13IntelligenceCompiler", description: "Real invocation of the existing V10 IntelligenceCompiler inside the kernel", defaultMode: "off", owner: "v13" },
  { name: "v13ComputationElimination", description: "12-stage computation elimination pipeline with security/freshness/verification checks", defaultMode: "off", owner: "v13" },
  { name: "v13VerifiedComputationGraph", description: "Verified computation graph with revision/contract/security binding and targeted invalidation", defaultMode: "off", owner: "v13" },
  { name: "v13IncrementalIntelligence", description: "Incremental intelligence updates: re-run only invalidated graph/world/cache entries", defaultMode: "off", owner: "v13" },
  { name: "v13VerifiedWorldModel", description: "Verified facts with provenance; predictions never asserted as verified", defaultMode: "off", owner: "v13" },
  { name: "v13QueryDrivenContext", description: "Typed query-driven context retrieval without hiding required facts", defaultMode: "off", owner: "v13" },
  { name: "v13AdaptiveReasoningCompiler", description: "Reasoning-class compilation mapping tasks to deterministic/retrieval/collective/expert paths", defaultMode: "off", owner: "v13" },
  { name: "v13FreeCollectiveOrganization", description: "Free master-worker-verifier organization inside the kernel", defaultMode: "off", owner: "v13" },
  { name: "v13ProofCarryingArtifacts", description: "Artifacts bound to hash, contract, verification evidence and invalidation conditions", defaultMode: "off", owner: "v13" },
  { name: "v13VerificationKernel", description: "Ordered deterministic-first verification; model consensus cannot override deterministic failure", defaultMode: "off", owner: "v13" },
  { name: "v13CounterexampleRepair", description: "Bounded minimal free repair from failing checks with budget/deadline limits", defaultMode: "off", owner: "v13" },
  { name: "v13DecompositionComposition", description: "Semantic decomposition of independent subproblems + verified composition with integration checks", defaultMode: "off", owner: "v13" },
  { name: "v13VerifiedSolutionLibrary", description: "Reuse verified solutions/components only after fresh context re-verification", defaultMode: "off", owner: "v13" },
  { name: "v13NegativeKnowledge", description: "Failure-condition retry prevention with explicit reconsideration conditions", defaultMode: "off", owner: "v13" },
  { name: "v13ComputationalEconomics", description: "Cost-to-verified/time-to-verified estimates including admission/verification/repair", defaultMode: "off", owner: "v13" },
  { name: "v13ExpertMarketAndVerification", description: "Conditional expert profiles, free task allocation, error correlation and dynamic verification depth", defaultMode: "off", owner: "v13" },
  { name: "v13ExecutionProfiles", description: "zero-paid, minimal-paid and max-performance profile selection (paid remains guarded and unmeasured)", defaultMode: "off", owner: "v13" },
  { name: "v13CriticalPathSpeculation", description: "Critical-path priority, deterministic predictive preparation and gated speculative hedging", defaultMode: "off", owner: "v13" },
  { name: "v13ProviderDominanceLab", description: "Lab-only provider dominance/paid distillation research hooks (no production calls)", defaultMode: "off", owner: "v13" },
  { name: "v13ProductionRollout", description: "Enable V13 mechanisms in production runtime (BLOCKED until explicit approval and gates pass)", defaultMode: "off", owner: "v13" },
];

export function createDefaultV13FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS, ...V11_FLAGS, ...V12_FLAGS, ...V13_FLAGS], now);
}
