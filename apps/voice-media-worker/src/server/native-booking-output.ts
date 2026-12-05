import { createHash } from "node:crypto";
import {
  voiceToolResultSchemas,
  type VoiceDialogueOutput,
} from "@drts/contracts";
import { pcm16ToMuLaw } from "../media/audio-codec";
import {
  ASTERISK_WAV_HEADER_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "../recording/asterisk-wav";
import {
  MAX_NATIVE_READBACK_AUDIO_MS,
  type NativePassengerNarrationRenderer,
  type NativeVoiceOutputAuthority,
  type NativeVoiceReadbackOutput,
} from "./native-voice-route";
import type { NativePassengerNarration } from "../dialogue/call-turn-coordinator";
import { MAX_SPOKEN_REPLY_CHARS } from "../dialogue/reply-guard";
import type {
  GetSessionResult,
  PbxBookingReceipt,
  VoiceApiClient,
} from "./voice-api-client";

type NativeOutputRequest = Parameters<NativeVoiceOutputAuthority>[0];
type Session = GetSessionResult["session"];

type BookingOutputClient = Pick<
  VoiceApiClient,
  "getSession" | "issueCapability" | "requestHandoff" | "readPbxBookingReceipt"
>;

export type NativeBookingWavRenderer = (
  request: { sessionId: string; text: string },
  signal: AbortSignal,
) => Promise<Uint8Array>;

const statusQuery: VoiceDialogueOutput = {
  intent: "status",
  text: "",
  slots: [],
  tools: [{ name: "get_bound_booking_status", args: {} }],
  usage: { inputTokens: null, outputTokens: null },
  terminal: "tool_required",
};

const dispatchAnnouncements = new Set([
  "車輛已到指定上車點",
  "司機已接單",
  "正在等候司機確認",
  "正在轉由調度協助",
  "仍在找車或重新安排",
  "已停止／本次無法供車",
  "行程已完成",
  "訂單已取消",
]);

function isCurrent(session: Session, sessionId: string): boolean {
  return (
    session.voiceSessionId === sessionId &&
    session.controlOwner === "ai" &&
    typeof session.dialogState === "string" &&
    session.dialogState !== "closed" &&
    Number.isSafeInteger(session.inputEpoch) &&
    Number.isSafeInteger(session.sessionVersion)
  );
}

function hasSameBinding(reference: Session, current: Session): boolean {
  return (
    isCurrent(current, reference.voiceSessionId) &&
    current.resourceScopeId === reference.resourceScopeId &&
    current.routeProfileVersion === reference.routeProfileVersion &&
    current.leaseEpoch === reference.leaseEpoch &&
    current.inputEpoch === reference.inputEpoch
  );
}

function toCarrierFrames(
  wav: Uint8Array,
  maxAudioMs = 10_000,
): readonly Uint8Array[] | undefined {
  const maxAudioSamples = (ASTERISK_WAV_SAMPLE_RATE * maxAudioMs) / 1_000;
  if (wav.byteLength > ASTERISK_WAV_HEADER_BYTES + maxAudioSamples * 2)
    return undefined;
  const pcm = getAsteriskWavPcm(wav, "closed");
  if (!pcm) return undefined;
  const source = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samplesPerFrame = ASTERISK_WAV_SAMPLE_RATE / 50;
  const frames: Uint8Array[] = [];
  for (
    let offset = 0;
    offset < source.byteLength / 2;
    offset += samplesPerFrame
  ) {
    const samples = new Int16Array(samplesPerFrame);
    const available = Math.min(samples.length, source.byteLength / 2 - offset);
    for (let index = 0; index < available; index += 1) {
      samples[index] = source.getInt16((offset + index) * 2, true);
    }
    frames.push(pcm16ToMuLaw(samples));
  }
  return frames;
}

export function createNativePassengerNarrationRenderer(
  client: Pick<VoiceApiClient, "getSession">,
  renderWav: NativeBookingWavRenderer,
): NativePassengerNarrationRenderer {
  const matches = (session: Session, prompt: NativePassengerNarration) =>
    isCurrent(session, prompt.sessionId) &&
    session.resourceScopeId === prompt.resourceScopeId &&
    session.routeProfileVersion === prompt.routeProfileVersion &&
    session.leaseEpoch === prompt.leaseEpoch &&
    session.sessionVersion === prompt.sessionVersion &&
    session.inputEpoch === prompt.inputEpoch &&
    session.pendingInput === false;
  return async (prompt, signal) => {
    if (
      !prompt.text.trim() ||
      prompt.text.length > MAX_SPOKEN_REPLY_CHARS ||
      !Number.isFinite(prompt.expiresAt) ||
      Date.now() >= prompt.expiresAt
    )
      return undefined;
    signal.throwIfAborted();
    const { session } = await client.getSession(prompt.sessionId, signal);
    signal.throwIfAborted();
    if (!matches(session, prompt) || Date.now() >= prompt.expiresAt)
      return undefined;
    const wav = await renderWav(
      { sessionId: prompt.sessionId, text: prompt.text },
      signal,
    );
    signal.throwIfAborted();
    if (Date.now() >= prompt.expiresAt) return undefined;
    const { session: current } = await client.getSession(
      prompt.sessionId,
      signal,
    );
    signal.throwIfAborted();
    if (!matches(current, prompt) || Date.now() >= prompt.expiresAt)
      return undefined;
    return toCarrierFrames(wav);
  };
}

export function createNativeBookingStatusAuthority(
  client: BookingOutputClient,
  renderWav: NativeBookingWavRenderer,
): (
  request: NativeOutputRequest,
  signal: AbortSignal,
) => Promise<readonly Uint8Array[] | undefined> {
  return async (
    { sessionId, responseId, proposals, verifiedInput },
    signal,
  ) => {
    const [proposal] = proposals;
    if (
      !verifiedInput ||
      verifiedInput.sessionId !== sessionId ||
      proposals.length !== 1 ||
      proposal?.responseId !== responseId ||
      proposal.proposal.name !== "get_bound_booking_status" ||
      Object.keys(proposal.proposal.args).length
    )
      return undefined;

    signal.throwIfAborted();
    const { session } = await client.getSession(sessionId, signal);
    if (
      !isCurrent(session, sessionId) ||
      session.pendingInput !== false ||
      session.inputEpoch !== verifiedInput.inputEpoch ||
      session.sessionVersion !== verifiedInput.sessionVersion
    )
      return undefined;
    signal.throwIfAborted();
    const capability = await client.issueCapability(
      {
        voiceSessionId: sessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        scopes: ["session_execute", "order_read_bound"],
      },
      signal,
    );
    signal.throwIfAborted();
    const { results } = await client.requestHandoff(
      sessionId,
      capability.token,
      {
        inputEpoch: verifiedInput.inputEpoch,
        output: statusQuery,
      },
      signal,
    );
    const result = voiceToolResultSchemas.get_bound_booking_status.safeParse(
      results[0],
    );
    if (results.length !== 1 || !result.success || result.data === null)
      return undefined;

    let text = result.data.status;
    if (text === "已受理，正在找車") {
      signal.throwIfAborted();
      const receipt = await client.readPbxBookingReceipt(
        sessionId,
        capability.token,
        undefined,
        signal,
      );
      if (
        receipt?.status !== "succeeded" ||
        receipt.orderId !== result.data.orderId
      ) {
        text = "正在找車";
      }
    } else if (
      !dispatchAnnouncements.has(text) &&
      !/^司機已接單，預計 \d{1,4} 分鐘到達$/.test(text)
    ) {
      return undefined;
    }

    signal.throwIfAborted();
    const wav = await renderWav({ sessionId, text }, signal);
    signal.throwIfAborted();
    const { session: current } = await client.getSession(sessionId, signal);
    if (
      !hasSameBinding(session, current) ||
      current.sessionVersion !== session.sessionVersion ||
      current.pendingInput !== false
    )
      return undefined;
    signal.throwIfAborted();
    return toCarrierFrames(wav);
  };
}

export type NativeBookingReceiptRenderer = (
  binding: NativeVoiceReadbackOutput["binding"],
  receipt: PbxBookingReceipt,
  signal: AbortSignal,
) => Promise<readonly Uint8Array[] | undefined>;

const receiptAnnouncements = {
  pending: "叫車需求仍在確認中。",
  succeeded: "已受理您的叫車需求。",
  rejected: "這次叫車未能成立。",
} satisfies Record<PbxBookingReceipt["status"], string>;

export function createNativeBookingReceiptRenderer(
  client: Pick<BookingOutputClient, "getSession">,
  renderWav: NativeBookingWavRenderer,
): NativeBookingReceiptRenderer {
  return async (binding, receipt, signal) => {
    const text = receiptAnnouncements[receipt.status];
    if (
      typeof text !== "string" ||
      !receipt.commandId?.trim() ||
      !Number.isSafeInteger(receipt.resultVersion) ||
      receipt.resultVersion < 1 ||
      (receipt.status === "succeeded"
        ? !receipt.orderId?.trim()
        : receipt.orderId !== null)
    )
      return undefined;

    signal.throwIfAborted();
    const { session } = await client.getSession(binding.sessionId, signal);
    if (
      !isCurrent(session, binding.sessionId) ||
      session.inputEpoch !== binding.inputEpoch ||
      session.routeProfileVersion !== binding.routeProfileVersion ||
      session.leaseEpoch !== binding.leaseEpoch ||
      session.resourceScopeId !== binding.resourceScopeId ||
      session.sessionVersion <= binding.sessionVersion ||
      session.pendingInput !== false ||
      session.commitStatus !== receipt.status
    )
      return undefined;

    signal.throwIfAborted();
    const wav = await renderWav({ sessionId: binding.sessionId, text }, signal);
    signal.throwIfAborted();
    const { session: current } = await client.getSession(
      binding.sessionId,
      signal,
    );
    if (
      !hasSameBinding(session, current) ||
      current.sessionVersion !== session.sessionVersion ||
      current.pendingInput !== false ||
      current.commitStatus !== receipt.status
    )
      return undefined;
    signal.throwIfAborted();
    return toCarrierFrames(wav);
  };
}

type NativeBookingToolClient = Pick<
  BookingOutputClient,
  "getSession" | "issueCapability" | "requestHandoff"
>;
type NativeBookingTool =
  | "prepare_booking_readback"
  | "check_booking_eligibility";

async function requestNativeBookingTool(
  client: NativeBookingToolClient,
  request: NativeOutputRequest,
  name: NativeBookingTool,
  signal: AbortSignal,
) {
  const { sessionId, responseId, proposals, verifiedInput } = request;
  const [proposal] = proposals;
  if (
    !verifiedInput ||
    verifiedInput.sessionId !== sessionId ||
    proposals.length !== 1 ||
    proposal?.responseId !== responseId ||
    proposal.proposal.name !== name ||
    Object.keys(proposal.proposal.args).length
  )
    return undefined;

  signal.throwIfAborted();
  const { session } = await client.getSession(sessionId, signal);
  if (
    !isCurrent(session, sessionId) ||
    session.inputEpoch === undefined ||
    session.pendingInput !== false ||
    session.sessionVersion !== verifiedInput.sessionVersion ||
    session.inputEpoch !== verifiedInput.inputEpoch
  )
    return undefined;

  signal.throwIfAborted();
  const capability = await client.issueCapability(
    {
      voiceSessionId: sessionId,
      resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion,
      leaseEpoch: session.leaseEpoch,
      scopes: ["session_execute"],
    },
    signal,
  );
  signal.throwIfAborted();
  const { results } = await client.requestHandoff(
    sessionId,
    capability.token,
    {
      inputEpoch: session.inputEpoch,
      output: {
        ...statusQuery,
        intent: "book",
        tools: [{ name, args: {} }],
      } satisfies VoiceDialogueOutput,
    },
    signal,
  );
  return results.length === 1
    ? {
        session,
        inputEpoch: session.inputEpoch,
        mediaEpoch: verifiedInput.mediaEpoch,
        raw: results[0],
      }
    : undefined;
}

export function createNativeBookingEligibilityAuthority(
  client: NativeBookingToolClient,
  renderWav: NativeBookingWavRenderer,
): NativeVoiceOutputAuthority {
  return async (request, signal) => {
    const authorized = await requestNativeBookingTool(
      client,
      request,
      "check_booking_eligibility",
      signal,
    );
    if (!authorized) return undefined;
    const result = voiceToolResultSchemas.check_booking_eligibility.safeParse(
      authorized.raw,
    );
    if (!result.success) return undefined;
    const announcements = {
      serviceable: "行程符合服務條件，請接著核對訂單資料。",
      manual_review: "這趟行程需要客服協助確認。",
      not_serviceable: "目前這趟行程超出服務範圍。",
    };
    signal.throwIfAborted();
    const wav = await renderWav(
      { sessionId: request.sessionId, text: announcements[result.data.status] },
      signal,
    );
    signal.throwIfAborted();
    const { session: current } = await client.getSession(
      request.sessionId,
      signal,
    );
    if (
      !hasSameBinding(authorized.session, current) ||
      current.sessionVersion !== authorized.session.sessionVersion
    ) {
      return undefined;
    }
    signal.throwIfAborted();
    return toCarrierFrames(wav);
  };
}

export function createNativeBookingReadbackAuthority(
  client: NativeBookingToolClient,
  renderWav: NativeBookingWavRenderer,
): (
  request: NativeOutputRequest,
  signal: AbortSignal,
) => Promise<NativeVoiceReadbackOutput | undefined> {
  return async (request, signal) => {
    const authorized = await requestNativeBookingTool(
      client,
      request,
      "prepare_booking_readback",
      signal,
    );
    if (!authorized) return undefined;
    const { session, raw } = authorized;
    const { sessionId } = request;
    const result =
      voiceToolResultSchemas.prepare_booking_readback.safeParse(raw);
    if (!result.success) return undefined;
    const {
      confirmation: plan,
      script,
      playbackTaskId,
      draftVersion,
    } = result.data;
    if (
      !plan ||
      plan.script !== script ||
      plan.readbackPlaybackId !== playbackTaskId ||
      plan.mediaEpoch === undefined ||
      plan.mediaEpoch !== authorized.mediaEpoch ||
      plan.controlSequence === undefined ||
      !/^[0-9a-f]{64}$/.test(plan.snapshotHash) ||
      createHash("sha256").update(script).digest("hex") !==
        plan.readbackScriptHash ||
      Date.parse(plan.expiresAt) <= Date.now()
    )
      return undefined;

    // Preparing promotes a canonical draft and advances the durable session
    // version. Pin that resulting version for synthesis and playback.
    signal.throwIfAborted();
    const { session: prepared } = await client.getSession(sessionId, signal);
    if (
      !hasSameBinding(session, prepared) ||
      prepared.sessionVersion <= session.sessionVersion ||
      prepared.sessionVersion !== plan.sessionVersion ||
      prepared.lastAppliedControlSequence !== plan.controlSequence ||
      prepared.confirmationState !== "readback_playing" ||
      prepared.pendingInput !== false
    )
      return undefined;
    signal.throwIfAborted();
    const wav = await renderWav({ sessionId, text: script }, signal);
    signal.throwIfAborted();
    const { session: current } = await client.getSession(sessionId, signal);
    if (
      !hasSameBinding(prepared, current) ||
      current.sessionVersion !== prepared.sessionVersion ||
      current.lastAppliedControlSequence !== plan.controlSequence ||
      current.confirmationState !== "readback_playing" ||
      current.pendingInput !== false ||
      Date.parse(plan.expiresAt) <= Date.now()
    )
      return undefined;
    signal.throwIfAborted();
    const frames = toCarrierFrames(wav, MAX_NATIVE_READBACK_AUDIO_MS);
    if (!frames?.length) return undefined;
    return {
      plan,
      frames,
      binding: {
        sessionId,
        resourceScopeId: current.resourceScopeId,
        routeProfileVersion: current.routeProfileVersion,
        leaseEpoch: current.leaseEpoch,
        sessionVersion: current.sessionVersion,
        inputEpoch: authorized.inputEpoch,
        draftVersion,
        mediaEpoch: plan.mediaEpoch,
        controlSequence: plan.controlSequence,
      },
    };
  };
}
