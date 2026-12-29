"""Missing, partial, stale or unsuccessful evidence never yields a green run.

Files written by different steps have to agree with each other and with this
run's own configuration: which sessions the API issued and which invoice
bootstrap selected, what the browser run did with exactly those, what cleanup
restored and revoked, who the second tenant's login was and what it could read,
that this login is closed again, and which revision served all of it. No file is
believed because of its own fields alone.
"""
import json
import os
import re
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl

DIRECTORY = Path(".artifacts/live-invoice-mail-acceptance")
# Written by shared-dev-second-tenant/second-tenant-session.ts.
SECOND_TENANT_DIRECTORY = Path(".artifacts/shared-dev-second-tenant")
STEPS = ("DEPLOYMENT_GUARD_OUTCOME", "ENTRY_GUARD_OUTCOME", "SESSION_GUARD_OUTCOME", "INSTALL_OUTCOME",
         "SOURCE_CHECKS_OUTCOME", "PREFLIGHT_OUTCOME", "RESOURCES_OUTCOME", "SESSIONS_OUTCOME", "RUNNER_OUTCOME",
         "TEARDOWN_OUTCOME", "CROSS_TENANT_OUTCOME", "CROSS_TENANT_CLEANUP_OUTCOME")
TENANT, ACTOR = "DRTS_LIVE_MAIL_TEST_TENANT_ID", "DRTS_LIVE_MAIL_TENANT_ACTOR_ID"
SECOND_TENANT_CODE, SECOND_TENANT = "sr_live_doc_second_tenant", "tenant-sr-live-doc-second-tenant"
RECEIPT_SCHEMA = "shared-dev-second-tenant-session/v1"
# What that command does before it hands the login over, in this order.
RECEIPT_STEPS = ["deployment", "recipient", "tenant", "member", "mail", "password", "sign_in", "read_back", "command"]
PRIMARY = "DRTS_LIVE_INVOICE_MAIL_ROLE_SESSION_TOKEN"
READ_ONLY = "DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN"
READ, WRITE = "tenant:billing:read", "tenant:billing:write"
UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def is_hash(value):
    return matches("[0-9a-f]{64}", value)


# Python holds 1 == True == 1.0, so comparing a recorded value is never enough.
def is_exactly(value, expected):
    return type(value) is type(expected) and value == expected


def is_count(value, minimum):
    return type(value) is int and value >= minimum


def answered(call, *statuses):
    return type(call["status"]) is int and call["status"] in statuses


def is_time(value, fraction=r"(?:\.\d{3})?"):
    if not matches(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}" + fraction + "Z", value):
        return False
    try:
        # Refuses impossible dates such as February 30.
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def is_valid_download_query(query, expected_manifest_hash):
    if not isinstance(query, str) or not query.startswith("?"):
        return False
    pairs = parse_qsl(query[1:], keep_blank_values=True)
    params = dict(pairs)
    if len(pairs) != 6 or set(params) != {"sig", "manifest_hash", "signed_at", "expires_at", "key_id", "sig_v"}:
        return False
    if params["sig"] != "REDACTED" or params["manifest_hash"] != expected_manifest_hash:
        return False
    if not all(is_time(params[name], r"\.\d{3}") for name in ("signed_at", "expires_at")):
        return False
    return bool(params["key_id"].strip()) and matches("[0-9]+", params["sig_v"])


