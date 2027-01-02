import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import {
  voiceRecordingContinuationEventSchema,
  type VoiceRecordingContinuationEvent,
  type VoiceRecordingFinalization,
} from "@drts/contracts";
import {
  cutPbxPairedCaptureAtStasisEnd,
  decodePbxPairedCapture,
  parsePbxPairedCaptureCursor,
  type PbxTerminalPairedCapture,
} from "../../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";
import {
  RecordingContinuation,
  type RecordingContinuationJournal,
} from "../../../../apps/voice-media-worker/src/recording/recording-continuation";
import type { RecordingScope } from "../../../../apps/voice-media-worker/src/recording/sealed-recorder";
import {
  ImmutableRecordingManifests,
  type RecordingManifest,
} from "../../../../apps/voice-media-worker/src/recording/immutable-manifest";
import { ArchiveTestStore } from "./paired-archive-store";
import { checkpointPairedArchive } from "./paired-archive";

afterEach(() => vi.restoreAllMocks());

type Event = VoiceRecordingContinuationEvent;
const channels = ["inbound", "outbound"] as const;
const start = Date.UTC(2026, 0, 1);
const at = (ms: number) => new Date(start + ms).toISOString();
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const prefixMs = 40;

// Two tones the caller and the system can be told apart by.
function tone(hz: number, ms: number) {
  const pcm = Buffer.alloc(16 * ms);
  for (let i = 0; i < 8 * ms; i++)
    pcm.writeInt16LE(
      Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / 8000)),
      i * 2,
    );
  return pcm;
}

interface Options {
  endMs?: number;
  outbound?: Buffer;
  /** Another call that already writes to the same store. */
  beside?: { client: ArchiveTestStore; clock: { ms: number } };
}
function call({ endMs = 80, outbound, beside }: Options = {}) {
  const tracks = {
    inbound: tone(280, endMs),
    outbound: outbound ?? tone(760, endMs),
  };
  const clock = beside?.clock ?? { ms: 0 };
  clock.ms = prefixMs + 10;
  const client =
    beside?.client ?? new ArchiveTestStore(() => new Date(at(clock.ms)));
  const voiceSessionId = randomUUID();
  const carrierChannelId = randomUUID();
  const legId = randomUUID();
  const captureId: string = randomUUID();
  const scope: RecordingScope = {
    brandId: "fixture",
    callId: randomUUID(),
    legId,
    // As issued by the API. The PBX capture has its own UUID.
    recordingId: sha256(Buffer.from(JSON.stringify([voiceSessionId, legId]))),
  };
  const events: Event[] = [];
  const lose = { kind: "" };
  const journal: RecordingContinuationJournal = {
    async read(session, requested) {
      expect(session).toBe(voiceSessionId);
      return structuredClone(
        events.filter(
          (e) => !requested || isDeepStrictEqual(e.scope, requested),
        ),
      );
    },
    async append(session, raw) {
      expect(session).toBe(voiceSessionId);
      const event = voiceRecordingContinuationEventSchema.parse(raw);
      const previous = events.find((e) => e.eventKey === event.eventKey);
      if (previous && !isDeepStrictEqual(event, previous))
        throw new Error("voice_recording_event_conflict");
      if (!previous) events.push(event);
      if (lose.kind === event.kind) {
        lose.kind = "";
        throw new Error("reply lost after commit");
      }
      return structuredClone(event);
    },
  };
  const stasisEndAt = at(endMs + 38);
  const full: PbxTerminalPairedCapture = {
    captureId,
    carrierChannelId,
    startMs: 0,
    endMs,
    utcStart: at(0),
    utcEnd: at(endMs),
    inbound: Buffer.from(tracks.inbound),
    outbound: Buffer.from(tracks.outbound),
    stasisEndAt,
    terminalCutoff: { stasisEndAt, carrierEndSample: 8 * endMs },
  };
  const proof = {
    closedEventId: randomUUID() as string,
    stasisEndAt,
    inboundSha256: sha256(tracks.inbound),
    outboundSha256: sha256(tracks.outbound),
  };
  const live = {
    captureId,
    carrierChannelId,
    startMs: 0,
    endMs: prefixMs,
    utcStart: at(0),
    utcEnd: at(prefixMs),
    inbound: full.inbound.subarray(0, 16 * prefixMs),
    outbound: full.outbound.subarray(0, 16 * prefixMs),
  };
  const binding = {
    voiceSessionId,
    scope,
    carrierChannelId,
    captureId,
    journal,
    client,
  };
  return {
    ...{ binding, client, clock, events, full, live, lose, proof, scope },
    tracks,
    kinds: () => events.map((e) => e.kind),
    async checkpoint() {
      const archive = await checkpointPairedArchive(binding, live);
      clock.ms = endMs + 100;
      return archive;
    },
  };
}
type Call = ReturnType<typeof call>;

