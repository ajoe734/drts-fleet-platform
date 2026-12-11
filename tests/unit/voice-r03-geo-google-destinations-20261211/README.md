# VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211 — R03 F13

Owner: Codex. Reviewer: Claude. Candidate evidence; review/CI/merge pending.

Base: `origin/dev` = `2e8270f6c3fa172da437af0827acb09e0dfa05d9` at dispatch.
Resumed baseline: `origin/dev` = `c50b7b211b4e60c0802cc550e4ce3e6726587b85`.
Both baseline provider sources have SHA-256
`59ee81eef1cbf9d2db5ca5a5d844d3767f945425b1c9e744ea8a32eb7e3c43a3`;
the two original failures remain reproducible on the resumed baseline.
First implementation anchor: `1a8a43642` (published, immutable).
All product changes remain inside the dispatched write scopes.

## Findings and acceptance evidence

| Finding / acceptance                                                   | Production source and repair                                                                                                                                      | Before → checkpoint                                                                                                                                                        | Verification / limitations                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F13: POI/premise enrichment absent                                     | `GoogleGeoProvider.search`, `resolve`, `enrichDestinations`, `destinationOptions`                                                                                 | Base returns no terminal entrances → checkpoint maps 12 PREFERRED entrances                                                                                                | Real provider, only HTTP boundary replaced. Captured v4 fixture; POST place resource, zh-TW/TW, existing key, three required field-mask paths asserted.                                                                            |
| F13: administrative partial match becomes a pickup candidate           | `GoogleGeoProvider.isPartialAdministrative`, `search`, `resolve`                                                                                                  | Original shop query returns district center → no candidate plus `GEO_MORE_SPECIFIC_LOCATION_REQUIRED`; direct resolve rejects with request for a specific address/landmark | Same captured v3 response, before source extracted from base without checkout/reset; exact administrative and partial street-address positive cases retained.                                                                      |
| F13: usages/name qualification                                         | `destinationOptions`                                                                                                                                              | No mapping → only named PICKUP/DROPOFF points become navigation options; PARKING-only/untagged/unnamed points excluded                                                     | Actual airport/hospital fixtures are negative cases. Explicitly synthetic tagged variation tests the positive mapper; it is not live evidence of tagged airport points.                                                            |
| Failure tolerance/config                                               | `enrichDestinations`, `GeoProviderConfigService.googleDestinations`                                                                                               | HTTP/network/JSON/empty/mismatched responses retain original geocode; whole fetch/body operation bounded at 1500ms                                                         | Ignored abort during fetch/body parsing covered. Flag defaults on in dev/development; off in test/staging/production. No scope: at most one request. Scoped fan-out: at most three.                                                |
| Per-phone request budget mechanism                                     | `GeoCallScope`, `withGeoCallScope`, `reserveGoogleDestinationRequests`; provider reserves before HTTP                                                             | Per-search budget → shared scope counts searches, resolves, concurrent and failed attempts, and scope re-entry                                                             | Hard configuration ceiling three; lower per-call caps honored. Nested scopes cannot replace the active scope. Ports wiring delegated to `VOICE-R03-GEO-PORTS-WIRING-20261211` by Supervisor; no claim of cluster-wide persistence. |
| Formal caller / repository / ownership regression                      | `createVoiceConversationalGeoPort` → real `VoiceLocationService` → real `GeoService` → real Google provider; production `InMemoryVoiceLocationRevisionRepository` | Bridge exposes 12 entrance options; selected entrance persisted; foreign sessions and stale versions rejected; missing mobility verification still needs input             | `bridge.test.ts` replaces only HTTP. Confirmation is not called in this geo flow and is not mocked. No PG semantics changed or PG acceptance claimed; Supervisor permits provider HTTP mapping via unit regression.                |
| `voice_r03_geo_google_destinations_20261211_merged_with_ci_and_review` | Same-SHA candidate lifecycle                                                                                                                                      | **Pending**                                                                                                                                                                | No candidate handoff, reviewer approval, merge, deployment, or acceptance claim.                                                                                                                                                   |

