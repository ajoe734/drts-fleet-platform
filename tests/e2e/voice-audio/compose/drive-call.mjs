// One real PJSUA2 dialog, through the staged PBX and the image's main().
// Only the remote identity issuer and native socket are deterministic.
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readCapture } from "../asterisk/isolated/capture.mjs";
import { startIdentityServer } from "../asterisk/isolated/google-identity.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { readCall, readUdpDatagrams } from "../rtp/pbx-capture.mjs";
import {
  decodeRtpPacket,
  parseSipMessage,
  extractSdpRtpTarget,
} from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { listenProvider, sessionProfile } from "./provider-stage.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

const uaPath = fileURLToPath(
  new URL("../asterisk/isolated/ua.py", import.meta.url),
);
function requireCheck(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
async function waitFor(check, code, signal, limit = 8000) {
  const deadline = performance.now() + limit;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(25, undefined, { signal });
  }
  requireCheck(false, code);
}

// PT 0 is the static PCMU/8000/1 binding. Verify that the SDP ports and
// Call-ID match, then derive ptime from consecutive packets, not the config.
export function packetProfile(datagrams, callId) {
  let ua, pbx;
  for (const { from, to, payload } of datagrams) {
    if (![15060, 15061].includes(from)) continue;
    const sip = parseSipMessage(payload);
    if (!callId || sip.headers["call-id"] !== callId) return;
    if (!sip.headers.cseq?.endsWith(" INVITE")) continue;
    const offer = from === 15061 && to === 15060 && sip.method === "INVITE";
    const answer = from === 15060 && to === 15061 && sip.statusCode === 200;
    if (!offer && !answer) continue;
    if (
      !/^m=audio \d+ RTP\/AVP (?:\d+ )*0(?: |\r?$)/mu.test(sip.body) ||
      /^a=rtpmap:0 (?!PCMU\/8000(?:\/1)?\r?$)/imu.test(sip.body)
    )
      return;
    const port = extractSdpRtpTarget(sip.body)?.port;
    if (offer) ua = port;
    else pbx = port;
  }
  if (!ua || !pbx || ua === pbx) return;
  const frames = datagrams
    .filter((d) => d.from === ua && d.to === pbx)
    .map((d) => decodeRtpPacket(d.payload));
  if (frames.length < 3) return;
  const size = frames[0]?.payload.length;
  if (
    !size ||
    !frames.every(
      (p, i) =>
        p?.payloadType === 0 &&
        p.payload.length === size &&
        p.ssrc === frames[0].ssrc &&
        (!i ||
          (((p.sequenceNumber - frames[i - 1].sequenceNumber) & 65535) === 1 &&
            (p.timestamp - frames[i - 1].timestamp) >>> 0 === size)),
    )
  )
    return;
  return {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: size / 8,
  };
}

export function checkBridge(events, callId) {
  const starts = events.filter((e) => e.type === "StasisStart");
  const caller = starts.find((e) =>
    e.channel.name.startsWith("PJSIP/spike-endpoint-"),
  );
  const media = starts.find((e) => e.channel.name.startsWith("WebSocket/"));
  requireCheck(
    starts.length === 2 &&
      caller?.channel.protocol_id === callId &&
      caller.asterisk_id === ENTITY_ID &&
      media?.asterisk_id === ENTITY_ID,
    "unbound_stasis",
  );
  const entries = events.filter((e) => e.type === "ChannelEnteredBridge");
  const bridge = entries.find((e) => e.channel.id === caller.channel.id)?.bridge
    .id;
  requireCheck(
    bridge &&
      entries.some(
        (e) => e.channel.id === media.channel.id && e.bridge.id === bridge,
      ),
    "unbound_bridge",
  );
  return { caller: caller.channel.id, media: media.channel.id, bridge };
}

async function boundSession(run, fixture, readSlot, channel) {
  const slot = await readSlot(run, fixture, channel);
  requireCheck(
    slot?.voice_session_id &&
      !slot.handoff_queued &&
      !slot.confirmation_id &&
      !slot.order_id,
    "unbound_read_only_session",
  );
  return slot;
}

