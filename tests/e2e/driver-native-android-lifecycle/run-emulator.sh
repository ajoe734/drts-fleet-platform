#!/usr/bin/env bash
# Runs the driver App in an Android emulator: background location, lost network,
# ended process and SOS.
#
#   run-emulator.sh start       certificates, local service, emulator, and the
#                               check that every API address stays on this runner
#   run-emulator.sh build-app   build the release App; repeats that check first
#   run-emulator.sh test        run every scenario and write the receipt
#   run-emulator.sh stop        undo everything `start` and `test` set up
#
# The emulator, its certificates and that check are the passenger App's, loaded
# from tests/e2e/pax-native-android-return/run-emulator.sh.
#
# It redirects port 443 of this machine's loopback address and starts an
# emulator, so it only runs on a GitHub runner unless told otherwise.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${DRIVER_ANDROID_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This changes this machine's network settings. Set DRIVER_ANDROID_ALLOW_LOCAL=1 to run it on your own Linux machine." >&2
  exit 2
fi

DRIVER_CHECK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PAX_ANDROID_RETURN_ALLOW_LOCAL=1
export PAX_ANDROID_WORK_DIR="${DRIVER_ANDROID_WORK_DIR:-${RUNNER_TEMP:-/tmp}/driver-native-android-lifecycle}"
# Gives REPO, WORK, OUT, SDK, IMAGE, DEVICE_TYPE, RUNNER_ADDRESS and the MAESTRO
# names, and the functions named above and below that are not defined here.
# shellcheck source=../pax-native-android-return/run-emulator.sh
source "$DRIVER_CHECK/../pax-native-android-return/run-emulator.sh"

SERVICE="$DRIVER_CHECK/local-service.mjs"
APP_ID=com.cctechsupport.drts.driver
AVD=driver-native-android-lifecycle
PHONE_FILES=/data/local/tmp/driver
API=https://api.driver-android.test
QUEUE=drts-driver-location-queue.db

# redirect_port_443 sends what the emulator asks of port 443 to this one.
export DRIVER_ANDROID_TLS_PORT="$PAX_IOS_TLS_PORT"
export DRIVER_ANDROID_CONTROL_PORT=3913
export DRIVER_ANDROID_TLS_CERT="$WORK/tls/app-server.pem"
export DRIVER_ANDROID_TLS_KEY="$WORK/tls/app-server.key"
CONTROL="http://127.0.0.1:$DRIVER_ANDROID_CONTROL_PORT"

# A position waits at most 5 minutes for its next try. In front, the App looks
# for due ones every 10 seconds; in the background only when a new one comes.
LONGEST_RETRY=420

# In the background the App keeps a position to itself that comes less than 30
# seconds after the last one it sent, and Google Play services hand it each place
# only once. A phone that moves sooner would lose that place.
STANDSTILL=32

# ---------------------------------------------------------------- start and build

start_service() {
  # `stop` of the passenger script undoes this when it finds that file.
  if [[ ! -f "$WORK/port-443-redirected" ]]; then
    redirect_port_443 -I
    touch "$WORK/port-443-redirected"
  fi
  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "local service" 30 curl --fail --silent "$CONTROL/health" ||
    { tail -n 30 "$OUT/service.log"; return 1; }
}

prepare_phone() {
  adb shell svc power stayon true
  adb shell wm dismiss-keyguard
  adb shell settings put global hide_error_dialogs 1
  adb shell settings put global verifier_verify_adb_installs 0
  # What a phone asks once when an App first wants its position.
  adb shell cmd location set-location-enabled true
  adb shell content insert --uri content://com.google.settings/partner \
    --bind name:s:network_location_opt_in --bind value:s:1
}

start() {
  make_certificates
  start_service
  start_emulator
  prepare_phone
  trust_and_map
  check_host_names
}

