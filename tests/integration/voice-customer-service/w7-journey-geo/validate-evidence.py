#!/usr/bin/env python3
"""Check traceability, optionally verify hosted component results (never full VA pass)."""
import argparse
import ast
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
W7 = str(TEST.relative_to(ROOT))
# Same pattern as the VOICE-R03 step in .github/workflows/ci-integ.yml.
R03_GLOB = "tests/integration/voice-customer-service/*r03-*.integration.test.ts"
READBACKS = "passed_with_independent_readbacks"
ASSERTIONS = "hosted_assertions_passed"
# Runs before the r03_runs ledger, oldest first. Only journey-geo probes cite them,
# as "passed" or "failed". Those probes always write readbacks.
EARLIER_RUNS = (
    "hosted_r03_original_20",
    "hosted_r03_repaired_25",
    "hosted_r03_cancellation_diagnostic_25",
    "hosted_r03_cancellation_repair_25",
    "hosted_r03_receipt_repair_25",
    "hosted_r03_confirmation_rollback_25",
)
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


def is_r03(path):
    # Unlike fnmatch, * in the workflow's shell pattern never crosses a slash.
    return fnmatch.fnmatchcase(path, R03_GLOB) and path.count("/") == R03_GLOB.count("/")


# A Prettier-formatted `it("title",`, `it.each(rows)("title",` or
# `it.skipIf(condition)("title",`. skip, todo and commented-out tests do not match.
DECLARATION = re.compile(
    r"""^(?P<indent>[ ]*)it
    (?:\.(?:each|skipIf)\b(?:[^\n]*|.*?\n(?P=indent)(?=\S)[^\n]*)\))?
    \(\s*(?P<title>"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')
    (?:\s*\+\s*(?P<variable>\w+))?\s*,""",
    re.M | re.S | re.X,
)


def titles_in(code):
    """List the titles as written; it.each keeps its %s or $name template."""
    code = re.sub(r"^\s*/\*.*?\*/", "", code, flags=re.M | re.S)
    found = []
    for match in DECLARATION.finditer(code):
        title, name = ast.literal_eval(match["title"]), match["variable"]
        if name is None:
            found.append(title)
            continue
        loops = re.findall(rf"for \(const {name} of \[([^\]]*)\]", code[: match.start()])
        found += [title + value for value in re.findall(r'"([^"]*)"', loops[-1] if loops else "")]
    return found


def declared_titles(source, path):
    """Titles in an R03 file, plus those its imported helpers register for it."""
    code = source(ROOT / path).decode()
    titles = titles_in(code)
    for names, target in re.findall(r'^import \{([^}]*)\} from "\./([^"]+)";', code, re.M):
        for name in re.findall(r"\w+", names):
            if re.search(rf"^ *{name}\(", code, re.M):
                helper = source(HERE.parent / f"{target}.ts").decode()
                body = re.search(rf"^export function {name}\(.*?^\}}", helper, re.M | re.S)
                titles += titles_in(body[0]) if body else []
    return titles


def reported_titles(title, declared, reported):
    """Reporter titles of one declared title; a template matches each of its rows."""
    if title in reported or not re.search(r"%\w|\$\w", title):
        return [name for name in reported if name == title]
    row = "(?s:.+)".join(re.escape(part) for part in re.split(r"%\w|\$[\w.]+", title))
    return [name for name in reported if name not in declared and re.fullmatch(row, name)]


def imported_test_code(source, paths):
    """The given files and the test helpers they import, directly or not."""
    seen, queue = set(), list(paths)
    while queue:
        path = queue.pop()
        if path in seen:
            continue
        seen.add(path)
        for target in re.findall(r'from "(\.[^"]+)"', source(path).decode()):
            helper = (path.parent / f"{target}.ts").resolve()
            if helper.is_relative_to(ROOT / "tests") and helper.is_file():
                queue.append(helper)
    return sorted(seen)


def check_labels(rows, runs):
    """A hosted label needs a clean recorded run, and readbacks need their file."""
    for row in rows:
        weakest = set() if row["tests"] else {None}
        for ref in row["tests"]:
            keys = [key for key in ref if key not in {"path", "title"}]
            earlier = EARLIER_RUNS if ref["path"] == W7 else ()
            require(set(keys) <= {*runs, *earlier}, f"Hosted run is not in the ledger: {ref['title']}")
            claims = [(ref[key], runs[key]) for key in runs if key in ref]
            for label, run in claims:
                require(label in {READBACKS, ASSERTIONS}, f"Unknown hosted label: {label!r}")
                totals = run["totals"]
                require(
                    totals["passed"] == totals["tests"] > 0 and not totals["failed"] and not totals["skipped"],
                    "Run record is not a clean pass",
                )
                entry = run["cited_tests"].get(ref["path"], {}).get(ref["title"])
                require(entry and entry["reported"] > 0, f"Test is not in the run record: {ref['title']}")
                require(label == ASSERTIONS or entry.get("readback_file") in run["files"], f"No readback file: {ref['title']}")
            # The latest result counts. A citation without one gives no hosted credit.
            latest = [ref[key] for key in earlier if key in ref][-1:]
            weakest.add(claims[-1][0] if claims else READBACKS if latest == ["passed"] else None)
        allowed = {None: set(), ASSERTIONS: {ASSERTIONS}, READBACKS: {ASSERTIONS, READBACKS}}
        for field in ("probe_status", "assertions_execution_status"):
            require(
                "pass" not in str(row.get(field)) or all(row[field] in allowed[label] for label in weakest),
                f"Case label exceeds its weakest cited test: {row['case_id']}",
            )


