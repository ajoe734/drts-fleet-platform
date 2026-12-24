import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  makeSpeechMuLawFrame,
  readbackPcm,
  reflectReadback,
} from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCarrierDtmfEvent } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import {
  attachPbxRecordingConsent,
  type SpokenRecordingConsentFactory,
} from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import {
  createRecordingConsentConfirmationSlot,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

// VOICE-R03-NATURAL-RECORDING-CONSENT-20261210: exercises the production
// speech-consent caller (`attachPbxRecordingConsent`'s `speechConsent`
// factory, `createRecordingConsentConfirmationSlot`) end to end. Only the
// raw PBX gateway wire and the native duplex provider connection -- the
// real external boundaries -- are doubled; the VAD/echo-filter pipeline,
// the trusted-evidence construction and `createNaturalRecordingConsentRecorder`
// all run for real.
const sessionId = "r03-speech-opening";
const carrier = {
  sessionId,
  carrierChannelId: "inbound",
  carrierLegId: "carrier-leg",
  asteriskId: "pbx-1",
};
const notice = (audioSha256: string) => ({
  audioSha256,
  format: "ulaw" as const,
  expectedDigit: "1",
  consentEvidenceRef: "r03",
  disclosureTextVersion: "v1",
});
const at = (ms: number) => new Date(Date.UTC(2026, 11, 10) + ms).toISOString();
let directory: string;
let noticeAudio: Uint8Array;
let audioSha256: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "r03-speech-consent-"));
  noticeAudio = pcm16ToMuLaw(readbackPcm(320));
  audioSha256 = createHash("sha256").update(noticeAudio).digest("hex");
  await writeFile(join(directory, `${audioSha256}.ulaw`), noticeAudio);
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

