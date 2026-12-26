#!/usr/bin/env bash
# Runs the driver App's trip map and coordinate navigation checks in an Android
# emulator, reusing the tracked apps/driver-app/android project for both APKs
# (without GOOGLE_MAPS_ANDROID_KEY and with a synthetic non-real test key).
#
#   run-emulator.sh start       certificates, local service, emulator, Chrome
#                               and location setup, and host-name check
#   run-emulator.sh build-app   build both Release APKs (incremental Gradle
#                               reuse) and the test-only google.navigation:
#                               receiver APK
#   run-emulator.sh test        run all 6 scenarios and write receipt.json
#   run-emulator.sh stop        undo everything `start` and `test` set up
#
# Reuses tests/e2e/pax-native-android-return/run-emulator.sh via `source`
# without modifying that file. Never runs `expo prebuild`, never uses real keys,
# EAS, or Play Store signing.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${DRIVER_ANDROID_MAP_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This changes this machine's network settings. Set DRIVER_ANDROID_MAP_ALLOW_LOCAL=1 to run it on your own Linux machine." >&2
  exit 2
fi

DRIVER_MAP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PAX_ANDROID_RETURN_ALLOW_LOCAL=1
export PAX_ANDROID_WORK_DIR="${DRIVER_ANDROID_MAP_WORK_DIR:-${RUNNER_TEMP:-/tmp}/driver-native-android-trip-map}"
# shellcheck source=../pax-native-android-return/run-emulator.sh
source "$DRIVER_MAP_DIR/../pax-native-android-return/run-emulator.sh"

SERVICE="$DRIVER_MAP_DIR/local-service.mjs"
APP_ID=com.cctechsupport.drts.driver
AVD=driver-native-android-trip-map
PHONE_FILES=/data/local/tmp/driver-map
API=https://api.driver-android-map.test
DEFAULT_TEST_GOOGLE_KEY="SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE"
TEST_GOOGLE_MAPS_KEY="${DRIVER_ANDROID_TEST_GOOGLE_MAPS_KEY:-$DEFAULT_TEST_GOOGLE_KEY}"
NAV_RECEIVER_PKG=com.cctechsupport.drts.test.navreceiver
NAV_RECEIVER_ACTIVITY="$NAV_RECEIVER_PKG/.NavReceiverActivity"
NAV_PROBE_URI="google.navigation:q=25.033964,121.564468&mode=d"
BROWSER_CHECK_URL="https://www.google.com/_driver-browser-check"

# redirect_port_443 sends what the emulator asks of port 443 to this one.
export DRIVER_ANDROID_TLS_PORT="$PAX_IOS_TLS_PORT"
export DRIVER_ANDROID_CONTROL_PORT=3915
export DRIVER_ANDROID_TLS_CERT="$WORK/tls/app-server.pem"
export DRIVER_ANDROID_TLS_KEY="$WORK/tls/app-server.key"
export DRIVER_ANDROID_TLS_BROWSER_CERT="$WORK/tls/browser-server.pem"
export DRIVER_ANDROID_TLS_BROWSER_KEY="$WORK/tls/browser-server.key"
CONTROL="http://127.0.0.1:$DRIVER_ANDROID_CONTROL_PORT"

PREINSTALLED_NAV_PKG=""
PREINSTALLED_NAV_ACTIVITY=""
ACTIVE_NAV_PKG=""
ACTIVE_NAV_ACTIVITY=""

# --------------------------------------------------------------------- helpers

find_build_tools() {
  if [[ -d "$SDK/build-tools/36.0.0" ]]; then
    echo "$SDK/build-tools/36.0.0"
    return 0
  fi
  find "$SDK/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1
}

find_android_jar() {
  find "$SDK/platforms" -mindepth 2 -maxdepth 2 -name android.jar | sort -V | tail -n 1
}

control() {
  curl --fail --silent --show-error --max-time 180 "$CONTROL/$1"
}

front_app() {
  adb shell dumpsys activity activities |
    sed -n -E 's/.*(topResumedActivity=|mResumedActivity: )ActivityRecord\{[^ ]* u0 ([^/ ]+)\/.*/\2/p' |
    tr -d '\r' |
    head -n 1
}