async function finalized(options?: Options) {
  const c = call(options);
  const archive = await c.checkpoint();
  const closed = await archive.close(c.full, c.proof);
  const result = await closed.finalize(c.scope);
  return { ...c, ...closed, archive, result };
}

// Shares no code with the helper: exact versions, own digest, own JSON parse.
async function readBack(c: Call, { manifestRef }: VoiceRecordingFinalization) {
  const read = async (ref: {
    objectKey: string;
    objectVersion: string;
    checksum: string;
    durableAt: string;
  }) => {
    const object = await c.client.getObjectVersion(
      ref.objectKey,
      ref.objectVersion,
    );
    expect(sha256(object.body)).toBe(ref.checksum);
    expect(object.storedAt).toBe(ref.durableAt);
    return Buffer.from(object.body);
  };
  const parse = async (ref: typeof manifestRef) =>
    JSON.parse((await read(ref)).toString("utf8")) as RecordingManifest;
  const manifest = await parse(manifestRef);
  const checkpoints = await Promise.all(
    (manifest.finalization?.checkpointRefs ?? []).map(parse),
  );
  const track = async (channel: string) =>
    Buffer.concat(
      await Promise.all(
        manifest.segments.filter((s) => s.channel === channel).map(read),
      ),
    );
  return {
    manifest,
    checkpoints,
    inbound: await track("inbound"),
    outbound: await track("outbound"),
  };
}

it.each([
  ["at the checkpoint", 40, 4],
  ["inside a 20 ms frame", 63, 6],
  ["on a frame boundary", 80, 6],
])(
  "seals both directions when the call ends %s and repeats without a new version",
  async (_, endMs, versions) => {
    const c = call({ endMs });
    const archive = await c.checkpoint();
    expect(c.client.size).toBe(3);
    expect(c.kinds()).toEqual(["segment", "segment", "checkpoint"]);

    const closed = await archive.close(c.full, c.proof);
    const first = await closed.finalize(c.scope);
    expect(first.scope).toEqual(c.scope);
    expect(first.coverage).toEqual({
      startMs: 0,
      endMs,
      channels: ["inbound", "outbound"],
      closedEventId: c.proof.closedEventId,
      endedAt: at(endMs),
    });

    const saved = await readBack(c, first);
    expect(saved.inbound.equals(c.tracks.inbound)).toBe(true);
    expect(saved.outbound.equals(c.tracks.outbound)).toBe(true);
    expect(saved.manifest.scope).toEqual(c.scope);
    expect(saved.manifest.segments).toHaveLength(versions - 2);
    expect(saved.checkpoints).toHaveLength(1);
    expect(saved.checkpoints[0]).toMatchObject({
      scope: c.scope,
      startMs: 0,
      endMs: prefixMs,
      segments: saved.manifest.segments.slice(0, 2),
    });

    const again = await archive.close(c.full, c.proof);
    expect(await again.finalize(c.scope)).toStrictEqual(first);
    expect(await closed.finalize(c.scope)).toStrictEqual(first);
    expect(c.client.size).toBe(versions);
    expect(c.kinds().filter((kind) => kind === "closure")).toHaveLength(1);
    expect(c.kinds().filter((kind) => kind === "finalized")).toHaveLength(1);
  },
);

it("archives what the Worker decodes and cuts from the PBX recording", async () => {
  const c = call();
  const raw = Buffer.alloc(32 * 80);
  for (let i = 0; i < 8 * 80; i++) {
    c.tracks.inbound.copy(raw, i * 4, i * 2, i * 2 + 2);
    c.tracks.outbound.copy(raw, i * 4 + 2, i * 2, i * 2 + 2);
  }
  // The PBX commits whole 20 ms frames. The carrier left inside the last one.
  const observe = (ms: number, terminal?: object) => {
    const bytes = raw.subarray(0, 32 * ms);
    const cursor = parsePbxPairedCaptureCursor(
      JSON.stringify({
        captureId: c.binding.captureId,
        carrierChannelId: c.binding.carrierChannelId,
        rateHz: 8000,
        sampleZeroUtc: at(0),
        committedSamples: 8 * ms,
        prefixSha256: sha256(bytes),
        gapFree: true,
        ...terminal,
      }),
      c.binding.carrierChannelId,
      c.binding.captureId,
      terminal ? "terminal" : "active",
    );
    return decodePbxPairedCapture(bytes, cursor!)!;
  };
  const stasisEndAt = at(101);
  const live = observe(40);
  const terminal = cutPbxPairedCaptureAtStasisEnd(
    observe(80, {
      terminal: true,
      terminalCutoff: { carrierEndSample: 8 * 63, stasisEndAt },
    }),
    stasisEndAt,
  )!;
  const archive = await checkpointPairedArchive(c.binding, live);
  c.clock.ms = 200;
  const spool = {
    inbound: c.tracks.inbound.subarray(0, 16 * 63),
    outbound: c.tracks.outbound.subarray(0, 16 * 63),
  };
  const { finalize } = await archive.close(terminal, {
    closedEventId: randomUUID(),
    stasisEndAt,
    inboundSha256: sha256(spool.inbound),
    outboundSha256: sha256(spool.outbound),
  });
  const saved = await readBack(c, await finalize(c.scope));
  expect(saved.manifest.endMs).toBe(63);
  for (const channel of channels)
    expect(saved[channel].equals(spool[channel])).toBe(true);
});

