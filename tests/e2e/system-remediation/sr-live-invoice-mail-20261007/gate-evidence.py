"""Missing, partial, stale or unsuccessful evidence never yields a green run.

Four files written by different steps have to agree with each other and with
this run's own configuration: which sessions the API issued and which invoices
bootstrap selected, what the browser run did with exactly those, what cleanup
restored and revoked, and which revision served all of it. No file is believed
because of its own fields alone.
"""
import json
import os
import re
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl

DIRECTORY = Path(".artifacts/live-invoice-mail-acceptance")
STEPS = ("DEPLOYMENT_GUARD_OUTCOME", "SESSION_GUARD_OUTCOME", "INSTALL_OUTCOME", "SOURCE_CHECKS_OUTCOME",
         "PREFLIGHT_OUTCOME", "RESOURCES_OUTCOME", "SESSIONS_OUTCOME", "RUNNER_OUTCOME", "TEARDOWN_OUTCOME")
TENANT, ACTOR = "DRTS_LIVE_MAIL_TEST_TENANT_ID", "DRTS_LIVE_MAIL_TENANT_ACTOR_ID"
SECOND_TENANT_INPUTS = ("DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID", "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID")
PRIMARY = "DRTS_LIVE_INVOICE_MAIL_ROLE_SESSION_TOKEN"
READ_ONLY = "DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN"
SECOND = "DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_TOKEN"
READ, WRITE = "tenant:billing:read", "tenant:billing:write"
UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def is_hash(value):
    return matches("[0-9a-f]{64}", value)


def is_count(value):
    return type(value) is int


