# SR-LIVE-DOC-RUNNER-001: Live Document Acceptance Runner

Status: `preparation producer` for `SR-LIVE-DOC-001` (parent remains gated on
`SR-PLACARD-001` and `SR-RELEASE-001`; this task's `done` never implies the
parent's live acceptance passed).

## What this task delivers

A runnable authenticated artifact downloader that:

1. Downloads document artifact bytes over a real HTTP round trip (not an
   in-process function call), authenticated the same way the real product
   surfaces are: a signed bank-console session cookie
   (`apps/bank-console-web/lib/session.ts`, unmodified) for bank
   statement/trip artifacts, and an HMAC-signed controlled-download link
   (`apps/api/src/common/controlled-download.ts`, unmodified) for
   tenant-invoice/report/placard artifacts.
2. Invokes the **existing, unmodified** independent bank artifact verifier --
   `tests/unit/system-remediation/sr-bank-003/verify_artifact.py` -- as a
   genuinely separate process against the downloaded bytes. This runner never
   re-implements or imports that verifier's parsing/crypto logic; a defect in
   this task's own code cannot also hide from the verification it depends on.
3. Requires **SIGNED** status (hash match + OpenSSL signature verified with
   the authorized public key) for the "live signing gate" to pass. An
   explicit **UNSIGNED** artifact is accepted by the verifier as valid (that
   is SR-BANK-003's documented default-safe behaviour), but it does **not**
   clear this task's live signing gate -- UNSIGNED is a useful state, not
   live signing success.
4. Rejects, and records as rejected: wrong public key, byte-tampered content,
   expired controlled-download links, content-mismatched links (the store's
   bytes were regenerated since the link was issued), forged/tampered
   session cookies, unauthorized roles, and cross-tenant/cross-subject
   download attempts.
5. Records `tenant-invoice` / `report` / `placard` coverage independently. `tenant-invoice` metadata is fetched via the tenant BFF, and `report` / `placard` metadata are fetched via the platform admin API. All three tracks download and verify actual bytes against their authorized manifest hashes, asserting candidate SHA matches.
6. Binds every result to an explicit `runtimeSha` (`CANDIDATE_SHA`, the
   immutable candidate under test) and `workflowSha` (`WORKFLOW_SHA`, the
   commit that supplied the workflow/test definition), and distinguishes
   `runner_validation` (test-double mode, always runs) from
   `live_acceptance` (a real deployed target, only runs when the workflow is
   explicitly dispatched with live-target inputs).

## Why the download is a real network round trip, not a function call

`apps/bank-console-web`'s own existing unit test
(`apps/bank-console-web/tests/unit/statements-artifacts.test.ts`) already
calls the Next.js route handlers directly in-process, and
`tests/unit/system-remediation/sr-invoice-001/` already calls
`BillingSettlementService`/`ControlledDownloadController` directly in-process.
Both are legitimate, but neither proves a _downloader_ -- something that
authenticates and fetches bytes across an HTTP boundary -- actually works.
This task's harness
(`tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts`)
starts a real loopback HTTP listener per scenario and drives it with `fetch()`,
so every download in the runner-validation suite crosses a genuine TCP/HTTP
boundary.

The bank-artifact listener cannot import
`apps/bank-console-web/app/artifacts/statements/[id]/route.ts` directly: that
route transitively imports `@/lib/demo-tenants` and `@/lib/translations`,
which only resolve under `apps/bank-console-web`'s own `vitest.config.ts`
(`"@": path.resolve(__dirname)`). This harness runs under the repo-root
`vitest.config.ts`, whose `"@"` alias points at `apps/tenant-console-web` --
a different app -- so importing the route file here would silently resolve
its imports against the wrong app, and this task's `write_scopes` do not
include `apps/bank-console-web/tests/` or the root `vitest.config.ts` (a
shared, fragile surface any change to which would need to satisfy every other
workspace using it). The harness instead calls the two functions that
actually matter for authenticated-download acceptance directly: session
verification (`resolveServerSessionRole`/`signSessionRole` from
`lib/session.ts`, no alias dependency) and artifact construction
(`buildArtifactText` from `artifact-crypto.ts`) -- both unmodified product
code, wired into a small route dispatcher owned by this task. The
`ControlledDownloadController` listener has no such constraint and wraps the
real, unmodified controller directly.

## Why "deployed candidate SHA" is checked via `git rev-parse` and response headers

`SR-LIVE-DOC-001`'s parent chain uses a real deployed target. The workflow verifies that `actions/checkout` resolved exactly the requested immutable `candidate_sha` before running anything. The runner additionally asserts that every HTTP response from the deployed surface includes an `x-drts-candidate-sha` header matching the tested candidate, establishing that the correct revision is actually serving traffic.

## Dispatching this workflow

```
gh workflow run live-document-acceptance.yml \
  -f candidate_sha=<40-char candidate SHA>
```

This runs the runner-validation suite only (test doubles, no external
network) and uploads:

- `execution-log.txt` -- full install/test output
- `test-report.json` -- vitest JSON reporter output
- `evidence-runner-record.json` -- the runner-validation acceptance record,
  bound to `candidate_sha`/`workflow_sha`
- `run-status.json` -- `{candidate_sha, workflow_sha, mode, status, ...}`

`bank_login_source` is then left at its default and has no effect.

To additionally attempt live storage/signing acceptance against a real
deployed target (once one exists), supply:

```
gh workflow run live-document-acceptance.yml \
  --ref dev \
  -f candidate_sha=<40-char deployed candidate SHA> \
  -f live_target_origin=https://<authorized bank-console origin> \
  -f live_api_origin=https://<API origin> \
  -f live_tenant_console_origin=https://<tenant console origin> \
  -f live_platform_admin_origin=https://<platform admin origin> \
  -f live_bank_code=<authorized bank tenant code> \
  -f live_statement_path=/artifacts/statements/<authorized statement id>.pdf \
  -f bank_login_source=<stored_cookie or shared_dev_demo_login>
```

`--ref dev` is required because the repository's default branch is `main`, while
the reviewed live-mode runner and `second-tenant-session.ts` live on `dev`.
with `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` (the authorized bank signing public key --
never a private key) configured as a repository secret. The cross-tenant session
is no longer stored as a GitHub secret: live mode wraps `vitest` with
`tests/e2e/shared-dev-second-tenant/second-tenant-session.ts run --` (dedicated
test tenant `sr_live_doc_second_tenant` / `tenant-sr-live-doc-second-tenant`).
The invoice, placard and report are not inputs. See "Document samples" below.

### Bank login source

`bank_login_source` says where the `bank_finance` and `bank_ops_viewer` sessions
come from. It is a required choice, and the run never switches to the other one:

| Choice                    | What the run does                                                                                                                                                                     |
| :------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stored_cookie` (default) | Uses the secrets `SR_LIVE_DOC_LIVE_SESSION_COOKIE` and `SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER`. Sends nothing to the login. A missing one is listed by the first live case. |
| `shared_dev_demo_login`   | Signs in once per role at `POST /api/auth/login` of `live_target_origin`, with `live_bank_code`. Gives no step the two stored cookies.                                                |

The step `bank_login` runs after the install and before the Tenant session is
issued. For the demo login it sends the existing `SR_LIVE_DOC_ID_TOKEN_TARGET`
and requires, for each role, status 303, `x-drts-candidate-sha` equal to
`candidate_sha`, and a `drts_bank_console_session` cookie that names the
requested role and bank. The console signs the cookie; the workflow has no
signing secret. Any refusal or mismatch exits non-zero, publishes neither
session, and no case runs.

The cookie is masked as sent, decoded, and as its signature alone, and then
passed to the test step only. The status step removes the same three forms and
the ID token from every uploaded file. This matters more than for the Tenant
session: a bank session has no expiry and cannot be revoked, so a leaked one
stays valid until the console's session secret changes.

`bank-login.json` records the source, what that source cannot prove, the bank
code, the roles, the roles signed in and any error. `run-status.json` has
`bank_login_source` and `bank_login_outcome`.

### Standalone shared-dev bank statement check

To check only whether the repository's `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` pairs
with the deployed shared dev bank signer, whether a downloaded statement PDF
passes the unmodified `verify_artifact.py`, and whether `bank_ops_viewer`, role
tampering, and forged sessions are rejected with HTTP 403 without file content:

```
gh workflow run live-document-acceptance.yml \
  --ref dev \
  -f candidate_sha=<40-char deployed candidate SHA> \
  -f shared_dev_bank_check_origin=https://<shared dev bank-console origin>
```

`--ref dev` is required because the repository's default branch is `main`, while
the reviewed standalone bank-check tool lives on `dev`.

- **Reviewed tool checkout (replaces deploy-first limitation):** in both
  standalone bank check mode (`shared_dev_bank_check_origin != ''`) and live
  acceptance mode (`live_target_origin != ''`), `actions/checkout` checks out
  `github.sha` (the workflow's own reviewed commit) instead of `candidate_sha`,
  and `verify_checkout` requires `HEAD == WORKFLOW_SHA` and that `WORKFLOW_SHA`
  is an ancestor of `refs/remotes/origin/dev` before authenticating to GCP or
  calling shared dev. This replaces the previous limitation that required
  waiting for shared dev to be redeployed with `shared-dev-bank-check.mjs` or
  `second-tenant-session.ts`. The tested deployment is still bound by
  `CANDIDATE_SHA`: every HTTP response must report
  `x-drts-candidate-sha == CANDIDATE_SHA`, and missing or mismatched headers
  (including reporting `WORKFLOW_SHA`) exit non-zero. Runner-validation and
  `shared_dev_artifact_roundtrip` modes (and `push` runs) still check out
  `candidate_sha` (or `github.sha` on push) and keep `HEAD == CANDIDATE_SHA`
  unchanged. No toggle switch was added to `workflow_dispatch.inputs`.
- **Separated version records and offline-test attribution:** in standalone bank
  check mode (`shared_dev_bank_check`) and live acceptance mode
  (`live_acceptance`), `run-status.json` (and `shared-dev-bank-check.json` for
  bank check) record `candidate_sha` (deployed version under test),
  `workflow_sha` and `tool_sha` (both equal to the reviewed workflow commit
  checked out and executed), `verify_artifact_path`, and
  `verify_artifact_sha256` separately; the tool SHA is never written into
  `candidate_sha`. Because the same run executes the offline `sr-live-doc-001`
  suite from the checked-out commit, `run-status.json` explicitly records
  `checkout_target: "workflow_sha"`, `checked_out_sha`,
  `offline_tests_subject: "tool_version"`, and
  `offline_tests_sha: <workflow_sha>` in both modes. In
  `runner_validation` and `shared_dev_artifact_roundtrip`, `run-status.json`
  records `tool_sha: <candidate_sha>` (matching the checked-out commit whose
  tools and tests actually ran), `checkout_target: "candidate_sha"`,
  `offline_tests_subject: "candidate_version"`, and
  `offline_tests_sha: <candidate_sha>`, while `workflow_sha` still records
  `github.sha`. In `rejected_inputs`, `run-status.json` records `tool_sha: null`
  alongside `checkout_target: null`, `offline_tests_subject: null`, and
  `offline_tests_sha: null` (while `workflow_sha` still records `github.sha`).
- **Mutually exclusive with `live_target_origin`:** supplying both fails
  immediately in `validate_inputs` and records `mode: "rejected_inputs"` and
  `status: "failed"` in `run-status.json` (never `"live_acceptance"`), so
  standalone and official receipts cannot be mixed. Supplying
  `live_target_origin` alone keeps `mode: "live_acceptance"`.
- **Independent mode & separate receipt:** `run-status.json` records
  `mode: "shared_dev_bank_check"` (never `"live_acceptance"`). The receipt is
  written to `shared-dev-bank-check.json` and uploaded as its own artifact
  (`shared-dev-bank-check-<candidate_sha>`).
- **No side effects on official cases or shared dev data:** `shared_dev_roundtrip`
  is skipped even when `vars.DEV_CONTROL_PLANE_API_ORIGIN` is configured; the
  five official live cases remain skipped; no `SR_LIVE_DOC_LIVE_SESSION_COOKIE*`
  variable is populated. When `/statements` has no downloadable link, the script
  first distinguishes `data-drt-access-state="permission-denied"` (unknown bank
  code or tenant scope mismatch) and upstream API degradation (`API degraded` /
  `Partially degraded: endpoints unavailable (...)`), reporting those specific
  causes without listing `available_signed_statement_pdf`. It lists
  `available_signed_statement_pdf (<bank>)` and refuses to create data only when
  statements are genuinely absent, unavailable, or expired. If a downloadable
  link is present alongside a degradation banner (for example, only
  `program-usage` failed), the script proceeds to download and lets the route
  return the authoritative error.
- **What it proves vs cannot prove:** the receipt explicitly sets
  `role_source: "dev_demo_login"`, `official_acceptance_satisfied: false`, and
  lists all three missing real role sessions
  (`SR_LIVE_DOC_LIVE_SESSION_COOKIE`,
  `SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER`,
  `SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT`). Passing proves public-key
  pairing, valid PDF signature, candidate SHA match on every response, and
  route denials; it does **not** prove that a real person was granted those
  roles or satisfy the five official live acceptance cases.
- **Secret handling:** session cookies are masked in all three forms (raw,
  URL-decoded, and 64-hex signature) via `::add-mask::`, and the status step
  redacts all three forms plus `SR_LIVE_DOC_ID_TOKEN_BANK_CHECK` across every
  uploaded file including `shared-dev-bank-check.json`.

### Reading a failed signature check

When the verifier does not confirm a signature, the log (also in
`execution-log.txt`, under the name of the case) has one line starting with
`SR-BANK-003: signature not verified`. It gives the SHA-256 fingerprint of the
public key the run was given, the key ID in the response, and whether the content
matches its own SHA-256. Get the fingerprint of the public key that belongs to
that key ID with:

```sh
openssl pkey -pubin -in <public key>.pem -outform DER | sha256sum
```

| Content matches | Fingerprints | Meaning                                                              |
| :-------------- | :----------- | :------------------------------------------------------------------- |
| `no`            | any          | The content was changed after its hash was set                       |
| `yes`           | differ       | The run was given the wrong public key                               |
| `yes`           | equal        | The signature was changed, or the content and its hash were together |
| `not checked`   | any          | The verifier could not read the file or its signature headers        |

### Tenant session

When `live_api_origin` is supplied, the workflow issues its own Tenant session.
No Tenant cookie is stored as a secret. After the install it:

1. Mints a Google ID token used only for this exchange. The API accepts each
   Google assertion once, so the step refuses one that another step also holds.
2. Sends it to `POST /api/auth/token` with the same headers as "Issue
   deployment-machine Tenant acceptance session" in `deploy-dev.yml`, asking for
   the registered `tenant_admin` (actor `...0901`, tenant `...0201`).
3. Reads `GET /api/auth/session` and requires an active Tenant session with that
   tenant, actor and role, and the `tenant:billing:read` scope.
4. Passes the session to the test step as `SR_LIVE_DOC_TENANT_SESSION_TOKEN`.
5. At the end, even after a failure, calls `POST /api/auth/logout` and requires
   the API to answer 401 for that session.

Any refusal, mismatch or unconfirmed revocation exits non-zero. The result,
without the token, is uploaded as `tenant-session.json`. `run-status.json` has
the outcome of both steps and is `passed` only if both succeeded or, without
`live_api_origin`, both were skipped. `live_api_origin` must be the exact API
origin registered as an audience for the service account.

### Document samples

When `live_target_origin` is supplied, the step `document_samples`
(`live-document-samples.mjs`) finds the invoice, placard and report for the live
cases. It runs after the Tenant session is issued and before the test step. It:

1. Reads three lists with the origins and headers the cases use: the Tenant
   invoice list, the platform admin placard list and the platform admin report
   list. The invoice list is read with the Tenant session above. No list is read
   after the wait.
2. Requires status 200 and `x-drts-candidate-sha` equal to `candidate_sha`. A
   401, a 403, another status or another version ends the run, and the message
   names the service. Every listed invoice must belong to tenant `...0201`.
3. Takes the first invoice that has a manifest hash and a link and is not a
   draft, the first placard with a link, and the first completed report that has
   rows. A report made for one tenant is not used, because the report case
   requires the Tenant session to be refused. When no invoice is usable, the
   product is asked to make one, as described below. Every kind that is still
   missing is listed.
4. Keeps the links exactly as the product signed them and checks that each one
   names its own record, manifest hash and expiry.
5. Waits until 30 seconds after the later expiry. It waits at most 20 minutes in
   total. A later or unreadable expiry ends the run before any waiting.
6. Masks the values, then writes `SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH`,
   `SR_LIVE_DOC_LIVE_PLACARD_PATH` and `SR_LIVE_DOC_LIVE_REPORT_PATH` to
   `GITHUB_ENV`.

Each failure exits non-zero before anything is written to `GITHUB_ENV`, and the
test step does not run. The step reads no signing secret. The product itself
renews a link that has expired when a list is read, as it does for any console
user.

**When no invoice is usable.** The step asks the product to invoice one closed
month, through `POST /api/tenant/invoices/generate` and with the same Tenant
session. This is the only thing it writes. It never creates or changes a trip,
and it does not touch the database. It:

1. Writes only on shared dev. `DEV_GCP_PROJECT_ID` must be
   `drts-dev-devcc-20260825`, and the API and tenant console origins of the
   dispatch must equal the repository variables `DEV_CONTROL_PLANE_API_ORIGIN`
   and `DEV_TENANT_CONSOLE_ORIGIN`.
2. Reads the invoice list from the API itself first. The console reports only
   its own version, so this checks the version of the API and the tenant of the
   session before anything is written.
3. Asks for the last 12 closed UTC months, newest first, one request each. It
   leaves out a month that a listed invoice covers in whole or in part, so no
   trip is billed twice. It stops at the first invoice and asks for no further
   month after 2 minutes.
4. Goes on to the next month only when the product answers "no eligible trips":
   status 400, code `VALIDATION_ERROR` and exactly that message. The product uses
   the same code for a period that is invalid or still open.
5. Never sends a request again. After no answer, a 5xx or a success without an
   invoice, it reads the console's list once. If that lists an invoice for
   exactly that month it is used, otherwise the run stops.
6. Takes the new invoice from the console's list, with the link the product
   signed. The link check, the wait and the masking above apply to it unchanged.

How to read the result in `execution-log.txt`:

| Line                                                                                          | Meaning                                                                                                 |
| :-------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| `Invoice <id>: made by this run for <month>.`                                                 | This run made the invoice. A later run finds it in the list.                                            |
| `Missing: a tenant invoice … None was made: no eligible trips in the closed months asked for` | The environment has nothing to invoice. It needs a finished `business_dispatch` trip in a closed month. |
| `… refused this run's identity: HTTP 401` or `403`                                            | Access problem. This says nothing about trips.                                                          |
| `… runs version <sha>, not the candidate <sha>`                                               | Another version is deployed.                                                                            |
| `… this is not the registered shared dev environment: <setting>`                              | Nothing was sent to the API.                                                                            |
| `… did not make an invoice for <month>: HTTP <status> (<code>)`                               | The product refused for another reason.                                                                 |
| `No invoice is listed for <month> after an unclear answer`                                    | It may still appear. Check the list before another run.                                                 |

`execution-log.txt` gets the ids, expiry times and errors, without links.
`run-status.json` has the outcome as `document_samples_outcome`. The status step
removes both links, and any other `sig=` value, from the uploaded files.

**Time limits.** The job limit is 48 minutes, of which 20 are the longest wait
and 3 are for making an invoice; the comment at `timeout-minutes` has the other
parts. The credentials outlast it, so nothing is issued again after the wait:

| Credential                       | Valid for | Source                                                                                                                                          |
| :------------------------------- | :-------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant session                   | 8 hours   | `issueToken` in `auth.controller.ts`; the 15-minute limit there is for `system` actors only                                                     |
| Google ID tokens                 | 1 hour    | [Google Cloud documentation](https://docs.cloud.google.com/iam/docs/create-short-lived-credentials-direct); minted at the start of the same job |
| Assertion for the Tenant session | One use   | Used before the wait                                                                                                                            |

### Which cases may be skipped

Five cases need a real deployment. They are the `it.runIf(...)` cases in the
`Live storage/signing acceptance` block of
`tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts`:

| Case                                                                                                            | Runs when                                                       |
| :-------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------- |
| `checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity` | `live_target_origin` is supplied                                |
| `downloads a real bank statement and requires SIGNED status and candidate SHA match`                            | `live_target_origin` is supplied                                |
| `rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions`       | `live_target_origin` is supplied                                |
| `tenant invoice download/reissue via authorized metadata`                                                       | `live_api_origin` is supplied                                   |
| `placard and report download via authorized metadata`                                                           | `live_api_origin` and `live_platform_admin_origin` are supplied |

The workflow's gate step reads `test-report.json` and identifies each case by
file and full case name:

- **Without `live_target_origin`**, only these five may be `skipped`. Fewer
  than five skips is fine, because `live_api_origin` alone runs some of them.
  Those cases then fail, because no samples are looked up without
  `live_target_origin`.
- **With `live_target_origin`**, all five must pass.
- **In both modes**, each of the five must appear exactly once, every other
  case must pass, and at least one runner-validation case must pass in each of
  the two suite directories. A missing report, `success` other than `true`, or
  any other skip, todo or failure exits non-zero.

Renaming, adding or removing a live case requires the same change to
`LIVE_CASES` in the gate step.
`tests/unit/system-remediation/sr-live-doc-001/live-document-gate.test.ts`
takes the names from the suite and runs the gate step from the workflow file,
so it fails if the two differ.

## Scope boundary

- This task does not modify `DocumentArtifactStore`, `ControlledDownloadController`,
  `BillingSettlementService`, `artifact-crypto.ts`, `verify_artifact.py`, or
  `session.ts`. It only adds a downloader/verifier harness that calls them.
- This task's `done` records runner-validation evidence and, if dispatched
  with live-target inputs, live-acceptance evidence for the two surfaces it
  covers. It does not by itself satisfy `SR-LIVE-DOC-001`'s parent
  `required_acceptance` keys (`authorized_storage_and_signer`,
  `role_scoped_artifact_download`, `independent_signature_verification`,
  `live_candidate_sha`) -- those remain the parent's external acceptance
  gate, evaluated against real dispatch evidence, not inferred from this
  child task being `done`.
- A durable/shared `DocumentArtifactStore` backing (the interface is
  synchronous and in-memory today) is out of scope here; if live evidence
  later shows a durable store is required, that is a separately scoped
  product/contract task, not a silent addition to this runner.

## 0.7 Runner Upgrade Findings (2026-10-06)

During the upgrade for DOC-LIVE-RUNNER-UPGRADE-20261005 against current candidate (re-reviewing from Codex), the following deficiencies were resolved to meet genuine live acceptance criteria.

| Finding ID | Finding Description                                                                   | Resolution Evidence                                                                                                                                                                                                                               |
| :--------- | :------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **R1**     | WIF workflow cannot authenticate (`id-token:write` missing, auth before checkout).    | Workflow updated to grant `id-token: write` and checkout is now performed _before_ WIF authentication.                                                                                                                                            |
| **R2**     | Unsupported WIF ID-token client caused silent auth failures (`fetchIdToken` missing). | Upgraded runner to ingest pre-minted WIF ID tokens via environment `SR_LIVE_DOC_ID_TOKEN_*` directly from the workflow. Missing token fails closed.                                                                                               |
| **R3**     | API tracks and live origin configurations could not be configured through workflow.   | Workflow dispatch inputs expanded to accept all API tracking parameters. Runner rigorously preflights missing evidence.                                                                                                                           |
| **R4**     | Invoice acceptance false pass, missing PDF check and missing SHA.                     | Extracted invoice ID from expired 410 path to bind reissue; validated expiry error retained manifest info; performed real PDF amount verification; validated `x-drts-candidate-sha` on all responses; supported relative/absolute URL resolution. |
| **R5**     | Report/placard false pass and unsupported refresh.                                    | Bound placard version to printable content, exercised same-version re-download (refresh) preserving materialized hash, validated correct file mime types (CSV/XLSX/PDF), validated `x-drts-candidate-sha` on all responses.                       |
| **R6**     | Unauthenticated requests accepted as role-negative evidence.                          | Rejected blank/invalid/forged sessions with UNAUTHENTICATED; proved genuine authenticated viewer through introspection; validated cross-tenant 404 NOT_FOUND; validated `x-drts-candidate-sha`.                                                   |
| **R7**     | Unsupported platform application authority/ingress.                                   | Enumerated unavailable IAP authority instead of inventing cookies. Validated that WIF Cloud Run admission without IAP JWT assertion is appropriately rejected in strict mode.                                                                     |
| **R8**     | Newly enabled push workflow always fails before checkout (missing SHA).               | Workflow `push` trigger uses `github.sha` while `workflow_dispatch` uses inputs, restoring immutable push SHA binding without hardcoded fallbacks.                                                                                                |
| **R10**    | Actual trailer validation fails; CI bypasses gate.                                    | Pending Supervisor history-recovery recipe to preserve history while passing trailer checks.                                                                                                                                                      |
| **R12**    | Required independent verification removed.                                            | Restored required unchanged independent tool invocation via `child_process.spawnSync` to call `verify_artifact.py`, failing closed on missing evidence.                                                                                           |
| **R9**     | Repository classification CI failure introduced by scratch file.                      | Extraneous `scratch.js` removed to unblock required repository classification checks.                                                                                                                                                             |

### Pending Role Sessions

A run without any of these exits non-zero, and none of them may be made up. The Tenant session above replaces none of them:

| Session                                                                       | Status on 2026-12-24                                                                                                                                                                                                                                               |
| :---------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT` (another tenant, billing role) | **Issued ephemerally at runtime since SR-LIVE-DOC-001-DEV-7.** No longer read from GitHub secrets; `harness` wraps `vitest` with `second-tenant-session.ts run --` against dedicated test tenant `sr_live_doc_second_tenant` (`tenant-sr-live-doc-second-tenant`). |
| `SR_LIVE_DOC_LIVE_SESSION_COOKIE` (`bank_finance`)                            | No such secret. The run can obtain it only when `shared_dev_demo_login` is chosen.                                                                                                                                                                                 |
| `SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER` (`bank_ops_viewer`)         | As above.                                                                                                                                                                                                                                                          |

Only the names of the repository's secrets were listed, never a value.

### Execution Evidence

Runner validation executes identically using the current immutable PR candidate SHA (`96368eb57706719b92c3b1fe1f567c3642cf9365` / `$CANDIDATE_SHA`) to verify resolution (note: pending hosted live verification).

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/ --no-file-parallelism --maxConcurrency=1
```

**Exit Code**: `0`

Tests executed include:

- `✓ tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts (20 tests | 5 skipped)`
- `✓ tests/unit/system-remediation/sr-live-doc-001/live-document-runner.test.ts (13 tests)`

### Update 2026-10-06: Resolving Reviewer (Codex) Findings (Candidate 70491e47e REOPEN)

Following the independent review by Codex (REOPEN candidate `70491e47e7092d2be17fd9b3f10b2c525ea4f860`), the following repairs were made:

- **R5-A (Report Validation Callback):** [FIXED] Replaced inline UAT report fetch logic with `fetchAndValidateReport`. Added regression unit tests for the parsing callback using production payloads, properly validating data envelopment, `jobId` mismatch, missing rows, incorrect MIME types, and `x-drts-candidate-sha` headers.
- **R5-B (PDF/XLSX False Positives):** [FIXED] Enforced strict validation for structured report artifacts. PDF validation uses exact renderer output text comparison; XLSX validation checks physical row counts, sheet count, and cell equality out of bounds. Added adversarial regressions including tampered table content, appended rows, shifted headers, empty data metadata, and incorrect authoritative titles (`jobType + ' — ' + jobId`).
- **R10 (Superseded History / Trailer Gate):** [FIXED] Migrated off the superseded PR #2330 (`gemini2/doc-live-runner-upgrade-20261005`) back to the authorized recovery branch `gemini2/doc-live-runner-upgrade-20261005-r2`. The subsequent commits properly include `LLM-Agent: Gemini2`, `Task-ID: DOC-LIVE-RUNNER-UPGRADE-20261005`, and `Reviewer: Codex` to satisfy `check_commit_trailers.py` without bypasses.

Adjacent-candidate evidence and acceptance mapping updated per Codex review.

### Update 2026-10-07: Resolving Reviewer (Codex) Findings (Candidate a36d68f REOPEN)

Following the independent review by Codex (REOPEN candidate `a36d68fff967453fb8af5cee890902ef8e01a586`), the following repairs were made to ensure scope compliance and resolve open findings on the authorized recovery branch (`gemini2/doc-live-runner-upgrade-20261005-r3`):

- **R5-C (Missing Report Content-Type Regression):** [FIXED] Repaired to require a nonempty supported actual response MIME and fail closed on missing/empty MIME (`report-validator.ts:146-149`).
- **R13 (Unused parameter lint failure):** [FIXED] Removed the unused `init` parameter in `mockFetch` to resolve the scoped ESLint failure.
- **R5-A REGRESSION (Actual live caller bypasses tested helper):** [FIXED] Restored the shared tested live path `fetchAndValidateReport` in `live-document-acceptance.test.ts`, retaining MIME/envelope/job/SHA checks.
- **R10 REGRESSION & R14 (Superseded branch restored and Hosted runner install failure):** [FIXED] Reconciled candidate on the Supervisor-authorized recovery lineage (`-r3`), reverted unrelated `pnpm-lock.yaml`, `dependency-security-exceptions.json`, and API integration test changes that were causing the frozen install failure and scope violations.

**Execution Evidence:**

- Unit tests (`live-document-runner.test.ts`): 37 passed.
- Linter (`eslint` on runner files): 0 warnings/errors.

### Update 2026-10-07: Resolving Reviewer (Codex) Scope Findings (Candidate edd95d3e9cca REOPEN)

Following the independent review by Codex (REOPEN candidate `edd95d3e9cca078f64cae4a88a9fcb899aa14d9b`), the remaining scope violations were explicitly repaired on the Supervisor-authorized recovery lineage (`gemini2/doc-live-runner-upgrade-20261005-r3`):

- **Scope Reconciliation:** Reverted unrelated `pnpm-lock.yaml`, `tools/ci/dependency-security-exceptions.json`, and API integration test changes (`apps/api/tests/integration/identity-upsert-concurrency-db.integration.test.ts`, `apps/api/tests/integration/uv-exec-006.integration.test.ts`) that were improperly included in the candidate. The security exception registry is now byte-identical to `origin/dev`.

**Execution Evidence:**

- Verified base-to-candidate diff ensures no unrelated changes.
- Unit tests (`live-document-runner.test.ts`): 37 passed.
- Linter (`eslint` on runner files): 0 warnings/errors.

### Update 2026-12-23: Gate by case name (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV)

The gate used to allow up to 8 skips of any kind and required at least 27
tests in total. The suite then had 81 tests, 5 of them live, so up to three
unknown skips, or a live case that had disappeared, still passed. The gate now
follows the rules in "Which cases may be skipped" above; the two counts are
gone.

Installed Vitest is 4.1.4. In its JSON report, `it.runIf(false)`, `it.skip`,
`describe.skip` and `ctx.skip()` all have status `skipped`, and `it.todo` has
status `todo`. None of them sets `success` to `false`, and a todo is not
counted in `numPendingTests`.

The same `live-document-gate.test.ts` was run against the workflow at
`origin/dev` `10e80bbd5` (before) and against this change (after):

| Acceptance item                                                       | Before                                                                              | After     |
| :-------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :-------- |
| No live target: one unknown skip on top of the five                   | exit 0                                                                              | exit 1    |
| No live target: todo                                                  | exit 1                                                                              | exit 1    |
| No live target: five live skips, or three with two live cases passing | exit 0                                                                              | exit 0    |
| Live target: any one of the five missing, renamed or duplicated       | exit 0                                                                              | exit 1    |
| Live target: any one of the five skipped                              | exit 1                                                                              | exit 1    |
| Missing report, `success` false, or a failed case                     | exit 1                                                                              | exit 1    |
| Whole file                                                            | 35 failed, 5 passed (21 accepted a bad report; the other 14 differ only in message) | 40 passed |

The workflow's own harness command now reports 116 passed and 5 skipped (exit
0), and the gate accepts that report without a live target and rejects it with
one. To rerun the gate tests:

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/live-document-gate.test.ts
```

These are offline results from the development VM. The
`live-document-acceptance` workflow was not triggered, and no live case ran.

**Return to the original card.** This is offline evidence for the
"exits non-zero when evidence is missing" item of
`DOC-LIVE-RUNNER-UPGRADE-20261005`, to be recorded there with the merge SHA.
It does not replace a live acceptance receipt. That card's candidate
`992975969b8e32c402d9a776ee7b090c20724a82`, its four acceptance keys and its
IAM checks are unchanged; the candidate has the same five case names. Claude2
wrote this change, so a receipt produced with this gate must be checked by a
qualified reviewer who did not take part in it.

### Update 2026-12-24: The runner issues its own Tenant session (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-3)

At `origin/dev` `b1e557e63`, neither DEV-2 (`efc8718d`) nor SR-LIVE-DOC-001-DEV-3
(`a4ea281e`) issued a Tenant session: the workflow still read a stored Tenant
cookie. That secret reference and its reader are now gone, with no fallback. The
flow is described in "Tenant session" above.

| Acceptance item                                       | Evidence (offline, development VM)                                                                                                                                                                                                   |
| :---------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fails without the static cookie, then works           | Before, the first live case listed four missing sessions, one of them the Tenant cookie (exit 1). Now the workflow's issue step obtains and checks a session, and that case lists only the other three (still exit 1).               |
| Session, tenant and `tenant:billing:read` are checked | One case each for a wrong active flag, realm, tenant, actor, role and scope. `tenant_admin` has the scope in the product's role catalogue; no permission was added.                                                                  |
| Refused, no token, wrong identity, reused assertion   | An ungranted actor gets `WORKLOAD_CI_TENANT_ACTOR_DENIED`. Four unusable token responses are rejected. A second exchange gets `WORKLOAD_ASSERTION_REPLAYED`; an assertion shared with another step is refused before any request.    |
| Token stays out of logs and files                     | The only log line with the token is `::add-mask::`, which GitHub consumes. The status step now also redacts the test report, evidence record and session record; the case plants a token that only the redaction list can recognise. |
| Session is revoked                                    | Revocation runs even when the check failed. An unconfirmed revocation, or a session still accepted afterwards, is recorded and exits 1.                                                                                              |
| Three sessions stay missing                           | Bank export, `bank_ops_viewer` and cross-tenant are each still listed when a Tenant session is present.                                                                                                                              |
| Offline mode is unchanged                             | The end-to-end file still has 15 passed and 5 skipped, and the other existing files have the same counts. `live-document-runner.test.ts` goes from 47 to 74 cases.                                                                   |

The tests run the workflow's own step scripts against a loopback server that
calls the real `AuthController`, Google verifier, auth guard and JWT service.
The database, Google's public keys and Nest's routing are stood in for. Removing
five of the safeguards on purpose (scope check, 401 readback, shared-assertion
check, redaction entry, run-status check) made 8 of the 74 cases fail. The
`live-document-acceptance` workflow was not triggered and no live case ran.

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/live-document-runner.test.ts
```

#### Local entry point

`local-stack-acceptance.mjs` (SR-LIVE-DOC-001-DEV-3) runs the same five live cases
against a local stack and signs its Tenant user in itself. It now passes that
session as `SR_LIVE_DOC_TENANT_SESSION_TOKEN` too; nothing else in it changed. Its
30 unit cases pass. **The five local cases were not run after this rename**: they
need Docker and four services, which this card does not start. The earlier local
results in `SR-LIVE-DOC-001.md` are for the old name.

#### Read back from deploy-dev run 51300672200

Read-only, attempt 1, commit `bc170a1471af90278e127ab177b41f68952c4ab1`. The run
as a whole failed, later, in the passenger review orders and the quote-expiry
acceptance.

- **`Verify dev endpoints` succeeded** (`Dev health check`, job 158482966619,
  09:56:10-09:56:50Z). Each console answered 2xx to an ID token of the deploy
  service account.
- **Private access is proven for platform-admin only.** The same run enforced no
  public access on it and then reached it with that token. The bank console was
  deployed with `--no-allow-unauthenticated`, but no step removes an older public
  binding, so its 2xx does not show that it is private. The API and the tenant
  console are deployed as public.
- **The Tenant exchange succeeded** (`Issue deployment-machine Tenant acceptance
session`, job 158484637800) for the same actor and tenant used here. That step
  does not check `tenant:billing:read`; this runner does.
- This does not show that a run of this workflow is accepted. Its page checks
  also do not replace the platform-admin metadata case.

Two facts for the original card's list of missing items: this deploy mounted the
three bank signing secrets, and the repository already has a
`SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` secret (dated 2026-10-10). Whether that public
key matches the mounted private key was not checked.

#### Bank roles through the shared dev demo login (for Claude2 to decide)

Available since SR-LIVE-DOC-001-DEV-5 as `bank_login_source=shared_dev_demo_login`;
see "Bank login source" above. `deploy-dev.yml` sets `BANK_CONSOLE_DEMO_LOGIN=true`,
so `POST /api/auth/login` on the shared dev bank console signs a session for
whichever bank and role the caller names, without checking an identity.

| It can show                                                                                    | It cannot show                                                                            |
| :--------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| The deployed console accepts its own signed cookie and rejects a forged one or a changed role  | That a real person was given `bank_finance` or `bank_ops_viewer`                          |
| `bank_finance` can download a statement and `bank_ops_viewer` is refused by the deployed route | That the production sign-in, which needs a verified proxy identity, issues the right role |
| The downloaded statement's signature, checked with an independently supplied public key        | That only an authorised person can obtain the export role on shared dev                   |

It meets "role session" only if a self-chosen demo role is acceptable evidence.
Claude2 decides that in the independent review of SR-LIVE-DOC-001. A run with this
source passing its cases does not decide it. For a standalone check that does
not touch the five official live cases, see "Standalone shared-dev bank
statement check" above (`shared_dev_bank_check_origin`, added by
`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-5`); its receipt sets
`role_source: "dev_demo_login"` and `official_acceptance_satisfied: false` and
never replaces the three real role sessions.

#### Return to the original card

`DOC-LIVE-RUNNER-UPGRADE-20261005` keeps its candidate
`992975969b8e32c402d9a776ee7b090c20724a82`, its independent review and its four
acceptance keys. What it still needs is listed under "Return to the original
card" in the last update of this file.

### Update 2026-12-24: The runner finds its own document samples (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4)

**Gap check.** Base is `origin/dev` `9d16482a3193d938e666843fd082ff0f840ddf0b`,
which contains `2b042c7f` (DEV-3) and `73fa8070` (SR-LIVE-DOC-001-DEV-4). There,
the workflow took the invoice, placard and report only from manual inputs, and no
file in the runner's directory looked them up. `local-stack-acceptance.mjs`
creates its own documents and signs expired links with a local secret, so it
cannot serve a shared deployment. It is unchanged.

**How the lists renew links.** Both lists do the same thing: they return the
stored link while it is valid and sign a new one only when they are read after it
expired (`ensureTenantInvoiceArtifact`, `ensurePlacardArtifact`). An unpublished
placard is reloaded from the database on each read, so after its first expiry it
gets another link every time. The order of the two reads therefore does not
matter, but each list is read once and not again until the cases run. Both
services always sign relative links for 15 minutes; the runner uses the expiry in
the response, not that number.

**Inputs removed.** `live_expired_invoice_path`, `live_placard_path` and
`live_report_path` are replaced by the samples. `live_invoice_path` and
`live_cross_tenant_invoice_path` had no reader. The five case names and their
assertions are unchanged. The invoice case now adds `/api` to a relative link, as
it already did for the renewed link; the path from the local stack already has it.

| Acceptance item                               | Evidence (offline, development VM)                                                                                                                                                                                                   |
| :-------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real product links, used only after expiry    | The product's invoice and placard services sign the links. `ControlledDownloadController` serves each one a second before it expires and answers 410 `CONTROLLED_DOWNLOAD_EXPIRED` afterwards. The values written are the same text. |
| Read once, read only                          | Three GET requests in total. Reading either list again after the expiry returns another link for the same file.                                                                                                                      |
| Wait has a limit; unreadable expiry fails     | 25 minutes is refused without waiting. A clock that stands still stops at the limit. Four unreadable expiry values are refused.                                                                                                      |
| Missing documents, 401, 403, wrong version    | One case per kind and per service. Each exits 1 with the kind or service in the message, waits for nothing and writes nothing.                                                                                                       |
| No link, session or token in logs or evidence | Links and signatures appear only in `add-mask` commands. The workflow's own status step is run on files with three links, one of which is in no variable.                                                                            |
| No `live_target_origin`                       | No request is sent, and the step is skipped in the workflow. The end-to-end file still has 15 passed and 5 skipped.                                                                                                                  |

The tests run the script both in process and as the workflow's own command. The
clock, the wait and the network between consoles and API are stood in for.
Removing 34 safeguards from the script and 8 from the workflow, one at a time,
made at least one case fail each time.

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/ --no-file-parallelism --maxConcurrency=1
```

**Not shown here.** The workflow was not triggered, no live case ran, and the
shared environment was not contacted, so it is not known whether it holds a
usable invoice, placard and report today. The two lists report the version of
their console only: the installed Next.js keeps the console's
`x-drts-candidate-sha` over the API's. The API's own version is checked later, by
the invoice and placard cases. The five local-stack cases were not run again.

**Return to the original card.** After the merge, the Supervisor records the merge
SHA on `DOC-LIVE-RUNNER-UPGRADE-20261005`, for use by `SR-LIVE-DOC-001`. What is
still missing there is listed in the next update. This card does not satisfy any
live acceptance item.

### Update 2026-12-24: The bank login source is chosen at dispatch (SR-LIVE-DOC-001-DEV-5)

**Gap check.** Base is `origin/dev` `5b825772457af952966444ccd6e8f0d0adc8b8a8`,
which contains `73fa8070` (SR-LIVE-DOC-001-DEV-4) and `79e61b74`
(DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4). No branch, PR or commit there obtained
the bank sessions. `local-stack-acceptance.mjs` signs in with a local proxy
secret, so it cannot serve a shared deployment; it is unchanged.

| Acceptance item                                      | Evidence (offline, development VM)                                                                                                                                                                                             |
| :--------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failure before the change                            | At the base, with every other input present, the first live case listed the `bank_finance`, `bank_ops_viewer` and cross-tenant sessions and exited 1 (`01-baseline-first-live-case.log`).                                      |
| Chosen at dispatch, stored cookie by default         | `live-document-gate.test.ts` reads the input. The expressions that feed the two steps are evaluated for both choices: the demo login reads neither secret, and an empty value on one side stays empty.                         |
| One login per role, no signing in the workflow       | Two requests in total, each with the ID token. The console's own functions accept both cookies: `bank_finance` may export, `bank_ops_viewer` may not.                                                                          |
| Refused, no cookie, wrong role or bank               | Nine cases, among them 403 with the demo login closed. Each exits 1, publishes neither session and leaves the reason in `bank-login.json`. Six more end without a usable request, for example without a bank code or ID token. |
| Source, roles, bank code and limitation are recorded | `bank-login.json` and `run-status.json`, for both choices.                                                                                                                                                                     |
| Failed signature names both keys                     | A wrong key, altered content, altered content with a rewritten hash, a missing or unreadable key and an unusable key ID.                                                                                                       |
| No cookie or ID token in logs or files               | All three forms of both cookies and the ID token are planted in every uploaded file; the workflow's own status step removes all of them.                                                                                       |
| Cross-tenant stays missing                           | With both bank sessions present, the first live case still lists it and exits 1.                                                                                                                                               |
| Five live cases unchanged                            | `live-document-acceptance.test.ts` and the gate step are not in the diff.                                                                                                                                                      |

The tests run the workflow's own step scripts against a loopback server that calls
the bank console's real login route and session functions. Next's own server is
stood in for there, so the same step was also run once against the real console
(`next dev --webpack`, demo login open) on this VM: both sessions were obtained,
the cookies arrived URL-encoded, and the third live case passed with them. That
console had no API behind it, so no statement was downloaded.

Removing 22 safeguards one at a time, 16 from the runner and 6 from the workflow,
made at least one case fail each time.

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/ --no-file-parallelism --maxConcurrency=1
```

Result: 316 passed, 5 skipped (the five live cases), exit 0. Logs are in
`.local/sr-live-doc-001-dev-5/` of the main checkout on the development VM.

#### A second tenant on shared dev

Read-only check on 2026-12-24. **No existing way to sign in as a second tenant was
found.** Nothing was added.

| Looked at                               | Found                                                                                                                                                          |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo data                               | `S0002__demo_operational_seed.sql` defines tenant `...0202` (`TEN_PREMIUMCARD`). All four seeded tenant users (`V0029`, `V0085`) belong to `...0201`.          |
| Tenant session of the deploy account    | The documented grants (`internal-key-exceptions.md` §7.9.1) are two actors, both in `...0201`.                                                                 |
| Test members created by other workflows | `shared-dev-password-journey.yml` and the live mail workflow use `...0201`. At that time, `live-invoice-mail-acceptance.yml` did not have a second tenant yet. |
| Repository secrets, names only          | No cross-tenant session. The only `SR_LIVE_DOC_` secret is the bank public key.                                                                                |
| Bank console demo login                 | It signs a bank console cookie. The invoice and report cases need a Tenant console session, so it does not help here.                                          |

Not checked: the shared dev database, and the deployed grants, which are a secret.
A second tenant's member may therefore exist there without a trace in this
repository. Getting this session needs a grant or a member in another tenant,
which is a separate decision.

#### Return to the original card

The Supervisor records the full merge SHA on `SR-LIVE-DOC-001` and
`DOC-LIVE-RUNNER-UPGRADE-20261005`. Their candidates, reviews and acceptance keys
are unchanged, and this card records none of them as met. Still needed there:

- a cross-tenant session; without it every live run fails;
- Claude2's decision on the demo login as role evidence, or two stored cookies;
- confirmation that the public key matches the deployed signing key;
- a shared dev deployment that contains this change, because the workflow checks
  out the same commit that is deployed (`1e57a54869ea6a17f5418d46a9ce986a2087b65e`
  on 2026-12-24, which does not contain it);
- one approved live run. The workflow was not triggered for this card.

### Update 2026-12-24: Standalone shared-dev bank statement signature & key-pair check (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-5)

**Base & gap check.** Base is `origin/dev`
`647773ad3aefe6a025637c1072f932d282bed04d` (fast-forwarded from initial worktree
base `3f41e05609930be387abcdd449c74c53f579ee1f`; the single intervening commit
`647773ad` only touched `live-invoice-mail-acceptance.yml` /
`mailbox_observer.py`). Verified ancestors in `origin/dev`:
`79e61b748706568d598eb2fedae52027b999a404` (`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4`)
and `02ccf46a00fad4f343230f20ddfb7a10898e80b2` (`SR-LIVE-DOC-001-DEV-5`).

| Item                                                                                                                                                     | Covered by `02ccf46a` (`SR-LIVE-DOC-001-DEV-5`)?            | Gap filled by this card                                                                                                                                                                                     |
| :------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo login request & cookie checks (`requestBankDemoLogin`)                                                                                              | Yes, in `live-document-runner.ts`                           | Reused directly; not rewritten                                                                                                                                                                              |
| Download, PDF manifest parsing, independent verifier with fingerprint/key ID (`downloadArtifact`, `runIndependentBankVerifier`, `liveSigningGatePassed`) | Yes, in `live-document-runner.ts`                           | Reused directly; not rewritten                                                                                                                                                                              |
| Strict 403/JSON-no-file-content rejection verifier (`assertRejectedResponse`)                                                                            | Yes, in `live-document-runner.ts`                           | Reused directly; not rewritten                                                                                                                                                                              |
| Standalone workflow input mutually exclusive with `live_target_origin`                                                                                   | No (`live_target_origin` required all 5 live cases to pass) | Added optional `shared_dev_bank_check_origin` + `validate_inputs` mutual-exclusion step                                                                                                                     |
| Google ID token & public-key write step for standalone bank check                                                                                        | No                                                          | Added `id_token_bank_check`, `SR_LIVE_DOC_ID_TOKEN_BANK_CHECK`, and extended `Write live public key from secret`                                                                                            |
| Automatic `/statements` statement discovery + standalone receipt                                                                                         | No                                                          | Added `shared-dev-bank-check.mjs` writing `shared-dev-bank-check.json` (`role_source: "dev_demo_login"`, `official_acceptance_satisfied: false`, 3 missing real sessions)                                   |
| Independent run mode, skip `shared_dev_roundtrip`, separate artifact upload                                                                              | No                                                          | `run-status.json` uses `mode: "shared_dev_bank_check"`, `shared_dev_roundtrip` skipped when input is set, uploaded via `Upload shared-dev bank check receipt`                                               |
| Redaction of standalone bank-check cookies and ID token                                                                                                  | No                                                          | Added `SR_LIVE_DOC_ID_TOKEN_BANK_CHECK`, `SR_LIVE_DOC_BANK_CHECK_SESSION_FINANCE`, and `SR_LIVE_DOC_BANK_CHECK_SESSION_VIEWER` (all 3 cookie forms) and `shared-dev-bank-check.json` to `Record run status` |

#### §0.7 Acceptance evidence (offline, development VM)

| Finding / Acceptance item                                                                                                                                                                                     | Source & modification                                                                                                                                                                                                           | Before (TDD red) -> After                                                                                                                                                                                                                                                                                                                                                                              | Command, exit code, env & evidence                                                                                                                                                                                                                                           | Unverified / external limit                                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Base SHA & no rework of `02ccf46a`                                                                                                                                                                            | `origin/dev` `647773ad3aefe6a025637c1072f932d282bed04d`; gap table above                                                                                                                                                        | Ancestors `79e61b74` & `02ccf46a` confirmed                                                                                                                                                                                                                                                                                                                                                            | `git merge-base --is-ancestor`, exit 0 (development VM)                                                                                                                                                                                                                      | None                                                                                                                                                                                                                                        |
| Downloads PDF from `/statements` & verifies via unmodified `verify_artifact.py`                                                                                                                               | `shared-dev-bank-check.mjs` (`discoverStatementDownloadLink`, `runSharedDevBankCheck`), reusing `live-document-runner.ts`                                                                                                       | Missing module (fail) -> happy path passes in-process and via `./node_modules/.bin/tsx` CLI                                                                                                                                                                                                                                                                                                            | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (loopback server using product `POST /api/auth/login`, `resolveServerSessionRole`, `createPdfSignatureHeaders`)                                                                                                           | Real shared dev run pending deployment containing this change                                                                                                                                                                               |
| Non-zero + concrete reason on wrong key, tampered bytes, `UNSIGNED`, missing/empty/corrupt key, missing/unavailable/expired statement                                                                         | `shared-dev-bank-check.mjs` (`fingerprintPublicKeyPem`, `discoverStatementDownloadLink`, `summarizeVerifierFailure`)                                                                                                            | Missing module -> all negative cases exit 1 with reason in receipt                                                                                                                                                                                                                                                                                                                                     | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (development VM)                                                                                                                                                                                                          | Shared dev statement inventory not queried here                                                                                                                                                                                             |
| `bank_ops_viewer`, role tampering & forged session get 403 without file content                                                                                                                               | `shared-dev-bank-check.mjs` reusing `assertRejectedResponse`                                                                                                                                                                    | Missing module -> 200 PDF, 403 with `%PDF-`, attachment header, and missing tampering message all fail                                                                                                                                                                                                                                                                                                 | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (development VM)                                                                                                                                                                                                          | Live deployed route denial pending shared dev run                                                                                                                                                                                           |
| `x-drts-candidate-sha` verified on every response                                                                                                                                                             | `shared-dev-bank-check.mjs` + `requestBankDemoLogin` + `assertRejectedResponse`                                                                                                                                                 | Missing module -> mismatch/missing SHA on login, `/statements`, PDF 200, and 403 denials all fail                                                                                                                                                                                                                                                                                                      | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (development VM)                                                                                                                                                                                                          | Live header pending shared dev run                                                                                                                                                                                                          |
| Receipt marks `role_source: "dev_demo_login"`, `official_acceptance_satisfied: false`, and 3 missing real role sessions                                                                                       | `shared-dev-bank-check.mjs` (`MISSING_REAL_ROLE_SESSIONS`, `DEMO_LOGIN_LIMITATION`)                                                                                                                                             | Missing module -> receipt asserts exact fields and values                                                                                                                                                                                                                                                                                                                                              | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (development VM)                                                                                                                                                                                                          | Human review of live receipt pending                                                                                                                                                                                                        |
| Does not pass 5 official cases or populate `SR_LIVE_DOC_LIVE_SESSION_COOKIE*`                                                                                                                                 | `.github/workflows/live-document-acceptance.yml` (`shared_dev_bank_check`, `harness`, `gate`)                                                                                                                                   | 6 failures in `live-document-gate.test.ts` -> 52 passed; `gate` still gets `LIVE_TARGET_SUPPLIED=false`                                                                                                                                                                                                                                                                                                | `vitest` (`live-document-gate.test.ts`), exit 0 (development VM)                                                                                                                                                                                                             | Workflow not dispatched                                                                                                                                                                                                                     |
| Skips `shared_dev_roundtrip` during standalone bank check                                                                                                                                                     | `.github/workflows/live-document-acceptance.yml` (`shared_dev_roundtrip.if`, `SHARED_DEV_ROUNDTRIP_ENABLED`)                                                                                                                    | Un-guarded -> guarded with `github.event.inputs.shared_dev_bank_check_origin == ''`                                                                                                                                                                                                                                                                                                                    | `vitest` (`live-document-gate.test.ts`), exit 0 (development VM)                                                                                                                                                                                                             | Workflow not dispatched                                                                                                                                                                                                                     |
| No session/ID token leaks + redaction counterexample test                                                                                                                                                     | `shared-dev-bank-check.mjs` (`maskBankCookie`) + `Record run status` redaction list                                                                                                                                             | Counterexample test confirms planted secrets survive without redaction env, and 0 survive with workflow redaction env                                                                                                                                                                                                                                                                                  | `vitest` (`shared-dev-bank-check.test.ts`), exit 0 (development VM)                                                                                                                                                                                                          | GitHub Actions log masking pending live run                                                                                                                                                                                                 |
| Unchanged behavior & skip rules without new input; full `sr-live-doc-001` suite green                                                                                                                         | Existing 7 files untouched except `live-document-gate.test.ts`                                                                                                                                                                  | Baseline: 316 passed, 5 skipped -> final: 353 passed, 5 skipped (8 files)                                                                                                                                                                                                                                                                                                                              | `pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/ --no-file-parallelism --maxConcurrency=1` & `pnpm exec eslint ...`, exit 0                                                                                | Hosted CI + Claude2 review pending                                                                                                                                                                                                          |
| CI `typecheck` failure on `945dd368dd53b2ab80632b3952bba49844535289` (`CI (integration trunk) / typecheck`, run `51688123948` job `159780568892`: `TS2578`/`TS7016` at `shared-dev-bank-check.test.ts:39,45`) | `tests/unit/system-remediation/sr-live-doc-001/shared-dev-bank-check.test.ts` (moved `// @ts-expect-error -- TS7016` directly above `} from "...mjs";`, matching sibling tests; formatted with Prettier to match `lint-staged`) | `945dd368d` failed hosted `pnpm typecheck:root` (exit 2) -> follow-up candidate passes scoped `tsc --noEmit` (zero diagnostics; `shared-dev-bank-check.test.ts` confirmed in `--listFilesOnly`), `eslint --max-warnings=0`, and post-Prettier `vitest` (`shared-dev-bank-check.test.ts`: 32 passed; pre-Prettier full 8-file suite: 353 passed / 5 skipped)                                            | Scoped `tsc -p <scratch>/tsconfig.sr-live-doc-001.json --noEmit` (inheriting repo `tsconfig.json`, `incremental: false`, repo `baseUrl`/`typeRoots`), exit 0; `eslint --max-warnings=0 ...`, exit 0; `vitest run .../shared-dev-bank-check.test.ts`, exit 0 (development VM) | Full-repo `pnpm typecheck:root` hit local VM limits (2 GB OOM exit 134; 4 GB 240s timeout exit 124 at VM load avg ~17-18); full-repo `typecheck`, remaining hosted CI jobs, and Claude2 independent review pending on the new candidate SHA |
| Review finding 1 on `e2778941531541523e40e5f5a9652624ba4804d1` (PR #4575): `/statements` upstream API degradation & `permission-denied` misreported as `available_signed_statement_pdf`                       | `tests/e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs` (`discoverStatementDownloadLink`), `tests/unit/system-remediation/sr-live-doc-001/shared-dev-bank-check.test.ts`                                       | TDD red on `e27789415`: `degraded` & `permission_denied` reported `missing_items=["available_signed_statement_pdf (acme)"]`, React SSR comment-split banner threw `MissingStatementError` (3 failed) -> fixed to strip HTML comments and throw plain `Error` with specific cause after checking for downloadable links; tightened 3 missing-statement assertions; `available_degraded` still downloads | `vitest run .../shared-dev-bank-check.test.ts .../live-document-gate.test.ts` (TDD red exit 1 -> green after fix) (development VM)                                                                                                                                           | Real shared-dev run against deployed bank console pending                                                                                                                                                                                   |
| Review finding 2 on `e2778941531541523e40e5f5a9652624ba4804d1` (PR #4575): conflicting `live_target_origin` + `shared_dev_bank_check_origin` recorded `mode: "live_acceptance"`                               | `.github/workflows/live-document-acceptance.yml` (`Record run status`), `tests/unit/system-remediation/sr-live-doc-001/live-document-gate.test.ts`, this doc                                                                    | TDD red on `e27789415`: `VALIDATE_INPUTS_OUTCOME=failure`, `LIVE_TARGET_SUPPLIED=true`, `SHARED_DEV_BANK_CHECK_ENABLED=true` gave `mode: "live_acceptance"` -> fixed to `mode: "rejected_inputs"`, `status: "failed"`; `live_target_origin` alone keeps `mode: "live_acceptance"`                                                                                                                      | `vitest run .../live-document-gate.test.ts` (TDD red exit 1 -> green after fix) (development VM)                                                                                                                                                                             | Hosted workflow dispatch not run here                                                                                                                                                                                                       |
| Review finding 3 on `e2778941531541523e40e5f5a9652624ba4804d1` (PR #4575): missing unit tests for non-matching 403 `FORBIDDEN` denial messages and non-loopback `http://` origin rejection                    | `tests/unit/system-remediation/sr-live-doc-001/shared-dev-bank-check.test.ts`                                                                                                                                                   | Added 2 `Tenant scope mismatch` 403 `it.each` cases (`reject_bank_ops_viewer`, `reject_forged_session`) and 2 non-loopback `http://` origin cases asserting `fetchSpy` not called before rejection                                                                                                                                                                                                     | `vitest run .../shared-dev-bank-check.test.ts` (exit 0) (development VM)                                                                                                                                                                                                     | None (regression coverage added)                                                                                                                                                                                                            |

**Return to original cards.** After Claude2 independent review, CI, and merge to
`dev`, report the full merge SHA and test results back to
`DOC-LIVE-RUNNER-UPGRADE-20261005` and `SR-LIVE-DOC-001`. Only after a commit
containing this change is deployed to shared dev should `SR-LIVE-DOC-001`
dispatch one standalone check (`shared_dev_bank_check_origin`) using that
deployed SHA and hand the receipt to a reviewer who did not write this runner.
Passing proves only public-key pairing, valid PDF signature, and route denials.
The three real role sessions, the five official live acceptance cases, and the
four acceptance keys on `DOC-LIVE-RUNNER-UPGRADE-20261005` / `SR-LIVE-DOC-001`
all remain pending.

### Update 2026-12-25: Standalone bank check runs from reviewed tool version on dev (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-6)

**Base & gap check.** Base is `origin/dev`
`6c7b625cf0c729ed1a5a1fdaf76672cac2590149` (fast-forwarded from initial worktree
base `7bd3d8251fdece9cc03d592d79dc5ed3891e2d93`; the single intervening commit
`6c7b625c` only touched `apps/voice-media-worker` / voice tests). Confirmed:

- `bde55b162bba97ddde78918c77f9175c41dd8897` (`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-5`)
  is an ancestor of `origin/dev`, with zero commits since `bde55b16` touching
  `.github/workflows/live-document-acceptance.yml`,
  `tests/e2e/system-remediation/sr-live-doc-001/`, or
  `tests/unit/system-remediation/sr-live-doc-001/` (no duplicate fix).
- Deployed shared dev commit `1e57a54869ea6a17f5418d46a9ce986a2087b65e` does not
  contain `tests/e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs`.
- `tests/unit/system-remediation/sr-bank-003/verify_artifact.py` SHA-256 is
  `a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde` (identical
  at `1e57a548` and `HEAD`, and untouched by this change).
- The repository's default branch is `main`, whose copy of
  `.github/workflows/live-document-acceptance.yml` predates
  `shared_dev_bank_check_origin`; standalone bank-check dispatches must pass
  `--ref dev`.

**Audit for `HEAD == CANDIDATE_SHA` assumptions in existing tests.** Grepped all
files under `tests/unit/system-remediation/sr-live-doc-001/` and
`tests/e2e/system-remediation/sr-live-doc-001/` for `HEAD`, `rev-parse`,
`CANDIDATE_SHA`, `WORKFLOW_SHA`, `GITHUB_SHA`, and `resolveRuntimeShaBinding`:

- Only `local-stack-acceptance.mjs` checks `CANDIDATE_SHA` against
  `git rev-parse HEAD` (its unit test passes synthetic SHA arguments directly).
  It is a local Docker entry point and is not run by
  `.github/workflows/live-document-acceptance.yml`.
- All 8 test files executed by the workflow were also run empirically with
  `CANDIDATE_SHA=1e57a54869ea6a17f5418d46a9ce986a2087b65e`,
  `WORKFLOW_SHA=$(git rev-parse HEAD)`, and
  `SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN=https://bank.example.invalid`:
  **371 passed, 5 skipped (the 5 live cases only), 0 failed**. No existing test
  outside the task scope required modification.

#### §0.7 Acceptance evidence (offline, development VM)

| Finding / Acceptance item                                                                                                               | Source & modification                                                                                                         | Before (TDD red) -> After                                                                                                                                                                                                                                                                                                    | Command, exit code, env & evidence                                                                                                                                    | Unverified / external limit                                    |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| Base `origin/dev` SHA & `bde55b16` ancestor, no duplicate fix                                                                           | `origin/dev` `6c7b625cf0c729ed1a5a1fdaf76672cac2590149`                                                                       | Ancestor `bde55b16` confirmed; `1e57a548` lacks `shared-dev-bank-check.mjs`; 0 intervening commits on workflow/sr-live-doc-001                                                                                                                                                                                               | `git merge-base --is-ancestor`, `git log`, `git ls-tree`, exit 0 (development VM)                                                                                     | None                                                           |
| Offline repro before fix: missing `shared-dev-bank-check.mjs` on deployed SHA                                                           | `tests/unit/system-remediation/sr-live-doc-001/live-document-gate.test.ts` (temp git fixture + real workflow steps)           | 4 failed / 53 passed: checkout resolved `deployedSha` without `shared-dev-bank-check.mjs`, ref expr mismatched, `verify_checkout` exited 0 on `HEAD != WORKFLOW_SHA`, `run-status.json` lacked separated fields -> 57 passed                                                                                                 | `.local/doc-live-runner-upgrade-20261005-dev-6/01-tdd-red-gate.log` (TDD red) -> `vitest run .../live-document-gate.test.ts`, exit 0 (development VM)                 | None                                                           |
| Only `shared_dev_bank_check_origin != ''` checks out `github.sha`; no toggle added                                                      | `.github/workflows/live-document-acceptance.yml` (`checkout.with.ref`); `workflow_dispatch.inputs` unchanged (9 inputs)       | Old `candidate_sha \|\| github.sha` -> `shared_dev_bank_check_origin != '' && github.sha \|\| candidate_sha \|\| github.sha`                                                                                                                                                                                                 | `live-document-gate.test.ts` evaluates all 4 input combinations + confirms 9 inputs, exit 0 (development VM)                                                          | Hosted workflow dispatch not run here                          |
| Bank check verifies `HEAD == WORKFLOW_SHA` and `origin/dev` ancestry; other modes keep `HEAD == CANDIDATE_SHA`                          | `.github/workflows/live-document-acceptance.yml` (`verify_checkout` immediately after `checkout`, before `auth`)              | Old step ran after `id_token_platform` and required `HEAD == CANDIDATE_SHA` -> mode-aware check with `origin/dev` ancestry gate for bank-check only                                                                                                                                                                          | `live-document-gate.test.ts` tests mismatch, invalid SHA, unmerged SHA, missing `origin/dev` ref (all exit 1) and non-bank-check unmerged candidate (exit 0), exit 0  | Hosted workflow checkout not run here                          |
| Deployed SHA still verified by `x-drts-candidate-sha == CANDIDATE_SHA` on every response                                                | `shared-dev-bank-check.mjs` + `live-document-runner.ts` (unchanged checks) + `shared-dev-bank-check.test.ts`                  | Added explicit counterexample returning tool `workflowSha` on `/statements` and PDF 200 -> exits 1 with `x-drts-candidate-sha` error                                                                                                                                                                                         | `vitest run .../shared-dev-bank-check.test.ts` (45 passed), exit 0 (development VM)                                                                                   | Live shared dev response headers pending approved run          |
| Receipt & `run-status.json` separate `candidate_sha`, `workflow_sha`/`tool_sha`, `verify_artifact_sha256`, and offline-test attribution | `.github/workflows/live-document-acceptance.yml` (`Record run status`); `shared-dev-bank-check.mjs` (`runSharedDevBankCheck`) | Added `tool_sha`, `checkout_target`, `checked_out_sha`, `offline_tests_subject` (`tool_version` vs `candidate_version`), `offline_tests_sha`, `verify_artifact_path`, `verify_artifact_sha256`, `validate_inputs_outcome`, `verify_checkout_outcome`; fails closed on invalid `WORKFLOW_SHA` or missing `verify_artifact.py` | `live-document-gate.test.ts` (57 passed) & `shared-dev-bank-check.test.ts` (45 passed), exit 0 (development VM)                                                       | Live receipt artifact pending approved run                     |
| Existing negative tests (wrong key, `UNSIGNED`, missing statement, SHA mismatch) retained and passing                                   | `tests/unit/system-remediation/sr-live-doc-001/shared-dev-bank-check.test.ts`                                                 | All 40 prior cases retained + 5 new DEV-6 cases (45 passed)                                                                                                                                                                                                                                                                  | `vitest run` full 8-file suite, exit 0 (development VM)                                                                                                               | None                                                           |
| Receipt keeps `role_source: "dev_demo_login"`, `official_acceptance_satisfied: false`, and 3 missing real role sessions                 | `shared-dev-bank-check.mjs` (`MISSING_REAL_ROLE_SESSIONS`, `DEMO_LOGIN_LIMITATION`)                                           | Unchanged fields verified in happy-path and CLI tests                                                                                                                                                                                                                                                                        | `shared-dev-bank-check.test.ts`, exit 0 (development VM)                                                                                                              | Human / official role-session acceptance pending               |
| Five live cases & gate unchanged; `verify_artifact.py` & product code untouched                                                         | `git diff --name-only origin/dev` lists only the 5 `write_scopes` files                                                       | Gate step untouched; 5 live case names match                                                                                                                                                                                                                                                                                 | `git diff --name-only origin/dev` & workflow `gate` step (`371 passed, 5 of 5 live cases skipped`), exit 0                                                            | None                                                           |
| Full `sr-live-doc-001` unit + offline e2e suite green with only 5 live skips                                                            | All 8 suites executed with `CANDIDATE_SHA=1e57a548...` and `WORKFLOW_SHA=HEAD`                                                | 361 passed / 5 skipped (baseline) -> 371 passed / 5 skipped (+5 gate, +5 bank-check)                                                                                                                                                                                                                                         | `vitest run` + workflow `gate` step + `eslint --max-warnings=0` + `prettier --check` + scoped `tsc --noEmit`, exit 0 (development VM)                                 | Full-repo `typecheck` and hosted CI pending after push/handoff |
| Docs updated with `--ref dev` trigger and replacement of deploy-first limitation                                                        | `docs/04-uat/system-remediation-20260906/live-document-acceptance-runner.md`                                                  | Updated "Standalone shared-dev bank statement check" and added this update                                                                                                                                                                                                                                                   | Content & Prettier check, exit 0                                                                                                                                      | None                                                           |
| Round 1 reopen on `4a02d3aef` (PR #4611) — Required 1: `tool_sha` wrong outside bank-check mode                                         | `.github/workflows/live-document-acceptance.yml` (`Record run status`), `live-document-gate.test.ts`, this doc                | On `4a02d3aef`: `live_acceptance` and `runner_validation` recorded `tool_sha=workflow_sha` (Claude2 `sim.log` & `02-round1-reopen-red.log`, exit 1) -> fixed to `workflow_sha` in bank-check mode, `candidate_sha` in other modes, `null` in `rejected_inputs` (matching `offline_tests_sha`); `workflow_sha` unchanged      | `.local/doc-live-runner-upgrade-20261005-dev-6/02-round1-reopen-red.log` (exit 1) -> `vitest run` full 8-file suite + `Record run status` mode probe (development VM) | Hosted CI pending after Round 2 push/handoff                   |
| Round 1 reopen on `4a02d3aef` (PR #4611) — Required 2: `VERIFY_CHECKOUT_OUTCOME` / `VALIDATE_INPUTS_OUTCOME` env wiring untested        | `tests/unit/system-remediation/sr-live-doc-001/live-document-gate.test.ts`                                                    | Previously deleting those `env` lines left all 57 tests green -> now asserts `VERIFY_CHECKOUT_OUTCOME`, `VALIDATE_INPUTS_OUTCOME`, `WORKFLOW_SHA`, `CANDIDATE_SHA`, `validateInputsStep.id`, and `verify_checkout` lacks `continue-on-error: true`                                                                           | `vitest run .../live-document-gate.test.ts`, exit 0 (development VM)                                                                                                  | None                                                           |
| Round 1 reopen on `4a02d3aef` (PR #4611) — Nit: header comment line 10 omitted standalone bank-check exception                          | `.github/workflows/live-document-acceptance.yml` (lines 10-16)                                                                | Previously stated checkout always uses candidate SHA -> updated to note standalone shared-dev bank check exception                                                                                                                                                                                                           | `prettier --check .github/workflows/live-document-acceptance.yml`, exit 0                                                                                             | None                                                           |
| Claude2 independent review, CI, and merge to `dev` on same SHA                                                                          | PR #4611 (Round 2 handoff after fixing `4a02d3aef`)                                                                           | Round 1 reopened on `4a02d3aef` -> all findings fixed locally, pending single push + handoff                                                                                                                                                                                                                                 | Pending                                                                                                                                                               | Hosted CI + Claude2 review + merge to `dev`                    |

**Return to original cards (`DOC-LIVE-RUNNER-UPGRADE-20261005` and `SR-LIVE-DOC-001`).**
This card replaces the prior requirement in the DEV-5 update above to wait for a
shared-dev redeployment containing `shared-dev-bank-check.mjs`. Once Claude2
review, CI, and merge to `dev` complete, record the full merge SHA back on both
`DOC-LIVE-RUNNER-UPGRADE-20261005` and `SR-LIVE-DOC-001`. When no deployment or
other shared acceptance run is active, the Supervisor schedules one live run via
`SR-LIVE-DOC-001`:

```sh
gh workflow run live-document-acceptance.yml \
  --ref dev \
  -f candidate_sha=<full 40-char SHA currently deployed on shared dev> \
  -f shared_dev_bank_check_origin=https://<shared dev bank-console origin>
```

Required repository configuration: `DEV_GCP_PROJECT_ID`, `DEV_WIF_PROVIDER`,
`DEV_WIF_SERVICE_ACCOUNT`, and `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM`. No workflow
was triggered, no deployment or data creation occurred, and no local service,
browser, or Docker container was started for this card. The three real role
sessions, five official live acceptance cases, and four acceptance keys on
`DOC-LIVE-RUNNER-UPGRADE-20261005` / `SR-LIVE-DOC-001` remain pending.

### Update 2026-12-25: Wire second-tenant temporary login and dedicated test tenant into live mode (SR-LIVE-DOC-001-DEV-7)

**Base & gap check.** Base is `origin/dev`
`b718227c787f91354d122c4a2d816116ba573ee7`. Verified ancestors in `origin/dev`:
`462719e06c1fad64707eaf0fd32915a2b3bd7c15` (`SR-LIVE-DOC-001-DEV-6`) and
`31566ea94eb642e1497478f5bbeb253a187d9b25`
(`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-6`). Zero intervening commits touched
`.github/workflows/live-document-acceptance.yml`,
`tests/e2e/shared-dev-second-tenant/`, or `tests/unit/shared-dev-second-tenant/`
(no duplicate wiring).

**Full-repo secret grep.**
`git grep -n "secrets\.SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT"` returns
**0 matches** in workflows or product/runner code (the only match is the
negative assertion string in
`tests/unit/system-remediation/sr-live-doc-001/live-document-runner.test.ts:2862`).
`SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT` remains only as the child-process
environment variable name passed by `second-tenant-session.ts run --` to
`vitest` (and read by `live-document-acceptance.test.ts`,
`live-document-runner.ts`, `local-stack-acceptance.mjs`, and
`shared-dev-bank-check.mjs`).

**Time budget (job `timeout-minutes: 45`, Google ID token TTL: 60 min).**

| Phase                                                           | Budget                               |
| :-------------------------------------------------------------- | :----------------------------------- |
| Prep (checkout, install, WIF auth, bank login, tenant session)  | ~4 min                               |
| Wait for sampled document links to expire (`MAX_WAIT_MS`)       | 20 min                               |
| Second-tenant setup (check/create tenant, invite, mail, login)  | ~7 min                               |
| `vitest` under wrapper (`SECOND_TENANT_TIME_LIMIT_SECONDS=480`) | 8 min                                |
| Cleanup, revoke, status record, artifact upload                 | ~4 min                               |
| **Total**                                                       | **43 min <= 45 min < 60 min ID TTL** |

**ID token replay safety.** Live mode mints dedicated tokens
`id_token_second_tenant_api` (audience
`https://drts-dev-api-r6ykdme3wa-uc.a.run.app`, matching `liveOrigin("api")`)
and `id_token_second_tenant_admin` (audience
`https://drts-dev-platform-admin-web-r6ykdme3wa-uc.a.run.app`, matching
`liveOrigin("admin")`). Neither is written to `GITHUB_ENV` or passed to the
`vitest` child process. They cannot trigger `WORKLOAD_ASSERTION_REPLAYED`:

- `tests/e2e/agency-portal-business/shared-dev-password-journey-live.ts:363`
  sends the invoker tokens solely in `x-serverless-authorization` (for Cloud Run
  IAM ingress), never in `x-drts-google-id-token`.
- `apps/api/src/modules/auth/google-workload-identity.adapter.ts:27,302-322`
  reads only `x-drts-google-id-token` and calls
  `consumeWorkloadIdentityAssertion` there.
- `apps/api/src/modules/auth/auth.controller.ts:2306,2593` performs the one-shot
  exchange assertion check only on `POST /api/auth/token`.
- `apps/api/src/common/auth/bootstrap-auth.guard.ts:879-902` runs the Google
  ID token fallback only when `policy.allowedRealms` is strictly `["system"]`;
  all tenant/platform routes ignore it.
- `apps/platform-admin-web/app/control-plane-proxy/[...path]/route.ts:116-196`
  strips incoming auth headers via blocklist and mints its own metadata identity
  token when proxying to the API.

**Sequential execution policy.** Live mode shares
`concurrency.group: shared-dev-password-journey` (`cancel-in-progress: false`)
with `.github/workflows/shared-dev-password-journey.yml` and
`.github/workflows/live-invoice-mail-acceptance.yml`; all other modes keep
`live-document-acceptance-<candidate_sha || github.sha>`. Because the test
mailbox is shared, **`shared-dev-password-journey.yml`,
`live-invoice-mail-acceptance.yml`, `live-mail-acceptance.yml`,
`deploy-dev.yml`, and live `live-document-acceptance.yml` must execute
sequentially (never concurrently).**

**`SR-LIVE-INVOICE-MAIL-20261007` reuse.** `SR-LIVE-INVOICE-MAIL-20261007-DEV-3`
(2026-12-25) wired the invoice mail acceptance to the same dedicated test tenant
(`tenant-sr-live-doc-second-tenant`) and to the temporary `tenant_viewer` login
from `second-tenant-session.ts run --`. When DEV-7 was delivered, that workflow
could not reuse either: it accepted only a UUID tenant ID, needed a
`tenant_admin` registered in dev WIF, and required the second tenant to have a
downloadable invoice or eligible trips. All three requirements have been removed.
See `SR-LIVE-INVOICE-MAIL-20261007.md` for the replacement checks and limits.

#### §0.7 Acceptance evidence (offline, development VM)

| Finding / Acceptance item                                                   | Source & modification                                                                                                         | Before (TDD red) -> After                                                                                                                                                   | Command, exit code, env & evidence                                                                  | Unverified / external limit                          |
| :-------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :--------------------------------------------------- |
| Base SHA `b718227c`, ancestors `462719e0` & `31566ea9`, no duplicate wiring | `git merge-base --is-ancestor`, `git log`                                                                                     | Confirmed ancestors; 0 intervening commits on workflow or second-tenant files                                                                                               | `git rev-parse`, `git merge-base --is-ancestor`, exit 0 (development VM)                            | None                                                 |
| TDD red before fix: live mode lacks cross-tenant login                      | `live-document-runner.test.ts` (`SR-LIVE-DOC-001-DEV-7`)                                                                      | Failed on unmodified workflow: `secrets.SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT` present, no wrapper, `listMissingLiveInputs` returned cross-tenant -> green           | `.local/sr-live-doc-001-dev-7/01-tdd-red.log` (exit 1) -> `vitest run`, exit 0 (development VM)     | None                                                 |
| Ephemeral cross-tenant session via `run --`, child env only                 | `.github/workflows/live-document-acceptance.yml` (`harness`), `live-document-runner.test.ts`                                  | Wraps `vitest` with `second-tenant-session.ts run --`, `tee` outside; parent env has no session, child env has `listMissingLiveInputs == []`                                | `vitest run .../live-document-runner.test.ts` (136 passed), exit 0 (development VM)                 | Real shared dev run pending                          |
| Zero reads of `secrets.SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT`        | `.github/workflows/live-document-acceptance.yml` (env & redaction list removed)                                               | Removed secret mapping with no fallback; full-repo grep returns 0 workflow/code secret reads                                                                                | `git grep -n "secrets\.SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT"` (test assertion only), exit 0 | None                                                 |
| `always()` cleanup step & fail-closed status gating                         | `.github/workflows/live-document-acceptance.yml` (`second_tenant_cleanup`, `Record run status`), `live-document-gate.test.ts` | Runs on failure/timeout/cancel (`always()`), no `continue-on-error`; `run-status.json` fails if step non-success or either receipt missing/unconfirmed                      | `vitest run .../live-document-gate.test.ts` (61 passed), exit 0 (development VM)                    | Actual GitHub cancellation grace window untested     |
| Dedicated test tenant create-once/reuse, no 0202, no SQL/seed/migration     | `tests/e2e/shared-dev-second-tenant/second-tenant-session.ts` (`SECOND_TENANT_SPEC`, `findTenant`, `ensureTenant`)            | Replaced `0202` with `sr_live_doc_second_tenant` (`tenant-sr-live-doc-second-tenant`, `.invalid` email); creates once via `sendPrivileged`, reuses on rerun, 0 emails       | `vitest run .../second-tenant-session.test.ts` (110 passed), exit 0 (development VM)                | Real shared dev tenant creation pending              |
| Stops without modification on name mismatch, inactive, or wrong ID/code     | `second-tenant-session.ts`, `second-tenant-session.test.ts`                                                                   | Tested `tenant_name_mismatch`, `tenant_not_active`, `tenant_mismatch`, `tenant_create_failed`, duplicate match, and cleanup edge cases -> 0 member writes, 0 emails         | `vitest run .../second-tenant-session.test.ts`, exit 0 (development VM)                             | None                                                 |
| New tenant `tenant_viewer` gets 404 invoice / 403 report                    | `second-tenant-session.test.ts` (`new World({ createTenant: false })`)                                                        | Freshly created dedicated tenant returns `200 []`, `404 NOT_FOUND`, `403 REPORT_JOB_TENANT_SCOPE_FORBIDDEN` (counterexample without scopes returns `403 AUTH_SCOPE_DENIED`) | `vitest run .../second-tenant-session.test.ts`, exit 0 (development VM)                             | Live deployed check pending                          |
| Live mode checks out `origin/dev` tool SHA; separate `run-status.json`      | `.github/workflows/live-document-acceptance.yml` (`checkout`, `verify_checkout`, `Record run status`)                         | Live mode checks `HEAD == WORKFLOW_SHA` + `origin/dev` ancestry; `candidate_sha` stays deployed SHA, `tool_sha` & `offline_tests_sha` record `workflow_sha`                 | `vitest run .../live-document-gate.test.ts`, exit 0 (development VM)                                | Hosted checkout pending                              |
| Offline & standalone bank-check modes unchanged; negative cases kept        | `live-document-gate.test.ts`, `shared-dev-bank-check.test.ts`, `live-document-samples.test.ts`                                | All existing modes and negative cases remain green; `runner_validation` keeps `tool_sha == candidate_sha`                                                                   | Full 9-file suite (`490 passed, 5 skipped, 0 failed`), exit 0 (development VM)                      | None                                                 |
| Shared concurrency group in live mode only                                  | `.github/workflows/live-document-acceptance.yml` (`concurrency`)                                                              | Matches `shared-dev-password-journey` (`cancel-in-progress: false`) in live mode; per-SHA group otherwise                                                                   | `vitest run .../live-document-gate.test.ts`, exit 0 (development VM)                                | Hosted queue serialization untested                  |
| Budget < job timeout < 60m ID token lifetime; replay-safe tokens            | Workflow `timeout-minutes: 45`, `SECOND_TENANT_TIME_LIMIT_SECONDS=480`, `id_token_second_tenant_api/admin`                    | 43m <= 45m < 60m; real `GoogleWorkloadIdentityAdapter` + `BootstrapAuthGuard` test proves one-shot replay rejection and zero collision with `x-serverless-authorization`    | `vitest run .../live-document-runner.test.ts` + source citations above, exit 0 (development VM)     | Hosted token minting pending                         |
| All 9 uploaded files redact sessions/tokens/emails/passwords/invites        | Workflow `Record run status` (fixed escaped-JSON password & `%2B` email regex; moved `roundtrip_path` into JSON redaction)    | Counterexample confirms opaque ID tokens survive without env vars; with full env all 9 uploaded files contain 0 planted secrets                                             | `vitest run .../live-document-runner.test.ts`, exit 0 (development VM)                              | GitHub Actions `::add-mask::` rendering untested     |
| Five live cases unchanged; gate, types, lint, prettier, workflow syntax     | `live-document-acceptance.test.ts` & `gate` untouched; 7 files inside `write_scopes`                                          | 15 passed / 5 skipped (only the 5 live cases); scoped `tsc`, `eslint --max-warnings=0`, `prettier --check`, YAML/`bash -n`/`py_compile`, `test_workflow_timeouts.py` all 0  | All checks executed on development VM, exit 0                                                       | Full-repo `typecheck` & hosted CI pending after push |
| No trigger/deploy/mail/acceptance keys; Claude2 review & CI before merge    | Offline dev only; draft PR against `dev`                                                                                      | Not triggered, not deployed, no mail sent, 0 formal acceptance keys recorded                                                                                                | Pending push, draft PR, CI, and Claude2 review                                                      | Hosted CI + Claude2 review + merge to `dev`          |

**Return to original cards (`SR-LIVE-DOC-001` and `DOC-LIVE-RUNNER-UPGRADE-20261005`).**
After Claude2 review, CI, and merge to `dev`, record the full merge SHA back on
both cards. When no deployment or other shared-mailbox workflow is running, the
Supervisor triggers live mode with:

```sh
gh workflow run live-document-acceptance.yml \
  --ref dev \
  -f candidate_sha=a8a8440a91ed3a017dd55e4f47660e9f7bf948ef \
  -f live_target_origin=https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app \
  -f live_api_origin=https://drts-dev-api-r6ykdme3wa-uc.a.run.app \
  -f live_tenant_console_origin=https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app \
  -f live_platform_admin_origin=https://drts-dev-platform-admin-web-r6ykdme3wa-uc.a.run.app \
  -f live_bank_code=<authorized bank tenant code> \
  -f live_statement_path=/artifacts/statements/<authorized statement id>.pdf \
  -f bank_login_source=<stored_cookie or shared_dev_demo_login>
```

(Replace `candidate_sha` if shared dev has moved beyond `publish/v2026.12.25.0`.)
Still missing before formal acceptance on `SR-LIVE-DOC-001` /
`DOC-LIVE-RUNNER-UPGRADE-20261005`: one approved hosted live run, verification
that `pwd-tenant` is in `drts-dev-smtp-recipient-allowlist`, shared dev document
sample availability (invoice, placard, report), confirmation that
`SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` matches the deployed bank signing key, and
Claude2's decision on `shared_dev_demo_login` vs two stored bank cookies. No
formal acceptance key is recorded by this card.

### Update 2026-12-26: The runner makes a missing invoice through the product (DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-8)

**Base.** `origin/dev` `5aa3009506ccc9191984a34dd0aea4b3f2de5449`. It contains
`79e61b74` (DEV-4, the sample step) and `0119c364` (SR-LIVE-DOC-001-DEV-7).

**What failed.** The formal run 51871442058 (job 160369363015) against
`a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` stopped in `document_samples` with
`Missing: a tenant invoice with a manifest hash and a download link (0 listed).`
None of the five live cases ran. The placard and the report were available. The
record is in the section `SR-LIVE-DOC-001-DEV-8` of `SR-LIVE-DOC-001.md`, in
commit `95104acd64c7865eda8d358a449c6fcd975b1db6`, merged to `dev` as
`e7b3ece6f3f72056b97247c319122f5852dd302a` (#4739) after this card's base. The seed
writes
`billing.tenant_invoices`, but the product lists `billing.phase1_tenant_invoices`,
which only the generate API fills. The step could only read, so it could never
get past an empty list.

**Interface differences found.** `invoice-fixture.ts` is the fixture of
`SR-LIVE-INVOICE-MAIL-20261007`. It stays as it is and is not imported here:

| Point                 | `live-document-samples.mjs` (base)                     | `invoice-fixture.ts`                                   | Now in `live-document-samples.mjs`                                     |
| :-------------------- | :----------------------------------------------------- | :----------------------------------------------------- | :--------------------------------------------------------------------- |
| Where it reads        | Tenant console, session cookie                         | API, bearer session and `x-tenant-id`                  | Console as before; the API only when an invoice has to be made         |
| Field names           | As sent (`artifact_url`)                               | Converted (`artifactUrl`)                              | As sent                                                                |
| No usable invoice     | Stops                                                  | Asks for 12 closed months                              | Asks for the same 12 months                                            |
| "No eligible trips"   | Not handled                                            | Any 400 with `VALIDATION_ERROR`                        | Also the exact message; an invalid or open period has the same code    |
| No clear answer, 5xx  | Not handled                                            | Stops                                                  | Reads the list once, then stops; never sends again                     |
| Unusable new invoice  | Not handled                                            | Goes on to the next month, which can make several      | Stops                                                                  |
| Months already billed | Not handled                                            | Asked for again                                        | Left out                                                               |
| Target                | Any origin                                             | Allowed origins, project and tenant (`validateTarget`) | Making one needs the registered project, API origin and console origin |
| Link                  | Kept, used after its own expiry                        | Downloaded at once, not kept                           | Kept, used after its own expiry                                        |
| File behind the link  | Checked by the invoice case, after the link is renewed | Downloaded and hashed before selection                 | Unchanged                                                              |

The generate contract is the same in the deployed version and in the base:
`git diff a8a8440a 5aa30095 -- apps/api/src/modules/billing-settlement` is empty.
`generateTenantInvoice` recognises a repeated period only in the memory of the
instance that answers. A lost request that is sent again can therefore make a
second invoice, which is why the step never does that.

#### §0.7 Acceptance evidence (offline, development VM)

The tests use the product's `BillingSettlementController`, its service, its error
format, its PDF and its download controller. Trips enter through the product's
own trip-completed handler. The network, the clock, the wait and the database are
stood in for. Logs are in
`.local/doc-live-runner-upgrade-20261005-dev-8/` of the main workspace.

| Acceptance item                                       | Change and test                                                                                                | Before → after                                                                                                                                                                    | Not shown here                            |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------- |
| Base and interface differences recorded               | This section                                                                                                   | Not applicable                                                                                                                                                                    | None                                      |
| Empty list with status 200 reproduced offline         | `makes one through the product API …` run against the base script                                              | Base: exit 1 with `(0 listed)` although October has an eligible trip; 40 failed, 52 passed (`01-red-before-fix.log`) → 92 passed                                                  | None                                      |
| A usable invoice is kept, with its link               | `findInvoice`; `reads each list once … makes no invoice when one is usable`                                    | Three GET requests, no POST, still one invoice; the link written is the text the product signed                                                                                   | None                                      |
| Only the registered tenant, environment and version   | `makeInvoice`, `readInvoices`; `sends nothing to the API when …`, `writes nothing when the API itself runs …`  | Another project, API origin, console origin, API version or tenant: no POST. The three repository variables, read on 2026-12-26, match the origins and project of run 51871442058 | None                                      |
| No trips, no access and wrong version told apart      | `hasNoEligibleTrips`, `requireAccess`, `requireCandidate`; `says so when no closed month …`, `is refused by …` | Different messages, exit 1 each; also run as the workflow's own command (12 requests, exit 1). Other 400s and the same text from another version are not "no trips"               | None                                      |
| No database write, no change to trips or invoices     | The only POST is the generate API; `nor bill its month again`                                                  | Months with a listed invoice are left out. An unclear answer never leads to a second request                                                                                      | None                                      |
| Real expiry, five cases, signature and role negatives | `live-document-acceptance.test.ts`, `live-document-runner.ts` and the gate step are untouched                  | The new link works one second before its expiry and answers 410 afterwards. The end-to-end file still has 15 passed and 5 skipped                                                 | The five live cases did not run           |
| Offline tests for all outcomes                        | `live-document-samples.test.ts`, `live-document-gate.test.ts`                                                  | 53 cases before, 92 now. Weakening 28 safeguards and selection rules of the new code, one at a time, made at least one case fail each time (`06-mutants.txt`)                     | None                                      |
| CI, Gemini2's review and merge                        | One candidate                                                                                                  | Pending when this was written                                                                                                                                                     | Recorded by the candidate lifecycle       |
| No formal run, deployment or acceptance key           | Nothing was dispatched and shared dev was not contacted                                                        | Not applicable                                                                                                                                                                    | One authorised formal run is still needed |

```sh
pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/ --no-file-parallelism --maxConcurrency=1
```

Result on the development VM, run as three groups at the same time: 8 files, 419
passed, 5 skipped (the five live cases), 0 failed, exit 0 (`02-samples-gate.log`,
`03-runner-e2e.log`, `04-other.log`). ESLint with no warnings, Prettier, a scoped
`tsc` over the two changed test files (`05-tsc-scoped.log`) and
`tools/ci/test_workflow_timeouts.py` exit 0. The full typecheck runs in CI.

**Still unknown.** Whether tenant `...0201` has a finished `business_dispatch`
trip in a closed month on shared dev. The seeds have none: they never write
`ops.phase1_driver_tasks`, and a local database with only the seeds answered "no
eligible trips" for all 12 months (`SR-LIVE-DOC-001-DEV-8`,
`.local/sr-live-doc-001-dev-8/repro/result.txt`). If shared dev has none either,
the next formal run stops with the "no eligible trips" line above, and the trip
has to come from a real product journey. A trip that finishes in December 2026
counts from 2027-01-01 00:00 UTC. This card does not create one.

**Return to the original cards.** `DOC-LIVE-RUNNER-UPGRADE-20261005` keeps its
candidate `992975969b8e32c402d9a776ee7b090c20724a82`, its review and its four
acceptance keys. After the merge, the merge SHA is recorded on this card and on
`SR-LIVE-DOC-001`, where the next formal run uses `--ref dev` as before. This card
records no acceptance key.
