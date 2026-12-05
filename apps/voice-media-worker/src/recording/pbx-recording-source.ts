import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "./asterisk-wav";

import {
  RecordingEvidenceError,
  recordingChecksum,
  type RecorderSegment,
  type RecordingChannel,
  type RecorderIngress,
  type RecordingScope,
} from "./sealed-recorder";
import type { RecordingClosureLedger } from "./final-manifest";
import type {
  RecordingContinuationJournal,
  RecordingContinuationSource,
} from "./recording-continuation";
import type { PbxPairedCapture } from "./pbx-paired-pcm";

const CLOSURE_RETRY_DELAYS_MS = [0, 250, 1_000, 4_000] as const;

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
   * `call.ended`. This fact comes from the carrier leg's own StasisEnd. */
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
  /** UV-REC-002: paired-recording mode only (`VOICE_PBX_PAIRED_RECORDING=
   * true`) -- reads this call's own live, in-progress paired capture
   * (`StasisCallController.readActivePairedRecording`, the real
   * implementation `PbxGateway` exposes) so a pre-booking checkpoint can
   * be sealed with real captured bytes before the call ends. Absent, or
   * throwing, when the call is not using paired recording, is not yet
   * armed, or `carrierLegId` does not match the call's current leg. */
  readActivePairedRecording?(
    sessionId: string,
    carrierLegId: string,
    signal: AbortSignal,
  ): Promise<PbxPairedCapture>;
}

export interface RecordingSegmentReadyPayload {
  sessionId: string;
  /** `StasisCallController`'s own directional label -- translated to this
   * worker's `RecordingChannel` vocabulary right where it enters this
   * module, so every downstream consumer stays on one vocabulary. */
  channel: "in" | "out";
  bytes: Uint8Array;
  /** Whole milliseconds covered by the stored PCM frames. */
  durationMs: number;
  /** Sample zero reported by the paired recorder, or the legacy spool start. */
  recordingStartedAt: string;
  name: string;
  /** Both tracks of this capture are raw mono 8 kHz PCM from one verified spool. */
  pairedCaptureId?: string;
}

function toRecordingChannel(direction: "in" | "out"): RecordingChannel {
  return direction === "in" ? "inbound" : "outbound";
}

interface TrackedSegment {
  channel: RecordingChannel;
  endMs: number;
}

/** Reconcile closed provider media with the PCM slices already sealed during
 * the call. Their exact object identities stay in the journal and manifest. */
function remainingTrack(
  payload: RecordingSegmentReadyPayload,
  prefix: readonly RecorderSegment[],
): { startMs: number; bytes: Uint8Array } {
  if (!payload.pairedCaptureId && prefix.length === 0) {
    return { startMs: 0, bytes: payload.bytes };
  }

  const pcm = payload.pairedCaptureId ? payload.bytes : getAsteriskWavPcm(payload.bytes, "closed");
  const bytesPerMs = ASTERISK_WAV_SAMPLE_RATE * ASTERISK_WAV_SAMPLE_BYTES / 1000;
  const origin = Date.parse(payload.recordingStartedAt);
  if (
    !pcm || !Number.isFinite(origin) || !Number.isSafeInteger(payload.durationMs) ||
    payload.durationMs <= 0 ||
    (payload.pairedCaptureId
      ? pcm.byteLength !== payload.durationMs * bytesPerMs
      : Math.floor(pcm.byteLength / bytesPerMs) !== payload.durationMs)
  ) throw new RecordingEvidenceError("Closed PBX recording timeline is invalid");

  let throughMs = 0;
  for (const segment of [...prefix].sort((a, b) => a.startMs - b.startMs)) {
    const { startMs, endMs } = segment;
    if (
      startMs !== throughMs || !Number.isSafeInteger(endMs) ||
      endMs <= startMs || endMs > payload.durationMs ||
      Date.parse(segment.utcStart) !== origin + startMs ||
      Date.parse(segment.utcEnd) !== origin + endMs
    ) throw new RecordingEvidenceError("Closed PBX recording conflicts with the sealed timeline");

    const recorded = pcm.subarray(startMs * bytesPerMs, endMs * bytesPerMs);
    const legacyWholeWav = !payload.pairedCaptureId && startMs === 0 && endMs === payload.durationMs &&
      segment.byteLength === payload.bytes.byteLength &&
      segment.checksum === recordingChecksum(payload.bytes);
    if (!legacyWholeWav && (
      segment.byteLength !== recorded.byteLength ||
      segment.checksum !== recordingChecksum(recorded)
    )) throw new RecordingEvidenceError("Closed PBX recording differs from the sealed audio");
    throughMs = endMs;
  }

  return {
    startMs: throughMs,
    bytes: pcm.subarray(throughMs * bytesPerMs, payload.durationMs * bytesPerMs),
  };
}


