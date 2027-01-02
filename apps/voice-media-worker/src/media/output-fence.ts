import {
  pcmDurationMs,
  type PcmFormat,
  type TimingPrecision,
} from "./audio-codec";

export type VoiceOutputOwner = "ai" | "handoff" | "human" | "none";

export interface VoiceMediaAccess {
  principalId: string;
  /** Issued after verifying principal role, DB owner and call scope. */
  owner: Exclude<VoiceOutputOwner, "none">;
  scopeId: string;
  outputEpoch: number;
  /**
   * A per-playback-generation fence.  An output epoch identifies the owner;
   * this token also prevents a cancelled synthesis stream from starting a new
   * playback while that owner remains the same.
   */
  generation: number;
}

export interface VoiceMediaOutputSink {
  /** Must clear the CTI outbound buffer synchronously; it may throw on disconnect. */
  clear(): void;
  /**
   * The sink must check the access fence again for every audio chunk.
   *
   * Returns `"queued"` when this exact chunk was accepted but has NOT yet
   * reached the wire (e.g. held behind a PBX leg's own `MEDIA_XOFF`
   * backpressure) -- in that case exactly ONE of `onTransmitted`/
   * `onDiscarded`, if given, must be called exactly once, later: `onTransmitted`
   * the instant this exact chunk actually transmits, `onDiscarded` if it
   * is instead dropped without ever reaching the wire (e.g. a barge-in
   * flush, or bounded-queue eviction under sustained backpressure) --
   * never both, and never neither (UV-NATIVE-002 review r4: a discarded
   * queued chunk must settle out of `queuedAudioMs` too, not stay
   * reported as queued forever just because it was never sent). Any other
   * return (including `void`, every sink's contract before this) means
   * the chunk was already handed off; neither callback must then ever be
   * called (the fence already counts it as sent). UV-NATIVE-002: "XOFF
   * 尚未出 socket 的音訊應保留為 queued，等實際傳送後才計 sent" -- a sink
   * that cannot distinguish the two still satisfies this by simply never
   * returning `"queued"`.
   */
  write(
    chunk: Uint8Array,
    access: VoiceMediaAccess,
    onTransmitted?: () => void,
    onDiscarded?: () => void,
  ): void | "queued";
}

export interface VoiceSynthesisAborter {
  /** Best-effort only: local clear must never await this transport operation. */
  abort(): void | Promise<void>;
}

export interface VoicePlaybackTiming {
  playbackId: string;
  generation: number;
  outcome: "playing" | "completed" | "cleared" | "unknown";
  /** Every valid chunk the provider generated for this playback, regardless
   * of what later happened to it -- unlike `sentAudioMs`/`queuedAudioMs`,
   * which move a chunk's duration between each other (or settle it out
   * entirely on discard), this only ever grows. "Generated" is a distinct
   * evidence state from "sent"/"played"/"recorded" (UV-NATIVE-002
   * architecture doc §: 分開 generated/sent/played/recorded) -- a chunk
   * discarded before transmission still counts here even though it leaves
   * both `sentAudioMs` and `queuedAudioMs` at zero, and so does a chunk the
   * local transport-capacity guard (`maxBufferedAudioMs`) rejects outright
   * (UV-NATIVE-002 review r6: capacity is a local transport bound, not a
   * statement about what the provider did or did not generate). */
  generatedAudioMs: number;
  /** Confirmed handed to the wire -- never incremented for a chunk the
   * sink reported `"queued"` until that chunk's own `onTransmitted` fires
   * (UV-NATIVE-002: never infer "sent" from a mere local hand-off). */
  sentAudioMs: number;
  /** Accepted by the sink but not yet confirmed transmitted (e.g. behind a
   * PBX leg's own `MEDIA_XOFF`). Moves into `sentAudioMs` as each queued
   * chunk's own `onTransmitted` fires; never used to infer playback. */
  queuedAudioMs: number;
  /** "Played", not merely "sent": only set when `markCompleted` is given a
   * measured provider cursor. A PBX wire marker proves this chunk crossed
   * that boundary, never that the passenger actually heard or understood
   * it, and `sentAudioMs` must never be used to infer this value. */
  confirmedAudioMs: number | null;
  /** "Recorded" is a distinct evidence state this fence has no wired
   * source for (the call-recording pipeline, UV-REC-002, is a separate
   * consent/manifest surface) -- always `null` here rather than inferred
   * from `sentAudioMs`/`confirmedAudioMs`, which would falsely imply this
   * fence can confirm what the recorder actually captured. */
  recordedAudioMs: number | null;
  timingPrecision: TimingPrecision;
}

