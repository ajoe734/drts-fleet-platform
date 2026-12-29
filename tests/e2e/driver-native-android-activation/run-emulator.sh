#!/usr/bin/env bash
# Runs the driver App's one-tap activation in an Android emulator, against the
# real apps/api and a real PostgreSQL on this machine.
#
#   run-emulator.sh build-api   build the API and apply every migration
#   run-emulator.sh start       certificates, API, local service, emulator, and
#                               the check that every API address stays here
#   run-emulator.sh build-app   build the release App; repeats that check first
#   run-emulator.sh test        run every scenario and write the receipt
#   run-emulator.sh stop        copy what may be public, then undo everything
#
# The emulator and its certificates are the passenger App's, loaded from
# tests/e2e/pax-native-android-return/run-emulator.sh.
#
# It redirects port 443 of this machine's loopback address, starts an emulator
# and writes into the database, so it only runs on a GitHub runner unless told
# otherwise.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${DRIVER_ACTIVATION_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This changes this machine's network settings. Set DRIVER_ACTIVATION_ALLOW_LOCAL=1 to run it on your own Linux machine." >&2
  exit 2
fi

CHECK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PAX_ANDROID_RETURN_ALLOW_LOCAL=1
export PAX_ANDROID_WORK_DIR="${DRIVER_ACTIVATION_WORK_DIR:-${RUNNER_TEMP:-/tmp}/driver-native-android-activation}"
# Gives REPO, WORK, SDK, CONTROL and the other names and functions that are not
# defined here.
# shellcheck source-path=SCRIPTDIR source=../pax-native-android-return/run-emulator.sh
source "$CHECK/../pax-native-android-return/run-emulator.sh"

SERVICE="$CHECK/local-service.mjs"
APP_ID=com.cctechsupport.drts.driver
AVD=driver-native-android-activation
PHONE_FILES=/data/local/tmp/driver
OUT="$WORK/private"       # never uploaded: may hold links, codes and contacts
EVIDENCE="$WORK/evidence" # uploaded: written by `publish` only
SECRETS="$WORK/secrets"   # what `publish` removes

export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@127.0.0.1:5432/drts_fleet_platform}"
export API_PORT="${API_PORT:-3001}"
export MAILPIT_SMTP_PORT=3913
export MITAKE_API_URL=https://127.0.0.1:3914/api/mtk/SmSend
export DRIVER_ACTIVATION_CONTROL_PORT="$PAX_IOS_CONTROL_PORT"
export DRIVER_ACTIVATION_TLS_PORT="$PAX_IOS_TLS_PORT"
export DRIVER_ACTIVATION_TLS="$WORK/tls"
export DRIVER_ACTIVATION_OUT="$OUT"
export DRIVER_ACTIVATION_SECRETS="$SECRETS"
export DRIVER_ACTIVATION_APK="$WORK/app.apk"

mkdir -p "$OUT"
chmod 700 "$OUT"

# ---------------------------------------------------------------- start and build

unchanged() { # paths
  [[ -z "$(git -C "$REPO" status --porcelain --untracked-files=no -- "$@")" ]] ||
    fail "$* has local changes"
}

build_api() {
  unchanged apps packages infra operations
  pnpm --dir "$REPO" --filter @drts/api build
  pnpm --dir "$REPO" db:migrate > "$OUT/migrations.log" 2>&1 ||
    { tail -n 30 "$OUT/migrations.log"; fail "a migration failed"; }
  tail -n 1 "$OUT/migrations.log"
}

random() { openssl rand -hex 32; }
# Every setting is made for this run. The mail and SMS addresses are this
# machine's, so the API's own senders deliver to local-service.mjs.
api_settings() {
  export DRTS_ENV=test AUTH_MODE=test API_HOST=127.0.0.1
  export JWT_ISSUER=drts-local JWT_AUDIENCE=drts-api
  export DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED=true
  export REPORTING_SNAPSHOT_SCHEDULER_ENABLED=false
  export MITAKE_USERNAME=local MITAKE_PASSWORD
  export JWT_SECRET DRIVER_ONBOARDING_DELIVERY_KEY DRIVER_ONBOARDING_CODE_PEPPER
  MITAKE_PASSWORD="$(random)"
  JWT_SECRET="$(random)"
  DRIVER_ONBOARDING_DELIVERY_KEY="$(random)"
  DRIVER_ONBOARDING_CODE_PEPPER="$(random)"
  (
    umask 077
    printf '%s\n' "$MITAKE_PASSWORD" "$JWT_SECRET" \
      "$DRIVER_ONBOARDING_DELIVERY_KEY" "$DRIVER_ONBOARDING_CODE_PEPPER" > "$SECRETS"
  )
}

make_sms_certificate() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -days 2 -subj "/CN=driver-native-android-activation SMS" \
    -addext "subjectAltName=IP:127.0.0.1" \
    -keyout "$WORK/tls/sms-server.key" -out "$WORK/tls/sms-server.pem" 2> /dev/null
  export NODE_EXTRA_CA_CERTS="$WORK/tls/sms-server.pem"
}

