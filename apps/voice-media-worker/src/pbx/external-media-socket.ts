import { randomUUID } from "node:crypto";

import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "./pbx-websocket-transport";
import {
  buildFlushMediaCommand,
  buildHangupCommand,
  buildStartMediaBufferingCommand,
  buildStopMediaBufferingCommand,
} from "./external-media-protocol";
import type {
  ExternalMediaTextFrameResult,
  StasisCallController,
} from "./stasis-call-controller";

export interface PbxPlaybackFence {
  connectionId: string;
  generation: number;
}

export interface PbxPlaybackBoundary {
  connectionId: string;
  sessionId: string;
  markerId: string;
}

export interface ExternalMediaSocketCallbacks {
  /** Fired once this leg's `MEDIA_START` greeting is parsed, validated
   * against the carrier media contract, and confirmed paired by
   * `StasisCallController` -- only after this fires is the session ready
   * to receive outbound audio via `sendAudio`. */
  onReady?: (sessionId: string) => void;
  /** Inbound (carrier -> worker) audio frame. Never fired before
   * `onReady`. */
  onInboundAudio?: (sessionId: string, chunk: Uint8Array) => void;
  onClosed?: (reason: string) => void;
  /** Optional authoritative binding check (e.g. `StasisCallController.isMediaConnectionCurrent`).
   * When present and returning `false`, this socket is permanently invalidated for sending,
   * draining, tail padding, playout, and playback-boundary completion without closing the
   * transport or sending `HANGUP` (preserving `StasisEnd` archival). */
  isConnectionCurrent?: () => boolean;
}

/** Bounded backpressure queue for outbound audio while Asterisk's own
 * `MEDIA_XOFF` is asserted. Favors recent audio over stale, already-late
 * audio: once full, the OLDEST queued frame is dropped to make room for
 * the newest, rather than growing without bound under sustained XOFF. */
const MAX_QUEUED_AUDIO_FRAMES = 200;

/** Most PBX frames a readback may leave unplayed. Asterisk 22.12.0 silently
 * ignores audio once 1,000 frames wait in its queue and sends `MEDIA_XOFF` at
 * 900 (chan_websocket.c L144-L146, L1028-L1032). The readback players hand over
 * frame after frame without yielding to the event loop, so on its own that
 * `MEDIA_XOFF` is read only after the whole readback was sent. */
const MAX_UNPLAYED_READBACK_FRAMES = 500;

/** A readback at that limit resumes in steps of this much audio. */
const READBACK_REFILL_MS = 1_000;

/** Both allowed carrier codecs are 8 kHz, 8-bit G.711. */
const CARRIER_BYTES_PER_MS = 8;

function settle(entry: QueuedAudio, transmitted: boolean): void {
  if (entry.done) return;
  entry.done = true;
  if (transmitted) entry.onTransmitted?.();
  else entry.onDiscarded?.();
}

interface QueuedAudio {
  chunk: Uint8Array;
  sent: boolean;
  /** Set once exactly one of the two callbacks has been called. */
  done?: boolean;
  onTransmitted?: () => void;
  onDiscarded?: () => void;
  /** A marker, not audio: ends the response audio queued before it. */
  segmentEnd?: "complete" | "discard";
  /** Controlled playback fence that owns this queued frame, if any. */
  playbackFence?: PbxPlaybackFence;
}

/**
 * Owns one call's outbound chan_websocket connection to Asterisk
 * (`connection_type: "server"`, per `StasisCallController`'s own doc --
 * this worker is the one dialing out once it learns the connection id ARI
 * handed back). Speaks the pinned Asterisk 22.12.0 plain-text/binary
 * protocol (`./external-media-protocol.ts`) and respects the
 * `MEDIA_XOFF`/`MEDIA_XON` backpressure contract for every frame this
 * worker itself sends -- `StasisCallController.handleExternalMediaTextFrame`
 * remains the single source of truth for whether a text frame is
 * recognized/authorized; this class only reacts to its verdicts and owns
 * the actual socket and audio queue.
 */
