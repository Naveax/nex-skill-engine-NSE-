"""Execute an independent synthetic workload through the local request adapter."""

from collections import Counter
import json
import platform

from nse_local import CAPABILITIES, LocalSession


def typed(capability, args):
    return json.dumps({"version": 1, "capability": capability, "args": args}).encode()


def cases():
    for i in range(64):
        yield typed("json.select", {"document": {"records": [{"id": i}]}, "pointer": "/records/0/id"}), \
            "LOCAL_SUCCESS", {"value": i}
        yield typed("csv.sum_int", {"text": f"service,hits\napi,{i}\napi,3\nworker,2\n",
                                   "group_by": "service", "value": "hits"}), \
            "LOCAL_SUCCESS", {"totals": {"api": i + 3, "worker": 2}, "rows": 3}
        filename = f"lib-{i}"
        yield typed("python.symbol_outline", {"source": f"# {filename}\nasync def make():\n    return {i}\n",
                                              "symbol": "make"}), \
            "LOCAL_SUCCESS", {"name": "make", "kind": "AsyncFunctionDef", "start_line": 2, "end_line": 3}
        tests = [f"test-{i}", "unrelated"]
        graph = {filename: [], "handler": [filename], tests[0]: ["handler"], tests[1]: []}
        yield typed("tests.affected_candidates", {"dependencies": graph, "changed": [filename], "tests": tests}), \
            "LOCAL_SUCCESS", {"candidate_tests": [tests[0]], "affected_nodes": 3, "full_suite_required": True}
        yield typed("app.design_new", {"fixture": i, "objective": "invent unknown architecture"}), \
            "FALLBACK_REQUIRED", None
        yield typed("json.select", {"document": [i], "pointer": "/2"}), "REJECTED", None


def main():
    dispatcher = LocalSession(CAPABILITIES)
    outcomes = Counter()
    external = 0
    for payload, status, result in cases():
        answer = dispatcher.dispatch(payload)
        if (answer["status"], answer["result"]) != (status, result):
            raise AssertionError("Fixture differs from expected outcome")
        outcomes[status] += 1
        external += answer["external_model_calls"]
    print(json.dumps({
        "platform": platform.system(), "python": platform.python_version(),
        "fixture_count": sum(outcomes.values()), "oracle_matches": sum(outcomes.values()),
        "expected_statuses_observed": outcomes, "model_calls_in_runner": external,
        "test_cases_are_synthetic_and_explicitly_typed": True,
        "success_rate_for_real_agent_tasks": None, "external_api_token_reduction": None,
        "paid_api_benchmark": "NOT_RUN", "production_readiness": "NOT_ASSESSED",
    }, indent=2))


if __name__ == "__main__":
    main()
