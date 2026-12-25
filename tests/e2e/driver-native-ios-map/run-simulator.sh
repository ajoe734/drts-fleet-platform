#!/usr/bin/env bash
# Runs the driver App's trip map, pickup/dropoff markers, and coordinate
# navigation checks in an iPhone simulator.
#
#   run-simulator.sh start       ephemeral CA, API host mapping, local service
#   run-simulator.sh build-app   Release simulator build of tracked apps/driver-app/ios
#   run-simulator.sh test        install Maestro, map www.google.com, run scenarios, write receipt
#   run-simulator.sh stop        undo everything `start` and `test` set up
#
# Edits /etc/hosts, so it only runs on a GitHub runner unless told otherwise.
# Written for the bash 3.2 that macOS ships. Never runs `expo prebuild`.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true && "${DRIVER_IOS_MAP_ALLOW_LOCAL:-}" != 1 ]]; then
  echo "This edits /etc/hosts. Set DRIVER_IOS_MAP_ALLOW_LOCAL=1 to run it on your own Mac." >&2
  exit 2
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
VARIANT="${DRIVER_IOS_MAP_VARIANT:-apple_map}"
WORK="${DRIVER_IOS_WORK_DIR:-${RUNNER_TEMP:-/tmp}/driver-native-ios-map-${VARIANT}}"
OUT="$WORK/evidence"          # uploaded; synthetic data only
SERVICE="$HERE/local-service.mjs"
BUNDLE_ID=com.cctechsupport.drts.driver
DEVICE_TYPE="iPhone 16 Pro Max"
IOS_VERSION=18.5
HOSTS_BEGIN="# driver-native-ios-map begin"
HOSTS_END="# driver-native-ios-map end"
DEFAULT_TEST_GOOGLE_KEY="SIMULATED-NON-REAL-IOS-MAPS-KEY-DO-NOT-USE"

MAESTRO_VERSION=2.13.0
MAESTRO_SHA256=ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff

export DRIVER_IOS_CONTROL_PORT=3921
export DRIVER_IOS_TLS_CERT="$WORK/tls/server.pem"
export DRIVER_IOS_TLS_KEY="$WORK/tls/server.key"
CONTROL="http://127.0.0.1:$DRIVER_IOS_CONTROL_PORT"

mkdir -p "$WORK" "$OUT"

validate_variant() {
  case "$VARIANT" in
    apple_map | google_map_test_key) ;;
    *)
      echo "::error::Unsupported DRIVER_IOS_MAP_VARIANT: $VARIANT" >&2
      exit 2
      ;;
  esac
}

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

# A CA made for this run. Only the simulator created in `test` will trust it.
make_certificate() {
  mkdir -p "$WORK/tls"
  chmod 700 "$WORK/tls"
  cd "$WORK/tls"
  local names="" name
  for name in $(node "$SERVICE" hosts-cert); do names="$names,DNS:$name"; done
  cat > openssl.cnf <<CONFIG
[req]
distinguished_name = subject
prompt = no
[subject]
CN = driver-native-ios-map simulator check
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
  openssl req -new -config openssl.cnf -subj "/CN=api.driver-ios.test" \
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
  sudo sed -i.driver-ios-backup "/^$HOSTS_BEGIN\$/,/^$HOSTS_END\$/d" /etc/hosts
}

write_hosts_block() { # host names as arguments
  remove_host_names
  {
    echo "$HOSTS_BEGIN"
    local name
    for name in "$@"; do
      echo "127.0.0.1 $name"
      echo "::1 $name"
    done
    echo "$HOSTS_END"
  } | sudo tee -a /etc/hosts >/dev/null
  flush_host_names
}

verify_loopback_https() { # host, path
  local host="$1" path="$2" address
  address="$(curl --silent --output /dev/null --cacert "$WORK/tls/ca.pem" \
    --max-time 10 --write-out '%{remote_ip}' "https://${host}${path}")" || {
    echo "::error::$host does not answer over HTTPS on this machine" >&2
    return 1
  }
  case "$address" in
    127.0.0.1 | ::1) ;;
    *)
      echo "::error::$host resolves to $address instead of this machine" >&2
      return 1
      ;;
  esac
}

