#!/bin/bash
# Only the privacy-checked receipt may reach the job log.
set -euo pipefail
exec 3>&1
exec >/dev/null 2>&1
umask 077
folder=tests/e2e/voice-audio/provider/full-booking
export TSX_TSCONFIG_PATH="$PWD/$folder/loader.json"
exec node "$folder/supervise.mjs"
