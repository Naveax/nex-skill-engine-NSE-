import { FeatureFlagRegistry, V9_FLAGS, type FeatureFlagDefinition } from "../featureFlags.ts";
import { V10_FLAGS } from "../v10/flags.ts";

/** V11 flags: all default OFF; production activation requires explicit approval after all gates pass. */
export const V11_FLAGS: FeatureFlagDefinition[] = [
  { name: "v11PersistentWorkerPool", description: "Task-bound persistent worker pool with same-task continuation reuse and verified-reset guard", defaultMode: "off", owner: "v11" },
  { name: "v11AdaptivePrewarming", description: "Prewarm cold sessions only when create latency is significant vs admission and headroom permitted", defaultMode: "off", owner: "v11" },
  { name: "v11AsyncAdmissionPipeline", description: "Separate async session admission from inference execution with bounded backpressure", defaultMode: "off", owner: "v11" },
  { name: "v11StragglerMitigation", description: "Expected-cost straggler hedge/reassign with cancel-on-first-verified", defaultMode: "off", owner: "v11" },
  { name: "v11NonBlockingMaster", description: "Event-driven master waiting with independent work, cross-org help and durable checkpoints", defaultMode: "off", owner: "v11" },
  { name: "v11HierarchicalWorkStealing", description: "Capability/dependency/workspace-safe hierarchical work stealing", defaultMode: "off", owner: "v11" },
  { name: "v11AdaptiveTopology", description: "Topology selection per task among flat/tree/federated/DAG/mesh/pair/competitive/deterministic/hybrid", defaultMode: "off", owner: "v11" },
  { name: "v11CalibratedSpecialization", description: "Holdout-calibrated free-model specialization with posterior uncertainty", defaultMode: "off", owner: "v11" },
  { name: "v11IncrementalVerification", description: "Dependency-aware incremental test selection + parallel read-only tool cache with mandatory full gate", defaultMode: "off", owner: "v11" },
  { name: "v11RuntimeZeroWaste", description: "Wire zero-waste/engine decisions into live execution (not wired by default)", defaultMode: "off", owner: "v11" },
];
export function createDefaultV11FlagRegistry(now?: () => number): FeatureFlagRegistry {
  return new FeatureFlagRegistry([...V9_FLAGS, ...V10_FLAGS, ...V11_FLAGS], now);
}
