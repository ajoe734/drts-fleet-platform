#!/usr/bin/env python3
"""Project bounded Cloud Run request and instance start windows. No product calls."""

import argparse
from datetime import datetime, timedelta
from ipaddress import ip_address, IPv6Address
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
from urllib.parse import urlsplit


PROJECT = "drts-dev-devcc-20260825"
REGION = "us-central1"
SERVICES = {
    "api": "drts-dev-api",
    "passenger": "drts-dev-passenger-app-web",
    "ops": "drts-dev-ops-console-web",
    "admin": "drts-dev-platform-admin-web",
}
REQUESTS = f"projects/{PROJECT}/logs/run.googleapis.com%2Frequests"
SYSTEM = f"projects/{PROJECT}/logs/run.googleapis.com%2Fvarlog%2Fsystem"
START_PREFIX = "Starting new instance."
MAX_ROWS = 2000
MAX_WINDOWS = 6
MAX_DURATION = timedelta(minutes=3)

# Only known literals or templates can leave the process, even for apparently
# innocuous slugs. Unknown paths may contain names, tokens or phone numbers.
PATHS = frozenset("""
/ /dashboard /health /api/health /api/identity/context /api/auth/session
/api/auth/token /api/auth/sessions/revoke /api/orders /api/dispatch/tasks
/api/driver/tasks /api/regulatory-registry/vehicles /api/regulatory-registry/drivers
/api/shift-attendance/shifts /api/incidents /api/maintenance /api/reports/jobs
/api/operational-observability /api/complaints /api/forwarder/orders
/api/ops/dispatch-events /api/ops/review-demo/prepare /api/ops/review-demo/config
/api/internal/scheduled-tasks/mail-outbox/drain
/api/internal/scheduled-tasks/approval-timeout-reminders/run
/api/internal/scheduled-tasks/regulatory-expiry/run
/api/internal/scheduled-tasks/driver-onboarding-notifications/drain
/api/passenger-app/review-demo/otp /api/passenger-app/review-demo/config
/api/passenger-app/auth/otp/request /api/passenger-app/auth/otp/verify
/api/passenger-app/payment-methods /api/passenger-app/payment-methods/binding-session
/api/passenger-app/me /api/passenger-app/rides /api/passenger-app/rides/active
/api/passenger-app/booking-settings /api/passenger-app/quotes /api/passenger-app/fares
""".split())
TEMPLATES = (
    "/api/passenger-app/rides/:id", "/api/passenger-app/rides/:id/cancel",
    "/api/passenger-app/rides/:id/receipt", "/api/passenger-app/review-demo/rides/:id/record",
    "/api/orders/:id", "/api/orders/:id/cancel", "/api/dispatch/tasks/:id",
)


def route(url):
    if isinstance(url, str):
        try:
            parsed = urlsplit(url)
            if parsed.scheme in ("http", "https") and parsed.hostname:
                if parsed.path in PATHS:
                    return parsed.path
                for template in TEMPLATES:
                    if re.fullmatch(template.replace(":id", "[^/]+"), parsed.path):
                        return template
        except ValueError:
            pass
    return "OTHER"


def instant(value, *, log=False):
    fraction = r"(?:\.[0-9]{1,9})?" if log else ""
    if not isinstance(value, str) or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}" + fraction + "Z", value
    ):
        raise ValueError
    return datetime.fromisoformat(value[:-1] + "+00:00")


def validate(environ, raw):
    sha = environ.get("GITHUB_SHA", "")
    if not (len(raw) <= 8192 and re.fullmatch("[0-9a-f]{40}", sha) and sha == environ.get("EXPECTED_DEFINITION_SHA")
            and environ.get("DEV_GCP_PROJECT_ID") == PROJECT and environ.get("DEV_GCP_REGION") == REGION):
        raise ValueError
    windows = json.loads(raw)
    if not isinstance(windows, list) or not 1 <= len(windows) <= MAX_WINDOWS:
        raise ValueError
    for window in windows:
        if not isinstance(window, dict) or window.keys() != {"services", "start", "end"}:
            raise ValueError
        services = window["services"]
        if not (isinstance(services, list) and services and set(services) <= SERVICES.keys()
                and len(set(services)) == len(services)):
            raise ValueError
        if not timedelta(0) < instant(window["end"]) - instant(window["start"]) <= MAX_DURATION:
            raise ValueError
    return windows


