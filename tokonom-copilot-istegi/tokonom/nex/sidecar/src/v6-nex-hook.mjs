/**
 * V6 NEX hook — adapts the V6 `nexHook` contract to NEX's V5 `decideLocalCall` and trace helpers.
 *
 * Rules preserved:
 * - LOCAL / REUSE / WAIT / SUPERSEDED / RECONCILE / BLOCK / DONE from decideLocalCall are returned
 *   unchanged as non-dispatch decisions.
 * - Transition review (`REQUEST_ROUTER_REVIEW`) is allowed only for DISPATCH + verified not_sent
 *   dispatch state + allowed environment + quota DISPATCH + a safe hop-0 trace with no back edge.
 * - REQUEST_ROUTER_REVIEW is not a payment permission: NEX cannot allocate API budget; spending
 *   authority stays with Router (`spending_authorized:false`, `api_budget_authority:'router'`).
 */
import { decideLocalCall } from './local-decision.mjs';
import { isRouterBackEdgeBlocked, buildNexOutboundTrace } from './cross-system.mjs';

const id = x => typeof x === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(x);
const nat = x => Number.isSafeInteger(x) && x >= 0;
const stop = (action, reason) => Object.freeze({ action, reason });

/** Adapted V6 nexHook(core, facts, trace) signature for work-check / parity compatibility. */
export function nexHook(core, facts, trace) {
  const decideLocalCall = core?.decideLocalCall;
  const isRouterBackEdgeBlocked = core?.isRouterBackEdgeBlocked;
  const buildNexOutboundTrace = core?.buildNexOutboundTrace;
  if (typeof decideLocalCall !== 'function' || typeof isRouterBackEdgeBlocked !== 'function' || typeof buildNexOutboundTrace !== 'function') {
    return stop('BLOCK', 'NEX_VERSION');
  }
  if (!facts?.task || !id(facts.task.task_id) || !nat(facts.task.revision)) return stop('BLOCK', 'INVALID_TASK');
  const local = decideLocalCall(facts);
  if (local?.schema !== 'nex.localDecision.v1' || local.nex_grants_paid_route !== false) return stop('BLOCK', 'NEX_VERSION');
  if (local.decision !== 'DISPATCH') return stop(local.decision, local.reason_code);
  if (facts.task.dispatch_state !== 'not_sent' || facts.environment?.allowed !== true ||
    facts.quota?.decision !== 'DISPATCH' || !trace || trace.hop !== 0 || !id(trace.requestId) || !Array.isArray(trace.visited) ||
    trace.visited.some(x => !id(x)) || trace.visited.includes('system:nex-multichat') ||
    isRouterBackEdgeBlocked(trace)) return stop('BLOCK', 'BACKEDGE');
  const out = buildNexOutboundTrace(trace, { requestId: trace.requestId });
  if (!out.ok || out.trace.hop !== 1) return stop('BLOCK', 'HOPS');
  return { action: 'REQUEST_ROUTER_REVIEW', trace: out.trace };
}

/** Internal NEX binding to the real local decision + trace helpers, without spending authority. */
export function evaluateNexHook(facts, trace) {
  const result = nexHook({ decideLocalCall, isRouterBackEdgeBlocked, buildNexOutboundTrace }, facts, trace);
  return {
    ...result,
    schema: 'nex.v6.hook.v1',
    spending_authorized: false,
    api_budget_authority: 'router',
    nex_grants_paid_route: false,
    nex_allocates_api_budget: false,
  };
}

export const NEX_HOOK_POLICY = Object.freeze({
  review_action: 'REQUEST_ROUTER_REVIEW',
  spending_authorized: false,
  api_budget_authority: 'router',
  transition_requires: ['DISPATCH', 'not_sent', 'environment.allowed', 'quota.DISPATCH', 'hop0_safe_trace_no_backedge'],
});
