#!/bin/bash
# Start the stand-ins, then the paid job's own entry point.
set -euo pipefail
folder=tests/e2e/voice-audio/provider/full-booking
[[ "$(ls /sys/class/net)" == lo ]] || { echo "Expected only loopback" >&2; exit 1; }
mkdir -m 700 /tmp/walkthrough
[[ -z "${WALKTHROUGH_RECEIPT:-}" || "${WALKTHROUGH_TRANSCRIPT:-}" =~ ^(words|tag|language)$ ]]
[[ "${WALKTHROUGH_PRECISE_TIMES:-0}" != 1 ]] || touch /tmp/walkthrough/precise-times
[[ "${WALKTHROUGH_KILL_MEDIA_ON_END:-0}" != 1 ]] || touch /tmp/walkthrough/kill-media-on-end
[[ "${WALKTHROUGH_B02_ON_DEMAND_GUARD:-0}" != 1 ]] || touch /tmp/walkthrough/b02-on-demand-guard
[[ "${WALKTHROUGH_C01_CONFIRM_TAIL:-0}" != 1 ]] || touch /tmp/walkthrough/c01-confirm-tail
TSX_TSCONFIG_PATH="$PWD/$folder/loader.json" \
  node --import tsx "$folder/walkthrough/stand-ins.mjs" >/tmp/walkthrough/stand-ins.log 2>&1 &
stand_ins=$!
trap 'kill "$stand_ins" 2>/dev/null || true' EXIT
until [[ -e /tmp/walkthrough/ready ]]; do
  kill -0 "$stand_ins" || { cat /tmp/walkthrough/stand-ins.log >&2; exit 1; }
  sleep 0.2
done
bash "$folder/entry.sh"
