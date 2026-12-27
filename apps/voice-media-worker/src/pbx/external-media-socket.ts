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

interface QueuedAudio {
  chunk: Uint8Array;
  sent: boolean;
  onTransmitted?: () => void;
  onDiscarded?: () => void;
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
  private optimalFrameSize: number | undefined;
  private playbackGeneration = 0;
  private playbackCapture?: { fence: PbxPlaybackFence; sentAudio: boolean };
  private pendingBoundary?: {
    markerId: string;
    finish: (error?: Error) => void;
  };
  /** Estimated time at which the PBX has played everything sent so far. */
  private playedUntil = 0;
  private readbackTimer?: ReturnType<typeof setTimeout>;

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
    this.closed = true;
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    for (const entry of discarded) entry.onDiscarded?.();
    this.callbacks.onClosed?.(reason);
  }

  private handleMessage(event: PbxWebSocketEvent): void {
    if (this.closed) return;
    const data = event.data;
    if (data === undefined) return;
    if (typeof data === "string") {
      this.handleTextFrame(data);
      return;
    }
    if (!this.ready || !this.sessionId) {
      // Binary audio arriving before this leg's own MEDIA_START is
      // confirmed is never forwarded -- there is no verified session to
      // attribute it to yet.
      return;
    }
    const chunk =
      data instanceof Buffer ? new Uint8Array(data) : new Uint8Array(data);
    this.callbacks.onInboundAudio?.(this.sessionId, chunk);
  }

  private handleTextFrame(text: string): void {
    const result: ExternalMediaTextFrameResult =
      this.controller.handleExternalMediaTextFrame(this.connectionId, text);
    switch (result.kind) {
      case "media_start":
        this.ready = true;
        this.sessionId = result.sessionId;
        this.optimalFrameSize = result.optimalFrameSize;
        this.callbacks.onReady?.(result.sessionId);
        this.flushQueue();
        return;
      case "xoff":
        this.paused = true;
        // The PBX sends this before it starts ignoring audio, and on the same
        // connection as the playback marker. A readback confirmed without one
        // therefore lost nothing; one that saw it cannot be proven whole.
        if (this.playbackCapture) this.invalidatePlaybackBoundary();
        return;
      case "xon":
        this.paused = false;
        this.flushQueue();
        return;
      case "dtmf_end":
        // A matching connection ID cannot substitute for this socket's own
        // MEDIA_START. Only carrier ARI supplies input.
        if (!this.ready) this.close();
        return;
      case "media_buffering_completed":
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
  ): void | "queued" {
    if (this.closed) {
      onDiscarded?.();
      return "queued";
    }
    const entry: QueuedAudio = {
      chunk,
      sent: false,
      ...(onTransmitted ? { onTransmitted } : {}),
      ...(onDiscarded ? { onDiscarded } : {}),
    };
    this.queue.push(entry);
    this.flushQueue();
    while (this.queue.length > MAX_QUEUED_AUDIO_FRAMES) {
      this.invalidatePlaybackBoundary();
      if (this.ready && !this.paused) {
        // Only the readback limit held this audio. Giving up the readback
        // proof lifts the limit, so nothing is dropped here because of it.
        this.flushQueue();
      } else {
        this.queue.shift()?.onDiscarded?.();
      }
    }
    if (!entry.sent) return "queued";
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
    this.invalidatePlaybackBoundary();
    const discarded = this.queue.splice(0, this.queue.length);
    for (const entry of discarded) entry.onDiscarded?.();
    if (this.closed) {
      throw new Error(
        "pbx_media_flush_failed: ExternalMediaSocket is already closed.",
      );
    }
    this.socket.send(buildFlushMediaCommand());
    // The PBX drops its whole queue (chan_websocket.c L880-L888).
    this.playedUntil = 0;
  }

  /** Capture before producing a controlled readback. Any audio loss or clear
   * invalidates the fence, even if it occurs before the marker is sent.
   */
  capturePlaybackFence(): PbxPlaybackFence {
    if (
      !this.ready || this.closed || this.paused ||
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

  /** Call only after every readback frame has confirmed transmission. The
   * marker proves release by the PBX queue for this leg, not carrier receipt.
   */
  async awaitPlaybackBoundary(
    fence: PbxPlaybackFence,
    signal: AbortSignal,
  ): Promise<PbxPlaybackBoundary> {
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
    return new Promise((resolve, reject) => {
      const abort = () => finish(new Error("pbx_playback_boundary_aborted"));
      const finish = (error?: Error) => {
        if (this.pendingBoundary?.markerId !== markerId) return;
        delete this.pendingBoundary;
        delete this.playbackCapture;
        signal.removeEventListener("abort", abort);
        if (error) {
          reject(error);
          return;
        }
        resolve({ connectionId: this.connectionId, sessionId, markerId });
      };
      this.pendingBoundary = { markerId, finish };
      signal.addEventListener("abort", abort, { once: true });
      try {
        // 22.12.0 answers STOP with `ERROR` unless buffering is on, and refuses
        // a second START (chan_websocket.c L799-L802, L825-L828). Sent as a
        // pair, they leave buffering off for the next readback.
        this.socket.send(buildStartMediaBufferingCommand());
        this.socket.send(buildStopMediaBufferingCommand(markerId));
      } catch {
        finish(new Error("pbx_playback_boundary_send_failed"));
      }
    });
  }

  isPlaybackFenceCurrent(fence: PbxPlaybackFence): boolean {
    return this.ready && !this.closed && fence.connectionId === this.connectionId &&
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
      try {
        this.flushQueue();
      } catch {
        this.close();
      }
    }, excessMs + READBACK_REFILL_MS);
    return true;
  }

  private transmitAudio(chunk: Uint8Array): void {
    try {
      this.socket.send(chunk);
    } catch (error) {
      this.invalidatePlaybackBoundary();
      throw error;
    }
    this.playedUntil =
      Math.max(this.playedUntil, performance.now()) +
      chunk.byteLength / CARRIER_BYTES_PER_MS;
    const capture = this.playbackCapture;
    if (!capture) return;
    // Unless media buffering is active, Asterisk 22.12.0 drops a tail shorter
    // than its frame size and reports nothing (chan_websocket.c L1104-L1137),
    // so no later marker can reveal the loss.
    if (
      !this.optimalFrameSize ||
      chunk.byteLength === 0 ||
      chunk.byteLength % this.optimalFrameSize !== 0
    ) {
      this.invalidatePlaybackBoundary();
      return;
    }
    capture.sentAudio = true;
  }

  private flushQueue(): void {
    while (this.ready && !this.paused) {
      const entry = this.queue[0];
      if (!entry || this.readbackMustWait()) return;
      this.queue.shift();
      this.transmitAudio(entry.chunk);
      entry.sent = true;
      entry.onTransmitted?.();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.invalidatePlaybackBoundary();
    try {
      this.socket.send(buildHangupCommand());
    } catch {
      // Best-effort -- the underlying close() below is authoritative.
    }
    this.socket.close(1000, "pbx_media_closed");
  }
}
