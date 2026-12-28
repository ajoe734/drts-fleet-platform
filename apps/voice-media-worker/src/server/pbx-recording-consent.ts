import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  voiceUtteranceEvidenceSchema,
  type VoiceUtteranceEvidence,
} from "@drts/contracts";
import { AriHttpError } from "../pbx/ari-http-client";
import { matchPbxRecordedAudio } from "../recording/pbx-recorded-playback";

import type { PbxGateway } from "../pbx/pbx-gateway";
import type { PbxPlaybackFence } from "../pbx/external-media-socket";
import type { PbxCarrierDtmfEvent } from "../pbx/stasis-call-controller";
import type { PbxHandoffCallbackPort } from "../handoff/pbx-handoff-worker";
import type { VoiceApiClient } from "./voice-api-client";
import type {
  RecordingConsentDecision,
  RecordingConsentNoticeWindow,
} from "./native-voice-route";

const MAX_NOTICE_BYTES = 1024 * 1024;
const MAX_PENDING_DTMF = 16;
const NOTICE_TIMEOUT_MS = 20_000;
const ANSWER_TIMEOUT_MS = 12_000;
const ACTIVATION_TIMEOUT_MS = 8_000;

interface NoticeMedia {
  sessionId: string;
  format: string;
  optimalFrameSize: number;
}

type RecordingNoticeApi = Pick<
  VoiceApiClient,
  "getSession" | "recordPbxRecordingEvidence" | "recordPbxRecordedDisclosure"
>;

/** VOICE-R03-NATURAL-RECORDING-CONSENT-20261210: opens the scope-limited
 * decision channel (`native-voice-route.ts`'s
 * `createRecordingConsentConfirmationSlot`) for one notice window. Bound to
 * `createDuplexSession` by the caller (`server.ts`) so this module stays
 * ignorant of the duplex session/output-fence machinery -- only the
 * DTMF-shaped `runNoticeConsent` race below needs to know about it. */
export type SpokenRecordingConsentFactory = (
  window: RecordingConsentNoticeWindow,
  signal: AbortSignal,
) => {
  feedAudio: (chunk: Uint8Array) => void;
  result: Promise<RecordingConsentDecision | undefined>;
};

interface RecordingConsentWinnerIdentity {
  readonly sourceEventId: string;
  readonly occurredAt: string;
  readonly asteriskId?: string | undefined;
}

type ConsentWinner =
  | { kind: "dtmf"; input: PbxCarrierDtmfEvent }
  | { kind: "speech"; outcome: RecordingConsentDecision };

async function readApprovedAudio(
  directory: string,
  notice: { audioSha256: string; format: string },
) {
  if (
    !/^[a-f0-9]{64}$/.test(notice.audioSha256) ||
    (notice.format !== "ulaw" &&
      notice.format !== "alaw" &&
      notice.format !== "slin16")
  ) {
    throw new Error("pbx_notice_asset_invalid");
  }
  const file = await open(
    join(directory, `${notice.audioSha256}.${notice.format}`),
    "r",
  );
  try {
    const { size } = await file.stat();
    if (size < 1 || size > MAX_NOTICE_BYTES)
      throw new Error("pbx_notice_asset_size_invalid");
    const bytes = Buffer.alloc(size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        count,
        bytes.length - count,
        null,
      );
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    const audio = bytes.subarray(0, count);
    if (
      count !== size ||
      createHash("sha256").update(audio).digest("hex") !== notice.audioSha256
    ) {
      throw new Error("pbx_notice_asset_digest_mismatch");
    }
    return audio;
  } finally {
    await file.close();
  }
}

