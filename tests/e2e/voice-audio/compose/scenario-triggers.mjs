// Common SIP driver for the event-only rows. No CLI, provider authorization or
// case verdict lives here. In particular an ended trigger can still have audio
// in flight and a case can still have unobserved probes.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import {
  isTriggerPlan,
  loadTriggers,
  triggerRows,
  triggerText,
  TRIGGER_ROWS,
} from "../scenario/audio-triggers.mjs";
import { createCallSource, createRunClock } from "../scenario/call-source.mjs";
import {
  auditOutcome,
  countPlays,
  createTriggerRun,
  EXTERNAL_OBSERVATIONS,
  HANGUP_BASES,
} from "../scenario/trigger-execution.mjs";
import { checkCallbackRace, diagnostics } from "./callback-race.mjs";
import { createUaCaller } from "../scenario/ua-caller.mjs";
import {
  isToolExecutionRoute,
  observeTriggerIngress,
  trackTriggerSource,
} from "./trigger-source-attribution.mjs";

function check(ok, code) {
  if (!ok) throw Object.assign(Error(code), { code });
}

export async function loadScenarioTriggers({
  candidateSha,
  grantCases,
  grantedClips,
  env,
}) {
  const rows = triggerRows(loadCaseMap());
  const library = await loadTriggers({
    candidateSha,
    grantCases,
    grantedClips,
    env,
  });
  check(
    isDeepStrictEqual(rows, library.rows) &&
      new Set(rows.map((row) => row.id)).size === rows.length,
    "trigger_catalog_out_of_date",
  );
  return library;
}

// A runtime can only advertise observations it actually has. Keep the
// occurrence clock, correlation and generation from the producer intact.
export function triggerObservations(plan, callIdHash, feeds, clock, hashId) {
  const needed = new Set(plan.turns.flatMap((turn) => turn.after));
  const provides = EXTERNAL_OBSERVATIONS.filter(
    (type) => needed.has(type) && typeof feeds?.[type] === "function",
  );
  return {
    provides,
    subscribe({ event, error }) {
      const off = [];
      let stopped = false;
      const release = () => {
        stopped = true;
        for (const remove of off.splice(0).reverse()) remove();
      };
      const stop = () => {
        if (stopped) return;
        release();
        error();
      };
      try {
        for (const type of provides) {
          const remove = feeds[type]({
            callIdHash,
            caseId: plan.case_id,
            clock,
            proposalHash: (value) => hashId("proposal", value),
            event(value) {
              if (stopped) return;
              if (value?.type !== type || value.callIdHash !== callIdHash)
                return stop();
              event(value);
            },
            error: stop,
          });
          check(typeof remove === "function", "invalid_trigger_subscription");
          if (stopped) {
            remove();
            break;
          }
          off.push(remove);
        }
        return release;
      } catch (cause) {
        release();
        throw cause;
      }
    },
  };
}

// Fail before even opening a media observer. Check again at dial: an approved
// recording can disappear from the library while resources are being acquired.
export function scenarioGaps(plan, observations) {
  check(
    isTriggerPlan(plan) && plan.transport_only === false,
    "invalid_trigger_plan",
  );
  if (plan.missing.length) return plan.missing;
  if (plan.case_id === "VA-H11") {
    const required = [
      ["requestHandoff", "reservation"],
      ["requestCallback", "originalContact"],
      ["confirmCallback", "armedReadback"],
      ["confirmCallback", "raceBarrier"],
      ["confirmCallback", "callbackReceipt"],
      ["confirmCallback", "pairedRecording"],
    ];
    const gaps = required
      .filter(
        ([, name]) => typeof observations?.callback?.[name] !== "function",
      )
      .map(([role, observation]) => ({
        case_id: plan.case_id,
        role,
        reason: "missing_observation",
        observation,
      }));
    const adapter = observations?.callback;
    if (
      ["agent_first", "withdrawal_failed"].includes(adapter?.race) &&
      adapter.handoffRecordingClock !== true
    )
      gaps.push({
        case_id: plan.case_id,
        role: "confirmCallback",
        reason: "missing_observation",
        observation: "handoffRecordingClock",
      });
    return gaps;
  }
  return plan.turns.flatMap(({ role, after }) =>
    after
      .filter(
        (type) =>
          EXTERNAL_OBSERVATIONS.includes(type) &&
          !observations?.provides.includes(type),
      )
      .map((observation) => ({
        case_id: plan.case_id,
        role,
        reason: "missing_observation",
        observation,
      })),
  );
}

