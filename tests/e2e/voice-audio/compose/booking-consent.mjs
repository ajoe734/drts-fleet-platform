import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { matchesHeardNoticeAudio } from "../scenario/ua-caller.mjs";
// B01 only. The isolated PJSUA2 sends RFC 4733 on its PCMU sequence
// space. The PBX notice, same-leg DTMF receipt and consent policy are
// checked separately. This reader cannot grant recording permission.
import {
  CALLER_HZ,
  countTone,
  hangupCause,
} from "../asterisk/isolated/capture.mjs";
import { REPLY_HZ } from "../asterisk/isolated/provider-double.mjs";
import {
  PBX_SIP_PORT,
  loopbackCallerPorts,
  readCall,
  readUdpDatagrams,
  requireValue as check,
} from "../rtp/pbx-capture.mjs";
import {
  analyzeTrackPackets,
  buildTrackWav,
  PCMU_SILENCE_BYTE,
  reconstructTrackPcm,
} from "../rtp/track-analysis.mjs";
import { parseSipMessage } from "../sip-to-llm-sim/sip-rtp-ua.mjs";

const FRAME = 160;
const FRAME_US = 20_000;
const EVENT_REPORTS = 10;
const EVENT_WINDOW = 1920;

function eventType(sdp) {
  const lines = sdp.split(/\r?\n/u).map((s) => s.trim());
  const audio = lines.filter((s) => s.startsWith("m="));
  const match = /^m=audio (\d+) RTP\/AVP 0 (\d+)$/u.exec(audio[0]);
  check(
    audio.length === 1 &&
      match &&
      Number(match[1]) > 0 &&
      Number(match[1]) < 65535,
    "booking_media_sdp",
  );
  const pt = Number(match[2]);
  check(pt >= 96 && pt <= 127, "booking_event_pt");
  const settings = lines.slice(lines.indexOf(audio[0]) + 1);
  const maps = settings.filter((s) => /^a=rtpmap:/iu.test(s));
  const formats = settings.filter((s) => /^a=fmtp:/iu.test(s));
  check(
    maps.length === 2 &&
      maps.some((s) => /^a=rtpmap:0 PCMU\/8000(?:\/1)?$/iu.test(s)) &&
      maps.some(
        (s) => s.toLowerCase() === "a=rtpmap:" + pt + " telephone-event/8000",
      ) &&
      formats.length === 1 &&
      ["0-15", "0-16"].some(
        (range) => formats[0] === "a=fmtp:" + pt + " " + range,
      ) &&
      lines.every((s) => !s.startsWith("a=ptime:") || s === "a=ptime:20"),
    "booking_event_mapping",
  );
  return pt;
}

function negotiate(datagrams, call, sipPort) {
  let offer, answer, bye;
  for (const { from, to, payload, atUs } of datagrams) {
    if (from !== sipPort && from !== PBX_SIP_PORT) continue;
    const sip = parseSipMessage(payload);
    const outbound = from === sipPort;
    check(
      sip.headers["call-id"] === call.callId &&
        to === (outbound ? PBX_SIP_PORT : sipPort),
      "booking_dialog",
    );
    if (sip.method === "INVITE") {
      check(
        outbound &&
          !offer &&
          atUs === call.inviteUs &&
          /^\d+ INVITE$/u.test(sip.headers.cseq),
        "booking_invite",
      );
      offer = sip;
    } else if (
      sip.statusCode === 200 &&
      sip.headers.cseq?.endsWith(" INVITE")
    ) {
      check(
        !outbound &&
          !answer &&
          atUs === call.answeredUs &&
          offer &&
          sip.headers.cseq === offer.headers.cseq,
        "booking_answer",
      );
      answer = sip;
    } else if (sip.method === "BYE") {
      check(outbound && !bye && atUs === call.byeUs, "booking_bye");
      bye = sip;
    }
  }
  check(
    offer && answer && bye && hangupCause(bye.headers.reason) === 16,
    "booking_hangup",
  );
  const pt = eventType(offer.body);
  check(pt === eventType(answer.body), "booking_event_negotiation");
  return pt;
}

function direction(call, name) {
  const rows = call.packets
    .filter((p) => p.direction === name)
    .map((p) => ({ ...p, arrivalMs: p.atUs / 1000 }));
  check(rows.length > 0, "booking_missing_direction");
  for (const [i, row] of rows.entries()) {
    check(row.atUs < call.byeUs && row.ssrc === rows[0].ssrc, "booking_stream");
    if (i)
      check(
        ((row.sequenceNumber - rows[i - 1].sequenceNumber) & 65535) === 1,
        "booking_sequence",
      );
  }
  return rows;
}

