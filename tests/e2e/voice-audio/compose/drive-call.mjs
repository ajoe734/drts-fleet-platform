// Real PJSUA2 dialogs through the staged PBX and the image's main().
// Synthetic external boundaries are identity, geocoding and native sockets.
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { wholeRecords, callerRtp } from "../faults/isolated/media.mjs";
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
import {
  listenBooking,
  listenProvider,
  sessionContent,
  sessionProfile,
} from "./provider-stage.mjs";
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

// With neither a pending handoff nor an active recorder, the production
// closePbxHandoffCarrier records only the inbound leg's end. The session
// remains available for a racing enqueue. Never infer closure from BYE.
export async function carrierEnded(run, fixture, channel, session) {
  const { rows } = await run.database.query(
    `SELECT ended_at IS NOT NULL AND ended_at >= started_at AS ended
   FROM voice.call_leg WHERE voice_session_id=$1 AND provider_account_id=$2
     AND provider_leg_id=$3 AND leg_role='inbound_carrier'`,
    [session, fixture.providerAccountId, channel],
  );
  return rows.length === 1 && rows[0].ended === true;
}

const effectNames = [
  "orders",
  "jobs",
  "assignments",
  "tasks",
  "dispatch",
  "receipts",
  "consumed",
];
function checkEffects(counts, expected) {
  requireCheck(
    effectNames.every((name) => counts?.[name] === expected),
    "unexpected_booking",
  );
}

// A completed tool is a pair on one native connection. Check order at the
// time of the readback, before accepting an answer or looking for an order.
function completedTools({ events, failures }) {
  requireCheck(!failures.length && events.length % 2 === 0, "incomplete_tool");
  const names = [];
  const seen = new Set();
  for (let i = 0; i < events.length; i += 2) {
    const call = events[i],
      output = events[i + 1];
    const id = call.sessionIdHash + ":" + call.toolCallIdHash;
    requireCheck(
      call.kind === "tool_call" &&
        output.kind === "tool_output" &&
        call.sessionIdHash &&
        call.sessionIdHash === output.sessionIdHash &&
        call.toolCallIdHash &&
        call.toolCallIdHash === output.toolCallIdHash &&
        !seen.has(id) &&
        output.atMs >= call.atMs,
      "unbound_tool_output",
    );
    seen.add(id);
    names.push(call.toolName);
  }
  return names;
}

