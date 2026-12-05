import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ASTERISK_REQUIRED_MODULES } from "../../../infra/gcp/voice-pbx/lib/constants";

import {
  decodePairedRecordingCapture,
  pairedRecordingCaptureBytes,
  parsePairedRecordingCursorWire,
} from "../../../infra/gcp/voice-pbx/lib/paired-recording-contract";
import {
  PairedRecordingCapture,
  PairedRecordingRegistry,
  type PairedRecordingFrame,
  type PairedRecordingLeg,
} from "../../../infra/gcp/voice-pbx/lib/paired-recording-producer";

const CARRIER_CHANNEL_ID = "fixture-carrier-uniqueid";
const WRONG_CHANNEL_ID = "fixture-wrong-channel-uniqueid";
const CAPTURE_ID = "16f368d0-55c1-eb1c-e949-3106c78a892e";
const BASE_UTC = "2026-12-02T12:00:00.000Z";
const FRAME_SAMPLES = 160;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deterministic, leg/frame-distinguishable PCM content so a corrupted retransmit (different content, same offset) is detectable, not accidentally identical by construction. */
function framePcm(leg: PairedRecordingLeg, frameIndex: number, salt = 0): Int16Array {
  const pcm = new Int16Array(FRAME_SAMPLES);
  const base = (leg === "inbound" ? 1 : -1) * (frameIndex + 1) * 7 + salt;
  for (let i = 0; i < FRAME_SAMPLES; i++) pcm[i] = (base + i) % 2000;
  return pcm;
}

function frame(
  leg: PairedRecordingLeg,
  frameIndex: number,
  arrivedAtUtc = BASE_UTC,
  salt = 0,
): PairedRecordingFrame {
  return {
    leg,
    sampleOffset: frameIndex * FRAME_SAMPLES,
    pcm: framePcm(leg, frameIndex, salt),
    arrivedAtUtc,
  };
}

function armFixture(
  overrides: Partial<{ captureId: string; carrierChannelId: string; consentGranted: boolean }> = {},
): PairedRecordingCapture {
  return new PairedRecordingCapture({
    captureId: CAPTURE_ID,
    carrierChannelId: CARRIER_CHANNEL_ID,
    consentGranted: true,
    ...overrides,
  });
}

