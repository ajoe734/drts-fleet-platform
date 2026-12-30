#!/usr/bin/env bash
# Executed only in the disposable --network none container; all stage files live on tmpfs.
set -euo pipefail
umask 077
cd /repo
[[ "$(ls /sys/class/net)" == lo && -z "$(ip route)" ]]
echo loopback-only > /results/network
openssl req -x509 -newkey rsa:2048 -nodes -subj '/CN=local-test.invalid' -days 1 \
  -keyout /etc/asterisk/keys/carrier-key.pem -out /etc/asterisk/keys/carrier-cert.pem 2>/dev/null
cp /etc/asterisk/keys/carrier-cert.pem /etc/asterisk/keys/carrier-ca-bundle.pem
pid=''
stage=''
ast() { LD_LIBRARY_PATH="$stage/opt/drts-pbx/lib" timeout -k 2s "$1" "$stage/opt/drts-pbx/sbin/asterisk" -C "$stage/etc/asterisk.conf" "${@:2}"; }
cleanup() {
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    ast 5s -rx 'core stop now' >/dev/null 2>&1 || kill "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
  fi
}
trap cleanup EXIT
for profile in register ip-auth; do
  # Same real renderer and config, once with the known failing relative include,
  # then again with the corrected absolute include. Never talk to any carrier.
  for mode in relative absolute; do
    stage="/work/$profile-$mode"
    mkdir -m 700 "$stage"
    tar -xzf /drts-pbx.tar.gz -C "$stage"
    VOICE_SPIKE_ARI_PASSWORD="$(openssl rand -hex 28)" node tests/e2e/voice-audio/sip-ua-preflight/apply-config.mjs "$stage" >/dev/null
    mkdir -m 700 "$stage/spool/recording"
    node /pilot/pilot-node-probe.mjs render "$profile" "$stage" "$mode"
    ast 80s -f </dev/null >/tmp/pilot-boot.log 2>&1 &
    pid=$!
    deadline=$((SECONDS+25))
    booted=0
    until ast 6s -rx 'core waitfullybooted' >/tmp/pilot-wait.log 2>&1; do
      if ((SECONDS >= deadline)) || ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.3
    done
    if kill -0 "$pid" 2>/dev/null; then booted=1; fi
    if [[ "$mode" == relative ]]; then
      if ((booted)); then echo 'ERROR: relative include unexpectedly booted' >&2; exit 1; fi
      wait "$pid" || :; pid=''
      grep -q 'Unable to open specified master config file' /tmp/pilot-boot.log
      grep -q 'ASTdb initialization failed' /tmp/pilot-boot.log
      grep -E 'Unable to open specified master config file|ASTdb initialization failed' /tmp/pilot-boot.log >"/results/$profile-relative-failure.txt"
    else
      if ((!booted)); then echo 'ERROR: absolute include did not boot' >&2; exit 1; fi
      ast 5s -rx 'pjsip show endpoint carrier-trunk' >/tmp/pilot-endpoint
      ast 5s -rx 'pjsip show transports' >/tmp/pilot-transports
      ast 5s -rx 'dialplan show from-carrier-trunk' >/tmp/pilot-dialplan
      ast 5s -rx 'pjsip show registrations' >/tmp/pilot-registrations
      node /pilot/pilot-node-probe.mjs check "$profile"
      # Only fixed, nonsecret config/module names; never persist the raw startup log.
      grep -oE "(cdr|cel|features|acl|udptl|pjproject|websocket_client|chan_websocket|ccss)\.conf" /tmp/pilot-boot.log | sort -u >"/results/$profile-missing-optional-configs.txt" || :
      if tar -tzf /drts-pbx.tar.gz | grep -q '/res_ari_endpoints\.so$'; then
        echo 'optional res_ari_endpoints.so present' >"/results/$profile-optional-module.txt"
      else
        echo 'optional res_ari_endpoints.so absent from package' >"/results/$profile-optional-module.txt"
      fi
      ast 10s -rx 'core stop now' >/dev/null
      wait "$pid"; pid=''
    fi
    [[ -z "$(ss -Hnlut)" ]]
    rm -rf -- "$stage"
  done
done
printf 'all four stages removed; zero listeners\n' > /results/cleanup-inside
