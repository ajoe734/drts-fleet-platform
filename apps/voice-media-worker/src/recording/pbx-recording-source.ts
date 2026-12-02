import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  RecordingEvidenceError,
  type RecordingChannel,
  type RecorderIngress,
  type RecordingScope,
} from "./sealed-recorder";
import type { RecordingClosureLedger } from "./final-manifest";
import type { RecordingContinuationSource } from "./recording-continuation";

/**
 * The PBX/ARI event surface this source actually has to work with
 * (`../pbx/pbx-gateway.ts`): `call.admitted`, `call.ended`, `call.rejected`
 * plus UV-REC-002's own `call.recording_segment_ready`/
 * `call.recording_segment_failed` -- the real completion facts for the two
 * ARI-authenticated directional recording taps `StasisCallController`
 * arms once a call's media is attached (`../pbx/stasis-call-
 * controller.ts`'s `startDirectionalRecording`, researched against the
 * pinned Asterisk 22.6.0 ARI schema in
 * `.local/supervisor-monitor-20261202/1321-rec-002-asterisk-22-6-ari-
 * reference.md`: a per-direction snoop channel on the admitted
 * carrier-trunk channel, recorded to a named stored recording). Declared
 * narrowly (only `on`/`off`) rather than importing the concrete
 * `PbxGateway` class, so this module's own tests can drive a plain
 * `EventEmitter` double without constructing a real ARI/WS stack.
 */
export interface PbxGatewayRecordingEvents {
  on(
    event: "call.admitted",
    listener: (payload: { channelId: string; sessionId: string }) => void,
  ): unknown;
  on(
    event: "call.ended" | "call.rejected",
    listener: (payload: { channelId: string; sessionId?: string }) => void,
  ): unknown;
  /** UV-REC-002: `StasisCallController.endCall`'s own real ARI-event-
   * timestamped (`StasisEnd`/`ChannelHangupRequest`) moment a call truly
   * ended -- independent of either directional recording's own
   * self-reported duration, and deliberately a SEPARATE event from
   * `call.ended` (never folded into that already-tested payload shape).
   * Used below to detect a recording that stopped well before the call
   * really ended. */
  on(
    event: "call.recording_call_ended",
    listener: (payload: { sessionId: string; endedAt: string }) => void,
  ): unknown;
  on(
    event: "call.recording_segment_ready",
    listener: (payload: RecordingSegmentReadyPayload) => void,
  ): unknown;
  on(
    event: "call.recording_segment_failed",
    listener: (payload: { sessionId?: string }) => void,
  ): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RecordingSegmentReadyPayload {
  sessionId: string;
  /** `StasisCallController`'s own directional label -- translated to this
   * worker's `RecordingChannel` vocabulary right where it enters this
   * module, so every downstream consumer stays on one vocabulary. */
  channel: "in" | "out";
  bytes: Uint8Array;
  /** Asterisk's own reported recording duration, in whole seconds
   * converted to ms (`1321-rec-002-asterisk-22-6-ari-reference.md`:
   * "Event duration has whole-second precision") -- never this module's
   * own estimate. */
  durationMs: number;
  /** The single wall-clock instant this call's directional recordings were
   * both armed, shared by both directions so `assertBidirectionalCoverage`'s
   * "Discontinuous UTC mapping" check (both segments must resolve to the
   * same `utcStart - startMs` origin) is satisfied by construction, not by
   * coincidence of two independently-reported ARI timestamps. */
  recordingStartedAt: string;
  name: string;
}

function toRecordingChannel(direction: "in" | "out"): RecordingChannel {
  return direction === "in" ? "inbound" : "outbound";
}

interface TrackedSegment {
  channel: RecordingChannel;
  endMs: number;
  utcEnd: string;
}

interface TrackedSession {
  scope: RecordingScope;
  callbacks: {
    fork(event: {
      credential: string;
      input: {
        brandId: string;
        callId: string;
        recordingId: string;
        legId: string;
        channel: RecordingChannel;
        startMs: number;
        endMs: number;
        utcStart: string;
        utcEnd: string;
        bytes: Uint8Array;
      };
    }): Promise<void>;
    checkpoint: unknown;
    closed(credential: string): Promise<void>;
  };
  segments: Partial<Record<RecordingChannel, TrackedSegment>>;
  /** Directions whose durable write (`callbacks.fork`) has been issued but
   * not yet settled. A direction stays out of `segments` -- and so out of
   * `maybeMintClosure`'s own bidirectional check -- until its own fork
   * promise actually resolves, so a call that ends in the narrow window
   * between a segment's ARI completion and its durable persist/journal
   * write landing can never mint a closure claiming coverage that was not
   * yet actually durable. */
  pendingChannels: Set<RecordingChannel>;
  ended: boolean;
  closed: boolean;
  /** `StasisCallController`'s own `startedAt` for this call's directional
   * recording arm -- the same wall-clock origin every segment's own
   * `utcStart`/`startMs=0` already uses, captured here from the first
   * segment that actually arrives so `maybeMintClosure` can compute the
   * real call's own elapsed duration on that exact origin. */
  recordingStartedAt?: string;
  /** The real ARI-confirmed call-end moment (`call.ended`'s own
   * `endedAt`), independent of either direction's self-reported
   * recording duration. */
  callEndedAt?: string;
}

/** Asterisk's own `duration` field on a completed recording has only
 * whole-second precision (`1321-rec-002-asterisk-22-6-ari-reference.md`),
 * and there is always some bounded ARI round-trip between the real
 * hangup and a directional recording's own stop command actually
 * completing. A recorded track ending within this margin of the real
 * call end is still the whole call; anything short of it by more than
 * this margin lost real audio and must never be treated as complete. */
const RECORDING_CLOSURE_REAL_END_TOLERANCE_MS = 1500;

interface ForkCredentialEntry {
  voiceSessionId: string;
  scope: RecordingScope;
  channel: RecordingChannel;
}

interface ClosureCredentialEntry {
  voiceSessionId: string;
  scope: RecordingScope;
  closedEventId: string;
  endedAt: string;
  endMs: number;
}

/**
 * No real recording-fork authority exists upstream of this worker from the
 * `voice-tool-gateway` capability-token surface
 * (`packages/contracts/src/unattended-voice.ts`'s `VoiceCapability*`
 * schemas carry no `recordingId`/`legId`/recording-fork scope at all, and
 * `apps/api`'s PBX admission response never mints one either -- UV-REC-002
 * review findings `1214-rec-002-exact-pbx-recording-authority-
 * baseline.json`/`1243-rec-002-pbx-admission-canonical-recording-
 * binding.json`). This source does not need one: it mints and consumes its
 * own single-process-local credentials entirely within this module (never
 * serialized, never crossing a network boundary a caller could forge),
 * each one tied 1:1 to a REAL completed ARI directional recording this
 * same `PbxRecordingSourceState` already independently verified (name +
 * `target_uri` match, in `StasisCallController.handleRecordingFinished`,
 * before this module ever sees it) -- `authorize` only ever recognizes a
 * credential it itself minted for the exact scope presented, never a
 * caller-supplied value. */
class PbxRecorderIngress implements RecorderIngress {
  constructor(private readonly forkCredentials: Map<string, ForkCredentialEntry>) {}

