"""Socket-free controls for the Fleet invitation mailbox poller's pure
parsing/derivation functions. Never opens a real IMAP connection."""
import importlib.util
import pathlib
import unittest
from email.message import EmailMessage
from unittest.mock import Mock, patch

SOURCE = pathlib.Path(__file__).resolve().parents[2] / "e2e" / "fleet-human-role-hosted" / "mailbox-invite.py"
SPEC = importlib.util.spec_from_file_location("fleet_mailbox_invite", SOURCE)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("actual mailbox poller source required")
mailbox_invite = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mailbox_invite)


def body_with_link(token="abc123XYZ_-token", expires="2027-01-01T00:00:00.000Z"):
    return (
        "Hello,\n\n"
        "You have been invited to the DRTS Fleet partner portal.\n"
        f"Accept your invitation: https://fleet.example.invalid/invite?token={token}\n"
        f"This invitation expires at {expires}.\n"
    )


def body_with_code(token="abc123XYZ_-token", expires="2027-01-01T00:00:00.000Z"):
    return (
        "Hello,\n\n"
        "You have been invited to the DRTS Fleet partner portal.\n"
        f"Invitation code: {token}\n"
        f"This invitation expires at {expires}.\n"
    )


class InvitationFromBodyTest(unittest.TestCase):
    def test_parses_the_real_link_shaped_body(self):
        token, expires = mailbox_invite.invitation_from_body(body_with_link())
        self.assertEqual(token, "abc123XYZ_-token")
        self.assertEqual(expires, "2027-01-01T00:00:00.000Z")

    def test_parses_the_real_code_shaped_body_when_no_accept_url_base_is_configured(self):
        token, expires = mailbox_invite.invitation_from_body(body_with_code())
        self.assertEqual(token, "abc123XYZ_-token")

    def test_normalizes_crlf_line_endings_from_real_smtp_transport(self):
        token, _ = mailbox_invite.invitation_from_body(body_with_link().replace("\n", "\r\n"))
        self.assertEqual(token, "abc123XYZ_-token")

    def test_rejects_a_body_missing_the_expiry_line(self):
        body = "Accept your invitation: https://x.invalid/invite?token=abc123XYZ_-token\n"
        with self.assertRaisesRegex(ValueError, "expiry"):
            mailbox_invite.invitation_from_body(body)

    def test_rejects_a_body_with_two_conflicting_tokens(self):
        body = body_with_link() + "Invitation code: another-different-token-value\n"
        with self.assertRaisesRegex(ValueError, "unique invitation code"):
            mailbox_invite.invitation_from_body(body)

    def test_rejects_a_token_shaped_like_an_url_fragment_not_a_real_code(self):
        body = body_with_link(token="a")
        with self.assertRaisesRegex(ValueError, "unique invitation code"):
            mailbox_invite.invitation_from_body(body)


class QuoteSearchStringTest(unittest.TestCase):
    def test_wraps_a_plain_value_in_double_quotes(self):
        self.assertEqual(mailbox_invite.quote_search_string("unit+invite@example.invalid"), '"unit+invite@example.invalid"')

    def test_escapes_embedded_backslashes_and_double_quotes(self):
        self.assertEqual(mailbox_invite.quote_search_string('a\\b"c'), '"a\\\\b\\"c"')

    def test_preserves_a_multi_word_subject_as_a_single_quoted_argument(self):
        self.assertEqual(
            mailbox_invite.quote_search_string("DRTS Fleet partner portal invitation"),
            '"DRTS Fleet partner portal invitation"',
        )

    def test_rejects_cr_lf_and_nul_which_cannot_appear_in_an_imap_quoted_string(self):
        for value in ("evil\r\nINJECTED", "evil\nINJECTED", "evil\rINJECTED", "evil\x00INJECTED"):
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "Invalid IMAP search argument"):
                    mailbox_invite.quote_search_string(value)


def mime(recipient="unit+invite@example.invalid", subject=None, token="abc123XYZ_-token", expires="2027-01-01T00:00:00.000Z"):
    message = EmailMessage()
    message["From"] = "sender@example.invalid"
    message["To"] = recipient
    message["Subject"] = subject or mailbox_invite.SUBJECT
    message.set_content(
        "Hello,\n\n"
        "You have been invited to the DRTS Fleet partner portal.\n"
        f"Invitation code: {token}\n"
        f"This invitation expires at {expires}.\n"
    )
    return message.as_bytes()