def build_checks(env, mail, provider, bootstrap, teardown, cross, receipt, closing):
    """Named checks. One that raises on malformed evidence counts as failed."""
    sha = env.get("CANDIDATE_SHA", "")
    tenant = env.get(TENANT, "")

    def only(items, **expected):
        """Exactly one matching entry; a repeated one could hide a failure."""
        found = [item for item in items if all(item.get(key) == value for key, value in expected.items())]
        if len(found) != 1:
            raise ValueError("expected exactly one entry")
        return found[0]

    def request(method, **expected):
        return only(mail["httpCalls"], method=method, **expected)

    def observed(path):
        """What the second tenant's login read, on the version under test."""
        call = only(cross["httpCalls"], method="GET", path=path)
        if call["served_sha"] != sha:
            raise ValueError("served by another version")
        return call

    def selection():
        return bootstrap["primary_invoice"]

    def invoice_id():
        return selection()["invoice_id"]

    def mail_path():
        return f"/api/tenant/invoices/{invoice_id()}/mail"

    def sent(scenario):
        return request("POST", path=mail_path(), scenario=scenario)

    def delivery(scenario):
        return only(mail["durableDeliveries"], scenario=scenario)

    def session(key):
        return only(bootstrap["issued_sessions"], exportKey=key)

    def candidate():
        """WORKFLOW_SHA is the commit checked out, so the one whose spec and gate
        ran. DISPATCH_WORKFLOW_SHA (where the workflow file came from) and
        BASE_SHA (where the candidate left dev) may be others: recorded only."""
        return (matches("[0-9a-f]{40}", sha)
                and all(value == sha for value in (env["WORKFLOW_SHA"], mail["candidateSha"], mail["headSha"],
                                                   bootstrap["candidateSha"], teardown["candidateSha"],
                                                   teardown["deployed_sha"], provider["candidate_sha"]))
                and provider["alias_revision_fresh"] is True)

    def same_run():
        run_id = env.get("GITHUB_RUN_ID")
        return bool(run_id) and bootstrap["runId"] == run_id and teardown["runId"] == run_id

    def bootstrap_completed():
        return bootstrap["completed"] is True and bootstrap["failure"] is None

    def browser_run_completed():
        return (mail["status"] == "passed" and is_exactly(mail["exitCode"], 0)
                and mail["errors"] == [] and mail["unimplementedLiveSurfaces"] == []
                and mail["trackedResources"] == [{"type": "delivery", "id": sent("normal_send")["delivery_id"]}])

    def sessions():
        """The administrator's; read_only_account covers the other one."""
        found, actor = session(PRIMARY), env.get(ACTOR)
        return (len(bootstrap["issued_sessions"]) == 2 and bool(tenant) and bool(actor)
                and found["observed_roles"] == ["tenant_admin"]
                and found["observed_tenant_id"] == tenant and found["observed_actor_id"] == actor
                and {READ, WRITE} <= set(found["observed_scopes"]))

    def read_only_account():
        """The token's own claims and the API's session readback, separately."""
        found, viewer = session(READ_ONLY), bootstrap["viewer"]
        return (matches("tenant_user_" + UUID, viewer["user_id"])
                and found["observed_actor_id"] == viewer["user_id"]
                and found["observed_tenant_id"] == tenant
                and found["observed_roles"] == ["tenant_viewer"] and viewer["role"] == "tenant_viewer"
                and all(isinstance(scopes, list) and READ in scopes and WRITE not in scopes
                        for scopes in (found["observed_scopes"], viewer["scopes"])))

    def selected_invoices():
        chosen = selection()
        return (bool(tenant) and chosen["tenant_id"] == tenant
                and matches("(?:invoice-)?" + UUID, chosen["invoice_id"])
                and chosen["invoice_id"] in chosen["tenant_invoice_ids"]
                and is_hash(chosen["manifest_hash"])
                and chosen["source"] in ("existing", "generated"))

    def primary_invoice():
        chosen = selection()
        return (mail["tenantId"] == tenant and mail["invoiceId"] == chosen["invoice_id"]
                and mail["invoiceData"] == {"tenantId": tenant, "invoiceId": chosen["invoice_id"],
                                            "manifestHash": chosen["manifest_hash"]}
                and answered(request("GET", path=f"/api/tenant/invoices/{invoice_id()}"), 200))

    def recipient():
        profile = mail["billingProfile"]
        return (is_hash(bootstrap["recipient_hmac"]) and mail["recipientHmac"] == bootstrap["recipient_hmac"]
                and answered(request("GET", path="tenant/billing/profile"), 200)
                and profile["captured"] is True and profile["overrides"] == ["non_allowlisted", "approve"])

    def refused_sends():
        elsewhere = request("POST", scenario="wrong_invoice")
        return (answered(sent("wrong_tenant"), 403) and answered(sent("read_only"), 403)
                and answered(elsewhere, 403, 404) and elsewhere["path"] != mail_path()
                and matches("/api/tenant/invoices/[^/]+/mail", elsewhere["path"])
                # A refusal that still names a delivery contradicts itself.
                and all(call.get("delivery_id") is None
                        for call in (sent("wrong_tenant"), sent("read_only"), elsewhere)))

    def non_allowlisted_send():
        call, stored = sent("non_allowlisted"), delivery("non_allowlisted")
        return (answered(call, 201) and matches(UUID, call["delivery_id"])
                and stored["deliveryId"] == call["delivery_id"]
                and stored["tenantId"] == tenant and stored["invoiceId"] == invoice_id()
                and stored["status"] == "failed" and stored["outcome"] == "failed"
                and stored["errorCode"] == "SMTP_RECIPIENT_NOT_ALLOWLISTED"
                and stored["retryable"] is False and stored["nextAttemptAt"] is None and stored["acceptedAt"] is None)

    def accepted(call_name, delivery_name):
        call, stored = sent(call_name), delivery(delivery_name)
        return (answered(call, 201) and matches(UUID, call["delivery_id"])
                and stored["deliveryId"] == call["delivery_id"] and matches(r"\S+", stored["idempotencyKey"])
                and stored["status"] == "sent" and stored["attemptOutcome"] == "sent"
                and stored["errorCode"] is None and is_time(stored["acceptedAt"])
                and is_count(stored["attemptsCount"], 1))

    def normal_send_and_resend():
        first, again = delivery("first_send"), delivery("intentional_resend")
        ids = {first["deliveryId"], again["deliveryId"], sent("non_allowlisted")["delivery_id"]}
        return (accepted("normal_send", "first_send") and accepted("intentional_resend", "intentional_resend")
                and len(ids) == 3 and first["idempotencyKey"] != again["idempotencyKey"])

    def idempotent_retry():
        """One delivery, read after the first send, after the retry and at the
        end. An attempt added in between may be a second mail to the customer."""
        call, stored, first = sent("idempotent_retry"), delivery("idempotent_retry"), delivery("first_send")
        attempts = (stored["initialAttemptsCount"], stored["afterRetryAttemptsCount"], first["attemptsCount"])
        return (answered(call, 201) and call["delivery_id"] == first["deliveryId"] == stored["deliveryId"]
                and stored["idempotencyKey"] == first["idempotencyKey"]
                and all(is_count(count, 1) for count in attempts) and len(set(attempts)) == 1)

    def durable_history():
        """Earlier deliveries may be listed too. This run's three have to be,
        and each is described only by the rows that the other checks read."""
        rows = mail["durableDeliveries"]
        own = {sent(name)["delivery_id"] for name in ("non_allowlisted", "normal_send", "intentional_resend")}
        return (answered(request("GET", path=mail_path(), scenario="durable_get"), 200)
                and is_count(mail["durableHistoryCount"], len(own | {row["deliveryId"] for row in rows}))
                and sorted(row["scenario"] for row in rows if row["deliveryId"] in own)
                == ["first_send", "idempotent_retry", "intentional_resend", "non_allowlisted"])

    def received(observed, scenario):
        delivery_id = sent(scenario)["delivery_id"]
        return (observed["matched_content"] is True and observed["candidate_sha"] == sha
                and matches(UUID, delivery_id) and observed["delivery_id"] == delivery_id
                and observed["rfc_message_id"] == f"<{delivery_id}@notification.drts.invalid>"
                and is_hash(observed["body_sha256"]))

    def mailbox():
        return (received(mail["mailboxEvidence"], "normal_send")
                and received(mail["resendMailboxEvidence"], "intentional_resend"))

    def downloaded(proof):
        manifest_hash = selection()["manifest_hash"]
        return (proof["matched"] is True and proof["browserObserved"] is True and answered(proof, 200)
                and proof["manifestHash"] == proof["downloadedHash"] == manifest_hash
                and is_count(proof["downloadedBytes"], 1)
                and proof["contentType"] == "application/pdf" and proof["candidateSha"] == sha
                and matches(r"https://[^/\s]+", proof["origin"])
                and proof["origin"] == env.get("DEV_TENANT_CONSOLE_ORIGIN", "").rstrip("/")
                and proof["path"] == f"/downloads/tenant-invoice/{invoice_id()}"
                and proof["invoiceId"] == invoice_id() and proof["tenantId"] == tenant
                and is_valid_download_query(proof["query"], manifest_hash))

    def primary_download():
        return (downloaded(mail["downloadProof"]) and answered(request("GET", path="artifactUrl"), 200)
                and answered(request("GET", path="bad_sig_api"), 403))

    def own_links_only(page, known, shown):
        """Several invoices are fine; a link outside the tenant's list is not."""
        listed, linked = page["tenant_invoice_ids"], page["download_ids"]
        return (isinstance(listed, list) and isinstance(linked, list)
                and set(known) <= set(listed) and set(shown) <= set(linked) <= set(listed)
                and is_exactly(page["foreign_download_count"], 0) and is_exactly(page["mutation_count"], 0))

    def read_only_portal():
        page = request("GET", path="read_only_portal")
        return (answered(page, 200) and page["send_disabled"] is True
                and page["selected_identity"] == invoice_id()
                and own_links_only(page, selection()["tenant_invoice_ids"], [invoice_id()])
                and downloaded(page["download_proof"]))

    # From here to second_tenant_closed: the second tenant only. A login that
    # fails there leaves the verdict on every check above as it is.
    def cross_tenant_run_completed():
        return (cross["status"] == "passed" and is_exactly(cross["exitCode"], 0)
                and cross["errors"] == [] and cross["candidateSha"] == sha
                and cross["runId"] == env.get("GITHUB_RUN_ID"))

    def from_command(found, name):
        return (found["schema"] == RECEIPT_SCHEMA and found["command"] == name
                and found["evidenceClass"] == "shared_dev_run" and found["expectedSha"] == sha
                and found["outcome"] == "passed" and found["failure"] is None
                and found["tenantCode"] == SECOND_TENANT_CODE and found["tenantId"] == SECOND_TENANT)

    def second_tenant_session():
        """The command's receipt, and what its login answered in the browser run."""
        seen, checked = observed("cross_tenant_session"), receipt["readBack"]
        return (from_command(receipt, "run") and receipt["completedSteps"] == RECEIPT_STEPS
                and is_exactly(receipt["commandExitCode"], 0)
                and receipt["tenant"] in ("created", "reused") and receipt["member"] in ("created", "taken_over")
                and receipt["role"] == "tenant_viewer"
                and set(checked) == {"tenant", "role", "billingRead"} and all(checked[name] is True for name in checked)
                and answered(seen, 200) and seen["active"] is True and seen["billing_read"] is True
                and seen["tenant_id"] == SECOND_TENANT != tenant and seen["roles"] == ["tenant_viewer"])

    def second_tenant_invoices():
        """Its own list: having none is an answer, an unread list is not."""
        listed = observed("cross_tenant_invoice_list")
        ids = listed["tenant_invoice_ids"]
        primary = set(selection()["tenant_invoice_ids"]) | set(
            request("GET", path="read_only_portal")["tenant_invoice_ids"])
        return (answered(listed, 200) and listed["own_only"] is True and isinstance(ids, list)
                and all(isinstance(found, str) and found for found in ids)
                # The two tenants' lists must never share an invoice, at any time.
                and not primary & set(ids))

    def second_tenant_portal():
        page, own = observed("wrong_tenant_portal"), observed("cross_tenant_invoice_list")["tenant_invoice_ids"]
        if own:
            shown = page["page_states"] == ["invoice", "invoice"]
        else:
            # Without invoices the page has to say so itself, both times.
            shown = (page["selected_identity"] is None and len(page["page_states"]) == 2
                     and all(state in ("tenant_invoice_not_provisioned", "tenant_invoice_no_data")
                             for state in page["page_states"]))
        return (shown and answered(page, 404) and page["error_code"] == "NOT_FOUND"
                and page["ui_isolated"] is True
                and page["forbidden_resource"] == invoice_id() and invoice_id() not in page["tenant_invoice_ids"]
                and page["tenant_invoice_ids"] == own
                and own_links_only(page, own, [page["selected_identity"]] if own else []))

    def second_tenant_closed():
        """By the command itself, and again by the step that always runs."""
        closed, again = receipt["cleanup"], closing["cleanup"]
        return (closed["session"] == "revoked" and from_command(closing, "cleanup")
                # Cleanup wraps no command, so it has no exit code to report.
                and closing["commandExitCode"] is None
                and all(found["confirmed"] is True and found["member"] == "suspended"
                        and found["adminSessions"] == "closed" for found in (closed, again)))

    def restored():
        profile, account = teardown["billing_profile"], teardown["approve_account"]
        return (teardown["success"] is True and teardown["failures"] == []
                and profile["status"] == "restored"
                and type(profile["storedBefore"]) is bool
                and is_exactly(mail["billingProfile"]["stored_before"], profile["storedBefore"])
                and account["status"] == "restored" and account["role"] == "tenant_ops_admin"
                and is_exactly(account["activeSessions"], 0))

    def sessions_revoked():
        """Every issued session, and the extra one cleanup needed itself."""
        handled = [entry for entry in teardown["sessions"] if entry["status"] != "not_issued"]
        keys = [entry["key"] for entry in handled]
        issued = [entry["exportKey"] for entry in bootstrap["issued_sessions"]]
        return (sorted(key for key in keys if key != "cleanup") == sorted(issued) and "cleanup" in keys
                and all(entry["status"] == "success" for entry in handled))

    return (candidate, same_run, bootstrap_completed, browser_run_completed, sessions, read_only_account,
            selected_invoices, primary_invoice, recipient, refused_sends, non_allowlisted_send,
            normal_send_and_resend, idempotent_retry, durable_history, mailbox, primary_download,
            read_only_portal, cross_tenant_run_completed, second_tenant_session, second_tenant_invoices,
            second_tenant_portal, second_tenant_closed, restored, sessions_revoked)


