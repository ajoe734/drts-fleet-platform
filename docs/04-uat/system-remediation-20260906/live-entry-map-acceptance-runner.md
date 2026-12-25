# SR-LIVE-ENTRY-MAP-RUNNER-001: live entry & map acceptance runner

- Task: `SR-LIVE-ENTRY-MAP-RUNNER-001`
- Owner: `Claude2`
- Reviewer: `Claude`
- Parents (consumers): `SR-LIVE-ENTRY-001`, `SR-LIVE-MAP-001` (both blocked
  pending `SR-RELEASE-001`; this producer has no dependency on either parent
  or on `SR-RELEASE-001`, so it introduces no dependency cycle)
- Status of this document: written by the runner's owner at implementation
  time. Section 5 ("Real run evidence") is filled in after the workflow
  actually executes on GitHub-hosted runners against a deployed target — it
  is not authoritative until then. This VM does not permit starting product
  dev/preview/HTTP/browser servers or making live network calls, so no real
  run has happened yet as of this document's initial commit.

## 1. What this task is, and what it is not

This task implements the **runner** — the workflow, input-validation logic,
and evidence recording — that lets `SR-LIVE-ENTRY-001` and `SR-LIVE-MAP-001`
later execute real live acceptance. It does **not** itself constitute parent
live acceptance:

- Completing this producer proves the runner exists, is fail-closed, and its
  input-validation behavior is covered by real (non-network) unit tests.
- It does **not** prove any specific deployed environment currently passes
  entry or map acceptance — that requires an actual GitHub Actions run
  against a real deployed candidate, with real credentials and a real
  authorized role session, which only happens after this producer merges and
  the workflow is dispatched with real secrets/vars configured.
- No parent live acceptance (`SR-LIVE-ENTRY-001`, `SR-LIVE-MAP-001`) may be
  inferred from this producer being `done`.

This task also does not modify either existing verifier it reuses
(`operations/verification/verify-iam-staging-live.mjs`,
`operations/verification/verify-google-map-provider-live.mjs`) or the shared
UAT harness (`tests/e2e/system-remediation/shared/`) — both are invoked
exactly as they already exist, as read dependencies.

## 2. What was built, and where

Two independent runner scripts, each pure/injectable for unit testing and
only touching the network/subprocess when executed directly by the workflow:

