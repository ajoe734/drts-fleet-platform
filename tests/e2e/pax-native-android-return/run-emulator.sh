#!/usr/bin/env bash
# Runs the passenger App's payment and sign-in returns in an Android emulator.
#
#   run-emulator.sh build-web   build the passenger web site (the return pages)
#   run-emulator.sh start       certificates, web site, local service, emulator,
#                               and the check that every name stays on this runner
#   run-emulator.sh build-app   build the release App; repeats that check first
#   run-emulator.sh test        run every scenario and write the receipt
#   run-emulator.sh stop        undo everything `start` and `test` set up
#
# The simulated services, the scenarios and the checks are shared with the iPhone
# and are in tests/e2e/pax-native-ios-return/local-service.mjs. Its names keep
# "ios". Three of the scenarios are Android's own.
#
# It redirects port 443 of this machine's loopback address and starts an
# emulator, so it only runs on a GitHub runner unless told otherwise.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${PAX_ANDROID_RETURN_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This changes this machine's network settings. Set PAX_ANDROID_RETURN_ALLOW_LOCAL=1 to run it on your own Linux machine." >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
IPHONE="$REPO/tests/e2e/pax-native-ios-return"
SERVICE="$IPHONE/local-service.mjs"
WORK="${PAX_ANDROID_WORK_DIR:-${RUNNER_TEMP:-/tmp}/pax-native-android-return}"
OUT="$WORK/evidence"          # uploaded; synthetic data only
SDK="${ANDROID_HOME:-}"
APP_ID=com.cctechsupport.drts.passenger
BROWSER_ID=com.android.chrome
DEVICE_TYPE=pixel_6
# Google APIs, not Google Play: only this kind allows root, which the system
# certificate store and the host names need.
IMAGE="system-images;android-33;google_apis;x86_64"
AVD=pax-native-android-return
# How the emulator reaches this machine's own loopback.
RUNNER_ADDRESS=10.0.2.2
PHONE_FILES=/data/local/tmp/pax
RETURN_PAGE="https://ride.pax-ios.test/account/payment-methods?ecpay_3ds=completed"

# The iPhone check uses the same release.
MAESTRO_VERSION=2.13.0
MAESTRO_SHA256=ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff

export PAX_IOS_WEB_PORT=3909
export PAX_IOS_UPSTREAM_PORT=3910
export PAX_IOS_CONTROL_PORT=3911
export PAX_IOS_TLS_PORT=3912
export PAX_IOS_TLS_CERT="$WORK/tls/app-server.pem"
export PAX_IOS_TLS_KEY="$WORK/tls/app-server.key"
export PAX_IOS_TLS_BROWSER_CERT="$WORK/tls/browser-server.pem"
export PAX_IOS_TLS_BROWSER_KEY="$WORK/tls/browser-server.key"
CONTROL="http://127.0.0.1:$PAX_IOS_CONTROL_PORT"

export ANDROID_AVD_HOME="$WORK/avd"
export ANDROID_SERIAL=emulator-5554
[[ -z "$SDK" ]] || export PATH="$PATH:$SDK/platform-tools"

mkdir -p "$WORK" "$OUT"

fail() {
  echo "::error::$1" >&2
  return 1
}
wait_for() { # description, attempts, command...
  local what="$1" attempts="$2" attempt
  shift 2
  for ((attempt = 0; attempt < attempts; attempt += 1)); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  fail "$what did not become ready"
}

build_web() {
  PAX_IOS_RETURN_ALLOW_LOCAL=1 "$IPHONE/run-simulator.sh" build-web
}

