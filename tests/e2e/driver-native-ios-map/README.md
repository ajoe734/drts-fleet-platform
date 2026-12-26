# Driver App trip map, markers, and coordinate navigation in an iPhone simulator

Builds the tracked `apps/driver-app/ios` native project (Release, ad-hoc simulator signature, **no `expo prebuild`**) and verifies map provider selection, pickup/dropoff markers, coordinate navigation handoffs, and missing-coordinate fallback behavior against a local contract-compliant service.

| Field | Value |
| --- | --- |
| Task | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV` |
| Parent task (retains real-device/signed acceptance) | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123` |
| Baseline `origin/dev` SHA | `647773ad3aefe6a025637c1072f932d282bed04d` |
| Pre-existing driver iOS simulator map workflow | None (`.github/workflows/build-driver-ios.yml` is manual EAS cloud build only) |

**A pass proves none of these.** Every `receipt.json` always marks all five as `unverified`:

- `physicalDevice`: `unverified`
- `releaseSigning`: `unverified`
- `realGoogleMapsKey`: `unverified`
- `googleMapsTiles`: `unverified`
- `androidNoMapCoordinateNavigation`: `unverified`

## Files

| File | Purpose |
| --- | --- |
| `run-simulator.sh` | Ephemeral CA, staged `/etc/hosts` mapping, Release simulator build, Maestro run, marker analysis, Apple Maps start watch and probe, cleanup |
| `local-service.mjs` | Contract-compliant driver API stand-in, simulated `www.google.com/maps/dir/` target, PNG/a11y marker checker, scenario checks, receipt generator |
| `trip-flow.yaml` | Maestro UI flow covering registration, map/markers, Google/Apple navigation, and missing-coordinates fallback |
| `.github/workflows/driver-ios-trip-map-simulator.yml` | Two independent `macos-15` PR jobs (skipped automatically if repo becomes private) |
| `tests/unit/driver-native-ios-map-20261225/local-service.test.ts` | Offline contract, navigation URL, marker analyzer, negative, and structural tests |

## Two Independent Build Jobs

The workflow runs both variants without `needs:` between them, so a failure in one never hides the other:

1. `apple-map-simulator` (`DRIVER_IOS_MAP_VARIANT=apple_map`): `GOOGLE_MAPS_IOS_KEY` is unset. Verifies `react-native-google-maps` is **not** linked in `Podfile.lock`, `DRTSDriverGoogleMaps.txt` is empty, the screen shows `Apple 地圖` (and never `Google 地圖`), and both pickup/dropoff markers appear.
2. `google-map-simulator` (`DRIVER_IOS_MAP_VARIANT=google_map_test_key`): uses the clearly non-real key `SIMULATED-NON-REAL-IOS-MAPS-KEY-DO-NOT-USE` (keys starting with `AIza` are refused). Verifies `react-native-google-maps` **is** linked, `DRTSDriverGoogleMaps.txt` matches the test key, and the screen selects `Google 地圖`. Tile rendering stays fixed as `unverified`.

## What Is Real vs Simulated

| Part | Here |
| --- | --- |
| `apps/driver-app/ios` native project, `Podfile`, `DRTSDriverMapConfig`, `DriverTripMap` | Real Release build, ad-hoc signature (`CODE_SIGN_IDENTITY=-`, `DEVELOPMENT_TEAM=`), simulator entitlements |
| iOS Keychain, SecureStore, React Native Maps (`AIRMap` / `AIRGoogleMap`) | Real in iPhone 16 Pro Max (iOS 18.5) simulator |
| HTTPS verification | Real; simulator trusts an ephemeral CA whose private key is deleted immediately |
| Driver API (`POST /api/auth/driver/device/register`, `/api/driver/tasks`, `/api/driver/task-views`, `/api/driver/tasks/:id/order`, `/api/driver/tasks/:id/depart`, `/api/driver-settings/:driverId`, etc.) | Simulated by `local-service.mjs` using synthetic fixtures matching `packages/contracts` |
| `www.google.com/maps/dir/` fallback target | Simulated by `local-service.mjs` (only mapped **after** `build-app` and Maestro download finish) |
| Apple Maps handoff (`http://maps.apple.com/?daddr=...&dirflg=d`) | Real simulator `com.apple.Maps` launch probed via `node local-service.mjs probe-apple-nav`, parsing only `Maps[pid:tid] [com.apple.Maps:MapsLaunch]` `_openURL:` / `taskForURL` lines (ignoring log filter headers and other processes) or Apple Maps' own sandbox container |

## Why `www.google.com` Is Mapped After Build

Mapping `api.driver-ios.test` happens in `start` and is verified to resolve to `127.0.0.1` or `::1` before `build-app` runs (external resolution aborts the build). `www.google.com` is intentionally **not** mapped until `test` finishes downloading and SHA-256-verifying Maestro `2.13.0`, so CocoaPods and dependency downloads are never hijacked.

## Marker Verification Precedence

MapView element presence alone **never** passes marker verification:

1. **Accessibility tree first**: requires a native `停靠點地圖` node plus both `1. 上車點` and `2. 下車點` markers in Maestro hierarchy JSON / flow markers.
2. **Screenshot pin analysis fallback**: if either marker cannot be read from the accessibility tree, strictly requires the `停靠點地圖` node and valid bounds (missing hierarchy, missing map node, or missing/empty bounds immediately return `not_observed` — never scans the full screenshot). Decodes `trip_map_with_coordinates.png` in pure Node, crops to the `停靠點地圖` node bounds, and checks for scale-aware spatially separated single **contiguous** green (pickup) and red (dropoff) pin clusters (rejecting small map logos such as the Google logo).
3. Receipt records the exact `method` (`accessibility_tree`, `screenshot_pin_analysis`, or `not_observed`) and raw measurements.