resolve_nav_handler() {
  local line
  line="$(adb shell cmd package resolve-activity --brief \
    -a android.intent.action.VIEW -d "'$NAV_PROBE_URI'" 2>/dev/null |
    tr -d '\r' | tail -n 1 || true)"
  if [[ "$line" == */* && "$line" != *"No activity found"* ]]; then
    echo "$line"
  fi
}

# ------------------------------------------------------------- start and setup

start_service() {
  if [[ ! -f "$WORK/port-443-redirected" ]]; then
    redirect_port_443 -I
    touch "$WORK/port-443-redirected"
  fi
  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "driver android map local service" 30 curl --fail --silent "$CONTROL/health" ||
    { tail -n 30 "$OUT/service.log"; return 1; }
}

prepare_driver_phone() {
  adb shell svc power stayon true
  adb shell wm dismiss-keyguard
  adb shell settings put global hide_error_dialogs 1
  adb shell settings put global verifier_verify_adb_installs 0
  adb shell "echo 'chrome --disable-fre --no-default-browser-check' > /data/local/tmp/chrome-command-line &&
    chmod 644 /data/local/tmp/chrome-command-line"
  adb shell am force-stop "$BROWSER_ID"
  adb shell pm grant "$BROWSER_ID" android.permission.POST_NOTIFICATIONS ||
    echo "This Chrome does not ask for permission to notify."

  # Enable location services and set a synthetic Taipei coordinate.
  adb shell cmd location set-location-enabled true
  adb shell content insert --uri content://com.google.settings/partner \
    --bind name:s:network_location_opt_in --bind value:s:1 || true
  adb emu geo fix 121.5637 25.0375

  local opener
  opener="$(adb shell cmd package resolve-activity --brief \
    -a android.intent.action.VIEW -c android.intent.category.BROWSABLE \
    -d https://www.google.com/ | tr -d '\r' | tail -n 1)"
  [[ "$opener" == "$BROWSER_ID"/* ]] ||
    fail "web pages open in $opener instead of $BROWSER_ID"
}

# Overrides the sourced check_host_names() from pax-native-android-return/run-emulator.sh
# because `pidof zygote64` can transiently return multiple PIDs during a fork,
# causing unquoted `cmp $seen/hosts $PHONE_FILES/hosts` to word-split.
check_host_names() {
  local app_ca_name
  app_ca_name="$(cat "$WORK/app-ca-name")"
  # Android starts every app from zygote, so what zygote sees is what counts.
  adb shell "set -e
    zygote_pid=''
    for p in \$(pidof zygote64); do
      if [ -r \"/proc/\$p/status\" ] && grep -Eq '^PPid:[[:space:]]*1\$' \"/proc/\$p/status\"; then
        zygote_pid=\"\$p\"
        break
      fi
    done
    if [ -z \"\$zygote_pid\" ]; then
      set -- \$(pidof zygote64)
      zygote_pid=\"\${1:-}\"
    fi
    [ -n \"\$zygote_pid\" ]
    seen=\"/proc/\$zygote_pid/root/system/etc\"
    cmp \"\$seen/hosts\" \"$PHONE_FILES/hosts\"
    cmp \"\$seen/security/cacerts/$app_ca_name\" \"$PHONE_FILES/app-ca.pem\"" ||
    fail "apps in the emulator do not get the host names or the certificate" || return 1

  local names name answer address
  names="$(node "$SERVICE" hosts)"
  [[ -n "$names" ]] || fail "there is no host name to check" || return 1
  for name in $names; do
    answer="$(ping_in_emulator "$name")"
    address="$(sed -n 's/^PING [^ ]* (\([^)]*\)).*/\1/p' <<< "$answer")"
    [[ "$address" == "$RUNNER_ADDRESS" ]] ||
      fail "$name resolves to ${address:-nothing} instead of this runner (${answer%%$'\n'*})" || return 1
  done
  # Connect only now that no name leads anywhere else.
  for name in $names; do
    answers_over_https "$name" ||
      fail "$name does not answer over HTTPS in the emulator" || return 1
  done
  echo "Every host name answers from this runner."
}

start() {
  make_certificates
  start_service
  start_emulator
  prepare_driver_phone
  trust_and_map
  check_host_names
}

# ------------------------------------------------------------------ APK builds

inspect_driver_apk() { # apk, expected_key, out_json
  local apk="$1" expected_key="$2" out_json="$3"
  local tools badging certificate resources_file xml_file apk_sha bundle_sha rc=0
  tools="$(find_build_tools)"
  [[ -n "$tools" ]] || fail "Android build-tools not found under $SDK"

  badging="$("$tools/aapt2" dump badging "$apk")"
  [[ "$badging" == *"package: name='$APP_ID'"* ]] || fail "$apk is not the driver App"
  [[ "$badging" != *application-debuggable* ]] || fail "$apk is a debug build"
  certificate="$("$tools/apksigner" verify --print-certs "$apk")"
  [[ "$certificate" == *"CN=Android Debug"* ]] || fail "$apk is not signed with the debug key"

  resources_file="$WORK/inspect-resources.txt"
  xml_file="$WORK/inspect-manifest.txt"
  "$tools/aapt2" dump resources "$apk" > "$resources_file"
  "$tools/aapt2" dump xmltree --file AndroidManifest.xml "$apk" > "$xml_file"
  unzip -p "$apk" assets/index.android.bundle > "$WORK/inspect.bundle"
  LC_ALL=C grep -aqF "$API" "$WORK/inspect.bundle" ||
    fail "$apk bundle does not point to $API"
  [[ "$(unzip -p "$apk" assets/app.config | jq -r .extra.apiBaseUrl)" == "$API" ]] ||
    fail "$apk app.config does not point to $API"

  apk_sha="$(sha256sum "$apk" | cut -d' ' -f1)"
  bundle_sha="$(sha256sum "$WORK/inspect.bundle" | cut -d' ' -f1)"
  rm -f "$WORK/inspect.bundle"

  node - "$resources_file" "$xml_file" "$expected_key" "$apk_sha" "$bundle_sha" "$out_json" <<'NODE' || rc=$?
const { readFileSync, writeFileSync } = require("node:fs");
const [resourcesFile, xmlFile, expectedKey, apkSha256, bundleSha256, outJson] =
  process.argv.slice(2);
const resources = readFileSync(resourcesFile, "utf8");
const xml = readFileSync(xmlFile, "utf8");

const resMatch = resources.match(
  /resource (0x[\da-f]+) string\/driver_google_maps_key(?:\s+\S+)?\s*\n\s*\(\) "([^"]*)"/i,
);
if (!resMatch) {
  console.error("string/driver_google_maps_key not found in APK resources");
  const lines = resources.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes("driver_google_maps_key")) {
      console.error(lines.slice(i, i + 3).join("\n"));
    }
  }
  process.exit(1);
}
const [, resId, actualValue] = resMatch;
if (actualValue !== expectedKey) {
  console.error(
    `driver_google_maps_key mismatch (expected length ${expectedKey.length}, got ${actualValue.length})`,
  );
  process.exit(1);
}
const metadataBlock = xml
  .split(/^\s*E: /m)
  .find((el) => el.includes('"com.google.android.geo.API_KEY"'));
