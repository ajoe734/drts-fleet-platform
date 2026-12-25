#!/usr/bin/env bash
# Runs the passenger App's payment and sign-in returns in an iPhone simulator.
#
#   run-simulator.sh build-web   build the passenger web site (the return pages)
#   run-simulator.sh start       certificate, host names, web site, local service
#   run-simulator.sh build-app   build the App for the simulator, unsigned
#   run-simulator.sh test        run every scenario and write the receipt
#   run-simulator.sh stop        undo everything `start` and `test` set up
#
# It edits /etc/hosts, so it only runs on a GitHub runner unless told otherwise.
# Written for the bash 3.2 that macOS ships.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${PAX_IOS_RETURN_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This edits /etc/hosts. Set PAX_IOS_RETURN_ALLOW_LOCAL=1 to run it on your own Mac." >&2
  exit 2
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
WORK="${PAX_IOS_WORK_DIR:-${RUNNER_TEMP:-/tmp}/pax-native-ios-return}"
OUT="$WORK/evidence"          # uploaded; synthetic data only
SERVICE="$HERE/local-service.mjs"
BUNDLE_ID=com.cctechsupport.drts.passenger
DEVICE_TYPE="iPhone 16 Pro Max"
IOS_VERSION=18.5
HOSTS_BEGIN="# pax-native-ios-return begin"
HOSTS_END="# pax-native-ios-return end"

MAESTRO_VERSION=2.13.0
MAESTRO_SHA256=ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff

export PAX_IOS_WEB_PORT=3909
export PAX_IOS_UPSTREAM_PORT=3910
export PAX_IOS_CONTROL_PORT=3911
export PAX_IOS_TLS_CERT="$WORK/tls/server.pem"
export PAX_IOS_TLS_KEY="$WORK/tls/server.key"
CONTROL="http://127.0.0.1:$PAX_IOS_CONTROL_PORT"

mkdir -p "$WORK" "$OUT"

wait_for() { # description, attempts, command...
  local what="$1" attempts="$2" attempt
  shift 2
  for ((attempt = 0; attempt < attempts; attempt += 1)); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "::error::$what did not become ready" >&2
  return 1
}

build_web() {
  cd "$REPO"
  export NEXT_TELEMETRY_DISABLED=1
  DRTS_CANDIDATE_SHA="$(git rev-parse HEAD)"
  export DRTS_CANDIDATE_SHA
  pnpm --filter "@drts/passenger-app-web^..." build
  pnpm --filter @drts/passenger-app-web build
  # Same layout as apps/passenger-app-web/Dockerfile.
  cp -R apps/passenger-app-web/.next/static \
    apps/passenger-app-web/.next/standalone/apps/passenger-app-web/.next/static
}

# A CA made for this run. Only the simulator created in `test` will trust it.
make_certificate() {
  mkdir -p "$WORK/tls"
  chmod 700 "$WORK/tls"
  cd "$WORK/tls"
  local names="" name
  for name in $(node "$SERVICE" hosts); do names="$names,DNS:$name"; done
  cat > openssl.cnf <<CONFIG
[req]
distinguished_name = subject
prompt = no
[subject]
CN = pax-native-ios-return simulator check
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
  openssl ecparam -name prime256v1 -genkey -noout -out ca.key
  openssl req -new -x509 -config openssl.cnf -extensions ca -sha256 -days 2 \
    -key ca.key -out ca.pem
  openssl ecparam -name prime256v1 -genkey -noout -out server.key
  openssl req -new -config openssl.cnf -subj "/CN=api.pax-ios.test" \
    -key server.key -out server.csr
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
    -extfile openssl.cnf -extensions server -sha256 -days 2 -out server.pem
  # Nothing else can be issued for the simulator once this is gone.
  rm -f ca.key server.csr
}

flush_host_names() {
  sudo dscacheutil -flushcache
  sudo killall -HUP mDNSResponder || true
}
remove_host_names() {
  sudo sed -i.pax-ios-backup "/^$HOSTS_BEGIN\$/,/^$HOSTS_END\$/d" /etc/hosts
}
add_host_names() {
  remove_host_names
  {
    echo "$HOSTS_BEGIN"
    local name
    for name in $(node "$SERVICE" hosts); do
      echo "127.0.0.1 $name"
      echo "::1 $name"
    done
    echo "$HOSTS_END"
  } | sudo tee -a /etc/hosts >/dev/null
  flush_host_names
}

