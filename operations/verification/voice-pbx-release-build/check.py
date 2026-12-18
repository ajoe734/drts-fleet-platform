#!/usr/bin/env python3
"""Bounded static acceptance of a completed build, including archive round trip."""

import argparse
import json
import os
from pathlib import Path
import shutil
import sys

from build import HERE, Runner, extract, identity


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="New evidence directory")
    parser.add_argument("--compare-package", type=Path)
    args = parser.parse_args()
    work = args.build.resolve(strict=True)
    output = args.output.resolve()
    if output.exists():
        raise ValueError("Refusing to overwrite check evidence")
    commands = [json.loads(line) for line in (work / "commands.jsonl").read_text().splitlines()]
    if not commands or commands[-1]["step"] != "source-recheck" or any(c["exit"] for c in commands):
        raise ValueError("Build has not completed successfully through source-recheck")
    if shutil.disk_usage(output.parent).free < 20 * 1024**3:
        raise ValueError("Less than 20 GiB free")
    output.mkdir()
    inputs = json.loads((work / "inputs.json").read_text())
    library_dirs = [str(Path(inputs["sysroot"]) / "usr/lib/x86_64-linux-gnu"), "/lib/x86_64-linux-gnu"]
    library_flags = [arg for directory in library_dirs for arg in ("--library-dir", directory)]
    common = ["--snapshot", str(work / "snapshot"), *library_flags]
    env = os.environ.copy()
    env.update({"PBX_STAGED_BUILD": str(work), "PBX_LIBRARY_DIRS": ":".join(library_dirs),
                "PBX_NEGATIVE_RESULTS": str(output / "negative-results.json")})
    runner = Runner(output, env)
    (output / "invocation.json").write_text(json.dumps({
        "argv": sys.argv, "buildInputs": identity(work / "inputs.json"),
        "buildCommands": identity(work / "commands.jsonl"),
        "tools": [identity(p) for p in sorted(HERE.glob("*.py"))],
        "runtimeExecuted": False,
    }, indent=2) + "\n")
    runner.run("verify", [sys.executable, HERE / "verify.py", "--stage", work / "stage", *common,
                          "--output", output / "elf-report.json"], timeout=180)
    runner.run("negative-tests", [sys.executable, HERE.parents[2] / "tests/unit/voice-pbx-release-build/test_elf_verifier.py", "-v"], timeout=180)
    package = output / "drts-pbx.tar.gz"
    runner.run("package", [sys.executable, HERE / "package.py", "create", "--stage", work / "stage",
                           *common, "--output", package], timeout=180)
    # Only unpack the small runtime archive, never duplicate the source/build tree.
    unpacked = output / "unpacked"
    try:
        extract(package, unpacked)
        runner.run("archive-verify", [sys.executable, HERE / "verify.py", "--stage", unpacked, *common,
                                      "--output", output / "archive-elf-report.json"], timeout=180)
    finally:
        shutil.rmtree(unpacked, ignore_errors=True)
    if args.compare_package:
        runner.run("compare", [sys.executable, HERE / "package.py", "compare",
                               "--left", args.compare_package.resolve(strict=True), "--right", package], timeout=180)
    (output / "result.json").write_text(json.dumps({"package": identity(package), "runtimeExecuted": False,
                                                    "independentPackageCompared": bool(args.compare_package)}, indent=2) + "\n")
    print("Static package acceptance passed: " + str(output), flush=True)


if __name__ == "__main__":
    main()
