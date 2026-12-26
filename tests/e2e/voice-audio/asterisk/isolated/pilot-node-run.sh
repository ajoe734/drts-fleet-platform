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
# Package previously validated by voice-pbx-release-build/check.py; fail on any change.
echo "a3795d4da93e4823d2b787d2b2dcc8b16b03c00abbd103b7a8ae883ef13f95e7  $package" | sha256sum -c - >/dev/null
image_id=$(docker image inspect "$image" --format '{{.Id}}')
{ date -u +%FT%TZ; printf 'source SHA: %s\nimage ID: %s\n' "$sha" "$image_id"; sha256sum "$package" "$script"/pilot-node-{run,inside}.sh "$script"/pilot-node-probe.cjs; } >"$evidence/inputs.txt"
trap 'docker rm -fv "$name" >/dev/null 2>&1 || :' EXIT
status=0
timeout -k 12s 220s docker run --rm --init --name "$name" --network none --read-only --pull=never \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" --cpus 1 --memory 700m --pids-limit 500 \
  --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=240m" --tmpfs /tmp:size=110m \
  --tmpfs "/etc/asterisk/keys:mode=0700,uid=$(id -u),gid=$(id -g),size=250k" \
  --env HOME=/tmp --volume "$root:/repo:ro" \
  --volume "/home/lupin/workspace/drts-fleet-platform/node_modules:/home/lupin/workspace/drts-fleet-platform/node_modules:ro" \
  --volume "$script:/pilot:ro" --volume "$(realpath "$(command -v node)"):/usr/local/bin/node:ro" \
  --volume "$package:/drts-pbx.tar.gz:ro" --volume "$evidence:/results" \
  "$image_id" timeout -k 6s 190s bash /pilot/pilot-node-inside.sh || status=$?
printf '%s\n' "$status" > "$evidence/exit-code"
if docker inspect "$name" >/dev/null 2>&1; then docker rm -fv "$name" >/dev/null; echo 'Container required explicit cleanup' >"$evidence/cleanup-host"; exit 2; fi
echo 'container removed' >"$evidence/cleanup-host"
exit "$status"