export class ExternalMediaSocket {
  private ready = false;
  private sessionId: string | undefined;
  private paused = false;
  /** Each queued entry keeps its own `onTransmitted` callback (rather than
   * a side Map keyed by chunk identity) so `flushQueue` can fire the right
   * caller's confirmation the instant THAT exact frame actually reaches
   * the wire (UV-NATIVE-002 XOFF/XON sent-accounting) without any
   * chunk-identity bookkeeping of its own. */
  private readonly queue: QueuedAudio[] = [];
  private closed = false;
  private invalidated = false;
  private detached = false;
  private optimalFrameSize: number | undefined;
  private playbackGeneration = 0;
  private playbackCapture?: { fence: PbxPlaybackFence; sentAudio: boolean };
  private pendingBoundary?: {
    markerId: string;
    noLaterAudio: boolean;
    finish: (error?: Error) => void;
  };
  /** Estimated time at which the PBX has played everything sent so far. */
  private playedUntil = 0;
  /** Sub-frame tail of the last speech chunk, kept in order for the next
   * write. The PBX drops a tail shorter than its frame size, so it is never
   * sent alone nor counted as playable time. */
  private frameCarry: Uint8Array = new Uint8Array(0);
  /** Who owns each byte of `frameCarry`, in order. An entry settles only
   * when its last byte has left in a whole frame; discarding the carry
   * discards them instead, so no callback ever reports unsent audio. */
  private carryOwners: { entry: QueuedAudio; bytes: number }[] = [];
  private clearingHandoff = false;
  private readbackTimer?: ReturnType<typeof setTimeout>;
  private playout?: {
    frame: Uint8Array;
    current: () => boolean;
    timer: ReturnType<typeof setInterval>;
    onlyClockFrames: boolean;
  };

  constructor(
    private readonly connectionId: string,
    private readonly socket: PbxWebSocketLike,
    private readonly controller: Pick<StasisCallController, "handleExternalMediaTextFrame">,
    private readonly callbacks: ExternalMediaSocketCallbacks = {},
  ) {
    this.socket.addEventListener("message", (event) =>
      this.handleMessage(event),
    );
    this.socket.addEventListener("close", () =>
      this.handleTransportDetach("socket_closed"),
    );
    this.socket.addEventListener("error", () =>
      this.handleTransportDetach("socket_error"),
    );
  }

  /** The transport itself going away -- distinct from this worker's own
   * `close()` (which also tries to notify Asterisk first via `HANGUP`).
   * Whatever is still queued locally can never reach a wire that no
   * longer exists, so it is discarded here the same way a caller-
   * initiated `flush()` would discard it, rather than left reported as
   * queued forever (UV-NATIVE-002 review r5: "transport close"
   * settlement -- the prior code marked `closed` but never drained
   * `this.queue`, so any chunk still waiting behind `MEDIA_XOFF`/pre-
   * `MEDIA_START` at the moment the carrier dropped stayed stuck as
   * queued with no further event ever able to settle it). Safe to call
   * more than once (e.g. both "error" and the "close" that typically
   * follows it) -- `this.queue.splice` leaves nothing to drain the
   * second time.
   */
  private handleTransportDetach(reason: string): void {
    this.stopPairedPlayout();
    this.discardCarry();
    this.closed = true;
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    for (const entry of discarded) settle(entry, false);
    if (this.detached) return;
    this.detached = true;
    this.callbacks.onClosed?.(reason);
  }

  ensureConnectionCurrent(): boolean {
    if (this.closed || this.invalidated) return false;
    if (
      this.callbacks.isConnectionCurrent &&
      !this.callbacks.isConnectionCurrent()
    ) {
      this.invalidateConnection();
      return false;
    }
    return true;
  }

  private invalidateConnection(): void {
    this.invalidated = true;
    this.stopPairedPlayout();
    this.discardCarry();
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    for (const entry of discarded) settle(entry, false);
  }

  private handleMessage(event: PbxWebSocketEvent): void {
    if (this.closed) return;
    const data = event.data;
    if (data === undefined) return;
    if (typeof data === "string") {
      this.handleTextFrame(data);
      return;
    }
    if (!this.ready || !this.sessionId || !this.ensureConnectionCurrent()) {
      // Binary audio arriving before this leg's own MEDIA_START is
      // confirmed (or after the bound leg ended) is never forwarded.
      return;
    }
    const chunk =
      data instanceof Buffer ? new Uint8Array(data) : new Uint8Array(data);
    this.callbacks.onInboundAudio?.(this.sessionId, chunk);
  }