export function createPbxCallbackPort(
  api: Pick<VoiceApiClient, "getPbxCallbackOffer" | "submitPbxCallbackConsent">,
  directory: string,
): PbxHandoffCallbackPort {
  return {
    async getPrompt(reservation, token, signal) {
      const { offer } = await api.getPbxCallbackOffer(reservation, token, signal);
      if (!offer || signal.aborted) return null;
      const audio = await readApprovedAudio(directory, offer);
      return signal.aborted ? null : { ...offer, audio };
    },
    async submitConsent(reservation, token, evidence, signal) {
      const receipt = await api.submitPbxCallbackConsent(reservation, token, evidence, signal);
      if (!receipt?.taskId || !receipt.commandId) throw new Error("pbx_callback_receipt_missing");
    },
  };
}

async function sendNoticeFrame(
  gateway: PbxGateway,
  sessionId: string,
  frame: Uint8Array,
  signal: AbortSignal,
  fence?: PbxPlaybackFence,
): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      gateway.sendAudio(
        sessionId,
        frame,
        () => finish(),
        () => finish(new Error("pbx_notice_frame_discarded")),
        fence,
      );
    } catch (error) {
      finish(error);
    }
  });
}

/** Starts from the ordinary PBX media lifecycle. The approved raw audio is
 * stored by digest in the configured notice directory, with its codec as
 * the file extension. The directory holds no call audio. */
export function attachPbxRecordingConsent(
  gateway: PbxGateway,
  api: RecordingNoticeApi,
  directory: string,
  speechConsent?: SpokenRecordingConsentFactory,
): (sessionId: string) => Promise<void> | undefined {
  const formats = new Map<string, NoticeMedia>();
  const attempts = new Map<
    string,
    { control: AbortController; completed: Promise<void> }
  >();
  const start = (sessionId: string) => {
    const media = formats.get(sessionId);
    const current = gateway.controller.recordingNoticeContext(sessionId);
    if (
      !media ||
      !current ||
      attempts.has(sessionId) ||
      media.format !== current.notice.format
    )
      return;
    const control = new AbortController();
    const completed = runNoticeConsent(
      gateway,
      api,
      directory,
      media,
      current,
      control.signal,
      speechConsent,
    ).catch(() => {
      if (!control.signal.aborted)
        console.warn(
          "[voice-media-worker] PBX recording consent was unavailable",
        );
    });
    attempts.set(sessionId, { control, completed });
  };
  gateway.on("media.started", (media: NoticeMedia) => {
    formats.set(media.sessionId, media);
    queueMicrotask(() => start(media.sessionId));
  });
  gateway.on("media.ready", ({ sessionId }: { sessionId: string }) =>
    start(sessionId),
  );
  gateway.on("call.media_attached", ({ sessionId }: { sessionId?: string }) => {
    if (sessionId) start(sessionId);
  });
  const close = ({ sessionId }: { sessionId?: string }) => {
    if (!sessionId) return;
    attempts.get(sessionId)?.control.abort();
    attempts.delete(sessionId);
    formats.delete(sessionId);
  };
  gateway.on("media.closed", close);
  gateway.on("call.ended", close);
  return (sessionId) => {
    start(sessionId);
    return attempts.get(sessionId)?.completed;
  };
}

