"""Offline tests of the shared dev airport/Travel runtime check."""
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import tempfile
import types
import unittest
from unittest import mock

SOURCE = (
    pathlib.Path(__file__).resolve().parents[3]
    / "tests/e2e/shared-dev-noncore-journey/runtime-check.py"
)
spec = importlib.util.spec_from_file_location("noncore_runtime_check", SOURCE)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

SHA = "a" * 40
OTHER = "b" * 40
LEAD = "SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES"


def service(name, sha=SHA, revision="00001", **env):
    values = {"DRTS_CANDIDATE_SHA": sha, "FAKE_SECRET": "fake-secret-value", **env}
    return {
        "spec": {"template": {"spec": {"containers": [
            {"env": [{"name": key, "value": value} for key, value in values.items()]}
        ]}}},
        "status": {
            "latestReadyRevisionName": f"{name}-{revision}",
            "latestCreatedRevisionName": f"{name}-{revision}",
            "traffic": [
                {"revisionName": f"{name}-{revision}", "percent": 100},
                {"revisionName": f"{name}-00000", "tag": "old"},
            ],
            "url": f"https://{name}-fake-uc.a.run.app",
        },
    }


def deployed(**env):
    values = {name: service(name) for name in check.SERVICES.values()}
    values["drts-dev-api"] = service("drts-dev-api", **{LEAD: "1", **env})
    return values


class RuntimeCheckTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = pathlib.Path(temporary.name)
        self.output = self.directory / "github-output"
        previous = os.getcwd()
        os.chdir(self.directory)
        self.addCleanup(os.chdir, previous)
        environment = mock.patch.dict(os.environ, {
            "EXPECTED_RUNTIME_SHA": SHA,
            "DEV_GCP_PROJECT_ID": "drts-dev-devcc-20260825",
            "DEV_GCP_REGION": "us-central1",
            "GITHUB_OUTPUT": str(self.output),
        })
        environment.start()
        self.addCleanup(environment.stop)
        self.commands = []

    def run_phase(self, phase, services):
        def run(command, **_options):
            self.commands.append(command)
            value = services.get(command[4])
            return types.SimpleNamespace(
                returncode=0 if value else 1,
                stdout=json.dumps(value).encode(),
                stderr=b"fake-secret-value",
            )

        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            status = check.main(["--phase", phase], run)
        self.assertNotIn("fake-secret-value", log.getvalue())
        return status, log.getvalue()

    def saved(self, phase):
        path = check.DIRECTORY / f"runtime-{phase}.json"
        return json.loads(path.read_text())

    def test_binds_the_five_services_this_journey_uses(self):
        self.assertEqual(self.run_phase("before", deployed())[0], 0)
        self.assertEqual(set(self.saved("before")), {"api", "admin", "ops", "partner", "tenant"})
        self.assertEqual(self.saved("before")["partner"], {
            "service": "drts-dev-partner-booking-web",
            "revision": "drts-dev-partner-booking-web-00001",
            "sha": SHA,
            "origin": "https://drts-dev-partner-booking-web-fake-uc.a.run.app",
        })
        output = self.output.read_text().splitlines()
        self.assertIn("tenant_origin=https://drts-dev-tenant-console-web-fake-uc.a.run.app", output)
        self.assertIn("lead_minutes=1", output)
        self.assertNotIn("fake-secret-value", json.dumps(self.saved("before")))
        for command in self.commands:
            self.assertEqual(command[:4], ["gcloud", "run", "services", "describe"])

    def test_passes_twice_when_nothing_changed(self):
        self.run_phase("before", deployed())
        self.assertEqual(self.run_phase("after", deployed())[0], 0)
        self.assertEqual(self.saved("after"), self.saved("before"))

    def test_before_fails_on_any_other_version_and_gives_no_origin(self):
        for name in check.SERVICES.values():
            with self.subTest(service=name):
                services = deployed()
                services[name] = service(name, sha=OTHER, **{LEAD: "1"})
                status, log = self.run_phase("before", services)
                self.assertEqual(status, 1)
                self.assertIn("SHA_DIFFERS", log)
                self.assertFalse(self.output.exists())

    def test_after_records_the_change_and_fails(self):
        cases = {
            "another version": {"sha": OTHER, "revision": "00002"},
            "another revision of the same version": {"revision": "00002"},
        }
        for title, change in cases.items():
            with self.subTest(title):
                self.run_phase("before", deployed())
                services = deployed()
                services["drts-dev-ops-console-web"] = service(
                    "drts-dev-ops-console-web", **change)
                status, log = self.run_phase("after", services)
                self.assertEqual(status, 1)
                self.assertIn("ops: CHANGED_DURING_RUN", log)
                self.assertEqual(
                    self.saved("after")["ops"]["revision"],
                    "drts-dev-ops-console-web-00002")

    def test_after_needs_the_first_snapshot(self):
        with self.assertRaisesRegex(check.RuntimeCheckError, "BEFORE_SNAPSHOT_MISSING"):
            self.run_phase("after", deployed())

    def test_lead_time_default_and_bad_value(self):
        self.assertEqual(check.lead_minutes(service("drts-dev-api")), 15)
        with self.assertRaisesRegex(check.RuntimeCheckError, "LEAD_TIME_INVALID"):
            check.lead_minutes(service("drts-dev-api", **{LEAD: "one"}))

    def test_refuses_a_service_that_is_not_settled(self):
        def unready(value):
            value["status"]["latestCreatedRevisionName"] = "newer"

        def split(value):
            value["status"]["traffic"] = [
                {"revisionName": value["status"]["latestReadyRevisionName"], "percent": 90},
                {"revisionName": "other", "percent": 10},
            ]

        def partial(value):
            value["status"]["traffic"][0]["percent"] = 90

        def none(value):
            del value["status"]["traffic"]

        def url(address):
            return lambda value: value["status"].update(url=address)

        cases = {
            "ROLLOUT_NOT_STABLE": [unready],
            "TRAFFIC_ON_OTHER_REVISION": [split],
            "TRAFFIC_NOT_COMPLETE": [partial, none],
            "ORIGIN_INVALID": [
                url("http://api-fake.a.run.app"),
                url("https://api.example.test"),
                url("https://user@api-fake.a.run.app"),
                url("https://api-fake.a.run.app:8443"),
                url("https://api-fake.a.run.app/path"),
                url("https://api-fake.a.run.app?x=1"),
            ],
        }
        for code, changes in cases.items():
            for change in changes:
                with self.subTest(code):
                    value = service("drts-dev-api")
                    change(value)
                    with self.assertRaisesRegex(check.RuntimeCheckError, code):
                        check.read_service("api", value)

    def test_refuses_a_missing_service(self):
        services = deployed()
        del services["drts-dev-tenant-console-web"]
        with self.assertRaisesRegex(check.RuntimeCheckError, "METADATA_UNAVAILABLE"):
            self.run_phase("before", services)

    def test_refuses_a_short_version_or_another_target(self):
        for name, value, code in [
            ("EXPECTED_RUNTIME_SHA", "a" * 39, "FULL_RUNTIME_SHA_REQUIRED"),
            ("EXPECTED_RUNTIME_SHA", "", "FULL_RUNTIME_SHA_REQUIRED"),
            ("DEV_GCP_PROJECT_ID", "drts-prod", "FIXED_DEV_TARGET_REQUIRED"),
            ("DEV_GCP_REGION", "asia-east1", "FIXED_DEV_TARGET_REQUIRED"),
        ]:
            with self.subTest(name=name, value=value):
                with mock.patch.dict(os.environ, {name: value}):
                    with self.assertRaisesRegex(check.RuntimeCheckError, code):
                        self.run_phase("before", deployed())
        self.assertEqual(self.commands, [])


if __name__ == "__main__":
    unittest.main()