build_app() {
  # Nothing is built while an API address could still lead outside.
  check_host_names
  cd "$REPO/apps/driver-app"
  if [[ -n "$(git status --porcelain -- .)" ]]; then
    fail "apps/driver-app has local changes"
  fi
  # Neither a Google Maps key nor a push project: neither is under test.
  unset GOOGLE_MAPS_ANDROID_KEY DRIVER_GOOGLE_SERVICES_ANDROID_FILE DRTS_REQUIRE_LIVE_MAP
  export EXPO_PUBLIC_API_URL="$API" EXPO_NO_TELEMETRY=1
  pnpm --filter @drts/contracts build

  # The Android project in this repository, as it is: no `expo prebuild`.
  cd android
  if ! ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
    -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=1g" \
    --no-daemon --console=plain > "$WORK/gradle.log" 2>&1; then
    grep -nE "FAILED|error:|What went wrong|OutOfMemory" "$WORK/gradle.log" | head -n 40 || true
    tail -n 80 "$WORK/gradle.log"
    return 1
  fi
  if [[ -n "$(git status --porcelain --untracked-files=no -- .)" ]]; then
    fail "the build changed the Android project"
  fi
  cp app/build/outputs/apk/release/app-release.apk "$WORK/app.apk"
  inspect_app
}

inspect_app() {
  local tools badging certificate
  tools="$SDK/build-tools/36.0.0" # the one this project builds with
  badging="$("$tools/aapt2" dump badging "$WORK/app.apk")"
  [[ "$badging" == *"package: name='$APP_ID'"* ]] || fail "this is not the driver App"
  [[ "$badging" != *application-debuggable* ]] || fail "this is a debug build"
  certificate="$("$tools/apksigner" verify --print-certs "$WORK/app.apk")"
  [[ "$certificate" == *"CN=Android Debug"* ]] || fail "the App is not signed with the debug key"
  unzip -p "$WORK/app.apk" assets/index.android.bundle > "$WORK/index.android.bundle"
  LC_ALL=C grep -aqF "$API" "$WORK/index.android.bundle" ||
    fail "the App bundle does not use the local service"
  [[ "$(unzip -p "$WORK/app.apk" assets/app.config | jq -r .extra.apiBaseUrl)" == "$API" ]] ||
    fail "the App settings do not use the local service"
}

# ------------------------------------------------------- what the scenarios are of

control() { curl --fail --silent --show-error --max-time 600 "$CONTROL/$1"; }
fact() { # jq arguments that make the JSON
  jq -cn "$@" | curl --fail --silent --show-error --output /dev/null \
    --data-binary @- "$CONTROL/fact"
}
served() { # condition, seconds
  [[ "$(control "wait/$1?seconds=$2" | jq -r .served)" == true ]] ||
    { echo "The service waited $2 seconds for $1 in vain." >&2; return 1; }
}
step() { # step of lifecycle-flow.yaml, number of the place
  local name="${SCENARIO}_$1${2:+_$2}"
  (cd "$OUT/screens" && "$WORK/maestro/bin/maestro" --device "$ANDROID_SERIAL" test \
    -e "STEP=$1" -e "SHOT=$name" -e "CONTROL=$CONTROL" \
    -e "LAT=${LAT:-}" -e "LNG=${LNG:-}" \
    --debug-output "$OUT/maestro/$name" --flatten-debug-output \
    "$DRIVER_CHECK/lifecycle-flow.yaml")
}

process_id() { adb shell pidof "$APP_ID" || true; }
note_app() { # state, more jq arguments
  local state="$1"
  shift
  # jq keeps the first of two arguments with one name, so a caller's own wins.
  fact "$@" --arg state "$state" --arg processId "$(process_id)" \
    '{fact: "app"} + $ARGS.named'
}
# The app on the screen, as Android names it.
front_app() {
  adb shell dumpsys activity activities |
    sed -n 's/.*topResumedActivity=ActivityRecord{[^ ]* u0 \([^/ ]*\)\/.*/\1/p'
}
app_in_front() { [[ "$(front_app)" == "$APP_ID"* ]]; }
app_in_background() {
  local front
  front="$(front_app)"
  [[ -n "$front" && "$front" != "$APP_ID"* ]]
}

open_app() { # link, or nothing for the App's icon
  adb shell "am start -W -n $APP_ID/.MainActivity ${1:+-a android.intent.action.VIEW -d '$1'}"
  wait_for "the App in front" 30 app_in_front
}
leave_app() {
  adb shell input keyevent KEYCODE_HOME
  wait_for "another app in front" 20 app_in_background
  sleep 3
}
to_background() {
  leave_app
  local services
  services="$(adb shell dumpsys activity services "$APP_ID")"
  note_app background --argjson foregroundService \
    "$([[ "$services" == *isForeground=true* ]] && echo true || echo false)"
}
# Noted before it happens, so nothing the App does in front counts as background.
to_front() {
  note_app front
  open_app
}
# The same, so nothing the App sends counts as sent before it was opened.
reopen_app() {
  note_app opening
  open_app
  note_app reopened
}

