"""Read one invoice mail of this run and return its fixed evidence and link.

IMAP, MIME, secret and alias handling are SR-LIVE-MAIL-001's own module; only
the invoice link is parsed here. Mail bodies, addresses and credentials never
leave this process, and an invoice mail can never be used to accept anything.
"""
import importlib.util
import json
import re
import sys
from pathlib import Path

_path = Path(__file__).resolve().parents[1] / "sr-live-mail-001/mailbox_observer.py"
_spec = importlib.util.spec_from_file_location("sr_live_mail_001_observer", _path)
mail = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mail)


def invoice_link_from_body(body):
    links = re.findall(r"(https?://\S+/invoices\?invoiceId=\S+)", body.replace("\r\n", "\n"))
    mail.require(len(links) == 1, "Missing unique invoice link")
    return {"invoice_link": links[0]}


def main():
    with mail.observation_stage("mailbox_preflight_failed"):
        mail.require(mail.os.environ.get("GITHUB_ACTIONS") == "true", "Hosted runner required")
        mail.require(mail.os.environ.get("DEV_GCP_PROJECT_ID") == mail.PROJECT, "Unauthorized project")
        request = json.load(sys.stdin)
        mail.require(set(request) == {"candidate_sha", "api_origin", "delivery_id", "subject", "required_text"},
                     "Unexpected request fields")
        sha, delivery_id = request["candidate_sha"], request["delivery_id"]
        mail.require(re.fullmatch(r"[a-f0-9]{40}", sha), "Invalid candidate SHA")
        mail.require(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", delivery_id), "Invalid delivery ID")
        origin = request["api_origin"]
        mail.require(origin == "https://drts-dev-api-r6ykdme3wa-uc.a.run.app", "Unauthorized API origin")
        opener = mail.urllib.request.build_opener(mail.NoRedirect)
        with opener.open(origin + "/health", timeout=15) as health:
            mail.require(health.status == 200 and health.headers.get("x-drts-candidate-sha") == sha,
                         "Deployed candidate changed before mailbox access")
    with mail.observation_stage("mailbox_credentials_failed"):
        username = mail.secret("drts-dev-smtp-username")
        password = mail.secret("drts-dev-smtp-password")
        sender = mail.secret("drts-dev-smtp-from-email")
        # Invoice mail goes to the shared +approve alias. The workflow masks it.
        recipient = mail.derive_alias_recipient(username, "approve")
    with mail.observation_stage("imap_connection_failed"):
        client = mail.imaplib.IMAP4_SSL("imap.gmail.com", 993, ssl_context=mail.ssl.create_default_context(), timeout=20)
    try:
        with mail.observation_stage("imap_login_failed"):
            status, _ = client.login(username, password)
            mail.require(status == "OK", "IMAP login rejected")
        # A malformed link is a content fault, not an invitation fault, so it is
        # parsed inside this stage instead of through observe()'s own consumer.
        body = []
        evidence = mail.observe(client, "<" + delivery_id + "@notification.drts.invalid>", recipient, sender,
                                request["subject"], request["required_text"],
                                consume=lambda text: body.append(text) or {})
        with mail.observation_stage("content_mismatch"):
            evidence.update(invoice_link_from_body(body[0]))
    finally:
        failed = sys.exc_info()[0] is not None
        try:
            client.logout()
        except Exception:
            # A secondary logout error must not hide the original stage.
            if not failed:
                raise mail.MailboxObservationError("imap_connection_failed") from None
    print(json.dumps({**evidence, "candidate_sha": sha, "delivery_id": delivery_id}))


def run_cli():
    try:
        main()
        return 0
    except Exception as error:
        # Only fixed allowlisted stages cross stdout/stderr, never an upstream
        # message, mailbox name, exception class, traceback or credential.
        stage = error.stage if isinstance(error, mail.MailboxObservationError) else "mailbox_observation_failed"
        print(json.dumps({"error": {"stage": stage}}))
        print("Mailbox observation failed; stage=" + stage + "; no content or credentials retained.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run_cli())