export function triggerClips(plan, playbackAssets) {
  check(
    !plan.missing.length &&
      isTriggerPlan(plan) &&
      plan.transport_only === false,
    "invalid_trigger_plan",
  );
  return [...plan.turns, ...(plan.detour ? [plan.detour] : [])].map((turn) => {
    const { transcoded } =
      playbackAssets.find((a) => a.transcoded.sha256 === turn.pcmu_sha256) ??
      {};
    check(
      transcoded &&
        turn.recognisable &&
        turn.media.transcoded_sha256 === transcoded.sha256,
      "trigger_clip_unavailable",
    );
    const ulaw = readFileSync(new URL(transcoded.location));
    check(
      ulaw.length &&
        ulaw.length % 160 === 0 &&
        digestBytes(ulaw) === turn.pcmu_sha256,
      "trigger_clip_changed",
    );
    const clip = { id: turn.key, sha256: turn.pcmu_sha256, ulaw };
    // The Worker checks a separate transcript of the recognised PCMU.
    // No transcript is returned by the peer for an unmatched input.
    if (turn.role === "confirmCallback") {
      clip.text = triggerText(turn.source);
      check(
        clip.text && digestBytes(clip.text) === turn.text_sha256,
        "trigger_callback_transcript",
      );
    }
    return clip;
  });
}

export async function prepareScenario({
  library,
  id,
  feeds,
  callback,
  clock = createRunClock(),
}) {
  const plan = await library.prepare(id);
  const hashId = createCorrelationHasher(randomBytes(32));
  const callId = randomUUID() + "@compose";
  const callIdHash = hashId("call", callId);
  const observations = triggerObservations(
    plan,
    callIdHash,
    feeds,
    clock,
    hashId,
  );
  if (id === "VA-H11") observations.callback = callback;
  const gaps = scenarioGaps(plan, observations);
  const trace = {
    case_id: id,
    kind: plan.kind,
    reference_case_id: plan.reference_case_id,
    formal_status: "not_run",
    transport_only: false,
    probes: plan.probes,
    ...(plan.ending === "hangup" && { hangupBasis: HANGUP_BASES.COMMITTED }),
    dialed: false,
    gaps,
    reason: gaps.length
      ? plan.missing.length
        ? "missing_material"
        : "missing_observation"
      : "not_started",
  };
  return {
    library,
    plan,
    clock,
    hashId,
    callId,
    callIdHash,
    observations,
    trace,
  };
}

/** Only the source for this UA can release a command. A judge returns an
 * observed role key, never a clip, fallback ordinal or the caller's text. */