interface TrackedOutput extends VoicePlaybackTiming {
  access: VoiceMediaAccess;
  aborter?: VoiceSynthesisAborter;
}

export interface OutboundAudioTransmissionWatch {
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly onAdmitted?: () => void;
  readonly onTransmitted: (piece: Uint8Array) => void;
}

const activeTransmissionWatches: OutboundAudioTransmissionWatch[] = [];
let localClearDepth = 0;

/**
 * Registers a synchronous dispatch-scoped observer for outbound audio slices
 * backed by the specified buffer range. Slices admitted inside `admitChunk`
 * capture the callback onto their own `markTransmitted` settlement closure.
 * Call the returned unregister function immediately after synchronous dispatch.
 */
export function watchOutboundAudioTransmission(
  watch: OutboundAudioTransmissionWatch,
): () => void {
  activeTransmissionWatches.push(watch);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = activeTransmissionWatches.lastIndexOf(watch);
    if (index !== -1) activeTransmissionWatches.splice(index, 1);
  };
}

/** True while any `VoiceMediaOutputFence.localClear()` is invoking `sink.clear()`. */
export function isInLocalOutputClear(): boolean {
  return localClearDepth > 0;
}

export interface VoiceMediaOutputFenceOptions {
  sessionId: string;
  scopeId: string;
  sink: VoiceMediaOutputSink;
  maxBufferedAudioMs: number;
  initialOwner?: Exclude<VoiceOutputOwner, "none">;
  initialPrincipalId?: string;
}

/**
 * Local owner/generation fence. It has no API or DB dependency: barge-in and
 * handoff clear locally before their control event is eventually persisted.
 */
export class VoiceMediaOutputFence {
  private owner: VoiceOutputOwner;
  private principalId: string | null;
  private outputEpoch = 1;
  private generation = 1;
  private bufferedAudioMs = 0;
  private readonly playbacks = new Map<string, TrackedOutput>();

  constructor(private readonly options: VoiceMediaOutputFenceOptions) {
    if (options.maxBufferedAudioMs <= 0) {
      throw new Error("maxBufferedAudioMs must be positive.");
    }
    this.owner = options.initialOwner ?? "none";
    this.principalId = options.initialPrincipalId ?? null;
    if (this.owner !== "none" && !this.principalId) {
      throw new Error(
        "An initial output owner requires an initial principal id.",
      );
    }
  }

  getOutputEpoch(): number {
    return this.outputEpoch;
  }

  getGeneration(): number {
    return this.generation;
  }

  issueAccess(principalId: string): VoiceMediaAccess | null {
    if (this.owner === "none" || this.principalId !== principalId) return null;
    return {
      principalId,
      owner: this.owner,
      scopeId: this.options.scopeId,
      outputEpoch: this.outputEpoch,
      generation: this.generation,
    };
  }

  /**
   * Barge-in: invalidate the generation first, synchronously issue the CTI
   * (PBX) clear, and only THEN abort any registered synthesis/provider
   * callback for what was playing -- never the other order. A caller
   * cancelled before its own already-in-flight audio is blocked from the
   * outbound leg could still have that stale audio reach the caller; the PBX
   * clear must always be observably ahead of the provider-cancel side
   * effect (UV-NATIVE-002: "斷言先阻止舊輸出及發送 PBX flush，後取消供應商回應").
   */
  localClear(): {
    clearedPlaybackIds: string[];
    result: "cleared" | "unknown";
  } {
    const clearedPlaybackIds: string[] = [];
    const aborters: VoiceSynthesisAborter[] = [];
    this.generation += 1;
    for (const playback of this.playbacks.values()) {
      if (playback.outcome === "playing") {
        playback.outcome = "cleared";
        playback.timingPrecision = "unknown";
        clearedPlaybackIds.push(playback.playbackId);
        if (playback.aborter) aborters.push(playback.aborter);
      }
    }
    this.bufferedAudioMs = 0;
    let result: "cleared" | "unknown";
    localClearDepth += 1;
    try {
      this.options.sink.clear();
      result = "cleared";
    } catch {
      // CTI loss means the physical result is unknown, never "completed".
      for (const playbackId of clearedPlaybackIds) {
        const playback = this.playbacks.get(playbackId);
        if (playback) playback.outcome = "unknown";
      }
      result = "unknown";
    } finally {
      localClearDepth -= 1;
    }
    // Only after the CTI/PBX clear above has been attempted: do not await an
    // HTTP cancellation ACK. Attach a rejection handler so a best-effort
    // failure cannot become an unhandled rejection.
    for (const aborter of aborters) {
      try {
        const abortResult = aborter.abort();
        if (abortResult instanceof Promise)
          void abortResult.catch(() => undefined);
      } catch {
        // The playback outcome remains governed by the local CTI clear above.
      }
    }
    return { clearedPlaybackIds, result };
  }