// The first packet starts a single 160 ms digit. The last two reports
// repeat its final duration, each with its own RTP sequence number.
function readEvent(rows, pt) {
  const first = rows.findIndex((p) => p.payloadType !== 0);
  const last = rows.findLastIndex((p) => p.payloadType !== 0);
  check(
    first >= 3 &&
      last - first + 1 === EVENT_REPORTS &&
      rows.length - last - 1 >= 3,
    "booking_event_window",
  );
  const start = rows[first];
  const resume = rows[last + 1];
  const timestampOffset = (start.timestamp - rows[first - 1].timestamp) >>> 0;
  const resumeOffset = (resume.timestamp - start.timestamp) >>> 0;
  check(
    timestampOffset === FRAME &&
      resumeOffset === EVENT_WINDOW &&
      !resume.marker,
    "booking_event_boundary",
  );
  for (let i = 0; i < EVENT_REPORTS; i++) {
    const p = rows[first + i];
    check(
      p.payloadType === pt &&
        p.payload.length === 4 &&
        p.marker === (i === 0) &&
        p.timestamp === start.timestamp,
      "booking_event_shape",
    );
    const [digit, flags, hi, lo] = p.payload;
    check(
      digit === 1 &&
        flags === (i >= 7 ? 0x8a : 0x0a) &&
        ((hi << 8) | lo) === Math.min(i + 1, 8) * FRAME,
      "booking_event_digit",
    );
  }
  // Compare the arrival clock to packet cadence, not the PCMU restart
  // timestamp. PJSUA2 advances the latter by 12 frames for 10 reports.
  for (let i = -1; i <= EVENT_REPORTS; i++) {
    check(
      Math.abs(rows[first + i].atUs - start.atUs - i * FRAME_US) <= FRAME_US,
      "booking_event_timing",
    );
  }
  return {
    before: rows.slice(0, first),
    after: rows.slice(last + 1),
    event: {
      pt,
      digit: "1",
      durationMs: 160,
      packets: EVENT_REPORTS,
      terminalReports: 3,
      firstUs: start.atUs,
      lastUs: rows[last].atUs,
      timestampOffset,
      resumeOffset,
      resumeMarker: resume.marker,
    },
  };
}

function audio(rows, allowPauses) {
  const stats = analyzeTrackPackets(rows);
  check(
    !stats.lostPacketCount &&
      !stats.duplicatePacketCount &&
      !stats.reorderedPacketCount &&
      (allowPauses || !stats.senderPauses.length),
    "booking_audio_integrity",
  );
  const pcm = reconstructTrackPcm(rows);
  check(
    !pcm.filledFrameCount && pcm.receivedFrameCount === rows.length,
    "booking_audio_gap",
  );
  return {
    ulaw: pcm.ulawBytes,
    jitterUs: Math.round(stats.jitterMs * 1000),
    pauses: stats.senderPauses.length,
    pausedSamples: pcm.pausedSampleCount,
  };
}
function track(rows, ulawBytes, jitterUs, pauses, pausedSamples, eventSamples) {
  return {
    ssrc: rows[0].ssrc,
    wav: Buffer.from(buildTrackWav({ ulawBytes })),
    counters: {
      packets: rows.length,
      payloadBytes: rows.length * FRAME,
      lostPackets: 0,
      jitterUs,
      pauses,
      pausedSamples,
      eventSamples,
      callerToneFrames: countTone(rows, CALLER_HZ),
      replyToneFrames: countTone(rows, REPLY_HZ),
    },
  };
}

