"""Fetch only this unique job's structured report, never unfiltered output."""
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import time

env = os.environ
query = (
    'resource.type="cloud_run_job" AND '
    f'resource.labels.job_name="{env["JOB"]}" AND '
    f'resource.labels.location="{env["REGION"]}" AND '
    'jsonPayload.sim_channel="full_booking"'
)
for attempt in range(7):
    result = subprocess.run(
        ["gcloud", "logging", "read", query, "--project", env["PROJECT"],
         "--format=json", "--limit=2", "--freshness=1h"],
        stdout=subprocess.PIPE, check=True, timeout=30,
    )
    entries = json.loads(result.stdout)
    if entries:
        break
    # Bounded backoff for Cloud Logging ingestion after job termination.
    time.sleep(2 ** attempt)
if len(entries) != 1:
    sys.exit("Missing or duplicate full booking receipt")
report = entries[0]["jsonPayload"]
if (report.get("candidate_sha") != env["CANDIDATE_SHA"]
        or report.get("run_id") != env["GITHUB_RUN_ID"]):
    sys.exit("Receipt identity mismatch")
Path(sys.argv[1]).write_text(json.dumps(report, indent=2) + "\n")
if report.get("mode") != "full_booking":
    # It places no call, so it can never stand for a booking or a refusal.
    sys.exit("Diagnostic transcription probe only, not an acceptance result. See sanitized receipt.")
calls = report.get("calls", [])
if (report.get("unauthorized_mutation_observed") is True
        or any(isinstance(c, dict) and c.get("unauthorized_mutation") is True for c in calls)):
    sys.exit("Unauthorized mutation detected. See sanitized receipt.")
caller = report.get("caller", {})
checks = caller.get("voices", {}).get("A", {}).get("checks", {})
branches = {
    "b02_request", "pickup", "dropoff", "route", "party", "b02_timing",
    "contact", "repeat", "affirm", "confirm", "reject", "pardon",
    "b03_request", "b03_timing", "c01_request", "b04_cancel", "phone",
}
if (caller.get("synthesizer") != "sherpa-onnx-kokoro-multi-lang-v1_1"
        or not re.fullmatch(r"[a-f0-9]{64}", caller.get("model_sha256", ""))
        or set(checks) != branches or not all(value is True for value in checks.values())):
    sys.exit("Caller verification failed. See sanitized receipt.")
if (report.get("passed") is not True
        or report.get("stage") == "deadline"
        or report.get("calls_complete") is False
        or report.get("run_micros") is None
        or [c.get("scenario") for c in calls] != ["B02", "B03", "C01-B04"]
        or any(c.get("passed") is not True or c.get("media_path") != "ari_loopback"
               or c.get("recovered") is True
               or c.get("first_readback_correct") is False
               or bool(c.get("diagnostics", {}).get("unclosed"))
               or c.get("candidate_sha") != env["CANDIDATE_SHA"] for c in calls)):
    sys.exit("Scheduled booking, change or cancellation verification failed. See sanitized receipt.")
