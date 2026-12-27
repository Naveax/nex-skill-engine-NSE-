"""Bounded, provider-independent capability dispatch for typed local requests."""

import argparse
import ast
import csv
import io
import json
import re
import sys
from collections import OrderedDict, deque

MAX_REQUEST_BYTES = 65_536
MAX_RESULT_BYTES = 65_536
MAX_DEPTH = 24
MAX_INTEGER = (1 << 53) - 1
MAX_CSV_ROWS = 2048
MAX_GROUPS = 512
MAX_GRAPH_NODES = 512
MAX_GRAPH_EDGES = 4096
MAX_CACHE_ENTRIES = 32
VERSION = 1
CONTRACT_REVISION = "local-capabilities/1"


class InputError(ValueError):
    """A stable rejection reason. User content is never placed in the error."""


def require(condition, code):
    if not condition:
        raise InputError(code)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def parse_integer(raw):
    require(len(raw) <= 17, "INTEGER_OUT_OF_RANGE")
    value = int(raw)
    require(-MAX_INTEGER <= value <= MAX_INTEGER, "INTEGER_OUT_OF_RANGE")
    return value


def unsupported_number(_):
    raise InputError("NON_INTEGER_NUMBER")


def validate_json_tree(value):
    stack = [(value, 0)]
    while stack:
        item, depth = stack.pop()
        require(depth <= MAX_DEPTH, "JSON_TOO_DEEP")
        if isinstance(item, dict):
            stack.extend((key, depth + 1) for key in item)
            stack.extend((child, depth + 1) for child in item.values())
        elif isinstance(item, list):
            stack.extend((child, depth + 1) for child in item)
        elif isinstance(item, str):
            try:
                item.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise InputError("INVALID_UNICODE") from exc


def parse_request(raw):
    require(isinstance(raw, bytes) and 0 < len(raw) <= MAX_REQUEST_BYTES, "INVALID_REQUEST_SIZE")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                           parse_int=parse_integer, parse_float=unsupported_number,
                           parse_constant=unsupported_number)
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as exc:
        raise InputError("MALFORMED_JSON") from exc
    validate_json_tree(value)
    require(type(value) is dict and value.keys() == {"version", "capability", "args"}, "INVALID_ENVELOPE")
    require(type(value["version"]) is int and value["version"] == VERSION, "UNSUPPORTED_VERSION")
    require(isinstance(value["capability"], str) and
            re.fullmatch(r"[a-z][a-z0-9_.-]{0,64}", value["capability"]), "INVALID_CAPABILITY_NAME")
    require(type(value["args"]) is dict, "INVALID_ARGUMENTS")
    return value


def args_match(args, fields):
    require(args.keys() == set(fields), "INVALID_ARGUMENT_FIELDS")


def json_select(args):
    args_match(args, ("document", "pointer"))
    value, pointer = args["document"], args["pointer"]
    require(isinstance(pointer, str) and len(pointer) <= 1024, "INVALID_POINTER")
    require(pointer == "" or pointer.startswith("/"), "INVALID_POINTER")
    if pointer == "":
        return {"value": value}
    for token in pointer[1:].split("/"):
        require(re.search(r"~(?![01])", token) is None, "INVALID_POINTER_ESCAPE")
        token = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, dict):
            require(token in value, "POINTER_NOT_FOUND")
            value = value[token]
        elif isinstance(value, list):
            require(re.fullmatch(r"0|[1-9][0-9]{0,8}", token) is not None, "INVALID_ARRAY_INDEX")
            require(int(token) < len(value), "POINTER_NOT_FOUND")
            value = value[int(token)]
        else:
            raise InputError("POINTER_NOT_FOUND")
    return {"value": value}


def csv_sum(args):
    args_match(args, ("text", "group_by", "value"))
    text, group_col, value_col = args["text"], args["group_by"], args["value"]
    require(all(isinstance(item, str) for item in (text, group_col, value_col)), "INVALID_CSV_INPUT")
    require(group_col and value_col and group_col != value_col, "INVALID_CSV_COLUMNS")
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    try:
        header = next(reader, [])
        require(0 < len(header) <= 32 and len(set(header)) == len(header) and all(header),
                "INVALID_CSV_HEADER")
        require(group_col in header and value_col in header, "CSV_COLUMN_NOT_FOUND")
        group_idx, value_idx = header.index(group_col), header.index(value_col)
        totals = {}
        rows = 0
        for row in reader:
            rows += 1
            require(rows <= MAX_CSV_ROWS and len(row) == len(header), "INVALID_CSV_ROW")
            group, raw_value = row[group_idx], row[value_idx]
            require(0 < len(group) <= 128 and re.fullmatch(r"-?(?:0|[1-9][0-9]{0,15})", raw_value),
                    "INVALID_CSV_CELL")
            total = totals.get(group, 0) + parse_integer(raw_value)
            require(-MAX_INTEGER <= total <= MAX_INTEGER, "CSV_AGGREGATE_OUT_OF_RANGE")
            totals[group] = total
            require(len(totals) <= MAX_GROUPS, "TOO_MANY_CSV_GROUPS")
        return {"totals": totals, "rows": rows}
    except csv.Error as exc:
        raise InputError("MALFORMED_CSV") from exc