  /**
   * Clears old output before changing the epoch. A failed clear revokes the
   * owner and leaves handoff pending, rather than claiming audio isolation.
   */
  transfer(
    access: VoiceMediaAccess,
    nextOwner: Exclude<VoiceOutputOwner, "none">,
    nextPrincipalId: string,
  ): boolean {
    if (!this.isCurrentAccess(access)) return false;
    const clear = this.localClear();
    this.owner = "none";
    this.principalId = null;
    if (clear.result === "unknown") return false;
    this.outputEpoch += 1;
    this.owner = nextOwner;
    this.principalId = nextPrincipalId;
    return true;
  }

  writePcm16(
    access: VoiceMediaAccess,
    playbackId: string,
    chunk: Int16Array,
    format: PcmFormat,
  ): boolean {
    const durationMs = pcmDurationMs(chunk.length, format);
    const bytes = new Uint8Array(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength,
    );
    return this.admitChunk(access, playbackId, bytes, durationMs);
  }

  /**
   * Writes output bytes that are already wire-encoded in the owner's own
   * format (e.g. G.711 for a PBX leg) -- unlike `writePcm16`, which assumes
   * 16-bit PCM and derives duration from a `PcmFormat`, this accepts a
   * caller-computed `durationMs` for whatever encoding `chunk` is already
   * in. Shares every fence/buffer/generation check `writePcm16` applies;
   * only the duration source and byte encoding differ.
   */
  writeEncoded(
    access: VoiceMediaAccess,
    playbackId: string,
    chunk: Uint8Array,
    durationMs: number,
    onWireSettlement?: (transmitted: boolean) => void,
  ): boolean {
    return this.admitChunk(
      access,
      playbackId,
      chunk,
      durationMs,
      onWireSettlement,
    );
  }

