"""Read-only post-run inventory and Admin Activity audit; never bulk deletes."""
import argparse
import datetime as dt
import json
from pathlib import Path
import re
import sys
import time

from provision_drill_sa import SA
from restore_drill import PREFIX, PROJECT, CommandTimeout, DrillError, context, gc, iso, obj, require, timestamp, utcnow, write


def destination(entry):
    payload = entry.get("protoPayload", {})
    request = payload.get("request")
    request = {} if request is None else request
    require(isinstance(request, dict), "audit_request_invalid")
    body = request.get("body", request)
    body = {} if body is None else body
    require(isinstance(body, dict), "audit_request_invalid")
    if payload.get("methodName") == "cloudsql.instances.clone":
        return body.get("cloneContext", {}).get("destinationInstanceName")
    require(payload.get("methodName") == "cloudsql.instances.create", "audit_method_invalid")
    names = []
    if body.get("name") is not None:
        names.append(body["name"])
    # Create permission checks can omit request and operation. Only the
    # granted create authorization identifies the NEW instance; resourceName
    # and authorization.resource may identify the project/source instead.
    authorizations = payload.get("authorizationInfo", [])
    require(isinstance(authorizations, list), "audit_authorization_invalid")
    for authorization in authorizations:
        require(isinstance(authorization, dict), "audit_authorization_invalid")
        if authorization.get("permission") != "cloudsql.instances.create" or authorization.get("granted") is not True:
            continue
        attributes = authorization.get("resourceAttributes", {})
        require(isinstance(attributes, dict), "audit_create_resource_invalid")
        resource = attributes.get("name")
        require(attributes.get("service") == "sqladmin.googleapis.com" and isinstance(resource, str), "audit_create_resource_invalid")
        match = re.fullmatch(r"projects/([^/]+)/instances/([a-z][a-z0-9-]*)", resource)
        require(match is not None and match[1] == PROJECT, "audit_create_resource_invalid")
        names.append(match[2])
    if not names:
        return None
    require(all(isinstance(name, str) and name for name in names), "audit_destination_or_identity_missing")
    require(len(set(names)) == 1, "audit_create_destination_conflict")
    labels = entry.get("resource", {}).get("labels", {})
    if "database_id" in labels:
        require(labels["database_id"] == f"{PROJECT}:{names[0]}", "audit_create_database_id_conflict")
    return names[0]