def check_citations(index, runs, args, github_sha, declared, reported):
    """Tie every citation to the report and, for a recorded run, to its raw files."""
    key = next((key for key, run in runs.items() if str(run["run_id"]) == args.run_id), None)
    folder, run = args.results.parent, runs.get(key)
    if run:
        require((run["checkout_sha"], run["github_sha"]) == (args.checkout_sha, github_sha), "Run record SHA mismatch")
        raw = {folder / name: file["sha256"] for name, file in run["files"].items()}
        for path in {*raw, args.results, args.expected_files, args.readbacks}:
            require(path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == raw.get(path), f"Artifact digest mismatch: {path}")
    cited = {(ref["path"], ref["title"]): ref.get(key) for row in index["cases"] for ref in row["tests"]}
    total = 0
    for (path, title), label in cited.items():
        names = reported_titles(title, declared[path], reported[path])
        require(names, f"Cited test missing from hosted results: {title}")
        total += len(names)
        if label is None:
            continue
        entry = run["cited_tests"][path][title]
        require(entry["reported"] == len(names), f"Reported count mismatch: {title}")
        if label == READBACKS:
            check_readbacks(folder / entry["readback_file"], names, args)
    print(f"{len(cited)} cited R03 titles in {len({path for path, _ in cited})} files matched {total} reported results; ledger run: {key or 'none'}.")


def check_readbacks(path, names, args):
    data = json.loads(path.read_text())
    version = data.get("candidate_version", data)
    require(
        version["sourceSha"] == args.checkout_sha and str(version["runId"]) == args.run_id,
        f"Readback identity mismatch: {path.name}",
    )
    # The rebook suite writes one file for each test instead of a list.
    rows = {item["test"]: item["readbacks"] for item in data.get("outcomes", [])}
    if "outcomes" not in data:
        rows[data["test"]] = data.get("trace") or data.get("domain_workflow_trace")
    require(all(rows.get(name) for name in names), f"Missing independent readbacks: {path.name}")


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
        require(path.is_file(), f"Missing test source: {path.relative_to(ROOT)}")
        return path.read_bytes()

    index = json.loads(source(HERE / "case-index.json"))
    spec_bytes = source(ROOT / index["spec_path"])
    require(hashlib.sha256(spec_bytes).hexdigest() == index["spec_sha256"], "Spec digest changed")
    spec = {c["case_id"]: c for c in json.loads(spec_bytes)["cases"]}
    rows = index["cases"]
    require(len(rows) == len(EXPECTED) == 37, "Expected exactly 37 cases")
    require({c["case_id"] for c in rows} == EXPECTED, "Case identities missing/duplicated/unexpected")
    titles = declared_titles(source, W7)
    declared = {W7: titles}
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
            path = ref["path"]
            require(is_r03(path), f"Unexpected test source: {path}")
            if path not in declared:
                declared[path] = declared_titles(source, path)
            require(declared[path].count(ref["title"]) == 1, f"Missing exact test title: {ref['title']}")
            if path == W7:
                linked.add(ref["title"])
        require(len({(ref["path"], ref["title"]) for ref in row["tests"]}) == len(row["tests"]), f"Duplicate citation: {row['case_id']}")
        require(bool(row["tests"]) == bool(row["assertions"]), "Assertions need an executable probe")
    require(linked == set(titles), "Unindexed probes")
    runs = json.loads(source(HERE / "hosted-evidence.json")).get("r03_runs", {})
    check_labels(rows, runs)
    print(f"Index valid: 37 exact specification rows, {len(titles)} exact probe titles; no hosted credit from this check.")
    others = {(ref["path"], ref["title"]) for row in rows for ref in row["tests"]} - {(W7, title) for title in titles}
    if others:
        print(f"Also cited: {len(others)} exact titles in {len({path for path, _ in others})} other R03 files.")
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
    for path in imported_test_code(source, [ROOT / path for path in declared]):
        content = subprocess.check_output(["git", "show", f"{args.checkout_sha}:{path.relative_to(ROOT)}"], cwd=ROOT)
        require(content == source(path), f"Hosted/selected source mismatch: {path.name}")
    metadata = back["databaseMetadata"]
    require(str(metadata["postgres_version"]).startswith("16."), "Expected PostgreSQL 16")
    require("POSTGIS=" in metadata["postgis_version"], "Expected active PostGIS extension")
    expected_files = args.expected_files.read_text().splitlines()
    tree_files = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", args.checkout_sha, "tests/integration/voice-customer-service/"], cwd=ROOT, text=True).splitlines()
    expected_glob = {p for p in tree_files if is_r03(p)}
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
    own = [suite for suite, path in zip(suites, actual_files) if path == W7]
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
    if runs or others:
        reported = {path: [a["title"] for a in suite["assertionResults"]] for suite, path in zip(suites, actual_files)}
        check_citations(index, runs, args, github_sha, declared, reported)
    # afterEach can see provisional states; JSON reporter is final status authority.
    print(f"Hosted components verified: {len(results)} passed, zero skipped; checkout={args.checkout_sha}, run={args.run_id}.")
    if args.source_ref:
        print("Historical checkout only; NO credit to current source or newly added probes.")
    print("Case limits still apply; this does not promote any full VA case, F4, D2 or D3.")


if __name__ == "__main__":
    main()
