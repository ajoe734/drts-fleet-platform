"""Read only one Fleet staff invitation mail's one-time token; never emit
mail bodies, tokens or recipient addresses to stdout logs directly (the
caller must keep them out of any console/log line, only using the printed
JSON programmatically).

Fleet staff invitations (FleetInvitationDeliveryService) go through the
same NotificationDeliveryService.sendPlatformMail transport and the same
global SMTP recipient allowlist as the existing SR-LIVE-MAIL-001 tenant
invitation harness (tests/e2e/system-remediation/sr-live-mail-001), so the
same authorized "+invite" mailbox alias and the same
drts-dev-smtp-{username,password,from-email} GCP secrets are reused here
read-only; no new mailbox or secret is provisioned by this task.

Unlike that harness, Fleet's inviteFleetStaff response never returns a
deliveryId (FleetStaffInvitationView has no such field; see
packages/contracts/src/index.ts), so the RFC Message-ID exact-match search
that harness performs is not available here. This script instead searches
Gmail's "All Mail" folder for the fixed invitation subject addressed to the
authorized recipient, with an IMAP UID strictly greater than the caller's
last-consumed UID (each persona is invited and observed one at a time, so
UID order already matches invitation order; no content-based correlation
id is required). The email body format is identical to the one
SR-LIVE-MAIL-001 parses (FleetInvitationDeliveryService.buildFleetInvitationEmailBody
mirrors AgencyInvitationDeliveryService's own wording), so the same two
line patterns are parsed here independently.

Because the mailbox is shared across runs, an earlier run can leave an
unconsumed invitation mail behind (e.g. it was aborted before the
invitation it issued was ever polled). The caller resolves a "baseline"
UID (the mailbox's current highest UID) once, before this run issues its
own first invitation, so that min_uid already excludes any such leftover
mail; observe() also walks ascending matching UIDs and skips (rather than
fails on) any candidate whose parsed expiry does not match the caller's
own just-issued invitation, as a second line of defense.
"""
import email
import email.policy
import email.utils
import imaplib
import json
import os
import re
import ssl
import subprocess
import sys
import time
from contextlib import contextmanager

PROJECT = "drts-dev-devcc-20260825"
FAILURE_STAGES = frozenset((
    "mailbox_preflight_failed", "mailbox_credentials_failed", "imap_connection_failed",
    "imap_login_failed", "imap_list_failed", "imap_all_folder_not_found",
    "imap_all_folder_ambiguous", "imap_select_failed", "imap_search_failed",
    "imap_fetch_failed", "message_not_found_before_deadline", "content_mismatch",
))

SUBJECT = "DRTS Fleet partner portal invitation"


class MailboxObservationError(ValueError):
    def __init__(self, stage):
        self.stage = stage if stage in FAILURE_STAGES else "mailbox_observation_failed"
        super().__init__(self.stage)


@contextmanager
def observation_stage(stage):
    try:
        yield
    except MailboxObservationError:
        raise
    except Exception:
        raise MailboxObservationError(stage) from None


def require(condition, message):
    if not condition:
        raise ValueError(message)


def message_body(raw):
    message = email.message_from_bytes(raw, policy=email.policy.default)
    parts = [part for part in message.walk() if part.get_content_type() == "text/plain" and part.get_content_disposition() != "attachment"]
    return "\n".join(part.get_content() for part in parts)


def invitation_from_body(body):
    # SMTP MIME preserves RFC 5322 CRLF after transfer decoding.
    body = body.replace("\r\n", "\n")
    codes = re.findall(r"^Invitation code: (\S+)$", body, re.MULTILINE)
    links = re.findall(r"^Accept your invitation: (\S+)$", body, re.MULTILINE)
    for link in links:
        match = re.search(r"[?&]token=([^&\s]+)", link)
        if match:
            codes.append(match.group(1))
    expires = re.findall(r"^This invitation expires at (\S+)\.$", body, re.MULTILINE)
    require(len(codes) == 1 and re.fullmatch(r"[A-Za-z0-9_%.-]{10,300}", codes[0]), "Missing unique invitation code")
    require(len(expires) == 1, "Missing unique invitation expiry")
    return codes[0], expires[0]


