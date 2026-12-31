"""Execute real runner against fake external CLIs. No live service is started."""
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[4]
INFRA = REPO / "infra/gcp/dev/ops-drill"
sys.path.insert(0, str(INFRA))
spec = importlib.util.spec_from_file_location("restore_drill", INFRA / "restore_drill.py")
drill = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drill)
sys.modules["restore_drill"] = drill
import provision_drill_sa as provision  # noqa: E402
import sweep_drill as sweep  # noqa: E402
import check_readiness as readiness  # noqa: E402
import validate_live_evidence as live_evidence  # noqa: E402
import assess_scheduler_restart as scheduler_restart  # noqa: E402
import export_scheduler_restart as scheduler_export  # noqa: E402


class Clock:
    def __init__(self):
        self.value = 0

    def monotonic(self):
        self.value += 0.01
        return self.value

    def sleep(self, seconds):
        self.value += seconds


class RestoreDrillTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="ops-drill-unit-")
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        fixture = Path(__file__).with_name("fake_cli.py")
        for binary, kind in (("gcloud", "gcloud"), ("psql", "psql"), ("cloud-sql-proxy", "proxy"), ("gh", "gh")):
            wrapper = self.root / binary
            wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" -S "{fixture}" "{kind}" "$@"\n')
            wrapper.chmod(0o755)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
        self.env = {"PATH": str(self.root) + ":" + os.environ["PATH"], "DRILL_FAKE_DIR": str(self.root),
                    "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted", "GITHUB_REPOSITORY": "ajoe734/drts-fleet-platform",
                    "GITHUB_REF": "refs/heads/main", "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1",
                    "DEV_GCP_PROJECT_ID": drill.PROJECT, "DEV_GCP_REGION": drill.REGION,
                    "DEV_GCP_CLOUDSQL_INSTANCE": f"{drill.PROJECT}:{drill.REGION}:{drill.SOURCE}",
                    "CANDIDATE_SHA": sha, "BASE_SHA": sha}
        self.target = "drts-dev-db-drill-123-1"
        self.output = self.root / "evidence.json"
        self.clock = Clock()
        for mock in (patch.dict(os.environ, self.env), patch.object(drill, "time", self.clock), patch.object(sweep, "time", self.clock)):
            mock.start()
            self.addCleanup(mock.stop)

    def calls(self):
        path = self.root / "commands.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def execute(self, scenario="success", success=False):
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": scenario}):
            if success:
                drill.run(self.target, self.output)
            else:
                with self.assertRaises(drill.DrillError):
                    drill.run(self.target, self.output)
        raw = self.output.read_text()
        self.assertNotIn("TOP-SECRET", raw + json.dumps(self.calls()))
        return json.loads(raw)

    def deleted(self):
        return any(call[1:4] == ["sql", "instances", "delete"] for call in self.calls())

    def test_success_reads_both_source_and_clone_then_confirms_deletion(self):
        result = self.execute(success=True)
        self.assertEqual(result["status"], "restore_readback_passed")
        self.assertEqual(result["cleanup"]["status"], "deleted")
        self.assertEqual(len(result["clone_readback"]["tables"]), 4)
        self.assertGreater(result["rto_readable_seconds"], result["rto_runnable_seconds"])
        self.assertIn("not a proven data-loss bound", result["rpo_observation"]["meaning"])
        self.assertEqual(result["capacity_acceptance"], "pending_representative_workload_and_SLO")
        self.assertTrue(self.deleted())
        self.assertFalse((self.root / "created").exists())
        self.assertEqual(sum(call[0] == "psql" for call in self.calls()), 3)

    def test_name_guards_before_any_cli_or_cleanup(self):
        for target in ("drts-dev-db", "drts-dev-primary-db", "drts-dev-db-drill-../../x", "other-db", "drts-dev-db-drill-123-2"):
            with self.subTest(target=target), self.assertRaises(drill.DrillError):
                drill.run(target, self.output)
        self.assertEqual(self.calls(), [])

    def test_vm_guard(self):
        with patch.dict(os.environ, {"RUNNER_ENVIRONMENT": "self-hosted"}), self.assertRaises(drill.DrillError):
            drill.run(self.target, self.output)
        self.assertEqual(self.calls(), [])

    def test_candidate_checkout_mismatch(self):
        with patch.dict(os.environ, {"CANDIDATE_SHA": "0" * 40}), self.assertRaises(drill.DrillError):
            drill.run(self.target, self.output)
        self.assertEqual(self.calls(), [])

    def test_preexisting_target_is_never_deleted(self):
        result = self.execute("preexisting")
        self.assertEqual(result["failure_code"], "target_already_exists_do_not_delete")
        self.assertFalse(self.deleted())

    def test_permission_error_is_not_treated_as_absence(self):
        self.execute("describe_denied")
        self.assertFalse(self.deleted())
        self.assertFalse(any(call[1:4] == ["sql", "instances", "clone"] for call in self.calls()))

    def test_disabled_pitr_blocks_before_clone(self):
        self.execute("no_pitr")
        self.assertFalse(self.deleted())

    def test_stale_recovery_window_blocks_before_secret_or_clone(self):
        self.execute("stale_point")
        self.assertFalse(any(call[1:3] == ["secrets", "versions"] for call in self.calls()))

    def test_secret_errors_are_not_printed_and_do_not_create_resources(self):
        result = self.execute("secret_failure")
        self.assertEqual(result["failure_code"], "child_command_failed")
        self.assertFalse(self.deleted())

    def test_readback_uses_raw_secret_and_pg_credentials_for_socket_and_tcp_urls(self):
        cases = [
            ("postgresql://drill-user:TOP-SECRET-PASSWORD@/drts?host=/cloudsql/private-db", "drill-user", "TOP-SECRET-PASSWORD", "drts"),
            ("postgres://drill-user:TOP-SECRET:p@ss+[]@/drts?host=/cloudsql/private-db", "drill-user", "TOP-SECRET:p@ss+[]", "drts"),
            ("postgresql://drill%40user:TOP-SECRET%40%3A%2F%3F%23%25%5B%5D%5C@/drts?host=/cloudsql/private-db", "drill@user", "TOP-SECRET@:/?#%[]\\", "drts"),
            ("postgresql://drill-user:TOP-SECRET-PASSWORD@private-db/drts%20db", "drill-user", "TOP-SECRET-PASSWORD", "drts db"),
            ("postgresql://ignored:ignored@/drts?host=/cloudsql/private-db&user=drill-user&password=TOP-SECRET%2Bpass", "drill-user", "TOP-SECRET+pass", "drts"),
        ]
        for index, (url, user, password, database) in enumerate(cases):
            with self.subTest(case=index), patch.dict(os.environ, {"DRILL_FAKE_DB_URL": url, "PGPASSWORD": "must-not-inherit"}):
                reader = drill.Readback(self.root)
                self.assertEqual(reader.env["PGUSER"], user)
                self.assertEqual(reader.env["PGDATABASE"], database)
                self.assertEqual(reader.env["PGHOST"], "127.0.0.1")
                self.assertNotIn("PGPASSWORD", reader.env)
                escape = lambda value: value.replace("\\", "\\\\").replace(":", "\\:")
                self.assertEqual((self.root / "pgpass").read_text(), f"127.0.0.1:*:{escape(database)}:{escape(user)}:{escape(password)}\n")
                self.assertEqual((self.root / "pgpass").stat().st_mode & 0o777, 0o600)
        self.assertNotIn("TOP-SECRET", json.dumps(self.calls()))

    def test_invalid_db_secret_is_sanitized_before_clone(self):
        for secret in ("not-a-url-TOP-SECRET", "postgresql://user@/drts", "postgresql://user:TOP-SECRET@/", "postgresql://user:TOP-SECRET%0A@/drts"):
            with self.subTest(kind=secret.split(":", 1)[0]), patch.dict(os.environ, {"DRILL_FAKE_DB_URL": secret}):
                result = self.execute()
                self.assertEqual(result["failure_code"], "invalid_db_secret")
                self.assertFalse(self.deleted())
        self.assertFalse(any(call[1:4] == ["sql", "instances", "clone"] for call in self.calls()))

    def test_clone_api_failure_still_deletes_possible_resource(self):
        result = self.execute("clone_failure")
        self.assertTrue(self.deleted())
        self.assertEqual(result["cleanup"]["status"], "deleted")

    def test_sigterm_after_clone_still_cleans_up(self):
        original = drill.gc
        def interrupted(*args, **kwargs):
            response = original(*args, **kwargs)
            if args[:3] == ("sql", "instances", "clone"):
                signal.raise_signal(signal.SIGTERM)
            return response
        with patch.object(drill, "gc", interrupted):
            result = self.execute()
        self.assertEqual(result["failure_code"], "interrupted")
        self.assertEqual(result["cleanup"]["status"], "deleted")

    def test_shell_entrypoint_nonzero_and_no_secret_in_stdout_stderr(self):
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": "clone_failure"}):
            result = subprocess.run(["bash", str(INFRA / "run-restore-drill.sh"),
                                     "--target", self.target, "--evidence", str(self.output)],
                                    capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("TOP-SECRET-PASSWORD", result.stdout + result.stderr)
        self.assertNotIn("postgresql://", result.stdout + result.stderr)
        self.assertEqual(json.loads(self.output.read_text())["cleanup"]["status"], "deleted")

    def test_missing_operation_is_failure_with_cleanup(self):
        result = self.execute("missing_operation")
        self.assertEqual(result["failure_code"], "clone_operation_missing")
        self.assertTrue(self.deleted())

    def test_operation_error_is_failure_with_cleanup(self):
        result = self.execute("operation_error")
        self.assertEqual(result["failure_code"], "clone_operation_failed")
        self.assertTrue(self.deleted())

    def test_readback_failure_cleans_clone(self):
        self.execute("readback_failure")
        self.assertTrue(self.deleted())

    def test_missing_table_is_nonzero(self):
        self.execute("missing_table")
        self.assertFalse(self.deleted())  # Source preflight fails before clone.

    def test_counts_mismatch_never_claims_success_and_still_deletes(self):
        result = self.execute("mismatch")
        self.assertEqual(result["failure_code"], "readback_mismatch_or_concurrent_source_change")
        self.assertEqual(result["status"], "failed")
        self.assertTrue(self.deleted())

    def test_future_write_is_rejected(self):
        self.execute("post_point")
        self.assertTrue(self.deleted())

    def test_cleanup_failure_overrides_success(self):
        result = self.execute("cleanup_failure")
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["cleanup"]["status"], "unconfirmed")

    def test_plan_checks_actual_provider_trust(self):
        result = provision.plan()
        self.assertEqual(result["status"], "plan_only")
        self.assertIn("Create is restricted to sqladmin.googleapis.com", result["residual_risk"])
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": "bad_trust"}), self.assertRaises(drill.DrillError):
            provision.plan()

    def test_plan_includes_only_prefix_conditioned_sql_create(self):
        design = provision.plan()
        create = next(s for s in design["roles"] if s["id"] == "drtsOpsDrillCloneCreate")
        self.assertEqual(create["permissions"], ["cloudsql.instances.create"])
        self.assertIsNotNone(create["expression"])
        expected = {
            "role": f"projects/{drill.PROJECT}/roles/drtsOpsDrillCloneCreate",
            "members": [provision.MEMBER],
            "condition": {"title": create["id"], "expression": create["expression"]},
        }
        self.assertIn(expected, design["project_bindings"])
        provision.audit_policy({"bindings": [expected]}, design["project_bindings"])
        self.assertFalse(self.iam_writes())  # The default plan stays read-only.

    def test_noninteractive_apply_fails_before_any_iam_write(self):
        result = subprocess.run(["bash", str(INFRA / "provision-drill-sa.sh"), "--apply"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertFalse(self.iam_writes())

    def iam_writes(self):
        return [c for c in self.calls() if "create" in c or "add-iam-policy-binding" in c or "remove-iam-policy-binding" in c or c[1:3] == ["variable", "set"]]

    def test_apply_real_orchestrator_is_additive_idempotent_and_readiness_is_separate(self):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        state = provision.inventory(design, complete=True)
        writes = self.iam_writes()
        self.assertEqual(len(writes), 13)  # SA, five roles/bindings, secret, WIF
        provision.apply(design, state)
        self.assertEqual(self.iam_writes(), writes)
        self.assertFalse((self.root / "ready.json").exists())
        iam = json.loads((self.root / "iam.json").read_text())
        for item in iam["project"]["bindings"]:
            permissions = iam["roles"][item["role"].split("/")[-1]]["includedPermissions"]
            if "cloudsql.instances.delete" in permissions:
                self.assertIn("resource.name.startsWith('projects/drts-dev-devcc-20260825/instances/drts-dev-db-drill-')", item["condition"]["expression"])
            if "cloudsql.instances.clone" in permissions:
                self.assertEqual(permissions, ["cloudsql.instances.clone"])
                self.assertIn("resource.name == 'projects/drts-dev-devcc-20260825/instances/drts-dev-db'", item["condition"]["expression"])
            if "cloudsql.instances.create" in permissions:
                self.assertEqual(permissions, ["cloudsql.instances.create"])
                self.assertEqual(item["condition"]["expression"], next(s["expression"] for s in design["roles"] if s["id"] == "drtsOpsDrillTemporary"))
        self.assertFalse(any(p in json.dumps(iam["roles"]) for p in ("restoreBackup", "instances.update", "users.update")))

    def test_existing_provisioning_adds_only_create_role_and_binding(self):
        design = provision.plan()
        previous = dict(design, roles=[s for s in design["roles"] if s["id"] != "drtsOpsDrillCloneCreate"],
                        project_bindings=[b for b in design["project_bindings"] if not b["role"].endswith("/drtsOpsDrillCloneCreate")])
        provision.apply(previous, provision.inventory(previous))
        before = json.loads((self.root / "iam.json").read_text())
        writes = self.iam_writes()
        with self.assertRaisesRegex(drill.DrillError, "provisioning_incomplete"):
            provision.inventory(design, complete=True)
        provision.apply(design, provision.inventory(design))
        provision.inventory(design, complete=True)
        added = self.iam_writes()[len(writes):]
        self.assertEqual(len(added), 2)
        self.assertEqual(added[0][1:5], ["iam", "roles", "create", "drtsOpsDrillCloneCreate"])
        self.assertEqual(added[1][1:4], ["projects", "add-iam-policy-binding", drill.PROJECT])
        after = json.loads((self.root / "iam.json").read_text())
        after["roles"].pop("drtsOpsDrillCloneCreate")
        after["project"]["bindings"] = [b for b in after["project"]["bindings"] if not b["role"].endswith("/drtsOpsDrillCloneCreate")]
        self.assertEqual(after, before)  # Preserve all previously provisioned IAM.

    def seed_legacy_create(self, *, coexist=False, shared=False, project_condition=False):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        statefile = self.root / "iam.json"
        iam = json.loads(statefile.read_text())
        create = next(b for b in iam["project"]["bindings"] if b["role"].endswith("/drtsOpsDrillCloneCreate"))
        wanted = json.loads(json.dumps(create))
        legacy = json.loads(json.dumps(wanted))
        legacy.pop("condition")
        if project_condition:
            legacy["condition"] = {
                "title": "drtsOpsDrillCloneCreate",
                "expression": f"resource.service == 'sqladmin.googleapis.com' && resource.name == 'projects/{drill.PROJECT}'",
            }
        iam["project"]["bindings"].remove(create)
        iam["project"]["bindings"].append(legacy)
        if shared:
            legacy["members"].append("user:operator@example.test")
            iam["project"]["bindings"].append(dict(wanted, members=["user:other@example.test"], condition={"title": "other", "expression": "false"}))
        if coexist:
            iam["project"]["bindings"].append(wanted)
        statefile.write_text(json.dumps(iam))
        return design, iam, wanted, legacy

    def test_legacy_create_is_replaced_exactly_preserving_other_members_and_grants(self):
        design, before, wanted, legacy = self.seed_legacy_create(shared=True)
        writes = self.iam_writes()
        provision.apply(design, provision.inventory(design))
        state = provision.inventory(design, complete=True)
        added = self.iam_writes()[len(writes):]
        self.assertEqual(len(added), 2)
        self.assertEqual(added[0][1:4], ["projects", "remove-iam-policy-binding", drill.PROJECT])
        self.assertIn("--member=" + provision.MEMBER, added[0])
        self.assertIn("--role=" + wanted["role"], added[0])
        self.assertIn("--condition=None", added[0])
        self.assertNotIn("--all", added[0])
        self.assertEqual(added[1][1:4], ["projects", "add-iam-policy-binding", drill.PROJECT])
        self.assertIn("--condition=title=drtsOpsDrillCloneCreate,expression=" + wanted["condition"]["expression"], added[1])
        legacy["members"].remove(provision.MEMBER)
        before["project"]["bindings"].append(wanted)
        self.assertEqual(json.loads((self.root / "iam.json").read_text()), before)
        provision.apply(design, state)
        self.assertEqual(self.iam_writes(), writes + added)
        self.assertFalse((self.root / "ready.json").exists())

    def test_legacy_create_left_alongside_prefix_binding_is_removed_without_duplicate(self):
        design, before, wanted, legacy = self.seed_legacy_create(coexist=True)
        with self.assertRaisesRegex(drill.DrillError, "unexpected_sa_grant"):
            provision.inventory(design, complete=True)
        writes = self.iam_writes()
        provision.apply(design, provision.inventory(design))
        state = provision.inventory(design, complete=True)
        added = self.iam_writes()[len(writes):]
        self.assertEqual(len(added), 1)
        self.assertIn("remove-iam-policy-binding", added[0])
        before["project"]["bindings"].remove(legacy)
        self.assertEqual(json.loads((self.root / "iam.json").read_text()), before)
        self.assertEqual(state["project_policy"]["bindings"].count(wanted), 1)

    def test_legacy_create_partial_replacement_fails_closed_and_retries(self):
        design, before, wanted, legacy = self.seed_legacy_create()
        original_gc = provision.gc
        for failed_operation in ("remove-iam-policy-binding", "add-iam-policy-binding"):
            (self.root / "iam.json").write_text(json.dumps(before))
            def denied(*args, **kwargs):
                if args[:2] == ("projects", failed_operation):
                    raise drill.DrillError("simulated_replacement_failure")
                return original_gc(*args, **kwargs)
            with self.subTest(operation=failed_operation):
                writes = self.iam_writes()
                with patch.object(provision, "gc", denied), self.assertRaisesRegex(drill.DrillError, "simulated_replacement_failure"):
                    provision.apply(design, provision.inventory(design))
                remaining = json.loads((self.root / "iam.json").read_text())["project"]["bindings"]
                self.assertNotIn(wanted, remaining)
                self.assertEqual(legacy in remaining, failed_operation == "remove-iam-policy-binding")
                if failed_operation == "remove-iam-policy-binding":
                    self.assertEqual(self.iam_writes(), writes)  # Never add after a failed remove.
                with self.assertRaises(drill.DrillError):
                    provision.inventory(design, complete=True)
                self.assertFalse((self.root / "ready.json").exists())
                provision.apply(design, provision.inventory(design))
                state = provision.inventory(design, complete=True)
                self.assertNotIn(legacy, state["project_policy"]["bindings"])
                self.assertEqual(state["project_policy"]["bindings"].count(wanted), 1)

    def test_legacy_create_readiness_rejects_before_and_after_prefix_add(self):
        for coexist in (False, True):
            with self.subTest(coexist=coexist):
                design, _, _, _ = self.seed_legacy_create(coexist=coexist)
                writes = self.iam_writes()
                original_command = provision.command
                def boundary(args, **kwargs):
                    return "" if args[:2] == ["git", "status"] else original_command(args, **kwargs)
                with patch.object(provision, "command", boundary), patch.object(provision, "confirm") as confirm, patch.object(sys, "argv", ["provision", "--check-ready", "--output", str(self.root / "plan.json")]):
                    self.assertEqual(provision.main(), 2)
                    confirm.assert_not_called()
                self.assertEqual(self.iam_writes(), writes)
                self.assertFalse((self.root / "ready.json").exists())
                provision.apply(design, provision.inventory(design))
                provision.inventory(design, complete=True)

    def test_both_obsolete_create_grants_are_removed_with_exact_selectors(self):
        design, before, wanted, legacy = self.seed_legacy_create(project_condition=True, shared=True)
        unconditional = dict(wanted, members=[provision.MEMBER, "user:other@example.test"])
        unconditional.pop("condition")
        before["project"]["bindings"].append(unconditional)
        (self.root / "iam.json").write_text(json.dumps(before))
        writes = self.iam_writes()
        with self.assertRaisesRegex(drill.DrillError, "unexpected_sa_grant"):
            provision.inventory(design, complete=True)
        provision.apply(design, provision.inventory(design))
        state = provision.inventory(design, complete=True)
        added = self.iam_writes()[len(writes):]
        self.assertEqual(len(added), 3)
        self.assertIn("--condition=None", added[0])
        self.assertIn("--condition=title=drtsOpsDrillCloneCreate,expression=" + legacy["condition"]["expression"], added[1])
        self.assertIn("add-iam-policy-binding", added[2])
        for obsolete in (legacy, unconditional):
            obsolete["members"].remove(provision.MEMBER)
        before["project"]["bindings"].append(wanted)
        self.assertEqual(json.loads((self.root / "iam.json").read_text()), before)
        provision.apply(design, state)
        self.assertEqual(self.iam_writes(), writes + added)

    def test_create_inheritance_at_folder_or_organization_blocks_migration_and_readiness(self):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        writes = self.iam_writes()
        for scenario in ("inherited_create_folder", "inherited_create_org"):
            for complete in (False, True):
                with self.subTest(scenario=scenario, complete=complete), patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": scenario}), self.assertRaisesRegex(drill.DrillError, "unexpected_sa_grant"):
                    provision.inventory(design, complete=complete)
        # The exact legacy condition is no exception to the inherited boundary.
        self.seed_legacy_create()
        for scenario in ("inherited_create_folder", "inherited_create_org"):
            with self.subTest(legacy=scenario), patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": scenario}), self.assertRaisesRegex(drill.DrillError, "unexpected_sa_grant"):
                provision.inventory(design)
        self.assertEqual(self.iam_writes(), writes)

    def test_create_grant_drift_blocks_apply_inventory_and_readiness_without_writes(self):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        statefile = self.root / "iam.json"
        original = statefile.read_text()
        writes = self.iam_writes()
        conditions = ["true", "resource.service == 'sqladmin.googleapis.com'",
                      f"resource.name == 'projects/{drill.PROJECT}'",
                      f"resource.service == 'sqladmin.googleapis.com' && resource.name.startsWith('projects/{drill.PROJECT}')",
                      "resource.service == 'sqladmin.googleapis.com' && resource.name == 'projects/other-project'"]
        for change in [*conditions, "legacy_title_drift", "legacy_description_drift", "extra_permission", "extra_grant", "predefined_viewer", "other_create_role", "unconditional_source_clone", "unconditional_source_read", "unconditional_temporary", "missing_binding", "inherited"]:
            iam = json.loads(original)
            create = next(b for b in iam["project"]["bindings"] if b["role"].endswith("/drtsOpsDrillCloneCreate"))
            error = "unexpected_sa_grant"
            if change == "extra_permission":
                iam["roles"]["drtsOpsDrillCloneCreate"]["includedPermissions"].append("cloudsql.instances.update")
                error = "existing_custom_role_drift"
            elif change == "extra_grant":
                iam["project"]["bindings"].append(dict(create, role="roles/cloudsql.admin"))
            elif change == "predefined_viewer":
                iam["project"]["bindings"].append(dict(create, role="roles/cloudsql.viewer"))
            elif change == "other_create_role":
                iam["project"]["bindings"].append(dict(create, role=f"projects/{drill.PROJECT}/roles/otherCreate"))
            elif change.startswith("unconditional_"):
                role_id = {"unconditional_source_clone": "drtsOpsDrillSourceClone", "unconditional_source_read": "drtsOpsDrillSourceRead", "unconditional_temporary": "drtsOpsDrillTemporary"}[change]
                next(b for b in iam["project"]["bindings"] if b["role"].endswith("/" + role_id)).pop("condition")
            elif change.startswith("legacy_"):
                create["condition"] = {"title": "drtsOpsDrillCloneCreate", "expression": f"resource.service == 'sqladmin.googleapis.com' && resource.name == 'projects/{drill.PROJECT}'"}
                if change == "legacy_title_drift":
                    create["condition"]["title"] = "other"
                else:
                    create["condition"]["description"] = "unreviewed variant"
            elif change == "missing_binding":
                iam["project"]["bindings"].remove(create)
                error = "project_binding_missing"
            elif change == "inherited":
                with self.assertRaisesRegex(drill.DrillError, error):
                    provision.audit_policy({"bindings": [create]}, design["project_bindings"], inherited=True)
                continue
            else:
                create["condition"] = {"title": "drtsOpsDrillCloneCreate", "expression": change}
            statefile.write_text(json.dumps(iam))
            with self.subTest(change=change), self.assertRaisesRegex(drill.DrillError, error):
                provision.inventory(design, complete=True)
            # Production --check-ready must reject the bad policy before prompting
            # or publishing; isolate only git's local dirty-tree boundary.
            original_command = provision.command
            def boundary(args, **kwargs):
                return "" if args[:2] == ["git", "status"] else original_command(args, **kwargs)
            with patch.object(provision, "command", boundary), patch.object(provision, "confirm") as confirm, patch.object(sys, "argv", ["provision", "--check-ready", "--output", str(self.root / "plan.json")]):
                self.assertEqual(provision.main(), 2)
                confirm.assert_not_called()
            if change != "missing_binding":
                with self.assertRaisesRegex(drill.DrillError, error):
                    provision.inventory(design)  # Apply's pre-write audit too.
            self.assertEqual(self.iam_writes(), writes)
            self.assertFalse((self.root / "ready.json").exists())

    def test_inherited_owner_or_failed_ancestor_read_blocks_before_writes(self):
        design = provision.plan()
        for scenario in ("inherited_owner", "ancestor_denied", "other_secret_access", "other_sa_access"):
            with self.subTest(scenario=scenario), patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": scenario}), self.assertRaises(drill.DrillError):
                provision.inventory(design)
        self.assertFalse(self.iam_writes())

    def test_role_drift_and_extra_sa_grant_are_not_silently_repaired(self):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        statefile = self.root / "iam.json"
        original = statefile.read_text()
        for change in ("role", "grant", "impersonation", "unconditioned_delete"):
            iam = json.loads(original)
            if change == "role":
                iam["roles"]["drtsOpsDrillTemporary"]["includedPermissions"].append("cloudsql.instances.update")
            elif change == "grant":
                iam["project"]["bindings"].append({"role": "roles/owner", "members": [provision.MEMBER]})
            elif change == "impersonation":
                iam["sa"]["bindings"][0]["members"].append("allAuthenticatedUsers")
            else:
                iam["project"]["bindings"][1].pop("condition")
            statefile.write_text(json.dumps(iam))
            with self.subTest(change=change), self.assertRaises(drill.DrillError):
                provision.inventory(design, complete=True)

    def test_partial_apply_failure_can_be_retried_without_widening_or_readiness(self):
        design = provision.plan()
        original = provision.gc
        def denied(*args, **kwargs):
            if args[:2] == ("secrets", "add-iam-policy-binding"):
                raise drill.DrillError("simulated_iam_failure")
            return original(*args, **kwargs)
        with patch.object(provision, "gc", denied), self.assertRaises(drill.DrillError):
            provision.apply(design, provision.inventory(design))
        with self.assertRaises(drill.DrillError):
            provision.inventory(design, complete=True)
        provision.apply(design, provision.inventory(design))
        provision.inventory(design, complete=True)
        self.assertEqual(len(self.iam_writes()), 13)
        self.assertFalse((self.root / "ready.json").exists())

    def test_public_or_group_grant_is_not_assumed_to_exclude_drill_sa(self):
        for member in ("allAuthenticatedUsers", "group:operators@example.test"):
            with self.subTest(member=member), self.assertRaises(drill.DrillError):
                provision.audit_policy({"bindings": [{"role": "roles/owner", "members": [member]}]}, [])

    def test_confirmation_requires_exact_candidate_and_interactive_operator(self):
        sha = self.env["CANDIDATE_SHA"]
        with patch.dict(os.environ, {"GITHUB_ACTIONS": ""}), patch.object(sys.stdin, "isatty", return_value=True):
            with patch("builtins.input", return_value="yes"), self.assertRaises(drill.DrillError):
                provision.confirm("APPLY", sha)
            with patch("builtins.input", return_value=f"APPLY {provision.SA} {sha}"):
                provision.confirm("APPLY", sha)
        with patch.object(sys.stdin, "isatty", return_value=True), self.assertRaises(drill.DrillError):
            provision.confirm("APPLY", sha)  # GITHUB_ACTIONS blocks even a TTY

    def test_readiness_rejects_absent_wrong_candidate_provider_and_stale_receipts(self):
        receipt = {"candidate_sha": self.env["CANDIDATE_SHA"], "service_account": provision.SA,
                   "provider": "reviewed-provider", "checked_at": drill.iso(drill.utcnow()), "audit_sha256": "a" * 64}
        readiness.check(json.dumps(receipt), self.env["CANDIDATE_SHA"], "reviewed-provider")
        for key, value in (("candidate_sha", "0" * 40), ("provider", "other"), ("checked_at", "2020-01-01T00:00:00Z"), ("audit_sha256", "")):
            with self.subTest(key=key), self.assertRaises(drill.DrillError):
                readiness.check(json.dumps(dict(receipt, **{key: value})), self.env["CANDIDATE_SHA"], "reviewed-provider")
        with self.assertRaises(drill.DrillError):
            readiness.check("", self.env["CANDIDATE_SHA"], "reviewed-provider")

    def test_ready_publication_requires_complete_audit_and_confirmation(self):
        design = provision.plan()
        provision.apply(design, provision.inventory(design))
        original = provision.command
        def boundary(args, **kwargs):
            # Only the local git dirty check is isolated from in-progress edits.
            if args[:2] == ["git", "status"]:
                return ""
            return original(args, **kwargs)
        with patch.dict(os.environ, {"GITHUB_ACTIONS": ""}), patch.object(sys.stdin, "isatty", return_value=True), patch.object(provision, "command", boundary), patch.object(sys, "argv", ["provision", "--check-ready", "--output", str(self.root / "plan.json")]):
            with patch("builtins.input", return_value="yes"):
                self.assertEqual(provision.main(), 2)
                self.assertFalse((self.root / "ready.json").exists())
            with patch("builtins.input", return_value=f"READY {provision.SA} {self.env['CANDIDATE_SHA']}"):
                self.assertEqual(provision.main(), 0)
        receipt = json.loads((self.root / "ready.json").read_text())
        readiness.check(json.dumps(receipt), self.env["CANDIDATE_SHA"], design["provider"])

    def test_sweep_clean_inventory_and_audit_pass_without_any_delete(self):
        prior = drill.context(self.target)
        prior["clone_operation_id"] = "op1"
        drill.write(self.output, prior)
        output = self.root / "sweep.json"
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": "audit_lro"}):
            sweep.sweep(self.target, self.output, output)
        self.assertEqual(json.loads(output.read_text())["status"], "sweep_passed")
        self.assertFalse(self.deleted())

    def real_create_records(self):
        return json.loads(Path(__file__).with_name("create-audit-20261013.json").read_text())

    def sweep_real_records(self, records, *, success=False):
        target = "drts-dev-db-drill-38379371905-1"
        output = self.root / "sweep.json"
        (self.root / "audit.json").write_text(json.dumps(records))
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "38379371905"}):
            prior = drill.context(target)
            prior["clone_operation_id"] = "616d39b0-33fa-494f-a2da-36c000000032"
            drill.write(self.output, prior)
            if success:
                sweep.sweep(target, self.output, output)
            else:
                with self.assertRaises(drill.DrillError):
                    sweep.sweep(target, self.output, output)
        self.assertFalse(self.deleted())
        return json.loads(output.read_text())

    def test_sweep_real_clone_completion_and_create_check_pass(self):
        records = self.real_create_records()
        result = self.sweep_real_records(records, success=True)
        self.assertEqual(result["status"], "sweep_passed")
        self.assertEqual(len(result["create_audit_records"]), 3)
        self.assertEqual({r["destination"] for r in result["create_audit_records"]}, {"drts-dev-db-drill-38379371905-1"})

    def test_sweep_real_create_rejects_non_drill_and_foreign_project(self):
        for project, name in ((drill.PROJECT, "unexpected-instance"), ("other-project", "drts-dev-db-drill-38379371905-1")):
            records = self.real_create_records()
            records[2]["protoPayload"]["authorizationInfo"][0]["resourceAttributes"]["name"] = f"projects/{project}/instances/{name}"
            records[2]["resource"]["labels"]["database_id"] = f"{project}:{name}"
            with self.subTest(project=project, name=name):
                result = self.sweep_real_records(records)
                self.assertEqual(result["status"], "sweep_failed")
                if project == drill.PROJECT:
                    self.assertEqual(result["unexpected_destinations"], [name])
                    self.assertEqual(result["failure_code"], "non_drill_create_by_drill_sa")
                else:
                    self.assertEqual(result["failure_code"], "audit_create_resource_invalid")

    def test_sweep_real_create_rejects_unknown_malformed_and_conflicting_evidence(self):
        cases = ("absent", "denied", "other_permission", "missing_attributes", "wrong_service", "project_only", "extra_path",
                 "label_name", "label_project", "label_empty", "request_conflict", "authorization_conflict", "missing_identity", "null_labels", "malformed_request")
        for change in cases:
            records = self.real_create_records()
            record = records[2]
            payload = record["protoPayload"]
            authorization = payload["authorizationInfo"][0]
            if change == "absent":
                payload.pop("authorizationInfo")
            elif change == "denied":
                authorization["granted"] = False
            elif change == "other_permission":
                authorization["permission"] = "cloudsql.instances.get"
            elif change == "missing_attributes":
                authorization.pop("resourceAttributes")
            elif change == "wrong_service":
                authorization["resourceAttributes"]["service"] = "other.googleapis.com"
            elif change == "project_only":
                authorization["resourceAttributes"]["name"] = f"projects/{drill.PROJECT}"
            elif change == "extra_path":
                authorization["resourceAttributes"]["name"] += "/extra"
            elif change.startswith("label_"):
                record["resource"]["labels"]["database_id"] = {"label_name": f"{drill.PROJECT}:drts-dev-db-drill-other", "label_project": "other-project:drts-dev-db-drill-38379371905-1", "label_empty": ""}[change]
            elif change == "request_conflict":
                payload["request"] = {"body": {"name": "drts-dev-db-drill-other"}}
            elif change == "authorization_conflict":
                other = json.loads(json.dumps(authorization))
                other["resourceAttributes"]["name"] = f"projects/{drill.PROJECT}/instances/drts-dev-db-drill-other"
                payload["authorizationInfo"].append(other)
            elif change == "missing_identity":
                record.pop("insertId")
            elif change == "null_labels":
                record["resource"]["labels"] = None
            else:
                payload["request"] = []
            with self.subTest(change=change):
                result = self.sweep_real_records(records)
                self.assertEqual(result["status"], "sweep_failed")
                self.assertIn("failure_code", result)

    def test_sweep_real_create_optional_label_and_agreeing_sources(self):
        for change in ("no_label", "agreeing_request", "duplicate_authorization"):
            records = self.real_create_records()
            record = records[2]
            if change == "no_label":
                record.pop("resource")
            elif change == "agreeing_request":
                record["protoPayload"]["request"] = {"body": {"name": "drts-dev-db-drill-38379371905-1"}}
            else:
                record["protoPayload"]["authorizationInfo"] *= 2
            with self.subTest(change=change):
                self.assertEqual(self.sweep_real_records(records, success=True)["status"], "sweep_passed")

    def test_plan_limits_sql_create_to_drill_prefix(self):
        design = provision.plan()
        create = next(s for s in design["roles"] if s["id"] == "drtsOpsDrillCloneCreate")
        temporary = next(s for s in design["roles"] if s["id"] == "drtsOpsDrillTemporary")
        self.assertEqual(create["permissions"], ["cloudsql.instances.create"])
        self.assertEqual(create["expression"], temporary["expression"])
        self.assertIn("resource.service == 'sqladmin.googleapis.com'", create["expression"])
        self.assertIn("resource.name.startsWith('projects/drts-dev-devcc-20260825/instances/drts-dev-db-drill-')", create["expression"])
        self.assertFalse(self.iam_writes())

    def test_sweep_audits_create_destinations_with_existing_safety_boundary(self):
        prior = drill.context(self.target)
        prior["clone_operation_id"] = "op1"
        drill.write(self.output, prior)
        output = self.root / "sweep.json"
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": "audit_create"}):
            sweep.sweep(self.target, self.output, output)
        result = json.loads(output.read_text())
        self.assertEqual(result["status"], "sweep_passed")
        self.assertEqual(result["create_audit_records"][0]["method"], "cloudsql.instances.create")
        with patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": "audit_create_foreign"}), self.assertRaises(drill.DrillError):
            sweep.sweep(self.target, self.output, output)
        self.assertEqual(json.loads(output.read_text())["unexpected_destinations"], ["unexpected-extra-instance"])
        self.assertFalse(self.deleted())

    def test_sweep_window_covers_restore_run_with_fifteen_minute_margin(self):
        prior = drill.context(self.target)
        prior["started_at"] = drill.iso(drill.utcnow() - sweep.dt.timedelta(minutes=50))
        drill.write(self.output, prior)
        output = self.root / "sweep.json"
        sweep.sweep(self.target, self.output, output)
        result = json.loads(output.read_text())
        expected = drill.timestamp(prior["started_at"]) - sweep.dt.timedelta(minutes=15)
        self.assertEqual(drill.timestamp(result["audit_window_start"]), expected)
        query = next(call[3] for call in self.calls() if call[1:3] == ["logging", "read"])
        self.assertIn(f'timestamp>="{drill.iso(expected)}"', query)
        self.assertIn(f'timestamp<="{result["audit_window_end"]}"', query)

    def test_sweep_without_restore_receipt_uses_bounded_preflight_window(self):
        output = self.root / "sweep.json"
        sweep.sweep(self.target, self.output, output)
        result = json.loads(output.read_text())
        self.assertEqual(drill.timestamp(result["audit_window_start"]), drill.timestamp(result["started_at"]) - sweep.dt.timedelta(minutes=15))

    def test_sweep_rejects_invalid_restore_start_before_query(self):
        prior = drill.context(self.target)
        for value in (None, "bad", drill.iso(drill.utcnow() + sweep.dt.timedelta(hours=1))):
            drill.write(self.output, dict(prior, started_at=value))
            with self.subTest(value=value), self.assertRaises(drill.DrillError):
                sweep.sweep(self.target, self.output, self.root / "sweep.json")
        self.assertFalse(any(call[1:3] == ["logging", "read"] for call in self.calls()))

    def test_sweep_logging_timeout_is_bounded_sanitized_and_fails_closed(self):
        prior = drill.context(self.target)
        drill.write(self.output, prior)
        output = self.root / "sweep.json"
        original = drill.subprocess.run
        timeouts = []
        def boundary(args, **kwargs):
            if args[:3] == ["gcloud", "logging", "read"]:
                timeouts.append(kwargs["timeout"])
                raise subprocess.TimeoutExpired(args, kwargs["timeout"], output="TOP-SECRET", stderr="TOP-SECRET")
            return original(args, **kwargs)
        with patch.object(drill.subprocess, "run", boundary), self.assertRaises(drill.DrillError):
            sweep.sweep(self.target, self.output, output)
        result = json.loads(output.read_text())
        self.assertEqual(result["failure_code"], "audit_read_timeout")
        self.assertEqual(result["status"], "sweep_failed")
        self.assertEqual(result["remaining_drill_instances"], [])
        self.assertLessEqual(sum(timeouts) + 3 * 20 + 90, 260)
        self.assertNotIn("TOP-SECRET", output.read_text())
        self.assertFalse(self.deleted())

    def test_sweep_retries_transient_logging_timeout(self):
        prior = drill.context(self.target)
        prior["clone_operation_id"] = "op1"
        drill.write(self.output, prior)
        original = drill.subprocess.run
        attempts = []
        def boundary(args, **kwargs):
            if args[:3] == ["gcloud", "logging", "read"]:
                attempts.append(1)
                if len(attempts) == 1:
                    raise subprocess.TimeoutExpired(args, kwargs["timeout"])
            return original(args, **kwargs)
        output = self.root / "sweep.json"
        with patch.object(drill.subprocess, "run", boundary):
            sweep.sweep(self.target, self.output, output)
        self.assertEqual(json.loads(output.read_text())["status"], "sweep_passed")
        self.assertEqual(len(attempts), 2)

    def test_sweep_rejects_leftovers_foreign_creates_missing_and_truncated_audit(self):
        prior = drill.context(self.target)
        prior["clone_operation_id"] = "op1"
        drill.write(self.output, prior)
        output = self.root / "sweep.json"
        for scenario in ("leftover", "audit_foreign", "audit_unknown", "audit_empty", "audit_denied", "audit_truncated", "audit_lro_unknown"):
            with self.subTest(scenario=scenario), patch.dict(os.environ, {"DRILL_FAKE_SCENARIO": scenario}), self.assertRaises(drill.DrillError):
                sweep.sweep(self.target, self.output, output)
            result = json.loads(output.read_text())
            self.assertEqual(result["status"], "sweep_failed")
            if scenario == "leftover":
                self.assertEqual(result["remaining_drill_instances"], ["drts-dev-db-drill-999-1"])
            if scenario == "audit_foreign":
                self.assertEqual(result["unexpected_destinations"], ["unexpected-extra-clone"])
            self.assertNotIn("TOP-SECRET", output.read_text())
        self.assertFalse(self.deleted())

    def test_sweep_cross_base_and_invalid_base_keep_audit_and_restore_cleanup(self):
        self.output = self.root / "restore.json"
        restore = self.execute(success=True)
        self.assertEqual(restore["cleanup"]["status"], "deleted")
        self.assertTrue(self.deleted())
        original = json.loads(self.output.read_text())
        sweep_file = self.root / "sweep.json"
        for changed in ("0" * 40, None, "not-a-sha"):
            with self.subTest(base_sha=changed):
                prior = dict(original)
                if changed is None:
                    prior.pop("base_sha")
                else:
                    prior["base_sha"] = changed
                drill.write(self.output, prior)
                before = len([call for call in self.calls() if call[1:3] == ["logging", "read"]])
                with self.assertRaisesRegex(drill.DrillError, "sweep_failed_operator_inspection_required"):
                    sweep.sweep(self.target, self.output, sweep_file)
                receipt = json.loads(sweep_file.read_text())
                self.assertEqual(receipt["failure_code"], "sweep_base_mismatch")
                self.assertEqual(receipt["status"], "sweep_failed")
                self.assertEqual(receipt["base_sha"], original["base_sha"])
                self.assertGreater(len([call for call in self.calls() if call[1:3] == ["logging", "read"]]), before)
                self.assertEqual(receipt["remaining_drill_instances"], [])
                self.assertTrue(any(r["destination"] == self.target for r in receipt["create_audit_records"]))
        drill.write(self.output, {})  # Existing but empty is not an absent receipt.
        with self.assertRaises(drill.DrillError):
            sweep.sweep(self.target, self.output, sweep_file)
        self.assertEqual(json.loads(sweep_file.read_text())["failure_code"], "sweep_evidence_mismatch")
        for change, value in (("candidate_sha", "0" * 40), ("run_url", "https://example.test/other"),
                              ("run_attempt", "2")):
            with self.subTest(identity=change):
                drill.write(self.output, dict(original, **{change: value}))
                with self.assertRaises(drill.DrillError):
                    sweep.sweep(self.target, self.output, sweep_file)
                self.assertEqual(json.loads(sweep_file.read_text())["failure_code"], "sweep_evidence_mismatch")
        drill.write(self.output, original)
        sweep.sweep(self.target, self.output, sweep_file)
        self.assertEqual(json.loads(sweep_file.read_text())["status"], "sweep_passed")
        self.assertEqual(json.loads(sweep_file.read_text())["base_sha"], original["base_sha"])

    def test_live_artifact_validator_rejects_both_base_directions_and_identity_drift(self):
        self.output = self.root / "restore.json"
        drill.write(self.root / "readiness.json", {"candidate_sha": self.env["CANDIDATE_SHA"],
                    "service_account": provision.SA, "checked_at": drill.iso(drill.utcnow()),
                    "audit_sha256": "a" * 64})
        restore = self.execute(success=True)
        sweep_file = self.root / "sweep.json"
        sweep.sweep(self.target, self.output, sweep_file)
        receipt = json.loads(sweep_file.read_text())
        self.assertEqual(live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1"),
                         {"restore_readback": "passed", "capacity": "not_evaluated", "scheduled_restart": "not_evaluated"})
        self.assertEqual(restore["cleanup"]["status"], "deleted")
        self.assertTrue(self.deleted())
        for file, original in ((self.output, restore), (sweep_file, receipt)):
            for change, value, error in (("base_sha", "0" * 40, "base_mismatch"),
                                         ("base_sha", None, "base_missing"),
                                         ("base_sha", "invalid", "base_missing"),
                                         ("candidate_sha", "0" * 40, "candidate_or_run_mismatch"),
                                         ("run_url", "https://example.test/other", "candidate_or_run_mismatch"),
                                         ("run_attempt", "2", "candidate_or_run_mismatch"),
                                         ("target", "drts-dev-db-drill-123-2", "target_mismatch")):
                with self.subTest(file=file.name, change=change, value=value):
                    altered = dict(original)
                    if value is None:
                        altered.pop(change)
                    else:
                        altered[change] = value
                    drill.write(file, altered)
                    with self.assertRaisesRegex(drill.DrillError, error):
                        live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")
                    drill.write(file, original)
        self.assertEqual(live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")["restore_readback"], "passed")

    def test_live_artifact_validator_recomputes_readback_and_never_claims_capacity(self):
        self.output = self.root / "restore.json"
        ready = {"candidate_sha": self.env["CANDIDATE_SHA"], "service_account": provision.SA,
                 "checked_at": drill.iso(drill.utcnow()), "audit_sha256": "a" * 64}
        drill.write(self.root / "readiness.json", ready)
        restore = self.execute(success=True)
        sweep.sweep(self.target, self.output, self.root / "sweep.json")
        result = live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")
        self.assertEqual(result["capacity"], "not_evaluated")
        self.assertEqual(result["scheduled_restart"], "not_evaluated")
        # Only the sweep receipt's full, well-formed base differs. All run,
        # target, candidate and readback fields remain valid and unchanged.
        sweep_file = self.root / "sweep.json"
        original_sweep = json.loads(sweep_file.read_text())
        drill.write(sweep_file, dict(original_sweep, base_sha="0" * 40))
        with self.assertRaisesRegex(drill.DrillError, "base_mismatch"):
            live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")
        drill.write(sweep_file, original_sweep)
        restore["clone_readback"]["tables"][0]["row_count"] += 1
        drill.write(self.output, restore)
        with self.assertRaises(drill.DrillError):
            live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")
        self.output.unlink()
        with self.assertRaises(OSError):
            live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")

    def passing_receipts(self):
        """Real generator and sweep output (offline CLIs) that the validator accepts."""
        self.output = self.root / "restore.json"
        drill.write(self.root / "readiness.json", {"candidate_sha": self.env["CANDIDATE_SHA"],
                    "service_account": provision.SA, "checked_at": drill.iso(drill.utcnow()),
                    "audit_sha256": "a" * 64})
        restore = self.execute(success=True)
        sweep.sweep(self.target, self.output, self.root / "sweep.json")
        self.assert_validates()
        return restore, json.loads((self.root / "sweep.json").read_text())

    def assert_validates(self):
        self.assertEqual(live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1"),
                         {"restore_readback": "passed", "capacity": "not_evaluated", "scheduled_restart": "not_evaluated"})

    def assert_refused(self, code):
        with self.assertRaisesRegex(drill.DrillError, f"^{code}$"):
            live_evidence.validate(self.root, self.env["CANDIDATE_SHA"], "123", "1")

    def test_live_artifact_validator_rejects_query_longer_than_runnable_to_readable_window(self):
        restore, _ = self.passing_receipts()
        # One generated receipt; only the query duration changes (window is 0.05s).
        window = restore["rto_readable_seconds"] - restore["rto_runnable_seconds"]
        self.assertAlmostEqual(window, 0.05)
        for query, accepted in ((0.01, True), (0.06, False), (90, False)):
            with self.subTest(query=query):
                drill.write(self.output, dict(restore, readback_query_seconds=query))
                if accepted:
                    self.assert_validates()
                else:
                    self.assert_refused("readback_query_exceeds_window")
                cli = subprocess.run([sys.executable, str(INFRA / "validate_live_evidence.py"), "--folder", str(self.root),
                                      "--candidate", self.env["CANDIDATE_SHA"], "--run-id", "123", "--attempt", "1"],
                                     capture_output=True, text=True, timeout=30)
                self.assertEqual(cli.returncode, 0 if accepted else 1)
                self.assertEqual("'restore_readback': 'passed'" in cli.stdout, accepted)
                self.assertEqual("no live acceptance" in cli.stderr, not accepted)

        def timings(runnable, readable, query):
            drill.write(self.output, dict(restore, rto_runnable_seconds=runnable, rto_readable_seconds=readable,
                                          readback_query_seconds=query))

        # 600 and 690 are exact, so the edge is exact too: equal and up to two
        # ulps of 690 pass, the next representable value does not.
        limit = 90 + 2 * math.ulp(690.0)
        for query, accepted in ((0.2, True), (90, True), (90.0, True), (limit, True),
                                (math.nextafter(limit, math.inf), False), (90.000001, False), (3599.0, False)):
            with self.subTest(runnable=600, readable=690, query=query):
                timings(600.0, 690.0, query)
                self.assert_validates() if accepted else self.assert_refused("readback_query_exceeds_window")
        with self.subTest("no time between runnable and readable"):
            timings(600.0, 600.0, 0.01)
            self.assert_refused("readback_query_exceeds_window")

        # A query filling the whole window is legal. These clock readings round so
        # that it lands just above the recorded difference; it must still pass.
        for started, runnable_at, readable_at in ((11.094878838, 1628.835159565, 1701.940991684),
                                                  (20.347089902, 121.212405222, 121.748416011),
                                                  (516.656940252, 1813.342686856, 1826.40831013)):
            with self.subTest(started=started):
                runnable, readable, query = runnable_at - started, readable_at - started, readable_at - runnable_at
                self.assertGreater(query, readable - runnable)
                timings(runnable, readable, query)
                self.assert_validates()
                timings(runnable, readable, query + 1e-9)
                self.assert_refused("readback_query_exceeds_window")

    def test_live_artifact_validator_keeps_timing_cleanup_and_audit_refusals(self):
        restore, receipt = self.passing_receipts()
        for key in ("rto_runnable_seconds", "rto_readable_seconds", "readback_query_seconds"):
            for value in (math.nan, math.inf, -math.inf, 0, -0.01, 3600, True, "0.01", None):
                with self.subTest(key=key, value=value):
                    drill.write(self.output, dict(restore, **{key: value}))
                    self.assert_refused("timing_missing")
            with self.subTest(key=key, value="absent"):
                drill.write(self.output, {k: v for k, v in restore.items() if k != key})
                self.assert_refused("timing_missing")
        for change, code in (({"rto_runnable_seconds": 0.07}, "rto_order_invalid"),
                             ({"status": "failed"}, "restore_or_cleanup_failed"),
                             ({"cleanup": {"status": "unconfirmed"}}, "restore_or_cleanup_failed"),
                             ({"cleanup": dict(restore["cleanup"], confirmed_at="2020-01-01T00:00:00Z")}, "cleanup_order_invalid"),
                             ({"clone_operation_id": None}, "clone_operation_missing")):
            with self.subTest(restore=change):
                drill.write(self.output, dict(restore, **change))
                self.assert_refused(code)
        drill.write(self.output, restore)
        for change, code in (({"status": "sweep_failed"}, "sweep_failed"),
                             ({"remaining_drill_instances": [self.target]}, "sweep_failed"),
                             ({"unexpected_destinations": ["other"]}, "sweep_failed"),
                             ({"create_audit_records": []}, "clone_audit_missing")):
            with self.subTest(sweep=change):
                drill.write(self.root / "sweep.json", dict(receipt, **change))
                self.assert_refused(code)
        drill.write(self.root / "sweep.json", receipt)
        self.assert_validates()


class SchedulerRestartAssessmentTest(unittest.TestCase):
    """Offline synthetic tests for assess_scheduler_restart.py (no live calls)."""

    MAIL_JOB = "drts-dev-mail-outbox-drain"
    REMINDER_JOB = "drts-dev-approval-timeout-reminders-run"
    REV_A = "drts-dev-api-00042-trm"
    REV_B = "drts-dev-api-00043-cq8"
    DIGEST_A = "sha256:" + "1" * 64
    DIGEST_B = "sha256:" + "2" * 64
    SHA_A = "a" * 40
    SHA_B = "b" * 40
    WINDOW_START = "2026-10-02T18:30:00Z"
    WINDOW_END = "2026-10-02T18:41:00Z"
    RESTARTED_AT = "2026-10-02T18:35:30Z"

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="scheduler-restart-unit-")
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def _schedules(self):
        # Match infra/gcp/dev/scheduler/provision-dev-scheduler.sh (1m and 5m).
        return {
            self.MAIL_JOB: "* * * * *",
            self.REMINDER_JOB: "*/5 * * * *",
        }

    def _sched_entry(
        self,
        insert_id,
        ts,
        job_id,
        *,
        rpc_status="OK",
        http_status=201,
        project=drill.PROJECT,
        region=drill.REGION,
        omit_status=False,
        omit_http=False,
        extra_payload=None,
    ):
        payload = {"@type": scheduler_restart.ATTEMPT_FINISHED_TYPE}
        if not omit_status:
            payload["status"] = rpc_status
        if extra_payload:
            payload.update(extra_payload)
        entry = {
            "insertId": insert_id,
            "timestamp": ts,
            "resource": {
                "type": "cloud_scheduler_job",
                "labels": {
                    "project_id": project,
                    "location": region,
                    "job_id": job_id,
                },
            },
            "jsonPayload": payload,
        }
        if not omit_http:
            entry["httpRequest"] = {"status": http_status}
        return entry

    def _run_entry(
        self,
        insert_id,
        ts,
        revision,
        *,
        http_status=201,
        method="POST",
        url="https://drts-dev-api.example.invalid/api/internal/scheduled-tasks/mail-outbox/drain",
        project=drill.PROJECT,
        region=drill.REGION,
        service=scheduler_restart.SERVICE,
        extra_http=None,
    ):
        http_req = {"status": http_status, "requestMethod": method, "requestUrl": url}
        if extra_http:
            http_req.update(extra_http)
        return {
            "insertId": insert_id,
            "timestamp": ts,
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": project,
                    "location": region,
                    "service_name": service,
                    "revision_name": revision,
                },
            },
            "httpRequest": http_req,
        }

    def _baseline_scheduler(self):
        entries = []
        # 1-minute mail job at minutes 30..40 (11 attempts).
        for minute in range(30, 41):
            entries.append(
                self._sched_entry(
                    f"mail-{minute}",
                    f"2026-10-02T18:{minute:02d}:00.100000Z",
                    self.MAIL_JOB,
                )
            )
        # 5-minute reminder job at minutes 30, 35, 40 (3 attempts).
        for minute in (30, 35, 40):
            entries.append(
                self._sched_entry(
                    f"rem-{minute}",
                    f"2026-10-02T18:{minute:02d}:02.200000Z",
                    self.REMINDER_JOB,
                )
            )
        return entries

    def _baseline_runs(self, *, revisions=None):
        revs = revisions or [self.REV_A]
        entries = []
        for minute in range(30, 41):
            if len(revs) == 1:
                rev = revs[0]
            else:
                rev = revs[0] if minute <= 35 else revs[1]
            entries.append(
                self._run_entry(
                    f"run-{minute}",
                    f"2026-10-02T18:{minute:02d}:00.200000Z",
                    rev,
                )
            )
        return entries

    def _revision_map(self):
        return {
            self.REV_A: {
                "image_digest": f"us-central1-docker.pkg.dev/{drill.PROJECT}/drts/api@{self.DIGEST_A}",
                "candidate_sha": self.SHA_A,
            },
            self.REV_B: {
                "status": {
                    "imageDigest": f"us-central1-docker.pkg.dev/{drill.PROJECT}/drts/api@{self.DIGEST_B}"
                },
                "candidate_sha": self.SHA_B,
            },
        }

    def _restart_receipt(self, **overrides):
        receipt = {
            "receipt_id": "restart-receipt-001",
            "restart_type": "controlled_revision_restart",
            "project": drill.PROJECT,
            "region": drill.REGION,
            "service": scheduler_restart.SERVICE,
            "restarted_at": self.RESTARTED_AT,
            "before_revision": self.REV_A,
            "after_revision": self.REV_B,
            "jobs": [self.MAIL_JOB, self.REMINDER_JOB],
        }
        receipt.update(overrides)
        return receipt

    def _write_json(self, name, data):
        path = self.root / name
        path.write_text(json.dumps(data))
        return path

    def _run_cli(self, args, *, env=None):
        return subprocess.run(
            [sys.executable, str(INFRA / "assess_scheduler_restart.py"), *args],
            capture_output=True,
            text=True,
            timeout=15,
            env=env,
        )

    def test_minimal_repro_revision_change_without_receipt_is_not_established(self):
        result = scheduler_restart.assess(
            scheduler_records=self._baseline_scheduler(),
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=None,
        )
        self.assertEqual(result["verdict"], "restart_not_established")
        self.assertNotEqual(result["verdict"], "restart_continuity_observed")
        self.assertTrue(result["cloud_run"]["revision_changed"])
        self.assertEqual(result["cloud_run"]["observed_revisions"], [self.REV_A, self.REV_B])
        self.assertIn("missing_restart_receipt", result["verdict_reasons"])
        self.assertIn("revision_change_only_not_controlled_restart", result["verdict_reasons"])
        for job_id in (self.MAIL_JOB, self.REMINDER_JOB):
            self.assertEqual(result["jobs"][job_id]["restart_status"], "restart_not_established")

    def test_minimal_repro_first_post_restart_http_500_is_not_continuity_observed(self):
        sched = [
            entry if entry["insertId"] != "mail-36"
            else self._sched_entry(
                "1un2xt6e5p9vr",
                "2026-10-02T18:36:03.446154129Z",
                self.MAIL_JOB,
                rpc_status="INTERNAL",
                http_status=500,
                extra_payload={"debugInfo": "URL_UNREACHABLE-UNREACHABLE_5xx"},
            )
            for entry in self._baseline_scheduler()
        ]
        result = scheduler_restart.assess(
            scheduler_records=sched,
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(result["verdict"], "restart_degraded")
        self.assertNotEqual(result["verdict"], "restart_continuity_observed")
        mail = result["jobs"][self.MAIL_JOB]
        self.assertEqual(mail["after_restart"]["first_attempt_outcome"], "failed")
        self.assertEqual(mail["after_restart"]["first_attempt_insert_id"], "1un2xt6e5p9vr")
        self.assertEqual(mail["after_restart"]["first_attempt_timestamp"], "2026-10-02T18:36:03.446154129Z")
        self.assertGreater(mail["after_restart"]["succeeded_count"], 0)
        self.assertEqual([f["insert_id"] for f in mail["failed_attempts"]], ["1un2xt6e5p9vr"])
        self.assertEqual(mail["failed_attempts"][0]["http_status"], 500)
        self.assertIn("first_post_restart_attempt_not_succeeded", mail["restart_reasons"])
        self.assertNotIn("URL_UNREACHABLE", json.dumps(result))

    def test_minimal_repro_export_count_at_query_limit_fails_nonzero(self):
        sched = self._baseline_scheduler()
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        with self.assertRaisesRegex(drill.DrillError, "scheduler_export_limit_reached"):
            scheduler_restart.assess(
                scheduler_records=sched,
                run_records=runs,
                schedules=self._schedules(),
                revision_map=self._revision_map(),
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=len(sched),
                run_limit=100,
                restart_receipt=self._restart_receipt(),
            )
        with self.assertRaisesRegex(drill.DrillError, "run_export_limit_reached"):
            scheduler_restart.assess(
                scheduler_records=sched,
                run_records=runs,
                schedules=self._schedules(),
                revision_map=self._revision_map(),
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=len(runs),
                restart_receipt=self._restart_receipt(),
            )
        # Raw count at limit fails even when duplicates reduce deduplicated count below limit.
        duplicated = sched + [sched[0]]
        sched_path = self._write_json("sched-dup.json", duplicated)
        run_path = self._write_json("run.json", runs)
        schedules_path = self._write_json("schedules.json", self._schedules())
        rev_path = self._write_json("revisions.json", self._revision_map())
        receipt_path = self._write_json("receipt.json", self._restart_receipt())
        proc = self._run_cli([
            "--scheduler-export", str(sched_path),
            "--run-export", str(run_path),
            "--schedules", str(schedules_path),
            "--revision-map", str(rev_path),
            "--window-start", self.WINDOW_START,
            "--window-end", self.WINDOW_END,
            "--scheduler-limit", str(len(duplicated)),
            "--run-limit", "100",
            "--restart-receipt", str(receipt_path),
        ])
        self.assertEqual(proc.returncode, 1)
        self.assertIn("scheduler_export_limit_reached", proc.stderr)
        self.assertNotIn("restart_continuity_observed", proc.stdout)

    def test_controlled_restart_with_before_and_after_successes_and_bound_candidates(self):
        result = scheduler_restart.assess(
            scheduler_records=self._baseline_scheduler(),
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(result["verdict"], "restart_continuity_observed")
        self.assertEqual(result["candidate_binding"], "candidate_bound")
        self.assertEqual(result["unbound_revisions"], [])
        self.assertEqual(result["revisions"][self.REV_A]["image_digest_sha256"], self.DIGEST_A)
        self.assertEqual(result["revisions"][self.REV_A]["candidate_sha"], self.SHA_A)
        self.assertEqual(result["revisions"][self.REV_B]["image_digest_sha256"], self.DIGEST_B)
        self.assertEqual(result["revisions"][self.REV_B]["candidate_sha"], self.SHA_B)
        self.assertEqual(result["live_acceptance_status"], "not_live_acceptance")
        self.assertIn("does not establish live acceptance", result["live_acceptance_notice"])
        self.assertEqual(result["cloud_run"]["role"], "corroboration_only_not_attempt_outcome")
        self.assertEqual(result["cloud_run"]["revision_corroboration"]["status"], "corroborated")
        self.assertEqual(result["cloud_run"]["revision_corroboration"]["reasons"], [])
        self.assertEqual(result["jobs"][self.MAIL_JOB]["expected_tick_count"], 11)
        self.assertEqual(result["jobs"][self.MAIL_JOB]["pending_window_end_ticks"], ["2026-10-02T18:41:00Z"])
        self.assertEqual(result["jobs"][self.REMINDER_JOB]["expected_tick_count"], 3)
        self.assertEqual(result["jobs"][self.REMINDER_JOB]["pending_window_end_ticks"], [])
        for job_id in (self.MAIL_JOB, self.REMINDER_JOB):
            job = result["jobs"][job_id]
            self.assertEqual(job["restart_status"], "restart_continuity_observed")
            self.assertEqual(job["failed_attempts"], [])
            self.assertEqual(job["unconfirmed_attempts"], [])
            self.assertEqual(job["missed_ticks"], [])
            self.assertEqual(job["missed_tick_count"], 0)
            self.assertEqual(job["covered_tick_count"], job["expected_tick_count"])
            self.assertGreater(job["before_restart"]["succeeded_count"], 0)
            self.assertGreater(job["after_restart"]["succeeded_count"], 0)

    def test_attempt_classification_matches_confirm_job_attempt_and_ignores_cloud_run_2xx(self):
        # Verify exact 16 non-OK google.rpc.Code names match confirm-job-attempt.sh.
        cases = [
            ("OK", 500, False, False, "succeeded", "rpc_status_ok"),
            ("INTERNAL", 200, False, False, "failed", "rpc_status_failed"),
            ("PERMISSION_DENIED", 201, False, False, "failed", "rpc_status_failed"),
            ("UNAUTHENTICATED", 204, False, False, "failed", "rpc_status_failed"),
            ("", 200, False, False, "succeeded", "http_2xx_fallback"),
            ("", 201, False, False, "succeeded", "http_2xx_fallback"),
            ("", 204, False, False, "succeeded", "http_2xx_fallback"),
            (None, 200, True, False, "succeeded", "http_2xx_fallback"),
            ("MYSTERY_CODE", 202, False, False, "succeeded", "http_2xx_fallback"),
            ("", 500, False, False, "unconfirmed", "status_and_http_indecisive"),
            ("", 401, False, False, "unconfirmed", "status_and_http_indecisive"),
            (None, None, True, True, "unconfirmed", "status_and_http_indecisive"),
            ("MYSTERY_CODE", 403, False, False, "unconfirmed", "status_and_http_indecisive"),
        ]
        for idx, (rpc, http, omit_rpc, omit_http, expected_outcome, expected_reason) in enumerate(cases):
            with self.subTest(case=idx, rpc=rpc, http=http):
                sched = list(self._baseline_scheduler())
                sched[5] = self._sched_entry(
                    f"probe-{idx}",
                    "2026-10-02T18:35:00.100000Z",
                    self.MAIL_JOB,
                    rpc_status=rpc,
                    http_status=http,
                    omit_status=omit_rpc,
                    omit_http=omit_http,
                )
                # Cloud Run logs HTTP 201 at the exact same timestamp; must never flip attempt outcome.
                runs = list(self._baseline_runs(revisions=[self.REV_A, self.REV_B])) + [
                    self._run_entry("run-same-ts", "2026-10-02T18:35:00.100000Z", self.REV_A, http_status=201)
                ]
                result = scheduler_restart.assess(
                    scheduler_records=sched,
                    run_records=runs,
                    schedules=self._schedules(),
                    revision_map=self._revision_map(),
                    window_start=self.WINDOW_START,
                    window_end=self.WINDOW_END,
                    scheduler_limit=100,
                    run_limit=100,
                    restart_receipt=self._restart_receipt(),
                )
                mail = result["jobs"][self.MAIL_JOB]
                if expected_outcome == "succeeded":
                    self.assertEqual(mail["failed_attempts"], [])
                    self.assertEqual(mail["unconfirmed_attempts"], [])
                    self.assertEqual(result["verdict"], "restart_continuity_observed")
                elif expected_outcome == "failed":
                    self.assertEqual(mail["failed_attempts"][0]["insert_id"], f"probe-{idx}")
                    self.assertEqual(mail["failed_attempts"][0]["classification_reason"], expected_reason)
                    self.assertEqual(result["verdict"], "restart_degraded")
                else:
                    self.assertEqual(mail["unconfirmed_attempts"][0]["insert_id"], f"probe-{idx}")
                    self.assertEqual(mail["unconfirmed_attempts"][0]["classification_reason"], expected_reason)
                    if rpc == "MYSTERY_CODE":
                        self.assertEqual(mail["unconfirmed_attempts"][0]["rpc_status"], "UNRECOGNIZED_STATUS")
                        self.assertNotIn("MYSTERY_CODE", json.dumps(result))
                    self.assertEqual(result["verdict"], "restart_degraded")
        for code in scheduler_restart.FAILED_RPC_STATUSES:
            self.assertEqual(scheduler_restart.classify_attempt(code, 200), ("failed", "rpc_status_failed"))
        self.assertEqual(len(scheduler_restart.FAILED_RPC_STATUSES), 16)

    def test_deduplication_order_independence_and_insert_id_conflict_rejection(self):
        sched = self._baseline_scheduler()
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        base = scheduler_restart.assess(
            scheduler_records=sched,
            run_records=runs,
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=200,
            run_limit=200,
            restart_receipt=self._restart_receipt(),
        )
        reordered = scheduler_restart.assess(
            scheduler_records=list(reversed(sched)) + sched[:4],
            run_records=list(reversed(runs)) + runs[:3],
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=200,
            run_limit=200,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(base, reordered)

        # +00:00 vs Z equivalent timestamp is accepted as identical duplicate.
        z_dup = dict(sched[0], timestamp=sched[0]["timestamp"].replace("Z", "+00:00"))
        equiv = scheduler_restart.assess(
            scheduler_records=sched + [z_dup],
            run_records=runs,
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=200,
            run_limit=200,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(base, equiv)

        # Scheduler conflicts by insertId must fail closed.
        for label, mutated in (
            ("rpc_status", self._sched_entry("mail-30", "2026-10-02T18:30:00.100000Z", self.MAIL_JOB, rpc_status="INTERNAL")),
            ("http_status", self._sched_entry("mail-30", "2026-10-02T18:30:00.100000Z", self.MAIL_JOB, http_status=200)),
            ("timestamp", self._sched_entry("mail-30", "2026-10-02T18:30:00.100001Z", self.MAIL_JOB)),
            ("nanoseconds", self._sched_entry("mail-30", "2026-10-02T18:30:00.100000999Z", self.MAIL_JOB)),
            ("job_id", self._sched_entry("mail-30", "2026-10-02T18:30:00.100000Z", self.REMINDER_JOB)),
        ):
            with self.subTest(scheduler_conflict=label), self.assertRaisesRegex(drill.DrillError, "conflicting_duplicate_insert_id"):
                scheduler_restart.assess(
                    scheduler_records=sched + [mutated],
                    run_records=runs,
                    schedules=self._schedules(),
                    revision_map=self._revision_map(),
                    window_start=self.WINDOW_START,
                    window_end=self.WINDOW_END,
                    scheduler_limit=200,
                    run_limit=200,
                )

        # Cloud Run conflicts by insertId (including requestUrl) must fail closed.
        for label, mutated in (
            ("revision_name", self._run_entry("run-30", "2026-10-02T18:30:00.200000Z", self.REV_B)),
            ("http_status", self._run_entry("run-30", "2026-10-02T18:30:00.200000Z", self.REV_A, http_status=500)),
            ("requestUrl", self._run_entry("run-30", "2026-10-02T18:30:00.200000Z", self.REV_A, url="https://other.example.invalid/different")),
        ):
            with self.subTest(run_conflict=label), self.assertRaisesRegex(drill.DrillError, "conflicting_duplicate_insert_id"):
                scheduler_restart.assess(
                    scheduler_records=sched,
                    run_records=runs + [mutated],
                    schedules=self._schedules(),
                    revision_map=self._revision_map(),
                    window_start=self.WINDOW_START,
                    window_end=self.WINDOW_END,
                    scheduler_limit=200,
                    run_limit=200,
                )

    def test_schedule_interval_gap_detection_lists_every_gap_failure_and_unconfirmed(self):
        # Drop mail-32 (120s gap) and mail-40 (trailing gap), drop rem-35 (600s gap),
        # and make mail-33 failed + mail-34 unconfirmed.
        sched = [
            e for e in self._baseline_scheduler()
            if e["insertId"] not in {"mail-30", "mail-32", "mail-40", "rem-35"}
        ]
        sched = [
            self._sched_entry("mail-33", "2026-10-02T18:33:00.100000Z", self.MAIL_JOB, rpc_status="DEADLINE_EXCEEDED", http_status=504)
            if e["insertId"] == "mail-33"
            else self._sched_entry("mail-34", "2026-10-02T18:34:00.100000Z", self.MAIL_JOB, rpc_status="", http_status=401)
            if e["insertId"] == "mail-34"
            else e
            for e in sched
        ]
        # Shift window start 2 minutes earlier to trigger leading window_start_gap on mail (first at 18:31).
        result = scheduler_restart.assess(
            scheduler_records=sched,
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start="2026-10-02T18:28:00Z",
            window_end="2026-10-02T18:42:00Z",
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(result["verdict"], "restart_degraded")
        mail = result["jobs"][self.MAIL_JOB]
        self.assertEqual(mail["expected_tick_count"], 14)
        self.assertEqual(mail["covered_tick_count"], 8)
        self.assertEqual(mail["pending_window_end_ticks"], ["2026-10-02T18:42:00Z"])
        self.assertEqual(
            [(m["scheduled_tick"], m["kind"]) for m in mail["missed_ticks"]],
            [
                ("2026-10-02T18:28:00Z", "window_start_missed"),
                ("2026-10-02T18:29:00Z", "window_start_missed"),
                ("2026-10-02T18:30:00Z", "window_start_missed"),
                ("2026-10-02T18:32:00Z", "between_attempts_missed"),
                ("2026-10-02T18:40:00Z", "window_end_missed"),
                ("2026-10-02T18:41:00Z", "window_end_missed"),
            ],
        )
        between = mail["missed_ticks"][3]
        self.assertEqual(between["previous_insert_id"], "mail-31")
        self.assertEqual(between["next_insert_id"], "mail-33")
        self.assertEqual(between["observed_interval_seconds"], 120.0)
        self.assertEqual([f["insert_id"] for f in mail["failed_attempts"]], ["mail-33"])
        self.assertEqual([u["insert_id"] for u in mail["unconfirmed_attempts"]], ["mail-34"])
        self.assertIn("missed_scheduled_ticks_present", mail["restart_reasons"])
        self.assertIn("failed_attempts_present", mail["restart_reasons"])
        self.assertIn("unconfirmed_attempts_present", mail["restart_reasons"])

        rem = result["jobs"][self.REMINDER_JOB]
        self.assertEqual(rem["expected_tick_count"], 3)
        self.assertEqual(rem["covered_tick_count"], 2)
        self.assertEqual(rem["max_interval_seconds"], 600.0)
        self.assertEqual(
            [(m["scheduled_tick"], m["kind"]) for m in rem["missed_ticks"]],
            [("2026-10-02T18:35:00Z", "between_attempts_missed")],
        )
        self.assertEqual(rem["missed_ticks"][0]["previous_insert_id"], "rem-30")
        self.assertEqual(rem["missed_ticks"][0]["next_insert_id"], "rem-40")

    def test_r1a_synthetic_completion_lag_and_pending_window_end_tick(self):
        # Synthetic mirror of real completion-lag timing: reminder finishes 52.08s
        # after 01:00:00Z (340.93s after 00:55:11.155Z), mail finishes 28.23s after
        # 01:20:00Z (86.94s after 01:19:01.294Z). Window ends at 01:21:00Z so the
        # trailing mail tick at 01:21:00Z is within completion grace (pending, not missed).
        sched = []
        for hour, minute in [(0, m) for m in range(55, 60)] + [(1, m) for m in range(0, 21)]:
            if (hour, minute) == (1, 19):
                sec = "01.294229"
            elif (hour, minute) == (1, 20):
                sec = "28.230052"
            else:
                sec = "02.100000"
            sched.append(
                self._sched_entry(
                    f"mail-{hour:02d}{minute:02d}",
                    f"2026-10-08T{hour:02d}:{minute:02d}:{sec}Z",
                    self.MAIL_JOB,
                    rpc_status="",
                    http_status=201,
                )
            )
        rem_times = [
            (0, 55, "11.155034"),
            (1, 0, "52.081639"),
            (1, 5, "07.638272"),
            (1, 10, "17.662806"),
            (1, 15, "09.100000"),
            (1, 20, "21.313648"),
        ]
        for hour, minute, sec in rem_times:
            sched.append(
                self._sched_entry(
                    f"rem-{hour:02d}{minute:02d}",
                    f"2026-10-08T{hour:02d}:{minute:02d}:{sec}Z",
                    self.REMINDER_JOB,
                    rpc_status="",
                    http_status=201,
                )
            )
        runs = [
            self._run_entry(
                f"run-{m}",
                f"2026-10-08T{h:02d}:{m:02d}:01.000000Z",
                self.REV_A if (h, m) < (1, 6) else self.REV_B,
            )
            for h, m in [(0, x) for x in range(55, 60)] + [(1, x) for x in range(0, 21)]
        ]
        result = scheduler_restart.assess(
            scheduler_records=sched,
            run_records=runs,
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start="2026-10-08T00:54:30Z",
            window_end="2026-10-08T01:21:00Z",
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(restarted_at="2026-10-08T01:06:30Z"),
        )
        self.assertEqual(result["verdict"], "restart_continuity_observed")
        rem = result["jobs"][self.REMINDER_JOB]
        self.assertAlmostEqual(rem["max_interval_seconds"], 340.926605, places=3)
        self.assertEqual(rem["expected_tick_count"], 6)
        self.assertEqual(rem["covered_tick_count"], 6)
        self.assertEqual(rem["missed_tick_count"], 0)
        self.assertEqual(rem["pending_window_end_ticks"], [])
        mail = result["jobs"][self.MAIL_JOB]
        self.assertAlmostEqual(mail["max_interval_seconds"], 86.935823, places=3)
        self.assertEqual(mail["expected_tick_count"], 26)
        self.assertEqual(mail["covered_tick_count"], 26)
        self.assertEqual(mail["missed_tick_count"], 0)
        self.assertEqual(mail["pending_window_end_ticks"], ["2026-10-08T01:21:00Z"])

    def test_r1b_missing_boundary_and_consecutive_middle_ticks_listed(self):
        # Drop boundary ticks mail-30 and rem-30 at window_start 18:30:00Z.
        sched_boundary = [e for e in self._baseline_scheduler() if e["insertId"] not in {"mail-30", "rem-30"}]
        res_boundary = scheduler_restart.assess(
            scheduler_records=sched_boundary,
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(res_boundary["verdict"], "restart_degraded")
        for job_id in (self.MAIL_JOB, self.REMINDER_JOB):
            job = res_boundary["jobs"][job_id]
            self.assertEqual(job["missed_tick_count"], 1)
            self.assertEqual(job["missed_ticks"][0]["scheduled_tick"], "2026-10-02T18:30:00Z")
            self.assertEqual(job["missed_ticks"][0]["kind"], "window_start_missed")
            self.assertIn("missed_scheduled_ticks_present", job["restart_reasons"])

        # Drop two consecutive middle mail ticks (32 and 33); each is listed individually.
        sched_multi = [e for e in self._baseline_scheduler() if e["insertId"] not in {"mail-32", "mail-33"}]
        res_multi = scheduler_restart.assess(
            scheduler_records=sched_multi,
            run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            schedules=self._schedules(),
            revision_map=self._revision_map(),
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        mail = res_multi["jobs"][self.MAIL_JOB]
        self.assertEqual(
            [m["scheduled_tick"] for m in mail["missed_ticks"]],
            ["2026-10-02T18:32:00Z", "2026-10-02T18:33:00Z"],
        )
        for m in mail["missed_ticks"]:
            self.assertEqual(m["kind"], "between_attempts_missed")
            self.assertEqual(m["previous_insert_id"], "mail-31")
            self.assertEqual(m["next_insert_id"], "mail-34")
            self.assertEqual(m["observed_interval_seconds"], 180.0)

    def test_r2_identifier_allowlists_and_unrecognized_rpc_status_masking(self):
        secret_url = "https://user:TOPSECRET@h.invalid/x"
        sched = self._baseline_scheduler()
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        schedules = self._schedules()
        rev_map = self._revision_map()

        def call(**kwargs):
            params = dict(
                scheduler_records=sched,
                run_records=runs,
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
                restart_receipt=self._restart_receipt(),
            )
            params.update(kwargs)
            return scheduler_restart.assess(**params)

        bad_fields = [
            ("receipt_id", {"restart_receipt": self._restart_receipt(receipt_id=secret_url)}, "invalid_receipt_id"),
            ("before_revision", {"restart_receipt": self._restart_receipt(before_revision=secret_url)}, "invalid_revision_name"),
            ("after_revision", {"restart_receipt": self._restart_receipt(after_revision=secret_url)}, "invalid_revision_name"),
            ("sched_insertId", {"scheduler_records": [dict(sched[0], insertId=secret_url)] + sched[1:]}, "invalid_insert_id"),
            ("run_insertId", {"run_records": [dict(runs[0], insertId=secret_url)] + runs[1:]}, "invalid_insert_id"),
            ("run_revision_name", {"run_records": [self._run_entry("run-30", "2026-10-02T18:30:00.200000Z", secret_url)] + runs[1:]}, "invalid_revision_name"),
            ("rev_map_key", {"revision_map": {secret_url: rev_map[self.REV_A]}}, "invalid_revision_name"),
            ("schedules_key", {"schedules": {secret_url: "* * * * *"}}, "invalid_schedules"),
            ("project", {"project": secret_url}, "invalid_project"),
            ("region", {"region": secret_url}, "invalid_region"),
            ("service", {"service": secret_url}, "invalid_service"),
        ]
        for label, overrides, expected_code in bad_fields:
            with self.subTest(field=label), self.assertRaisesRegex(drill.DrillError, expected_code):
                call(**overrides)

        # CLI must exit non-zero and never echo TOPSECRET from an invalid identifier.
        proc = self._run_cli([
            "--scheduler-export", str(self._write_json("r2-sched.json", sched)),
            "--run-export", str(self._write_json("r2-run.json", runs)),
            "--schedules", str(self._write_json("r2-schedules.json", schedules)),
            "--revision-map", str(self._write_json("r2-revisions.json", rev_map)),
            "--window-start", self.WINDOW_START,
            "--window-end", self.WINDOW_END,
            "--scheduler-limit", "100",
            "--restart-receipt", str(self._write_json("r2-receipt.json", self._restart_receipt(receipt_id=secret_url))),
        ])
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("TOPSECRET", proc.stdout + proc.stderr)
        self.assertIn("invalid_receipt_id", proc.stderr)

        # Unrecognized rpc_status strings are masked to UNRECOGNIZED_STATUS while keeping classification intact.
        for bad_status in (secret_url, "Bearer TOPSECRET-JWT"):
            for http_code, expected_outcome in ((403, "unconfirmed"), (201, "succeeded")):
                with self.subTest(status=bad_status[:10], http=http_code):
                    mut_sched = list(sched)
                    mut_sched[5] = self._sched_entry(
                        "probe-r2",
                        "2026-10-02T18:35:00.100000Z",
                        self.MAIL_JOB,
                        rpc_status=bad_status,
                        http_status=http_code,
                    )
                    res = call(scheduler_records=mut_sched)
                    raw_out = json.dumps(res)
                    for forbidden in ("TOPSECRET", "https://", "Bearer"):
                        self.assertNotIn(forbidden, raw_out)
                    mail = res["jobs"][self.MAIL_JOB]
                    if expected_outcome == "unconfirmed":
                        self.assertEqual(mail["unconfirmed_attempts"][0]["rpc_status"], "UNRECOGNIZED_STATUS")
                        self.assertEqual(mail["unconfirmed_attempts"][0]["classification_reason"], "status_and_http_indecisive")
                        self.assertEqual(res["verdict"], "restart_degraded")
                    else:
                        self.assertEqual(mail["unconfirmed_attempts"], [])
                        self.assertEqual(mail["failed_attempts"], [])
                        self.assertEqual(res["verdict"], "restart_continuity_observed")

        # Conflicting raw unrecognized rpc_status values on the same insertId still fail closed.
        dup_a = self._sched_entry("mail-30", "2026-10-02T18:30:00.100000Z", self.MAIL_JOB, rpc_status="CUSTOM_ONE", http_status=201)
        dup_b = self._sched_entry("mail-30", "2026-10-02T18:30:00.100000Z", self.MAIL_JOB, rpc_status="CUSTOM_TWO", http_status=201)
        with self.assertRaisesRegex(drill.DrillError, "conflicting_duplicate_insert_id"):
            call(scheduler_records=[dup_a, dup_b] + sched[1:])

    def test_r3_receipt_revision_corroboration_and_overlap(self):
        sched = self._baseline_scheduler()
        schedules = self._schedules()
        rev_map = self._revision_map()

        def call(runs, receipt):
            return scheduler_restart.assess(
                scheduler_records=sched,
                run_records=runs,
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
                restart_receipt=receipt,
            )

        # (1) Receipt says A->B, traffic only has A.
        only_a = call(self._baseline_runs(revisions=[self.REV_A]), self._restart_receipt())
        self.assertEqual(only_a["verdict"], "restart_not_established")
        self.assertEqual(only_a["cloud_run"]["revision_corroboration"]["status"], "mismatch")
        self.assertIn("receipt_after_revision_not_observed", only_a["verdict_reasons"])

        # (2) Receipt says A->B, traffic order is reversed B->A.
        reversed_ba = call(self._baseline_runs(revisions=[self.REV_B, self.REV_A]), self._restart_receipt())
        self.assertEqual(reversed_ba["verdict"], "restart_not_established")
        self.assertEqual(reversed_ba["cloud_run"]["revision_corroboration"]["status"], "mismatch")
        self.assertIn("receipt_before_revision_missing_pre_restart_traffic", reversed_ba["verdict_reasons"])
        self.assertIn("receipt_after_revision_missing_post_restart_traffic", reversed_ba["verdict_reasons"])

        # (3) Receipt names a never-observed revision (before or after).
        missing_before = call(
            self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            self._restart_receipt(before_revision="drts-dev-api-99999-zzz"),
        )
        self.assertEqual(missing_before["verdict"], "restart_not_established")
        self.assertIn("receipt_before_revision_not_observed", missing_before["verdict_reasons"])

        missing_after = call(
            self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
            self._restart_receipt(after_revision="drts-dev-api-99999-zzz"),
        )
        self.assertEqual(missing_after["verdict"], "restart_not_established")
        self.assertIn("receipt_after_revision_not_observed", missing_after["verdict_reasons"])

        # (4) Brief traffic overlap around restarted_at is valid and corroborated.
        overlap_runs = list(self._baseline_runs(revisions=[self.REV_A, self.REV_B])) + [
            self._run_entry("run-drain-a", "2026-10-02T18:35:45.000000Z", self.REV_A),
            self._run_entry("run-warm-b", "2026-10-02T18:35:15.000000Z", self.REV_B),
        ]
        overlap = call(overlap_runs, self._restart_receipt())
        self.assertEqual(overlap["verdict"], "restart_continuity_observed")
        self.assertEqual(overlap["cloud_run"]["revision_corroboration"]["status"], "corroborated")
        self.assertEqual(overlap["cloud_run"]["revision_corroboration"]["reasons"], [])

    def test_r4_missing_pre_or_post_restart_success_is_not_established(self):
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        schedules = self._schedules()
        rev_map = self._revision_map()

        # Pre-restart attempts all failed (post-restart succeeds).
        pre_failed_sched = [
            self._sched_entry(
                e["insertId"],
                e["timestamp"],
                e["resource"]["labels"]["job_id"],
                rpc_status="INTERNAL",
                http_status=500,
            )
            if e["resource"]["labels"]["job_id"] == self.MAIL_JOB and e["timestamp"] < self.RESTARTED_AT
            else e
            for e in self._baseline_scheduler()
        ]
        res_pre_fail = scheduler_restart.assess(
            scheduler_records=pre_failed_sched,
            run_records=runs,
            schedules=schedules,
            revision_map=rev_map,
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(res_pre_fail["verdict"], "restart_not_established")
        self.assertIn("insufficient_before_or_after_success", res_pre_fail["verdict_reasons"])
        self.assertEqual(res_pre_fail["jobs"][self.MAIL_JOB]["restart_status"], "restart_not_established")
        self.assertIn("missing_pre_restart_success", res_pre_fail["jobs"][self.MAIL_JOB]["restart_reasons"])

        # Zero pre-restart attempts (only post-restart attempts exist for mail).
        pre_empty_sched = [
            e for e in self._baseline_scheduler()
            if not (e["resource"]["labels"]["job_id"] == self.MAIL_JOB and e["timestamp"] < self.RESTARTED_AT)
        ]
        res_pre_empty = scheduler_restart.assess(
            scheduler_records=pre_empty_sched,
            run_records=runs,
            schedules=schedules,
            revision_map=rev_map,
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(res_pre_empty["verdict"], "restart_not_established")
        self.assertIn("insufficient_before_or_after_success", res_pre_empty["verdict_reasons"])
        self.assertEqual(res_pre_empty["jobs"][self.MAIL_JOB]["restart_status"], "restart_not_established")
        self.assertIn("missing_pre_restart_success", res_pre_empty["jobs"][self.MAIL_JOB]["restart_reasons"])

        # Post-restart attempts all failed (pre-restart succeeds).
        post_failed_sched = [
            self._sched_entry(
                e["insertId"],
                e["timestamp"],
                e["resource"]["labels"]["job_id"],
                rpc_status="INTERNAL",
                http_status=500,
            )
            if e["resource"]["labels"]["job_id"] == self.MAIL_JOB and e["timestamp"] > self.RESTARTED_AT
            else e
            for e in self._baseline_scheduler()
        ]
        res_post_fail = scheduler_restart.assess(
            scheduler_records=post_failed_sched,
            run_records=runs,
            schedules=schedules,
            revision_map=rev_map,
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(res_post_fail["verdict"], "restart_not_established")
        self.assertIn("insufficient_before_or_after_success", res_post_fail["verdict_reasons"])
        self.assertEqual(res_post_fail["jobs"][self.MAIL_JOB]["restart_status"], "restart_not_established")
        self.assertIn("missing_post_restart_success", res_post_fail["jobs"][self.MAIL_JOB]["restart_reasons"])

        # Zero post-restart attempts (only pre-restart attempts exist for mail).
        post_empty_sched = [
            e for e in self._baseline_scheduler()
            if not (e["resource"]["labels"]["job_id"] == self.MAIL_JOB and e["timestamp"] > self.RESTARTED_AT)
        ]
        res_post_empty = scheduler_restart.assess(
            scheduler_records=post_empty_sched,
            run_records=runs,
            schedules=schedules,
            revision_map=rev_map,
            window_start=self.WINDOW_START,
            window_end=self.WINDOW_END,
            scheduler_limit=100,
            run_limit=100,
            restart_receipt=self._restart_receipt(),
        )
        self.assertEqual(res_post_empty["verdict"], "restart_not_established")
        self.assertIn("insufficient_before_or_after_success", res_post_empty["verdict_reasons"])
        self.assertEqual(res_post_empty["jobs"][self.MAIL_JOB]["restart_status"], "restart_not_established")
        self.assertIn("missing_post_restart_success", res_post_empty["jobs"][self.MAIL_JOB]["restart_reasons"])

    def test_restart_type_is_echoed_and_never_changes_the_verdict(self):
        clean = self._baseline_scheduler()
        only_failures_before = [
            self._sched_entry(e["insertId"], e["timestamp"], self.MAIL_JOB, rpc_status="UNAUTHENTICATED", http_status=401)
            if e["resource"]["labels"]["job_id"] == self.MAIL_JOB and e["timestamp"] < self.RESTARTED_AT
            else e
            for e in clean
        ]

        def assess(records, restart_type):
            return scheduler_restart.assess(
                scheduler_records=records,
                run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
                schedules=self._schedules(),
                revision_map=self._revision_map(),
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
                restart_receipt=self._restart_receipt(restart_type=restart_type),
            )

        for records, verdict in (
            (clean, "restart_continuity_observed"),
            (only_failures_before, "restart_not_established"),
        ):
            outcomes = []
            for restart_type in (
                "controlled_restart",
                "controlled_revision_restart",
                "controlled_instance_restart",
                "deployment_rollout",
            ):
                with self.subTest(verdict=verdict, restart_type=restart_type):
                    result = assess(records, restart_type)
                    self.assertEqual(result["verdict"], verdict)
                    self.assertEqual(result["restart_receipt"].pop("restart_type"), restart_type)
                    outcomes.append(result)
            self.assertEqual(len(outcomes), 4)
            self.assertTrue(all(outcome == outcomes[0] for outcome in outcomes))

        for unknown in ("deploy", "deployment", "DEPLOYMENT_ROLLOUT", "", None):
            with self.subTest(unknown=unknown), self.assertRaisesRegex(drill.DrillError, "invalid_restart_type"):
                assess(clean, unknown)

    def test_stale_output_removed_on_cli_failure_and_grace_and_region_guards(self):
        sched = self._baseline_scheduler()
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        schedules = self._schedules()
        rev_map = self._revision_map()

        # Grace cap: must be finite and <= interval // 2.
        for bad_grace in (59, 31, -1, float("nan"), float("inf")):
            with self.subTest(mail_grace=bad_grace), self.assertRaisesRegex(drill.DrillError, "invalid_schedule_grace"):
                scheduler_restart.assess(
                    scheduler_records=sched,
                    run_records=runs,
                    schedules={self.MAIL_JOB: {"schedule": "* * * * *", "grace_seconds": bad_grace}},
                    revision_map=rev_map,
                    window_start=self.WINDOW_START,
                    window_end=self.WINDOW_END,
                    scheduler_limit=100,
                    run_limit=100,
                )
        with self.assertRaisesRegex(drill.DrillError, "invalid_schedule_grace"):
            scheduler_restart.assess(
                scheduler_records=sched,
                run_records=runs,
                schedules={self.REMINDER_JOB: {"schedule": "*/5 * * * *", "grace_seconds": 151}},
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
            )

        # Region mismatch across scheduler, Cloud Run, and receipt.
        with self.assertRaisesRegex(drill.DrillError, "scheduler_region_mismatch"):
            scheduler_restart.assess(
                scheduler_records=[self._sched_entry("x", "2026-10-02T18:30:00Z", self.MAIL_JOB, region="asia-east1")],
                run_records=runs,
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
            )
        with self.assertRaisesRegex(drill.DrillError, "run_region_mismatch"):
            scheduler_restart.assess(
                scheduler_records=sched,
                run_records=[self._run_entry("x", "2026-10-02T18:30:00Z", self.REV_A, region="asia-east1")],
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
            )
        with self.assertRaisesRegex(drill.DrillError, "restart_receipt_scope_mismatch"):
            scheduler_restart.assess(
                scheduler_records=sched,
                run_records=runs,
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
                restart_receipt=self._restart_receipt(region="asia-east1"),
            )

        # Stale --output file is removed when a subsequent CLI run fails.
        stale_out = self.root / "stale-out.json"
        stale_out.write_text('{"verdict": "restart_continuity_observed"}\n')
        proc = self._run_cli([
            "--scheduler-export", str(self._write_json("stale-sched.json", [])),
            "--run-export", str(self._write_json("stale-run.json", runs)),
            "--schedules", str(self._write_json("stale-schedules.json", schedules)),
            "--revision-map", str(self._write_json("stale-revisions.json", rev_map)),
            "--window-start", self.WINDOW_START,
            "--window-end", self.WINDOW_END,
            "--scheduler-limit", "100",
            "--output", str(stale_out),
        ])
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(stale_out.exists())

    def test_missing_revision_mapping_marks_candidate_unbound_without_head_substitution(self):
        head_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
        cases = (
            ("missing_entry", {self.REV_A: self._revision_map()[self.REV_A]}, [self.REV_B], ["missing_revision_entry"]),
            ("digest_only", {
                self.REV_A: self._revision_map()[self.REV_A],
                self.REV_B: {"status": {"imageDigest": f"us-central1-docker.pkg.dev/{drill.PROJECT}/drts/api@{self.DIGEST_B}"}},
            }, [self.REV_B], ["candidate_sha"]),
            ("sha_only", {
                self.REV_A: {"candidate_sha": self.SHA_A},
                self.REV_B: self._revision_map()[self.REV_B],
            }, [self.REV_A], ["image_digest_sha256"]),
        )
        for name, rev_map, expected_unbound, expected_missing in cases:
            with self.subTest(case=name):
                result = scheduler_restart.assess(
                    scheduler_records=self._baseline_scheduler(),
                    run_records=self._baseline_runs(revisions=[self.REV_A, self.REV_B]),
                    schedules=self._schedules(),
                    revision_map=rev_map,
                    window_start=self.WINDOW_START,
                    window_end=self.WINDOW_END,
                    scheduler_limit=100,
                    run_limit=100,
                    restart_receipt=self._restart_receipt(),
                )
                self.assertEqual(result["candidate_binding"], "candidate_unbound")
                self.assertEqual(result["unbound_revisions"], expected_unbound)
                self.assertEqual(result["revisions"][expected_unbound[0]]["missing_fields"], expected_missing)
                self.assertNotIn(head_sha, json.dumps(result))

    def test_fail_closed_validation_errors_and_cli_nonzero_exit(self):
        sched = self._baseline_scheduler()
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        schedules = self._schedules()
        rev_map = self._revision_map()

        def call(**kwargs):
            params = dict(
                scheduler_records=sched,
                run_records=runs,
                schedules=schedules,
                revision_map=rev_map,
                window_start=self.WINDOW_START,
                window_end=self.WINDOW_END,
                scheduler_limit=100,
                run_limit=100,
                restart_receipt=self._restart_receipt(),
            )
            params.update(kwargs)
            return scheduler_restart.assess(**params)

        bad_cases = [
            ("inverted_window", {"window_start": self.WINDOW_END, "window_end": self.WINDOW_START}, "invalid_time_window"),
            ("short_window", {"window_start": "2026-10-02T18:30:00Z", "window_end": "2026-10-02T18:32:00Z"}, "incomplete_time_window"),
            ("missing_tz", {"window_start": "2026-10-02T18:30:00"}, "timestamp_timezone_missing"),
            ("empty_scheduler", {"scheduler_records": []}, "empty_scheduler_export"),
            ("empty_runs", {"run_records": []}, "empty_run_export"),
            ("empty_schedules", {"schedules": {}}, "empty_schedules"),
            ("missing_job_attempts", {"scheduler_records": [e for e in sched if e["resource"]["labels"]["job_id"] == self.MAIL_JOB]}, "missing_job_attempts"),
            ("scheduler_wrong_project", {"scheduler_records": [self._sched_entry("x", "2026-10-02T18:30:00Z", self.MAIL_JOB, project="other-proj")]}, "scheduler_project_mismatch"),
            ("run_wrong_project", {"run_records": [self._run_entry("x", "2026-10-02T18:30:00Z", self.REV_A, project="other-proj")]}, "run_project_mismatch"),
            ("wrong_service", {"run_records": [self._run_entry("x", "2026-10-02T18:30:00Z", self.REV_A, service="other-svc")]}, "run_service_mismatch"),
            ("unexpected_job", {"scheduler_records": [self._sched_entry("x", "2026-10-02T18:30:00Z", "unknown-job")]}, "unexpected_scheduler_job"),
            ("wrong_payload_type", {"scheduler_records": [dict(sched[0], jsonPayload={"@type": "other", "status": "OK"})]}, "invalid_scheduler_payload"),
            ("non_post_run", {"run_records": [self._run_entry("x", "2026-10-02T18:30:00Z", self.REV_A, method="OPTIONS")]}, "invalid_run_http_method"),
            ("non_list_sched", {"scheduler_records": {}}, "export_not_list"),
            ("bad_cron", {"schedules": {self.MAIL_JOB: "0 0 1 * *"}}, "unsupported_or_invalid_schedule"),
            ("bad_grace_bool", {"schedules": {self.MAIL_JOB: {"schedule": "* * * * *", "grace_seconds": True}}}, "invalid_schedule_grace"),
            ("bad_sha", {"revision_map": {self.REV_A: {"image_digest": self.DIGEST_A, "candidate_sha": "not-a-sha"}}}, "invalid_candidate_sha"),
            ("restart_outside_window", {"restart_receipt": self._restart_receipt(restarted_at="2026-10-02T18:50:00Z")}, "restart_outside_time_window"),
            ("restart_wrong_scope", {"restart_receipt": self._restart_receipt(project="other-proj")}, "restart_receipt_scope_mismatch"),
            ("restart_bad_type", {"restart_receipt": self._restart_receipt(restart_type="deploy")}, "invalid_restart_type"),
            ("restart_bad_job", {"restart_receipt": self._restart_receipt(jobs=["unknown-job"])}, "restart_receipt_job_mismatch"),
            ("record_outside_window", {"scheduler_records": sched + [self._sched_entry("late", "2026-10-02T18:59:00Z", self.MAIL_JOB)]}, "record_outside_time_window"),
        ]
        for label, overrides, error_code in bad_cases:
            with self.subTest(case=label), self.assertRaisesRegex(drill.DrillError, error_code):
                call(**overrides)

        # Malformed JSON file produces non-zero CLI exit without echoing raw contents.
        bad_file = self._write_json("sched.json", [])
        bad_file.write_text("{not-json TOP-SECRET")
        proc = self._run_cli([
            "--scheduler-export", str(bad_file),
            "--run-export", str(self._write_json("run.json", runs)),
            "--schedules", str(self._write_json("schedules.json", schedules)),
            "--revision-map", str(self._write_json("revisions.json", rev_map)),
            "--window-start", self.WINDOW_START,
            "--window-end", self.WINDOW_END,
            "--scheduler-limit", "100",
        ])
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("TOP-SECRET", proc.stdout + proc.stderr)

    def test_sanitized_output_omits_urls_headers_credentials_and_makes_no_external_calls(self):
        # Confirm offline-only imports via AST (no subprocess/socket/urllib/http/gcloud).
        import ast

        tree = ast.parse((INFRA / "assess_scheduler_restart.py").read_text())
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
                if node.module == "restore_drill":
                    imported.update(alias.name for alias in node.names)
        for forbidden in ("subprocess", "socket", "urllib", "http", "gc", "command"):
            self.assertNotIn(forbidden, imported)

        sched = self._baseline_scheduler()
        sched[0]["jsonPayload"]["debugInfo"] = "TOP-SECRET-DEBUG"
        sched[0]["httpRequest"]["headers"] = {"Authorization": "Bearer TOP-SECRET-TOKEN"}
        runs = self._baseline_runs(revisions=[self.REV_A, self.REV_B])
        runs[0]["httpRequest"]["headers"] = {"Authorization": "Bearer TOP-SECRET-RUN-TOKEN"}

        sched_path = self._write_json("sched.json", sched)
        run_path = self._write_json("run.json", runs)
        schedules_path = self._write_json("schedules.json", self._schedules())
        rev_path = self._write_json("revisions.json", self._revision_map())
        receipt_path = self._write_json("receipt.json", self._restart_receipt())
        out_path = self.root / "out.json"

        # Empty PATH guarantees no gcloud/git binary can be executed.
        proc = self._run_cli(
            [
                "--scheduler-export", str(sched_path),
                "--run-export", str(run_path),
                "--schedules", str(schedules_path),
                "--revision-map", str(rev_path),
                "--window-start", self.WINDOW_START,
                "--window-end", self.WINDOW_END,
                "--scheduler-limit", "100",
                "--run-limit", "100",
                "--restart-receipt", str(receipt_path),
                "--output", str(out_path),
            ],
            env={"PATH": ""},
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        combined = proc.stdout + proc.stderr + out_path.read_text()
        for forbidden in ("http://", "https://", "Authorization", "TOP-SECRET", "requestUrl", "docker.pkg.dev"):
            self.assertNotIn(forbidden, combined)
        parsed = json.loads(out_path.read_text())
        self.assertEqual(parsed, json.loads(proc.stdout))
        self.assertEqual(parsed["verdict"], "restart_continuity_observed")
        self.assertEqual(parsed["live_acceptance_status"], "not_live_acceptance")


FAKE_EXPORT_CLI_SOURCE = r'''
import json
import os
import sys
import time

state_path = os.environ["EXPORT_FAKE_STATE"]
log_path = os.environ["EXPORT_FAKE_LOG"]
tool = sys.argv[1]
args = sys.argv[2:]

with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"tool": tool, "args": args}) + "\n")

with open(state_path, "r", encoding="utf-8") as fh:
    state = json.load(fh)

def respond(entry):
    if entry.get("sleep"):
        time.sleep(entry["sleep"])
    if entry.get("stderr"):
        sys.stderr.write(entry["stderr"])
    if "stdout_raw" in entry:
        sys.stdout.write(entry["stdout_raw"])
    elif "stdout" in entry:
        sys.stdout.write(json.dumps(entry["stdout"]))
    sys.exit(entry.get("rc", 0))

if tool == "gh":
    if args[:2] == ["run", "view"]:
        respond(state.get("gh_run_view", {"rc": 1, "stderr": "404 Not Found"}))
    respond({"rc": 99, "stderr": "unexpected gh command"})

if tool == "gcloud":
    if args[:3] == ["scheduler", "jobs", "list"]:
        respond(state["scheduler_jobs_list"])
    if args[:3] == ["run", "revisions", "list"]:
        respond(state["run_revisions_list"])
    if args[:3] == ["run", "revisions", "describe"]:
        rev = args[3]
        by_name = state.get("run_revisions_describe", {})
        if rev in by_name:
            respond(by_name[rev])
        respond({"rc": 1, "stderr": "NOT_FOUND: revision missing"})
    if args[:2] == ["logging", "read"]:
        flt = args[2]
        if 'resource.type="cloud_scheduler_job"' in flt:
            respond(state["scheduler_logs"])
        if 'resource.type="cloud_run_revision"' in flt:
            respond(state["run_logs"])
    respond({"rc": 99, "stderr": "unexpected gcloud command"})

respond({"rc": 99, "stderr": "unexpected tool"})
'''


class SchedulerRestartExportTest(unittest.TestCase):
    PROJECT = "drts-dev-devcc-20260825"
    REGION = "us-central1"
    SERVICE = "drts-dev-api"
    DEPLOY_RUN_ID = "50708287957"
    SHA_BEFORE = "1111111111111111111111111111111111111111"
    SHA_DEPLOY = "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d"
    # Commit the deploy workflow was started from. It differs from the deployed
    # commit when deploy-dev.yml is given an earlier full SHA as source_ref.
    SHA_DEFINITION = "3" * 40
    DIGEST_BEFORE = "sha256:" + "a" * 64
    DIGEST_AFTER = "sha256:" + "b" * 64
    REV_BEFORE = "drts-dev-api-00210-aaa"
    REV_MID = "drts-dev-api-00211-bbb"
    REV_AFTER = "drts-dev-api-00212-ccc"

    MAIL_JOB = "drts-dev-mail-outbox-drain"
    REMINDER_JOB = "drts-dev-approval-timeout-reminders-run"
    EXPIRY_JOB = "drts-dev-regulatory-expiry-run"

    MAIL_PATH = "/api/internal/scheduled-tasks/mail-outbox/drain"
    REMINDER_PATH = "/api/internal/scheduled-tasks/approval-timeout-reminders/run"
    EXPIRY_PATH = "/api/internal/scheduled-tasks/regulatory-expiry/run"

    DEPLOY_START = "2026-12-21T03:55:01Z"
    DEPLOY_END = "2026-12-21T03:58:14Z"
    RESTARTED_AT = "2026-12-21T03:57:50Z"
    WINDOW_START = "2026-12-21T03:24:01Z"
    WINDOW_END = "2026-12-21T04:28:50Z"

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="ops-sched-export-")
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.out_dir = self.root / "out"
        self.out_dir.mkdir()
        self.state_path = self.root / "state.json"
        self.log_path = self.root / "calls.jsonl"
        fake_script = self.root / "fake_export_cli.py"
        fake_script.write_text(FAKE_EXPORT_CLI_SOURCE)
        for binary in ("gcloud", "gh"):
            wrapper = self.bin_dir / binary
            wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" -S "{fake_script}" "{binary}" "$@"\n')
            wrapper.chmod(0o755)
        self.env_patch = patch.dict(
            os.environ,
            {
                "PATH": str(self.bin_dir) + ":" + os.environ.get("PATH", ""),
                "EXPORT_FAKE_STATE": str(self.state_path),
                "EXPORT_FAKE_LOG": str(self.log_path),
                "GITHUB_ACTIONS": "false",
            },
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def _calls(self):
        if not self.log_path.exists():
            return []
        return [json.loads(line) for line in self.log_path.read_text().splitlines() if line.strip()]

    def _reset_log(self):
        if self.log_path.exists():
            self.log_path.unlink()

    def _write_state(self, state):
        self.state_path.write_text(json.dumps(state))

    def _seed_stale_files(self):
        for name in scheduler_export.STALE_DATA_FILENAMES:
            (self.out_dir / name).write_text('{"stale": true}\n')

    def _run_export(self, extra_args=None, *, expected_sha=SHA_DEPLOY):
        import io
        from contextlib import redirect_stderr, redirect_stdout

        argv = [
            "--deploy-run-id", self.DEPLOY_RUN_ID,
            "--output-dir", str(self.out_dir),
            "--scheduler-limit", "500",
            "--run-limit", "500",
        ]
        if expected_sha is not None:
            argv.extend(["--expected-deploy-sha", expected_sha])
        if extra_args:
            argv.extend(extra_args)
        stdout_buf, stderr_buf = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout_buf), redirect_stderr(stderr_buf):
            rc = scheduler_export.main(argv)
        return rc, stdout_buf.getvalue(), stderr_buf.getvalue()

    def _base_jobs(self):
        base = f"projects/{self.PROJECT}/locations/{self.REGION}/jobs"
        origin = "https://drts-dev-api-fake.a.run.app"
        return [
            {
                "name": f"{base}/{self.MAIL_JOB}",
                "state": "ENABLED",
                "schedule": "* * * * *",
                "timeZone": "Etc/UTC",
                "httpTarget": {
                    "httpMethod": "POST",
                    "uri": f"{origin}{self.MAIL_PATH}?secret=TOP-SECRET-URI",
                    "headers": {"Authorization": "Bearer TOP-SECRET-JOB-HDR"},
                    "oidcToken": {"serviceAccountEmail": "drts-dev-scheduler@drts-dev-devcc-20260825.iam.gserviceaccount.com"},
                },
            },
            {
                "name": f"{base}/{self.REMINDER_JOB}",
                "state": "ENABLED",
                "schedule": "*/5 * * * *",
                "timeZone": "UTC",
                "httpTarget": {
                    "httpMethod": "POST",
                    "uri": f"{origin}{self.REMINDER_PATH}",
                },
            },
            {
                "name": f"{base}/{self.EXPIRY_JOB}",
                "state": "ENABLED",
                "schedule": "*/15 * * * *",
                "timeZone": "Etc/UTC",
                "httpTarget": {
                    "httpMethod": "POST",
                    "uri": f"{origin}{self.EXPIRY_PATH}",
                },
            },
            {
                "name": f"{base}/paused-ignored-job",
                "state": "PAUSED",
                "schedule": "* * * * *",
                "timeZone": "Etc/UTC",
                "httpTarget": {"httpMethod": "POST", "uri": f"{origin}/internal/maintenance/paused"},
            },
            {
                "name": f"{base}/non-task-ignored-job",
                "state": "ENABLED",
                "schedule": "* * * * *",
                "timeZone": "Etc/UTC",
                "httpTarget": {"httpMethod": "GET", "uri": f"{origin}/health"},
            },
        ]

    def _base_deploy_run(self, definition_sha=SHA_DEPLOY):
        return {
            "databaseId": int(self.DEPLOY_RUN_ID),
            "headSha": definition_sha,
            "status": "completed",
            "conclusion": "success",
            "createdAt": "2026-12-21T01:33:44Z",
            "updatedAt": "2026-12-21T05:39:27Z",
            "workflowName": "Deploy — Dev",
            "event": "workflow_dispatch",
            "jobs": [
                {
                    "name": "Prepare dev deploy",
                    "conclusion": "success",
                    "startedAt": "2026-12-21T02:32:43Z",
                    "completedAt": "2026-12-21T02:32:46Z",
                    "steps": [],
                },
                {
                    "name": "Deploy services",
                    "conclusion": "success",
                    "startedAt": "2026-12-21T03:54:14Z",
                    "completedAt": self.DEPLOY_END,
                    "steps": [
                        {
                            "name": "Deploy — api",
                            "conclusion": "success",
                            "startedAt": self.DEPLOY_START,
                            "completedAt": "2026-12-21T03:55:32Z",
                        },
                        {
                            "name": "Reconcile password login configuration on the API service",
                            "conclusion": "success",
                            "startedAt": "2026-12-21T03:55:32Z",
                            "completedAt": "2026-12-21T03:56:03Z",
                        },
                    ],
                },
            ],
        }

    def _rev_obj(self, name, created_at, ready_at, digest, sha, *, ready=True, retired_at=None):
        is_retired = bool(ready and retired_at)
        conditions = [
            {
                "type": "Ready",
                "status": "True" if ready else "False",
                "lastTransitionTime": retired_at if is_retired else ready_at,
                **({"reason": "Retired"} if is_retired else {}),
            },
            {
                "type": "Active",
                "status": "False" if (is_retired or not ready) else "True",
                "lastTransitionTime": retired_at if is_retired else ready_at,
                **({"reason": "Retired"} if is_retired else {}),
            },
            {
                "type": "ContainerHealthy",
                "status": "True" if ready else "False",
                "lastTransitionTime": ready_at,
            },
            {
                "type": "ContainerReady",
                "status": "True" if ready else "False",
                "lastTransitionTime": created_at,
            },
        ]
        return {
            "metadata": {
                "name": name,
                "creationTimestamp": created_at,
            },
            "spec": {
                "containers": [
                    {
                        "image": f"us-central1-docker.pkg.dev/{self.PROJECT}/drts/api@{digest}",
                        "env": [{"name": "DRTS_CANDIDATE_SHA", "value": sha}],
                    }
                ],
                "serviceAccountName": f"drts-dev-runtime@{self.PROJECT}.iam.gserviceaccount.com",
            },
            "status": {
                "imageDigest": f"us-central1-docker.pkg.dev/{self.PROJECT}/drts/api@{digest}",
                "conditions": conditions,
            },
        }

    def _base_revisions(self):
        return [
            self._rev_obj(
                self.REV_BEFORE,
                "2026-12-20T12:00:00Z",
                "2026-12-20T12:00:25Z",
                self.DIGEST_BEFORE,
                self.SHA_BEFORE,
                retired_at="2026-12-21T03:55:45Z",
            ),
            self._rev_obj(
                self.REV_MID,
                "2026-12-21T03:55:20Z",
                "2026-12-21T03:55:45Z",
                self.DIGEST_AFTER,
                self.SHA_DEPLOY,
                retired_at="2026-12-21T03:57:50Z",
            ),
            self._rev_obj(
                self.REV_AFTER,
                "2026-12-21T03:57:35Z",
                self.RESTARTED_AT,
                self.DIGEST_AFTER,
                self.SHA_DEPLOY,
                retired_at="2026-12-21T10:22:55Z",
            ),
        ]

    def _base_logs(self):
        import datetime as dt

        start = dt.datetime(2026, 12, 21, 3, 25, 0, tzinfo=dt.timezone.utc)
        end = dt.datetime(2026, 12, 21, 4, 28, 0, tzinfo=dt.timezone.utc)
        restarted = dt.datetime(2026, 12, 21, 3, 57, 50, tzinfo=dt.timezone.utc)
        sched_logs = []
        run_logs = []
        t = start
        idx = 0
        while t <= end:
            ts_sched = t.strftime("%Y-%m-%dT%H:%M:%S.200000Z")
            ts_run = t.strftime("%Y-%m-%dT%H:%M:%S.100000Z")
            rev = self.REV_BEFORE if t < restarted else self.REV_AFTER
            # Mix OK and absent-status + HTTP 201 fallback shape.
            payload = {"@type": scheduler_restart.ATTEMPT_FINISHED_TYPE}
            if idx % 3 != 0:
                payload["status"] = "OK"
            sched_logs.append({
                "insertId": f"mail-{idx:04d}",
                "timestamp": ts_sched,
                "resource": {
                    "type": "cloud_scheduler_job",
                    "labels": {"project_id": self.PROJECT, "location": self.REGION, "job_id": self.MAIL_JOB},
                },
                "jsonPayload": payload,
                "httpRequest": {"status": 201},
            })
            run_logs.append({
                "insertId": f"run-mail-{idx:04d}",
                "timestamp": ts_run,
                "resource": {
                    "type": "cloud_run_revision",
                    "labels": {
                        "project_id": self.PROJECT,
                        "location": self.REGION,
                        "service_name": self.SERVICE,
                        "revision_name": rev,
                    },
                },
                "httpRequest": {
                    "requestMethod": "POST",
                    "userAgent": "Google-Cloud-Scheduler",
                    "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.MAIL_PATH}",
                    "status": 201,
                },
            })
            if t.minute % 5 == 0:
                sched_logs.append({
                    "insertId": f"rem-{idx:04d}",
                    "timestamp": t.strftime("%Y-%m-%dT%H:%M:%S.500000Z"),
                    "resource": {
                        "type": "cloud_scheduler_job",
                        "labels": {"project_id": self.PROJECT, "location": self.REGION, "job_id": self.REMINDER_JOB},
                    },
                    "jsonPayload": {"@type": scheduler_restart.ATTEMPT_FINISHED_TYPE, "status": "OK"},
                    "httpRequest": {"status": 201},
                })
                run_logs.append({
                    "insertId": f"run-rem-{idx:04d}",
                    "timestamp": t.strftime("%Y-%m-%dT%H:%M:%S.400000Z"),
                    "resource": {
                        "type": "cloud_run_revision",
                        "labels": {
                            "project_id": self.PROJECT,
                            "location": self.REGION,
                            "service_name": self.SERVICE,
                            "revision_name": rev,
                        },
                    },
                    "httpRequest": {
                        "requestMethod": "POST",
                        "userAgent": "Google-Cloud-Scheduler",
                        "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.REMINDER_PATH}",
                        "status": 201,
                    },
                })
            if t.minute % 15 == 0:
                sched_logs.append({
                    "insertId": f"exp-{idx:04d}",
                    "timestamp": t.strftime("%Y-%m-%dT%H:%M:%S.800000Z"),
                    "resource": {
                        "type": "cloud_scheduler_job",
                        "labels": {"project_id": self.PROJECT, "location": self.REGION, "job_id": self.EXPIRY_JOB},
                    },
                    "jsonPayload": {"@type": scheduler_restart.ATTEMPT_FINISHED_TYPE, "status": "OK"},
                    "httpRequest": {"status": 201},
                })
                run_logs.append({
                    "insertId": f"run-exp-{idx:04d}",
                    "timestamp": t.strftime("%Y-%m-%dT%H:%M:%S.700000Z"),
                    "resource": {
                        "type": "cloud_run_revision",
                        "labels": {
                            "project_id": self.PROJECT,
                            "location": self.REGION,
                            "service_name": self.SERVICE,
                            "revision_name": rev,
                        },
                    },
                    "httpRequest": {
                        "requestMethod": "POST",
                        "userAgent": "Google-Cloud-Scheduler",
                        "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.EXPIRY_PATH}",
                        "status": 201,
                    },
                })
            t += dt.timedelta(minutes=1)
            idx += 1

        # Add non-scheduler POST noise, OPTIONS preflight, and manual curl POST that must be dropped in memory.
        run_logs.append({
            "insertId": "noise-post-extra",
            "timestamp": "2026-12-21T04:00:10Z",
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": self.PROJECT,
                    "location": self.REGION,
                    "service_name": self.SERVICE,
                    "revision_name": self.REV_AFTER,
                },
            },
            "httpRequest": {
                "requestMethod": "POST",
                "userAgent": "Google-Cloud-Scheduler",
                "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.MAIL_PATH}/extra-non-scheduler",
                "status": 200,
            },
        })
        run_logs.append({
            "insertId": "noise-options",
            "timestamp": "2026-12-21T04:00:11Z",
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": self.PROJECT,
                    "location": self.REGION,
                    "service_name": self.SERVICE,
                    "revision_name": self.REV_AFTER,
                },
            },
            "httpRequest": {
                "requestMethod": "OPTIONS",
                "userAgent": "Google-Cloud-Scheduler",
                "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.MAIL_PATH}",
                "status": 204,
            },
        })
        run_logs.append({
            "insertId": "noise-curl-401",
            "timestamp": "2026-12-21T04:00:12Z",
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": self.PROJECT,
                    "location": self.REGION,
                    "service_name": self.SERVICE,
                    "revision_name": self.REV_AFTER,
                },
            },
            "httpRequest": {
                "requestMethod": "POST",
                "userAgent": "curl/8.5.0",
                "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.MAIL_PATH}",
                "status": 401,
            },
        })
        return sched_logs, run_logs

    def _base_state(self, definition_sha=SHA_DEPLOY):
        sched_logs, run_logs = self._base_logs()
        return {
            "scheduler_jobs_list": {"rc": 0, "stdout": self._base_jobs()},
            "gh_run_view": {"rc": 0, "stdout": self._base_deploy_run(definition_sha)},
            "run_revisions_list": {"rc": 0, "stdout": self._base_revisions()},
            "scheduler_logs": {"rc": 0, "stdout": sched_logs},
            "run_logs": {"rc": 0, "stdout": run_logs},
        }

    def test_normal_export_feeds_assessor_read_only_and_covers_all_jobs_around_switch(self):
        self._write_state(self._base_state())
        proc = subprocess.run(
            [
                sys.executable,
                str(INFRA / "export_scheduler_restart.py"),
                "--deploy-run-id", self.DEPLOY_RUN_ID,
                "--expected-deploy-sha", self.SHA_DEPLOY,
                "--output-dir", str(self.out_dir),
                "--scheduler-limit", "500",
                "--run-limit", "500",
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["status"], "exported")
        self.assertEqual(manifest["before_revision"], self.REV_BEFORE)
        self.assertEqual(manifest["after_revision"], self.REV_AFTER)
        self.assertEqual(manifest["restarted_at"], self.RESTARTED_AT)
        self.assertEqual(manifest["restarted_at_source"], "ContainerHealthy")
        self.assertEqual(manifest["deploy_revisions"], [self.REV_MID, self.REV_AFTER])
        self.assertEqual(manifest["deploy_definition_sha"], self.SHA_DEPLOY)
        self.assertEqual(manifest["deployed_candidate_sha"], self.SHA_DEPLOY)
        self.assertEqual(manifest["live_acceptance_status"], "not_live_acceptance")
        self.assertEqual(
            manifest["job_ids"],
            sorted([self.MAIL_JOB, self.REMINDER_JOB, self.EXPIRY_JOB]),
        )

        # Verify strictly read-only CLI calls.
        calls = self._calls()
        self.assertGreaterEqual(len(calls), 5)
        for call in calls:
            joined = " ".join(call["args"])
            if call["tool"] == "gh":
                self.assertEqual(call["args"][:2], ["run", "view"])
            else:
                self.assertIn(
                    tuple(call["args"][:3]) if call["args"][0] != "logging" else tuple(call["args"][:2]),
                    scheduler_export.ALLOWED_GCLOUD_PREFIXES,
                )
            for forbidden in ("jobs run", "deploy", "update", "delete", "create", "add-iam"):
                self.assertIsNone(
                    re.search(r"(?<![A-Za-z0-9])" + re.escape(forbidden) + r"(?![A-Za-z0-9])", joined),
                    msg=f"Unexpected mutating token {forbidden!r} in {joined!r}",
                )

        # Cloud Run logging query must filter by Google-Cloud-Scheduler userAgent.
        run_log_calls = [
            c for c in calls
            if c["tool"] == "gcloud"
            and c["args"][:2] == ["logging", "read"]
            and 'resource.type="cloud_run_revision"' in c["args"][2]
        ]
        self.assertEqual(len(run_log_calls), 1)
        self.assertIn('httpRequest.userAgent="Google-Cloud-Scheduler"', run_log_calls[0]["args"][2])

        # Noise POST, OPTIONS, and manual curl POST entries must have been excluded in memory,
        # and userAgent must never be persisted in the exported file.
        run_export_text = (self.out_dir / "run-requests.json").read_text()
        self.assertNotIn("userAgent", run_export_text)
        self.assertNotIn("Google-Cloud-Scheduler", run_export_text)
        run_export = json.loads(run_export_text)
        run_ids = {r["insertId"] for r in run_export}
        self.assertNotIn("noise-post-extra", run_ids)
        self.assertNotIn("noise-options", run_ids)
        self.assertNotIn("noise-curl-401", run_ids)

        # Feed exported files directly into unchanged assess_scheduler_restart.py.
        assessment = scheduler_restart.assess_files(
            scheduler_export=self.out_dir / "scheduler-attempts.json",
            run_export=self.out_dir / "run-requests.json",
            schedules_file=self.out_dir / "schedules.json",
            revision_map_file=self.out_dir / "revision-map.json",
            restart_receipt_file=self.out_dir / "restart-receipt.json",
            window_start=manifest["window_start"],
            window_end=manifest["window_end"],
            scheduler_limit=manifest["scheduler_limit"],
            run_limit=manifest["run_limit"],
        )
        self.assertEqual(assessment["verdict"], "restart_continuity_observed")
        self.assertEqual(assessment["candidate_binding"], "candidate_bound")
        self.assertEqual(assessment["cloud_run"]["revision_corroboration"]["status"], "corroborated")
        self.assertEqual(assessment["restart_receipt"]["receipt_id"], f"deploy-run-{self.DEPLOY_RUN_ID}")
        # A receipt built from a deployment run is a rollout, not a controlled restart.
        receipt = json.loads((self.out_dir / "restart-receipt.json").read_text())
        self.assertEqual(receipt["restart_type"], "deployment_rollout")
        self.assertEqual(assessment["restart_receipt"]["restart_type"], "deployment_rollout")
        self.assertEqual(assessment["live_acceptance_status"], "not_live_acceptance")
        for job_id in (self.MAIL_JOB, self.REMINDER_JOB, self.EXPIRY_JOB):
            job = assessment["jobs"][job_id]
            self.assertGreaterEqual(job["before_restart"]["succeeded_count"], 2)
            self.assertGreaterEqual(job["after_restart"]["succeeded_count"], 2)

    def test_describe_fallback_populates_missing_list_metadata_without_fabricating(self):
        state = self._base_state()
        revs = state["run_revisions_list"]["stdout"]
        # Strip imageDigest from before revision in list response so describe is invoked.
        revs[0]["status"].pop("imageDigest")
        revs[0]["spec"]["containers"][0]["image"] = f"us-central1-docker.pkg.dev/{self.PROJECT}/drts/api:latest"
        state["run_revisions_describe"] = {
            self.REV_BEFORE: {
                "rc": 0,
                "stdout": self._rev_obj(
                    self.REV_BEFORE,
                    "2026-12-20T12:00:00Z",
                    "2026-12-20T12:00:25Z",
                    self.DIGEST_BEFORE,
                    self.SHA_BEFORE,
                ),
            }
        }
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        rev_map = json.loads((self.out_dir / "revision-map.json").read_text())
        self.assertEqual(rev_map[self.REV_BEFORE]["image_digest"], self.DIGEST_BEFORE)
        self.assertTrue(
            any(c["tool"] == "gcloud" and c["args"][:4] == ["run", "revisions", "describe", self.REV_BEFORE] for c in self._calls())
        )

    def test_empty_results_fail_closed_and_never_use_defaults(self):
        sched_logs, run_logs = self._base_logs()
        noise_only_runs = [
            {
                "insertId": "only-noise",
                "timestamp": "2026-12-21T04:00:10Z",
                "resource": {
                    "type": "cloud_run_revision",
                    "labels": {
                        "project_id": self.PROJECT,
                        "location": self.REGION,
                        "service_name": self.SERVICE,
                        "revision_name": self.REV_AFTER,
                    },
                },
                "httpRequest": {
                    "requestMethod": "POST",
                    "requestUrl": "https://drts-dev-api-fake.a.run.app/api/other",
                    "status": 200,
                },
            }
        ]
        cases = [
            ("empty_scheduler_jobs", {"scheduler_jobs_list": {"rc": 0, "stdout": []}}, "empty_scheduler_jobs"),
            ("empty_revisions_list", {"run_revisions_list": {"rc": 0, "stdout": []}}, "empty_revisions_list"),
            ("empty_scheduler_logs", {"scheduler_logs": {"rc": 0, "stdout": []}}, "empty_scheduler_export"),
            ("empty_run_logs", {"run_logs": {"rc": 0, "stdout": []}}, "empty_run_export"),
            ("non_matching_run_logs", {"run_logs": {"rc": 0, "stdout": noise_only_runs}}, "empty_run_export"),
        ]
        for label, overrides, expected_code in cases:
            with self.subTest(case=label):
                state = self._base_state()
                state.update(overrides)
                self._write_state(state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn(expected_code, stderr)
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["status"], "failed")
                self.assertEqual(manifest["failure_code"], expected_code)
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())

    def test_permission_denied_reports_command_and_permission_without_leaking_secrets(self):
        cases = [
            (
                "scheduler_jobs_list",
                "scheduler_jobs_list",
                "ERROR: (gcloud.scheduler.jobs.list) PERMISSION_DENIED: Permission 'cloudscheduler.jobs.list' denied on resource for github-actions-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com token=TOP-SECRET-ERR",
                "gcloud scheduler jobs list",
                "cloudscheduler.jobs.list",
            ),
            (
                "run_revisions_list",
                "run_revisions_list",
                "ERROR: PERMISSION_DENIED: missing run.revisions.list for caller@example.test",
                "gcloud run revisions list",
                "run.revisions.list",
            ),
            (
                "scheduler_logs",
                "scheduler_logs",
                "ERROR: (gcloud.logging.read) PERMISSION_DENIED: The caller does not have permission (logging.logEntries.list) Bearer TOP-SECRET-JWT",
                "gcloud logging read",
                "logging.logEntries.list",
            ),
        ]
        for label, key, err_text, cmd_prefix, expected_perm in cases:
            with self.subTest(case=label):
                state = self._base_state()
                state[key] = {"rc": 1, "stderr": err_text}
                self._write_state(state)
                self._seed_stale_files()
                rc, stdout, stderr = self._run_export()
                self.assertEqual(rc, 1)
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["failure_code"], "permission_denied")
                self.assertIn(cmd_prefix, manifest["denied_command"])
                self.assertIn(expected_perm, manifest["denied_permissions"])
                self.assertIn(expected_perm, stderr)
                self.assertIn(cmd_prefix, stderr)
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())
                combined = stdout + stderr + json.dumps(manifest)
                for forbidden in ("TOP-SECRET", "iam.gserviceaccount.com", "caller@example.test", "Bearer"):
                    self.assertNotIn(forbidden, combined)

    def test_query_limit_reached_fails_before_dedup_or_route_filtering(self):
        # Scheduler logs raw count == limit (all duplicates still must fail).
        state = self._base_state()
        dup_sched = state["scheduler_logs"]["stdout"][0]
        state["scheduler_logs"] = {"rc": 0, "stdout": [dup_sched] * 5}
        self._write_state(state)
        rc, _, stderr = self._run_export(["--scheduler-limit", "5"])
        self.assertEqual(rc, 1)
        self.assertIn("scheduler_export_limit_reached", stderr)
        self.assertEqual(
            json.loads((self.out_dir / "export-manifest.json").read_text())["failure_code"],
            "scheduler_export_limit_reached",
        )

        # Cloud Run logs raw count == limit (even if noise routes would have been filtered out).
        state = self._base_state()
        noise_run = {
            "insertId": "noise-only",
            "timestamp": "2026-12-21T04:00:10Z",
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": self.PROJECT,
                    "location": self.REGION,
                    "service_name": self.SERVICE,
                    "revision_name": self.REV_AFTER,
                },
            },
            "httpRequest": {
                "requestMethod": "POST",
                "requestUrl": "https://drts-dev-api-fake.a.run.app/api/unrelated",
                "status": 200,
            },
        }
        state["run_logs"] = {"rc": 0, "stdout": [noise_run] * 5}
        self._write_state(state)
        rc, _, stderr = self._run_export(["--run-limit", "5"])
        self.assertEqual(rc, 1)
        self.assertIn("run_export_limit_reached", stderr)
        self.assertEqual(
            json.loads((self.out_dir / "export-manifest.json").read_text())["failure_code"],
            "run_export_limit_reached",
        )

    def test_missing_deploy_record_or_revisions_never_fabricate_receipt(self):
        cases = []

        # 1) gh run view 404
        s1 = self._base_state()
        s1["gh_run_view"] = {"rc": 1, "stderr": "HTTP 404: Not Found"}
        cases.append(("gh_404", s1, "missing_deploy_run_record"))

        # 2) Deploy run failed
        s2 = self._base_state()
        s2["gh_run_view"]["stdout"]["conclusion"] = "failure"
        cases.append(("deploy_failed", s2, "deploy_run_not_succeeded"))

        # 3) Revisions of this deploy carry a different deployed SHA than expected
        s3 = self._base_state()
        self._set_window_revision_sha(s3, "2" * 40)
        cases.append(("sha_mismatch", s3, "missing_after_revision_for_deploy"))

        # 4) Missing Deploy services job
        s4 = self._base_state()
        s4["gh_run_view"]["stdout"]["jobs"] = s4["gh_run_view"]["stdout"]["jobs"][:1]
        cases.append(("missing_deploy_job", s4, "missing_deploy_job_record"))

        # 5) Missing Deploy — api step
        s5 = self._base_state()
        s5["gh_run_view"]["stdout"]["jobs"][1]["steps"] = s5["gh_run_view"]["stdout"]["jobs"][1]["steps"][1:]
        cases.append(("missing_api_step", s5, "deploy_api_step_missing_or_failed"))

        # 6) No Ready revision in deploy window matching deploy SHA
        s6 = self._base_state()
        s6["run_revisions_list"]["stdout"] = s6["run_revisions_list"]["stdout"][:1]
        cases.append(("missing_after_rev", s6, "missing_after_revision_for_deploy"))

        # 7) No Ready revision before deploy window
        s7 = self._base_state()
        s7["run_revisions_list"]["stdout"] = s7["run_revisions_list"]["stdout"][1:]
        cases.append(("missing_before_rev", s7, "missing_before_revision_for_deploy"))

        for label, state, expected_code in cases:
            with self.subTest(case=label):
                self._write_state(state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn(expected_code, stderr)
                self.assertFalse((self.out_dir / "restart-receipt.json").exists())
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["failure_code"], expected_code)
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())

    def _set_window_revision_sha(self, state, sha):
        """Set the deployed SHA of both revisions created by the deploy; None removes it."""
        for rev in state["run_revisions_list"]["stdout"][1:]:
            env = [] if sha is None else [{"name": "DRTS_CANDIDATE_SHA", "value": sha}]
            rev["spec"]["containers"][0]["env"] = env

    def _assert_export_refused(self, expected_code, **run_kwargs):
        self._seed_stale_files()
        rc, _, stderr = self._run_export(**run_kwargs)
        self.assertEqual(rc, 1)
        self.assertIn(expected_code, stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["status"], "failed")
        self.assertEqual(manifest["failure_code"], expected_code)
        for name in scheduler_export.STALE_DATA_FILENAMES:
            self.assertFalse((self.out_dir / name).exists(), msg=name)

    def test_deploy_by_source_ref_exports_with_deployed_sha_and_records_definition_sha(self):
        data_files = (
            "scheduler-attempts.json",
            "run-requests.json",
            "schedules.json",
            "revision-map.json",
            "restart-receipt.json",
        )
        outputs = {}
        for definition_sha in (self.SHA_DEPLOY, self.SHA_DEFINITION):
            with self.subTest(definition_sha=definition_sha):
                self._write_state(self._base_state(definition_sha))
                self._seed_stale_files()
                self._reset_log()
                rc, _, stderr = self._run_export(expected_sha=self.SHA_DEPLOY)
                self.assertEqual(rc, 0, msg=stderr)
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["status"], "exported")
                self.assertEqual(sorted(manifest["files"].values()), sorted(data_files))
                self.assertEqual(manifest["deploy_definition_sha"], definition_sha)
                self.assertEqual(manifest["deployed_candidate_sha"], self.SHA_DEPLOY)
                self.assertNotIn("deploy_head_sha", manifest)
                self.assertEqual(manifest["after_revision"], self.REV_AFTER)
                data = {name: (self.out_dir / name).read_text() for name in data_files}
                rev_map = json.loads(data["revision-map.json"])
                self.assertEqual(rev_map[self.REV_AFTER]["candidate_sha"], self.SHA_DEPLOY)
                assessment = scheduler_restart.assess_files(
                    scheduler_export=self.out_dir / "scheduler-attempts.json",
                    run_export=self.out_dir / "run-requests.json",
                    schedules_file=self.out_dir / "schedules.json",
                    revision_map_file=self.out_dir / "revision-map.json",
                    restart_receipt_file=self.out_dir / "restart-receipt.json",
                    window_start=manifest["window_start"],
                    window_end=manifest["window_end"],
                    scheduler_limit=manifest["scheduler_limit"],
                    run_limit=manifest["run_limit"],
                )
                self.assertEqual(assessment["candidate_binding"], "candidate_bound")
                manifest.pop("deploy_definition_sha")
                outputs[definition_sha] = (data, manifest, assessment, self._calls())
        # The definition SHA changes its own manifest field and nothing else:
        # not the five files, the assessment, or the read-only commands.
        self.assertEqual(outputs[self.SHA_DEPLOY], outputs[self.SHA_DEFINITION])

        # A revision in the window that carries the definition SHA is not one of this deploy's.
        state = self._base_state(self.SHA_DEFINITION)
        mid = state["run_revisions_list"]["stdout"][1]
        mid["spec"]["containers"][0]["env"] = [{"name": "DRTS_CANDIDATE_SHA", "value": self.SHA_DEFINITION}]
        self._write_state(state)
        rc, _, stderr = self._run_export(expected_sha=self.SHA_DEPLOY)
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["deploy_revisions"], [self.REV_AFTER])

    def test_wrong_deployed_sha_is_refused_with_same_or_different_definition_sha(self):
        refused = "missing_after_revision_for_deploy"
        for definition_sha in (self.SHA_DEPLOY, self.SHA_DEFINITION):
            base = lambda: self._base_state(definition_sha)
            cases = []

            for label, sha in (
                ("other_sha", "2" * 40),
                ("definition_sha", self.SHA_DEFINITION),
                ("missing_sha", None),
                ("short_sha", self.SHA_DEPLOY[:12]),
            ):
                state = base()
                self._set_window_revision_sha(state, sha)
                cases.append((f"revision_{label}", state, self.SHA_DEPLOY))

            cases.append(("expected_definition_sha", base(), self.SHA_DEFINITION))
            cases.append(("expected_previous_release", base(), self.SHA_BEFORE))

            state = base()
            for rev in state["run_revisions_list"]["stdout"][1:]:
                rev["metadata"]["creationTimestamp"] = "2026-12-21T05:30:00Z"
            cases.append(("outside_deploy_window", state, self.SHA_DEPLOY))

            state = base()
            for rev in state["run_revisions_list"]["stdout"][1:]:
                rev["status"]["conditions"][0]["status"] = "False"
            cases.append(("not_ready", state, self.SHA_DEPLOY))

            # The list omits the digest, so the revision is read again; that second
            # answer must carry the expected deployed SHA too.
            for label, sha in (("other_sha", "2" * 40), ("missing_sha", None)):
                state = base()
                listed = state["run_revisions_list"]["stdout"][2]
                described = json.loads(json.dumps(listed))
                described["spec"]["containers"][0]["env"] = (
                    [] if sha is None else [{"name": "DRTS_CANDIDATE_SHA", "value": sha}]
                )
                listed["status"].pop("imageDigest")
                listed["spec"]["containers"][0]["image"] = "drts/api:latest"
                state["run_revisions_describe"] = {self.REV_AFTER: {"rc": 0, "stdout": described}}
                cases.append((f"described_{label}", state, self.SHA_DEPLOY))

            for label, state, expected_sha in cases:
                with self.subTest(definition_sha=definition_sha, case=label):
                    self._write_state(state)
                    self._assert_export_refused(refused, expected_sha=expected_sha)

    def test_expected_deploy_sha_is_required_and_definition_sha_format_is_checked(self):
        self._write_state(self._base_state(self.SHA_DEFINITION))
        with self.assertRaises(SystemExit) as missing:
            self._run_export(expected_sha=None)
        self.assertEqual(missing.exception.code, 2)
        for bad_sha in ("", self.SHA_DEPLOY[:12], self.SHA_DEPLOY.upper(), "dev"):
            with self.subTest(expected_sha=bad_sha):
                self._assert_export_refused("invalid_expected_deploy_sha", expected_sha=bad_sha)
        self.assertEqual(self._calls(), [])

        for bad_head in (None, "", self.SHA_DEFINITION[:12], "dev"):
            with self.subTest(head_sha=bad_head):
                self._write_state(self._base_state(bad_head))
                self._assert_export_refused("missing_deploy_definition_sha")

    def test_missed_tick_and_failed_attempt_preserve_evidence_for_degraded_verdict(self):
        # Missed 5-minute reminder tick at 04:05:00Z.
        state = self._base_state()
        state["scheduler_logs"]["stdout"] = [
            r for r in state["scheduler_logs"]["stdout"]
            if not (r["resource"]["labels"]["job_id"] == self.REMINDER_JOB and r["timestamp"].startswith("2026-12-21T04:05:"))
        ]
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        missed_assessment = scheduler_restart.assess_files(
            scheduler_export=self.out_dir / "scheduler-attempts.json",
            run_export=self.out_dir / "run-requests.json",
            schedules_file=self.out_dir / "schedules.json",
            revision_map_file=self.out_dir / "revision-map.json",
            restart_receipt_file=self.out_dir / "restart-receipt.json",
            window_start=manifest["window_start"],
            window_end=manifest["window_end"],
            scheduler_limit=manifest["scheduler_limit"],
            run_limit=manifest["run_limit"],
        )
        self.assertEqual(missed_assessment["verdict"], "restart_degraded")
        rem = missed_assessment["jobs"][self.REMINDER_JOB]
        self.assertEqual(rem["missed_tick_count"], 1)
        self.assertIn("missed_scheduled_ticks_present", rem["restart_reasons"])

        # Failed scheduler attempt (INTERNAL / HTTP 500).
        state = self._base_state()
        for r in state["scheduler_logs"]["stdout"]:
            if r["resource"]["labels"]["job_id"] == self.MAIL_JOB and r["timestamp"].startswith("2026-12-21T04:01:"):
                r["jsonPayload"]["status"] = "INTERNAL"
                r["httpRequest"]["status"] = 500
                failed_id = r["insertId"]
                break
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        failed_assessment = scheduler_restart.assess_files(
            scheduler_export=self.out_dir / "scheduler-attempts.json",
            run_export=self.out_dir / "run-requests.json",
            schedules_file=self.out_dir / "schedules.json",
            revision_map_file=self.out_dir / "revision-map.json",
            restart_receipt_file=self.out_dir / "restart-receipt.json",
            window_start=manifest["window_start"],
            window_end=manifest["window_end"],
            scheduler_limit=manifest["scheduler_limit"],
            run_limit=manifest["run_limit"],
        )
        self.assertEqual(failed_assessment["verdict"], "restart_degraded")
        mail = failed_assessment["jobs"][self.MAIL_JOB]
        self.assertEqual(mail["failed_count"], 1)
        self.assertEqual([a["insert_id"] for a in mail["failed_attempts"]], [failed_id])

    def test_rollout_with_any_job_lacking_success_on_either_side_is_not_established(self):
        # "before" with the expiry job is the deployment that first loads a repaired
        # registry: the job succeeds afterwards but had only 401s before the switch.
        for job_id in (self.MAIL_JOB, self.REMINDER_JOB, self.EXPIRY_JOB):
            for side, reason in (
                ("before", "missing_pre_restart_success"),
                ("after", "missing_post_restart_success"),
            ):
                with self.subTest(job=job_id, side=side):
                    state = self._base_state()
                    for record in state["scheduler_logs"]["stdout"]:
                        is_before = record["timestamp"] < self.RESTARTED_AT
                        if record["resource"]["labels"]["job_id"] == job_id and is_before == (side == "before"):
                            record["jsonPayload"]["status"] = "UNAUTHENTICATED"
                            record["httpRequest"]["status"] = 401
                    self._write_state(state)
                    rc, _, stderr = self._run_export()
                    self.assertEqual(rc, 0, msg=stderr)
                    manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                    result = scheduler_restart.assess_files(
                        scheduler_export=self.out_dir / "scheduler-attempts.json",
                        run_export=self.out_dir / "run-requests.json",
                        schedules_file=self.out_dir / "schedules.json",
                        revision_map_file=self.out_dir / "revision-map.json",
                        restart_receipt_file=self.out_dir / "restart-receipt.json",
                        window_start=manifest["window_start"],
                        window_end=manifest["window_end"],
                        scheduler_limit=manifest["scheduler_limit"],
                        run_limit=manifest["run_limit"],
                    )
                    self.assertEqual(result["restart_receipt"]["restart_type"], "deployment_rollout")
                    self.assertEqual(result["verdict"], "restart_not_established")
                    self.assertIn("insufficient_before_or_after_success", result["verdict_reasons"])
                    for other in (self.MAIL_JOB, self.REMINDER_JOB, self.EXPIRY_JOB):
                        job = result["jobs"][other]
                        if other == job_id:
                            self.assertEqual(job["restart_reasons"], [reason])
                            self.assertEqual(job["restart_status"], "restart_not_established")
                        else:
                            self.assertEqual(job["restart_status"], "restart_continuity_observed")

    def test_command_failure_malformed_json_and_disallowed_command_fail_closed(self):
        # Non-permission exit 1
        state = self._base_state()
        state["scheduler_logs"] = {"rc": 1, "stderr": "ERROR: INTERNAL server error TOP-SECRET-RAW"}
        self._write_state(state)
        self._seed_stale_files()
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 1)
        self.assertIn("command_failed", stderr)
        self.assertNotIn("TOP-SECRET-RAW", stderr)

        # Malformed JSON response
        state = self._base_state()
        state["run_logs"] = {"rc": 0, "stdout_raw": "{not-json TOP-SECRET-RAW"}
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 1)
        self.assertIn("invalid_command_json", stderr)
        self.assertNotIn("TOP-SECRET-RAW", stderr)

        # Suspended historical project refused before any CLI call
        self._reset_log()
        rc, _, stderr = self._run_export(["--project", "nodal-alloy-503700-s3"])
        self.assertEqual(rc, 1)
        self.assertIn("suspended_project_refused", stderr)
        self.assertEqual(self._calls(), [])

        # Timeout fails closed without leaking command internals
        with patch.object(
            scheduler_export.subprocess,
            "run",
            side_effect=subprocess.TimeoutExpired(cmd=["gcloud"], timeout=1),
        ):
            self._seed_stale_files()
            rc, _, stderr = self._run_export()
            self.assertEqual(rc, 1)
            self.assertIn("command_timeout", stderr)
            self.assertEqual(
                json.loads((self.out_dir / "export-manifest.json").read_text())["failure_code"],
                "command_timeout",
            )
            for name in scheduler_export.STALE_DATA_FILENAMES:
                self.assertFalse((self.out_dir / name).exists())

        # Structural read-only allowlist rejects mutating subcommands
        with self.assertRaisesRegex(scheduler_export.ExportFailure, "disallowed_command"):
            scheduler_export._run_readonly_gcloud(
                ["scheduler", "jobs", "run", self.MAIL_JOB],
                required_permission="none",
                sanitized_command="blocked",
            )
        with self.assertRaisesRegex(scheduler_export.ExportFailure, "disallowed_command"):
            scheduler_export._run_readonly_gh(
                ["workflow", "run", "ci-integ.yml"],
                sanitized_command="blocked",
            )

    def test_sanitized_outputs_strip_urls_headers_tokens_accounts_and_pii(self):
        state = self._base_state()
        sched_rec = state["scheduler_logs"]["stdout"][0]
        sched_rec["jsonPayload"]["debugInfo"] = "URL_UNREACHABLE https://user:TOP-SECRET@h.invalid/x?token=TOP-SECRET"
        sched_rec["jsonPayload"]["status"] = "Bearer TOP-SECRET-UNRECOGNIZED"
        sched_rec["httpRequest"]["headers"] = {"Authorization": "Bearer TOP-SECRET-SCHED-HDR"}
        sched_rec["httpRequest"]["requestUrl"] = f"https://user:TOP-SECRET@drts-dev-api-fake.a.run.app{self.MAIL_PATH}?email=passenger@example.test&phone=0912-345-678"
        sched_rec["labels"] = {"caller": "drts-dev-scheduler@drts-dev-devcc-20260825.iam.gserviceaccount.com"}

        run_rec = state["run_logs"]["stdout"][0]
        run_rec["httpRequest"]["requestUrl"] = f"https://user:TOP-SECRET@drts-dev-api-fake.a.run.app{self.MAIL_PATH}?token=TOP-SECRET-RUN"
        run_rec["httpRequest"]["headers"] = {"Authorization": "Bearer TOP-SECRET-RUN-HDR"}
        run_rec["httpRequest"]["remoteIp"] = "203.0.113.99"
        run_rec["textPayload"] = "passenger@example.test 0912-345-678"
        self._write_state(state)

        rc, stdout, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        all_text = stdout + stderr
        for path in sorted(self.out_dir.iterdir()):
            all_text += "\n" + path.read_text()

        for forbidden in (
            "http://",
            "https://",
            "requestUrl",
            "Authorization",
            "Bearer",
            "TOP-SECRET",
            "debugInfo",
            "remoteIp",
            "docker.pkg.dev",
            "iam.gserviceaccount.com",
            "passenger@example.test",
            "0912-345-678",
            "userAgent",
            "Google-Cloud-Scheduler",
        ):
            self.assertNotIn(forbidden, all_text, msg=f"Forbidden string leaked: {forbidden}")

        sched_out = json.loads((self.out_dir / "scheduler-attempts.json").read_text())
        self.assertEqual(sched_out[0]["jsonPayload"]["status"], "UNRECOGNIZED_STATUS")

    def test_ci_integ_workflow_adds_only_manual_readonly_scheduler_export_job(self):
        import yaml

        wf_path = REPO / ".github/workflows/ci-integ.yml"
        wf_text = wf_path.read_text()
        wf = yaml.safe_load(wf_text)
        triggers = wf.get(True) or wf.get("on")
        inputs = triggers["workflow_dispatch"]["inputs"]
        self.assertLessEqual(len(inputs), 25, "GitHub Actions workflow_dispatch inputs limit is 25")
        self.assertIn("readonly_scheduler_restart_export", inputs)
        self.assertEqual(inputs["readonly_scheduler_restart_export"]["type"], "boolean")
        self.assertEqual(inputs["readonly_scheduler_restart_export"]["default"], False)
        self.assertIn("scheduler_deploy_run_id", inputs)
        self.assertEqual(inputs["scheduler_deploy_run_id"]["type"], "string")
        self.assertEqual(inputs["scheduler_deploy_run_id"]["default"], "")

        job_name = "readonly-scheduler-restart-export"
        self.assertIn(job_name, wf["jobs"])
        self.assertNotIn("readback", job_name)
        job = wf["jobs"][job_name]
        self.assertEqual(
            job["if"],
            "github.event_name == 'workflow_dispatch' && inputs.readonly_scheduler_restart_export == true",
        )
        self.assertIn("timeout-minutes", job)
        self.assertEqual(job["permissions"]["contents"], "read")
        self.assertEqual(job["permissions"]["actions"], "read")
        self.assertEqual(job["permissions"]["id-token"], "write")

        steps = job["steps"]
        step_names = [s.get("name") or s.get("uses") for s in steps]
        auth_idx = step_names.index("Authenticate existing deploy identity for read-only scheduler restart export")
        validate_idx = step_names.index("Validate immutable definition and deploy target before authentication")
        verify_idx = step_names.index("Verify actual checkout before authentication")
        export_idx = step_names.index("Export read-only Scheduler and Cloud Run records")
        assess_idx = step_names.index("Assess exported Scheduler restart evidence offline")
        upload_idx = step_names.index("Upload sanitized Scheduler restart export and assessment")
        self.assertLess(validate_idx, auth_idx)
        self.assertLess(verify_idx, auth_idx)
        self.assertLess(auth_idx, export_idx)
        self.assertLess(export_idx, assess_idx)
        self.assertLess(assess_idx, upload_idx)

        job_text = wf_text.split(f"  {job_name}:\n", 1)[1].split("\n  # Owner checkpoints", 1)[0]
        for forbidden in ("scheduler jobs run", "run deploy", "add-iam", "gcloud auth login"):
            self.assertNotIn(forbidden, job_text)

        # Required check job remains intact.
        self.assertIn("ci-integ", wf["jobs"])
        self.assertIn("readonly_scheduler_restart_export", job["if"])
        self.assertNotIn("readonly_scheduler_restart_export", json.dumps(wf["jobs"]["candidate"]))

    def test_f1_f3_retired_and_active_ready_timestamps_and_window_bounds(self):
        # Active (non-retired) revision uses Ready.lastTransitionTime.
        state = self._base_state()
        state["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER,
            "2026-12-21T03:57:35Z",
            self.RESTARTED_AT,
            self.DIGEST_AFTER,
            self.SHA_DEPLOY,
            retired_at=None,
        )
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["restarted_at"], self.RESTARTED_AT)
        self.assertEqual(manifest["restarted_at_source"], "Ready")

        # Retired revision uses ContainerHealthy.lastTransitionTime (not Retired Ready timestamp).
        state = self._base_state()
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["restarted_at"], self.RESTARTED_AT)
        self.assertEqual(manifest["restarted_at_source"], "ContainerHealthy")

        failure_cases = []

        # Retired revision missing ContainerHealthy condition.
        s_retired_no_ch = self._base_state()
        s_retired_no_ch["run_revisions_list"]["stdout"][2]["status"]["conditions"] = [
            c for c in s_retired_no_ch["run_revisions_list"]["stdout"][2]["status"]["conditions"]
            if c["type"] != "ContainerHealthy"
        ]
        failure_cases.append(("retired_missing_container_healthy", s_retired_no_ch, "missing_revision_ready_timestamp"))

        # Retired revision with ContainerHealthy status=False.
        s_retired_ch_false = self._base_state()
        for c in s_retired_ch_false["run_revisions_list"]["stdout"][2]["status"]["conditions"]:
            if c["type"] == "ContainerHealthy":
                c["status"] = "False"
        failure_cases.append(("retired_container_healthy_false", s_retired_ch_false, "missing_revision_ready_timestamp"))

        # Retired revision with ContainerHealthy missing lastTransitionTime.
        s_retired_ch_no_ltt = self._base_state()
        for c in s_retired_ch_no_ltt["run_revisions_list"]["stdout"][2]["status"]["conditions"]:
            if c["type"] == "ContainerHealthy":
                c.pop("lastTransitionTime")
        failure_cases.append(("retired_container_healthy_no_ltt", s_retired_ch_no_ltt, "missing_revision_ready_timestamp"))

        # Active revision missing Ready.lastTransitionTime (F3 P3).
        s_active_no_ltt = self._base_state()
        active_rev = self._rev_obj(
            self.REV_AFTER,
            "2026-12-21T03:57:35Z",
            self.RESTARTED_AT,
            self.DIGEST_AFTER,
            self.SHA_DEPLOY,
            retired_at=None,
        )
        active_rev["status"]["conditions"][0].pop("lastTransitionTime")
        s_active_no_ltt["run_revisions_list"]["stdout"][2] = active_rev
        failure_cases.append(("active_ready_no_ltt", s_active_no_ltt, "missing_revision_ready_timestamp"))

        # Active revision Ready timestamp after deploy job ended (F1 P3b).
        s_active_late = self._base_state()
        s_active_late["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER,
            "2026-12-21T03:57:35Z",
            "2026-12-21T04:20:00Z",
            self.DIGEST_AFTER,
            self.SHA_DEPLOY,
            retired_at=None,
        )
        failure_cases.append(("active_ready_after_deploy_end", s_active_late, "revision_ready_outside_deploy_window"))

        # Retired revision ContainerHealthy timestamp after deploy job ended.
        s_retired_late = self._base_state()
        s_retired_late["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER,
            "2026-12-21T03:57:35Z",
            "2026-12-21T04:20:00Z",
            self.DIGEST_AFTER,
            self.SHA_DEPLOY,
            retired_at="2026-12-21T10:22:55Z",
        )
        failure_cases.append(("retired_healthy_after_deploy_end", s_retired_late, "revision_ready_outside_deploy_window"))

        # Ready timestamp earlier than creationTimestamp.
        s_before_created = self._base_state()
        s_before_created["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER,
            "2026-12-21T03:57:35Z",
            "2026-12-21T03:57:00Z",
            self.DIGEST_AFTER,
            self.SHA_DEPLOY,
            retired_at=None,
        )
        failure_cases.append(("ready_before_created", s_before_created, "revision_ready_outside_deploy_window"))

        # Deploy job with empty steps list (F3 P2).
        s_empty_steps = self._base_state()
        s_empty_steps["gh_run_view"]["stdout"]["jobs"][1]["steps"] = []
        failure_cases.append(("deploy_job_empty_steps", s_empty_steps, "missing_deploy_job_steps"))

        # Deploy job missing steps key (F3 P2b).
        s_no_steps = self._base_state()
        s_no_steps["gh_run_view"]["stdout"]["jobs"][1].pop("steps")
        failure_cases.append(("deploy_job_no_steps", s_no_steps, "missing_deploy_job_steps"))

        for label, bad_state, expected_code in failure_cases:
            with self.subTest(case=label):
                self._write_state(bad_state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn(expected_code, stderr)
                self.assertFalse((self.out_dir / "restart-receipt.json").exists())
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["failure_code"], expected_code)

    def test_f2_manual_curl_post_excluded_from_run_corroboration(self):
        # P1: no Scheduler POST reaches REV_AFTER; only one manual curl/8.5.0 401 POST does.
        state = self._base_state()
        kept_runs = [
            r for r in state["run_logs"]["stdout"]
            if r["resource"]["labels"]["revision_name"] != self.REV_AFTER
        ]
        kept_runs.append({
            "insertId": "manual-curl",
            "timestamp": "2026-12-21T04:10:07Z",
            "resource": {
                "type": "cloud_run_revision",
                "labels": {
                    "project_id": self.PROJECT,
                    "location": self.REGION,
                    "service_name": self.SERVICE,
                    "revision_name": self.REV_AFTER,
                },
            },
            "httpRequest": {
                "requestMethod": "POST",
                "userAgent": "curl/8.5.0",
                "requestUrl": f"https://drts-dev-api-fake.a.run.app{self.MAIL_PATH}",
                "status": 401,
            },
        })
        state["run_logs"]["stdout"] = kept_runs
        self._write_state(state)
        self._reset_log()
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        run_log_calls = [
            c for c in self._calls()
            if c["tool"] == "gcloud"
            and c["args"][:2] == ["logging", "read"]
            and 'resource.type="cloud_run_revision"' in c["args"][2]
        ]
        self.assertEqual(len(run_log_calls), 1)
        self.assertIn('httpRequest.userAgent="Google-Cloud-Scheduler"', run_log_calls[0]["args"][2])
        run_export_text = (self.out_dir / "run-requests.json").read_text()
        self.assertNotIn("manual-curl", run_export_text)
        self.assertNotIn("userAgent", run_export_text)
        # In-process verification of POST-only and exact-route filtering as well.
        state_noise = self._base_state()
        self._write_state(state_noise)
        rc_noise, _, stderr_noise = self._run_export()
        self.assertEqual(rc_noise, 0, msg=stderr_noise)
        noise_ids = {r["insertId"] for r in json.loads((self.out_dir / "run-requests.json").read_text())}
        self.assertNotIn("noise-post-extra", noise_ids)
        self.assertNotIn("noise-options", noise_ids)
        self.assertNotIn("noise-curl-401", noise_ids)
        # Re-run P1 state so the assessment below inspects P1's output.
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        assessment = scheduler_restart.assess_files(
            scheduler_export=self.out_dir / "scheduler-attempts.json",
            run_export=self.out_dir / "run-requests.json",
            schedules_file=self.out_dir / "schedules.json",
            revision_map_file=self.out_dir / "revision-map.json",
            restart_receipt_file=self.out_dir / "restart-receipt.json",
            window_start=manifest["window_start"],
            window_end=manifest["window_end"],
            scheduler_limit=manifest["scheduler_limit"],
            run_limit=manifest["run_limit"],
        )
        self.assertEqual(assessment["cloud_run"]["revision_corroboration"]["status"], "mismatch")
        self.assertIn(
            "receipt_after_revision_not_observed",
            assessment["cloud_run"]["revision_corroboration"]["reasons"],
        )
        self.assertEqual(assessment["verdict"], "restart_not_established")

        # When all run logs are non-Scheduler userAgent (curl or missing), export fails closed.
        for label, bad_ua in (("curl", "curl/8.5.0"), ("missing", None)):
            with self.subTest(only_ua=label):
                state = self._base_state()
                for rec in state["run_logs"]["stdout"]:
                    if bad_ua is None:
                        rec["httpRequest"].pop("userAgent", None)
                    else:
                        rec["httpRequest"]["userAgent"] = bad_ua
                self._write_state(state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn("empty_run_export", stderr)
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())

    def test_f4_ineligible_scheduled_task_jobs_fail_closed_with_job_and_state(self):
        for bad_state in ("PAUSED", "DISABLED", "UPDATE_FAILED"):
            with self.subTest(state=bad_state):
                state = self._base_state()
                state["scheduler_jobs_list"]["stdout"][2]["state"] = bad_state
                self._write_state(state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn("scheduler_job_not_enabled", stderr)
                self.assertIn(self.EXPIRY_JOB, stderr)
                self.assertIn(bad_state, stderr)
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["failure_code"], "scheduler_job_not_enabled")
                self.assertEqual(
                    manifest["ineligible_scheduler_jobs"],
                    [{
                        "job_id": self.EXPIRY_JOB,
                        "state": bad_state,
                        "http_method": "POST",
                        "reasons": ["not_enabled"],
                    }],
                )
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())

        # Non-POST scheduled-tasks job fails closed with job name and method.
        state = self._base_state()
        state["scheduler_jobs_list"]["stdout"][2]["httpTarget"]["httpMethod"] = "GET"
        self._write_state(state)
        self._seed_stale_files()
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 1)
        self.assertIn("scheduler_job_not_post", stderr)
        self.assertIn(self.EXPIRY_JOB, stderr)
        self.assertIn("GET", stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["failure_code"], "scheduler_job_not_post")
        self.assertEqual(
            manifest["ineligible_scheduler_jobs"],
            [{
                "job_id": self.EXPIRY_JOB,
                "state": "ENABLED",
                "http_method": "GET",
                "reasons": ["not_post"],
            }],
        )
        for name in scheduler_export.STALE_DATA_FILENAMES:
            self.assertFalse((self.out_dir / name).exists())

        # Malformed secret-bearing state value is masked to UNKNOWN_STATE.
        state = self._base_state()
        state["scheduler_jobs_list"]["stdout"][2]["state"] = "https://secret@bad.invalid"
        self._write_state(state)
        rc, stdout, stderr = self._run_export()
        self.assertEqual(rc, 1)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["failure_code"], "scheduler_job_not_enabled")
        self.assertEqual(manifest["ineligible_scheduler_jobs"][0]["state"], "UNKNOWN_STATE")
        self.assertNotIn("secret", stdout + stderr + json.dumps(manifest))

    def test_f5_interim_old_sha_revision_during_deploy_not_selected_as_before_revision(self):
        # P5: interim secret-release revision created after Deploy — api startedAt (03:55:01Z)
        # carrying SHA_BEFORE must not be chosen as before_revision.
        interim = self._rev_obj(
            "drts-dev-api-00211-aa0",
            "2026-12-21T03:55:08Z",
            "2026-12-21T03:55:15Z",
            self.DIGEST_AFTER,
            self.SHA_BEFORE,
            retired_at="2026-12-21T03:55:45Z",
        )
        state = self._base_state()
        state["run_revisions_list"]["stdout"].insert(1, interim)
        self._write_state(state)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["before_revision"], self.REV_BEFORE)
        self.assertEqual(manifest["after_revision"], self.REV_AFTER)
        assessment = scheduler_restart.assess_files(
            scheduler_export=self.out_dir / "scheduler-attempts.json",
            run_export=self.out_dir / "run-requests.json",
            schedules_file=self.out_dir / "schedules.json",
            revision_map_file=self.out_dir / "revision-map.json",
            restart_receipt_file=self.out_dir / "restart-receipt.json",
            window_start=manifest["window_start"],
            window_end=manifest["window_end"],
            scheduler_limit=manifest["scheduler_limit"],
            run_limit=manifest["run_limit"],
        )
        self.assertEqual(assessment["verdict"], "restart_continuity_observed")
        self.assertEqual(assessment["cloud_run"]["revision_corroboration"]["status"], "corroborated")

        # When only the interim revision exists (none strictly before Deploy — api startedAt), fail closed.
        state = self._base_state()
        state["run_revisions_list"]["stdout"] = [interim] + state["run_revisions_list"]["stdout"][1:]
        self._write_state(state)
        self._seed_stale_files()
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 1)
        self.assertIn("missing_before_revision_for_deploy", stderr)
        self.assertFalse((self.out_dir / "restart-receipt.json").exists())

    def test_f6_deploy_revision_timezone_and_gh_permission_rejection_guards(self):
        cases = []

        # 1) databaseId mismatch
        s_dbid = self._base_state()
        s_dbid["gh_run_view"]["stdout"]["databaseId"] = 99999999999
        cases.append(("dbid_mismatch", s_dbid, "missing_deploy_run_record"))

        # 2) workflowName mismatch
        s_wf = self._base_state()
        s_wf["gh_run_view"]["stdout"]["workflowName"] = "CI"
        cases.append(("workflow_name_mismatch", s_wf, "unexpected_deploy_workflow"))

        # 3) Deploy services job failed even though top-level run says success
        s_job_fail = self._base_state()
        s_job_fail["gh_run_view"]["stdout"]["jobs"][1]["conclusion"] = "failure"
        cases.append(("deploy_job_conclusion_failure", s_job_fail, "deploy_job_not_succeeded"))

        # 4) Deploy — api step failed even though job says success
        s_step_fail = self._base_state()
        s_step_fail["gh_run_view"]["stdout"]["jobs"][1]["steps"][0]["conclusion"] = "failure"
        cases.append(("api_step_conclusion_failure", s_step_fail, "deploy_api_step_missing_or_failed"))

        # 5) Revisions in deploy window have wrong candidate SHA
        s_rev_sha = self._base_state()
        s_rev_sha["run_revisions_list"]["stdout"][1] = self._rev_obj(
            self.REV_MID, "2026-12-21T03:55:20Z", "2026-12-21T03:55:45Z", self.DIGEST_AFTER, self.SHA_BEFORE,
        )
        s_rev_sha["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER, "2026-12-21T03:57:35Z", self.RESTARTED_AT, self.DIGEST_AFTER, self.SHA_BEFORE,
        )
        cases.append(("rev_sha_mismatch", s_rev_sha, "missing_after_revision_for_deploy"))

        # 6) Revision with deploy SHA was created outside the deploy window
        s_rev_win = self._base_state()
        s_rev_win["run_revisions_list"]["stdout"][1] = self._rev_obj(
            self.REV_MID, "2026-12-21T05:30:00Z", "2026-12-21T05:30:20Z", self.DIGEST_AFTER, self.SHA_DEPLOY,
        )
        s_rev_win["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER, "2026-12-21T05:35:00Z", "2026-12-21T05:35:20Z", self.DIGEST_AFTER, self.SHA_DEPLOY,
        )
        cases.append(("rev_outside_deploy_window", s_rev_win, "missing_after_revision_for_deploy"))

        # 7) After revisions in deploy window are not Ready
        s_rev_not_ready_after = self._base_state()
        s_rev_not_ready_after["run_revisions_list"]["stdout"][1] = self._rev_obj(
            self.REV_MID, "2026-12-21T03:55:20Z", "2026-12-21T03:55:45Z", self.DIGEST_AFTER, self.SHA_DEPLOY, ready=False,
        )
        s_rev_not_ready_after["run_revisions_list"]["stdout"][2] = self._rev_obj(
            self.REV_AFTER, "2026-12-21T03:57:35Z", self.RESTARTED_AT, self.DIGEST_AFTER, self.SHA_DEPLOY, ready=False,
        )
        cases.append(("rev_not_ready_after", s_rev_not_ready_after, "missing_after_revision_for_deploy"))

        # 8) Only revision before deploy window is not Ready
        s_rev_not_ready_before = self._base_state()
        s_rev_not_ready_before["run_revisions_list"]["stdout"][0] = self._rev_obj(
            self.REV_BEFORE, "2026-12-20T12:00:00Z", "2026-12-20T12:00:25Z", self.DIGEST_BEFORE, self.SHA_BEFORE, ready=False,
        )
        cases.append(("rev_not_ready_before", s_rev_not_ready_before, "missing_before_revision_for_deploy"))

        # 9) Non-UTC schedule timezone rejected
        s_tz = self._base_state()
        s_tz["scheduler_jobs_list"]["stdout"][0]["timeZone"] = "Asia/Taipei"
        cases.append(("non_utc_timezone", s_tz, "unsupported_schedule_timezone"))

        for label, bad_state, expected_code in cases:
            with self.subTest(case=label):
                self._write_state(bad_state)
                self._seed_stale_files()
                rc, _, stderr = self._run_export()
                self.assertEqual(rc, 1)
                self.assertIn(expected_code, stderr)
                self.assertFalse((self.out_dir / "restart-receipt.json").exists())
                manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
                self.assertEqual(manifest["failure_code"], expected_code)
                for name in scheduler_export.STALE_DATA_FILENAMES:
                    self.assertFalse((self.out_dir / name).exists())

        # 10) gh permission denied reports actions:read without leaking secrets
        s_gh_perm = self._base_state()
        s_gh_perm["gh_run_view"] = {
            "rc": 1,
            "stderr": "HTTP 403: Resource not accessible by integration (forbidden) token=TOP-SECRET-GH",
        }
        self._write_state(s_gh_perm)
        self._seed_stale_files()
        rc, stdout, stderr = self._run_export()
        self.assertEqual(rc, 1)
        manifest = json.loads((self.out_dir / "export-manifest.json").read_text())
        self.assertEqual(manifest["failure_code"], "permission_denied")
        self.assertIn("gh run view", manifest["denied_command"])
        self.assertEqual(manifest["denied_permissions"], ["actions:read"])
        self.assertIn("actions:read", stderr)
        self.assertNotIn("TOP-SECRET-GH", stdout + stderr + json.dumps(manifest))
        for name in scheduler_export.STALE_DATA_FILENAMES:
            self.assertFalse((self.out_dir / name).exists())

        # 11) Non-Ready newer revisions are skipped in favor of the latest Ready revision
        #     (catches removing is_ready from list selection even with post-describe defense-in-depth).
        s_skip_after = self._base_state()
        s_skip_after["run_revisions_list"]["stdout"].append(
            self._rev_obj(
                "drts-dev-api-00213-ddd",
                "2026-12-21T03:58:00Z",
                "2026-12-21T03:58:10Z",
                self.DIGEST_AFTER,
                self.SHA_DEPLOY,
                ready=False,
            )
        )
        self._write_state(s_skip_after)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        self.assertEqual(json.loads((self.out_dir / "export-manifest.json").read_text())["after_revision"], self.REV_AFTER)

        s_skip_before = self._base_state()
        s_skip_before["run_revisions_list"]["stdout"].insert(
            1,
            self._rev_obj(
                "drts-dev-api-00210-zzz",
                "2026-12-20T13:00:00Z",
                "2026-12-20T13:00:25Z",
                self.DIGEST_BEFORE,
                self.SHA_BEFORE,
                ready=False,
            ),
        )
        self._write_state(s_skip_before)
        rc, _, stderr = self._run_export()
        self.assertEqual(rc, 0, msg=stderr)
        self.assertEqual(json.loads((self.out_dir / "export-manifest.json").read_text())["before_revision"], self.REV_BEFORE)


if __name__ == "__main__":
    unittest.main()