start() {
  make_certificate
  add_host_names

  cd "$REPO/apps/passenger-app-web/.next/standalone"
  DRTS_API_URL="http://127.0.0.1:$PAX_IOS_UPSTREAM_PORT" NODE_ENV=production \
    HOSTNAME=127.0.0.1 PORT="$PAX_IOS_WEB_PORT" \
    nohup node apps/passenger-app-web/server.js > "$OUT/web.log" 2>&1 < /dev/null &
  echo $! > "$WORK/web.pid"
  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "local service" 30 curl --fail --silent "$CONTROL/health"
  wait_for "passenger web site" 60 curl --fail --silent \
    "http://127.0.0.1:$PAX_IOS_WEB_PORT/account/payment-methods"

  wait_for "host names" 30 curl --fail --silent --cacert "$WORK/tls/ca.pem" \
    "https://api.pax-ios.test/api/passenger-app/auth/providers"
  # Fail before the long App build when a name could still reach the real site.
  local name address
  for name in $(node "$SERVICE" hosts); do
    address="$(curl --silent --output /dev/null --cacert "$WORK/tls/ca.pem" \
      --max-time 10 --write-out '%{remote_ip}' "https://$name/")" || {
      echo "::error::$name does not answer over HTTPS on this machine" >&2
      return 1
    }
    case "$address" in
      127.0.0.1 | ::1) ;;
      *)
        echo "::error::$name resolves to $address instead of this machine" >&2
        return 1
        ;;
    esac
  done
  local page
  for page in "account/payment-methods?ecpay_3ds=completed" auth/callback/google; do
    curl --fail --silent --cacert "$WORK/tls/ca.pem" --output /dev/null \
      "https://ride.pax-ios.test/$page"
  done
  echo "Every host name answers from this machine."
}

build_app() {
  cd "$REPO/apps/passenger-app"
  if [[ -n "$(git status --porcelain -- .)" ]]; then
    echo "::error::apps/passenger-app has local changes" >&2
    return 1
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
  export EXPO_NO_TELEMETRY=1 RCT_NO_LAUNCH_PACKAGER=1
  node scripts/check-build-connection.mjs

  pnpm exec expo prebuild --platform ios --no-install
  cd ios
  printf 'export NODE_BINARY=%q\n' "$(command -v node)" > .xcode.env.local
  pod install

  local workspace project scheme app binary
  workspace="$(find . -maxdepth 1 -name '*.xcworkspace' -print -quit)"
  project="$(find . -maxdepth 1 -name '*.xcodeproj' -print -quit)"
  scheme="$(xcodebuild -list -json -project "$project" | jq -er '.project.schemes[0]')"
  # "-" is the simulator's ad-hoc identity: no Apple certificate or account.
  # With signing off altogether the App gets no Keychain and cannot sign in.
  if ! xcodebuild -workspace "$workspace" -scheme "$scheme" \
    -configuration Release -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "$WORK/derived-data" \
    ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
    CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= \
    build > "$WORK/xcodebuild.log" 2>&1; then
    grep -E "error:|BUILD FAILED" "$WORK/xcodebuild.log" | sort -u | head -40 || true
    tail -n 60 "$WORK/xcodebuild.log"
    return 1
  fi
  app="$(find "$WORK/derived-data/Build/Products/Release-iphonesimulator" \
    -maxdepth 1 -name '*.app' -print -quit)"
  binary="$app/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Info.plist")"
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")" == "$BUNDLE_ID" ]]

  codesign -dv "$app" 2> "$WORK/codesign.txt"
  grep -q '^Signature=adhoc' "$WORK/codesign.txt"
  grep -q '^TeamIdentifier=not set' "$WORK/codesign.txt"
  if ! otool -l "$binary" | grep -q '__entitlements'; then
    echo "::error::the App has no simulator entitlements, so its Keychain would fail" >&2
    return 1
  fi
  if ! LC_ALL=C grep -aq 'https://api.pax-ios.test' "$app/main.jsbundle"; then
    echo "::error::the App bundle does not use the local service" >&2
    return 1
  fi
  printf '%s\n' "$app" > "$WORK/app-path"
}

install_maestro() {
  cd "$WORK"
  curl --fail --silent --show-error --location --retry 3 --max-time 300 \
    --output maestro.zip \
    "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip"
  printf '%s  maestro.zip\n' "$MAESTRO_SHA256" | shasum -a 256 -c -
  rm -rf maestro
  unzip -q maestro.zip
  rm -f maestro.zip
}