  private handleTextFrame(text: string): void {
    if (!this.ensureConnectionCurrent()) return;
    const result: ExternalMediaTextFrameResult =
      this.controller.handleExternalMediaTextFrame(this.connectionId, text);
    switch (result.kind) {
      case "media_start":
        this.ready = true;
        this.sessionId = result.sessionId;
        this.optimalFrameSize = result.optimalFrameSize;
        if (!this.ensureConnectionCurrent()) return;
        this.callbacks.onReady?.(result.sessionId);
        if (!this.ensureConnectionCurrent()) return;
        this.flushQueue();
        return;
      case "xoff":
        if (!this.ensureConnectionCurrent()) return;
        this.paused = true;
        if (this.playout) this.playout.onlyClockFrames = false;
        // The PBX sends this before it starts ignoring audio, and on the same
        // connection as the playback marker. A readback confirmed without one
        // therefore lost nothing; one that saw it cannot be proven whole.
        if (this.playbackCapture) this.invalidatePlaybackBoundary();
        return;
      case "xon":
        if (!this.ensureConnectionCurrent()) return;
        this.paused = false;
        this.flushQueue();
        this.refillPairedPlayout();
        return;
      case "dtmf_end":
        // A matching connection ID cannot substitute for this socket's own
        // MEDIA_START. Only carrier ARI supplies input.
        if (!this.ready) this.close();
        return;
      case "media_buffering_completed":
        if (!this.ensureConnectionCurrent()) return;
        if (
          this.sessionId === result.sessionId &&
          this.pendingBoundary?.markerId === result.markerId
        ) {
          this.pendingBoundary.finish();
        }
        return;
      case "rejected":
        // Fail closed: an unrecognized/invalid/replayed text frame on
        // this connection closes it rather than guessing its meaning.
        this.close();
        return;
    }
  }

  /** Queues (rather than drops) outbound audio before this leg's own
   * `MEDIA_START` handshake has confirmed it is ready, while `MEDIA_XOFF`
   * is asserted, and while a readback has `MAX_UNPLAYED_READBACK_FRAMES`
   * unplayed -- flushing in order once ready (and once `MEDIA_XON` arrives,
   * or enough has played). Sending audio to Asterisk before it has told us
   * this connection is attached to a real channel is meaningless at best;
   * queuing (never dropping outright) is what
   * tolerates a caller that starts producing audio before this leg's own
   * handshake has necessarily completed.
   *
   * Returns `"queued"` when this exact frame has NOT yet reached the wire
   * (including when this socket is already `closed`, which drops it
   * outright -- that frame will never transmit, so it must never be
   * reported as sent either); `undefined` means it was handed to the
   * socket immediately -- `onTransmitted` still fires synchronously, right
   * here, for that case too (UV-NATIVE-002 review r6: the caller's own
   * transport-capacity accounting is released by that callback, not by the
   * return value, so an immediate send must settle exactly the same as a
   * queued one, never leaving its own share of capacity stuck as if it
   * were still outstanding). `onTransmitted` otherwise fires later --
   * exactly once, from `flushQueue` -- the instant THIS frame actually
   * reaches the wire; a frame dropped by the bounded-queue eviction below,
   * or one abandoned in `flush()`, instead fires `onDiscarded` exactly once
   * (never `onTransmitted` -- UV-NATIVE-002: a discarded frame must never
   * be reported sent, but must still settle out of the caller's own
   * "queued" accounting rather than staying reported as queued forever). */
  sendAudio(
    chunk: Uint8Array,
    onTransmitted?: () => void,
    onDiscarded?: () => void,
    playbackFence?: PbxPlaybackFence,
  ): void | "queued" {
    if (!this.ensureConnectionCurrent()) {
      onDiscarded?.();
      return "queued";
    }
    if (playbackFence && this.playbackCapture?.fence !== playbackFence) {
      onDiscarded?.();
      return "queued";
    }
    // A write attempt, including queued or silent audio, invalidates
    // the queue guarantee before any transport callbacks can run.
    if (this.pendingBoundary) this.pendingBoundary.noLaterAudio = false;
    if (this.playout) this.playout.onlyClockFrames = false;
    const entry: QueuedAudio = {
      chunk,
      sent: false,
      ...(onTransmitted ? { onTransmitted } : {}),
      ...(onDiscarded ? { onDiscarded } : {}),
      ...(playbackFence ? { playbackFence } : {}),
    };
    this.queue.push(entry);
    this.flushQueue();
    while (this.exceedsQueueLimit()) {
      this.invalidatePlaybackBoundary();
      if (this.ready && !this.paused) {
        // Only the readback limit held this audio. Giving up the readback
        // proof lifts the limit, so nothing is dropped here because of it.
        this.flushQueue();
      } else {
        if (!this.frameCarry.byteLength && !this.queue.length) break;
        this.evictOldestQueuedAudio();
      }
    }
    if (!entry.sent) return "queued";
  }