it("keeps the checkpoint when the caller reuses its audio buffers", async () => {
  const c = call();
  const archive = await c.checkpoint();
  const terminal = { ...c.full, inbound: Buffer.from(c.full.inbound) };
  c.live.inbound.fill(1);
  const { finalize } = await archive.close(terminal, c.proof);
  const saved = await readBack(c, await finalize(c.scope));
  expect(saved.inbound.equals(c.tracks.inbound)).toBe(true);
});

it.each<[string, RegExp, (c: Call) => void]>([
  [
    "another carrier channel",
    /Capture carrier channel/,
    (c) => (c.live.carrierChannelId = randomUUID()),
  ],
  [
    "another capture",
    /PBX capture ID/,
    (c) => (c.live.captureId = randomUUID()),
  ],
  [
    "a missing track",
    /outbound track length/,
    (c) => (c.live.outbound = Buffer.alloc(0)),
  ],
  [
    "a capture that starts later",
    /Capture must start at zero/,
    (c) => (c.live.startMs = 20),
  ],
  [
    "an empty capture",
    /Capture length/,
    (c) =>
      Object.assign(c.live, {
        ...{ endMs: 0, utcEnd: at(0) },
        ...{ inbound: Buffer.alloc(0), outbound: Buffer.alloc(0) },
      }),
  ],
  [
    "a UTC start in another format",
    /Capture UTC start/,
    (c) => (c.live.utcStart = "2026-01-01T00:00:00Z"),
  ],
  [
    "a capture ID the PBX cannot issue",
    /Archive identity/,
    (c) => (c.live.captureId = c.binding.captureId = "recording"),
  ],
  [
    "the recording ID in place of the capture ID",
    /Archive identity/,
    (c) => (c.live.captureId = c.binding.captureId = c.scope.recordingId),
  ],
  [
    "the capture ID in place of the recording ID",
    /Archive identity/,
    (c) => (c.scope.recordingId = c.binding.captureId),
  ],
  [
    "the recording ID of another leg",
    /Archive identity/,
    (c) => (c.scope.legId = randomUUID()),
  ],
  [
    "the recording ID of another session",
    /Archive identity/,
    (c) => (c.binding.voiceSessionId = randomUUID()),
  ],
  [
    "a blank leg",
    /Archive identity/,
    (c) =>
      Object.assign(c.scope, {
        legId: " ",
        recordingId: sha256(
          Buffer.from(JSON.stringify([c.binding.voiceSessionId, " "])),
        ),
      }),
  ],
  [
    "a capture that has already ended",
    /needs an active capture/,
    (c) => Object.assign(c.live, { terminalCutoff: c.full.terminalCutoff }),
  ],
  [
    "a store that is not the memory store",
    /Isolated memory store required/,
    (c) => Object.assign(c.binding, { client: { ...c.client } }),
  ],
])("writes no checkpoint for %s", async (_, reason, change) => {
  const c = call();
  change(c);
  await expect(c.checkpoint()).rejects.toThrow(reason);
  expect(c.client.size).toBe(0);
  expect(c.events).toEqual([]);
});

it("refuses a second checkpoint without harming the first", async () => {
  const c = call();
  const archive = await c.checkpoint();
  await expect(c.checkpoint()).rejects.toThrow(/already has a checkpoint/);
  expect(c.client.size).toBe(3);
  const { finalize } = await archive.close(c.full, c.proof);
  await finalize(c.scope);
});

