#!/usr/bin/env python3
"""Check traceability, optionally verify hosted component results (never full VA pass)."""
import argparse
from collections import Counter
import fnmatch
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).resolve().parent
TEST = HERE.parent / "w7-r03-journey-geo.integration.test.ts"
EXPECTED = {
    "VA-" + value
    for value in (
        "L01 L03 L04 L05 L06 L08 L09 "
        "B01 B02 B03 B04 B05 B06 B07 B08 B09 B10 B11 "
        "C01 C02 C03 C04 C05 C07 C08 C09 C10 C11 C12 "
        "G03 G08 G09 G11 S01 S03 S04 S05"
    ).split()
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results", type=Path)
    parser.add_argument("--expected-files", type=Path)
    parser.add_argument("--readbacks", type=Path)
    parser.add_argument("--checkout-sha")
    parser.add_argument("--github-sha", help="Expected GITHUB_SHA when it differs from the checkout")
    parser.add_argument("--run-id")
    parser.add_argument("--source-ref", help="Validate a preserved historical checkout, without credit to current probes")
    args = parser.parse_args()
    def source(path):
        if args.source_ref:
            require(re.fullmatch(r"[0-9a-f]{40}", args.source_ref), "Expected full historical source SHA")
            return subprocess.check_output(["git", "show", f"{args.source_ref}:{path.relative_to(ROOT)}"], cwd=ROOT)
        return path.read_bytes()

    index = json.loads(source(HERE / "case-index.json"))
    spec_bytes = source(ROOT / index["spec_path"])
    require(hashlib.sha256(spec_bytes).hexdigest() == index["spec_sha256"], "Spec digest changed")
    spec = {c["case_id"]: c for c in json.loads(spec_bytes)["cases"]}
    rows = index["cases"]
    require(len(rows) == len(EXPECTED) == 37, "Expected exactly 37 cases")
    require({c["case_id"] for c in rows} == EXPECTED, "Case identities missing/duplicated/unexpected")
    titles = re.findall(r'    it\("([^"]+)"', source(TEST).decode())
    count = index.get("probe_count", 20 if args.source_ref else None)
    require(len(titles) == len(set(titles)) == count, "W7 probe count/identity mismatch")
    linked = set()
    for row in rows:
        original = spec[row["case_id"]]
        require(row["title"] == original["title"], f"Title drift: {row['case_id']}")
        effects = original["expected_effects"]
        require(row["db_obligation"] == effects["domain_and_db_receipt"], f"DB obligation drift: {row['case_id']}")
        require(row["tool_obligation"] == effects["tool_and_session"], f"Tool obligation drift: {row['case_id']}")
        require(row["limits"], f"Missing limits: {row['case_id']}")
        require(row["status"] in {"not_run", "partial_existing_evidence"}, "No full VA pass allowed")
        for ref in row["tests"]:
            require(ref["path"] == str(TEST.relative_to(ROOT)), "Unexpected test source")
            require(ref["title"] in titles, f"Missing exact test title: {ref['title']}")
            linked.add(ref["title"])
        require(bool(row["tests"]) == bool(row["assertions"]), "Assertions need an executable probe")
    require(linked == set(titles), "Unindexed probes")
    print(f"Index valid: 37 exact specification rows, {len(titles)} exact probe titles; no hosted credit from this check.")
    hosted_args = [args.results, args.readbacks, args.checkout_sha, args.run_id, args.expected_files]
    if not any(hosted_args) and not args.github_sha:
        return
    require(all(hosted_args), "Supply --results, --readbacks, --checkout-sha, --run-id and --expected-files together")
    require(re.fullmatch(r"[0-9a-f]{40}", args.checkout_sha), "Expected full checkout SHA")
    github_sha = args.github_sha or args.checkout_sha
    require(re.fullmatch(r"[0-9a-f]{40}", github_sha), "Expected full GITHUB_SHA")
    require(not args.source_ref or args.source_ref == args.checkout_sha, "Historical source and checkout must match")
    report = json.loads(args.results.read_text())
    back = json.loads(args.readbacks.read_text())
    require(back["taskId"] == index["task_id"], "Readback task mismatch")
    require(back["sourceSha"] == args.checkout_sha, "Readback checkout mismatch")
    require(back["workflowSha"] == github_sha, "Readback GITHUB_SHA mismatch")
    require(str(back["runId"]) == args.run_id, "Readback run mismatch")
    require(back["fullJourneyAcceptance"] is False and back["syntheticGeoProvider"] is True, "Boundary labels missing")
    # Earlier compositions cannot validate current source. Historical mode reads
    # their exact committed index/test/harness and explicitly withholds current credit.
    paths = [TEST, HERE / "postgres-harness.ts"]
    if "PaymentPostgresHarness" in source(TEST).decode():
        paths.append(ROOT / "tests/unit/pax-qa-20261009/payment-postgres-harness.ts")
    for path in paths:
        content = subprocess.check_output(["git", "show", f"{args.checkout_sha}:{path.relative_to(ROOT)}"], cwd=ROOT)
        require(content == source(path), f"Hosted/selected source mismatch: {path.name}")
    metadata = back["databaseMetadata"]
    require(str(metadata["postgres_version"]).startswith("16."), "Expected PostgreSQL 16")
    require("POSTGIS=" in metadata["postgis_version"], "Expected active PostGIS extension")
    expected_files = args.expected_files.read_text().splitlines()
    tree_files = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", args.checkout_sha, "tests/integration/voice-customer-service/"], cwd=ROOT, text=True).splitlines()
    expected_glob = {p for p in tree_files if fnmatch.fnmatchcase(p, "tests/integration/voice-customer-service/*r03-*.integration.test.ts") and p.count("/") == 3}
    require(len(expected_files) == len(set(expected_files)) and set(expected_files) == expected_glob, "R03 glob files missing/duplicate/excluded")
    suites = report["testResults"]
    actual_files = []
    for suite in suites:
        matches = [path for path in expected_files if suite["name"] == path or suite["name"].endswith("/" + path)]
        require(len(matches) == 1, "Unexpected/missing R03 suite file")
        require(suite["assertionResults"], f"Empty R03 suite: {matches[0]}")
        actual_files.extend(matches)
        print(f"{matches[0]}: {dict(sorted(Counter(a['status'] for a in suite['assertionResults']).items()))}")
    require(len(actual_files) == len(expected_files) and set(actual_files) == set(expected_files), "R03 result file set mismatch")
    own = [suite for suite, path in zip(suites, actual_files) if path == str(TEST.relative_to(ROOT))]
    require(len(own) == 1, "Missing or duplicate W7 suite")
    results = own[0]["assertionResults"]
    require(len(results) == len(titles) and {a["title"] for a in results} == set(titles), "W7 exact assertion identity mismatch")
    observations = back["outcomes"]
    require(len(observations) == len(titles) and {o["test"] for o in observations} == set(titles), "Missing/duplicate test readbacks")
    readbacks_by_title = {o["test"]: o["readbacks"] for o in observations}
    passed = [a for a in results if a["status"] == "passed"]
    require(all(readbacks_by_title[a["title"]] for a in passed), "Missing independent readbacks for passed probes")
    print(f"{len(passed)} W7 passed probe titles have independent readbacks; checkout={args.checkout_sha}, run={args.run_id}.")
    assertions = [a for suite in suites for a in suite["assertionResults"]]
    require(
        report.get("success") is True
        and all(suite["status"] == "passed" for suite in suites)
        and all(a["status"] == "passed" for a in assertions),
        "Full R03 gate failed: report contains failed/skipped/pending/todo results.",
    )
    # afterEach can see provisional states; JSON reporter is final status authority.
    print(f"Hosted components verified: {len(results)} passed, zero skipped; checkout={args.checkout_sha}, run={args.run_id}.")
    if args.source_ref:
        print("Historical checkout only; NO credit to current source or newly added probes.")
    print("Case limits still apply; this does not promote any full VA case, F4, D2 or D3.")


if __name__ == "__main__":
    main()
