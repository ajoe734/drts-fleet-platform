"""Exercise the real CLI and artifact with only the Cloud Logging process mocked."""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "operations/verification/read-dev-request-latency.py"
SPEC = importlib.util.spec_from_file_location("latency", SOURCE)
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
ENV = {
    "DEV_GCP_PROJECT_ID": reader.PROJECT, "DEV_GCP_REGION": reader.REGION,
    "GITHUB_SHA": "a" * 40, "EXPECTED_DEFINITION_SHA": "a" * 40,
}
WINDOW = {"services": ["api", "ops"], "start": "2027-01-02T00:06:00Z", "end": "2027-01-02T00:09:00Z"}
TIME = "2027-01-02T00:07:35.123456789Z"
PRIVATE = "private-0987654321-person@example.test"


def request(path="/api/passenger-app/review-demo/otp", **fields):
    return {
        "resource": {"type": "cloud_run_revision", "labels": {
            "project_id": reader.PROJECT, "location": reader.REGION, "service_name": "drts-dev-api",
            "revision_name": PRIVATE,
        }},
        "logName": reader.REQUESTS, "timestamp": TIME, "trace": PRIVATE,
        "labels": {"instanceId": PRIVATE}, "textPayload": "Bearer " + PRIVATE,
        "jsonPayload": {"message": PRIVATE},
        "httpRequest": {
            "requestMethod": "POST", "status": 200, "latency": "15.000123456s",
            "requestUrl": f"https://user:password@example.test{path}?token={PRIVATE}#fragment",
            "remoteIp": "192.0.2.42", "referer": PRIVATE, "userAgent": PRIVATE, **fields,
        },
    }