const manifestMetaDataLinked = Boolean(metadataBlock && metadataBlock.includes(resId));
if (!manifestMetaDataLinked) {
  console.error(`com.google.android.geo.API_KEY does not reference ${resId}`);
  process.exit(1);
}
const queriesBlock = xml.split("E: queries")[1]?.split("E: application")[0] ?? "";
const queriesHaveHttps = queriesBlock.includes('"https"');
const queriesHaveGoogleNavigation = queriesBlock.includes('"google.navigation"');
if (!queriesHaveHttps || !queriesHaveGoogleNavigation) {
  console.error("AndroidManifest <queries> missing https or google.navigation");
  process.exit(1);
}
const meta = {
  googleMapsKeyMode: expectedKey ? "synthetic_test_key" : "absent",
  googleMapsKeyEmpty: actualValue === "",
  googleMapsKeyMatchesSynthetic: Boolean(expectedKey && actualValue === expectedKey),
  manifestMetaDataLinked,
  queriesHaveHttps,
  queriesHaveGoogleNavigation,
  apkSha256,
  bundleSha256,
};
writeFileSync(outJson, `${JSON.stringify(meta, null, 2)}\n`);
NODE
  rm -f "$resources_file" "$xml_file"
  return "$rc"
}

build_test_nav_receiver_apk() {
  local tools android_jar dir keystore
  tools="$(find_build_tools)"
  android_jar="$(find_android_jar)"
  keystore="$REPO/apps/driver-app/android/app/debug.keystore"
  [[ -n "$tools" && -n "$android_jar" && -f "$keystore" ]] ||
    fail "missing tools ($tools), android.jar ($android_jar), or debug.keystore"

  dir="$WORK/nav-receiver-build"
  rm -rf "$dir"
  mkdir -p "$dir/src/com/cctechsupport/drts/test/navreceiver" "$dir/classes" "$dir/dex"

  cat > "$dir/AndroidManifest.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.cctechsupport.drts.test.navreceiver">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="33" />
  <application android:label="DRTS Test Nav Receiver">
    <activity
        android:name=".NavReceiverActivity"
        android:exported="true"
        android:launchMode="singleTop">
      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="google.navigation" />
      </intent-filter>
    </activity>
  </application>
</manifest>
XML

  cat > "$dir/src/com/cctechsupport/drts/test/navreceiver/NavReceiverActivity.java" <<'JAVA'
package com.cctechsupport.drts.test.navreceiver;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.TextView;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

public class NavReceiverActivity extends Activity {
  private TextView textView;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    textView = new TextView(this);
    textView.setTextSize(18f);
    textView.setPadding(48, 96, 48, 48);
    setContentView(textView);
    recordIntent(getIntent());
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    recordIntent(intent);
  }

  private void recordIntent(Intent intent) {
    if (intent == null) {
      return;
    }
    String action = intent.getAction() == null ? "" : intent.getAction();
    String uri = intent.getDataString() == null ? "" : intent.getDataString();
    String line = action + "\t" + uri + "\n";
    try {
      File file = new File(getFilesDir(), "received-intents.tsv");
      try (FileOutputStream out = new FileOutputStream(file, true)) {
        out.write(line.getBytes(StandardCharsets.UTF_8));
      }
    } catch (Exception ignored) {
      // Evidence reader falls back to dumpsys if file write fails.
    }
    textView.setText("DRTS Test Nav Receiver\n" + action + "\n" + uri);
  }
}
JAVA

  "$tools/aapt2" link -I "$android_jar" \
    --manifest "$dir/AndroidManifest.xml" \
    -o "$dir/unsigned.apk"
  javac --release 11 -cp "$android_jar" -d "$dir/classes" \
    "$dir/src/com/cctechsupport/drts/test/navreceiver/NavReceiverActivity.java"
  "$tools/d8" --min-api 24 --lib "$android_jar" --output "$dir/dex" \
    "$dir/classes/com/cctechsupport/drts/test/navreceiver/"*.class
  jar -uf "$dir/unsigned.apk" -C "$dir/dex" classes.dex
  "$tools/zipalign" -f 4 "$dir/unsigned.apk" "$dir/aligned.apk"
  "$tools/apksigner" sign \
    --ks "$keystore" --ks-pass pass:android \
    --key-pass pass:android --ks-key-alias androiddebugkey \
    --out "$WORK/nav-receiver.apk" "$dir/aligned.apk"
  "$tools/apksigner" verify "$WORK/nav-receiver.apk" >/dev/null
}

