import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  VoiceVadEchoGate,
  muLawToPcm16,
  pcm16ToMuLaw,
  pcmDurationMs,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  VoiceMediaOutputFence,
  type VoiceMediaOutputSink,
} from "../../../apps/voice-media-worker/src/media/output-fence";
import {
  createNativeBookingReceiptRenderer,
  createNativeBookingStatusAuthority,
} from "../../../apps/voice-media-worker/src/server/native-booking-output";
import { createPbxBookingCompleter } from "../../../apps/voice-media-worker/src/server/pbx-booking-completion";
import {
  createPbxBookingReadbackPlayer,
  type CarrierReadback,
} from "../../../apps/voice-media-worker/src/server/pbx-booking-readback";
import { bindBookingReadbackToCapture } from "../../../apps/voice-media-worker/src/server/pbx-booking-readback-evidence";
import type { PbxBookingReceipt } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { decodePbxPairedCapture } from "../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";

/**
 * VCS-AUDIO-001: 普通 native 音訊和關鍵 readback 分工；精確已播位置、停止/清
 * queue 與輸出 owner fence；完整回讀後正常回答、回讀中更正、晚到舊音訊與
 * accepted receipt 分開處理。
 *
 * This suite calls the real exported factories/classes in each of this
 * task's write-scoped files directly (no mirrored re-implementation of their
 * logic). External collaborators (PBX gateway, voice API client, carrier
 * recording capture) are the only mocked boundary -- documented per group
 * below -- per AI_COLLABORATION_GUIDE §0.7's "mock the boundary, never the
 * logic under test" rule.
 */

/** A minimal, well-formed "closed" Asterisk-format WAV (8kHz mono 16-bit
 * PCM, one 20ms G.711 frame of payload) -- the shape `toCarrierFrames`
 * (native-booking-output.ts) requires to parse WAV bytes into real carrier
 * frames at all. */
function closedWav(): Uint8Array {
  const wav = Buffer.alloc(364);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(320, 40);
  return wav;
}

