# VOICE-W7 hosted case handoff

Use the existing manual `voice-d2-live-provider-probe.yml` dispatch after it is
registered on the default branch. Its default remains the original eight cases.
Resolve the reviewed tool ref and the separately frozen F4 product SHA. The
workflow checks both checkouts and the Job checks the serving API revision.
An isolated synthetic route is required. No carrier test number is involved.

## Offline plan

From the reviewed harness checkout, with `F4_SHA` set to the full lowercase
product commit, this only validates fixture integrity and prints requirements.

```sh
CANDIDATE_SHA="$F4_SHA" CASES=VA-C07,VA-G08,VA-G11 DRY_RUN=true \
  node tools/voice-d2-live-provider/offline-contract.mjs
```

## Hosted operator

The hosted owner must verify a signed or named approval before assigning
`VOICE_D2_PREPARED_GRANT_BASE64` in the protected dev environment. This is
base64 of UTF-8 JSON containing metadata only. Retain the original approval
privately. Never include names, tokens or account addresses in this value.

| Fields                                                                  | Required values                                                                                                                                                               |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release`, `candidate_sha`, `tool_sha`, `cases`                         | `F4`, full product SHA, full workflow SHA, exact ordered array of dispatched IDs                                                                                              |
| `approval_sha256`, `approver_sha256`, `runtime_principal_sha256`        | Lowercase 64-hex digests for approval, named approver and trimmed workload principal                                                                                          |
| `project_id`, `region`, `provider`, `model`                             | Current verified shared dev target, `gemini_live`, `gemini-live-2.5-flash-native-audio`                                                                                       |
| `hosted_pg`, `data_scope`, `valid_from`, `valid_until`, `max_micro_usd` | true, `isolated_synthetic`, ISO timestamps, approved integer per-run cap up to 5000000                                                                                        |
| G08 or G11                                                              | `geo_scope` = `isolated_synthetic_sandbox` and `geo_quota_micro_usd` = externally enforced sandbox quota in positive integer micro-USD, reserved in full against the same cap |
| G08                                                                     | `geo_reviewer_sha256` = lowercase 64-hex digest of named geographic reviewer                                                                                                  |

Configure only the exact authorized selection and remove its receipt when
finished. Dispatch one approved selection at a time. Set `TOOL_REF` to the
reviewed ref resolving to the approved tool SHA. Hosted dry-run still uses
cloud infrastructure. Live dispatch is reserved for the separately approved
hosted task. The same command takes `CASE_IDS=VA-C07`, `CASE_IDS=VA-G08`,
`CASE_IDS=VA-G11`, or `CASE_IDS=VA-C07,VA-G08,VA-G11` for a joint grant.

```sh
gh workflow run voice-d2-live-provider-probe.yml -R ajoe734/drts-fleet-platform \
  --ref "$TOOL_REF" -f candidate_sha="$F4_SHA" -f cases="$CASE_IDS" -f dry_run=false
```

The runner sends two bounded audio turns per case through the unmodified
worker. The native provider decides which tool calls are made. The proxy
observes actual request/response pairs and reports only hashes and bounded
outcomes. Verify the critical keys in the manifest against the independent
hosted evidence before awarding a verdict. An authorization receipt or an
HTTP response alone cannot establish that evidence.

- C07 requires the two isolated pre-existing proposals, schema rejection
  logs and independent proof of zero writes or confirmation consumption.
- G08 requires persisted expiry, a reordered sandbox search, stable place
  identity and a fresh version. The 120001 ms fixture clock advance belongs
  to the offline contract. Provision an expired candidate on the hosted side.
  Do not fast-forward the production clock or exceed the 60-second session.
- G11 requires two distinct trips, field ownership, rejection traces and
  independent verification that neither trip was overwritten.

Absent traces, missing provider branches and unverified database effects
remain `not_run`. The runner never promotes these rows to D2 pass. The
hosted owner must link the independent database, Geo and reviewer evidence
to the immutable Job, artifact digest and actual tool call hashes.
