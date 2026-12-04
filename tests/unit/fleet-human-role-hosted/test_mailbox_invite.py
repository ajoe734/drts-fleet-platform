"""Socket-free controls for the Fleet invitation mailbox poller's pure
parsing/derivation functions. Never opens a real IMAP connection."""
import importlib.util
import pathlib
import unittest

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
