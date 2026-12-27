import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped harness module
import * as synth from "../sip-to-llm-sim/audio-synth.mjs";
import { verifyPairedDirections, PbxFixtureStore } from "./paired-archive-pbx";

const { pcm16LeToUlaw, ulawToPcm16Le } = synth;
function source(hz: number) {
  const pcm = Buffer.alloc(16000);
  for (let i = 0; i < 8000; i++)
    pcm.writeInt16LE(
      Math.round(9000 * Math.sin((2 * Math.PI * i * hz) / 8000)),
      i * 2,
    );
  const ulaw: Uint8Array = pcm16LeToUlaw(pcm);
  return {
    pcm: Buffer.from(ulawToPcm16Le(ulaw)),
    ulaw,
    sha256: createHash("sha256").update(ulaw).digest("hex"),
  };
}
describe("independent PBX directional content", () => {
  const caller = source(570),
    disclosure = source(1230);
  const bound = { inbound: caller.pcm, outbound: disclosure.pcm };
  it("matches both complete independent 8 kHz sources", () => {
    expect(() =>
      verifyPairedDirections(bound, caller, disclosure),
    ).not.toThrow();
  });
  for (const [label, pcm] of [
    ["swapped", { inbound: disclosure.pcm, outbound: caller.pcm }],
    ["duplicate caller", { ...bound, outbound: caller.pcm }],
    ["missing inbound", { ...bound, inbound: Buffer.alloc(16000) }],
    [
      "partial disclosure",
      { ...bound, outbound: disclosure.pcm.subarray(0, 14000) },
    ],
    [
      "mixed",
      { ...bound, inbound: Buffer.concat([caller.pcm, disclosure.pcm]) },
    ],
  ] as const)
    it("rejects " + label, () => {
      expect(() => verifyPairedDirections(pcm, caller, disclosure)).toThrow();
    });
  it("rejects stale or aliased recording references", () => {
    expect(() =>
      verifyPairedDirections(
        bound,
        { ...caller, sha256: disclosure.sha256 },
        disclosure,
      ),
    ).toThrow();
    expect(() => verifyPairedDirections(bound, caller, caller)).toThrow();
  });
});

it("refuses a different recording even if only one plausible sample changed", () => {
  const caller = source(570);
  const disclosure = source(1230);
  for (const channel of ["inbound", "outbound"] as const) {
    const tracks = {
      inbound: Buffer.from(caller.pcm),
      outbound: Buffer.from(disclosure.pcm),
    };
    tracks[channel][8000] = tracks[channel][8000]! ^ 1;
    expect(() => verifyPairedDirections(tracks, caller, disclosure)).toThrow();
  }
});
describe("whole-track foreign content", () => {
  const caller = source(570),
    disclosure = source(1230);
  const place = (
    ms: number,
    parts: readonly (readonly [number, Buffer, number?])[],
  ) => {
    const track = Buffer.alloc(ms * 16);
    for (const [at, pcm, gain = 1] of parts)
      for (let i = 0; i < pcm.length / 2; i++) {
        const o = at * 16 + i * 2;
        const v =
          track.readInt16LE(o) + Math.round(pcm.readInt16LE(i * 2) * gain);
        track.writeInt16LE(Math.max(-32768, Math.min(32767, v)), o);
      }
    return track;
  };
  it("accepts the exact equal-length legitimate tracks", () => {
    expect(() =>
      verifyPairedDirections(
        {
          inbound: place(3100, [[0, caller.pcm]]),
          outbound: place(3100, [[0, disclosure.pcm]]),
        },
        caller,
        disclosure,
      ),
    ).not.toThrow();
  });
  for (const at of [2100, 1000, 1500])
    for (const side of ["inbound", "outbound"] as const)
      it(`rejects the other clip at ${at} ms in ${side}`, () => {
        const tracks = {
          inbound: place(3100, [[0, caller.pcm]]),
          outbound: place(3100, [[0, disclosure.pcm]]),
        };
        tracks[side] = place(3100, [
          [0, side === "inbound" ? caller.pcm : disclosure.pcm],
          [at, side === "inbound" ? disclosure.pcm : caller.pcm],
        ]);
        expect(() =>
          verifyPairedDirections(tracks, caller, disclosure),
        ).toThrow();
      });
  for (const side of ["inbound", "outbound"] as const)
    it(`rejects a late full ${side} mix at 8500 ms with legitimate sound at 100 ms`, () => {
      const own = side === "inbound" ? caller.pcm : disclosure.pcm;
      const other = side === "inbound" ? disclosure.pcm : caller.pcm;
      const tracks = {
        inbound: place(9500, [[100, caller.pcm]]),
        outbound: place(9500, [[100, disclosure.pcm]]),
      };
      tracks[side] = place(9500, [
        [100, own],
        [8500, other],
      ]);
      expect(() =>
        verifyPairedDirections(tracks, caller, disclosure),
      ).toThrow();
    });
  it("rejects the other clip mixed under legitimate sound", () => {
    const tracks = {
      inbound: place(1500, [
        [100, caller.pcm],
        [100, disclosure.pcm, 0.7],
      ]),
      outbound: place(1500, [[100, disclosure.pcm]]),
    };
    expect(() => verifyPairedDirections(tracks, caller, disclosure)).toThrow();
  });
});
it("keeps spike writes create-only and reads only the requested key and version", async () => {
  const store = new PbxFixtureStore();
  const { versionId } = await store.putObjectVersion("k", Uint8Array.of(7), {});
  await expect(
    store.putObjectVersion("k", Uint8Array.of(8), {}),
  ).rejects.toThrow("Duplicate");
  await expect(store.getObjectVersion("other", versionId)).rejects.toThrow(
    "Unknown",
  );
  await expect(store.getObjectVersion("k", versionId + "x")).rejects.toThrow(
    "Unknown",
  );
  const first = await store.getObjectVersion("k", versionId);
  first.body[0] = 8;
  expect((await store.getObjectVersion("k", versionId)).body[0]).toBe(7);
  store.clear();
  expect(store.size).toBe(0);
  await expect(store.getObjectVersion("k", versionId)).rejects.toThrow(
    "Unknown",
  );
});
