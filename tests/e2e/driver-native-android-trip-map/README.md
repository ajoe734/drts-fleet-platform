# Driver App trip map and coordinate navigation in an Android emulator

Builds the tracked `apps/driver-app/android` native project (Release, debug-keystore signature, **no `expo prebuild`**) twice incrementally in one job — once without `GOOGLE_MAPS_ANDROID_KEY` and once with a clearly synthetic non-real key — and verifies map-absent coordinate navigation, `google.navigation:` vs `https://www.google.com/maps/dir/` fallback across pickup/dropoff × Google/system buttons, missing-coordinate fallback, return-to-app trip action, and Google Map component selection.

| Field                                               | Value                                                                                                                                                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task                                                | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV-3` (follow-up to `DEV-2`)                                                                                                                                   |
| Parent task (retains real-device/signed acceptance) | `DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123`                                                                                                                                                                |
| Baseline `origin/dev` SHA                           | `e7b3ece6f3f72056b97247c319122f5852dd302a`                                                                                                                                                                      |
| Verified ancestors in `origin/dev`                  | `ad60ad3705c43ca1c2229b8c24e29a3d534655b7` (DEV-2 Android emulator flow), `897540401c6ec0c6f245bce4bf05b276bc19fa97` (iPhone driver map flow), `4e0fce4b9ed494d1f464df6245fc6531e2a43dd2` (Android return flow) |
| Prior DEV-2 receipt audited                         | `run-51776470608` (commit `eaff564ed9dd117fbedd6b65ad9ada2a6deb7cc0`, `receipt.json` SHA-256 `f14a16eaad0275351f07839978c31a96184596bf1487ea6eb5fbb6e4ced10785`)                                                |
| Pre-existing driver Android trip-map workflow       | `.github/workflows/driver-android-trip-map-emulator.yml` (reused as-is)                                                                                                                                         |

**A pass proves none of these.** Every `receipt.json` always marks all five as `unverified`:

- `physicalDevice`: `unverified`
- `releaseSigning`: `unverified`
- `realGoogleMapsKey`: `unverified`
- `googleMapsTiles`: `unverified`
- `realGoogleMaps`: `unverified`

## Files

| File                                                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run-emulator.sh`                                                          | Reuses `tests/e2e/pax-native-android-return/run-emulator.sh` via `source`; builds both APKs incrementally + optional test-only `google.navigation:` receiver APK; probes handler availability; runs Maestro, UI hierarchy dumps, marker inspection (`inspect-markers`), and Google Maps logcat capture; cleans up                                                                                   |
| `local-service.mjs`                                                        | Zero-dependency driver API stand-in (imports `FIXTURES`, `SIM_DRIVER`, `REFUSED_HOSTS`, `decodePng` from `../driver-native-ios-map/local-service.mjs`), dual-CA SNI server for `www.google.com/maps/dir/`, `google.navigation:` URI & intent capture parser, XML/JSON hierarchy analyzer, two-marker verifier (`analyzeAndroidMapMarkers`), strict tap-bracketed scenario checks, receipt generator |
| `trip-map-flow.yaml`                                                       | Maestro UI flow covering registration, no-key coordinate screen, all 4 web fallback taps, all 4 scheme taps + return trip action, missing coordinates, and test-key Google Map screen with non-failing native marker probes (`1. 上車點`, `2. 下車點`)                                                                                                                                              |
| `.github/workflows/driver-android-trip-map-emulator.yml`                   | Single `ubuntu-24.04` PR job reusing Gradle build & emulator (skipped automatically if repo becomes private)                                                                                                                                                                                                                                                                                        |
| `tests/unit/driver-native-android-trip-map-20261225/local-service.test.ts` | Offline contract, navigation URI, hierarchy, two-marker verification, negative (`座標錯誤`, `少開一次`, `情境未執行`, `畫面與紀錄不符`, `缺一標記`, `同一標記重複計數`, `地圖外同色圖案`, `缺少畫面證據`), and structural guardrail tests                                                                                                                                                           |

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
6. `test_key_shows_google_map` — synthetic-key APK shows `Google 地圖` and the native Google Maps SDK view verified via its accessibility node (`Google Map` on en-US Android emulator images or `停靠點地圖` from `<MapView accessibilityLabel>`) with non-empty bounds in the UI hierarchy, hides `請用下方按鈕開啟導航`, and **additionally verifies two distinct, separated markers (`1. 上車點` and `2. 下車點`) inside `mapBounds`**, with per-marker source and SHA-256 hash recorded in `receipt.json`'s `markers` field.

## Two-Marker Verification Contract & DEV-2 Audit (`run-51776470608`)

Auditing the prior DEV-2 evidence under `.local/driver-trip-native-map-20261123-dev-2/run-51776470608` revealed that DEV-2 only checked whether the `Google Map` container existed:

- `receipt.json` (`f14a16eaad0275351f07839978c31a96184596bf1487ea6eb5fbb6e4ced10785`) reported `test_key_shows_google_map` passed on `hasMapComponent: true` (`mapBounds: [126,904][954,1534]`).
- `hierarchies/test_key.xml` (`5197dc5cc7027a0060cdb70e0ac09c96cfd23e0b94824cc46b1fda013fd7ea4e`) contained **0** marker accessibility nodes (`1. 上車點`, `2. 下車點`) and one Google watermark `ImageView` (`[139,1463][297,1521]`).
- `screens/test_key_shows_google_map.png` (`7bb5eb53d775060e683dc2ff8f0c431322e724ec5689cc742b95104c3de21252`, `1080x2400`) contained **0** non-beige pixels inside `mapBounds` outside the Google watermark logo (neither marker rendered). Meanwhile, the Google watermark logo contained 124 green (`52,168,83`) and 785 red (`234,67,53`) pixels, and pixels outside `mapBounds` contained 3,001 green (`即時`/`座標可導航`) and 11,453 red (`SOS`) pixels.