def source_group(value, sources):
    # Never publish a stable digest of a small, enumerable address space.
    # The in-memory mapping is discarded after this one artifact.
    if not isinstance(value, str) or "%" in value:
        return None
    try:
        address = ip_address(value)
    except ValueError:
        return None
    if isinstance(address, IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if address not in sources:
        sources[address] = secrets.token_hex(12)
    return sources[address]


def response_bytes(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,19}", value):
        value = int(value)
    return value if type(value) is int and 0 <= value < 2**63 else None


def project(row, start, end, groups, sources):
    resource = row["resource"]
    labels = resource["labels"]
    service = labels["service_name"]
    timestamp = row["timestamp"]
    if not (resource["type"] == "cloud_run_revision" and labels["project_id"] == PROJECT
            and labels["location"] == REGION and service in groups
            and instant(start) <= instant(timestamp, log=True) < instant(end)):
        raise ValueError
    if row["logName"] == SYSTEM:
        message = row["textPayload"]
        if not isinstance(message, str) or not message.startswith(START_PREFIX):
            raise ValueError
        reason = re.match(r"Starting new instance\. Reason: (AUTOSCALING|DEPLOYMENT_ROLLOUT|MANUAL_OR_CUSTOMER_MIN_INSTANCE)\b", message)
        groups[service].append({"timestamp": timestamp, "instanceStart": reason[1] if reason else "UNKNOWN"})
        return
    if row["logName"] != REQUESTS or not isinstance(row["httpRequest"], dict):
        raise ValueError
    request = row["httpRequest"]
    method = request.get("requestMethod")
    status = request.get("status")
    latency = request.get("latency")
    groups[service].append({
        "timestamp": timestamp,
        "method": method if method in ("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD") else "OTHER",
        "path": route(request.get("requestUrl")),
        "responseBytes": response_bytes(request.get("responseSize")),
        "sourceGroup": source_group(request.get("remoteIp"), sources),
        "status": status if type(status) is int and 100 <= status <= 599 else None,
        "latency": latency if isinstance(latency, str) and re.fullmatch(r"[0-9]{1,4}(?:\.[0-9]{1,9})?s", latency) else None,
    })


def read_window(services, start, end, sources):
    groups = {SERVICES[name]: [] for name in services}
    selector = " OR ".join(f'resource.labels.service_name="{name}"' for name in groups)
    query = (
        'resource.type="cloud_run_revision" '
        f'AND resource.labels.project_id="{PROJECT}" AND resource.labels.location="{REGION}" '
        f'AND ({selector}) AND timestamp>="{start}" AND timestamp<"{end}" '
        f'AND (logName="{REQUESTS}" OR (logName="{SYSTEM}" AND textPayload=~"^Starting new instance[.]"))'
    )
    result = subprocess.run(
        ["gcloud", "logging", "read", query, "--project", PROJECT, "--order=asc",
         "--limit", str(MAX_ROWS + 1), "--format=json", "--quiet"],
        capture_output=True, timeout=75, check=True,
    )
    if len(result.stdout) > 8 * 1024 * 1024:
        raise ValueError
    rows = json.loads(result.stdout)
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        raise ValueError
    for row in rows:
        project(row, start, end, groups, sources)
    return {"start": start, "end": end, "services": groups}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        windows = validate(os.environ, sys.stdin.read(8193))
        if not args.check:
            sources = {}
            snapshots = [read_window(**window, sources=sources) for window in windows]
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(snapshots, indent=2) + "\n")
    except (ValueError, TypeError, KeyError, RecursionError, OSError, subprocess.SubprocessError):
        # Exceptions can carry raw URLs, payloads, stderr or untrusted inputs.
        print("Invalid target/window or incomplete Cloud Logging read.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