  private admitChunk(
    access: VoiceMediaAccess,
    playbackId: string,
    bytes: Uint8Array,
    durationMs: number,
    onWireSettlement?: (transmitted: boolean) => void,
  ): boolean {
    if (!this.isCurrentAccess(access)) return false;
    let playback = this.playbacks.get(playbackId);
    if (!playback) {
      playback = {
        playbackId,
        generation: this.generation,
        outcome: "playing",
        generatedAudioMs: 0,
        sentAudioMs: 0,
        queuedAudioMs: 0,
        confirmedAudioMs: null,
        recordedAudioMs: null,
        timingPrecision: "estimated",
        access,
      };
      this.playbacks.set(playbackId, playback);
    }
    if (
      playback.generation !== this.generation ||
      playback.outcome !== "playing"
    )
      return false;
    // The provider generated this valid chunk regardless of what the local
    // transport-capacity guard below decides -- counted here, before that
    // guard, so a capacity-rejected frame still shows up as generated
    // (UV-NATIVE-002 review r6: "generated" must include every valid frame
    // the provider produced, not just the ones local capacity could admit).
    playback.generatedAudioMs += durationMs;
    if (this.bufferedAudioMs + durationMs > this.options.maxBufferedAudioMs) {
      return false;
    }
    const trackedPlayback = playback;
    let onObservedAdmitted: (() => void) | undefined;
    let onObservedTransmitted: ((piece: Uint8Array) => void) | undefined;
    if (bytes.byteLength > 0 && activeTransmissionWatches.length > 0) {
      const byteEnd = bytes.byteOffset + bytes.byteLength;
      for (let i = activeTransmissionWatches.length - 1; i >= 0; i -= 1) {
        const watch = activeTransmissionWatches[i]!;
        if (
          watch.buffer === bytes.buffer &&
          bytes.byteOffset >= watch.byteOffset &&
          byteEnd <= watch.byteOffset + watch.byteLength
        ) {
          onObservedAdmitted = watch.onAdmitted;
          onObservedTransmitted = watch.onTransmitted;
          break;
        }
      }
    }
    let settled = false;
    let discarded = false;
    // Fires at most once, later, only if the sink reports this exact chunk
    // "queued" below -- moves its own `durationMs` out of `queuedAudioMs`
    // and into `sentAudioMs` the instant the sink confirms it actually
    // reached the wire. Closes over the exact tracked record this chunk
    // was admitted into (never re-fetched from `this.playbacks` by id), so
    // a confirmation arriving after that record was cleared/completed
    // still credits the right one rather than whatever `playbackId` might
    // resolve to by then.
    const markTransmitted = () => {
      if (settled) return;
      settled = true;
      trackedPlayback.queuedAudioMs = Math.max(
        0,
        trackedPlayback.queuedAudioMs - durationMs,
      );
      trackedPlayback.sentAudioMs += durationMs;
      // This chunk is no longer outstanding -- release its own share of the
      // whole-call transport-capacity budget so later turns can be admitted
      // (UV-NATIVE-002 review r6: the budget must bound currently-in-flight
      // audio, not every chunk ever admitted for the life of the call, or a
      // later turn starves on capacity a much earlier turn already drained).
      // Guarded to THIS chunk's own admission generation: a barge-in bumps
      // `this.generation` and resets `this.bufferedAudioMs` to 0 itself
      // (`localClear`), so a settlement that arrives late for a now-stale
      // generation must never again touch the counter -- it would release
      // budget the CURRENT generation never spent, for a chunk the local
      // queue it came from already drains synchronously on every barge-in
      // anyway (this guard is the backstop for any sink that someday
      // doesn't).
      if (trackedPlayback.generation === this.generation) {
        this.bufferedAudioMs = Math.max(0, this.bufferedAudioMs - durationMs);
      }
      onWireSettlement?.(true);
      if (
        onObservedTransmitted &&
        trackedPlayback.generation === this.generation &&
        trackedPlayback.access.outputEpoch === this.outputEpoch &&
        this.owner === trackedPlayback.access.owner &&
        this.principalId === trackedPlayback.access.principalId &&
        trackedPlayback.outcome !== "cleared" &&
        trackedPlayback.outcome !== "unknown"
      ) {
        onObservedTransmitted(bytes);
      }
    };
    // The discard counterpart: fires at most once, later, if the sink
    // instead drops this exact queued chunk without ever transmitting it
    // (a barge-in flush, or bounded-queue eviction). Only ever releases
    // `queuedAudioMs` -- a dropped chunk must never be credited to
    // `sentAudioMs` just because it settled (UV-NATIVE-002 review r4).
    const markDiscarded = () => {
      if (settled) return;
      settled = true;
      discarded = true;
      trackedPlayback.queuedAudioMs = Math.max(
        0,
        trackedPlayback.queuedAudioMs - durationMs,
      );
      // Same capacity release (and same stale-generation guard) as
      // `markTransmitted` -- a discarded chunk is also no longer
      // outstanding (UV-NATIVE-002 review r6).
      if (trackedPlayback.generation === this.generation) {
        this.bufferedAudioMs = Math.max(0, this.bufferedAudioMs - durationMs);
      }
      onWireSettlement?.(false);
    };
    // Tentatively queued/buffered BEFORE calling the sink below: a sink that
    // cannot actually hold this chunk (no leg attached, or already closed/
    // detached) may call `markDiscarded` synchronously, from inside
    // `write`, before this function ever sees its return value. Crediting
    // both here first lets that synchronous settlement net out to zero
    // instead of settling an increment that had not happened yet
    // (UV-NATIVE-002 review r5: a missing-leg/transport-detach discard was
    // observed earlier than this admission, leaving `queuedAudioMs`
    // permanently stuck at this chunk's own duration).
    playback.queuedAudioMs += durationMs;
    this.bufferedAudioMs += durationMs;
    let sinkResult: void | "queued";
    try {
      // This is immediately preceded by an access check.  The concrete sink
      // receives the same token so an async/provider-facing implementation can
      // apply its own final fence before it sends the chunk.
      sinkResult = this.options.sink.write(
        bytes,
        access,
        markTransmitted,
        markDiscarded,
      );
    } catch {
      // A disconnected CTI cannot establish whether this chunk played. Keep
      // that uncertainty explicit and do not account it as queued/buffered
      // audio.
      playback.queuedAudioMs = Math.max(0, playback.queuedAudioMs - durationMs);
      this.bufferedAudioMs = Math.max(0, this.bufferedAudioMs - durationMs);
      playback.outcome = "unknown";
      playback.timingPrecision = "unknown";
      return false;
    }
    if (sinkResult !== "queued" && !settled) {
      // Handed off immediately, with the sink never confirming either way
      // through a callback -- per this interface's own contract, "already
      // handed off" with no callback means the fence can never again learn
      // whether this chunk actually reached (or was dropped by) whatever
      // the sink does with it next. Book it straight to sent, but -- unlike
      // a chunk the sink positively confirmed via `markTransmitted` --
      // leave its `bufferedAudioMs` share permanently consumed: a sink that
      // supports real settlement reporting (e.g. `ExternalMediaSocket`)
      // calls `onTransmitted` itself even on an immediate send, which is
      // what actually frees capacity; one that cannot (e.g. a bare mock)
      // must stay bounded by cumulative admission, same as before this
      // method tracked settlement at all (UV-EXEC-009's own established
      // contract: a sink with no settlement reporting still throttles
      // total admitted audio).
      playback.queuedAudioMs = Math.max(0, playback.queuedAudioMs - durationMs);
      playback.sentAudioMs += durationMs;
      onWireSettlement?.(false);
    }
    if (!discarded) onObservedAdmitted?.();
    return true;
  }