start() {
  validate_variant
  make_certificate
  # Only map the API host before build-app so dependency downloads are unaffected.
  local api_hosts=()
  local name
  for name in $(node "$SERVICE" hosts-api); do api_hosts+=("$name"); done
  write_hosts_block "${api_hosts[@]}"

  nohup node "$SERVICE" serve > "$OUT/service.log" 2>&1 < /dev/null &
  echo $! > "$WORK/service.pid"
  wait_for "driver local service" 30 curl --fail --silent "$CONTROL/health"

  for name in "${api_hosts[@]}"; do
    wait_for "API host $name" 30 curl --fail --silent --cacert "$WORK/tls/ca.pem" \
      "https://$name/health"
    verify_loopback_https "$name" "/health"
  done
  echo "API host resolves to loopback on this machine."
}

compute_app_content_sha256() { # app path
  local app_dir="$1"
  (
    cd "$app_dir"
    find . -type f | LC_ALL=C sort | while IFS= read -r file; do
      printf '%s  %s\n' "$(shasum -a 256 "$file" | cut -d' ' -f1)" "$file"
    done | shasum -a 256 | cut -d' ' -f1
  )
}

build_app() {
  validate_variant
  cd "$REPO/apps/driver-app"
  if [[ -n "$(git status --porcelain -- .)" ]]; then
    echo "::error::apps/driver-app has local changes" >&2
    return 1
  fi

  # Re-verify API host points to this runner before building the App.
  local name
  for name in $(node "$SERVICE" hosts-api); do
    verify_loopback_https "$name" "/health"
  done

  # Build @drts/contracts so its CJS dist/index.js exists for Metro/Node.
  cd "$REPO"
  pnpm --filter "@drts/contracts" build
  cd "$REPO/apps/driver-app"

  export EXPO_PUBLIC_API_URL=https://api.driver-ios.test
  export EXPO_NO_TELEMETRY=1
  export RCT_NO_LAUNCH_PACKAGER=1
  unset DRIVER_GOOGLE_SERVICES_IOS_FILE

  local google_key_mode=absent
  if [[ "$VARIANT" == "apple_map" ]]; then
    unset GOOGLE_MAPS_IOS_KEY
    google_key_mode=absent
  else
    GOOGLE_MAPS_IOS_KEY="${DRIVER_IOS_TEST_GOOGLE_MAPS_KEY:-$DEFAULT_TEST_GOOGLE_KEY}"
    if [[ -z "${GOOGLE_MAPS_IOS_KEY//[[:space:]]/}" ]]; then
      echo "::error::GOOGLE_MAPS_IOS_KEY is empty for google_map_test_key variant" >&2
      return 1
    fi
    case "$GOOGLE_MAPS_IOS_KEY" in
      AIza*)
        echo "::error::Refusing a real-looking Google API key for simulator test" >&2
        return 1
        ;;
    esac
    export GOOGLE_MAPS_IOS_KEY
    google_key_mode=synthetic_test_key
  fi

  # Use the tracked apps/driver-app/ios project directly; do NOT run expo prebuild.
  cd "$REPO/apps/driver-app/ios"
  {
    printf 'export NODE_BINARY=%q\n' "$(command -v node)"
    printf 'export EXPO_PUBLIC_API_URL=%q\n' "$EXPO_PUBLIC_API_URL"
  } > .xcode.env.local
  pod install

  local pod_linked=false
  if grep -q 'react-native-google-maps' Podfile.lock; then
    pod_linked=true
  fi
  if [[ "$VARIANT" == "apple_map" ]]; then
    if [[ "$pod_linked" == true ]]; then
      echo "::error::react-native-google-maps must not be linked when GOOGLE_MAPS_IOS_KEY is unset" >&2
      return 1
    fi
    if [[ -s Pods/DRTSDriverGoogleMaps.txt ]]; then
      echo "::error::Pods/DRTSDriverGoogleMaps.txt must be empty for apple_map build" >&2
      return 1
    fi
  else
    if [[ "$pod_linked" != true ]]; then
      echo "::error::react-native-google-maps was not linked for google_map_test_key build" >&2
      return 1
    fi
    if [[ "$(cat Pods/DRTSDriverGoogleMaps.txt)" != "$GOOGLE_MAPS_IOS_KEY" ]]; then
      echo "::error::Pods/DRTSDriverGoogleMaps.txt does not match the synthetic test key" >&2
      return 1
    fi
  fi

  # "-" is the simulator's ad-hoc identity: no Apple certificate or account.
  # With signing off altogether the App gets no Keychain and cannot persist sessions.
  if ! xcodebuild -workspace DRTSDriverApp.xcworkspace -scheme DRTSDriverApp \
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

  local app binary bundle_sha binary_sha app_content_sha packaged_key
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
  if ! LC_ALL=C grep -aq 'https://api.driver-ios.test' "$app/main.jsbundle"; then
    echo "::error::the App bundle does not use https://api.driver-ios.test" >&2
    return 1
  fi

  packaged_key="$(cat "$app/DRTSDriverGoogleMaps.txt" 2>/dev/null || true)"
  if [[ "$VARIANT" == "apple_map" && -n "$packaged_key" ]]; then
    echo "::error::packaged DRTSDriverGoogleMaps.txt must be empty for apple_map build" >&2
    return 1
  fi
  if [[ "$VARIANT" == "google_map_test_key" && "$packaged_key" != "$GOOGLE_MAPS_IOS_KEY" ]]; then
    echo "::error::packaged DRTSDriverGoogleMaps.txt does not match the synthetic test key" >&2
    return 1
  fi

  bundle_sha="$(shasum -a 256 "$app/main.jsbundle" | cut -d' ' -f1)"
  binary_sha="$(shasum -a 256 "$binary" | cut -d' ' -f1)"
  app_content_sha="$(compute_app_content_sha256 "$app")"

  jq -n \
    --arg variant "$VARIANT" \
    --arg keyMode "$google_key_mode" \
    --argjson podLinked "$pod_linked" \
    --arg bundle "$bundle_sha" \
    --arg binary "$binary_sha" \
    --arg content "$app_content_sha" \
    '{variant: $variant, googleMapsKeyMode: $keyMode, googleMapsPodLinked: $podLinked,
      app: {configuration: "Release", bundleSha256: $bundle,
            binarySha256: $binary, appContentSha256: $content}}' \
    > "$WORK/build-meta.json"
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