class LatencyTest(unittest.TestCase):
    def invoke(self, rows=(), windows=None, env=ENV, error=None, check=False, success=True):
        stdin = json.dumps([WINDOW] if windows is None else windows)
        out = StringIO()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "windows.json"
            argv = [str(SOURCE)] + (["--check"] if check else ["--output", str(path)])
            with patch.dict("os.environ", env, clear=True), patch("sys.argv", argv), \
                    patch("sys.stdin", StringIO(stdin)), redirect_stdout(out), redirect_stderr(out), \
                    patch.object(subprocess, "run", side_effect=error, return_value=subprocess.CompletedProcess(
                        [], 0, json.dumps(rows).encode(), PRIVATE.encode())) as port:
                result = reader.main()
            self.assertEqual(result, 0 if success else 1)
            self.assertEqual(path.exists(), success and not check)
            artifact = path.read_text() if path.exists() else "null"
            for value in (PRIVATE, "password", "Bearer", "token=", "192.0.2.42", "fragment", "example.test"):
                self.assertNotIn(value, out.getvalue() + artifact)
            return port, json.loads(artifact)

    def test_read_only_command_and_closed_output(self):
        start = request()
        start["logName"] = reader.SYSTEM
        start["resource"]["labels"]["service_name"] = "drts-dev-ops-console-web"
        start["textPayload"] = "Starting new instance. Reason: AUTOSCALING - " + PRIVATE
        rows = [request(), request(f"/api/passenger-app/rides/{PRIVATE}/cancel"),
                request("/unknown/王小明/%2Fcredential", requestMethod=PRIVATE, status=PRIVATE, latency=PRIVATE),
                request(requestUrl="https://[" + PRIVATE, status=True), start]
        port, data = self.invoke(rows)
        port.assert_called_once()
        args, kwargs = port.call_args
        self.assertEqual(args[0][:3], ["gcloud", "logging", "read"])
        self.assertEqual(args[0][4:], ["--project", reader.PROJECT, "--order=asc", "--limit",
                                      "2001", "--format=json", "--quiet"])
        self.assertEqual(kwargs, {"check": True, "capture_output": True, "timeout": 75})
        for value in (reader.REQUESTS, reader.SYSTEM, reader.REGION, reader.PROJECT, "drts-dev-api",
                      "drts-dev-ops-console-web", WINDOW["start"], WINDOW["end"], "Starting new instance"):
            self.assertIn(value, args[0][3])
        self.assertNotIn("stdout", args[0][3])
        group = data[0]["services"]["drts-dev-api"][0]["sourceGroup"]
        self.assertRegex(group, r"^[0-9a-f]{24}$")
        expected = {"timestamp": TIME, "method": "POST", "path": "/api/passenger-app/review-demo/otp",
                    "status": 200, "latency": "15.000123456s", "sourceGroup": group, "responseBytes": None}
        self.assertEqual(data, [{**WINDOW, "services": {
            "drts-dev-api": [
                expected, {**expected, "path": "/api/passenger-app/rides/:id/cancel"},
                {**expected, "method": "OTHER", "path": "OTHER", "status": None, "latency": None},
                {**expected, "path": "OTHER", "status": None},
            ],
            "drts-dev-ops-console-web": [{"timestamp": TIME, "instanceStart": "AUTOSCALING"}],
        }}])

    def test_group_only_within_one_invocation_across_services_and_windows(self):
        other = request(remoteIp="::ffff:192.0.2.42", responseSize=0)
        other["resource"]["labels"]["service_name"] = "drts-dev-ops-console-web"
        rows = [request(responseSize="13370000"), other, request(remoteIp="2001:db8::2", responseSize=501),
                request(remoteIp="2001:0db8:0:0:0:0:0:2")]
        _, (first, second) = self.invoke(rows, windows=[WINDOW, WINDOW])
        self.assertEqual(first, second)
        a, b, c = first["services"]["drts-dev-api"]
        d, = first["services"]["drts-dev-ops-console-web"]
        self.assertEqual([r["responseBytes"] for r in (a, b, c, d)], [13370000, 501, None, 0])
        self.assertEqual(a["sourceGroup"], d["sourceGroup"])
        self.assertEqual(b["sourceGroup"], c["sourceGroup"])
        self.assertNotEqual(a["sourceGroup"], b["sourceGroup"])
        self.assertNotIn("2001:", json.dumps(first))
        again = self.invoke(rows)[1][0]["services"]["drts-dev-api"]
        self.assertNotEqual(again[0]["sourceGroup"], a["sourceGroup"])

    def test_unknown_sources_and_invalid_byte_counts_are_not_echoed_or_grouped(self):
        invalid = [None, True, -1, 2**63, "1.2", "-1", "1\n", "９", PRIVATE, [1], {"a": 1}]
        rows = [request(remoteIp=value, responseSize=value) for value in invalid]
        rows.append(request(remoteIp="fe80::1%" + PRIVATE, responseSize="9" * 5000))
        for result in self.invoke(rows)[1][0]["services"]["drts-dev-api"]:
            self.assertIsNone(result["responseBytes"])
            self.assertIsNone(result["sourceGroup"])

    def test_all_windows_and_target_validated_before_any_read(self):
        self.invoke(check=True)[0].assert_not_called()
        for key in ENV:
            self.invoke(env={**ENV, key: PRIVATE}, success=False)[0].assert_not_called()
        for changes in ({"services": []}, {"services": ['api" OR ' + PRIVATE]}, {"services": ["prod"]},
                        {"start": WINDOW["end"]}, {"start": "2027-01-02T00:05:59Z"},
                        {"end": "2027-01-02T00:08:00+01:00"}, {"end": WINDOW["end"] + PRIVATE},
                        {"start": "2027-02-30T00:06:00Z"}, {"extra": PRIVATE}):
            self.invoke(windows=[WINDOW, {**WINDOW, **changes}], success=False)[0].assert_not_called()
        self.invoke(windows=[WINDOW] * 7, success=False)[0].assert_not_called()

    def test_refuse_scope_drift_untrusted_timestamps_and_truncation(self):
        for field in ("service_name", "location", "project_id"):
            row = request()
            row["resource"]["labels"][field] = PRIVATE
            self.invoke([row], success=False)
        for changes in ({"logName": reader.SYSTEM}, {"logName": PRIVATE}, {"timestamp": TIME + PRIVATE},
                        {"timestamp": WINDOW["end"]}, {"timestamp": "2027-01-02T00:05:59.999999999Z"}):
            self.invoke([{**request(), **changes}], success=False)
        self.invoke([request()] * 2001, success=False)
        self.assertEqual(self.invoke([])[1][0]["services"]["drts-dev-api"], [])

    def test_never_print_subprocess_diagnostics(self):
        for error in (subprocess.CalledProcessError(1, PRIVATE, output=PRIVATE, stderr=PRIVATE),
                      subprocess.TimeoutExpired(PRIVATE, 75, output=PRIVATE), OSError(PRIVATE)):
            self.invoke(error=error, success=False)

    def test_only_explicit_dispatch_and_pre_auth_validation(self):
        workflow = (ROOT / ".github/workflows/ci-integ.yml").read_text()
        job = workflow.split("\n  readonly-dev-request-latency:\n", 1)[1].split("\n\n", 1)[0]
        self.assertIn("if: github.event_name == 'workflow_dispatch' && inputs.readonly_dev_request_latency != ''", job)
        self.assertIn("persist-credentials: false", job)
        self.assertLess(job.index("git rev-parse HEAD"), job.index("--check"))
        self.assertLess(job.index("--check"), job.index("google-github-actions/auth@"))
        self.assertIn("path: .artifacts/dev-request-latency/windows.json\n", job)
        self.assertNotIn("always()", job)
        self.assertNotIn("gcloud run", job)
        self.assertIn("python3 -m unittest tools/ci/test_read_dev_request_latency.py", workflow)