# Two CAs made for this run. A release App trusts only the system store. Chrome
# treats a CA in that store as a public one, which needs entries in public
# certificate logs, so the browser's names get a CA of their own, added the way
# a user adds one. Neither the App nor its network settings are changed.
make_certificates() {
  mkdir -p "$WORK/tls"
  chmod 700 "$WORK/tls"
  cd "$WORK/tls"
  local names="" name user
  for name in $(node "$SERVICE" hosts); do names="$names,DNS:$name"; done
  for user in app browser; do
    cat > "$user.cnf" <<CONFIG
[req]
distinguished_name = subject
prompt = no
[subject]
CN = pax-native-android-return $user check
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign
subjectKeyIdentifier = hash
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = ${names#,}
CONFIG
    openssl ecparam -name prime256v1 -genkey -noout -out "$user-ca.key"
    openssl req -new -x509 -config "$user.cnf" -extensions ca -sha256 -days 2 \
      -key "$user-ca.key" -out "$user-ca.pem"
    openssl ecparam -name prime256v1 -genkey -noout -out "$user-server.key"
    openssl req -new -config "$user.cnf" -subj "/CN=pax-native-android-return $user server" \
      -key "$user-server.key" -out "$user-server.csr"
    openssl x509 -req -in "$user-server.csr" -CA "$user-ca.pem" -CAkey "$user-ca.key" \
      -CAcreateserial -extfile "$user.cnf" -extensions server -sha256 -days 2 \
      -out "$user-server.pem"
    # Nothing else can be issued for the emulator once this is gone.
    rm -f "$user-ca.key" "$user-server.csr"
  done
  cat app-ca.pem browser-ca.pem > both-ca.pem
}

# What the emulator sends to port 443 of the runner arrives at 127.0.0.1:443.
# Another program of the runner may have that port, so the service listens on its
# own. Only connections from this machine to itself are redirected.
redirect_port_443() { # -I adds the rule, -D removes it
  sudo iptables -w -t nat "$1" OUTPUT -o lo -d 127.0.0.1 -p tcp --dport 443 \
    -j REDIRECT --to-ports "$PAX_IOS_TLS_PORT"
}

start_services() {
  if [[ ! -f "$WORK/port-443-redirected" ]]; then
    redirect_port_443 -I
    touch "$WORK/port-443-redirected"
  fi

  cd "$REPO/apps/passenger-app-web/.next/standalone"
  DRTS_API_URL="http://127.0.0.1:$PAX_IOS_UPSTREAM_PORT" NODE_ENV=production \
    HOSTNAME=127.0.0.1 PORT="$PAX_IOS_WEB_PORT" \
    nohup node apps/passenger-app-web/server.js > "$OUT/web.log" 2>&1 < /dev/null &
  echo $! > "$WORK/web.pid"
  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "local service" 30 curl --fail --silent "$CONTROL/health" ||
    { tail -n 30 "$OUT/service.log"; return 1; }
  wait_for "passenger web site" 60 curl --fail --silent \
    "http://127.0.0.1:$PAX_IOS_WEB_PORT/account/payment-methods" ||
    { tail -n 30 "$OUT/web.log"; return 1; }
}

is_booted() { [[ "$(adb shell getprop sys.boot_completed)" == 1 ]]; }
is_root() { [[ "$(adb shell id -u)" == 0 ]]; }
# `ping` names the address first; whether it gets a reply does not matter.
ping_in_emulator() { adb shell "ping -c 1 -w 1 $1 2>&1" || true; }
# Android may report its start before it is connected. `ping` then names no
# address, not even for a name in the hosts file.
is_connected() { [[ "$(ping_in_emulator "$RUNNER_ADDRESS")" == "PING "* ]]; }

start_emulator() {
  [[ -n "$SDK" ]] || fail "ANDROID_HOME is not set"
  [[ -e /dev/kvm ]] || fail "this machine has no /dev/kvm"
  [[ -w /dev/kvm ]] || sudo chmod a+rw /dev/kvm

  local tools="$SDK/cmdline-tools/latest/bin"
  (yes || true) | "$tools/sdkmanager" --licenses > "$WORK/sdkmanager.log" 2>&1
  "$tools/sdkmanager" emulator platform-tools "$IMAGE" >> "$WORK/sdkmanager.log" 2>&1 ||
    { tail -n 20 "$WORK/sdkmanager.log"; fail "the Android system image was not installed"; }

  mkdir -p "$ANDROID_AVD_HOME"
  echo no | "$tools/avdmanager" create avd --force --name "$AVD" \
    --package "$IMAGE" --device "$DEVICE_TYPE"
  local config="$ANDROID_AVD_HOME/$AVD.avd/config.ini"
  sed -i '/^disk.dataPartition.size/d' "$config"
  echo "disk.dataPartition.size=6G" >> "$config"

  nohup "$SDK/emulator/emulator" -avd "$AVD" -port 5554 -cores 4 -memory 4096 \
    -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics \
    -camera-back none -camera-front none -gpu swiftshader_indirect \
    > "$OUT/emulator.log" 2>&1 < /dev/null &
  echo $! > "$WORK/emulator.pid"
  wait_for "the emulator" 300 is_booted || { tail -n 30 "$OUT/emulator.log"; return 1; }
  adb root
  wait_for "root in the emulator" 60 is_root
  wait_for "the emulator's network" 60 is_connected
}

# Everything a person would tap away the first time is settled here, before any
# scenario: Chrome's welcome screens and its question about notifications.
prepare_phone() {
  adb shell svc power stayon true
  adb shell wm dismiss-keyguard
  # Other apps of the image may be slow while the App is being built.
  adb shell settings put global hide_error_dialogs 1
  adb shell settings put global verifier_verify_adb_installs 0
  adb shell "echo 'chrome --disable-fre --no-default-browser-check' > /data/local/tmp/chrome-command-line &&
    chmod 644 /data/local/tmp/chrome-command-line"
  # Chrome reads that file only when it starts, and Android may have started it.
  adb shell am force-stop "$BROWSER_ID"
  adb shell pm grant "$BROWSER_ID" android.permission.POST_NOTIFICATIONS ||
    echo "This Chrome does not ask for permission to notify."

  local opener
  opener="$(adb shell cmd package resolve-activity --brief \
    -a android.intent.action.VIEW -c android.intent.category.BROWSABLE \
    -d https://ride.pax-ios.test/ | tail -n 1)"
  [[ "$opener" == "$BROWSER_ID"/* ]] ||
    fail "web pages open in $opener instead of $BROWSER_ID"
}

# Both files are mounted over the image's own until the emulator stops, so there
# is nothing to undo. Android 13 reads its system CAs from this directory.
trust_and_map() {
  local app_ca browser_ca name
  app_ca="$(openssl x509 -subject_hash_old -noout -in "$WORK/tls/app-ca.pem").0"
  browser_ca="$(openssl x509 -subject_hash_old -noout -in "$WORK/tls/browser-ca.pem").0"
  printf '%s\n' "$app_ca" > "$WORK/app-ca-name"
  adb shell "rm -rf $PHONE_FILES && mkdir -p $PHONE_FILES/cacerts"
  {
    adb shell cat /system/etc/hosts
    for name in $(node "$SERVICE" hosts); do echo "$RUNNER_ADDRESS $name"; done
  } > "$WORK/hosts"
  adb push "$WORK/hosts" "$WORK/tls/app-ca.pem" "$WORK/tls/browser-ca.pem" \
    "$PHONE_FILES/"

  adb shell "set -e
    store=/system/etc/security/cacerts
    label=\$(stat -c %C \$store)
    cp \$store/* $PHONE_FILES/cacerts/
    cp $PHONE_FILES/app-ca.pem $PHONE_FILES/cacerts/$app_ca
    mount -t tmpfs tmpfs \$store
    cp $PHONE_FILES/cacerts/* \$store/
    chown -R root:root \$store
    chmod 755 \$store
    chmod 644 \$store/*
    chcon -R \$label \$store

    label=\$(stat -c %C /system/etc/hosts)
    chown root:root $PHONE_FILES/hosts
    chmod 644 $PHONE_FILES/hosts
    chcon \$label $PHONE_FILES/hosts
    mount -o bind $PHONE_FILES/hosts /system/etc/hosts

    added=/data/misc/user/0/cacerts-added
    mkdir -p \$added
    cp $PHONE_FILES/browser-ca.pem \$added/$browser_ca
    chown -R system:system \$added
    chmod 755 \$added
    chmod 644 \$added/$browser_ca
    restorecon -R \$added"
}

# The image has no curl and no openssl. Its `nc` looks the name up and connects
# in the emulator; the runner speaks HTTPS through that connection and accepts
# only a certificate of this run, which no other machine has.
answers_over_https() { # name
  timeout 30 node - "$1" "$WORK/tls/both-ca.pem" <<'NODE'
const { spawn } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { Duplex } = require("node:stream");
const tls = require("node:tls");

const [name, ca] = process.argv.slice(2);
const nc = spawn("adb", ["shell", "-T", `nc -w 10 ${name} 443`], {
  stdio: ["pipe", "pipe", "inherit"],
});
const finish = (problem) => {
  if (problem) console.error(`${name}: ${problem}`);
  nc.kill();
  process.exit(problem ? 1 : 0);
};
const socket = tls.connect({
  socket: Duplex.from({ readable: nc.stdout, writable: nc.stdin }),
  servername: name,
  ca: readFileSync(ca),
});
socket.on("error", (error) => finish(error.message));
socket.on("close", () => finish("closed without an answer"));
socket.on("secureConnect", () =>
  socket.write(`GET / HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`),
);
socket.once("data", (data) =>
  finish(String(data).startsWith("HTTP/1.1 ") ? "" : "did not answer in HTTP"),
);
NODE
}

# Stops everything when a name could still reach the real site. Asked inside the
# emulator, because that is where the App and Chrome look the names up.
check_host_names() {
  # Android starts every app from zygote, so what zygote sees is what counts. A
  # new app is a copy with the same name until it gets its own; only zygote
  # itself was started by init, which is process 1.
  local zygote
  zygote="$(adb shell "for process in \$(pidof zygote64); do
      if grep -q '^PPid:[[:space:]]*1\$' /proc/\$process/status; then echo \$process; fi
    done")"
  zygote="${zygote//$'\n'/ }"
  [[ "$zygote" =~ ^[0-9]+$ ]] ||
    fail "there is not exactly one zygote64 started by init, found: ${zygote:-none}" || return 1
  adb shell "set -e
    seen=/proc/$zygote/root/system/etc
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

# The formal return page in the real Chrome, before the long App build.
check_browser() {
  adb shell am start -W -a android.intent.action.VIEW -d "'$RETURN_PAGE'" "$BROWSER_ID"
  local served
  served="$(curl --fail --silent "$CONTROL/wait/return_page" | jq -r .served)"
  sleep 5
  adb exec-out screencap -p > "$OUT/chrome-first-page.png"
  # Shows whether Android had started Chrome before prepare_phone stopped it.
  activity_log > "$OUT/processes-start.log" || true
  adb shell am force-stop "$BROWSER_ID"
  [[ "$served" == true ]] || fail "Chrome did not open the return page"
}

start() {
  make_certificates
  start_services
  start_emulator
  prepare_phone
  trust_and_map
  check_host_names
  check_browser
}

build_app() {
  check_host_names
  cd "$REPO/apps/passenger-app"
  if [[ -n "$(git status --porcelain -- .)" ]]; then
    fail "apps/passenger-app has local changes"
  fi
  # The product's own release settings, pointed at the local service.
  export EAS_BUILD_PROFILE=configured-preview
  export EXPO_PUBLIC_PASSENGER_MODE=configured
  export EXPO_PUBLIC_PASSENGER_API_BASE_URL=https://api.pax-ios.test
  export EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI=drtspassenger://oauth/callback
  export EXPO_PUBLIC_PASSENGER_TERMS_URL=https://ride.pax-ios.test/terms
  export EXPO_PUBLIC_PASSENGER_PRIVACY_URL=https://ride.pax-ios.test/privacy
  export EXPO_PUBLIC_PASSENGER_TERMS_VERSION=sim-1
  export EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION=sim-1
  export EXPO_NO_TELEMETRY=1
  node scripts/check-build-connection.mjs

  pnpm exec expo prebuild --platform android --no-install
  cd android
  # The generated project signs a release with the template's public debug key.
  if ! ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
    -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=1g" \
    --no-daemon --console=plain > "$WORK/gradle.log" 2>&1; then
    grep -nE "FAILED|error:|What went wrong|OutOfMemory" "$WORK/gradle.log" | head -n 40 || true
    tail -n 80 "$WORK/gradle.log"
    return 1
  fi
  cp app/build/outputs/apk/release/app-release.apk "$WORK/app.apk"
  inspect_app
}

inspect_app() {
  local tools badging certificate
  tools="$SDK/build-tools/36.0.0" # the one the generated project builds with
  badging="$("$tools/aapt2" dump badging "$WORK/app.apk")"
  [[ "$badging" == *"package: name='$APP_ID'"* ]] || fail "this is not the passenger App"
  [[ "$badging" != *application-debuggable* ]] || fail "this is a debug build"
  certificate="$("$tools/apksigner" verify --print-certs "$WORK/app.apk")"
  [[ "$certificate" == *"CN=Android Debug"* ]] || fail "the App is not signed with the debug key"
  "$tools/aapt2" dump xmltree --file AndroidManifest.xml "$WORK/app.apk" > "$WORK/manifest.txt"
  unzip -p "$WORK/app.apk" assets/index.android.bundle > "$WORK/index.android.bundle"
  LC_ALL=C grep -aq 'https://api.pax-ios.test' "$WORK/index.android.bundle" ||
    fail "the App bundle does not use the local service"
}

install_maestro() {
  cd "$WORK"
  curl --fail --silent --show-error --location --retry 3 --max-time 300 \
    --output maestro.zip \
    "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip"
  printf '%s  maestro.zip\n' "$MAESTRO_SHA256" | sha256sum -c -
  rm -rf maestro
  unzip -q maestro.zip
  rm -f maestro.zip
}

# Android's own log of processes and screens. A link may carry a one-time code,
# so nothing after its question mark is kept.
activity_log() {
  adb logcat -b events -d |
    grep -E 'am_(proc_start|kill|proc_died)|wm_(new_intent|create_activity|restart_activity)' |
    sed 's/?[^], ]*//g'
}

# Reads that log: the App ran, was ended, and started again.
was_restarted() {
  awk -v app=",$APP_ID," '
    index($0, app) && /am_proc_start/ { if (ended) again = 1; ran = 1 }
    index($0, app) && /am_kill/ { if (ran) ended = 1 }
    END { exit !again }'
}

# Reads that log: after the last time the App was ended, Android opened its old
# screen again. A new screen would be the other kind of cold start.
kept_its_place() {
  awk -v app=",$APP_ID," -v screen=",$APP_ID/.MainActivity" '
    index($0, app) && /am_kill/ { ended = 1; kept = 0 }
    index($0, screen) && /wm_create_activity/ { ended = 0; kept = 0 }
    index($0, screen) && /wm_restart_activity/ { if (ended) kept = 1 }
    END { exit !kept }'
}

# Ends the App as Android does when memory is short: only while another app is in
# front, and only the process.
app_has_ended() {
  adb shell am kill "$APP_ID"
  ! adb shell pidof "$APP_ID"
}
app_is_running() { adb shell pidof "$APP_ID"; }
# The recent apps show the last one in the middle of the screen.
reopen_from_recents() {
  adb shell input keyevent KEYCODE_HOME
  wait_for "the end of the App" 30 app_has_ended || return 1
  adb shell input keyevent KEYCODE_APP_SWITCH
  sleep 3
  adb exec-out screencap -p > "$OUT/screens/recent_apps.png"
  curl --fail --silent --show-error --output /dev/null "$CONTROL/mark/reopened"
  local width height
  IFS='x ' read -r width height < <(adb shell wm size | sed -n 's/^Physical size: //p')
  adb shell input tap $((width / 2)) $((height / 2))
  wait_for "the App from the recent apps" 30 app_is_running
}

run_flow() { # scenario, or a part of one
  (cd "$OUT/screens" && "$WORK/maestro/bin/maestro" --device "$ANDROID_SERIAL" test \
    -e "SCENARIO=$1" -e "CONTROL=$CONTROL" \
    --debug-output "$OUT/maestro/$1" --flatten-debug-output \
    "$HERE/return-flow.yaml")
}

run_scenario() { # name
  local name="$1" result=failed
  echo "::group::$name"
  curl --fail --silent --show-error --output /dev/null "$CONTROL/scenario/$name"
  adb logcat -b all -c || true
  if run_flow "$name"; then result=passed; fi
  if [[ "$name" == reopened_from_recents && "$result" == passed ]]; then
    result=failed
    if reopen_from_recents && run_flow reopened_from_recents_home; then result=passed; fi
  fi
  case "$name" in
    cold_start_signed_in | reopened_from_recents | system_ended_*)
      # Without this, returning to an App that never ended would look the same.
      activity_log > "$OUT/processes-$name.log" || true
      if ! was_restarted < "$OUT/processes-$name.log"; then
        echo "::error::$name: Android's log does not show that the App ended and started again"
        result=failed
      fi
      ;;
  esac
  case "$name" in
    reopened_from_recents | system_ended_*)
      if ! kept_its_place < "$OUT/processes-$name.log"; then
        echo "::error::$name: Android's log does not show that it kept the App's place"
        result=failed
      fi
      ;;
  esac
  if [[ "$result" == failed ]]; then
    adb exec-out screencap -p > "$OUT/screens/${name}_failed.png" || true
    adb logcat -d | gzip > "$OUT/logcat-$name.log.gz" || true
  fi
  printf '%s\t%s\n' "$name" "$result" >> "$OUT/screen-results.tsv"
  echo "::endgroup::"
  echo "$name: screen $result"
}

property() { adb shell getprop "$1"; }
version_of() { # package
  adb shell dumpsys package "$1" |
    awk -F= '/^ *versionName=/ && !seen { print $2; seen = 1 }'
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
    --arg browser "$BROWSER_ID" --arg browserVersion "$(version_of "$BROWSER_ID")" \
    --arg webview "$(adb shell dumpsys webviewupdate |
      sed -n 's/.*Current WebView package (name, version): (\(.*\)).*/\1/p')" \
    --arg maestro "$MAESTRO_VERSION" \
    --arg apk "$(sha256sum "$WORK/app.apk" | cut -d' ' -f1)" \
    --arg bundle "$(sha256sum "$WORK/index.android.bundle" | cut -d' ' -f1)" \
    --argjson ownNetworkSettings "$(grep -q networkSecurityConfig "$WORK/manifest.txt" && echo true || echo false)" '
    {commit: $commit, runId: $run, runAttempt: $attempt, runner: $runner,
     emulator: {version: $emulator, device: $device, image: $image, imageRevision: $revision},
     android: {release: $release, api: $api, fingerprint: $fingerprint},
     browser: {package: $browser, version: $browserVersion},
     webView: $webview,
     maestro: $maestro,
     app: {configuration: "Release", mode: "configured", architecture: "x86_64",
           apkSha256: $apk, bundleSha256: $bundle,
           hasNetworkSecurityConfig: $ownNetworkSettings},
     differencesFromStoreBuild: [
       "signed with a debug key",
       "x86_64 only",
       "an APK instead of an App Bundle",
       "talks to the simulated passenger API",
       "no Firebase or Google Maps settings"
     ],
     certificates: {app: "a CA of this run in the system store",
                    browser: "a second CA of this run among the user CAs"}}'
}

