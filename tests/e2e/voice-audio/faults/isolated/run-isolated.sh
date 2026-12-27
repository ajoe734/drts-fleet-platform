#!/usr/bin/env bash
# Run the fault calls of run.mjs in containers that have only loopback, with the committed
# candidate's own Worker and API. Building the images and the candidate is the only step with
# network access. BUILD_DIRECTORY is a private clone that later runs reuse. Without case names
# all cases run, two groups at a time: more would make the packets themselves late. Raw evidence
# stays in the evidence directory.
set -Eeuo pipefail
export LC_ALL=C
umask 077

if (( $# < 3 )); then
  echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE BUILD_DIRECTORY [CASE ...]" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
evidence=$1
package=$(realpath -e -- "$2")
build=$3
shift 3
# Each call is also judged with the observations of the next one, so a group needs two faults.
groups=("booked hangup barge_in" "late_confirmation provider_disconnect echo"
  "api_timeout worker_restart" "rtp_loss rtp_jitter rtp_reorder")
if (( $# )); then groups=("$*"); fi

root=$(git -C "$here" rev-parse --show-toplevel)
if [[ -n $(git -C "$root" status --porcelain) ]]; then
  echo "Commit the candidate before running it." >&2
  exit 2
fi
python3 -B "$here/../../asterisk/isolated/verify_pbx.py" "$package"
sha=$(git -C "$root" rev-parse HEAD)
git_dir=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
mkdir -m 700 -- "$evidence"
evidence=$(realpath -- "$evidence")

if [[ ! -e $build ]]; then
  git clone --quiet --shared --no-checkout -- "$git_dir" "$build"
fi
build=$(realpath -- "$build")
git -C "$build" fetch --quiet origin "$sha"
git -C "$build" -c advice.detachedHead=false checkout --quiet "$sha"
if [[ -n $(git -C "$build" status --porcelain) ]]; then
  echo "The build directory has changes of its own." >&2
  exit 2
fi
# Rebuild only when something the build reads has changed.
key=$(git -C "$build" rev-parse "$sha":{apps/api,apps/voice-media-worker,packages,package.json,pnpm-lock.yaml} | sha256sum | cut -d ' ' -f 1)
key_file=$build/.git/voice-isolated-build
if [[ $(cat -- "$key_file" 2>/dev/null) != "$key" ]]; then
  rm -f -- "$key_file"
  (
    cd -- "$build"
    rm -rf -- apps/{api,voice-media-worker}/{dist,tsconfig.tsbuildinfo} packages/*/{dist,tsconfig.tsbuildinfo}
    pnpm install --frozen-lockfile --prefer-offline --ignore-scripts \
      --filter . --filter '@drts/api...' --filter '@drts/voice-media-worker...'
    pnpm --filter @drts/api build
    pnpm --filter @drts/voice-media-worker build
  ) >"$evidence/build.log" 2>&1
  echo "$key" >"$key_file"
fi

docker build --quiet --tag drts-sip-ua-spike:local - \
  <"$here/../../sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/spike-image-id.txt"
# initdb needs an account for the user the container runs as. tc delays and reorders packets.
docker build --quiet --tag drts-voice-fault:local --build-arg "RUN_UID=$(id -u)" - \
  >"$evidence/image-id.txt" <<'DOCKERFILE'
FROM drts-sip-ua-spike:local
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-16 postgresql-16-postgis-3 \
  && setcap cap_net_admin+ep /usr/sbin/tc
ARG RUN_UID
RUN getent passwd "$RUN_UID" || useradd --uid "$RUN_UID" runner
DOCKERFILE

name=drts-voice-fault-$$
host_before=$(tc qdisc show dev lo)
node=$(realpath -- "$(command -v node)")

# The timeout runs inside: when it ends, the container's init exits and takes every process along.
run_group() {
  local container=$1 out=$2
  shift 2
  mkdir -m 700 -- "$out"
  # shellcheck disable=SC2016
  docker run --rm --init --name "$container" --network none --read-only \
    --cap-drop ALL --cap-add NET_RAW --cap-add NET_ADMIN --user "$(id -u):$(id -g)" \
    --cpus 4 --memory 4g --pids-limit 1024 \
    --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=2g" --tmpfs /tmp \
    --env HOME=/work --env NODE_NO_WARNINGS=1 --env "VOICE_ISOLATED_CANDIDATE_SHA=$sha" \
    --volume "$build:/repo:ro" --volume "$package:/drts-pbx.tar.gz:ro" \
    --volume "$node:/usr/local/bin/node:ro" --volume "$out:/evidence" \
    drts-voice-fault:local timeout -k 5s 600s bash -euo pipefail -c '
      if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
        echo "Expected a namespace with only loopback and no route." >&2
        exit 1
      fi
      cd /repo
      export PATH=/usr/lib/postgresql/16/bin:$PATH
      network() { nft list ruleset; tc qdisc show; }
      before=$(network)
      initdb --pgdata=/work/pg --username=postgres --auth=trust --encoding=UTF8 >/evidence/postgres.log
      # pg_ctl hands the options to a shell, so they must stay on one line.
      pg_ctl --pgdata=/work/pg --log=/evidence/postgres.log --wait --options="\
        -c listen_addresses=127.0.0.1 -c unix_socket_directories=/work \
        -c fsync=off -c full_page_writes=off -c synchronous_commit=off" start >/dev/null
      createdb --host=127.0.0.1 --username=postgres voice_audio_control
      isolated=tests/e2e/voice-audio/faults/isolated
      status=0
      VOICE_AUDIO_HOSTED_PG=1 \
        VOICE_AUDIO_PG_CONTROL_URL=postgresql://postgres@127.0.0.1:5432/voice_audio_control \
        TSX_TSCONFIG_PATH="$isolated/tsconfig.json" \
        node "$isolated/run.mjs" /evidence /work /drts-pbx.tar.gz "$@" || status=$?
      pg_ctl --pgdata=/work/pg --mode=fast --wait stop >/dev/null
      if [[ -n $(ss -Hnlut) ]]; then
        echo "Listening sockets remain after PostgreSQL stopped." >&2
        status=1
      fi
      if [[ $(network) != "$before" ]]; then
        echo "The rules and queues of the network were not restored." >&2
        status=1
      fi
      exit "$status"
    ' bash "$@" >"$out/run.log" 2>&1
}

failed=0
for at in "${!groups[@]}"; do
  read -ra cases <<<"${groups[at]}"
  if (( at >= 2 )); then wait -n || failed=1; fi
  run_group "$name-$at" "$evidence/group-$((at + 1))" "${cases[@]}" &
done
for at in "${!groups[@]}"; do
  (( at < 2 )) || continue
  wait -n || failed=1
done
for at in "${!groups[@]}"; do
  echo "== ${groups[at]}"
  tail -n 40 -- "$evidence/group-$((at + 1))/run.log"
done
if [[ -n $(docker ps --all --quiet --filter "name=$name") ]]; then
  echo "A container is still there." >&2
  failed=1
fi
if [[ $(tc qdisc show dev lo) != "$host_before" ]]; then
  echo "The loopback of the host has changed." >&2
  failed=1
fi
(cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
if (( failed )); then
  echo "The isolated fault run failed for $sha." >&2
  exit 1
fi
echo "The isolated fault run passed for $sha"
