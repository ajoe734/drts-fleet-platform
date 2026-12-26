# Driver App trip map and coordinate navigation in an Android emulator

Builds the tracked `apps/driver-app/android` native project (Release, debug-keystore signature, **no `expo prebuild`**) twice incrementally in one job — once without `GOOGLE_MAPS_ANDROID_KEY` and once with a clearly synthetic non-real key — and verifies map-absent coordinate navigation, `google.navigation:` vs `https://www.google.com/maps/dir/` fallback across pickup/dropoff × Google/system buttons, missing-coordinate fallback, return-to-app trip action, and Google Map component selection.

| Field                                               | Value                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Task                                                | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV-2`                                                                                |
| Parent task (retains real-device/signed acceptance) | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`                                                                                      |
| Baseline `origin/dev` SHA                           | `c471722cf8313b5fd69dc5f52bb22fb20e1e4039`                                                                                            |
| Verified ancestors in `origin/dev`                  | `897540401c6ec0c6f245bce4bf05b276bc19fa97` (iPhone driver map flow), `4e0fce4b9ed494d1f464df6245fc6531e2a43dd2` (Android return flow) |
| Pre-existing driver Android trip-map workflow       | None (open PRs #4637 and #4639 cover lifecycle and activation only)                                                                   |

**A pass proves none of these.** Every `receipt.json` always marks all five as `unverified`:

- `physicalDevice`: `unverified`
- `releaseSigning`: `unverified`
- `realGoogleMapsKey`: `unverified`
- `googleMapsTiles`: `unverified`
- `realGoogleMaps`: `unverified`

## Files

| File                                                                       | Purpose                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run-emulator.sh`                                                          | Reuses `tests/e2e/pax-native-android-return/run-emulator.sh` via `source`; builds both APKs incrementally + optional test-only `google.navigation:` receiver APK; probes handler availability; runs Maestro & UI hierarchy dumps; cleans up                                                                                          |
| `local-service.mjs`                                                        | Zero-dependency driver API stand-in (imports `FIXTURES`, `SIM_DRIVER`, `REFUSED_HOSTS` from `../driver-native-ios-map/local-service.mjs`), dual-CA SNI server for `www.google.com/maps/dir/`, `google.navigation:` URI & intent capture parser, XML/JSON hierarchy analyzer, strict tap-bracketed scenario checks, receipt generator |
| `trip-map-flow.yaml`                                                       | Maestro UI flow covering registration, no-key coordinate screen, all 4 web fallback taps, all 4 scheme taps + return trip action, missing coordinates, and test-key Google Map screen                                                                                                                                                |
| `.github/workflows/driver-android-trip-map-emulator.yml`                   | Single `ubuntu-24.04` PR job reusing Gradle build & emulator (skipped automatically if repo becomes private)                                                                                                                                                                                                                         |
| `tests/unit/driver-native-android-trip-map-20261225/local-service.test.ts` | Offline contract, navigation URI, hierarchy, negative (`座標錯誤`, `少開一次`, `情境未執行`, `畫面與紀錄不符`), and structural guardrail tests                                                                                                                                                                                       |

## Dual-APK Incremental Build

Both builds run in the same tracked `apps/driver-app/android` directory with only `GOOGLE_MAPS_ANDROID_KEY` differing so Gradle reuses compiled native libraries and assets:

1. `app-no-key.apk`: `GOOGLE_MAPS_ANDROID_KEY` is unset. `inspect_driver_apk` confirms `string/driver_google_maps_key` is empty (`""`), `com.google.android.geo.API_KEY` references that resource ID, and `<queries>` includes both `https` and `google.navigation`.
2. `app-test-key.apk`: `GOOGLE_MAPS_ANDROID_KEY` is set to `SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE` (any value starting with `AIza` is refused). `inspect_driver_apk` confirms `string/driver_google_maps_key` equals the synthetic key and the APK SHA-256 differs from `app-no-key.apk`.

## Dual-CA Host Redirection & Safety Checks

- `api.driver-android-map.test` is served with the ephemeral app CA installed in Android's system certificate store (`/system/etc/security/cacerts`).
- `www.google.com` is served via SNI (`publicServer.addContext`) with a second ephemeral user CA installed in `/data/misc/user/0/cacerts-added` so Chrome loads simulated `https://www.google.com/maps/dir/` without Certificate Transparency errors.
- Before building and before running scenarios, `check_host_names` verifies from inside the emulator (`zygote64` mount view, `ping`, and HTTPS via `nc`) that `api.driver-android-map.test`, `www.google.com`, `api.smarttransport.tw`, and `drts-api-kdhu6wzufa-uc.a.run.app` all resolve to `10.0.2.2` (the runner). Any external resolution stops the run immediately.
- Real backend hosts are never allowed during test scenarios; any hit outside `setup` fails the receipt.

## Verifying Both `google.navigation:` Paths

1. **Probe**: `run-emulator.sh` runs `adb shell cmd package resolve-activity --brief -a android.intent.action.VIEW -d "google.navigation:q=25.033964,121.564468&mode=d"`.
2. **Web fallback (`navigation_web_fallback_all_four`)**: if a preinstalled handler exists, it is temporarily disabled with `pm disable-user --user 0` (and re-enabled afterward); if none exists, nothing is installed. All 4 taps (`pickup_google`, `pickup_system`, `dropoff_google`, `dropoff_system`) must hit our simulated `https://www.google.com/maps/dir/?api=1&destination=<coord>&travelmode=driving`, checked directly from the HTTP request URL rather than Android logs.
3. **Scheme handler (`navigation_scheme_handler_and_return_action`)**: if a preinstalled handler exists it is re-enabled; otherwise a tiny test-only receiver APK (`com.cctechsupport.drts.test.navreceiver`) is installed and recorded transparently in `receipt.json`'s `simulated` list. All 4 taps are bracketed strictly between flow markers so a missing open on pickup cannot be masked by the second pickup tap. Captured `google.navigation:q=<coord>&mode=d` URIs must pass strict validation (redacted `google.navigation:...` entries fail).

## Scenarios

Every scenario requires **both** Maestro `screen === "passed"` and `local-service.mjs` server/evidence checks to pass. Unexecuted scenarios (`not_run`) or mismatches fail `receipt.json`.

1. `driver_register_and_open_trip` — formal device registration (`0900000123` / `654321`), authenticated task & order reads, open Trip tab.
2. `no_key_trip_without_map` — shows pickup/dropoff addresses, coordinates, navigation prompt (`請用下方按鈕開啟導航`), and all 4 nav buttons; UI hierarchy confirms no map component and no `Google 地圖` / `Apple 地圖` label.
3. `navigation_web_fallback_all_four` — with no `google.navigation:` handler, all 4 taps open simulated `www.google.com/maps/dir/` with exact fixture coordinates.
4. `navigation_scheme_handler_and_return_action` — with a `google.navigation:` handler, all 4 taps launch that handler with exact coordinates, and returning to the app completes `前往接送點` (`POST /api/driver/tasks/sim-task-with-coords/depart` received exactly once, refreshed status `enroute_pickup`).
5. `trip_missing_coordinates` — missing coordinates hide map and navigation buttons, keep both addresses and `這個地點沒有座標，請聯絡派車台。`, emit zero navigation events, and allow `前往接送點` once.
6. `test_key_shows_google_map` — synthetic-key APK shows `Google 地圖` and the native Google Maps SDK view verified via its accessibility node (`Google Map` on en-US Android emulator images or `停靠點地圖` from `<MapView accessibilityLabel>`) with non-empty bounds in the UI hierarchy, and hides `請用下方按鈕開啟導航`.

## Offline Checks

```bash
pnpm --filter @drts/contracts build
pnpm exec vitest run tests/unit/driver-native-android-trip-map-20261225/local-service.test.ts
pnpm exec vitest run tests/unit/driver-native-map-build/android-packaging.test.ts
pnpm exec vitest run tests/unit/driver-native-ios-map-20261225/local-service.test.ts
bash -n tests/e2e/driver-native-android-trip-map/run-emulator.sh
pnpm exec tsc --noEmit -p tsconfig.json
```

## Handing Back to Parent Task

After the emulator workflow, CI, and independent Claude review pass on the same SHA and merge into `dev`, report the full merge SHA, GitHub Actions run ID, and `receipt.sha256` to `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`. Do **not** register `normal_driver_trip_uses_packaged_map_when_configured_and_coordinate_navigation_when_unavailable` from emulator results — signed builds and real-device checks stay on the parent task.
