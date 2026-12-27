"""Offline research fixture based on Python and SQLite. No model clients."""
import ast
import csv
import hashlib
import io
import json
import platform
import sqlite3
import sys
from datetime import datetime
from pathlib import PurePosixPath
from zoneinfo import ZoneInfo


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def symbols(source):
    return {node.name: (node.lineno, node.end_lineno) for node in ast.parse(source).body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))}


def totals(data):
    results = {}
    for row in csv.DictReader(io.StringIO(data)):
        name = row["service"]
        results[name] = results.get(name, 0) + int(row["items"])
    return results


def relative_fixture_path(path):
    if not path or PurePosixPath(path).is_absolute() or ".." in PurePosixPath(path).parts:
        raise ValueError("Path outside POSIX fixture contract")
    return PurePosixPath(path).as_posix()


def cache_key(op):
    value = {"repo": "synthetic/r1", "env": "python3", "tool": "v1", "op": op}
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def index_lookup():
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("CREATE VIRTUAL TABLE specs USING fts5(symbol, body)")
        conn.executemany("INSERT INTO specs VALUES (?, ?)", [
            ("plan_write", "atomic replace after validation"), ("read", "bounded read")
        ])
        return conn.execute("SELECT symbol FROM specs WHERE specs MATCH ?", ("atomic",)).fetchall()
    finally:
        conn.close()


def raises(expected, function, value):
    try:
        function(value)
    except expected:
        return True
    return False


def main():
    checks = {
        "exact_table_lookup": ({"9.2.1": "m1", "9.3.0": "m3"}["9.2.1"], "m1"),
        "normalized_json": (canonical({"b": 2, "a": [3, 1]}), '{"a":[3,1],"b":2}'),
        "ast_targeted_read": (symbols("def alpha():\n    return 1\n\nclass Beta:\n    pass\n"),
                              {"alpha": (1, 2), "Beta": (4, 5)}),
        "csv_aggregation": (totals("service,items\na,2\nb,1\na,5\n"), {"a": 7, "b": 1}),
        "fts5_lookup": (index_lookup(), [("plan_write",)]),
        "cache_input_invalidation": ((len(cache_key("query")), cache_key("query") != cache_key("edit")), (64, True)),
        "timezone_table": (datetime(2026, 1, 1, tzinfo=ZoneInfo("Europe/Istanbul")).utcoffset().total_seconds(), 10800),
        "relative_fixture_path": (relative_fixture_path("src/main.py"), "src/main.py"),
        "reject_out_of_scope_path": (raises(ValueError, relative_fixture_path, "../outside"), True),
        "reject_untyped_csv_cells": (raises(ValueError, totals, "service,items\na,xx\n"), True),
        "reject_invalid_python": (raises(SyntaxError, symbols, "def x(:"), True),
    }
    results = {name: {"status": "PASS" if got == expected else "FAIL", "actual": got, "expected": expected}
               for name, (got, expected) in checks.items()}
    print(json.dumps({
        "research_only": True, "workload": "synthetic fixtures",
        "python": platform.python_version(), "platform": platform.system(),
        "sqlite": sqlite3.sqlite_version, "model_calls_in_implementation": 0,
        "network_isolation_test": "NOT_RUN", "end_to_end_agent_comparison": "NOT_RUN",
        "token_delta": None, "provider_cost_delta": None, "performance_measurement": "NOT_RUN",
        "checks": results,
    }, indent=2, ensure_ascii=False))
    return int(any(row["status"] == "FAIL" for row in results.values()))


if __name__ == "__main__":
    sys.exit(main())
