#!/usr/bin/env python3
from __future__ import annotations

import argparse
import os
import subprocess
from pathlib import Path
from typing import Iterable


NON_PRODUCT_PREFIXES = (
    ".orchestrator/",
    "docs/",
    "tools/development-orchestrator/",
    "tools/task-dispatch/",
)

# Product paths that none of ci-integ's five E2E jobs reads. A diff made only
# of these (plus non-product paths) keeps every other product check: lint,
# typecheck, build, integration, and the unit suites that run the *.test.ts
# files in these same directories.
#
# On 2026-12-14, 58 of the 127 PR runs that started the E2E jobs changed
# nothing else, and their E2E jobs held 4,273 of that day's 19,450 runner
# minutes. On 2026-12-25 the workflow, API test, native device, PSP and voice
# entries were added for the same reason.
#
# Playwright configs, and test directories not listed here, keep the E2E jobs.
E2E_INERT_PREFIXES = (
    ".github/workflows/",
    "apps/api/tests/",
    "support/unblock/",
    "tests/d2/voice-customer-service/",
    "tests/e2e/driver-native-",
    "tests/e2e/pax-native-",
    "tests/e2e/pax-psp-sandbox/",
    "tests/e2e/shared-dev-second-tenant/",
    "tests/e2e/system-remediation/",
    "tests/e2e/voice-audio/",
    "tests/fixtures/voice-audio-e2e/",
    "tests/integration/",
    "tests/unit/",
)

# The two workflows that decide what a PR runs always get the full check.
CI_WORKFLOWS = (".github/workflows/ci-integ.yml", ".github/workflows/ci.yml")

# Exceptions inside the prefixes above: the E2E jobs read these, or they start
# a web app whose TypeScript project includes a test that imports them.
# test_classify_change_scope.py follows the references from the E2E jobs and
# fails, naming the missing entry, when this list falls behind.
E2E_CONSUMED_PREFIXES = (
    ".github/workflows/deploy-prod.yml",
    ".github/workflows/deploy-staging.yml",
    ".github/workflows/shared-dev-password-journey.yml",
    "apps/api/tests/integration/voice-order-fixture.ts",
    "tests/e2e/pax-psp-sandbox/ecpay-browser.ts",
    "tests/e2e/pax-psp-sandbox/evidence.ts",
    "tests/e2e/system-remediation/sr-driver-web-001/",
    "tests/e2e/system-remediation/sr-partner-notify-qa-20260917/",
    "tests/e2e/system-remediation/sr-qa-tenant-001/",
    "tests/integration/voice-customer-service/w7-local-postgres.ts",
    "tests/unit/agency-portal-business/",
    "tests/unit/enterprise-booking-quote-from-pricing-20261209/",
    "tests/unit/fleet-portal-verified-principal-canonical-caller-flow-20261015/",
    "tests/unit/pax-booking-history-20261009/",
    "tests/unit/pax-bureau-journey-coverage-20261018/",
    "tests/unit/pax-fare-quote-20261009/",
    "tests/unit/pax-live-tracking-20261017/",
    "tests/unit/pax-qa-20261009/",
    "tests/unit/pax-review-shared-order-demo-20261015/",
    "tests/unit/pax-web-booking-ui-20261009/",
    "tests/unit/pax-web-shell-20261009/",
    "tests/unit/sr-prod-full-surface-rail-20261012/",
    "tests/unit/staging-release-rail-20261130/",
    "tests/unit/system-remediation/sr-qa-dispatch-001/",
    "tests/unit/system-remediation/sr-wire-001/ui-module-loader.ts",
)


def is_non_product_path(path: str) -> bool:
    normalized = path.strip().removeprefix("./")
    return normalized.startswith(NON_PRODUCT_PREFIXES) or (
        "/" not in normalized and normalized.lower().endswith(".md")
    )


def is_orchestrator_path(path: str) -> bool:
    normalized = path.strip().removeprefix("./")
    return normalized.startswith(
        (".orchestrator/", "tools/development-orchestrator/", "tools/task-dispatch/")
    )


def is_e2e_inert_path(path: str) -> bool:
    normalized = path.strip().removeprefix("./")
    if normalized in CI_WORKFLOWS or normalized.startswith(E2E_CONSUMED_PREFIXES):
        return False
    return normalized.startswith(E2E_INERT_PREFIXES)


def classify_paths(paths: Iterable[str], *, force_full: bool = False) -> dict[str, str]:
    changed = sorted({path.strip() for path in paths if path.strip()})
    if force_full or not changed:
        return {
            "scope": "full",
            "product": "true",
            "orchestrator": "true",
            "e2e": "true",
        }

    product = any(not is_non_product_path(path) for path in changed)
    orchestrator = any(is_orchestrator_path(path) for path in changed)
    e2e = any(
        not is_non_product_path(path) and not is_e2e_inert_path(path)
        for path in changed
    )
    if product and orchestrator:
        scope = "mixed"
    elif product:
        scope = "product"
    elif orchestrator:
        scope = "tool-only"
    else:
        scope = "non-product"

    return {
        "scope": scope,
        "product": str(product).lower(),
        "orchestrator": str(orchestrator).lower(),
        "e2e": str(e2e).lower(),
    }


def changed_paths(base_sha: str, head_sha: str) -> list[str]:
    if not base_sha or not head_sha:
        return []
    # A PR owns changes since its common ancestor with the target branch.
    # Comparing the two tips also counts unrelated changes that landed on dev
    # while the candidate was under review, making a tool-only PR run product
    # CI again. Disable rename detection so moving product code into docs/tools
    # still includes the deleted product path and cannot skip its gates.
    result = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", f"{base_sha}...{head_sha}", "--"],
        check=True,
        capture_output=True,
    )
    return [path.decode("utf-8") for path in result.stdout.split(b"\0") if path]


def write_github_outputs(path: Path, outputs: dict[str, str]) -> None:
    with path.open("a", encoding="utf-8") as handle:
        for key, value in outputs.items():
            handle.write(f"{key}={value}\n")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Classify a PR diff for CI scope selection.")
    parser.add_argument("--event-name", required=True)
    parser.add_argument("--base-ref", default="")
    parser.add_argument("--base-sha", default="")
    parser.add_argument("--head-sha", default="")
    parser.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT", ""))
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    force_full = args.event_name != "pull_request" or args.base_ref != "dev"
    paths = changed_paths(args.base_sha, args.head_sha) if not force_full else []
    outputs = classify_paths(paths, force_full=force_full)

    print(f"CI scope: {outputs['scope']}")
    for path in paths:
        print(f"- {path}")
    if not args.github_output:
        raise SystemExit("GITHUB_OUTPUT is required")
    write_github_outputs(Path(args.github_output), outputs)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
