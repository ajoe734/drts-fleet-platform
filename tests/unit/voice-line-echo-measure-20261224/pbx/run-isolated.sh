#!/usr/bin/env bash
# Measure known line echoes through the PBX pinned by #4400, without a network.
#   run-isolated.sh NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE RATIO@DELAY_MS[@SECONDS]...
# Build packages/contracts and apps/voice-media-worker first: the compiled worker is what runs.
set -Eeuo pipefail
export LC_ALL=C
umask 077

PBX_PACKAGE_SHA256=77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7
if (( $# < 3 )); then
  sed -n '2,4p' "$0" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
package=$(realpath -e -- "$2")
if ! sha256sum --check --status <<<"$PBX_PACKAGE_SHA256  $package"; then
  echo "The PBX package must be the pinned one." >&2
  exit 2
fi
mkdir -m 700 -- "$1"
evidence=$(realpath -- "$1")
shift 2
{
  git -C "$root" rev-parse HEAD
  git -C "$root" status --porcelain -- apps/voice-media-worker/src packages/contracts/src "$here"
} >"$evidence/candidate.txt"

docker build --quiet --tag drts-sip-ua-spike:local - \
  <"$root/tests/e2e/voice-audio/sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/image-id.txt"

# Dependencies may be linked from another checkout, so mount that at its own path too. The
# contracts always come from this one.
modules=$(realpath -- "$root/packages/contracts/node_modules")
mounts=(--volume "$root:$root:ro")
[[ $modules == "$root"/* ]] || mounts+=(--volume "$modules:$modules:ro")
store=$(realpath -- "$root/node_modules")
[[ $store == "$root"/* ]] || mounts+=(--volume "$store:$store:ro")

dist=$root/apps/voice-media-worker/dist
# shellcheck disable=SC2016
docker run --rm --init --network none --read-only --cap-drop ALL \
  --user "$(id -u):$(id -g)" --cpus 2 --memory 1g --pids-limit 512 \
  --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=1g" --tmpfs /tmp \
  --env HOME=/work "${mounts[@]}" \
  --volume "$package:/drts-pbx.tar.gz:ro" \
  --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
  --volume "$evidence:/evidence" \
  drts-sip-ua-spike:local timeout -k 5s 150s bash -euo pipefail -c '
    mkdir -m 700 /work/pbx
    tar -xzf /drts-pbx.tar.gz -C /work/pbx
    mkdir -p /work/modules/@drts
    ln -s "$3/packages/contracts" /work/modules/@drts/contracts
    export NODE_PATH=/work/modules
    exec node --require "$1/diagnostics/line-level/register.js" "$2/run.mjs" /evidence /work/pbx "$1" "${@:4}"
  ' bash "$dist" "$here" "$root" "$@" 2>&1 | tee "$evidence/run.log"