// The C04 store reads the current run's database. Keep the original
// presentation in memory. Never reconstruct one from a consumed row.
export function bookingReadback(run, fixture, store, tools) {
  let pinned, accepted;
  const effects = async (n) => checkEffects(await store.effects(run), n);
  async function reread() {
    const { channel, armed, presentation: p } = pinned;
    const s = await store.readSlot(run, fixture, channel, armed.confirmation);
    requireCheck(
      s?.voice_session_id === armed.session &&
        s.call_id === p.callId &&
        s.confirmation_id === armed.confirmation &&
        s.proposal_ref === p.proposal.proposalRef &&
        s.readback_playback_id === p.playbackId &&
        s.playback_generation === p.playbackGeneration &&
        s.armed_after_playback_seq != null &&
        Number(s.armed_after_playback_seq) === p.playbackSequence &&
        s.effect === "create_booking" &&
        s.route_matches &&
        s.timing === "on_demand",
      "unbound_presentation",
    );
    return s;
  }
  return Object.freeze({
    async beforeAnswer(channel, armed) {
      const names = completedTools(tools);
      requireCheck(
        !pinned &&
          channel &&
          armed?.session &&
          armed.confirmation &&
          names.length >= 3 &&
          names.slice(0, -2).every((n) => n === "resolve_location") &&
          names.at(-2) === "prepare_booking" &&
          names.at(-1) === "present_confirmation" &&
          tools.events.every(
            (e) => e.sessionIdHash === tools.events[0].sessionIdHash,
          ),
        "invalid_booking_sequence",
      );
      const slot = await store.readSlot(run, fixture, channel);
      const presentation = await store.capturePresentation(run, slot, armed);
      await effects(0);
      pinned = structuredClone({ channel, armed, presentation, names });
    },
    async booking(answer) {
      if (!pinned) {
        await effects(0);
        return { status: "blocked", reason: "missing_booking_playback" };
      }
      const names = completedTools(tools);
      requireCheck(
        !accepted &&
          names.length === pinned.names.length + 1 &&
          pinned.names.every((n, i) => names[i] === n) &&
          names.at(-1) === "respond_to_confirmation" &&
          answer?.confirmation === pinned.armed.confirmation &&
          answer.session === pinned.armed.session &&
          answer.receivedFrames > 0 &&
          // The API treats the epoch as a concurrency fence. Only the
          // authenticated Worker's post-playback utterance proves onset.
          Number.isSafeInteger(answer.inputEpoch) &&
          answer.inputEpoch >= pinned.presentation.armedAtInputEpoch &&
          tools.events.every(
            (e) => e.sessionIdHash === tools.events[0].sessionIdHash,
          ),
        "unconfirmed_booking",
      );
      const s = await reread();
      requireCheck(s.input_epoch === answer.inputEpoch, "stale_epoch");
      if (answer.decision === "reject") {
        await effects(0);
        requireCheck(
          s.state === "invalidated" &&
            s.decision === "reject" &&
            s.confirmation_state === "invalidated" &&
            !s.order_id &&
            !s.active_confirmation_id,
          "invalid_rejection",
        );
        return { status: "blocked", reason: "booking_rejected" };
      }
      const attestation = answer.utterance;
      requireCheck(
        attestation?.echoFiltered === true &&
          attestation.callerLegId === answer.session &&
          attestation.confirmationId === answer.confirmation &&
          attestation.startedAfterPlaybackSeq ===
            pinned.presentation.playbackSequence &&
          attestation.playbackGeneration ===
            pinned.presentation.playbackGeneration &&
          attestation.sourceUtteranceRef === answer.sourceUtteranceRefs?.[0] &&
          answer.decision === "confirm" &&
          s.state === "consumed" &&
          s.decision === "confirm" &&
          s.receipt_status === "succeeded" &&
          s.order_id &&
          answer.principalId &&
          answer.sourceUtteranceRefs?.length === 1 &&
          answer.sourceUtteranceRefs[0],
        "unconfirmed_booking",
      );
      if (!s.job_id) {
        const counts = await store.effects(run);
        requireCheck(
          ["orders", "receipts", "consumed", "dispatch"].every(
            (k) => counts[k] === 1,
          ) && ["jobs", "tasks", "assignments"].every((k) => counts[k] === 0),
          "unexpected_booking",
        );
        const snapshot = await store
          .bindVoiceAudioReadback(run, fixture)
          .createdBooking({
            sessionId: s.voice_session_id,
            confirmationId: s.confirmation_id,
            intentId: s.intent_id,
            proposalRef: s.proposal_ref,
            operationRef: s.operation_ref,
            orderId: s.order_id,
            expectOffer: false,
            presentation: {
              ...pinned.presentation,
              assertedCallerPhone: "+886900000123",
              principalId: answer.principalId,
              sourceUtteranceRefs: answer.sourceUtteranceRefs,
            },
          });
        store.assertAwaitingFirstDispatch(snapshot);
        accepted = structuredClone({
          order: s.order_id,
          answer,
          receipt: snapshot.receiptId,
          work: snapshot.dispatchWorkId,
        });
        return { status: "blocked", reason: "missing_recording_proof" };
      }
      await effects(1);
      accepted = structuredClone({ order: s.order_id, job: s.job_id, answer });
      return { status: "passed" };
    },
    async dispatch() {
      if (!accepted) {
        await effects(0);
        return { status: "blocked", reason: "missing_booking_receipt" };
      }
      const s = await reread();
      const { answer, order, job } = accepted;
      if (!job) {
        const { rows } = await run.database.query(
          `SELECT w.status FROM voice.command_receipt r
            JOIN voice.work_item w ON w.command_id=r.command_id
              AND w.voice_session_id=$1 AND w.work_type='request_dispatch'
            WHERE r.command_id=$2 AND r.call_id=$3 AND r.intent_id=$4
              AND r.action='create_owned_order' AND r.status='succeeded'
              AND r.order_id=$5 AND w.work_id=$6`,
          [
            s.voice_session_id,
            accepted.receipt,
            s.call_id,
            s.intent_id,
            order,
            accepted.work,
          ],
        );
        const counts = await store.effects(run);
        requireCheck(
          rows.length === 1 &&
            rows[0].status === "pending" &&
            s.order_id === order &&
            !s.job_id &&
            ["orders", "receipts", "consumed", "dispatch"].every(
              (k) => counts[k] === 1,
            ) &&
            ["jobs", "tasks", "assignments"].every((k) => counts[k] === 0),
          "dispatch_mismatch",
        );
        return { status: "blocked", reason: "missing_recording_proof" };
      }
      const { legId, report } = await store.readSettlement(
        run,
        s.voice_session_id,
      );
      requireCheck(
        s.order_id === order &&
          job &&
          s.job_id === job &&
          s.receipt_status === "succeeded" &&
          !report.session_open &&
          report.order_bound &&
          report.dispatch === "completed" &&
          report.recording === "completed" &&
          answer.hangup?.voiceSessionId === s.voice_session_id &&
          answer.hangup.pbxCarrierLegId === legId,
        "dispatch_mismatch",
      );
      const receipt = await store.offered(
        run,
        fixture,
        s,
        {
          ...pinned.presentation,
          principalId: answer.principalId,
          sourceUtteranceRefs: answer.sourceUtteranceRefs,
        },
        answer.hangup,
      );
      requireCheck(
        receipt.order_sha256 === digestBytes(order) &&
          receipt.job_sha256 === digestBytes(job) &&
          receipt.confirmation_sha256 ===
            digestBytes(pinned.armed.confirmation) &&
          receipt.task_sha256 &&
          receipt.assignment_sha256,
        "dispatch_mismatch",
      );
      await effects(1);
      return { status: "passed" };
    },
  });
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

function startCapture(system, pcap) {
  return system.spawn(
    "tcpdump",
    [
      ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
      pcap,
      "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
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
  async function close() {
    try {
      await endDialog();
    } finally {
      await identity?.close();
    }
  }
  function endDialog(order = "abort") {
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
    capture = startCapture(system, pcap);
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
    let booking;
    return Object.freeze({
      runId,
      candidateSha,
      close,
      async book(signal) {
        requireCheck(!booking && closing, "unexpected_dialog");
        booking = await runBooking({
          run,
          fixture: api.fixture,
          modules,
          current,
          system,
          directory,
          profile,
          baseline: { content: state.content, audioProfile: negotiated },
          signal,
        });
        return booking.booked;
      },
      async dispatch() {
        requireCheck(booking, "missing_booking");
        return booking.verifyDispatch();
      },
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
        // Let the full two-second reply drain before BYE. 80 heard frames
        // is an audibility threshold, not the end of playback.
        await delay(cutReturn ? 2400 : 800, undefined, { signal });
        const links = checkBridge(current.events, caller.call_id);
        const receipt = await boundSession(
          run,
          api.fixture,
          modules.readSlot,
          links.caller,
        );
        await endDialog("hangup");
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
              (await carrierEnded(
                run,
                api.fixture,
                links.caller,
                receipt.voice_session_id,
              )) &&
              (await current.emptyPbx(signal))
            );
          },
          "hangup_incomplete",
          signal,
        );
        const effects = await modules.effects(run);
        checkEffects(effects, 0);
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
  if (step.id === "booking_happy_path") return call.book(signal);
  if (step.id === "dispatch_readback") return call.dispatch();
  return { status: "blocked", reason: "live_not_authorized" };
}

// A new SIP dialog for B01, in the same staged PBX, Worker, fixture and
// database as the read-only smoke. The sole input is the two validated clips.
async function runBooking({
  run,
  fixture,
  modules,
  current,
  system,
  directory,
  profile,
  baseline,
  signal,
}) {
  const { validateCorpus } =
    await import("../../../fixtures/voice-audio-e2e/validate.mjs");
  const { audioTurns } =
    await import("../../../fixtures/voice-audio-e2e/sources.mjs");
  const { createUaCaller } = await import("../scenario/ua-caller.mjs");
  const { playbacksOf, heardUpToNow } =
    await import("../faults/isolated/media.mjs");
  const assetRoot = new URL(
    "../../../fixtures/voice-audio-e2e/",
    import.meta.url,
  );
  const { playbackAssets } = await validateCorpus(current.corpus.manifest, {
    assetRoot,
  });
  const script = {
    request: "utt_b01_01",
    consent: "utt_b01_02",
    stops: { pickup: "松壽路20號", dropoff: "南港軟體園區二期" },
  };
  const clips = [script.request, script.consent].map((id) => {
    const { case_id, transcoded } = playbackAssets.find(
      (t) => t.turn_id === id && t.case_id === "VA-B01",
    );
    return {
      id,
      text: audioTurns.get(case_id).get(id).content_or_event,
      sha256: transcoded.sha256,
      ulaw: current.corpus.files[transcoded.location],
    };
  });
  const clock = {
    now: () => Math.floor(system.now()),
    fromMonotonicUs: (us) => Math.floor(us / 1000),
  };
  const callId = randomUUID() + "@compose";
  const offset = current.events.length;
  const frames = [];
  const pcap = directory + "/booking.pcap";
  const trace = {
    clips: clips.map((c) => c.sha256),
    call: digestBytes(callId),
  };
  const ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    clock,
    onFrame: (frame) => frames.push(frame),
  });
  let peer,
    capture,
    started = false,
    hangup = false;
  try {
    peer = await listenBooking({
      key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
      clips,
      script,
      profile,
      now: clock.now,
      makeTools: () =>
        modules.createNativeToolEvidenceConnection("openai", clock.now),
      checkSession: (session) =>
        requireCheck(
          isDeepStrictEqual(
            sessionContent(session, modules.formatTaipeiCurrentTimeContext),
            baseline.content,
          ),
          "session_drift",
        ),
    });
    const { state } = peer;
    const readback = bookingReadback(run, fixture, modules, state.tools);
    const wait = (check, code, limit) =>
      waitFor(
        () => {
          requireCheck(
            !state.failed &&
              !current.gap &&
              !frames.some((f) => f.type === "malformed"),
            "booking_interrupted",
          );
          return check();
        },
        code,
        signal,
        limit,
      );
    capture = startCapture(system, pcap);
    let listening = false;
    capture.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("listening on lo")) listening = true;
    });
    capture.on("error", () => {
      state.failed = true;
    });
    await wait(() => listening, "capture_timeout", 2000);
    ua.dial(callId);
    started = true;
    await wait(
      () => state.ready && frames.some((f) => f.type === "answered"),
      "booking_setup",
    );
    const links = checkBridge(current.events.slice(offset), callId);
    trace.channel = digestBytes(links.caller);
    const read = (presented) =>
      modules.readSlot(run, fixture, links.caller, presented);
    const play = (clip) =>
      ua.play({ transcoded_sha256: clip.sha256, overlays: [] });
    const heard = () => frames.filter((f) => f.type === "speech_ended");
    await wait(() => callerRtp(pcap).packets.length >= 3, "booking_no_rtp");
    requireCheck(
      isDeepStrictEqual(
        packetProfile(
          readUdpDatagrams(wholeRecords(readFileSync(pcap))),
          callId,
        ),
        baseline.audioProfile,
      ),
      "booking_codec",
    );
    play(clips[0]);
    const slot = await wait(
      async () => {
        if (!heard().length) return false;
        const s = await read();
        return s?.state === "awaiting_answer" && s;
      },
      "readback_timeout",
      17500,
    );
    const playback = playbacksOf(state.notes, (_, id) => digestBytes(id)).find(
      (p) => p.prompt === "readback",
    );
    requireCheck(
      playback &&
        state.notes.some(
          (n) => n.type === "heard" && n.clip === script.request,
        ),
      "unheard_request",
    );
    const receivedFrames = heardUpToNow(pcap, playback).length;
    requireCheck(receivedFrames >= 0.8 * playback.frames, "unheard_readback");
    trace.receivedFrames = receivedFrames;
    trace.session = digestBytes(slot.voice_session_id);
    const exchanges = current.observer.exchanges;
    const [ack, ...others] = exchanges.filter(
      (e) =>
        e.kind === "confirmation_readback" &&
        e.session_id === slot.voice_session_id &&
        e.confirmation_id === slot.confirmation_id,
    );
    requireCheck(
      ack?.data?.armed === true && !others.length,
      "missing_playback_ack",
    );
    const armed = {
      session: ack.session_id,
      confirmation: ack.confirmation_id,
      sequence: ack.data.playback_sequence ?? ack.data.playbackSequence,
      generation: ack.data.playback_generation ?? ack.data.playbackGeneration,
    };
    await readback.beforeAnswer(links.caller, armed);
    trace.before = await modules.effects(run);
    signal.throwIfAborted();
    play(clips[1]);
    const result = await wait(
      async () => {
        const s = await read(armed.confirmation);
        return s?.state === "consumed" && s.receipt_status === "succeeded" && s;
      },
      "booking_timeout",
      12500,
    );
    const decision = state.notes.find((n) => n.type === "judged");
    requireCheck(
      decision?.clip === script.consent &&
        decision.decision === "confirm" &&
        result.order_id &&
        result.voice_session_id === armed.session,
      "unbound_answer",
    );
    const [exchange, ...duplicates] = exchanges.filter(
      (e) =>
        e.name === "respond_to_confirmation" &&
        e.session_id === armed.session &&
        e.decision === "confirm" &&
        e.data?.outcome === "ok",
    );
    const context = exchange?.context;
    const heardByWorker = context?.confirmationUtterance;
    const called = state.notes.find(
      (n) => n.type === "called" && n.call?.name === "respond_to_confirmation",
    );
    requireCheck(
      !duplicates.length &&
        context?.voiceSessionId === armed.session &&
        called?.call?.args?.decision === "confirm" &&
        called.call.args.proposal_ref === slot.proposal_ref &&
        called.call.done.call_id === context.providerCallId &&
        called.call.done.response_id === context.providerResponseId &&
        heardByWorker?.providerCallId === context.providerCallId &&
        heardByWorker?.providerResponseId === context.providerResponseId &&
        heardByWorker?.confirmationId === armed.confirmation &&
        heardByWorker.playbackGeneration === armed.generation &&
        heardByWorker.startedAfterPlaybackSeq === armed.sequence &&
        context.sourceUtteranceRefs?.length === 1 &&
        context.sourceUtteranceRefs[0] === heardByWorker.sourceUtteranceRef,
      "decision_drift",
    );
    trace.order = digestBytes(result.order_id);
    trace.confirmation = digestBytes(armed.confirmation);
    trace.receipt = result.receipt_status;
    trace.decision = result.decision;
    trace.effects = await modules.effects(run);
    requireCheck(
      trace.effects.orders === 1 &&
        trace.effects.receipts === 1 &&
        trace.effects.consumed === 1 &&
        trace.effects.dispatch === 1,
      "booking_count",
    );
    await wait(() => heard().length >= 2, "booking_response_timeout", 7000);
    const answer = {
      session: armed.session,
      confirmation: armed.confirmation,
      decision: decision.decision,
      receivedFrames,
      inputEpoch: result.input_epoch,
      utterance: heardByWorker,
      principalId: "isolated-voice-media-worker",
      sourceUtteranceRefs: context.sourceUtteranceRefs,
    };
    trace.armedEpoch = slot.input_epoch;
    trace.answerEpoch = result.input_epoch;
    const booked = await readback.booking(answer);
    trace.booking = booked.status;
    ua.hangup();
    hangup = true;
    await wait(() => frames.some((f) => f.type === "closed"), "ua_not_closed");
    requireCheck((await ua.exited).code === 0, "booking_ua_failed");
    await delay(300, undefined, { signal });
    await finish(capture);
    capture = undefined;
    const bytes = readFileSync(pcap),
      media = readCapture(bytes);
    requireCheck(
      media.callId === callId &&
        media.hangupCause === 16 &&
        !readCall(bytes).afterBye,
      "booking_hangup",
    );
    trace.pcap = digestBytes(bytes);
    for (const name of ["uaToPbx", "pbxToUa"]) {
      const track = media[name];
      requireCheck(track.wav && !track.counters.lostPackets, "booking_media");
      writeFileSync(directory + "/booking-" + name + ".wav", track.wav, {
        flag: "wx",
        mode: 0o600,
      });
      trace[name] = { ...track.counters, sha256: digestBytes(track.wav) };
    }
    await wait(
      async () =>
        !peer.open() &&
        (await carrierEnded(run, fixture, links.caller, armed.session)) &&
        (await current.emptyPbx(signal)),
      "booking_not_closed",
    );
    const settled = await modules.readSettlement(run, armed.session);
    trace.settlement = settled.report;
    trace.effects = await modules.effects(run);
    return { booked, verifyDispatch: readback.dispatch };
  } catch (error) {
    // A line number in this pinned checkout locates failed invariants
    // without exporting a stack, a database value or a provider payload.
    trace.failedAt = /\/(drive-call\.mjs|readback\.ts|database\.ts):(\d+):/u
      .exec(error?.stack)
      ?.slice(1);
    throw error;
  } finally {
    if (peer) {
      trace.events = peer.state.tools.events;
      trace.notes = peer.state.notes.map((n) => ({
        type: n.type,
        prompt: n.prompt,
        clip: n.clip,
        tool: n.call?.name,
        outcome: n.output?.outcome,
      }));
    }
    if (started && !hangup) ua.hangup();
    const releases = await Promise.allSettled([
      started ? ua.exited : null,
      finish(capture),
      peer?.close(),
    ]);
    writeFileSync(directory + "/booking.json", JSON.stringify(trace, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    requireCheck(
      releases.every((r) => r.status === "fulfilled"),
      "booking_cleanup",
    );
  }
}

// The Worker keeps the original audience. The observer only forwards API
// requests in this network, with the existing upstream SHA check enabled.
export async function observeBookingApi({ baseUrl, candidateSha, port }) {
  const { createApiObserverCore, classifyVoiceApiEndpoint } =
    await import("../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs");
  const exchanges = [];
  const core = createApiObserverCore({
    upstreamBaseUrl: baseUrl,
    expectedCandidateSha: candidateSha,
  });
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const path = new URL(req.url, baseUrl).pathname;
      const endpoint = classifyVoiceApiEndpoint(req.method, path);
      const reply = await core.handleRequest({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      if (
        ["tool_execution", "confirmation_readback"].includes(endpoint.kind) &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300
      ) {
        const request = JSON.parse(body);
        const data = JSON.parse(reply.body).data;
        exchanges.push({
          ...endpoint,
          name: request.toolCall?.name,
          decision: request.toolCall?.args?.decision,
          context: request.trustedContext,
          data,
        });
      }
      res.writeHead(reply.statusCode, reply.headers);
      res.end(reply.body);
    } catch {
      res.destroy();
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    exchanges,
    async close() {
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
      requireCheck(!core.getShaStatus().sha_mismatch_detected, "api_sha_drift");
    },
  };
}
