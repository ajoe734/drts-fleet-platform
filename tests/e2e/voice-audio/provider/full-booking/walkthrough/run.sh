#!/usr/bin/env bash
# Walk both calls through the paid job's image on this machine: no network, no
# provider, no cost. Usage: run.sh NEW_EVIDENCE_DIRECTORY [IMAGE]
# Without IMAGE the job's image is built first. The images stay until
# `docker image rm`. The container and its database are always removed.
set -Eeuo pipefail
umask 077
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
evidence=$1
image=${2:-}
mkdir -- "$evidence"
sha=$(git -C "$root" rev-parse HEAD)
if [[ -z "$image" ]]; then
  image=drts-voice-full-booking:$sha
  timeout 1800 docker build --progress plain --tag "$image" \
    --file "$here/../Containerfile" "$root" >"$evidence/image-build.log" 2>&1
fi
docker build --quiet --tag "$image-walkthrough" --build-arg "BASE=$image" - \
  <"$here/Containerfile" >"$evidence/image-id.txt"

# The paid job's own limits, arguments and spend figures.
run_id=$(date +%s)
name=voice-booking-walkthrough-$run_id
trap 'docker rm --force --volumes "$name" >/dev/null 2>&1 || true' EXIT
status=0
timeout --kill-after 10s 900s docker run --name "$name" --init \
  --network none --cpus 2 --memory 4g --pids-limit 1024 \
  --cap-drop ALL --security-opt no-new-privileges \
  --env PROJECT=drts-dev-devcc-20260825 --env REGION=us-central1 \
  --env RUNTIME_SA=walkthrough@drts-dev-devcc-20260825.iam.gserviceaccount.com \
  --env "CANDIDATE_SHA=$sha" --env "RUN_ID=$run_id" --env RUN_NUMBER=28 \
  --env RUN_ATTEMPT=1 --env "PRIOR_MICROS=${PRIOR_MICROS:-0}" \
  --env "CLOUD_RUN_JOB=voice-booking-$run_id" --env CLOUD_RUN_TASK_ATTEMPT=0 \
  --env CLOUD_RUN_TASK_COUNT=1 --env CLOUD_RUN_TASK_INDEX=0 \
  "$image-walkthrough" >"$evidence/receipt.json" 2>"$evidence/stderr.log" ||
  status=$?
docker cp --quiet "$name:/tmp/walkthrough/gemini.jsonl" "$evidence/" || true
docker cp --quiet "$name:/tmp/walkthrough/stand-ins.log" "$evidence/" || true
echo "sha=$sha dirty=$(git -C "$root" status --porcelain | wc -l) image=$image exit=$status" |
  tee "$evidence/result.txt"
exit "$status"