build_app() {
  check_host_names
  if [[ -n "$(git -C "$REPO" status --porcelain -- apps/driver-app)" ]]; then
    fail "apps/driver-app has local changes"
  fi
  if [[ -z "${TEST_GOOGLE_MAPS_KEY//[[:space:]]/}" ]]; then
    fail "TEST_GOOGLE_MAPS_KEY is empty"
  fi
  case "$TEST_GOOGLE_MAPS_KEY" in
    AIza*)
      fail "Refusing a real-looking Google API key for emulator test"
      ;;
  esac

  unset DRIVER_GOOGLE_SERVICES_ANDROID_FILE DRTS_REQUIRE_LIVE_MAP
  export EXPO_PUBLIC_API_URL="$API" EXPO_NO_TELEMETRY=1
  pnpm --dir "$REPO" --filter @drts/contracts build

  cd "$REPO/apps/driver-app/android"

  # Build 1: without GOOGLE_MAPS_ANDROID_KEY (no-map coordinate navigation).
  unset GOOGLE_MAPS_ANDROID_KEY
  if ! ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
    -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=1g" \
    --no-daemon --console=plain > "$WORK/gradle-no-key.log" 2>&1; then
    grep -nE "FAILED|error:|What went wrong|OutOfMemory" "$WORK/gradle-no-key.log" | head -n 40 || true
    tail -n 80 "$WORK/gradle-no-key.log"
    return 1
  fi
  cp app/build/outputs/apk/release/app-release.apk "$WORK/app-no-key.apk"
  inspect_driver_apk "$WORK/app-no-key.apk" "" "$WORK/apk-no-key-meta.json"

  # Build 2: incremental Gradle reuse with only GOOGLE_MAPS_ANDROID_KEY changed.
  if ! GOOGLE_MAPS_ANDROID_KEY="$TEST_GOOGLE_MAPS_KEY" \
    ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
    -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=1g" \
    --no-daemon --console=plain > "$WORK/gradle-test-key.log" 2>&1; then
    grep -nE "FAILED|error:|What went wrong|OutOfMemory" "$WORK/gradle-test-key.log" | head -n 40 || true
    tail -n 80 "$WORK/gradle-test-key.log"
    return 1
  fi
  cp app/build/outputs/apk/release/app-release.apk "$WORK/app-test-key.apk"
  inspect_driver_apk "$WORK/app-test-key.apk" "$TEST_GOOGLE_MAPS_KEY" "$WORK/apk-test-key-meta.json"

  if [[ -n "$(git -C "$REPO" status --porcelain --untracked-files=no -- apps/driver-app)" ]]; then
    fail "the build changed tracked files under apps/driver-app"
  fi
  local no_key_sha test_key_sha
  no_key_sha="$(jq -r .apkSha256 "$WORK/apk-no-key-meta.json")"
  test_key_sha="$(jq -r .apkSha256 "$WORK/apk-test-key-meta.json")"
  [[ "$no_key_sha" != "$test_key_sha" ]] ||
    fail "noKey and testKey APKs unexpectedly have identical SHA-256 hashes"

  build_test_nav_receiver_apk
}

