# VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211 — R03 F13

## 2026-12-15 follow-up on VA-G04 in PR #3972

[Run 49376761548](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49376761548)
attempt 1 tested `01b3e716c2fd7350452e484a70f5b86028f2ee1c` against
`668749672b415755ffab6729345936581f36f3cb`. Checkout and the hosted PG
artifact identify the temporary merge as `8ac7b7c41bafb480dc0e973be098a999b20ddad1`.
[Shard 1 step 9](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49376761548/job/152024135125#step:9:1)
exited 1 with 5332 passes, 51 skips and two failed assertions in one file.
The [report](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49376761548/artifacts/16813560023)
first shows `voice-w7-sip-replay-prep/replay.test.ts:61` in the batch,
then line 75 in the individual case. Both saw `eligible` for VA-G04.
The two failed aggregate jobs inherited this failure. Shards 2, 3 and 4
passed the pickup, Google bridge and customer-service geo units respectively.

The [VA-G04 script](../../fixtures/voice-customer-service/cases-86.json#L6673)
only identifies a mall. [The replay provider](../voice-w7-sip-replay-prep/geo-seam.ts#L34)
explicitly sets `requiresEntranceSelection`. The conversational selector
had discarded that distinction when relaxing the metadata checks for taxis.
The same replay passes with the base service. Neither the script nor the
shared replay, ports or session code changed in this repair. PRs #3887 and
#3968 leave the selector and these dedicated tests to #3972.

| Finding / acceptance                                                          | Production path and change                                                                                                                                                                                                                                                                                                                       | Before and after                                                                                                                                                                                 | Evidence and limits                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| F13 / VA-G04 mall centroid                                                    | `VoiceLocationService.executeConversationalResolve` asks for an entrance when the provider explicitly requires a meeting point for pickup and neither a provider point, entrance or zone nor a passenger entrance or relation identifies it.                                                                                                     | Base service passed both checks. The previous head failed both. The repair returns `resolved`, `needs_input` and `entrance_selection_required`.                                                  | A below. The unchanged W7 replay exercises the production geo bridge with synthetic map data.                       |
| F13 continued dialogue                                                        | `pickup.test.ts` uses the official bridge, real GeoService and revision repository with only GeoProvider replaced. A landmark and mobility restriction alone leave the question open. Refining with 東側大門 or 後面 and selecting again records a passenger note, keeps the original coordinates and leaves entrance and pickup point IDs null. | Previous head passed 14/16 and prematurely accepted both mall cases. The fix passed 16/16 including ordinary hospital and restaurant pickups, provider choice, autonomous and curbside controls. | B below. Booking confirmation remains a separate transactional step.                                                |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review` | [Previous integration job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49376761548/job/151993248015) steps 15–16 and [report 16809212617](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49376761548/artifacts/16809212617)                                                                                         | Previous head passed 231/231 hosted PG cases across 13 files, including all eight here with zero skips. Shard 4 skipped the eight DB cases in its unit run.                                      | New head requires fresh hosted CI and PG, Claude2 review, merge and acceptance. Only collection ran locally for PG. |

### Commands and evidence

Tested code and cases are at `995263b738d1b15e4d6cc2eaca8495e1483dfce9`.
The next commit updates only this record. Use `E`, `D`, `I` and `NODE_PATH`
from the original command block below. Machine logs are under the canonical
root's `.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/` (`L`).
`152024135125-step9-filtered.log` and `49376761548-shards-verified.json`
record checkout, the first error and the four digest-checked shard reports.

```bash
W7=tests/unit/voice-w7-sip-replay-prep/replay.test.ts
REPLAY_CASE=VA-G04 timeout 90s pnpm exec vitest run --config "$E/installed.config.ts" "$W7" -t 'selects the unchanged|VA-G04'
timeout 100s pnpm exec vitest run --config "$E/installed.config.ts" "$D/pickup.test.ts"
timeout 235s pnpm exec vitest run --config "$E/installed.config.ts" --maxWorkers=3 tests/unit/voice-customer-service tests/unit/voice-r03-geo-* tests/unit/voice-r03-qualification-20261210 tests/unit/voice-r03-confirm-tx-dispatch-20261210 tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts "$W7"
```

- A used the first command with the base service loaded via `git show` in
  `base-service.config.ts` (exit 0), the previous head (exit 1) and the fix
  (exit 0). Each run selected two tests and filtered out ten. See
  `g04-668749672-repro.log`, `g04-01b3e716c.log` and `g04-995263b73.log`.
- B ran the same 16 cases against the service from fetched dev
  `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d` (7 passed, 9 failed, exit 1),
  the previous head (exit 1) and the repair (exit 0). See `g04-pickup-<short SHA>.log`.
  The unfiltered third command passed 430/430 tests in 35 files (exit 0),
  including all 55 replay tests. See `g04-affected-995263b73.log`.
- The scoped TypeScript, ESLint, coverage and PG collection commands below
  exited 0. Broken dependency links required the existing package store,
  `--typeRoots "$PWD/node_modules/.pnpm/@types+node@24.12.2/node_modules/@types"`
  with `$L/local-config-0afe0e186/tsconfig.json`, and
  `node --import "$L/g04-eslint-resolution.mjs" node_modules/eslint/bin/eslint.js`
  for the installed `@eslint/js` 9.39.4. See `g04-tsc-resolved-995263b73.log`,
  `g04-lint-resolved-995263b73.log`, `g04-coverage-995263b73.log` and
  `g04-collect-995263b73.log`. No installation or local services were needed.

## 2026-12-14 follow-up on the PostgreSQL failure in PR #3972

Claude2 approved `3365500b745c7f5006f3b9c5d4ed3d33062dfc4a`. The
[integration job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49362456463/job/151931724978)
tested that head against `b88c58b8c` at GitHub's temporary merge
`0da4cee22b3153bfe5898b2635b353aad520938f`. The [PostgreSQL report](https://github.com/ajoe734/drts-fleet-platform/actions/runs/49362456463/artifacts/16800930980)
has 229 passes, one failure and zero skipped (exit 1). Six of this task's
seven cases passed. At line 611 the hospital case expected a successful
order with wheelchair equipment. The bridge returned `unavailable` after
the eligibility and spoken address checks had passed.

[Booking SD §6.4](../../../docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md#64-地址服務區與乘車需求的領域映射)
requires an exception when equipment cannot be verified.
`VoiceDomainToolPorts.executeConfirmedProposalEffect` forwards the requested
capabilities to `VoiceBookingDraftService.qualifyResolved`. The current
`vehicle-eligibility/booking-requirements.ts` validator rejects any nonempty
list. The ports rethrow that error and `native-voice-route.ts` returns
`CAPABILITY_UNAVAILABLE`. Only the dedicated integration test changed at
`0afe0e186fb7b25de48a29af81cd0221f0d8c32f`. The closeout adds this evidence.

| Finding / acceptance                                                          | Production path                                                                                 | Reproduction and change                                                                                                                                                                                                                    | Verification                                                                                                                                              | Pending                                                                                 |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| F13 hospital pickup with a vehicle requirement                                | `prepare_booking` → native playback → `respond_to_confirmation` → `validateBookingRequirements` | Kept 急診門口, wheelchair, 不能過馬路 and the explicit equipment request. The test observes and rethrows the actual ports error, checks both error codes, the original armed confirmation and absence of orders, receipts and order links. | Failing job above. Direct validator probe on the original SHA returned 409 `BOOKING_REQUIREMENTS_UNSUPPORTED` for wheelchair and accepted the empty list. | New hosted PG run must verify the exact error and transaction rollback.                 |
| F13 driver-visible notes on qualified orders                                  | Same caller, real order and qualification repositories                                          | A separate hospital case retains 急診門口 and 不能過馬路 without an equipment request. Both that case and the bento shop require a succeeded receipt, both addresses, ownership checks and a consumed confirmation.                        | The original bento case passed on hosted PG. All eight revised cases collect.                                                                             | Hosted PG for the revised suite.                                                        |
| F13 location and refusal controls                                             | Official conversational bridge and real location service                                        | Rechecked `origin/dev` at `668749672b415755ffab6729345936581f36f3cb`. Five location decisions and the first accessible choice still failed there.                                                                                          | 6 failed, 7 passed on dev (exit 1), 13 passed on the fix (exit 0). Expanded regression passed 372 tests in 34 files with zero skipped.                    | No live provider or UI session.                                                         |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review` | [PR #3972](https://github.com/ajoe734/drts-fleet-platform/pull/3972)                            | Prior approval applies only to the failed head.                                                                                                                                                                                            | New head and run IDs belong in the PR and task state.                                                                                                     | Same-SHA CI including the no-skip gate, fresh independent review, merge and acceptance. |

### Follow-up commands and evidence

The command block below the original verification applies with Node 22.23.2,
pnpm 10.33.0, Vitest 4.1.4 and TypeScript 5.9.3. The broad unit command also
includes `tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`.
Broken dependency links initially prevented imports and type resolution.
The final commands resolve existing pnpm packages through local paths.
No package installation or local PostgreSQL execution occurred.

Logs for this round are under the canonical root's
`.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/` (`L`).
The worktree's local configs are preserved in `$L/local-config-0afe0e186/`.

- `151931724978-assertion.log` and `16800930980.zip` preserve the failing diff and report.
  The archive SHA256 is `276882c4759f7500842dd7264c2c80175f8051ee65260af8090a9399bac01c23`.
- `timeout 30s node -r tsx/cjs "$L/requirements-probe.cjs"` exited 0
  (`requirements-probe.log`). This isolated policy check complements the hosted caller test.
- `dev-668749672.log`, `final-pickup.log` and `final-affected.log` record the comparisons above.
  Scoped TypeScript (`fixed-typecheck.log`), ESLint (`lint.log`), test discovery
  (`timeout 75s python3 tools/ci/check_test_coverage.py`, `coverage.log`) and
  integration collection (`final-collect.log`) exited 0. **真 PG 證據待 CI gate**。

## 2026-12-14 original owner verification for Claude2

This section supersedes the historical checkpoint limitations below. No prior
review candidate was returned. The task retains published checkpoint
`3e7f04cab318e027944a13ae8d80381f88d0329e`. After confirming no PR or candidate
existed, merge `3f94d3319` brought in `origin/dev` at
`b88c58b8cbaf99d5c005a80a1ad6f13f87dfbf24` (CALLBACK #3966, qualification
#3804, PostgreSQL gate #3783). The tested code and tests are at
`5856387ca6a7eb7c5d1068b9a7ee9b233cf0780b`. Only this evidence file changes
in the closeout commit. The PR and machine handoff identify its exact SHA.

The [R03 F13 finding](https://github.com/ajoe734/drts-fleet-platform/blob/59a168d3cff712060562454981bc962fb0216ae8/docs/04-uat/voice-llm-redesign-progress-reverification-20261209-r03.md#57-自然錄音同意國台語與模糊上車點)
concerns missing provider evidence. The product rule is in
[conversational geo §3.1](../../../docs/02-architecture/target-voice-multilingual-and-conversational-geo.md#31-四種不同的確定程度).
Selection establishes a location for a proposal. The passenger still has to
confirm the booking after hearing the readback. The driver assesses the actual
stop on arrival.

| Finding / acceptance                                                                     | Production path                                                                                                                                                                                                                                                                      | Base → tested code                                                                                                                                                                                                                       | Verification                                                                                           | Pending                                                                                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| F13 emergency entrance, mobility, intersection shop beside / opposite / behind, bare POI | `VoiceLocationService.executeConversationalResolve` keeps provider identity, normalized address and coordinates. It adds passenger text to both display fields and records `passenger_statement` in the plan.                                                                        | Five ordinary taxi cases changed from `needs_input` to `eligible`. The hospital retains a null entrance ID.                                                                                                                              | A, B                                                                                                   | PG confirmation and order checks in D                                                   |
| F13 provider choices and accessibility                                                   | `normalizeCandidates` prioritizes available accessible choices on search and refine. An explicitly chosen point label is distinct from passenger notes. The Google mapping retains 南門 without asserting wheelchair access.                                                         | First choice steps → ramp. The previous Google test expected a block on missing metadata. The replacement asserts unknown accessibility and the sourced note.                                                                            | A, B. At `263896adc` first search still offered steps, 1 failed / 10 passed in `installed-before.log`. | No live Google request. Per-call budget integration belongs to GEO-PORTS.               |
| Refusals and autonomy                                                                    | Same selector and `VoiceBookingRepository.findResolvedLocationByRef` at lines 1846–1874                                                                                                                                                                                              | Invalid coordinates and unresolved choices get no usable reference. Prohibited stops and unapproved autonomous points remain ineligible. In an approved zone, missing wheelchair access still requires input and verified access passes. | A, B. Eligible-only lookup from #3804 includes the current session and expiry.                         | D checks rejected proposals and cross-session access.                                   |
| F13 pickup and dropoff readback                                                          | `VoiceDomainToolPorts.handlePrepareBooking` at lines 1471–1481                                                                                                                                                                                                                       | The old normalized-address preference omitted 乘客描述. Display address now comes first, with the normalized address as fallback.                                                                                                        | Source comparison and C. D checks the actual native player input, stored proposal and order.           | No local transaction result.                                                            |
| Driver and ops display                                                                   | `qualifyResolved` → `voice-domain-tool-ports.ts:2808–2809` → `applyVoiceBookingQualification` copies both addresses. `apps/driver-app/app/trip.tsx:1243`, `apps/driver-app/components/route-display.tsx:79`, `apps/ops-console-web/app/review/page.tsx:267` render `pickup.address`. | Display fields now carry directions. No App or qualification change.                                                                                                                                                                     | Read-only source trace on the merged base and tested code                                              | No browser, real telephone or live dispatch run                                         |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review`            | PR to dev and candidate lifecycle                                                                                                                                                                                                                                                    | Pending                                                                                                                                                                                                                                  | Exact SHA and PR in handoff. The GitHub bus marks the bound draft ready after handoff.                 | Hosted no-skip PG, green CI, Claude2 approval, merge and acceptance remain outstanding. |

### Reproduction and results

Node 22.23.2, pnpm 10.33.0, Vitest 4.1.4. Evidence directory `E` is
`.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211` in the assigned worktree.
The shared dependency links included missing targets. Local configs resolve
the already installed packages in the pnpm store. No install or shared
dependency edits. Initial import failures (NestJS, Zod, React and Next) are
excluded from the behavioral comparison. The earlier Google expectation failed
as recorded in `checkpoint.log` before the scoped bridge update.

- **A** uses the same `pickup.test.ts` through the official bridge, actual
  GeoService, VoiceLocationService and in-memory revision repository. Only
  GeoProvider is replaced. `origin-dev.config.ts` loads the original service
  via `git show b88c58b8cbaf99d5c005a80a1ad6f13f87dfbf24:apps/api/src/modules/geo/voice-location.service.ts`.
  With the same dependencies and cases, `final-base.log` has 6 failures and
  7 passes (exit 1), `final-fixed.log` has 13 passes (exit 0).
- **B** covers geo, Google mapping, voice customer service, provider budget,
  qualification and confirmation transaction units. `full-affected.log` has
  366 passes across 33 files, zero skipped (exit 0).
- **C** includes the dedicated integration file, three unit files and imported
  sources. TypeScript and ESLint exited 0 (`typecheck-all.log`, `lint-all.log`).
  Prettier, diff whitespace and repository test coverage checks also passed.
- **D** uses the dbqa-v0147 migration recipe and `UV_BOOKING_TEST_DATABASE_URL`.
  The native bridge passes real tool calls to `VoiceDomainToolPorts.executeToolCall`,
  sends the stored readback to the player and captures caller audio following
  the real arming callback. Geo, carrier audio, provider, worker HTTP and unused
  vehicle/telephony boundaries are external fixtures. The service product and
  runtime policy are configured through ServiceProductService. The tests use
  real authorization, location, confirmation, qualification, booking and order
  repositories/services. They cover early confirmation, caller isolation,
  service area denial, notes on both stops, wheelchair requirements, receipt
  and order persistence. Collection only, 7 cases, exit 0 (`final-collect.log`).
  **真 PG 證據待 CI gate**. The `integration` job of `ci-integ.yml` runs
  `Run VOICE-R03 real PostgreSQL regression suite (no-skip gate)` on ready PRs.
  Use the matching run, job and `voice-r03-postgres-*` artifact in the PR.

```bash
D=tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211
I=tests/integration/voice-customer-service/voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts
E=.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211
export NODE_PATH="$PWD/node_modules/.pnpm/node_modules"
timeout 120s pnpm exec vitest run --config "$E/origin-dev.config.ts" "$D/pickup.test.ts"
timeout 120s pnpm exec vitest run --config "$E/installed.config.ts" "$D/pickup.test.ts"
timeout 210s pnpm exec vitest run --config "$E/installed.config.ts" --maxWorkers=3 tests/unit/voice-customer-service tests/unit/voice-r03-geo-* tests/unit/voice-r03-qualification-20261210 tests/unit/voice-r03-confirm-tx-dispatch-20261210
timeout 180s pnpm exec tsc -p "$E/tsconfig.json" --noEmit
timeout 105s pnpm exec eslint --max-warnings=0 apps/api/src/modules/geo/voice-location.service.ts apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts tests/unit/voice-r03-geo-google-destinations-20261211/bridge.test.ts "$I" "$D/pickup.test.ts" tests/unit/voice-customer-service/geo.test.ts
timeout 100s env UV_BOOKING_TEST_DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/collect_only pnpm exec vitest list --config "$E/installed.config.ts" "$I"
```

On a checkout with working dependency links, use the repository's Vitest
configuration for the fixed cases and `$D/tsconfig.json` for the integration
entry point. No PostgreSQL service or product runtime was started on this VM.

## Historical checkpoint from 2026-12-11

Owner: Codex. Reviewer: Claude2. Base fetched from `origin/dev` on
2026-12-11: `2e8270f6c3fa172da437af0827acb09e0dfa05d9` (also initial HEAD).
Initial recoverability anchor: `aa324104a`; subsequent checkpoint on the same
published task branch retains that history. No candidate handoff, review,
same-SHA green CI, merge or acceptance is claimed.

## Evidence and limits

The new `pickup.test.ts` runs the official `createVoiceConversationalGeoPort`
bridge, real `VoiceLocationService` and production
`InMemoryVoiceLocationRevisionRepository`. Only external GeoService health,
search and resolve are replaced. This exercises location selection/revisions;
it does **not** claim transactional confirmation, PG repository, booking
qualification, ownership or order creation coverage.

Machine-specific logs remain in this assigned worktree's
`.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/`; no large existing
evidence was copied. The test command is
`timeout 120s pnpm exec vitest run tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts`.

| Finding / acceptance                                                                            | Source and change                                                                                                                                                                                                                      | Base → checkpoint                                                                                | Commands / evidence                                                                                                                                                                                           | Remaining limitation                                                                                                 |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| R03 F13: hospital without entrance metadata, selected 急診門口 + wheelchair / cannot cross road | `VoiceLocationService.executeConversationalResolve`: ordinary taxi skips provider metadata-only gates; copies passenger notes to `addressName` and `address`; preserves provider normalized address, coordinates and entrance ID       | Same hospital case: `needs_input` → `ok`, `eligible`; no invented entrance or coordinate         | New bridge suite: before exit 1, 6 failed / 3 passed (`before.log`); after exit 0, 9 passed (`scoped-final.log`)                                                                                              | Selection is tested; authoritative spoken confirmation still needs the ports fix and hosted real PG regression below |
| R03 F13: XX 路與 YY 路口便當店 beside / opposite / behind                                       | Same method; passenger relation, landmark, road and mobility clues remain sourced notes                                                                                                                                                | Three cases: `needs_input` → `ok`; driver address contains localized relation and landmark/roads | Same commands/logs                                                                                                                                                                                            | Actual booking confirmation and persisted order still pending                                                        |
| Bare ordinary POI                                                                               | Same method: missing prebuilt curb/entrance metadata alone no longer blocks ordinary taxi                                                                                                                                              | `needs_input` → `eligible` after explicit selection                                              | Same suite                                                                                                                                                                                                    | Product/service-area/vehicle qualification remains with booking path; not claimed tested here                        |
| Autonomous and prohibited stopping                                                              | Autonomous metadata validation and `curbsideStopAllowed === false` / selected point prohibition remain enforced                                                                                                                        | Negative cases pass before and after                                                             | Same suite, plus original autonomous/cross-field/CAS test                                                                                                                                                     | Need hosted full booking rejection coverage                                                                          |
| Multiple candidates / provider pickup choices / accessibility                                   | Search still needs candidate selection; multiple provider points still require explicit choice; accessible points ordered first when mobility clues exist                                                                              | Unselected candidates remain `needs_input`; prohibited accessible point remains ineligible       | Same suite, 9 tests total                                                                                                                                                                                     | No claim of wheelchair dispatch capability validation                                                                |
| Existing geo regression                                                                         | `tests/unit/voice-customer-service/geo.test.ts` is outside write scope                                                                                                                                                                 | After change: 4 pass / 2 fail, because two tests require the old ordinary-taxi blocking behavior | `timeout 120s pnpm exec vitest run tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts tests/unit/voice-customer-service/geo.test.ts`; exit 1; `after.log` (13 pass / 2 fail overall) | Supervisor scope expansion required before updating those obsolete expectations                                      |
| Driver / ops note visibility                                                                    | Ports passes `pickupLoc.address` directly to order at `voice-domain-tool-ports.ts:2406`; driver `trip.tsx:1243`, route-display.tsx:79 and ops `review/page.tsx:267` read `pickup.address`; ops dispatch board also reads `addressName` | Read-only trace confirms why both display fields carry notes                                     | Static source inspection, no App edits or browser/server run                                                                                                                                                  | PG order persistence and runtime UI verification not executed                                                        |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review`                   | Whole task                                                                                                                                                                                                                             | Unsatisfied                                                                                      | No candidate / PR / hosted run yet                                                                                                                                                                            | Scope blockers below; no acceptance credit                                                                           |

## Initial checkpoint scope blockers (historical; see resumed dispatch below)

Local checks completed with timeouts: ESLint for the changed service/test
passed (exit 0, `lint-final.log`); Prettier and `git diff --check` passed.
The contracts build passed. API typecheck after that build failed (exit 2,
`typecheck-built.log`): unresolved `express`, `otplib`, `nodemailer` imports
and a stale `@drts/control-plane-auth` export. It reported no errors in the
changed service. No package installation was attempted. The initial typecheck
against stale contracts output also failed (`typecheck.log`); that result is
superseded diagnostically by the check after building contracts, not claimed
as a pass.

Runtime: Node `v22.23.2`, pnpm `10.33.0`, Vitest `4.1.4`.

Source / log hashes for this checkpoint (before this README-only edit):

- `voice-location.service.ts`: `4dbdd70206eb167511b27dff6f988e756c59d94750d9309d44997b0b78129c9c`
- `pickup.test.ts`: `343d9684536cd5f62aa44bd5697020bb519ab0af526e09cdce4ca2197cb806a1`
- `before.log`: `fc9ab804218f0b7601e5975f2119ae4f8f5154a7b533c224f8fd00157459efa0`
- `after.log`: `0b23c1420739c441d767d7b8e63c416d660d049b8bbcd863fb4ae042795aab9b`
- `scoped-final.log`: `b88401cceeb12fdc88b53a0285e7e6e41741e38843d0ceb94e18987fd39b49c9`

At that checkpoint, write scopes permitted only the service and this unit-test directory.
The following paths are necessary and have **not** been edited:

1. `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`:
   `handlePrepareBooking` at base lines 1232–1243 builds the authoritative
   readback from `normalizedAddress` before `address`, ignoring `addressName`.
   Passenger notes must be explicitly included in the authoritative readback
   before the existing confirmation flow can prove they were heard/confirmed.
   Do not corrupt provider `normalizedAddress` to bypass this. Coordinate the
   narrow readback change with parallel
   `VOICE-R03-QUALIFICATION-REQUALIFY-20261210` work on ports.
2. `tests/unit/voice-customer-service/geo.test.ts`: obsolete expectations at
   base lines 445–451, 594–600, 615–620, 673–676 and 721–726 require the defect
   this task removes. Update them while retaining negative checks and revision
   sequencing; do not delete/skip the suite.
3. `tests/integration/voice-customer-service/voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts`:
   required dedicated real PG regression through
   `VoiceDomainToolPorts.executeToolCall`, using the existing dbqa-v0147
   migration harness and `UV_BOOKING_TEST_DATABASE_URL`. Exercise real
   confirmation, qualification, ownership, repository and committed order note
   propagation; replace only external boundaries. Do not change dbqa-v0147.
4. `.github/workflows/ci-integ.yml`: the integration job sets
   `UV_BOOKING_TEST_DATABASE_URL` only on explicitly named voice PG steps,
   including dbqa-v0147 at base lines 1567–1576. Generic integration tests do
   not receive it. Add this dedicated suite to a hosted PG step with a
   no-skips result check; merely adding the test file would silently skip its
   PG checks. No local PG/server/browser/Compose/install may substitute.

After expansion, original owner continues these repairs and runs hosted checks,
then creates the PR and hands the final pushed SHA to Claude2. No change to
qualification gates or confirmation evidence is authorized by this checkpoint.

## Resumed dispatch — 2026-12-11

Supervisor authorized `tests/unit/voice-customer-service/geo.test.ts` at
01:31:29Z. Its two ordinary-taxi metadata-gate cases now expect `eligible`
after explicit candidate selection and verify the stored passenger notes,
unchanged provider normalized address and entrance identity. Autonomous,
prohibited stopping, CAS, cross-field, multiple provider-point selection and
provider-identity checks remain in place. The production service and dedicated
bridge suite remain unchanged from `aa324104a`.

The ports readback repair is assigned to
`VOICE-R03-GEO-PORTS-WIRING-20261211`; it is no longer a request to expand this
task into ports. Read-only verification still finds `handlePrepareBooking`
prefers `normalizedAddress` over `address`, so appending notes to the display
address alone does not satisfy spoken confirmation. This task does not claim
that confirmation, qualification, ownership or order persistence was tested by
the bridge suite.

Fresh base: `origin/dev=c50b7b211b4e60c0802cc550e4ce3e6726587b85`.
Its service blob SHA256 is
`bc49cd4de1218a4fc6e90598b3934fb221470476420e4d8ae88f7f2accdeffd1`,
identical to the original base service. The defect is still present. The
original checkpoint's local logs were absent from this dispatch workspace;
the results below are fresh evidence rather than copies or assumed passes.

| Finding / acceptance                                                                                 | Source / change                                                                                                            | Old → resumed result                                               | Command / evidence                                                                                                                                                                                                                               | Unverified limit                                                      |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| R03 F13 hospital emergency entrance, relative bento POI, bare POI, accessible-first provider choices | Real service via `createVoiceConversationalGeoPort`; only GeoService boundary replaced                                     | Current dev: 6 fail / 3 pass, exit 1; task service: all 9 pass     | `timeout 120s pnpm exec vitest run --config .local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/origin-dev.config.ts tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts`; `origin-dev-repro.log`                   | No spoken confirmation or PG claim                                    |
| Authorized obsolete ordinary-taxi gate assertions                                                    | `geo.test.ts` two cases, including passenger note persistence in the production in-memory location repository              | Resume before: 2 fail / 13 pass, exit 1; after: 15 pass, exit 0    | `timeout 120s pnpm exec vitest run tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts tests/unit/voice-customer-service/geo.test.ts`; `resume-before.log`, `resume-scoped-final.log`                                    | Not transactional order persistence                                   |
| Broader voice unit regression                                                                        | Existing `tests/unit/voice-customer-service` plus dedicated bridge suite                                                   | 23 files / 262 tests pass; recording suite fails at import, exit 1 | `timeout 180s pnpm exec vitest run tests/unit/voice-customer-service tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts`; `resume-regression.log`                                                                       | Missing `@aws-sdk/client-s3` from media worker; no install attempted  |
| Scoped lint                                                                                          | Service, dedicated bridge test and existing geo test                                                                       | Exit 0                                                             | `timeout 120s pnpm exec eslint apps/api/src/modules/geo/voice-location.service.ts tests/unit/voice-customer-service/geo.test.ts tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts --max-warnings=0`; `resume-lint.log` | No full-repository lint claim                                         |
| Driver / ops display                                                                                 | Driver `trip.tsx:1243`, `route-display.tsx:79`, ops `review/page.tsx:267`; order creation uses `pickup: pickupLoc.address` | Read-only trace reconfirmed                                        | Source inspection at task HEAD                                                                                                                                                                                                                   | No browser or hosted order/UI execution                               |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review`                        | Whole task                                                                                                                 | Unsatisfied                                                        | No frozen candidate, review, merge or acceptance credit                                                                                                                                                                                          | Dedicated hosted PG regression and scope coordination remain required |

The dev reproduction uses `git show origin/dev:apps/api/src/modules/geo/voice-location.service.ts`
saved under `.local/` with only three relative imports rewritten to their
original absolute source paths. Its Vitest config merges the repository config
and aliases only the service import to that snapshot. A symlink to the existing
API `node_modules` makes the snapshot's dependencies resolve. No active source
file was reset and no package installation or VM service was used. The first
probe lacked that dependency path and collected no tests; only the subsequent
6-failure execution above counts as reproduction.

All new logs and probe files are under this assigned worktree's
`.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/`.

| Evidence file             | SHA256                                                             |
| ------------------------- | ------------------------------------------------------------------ |
| `origin-dev-repro.log`    | `cf7be44d9915c1176bb94b3ed2526f59822caa06e36af8c073bef71d91a0fd84` |
| `resume-scoped-final.log` | `62076f27166e04139253e37a93bfb02bd562ee0ccf0330d047a3c678c80347ce` |
| `resume-regression.log`   | `a02b8b0add8069ceef62c1626129a77ec6c00582df02789be56dad03bf5b874a` |
| `resume-lint.log`         | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

Remaining scope request to Supervisor: authorize the dedicated
`tests/integration/voice-customer-service/voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts`
and the hosted PostgreSQL step in `.github/workflows/ci-integ.yml`, or explicitly
assign that acceptance to the dependent ports task. Both paths remain outside
the current write scopes. Existing generic CI does not pass
`UV_BOOKING_TEST_DATABASE_URL` to this new suite, so a silently skipped PG test
would not provide the required evidence. No local PG/server/browser/Compose
can substitute. The published checkpoint is recoverable work, not a final
candidate; do not merge it as full acceptance before resolving this gap.

## Previous dispatch — authorized PG suite, 2026-12-11 09:00 UTC

This section supersedes the remaining **scope request** above, without
overwriting the historical results. Supervisor authorized the dedicated PG
file in this task and assigned workflow changes to
`VOICE-R03-PG-REGRESSION-CI-GATE-20261211`. This task does not edit CI.
No reviewer return/rework was received; these are owner verification findings.

Fetched `origin/dev=ff3bcd9aff0ce726640d4f823c0b3f6c11dd58fa` and confirmed no
PR or frozen candidate existed for this branch. The dev service still hashes
to `bc49cd4de1218a4fc6e90598b3934fb221470476420e4d8ae88f7f2accdeffd1`.
Merged that dev SHA normally in `1d1ab1ee0` to consume the newly merged
confirmation transaction path (#3761); no history was rewritten. PG suite
anchor `dd89ee8616cdd9545436985bf0f1f9490787f07c` was normally pushed.
Subsequent fixture corrections use valid capability claims and the complete
provider address contract; final checkpoint identity is recorded by the CLI
handoff/blocker and git, not self-referenced in this file.

The new
`tests/integration/voice-customer-service/voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts`
uses dbqa-v0147's isolated database and formal migration recipe. It drives
`resolve_location`, `prepare_booking`, `present_confirmation` and
`respond_to_confirmation` through `VoiceDomainToolPorts.executeToolCall`.
It wires real GeoService, VoiceLocationService, VoiceBookingDraftService,
ServiceAreaService, ServiceProductService, VoiceConfirmationService,
VoiceBookingCommandService, OwnedMobilityService and production repositories.
Only the external GeoProvider, unused telephony listeners and vehicle registry
boundary are replaced. No proposal, qualification, confirmation, location row,
grant, receipt or success evidence is preseeded. Gateway-admitted
call/session/route/scope fixtures are inserted into the formal schema; playback
completion calls the real confirmation media callback rather than updating the
confirmation ticket by SQL. Real default service-area policies include an
out-of-area rejection case. `soft` readback assertions keep exercising the
transaction after a missing note but still **fail the test**. The committed
`tsconfig.json` in this unit-test directory makes the integration suite and
its imported production dependencies independently typecheckable.

| Finding / acceptance                                                                                                                                 | Source and repair / probe                                                                                                                                                                                                     | Old → current result                                                                                                    | Commands, exit and evidence                                                                                                                                                                                                                                                                                                                                                                                                              | Unverified / remaining limit                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R03 F13 ordinary taxi: hospital emergency entrance, relative bento POI, bare POI, accessible-first choices                                           | Same production bridge/service regressions as prior checkpoint; service unchanged this dispatch                                                                                                                               | Fresh dev: 6 fail / 3 pass, exit 1; task branch: 15/15 pass with existing geo suite, exit 0                             | `timeout 120s pnpm exec vitest run --config .local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/origin-dev.config.ts tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts`; `dispatch-origin-dev-repro.log`. Fixed run: `timeout 120s pnpm exec vitest run tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts tests/unit/voice-customer-service/geo.test.ts`; `dispatch-scoped.log` | No PG/telephone claim                                                                                                                                                                                                           |
| Dedicated PG caller path, order notes, wheelchair requirements, ownership, unarmed confirmation, negative location refs and real service-area denial | New integration suite described above, seven cases                                                                                                                                                                            | Module loads and seven cases collect, exit 0; PG tests **not executed**                                                 | `UV_BOOKING_TEST_DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/collect_only timeout 120s pnpm exec vitest list tests/integration/voice-customer-service/voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts`; `dispatch-pg-collection-final.log`. `list` executes no hooks/tests and connects to no PG                                                                                                         | **真 PG 證據待 CI gate**; no local PG, server, browser, Docker or install used                                                                                                                                                  |
| Scoped integration TypeScript / lint                                                                                                                 | Complete external provider address and strict capability claims, without type assertion around claims                                                                                                                         | Initial fixture errors corrected; final scoped tsc exit 0; scoped ESLint exit 0                                         | `timeout 120s pnpm exec tsc --noEmit -p tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/tsconfig.json`; `dispatch-typecheck-reproducible.log`. ESLint service, both unit files and dedicated integration file, `--max-warnings=0`; `dispatch-lint-final.log`                                                                                                                                                                | tsc config includes the new suite and its imports, not the entire repository; earlier diagnostic logs remain separate                                                                                                           |
| R03 F13 readback omits passenger notes (unresolved)                                                                                                  | `voice-domain-tool-ports.ts:1234–1244` still prefers provider `normalizedAddress`; dedicated PG happy paths require the spoken `乘客描述` plus each passenger cue                                                             | Precise static trace: normalized string excludes appended display notes; no fix in this scope                           | Dev merge `ff3bcd9af` and task service display-field append at `voice-location.service.ts:1000`; no PG reproduction claimed                                                                                                                                                                                                                                                                                                              | `VOICE-R03-GEO-PORTS-WIRING-20261211` owns ports but **depends on this task**. Supervisor must resolve the dependency order or authorize a coordinated ports fix before these strict tests/candidate can pass                   |
| Eligible-only location_ref compatibility (unresolved upstream)                                                                                       | `VoiceBookingRepository.findResolvedLocationByRef:1834` filters only session/ref/expiry; `handlePrepareBooking` does not check operational status at this base. New negative PG cases require no proposal for ineligible refs | Static gap still present; new tests retain required rejection                                                           | `ff3bcd9af`, production caller/repository source inspection                                                                                                                                                                                                                                                                                                                                                                              | Await `VOICE-R03-QUALIFICATION-REQUALIFY-20261210`; do not mock or waive its eligibility check                                                                                                                                  |
| Newly merged Google bridge test retains obsolete ordinary-taxi wheelchair gate (unresolved scope)                                                    | `tests/unit/voice-r03-geo-google-destinations-20261211/bridge.test.ts:211–214` expects `needs_input`/`mobility_access_unverified` for a selected ordinary-taxi entrance                                                       | Broader regression: this case fails, actual `ok`; 293 tests pass, 1 test fails; recording suite separately fails import | `timeout 180s pnpm exec vitest run tests/unit/voice-customer-service tests/unit/voice-r03-geo-ordinary-taxi-pickup-align-20261211/pickup.test.ts tests/unit/voice-r03-geo-google-destinations-20261211`; exit 1, `dispatch-regression.log`                                                                                                                                                                                               | Needs Supervisor scope expansion for that one bridge test, or a coordinated fix by its owner. Retain verified entrance features and prove accessibility is unknown; change only the obsolete ordinary-taxi blocking expectation |
| Recording regression environment                                                                                                                     | Existing `recording.test.ts` imports media-worker S3 adapter                                                                                                                                                                  | Import fails before any recording cases: missing `@aws-sdk/client-s3`                                                   | Same broader command/log; suite failure separate from the one failed test above                                                                                                                                                                                                                                                                                                                                                          | No install authorized; hosted dependencies required                                                                                                                                                                             |
| Driver / ops note display                                                                                                                            | Read-only recheck: driver `trip.tsx:1243`, `components/route-display.tsx:79`, ops `review/page.tsx:267`; ports passes `pickupLoc.address` at create effect                                                                    | Display consumers still read `pickup.address`; both display fields retain passenger notes                               | Source inspection against merged dev plus task changes                                                                                                                                                                                                                                                                                                                                                                                   | No browser or committed PG/UI execution claim                                                                                                                                                                                   |
| `voice_r03_geo_ordinary_taxi_pickup_align_20261211_merged_with_ci_and_review`                                                                        | Whole task                                                                                                                                                                                                                    | **Unsatisfied; checkpoint only**                                                                                        | No frozen candidate, PR, same-SHA hosted green, independent review, merge or acceptance credit                                                                                                                                                                                                                                                                                                                                           | Resolve scope/dependency findings above, run real PG on hosted gate, then verify/push/head-match/handoff to Claude2                                                                                                             |

All current logs/probes are fresh delta files under this assigned worktree's
`.local/voice-r03-geo-ordinary-taxi-pickup-align-20261211/`. Prior dispatch local
files were absent; none were recopied or presumed executed. Disk free was 98G
before writing the small probes. No `/tmp` working copy was created.

| Current evidence                      | SHA256                                                             |
| ------------------------------------- | ------------------------------------------------------------------ |
| `dispatch-origin-dev-repro.log`       | `6ed1616d7141b2a0e65bb50fc6e2a22998fceff29c9b532d6cda735f5b479f41` |
| `dispatch-scoped.log`                 | `4d43c60ea754d37bc89a79ac2bf60cc818f59706234dee9508a6366d2b35babf` |
| `dispatch-regression.log`             | `2aa5aa972825551161f0aa01280e49edb024152fd2c56a3a4dc88b441d1360a6` |
| `dispatch-pg-collection-final.log`    | `a1172e1d8d2b5d13af55f3cf3034c7ae234b3d61974eef1cf2c0e04a26d00891` |
| `dispatch-typecheck-reproducible.log` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `dispatch-lint-final.log`             | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
