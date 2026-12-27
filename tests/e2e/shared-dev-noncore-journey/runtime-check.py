"""Bind the five shared dev services this run uses, before and after it.

Read-only. "before" stops on any difference. "after" first writes what it
found, so the receipt shows the change, and then fails.
"""
import argparse
import json
import os
import pathlib
import re
import subprocess
import urllib.parse

PROJECT = "drts-dev-devcc-20260825"
REGION = "us-central1"
SERVICES = {
    "api": "drts-dev-api",
    "admin": "drts-dev-platform-admin-web",
    "ops": "drts-dev-ops-console-web",
    "partner": "drts-dev-partner-booking-web",
    "tenant": "drts-dev-tenant-console-web",
}
DIRECTORY = pathlib.Path(".artifacts/shared-dev-noncore-journey")
# Default in apps/api owned-mobility.service.ts when the variable is absent.
DEFAULT_LEAD_MINUTES = 15


class RuntimeCheckError(RuntimeError):
    """Its text holds a role and a fixed reason, never service metadata."""


def environment(value):
    container = value["spec"]["template"]["spec"]["containers"][0]
    return {item["name"]: item.get("value") for item in container.get("env", [])}


def read_service(role, value):
    """The revision, source and origin that serve this role now."""
    status = value["status"]
    revision = status.get("latestReadyRevisionName")
    if not revision or revision != status.get("latestCreatedRevisionName"):
        raise RuntimeCheckError(f"{role}: ROLLOUT_NOT_STABLE")
    serving = [
        target
        for target in status.get("traffic") or []
        # A tagged revision without traffic does not serve the canonical URL.
        if target.get("percent")
    ]
    if any(target.get("revisionName") != revision for target in serving):
        raise RuntimeCheckError(f"{role}: TRAFFIC_ON_OTHER_REVISION")
    if sum(target["percent"] for target in serving) != 100:
        raise RuntimeCheckError(f"{role}: TRAFFIC_NOT_COMPLETE")
    url = urllib.parse.urlsplit(status["url"])
    if (
        url.scheme != "https"
        or not (url.hostname or "").endswith(".run.app")
        or url.netloc != url.hostname
        or url.query
        or url.fragment
        or url.path not in ("", "/")
    ):
        raise RuntimeCheckError(f"{role}: ORIGIN_INVALID")
    return {
        "service": SERVICES[role],
        "revision": revision,
        "sha": environment(value).get("DRTS_CANDIDATE_SHA") or "",
        "origin": f"https://{url.netloc}",
    }


def lead_minutes(api_service):
    value = environment(api_service).get("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES")
    if value is None:
        return DEFAULT_LEAD_MINUTES
    if not re.fullmatch(r"[0-9]{1,4}", value):
        raise RuntimeCheckError("api: LEAD_TIME_INVALID")
    return int(value)


def describe(service, run=subprocess.run):
    result = run(
        ["gcloud", "run", "services", "describe", service,
         f"--project={PROJECT}", f"--region={REGION}", "--format=json"],
        capture_output=True, timeout=45, check=False,
    )
    if result.returncode:
        raise RuntimeCheckError(f"{service}: METADATA_UNAVAILABLE")
    return json.loads(result.stdout)


def collect(run=subprocess.run):
    values = {role: describe(name, run) for role, name in SERVICES.items()}
    rows = {role: read_service(role, value) for role, value in values.items()}
    return rows, lead_minutes(values["api"])


def problems(rows, expected, before=None):
    found = [f"{role}: SHA_DIFFERS" for role in rows if rows[role]["sha"] != expected]
    if before is not None:
        found += [f"{role}: CHANGED_DURING_RUN" for role in SERVICES
                  if before.get(role) != rows.get(role)]
    return found


def main(argv=None, run=subprocess.run):
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", choices=["before", "after"], required=True)
    phase = parser.parse_args(argv).phase
    expected = os.environ.get("EXPECTED_RUNTIME_SHA", "")
    if not re.fullmatch(r"[a-f0-9]{40}", expected):
        raise RuntimeCheckError("run: FULL_RUNTIME_SHA_REQUIRED")
    if (os.environ.get("DEV_GCP_PROJECT_ID"), os.environ.get("DEV_GCP_REGION")) != (
        PROJECT, REGION
    ):
        raise RuntimeCheckError("run: FIXED_DEV_TARGET_REQUIRED")
    rows, lead = collect(run)
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    (DIRECTORY / f"runtime-{phase}.json").write_text(json.dumps(rows, indent=2) + "\n")
    before = None
    if phase == "after":
        try:
            before = json.loads((DIRECTORY / "runtime-before.json").read_text())
        except (OSError, ValueError):
            raise RuntimeCheckError("run: BEFORE_SNAPSHOT_MISSING") from None
    found = problems(rows, expected, before)
    for problem in found:
        print(f"[noncore] {problem}")
    if found:
        return 1
    if phase == "before" and os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            for role, row in rows.items():
                output.write(f"{role}_origin={row['origin']}\n")
            output.write(f"lead_minutes={lead}\n")
    print(f"[noncore] runtime {phase} matches {expected}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeCheckError as error:
        print(f"[noncore] {error}")
        raise SystemExit(1) from None