def is_valid_download_query(query, expected_manifest_hash):
    if not isinstance(query, str) or not query.startswith("?"):
        return False
    pairs = parse_qsl(query[1:], keep_blank_values=True)
    params = dict(pairs)
    if len(pairs) != 6 or set(params) != {"sig", "manifest_hash", "signed_at", "expires_at", "key_id", "sig_v"}:
        return False
    if params["sig"] != "REDACTED" or params["manifest_hash"] != expected_manifest_hash:
        return False
    for name in ("signed_at", "expires_at"):
        if not matches(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", params[name]):
            return False
        try:
            # Refuses impossible dates such as February 30.
            datetime.fromisoformat(params[name].replace("Z", "+00:00"))
        except ValueError:
            return False
    return bool(params["key_id"].strip()) and matches("[0-9]+", params["sig_v"])


def missing_inputs(env):
    """Recomputed here, so a bootstrap that forgot to report it cannot pass."""
    return [name for name in SECOND_TENANT_INPUTS
            if not matches(UUID, env.get(name, "").strip()) or env[name].strip() == env.get(TENANT)]


def build_checks(env, mail, provider, bootstrap, teardown):
    """Named checks. One that raises on malformed evidence counts as failed."""
    sha = env.get("CANDIDATE_SHA", "")
    tenant = env.get(TENANT, "")
    second_tenant = env.get(SECOND_TENANT_INPUTS[0], "").strip()

    def only(items, **expected):
        """Exactly one matching entry; a repeated one could hide a failure."""
        found = [item for item in items if all(item.get(key) == value for key, value in expected.items())]
        if len(found) != 1:
            raise ValueError("expected exactly one entry")
        return found[0]

    def request(method, **expected):
        return only(mail["httpCalls"], method=method, **expected)

    def selection(name):
        return bootstrap[name + "_invoice"]

    def invoice_id():
        return selection("primary")["invoice_id"]

    def mail_path():
        return f"/api/tenant/invoices/{invoice_id()}/mail"

    def sent(scenario):
        return request("POST", path=mail_path(), scenario=scenario)

    def delivery(scenario):
        return only(mail["durableDeliveries"], scenario=scenario)

    def session(key):
        return only(bootstrap["issued_sessions"], exportKey=key)

    def candidate():
        return (matches("[0-9a-f]{40}", sha)
                and all(value == sha for value in (mail["candidateSha"], mail["headSha"], bootstrap["candidateSha"],
                                                   teardown["candidateSha"], teardown["deployed_sha"],
                                                   provider["candidate_sha"]))
                and provider["alias_revision_fresh"] is True)

    def same_run():
        run_id = env.get("GITHUB_RUN_ID")
        return bool(run_id) and bootstrap["runId"] == run_id and teardown["runId"] == run_id

    def bootstrap_completed():
        return bootstrap["completed"] is True and bootstrap["failure"] is None and bootstrap["missing_inputs"] == []

    def browser_run_completed():
        return (mail["status"] == "passed" and is_count(mail["exitCode"]) and mail["exitCode"] == 0
                and mail["errors"] == [] and mail["unimplementedLiveSurfaces"] == []
                and mail["trackedResources"] == [{"type": "delivery", "id": sent("normal_send")["delivery_id"]}])

    def admin_session(key, tenant_id, actor_id):
        found = session(key)
        return (bool(tenant_id) and bool(actor_id)
                and found["observed_roles"] == ["tenant_admin"]
                and found["observed_tenant_id"] == tenant_id and found["observed_actor_id"] == actor_id
                and {READ, WRITE} <= set(found["observed_scopes"]))

    def sessions():
        return (len(bootstrap["issued_sessions"]) == 3
                and admin_session(PRIMARY, tenant, env.get(ACTOR))
                and admin_session(SECOND, second_tenant, env.get(SECOND_TENANT_INPUTS[1], "").strip()))

    def read_only_account():
        """The token's own claims and the API's session readback, separately."""
        found, viewer = session(READ_ONLY), bootstrap["viewer"]
        return (matches("tenant_user_" + UUID, viewer["user_id"])
                and found["observed_actor_id"] == viewer["user_id"]
                and found["observed_tenant_id"] == tenant
                and found["observed_roles"] == ["tenant_viewer"] and viewer["role"] == "tenant_viewer"
                and all(isinstance(scopes, list) and READ in scopes and WRITE not in scopes
                        for scopes in (found["observed_scopes"], viewer["scopes"])))

    def valid_selection(name, tenant_id):
        chosen = selection(name)
        return (bool(tenant_id) and chosen["tenant_id"] == tenant_id
                and matches("(?:invoice-)?" + UUID, chosen["invoice_id"])
                and chosen["invoice_id"] in chosen["tenant_invoice_ids"]
                and is_hash(chosen["manifest_hash"])
                and chosen["source"] in ("existing", "generated"))

    def selected_invoices():
        """The two tenants' lists must never share an invoice, at any time."""
        primary, second = (
            set(selection(name)["tenant_invoice_ids"]) | set(request("GET", path=page)["tenant_invoice_ids"])
            for name, page in (("primary", "read_only_portal"), ("second_tenant", "wrong_tenant_portal")))
        return (valid_selection("primary", tenant) and valid_selection("second_tenant", second_tenant)
                and not primary & second)

    def primary_invoice():
        chosen = selection("primary")
        return (mail["tenantId"] == tenant and mail["invoiceId"] == chosen["invoice_id"]
                and mail["invoiceData"] == {"tenantId": tenant, "invoiceId": chosen["invoice_id"],
                                            "manifestHash": chosen["manifest_hash"]}
                and request("GET", path=f"/api/tenant/invoices/{invoice_id()}")["status"] == 200)

    def recipient():
        profile = mail["billingProfile"]
        return (is_hash(bootstrap["recipient_sha256"]) and mail["recipientSha256"] == bootstrap["recipient_sha256"]
                and request("GET", path="tenant/billing/profile")["status"] == 200
                and profile["captured"] is True and profile["overrides"] == ["non_allowlisted", "approve"])

    def refused_sends():
        elsewhere = request("POST", scenario="wrong_invoice")
        return (sent("wrong_tenant")["status"] == 403 and sent("read_only")["status"] == 403
                and elsewhere["status"] in (403, 404) and elsewhere["path"] != mail_path())

    def non_allowlisted_send():
        call, stored = sent("non_allowlisted"), delivery("non_allowlisted")
        return (call["status"] == 201 and matches(UUID, call["delivery_id"])
                and stored["deliveryId"] == call["delivery_id"]
                and stored["tenantId"] == tenant and stored["invoiceId"] == invoice_id()
                and stored["status"] == "failed" and stored["outcome"] == "failed"
                and stored["errorCode"] == "SMTP_RECIPIENT_NOT_ALLOWLISTED"
                and stored["retryable"] is False and stored["nextAttemptAt"] is None and stored["acceptedAt"] is None)

    def accepted(call_name, delivery_name):
        call, stored = sent(call_name), delivery(delivery_name)
        return (call["status"] == 201 and matches(UUID, call["delivery_id"])
                and stored["deliveryId"] == call["delivery_id"] and bool(stored["idempotencyKey"])
                and stored["status"] == "sent" and stored["attemptOutcome"] == "sent"
                and stored.get("errorCode") is None and bool(stored["acceptedAt"])
                and is_count(stored["attemptsCount"]) and stored["attemptsCount"] > 0)

    def normal_send_and_resend():
        first, again = delivery("first_send"), delivery("intentional_resend")
        ids = {first["deliveryId"], again["deliveryId"], sent("non_allowlisted")["delivery_id"]}
        return (accepted("normal_send", "first_send") and accepted("intentional_resend", "intentional_resend")
                and len(ids) == 3 and first["idempotencyKey"] != again["idempotencyKey"])

    def idempotent_retry():
        call, stored, first = sent("idempotent_retry"), delivery("idempotent_retry"), delivery("first_send")
        return (call["status"] == 201 and call["delivery_id"] == first["deliveryId"] == stored["deliveryId"]
                and stored["idempotencyKey"] == first["idempotencyKey"]
                and is_count(stored["initialAttemptsCount"]) and stored["initialAttemptsCount"] > 0
                and stored["afterRetryAttemptsCount"] == stored["initialAttemptsCount"])

    def durable_history():
        # Refused, first and resent delivery at least.
        return (request("GET", path=mail_path(), scenario="durable_get")["status"] == 200
                and is_count(mail["durableHistoryCount"]) and mail["durableHistoryCount"] >= 3)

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
        manifest_hash = selection("primary")["manifest_hash"]
        return (proof["matched"] is True and proof["browserObserved"] is True and proof["status"] == 200
                and is_hash(manifest_hash) and proof["manifestHash"] == proof["downloadedHash"] == manifest_hash
                and is_count(proof["downloadedBytes"]) and proof["downloadedBytes"] > 0
                and proof["contentType"] == "application/pdf" and proof["candidateSha"] == sha
                and matches(r"https://[^/\s]+", proof["origin"])
                and proof["origin"] == env.get("DEV_TENANT_CONSOLE_ORIGIN", "").rstrip("/")
                and proof["path"] == f"/downloads/tenant-invoice/{invoice_id()}"
                and proof["invoiceId"] == invoice_id() and proof["tenantId"] == tenant
                and is_valid_download_query(proof["query"], manifest_hash))

    def primary_download():
        return (downloaded(mail["downloadProof"]) and request("GET", path="artifactUrl")["status"] == 200
                and request("GET", path="bad_sig_api")["status"] == 403)

    def own_links_only(page, name, shown):
        """Several invoices are fine; a link outside the tenant's list is not."""
        listed = page["tenant_invoice_ids"]
        return (set(selection(name)["tenant_invoice_ids"]) <= set(listed)
                and shown in listed and shown in page["download_ids"] and set(page["download_ids"]) <= set(listed)
                and is_count(page["foreign_download_count"]) and page["foreign_download_count"] == 0
                and is_count(page["mutation_count"]) and page["mutation_count"] == 0)

    def read_only_portal():
        page = request("GET", path="read_only_portal")
        return (page["status"] == 200 and page["send_disabled"] is True
                and page["selected_identity"] == invoice_id() and own_links_only(page, "primary", invoice_id())
                and downloaded(page["download_proof"]))

    def second_tenant_portal():
        page = request("GET", path="wrong_tenant_portal")
        return (page["status"] == 404 and page["ui_isolated"] is True
                and page["forbidden_resource"] == invoice_id() and invoice_id() not in page["tenant_invoice_ids"]
                and own_links_only(page, "second_tenant", page["selected_identity"]))

    def restored():
        profile, account = teardown["billing_profile"], teardown["approve_account"]
        return (teardown["success"] is True and teardown["failures"] == []
                and profile["status"] == "restored"
                and type(profile["storedBefore"]) is bool
                and profile["storedBefore"] == mail["billingProfile"]["stored_before"]
                and account["status"] == "restored" and account["role"] == "tenant_ops_admin"
                and is_count(account["activeSessions"]) and account["activeSessions"] == 0)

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
            read_only_portal, second_tenant_portal, restored, sessions_revoked)


def evaluate(env, mail, provider, bootstrap, teardown):
    steps = {name: env.get(name, "missing") for name in STEPS}
    missing = missing_inputs(env)
    failed = [] if all(outcome == "success" for outcome in steps.values()) else ["workflow_steps"]
    if missing:
        failed.append("second_tenant_inputs")
    for check in build_checks(env, mail, provider, bootstrap, teardown):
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
            "failed_checks": failed, "missing_inputs": missing}


def read(name):
    try:
        value = json.loads((DIRECTORY / name).read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def main():
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    result = evaluate(os.environ, *(read(f"evidence-{name}.json")
                                    for name in ("mail", "provider", "bootstrap", "teardown")))
    (DIRECTORY / "run-status.json").write_text(json.dumps(result, indent=2) + "\n")
    # Fixed names only: nothing read from an evidence file is printed.
    if result["missing_inputs"]:
        print("Missing inputs: " + ", ".join(result["missing_inputs"]))
    if result["failed_checks"]:
        print("Failed checks: " + ", ".join(result["failed_checks"]))
    print("Invoice mail acceptance: " + result["status"])
    raise SystemExit(0 if result["status"] == "passed" else 1)


if __name__ == "__main__":
    main()