permission_granted() { # package dump, permission
  [[ "$1" == *"android.permission.$2: granted=true"* ]] && echo true || echo false
}
note_permission() {
  local package
  package="$(adb shell dumpsys package "$APP_ID")"
  fact --argjson foreground "$(permission_granted "$package" ACCESS_FINE_LOCATION)" \
    --argjson background "$(permission_granted "$package" ACCESS_BACKGROUND_LOCATION)" \
    '{fact: "permission"} + $ARGS.named'
}

# Android's own view, which is the App's as well. That nothing gets out is judged
# from the requests.
default_network() {
  adb shell dumpsys connectivity | sed -n 's/^Active default network: //p'
}
is_offline() { [[ "$(default_network)" == none ]]; }
is_online() {
  [[ "$(default_network)" =~ ^[0-9]+$ ]] && answers_over_https "${API#https://}"
}
go_offline() {
  adb shell cmd connectivity airplane-mode enable
  wait_for "the end of the network" 30 is_offline
  fact '{fact: "network", state: "offline"}'
}
go_online() {
  # First, because the App may send as soon as there is a network.
  fact '{fact: "network", state: "online"}'
  adb shell cmd connectivity airplane-mode disable
  wait_for "the network" 60 is_online
}

# The next place on the route. LAT and LNG are where the phone is now. `adb emu
# geo fix` does not reach the App: it asks for a balanced accuracy, for which
# Google Play services never turn to the emulator's GPS.
move() {
  local point left=0
  if [[ -f "$WORK/stopped-at" ]]; then
    left=$((STANDSTILL + $(< "$WORK/stopped-at") - $(date +%s)))
  fi
  ((left <= 0)) || sleep "$left"
  point="$(control move)"
  LAT="$(jq -r .lat <<< "$point")"
  LNG="$(jq -r .lng <<< "$point")"
  step place "$(jq -r .index <<< "$point")"
  date +%s > "$WORK/stopped-at"
}
# A place nothing arrives from is judged at the end; the next ones still count.
move_and_deliver() {
  move
  if served position_from_here 60; then return 0; fi
  echo "::warning::$SCENARIO: nothing from this place in 60 seconds"
  # Tells a position the App did not send from one it never had.
  note_queue not_delivered || true
}

# The App's own database, read from a copy.
read_queue() {
  rm -rf "$WORK/queue"
  adb shell "rm -rf $PHONE_FILES/queue && mkdir $PHONE_FILES/queue &&
    cp /data/data/$APP_ID/files/SQLite/$QUEUE* $PHONE_FILES/queue/" &&
    adb pull "$PHONE_FILES/queue" "$WORK/queue" > "$WORK/pull.log" &&
    node --no-warnings "$SERVICE" queue "$WORK/queue/$QUEUE"
}
note_queue() { # label
  local rows
  rows="$(read_queue)"
  fact --arg label "$1" --argjson rows "$rows" '{fact: "queue"} + $ARGS.named'
}
is_queued_from_here() {
  read_queue | jq -e --argjson lat "$LAT" --argjson lng "$LNG" '
    ($lat | type == "number" and isfinite) and ($lng | type == "number" and isfinite) and
    any(.[];
      (.eventId | type == "string" and length > 0) and
      (.lat | type == "number" and isfinite) and
      (.lng | type == "number" and isfinite) and
      ((.lat - $lat | fabs) < 0.0006) and
      ((.lng - $lng | fabs) < 0.0006)
    )
  '
}
move_and_queue() {
  move
  wait_for "a position from this place on the phone" 60 is_queued_from_here
}