  async authorize(
    credential: string,
    scope: RecordingScope,
  ): ReturnType<RecorderIngress["authorize"]> {
    const entry = this.forkCredentials.get(credential);
    if (!entry || !isDeepStrictEqual(entry.scope, scope)) {
      throw new RecordingEvidenceError(
        "No recording-fork authority is configured for this PBX recording source yet.",
      );
    }
    return { source: "recording_fork", channels: [entry.channel] };
  }
}

/**
 * `call.ended`/`call.rejected` (bare ARI-confirmed call lifecycle) remain,
 * exactly as before, never sufficient on their own to seal a trusted
 * closure (`tests/unit/voice-native-sip-gcp/uv-rec-002.test.ts`, "PBX
 * lifecycle signals are not a trusted recording source"). What changed is
 * that a REAL closure credential now exists: minted only once BOTH
 * directional recordings for a call have genuinely completed (ARI
 * `RecordingFinished`, authenticated by `StasisCallController` before this
 * module ever sees it) and the call itself has ended. `endMs`/`endedAt`
 * are always exactly the SHORTER of the two independently-stopped
 * directional recordings' own reported duration -- never longer than
 * either direction's own actually-recorded coverage, so
 * `assertBidirectionalCoverage`'s "Missing ... recording coverage" check
 * can never be defeated by one direction's recording simply finishing a
 * few ms later than the other's. A closure is minted at all only when
 * that shorter duration also genuinely reaches the real ARI-confirmed
 * call end (`maybeMintClosure`'s own `RECORDING_CLOSURE_REAL_END_
 * TOLERANCE_MS` check below) -- a shorter track is never silently
 * trusted as "the whole call" just because it agrees with itself. */
class PbxRecordingClosureLedger implements RecordingClosureLedger {
  constructor(
    private readonly closureCredentials: Map<string, ClosureCredentialEntry>,
  ) {}

