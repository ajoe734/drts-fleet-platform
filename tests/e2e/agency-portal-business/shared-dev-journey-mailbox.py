"""Read-only mailbox helper for the shared-dev password journey.

shared-dev-password-journey-live.ts starts this program once per request: one
JSON object on stdin, one JSON object on stdout. stdout carries addresses and
one-time links, so the caller must never print it. A failure prints a fixed
stage name and nothing from the mailbox, gcloud or the IMAP server.

The matching rules come from fleet-human-role-hosted/mailbox-invite.py (exact
recipient, UID above the caller's baseline, read-only folder). That file is
fixed to the Fleet invitation subject and stays unchanged; this one accepts
the four subjects the journey causes and only `+pwd-...` aliases of the
authorized test mailbox. `+invite` and `+approve` belong to other workflows.

Modes:
- resolve:  turn alias tags into addresses, and check that the serving API
            revision's SMTP allowlist contains each address exactly.
- baseline: highest UID now in the mailbox.
- observe:  wait for one new mail with the given recipient and subject.
"""
import datetime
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
REGION = "us-central1"
ALLOWLIST_SECRET = "drts-dev-smtp-recipient-allowlist"

# Subject -> the kind of mail, which decides the lines that are returned.
SUBJECTS = {
    "You're invited to join your DRTS tenant workspace": "invitation",
    "DRTS regulatory portal invitation": "invitation",
    "DRTS Fleet partner portal invitation": "invitation",
    "Reset your DRTS password": "password_reset",
}
ALIAS_TAG = re.compile(r"pwd-[a-z0-9]+(?:-[a-z0-9]+)*")
MAX_ALIAS_LENGTH = 40

FAILURE_STAGES = frozenset((
    "mailbox_preflight_failed", "mailbox_credentials_failed",
    "allowlist_unreadable", "allowlist_newer_than_revision",
    "recipients_not_allowlisted", "imap_connection_failed",
    "imap_login_failed", "imap_list_failed", "imap_all_folder_not_found",
    "imap_all_folder_ambiguous", "imap_select_failed", "imap_search_failed",
    "imap_fetch_failed", "content_mismatch",
    "message_not_found_before_deadline",
))


class MailboxObservationError(ValueError):
    def __init__(self, stage, missing_aliases=()):
        self.stage = stage if stage in FAILURE_STAGES else "mailbox_observation_failed"
        # Alias tags only; an address never enters an error.
        self.missing_aliases = list(missing_aliases)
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


# --- Recipients -----------------------------------------------------------

def alias_address(username, tag):
    require(
        isinstance(tag, str) and len(tag) <= MAX_ALIAS_LENGTH and ALIAS_TAG.fullmatch(tag),
        "Alias tag must start with pwd-",
    )
    parts = username.lower().split("@")
    require(
        len(parts) == 2 and parts[1] and re.fullmatch(r"[a-z0-9._-]+", parts[0]),
        "Invalid dedicated mailbox",
    )
    return parts[0] + "+" + tag + "@" + parts[1]


def require_journey_recipient(username, recipient):
    """The request names the address; accept it only as one of our aliases."""
    require(isinstance(recipient, str), "Recipient required")
    local = username.lower().split("@")[0]
    require(recipient.startswith(local + "+"), "Not an alias of the test mailbox")
    tag = recipient[len(local) + 1:].split("@")[0]
    require(recipient == alias_address(username, tag), "Not an alias of the test mailbox")
    return recipient


def missing_aliases(addresses, allowlist):
    """The product also accepts a whole domain. A domain entry does not count
    here, because the journey must not depend on a wildcard rule."""
    entries = {entry.strip().lower() for entry in allowlist.split(",")}
    return sorted(tag for tag, address in addresses.items() if address not in entries)


def timestamp(value):
    # Google may return nanoseconds, which datetime cannot hold.
    value = re.sub(r"(\.\d{6})\d+", r"\1", value.replace("Z", "+00:00"))
    return datetime.datetime.fromisoformat(value)