map_post_build_hosts() {
  local hosts=() name
  for name in $(node "$SERVICE" hosts-api) $(node "$SERVICE" hosts-nav); do
    hosts+=("$name")
  done
  write_hosts_block "${hosts[@]}"
  for name in $(node "$SERVICE" hosts-nav); do
    verify_loopback_https "$name" "/_driver-sim-probe"
  done
  echo "Post-build navigation hosts resolve to loopback on this machine."
}

create_simulator() {
  local runtime sim
  runtime="$(xcrun simctl list runtimes -j | jq -er --arg version "$IOS_VERSION" '
    [.runtimes[] | select(.isAvailable and .platform == "iOS"
      and .version == $version)] | first | .identifier')"
  sim="$(xcrun simctl create "driver-native-ios-map-${VARIANT}" "$DEVICE_TYPE" "$runtime")"
  printf '%s\n' "$sim" > "$WORK/simulator"
  xcrun simctl boot "$sim"
  xcrun simctl bootstatus "$sim" -b >/dev/null
  xcrun simctl keychain "$sim" add-root-cert "$WORK/tls/ca.pem"
  xcrun simctl install "$sim" "$(cat "$WORK/app-path")"
  # Grant location permissions upfront so OS dialogs do not interrupt Maestro.
  xcrun simctl privacy "$sim" grant location-always "$BUNDLE_ID" || true
  xcrun simctl privacy "$sim" grant location com.apple.Maps || true
  xcrun simctl privacy "$sim" grant location com.apple.Maps.GeneralMapsWidget || true
  xcrun simctl location "$sim" set 25.0375,121.5637 || true
}