function createFakeDuplexSession() {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  const requests: { requestId: string; audio: Uint8Array }[] = [];
  const results = new Map<string, unknown>();
  let connected = false;
  let terminated = false;
  const session: NativeAudioDuplexSession = {
    candidateId: "r03-speech-consent-fake",
    supportsInputTranscript: false,
    connect: async () => {
      connected = true;
    },
    reconnect: async () => {
      connected = true;
    },
    isConnected: () => connected && !terminated,
    isTerminated: () => terminated,
    sendAudioFrame: () => {},
    commitInput: () => {},
    clearInput: () => {},
    requestResponse: () => {},
    beginConfirmationInput: () => {},
    requestConfirmationDecision: (input) => {
      requests.push({ requestId: input.requestId, audio: input.audio.slice() });
    },
    confirmationTranscript: async () => "好",
    submitToolResult: (callId, result) => {
      results.set(callId, result);
    },
    cancelResponse: () => {},
    truncate: async () => {
      throw new Error("Unexpected truncate on the recording-consent slot");
    },
    terminate: () => {
      terminated = true;
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    session,
    requests,
    results,
    get terminated() {
      return terminated;
    },
    emit: (event: NativeVoiceDuplexEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

type Command = Parameters<VoiceApiClient["recordPbxRecordingEvidence"]>[2];

function startOpening(optimalFrameSize = 160) {
  const events = new EventEmitter();
  const emitDtmf = (input: PbxCarrierDtmfEvent) =>
    events.emit("call.carrier_dtmf", input);
  const inbound = (chunk: Uint8Array) =>
    events.emit("audio.inbound", { sessionId, chunk });
  const fence = { connectionId: "socket", generation: 1 };
  const claims = {
    voiceSessionId: sessionId,
    resourceScopeId: "scope",
    routeProfileVersion: 2,
    leaseEpoch: 3,
  };
  const session = {
    ...claims,
    sessionVersion: 10,
    lastAppliedControlSequence: 4,
    inputEpoch: 0,
    pendingInput: false,
  };
  const sentFrames: Uint8Array[] = [];
  let current = true;
  const gateway = Object.assign(events, {
    controller: {
      recordingNoticeContext: () => ({
        ...carrier,
        notice: notice(audioSha256),
        capability: { token: "line-capability", claims },
      }),
    },
    capturePlaybackFence: () => fence,
    isRecordingNoticeCurrent: (id: string, captured: typeof fence) =>
      current && id === sessionId && captured === fence,
    flush: vi.fn(),
    sendAudio: (_id: string, frame: Uint8Array, sent: () => void) => {
      sentFrames.push(frame);
      sent();
    },
    awaitRecordingNoticeBoundary: async () => ({
      ...carrier,
      connectionId: fence.connectionId,
      markerId: "opening",
      occurredAt: at(1000),
    }),
  });
  const commands: Command[] = [];
  const api: Pick<
    VoiceApiClient,
    "getSession" | "recordPbxRecordingEvidence" | "recordPbxRecordedDisclosure"
  > = {
    getSession: async () => ({ session }) as never,
    recordPbxRecordingEvidence: vi.fn(async (_id, _token, command) => {
      commands.push(command);
      session.lastAppliedControlSequence = command.sequence;
      return {
        applied: true,
        deduped: false,
        gap: false,
        appliedThroughSequence: command.sequence,
        session,
      } as never;
    }),
    recordPbxRecordedDisclosure: vi.fn(),
  };
  const duplex = createFakeDuplexSession();
  const createDuplexSession = vi.fn(() => duplex.session);
  const speechConsent: SpokenRecordingConsentFactory = (window, signal) =>
    createRecordingConsentConfirmationSlot(createDuplexSession, window, signal);
  const start = attachPbxRecordingConsent(
    gateway as unknown as PbxGateway,
    api,
    directory,
    speechConsent,
  );
  events.emit("media.started", {
    sessionId,
    format: "ulaw",
    optimalFrameSize,
  });
  const done = start(sessionId);
  if (!done) throw new Error("Missing PBX opening");

  async function afterNoticePlayed() {
    const expectedFrames = noticeAudio.length / optimalFrameSize;
    await vi.waitFor(() => expect(sentFrames.length).toBe(expectedFrames));
    return sentFrames;
  }

  async function waitForDecisionRequest() {
    return vi.waitFor(() => {
      if (duplex.requests.length === 0) throw new Error("no request yet");
      return duplex.requests.at(-1)!;
    });
  }

  function resolveDecision(
    requestId: string,
    decision: "confirm" | "reject" | "unclear",
  ) {
    const noticeSourceEventId = "asterisk-recording-notice:opening";
    duplex.emit({
      kind: "tool_proposal",
      confirmationRequestId: requestId,
      responseId: "resp-1",
      itemId: "item-1",
      callId: `call-${requestId}`,
      proposal: {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: `recording_consent:${noticeSourceEventId}`,
          decision,
        },
      },
    });
  }

  return {
    events,
    emitDtmf,
    inbound,
    sentFrames,
    commands,
    api,
    duplex,
    createDuplexSession,
    done,
    afterNoticePlayed,
    waitForDecisionRequest,
    resolveDecision,
    invalidate: () => {
      current = false;
    },
  };
}

function silence(call: ReturnType<typeof startOpening>, frames = 15) {
  for (let i = 0; i < frames; i++) call.inbound(new Uint8Array(160).fill(0xff));
}

it("records a trusted spoken 'yes' as speech_llm consent, then closes the slot with zero new connections", async () => {
  const call = await (async () => {
    const opened = startOpening();
    await opened.afterNoticePlayed();
    return opened;
  })();

  // An acoustic echo of the notice itself must never arm a segment.
  const echoFrame = reflectReadback(call.sentFrames);
  for (let i = 0; i < 4; i++) call.inbound(echoFrame);
  silence(call);
  expect(call.duplex.requests).toHaveLength(0);

  // A genuine, distinct caller utterance arms and dispatches a decision.
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const request = await call.waitForDecisionRequest();
  call.resolveDecision(request.requestId, "confirm");

  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    {
      eventType: "recording_consent_received",
      payload: {
        method: "speech_llm",
        consentPurpose: "recording_disclosure",
        granted: true,
        echoFiltered: true,
      },
    },
  ]);
  expect(call.createDuplexSession).toHaveBeenCalledOnce();
  expect(call.duplex.terminated).toBe(true);
});

it("records a trusted spoken refusal as granted:false", async () => {
  const call = startOpening();
  await call.afterNoticePlayed();
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const request = await call.waitForDecisionRequest();
  call.resolveDecision(request.requestId, "reject");
  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    {
      eventType: "recording_consent_received",
      payload: { method: "speech_llm", granted: false },
    },
  ]);
  expect(call.duplex.terminated).toBe(true);
});