  registerSynthesisAborter(
    access: VoiceMediaAccess,
    playbackId: string,
    aborter: VoiceSynthesisAborter,
  ): boolean {
    if (!this.isCurrentAccess(access)) return false;
    const playback = this.playbacks.get(playbackId);
    if (
      !playback ||
      playback.access.outputEpoch !== access.outputEpoch ||
      playback.access.generation !== access.generation
    )
      return false;
    playback.aborter = aborter;
    return true;
  }

  /** Call only when the CTI reports buffer drain; never let local accounting grow forever. */
  noteBufferDrained(durationMs: number): void {
    this.bufferedAudioMs = Math.max(
      0,
      this.bufferedAudioMs - Math.max(0, durationMs),
    );
  }

  /** A clear may also return a provider mark. Only an un-cleared current generation completes. */
  markCompleted(playbackId: string, providerCursorMs?: number): boolean {
    const playback = this.playbacks.get(playbackId);
    if (
      !playback ||
      playback.outcome !== "playing" ||
      playback.generation !== this.generation
    )
      return false;
    playback.outcome = "completed";
    if (
      providerCursorMs === undefined ||
      !Number.isFinite(providerCursorMs) ||
      providerCursorMs < 0
    ) {
      playback.confirmedAudioMs = null;
      playback.timingPrecision = "unknown";
    } else {
      playback.confirmedAudioMs = providerCursorMs;
      playback.timingPrecision = "measured";
    }
    return true;
  }

  getPlaybackTiming(playbackId: string): VoicePlaybackTiming | null {
    const playback = this.playbacks.get(playbackId);
    if (!playback) return null;
    return {
      playbackId: playback.playbackId,
      generation: playback.generation,
      outcome: playback.outcome,
      generatedAudioMs: playback.generatedAudioMs,
      sentAudioMs: playback.sentAudioMs,
      queuedAudioMs: playback.queuedAudioMs,
      confirmedAudioMs: playback.confirmedAudioMs,
      recordedAudioMs: playback.recordedAudioMs,
      timingPrecision: playback.timingPrecision,
    };
  }

  private isCurrentAccess(access: VoiceMediaAccess): boolean {
    return (
      access.scopeId === this.options.scopeId &&
      access.outputEpoch === this.outputEpoch &&
      access.generation === this.generation &&
      access.owner === this.owner &&
      access.principalId === this.principalId
    );
  }
}