run_tests() {
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true MAESTRO_DRIVER_STARTUP_TIMEOUT=240000
  check_host_names
  install_maestro
  adb shell wm dismiss-keyguard
  adb install "$WORK/app.apk"
  describe_run > "$WORK/build.json"
  jq -e '[.. | strings] | all(test("\\S"))' "$WORK/build.json" > /dev/null ||
    { cat "$WORK/build.json"; fail "the receipt would miss a version"; }
  rm -f "$OUT/screen-results.tsv"
  mkdir -p "$OUT/screens" "$OUT/maestro"

  # Not a scenario: no welcome screen or question is left in the browser.
  run_scenario prepare_browser
  grep -qx $'prepare_browser\tpassed' "$OUT/screen-results.tsv" ||
    fail "the browser is not ready, so no scenario was run"

  # One failure must not hide the others; see the iPhone script.
  local name
  for name in $(node "$SERVICE" scenarios android); do run_scenario "$name"; done
  run_scenario observe_cold_login_link

  curl --fail --silent --show-error --output "$OUT/requests.json" "$CONTROL/events"
  node "$SERVICE" receipt "$WORK/build.json" "$OUT/screen-results.tsv" \
    "$OUT/requests.json" "$OUT/receipt.json" android
}

stop_process() { # pid file
  if [[ -f "$1" ]]; then
    kill "$(cat "$1")" 2>/dev/null || true
    rm -f "$1"
  fi
}
stop() {
  if [[ -f "$WORK/emulator.pid" ]]; then
    adb emu kill || true
    stop_process "$WORK/emulator.pid"
  fi
  stop_process "$WORK/service.pid"
  stop_process "$WORK/web.pid"
  rm -rf "$WORK/tls"
  if [[ -f "$WORK/port-443-redirected" ]]; then
    redirect_port_443 -D
    rm -f "$WORK/port-443-redirected"
  fi
}

# The offline tests load this file to call single functions.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-}" in
    build-web) build_web ;;
    start) start ;;
    build-app) build_app ;;
    test) run_tests ;;
    stop) stop ;;
    *)
      echo "usage: run-emulator.sh build-web|start|build-app|test|stop" >&2
      exit 2
      ;;
  esac
fi
