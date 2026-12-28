"""Every recovery route must read a pruned dependency the same way.

``prune_state_for_size`` moves old done cards out of ``tasks`` and keeps only
their IDs in ``archived_task_ids``. A dependency is finished when its card is
done on the board, or when it left the board and its ID is in that record. An
ID in neither place is unknown, and unknown work is never finished.
"""
import unittest

import test_ci_retry_dispatch
import test_dispatch_balance
from control_plane.domain.unblock_resolution import dependencies_recorded_done

task, merged = test_dispatch_balance.task, test_dispatch_balance.merged

# name, archived_task_ids, status of D on the board (None: not on the board), finished
CASES = (
    ("done_on_board", [], "done", True),
    ("archived", ["D"], None, True),
    ("archived_mapping", {"D": True}, None, True),
    ("unknown", [], None, False),
    ("no_archive_record", None, None, False),
    ("another_card_archived", ["D-2", "OTHER"], None, False),
    ("mapping_says_not_archived", {"D": False}, None, False),
    ("record_is_not_a_collection", "D", None, False),
    ("unfinished_on_board", [], "in_progress", False),
    ("reopened_after_archive", ["D"], "in_progress", False),
    ("superseded_after_archive", ["D"], "superseded", False),
)


class ArchivedDependencies(unittest.TestCase):
    def each_case(self, check):
        for name, archived, status, finished in CASES:
            with self.subTest(case=name):
                check(archived, [] if status is None else [task("D", status=status)], finished)

    def each_dispatch(self, check):
        """The Supervisor dispatch and the locked board commands on one detached board."""
        def run(archived, rows, finished):
            fixture = test_dispatch_balance.BalanceTests()
            try:
                fixture.setUp()
                fixture.board["archived_task_ids"] = archived
                check(fixture, rows, finished)
            finally:
                fixture.doCleanups()

        self.each_case(run)

    def test_shared_rule(self):
        def check(archived, rows, finished):
            board = {"tasks": rows, "archived_task_ids": archived}
            self.assertIs(dependencies_recorded_done(board, task(depends_on=["D"])), finished)
            # One finished dependency never covers another one.
            self.assertFalse(dependencies_recorded_done(board, task(depends_on=["D", "MISSING"])))
            self.assertTrue(dependencies_recorded_done(board, task(depends_on=[])))
            self.assertTrue(dependencies_recorded_done(board, task(depends_on=None)))

        self.each_case(check)

    def test_ci_retry(self):
        def check(archived, rows, finished):
            fixture = test_ci_retry_dispatch.RetryDispatchTest()
            fixture.setUp()
            fixture.task.update(reviewed_sha=test_ci_retry_dispatch.SHA, depends_on=["D"])
            fixture.board.update(tasks=[fixture.task, *rows], archived_task_ids=archived)
            write = fixture.reconcile()
            self.assertEqual(write.call_count, int(finished))
            if finished:
                fixture.apply(write)
            self.assertEqual(fixture.task["status"], "integrating" if finished else "in_progress")

        self.each_case(check)

    def test_approved_scope(self):
        def check(fixture, rows, finished):
            path = fixture.scope_request()
            card = fixture.board["tasks"][0]
            card["depends_on"] = ["D"]
            fixture.dispatch(card, *rows)
            card = fixture.board["tasks"][0]
            self.assertEqual(card["status"], "in_progress" if finished else "blocked")
            self.assertEqual(path in card["write_scopes"], finished)
            self.assertEqual(fixture.board["blockers"][0]["status"], "resolved" if finished else "open")

        self.each_dispatch(check)

    def test_acceptance_transfer(self):
        def check(fixture, rows, finished):
            before = merged(depends_on=["D"])
            events = fixture.dispatch(dict(before), *rows)
            card = fixture.board["tasks"][0]
            if finished:
                self.assertEqual((events, card["owner"]), ([("TASK", "Gemini")], "Gemini"))
                for key in before.keys() - {"owner", "previous_owners", "last_update"}:
                    self.assertEqual(card[key], before[key])
            else:
                self.assertEqual(card, before)

        self.each_dispatch(check)

    def test_held_recheck(self):
        def check(fixture, rows, finished):
            fixture.dispatch(*fixture.held(depends_on=["D"]), *rows)
            self.assertEqual(fixture.board["tasks"][0]["status"], "in_progress" if finished else "blocked")

        self.each_dispatch(check)


if __name__ == "__main__":
    unittest.main()