export function createScenarioCall(
  context,
  {
    directory,
    signal,
    handoff,
    expectedSession,
    readReceipt,
    readPendingBooking,
    judge,
    timeoutMs = 18_000,
    makeUa = createUaCaller,
  },
) {
  const {
    library,
    plan,
    callId,
    callIdHash,
    hashId,
    clock,
    observations,
    trace,
  } = context;
  check(
    !scenarioGaps(plan, observations).length && !trace.dialed,
    "trigger_not_ready",
  );
  const frames = [];
  const assets = library.playbackAssets;
  const clips = triggerClips(plan, assets);
  let stopped = false;
  let selecting = true;
  const hangup = () => {
    if (trace.dialed && !stopped) {
      stopped = true;
      ua.hangup();
    }
  };
  const ua = makeUa({
    directory,
    playbackAssets: assets,
    assetRoot: new URL(".", import.meta.url),
    clock,
    onFrame(frame) {
      frames.push(frame);
      if (frame.callId !== undefined && frame.callId !== callId)
        return line.observeUa({ type: "calling", callId: frame.callId });
      line.observeUa(frame);
    },
  });
  const line = createCallSource({
    caseId: plan.reference_case_id,
    callId,
    hashId,
    clock,
    handoff,
    readReceipt,
    readPendingBooking,
    ua: {
      dial(id, options) {
        signal.throwIfAborted();
        check(
          !trace.dialed &&
            !scenarioGaps(plan, observations).length &&
            id === callId &&
            library.playbackAssets.every((asset) => assets.includes(asset)),
          "invalid_trigger_dial",
        );
        triggerClips(plan, library.playbackAssets);
        ua.dial(id, { ...options, pairedClock: true });
        trace.dialed = true;
      },
      play: (media) => ua.play(media),
      hangup,
    },
    async selectTurn({ phase, audio }) {
      if (!selecting || phase !== "completed") return;
      const key = await judge?.(audio);
      if (!selecting || key == null) return;
      const role = TRIGGER_ROWS[plan.case_id].roles.find((r) => r.key === key);
      check(role && role.hear !== "readback", "foreign_prompt");
      return { turnId: role.key };
    },
  });
  trackTriggerSource(line, context, { frames });
  function healthy() {
    const d = line.diagnostics();
    if (
      d.failure ||
      d.foreign.ari ||
      d.foreign.voiceApi ||
      d.unmatchedTools.length ||
      d.missing.length
    ) {
      trace.sourceError = {
        foreign: d.foreign,
        unmatched: d.unmatchedTools.map((t) => t.name),
        missing: d.missing,
        failure: d.failure,
      };
      check(false, "trigger_source_error");
    }
  }
  let run;
  function start() {
    check(!run && line.callIdHash === callIdHash, "invalid_trigger_dial");
    run = createTriggerRun({
      plan,
      callIdHash,
      source: line.source,
      clock,
      timeoutMs,
      signal,
      observations,
      hashId,
      hangupBasis: trace.hangupBasis,
      send(command) {
        signal.throwIfAborted();
        healthy();
        check(
          !stopped &&
            command.callIdHash === callIdHash &&
            (!expectedSession || command.sessionIdHash === expectedSession()) &&
            command.case_id === plan.case_id,
          "foreign_trigger_command",
        );
        if (command.role === "confirmCallback")
          observations.callback.armedReadback(command);
        line.send(command);
      },
    });
    // The response to cancel_handoff can end mid-speech at BYE. After the
    // final command there is no caller role to select. Keep observing the
    // wire, playback receipts and the UA until the dialog has closed.
    const finishSelection = () => {
      selecting = false;
    };
    run.done.then(finishSelection, finishSelection);
    return run;
  }
  function played(result) {
    healthy();
    const { played } = line.diagnostics();
    const plays = countPlays(result, played);
    const commands = result.commands.filter((c) => c.type === "play");
    check(
      plays.played > 0 &&
        plays.requested === plays.played &&
        plays.played === played.length &&
        played.every(
          (p, i) =>
            p.startedAtMs >= commands[i].atMs &&
            p.sha256 === commands[i].media.transcoded_sha256 &&
            (i === 0 || p.startedAtMs >= played[i - 1].endedAtMs),
        ),
      "trigger_playback_incomplete",
    );
    trace.plays = plays;
    trace.events = line
      .recording()
      .map(
        ({
          type,
          atMs,
          name,
          attemptIdHash,
          leaseIdHash,
          ownerIdHash,
          agentChannelIdHash,
          proposalIdHash,
          playbackIdHash,
          playbackGeneration,
          workerSessionIdHash,
          toolCallIdHash,
          receiptIdHash,
          outcome,
        }) => ({
          type,
          atMs,
          name,
          attemptIdHash,
          ...(trace.race && {
            leaseIdHash,
            ownerIdHash,
            agentChannelIdHash,
            proposalIdHash,
            playbackIdHash,
            playbackGeneration,
            workerSessionIdHash,
            toolCallIdHash,
            receiptIdHash,
            outcome,
          }),
        }),
      );
    trace.commands = commands.map(
      ({
        role,
        atMs,
        sessionIdHash,
        playbackIdHash,
        proposalIdHash,
        playbackGeneration,
      }) => ({
        playbackGeneration,
        role,
        atMs,
        sessionIdHash,
        playbackIdHash,
        proposalIdHash,
      }),
    );
    trace.callIdHash = callIdHash;
  }
  return { line, ua, frames, clips, hangup, start, played, healthy };
}

export async function auditScenario(context, result, readers) {
  const { hashId, clock, trace, plan } = context;
  check(
    result.case_id === plan.case_id &&
      result.commands[0]?.callIdHash === context.callIdHash &&
      (plan.ending !== "hangup" ||
        result.ending?.basis === HANGUP_BASES.COMMITTED),
    "foreign_trigger_ending",
  );
  const audit = await auditOutcome({
    result,
    hashId,
    clock,
    timeoutMs: 6000,
    readers,
  });
  trace.audit = audit;
  trace.ending = result.ending;
  check(
    !audit.missing.length && !audit.violated.length,
    "trigger_audit_incomplete",
  );
}