async function runNoticeConsent(
  gateway: PbxGateway,
  api: RecordingNoticeApi,
  directory: string,
  media: NoticeMedia,
  current: NonNullable<
    ReturnType<PbxGateway["controller"]["recordingNoticeContext"]>
  >,
  signal: AbortSignal,
  speechConsent?: SpokenRecordingConsentFactory,
): Promise<void> {
  const { sessionId, optimalFrameSize } = media;
  const { notice, capability, carrierChannelId, carrierLegId } = current;
  const playbackSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(NOTICE_TIMEOUT_MS),
  ]);
  let fence: PbxPlaybackFence | undefined;
  let playbackProven = false;
  const pending: PbxCarrierDtmfEvent[] = [];
  let overflowed = false;
  let afterNotice: ((input: PbxCarrierDtmfEvent) => boolean) | undefined;
  let firstAnswer: PbxCarrierDtmfEvent | undefined;
  let notify: ((input: PbxCarrierDtmfEvent) => void) | undefined;
  const remember = (input: PbxCarrierDtmfEvent) => {
    if (
      firstAnswer ||
      overflowed ||
      input.sessionId !== sessionId ||
      input.carrierChannelId !== carrierChannelId ||
      input.carrierLegId !== carrierLegId
    )
      return;
    if (!afterNotice) {
      // Keep the prefix intact until the PBX clock can distinguish early tones.
      if (pending.length < MAX_PENDING_DTMF) pending.push(input);
      else overflowed = true;
    } else if (afterNotice(input)) {
      firstAnswer = input;
      notify?.(input);
    }
  };
  gateway.on("call.carrier_dtmf", remember);
  try {
    const { session } = await api.getSession(sessionId, playbackSignal);
    const claims = capability.claims;
    const watermark = session?.lastAppliedControlSequence;
    if (
      session?.voiceSessionId !== sessionId ||
      claims.voiceSessionId !== sessionId ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.leaseEpoch !== claims.leaseEpoch ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      typeof watermark !== "number" ||
      !Number.isSafeInteger(watermark) ||
      watermark < 0
    )
      return;

    const audio = await readApprovedAudio(directory, notice);
    playbackSignal.throwIfAborted();
    if (
      !Number.isSafeInteger(optimalFrameSize) ||
      optimalFrameSize < 1 ||
      audio.length % optimalFrameSize !== 0
    )
      return;
    fence = gateway.capturePlaybackFence(sessionId);
    for (let offset = 0; offset < audio.length; offset += optimalFrameSize) {
      await sendNoticeFrame(
        gateway,
        sessionId,
        audio.subarray(offset, offset + optimalFrameSize),
        playbackSignal,
        fence,
      );
    }
    const boundary = await gateway.awaitRecordingNoticeBoundary(
      sessionId,
      carrierLegId,
      fence,
      playbackSignal,
    );
    const noticeAt = Date.parse(boundary.occurredAt);
    if (
      playbackSignal.aborted ||
      boundary.sessionId !== sessionId ||
      boundary.connectionId !== fence.connectionId ||
      boundary.carrierLegId !== carrierLegId ||
      boundary.carrierChannelId !== carrierChannelId ||
      !boundary.markerId ||
      !Number.isFinite(noticeAt) ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      return;
    playbackProven = true;
    // Latch the first answer, including a refusal, before awaiting storage.
    afterNotice = (input) =>
      input.asteriskId === boundary.asteriskId &&
      Date.parse(input.occurredAt) - input.durationMs > noticeAt;
    firstAnswer = pending.find(afterNotice);
    pending.length = 0;
    const noticeSourceEventId = `asterisk-recording-notice:${boundary.markerId}`;
    const stored = await api.recordPbxRecordingEvidence(
      sessionId,
      capability.token,
      {
        sourceEventId: noticeSourceEventId,
        occurredAt: boundary.occurredAt,
        sequence: watermark + 1,
        mediaEpoch: 0,
        eventType: "recording_notice_delivered",
        payload: {
          ...notice,
          audioFormat: notice.format,
          asteriskId: boundary.asteriskId,
          completionSource: "provider_playback",
          outcome: "completed",
          playbackMarkerId: boundary.markerId,
        },
      },
      playbackSignal,
    );
    // If the retained prefix had no answer, a dropped tone could be a refusal.
    if (
      (overflowed && !firstAnswer) ||
      playbackSignal.aborted ||
      stored?.gap !== false ||
      stored.session?.voiceSessionId !== sessionId ||
      stored.appliedThroughSequence !== watermark + 1 ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      return;

    // VOICE-R03-NATURAL-RECORDING-CONSENT-20261210: a spoken reply races the
    // same DTMF answer above -- never in place of it (the DTMF path above is
    // untouched). Only armed once a DTMF answer has not already latched from
    // the retained prefix, and only for the carrier codec this bridge's
    // native route can actually decode (`native-voice-route.ts`: "there is
    // no alaw decode path").
    const speechCancel = new AbortController();
    const spokenConsent =
      !firstAnswer && speechConsent && media.format === "ulaw"
        ? speechConsent(
            {
              sessionId,
              carrierLegId,
              noticeSourceEventId,
              noticeAudio: audio,
              noticeFrameSize: optimalFrameSize,
              noticeSequence: watermark + 1,
            },
            AbortSignal.any([
              signal,
              speechCancel.signal,
              AbortSignal.timeout(ANSWER_TIMEOUT_MS),
            ]),
          )
        : undefined;
    const onSpokenAudio = spokenConsent
      ? (input: { sessionId: string; chunk: Uint8Array }) => {
          if (input.sessionId === sessionId) spokenConsent.feedAudio(input.chunk);
        }
      : undefined;
    if (onSpokenAudio) gateway.on("audio.inbound", onSpokenAudio);
    let winner: ConsentWinner | undefined;
    try {
      winner = firstAnswer
        ? { kind: "dtmf", input: firstAnswer }
        : await new Promise<ConsentWinner | undefined>((resolve) => {
            const cancel = () => finish(undefined);
            const timer = setTimeout(cancel, ANSWER_TIMEOUT_MS).unref();
            function finish(value: ConsentWinner | undefined) {
              notify = undefined;
              clearTimeout(timer);
              signal.removeEventListener("abort", cancel);
              resolve(value);
            }
            signal.addEventListener("abort", cancel, { once: true });
            notify = (input) => finish({ kind: "dtmf", input });
            void spokenConsent?.result.then((outcome) => {
              if (outcome) finish({ kind: "speech", outcome });
            });
          });
    } finally {
      if (onSpokenAudio) gateway.off("audio.inbound", onSpokenAudio);
      // Whichever side won (or neither did), the losing side's connection
      // must never outlive this decision -- zero new connections once the
      // call has already moved past the consent window.
      speechCancel.abort();
    }
    if (
      !winner ||
      signal.aborted ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      return;
    const activationSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(ACTIVATION_TIMEOUT_MS),
    ]);
    const consent =
      winner.kind === "dtmf"
        ? await api.recordPbxRecordingEvidence(
            sessionId,
            capability.token,
            {
              sourceEventId: winner.input.sourceEventId,
              occurredAt: winner.input.occurredAt,
              sequence: watermark + 2,
              mediaEpoch: 0,
              eventType: "recording_consent_received",
              payload: {
                noticeSourceEventId,
                digit: winner.input.digit,
                durationMs: winner.input.durationMs,
                asteriskId: winner.input.asteriskId,
                timingSource: "provider",
                replay: false,
              },
            },
            activationSignal,
          )
        : await createNaturalRecordingConsentRecorder(api)(
            {
              voiceSessionId: sessionId,
              capabilityToken: capability.token,
              purpose: "recording_disclosure",
              noticeSourceEventId,
              granted: winner.outcome.granted,
              sequence: watermark + 2,
              mediaEpoch: 0,
              utterance: winner.outcome.utterance,
            },
            activationSignal,
          );
    const winnerIdentity: RecordingConsentWinnerIdentity =
      winner.kind === "dtmf"
        ? winner.input
        : {
            sourceEventId: `speech-consent:${winner.outcome.utterance.evidenceRef}`,
            occurredAt: winner.outcome.utterance.capturedAt,
            asteriskId: boundary.asteriskId,
          };
    if (
      notice.pairedDisclosure &&
      consent.gap === false &&
      consent.appliedThroughSequence === watermark + 2 &&
      consent.session?.voiceSessionId === sessionId &&
      gateway.isRecordingNoticeCurrent(sessionId, fence) &&
      !signal.aborted
    ) {
      await playRecordedDisclosure(
        gateway,
        api,
        directory,
        media,
        current,
        winnerIdentity,
        consent,
        signal,
      );
    }
  } finally {
    gateway.off("call.carrier_dtmf", remember);
    if (
      fence &&
      !playbackProven &&
      gateway.isRecordingNoticeCurrent(sessionId, fence)
    ) {
      gateway.flush(sessionId);
    }
  }
}