# ------------------------------------------------------------------- scenarios

run_flow() { # step, shot
  local step_name="$1" shot_name="${2:-$1}"
  (cd "$OUT/screens" && "$WORK/maestro/bin/maestro" --device "$ANDROID_SERIAL" test \
    -e "STEP=$step_name" -e "SHOT=$shot_name" -e "CONTROL=$CONTROL" \
    --debug-output "$OUT/maestro/$shot_name" --flatten-debug-output \
    "$DRIVER_MAP_DIR/trip-map-flow.yaml")
  find "$OUT/maestro/$shot_name" -path '*/takeScreenshot/*.png' -type f \
    -exec cp -f {} "$OUT/screens/" \; || true
}

dump_hierarchy() { # label (no_key | test_key)
  local label="$1"
  mkdir -p "$OUT/hierarchies"
  local remote="$PHONE_FILES/ui-${label}.xml"
  local xml_out="$OUT/hierarchies/${label}.xml"
  local json_out="$OUT/hierarchies/${label}.json"
  local report_out="$OUT/hierarchies/${label}-report.json"

  adb shell "mkdir -p $PHONE_FILES && rm -f $remote" || true
  if adb shell uiautomator dump "$remote" > "$OUT/hierarchies/${label}-dump.log" 2>&1 &&
    adb pull "$remote" "$xml_out" >/dev/null 2>&1 &&
    [[ -s "$xml_out" ]] && grep -q '<node ' "$xml_out"; then
    node "$SERVICE" inspect-hierarchy "$xml_out" "$report_out"
    return 0
  fi

  echo "::warning::uiautomator dump failed for $label; falling back to maestro hierarchy"
  if "$WORK/maestro/bin/maestro" --device "$ANDROID_SERIAL" hierarchy \
    > "$json_out" 2> "$OUT/hierarchies/${label}-maestro.err" && [[ -s "$json_out" ]]; then
    node "$SERVICE" inspect-hierarchy "$json_out" "$report_out"
    return 0
  fi

  node "$SERVICE" inspect-hierarchy "-" "$report_out"
  return 1
}

cleanup_nav_handlers() {
  if [[ -f "$WORK/preinstalled-disabled" && -n "$PREINSTALLED_NAV_PKG" ]]; then
    adb shell pm enable "$PREINSTALLED_NAV_PKG" >/dev/null 2>&1 || true
    rm -f "$WORK/preinstalled-disabled"
  fi
  if [[ -f "$WORK/test-receiver-installed" ]]; then
    adb uninstall "$NAV_RECEIVER_PKG" >/dev/null 2>&1 || true
    rm -f "$WORK/test-receiver-installed"
  fi
}

scenario_driver_register_and_open_trip() {
  run_flow driver_register_and_open_trip
}

scenario_no_key_trip_without_map() {
  run_flow no_key_trip_without_map
  dump_hierarchy no_key
}

scenario_navigation_web_fallback_all_four() {
  # Ensure NO package handles google.navigation: during web fallback.
  if [[ -f "$WORK/test-receiver-installed" ]]; then
    adb uninstall "$NAV_RECEIVER_PKG" >/dev/null 2>&1 || true
    rm -f "$WORK/test-receiver-installed"
  fi
  if [[ -n "$PREINSTALLED_NAV_PKG" ]]; then
    adb shell pm disable-user --user 0 "$PREINSTALLED_NAV_PKG"
    touch "$WORK/preinstalled-disabled"
  fi
  local remaining
  remaining="$(resolve_nav_handler)"
  [[ -z "$remaining" ]] ||
    fail "google.navigation: still resolves to $remaining during web fallback"
  run_flow navigation_web_fallback_all_four
}

is_driver_in_front() { [[ "$(front_app)" == "$APP_ID" ]]; }
is_nav_handler_in_front() { [[ "$(front_app)" == "$ACTIVE_NAV_PKG" ]]; }