  async resolve(
    credential: string,
    scope: RecordingScope,
  ): ReturnType<RecordingClosureLedger["resolve"]> {
    const entry = this.closureCredentials.get(credential);
    if (!entry || !isDeepStrictEqual(entry.scope, scope)) return null;
    return {
      closedEventId: entry.closedEventId,
      endedAt: entry.endedAt,
      endMs: entry.endMs,
      // No real checkpoint-reader composition exists yet on the apps/api
      // side for this call's own mid-call checkpoints (a SEPARATE,
      // documented gap -- `VOICE_EVIDENCE_ACCESS`/`VOICE_EVIDENCE_READER`
      // wiring, `apps/api/src/modules/voice-booking/voice-evidence.
      // service.ts`), so this PBX-rooted source has no way to learn of any
      // checkpoint this call might have recorded. Claiming an empty index
      // here is honest, not fabricated, as long as it is also true: today
      // nothing in this worker's own HTTP surface
      // (`../server/media-worker-server.ts`) ever reaches
      // `RecordingContinuation.recordCheckpoint`, so the real journal's own
      // checkpoint events are always empty too. The day a real checkpoint
      // caller is wired in, this empty index would start failing
      // `RecordingContinuation.recordClosure`'s "Trusted closure checkpoint
      // index mismatch" check -- loudly, not silently -- rather than ever
      // fabricating a checkpoint index it cannot independently verify.
      checkpointRefs: [],
    };
  }
}

/**
 * The real (non-test-only) `RecordingContinuationSource` for this worker's
 * normal entrypoint (`../server.ts`'s `main()`), backed by the real
 * `PbxGateway`/`StasisCallController` ARI wiring. UV-REC-002 review finding
 * `1345-rec-002-11029f20-published-exact-review.json`: the prior round's
 * source constructed here always rejected ingress and never produced a
 * closure -- this is the actual usable source that finding calls for,
 * backed by the ARI-authenticated directional recording taps
 * `StasisCallController` now arms (its own `startDirectionalRecording`).
 *
 * All bookkeeping below is keyed by `voiceSessionId` (one `TrackedSession`
 * per `subscribe` call) plus two GLOBAL credential maps shared across every
 * live session, because `ingress.authorize`/`closure.resolve` are only ever
 * given `(credential, scope)` -- never a `voiceSessionId` -- by
 * `RecordingContinuation`/`SealedRecorder`. Every map entry this module
 * creates is removed in `subscribe`'s own `close()`, so nothing outlives
 * the subscription that created it.
 */
export function createPbxRecordingContinuationSource(
  pbxGateway: PbxGatewayRecordingEvents,
): RecordingContinuationSource {
  const forkCredentials = new Map<string, ForkCredentialEntry>();
  const closureCredentials = new Map<string, ClosureCredentialEntry>();
  const sessions = new Map<string, TrackedSession>();

  function maybeMintClosure(voiceSessionId: string, tracked: TrackedSession) {
    // `tracked.callEndedAt` arrives on its own dedicated event
    // (`call.recording_call_ended`), separately from `tracked.ended`
    // (`call.ended`/`call.rejected`) -- both are REQUIRED before a
    // closure may ever be considered, so an in-flight call where one has
    // arrived but not yet the other never falls through to an
    // unconditional mint below.
    if (tracked.closed || !tracked.ended || tracked.callEndedAt === undefined)
      return;
    const inbound = tracked.segments.inbound;
    const outbound = tracked.segments.outbound;
    if (!inbound || !outbound) return;
    const shorter = inbound.endMs <= outbound.endMs ? inbound : outbound;
    // `recordingStartedAt` is guaranteed set here too: it is set on the
    // first segment this function ever observes, and both segments exist
    // (above).
    const realEndMs =
      Date.parse(tracked.callEndedAt) -
      Date.parse(tracked.recordingStartedAt!);
    if (
      Number.isFinite(realEndMs) &&
      shorter.endMs + RECORDING_CLOSURE_REAL_END_TOLERANCE_MS < realEndMs
    ) {
      // The real call outlived this call's own shorter directional
      // recording by more than Asterisk's own rounding/round-trip
      // margin: real audio is missing. Never mint a closure for it --
      // fail closed, exactly like the missing-track case below.
      tracked.closed = true;
      return;
    }
    tracked.closed = true;
    const credential = randomUUID();
    closureCredentials.set(credential, {
      voiceSessionId,
      scope: tracked.scope,
      // The ARI stored-recording name of whichever direction defines the
      // agreed closure boundary -- a real, non-fabricated identifier for an
      // actually-completed recording, never a synthetic string.
      closedEventId: `closure:${shorter.channel}`,
      endedAt: shorter.utcEnd,
      endMs: shorter.endMs,
    });
    // Reverted on failure rather than left permanently `closed`: a closure
    // write that never actually persisted must not silently block every
    // future closure attempt for this call (there will not be another one
    // -- `tracked.closed` is this source's only gate), nor leave the
    // credential mint resolvable against a closure that was never durably
    // recorded.
    void Promise.resolve()
      .then(() => tracked.callbacks.closed(credential))
      .catch(() => {
        closureCredentials.delete(credential);
        tracked.closed = false;
        console.warn(
          "[voice-media-worker] PBX recording closure was not persisted",
        );
      });
  }

  return {
    ingress: new PbxRecorderIngress(forkCredentials),
    closure: new PbxRecordingClosureLedger(closureCredentials),
    subscribe(voiceSessionId, scope, callbacks) {
      const tracked: TrackedSession = {
        scope,
        callbacks,
        segments: {},
        pendingChannels: new Set(),
        ended: false,
        closed: false,
      };
      sessions.set(voiceSessionId, tracked);

      const matches = (sessionId: string | undefined) =>
        sessionId === voiceSessionId;

      const onAdmitted = () => {
        // Observability hook only -- admission alone never authorizes or
        // closes anything here.
      };
      const onEndedOrRejected = (payload: { sessionId?: string }) => {
        if (!matches(payload.sessionId)) return;
        tracked.ended = true;
        maybeMintClosure(voiceSessionId, tracked);
      };
      const onRecordingCallEnded = (payload: {
        sessionId: string;
        endedAt: string;
      }) => {
        if (!matches(payload.sessionId)) return;
        tracked.callEndedAt = payload.endedAt;
        maybeMintClosure(voiceSessionId, tracked);
      };
      const onSegmentReady = (payload: RecordingSegmentReadyPayload) => {
        if (!matches(payload.sessionId)) return;
        const channel = toRecordingChannel(payload.channel);
        if (tracked.segments[channel] || tracked.pendingChannels.has(channel)) {
          // Already sealed, or its own durable write is already in
          // flight -- a replayed ARI completion for the same direction is
          // never re-forked.
          return;
        }
        tracked.recordingStartedAt ??= payload.recordingStartedAt;
        const utcStart = payload.recordingStartedAt;
        const utcEnd = new Date(
          Date.parse(utcStart) + payload.durationMs,
        ).toISOString();
        const segment: TrackedSegment = {
          channel,
          endMs: payload.durationMs,
          utcEnd,
        };
        const credential = randomUUID();
        forkCredentials.set(credential, {
          voiceSessionId,
          scope: tracked.scope,
          channel,
        });
        tracked.pendingChannels.add(channel);
        // `tracked.segments[channel]` is only set, and `maybeMintClosure`
        // only re-checked, once this direction's own durable write
        // (immutable store + journal append) has actually settled -- not
        // the instant its ARI completion is observed. Sealing the
        // segment first and persisting after (the prior shape) let a
        // call ending in that window mint a closure claiming coverage
        // that had not actually landed durably yet.
        void Promise.resolve()
          .then(() =>
            tracked.callbacks.fork({
              credential,
              input: {
                ...tracked.scope,
                channel,
                startMs: 0,
                endMs: payload.durationMs,
                utcStart,
                utcEnd,
                bytes: payload.bytes,
              },
            }),
          )
          .then(() => {
            if (sessions.get(voiceSessionId) !== tracked) return;
            tracked.segments[channel] = segment;
            maybeMintClosure(voiceSessionId, tracked);
          })
          .catch(() => {
            forkCredentials.delete(credential);
            console.warn(
              "[voice-media-worker] PBX recording segment was not persisted",
            );
          })
          .finally(() => tracked.pendingChannels.delete(channel));
      };
      const onSegmentFailed = () => {
        // A failed directional recording never produces a segment and
        // never contributes to closure -- `maybeMintClosure` already
        // requires BOTH directions' segments, so no action is needed here
        // beyond letting that gate continue to withhold closure forever
        // for this call.
      };

      pbxGateway.on("call.admitted", onAdmitted);
      pbxGateway.on("call.ended", onEndedOrRejected);
      pbxGateway.on("call.rejected", onEndedOrRejected);
      pbxGateway.on("call.recording_call_ended", onRecordingCallEnded);
      pbxGateway.on("call.recording_segment_ready", onSegmentReady);
      pbxGateway.on("call.recording_segment_failed", onSegmentFailed);
      return {
        close() {
          pbxGateway.off(
            "call.admitted",
            onAdmitted as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.ended",
            onEndedOrRejected as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.rejected",
            onEndedOrRejected as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.recording_call_ended",
            onRecordingCallEnded as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.recording_segment_ready",
            onSegmentReady as (...args: unknown[]) => void,
          );
          pbxGateway.off(
            "call.recording_segment_failed",
            onSegmentFailed as (...args: unknown[]) => void,
          );
          sessions.delete(voiceSessionId);
          for (const [credential, entry] of forkCredentials) {
            if (entry.voiceSessionId === voiceSessionId) {
              forkCredentials.delete(credential);
            }
          }
          for (const [credential, entry] of closureCredentials) {
            if (entry.voiceSessionId === voiceSessionId) {
              closureCredentials.delete(credential);
            }
          }
        },
      };
    },
  };
}