To eliminate false passes, `analyzeAndroidMapMarkers` enforces:

1. **Source alignment (`apps/driver-app/components/driver-trip-map.tsx`)**: pickup marker `1. 上車點` (`driverCanvasTheme.success`, `#34D399` dark / `#0F7B5A` light) and dropoff marker `2. 下車點` (`driverCanvasTheme.danger`, `#F87171` dark / `#B42318` light).
2. **Priority 1 — Native accessibility nodes (`native_accessibility_node`)**: requires two distinct (`nodeIndex` differs), separated non-text/non-control nodes inside `mapBounds`, rejecting the no-map fallback `pinRow` colon format (`1. 上車點:`, `2. 下車點:`), `TextView`/`Button`/`ImageButton`/`ImageView` spoofing, and single-node double-counting.
3. **Priority 2 — Map-scoped PNG pin cluster analysis (`screenshot_pin_analysis`)**: runs strictly inside `mapBounds`, masks out `mapOverlayControls` (including Google watermark `ImageView` and in-map buttons with density-scaled padding), scales minimum cluster size/dimension/separation by `max(1, min(scaleX, scaleY), min(width / 420, height / 800))`, and requires two separated contiguous clusters (pickup teal-green and dropoff red).
4. **Fail closed (`not_observed`)**: if the synthetic-key Android environment cannot render markers (or screenshot/hierarchy evidence is missing), `markers.passed`, `scenarios[5].passed`, and `receipt.passed` **all remain `false`** — never guessing a pass. `inspectGoogleMapsLogcat` parses the Maestro-filtered `hierarchies/test_key-map-logcat.txt` excerpt and attaches `googleMapsDiagnostic` (`authorizationFailure`, `matchedSyntheticKey`, `renderer`, `gmsPackageVersion`, `mapsRendererVersion`, `sha256`), and each marker object (`pickup` and `dropoff`) records `status` (`verified` / `not_observed`) plus `inspectedEvidence` hashes for `hierarchy`, `screenshot`, and `logcat`.

### Run `51881031998` Forensic Result (SHA `b1162cfd5b80fda012c372594204220fbe5aa030`)

- Scenarios 1–5 (`driver_register_and_open_trip`, `no_key_trip_without_map`, `navigation_web_fallback_all_four`, `navigation_scheme_handler_and_return_action`, `trip_missing_coordinates`) all passed (`screen: passed`, `server: passed`).
- Scenario 6 (`test_key_shows_google_map`):
  - `hierarchies/test_key.xml` (`a406ceced0299eec0d7b50499b5b43744393b8e7db240b2b49c15384b2f1f906`): `Google Map` container `[126,838][954,1468]` + Google watermark `ImageView` `[139,1397][297,1455]`, **0** marker accessibility nodes.
  - `screens/test_key_shows_google_map.png` (`066e6a0683b389319f9782a455c34eb719ff235eefec9b20f6e355c635a27476`): all `507,499` pixels inside `mapBounds` outside the Google watermark logo are a single uniform beige color `(236, 233, 225)` (`#ECE9E1`) — 0 pickup green pixels, 0 dropoff red pixels.
  - `logcat-test_key_shows_google_map.log.gz` (`f68203fa1f045a174a32406f5c26be0847af3ad5096587f025531c7bccc34cf1`): `MapsInitializer: loadedRenderer: LEGACY` (`maps_dynamite:203115000`, GMS `231818047`) logged `Google Maps Android API: Authorization failure.` for `API Key: SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE` (`5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25;com.cctechsupport.drts.driver`). Because the Google Maps SDK blanks the canvas on `Authorization failure`, neither tiles nor marker overlays render under the synthetic key.
  - Secondary note: whether `react-native-maps@1.20.1` with `newArchEnabled=true` renders markers cleanly under a valid Google Maps key cannot be verified with a synthetic key and stays `unverified` for the parent task.

### `markerVerificationStatus` & Workflow Exit Contract

`receipt.json` records `markerVerificationStatus`:

- `"verified"`: both distinct, separated markers passed verification (`markers.passed === true` and `receipt.passed === true`).
- `"unobserved_synthetic_key_auth_failure"`: `markers.passed === false` and `receipt.passed === false`, **and** all 8 strict conditions of `isKnownSyntheticKeyAuthLimitation(receipt)` hold (zero build problems, `synthetic_test_key` mode matching the synthetic key, all 5 other scenarios completely passed, Scenario 6 screen and map component passed with only marker verification failing and no refused hosts, **both** markers absent — 1-of-2 missing is always rejected, complete hierarchy and screenshot evidence with 0 pickup/dropoff pixels inside `mapBounds`, and logcat proving `Google Maps Android API: Authorization failure` for the synthetic key with a valid SHA-256 hash).
- `"failed"`: any other failure (including 1-of-2 markers missing, missing screenshot/hierarchy/logcat evidence, missing auth failure proof, or any Scenario 1–5 / map-component / build / host failure).

By default, `local-service.mjs receipt` exits `1` whenever `receipt.passed === false`. Only `run-emulator.sh` passes `--allow-synthetic-key-auth-unobserved` so the hosted workflow exits `0` solely when `isKnownSyntheticKeyAuthLimitation(receipt)` is `true`, while still leaving `markers.passed`, `scenarios[5].passed`, and `receipt.passed` as `false` and printing a prominent `MISSING EVIDENCE (synthetic key auth failure)` warning.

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