scenario_navigation_scheme_handler_and_return_action() {
  local using_test_receiver=false
  if [[ -n "$PREINSTALLED_NAV_PKG" ]]; then
    if [[ -f "$WORK/preinstalled-disabled" ]]; then
      adb shell pm enable "$PREINSTALLED_NAV_PKG"
      rm -f "$WORK/preinstalled-disabled"
    fi
    ACTIVE_NAV_PKG="$PREINSTALLED_NAV_PKG"
    ACTIVE_NAV_ACTIVITY="$PREINSTALLED_NAV_ACTIVITY"
    using_test_receiver=false
  else
    adb install -r "$WORK/nav-receiver.apk"
    touch "$WORK/test-receiver-installed"
    ACTIVE_NAV_PKG="$NAV_RECEIVER_PKG"
    ACTIVE_NAV_ACTIVITY="$NAV_RECEIVER_ACTIVITY"
    using_test_receiver=true
  fi

  local resolved
  resolved="$(resolve_nav_handler)"
  [[ "$resolved" == "$ACTIVE_NAV_PKG"/* ]] ||
    fail "google.navigation: resolved to '${resolved:-none}' instead of $ACTIVE_NAV_PKG/*"
  ACTIVE_NAV_ACTIVITY="$resolved"
  printf '%s\n' "$ACTIVE_NAV_PKG" > "$WORK/active-nav-pkg"
  printf '%s\n' "$ACTIVE_NAV_ACTIVITY" > "$WORK/active-nav-activity"
  printf '%s\n' "$using_test_receiver" > "$WORK/used-test-receiver"

  run_flow scheme_open_trip scheme_open_trip
  local targets=(
    "pickup_google pickup google"
    "pickup_system pickup system"
    "dropoff_google dropoff google"
    "dropoff_system dropoff system"
  )
  local entry key stop_name provider_name
  for entry in "${targets[@]}"; do
    read -r key stop_name provider_name <<< "$entry"
    if [[ "$using_test_receiver" == true ]]; then
      adb shell "rm -f /data/data/$NAV_RECEIVER_PKG/files/received-intents.tsv" || true
    fi
    adb shell am force-stop "$ACTIVE_NAV_PKG" || true
    adb logcat -b all -c || true

    control "mark/tap_scheme_${key}" >/dev/null
    run_flow "tap_scheme_${key}" "scheme_${key}"
    wait_for "navigation handler $ACTIVE_NAV_PKG in front" 30 is_nav_handler_in_front
    sleep 2
    adb exec-out screencap -p > "$OUT/screens/scheme_${key}.png" || true

    local tsv_file="$OUT/scheme-${key}-intents.tsv"
    local dumpsys_file="$OUT/scheme-${key}-dumpsys.txt"
    local parsed_file="$OUT/scheme-${key}-parsed.json"
    rm -f "$tsv_file"
    if [[ "$using_test_receiver" == true ]]; then
      adb shell "cat /data/data/$NAV_RECEIVER_PKG/files/received-intents.tsv" \
        > "$tsv_file" 2>/dev/null || true
    fi
    {
      adb shell dumpsys activity activities 2>/dev/null || true
      adb shell dumpsys activity top 2>/dev/null || true
    } > "$dumpsys_file"

    node "$SERVICE" parse-scheme-intent \
      "$tsv_file" "$dumpsys_file" "$ACTIVE_NAV_PKG" \
      "$stop_name" "$provider_name" "$ACTIVE_NAV_ACTIVITY" "$parsed_file"

    curl --fail --silent --show-error -X POST \
      -H "Content-Type: application/json" \
      --data-binary "@$parsed_file" \
      --output /dev/null \
      "$CONTROL/observe/scheme_nav"

    adb shell am force-stop "$ACTIVE_NAV_PKG" || true
    adb shell am start -W -n "$APP_ID/.MainActivity" >/dev/null
    wait_for "driver app back in front" 30 is_driver_in_front
  done

  run_flow return_trip_action return_trip_action

  if [[ -f "$WORK/test-receiver-installed" ]]; then
    adb uninstall "$NAV_RECEIVER_PKG" >/dev/null 2>&1 || true
    rm -f "$WORK/test-receiver-installed"
  fi
}

scenario_trip_missing_coordinates() {
  run_flow trip_missing_coordinates
}

scenario_test_key_shows_google_map() {
  adb install -r -g "$WORK/app-test-key.apk"
  run_flow test_key_shows_google_map
  dump_hierarchy test_key

  # Give slow Google Maps SDK onMapReady / marker rendering one extra chance and
  # keep the screenshot synchronized with the hierarchy dump.
  local xml_file="$OUT/hierarchies/test_key.xml"
  if [[ -f "$xml_file" ]] &&
    (! grep -q "1. 上車點" "$xml_file" || ! grep -q "2. 下車點" "$xml_file"); then
    sleep 5
    adb exec-out screencap -p > "$OUT/screens/test_key_shows_google_map.png" || true
    dump_hierarchy test_key
  fi

  # Always capture Scenario 6 logcat and a focused Google Maps diagnostic excerpt
  # so fake-key rendering limits are backed by runtime evidence.
  adb logcat -d | gzip > "$OUT/logcat-test_key_shows_google_map.log.gz" || true
  adb logcat -d |
    grep -vE "Maestro[[:space:]]*:|Skipping invisible child" |
    grep -E "Google Maps|GoogleMap|MapsInitializer|Authorization failure|API Key:|API_KEY|AIRMap|AirMap|MapView|MapMarker|gms\.maps|maps_dynamite|maps_core_dynamite|DynamiteModule|GoogleCertificatesRslt" |
    tail -n 300 > "$OUT/hierarchies/test_key-map-logcat.txt" || true
}

run_scenario() { # name
  local name="$1" result=failed
  echo "::group::$name"
  control "scenario/$name" >/dev/null
  adb logcat -b all -c || true
  set +e
  (
    set -e
    "scenario_$name"
  )
  local status=$?
  set -e
  if [[ $status -eq 0 ]]; then
    result=passed
  else
    adb exec-out screencap -p > "$OUT/screens/${name}_failed.png" || true
    adb logcat -d | gzip > "$OUT/logcat-$name.log.gz" || true
  fi
  printf '%s\t%s\n' "$name" "$result" >> "$OUT/screen-results.tsv"
  echo "::endgroup::"
  echo "$name: screen $result"
}

describe_run() {
  local preinstalled_present=false
  [[ -n "$PREINSTALLED_NAV_PKG" ]] && preinstalled_present=true
  local active_pkg="$ACTIVE_NAV_PKG"
  local active_activity="$ACTIVE_NAV_ACTIVITY"
  local used_test_receiver=false
  if [[ -f "$WORK/active-nav-pkg" ]]; then
    active_pkg="$(cat "$WORK/active-nav-pkg")"
  fi
  if [[ -f "$WORK/active-nav-activity" ]]; then
    active_activity="$(cat "$WORK/active-nav-activity")"
  fi
  if [[ -f "$WORK/used-test-receiver" ]]; then
    used_test_receiver="$(cat "$WORK/used-test-receiver")"
  elif [[ -z "$PREINSTALLED_NAV_PKG" ]]; then
    active_pkg="$NAV_RECEIVER_PKG"
    active_activity="$NAV_RECEIVER_ACTIVITY"
    used_test_receiver=true
  fi

  jq -n \
    --arg commit "$(git -C "$REPO" rev-parse HEAD)" \
    --arg run "${GITHUB_RUN_ID:-local}" \
    --arg attempt "${GITHUB_RUN_ATTEMPT:-1}" \
    --arg runner "${ImageOS:-local} ${ImageVersion:-}" \
    --arg emulator "$(sed -n 's/^Pkg.Revision=//p' "$SDK/emulator/source.properties")" \
    --arg device "$DEVICE_TYPE" \
    --arg image "$IMAGE" \
    --arg revision "$(sed -n 's/^Pkg.Revision=//p' "$SDK/${IMAGE//;//}/source.properties")" \
    --arg release "$(property ro.build.version.release)" \
    --arg api "$(property ro.build.version.sdk)" \
    --arg fingerprint "$(property ro.build.fingerprint)" \
    --arg browser "$BROWSER_ID" \
    --arg browserVersion "$(version_of "$BROWSER_ID")" \
    --arg maestro "$MAESTRO_VERSION" \
    --arg appVersion "$(version_of "$APP_ID")" \
    --argjson preinstalledHandlerPresent "$preinstalled_present" \
    --arg preinstalledPackage "${PREINSTALLED_NAV_PKG:-none}" \
    --arg activePackage "$active_pkg" \
    --arg resolvedActivity "$active_activity" \
    --argjson testOnlyReceiverInstalled "$used_test_receiver" \
    --slurpfile noKey "$WORK/apk-no-key-meta.json" \
    --slurpfile testKey "$WORK/apk-test-key-meta.json" '
    {
      commit: $commit,
      runId: $run,
      runAttempt: $attempt,
      runner: $runner,
      emulator: {version: $emulator, device: $device, image: $image, imageRevision: $revision},
      android: {release: $release, api: $api, fingerprint: $fingerprint},
      browser: {package: $browser, version: $browserVersion},
      maestro: $maestro,
      app: {configuration: "Release", project: "apps/driver-app/android",
            architecture: "x86_64", version: $appVersion},
      builds: {noKey: $noKey[0], testKey: $testKey[0]},
      googleNavigationPaths: {
        preinstalledHandlerPresent: $preinstalledHandlerPresent,
        preinstalledPackage: $preinstalledPackage,
        webFallbackHandlerDisabledOrAbsent: true
      },
      googleNavigationHandler: {
        activePackage: $activePackage,
        resolvedActivity: $resolvedActivity,
        testOnlyReceiverInstalled: $testOnlyReceiverInstalled,
        preinstalledHandlerPresent: $preinstalledHandlerPresent
      },
      differencesFromStoreBuild: [
        "signed with a debug key",
        "x86_64 only",
        "an APK instead of an App Bundle",
        "talks to the simulated driver API and simulated www.google.com/maps/dir/",
        "synthetic non-real GOOGLE_MAPS_ANDROID_KEY in testKey build only",
        "no Firebase push configuration"
      ],
      certificates: {
        app: "a CA of this run in the system store",
        browser: "a second CA of this run among the user CAs"
      }
    }'
}

run_tests() {
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true MAESTRO_DRIVER_STARTUP_TIMEOUT=240000
  trap cleanup_nav_handlers EXIT

  check_host_names
  install_maestro
  adb shell wm dismiss-keyguard
  adb install -g "$WORK/app-no-key.apk"

  # Probe whether the emulator image already ships a google.navigation: handler.
  local initial_handler
  initial_handler="$(resolve_nav_handler)"
  if [[ -n "$initial_handler" ]]; then
    PREINSTALLED_NAV_ACTIVITY="$initial_handler"
    PREINSTALLED_NAV_PKG="${initial_handler%%/*}"
    ACTIVE_NAV_PKG="$PREINSTALLED_NAV_PKG"
    ACTIVE_NAV_ACTIVITY="$PREINSTALLED_NAV_ACTIVITY"
    echo "Preinstalled google.navigation: handler found: $initial_handler"
  else
    echo "No preinstalled google.navigation: handler; will install test-only receiver APK for scheme scenario."
    ACTIVE_NAV_PKG="$NAV_RECEIVER_PKG"
    ACTIVE_NAV_ACTIVITY="$NAV_RECEIVER_ACTIVITY"
  fi

  rm -f "$OUT/screen-results.tsv"
  mkdir -p "$OUT/screens" "$OUT/maestro" "$OUT/hierarchies"

  # Fail fast if Chrome cannot open our simulated www.google.com page.
  control "scenario/prepare_browser" >/dev/null
  run_flow prepare_browser prepare_browser
  curl --fail --silent "$CONTROL/events" |
    jq -e 'any(.[]; .caller == "probe" and .path == "/_driver-browser-check" and .status == 200)' >/dev/null ||
    fail "Chrome did not load the simulated www.google.com browser check page"

  local name
  for name in $(node "$SERVICE" scenarios); do
    run_scenario "$name"
  done

  cleanup_nav_handlers
  curl --fail --silent --show-error --output "$OUT/requests.json" "$CONTROL/events"

  describe_run > "$WORK/build.json"
  jq -e '[.. | strings] | all(test("\\S"))' "$WORK/build.json" >/dev/null || {
    cat "$WORK/build.json"
    fail "the receipt would miss a required version or metadata string"
  }

  local test_key_hierarchy_raw="-"
  if [[ -f "$OUT/hierarchies/test_key.xml" ]]; then
    test_key_hierarchy_raw="$OUT/hierarchies/test_key.xml"
  elif [[ -f "$OUT/hierarchies/test_key.json" ]]; then
    test_key_hierarchy_raw="$OUT/hierarchies/test_key.json"
  fi
  local test_key_screenshot="-"
  if [[ -f "$OUT/screens/test_key_shows_google_map.png" ]]; then
    test_key_screenshot="$OUT/screens/test_key_shows_google_map.png"
  fi
  local test_key_logcat="-"
  if [[ -f "$OUT/hierarchies/test_key-map-logcat.txt" ]]; then
    test_key_logcat="$OUT/hierarchies/test_key-map-logcat.txt"
  fi
  node "$SERVICE" inspect-markers \
    "$test_key_hierarchy_raw" \
    "$test_key_screenshot" \
    "$OUT/requests.json" \
    "$OUT/markers.json" \
    "$test_key_logcat" || true

  local receipt_rc=0
  node "$SERVICE" receipt \
    --allow-synthetic-key-auth-unobserved \
    "$WORK/build.json" \
    "$OUT/screen-results.tsv" \
    "$OUT/requests.json" \
    "$OUT/hierarchies/no_key-report.json" \
    "$OUT/hierarchies/test_key-report.json" \
    "$OUT/receipt.json" \
    "$OUT/markers.json" || receipt_rc=$?
  sha256sum "$OUT/receipt.json" | tee "$OUT/receipt.sha256"
  return "$receipt_rc"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-}" in
    start) start ;;
    build-app) build_app ;;
    test) run_tests ;;
    stop) stop ;;
    *)
      echo "usage: run-emulator.sh start|build-app|test|stop" >&2
      exit 2
      ;;
  esac
fi
