#!/usr/bin/env bash
# Prepares what isolated-check.mjs needs and calls it: the committed candidate in
# a private clone, its API and Worker images in a registry on this host, and a
# container with PostgreSQL and only a loopback interface. The stage containers
# join that container's network. See README.md, "Isolated wiring".
set -Eeuo pipefail
export LC_ALL=C
umask 077

if (( $# < 3 || $# > 4 )); then
  echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE BUILD_DIRECTORY [BUILDX_BUILDER]" >&2
  exit 2
fi
concurrent=${VOICE_COMPOSE_LOCAL_CONCURRENT:-0}
case "$concurrent" in
  0) total_limit=900s ;;
  # Allow for two more CLI invocations, including five fresh migrations.
  # No per-stage, speech or call deadline changes.
  1) total_limit=2100s ;;
  *) echo "Invalid local concurrent diagnostic selection." >&2; exit 2 ;;
esac
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
voice=tests/e2e/voice-audio
evidence=$1
package=$(realpath -e -- "$2")
build=$3
builder=${4:-}
root=$(git -C "$here" rev-parse --show-toplevel)
if [[ -n $(git -C "$root" status --porcelain) ]]; then
  echo "Commit the candidate before running it." >&2
  exit 2
fi
# Check the same read-only transport module mounted in the Worker before
# building images or provisioning databases. Never route by socket order.
if [[ $concurrent == 1 ]]; then
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const provider = await import(pathToFileURL(process.argv[1]));
    if (typeof provider.isolatedSessionTransport !== "function") {
      console.error("Concurrent calls require isolatedSessionTransport in provider-stage.mjs.");
      process.exitCode = 2;
    }
  ' "$here/provider-stage.mjs"
fi
# 20 GiB must stay free on the development VM. The build needs up to 6 GiB for a while.
if (( $(df -BM --output=avail / | tail -n 1 | tr -dc 0-9) < 26 * 1024 )); then
  echo "Less than 26 GiB is free on /." >&2
  exit 2
fi
python3 -B "$here/../asterisk/isolated/verify_pbx.py" "$package" >/dev/null
sha=$(git -C "$root" rev-parse HEAD)
git_dir=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
mkdir -m 700 -- "$evidence"
evidence=$(realpath -- "$evidence")
mkdir -- "$evidence/logs"
work=$(mktemp -d)

