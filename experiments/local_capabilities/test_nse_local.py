import json
import random
import subprocess
import sys
import unittest
from pathlib import Path

from nse_local import CAPABILITIES, LocalSession, MAX_INTEGER, MAX_REQUEST_BYTES


def request(name, args, version=1):
    return json.dumps({"version": version, "capability": name, "args": args}).encode()


class CapabilityTests(unittest.TestCase):
    def setUp(self):
        self.session = LocalSession(CAPABILITIES)

    def call(self, name, args, status="LOCAL_SUCCESS"):
        reply = self.session.dispatch(request(name, args))
        self.assertEqual(reply["status"], status, reply)
        self.assertEqual(reply["external_model_calls"], 0)
        return reply

    def test_pointer_escape_and_array(self):
        answer = self.call("json.select", {"document": {"a/b": {"~": [1, {"hi": True}]}},
                                           "pointer": "/a~1b/~0/1"})
        self.assertEqual(answer["result"], {"value": {"hi": True}})

    def test_pointer_double_escape_order(self):
        answer = self.call("json.select", {"document": {"a~1": 2}, "pointer": "/a~01"})
        self.assertEqual(answer["result"], {"value": 2})

    def test_pointer_root_and_empty_key(self):
        document = {"": ["Türkçe"]}
        self.assertEqual(self.call("json.select", {"document": document, "pointer": ""})["result"]["value"], document)
        self.assertEqual(self.call("json.select", {"document": document, "pointer": "/"})["result"]["value"], ["Türkçe"])

    def test_pointer_rejects_wrong_escape_or_array_index(self):
        for pointer, reason in (("/~3", "INVALID_POINTER_ESCAPE"), ("/00", "INVALID_ARRAY_INDEX"),
                                ("/-", "INVALID_ARRAY_INDEX"), ("/3", "POINTER_NOT_FOUND")):
            with self.subTest(pointer=pointer):
                self.assertEqual(self.call("json.select", {"document": [5], "pointer": pointer},
                                           "REJECTED")["reason"], reason)

    def test_csv_quoted_columns(self):
        answer = self.call("csv.sum_int", {"text": 'service,delta\r\n"api,web",2\r\nworker,9\r\n"api,web",-4\r\n',
                                           "group_by": "service", "value": "delta"})
        self.assertEqual(answer["result"], {"totals": {"api,web": -2, "worker": 9}, "rows": 3})

    def test_csv_rejects_unsafe_or_invalid_values(self):
        cases = {
            "x,x\na,2": "INVALID_CSV_HEADER",
            "x,y\na,1,2": "INVALID_CSV_ROW",
            'x,y\n"a,2': "MALFORMED_CSV",
            "x,y\na,1e2": "INVALID_CSV_CELL",
            f"x,y\na,{MAX_INTEGER}\na,1": "CSV_AGGREGATE_OUT_OF_RANGE",
        }
        for text, code in cases.items():
            with self.subTest(code=code):
                self.assertEqual(self.call("csv.sum_int", {"text": text, "group_by": "x", "value": "y"},
                                           "REJECTED")["reason"], code)

    def test_python_source_not_executed(self):
        text = "raise RuntimeError('never run')\n@delegate\nasync def görev():\n    return 1\n"
        answer = self.call("python.symbol_outline", {"source": text, "symbol": "görev"})
        self.assertEqual(answer["result"], {"name": "görev", "kind": "AsyncFunctionDef", "start_line": 2, "end_line": 4})

    def test_python_symbol_must_be_unambiguous(self):
        answer = self.call("python.symbol_outline", {"source": "def f(): pass\ndef f(): pass", "symbol": "f"},
                           "REJECTED")
        self.assertEqual(answer["reason"], "SYMBOL_MISSING_OR_AMBIGUOUS")

    def test_python_invalid_syntax_rejected(self):
        answer = self.call("python.symbol_outline", {"source": "def f(:", "symbol": "f"}, "REJECTED")
        self.assertEqual(answer["reason"], "INVALID_PYTHON_SYNTAX")

    def test_graph_transitive_cycles_and_advisory_contract(self):
        graph = {"lib": ["mid"], "mid": ["lib"], "tests": ["mid"], "unrelated": []}
        answer = self.call("tests.affected_candidates", {"dependencies": graph, "changed": ["lib"],
                                                         "tests": ["unrelated", "tests"]})
        self.assertEqual(answer["result"], {"candidate_tests": ["tests"], "affected_nodes": 3,
                                            "full_suite_required": True})

    def test_graph_unknown_node_rejects(self):
        answer = self.call("tests.affected_candidates", {"dependencies": {"a": ["missing"]},
                                                         "changed": ["a"], "tests": []}, "REJECTED")
        self.assertEqual(answer["reason"], "INVALID_GRAPH_EDGE")

    def test_graph_matches_independent_forward_oracle(self):
        rng = random.Random(1019)
        names = tuple(f"node{i:02}" for i in range(14))
        for _ in range(256):
            graph = {name: rng.sample(names, rng.randrange(0, 5)) for name in names}
            changed = set(rng.sample(names, rng.randrange(1, 5)))
            tests = rng.sample(names, 8)

            def reaches_change(root):
                frontier = {root}
                reachable = set()
                while frontier:
                    if frontier & changed:
                        return True
                    reachable |= frontier
                    frontier = {dep for item in frontier for dep in graph[item]} - reachable
                return False

            expected = sorted(name for name in tests if reaches_change(name))
            answer = self.call("tests.affected_candidates", {"dependencies": graph,
                                                             "changed": sorted(changed), "tests": tests})
            self.assertEqual(answer["result"]["candidate_tests"], expected)

    def test_default_deny_even_with_model_asserted_allowlist(self):
        s = LocalSession([])
        invalid = b'{"version":1,"capability":"json.select","args":{},"allow":["json.select"]}'
        self.assertEqual(s.dispatch(invalid)["reason"], "INVALID_ENVELOPE")
        self.assertEqual(s.dispatch(request("json.select", {}))["reason"], "CAPABILITY_DENIED")

    def test_unknown_cannot_automatically_call_a_model(self):
        answer = self.call("code.novel_design", {"prompt": "private input"}, "FALLBACK_REQUIRED")
        self.assertEqual(answer["reason"], "NO_LOCAL_CAPABILITY")
        self.assertNotIn("private input", json.dumps(answer))

    def test_parser_rejects_duplicates_float_surrogate_bad_depth_and_size(self):
        inputs = {
            b'{"version":1,"version":1}': "DUPLICATE_JSON_KEY",
            b'{"input":{"doc":{"k":1,"k":1}}}': "DUPLICATE_JSON_KEY",
            b'{"x":1.2}': "NON_INTEGER_NUMBER",
            b'{"x":NaN}': "NON_INTEGER_NUMBER",
            b'{"x":9007199254740992}': "INTEGER_OUT_OF_RANGE",
            b'{"x":"\\ud800"}': "INVALID_UNICODE",
            b'\xff': "MALFORMED_JSON",
            b'[' * 40 + b'0' + b']' * 40: "JSON_TOO_DEEP",
            b'x' * (MAX_REQUEST_BYTES + 1): "INVALID_REQUEST_SIZE",
        }
        for raw, reason in inputs.items():
            with self.subTest(reason=reason):
                self.assertEqual(self.session.dispatch(raw)["reason"], reason)
        self.assertEqual(self.session.dispatch(request("json.select", {}, True))["reason"], "UNSUPPORTED_VERSION")

    def test_exact_cache_invalidation_lru_policy_and_copy(self):
        s = LocalSession(["json.select"], cache_entries=2)
        one = request("json.select", {"document": {"b": 2, "a": 1}, "pointer": ""})
        same = request("json.select", {"pointer": "", "document": {"a": 1, "b": 2}})
        two = request("json.select", {"document": {"a": 2}, "pointer": ""})
        three = request("json.select", {"document": {"a": 3}, "pointer": ""})
        self.assertFalse(s.dispatch(one)["cache_hit"])
        cached = s.dispatch(same)
        self.assertTrue(cached["cache_hit"])
        cached["result"]["value"]["a"] = 99
        self.assertEqual(s.dispatch(one)["result"]["value"]["a"], 1)
        self.assertFalse(s.dispatch(two)["cache_hit"])
        self.assertFalse(s.dispatch(three)["cache_hit"])
        self.assertFalse(s.dispatch(one)["cache_hit"])
        self.assertEqual(LocalSession([]).dispatch(one)["reason"], "CAPABILITY_DENIED")

    def test_rejections_do_not_populate_cache(self):
        s = LocalSession(["json.select"], cache_entries=1)
        good = request("json.select", {"document": [2], "pointer": "/0"})
        bad = request("json.select", {"document": [2], "pointer": "/1"})
        self.assertFalse(s.dispatch(good)["cache_hit"])
        self.assertEqual(s.dispatch(bad)["status"], "REJECTED")
        self.assertTrue(s.dispatch(good)["cache_hit"])

    def test_cli_status_and_explicit_policy(self):
        script = Path(__file__).with_name("nse_local.py")
        for flags, value, exit_code, status in [
            (["--allow", "json.select"], request("json.select", {"document": [42], "pointer": "/0"}), 0, "LOCAL_SUCCESS"),
            ([], request("json.select", {"document": [42], "pointer": "/0"}), 2, "REJECTED"),
            ([], request("code.plan", {}), 3, "FALLBACK_REQUIRED"),
        ]:
            with self.subTest(status=status):
                done = subprocess.run([sys.executable, str(script), *flags], input=value,
                                      capture_output=True, check=False, timeout=10)
                self.assertEqual(done.returncode, exit_code)
                self.assertEqual(json.loads(done.stdout)["status"], status)
                self.assertEqual(done.stderr, b"")


if __name__ == "__main__":
    unittest.main()
