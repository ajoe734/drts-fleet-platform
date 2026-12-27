# UV-LIVE-002-DEV — offline non-default PBX node identity regression

Run only on the development VM with its existing **locally validated** Asterisk
22.12.0 archive and `drts-voice-asterisk:local` image. No package download/build,
cloud access, provider connection, real trunk, or hosted PBX is involved. The
container is `--network none`, non-root, read-only, without capabilities; the PBX
config, self-signed 1-day TLS material and random local ARI/SIP passwords live
only on tmpfs. The container has only loopback; synthetic carrier addresses are
RFC 5737 documentation addresses. No credentials or private keys are saved in
results. Do not set real carrier parameters.

From a committed clean worktree, after `df -h /` confirms at least 20 GiB free:

```bash
PKG=/home/lupin/workspace/drts-fleet-platform/.local/dev-fix-81ecbb397f653e13/pbx-build-4/check-2/drts-pbx.tar.gz
OUT=/home/lupin/workspace/drts-fleet-platform/.local/uv-live-002-dev-$(date -u +%Y%m%dT%H%M%SZ)
timeout -k 15s 245s bash tests/e2e/voice-audio/asterisk/isolated/pilot-node-run.sh "$OUT" "$PKG"
```

The script checks the existing package SHA-256
`a3795d4da93e4823d2b787d2b2dcc8b16b03c00abbd103b7a8ae883ef13f95e7`
(from `.local/voice-closeout-20261226/gap1/package.json`, package source commit
`6188111cc15baad00f83addde55621c8f3d32f99`), records the **test** source
commit and image ID in `inputs.txt`, and verifies both profiles against the
**real** `renderVoicePbxPilot` with `-C` pointed at a non-default staging directory.
For each profile it requires the relative-include counterexample to fail with
master-config/ASTdb errors, then requires the absolute include to boot. Private
ARI `/asterisk/info`, `/channels`, `/bridges` and CLI trunk, dialplan, TLS,
SDES, RFC4733 DTMF and registration/contact-route differences are checked.
`*-checks.json` contains per-check booleans; `exit-code`, `network`,
`cleanup-inside` and `cleanup-host` must confirm no listeners, channels,
bridges, leftover stage or container. `*-optional-module.txt` records the
package's absent optional `res_ari_endpoints.so` (`/ari/endpoints/PJSIP` is not
required by the Worker), and `*-missing-optional-configs.txt` lists startup
warnings for absent auxiliary configs such as `cdr.conf`, `cel.conf` and
`chan_websocket.conf`; these are not claims of full module deployment readiness.
This regression does **not**
exercise SIP handshakes, RTP or a real external TLS peer. Keep the carrier,
media and hosted gates in the original task; this check cannot replace them.

Prior source failure/success pair (both modes): canonical
`.local/voice-3502-continue-20261226/pilot/voice3502-render-221353-2486445/`
with source `390dba94414e9671e1aaefae4569370a89d06b10` (infra renderer/tree
matches initial `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872`).
