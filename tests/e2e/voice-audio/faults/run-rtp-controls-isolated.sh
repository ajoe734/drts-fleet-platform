#!/usr/bin/env bash
# Run the RTP fault controls with the real nft and tc, on the loopback of a container without a network.
# The image build is the only step with network access. Raw evidence stays in the given directory.
set -Eeuo pipefail
export LC_ALL=C
umask 077

if (( $# != 1 )); then
  echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
# What the container gets, and nothing else, must be the candidate's.
inputs=(
  tests/e2e/voice-audio tests/fixtures/voice-audio-e2e tests/fixtures/voice-customer-service
  apps/voice-media-worker/src tools/voice-d2-live-provider
)
if [[ -n $(git -C "$root" status --porcelain -- "${inputs[@]}") ]]; then
  echo "Commit the candidate before running it." >&2
  exit 2
fi
sha=$(git -C "$root" rev-parse HEAD)
mkdir -m 700 -- "$1"
evidence=$(realpath -- "$1")

# The same Ubuntu, and so the same nft and tc, as the isolated PBX runs.
docker build --quiet --tag drts-fault-rtp:local - >"$evidence/image-id.txt" <<'DOCKERFILE'
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    iproute2 libcap2-bin nftables \
  && setcap cap_net_admin+ep /usr/sbin/nft && setcap cap_net_admin+ep /usr/sbin/tc
DOCKERFILE

name=drts-fault-rtp-$$
host_before=$(tc qdisc show dev lo)
failed=0
# The timeout runs inside: when it ends, the container's init exits and takes every process along.
# shellcheck disable=SC2016
git -C "$root" archive "$sha" "${inputs[@]}" |
  docker run --rm --interactive --init --name "$name" --network none --read-only \
    --cap-drop ALL --cap-add NET_ADMIN --user "$(id -u):$(id -g)" \
    --cpus 2 --memory 1g --pids-limit 128 \
    --tmpfs "/work:mode=0700,uid=$(id -u),gid=$(id -g),size=200m" --tmpfs /tmp \
    --env HOME=/work --env NODE_NO_WARNINGS=1 \
    --env FAULT_RTP_ISOLATED=1 --env FAULT_RTP_EVIDENCE=/evidence \
    --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
    --volume "$evidence:/evidence" \
    drts-fault-rtp:local timeout -k 5s 180s bash -euo pipefail -c '
      if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
        echo "Expected a namespace with only loopback and no route." >&2
        exit 1
      fi
      tar -xf - -C /work
      network() { nft list ruleset; tc qdisc show; }
      before=$(network)
      status=0
      node --test --test-reporter=spec /work/tests/e2e/voice-audio/faults/fault-rtp-controls.test.mjs || status=$?
      echo "rules and qdiscs afterwards:"
      network
      [[ $(network) == "$before" ]] || { echo "The network was not restored." >&2; status=1; }
      left=$(cat /proc/[0-9]*/comm 2>/dev/null | grep -Ex "node|nft|tc" || true)
      [[ -z $left && -z $(ss -Hnlutp) ]] || { echo "Left behind: $left" >&2; status=1; }
      exit "$status"
    ' >"$evidence/run.log" 2>&1 || failed=1
cat -- "$evidence/run.log"
if [[ -n $(docker ps --all --quiet --filter "name=$name") ]]; then
  echo "The container is still there." >&2
  failed=1
fi
if [[ $(tc qdisc show dev lo) != "$host_before" ]]; then
  echo "The loopback of the host has changed." >&2
  failed=1
fi
(cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
if (( failed )); then
  echo "The isolated RTP fault run failed for $sha." >&2
  exit 1
fi
echo "The isolated RTP fault run passed for $sha"
