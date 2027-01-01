"""End-to-end scheduler decisions with only process and I/O boundaries isolated."""
from __future__ import annotations

import copy
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from control_plane.runtime import supervisor_runtime as rt
from control_plane.usecases.task_board_commands import TaskBoardCommandExecutor, TaskBoardCommandRuntime
from test_ai_status import ai_status as cli


def task(name="TASK", **kw):
    return dict({"id": name, "status": "todo", "owner": "Codex", "reviewer": "Claude",
                 "last_update": "2026-12-12T01:00:00Z", "depends_on": []}, **kw)


def merged(**kw):
    return task(**{"status": "acceptance", "owner": "Gemini2", "candidate_sha": "a"*40,
                  "candidate_generation": "gen1", "candidate_branch": "gemini2/task",
                  "reviewed_sha": "a"*40, "ci_sha": "a"*40, "ci_status": "success",
                  "merge_sha": "b"*40, "next": "Preserve the original evidence",
                  "required_acceptance": ["demo", "publish"], "acceptance_evidence": {"demo":"proof"},
                  **kw})


def worker(name, agent="Codex", status="running"):
    return {"agent_id": agent.lower(), "run_id": name, "task_id": name, "status": status,
            "request_snapshot": {"reason":"owned_in_progress_dispatch"}}


class BalanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.config = {
            "schema": {"tasks_path": "tasks", "task_id_field": "id", "assignee_field": "owner",
                       "reviewer_field": "reviewer", "status_field": "status"},
            "agents": {a.lower(): {"id": a.lower(), "display_name": a, "provider": a.lower()}
                       for a in ["Gemini", "Gemini2", "Codex", "Claude", "Codex2"]},
            "providers": {},
            "ready_dispatcher": {"max_tasks_per_agent":1,
                "helper_claim": {"enabled": True, "task_statuses": ["todo", "backlog", "review", "acceptance"],
                                 "respect_explicit_owner_when_paused": False,
                                 "acceptance_fallbacks": {"Gemini2": ["Gemini"]}}},
            "worker_reassignment": {"enabled": True, "reviewer_fallbacks": {"Codex2": ["Codex", "Gemini"]}}
        }
        self.config["paths"] = {"status_file": str(self.root/"ai-status.json")}
        self.board = {"tasks": [], "handoffs": [], "blockers": []}
        self.state = {"workers": {}, "queue": {"events": {}}, "provider_pauses": {
            "gemini2": {"lane_id": "gemini2", "scope": "lane", "kind": "quota", "resume_at": 4102444800.0}}}
        self.events = []
        self.env = {"AI_NAME": "Supervisor"}
        self.executor = TaskBoardCommandExecutor(TaskBoardCommandRuntime(
            status_file=self.root/"ai-status.json", load_state=lambda:copy.deepcopy(self.board),
            save_state=self.board.update, sync_all=self.board.update, read_only_commands={},
            mutation_commands={"reassign":cli.command_reassign, "blocker":cli.command_blocker,
                               "resume-blocked":cli.command_resume_blocked}))
        for ctx in (patch.object(cli, "ROOT", self.root), patch.object(cli, "append_log"),
                    patch.dict(os.environ,self.env,clear=True), patch.object(rt,"write_activity_log"),
                    patch.object(rt,"load_status",side_effect=lambda *_:copy.deepcopy(self.board)),
                    patch.object(rt,"load_provider_report",return_value={"providers":{}}),
                    patch.object(rt,"load_event_queue",return_value=[]),
                    patch.object(rt,"queue_delivery_event",side_effect=lambda c,e: self.events.append(e) or True),
                    patch.object(rt,"run_task_board_command",side_effect=self.command)):
            ctx.start()
            self.addCleanup(ctx.stop)

    def command(self, config, command, args, *, environ=None):
        from control_plane.usecases.task_board_commands import TaskBoardCommandResult
        with patch.dict(os.environ,environ or {},clear=True):
            try:
                self.executor.execute(command,args)
                return TaskBoardCommandResult(0)
            except SystemExit as exc:
                return TaskBoardCommandResult(1,stderr=str(exc))

    def dispatch(self,*entries):
        if entries:
            self.board["tasks"] = list(entries)
        self.events.clear()
        rt.dispatch_ready_tasks(self.config,self.state,{"providers":{}})
        return [(e["task_id"],e["target_agent"]) for e in self.events]

    def test_last_dependency_wins_over_equal_priority_leaf(self):
        self.config["ready_dispatcher"]["max_dispatches_per_tick"] = 1
        self.assertEqual(self.dispatch(task("LEAF"), task("GATE"), task("CHILD",depends_on=["GATE"])),
                         [("GATE","Codex")])

    def test_multi_input_child_does_not_outrank_immediate_unlock(self):
        self.config["ready_dispatcher"]["max_dispatches_per_tick"] = 1
        rows=[task("OTHER"),task("GATE"),task("STOP",status="blocked"),
              task("NOW",depends_on=["GATE"]),task("LATER",depends_on=["OTHER","STOP"])]
        self.assertEqual(self.dispatch(*rows),[("GATE","Codex")])

    def test_idle_reviewer_skips_full_first_fallback_and_preserves_handoff(self):
        self.state["workers"] = {"c":worker("c"),"r":worker("r","Codex2")}
        row=task(status="review",owner="Claude",reviewer="Codex2",candidate_sha="a"*40,
                 candidate_generation="gen1",candidate_branch="claude/branch",next="Use the original run")
        row["candidate_review_handoff"]={k:row[k] for k in
            ("owner","reviewer","candidate_sha","candidate_generation","candidate_branch")}
        self.assertEqual(self.dispatch(row),[("TASK","Gemini")])
        new=self.board["tasks"][0]
        self.assertEqual(new["reviewer"],"Gemini")
        self.assertTrue(cli.candidate_review_handoff_is_current(new))
        self.assertEqual(new["next"],"Use the original run")

    def test_quota_acceptance_transfers_only_verification_to_sibling(self):
        row=merged()
        self.assertEqual(self.dispatch(row),[("TASK","Gemini")])
        current=self.board["tasks"][0]
        self.assertEqual(current["owner"],"Gemini")
        self.assertIn("Gemini2",current["previous_owners"])
        for k in row.keys()-{"owner","previous_owners","last_update"}:
            self.assertEqual(current[k],row[k],k)
        self.assertEqual(self.events[0]["reason"],"acceptance_ready_dispatch")
        self.assertEqual(self.events[0]["task"]["next"],row["next"])

    def test_report_only_work_is_available_to_idle_eligible_lane(self):
        self.state["workers"]={"work":worker("work")}
        row=task(task_class="verification",mutates_canonical=False,write_scopes=[],
                 eligible_agents={"owner":["Codex","Gemini"],"reviewer":["Claude"]})
        self.assertEqual(self.dispatch(row),[("TASK","Gemini")])

    def test_idle_helper_does_not_steal_an_existing_review(self):
        self.state["workers"]={"TASK":worker("TASK","Codex2")}
        self.assertEqual(self.dispatch(task(status="review",owner="Claude",reviewer="Codex2")),[])

    def test_refuse_ineligible_or_blocked_acceptance(self):
        for change in ({"ci_sha":"f"*40}, {"external_gate":True}, {"reviewer":"Gemini"},
                       {"depends_on":["OPEN"]}, {"acceptance_review_request":{"state":"pending"}},
                       {"mutates_canonical":False}, {"eligible_agents":{"owner":["Gemini2"],"reviewer":["Claude"]}},
                       {"required_acceptance":[]}, {"waiting_for":"Customer"}, {"reviewed_sha":None}):
            with self.subTest(change=change):
                self.state.pop("chair_reassignment_guards",None)
                self.assertEqual(self.dispatch(merged(**change),task("OPEN",status="blocked")),[])

    def test_manual_reassign_cannot_move_frozen_acceptance(self):
        self.board["tasks"]=[merged()]
        with self.assertRaises(SystemExit):
            self.executor.execute("reassign",["TASK","Gemini","Claude","no snapshot"])

    def test_busy_owner_without_quota_does_not_transfer_acceptance(self):
        self.state["provider_pauses"].clear()
        self.state["workers"]={"work":worker("work","Gemini2")}
        self.assertEqual(self.dispatch(merged()),[])

    def test_backoff_and_suspended_approval_keep_task_exclusive(self):
        for status in ("suspended_approval","waiting_approval","retry_backoff","running"):
            with self.subTest(status=status):
                self.state["workers"]={"TASK":worker("TASK","Gemini2",status)}
                self.assertEqual(self.dispatch(merged()),[])

    def test_reviewer_has_to_be_independent(self):
        self.state["workers"]={"busy":worker("busy","Codex2"),"c":worker("c","Codex")}
        row=task(status="review",owner="Claude",reviewer="Codex2",previous_owners=["Gemini"])
        self.assertEqual(self.dispatch(row),[])

    def test_no_reassignment_on_intervening_generation_change(self):
        original=self.command
        def drift(*a,**kw):
            self.board["tasks"][0]["candidate_generation"]="different"
            return original(*a,**kw)
        with patch.object(rt,"run_task_board_command",side_effect=drift):
            self.assertEqual(self.dispatch(merged()),[])
        self.assertEqual(self.board["tasks"][0]["owner"],"Gemini2")

    def test_ready_owner_work_precedes_low_priority_helper(self):
        self.state["workers"]={"work":worker("work")}
        self.config["ready_dispatcher"]["max_dispatches_per_tick"]=1
        self.assertEqual(self.dispatch(task("LOW", priority="P3"),task("OWN",owner="Gemini",priority="P0")),
                         [("OWN","Gemini")])

    def test_active_owner_and_pending_reviewer_are_mutually_exclusive(self):
        row = task(status="review", reviewer="Codex2")
        self.state["workers"] = {"TASK": worker("TASK", "Codex")}
        self.assertEqual(self.dispatch(row), [])
        self.state["workers"].clear()
        with patch.object(rt, "outstanding_delivery_indexes", return_value=(
            {"codex"}, {("TASK", "codex")}, set()
        )):
            self.assertEqual(self.dispatch(row), [])

    def test_chair_dispatch_cannot_bypass_an_active_owner(self):
        self.state["workers"] = {"TASK": worker("TASK")}
        self.board["tasks"] = [task(status="review", reviewer="Codex2")]
        action = {"action":"dispatch_now", "task_id":"TASK", "reason":"Review the current candidate"}
        self.assertFalse(rt.apply_chair_task_action(self.config, self.state, action, {"providers":{}}))
        self.assertFalse(self.events)

    def test_only_unstarted_reviews_can_move(self):
        self.state["workers"] = {"busy": worker("busy", "Codex2")}
        row = task(status="review", owner="Claude", reviewer="Codex2",
                   candidate_generation="current", candidate_sha="a" * 40)
        outcome = {"candidate_generation":"current", "candidate_sha":"a" * 40, "role":"reviewer"}
        row["worker_outcomes"] = {"receipt":outcome}
        self.assertEqual(self.dispatch(row), [])
        outcome["candidate_generation"] = "old"
        self.assertEqual(self.dispatch(dict(row, reviewed_sha="a" * 40)), [])
        self.assertEqual(self.dispatch(row), [("TASK", "Codex")])

    def test_stale_quota_and_auth_pause_cannot_move_acceptance(self):
        self.state["provider_pauses"]["gemini2"]["resume_at"] = 1
        self.state["provider_pauses"]["auth"] = {"kind":"auth","lane_id":"gemini2","scope":"lane"}
        self.assertEqual(self.dispatch(merged()), [])

    def test_acceptance_fallback_is_opt_in(self):
        self.config["ready_dispatcher"]["helper_claim"].pop("acceptance_fallbacks")
        self.assertEqual(self.dispatch(merged()), [])

    def test_soft_target_prefers_less_occupied_lane_but_never_caps_it(self):
        opts = self.config["ready_dispatcher"]
        opts["max_tasks_per_agent_by_lane"] = {"codex":3, "gemini":6}
        opts["helper_claim"]["target_load_by_lane"] = {"codex":3, "gemini":4}
        self.state["workers"] = {name:worker(name, agent) for name, agent in (
            ("a","Codex"), ("b","Gemini"), ("c","Codex2"))}
        self.assertEqual(self.dispatch(task(status="review", owner="Claude", reviewer="Codex2")),
                         [("TASK","Gemini")])
        for i in range(3):
            self.state["workers"][str(i)] = worker(str(i), "Gemini")
        row = task("NEXT", status="review", owner="Claude", reviewer="Codex2",
                   eligible_agents={"owner":["Claude"],"reviewer":["Gemini","Codex2"]})
        self.assertEqual(self.dispatch(row), [("NEXT","Gemini")])

    def test_independent_verification_beats_equivalent_helper_work(self):
        self.config["ready_dispatcher"]["max_dispatches_per_tick"] = 1
        self.state["workers"] = {"work":worker("work")}
        row = task("TEST", task_class="verification", mutates_canonical=False,
                   eligible_agents={"owner":["Gemini","Codex"], "reviewer":["Claude"]})
        self.assertEqual(self.dispatch(task("OTHER", eligible_agents=row["eligible_agents"]), row),
                         [("TEST","Gemini")])
        self.assertEqual(len(self.board["tasks"]), 2)

    def test_owner_cannot_self_authorize_extensions(self):
        values = {"AI_NAME":"Codex", "TASK_METADATA_JSON":json.dumps(
            {"auto_scope_extensions":["apps/api/another.ts"]})}
        with patch.dict(os.environ, values), self.assertRaisesRegex(SystemExit, "Only Supervisor"):
            cli.command_assign(self.board, ["TASK","Codex","Claude"])

    def scope_request(self):
        path="apps/api/tests/unit/a.test.ts"
        file=self.root/path
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_text("sample")
        row=task(status="in_progress",write_scopes=["apps/api/tests/unit/b.test.ts"],
                 auto_scope_extensions=[path],task_class="implementation",mutates_canonical=True)
        self.board["tasks"]=[row]
        with patch.dict(os.environ,{"AI_NAME":"Codex"}):
            self.executor.execute("blocker",["TASK","Need regression coverage","Claude","--scope",path])
        return path

    def test_single_approved_file_auto_resumes_original_owner(self):
        path=self.scope_request()
        self.dispatch()
        t=self.board["tasks"][0]
        self.assertEqual((t["status"],t["owner"]),("in_progress","Codex"))
        self.assertEqual(t["write_scopes"],["apps/api/tests/unit/b.test.ts",path])
        self.assertEqual(self.board["blockers"][0]["status"],"resolved")
        self.assertIn("Need regression coverage",t["next"])
        self.assertEqual(self.dispatch(),[("TASK","Codex")])

    def test_board_rechecks_scope_conflicts_under_lock(self):
        path = self.scope_request()
        original = self.command
        def conflict(*args, **kwargs):
            self.board["tasks"].append(task("OTHER", status="in_progress", write_scopes=[path]))
            return original(*args, **kwargs)
        with patch.object(rt, "run_task_board_command", side_effect=conflict):
            self.assertEqual(self.dispatch(), [])
        self.assertEqual(self.board["tasks"][0]["status"], "blocked")
        self.assertEqual(self.board["blockers"][0]["status"], "open")
        self.assertNotIn(path, self.board["tasks"][0]["write_scopes"])

    def held(self, name="HELD", age_hours=100, **kw):
        """A parent its completed helper kept blocked: no chair route is left."""
        stamp = (datetime.now(timezone.utc) - timedelta(hours=age_hours)).isoformat()
        parent = task(name, status="blocked", waiting_for="Claude", next="Waiting for the shared site",
                      candidate_sha="a"*40, **kw)
        helper = task(name + "-UNBLOCK-MANUAL-UNBLOCK", status="done", task_class="unblock", helper_parent=name,
                      helper_kind="manual_unblock", resolved_parent_status="blocked", resolved_parent_at=stamp)
        self.board["blockers"].append({"task_id": name, "owner": "Codex", "waiting_for": "Claude",
                                       "message": parent["next"], "status": "open", "created_at": stamp})
        return parent, helper

    def test_old_hold_returns_to_its_owner_with_the_previous_reason(self):
        self.dispatch(*self.held())
        row = self.board["tasks"][0]
        self.assertEqual((row["status"], row["owner"], row["candidate_sha"]), ("in_progress", "Codex", "a"*40))
        self.assertIn("Waiting for the shared site", row["next"])
        self.assertNotIn("waiting_for", row)
        self.assertEqual(self.board["blockers"][0]["status"], "resolved")
        self.assertEqual(self.dispatch(), [("HELD", "Codex")])

    def test_one_hold_is_rechecked_per_interval_oldest_first(self):
        newer, older = self.held("NEWER", 80), self.held("OLDER", 200)
        self.dispatch(*newer, *older)
        self.dispatch()
        status = {row["id"]: row["status"] for row in self.board["tasks"]}
        self.assertEqual((status["OLDER"], status["NEWER"]), ("in_progress", "blocked"))
        # The interval must survive the state being saved and read back.
        from control_plane.infra.runtime_repo import migrate_state
        saved = migrate_state(copy.deepcopy(self.state))
        self.assertTrue(saved["deadlock_recovery"]["held_recheck_at"])
        self.state["deadlock_recovery"] = saved["deadlock_recovery"]
        self.state.pop("ready_dispatcher", None)
        self.dispatch()
        self.assertEqual({row["id"]: row["status"] for row in self.board["tasks"]}["NEWER"], "blocked")
        self.state["deadlock_recovery"]["held_recheck_at"] = "2026-12-01T00:00:00Z"
        self.dispatch()
        self.assertEqual({row["id"]: row["status"] for row in self.board["tasks"]}["NEWER"], "in_progress")

    def test_recheck_leaves_other_holds_alone(self):
        for case in ("recent", "external", "release", "merged", "dependency", "paused", "running", "disabled",
                     "chair_route"):
            with self.subTest(case=case):
                self.board["blockers"], self.state["workers"] = [], {}
                self.state.pop("ready_dispatcher", None)
                self.state.pop("deadlock_recovery", None)
                self.state["provider_pauses"].pop("codex", None)
                self.config["ready_dispatcher"].pop("held_recheck", None)
                parent, helper = self.held(age_hours=10 if case == "recent" else 100)
                rows = [parent, helper]
                if case == "external": parent["external_gate"] = True
                elif case == "release": parent.update(task_class="release", mutates_canonical=False)
                elif case == "merged": parent["merge_sha"] = "b"*40
                elif case == "dependency": parent["depends_on"] = ["NOT-DONE"]
                elif case == "paused":
                    self.state["provider_pauses"]["codex"] = {
                        "lane_id": "codex", "scope": "lane", "kind": "quota", "resume_at": 4102444800.0}
                elif case == "running": self.state["workers"] = {"HELD": worker("HELD", "Codex", "suspended_approval")}
                elif case == "disabled": self.config["ready_dispatcher"]["held_recheck"] = {"enabled": False}
                elif case == "chair_route": rows = [parent]
                self.board["tasks"] = rows
                before = copy.deepcopy(self.board)
                self.dispatch()
                self.assertEqual(self.board, before)

    def test_old_hold_with_a_superseded_helper_is_rechecked(self):
        parent, helper = self.held()
        helper.update(status="superseded")
        helper.pop("resolved_parent_status"), helper.pop("resolved_parent_at")
        self.dispatch(parent, helper)
        self.assertEqual([row["status"] for row in self.board["tasks"]], ["in_progress", "superseded"])
        self.assertEqual(self.dispatch(), [("HELD", "Codex")])

    def test_recheck_waits_for_an_unfinished_helper_of_another_kind(self):
        # The manual helper is finished, while a later helper still works on the same parent.
        for case, changes, rechecked in (
            ("working", {}, False), ("stuck", {"status": "blocked"}, False), ("closed", {"status": "superseded"}, True),
            ("another_parent", {"helper_parent": "OTHER"}, True),
            ("not_a_helper", {"task_class": "implementation"}, True),
        ):
            with self.subTest(case=case):
                self.board["blockers"] = []
                self.state.pop("deadlock_recovery", None)
                parent, helper = self.held()
                other = task("HELD-UNBLOCK-HISTORY-REPAIR", status="in_progress", owner="Gemini", task_class="unblock",
                             helper_parent="HELD", helper_kind="history_repair")
                self.dispatch(parent, helper, {**other, **changes})
                self.assertEqual(self.board["tasks"][0]["status"], "in_progress" if rechecked else "blocked")
                self.assertEqual("held_recheck_at" in self.state.get("deadlock_recovery", {}), rechecked)

    def test_board_refuses_a_recheck_when_the_blocker_changed(self):
        rows = self.held()
        original = self.command
        def changed(*args, **kwargs):
            self.board["blockers"][0]["message"] = "A different blocker"
            return original(*args, **kwargs)
        with patch.object(rt, "run_task_board_command", side_effect=changed) as writer:
            self.assertEqual(self.dispatch(*rows), [])
            self.assertEqual(self.dispatch(), [])
        self.assertEqual(writer.call_count, 1)
        self.assertEqual(self.board["tasks"][0]["status"], "blocked")
        self.assertEqual(self.board["blockers"][0]["status"], "open")

    def test_recheck_allows_archived_dependencies_and_keeps_unknown_or_open_blocked(self):
        for case, archived, extra_tasks, resumed in (
            ("archived_list", ["ARCHIVED-DEP"], [], True),
            ("archived_dict", {"ARCHIVED-DEP": True}, [], True),
            ("live_open_overrides_archive", ["ARCHIVED-DEP"],
             [task("ARCHIVED-DEP", status="in_progress")], False),
            ("unknown_not_archived", [], [], False),
        ):
            with self.subTest(case=case):
                self.board["blockers"], self.state["workers"] = [], {}
                self.state.pop("deadlock_recovery", None)
                self.board["archived_task_ids"] = copy.deepcopy(archived)
                dep_id = "UNKNOWN-DEP" if case == "unknown_not_archived" else "ARCHIVED-DEP"
                parent, helper = self.held(depends_on=[dep_id])
                self.dispatch(parent, helper, *extra_tasks)
                row = self.board["tasks"][0]
                if resumed:
                    self.assertEqual((row["status"], row["owner"]), ("in_progress", "Codex"))
                    self.assertEqual(self.dispatch(), [("HELD", "Codex")])
                else:
                    self.assertEqual(row["status"], "blocked")
                    self.assertEqual(self.board["blockers"][0]["status"], "open")
                    self.assertNotIn("held_recheck_at", self.state.get("deadlock_recovery", {}))

    def test_recheck_skips_disabled_unconfigured_or_legacy_alias_owner_lanes(self):
        base_agents = copy.deepcopy(self.config["agents"])
        for case in ("disabled_lane", "disabled_lane_does_not_starve_other_owner",
                     "unconfigured_owner", "legacy_alias_owner"):
            with self.subTest(case=case):
                self.board["blockers"], self.state["workers"] = [], {}
                self.state.pop("deadlock_recovery", None)
                self.config["agents"] = copy.deepcopy(base_agents)
                self.config["ready_dispatcher"].pop("max_tasks_per_agent_by_lane", None)
                if case == "disabled_lane":
                    self.config["ready_dispatcher"]["max_tasks_per_agent_by_lane"] = {"codex": 0}
                    self.dispatch(*self.held())
                    self.assertEqual(self.board["tasks"][0]["status"], "blocked")
                    self.assertEqual(self.board["blockers"][0]["status"], "open")
                    self.assertNotIn("held_recheck_at", self.state.get("deadlock_recovery", {}))
                elif case == "disabled_lane_does_not_starve_other_owner":
                    self.config["ready_dispatcher"]["max_tasks_per_agent_by_lane"] = {"codex": 0}
                    disabled_pair = self.held("HELD-CODEX", 200, owner="Codex")
                    active_pair = self.held("HELD-CLAUDE", 100, owner="Claude")
                    self.dispatch(*disabled_pair, *active_pair)
                    statuses = {row["id"]: row["status"] for row in self.board["tasks"]}
                    self.assertEqual((statuses["HELD-CODEX"], statuses["HELD-CLAUDE"]), ("blocked", "in_progress"))
                elif case == "unconfigured_owner":
                    self.dispatch(*self.held(owner="UnknownAgent"))
                    self.assertEqual(self.board["tasks"][0]["status"], "blocked")
                    self.assertEqual(self.board["blockers"][0]["status"], "open")
                    self.assertNotIn("held_recheck_at", self.state.get("deadlock_recovery", {}))
                elif case == "legacy_alias_owner":
                    self.config["agents"]["oldlane"] = {
                        "id": "oldlane", "display_name": "OldLane (legacy alias)", "provider": "oldlane",
                    }
                    self.dispatch(*self.held(owner="oldlane"))
                    self.assertEqual(self.board["tasks"][0]["status"], "blocked")
                    self.assertEqual(self.board["blockers"][0]["status"], "open")
                    self.assertNotIn("held_recheck_at", self.state.get("deadlock_recovery", {}))

    def test_recheck_orders_oldest_hold_by_utc_instant_across_offsets_and_subseconds(self):
        for case, older_stamp, newer_stamp in (
            ("timezone_offset", "2026-12-10T09:00:00+08:00", "2026-12-10T02:00:00Z"),
            ("subseconds", "2026-12-10T00:00:00Z", "2026-12-10T00:00:00.500000Z"),
        ):
            with self.subTest(case=case):
                self.board["blockers"], self.state["workers"] = [], {}
                self.state.pop("deadlock_recovery", None)
                older_parent, older_helper = self.held("OLDER", 200)
                newer_parent, newer_helper = self.held("NEWER", 200)
                self.board["blockers"][0]["created_at"] = older_stamp
                older_helper["resolved_parent_at"] = older_stamp
                self.board["blockers"][1]["created_at"] = newer_stamp
                newer_helper["resolved_parent_at"] = newer_stamp
                self.dispatch(newer_parent, newer_helper, older_parent, older_helper)
                statuses = {row["id"]: row["status"] for row in self.board["tasks"]}
                self.assertEqual((statuses["OLDER"], statuses["NEWER"]), ("in_progress", "blocked"))

    def test_recheck_rejects_nonpositive_or_nonfinite_min_age_and_falls_back_on_malformed_config(self):
        from control_plane.domain.dispatch_policy import claim_snapshot
        from control_plane.domain.chair_policy import open_blocker_fingerprint
        from control_plane.domain.unblock_resolution import HELD_RECHECK, held_recheck_due

        # Part A: ai_status resume-blocked rejects non-positive / non-finite TASK_HELD_MIN_AGE_HOURS
        for age_hours in (0.1, 100):
            for bad_env in ("0", "-1", "nan", "-inf", "inf"):
                with self.subTest(part="command", age_hours=age_hours, bad_env=bad_env):
                    self.board["blockers"] = []
                    parent, helper = self.held(age_hours=age_hours)
                    self.board["tasks"] = [parent, helper]
                    fp, _ = open_blocker_fingerprint(self.board["blockers"], parent["id"])
                    result = self.command(
                        self.config,
                        "resume-blocked",
                        [parent["id"], "in_progress", "recheck"],
                        environ={
                            "AI_NAME": "Supervisor",
                            "TASK_RESUME_BASIS": HELD_RECHECK,
                            "TASK_CLAIM_SNAPSHOT": claim_snapshot(parent),
                            "TASK_HELD_BLOCKER": fp,
                            "TASK_HELD_MIN_AGE_HOURS": bad_env,
                        },
                    )
                    self.assertFalse(result.ok)
                    self.assertEqual(self.board["tasks"][0]["status"], "blocked")
                    self.assertEqual(self.board["blockers"][0]["status"], "open")

        # Part B: held_recheck_due rejects invalid min_age_hours directly
        self.board["blockers"] = []
        parent, helper = self.held(age_hours=100)
        self.board["tasks"] = [parent, helper]
        now = datetime.now(timezone.utc)
        for bad_age in (0, -1, float("nan"), float("inf"), float("-inf"), True):
            with self.subTest(part="domain", bad_age=bad_age):
                self.assertFalse(held_recheck_due(self.board, parent, now=now, min_age_hours=bad_age))

        # Part C: held_recheck_settings falls back safely on malformed config
        for bad_cfg in (
            {"min_age_hours": None, "interval_minutes": None},
            {"min_age_hours": 0, "interval_minutes": -5},
            {"min_age_hours": "bad", "interval_minutes": "nan"},
            {"min_age_hours": True, "interval_minutes": False},
        ):
            with self.subTest(part="config", bad_cfg=bad_cfg):
                self.board["blockers"] = []
                self.state.pop("deadlock_recovery", None)
                self.config["ready_dispatcher"]["held_recheck"] = dict(bad_cfg)
                resolved = rt.held_recheck_settings(self.config)
                self.assertEqual((resolved["min_age_hours"], resolved["interval_minutes"]), (72.0, 120.0))
                self.dispatch(*self.held(age_hours=10))
                self.assertEqual(self.board["tasks"][0]["status"], "blocked")

    def test_scope_guards_reject_conflicts_and_changed_blockers(self):
        path=self.scope_request()
        source=copy.deepcopy(self.board)
        for case in ("collision","missing","extra","external","candidate","paused","fresh","general","dependency","escape","symlink"):
            with self.subTest(case=case):
                self.board.clear()
                self.board.update(copy.deepcopy(source))
                row=self.board["tasks"][0]
                self.state["workers"]={}
                if case=="collision":
                    self.board["tasks"].append(task("OTHER",status="blocked",write_scopes=["apps/api/**"]))
                elif case=="missing": row.pop("auto_scope_extensions")
                elif case=="extra": self.board["blockers"].append(dict(self.board["blockers"][0]))
                elif case=="external": row["external_gate"]=True
                elif case=="candidate": row["candidate_sha"]="a"*40
                elif case=="paused": self.state["workers"]={"TASK":worker("TASK","Codex","suspended_approval")}
                elif case=="fresh": row["next"]="new context"
                elif case=="general": self.board["blockers"][0]["kind"]="general"
                elif case=="dependency": row["depends_on"]=["NOT-DONE"]
                elif case=="escape":
                    row["auto_scope_extensions"]=["../private"]
                    self.board["blockers"][0]["scope_path"]="../private"
                elif case=="symlink":
                    (self.root/path).unlink()
                    (self.root/path).symlink_to(self.root/"elsewhere")
                before=copy.deepcopy(self.board)
                self.dispatch()
                self.assertEqual(self.board,before)
