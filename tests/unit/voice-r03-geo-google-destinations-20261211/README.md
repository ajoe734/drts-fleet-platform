# VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211 — R03 F13

Owner: Codex. Reviewer: Claude. **Checkpoint, not a review candidate.**

Base: `origin/dev` = `2e8270f6c3fa172da437af0827acb09e0dfa05d9` at dispatch.
First implementation anchor: `1a8a43642` (published, immutable).
All product changes remain inside the dispatched write scopes.

## Findings and acceptance evidence

| Finding / acceptance                                                   | Production source and repair                                                                                                             | Before → checkpoint                                                                                                                                                        | Verification / limitations                                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F13: POI/premise enrichment absent                                     | `GoogleGeoProvider.search`, `resolve`, `enrichDestinations`, `destinationOptions`                                                        | Base returns no terminal entrances → checkpoint maps 12 PREFERRED entrances                                                                                                | Real provider, only HTTP boundary replaced. Captured v4 fixture; POST place resource, zh-TW/TW, existing key, three required field-mask paths asserted.                                                                      |
| F13: administrative partial match becomes a pickup candidate           | `GoogleGeoProvider.isPartialAdministrative`, `search`, `resolve`                                                                         | Original shop query returns district center → no candidate plus `GEO_MORE_SPECIFIC_LOCATION_REQUIRED`; direct resolve rejects with request for a specific address/landmark | Same captured v3 response, before source extracted from base without checkout/reset; exact administrative and partial street-address positive cases retained.                                                                |
| F13: usages/name qualification                                         | `destinationOptions`                                                                                                                     | No mapping → only named PICKUP/DROPOFF points become navigation options; PARKING-only/untagged/unnamed points excluded                                                     | Actual airport/hospital fixtures are negative cases. Explicitly synthetic tagged variation tests the positive mapper; it is not live evidence of tagged airport points.                                                      |
| Failure tolerance/config                                               | `enrichDestinations`, `GeoProviderConfigService.googleDestinations`                                                                      | No optional lookup → HTTP/network/JSON/empty/mismatched responses retain original geocode; whole fetch/body operation bounded at 1500ms                                    | Tests cover ignored abort during fetch and body parsing. Feature flag defaults on in dev/development, off in test/staging/production. Search fan-out capped at 3.                                                            |
| Per-phone request cap                                                  | No existing call identity reaches provider                                                                                               | **Not implemented**                                                                                                                                                        | Scope blocker: requires trustworthy context at `VoiceDomainToolPorts.handleResolveLocation`; query rebuilding in `GeoService` loses extra fields. Per-search cap is not per-phone cap.                                       |
| Formal caller / repository / ownership regression                      | Existing `VoiceDomainToolPorts.executeToolCall` → `VoiceLocationService` → `GeoService` → Google provider; real `VoiceBookingRepository` | **Not verified**                                                                                                                                                           | Unit tests here verify provider behavior only. They do not replace/mimic confirmation, ownership, or repository logic and do not claim formal caller acceptance. Dedicated hosted real-PG test path is outside write scopes. |
| `voice_r03_geo_google_destinations_20261211_merged_with_ci_and_review` | Same-SHA candidate lifecycle                                                                                                             | **Pending**                                                                                                                                                                | No candidate handoff, reviewer approval, merge, deployment, or acceptance claim.                                                                                                                                             |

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

## Supervisor action required before candidate handoff

Expand scope (after parallel-task conflict check) to:

1. `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` for trusted
   call-context propagation. The allowed `geo.provider.ts` can supply a context
   helper without changing `VoiceLocationService` or public HTTP contracts.
   A durable per-call budget and reconnect behavior must be designed and
   tested; a process-local map alone must not be represented as a cluster cap.
2. `tests/integration/voice-customer-service/voice-r03-geo-google-destinations-20261211.integration.test.ts`
   for the required formal-caller / real-PG regression using the V0147 harness
   and `UV_BOOKING_TEST_DATABASE_URL` in hosted CI.

Keep the candidate unlocked until these requirements are implemented and
verified. Clarify the live-fixture discrepancy above without weakening the
explicit usages/name qualification rule.