| File                                                                        | Profile | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/e2e/system-remediation/sr-live-entry-001/entry-session.ts`           | entry   | Preflights inputs, checks that `deploy-dev.yml`, `live-mail-acceptance.yml`, `live-invoice-mail-acceptance.yml`, and `live-document-acceptance.yml` have no active/scheduled runs, validates the WIF service account (forbidding `drts-dev-live-map-observer` / `drts-dev-live-map`), mints a fresh Google ID token via IAM Credentials `generateIdToken`, exchanges it for the pre-registered shared-dev `tenant_admin` session strictly in-process (never writing `GITHUB_ENV`), registers revocation before checking the `auth/token` SHA header, supports abort-signal cancellation, and guarantees revocation via `POST /api/auth/logout` in `finally`.                                                                      |
| `tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts` | entry   | Fail-closed input validation, then invokes the existing `verify-iam-staging-live.mjs` unmodified (with `GH_TOKEN`/`GITHUB_TOKEN`/WIF env vars stripped), then runs positive, unauthenticated, and authenticated forbidden (`403`) realm-role HTTP boundary checks using the per-run short-lived WIF `tenant_admin` session from `entry-session.ts` (never a static secret or fixture/demo persona), verifies `x-drts-candidate-sha`, handles `SIGINT`/`SIGTERM` by aborting checks and running revocation before exiting non-zero, records `issued=true, revocation_confirmed=...` (token omitted), and fails closed if session revocation is unconfirmed. Proves API authorization boundaries ONLY (not human/Google/IAP login). |
| `tests/e2e/system-remediation/sr-live-map-001/map-acceptance-runner.ts`     | map     | Fail-closed input validation (including an explicit `DRTS_LIVE_MAP_TEST_AUTHORIZED=true` gate so zero billed provider calls happen without explicit authorization), then invokes the existing `verify-google-map-provider-live.mjs` unmodified (live Geocoding, Routes, and Maps JS checks), then records exit status and total call latency.                                                                                                                                                                                                                                                                                                                                                                                     |

Both scripts:

- Export `validate*RunnerInputs` and `run*Acceptance` as pure functions that
  accept an environment object / injected dependencies and never touch
  `fetch`/`child_process` themselves — real subprocess/network access lives
  only in each file's `real*` helper functions, wired up only inside `main()`,
  which only executes when the file is the process entry point
  (`pnpm exec tsx <file>`). This is what makes the unit tests below able to
  run with zero network access.
- Use `UatEvidenceRecorder` (`tests/e2e/system-remediation/shared/
evidence-recorder.ts`) to build a redacted evidence bundle (PII/secret
  redaction via the shared `redactPii`/`redactObject`, applied automatically
  by the recorder's own `recordHttpCall`/`recordConsole`/`recordError`
  methods) and write it to a JSON file that the workflow uploads as an
  artifact on every run, pass or fail.
- Fail closed on missing/invalid input rather than falling back to any
  historical staging default — every target origin must be explicitly listed
  in an env-supplied allowlist (`DRTS_LIVE_ENTRY_ALLOWED_TARGETS` /
  `DRTS_LIVE_MAP_ALLOWED_TARGETS`).

The workflow, `.github/workflows/live-entry-map-acceptance.yml`, has two
independent `workflow_dispatch` jobs (`entry-acceptance`, `map-acceptance`),
each individually toggleable via boolean inputs. Both jobs:

1. Validate `candidate_sha` is a full 40-character SHA.
2. Check out exactly that SHA and verify `git rev-parse HEAD` resolves to it
   (checked-out-SHA verification — matches the pattern used by
   `host-acceptance.yml`).
3. Run the corresponding runner script via `pnpm exec tsx`, which separately
   verifies the **deployed** target reports the same candidate SHA (entry
   profile, via the `x-drts-candidate-sha` response header convention already
   established in `tests/e2e/operational-browser-acceptance.spec.ts`) or
   simply proves live reachability/correctness of the configured provider
   endpoints (map profile, which has no per-request SHA header to check).
4. Record a machine-readable `run-status.json` and gate on it.
5. Upload the execution log, redacted evidence JSON, and run status as
   artifacts with `if: always()`, so a failing run still produces evidence.

Neither job starts a local server, builds a product app, or deploys
anything — both assume a separate deploy workflow already published the
candidate to the target origins supplied via repository variables/secrets.

## 3. Fail-closed behavior (what a wrong/incomplete input does)

Both profiles are designed so misuse fails loudly rather than silently
passing or falling back to a weaker check:

- **Wrong/malformed candidate SHA** — rejected before any subprocess or
  network call (`DRTS_CANDIDATE_SHA` must match `^[0-9a-f]{40}$`).
- **Unsafe / cross-origin routes (hardened by `SR-LIVE-ENTRY-001-DEV`)** —
  entry profile: `DRTS_LIVE_ENTRY_POSITIVE_ROUTE`,
  `DRTS_LIVE_ENTRY_NEGATIVE_ROUTE`, and `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` must
  each be a non-empty single-slash same-origin path (starting with `/`, never
  `//`, no backslashes `\`, no ASCII control characters), and their resolved
  `URL` origin must match `DRTS_LIVE_ENTRY_API_ORIGIN` with empty username and
  password. This is enforced in `validateEntryRunnerInputs`, re-checked at the
  start of `runEntryAcceptance` before invoking dependencies, and re-checked
  in `realCheckRoleBoundary` for all three URLs before sending any HTTP
  request.
- **Disallowed expected status codes (hardened by `SR-LIVE-ENTRY-001-DEV`)** —
  entry profile: `DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS` accepts only `2xx`
  (`200`–`299`); `DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS` (unauthenticated
  rejection) accepts only `401` or `403`;
  `DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS` (optional override; defaults to
  `403` when omitted) accepts only `403`. Every other value fails closed in
  `validateEntryRunnerInputs` and `runEntryAcceptance`.