## Fixture provenance and a correction to the brief

Fixtures were captured directly on 2026-12-11 using the existing geocoding server
key, held only in process memory. IDs/tokens and coordinates are synthetic;
public facility labels, field presence, usages and counts retain the real shape.
No key is recorded. The original summary probe is not recopied:

- Source: `/home/lupin/workspace/drts-fleet-platform/.local/voice-geo-entrances-probe-20261211/results.json`
- Size: 18,715 bytes; SHA-256: `7c4c534d85d0eb66b1d190901cb5ee30636d17c859ca3383fc2ae99cf7796f46`.
- Taoyuan terminal one: 12 unnamed PREFERRED entrances. Generic numbered labels
  distinguish returned coordinates; they are not fabricated Google names and
  are excluded from `verifiedFeatures`.
- Kaohsiung airport: 16 navigation points; the four named international/domestic
  arrival/departure points have **no usages**, and twelve others are PARKING-only.
  The earlier summary probe agrees. The brief's claim that these points carry
  PICKUP/DROPOFF tags is incorrect. Production must not manufacture those tags.
- NTU hospital: six navigation points; three have PICKUP/DROPOFF/PARKING usages
  but **no displayName**. The two named parking facilities are PARKING-only.
  Under the explicit name requirement, there are zero qualifying options.
- The exact original shop query is `全聯福利中心 台南永康中華店`: v3 returns
  partial `administrative_area_level_2/political`, formatted as 永康區. The brief's
  shortened `全聯 永康中華店` currently returns a partial supermarket POI instead;
  it must not be described as the same live trigger. Baseline uses the original
  full query and captured administrative response.

Entrances are not evidence of curbside legality, accessibility or autonomous
zone approval; no such flags are invented. The current consumer exposes options
and their coordinates, but selection still resolves the parent POI address;
`selectedPickupOption.location` is not used as the final address coordinate.
Coordinate-consumption alignment needs coordination with the parallel
ordinary-taxi pickup task, not an out-of-scope edit in this task.

## Official pricing, verified 2026-12-11