# Everything this run creates carries its name, and only that is removed again.
run=drts-voice-compose-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
network=
images=()
own_builder=
stage_containers() {
  [[ -n $network ]] || return 0
  local id
  for id in $(docker container ls --all --quiet --filter label=drts.voice-e2e.stage); do
    # One that belongs to another run can be gone by now.
    if [[ $(docker container inspect --format '{{.HostConfig.NetworkMode}}' "$id" 2>/dev/null) == "$network" ]]; then
      echo "$id"
    fi
  done
}
remove_builder() {
  [[ -n $own_builder ]] || return 0
  # Deleting a large cache can take longer than one attempt waits.
  for _ in 1 2 3 4 5 6; do
    docker buildx rm "$own_builder" >>"$evidence/builder.log" 2>&1 || true
    if ! docker buildx inspect "$own_builder" >/dev/null 2>&1; then
      own_builder=
      return 0
    fi
    sleep 5
  done
  echo "The builder $own_builder could not be removed. See builder.log." >&2
  return 1
}
left_behind() {
  docker container ls --all --filter "name=$run" --format 'container {{.Names}}'
  docker volume ls --filter "name=$run" --format 'volume {{.Name}}'
  stage_containers | sed 's/^/stage container /'
  if [[ -n $own_builder ]]; then echo "builder $own_builder"; fi
  for image in "${images[@]}"; do docker image ls --quiet "$image" | sed 's/^/image /'; done
  if [[ -e $work ]]; then echo "directory $work"; fi
}
clean_up() {
  status=$?
  trap - EXIT ERR
  set +e
  for id in $(stage_containers); do docker rm --force --volumes "$id" >/dev/null; done
  docker rm --force --volumes "$run" "$run-registry" >/dev/null 2>&1
  if (( ${#images[@]} )); then docker image rm --force "${images[@]}" >/dev/null 2>&1; fi
  remove_builder
  # An interrupted removal of the builder can leave its cache.
  docker volume rm "buildx_buildkit_${run}-builder0_state" >/dev/null 2>&1
  rm -rf -- "$work"
  left_behind >"$evidence/left-behind.txt"
  if [[ -s $evidence/left-behind.txt ]]; then
    echo "This run left something behind. See left-behind.txt." >&2
    if (( status == 0 )); then status=1; fi
  fi
  (cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
  exit "$status"
}
trap 'echo "run-isolated.sh failed in line $LINENO." >&2' ERR
trap clean_up EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Docker can lose the ID lookup if another build moves the last local
# tag between stages. Keep our own reference and launch by ID throughout.
pin_runner() {
  runner_image=$(docker image inspect --format '{{.Id}}' "$1")
  [[ "$runner_image" =~ ^sha256:[0-9a-f]{64}$ ]]
  images+=("$run-pbx:isolated")
  docker image tag "$runner_image" "$run-pbx:isolated"
  printf '%s\n' "$runner_image" >"$evidence/runner-image-id.txt"
}
if [[ -n ${VOICE_COMPOSE_RUNNER_ID:-} ]]; then
  [[ "$VOICE_COMPOSE_RUNNER_ID" =~ ^sha256:[0-9a-f]{64}$ ]]
  pin_runner "$VOICE_COMPOSE_RUNNER_ID"
fi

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
(
  cd -- "$build"
  pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --filter . --filter '@drts/api...'
  # What database.ts loads. The API itself runs from its image.
  pnpm --filter '@drts/api^...' run build
) >"$evidence/build.log" 2>&1

docker run --detach --name "$run-registry" --publish 127.0.0.1::5000 registry:2 >/dev/null
registry=$(docker port "$run-registry" 5000/tcp | head -n 1)
if [[ $registry != 127.0.0.1:* ]]; then
  echo "The registry must listen on loopback only." >&2
  exit 1
fi
if [[ -z $builder ]]; then
  own_builder=$run-builder
  builder=$own_builder
  # The host's network, or the build could not reach the registry on loopback.
  docker buildx create --name "$builder" --driver docker-container --driver-opt network=host >/dev/null
fi
build_image() {
  # Preserve private evidence and checkout modes. A context copied from a
  # 077 checkout leaves package.json root-only in pnpm deploy. Build just
  # the committed inputs, with normal source modes inside the tar stream.
  git -C "$build" -c tar.umask=0022 archive --format=tar "$sha" -- \
    .dockerignore package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json \
    tsconfig.base.json patches packages "apps/$1" |
    docker buildx build --builder "$builder" --provenance=false --sbom=false --progress plain \
    --label "org.opencontainers.image.revision=$sha" --file "apps/$1/Dockerfile" \
    --tag "$registry/drts-$1:$sha" --push --metadata-file "$work/$1.json" - \
    >"$evidence/image-$1.log" 2>&1
}
# The Docker driver also creates tags while pushing. Track them before
# the first build so an interrupted second build leaves neither tag.
images+=("$registry/drts-api:$sha" "$registry/drts-voice-media-worker:$sha")
build_image voice-media-worker
# One after the other, so that both caches are never on the disk together.
if [[ -n $own_builder ]]; then
  docker buildx prune --builder "$builder" --all --force >"$evidence/builder.log" 2>&1
fi
build_image api
reference() {
  python3 -c '
import json, sys
print(sys.argv[2] + "@" + json.load(open(sys.argv[1]))["containerimage.digest"])
' "$work/$1.json" "$registry/drts-$1"
}
api_image=$(reference api)
worker_image=$(reference voice-media-worker)
images+=("$api_image" "$worker_image")
remove_builder
for image in "$api_image" "$worker_image"; do
  docker pull --quiet "$image" >/dev/null
  # Fail before migrating if the runtime user cannot load workspace packages.
  docker run --rm --network none --cap-drop ALL --read-only --user "$(id -u):$(id -g)" \
    "$image" node -e 'require.resolve("@drts/contracts")'
done

# The same two images as asterisk/isolated/run-isolated.sh.
if [[ -z ${VOICE_COMPOSE_RUNNER_ID:-} ]]; then
docker build --quiet --tag drts-sip-ua-spike:local - \
  <"$here/../sip-ua-spike/Dockerfile.isolated-tools" >"$evidence/spike-image-id.txt"
docker build --quiet --tag drts-voice-asterisk:local --build-arg "RUN_UID=$(id -u)" - \
  >"$work/runner-id" <<'DOCKERFILE'
FROM drts-sip-ua-spike:local
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-16 postgresql-16-postgis-3
ARG RUN_UID
RUN getent passwd "$RUN_UID" || useradd --uid "$RUN_UID" runner
DOCKERFILE
  pin_runner "$(cat "$work/runner-id")"
fi
mkdir -- "$work/pbx-work"
socket=/var/run/docker.sock
runner=$(docker run --detach --init --name "$run" --network none --read-only \
  --cap-drop ALL --cap-add NET_RAW --user "$(id -u):$(id -g)" \
  --group-add "$(stat -c %g "$socket")" --cpus 4 --memory 4g --pids-limit 1024 \
  --tmpfs "/pg:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=2g" --tmpfs /tmp \
  --env HOME=/tmp --env NODE_NO_WARNINGS=1 \
  --volume "$build:/repo:ro" --volume "$package:/drts-pbx.tar.gz:ro" \
  --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
  --volume "$(realpath -- "$(command -v docker)"):/usr/local/bin/docker:ro" \
  --volume "$socket:$socket" --volume "$work/pbx-work:/work" --volume "$evidence:/evidence" \
  "$runner_image" sleep infinity)
network=container:$runner

# The time limit runs inside: once it ends, the clean-up above removes the rest.
# shellcheck disable=SC2016
docker exec \
  --env VOICE_ISOLATED_CANDIDATE_SHA="$sha" \
  --env VOICE_COMPOSE_API_IMAGE="$api_image" \
  --env VOICE_COMPOSE_WORKER_IMAGE="$worker_image" \
  --env VOICE_COMPOSE_PBX_IMAGE="$runner_image" \
  --env VOICE_COMPOSE_PBX_PACKAGE=/drts-pbx.tar.gz \
  --env VOICE_COMPOSE_NETWORK="$network" \
  --env VOICE_COMPOSE_SOURCE="$build/$voice" \
  --env VOICE_COMPOSE_WORK=/work \
  --env VOICE_COMPOSE_WORK_SOURCE="$work/pbx-work" \
  --env VOICE_COMPOSE_LOCAL_CONCURRENT="$concurrent" \
  --env VOICE_COMPOSE_LOGS=/evidence/logs \
  "$run" timeout -k 5s "$total_limit" bash -euo pipefail -c '
    if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
      echo "Expected a namespace with only loopback and no route." >&2
      exit 1
    fi
    cd /repo
    export PATH=/usr/lib/postgresql/16/bin:$PATH
    od -An -N24 -tx1 /dev/urandom | tr -d " \n" >/pg/password
    initdb --pgdata=/pg/data --username=postgres --auth=scram-sha-256 --pwfile=/pg/password \
      --encoding=UTF8 >/evidence/postgres.log
    # pg_ctl hands the options to a shell, so they must stay on one line.
    pg_ctl --pgdata=/pg/data --log=/evidence/postgres.log --wait --options="\
      -c listen_addresses=127.0.0.1 -c unix_socket_directories=/pg \
      -c fsync=off -c full_page_writes=off -c synchronous_commit=off" start >/dev/null
    PGPASSWORD=$(cat /pg/password) createdb --host=127.0.0.1 --username=postgres voice_audio_control
    status=0
    VOICE_AUDIO_HOSTED_PG=1 \
      VOICE_AUDIO_PG_CONTROL_URL="postgresql://postgres:$(cat /pg/password)@127.0.0.1:5432/voice_audio_control" \
      node "$1/compose/isolated-check.mjs" /evidence || status=$?
    pg_ctl --pgdata=/pg/data --mode=fast --wait stop >/dev/null
    if [[ -n $(ss -Hnlut) ]]; then
      echo "Listening sockets remain after PostgreSQL stopped." >&2
      exit 1
    fi
    exit "$status"
  ' bash "$voice" || status=$?
status=${status:-0}
if [[ -n $(stage_containers) ]]; then
  echo "A stage container remains." >&2
  status=1
fi
if [[ -n $(ls -A "$work/pbx-work") ]]; then
  echo "A staged PBX remains." >&2
  status=1
fi
exit "$status"
