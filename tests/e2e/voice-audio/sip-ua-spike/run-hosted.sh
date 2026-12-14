#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

PINNED_PBX_PACKAGE_BYTES=18636049
PINNED_PBX_PACKAGE_SHA256=77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7

if [[ $# != 3 || ( $1 != baseline && $1 != no-return ) ]]; then
  echo "Usage: $0 {baseline|no-return} NEW_PRIVATE_RUN_DIRECTORY PBX_PACKAGE" >&2
  exit 2
fi
mode=$1
run_dir=$2
package=$3
: "${VOICE_SPIKE_ARI_PASSWORD:?Missing isolated ARI test credential}"
: "${VOICE_SPIKE_CANDIDATE_SHA:?Missing authorized full candidate SHA}"
: "${VOICE_SPIKE_PBX_PACKAGE_SHA256:?Missing approved PBX package SHA-256}"
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
head=$(git -C "$script_dir" rev-parse HEAD)
if [[ $head != "$VOICE_SPIKE_CANDIDATE_SHA" || -n $(git -C "$script_dir" status --porcelain -- .) ]]; then
  echo "The authorized candidate SHA must match a clean spike checkout." >&2
  exit 2
fi
if [[ $VOICE_SPIKE_PBX_PACKAGE_SHA256 != "$PINNED_PBX_PACKAGE_SHA256" ]]; then
  echo "VOICE_SPIKE_PBX_PACKAGE_SHA256 must match the pinned #3866 PBX package SHA-256." >&2
  exit 2
fi
if [[ ! -f $package || ! -r $package ]]; then
  echo "The PBX package must be a readable regular file." >&2
  exit 2
fi
package_bytes=$(wc -c <"$package" | tr -d '[:space:]')
package_sha256=$(sha256sum <"$package" | cut -d ' ' -f 1)
if [[ $package_bytes != "$PINNED_PBX_PACKAGE_BYTES" || $package_sha256 != "$VOICE_SPIKE_PBX_PACKAGE_SHA256" ]]; then
  echo "The PBX package must match the pinned #3866 archive size and approved SHA-256." >&2
  exit 2
fi
for tool in tcpdump tshark python3; do
  command -v "$tool" >/dev/null
done
python3 -B "$script_dir/verify_capture.py" "$run_dir" --candidate-sha "$head" \
  --pbx-package "$package" --preflight-package-only
mkdir -m 700 -- "$run_dir"

capture_pid=
peer_pid=
cleanup() {
  if [[ -n $capture_pid ]]; then
    kill -TERM "$capture_pid" 2>/dev/null || true
    wait "$capture_pid" 2>/dev/null || true
  fi
  if [[ -n $peer_pid ]]; then
    kill -TERM "$peer_pid" 2>/dev/null || true
    wait "$peer_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 1' TERM INT

tcpdump -n -U -s 0 -i lo -w "$run_dir/sip-rtp.pcap" \
  'ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)' \
  >"$run_dir/capture.log" 2>&1 &
capture_pid=$!
peer_options=()
if [[ $mode == no-return ]]; then
  peer_options+=(--no-return)
fi
timeout -k 2s 32s python3 -B "$script_dir/pbx_peer.py" "$run_dir" "${peer_options[@]}" \
  >"$run_dir/peer.log" 2>&1 &
peer_pid=$!

deadline=$((SECONDS + 8))
until [[ -f $run_dir/peer.ready ]] && grep -q 'listening on lo' "$run_dir/capture.log"; do
  if (( SECONDS >= deadline )) || ! kill -0 "$peer_pid" "$capture_pid" 2>/dev/null; then
    echo "The PBX peer or the private capture did not become ready." >&2
    exit 1
  fi
  sleep 0.1
done

caller_status=0
timeout -k 2s 23s python3 -B "$script_dir/caller.py" "$run_dir" \
  >"$run_dir/caller.log" 2>&1 || caller_status=$?
peer_status=0
wait "$peer_pid" || peer_status=$?
peer_pid=
kill -TERM "$capture_pid"
wait "$capture_pid"
capture_pid=
grep -q '^0 packets dropped by kernel' "$run_dir/capture.log"

if [[ $mode == no-return ]]; then
  if (( caller_status == 1 && peer_status == 0 )) &&
      grep -qx 'duplex media: timeout' "$run_dir/caller.log"; then
    echo "No-return control verified first caller WAV ingress and the expected duplex-media timeout."
    exit 0
  fi
  echo "No-return control failed outside the expected media check." >&2
  exit 1
fi

if (( caller_status || peer_status )); then
  echo "SIP caller or PBX peer failed. Inspect the controlled run directory." >&2
  exit 1
fi
python3 -B "$script_dir/verify_capture.py" "$run_dir" \
  --candidate-sha "$head" --pbx-package "$package"
