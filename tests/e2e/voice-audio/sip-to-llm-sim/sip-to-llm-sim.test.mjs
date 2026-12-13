import assert from "node:assert/strict";
import test from "node:test";
import {
  computeUlawRms,
  decodeWavPcm16,
  encodeWavPcm16,
  mixAdditiveNoise,
  packetizeUlaw20ms,
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "./audio-synth.mjs";
import {
  buildSip100Trying,
  buildSip200Ok,
  buildSipBye200Ok,
} from "./pbx-sip-ari-bridge.mjs";
import {
  buildSipAck,
  buildSipBye,
  buildSipInvite,
  decodeRtpPacket,
  encodeRtpPacket,
  extractSdpRtpTarget,
  parseSipMessage,
} from "./sip-rtp-ua.mjs";
import {
  SYNTHETIC_CORPUS_130,
  validateSyntheticCorpus130,
} from "./synthetic-corpus-130.mjs";
import {
  createVoiceApiSimState,
  handleVoiceApiSimRequest,
} from "./voice-api-sim-gateway.mjs";

test("130-utterance LLM synthetic corpus satisfies all 5 strata and provenance rules", () => {
  const res = validateSyntheticCorpus130(SYNTHETIC_CORPUS_130);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.total, 130);
  assert.deepEqual(res.counts, {
    cmn_tw_mandarin: 30,
    nan_tw_taiwanese: 30,
    code_switched_intra_sentential: 30,
    cross_turn_language_switch: 20,
    english_brand_and_place_mixed: 20,
  });
  assert.ok(res.distinct_speakers.cmn_tw_mandarin >= 6);
  assert.ok(res.distinct_speakers.nan_tw_taiwanese >= 6);
  assert.ok(res.distinct_speakers.code_switched_intra_sentential >= 6);
  assert.ok(res.distinct_speakers.cross_turn_language_switch >= 5);
  assert.ok(res.distinct_speakers.english_brand_and_place_mixed >= 5);
});

test("G.711 mu-law, WAV, 20ms packetizer, and RMS detection round-trip accurately", () => {
  const pcm = Buffer.alloc(320 * 2);
  for (let i = 0; i < 320; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 600 * i) / 8000) * 12000), i * 2);
  }
  const wav = encodeWavPcm16(pcm, 8000, 1);
  const decodedWav = decodeWavPcm16(wav);
  assert.equal(decodedWav.sampleRate, 8000);
  assert.equal(decodedWav.channels, 1);

  const ulaw = pcm16LeToUlaw(decodedWav.pcm16Bytes);
  const frames = packetizeUlaw20ms(ulaw);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].byteLength, 160);
  assert.ok(computeUlawRms(ulaw) > 0.15);

  const silence = new Uint8Array(160).fill(0xff);
  assert.ok(computeUlawRms(silence) < 0.005);

  const noisy = mixAdditiveNoise(silence, "street_traffic");
  assert.ok(computeUlawRms(noisy) > 0);
  assert.equal(ulawToPcm16Le(ulaw).byteLength, 640);
});