probe_apple_navigation() { # sim, [start_timestamp]
  local sim="$1" start_ts="${2:-}" log_file="$OUT/apple-nav-log.txt"
  local stream_file="$OUT/apple-nav-stream.log"
  local hierarchy_file="$OUT/hierarchies/navigation_apple_maps.json"
  local probe_file="$OUT/apple-nav-probe.json"
  local maps_container=""

  if [[ ! -s "$log_file" && -n "$start_ts" ]]; then
    xcrun simctl spawn "$sim" log show --start "$start_ts" --info --style compact \
      --predicate 'subsystem == "com.apple.Maps" OR eventMessage CONTAINS "maps.apple.com" OR eventMessage CONTAINS "com.apple.Maps" OR eventMessage CONTAINS "daddr="' \
      > "$log_file" 2>/dev/null || true
  fi
  maps_container="$(xcrun simctl get_app_container "$sim" com.apple.Maps data 2>/dev/null || true)"

  node -e '
const fs = require("node:fs");
const path = require("node:path");
const streamText = fs.existsSync(process.argv[1]) ? fs.readFileSync(process.argv[1], "utf8") : "";
const logText = fs.existsSync(process.argv[2]) ? fs.readFileSync(process.argv[2], "utf8") : "";
const hierarchyText = fs.existsSync(process.argv[3]) ? fs.readFileSync(process.argv[3], "utf8") : "";
const mapsContainer = process.argv[4] || "";
const combinedLogs = streamText + "\n" + logText;

// Skip the fixed simulator GPS origin set in create_simulator().
const SIM_ORIGIN = { lat: 25.0375, lng: 121.5637 };
const isSimOrigin = (lat, lng) =>
  Math.abs(lat - SIM_ORIGIN.lat) <= 0.0005 &&
  Math.abs(lng - SIM_ORIGIN.lng) <= 0.0005;

let openedApp = null;
let url = null;
let latitude = null;
let longitude = null;
let dirflg = null;
let source = "unknown";

function parseMapsUrl(candidate) {
  try {
    const parsed = new URL(candidate);
    const daddr = parsed.searchParams.get("daddr") || parsed.searchParams.get("ll") || "";
    const pair = /^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/.exec(daddr.trim());
    if (pair) {
      return {
        url: candidate,
        latitude: Number(pair[1]),
        longitude: Number(pair[2]),
        dirflg: parsed.searchParams.get("dirflg"),
      };
    }
  } catch {}
  return null;
}

const urlPattern = /https?:\/\/maps\.apple\.com\/[^\s"'\''<>\\]+/gi;
let firstUrl = null;
for (const haystack of [combinedLogs, hierarchyText]) {
  urlPattern.lastIndex = 0;
  let match;
  while ((match = urlPattern.exec(haystack)) !== null) {
    if (!firstUrl) firstUrl = match[0];
    const parsed = parseMapsUrl(match[0]);
    if (parsed) {
      url = parsed.url;
      latitude = parsed.latitude;
      longitude = parsed.longitude;
      dirflg = parsed.dirflg;
      source = "url_daddr";
      break;
    }
  }
  if (latitude !== null && longitude !== null) break;
}
if (!url && firstUrl) {
  url = firstUrl;
}

if (latitude === null || longitude === null) {
  const daddrPattern = /daddr=([+-]?\d+(?:\.\d+)?)(?:,|%2C)([+-]?\d+(?:\.\d+)?)/i;
  const daddrMatch = daddrPattern.exec(combinedLogs) || daddrPattern.exec(hierarchyText);
  if (daddrMatch) {
    latitude = Number(daddrMatch[1]);
    longitude = Number(daddrMatch[2]);
    source = "url_daddr";
  }
}

if (
  /com\.apple\.Maps/i.test(combinedLogs) ||
  /com\.apple\.Maps/i.test(hierarchyText) ||
  /"(?:text|accessibilityText)"\s*:\s*"Maps"/.test(hierarchyText)
) {
  openedApp = "com.apple.Maps";
}

function findNonOriginCoord(text) {
  const coordPattern = /([+-]?\d{1,2}\.\d{3,8})\s*(?:°\s*[NS]?)?\s*,\s*([+-]?\d{1,3}\.\d{3,8})\s*(?:°\s*[EW]?)?/g;
  let match;
  while ((match = coordPattern.exec(text)) !== null) {
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    if (isSimOrigin(lat, lng)) continue;
    return { lat, lng };
  }
  return null;
}

if (latitude === null || longitude === null) {
  const logCoord = findNonOriginCoord(combinedLogs);
  const treeCoord = findNonOriginCoord(hierarchyText);
  if (logCoord) {
    latitude = logCoord.lat;
    longitude = logCoord.lng;
    source = "simulator_log_coord";
  } else if (treeCoord) {
    latitude = treeCoord.lat;
    longitude = treeCoord.lng;
    source = "maps_ui_coord";
  }
}

if ((latitude === null || longitude === null) && mapsContainer && fs.existsSync(mapsContainer)) {
  const stack = [mapsContainer];
  const checked = [];
  while (stack.length > 0 && checked.length < 200) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (checked.length >= 200) break;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;
      let buf;
      try { buf = fs.readFileSync(full); } catch { continue; }
      if (buf.length > 2 * 1024 * 1024) continue;
      const content = buf.toString("latin1");
      checked.push(full);
      const containerUrlPattern = /maps\.apple\.com\/[^\x00-\x20"'\''<>\\]+/gi;
      let cm;
      while ((cm = containerUrlPattern.exec(content)) !== null) {
        const candidate = cm[0].startsWith("http") ? cm[0] : "http://" + cm[0];
        const parsed = parseMapsUrl(candidate);
        if (parsed) {
          url = parsed.url;
          openedApp = "com.apple.Maps";
          latitude = parsed.latitude;
          longitude = parsed.longitude;
          dirflg = parsed.dirflg;
          source = "maps_container_url";
          break;
        }
      }
      if (latitude !== null && longitude !== null) break;
      const dm = /daddr=([+-]?\d+(?:\.\d+)?)(?:,|%2C)([+-]?\d+(?:\.\d+)?)/i.exec(content);
      if (dm) {
        openedApp = "com.apple.Maps";
        latitude = Number(dm[1]);
        longitude = Number(dm[2]);
        source = "maps_container_url";
        break;
      }
    }
    if (latitude !== null && longitude !== null) break;
  }
}

const payload = { openedApp, url, latitude, longitude, dirflg, source };
fs.writeFileSync(process.argv[5], JSON.stringify(payload, null, 2) + "\n");
' "$stream_file" "$log_file" "$hierarchy_file" "$maps_container" "$probe_file"

  curl --fail --silent --show-error -X POST \
    -H "Content-Type: application/json" \
    --data-binary "@$probe_file" \
    --output /dev/null \
    "$CONTROL/observe/apple_nav"
}

