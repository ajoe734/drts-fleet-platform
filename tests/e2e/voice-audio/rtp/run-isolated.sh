#!/usr/bin/env bash
# Place the RTP scenarios on the pinned PBX, in containers that have only loopback.
# The image builds are the only steps with network access. Raw evidence stays in the given directory.
set -Eeuo pipefail
export LC_ALL=C
umask 077

PBX_PACKAGE_SHA256=77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7
# Each group is one container with its own PBX. They run at the same time.
groups=(
  "barge-in no-flush upstream-silent"
  "barge-in-paired loss no-return"
  "delay-jitter reorder pbx-playback"
)

if (( $# < 2 )); then
  echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE [SCENARIO...]" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
evidence=$1
package=$(realpath -e -- "$2")
shift 2
if (( $# )); then
  groups=("$*")
fi
root=$(git -C "$here" rev-parse --show-toplevel)
# What the containers check out, and nothing else, must be the candidate's.
inputs=(
  tests/e2e/voice-audio tests/fixtures/voice-audio-e2e tests/fixtures/voice-customer-service
  apps/voice-media-worker/src infra/gcp/voice-pbx/lib tools/voice-d2-live-provider
)
if [[ -n $(git -C "$root" status --porcelain -- "${inputs[@]}") ]]; then
  echo "Commit the candidate before running it." >&2
  exit 2
fi
sha=$(git -C "$root" rev-parse HEAD)
git_dir=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
if ! sha256sum --check --status <<<"$PBX_PACKAGE_SHA256  $package"; then
  echo "The PBX package must be the pinned one." >&2
  exit 2
fi
mkdir -m 700 -- "$evidence"
evidence=$(realpath -- "$evidence")

# The spike image has every tool, but lets only root shape traffic.
docker build --quiet --tag drts-sip-ua-spike:local - \
  <"$here/../sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/spike-image-id.txt"
docker build --quiet --tag drts-voice-rtp:local - >"$evidence/image-id.txt" <<'DOCKERFILE'
FROM drts-sip-ua-spike:local
RUN setcap cap_net_admin+ep /usr/sbin/tc
DOCKERFILE

pids=()
for index in "${!groups[@]}"; do
  group=$evidence/group-$index
  mkdir -m 700 -- "$group"
  read -ra scenarios <<<"${groups[index]}"
  # The timeout runs inside: when it ends, the container's init exits and takes every process along.
  # shellcheck disable=SC2016
  docker run --rm --init --network none --read-only \
    --cap-drop ALL --cap-add NET_RAW --cap-add NET_ADMIN --user "$(id -u):$(id -g)" \
    --cpus 2 --memory 1g --pids-limit 512 \
    --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=1g" --tmpfs /tmp \
    --env HOME=/work --env NODE_NO_WARNINGS=1 \
    --volume "$git_dir:/git:ro" --volume "$package:/drts-pbx.tar.gz:ro" \
    --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
    --volume "$group:/evidence" \
    drts-voice-rtp:local timeout -k 5s 150s bash -euo pipefail -c '
      if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
        echo "Expected a namespace with only loopback and no route." >&2
        exit 1
      fi
      sha=$1
      read -ra inputs <<<"$2"
      shift 2
      mkdir -m 700 /work/pbx
      tar -xzf /drts-pbx.tar.gz -C /work/pbx
      git init -q /work/src
      cd /work/src
      git sparse-checkout set "${inputs[@]}"
      git fetch -q --depth 1 file:///git "$sha"
      git -c advice.detachedHead=false checkout -q FETCH_HEAD
      exec node tests/e2e/voice-audio/rtp/run-pbx.mjs /evidence /work/pbx "$@"
    ' bash "$sha" "${inputs[*]}" "${scenarios[@]}" >"$evidence/group-$index.log" 2>&1 &
  pids+=("$!")
done
failed=0
for index in "${!pids[@]}"; do
  wait "${pids[index]}" || failed=1
  cat -- "$evidence/group-$index.log"
done
(cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
if (( failed )); then
  echo "The isolated RTP runs failed for $sha." >&2
  exit 1
fi
echo "All isolated RTP runs passed for $sha"