  private exceedsQueueLimit(): boolean {
    const size = this.optimalFrameSize;
    const reframing = Boolean(size && this.playout && !this.playbackCapture);
    if (reframing && size) {
      return this.queuedCarrierBytes(size) > MAX_QUEUED_AUDIO_FRAMES * size;
    }
    if (size && size > 0) {
      return (
        this.queuedAudioEntryCount() > MAX_QUEUED_AUDIO_FRAMES ||
        this.queuedCarrierBytes(size) > MAX_QUEUED_AUDIO_FRAMES * size
      );
    }
    return this.queuedAudioEntryCount() > MAX_QUEUED_AUDIO_FRAMES;
  }

  private queuedCarrierBytes(size: number): number {
    const reframing = Boolean(this.playout && !this.playbackCapture);
    let total = 0;
    let segBytes = this.frameCarry.byteLength;
    for (const entry of this.queue) {
      if (entry.segmentEnd) {
        if (segBytes > 0) {
          total += reframing ? Math.ceil(segBytes / size) * size : segBytes;
          segBytes = 0;
        }
        continue;
      }
      segBytes += entry.chunk.byteLength;
    }
    total += segBytes;
    return total;
  }

  private queuedAudioEntryCount(): number {
    let count = 0;
    for (const entry of this.queue) {
      if (!entry.segmentEnd) count++;
    }
    return count;
  }

  private evictOldestQueuedAudio(): void {
    const size = this.optimalFrameSize;
    const reframing = Boolean(size && this.playout && !this.playbackCapture);
    if (this.frameCarry.byteLength > 0) {
      let evictedBytes = this.frameCarry.byteLength;
      this.discardCarry();
      if (this.queue[0]?.segmentEnd) {
        while (this.queue[0]?.segmentEnd) this.queue.shift();
        return;
      }
      if (reframing && size && evictedBytes % size !== 0) {
        while (this.queue.length > 0) {
          const next = this.queue[0];
          if (!next || next.segmentEnd) break;
          const remainder = size - (evictedBytes % size);
          if (next.chunk.byteLength > remainder) break;
          this.queue.shift();
          evictedBytes += next.chunk.byteLength;
          settle(next, false);
          if (evictedBytes % size === 0) break;
        }
      }
      while (this.queue[0]?.segmentEnd) this.queue.shift();
      return;
    }
    // Dropping a leading boundary resets alignment for the following segment.
    while (this.queue[0]?.segmentEnd) {
      this.queue.shift();
    }
    const evicted = this.queue.shift();
    if (!evicted) return;
    let evictedBytes = evicted.chunk.byteLength;
    settle(evicted, false);
    // On a reframing leg, if eviction removed part of a split frame, drop the
    // remainder of that same partial frame (without crossing a segment boundary)
    // so surviving entries stay frame-aligned.
    if (reframing && size && evictedBytes % size !== 0) {
      while (this.queue.length > 0) {
        const next = this.queue[0];
        if (!next || next.segmentEnd) break;
        const remainder = size - (evictedBytes % size);
        if (next.chunk.byteLength > remainder) break;
        this.queue.shift();
        evictedBytes += next.chunk.byteLength;
        settle(next, false);
        if (evictedBytes % size === 0) break;
      }
    }
    // Never leave a leading segmentEnd marker with no carry ahead of it.
    while (this.queue[0]?.segmentEnd) {
      this.queue.shift();
    }
  }

  /**
   * UV-NATIVE-002 barge-in: discards every outbound frame this worker has
   * queued locally (under `MEDIA_XOFF`, or before `MEDIA_START`) that was
   * never actually handed to the socket, and separately asks Asterisk
   * itself to discard whatever it has already received for this leg and
   * may still be draining (`FLUSH_MEDIA`, ./external-media-protocol.ts) --
   * the two distinct buffers a caller barge-in must clear, neither of which
   * `sendAudio`'s own XOFF/XON queuing can see once a frame has left it.
   * The local queue is always discarded synchronously, even when the wire
   * command itself cannot be sent (already closed): the `VoiceMediaOutputSink.
   * clear()` contract this backs documents that case as a thrown error, not
   * a silent no-op, so a caller (the output fence) can tell a confirmed
   * flush from one it could not verify.
   */
  flush(): void {
    const current = this.ensureConnectionCurrent();
    const idle = this.playout;
    const onlyIdle = idle?.onlyClockFrames && !this.paused &&
      !this.queue.length && !this.pendingBoundary && !this.playbackCapture?.sentAudio;
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    // The old tail must never reach the next response, even when the wire
    // command below fails, so it goes before anything can throw.
    this.discardCarry();
    for (const entry of discarded) settle(entry, false);
    if (this.closed || !current) {
      throw new Error(
        "pbx_media_flush_failed: ExternalMediaSocket is already closed.",
      );
    }
    // Repeated interruptions must not empty the only remaining clock
    // frames. Never infer this from elapsed time or from the payload.
    // Even a silent application write requires another physical clear.
    if (onlyIdle && this.playout === idle && idle.onlyClockFrames && idle.current()) {
      this.refillPairedPlayout();
      if (this.closed || this.invalidated) throw new Error("pbx_media_flush_failed: paired playout closed");
      return;
    }
    if (idle) idle.onlyClockFrames = false;
    this.socket.send(buildFlushMediaCommand());
    if (idle) idle.onlyClockFrames = true;
    // The PBX drops its whole queue (chan_websocket.c L880-L888).
    this.playedUntil = 0;
    // A cleared queue can miss the next 20 ms bridge tick before our timer
    // runs, including when a caller barges in with no pending response.
    this.refillPairedPlayout();
    if (this.closed || this.invalidated) throw new Error("pbx_media_flush_failed: paired playout closed");
  }