run_scenario() { # name
  local name="$1" sim result=failed apple_nav_start="" attempt=0
  sim="$(cat "$WORK/simulator")"
  echo "::group::$name"
  curl --fail --silent --show-error --output /dev/null "$CONTROL/scenario/$name"

  if [[ "$name" == "navigation_apple_maps" ]]; then
    xcrun simctl terminate "$sim" com.apple.Maps >/dev/null 2>&1 || true
    apple_nav_start="$(date -u '+%Y-%m-%d %H:%M:%S+0000')"
    rm -f "$OUT/apple-nav-stream.log" "$OUT/apple-nav-log.txt"
    xcrun simctl spawn "$sim" log stream --level info --style compact \
      --predicate 'subsystem == "com.apple.Maps" OR eventMessage CONTAINS "maps.apple.com" OR eventMessage CONTAINS "daddr="' \
      > "$OUT/apple-nav-stream.log" 2>/dev/null &
    echo $! > "$WORK/apple-nav-stream.pid"
  fi

  if (cd "$OUT/screens" && "$WORK/maestro/bin/maestro" --device "$sim" test \
    -e "SCENARIO=$name" -e "CONTROL=$CONTROL" -e "BUILD_VARIANT=$VARIANT" \
    --debug-output "$OUT/maestro/$name" --flatten-debug-output \
    "$HERE/trip-flow.yaml"); then
    result=passed
    find "$OUT/maestro/$name" -name device-simulator.log -delete || true
  else
    xcrun simctl io "$sim" screenshot "$OUT/screens/${name}_failed.png" || true
    find "$OUT/maestro/$name" -name device-simulator.log -exec gzip {} + || true
  fi

  # Maestro 2.13.0 writes takeScreenshot output under --debug-output instead of cwd.
  find "$OUT/maestro/$name" -path '*/takeScreenshot/*.png' -type f \
    -exec cp -f {} "$OUT/screens/" \; || true

  if [[ "$name" == "trip_map_with_coordinates" ]]; then
    "$WORK/maestro/bin/maestro" --device "$sim" hierarchy \
      > "$OUT/hierarchies/trip_map_with_coordinates.json" 2>/dev/null || true
    if [[ ! -f "$OUT/screens/trip_map_with_coordinates.png" ]]; then
      xcrun simctl io "$sim" screenshot "$OUT/screens/trip_map_with_coordinates.png" || true
    fi
  fi

  if [[ "$name" == "navigation_apple_maps" ]]; then
    for ((attempt = 0; attempt < 20; attempt += 1)); do
      if grep -qE 'daddr=[+-]?[0-9]|maps\.apple\.com/\?' "$OUT/apple-nav-stream.log" 2>/dev/null; then
        break
      fi
      sleep 1
    done
    # Capture Info-level MapsLaunch logs BEFORE the slow `maestro hierarchy` dump
    # so volatile in-memory ring-buffer entries are not evicted.
    xcrun simctl spawn "$sim" log show --start "$apple_nav_start" --info --style compact \
      --predicate 'subsystem == "com.apple.Maps" OR eventMessage CONTAINS "maps.apple.com" OR eventMessage CONTAINS "com.apple.Maps" OR eventMessage CONTAINS "daddr="' \
      > "$OUT/apple-nav-log.txt" 2>/dev/null || true
    stop_process "$WORK/apple-nav-stream.pid"
    "$WORK/maestro/bin/maestro" --device "$sim" hierarchy \
      > "$OUT/hierarchies/navigation_apple_maps.json" 2>/dev/null || true
    probe_apple_navigation "$sim" "$apple_nav_start"
  fi

  printf '%s\t%s\n' "$name" "$result" >> "$OUT/screen-results.tsv"
  echo "::endgroup::"
  echo "$name: screen $result"
}

