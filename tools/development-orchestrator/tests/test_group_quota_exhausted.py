"""ORCH-GEMINI-QUOTA-MESSAGE-CLASSIFY-20261222.

Real terminal evidence .orchestrator/logs/20261222T041615108728Z-gemini-gemini-
e38ee0.log held only the bare line "Model quota exhausted for gemini group",
with no "Error:" prefix and no JSON envelope. Neither worker_failure_detector
nor failure_policy recognized it, so the gemini lane was redispatched the
same task (VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222) immediately -- 43
failures in about one minute around 2026-12-22T04:16Z -- instead of pausing,
and availability-first was free to hand the task straight back to the still-
exhausted lane.

These tests reproduce the gap end-to-end (detector -> domain classifier ->
runtime pause/dispatch-eligibility) and guard the precision requirement: a
match must not fire on generic program output that merely contains the word
"quota", on another adapter's own output, on a citation/excerpt quoting the
sentence, or outside the Gemini-family adapters that are known to emit this
exact bare spelling (adapters/gemini.py:274 -- the real incident -- and
adapters/antigravity.py:261, which shares the same Google quota backend).
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOL_ROOT = Path(__file__).resolve().parents[1]
if str(TOOL_ROOT) not in sys.path:
    sys.path.insert(0, str(TOOL_ROOT))

from control_plane.domain.failure_policy import (  # noqa: E402
    FailureKind,
    classify_failure,
    group_quota_exhausted_model_group,
)
from control_plane.infra.worker_failure_detector import (  # noqa: E402
    detect_failure_signal_in_lines,
    detect_worker_failure_signal,
)
from control_plane.runtime import supervisor_runtime as supervisor  # noqa: E402

REAL_BARE_GROUP_QUOTA_LINE = "Model quota exhausted for gemini group"


class GroupQuotaExhaustedPatternTests(unittest.TestCase):
    """`group_quota_exhausted_model_group` itself: the shared, precise pattern."""

    def test_matches_the_real_bare_line_and_extracts_the_group(self) -> None:
        self.assertEqual(
            group_quota_exhausted_model_group(REAL_BARE_GROUP_QUOTA_LINE),
            "gemini",
        )

    def test_matches_case_insensitively_and_with_trailing_period(self) -> None:
        self.assertEqual(
            group_quota_exhausted_model_group("model QUOTA EXHAUSTED for Gemini2 Group."),
            "gemini2",
        )

    def test_does_not_match_generic_quota_mentions(self) -> None:
        for reason in (
            "Remaining quota for this request: 42",
            "INFO: quota check passed, proceeding",
            "quota exceeded for user 42 in group billing",
            "Model quota exhausted for gemini group but retrying anyway",
            "See the quota exhausted for gemini group error in the logs above",
            "",
            None,
        ):
            with self.subTest(reason=reason):
                self.assertIsNone(group_quota_exhausted_model_group(reason))


class GroupQuotaExhaustedClassificationTests(unittest.TestCase):
    """failure_policy.classify_failure: the shared domain classifier."""

    def test_bare_line_classifies_quota_terminal(self) -> None:
        decision = classify_failure({}, {"provider": "gemini"}, REAL_BARE_GROUP_QUOTA_LINE)
        self.assertEqual(decision.kind, FailureKind.QUOTA_TERMINAL)
        self.assertFalse(decision.transient)
        self.assertEqual(decision.label, "quota/terminal")

    def test_generic_quota_mention_is_not_misclassified(self) -> None:
        # The acceptance's precision requirement: ordinary program output
        # that merely contains the word "quota" must not be misjudged as
        # exhaustion.
        decision = classify_failure(
            {}, {"provider": "gemini"}, "INFO: current quota usage is 12%"
        )
        self.assertEqual(decision.kind, FailureKind.TERMINAL)

    def test_existing_codex_claude_pi_quota_401_and_rate_limit_classifications_unchanged(
        self,
    ) -> None:
        worker = {"provider": "codex"}
        cases = {
            "status: 401 unauthorized": FailureKind.AUTH,
            "free daily quota has been reached": FailureKind.QUOTA_TERMINAL,
            "status: 429 RESOURCE_EXHAUSTED": FailureKind.CAPACITY,
            "hit your usage limit": FailureKind.QUOTA_TERMINAL,
            "usage limit has been reached": FailureKind.QUOTA_TERMINAL,
            "exceeded your monthly quota": FailureKind.QUOTA_TERMINAL,
            "rate limit exceeded, please retry": FailureKind.CAPACITY,
            "unrecognized fatal exit": FailureKind.TERMINAL,
        }
        for reason, expected_kind in cases.items():
            with self.subTest(reason=reason):
                self.assertEqual(classify_failure({}, worker, reason).kind, expected_kind)


class GroupQuotaExhaustedDetectorTests(unittest.TestCase):
    """worker_failure_detector: provenance-gated raw-line detection."""

    def test_bare_line_under_gemini_mode_reproduces_real_incident_detection(self) -> None:
        # adapters/gemini.py:274 stamps mode="gemini" for both the gemini and
        # gemini2 lanes (adapter key "gemini" in config.json); this is the
        # exact mode the real failing worker ran under.
        signal = detect_failure_signal_in_lines([REAL_BARE_GROUP_QUOTA_LINE], mode="gemini")
        self.assertIsNotNone(signal)
        self.assertEqual(signal.reason, REAL_BARE_GROUP_QUOTA_LINE)
        self.assertEqual(signal.source, "group_quota_exhausted")
        self.assertTrue(signal.provider_pause_authorized)

    def test_bare_line_under_antigravity_mode_is_also_authorized(self) -> None:
        # adapters/antigravity.py:261 shares the same Google quota backend
        # and phrasing, so the same bare spelling is authoritative there too.
        signal = detect_failure_signal_in_lines([REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertTrue(signal.provider_pause_authorized)

    def test_bare_line_requires_a_gemini_family_mode(self) -> None:
        for mode in (None, "codex", "copilot_local", "claude_cli", "pi", "file_inbox"):
            with self.subTest(mode=mode):
                self.assertIsNone(
                    detect_failure_signal_in_lines([REAL_BARE_GROUP_QUOTA_LINE], mode=mode)
                )

    def test_bare_line_requires_being_the_sole_log_content(self) -> None:
        # A reviewer- or agent-authored excerpt that quotes another worker's
        # bare terminal output verbatim (pasted into a task brief, review
        # comment, or an unrelated worker's own transcript) must not read as
        # this reader's own authoritative quota failure, even under a
        # Gemini-family mode and even though the quoted line fullmatches.
        quoted_excerpt = [
            "Previous worker log:",
            "~~~text",
            REAL_BARE_GROUP_QUOTA_LINE,
            "~~~",
            "End of excerpt.",
        ]
        for mode in ("gemini", "antigravity", "codex", None):
            with self.subTest(mode=mode):
                self.assertIsNone(detect_failure_signal_in_lines(quoted_excerpt, mode=mode))

    def test_generic_quota_wording_under_gemini_mode_does_not_misfire(self) -> None:
        for line in (
            "Remaining quota for this request: 42",
            "INFO: quota check passed, proceeding",
            "quota exceeded for user 42 in group billing",
        ):
            with self.subTest(line=line):
                self.assertIsNone(detect_failure_signal_in_lines([line], mode="gemini"))

    def test_bare_line_live_negative_via_log_file_for_quoted_excerpt(self) -> None:
        # The exact reproduction shape, but for a quoted excerpt (not a
        # genuine standalone exit): must never surface a signal for a live
        # scan to act on.
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "worker.log"
            log_path.write_text(
                "\n".join(
                    [
                        "Previous worker log:",
                        "~~~text",
                        REAL_BARE_GROUP_QUOTA_LINE,
                        "~~~",
                        "End of excerpt.",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            worker = {"log_path": str(log_path), "mode": "gemini"}
            self.assertIsNone(detect_worker_failure_signal(worker))

    def test_resolve_terminal_worker_reason_recovers_real_bare_group_quota_log(self) -> None:
        # Reproduces the exact gap: before this fix, detect_worker_failure
        # found nothing for this log, so the generic premature-exit reason
        # stuck and the real native receipt was lost.
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "worker.log"
            log_path.write_text(REAL_BARE_GROUP_QUOTA_LINE + "\n", encoding="utf-8")
            worker = {"log_path": str(log_path), "mode": "gemini"}
            resolved = supervisor.resolve_terminal_worker_reason(
                worker, supervisor.PREMATURE_EXIT_REASON
            )
        self.assertEqual(resolved, REAL_BARE_GROUP_QUOTA_LINE)


class GroupQuotaExhaustedRuntimeIntegrationTests(unittest.TestCase):
    """End-to-end through handle_worker_failure_signal: pause + no immediate
    same-lane redispatch, and availability-first must not hand the task back
    to the now-paused lane."""

    def test_authorized_bare_group_quota_signal_pauses_lane_and_blocks_availability_first(
        self,
    ) -> None:
        config = {"agents": {"gemini": {"provider": "gemini", "adapter": "gemini"}}}
        report = {"providers": {"gemini": {"auth_ready": True}}}
        worker = {
            "provider": "gemini",
            "agent_id": "gemini",
            "pid": 12345,
            "mode": "gemini",
        }
        signal = detect_failure_signal_in_lines([REAL_BARE_GROUP_QUOTA_LINE], mode="gemini")
        self.assertIsNotNone(signal)

        self.assertEqual(
            supervisor.classify_worker_failure(config, worker, signal.reason)["kind"],
            "quota_terminal",
        )

        state: dict = {}
        with (
            mock.patch.object(supervisor, "console_log"),
            mock.patch.object(supervisor, "terminate_worker_pid"),
            mock.patch.object(
                supervisor, "maybe_reassign_task_after_worker_failure", return_value=None
            ),
            mock.patch.object(supervisor, "finalize_terminal_worker_outcome"),
        ):
            handled, changed = supervisor.handle_worker_failure_signal(
                config, state, report, worker, signal, current_mode="execution", live=False
            )

        self.assertEqual((handled, changed), (True, True))

        pauses = state.get("provider_pauses", {})
        self.assertIn("gemini", pauses)
        self.assertEqual(pauses["gemini"]["kind"], "quota")

        # This is the acceptance's availability-first requirement: a lane
        # with an active quota pause must not read as dispatch-eligible.
        self.assertTrue(
            supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report=report)
        )


class GroupQuotaExhaustedResultEventUnauthorizedTests(unittest.TestCase):
    """The same literal sentence, when it is only the *value* of an
    antigravity-style stream result's `response` field (not a genuine
    standalone process exit), must stay unauthorized: worker_failure_detector
    does not gate `_detect_antigravity_result_signal` by mode, so this proves
    the new bare-line branch does not widen that path's authorization."""

    def test_quoted_response_field_value_is_not_authorized(self) -> None:
        event = json.dumps(
            {"event": "result", "result": {"status": "ERROR", "response": REAL_BARE_GROUP_QUOTA_LINE}}
        )
        signal = detect_failure_signal_in_lines([event], mode="gemini")
        self.assertIsNotNone(signal)
        self.assertEqual(signal.reason, REAL_BARE_GROUP_QUOTA_LINE)
        self.assertFalse(signal.provider_pause_authorized)


if __name__ == "__main__":
    unittest.main()