async function finish(child, command) {
  if (!child?.pid) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!exited()) {
    if (command) child.stdin.write(command + "\n");
    else child.kill("SIGTERM");
    try {
      await once(child, "exit", { signal: AbortSignal.timeout(5500) });
    } catch {
      if (!exited()) {
        child.kill("SIGKILL");
        await once(child, "exit", { signal: AbortSignal.timeout(1500) });
      }
      requireCheck(false, "forced_child_stop");
    }
  }
  requireCheck(child.exitCode === 0, "child_failed");
}

export async function openCall({
  runId,
  candidateSha,
  ctx,
  current,
  system,
  email,
}) {
  const { database, dbRunId, api } = ctx.resources.get("api_db");
  const run = { database, runId: dbRunId };
  const product = system.loadProduct();
  const modules = product.loadCallModules();
  const cutReturn = system.environment.VOICE_COMPOSE_FAULT === "cut_return";
  const profile = modules.resolveWorkerProfile(current.workerEnv);
  requireCheck(
    profile.routeEnabled &&
      !profile.hostedTransportConfigured &&
      profile.provider === "openai_realtime",
    "unsafe_worker_profile",
  );
  const directory = `${current.settings.logs}/call-${runId}`;
  mkdirSync(directory, { mode: 0o700 });
  const pcap = `${directory}/call.pcap`;
  let identity,
    peer,
    capture,
    ua,
    failed = false,
    ready = false;
  const caller = {};
  let closing;
  function close(order = "abort") {
    return (closing ??= (async () => {
      const errors = [];
      for (const release of [
        () => finish(ua, order),
        async () => {
          if (capture) {
            await delay(300);
            await finish(capture);
          }
        },
        async () => {
          if (peer && ready)
            await waitFor(() => !peer.state.peer.stats().open, "open_session");
        },
        () => peer?.close(),
        () => identity?.close(),
      ]) {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    })());
  }

  const check = () => {
    requireCheck(
      !ctx.cancelled() &&
        !current.gap &&
        !failed &&
        !peer.state.failed &&
        capture.exitCode === null &&
        capture.signalCode === null &&
        (!ua || (ua.exitCode === null && ua.signalCode === null)),
      "interrupted_call",
    );
  };
  const audioProfile = () =>
    packetProfile(readUdpDatagrams(readFileSync(pcap)), caller.call_id);
  try {
    identity = await startIdentityServer({ port: 18093, email });
    peer = await listenProvider({
      key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
      cutReturn,
      profile,
      tools: modules.createNativeToolEvidenceConnection("openai", () =>
        Math.floor(system.now()),
      ),
      formatTime: modules.formatTaipeiCurrentTimeContext,
    });
    capture = system.spawn(
      "tcpdump",
      [
        ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
        pcap,
        "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    capture.on("error", () => {
      failed = true;
    });
    let listening = false;
    capture.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("listening on lo")) listening = true;
    });
    await waitFor(
      () => {
        check();
        return listening;
      },
      "capture_timeout",
      undefined,
      2000,
    );
    ua = system.spawn("python3", ["-B", uaPath, directory, "+886900000123"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    ua.on("error", () => {
      failed = true;
    });
    ua.stdin.on("error", () => {});
    createInterface({ input: ua.stdout }).on("line", (line) => {
      if (!line.startsWith("{")) return; // PJSIP also writes a startup banner.
      try {
        Object.assign(caller, JSON.parse(line));
      } catch {
        failed = true;
      }
    });
    const negotiated = await waitFor(() => {
      check();
      if (!caller.call_id || !peer.state.id || !peer.state.session)
        return false;
      try {
        return audioProfile();
      } catch {
        return false;
      } // a write in flight
    }, "negotiation_timeout");
    ready = true;
    const state = peer.state;
    return Object.freeze({
      runId,
      candidateSha,
      close,
      audioProfile: () => negotiated,
      content: () => state.content,
      profile: () => sessionProfile(state),
      async diagnose(signal) {
        check();
        signal.throwIfAborted();
        peer.activate();
        await waitFor(
          () => {
            check();
            return cutReturn ? state.outputBytes > 0 : caller.frames >= 80;
          },
          "return_timeout",
          signal,
          12000,
        );
        if (cutReturn) await delay(2400, undefined, { signal });
        const links = checkBridge(current.events, caller.call_id);
        const receipt = await boundSession(
          run,
          api.fixture,
          modules.readSlot,
          links.caller,
        );
        await close("hangup");
        const bytes = readFileSync(pcap);
        const captured = readCapture(bytes);
        requireCheck(
          captured.callId === caller.call_id &&
            captured.hangupCause === 16 &&
            caller.event === "ended" &&
            caller.order === "hangup" &&
            !current.gap &&
            state.outputBytes > 0 &&
            captured.uaToPbx.counters.callerToneFrames >= 6 &&
            captured.uaToPbx.counters.lostPackets === 0 &&
            captured.pbxToUa.counters.lostPackets === 0 &&
            (cutReturn
              ? caller.frames === 0 &&
                captured.pbxToUa.counters.replyToneFrames === 0
              : caller.frames >= 80 &&
                captured.pbxToUa.counters.replyToneFrames >= 80) &&
            !readCall(bytes).afterBye,
          "media_mismatch",
        );
        const { events, failures } = state.tools;
        requireCheck(
          !state.failed &&
            !failures.length &&
            events.length === 2 &&
            events[0].kind === "tool_call" &&
            events[0].toolName === "search_service_knowledge" &&
            state.peer.stats().toolResults.length === 1 &&
            state.peer.stats().toolResults[0] === "ok" &&
            events[1].kind === "tool_output" &&
            events[0].toolCallIdHash === events[1].toolCallIdHash &&
            events[0].sessionIdHash === events[1].sessionIdHash,
          "tool_mismatch",
        );
        await waitFor(
          async () => {
            const ended = await boundSession(
              run,
              api.fixture,
              modules.readSlot,
              links.caller,
            );
            return (
              ended.voice_session_id === receipt.voice_session_id &&
              ended.media_state === "ended" &&
              [links.caller, links.media].every((id) =>
                current.events.some(
                  (e) => e.type === "ChannelDestroyed" && e.channel.id === id,
                ),
              ) &&
              current.events.some(
                (e) =>
                  e.type === "BridgeDestroyed" && e.bridge.id === links.bridge,
              )
            );
          },
          "hangup_incomplete",
          signal,
        );
        const effects = await modules.effects(run);
        requireCheck(
          Object.values(effects).every((n) => n === 0),
          "unexpected_booking",
        );
        const track = (name) => {
          const { wav, counters } = captured[name];
          if (!wav && cutReturn && name === "pbxToUa") return counters;
          writeFileSync(`${directory}/${name}.wav`, wav, {
            mode: 0o600,
            flag: "wx",
          });
          return { ...counters, sha256: digestBytes(wav) };
        };
        const hash = (value) => digestBytes(runId + ":" + value);
        writeFileSync(
          `${directory}/media.json`,
          JSON.stringify(
            {
              candidateSha,
              runId,
              profile: "media_only_deterministic",
              call: hash(caller.call_id),
              channel: hash(links.caller),
              bridge: hash(links.bridge),
              media: hash(links.media),
              session: hash(receipt.voice_session_id),
              cutReturn,
              events,
              effects,
              provider: state.peer.stats(),
              outputBytes: state.outputBytes,
              pcap: digestBytes(bytes),
              caller: track("uaToPbx"),
              assistant: track("pbxToUa"),
              uaFrames: caller.frames,
              hangupCause: captured.hangupCause,
            },
            null,
            2,
          ),
          { mode: 0o600, flag: "wx" },
        );
        requireCheck(!cutReturn, "return_truncated");
      },
    });
  } catch (error) {
    await close();
    throw error;
  }
}

// A deterministic SIP result can cover the first step only.
export async function driveCall({
  step,
  resources,
  runId,
  candidateSha,
  signal,
}) {
  const call = resources.get("provider");
  requireCheck(
    call?.runId === runId && call.candidateSha === candidateSha,
    "cross_run",
  );
  requireCheck(SMOKE_STEP_IDS[step.order - 1] === step.id, "step_mismatch");
  signal.throwIfAborted();
  if (step.id === "sip_basic") {
    await call.diagnose(signal);
    return { status: "passed" };
  }
  return {
    status: "blocked",
    reason:
      step.id === "dispatch_readback"
        ? "missing_booking_receipt"
        : "live_not_authorized",
  };
}
