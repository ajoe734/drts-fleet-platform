import { createHash, randomUUID } from "node:crypto";
import { pcm16ToMuLaw } from "../media/audio-codec";
import {
  ASTERISK_WAV_HEADER_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "../recording/asterisk-wav";
import {
  MAX_NATIVE_READBACK_AUDIO_MS,
  type NativeVoiceOutputAuthority,
  type NativeVoiceReadbackOutput,
} from "./native-voice-route";
import { MAX_SPOKEN_REPLY_CHARS } from "../dialogue/reply-guard";
import {
  buildTrustedExecutionContext,
  type GetSessionResult,
  type PbxBookingReceipt,
  type VoiceApiClient,
} from "./voice-api-client";

type NativeOutputRequest = Parameters<NativeVoiceOutputAuthority>[0];
type Session = GetSessionResult["session"];

type BookingOutputClient = Pick<
  VoiceApiClient,
  "getSession" | "issueCapability" | "executeToolCall" | "readPbxBookingReceipt"
>;

export type NativeBookingWavRenderer = (
  request: { sessionId: string; text: string },
  signal: AbortSignal,
) => Promise<Uint8Array>;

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

export function wavToMuLawCarrierFrames(
  wav: Uint8Array,
  maxAudioMs = MAX_NATIVE_READBACK_AUDIO_MS,
): readonly Uint8Array[] | undefined {
  return toCarrierFrames(wav, maxAudioMs);
}

const ACCEPTED_ANNOUNCEMENT_WITH_ETA = /^司機已接單，預計 \d{1,4} 分鐘到達$/;
type DispatchAnnouncementRule = {
  projection: string;
  allowedStatuses: ReadonlySet<string>;
  allowedDriverTaskStatuses?: ReadonlySet<string>;
  disallowedDriverTaskStatuses?: ReadonlySet<string>;
  allowedAssignmentStatuses?: ReadonlySet<string>;
  disallowedAssignmentStatuses?: ReadonlySet<string>;
};
const ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES = new Set([
  "pending_acceptance",
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
]);
const ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES = new Set([
  "assigned",
  "accepted",
  "completed",
]);
const ACCEPTED_ANNOUNCEMENT_RULE: DispatchAnnouncementRule = {
  projection: "accepted",
  allowedStatuses: new Set(["assigned", "driver_accepted", "enroute_pickup", "active"]),
  allowedDriverTaskStatuses: new Set(["accepted"]),
  allowedAssignmentStatuses: new Set(["accepted"]),
};
const DISPATCH_ANNOUNCEMENT_RULES = new Map<string, DispatchAnnouncementRule>([
  [
    "正在等候司機確認",
    {
      projection: "offered",
      allowedStatuses: new Set([
        "ready_for_dispatch",
        "preassigned",
        "assigned",
        "active",
      ]),
      allowedDriverTaskStatuses: new Set(["pending_acceptance"]),
      allowedAssignmentStatuses: new Set(["assigned"]),
    },
  ],
  [
    "已受理，正在找車",
    {
      projection: "matching",
      allowedStatuses: new Set([
        "created",
        "recording_pending",
        "ready_for_dispatch",
        "preassigned",
        "assigned",
        "active",
      ]),
      disallowedDriverTaskStatuses: ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES,
      disallowedAssignmentStatuses: ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES,
    },
  ],
  [
    "車輛已到指定上車點",
    {
      projection: "arrived",
      allowedStatuses: new Set([
        "driver_accepted",
        "enroute_pickup",
        "arrived_pickup",
        "on_trip",
        "proof_pending",
        "completed",
        "active",
      ]),
      allowedDriverTaskStatuses: new Set([
        "arrived_pickup",
        "on_trip",
        "proof_pending",
        "completed",
      ]),
    },
  ],
  [
    "正在轉由調度協助",
    {
      projection: "manual_intervention",
      allowedStatuses: new Set(["exception_hold", "no_supply", "active"]),
      disallowedDriverTaskStatuses: ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES,
      disallowedAssignmentStatuses: ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES,
    },
  ],
  [
    "仍在找車或重新安排",
    {
      projection: "retrying",
      allowedStatuses: new Set([
        "delayed_queue",
        "redispatch_required",
        "created",
        "ready_for_dispatch",
        "preassigned",
        "assigned",
        "active",
      ]),
      disallowedDriverTaskStatuses: ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES,
      disallowedAssignmentStatuses: ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES,
    },
  ],
  [
    "已停止／本次無法供車",
    {
      projection: "terminal",
      allowedStatuses: new Set([
        "no_supply",
        "dispatch_failed",
        "dispatch_timeout",
        "cancelled",
        "active",
      ]),
      disallowedDriverTaskStatuses: ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES,
      disallowedAssignmentStatuses: ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES,
    },
  ],
  [
    "行程已完成",
    {
      projection: "terminal",
      allowedStatuses: new Set(["completed", "active"]),
      allowedDriverTaskStatuses: new Set(["completed"]),
      allowedAssignmentStatuses: new Set(["completed"]),
    },
  ],
  [
    "訂單已取消",
    {
      projection: "terminal",
      allowedStatuses: new Set(["cancelled", "active"]),
      disallowedDriverTaskStatuses: ACTIVE_OR_COMPLETED_DRIVER_TASK_STATUSES,
      disallowedAssignmentStatuses: ACTIVE_OR_COMPLETED_ASSIGNMENT_STATUSES,
    },
  ],
]);
const LIST_BOOKINGS_ALLOWED_KEYS = new Set(["from", "to", "status", "hint"]);
const MAX_OPAQUE_REF_CHARS = 160;
const MAX_LIST_FILTER_CHARS = 600;

type StatusToolCall =
  | { name: "get_booking"; args: { booking_ref: string } }
  | {
      name: "list_bookings";
      args: { from?: string; to?: string; status?: string; hint?: string };
    };

type ParsedStatusToolRequest =
  | {
      toolCall: Extract<StatusToolCall, { name: "get_booking" }>;
      expectedBookingRef: string;
    }
  | {
      toolCall: Extract<StatusToolCall, { name: "list_bookings" }>;
      expectedBookingRef: null;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNonEmptyTrimmed(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function parseStatusToolProposal(
  proposal: NativeOutputRequest["proposals"][number]["proposal"],
): ParsedStatusToolRequest | undefined {
  if (proposal.name === "get_booking") {
    if (!isPlainRecord(proposal.args)) return undefined;
    for (const key of Object.keys(proposal.args)) {
      if (key !== "booking_ref") return undefined;
    }
    const bookingRef = parseNonEmptyTrimmed(
      proposal.args.booking_ref,
      MAX_OPAQUE_REF_CHARS,
    );
    if (!bookingRef) return undefined;
    return {
      toolCall: { name: "get_booking", args: { booking_ref: bookingRef } },
      expectedBookingRef: bookingRef,
    };
  }
  if (proposal.name === "list_bookings") {
    if (!isPlainRecord(proposal.args)) return undefined;
    const args: { from?: string; to?: string; status?: string; hint?: string } =
      {};
    for (const [key, value] of Object.entries(proposal.args)) {
      if (!LIST_BOOKINGS_ALLOWED_KEYS.has(key)) return undefined;
      if (value === undefined) continue;
      const parsed = parseNonEmptyTrimmed(value, MAX_LIST_FILTER_CHARS);
      if (!parsed) return undefined;
      args[key as keyof typeof args] = parsed;
    }
    return {
      toolCall: { name: "list_bookings", args },
      expectedBookingRef: null,
    };
  }
  return undefined;
}

function hasConsistentOrderIdentity(
  record: Record<string, unknown>,
  bookingRef: string,
): boolean {
  if (
    "order_id" in record &&
    record.order_id !== undefined &&
    record.order_id !== null &&
    record.order_id !== bookingRef
  ) {
    return false;
  }
  if (
    "orderId" in record &&
    record.orderId !== undefined &&
    record.orderId !== null &&
    record.orderId !== bookingRef
  ) {
    return false;
  }
  return true;
}

function extractAuthorizedBookingRecord(
  request: ParsedStatusToolRequest,
  toolResult: Awaited<ReturnType<BookingOutputClient["executeToolCall"]>>,
): { bookingRef: string; record: Record<string, unknown> } | undefined {
  if (
    !toolResult ||
    toolResult.outcome !== "ok" ||
    !isPlainRecord(toolResult.data)
  ) {
    return undefined;
  }
  if (
    toolResult.tool !== undefined &&
    toolResult.tool !== request.toolCall.name
  ) {
    return undefined;
  }
  if (request.toolCall.name === "get_booking") {
    if ("bookings" in toolResult.data) return undefined;
    if (
      typeof toolResult.data.booking_ref !== "string" ||
      toolResult.data.booking_ref !== request.expectedBookingRef ||
      !hasConsistentOrderIdentity(toolResult.data, request.expectedBookingRef)
    ) {
      return undefined;
    }
    return {
      bookingRef: request.expectedBookingRef,
      record: toolResult.data,
    };
  }
  if (
    !Array.isArray(toolResult.data.bookings) ||
    toolResult.data.bookings.length !== 1
  ) {
    return undefined;
  }
  const [onlyBooking] = toolResult.data.bookings;
  if (!isPlainRecord(onlyBooking)) return undefined;
  const bookingRef = onlyBooking.booking_ref;
  if (
    typeof bookingRef !== "string" ||
    bookingRef.trim().length === 0 ||
    bookingRef !== bookingRef.trim() ||
    bookingRef.length > MAX_OPAQUE_REF_CHARS ||
    !hasConsistentOrderIdentity(onlyBooking, bookingRef)
  ) {
    return undefined;
  }
  return { bookingRef, record: onlyBooking };
}

function parseOptionalStatusField(
  value: unknown,
  allowNull: boolean,
): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined || (allowNull && value === null)) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return { ok: false };
  return { ok: true, value: trimmed };
}

function parseAliasedOptionalStatusField(
  primary: unknown,
  secondary: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  const first = parseOptionalStatusField(primary, true);
  if (!first.ok) return { ok: false };
  const second = parseOptionalStatusField(secondary, true);
  if (!second.ok) return { ok: false };
  if (
    first.value !== undefined &&
    second.value !== undefined &&
    first.value !== second.value
  ) {
    return { ok: false };
  }
  return { ok: true, value: first.value ?? second.value };
}

function isConsistentDispatchAnnouncement(
  record: Record<string, unknown>,
  text: string,
): boolean {
  const parsedStatus = parseOptionalStatusField(record.status, false);
  const parsedProjection = parseOptionalStatusField(record.projection, true);
  const parsedDriverTaskStatus = parseAliasedOptionalStatusField(
    record.driver_task_status,
    record.driverTaskStatus,
  );
  const parsedAssignmentStatus = parseAliasedOptionalStatusField(
    record.assignment_status,
    record.assignmentStatus,
  );
  if (
    !parsedStatus.ok ||
    !parsedProjection.ok ||
    !parsedDriverTaskStatus.ok ||
    !parsedAssignmentStatus.ok
  ) {
    return false;
  }

  const rule =
    text === "司機已接單" || ACCEPTED_ANNOUNCEMENT_WITH_ETA.test(text)
      ? ACCEPTED_ANNOUNCEMENT_RULE
      : DISPATCH_ANNOUNCEMENT_RULES.get(text);
  if (!rule) return false;

  const status = parsedStatus.value;
  const projection = parsedProjection.value;
  const driverTaskStatus = parsedDriverTaskStatus.value;
  const assignmentStatus = parsedAssignmentStatus.value;

  if (projection !== undefined && projection !== rule.projection) return false;
  if (status !== undefined && !rule.allowedStatuses.has(status)) return false;
  if (driverTaskStatus !== undefined) {
    if (
      rule.allowedDriverTaskStatuses &&
      !rule.allowedDriverTaskStatuses.has(driverTaskStatus)
    ) {
      return false;
    }
    if (
      rule.disallowedDriverTaskStatuses &&
      rule.disallowedDriverTaskStatuses.has(driverTaskStatus)
    ) {
      return false;
    }
  }
  if (assignmentStatus !== undefined) {
    if (
      rule.allowedAssignmentStatuses &&
      !rule.allowedAssignmentStatuses.has(assignmentStatus)
    ) {
      return false;
    }
    if (
      rule.disallowedAssignmentStatuses &&
      rule.disallowedAssignmentStatuses.has(assignmentStatus)
    ) {
      return false;
    }
  }
  return true;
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
      proposal?.responseId !== responseId
    )
      return undefined;
    const statusRequest = parseStatusToolProposal(proposal.proposal);
    if (!statusRequest) return undefined;

    signal.throwIfAborted();
    const { session } = await client.getSession(sessionId, signal);
    if (
      !isCurrent(session, sessionId) ||
      typeof session.resourceScopeId !== "string" ||
      session.resourceScopeId.trim().length === 0 ||
      !Number.isSafeInteger(session.routeProfileVersion) ||
      !Number.isSafeInteger(session.leaseEpoch) ||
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
    const callId = `status_${randomUUID().slice(0, 10)}`;
    const toolResult = await client.executeToolCall(
      sessionId,
      capability.token,
      {
        toolCall: statusRequest.toolCall,
        trustedContext: buildTrustedExecutionContext({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: session.resourceScopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          sessionVersion: session.sessionVersion,
          inputEpoch: session.inputEpoch ?? 0,
          lastProcessedInputSequence: session.lastAppliedControlSequence ?? 0,
          providerCallId: callId,
        }),
      },
      signal,
    );
    signal.throwIfAborted();
    const resolved = extractAuthorizedBookingRecord(statusRequest, toolResult);
    if (!resolved) return undefined;
    if (typeof resolved.record.dispatch_announcement !== "string")
      return undefined;

    let text = resolved.record.dispatch_announcement;
    if (text === "已受理，正在找車") {
      if (!isConsistentDispatchAnnouncement(resolved.record, text))
        return undefined;
      signal.throwIfAborted();
      const receipt = await client.readPbxBookingReceipt(
        sessionId,
        capability.token,
        undefined,
        signal,
      );
      if (
        receipt?.status !== "succeeded" ||
        receipt.orderId !== resolved.bookingRef
      ) {
        text = "正在找車";
      }
    } else if (
      (!dispatchAnnouncements.has(text) &&
        !ACCEPTED_ANNOUNCEMENT_WITH_ETA.test(text)) ||
      !isConsistentDispatchAnnouncement(resolved.record, text)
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
      current.pendingInput !== false ||
      current.dialogState !== session.dialogState ||
      current.commitStatus !== session.commitStatus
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
  "getSession" | "issueCapability" | "executeToolCall"
>;
type NativeBookingTool = "prepare_booking" | "present_confirmation";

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
    (proposal.proposal.name as string) !== name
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
  const callId = `native_${randomUUID().slice(0, 10)}`;
  const raw = await client.executeToolCall(
    sessionId,
    capability.token,
    {
      toolCall: proposal.proposal,
      trustedContext: buildTrustedExecutionContext({
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        sessionVersion: session.sessionVersion,
        inputEpoch: session.inputEpoch ?? 0,
        lastProcessedInputSequence: session.lastAppliedControlSequence ?? 0,
        providerCallId: callId,
      }),
    },
    signal,
  );
  return {
    session,
    inputEpoch: session.inputEpoch,
    mediaEpoch: verifiedInput.mediaEpoch,
    raw,
  };
}

export function createNativeBookingEligibilityAuthority(
  client: NativeBookingToolClient,
  renderWav: NativeBookingWavRenderer,
): NativeVoiceOutputAuthority {
  return async (request, signal) => {
    const authorized = await requestNativeBookingTool(
      client,
      request,
      "prepare_booking",
      signal,
    );
    if (!authorized) return undefined;
    const raw = authorized.raw;
    const text =
      raw.outcome === "ok"
        ? "行程符合服務條件，請接著核對訂單資料。"
        : raw.error_code === "PICKUP_NOT_SERVICEABLE"
          ? "目前這趟行程超出服務範圍。"
          : "這趟行程需要客服協助確認。";
    signal.throwIfAborted();
    const wav = await renderWav({ sessionId: request.sessionId, text }, signal);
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
      "present_confirmation",
      signal,
    );
    if (!authorized) return undefined;
    const { session, raw } = authorized;
    const { sessionId } = request;
    if (raw.outcome !== "ok") return undefined;
    const script =
      typeof raw.data?.authoritative_readback === "string"
        ? raw.data.authoritative_readback
        : "";
    const playbackTaskId =
      typeof raw.data?.readback_playback_id === "string"
        ? raw.data.readback_playback_id
        : "";
    const confirmationId =
      typeof raw.data?.confirmation_id === "string"
        ? raw.data.confirmation_id
        : "";
    const expiresAt =
      typeof raw.data?.expires_at === "string" ? raw.data.expires_at : "";
    if (!script || !playbackTaskId || !confirmationId || !expiresAt) {
      return undefined;
    }
    const readbackScriptHash = createHash("sha256")
      .update(script)
      .digest("hex");
    const plan = {
      confirmationId,
      readbackPlaybackId: playbackTaskId,
      snapshotHash: readbackScriptHash,
      script,
      readbackScriptHash,
      templateVersion: "zh-TW-booking-v1" as const,
      expectedDigit: "1" as const,
      sessionVersion: session.sessionVersion + 1,
      mediaEpoch: authorized.mediaEpoch,
      controlSequence: (session.lastAppliedControlSequence ?? 0) + 1,
      expiresAt,
    };
    void MAX_SPOKEN_REPLY_CHARS;
    signal.throwIfAborted();
    const { session: prepared } = await client.getSession(sessionId, signal);
    if (
      !hasSameBinding(session, prepared) ||
      Date.parse(expiresAt) <= Date.now()
    )
      return undefined;
    signal.throwIfAborted();
    const wav = await renderWav({ sessionId, text: script }, signal);
    signal.throwIfAborted();
    const frames = toCarrierFrames(wav, MAX_NATIVE_READBACK_AUDIO_MS);
    if (!frames?.length) return undefined;
    return {
      plan,
      frames,
      binding: {
        sessionId,
        resourceScopeId: prepared.resourceScopeId,
        routeProfileVersion: prepared.routeProfileVersion,
        leaseEpoch: prepared.leaseEpoch,
        sessionVersion: prepared.sessionVersion,
        inputEpoch: authorized.inputEpoch,
        draftVersion: 1,
        mediaEpoch: authorized.mediaEpoch,
        controlSequence: prepared.lastAppliedControlSequence ?? 1,
      },
    };
  };
}