- **Wrong target** — any origin not present in the explicit
  `DRTS_LIVE_*_ALLOWED_TARGETS` allowlist is rejected, including origins that
  look like the verifiers' own historical staging defaults.
- **Absent authorization / wrong grant** — entry profile: missing or out-of-grant
  `DEV_GCP_PROJECT_ID`, `DRTS_LIVE_ENTRY_TEST_TENANT_ID`,
  `DRTS_LIVE_ENTRY_TENANT_ACTOR_ID`, or `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE`
  (must be `"tenant_admin"` for the pre-registered shared-dev WIF grant) is
  rejected before any network call. No static session secret is accepted or
  used. `drts-dev-live-map-observer` and `drts-dev-live-map` service accounts
  are explicitly forbidden. Map profile: missing any
  of the three Google Maps provider keys, or `DRTS_LIVE_MAP_TEST_AUTHORIZED`
  not being exactly `"true"`, is rejected before any billed call is made.
- **Concurrent overlap refusal & guaranteed revocation (`SR-LIVE-ENTRY-001-DEV-3`)** —
  re-issuing the shared test `tenant_admin` (`10000000-0000-0000-0000-000000000901`)
  invalidates any other active session for that identity. `entry-session.ts`
  refuses to start whenever `deploy-dev.yml`, `live-mail-acceptance.yml`,
  `live-invoice-mail-acceptance.yml`, or `live-document-acceptance.yml` has an
  active or scheduled run. The issued token stays strictly in-process (never
  written to `GITHUB_ENV`). On `auth/token` 2xx, the token is extracted, masked,
  and registered for revocation _before_ checking `x-drts-candidate-sha` (SHA
  mismatch or absence still revokes and fails closed). The workflow launches
  `tsx` with `exec` so cancellation and `timeout-minutes: 15` deliver
  `SIGINT`/`SIGTERM` directly; `entry-acceptance-runner.ts` traps both signals,
  aborts in-flight checks, runs `POST /api/auth/logout`, writes a `failed`
  evidence bundle, and exits non-zero. Revocation is attempted on success,
  failure, timeout, signal cancellation, and partial bootstrap failure, and
  forces a non-zero exit whenever revocation is not explicitly confirmed
  (`revoked: true` and `logged_out: true`). Even if a termination signal arrives
  during logout teardown, `runEntryAcceptance` still marks the evidence bundle
  `failed` and exits non-zero. Evidence records `issued=true` and
  `revocation_confirmed` (`true` or `false`) without the token, and the runner
  strips `GH_TOKEN`, `GITHUB_TOKEN`, and WIF token/service-account env vars from
  the child environment when spawning the unmodified
  `verify-iam-staging-live.mjs` subprocess. **Hard-termination
  limit**: `SIGKILL` or runner host loss cannot execute in-process cleanup; an
  issued `tenant_admin` token remains valid until the API's 8-hour TTL expires
  (`capOpsSessionExpiry("8h", ...)` in `auth.controller.ts`) unless superseded
  or revoked out-of-band.
- **Evidence boundary (`SR-LIVE-ENTRY-001-DEV-3`)** — the short-lived WIF
  session proves API authorization boundaries ONLY and MUST NOT be counted as
  human browser, Google OIDC, or Cloud Run IAP workforce login evidence.
  Login evidence comes from journey receipts; Google OIDC and IAP login remain
  missing gaps in `SR-LIVE-ENTRY-001`.
- **Remaining gap in unmodified `verify-iam-staging-live.mjs`** — lines
  `220-223` (Check 6) send an anonymous raw `fetch` to private `platformOrigin`
  (bypassing `request()`/`iapToken` at lines `60`, `92-106`), and line `226`
  accepts `200`/`403`; lines `149-152`, `173-177`, `199-207`, and `236-239`
  send anonymous raw `fetch` to `tenantOrigin` (currently public in dev, but
  conflicting with the 2026-10-05 ruling for any private URL); lines `54-58`
  parse `--ops-origin` without querying it. This runner does not modify that
  script.