  /** Keep the authorized, two-party softmix peer clocked between prompts.
   * Only the wire gets idle frames. They never mark a playback fence sent,
   * settle queued speech, stand in for received audio or write a recording. */
  startPairedPlayout(format: string, current: () => boolean): void {
    if (!this.ensureConnectionCurrent()) return;
    const size = this.optimalFrameSize;
    if (
      this.playout ||
      !this.ready ||
      this.closed ||
      !size ||
      ![80, 160, 240].includes(size) ||
      (format !== "ulaw" && format !== "alaw") ||
      !current()
    ) {
      return;
    }
    const frame = new Uint8Array(size).fill(format === "ulaw" ? 0xff : 0xd5);
    this.startCarrierClock(frame, current);
  }

  private startCarrierClock(frame: Uint8Array, current: () => boolean): void {
    const timer = setInterval(() => this.refillPairedPlayout(), 40);
    timer.unref();
    this.playout = { frame, current, timer, onlyClockFrames: false };
    this.refillPairedPlayout();
  }

  get isClearingHandoff(): boolean {
    return this.clearingHandoff;
  }

  /** A change of speaker requires a physical clear, even after a playback
   * marker. Only a live, already authorised carrier can resume idle frames.
   * Failed clears disable this media socket without inventing a hangup. */
  flushForHandoff(): void {
    if (this.clearingHandoff || !this.ensureConnectionCurrent()) {
      throw new Error("pbx_handoff_clear_unavailable");
    }
    this.clearingHandoff = true;
    try {
      const previous = this.playout;
      this.stopPairedPlayout();
      this.flush();
      if (previous && !this.playout && this.ensureConnectionCurrent() && previous.current()) {
        this.startCarrierClock(previous.frame, previous.current);
      }
      if (!this.ensureConnectionCurrent()) throw new Error("pbx_handoff_clear_detached");
    } catch (error) {
      this.invalidateConnection();
      throw error;
    } finally {
      this.clearingHandoff = false;
    }
  }