def python_outline(args):
    args_match(args, ("source", "symbol"))
    source, symbol = args["source"], args["symbol"]
    require(isinstance(source, str) and isinstance(symbol, str) and symbol.isidentifier(),
            "INVALID_PYTHON_INPUT")
    try:
        declarations = ast.parse(source).body
    except (SyntaxError, ValueError, RecursionError) as exc:
        raise InputError("INVALID_PYTHON_SYNTAX") from exc
    matching = [node for node in declarations
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                and node.name == symbol]
    require(len(matching) == 1, "SYMBOL_MISSING_OR_AMBIGUOUS")
    node = matching[0]
    decorators = [decorator.lineno for decorator in node.decorator_list]
    return {"name": node.name, "kind": type(node).__name__,
            "start_line": min([node.lineno, *decorators]), "end_line": node.end_lineno}


def test_plan(args):
    args_match(args, ("dependencies", "changed", "tests"))
    graph, changed, tests = args["dependencies"], args["changed"], args["tests"]
    require(type(graph) is dict and 0 < len(graph) <= MAX_GRAPH_NODES, "INVALID_GRAPH")
    require(type(changed) is list and 0 < len(changed) <= MAX_GRAPH_NODES and
            type(tests) is list and len(tests) <= MAX_GRAPH_NODES, "INVALID_GRAPH_SEEDS")
    require(all(0 < len(name) <= 128 for name in graph), "INVALID_GRAPH_NODE")
    nodes = set(graph)

    def known_names(items):
        return all(isinstance(name, str) and name in nodes for name in items)

    require(known_names(changed) and known_names(tests), "UNKNOWN_GRAPH_NODE")
    reverse = {node: set() for node in graph}
    edges = 0
    for owner, deps in graph.items():
        require(type(deps) is list and len(deps) <= MAX_GRAPH_NODES and known_names(deps), "INVALID_GRAPH_EDGE")
        edges += len(deps)
        require(edges <= MAX_GRAPH_EDGES, "TOO_MANY_GRAPH_EDGES")
        for dependency in deps:
            reverse[dependency].add(owner)
    affected = set(changed)
    pending = deque(affected)
    while pending:
        for child in reverse[pending.popleft()]:
            if child not in affected:
                affected.add(child)
                pending.append(child)
    return {"candidate_tests": sorted(affected.intersection(tests)),
            "affected_nodes": len(affected), "full_suite_required": True}


CAPABILITIES = {
    "json.select": json_select,
    "csv.sum_int": csv_sum,
    "python.symbol_outline": python_outline,
    "tests.affected_candidates": test_plan,
}


def response(status, *, capability=None, reason=None, result=None, cache_hit=False):
    return {"contract": CONTRACT_REVISION, "status": status, "capability": capability,
            "reason": reason, "result": result, "cache_hit": cache_hit,
            "external_model_calls": 0}


class LocalSession:
    """Single-trust-zone, single-threaded dispatcher with a bounded exact-result cache."""

    def __init__(self, allowed_capabilities, cache_entries=0):
        allowed = frozenset(allowed_capabilities)
        if not allowed.issubset(CAPABILITIES):
            raise ValueError("Unknown capabilities in trusted policy")
        if type(cache_entries) is not int or not 0 <= cache_entries <= MAX_CACHE_ENTRIES:
            raise ValueError("Invalid cache size")
        self._allowed = allowed
        self._cache_entries = cache_entries
        self._cache = OrderedDict()

    def dispatch(self, raw):
        capability = None
        try:
            request = parse_request(raw)
            capability = request["capability"]
            if capability not in CAPABILITIES:
                return response("FALLBACK_REQUIRED", reason="NO_LOCAL_CAPABILITY")
            require(capability in self._allowed, "CAPABILITY_DENIED")
            key = canonical(request) if self._cache_entries else None
            if key is not None and key in self._cache:
                self._cache.move_to_end(key)
                return response("LOCAL_SUCCESS", capability=capability,
                                result=json.loads(self._cache[key]), cache_hit=True)
            result = CAPABILITIES[capability](request["args"])
            envelope = response("LOCAL_SUCCESS", capability=capability, result=result)
            require(len(canonical(envelope)) <= MAX_RESULT_BYTES, "RESULT_TOO_LARGE")
            if key is not None:
                self._cache[key] = canonical(result)
                if len(self._cache) > self._cache_entries:
                    self._cache.popitem(last=False)
            return envelope
        except InputError as exc:
            return response("REJECTED", capability=capability if capability in CAPABILITIES else None,
                            reason=str(exc))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run one typed, local NSE capability request from stdin.")
    parser.add_argument("--allow", action="append", choices=sorted(CAPABILITIES), default=[],
                        help="Capability authorized by the caller (repeatable). Default deny.")
    args = parser.parse_args(argv)
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    answer = LocalSession(args.allow).dispatch(raw)
    sys.stdout.buffer.write(canonical(answer) + b"\n")
    return {"LOCAL_SUCCESS": 0, "FALLBACK_REQUIRED": 3, "REJECTED": 2}[answer["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