# `am kill` leaves an App alone that has a location service, so the process gets
# the signal Android itself uses when memory runs out.
end_as_system() {
  local process="$1"
  adb logcat -b events -c
  adb shell kill -9 "$process"
  wait_for "Android's report that the process ended" 20 is_reported_ended "$process"
  # Android may start the App's service again by itself.
  sleep 5
  note_app ended_by_system --arg processId "$process" --argjson reported true \
    --argjson restartedByAndroid "$([[ -n "$(process_id)" ]] && echo true || echo false)"
}
is_reported_ended() { # process id
  local events
  events="$(adb logcat -b events -d)"
  [[ "$events" =~ am_proc_died:\ \[0,$1,$APP_ID, ]]
}
is_force_stopped() {
  [[ -z "$(process_id)" && "$(adb shell dumpsys package "$APP_ID")" == *" stopped=true "* ]]
}

# ------------------------------------------------------------------- the scenarios
# What each has to show is in local-service.mjs.

scenario_background_permission_missing() {
  adb shell pm grant "$APP_ID" android.permission.ACCESS_COARSE_LOCATION
  adb shell pm grant "$APP_ID" android.permission.ACCESS_FINE_LOCATION
  note_permission
  move
  open_app
  step signed_out
  open_app "$(node "$SERVICE" activation-link)"
  served registered 90
  open_app drts-driver:///shift
  step gate
}
scenario_on_duty() {
  adb shell pm grant "$APP_ID" android.permission.ACCESS_BACKGROUND_LOCATION
  note_permission
  # The App looks at its permissions when the driver comes back to it.
  leave_app
  open_app drts-driver:///shift
  step clock_in
  move
  served position_on_duty 90
}
scenario_background_on_duty() {
  to_background
  move_and_deliver
  move_and_deliver
  move_and_deliver
  to_front
}
# Not judged: does an available driver who looks at the App stay visible?
scenario_observe_on_duty_after_returning() {
  sleep 10
  move_and_deliver
  move_and_deliver
}
scenario_background_on_trip() {
  # From here on the service has a trip; the App asks when it comes back.
  leave_app
  open_app
  move
  served position_on_trip 90
  to_background
  move_and_deliver
  move_and_deliver
  move_and_deliver
  move_and_deliver
  to_front
}
scenario_offline_in_background() {
  local attempt
  to_background
  go_offline
  move_and_queue
  move_and_queue
  move_and_queue
  note_queue offline
  go_online
  for ((attempt = 0; attempt < 12; attempt += 1)); do
    move
    if served queue_delivered 40; then return 0; fi
  done
  fail "the positions recorded offline did not all arrive"
}
scenario_response_lost() {
  open_app
  move
  served position_from_here 90
  control lose/positions
  move
  served lost_answer_repeated 180
}
scenario_system_ended_offline() {
  open_app
  go_offline
  move_and_queue
  move_and_queue
  note_queue before_end
  to_background
  end_as_system "$(process_id)"
  reopen_app
  step home
  note_queue after_reopen
  go_online
  served queue_delivered "$LONGEST_RETRY"
}
scenario_force_stopped() {
  open_app
  go_offline
  move_and_queue
  move_and_queue
  note_queue before_stop
  local process
  process="$(process_id)"
  note_app front
  adb shell am force-stop "$APP_ID"
  wait_for "Android's report that the App is stopped" 20 is_force_stopped
  note_app force_stopped --arg processId "$process" --argjson stopped true
  go_online
  move
  sleep 40
  move
  sleep 40
  reopen_app
  step home
  move
  served position_after_opening 120
  served queue_delivered "$LONGEST_RETRY"
}
scenario_sos_offline() {
  open_app drts-driver:///sos
  go_offline
  step sos_send
  to_background
  end_as_system "$(process_id)"
  reopen_app
  step home
  open_app drts-driver:///sos
  step sos_still_waiting
  control lose/sos
  go_online
  step sos_delivered
}
# Not a scenario: lets the last positions arrive, and shows what is left.
scenario_finish() {
  open_app
  note_queue leftover
  served queue_delivered "$LONGEST_RETRY" || echo "::warning::some positions are still on the phone"
  note_queue final
}

run_scenario() { # name
  SCENARIO="$1"
  local status logcat
  echo "::group::$SCENARIO"
  control "scenario/$SCENARIO"
  adb logcat -b all -c || true
  # Written along the way: Maestro empties Android's log each time it starts.
  adb logcat -b all > "$OUT/logcat-$SCENARIO.log" &
  logcat=$!
  # Not `if (...)`: that would let a scenario go on after a failed command.
  set +e
  (
    set -e
    "scenario_$SCENARIO"
  )
  status=$?
  set -e
  if [[ $status -ne 0 ]]; then
    adb exec-out screencap -p > "$OUT/screens/${SCENARIO}_failed.png" || true
    adb shell dumpsys activity services "$APP_ID" > "$OUT/services-$SCENARIO.txt" || true
    note_queue after_failure || true
  fi
  kill "$logcat" 2> /dev/null || true
  wait "$logcat" || true
  # A scenario that ends at once can stop `adb logcat` before it made its file.
  gzip -f "$OUT/logcat-$SCENARIO.log" ||
    echo "::warning::$SCENARIO: Android's log is missing"
  adb shell dumpsys location > "$OUT/location-$SCENARIO.txt" || true
  # The next one starts with a network whatever happened here.
  [[ "$(adb shell settings get global airplane_mode_on)" == 0 ]] || go_online || true
  printf '%s\t%s\n' "$SCENARIO" "$([[ $status -eq 0 ]] && echo passed || echo failed)" \
    >> "$OUT/steps.tsv"
  echo "::endgroup::"
  echo "$SCENARIO: emulator steps ended with $status"
}

describe_run() {
  jq -n \
    --arg commit "$(git -C "$REPO" rev-parse HEAD)" \
    --arg run "${GITHUB_RUN_ID:-local}" --arg attempt "${GITHUB_RUN_ATTEMPT:-1}" \
    --arg runner "${ImageOS:-local} ${ImageVersion:-}" \
    --arg emulator "$(sed -n 's/^Pkg.Revision=//p' "$SDK/emulator/source.properties")" \
    --arg device "$DEVICE_TYPE" --arg image "$IMAGE" \
    --arg revision "$(sed -n 's/^Pkg.Revision=//p' "$SDK/${IMAGE//;//}/source.properties")" \
    --arg release "$(property ro.build.version.release)" \
    --arg api "$(property ro.build.version.sdk)" \
    --arg fingerprint "$(property ro.build.fingerprint)" \
    --arg services "$(version_of com.google.android.gms)" \
    --arg maestro "$MAESTRO_VERSION" \
    --arg version "$(version_of "$APP_ID")" \
    --arg apk "$(sha256sum "$WORK/app.apk" | cut -d' ' -f1)" \
    --arg bundle "$(sha256sum "$WORK/index.android.bundle" | cut -d' ' -f1)" '
    {commit: $commit, runId: $run, runAttempt: $attempt, runner: $runner,
     emulator: {version: $emulator, device: $device, image: $image, imageRevision: $revision},
     android: {release: $release, api: $api, fingerprint: $fingerprint},
     googlePlayServices: $services,
     maestro: $maestro,
     positions: "given to Google Play services in their mock mode, by Maestro",
     app: {configuration: "Release", project: "apps/driver-app/android",
           architecture: "x86_64", version: $version,
           apkSha256: $apk, bundleSha256: $bundle},
     differencesFromStoreBuild: [
       "signed with a debug key",
       "x86_64 only",
       "an APK instead of an App Bundle",
       "talks to the simulated driver API",
       "no Firebase or Google Maps settings"
     ],
     certificates: "a CA of this run in the system store"}'
}

run_tests() {
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true MAESTRO_DRIVER_STARTUP_TIMEOUT=240000
  check_host_names
  install_maestro
  adb shell wm dismiss-keyguard
  # Without -g: every permission is still to be given.
  adb install "$WORK/app.apk"
  describe_run > "$WORK/build.json"
  jq -e '[.. | strings] | all(test("\\S"))' "$WORK/build.json" > /dev/null ||
    { cat "$WORK/build.json"; fail "the receipt would miss a version"; }
  rm -f "$OUT/steps.tsv"
  mkdir -p "$OUT/screens" "$OUT/maestro"

  # One failure must not hide the others: each one is run, and judged on its own.
  local name
  for name in $(node "$SERVICE" scenarios); do
    run_scenario "$name"
    [[ "$name" != background_on_duty ]] || run_scenario observe_on_duty_after_returning
  done
  run_scenario finish

  control log > "$OUT/log.json"
  node "$SERVICE" receipt "$WORK/build.json" "$OUT/steps.tsv" "$OUT/log.json" \
    "$OUT/receipt.json"
}

# The offline tests load this file to call single functions.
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
