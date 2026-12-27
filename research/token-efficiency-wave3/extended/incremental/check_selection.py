"""Compare exact reverse-index selection with a full scan over a synthetic test catalog."""
import json
import platform
import random
import statistics
import time
from collections import defaultdict


def main():
    rng = random.Random(5811)
    n_tests, n_files, n_trials = 50_000, 4096, 45
    dependencies = [frozenset(rng.sample(range(n_files), 4)) for _ in range(n_tests)]
    start = time.perf_counter_ns()
    reverse = defaultdict(set)
    for test_id, files in enumerate(dependencies):
        for file_id in files:
            reverse[file_id].add(test_id)
    build_ms = (time.perf_counter_ns() - start) / 1_000_000

    base_ms, selected_ms, counts = [], [], []
    for change_count in ([1, 4, 32] * (n_trials // 3)):
        changed = set(rng.sample(range(n_files), change_count))
        start = time.perf_counter_ns()
        expected = {i for i, files in enumerate(dependencies) if not files.isdisjoint(changed)}
        base_ms.append((time.perf_counter_ns() - start) / 1_000_000)
        start = time.perf_counter_ns()
        selected = set().union(*(reverse.get(file_id, ()) for file_id in changed))
        selected_ms.append((time.perf_counter_ns() - start) / 1_000_000)
        if selected != expected:
            raise AssertionError("Index disagreement with oracle")
        counts.append((change_count, len(selected)))
    print(json.dumps({
        "fixture": "generated complete direct dependency graph",
        "platform": platform.system(), "python": platform.python_version(),
        "tests": n_tests, "files": n_files, "observed_dependency_edges": 4*n_tests,
        "queries": n_trials, "oracle_matches": len(counts),
        "selection_scope": "metadata operations only", "code_test_execution": "NOT_RUN",
        "index_build_ms": round(build_ms, 6),
        "scan_query_p50_ms": round(statistics.median(base_ms), 6),
        "reverse_lookup_p50_ms": round(statistics.median(selected_ms), 6),
        "median_selected_tests_by_change_size": {size: statistics.median(c for s, c in counts if s == size)
                                                  for size in (1, 4, 32)},
        "external_model_calls": 0, "nse_api_token_delta": None,
        "limitations": ["single process, fixed order, warm memory, synthetic dependency completeness",
                        "selected test counts do not prove test savings or integration reliability"],
    }, indent=2))


if __name__ == "__main__":
    main()