/** Preserve the original packet capture. Only export hashed call identifiers. */
export function readBookingCapture(bytes, callerSlot) {
  const call = readCall(bytes, callerSlot);
  const { sip } = loopbackCallerPorts(
    callerSlot === undefined ? 0 : callerSlot,
  );
  check(call.callId && !call.afterBye, "booking_dialog");
  const pt = negotiate(readUdpDatagrams(bytes), call, sip);
  const { before, after, event } = readEvent(direction(call, "caller"), pt);
  const incoming = direction(call, "callee");
  check(
    incoming[0].atUs < event.firstUs && incoming.at(-1).atUs > event.lastUs,
    "booking_return_window",
  );
  const left = audio(before, false),
    right = audio(after, false),
    response = audio(incoming, true);
  // Preserve the original sample clock across the digit. Silence represents
  // time occupied by the event and is never counted as received audio.
  const samples = Buffer.concat([
    left.ulaw,
    Buffer.alloc(event.resumeOffset, PCMU_SILENCE_BYTE),
    right.ulaw,
  ]);
  const uaToPbx = track(
    [...before, ...after],
    samples,
    Math.max(left.jitterUs, right.jitterUs),
    0,
    0,
    event.resumeOffset,
  );
  const pbxToUa = track(
    incoming,
    response.ulaw,
    response.jitterUs,
    response.pauses,
    response.pausedSamples,
    0,
  );
  const ms = (us) => Math.round(us / 1000);
  return {
    callId: call.callId,
    inviteMs: ms(call.inviteUs),
    answeredMs: ms(call.answeredUs),
    endedMs: ms(call.byeUs),
    hangupCause: 16,
    event,
    caller: {
      before: before.length,
      after: after.length,
      packets: uaToPbx.counters.packets,
      lostPackets: 0,
    },
    callee: {
      packets: incoming.length,
      lostPackets: 0,
      pauses: response.pauses,
    },
    uaToPbx,
    pbxToUa,
  };
}

