#!/usr/bin/env bash
# Usage: pilot-node-run.sh PRIVATE_EVIDENCE_DIR PINNED_PBX_PACKAGE [IMAGE]
# Does not create a network, carrier route, host service, or permanent test volume.
set -euo pipefail
umask 077
if (( $# < 2 || $# > 3 )); then echo "Usage: $0 PRIVATE_EVIDENCE_DIR PINNED_PBX_PACKAGE [IMAGE]" >&2; exit 2; fi
[[ "$(df --output=avail -B1 / | tail -1)" -ge 21474836480 ]] || { echo 'Less than 20 GiB free: stopping' >&2; exit 2; }
root=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
script=$root/tests/e2e/voice-audio/asterisk/isolated
[[ -z "$(git -C "$root" status --porcelain)" ]] || { echo 'Commit task changes first' >&2; exit 2; }
package=$(realpath -e "$2")
evidence=$1
mkdir -m 700 -- "$evidence"
evidence=$(realpath "$evidence")
[[ "$evidence" == /home/lupin/workspace/drts-fleet-platform/.local/* ]] || { echo 'Evidence must be in canonical .local' >&2; exit 2; }
image=${3:-drts-voice-asterisk:local}
sha=$(git -C "$root" rev-parse HEAD)
name=drts-pilot-node-$$
cidfile=$evidence/container.cid
# Package previously validated by voice-pbx-release-build/check.py; fail on any change.
echo "a3795d4da93e4823d2b787d2b2dcc8b16b03c00abbd103b7a8ae883ef13f95e7  $package" | sha256sum -c - >/dev/null
image_id=$(docker image inspect "$image" --format '{{.Id}}')
{ date -u +%FT%TZ; printf 'source SHA: %s\nimage ID: %s\n' "$sha" "$image_id"; sha256sum "$package" "$script"/pilot-node-{run,inside}.sh "$script"/pilot-node-probe.mjs; } >"$evidence/inputs.txt"
# Docker writes the ID only after creating this run's container. A name can already
# belong to another process, so neither the exit trap nor the check below uses it.
cleanup_owned_container() {
  [[ -s "$cidfile" ]] || return 0
  local cid
  cid=$(<"$cidfile")
  [[ "$cid" =~ ^[0-9a-f]{64}$ ]] || return 0
  if docker inspect --type container "$cid" >/dev/null 2>&1; then
    docker rm -fv "$cid" >/dev/null
  fi
}
trap 'cleanup_owned_container || :' EXIT
status=0
timeout -k 12s 220s docker run --rm --init --name "$name" --cidfile "$cidfile" --network none --read-only --pull=never \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" --cpus 1 --memory 700m --pids-limit 500 \
  --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=240m" --tmpfs /tmp:size=110m \
  --tmpfs "/etc/asterisk/keys:mode=0700,uid=$(id -u),gid=$(id -g),size=250k" \
  --env HOME=/tmp --volume "$root:/repo:ro" \
  --volume "/home/lupin/workspace/drts-fleet-platform/node_modules:/home/lupin/workspace/drts-fleet-platform/node_modules:ro" \
  --volume "$script:/pilot:ro" --volume "$(realpath "$(command -v node)"):/usr/local/bin/node:ro" \
  --volume "$package:/drts-pbx.tar.gz:ro" --volume "$evidence:/results" \
  "$image_id" timeout -k 6s 190s bash /pilot/pilot-node-inside.sh || status=$?
printf '%s\n' "$status" > "$evidence/exit-code"
if [[ -e "$cidfile" ]]; then
  cid=$(<"$cidfile")
  if [[ ! "$cid" =~ ^[0-9a-f]{64}$ ]]; then
    echo 'Invalid Docker container ID; no name-based cleanup attempted' >"$evidence/cleanup-host"
    exit 2
  fi
  if docker inspect --type container "$cid" >/dev/null 2>&1; then
    if ! cleanup_owned_container; then
      echo 'Failed to clean own container' >"$evidence/cleanup-host"
      exit 2
    fi
    rm -f -- "$cidfile"
    echo 'Container required explicit cleanup' >"$evidence/cleanup-host"
    exit 2
  fi
  rm -f -- "$cidfile"
fi
echo 'container removed' >"$evidence/cleanup-host"
exit "$status"