def serving_allowlist(revision, gcloud_json, read_secret):
    """The allowlist the given API revision runs with, not just the newest."""
    with observation_stage("allowlist_unreadable"):
        require(re.fullmatch(r"drts-dev-api-[a-z0-9-]+", revision or ""), "Invalid API revision")
        value = gcloud_json("run", "revisions", "describe", revision, "--region=" + REGION)
        env = {item["name"]: item for item in value["spec"]["containers"][0]["env"]}
        ref = env["REMOTE_SMTP_RECIPIENT_ALLOWLIST"]["valueFrom"]["secretKeyRef"]
        require(ref["name"] == ALLOWLIST_SECRET, "Unexpected allowlist secret")
        version = gcloud_json("secrets", "versions", "describe", ref["key"], "--secret=" + ALLOWLIST_SECRET)
        require(version["state"] == "ENABLED", "Allowlist version disabled")
        number = version["name"].rsplit("/", 1)[1]
        require(number.isdigit(), "Invalid allowlist version")
        if timestamp(value["metadata"]["creationTimestamp"]) <= timestamp(version["createTime"]):
            # The revision still runs with the value from before this version.
            raise MailboxObservationError("allowlist_newer_than_revision")
        return read_secret(ALLOWLIST_SECRET, number)


def resolve(request, username, gcloud_json, read_secret):
    with observation_stage("mailbox_preflight_failed"):
        aliases = request["aliases"]
        require(isinstance(aliases, dict) and aliases, "Aliases required")
        require(len(set(aliases.values())) == len(aliases), "Aliases must differ")
        addresses = {tag: alias_address(username, tag) for tag in aliases.values()}
    allowlist = serving_allowlist(request.get("revision"), gcloud_json, read_secret)
    missing = missing_aliases(addresses, allowlist)
    if missing:
        raise MailboxObservationError("recipients_not_allowlisted", missing)
    return {
        "mailbox": username.lower(),
        "recipients": {owner: addresses[tag] for owner, tag in aliases.items()},
    }


# --- Mailbox --------------------------------------------------------------

def message_text(message):
    parts = [
        part for part in message.walk()
        if part.get_content_type() == "text/plain" and part.get_content_disposition() != "attachment"
    ]
    # SMTP MIME preserves RFC 5322 CRLF after transfer decoding.
    return "\n".join(part.get_content() for part in parts).replace("\r\n", "\n")


def only(pattern, text):
    found = re.findall(pattern, text, re.MULTILINE)
    require(len(found) == 1, "Missing unique line")
    return found[0]


def needed_lines(kind, text):
    """The link and expiry lines. The rest of the mail is not passed on."""
    if kind == "invitation":
        return {
            "link": only(r"^Accept your invitation: (\S+)$", text),
            "expires_at": only(r"^This invitation expires at (\S+)\.$", text),
        }
    return {"link": only(r"^Reset your password: (\S+)$", text)}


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
    """imaplib joins SEARCH arguments with spaces and does not quote them."""
    require(not re.search(r"[\r\n\x00]", value), "Invalid IMAP search argument")
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def select_all_mailbox_readonly(client):
    mailbox = discover_all_mailbox(client)
    with observation_stage("imap_select_failed"):
        quoted_mailbox = b'"' + mailbox.replace(b'\\', b'\\\\').replace(b'"', b'\\"') + b'"'
        status, _ = client.select(quoted_mailbox, readonly=True)
        require(status == "OK", "Cannot open authorized All Mail folder read-only")


def search_uids(client, *criteria):
    with observation_stage("imap_search_failed"):
        status, result = client.uid("search", None, *criteria)
        require(status == "OK", "IMAP lookup failed")
        return [
            int(value) for value in (result[0].split() if result and result[0] else [])
            if value.isdigit()
        ]


def baseline_uid(client):
    select_all_mailbox_readonly(client)
    return max(search_uids(client, "ALL"), default=0)


def fetch_message(client, uid):
    with observation_stage("imap_fetch_failed"):
        # PEEK leaves the \Seen flag alone.
        status, data = client.uid("fetch", str(uid).encode(), "(BODY.PEEK[])")
        require(status == "OK", "IMAP read failed")
        payloads = [item[1] for item in data if isinstance(item, tuple) and isinstance(item[1], bytes)]
        require(len(payloads) == 1, "Missing MIME payload")
        return email.message_from_bytes(payloads[0], policy=email.policy.default)