const digit = "1";
const durationMs = 160;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function checkConsent(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function confirmAudio(frame, clip, code) {
  let matched = false;
  try {
    const wav = readFileSync(frame.audio.path);
    matched =
      sha(wav) === frame.audio.sha256 &&
      matchesHeardNoticeAudio(wav, clip.audio).matched;
  } catch {
    // Keep file paths and media out of the failure report.
  }
  checkConsent(matched, code);
}

// Poll without letting an unresolved DB read or a missing UA receipt stop
// drive-call's deadline, ARI gap checks, and cancellation checks.
function poll(read, code) {
  let pending = false,
    result,
    failed = false;
  return () => {
    checkConsent(!failed, code);
    if (result !== undefined) return result;
    if (!pending) {
      pending = true;
      Promise.resolve()
        .then(read)
        .then(
          (value) => {
            result = value;
            pending = false;
          },
          () => {
            failed = true;
          },
        );
    }
  };
}

// For the isolated booking route only. Run after checkBridge, duplex RTP and
// packetProfile. Keep the live arrays and exclude speechIds from readback.
export async function completeDtmf({
  ua,
  callId,
  frames,
  wait,
  events,
  channelId,
  notice,
  disclosure,
  signal,
}) {
  signal?.throwIfAborted();
  for (const clip of [notice, disclosure]) {
    checkConsent(
      Buffer.isBuffer(clip?.audio) &&
        clip.audio.length > 0 &&
        sha(clip.audio) === clip.sha256,
      "consent_asset",
    );
  }
  checkConsent(notice.sha256 !== disclosure.sha256, "consent_asset");
  const start = events.find(
    (e) =>
      e.type === "StasisStart" &&
      e.channel?.id === channelId &&
      e.channel.protocol_id === callId,
  );
  checkConsent(
    start?.asterisk_id &&
      channelId &&
      callId &&
      frames.some((f) => f.type === "calling" && f.callId === callId) &&
      frames.some((f) => f.type === "answered"),
    "consent_binding",
  );
  const sameLeg = (e) =>
    e.asterisk_id === start.asterisk_id &&
    e.channel?.id === channelId &&
    (!e.channel.protocol_id || e.channel.protocol_id === callId);
  const since = events.indexOf(start);
  const tones = () =>
    events.slice(since).filter((e) => e.type === "ChannelDtmfReceived");
  function speeches(beforeSend) {
    signal?.throwIfAborted();
    checkConsent(
      !frames.some((f) => ["malformed", "ended", "closed"].includes(f.type)) &&
        !events
          .slice(since)
          .some((e) => e.type === "StasisEnd" && e.channel?.id === channelId),
      "consent_interrupted",
    );
    const list = frames.filter((f) =>
      ["speech_started", "speech_ended"].includes(f.type),
    );
    checkConsent(
      list.length <= (beforeSend ? 2 : 4) &&
        list.every(
          (f, i) =>
            f.id === 1 + Math.floor(i / 2) &&
            f.type === (i % 2 ? "speech_ended" : "speech_started") &&
            Number.isFinite(f.atMs) &&
            (!i || f.atMs > list[i - 1].atMs),
        ),
      "consent_speech_order",
    );
    if (beforeSend)
      checkConsent(
        tones().length === 0 && ua.dtmfReceipts().length === 0,
        "consent_early_tone",
      );
    return list;
  }
  const readNotice = poll(() => notice.read(), "consent_notice_read");
  const boundary = await wait(
    () => {
      if (speeches(true).length !== 2) return;
      return readNotice();
    },
    "consent_notice_timeout",
    12000,
  );
  const [, first] = speeches(true);
  const endMs = Date.parse(boundary.occurredAt);
  // The channel variable contains a fresh nonce, not the media marker.
  const clocks = events
    .slice(since)
    .filter(
      (e) =>
        e.type === "ChannelVarset" &&
        e.variable === "DRTS_RECORDING_NOTICE_CLOCK" &&
        sameLeg(e),
    );
  checkConsent(
    clocks.length === 1 &&
      clocks[0].value &&
      Date.parse(clocks[0].timestamp) === endMs &&
      endMs <= Date.now() &&
      new Date(endMs).toISOString() === boundary.occurredAt &&
      boundary.asteriskId === start.asterisk_id &&
      boundary.channelId === channelId &&
      boundary.audioSha256 === notice.sha256 &&
      typeof boundary.sourceEventId === "string" &&
      /^asterisk-recording-notice:\S+$/u.test(boundary.sourceEventId),
    "consent_notice_boundary",
  );
  confirmAudio(first, notice, "consent_notice_audio");
  signal?.throwIfAborted();
  try {
    ua.sendNoticeConsent({
      digit,
      durationMs,
      noticeSpeechId: first.id,
      expectedNoticeUlaw: notice.audio,
      expectedNoticeSha256: notice.sha256,
      pbxNoticeEndedAt: boundary.occurredAt,
      pbxPlaybackCompleted: true,
      callId,
    });
  } catch {
    checkConsent(false, "consent_send");
  }
  const readReceipt = poll(() => ua.dtmfSent(), "consent_ua_receipt");
  const receipt = await wait(
    () => {
      speeches(false);
      return readReceipt();
    },
    "consent_ua_timeout",
    5000,
  );
  checkConsent(
    receipt.type === "dtmf_sent" &&
      receipt.callId === callId &&
      receipt.digit === digit &&
      receipt.durationMs === durationMs &&
      receipt.afterSpeechId === first.id &&
      Number.isFinite(receipt.startedAtMs) &&
      receipt.startedAtMs > first.atMs &&
      Number.isFinite(receipt.atMs) &&
      receipt.atMs >= receipt.startedAtMs,
    "consent_ua_receipt",
  );

  // Compare timestamps within one clock domain. ARI's timestamp marks
  // the end of the tone. PJSUA2 reports command submission immediately.
  return await wait(
    () => {
      const list = speeches(false);
      const received = tones();
      checkConsent(
        ua.dtmfReceipts().length === 1 && received.length <= 1,
        "consent_tone_count",
      );
      if (!received.length) return;
      const [tone] = received;
      const pbxGapMs = Date.parse(tone.timestamp) - durationMs - endMs;
      checkConsent(
        sameLeg(tone) &&
          tone.digit === digit &&
          tone.duration_ms === durationMs &&
          pbxGapMs > 0,
        "consent_pbx_tone",
      );
      if (list.length !== 4) return;
      const [, , began, second] = list;
      checkConsent(
        began.atMs > receipt.startedAtMs + durationMs,
        "consent_disclosure_order",
      );
      confirmAudio(second, disclosure, "consent_disclosure_audio");
      return {
        speechIds: [first.id, second.id],
        digit,
        durationMs,
        pbxGapMs,
        noticeSha256: notice.sha256,
        disclosureSha256: disclosure.sha256,
      };
    },
    "consent_disclosure_timeout",
    12000,
  );
}

const label = (text) => typeof text === "string" && text.trim().length > 0;
const hash = (text) => typeof text === "string" && /^[a-f0-9]{64}$/.test(text);
const uuid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    value,
  );

function checkStoredEvent(valid) {
  if (!valid) throw Error("invalid_recording_evidence");
}

