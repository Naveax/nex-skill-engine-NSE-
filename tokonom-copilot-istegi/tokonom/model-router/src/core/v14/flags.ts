import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";
import { V10_FLAGS } from "../v10/flags.ts";
import { V11_FLAGS } from "../v11/flags.ts";
import { V12_FLAGS } from "../v12/flags.ts";
import { V13_FLAGS } from "../v13/flags.ts";

/** V14 flags: all default OFF. V14 compiles verified experience into reusable procedures/skills/macros on top of the V13 kernel. */
export const V14_FLAGS: FeatureFlagDefinition[] = [
  { name: "v14ProceduralMemory", description: "Verified procedure registry with preconditions, contracts, provenance, versioning, security scope", defaultMode: "off", owner: "v14" },
  { name: "v14ExperienceReplay", description: "Verified-experience retrieval with holdout leakage guard and separate failure retrieval", defaultMode: "off", owner: "v14" },
  { name: "v14SkillSynthesis", description: "Repeated verified operations -> skill candidates with tests/negative tests/security/license/benchmark/rollback gates", defaultMode: "off", owner: "v14" },
  { name: "v14ProgramSynthesis", description: "Verified deterministic DSL program synthesis for verifiable problem families", defaultMode: "off", owner: "v14" },
  { name: "v14ProcedureGeneralization", description: "Procedure verification on independent in/out-of-distribution/boundary/adversarial cases", defaultMode: "off", owner: "v14" },
  { name: "v14DifferentialExecution", description: "Targeted differential recomputation for source/dependency/contract/test/environment/security changes", defaultMode: "off", owner: "v14" },
  { name: "v14MacroOperations", description: "Verified multi-step macro operations with capabilities, transaction/cancel/audit", defaultMode: "off", owner: "v14" },
  { name: "v14CounterexampleMemory", description: "Minimal counterexample memory with corrective procedure and pre-execution tests", defaultMode: "off", owner: "v14" },
  { name: "v14CollectiveKnowledgeGraph", description: "Verified collective knowledge graph with query-driven retrieval and targeted invalidation", defaultMode: "off", owner: "v14" },
  { name: "v14MetacognitiveRouting", description: "Failure-probability routing signals and adaptive computation budget", defaultMode: "off", owner: "v14" },
  { name: "v14FastSlowPath", description: "Fast path (procedure/cache/deterministic) with safe slow-path escalation inside V13 kernel", defaultMode: "off", owner: "v14" },
  { name: "v14OrchestrationLearning", description: "Orchestration-level learning from verified outcomes (no model weight training) + shadow policy tournament", defaultMode: "off", owner: "v14" },
  { name: "v14ProductionRollout", description: "Enable V14 experience mechanisms in production (BLOCKED until explicit approval and gates pass)", defaultMode: "off", owner: "v14" },
];

export function createDefaultV14FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS, ...V11_FLAGS, ...V12_FLAGS, ...V13_FLAGS, ...V14_FLAGS], now);
}