async function playRecordedDisclosure(
  gateway: PbxGateway,
  api: RecordingNoticeApi,
  directory: string,
  media: NoticeMedia,
  current: NonNullable<
    ReturnType<PbxGateway["controller"]["recordingNoticeContext"]>
  >,
  consent: RecordingConsentWinnerIdentity,
  appliedConsent: Awaited<
    ReturnType<VoiceApiClient["recordPbxRecordingEvidence"]>
  >,
  signal: AbortSignal,
): Promise<void> {
  const { sessionId, optimalFrameSize } = media;
  const { carrierLegId, carrierChannelId, capability, notice } = current;
  const approved = notice.pairedDisclosure;
  const recording = gateway.controller.bookingPlaybackContext(sessionId);
  if (
    !approved ||
    !recording ||
    recording.disclosureReady ||
    recording.carrierLegId !== carrierLegId ||
    recording.carrierChannelId !== carrierChannelId ||
    approved.format !== media.format ||
    !consent.asteriskId
  )
    return;

  const bounded = AbortSignal.any([
    signal,
    AbortSignal.timeout(NOTICE_TIMEOUT_MS),
  ]);
  const audio = await readApprovedAudio(directory, approved);
  if (audio.byteLength % optimalFrameSize !== 0)
    throw new Error("pbx_disclosure_frame_size_invalid");
  const readCapture = async (through: number) => {
    for (;;) {
      bounded.throwIfAborted();
      try {
        const capture = await gateway.controller.readActivePairedRecording(
          sessionId,
          carrierLegId,
          bounded,
        );
        if (
          capture.captureId !== recording.captureId ||
          capture.carrierChannelId !== carrierChannelId
        ) {
          throw new Error("pbx_recorded_disclosure_capture_changed");
        }
        if (Date.parse(capture.utcEnd) >= through) return capture;
      } catch (error) {
        if (!(error instanceof AriHttpError) || error.status !== 404)
          throw error;
      }
      await delay(100, undefined, { signal: bounded, ref: false });
    }
  };
  // The recording arm acknowledgement alone supplies no sample clock. Wait
  // for the verified active capture before beginning this separately approved notice.
  const opened = await readCapture(Date.parse(consent.occurredAt));
  if (Date.parse(opened.utcStart) < Date.parse(consent.occurredAt)) {
    throw new Error("pbx_disclosure_recording_precedes_consent");
  }
  bounded.throwIfAborted();
  const fence = gateway.capturePlaybackFence(sessionId);
  let playbackProven = false;
  try {
    const start = await gateway.controller.observeRecordingNoticeTime(
      sessionId,
      carrierLegId,
      bounded,
    );
    if (
      start.carrierChannelId !== carrierChannelId ||
      start.carrierLegId !== carrierLegId ||
      start.asteriskId !== consent.asteriskId ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      throw new Error("pbx_recorded_disclosure_carrier_changed");
    for (let offset = 0; offset < audio.length; offset += optimalFrameSize) {
      await sendNoticeFrame(
        gateway,
        sessionId,
        audio.subarray(offset, offset + optimalFrameSize),
        bounded,
        fence,
      );
    }
    const end = await gateway.awaitRecordingNoticeBoundary(
      sessionId,
      carrierLegId,
      fence,
      bounded,
    );
    if (
      end.sessionId !== sessionId ||
      end.connectionId !== fence.connectionId ||
      end.carrierChannelId !== carrierChannelId ||
      end.carrierLegId !== carrierLegId ||
      end.asteriskId !== consent.asteriskId ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      throw new Error("pbx_recorded_disclosure_carrier_changed");
    playbackProven = true;
    const captured = await readCapture(Date.parse(end.occurredAt));
    const matched = matchPbxRecordedAudio(
      captured,
      audio,
      start.occurredAt,
      end.occurredAt,
    );
    if (
      !matched ||
      captured.utcStart !== opened.utcStart ||
      !gateway.isRecordingNoticeCurrent(sessionId, fence)
    )
      throw new Error("pbx_recorded_disclosure_not_verified");

    bounded.throwIfAborted();
    await api.recordPbxRecordedDisclosure(
      sessionId,
      capability.token,
      {
        captureId: captured.captureId,
        carrierChannelId,
        carrierLegId,
        asteriskId: consent.asteriskId,
        markerId: end.markerId,
        consentSourceEventId: consent.sourceEventId,
        audioSha256: approved.audioSha256,
        disclosureTextVersion: notice.disclosureTextVersion,
        mediaEpoch: 0,
        controlSequence: appliedConsent.appliedThroughSequence,
        sessionVersion: appliedConsent.session.sessionVersion,
        captureStartedAt: captured.utcStart,
        playbackCompletedAt: end.occurredAt,
        ...matched,
      },
      bounded,
    );
    if (
      !bounded.aborted &&
      gateway.isRecordingNoticeCurrent(sessionId, fence)
    ) {
      gateway.controller.markPairedRecordingDisclosed(
        sessionId,
        captured.captureId,
      );
    }
  } finally {
    if (!playbackProven && gateway.isRecordingNoticeCurrent(sessionId, fence)) {
      gateway.flush(sessionId);
    }
  }
}

export const RECORDING_CONSENT_PURPOSES = [
  "recording_disclosure",
  "callback_contact",
] as const;
export type RecordingConsentPurpose =
  (typeof RECORDING_CONSENT_PURPOSES)[number];

/** Recording/callback consent never grants order or mutation confirmation. */
export function assertRecordingConsentPurpose(
  purpose: string,
): asserts purpose is RecordingConsentPurpose {
  if (
    !RECORDING_CONSENT_PURPOSES.includes(purpose as RecordingConsentPurpose)
  ) {
    throw new Error(`recording_consent_purpose_disallowed:${purpose}`);
  }
}

export interface NaturalRecordingConsentInput {
  voiceSessionId: string;
  capabilityToken: string;
  purpose: RecordingConsentPurpose;
  noticeSourceEventId: string;
  granted: boolean;
  sequence: number;
  mediaEpoch: number;
  utterance: VoiceUtteranceEvidence;
}

export function createNaturalRecordingConsentRecorder(
  api: Pick<VoiceApiClient, "recordPbxRecordingEvidence">,
) {
  return async function recordNaturalConsent(
    input: NaturalRecordingConsentInput,
    signal: AbortSignal = AbortSignal.timeout(ACTIVATION_TIMEOUT_MS),
  ) {
    assertRecordingConsentPurpose(input.purpose);
    const utterance = voiceUtteranceEvidenceSchema.parse(input.utterance);
    if (!utterance.echoFiltered) {
      throw new Error("recording_consent_utterance_not_echo_filtered");
    }
    if (utterance.voiceSessionId !== input.voiceSessionId) {
      throw new Error("recording_consent_session_mismatch");
    }
    return api.recordPbxRecordingEvidence(
      input.voiceSessionId,
      input.capabilityToken,
      {
        sourceEventId: `speech-consent:${utterance.evidenceRef}`,
        occurredAt: utterance.capturedAt,
        sequence: input.sequence,
        mediaEpoch: input.mediaEpoch,
        eventType: "recording_consent_received",
        payload: {
          noticeSourceEventId: input.noticeSourceEventId,
          method: "speech_llm",
          consentPurpose: input.purpose,
          granted: input.granted,
          sourceUtteranceRef: utterance.evidenceRef,
          inputItemId: utterance.inputItemId,
          callerLegId: utterance.callerLegId,
          inputSequence: utterance.inputSequence,
          startedAfterPlaybackSeq: utterance.startedAfterPlaybackSeq,
          echoFiltered: utterance.echoFiltered,
          timingSource: "speech_utterance",
          replay: false,
        },
      },
      signal,
    );
  };
}
