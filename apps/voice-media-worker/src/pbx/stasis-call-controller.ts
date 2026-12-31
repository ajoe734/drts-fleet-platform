import type { RecordingScope } from "../recording/sealed-recorder";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import type {
  VoiceCapabilityTokenEnvelope,
  VoiceVerificationMethod,
} from "@drts/contracts";

import {
  PbxAgentLegs,
  type PbxAgentDialResult,
  type PbxDurableAgentDial,
  type PbxAnsweredAgentLeg,
  type PbxAgentRelayConnector,
  type PbxPreparedAgentBridge,
} from "../handoff/pbx-agent-leg";

import {
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "../recording/asterisk-wav";
import type {
  PbxPairedCapture,
  PbxTerminalPairedCapture,
} from "../recording/pbx-paired-pcm";
import type { AriClient, AriInstanceIdentity } from "./ari-client";
import { AriHttpError } from "./ari-http-client";
import type {
  AriChannel,
  AriChannelDestroyedEvent,
  AriChannelDtmfReceivedEvent,
  AriChannelHangupRequestEvent,
  AriChannelVarsetEvent,
  AriEvent,
  AriRecordingFailedEvent,
  AriRecordingFinishedEvent,
  AriStasisEndEvent,
  AriStasisStartEvent,
} from "./ari-events";
import {
  ALLOWED_CARRIER_CODECS,
  isMediaXoff,
  isMediaXon,
  dtmfEndChannelId,
  MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
  parseMediaStartFrame,
  parseMediaBufferingCompleted,
  validateMediaStartAgainstCarrierContract,
} from "./external-media-protocol";

export type AriStasisStartEnvelope = AriStasisStartEvent & {
  timestamp?: string;
};

export type AriChannelDestroyedEnvelope = AriChannelDestroyedEvent & {
  asterisk_id?: string;
  timestamp?: string;
};

export type ControllerAriEvent =
  | Exclude<AriEvent, AriStasisStartEvent | AriChannelDestroyedEvent>
  | AriStasisStartEnvelope
  | AriChannelDestroyedEnvelope;

/** The trusted admission facts this controller derives from Asterisk's own
 * verified channel identity (the matched PJSIP endpoint and the Stasis
 * `EXTEN` dialplan argument). Only those facts determine line scope. */
export interface PbxTrustedCallAdmission {
  providerAccountId: string;
  dnis: string;
  /** Stasis CALLERID(num) is an unverified contact hint (SD §4.1). */
  assertedCallerPhone?: string;
  /** The stable identity of this call attempt itself -- the inbound ARI
   * channel's own id. Distinct from `providerAccountId`/`dnis`, which
   * only identify the trunk/line reached, not which specific call this
   * is; the admission webhook uses it to durably dedupe a retried
   * admission request for the exact same call onto the same session
   * rather than minting an unrelated new one. */
  providerCallId: string;
}

export interface PbxRecordingNoticeAsset {
  audioSha256: string;
  format: string;
  expectedDigit: string;
  consentEvidenceRef: string;
  disclosureTextVersion: string;
  pairedDisclosure?: { audioSha256: string; format: "ulaw" };
}

export interface PbxCallAdmission {
  sessionId: string;
  carrierLegId?: string;
  callAuthorityToken: string;
  /** The real `voice-tool-gateway` line capability apps/api's
   * `VoicePbxAdmissionService.admitCall` mints for this call's canonical
   * session via the existing `VoiceCapabilityService.issue` -- distinct
   * from `callAuthorityToken` (this controller's own narrower
   * admit/finalize media-worker-session boundary). The real
   * `PbxAdmissionPort` (`pbx-admission-client.ts`) always populates this;
   * optional only so synthetic test doubles exercising this controller's
   * own ARI/bridge lifecycle (unrelated to capability issuance) are not
   * forced to fabricate one. */
  lineCapability?: VoiceCapabilityTokenEnvelope;
  /** Whether the published policy permits asking this caller for consent. */
  recordingEligible?: boolean;
  recordingNotice?: PbxRecordingNoticeAsset;
  /** apps/api's `VoicePbxAdmissionService.admitCall` own live, re-derived
   * identity-verification availability for this call right now (e.g.
   * whether the passenger-app SMS adapter is actually configured) --
   * threaded through unmodified so the native-voice duplex session this
   * call's route eventually creates (`native-voice-route.ts`) never
   * offers the model a verification method that cannot actually be
   * delivered on this call (VOICE-AUTH-CHANNEL-PARITY-20261220). */
  availableVerificationMethods?: readonly VoiceVerificationMethod[];
}

/** Port to the real admission webhook
 * (`POST /callcenter/voice/pbx/admissions`, apps/api's
 * `VoicePbxAdmissionService.admitCall`). Must reject (throw) for an
 * unknown/cross-tenant/ambiguous trunk+DID pair -- this controller never
 * admits a call on its own authority. */
export interface PbxAdmissionPort {
  admitCall(admission: PbxTrustedCallAdmission): Promise<PbxCallAdmission>;
}

export type ExternalMediaTextFrameResult =
  | { kind: "xoff" }
  | { kind: "xon" }
  | { kind: "dtmf_end" }
  | { kind: "media_start"; sessionId: string; optimalFrameSize: number }
  | { kind: "media_buffering_completed"; sessionId: string; markerId: string }
  | { kind: "rejected"; reason: string };

type CallPhase =
  | "admitting"
  | "bridging"
  | "awaiting_media"
  | "attaching"
  | "media_attached"
  | "ended";

// Asterisk's requested "wav" format writes a fixed 44-byte header followed
// by 8 kHz, mono, signed 16-bit PCM. Measure the stored samples so a
// rounded, whole-second ARI event `duration` field (`event.recording.
// duration` -- self-reported, never independently checked against the
// actual stored audio) can never overstate -- or understate -- the sealed
// audio coverage `../recording/pbx-recording-source.ts`'s own closure
// tolerance math relies on.
function getAsteriskWavDurationMs(bytes: Uint8Array): number | null {
  const pcm = getAsteriskWavPcm(bytes, "closed");
  return pcm
    ? Math.floor(
        (pcm.byteLength * 1_000) /
          (ASTERISK_WAV_SAMPLE_RATE * ASTERISK_WAV_SAMPLE_BYTES),
      )
    : null;
}

type AriRecordingTerminalEvent =
  | AriRecordingFinishedEvent
  | AriRecordingFailedEvent;

interface DirectionalRecordingOwner {
  sessionId: string;
  asteriskId: string | undefined;
  direction: "in" | "out";
  snoopChannelId: string;
  recordingStartedAt: string;
  /** Of both recordings of this call. */
  lengths: RecordedLengths;
  acknowledged: boolean;
  /** Set if PBX had nobody under the id of this tap any more when it was asked
   * whom it recorded. Until the recording is read, a later holder can still be
   * named, or the event that names it be lost. */
  endedTap?: HeldChannel;
  pendingTerminal?: AriRecordingTerminalEvent;
  drainUntil?: number;
}

type CarrierChannelIdentity = Pick<AriChannel, "name" | "creationtime">;

export interface PbxCarrierRecoveryBinding {
  carrierChannelId: string;
  carrierLegId: string;
  channelCreatedAt: string;
  instance: AriInstanceIdentity;
}

export interface PbxCarrierEnded {
  sessionId: string;
  carrierLegId: string;
  carrierChannelId: string;
  occurredAt: string;
}

export interface PbxCarrierDtmfEvent {
  sessionId: string;
  carrierChannelId: string;
  carrierLegId?: string;
  asteriskId?: string;
  sourceEventId: string;
  digit: string;
  /** The ARI event timestamp is emitted after the tone ends. */
  occurredAt: string;
  durationMs: number;
}

export interface PbxRecordingNoticeTime {
  carrierChannelId: string;
  carrierLegId: string;
  occurredAt: string;
  asteriskId?: string;
}

interface PendingNoticeClock {
  nonce: string;
  resolve(time: PbxRecordingNoticeTime): void;
  reject(error: Error): void;
}

const RECORDING_NOTICE_CLOCK_VARIABLE = "DRTS_RECORDING_NOTICE_CLOCK";

/** How many ms PBX recorded of a call in each direction. `null`: it still records
 * that, or this was not read yet. Not set: there is no such recording. */
type RecordedLengths = { in?: number | null; out?: number | null };

interface PendingRecordingEnd {
  sessionId: string;
  caller: HeldChannel;
  expiresAt: number;
  pairedCaptureId?: string;
  /** Unless it is a paired one. */
  directional?: { startedAt: string; lengths: RecordedLengths };
  /** The first `StasisEnd` that PBX sent under his id and name after he entered
   * Stasis, as far as it told. His own comes before that of every later caller,
   * but PBX may tell it after that one. */
  firstEnd?: number;
  /** The one with which his recording was ended. */
  usedEnd?: number;
  /** PBX refuted that end, which can be another one's: his own is still to come. */
  isRefuted?: boolean;
  /** Runs while nothing tells whether `firstEnd` is his. When the wait for a
   * better one is over, it is used all the same. */
  lastCall?: ReturnType<typeof setTimeout>;
}

interface PendingExternalMediaStart {
  channel: CarrierChannelIdentity;
  timestamp?: string;
  asteriskId?: string;
}

interface EarlyExternalMediaTerminal {
  type: "StasisEnd" | "ChannelDestroyed" | "ChannelHangupRequest";
  channel: CarrierChannelIdentity;
  timestamp?: string;
  asteriskId?: string;
}

interface EndedCarrierChannel {
  channelId: string;
  carrierChannel: CarrierChannelIdentity;
  asteriskId?: string;
  expiresAt: number;
}

interface DestroyedCarrierChannelRecord {
  caller: HeldChannel;
  carrierDestroyedAt?: number;
  expiresAt: number;
}

/** One ExternalMedia channel. ARI hangs up by id alone, so the name and
 * creation time tell this channel from a later one that got the same id. */
interface ExternalMediaRef {
  channelId: string;
  channel?: CarrierChannelIdentity | undefined;
  asteriskId?: string | undefined;
  /** PBX cannot have ended this channel earlier than this. Only needed while
   * its creation time is unknown. */
  aliveAt?: string | undefined;
  /** When PBX sent the `StasisStart` that told of this channel, so it created it
   * no later. */
  startedAt?: string | undefined;
  /** When PBX sent the event that ended this channel. */
  endedAt?: string | undefined;
}

type EndType = "StasisEnd" | "ChannelHangupRequest" | "ChannelDestroyed";

/** An event told that a channel left Stasis, is being ended or is destroyed. */
interface ToldEnd {
  /** As the event gave it. */
  creationtime: string | undefined;
  timestamp: string | undefined;
  /** PBX's answer that it still has the channel does not refute this: it was told
   * before the `StasisStart` that PBX had sent earlier, or it is that a caller
   * left Stasis before media was asked for. */
  isFinal: boolean;
  /** It was told before the `StasisStart`. */
  isToldFirst: boolean;
  type?: EndType;
  /** Who else was known then that can have ended. */
  others?: Stay[];
}

/** A channel that entered Stasis at `startedAt`. */
type Stay = ExternalMediaRef & { channel: CarrierChannelIdentity };

/** An end that PBX told, and of which channel. */
type EndOf = Pick<ChannelNews, "channel" | "timestamp"> & { type: EndType };

/** When PBX sent that a channel of this id entered Stasis, left it or was
 * destroyed; or when any event named one last. That one had the id then, also if
 * PBX does not tell when it created it. */
interface StasisNote extends Stay {
  type: "StasisStart" | "ChannelNamed" | EndType;
  at: number;
}

/** A caller, a media leg, a refused channel or a recording tap this controller
 * may act on. PBX acts on whichever channel has the id now. What shows that this
 * one lost it is kept here, because the next look at PBX may fail. */
interface HeldChannel extends ExternalMediaRef {
  channel: CarrierChannelIdentity;
  /** Its creation time if PBX told that only when it was asked; `null`: not then
   * either. Events can leave it out like the one that told of this channel, so
   * `channel` stays what that one said. */
  answeredTime?: string | null;
  /** Ends that PBX told under its id and name. */
  toldEnds?: ToldEnd[];
  /** When PBX created the next channel of this id or, if it did not tell that,
   * sent the first event about it. What it sent later is not about this one,
   * because two channels never have one id at a time. This and the next two are
   * only noted if the events of this one do not tell its creation time. */
  leftBy?: number;
  /** When PBX sent each later `StasisStart` of this name without a creation time.
   * That was the next one's, or his own once more. */
  laterStarts?: number[];
  /** When PBX sent the last one that was his own: it named him afterwards. */
  confirmedAt?: number;
  /** It left Stasis or PBX is ending it. */
  ended?: true;
  /** PBX told that end, or did not answer a request to hang it up, since it
   * last confirmed that this channel has the id. */
  endUnanswered?: true;
  /** Another channel may have the id: PBX named one that is not known to be
   * older, destroyed one of this name, or did not confirm which tap it
   * recorded. Only a newer answer that this channel still has it refutes that. */
  claimed?: true;
  /** Since PBX last confirmed this one, an event named it, or the next one of its
   * name: that did not tell when PBX created whom it named. */
  renamed?: true;
  /** How often PBX was asked who has the id of this one and could not tell. */
  unansweredLooks?: number;
  /** PBX sent its `StasisStart` before it created a caller whose own came
   * first. So this channel can have ended long ago. */
  late?: true;
  /** PBX told that it created another channel of this id after this one entered
   * Stasis, and had not confirmed this one by then or told when it created this
   * one. So an answer without a creation time is not about this one, whatever
   * name it gives. */
  hasNext?: true;
  /** PBX told its creation time when it was asked who has the id. */
  isTimeAnswered?: true;
  /** The ARI socket was down since PBX confirmed it, so an event about it can
   * be lost. */
  eventsMissed?: true;
  /** PBX destroyed it or no longer has it under this id. Final: an answer that
   * still names it is older. */
  gone?: true;
  /** Called when any of these is learned. */
  onNews?: () => void;
}

/** `overtaken`: every answer was older than the news about the id. */
type ReadbackAnswer = "present" | "gone" | "overtaken" | "unreadable";

/** News about an id overtook every answer PBX gave about it. */
class OvertakenReadbackError extends Error {
  constructor() {
    super("PBX's last answer is older than the news about this channel id");
  }
}

/** `ended`: left Stasis, still to be hung up. `releasing`: one cleanup owns
 * the hangup. `gone`: PBX confirmed it no longer exists. `failed`: every
 * bounded attempt failed. */
interface ExternalMediaRelease extends ExternalMediaRef {
  state: "ended" | "releasing" | "gone" | "failed";
  expiresAt: number;
}

/** What PBX answered about a channel when it was asked who has an id, or told of
 * its end. Kept as long as an older answer, or an event or a request that names
 * this channel, can still come: the call or cleanup it belongs to may not have
 * started yet, or be over already. */
interface AnsweredChannel extends ExternalMediaRef {
  channel: CarrierChannelIdentity;
  /** PBX told, last at `endedAt`, that it is leaving or destroyed, or did not
   * answer a request to hang it up. It has not confirmed since that this channel
   * has the id. */
  end?: "leaving" | "destroyed" | undefined;
  /** PBX destroyed it, or named another one or none although this one was known
   * before PBX was asked. Otherwise PBX named it as the holder, or did not say
   * whether it hung it up. */
  lost: boolean;
  /** When PBX sent the last `StasisStart` of those who are known to be lost.
   * Without a creation time, `lost` holds for whoever had this id and name up to
   * then. PBX has to be asked about a later one. */
  lostBy?: string | undefined;
  /** PBX, when asked about it, named it as the holder. */
  confirmed: boolean;
  /** PBX named it as the holder when it was asked about another one, and has not
   * told since that it is gone: whoever had the id at this time, had it before. */
  namedAfter?: number;
  /** When PBX last told that it left Stasis, or is destroyed. Both stay when PBX
   * confirms the channel: that says nothing about Stasis. */
  leftAt?: string | undefined;
  destroyedAt?: string | undefined;
  /** When PBX sent the last `StasisStart` of it that began nothing, because it
   * had left by then. Neither that one nor an earlier one begins anything. */
  refusedAt?: string | undefined;
  /** When PBX last told that it was asked to hang it up, unless it confirmed the
   * channel since. */
  hangupAskedAt?: string | undefined;
  /** When PBX sent the last `StasisStart` of it whose call is over. Neither that
   * one nor an earlier one begins another call. */
  servedAt?: string | undefined;
  expiresAt: number;
}

/** ExternalMedia requests of one session that have not named their channel,
 * and the channels that claimed the session meanwhile. PBX creates at most one
 * channel for each request. */
interface OpenExternalMedia {
  requests: {
    call: CallState;
    /** The answer was lost. Before that, PBX may still answer. */
    lost: boolean;
    /** What PBX named before its answer told the id of the new channel. */
    named: Map<string, ChannelNews>;
  }[];
  channels: (PendingExternalMediaStart & ExternalMediaRef)[];
  expiresAt: number;
}

/** A channel that had its id when PBX sent this. */
interface ChannelNews {
  channelId: string;
  channel: CarrierChannelIdentity;
  timestamp?: string | undefined;
  asteriskId?: string | undefined;
}

type AriChannelEvent = Exclude<
  ControllerAriEvent,
  AriRecordingFinishedEvent | AriRecordingFailedEvent
>;

interface PendingCarrierRejection {
  refused: HeldChannel;
  superseded: boolean;
}

const RECORDING_END_GRACE_MS = 30_000;
const RECORDING_DRAIN_MS = 60_000;
const ENDED_CARRIER_CHANNEL_TTL_MS = RECORDING_DRAIN_MS;
const MAX_PENDING_RECORDING_ENDS = 1_024;
const MAX_ENDED_CARRIER_CHANNELS = 1_024;
const MAX_STASIS_NOTES = 64;
const MAX_EXTERNAL_MEDIA_HANGUP_ATTEMPTS = 3;
const CHANNEL_VERIFY_TIMEOUT_MS = 2_000;
const MAX_CHANNEL_READBACKS = 3;
/** While PBX cannot tell, it is asked this often about one caller: as often as
 * before he is admitted, before he is answered and before he is hung up. */
const MAX_CALLER_LOOKS = 3;
const LOST_MEDIA_START_LIMIT_MS = CHANNEL_VERIFY_TIMEOUT_MS;
const MAX_PENDING_EARLY_MEDIA_TERMINAL_CHANNELS = 64;
const MAX_PENDING_EARLY_MEDIA_TERMINAL_EVENTS = 16;
const PAIRED_MEDIA_START_PERIOD_MS = 20;
const PAIRED_MEDIA_START_LEAD_MS = 4;
const ARI_TIME =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function isSameCarrierChannel(
  expected: CarrierChannelIdentity,
  channel: CarrierChannelIdentity,
): boolean {
  return (
    expected.name === channel.name &&
    expected.creationtime === channel.creationtime
  );
}

/** ARI may leave out the creation time. The channel name still tells two
 * channels apart: PBX gives every caller a number of its own, and every
 * ExternalMedia channel its connection id. */
function isSameChannel(
  a: CarrierChannelIdentity | undefined,
  b: CarrierChannelIdentity,
): boolean {
  return (
    a !== undefined &&
    a.name === b.name &&
    (a.creationtime === undefined ||
      b.creationtime === undefined ||
      a.creationtime === b.creationtime)
  );
}

/** Whether both can be one channel under one id. A channel without a creation
 * time existed when PBX sent its `StasisStart`: one created later is another. */
function canBeSame(a: ExternalMediaRef, b: ExternalMediaRef): boolean {
  const followed = (one: ExternalMediaRef, other: ExternalMediaRef) =>
    one.channel?.creationtime === undefined &&
    isEarlier(one.startedAt, other.channel?.creationtime);
  return (
    b.channel !== undefined &&
    isSameChannel(a.channel, b.channel) &&
    !followed(a, b) &&
    !followed(b, a)
  );
}

/** Whether both are different channels of one id, and PBX created `other` later
 * than `held`, or `held` had entered Stasis before. `orAtOnce`: or in the same
 * millisecond, which does not tell who came first. If PBX did not tell when it
 * created `other`, that goes by the event that named it. */
function isNextOf(
  held: ExternalMediaRef,
  other: ExternalMediaRef,
  orAtOnce = false,
): boolean {
  const createdAt = other.channel?.creationtime;
  return (
    isSameNode(held, other) &&
    !canBeSame(held, other) &&
    !isEarlier(createdAt, held.channel?.creationtime) &&
    (isEarlier(held.channel?.creationtime, createdAt) ||
      isEarlier(held.startedAt, createdAt) ||
      isEarlier(held.startedAt, other.startedAt) ||
      (orAtOnce &&
        parseAriTime(held.startedAt) ===
          parseAriTime(createdAt ?? other.startedAt)))
  );
}

/** Whether PBX sent `event` again, or an earlier one, for `started`. Without a
 * creation time a later one can be about the next channel of that name. */
function isReplayOf(
  started: ExternalMediaRef,
  event: AriStasisStartEnvelope,
): boolean {
  return (
    started.channel !== undefined &&
    isSameCarrierChannel(started.channel, event.channel) &&
    (event.channel.creationtime !== undefined ||
      !isEarlier(started.startedAt, event.timestamp))
  );
}

/** Whether PBX sent this before it created `held`, or before `held` entered
 * Stasis: an end told then was that of an earlier channel, or of an earlier stay
 * of this one. */
function precedesStay(
  held: ExternalMediaRef & Pick<HeldChannel, "answeredTime">,
  timestamp: string | undefined,
): boolean {
  const { channel, startedAt } = asAnswered(held);
  return (
    isEarlier(timestamp, channel?.creationtime) ||
    isEarlier(timestamp, startedAt)
  );
}

/** Whether a later one had the id of `held` when PBX sent this. */
function followsStay(held: HeldChannel, sentAt: number): boolean {
  return sentAt > (held.leftBy ?? Infinity);
}

/** Whether a later one can have had the id of `held` when PBX sent this, as only
 * a `StasisStart` shows of which nobody knows whose it was. */
function mayFollowStay(held: HeldChannel, sentAt: number): boolean {
  const first = Math.min(...(held.laterStarts ?? []));
  return first <= sentAt && first < (held.leftBy ?? Infinity);
}

/** Whether PBX sent this when `held` had left, unless it was his own end. */
function hasNextAt(held: HeldChannel, timestamp: string | undefined): boolean {
  const sentAt = parseAriTime(timestamp);
  return followsStay(held, sentAt) || mayFollowStay(held, sentAt);
}

/** Channel ids are unique within one Asterisk node only. */
function isSameNode(
  a: { asteriskId?: string | undefined },
  b: { asteriskId?: string | undefined },
): boolean {
  return (
    a.asteriskId === undefined ||
    b.asteriskId === undefined ||
    a.asteriskId === b.asteriskId
  );
}

function parseAriTime(timestamp: string | undefined): number {
  return typeof timestamp === "string" && ARI_TIME.test(timestamp)
    ? Date.parse(timestamp)
    : Number.NaN;
}

/** The PBX that sent this event. */
function eventNode(event: object): { asteriskId?: string } {
  const { asterisk_id: node } = event as { asterisk_id?: unknown };
  return typeof node === "string" ? { asteriskId: node.toLowerCase() } : {};
}

/** False when either time is unknown. */
function isEarlier(a: string | undefined, b: string | undefined): boolean {
  return parseAriTime(a) < parseAriTime(b);
}

function precedesCarrierCreation(channel: CarrierChannelIdentity, timestamp: string | undefined): boolean {
  const createdAt = parseAriTime(channel.creationtime);
  const occurredAt = parseAriTime(timestamp);
  return Number.isFinite(createdAt) && Number.isFinite(occurredAt) && occurredAt < createdAt;
}

/** The later of two times, or the one that is known. */
function latest(a: string | undefined, b: string | undefined): string | undefined {
  return Number.isNaN(parseAriTime(b)) || isEarlier(b, a) ? a : b;
}

/** `held` with all that is known of when PBX created it. A copy: that must not
 * hide an event without a creation time. */
function asAnswered<T extends ExternalMediaRef & Pick<HeldChannel, "answeredTime">>(
  held: T,
): T {
  const creationtime = held.channel?.creationtime ?? held.answeredTime;
  return {
    ...held,
    ...(held.channel && {
      channel: { ...held.channel, ...(creationtime && { creationtime }) },
    }),
  };
}

/** The earliest time at which this channel can have ended. */
function earliestEnd(media: ExternalMediaRef): string | undefined {
  return media.channel?.creationtime ?? media.aliveAt;
}

function isEnd({ type }: StasisNote): boolean {
  return type !== "StasisStart" && type !== "ChannelNamed";
}

/** A copy without anything else that is known of it. */
function stayOf({ channelId, channel, asteriskId, startedAt }: Stay): Stay {
  return { channelId, channel: { ...channel }, asteriskId, startedAt };
}

/** How well an end that PBX told fits a channel that was in Stasis then. 0: it
 * is that of another one. 1: only one of them tells a creation time. 2: neither
 * does, like all events of such a channel. 3: both tell the same one. */
function fitOfEnd(
  held: Stay,
  { channel }: Pick<EndOf, "channel">,
): number {
  if (held.channel.name !== channel.name) return 0;
  const told = channel.creationtime;
  const own = held.channel.creationtime;
  if (told === own) return told === undefined ? 2 : 3;
  return told && (own || isEarlier(held.startedAt, told)) ? 0 : 1;
}

/** Whether another channel can have been given the id of `held`. Two channels
 * never have one id at a time, so it did unless it is known to be older. An
 * unknown or equal creation time is no proof of that. */
function canFollow(other: ExternalMediaRef, held: ExternalMediaRef): boolean {
  const heldSince = earliestEnd(held);
  return (
    other.channelId === held.channelId &&
    other.channel !== undefined &&
    isSameNode(other, held) &&
    !canBeSame(held, other) &&
    !isEarlier(other.channel.creationtime, heldSince) &&
    !isEarlier(other.endedAt, heldSince)
  );
}

interface CallState {
  channelId: string;
  readonly arrivalSeq: number;
  /** The caller's channel, and whether it still has its id. */
  readonly caller: HeldChannel;
  carrierChannel: CarrierChannelIdentity;
  asteriskId?: string;
  dnis: string;
  phase: CallPhase;
  sessionId?: string;
  carrierLegId?: string;
  lineCapability?: VoiceCapabilityTokenEnvelope;
  /** Eligibility for disclosure under the pinned route policy. */
  recordingEligible?: boolean;
  recordingNotice?: PbxRecordingNoticeAsset;
  /** Mirrors `PbxCallAdmission.availableVerificationMethods` for the
   * lifetime of this call, for `getAvailableVerificationMethods`. */
  availableVerificationMethods?: readonly VoiceVerificationMethod[];
  bridgeId?: string;
  /** Requested, but PBX has not answered yet. */
  pendingBridgeId?: string;
  pairedRecordingBridge?: true;
  externalMediaChannelId?: string;
  externalMediaIdentity?: CarrierChannelIdentity;
  /** The leg PBX created for this call, from its answer on. */
  externalMediaLeg?: HeldChannel;
  externalMediaConnectionId?: string;
  /** The ARI socket was down since PBX was asked for the media leg, so the
   * `StasisStart` of that leg can be lost. */
  mediaStartMayBeLost?: true;
  /** Ends the wait for it. `isOpen`: set while the ARI socket was open. */
  mediaStartLimit?: { timer: ReturnType<typeof setTimeout>; isOpen: boolean };
  /** The wait counted from the open ARI socket is over. */
  mediaStartOverdue?: true;
  bridgeLegDestroyed?: true;
  carrierDestroyed?: true;
  carrierDestroyedAt?: number;
  mediaSetupFailed?: true;
  setupInFlight?: boolean;
  sessionSuperseded?: true;
  channelReused?: true;
  cancelPairedMediaStart?: () => void;
  mediaStartConsumed?: boolean;
  recordingAttachment?: PbxRecordingAttachment;
  pairedCaptureId?: string;
  disclosedCaptureId?: string;
  recordingActivationPending?: boolean;
  pendingNoticeClock?: PendingNoticeClock;
  /** ExternalMedia `StasisStart` candidates that arrived claiming this
   * call's sessionId correlator before `createExternalMediaChannel`'s own
   * response resolved -- parked, unconfirmed, with their available identity
   * metadata until that response's own returned channel confirms or refutes
   * them. Keyed by channel id in a bounded Map so an unrelated/contradictory
   * early event never displaces a legitimate one. */
  pendingExternalMediaStarts?:
    | Map<string, PendingExternalMediaStart[]>
    | undefined;
  pendingExternalMediaTerminals?:
    | Map<string, EarlyExternalMediaTerminal[]>
    | undefined;
  /** UV-REC-002: the two ARI-authenticated directional snoop/record taps
   * armed on this call's own admitted carrier-trunk channel once media is
   * attached -- `in` is that channel's read hook (the caller's own voice),
   * `out` its write hook (this worker's own outbound audio). Absent
   * entirely whenever the configured `AriClient` does not implement the
   * optional recording methods, or whenever arming either direction
   * failed (`call.recording_setup_failed`) -- never a partial fabricated
   * entry for a direction that was never actually armed. */
  directionalRecording?: {
    startedAt: string;
    lengths: RecordedLengths;
    in?: { name: string; snoopChannelId: string; tap: HeldChannel };
    out?: { name: string; snoopChannelId: string; tap: HeldChannel };
  };
  /** Taps without a recording that PBX could not confirm, so that they were
   * not hung up. It ends them with the caller at the latest. */
  unconfirmedTaps?: HeldChannel[];
  /** PBX was asked to arm the paired recording, but did not confirm that this
   * caller still had the id. Another caller can be recorded under it. */
  pairedCaptureUnconfirmed?: true;
}

export interface PbxRecordingAttachment {
  scope?: Readonly<RecordingScope>;
  close(): void;
}

export type PbxRecordingAttacher = (
  sessionId: string,
  carrierLegId: string,
  callAuthorityToken: string,
  isCurrent: () => boolean,
) => Promise<PbxRecordingAttachment | undefined>;

export interface StasisCallControllerOptions {
  stasisAppName: string;
  /** The exact PJSIP endpoint name this pilot's dialplan routes inbound
   * carrier calls through (infra/gcp/voice-pbx `carrier-trunk`). Asterisk
   * itself names the channel `PJSIP/<endpoint>-<sequence>` only once its
   * own identify/match machinery has resolved the SIP peer -- there is no
   * caller-presented header to spoof here. */
  carrierEndpointName: string;
  /** The codec `createExternalMediaChannel` negotiates for every call
   * (this pilot's single carrier-trunk endpoint allows exactly one codec
   * set at a time, per infra/gcp/voice-pbx/lib/validate.ts). */
  negotiatedFormat: string;
  pairedRecording?: boolean;
  attachRecording?: PbxRecordingAttacher | undefined;
  handoffAgentEndpointName?: string | undefined;
}

/**
 * Owns the Stasis call/bridge lifecycle and per-call ExternalMedia
 * correlation for this pilot's single carrier-trunk PJSIP endpoint
 * (UV-PBX-002). Consumes a stream of ARI events (`handleEvent`) and, on a
 * separate channel, the chan_websocket text-frame stream from each
 * ExternalMedia leg's own WebSocket connection (`handleExternalMediaTextFrame`)
 * -- the two are deliberately independent inputs, mirroring how Asterisk
 * itself delivers them over two unrelated transports (the ARI event
 * stream vs. each leg's own chan_websocket connection).
 *
 * Every admission decision is delegated to `PbxAdmissionPort`
 * (`VoiceLineScopeService`'s fail-closed trunk/DID resolution, reused
 * unmodified via apps/api's webhook); this controller supplies only the
 * facts Asterisk's own channel/dialplan state already verified
 * (`carrierEndpointName`, the Stasis `EXTEN` argument) -- never a
 * caller-presented header, model field, or raw SQL write.
 */
export class StasisCallController extends EventEmitter {
  private readonly calls = new Map<string, CallState>();
  private readonly tearingDownByChannel = new Map<string, Set<CallState>>();
  private readonly tearingDownBySession = new Map<string, Set<CallState>>();
  private readonly agentLegs: PbxAgentLegs;
  private draining = false;
  private stopped = false;
  private eventsCutOff = false;
  private eventGaps = 0;
  private callArrivalSeq = 0;
  private pendingDrainOperations = 0;
  /** By the identity of the caller: the next one can have the same id. */
  private readonly pendingRecordingEnds = new Map<
    string,
    PendingRecordingEnd
  >();
  private readonly endedCarrierChannels = new Map<
    string,
    EndedCarrierChannel
  >();
  private readonly destroyedCarrierChannels = new Map<
    string,
    DestroyedCarrierChannelRecord
  >();
  /** Calls that ended because PBX no longer had the caller. The event that
   * tells when the caller left can still come. */
  private readonly lostCalls = new Map<
    string,
    { call: CallState; expiresAt: number }
  >();
  private readonly externalMediaReleases = new Set<ExternalMediaRelease>();
  private readonly answeredChannels = new Map<string, AnsweredChannel>();
  /** By channel id. */
  private readonly stasisNotes = new Map<
    string,
    { notes: StasisNote[]; expiresAt: number }
  >();
  private readonly openReadbacks = new Set<{
    refs: ExternalMediaRef[];
    overtaken: boolean;
    /** An event named the one who is asked about, or the next one of his name. */
    outdated: boolean;
  }>();
  /** Channels that no call lists as its caller, while something may still be
   * asked for them by id. */
  private readonly heldChannels = new Set<HeldChannel>();
  /** Channels that were held, although PBX did not tell that they are gone.
   * Their `StasisStart` can come again, and the news since then has to hold for
   * it. */
  private readonly leftChannels = new Set<{
    held: HeldChannel;
    expiresAt: number;
  }>();
  /** Requests to hang up a channel that PBX has not answered. */
  private readonly hangups = new Set<{
    ref: ExternalMediaRef;
    done: Promise<void>;
  }>();
  private readonly openExternalMedia = new Map<string, OpenExternalMedia>();
  private readonly bridgeDestructions = new Map<string, Promise<void>>();
  private readonly pendingCarrierRejections = new Map<
    string,
    Set<PendingCarrierRejection>
  >();
  private readonly externalMediaChannelToCall = new Map<string, string>();
  private readonly connectionIdToCall = new Map<string, string>();
  /** Keyed by the Stasis `data` correlator (the admitted call's own
   * sessionId, known the instant admission succeeds) -- the PRIMARY
   * ExternalMedia pairing key, registered BEFORE `createExternalMediaChannel`
   * is even called. Asterisk's ARI subscribes the new channel to Stasis and
   * starts it asynchronously before returning the HTTP response
   * (res/ari/resource_channels.c, pinned 22.6.0), so that leg's own
   * `StasisStart` can race ahead of -- and arrive strictly before -- this
   * controller's own `await` on the create call ever resolves. Correlating
   * by channel id (only knowable from that response) would reject every
   * such legitimately-early event as "unpaired"; the sessionId correlator
   * has no such ordering dependency. */
  private readonly sessionIdToCall = new Map<string, string>();
  /** Reserve the exact recording before the ARI request. Terminal events
   * can arrive before the response or after the caller has left Stasis. */
  private readonly recordingNameToCall = new Map<
    string,
    DirectionalRecordingOwner
  >();

  constructor(
    private readonly ariClient: AriClient,
    private readonly admissionPort: PbxAdmissionPort,
    private readonly options: StasisCallControllerOptions,
  ) {
    super();
    this.agentLegs = new PbxAgentLegs(ariClient, options.stasisAppName);
    if (!ALLOWED_CARRIER_CODECS.has(options.negotiatedFormat)) {
      throw new Error(
        `negotiatedFormat "${options.negotiatedFormat}" is not an allowed carrier codec (allowed: ${[...ALLOWED_CARRIER_CODECS].join(", ")})`,
      );
    }
  }

  get activeCarrierCalls(): number {
    return this.calls.size;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  beginDrain(): void {
    this.draining = true;
  }

  private isCallMediaEstablished(call: CallState): boolean {
    return call.phase === "media_attached" && call.mediaStartConsumed === true;
  }

  private isExternalMediaAwaitingEstablishment(call: CallState): boolean {
    return (
      call.phase === "awaiting_media" ||
      call.phase === "attaching" ||
      (call.phase === "media_attached" && !call.mediaStartConsumed)
    );
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.draining = true;
    this.agentLegs.cancelAll();
    for (const recording of this.pendingRecordingEnds.values())
      this.cancelLastCall(recording);
    for (const call of [...this.calls.values()]) {
      call.cancelPairedMediaStart?.();
      call.pendingNoticeClock?.reject(new Error("pbx_notice_clock_stopped"));
      call.pendingExternalMediaTerminals = undefined;
      if (!this.isCallMediaEstablished(call)) {
        void this.trackDrainOperation(() => this.teardownCall(call));
      }
    }
  }

  get hasUnattachedSetupCalls(): boolean {
    for (const call of this.calls.values()) {
      if (!this.isCallMediaEstablished(call)) return true;
    }
    return false;
  }

  abortUnattachedCallsForDrain(): Promise<void> {
    const teardowns: Promise<void>[] = [];
    for (const call of [...this.calls.values()]) {
      if (this.isCallMediaEstablished(call)) continue;
      call.cancelPairedMediaStart?.();
      call.pendingNoticeClock?.reject(new Error("pbx_notice_clock_stopped"));
      call.pendingExternalMediaTerminals = undefined;
      teardowns.push(this.trackDrainOperation(() => this.teardownCall(call)));
    }
    return Promise.all(teardowns).then(() => undefined);
  }

  get hasPendingDrainWork(): boolean {
    if (this.calls.size > 0 || this.pendingDrainOperations > 0) return true;
    const now = Date.now();
    for (const recording of this.pendingRecordingEnds.values()) {
      const { expiresAt, usedEnd, isRefuted, lastCall } = recording;
      if (lastCall || (expiresAt > now && (usedEnd === undefined || isRefuted)))
        return true;
    }
    for (const recording of this.recordingNameToCall.values()) {
      if (recording.drainUntil !== undefined && recording.drainUntil > now)
        return true;
    }
    return false;
  }

  private async trackDrainOperation<T>(run: () => Promise<T>): Promise<T> {
    this.pendingDrainOperations++;
    try {
      return await run();
    } finally {
      this.pendingDrainOperations--;
    }
  }

  async dialHumanHandoff(
    sessionId: string,
    signal: AbortSignal,
    timeoutSeconds?: number,
    reservedTarget?: { carrierChannelId: string; endpointName: string },
    durability?: PbxDurableAgentDial,
  ): Promise<PbxAgentDialResult> {
    const endpoint = reservedTarget?.endpointName ?? this.options.handoffAgentEndpointName;
    if (!endpoint || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(endpoint) ||
        endpoint.toLowerCase() === this.options.carrierEndpointName.toLowerCase()) return { status: "unavailable" };
    const carrier = this.sessionIdToCall.get(sessionId);
    const call = carrier ? this.calls.get(carrier) : undefined;
    if (!carrier || !call || call.phase !== "media_attached" ||
        (reservedTarget && reservedTarget.carrierChannelId !== carrier)) return { status: "caller_ended" };
    return this.agentLegs.dial(
      sessionId,
      carrier,
      endpoint,
      () => this.calls.get(carrier) === call && call.phase === "media_attached" && !call.caller.gone,
      signal,
      timeoutSeconds,
      durability,
    );
  }

  getHandoffCarrierChannel(sessionId: string): string | undefined {
    const carrier = this.sessionIdToCall.get(sessionId);
    if (carrier && this.calls.get(carrier)?.phase === "media_attached") return carrier;
    return undefined;
  }

  /** The live, re-derived identity-verification availability apps/api's
   * admission resolved for this call (VOICE-AUTH-CHANNEL-PARITY-20261220)
   * -- `undefined` until/unless admission actually set it, never a stale
   * value from a different call that reused this session id, since each
   * admission overwrites it unconditionally. Gated the same as
   * `getHandoffCarrierChannel`: only once this call's media is actually
   * attached, so a route created for an admitted-but-not-yet-attached (or
   * already-ended) call is never handed a dangling prior call's value. */
  getAvailableVerificationMethods(
    sessionId: string,
  ): readonly VoiceVerificationMethod[] | undefined {
    const carrier = this.sessionIdToCall.get(sessionId);
    if (carrier && this.calls.get(carrier)?.phase === "media_attached") {
      return this.calls.get(carrier)?.availableVerificationMethods;
    }
    return undefined;
  }

  getHandoffCarrierLeg(sessionId: string, carrierChannelId: string): string | undefined {
    if (this.getHandoffCarrierChannel(sessionId) !== carrierChannelId) return undefined;
    return this.calls.get(carrierChannelId)?.carrierLegId;
  }

  async readPbxCarrierRecoveryBinding(
    sessionId: string, signal: AbortSignal,
  ): Promise<PbxCarrierRecoveryBinding | undefined> {
    const carrierChannelId = this.getHandoffCarrierChannel(sessionId);
    const call = carrierChannelId ? this.calls.get(carrierChannelId) : undefined;
    if (!call?.asteriskId || !call.carrierLegId || !carrierChannelId || !this.ariClient.getInstanceIdentity) return;
    const createdAt = parseAriTime(call.carrierChannel.creationtime);
    if (!Number.isFinite(createdAt)) return;
    const instance = await this.ariClient.getInstanceIdentity(signal);
    if (instance.entityId !== call.asteriskId || Date.parse(instance.startedAt) > createdAt ||
        !await this.verifyHandoffCarrierConnected(sessionId, carrierChannelId, signal)) return;
    const confirmed = await this.ariClient.getInstanceIdentity(signal);
    if (confirmed.entityId !== instance.entityId || confirmed.startedAt !== instance.startedAt ||
        confirmed.nodeName !== instance.nodeName || signal.aborted || this.calls.get(carrierChannelId) !== call) return;
    return {
      carrierChannelId, carrierLegId: call.carrierLegId,
      channelCreatedAt: new Date(createdAt).toISOString(), instance,
    };
  }

  readAsteriskInstance(signal: AbortSignal): Promise<AriInstanceIdentity> | undefined {
    return this.ariClient.getInstanceIdentity?.(signal);
  }

  async verifyHandoffCarrierConnected(sessionId: string, carrierChannelId: string, signal: AbortSignal): Promise<boolean> {
    const call = this.calls.get(carrierChannelId);
    if (!call || call.sessionId !== sessionId || call.phase !== "media_attached" || call.caller.gone ||
        !this.ariClient.getChannel) return false;
    try {
      const noteHolder = this.beforeAsking(call.caller);
      const channel = await this.ariClient.getChannel(carrierChannelId, signal);
      noteHolder(channel);
      this.endIfReplaced(call, channel);
      return !signal.aborted && this.calls.get(carrierChannelId) === call && call.phase === "media_attached" &&
        channel.id === carrierChannelId && channel.state === "Up" && isSameCarrierChannel(call.carrierChannel, channel);
    } catch (error) {
      if (error instanceof AriHttpError && error.status === 404) void this.endLostCall(call);
      return false;
    }
  }

  /** Ends this call if PBX answered that another channel has the caller's id. */
  private endIfReplaced(call: CallState, holder: AriChannel): void {
    const { channelId } = call;
    const channel = this.channelIdentity(holder);
    if (
      canBeSame(asAnswered(call.caller), { channelId, channel }) &&
      (channel.creationtime !== undefined ||
        !this.isNamesakeAnswer(call.caller))
    )
      return;
    void this.endLostCall(call);
  }

  verifyHumanHandoffLeg(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<boolean> {
    return this.agentLegs.verify(leg, signal);
  }

  verifyHandoffAgentGone(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<boolean> {
    return this.verifyHandoffChannelGone(leg.agentChannelId, signal);
  }

  verifyHandoffCarrierGone(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<boolean> {
    return this.verifyHandoffChannelGone(leg.carrierChannelId, signal);
  }

  async observeUndialedHandoffChannel(
    channelId: string, endpointName: string, signal: AbortSignal,
  ): Promise<AriChannel | null | undefined> {
    if (!this.ariClient.getChannel || signal.aborted) return;
    try {
      const channel = await this.ariClient.getChannel(channelId, signal);
      const prefix = `PJSIP/${endpointName}-`;
      if (!signal.aborted && channel.id === channelId && (channel.state === "Down" || channel.state === "Reserved") &&
          channel.name.startsWith(prefix) && /^[a-f0-9]{8}$/.test(channel.name.slice(prefix.length)) &&
          typeof channel.creationtime === "string" && Number.isFinite(Date.parse(channel.creationtime))) return channel;
    } catch (error) {
      if (error instanceof AriHttpError && error.status === 404 && !signal.aborted) return null;
    }
  }

  async discardUndialedHandoffChannel(expected: AriChannel, endpointName: string, signal: AbortSignal): Promise<void> {
    const current = await this.observeUndialedHandoffChannel(expected.id, endpointName, signal);
    if (current && isSameCarrierChannel(expected, current) && !signal.aborted) await this.safeHangup(expected.id);
  }

  async verifyHandoffChannelGone(channelId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.ariClient.getChannel || signal.aborted) return false;
    const call = this.calls.get(channelId);
    try {
      const noteHolder = this.beforeAsking(call?.caller ?? { channelId });
      const channel = await this.ariClient.getChannel(channelId, signal);
      noteHolder(channel);
      if (call) this.endIfReplaced(call, channel);
      return false;
    } catch (error) {
      const isGone = error instanceof AriHttpError && error.status === 404;
      if (call && isGone) void this.endLostCall(call);
      return isGone && !signal.aborted;
    }
  }

  /** Asterisk accepts a DELETE before the channel has gone, so one look can
   * still find it. Look again until `signal` ends, and repeat the hangup in
   * case the first one was lost. An unreadable channel has not gone. */
  async retireHandoffChannel(channelId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.ariClient.getChannel) return false;
    for (let look = 1; !signal.aborted; look++) {
      if (await this.verifyHandoffChannelGone(channelId, signal)) return true;
      if (look % 10 === 0) await this.safeHangup(channelId);
      await delay(100, undefined, { signal, ref: false }).catch(() => undefined);
    }
    return false;
  }

  prepareHumanHandoffBridge(
    leg: PbxAnsweredAgentLeg,
    signal: AbortSignal,
    connectRelay: PbxAgentRelayConnector,
  ): Promise<PbxPreparedAgentBridge | undefined> {
    return this.agentLegs.prepareBridge(leg, this.options.negotiatedFormat, signal, connectRelay);
  }

  verifyPreparedHumanHandoffBridge(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.agentLegs.verifyPreparedBridge(leg, prepared, signal);
  }

  claimPreparedHumanHandoffBridge(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.agentLegs.claimPreparedBridge(leg, prepared, signal);
  }

  async discardHumanHandoffLeg(leg: PbxAnsweredAgentLeg): Promise<void> {
    await this.agentLegs.discard(leg);
  }

  cancelHumanHandoffs(): void {
    this.agentLegs.cancelAll();
  }
  async handleEvent(event: ControllerAriEvent): Promise<void> {
    if (this.stopped) return;
    if ("channel" in event) {
      this.noteChannelNews(event.channel, eventNode(event), event);
    }
    if (this.agentLegs.observe(event)) return;
    switch (event.type) {
      case "StasisStart":
        await this.handleStasisStart(event);
        return;
      case "StasisEnd":
        await this.handleStasisEnd(event);
        return;
      case "ChannelDestroyed":
        await this.noteDestroyedBridgeLeg(event);
        return;
      case "ChannelHangupRequest":
        await this.handleHangupRequest(event);
        return;
      case "ChannelDtmfReceived":
        this.handleDtmf(event);
        return;
      case "ChannelVarset":
        this.handleNoticeClock(event);
        return;
      case "RecordingFinished":
      case "RecordingFailed":
        await this.trackDrainOperation(() =>
          this.handleRecordingTerminal(event),
        );
        return;
      default:
        return;
    }
  }

  private isExternalMediaChannelName(name: string): boolean {
    return name.startsWith("WebSocket/");
  }

  /** UV-REC-002: a directional snoop channel's own `StasisStart` -- this
   * controller already knows everything it needs about it from its own
   * synchronous `createSnoopChannel` call (`recordingNameToCall`/
   * `call.directionalRecording` are populated from that response, not from
   * this event), so this is acknowledged and otherwise ignored, never
   * treated as an unknown peer (which would hang up the very recording tap
   * this controller itself just armed) or as an ExternalMedia leg. */
  private isSnoopChannelName(name: string): boolean {
    return name.startsWith("Snoop/");
  }

  private isCarrierTrunkChannelName(name: string): boolean {
    return name.startsWith(`PJSIP/${this.options.carrierEndpointName}-`);
  }

  private async handleStasisStart(
    event: AriStasisStartEnvelope,
  ): Promise<void> {
    if (this.stopped) return;
    const channelId = event.channel.id;
    const channelName = event.channel.name;

    if (this.isExternalMediaChannelName(channelName)) {
      await this.handleExternalMediaStasisStart(event);
      return;
    }

    if (this.isSnoopChannelName(channelName)) {
      return;
    }

    if (!this.isCarrierTrunkChannelName(channelName)) {
      // Unknown peer: this leg was never matched to the configured carrier
      // trunk endpoint at all. Fail closed WITHOUT ever calling admission
      // -- there is no trunk/DID fact here worth resolving.
      this.emit("call.rejected", { channelId, reason: "unknown_peer" });
      await this.trackDrainOperation(() =>
        this.hangupRefused(this.startedChannelRef(event)),
      );
      return;
    }

    // No call lists him while PBX is asked who has the id. A shutdown waits for
    // him all the same, up to the step in which one does or he is refused.
    const begun = await this.trackDrainOperation(() =>
      this.beginCarrierCall(event, this.startedChannelRef(event)),
    );
    await begun?.setup;
  }

  /** Lists the call of this caller, unless he is refused or ignored. The setup
   * goes on by itself: it is wrapped so that nobody waits for it here. */
  private async beginCarrierCall(
    event: AriStasisStartEnvelope,
    caller: HeldChannel,
  ): Promise<{ setup: Promise<void> } | undefined> {
    const { channelId } = caller;
    if (this.isOutOfDate(caller)) {
      this.emit("call.replay_ignored", { channelId });
      return;
    }
    const dnis = event.args[0];
    /** PBX's last answer whether it still has him. */
    let answer: ReadbackAnswer | undefined;
    // While PBX is asked, the one who has his place can leave it, and another one
    // of whom PBX told only then can take it.
    for (;;) {
      const holder = this.calls.get(channelId);
      if (!holder || holder.carrierDestroyed) {
        // PBX told an end first that can be his. When it created him tells whose.
        const hasEndToJudge =
          !holder &&
          !answer &&
          caller.toldEnds?.some((end) => this.isOfAnother(caller, end));
        // Another one got the id, or can have got it since PBX confirmed him. If he
        // is refused, PBX is asked before he is hung up.
        const isInDoubt =
          dnis &&
          !this.draining &&
          (answer
            ? this.isStillInDoubt(caller, answer)
            : this.hasNextKnown(caller, true) ||
              this.hasEndInDoubt(caller) ||
              this.isLate(caller));
        if (!hasEndToJudge && !isInDoubt) break;
        answer = await this.whileHeld(caller, () => this.lookUp(caller));
      } else if (!this.canClaimIdOfLiveCaller(holder, event)) {
        break;
      } else {
        answer = await this.replacesLostCaller(holder, caller);
        if (answer === "gone") {
          this.emit("call.replay_ignored", { channelId });
          return;
        }
      }
      if (this.stopped) return;
    }
    const existing = this.calls.get(channelId);
    let destroyedCarrierToEvict: CallState | undefined;
    if (existing) {
      if (
        !this.canReenterAfterCarrierDestroyed(existing, event) ||
        this.isEndedCarrierChannelReplay(event)
      ) {
        // Replay: a second StasisStart for a channel id already tracked
        // (including one still mid-admission). Never re-admit or re-create
        // bridges/media for it.
        this.emit("call.replay_ignored", { channelId });
        return;
      }
      destroyedCarrierToEvict = existing;
    }

    if (
      !destroyedCarrierToEvict &&
      (this.isEndedCarrierChannelReplay(event) ||
        this.isUntrustedReentryAfterDestroyedCarrier(event) ||
        this.isPendingCarrierRejectionReplay(event))
    ) {
      this.emit("call.replay_ignored", { channelId });
      return;
    }

    if (
      this.pendingRecordingEndsOf(event).some(
        ({ caller, firstEnd }) =>
          firstEnd === undefined && isReplayOf(caller, event),
      )
    ) {
      this.emit("call.replay_ignored", { channelId });
      return;
    }

    this.supersedePendingCarrierRejections(caller);

    if (this.draining) {
      await this.rejectPreAdmissionCarrierStart(
        caller,
        "worker_draining",
        destroyedCarrierToEvict,
      );
      return;
    }

    if (!dnis) {
      await this.rejectPreAdmissionCarrierStart(
        caller,
        "missing_dnis",
        destroyedCarrierToEvict,
      );
      return;
    }

    if (
      answer === "gone" ||
      caller.gone ||
      this.isToldToEnd(caller) ||
      this.hasLeft(caller) ||
      this.hasNextKnown(caller) ||
      this.isNamedSince(caller) ||
      this.hasEndInDoubt(caller)
    ) {
      this.recordOver(caller, "refusedAt");
      await this.rejectPreAdmissionCarrierStart(
        caller,
        "stasis_ended",
        destroyedCarrierToEvict,
      );
      return;
    }

    // Reserved immediately, before admission resolves, so a racing
    // duplicate StasisStart is caught by the replay check above instead of
    // starting a second concurrent admission for the same channel.
    const priorDestroyedEnd = destroyedCarrierToEvict
      ? this.beginEvictDestroyedCarrierCall(destroyedCarrierToEvict)
      : undefined;
    this.applyKnown(caller);
    const call: CallState = {
      channelId,
      arrivalSeq: ++this.callArrivalSeq,
      ...(typeof event.asterisk_id === "string" ? { asteriskId: event.asterisk_id.toLowerCase() } : {}),
      caller,
      carrierChannel: caller.channel,
      dnis,
      phase: "admitting",
    };
    this.destroyedCarrierChannels.delete(channelId);
    this.calls.set(channelId, call);
    for (const oldCall of this.tearingDownByChannel.get(channelId) ?? []) {
      oldCall.channelReused = true;
    }
    return { setup: this.setUpCarrierCall(call, event, priorDestroyedEnd) };
  }

  private async setUpCarrierCall(
    call: CallState,
    event: AriStasisStartEnvelope,
    priorDestroyedEnd: Promise<void> | undefined,
  ): Promise<void> {
    const { channelId, dnis } = call;
    const ani = event.args[1];
    if (priorDestroyedEnd) {
      await priorDestroyedEnd;
      if (
        this.stopped ||
        this.calls.get(channelId) !== call ||
        call.bridgeLegDestroyed ||
        call.sessionSuperseded
      ) {
        return;
      }
      // While he waited, PBX can have named another one who has the id.
      let answer: ReadbackAnswer | undefined;
      while (
        answer
          ? this.isStillInDoubt(call.caller, answer)
          : this.hasNextKnown(call.caller) || this.isNamedSince(call.caller)
      ) {
        answer = await this.lookUp(call.caller);
        if (
          this.stopped ||
          this.calls.get(channelId) !== call ||
          call.bridgeLegDestroyed ||
          call.sessionSuperseded
        ) {
          return;
        }
      }
      if (
        answer === "gone" ||
        this.hasNextKnown(call.caller) ||
        this.isNamedSince(call.caller)
      ) {
        await this.endLostCall(call);
        return;
      }
      // An end without a creation time does not end his call by itself.
      if (this.isToldToEnd(call.caller)) {
        await this.endLeftCall(call, "inbound_stasis_end");
        return;
      }
    }

    let admission: PbxCallAdmission;
    try {
      admission = await this.admissionPort.admitCall({
        providerAccountId: this.options.carrierEndpointName,
        dnis,
        providerCallId: channelId,
        // Omit hidden/malformed ANI, including oversized dialplan input.
        ...(typeof ani === "string" && /^\+?\d{8,15}$/.test(ani)
          ? { assertedCallerPhone: ani }
          : {}),
      });
    } catch {
      // An upstream error may echo the request body into a public event.
      await this.rejectAdmissionAttempt(
        channelId,
        call,
        "PBX admission failed",
      );
      return;
    }

    if (!admission.lineCapability) {
      // A `PbxAdmissionPort` that resolves (rather than throws) but still
      // did not come back with the real voice-tool-gateway line
      // capability -- never answered, bridged, or given media just
      // because the admission call itself did not throw. The real port
      // (`pbx-admission-client.ts`) already throws on this; this is
      // defense in depth for any other `PbxAdmissionPort` implementation.
      await this.rejectAdmissionAttempt(
        channelId,
        call,
        "admission response is missing a line capability",
      );
      return;
    }

    // The admission call above was the first `await` since this call was
    // reserved -- while it was in flight, a hangup/StasisEnd for this exact
    // channel id could have already ended it (see `endCall`/`teardownCall`,
    // which delete it from `this.calls`). Identity, not mere existence: a
    // reused channel id could in principle belong to a different call by
    // now, so this checks the SAME object this attempt itself reserved, not
    // just that some entry still exists for the id. A late-arriving
    // admission for an already-ended call must never answer, bridge, or
    // allocate ExternalMedia, and must never report `call.admitted`.
    if (this.stopped) {
      if (this.calls.get(channelId) === call) {
        this.calls.delete(channelId);
      }
      return;
    }
    if (this.calls.get(channelId) !== call) {
      this.emit("call.rejected", {
        channelId,
        reason: "admission_superseded",
      });
      return;
    }

    call.sessionId = admission.sessionId;
    const supersededSetupCalls: CallState[] = [];
    for (const other of [...this.calls.values()]) {
      if (other !== call && other.sessionId === admission.sessionId) {
        if (other.arrivalSeq > call.arrivalSeq) {
          call.sessionSuperseded = true;
          await this.trackDrainOperation(() => this.teardownCall(call));
          return;
        }
        other.sessionSuperseded = true;
        other.cancelPairedMediaStart?.();
        if (!this.isCallMediaEstablished(other)) {
          supersededSetupCalls.push(other);
        }
      }
    }
    for (const oldCall of this.tearingDownBySession.get(
      admission.sessionId,
    ) ?? []) {
      if (oldCall !== call) {
        oldCall.sessionSuperseded = true;
      }
    }
    for (const oldSetup of supersededSetupCalls) {
      await this.trackDrainOperation(() => this.teardownCall(oldSetup));
    }
    if (
      this.stopped ||
      this.calls.get(channelId) !== call ||
      call.bridgeLegDestroyed ||
      call.sessionSuperseded
    ) {
      return;
    }
    if (admission.carrierLegId) call.carrierLegId = admission.carrierLegId;
    if (admission.lineCapability) {
      call.lineCapability = admission.lineCapability;
    }
    call.recordingEligible = admission.recordingEligible === true;
    if (admission.recordingNotice)
      call.recordingNotice = admission.recordingNotice;
    if (admission.availableVerificationMethods !== undefined)
      call.availableVerificationMethods = admission.availableVerificationMethods;
    call.phase = "bridging";
    if (this.stopped || call.bridgeLegDestroyed || call.sessionSuperseded)
      return;

    call.setupInFlight = true;
    this.pendingDrainOperations++;
    const hasEnded = () =>
      this.stopped ||
      this.calls.get(channelId) !== call ||
      call.bridgeLegDestroyed ||
      call.sessionSuperseded;
    try {
      await this.requireCaller(call, hasEnded, () =>
        this.ariClient.answerChannel(channelId),
      );
      if (hasEnded()) return;

      let bridgeId = `bridge-${admission.sessionId}`;
      if (
        this.options.pairedRecording &&
        call.recordingEligible &&
        call.carrierLegId &&
        this.ariClient.verifyPairedRecordingBridge &&
        this.ariClient.armPairedRecording &&
        this.ariClient.readPairedRecording &&
        this.ariClient.readFinalPairedRecording
      ) {
        const pairedBridgeId = `${bridgeId}-paired-${randomUUID()}`;
        try {
          const created = await this.ariClient.createBridge(
            pairedBridgeId,
            "drts_paired",
          );
          if (created.id !== pairedBridgeId)
            throw new Error("pbx_paired_bridge_identity_mismatch");
          if (
            this.stopped ||
            this.calls.get(channelId) !== call ||
            call.bridgeLegDestroyed ||
            call.sessionSuperseded
          ) {
            if (!this.isBridgeOwnedByLiveCall(pairedBridgeId)) {
              await this.safeDestroyBridge(pairedBridgeId);
            }
            return;
          }
          bridgeId = pairedBridgeId;
          call.pairedRecordingBridge = true;
        } catch (error) {
          // A lost create response can leave our random bridge ID allocated.
          if (!(error instanceof AriHttpError && error.status === 409)) {
            await this.safeDestroyBridge(pairedBridgeId);
          }
          if (
            this.stopped ||
            this.calls.get(channelId) !== call ||
            call.bridgeLegDestroyed ||
            call.sessionSuperseded
          ) {
            return;
          }
          this.emit("call.recording_setup_failed", {
            channelId,
            sessionId: call.sessionId,
            reason: "paired_bridge_unavailable",
          });
        }
      }
      if (!call.pairedRecordingBridge) {
        // A call that re-enters the same session uses this id again. An
        // earlier call must not destroy the bridge while this one waits, and
        // its request to do so must not arrive after this one's.
        call.pendingBridgeId = bridgeId;
        try {
          const destruction = this.bridgeDestructions.get(bridgeId);
          if (destruction) await destruction;
          await this.ariClient.createBridge(bridgeId);
        } catch (error) {
          if (!this.isBridgeOwnedByLiveCall(bridgeId, call)) {
            await this.safeDestroyBridge(bridgeId);
          }
          throw error;
        } finally {
          delete call.pendingBridgeId;
        }
      }
      const liveCall = this.calls.get(channelId);
      if (this.stopped || liveCall !== call || call.sessionSuperseded) {
        // Teardown could not claim the bridge while its creation was pending.
        if (!this.isBridgeOwnedByLiveCall(bridgeId)) {
          await this.safeDestroyBridge(bridgeId);
        }
        return;
      }
      // Recorded on `call` immediately, before `addChannelToBridge` below
      // -- if a concurrent StasisEnd/hangup races in during that call, its
      // own `teardownCall` must already be able to see this bridge (and
      // destroy it) instead of leaking it because this attempt had not
      // yet gotten around to recording it.
      call.bridgeId = bridgeId;
      await this.requireCaller(call, hasEnded, () =>
        this.ariClient.addChannelToBridge(bridgeId, channelId),
      );

      if (
        this.stopped ||
        this.calls.get(channelId) !== call ||
        call.bridgeLegDestroyed ||
        call.sessionSuperseded
      ) {
        // Superseded or destroyed while this channel was joining the bridge --
        // a concurrent teardown (or later StasisEnd for ChannelDestroyed) owns
        // destroying `call.bridgeId`. Never resurrect the sessionId correlator
        // or allocate ExternalMedia for a call that already ended.
        return;
      }

      // Registered BEFORE calling `createExternalMediaChannel` (see
      // `sessionIdToCall`'s own doc) so a legitimately-early ExternalMedia
      // `StasisStart` -- one that arrives while the create call below is
      // still in flight -- already has a live pairing target the instant
      // it is dispatched, instead of racing this controller's own await.
      const previousChannelId = this.sessionIdToCall.get(admission.sessionId);
      let previousSetupToTeardown: CallState | undefined;
      if (previousChannelId && previousChannelId !== channelId) {
        const previousCall = this.calls.get(previousChannelId);
        if (previousCall) {
          previousCall.sessionSuperseded = true;
          previousCall.cancelPairedMediaStart?.();
          if (!this.isCallMediaEstablished(previousCall)) {
            previousSetupToTeardown = previousCall;
          }
        }
      }
      for (const oldCall of this.tearingDownBySession.get(
        admission.sessionId,
      ) ?? []) {
        if (oldCall !== call) {
          oldCall.sessionSuperseded = true;
        }
      }
      if (previousSetupToTeardown) {
        await this.trackDrainOperation(() =>
          this.teardownCall(previousSetupToTeardown),
        );
        if (
          this.stopped ||
          this.calls.get(channelId) !== call ||
          call.bridgeLegDestroyed ||
          call.sessionSuperseded
        ) {
          return;
        }
      }
      this.sessionIdToCall.set(admission.sessionId, channelId);

      const canAskForMedia = () =>
        !(
          this.stopped ||
          this.calls.get(channelId) !== call ||
          call.phase !== "bridging" ||
          call.sessionId !== admission.sessionId ||
          call.sessionSuperseded ||
          this.sessionIdToCall.get(admission.sessionId) !== channelId ||
          call.bridgeLegDestroyed ||
          call.externalMediaChannelId !== undefined
        );
      if (call.pairedRecordingBridge) {
        // chan_websocket starts a relative timer at allocation. The paired
        // mixer reads on UTC 20 ms boundaries. Start the request early in
        // that period to leave room for the first frame to reach the mixer.
        const ready = await this.waitForPairedMediaStartWindow(call);
        if (!ready || !canAskForMedia()) return;
      }
      // PBX may have told the end of this caller, or named a later one, since it
      // was asked to add this one.
      let gaps = this.eventGaps;
      let mediaRequest: OpenExternalMedia["requests"][number] | undefined;
      // Sent in the very step in which PBX's answer is judged, if it is asked.
      const askForMedia = () => {
        if (!canAskForMedia()) return undefined;
        // From here on the call ends as soon as PBX tells that he is gone.
        call.phase = "awaiting_media";
        if (this.eventsCutOff) call.mediaStartMayBeLost = true;
        gaps = this.eventGaps;
        mediaRequest = this.openExternalMediaRequest(admission.sessionId, call);
        return this.ariClient.createExternalMediaChannel({
          app: this.options.stasisAppName,
          format: this.options.negotiatedFormat,
          encapsulation: "none",
          transport: "websocket",
          connectionType: "server",
          data: admission.sessionId,
        });
      };
      let externalMediaChannel: AriChannel | undefined;
      try {
        externalMediaChannel = this.isInDoubt(call.caller)
          ? await this.requireCaller(call, hasEnded, askForMedia)
          : await askForMedia();
      } catch (error) {
        if (!mediaRequest) throw error;
        if (
          error instanceof AriHttpError &&
          error.status >= 400 &&
          error.status < 500
        ) {
          this.closeExternalMediaRequest(admission.sessionId, mediaRequest);
        } else {
          mediaRequest.lost = true;
          mediaRequest.named.clear();
        }
        throw error;
      }
      if (!externalMediaChannel || !mediaRequest) return;

      const externalMediaIdentity: CarrierChannelIdentity = {
        name: externalMediaChannel.name,
        ...(externalMediaChannel.creationtime !== undefined
          ? { creationtime: externalMediaChannel.creationtime }
          : {}),
      };
      const createdMedia = this.applyKnown({
        ...this.externalMediaRef(call, externalMediaChannel.id),
        channel: externalMediaIdentity,
        // Its end can have been told while the ARI socket was down.
        ...(gaps === this.eventGaps ? {} : { eventsMissed: true }),
      });
      // From here on news about the id counts. Before, only the request did.
      call.externalMediaLeg = createdMedia;
      this.noteChannelNews(externalMediaChannel, call);
      const isWaiting = () =>
        !this.stopped &&
        this.calls.get(channelId) === call &&
        !call.sessionSuperseded &&
        !call.bridgeLegDestroyed;
      const stillCurrent =
        isWaiting() && (await this.isExternalMediaCurrent(createdMedia, call));
      this.closeExternalMediaRequest(
        admission.sessionId,
        mediaRequest,
        createdMedia,
      );
      // A `StasisStart` claiming this call's sessionId correlator can
      // legitimately arrive before THIS response does (see
      // `sessionIdToCall`'s doc) -- `handleExternalMediaStasisStart` never
      // trusts such an early event's channel id outright (it cannot yet
      // be verified against anything authoritative) and instead parks it
      // here as a candidate. Only this response -- the one actually
      // returned by ARI for the channel it created -- can confirm or
      // refute each candidate; a channel id that merely claims the right
      // sessionId first is not evidence it is the real one.
      const confirmedEarlyEvent = this.consumeConfirmedEarlyExternalMediaStart(
        call,
        externalMediaChannel.id,
        externalMediaIdentity,
      );
      const earlyMediaTerminated =
        !stillCurrent ||
        createdMedia.gone ||
        this.hasConfirmedEarlyMediaTerminal(
          call,
          externalMediaChannel.id,
          externalMediaIdentity,
        );
      call.pendingExternalMediaTerminals = undefined;

      if (
        this.stopped ||
        this.calls.get(channelId) !== call ||
        call.sessionSuperseded ||
        this.sessionIdToCall.get(admission.sessionId) !== channelId ||
        call.bridgeLegDestroyed ||
        earlyMediaTerminated
      ) {
        // The call ended (or the early-arriving leg terminated before this
        // response returned) while this create call was still in flight --
        // the channel ARI just created for us is now an orphan; hang it up
        // rather than registering bookkeeping or opening a media socket.
        await this.discardExternalMedia(createdMedia, call);
        await this.hangupPendingExternalMedia(call);
        if (
          earlyMediaTerminated &&
          !this.stopped &&
          this.calls.get(channelId) === call &&
          !call.bridgeLegDestroyed &&
          !call.sessionSuperseded &&
          this.sessionIdToCall.get(admission.sessionId) === channelId
        ) {
          throw new Error(
            "ExternalMedia channel terminated before setup completed",
          );
        }
        return;
      }

      const connectionId =
        externalMediaChannel.channelvars?.[MEDIA_WEBSOCKET_CONNECTION_ID_VAR];
      if (!connectionId) {
        // This freshly created ExternalMedia channel is not registered
        // anywhere `teardownCall` below would find it -- its id is only
        // recorded on `call` once a connection id is confirmed -- so it
        // must be hung up directly here before falling into the generic
        // rejection/teardown path.
        await this.discardExternalMedia(createdMedia, call);
        throw new Error(
          "ExternalMedia channel response did not include a MEDIA_WEBSOCKET_CONNECTION_ID channel variable",
        );
      }

      call.externalMediaChannelId = externalMediaChannel.id;
      call.externalMediaIdentity = externalMediaIdentity;
      call.externalMediaConnectionId = connectionId;
      this.externalMediaChannelToCall.set(externalMediaChannel.id, channelId);
      this.connectionIdToCall.set(connectionId, channelId);
      if (confirmedEarlyEvent) {
        // Claim the single attach path synchronously before any await or
        // event emission so a redelivered StasisStart cannot attach twice.
        this.beginAttach(call);
      } else {
        this.limitMediaStartWait(call);
      }
      this.emit("media.connection_ready", {
        channelId,
        sessionId: admission.sessionId,
        connectionId,
        format: this.options.negotiatedFormat,
      });

      await this.hangupPendingExternalMedia(
        call,
        () =>
          !this.stopped &&
          this.calls.get(channelId) === call &&
          !call.bridgeLegDestroyed &&
          !call.sessionSuperseded &&
          !call.mediaSetupFailed,
      );
      if (
        this.stopped ||
        this.calls.get(channelId) !== call ||
        call.sessionSuperseded ||
        this.sessionIdToCall.get(admission.sessionId) !== channelId ||
        call.bridgeLegDestroyed
      ) {
        return;
      }
      if (
        call.mediaSetupFailed ||
        this.externalMediaChannelToCall.get(externalMediaChannel.id) !==
          channelId
      ) {
        throw new Error(
          "ExternalMedia channel terminated before bridge attach",
        );
      }
      if (confirmedEarlyEvent) {
        await this.attachExternalMediaChannel(
          call,
          channelId,
          externalMediaChannel.id,
        );
        if (
          call.mediaSetupFailed &&
          !this.stopped &&
          this.calls.get(channelId) === call &&
          !call.bridgeLegDestroyed &&
          !call.sessionSuperseded &&
          this.sessionIdToCall.get(admission.sessionId) === channelId
        ) {
          throw new Error(
            "ExternalMedia channel terminated before media handshake completed",
          );
        }
      }
    } catch (err) {
      if (
        this.stopped ||
        this.calls.get(channelId) !== call ||
        call.bridgeLegDestroyed ||
        call.sessionSuperseded
      ) {
        return;
      }
      const ownsSession =
        call.sessionId !== undefined &&
        !call.sessionSuperseded &&
        !this.isSessionOwnedByAnotherCall(call.sessionId, call);
      this.emit("call.rejected", {
        channelId,
        ...(ownsSession ? { sessionId: call.sessionId } : {}),
        reason: "media_setup_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      await this.trackDrainOperation(() => this.teardownCall(call));
      return;
    } finally {
      void this.trackDrainOperation(() =>
        this.reclaimLostExternalMedia(admission.sessionId),
      );
      call.setupInFlight = false;
      this.pendingDrainOperations--;
    }

    if (
      !this.stopped &&
      this.calls.get(channelId) === call &&
      !call.sessionSuperseded &&
      this.sessionIdToCall.get(admission.sessionId) === channelId &&
      !call.bridgeLegDestroyed &&
      !call.mediaSetupFailed
    ) {
      this.emit("call.admitted", { channelId, sessionId: admission.sessionId });
    }
  }

  private async handleExternalMediaStasisStart(
    event: AriStasisStartEnvelope,
  ): Promise<void> {
    if (event.application !== this.options.stasisAppName) return;
    const rawNode = (event as { asterisk_id?: unknown }).asterisk_id;
    if (rawNode !== undefined && typeof rawNode !== "string") return;
    const normalizedNode =
      typeof rawNode === "string" ? rawNode.toLowerCase() : undefined;
    const timestamp =
      typeof event.timestamp === "string" ? event.timestamp : undefined;
    const candidateIdentity: CarrierChannelIdentity = {
      name: event.channel.name,
      ...(event.channel.creationtime !== undefined
        ? { creationtime: event.channel.creationtime }
        : {}),
    };
    const candidate: PendingExternalMediaStart = {
      channel: candidateIdentity,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(normalizedNode !== undefined ? { asteriskId: normalizedNode } : {}),
    };
    const emChannelId = event.channel.id;
    const sessionId = event.args[0];
    const media = {
      ...candidate,
      channelId: emChannelId,
      aliveAt: timestamp,
    };
    this.noteOpenExternalMedia(sessionId, media);

    // If this exact channel id is already a KNOWN real media leg for some
    // call (either from an earlier StasisStart, or from
    // `createExternalMediaChannel`'s own response having already
    // resolved), the event's claimed sessionId correlator must match that
    // call's own -- a real/known channel presenting a foreign sessionId is
    // always a spoofed/stale correlator, never a legitimate pairing.
    let knownOwnerChannelId = this.externalMediaChannelToCall.get(emChannelId);
    if (knownOwnerChannelId) {
      const owningCall = this.calls.get(knownOwnerChannelId);
      const owningCallStale =
        this.stopped ||
        !owningCall ||
        owningCall.sessionSuperseded ||
        owningCall.mediaSetupFailed ||
        !owningCall.sessionId ||
        this.sessionIdToCall.get(owningCall.sessionId) !== knownOwnerChannelId;
      if (
        !owningCallStale &&
        owningCall.externalMediaIdentity &&
        !this.isVerifiedExternalMediaStart(
          owningCall,
          owningCall.externalMediaIdentity,
          candidate,
        )
      ) {
        // Stale or contradictory event claiming the live media channel's id
        // (even with an older/foreign session correlator) -- ignore it
        // without attaching, rejecting, or hanging up the real leg. PBX can
        // also have given the id to another call's request, while the event
        // that ended the leg we know was lost: that request's own response
        // decides.
        if (this.getExternalMediaRelease(media)) return;
        const waiting = this.callWaitingForExternalMedia(sessionId);
        if (
          waiting &&
          !this.isContradictoryExternalMediaStartForCall(waiting, candidate)
        ) {
          this.recordPendingExternalMediaStart(waiting, emChannelId, candidate);
          return;
        }
        await this.trackDrainOperation(() =>
          this.reclaimLostExternalMedia(sessionId),
        );
        return;
      }
      if (
        owningCallStale &&
        owningCall?.externalMediaIdentity &&
        !isSameChannel(
          owningCall.externalMediaIdentity,
          candidateIdentity,
        ) &&
        this.callWaitingForExternalMedia(sessionId)
      ) {
        // The id went from a call that no longer owns its session to the
        // request that is waiting now.
        this.externalMediaChannelToCall.delete(emChannelId);
        knownOwnerChannelId = undefined;
      } else if (owningCallStale || owningCall.sessionId !== sessionId) {
        if (owningCallStale) {
          if (
            this.externalMediaChannelToCall.get(emChannelId) ===
            knownOwnerChannelId
          ) {
            this.externalMediaChannelToCall.delete(emChannelId);
          }
          if (
            owningCall?.externalMediaConnectionId &&
            this.connectionIdToCall.get(
              owningCall.externalMediaConnectionId,
            ) === knownOwnerChannelId
          ) {
            this.connectionIdToCall.delete(
              owningCall.externalMediaConnectionId,
            );
          }
        }
        this.emit("call.rejected", {
          channelId: emChannelId,
          reason: "stale_external_media_correlation",
        });
        if (owningCallStale) {
          await this.trackDrainOperation(() =>
            this.discardExternalMedia(media),
          );
        } else {
          await this.trackDrainOperation(() =>
            this.hangupRejectedExternalMedia(owningCall, emChannelId),
          );
        }
        return;
      }
    }

    if (!knownOwnerChannelId && this.getExternalMediaRelease(media)) {
      // This exact channel already ended or is being hung up.
      return;
    }

    // Primary correlation is the Stasis `data` correlator (this call's own
    // sessionId) -- registered the instant admission succeeds, with no
    // ordering dependency on `createExternalMediaChannel`'s own response
    // (see `sessionIdToCall`'s doc: this event can legitimately arrive
    // before that response does).
    const inboundChannelId =
      knownOwnerChannelId ??
      (sessionId ? this.sessionIdToCall.get(sessionId) : undefined);
    const call = inboundChannelId
      ? this.calls.get(inboundChannelId)
      : undefined;

    if (
      this.stopped ||
      !sessionId ||
      !inboundChannelId ||
      !call ||
      call.sessionSuperseded ||
      call.sessionId !== sessionId ||
      this.sessionIdToCall.get(sessionId) !== inboundChannelId
    ) {
      if (
        !this.stopped &&
        this.isContradictoryToPendingExternalMediaStart(
          emChannelId,
          candidate,
        )
      ) {
        await this.trackDrainOperation(() =>
          this.reclaimLostExternalMedia(sessionId),
        );
        return;
      }
      // Unpaired: an ExternalMedia leg's StasisStart whose `data`
      // correlator does not resolve to any call THIS controller actually
      // admitted under that exact sessionId, and whose channel id is not
      // one this controller recognizes either -- reject without touching
      // any other call's bridge.
      this.emit("call.rejected", {
        channelId: emChannelId,
        reason: "unpaired_external_media",
      });
      await this.trackDrainOperation(() =>
        this.discardExternalMedia(media),
      );
      return;
    }

    if (!knownOwnerChannelId && !call.externalMediaChannelId) {
      if (
        call.phase !== "awaiting_media" ||
        call.bridgeLegDestroyed ||
        call.mediaSetupFailed
      ) {
        this.emit("call.rejected", {
          channelId: emChannelId,
          reason: "stale_external_media_correlation",
        });
        await this.trackDrainOperation(() =>
          this.discardExternalMedia(media, call),
        );
        return;
      }
      // The authoritative channel id for this call is not known yet (its
      // `createExternalMediaChannel` response has not resolved) -- ignore
      // any event already contradicting this call's node/app/creation time,
      // and park the remaining candidates with their identity metadata so
      // only the real response confirms or refutes them.
      if (this.isContradictoryExternalMediaStartForCall(call, candidate)) {
        await this.trackDrainOperation(() =>
          this.reclaimLostExternalMedia(sessionId),
        );
        return;
      }
      this.recordPendingExternalMediaStart(call, emChannelId, candidate);
      return;
    }

    if (
      call.externalMediaChannelId &&
      call.externalMediaChannelId !== emChannelId
    ) {
      // This call's real media channel id is already known, and it is NOT
      // this one -- a different/foreign channel is presenting this call's
      // own (otherwise valid) sessionId correlator.
      this.emit("call.rejected", {
        channelId: emChannelId,
        reason: "stale_external_media_correlation",
      });
      await this.trackDrainOperation(() =>
        this.discardExternalMedia(media, call),
      );
      return;
    }

    if (
      call.externalMediaIdentity &&
      !this.isVerifiedExternalMediaStart(
        call,
        call.externalMediaIdentity,
        candidate,
      )
    ) {
      // Stale or contradictory event claiming the live media channel's id --
      // ignore it without attaching, rejecting, or hanging up the real leg.
      return;
    }

    if (call.phase === "media_attached" || call.phase === "attaching") {
      // Idempotent redelivery of the exact pairing already consumed, or
      // of the exact pairing whose own bridge-attach is still in flight
      // (a concurrently-delivered duplicate of the identical event,
      // arriving before the first delivery's own `addChannelToBridge`
      // call has resolved) -- the channel-id checks above already ruled
      // out an impostor reaching here, so this is never acted on twice.
      this.emit("call.replay_ignored", { channelId: emChannelId });
      return;
    }

    if (
      call.phase !== "awaiting_media" ||
      call.bridgeLegDestroyed ||
      call.mediaSetupFailed
    ) {
      // The call exists but is no longer in the state that could ever
      // accept a media pairing (e.g. already ending/ended).
      this.emit("call.rejected", {
        channelId: emChannelId,
        reason: "stale_external_media_correlation",
      });
      await this.trackDrainOperation(() =>
        this.discardExternalMedia(media, call),
      );
      return;
    }

    // Marked synchronously, before the first `await` below, so a
    // concurrently-delivered duplicate of this exact event (reaching this
    // method again before this attach attempt's own `addChannelToBridge`
    // resolves) sees "attaching" above instead of racing a second
    // `addChannelToBridge` call for the same channel.
    this.beginAttach(call);
    this.learnCreationTime(call.externalMediaIdentity, candidateIdentity);
    call.externalMediaChannelId = emChannelId;
    this.externalMediaChannelToCall.set(emChannelId, inboundChannelId);

    await this.trackDrainOperation(() =>
      this.attachExternalMediaChannel(call, inboundChannelId, emChannelId),
    );
  }

  private beginAttach(call: CallState): void {
    call.phase = "attaching";
    this.clearMediaStartLimit(call);
  }

  private clearMediaStartLimit(call: CallState): void {
    clearTimeout(call.mediaStartLimit?.timer);
    delete call.mediaStartLimit;
  }

  /** Only the `StasisStart` of its media leg takes a call out of
   * `awaiting_media`, and PBX sends it once. If it can be lost, wait for it no
   * longer than for an answer of PBX, counted once from the open ARI socket on.
   * No later outage prolongs that, not even one in which that time ends. */
  private limitMediaStartWait(call: CallState): void {
    if (!call.mediaStartMayBeLost || !call.externalMediaChannelId) return;
    if (call.mediaStartOverdue) {
      void this.giveUpMediaStart(call);
      return;
    }
    const isOpen = !this.eventsCutOff;
    if (call.mediaStartLimit && (call.mediaStartLimit.isOpen || !isOpen)) return;
    this.clearMediaStartLimit(call);
    const timer = setTimeout(() => {
      delete call.mediaStartLimit;
      if (isOpen) call.mediaStartOverdue = true;
      void this.giveUpMediaStart(call);
    }, LOST_MEDIA_START_LIMIT_MS);
    timer.unref?.();
    call.mediaStartLimit = { timer, isOpen };
  }

  private async giveUpMediaStart(call: CallState): Promise<void> {
    // As long as PBX is out of reach nothing can be hung up. This goes on when
    // the ARI socket opens.
    if (
      this.eventsCutOff &&
      (await this.lookUp(call.caller)) === "unreadable"
    ) {
      return;
    }
    // Meanwhile the event can have come, or the socket opened for the first time.
    const emChannelId = call.externalMediaChannelId;
    if (
      this.calls.get(call.channelId) !== call ||
      call.phase !== "awaiting_media" ||
      call.mediaStartLimit?.isOpen ||
      !emChannelId
    ) {
      return;
    }
    if (call.caller.gone) {
      await this.endLostCall(call);
    } else {
      await this.endExternalMediaLeg(
        call,
        emChannelId,
        "ended",
        "The StasisStart of the ExternalMedia channel was lost with the ARI socket",
      );
    }
  }

  /** The single place that actually bridges a verified ExternalMedia leg
   * and marks the call as having live media -- called either once this
   * leg's own `StasisStart` is confirmed paired, or once a parked early
   * candidate is confirmed by `createExternalMediaChannel`'s own
   * response. Callers are responsible for having already set
   * `call.phase = "attaching"` and registered `externalMediaChannelId`/
   * `externalMediaChannelToCall` synchronously, before their own first
   * `await`, so a concurrent duplicate delivery is caught before this is
   * ever called twice for the same channel. */
  private async attachExternalMediaChannel(
    call: CallState,
    inboundChannelId: string,
    emChannelId: string,
  ): Promise<void> {
    const leg = call.externalMediaLeg;
    // Another readback can learn it just before this one goes on.
    const isEndGone = () => call.caller.gone || leg?.gone;
    // The request is sent in the very step in which PBX's answer is judged.
    // Until then news of a later holder counts, too.
    const addLeg = async (added: HeldChannel) => {
      for (let look = 1; look <= MAX_CHANNEL_READBACKS; look++) {
        if (!(await this.isExternalMediaCurrent(added, call))) return false;
        if (this.ariClient.getChannel && this.isUnsettled(added)) continue;
        return (
          this.calls.get(inboundChannelId) === call &&
          this.externalMediaChannelToCall.get(emChannelId) ===
            inboundChannelId &&
          !call.bridgeLegDestroyed &&
          !call.sessionSuperseded &&
          !call.mediaSetupFailed &&
          !isEndGone() &&
          this.tryAddToBridge(call.bridgeId!, emChannelId)
        );
      }
      return false;
    };
    const attached =
      leg?.channelId === emChannelId &&
      (await addLeg(leg)) &&
      (await this.areBothEndsCurrent(call, leg)) &&
      !isEndGone();
    const stillInCalls = this.calls.get(inboundChannelId) === call;
    const supersededOrStopped =
      this.stopped ||
      Boolean(call.sessionSuperseded) ||
      (stillInCalls &&
        (!call.sessionId ||
          this.sessionIdToCall.get(call.sessionId) !== inboundChannelId));
    const lostOwnership = !stillInCalls || supersededOrStopped;
    if (lostOwnership || call.bridgeLegDestroyed) {
      if (attached && stillInCalls && supersededOrStopped) {
        if (
          this.externalMediaChannelToCall.get(emChannelId) === inboundChannelId
        ) {
          this.externalMediaChannelToCall.delete(emChannelId);
        }
        if (
          call.externalMediaConnectionId &&
          this.connectionIdToCall.get(call.externalMediaConnectionId) ===
            inboundChannelId
        ) {
          this.connectionIdToCall.delete(call.externalMediaConnectionId);
        }
        if (
          call.bridgeId &&
          ![...this.calls.values()].some(
            (liveCall) =>
              liveCall !== call && liveCall.bridgeId === call.bridgeId,
          )
        ) {
          await this.safeRemoveFromBridge(call.bridgeId, emChannelId);
        }
        await this.discardExternalMedia(
          this.externalMediaRef(call, emChannelId),
          call,
        );
      }
      return;
    }
    if (
      !attached ||
      call.mediaSetupFailed ||
      this.externalMediaChannelToCall.get(emChannelId) !== inboundChannelId
    ) {
      // ARI itself refused to bridge this leg (or it terminated while the
      // bridge attach was pending) -- the call cannot have bidirectional
      // media; tear the whole call down (bridge + both legs) rather than
      // leaving a half-admitted call with no media path, or an orphaned
      // media channel outside any bridge.
      const ownsSession =
        call.sessionId !== undefined &&
        !call.sessionSuperseded &&
        !this.isSessionOwnedByAnotherCall(call.sessionId, call);
      this.emit("call.rejected", {
        channelId: emChannelId,
        ...(ownsSession ? { sessionId: call.sessionId } : {}),
        reason: !attached ? "bridge_attach_failed" : "media_setup_failed",
      });
      await this.trackDrainOperation(() => this.teardownCall(call));
      return;
    }

    call.phase = "media_attached";
    this.emit("call.media_attached", {
      channelId: inboundChannelId,
      sessionId: call.sessionId,
      ...(call.carrierLegId ? { carrierLegId: call.carrierLegId } : {}),
    });
    if (!call.recordingEligible) {
      this.emit("call.recording_not_eligible", {
        channelId: inboundChannelId,
        sessionId: call.sessionId,
      });
    }
  }

  /** PBX may have named a later caller since it was asked for this leg, or
   * another channel while it was adding this one or before the handshake. */
  private async areBothEndsCurrent(
    call: CallState,
    leg: HeldChannel,
  ): Promise<boolean> {
    for (let look = 1; look <= MAX_CHANNEL_READBACKS; look++) {
      if (
        (this.isInDoubt(call.caller) &&
          (await this.lookUp(call.caller)) !== "present") ||
        (this.isInDoubt(leg) && !(await this.isExternalMediaCurrent(leg, call)))
      ) {
        return false;
      }
      // Asking about the leg takes time in which PBX can tell about the caller.
      if (!this.isUnsettled(call.caller) && !call.caller.endUnanswered) {
        return true;
      }
    }
    return false;
  }

  /** The media handshake opens the route of a call. If anything says that one
   * of its ends may have lost its channel id, ask PBX first; `undefined`:
   * nothing does. A setup that PBX does not confirm is taken back, and the
   * handshake must not be passed on. */
  confirmMediaEnds(connectionId: string): Promise<boolean> | undefined {
    const setup = this.unconfirmedSetup(connectionId);
    if (!setup) return undefined;
    const { call, leg } = setup;
    return (async () => {
      if (await this.areBothEndsCurrent(call, leg)) return true;
      if (call.caller.gone) await this.endLostCall(call);
      else
        await this.failMediaSetup(
          call,
          leg.channelId,
          "media_setup_failed",
          "PBX did not confirm both ends of this call before the media handshake",
        );
      return false;
    })();
  }

  /** The handshake can come first. Then no audio passes either way until PBX
   * confirmed the ends that are being bridged. */
  isMediaHeldBack(connectionId: string): boolean {
    return !!this.unconfirmedSetup(connectionId)?.call.mediaStartConsumed;
  }

  /** A call whose media is not established yet while PBX has to confirm one of
   * its ends. */
  private unconfirmedSetup(
    connectionId: string,
  ): { call: CallState; leg: HeldChannel } | undefined {
    const channelId = this.connectionIdToCall.get(connectionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    const leg = call?.externalMediaLeg;
    return this.ariClient.getChannel &&
      call &&
      leg &&
      !this.isCallMediaEstablished(call) &&
      (this.isInDoubt(call.caller) || this.isInDoubt(leg))
      ? { call, leg }
      : undefined;
  }

  recordingNoticeContext(sessionId: string) {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call ||
      call.bridgeLegDestroyed ||
      call.phase !== "media_attached" ||
      !call.mediaStartConsumed ||
      !call.recordingEligible ||
      (this.options.pairedRecording && !call.pairedRecordingBridge) ||
      !call.recordingNotice ||
      !call.lineCapability ||
      !call.carrierLegId ||
      call.recordingAttachment ||
      call.recordingActivationPending
    )
      return undefined;
    return {
      notice: call.recordingNotice,
      capability: call.lineCapability,
      carrierLegId: call.carrierLegId,
      carrierChannelId: call.channelId,
    };
  }

  /** Checks whether this session/connection pair still points to the live
   * non-terminated call leg, even before `call.media_attached` / `MEDIA_START`
   * have both completed. */
  isMediaConnectionLive(sessionId: string, connectionId: string): boolean {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    return (
      !this.stopped &&
      !!call &&
      !call.bridgeLegDestroyed &&
      !call.sessionSuperseded &&
      !call.mediaSetupFailed &&
      call.sessionId === sessionId &&
      call.externalMediaConnectionId === connectionId &&
      this.connectionIdToCall.get(connectionId) === channelId &&
      !!call.externalMediaChannelId &&
      this.externalMediaChannelToCall.get(call.externalMediaChannelId) ===
        channelId
    );
  }

  /** The media socket can be alive after either bridge leg was destroyed.
   * Reject further media while retaining the carrier for the final StasisEnd. */
  isMediaConnectionCurrent(sessionId: string, connectionId: string): boolean {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    return (
      !!call &&
      call.phase === "media_attached" &&
      !!call.mediaStartConsumed &&
      this.isMediaConnectionLive(sessionId, connectionId)
    );
  }

  getActiveMediaConnectionId(sessionId: string): string | undefined {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call?.externalMediaConnectionId ||
      !this.isMediaConnectionLive(sessionId, call.externalMediaConnectionId)
    ) {
      return undefined;
    }
    return call.externalMediaConnectionId;
  }

  getActiveMediaLegKey(sessionId: string): string | undefined {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call?.externalMediaConnectionId ||
      !this.isMediaConnectionLive(sessionId, call.externalMediaConnectionId)
    ) {
      return undefined;
    }
    return `${call.arrivalSeq}:${call.externalMediaConnectionId}`;
  }

  bookingPlaybackContext(sessionId: string) {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call ||
      call.phase !== "media_attached" ||
      !call.mediaStartConsumed ||
      !call.recordingAttachment ||
      !call.pairedCaptureId ||
      !call.carrierLegId
    )
      return undefined;
    return {
      carrierChannelId: call.channelId,
      carrierLegId: call.carrierLegId,
      captureId: call.pairedCaptureId,
      disclosureReady: call.disclosedCaptureId === call.pairedCaptureId,
    };
  }

  markPairedRecordingDisclosed(sessionId: string, captureId: string): boolean {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call ||
      !this.bookingPlaybackContext(sessionId) ||
      call.pairedCaptureId !== captureId
    )
      return false;
    call.disclosedCaptureId = captureId;
    return true;
  }

  bookingRecordingScope(
    sessionId: string,
    captureId: string,
  ): Readonly<RecordingScope> | undefined {
    const context = this.bookingPlaybackContext(sessionId);
    if (!context?.disclosureReady || context.captureId !== captureId)
      return undefined;
    const scope = this.calls.get(context.carrierChannelId)?.recordingAttachment
      ?.scope;
    return scope?.legId === context.carrierLegId ? scope : undefined;
  }

  /** Redeem authority issued after this caller's recorded consent. */
  async activateAuthorizedRecording(
    sessionId: string,
    token: string,
    isMediaCurrent: () => boolean,
  ): Promise<void> {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    const carrierLegId = call?.carrierLegId;
    if (
      !call ||
      call.bridgeLegDestroyed ||
      call.caller.gone ||
      !carrierLegId ||
      call.phase !== "media_attached" ||
      !call.recordingEligible ||
      !call.mediaStartConsumed ||
      (this.options.pairedRecording && !call.pairedRecordingBridge) ||
      call.recordingActivationPending ||
      call.recordingAttachment ||
      !token ||
      !isMediaCurrent()
    )
      return;

    const isCurrent = () =>
      this.calls.get(call.channelId) === call &&
      !call.bridgeLegDestroyed &&
      isMediaCurrent();
    call.recordingActivationPending = true;
    try {
      await this.startDirectionalRecording(
        call,
        sessionId,
        carrierLegId,
        token,
        isCurrent,
      );
    } finally {
      delete call.recordingActivationPending;
    }
  }

  /** Get material already written by both authorized directional snoops.
   * Sample positions are local to each recording. The caller must derive
   * and verify the mapping to an overlapping media window separately. */
  async readActiveRecordingPcm(
    sessionId: string,
    carrierLegId: string,
    sampleCounts: { inbound: number; outbound: number },
    signal: AbortSignal,
  ): Promise<{ inbound: Uint8Array; outbound: Uint8Array }> {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    const input = call?.directionalRecording?.in;
    const output = call?.directionalRecording?.out;
    if (
      !call ||
      !call.recordingAttachment ||
      call.carrierLegId !== carrierLegId ||
      !input ||
      !output ||
      !this.ariClient.readActiveRecordingPcm
    )
      throw new Error("pbx_live_recording_unavailable");
    const current = () =>
      this.calls.get(call.channelId) === call &&
      this.recordingNameToCall.get(input.name)?.snoopChannelId ===
        input.snoopChannelId &&
      this.recordingNameToCall.get(output.name)?.snoopChannelId ===
        output.snoopChannelId;
    signal.throwIfAborted();
    if (!current()) throw new Error("pbx_live_recording_ended");

    const [inbound, outbound] = await Promise.all([
      this.ariClient.readActiveRecordingPcm(
        input.name,
        input.snoopChannelId,
        sampleCounts.inbound,
        signal,
      ),
      this.ariClient.readActiveRecordingPcm(
        output.name,
        output.snoopChannelId,
        sampleCounts.outbound,
        signal,
      ),
    ]);
    signal.throwIfAborted();
    if (!current()) throw new Error("pbx_live_recording_ended");
    return { inbound, outbound };
  }

  async readActivePairedRecording(
    sessionId: string,
    carrierLegId: string,
    signal: AbortSignal,
  ): Promise<PbxPairedCapture> {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    signal.throwIfAborted();
    if (
      !call ||
      call.phase !== "media_attached" ||
      !call.recordingAttachment ||
      call.carrierLegId !== carrierLegId ||
      !call.pairedCaptureId ||
      !this.ariClient.readPairedRecording
    )
      throw new Error("pbx_paired_recording_unavailable");
    if (call.pairedCaptureUnconfirmed) {
      await this.requireCaller(call, () => false);
      signal.throwIfAborted();
    }
    const capture = await this.ariClient.readPairedRecording(
      call.channelId,
      call.pairedCaptureId,
      signal,
    );
    signal.throwIfAborted();
    if (
      this.calls.get(call.channelId) !== call ||
      capture.carrierChannelId !== call.channelId ||
      capture.captureId !== call.pairedCaptureId
    )
      throw new Error("pbx_paired_recording_stale");
    return capture;
  }

  /** UV-REC-002: arms the two ARI-authenticated directional recording taps
   * (`1321-rec-002-asterisk-22-6-ari-reference.md`'s own researched
   * mechanism) on this call's admitted carrier-trunk channel -- a snoop
   * channel per direction (`spy: "in"` for the caller's own voice,
   * `spy: "out"` for this worker's own outbound audio), each immediately
   * recorded to a deterministically-named stored recording
   * (`rec-<direction>-<sessionId>`) this controller itself chose, so a
   * later `RecordingFinished` can be authenticated by name and
   * `target_uri` alone, with no correlation race. A no-op entirely when
   * the configured `AriClient` does not implement the optional recording
   * methods (the same fail-closed-unless-configured posture every other
   * optional provider seam in this worker already uses) -- the live
   * conversation never depends on this succeeding. */
  private async startDirectionalRecording(
    call: CallState,
    sessionId: string,
    carrierLegId: string,
    token: string,
    isCurrent: () => boolean,
  ): Promise<void> {
    const attachRecording = this.options.attachRecording;
    if (
      !attachRecording ||
      (this.options.pairedRecording
        ? !this.ariClient.armPairedRecording ||
          !this.ariClient.readPairedRecording ||
          !this.ariClient.readFinalPairedRecording
        : !this.ariClient.createSnoopChannel || !this.ariClient.recordChannel)
    )
      return;

    if (this.options.pairedRecording) {
      const { bridgeId, externalMediaChannelId } = call;
      if (
        !bridgeId ||
        !externalMediaChannelId ||
        !this.ariClient.verifyPairedRecordingBridge
      )
        return;
      try {
        await this.ariClient.verifyPairedRecordingBridge(
          bridgeId,
          call.channelId,
          externalMediaChannelId,
          AbortSignal.timeout(8_000),
        );
      } catch {
        if (isCurrent())
          this.emit("call.recording_setup_failed", {
            channelId: call.channelId,
            sessionId,
            reason: "paired_bridge_membership_unavailable",
          });
        return;
      }
      if (!isCurrent()) return;
    }

    let attachment: PbxRecordingAttachment | undefined;
    try {
      attachment = await attachRecording(
        sessionId,
        carrierLegId,
        token,
        isCurrent,
      );
    } catch {
      this.emit("call.recording_setup_failed", {
        channelId: call.channelId,
        sessionId,
        reason: "recording_attachment_unavailable",
      });
      return;
    }
    if (!attachment) return;
    if (!isCurrent()) {
      attachment.close();
      return;
    }
    call.recordingAttachment = attachment;
    if (this.options.pairedRecording && this.ariClient.armPairedRecording) {
      const captureId = randomUUID();
      call.pairedCaptureId = captureId;
      // Arming takes more than one request.
      const news = new AbortController();
      call.caller.onNews = () => news.abort();
      try {
        await this.requireCaller(
          call,
          () => !isCurrent(),
          () => {
            call.pairedCaptureUnconfirmed = true;
            return this.ariClient.armPairedRecording!(
              call.channelId,
              captureId,
              AbortSignal.any([news.signal, AbortSignal.timeout(8_000)]),
            );
          },
        );
        if (!call.pairedCaptureUnconfirmed) return;
        // PBX armed whichever channel had the id.
        await this.requireCaller(call, () => !isCurrent());
        delete call.pairedCaptureUnconfirmed;
      } catch {
        this.emit("call.recording_setup_failed", {
          channelId: call.channelId,
          sessionId,
          reason: "recording_arm_unavailable",
        });
      } finally {
        delete call.caller.onNews;
      }
      return;
    }
    if (!this.ariClient.createSnoopChannel || !this.ariClient.recordChannel)
      return;
    const startedAt = new Date().toISOString();
    const lengths: RecordedLengths = {};
    call.directionalRecording = { startedAt, lengths };
    for (const direction of ["in", "out"] as const) {
      if (!isCurrent()) return;
      const snoopId = `snoop-${direction}-${sessionId}`;
      const recordingName = `rec-${direction}-${sessionId}`;
      try {
        const snoopChannel = await this.requireCaller(
          call,
          () => !isCurrent(),
          () =>
            this.ariClient.createSnoopChannel!({
              sourceChannelId: call.channelId,
              app: this.options.stasisAppName,
              spy: direction,
              snoopId,
            }),
        );
        if (!snoopChannel) return;
        const tap: HeldChannel = {
          channelId: snoopChannel.id,
          channel: this.channelIdentity(snoopChannel),
          asteriskId: call.asteriskId,
          aliveAt: earliestEnd(call.caller),
        };
        this.noteChannelNews(snoopChannel, call);
        this.heldChannels.add(tap);
        try {
          // PBX tapped whichever channel had the id. A caller who still has it
          // had it then, too.
          await this.requireCaller(call, () => !isCurrent());
          // PBX records whichever channel has the id of the tap. The request
          // follows in the step in which the answer is judged.
          if (isCurrent()) {
            const state = await this.lookUp(tap);
            if (
              isCurrent() &&
              (state !== "present" ||
                tap.gone ||
                tap.ended ||
                this.isUnsettled(tap) ||
                call.caller.claimed)
            ) {
              throw new Error(
                "PBX did not confirm the recording tap of this caller",
              );
            }
          }
        } catch (error) {
          await this.hangupUnconfirmedTap(call, tap);
          throw error;
        }
        if (!isCurrent()) {
          await this.hangupUnconfirmedTap(call, tap);
          continue;
        }
        const owner: DirectionalRecordingOwner = {
          sessionId,
          asteriskId: call.asteriskId,
          direction,
          snoopChannelId: snoopChannel.id,
          recordingStartedAt: startedAt,
          lengths,
          acknowledged: false,
        };
        const earlier = this.recordingNameToCall.get(recordingName);
        this.recordingNameToCall.set(recordingName, owner);
        lengths[direction] = null;
        try {
          const recorded = await this.ariClient.recordChannel(snoopChannel.id, {
            name: recordingName,
            format: "wav",
          });
          if (recorded.name !== recordingName) {
            throw new Error("recording_name_mismatch");
          }
          // PBX may have given the id away before that request reached it. A
          // tap that ended together with its caller was recorded until then,
          // but its end alone does not tell that no later one was. So ask even
          // if it is known to have ended.
          const state = await this.readBack(tap);
          if (
            tap.claimed ||
            state === "unreadable" ||
            (isCurrent() && (state !== "present" || tap.ended))
          ) {
            throw new Error("PBX did not confirm which tap it recorded");
          }
          if (state === "gone") owner.endedTap = tap;
        } catch (error) {
          this.noteRecordedLength(owner, undefined);
          const isRefused = error instanceof AriHttpError && error.status < 500;
          if (this.recordingNameToCall.get(recordingName) === owner) {
            this.recordingNameToCall.delete(recordingName);
            // PBX refuses a name that an earlier call of this session used.
            if (isRefused && earlier) {
              this.recordingNameToCall.set(recordingName, earlier);
              const terminal = owner.pendingTerminal;
              if (terminal)
                void this.trackDrainOperation(() =>
                  this.handleRecordingTerminal(terminal),
                );
            }
          }
          // Otherwise PBX can be recording, whoever has the id of the tap.
          if (!isRefused) await this.safeStopRecording(recordingName);
          await this.hangupUnconfirmedTap(call, tap);
          throw error;
        }
        owner.acknowledged = true;
        if (owner.pendingTerminal) {
          const terminal = owner.pendingTerminal;
          void this.trackDrainOperation(() =>
            this.handleRecordingTerminal(terminal),
          );
        }
        if (!isCurrent()) {
          await this.safeStopRecording(recordingName);
          await this.hangupIfPresent(tap);
          continue;
        }
        call.directionalRecording[direction] = {
          name: recordingName,
          snoopChannelId: snoopChannel.id,
          tap,
        };
        this.emit("call.recording_armed", {
          channelId: call.channelId,
          sessionId,
          direction,
          name: recordingName,
        });
      } catch (err) {
        this.emit("call.recording_setup_failed", {
          channelId: call.channelId,
          sessionId,
          direction,
          name: recordingName,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Hangs up a tap that is not recorded, but only if PBX confirms that it still
   * has its id. The end of the call is the last chance to ask. */
  private async hangupUnconfirmedTap(
    call: CallState,
    tap: HeldChannel,
  ): Promise<void> {
    if (this.ariClient.getChannel) tap.claimed = true;
    await this.hangupIfPresent(tap);
    if (tap.claimed && !tap.gone) (call.unconfirmedTaps ??= []).push(tap);
  }

  private async handleRecordingTerminal(
    event: AriRecordingTerminalEvent,
  ): Promise<void> {
    const owner = this.recordingNameToCall.get(event.recording.name);
    if (!owner || !isSameNode(owner, eventNode(event))) return;
    if (event.recording.target_uri !== `channel:${owner.snoopChannelId}`) {
      this.emit("call.recording_segment_failed", {
        sessionId: owner.sessionId,
        direction: owner.direction,
        name: event.recording.name,
        reason: "recording_target_uri_mismatch",
      });
      return;
    }
    if (!owner.acknowledged) {
      owner.pendingTerminal ??= event;
      return;
    }
    this.recordingNameToCall.delete(event.recording.name);
    this.noteRecordedLength(
      owner,
      await this.publishDirectionalRecording(owner, event),
    );
  }

  private noteRecordedLength(
    { lengths, direction }: DirectionalRecordingOwner,
    ms: number | undefined,
  ): void {
    if (ms === undefined) delete lengths[direction];
    else lengths[direction] = ms;
    this.recheckRecordingEnds(
      ({ directional }) => directional?.lengths === lengths,
    );
  }

  /** Resolves with how many ms PBX recorded, unless that cannot be read. */
  private async publishDirectionalRecording(
    owner: DirectionalRecordingOwner,
    event: AriRecordingTerminalEvent,
  ): Promise<number | undefined> {
    if (owner.endedTap && this.isUnsettled(owner.endedTap)) {
      this.emit("call.recording_segment_failed", {
        sessionId: owner.sessionId,
        direction: owner.direction,
        name: event.recording.name,
        reason: "recording_tap_unconfirmed",
      });
      return undefined;
    }
    if (
      event.type === "RecordingFailed" ||
      event.recording.state === "canceled"
    ) {
      this.emit("call.recording_segment_failed", {
        sessionId: owner.sessionId,
        direction: owner.direction,
        name: event.recording.name,
        reason: event.recording.cause ?? "recording_failed",
      });
      return undefined;
    }
    if (!this.ariClient.getStoredRecordingFile) return undefined;
    let bytes: Uint8Array;
    try {
      bytes = await this.ariClient.getStoredRecordingFile(event.recording.name);
    } catch (err) {
      this.emit("call.recording_segment_failed", {
        sessionId: owner.sessionId,
        direction: owner.direction,
        name: event.recording.name,
        reason: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    // Derived from the actual stored PCM frames, never from `event.
    // recording.duration` -- that field is whole-second-rounded and
    // self-reported by Asterisk with no independent check against what
    // was actually written, so a lost/truncated tap (or a merely
    // optimistic envelope) could otherwise overstate real coverage by
    // whole seconds while this module's own closure tolerance math (see
    // `../recording/pbx-recording-source.ts`) trusts it as ground truth.
    const durationMs = getAsteriskWavDurationMs(bytes);
    if (durationMs === null) {
      this.emit("call.recording_segment_failed", {
        sessionId: owner.sessionId,
        direction: owner.direction,
        name: event.recording.name,
        reason: "invalid_recording_wav",
      });
      return undefined;
    }
    this.emit("call.recording_segment_ready", {
      sessionId: owner.sessionId,
      // Raw ARI spy direction -- translated to this worker's own
      // `RecordingChannel` ("inbound"/"outbound") vocabulary by the
      // consumer (`../recording/pbx-recording-source.ts`'s
      // `toRecordingChannel`), not here, so there is exactly one place
      // that mapping happens.
      channel: owner.direction,
      bytes,
      durationMs,
      recordingStartedAt: owner.recordingStartedAt,
      name: event.recording.name,
    });
    return durationMs;
  }

  private async safeStopRecording(name: string): Promise<void> {
    if (!this.ariClient.stopRecording) return;
    try {
      await this.ariClient.stopRecording(name);
    } catch {
      // Already stopped/gone -- cleanup must still proceed.
    }
  }

  // A ChannelDestroyed may precede StasisEnd. Mark only the exact call so
  // the later carrier StasisEnd still owns the recording cutoff.
  private async noteDestroyedBridgeLeg(
    event: AriChannelDestroyedEnvelope,
  ): Promise<void> {
    if (event.application !== this.options.stasisAppName) return;
    const { channel, timestamp, asterisk_id: node } = event;
    if (node !== undefined && typeof node !== "string") return;
    const destroyedAt = parseAriTime(timestamp);
    if (timestamp !== undefined && !Number.isFinite(destroyedAt)) return;
    const isMedia = this.isExternalMediaChannelName(channel.name);
    // Without a creation time the event can be about an earlier channel. The
    // leg is over, but its cleanup asks PBX before it relies on that.
    const mediaState =
      channel.creationtime === undefined && this.ariClient.getChannel
        ? "ended"
        : "gone";
    if (isMedia && !precedesCarrierCreation(channel, timestamp)) {
      // Even when the id now belongs to a newer channel: the older request
      // may still be waiting for its response.
      this.setExternalMediaRelease(
        {
          channelId: channel.id,
          channel,
          asteriskId: node?.toLowerCase(),
          endedAt: timestamp,
        },
        mediaState,
      );
    }
    // The id alone can name a caller and a media leg, one of them gone.
    const owner = isMedia
      ? this.externalMediaOwner(channel, timestamp, node)
      : undefined;
    const call = this.calls.get(owner ?? channel.id);
    if (!call) {
      if (owner === undefined && isMedia) {
        this.recordEarlyExternalMediaTerminal(
          "ChannelDestroyed",
          channel,
          timestamp,
          node,
        );
      }
      return;
    }
    if (
      node !== undefined &&
      call.asteriskId !== undefined &&
      node.toLowerCase() !== call.asteriskId
    )
      return;

    if (owner !== undefined) {
      if (
        !call.sessionId ||
        this.sessionIdToCall.get(call.sessionId) !== call.channelId
      )
        return;
      if (
        !this.isVerifiedExternalMediaTerminal(call, channel, timestamp, node)
      ) {
        this.recordEarlyExternalMediaTerminal(
          "ChannelDestroyed",
          channel,
          timestamp,
          node,
        );
        return;
      }
      if (
        !call.externalMediaConnectionId ||
        this.connectionIdToCall.get(call.externalMediaConnectionId) !== owner
      ) {
        return;
      }
      await this.endExternalMediaLeg(
        call,
        channel.id,
        mediaState,
        "ExternalMedia channel destroyed before media handshake",
      );
      return;
    }
    if (!this.isAboutCaller(call, event)) {
      if (this.hasLeft(call.caller))
        await this.endLeftCall(call, "carrier_channel_destroyed");
      return;
    }
    call.bridgeLegDestroyed = true;
    call.carrierDestroyed = true;
    if (call.carrierDestroyedAt === undefined && Number.isFinite(destroyedAt)) {
      call.carrierDestroyedAt = destroyedAt;
    }
    call.cancelPairedMediaStart?.();
    if (!this.isCallMediaEstablished(call)) {
      await this.endCall(call, "carrier_channel_destroyed");
    }
  }

  private isVerifiedExternalMediaTerminal(
    call: CallState,
    channel: AriChannel,
    timestamp: string | undefined,
    node: unknown,
  ): boolean {
    return (
      (node === undefined || typeof node === "string") &&
      call.externalMediaIdentity !== undefined &&
      call.externalMediaChannelId === channel.id &&
      this.endsExternalMedia(call, call.externalMediaIdentity, {
        channel,
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(node !== undefined ? { asteriskId: node.toLowerCase() } : {}),
      })
    );
  }

  /** The one rule for every event that ends a media leg, before and after its
   * response: `expected` is the leg `call` asked for. */
  private endsExternalMedia(
    call: CallState,
    expected: CarrierChannelIdentity,
    end: Omit<EarlyExternalMediaTerminal, "type">,
  ): boolean {
    return (
      isSameNode(end, call) &&
      isSameChannel(expected, end.channel) &&
      !precedesCarrierCreation(expected, end.timestamp) &&
      !precedesCarrierCreation(call.carrierChannel, end.timestamp) &&
      // PBX created this leg after the call. Without the leg's own creation
      // time this is what is left to tell an older channel's event.
      (expected.creationtime !== undefined ||
        !precedesCarrierCreation(call.carrierChannel, end.channel.creationtime))
    );
  }

  /** The live call whose media leg is this very channel. PBX may have given
   * the id to another call's leg since, so the id alone can name the wrong
   * call. */
  private externalMediaOwner(
    channel: AriChannel,
    timestamp: string | undefined,
    node: unknown,
  ): string | undefined {
    for (const call of this.calls.values()) {
      if (this.isVerifiedExternalMediaTerminal(call, channel, timestamp, node))
        return call.channelId;
    }
    return this.externalMediaChannelToCall.get(channel.id);
  }

  /** A live call's media leg left Stasis or no longer exists. */
  private async endExternalMediaLeg(
    call: CallState,
    emChannelId: string,
    state: "ended" | "gone",
    error: string,
  ): Promise<void> {
    if (this.isExternalMediaAwaitingEstablishment(call)) {
      if (
        this.handleKnownExternalMediaSetupTerminal(
          call,
          call.channelId,
          emChannelId,
          state,
        )
      ) {
        await this.failMediaSetup(
          call,
          emChannelId,
          "media_setup_failed",
          error,
        );
      }
      return;
    }
    this.unlinkExternalMedia(call, call.channelId, emChannelId, state);
    call.bridgeLegDestroyed = true;
    call.cancelPairedMediaStart?.();
    this.emit("media.leg_ended", { sessionId: call.sessionId });
  }

  /** Hangs up a live call's own leg after its `StasisStart` named another
   * session. The event can be old: PBX may have ended that leg and given the
   * id to another call. */
  private async hangupRejectedExternalMedia(
    call: CallState,
    emChannelId: string,
  ): Promise<void> {
    const media = this.externalMediaRef(call, emChannelId);
    if (!this.claimExternalMediaRelease(media)) return;
    const outcome = await this.releaseExternalMedia([media], call);
    if (this.calls.get(call.channelId) !== call) return;
    if (outcome === "absent") {
      // PBX ended it earlier, so no event has to follow.
      await this.endExternalMediaLeg(
        call,
        emChannelId,
        "gone",
        "ExternalMedia channel no longer exists",
      );
    } else if (outcome === "failed") {
      // It still exists. The call tries again when it ends.
      this.setExternalMediaRelease(media, "ended");
    }
  }

  /** Unlinks a media leg that ended before the carrier. A leg that is only
   * `ended` stays on the call so its teardown still hangs it up. */
  private unlinkExternalMedia(
    call: CallState,
    inboundChannelId: string,
    emChannelId: string,
    state: "ended" | "gone",
  ): void {
    this.setExternalMediaRelease(
      this.externalMediaRef(call, emChannelId),
      state,
    );
    if (this.externalMediaChannelToCall.get(emChannelId) === inboundChannelId) {
      this.externalMediaChannelToCall.delete(emChannelId);
    }
    if (
      call.externalMediaConnectionId &&
      this.connectionIdToCall.get(call.externalMediaConnectionId) ===
        inboundChannelId
    ) {
      this.connectionIdToCall.delete(call.externalMediaConnectionId);
    }
    if (state === "gone" && call.externalMediaChannelId === emChannelId) {
      delete call.externalMediaChannelId;
      delete call.externalMediaIdentity;
      delete call.externalMediaConnectionId;
    }
  }

  private handleKnownExternalMediaSetupTerminal(
    emCall: CallState,
    inboundChannelId: string,
    emChannelId: string,
    state: "ended" | "gone" = "ended",
  ): boolean {
    this.unlinkExternalMedia(emCall, inboundChannelId, emChannelId, state);
    if (
      this.isExternalMediaAwaitingEstablishment(emCall) &&
      !emCall.bridgeLegDestroyed &&
      !emCall.sessionSuperseded &&
      emCall.sessionId !== undefined &&
      this.sessionIdToCall.get(emCall.sessionId) === inboundChannelId
    ) {
      emCall.mediaSetupFailed = true;
      return (
        (emCall.phase === "awaiting_media" ||
          (emCall.phase === "media_attached" && !emCall.mediaStartConsumed)) &&
        !emCall.setupInFlight
      );
    }
    return false;
  }

  private async failMediaSetup(
    call: CallState,
    rejectedChannelId: string,
    reason: string,
    error: string,
  ): Promise<void> {
    if (
      this.stopped ||
      this.calls.get(call.channelId) !== call ||
      call.bridgeLegDestroyed ||
      call.sessionSuperseded ||
      !call.sessionId ||
      this.sessionIdToCall.get(call.sessionId) !== call.channelId
    ) {
      return;
    }
    this.emit("call.rejected", {
      channelId: rejectedChannelId,
      sessionId: call.sessionId,
      reason,
      error,
    });
    await this.trackDrainOperation(() => this.teardownCall(call));
  }

  handleExternalMediaSocketClosed(
    sessionId: string,
    connectionId: string,
    reason: string,
  ): (() => Promise<void>) | undefined {
    if (this.stopped) return undefined;
    const inboundChannelId = this.connectionIdToCall.get(connectionId);
    if (!inboundChannelId) return undefined;
    const call = this.calls.get(inboundChannelId);
    if (
      !call ||
      call.sessionId !== sessionId ||
      call.sessionSuperseded ||
      call.bridgeLegDestroyed ||
      this.sessionIdToCall.get(sessionId) !== inboundChannelId ||
      call.externalMediaConnectionId !== connectionId
    ) {
      return undefined;
    }
    if (!this.isExternalMediaAwaitingEstablishment(call)) {
      return undefined;
    }
    const emChannelId = call.externalMediaChannelId;
    if (!emChannelId) return undefined;
    const shouldFailNow = this.handleKnownExternalMediaSetupTerminal(
      call,
      inboundChannelId,
      emChannelId,
    );
    call.mediaStartConsumed = false;
    if (!shouldFailNow) return undefined;
    return () =>
      this.failMediaSetup(
        call,
        emChannelId,
        "media_setup_failed",
        `ExternalMedia socket closed before media establishment (${reason})`,
      );
  }

  private async handleStasisEnd(event: AriStasisEndEvent): Promise<void> {
    const channelId = event.channel.id;
    const call = this.calls.get(channelId);
    if (call && this.isAboutCaller(call, event)) {
      this.savePendingRecordingEnd(call);
      // One who had the id before him can have left in the same millisecond.
      this.noteRecordingEnd(event);
      const carrierEnd = this.carrierEndEvidence(call, event);
      await this.endCall(call, "inbound_stasis_end");
      if (carrierEnd) this.emit("call.handoff_carrier_ended", carrierEnd);
      return;
    }
    // The end of another one can show that this caller left, too.
    const leaving =
      call && this.hasLeft(call.caller)
        ? this.endLeftCall(call, "inbound_stasis_end")
        : undefined;
    this.noteLostCarrierEnd(event);
    if (this.noteRecordingEnd(event) || leaving) {
      await leaving;
      return;
    }
    const inboundChannelId = this.externalMediaOwner(
      event.channel,
      event.timestamp,
      (event as { asterisk_id?: unknown }).asterisk_id,
    );
    if (inboundChannelId) {
      // The media leg itself left Stasis (e.g. this controller's own
      // teardown already removed it from the bridge and hung it up) --
      // clean up only this leg's bookkeeping for an established call, or
      // tear down the call if media setup never completed.
      const emCall = this.calls.get(inboundChannelId);
      if (
        emCall?.externalMediaIdentity &&
        (event.application !== this.options.stasisAppName ||
          !this.isVerifiedExternalMediaTerminal(
            emCall,
            event.channel,
            event.timestamp,
            (event as { asterisk_id?: unknown }).asterisk_id,
          ))
      ) {
        if (event.application === this.options.stasisAppName) {
          this.recordEarlyExternalMediaTerminal(
            "StasisEnd",
            event.channel,
            event.timestamp,
            (event as { asterisk_id?: unknown }).asterisk_id,
          );
        }
        return;
      }
      if (emCall) {
        await this.endExternalMediaLeg(
          emCall,
          channelId,
          "ended",
          "ExternalMedia channel left Stasis before media handshake",
        );
      } else {
        this.externalMediaChannelToCall.delete(channelId);
      }
      return;
    }
    if (
      event.application === this.options.stasisAppName &&
      this.isExternalMediaChannelName(event.channel.name)
    ) {
      this.recordEarlyExternalMediaTerminal(
        "StasisEnd",
        event.channel,
        event.timestamp,
        (event as { asterisk_id?: unknown }).asterisk_id,
      );
    }
    // Unknown channel id entirely: an out-of-order or unrelated event.
    // Ignored rather than acted on.
  }

  private async handleHangupRequest(
    event: AriChannelHangupRequestEvent,
  ): Promise<void> {
    this.noteLostCarrierEnd(event);
    const call = this.isExternalMediaChannelName(event.channel.name)
      ? undefined
      : this.calls.get(event.channel.id);
    if (!call) {
      if (event.application !== this.options.stasisAppName) return;
      const inboundChannelId = this.externalMediaOwner(
        event.channel,
        event.timestamp,
        (event as { asterisk_id?: unknown }).asterisk_id,
      );
      if (inboundChannelId) {
        const emCall = this.calls.get(inboundChannelId);
        const verified =
          emCall &&
          this.isVerifiedExternalMediaTerminal(
            emCall,
            event.channel,
            event.timestamp,
            (event as { asterisk_id?: unknown }).asterisk_id,
          );
        if (!verified) {
          this.recordEarlyExternalMediaTerminal(
            "ChannelHangupRequest",
            event.channel,
            event.timestamp,
            (event as { asterisk_id?: unknown }).asterisk_id,
          );
        } else if (this.isExternalMediaAwaitingEstablishment(emCall)) {
          await this.endExternalMediaLeg(
            emCall,
            event.channel.id,
            "ended",
            "ExternalMedia channel received hangup request before media handshake",
          );
        }
        return;
      }
      if (this.isExternalMediaChannelName(event.channel.name)) {
        this.recordEarlyExternalMediaTerminal(
          "ChannelHangupRequest",
          event.channel,
          event.timestamp,
          (event as { asterisk_id?: unknown }).asterisk_id,
        );
      }
      return;
    }
    if (!this.isAboutCaller(call, event)) {
      if (this.hasLeft(call.caller))
        await this.endLeftCall(call, "hangup_request");
      return;
    }
    this.savePendingRecordingEnd(call);
    const carrierEnd = this.carrierEndEvidence(call, event);
    await this.endCall(call, "hangup_request");
    if (carrierEnd) this.emit("call.handoff_carrier_ended", carrierEnd);
  }

  private savePendingRecordingEnd(call: CallState): void {
    if (
      !call.sessionId ||
      (!call.directionalRecording && !call.pairedCaptureId)
    ) {
      return;
    }
    // Media teardown deletes the live call before its first await. Keep
    // only the caller and session needed for a later StasisEnd.
    const { caller } = call;
    const key = `${this.nodeChannelKey(caller)}\u0000${caller.startedAt ?? ""}`;
    const pending: PendingRecordingEnd = {
      sessionId: call.sessionId,
      caller,
      expiresAt: Date.now() + RECORDING_END_GRACE_MS,
      ...(call.pairedCaptureId
        ? { pairedCaptureId: call.pairedCaptureId }
        : { directional: call.directionalRecording! }),
    };
    this.pendingRecordingEnds.delete(key);
    this.pendingRecordingEnds.set(key, pending);
    const now = Date.now();
    for (const [oldKey, old] of this.pendingRecordingEnds) {
      if (
        old.expiresAt > now &&
        this.pendingRecordingEnds.size <= MAX_PENDING_RECORDING_ENDS
      )
        break;
      this.pendingRecordingEnds.delete(oldKey);
      if (old.lastCall) this.useRecordingEnd(old, true);
    }
  }

  /** The callers of this id, name and creation time whose recording still waits
   * for their `StasisEnd`. */
  private pendingRecordingEndsOf(
    event: AriStasisStartEnvelope | AriStasisEndEvent,
  ): PendingRecordingEnd[] {
    const now = Date.now();
    return [...this.pendingRecordingEnds.values()].filter(
      ({ caller, expiresAt }) =>
        expiresAt > now &&
        caller.channelId === event.channel.id &&
        isSameNode(caller, eventNode(event)) &&
        isSameCarrierChannel(caller.channel, event.channel),
    );
  }

  /** Whether this end is that of the caller of `call`, and not of one who had
   * his id and name before or after him. */
  private isAboutCaller(
    { caller }: CallState,
    event:
      | AriStasisEndEvent
      | AriChannelHangupRequestEvent
      | AriChannelDestroyedEnvelope,
  ): boolean {
    return (
      isSameNode(caller, eventNode(event)) &&
      isSameCarrierChannel(caller.channel, event.channel) &&
      !precedesStay(caller, event.timestamp) &&
      !hasNextAt(caller, event.timestamp)
    );
  }

  /** Whether a recording waits for this end, or for one that PBX sent earlier. */
  private noteRecordingEnd(event: AriStasisEndEvent): boolean {
    const { creationtime } = event.channel;
    const endedAt = parseAriTime(event.timestamp);
    if (
      !Number.isFinite(endedAt) ||
      (creationtime !== undefined && !(parseAriTime(creationtime) <= endedAt))
    )
      return false;
    let isNoted = false;
    for (const recording of this.pendingRecordingEndsOf(event)) {
      const { caller, firstEnd = Infinity } = recording;
      if (
        // He was recorded after he entered. Who left by then had the id before.
        endedAt <= parseAriTime(caller.startedAt) ||
        precedesStay(caller, event.timestamp) ||
        endedAt >= firstEnd
      )
        continue;
      recording.firstEnd = endedAt;
      this.useRecordingEnd(recording);
      isNoted = true;
    }
    return isNoted;
  }

  /** Ends this recording with the first end that PBX told, once that is known to
   * be the caller's own. */
  private useRecordingEnd(recording: PendingRecordingEnd, isLast = false): void {
    const { caller, firstEnd, usedEnd = Infinity } = recording;
    if (firstEnd === undefined || firstEnd >= usedEnd) return;
    if (followsStay(caller, firstEnd)) {
      this.cancelLastCall(recording);
      return;
    }
    if (!isLast && !this.isOwnEnd(recording, firstEnd)) {
      if (this.stopped) return;
      recording.lastCall ??= setTimeout(
        () => this.useRecordingEnd(recording, true),
        recording.expiresAt - Date.now(),
      ).unref();
      return;
    }
    this.cancelLastCall(recording);
    recording.usedEnd = firstEnd;
    this.endRecording(recording, firstEnd);
  }

  private cancelLastCall(recording: PendingRecordingEnd): void {
    clearTimeout(recording.lastCall);
    delete recording.lastCall;
  }

  /** Whether the caller of this recording, and not one who had his id and name
   * after him, left at `endedAt`. For a paired recording PBX itself refutes the
   * end of another one. Nothing does for two separate ones, which cannot be ended
   * again. But each lasts as long as his channel at most: what PBX sent while one
   * of them ran was about him. A client that cannot ask who has an id takes whoever
   * has this one and his name for him. */
  private isOwnEnd(
    { caller, directional }: PendingRecordingEnd,
    endedAt: number,
  ): boolean {
    if (caller.channel.creationtime !== undefined) return true;
    const { in: inbound, out: outbound } = directional?.lengths ?? {};
    if (
      !this.ariClient.getChannel ||
      inbound === undefined ||
      outbound === undefined
    )
      return !mayFollowStay(caller, endedAt);
    const lasted = endedAt - parseAriTime(directional!.startedAt);
    return [inbound, outbound].some((ms) => ms !== null && lasted <= ms);
  }

  /** Something was learned of these callers, or of what PBX recorded of them. */
  private recheckRecordingEnds(
    isConcerned: (recording: PendingRecordingEnd) => boolean,
  ): void {
    for (const recording of [...this.pendingRecordingEnds.values()])
      if (isConcerned(recording)) this.useRecordingEnd(recording);
  }

  private isTrustedCarrierReentry(
    previous: Pick<CallState, "caller" | "carrierDestroyedAt">,
    event: AriStasisStartEnvelope,
  ): boolean {
    const { caller, carrierDestroyedAt } = previous;
    if (event.application !== this.options.stasisAppName) return false;
    const rawNode = (event as { asterisk_id?: unknown }).asterisk_id;
    if (rawNode !== undefined && typeof rawNode !== "string") return false;
    if (
      caller.asteriskId !== undefined &&
      (typeof rawNode !== "string" ||
        rawNode.toLowerCase() !== caller.asteriskId)
    ) {
      return false;
    }
    // Without his creation time only PBX, which is asked before anything is done
    // for him, tells whether this is the next caller. In the same millisecond a
    // namesake can be this one again.
    const isUntimedNext =
      !!this.ariClient.getChannel &&
      event.channel.creationtime === undefined &&
      (isEarlier(caller.startedAt, event.timestamp) ||
        (caller.channel.name !== event.channel.name &&
          parseAriTime(caller.startedAt) === parseAriTime(event.timestamp)));
    if (
      isSameCarrierChannel(caller.channel, event.channel) &&
      !isUntimedNext
    ) {
      return false;
    }
    if (event.timestamp !== undefined) {
      if (
        !Number.isFinite(parseAriTime(event.timestamp)) ||
        precedesCarrierCreation(event.channel, event.timestamp)
      ) {
        return false;
      }
    }
    if (isUntimedNext) {
      return (
        carrierDestroyedAt === undefined ||
        parseAriTime(event.timestamp) >= carrierDestroyedAt
      );
    }
    const newCreatedAt = parseAriTime(event.channel.creationtime);
    if (caller.channel.creationtime !== undefined) {
      const oldCreatedAt = parseAriTime(caller.channel.creationtime);
      if (!Number.isFinite(oldCreatedAt) || !Number.isFinite(newCreatedAt)) {
        return false;
      }
      if (
        event.channel.name === caller.channel.name
          ? newCreatedAt <= oldCreatedAt
          : newCreatedAt < oldCreatedAt
      ) {
        return false;
      }
    }
    if (
      carrierDestroyedAt !== undefined &&
      Number.isFinite(newCreatedAt) &&
      newCreatedAt < carrierDestroyedAt
    ) {
      return false;
    }
    return true;
  }

  private canReenterAfterCarrierDestroyed(
    existing: CallState,
    event: AriStasisStartEnvelope,
  ): boolean {
    if (!existing.carrierDestroyed) return false;
    return this.isTrustedCarrierReentry(existing, event);
  }

  private addPendingCarrierRejection(
    channelId: string,
    guard: PendingCarrierRejection,
  ): void {
    let set = this.pendingCarrierRejections.get(channelId);
    if (!set) {
      set = new Set();
      this.pendingCarrierRejections.set(channelId, set);
    }
    set.add(guard);
  }

  private removePendingCarrierRejection(
    channelId: string,
    guard: PendingCarrierRejection,
  ): void {
    const set = this.pendingCarrierRejections.get(channelId);
    if (!set) return;
    set.delete(guard);
    if (set.size === 0) this.pendingCarrierRejections.delete(channelId);
  }

  private isPendingCarrierRejectionReplay(
    event: AriStasisStartEnvelope,
  ): boolean {
    const set = this.pendingCarrierRejections.get(event.channel.id);
    if (!set) return false;
    for (const { refused } of set) {
      if (isReplayOf(refused, event)) return true;
    }
    return false;
  }

  private supersedePendingCarrierRejections(caller: HeldChannel): void {
    const set = this.pendingCarrierRejections.get(caller.channelId);
    if (!set) return;
    for (const entry of set) {
      if (!this.hadIdBefore(caller, entry.refused)) entry.superseded = true;
    }
  }

  private async rejectPreAdmissionCarrierStart(
    refused: HeldChannel,
    reason: "worker_draining" | "missing_dnis" | "stasis_ended",
    destroyedCarrierToEvict?: CallState,
  ): Promise<void> {
    const { channelId } = refused;
    if (!destroyedCarrierToEvict) {
      this.emit("call.rejected", { channelId, reason });
      await this.trackDrainOperation(() => this.hangupRefused(refused));
      return;
    }
    const guard: PendingCarrierRejection = {
      refused,
      superseded: false,
    };
    this.addPendingCarrierRejection(channelId, guard);
    this.heldChannels.add(refused);
    try {
      await this.beginEvictDestroyedCarrierCall(destroyedCarrierToEvict);
      if (this.stopped || guard.superseded) {
        return;
      }
      this.emit("call.rejected", { channelId, reason });
      await this.trackDrainOperation(() =>
        this.hangupRefused(refused, () => guard.superseded),
      );
    } finally {
      this.heldChannels.delete(refused);
      this.removePendingCarrierRejection(channelId, guard);
    }
  }

  private beginEvictDestroyedCarrierCall(existing: CallState): Promise<void> {
    this.savePendingRecordingEnd(existing);
    existing.channelReused = true;
    return this.endCall(existing, "carrier_channel_destroyed");
  }

  private carrierEndEvidence(call: CallState, event: AriStasisEndEvent | AriChannelHangupRequestEvent): PbxCarrierEnded | undefined {
    if (event.application !== this.options.stasisAppName || !call.sessionId || !call.carrierLegId ||
        call.phase !== "media_attached") return;
    const createdAt = parseAriTime(call.carrierChannel.creationtime);
    const endedAt = parseAriTime(event.timestamp);
    if (!Number.isFinite(createdAt) || !Number.isFinite(endedAt) || endedAt < createdAt) return;
    return {
      sessionId: call.sessionId,
      carrierLegId: call.carrierLegId,
      carrierChannelId: call.channelId,
      occurredAt: new Date(endedAt).toISOString(),
    };
  }

  private endRecording(recording: PendingRecordingEnd, endedAt: number): void {
    const { sessionId, pairedCaptureId, caller } = recording;
    const end = new Date(endedAt).toISOString();
    if (!pairedCaptureId) {
      this.emit("call.recording_call_ended", { sessionId, endedAt: end });
      return;
    }
    void this.trackDrainOperation(async () => {
      const isRefuted = await this.publishFinalPairedRecording(
        sessionId,
        caller.channelId,
        pairedCaptureId,
        end,
      );
      if (recording.usedEnd === endedAt)
        recording.isRefuted =
          isRefuted && caller.channel.creationtime === undefined;
    });
  }

  /** Resolves true if PBX has no recording that ended then. */
  private async publishFinalPairedRecording(
    sessionId: string,
    channelId: string,
    captureId: string,
    endedAt: string,
  ): Promise<boolean> {
    if (!this.ariClient.readFinalPairedRecording) return false;
    const signal = AbortSignal.timeout(12_000);
    try {
      let capture: PbxTerminalPairedCapture;
      for (;;) {
        try {
          capture = await this.ariClient.readFinalPairedRecording(
            channelId,
            captureId,
            endedAt,
            signal,
          );
          break;
        } catch (error) {
          if (!(error instanceof AriHttpError) || error.status !== 404)
            throw error;
          // StasisEnd and the provider's atomic sidecar publication are independent.
          await delay(250, undefined, { signal, ref: false });
        }
      }
      const mediaEnd = Date.parse(capture.utcEnd);
      if (
        capture.carrierChannelId !== channelId ||
        capture.captureId !== captureId ||
        capture.stasisEndAt !== endedAt ||
        !Number.isFinite(mediaEnd) ||
        mediaEnd > Date.parse(endedAt) ||
        mediaEnd - Date.parse(capture.utcStart) !== capture.endMs
      )
        throw new Error("pbx_paired_recording_stale");
      this.emit("call.recording_call_ended", {
        sessionId,
        endedAt: capture.utcEnd,
      });
      for (const [channel, bytes] of [
        ["in", capture.inbound],
        ["out", capture.outbound],
      ] as const) {
        this.emit("call.recording_segment_ready", {
          sessionId,
          channel,
          bytes,
          durationMs: capture.endMs,
          recordingStartedAt: capture.utcStart,
          name: captureId,
          pairedCaptureId: captureId,
        });
      }
      return false;
    } catch (error) {
      this.emit("call.recording_segment_failed", {
        sessionId,
        name: captureId,
        reason: "paired_recording_final_unavailable",
      });
      return error instanceof AriHttpError && error.status === 409;
    }
  }

  /** Creates a PBX-clock observation after the media transport's marker.
   * DTMF is also timestamped by ARI, so no worker clock comparison is needed. */
  async observeRecordingNoticeTime(
    sessionId: string,
    carrierLegId: string,
    signal: AbortSignal,
  ): Promise<PbxRecordingNoticeTime> {
    const channelId = this.sessionIdToCall.get(sessionId);
    const call = channelId ? this.calls.get(channelId) : undefined;
    if (
      !call ||
      call.phase !== "media_attached" ||
      call.caller.gone ||
      call.carrierLegId !== carrierLegId ||
      call.pendingNoticeClock ||
      !this.ariClient.setChannelVariable
    )
      throw new Error("pbx_notice_clock_unavailable");
    signal.throwIfAborted();
    if (this.isInDoubt(call.caller)) {
      await this.requireCaller(call, () => false);
      signal.throwIfAborted();
      if (this.calls.get(call.channelId) !== call || call.pendingNoticeClock)
        throw new Error("pbx_notice_clock_unavailable");
    }
    const nonce = randomUUID();
    const timestamp = new Promise<PbxRecordingNoticeTime>((resolve, reject) => {
      call.pendingNoticeClock = { nonce, resolve, reject };
    });
    const abort = () =>
      call.pendingNoticeClock?.reject(new Error("pbx_notice_clock_aborted"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      const [observation] = await Promise.all([
        timestamp,
        (async () =>
          this.ariClient.setChannelVariable!(
            call.channelId,
            RECORDING_NOTICE_CLOCK_VARIABLE,
            nonce,
            signal,
          ))(),
      ]);
      signal.throwIfAborted();
      if (
        this.calls.get(call.channelId) !== call ||
        call.phase !== "media_attached"
      ) {
        throw new Error("pbx_notice_clock_stale");
      }
      return observation;
    } finally {
      delete call.pendingNoticeClock;
      signal.removeEventListener("abort", abort);
    }
  }

  private handleNoticeClock(event: AriChannelVarsetEvent): void {
    const call = this.calls.get(event.channel.id);
    if (
      !call ||
      call.phase !== "media_attached" ||
      !call.carrierLegId ||
      !call.pendingNoticeClock ||
      event.value !== call.pendingNoticeClock.nonce ||
      event.variable !== RECORDING_NOTICE_CLOCK_VARIABLE ||
      event.application !== this.options.stasisAppName ||
      !isSameNode(call, eventNode(event)) ||
      !isSameCarrierChannel(call.carrierChannel, event.channel)
    )
      return;
    const eventTime = parseAriTime(event.timestamp);
    const channelTime = parseAriTime(call.carrierChannel.creationtime);
    if (
      !Number.isFinite(eventTime) ||
      !Number.isFinite(channelTime) ||
      eventTime < channelTime
    ) {
      return;
    }
    call.pendingNoticeClock.resolve({
      carrierChannelId: call.channelId,
      carrierLegId: call.carrierLegId,
      occurredAt: new Date(eventTime).toISOString(),
      ...(typeof event.asterisk_id === "string" && event.asterisk_id
        ? { asteriskId: event.asterisk_id }
        : {}),
    });
  }

  private handleDtmf(event: AriChannelDtmfReceivedEvent): void {
    const call = this.calls.get(event.channel.id);
    if (
      !call ||
      !call.sessionId ||
      call.bridgeLegDestroyed ||
      !isSameNode(call, eventNode(event)) ||
      !isSameChannel(call.carrierChannel, event.channel) ||
      precedesStay(call.caller, event.timestamp) ||
      // Unless PBX confirmed him since.
      (call.caller.claimed && hasNextAt(call.caller, event.timestamp))
    ) {
      // DTMF for a channel this controller never admitted (or has since
      // ended) -- never forwarded.
      return;
    }
    this.emit("call.dtmf", {
      channelId: event.channel.id,
      sessionId: call.sessionId,
      digit: event.digit,
    });

    const eventTime = parseAriTime(event.timestamp);
    const creationTime = parseAriTime(call.carrierChannel.creationtime);
    const durationMs = event.duration_ms;
    if (
      event.application !== this.options.stasisAppName ||
      !isSameCarrierChannel(call.carrierChannel, event.channel) ||
      !Number.isFinite(eventTime) ||
      !Number.isFinite(creationTime) ||
      typeof durationMs !== "number" ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 1 ||
      eventTime - durationMs < creationTime ||
      typeof event.digit !== "string" ||
      !/^[0-9A-E#*]$/.test(event.digit)
    )
      return;

    const occurredAt = new Date(eventTime).toISOString();
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          call.sessionId,
          call.channelId,
          call.carrierChannel.creationtime,
          occurredAt,
          event.digit,
        ]),
      )
      .digest("hex");
    const evidence: PbxCarrierDtmfEvent = {
      sessionId: call.sessionId,
      carrierChannelId: call.channelId,
      ...(call.carrierLegId ? { carrierLegId: call.carrierLegId } : {}),
      ...(typeof event.asterisk_id === "string" && event.asterisk_id
        ? { asteriskId: event.asterisk_id }
        : {}),
      sourceEventId: `asterisk-dtmf:${fingerprint}`,
      occurredAt,
      durationMs,
      digit: event.digit,
    };
    this.emit("call.carrier_dtmf", evidence);
  }

  private addTearingDown(
    map: Map<string, Set<CallState>>,
    key: string,
    call: CallState,
  ): void {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(call);
  }

  private removeTearingDown(
    map: Map<string, Set<CallState>>,
    key: string,
    call: CallState,
  ): void {
    const set = map.get(key);
    if (!set) return;
    set.delete(call);
    if (set.size === 0) map.delete(key);
  }

  private isSessionOwnedByAnotherCall(
    sessionId: string,
    excludingCall: CallState,
  ): boolean {
    const mapped = this.sessionIdToCall.get(sessionId);
    if (mapped === undefined) return false;
    const live = this.calls.get(mapped);
    return live !== undefined && live !== excludingCall;
  }

  private isBridgeOwnedByLiveCall(
    bridgeId: string,
    excludingCall?: CallState,
  ): boolean {
    for (const liveCall of this.calls.values()) {
      if (
        liveCall !== excludingCall &&
        (liveCall.bridgeId === bridgeId ||
          liveCall.pendingBridgeId === bridgeId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** `channel` as `call` knows it. PBX created it after the call. */
  private externalMediaRef(
    call: CallState,
    channelId: string,
    channel = call.externalMediaIdentity,
  ): ExternalMediaRef {
    return {
      channelId,
      channel,
      asteriskId: call.asteriskId,
      aliveAt: call.carrierChannel.creationtime,
    };
  }

  private parkedExternalMediaRef(
    call: CallState,
    channelId: string,
    entry: PendingExternalMediaStart,
  ): ExternalMediaRef {
    return {
      channelId,
      channel: entry.channel,
      asteriskId: entry.asteriskId ?? call.asteriskId,
      aliveAt: entry.timestamp ?? call.carrierChannel.creationtime,
    };
  }

  /** Every ExternalMedia channel a live call holds or parked under this id. */
  private liveExternalMedia(
    channelId: string,
    excludingCall?: CallState,
  ): (ExternalMediaRef & { parked: boolean })[] {
    const held: (ExternalMediaRef & { parked: boolean })[] = [];
    for (const call of this.calls.values()) {
      if (call === excludingCall) continue;
      if (call.externalMediaChannelId === channelId) {
        held.push({ ...this.externalMediaRef(call, channelId), parked: false });
      }
      for (const entry of call.pendingExternalMediaStarts?.get(channelId) ??
        []) {
        held.push({
          ...this.parkedExternalMediaRef(call, channelId, entry),
          parked: true,
        });
      }
    }
    return held;
  }

  private channelIdentity(channel: AriChannel): CarrierChannelIdentity {
    return {
      name: channel.name,
      ...(channel.creationtime !== undefined
        ? { creationtime: channel.creationtime }
        : {}),
    };
  }

  private startedChannelRef(event: AriStasisStartEnvelope): HeldChannel {
    const started: HeldChannel = this.applyKnown({
      channelId: event.channel.id,
      channel: this.channelIdentity(event.channel),
      ...eventNode(event),
      aliveAt: event.timestamp,
      startedAt: event.timestamp,
    });
    if (
      [
        ...this.calls.values(),
        ...this.unnamedMediaRequests().map(({ call }) => call),
      ].some(
        (call) =>
          isSameNode(call, started) &&
          isEarlier(started.aliveAt, call.carrierChannel.creationtime),
      )
    )
      started.late = true;
    return started;
  }

  /** Requests for a media leg whose id PBX has not told yet. */
  private unnamedMediaRequests(): OpenExternalMedia["requests"] {
    return [...this.openExternalMedia.values()].flatMap(
      ({ requests }) => requests,
    );
  }

  /** Every caller known under this id: PBX can give the id of an ended
   * channel to a channel of any kind. */
  private knownCarriers(
    channelId: string,
    excludingCall?: CallState,
  ): ExternalMediaRef[] {
    const calls = [...(this.tearingDownByChannel.get(channelId) ?? [])];
    const live = this.calls.get(channelId);
    if (live) calls.push(live);
    const carriers: ExternalMediaRef[] = calls
      .filter((call) => call !== excludingCall)
      .map((call) => call.caller);
    const now = Date.now();
    for (const ended of this.endedCarrierChannels.values()) {
      if (ended.channelId === channelId && ended.expiresAt > now) {
        carriers.push({
          channelId,
          channel: ended.carrierChannel,
          asteriskId: ended.asteriskId,
        });
      }
    }
    return carriers;
  }

  /** Every other channel known under the id of `media`: callers, legs of live
   * calls, and legs being hung up, which PBX may still hold. */
  private otherHolders(
    media: ExternalMediaRef,
    call: CallState | undefined,
    includeReleases = true,
  ): ExternalMediaRef[] {
    const { channelId } = media;
    const others: ExternalMediaRef[] = [
      ...this.liveExternalMedia(channelId, call),
      ...this.knownCarriers(channelId, call),
    ];
    const now = Date.now();
    for (const release of this.externalMediaReleases) {
      if (
        includeReleases &&
        release.channelId === channelId &&
        release.expiresAt > now
      ) {
        others.push(release);
      }
    }
    return others.filter((other) => isSameNode(other, media));
  }

  /** PBX already gave this id to a later channel, so `media` is gone even if
   * no event said so. Both creation times have to be known: a holder without
   * one can just as well be the older channel. */
  private isExternalMediaIdReused(
    media: ExternalMediaRef,
    call: CallState | undefined,
    includeReleases = true,
  ): boolean {
    return this.otherHolders(media, call, includeReleases).some((other) =>
      isEarlier(media.channel?.creationtime, other.channel?.creationtime),
    );
  }

  /** Neither the response nor PBX told the creation time. The channel's own
   * `StasisStart` may. Otherwise the channel name is all there is. */
  private learnExternalMediaTime(
    media: ExternalMediaRef,
    call: CallState,
  ): void {
    const { channel } = media;
    if (!channel || channel.creationtime !== undefined) return;
    const start = call.pendingExternalMediaStarts
      ?.get(media.channelId)
      ?.find(
        (entry) =>
          entry.channel.creationtime !== undefined &&
          this.isVerifiedExternalMediaStart(call, channel, entry),
      );
    if (start) this.learnCreationTime(channel, start.channel);
  }

  private learnCreationTime(
    identity: CarrierChannelIdentity | undefined,
    observed: CarrierChannelIdentity,
  ): void {
    if (
      identity &&
      identity.creationtime === undefined &&
      observed.creationtime !== undefined
    ) {
      identity.creationtime = observed.creationtime;
    }
  }

  /** A live call's confirmed leg is this very channel. */
  private isLiveExternalMediaLeg(
    media: ExternalMediaRef,
    excludingCall?: CallState,
  ): boolean {
    return this.liveExternalMedia(media.channelId, excludingCall).some(
      (held) =>
        !held.parked &&
        media.channel !== undefined &&
        isSameChannel(held.channel, media.channel),
    );
  }

  /** ARI adds a channel to a bridge by id alone, and the event that ended the
   * leg can be late or lost. So read back which channel holds the id. If PBX
   * cannot be read, the leg counts as current only when no other channel can
   * have been given the id. An answer older than the news about the id proves
   * nothing, and that news holds until PBX refutes it. */
  private async isExternalMediaCurrent(
    media: HeldChannel,
    call: CallState,
  ): Promise<boolean> {
    // A channel created or ended before this one no longer holds the id.
    const isContested = () =>
      this.otherHolders(media, call).some(
        (other) =>
          !isEarlier(
            other.channel?.creationtime,
            media.channel?.creationtime,
          ) && !isEarlier(other.endedAt, earliestEnd(media)),
      ) ||
      [...this.openExternalMedia.values()].some(
        (open) =>
          open.expiresAt > Date.now() &&
          open.requests.some((request) => request.call !== call),
      );
    if (this.ariClient.getChannel) {
      const answer = await this.isChannelPresent([media], media).catch(
        (error: unknown) =>
          error instanceof OvertakenReadbackError ? "overtaken" : "unreadable",
      );
      this.learnExternalMediaTime(media, call);
      if (answer === false) this.setExternalMediaRelease(media, "gone");
      if (answer === "overtaken") return false;
      if (
        answer === "unreadable" &&
        (this.isInDoubt(media) || isContested())
      )
        return false;
    }
    // A leg that ended or is being hung up is not bridged either, and the
    // answer can be older than what this controller learned meanwhile.
    return (
      this.getExternalMediaRelease(media) === undefined &&
      !this.isExternalMediaIdReused(media, call)
    );
  }

  private callWaitingForExternalMedia(
    sessionId: string | undefined,
  ): CallState | undefined {
    const channelId = sessionId
      ? this.sessionIdToCall.get(sessionId)
      : undefined;
    const call = channelId ? this.calls.get(channelId) : undefined;
    return call?.phase === "awaiting_media" &&
      !call.externalMediaChannelId &&
      !call.sessionSuperseded &&
      !call.bridgeLegDestroyed &&
      !call.mediaSetupFailed
      ? call
      : undefined;
  }

  private openExternalMediaRequest(
    sessionId: string,
    call: CallState,
  ): OpenExternalMedia["requests"][number] {
    const now = Date.now();
    const request = { call, lost: false, named: new Map() };
    const open = this.openExternalMedia.get(sessionId) ?? {
      requests: [],
      channels: [],
      expiresAt: 0,
    };
    open.requests.push(request);
    open.expiresAt = now + ENDED_CARRIER_CHANNEL_TTL_MS;
    this.openExternalMedia.delete(sessionId);
    this.openExternalMedia.set(sessionId, open);
    for (const [oldSession, old] of this.openExternalMedia) {
      if (
        old.expiresAt > now &&
        this.openExternalMedia.size <= MAX_ENDED_CARRIER_CHANNELS
      )
        break;
      this.openExternalMedia.delete(oldSession);
    }
    return request;
  }

  /** PBX refused the request, or its response named the channel. */
  private closeExternalMediaRequest(
    sessionId: string,
    request: OpenExternalMedia["requests"][number],
    created?: ExternalMediaRef,
  ): void {
    const open = this.openExternalMedia.get(sessionId);
    if (!open) return;
    open.requests = open.requests.filter((other) => other !== request);
    open.channels = open.channels.filter(
      (seen) =>
        seen.channelId !== created?.channelId ||
        !isSameChannel(created.channel, seen.channel),
    );
    if (open.requests.length === 0) this.openExternalMedia.delete(sessionId);
  }

  /** Remembers a channel that claims a session while one of its requests has
   * not named a channel. A leg some response already named is not a candidate. */
  private noteOpenExternalMedia(
    sessionId: string | undefined,
    seen: OpenExternalMedia["channels"][number],
  ): void {
    const open = sessionId ? this.openExternalMedia.get(sessionId) : undefined;
    if (
      !open ||
      open.expiresAt <= Date.now() ||
      open.channels.length >= MAX_PENDING_EARLY_MEDIA_TERMINAL_CHANNELS ||
      this.getExternalMediaRelease(seen) ||
      this.isLiveExternalMediaLeg(seen) ||
      open.channels.some(
        (other) =>
          other.channelId === seen.channelId &&
          isSameChannel(other.channel, seen.channel),
      ) ||
      !open.requests.some(
        ({ call }) => !this.isContradictoryExternalMediaStartForCall(call, seen),
      )
    ) {
      return;
    }
    open.channels.push(seen);
  }

  /** Hangs up the channel of a request whose response was lost, when no call
   * waits for it any more. The session id alone is no proof: a channel counts
   * only if a lost request can have created it, and one request created one
   * channel. If more channels are left than that, none is hung up. */
  private async reclaimLostExternalMedia(
    sessionId: string | undefined,
  ): Promise<void> {
    const open = sessionId ? this.openExternalMedia.get(sessionId) : undefined;
    if (!sessionId || !open) return;
    const canCreate = (
      request: OpenExternalMedia["requests"][number],
      seen: OpenExternalMedia["channels"][number],
    ) => !this.isContradictoryExternalMediaStartForCall(request.call, seen);
    if (
      open.channels.length === 0 ||
      open.requests.some(
        (request) =>
          !request.lost && open.channels.some((seen) => canCreate(request, seen)),
      )
    ) {
      return;
    }
    const channels = open.channels.sort(
      (a, b) =>
        parseAriTime(a.channel.creationtime) -
        parseAriTime(b.channel.creationtime),
    );
    open.channels = [];
    const lost = open.requests.filter((request) => request.lost).reverse();
    if (lost.length === 0) return;
    // The oldest channel has the fewest requests it can come from. Give each
    // the newest of those: a channel seen later may only fit an older one.
    const unexplained = channels.filter((seen) => {
      const index = lost.findIndex((request) => canCreate(request, seen));
      if (index >= 0) lost.splice(index, 1);
      return index < 0;
    });
    open.requests = open.requests.filter(
      (request) =>
        !request.lost || (unexplained.length === 0 && lost.includes(request)),
    );
    if (open.requests.length === 0) this.openExternalMedia.delete(sessionId);
    for (const seen of channels) {
      if (this.getExternalMediaRelease(seen)) continue;
      if (unexplained.length === 0) {
        await this.discardExternalMedia(seen);
        continue;
      }
      this.emit("call.external_media_cleanup_failed", {
        channelId: seen.channelId,
        ...(seen.channel.creationtime !== undefined
          ? { creationtime: seen.channel.creationtime }
          : {}),
        phase: "attribute",
        attempt: 0,
        exhausted: true,
        error: "more channels claim this session than its lost requests created",
      });
    }
  }

  /** A live call can hold this id for another channel. This is no proof that
   * `media` is gone, only a reason not to act on the id alone. A parked
   * candidate that is `media` itself does not count: only its own call's
   * response can confirm it, and a call that re-entered the same session also
   * parks the channel an earlier call asked for. */
  private isExternalMediaIdHeldByLiveCall(
    media: ExternalMediaRef,
    excludingCall?: CallState,
  ): boolean {
    const carrier = this.calls.get(media.channelId);
    if (carrier && carrier !== excludingCall) return true;
    const createdAt = media.channel?.creationtime;
    return this.liveExternalMedia(media.channelId, excludingCall).some(
      (other) =>
        !(
          other.parked &&
          other.channel &&
          isSameChannel(media.channel, other.channel)
        ) &&
        this.getExternalMediaRelease(other)?.state !== "gone" &&
        !(
          createdAt !== undefined &&
          other.channel &&
          precedesCarrierCreation(
            { name: "", creationtime: createdAt },
            other.channel.creationtime,
          )
        ),
    );
  }

  private recordEarlyExternalMediaTerminal(
    type: "StasisEnd" | "ChannelDestroyed" | "ChannelHangupRequest",
    channel: AriChannel,
    timestamp: string | undefined,
    node: unknown,
  ): void {
    if (node !== undefined && typeof node !== "string") return;
    const identity: CarrierChannelIdentity = {
      name: channel.name,
      ...(channel.creationtime !== undefined
        ? { creationtime: channel.creationtime }
        : {}),
    };
    const normalizedNode =
      typeof node === "string" ? node.toLowerCase() : undefined;
    const entry: EarlyExternalMediaTerminal = {
      type,
      channel: identity,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(normalizedNode !== undefined ? { asteriskId: normalizedNode } : {}),
    };
    for (const call of this.calls.values()) {
      if (call.phase !== "awaiting_media" || call.externalMediaChannelId) {
        continue;
      }
      if (
        normalizedNode !== undefined &&
        call.asteriskId !== undefined &&
        normalizedNode !== call.asteriskId
      ) {
        continue;
      }
      if (precedesCarrierCreation(call.carrierChannel, timestamp)) {
        continue;
      }
      let terminals = call.pendingExternalMediaTerminals;
      if (!terminals) {
        terminals = new Map();
        call.pendingExternalMediaTerminals = terminals;
      }
      let entries = terminals.get(channel.id);
      if (!entries) {
        if (terminals.size >= MAX_PENDING_EARLY_MEDIA_TERMINAL_CHANNELS) {
          const oldest = terminals.keys().next().value;
          if (oldest !== undefined) terminals.delete(oldest);
        }
        entries = [];
        terminals.set(channel.id, entries);
      }
      if (entries.length >= MAX_PENDING_EARLY_MEDIA_TERMINAL_EVENTS) {
        entries.shift();
      }
      entries.push(entry);
    }
  }

  private hasConfirmedEarlyMediaTerminal(
    call: CallState,
    externalMediaChannelId: string,
    externalMediaIdentity: CarrierChannelIdentity,
  ): boolean {
    return (
      call.pendingExternalMediaTerminals
        ?.get(externalMediaChannelId)
        ?.some((entry) =>
          this.endsExternalMedia(call, externalMediaIdentity, entry),
        ) ?? false
    );
  }

  private isContradictoryExternalMediaStartForCall(
    call: CallState,
    candidate: {
      application?: string;
      channel: CarrierChannelIdentity;
      timestamp?: string;
      asteriskId?: string;
    },
  ): boolean {
    if (
      candidate.application !== undefined &&
      candidate.application !== this.options.stasisAppName
    ) {
      return true;
    }
    if (
      candidate.asteriskId !== undefined &&
      call.asteriskId !== undefined &&
      candidate.asteriskId !== call.asteriskId
    ) {
      return true;
    }
    if (
      precedesCarrierCreation(call.carrierChannel, candidate.timestamp) ||
      precedesCarrierCreation(
        call.carrierChannel,
        candidate.channel.creationtime,
      )
    ) {
      return true;
    }
    return false;
  }

  private isVerifiedExternalMediaStart(
    call: CallState,
    expected: CarrierChannelIdentity,
    candidate: {
      application?: string;
      channel: CarrierChannelIdentity;
      timestamp?: string;
      asteriskId?: string;
    },
  ): boolean {
    if (this.isContradictoryExternalMediaStartForCall(call, candidate)) {
      return false;
    }
    if (candidate.channel.name !== expected.name) {
      return false;
    }
    if (
      expected.creationtime !== undefined &&
      candidate.channel.creationtime !== undefined &&
      candidate.channel.creationtime !== expected.creationtime
    ) {
      return false;
    }
    if (precedesCarrierCreation(expected, candidate.timestamp)) {
      return false;
    }
    return true;
  }

  private recordPendingExternalMediaStart(
    call: CallState,
    channelId: string,
    entry: PendingExternalMediaStart,
  ): void {
    let pending = call.pendingExternalMediaStarts;
    if (!pending) {
      pending = new Map();
      call.pendingExternalMediaStarts = pending;
    }
    let entries = pending.get(channelId);
    if (!entries) {
      if (pending.size >= MAX_PENDING_EARLY_MEDIA_TERMINAL_CHANNELS) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      entries = [];
      pending.set(channelId, entries);
    }
    if (entries.length >= MAX_PENDING_EARLY_MEDIA_TERMINAL_EVENTS) {
      entries.shift();
    }
    entries.push(entry);
  }

  private consumeConfirmedEarlyExternalMediaStart(
    call: CallState,
    externalMediaChannelId: string,
    externalMediaIdentity: CarrierChannelIdentity,
  ): boolean {
    const entries = call.pendingExternalMediaStarts?.get(
      externalMediaChannelId,
    );
    call.pendingExternalMediaStarts?.delete(externalMediaChannelId);
    const confirmed = entries?.filter((entry) =>
      this.isVerifiedExternalMediaStart(call, externalMediaIdentity, entry),
    );
    if (!confirmed?.length) return false;
    this.learnCreationTime(externalMediaIdentity, confirmed.at(-1)!.channel);
    return true;
  }

  /** Takes every parked candidate off the call and claims its hangup, before
   * the caller's first `await`. Candidates with one id need one hangup. */
  private claimPendingExternalMedia(call: CallState): ExternalMediaRef[][] {
    const claimed: ExternalMediaRef[][] = [];
    for (const [channelId, entries] of call.pendingExternalMediaStarts ?? []) {
      const refs = entries
        .map((entry) => this.parkedExternalMediaRef(call, channelId, entry))
        .filter(
          (ref) =>
            // The candidate can be another call's confirmed leg.
            !this.isLiveExternalMediaLeg(ref, call) &&
            this.claimExternalMediaRelease(ref),
        );
      if (refs.length > 0) claimed.push(refs);
    }
    call.pendingExternalMediaStarts = undefined;
    return claimed;
  }

  private async hangupPendingExternalMedia(
    call: CallState,
    shouldEmitRejected?: () => boolean,
  ): Promise<void> {
    for (const refs of this.claimPendingExternalMedia(call)) {
      if (shouldEmitRejected?.()) {
        this.emit("call.rejected", {
          channelId: refs[0]!.channelId,
          reason: "stale_external_media_correlation",
        });
      }
      await this.releaseExternalMedia(refs, call);
    }
  }

  private async endCall(call: CallState, reason: string): Promise<void> {
    if (this.calls.get(call.channelId) !== call) return;
    const hadSessionOwnership =
      call.sessionId !== undefined &&
      !call.sessionSuperseded &&
      !this.isSessionOwnedByAnotherCall(call.sessionId, call);
    await this.trackDrainOperation(() => this.teardownCall(call));
    const ownsSessionAfterTeardown =
      hadSessionOwnership &&
      call.sessionId !== undefined &&
      !call.sessionSuperseded &&
      !this.isSessionOwnedByAnotherCall(call.sessionId, call);
    this.emit("call.ended", {
      channelId: call.channelId,
      ...(ownsSessionAfterTeardown ? { sessionId: call.sessionId } : {}),
      reason,
    });
  }

  private endedCarrierChannelKey(
    channelId: string,
    carrierChannel: CarrierChannelIdentity,
  ): string {
    return `${channelId}\u0000${carrierChannel.name}\u0000${carrierChannel.creationtime ?? ""}`;
  }

  /** Two PBX can each have a channel of this id, name and creation time. */
  private nodeChannelKey({
    channelId,
    channel,
    asteriskId,
  }: ChannelNews): string {
    return `${asteriskId ?? ""}\u0000${this.endedCarrierChannelKey(channelId, channel)}`;
  }

  private recordEndedCarrierChannel(call: CallState): void {
    if (call.carrierChannel.creationtime === undefined) return;
    const now = Date.now();
    for (const [key, entry] of this.endedCarrierChannels) {
      if (entry.expiresAt <= now) {
        this.endedCarrierChannels.delete(key);
      } else {
        break;
      }
    }
    const key = this.endedCarrierChannelKey(
      call.channelId,
      call.carrierChannel,
    );
    this.endedCarrierChannels.delete(key);
    this.endedCarrierChannels.set(key, {
      channelId: call.channelId,
      carrierChannel: call.carrierChannel,
      ...(call.asteriskId !== undefined ? { asteriskId: call.asteriskId } : {}),
      expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
    });
    while (this.endedCarrierChannels.size > MAX_ENDED_CARRIER_CHANNELS) {
      const oldest = this.endedCarrierChannels.keys().next().value;
      if (oldest === undefined) break;
      this.endedCarrierChannels.delete(oldest);
    }
  }

  private isEndedCarrierChannelReplay(event: AriStasisStartEnvelope): boolean {
    const sentAt = parseAriTime(event.timestamp);
    if (
      this.answeredUnder(event.channel.id).some(
        ({ servedAt, ...served }) =>
          sentAt <= parseAriTime(servedAt) &&
          isSameNode(served, eventNode(event)) &&
          isSameChannel(served.channel, event.channel),
      )
    )
      return true;
    if (event.channel.creationtime === undefined) return false;
    const key = this.endedCarrierChannelKey(event.channel.id, event.channel);
    const ended = this.endedCarrierChannels.get(key);
    if (!ended) return false;
    if (ended.expiresAt <= Date.now()) {
      this.endedCarrierChannels.delete(key);
      return false;
    }
    return isSameNode(ended, eventNode(event));
  }

  /** What the `StasisStart` of this caller began is over, or it began nothing.
   * `endedCarrierChannels` tells a replay by the creation time alone; without
   * one, the time at which PBX sent it does. `servedAt`: his call hangs him up,
   * so a replay is ignored. `refusedAt`: he had none, so each replay does it. */
  private recordOver(
    caller: HeldChannel,
    at: "servedAt" | "refusedAt",
  ): void {
    this.noteStasis("StasisStart", caller);
    if (caller.aliveAt === undefined) return;
    const told = this.recordAnswer(caller, false)!;
    told[at] = latest(told[at], caller.aliveAt);
  }

  private recordDestroyedCarrierChannel(call: CallState): void {
    if (!call.carrierDestroyed) return;
    const now = Date.now();
    for (const [key, entry] of this.destroyedCarrierChannels) {
      if (entry.expiresAt <= now) {
        this.destroyedCarrierChannels.delete(key);
      } else {
        break;
      }
    }
    this.destroyedCarrierChannels.delete(call.channelId);
    this.destroyedCarrierChannels.set(call.channelId, {
      caller: call.caller,
      ...(call.carrierDestroyedAt !== undefined
        ? { carrierDestroyedAt: call.carrierDestroyedAt }
        : {}),
      expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
    });
    while (this.destroyedCarrierChannels.size > MAX_ENDED_CARRIER_CHANNELS) {
      const oldest = this.destroyedCarrierChannels.keys().next().value;
      if (oldest === undefined) break;
      this.destroyedCarrierChannels.delete(oldest);
    }
  }

  private isUntrustedReentryAfterDestroyedCarrier(
    event: AriStasisStartEnvelope,
  ): boolean {
    const destroyed = this.destroyedCarrierChannels.get(event.channel.id);
    if (!destroyed) return false;
    if (destroyed.expiresAt <= Date.now()) {
      this.destroyedCarrierChannels.delete(event.channel.id);
      return false;
    }
    return !this.isTrustedCarrierReentry(destroyed, event);
  }

  /** Whether a record and a channel can be the same leg. A record or an event
   * without a creation time still says when the leg ended, and no leg ends
   * before PBX created it. */
  private isReleaseOf(
    release: ExternalMediaRelease,
    media: ExternalMediaRef,
  ): boolean {
    return (
      release.channelId === media.channelId &&
      release.expiresAt > Date.now() &&
      isSameNode(release, media) &&
      media.channel !== undefined &&
      isSameChannel(release.channel, media.channel) &&
      !isEarlier(release.endedAt, earliestEnd(media)) &&
      !isEarlier(media.endedAt, earliestEnd(release))
    );
  }

  /** The record of this channel, or one made under its name while nobody knew
   * its creation time. A record that knows it says nothing about a channel
   * whose own is unknown: PBX has to be read first. */
  private getExternalMediaRelease(
    media: ExternalMediaRef,
  ): ExternalMediaRelease | undefined {
    const createdAt = media.channel?.creationtime;
    const records = [...this.externalMediaReleases].filter((release) =>
      this.isReleaseOf(release, media),
    );
    return (
      records.find((release) => release.channel?.creationtime === createdAt) ??
      records.find((release) => release.channel?.creationtime === undefined)
    );
  }

  private setExternalMediaRelease(
    media: ExternalMediaRef,
    state: ExternalMediaRelease["state"],
  ): void {
    const previous = this.getExternalMediaRelease(media);
    if (
      // A channel PBX already destroyed never comes back.
      previous?.state === "gone" ||
      // The cleanup that owns the hangup goes on.
      (state === "ended" && previous?.state === "releasing")
    ) {
      return;
    }
    if (
      previous &&
      previous.channel?.creationtime === media.channel?.creationtime
    ) {
      this.externalMediaReleases.delete(previous);
    }
    const now = Date.now();
    this.externalMediaReleases.add({
      channelId: media.channelId,
      channel: media.channel,
      asteriskId: media.asteriskId ?? previous?.asteriskId,
      aliveAt: media.aliveAt ?? previous?.aliveAt,
      endedAt: media.endedAt ?? previous?.endedAt,
      state,
      expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
    });
    for (const release of this.externalMediaReleases) {
      if (
        release.expiresAt > now &&
        this.externalMediaReleases.size <= MAX_ENDED_CARRIER_CHANNELS
      )
        break;
      this.externalMediaReleases.delete(release);
    }
  }

  /** Synchronous, so two cleanups never both hang up the same channel. */
  private claimExternalMediaRelease(media: ExternalMediaRef): boolean {
    if (this.toldLost(media) === true)
      this.setExternalMediaRelease(media, "gone");
    const state = this.getExternalMediaRelease(media)?.state;
    if (state !== undefined && state !== "ended") return false;
    this.setExternalMediaRelease(media, "releasing");
    return true;
  }

  /** A channel claimed without its creation time was read back. Another
   * cleanup, which knows the time, may already be hanging it up. */
  private confirmExternalMediaClaim(media: ExternalMediaRef): boolean {
    const releases = [...this.externalMediaReleases];
    const own = releases.find((release) => release.channel === media.channel);
    const claimedElsewhere = releases.some(
      (release) =>
        release !== own &&
        release.state !== "ended" &&
        this.isReleaseOf(release, media),
    );
    if (claimedElsewhere && own) this.externalMediaReleases.delete(own);
    return !claimedElsewhere;
  }

  private async discardExternalMedia(
    media: ExternalMediaRef,
    excludingCall?: CallState,
  ): Promise<void> {
    // That call hangs up its own leg when it ends.
    if (this.isLiveExternalMediaLeg(media, excludingCall)) return;
    if (!this.claimExternalMediaRelease(media)) return;
    await this.releaseExternalMedia([media], excludingCall);
  }

  /** Hangs up a claimed channel. `refs` are the identities this call saw
   * under one id. PBX may have given that id to a later channel, and the event
   * that says so can be late or lost with the ARI socket, so every request is
   * preceded by reading back which channel holds the id. Returns `claimed`
   * when another cleanup already hangs the channel up. */
  private async releaseExternalMedia(
    refs: ExternalMediaRef[],
    excludingCall?: CallState,
  ): Promise<"hung_up" | "absent" | "failed" | "claimed"> {
    const { channelId, channel } = refs.at(-1)!;
    const settle = (state: "gone" | "failed") => {
      for (const ref of refs) this.setExternalMediaRelease(ref, state);
    };
    const canVerify =
      !!this.ariClient.getChannel && refs.every((ref) => ref.channel);
    const isGone = () =>
      refs.every(
        (ref) =>
          this.getExternalMediaRelease(ref)?.state === "gone" ||
          this.isExternalMediaIdReused(ref, excludingCall, false) ||
          (!canVerify &&
            this.isExternalMediaIdHeldByLiveCall(ref, excludingCall)),
      );
    let confirmed = refs.some(
      (ref) => ref.channel?.creationtime !== undefined,
    );
    for (let attempt = 1; ; attempt++) {
      let phase: "verify" | "hangup" = "verify";
      const settled = () => {
        if (isGone()) return "absent";
        return confirmed ||
          refs.some((ref) => this.confirmExternalMediaClaim(ref))
          ? undefined
          : "claimed";
      };
      const act = async () => {
        const outcome = settled();
        if (outcome) return outcome;
        confirmed = true;
        const underWay = this.hangupUnderWay(channelId);
        if (underWay) {
          // Who has the id afterwards is to be asked again.
          await underWay;
          return "ask_again";
        }
        phase = "hangup";
        await this.requestHangup(refs);
        return "hung_up";
      };
      try {
        const outcome =
          canVerify && !isGone()
            ? (await this.isChannelPresent(refs, undefined, act, settled)) ||
              "absent"
            : await act();
        if (outcome === "ask_again") {
          attempt -= 1;
          continue;
        }
        if (outcome !== "claimed") settle("gone");
        return outcome;
      } catch (err) {
        const status = err instanceof AriHttpError ? err.status : undefined;
        if (status === 404) {
          settle("gone");
          return "absent";
        }
        const exhausted =
          attempt >= MAX_EXTERNAL_MEDIA_HANGUP_ATTEMPTS ||
          this.stopped ||
          !canVerify;
        if (exhausted) settle("failed");
        this.emit("call.external_media_cleanup_failed", {
          channelId,
          ...(channel?.creationtime !== undefined
            ? { creationtime: channel.creationtime }
            : {}),
          phase,
          attempt,
          exhausted,
          ...(status !== undefined ? { status } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
        if (exhausted) return "failed";
      }
    }
  }

  /** Reads back whether one of `refs`, which have one id, holds it now, and
   * learns its creation time. Rejects when PBX cannot tell. News about the id
   * can overtake the answer, which is then too old to rely on: ask again. What
   * a confirmation settles is settled on `held` at once, so that later news
   * stays. `act` is called in the very step in which the answer is judged. What
   * is asked by id has to be sent there: in any later step the controller can
   * know already that another channel has the id. `settled` tells if nothing is
   * left to ask: an answer that is too old still told the creation time. */
  private async isChannelPresent<T = true>(
    refs: ExternalMediaRef[],
    held?: HeldChannel,
    act: () => T | Promise<T> = () => true as T,
    settled: () => T | undefined = () => undefined,
  ): Promise<T | false> {
    const { channelId } = refs[0]!;
    const signal = AbortSignal.timeout(CHANNEL_VERIFY_TIMEOUT_MS);
    for (let attempt = 1; ; attempt++) {
      const isLast = attempt >= MAX_CHANNEL_READBACKS || signal.aborted;
      const gaps = this.eventGaps;
      const known = this.knownUnder(channelId).filter((ref) =>
        isSameNode(ref, refs[0]!),
      );
      const notes = this.stasisNotesOf(refs[0]!);
      const readback = { refs, overtaken: false, outdated: false };
      this.openReadbacks.add(readback);
      const noteHolder = this.beforeAsking(refs[0]!);
      let observed: AriChannel;
      try {
        observed = await this.ariClient.getChannel!(channelId, signal);
      } catch (error) {
        if (error instanceof AriHttpError && error.status === 404) {
          this.noteAnswer(refs, known);
          return false;
        }
        if (!held || isLast || signal.aborted) throw error;
        continue;
      } finally {
        this.openReadbacks.delete(readback);
      }
      noteHolder(observed);
      this.noteAnswer(refs, known, observed, notes);
      const isCurrent =
        !readback.overtaken && !readback.outdated && gaps === this.eventGaps;
      for (const told of isCurrent ? this.answeredUnder(channelId) : []) {
        if (isSameNode(told, refs[0]!) && isSameChannel(told.channel, observed))
          delete told.hangupAskedAt;
      }
      const same = refs.filter(
        (ref) =>
          canBeSame(ref, { channelId, channel: observed }) &&
          (observed.creationtime !== undefined ||
            !(this.isNamesakeAnswer(held) || this.hasLaterNamesake(ref))),
      );
      if (held && same.length > 0 && observed.creationtime !== undefined)
        held.isTimeAnswered = true;
      for (const ref of same) this.learnCreationTime(ref.channel, observed);
      if (same.length === 0) {
        if (held) held.claimed = true;
        this.noteChannelNews(observed, refs[0]!);
        return false;
      }
      // This answer is older than what told that, or PBX is still ending it.
      if (
        held?.gone ||
        this.toldLost({ ...refs[0]!, channel: observed }) === true
      )
        return false;
      if (isCurrent) {
        // Whoever else was known under this id lost it.
        this.noteChannelNews(observed, refs[0]!);
        for (const told of this.answeredUnder(channelId)) {
          if (isSameChannel(told.channel, observed)) delete told.end;
        }
        if (held) this.settleDoubt(held);
        return act();
      }
      const outcome = settled();
      if (outcome !== undefined) return outcome;
      // If the ARI socket went down or opened again meanwhile, the event that
      // would refute this answer can be lost. One that named him again can have
      // been about the next one. Ask once more within the same time limit: PBX
      // did answer, so this look is not one of those that failed.
      if (!readback.overtaken) attempt -= 1;
      else if (isLast) throw new OvertakenReadbackError();
    }
  }

  /** Whether an answer that gives the name of `held`, but no creation time, is
   * about the next one: PBX created another one since, or it told that time of
   * `held` when it was asked, and then an event named one who can be the next. */
  private isNamesakeAnswer(held: ExternalMediaRef | undefined): boolean {
    const { hasNext, isTimeAnswered, claimed, renamed }: Partial<HeldChannel> =
      (held as HeldChannel | undefined) ?? {};
    return !!hasNext || (!!isTimeAnswered && (!!claimed || !!renamed));
  }

  /** To be called before PBX is asked who has this id. What it returns notes the
   * answer, however old that is when it comes: whoever PBX names had the id after
   * all that was known before, and whoever had it earlier had left when PBX
   * created that one. Not one promise around both: each one more lets news in
   * between the answer and what is done with it. */
  private beforeAsking({
    channelId,
    asteriskId,
  }: Pick<ExternalMediaRef, "channelId" | "asteriskId">): (
    holder: AriChannel,
  ) => void {
    const known = this.untimedUnder({ channelId, asteriskId }).map(
      (held) => [held, Math.max(...(held.laterStarts ?? []))] as const,
    );
    return (holder) => {
      const channel = this.channelIdentity(holder);
      for (const [held, lastStart] of known) {
        // The name alone does not tell him from the next one.
        if (
          channel.creationtime === undefined ||
          !canBeSame(asAnswered(held), { channelId, channel })
        )
          continue;
        held.confirmedAt = Math.max(lastStart, held.confirmedAt ?? -Infinity);
        held.laterStarts = (held.laterStarts ?? []).filter(
          (at) => at > lastStart,
        );
      }
      this.noteNextHolder({ channelId, channel, asteriskId }, false);
    };
  }

  /** The callers and other held channels under this id whose events do not tell
   * the creation time, with those whose recording waits for its end. */
  private untimedUnder(
    asked: Pick<ExternalMediaRef, "channelId" | "asteriskId">,
  ): HeldChannel[] {
    const recorded = [...this.pendingRecordingEnds.values()];
    return [
      ...new Set([
        ...this.heldUnder(asked.channelId),
        ...recorded.map(({ caller }) => caller),
      ]),
    ].filter(
      (held) =>
        held.channelId === asked.channelId &&
        held.channel.creationtime === undefined &&
        isSameNode(held, asked),
    );
  }

  /** Callers and other held channels known under this id. */
  private heldUnder(channelId: string): HeldChannel[] {
    const calls = [...(this.tearingDownByChannel.get(channelId) ?? [])];
    const live = this.calls.get(channelId);
    if (live) calls.push(live);
    return [
      ...calls.map((call) => call.caller),
      ...this.heldChannels,
      ...this.endedTaps(),
      ...this.leftHeld(),
    ].filter((held) => held.channelId === channelId);
  }

  private leftHeld(): HeldChannel[] {
    const now = Date.now();
    return [...this.leftChannels].flatMap(({ held, expiresAt }) =>
      expiresAt > now ? held : [],
    );
  }

  /** The media legs of the live calls under this id. */
  private legsUnder(channelId: string): HeldChannel[] {
    return [...this.calls.values()].flatMap(({ externalMediaLeg: leg }) =>
      leg?.channelId === channelId ? leg : [],
    );
  }

  /** What PBX answered about the channels under this id. */
  private answeredUnder(channelId: string): AnsweredChannel[] {
    const under: AnsweredChannel[] = [];
    for (const answered of this.answeredChannels.values())
      if (answered.channelId === channelId) under.push(answered);
    return under;
  }

  /** Every channel known under this id, wherever it is kept. */
  private knownUnder(channelId: string): ExternalMediaRef[] {
    return [
      ...this.heldUnder(channelId),
      ...this.knownCarriers(channelId),
      ...this.legsUnder(channelId),
      ...this.liveExternalMedia(channelId),
      ...this.externalMediaReleases,
      ...this.answeredUnder(channelId),
      ...[...this.hangups].map(({ ref }) => ref),
      ...this.namedMeanwhile(),
    ].filter((ref) => ref.channelId === channelId);
  }

  /** What events named before PBX answered a media request. */
  private namedMeanwhile(): ExternalMediaRef[] {
    return this.unnamedMediaRequests().flatMap(({ named }) =>
      [...named.values()].map(({ timestamp, ...ref }) => ({
        ...ref,
        endedAt: timestamp,
      })),
    );
  }

  /** A live call has, or gets, this id on another node, or the PBX that is asked
   * turned out to be another node. A request by this id would not reach `held`,
   * but whoever has the id there. */
  private isOnOtherNode(held: HeldChannel): boolean {
    const { channelId } = held;
    const caller = this.calls.get(channelId)?.caller;
    const confirmed = this.answeredUnder(channelId).filter(
      (answered) => answered.confirmed,
    );
    if (confirmed.some((answered) => isSameNode(answered, held))) return false;
    return (
      [
        ...(caller ? [caller] : []),
        ...this.liveExternalMedia(channelId),
        ...this.namedMeanwhile(),
      ].some(
        (other) =>
          other.channelId === channelId &&
          !isSameNode(other, held) &&
          // Named in an answer about a channel of that node.
          !isSameChannel(other.channel, held.channel) &&
          this.toldLost(other) !== true,
      ) ||
      confirmed.length > 0
    );
  }

  /** PBX answered that `holder`, or nobody, has the id of `asked`. Two channels
   * never have one id at a time, and a channel never gets its id back. So every
   * other one that was `known` before PBX was asked is gone for good, whoever
   * asked: setup and cleanup ask separately, their answers can come in another
   * order than PBX gave them, and either can start after this one. */
  private noteAnswer(
    asked: ExternalMediaRef[],
    known: ExternalMediaRef[],
    holder?: AriChannel,
    notes: StasisNote[] = [],
  ): void {
    const { channelId, asteriskId } = asked[0]!;
    if (holder) {
      const channel = this.channelIdentity(holder);
      // Another one can be on another node than those that were asked about.
      const isAsked = asked.some((ref) =>
        canBeSame(ref, { channelId, channel }),
      );
      const told = this.recordAnswer(
        { channelId, asteriskId, channel },
        false,
        isAsked,
      );
      if (told && !isAsked) {
        const others = notes.filter(
          (note) => !canBeSame(note, { channelId, channel }),
        );
        told.namedAfter = Math.max(...others.map(({ at }) => at));
      }
    }
    this.noteLost(
      asked,
      known.filter(
        (ref) =>
          !holder ||
          !canBeSame(ref, { channelId, channel: holder }) ||
          (holder.creationtime === undefined && this.isNamesakeAnswer(ref)),
      ),
    );
  }

  /** `lost` no longer have the id of `asked`, which are the channels that PBX
   * was asked about or asked to hang up. */
  private noteLost(asked: ExternalMediaRef[], lost: ExternalMediaRef[]): void {
    const { channelId } = asked[0]!;
    for (const ref of lost) {
      this.overtakeReadbacks(channelId, (about) => canBeSame(about, ref));
      this.recordAnswer(ref, true);
    }
    for (const release of [...this.externalMediaReleases]) {
      if (release.channelId === channelId && this.toldLost(release) === true)
        this.setExternalMediaRelease(release, "gone");
    }
    for (const held of [
      ...this.heldUnder(channelId),
      ...this.legsUnder(channelId),
    ]) {
      const isLost = !held.gone && this.toldLost(held);
      if (!isLost) continue;
      held[isLost === true ? "gone" : "claimed"] = true;
      held.onNews?.();
      if (isLost !== true) continue;
      // Whoever asked about this very channel goes on from the answer.
      if (
        asked.some(
          (ref) => canBeSame(ref, held) && ref.startedAt === held.startedAt,
        )
      )
        continue;
      for (const call of this.calls.values()) {
        if (call.externalMediaLeg === held) void this.endLostMediaLeg(call);
        // Until the caller is bridged, the setup asks.
        else if (
          call.caller === held &&
          call.phase !== "admitting" &&
          call.phase !== "bridging"
        )
          void this.endLostCall(call);
      }
    }
  }

  private recordAnswer(
    { startedAt, channelId, channel, asteriskId }: ExternalMediaRef,
    lost: boolean,
    confirmed = false,
  ): AnsweredChannel | undefined {
    if (!channel) return undefined;
    const now = Date.now();
    const key = this.nodeChannelKey({ channelId, channel, asteriskId });
    const earlier = this.answeredChannels.get(key);
    const answered: AnsweredChannel = {
      ...earlier,
      channelId,
      channel: { ...channel },
      asteriskId,
      // Final: an answer that names it again is older.
      lost: lost || earlier?.lost === true,
      confirmed: confirmed || earlier?.confirmed === true,
      expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
    };
    if (lost) {
      answered.lostBy = latest(startedAt, earlier?.lostBy);
      delete answered.namedAfter;
    }
    this.answeredChannels.delete(key);
    this.answeredChannels.set(key, answered);
    for (const [oldKey, { expiresAt }] of this.answeredChannels) {
      if (
        expiresAt > now &&
        this.answeredChannels.size <= MAX_ENDED_CARRIER_CHANNELS
      )
        break;
      this.answeredChannels.delete(oldKey);
    }
    return answered;
  }

  /** Not only on those that are held: the end of a channel can be told before
   * its `StasisStart`, or after everything that held it. */
  private recordEnd(
    ref: ExternalMediaRef,
    end: NonNullable<AnsweredChannel["end"]>,
    timestamp?: string,
    isRequest = false,
  ): void {
    // Whoever hears of this channel only now, or again, must not take it for
    // one that is still there. Without a creation time it can be another one.
    const told = this.recordAnswer(
      ref,
      end === "destroyed" && ref.channel?.creationtime !== undefined,
    );
    if (!told) return;
    if (told.end !== "destroyed") told.end = end;
    if (!isEarlier(timestamp, told.endedAt)) told.endedAt = timestamp;
    const at = isRequest
      ? "hangupAskedAt"
      : end === "destroyed"
        ? "destroyedAt"
        : "leftAt";
    told[at] = latest(told[at], timestamp);
  }

  /** Whether PBX told that this channel no longer has its id. `maybe`: it told
   * that of one with this name, and the creation time of this one is unknown. */
  private toldLost(
    ref: ExternalMediaRef & Pick<HeldChannel, "answeredTime">,
  ): boolean | "maybe" {
    const lost = this.answeredUnder(ref.channelId).filter(
      (answered) =>
        answered.lost &&
        isSameNode(answered, ref) &&
        answered.channel.name === ref.channel?.name,
    );
    const createdAt = asAnswered(ref).channel?.creationtime;
    const since = createdAt ?? ref.startedAt;
    if (
      lost.some(({ channel, lostBy }) =>
        channel.creationtime === undefined
          ? since === undefined ||
            isEarlier(since, lostBy) ||
            // The events of this one do tell when it was created.
            (parseAriTime(since) === parseAriTime(lostBy) &&
              ref.channel?.creationtime === undefined)
          : channel.creationtime === createdAt,
      )
    )
      return true;
    return lost.length > 0 && createdAt === undefined ? "maybe" : false;
  }

  /** What is known about an id holds for a channel that this controller hears
   * of only later. */
  private applyKnown(held: HeldChannel): HeldChannel {
    const lost = this.toldLost(held);
    this.noteNext(held);
    if (lost === true) {
      held.gone = true;
    } else if (
      lost === "maybe" ||
      this.knownUnder(held.channelId).some(
        (other) =>
          this.canHaveIdOf(other, held) &&
          // One without a creation time that lost the id can be the older one.
          (other.channel?.creationtime !== undefined ||
            this.toldLost(other) !== true),
      ) ||
      this.hasNextKnown(held, true)
    ) {
      held.claimed = true;
    }
    for (const told of this.answeredUnder(held.channelId)) {
      if (!isSameNode(told, held) || !canBeSame(told, held)) continue;
      const { end, endedAt, channel, refusedAt } = told;
      for (const [type, timestamp] of [
        ["StasisEnd", told.leftAt],
        ["ChannelHangupRequest", told.hangupAskedAt],
        ["ChannelDestroyed", told.destroyedAt],
      ] as const) {
        if (parseAriTime(held.aliveAt) <= parseAriTime(timestamp))
          this.noteToldEnd(held, { type, channel, timestamp }, true, true);
      }
      if (
        isEarlier(held.aliveAt, refusedAt) ||
        (isSameCarrierChannel(channel, held.channel) &&
          parseAriTime(held.aliveAt) === parseAriTime(refusedAt))
      ) {
        (held.toldEnds ??= []).push({
          creationtime: channel.creationtime,
          timestamp: refusedAt,
          isFinal: true,
          isToldFirst: true,
        });
      }
      if (
        !end ||
        // That was an earlier channel. One that left can enter Stasis again, but
        // one that is destroyed cannot.
        isEarlier(
          endedAt,
          end === "destroyed" ? earliestEnd(held) : held.channel.creationtime,
        )
      )
        continue;
      held.endUnanswered = true;
      if (end === "destroyed") held.claimed = true;
    }
    for (const left of this.heldUnder(held.channelId)) {
      if (!isSameNode(left, held) || !isSameChannel(left.channel, held.channel))
        continue;
      if (left.claimed) held.claimed = true;
      if (left.eventsMissed) held.eventsMissed = true;
      // This is his StasisStart once more, and not that of the next one.
      if (left.isTimeAnswered && left.startedAt === held.startedAt)
        held.isTimeAnswered = true;
    }
    return held;
  }

  /** Whether PBX told of a channel that it created after `held` entered Stasis,
   * or of one of another name after his end, before it confirmed `held`. */
  private noteNext(held: HeldChannel): void {
    if (held.answeredTime !== undefined) return;
    const notes = this.stasisNotesOf(held);
    if (
      [...this.knownUnder(held.channelId), ...notes].some(
        (other) =>
          other.channel?.creationtime !== undefined && isNextOf(held, other),
      ) ||
      notes.some(
        (end) =>
          isEnd(end) &&
          canBeSame(held, end) &&
          !isEarlier(end.startedAt, held.startedAt) &&
          notes.some(
            (note) =>
              note.at > end.at && note.channel.name !== held.channel.name,
          ),
      )
    )
      held.hasNext = true;
  }

  /** The answers to questions about this id that are still open can be older
   * than what is known now. */
  private overtakeReadbacks(
    channelId: string,
    isAbout: (asked: ExternalMediaRef) => boolean = () => true,
  ): void {
    for (const readback of this.openReadbacks) {
      if (
        readback.refs.some((ref) => ref.channelId === channelId && isAbout(ref))
      )
        readback.overtaken = true;
    }
  }

  /** This PBX named `channel` as the holder of its id, or announced its end. */
  private noteChannelNews(
    channel: AriChannel,
    { asteriskId }: { asteriskId?: string | undefined },
    event?: AriChannelEvent,
  ): void {
    const { timestamp } = (event ?? {}) as { timestamp?: string };
    const news: ChannelNews = {
      channelId: channel.id,
      channel: this.channelIdentity(channel),
      timestamp,
      asteriskId,
    };
    const ended =
      event?.type === "StasisEnd" ||
      event?.type === "ChannelDestroyed" ||
      event?.type === "ChannelHangupRequest";
    // PBX tells of a channel before that enters Stasis, too. When it told an end
    // is noted below.
    if (event)
      this.noteStasis("ChannelNamed", {
        ...news,
        startedAt:
          (ended ? undefined : timestamp) ?? news.channel.creationtime,
      });
    if (event?.type === "StasisStart")
      this.noteStasis(event.type, { ...news, startedAt: timestamp });
    if (ended && !precedesCarrierCreation(channel, timestamp)) {
      this.noteStasis(event.type, { ...news, startedAt: timestamp });
      this.recordEnd(
        news,
        event.type === "ChannelDestroyed" ? "destroyed" : "leaving",
        timestamp,
        event.type === "ChannelHangupRequest",
      );
    }
    // Without both creation times nothing else tells that this is the next one.
    const isNextStart = (ref: ExternalMediaRef) =>
      event?.type === "StasisStart" &&
      isSameNode(ref, news) &&
      isEarlier(ref.startedAt, timestamp);
    // Nor does this tell whether it named the one whom PBX confirmed.
    const isNamedAgain = (ref: ExternalMediaRef) =>
      !!event &&
      !ended &&
      news.channel.creationtime === undefined &&
      isSameNode(ref, news) &&
      canBeSame(ref, news) &&
      isEarlier(ref.startedAt, timestamp);
    for (const readback of this.openReadbacks) {
      const about = readback.refs.filter(
        (ref) => ref.channelId === channel.id && isSameNode(ref, news),
      );
      const same = about.filter((ref) => canBeSame(ref, news));
      if (
        same.length > 0
          ? same.some(
              (ref) =>
                (ended && !precedesStay(ref, timestamp)) || isNextStart(ref),
            )
          : about.some((ref) => this.isAboutLaterHolder(news, ref))
      ) {
        readback.overtaken = true;
      } else if (about.some(isNamedAgain)) readback.outdated = true;
    }
    for (const { requests } of this.openExternalMedia.values()) {
      for (const { lost, named } of requests) {
        if (lost) continue;
        named.set(this.nodeChannelKey(news), news);
        if (named.size > MAX_ENDED_CARRIER_CHANNELS) {
          named.delete(named.keys().next().value!);
        }
      }
    }
    for (const { externalMediaLeg } of this.calls.values()) {
      if (externalMediaLeg) this.noteMediaLegNews(externalMediaLeg, news);
    }
    this.noteNextHolder(news, event?.type === "StasisStart");
    const call = this.calls.get(channel.id);
    const isInSetup = call?.phase === "admitting" || call?.phase === "bridging";
    for (const held of this.heldUnder(channel.id)) {
      this.noteNext(held);
      // PBX can have given the id away since it confirmed this one. The end of
      // one of his name leaves it to PBX's answer who has the id now.
      if (
        news.channel.creationtime !== undefined &&
        asAnswered(held).channel.creationtime !== undefined &&
        isNextOf(asAnswered(held), news) &&
        !(ended && held.channel.name === channel.name)
      )
        held.hasNext = true;
      if (this.isAboutLaterHolder(news, held) || isNextStart(held)) {
        held.claimed = true;
      } else if (
        ended &&
        isSameNode(held, news) &&
        canBeSame(held, news) &&
        !precedesStay(held, timestamp)
      ) {
        const told = this.noteToldEnd(
          held,
          { ...news, type: event.type },
          event.type === "StasisEnd" && isInSetup,
        );
        if (!this.isOfAnother(held, told)) held.ended = true;
        held.endUnanswered = true;
        if (event.type === "ChannelDestroyed") {
          // Without a creation time this can be about an earlier channel.
          if (isSameCarrierChannel(held.channel, channel)) held.gone = true;
          else held.claimed = true;
        }
      } else {
        if (isNamedAgain(held)) held.renamed = true;
        continue;
      }
      held.onNews?.();
    }
    if (this.ariClient.getChannel)
      this.recheckLiveCalls(news, event, !!call && isNamedAgain(call.caller));
  }

  /** Whoever had this id before the channel that PBX named was gone when PBX
   * created that one, and had left Stasis when somebody entered it later. */
  private noteNextHolder(
    { channelId, channel, timestamp, asteriskId }: ChannelNews,
    isStart: boolean,
  ): void {
    const createdAt = parseAriTime(channel.creationtime);
    const enteredAt = isStart ? parseAriTime(timestamp) : NaN;
    for (const held of this.untimedUnder({ channelId, asteriskId })) {
      const heldAt = Math.max(
        parseAriTime(held.startedAt),
        held.confirmedAt ?? -Infinity,
      );
      if (createdAt > heldAt) {
        held.leftBy = Math.min(createdAt, held.leftBy ?? Infinity);
      } else if (!(enteredAt > heldAt)) {
        continue;
      } else if (channel.name !== held.channel.name) {
        held.leftBy = Math.min(enteredAt, held.leftBy ?? Infinity);
      } else if (Number.isNaN(createdAt)) {
        (held.laterStarts ??= []).push(enteredAt);
      }
    }
    this.recheckRecordingEnds(({ caller }) => caller.channelId === channelId);
  }

  /** Another channel had the id of this one. Unless it is known to be an older
   * one, PBX gave it the id after this one ended. */
  private isAboutLaterHolder(
    { timestamp, ...other }: ChannelNews,
    held: ExternalMediaRef,
  ): boolean {
    return this.canHaveIdOf({ ...other, endedAt: timestamp }, asAnswered(held));
  }

  /** What the `StasisStart` of `held` began is over. PBX can still have the
   * channel then, to be hung up, but nothing is begun for it. The creation time
   * tells whose end it was. If either is unknown, the order in which PBX sent the
   * two events does: whoever has this id and name at the later one is this
   * channel or came after it. But PBX's answer who has the id goes first if both
   * were sent in one millisecond, or if it can refute an end without that time. */
  private hasLeft(held: HeldChannel): boolean {
    const own = asAnswered(held).channel.creationtime;
    return (held.toldEnds ?? []).some((end) => {
      const { creationtime, timestamp, isFinal } = end;
      return (
        hasNextAt(held, timestamp) ||
        (!this.isOfAnother(held, end) &&
          (creationtime === own
            ? !isEarlier(timestamp, held.aliveAt)
            : parseAriTime(held.aliveAt) <= parseAriTime(timestamp) &&
              (creationtime === undefined
                ? isFinal
                : held.answeredTime === null ||
                  isEarlier(held.aliveAt, timestamp))))
      );
    });
  }

  /** Whether PBX told an end since he was held that was his own as far as is
   * known by now. `ended` is what it looked like when that was told. */
  private isToldToEnd(held: HeldChannel): boolean {
    return (held.toldEnds ?? []).some(
      (end) => !end.isToldFirst && !this.isOfAnother(held, end),
    );
  }

  private noteToldEnd(
    held: HeldChannel,
    end: EndOf,
    isFinal: boolean,
    isToldFirst = false,
  ): ToldEnd {
    const told: ToldEnd = {
      creationtime: end.channel.creationtime,
      timestamp: end.timestamp,
      isFinal,
      isToldFirst,
      type: end.type,
      others: this.neighboursOf(held, end.timestamp).map(stayOf),
    };
    (held.toldEnds ??= []).push(told);
    return told;
  }

  /** Kept as long as the next one can still come after the end of this one. */
  private noteStasis(type: StasisNote["type"], stay: Stay): void {
    const { channelId } = stay;
    let noted: StasisNote = {
      ...stayOf(stay),
      type,
      at: parseAriTime(stay.startedAt),
    };
    if (Number.isNaN(noted.at)) return;
    const now = Date.now();
    // PBX can send the same one again, and name one channel any number of times.
    const notes = (this.stasisNotes.get(channelId)?.notes ?? []).filter(
      (note) => {
        if (
          note.type !== type ||
          (note.at !== noted.at && type !== "ChannelNamed") ||
          note.asteriskId !== stay.asteriskId ||
          !isSameCarrierChannel(note.channel, stay.channel)
        )
          return true;
        if (note.at > noted.at) noted = note;
        return false;
      },
    );
    this.stasisNotes.delete(channelId);
    this.stasisNotes.set(channelId, {
      notes: [...notes.slice(1 - MAX_STASIS_NOTES), noted],
      expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
    });
    for (const [oldId, { expiresAt }] of this.stasisNotes) {
      if (
        expiresAt > now &&
        this.stasisNotes.size <= MAX_ENDED_CARRIER_CHANNELS
      )
        break;
      this.stasisNotes.delete(oldId);
    }
  }

  private stasisNotesOf(
    stay: Pick<Stay, "channelId" | "asteriskId">,
  ): StasisNote[] {
    return (this.stasisNotes.get(stay.channelId)?.notes ?? []).filter((note) =>
      isSameNode(note, stay),
    );
  }

  /** If `stay` began at this time: who entered Stasis under its id in the same
   * millisecond, and who did last before. Two can have done that at once. */
  private neighboursOf(
    stay: Stay,
    timestamp: string | undefined,
    known: Stay[] = [],
  ): Stay[] {
    const at = parseAriTime(timestamp);
    if (at !== parseAriTime(stay.startedAt)) return [];
    const others = [
      ...known,
      ...this.heldUnder(stay.channelId),
      ...this.stasisNotesOf(stay).filter(({ type }) => type === "StasisStart"),
    ].filter((other) => isSameNode(other, stay));
    const enteredAt = (other: Stay) => parseAriTime(other.startedAt);
    const lastAt = Math.max(
      ...others.map(enteredAt).filter((entered) => entered < at),
    );
    return others.filter(
      (other) =>
        enteredAt(other) === lastAt ||
        (enteredAt(other) === at &&
          !isSameCarrierChannel(stay.channel, other.channel)),
    );
  }

  /** If PBX sent this end when `stay` began: whose it can be instead. */
  private othersAt(stay: Stay, end: EndOf, known?: Stay[]): Stay[] {
    return this.neighboursOf(stay, end.timestamp, known).filter(
      (other) => fitOfEnd(other, end) > 0 && !this.wasGoneBefore(other, end),
    );
  }

  /** Whether PBX told that `stay` cannot have ended as late as this. One who left
   * Stasis can still be hung up and destroyed later, unless another one had the
   * id in between. */
  private wasGoneBefore(stay: Stay, end: EndOf): boolean {
    const enteredAt = parseAriTime(stay.startedAt);
    const sentAt = parseAriTime(end.timestamp);
    return this.stasisNotesOf(stay).some((note) => {
      const { type, at, channel, startedAt: timestamp } = note;
      if (
        type === "StasisStart" ||
        type === "ChannelNamed" ||
        type === "ChannelHangupRequest" ||
        at < enteredAt ||
        at >= sentAt
      )
        return false;
      const own = { type, channel, timestamp };
      const fit = fitOfEnd(stay, own);
      if (end.type !== "StasisEnd" && type === "StasisEnd" && fit > 0)
        return false;
      // One that only half fits can be that of a caller of whom nothing was told.
      return (
        at > enteredAt || (fit > 1 && this.othersAt(stay, own).length === 0)
      );
    });
  }

  /** Whether this end is that of another one than `held`, as far as anything
   * tells the two apart. Whoever had the id before was gone when PBX created
   * `held`. Otherwise the creation time tells, also the one that PBX answered,
   * or that the events of a channel leave it out always or never. If both fit
   * alike, PBX is asked about `held`: at once, unless he had entered when this
   * was told. */
  private isOfAnother(held: HeldChannel, end: ToldEnd): boolean {
    const { creationtime, timestamp, type, isToldFirst, others } = end;
    if (!type) return false;
    const answered = asAnswered(held);
    const createdAt = parseAriTime(answered.channel.creationtime);
    const at = parseAriTime(timestamp);
    const { name } = held.channel;
    const told: EndOf = {
      type,
      channel: { name, ...(creationtime !== undefined && { creationtime }) },
      timestamp,
    };
    if (fitOfEnd(answered, told) === 0) return true;
    const his = fitOfEnd(held, told);
    return this.othersAt(held, told, others).some((other) => {
      const fit = fitOfEnd(other, told);
      const enteredAt = parseAriTime(other.startedAt);
      if (enteredAt < createdAt && createdAt < at) return false;
      return fit === his ? isToldFirst || his === 1 : fit > his;
    });
  }

  /** Ends the call of a caller who left. A recording ends only with an event that
   * names him as his `StasisStart` did, and that can still come. */
  private async endLeftCall(call: CallState, reason: string): Promise<void> {
    this.savePendingRecordingEnd(call);
    await this.endCall(call, reason);
  }

  /** `canFollow` only raises a doubt that a readback settles. A client that
   * cannot read back needs proof: a later creation time. */
  private canHaveIdOf(
    other: ExternalMediaRef,
    held: ExternalMediaRef,
  ): boolean {
    return (
      canFollow(other, held) &&
      (!!this.ariClient.getChannel ||
        isEarlier(held.channel?.creationtime, earliestEnd(other)))
    );
  }

  /** Not held any more, but the recording of each is still to be read. */
  private endedTaps(): HeldChannel[] {
    return [...this.recordingNameToCall.values()].flatMap(
      ({ endedTap }) => endedTap ?? [],
    );
  }

  private noteMediaLegNews(leg: HeldChannel, news: ChannelNews): void {
    if (this.isAboutLaterHolder(news, leg)) leg.claimed = true;
  }

  /** PBX has to confirm this channel before anything else is asked for it. */
  private isInDoubt(held: HeldChannel): boolean {
    return (
      this.isUnsettled(held) ||
      held.ended === true ||
      held.endUnanswered === true ||
      held.gone === true ||
      this.eventsCutOff
    );
  }

  /** Only an answer that this channel still has its id settles this. */
  private isUnsettled(held: HeldChannel): boolean {
    return (
      held.claimed === true ||
      held.renamed === true ||
      held.eventsMissed === true
    );
  }

  /** PBX confirmed this channel after all that was known about its id. */
  private settleDoubt(held: HeldChannel): void {
    delete held.claimed;
    delete held.renamed;
    delete held.late;
    delete held.eventsMissed;
    delete held.endUnanswered;
  }

  /** PBX named another channel under the id of a call's caller or media leg, or
   * the caller or the next one of his name, or told the end of the caller without
   * its creation time. No other event has to follow, so ask at once whether the
   * call still has it. Until the caller is bridged, the setup asks. */
  private recheckLiveCalls(
    news: ChannelNews,
    event: AriChannelEvent | undefined,
    isNamedAgain: boolean,
  ): void {
    for (const call of this.calls.values()) {
      const leg = call.externalMediaLeg;
      if (leg && this.isAboutLaterHolder(news, leg))
        void this.endLostMediaLeg(call);
    }
    const call = this.calls.get(news.channelId);
    if (
      !call ||
      call.phase === "admitting" ||
      call.phase === "bridging" ||
      call.caller.gone ||
      !(
        this.isAboutLaterHolder(news, call.caller) ||
        isNamedAgain ||
        ((call.caller.ended || call.caller.endUnanswered) &&
          event &&
          !isSameCarrierChannel(call.carrierChannel, event.channel))
      ) ||
      // Read back when the later caller is admitted.
      (event?.type === "StasisStart" &&
        this.isCarrierTrunkChannelName(event.channel.name) &&
        this.canClaimIdOfLiveCaller(call, event))
    ) {
      return;
    }
    void this.lookUp(call.caller).then((state) => {
      // Unreadable: keep the call. Overtaken: that news is read back, too.
      if (state === "gone") void this.endLostCall(call);
    });
  }

  /** Ends the media of a live call whose leg PBX no longer has, as the event
   * that was lost would have. Unreadable: keep it until there is more news. */
  private async endLostMediaLeg(call: CallState): Promise<void> {
    const leg = call.externalMediaLeg;
    if (!leg || (await this.lookUp(leg)) !== "gone") return;
    if (
      this.stopped ||
      this.calls.get(call.channelId) !== call ||
      call.externalMediaChannelId !== leg.channelId
    ) {
      return;
    }
    await this.endExternalMediaLeg(
      call,
      leg.channelId,
      "gone",
      "PBX no longer has the ExternalMedia channel of this call",
    );
  }

  private isContradictoryToPendingExternalMediaStart(
    emChannelId: string,
    candidate: {
      application?: string;
      channel: CarrierChannelIdentity;
      timestamp?: string;
      asteriskId?: string;
    },
  ): boolean {
    let hasLivePendingForId = false;
    for (const liveCall of this.calls.values()) {
      if (
        liveCall.phase !== "awaiting_media" ||
        liveCall.externalMediaChannelId ||
        liveCall.sessionSuperseded ||
        liveCall.bridgeLegDestroyed ||
        liveCall.mediaSetupFailed ||
        !liveCall.sessionId ||
        this.sessionIdToCall.get(liveCall.sessionId) !== liveCall.channelId
      ) {
        continue;
      }
      const parked = liveCall.pendingExternalMediaStarts?.get(emChannelId);
      if (!parked || parked.length === 0) continue;
      hasLivePendingForId = true;
      if (
        parked.some((entry) =>
          this.isVerifiedExternalMediaStart(liveCall, entry.channel, candidate),
        )
      ) {
        return false;
      }
    }
    return hasLivePendingForId;
  }

  private async teardownCall(call: CallState): Promise<void> {
    if (this.calls.get(call.channelId) !== call) return;
    const ownsSession =
      call.sessionId !== undefined &&
      !call.sessionSuperseded &&
      !this.isSessionOwnedByAnotherCall(call.sessionId, call);
    this.calls.delete(call.channelId);
    this.recordEndedCarrierChannel(call);
    this.recordDestroyedCarrierChannel(call);
    this.recordOver(call.caller, "servedAt");
    const media = call.externalMediaChannelId
      ? this.externalMediaRef(call, call.externalMediaChannelId)
      : undefined;
    const ownsMedia = !!media && this.claimExternalMediaRelease(media);
    const parkedMedia = this.claimPendingExternalMedia(call);
    call.cancelPairedMediaStart?.();
    this.clearMediaStartLimit(call);
    call.pendingExternalMediaTerminals = undefined;
    this.addTearingDown(this.tearingDownByChannel, call.channelId, call);
    if (call.sessionId) {
      this.addTearingDown(this.tearingDownBySession, call.sessionId, call);
    }
    const agentCleanup =
      ownsSession && call.sessionId
        ? this.agentLegs.cancelSession(call.sessionId)
        : undefined;
    call.pendingNoticeClock?.reject(new Error("pbx_notice_clock_call_ended"));
    const recordingAttachment = call.recordingAttachment;
    if (recordingAttachment) {
      // Keep the subscription through the carrier-end grace period and
      // bounded ARI/storage work. Closing the media socket does not close
      // the recording journal.
      setTimeout(() => recordingAttachment.close(), RECORDING_DRAIN_MS).unref();
    }
    if (
      call.sessionId &&
      this.sessionIdToCall.get(call.sessionId) === call.channelId
    ) {
      this.sessionIdToCall.delete(call.sessionId);
    }
    if (
      call.externalMediaChannelId &&
      this.externalMediaChannelToCall.get(call.externalMediaChannelId) ===
        call.channelId
    ) {
      this.externalMediaChannelToCall.delete(call.externalMediaChannelId);
    }
    if (
      call.externalMediaConnectionId &&
      this.connectionIdToCall.get(call.externalMediaConnectionId) ===
        call.channelId
    ) {
      this.connectionIdToCall.delete(call.externalMediaConnectionId);
    }
    // Stop each recording before hanging up its tap. Recording I/O
    // must not hold up the other tap or the primary call's media cleanup.
    const recordingCleanup = (["in", "out"] as const).map(async (direction) => {
      const armed = call.directionalRecording?.[direction];
      if (!armed) return;
      const owner = this.recordingNameToCall.get(armed.name);
      if (owner) owner.drainUntil = Date.now() + RECORDING_END_GRACE_MS;
      await this.safeStopRecording(armed.name);
      await this.hangupIfPresent(armed.tap);
    });
    for (const tap of call.unconfirmedTaps ?? []) {
      recordingCleanup.push(this.hangupIfPresent(tap));
    }

    try {
      if (call.bridgeId) {
        // A call that re-entered the session uses the same bridge. Its caller
        // or its media leg may have been given this id.
        if (
          ![...this.calls.values()].some(
            (live) =>
              live.bridgeId === call.bridgeId &&
              (live.channelId === call.channelId ||
                live.externalMediaChannelId === call.channelId),
          )
        ) {
          await this.safeRemoveFromBridge(call.bridgeId, call.channelId);
        }
        if (
          ownsMedia &&
          this.getExternalMediaRelease(media)?.state !== "gone" &&
          !this.isExternalMediaIdHeldByLiveCall(media, call)
        ) {
          await this.safeRemoveFromBridge(call.bridgeId, media.channelId);
        }
        if (!this.isBridgeOwnedByLiveCall(call.bridgeId)) {
          await this.safeDestroyBridge(call.bridgeId);
        }
      }
      if (ownsMedia) await this.releaseExternalMedia([media], call);
      for (const parked of parkedMedia) {
        await this.releaseExternalMedia(parked, call);
      }
      await this.hangupIfPresent(
        call.caller,
        () => call.channelReused === true,
      );
      await Promise.all([...recordingCleanup, agentCleanup]);
    } finally {
      this.removeTearingDown(this.tearingDownByChannel, call.channelId, call);
      if (call.sessionId) {
        this.removeTearingDown(
          this.tearingDownBySession,
          call.sessionId,
          call,
        );
      }
    }
  }

  private waitForPairedMediaStartWindow(call: CallState): Promise<boolean> {
    const offsetMs =
      ((Date.now() % PAIRED_MEDIA_START_PERIOD_MS) +
        PAIRED_MEDIA_START_PERIOD_MS) %
      PAIRED_MEDIA_START_PERIOD_MS;
    const waitMs =
      PAIRED_MEDIA_START_PERIOD_MS - offsetMs + PAIRED_MEDIA_START_LEAD_MS;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (call.cancelPairedMediaStart === cancel) {
          delete call.cancelPairedMediaStart;
        }
        resolve(ready);
      };
      const cancel = () => finish(false);
      call.cancelPairedMediaStart = cancel;
      const timer = setTimeout(() => finish(true), waitMs);
      timer.unref?.();
    });
  }

  private async safeHangup(channelId: string): Promise<void> {
    try {
      await this.ariClient.hangupChannel(channelId);
    } catch {
      // Already gone/unreachable -- cleanup must still proceed.
    }
  }

  /** Whether PBX still has this channel under its id. */
  private lookUp(held: HeldChannel): Promise<ReadbackAnswer> {
    return this.lookUpThen(held, (state) => state);
  }

  /** Calls `next` once with what PBX answered about `held`: if it still has its
   * id, in the very step in which that answer is judged. */
  private async lookUpThen<T>(
    held: HeldChannel,
    next: (state: ReadbackAnswer) => T | Promise<T>,
  ): Promise<T> {
    const present: Promise<T>[] = [];
    const answer = held.gone
      ? "gone"
      : await this.readBack(held, () => {
          // Runs at once. If it fails, that is no answer of PBX about `held`.
          present.push((async () => next("present"))());
        });
    // Its end or a later channel can be told while PBX is asked.
    return present[0] ?? next(held.gone ? "gone" : answer);
  }

  /** `lookUp` that asks PBX even about a channel known to be gone, because
   * another one can have its id. That one is noted as `claimed`. */
  private async readBack(
    held: HeldChannel,
    act: () => void = () => undefined,
  ): Promise<ReadbackAnswer> {
    if (!this.ariClient.getChannel) {
      if (held.claimed) return "gone";
      act();
      return "present";
    }
    try {
      const asked = asAnswered(held);
      const actIfPresent = () => {
        held.answeredTime = asked.channel.creationtime ?? null;
        act();
        return true;
      };
      if (await this.isChannelPresent([asked], held, actIfPresent))
        return "present";
      held.gone = true;
      return "gone";
    } catch (error) {
      held.unansweredLooks = (held.unansweredLooks ?? 0) + 1;
      return error instanceof OvertakenReadbackError
        ? "overtaken"
        : "unreadable";
    }
  }

  /** Another channel may have this id now: PBX named one, or this one ended or
   * can have ended and PBX may have created a media leg whose id it has not
   * told. Or this one is on another node than the one that is asked. */
  private isKnownReplaced(held: HeldChannel): boolean {
    const requests = this.unnamedMediaRequests();
    return (
      held.claimed === true ||
      held.renamed === true ||
      (held.late === true && requests.length > 0) ||
      (held.endUnanswered === true &&
        requests.some(({ call }) => isSameNode(call, held))) ||
      this.isOnOtherNode(held)
    );
  }

  /** Until `act` is done, news about `held` is noted on it. Afterwards, too,
   * unless PBX told that it is gone: whoever asked for this goes on a little
   * later, and its `StasisStart` can come again. */
  private async whileHeld<T>(
    held: HeldChannel,
    act: () => Promise<T>,
  ): Promise<T> {
    this.heldChannels.add(held);
    try {
      return await act();
    } finally {
      this.heldChannels.delete(held);
      const now = Date.now();
      for (const left of this.leftChannels) {
        if (
          left.expiresAt <= now ||
          this.leftChannels.size >= MAX_ENDED_CARRIER_CHANNELS ||
          (left.held.channelId === held.channelId &&
            isSameNode(left.held, held) &&
            isSameChannel(left.held.channel, held.channel))
        )
          this.leftChannels.delete(left);
      }
      if (!held.gone)
        this.leftChannels.add({
          held,
          expiresAt: now + ENDED_CARRIER_CHANNEL_TTL_MS,
        });
    }
  }

  /** Hangs up a caller, a refused channel or a recording tap. PBX may have
   * ended it already and given the id to another channel, and ARI hangs up by
   * id alone, so read back which channel holds it. */
  private hangupIfPresent(
    held: HeldChannel,
    isReplaced: () => boolean = () => false,
  ): Promise<void> {
    return this.whileHeld(held, async () => {
      let isDone = isReplaced();
      while (!isDone) {
        await this.lookUpThen(held, async (state) => {
          isDone = true;
          if (
            isReplaced() ||
            (state !== "present" &&
              // Nothing says that another channel has the id, and no event that
              // would say so can be lost. Left alone, this one would stay on a
              // line nobody serves. After `overtaken` PBX is ending it or has
              // given the id away.
              (state !== "unreadable" ||
                held.eventsMissed ||
                this.eventsCutOff ||
                this.isKnownReplaced(held)))
          ) {
            return;
          }
          const underWay = this.hangupUnderWay(held.channelId);
          if (!underWay) return this.hangup(held);
          // Who has the id afterwards is to be asked again.
          isDone = false;
          await underWay;
        });
      }
    });
  }

  /** The request to hang up whichever channel has this id that PBX has not
   * answered. */
  private hangupUnderWay(channelId: string): Promise<void> | undefined {
    return [...this.hangups].find(({ ref }) => ref.channelId === channelId)
      ?.done;
  }

  /** Asks PBX to hang up whichever channel has the id of `refs` now, and notes
   * what that tells of them. The request is known until the very step in which
   * that is noted, so nobody takes the id for one of which nothing is known.
   * What PBX answered before, or was asked while it had not answered this, does
   * not count any more: the next request could hang up the next holder. */
  private requestHangup(refs: ExternalMediaRef[]): Promise<void> {
    const { channelId } = refs[0]!;
    this.overtakeReadbacks(channelId);
    const settle = (status: number | undefined) => {
      this.hangups.delete(request);
      this.overtakeReadbacks(channelId);
      if (status === 204 || status === 404) {
        // A client that cannot read back needs more proof than a name.
        if (this.ariClient.getChannel) this.noteLost(refs, refs);
        return;
      }
      // PBX can have ended it all the same, so ask before the next request.
      if (status !== undefined) {
        for (const ref of refs) this.recordAnswer(ref, false);
        return;
      }
      // Without an answer it can have ended whoever had the id.
      for (const ref of refs) this.recordEnd(ref, "leaving");
      for (const held of this.heldUnder(channelId)) held.endUnanswered = true;
    };
    const answer = this.ariClient.hangupChannel(channelId).then(
      () => settle(204),
      (error: unknown) => {
        settle(error instanceof AriHttpError ? error.status : undefined);
        throw error;
      },
    );
    const request = { ref: refs[0]!, done: answer.catch(() => undefined) };
    this.hangups.add(request);
    return answer;
  }

  private async hangup(held: HeldChannel): Promise<void> {
    try {
      await this.requestHangup([held]);
    } catch {
      // Already gone/unreachable -- cleanup must still proceed.
    }
  }

  /** The event has just named the channel that holds the id. Only if a channel
   * is known under it, or was named as its later holder, can the event be an old
   * one. While PBX has not told the id of a media leg, every channel that an
   * event names is known. */
  private hangupRefused(
    refused: HeldChannel,
    isReplaced?: () => boolean,
  ): Promise<void> {
    // Unless PBX confirms the refused one, that later one is left alone.
    if (this.hasNextKnown(refused, true) || this.isNamedSince(refused))
      refused.claimed = true;
    const isAsked = this.mayLookAgain(refused);
    if (!isAsked && refused.claimed) return Promise.resolve();
    return isReplaced ||
      refused.claimed ||
      (isAsked &&
        (this.isLate(refused) ||
          this.knownUnder(refused.channelId).length > 0))
      ? this.hangupIfPresent(refused, isReplaced)
      : this.whileHeld(refused, () => this.hangup(refused));
  }

  /** PBX answers, bridges and records whichever channel has the id now. So
   * `ask` is called as soon as PBX confirmed that it is still the caller of this
   * call. Unless the call ended meanwhile, rejects if PBX does not: the event
   * that ended the caller can be late or lost. */
  private requireCaller<T = void>(
    call: CallState,
    hasEnded: () => boolean | undefined,
    ask?: () => T | Promise<T>,
  ): Promise<T | undefined> {
    return this.lookUpThen<T | undefined>(call.caller, (state) => {
      // During setup the attempt itself is rejected.
      if (state === "gone" && call.phase === "media_attached") {
        void this.endLostCall(call);
      }
      if (hasEnded()) return undefined;
      if (state === "present" && this.hasLeft(call.caller)) {
        void this.endLeftCall(call, "inbound_stasis_end");
        return undefined;
      }
      if (state === "present") return ask?.();
      throw new Error(
        state === "gone"
          ? "PBX no longer has this caller under its channel id"
          : "PBX did not confirm that this caller still has its channel id",
      );
    });
  }

  /** The ARI socket is down. Until it is open again, no answer of PBX stays
   * good: the event that would refute it is lost. */
  noteEventsCutOff(): void {
    if (!this.ariClient.getChannel) return;
    this.eventsCutOff = true;
    this.noteMissedEvents();
  }

  private noteMissedEvents(): void {
    this.eventGaps += 1;
    for (const held of [
      ...[...this.calls.values()].flatMap(({ caller, externalMediaLeg }) =>
        externalMediaLeg ? [caller, externalMediaLeg] : [caller],
      ),
      // Its hangup can still be waiting for the rest of the cleanup.
      ...[...this.tearingDownByChannel.values()].flatMap((calls) =>
        [...calls].map(({ caller }) => caller),
      ),
      ...this.heldChannels,
      ...this.endedTaps(),
      ...this.leftHeld(),
    ]) {
      held.eventsMissed = true;
    }
    for (const call of this.calls.values()) {
      if (call.phase !== "awaiting_media") continue;
      call.mediaStartMayBeLost = true;
      this.limitMediaStartWait(call);
    }
  }

  /** The events of calls that ended while the ARI socket was down are lost. */
  async endLostCalls(): Promise<void> {
    if (!this.ariClient.getChannel) return;
    this.eventsCutOff = false;
    this.noteMissedEvents();
    await Promise.all(
      [...this.calls.values()].map(async (call) => {
        const state = await this.lookUp(call.caller);
        if (
          state === "present" ||
          (state !== "gone" && !call.caller.claimed)
        ) {
          await this.endLostMediaLeg(call);
          return;
        }
        await this.endLostCall(call);
      }),
    );
  }

  /** PBX no longer has this caller. Stops the call's media and keys at once and
   * releases what it holds, whether or not an event about its end follows. */
  private async endLostCall(call: CallState): Promise<void> {
    call.caller.gone = true;
    if (this.stopped || this.calls.get(call.channelId) !== call) return;
    this.markCallLost(call);
    await this.beginEvictDestroyedCarrierCall(call);
  }

  private markCallLost(call: CallState): void {
    call.bridgeLegDestroyed = true;
    call.carrierDestroyed = true;
    const now = Date.now();
    this.lostCalls.set(
      this.endedCarrierChannelKey(call.channelId, call.carrierChannel),
      { call, expiresAt: now + RECORDING_END_GRACE_MS },
    );
    for (const [key, { expiresAt }] of this.lostCalls) {
      if (expiresAt > now && this.lostCalls.size <= MAX_PENDING_RECORDING_ENDS)
        break;
      this.lostCalls.delete(key);
    }
  }

  /** The caller of a lost call left. This event says when. */
  private noteLostCarrierEnd(
    event: AriStasisEndEvent | AriChannelHangupRequestEvent,
  ): void {
    const key = this.endedCarrierChannelKey(event.channel.id, event.channel);
    const lost = this.lostCalls.get(key);
    if (
      !lost ||
      lost.expiresAt <= Date.now() ||
      !isSameNode(lost.call, eventNode(event))
    )
      return;
    const carrierEnd = this.carrierEndEvidence(lost.call, event);
    if (!carrierEnd) return;
    this.lostCalls.delete(key);
    if (!this.isSessionOwnedByAnotherCall(carrierEnd.sessionId, lost.call))
      this.emit("call.handoff_carrier_ended", carrierEnd);
  }

  /** This later caller has the id of a caller that never ended, as far as this
   * controller was told. */
  private canClaimIdOfLiveCaller(
    holder: CallState,
    event: AriStasisStartEnvelope,
  ): boolean {
    return (
      !!this.ariClient.getChannel &&
      !holder.carrierDestroyed &&
      this.isTrustedCarrierReentry(holder, event) &&
      !this.isEndedCarrierChannelReplay(event)
    );
  }

  /** Whether PBX sent a later `StasisStart` of this id, and it came first. If
   * nothing else tells the two apart, that one is served. */
  private isOutOfDate(caller: HeldChannel): boolean {
    return this.stasisNotesOf(caller).some(
      (note) =>
        note.type === "StasisStart" &&
        isEarlier(caller.startedAt, note.startedAt) &&
        canBeSame(caller, note),
    );
  }

  /** Whether PBX told, or answered, that another channel had this id after
   * `caller`, and did not name him since. Two never have one id at a time, so he
   * is gone. The API must not even be asked to admit him: it keeps the caller
   * number of the first one whom it admits under an id, for the next one, too.
   * In the same millisecond nothing but PBX tells who came first, so that is a
   * doubt which lasts until PBX settles it. `orNamedBefore`: also if PBX only
   * named one when it was asked, who can be the one right before `caller`. */
  private hasNextKnown(caller: HeldChannel, orNamedBefore = false): boolean {
    if (caller.answeredTime !== undefined && !caller.claimed) return false;
    const own = asAnswered(caller);
    const notes = this.stasisNotesOf(caller);
    // Who cannot be asked again needs proof.
    const orAtOnce = !!this.ariClient.getChannel;
    return (
      this.knownUnder(caller.channelId).some((other) =>
        isNextOf(own, other, orAtOnce),
      ) ||
      notes.some((note) =>
        // One who left when the caller entered had the id before him.
        isNextOf(own, note, orAtOnce && !isEnd(note)),
      ) ||
      // PBX does not tell when it created this one, so it can be the later one.
      this.answeredUnder(caller.channelId).some(
        (other) =>
          other.namedAfter !== undefined &&
          other.channel.creationtime === undefined &&
          isSameNode(own, other) &&
          !canBeSame(own, other) &&
          (orNamedBefore || !this.wasLastBefore(own, other, notes)),
      )
    );
  }

  /** Whether `named`, whom PBX named when it was asked about another one, can be
   * the one who had the id right before `own`: of all that PBX told of others,
   * the last is an event about one of that name, who was not at his end. It has
   * to be later than what was known of others when PBX was asked: whoever had the
   * id before one of these cannot be the one whom PBX named. */
  private wasLastBefore(
    own: HeldChannel,
    named: AnsweredChannel,
    notes: StasisNote[],
  ): boolean {
    const others = notes.filter((note) => !canBeSame(own, note));
    const lastAt = Math.max(...others.map(({ at }) => at));
    return (
      lastAt > (named.namedAfter ?? NaN) &&
      others.every(
        (note) =>
          note.at < lastAt || (!isEnd(note) && canBeSame(note, named)),
      )
    );
  }

  /** Whether PBX named one after `caller` entered who can be the next one, even if
   * he has the same name: it did not tell when it created that one. PBX is asked
   * then. */
  private isNamedSince(caller: HeldChannel): boolean {
    return (
      caller.renamed === true ||
      (caller.answeredTime === undefined && this.isLate(caller, true))
    );
  }

  /** Whether PBX named anyone under this id later than it sent the `StasisStart`
   * of `caller`. `isUntimed`: without a creation time. */
  private isLate(caller: HeldChannel, isUntimed = false): boolean {
    return (
      !!this.ariClient.getChannel &&
      this.stasisNotesOf(caller).some(
        (note) =>
          !isEnd(note) &&
          isEarlier(caller.startedAt, note.startedAt) &&
          !(isUntimed && note.channel.creationtime !== undefined),
      )
    );
  }

  /** Whether an end that PBX told with a creation time can be that of `caller`,
   * while it has not told when it created him. */
  private hasEndInDoubt(caller: HeldChannel): boolean {
    return (
      !!this.ariClient.getChannel &&
      caller.channel.creationtime === undefined &&
      (caller.toldEnds ?? []).some(
        (end) =>
          end.creationtime !== undefined && !this.isOfAnother(caller, end),
      )
    );
  }

  private mayLookAgain({ unansweredLooks = 0 }: HeldChannel): boolean {
    return unansweredLooks < MAX_CALLER_LOOKS;
  }

  /** Whether to ask PBX once more who has the id of `caller` before anything is
   * done for him: it told of another one after it confirmed him, or could not
   * tell. He is not asked about any more once he left. */
  private isStillInDoubt(caller: HeldChannel, answer: ReadbackAnswer): boolean {
    if (answer === "present")
      return caller.claimed === true || caller.renamed === true;
    return (
      answer !== "gone" &&
      this.mayLookAgain(caller) &&
      (this.hasNextKnown(caller) ||
        this.isNamedSince(caller) ||
        this.hasEndInDoubt(caller)) &&
      !this.isToldToEnd(caller) &&
      !this.hasLeft(caller)
    );
  }

  /** Whether PBX told of a later channel of this id with the name of `ref`, and
   * of no end of it. An answer without a creation time can be about that one. It
   * is not about `ref` either if one of another name entered Stasis, or left,
   * since, or if whoever had the id was destroyed after `ref` entered and one of
   * his name was there later. */
  private hasLaterNamesake(ref: ExternalMediaRef): boolean {
    const notes = (this.stasisNotes.get(ref.channelId)?.notes ?? []).filter(
      (note) => isSameNode(note, ref),
    );
    const since = (one: ExternalMediaRef) =>
      one.startedAt ?? one.channel?.creationtime;
    const isNamesake = (one: ExternalMediaRef) =>
      one.channel?.name === ref.channel?.name;
    const next = [...this.knownUnder(ref.channelId), ...notes].filter((other) =>
      isNextOf(ref, other),
    );
    if (
      notes.some((note) => {
        if (!isNamesake(note))
          return note.type !== "ChannelNamed" && isNextOf(ref, note);
        const toldAt = note.channel.creationtime;
        const createdAt = ref.channel?.creationtime ?? toldAt;
        const isHis = canBeSame(ref, note);
        const isDestroyed = note.type === "ChannelDestroyed";
        return (
          isEnd(note) &&
          (isEarlier(since(ref), note.startedAt) ||
            // Whoever PBX created before that millisecond had the id in it.
            (note.at === parseAriTime(since(ref)) &&
              note.at !== parseAriTime(createdAt))) &&
          ((isDestroyed && isHis && createdAt !== undefined) ||
            notes.some(
              (one) =>
                !isEnd(one) &&
                isNamesake(one) &&
                one.at > note.at &&
                (isDestroyed ||
                  // The events of a channel tell that time always or never.
                  (isHis &&
                    toldAt !== undefined &&
                    one.channel.creationtime === undefined)),
            ))
        );
      })
    )
      return true;
    return [...next, ...notes].some(
      (one) =>
        isNamesake(one) &&
        // No channel gets its id back after another one had it.
        next.some(
          (other) => other === one || isEarlier(since(other), since(one)),
        ) &&
        !notes.some(
          (note) =>
            isEnd(note) &&
            canBeSame(note, one) &&
            !isEarlier(note.startedAt, since(one)),
        ),
    );
  }

  /** Whether `earlier` entered Stasis before `caller` did, and is another
   * channel. Two never have one id at a time, so that one is gone. */
  private hadIdBefore(earlier: HeldChannel, caller: HeldChannel): boolean {
    return (
      isEarlier(earlier.startedAt, caller.startedAt) &&
      !canBeSame(asAnswered(earlier), asAnswered(caller))
    );
  }

  /** PBX gives an id away only after its channel ended, but the event that said
   * so can be lost with the ARI socket. So read back who holds the id. If that
   * is no longer the caller of `holder`, its call ends. Returns what PBX answered
   * about the later caller, or that he is gone if he is not to be served. */
  private replacesLostCaller(
    holder: CallState,
    later: HeldChannel,
  ): Promise<ReadbackAnswer> {
    const { channelId } = holder;
    const isListed = () => this.calls.get(channelId) === holder;
    return this.whileHeld(later, async () => {
      const isLost = (await this.lookUp(holder.caller)) === "gone";
      // Unreadable: keep the call, unless it ended meanwhile.
      if (!isLost && isListed()) return "gone";
      // Nothing more is done for that call while PBX is asked again.
      if (isLost) holder.bridgeLegDestroyed = true;
      // Unreadable: serve a caller like any other.
      const answer = await this.lookUp(later);
      if (this.stopped) return answer;
      if (answer !== "gone" && !this.isToldToEnd(later)) {
        if (isListed()) this.markCallLost(holder);
        return answer;
      }
      this.recordOver(later, "refusedAt");
      if (isLost) await this.endLostCall(holder);
      // It left Stasis, but PBX may still have it.
      await this.trackDrainOperation(() =>
        this.hangupIfPresent(later, () => this.calls.has(channelId)),
      );
      return "gone";
    });
  }

  /** Reports an admission failure (the port itself threw, or its response
   * was structurally incomplete, e.g. missing a line capability) for
   * exactly the reservation `call` identifies -- the first `await` inside
   * `handleStasisStart`'s admission call is a window a hangup/StasisEnd
   * for this exact channel id (tearing the reservation down) AND a brand
   * new StasisStart reusing the same id (installing an unrelated new
   * reservation) can both race ahead of. Identity, not mere existence: if
   * `this.calls.get(channelId)` is no longer the SAME object this attempt
   * reserved, whatever owns that slot now (nothing, or a different call)
   * must never be deleted or have its channel hung up just because THIS
   * stale attempt's own admission eventually failed. */
  private async rejectAdmissionAttempt(
    channelId: string,
    call: CallState,
    error: string,
  ): Promise<void> {
    if (this.stopped) return;
    if (this.calls.get(channelId) !== call) {
      this.emit("call.rejected", { channelId, reason: "admission_superseded" });
      return;
    }
    this.calls.delete(channelId);
    this.emit("call.rejected", {
      channelId,
      reason: "admission_denied",
      error,
    });
    await this.trackDrainOperation(() =>
      this.hangupIfPresent(call.caller, () => this.calls.has(channelId)),
    );
  }

  /** Returns `false` (never throws) on an ARI rejection -- the caller
   * decides what "failed to attach" means for the surrounding call; this
   * helper only reports whether it happened. */
  private async tryAddToBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<boolean> {
    try {
      await this.ariClient.addChannelToBridge(bridgeId, channelId);
      return true;
    } catch {
      return false;
    }
  }

  private async safeRemoveFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    try {
      await this.ariClient.removeChannelFromBridge(bridgeId, channelId);
    } catch {
      // Already removed/gone -- cleanup must still proceed.
    }
  }

  private async safeDestroyBridge(bridgeId: string): Promise<void> {
    // Two earlier calls of one session can each have a request on its way.
    const earlier = this.bridgeDestructions.get(bridgeId);
    const destruction = (async () => {
      try {
        await this.ariClient.destroyBridge(bridgeId);
      } catch {
        // Already destroyed/gone -- cleanup must still proceed.
      }
      await earlier;
    })();
    this.bridgeDestructions.set(bridgeId, destruction);
    await destruction;
    if (this.bridgeDestructions.get(bridgeId) === destruction) {
      this.bridgeDestructions.delete(bridgeId);
    }
  }

  /**
   * Feeds one chan_websocket text frame from an ExternalMedia leg's own
   * WebSocket connection (a transport entirely separate from the ARI event
   * stream `handleEvent` consumes). `connectionId` must be whatever this
   * specific WebSocket connection actually presented at attach time --
   * never trusted purely from the frame's own `connection_id` field, which
   * this method independently cross-checks against it.
   */
  handleExternalMediaTextFrame(
    connectionId: string,
    rawText: string,
  ): ExternalMediaTextFrameResult {
    if (isMediaXoff(rawText)) {
      this.emit("media.xoff", { connectionId });
      return { kind: "xoff" };
    }
    if (isMediaXon(rawText)) {
      this.emit("media.xon", { connectionId });
      return { kind: "xon" };
    }

    const mediaChannelId = dtmfEndChannelId(rawText);
    if (mediaChannelId) {
      const inboundChannelId = this.connectionIdToCall.get(connectionId);
      const call = inboundChannelId
        ? this.calls.get(inboundChannelId)
        : undefined;
      if (
        !call?.sessionId ||
        call.externalMediaChannelId !== mediaChannelId ||
        !this.isMediaConnectionCurrent(call.sessionId, connectionId)
      ) {
        return { kind: "rejected", reason: "unmatched_dtmf_end" };
      }
      return { kind: "dtmf_end" };
    }

    const markerId = parseMediaBufferingCompleted(rawText);
    if (markerId) {
      const inboundChannelId = this.connectionIdToCall.get(connectionId);
      const call = inboundChannelId
        ? this.calls.get(inboundChannelId)
        : undefined;
      if (
        this.stopped ||
        !call?.sessionId ||
        call.sessionSuperseded ||
        call.mediaSetupFailed ||
        this.sessionIdToCall.get(call.sessionId) !== inboundChannelId ||
        call.externalMediaConnectionId !== connectionId ||
        !call.mediaStartConsumed
      ) {
        return {
          kind: "rejected",
          reason: "unknown_playback_marker_connection",
        };
      }
      return {
        kind: "media_buffering_completed",
        sessionId: call.sessionId,
        markerId,
      };
    }

    const parsed = parseMediaStartFrame(rawText);
    if (!parsed) {
      return { kind: "rejected", reason: "unrecognized_text_frame" };
    }
    if (parsed.connectionId !== connectionId) {
      return { kind: "rejected", reason: "connection_id_mismatch" };
    }
    const contractErrors = validateMediaStartAgainstCarrierContract(parsed);
    if (contractErrors.length > 0) {
      return { kind: "rejected", reason: contractErrors.join("; ") };
    }

    const inboundChannelId = this.connectionIdToCall.get(connectionId);
    const call = inboundChannelId
      ? this.calls.get(inboundChannelId)
      : undefined;
    if (
      this.stopped ||
      !call ||
      !call.sessionId ||
      call.sessionSuperseded ||
      call.bridgeLegDestroyed ||
      call.mediaSetupFailed ||
      this.sessionIdToCall.get(call.sessionId) !== inboundChannelId ||
      call.externalMediaConnectionId !== connectionId
    ) {
      return { kind: "rejected", reason: "unknown_connection_id" };
    }
    if (call.mediaStartConsumed) {
      return { kind: "rejected", reason: "replayed_media_start" };
    }

    call.mediaStartConsumed = true;
    this.emit("media.started", {
      connectionId,
      sessionId: call.sessionId,
      format: parsed.format,
      ptimeMs: parsed.ptimeMs,
      optimalFrameSize: parsed.optimalFrameSize,
    });
    return {
      kind: "media_start",
      sessionId: call.sessionId,
      optimalFrameSize: parsed.optimalFrameSize,
    };
  }
}
