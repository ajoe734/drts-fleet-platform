"""Actual collector tests; only the external gcloud subprocess boundary is mocked."""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "readonly_metadata", ROOT / "operations/verification/read-dev-cloud-metadata.py")
collector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collector)
SHA = "8d7e14eaa8debbe967d6cf6f05359ce70e30b3c7"
DEFINITION = "03a1c98af9bddfacf3feb2b0b9b8bd00283717bf"
SECRET = "secret-must-never-enter-metadata-evidence"
TAG = SHA[:12]
RULES = collector.deploy_rules(collector.DEPLOY_WORKFLOW.read_text())
PUBLIC = {"bindings": [{"role": "roles/run.invoker", "members": ["allUsers"]}]}
FLEET = "drts-dev-fleet-partner-portal-web"
# Actual shared-dev repository settings on 2026-12-25; bank and partner booking are unset.
VARIABLES = {
    "DEV_GCP_PROJECT_ID": collector.PROJECT,
    "DEV_API_ALLOW_UNAUTHENTICATED": "true", "DEV_PLATFORM_ADMIN_ALLOW_UNAUTHENTICATED": "false",
    "DEV_OPS_CONSOLE_ALLOW_UNAUTHENTICATED": "false", "DEV_FLEET_PARTNER_PORTAL_ALLOW_UNAUTHENTICATED": "true",
    "DEV_TENANT_CONSOLE_ALLOW_UNAUTHENTICATED": "true", "DEV_ENTERPRISE_DISPATCH_ALLOW_UNAUTHENTICATED": "true",
    "DEV_CHANNEL_PARTNER_PORTAL_ALLOW_UNAUTHENTICATED": "false",
    "DEV_PASSENGER_APP_ALLOW_UNAUTHENTICATED": "true", "DEV_AGENCY_PORTAL_ALLOW_UNAUTHENTICATED": "true",
}


def external_fixture():
    documents = {}
    policies = {}
    revisions = {}
    for name in collector.SERVICES:
        scanner = name == "drts-dev-scanner"
        revision = name + ("-00045-xcv" if scanner else "-00063-unt")
        containers = [{"name": "gateway" if scanner else "app",
                       "image": f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/"
                                + ("artifact-scanner-gateway" if scanner else RULES[name]["image"])
                                + "@sha256:" + "a" * 64}]
        if scanner:
            containers[0]["env"] = [{"name": k, "value": v} for k, v in collector.SCANNER_ENV.items()]
            containers.append({"name": "clamd", "image": f"us-central1-docker.pkg.dev/{collector.PROJECT}"
                               + "/drts/artifact-scanner-clamd@sha256:" + "b" * 64})
        else:
            env = dict(collector.PROVIDERS, DRTS_CANDIDATE_SHA=SHA,
                       REMITTANCE_PROOF_SCANNER_URL="https://drts-dev-scanner-r6ykdme3wa-uc.a.run.app",
                       PRIVATE_SIGNING_SECRET=SECRET)
            containers[0]["env"] = [{"name": k, "value": v} for k, v in env.items()]
        documents[name] = {
            "metadata": {"name": name, "annotations": {"run.googleapis.com/ingress": "all"}},
            "spec": {"template": {"metadata": {"annotations": {
                "autoscaling.knative.dev/maxScale": "1"}}, "spec": {
                    "serviceAccountName": collector.SCANNER_IDENTITY if scanner else collector.RUNTIME,
                    "containerConcurrency": 1, "containers": containers}}},
            "status": {"latestReadyRevisionName": revision, "latestCreatedRevisionName": revision,
                       "conditions": [{"type": "Ready", "status": "True"}],
                       "traffic": [{"revisionName": revision, "percent": 100}],
                       "url": "https://drts-dev-scanner-r6ykdme3wa-uc.a.run.app"},
        }
        rows = []
        if name in ("drts-dev-api", "drts-dev-referral-embed-web"):
            rows = copy.deepcopy(PUBLIC["bindings"])
        elif scanner:
            rows = [{"role": "roles/run.invoker", "members": [
                "serviceAccount:" + collector.RUNTIME, "serviceAccount:" + collector.DEPLOYER]}]
        policies[name] = {"bindings": rows}
        revision_spec = copy.deepcopy(documents[name]["spec"]["template"]["spec"])
        digest = revision_spec["containers"][0]["image"]
        if not scanner:
            requested = digest.split("@")[0] + ":" + SHA[:12]
            documents[name]["spec"]["template"]["spec"]["containers"][0]["image"] = requested
            revision_spec["containers"][0]["image"] = requested
        revisions[revision] = {"metadata": {"name": revision, "labels": {"serving.knative.dev/service": name}},
                               "spec": revision_spec, "status": {"imageDigest": digest,
                               "conditions": [{"type": "Ready", "status": "True"}]}}
    return documents, policies, revisions


def execution_fixture(suffix, tag, created):
    return {"metadata": {"name": "drts-dev-migrate-" + suffix, "creationTimestamp": created,
                         "labels": {"run.googleapis.com/job": "drts-dev-migrate",
                                    "run.googleapis.com/jobGeneration": "7"}},
            "spec": {"template": {"spec": {
                "serviceAccountName": collector.RUNTIME,
                "containers": [{"image": collector.REGISTRY + "migrate:" + tag, "env": [
                    {"name": "DATABASE_URL", "valueFrom": {"secretKeyRef": {"name": SECRET}}}]}]}}},
            "status": {"completionTime": created, "succeededCount": 1, "logUri": SECRET,
                       "conditions": [{"type": "Completed", "status": "True", "message": SECRET}]}}


def log_fixture(execution, at, *lines):
    return [{"resource": {"type": "cloud_run_job", "labels": {
                "job_name": "drts-dev-migrate", "project_id": SECRET}},
             "labels": {"run.googleapis.com/execution_name": "drts-dev-migrate-" + execution},
             "timestamp": at, "textPayload": line} for line in lines]