create_simulator() {
  local runtime sim
  runtime="$(xcrun simctl list runtimes -j | jq -er --arg version "$IOS_VERSION" '
    [.runtimes[] | select(.isAvailable and .platform == "iOS"
      and .version == $version)] | first | .identifier')"
  sim="$(xcrun simctl create pax-native-ios-return "$DEVICE_TYPE" "$runtime")"
  printf '%s\n' "$sim" > "$WORK/simulator"
  xcrun simctl boot "$sim"
  xcrun simctl bootstatus "$sim" -b >/dev/null
  xcrun simctl keychain "$sim" add-root-cert "$WORK/tls/ca.pem"
  xcrun simctl install "$sim" "$(cat "$WORK/app-path")"
}

run_scenario() { # name
  local name="$1" sim result=failed
  sim="$(cat "$WORK/simulator")"
  echo "::group::$name"
  curl --fail --silent --show-error --output /dev/null "$CONTROL/scenario/$name"
  if (cd "$OUT/screens" && "$WORK/maestro/bin/maestro" --device "$sim" test \
    -e "SCENARIO=$name" -e "CONTROL=$CONTROL" \
    --debug-output "$OUT/maestro/$name" --flatten-debug-output \
    "$HERE/return-flow.yaml"); then
    result=passed
    # The simulator's own log, up to 70 MB per scenario. Only a failure needs it.
    find "$OUT/maestro/$name" -name device-simulator.log -delete || true
  else
    xcrun simctl io "$sim" screenshot "$OUT/screens/${name}_failed.png" || true
    find "$OUT/maestro/$name" -name device-simulator.log -exec gzip {} + || true
  fi
  printf '%s\t%s\n' "$name" "$result" >> "$OUT/screen-results.tsv"
  echo "::endgroup::"
  echo "$name: screen $result"
}

run_tests() {
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DRIVER_STARTUP_TIMEOUT=240000
  install_maestro
  create_simulator
  rm -f "$OUT/screen-results.tsv"
  mkdir -p "$OUT/screens" "$OUT/maestro"

  # One failure must not hide the others: each scenario starts the App itself,
  # and each 3DS scenario makes its own binding. They share the LINE sign-in;
  # the Google scenarios come after them and each signs out first.
  local name
  for name in $(node "$SERVICE" scenarios); do run_scenario "$name"; done
  run_scenario observe_cold_login_link

  curl --fail --silent --show-error --output "$OUT/requests.json" "$CONTROL/events"
  jq -n \
    --arg commit "$(git -C "$REPO" rev-parse HEAD)" \
    --arg run "${GITHUB_RUN_ID:-local}" --arg attempt "${GITHUB_RUN_ATTEMPT:-1}" \
    --arg runner "${ImageOS:-local} ${ImageVersion:-}" \
    --arg xcode "$(xcodebuild -version | paste -sd ' ' -)" \
    --arg device "$DEVICE_TYPE" --arg ios "$IOS_VERSION" \
    --arg maestro "$MAESTRO_VERSION" \
    --arg bundle "$(shasum -a 256 "$(cat "$WORK/app-path")/main.jsbundle" | cut -d' ' -f1)" '
    {commit: $commit, runId: $run, runAttempt: $attempt, runner: $runner,
     xcode: $xcode, simulator: {device: $device, ios: $ios},
     maestro: $maestro,
     app: {configuration: "Release", mode: "configured", bundleSha256: $bundle}}
  ' > "$WORK/build.json"
  node "$SERVICE" receipt "$WORK/build.json" "$OUT/screen-results.tsv" \
    "$OUT/requests.json" "$OUT/receipt.json"
}

stop_process() { # pid file
  if [[ -f "$1" ]]; then
    kill "$(cat "$1")" 2>/dev/null || true
    rm -f "$1"
  fi
}
stop() {
  if [[ -f "$WORK/simulator" ]]; then
    local sim executable
    sim="$(cat "$WORK/simulator")"
    executable="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' \
      "$(cat "$WORK/app-path")/Info.plist")"
    xcrun simctl spawn "$sim" log show --last 40m --style compact --predicate \
      "process == \"$executable\" AND (messageType == error OR messageType == fault)" 2>/dev/null |
      tail -n 400 > "$OUT/app-errors.log" || true
    xcrun simctl shutdown "$sim" || true
    xcrun simctl delete "$sim" || true
    rm -f "$WORK/simulator"
  fi
  stop_process "$WORK/service.pid"
  stop_process "$WORK/web.pid"
  rm -rf "$WORK/tls"
  remove_host_names
  flush_host_names
}

case "${1:-}" in
  build-web) build_web ;;
  start) start ;;
  build-app) build_app ;;
  test) run_tests ;;
  stop) stop ;;
  *)
    echo "usage: run-simulator.sh build-web|start|build-app|test|stop" >&2
    exit 2
    ;;
esac