def discover_all_mailbox(client):
    """Read RFC 6154 attributes from LIST; Gmail labels localized names."""
    with observation_stage("imap_list_failed"):
        status, rows = client.list('""', '*')
        require(status == "OK" and isinstance(rows, list), "Invalid LIST response")
        candidates = set()
        quoted = rb'"(?:[^"\\\x00\r\n]|\\["\\])*"'
        prefix = rb'\(([^)\r\n]*)\) (?:NIL|' + quoted + rb') (.+)'
        for row in rows:
            if row is None or row == b'':
                continue
            literal = isinstance(row, tuple) and len(row) == 2
            header = row[0] if literal else row
            require(isinstance(header, bytes), "Invalid LIST row")
            match = re.fullmatch(prefix, header)
            require(match is not None, "Invalid LIST syntax")
            flags, wire_name = match.groups()
            flags = {flag.lower() for flag in flags.split()}
            if b'\\all' not in flags or b'\\noselect' in flags:
                continue
            if literal:
                length = re.fullmatch(rb'\{([0-9]+)\}', wire_name)
                require(length and isinstance(row[1], bytes) and len(row[1]) == int(length[1]), "Invalid LIST literal")
                name = row[1]
            elif re.fullmatch(quoted, wire_name):
                name = re.sub(rb'\\(["\\])', rb'\1', wire_name[1:-1])
            else:
                require(re.fullmatch(rb'[^\x00-\x20\x7f(){%*"\\]+', wire_name), "Invalid LIST astring")
                name = wire_name
            require(name and not re.search(rb'[\x00\r\n]', name), "Invalid mailbox name")
            candidates.add(name)
    if not candidates:
        raise MailboxObservationError("imap_all_folder_not_found")
    if len(candidates) != 1:
        raise MailboxObservationError("imap_all_folder_ambiguous")
    return candidates.pop()


def quote_search_string(value):
    """imaplib does not quote SEARCH string arguments itself (it only joins
    them with spaces), so an unquoted value containing spaces - like the
    fixed multi-word SUBJECT below - is parsed by the server as several
    unrelated SEARCH keys and rejected as imap_search_failed. A CR, LF or
    NUL byte cannot appear inside an IMAP quoted string at all."""
    require(not re.search(r"[\r\n\x00]", value), "Invalid IMAP search argument")
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def select_all_mailbox_readonly(client):
    mailbox = discover_all_mailbox(client)
    with observation_stage("imap_select_failed"):
        quoted_mailbox = b'"' + mailbox.replace(b'\\', b'\\\\').replace(b'"', b'\\"') + b'"'
        status, _ = client.select(quoted_mailbox, readonly=True)
        require(status == "OK", "Cannot open authorized All Mail folder read-only")


def discover_baseline_uid(client):
    """The highest UID already in the shared mailbox before this run issues
    its own first invitation, so observe() below never considers mail left
    over from an earlier run (e.g. an earlier aborted run's own unconsumed
    invitation) a candidate at all."""
    select_all_mailbox_readonly(client)
    with observation_stage("imap_search_failed"):
        status, result = client.uid("search", None, "ALL")
        require(status == "OK", "IMAP lookup failed")
        uids = [
            int(value) for value in (result[0].split() if result and result[0] else [])
            if value.isdigit()
        ]
    return max(uids) if uids else 0


