#!/usr/bin/env bash
# Run isolated-call.mjs against the pinned PBX in one container that has only loopback.
# It reuses the tool image and PBX configuration of the UA selection spike.
# Exit 3 means that the calls did what is expected but the formal handoff did not get through.
set -Eeuo pipefail
export LC_ALL=C
umask 077

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
scenario=tests/e2e/voice-audio/scenario

if [[ ${1-} != --inside ]]; then
  if [[ $# != 2 ]]; then
    echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE" >&2
    exit 2
  fi
  evidence=$1
  package=$(realpath -e -- "$2")
  head=$(git -C "$script_dir" rev-parse HEAD)
  if [[ -n $(git -C "$script_dir" status --porcelain -- .) ]]; then
    echo "Commit the candidate before running it." >&2
    exit 2
  fi
  zod=$(realpath -e -- "$script_dir/../../../../packages/contracts/node_modules/zod")
  git_dir=$(git -C "$script_dir" rev-parse --path-format=absolute --git-common-dir)
  mkdir -m 700 -- "$evidence"
  evidence=$(realpath -- "$evidence")
  image=drts-sip-ua-spike:local
  docker build --quiet --tag "$image" - \
    <"$script_dir/../sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/image-id.txt"
  # The timeout runs inside: when it ends, the container's init exits and takes every process along.
  exec docker run --rm --init --network none --read-only \
    --cap-drop ALL --cap-add NET_RAW --user "$(id -u):$(id -g)" \
    --cpus 4 --memory 2g --pids-limit 512 \
    --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=1g" --tmpfs /tmp \
    --env HOME=/work --env "VOICE_SPIKE_CANDIDATE_SHA=$head" \
    --volume "$git_dir:/git:ro" --volume "$package:/drts-pbx.tar.gz:ro" \
    --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
    --volume "$zod:/node_modules/zod:ro" \
    --volume "$evidence:/evidence" \
    "$image" timeout -k 5s 540s bash -euo pipefail -c '
      git init -q /work/src
      cd /work/src
      git sparse-checkout set tests/e2e/voice-audio tests/fixtures infra/gcp/voice-pbx/lib \
        operations/verification/voice-pbx-release-build \
        tools/voice-d2-live-provider apps/api/src/common \
        apps/api/src/modules/callcenter apps/api/src/modules/voice-booking \
        apps/voice-media-worker/src packages/contracts/src
      git fetch -q --depth 1 file:///git "$VOICE_SPIKE_CANDIDATE_SHA"
      git -c advice.detachedHead=false checkout -q FETCH_HEAD
      exec "$1/run-isolated.sh" --inside
    ' bash "$scenario"
fi

trap 'echo "Failed at line $LINENO: $BASH_COMMAND" >&2' ERR
cd -- "$script_dir/../../../.."
evidence=/evidence
stage=/work/pbx
VOICE_SPIKE_ARI_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
export VOICE_SPIKE_ARI_PASSWORD

if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
  echo "Expected a namespace with only loopback and no route." >&2
  exit 1
fi
python3 -B tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py /drts-pbx.tar.gz >"$evidence/pbx-package.json"

asterisk() {
  LD_LIBRARY_PATH=$stage/opt/drts-pbx/lib timeout -k 2s "$1" \
    "$stage/opt/drts-pbx/sbin/asterisk" -C "$stage/etc/asterisk.conf" "${@:2}"
}
mkdir -m 700 "$stage"
tar -xzf /drts-pbx.tar.gz -C "$stage"
node tests/e2e/voice-audio/sip-ua-preflight/apply-config.mjs "$stage" >"$evidence/pbx-config.json"
# The only addition to that configuration: where the seat UA can be called.
cat >>"$stage/etc/pjsip.conf" <<'SEAT'

[seat]
type=aor
contact=sip:seat@127.0.0.1:15071

[seat]
type=endpoint
transport=spike-transport
context=sip-ua-spike
aors=seat
disallow=all
allow=ulaw
direct_media=no
media_encryption=no
media_address=127.0.0.1
bind_rtp_to_media_address=yes
SEAT
asterisk 530s -f </dev/null >"$evidence/pbx-console.log" 2>&1 &
pbx_pid=$!
deadline=$((SECONDS + 20))
until asterisk 5s -rx "core waitfullybooted" >"$evidence/pbx-boot.txt" 2>&1; do
  if (( SECONDS >= deadline )) || ! kill -0 "$pbx_pid" 2>/dev/null; then
    echo "The PBX did not finish booting." >&2
    exit 1
  fi
  sleep 0.2
done
asterisk 5s -rx "core show version" >"$evidence/pbx-version.txt"
grep -q '^Asterisk 22\.12\.0 ' "$evidence/pbx-version.txt"

status=0
timeout -k 5s 480s node "$scenario/isolated-call.mjs" "$evidence" || status=$?
if (( status != 0 && status != 3 )); then
  exit "$status"
fi

asterisk 5s -rx "core show channels count" >"$evidence/pbx-after.txt"
asterisk 5s -rx "bridge show all" >>"$evidence/pbx-after.txt"
grep -q '^0 active channels' "$evidence/pbx-after.txt"
# The bridge list is the last thing in the file. After its heading comes one line for each bridge.
if [[ $(tail -n 1 "$evidence/pbx-after.txt") != Bridge-ID* ]]; then
  echo "Bridges remain in the PBX." >&2
  exit 1
fi
asterisk 10s -rx "core stop now" >/dev/null 2>&1 || true
wait "$pbx_pid"
if [[ -n $(ss -Hnlutp) ]]; then
  echo "Listening sockets remain after the PBX stopped." >&2
  exit 1
fi
if grep -rqF -- "$VOICE_SPIKE_ARI_PASSWORD" "$evidence"; then
  echo "The ARI credential reached the evidence directory." >&2
  exit 1
fi
(cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
if (( status == 3 )); then
  echo "The formal handoff is blocked for $VOICE_SPIKE_CANDIDATE_SHA. The other isolated calls passed." >&2
  exit 3
fi
echo "All isolated scenario calls passed for $VOICE_SPIKE_CANDIDATE_SHA"