it("never records an ambiguous reply, and keeps listening for a later decisive one", async () => {
  const call = startOpening();
  await call.afterNoticePlayed();
  // A pause first, so that nothing of the answer came before the slot opened.
  silence(call);
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const first = await call.waitForDecisionRequest();
  call.resolveDecision(first.requestId, "unclear");
  // Give the unclear branch a tick to re-arm before the next utterance.
  await vi.waitFor(() => expect(call.duplex.requests).toHaveLength(1));

  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const second = await vi.waitFor(() => {
    if (call.duplex.requests.length < 2) throw new Error("no second request yet");
    return call.duplex.requests[1]!;
  });
  call.resolveDecision(second.requestId, "confirm");
  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    { eventType: "recording_consent_received", payload: { granted: true } },
  ]);
  expect(call.commands).toHaveLength(2);
});

it("prefers a DTMF answer that arrives first and never records a speech decision for it", async () => {
  const call = startOpening();
  await call.afterNoticePlayed();
  call.emitDtmf({
    ...carrier,
    digit: "1",
    durationMs: 80,
    occurredAt: at(1200),
    sourceEventId: "asterisk-dtmf:dtmf-first",
  });
  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    { eventType: "recording_consent_received", payload: { digit: "1" } },
  ]);
  expect(call.duplex.requests).toHaveLength(0);
  expect(call.duplex.terminated).toBe(true);
});

it("tears down the speech slot with zero new connections once the call hangs up", async () => {
  const call = startOpening();
  await call.afterNoticePlayed();
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  await call.waitForDecisionRequest();
  call.events.emit("media.closed", { sessionId });
  await call.done;
  expect(call.duplex.terminated).toBe(true);
  expect(call.createDuplexSession).toHaveBeenCalledOnce();
  expect(call.commands).toHaveLength(1);
});

it("records a non-zero startedAfterPlaybackSeq watermarked to the notice, even when the PBX negotiated a non-160-byte notice frame", async () => {
  // R03 review F4: `optimalFrameSize: 320` (40 ms ptime) means the notice is
  // sent as one 320-byte frame, not two 160-byte ones. Priming
  // `ConfirmationEchoReference` with the wrong chunk size previously
  // self-disposed it (silently breaking echo detection, and so blocking
  // every future segment arm -- `assessment.echoChecked` stays false
  // forever once disposed), and `startedAfterPlaybackSeq` was hardcoded to
  // 0 instead of the notice's own persisted sequence.
  const call = startOpening(320);
  await call.afterNoticePlayed();
  // A pause first, so that nothing of the answer came before the slot opened.
  silence(call);
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const request = await call.waitForDecisionRequest();
  call.resolveDecision(request.requestId, "confirm");
  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered", sequence: 5 },
    {
      eventType: "recording_consent_received",
      payload: {
        method: "speech_llm",
        granted: true,
        startedAfterPlaybackSeq: 5,
      },
    },
  ]);
});

it("re-arms immediately -- not after the full decision timeout -- when the provider ends the turn without a decisive tool call", async () => {
  // R03 review F3: listening only for `tool_proposal` left `dispatching`
  // stuck true until the entire 10 s `RECORDING_CONSENT_DECISION_TIMEOUT_MS`
  // elapsed on a `response_terminal`/`cancelled`/`error`/`ended` event with
  // no matching tool call. This never waits that out: both requests below
  // must appear within the default (1 s) `vi.waitFor` timeout, which the
  // old 10 s stall could not meet.
  const call = startOpening();
  await call.afterNoticePlayed();
  // A pause first, so that nothing of the answer came before the slot opened.
  silence(call);
  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const first = await call.waitForDecisionRequest();
  call.duplex.emit({ kind: "response_terminal", responseId: "r", status: "completed" });

  for (let i = 0; i < 4; i++) call.inbound(makeSpeechMuLawFrame());
  silence(call);
  const second = await vi.waitFor(() => {
    if (call.duplex.requests.length < 2) throw new Error("no second request yet");
    return call.duplex.requests[1]!;
  });
  expect(second.requestId).not.toBe(first.requestId);
  // A refusal still decides. A consent no longer would: the first answer was
  // never judged and may have been a refusal.
  call.resolveDecision(second.requestId, "reject");
  await call.done;
  expect(call.commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    { eventType: "recording_consent_received", payload: { granted: false } },
  ]);
});