- **Wrong role** — entry profile: the supplied `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE`
  must both appear in an explicit `DRTS_LIVE_ENTRY_AUTHORIZED_ROLES`
  allowlist for the run _and_ not match any known UAT fixture/demo persona
  name or contain a fixture-like marker (`demo`, `fixture`, `mock`, `sample`,
  `sandbox`) — a fixture persona used in live mode is rejected even if
  someone adds it to the allowlist by mistake.
- **Authenticated privilege-escalation boundary (hardened by `SR-LIVE-ENTRY-001-DEV`, migrated to short-lived session by `SR-LIVE-ENTRY-001-DEV-3`)** —
  entry profile: reuses the per-run in-process short-lived `tenant_admin`
  session (no static secret, no new IAM/SA) against
  `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` and requires HTTP
  `403`. Any other status (including `200`, `204`, or `401`) fails the run.
  Evidence records the unauthenticated rejection (`actorRole: "unauthenticated"`)
  and authenticated forbidden rejection
  (`actorRole: "<authorizedRole>:forbidden"`) as separate HTTP calls and
  separate console lines, and redacts tracked secrets, JWTs, `Bearer` headers,
  all email addresses, passwords, and `::add-mask::` directives from logs,
  errors, and serialized evidence JSON.
- **Partial / skipped / zero-assertion results** — both runners require every
  expected section marker from the underlying verifier's own stdout to be
  present (seven `verify-iam-staging-live.mjs` check sections; all three
  `verify-google-map-provider-live.mjs` `*_SMOKE=PASS` markers). In the entry
  profile, `verify-iam-staging-live.mjs`'s completion summary must also report
  at least one passed assertion (`passed >= 1`); `0 assertions passed, 0 failures.`
  fails closed. A verifier subprocess that crashes partway through, or that
  the workflow accidentally invokes with the wrong flags and produces fewer
  checks than expected, is treated as a failure — not a partial pass and not a
  skip.
- **Checked-out vs. requested SHA drift** — if the workflow's own checkout
  step somehow resolved a different SHA than requested, `runEntryAcceptance`/
  `runMapAcceptance` independently re-check `WORKFLOW_SHA === candidateSha`
  and fail if they differ (defense in depth beyond the workflow-level
  `git rev-parse HEAD` check).
- **Deployed vs. requested SHA drift (entry profile only)** — if the live
  target's `x-drts-candidate-sha` response header does not match the
  requested candidate, the run fails even if every other check passed,
  preventing a stale/rolled-back deployment from producing a false pass.

## 4. Unit test coverage (VM-safe, no network)

`pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/
tests/unit/system-remediation/sr-live-map-001/` — 34 tests, all passing as of
this document's initial commit, all using injected fake
`invokeVerifier`/`checkRoleBoundary` dependencies. Each test file also spies
on `globalThis.fetch` and throws if the orchestration function under test
calls it directly, as a guardrail that the pure functions never reach the
network themselves — only the `real*` helpers wired up in `main()` do, and
`main()` is never invoked by the unit tests.

Covered per profile: valid-input acceptance, missing/malformed candidate SHA,
target outside the allowlist, absent authorization, role outside the
allowlist, fixture/demo persona rejection, verifier non-zero exit, partial
verifier output (missing check sections/markers), verifier-reported internal
failures, role-boundary status mismatches (entry only), deployed-SHA mismatch
(entry only), and evidence redaction (secrets/tokens/keys never appear in the
serialized evidence bundle).

## 5. Real run evidence

`<filled in after the workflow is actually dispatched on GitHub-hosted
runners against a deployed target with real repository vars/secrets
configured — not before>`

Required repository configuration before a real run can produce evidence
(none of these are set by this task; they are deployment/ops configuration):