def observe(client, recipient, min_uid, timeout, expected_expires_at=None):
    select_all_mailbox_readonly(client)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with observation_stage("imap_search_failed"):
            status, result = client.uid(
                "search", None, "HEADER", "TO", quote_search_string(recipient),
                "SUBJECT", quote_search_string(SUBJECT),
            )
            require(status == "OK", "IMAP lookup failed")
            uids = sorted(
                int(value) for value in (result[0].split() if result and result[0] else [])
                if value.isdigit() and int(value) > min_uid
            )
        for uid in uids:
            with observation_stage("imap_fetch_failed"):
                status, data = client.uid("fetch", str(uid).encode(), "(BODY.PEEK[])")
                require(status == "OK", "IMAP read failed")
                payloads = [item[1] for item in data if isinstance(item, tuple) and isinstance(item[1], bytes)]
                require(len(payloads) == 1, "Missing MIME payload")
            with observation_stage("content_mismatch"):
                message = email.message_from_bytes(payloads[0], policy=email.policy.default)
                recipients = [address.lower() for _, address in email.utils.getaddresses(message.get_all("To", []))]
                require(recipients == [recipient.lower()], "Wrong authorized recipient")
                require(str(message.get("Subject", "")) == SUBJECT, "Wrong subject")
                token, expires_at = invitation_from_body(message_body(payloads[0]))
            if expected_expires_at is not None and expires_at != expected_expires_at:
                # A stale invitation mail left behind by an earlier run:
                # keep walking ascending UIDs instead of failing closed.
                continue
            return {"uid": uid, "token": token, "expires_at": expires_at}
        time.sleep(min(2, max(0, deadline - time.monotonic())))
    raise MailboxObservationError("message_not_found_before_deadline")


def secret(name):
    result = subprocess.run(
        ["gcloud", "secrets", "versions", "access", "latest", "--secret=" + name, "--project=" + PROJECT],
        capture_output=True, text=True, timeout=20, check=True,
    ).stdout.strip()
    require(result and "\n" not in result and "\r" not in result, "Invalid mailbox secret")
    return result


def derive_invite_recipient(username):
    """Same '+invite' alias convention SR-LIVE-MAIL-001 already uses."""
    parts = username.split("@")
    require(len(parts) == 2, "Invalid dedicated mailbox")
    local, domain = parts
    return local + "+invite@" + domain


def main():
    with observation_stage("mailbox_preflight_failed"):
        require(os.environ.get("GITHUB_ACTIONS") == "true", "Hosted runner required")
        request = json.load(sys.stdin)
        require(os.environ.get("DEV_GCP_PROJECT_ID") == PROJECT, "Unauthorized project")
        mode = request.get("mode", "observe")
        require(mode in ("observe", "resolve_recipient", "baseline"), "Invalid mode")
    if mode == "resolve_recipient":
        with observation_stage("mailbox_credentials_failed"):
            username = secret("drts-dev-smtp-username")
            recipient = derive_invite_recipient(username)
        print(json.dumps({"recipient": recipient}))
        return
    if mode == "observe":
        with observation_stage("mailbox_preflight_failed"):
            min_uid = int(request.get("min_uid", 0))
            timeout = int(request.get("timeout_seconds", 90))
            expected_expires_at = request.get("expected_expires_at")
            require(0 <= min_uid and 10 <= timeout <= 600, "Invalid poll parameters")
            require(
                expected_expires_at is None or (isinstance(expected_expires_at, str) and expected_expires_at),
                "Invalid expected expiry",
            )
    with observation_stage("mailbox_credentials_failed"):
        username = secret("drts-dev-smtp-username")
        recipient = derive_invite_recipient(username)
        password = secret("drts-dev-smtp-password")
    with observation_stage("imap_connection_failed"):
        client = imaplib.IMAP4_SSL("imap.gmail.com", 993, ssl_context=ssl.create_default_context(), timeout=20)
    try:
        with observation_stage("imap_login_failed"):
            status, _ = client.login(username, password)
            require(status == "OK", "IMAP login rejected")
        if mode == "baseline":
            evidence = {"baseline_uid": discover_baseline_uid(client)}
        else:
            evidence = observe(client, recipient, min_uid, timeout, expected_expires_at)
    finally:
        try:
            client.logout()
        except Exception:
            pass
    print(json.dumps(evidence))


def run_cli():
    try:
        main()
        return 0
    except Exception as error:
        stage = error.stage if isinstance(error, MailboxObservationError) else "mailbox_observation_failed"
        if stage not in FAILURE_STAGES:
            stage = "mailbox_observation_failed"
        print(json.dumps({"error": {"stage": stage}}))
        print("Mailbox observation failed; stage=" + stage + "; no content or credentials retained.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run_cli())
