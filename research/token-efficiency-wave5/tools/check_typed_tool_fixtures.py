"""Deterministic research fixtures. No network inputs, external model, or repository mutation."""

import json
import os
import shutil
import subprocess

ENV = {"PATH": os.environ.get("PATH", ""), "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}


def run(program, args, data=b"", *, check=True):
    executable = shutil.which(program)
    if not executable:
        raise RuntimeError(f"Missing required program: {program}")
    return subprocess.run(
        [executable, *args], input=data, capture_output=True,
        check=check, timeout=10, env=ENV,
    )


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def compact(data):
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def jq_fixture():
    version = run("jq", ["--version"]).stdout.decode().strip()
    services = [{"id": "svc-a", "version": "2.0.0", "notes": "Açıklama." * 20},
                {"id": "svc-b", "version": "3.2.0", "notes": "Gereksiz bilgi." * 20}]
    query = (
        '[.[] | select(.id == $id)] | '
        'if length == 1 and (.[0].version | type == "string") '
        'then .[0] | {id,version} else error("invalid selection") end'
    )
    argv = ["-ce", "--arg", "id", "svc-b", query]
    raw = compact(services)
    result = run("jq", argv, raw).stdout
    require(json.loads(result) == {"id": "svc-b", "version": "3.2.0"}, "wrong jq selection")
    duplicates = run("jq", argv, compact(services + [services[-1]]), check=False)
    wrong_type = run("jq", argv, compact([{"id": "svc-b", "version": 32}]), check=False)
    require(duplicates.returncode != 0 and duplicates.stdout == b"", "accepted duplicate ID")
    require(wrong_type.returncode != 0 and wrong_type.stdout == b"", "accepted invalid version")
    return {"tool_version": version, "completed_checks": 3,
            "fixture_input_bytes": len(raw), "selected_result_bytes": len(result)}


def pandoc_fixture():
    version = run("pandoc", ["--version"]).stdout.decode().splitlines()[0]
    markdown = (
        "# Arşiv\n\n"
        + ("Bu kısım bir önceki deneme hakkında ayrıntılı açıklama içerir. " * 16)
        + "\n\n## hedef\n\nAçıklama.\n\n~~~python\nvalue = 47\n~~~\n\n"
        + "## sonraki\n\n~~~python\nvalue = 3\n~~~\n"
    ).encode()
    raw = run("pandoc", ["--sandbox", "--from=markdown", "--to=json"], markdown).stdout
    active = False
    selected = []
    for node in json.loads(raw)["blocks"]:
        if node["t"] == "Header" and node["c"][0] <= 2:
            active = node["c"][1][0] == "hedef"
        if active and node["t"] == "CodeBlock":
            selected.append(node["c"][1])
    require(selected == ["value = 47"], "Pandoc section selection lost the exact snippet")
    require("value = 3" not in selected, "Pandoc section leaked adjacent snippet")
    return {"tool_version": version, "completed_checks": 2,
            "full_ast_bytes": len(raw), "fixture_input_bytes": len(markdown),
            "selected_result_bytes": len(compact(selected))}


def graphviz_fixture():
    proc = run("dot", ["-V"])
    version = (proc.stdout + proc.stderr).decode().strip()
    source = b"digraph { adapter -> parser; parser -> check; parser -> runner; check -> result; }"
    layout = run("dot", ["-Tplain"], source).stdout
    edges = sorted([row.split()[1:3] for row in layout.decode().splitlines()
                   if row.startswith("edge ")])
    expected = [["adapter", "parser"], ["check", "result"], ["parser", "check"],
                ["parser", "runner"]]
    require(edges == expected, "Graphviz topology differs from exact oracle")
    return {"tool_version": version, "completed_checks": 1,
            "full_layout_bytes": len(layout), "fixture_input_bytes": len(source),
            "selected_result_bytes": len(compact(edges))}


def main():
    results = {
        "json_projection": jq_fixture(),
        "document_section": pandoc_fixture(),
        "graph_topology": graphviz_fixture(),
    }
    print(json.dumps({"scope": "owned synthetic local fixtures",
                      "external_model_calls": 0,
                      "model_token_or_cost_delta": None,
                      "os_level_network_audit": "NOT_RUN",
                      "checks_passed": sum(item["completed_checks"] for item in results.values()),
                      "results": results}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
