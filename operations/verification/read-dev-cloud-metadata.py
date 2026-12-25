#!/usr/bin/env python3
"""Read-only, fixed-inventory shared-dev metadata. Never invoke product endpoints.

Default mode reads the deployed Cloud Run services, the migration job, its log
markers and the Cloud SQL region. A failed Cloud Run read fails the whole
snapshot; a denied log or Cloud SQL read is recorded as pending.

--compare-exposure is offline: it compares a collected snapshot with
deploy-dev.yml and a `gh variable list --json name,value,updatedAt` export,
because the collecting job is not given the GitHub variables.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

PROJECT = "drts-dev-devcc-20260825"
REGION = "us-central1"
RUNTIME = f"drts-dev-runtime@{PROJECT}.iam.gserviceaccount.com"
SCANNER_IDENTITY = f"drts-dev-artifact-scanner@{PROJECT}.iam.gserviceaccount.com"
DEPLOYER = f"github-actions-deployer@{PROJECT}.iam.gserviceaccount.com"
# Fixed read inventory; deploy_rules() rejects any drift from deploy-dev.yml.
DEPLOYED_SERVICES = (
    "drts-dev-api", "drts-dev-platform-admin-web", "drts-dev-ops-console-web",
    "drts-dev-fleet-partner-portal-web", "drts-dev-tenant-console-web",
    "drts-dev-bank-console-web", "drts-dev-enterprise-dispatch-web",
    "drts-channel-partner-portal-web", "drts-dev-passenger-app-web",
    "drts-dev-agency-portal-web", "drts-dev-partner-booking-web",
    "drts-dev-referral-embed-web", "drts-dev-voice-media-worker",
)
SCANNER = "drts-dev-scanner"
SERVICES = (*DEPLOYED_SERVICES, SCANNER)
MIGRATION_JOB = "drts-dev-migrate"
TRACKED_MIGRATION = "V0148"
LOG_LOOKBACK_DAYS = 30
CLOUD_SQL_INSTANCE = "drts-dev-db"
REGISTRY = f"us-central1-docker.pkg.dev/{PROJECT}/drts/"
DEPLOY_WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/deploy-dev.yml"
SCHEMA = "dev-readonly-cloud-metadata-v2"
PUBLIC_MEMBERS = ("allUsers", "allAuthenticatedUsers")
ERROR_CODES = re.compile(
    r"\b(?:PERMISSION_DENIED|IAM_PERMISSION_DENIED|UNAUTHENTICATED|NOT_AUTHORIZED|"
    r"ACCESS_TOKEN_SCOPE_INSUFFICIENT|SERVICE_DISABLED|NOT_FOUND|INVALID_ARGUMENT|"
    r"RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|HTTPError [1-5][0-9]{2})\b")
PROVIDERS = {
    "DOCUMENT_ARTIFACT_STORAGE_PROVIDER": "gcs",
    "DOCUMENT_ARTIFACT_GCS_BUCKET": PROJECT + "-document-artifacts",
    "REMITTANCE_PROOF_STORAGE_PROVIDER": "gcs",
    "REMITTANCE_PROOF_GCS_BUCKET": PROJECT + "-remittance-proofs",
    "REMITTANCE_PROOF_SCANNER_PROVIDER": "cloud-run-clamd",
    "REMITTANCE_PROOF_SCANNER_TIMEOUT_MS": "60000",
}
SCANNER_ENV = {
    "CLAMD_HOST": "127.0.0.1", "CLAMD_PORT": "3310",
    "CLAMAV_READY_MARKER": "/var/run/clamav-ready/ready",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def full_sha(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value),
            "Expected immutable full SHA")
    return value


class ReadFailure(ValueError):
    """A gcloud read that failed; carries only allow-listed error codes."""

    def __init__(self, label, codes):
        super().__init__(f"Control-plane read failed: {label} [{', '.join(codes)}]")
        self.codes = codes


def gcloud_json(label, arguments, timeout=30):
    try:
        result = subprocess.run(["gcloud", *arguments, "--quiet"], capture_output=True,
                                text=True, timeout=timeout, check=True)
    except subprocess.CalledProcessError as error:
        # Never persist raw stderr, command credentials or untrusted output.
        found = sorted({code.replace("HTTPError ", "HTTP_")
                        for code in ERROR_CODES.findall(error.stderr or "")})
        raise ReadFailure(label, found or [f"GCLOUD_EXIT_{error.returncode}"]) from None
    except subprocess.TimeoutExpired:
        raise ReadFailure(label, ["TIMEOUT"]) from None
    except (subprocess.SubprocessError, OSError):
        raise ReadFailure(label, ["GCLOUD_UNAVAILABLE"]) from None
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise ReadFailure(label, ["MALFORMED_RESPONSE"]) from None


def read_json(service, verb, revision=None):
    require(service in SERVICES and verb in ("describe", "get-iam-policy"),
            "Read command is outside fixed inventory")
    if revision is not None:
        require(verb == "describe" and isinstance(revision, str) and
                re.fullmatch(re.escape(service) + r"-[0-9]{5}-[a-z0-9]{3}", revision),
                "Revision read is outside fixed service namespace")
    value = gcloud_json(f"{service} {verb}", [
        "run", "revisions" if revision is not None else "services",
        verb, revision if revision is not None else service, "--project", PROJECT,
        "--region", REGION, "--format=json"])
    require(isinstance(value, dict), "Control-plane response must be an object")
    return value


def deploy_rules(text):
    """Reviewed identity, image and exposure of every service deploy-dev.yml deploys."""
    names = dict(re.findall(
        r'assert_exact_active_service [a-z-]+ "\$([a-z_]+)_service" "([a-z0-9-]+)"', text))
    names.update(re.findall(
        r'if \[\[ "\$(voice_media_worker)_service" != "([a-z0-9-]+)" \]\]', text))
    variables = {key: (variable, default) for key, variable, default in re.findall(
        r'\b([a-z_]+)_exposure_flag="\$\(exposure_flag "\$\{([A-Z_]+):-\}" (true|false)\)"', text)}
    output = r"\$\{\{ needs\.prepare\.outputs\."
    rules = {}
    for step in re.split(r"\n      - name: ", text):
        if not step.startswith("Deploy — "):
            continue
        # The API step can first release obsolete secrets; its last command is the deploy.
        target = None
        for target in re.finditer(
                r'deploy-cloud-run-service\.sh "' + output + r'([a-z_]+)_service \}\}"', step):
            pass
        image = re.search(r'IMAGE="' + output + r'registry \}\}/([a-z-]+):'
                          r'\$\{\{ needs\.build-push\.outputs\.image_tag \}\}"', step)
        require(target and image and target[1] in names, "Unrecognized deploy step in deploy-dev.yml")
        # Only the backslash-continued command; later YAML comments may name flags too.
        command = re.match(r"(?:[^\n]*\\\n)*[^\n]*", step[target.start():])[0]
        require(re.search(r'--service-account "' + output + r'runtime_service_account \}\}"', command),
                "Unrecognized service identity in deploy-dev.yml")
        ingress = re.search(r"--ingress ([a-z-]+)", command)
        flag = re.search(output + r"([a-z_]+)_exposure_flag \}\}", command)
        literal = re.search(r"--(no-)?allow-unauthenticated\b", command)
        require(ingress and bool(flag) != bool(literal), "Unrecognized exposure in deploy-dev.yml")
        rule = {"image": image[1], "ingress": ingress[1]}
        if flag:
            require(flag[1] in variables, "Exposure flag has no reviewed variable")
            rule["variable"], rule["default"] = variables[flag[1]]
        else:
            rule["literal"] = "restricted" if literal[1] else "public"
        rules[names[target[1]]] = rule
    require(set(rules) == set(DEPLOYED_SERVICES), "Fixed inventory differs from deploy-dev.yml")
    return rules


def member_label(member):
    """Keep reviewed service identities; never export people or project numbers."""
    if member in (*PUBLIC_MEMBERS, "serviceAccount:" + RUNTIME, "serviceAccount:" + DEPLOYER,
                  "serviceAccount:" + SCANNER_IDENTITY):
        return member
    if re.fullmatch(r"serviceAccount:service-[0-9]+@gcp-sa-iap\.iam\.gserviceaccount\.com", member):
        return "serviceAccount:cloud-iap-service-agent"
    kind = member.split(":", 1)[0]
    known = ("user", "group", "domain", "serviceAccount", "principal", "principalSet", "deleted")
    return (kind if kind in known else "other") + ":unlisted"


def exposure_view(value, policy, rule):
    """Actual exposure, compared only with what deploy-dev.yml fixes by itself."""
    annotations = value.get("metadata", {}).get("annotations", {})
    public_roles = sorted({row["role"] for row in policy if "allUsers" in row["members"]})
    if public_roles or annotations.get("run.googleapis.com/invoker-iam-disabled") == "true":
        access = "public"
    elif any("allAuthenticatedUsers" in row["members"] for row in policy):
        access = "any-google-account"
    else:
        access = "restricted"
    ingress = annotations.get("run.googleapis.com/ingress")
    if ingress not in ("all", "internal", "internal-and-cloud-load-balancing"):
        ingress = "not-reported" if ingress is None else "unrecognized"
    view = {"access": access, "public_roles": public_roles,
            "invoker_iam_check_disabled":
                annotations.get("run.googleapis.com/invoker-iam-disabled") == "true",
            "ingress": ingress,
            "iap_enabled": annotations.get("run.googleapis.com/iap-enabled") == "true",
            "deploy_rule": {k: rule[k] for k in ("variable", "default", "literal", "ingress") if k in rule}}
    view["expected_access"] = rule.get("literal")
    view["comparison"] = compare_access(view, view["expected_access"])
    return view


def compare_access(view, expected):
    if (view["access"] == "any-google-account" or view["invoker_iam_check_disabled"] or
            set(view["public_roles"]) - {"roles/run.invoker"} or
            view["ingress"] not in (view["deploy_rule"]["ingress"], "not-reported") or
            expected is not None and view["access"] != expected):
        return "difference"
    return "pending" if expected is None or view["ingress"] == "not-reported" else "match"


def exposure_summary(services):
    result = {state: [n for n in DEPLOYED_SERVICES if services[n]["comparison"] == state]
              for state in ("difference", "pending", "match")}
    status = next((state for state in ("difference", "pending") if result[state]), "match")
    return {"status": status, "services": result}


def bindings(policy):
    rows = policy.get("bindings", [])
    require(isinstance(rows, list), "Invalid IAM bindings")
    result = []
    for row in rows:
        require(isinstance(row, dict) and isinstance(row.get("role"), str)
                and isinstance(row.get("members"), list)
                and all(isinstance(m, str) for m in row["members"]), "Invalid IAM binding")
        require(not row.get("condition"), "Unexpected conditional binding")
        result.append({"role": row["role"], "members": sorted(row["members"])})
    return sorted(result, key=lambda x: (x["role"], x["members"]))


def service_view(name, value):
    require(value.get("metadata", {}).get("name") == name, "Wrong service response")
    status = value.get("status", {})
    require(any(c.get("type") == "Ready" and c.get("status") == "True"
                for c in status.get("conditions", [])), "Service is not Ready")
    revision = status.get("latestReadyRevisionName")
    require(isinstance(revision, str) and
            re.fullmatch(re.escape(name) + r"-[0-9]{5}-[a-z0-9]{3}", revision)
            and revision == status.get("latestCreatedRevisionName"), "Revision is not fully ready")
    traffic = status.get("traffic", [])
    require(traffic and all(t.get("revisionName") == revision for t in traffic)
            and all(type(t.get("percent")) is int for t in traffic)
            and sum(t["percent"] for t in traffic) == 100, "Traffic is not fully on ready revision")
    template = value.get("spec", {}).get("template", {})
    spec = template.get("spec", {})
    expected_identity = SCANNER_IDENTITY if name == SCANNER else RUNTIME
    require(spec.get("serviceAccountName") == expected_identity, "Unexpected service identity")
    containers = spec.get("containers", [])
    names = [c.get("name", str(i)) for i, c in enumerate(containers)]
    require(len(containers) == (2 if name == SCANNER else 1) and
            len(set(names)) == len(names) and
            all("name" not in c or isinstance(c["name"], str) and
                re.fullmatch(r"[a-z][a-z0-9-]{0,62}", c["name"]) for c in containers),
            "Service container inventory mismatch")
    require(containers and all(isinstance(c.get("image"), str) and
            re.fullmatch(r"us-central1-docker\.pkg\.dev/" + PROJECT +
                         r"/drts/[a-z0-9-]+(?:@sha256:[0-9a-f]{64}|:[a-zA-Z0-9_.-]+)", c["image"])
            for c in containers), "Requested image is outside current project")
    return {"service": name, "ready_revision": revision, "identity": expected_identity,
            "traffic": [{"revision": t["revisionName"], "percent": t["percent"]} for t in traffic],
            "implicit_single_container": len(containers) == 1 and "name" not in containers[0],
            "requested_images": {c.get("name", str(i)): c["image"] for i, c in enumerate(containers)}}


def revision_images(view, value):
    metadata = value.get("metadata", {})
    require(metadata.get("name") == view["ready_revision"] and
            metadata.get("labels", {}).get("serving.knative.dev/service") == view["service"],
            "Revision service linkage mismatch")
    status = value.get("status", {})
    require(any(c.get("type") == "Ready" and c.get("status") == "True"
                for c in status.get("conditions", [])), "Revision is not Ready")
    spec = value.get("spec", {})
    require(spec.get("serviceAccountName") == view["identity"], "Revision identity mismatch")
    containers = spec.get("containers", [])
    names = [c.get("name", str(i)) for i, c in enumerate(containers)]
    implicit = view["implicit_single_container"]
    require(len(names) == len(set(names)) and
            all("name" not in c or isinstance(c["name"], str) and
                re.fullmatch(r"[a-z][a-z0-9-]{0,62}", c["name"]) for c in containers) and
            ((implicit and len(names) == 1 and set(view["requested_images"]) == {"0"}) or
             (not implicit and set(names) == set(view["requested_images"]))),
            "Revision container inventory mismatch")
    # Cloud Run synthesizes a revision name for an unnamed singleton service.
    # Only that unambiguous positional case maps to service index0; named/multi
    # inventories and status digest names remain exact, never fuzzy aliases.
    service_names = ["0"] if implicit else names
    statuses = status.get("containerStatuses")
    resolved = {}
    if statuses is not None:
        require(isinstance(statuses, list) and len(statuses) == len(names) and
                len({c.get("name") for c in statuses}) == len(names) and
                {c.get("name") for c in statuses} == set(names), "Partial revision container digest inventory")
        resolved = {c["name"]: c.get("imageDigest") for c in statuses}
    images = {}
    for i, container in enumerate(containers):
        name = service_names[i]
        requested = view["requested_images"][name]
        repository = re.split(r"[@:]", requested, maxsplit=1)[0]
        revision_reference = container.get("image")
        require(isinstance(revision_reference, str) and
                re.split(r"[@:]", revision_reference, maxsplit=1)[0] == repository and
                (revision_reference == requested or
                 re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", revision_reference)),
                "Revision requested image mismatch")
        # Multi-container revisions may expose digests in the actual revision's
        # immutable container references instead of the legacy primary status field.
        fallback = status.get("imageDigest") if i == 0 else revision_reference
        if i == 0 and fallback is None and len(containers) > 1:
            fallback = revision_reference
        digest = resolved.get(names[i], fallback)
        if i == 0 and resolved and status.get("imageDigest") is not None:
            require(digest == status["imageDigest"], "Conflicting revision digests")
        require(isinstance(digest, str) and
                re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", digest),
                "Revision image is not a current-project immutable digest")
        if "@sha256:" in revision_reference:
            require(digest == revision_reference, "Revision resolved digest mismatch")
        if "@sha256:" in requested:
            require(digest == requested, "Service requested digest differs from ready revision")
        images[name] = digest
    return images


def runtime_source(name, value, rule, expected_sha):
    """Bind one deployed service to the expected release; returns its environment."""
    container = value["spec"]["template"]["spec"]["containers"][0]
    env = {e["name"]: e.get("value") for e in container.get("env", [])}
    require(env.get("DRTS_CANDIDATE_SHA") == expected_sha,
            f"Runtime source differs from expected prior source: {name}")
    repository, separator, reference = re.fullmatch(
        r"([^@:]+)(@sha256:|:)(.+)", container["image"]).groups()
    require(repository == REGISTRY + rule["image"], f"Unexpected image repository: {name}")
    require(separator != ":" or release_tag(reference, expected_sha),
            f"Requested image tag differs from expected release: {name}")
    return env


def release_tag(tag, expected_sha):
    # deploy-dev.yml tags with `git rev-parse --short=12`, which may lengthen.
    return len(tag) >= 12 and expected_sha.startswith(tag)


def timestamp(value):
    return value if isinstance(value, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z", value) else None


def migration_image(spec):
    containers = spec.get("containers", [])
    require(len(containers) == 1 and isinstance(containers[0].get("image"), str) and
            re.fullmatch(re.escape(REGISTRY) + r"migrate(?:@sha256:[0-9a-f]{64}|:[a-zA-Z0-9_.-]+)",
                         containers[0]["image"]), "Unexpected migration image")
    require(spec.get("serviceAccountName") == RUNTIME, "Unexpected migration job identity")
    return containers[0]["image"]


def execution_view(value):
    metadata, status = value.get("metadata", {}), value.get("status", {})
    name = metadata.get("name")
    require(isinstance(name, str) and re.fullmatch(MIGRATION_JOB + r"-[a-z0-9]{5}", name) and
            metadata.get("labels", {}).get("run.googleapis.com/job", MIGRATION_JOB) == MIGRATION_JOB,
            "Execution is outside the fixed migration job")
    try:
        image = migration_image(value.get("spec", {}).get("template", {}).get("spec", {}))
    except ValueError:
        image = None  # An unrecognized older execution can never be bound to a release.
    completed = [c.get("status") for c in status.get("conditions", []) if c.get("type") == "Completed"]
    return {"name": name, "created_at": timestamp(metadata.get("creationTimestamp")),
            "completed_at": timestamp(status.get("completionTime")),
            "result": {"True": "succeeded", "False": "failed"}.get(
                completed[0] if len(completed) == 1 else None, "unfinished"),
            "image": image,
            "job_generation": metadata.get("labels", {}).get("run.googleapis.com/jobGeneration")}


def read_migration_job(expected_sha):
    """Cloud Run part of the migration readback; any read failure is fatal."""
    scope = ["--project", PROJECT, "--region", REGION, "--format=json"]
    job = gcloud_json(f"{MIGRATION_JOB} describe",
                      ["run", "jobs", "describe", MIGRATION_JOB, *scope])
    require(isinstance(job, dict) and job.get("metadata", {}).get("name") == MIGRATION_JOB,
            "Wrong migration job response")
    image = migration_image(job.get("spec", {}).get("template", {}).get("spec", {})
                            .get("template", {}).get("spec", {}))
    rows = gcloud_json(f"{MIGRATION_JOB} executions list",
                       ["run", "jobs", "executions", "list", "--job", MIGRATION_JOB,
                        "--limit", "50", *scope])
    require(isinstance(rows, list) and all(isinstance(row, dict) for row in rows),
            "Execution response must be a list of objects")
    executions = [execution_view(row) for row in rows]

    def released(reference):
        return bool(reference) and "@" not in reference and release_tag(
            reference.rsplit(":", 1)[1], expected_sha)

    # An execution may store the resolved digest instead of the requested tag;
    # then only one created from the job generation that requests this release counts.
    generation = str(job["metadata"].get("generation"))
    matches = [e for e in executions if released(e["image"]) or
               "@" in (e["image"] or "") and released(image) and e["job_generation"] == generation]
    matches.sort(key=lambda e: e["created_at"] or "", reverse=True)
    view = {"job": MIGRATION_JOB, "identity": RUNTIME, "requested_image": image,
            "executions_read": len(executions), "target_executions": matches}
    view["status"] = matches[0]["result"] if matches else "pending"
    if not matches:
        view["pending_reason"] = "No retained execution is bound to the expected release"
    return view


VERSION = r"(V[0-9]{4}[A-Z]?)"
LOG_MARKERS = (
    ("apply", re.compile(r"\[apply\] " + VERSION + r"__\w+\.sql")),
    ("ok", re.compile(r"\[ok\] " + VERSION + r"__\w+\.sql")),
    ("skip", re.compile(r"\[skip\] " + VERSION + r" already applied")),
    ("error", re.compile(r"\[error\] migration failed while applying " + VERSION + r" .*", re.DOTALL)),
    ("error", re.compile(r"\[error\] migration runner exited before ()", re.DOTALL)),
    ("done", re.compile(r"\[done\] migrations applied from infra/migrations()")),
)


def migration_events(rows):
    """Reduce log rows to db-apply.sh markers; message text never leaves this function."""
    require(isinstance(rows, list), "Logging response is not a list")
    events = []
    for row in rows:
        resource, labels = row.get("resource") or {}, row.get("labels") or {}
        execution = labels.get("run.googleapis.com/execution_name")
        require(resource.get("type") == "cloud_run_job" and
                (resource.get("labels") or {}).get("job_name") == MIGRATION_JOB and
                isinstance(execution, str) and re.fullmatch(MIGRATION_JOB + r"-[a-z0-9]{5}", execution),
                "Logging row is outside the migration job")
        text = row.get("textPayload")
        for marker, pattern in LOG_MARKERS:
            match = isinstance(text, str) and pattern.match(text.strip())
            if match:
                events.append({"marker": marker, "version": match[1] or None,
                               "execution": execution, "at": timestamp(row.get("timestamp"))})
                break
    return sorted(events, key=lambda e: e["at"] or "")


def read_log(query, limit):
    rows = gcloud_json("migration log", [
        "logging", "read", f'resource.type="cloud_run_job" AND resource.labels.job_name="{MIGRATION_JOB}" '
        f"AND {query}", "--project", PROJECT, "--limit", str(limit), "--format=json"], timeout=90)
    try:
        return migration_events(rows), len(rows) == limit
    except (ValueError, AttributeError, TypeError):
        raise ReadFailure("migration log", ["MALFORMED_RESPONSE"]) from None


def read_migration_log(target, now):
    """Supplementary evidence: a denied or unreadable log is pending, never a pass."""
    since = (now - datetime.timedelta(days=LOG_LOOKBACK_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    result = {"read": "ok", "error_codes": [], "since": since}
    tracked = {"version": TRACKED_MIGRATION, "status": "pending"}
    try:
        history, truncated = read_log(f'timestamp>="{since}" AND textPayload:"{TRACKED_MIGRATION}"', 500)
        history = [e for e in history if e["version"] == TRACKED_MIGRATION]
        tracked["applied_by"] = [e for e in history if e["marker"] == "ok"]
        tracked["history_truncated"] = truncated
        if tracked["applied_by"]:
            tracked["status"] = "applied"
        if target is not None:
            events, truncated = read_log(
                f'labels."run.googleapis.com/execution_name"="{target["name"]}" AND timestamp>="{since}" AND '
                'textPayload:("[apply]" OR "[ok]" OR "[skip]" OR "[error]" OR "[done]")', 1000)
            versions = {marker: sorted({e["version"] for e in events
                                        if e["marker"] == marker and e["version"]})
                        for marker in ("ok", "skip", "error")}
            result["target_execution"] = {
                "name": target["name"], "newly_applied": versions["ok"],
                "already_applied_count": len(versions["skip"]), "failed": versions["error"],
                "error_marker": any(e["marker"] == "error" for e in events),
                "finished_marker": any(e["marker"] == "done" for e in events),
                "highest_version": max(versions["ok"] + versions["skip"], default=None),
                "truncated": truncated}
            # `[skip]` is printed only when admin.schema_migrations already holds this version.
            confirmed = [e for e in events if e["version"] == TRACKED_MIGRATION and
                         e["marker"] in ("ok", "skip")]
            tracked["target_record"] = confirmed[-1] if confirmed else None
            if confirmed:
                tracked["status"] = "applied"
            elif TRACKED_MIGRATION in versions["error"] and not tracked["applied_by"]:
                tracked["status"] = "failed"
    except ReadFailure as error:
        result = {"read": "pending", "error_codes": error.codes, "since": since}
        tracked = {"version": TRACKED_MIGRATION, "status": "pending"}
    result["tracked_migration"] = tracked
    return result


def read_cloud_sql():
    """Name, region and state only; a denied read is pending."""
    try:
        value = gcloud_json("Cloud SQL describe", [
            "sql", "instances", "describe", CLOUD_SQL_INSTANCE, "--project", PROJECT,
            "--format=json(name,region,state)"])
        if not (isinstance(value, dict) and value.get("name") == CLOUD_SQL_INSTANCE and
                re.fullmatch(r"[a-z]+-[a-z]+[0-9]+", str(value.get("region"))) and
                re.fullmatch(r"[A-Z_]+", str(value.get("state")))):
            raise ReadFailure("Cloud SQL describe", ["MALFORMED_RESPONSE"])
    except ReadFailure as error:
        return {"read": "pending", "error_codes": error.codes}
    return {"read": "ok", "error_codes": [], "name": value["name"],
            "region": value["region"], "state": value["state"]}


def hosted_run():
    """Bind the snapshot to its GitHub run, job key and attempt; null outside Actions."""
    result = {}
    for key, name, pattern in (
            ("run_id", "GITHUB_RUN_ID", r"[0-9]+"), ("run_attempt", "GITHUB_RUN_ATTEMPT", r"[0-9]+"),
            ("job", "GITHUB_JOB", r"[a-z0-9_-]+"), ("workflow_sha", "GITHUB_SHA", r"[0-9a-f]{40}")):
        value = os.environ.get(name, "")
        result[key] = value if re.fullmatch(pattern, value) else None
    return result


def collect(expected_runtime_sha, definition_sha):
    full_sha(expected_runtime_sha)
    full_sha(definition_sha)
    require(os.environ.get("DEV_GCP_PROJECT_ID") == PROJECT and
            os.environ.get("DEV_GCP_REGION") == REGION, "Unexpected live target variables")
    workflow = DEPLOY_WORKFLOW.read_bytes()
    rules = deploy_rules(workflow.decode())
    started = datetime.datetime.now(datetime.timezone.utc)
    snapshots = {}
    raw = {}
    for name in SERVICES:
        value = read_json(name, "describe")
        policy = bindings(read_json(name, "get-iam-policy"))
        view = service_view(name, value)
        if name == SCANNER:
            require(policy == [{"role": "roles/run.invoker", "members": sorted([
                "serviceAccount:" + RUNTIME, "serviceAccount:" + DEPLOYER])}],
                    "Scanner invokers changed")
        else:
            env = runtime_source(name, value, rules[name], expected_runtime_sha)
            if name == "drts-dev-api":
                api_env = env
            view["runtime_sha"] = expected_runtime_sha
            view["exposure"] = exposure_view(value, policy, rules[name])
        view["images"] = revision_images(view, read_json(name, "describe", view["ready_revision"]))
        view["bindings"] = [{"role": row["role"], "members": sorted(map(member_label, row["members"]))}
                            for row in policy]
        snapshots[name] = view
        raw[name] = value
    env = api_env
    require(all(env.get(k) == v for k, v in PROVIDERS.items()), "Artifact providers differ from approved settings")
    scanner = raw[SCANNER]
    require(env.get("REMITTANCE_PROOF_SCANNER_URL") == scanner["status"].get("url")
            and re.fullmatch(r"https://drts-dev-scanner-[a-z0-9-]+\.a\.run\.app",
                             env.get("REMITTANCE_PROOF_SCANNER_URL", "")), "Scanner URL mismatch")
    template = scanner["spec"]["template"]
    spec = template["spec"]
    annotations = template.get("metadata", {}).get("annotations", {})
    require(annotations.get("autoscaling.knative.dev/minScale", "0") == "0" and
            annotations.get("autoscaling.knative.dev/maxScale") == "1" and
            spec.get("containerConcurrency") == 1, "Scanner scale/concurrency changed")
    allowed_annotations = {"autoscaling.knative.dev/minScale", "autoscaling.knative.dev/maxScale",
                           "run.googleapis.com/client-name", "run.googleapis.com/client-version",
                           "run.googleapis.com/cpu-throttling", "run.googleapis.com/startup-cpu-boost"}
    require(set(annotations) <= allowed_annotations, "Unknown scanner annotations")
    containers = {c.get("name"): c for c in spec["containers"]}
    require(set(containers) == {"gateway", "clamd"}, "Scanner container inventory changed")
    for name, container in containers.items():
        require(not container.get("command") and not container.get("args"), "Scanner command override")
        entries = container.get("env", [])
        require(all(set(e) == {"name", "value"} for e in entries), "Scanner secret or unexpected environment shape")
        actual = {e["name"]: e["value"] for e in entries}
        require(len(actual) == len(entries) and actual == (SCANNER_ENV if name == "gateway" else {}),
                "Scanner fault, nonce, freshness or unknown environment override")
    safe_spec = scanner["spec"]
    # Setting names only: values were compared above and are not exported.
    snapshots["drts-dev-api"]["approved_settings_verified"] = sorted(
        [*PROVIDERS, "REMITTANCE_PROOF_SCANNER_URL"])
    # Full spec hash permits exact comparison without publishing arbitrary raw fields.
    snapshots[SCANNER]["spec_sha256"] = hashlib.sha256(
        json.dumps(safe_spec, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    snapshots[SCANNER]["approved_settings_verified"] = sorted(SCANNER_ENV)
    migration = read_migration_job(expected_runtime_sha)
    target = migration["target_executions"][0] if migration["target_executions"] else None
    migration["log"] = read_migration_log(target, started)
    exposure = exposure_summary({n: snapshots[n]["exposure"] for n in DEPLOYED_SERVICES})
    return {"schema": SCHEMA, "started_at": started.isoformat(),
            "observed_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "definition_sha": definition_sha, "expected_runtime_sha": expected_runtime_sha,
            "hosted_run": hosted_run(),
            "deploy_workflow_sha256": hashlib.sha256(workflow).hexdigest(),
            "project": PROJECT, "region": REGION, "services": snapshots,
            "exposure_comparison": {**exposure, "github_variables": "not available to this job"},
            "migration": migration, "cloud_sql": read_cloud_sql(),
            "product_http_invocations": 0, "mutations": 0, "product_acceptance": False}


def flag_access(value, default):
    """Same normalization as exposure_flag() in deploy-dev.yml."""
    normalized = (value or default).lower()
    require(normalized in ("true", "1", "yes", "y", "false", "0", "no", "n"),
            "Exposure variable is not a boolean")
    return "public" if normalized in ("true", "1", "yes", "y") else "restricted"


def compare_exposure(snapshot_bytes, variables):
    """Offline comparison of actual exposure with deploy-dev.yml and GitHub variables."""
    snapshot = json.loads(snapshot_bytes)
    workflow = DEPLOY_WORKFLOW.read_bytes()
    require(snapshot.get("schema") == SCHEMA and set(snapshot["services"]) == set(SERVICES),
            "Snapshot is not a complete fixed-inventory readback")
    require(snapshot.get("deploy_workflow_sha256") == hashlib.sha256(workflow).hexdigest(),
            "Snapshot used a different deploy-dev.yml")
    require(isinstance(variables, list) and
            all(isinstance(v, dict) and isinstance(v.get("name"), str) for v in variables),
            "Variable export must be a list")
    exported = {v["name"]: v for v in variables}
    # A truncated or foreign export must not silently turn into defaults.
    require(exported.get("DEV_GCP_PROJECT_ID", {}).get("value") == PROJECT,
            "Variable export is not from the shared-dev repository")
    services = {}
    for name, rule in deploy_rules(workflow.decode()).items():
        actual = recorded_exposure(snapshot, name, rule)
        if "variable" in rule:
            entry = exported.get(rule["variable"], {})
            expected = flag_access(entry.get("value"), rule["default"])
            source = {"variable": rule["variable"], "variable_set": bool(entry.get("value")),
                      "updated_at": timestamp(entry.get("updatedAt"))}
        else:
            expected, source = rule["literal"], {"literal": rule["literal"]}
        services[name] = {"access": actual["access"], "ingress": actual["ingress"],
                          "expected_access": expected, "source": source,
                          "comparison": compare_access(actual, expected)}
    return {"schema": "dev-exposure-comparison-v1",
            "compared_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "snapshot_sha256": hashlib.sha256(snapshot_bytes).hexdigest(),
            "snapshot_observed_at": snapshot["observed_at"], "definition_sha": snapshot["definition_sha"],
            "expected_runtime_sha": snapshot["expected_runtime_sha"], "hosted_run": snapshot["hosted_run"],
            "services": services, "summary": exposure_summary(services), "product_acceptance": False}


def recorded_exposure(snapshot, name, rule):
    view = snapshot["services"][name]["exposure"]
    require(view["access"] in ("public", "any-google-account", "restricted") and
            type(view["invoker_iam_check_disabled"]) is bool and isinstance(view["public_roles"], list),
            "Snapshot exposure is malformed")
    return {**view, "deploy_rule": rule}


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--expected-runtime-sha")
    parser.add_argument("--definition-sha")
    parser.add_argument("--compare-exposure", type=Path, metavar="SNAPSHOT")
    parser.add_argument("--variables", type=Path, metavar="GH_VARIABLES_JSON")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if args.compare_exposure:
        if not args.variables or args.expected_runtime_sha or args.definition_sha:
            parser.error("--compare-exposure takes only --variables and --output")
        try:
            result = compare_exposure(args.compare_exposure.read_bytes(),
                                      json.loads(args.variables.read_text()))
        except (ValueError, KeyError, TypeError) as error:
            print(f"Exposure comparison failed: {error}")
            raise SystemExit(1) from None
        write(args.output, result)
        print(json.dumps(result["summary"], ensure_ascii=False))
        # Differences and pending rows are recorded, but never reported as success.
        raise SystemExit(0 if result["summary"]["status"] == "match" else 1)
    if not args.expected_runtime_sha or not args.definition_sha:
        parser.error("--expected-runtime-sha and --definition-sha are required")
    try:
        result = collect(args.expected_runtime_sha, args.definition_sha)
    except ValueError as error:
        print(str(error))
        raise SystemExit(1) from None
    write(args.output, result)
    log, sql = result["migration"]["log"], result["cloud_sql"]
    print(f"Fixed inventory metadata collected: {len(SERVICES)} services, 0 mutations, "
          "0 product HTTP; not product acceptance.")
    print(f"Exposure comparison: {json.dumps(result['exposure_comparison']['services'])}")
    print(f"Migration job: {result['migration']['status']}; log read: {log['read']} {log['error_codes']}; "
          f"{TRACKED_MIGRATION}: {log['tracked_migration']['status']}")
    print(f"Cloud SQL read: {sql['read']} {sql['error_codes']}")


if __name__ == "__main__":
    main()