function plan() {
  const script = "請確認為您叫一輛計程車前往台北車站。";
  return {
    confirmationId: "confirmation-1",
    readbackPlaybackId: "playback-1",
    snapshotHash: "a".repeat(64),
    script,
    readbackScriptHash: createHash("sha256").update(script).digest("hex"),
    templateVersion: "zh-TW-booking-v1" as const,
    expectedDigit: "1" as const,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

const binding = {
  sessionId: "call-1",
  resourceScopeId: "scope-1",
  routeProfileVersion: 1,
  leaseEpoch: 1,
  sessionVersion: 5,
  inputEpoch: 1,
  draftVersion: 1,
  mediaEpoch: 1,
  controlSequence: 4,
};

const currentSession = {
  voiceSessionId: binding.sessionId,
  resourceScopeId: binding.resourceScopeId,
  routeProfileVersion: binding.routeProfileVersion,
  leaseEpoch: binding.leaseEpoch,
  sessionVersion: binding.sessionVersion,
  inputEpoch: binding.inputEpoch,
  controlOwner: "ai" as const,
  dialogState: "collecting",
  confirmationState: "readback_playing",
  pendingInput: false,
  lastAppliedControlSequence: binding.controlSequence,
};

/**
 * Group 1 -- `createPbxBookingReadbackPlayer` (pbx-booking-readback.ts): the
 * "正式播放元件" whose event sequence this task's acceptance keys on. Mocked
 * boundary: the PBX gateway (carrier playback/DTMF transport) and the voice
 * API client's `getSession`; the readback/confirmation logic under test is
 * the real `VoiceConfirmationController` reused unmodified through this
 * player, and the real carrier-answer binding in `onCarrierAnswer`.
 */
describe("VCS-AUDIO-001: readback player event sequence covers C04 vs C05", () => {
  function carrierFixture() {
    const carrier = {
      carrierChannelId: "carrier-channel",
      carrierLegId: "carrier-leg",
      captureId: "capture-1",
      disclosureReady: true,
    };
    const start = {
      ...carrier,
      asteriskId: "pbx-1",
      occurredAt: "2026-12-08T05:00:00.000Z",
    };
    const boundary = {
      ...carrier,
      sessionId: binding.sessionId,
      connectionId: "ws-1",
      markerId: "drain-1",
      asteriskId: start.asteriskId,
      occurredAt: "2026-12-08T05:00:01.000Z",
    };
    return { carrier, start, boundary };
  }

  it("C04: a correction before the readback boundary stops playback and never arms a confirmation", async () => {
    // Caller interrupts mid-readback ("等等，改九點"): the carrier leg's own
    // fence goes stale (barge-in cleared it) before the boundary marker is
    // ever observed.
    const { carrier, start } = carrierFixture();
    const events = new EventEmitter();
    let frameCount = 0;
    const gateway = Object.assign(events, {
      capturePlaybackFence: vi.fn(() => ({ connectionId: "ws-1", generation: 1 })),
      awaitRecordingNoticeBoundary: vi.fn(async () => {
        throw new Error("never reached: barge-in stopped the frame loop first");
      }),
      // Goes stale mid-stream (after the first frame already transmitted),
      // well before any boundary marker is ever observed.
      isRecordingNoticeCurrent: vi.fn(() => {
        frameCount += 1;
        return frameCount < 3;
      }),
      flush: vi.fn(),
      controller: {
        bookingPlaybackContext: vi.fn(() => carrier),
        observeRecordingNoticeTime: vi.fn(async () => start),
      },
    });
    const getSession = vi.fn().mockResolvedValue({ session: currentSession });
    const onCarrierAnswer = vi.fn();
    const play = createPbxBookingReadbackPlayer(
      gateway,
      { getSession },
      onCarrierAnswer,
    );
    const frames = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
    const transmit = vi.fn(async () => undefined);
    const signal = new AbortController().signal;

    // The stale fence fails the playback closed: the caller
    // (`native-voice-route.ts`) treats this the same as any other
    // unavailable-authority rejection and leaves the line silent rather
    // than ever arming a confirmation on an incomplete readback.
    await expect(
      play({ plan: plan(), frames, binding }, transmit, signal),
    ).rejects.toThrow("voice_readback_carrier_changed");

    // Not every frame was sent, and no boundary was ever observed, so no
    // DTMF answer could ever be requested or submitted for it.
    expect(transmit.mock.calls.length).toBeLessThan(frames.length);
    expect(onCarrierAnswer).not.toHaveBeenCalled();
  });

  it("C05: a normal confirmation after the readback completes is not erased by an early stray digit", async () => {
    const { carrier, start, boundary } = carrierFixture();
    const events = new EventEmitter();
    const gateway = Object.assign(events, {
      capturePlaybackFence: vi.fn(() => ({ connectionId: "ws-1", generation: 1 })),
      awaitRecordingNoticeBoundary: vi.fn(async () => {
        // A stray tone that lands BEFORE the boundary (e.g. background
        // noise on the line) must not be mistaken for the caller's answer.
        events.emit("call.carrier_dtmf", {
          sessionId: binding.sessionId,
          ...carrier,
          asteriskId: start.asteriskId,
          sourceEventId: "stray-early",
          occurredAt: "2026-12-08T05:00:00.600Z",
          durationMs: 80,
          digit: "1",
        });
        // The caller's real confirmation, timestamped after the boundary
        // this same call observes below -- emitted from inside this mock
        // (before the DTMF listener could ever be torn down) so the player
        // sees it exactly as it would see a real post-boundary tone.
        events.emit("call.carrier_dtmf", {
          sessionId: binding.sessionId,
          ...carrier,
          asteriskId: start.asteriskId,
          sourceEventId: "real-answer",
          occurredAt: "2026-12-08T05:00:01.200Z",
          durationMs: 80,
          digit: "1",
        });
        return boundary;
      }),
      isRecordingNoticeCurrent: vi.fn(() => true),
      flush: vi.fn(),
      controller: {
        bookingPlaybackContext: vi.fn(() => carrier),
        observeRecordingNoticeTime: vi.fn(async () => start),
      },
    });
    const getSession = vi.fn().mockResolvedValue({ session: currentSession });
    const onCarrierAnswer = vi.fn<
      (readback: CarrierReadback, signal: AbortSignal) => Promise<void>
    >(async () => undefined);
    const play = createPbxBookingReadbackPlayer(
      gateway,
      { getSession },
      onCarrierAnswer,
    );
    const frames = [new Uint8Array([9, 9])];
    const transmit = vi.fn(async () => undefined);
    const signal = new AbortController().signal;

    // The caller's real confirmation only arrives once the readback is
    // fully complete. It must still be accepted: the stray early digit
    // above must not have disarmed the confirmation slot.
    await play({ plan: plan(), frames, binding }, transmit, signal);

    expect(transmit).toHaveBeenCalledTimes(frames.length);
    expect(onCarrierAnswer).toHaveBeenCalledOnce();
    const [readback] = onCarrierAnswer.mock.calls[0]!;
    expect(readback.answer.sourceEventId).toBe("real-answer");
  });

  it("rejects a wrong digit after a complete readback without crediting any answer", async () => {
    const { carrier, start, boundary } = carrierFixture();
    const events = new EventEmitter();
    const gateway = Object.assign(events, {
      capturePlaybackFence: vi.fn(() => ({ connectionId: "ws-1", generation: 1 })),
      awaitRecordingNoticeBoundary: vi.fn(async () => {
        events.emit("call.carrier_dtmf", {
          sessionId: binding.sessionId,
          ...carrier,
          asteriskId: start.asteriskId,
          sourceEventId: "wrong-digit",
          occurredAt: "2026-12-08T05:00:01.200Z",
          durationMs: 80,
          digit: "2",
        });
        return boundary;
      }),
      isRecordingNoticeCurrent: vi.fn(() => true),
      flush: vi.fn(),
      controller: {
        bookingPlaybackContext: vi.fn(() => carrier),
        observeRecordingNoticeTime: vi.fn(async () => start),
      },
    });
    const getSession = vi.fn().mockResolvedValue({ session: currentSession });
    const onCarrierAnswer = vi.fn();
    const play = createPbxBookingReadbackPlayer(
      gateway,
      { getSession },
      onCarrierAnswer,
    );
    const result = await play(
      { plan: plan(), frames: [new Uint8Array([1])], binding },
      vi.fn(async () => undefined),
      new AbortController().signal,
    );
    expect(result).toBeUndefined();
    expect(onCarrierAnswer).not.toHaveBeenCalled();
  });
});

/**
 * Group 2 -- `VoiceMediaOutputFence` (output-fence.ts): precise played
 * position, stop/clear queue and the output owner fence this task reuses.
 * No external collaborator here -- the sink itself is the only boundary and
 * is a plain in-memory double asserting exactly what was written/cleared.
 */
describe("VCS-AUDIO-001: output fence stop/clear, owner fence and late audio", () => {
  function fence(sink: VoiceMediaOutputSink, maxBufferedAudioMs = 10_000) {
    return new VoiceMediaOutputFence({
      sessionId: "call-1",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs,
      initialOwner: "ai",
      initialPrincipalId: "ai-1",
    });
  }

  it("stops playback and bumps generation so late (stale) audio for the cleared generation is rejected", () => {
    const written: Uint8Array[] = [];
    const sink: VoiceMediaOutputSink = {
      clear: vi.fn(),
      write: (chunk) => {
        written.push(chunk);
      },
    };
    const f = fence(sink);
    const access = f.issueAccess("ai-1")!;
    expect(f.writeEncoded(access, "pb-1", new Uint8Array([1]), 20)).toBe(true);

    const result = f.localClear();
    expect(result.result).toBe("cleared");
    expect(result.clearedPlaybackIds).toEqual(["pb-1"]);
    expect(sink.clear).toHaveBeenCalledOnce();

    // The access issued before the clear is now a stale (late) generation --
    // any audio still in flight for it must never reach the wire.
    expect(f.writeEncoded(access, "pb-1", new Uint8Array([2]), 20)).toBe(false);
    expect(written).toEqual([new Uint8Array([1])]);
    expect(f.getPlaybackTiming("pb-1")?.outcome).toBe("cleared");
  });

  it("marks the physical result unknown (never 'completed') when the CTI clear itself fails", () => {
    const sink: VoiceMediaOutputSink = {
      clear: () => {
        throw new Error("carrier disconnected");
      },
      write: () => undefined,
    };
    const f = fence(sink);
    const access = f.issueAccess("ai-1")!;
    f.writeEncoded(access, "pb-1", new Uint8Array([1]), 20);
    const result = f.localClear();
    expect(result.result).toBe("unknown");
    expect(f.getPlaybackTiming("pb-1")?.outcome).toBe("unknown");
  });

  it("revokes the owner rather than claiming isolation when transfer's own clear is unknown", () => {
    const sink: VoiceMediaOutputSink = {
      clear: () => {
        throw new Error("carrier disconnected");
      },
      write: () => undefined,
    };
    const f = fence(sink);
    const access = f.issueAccess("ai-1")!;
    const transferred = f.transfer(access, "human", "human-1");
    expect(transferred).toBe(false);
    // No owner currently holds the line -- not "human", not "ai" either --
    // since isolation could not be proven.
    expect(f.issueAccess("ai-1")).toBeNull();
    expect(f.issueAccess("human-1")).toBeNull();
  });

  it("only a current-generation measured cursor completes a playback; a stale one is rejected", () => {
    const sink: VoiceMediaOutputSink = { clear: vi.fn(), write: () => undefined };
    const f = fence(sink);
    const access = f.issueAccess("ai-1")!;
    f.writeEncoded(access, "pb-1", new Uint8Array([1]), 20);
    f.localClear();
    // "pb-1" is now outcome "cleared" (an older generation) -- a late
    // provider completion mark for it must not resurrect it as completed.
    expect(f.markCompleted("pb-1", 20)).toBe(false);
    expect(f.getPlaybackTiming("pb-1")?.outcome).toBe("cleared");

    const access2 = f.issueAccess("ai-1")!;
    f.writeEncoded(access2, "pb-2", new Uint8Array([1]), 20);
    expect(f.markCompleted("pb-2", 20)).toBe(true);
    const timing = f.getPlaybackTiming("pb-2")!;
    expect(timing.outcome).toBe("completed");
    expect(timing.confirmedAudioMs).toBe(20);
    expect(timing.timingPrecision).toBe("measured");
  });

  it("tracks precise queued/sent settlement for a chunk the sink holds behind backpressure", () => {
    let onTransmitted: (() => void) | undefined;
    let onDiscarded: (() => void) | undefined;
    const sink: VoiceMediaOutputSink = {
      clear: vi.fn(),
      write: (_chunk, _access, transmitted, discarded) => {
        onTransmitted = transmitted;
        onDiscarded = discarded;
        return "queued";
      },
    };
    const f = fence(sink);
    const access = f.issueAccess("ai-1")!;
    f.writeEncoded(access, "pb-1", new Uint8Array([1, 2]), 20);
    let timing = f.getPlaybackTiming("pb-1")!;
    expect(timing.generatedAudioMs).toBe(20);
    expect(timing.queuedAudioMs).toBe(20);
    expect(timing.sentAudioMs).toBe(0);

    onTransmitted?.();
    timing = f.getPlaybackTiming("pb-1")!;
    expect(timing.queuedAudioMs).toBe(0);
    expect(timing.sentAudioMs).toBe(20);

    // A second chunk that is instead discarded (never reaches the wire)
    // must settle out of queued without ever crediting sent.
    f.writeEncoded(access, "pb-1", new Uint8Array([3, 4]), 20);
    onDiscarded?.();
    timing = f.getPlaybackTiming("pb-1")!;
    expect(timing.queuedAudioMs).toBe(0);
    expect(timing.sentAudioMs).toBe(20);
    expect(timing.generatedAudioMs).toBe(40);
  });
});

/**
 * Group 3 -- `native-booking-output.ts`: ordinary native audio (status) is a
 * separate concern from the critical readback path above, and nothing here
 * globally bans the model from stating a source fee/ETA. Mocked boundary:
 * the voice API client and the WAV renderer.
 */
describe("VCS-AUDIO-001: native booking status does not ban fee/ETA announcements, and rejects stale sessions", () => {
  function sessionWith(overrides: Record<string, unknown> = {}) {
    return { ...currentSession, pendingInput: false, ...overrides };
  }

  it("allows an ETA announcement to render -- no global source-fee/ETA ban", async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce({ session: sessionWith() })
      .mockResolvedValueOnce({ session: sessionWith() });
    const issueCapability = vi.fn().mockResolvedValue({ token: "cap" });
    const executeToolCall = vi.fn().mockResolvedValue({
      outcome: "ok",
      data: {
        bookings: [
          {
            dispatch_announcement: "司機已接單，預計 8 分鐘到達",
            booking_ref: "order-1",
          },
        ],
      },
    });
    const renderWav = vi.fn(async () => closedWav());
    const authority = createNativeBookingStatusAuthority(
      { getSession, issueCapability, executeToolCall } as never,
      renderWav,
    );
    const result = await authority(
      {
        sessionId: binding.sessionId,
        responseId: "r-1",
        proposals: [
          {
            responseId: "r-1",
            proposal: { name: "list_bookings", args: {} },
          },
        ] as never,
        verifiedInput: {
          sessionId: binding.sessionId,
          inputEpoch: binding.inputEpoch,
          mediaEpoch: binding.mediaEpoch,
          sessionVersion: binding.sessionVersion,
        } as never,
      },
      new AbortController().signal,
    );
    expect(renderWav).toHaveBeenCalledExactlyOnceWith(
      { sessionId: binding.sessionId, text: "司機已接單，預計 8 分鐘到達" },
      expect.any(AbortSignal),
    );
    expect(result).toHaveLength(1);
  });

  it("rejects an announcement outside the allowed status set", async () => {
    const getSession = vi.fn().mockResolvedValue({ session: sessionWith() });
    const issueCapability = vi.fn().mockResolvedValue({ token: "cap" });
    const executeToolCall = vi.fn().mockResolvedValue({
      outcome: "ok",
      data: {
        bookings: [
          {
            dispatch_announcement: "這趟車資是三百元整",
            booking_ref: "order-1",
          },
        ],
      },
    });
    const renderWav = vi.fn(async () => new Uint8Array(0));
    const authority = createNativeBookingStatusAuthority(
      { getSession, issueCapability, executeToolCall } as never,
      renderWav,
    );
    const result = await authority(
      {
        sessionId: binding.sessionId,
        responseId: "r-1",
        proposals: [
          { responseId: "r-1", proposal: { name: "list_bookings", args: {} } },
        ] as never,
        verifiedInput: {
          sessionId: binding.sessionId,
          inputEpoch: binding.inputEpoch,
          mediaEpoch: binding.mediaEpoch,
          sessionVersion: binding.sessionVersion,
        } as never,
      },
      new AbortController().signal,
    );
    expect(result).toBeUndefined();
    expect(renderWav).not.toHaveBeenCalled();
  });

  it("withholds a receipt announcement once the durable receipt no longer matches the live session (late/stale)", async () => {
    const receipt: PbxBookingReceipt = {
      commandId: "cmd-1",
      status: "succeeded",
      orderId: "order-1",
      resultVersion: 2,
    };
    const getSession = vi
      .fn()
      .mockResolvedValueOnce({
        session: { ...sessionWith(), sessionVersion: binding.sessionVersion + 3, commitStatus: "succeeded" },
      })
      .mockResolvedValueOnce({
        // Between the two reads the durable commitStatus regressed/changed --
        // this must not play a receipt announcement that no longer matches.
        session: { ...sessionWith(), sessionVersion: binding.sessionVersion + 3, commitStatus: "pending" },
      });
    const renderWav = vi.fn(async () => new Uint8Array(0));
    const renderer = createNativeBookingReceiptRenderer({ getSession }, renderWav);
    const result = await renderer(binding, receipt, new AbortController().signal);
    expect(result).toBeUndefined();
  });

  it("renders the matching accepted receipt announcement when the session is still current", async () => {
    const receipt: PbxBookingReceipt = {
      commandId: "cmd-1",
      status: "succeeded",
      orderId: "order-1",
      resultVersion: 2,
    };
    const session = {
      ...sessionWith(),
      sessionVersion: binding.sessionVersion + 3,
      commitStatus: "succeeded",
    };
    const getSession = vi.fn().mockResolvedValue({ session });
    const renderWav = vi.fn(async () => closedWav());
    const renderer = createNativeBookingReceiptRenderer({ getSession }, renderWav);
    const result = await renderer(binding, receipt, new AbortController().signal);
    expect(result).toHaveLength(1);
    expect(renderWav).toHaveBeenCalledExactlyOnceWith(
      { sessionId: binding.sessionId, text: "已受理您的叫車需求。" },
      expect.any(AbortSignal),
    );
  });
});

/**
 * Group 4 -- `pbx-booking-completion.ts`: an already-accepted receipt is
 * handled separately from a fresh submission -- a late/duplicate attempt
 * must never re-publish evidence or resubmit. Mocked boundary: the voice
 * API client, the carrier recording scope lookup and the recording
 * continuation/ledger; `waitForBookingReceipt`'s own identity-change guard
 * is the real logic under test.
 */
describe("VCS-AUDIO-001: accepted receipt handled separately from a fresh submission", () => {
  function completionFixture() {
    const readback: CarrierReadback = {
      plan: plan(),
      binding,
      captureId: "capture-1",
      audioSha256: "b".repeat(64),
      frames: [new Uint8Array([1])],
      start: {
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:00.000Z",
      },
      completed: {
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:01.000Z",
        markerId: "drain-1",
      },
      answer: {
        sessionId: binding.sessionId,
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:01.200Z",
        sourceEventId: "answer-1",
        durationMs: 80,
        digit: "1",
      },
    };
    const scope = {
      brandId: "brand",
      callId: "call",
      recordingId: "rec-1",
      legId: "carrier-leg",
    };
    return { readback, scope };
  }

  it("returns the existing accepted receipt without re-publishing evidence, sealing or resubmitting", async () => {
    const { readback, scope } = completionFixture();
    const accepted: PbxBookingReceipt = {
      commandId: "cmd-1",
      status: "succeeded",
      orderId: "order-1",
      resultVersion: 1,
    };
    const readPbxBookingReceipt = vi.fn().mockResolvedValue(accepted);
    const recordPbxBookingReadback = vi.fn();
    const createRecordingCheckpoint = vi.fn();
    const acceptPbxBookingConfirmation = vi.fn();
    const submitPbxBookingCommand = vi.fn();
    const complete = createPbxBookingCompleter(
      {
        bookingRecordingScope: () => scope,
        readActivePairedRecording: vi.fn(),
      },
      {
        issueCapability: vi.fn().mockResolvedValue({ token: "cap" }),
        recordPbxBookingReadback,
        createRecordingCheckpoint,
        acceptPbxBookingConfirmation,
        readPbxBookingReceipt,
        submitPbxBookingCommand,
      },
      { sealConfirmedCheckpoint: vi.fn() },
      { resolve: vi.fn() },
    );
    const result = await complete(readback, new AbortController().signal);
    expect(result).toEqual(accepted);
    expect(recordPbxBookingReadback).not.toHaveBeenCalled();
    expect(createRecordingCheckpoint).not.toHaveBeenCalled();
    expect(acceptPbxBookingConfirmation).not.toHaveBeenCalled();
    expect(submitPbxBookingCommand).not.toHaveBeenCalled();
  });

  it("rejects a receipt read whose identity changed mid-poll instead of trusting a foreign/late receipt", async () => {
    const { readback, scope } = completionFixture();
    const pending: PbxBookingReceipt = {
      commandId: "cmd-1",
      status: "pending",
      orderId: null,
      resultVersion: 1,
    };
    const readPbxBookingReceipt = vi
      .fn()
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...pending, commandId: "cmd-foreign" });
    const complete = createPbxBookingCompleter(
      {
        bookingRecordingScope: () => scope,
        readActivePairedRecording: vi.fn(),
      },
      {
        issueCapability: vi.fn().mockResolvedValue({ token: "cap" }),
        recordPbxBookingReadback: vi.fn(),
        createRecordingCheckpoint: vi.fn(),
        acceptPbxBookingConfirmation: vi.fn(),
        readPbxBookingReceipt,
        submitPbxBookingCommand: vi.fn(),
      },
      { sealConfirmedCheckpoint: vi.fn() },
      { resolve: vi.fn() },
    );
    await expect(
      complete(readback, new AbortController().signal),
    ).rejects.toThrow("voice_booking_receipt_identity_changed");
  });
});