it("creates zero connections when the decision window already ended before the slot is constructed", () => {
  // R03 review F2: a hangup racing the notice-evidence write that precedes
  // `speechConsent(...)` must never still open a transport.
  const control = new AbortController();
  control.abort();
  const createDuplexSession = vi.fn(() => createFakeDuplexSession().session);
  const slot = createRecordingConsentConfirmationSlot(
    createDuplexSession,
    {
      sessionId,
      carrierLegId: "carrier-leg",
      noticeSourceEventId: "asterisk-recording-notice:pre-aborted",
      noticeAudio: new Uint8Array(160),
      noticeFrameSize: 160,
      noticeSequence: 1,
    },
    control.signal,
  );
  slot.feedAudio(makeSpeechMuLawFrame());
  expect(createDuplexSession).not.toHaveBeenCalled();
  return slot.result.then((outcome) => expect(outcome).toBeUndefined());
});

it("does not open a speech slot at all when no speech-consent factory is configured (DTMF-only regression)", async () => {
  const events = new EventEmitter();
  const fence = { connectionId: "socket", generation: 1 };
  const claims = {
    voiceSessionId: sessionId,
    resourceScopeId: "scope",
    routeProfileVersion: 2,
    leaseEpoch: 3,
  };
  const session = {
    ...claims,
    sessionVersion: 10,
    lastAppliedControlSequence: 4,
    inputEpoch: 0,
    pendingInput: false,
  };
  const sentFrames: Uint8Array[] = [];
  const gateway = Object.assign(events, {
    controller: {
      recordingNoticeContext: () => ({
        ...carrier,
        notice: notice(audioSha256),
        capability: { token: "line-capability", claims },
      }),
    },
    capturePlaybackFence: () => fence,
    isRecordingNoticeCurrent: () => true,
    flush: vi.fn(),
    sendAudio: (_id: string, frame: Uint8Array, sent: () => void) => {
      sentFrames.push(frame);
      sent();
    },
    awaitRecordingNoticeBoundary: async () => ({
      ...carrier,
      connectionId: fence.connectionId,
      markerId: "opening-noop",
      occurredAt: at(1000),
    }),
  });
  const commands: Command[] = [];
  const start = attachPbxRecordingConsent(
    gateway as unknown as PbxGateway,
    {
      getSession: async () => ({ session }) as never,
      recordPbxRecordingEvidence: vi.fn(async (_id, _token, command) => {
        commands.push(command);
        return {
          applied: true,
          deduped: false,
          gap: false,
          appliedThroughSequence: command.sequence,
          session,
        } as never;
      }),
      recordPbxRecordedDisclosure: vi.fn(),
    },
    directory,
    // No 4th `speechConsent` argument -- the existing DTMF-only behavior.
  );
  events.emit("media.started", {
    sessionId,
    format: "ulaw",
    optimalFrameSize: 160,
  });
  const done = start(sessionId);
  if (!done) throw new Error("Missing PBX opening");
  await vi.waitFor(() => expect(sentFrames.length).toBe(2));
  events.emit("audio.inbound", { sessionId, chunk: makeSpeechMuLawFrame() });
  events.emit("call.carrier_dtmf", {
    ...carrier,
    digit: "1",
    durationMs: 80,
    occurredAt: at(1200),
    sourceEventId: "asterisk-dtmf:noop-factory",
  });
  await done;
  expect(commands).toMatchObject([
    { eventType: "recording_notice_delivered" },
    { eventType: "recording_consent_received", payload: { digit: "1" } },
  ]);
});