// B01, before releasing the disclosure response to the Worker. One snapshot
// of the dedicated run database. Never log the returned in-memory join keys.
export async function readRecordingEvidence(run, fixture, channelId) {
  checkStoredEvent(
    uuid(run.runId) && run.runId === fixture.runId && label(channelId),
  );
  const { rows } = await run.database.query(
    `SELECT s.voice_session_id, s.call_id, s.provider_call_id, s.session_version,
            s.last_applied_control_sequence, l.leg_id, p.recording_policy,
            e.event_type, e.source_event_id, e.occurred_at, e.sequence, e.payload,
            (e.xmin = s.xmin) AS same_write,
            (e.leg_id = l.leg_id AND e.media_epoch = l.media_epoch
             AND e.lease_epoch = s.lease_epoch AND e.provider_account_id = s.provider_account_id
             AND e.source = 'voice_pbx_recording' AND e.occurred_at >= l.started_at) AS bound
       FROM voice.session s
       JOIN crm.phase1_call_sessions crm ON crm.call_id = s.call_id
       JOIN voice.call_leg l ON l.voice_session_id = s.voice_session_id
         AND l.provider_account_id = s.provider_account_id AND l.provider_leg_id = s.provider_call_id
         AND l.media_epoch = 0 AND l.leg_role = 'inbound_carrier' AND l.ended_at IS NULL
       JOIN voice.route_profile p ON p.profile_id = s.route_profile_id AND p.version = s.route_profile_version
       JOIN voice.session_event e ON e.voice_session_id = s.voice_session_id
      WHERE s.provider_account_id = $1 AND s.provider_call_id = $2
        AND s.resource_scope_id = $3 AND s.line_binding_id = $4
        AND s.route_profile_id = $5 AND s.route_profile_version = $6
        AND current_database() = $7
        AND s.control_owner = 'ai' AND s.dialog_state <> 'closed' AND s.media_state <> 'ended'
        AND e.event_type IN ('recording_notice_delivered','recording_consent_received','recording_disclosure_completed')
      ORDER BY e.sequence LIMIT 4`,
    [
      fixture.providerAccountId,
      channelId,
      fixture.scopeId,
      fixture.lineBindingId,
      fixture.routeProfileId,
      fixture.routeProfileVersion,
      "voice_audio_" + run.runId.replaceAll("-", ""),
    ],
  );

  const result = {
    notice: undefined,
    consent: undefined,
    disclosure: undefined,
  };
  if (!rows.length) return result;
  const [n, c, d] = rows;
  checkStoredEvent(
    rows.length <= 3 &&
      uuid(n.voice_session_id) &&
      uuid(n.leg_id) &&
      label(n.call_id),
  );
  const common = (row, type) => {
    const sequence = Number(row.sequence);
    const at = new Date(row.occurred_at);
    checkStoredEvent(
      row.bound === true &&
        row.event_type === type &&
        row.occurred_at != null &&
        Number.isFinite(at.getTime()) &&
        label(row.source_event_id) &&
        label(row.payload?.asteriskId) &&
        row.voice_session_id === n.voice_session_id &&
        row.call_id === n.call_id &&
        row.provider_call_id === channelId &&
        row.leg_id === n.leg_id &&
        row.payload.asteriskId === n.payload.asteriskId &&
        Number.isSafeInteger(sequence) &&
        sequence >= 1 &&
        sequence <= row.last_applied_control_sequence,
    );
    return {
      voiceSessionId: row.voice_session_id,
      callId: row.call_id,
      carrierLegId: row.leg_id,
      channelId,
      asteriskId: row.payload.asteriskId,
      occurredAt: at.toISOString(),
      sourceEventId: row.source_event_id,
      sequence,
    };
  };
  const policy = n.recording_policy;
  const notice = common(n, "recording_notice_delivered");
  const asset = n.payload;
  checkStoredEvent(
    policy?.enabled === true &&
      policy.noticeAudio?.format === "ulaw" &&
      policy.noticeAudio.expectedDigit === "1" &&
      asset.expectedDigit === "1" &&
      label(policy.disclosureTextVersion) &&
      policy.disclosureTextVersion === asset.disclosureTextVersion &&
      label(policy.consentEvidenceRef) &&
      policy.consentEvidenceRef === asset.consentEvidenceRef &&
      hash(asset.audioSha256) &&
      asset.audioSha256 === policy.noticeAudio.sha256 &&
      asset.audioFormat === "ulaw" &&
      asset.completionSource === "provider_playback" &&
      asset.outcome === "completed" &&
      uuid(asset.playbackMarkerId) &&
      notice.sourceEventId ===
        "asterisk-recording-notice:" + asset.playbackMarkerId,
  );
  result.notice = {
    ...notice,
    audioSha256: asset.audioSha256,
    markerId: asset.playbackMarkerId,
  };
  if (!c) return result;

  const consent = common(c, "recording_consent_received");
  const tone = c.payload;
  const elapsed =
    Date.parse(consent.occurredAt) - Date.parse(notice.occurredAt);
  checkStoredEvent(
    consent.sequence === notice.sequence + 1 &&
      /^asterisk-dtmf:[a-f0-9]{64}$/.test(consent.sourceEventId) &&
      tone.noticeSourceEventId === notice.sourceEventId &&
      tone.digit === asset.expectedDigit &&
      tone.method === undefined &&
      tone.replay === false &&
      tone.timingSource === "provider" &&
      Number.isSafeInteger(tone.durationMs) &&
      tone.durationMs > 0 &&
      elapsed > tone.durationMs &&
      elapsed <= 60000,
  );
  result.consent = {
    ...consent,
    digit: tone.digit,
    durationMs: tone.durationMs,
    noticeSourceEventId: tone.noticeSourceEventId,
  };
  if (!d) return result;

  const disclosure = common(d, "recording_disclosure_completed");
  const pair = d.payload;
  const window = pair.recordingWindow;
  const start = Date.parse(pair.captureStartedAt);
  // session_event has no version. recordPbxDisclosureEvent inserts this
  // exact event and increments the session version once in one transaction.
  // A later write makes the old request version unavailable. Refuse it.
  checkStoredEvent(
    d.same_write === true &&
      Number.isSafeInteger(d.session_version) &&
      d.session_version > 1 &&
      d.last_applied_control_sequence === disclosure.sequence &&
      disclosure.sequence === consent.sequence + 1 &&
      pair.consentSourceEventId === consent.sourceEventId &&
      uuid(pair.captureId) &&
      uuid(pair.playbackMarkerId) &&
      pair.playbackMarkerId !== asset.playbackMarkerId &&
      disclosure.sourceEventId ===
        "asterisk-recording-disclosure:" + pair.playbackMarkerId &&
      pair.outcome === "completed" &&
      pair.completionSource === "provider_playback" &&
      policy.pairedDisclosureAudio?.format === "ulaw" &&
      hash(pair.audioSha256) &&
      pair.audioSha256 !== asset.audioSha256 &&
      pair.audioSha256 === policy.pairedDisclosureAudio.sha256 &&
      pair.disclosureTextVersion === policy.disclosureTextVersion &&
      start >= Date.parse(consent.occurredAt) &&
      window?.timingSource === "provider" &&
      window.timingPrecision === "exact" &&
      Number.isSafeInteger(window.startMs) &&
      Number.isSafeInteger(window.endMs) &&
      window.startMs >= 0 &&
      window.endMs > window.startMs &&
      window.endMs <= 900000 &&
      start + window.endMs <= Date.parse(disclosure.occurredAt),
  );
  result.disclosure = {
    ...disclosure,
    carrierChannelId: channelId,
    captureId: pair.captureId,
    markerId: pair.playbackMarkerId,
    consentSourceEventId: consent.sourceEventId,
    audioSha256: pair.audioSha256,
    disclosureTextVersion: pair.disclosureTextVersion,
    controlSequence: consent.sequence,
    sessionVersion: d.session_version - 1,
    captureStartedAt: pair.captureStartedAt,
    playbackCompletedAt: disclosure.occurredAt,
    startMs: window.startMs,
    endMs: window.endMs,
  };
  return result;
}

