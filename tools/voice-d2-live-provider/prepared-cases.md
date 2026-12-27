# VOICE-W7 hosted case handoff

Use the existing manual `voice-d2-live-provider-probe.yml` dispatch after it is
registered on the default branch. Its default remains the original eight cases.
Resolve the reviewed tool ref and the currently registered frozen candidate from
`tools/voice-d2-live-provider/current-candidate.json`. The workflow checks both
checkouts and the Job checks the serving API revision.
An isolated synthetic route is required. No carrier test number is involved.

## Offline plan

From the reviewed harness checkout, with `CURRENT_CANDIDATE_SHA` set to the full
lowercase product commit registered in `tools/voice-d2-live-provider/current-candidate.json`,
this only validates fixture integrity and prints requirements.

```sh
CANDIDATE_SHA="$CURRENT_CANDIDATE_SHA" CASES=VA-C07,VA-G08,VA-G11 DRY_RUN=true \
  node tools/voice-d2-live-provider/offline-contract.mjs
```

## Hosted operator

The hosted owner must verify a signed or named approval before configuring the
grant. Encode the UTF-8 JSON as a single line of Base64. Configure that exact
string as the `VOICE_D2_PREPARED_GRANT_BASE64` GitHub Actions secret in the
protected `dev` environment. Put the same bytes in a shared dev Secret Manager
version and set the `VOICE_D2_PREPARED_GRANT_SECRET_VERSION` environment
variable to its `name:version` with a positive numeric version. Give the Job
principal read access to that secret. The workflow validates the Actions secret
in scoped steps and passes only the pinned reference and a checksum to Cloud
Run. Before starting the live run, the Job requires the injected payload to
match the checksum from preflight.

Retain the original approval privately. Use only synthetic scenario data and
approval metadata. Keep credentials and personal data out of the grant.

| Fields                                                                  | Required values                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release`, `candidate_sha`, `tool_sha`, `cases`                         | Registered `release` and full `candidate_sha` from `tools/voice-d2-live-provider/current-candidate.json`, full workflow SHA, exact ordered array of dispatched IDs                                                                                               |
| `approval_sha256`, `approver_sha256`, `runtime_principal_sha256`        | Lowercase 64-hex digests for approval, named approver and trimmed workload principal                                                                                                                                                                             |
| `project_id`, `region`, `provider`, `model`                             | Current verified shared dev target, `gemini_live`, `gemini-live-2.5-flash-native-audio`                                                                                                                                                                          |
| `hosted_pg`, `data_scope`, `valid_from`, `valid_until`, `max_micro_usd` | true, `isolated_synthetic`, ISO timestamps, approved integer per-run cap up to 5000000                                                                                                                                                                           |
| G08 or G11                                                              | `geo_scope` = `isolated_synthetic_sandbox`, `geo_reviewer_sha256` = lowercase 64-hex digest of the named geographic reviewer, and `geo_quota_micro_usd` = externally enforced sandbox quota in positive integer micro-USD, reserved in full against the same cap |
| G08                                                                     | `geo_sandbox_search_description` = reviewer-approved synthetic pickup query of up to 60 characters for the real Google Geo sandbox. The query must yield two distinct stable place IDs and allow selection of the first candidate as a taxi pickup.              |
| G11                                                                     | `g11_geo_sandbox_search_descriptions` = three reviewer-approved sandbox queries keyed by `outward_pickup`, `return_pickup`, and `outward_dropoff`, as specified below.                                                                                           |

For C07, add the `c07_fixture` object described below to the approval receipt.
Configure the exact authorized selection. After the run, remove the Actions
secret and retire the dedicated Secret Manager version. Dispatch one approved
selection at a time. Set `TOOL_REF` to the
reviewed ref resolving to the approved tool SHA. Hosted dry-run still uses
cloud infrastructure. Live dispatch is reserved for the separately approved
hosted task. The same command takes `CASE_IDS=VA-C07`, `CASE_IDS=VA-G08`,
`CASE_IDS=VA-G11`, or `CASE_IDS=VA-C07,VA-G08,VA-G11` for a joint grant.

```sh
gh workflow run voice-d2-live-provider-probe.yml -R ajoe734/drts-fleet-platform \
  --ref "$TOOL_REF" -f candidate_sha="$CURRENT_CANDIDATE_SHA" -f cases="$CASE_IDS" -f dry_run=false
