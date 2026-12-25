from __future__ import annotations

import os
import time
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from unittest import mock

from control_plane.domain.failure_policy import (
    FailureKind,
    classify_failure,
    infer_pause_resume_at,
    retry_settings,
)


@contextmanager
def host_timezone(name: str) -> Iterator[None]:
    """Run the body as if the dispatching host used this local timezone."""
    try:
        with mock.patch.dict(os.environ, {"TZ": name}):
            time.tzset()
            yield
    finally:
        time.tzset()


class FailurePolicyTests(unittest.TestCase):
    def test_classifies_auth_quota_capacity_and_terminal_failures(self) -> None:
        worker = {"provider": "codex"}

        self.assertEqual(
            classify_failure({}, worker, "status: 401 unauthorized").kind,
            FailureKind.AUTH,
        )
        self.assertEqual(
            classify_failure({}, worker, "free daily quota has been reached").kind,
            FailureKind.QUOTA_TERMINAL,
        )
        capacity = classify_failure({}, worker, "status: 429 RESOURCE_EXHAUSTED")
        self.assertEqual(capacity.kind, FailureKind.CAPACITY)
        self.assertTrue(capacity.transient)
        self.assertEqual(
            classify_failure({}, worker, "unrecognized fatal exit").kind,
            FailureKind.TERMINAL,
        )

    def test_transport_outage_wrapped_in_auth_wording_is_capacity(self) -> None:
        worker = {"provider": "gemini2"}

        for reason in (
            "Eligibility check failed: failed to fetch quota summary: "
            "UNAVAILABLE (code 503)",
            "permission denied: status 502 bad gateway",
            "unauthorized: the service is currently unavailable",
            "authentication error: deadline exceeded",
        ):
            with self.subTest(reason=reason):
                decision = classify_failure({}, worker, reason)
                self.assertEqual(decision.kind, FailureKind.CAPACITY)
                self.assertTrue(decision.transient)

    def test_bare_transport_status_codes_are_capacity(self) -> None:
        worker = {"provider": "gemini2"}

        for reason in (
            "502 Bad Gateway",
            "Error 504",
            "503 Service Unavailable",
            "504 Gateway Timeout",
            "upstream connect failed: 502",
            "UNAVAILABLE (code 503)",
            "status: 502",
        ):
            with self.subTest(reason=reason):
                decision = classify_failure({}, worker, reason)
                self.assertEqual(decision.kind, FailureKind.CAPACITY)
                self.assertTrue(decision.transient)

    def test_status_code_lookalikes_do_not_fake_a_transport_outage(self) -> None:
        for reason in (
            "unauthorized: request id abc502def",
            "invalid api key (key version 1.503)",
            "authentication failed after 5031 ms",
            "forbidden: upstream localhost:5040 rejected the token",
        ):
            with self.subTest(reason=reason):
                decision = classify_failure({}, {"provider": "gemini2"}, reason)
                self.assertEqual(decision.kind, FailureKind.AUTH)
                self.assertFalse(decision.transient)

    def test_quota_exhaustion_still_wins_over_transport_outage(self) -> None:
        decision = classify_failure(
            {},
            {"provider": "gemini2"},
            "quota_exhausted: backend returned code 503",
        )

        self.assertEqual(decision.kind, FailureKind.QUOTA_TERMINAL)
        self.assertFalse(decision.transient)

    def test_real_auth_failure_without_transport_marker_stays_auth(self) -> None:
        for reason in (
            "Eligibility check failed: user is not eligible for antigravity",
            "status: 401 unauthorized",
            "refresh token was revoked",
        ):
            with self.subTest(reason=reason):
                decision = classify_failure({}, {"provider": "gemini2"}, reason)
                self.assertEqual(decision.kind, FailureKind.AUTH)
                self.assertFalse(decision.transient)

    def test_explicit_capacity_beats_auth_shaped_eligibility_wrapper(self) -> None:
        decision = classify_failure(
            {},
            {"provider": "gemini2"},
            "Eligibility check failed: RESOURCE_EXHAUSTED (status: 429)",
        )

        self.assertEqual(decision.kind, FailureKind.CAPACITY)
        self.assertTrue(decision.transient)

    def test_provider_retry_override_is_applied_before_classification(self) -> None:
        config = {
            "providers": {
                "custom": {"retry": {"transient_error_patterns": ["warmup"]}}
            }
        }

        decision = classify_failure(
            config,
            {"provider": "custom"},
            "model warmup in progress",
        )

        self.assertEqual(decision.kind, FailureKind.TRANSIENT)
        self.assertEqual(
            retry_settings(config, "custom")["transient_error_patterns"],
            ["warmup"],
        )

    def test_infers_iso_and_human_reset_hints(self) -> None:
        iso = infer_pause_resume_at("retry at 2026-07-19T04:05:06Z")
        human = infer_pause_resume_at(
            "resets at Jul 19, 2026 4:05 p.m. UTC",
            paused_at=datetime(2026, 7, 18, tzinfo=timezone.utc),
        )

        self.assertEqual(
            iso,
            datetime(2026, 7, 19, 4, 5, 6, tzinfo=timezone.utc).timestamp(),
        )
        self.assertEqual(
            human,
            datetime(2026, 7, 19, 16, 5, tzinfo=timezone.utc).timestamp(),
        )

    def test_bare_group_quota_line_is_quota_terminal_only_when_authorized(self) -> None:
        # ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV F2: the bare
        # `Model quota exhausted for <group> group` line carries no other
        # marker this module recognizes, so this classifier -- the one
        # `worker_evidence.record_worker_evidence`/`summarize_worker_failure`
        # call directly, bypassing the runtime's own gating -- must agree
        # with `classify_worker_failure`'s decision for the exact same text
        # and `authorized` value, instead of silently defaulting to True
        # regardless of what the caller actually knows about the signal's
        # provenance.
        reason = "Model quota exhausted for gemini group"
        worker = {"provider": "gemini"}

        self.assertEqual(
            classify_failure({}, worker, reason, authorized=True).kind,
            FailureKind.QUOTA_TERMINAL,
        )
        self.assertEqual(
            classify_failure({}, worker, reason, authorized=False).kind,
            FailureKind.TERMINAL,
        )
        # The implicit default stays True: most callers only ever see this
        # text after it already passed the detector's raw-line provenance
        # check, so they never pass `authorized` explicitly at all.
        self.assertEqual(classify_failure({}, worker, reason).kind, FailureKind.QUOTA_TERMINAL)

    def test_infers_compact_provider_duration_reset_hint(self) -> None:
        paused_at = datetime(2026, 7, 31, 7, 0, tzinfo=timezone.utc)

        resume_at = infer_pause_resume_at(
            "Antigravity quota exhausted. Resets in 29h35m13s",
            paused_at=paused_at,
        )

        self.assertEqual(
            resume_at,
            (paused_at + timedelta(hours=29, minutes=35, seconds=13)).timestamp(),
        )


