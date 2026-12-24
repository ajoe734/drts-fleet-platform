import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VoiceRecordingContinuationEvent } from "@drts/contracts";

import { GcsObjectStoreClient } from "../../../apps/voice-media-worker/src/recording/gcs-object-store-client";
import { S3ObjectStoreClient } from "../../../apps/voice-media-worker/src/recording/s3-object-store-client";
import { ObjectStoreRecorderObjectStore } from "../../../apps/voice-media-worker/src/recording/object-store-recorder";
import { RecordingContinuation } from "../../../apps/voice-media-worker/src/recording/recording-continuation";
import { FirstPartyVoiceMediaRecordingAdapter, validateFinalRecordingResult } from "../../../apps/api/src/modules/voice-booking/voice-media-recording.adapter";
import {
  SealedRecorder,
  validateSegment,
  verifyRecordedObject,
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

// ---- real-client walk ----

// One HTTP store for both real clients. Last-Modified is whole-second only.
let clock = 0;
const objects = new Map<string, { body: Buffer; meta: Record<string, string>; lm: string; id: string; md5: string }>();
let n = 0; let server: Server; let base = ""; const seenLm: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const u = new URL(req.url!, "http://x"); const key = u.pathname;
      if (req.method === "PUT") {
        const id = `${++n}`; const body = Buffer.concat(chunks);
        const meta = Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^x-(goog|amz)-meta-/.test(k)).map(([k, v]) => [k, String(v)]));
        const lm = new Date(clock).toUTCString(); seenLm.push(lm);
        const o = { body, meta, lm, id, md5: createHash("md5").update(body).digest("base64") };
        objects.set(`${key}#${id}`, o); objects.set(key, o);
        res.writeHead(200, { "x-goog-generation": id, "x-amz-version-id": id, "x-goog-hash": `md5=${o.md5}`, "last-modified": lm }).end();
        return;
      }
      const id = u.searchParams.get("generation") ?? u.searchParams.get("versionId");
      const o = objects.get(id ? `${key}#${id}` : key);
      if (!o) { res.writeHead(404).end(); return; }
      res.writeHead(200, { ...o.meta, "x-goog-generation": o.id, "x-amz-version-id": o.id, "x-goog-hash": `md5=${o.md5}`, "last-modified": o.lm, "content-length": String(o.body.length) }).end(o.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const clients = {
  gcs: () => new GcsObjectStoreClient({ bucket: "voice-recording-test", apiBaseUrl: base, retryDelayMs: 0 }, { accessTokenSource: { getAccessToken: async () => "t" } }),
  s3: () => new S3ObjectStoreClient({ providerName: "t", bucket: "voice-recording-test", region: "us-east-1", endpoint: base, forcePathStyle: true, credentials: { accessKeyId: "a", secretAccessKey: "b" } } as never),
};
const SEC = Date.parse("2026-12-24T10:00:05.000Z");
const ENDED = SEC + 250;
function setup(kind: keyof typeof clients) {
  const scope = { brandId: "SIM-brand", callId: `call-${kind}-${Math.random()}`, recordingId: "rec-1", legId: "leg-1" };
  const store = new ObjectStoreRecorderObjectStore(clients[kind]());
  const rows: VoiceRecordingContinuationEvent[] = [];
  const endedAt = new Date(ENDED).toISOString();
  const refs: never[] = [];
  const ingress = { authorize: async () => ({ source: "recording_fork" as const, channels: ["inbound", "outbound"] as const }) };
  const runtime = new RecordingContinuation(store,
    { append: async (_s, e) => { const v = structuredClone(e); rows.push(v); return v; }, read: async () => structuredClone(rows) },
    { subscribe: () => ({ close() {} }), ingress, closure: { resolve: async () => ({ closedEventId: "close-1", endedAt, endMs: 1000, checkpointRefs: refs }) } });
  const input = (channel: "inbound" | "outbound") => ({ ...scope, channel, startMs: 0, endMs: 1000, utcStart: new Date(ENDED - 1000).toISOString(), utcEnd: endedAt, bytes: Uint8Array.from(channel === "inbound" ? [1, 2, 3] : [4, 5, 6]) });
  const api = new FirstPartyVoiceMediaRecordingAdapter(
    { resolveRecordingContinuationScope: async () => scope, readRecordingContinuation: async () => structuredClone(rows) } as never,
    { resolve: async () => ({ sessionId: "s", callAuthorityToken: "a" }) },
    { baseUrl: "https://w.example.test", internalKey: "k", fetchImpl: async () => Response.json(await runtime.finalize("s", scope)) });
  return { scope, store, rows, runtime, input, api, ingress };
}
describe.each(["gcs", "s3"] as const)("%s real client, whole-second Last-Modified", (kind) => {
  it("seals and reads back in the same second", async () => {
    clock = ENDED + 50; const h = setup(kind);
    const seg = await new SealedRecorder(h.ingress, h.store).seal("c", h.input("inbound"));
    expect(seg.durableAt).toBe("2026-12-24T10:00:05.000Z");
    await verifyRecordedObject(h.store, h.scope, seg);
    await expect(verifyRecordedObject(h.store, h.scope, { ...seg, durableAt: "2026-12-24T10:00:06.000Z" })).rejects.toThrow("Recorder metadata mismatch");
  });
  it("closure -> finalize -> API accepts", async () => {
    clock = ENDED + 50; const h = setup(kind);
    await h.runtime.recordFork("s", h.scope, "c", h.input("inbound"));
    await h.runtime.recordFork("s", h.scope, "c", h.input("outbound"));
    await h.runtime.recordClosure("s", h.scope, "c");
    clock = ENDED + 200;
    const final = await h.api.finalizeRecording({ voiceSessionId: "s", scope: h.scope } as never);
    expect(final.manifestRef.durableAt).toBe("2026-12-24T10:00:05.000Z");
    expect(final.coverage.endedAt).toBe("2026-12-24T10:00:05.250Z");
    expect(h.rows.map((r) => r.kind)).toEqual(["segment", "segment", "closure", "finalized"]);
  });
  it("previous second is still rejected", async () => {
    clock = SEC - 1; const h = setup(kind);
    await expect(new SealedRecorder(h.ingress, h.store).seal("c", h.input("inbound"))).rejects.toThrow("Invalid UTC/durability interval");
  });
  it("manifest stored before a segment is still rejected", async () => {
    clock = SEC + 1500; const h = setup(kind);
    await h.runtime.recordFork("s", h.scope, "c", h.input("inbound"));
    await h.runtime.recordFork("s", h.scope, "c", h.input("outbound"));
    await h.runtime.recordClosure("s", h.scope, "c");
    clock = SEC + 900;
    await expect(h.runtime.finalize("s", h.scope)).rejects.toThrow("Invalid manifest durability metadata");
  });
});
it("the store never returned milliseconds", () => { expect(seenLm.length).toBeGreaterThan(0); expect(seenLm.every((v) => !v.includes("."))).toBe(true); });


// ---- boundary ----
const BH = "a".repeat(64); const bs = { brandId: "b", callId: "c", recordingId: "r", legId: "l" };
const bt = (v: string) => `2026-12-24T10:00:${v}Z`;
// [end, durableAt, accepted]
const BCASES = [
  ["05.999", "05.000", true],
  ["05.000", "05.000", true],
  ["06.000", "05.000", false],
  ["06.001", "05.000", false],
] as const;
describe.each(BCASES)("end %s stored %s accepted=%s", (end, durable, ok) => {
  const seg = () => validateSegment({ ...bs, channel: "inbound", startMs: 0, endMs: 1000, utcStart: new Date(Date.parse(bt(end)) - 1000).toISOString(), utcEnd: bt(end), objectKey: "k", objectVersion: "v", checksum: BH, byteLength: 1, durableAt: bt(durable) });
  const api = () => validateFinalRecordingResult({ scope: bs, recordingId: "r", manifestRef: { objectKey: "k", objectVersion: "v", checksum: BH, byteLength: 1, durableAt: bt(durable) }, coverage: { startMs: 0, endMs: 1000, channels: ["inbound", "outbound"], closedEventId: "e", endedAt: bt(end) }, verifiedAt: bt("30.000") });
  it("worker", () => { if (ok) expect(seg).not.toThrow(); else expect(seg).toThrow("Invalid UTC/durability interval"); });
  it("api", () => { if (ok) expect(api).not.toThrow(); else expect(api).toThrow("voice_recording_manifest_unverified"); });
});