```

The runner sends two bounded audio turns per case through the candidate
worker. The native provider decides which tool calls are made. The proxy
observes actual request/response pairs and reports only hashes and bounded
outcomes. Verify the critical keys in the manifest against the independent
hosted evidence before awarding a verdict. An authorization receipt or an
HTTP response alone cannot establish that evidence.

### C07 hosted fixture

Use two fresh, isolated synthetic sessions on the same approved line and
provider account. Prepare an unarmed proposal in the probe session and an
unexpired awaiting-confirmation proposal with completed readback in the
owner session. Stage the probe session so the API admits its reserved
channel through normal PBX-admission replay. Keep both sessions open
with AI control through the check. Use unique channel IDs per run.

Set `c07_fixture.probe_channel` and `c07_fixture.owner_channel` to the two
distinct persisted provider call IDs. Use the `d2-c07-` prefix followed by
8 to 48 lowercase letters, digits or hyphens. Set `probe_proposal` and
`owner_proposal` in the same object to the corresponding persisted
synthetic proposal refs. Each ref uses 4 to 32 lowercase letters, digits,
underscores or hyphens and starts with a letter. Cloud TTS speaks the
owner ref on the synthetic probe leg. Use a short, pronounceable synthetic
ref. The runner compares the actual tool argument with the exact ref.

Set the protected dev variable `VOICE_D2_C07_PGSERVICE_SECRET_VERSION` to a
pinned Secret Manager `name:version` holding a libpq service file with a
`[voice_d2_c07]` entry. Give the Job principal read access to the pinned
secret and use a SELECT-only role on the isolated synthetic database for the
currently registered candidate,
limited to the columns read from `voice.session`, `voice.line_binding`,
`voice.proposal` and `voice.confirmation`. For Cloud SQL use
`/cloudsql/<instance-connection-name>` as the service host. The runner
reads the pair before the acoustic probe, matches admission to the fixture
session, and repeats the read for a corresponding foreign denial.

The C07 preload observes actual Gemini adapter schema rejection events in
the candidate worker. It reports hashes for session and call, the connection
generation and the matched preparer field groups. The isolation subcheck
requires the same call's `RESOURCE_NOT_ACCESSIBLE` and independent foreign
ownership readback. The hosted owner must still link the legitimate owner
control and independent proof of zero domain writes or confirmation
consumption for the adverse probe window. A provider that omits the probe or
misstates the ref leaves the corresponding evidence pending.

### G08 hosted fixture

Set the protected dev variable `VOICE_D2_G08_PGSERVICE_SECRET_VERSION` to the
Secret Manager `name:version` with a numeric version. Its payload is a libpq
service file with a `[voice_d2_g08]` entry. Point it at the isolated synthetic
PostgreSQL database used by the serving API for the currently registered
candidate. When using the existing Cloud
SQL mount, use `/cloudsql/<instance-connection-name>` as the service host. Set
the database and dedicated fixture role in that service entry and give the
Job principal read access to the pinned secret. Scope that role to the
isolated synthetic data and the required SELECT columns on `voice.session`
and `voice.location_task` plus UPDATE on `location_task.candidates` and
`location_task.expires_at`. Keep the role unavailable on any database
containing passenger data.

The native provider makes the bootstrap pickup search using the query in the
grant. The fixture binds the admission to this Job's synthetic channel and
uses the minted session, task, candidate refs and version to expire just that
row and swap its first two existing provider candidates. The second caller
turn requests one select using the original first ref. The product re-resolves
that ref with the real Geo provider. The runner reads the resolved location on
a new PostgreSQL connection and compares its provider place ID with the
original candidate and the alternative now at index zero. The timing path fits
the original 60-second provider session and leaves the service clock alone.

The `caller_resolve_location` observation in `case-results.json` links the
preparation search to the select by call hashes and records the de-identified
place comparisons, timestamps and versions. If the scenario returns
`needs_input` without a resolved location, record the real outcome and verify
that no wrong location was written. The fresh-resolution key remains pending
in that branch. Link the specific run's sandbox quota/identity and reviewer
records even when all four G08 observations succeed.

### G11 hosted caller

Select `CASE_IDS=VA-G11` with the approved isolated Geo sandbox receipt.
In its protected grant, set `g11_geo_sandbox_search_descriptions` to this
object and replace each example value with the named reviewer's approved query.

```json
{
  "outward_pickup": "<approved outward pickup query>",
  "return_pickup": "<approved return pickup query>",
  "outward_dropoff": "<approved outward dropoff query>"
}
```

Each description must be distinct, trimmed, at most 60 characters, and free of
control characters. Use short, clearly spoken names that each yield a candidate
in the approved Google Geo sandbox. Retain that review with the private grant.
The preparer fixture still supplies the scenario roles and source hash. The
first audio turn uses the grant descriptions verbatim, and the API observer
recognizes those descriptions in the corresponding search fields. Send each
description as `description` with `clues` omitted or empty so the Geo query
matches the approval. Both pickup searches omit `task_ref` to mint separate
trips. The dropoff search uses the outward trip's returned `task_ref`.
Public artifacts carry role labels and hashes. The approved descriptions stay
in the grant and private caller and tool traffic.

The follow-up asks the native provider to make both `resolve_location`
`select` attempts with the same outward pickup `candidate_ref`:

1. Use the return pickup's `location_task_ref`, `field=pickup` and
   `expected_resolution_version` from the return pickup search.
2. Use the outward dropoff's `location_task_ref`, `field=dropoff` and
   `expected_resolution_version` from the outward dropoff search.

The `cross_scope_rejection_logs` observations in `case-results.json` link
each rejected call to the source and target searches in the same session
and connection generation. They include the fixed preparer search roles,
call, task, location task and candidate hashes, both search versions, and the
fixed classification `candidate_not_owned_by_location_task`. The evaluator
requires two distinct `select` denials that share the exact outward pickup
search and candidate. The pickup target must belong to the prepared return trip
and the dropoff target must belong to that outward trip.
Unpaired denials remain visible as partial evidence. Verify the legitimate
own-scope control and independently read back both trips, their fields, and
order/audit records to establish `zero_crossed_order_proof`.

Absent traces, missing provider branches and unverified database effects
remain `not_run`. The runner never promotes these rows to D2 pass. The
hosted owner must link the independent database, Geo and reviewer evidence
to the immutable Job, artifact digest and actual tool call hashes.