interface TrackedSession {
  scope: RecordingScope;
  pairedCaptureId?: string | null;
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
   * not yet settled, keyed to that write's own completion promise. A
   * direction stays out of `segments` -- and so out of `maybeMintClosure`'s
   * own bidirectional check -- until its own fork promise actually
   * resolves, so a call that ends in the narrow window between a segment's
   * ARI completion and its durable persist/journal write landing can never
   * mint a closure claiming coverage that had not actually landed durably
   * yet. `onSegmentReady` also uses the promise itself (not just the
   * direction's busy/free state) to replay a real ARI completion that
   * arrives while a live pre-booking-checkpoint read (`sealLiveSegments`)
   * is still writing the same direction, instead of silently dropping the
   * one authoritative completion for that direction. */
  pendingWrites: Partial<Record<RecordingChannel, Promise<void>>>;
  stop: AbortController;
  ended: boolean;
  closed: boolean;
  /** `StasisCallController`'s own `startedAt` for this call's directional
   * recording arm -- the same wall-clock origin every segment's own
   * `utcStart`/`startMs=0` already uses, captured here from the first
   * segment that actually arrives so `maybeMintClosure` can compute the
   * real call's own elapsed duration on that exact origin. */
  recordingStartedAt?: string;
  /** Asterisk's timestamp for the carrier leg's StasisEnd. */
  callEndedAt?: string;
}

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

/** A closure is available once both tracks cover the provider's carrier
 * end and their immutable segment writes have been acknowledged. */
class PbxRecordingClosureLedger implements RecordingClosureLedger {
  constructor(
    private readonly closureCredentials: Map<string, ClosureCredentialEntry>,
    private readonly journal?: Pick<RecordingContinuationJournal, "read">,
  ) {}