- Vars: `DRTS_LIVE_ENTRY_ALLOWED_TARGETS`, `DRTS_LIVE_ENTRY_API_ORIGIN`,
  `DRTS_LIVE_ENTRY_TENANT_ORIGIN`, `DRTS_LIVE_ENTRY_PLATFORM_ORIGIN`,
  `DRTS_LIVE_ENTRY_OPS_ORIGIN`, `DRTS_LIVE_ENTRY_AUTHORIZED_ROLES`,
  `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE`, `DRTS_LIVE_ENTRY_POSITIVE_ROUTE`,
  `DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS`,
  `DRTS_LIVE_ENTRY_NEGATIVE_ROUTE`, `DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS`,
  `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` (new in `SR-LIVE-ENTRY-001-DEV`; required
  single-slash same-origin route that the configured role must receive HTTP
  `403` on; missing value fails closed, never skipped),
  `DEV_GCP_PROJECT_ID` (`drts-dev-devcc-20260825`),
  `DRTS_LIVE_ENTRY_TEST_TENANT_ID` (defaults to `vars.DRTS_LIVE_MAIL_TEST_TENANT_ID` in workflow),
  `DRTS_LIVE_ENTRY_TENANT_ACTOR_ID` (defaults to `vars.DRTS_LIVE_MAIL_TENANT_ACTOR_ID` in workflow),
  `DRTS_LIVE_MAP_TEST_AUTHORIZED`, `DRTS_LIVE_MAP_ALLOWED_TARGETS`,
  `DRTS_LIVE_MAP_TEST_ORIGIN`, `DRTS_LIVE_MAP_AUTHORIZED_ROUTE_LABELS`,
  `DRTS_LIVE_MAP_AUTHORIZED_ROUTE_LABEL`.
- Optional override (no workflow env entry needed): `DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS`
  defaults to `403` when omitted and rejects any value other than `403`.
- Secrets: existing `DEV_WIF_PROVIDER` and `DEV_WIF_SERVICE_ACCOUNT` (used by
  `entry-acceptance` to mint a per-run short-lived `tenant_admin` session
  in-process; the retired static entry session secret has been removed),
  `GOOGLE_MAPS_GEOCODING_API_KEY`, `GOOGLE_MAPS_ROUTES_API_KEY`,
  `GOOGLE_MAPS_BROWSER_KEY`.

### Still required from operator before live `entry-acceptance` execution

Completing `SR-LIVE-ENTRY-001-DEV` hardens the runner code and workflow wiring
only; it does **not** mean `SR-LIVE-ENTRY-001` live entry acceptance passed.
Before dispatching `entry-acceptance` on GitHub-hosted runners, an operator
must still provide:

1. Repository variable `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` (a real single-slash
   same-origin API route for which `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE` lacks
   permission and must receive HTTP `403`).