const silence = Buffer.alloc(16 * 80);
it.each<[string, RegExp, (c: Call) => void, Options?]>([
  [
    "another carrier channel",
    /Capture carrier channel/,
    (c) => (c.full.carrierChannelId = randomUUID()),
  ],
  [
    "another capture",
    /PBX capture ID/,
    (c) => (c.full.captureId = randomUUID()),
  ],
  [
    "the recording ID in place of the capture ID",
    /PBX capture ID/,
    (c) => (c.full.captureId = c.scope.recordingId),
  ],
  [
    "swapped tracks",
    /PBX inbound digest/,
    (c) =>
      Object.assign(c.full, {
        inbound: c.full.outbound,
        outbound: c.full.inbound,
      }),
  ],
  [
    "tracks swapped together with their digests",
    /Checkpoint inbound prefix changed/,
    (c) => {
      const { inboundSha256, outboundSha256 } = c.proof;
      Object.assign(c.full, {
        inbound: c.full.outbound,
        outbound: c.full.inbound,
      });
      Object.assign(c.proof, {
        inboundSha256: outboundSha256,
        outboundSha256: inboundSha256,
      });
    },
  ],
  [
    "the system echoed into the caller track",
    /PBX inbound digest/,
    (c) => {
      for (let i = 0; i < c.full.inbound.length; i += 2)
        c.full.inbound.writeInt16LE(
          c.full.inbound.readInt16LE(i) +
            Math.round(c.full.outbound.readInt16LE(i) / 2),
          i,
        );
    },
  ],
  [
    "one track recorded twice",
    /Tracks are identical/,
    (c) => {
      c.full.inbound = c.full.outbound;
      c.proof.inboundSha256 = c.proof.outboundSha256;
    },
  ],
  [
    "a missing track",
    /outbound track length/,
    (c) => (c.full.outbound = Buffer.alloc(0)),
  ],
  [
    "a dropped track filled with silence",
    /Track outbound is silent/,
    () => {},
    { outbound: silence },
  ],
  [
    "one truncated track",
    /inbound track length/,
    (c) => (c.full.inbound = c.full.inbound.subarray(0, -2)),
  ],
  [
    "both tracks truncated with a matching cutoff",
    /PBX inbound digest/,
    (c) =>
      Object.assign(c.full, {
        endMs: 63,
        utcEnd: at(63),
        inbound: c.full.inbound.subarray(0, 16 * 63),
        outbound: c.full.outbound.subarray(0, 16 * 63),
        terminalCutoff: { ...c.full.terminalCutoff, carrierEndSample: 8 * 63 },
      }),
  ],
  [
    "an end before the checkpoint",
    /ends before the checkpoint/,
    (c) => {
      const inbound = c.full.inbound.subarray(0, 16 * 20);
      const outbound = c.full.outbound.subarray(0, 16 * 20);
      Object.assign(c.full, {
        ...{ endMs: 20, utcEnd: at(20), inbound, outbound },
        terminalCutoff: { ...c.full.terminalCutoff, carrierEndSample: 160 },
      });
      c.proof.inboundSha256 = sha256(inbound);
      c.proof.outboundSha256 = sha256(outbound);
    },
  ],
  [
    "a cutoff at another sample",
    /PBX terminal cutoff/,
    (c) => c.full.terminalCutoff!.carrierEndSample--,
  ],
  ["no PBX cutoff", /PBX terminal cutoff/, (c) => delete c.full.terminalCutoff],
  [
    "a cutoff for another StasisEnd",
    /PBX terminal cutoff/,
    (c) => (c.full.terminalCutoff!.stasisEndAt = at(119)),
  ],
  [
    "another StasisEnd than the persisted event",
    /Capture StasisEnd/,
    (c) => (c.proof.stasisEndAt = at(119)),
  ],
  [
    "audio after StasisEnd",
    /Audio after StasisEnd/,
    (c) =>
      (c.proof.stasisEndAt =
        c.full.stasisEndAt =
        c.full.terminalCutoff!.stasisEndAt =
          at(79)),
  ],
  [
    "changed audio inside the checkpoint",
    /Checkpoint inbound prefix changed/,
    (c) => {
      c.full.inbound.writeInt16LE(150, 2);
      c.proof.inboundSha256 = sha256(c.full.inbound);
    },
  ],
  [
    "another UTC origin",
    /UTC origin changed/,
    (c) => Object.assign(c.full, { utcStart: at(1), utcEnd: at(81) }),
  ],
  [
    "a UTC end that does not match the length",
    /Capture UTC end/,
    (c) => (c.full.utcEnd = at(79)),
  ],
  [
    "a wrong inbound digest",
    /PBX inbound digest/,
    (c) => (c.proof.inboundSha256 = "0".repeat(64)),
  ],
  [
    "a wrong outbound digest",
    /PBX outbound digest/,
    (c) => (c.proof.outboundSha256 = "0".repeat(64)),
  ],
  [
    "no closing event",
    /Closing event ID/,
    (c) => (c.proof.closedEventId = " "),
  ],
])("writes nothing at hangup for %s", async (_, reason, change, options) => {
  const c = call(options);
  const archive = await c.checkpoint();
  change(c);
  await expect(archive.close(c.full, c.proof)).rejects.toThrow(reason);
  expect(c.client.size).toBe(3);
  expect(c.kinds()).toEqual(["segment", "segment", "checkpoint"]);
});

it("rejects a checkpoint stored only after hangup", async () => {
  const c = call();
  c.clock.ms = 119;
  const archive = await c.checkpoint();
  await expect(archive.close(c.full, c.proof)).rejects.toThrow(
    /Checkpoint was stored after StasisEnd/,
  );
  expect(c.client.size).toBe(3);
});