// Only the B01 DTMF path. Pins must come from this call's admission,
// approved audio, prior consent and committed PBX events, never this body.
// Pass @drts/contracts.voicePbxRecordedDisclosureSchema via the product loader.
export function bookingDisclosure(exchange, expected, schema) {
  const { method, path, body, reply } = exchange ?? {};
  const label = (v) => typeof v === "string" && v.trim().length > 0;
  if (
    method !== "POST" ||
    typeof path !== "string" ||
    !label(expected?.voiceSessionId) ||
    !expected.voiceSessionId.isWellFormed() ||
    !label(expected.callId) ||
    !Number.isInteger(reply?.statusCode) ||
    reply.statusCode < 200 ||
    reply.statusCode >= 300
  )
    return;
  const url = `/callcenter/voice/sessions/${encodeURIComponent(expected.voiceSessionId)}/pbx-recorded-disclosure`;
  if (path !== url && path !== "/api" + url) return;

  let parsed, envelope;
  try {
    parsed = schema.safeParse(JSON.parse(body));
    envelope = JSON.parse(reply.body);
  } catch {
    return;
  }
  if (!parsed.success || !envelope?.data || "error" in envelope) return;
  const input = parsed.data;
  for (const key of [
    "carrierLegId",
    "carrierChannelId",
    "asteriskId",
    "consentSourceEventId",
    "captureId",
    "markerId",
    "audioSha256",
    "disclosureTextVersion",
  ]) {
    if (!label(expected[key]) || input[key] !== expected[key]) return;
  }

  // The Worker sends camelCase and apps/api serializes the result in snake_case.
  const result = envelope.data;
  const session = result.session;
  const next = input.controlSequence + 1;
  if (
    !input.consentSourceEventId.startsWith("asterisk-dtmf:") ||
    input.mediaEpoch !== 0 ||
    input.controlSequence !== expected.controlSequence ||
    input.sessionVersion !== expected.sessionVersion ||
    input.captureStartedAt !== expected.captureStartedAt ||
    input.playbackCompletedAt !== expected.playbackCompletedAt ||
    input.startMs !== expected.startMs ||
    input.endMs !== expected.endMs ||
    input.startMs >= input.endMs ||
    !(
      Date.parse(input.captureStartedAt) + input.endMs <=
      Date.parse(input.playbackCompletedAt)
    ) ||
    result.gap !== false ||
    Object.keys(result).some((key) => /[A-Z]/u.test(key)) ||
    Object.keys(session ?? {}).some((key) => /[A-Z]/u.test(key)) ||
    typeof result.applied !== "boolean" ||
    typeof result.deduped !== "boolean" ||
    result.applied === result.deduped ||
    result.applied_through_sequence !== next ||
    session?.voice_session_id !== expected.voiceSessionId ||
    session.call_id !== expected.callId ||
    session.provider_call_id !== input.carrierChannelId ||
    session.last_applied_control_sequence !== next ||
    session.session_version !== input.sessionVersion + 1
  )
    return;

  // A replay can confirm an earlier write. It cannot open another dialogue.
  return {
    applied: result.applied,
    deduped: result.deduped,
    appliedThroughSequence: next,
    sessionVersion: session.session_version,
  };
}

