import { describe, expect, it } from "vitest";

import { validateFinalRecordingResult } from "../../../apps/api/src/modules/voice-booking/voice-media-recording.adapter";
import {
  validateSegment,
  type RecorderSegment,
} from "../../../apps/voice-media-worker/src/recording/sealed-recorder";

// Object stores report Last-Modified with whole-second precision only.
const END = "2026-12-24T10:00:05.250Z";
const CASES: ReadonlyArray<{ name: string; durableAt: string; ok: boolean }> = [
  { name: "same second whole-second durableAt", durableAt: "2026-12-24T10:00:05.000Z", ok: true },
  { name: "previous second whole-second durableAt", durableAt: "2026-12-24T10:00:04.000Z", ok: false },
  { name: "exact whole-second end", durableAt: "2026-12-24T10:00:06.000Z", ok: true },
  { name: "millisecond durableAt before end", durableAt: "2026-12-24T10:00:05.249Z", ok: false },
  { name: "millisecond durableAt at end", durableAt: "2026-12-24T10:00:05.250Z", ok: true },
];
const HASH = "a".repeat(64);

function segment(durableAt: string, utcEnd = END): RecorderSegment {
  const startMs = Date.parse(utcEnd) - 1000;
  return {
    brandId: "b",
    callId: "c",
    recordingId: "r",
    legId: "l",
    channel: "inbound",
    startMs: 0,
    endMs: 1000,
    utcStart: new Date(startMs).toISOString(),
    utcEnd,
    objectKey: "k",
    objectVersion: "v",
    checksum: HASH,
    byteLength: 10,
    durableAt,
  };
}
function final(durableAt: string, endedAt = END, verifiedAt = "2026-12-24T10:01:00.000Z") {
  return {
    scope: { brandId: "b", callId: "c", recordingId: "r", legId: "l" },
    recordingId: "r",
    manifestRef: { objectKey: "k", objectVersion: "v", checksum: HASH, byteLength: 10, durableAt },
    coverage: {
      startMs: 0,
      endMs: 5250,
      channels: ["inbound", "outbound"],
      closedEventId: "e",
      endedAt,
    },
    verifiedAt,
  };
}

describe("durableAt second precision", () => {
  for (const c of CASES) {
    it(`worker validateSegment: ${c.name}`, () => {
      const run = () => validateSegment(segment(c.durableAt));
      if (c.ok) expect(run).not.toThrow();
      else expect(run).toThrow("Invalid UTC/durability interval");
    });
    it(`api validateFinalRecordingResult: ${c.name}`, () => {
      const run = () => validateFinalRecordingResult(final(c.durableAt));
      if (c.ok) {
        const out = run();
        expect(out.manifestRef.durableAt).toBe(c.durableAt);
      } else expect(run).toThrow("voice_recording_manifest_unverified");
    });
  }
  it("still rejects durableAt later than verifiedAt", () => {
    expect(() =>
      validateFinalRecordingResult(final("2026-12-24T10:00:05.000Z", END, "2026-12-24T10:00:04.000Z")),
    ).toThrow("voice_recording_manifest_unverified");
  });
});