it("rejects changed closing evidence on a repeat", async () => {
  const c = await finalized();
  await expect(
    c.archive.close(c.full, { ...c.proof, closedEventId: randomUUID() }),
  ).rejects.toThrow(/Closing evidence changed/);
  expect(await c.finalize(c.scope)).toStrictEqual(c.result);
});

it("keeps the first StasisEnd although the audio end stays the same", async () => {
  const c = call();
  const archive = await c.checkpoint();
  const later = structuredClone({ full: c.full, proof: c.proof });
  later.proof.stasisEndAt =
    later.full.stasisEndAt =
    later.full.terminalCutoff!.stasisEndAt =
      at(119);
  // The first close fixes the time even if its write is not acknowledged.
  const put = c.client.putObjectVersion.bind(c.client);
  c.client.putObjectVersion = async () => {
    throw new Error("store unavailable");
  };
  await expect(archive.close(c.full, c.proof)).rejects.toThrow(
    /store unavailable/,
  );
  c.client.putObjectVersion = put;
  await expect(archive.close(later.full, later.proof)).rejects.toThrow(
    /StasisEnd changed/,
  );
  expect(c.client.size).toBe(3);
  const closed = await archive.close(c.full, c.proof);
  const result = await closed.finalize(c.scope);
  // The recording ends with the audio. The event happened later.
  expect(result.coverage.endedAt).toBe(at(80));
  expect(c.proof.stasisEndAt).toBe(at(118));
  await expect(archive.close(later.full, later.proof)).rejects.toThrow(
    /StasisEnd changed/,
  );
  const again = await archive.close(c.full, c.proof);
  expect(await again.finalize(c.scope)).toStrictEqual(result);
  expect(c.client.size).toBe(6);
});

it.each<[string, (c: Call, other: Call) => void]>([
  ["is missing", (c) => c.events.splice(2, 1)],
  [
    "belongs to another call",
    (c, other) => (c.events[2]!.payload = other.events[2]!.payload),
  ],
])("cannot close when the journaled checkpoint %s", async (_, change) => {
  const c = call();
  const other = call({ beside: c });
  const archive = await c.checkpoint();
  await other.checkpoint();
  change(c, other);
  await expect(archive.close(c.full, c.proof)).rejects.toThrow(
    /closure checkpoint index mismatch/,
  );
  expect(c.kinds()).not.toContain("closure");
});

// Every stored object is read by the Worker first and by the helper last.
// The change applies to only one of those reads, so each must find it.
const faults = ["version", "content", "time", "length", "availability"];
const found = {
  manifest: [
    /Manifest integrity mismatch/,
    /Manifest integrity mismatch/,
    /Stored time/,
    /Manifest integrity mismatch/,
    /Recording manifest unreadable/,
  ],
  track: [
    /Object version mismatch/,
    /Object checksum mismatch/,
    /Recorder metadata mismatch/,
    /Object checksum mismatch/,
    /Recording object unreadable/,
  ],
  helper: [
    /Stored version/,
    /Stored digest/,
    /Stored time/,
    /Stored length/,
    /Unknown recording version/,
  ],
};
it.each(
  (["checkpoint", "manifest", "inbound", "outbound"] as const).flatMap((role) =>
    faults.flatMap((fault, i) => {
      const worker =
        role === "checkpoint" || role === "manifest" ? "manifest" : "track";
      return [
        // The Worker ignores the storage time of a manifest.
        ...(worker === "manifest" && fault === "time"
          ? []
          : ([[role, fault, "first", found[worker][i]!]] as const)),
        [role, fault, "last", found.helper[i]!] as const,
      ];
    }),
  ),
)("rejects a stored %s with a changed %s on the %s read", async (...row) => {
  const [role, fault, turn, reason] = row;
  const c = await finalized();
  const target =
    role === "checkpoint"
      ? c.archive.checkpoint
      : role === "manifest"
        ? c.result.manifestRef
        : c.events.flatMap((e) =>
            e.kind === "segment" && e.payload.channel === role
              ? [e.payload]
              : [],
          )[1]!;
  const read = c.client.getObjectVersion.bind(c.client);
  let reads = 0;
  let changed = 0;
  c.client.getObjectVersion = async (key, version) => {
    const object = await read(key, version);
    if (version !== target.objectVersion || ++reads !== changed) return object;
    if (fault === "availability") throw new Error("Unknown recording version");
    if (fault === "version") object.versionId = randomUUID();
    if (fault === "time") object.storedAt = at(5000);
    if (fault === "length") object.body = object.body.subarray(1);
    if (fault === "content") object.body[object.body.length - 1]! ^= 1;
    return object;
  };
  expect(await c.finalize(c.scope)).toStrictEqual(c.result);
  expect(reads).toBeGreaterThan(1);
  changed = turn === "first" ? 1 : reads;
  reads = 0;
  await expect(c.finalize(c.scope)).rejects.toThrow(reason);
  expect(reads).toBe(changed);
  expect(() => c.evidence()).toThrow(/not verified/);
  changed = 0;
  expect(await c.finalize(c.scope)).toStrictEqual(c.result);
});

