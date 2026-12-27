#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

ua=
case "$#:${1-}" in
  3:baseline | 3:no-return) ;;
  4:sipp | 4:baresip) ua=$1 ;;
  *)
    echo "Usage: $0 {baseline|no-return} NEW_PRIVATE_RUN_DIRECTORY PBX_PACKAGE" >&2
    echo "       $0 {sipp|baresip} NEW_PRIVATE_RUN_DIRECTORY PBX_PACKAGE COMPARISON_DIRECTORY" >&2
    exit 2
    ;;
esac
mode=$1
run_dir=$2
package=$3
compare_dir=${4-}
: "${VOICE_SPIKE_ARI_PASSWORD:?Missing isolated ARI test credential}"
: "${VOICE_SPIKE_CANDIDATE_SHA:?Missing authorized full candidate SHA}"
: "${VOICE_SPIKE_PBX_PACKAGE_SHA256:?Missing approved PBX package SHA-256}"
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
head=$(git -C "$script_dir" rev-parse HEAD)
if [[ $head != "$VOICE_SPIKE_CANDIDATE_SHA" || -n $(git -C "$script_dir" status --porcelain -- .) ]]; then
  echo "The authorized candidate SHA must match a clean spike checkout." >&2
  exit 2
fi
pin=$(PYTHONPATH="$script_dir" python3 -BP -c '
from verify_capture import PINNED_PBX_PACKAGE as pin
print(pin.archive_bytes, pin.archive_sha256)
')
read -r pinned_bytes pinned_sha256 <<<"$pin"
if [[ $VOICE_SPIKE_PBX_PACKAGE_SHA256 != "$pinned_sha256" ]]; then
  echo "VOICE_SPIKE_PBX_PACKAGE_SHA256 must match the pinned PBX package SHA-256." >&2
  exit 2
fi
if [[ ! -f $package || ! -r $package ]]; then
  echo "The PBX package must be a readable regular file." >&2
  exit 2
fi
package_bytes=$(wc -c <"$package" | tr -d '[:space:]')
package_sha256=$(sha256sum <"$package" | cut -d ' ' -f 1)
if [[ $package_bytes != "$pinned_bytes" || $package_sha256 != "$VOICE_SPIKE_PBX_PACKAGE_SHA256" ]]; then
  echo "The PBX package must match the pinned archive size and approved SHA-256." >&2
  exit 2
fi
for tool in tcpdump tshark python3; do
  command -v "$tool" >/dev/null
done
python3 -B "$script_dir/verify_capture.py" "$run_dir" --candidate-sha "$head" \
  --pbx-package "$package" --preflight-package-only
if [[ -n $ua ]]; then
  python3 -B "$script_dir/comparison_inputs.py" validate "$compare_dir"
  # validate pins every argument to a form without whitespace, so one per line is exact.
  ua_plan=$(PYTHONPATH="$script_dir" python3 -BP -c '
import sys
from pathlib import Path
from evidence_json import load_evidence

manifest = load_evidence(Path(sys.argv[1], "comparison-manifest.json"))
schedule = manifest["sipp"]["media_schedule"]
print(*(schedule[key] / 1000 for key in ("between_pause_ms", "post_interrupt_pause_ms", "bye_drain_ms")))
print(*manifest[sys.argv[2]]["command"], sep="\n")
' "$compare_dir" "$ua")
  {
    read -r first_pause interrupt_pause bye_drain
    mapfile -t ua_command
  } <<<"$ua_plan"
  for tool in "${ua_command[0]}" ss; do
    if ! command -v "$tool" >/dev/null; then
      echo "Missing runner tool: $tool" >&2
      exit 1
    fi
  done
fi
mkdir -m 700 -- "$run_dir"

if [[ -n $ua ]]; then
  # SIPp 3.8.0 answers -v and exits 99. baresip 4.14.0 has no version flag: it prints its
  # banner before the -h text and exits 254. run_report.py decides from the saved output.
  version_flag=-v
  if [[ $ua == baresip ]]; then
    version_flag=-h
  fi
  timeout -k 2s 5s "${ua_command[0]}" "$version_flag" \
    </dev/null >"$run_dir/ua-version.txt" 2>&1 || true
fi

capture_pid=
peer_pid=
ua_pid=
cleanup() {
  if [[ -n $ua_pid ]]; then
    kill -TERM "$ua_pid" 2>/dev/null || true
    wait "$ua_pid" 2>/dev/null || true
    kill -KILL -- "-$ua_pid" 2>/dev/null || true
  fi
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

# Without immediate mode, the kernel holds up to a second of packets that TERM discards, and
# tcpdump does not count them as dropped. Immediate mode needs a larger buffer to survive bursts.
tcpdump -n -U --immediate-mode -B 32768 -s 0 -i lo -w "$run_dir/sip-rtp.pcap" \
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
if [[ -n $ua ]]; then
  # baresip polls stdin with epoll, which refuses regular files and /dev/null.
  mkfifo "$run_dir/ua-control"
  exec 3<>"$run_dir/ua-control"
  rm -- "$run_dir/ua-control"
  timeout -k 2s 23s "${ua_command[@]}" <&3 3>&- >"$run_dir/ua.log" 2>&1 &
  ua_pid=$!
  if [[ $ua == baresip ]]; then
    # The control file fixes the order. The pauses are the SIPp scenario's, counted from the
    # established call, so both UAs play on the same timer and neither reacts to the return leg.
    while IFS= read -r control; do
      case $control in
        /ausrc\ *)
          until grep -q 'Call established: ' "$run_dir/ua.log" || ! kill -0 "$ua_pid" 2>/dev/null; do
            sleep 0.02
          done
          sleep "$first_pause"
          ;;
        /hangup) sleep "$interrupt_pause" ;;
        /quit) sleep "$bye_drain" ;;
      esac
      kill -0 "$ua_pid" 2>/dev/null || break
      printf '%s %s\n' "$EPOCHREALTIME" "$control" >>"$run_dir/ua-control.log"
      printf '%s\n' "$control" >&3
    done < <(grep -Ev '^(#|$)' "$compare_dir/baresip/control-sequence.txt")
  fi
  wait "$ua_pid" || caller_status=$?
  exec 3>&-
  # timeout leads its own process group, so whatever is still in it outlived the UA.
  if kill -KILL -- "-$ua_pid" 2>/dev/null; then
    echo "The UA left a process running." >&2
    caller_status=1
  fi
  ua_pid=
  if ! sockets=$(ss -Hnua 'sport = :15061 or sport = :15062 or sport = :16000 or sport = :16001') ||
      [[ -n $sockets ]]; then
    echo "The UA's UDP ports are not confirmed free." >&2
    caller_status=1
  fi
  # Keep UA output with its run. The other UA needs the same comparison directory without any.
  mkdir "$run_dir/ua-output"
  shopt -s nullglob dotglob
  outputs=("$compare_dir"/sipp/sipp-messages*.log "$compare_dir"/baresip/capture/*)
  shopt -u nullglob dotglob
  if (( ${#outputs[@]} )); then
    mv -t "$run_dir/ua-output" -- "${outputs[@]}" || caller_status=1
  fi
else
  timeout -k 2s 23s python3 -B "$script_dir/caller.py" "$run_dir" \
    >"$run_dir/caller.log" 2>&1 || caller_status=$?
fi
peer_status=0
wait "$peer_pid" || peer_status=$?
peer_pid=
kill -TERM "$capture_pid"
capture_status=0
wait "$capture_pid" || capture_status=$?
capture_pid=
printf '%s\n' "caller_status=$caller_status" "peer_status=$peer_status" \
  "capture_status=$capture_status" >"$run_dir/exit-status.txt"
(( capture_status == 0 ))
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
if [[ -n $ua ]]; then
  python3 -B "$script_dir/run_report.py" "$run_dir" --ua "$ua" --candidate-sha "$head"
else
  python3 -B "$script_dir/verify_capture.py" "$run_dir" \
    --candidate-sha "$head" --pbx-package "$package"
fi