/** Feeds N fully-paired, gap-free frames (both legs, frames 0..n-1) and returns the capture. */
function feedNormalFrames(capture: PairedRecordingCapture, count: number): void {
  for (let i = 0; i < count; i++) {
    expect(capture.acceptFrame(frame("inbound", i), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.acceptFrame(frame("outbound", i), CARRIER_CHANNEL_ID)).toBe(true);
  }
}

describe("UV-REC-002-PBX-PAIRED-SOURCE: paired recording producer", () => {
  it("ships the pinned modules that encode and expose the authenticated raw spool", () => {
    expect(ASTERISK_REQUIRED_MODULES).toEqual(expect.arrayContaining([
      "res_ari_recordings.so",
      "res_stasis_recording.so",
      "format_sln.so",
      "codec_alaw.so",
      "codec_ulaw.so",
    ]));
  });

  it("rejects evidence entirely when nothing gap-free has been committed (empty source)", () => {
    const capture = armFixture();
    expect(capture.cursor()).toBeNull();
    expect(capture.cursorWireValue()).toBeNull();
  });

  it("unconsented: refuses to commit audio and freezes capture permanently", () => {
    const capture = armFixture({ consentGranted: false });
    expect(capture.acceptFrame(frame("inbound", 0), CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toBeNull();
    // Even a later, otherwise-valid paired frame cannot resurrect it.
    expect(capture.acceptFrame(frame("outbound", 0), CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.cursor()).toBeNull();
  });

  it("wrong leg: rejects a frame observed on a different channel than the armed carrier channel", () => {
    const capture = armFixture();
    expect(capture.acceptFrame(frame("inbound", 0), WRONG_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toBeNull();
  });

  it("wrong leg after partial progress: freezes without discarding the already-committed prefix", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 2);
    const before = capture.cursor();
    expect(before?.committedSamples).toBe(2 * FRAME_SAMPLES);
    expect(capture.acceptFrame(frame("inbound", 2), WRONG_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toStrictEqual(before);
  });

  it("gap: a forward jump in one leg's sample offset freezes at the last committed boundary, keeping prior evidence", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 3);
    const before = capture.cursor();
    expect(before?.committedSamples).toBe(3 * FRAME_SAMPLES);
    // Inbound jumps straight to frame 5 instead of 3 (frames 3-4 lost).
    expect(capture.acceptFrame(frame("inbound", 5), CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toStrictEqual(before);
    // Further frames, even well-formed ones, are refused once frozen.
    expect(capture.acceptFrame(frame("outbound", 3), CARRIER_CHANNEL_ID)).toBe(false);
  });

  it("gap before any boundary is committed: rejects evidence entirely (empty source)", () => {
    const capture = armFixture();
    expect(capture.acceptFrame(frame("inbound", 4), CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.cursor()).toBeNull();
  });

  it("truncation: a short frame (not exactly 160 samples) is rejected and freezes capture", () => {
    const capture = armFixture();
    const short: PairedRecordingFrame = {
      leg: "inbound",
      sampleOffset: 0,
      pcm: new Int16Array(FRAME_SAMPLES - 1),
      arrivedAtUtc: BASE_UTC,
    };
    expect(capture.acceptFrame(short, CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toBeNull();
  });

  it("premature hangup: freezes further acceptance but the committed prefix/cursor/digest remain readable after the carrier channel is gone", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 4);
    const liveCursor = capture.cursor();
    expect(liveCursor).not.toBeNull();

    capture.onCarrierHangup();

    // No channel exists to observe any longer, yet the same cursor/digest
    // (and the raw bytes behind it) are still readable by captureId alone.
    const finalCursor = capture.cursor();
    expect(finalCursor).toStrictEqual(liveCursor);
    expect(
      capture.acceptFrame(frame("inbound", 4), CARRIER_CHANNEL_ID),
    ).toBe(false);
    expect(capture.cursor()).toStrictEqual(finalCursor);
  });

  it("retransmit (exact duplicate): a resend of already-committed, identical content is a harmless no-op", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 3);
    const before = capture.cursor();
    expect(capture.acceptFrame(frame("inbound", 1), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.acceptFrame(frame("outbound", 0), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.cursor()).toStrictEqual(before);
  });

  it("retransmit (corrupted): a resend at an already-committed offset with different content is rejected and freezes capture", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 3);
    const before = capture.cursor();
    const corrupted = frame("inbound", 1, BASE_UTC, /* salt */ 999);
    expect(capture.acceptFrame(corrupted, CARRIER_CHANNEL_ID)).toBe(false);
    expect(capture.isFrozen).toBe(true);
    expect(capture.cursor()).toStrictEqual(before);
  });

  it("normal completion: sample cursor and digest advance monotonically and match the actual interleaved bytes", () => {
    const capture = armFixture();
    feedNormalFrames(capture, 5);
    const cursor = capture.cursor();
    expect(cursor).not.toBeNull();
    expect(cursor!.committedSamples).toBe(5 * FRAME_SAMPLES);
    expect(cursor!.sampleZeroUtc).toBe(BASE_UTC);
    expect(cursor!.gapFree).toBe(true);

    const raw = capture.rawPrefixBytes();
    expect(raw.byteLength).toBe(5 * FRAME_SAMPLES * 4);
    expect(sha256Hex(raw)).toBe(cursor!.prefixSha256);

    // De-interleave and confirm each leg matches exactly what was fed in —
    // this is the shared-timebase guarantee: both legs' frame N, and only
    // frame N, land at the same stereo sample position.
    for (let i = 0; i < 5 * FRAME_SAMPLES; i++) {
      const frameIndex = Math.floor(i / FRAME_SAMPLES);
      const within = i % FRAME_SAMPLES;
      const expectedInbound = framePcm("inbound", frameIndex)[within]!;
      const expectedOutbound = framePcm("outbound", frameIndex)[within]!;
      expect(raw.readInt16LE(i * 4)).toBe(expectedInbound);
      expect(raw.readInt16LE(i * 4 + 2)).toBe(expectedOutbound);
    }
  });

  it("sampleZeroUtc is stamped from the first committed frame's own arrival time, never recomputed from wall clock or file length on later reads", () => {
    const capture = armFixture();
    expect(capture.acceptFrame(frame("inbound", 0, "2026-12-02T12:00:00.040Z"), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.acceptFrame(frame("outbound", 0, "2026-12-02T12:00:00.120Z"), CARRIER_CHANNEL_ID)).toBe(true);
    // Committed on the inbound leg's arrival — the leg that happened to
    // close the pair first — not the outbound leg's later timestamp, and
    // not some later read's own Date.now().
    expect(capture.cursor()!.sampleZeroUtc).toBe("2026-12-02T12:00:00.040Z");
    expect(capture.acceptFrame(frame("inbound", 1, "2026-12-02T12:05:00.000Z"), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.acceptFrame(frame("outbound", 1, "2026-12-02T12:05:00.000Z"), CARRIER_CHANNEL_ID)).toBe(true);
    expect(capture.cursor()!.sampleZeroUtc).toBe("2026-12-02T12:00:00.040Z");
  });

  it("registry: GET for a captureId that was never armed behaves like Asterisk's 404 (function-absent)", () => {
    const registry = new PairedRecordingRegistry();
    expect(registry.get(CAPTURE_ID)).toBeNull();
  });

  it("registry: the armed capture stays retrievable by captureId after the carrier channel is gone (final readback)", () => {
    const registry = new PairedRecordingRegistry();
    const capture = registry.arm({
      captureId: CAPTURE_ID,
      carrierChannelId: CARRIER_CHANNEL_ID,
      consentGranted: true,
    });
    feedNormalFrames(capture, 2);
    const liveCursor = capture.cursorWireValue();
    capture.onCarrierHangup();
    const retrieved = registry.get(CAPTURE_ID);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.cursorWireValue()).toBe(liveCursor);
  });

  describe("cross-task contract: the worker's own cursor parser (pinned to 16f368d055c1eb1ce9493106c78a892e26313ceb) accepts this producer's wire output", () => {
    it("parses a normal-completion cursor and decodes the matching raw prefix", () => {
      const capture = armFixture();
      feedNormalFrames(capture, 6);
      const wire = capture.cursorWireValue();
      expect(wire).not.toBeNull();

      const parsed = parsePairedRecordingCursorWire(wire, CARRIER_CHANNEL_ID, CAPTURE_ID);
      expect(parsed).not.toBeNull();
      expect(parsed!.committedSamples).toBe(6 * FRAME_SAMPLES);

      const raw = capture.rawPrefixBytes();
      expect(raw.byteLength).toBe(pairedRecordingCaptureBytes(parsed!));
      const decoded = decodePairedRecordingCapture(raw, parsed!, sha256Hex);
      expect(decoded).not.toBeNull();
      for (let i = 0; i < 6 * FRAME_SAMPLES; i++) {
        const frameIndex = Math.floor(i / FRAME_SAMPLES);
        const within = i % FRAME_SAMPLES;
        expect(decoded!.inbound.readInt16LE(i * 2)).toBe(framePcm("inbound", frameIndex)[within]!);
        expect(decoded!.outbound.readInt16LE(i * 2)).toBe(framePcm("outbound", frameIndex)[within]!);
      }
    });

    it("parses the final, post-hangup cursor identically to the live one", () => {
      const capture = armFixture();
      feedNormalFrames(capture, 3);
      const liveWire = capture.cursorWireValue();
      capture.onCarrierHangup();
      const finalWire = capture.cursorWireValue();
      expect(finalWire).toBe(liveWire);
      const parsed = parsePairedRecordingCursorWire(finalWire, CARRIER_CHANNEL_ID, CAPTURE_ID);
      expect(parsed).not.toBeNull();
    });

    it("rejects the wire value when queried against the wrong channel or wrong captureId, matching the consumer's own binding checks", () => {
      const capture = armFixture();
      feedNormalFrames(capture, 2);
      const wire = capture.cursorWireValue();
      expect(parsePairedRecordingCursorWire(wire, WRONG_CHANNEL_ID, CAPTURE_ID)).toBeNull();
      expect(
        parsePairedRecordingCursorWire(wire, CARRIER_CHANNEL_ID, "00000000-0000-0000-0000-000000000000"),
      ).toBeNull();
    });

    it("rejects a byte prefix that does not match the published digest (tamper/truncation at the transport layer)", () => {
      const capture = armFixture();
      feedNormalFrames(capture, 4);
      const wire = capture.cursorWireValue();
      const parsed = parsePairedRecordingCursorWire(wire, CARRIER_CHANNEL_ID, CAPTURE_ID)!;
      const raw = capture.rawPrefixBytes();
      const tampered = Buffer.from(raw);
      tampered[0] = (tampered[0]! + 1) & 0xff;
      expect(decodePairedRecordingCapture(tampered, parsed, sha256Hex)).toBeNull();
    });
  });
});