// The digests of these recordings are all consistent. Only the content is wrong.
it("rejects audio that the Worker stored wrongly", async () => {
  const { recordFork } = RecordingContinuation.prototype;
  vi.spyOn(RecordingContinuation.prototype, "recordFork").mockImplementation(
    function (this: RecordingContinuation, session, scope, credential, input) {
      const bytes = Buffer.from(input.bytes);
      if (input.startMs > 0) bytes.reverse();
      const changed = { ...input, bytes };
      return recordFork.call(this, session, scope, credential, changed);
    },
  );
  await expect(finalized()).rejects.toThrow(
    /Stored inbound track differs from the PBX/,
  );
});

it("rejects a checkpoint that the Worker sealed too short", async () => {
  const { seal } = ImmutableRecordingManifests.prototype;
  vi.spyOn(
    ImmutableRecordingManifests.prototype,
    "seal",
  ).mockImplementationOnce(function (this: ImmutableRecordingManifests, input) {
    return seal.call(this, { ...input, endMs: input.endMs - 10 });
  });
  await expect(finalized()).rejects.toThrow(/Checkpoint manifest/);
});

it("rejects the checkpoint returned as the final recording", async () => {
  const c = call();
  const archive = await c.checkpoint();
  const { finalize } = await archive.close(c.full, c.proof);
  const real = RecordingContinuation.prototype.finalize;
  vi.spyOn(RecordingContinuation.prototype, "finalize").mockImplementation(
    async function (this: RecordingContinuation, ...args) {
      const result = await real.apply(this, args);
      return { ...result, manifestRef: { ...archive.checkpoint } };
    },
  );
  await expect(finalize(c.scope)).rejects.toThrow(/Final manifest/);
});

type Payload<K extends Event["kind"]> = Extract<Event, { kind: K }>["payload"];
function payload<K extends Event["kind"]>(c: Call, kind: K): Payload<K> {
  return c.events.filter((e) => e.kind === kind).at(-1)!.payload as Payload<K>;
}
async function newVersion(
  c: Call,
  ref: { objectKey: string; objectVersion: string; durableAt: string },
) {
  const { body, metadata } = await c.client.getObjectVersion(
    ref.objectKey,
    ref.objectVersion,
  );
  const put = await c.client.putObjectVersion(ref.objectKey, body, metadata);
  Object.assign(ref, { objectVersion: put.versionId, durableAt: put.storedAt });
}
const closureMismatch = /finalization does not match closure/;
it.each<
  [
    string,
    RegExp,
    (c: Call, other: Awaited<ReturnType<typeof finalized>>) => unknown,
  ]
>([
  [
    "a lost checkpoint",
    /Journal checkpoint index/,
    (c) => c.events.splice(2, 1),
  ],
  ["a lost segment", closureMismatch, (c) => c.events.splice(0, 1)],
  [
    "an emptied checkpoint index",
    closureMismatch,
    (c) => (payload(c, "closure").checkpointRefs = []),
  ],
  [
    "another segment version",
    closureMismatch,
    (c) => newVersion(c, payload(c, "segment")),
  ],
  [
    "another checkpoint version",
    /Journal checkpoint index/,
    (c) => newVersion(c, payload(c, "checkpoint")),
  ],
  [
    "another manifest version with the same content",
    /Final recording changed/,
    (c) => newVersion(c, payload(c, "finalized").manifestRef),
  ],
  [
    "a wrong segment digest",
    closureMismatch,
    (c) => (payload(c, "segment").checksum = "0".repeat(64)),
  ],
  [
    "a wrong manifest digest",
    /Manifest integrity mismatch/,
    (c) => (payload(c, "finalized").manifestRef.checksum = "0".repeat(64)),
  ],
  [
    "another call's manifest",
    /Manifest scope mismatch/,
    (c, other) =>
      (payload(c, "finalized").manifestRef = other.result.manifestRef),
  ],
  [
    "another call's checkpoint",
    /Journal checkpoint index/,
    (c, other) =>
      Object.assign(payload(c, "checkpoint"), other.archive.checkpoint),
  ],
])("rejects a journal with %s", async (_, reason, change) => {
  const c = await finalized();
  const other = await finalized({ beside: c });
  await change(c, other);
  await expect(c.finalize(c.scope)).rejects.toThrow(reason);
  expect(() => c.evidence()).toThrow(/not verified/);
  expect(await other.finalize(other.scope)).toStrictEqual(other.result);
});