  async resolve(
    credential: string,
    scope: RecordingScope,
  ): ReturnType<RecordingClosureLedger["resolve"]> {
    const entry = this.closureCredentials.get(credential);
    if (!entry || !isDeepStrictEqual(entry.scope, scope)) return null;
    const events = await this.journal?.read(entry.voiceSessionId, scope) ?? [];
    if (this.closureCredentials.get(credential) !== entry) return null;
    const checkpointRefs = events
      .filter((event) => event.kind === "checkpoint")
      .filter((event) => isDeepStrictEqual(event.scope, scope))
      .map((event) => event.payload);
    return {
      closedEventId: entry.closedEventId,
      endedAt: entry.endedAt,
      endMs: entry.endMs,
      checkpointRefs,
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
  journal?: Pick<RecordingContinuationJournal, "read">,
): RecordingContinuationSource & { readonly hasPendingPersistence: boolean } {
  const pendingPersistence = new Set<Promise<void>>();
  function trackPersistence(work: Promise<void>): Promise<void> {
    pendingPersistence.add(work);
    const settled = () => { pendingPersistence.delete(work); };
    void work.then(settled, settled);
    return work;
  }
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
    const endedAt = Date.parse(tracked.callEndedAt);
    const recordingStartedAt = Date.parse(tracked.recordingStartedAt ?? "");
    const realEndMs = endedAt - recordingStartedAt;
    if (
      !Number.isSafeInteger(realEndMs) ||
      realEndMs <= 0 ||
      shorter.endMs < realEndMs
    ) {
      tracked.closed = true;
      return;
    }
    tracked.closed = true;
    const credential = randomUUID();
    closureCredentials.set(credential, {
      voiceSessionId,
      scope: tracked.scope,
      closedEventId: `closure:${shorter.channel}`,
      endedAt: new Date(endedAt).toISOString(),
      endMs: realEndMs,
    });
    // ARI can send the verified carrier cutoff only once. Retry the same
    // closure while its subscription can still verify both stored tracks.
    // Carrier drain must retain the subscription until those retries settle.
    void trackPersistence(persistClosure(voiceSessionId, tracked, credential));
  }

  async function persistClosure(voiceSessionId: string, tracked: TrackedSession, credential: string) {
    const signal = tracked.stop.signal;
    try {
      for (const retryDelay of CLOSURE_RETRY_DELAYS_MS) {
        if (retryDelay > 0) await delay(retryDelay, undefined, { signal, ref: false });
        if (signal.aborted || sessions.get(voiceSessionId) !== tracked) break;
        try {
          await tracked.callbacks.closed(credential);
          return;
        } catch {
          // The callback verifies GCS readback and appends an immutable event.
        }
      }
    } catch {
      // Subscription teardown cancels a pending retry delay.
    }
    closureCredentials.delete(credential);
    if (!signal.aborted && sessions.get(voiceSessionId) === tracked) {
      tracked.closed = false;
      console.warn("[voice-media-worker] PBX recording closure was not persisted");
    }
  }

  /** UV-REC-002: the `sealLiveSegments` capability `RecordingContinuation.
   * sealConfirmedCheckpoint` calls when the journal does not yet cover a
   * pre-booking checkpoint's window. Synthesizes a `RecordingSegmentReadyPayload`
   * from the gateway's own live paired capture and runs it through the exact
   * same `remainingTrack`/`fork` path `onSegmentReady` below uses for a real
   * ARI completion, so a live mid-call read and the eventual end-of-call
   * segment can never both durably write the same bytes twice. Deliberately
   * never touches `tracked.segments`/`maybeMintClosure` -- a live read is
   * never "this direction's recording is done," only a prefix of it. */
  async function sealLiveSegments(
    voiceSessionId: string,
    scope: RecordingScope,
    throughMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const tracked = sessions.get(voiceSessionId);
    if (!tracked || !isDeepStrictEqual(tracked.scope, scope)) {
      throw new RecordingEvidenceError("No live PBX recording subscription for this session");
    }
    if (!pbxGateway.readActivePairedRecording) {
      throw new RecordingEvidenceError("No live paired recording source is configured");
    }
    if (tracked.ended) {
      throw new RecordingEvidenceError("Call has already ended; use the finalized recording instead");
    }
    const capture = await pbxGateway.readActivePairedRecording(
      voiceSessionId, tracked.scope.legId, signal,
    );
    if (sessions.get(voiceSessionId) !== tracked) {
      throw new RecordingEvidenceError("Recording source has changed while reading the live capture");
    }
    if (tracked.pairedCaptureId != null && tracked.pairedCaptureId !== capture.captureId) {
      throw new RecordingEvidenceError("Live paired recording capture identity changed");
    }
    if (capture.endMs < throughMs) {
      throw new RecordingEvidenceError("Live paired recording does not yet cover the requested checkpoint window");
    }
    tracked.pairedCaptureId ??= capture.captureId;
    tracked.recordingStartedAt ??= capture.utcStart;
    const bytesPerMs = ASTERISK_WAV_SAMPLE_RATE * ASTERISK_WAV_SAMPLE_BYTES / 1000;
    const origin = Date.parse(capture.utcStart);
    for (const [direction, raw] of [["in", capture.inbound], ["out", capture.outbound]] as const) {
      const channel = toRecordingChannel(direction);
      if (tracked.segments[channel] || tracked.pendingWrites[channel]) {
        throw new RecordingEvidenceError(
          "A recording segment write for this direction is already in flight",
        );
      }
      const payload: RecordingSegmentReadyPayload = {
        sessionId: voiceSessionId,
        channel: direction,
        bytes: raw.subarray(0, throughMs * bytesPerMs),
        durationMs: throughMs,
        recordingStartedAt: capture.utcStart,
        name: capture.captureId,
        pairedCaptureId: capture.captureId,
      };
      // Reserved synchronously -- before the journal read below ever
      // yields -- so a concurrent real ARI completion (`onSegmentReady`)
      // or another concurrent `sealLiveSegments` call can never also start
      // writing this same direction in the gap before this one's own write
      // is recorded as pending.
      const write = (async () => {
        const history = await journal?.read(voiceSessionId, tracked.scope) ?? [];
        const prefix = history
          .filter((event) => event.kind === "segment")
          .filter((event) => isDeepStrictEqual(event.scope, tracked.scope))
          .map((event) => event.payload)
          .filter((segment) => segment.channel === channel);
        const tail = remainingTrack(payload, prefix);
        if (tail.startMs === payload.durationMs) return;
        if (sessions.get(voiceSessionId) !== tracked || tracked.ended) {
          // The call ended while this live read/journal lookup was in
          // flight. Leave this direction untouched for the real end-of-call
          // completion to claim instead of racing it for the same bytes.
          throw new RecordingEvidenceError(
            "Call ended while sealing the live checkpoint segment",
          );
        }
        const credential = randomUUID();
        forkCredentials.set(credential, { voiceSessionId, scope: tracked.scope, channel });
        try {
          await tracked.callbacks.fork({
            credential,
            input: {
              ...tracked.scope,
              channel,
              startMs: tail.startMs,
              endMs: payload.durationMs,
              utcStart: new Date(origin + tail.startMs).toISOString(),
              utcEnd: new Date(origin + payload.durationMs).toISOString(),
              bytes: tail.bytes,
            },
          });
        } catch (error) {
          forkCredentials.delete(credential);
          throw error;
        }
      })();
      tracked.pendingWrites[channel] = write;
      try {
        await trackPersistence(write);
      } finally {
        delete tracked.pendingWrites[channel];
      }
    }
  }

  return {
    get hasPendingPersistence() { return pendingPersistence.size > 0; },
    sealLiveSegments,
    ingress: new PbxRecorderIngress(forkCredentials),
    closure: new PbxRecordingClosureLedger(closureCredentials, journal),
    subscribe(voiceSessionId, scope, callbacks) {
      const tracked: TrackedSession = {
        scope,
        callbacks,
        segments: {},
        pendingWrites: {},
        stop: new AbortController(),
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
        if (tracked.segments[channel]) {
          // Already sealed -- a replayed ARI completion for the same
          // direction is never re-forked.
          return;
        }
        const inFlight = tracked.pendingWrites[channel];
        if (inFlight) {
          // A live pre-booking-checkpoint read (`sealLiveSegments`) is
          // already writing this direction. This ARI completion is the
          // one authoritative, final fact for the direction and must
          // never be silently dropped for racing it -- replay it once
          // that write settles instead.
          void inFlight.catch(() => {}).then(() => {
            if (sessions.get(voiceSessionId) === tracked) onSegmentReady(payload);
          });
          return;
        }
        tracked.recordingStartedAt ??= payload.recordingStartedAt;
        const pairedCaptureId = payload.pairedCaptureId ?? null;
        if (tracked.pairedCaptureId === undefined) tracked.pairedCaptureId = pairedCaptureId;
        const segment: TrackedSegment = {
          channel,
          endMs: payload.durationMs,
        };
        const credential = randomUUID();
        forkCredentials.set(credential, {
          voiceSessionId,
          scope: tracked.scope,
          channel,
        });
        // `tracked.segments[channel]` is only set, and `maybeMintClosure`
        // only re-checked, once this direction's own durable write
        // (immutable store + journal append) has actually settled -- not
        // the instant its ARI completion is observed. Sealing the
        // segment first and persisting after (the prior shape) let a
        // call ending in that window mint a closure claiming coverage
        // that had not actually landed durably yet.
        const write = Promise.resolve()
          .then(async () => {
            const history = await journal?.read(voiceSessionId, tracked.scope) ?? [];
            const prefix = history
              .filter((event) => event.kind === "segment")
              .filter((event) => isDeepStrictEqual(event.scope, tracked.scope))
              .map((event) => event.payload)
              .filter((segment) => segment.channel === channel);
            const origin = Date.parse(payload.recordingStartedAt);
            if (
              sessions.get(voiceSessionId) !== tracked ||
              tracked.recordingStartedAt !== payload.recordingStartedAt ||
              tracked.pairedCaptureId !== pairedCaptureId
            ) throw new RecordingEvidenceError("Closed PBX recording source has changed");
            const tail = remainingTrack(payload, prefix);
            if (tail.startMs === payload.durationMs) return;
            await tracked.callbacks.fork({
              credential,
              input: {
                ...tracked.scope,
                channel,
                startMs: tail.startMs,
                endMs: payload.durationMs,
                utcStart: new Date(origin + tail.startMs).toISOString(),
                utcEnd: new Date(origin + payload.durationMs).toISOString(),
                bytes: tail.bytes,
              },
            });
          })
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
          });
        tracked.pendingWrites[channel] = write;
        void trackPersistence(write).finally(() => {
          if (tracked.pendingWrites[channel] === write) delete tracked.pendingWrites[channel];
        });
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
          tracked.stop.abort();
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