def observe(client, recipient, subject, min_uid, deadline, expected_expires_at=None,
            clock=time.monotonic, sleep=time.sleep):
    """Return the first new mail that matches exactly.

    IMAP TO and SUBJECT searches match substrings, so each candidate's own
    headers decide. Anything else is passed over and never returned.
    """
    kind = SUBJECTS[subject]
    expected = timestamp(expected_expires_at) if expected_expires_at else None
    select_all_mailbox_readonly(client)
    rejected = set()
    while True:
        found = search_uids(
            client, "HEADER", "TO", quote_search_string(recipient),
            "SUBJECT", quote_search_string(subject),
        )
        for uid in sorted(uid for uid in found if uid > min_uid and uid not in rejected):
            message = fetch_message(client, uid)
            with observation_stage("content_mismatch"):
                recipients = [
                    address.lower()
                    for _, address in email.utils.getaddresses(message.get_all("To", []))
                ]
                if recipients != [recipient] or str(message.get("Subject", "")) != subject:
                    rejected.add(uid)
                    continue
                lines = needed_lines(kind, message_text(message))
                if expected is not None and timestamp(lines["expires_at"]) != expected:
                    # An earlier invitation that arrived late.
                    rejected.add(uid)
                    continue
            return {"uid": uid, "recipients": recipients, "subject": subject, **lines}
        remaining = deadline - clock()
        if remaining <= 0:
            raise MailboxObservationError("message_not_found_before_deadline")
        sleep(min(2, remaining))


# --- Program --------------------------------------------------------------

def secret(name, version="latest"):
    result = subprocess.run(
        ["gcloud", "secrets", "versions", "access", version, "--secret=" + name, "--project=" + PROJECT],
        capture_output=True, text=True, timeout=20, check=True,
    ).stdout.strip()
    require(result and "\n" not in result and "\r" not in result, "Invalid mailbox secret")
    return result


def gcloud_metadata(*args):
    return json.loads(subprocess.run(
        ["gcloud", *args, "--project=" + PROJECT, "--format=json"],
        capture_output=True, text=True, timeout=30, check=True,
    ).stdout)


def main(started):
    with observation_stage("mailbox_preflight_failed"):
        require(os.environ.get("GITHUB_ACTIONS") == "true", "Hosted runner required")
        require(os.environ.get("DEV_GCP_PROJECT_ID") == PROJECT, "Unauthorized project")
        request = json.load(sys.stdin)
        mode = request.get("mode")
        require(mode in ("resolve", "baseline", "observe"), "Invalid mode")
        if mode == "observe":
            subject = request["subject"]
            min_uid = request["min_uid"]
            timeout = request["timeout_seconds"]
            expected_expires_at = request.get("expected_expires_at")
            require(subject in SUBJECTS, "Subject not used by this journey")
            require(type(min_uid) is int and min_uid >= 0, "Invalid baseline UID")
            require(type(timeout) is int and 1 <= timeout <= 600, "Invalid timeout")
            # An invitation can only be tied to this run by its expiry.
            require(
                (SUBJECTS[subject] == "invitation") == isinstance(expected_expires_at, str),
                "Expiry is required for invitations only",
            )
    with observation_stage("mailbox_credentials_failed"):
        username = secret("drts-dev-smtp-username")
    if mode == "resolve":
        return resolve(request, username, gcloud_metadata, secret)
    if mode == "observe":
        with observation_stage("mailbox_preflight_failed"):
            recipient = require_journey_recipient(username, request.get("recipient"))
    with observation_stage("mailbox_credentials_failed"):
        password = secret("drts-dev-smtp-password")
    with observation_stage("imap_connection_failed"):
        client = imaplib.IMAP4_SSL("imap.gmail.com", 993, ssl_context=ssl.create_default_context(), timeout=20)
    try:
        with observation_stage("imap_login_failed"):
            status, _ = client.login(username, password)
            require(status == "OK", "IMAP login rejected")
        if mode == "baseline":
            return {"baseline_uid": baseline_uid(client)}
        # Counted from the program start: the caller's own limit runs from there.
        return observe(client, recipient, subject, min_uid, started + timeout, expected_expires_at)
    finally:
        try:
            client.logout()
        except Exception:
            pass


def run_cli(started):
    try:
        print(json.dumps(main(started)))
        return 0
    except Exception as error:
        failure = {"stage": "mailbox_observation_failed"}
        if isinstance(error, MailboxObservationError):
            failure["stage"] = error.stage
            if error.missing_aliases:
                failure["missing_aliases"] = error.missing_aliases
        print(json.dumps({"error": failure}))
        return 1


if __name__ == "__main__":
    sys.exit(run_cli(time.monotonic()))
