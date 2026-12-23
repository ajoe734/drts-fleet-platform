#!/usr/bin/env bash
# Start the pinned PBX and run every spike mode in one container that has only loopback.
# The image build is the only step with network access. Raw evidence stays in the given directory.
set -Eeuo pipefail
export LC_ALL=C
umask 077

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
spike=tests/e2e/voice-audio/sip-ua-spike

if [[ ${1-} != --inside ]]; then
  if [[ $# != 2 ]]; then
    echo "Usage: $0 NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE" >&2
    exit 2
  fi
  evidence=$1
  package=$(realpath -e -- "$2")
  head=$(git -C "$script_dir" rev-parse HEAD)
  if [[ -n $(git -C "$script_dir" status --porcelain -- .) ]]; then
    echo "Commit the candidate before running it." >&2
    exit 2
  fi
  git_dir=$(git -C "$script_dir" rev-parse --path-format=absolute --git-common-dir)
  mkdir -m 700 -- "$evidence"
  evidence=$(realpath -- "$evidence")
  image=drts-sip-ua-spike:local
  docker build --quiet --tag "$image" - <"$script_dir/Dockerfile.isolated-tools" >"$evidence/image-id.txt"
  # The timeout runs inside: when it ends, the container's init exits and takes every process along.
  exec docker run --rm --init --network none --read-only \
    --cap-drop ALL --cap-add NET_RAW --cap-add NET_ADMIN --user "$(id -u):$(id -g)" \
    --cpus 4 --memory 2g --pids-limit 512 \
    --tmpfs "/work:exec,mode=0700,uid=$(id -u),gid=$(id -g),size=1g" --tmpfs /tmp \
    --env HOME=/work --env "VOICE_SPIKE_CANDIDATE_SHA=$head" \
    --volume "$git_dir:/git:ro" --volume "$package:/drts-pbx.tar.gz:ro" \
    --volume "$(realpath -- "$(command -v node)"):/usr/local/bin/node:ro" \
    --volume "$evidence:/evidence" \
    "$image" timeout -k 5s 280s bash -euo pipefail -c '
      git init -q /work/src
      cd /work/src
      git sparse-checkout set tests/e2e/voice-audio infra/gcp/voice-pbx/lib
      git fetch -q --depth 1 file:///git "$VOICE_SPIKE_CANDIDATE_SHA"
      git -c advice.detachedHead=false checkout -q FETCH_HEAD
      exec "$1/run-isolated.sh" --inside
    ' bash "$spike"
fi

trap 'echo "Failed at line $LINENO: $BASH_COMMAND" >&2' ERR
cd -- "$script_dir/../../../.."
evidence=/evidence
package=/drts-pbx.tar.gz
stage=/work/pbx
candidate=$VOICE_SPIKE_CANDIDATE_SHA
VOICE_SPIKE_PBX_PACKAGE_SHA256=$(sha256sum <"$package" | cut -d ' ' -f 1)
VOICE_SPIKE_ARI_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
export VOICE_SPIKE_PBX_PACKAGE_SHA256 VOICE_SPIKE_ARI_PASSWORD

{ ip -o address; echo "routes:"; ip route; ip -6 route; } >"$evidence/network.txt"
if [[ $(ls /sys/class/net) != lo || -n $(ip route) ]]; then
  echo "Expected a namespace with only loopback and no route." >&2
  exit 1
fi
{
  python3 --version
  node --version
  python3 -c 'import pjsua2, importlib.metadata as m; e = pjsua2.Endpoint(); print("PJSUA2", e.libVersion().full); print("websockets", m.version("websockets"))'
  tcpdump --version
  nft --version
  tshark --version | head -n 1
  sha256sum /wheels/*.whl /usr/local/bin/{sipp,baresip}
} >"$evidence/tool-versions.txt" 2>&1

python3 -B "$spike/verify_capture.py" "$evidence" --candidate-sha "$candidate" \
  --pbx-package "$package" --preflight-package-only

asterisk() {
  LD_LIBRARY_PATH=$stage/opt/drts-pbx/lib timeout -k 2s "$1" \
    "$stage/opt/drts-pbx/sbin/asterisk" -C "$stage/etc/asterisk.conf" "${@:2}"
}
mkdir -m 700 "$stage"
tar -xzf "$package" -C "$stage"
node tests/e2e/voice-audio/sip-ua-preflight/apply-config.mjs "$stage" >"$evidence/pbx-config.json"
asterisk 270s -f </dev/null >"$evidence/pbx-console.log" 2>&1 &
pbx_pid=$!
deadline=$((SECONDS + 20))
until asterisk 5s -rx "core waitfullybooted" >"$evidence/pbx-boot.txt" 2>&1; do
  if (( SECONDS >= deadline )) || ! kill -0 "$pbx_pid" 2>/dev/null; then
    echo "The PBX did not finish booting." >&2
    exit 1
  fi
  sleep 0.2
done
asterisk 5s -rx "core show version" >"$evidence/pbx-version.txt"
asterisk 5s -rx "module show" >"$evidence/pbx-modules.txt"
asterisk 10s -rx "timing test" >"$evidence/pbx-timing.txt"
grep -q '^Asterisk 22\.12\.0 ' "$evidence/pbx-version.txt"
grep -q "Using the 'timerfd' timing module" "$evidence/pbx-timing.txt"

run() {
  timeout -k 5s 60s "$spike/run-hosted.sh" "$1" "$evidence/$1" "$package" "${@:2}"
  # The peer already proved its own channel and bridge are gone. Nothing else may remain either.
  asterisk 5s -rx "core show channels count" >"$evidence/$1-pbx-after.txt"
  asterisk 5s -rx "bridge show all" >>"$evidence/$1-pbx-after.txt"
  grep -q '^0 active channels' "$evidence/$1-pbx-after.txt"
}
run baseline
run no-return
python3 -B - "$evidence" "$candidate" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

evidence, candidate = Path(sys.argv[1]), sys.argv[2]
run = evidence / "no-return"
summary = json.loads((evidence / "baseline/summary.json").read_text())
statuses = dict(line.split("=") for line in (run / "exit-status.txt").read_text().split())
names = ("caller-first.wav", "caller-interrupt.wav", "caller.log", "capture.log", "pbx-ingress.wav",
         "peer.json", "peer.log", "peer.ready", "sip-rtp.pcap")
(evidence / "no-return-runner.json").write_text(json.dumps({
    "candidate_sha": candidate,
    "mode": "no-return",
    "peer_options": ["--no-return"],
    "ua_version": summary["ua"]["ua_version"],
    "pbx_package_sha256": summary["pbx_package_sha256"],
    "pbx_package_manifest_sha256": summary["pbx_package_manifest_sha256"],
    "timerfd_sha256": summary["pbx_package"]["timing_module_sha256"],
    **{key: int(value) for key, value in statuses.items()},
    "file_sha256": {name: hashlib.sha256((run / name).read_bytes()).hexdigest() for name in names},
}))
PY
node tests/e2e/voice-audio/sip-ua-preflight/no-return-evidence.mjs \
  "$evidence/no-return" "$candidate" "$evidence/no-return-runner.json" >"$evidence/no-return-receipt.json"

compare=$evidence/compare
python3 -B "$spike/comparison_inputs.py" generate "$compare" --baresip-module-path /usr/local/lib/baresip/modules
run sipp "$compare"
run baresip "$compare"

# Drop a known sixteenth of the RTP packets in both directions, before the capture and without a
# send error. The calls must survive, and the strict checks must reject every one of the captures.
nft -f - <<'NFT'
table netdev spike {
  chain rtp_loss {
    type filter hook egress device "lo" priority 0; policy accept;
    ip daddr 127.0.0.1 udp dport { 16000, 16010-16019 } @th,80,16 & 0x000f == 5 counter drop
  }
}
NFT
run_lossy() {
  if timeout -k 5s 60s "$spike/run-hosted.sh" "$1" "$evidence/loss-$1" "$package" "${@:2}" \
      >"$evidence/loss-$1.log" 2>&1; then
    echo "The strict check accepted a capture with lost RTP." >&2
    exit 1
  fi
  grep -q 'RTP loss, reorder or duplicate$' "$evidence/loss-$1.log"
}
run_lossy baseline
run_lossy sipp "$compare"
run_lossy baresip "$compare"
nft list table netdev spike >"$evidence/loss-rule.txt"
nft delete table netdev spike
timeout 60s python3 -B "$spike/loss_report.py" "$evidence" --candidate-sha "$candidate" >"$evidence/loss-report.json"

timeout 60s python3 -B "$spike/comparison_results.py" "$compare" --candidate-sha "$candidate" \
  --sipp-directory "$evidence/sipp" --sipp-pcap "$evidence/sipp/sip-rtp.pcap" \
  --sipp-call-id "$(<"$evidence/sipp/call-id")" --sipp-report "$evidence/sipp/run-report.json" \
  --baresip-directory "$evidence/baresip" --baresip-pcap "$evidence/baresip/sip-rtp.pcap" \
  --baresip-call-id "$(<"$evidence/baresip/call-id")" --baresip-report "$evidence/baresip/run-report.json"
timeout 15s python3 -B "$spike/reconcile_ua_evidence.py" --candidate-sha "$candidate" \
  --summary "$evidence/baseline/summary.json" \
  --comparison-results "$compare/comparison-results.json" >"$evidence/reconciliation.json"

asterisk 10s -rx "core stop now" >/dev/null 2>&1 || true
wait "$pbx_pid"
sockets=$(ss -Hnlutp)
if [[ -n $sockets ]]; then
  echo "Listening sockets remain after the PBX stopped." >&2
  exit 1
fi
if grep -rqF -- "$VOICE_SPIKE_ARI_PASSWORD" "$evidence"; then
  echo "The ARI credential reached the evidence directory." >&2
  exit 1
fi
(cd "$evidence" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS)
echo "All isolated spike runs passed for $candidate"