// The Worker creates a second PJSIP leg before dialing the operator. Only
// the channel reserved by this session's API may be a seat rather than a
// second inbound call. It may never publish caller events.
export function reservedSeat(event, reservation, proof, fixture, carrier) {
  const { channel, args } = event;
  if (event.type !== "StasisStart" || args?.[0] !== "drts-handoff")
    return false;
  const prefix = "PJSIP/" + fixture.agentEndpoint + "-";
  check(
    reservation &&
      proof &&
      carrier &&
      channel?.id &&
      reservation.voice_session_id === proof.voiceSessionId &&
      reservation.carrier_channel_id === carrier &&
      reservation.agent_id === fixture.agentId &&
      reservation.endpoint_name === fixture.agentEndpoint &&
      reservation.agent_channel_id === channel.id &&
      channel.id !== carrier &&
      channel.name?.startsWith(prefix) &&
      /^[a-f0-9]{8}$/u.test(channel.name.slice(prefix.length)) &&
      isDeepStrictEqual(args, [
        "drts-handoff",
        proof.voiceSessionId,
        channel.id,
      ]),
    "foreign_trigger_seat",
  );
  return true;
}

// Observe the Worker's actual exchanges through the existing SHA-checking
// proxy. Only a confirmed operation may be held. The independent PG read
// and same-dialog BYE must both finish before R09 releases its response.
export function triggerApi({
  context,
  line,
  healthy,
  trigger,
  readCall,
  query,
  wait,
  onFailure,
}) {
  const { plan, hashId, trace } = context;
  let resend, reservation;
  async function observe(url, request, forward) {
    let reply;
    let tool;
    if (isToolExecutionRoute(url, request)) {
      try {
        const rawBody =
          typeof request?.body === "string"
            ? request.body
            : ArrayBuffer.isView(request?.body)
              ? Buffer.from(
                  request.body.buffer,
                  request.body.byteOffset,
                  request.body.byteLength,
                ).toString("utf8")
              : undefined;
        const parsed = rawBody !== undefined ? JSON.parse(rawBody) : undefined;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          tool = parsed.toolCall;
        }
      } catch {
        tool = undefined;
      }
    }
    const confirmation =
      plan.ending &&
      tool?.name === "respond_to_confirmation" &&
      tool.args?.decision === "confirm";
    let lost = false;
    const ingress = observeTriggerIngress(line, url, request);
    const through = line.observeFetch(async () => {
      // observeFetch has already joined the request to ARI admission and
      // the provider wire. A foreign tool must not reach the product API.
      healthy();
      reply = context.observations?.callback
        ? await context.observations.callback.raceBarrier(url, request, forward)
        : await forward();
      check(reply.statusCode !== 429, "trigger_api_rate_limited");
      if (
        url.endsWith("/pbx-handoff-reservation") &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300
      ) {
        const seat = JSON.parse(reply.body).data?.reservation;
        if (seat) {
          const body = JSON.parse(request.body);
          check(
            !reservation &&
              seat.agent_channel_id &&
              seat.agent_channel_id === body.agentChannelId &&
              seat.carrier_channel_id === body.carrierChannelId &&
              url.endsWith(
                "/sessions/" +
                  encodeURIComponent(seat.voice_session_id) +
                  "/pbx-handoff-reservation",
              ),
            "unbound_trigger_seat",
          );
          reservation = seat;
        }
      }
      if (confirmation && reply.statusCode >= 200 && reply.statusCode < 300) {
        check(!resend, "second_trigger_confirmation");
        const row = await readCall();
        const data = JSON.parse(reply.body).data;
        check(
          row &&
            data?.tool === tool.name &&
            data.outcome === "ok" &&
            row.receiptStatus === "succeeded" &&
            row.receiptId &&
            row.orderId &&
            row.confirmationState === "consumed" &&
            row.proposalRef === tool.args.proposal_ref &&
            row.operationRef === data.data?.operation_ref &&
            data.data.booking_ref === row.orderId &&
            hashId("session", row.sessionId) ===
              trigger.commands().at(-1)?.sessionIdHash &&
            hashId("proposal", row.proposalRef) ===
              trigger.commands().at(-1)?.proposalIdHash,
          "unbound_trigger_receipt",
        );
        resend = { forward, operation: row.operationRef, order: row.orderId };
        if (plan.ending === "lost_reply") {
          const { rows } = await query(
            `SELECT r.xmin::text receipt, c.xmin::text confirmation, a.xmin::text audit,
              floor(extract(epoch FROM r.created_at)*1000)::float8 AS "startedAtMs",
              floor(extract(epoch FROM o.created_at)*1000)::float8 AS "orderCreatedAtMs"
            FROM voice.command_receipt r JOIN ops.phase1_owned_orders o ON o.order_id=r.order_id
            JOIN voice.booking_audit_intent a ON a.command_id=r.command_id AND a.order_id=r.order_id
            JOIN voice.confirmation c ON c.intent_id=r.intent_id AND c.confirmation_id=$2
            WHERE r.command_id=$1 AND c.voice_session_id=$3`,
            [row.receiptId, row.confirmationId, row.sessionId],
          );
          check(
            rows.length === 1 &&
              trigger.authorizeReplyLoss({ ...row, transaction: rows[0] })?.ok,
            "reply_loss_refused",
          );
          lost = true;
          throw Error("committed_reply_lost");
        }
      }
      return new Response(
        [204, 205, 304].includes(reply.statusCode) ? null : reply.body,
        { status: reply.statusCode },
      );
    });
    try {
      if (ingress?.rejectBeforeObserve?.()) {
        healthy();
        check(false, "trigger_source_error");
      }
      const operation = through(url, request);
      ingress?.entered?.();
      await operation;
      if (confirmation && plan.ending === "hangup" && resend) {
        check(
          trigger.commands().at(-1)?.type === "hangup",
          "missing_trigger_hangup",
        );
        await wait(
          () => line.recording().some((e) => e.type === "sip_bye"),
          "missing_trigger_bye",
          5000,
        );
        trace.responseHeldThroughBye = true;
      }
      ingress?.completed?.();
      return reply;
    } catch (error) {
      if (!lost) onFailure(error);
      throw error;
    } finally {
      ingress?.done?.(reply);
    }
  }
  return {
    observe,
    reservation: () => reservation,
    async replay() {
      const once = resend;
      resend = undefined;
      check(once, "no_trigger_replay");
      const reply = await once.forward();
      const { data } = JSON.parse(reply.body);
      check(
        reply.statusCode >= 200 &&
          reply.statusCode < 300 &&
          data?.outcome === "ok" &&
          data.tool === "respond_to_confirmation" &&
          data.data?.operation_ref === once.operation &&
          data.data?.booking_ref === once.order &&
          data.data?.idempotent_replay === true,
        "trigger_replay_refused",
      );
      return { outcome: "idempotent_replay", orderId: data.data.booking_ref };
    },
  };
}

