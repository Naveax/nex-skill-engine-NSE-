import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";
import { V10_FLAGS } from "../v10/flags.ts";
import { V11_FLAGS } from "../v11/flags.ts";

/** V12 flags: all default OFF; production activation requires explicit approval after all gates pass. */
export const V12_FLAGS: FeatureFlagDefinition[] = [
  { name: "v12VirtualAgentRuntime", description: "Logical agents separate from physical model sessions", defaultMode: "off", owner: "v12" },
  { name: "v12LazyMaterialization", description: "Create physical session only when real inference is required", defaultMode: "off", owner: "v12" },
  { name: "v12TaskAffinity", description: "Reuse sessions only within matching task lineage/repo/permission/model/context/classification", defaultMode: "off", owner: "v12" },
  { name: "v12SharedImmutableContext", description: "Content-addressed shared immutable context + copy-on-write overlays", defaultMode: "off", owner: "v12" },
  { name: "v12SingleFlightAdmission", description: "Coalesce identical safe preparation work", defaultMode: "off", owner: "v12" },
  { name: "v12IncrementalInitialization", description: "Reuse unchanged tool/skill/config/policy initialization with invalidation", defaultMode: "off", owner: "v12" },
  { name: "v12LazyToolsMcp", description: "Lazy tool/MCP initialization with permission correctness", defaultMode: "off", owner: "v12" },
  { name: "v12MicroTaskFusion", description: "Fuse same-context/same-permission microtasks with separate verification", defaultMode: "off", owner: "v12" },
  { name: "v12ActorRuntime", description: "Event-driven actor runtime with durable state, mailbox, continuation, cancellation", defaultMode: "off", owner: "v12" },
  { name: "v12DeterministicMaster", description: "Deterministic master runtime for mechanical orchestration operations", defaultMode: "off", owner: "v12" },
  { name: "v12AdaptiveMemoryGovernor", description: "Memory-pressure-aware admission/concurrency/retirement governance", defaultMode: "off", owner: "v12" },
  { name: "v12IncrementalRepoIntel", description: "Incremental symbol/dependency graph updates without full rescans", defaultMode: "off", owner: "v12" },
  { name: "v12RuntimeZeroWaste", description: "Verified-cache/deterministic virtual-agent runtime activation in isolated lab runner", defaultMode: "off", owner: "v12" },
];
export function createDefaultV12FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS, ...V11_FLAGS, ...V12_FLAGS], now);
}
