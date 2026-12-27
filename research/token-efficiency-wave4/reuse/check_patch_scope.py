"""Run a synthetic, local Git patch identity and scope fixture."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess


def git(directory, *args, patch=None):
    return subprocess.run(
        ("git", *args), cwd=directory, input=patch, capture_output=True, check=False
    )


def edit(old, new):
    return (
        "diff --git a/demo.txt b/demo.txt\n"
        "--- a/demo.txt\n+++ b/demo.txt\n@@ -1,3 +1,3 @@\n"
        f" before\n-{old}\n+{new}\n after\n"
    ).encode("ascii")


def patch_id(directory, patch):
    result = git(directory, "patch-id", "--stable", patch=patch)
    fields = result.stdout.split()
    if result.returncode or not fields:
        raise RuntimeError("Could not obtain Git patch ID")
    return fields[0]


def observations():
    matching = edit("  value=2", "  value=3")
    incompatible = edit("    value=2", "    value=3")
    original = "before\n  value=2\nafter\n"
    with TemporaryDirectory(prefix="nse-patch-reuse-") as directory:
        if git(directory, "init", "--quiet", "--template=").returncode:
            raise RuntimeError("Could not initialize disposable Git fixture")
        fixture = Path(directory, "demo.txt")
        fixture.write_text(original, encoding="ascii", newline="\n")
        checks = {
            "different_patch_bytes_equal_normalized_id": (
                matching != incompatible and
                patch_id(directory, matching) == patch_id(directory, incompatible)
            ),
            "matching_base_check_passed": (
                git(directory, "apply", "--check", patch=matching).returncode == 0
            ),
            "same_candidate_id_incompatible_base_rejected": (
                git(directory, "apply", "--check", patch=incompatible).returncode != 0
            ),
            "check_did_not_modify_file": fixture.read_bytes() == original.encode("ascii"),
        }
        version = git(directory, "--version").stdout.decode("ascii").strip()
    return {
        "evidence": "LOCAL_SYNTHETIC_FIXTURE",
        "git": version,
        "checks": checks,
        "scope": "Text fixture, no user data or network; git apply --check only",
        "external_model_calls": 0,
        "token_savings": "NOT_RUN",
        "finding": "Use normalized patch ID as a candidate index. Require scoped base checks and independent action verification.",
    }


if __name__ == "__main__":
    report = observations()
    print(json.dumps(report, indent=2))
    if not all(report["checks"].values()):
        raise SystemExit(1)