export function triggerReaders({
  context,
  run,
  fixture,
  modules,
  channel,
  proof,
  before,
  readCall,
  replay,
  readMediaStop,
  readRecording,
}) {
  const { hashId } = context;
  return {
    readCall,
    replay,
    readMediaStop,
    readRecording,
    async readEffects() {
      const after = await modules.triggerDb.countEffects(run);
      return Object.fromEntries(
        Object.entries(after).map(([name, n]) => [name, n - before[name]]),
      );
    },
    async readCarrier() {
      const { rows } = await run.database.query(
        `SELECT leg_id AS "legId", extract(epoch FROM ended_at)::float8*1000 AS "endedAtMs"
          FROM voice.call_leg WHERE voice_session_id=$1 AND leg_role='inbound_carrier'
          AND provider_account_id=$2 AND provider_leg_id=$3 AND leg_id=$4 AND ended_at>=started_at`,
        [
          proof.voiceSessionId,
          fixture.providerAccountId,
          channel,
          proof.carrierLegId,
        ],
      );
      check(rows.length === 1, "missing_trigger_carrier");
      return rows[0];
    },
    async readFollowUp() {
      const row = await readCall();
      const { rows } = await run.database.query(
        `SELECT w.work_type FROM voice.work_item w
        JOIN voice.booking_audit_intent a USING (command_id)
        WHERE w.command_id=$1 AND w.voice_session_id=$2 AND a.order_id=$3`,
        [row.receiptId, proof.voiceSessionId, row.orderId],
      );
      return {
        operationIdHash: hashId("operation", row.operationRef),
        saved: ["notify_booking_result", "publish_booking_audit"].every(
          (type) => rows.some((w) => w.work_type === type),
        ),
      };
    },
  };
}