run_tests() {
  validate_variant
  export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true
  export MAESTRO_DRIVER_STARTUP_TIMEOUT=420000

  # Download Maestro BEFORE mapping www.google.com to loopback.
  install_maestro
  map_post_build_hosts
  create_simulator

  rm -f "$OUT/screen-results.tsv"
  mkdir -p "$OUT/screens" "$OUT/maestro" "$OUT/hierarchies"

  local name
  for name in $(node "$SERVICE" scenarios); do run_scenario "$name"; done

  curl --fail --silent --show-error --output "$OUT/requests.json" "$CONTROL/events"

  local map_screen="$OUT/screens/trip_map_with_coordinates.png"
  if [[ ! -f "$map_screen" ]]; then map_screen="-"; fi
  node "$SERVICE" inspect-markers \
    "$OUT/hierarchies/trip_map_with_coordinates.json" \
    "$map_screen" \
    "$OUT/requests.json" \
    "$OUT/markers.json"

  jq -s \
    --arg commit "$(git -C "$REPO" rev-parse HEAD)" \
    --arg run "${GITHUB_RUN_ID:-local}" \
    --arg attempt "${GITHUB_RUN_ATTEMPT:-1}" \
    --arg runner "${ImageOS:-local} ${ImageVersion:-}" \
    --arg xcode "$(xcodebuild -version | paste -sd ' ' -)" \
    --arg device "$DEVICE_TYPE" \
    --arg ios "$IOS_VERSION" \
    --arg maestro "$MAESTRO_VERSION" \
    '.[0] + {
      commit: $commit,
      runId: $run,
      runAttempt: $attempt,
      runner: $runner,
      xcode: $xcode,
      simulator: {device: $device, ios: $ios},
      maestro: $maestro
    }' "$WORK/build-meta.json" > "$WORK/build.json"

  local receipt_rc=0
  node "$SERVICE" receipt "$WORK/build.json" "$OUT/screen-results.tsv" \
    "$OUT/requests.json" "$OUT/markers.json" "$OUT/receipt.json" || receipt_rc=$?
  shasum -a 256 "$OUT/receipt.json" | tee "$OUT/receipt.sha256"
  return "$receipt_rc"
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
    if [[ -f "$WORK/app-path" ]]; then
      executable="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' \
        "$(cat "$WORK/app-path")/Info.plist" 2>/dev/null || echo "")"
      if [[ -n "$executable" ]]; then
        xcrun simctl spawn "$sim" log show --last 40m --style compact --predicate \
          "process == \"$executable\" AND (messageType == error OR messageType == fault)" 2>/dev/null |
          tail -n 400 > "$OUT/app-errors.log" || true
      fi
    fi
    xcrun simctl shutdown "$sim" || true
    xcrun simctl delete "$sim" || true
    rm -f "$WORK/simulator"
  fi
  stop_process "$WORK/apple-nav-stream.pid"
  stop_process "$WORK/service.pid"
  rm -rf "$WORK/tls"
  remove_host_names
  flush_host_names
}

case "${1:-}" in
  start) start ;;
  build-app) build_app ;;
  test) run_tests ;;
  stop) stop ;;
  *)
    echo "usage: run-simulator.sh start|build-app|test|stop" >&2
    exit 2
    ;;
esac