/**
 * Group 5 -- `pbx-booking-readback-evidence.ts`: binds the authoritative
 * readback to the real carrier-paired capture. No mocking at all here --
 * every input is a real, independently constructed value and
 * `bindBookingReadbackToCapture` is called unmodified.
 */
describe("VCS-AUDIO-001: readback-to-capture binding rejects mismatched/stale evidence", () => {
  function pairedCapture(overrides: { carrierChannelId?: string } = {}) {
    const sampleZeroUtc = "2026-12-08T05:00:00.000Z";
    const committedSamples = 8_000; // 1 second at 8kHz
    const raw = Buffer.alloc(committedSamples * 4);
    const cursor = {
      captureId: "11111111-1111-1111-1111-111111111111",
      carrierChannelId: overrides.carrierChannelId ?? "carrier-channel",
      sampleZeroUtc,
      committedSamples,
      prefixSha256: createHash("sha256").update(raw).digest("hex"),
    };
    return decodePbxPairedCapture(raw, cursor)!;
  }

  function readbackFixture() {
    const frames = [new Uint8Array([7, 8, 9])];
    const audioSha256 = createHash("sha256")
      .update(Buffer.concat(frames))
      .digest("hex");
    return {
      plan: plan(),
      binding,
      captureId: "11111111-1111-1111-1111-111111111111",
      audioSha256,
      frames,
      start: {
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:00.100Z",
      },
      completed: {
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:00.300Z",
        markerId: "drain-1",
      },
      answer: {
        sessionId: binding.sessionId,
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        asteriskId: "pbx-1",
        occurredAt: "2026-12-08T05:00:00.500Z",
        sourceEventId: "answer-1",
        durationMs: 80,
        digit: "1" as const,
      },
    } satisfies CarrierReadback;
  }

  it("rejects a capture from a foreign carrier channel (stale/mismatched identity)", () => {
    const readback = readbackFixture();
    const capture = pairedCapture({ carrierChannelId: "another-channel" });
    expect(bindBookingReadbackToCapture(readback, capture)).toBeUndefined();
  });

  it("rejects a tampered audio hash even when every identifier matches", () => {
    const readback = readbackFixture();
    const capture = pairedCapture();
    const tampered: CarrierReadback = {
      ...readback,
      audioSha256: "0".repeat(64),
    };
    expect(bindBookingReadbackToCapture(tampered, capture)).toBeUndefined();
  });

  it("rejects an answer digit that does not match the plan's expected digit", () => {
    const readback = readbackFixture();
    const capture = pairedCapture();
    const wrongDigit: CarrierReadback = {
      ...readback,
      answer: { ...readback.answer, digit: "2" },
    };
    expect(bindBookingReadbackToCapture(wrongDigit, capture)).toBeUndefined();
  });

  it("rejects a completion marker that does not postdate the start marker", () => {
    const readback = readbackFixture();
    const capture = pairedCapture();
    const inverted: CarrierReadback = {
      ...readback,
      completed: { ...readback.completed, occurredAt: readback.start.occurredAt },
    };
    expect(bindBookingReadbackToCapture(inverted, capture)).toBeUndefined();
  });
});