## Navigation Button Assertions

Maestro `2.13.0` evaluates text selectors as full-string regex matches. `trip-flow.yaml` uses `".*Google 導航.*"` and `".*Apple 導航.*"` both positively in `trip_map_with_coordinates` (matching the actual `用 Google 導航到上車點` / `用 Apple 導航到下車點` accessibility labels) and negatively in `trip_missing_coordinates_and_action` (before and after scrolling the dropoff card clear of the sticky footer).

## Waiting for Apple Maps to Start

Added by `DEV-FIX-81AE487C59B2899B` (baseline `origin/dev` `517f13c8f561bc1d08b4e4c4cbefe7c33e8a6f46`) for `PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123-DEV-3`, whose run 51789060162 failed twice at this step.

After tapping Apple navigation, the flow asks `local-service.mjs` (`/wait/apple_launch`, up to 3 minutes; Maestro `2.13.0` allows a request 5 minutes) and does not read the screen. Then it checks the screen as before.

1. `run-simulator.sh` starts `watch-apple-launch`, which follows `apple-nav-stream.log`. It reports the time of each line in which `Maps[pid:tid] [com.apple.Maps:MapsLaunch]` logs `_openURL:` or `taskForURL`; no other process or category counts.
2. The service accepts a time only if it is not earlier than the `tap_apple_nav` marker of the same scenario. The destination probe ignores earlier log lines too. An Apple Maps start before the tap therefore proves nothing.
3. Without a signal the answer is `served: false`, and the flow stops there. The request check also requires the signal, so the scenario fails on both sides.
4. The signal only says that Apple Maps started. The destination is still judged on the separate `apple_nav` observation.

`receipt.json` records `appleMapsLaunch.secondsAfterTap`. No verdict uses it. It counts from the marker just before Maestro's `tapOn`, which itself needs 2 to 6 seconds before it touches the screen.

Seconds from the marker until Apple Maps opened the URL, in the 17 jobs before this wait existed:

| Run (attempt) | Google key build | Apple build |
| --- | --- | --- |
| 51743044304 (1) | 5.2 | 5.9 |
| 51759952189 (1) | 5.9 | 7.1 |
| 51775403592 (1) | 4.6 | 6.7 |
| 51777706651 (1) | 4.7 | 7.2 |
| 51786271450 (1) | 5.9 | 5.6 |
| 51789060162 (1) | 76.6, screen failed | 6.8 |
| 51789060162 (2) | 69.2, screen failed | not run |
| 51795615080 (1) | 82.3, screen failed | 3.6 |
| 51796334942 (1) | 7.0 | 6.2 |

**The cause is an assumption, not proven.** In all three slow starts the App had sent the right URL at once, and Apple Maps appeared only after Maestro had stopped reading the screen. That fits screen reads holding the start back, but nobody has tested it on its own. If a start takes longer than 60 seconds while the flow is on `/wait/apple_launch`, screen reads were not the main reason. If it takes longer than 3 minutes, keep the receipt and report it instead of raising the limit.

Limits: `tapOn` always checks once or twice right after the touch whether the screen is still; Maestro `2.13.0` has no option to turn that off. Apple Maps is not started beforehand, so that a change in these numbers can only come from the wait.

## Scenarios

Every scenario requires **both** the Maestro screen check and `local-service.mjs` request-order verification to pass. Unexecuted scenarios (`not_run`) or screen-only passes with mismatched requests fail the receipt.

1. `driver_register_and_open_trip` — formal device registration (`0900000123` / `654321`), authenticated task & order reads, open Trip tab.
2. `trip_map_with_coordinates` — correct provider badge (`Apple 地圖` vs `Google 地圖`), marker proof (`apple_map` requires verified pickup + dropoff markers; `google_map_test_key` requires linked Google Maps pod + synthetic key mode), addresses and coordinates visible.
3. `navigation_google_maps` — tapping Google navigation for pickup opens simulated `https://www.google.com/maps/dir/?api=1&destination=25.033964,121.564468&travelmode=driving`.
4. `navigation_apple_maps` — tapping Apple navigation for dropoff launches Apple Maps after the tap, with destination `25.047924, 121.517081`.
5. `trip_missing_coordinates_and_action` — missing coordinates hide map and navigation buttons, keep both addresses, allow `前往接送點` (`POST /api/driver/tasks/sim-task-missing-coords/depart`) received **strictly once**, refresh to `enroute_pickup`, and emit zero navigation requests.

## Offline Tests

```bash
pnpm exec vitest run tests/unit/driver-native-ios-map-20261225/local-service.test.ts
pnpm exec vitest run tests/unit/driver-native-map-build/ios-packaging.test.ts
```

## Android Follow-up

Full Android verification of coordinate-based navigation without a map provider is intentionally deferred until `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-6`'s simulator flow passes and merges to `dev`. This task does not introduce a separate Android boot harness.

## Handing Back to Parent Task

After this candidate passes both simulator jobs, CI, and independent review and merges to `dev`, report the full merge SHA, GitHub Actions run ID, and `receipt.sha256` to `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`. Do **not** register `required_acceptance` on the parent task from simulator results.