it.each(["brandId", "callId", "legId", "recordingId"] as const)(
  "refuses to finalize another %s",
  async (key) => {
    const c = call();
    const archive = await c.checkpoint();
    const { finalize } = await archive.close(c.full, c.proof);
    await expect(finalize({ ...c.scope, [key]: randomUUID() })).rejects.toThrow(
      /Finalize scope/,
    );
    expect(c.kinds()).not.toContain("finalized");
  },
);

it.each(["segment", "checkpoint", "closure", "finalized"])(
  "keeps one %s when the journal commits it but the reply is lost",
  async (kind) => {
    const c = call();
    c.lose.kind = kind;
    const archive = await c.checkpoint();
    const { finalize } = await archive.close(c.full, c.proof);
    const result = await finalize(c.scope);
    expect(c.lose.kind).toBe("");
    expect(c.client.size).toBe(6);
    expect(c.kinds()).toEqual([
      ...["segment", "segment", "checkpoint"],
      ...["segment", "segment", "closure", "finalized"],
    ]);
    expect(await finalize(c.scope)).toStrictEqual(result);
  },
);

it.each([
  ["first outbound segment", 2],
  ["checkpoint", 3],
  ["last outbound segment", 5],
  ["final manifest", 6],
])("retries after the store loses the reply to the %s", async (_, nth) => {
  const c = call();
  const put = c.client.putObjectVersion.bind(c.client);
  let puts = 0;
  c.client.putObjectVersion = async (...args) => {
    const stored = await put(...args);
    if (++puts === nth) throw new Error("reply lost after commit");
    return stored;
  };
  let failures = 0;
  const retry = async <T>(step: () => Promise<T>) => {
    try {
      return await step();
    } catch (error) {
      expect(String(error)).toContain("reply lost after commit");
      failures++;
      return step();
    }
  };
  const archive = await retry(() => c.checkpoint());
  const closed = await retry(() => archive.close(c.full, c.proof));
  const result = await retry(() => closed.finalize(c.scope));
  expect(failures).toBe(1);
  // The unacknowledged version stays behind and nothing refers to it.
  expect(c.client.size).toBe(7);
  expect(closed.evidence().versions).toBe(6);
  const saved = await readBack(c, result);
  for (const channel of channels)
    expect(saved[channel].equals(c.tracks[channel])).toBe(true);
});

const grant = { admissionId: "a1", principalId: "worker", epoch: 1 };
const nextGrant = { ...grant, admissionId: "a2", epoch: 2 };
function admit(
  c: Call,
  value: typeof grant,
  kinds: readonly ("admission" | "attachment")[] = ["admission", "attachment"],
) {
  for (const kind of kinds)
    c.events.push({
      kind,
      eventKey: `${kind}:${value.epoch}`,
      scope: c.scope,
      payload: { ...value },
    });
}
function dropGrants(c: Call) {
  const rest = c.events.filter(
    (e) => e.kind !== "admission" && e.kind !== "attachment",
  );
  c.events.splice(0, c.events.length, ...rest);
}
function finalEvent(c: Call) {
  const event = c.events.find((e) => e.kind === "finalized");
  if (event?.kind !== "finalized") throw new Error("Not finalized");
  return event;
}

it("binds the final recording to the attached admission only", async () => {
  const c = call();
  admit(c, grant, ["admission"]);
  const archive = await c.checkpoint();
  const { finalize } = await archive.close(c.full, c.proof);
  await expect(finalize(c.scope)).rejects.toThrow(
    /consumed_admission_unavailable/,
  );
  expect(c.kinds()).not.toContain("finalized");
  admit(c, grant, ["attachment"]);
  const result = await finalize(c.scope);
  expect(c.events.at(-1)).toMatchObject({
    kind: "finalized",
    payload: result,
    authority: grant,
  });
  admit(c, nextGrant, ["admission"]);
  await expect(finalize(c.scope)).rejects.toThrow(
    /consumed_admission_unavailable/,
  );
});

it.each<[string, RegExp, (c: Call) => unknown, typeof grant?]>([
  [
    "lost its grant",
    /Journal final authority/,
    (c) => delete finalEvent(c).authority,
    grant,
  ],
  [
    "names another principal",
    /Journal final authority/,
    (c) => (finalEvent(c).authority!.principalId = "other"),
    grant,
  ],
  [
    "belongs to an earlier attachment",
    /Recording authority changed/,
    (c) => admit(c, nextGrant),
    grant,
  ],
  [
    "lost every trace of its grant",
    /consumed_admission_unavailable/,
    (c) => {
      dropGrants(c);
      delete finalEvent(c).authority;
    },
    grant,
  ],
  [
    "had its principal replaced everywhere",
    /Journal final authority/,
    (c) => {
      for (const event of c.events)
        if (event.kind === "admission" || event.kind === "attachment")
          event.payload.principalId = "other";
      finalEvent(c).authority!.principalId = "other";
    },
    grant,
  ],
  [
    "names a grant that was never attached",
    /Journal final authority/,
    (c) => (finalEvent(c).authority = { ...grant }),
  ],
])("rejects a final recording that %s", async (_, reason, change, value) => {
  const c = call();
  if (value) admit(c, value);
  const archive = await c.checkpoint();
  const closed = await archive.close(c.full, c.proof);
  const result = await closed.finalize(c.scope);
  expect(finalEvent(c).authority).toEqual(value);
  const evidence = closed.evidence();
  const events = structuredClone(c.events);
  change(c);
  await expect(closed.finalize(c.scope)).rejects.toThrow(reason);
  expect(() => closed.evidence()).toThrow(/not verified/);
  c.events.splice(0, c.events.length, ...events);
  expect(await closed.finalize(c.scope)).toStrictEqual(result);
  expect(closed.evidence()).toEqual(evidence);
  expect(c.client.size).toBe(6);
});

