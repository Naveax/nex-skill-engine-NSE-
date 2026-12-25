import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";
import { V10_FLAGS } from "../v10/flags.ts";
import { V11_FLAGS } from "../v11/flags.ts";
import { V12_FLAGS } from "../v12/flags.ts";
import { V13_FLAGS } from "../v13/flags.ts";
import { V14_FLAGS } from "../v14/flags.ts";

/** V15 flags: all default OFF. Strategy/cognitive architecture composed over V13/V14; no production activation. */
export const V15_FLAGS: FeatureFlagDefinition[] = [
  { name: "v15StrategyMemory", description: "Verified problem-solving strategy registry (structure/preconditions/knowledge/decomposition/reasoning/tools/verification/cost/latency/failure/counterexamples/scope/provenance)", defaultMode: "off", owner: "v15" },
  { name: "v15StrategySelection", description: "Deterministic strategy comparison by expected verified success/cost/time/context/verification/risk/capability/generalization", defaultMode: "off", owner: "v15" },
  { name: "v15RepresentationCompiler", description: "Problem representation compiler with semantic-loss measurement and representation selection", defaultMode: "off", owner: "v15" },
  { name: "v15AnalogicalReasoning", description: "Name-independent structural analogy matching with applicability + fresh verification", defaultMode: "off", owner: "v15" },
  { name: "v15NeuroSymbolicExecution", description: "Deterministic solver execution (DSL/SAT/graph/linear equation) within resource limits before model calls", defaultMode: "off", owner: "v15" },
  { name: "v15ConstraintPropagation", description: "Constraint/invariant domain pruning prioritized by security/memory/concurrency/API contracts with false-elimination measurement", defaultMode: "off", owner: "v15" },
  { name: "v15AdaptiveSearch", description: "Budget-bounded adaptive solution search (best-first/beam/branch-bound/CEGIS) with model/latency/verification cost estimates", defaultMode: "off", owner: "v15" },
  { name: "v15InformationGainRouting", description: "Knowledge-graph-first information-gain question routing with expert selection and duplicate suppression", defaultMode: "off", owner: "v15" },
  { name: "v15CognitiveCheckpointing", description: "Externally observable verified milestone checkpointing/resume without hidden reasoning state", defaultMode: "off", owner: "v15" },
  { name: "v15SkillCompositionDiscovery", description: "Hierarchical verified skill composition + trace-based skill discovery with net-benefit gates", defaultMode: "off", owner: "v15" },
  { name: "v15CognitiveRuntime", description: "V15 adaptive cognitive fast path composing V14/V13 runtime, solvers, strategies, checkpoints, failure classification and topology planning", defaultMode: "off", owner: "v15" },
  { name: "v15ProductionRollout", description: "Enable V15 cognitive architecture in production (BLOCKED until explicit approval and gates pass)", defaultMode: "off", owner: "v15" },
];

export function createDefaultV15FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS, ...V11_FLAGS, ...V12_FLAGS, ...V13_FLAGS, ...V14_FLAGS, ...V15_FLAGS], now);
}
