/**
 * TV6-R-1225: Router-side V6 library surface.
 * All methods are deterministic, offline and default-closed; only explicit host bridge calls grant action.
 */
export * from "./routing.ts";
export * from "./quota.ts";
export * from "./economics.ts";
export * from "./context.ts";
export * from "./retrieval.ts";
export * from "./tools.ts";
export * from "./workflow.ts";
export * from "./qa.ts";
export * from "./metrics.ts";
export * from "./experiments.ts";
export * from "./adapters.ts";
export * from "./decision.ts";
export * from "./integration.ts";
export * from "./snapshotStore.ts";
export * from "./routeAdvisor.ts";
export * from "./accounting.ts";
export * from "./localVerification.ts";
export * from "./offlineAnalysis.ts";
export * from "./profileGate.ts";
import * as routingNs from "./routing.ts";
import * as quotaNs from "./quota.ts";
import * as economicsNs from "./economics.ts";
import * as contextNs from "./context.ts";
import * as retrievalNs from "./retrieval.ts";
import * as workflowNs from "./workflow.ts";
import * as qaNs from "./qa.ts";
import * as metricsNs from "./metrics.ts";
import * as experimentsNs from "./experiments.ts";
export {
  routingNs as routing,
  quotaNs as quota,
  economicsNs as economics,
  contextNs as context,
  retrievalNs as retrieval,
  workflowNs as workflow,
  qaNs as qa,
  metricsNs as metrics,
  experimentsNs as experiments,
};