test("RFC 3261 SIP messages and RFC 3550 RTP packets parse cleanly", () => {
  const invite = buildSipInvite({
    targetHost: "127.0.0.1",
    targetPort: 15060,
    localHost: "127.0.0.1",
    localSipPort: 25060,
    localRtpPort: 26000,
    fromUser: "syn_spk_01",
    toUser: "19000",
    callId: "call-sim-1@127.0.0.1",
    branch: "z9hG4bK-1",
    tag: "from-tag",
  });
  const req = parseSipMessage(invite);
  assert.equal(req.kind, "request");
  assert.equal(req.method, "INVITE");
  assert.deepEqual(extractSdpRtpTarget(req.body), {
    host: "127.0.0.1",
    port: 26000,
  });

  const trying = parseSipMessage(buildSip100Trying(req));
  assert.equal(trying.statusCode, 100);

  const okResp = parseSipMessage(
    buildSip200Ok(req, {
      localHost: "127.0.0.1",
      localSipPort: 15060,
      localRtpPort: 16000,
      toTag: "to-tag",
    }),
  );
  assert.equal(okResp.statusCode, 200);
  assert.deepEqual(extractSdpRtpTarget(okResp.body), {
    host: "127.0.0.1",
    port: 16000,
  });

  const ack = parseSipMessage(
    buildSipAck({
      targetHost: "127.0.0.1",
      targetPort: 15060,
      localHost: "127.0.0.1",
      localSipPort: 25060,
      fromUser: "syn_spk_01",
      toUser: "19000",
      callId: "call-sim-1@127.0.0.1",
      branch: "z9hG4bK-2",
      fromTag: "from-tag",
      toTag: "to-tag",
    }),
  );
  assert.equal(ack.method, "ACK");

  const byeReq = parseSipMessage(
    buildSipBye({
      targetHost: "127.0.0.1",
      targetPort: 15060,
      localHost: "127.0.0.1",
      localSipPort: 25060,
      fromUser: "syn_spk_01",
      toUser: "19000",
      callId: "call-sim-1@127.0.0.1",
      branch: "z9hG4bK-3",
      fromTag: "from-tag",
      toTag: "to-tag",
    }),
  );
  assert.equal(parseSipMessage(buildSipBye200Ok(byeReq)).statusCode, 200);

  const payload = new Uint8Array(160).fill(0x55);
  const encoded = encodeRtpPacket({
    sequenceNumber: 42,
    timestamp: 3200,
    ssrc: 0x1234abcd,
    payload,
    marker: true,
  });
  const decoded = decodeRtpPacket(encoded);
  assert.equal(decoded.sequenceNumber, 42);
  assert.equal(decoded.timestamp, 3200);
  assert.equal(decoded.ssrc, 0x1234abcd);
  assert.equal(decoded.marker, true);
  assert.equal(decoded.payload.byteLength, 160);
});

test("Voice API sim gateway satisfies PBX admission, capability claims, tool executions, and readback arming", () => {
  const state = createVoiceApiSimState();
  const admit = handleVoiceApiSimRequest({
    method: "POST",
    pathname: "/callcenter/voice/pbx/admissions",
    body: { providerAccountId: "carrier-trunk", dnis: "19000", providerCallId: "c1" },
    state,
  });
  assert.equal(admit.status, 200);
  const sid = admit.body.data.sessionId;
  assert.ok(admit.body.data.lineCapability.claims.scopes.includes("knowledge_search"));

  const getSess = handleVoiceApiSimRequest({
    method: "GET",
    pathname: `/callcenter/voice/sessions/${sid}`,
    state,
  });
  assert.equal(getSess.status, 200);
  assert.equal(getSess.body.data.session.voiceSessionId, sid);
  assert.equal(getSess.body.data.session.controlOwner, "ai");
  assert.equal(getSess.body.data.session.dialogState, "active");
  assert.equal(getSess.body.data.session.mediaState, "connected");
  assert.ok(state.requestCounts["GET /callcenter/voice/sessions/:id 200"] >= 1);

  const recovery = handleVoiceApiSimRequest({
    method: "POST",
    pathname: "/callcenter/voice/pbx-carrier-recovery",
    body: { instance: "sim", afterHandoffId: null },
    state,
  });
  assert.equal(recovery.status, 200);
  assert.ok(Array.isArray(recovery.body.data.candidates));

  const verify = handleVoiceApiSimRequest({
    method: "POST",
    pathname: "/callcenter/voice/pbx/call-authority/verify",
    body: { token: admit.body.data.callAuthorityToken, operation: "admit" },
    state,
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.body.data.claims.sessionId, sid);

  const kb = handleVoiceApiSimRequest({
    method: "POST",
    pathname: `/callcenter/voice/sessions/${sid}/tool-executions`,
    body: { toolCall: { name: "search_service_knowledge", args: { query: "取消" } } },
    state,
  });
  assert.equal(kb.status, 200);
  assert.equal(kb.body.data.outcome, "ok");

  const prep = handleVoiceApiSimRequest({
    method: "POST",
    pathname: `/callcenter/voice/sessions/${sid}/tool-executions`,
    body: { toolCall: { name: "prepare_booking", args: {} } },
    state,
  });
  assert.equal(prep.body.data.outcome, "ok");
  assert.ok(prep.body.data.data.proposal_ref);

  const arm = handleVoiceApiSimRequest({
    method: "POST",
    pathname: `/callcenter/voice/sessions/${sid}/confirmations/conf_1/readback-completed`,
    body: { playbackSequence: 1, playbackGeneration: 1 },
    state,
  });
  assert.equal(arm.status, 200);
  assert.equal(arm.body.data.armed, true);
});