start_backend() {
  api_settings
  make_sms_certificate
  cd "$REPO/apps/api"
  nohup node dist/main.js > "$OUT/api.log" 2>&1 < /dev/null &
  echo $! > "$WORK/api.pid"
  wait_for "the API" 120 curl --fail --silent "http://127.0.0.1:$API_PORT/api/health" ||
    { tail -n 30 "$OUT/api.log"; return 1; }
  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "the local service" 120 curl --fail --silent "$CONTROL/health" ||
    { tail -n 30 "$OUT/service.log"; return 1; }
}

# In place of the passenger's function of this name, which takes the answer of
# `pidof zygote64` for one number. Android starts an app by copying zygote, and
# until the copy gets its own name there are two. What counts is what zygote sees,
# the one that init started. The checks themselves are the passenger's.
check_host_names() {
  adb shell "set -e
    zygote=
    for process in \$(pidof zygote64); do
      if grep -q '^PPid:[[:space:]]*1\$' /proc/\$process/status; then zygote=\$process; fi
    done
    if [ -z \"\$zygote\" ]; then echo 'zygote64 is not running'; exit 1; fi
    seen=/proc/\$zygote/root/system/etc
    cmp \$seen/hosts $PHONE_FILES/hosts
    cmp \$seen/security/cacerts/$(cat "$WORK/app-ca-name") $PHONE_FILES/app-ca.pem" ||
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
  start_backend
  touch "$WORK/port-443-redirected"
  redirect_port_443 -I
  start_emulator
  prepare_phone
  trust_and_map
  check_host_names
}

build_app() {
  # Nothing is built while the API's address could still lead outside.
  check_host_names
  unchanged apps/driver-app
  # As in the product: no other API address, and neither a Google Maps key nor a
  # push project, which are not under test.
  unset EXPO_PUBLIC_API_URL GOOGLE_MAPS_ANDROID_KEY DRIVER_GOOGLE_SERVICES_ANDROID_FILE DRTS_REQUIRE_LIVE_MAP
  export EXPO_NO_TELEMETRY=1
  pnpm --dir "$REPO" --filter @drts/contracts build

  # The Android project in this repository, as it is: no `expo prebuild`.
  cd "$REPO/apps/driver-app/android"
  if ! ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
    -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=1g" \
    --no-daemon --console=plain > "$WORK/gradle.log" 2>&1; then
    grep -nE "FAILED|error:|What went wrong|OutOfMemory" "$WORK/gradle.log" | head -n 40 || true
    tail -n 80 "$WORK/gradle.log"
    return 1
  fi
  unchanged apps/driver-app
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
  "$tools/aapt2" dump xmltree --file AndroidManifest.xml "$WORK/app.apk" > "$WORK/manifest.txt"
  unzip -p "$WORK/app.apk" assets/index.android.bundle > "$WORK/index.android.bundle"
  [[ "$(unzip -p "$WORK/app.apk" assets/app.config | jq -r .extra.apiBaseUrl)" == https://api.smarttransport.tw ]] ||
    fail "the App does not use the product's API address"
}

# ------------------------------------------------------- what the scenarios are of

control() { # what local-service.mjs is asked for; it never answers with a secret
  local answer
  if answer="$(curl --fail-with-body --silent --show-error --max-time 900 "$CONTROL/$1")"; then
    printf '%s\n' "$answer"
  else
    echo "$1: $answer" >&2
    return 1
  fi
}
tell() { control "$1" > /dev/null; }
picture() { # a missing one is reported, but the screen itself is judged by Maestro
  local answer
  answer="$(control "picture/$1")" && [[ "$(jq -r .taken <<< "$answer")" == true ]] ||
    echo "No picture of $1: ${answer:-the screen could not be read}"
}
see() { # step of activation-flow.yaml, whose driver
  local step="$1" role="${2:-first}"
  "$WORK/maestro/bin/maestro" --device "$ANDROID_SERIAL" test \
    -e "STEP=$step" -e "ROLE=$role" -e "CONTROL=$CONTROL" \
    --debug-output "$OUT/maestro/${SCENARIO}_${step}_$SECONDS" --flatten-debug-output \
    "$CHECK/activation-flow.yaml"
  picture "${step}_$role"
}

# ------------------------------------------------------------------- the scenarios
# What each has to show is in local-service.mjs. `open` is an ordinary VIEW intent
# that names no app.

activate() { # whose link, in an App that was never started
  tell app/cleared
  tell "open/$1"
}
scenario_cold_start() {
  activate first
  see workspace
  tell snapshot/end
}
scenario_background() {
  tell app/cleared
  tell start
  see signed_out
  tell background
  tell open/first
  see workspace
  tell snapshot/end
}
scenario_replayed_link() {
  activate first
  see workspace
  tell snapshot/bound
  activate first
  see refused
  tell snapshot/end
}
scenario_signed_in() {
  activate first
  see workspace
  tell snapshot/signed_in
  tell background
  tell open/second
  see already_signed_in
  see workspace
  tell snapshot/kept
  tell app/installed
  tell open/second
  see workspace second
  tell snapshot/end
}
scenario_manual_code() {
  tell app/cleared
  tell start
  see signed_out
  see manual_code
  see workspace
  tell snapshot/bound
  activate first
  see refused
  tell snapshot/end
}
scenario_wrong_codes() {
  tell app/cleared
  tell start
  see signed_out
  see wrong_codes
  tell snapshot/code_closed
  tell background
  tell open/first
  see workspace
  tell snapshot/end
}
scenario_browser() {
  tell app/removed
  for _ in 1 2 3; do
    tell close-browser # or Chrome would show the page it still has
    tell open/first
    see browser_page
  done
  tell snapshot/opened_in_browser
  # The address bar shows a link's secret, so the picture is of the bare page.
  tell close-browser
  tell open-page
  sleep 5
  picture page_without_secret
  tell close-browser
  tell app/installed
  tell open/first
  see workspace
  tell snapshot/end
}
scenario_expired() {
  tell expire/first
  tell snapshot/expired
  activate first
  see refused
  tell snapshot/end
}
scenario_suspended() {
  tell suspend/first
  activate first
  see suspended
  tell snapshot/end
}

# In a process of its own: `set -e` does nothing in a function whose result is
# asked for, so a failed step would be passed over.
scenario() { # name
  SCENARIO="$1"
  tell "scenario/$SCENARIO"
  tell app/installed # whatever the scenario before this one left behind
  "scenario_$SCENARIO"
}
run_scenario() { # name
  local name="$1" result=failed
  echo "::group::$name"
  adb logcat -b all -c || true
  if "$CHECK/run-emulator.sh" scenario "$name"; then result=passed; fi
  if [[ "$result" == failed ]]; then
    picture failed
    # The texts on that screen; `publish` removes the secrets among them.
    adb shell "uiautomator dump $PHONE_FILES/screen.xml > /dev/null; cat $PHONE_FILES/screen.xml" \
      > "$OUT/screen-$name.log" || true
    adb logcat -d -t 5000 > "$OUT/logcat-$name.log" || true
  fi
  # The passenger's version keeps what follows a "#", which is a link's secret.
  activity_log | sed 's/#[^], ]*//g' > "$OUT/processes-$name.log" || true
  printf '%s\t%s\n' "$name" "$result" >> "$OUT/screen-results.tsv"
  echo "::endgroup::"
  echo "$name: screen $result"
}

describe_activation_run() {
  describe_run | jq \
    --arg files "$(find "$REPO/infra/migrations" -maxdepth 1 -name 'V*.sql' | wc -l)" \
    --arg latest "$(psql "$DATABASE_URL" -Atc 'SELECT max(version) FROM admin.schema_migrations')" \
    --arg postgres "$(psql "$DATABASE_URL" -Atc 'SHOW server_version')" '
    del(.app.mode) |
    .app.androidProject = "apps/driver-app/android" |
    .postgres = {version: $postgres, migrationFiles: $files, latestMigration: $latest} |
    .differencesFromStoreBuild = [
      "signed with a debug key",
      "x86_64 only",
      "an APK instead of an App Bundle",
      "no Firebase or Google Maps settings"
    ]'
}

run_tests() {
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true MAESTRO_DRIVER_STARTUP_TIMEOUT=240000
  check_host_names
  (install_maestro)
  adb shell wm dismiss-keyguard
  tell app/installed
  describe_activation_run > "$OUT/build.json"
  jq -e '[.. | strings] | all(test("\\S"))' "$OUT/build.json" > /dev/null ||
    { cat "$OUT/build.json"; fail "the receipt would miss a version"; }
  # The real approval and delivery; local-service.mjs reads the SMS and emails.
  control prepare > "$OUT/prepared.json"
  jq -c . "$OUT/prepared.json"

  # One failure must not hide the others; the receipt judges them all.
  rm -f "$OUT/screen-results.tsv"
  local name
  for name in $(node "$SERVICE" scenarios); do run_scenario "$name"; done
  control events > "$OUT/events.json"
  node "$SERVICE" receipt "$OUT"
}

# Only `publish` writes into the uploaded directory, and it fails when a record
# still holds a secret.
stop_all() {
  local status=0
  if [[ -f "$SECRETS" ]]; then
    node "$SERVICE" publish "$OUT" "$EVIDENCE" "$SECRETS" || status=1
    if [[ -f "$EVIDENCE/receipt.json" ]]; then sha256sum "$EVIDENCE/receipt.json"; fi
  fi
  stop
  stop_process "$WORK/api.pid"
  rm -rf "$OUT" "$SECRETS"
  return "$status"
}

# The offline tests load this file to call single functions.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-}" in
    build-api) build_api ;;
    start) start ;;
    build-app) build_app ;;
    test) run_tests ;;
    scenario) scenario "$2" ;;
    stop) stop_all ;;
    *)
      echo "usage: run-emulator.sh build-api|start|build-app|test|stop" >&2
      exit 2
      ;;
  esac
fi