// Isolated acceptance reopens the original corpus and each capture. This
// receipt is deliberately separate from the CLI's ten smoke obligations.
export async function verifyTriggerDiagnostics({
  directory,
  candidateSha,
  runNamespaceHash,
}) {
  const { readBookingCapture } = await import("./booking-consent.mjs");
  const { contiguousPlayback } = await import("./booking-integration.mjs");
  const { readCall } = await import("../rtp/pbx-capture.mjs");
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  const refused = [];
  const missingObservations = [];
  const calls = new Set();
  let played = 0;
  const races = [];
  const identities = new Set();
  for (const { id, race, file } of diagnostics(library.rows)) {
    const { plan, trace: expected } = await prepareScenario({
      library,
      id,
      callback: race ? { race } : undefined,
    });
    const trace = JSON.parse(
      readFileSync(directory + "/trigger-" + file + ".json"),
    );
    const root = directory + "/" + file;
    // On replay the live observers have already been released. Recognise
    // only named preflight gaps, in order, with no extra fields or media.
    // A refusal cannot satisfy any race in isolated-check.
    const gaps =
      race && !plan.missing.length
        ? expected.gaps.filter((gap) =>
            trace.gaps.some((g) => isDeepStrictEqual(g, gap)),
          )
        : expected.gaps;
    check(
      trace.candidateSha === candidateSha &&
        trace.runNamespaceHash === runNamespaceHash &&
        trace.case_id === id &&
        trace.kind === plan.kind &&
        trace.reference_case_id === plan.reference_case_id &&
        trace.formal_status === "not_run" &&
        trace.transport_only === false &&
        !trace.failure &&
        isDeepStrictEqual(trace.probes, plan.probes) &&
        trace.race === race &&
        isDeepStrictEqual(trace.gaps, gaps) &&
        trace.hangupBasis === expected.hangupBasis,
      "trigger_trace_mismatch",
    );
    if (gaps.length) {
      check(
        !existsSync(root) &&
          isDeepStrictEqual(trace, {
            ...expected,
            gaps,
            ...(race && { race }),
            candidateSha,
            runNamespaceHash,
          }),
        "trigger_unexpected_dial",
      );
      if (race && !plan.missing.length)
        missingObservations.push({
          race,
          observations: gaps.map((g) => g.observation),
        });
      refused.push(id);
      continue;
    }
    const bytes = readFileSync(root + "/call.pcap");
    const captured = readBookingCapture(bytes, 0);
    check(
      !calls.has(captured.callId) &&
        trace.pcap === digestBytes(bytes) &&
        trace.callerPackets === captured.caller.packets &&
        trace.byeMs === captured.endedMs - captured.inviteMs,
      "trigger_capture_mismatch",
    );
    calls.add(captured.callId);
    checkTriggerPlayback(plan, trace);
    const media = readCall(bytes, 0).packets;
    const packets = media.filter(
      (p) => p.direction === "caller" && p.payloadType === 0,
    );
    let last = 0;
    const ranges = [];
    for (const { ulaw } of triggerClips(plan, library.playbackAssets)) {
      const range = contiguousPlayback(packets, ulaw);
      check(range[0].atUs > last, "trigger_packet_order");
      last = range.at(-1).atUs;
      ranges.push(range);
    }
    if (race) {
      const { voice } = await import("../faults/isolated/provider-peer.mjs");
      const { toneMs, decodeUlaw, SEAT_TONE } =
        await import("../scenario/seat-audio.mjs");
      const inbound = media.filter(
        (p) => p.direction === "callee" && p.payloadType === 0,
      );
      const question = contiguousPlayback(inbound, voice("other"));
      const readback = contiguousPlayback(inbound, voice("readback"));
      const after = inbound.filter((p) => p.atUs > last);
      const heard = toneMs(
        decodeUlaw(Buffer.concat(after.map((p) => p.payload))),
        SEAT_TONE.hz,
      );
      // The archive is the original call's own two tracks, up to its end.
      // The seat must be in it, or it stopped at the change of speaker.
      const [, recorded] = ["inbound", "outbound"].map((name) => {
        const pcm = readFileSync(root + "/" + name + ".pcm");
        check(
          digestBytes(pcm) === trace.recording[name + "Sha256"] &&
            pcm.length === trace.recording.durationMs * 16,
          "trigger_callback_archive",
        );
        return toneMs(new Int16Array(new Uint8Array(pcm).buffer), SEAT_TONE.hz);
      });
      check(
        race === "callback_first"
          ? recorded === 0
          : recorded >= SEAT_TONE.ms * 0.8,
        "trigger_callback_archive",
      );
      check(
        trace.callback.readback.marker === digestBytes(voice("readback")) &&
          ranges[0].at(-1).atUs < question[0].atUs &&
          question.at(-1).atUs < ranges[1][0].atUs &&
          ranges[1].at(-1).atUs < readback[0].atUs &&
          readback.at(-1).atUs < ranges[2][0].atUs &&
          (race === "callback_first"
            ? heard === 0
            : heard >= SEAT_TONE.ms * 0.8),
        "trigger_callback_media",
      );
      for (const key of [
        trace.sessionIdHash,
        trace.channel,
        trace.seatChannel,
        trace.transfer.attempt,
        trace.callback.readback.confirmation,
        trace.callback.readback.proposal,
        trace.recording.captureSha256,
        trace.recording.manifestSha256,
      ]) {
        check(!identities.has(key), "trigger_reused_callback");
        identities.add(key);
      }
      races.push({
        race,
        seatMs: heard,
        recordedSeatMs: recorded,
        recordingMs: trace.recording.durationMs,
        stasisLagMs: trace.callback.stasisLagMs,
        scheduled: trace.callback.scheduled,
        owner: trace.callback.owner,
        manifest: trace.recording.manifestSha256,
      });
    }
    played += trace.plays.played;
  }
  return {
    rows: library.rows.length,
    races,
    missingObservations,
    dialed: calls.size,
    played,
    refused,
    formalPasses: 0,
  };
}