it("does not seal an admitted call as one without a grant", async () => {
  const c = call();
  admit(c, grant);
  const archive = await c.checkpoint();
  const { finalize } = await archive.close(c.full, c.proof);
  dropGrants(c);
  await expect(finalize(c.scope)).rejects.toThrow(
    /consumed_admission_unavailable/,
  );
  expect(c.kinds()).not.toContain("finalized");
});

it("rejects a recording sealed before its grant, also when the grant is lost", async () => {
  const c = await finalized();
  admit(c, grant);
  await expect(c.finalize(c.scope)).rejects.toThrow(
    /Recording authority changed/,
  );
  dropGrants(c);
  await expect(c.finalize(c.scope)).rejects.toThrow(
    /consumed_admission_unavailable/,
  );
  expect(c.evidence).toThrow(/not verified/);
});

it("lets the latest attempt decide for every handle of a recording", async () => {
  const c = await finalized();
  const second = await c.archive.close(c.full, c.proof);
  // The new handle read the audio again, but not the manifests.
  for (const { evidence } of [c, second])
    expect(evidence).toThrow(/not verified/);
  await second.finalize(c.scope);
  const evidence = second.evidence();
  expect(c.evidence()).toEqual(evidence);

  const read = c.client.getObjectVersion.bind(c.client);
  const lost = async () => {
    throw new Error("Unknown recording version");
  };
  // Both a failed finalize and a failed close withdraw the evidence.
  for (const step of [
    () => second.finalize(c.scope),
    () => c.finalize(c.scope),
    () => c.archive.close(c.full, c.proof),
  ]) {
    c.client.getObjectVersion = lost;
    await expect(step()).rejects.toThrow(/unreadable/);
    expect(c.evidence).toThrow(/not verified/);
    expect(second.evidence).toThrow(/not verified/);
    c.client.getObjectVersion = read;
    expect(await second.finalize(c.scope)).toStrictEqual(c.result);
    expect(c.evidence()).toEqual(evidence);
    expect(second.evidence()).toEqual(evidence);
  }

  c.client.clear();
  await expect(second.finalize(c.scope)).rejects.toThrow(/unreadable/);
  expect(c.evidence).toThrow(/not verified/);
});

it("does not let an older attempt restore evidence after a newer one failed", async () => {
  const c = await finalized();
  const second = await c.archive.close(c.full, c.proof);
  const read = c.client.getObjectVersion.bind(c.client);
  let resume = () => {};
  const paused = new Promise<void>((resolve) => (resume = resolve));
  c.client.getObjectVersion = async (...args) => {
    await paused;
    return read(...args);
  };
  const older = c.finalize(c.scope);
  await expect(
    second.finalize({ ...c.scope, legId: randomUUID() }),
  ).rejects.toThrow(/Finalize scope/);
  resume();
  expect(await older).toStrictEqual(c.result);
  expect(c.evidence).toThrow(/not verified/);
  expect(second.evidence).toThrow(/not verified/);
});

it("leaves evidence without identities after the store is cleared", async () => {
  const c = call({ endMs: 63 });
  const archive = await c.checkpoint();
  const closed = await archive.close(c.full, c.proof);
  expect(() => closed.evidence()).toThrow(/not verified/);
  const result = await closed.finalize(c.scope);
  const evidence = closed.evidence();
  expect(evidence).toEqual({
    storage: "ephemeral_memory",
    gcsVerified: false,
    livePasses: 0,
    prefixMs: 40,
    terminalMs: 63,
    inboundBytes: 1008,
    outboundBytes: 1008,
    segments: 4,
    versions: 6,
  });
  c.client.clear();
  expect(c.client.size).toBe(0);
  await expect(readBack(c, result)).rejects.toThrow(
    "Unknown recording version",
  );
  await expect(closed.finalize(c.scope)).rejects.toThrow();
  expect(() => closed.evidence()).toThrow(/not verified/);
});