class ReadonlyMetadataTests(unittest.TestCase):
    def setUp(self):
        self.documents, self.policies, self.revisions = external_fixture()
        spec = execution_fixture("xxxxx", TAG, None)["spec"]["template"]
        self.job = {"metadata": {"name": "drts-dev-migrate", "generation": 7},
                    "spec": {"template": {"spec": {"template": spec}}}}
        self.executions = [execution_fixture("ktcsd", TAG, "2026-12-24T10:13:40.123456Z"),
                           execution_fixture("kpl5d", "0" * 12, "2026-12-15T05:37:20Z")]
        # Message shapes come from operations/database/db-apply.sh and the 2026-12 job logs.
        self.tracked_log = (
            log_fixture("ktcsd", "2026-12-24T10:14:17.692187Z", "[skip] V0148 already applied") +
            log_fixture("kpl5d", "2026-12-15T05:38:01.461832Z", "[ok] V0148__voice_geo_call_budget.sql") +
            log_fixture("kpl5d", "2026-12-15T05:38:01.432424Z",
                        "psql:/app/infra/migrations/V0148__voice_geo_call_budget.sql:45: NOTICE: " + SECRET) +
            log_fixture("kpl5d", "2026-12-15T05:38:01.071298Z", "[apply] V0148__voice_geo_call_budget.sql"))
        self.target_log = log_fixture(
            "ktcsd", "2026-12-24T10:14:18.400913Z", "[skip] V0001 already applied",
            "[skip] V0018A already applied", "[skip] V0148 already applied", "[skip] V0152 already applied",
            "[done] migrations applied from infra/migrations", "Container called exit(0). " + SECRET)
        self.sql = {"name": "drts-dev-db", "region": "us-central1", "state": "RUNNABLE"}
        self.calls = []
        self.env = patch.dict(os.environ, {"DEV_GCP_PROJECT_ID": collector.PROJECT,
                                          "DEV_GCP_REGION": collector.REGION})
        self.env.start()
        self.addCleanup(self.env.stop)

    def supplementary(self, command, kwargs):
        """Exact read-only commands beyond the service inventory."""
        scope = ["--project", collector.PROJECT, "--region", collector.REGION, "--format=json"]
        timeout = 30
        if command[1:3] == ["run", "jobs"]:
            if command[3] == "describe":
                self.assertEqual(command[4:], ["drts-dev-migrate", *scope, "--quiet"])
                return self.job
            self.assertEqual(command[3:], ["executions", "list", "--job", "drts-dev-migrate",
                                           "--limit", "50", *scope, "--quiet"])
            return self.executions
        if command[1] == "sql":
            self.assertEqual(command[2:], ["instances", "describe", "drts-dev-db", "--project",
                                           collector.PROJECT, "--format=json(name,region,state)", "--quiet"])
            value = self.sql
        else:
            self.assertEqual(command[1:3], ["logging", "read"])
            self.assertIn('resource.labels.job_name="drts-dev-migrate"', command[3])
            self.assertIn('timestamp>="', command[3])
            timeout, value = 90, (self.target_log if "execution_name" in command[3] else self.tracked_log)
        self.assertEqual(kwargs["timeout"], timeout)
        if isinstance(value, Exception):
            raise value
        return value

    def external_run(self, command, **kwargs):
        self.calls.append(command)
        if command[1:3] not in (["run", "services"], ["run", "revisions"]):
            return subprocess.CompletedProcess(
                command, 0, stdout=json.dumps(self.supplementary(command, kwargs)), stderr=SECRET)
        self.assertEqual(command[:2], ["gcloud", "run"])
        self.assertIn(command[2], ("services", "revisions"))
        self.assertIn(command[3], ("describe", "get-iam-policy"))
        if command[2] == "revisions":
            self.assertEqual(command[3], "describe")
            self.assertIn(command[4], self.revisions)
        else:
            self.assertIn(command[4], collector.SERVICES)
        self.assertEqual(command[5:], ["--project", collector.PROJECT, "--region", collector.REGION,
                                      "--format=json", "--quiet"])
        self.assertEqual(kwargs, {"capture_output": True, "text": True, "timeout": 30, "check": True})
        source = self.revisions if command[2] == "revisions" else (
            self.documents if command[3] == "describe" else self.policies)
        return subprocess.CompletedProcess(command, 0, stdout=json.dumps(source[command[4]]), stderr=SECRET)

    def run_collector(self):
        with patch.object(collector.subprocess, "run", self.external_run):
            return collector.collect(SHA, DEFINITION)

    def rejection(self, message):
        with self.assertRaisesRegex(ValueError, message) as caught:
            self.run_collector()
        self.assertNotIn(SECRET, str(caught.exception))

    def test_actual_collector_reads_exact_inventory_and_redacts_secrets(self):
        result = self.run_collector()
        self.assertEqual(len(self.calls), 47)
        self.assertEqual([(c[2], c[3], c[4]) for c in self.calls[:42]],
                         [entry for n in collector.SERVICES for entry in (
                             ("services", "describe", n), ("services", "get-iam-policy", n),
                             ("revisions", "describe", self.documents[n]["status"]["latestReadyRevisionName"]))])
        self.assertEqual([c[1:3] for c in self.calls[42:]], [
            ["run", "jobs"], ["run", "jobs"], ["logging", "read"], ["logging", "read"], ["sql", "instances"]])
        for name, view in result["services"].items():
            self.assertEqual(view["traffic"], [{"revision": view["ready_revision"], "percent": 100}])
            self.assertEqual(view["identity"], collector.SCANNER_IDENTITY
                             if name == "drts-dev-scanner" else collector.RUNTIME)
            self.assertTrue(all("@sha256:" in image for image in view["images"].values()))
        api = result["services"]["drts-dev-api"]
        self.assertEqual(api["requested_images"]["app"],
                         f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/api:" + SHA[:12])
        self.assertEqual(api["images"]["app"],
                         f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/api@sha256:" + "a" * 64)
        self.assertEqual(set(result["services"]), set(collector.SERVICES))
        self.assertEqual(result["services"]["drts-dev-api"]["runtime_sha"], SHA)
        self.assertEqual(result["definition_sha"], DEFINITION)
        self.assertEqual(result["product_http_invocations"], 0)
        self.assertEqual(result["mutations"], 0)
        self.assertFalse(result["product_acceptance"])
        self.assertNotIn(SECRET, json.dumps(result))
        self.assertNotIn("PRIVATE_SIGNING_SECRET", json.dumps(result))
        self.assertNotIn("DATABASE_URL", json.dumps(result))
        for value in (*collector.PROVIDERS.values(), "scanner-r6ykdme3wa", "127.0.0.1"):
            self.assertNotIn(json.dumps(value), json.dumps(result))
        self.assertEqual(len(result["services"]["drts-dev-scanner"]["spec_sha256"]), 64)

    def test_target_rejected_before_any_external_read(self):
        with patch.dict(os.environ, {"DEV_GCP_PROJECT_ID": "nodal-alloy-503700-s3"}):
            self.rejection("Unexpected live target")
        self.assertEqual(self.calls, [])

    def test_bad_runtime_sha_rejected_before_read(self):
        with patch.object(collector.subprocess, "run") as external:
            for value in ("dev", "main", "0" * 39, "0" * 40 + ";echo bad", None):
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, "full SHA"):
                    collector.collect(value, DEFINITION)
            external.assert_not_called()

    def test_bad_definition_sha_rejected_before_read(self):
        with patch.object(collector.subprocess, "run") as external:
            with self.assertRaisesRegex(ValueError, "full SHA"):
                collector.collect(SHA, "main")
            external.assert_not_called()

    def test_invalid_service_or_verb_cannot_escape_whitelist(self):
        with patch.object(collector.subprocess, "run") as external:
            for name, verb in (("other", "describe"), ("drts-dev-api", "deploy"),
                               ("drts-dev-api", "add-iam-policy-binding")):
                with self.subTest(name=name, verb=verb), self.assertRaisesRegex(ValueError, "fixed inventory"):
                    collector.read_json(name, verb)
            external.assert_not_called()

    def test_external_failure_does_not_leak_stderr_or_fake_readiness(self):
        with patch.object(collector.subprocess, "run", side_effect=subprocess.CalledProcessError(
                1, ["gcloud"], stderr=SECRET)):
            with self.assertRaisesRegex(ValueError, "Control-plane read failed") as caught:
                collector.collect(SHA, DEFINITION)
        self.assertNotIn(SECRET, str(caught.exception))

    def test_timeout_does_not_become_valid_snapshot(self):
        with patch.object(collector.subprocess, "run", side_effect=subprocess.TimeoutExpired("gcloud", 30)):
            with self.assertRaisesRegex(ValueError, "Control-plane read failed"):
                collector.collect(SHA, DEFINITION)

    def test_malformed_json_is_not_a_metadata_snapshot(self):
        with patch.object(collector.subprocess, "run", return_value=subprocess.CompletedProcess(
                "gcloud", 0, stdout="not JSON " + SECRET)):
            with self.assertRaisesRegex(ValueError, "Control-plane read failed") as caught:
                collector.collect(SHA, DEFINITION)
        self.assertNotIn(SECRET, str(caught.exception))

    def test_array_response_is_rejected(self):
        with patch.object(collector.subprocess, "run", return_value=subprocess.CompletedProcess(
                "gcloud", 0, stdout="[]")):
            with self.assertRaisesRegex(ValueError, "must be an object"):
                collector.collect(SHA, DEFINITION)

    def test_wrong_service_response(self):
        self.documents["drts-dev-api"]["metadata"]["name"] = "different"
        self.rejection("Wrong service")

    def test_not_ready(self):
        self.documents["drts-dev-api"]["status"]["conditions"][0]["status"] = "False"
        self.rejection("not Ready")

    def test_latest_revision_not_ready(self):
        self.documents["drts-dev-api"]["status"]["latestCreatedRevisionName"] = "new-revision"
        self.rejection("Revision is not fully ready")

    def test_split_traffic_rejected(self):
        self.documents["drts-dev-api"]["status"]["traffic"][0]["percent"] = 99
        self.rejection("Traffic is not fully")

    def test_identity_mismatch(self):
        self.documents["drts-dev-scanner"]["spec"]["template"]["spec"]["serviceAccountName"] = collector.RUNTIME
        self.rejection("Unexpected service identity")

    def test_mutable_image_rejected(self):
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0]["image"] = "api:latest"
        self.rejection("Requested image is outside current project")

    def variables(self, **changes):
        values = {**VARIABLES, **changes}
        return [{"name": k, "value": v, "updatedAt": "2026-11-14T07:39:17Z"}
                for k, v in values.items() if v is not None]

    def compare(self, **changes):
        return collector.compare_exposure(json.dumps(self.run_collector()).encode(), self.variables(**changes))

    def match_live_policies(self):
        for name, rule in RULES.items():
            public = VARIABLES.get(rule.get("variable")) == "true" or rule.get("literal") == "public"
            self.policies[name] = copy.deepcopy(PUBLIC) if public else {"etag": "x", "version": 1}

    def test_actual_previous_helper_aborts_on_reviewed_public_console(self):
        # The merged tool demanded seven private consoles; deploy-dev.yml now lets variables decide.
        self.match_live_policies()
        source = subprocess.check_output(["git", "show",
            "fb3c2e17749672b9b7a00f39250fb4a306036f7b:operations/verification/read-dev-cloud-metadata.py"],
            cwd=ROOT, text=True)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "merged_actual_helper.py"
            path.write_text(source)
            spec = importlib.util.spec_from_file_location("merged_actual_helper", path)
            old = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(old)
            with patch.object(old.subprocess, "run", self.external_run):
                with self.assertRaisesRegex(ValueError, "Public private-console IAM"):
                    old.collect(SHA, DEFINITION)
        self.assertEqual(self.calls[-1][4], FLEET)
        result = self.run_collector()
        self.assertEqual(result["services"][FLEET]["exposure"]["access"], "public")
        self.assertEqual(self.compare()["summary"]["status"], "match")

    def test_deploy_workflow_defines_exact_inventory_identity_and_exposure(self):
        self.assertEqual(set(RULES), set(collector.DEPLOYED_SERVICES))
        self.assertEqual(len(RULES), 13)
        self.assertEqual(RULES["drts-dev-referral-embed-web"]["literal"], "public")
        self.assertEqual(RULES["drts-dev-voice-media-worker"]["literal"], "restricted")
        self.assertEqual(RULES[FLEET]["variable"], "DEV_FLEET_PARTNER_PORTAL_ALLOW_UNAUTHENTICATED")
        self.assertEqual({r["default"] for r in RULES.values() if "variable" in r}, {"false"})
        text = collector.DEPLOY_WORKFLOW.read_text()
        worker = text.index("      - name: Deploy — voice-media-worker")
        for changed, message in (
                (text[:worker], "Fixed inventory differs"),
                (text[:worker] + text[worker:].replace("runtime_service_account }}", "other }}", 1),
                 "Unrecognized service identity"),
                (text[:worker] + text[worker:].replace("--no-allow-unauthenticated", "--other", 1),
                 "Unrecognized exposure")):
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                collector.deploy_rules(changed)

    def test_hosted_snapshot_leaves_variable_driven_exposure_pending(self):
        comparison = self.run_collector()["exposure_comparison"]
        self.assertEqual(comparison["status"], "pending")
        self.assertEqual(set(comparison["services"]["match"]),
                         {"drts-dev-referral-embed-web", "drts-dev-voice-media-worker"})
        self.assertEqual(len(comparison["services"]["pending"]), 11)

    def test_every_service_exposure_mismatch_is_a_difference(self):
        self.match_live_policies()
        for name, rule in RULES.items():
            original = self.policies[name]
            restricted = "bindings" in original
            wrong = [{"bindings": []}] if restricted else [PUBLIC]
            wrong.append({"bindings": [{"role": "roles/run.invoker", "members": ["allAuthenticatedUsers"]}]})
            wrong.append({"bindings": [{"role": "roles/run.admin", "members": ["allUsers"]}]})
            for policy in wrong:
                with self.subTest(service=name, policy=policy):
                    self.policies[name] = policy
                    result = self.compare()
                    self.assertEqual(result["summary"]["status"], "difference")
                    self.assertEqual(result["summary"]["services"]["difference"], [name])
            self.policies[name] = original

    def test_unset_variable_uses_reviewed_default(self):
        self.match_live_policies()
        bank = self.compare()["services"]["drts-dev-bank-console-web"]
        self.assertEqual((bank["expected_access"], bank["source"]["variable_set"], bank["comparison"]),
                         ("restricted", False, "match"))
        self.assertEqual(self.compare(DEV_FLEET_PARTNER_PORTAL_ALLOW_UNAUTHENTICATED=None)
                         ["summary"]["services"]["difference"], [FLEET])

    def test_disabled_invoker_check_and_narrower_ingress_are_differences(self):
        self.match_live_policies()
        annotations = self.documents["drts-dev-ops-console-web"]["metadata"]["annotations"]
        annotations["run.googleapis.com/invoker-iam-disabled"] = "true"
        self.documents[FLEET]["metadata"]["annotations"]["run.googleapis.com/ingress"] = "internal"
        result = self.compare()
        self.assertEqual(result["services"]["drts-dev-ops-console-web"]["access"], "public")
        self.assertEqual(set(result["summary"]["services"]["difference"]), {"drts-dev-ops-console-web", FLEET})
        self.documents[FLEET]["metadata"].pop("annotations")
        self.assertEqual(self.compare()["summary"]["services"]["pending"], [FLEET])

    def test_comparison_rejects_untrusted_or_incomplete_inputs(self):
        self.match_live_policies()
        snapshot = self.run_collector()
        encoded = json.dumps(snapshot).encode()
        for variables, message in (([], "not from the shared-dev"), ({}, "must be a list"),
                                   (self.variables(DEV_GCP_PROJECT_ID="other"), "not from the shared-dev"),
                                   (self.variables(DEV_API_ALLOW_UNAUTHENTICATED="maybe"), "not a boolean")):
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                collector.compare_exposure(encoded, variables)
        with self.assertRaisesRegex(ValueError, "different deploy-dev.yml"):
            collector.compare_exposure(json.dumps(
                {**snapshot, "deploy_workflow_sha256": "0" * 64}).encode(), self.variables())
        snapshot["services"].pop(FLEET)
        with self.assertRaisesRegex(ValueError, "complete fixed-inventory"):
            collector.compare_exposure(json.dumps(snapshot).encode(), self.variables())

    def test_comparison_command_never_exits_zero_with_differences(self):
        self.match_live_policies()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "variables.json").write_text(json.dumps(self.variables()))
            for policy, code, status in ((PUBLIC, 0, "match"), ({"bindings": []}, 1, "difference")):
                self.policies[FLEET] = policy
                (root / "snapshot.json").write_text(json.dumps(self.run_collector()))
                argv = ["tool", "--compare-exposure", str(root / "snapshot.json"), "--variables",
                        str(root / "variables.json"), "--output", str(root / "out.json")]
                with patch("sys.argv", argv), contextlib.redirect_stdout(io.StringIO()), \
                        self.assertRaises(SystemExit) as caught:
                    collector.main()
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(json.loads((root / "out.json").read_text())["summary"]["status"], status)

    def test_people_and_project_numbers_are_not_exported(self):
        self.policies["drts-dev-ops-console-web"] = {"bindings": [{"role": "roles/run.invoker", "members": [
            "user:person@example.com", "serviceAccount:service-987650001@gcp-sa-iap.iam.gserviceaccount.com",
            "serviceAccount:" + collector.RUNTIME]}]}
        result = self.run_collector()
        self.assertEqual(result["services"]["drts-dev-ops-console-web"]["bindings"][0]["members"], [
            "serviceAccount:cloud-iap-service-agent", "serviceAccount:" + collector.RUNTIME, "user:unlisted"])
        self.assertNotIn("person@example.com", json.dumps(result))
        self.assertNotIn("987650001", json.dumps(result))

    def test_each_deployed_service_must_run_the_expected_release(self):
        for name in collector.DEPLOYED_SERVICES:
            container = self.documents[name]["spec"]["template"]["spec"]["containers"][0]
            original = copy.deepcopy(container)
            next(e for e in container["env"] if e["name"] == "DRTS_CANDIDATE_SHA")["value"] = "0" * 40
            with self.subTest(service=name, case="source"):
                self.rejection("Runtime source differs from expected prior source: " + name)
            container.clear()
            container.update(copy.deepcopy(original), image=original["image"].replace(TAG, "0" * 12))
            with self.subTest(service=name, case="tag"):
                self.rejection("Requested image tag differs from expected release: " + name)
            container.update(image=original["image"].replace("/drts/", "/drts/x"))
            with self.subTest(service=name, case="repository"):
                self.rejection("Unexpected image repository: " + name)
            container.update(original)

    def test_each_service_rejects_split_traffic_and_mutable_digest(self):
        for name in collector.SERVICES:
            status = self.documents[name]["status"]
            status["traffic"][0]["percent"] = 99
            with self.subTest(service=name, case="traffic"):
                self.rejection("Traffic is not fully")
            status["traffic"][0]["percent"] = 100
            revision = self.revisions[status["latestReadyRevisionName"]]
            digest = revision["status"]["imageDigest"]
            revision["status"]["imageDigest"] = digest.split("@")[0] + ":latest"
            with self.subTest(service=name, case="digest"):
                self.rejection("Revision image is not a current-project immutable digest")
            revision["status"]["imageDigest"] = digest

    def test_failed_core_reads_never_produce_a_snapshot(self):
        original_run = self.external_run
        for target in (["services", "describe", FLEET], ["jobs", "describe"], ["jobs", "executions"]):
            def deny(command, **kwargs):
                if command[2:2 + len(target)] == target:
                    raise subprocess.CalledProcessError(
                        1, command, stderr=f"ERROR: (gcloud.run) PERMISSION_DENIED: {SECRET}")
                return original_run(command, **kwargs)
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "snapshot.json"
                stdout = io.StringIO()
                with patch.object(collector.subprocess, "run", deny), contextlib.redirect_stdout(stdout), \
                        patch("sys.argv", ["tool", "--expected-runtime-sha", SHA, "--definition-sha",
                                           DEFINITION, "--output", str(output)]), \
                        self.assertRaises(SystemExit) as caught:
                    collector.main()
                self.assertEqual(caught.exception.code, 1)
                self.assertIn("PERMISSION_DENIED", stdout.getvalue())
                self.assertNotIn(SECRET, stdout.getvalue())
                self.assertFalse(output.exists())

    def test_migration_execution_is_bound_to_the_release(self):
        migration = self.run_collector()["migration"]
        self.assertEqual(migration["status"], "succeeded")
        self.assertEqual([e["name"] for e in migration["target_executions"]], ["drts-dev-migrate-ktcsd"])
        self.assertEqual(migration["log"]["target_execution"], {
            "name": "drts-dev-migrate-ktcsd", "newly_applied": [], "already_applied_count": 4,
            "failed": [], "error_marker": False, "finished_marker": True, "highest_version": "V0152",
            "truncated": False})
        tracked = migration["log"]["tracked_migration"]
        self.assertEqual((tracked["status"], tracked["target_record"]["marker"]), ("applied", "skip"))
        self.assertEqual([(e["execution"], e["at"]) for e in tracked["applied_by"]],
                         [("drts-dev-migrate-kpl5d", "2026-12-15T05:38:01.461832Z")])

    def test_digest_execution_needs_the_current_job_generation(self):
        container = self.executions[0]["spec"]["template"]["spec"]["containers"][0]
        container["image"] = collector.REGISTRY + "migrate@sha256:" + "c" * 64
        self.assertEqual(self.run_collector()["migration"]["status"], "succeeded")
        self.executions[0]["metadata"]["labels"]["run.googleapis.com/jobGeneration"] = "6"
        self.assertEqual(self.run_collector()["migration"]["status"], "pending")

    def test_migration_without_release_execution_or_failed_is_not_a_success(self):
        self.executions[0]["status"]["conditions"][0]["status"] = "False"
        self.assertEqual(self.run_collector()["migration"]["status"], "failed")
        self.executions[0]["status"]["conditions"] = []
        self.assertEqual(self.run_collector()["migration"]["status"], "unfinished")
        self.executions.pop(0)
        migration = self.run_collector()["migration"]
        self.assertEqual((migration["status"], migration["target_executions"]), ("pending", []))
        self.assertNotIn("target_execution", migration["log"])

    def test_foreign_or_misidentified_migration_job_rejected(self):
        self.executions[0]["metadata"]["name"] = "other-ktcsd"
        self.rejection("outside the fixed migration job")
        self.setUp()
        self.job["spec"]["template"]["spec"]["template"]["spec"]["serviceAccountName"] = collector.DEPLOYER
        self.rejection("Unexpected migration job identity")

    def test_tracked_migration_without_a_record_stays_pending(self):
        self.tracked_log = []
        self.target_log = log_fixture("ktcsd", "2026-12-24T10:14:18Z", "[skip] V0001 already applied",
                                      "V0148 mentioned in free text " + SECRET)
        tracked = self.run_collector()["migration"]["log"]["tracked_migration"]
        self.assertEqual((tracked["status"], tracked["target_record"], tracked["applied_by"]),
                         ("pending", None, []))
        self.target_log = log_fixture(
            "ktcsd", "2026-12-24T10:14:18Z", "[apply] V0148__voice_geo_call_budget.sql",
            "[error] migration failed while applying V0148 (V0148__voice_geo_call_budget.sql): " + SECRET)
        log = self.run_collector()["migration"]["log"]
        self.assertEqual(log["tracked_migration"]["status"], "failed")
        self.assertEqual(log["target_execution"]["failed"], ["V0148"])

    def test_denied_log_and_sql_reads_are_pending_without_failing_cloud_run(self):
        denied = subprocess.CalledProcessError(1, ["gcloud"], stderr="PERMISSION_DENIED: " + SECRET)
        for failure, code in ((denied, "PERMISSION_DENIED"),
                              (subprocess.CalledProcessError(1, ["gcloud"], stderr=(
                                  "ERROR: (gcloud.sql.instances.describe) HTTPError 403: " + SECRET)), "HTTP_403"),
                              (subprocess.CalledProcessError(2, ["gcloud"], stderr=SECRET), "GCLOUD_EXIT_2"),
                              (subprocess.TimeoutExpired("gcloud", 30), "TIMEOUT")):
            self.tracked_log = self.sql = failure
            with self.subTest(code=code):
                result = self.run_collector()
                self.assertEqual(result["cloud_sql"], {"read": "pending", "error_codes": [code]})
                log = result["migration"]["log"]
                self.assertEqual((log["read"], log["error_codes"]), ("pending", [code]))
                self.assertEqual(log["tracked_migration"], {"version": "V0148", "status": "pending"})
                self.assertEqual(result["migration"]["status"], "succeeded")
                self.assertEqual(set(result["services"]), set(collector.SERVICES))
                self.assertNotIn(SECRET, json.dumps(result))

    def test_malformed_supplementary_responses_are_pending(self):
        foreign = log_fixture("ktcsd", "2026-12-24T10:14:18Z", "[skip] V0148 already applied")
        foreign[0]["resource"]["labels"]["job_name"] = "other"
        for log, sql in ((foreign, {**self.sql, "name": "other"}), ({}, []),
                         ([None], {**self.sql, "region": SECRET})):
            self.tracked_log, self.sql = log, sql
            result = self.run_collector()
            self.assertEqual(result["cloud_sql"], {"read": "pending", "error_codes": ["MALFORMED_RESPONSE"]})
            self.assertEqual(result["migration"]["log"]["error_codes"], ["MALFORMED_RESPONSE"])
            self.assertNotIn(SECRET, json.dumps(result))

    def test_cloud_sql_exports_only_name_region_and_state(self):
        self.sql["connectionName"] = SECRET
        self.assertEqual(self.run_collector()["cloud_sql"], {
            "read": "ok", "error_codes": [], "name": "drts-dev-db", "region": "us-central1", "state": "RUNNABLE"})

    def test_snapshot_is_bound_to_run_job_and_attempt(self):
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "51560880604", "GITHUB_RUN_ATTEMPT": "2",
                                     "GITHUB_JOB": "readonly-dev-metadata", "GITHUB_SHA": DEFINITION}):
            self.assertEqual(self.run_collector()["hosted_run"], {
                "run_id": "51560880604", "run_attempt": "2", "job": "readonly-dev-metadata",
                "workflow_sha": DEFINITION})

    def test_scanner_invokers_change_rejected(self):
        self.policies["drts-dev-scanner"]["bindings"][0]["members"].append("allUsers")
        self.rejection("Scanner invokers changed")

    def test_runtime_source_mismatch(self):
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0]["env"][6]["value"] = "0" * 40
        self.rejection("Runtime source differs")

    def test_each_provider_change_rejected(self):
        env = self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0]["env"]
        for entry in env[:6]:
            original = entry["value"]
            entry["value"] = "incorrect"
            with self.subTest(name=entry["name"]):
                self.rejection("Artifact providers differ")
            entry["value"] = original

    def test_scanner_url_binding(self):
        self.documents["drts-dev-scanner"]["status"]["url"] = "https://foreign.example"
        self.rejection("Scanner URL mismatch")

    def test_scanner_scale_and_concurrency(self):
        template = self.documents["drts-dev-scanner"]["spec"]["template"]
        for mutate in (lambda: template["metadata"]["annotations"].update({"autoscaling.knative.dev/minScale": "1"}),
                       lambda: template["metadata"]["annotations"].update({"autoscaling.knative.dev/maxScale": "2"}),
                       lambda: template["spec"].update({"containerConcurrency": 2})):
            original = copy.deepcopy(template)
            mutate()
            self.rejection("scale/concurrency changed")
            template.clear()
            template.update(original)

    def test_unknown_scanner_environment_cannot_leak(self):
        env = self.documents["drts-dev-scanner"]["spec"]["template"]["spec"]["containers"][0]["env"]
        for name in ("SCANNER_LIFECYCLE_NONCE", "SIGNATURE_MAX_AGE_MS", "FAULT_MODE", "PRIVATE_KEY"):
            env.append({"name": name, "value": SECRET})
            with self.subTest(name=name):
                self.rejection("environment override")
            env.pop()

    def test_secret_reference_in_scanner_rejected(self):
        self.documents["drts-dev-scanner"]["spec"]["template"]["spec"]["containers"][0]["env"].append(
            {"name": "PRIVATE_KEY", "valueFrom": {"secretKeyRef": {"name": SECRET}}})
        self.rejection("secret or unexpected")

    def test_scanner_command_override_rejected(self):
        self.documents["drts-dev-scanner"]["spec"]["template"]["spec"]["containers"][0]["args"] = [SECRET]
        self.rejection("command override")

    def api_revision(self):
        return self.revisions[self.documents["drts-dev-api"]["status"]["latestReadyRevisionName"]]

    def test_actual_old_helper_fails_same_legitimate_tag_revision_scenario(self):
        # Original immutable source, not a copied or parallel implementation.
        source = subprocess.check_output(["git", "show",
            "9c41ee0e7bab05a7c854b473596a8ff8c69afbe6:operations/verification/read-dev-cloud-metadata.py"],
            cwd=ROOT, text=True)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "old_actual_helper.py"
            path.write_text(source)
            spec = importlib.util.spec_from_file_location("old_actual_helper", path)
            old = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(old)
            with patch.object(old.subprocess, "run", self.external_run):
                with self.assertRaisesRegex(ValueError, "Image is not a current-project immutable digest"):
                    old.collect(SHA, DEFINITION)
        self.assertEqual(len(self.calls), 2)
        self.calls.clear()
        result = self.run_collector()
        self.assertEqual(len(self.calls), 47)
        self.assertEqual(result["services"]["drts-dev-api"]["runtime_sha"], SHA)

    def test_revision_escape_and_forbidden_verb_fail_before_read(self):
        with patch.object(collector.subprocess, "run") as external:
            for revision, verb in (("other-00063-unt", "describe"),
                                   ("drts-dev-api-00063-unt;echo bad", "describe"),
                                   ("drts-dev-api-00063-unt", "get-iam-policy"),
                                   ("drts-dev-api-00063-unt", "delete")):
                with self.subTest(revision=revision, verb=verb), self.assertRaises(ValueError):
                    collector.read_json("drts-dev-api", verb, revision)
            external.assert_not_called()

    def test_untrusted_service_ready_revision_rejected_before_revision_read(self):
        status = self.documents["drts-dev-api"]["status"]
        status["latestReadyRevisionName"] = status["latestCreatedRevisionName"] = "drts-dev-api-00063-unt;echo bad"
        status["traffic"][0]["revisionName"] = status["latestReadyRevisionName"]
        self.rejection("Revision is not fully ready")
        self.assertEqual(len(self.calls), 2)

    def test_wrong_revision_name(self):
        self.api_revision()["metadata"]["name"] = "other-00063-unt"
        self.rejection("Revision service linkage mismatch")

    def test_wrong_revision_service_label(self):
        self.api_revision()["metadata"]["labels"]["serving.knative.dev/service"] = "other"
        self.rejection("Revision service linkage mismatch")

    def test_revision_not_ready(self):
        self.api_revision()["status"]["conditions"][0]["status"] = "False"
        self.rejection("Revision is not Ready")

    def test_revision_identity_mismatch(self):
        self.api_revision()["spec"]["serviceAccountName"] = collector.SCANNER_IDENTITY
        self.rejection("Revision identity mismatch")

    def test_bad_revision_digest_never_borrows_requested_tag(self):
        for digest in (None, "sha256:" + "a" * 64, "api:latest", SECRET,
                       f"us-central1-docker.pkg.dev/foreign/drts/api@sha256:" + "a" * 64,
                       f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/foreign@sha256:" + "a" * 64,
                       f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/api@sha256:" + "a" * 63):
            self.api_revision()["status"]["imageDigest"] = digest
            with self.subTest(digest=digest):
                self.rejection("Revision image is not a current-project immutable digest")

    def test_revision_requested_reference_mismatch(self):
        self.api_revision()["spec"]["containers"][0]["image"] = (
            f"us-central1-docker.pkg.dev/{collector.PROJECT}/drts/api:different")
        self.rejection("Revision requested image mismatch")

    def test_revision_container_inventory_mismatch(self):
        for action in (lambda spec: spec["containers"].clear(),
                       lambda spec: spec["containers"].append(copy.deepcopy(spec["containers"][0]))):
            original = copy.deepcopy(self.api_revision()["spec"])
            action(self.api_revision()["spec"])
            self.rejection("Revision container inventory mismatch")
            self.api_revision()["spec"] = original

    def test_explicit_resolved_revision_reference_must_match_status_digest(self):
        container = self.api_revision()["spec"]["containers"][0]
        container["image"] = self.api_revision()["status"]["imageDigest"]
        self.run_collector()
        self.api_revision()["status"]["imageDigest"] = container["image"][:-64] + "c" * 64
        self.rejection("Revision resolved digest mismatch")

    def test_scanner_two_container_resolved_digest_inventory(self):
        revision = self.revisions[self.documents["drts-dev-scanner"]["status"]["latestReadyRevisionName"]]
        revision["status"]["containerStatuses"] = [
            {"name": c["name"], "imageDigest": c["image"]} for c in revision["spec"]["containers"]]
        result = self.run_collector()
        self.assertEqual(set(result["services"]["drts-dev-scanner"]["images"]), {"gateway", "clamd"})
        revision["status"]["containerStatuses"].pop()
        self.rejection("Partial revision container digest inventory")

    def test_duplicate_service_container_does_not_collapse_inventory(self):
        containers = self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"]
        containers.append(copy.deepcopy(containers[0]))
        self.rejection("Service container inventory mismatch")

    def test_service_requested_digest_bound_to_actual_revision_digest(self):
        original = self.api_revision()["status"]["imageDigest"]
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0]["image"] = original
        self.api_revision()["spec"]["containers"][0]["image"] = original[:-64] + "d" * 64
        self.api_revision()["status"]["imageDigest"] = original[:-64] + "d" * 64
        self.rejection("Service requested digest differs from ready revision")

    def test_actual_unnamed_single_container_inventory_shape(self):
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0].pop("name")
        self.api_revision()["spec"]["containers"][0].pop("name")
        result = self.run_collector()
        self.assertEqual(set(result["services"]["drts-dev-api"]["images"]), {"0"})

    def implicit_singleton_fixture(self):
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0].pop("name")
        self.api_revision()["spec"]["containers"][0]["name"] = "api-1"

    def test_actual_previous_helper_rejects_implicit_service_synthesized_revision_name(self):
        self.implicit_singleton_fixture()
        source = subprocess.check_output(["git", "show",
            "133471e55c9fec78d0dcfb80df9925dd4e8f8c47:operations/verification/read-dev-cloud-metadata.py"],
            cwd=ROOT, text=True)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "previous_actual_helper.py"
            path.write_text(source)
            spec = importlib.util.spec_from_file_location("previous_actual_helper", path)
            old = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(old)
            with patch.object(old.subprocess, "run", self.external_run):
                with self.assertRaisesRegex(ValueError, "Revision container inventory mismatch"):
                    old.collect(SHA, DEFINITION)
        self.assertEqual(len(self.calls), 3)
        self.calls.clear()
        result = self.run_collector()
        self.assertEqual(len(self.calls), 47)
        api = result["services"]["drts-dev-api"]
        self.assertTrue(api["implicit_single_container"])
        self.assertEqual(set(api["images"]), {"0"})
        self.assertEqual(api["images"]["0"], self.api_revision()["status"]["imageDigest"])

    def test_implicit_singleton_status_digest_uses_actual_revision_name(self):
        self.implicit_singleton_fixture()
        self.api_revision()["status"]["containerStatuses"] = [{"name": "api-1",
            "imageDigest": self.api_revision()["status"]["imageDigest"]}]
        result = self.run_collector()
        self.assertEqual(set(result["services"]["drts-dev-api"]["images"]), {"0"})
        self.api_revision()["status"]["containerStatuses"][0]["name"] = "wrong"
        self.rejection("Partial revision container digest inventory")

    def test_explicit_singleton_name_cannot_use_implicit_mapping(self):
        self.api_revision()["spec"]["containers"][0]["name"] = "api-1"
        self.rejection("Revision container inventory mismatch")

    def test_implicit_singleton_cannot_accept_second_revision_container(self):
        self.implicit_singleton_fixture()
        extra = copy.deepcopy(self.api_revision()["spec"]["containers"][0])
        extra["name"] = "api-2"
        self.api_revision()["spec"]["containers"].append(extra)
        self.rejection("Revision container inventory mismatch")

    def test_explicit_numeric_service_name_cannot_forge_implicit_index(self):
        self.documents["drts-dev-api"]["spec"]["template"]["spec"]["containers"][0]["name"] = "0"
        self.rejection("Service container inventory mismatch")

    def test_invalid_synthesized_revision_name_is_not_an_alias(self):
        self.implicit_singleton_fixture()
        self.api_revision()["spec"]["containers"][0]["name"] = SECRET + ";command"
        self.rejection("Revision container inventory mismatch")

    def test_named_two_container_scanner_remains_exact(self):
        revision = self.revisions[self.documents["drts-dev-scanner"]["status"]["latestReadyRevisionName"]]
        revision["spec"]["containers"][0]["name"] = "gateway-1"
        self.rejection("Revision container inventory mismatch")

    def test_multi_scanner_immutable_revision_refs_without_legacy_primary_status(self):
        revision = self.revisions[self.documents["drts-dev-scanner"]["status"]["latestReadyRevisionName"]]
        revision["status"].pop("imageDigest")
        result = self.run_collector()
        self.assertEqual(result["services"]["drts-dev-scanner"]["images"],
                         {c["name"]: c["image"] for c in revision["spec"]["containers"]})
        revision["spec"]["containers"][0]["image"] = "gateway:latest"
        self.rejection("Revision requested image mismatch")

    def test_scanner_secondary_mutable_image_not_accepted(self):
        revision = self.revisions[self.documents["drts-dev-scanner"]["status"]["latestReadyRevisionName"]]
        revision["spec"]["containers"][1]["image"] = "clamd:latest"
        self.rejection("Revision requested image mismatch")

    def test_conflicting_primary_digests_rejected(self):
        revision = self.api_revision()
        revision["status"]["containerStatuses"] = [{"name": "app", "imageDigest":
            revision["status"]["imageDigest"][:-64] + "b" * 64}]
        self.rejection("Conflicting revision digests")

    def test_partial_revision_read_does_not_create_complete_snapshot(self):
        original_run = self.external_run
        def fail(command, **kwargs):
            if command[2] == "revisions":
                raise subprocess.CalledProcessError(1, command, stderr=SECRET)
            return original_run(command, **kwargs)
        with patch.object(collector.subprocess, "run", fail):
            with self.assertRaisesRegex(ValueError, "Control-plane read failed") as caught:
                collector.collect(SHA, DEFINITION)
        self.assertNotIn(SECRET, str(caught.exception))
        self.assertEqual(len(self.calls), 2)

    def test_workflow_manual_immutable_existing_wif_and_full_ci_contract(self):
        text = (ROOT / ".github/workflows/ci-integ.yml").read_text()
        metadata = text.split("  readonly-dev-metadata:", 1)[1].split("  # Owner checkpoints", 1)[0]
        self.assertIn("if: github.event_name == 'workflow_dispatch' && inputs.readonly_dev_metadata == true", metadata)
        self.assertIn('[[ "$EXPECTED_DEFINITION_SHA" == "$GITHUB_SHA" ]]', metadata)
        self.assertLess(metadata.index("Validate immutable"), metadata.index("google-github-actions/auth@v2"))
        self.assertLess(metadata.index("Verify actual checkout"), metadata.index("google-github-actions/auth@v2"))
        self.assertIn("secrets.DEV_WIF_PROVIDER", metadata)
        self.assertIn("secrets.DEV_WIF_SERVICE_ACCOUNT", metadata)
        self.assertNotIn("add-iam", metadata)
        self.assertNotIn("gcloud auth login", metadata)
        candidate = text.split("  candidate:", 1)[1].split("  # One fail-safe", 1)[0]
        self.assertNotIn("readonly_dev_metadata", candidate)
        self.assertIn('echo "run_full_ci=true"', candidate)
        self.assertIn("python3 -m unittest tools/ci/test_dev_cloud_metadata_preflight.py", text)


if __name__ == "__main__":
    unittest.main()
