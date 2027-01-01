#!/usr/bin/env bash
# Walk both calls through the paid job's image on this machine: no network, no
# provider, no cost. Usage: run.sh NEW_EVIDENCE_DIRECTORY [BUILT_COMMIT]
# The job's image is built from this checkout, unless an earlier commit's image
# is named and only this harness changed since. The images stay until
# `docker image rm`. The container and its database are always removed.
# WALKTHROUGH_RECEIPT=<run id> replays a preserved receipt instead of the ideal
# calls. WALKTHROUGH_TRANSCRIPT says what the provider wrote for the answer:
# its words, the words with a non-speech tag, or another language.
set -Eeuo pipefail
umask 077
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
evidence=$1
built=${2:-$(git -C "$root" rev-parse HEAD)}
image=drts-voice-full-booking:$built
mkdir -- "$evidence"
sha=$(git -C "$root" rev-parse HEAD)
git -C "$root" diff --quiet "$built" -- \
  apps packages patches tools/voice-d2-live-provider \
  infra/migrations operations/database \
  package.json pnpm-lock.yaml pnpm-workspace.yaml \
  tests/e2e/voice-audio/api-db \
  tests/e2e/voice-audio/sip-to-llm-sim \
  tests/e2e/voice-audio/asterisk \
  tests/e2e/voice-audio/provider/worker-profile.ts \
  tests/e2e/voice-audio/provider/native-tool-events.ts \
  tests/e2e/voice-audio/provider/preflight.mjs
if (( $# < 2 )); then
  timeout 1800 docker build --progress plain --tag "$image" \
    --file "$here/../Containerfile" "$root" >"$evidence/image-build.log" 2>&1
fi
docker build --quiet --tag "$image-walkthrough" --build-arg "BASE=$image" \
  --file "$here/Containerfile" "$here/.." >"$evidence/image-id.txt"

# The paid job's own limits, arguments and spend figures. Cloud Run keeps files
# in memory too. On a busy disk the migrations alone can pass their 180 s limit.
run_id=$(date +%s)
name=voice-booking-walkthrough-$run_id
trap 'docker rm --force --volumes "$name" >/dev/null 2>&1 || true' EXIT
status=0
timeout --kill-after 10s 1800s docker run --name "$name" --init \
  --network none --cpus 2 --memory 4g --pids-limit 1024 \
  --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /ram:mode=1777,size=2g --env TMPDIR=/ram \
  --env PROJECT=drts-dev-devcc-20260825 --env REGION=us-central1 \
  --env RUNTIME_SA=walkthrough@drts-dev-devcc-20260825.iam.gserviceaccount.com \
  --env "CANDIDATE_SHA=$sha" --env "RUN_ID=$run_id" --env RUN_NUMBER=35 \
  --env RUN_ATTEMPT=1 --env "PRIOR_MICROS=${PRIOR_MICROS:-0}" \
  --env "WALKTHROUGH_PRECISE_TIMES=${WALKTHROUGH_PRECISE_TIMES:-0}" \
  --env "WALKTHROUGH_INTER_CALL_DELAY_MS=${WALKTHROUGH_INTER_CALL_DELAY_MS:-0}" \
  --env "WALKTHROUGH_KILL_MEDIA_ON_END=${WALKTHROUGH_KILL_MEDIA_ON_END:-0}" \
  --env "WALKTHROUGH_B02_ON_DEMAND_GUARD=${WALKTHROUGH_B02_ON_DEMAND_GUARD:-0}" \
  --env "WALKTHROUGH_C01_CONFIRM_TAIL=${WALKTHROUGH_C01_CONFIRM_TAIL:-0}" \
  --env "WALKTHROUGH_RECEIPT=${WALKTHROUGH_RECEIPT:-}" \
  --env "WALKTHROUGH_TRANSCRIPT=${WALKTHROUGH_TRANSCRIPT:-}" \
  --env "CLOUD_RUN_JOB=voice-booking-$run_id" --env CLOUD_RUN_TASK_ATTEMPT=0 \
  --env CLOUD_RUN_TASK_COUNT=1 --env CLOUD_RUN_TASK_INDEX=0 \
  "$image-walkthrough" >"$evidence/receipt.json" 2>"$evidence/stderr.log" ||
  status=$?
for file in gemini.jsonl dispatch.jsonl recording.jsonl refused.json refused.dump \
  call-1.dump call-2.dump call-3.dump stand-ins.log; do
  docker cp --quiet "$name:/tmp/walkthrough/$file" "$evidence/" 2>/dev/null || true
done
echo "sha=$sha dirty=$(git -C "$root" status --porcelain | wc -l) image=$image precise_times=${WALKTHROUGH_PRECISE_TIMES:-0} kill_media=${WALKTHROUGH_KILL_MEDIA_ON_END:-0} b02_on_demand_guard=${WALKTHROUGH_B02_ON_DEMAND_GUARD:-0} c01_confirm_tail=${WALKTHROUGH_C01_CONFIRM_TAIL:-0} exit=$status" |
  tee "$evidence/result.txt"
exit "$status"