/**
 * Group 6 -- `audio-codec.ts`: the VAD gate is only a turn-taking signal --
 * it never itself discards or deletes anything -- and the μ-law/PCM/timing
 * helpers it shares with the readback path above are exact. No mocking: the
 * real codec math is exercised directly.
 */
describe("VCS-AUDIO-001: VAD is a pure signal, and the codec/timing helpers are exact", () => {
  it("flags speech only at/above the configured RMS threshold, and never classifies silence as echo", () => {
    const gate = new VoiceVadEchoGate({ speechRmsThreshold: 1_000 });
    const silent = new Int16Array(160).fill(0);
    const loud = new Int16Array(160).fill(2_000);
    expect(gate.assessPcm16(silent)).toMatchObject({
      speechCandidate: false,
      likelyEcho: false,
    });
    expect(gate.assessPcm16(loud)).toMatchObject({
      speechCandidate: true,
      likelyEcho: false,
    });
  });

  it("only flags echo for a speech candidate the echo detector itself confirms", () => {
    const isLikelyEcho = vi.fn(() => true);
    const gate = new VoiceVadEchoGate({ speechRmsThreshold: 1_000, isLikelyEcho });
    const silent = new Int16Array(160).fill(0);
    const loud = new Int16Array(160).fill(2_000);
    expect(gate.assessPcm16(silent).likelyEcho).toBe(false);
    expect(isLikelyEcho).not.toHaveBeenCalled();
    expect(gate.assessPcm16(loud).likelyEcho).toBe(true);
    expect(isLikelyEcho).toHaveBeenCalledOnce();
  });

  it("round-trips PCM16 through mu-law without introducing a new speech-onset artifact", () => {
    const pcm = new Int16Array([0, 1_000, -1_000, 32_000, -32_000]);
    const decoded = muLawToPcm16(pcm16ToMuLaw(pcm));
    for (let i = 0; i < pcm.length; i += 1) {
      expect(Math.abs(decoded[i]! - pcm[i]!)).toBeLessThan(500);
    }
  });

  it("computes exact PCM duration and rejects a non-positive format", () => {
    expect(pcmDurationMs(160, { sampleRateHz: 8_000, channels: 1 })).toBe(20);
    expect(() => pcmDurationMs(160, { sampleRateHz: 0, channels: 1 })).toThrow();
  });
});