2. Existing entry repository variables (`DRTS_LIVE_ENTRY_ALLOWED_TARGETS`,
   `DRTS_LIVE_ENTRY_API_ORIGIN`, `DRTS_LIVE_ENTRY_TENANT_ORIGIN`,
   `DRTS_LIVE_ENTRY_PLATFORM_ORIGIN`, `DRTS_LIVE_ENTRY_OPS_ORIGIN`,
   `DRTS_LIVE_ENTRY_AUTHORIZED_ROLES`, `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE`
   (must be `tenant_admin` for the existing pre-registered WIF grant),
   `DRTS_LIVE_ENTRY_POSITIVE_ROUTE`, `DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS`,
   `DRTS_LIVE_ENTRY_NEGATIVE_ROUTE`, `DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS`,
   `DEV_GCP_PROJECT_ID` (`drts-dev-devcc-20260825`),
   `DRTS_LIVE_ENTRY_TEST_TENANT_ID` (or `DRTS_LIVE_MAIL_TEST_TENANT_ID`),
   `DRTS_LIVE_ENTRY_TENANT_ACTOR_ID` (or `DRTS_LIVE_MAIL_TENANT_ACTOR_ID`).
3. Ensure no `deploy-dev.yml`, `live-mail-acceptance.yml`,
   `live-invoice-mail-acceptance.yml`, or `live-document-acceptance.yml` run
   is active/scheduled during `entry-acceptance` (re-issuing the shared
   `tenant_admin` session invalidates concurrent sessions). No static session
   secret is needed; existing `DEV_WIF_PROVIDER` / `DEV_WIF_SERVICE_ACCOUNT`
   are reused.
4. The parent card `SR-LIVE-ENTRY-001`'s four external evidence items and
   Google login prerequisite remain pending; hand back the merged full SHA and
   `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` to `SR-LIVE-ENTRY-001` after merge.

## 6. CI / merge status

`<filled in by the owner once pushed>`

## 7. Independent review

`<filled in by the reviewer — do not self-approve>`

## 8. `SR-LIVE-ENTRY-001-DEV` hardening & delivery evidence

- Development task: `SR-LIVE-ENTRY-001-DEV` (owner: `Gemini2`, reviewer: `Claude2`)
- Parent task (`development_for`): `SR-LIVE-ENTRY-001` (unchanged; external acceptance remains pending)
- Base SHA (`origin/dev`): `3829383c02f4f1023f2882ae2811cceaff00f7ab`
- New required repository variable: `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` (no new secret)
- Untouched boundaries: `operations/verification/verify-iam-staging-live.mjs`, `jobs.map-acceptance` in `.github/workflows/live-entry-map-acceptance.yml`, live IAM/DNS/OAuth/env values, and no workflow dispatch.

### 8.1 Old-vs-new counterexample comparison (`3829383c0` → hardened working tree)

All checks ran locally on this VM with injected doubles only (`globalThis.fetch` mocked to throw inside `runEntryAcceptance`; `fetchMock` injected into `realCheckRoleBoundary`); zero deployed environments were contacted.

| Counterexample                                                                                   | Old behavior at `3829383c0`                                                                                                                                             | New behavior (`SR-LIVE-ENTRY-001-DEV`)                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Positive/negative/forbidden route `https://attacker.example.com/steal`                           | `validateEntryRunnerInputs` did not throw; `new URL(route, origin)` resolved to `https://attacker.example.com/steal` (would send request + `Bearer` token cross-origin) | Rejected with `EntryRunnerInputError` in `validateEntryRunnerInputs`, `runEntryAcceptance`, and `realCheckRoleBoundary` before any request (`fetchMock` call count = 0) |
| Double-slash route `//attacker.example.com/steal`                                                | `validateEntryRunnerInputs` did not throw; `new URL` resolved to `https://attacker.example.com/steal`                                                                   | Rejected with `EntryRunnerInputError` before any request (`fetchMock` call count = 0)                                                                                   |
| Backslash routes `\\attacker.example.com/steal`, `/\attacker.example.com/steal`, `/ops\dispatch` | `validateEntryRunnerInputs` did not throw; `new URL` resolved `\\` and `/\` to `https://attacker.example.com/steal`                                                     | Rejected with `EntryRunnerInputError` before any request (`fetchMock` call count = 0)                                                                                   |
| Control-character bypass `/\t/attacker.example.com/steal`                                        | `validateEntryRunnerInputs` did not throw; `new URL` resolved to `https://attacker.example.com/steal`                                                                   | Rejected with `EntryRunnerInputError` before any request                                                                                                                |
| Non-2xx `DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS` (`302`, `404`, `500`)                         | `validateEntryRunnerInputs` accepted any integer `100..599`                                                                                                             | Rejected with `EntryRunnerInputError` (`/2xx HTTP status code/`)                                                                                                        |
| Non-401/403 `DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS` (`200`, `404`, `500`)                     | `validateEntryRunnerInputs` accepted any integer `100..599`                                                                                                             | Rejected with `EntryRunnerInputError` (`/401 or 403/`)                                                                                                                  |
| Non-403 `DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS` (`200`, `401`, `404`, `500`)                 | Variable did not exist; no forbidden-route validation                                                                                                                   | Optional override defaults to `403`; any other value rejected with `EntryRunnerInputError` (`/403/`)                                                                    |
| Missing `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE`                                                        | `validateEntryRunnerInputs` did not throw                                                                                                                               | Rejected with `EntryRunnerInputError`                                                                                                                                   |
| Verifier summary `0 assertions passed, 0 failures.`                                              | `runEntryAcceptance` returned `status: "passed"`                                                                                                                        | `runEntryAcceptance` returns `status: "failed"` (`0 passed assertion(s); at least 1 passing assertion is required`)                                                     |
| Authenticated forbidden route returning HTTP `200` (also `204`, `401`)                           | Ignored by `runEntryAcceptance`; returned `status: "passed"`                                                                                                            | `runEntryAcceptance` returns `status: "failed"` (`forbidden-boundary request ... received HTTP 200, expected 403`)                                                      |

### 8.2 Delivery verification matrix (`AI_COLLABORATION_GUIDE.md` §0.7)

| Acceptance item                                                                  | Source file & symbol                                                                                                                                                                                            | Old reproduction → new result                                                                                                                                           | Verification command & exit code                                                                   | Unverified / external limit                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Single-slash same-origin route validation for positive/negative/forbidden routes | `tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts` (`resolveSameOriginRouteUrl`, `requireSameOriginRoute`, `validateEntryRunnerInputs`, `runEntryAcceptance`, `realCheckRoleBoundary`) | `3829383c0`: WHATWG `node -e` probe resolved all 5 payloads to `https://attacker.example.com/steal`; red-phase Vitest exit 1 (7 failed) → new: rejected before any call | `pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/` (exit 0, 32/32 passed)     | Live deployed route behavior awaits `SR-LIVE-ENTRY-001` external run     |
| Absolute URL, double-slash, backslash rejected before sending any request        | Same + `tests/unit/system-remediation/sr-live-entry-001/entry-acceptance-runner.test.ts` (`realCheckRoleBoundary` suite)                                                                                        | `3829383c0`: accepted in `validateEntryRunnerInputs` → new: throws `EntryRunnerInputError`, `fetchMock` not called                                                      | Same Vitest command (exit 0)                                                                       | Same as above                                                            |
| Expected status tightening (positive `2xx`, unauth `401`/`403`, forbidden `403`) | `parseHttpStatusCode`, `requirePositiveExpectedStatus`, `requireNegativeExpectedStatus`, `requireForbiddenExpectedStatus`, `assertExpectedStatusConfig`                                                         | `3829383c0`: accepted `302`/`404`/`500` positive and `200`/`404`/`500` negative → new: rejected                                                                         | Same Vitest command (exit 0)                                                                       | Same as above                                                            |
| Zero passed assertions fails closed                                              | `runEntryAcceptance` (`VERIFIER_SUMMARY_PATTERN` check)                                                                                                                                                         | `3829383c0`: returned `passed` for `0 assertions passed, 0 failures.` → new: returns `failed`                                                                           | Same Vitest command (exit 0)                                                                       | Same as above                                                            |
| Same role session forbidden route must return `403`; `2xx` fails overall         | `realCheckRoleBoundary`, `runEntryAcceptance`, `.github/workflows/live-entry-map-acceptance.yml` (`DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE`)                                                                            | `3829383c0`: no forbidden check, `forbiddenStatus: 200` returned `passed` → new: `200`/`204`/`401` all return `failed`                                                  | Same Vitest command (exit 0) + YAML parse check (exit 0)                                           | Operator must set `vars.DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE` before live run |
| Evidence separates unauthenticated vs forbidden rejection and leaks no raw token | `runEntryAcceptance`, `redactSessionToken`, `main`                                                                                                                                                              | New: `httpCalls` records `"unauthenticated"` and `"<role>:forbidden"` separately; console logs label each separately; raw token & `Bearer <token>` stripped             | Same Vitest command (exit 0)                                                                       | Real deployment evidence awaits `SR-LIVE-ENTRY-001`                      |
| Existing tests pass & `map-acceptance` job unchanged                             | `.github/workflows/live-entry-map-acceptance.yml`, `tests/unit/system-remediation/sr-live-map-001/map-acceptance-runner.test.ts`                                                                                | Only 1 line added under `jobs.entry-acceptance.env`; `jobs.map-acceptance` untouched                                                                                    | `vitest` map runner + `evidence_gate_checks.py` + `eslint` + `typecheck:root` + `prettier --check` | Hosted CI runs after handoff                                             |
| Independent `Claude2` review + CI before merge to `dev`                          | Draft PR on `gemini2/sr-live-entry-001-dev`                                                                                                                                                                     | Pending handoff                                                                                                                                                         | Pending post-handoff                                                                               | Claude2 review & hosted CI pending                                       |
