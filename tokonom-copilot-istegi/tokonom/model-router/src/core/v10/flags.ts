import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";

/** V10 feature flags: all default OFF; production behavior unchanged unless explicitly enabled in an isolated lab. */
export const V10_FLAGS: FeatureFlagDefinition[] = [
  { name: "v10ZeroWaste", description: "V10 deterministic-first zero-waste engine, verified/semantic cache, negative knowledge", defaultMode: "off", owner: "v10" },
  { name: "v10VerifiedMemoryReuse", description: "Reuse only verifier-backed solution/verification memory", defaultMode: "off", owner: "v10" },
  { name: "v10CollectiveReasoning", description: "Collective hypotheses, counterexample-first checks, blind review, consensus", defaultMode: "off", owner: "v10" },
  { name: "v10AdaptiveVerification", description: "Adaptive verification depth, active verifier selection, saturation, memory", defaultMode: "off", owner: "v10" },
  { name: "v10ContextEconomics", description: "Symbol-level lazy context, deltas, budgets, tool batching, cache-aware routing", defaultMode: "off", owner: "v10" },
  { name: "v10FreePortfolioPolicy", description: "Free-model discovery/specialization/cascade/guidance with paid-call prevention guard", defaultMode: "off", owner: "v10" },
  { name: "v10WorldModelCompiler", description: "Provenance-tracked world model and intelligence compiler IR", defaultMode: "off", owner: "v10" },
  { name: "v10NeuroSymbolic", description: "CSP solver and CEGIS counterexample-guided synthesis layer", defaultMode: "off", owner: "v10" },
  { name: "v10SelfImprovingResearch", description: "Experiment registry, ablations, regression rejection, shadow tournaments, evolution", defaultMode: "off", owner: "v10" },
  { name: "v10EventDrivenSociety", description: "Zero-busy-wait event orchestration, work stealing, hibernation, master society, immune system", defaultMode: "off", owner: "v10" },
  { name: "v10TransactionalSafety", description: "Transactional workspaces, capability attenuation, prompt-injection defense, resource governor", defaultMode: "off", owner: "v10" },
  { name: "v10TelemetryOptimizer", description: "Cost attribution, waste report, optimization priorities, Pareto dashboard, release gate", defaultMode: "off", owner: "v10" },
];

export function createDefaultV10FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS], now);
}
