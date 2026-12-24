#!/usr/bin/env bash
# How many answers end with a human, without and with an echo canceller between
# the line and the worker. Offline; a few minutes on eight cores.
#
# usage: run.sh NEW_EVIDENCE_DIR [LINE:TAIL_MS ...]
#   LINE     copy: the echo is a fainter copy, as #4413 assumed
#            codec: only its loudness is left, as after a speech codec
#   TAIL_MS  how far back the canceller looks; 0 is no canceller
set -euo pipefail

here=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
root=$(git -C "$here" rev-parse --show-toplevel)
cd "$root"
mkdir -m 700 -- "$1"
evidence=$(realpath -- "$1")
shift
setups=("$@")
((${#setups[@]})) || setups=(copy:0 copy:128 copy:512 copy:1024 codec:0 codec:1024)
parts=3
{
  git rev-parse HEAD
  git status --porcelain -- apps/voice-media-worker/src packages/contracts/src "$here"
} >"$evidence/candidate.txt"
# The image of the SIP test brings the library. Nothing is installed here.
docker build --quiet --tag drts-sip-ua-spike:local - \
  <"$root/tests/e2e/voice-audio/sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/image-id.txt"

one() {
  local tail=${1#*:} part=$2 name=${1/:/-}
  local log=$evidence/$name.$part.log
  export HANDOFF_OUT=$evidence/$name.$part.jsonl HANDOFF_PART=$part/$parts HANDOFF_LINE=${1%:*}
  if ((tail)); then
    HANDOFF_PIPES=$(mktemp -d)
    export HANDOFF_PIPES
    # shellcheck disable=SC2064
    trap "rm -rf -- '$HANDOFF_PIPES'" EXIT
    mkfifo "$HANDOFF_PIPES/requests" "$HANDOFF_PIPES/responses"
    # It ends by itself once the test closes the pipe, or at the limit.
    timeout 170 docker run --rm --init --network none --read-only --cap-drop ALL \
      --user "$(id -u):$(id -g)" --cpus 1 --memory 256m \
      --volume "$HANDOFF_PIPES:/pipes" --volume "$here:/handoff:ro" \
      drts-sip-ua-spike:local timeout 160 python3 -B /handoff/canceller.py \
      "$tail" /pipes/requests /pipes/responses >"$log.canceller" 2>&1 &
  fi
  timeout 170 node_modules/.bin/vitest run "$here/handoff.test.ts" >"$log" 2>&1 ||
    { echo "FAIL $name part $part: see $log" >&2; return 1; }
  wait
}
export -f one
export evidence here parts
for setup in "${setups[@]}"; do
  for ((part = 0; part < parts; part++)); do echo "$setup $part"; done
done | xargs -P 6 -L 1 bash -euo pipefail -c 'one "$@"' _
find "$evidence" -empty -name '*.canceller' -delete
exec python3 -I "$here/table.py" "$evidence" "${setups[@]/:/-}" | tee "$evidence/table.md"
