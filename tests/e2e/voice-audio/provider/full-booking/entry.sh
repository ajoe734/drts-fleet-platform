#!/bin/bash
# Only the privacy-checked receipt may reach the job log.
set -euo pipefail
exec 3>&1
exec >/dev/null 2>&1
umask 077
[[ "${CLOUD_RUN_JOB:-}" == "voice-booking-${RUN_ID:?}" && "${CLOUD_RUN_TASK_ATTEMPT:-}" == 0 ]] || exit 1
dir="$(mktemp -d)"
stage=postgres
finish() {
  rc=$?
  trap - EXIT
  if [[ "$stage" != postgres ]]; then
    pg_ctl -D "$dir/data" -m fast -w stop || rc=1
  fi
  rm -rf -- "$dir"
  if [[ "$rc" != 0 ]]; then
    printf '{"sim_channel":"full_booking_exit","stage":"%s"}\n' "$stage" >&3
  fi
  exit "$rc"
}
trap finish EXIT
node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))' > "$dir/password"
initdb -D "$dir/data" -U postgres --locale=C -E UTF8 --auth-local=trust --auth-host=scram-sha-256 --pwfile="$dir/password"
pg_ctl -D "$dir/data" -o "-k $dir -h 127.0.0.1 -p 15432 -c shared_buffers=32MB -c max_connections=48" -w start
stage=harness
createdb -h "$dir" -p 15432 -U postgres voice_audio_control
export VOICE_AUDIO_HOSTED_PG=1
export VOICE_AUDIO_PG_CONTROL_URL="postgresql://postgres:$(cat "$dir/password")@127.0.0.1:15432/voice_audio_control"
folder=tests/e2e/voice-audio/provider/full-booking
export TSX_TSCONFIG_PATH="$PWD/$folder/loader.json"
node --import tsx "$folder/run.mjs"
stage=cleanup