def sweep(target, evidence_file, output):
    evidence = context(target)
    evidence["status"] = "sweep_failed"
    evidence["audit_window_end"] = iso(utcnow())
    write(output, evidence)
    try:
        has_prior = Path(evidence_file).exists()
        prior = obj(Path(evidence_file).read_text()) if has_prior else {}
        for key in ("target", "candidate_sha", "run_url", "run_attempt"):
            require(not has_prior or prior.get(key) == evidence[key], "sweep_evidence_mismatch")
        # Defer the base check until after the inventory and Admin Activity
        # scan. A mismatched restore receipt cannot certify this sweep, but
        # must not suppress the safety audit on an uncertain cleanup.
        base_matches = not has_prior or prior.get("base_sha") == evidence["base_sha"]
        # Include the whole restore/cleanup duration, plus a short clock/dispatch
        # margin. If restore never began, inspect the preflight margin instead.
        started = timestamp(prior.get("started_at") if has_prior else evidence["started_at"])
        require(dt.timedelta(0) <= timestamp(evidence["audit_window_end"]) - started <= dt.timedelta(minutes=95), "invalid_sweep_run_window")
        evidence["audit_window_start"] = iso(started - dt.timedelta(minutes=15))
        instances = obj(gc("sql", "instances", "list"))
        require(isinstance(instances, list), "inventory_missing")
        require(all(isinstance(i.get("name"), str) for i in instances), "inventory_name_missing")
        evidence["remaining_drill_instances"] = sorted(i["name"] for i in instances if i["name"].startswith(PREFIX))
        # Admin Activity is read-only and includes clone request destinations.
        # A full page could hide events; never call a truncated scan clean.
        query = (f'log_id("cloudaudit.googleapis.com/activity") protoPayload.serviceName="cloudsql.googleapis.com" '
                 f'protoPayload.authenticationInfo.principalEmail="{SA}" '
                 '(protoPayload.methodName="cloudsql.instances.clone" OR protoPayload.methodName="cloudsql.instances.create") '
                 f'timestamp>="{evidence["audit_window_start"]}" timestamp<="{evidence["audit_window_end"]}"')
        records = []
        evidence["audit_read_attempts"] = []
        for attempt in range(4):
            # 90s inventory + 4*25s reads + 3*20s waits fits the 5m step.
            # Timeout output may contain raw payloads; only record the outcome.
            try:
                records = obj(gc("logging", "read", query, "--limit=1000", "--order=asc", timeout=25))
            except CommandTimeout:
                evidence["audit_read_attempts"].append("timeout")
                require(attempt < 3, "audit_read_timeout")
                time.sleep(20)
                continue
            evidence["audit_read_attempts"].append("read")
            require(isinstance(records, list) and len(records) < 1000, "audit_missing_or_truncated")
            if not prior.get("clone_operation_id") or any(destination(r) == target for r in records):
                break
            if attempt < 3:
                time.sleep(20)  # Hosted only; allow Admin Activity ingestion.
        safe = []
        for record in records:
            name = destination(record)
            # LRO completion records can omit the request. Correlate them to
            # the first entry by operation ID; never infer a destination from
            # the source resourceName or silently discard an unknown record.
            if not name and record["protoPayload"]["methodName"] == "cloudsql.instances.clone" and record.get("operation", {}).get("last") is True:
                operation_id = record["operation"].get("id")
                matches = [r for r in records if operation_id and r.get("protoPayload", {}).get("methodName") == "cloudsql.instances.clone" and r.get("operation", {}).get("id") == operation_id and destination(r)]
                require(len({destination(r) for r in matches}) == 1, "audit_completion_uncorrelated")
                name = destination(matches[0])
            require(isinstance(name, str) and name and record.get("insertId") and record.get("timestamp"), "audit_destination_or_identity_missing")
            safe.append({"destination": name, "insert_id": record["insertId"], "timestamp": record["timestamp"],
                         "method": record["protoPayload"]["methodName"]})
        evidence["create_audit_records"] = safe
        evidence["unexpected_destinations"] = sorted({r["destination"] for r in safe if not r["destination"].startswith(PREFIX)})
        # Lost clone response still requires the inventory; a known accepted
        # operation additionally needs an audit entry, never an empty fake pass.
        require(not prior.get("clone_operation_id") or any(r["destination"] == target for r in safe), "own_clone_audit_not_observed")
        require(not evidence["remaining_drill_instances"], "drill_instances_remain")
        require(not evidence["unexpected_destinations"], "non_drill_create_by_drill_sa")
        require(base_matches, "sweep_base_mismatch")
        evidence["status"] = "sweep_passed"
    except (DrillError, OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        evidence["failure_code"] = str(error) if isinstance(error, DrillError) else "invalid_sweep_response"
    finally:
        evidence["finished_at"] = iso(utcnow())
        write(output, evidence)
    # Names only, never raw audit payloads/credentials. No automatic deletion of
    # a foreign instance: operator must investigate exact IDs in the artifact.
    print(json.dumps({k: evidence.get(k, []) for k in ("remaining_drill_instances", "unexpected_destinations")}))
    require(evidence["status"] == "sweep_passed", "sweep_failed_operator_inspection_required")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", required=True)
    parser.add_argument("--evidence", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        sweep(args.target, args.evidence, args.output)
        return 0
    except (DrillError, OSError, ValueError, TypeError, KeyError, AttributeError):
        print("Post-run sweep failed; inspect sanitized sweep artifact and exact resource IDs.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
