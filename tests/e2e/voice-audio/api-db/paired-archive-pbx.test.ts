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