class HostTimezoneResetHintTests(unittest.TestCase):
    """A provider CLI prints a zoneless reset time in its host's local time."""

    def assert_resumes_at(
        self,
        host: str,
        reason: str,
        expected: datetime,
        *,
        paused_at: datetime | None = None,
    ) -> None:
        with self.subTest(host=host, reason=reason), host_timezone(host):
            resume_at = infer_pause_resume_at(reason, paused_at=paused_at)
            self.assertIsNotNone(resume_at)
            self.assertEqual(
                datetime.fromtimestamp(resume_at, tz=timezone.utc).isoformat(),
                expected.isoformat(),
            )

    def test_one_codex_reset_reported_by_two_hosts_is_one_moment(self) -> None:
        # Both lines were printed for the same exhausted Codex quota pool.
        expected = datetime(2026, 12, 26, 22, 11, tzinfo=timezone.utc)
        prefix = (
            "You\u2019ve hit your usage limit. Visit "
            "https://chatgpt.com/settings/usage to purchase more credits or "
        )
        self.assert_resumes_at(
            "UTC", prefix + "try again at Dec 26th, 2026 10:11 PM.", expected
        )
        self.assert_resumes_at(
            "Asia/Taipei", prefix + "try again at Dec 27th, 2026 6:11 AM.", expected
        )

    def test_daylight_saving_host_uses_the_offset_of_the_reset_date(self) -> None:
        # New York 2026: UTC-5 until Mar 8 2 AM, UTC-4 until Nov 1 2 AM. Each
        # pause starts on the other side of the switch from its reset, so
        # applying the offset in force at pause time would be an hour off.
        for reason, paused_at, expected in (
            (
                "try again at Mar 8th, 2026 1:59 AM",
                datetime(2026, 7, 1, tzinfo=timezone.utc),
                datetime(2026, 3, 8, 6, 59, tzinfo=timezone.utc),
            ),
            (
                "try again at Mar 8th, 2026 3:00 AM",
                datetime(2026, 3, 5, tzinfo=timezone.utc),
                datetime(2026, 3, 8, 7, 0, tzinfo=timezone.utc),
            ),
            (
                "try again at Nov 1st, 2026 12:59 AM",
                datetime(2026, 12, 1, tzinfo=timezone.utc),
                datetime(2026, 11, 1, 4, 59, tzinfo=timezone.utc),
            ),
            (
                "try again at Nov 1st, 2026 2:00 AM",
                datetime(2026, 10, 29, tzinfo=timezone.utc),
                datetime(2026, 11, 1, 7, 0, tzinfo=timezone.utc),
            ),
        ):
            self.assert_resumes_at(
                "America/New_York", reason, expected, paused_at=paused_at
            )

    def test_repeated_hour_resumes_at_its_later_occurrence(self) -> None:
        # 1:30 AM happens twice on Nov 1 (05:30Z and 06:30Z) and the text does
        # not say which. Waking at the earlier one could retry an hour early.
        self.assert_resumes_at(
            "America/New_York",
            "try again at Nov 1st, 2026 1:30 AM",
            datetime(2026, 11, 1, 6, 30, tzinfo=timezone.utc),
        )

    def test_explicit_utc_or_gmt_ignores_the_host_timezone(self) -> None:
        expected = datetime(2026, 12, 26, 22, 11, tzinfo=timezone.utc)
        for host in ("UTC", "Asia/Taipei", "America/New_York"):
            for zone in ("UTC", "(UTC)", "GMT", "(GMT)"):
                self.assert_resumes_at(
                    host, f"resets at Dec 26, 2026 10:11 PM {zone}", expected
                )

    def test_yearless_reset_across_new_year_uses_the_nearest_year(self) -> None:
        for host, reason, paused_at, expected in (
            # Paused in the old year, resets in the new one.
            (
                "UTC",
                "resets Jan 2, 6:11 AM",
                datetime(2026, 12, 30, tzinfo=timezone.utc),
                datetime(2027, 1, 2, 6, 11, tzinfo=timezone.utc),
            ),
            (
                "Asia/Taipei",
                "resets Jan 1, 6:11 AM",
                datetime(2026, 12, 31, 12, 0, tzinfo=timezone.utc),
                datetime(2026, 12, 31, 22, 11, tzinfo=timezone.utc),
            ),
            # Taipei is already in 2027 here, but a UTC host is not.
            (
                "UTC",
                "resets Dec 31, 11:00 PM",
                datetime(2026, 12, 31, 20, 0, tzinfo=timezone.utc),
                datetime(2026, 12, 31, 23, 0, tzinfo=timezone.utc),
            ),
            # UTC is still in 2026 here, but a Taipei host is not.
            (
                "Asia/Taipei",
                "resets Jan 1, 7:00 AM",
                datetime(2026, 12, 31, 20, 0, tzinfo=timezone.utc),
                datetime(2026, 12, 31, 23, 0, tzinfo=timezone.utc),
            ),
            # Printed before midnight, read after it: already over, not a
            # pause that lasts until next December.
            (
                "UTC",
                "resets Dec 31, 11:59 PM",
                datetime(2027, 1, 1, 0, 0, 30, tzinfo=timezone.utc),
                datetime(2026, 12, 31, 23, 59, tzinfo=timezone.utc),
            ),
        ):
            self.assert_resumes_at(host, reason, expected, paused_at=paused_at)

    def test_unusable_date_gives_no_hint_instead_of_raising(self) -> None:
        for reason in (
            "try again at Feb 30th, 2026 1:00 AM",
            "try again at Dec 31st, 9999 11:59 PM",
        ):
            with self.subTest(reason=reason), host_timezone("UTC"):
                self.assertIsNone(infer_pause_resume_at(reason))


if __name__ == "__main__":
    unittest.main()