  /** Returns the active carrier frame size and the number of speech bytes
   * currently pending in the active segment's partial frame when this leg
   * re-frames outbound speech into fixed carrier frames. Returns undefined
   * when this leg forwards chunks as-is. */
  getReframingState(): { frameSize: number; pendingTailBytes: number } | undefined {
    const size = this.optimalFrameSize;
    if (!this.ensureConnectionCurrent() || !size || !this.playout || this.playbackCapture) {
      return undefined;
    }
    let lastComplete = -1;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.segmentEnd === "complete") {
        lastComplete = i;
        break;
      }
    }
    let pending = lastComplete === -1 ? this.frameCarry.byteLength : 0;
    for (let i = lastComplete + 1; i < this.queue.length; i++) {
      const entry = this.queue[i];
      if (entry) pending += entry.chunk.byteLength;
    }
    return { frameSize: size, pendingTailBytes: pending % size };
  }

  /** Marks the end of one response's audio. `complete` finishes a trailing
   * partial frame with idle samples so the heard speech is on the wire and
   * settles as sent; `discard` (cancelled response) drops the tail and
   * reports it as never sent, so it cannot join the next response. */
  endAudioSegment(mode: "complete" | "discard"): void {
    if (!this.ensureConnectionCurrent()) return;
    if (this.playbackCapture) {
      this.discardCarry();
      return;
    }
    if (mode === "discard") {
      let lastComplete = -1;
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]?.segmentEnd === "complete") {
          lastComplete = i;
          break;
        }
      }
      if (lastComplete === -1) {
        this.discardCarry();
        const discarded = this.queue.splice(0, this.queue.length);
        for (const entry of discarded) settle(entry, false);
      } else {
        const discarded = this.queue.splice(lastComplete + 1);
        for (const entry of discarded) settle(entry, false);
      }
      return;
    }
    if (this.queue.length || this.paused || !this.ready) {
      if (!this.queue.length && !this.frameCarry.length) return;
      if (this.queue[this.queue.length - 1]?.segmentEnd === "complete") return;
      this.queue.push({
        chunk: new Uint8Array(0),
        sent: false,
        segmentEnd: "complete",
      });
      return;
    }
    this.endAudioSegmentNow("complete");
  }

  private endAudioSegmentNow(mode: "complete" | "discard"): void {
    if (!this.frameCarry.length) return;
    const size = this.optimalFrameSize;
    const idle = this.playout;
    if (
      mode === "discard" ||
      !size ||
      !idle ||
      this.playbackCapture ||
      !this.ensureConnectionCurrent() ||
      !idle.current()
    ) {
      this.discardCarry();
      return;
    }
    const pad = new Uint8Array(size - this.frameCarry.length).fill(idle.frame[0] ?? 0xff);
    try {
      this.transmitAudio(pad);
    } catch {
      this.discardCarry();
      throw new Error("pbx_media_segment_end_failed");
    }
  }

  private discardCarry(): void {
    this.frameCarry = new Uint8Array(0);
    const owners = this.carryOwners;
    this.carryOwners = [];
    for (const { entry } of owners) settle(entry, false);
  }

  private stopPairedPlayout(): void {
    if (!this.playout) return;
    clearInterval(this.playout.timer);
    delete this.playout;
    this.discardCarry();
  }

  private refillPairedPlayout(): void {
    const idle = this.playout;
    if (!idle) return;
    if (!this.ensureConnectionCurrent()) {
      return;
    }
    if (!idle.current()) {
      this.stopPairedPlayout();
      return;
    }
    // A renderer can reserve a fence well before it has any speech to
    // send. A STOP marker already on the wire also separates queued idle
    // frames from the preceding prompt.
    if (
      this.paused ||
      this.queue.length ||
      (this.playbackCapture?.sentAudio && !this.pendingBoundary)
    ) {
      return;
    }
    const now = performance.now();
    const duration = idle.frame.byteLength / CARRIER_BYTES_PER_MS;
    // Bound added latency. Never try to reconstruct a missed interval.
    const target = now + 160;
    try {
      while (this.playedUntil < target) {
        // A synchronous transport callback can stop, replace or pause
        // this clock before the next frame of the same refill.
        if (this.playout !== idle || this.paused || !this.ensureConnectionCurrent()) return;
        if (!idle.current()) {
          this.stopPairedPlayout();
          return;
        }
        this.socket.send(idle.frame);
        if (this.playout !== idle) return;
        this.playedUntil = Math.max(now, this.playedUntil) + duration;
      }
    } catch (error) {
      // During the physical handoff clear, let the caller invalidate the
      // media leg. The first idle frame must not trigger a carrier hangup.
      if (this.clearingHandoff) throw error;
      this.close();
    }
  }

  /** Capture before producing a controlled readback. Any audio loss or clear
   * invalidates the fence, even if it occurs before the marker is sent.
   */
  capturePlaybackFence(): PbxPlaybackFence {
    if (
      !this.ready || !this.ensureConnectionCurrent() || this.paused ||
      this.queue.length !== 0 || this.pendingBoundary
    ) {
      throw new Error("pbx_playback_boundary_unavailable");
    }
    const fence = {
      connectionId: this.connectionId,
      generation: ++this.playbackGeneration,
    };
    this.playbackCapture = { fence, sentAudio: false };
    return fence;
  }

  private discardQueuedFenceEntries(fence: PbxPlaybackFence): QueuedAudio[] {
    const discarded: QueuedAudio[] = [];
    let kept = 0;
    for (const entry of this.queue) {
      if (entry.playbackFence === fence) {
        discarded.push(entry);
      } else {
        this.queue[kept++] = entry;
      }
    }
    this.queue.length = kept;
    return discarded;
  }

  /** Revokes an uncompleted playback reservation for `fence` only.
   * Late cleanup for an already-settled, invalidated, or superseded fence is
   * a no-op so it can never disrupt a newer readback or the paired playout
   * clock on this leg. */
  releasePlaybackFence(fence: PbxPlaybackFence): void {
    const discarded = this.discardQueuedFenceEntries(fence);
    const capture = this.playbackCapture;
    const ownsCapture = Boolean(capture && capture.fence === fence);
    if (!ownsCapture) {
      for (const entry of discarded) settle(entry, false);
      return;
    }
    if (!this.ensureConnectionCurrent()) {
      for (const entry of discarded) settle(entry, false);
      return;
    }
    this.playbackGeneration++;
    delete this.playbackCapture;
    clearTimeout(this.readbackTimer);
    delete this.readbackTimer;
    this.pendingBoundary?.finish(
      new Error("pbx_playback_boundary_invalidated"),
    );
    for (const entry of discarded) settle(entry, false);
    if (this.ready && !this.paused && this.ensureConnectionCurrent()) {
      if (this.queue.length) {
        try {
          this.flushQueue();
        } catch {
          this.close();
          return;
        }
      }
      this.refillPairedPlayout();
    }
  }

  /** Call only after every readback frame has confirmed transmission. The
   * marker proves release by the PBX queue for this leg, not carrier receipt.
   */
  async awaitPlaybackBoundary(
    fence: PbxPlaybackFence,
    signal: AbortSignal,
  ): Promise<PbxPlaybackBoundary> {
    if (!this.ensureConnectionCurrent()) {
      throw new Error("pbx_playback_boundary_invalidated");
    }
    if (this.playbackCapture?.fence !== fence) {
      throw new Error("pbx_playback_fence_stale");
    }
    const sessionId = this.sessionId;
    if (!sessionId || !this.ready || this.closed || this.queue.length !== 0 || this.pendingBoundary) {
      throw new Error("pbx_playback_boundary_unavailable");
    }
    if (!this.playbackCapture.sentAudio) {
      throw new Error("pbx_playback_boundary_audio_missing");
    }
    if (signal.aborted) throw new Error("pbx_playback_boundary_aborted");
    const markerId = randomUUID();
    const idle = this.playout;
    let stopSent = false;
    return new Promise((resolve, reject) => {
      const abort = () => finish(new Error("pbx_playback_boundary_aborted"));
      const finish = (error?: Error) => {
        if (this.pendingBoundary?.markerId !== markerId) return;
        const noLaterAudio = this.pendingBoundary.noLaterAudio;
        delete this.pendingBoundary;
        delete this.playbackCapture;
        signal.removeEventListener("abort", abort);
        if (!error && !this.ensureConnectionCurrent()) {
          error = new Error("pbx_playback_boundary_invalidated");
        }
        if (error) {
          reject(error);
          return;
        }
        // In Asterisk 22.12.0, STOP puts its event behind earlier audio
        // in this leg's FIFO. Only dequeue emits it (chan_websocket.c
        // 500-555, 671-717, 834-848). This says nothing about receipt
        // by the caller, or about application audio after the marker.
        if (
          idle && this.playout === idle && stopSent && noLaterAudio &&
          !this.paused && !this.queue.length && !signal.aborted &&
          this.sessionId === sessionId && this.isPlaybackFenceCurrent(fence) &&
          idle.current()
        ) {
          idle.onlyClockFrames = true;
        }
        resolve({ connectionId: this.connectionId, sessionId, markerId });
      };
      this.pendingBoundary = { markerId, finish, noLaterAudio: true };
      signal.addEventListener("abort", abort, { once: true });
      try {
        // 22.12.0 answers STOP with `ERROR` unless buffering is on, and refuses
        // a second START (chan_websocket.c L799-L802, L825-L828). Sent as a
        // pair, they leave buffering off for the next readback.
        this.socket.send(buildStartMediaBufferingCommand());
        this.socket.send(buildStopMediaBufferingCommand(markerId));
        stopSent = true;
      } catch {
        finish(new Error("pbx_playback_boundary_send_failed"));
      }
    });
  }

  isPlaybackFenceCurrent(fence: PbxPlaybackFence): boolean {
    return this.ready && this.ensureConnectionCurrent() && fence.connectionId === this.connectionId &&
      fence.generation === this.playbackGeneration;
  }

  private invalidatePlaybackBoundary(): void {
    this.playbackGeneration++;
    delete this.playbackCapture;
    clearTimeout(this.readbackTimer);
    delete this.readbackTimer;
    this.pendingBoundary?.finish(new Error("pbx_playback_boundary_invalidated"));
  }

  /** Whether a live readback must let the PBX play first. The estimate covers
   * all audio on this leg, because speech sent before the readback may still be
   * in the PBX queue. Audio outside a readback is never held here. */
  private readbackMustWait(): boolean {
    if (!this.playbackCapture || this.pendingBoundary || !this.optimalFrameSize)
      return false;
    const limitMs =
      (MAX_UNPLAYED_READBACK_FRAMES * this.optimalFrameSize) /
      CARRIER_BYTES_PER_MS;
    const excessMs = this.playedUntil - performance.now() - limitMs;
    if (excessMs < 0) return false;
    this.readbackTimer ??= setTimeout(() => {
      delete this.readbackTimer;
      if (!this.ensureConnectionCurrent()) return;
      try {
        this.flushQueue();
      } catch {
        this.close();
      }
    }, excessMs + READBACK_REFILL_MS);
    return true;
  }

  /** Returns true when `entry` (if any) is fully on the wire; false when
   * part of it still waits in the frame carry. */
  private transmitAudio(input: Uint8Array, entry?: QueuedAudio): boolean {
    if (this.playout) this.playout.onlyClockFrames = false;
    const size = this.optimalFrameSize;
    let chunk = input;
    let settled = true;
    const sendingClock = this.playout;
    // Only an authorized, clocked leg re-frames; fenced readbacks keep their
    // strict check below and every other leg sends chunks unchanged.
    if (size && this.playout && !this.playbackCapture) {
      if (this.frameCarry.length) {
        const joined = new Uint8Array(this.frameCarry.length + input.byteLength);
        joined.set(this.frameCarry, 0);
        joined.set(input, this.frameCarry.length);
        chunk = joined;
      }
      const whole = chunk.byteLength - (chunk.byteLength % size);
      const owners = this.carryOwners;
      if (entry) owners.push({ entry, bytes: input.byteLength });
      const tail = chunk.slice(whole);
      chunk = chunk.subarray(0, whole);
      if (chunk.byteLength !== 0) {
        try {
          this.socket.send(chunk);
        } catch (error) {
          this.discardCarry();
          this.invalidatePlaybackBoundary();
          throw error;
        }
      }
      if (this.playout !== sendingClock) return false;
      this.frameCarry = tail;
      // Only entries whose last byte went out in a whole frame settle.
      let left = whole;
      while (owners.length && owners[0]!.bytes <= left) {
        const done = owners.shift()!;
        left -= done.bytes;
        if (done.entry !== entry) {
          done.entry.sent = true;
          settle(done.entry, true);
        }
      }
      if (owners.length) owners[0]!.bytes -= left;
      settled = !owners.some((o) => o.entry === entry);
      chunk = chunk.subarray(0, whole);
    } else if (chunk.byteLength !== 0) {
      try {
        this.socket.send(chunk);
      } catch (error) {
        this.discardCarry();
        this.invalidatePlaybackBoundary();
        throw error;
      }
    }
    // A settled carry may have synchronously transferred the leg and
    // cleared the old audio. Do not charge it to the new clock.
    if (this.playout !== sendingClock) return settled;
    if (chunk.byteLength !== 0) {
      // Only whole frames the PBX will queue count as playable time.
      this.playedUntil =
        Math.max(this.playedUntil, performance.now()) +
        chunk.byteLength / CARRIER_BYTES_PER_MS;
    }
    const capture = this.playbackCapture;
    if (!capture) return settled;
    // Unless media buffering is active, Asterisk 22.12.0 drops a tail shorter
    // than its frame size and reports nothing (chan_websocket.c L1104-L1137),
    // so no later marker can reveal the loss.
    if (
      !size ||
      input.byteLength === 0 ||
      input.byteLength % size !== 0 ||
      this.frameCarry.length !== 0
    ) {
      this.invalidatePlaybackBoundary();
      return settled;
    }
    capture.sentAudio = true;
    return settled;
  }

  private flushQueue(): void {
    while (this.ready && !this.paused) {
      if (!this.ensureConnectionCurrent()) return;
      const entry = this.queue[0];
      if (!entry) return;
      if (
        entry.playbackFence &&
        this.playbackCapture?.fence !== entry.playbackFence
      ) {
        this.queue.shift();
        settle(entry, false);
        continue;
      }
      if (this.readbackMustWait()) return;
      this.queue.shift();
      if (entry.segmentEnd) {
        this.endAudioSegmentNow(entry.segmentEnd);
        continue;
      }
      let settled: boolean;
      try {
        settled = this.transmitAudio(entry.chunk, entry);
      } catch (error) {
        // A send that threw leaves nothing owed to this entry's callbacks.
        settle(entry, false);
        throw error;
      }
      if (!settled) continue;
      entry.sent = true;
      settle(entry, true);
    }
  }

  close(): void {
    if (this.closed) return;
    this.stopPairedPlayout();
    this.discardCarry();
    this.closed = true;
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    for (const entry of discarded) settle(entry, false);
    try {
      this.socket.send(buildHangupCommand());
    } catch {
      // Best-effort -- the underlying close() below is authoritative.
    }
    this.socket.close(1000, "pbx_media_closed");
  }
}
