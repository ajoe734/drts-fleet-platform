#!/usr/bin/env bash
# Build the PBX package twice with voice-pbx-release-build, check both and require identical
# archives. The host's toolchain moves with its updates, and build.py refuses versions other than
# those in inputs.lock.json, so the locked versions are installed in an image from an Ubuntu
# snapshot. Only that image build uses the network. No PBX is started here.
set -Eeuo pipefail
export LC_ALL=C
umask 077

if (( $# != 6 )); then
  echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY ASTERISK_ARCHIVE PJPROJECT_ARCHIVE LIBSRTP_ARCHIVE SYSROOT PKG_CONFIG_WRAPPER" >&2
  exit 2
fi
root=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
git_dir=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
tool=$root/operations/verification/voice-pbx-release-build
if [[ -n $(git -C "$root" status --porcelain -- "$tool" infra/gcp/voice-pbx) ]]; then
  echo "Commit the build tool and its sources before building." >&2
  exit 2
fi
mkdir -m 700 -- "$1"
evidence=$(realpath -- "$1")
shift
inputs=()
mounts=()
for input in "$@"; do
  input=$(realpath -e -- "$input")
  inputs+=("$input")
  mounts+=(--volume "$input:$input:ro")
done

packages=$(python3 -I -c '
import json, sys
print(*("=".join(item) for item in json.load(open(sys.argv[1]))["hostPackages"].items()))
' "$tool/inputs.lock.json")
docker build --quiet --tag drts-voice-pbx-build:local --build-arg "PACKAGES=$packages" - \
  >"$evidence/image-id.txt" <<'DOCKERFILE'
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates
RUN sed -i -E "s#^URIs: .*#URIs: https://snapshot.ubuntu.com/ubuntu/20261213T000000Z/#" \
    /etc/apt/sources.list.d/ubuntu.sources && apt-get update
ARG PACKAGES
RUN apt-get install -y --no-install-recommends $PACKAGES gcc g++ \
    bzip2 file git patch perl python3 wget xz-utils zlib1g-dev libbsd0 libcrypt1 libicu74 libxml2
DOCKERFILE

docker run --rm --init --name "drts-voice-pbx-build-$$" --network none --read-only \
  --cap-drop ALL --user "$(id -u):$(id -g)" --cpus 4 --memory 4g --pids-limit 1024 \
  --tmpfs /tmp:exec --env HOME=/tmp \
  --volume "$git_dir:$git_dir:ro" --volume "$root:$root:ro" "${mounts[@]}" \
  --volume "$evidence:$evidence" --workdir "$root" \
  drts-voice-pbx-build:local timeout -k 10s 3600s bash -euo pipefail -c '
    tool=$1 evidence=$2
    build() {
      python3 -B "$tool/build.py" --work "$evidence/build-$1" --asterisk-archive "$2" \
        --pjproject-archive "$3" --libsrtp-archive "$4" --sysroot "$5" --pkg-config "$6" \
        --jobs 2 >"$evidence/build-$1.log" 2>&1
    }
    build 1 "${@:3}" & first=$!
    build 2 "${@:3}" & second=$!
    status=0
    wait "$first" || status=$?
    wait "$second" || status=$?
    (( status == 0 )) || exit "$status"
    python3 -B "$tool/check.py" --build "$evidence/build-1" --output "$evidence/check-1"
    python3 -B "$tool/check.py" --build "$evidence/build-2" --output "$evidence/check-2" \
      --compare-package "$evidence/check-1/drts-pbx.tar.gz"
  ' bash "$tool" "$evidence" "${inputs[@]}"
# The logs, reports and packages stay. The two build trees are about 1.2 GB.
rm -rf -- "$evidence"/build-{1,2}/{source,snapshot,stage,download-cache,link-libs} "$evidence"/build-{1,2}/libsrtp-*
sha256sum "$evidence"/check-{1,2}/drts-pbx.tar.gz
