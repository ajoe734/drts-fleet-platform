# VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211 — R03 F13

## Checkpoint, not a review candidate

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

## Current dispatch — authorized PG suite, 2026-12-11 09:00 UTC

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