export function checkTriggerPlayback(plan, trace) {
  const hash = (value) =>
    typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  const { commands, events, plays, transfer } = trace;
  const event = (type) => events.find((e) => e.type === type);
  check(
    trace.dialed === true &&
      trace.released === true &&
      trace.reason === "triggers_complete" &&
      hash(trace.sessionIdHash) &&
      hash(trace.callIdHash) &&
      hash(trace.channel) &&
      hash(trace.bridge) &&
      trace.consent?.digit === "1" &&
      event("sip_bye") &&
      commands.length === plan.turns.length &&
      plays.requested === commands.length &&
      plays.played === commands.length &&
      plays.clips.length === commands.length &&
      plan.turns.every(({ role, pcmu_sha256 }, i) => {
        const c = commands[i],
          clip = plays.clips[i];
        return (
          c.role === role &&
          c.sessionIdHash === trace.sessionIdHash &&
          c.atMs >= (i ? commands[i - 1].atMs : event("session_ready")?.atMs) &&
          c.atMs < event("sip_bye").atMs &&
          clip.role === role &&
          clip.pcmu_sha256 === pcmu_sha256 &&
          clip.spokenMs > 0
        );
      }),
    "trigger_playback_mismatch",
  );
  if (plan.case_id === "VA-H11") checkCallbackRace(trace);
  if (["VA-H06", "VA-H07"].includes(plan.case_id)) {
    const request = event("handoff_requested");
    const withdraw = event("handoff_withdrawn");
    check(
      transfer?.ringing === true &&
        hash(trace.seatChannel) &&
        trace.seatChannel !== trace.channel &&
        hash(trace.recording?.manifestSha256) &&
        hash(transfer.attempt) &&
        hash(transfer.lease) &&
        request?.attemptIdHash === transfer.attempt &&
        request.atMs >= commands[0].atMs &&
        !event("handoff_connected") &&
        (plan.case_id === "VA-H06"
          ? hash(trace.prompt) &&
            hash(commands[1].playbackIdHash) &&
            commands[1].atMs >= request.atMs &&
            transfer.queue === "cancelled" &&
            withdraw?.attemptIdHash === transfer.attempt &&
            withdraw.atMs >= commands[1].atMs &&
            withdraw.atMs === transfer.withdrawn &&
            withdraw.atMs <= event("sip_bye").atMs
          : transfer.queue === "bridging" && !withdraw),
      "trigger_transfer_mismatch",
    );
  }
  check(
    plan.ending || hash(trace.recording?.manifestSha256),
    "trigger_unsealed_recording",
  );
  if (plan.ending)
    check(
      trace.audit?.missing.length === 0 &&
        trace.audit.violated.length === 0 &&
        (plan.ending !== "hangup" ||
          (trace.responseHeldThroughBye === true &&
            hash(trace.recording?.manifestSha256))),
      "trigger_audit_mismatch",
    );
}