def evaluate(env, *evidence):
    steps = {name: env.get(name, "missing") for name in STEPS}
    failed = [] if all(outcome == "success" for outcome in steps.values()) else ["workflow_steps"]
    for check in build_checks(env, *evidence):
        try:
            passed = check() is True
        except Exception:
            passed = False
        if not passed:
            failed.append(check.__name__)
    return {"candidate_sha": env.get("CANDIDATE_SHA", ""), "workflow_sha": env.get("DISPATCH_WORKFLOW_SHA"),
            "checkout_sha": env.get("WORKFLOW_SHA"), "base_sha": env.get("BASE_SHA"),
            "run_id": env.get("GITHUB_RUN_ID"), "run_attempt": env.get("GITHUB_RUN_ATTEMPT"),
            "status": "failed" if failed else "passed", "steps": steps,
            "failed_checks": failed}


# In the order in which evaluate takes them.
EVIDENCE = (*(DIRECTORY / f"evidence-{name}.json"
              for name in ("mail", "provider", "bootstrap", "teardown", "cross-tenant")),
            SECOND_TENANT_DIRECTORY / "receipt.json", SECOND_TENANT_DIRECTORY / "cleanup.json")


def read(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def main():
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    result = evaluate(os.environ, *map(read, EVIDENCE))
    (DIRECTORY / "run-status.json").write_text(json.dumps(result, indent=2) + "\n")
    # Fixed names only: nothing read from an evidence file is printed.
    if result["failed_checks"]:
        print("Failed checks: " + ", ".join(result["failed_checks"]))
    print("Invoice mail acceptance: " + result["status"])
    raise SystemExit(0 if result["status"] == "passed" else 1)


if __name__ == "__main__":
    main()