// Inspect the versions actually written to this run's loopback S3 bucket.
// Reuse the Worker's manifest, object metadata and PCM verifiers. Neither
// the caller's WAV nor the packets on the bridge are recorder input.
export async function readPairedRecording({
  modules,
  objects,
  journal,
  brandId,
  disclosure,
  audio,
  recordingRefSha256,
  closureSha256,
}) {
  const { voiceSessionId, carrierLegId, callId, startMs, endMs } = disclosure;
  const scope = {
    brandId,
    callId,
    legId: carrierLegId,
    recordingId: sha(JSON.stringify([voiceSessionId, carrierLegId])),
  };
  function one(kind) {
    const rows = journal.filter((row) => row.kind === kind);
    checkConsent(
      rows.length === 1 && rows[0].eventKey === kind,
      "recording_journal",
    );
    return rows[0].payload;
  }
  const { endMs: duration, ...terminal } = one("closure");
  const { manifestRef, coverage, ...final } = one("finalized");
  const close = {
    voiceSessionId,
    pbxCarrierLegId: carrierLegId,
    endedAt: terminal.endedAt,
    endMs: duration,
  };
  const origin = Date.parse(disclosure.captureStartedAt);
  checkConsent(
    journal.every((row) => isDeepStrictEqual(row.scope, scope)) &&
      isDeepStrictEqual(final.scope, scope) &&
      final.recordingId === scope.recordingId &&
      isDeepStrictEqual(coverage, {
        startMs: 0,
        endMs: duration,
        channels: ["inbound", "outbound"],
        closedEventId: terminal.closedEventId,
        endedAt: terminal.endedAt,
      }) &&
      origin + duration === Date.parse(terminal.endedAt) &&
      sha(JSON.stringify(close)) === closureSha256 &&
      sha(manifestRef.objectKey) === recordingRefSha256 &&
      sha(audio) === disclosure.audioSha256,
    "recording_identity",
  );

  const version = (key, id) => {
    const rows = objects.filter(
      (obj) => obj.key === key && obj.versionId === id,
    );
    checkConsent(rows.length === 1, "recording_version");
    return rows[0];
  };
  const store = new modules.ObjectStoreRecorderObjectStore({
    async getObjectVersion(key, id) {
      const { versionId, body, storedAt, metadata } = version(key, id);
      return {
        versionId,
        body,
        storedAt: new Date(Math.floor(storedAt / 1000) * 1000).toISOString(),
        metadata: Object.fromEntries(
          Object.entries(metadata).map(([name, value]) => [
            name.replace(/^x-amz-meta-/u, ""),
            value,
          ]),
        ),
      };
    },
  });
  const manifest = await new modules.FinalRecordingManifests(
    new modules.ImmutableRecordingManifests(store),
  ).read(scope, manifestRef);
  const segments = journal
    .filter((row) => row.kind === "segment")
    .map((row) => row.payload);
  checkConsent(
    manifest.endMs === duration &&
      isDeepStrictEqual(manifest.finalization, terminal) &&
      isDeepStrictEqual(manifest.segments, segments) &&
      segments.every(
        (s) =>
          s.endMs <= duration &&
          s.byteLength === (s.endMs - s.startMs) * 16 &&
          Date.parse(s.utcStart) === origin + s.startMs,
      ),
    "recording_timeline",
  );
  const track = (channel) =>
    Buffer.concat(
      segments
        .filter((s) => s.channel === channel)
        .sort((a, b) => a.startMs - b.startMs)
        .map((s) => version(s.objectKey, s.objectVersion).body),
    );
  const inbound = track("inbound"),
    outbound = track("outbound");
  const match = modules.matchPbxRecordedAudio(
    {
      inbound,
      outbound,
      startMs: 0,
      endMs: duration,
      utcStart: disclosure.captureStartedAt,
      utcEnd: terminal.endedAt,
    },
    audio,
    new Date(origin + startMs).toISOString(),
    new Date(origin + endMs).toISOString(),
  );
  checkConsent(
    isDeepStrictEqual(match, { startMs, endMs }),
    "recording_disclosure_audio",
  );
  return {
    durationMs: duration,
    captureSha256: sha(disclosure.captureId),
    manifestSha256: manifestRef.checksum,
    versionSha256: sha(manifestRef.objectVersion),
    inboundSha256: sha(inbound),
    outboundSha256: sha(outbound),
  };
}