class ObserveSearchQuotingTest(unittest.TestCase):
    def test_search_command_quotes_the_recipient_and_the_multi_word_subject(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = [("OK", [b"45"]), ("OK", [(b"data", mime())])]
        result = mailbox_invite.observe(client, "unit+invite@example.invalid", 0, 10)
        self.assertEqual(result["uid"], 45)
        self.assertEqual(
            client.uid.call_args_list[0].args,
            (
                "search", None, "HEADER", "TO", '"unit+invite@example.invalid"',
                "SUBJECT", '"' + mailbox_invite.SUBJECT + '"',
            ),
        )

    def test_search_fails_closed_when_the_server_rejects_the_command(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.return_value = ("NO", [b"[BAD] could not parse command"])
        with self.assertRaisesRegex(ValueError, "^imap_search_failed$"):
            mailbox_invite.observe(client, "unit+invite@example.invalid", 0, 10)

    def test_min_uid_excludes_already_consumed_messages_from_an_earlier_persona(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = [("OK", [b"10 20 30"]), ("OK", [(b"data", mime())])]
        result = mailbox_invite.observe(client, "unit+invite@example.invalid", 20, 10)
        self.assertEqual(result["uid"], 30)
        self.assertEqual(client.uid.call_args_list[1].args, ("fetch", b"30", "(BODY.PEEK[])"))

    def test_fetched_message_with_the_wrong_recipient_is_a_content_mismatch(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = [("OK", [b"45"]), ("OK", [(b"data", mime(recipient="other+invite@example.invalid"))])]
        with self.assertRaisesRegex(ValueError, "^content_mismatch$"):
            mailbox_invite.observe(client, "unit+invite@example.invalid", 0, 10)

    def test_fetched_message_with_the_wrong_subject_is_a_content_mismatch(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = [("OK", [b"45"]), ("OK", [(b"data", mime(subject="Not the invitation subject"))])]
        with self.assertRaisesRegex(ValueError, "^content_mismatch$"):
            mailbox_invite.observe(client, "unit+invite@example.invalid", 0, 10)

    def test_no_match_before_the_deadline_fails_closed_without_hanging(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.return_value = ("OK", [b""])
        clock = {"t": 0.0}

        def fake_monotonic():
            clock["t"] += 5
            return clock["t"]

        with patch.object(mailbox_invite.time, "monotonic", side_effect=fake_monotonic), \
             patch.object(mailbox_invite.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "^message_not_found_before_deadline$"):
                mailbox_invite.observe(client, "unit+invite@example.invalid", 0, 10)

    def test_a_stale_invitation_with_a_different_expiry_is_skipped_for_the_matching_one(self):
        """Regression for the shared mailbox returning the oldest unconsumed
        invitation left by an earlier run: without expiry filtering this
        would incorrectly return the first (stale) UID."""
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = [
            ("OK", [b"10 20"]),
            ("OK", [(b"data", mime(expires="2026-01-01T00:00:00.000Z"))]),
            ("OK", [(b"data", mime(expires="2027-01-01T00:00:00.000Z"))]),
        ]
        result = mailbox_invite.observe(
            client, "unit+invite@example.invalid", 0, 10,
            expected_expires_at="2027-01-01T00:00:00.000Z",
        )
        self.assertEqual(result["uid"], 20)
        self.assertEqual(
            [call.args[1] for call in client.uid.call_args_list[1:]],
            [b"10", b"20"],
        )

    def test_a_mailbox_holding_only_stale_mails_times_out_instead_of_accepting_one(self):
        import itertools

        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.side_effect = itertools.cycle(
            [("OK", [b"10"]), ("OK", [(b"data", mime(expires="2026-01-01T00:00:00.000Z"))])]
        )
        clock = {"t": 0.0}

        def fake_monotonic():
            clock["t"] += 5
            return clock["t"]

        with patch.object(mailbox_invite.time, "monotonic", side_effect=fake_monotonic), \
             patch.object(mailbox_invite.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "^message_not_found_before_deadline$"):
                mailbox_invite.observe(
                    client, "unit+invite@example.invalid", 0, 10,
                    expected_expires_at="2027-01-01T00:00:00.000Z",
                )


class DiscoverBaselineUidTest(unittest.TestCase):
    def test_returns_the_highest_uid_currently_in_the_mailbox(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.return_value = ("OK", [b"5 12 7"])
        self.assertEqual(mailbox_invite.discover_baseline_uid(client), 12)
        self.assertEqual(client.uid.call_args.args, ("search", None, "ALL"))

    def test_returns_zero_for_an_empty_mailbox(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.return_value = ("OK", [b""])
        self.assertEqual(mailbox_invite.discover_baseline_uid(client), 0)

    def test_fails_closed_when_the_server_rejects_the_command(self):
        client = Mock()
        client.list.return_value = ("OK", [b'(\\All) "/" "[Gmail]/All Mail"'])
        client.select.return_value = ("OK", [])
        client.uid.return_value = ("NO", [b"[BAD] could not parse command"])
        with self.assertRaisesRegex(ValueError, "^imap_search_failed$"):
            mailbox_invite.discover_baseline_uid(client)


class DeriveInviteRecipientTest(unittest.TestCase):
    def test_derives_the_same_plus_invite_alias_convention_as_sr_live_mail_001(self):
        self.assertEqual(
            mailbox_invite.derive_invite_recipient("someone@example.invalid"),
            "someone+invite@example.invalid",
        )

    def test_rejects_a_mailbox_without_exactly_one_at_sign(self):
        for value in ("not-an-email", "a@b@example.invalid"):
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "dedicated mailbox"):
                    mailbox_invite.derive_invite_recipient(value)


if __name__ == "__main__":
    unittest.main()