[Google Geocoding billing documentation](https://developers.google.com/maps/documentation/geocoding/usage-and-billing)
explicitly includes `SearchDestinations` in the **Geocoding** SKU.
[Global pricing](https://developers.google.com/maps/billing-and-pricing/pricing)
lists Essentials SKU **BAC8-4E68-E261**, 10,000 monthly free events, then
US$5.00 per 1,000 events through 100,000 monthly events (US$0.005/event).
Later tiers per 1,000 events: US$4.00 / US$3.00 / US$1.50 / US$0.38.
This is the published global pay-as-you-go schedule, not a project-specific
invoice or negotiated rate. Include these links and prices in the eventual PR.

## Commands and evidence

Machine-specific delta logs are under this worker's
`.local/voice-r03-geo-google-destinations-20261211/`.
This round's small evidence files are also preserved under
`/home/lupin/workspace/drts-fleet-platform/.local/voice-r03-geo-google-destinations-20261211/owner-20261211T0049/`
so they survive worker-worktree cleanup.

- `baseline.log`: base provider extracted with `git show`, only local import
  paths adjusted so it can run outside its original directory. Same test file,
  `-t 'rejects the live|maps the 12'`: **exit 1, two behavior assertion failures**.
  `baseline-source.json` records source SHA and extraction hashes. No active
  worktree reset, no dependency failure counted as reproduction.
- `scoped.log`: `timeout 60s node_modules/.bin/vitest run --config tests/unit/voice-r03-geo-google-destinations-20261211/vitest.config.ts`.
  **Exit 0: 64 tests, three suites passed.** Includes this regression and existing
  Google provider / GeoService suites.
- `scoped-typecheck.log`: `timeout 60s node_modules/.bin/tsc -p tests/unit/voice-r03-geo-google-destinations-20261211/tsconfig.json --noEmit`.
  Uses source contracts and checks the changed provider/config and test types.
  **Exit 0.**
- `lint.log`: scoped `eslint ... --max-warnings=0`, **exit 0**.
- `api-typecheck.log`: full `tsc -p apps/api/tsconfig.json --noEmit`, **exit 2**:
  existing contracts dist declarations omit numerous source exports, including
  `VoiceAgentToolCall` / `TrustedExecutionContext`; no diagnostics in either
  changed provider source. Full API typecheck is not claimed green.
- An initial scoped Vitest config merged include arrays and unintentionally
  included unrelated suites; it was terminated (143), the config corrected to
  replace include paths, and the intended suite rerun. No aborted run counts
  as a pass. No product server, PG, Docker, browser or install was started.

## Resumed dispatch: scope and verification

Supervisor's 2026-12-11 01:31 dispatch supersedes the scope blockers above:
ports wiring is a separate task; this task supplies the scope mechanism and
single-request fallback. The dedicated integration-test path is now authorized,
but no real-PG test is needed for this HTTP-mapping change. The formal bridge
tests use the existing production memory repository, not a SQL facsimile.

The ports task must retain one `new GeoCallScope()` for each trusted call's
lifetime and call `withGeoCallScope(scope, () => formalCaller(...))` on every
tool invocation. Reuse the instance across retries/reconnects in that process;
creating one per tool call would reset the budget. The helper uses async context
without changing public contracts or `VoiceLocationService`. It neither stores
call IDs nor provides cross-worker persistence. The separate wiring task owns
the trusted lifecycle/worker-affinity policy. Environment settings:

- `GOOGLE_MAPS_DESTINATIONS_ENABLED`: default true only in dev/development.
- `GOOGLE_MAPS_DESTINATIONS_TIMEOUT_MS`: default/hard maximum 1500.
- `GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH`: default/hard maximum 3.
- `GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL`: default/hard maximum 3.
- Without a scope, one provider search/resolve spends at most one enrichment
  request regardless of configured fan-out. Disabled/ineligible requests spend
  no enrichment budget; failures count as attempts.

Latest durable delta evidence (no large logs copied):
`/home/lupin/workspace/drts-fleet-platform/.local/voice-r03-geo-google-destinations-20261211/owner-20261211T0150/`.

- `baseline-source.json` and `baseline.log`: same regression cases against the
  latest `origin/dev` provider, **exit 1, two behavior assertion failures**:
  shop returns district coordinates and terminal lacks entrances. Source
  extracted using `git show`, changing only import paths, without resetting
  the task worktree. Initial extraction had an invalid Nest import path and
  is preserved separately as `baseline-extraction-error.log`; it is not
  behavior-reproduction evidence.
- `scoped.log`: `timeout 60s node_modules/.bin/vitest run --config
tests/unit/voice-r03-geo-google-destinations-20261211/vitest.config.ts`,
  **exit 0, 70 tests / four suites**. Includes provider/GeoService regressions
  and the formal bridge. An initial bridge assertion incorrectly expected an
  empty public `verified_features` array; production omits empty arrays. The
  assertion was corrected and the complete scoped suite rerun successfully.
- `scoped-typecheck.log`: `timeout 60s node_modules/.bin/tsc -p
tests/unit/voice-r03-geo-google-destinations-20261211/tsconfig.json --noEmit`,
  **exit 0**, including bridge/services/repository and source contracts.
- `lint.log`: `timeout 60s node_modules/.bin/eslint` on all three changed
  production files and both task tests with `--max-warnings=0`, **exit 0**.
- Same-SHA hosted CI/review/merge and required acceptance remain pending;
  hosted run/job links belong to the PR and candidate lifecycle. Full API
  typecheck's earlier dist-declaration limitation remains as recorded above.
  No VM product runtime, PostgreSQL, Docker, browser or install was started.