// run-isolated must reject a partial diagnostic even though run.mjs reports
// all ten obligations, including those for which a live run is forbidden.
export function confirmedBooking(booking, dispatch) {
  const effects = {
    orders: 1,
    jobs: 1,
    assignments: 1,
    tasks: 1,
    dispatch: 1,
    receipts: 1,
    consumed: 1,
    // A new booking must not change or cancel one, or verify an identity.
    change_receipts: 0,
    cancel_receipts: 0,
    identity_grants: 0,
  };
  const { paired, consent } = booking ?? {};
  const offer = dispatch?.offer;
  return Boolean(
    booking?.booking === "passed" &&
    dispatch?.result?.status === "passed" &&
    booking.receivedFrames > 0 &&
    booking.decision === "confirm" &&
    booking.receipt === "succeeded" &&
    booking.uaToPbx?.lostPackets === 0 &&
    booking.pbxToUa?.lostPackets === 0 &&
    consent?.digit === digit &&
    consent.durationMs === durationMs &&
    consent.pbxGapMs > 0 &&
    hash(consent.noticeSha256) &&
    hash(consent.disclosureSha256) &&
    consent.noticeSha256 !== consent.disclosureSha256 &&
    isDeepStrictEqual(consent.speechIds, [1, 2]) &&
    paired?.durationMs > 0 &&
    [
      "captureSha256",
      "manifestSha256",
      "versionSha256",
      "inboundSha256",
      "outboundSha256",
    ].every((k) => hash(paired[k])) &&
    isDeepStrictEqual(paired, dispatch.paired) &&
    ["call", "session", "closure", "recordingRefSha256"].every(
      (k) => hash(booking[k]) && booking[k] === dispatch[k],
    ) &&
    [booking, dispatch].every(
      ({ settlement }) =>
        settlement?.recording === "completed" &&
        settlement.recording_error === null &&
        settlement.order_bound === true,
    ) &&
    dispatch.settlement.dispatch === "completed" &&
    dispatch.settlement.dispatch_error === null &&
    Object.keys(effects).every((key) => booking.before?.[key] === 0) &&
    isDeepStrictEqual(dispatch.effects, effects) &&
    offer?.work === "completed" &&
    hash(booking.command) &&
    offer.receipt_sha256 === booking.command &&
    hash(booking.work) &&
    offer.work_sha256 === booking.work &&
    hash(booking.order) &&
    offer.order_sha256 === booking.order &&
    hash(booking.confirmation) &&
    offer.confirmation_sha256 === booking.confirmation &&
    hash(offer.job_sha256) &&
    hash(offer.task_sha256) &&
    hash(offer.assignment_sha256),
  );
}
