/**
 * `VOICE-E2E-RTP-001-DEV-4` is a development unit under `VOICE-E2E-RTP-001`
 * (owner `Claude`, reviewer `Gemini2`). The parent card keeps its own
 * delivery scope and external acceptance; this card performs no external
 * action and does not modify the parent card, its candidate, or any merged
 * module. It introduces no new production module -- its write scope is
 * exactly this one test file. Every assertion below calls the three
 * already-merged pure functions it reuses verbatim:
 *
 * - `VOICE-E2E-RTP-001-DEV` (`track-analysis.mjs`): `unwrapSequenceNumbers`,
 *   `reconstructTrackPcm`, `buildTrackWav`, `describeTrackWav`,
 *   `PCMU_TRACK_PROFILE`.
 * - `VOICE-E2E-RTP-001-DEV-2` (`playback-cutoff.mjs`): `measurePlaybackCutoff`,
 *   `CUTOFF_REASONS`.
 * - `VOICE-E2E-RTP-001-DEV-3` (`interrupt-cutoff.mjs`): `measureInterruptCutoff`,
 *   `INTERRUPT_CUTOFF_REASONS`, `INTERRUPT_CUTOFF_VERDICTS`.
 *
 * `interrupt-cutoff.test.mjs` (DEV-3's own suite) already covers each
 * module's onset/attribution/deadline logic exhaustively. This file adds
 * three kinds of frame-by-frame verification that suite does not: (1)
 * independently re-deriving, frame by frame from the raw packet array and
 * the *same* exported decode primitives `measurePlaybackCutoff` itself
 * uses, whether the reported residual-audible-frame count after a barge-in
 * genuinely reflects which old-generation frames are left; (2) that a
 * reordered capture, while correctly downgraded to `verdict: "blocked"` by
 * `measureInterruptCutoff`'s own reorder guard, still surfaces the exact
 * same (diagnostic) expired `bargeInCutoffMs` an otherwise-identical,
 * non-reordered capture reports as a `"fail"` -- reordering must change the
 * verdict's trustworthiness, not silently null out or alter the underlying
 * delay number; (3) that a capture missing an explicit playback-identity
 * source (`attribution: null` on an observed callee frame) is rejected
 * with `verdict: "blocked"` rather than silently treated as a clean
 * cutoff, paired with a positive control that is identical except for
 * having that source.
 *
 * Every case is an in-memory plain-object packet array. Nothing here starts
 * a SIP UA, PBX, database, browser, Docker, or Compose service.
 *
 * The two reused modules import from `.mjs` files with no declaration
 * files; `loadModule` below resolves them via a dynamic `import()` whose
 * specifier is a variable (never a string literal), so TypeScript does not
 * attempt -- and therefore does not fail -- to statically resolve module
 * types for them, without widening any locally-declared type here.
 */
import { beforeAll, describe, expect, it } from "vitest";

interface CalleeAttribution {
  callIdHash: string;
  playbackIdHash: string;
  playbackGeneration: number;
}

interface SpeechEvidence {
  speechCandidate: boolean;
  likelyEcho: boolean;
  echoChecked: boolean;
}

interface CallPacket {
  direction: "caller" | "callee";
  ssrc: number;
  callIdHash: string;
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  arrivalMs: number;
  payload: Uint8Array;
  attribution: CalleeAttribution | null;
  speech?: SpeechEvidence;
}

interface CutoffSelector {
  callIdHash: string;
  oldPlaybackGeneration: number;
  oldPlaybackIdHash: string;
  newPlaybackGeneration: number;
  newPlaybackIdHash: string;
}

interface InterruptCutoffSelector extends CutoffSelector {
  cutoffDeadlineMs: number;
}

interface PlaybackCutoffResult {
  determinable: boolean;
  reasons: string[];
  bargeInStartMs: number | null;
  residualFrameCount: number | null;
  residualAudibleFrameCount: number | null;
  residualSilentFrameCount: number | null;
  cutoffDelayMs: number | null;
  bargeInCutoffMs: number | null;
  counts: {
    reorderedPacketCount: number;
    callerReorderedPacketCount: number;
    [key: string]: number;
  };
}

interface InterruptCutoffResult {
  determinable: boolean;
  verdict: "pass" | "fail" | "blocked";
  reasons: string[];
  windowEndMs: number | null;
  bargeInStartMs: number | null;
  bargeInCutoffMs: number | null;
  residualFrameCount: number | null;
  residualAudibleFrameCount: number | null;
}

interface PlaybackCutoffModule {
  CUTOFF_REASONS: Record<string, string>;
  measurePlaybackCutoff: (
    packets: CallPacket[],
    selector: CutoffSelector,
  ) => PlaybackCutoffResult;
}

interface InterruptCutoffModule {
  INTERRUPT_CUTOFF_REASONS: Record<string, string>;
  INTERRUPT_CUTOFF_VERDICTS: readonly string[];
  measureInterruptCutoff: (
    packets: CallPacket[],
    selector: InterruptCutoffSelector,
  ) => InterruptCutoffResult;
}

interface TrackReconstruction {
  ulawBytes: Uint8Array;
}

interface TrackAnalysisModule {
  PCMU_TRACK_PROFILE: {
    payloadType: number;
    sampleRateHz: number;
    channels: number;
    packetizationMs: number;
    samplesPerPacket: number;
  };
  unwrapSequenceNumbers: (packets: CallPacket[]) => number[];
  reconstructTrackPcm: (
    packets: CallPacket[],
    options?: { profile?: unknown },
  ) => TrackReconstruction;
  buildTrackWav: (
    reconstruction: TrackReconstruction,
    options?: { profile?: unknown },
  ) => Uint8Array;
  describeTrackWav: (
    wavBytes: Uint8Array,
    options?: { profile?: unknown },
  ) => { silentFrameCount: number };
}

async function loadModule<T>(specifier: string): Promise<T> {
  return (await import(specifier)) as T;
}

let playbackCutoff: PlaybackCutoffModule;
let interruptCutoff: InterruptCutoffModule;
let trackAnalysis: TrackAnalysisModule;

beforeAll(async () => {
  [playbackCutoff, interruptCutoff, trackAnalysis] = await Promise.all([
    loadModule<PlaybackCutoffModule>("./playback-cutoff.mjs"),
    loadModule<InterruptCutoffModule>("./interrupt-cutoff.mjs"),
    loadModule<TrackAnalysisModule>("./track-analysis.mjs"),
  ]);
});

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

// A real 64-character lowercase-hex digest -- the format `measurePlaybackCutoff`
// (reused unchanged) requires for every `*IdHash` field. Not a SHA-256 of
// anything in particular; just a deterministic, readable stand-in.
function idHash(label: string): string {
  return Buffer.from(label, "utf8")
    .toString("hex")
    .padEnd(64, "0")
    .slice(0, 64);
}

const CALL_ID = idHash("call-dev4");
const AUDIBLE_BYTE = 0x3c; // decodes to a large-magnitude, clearly audible PCM16 sample
const SILENT_BYTE = 0xff; // PCMU silence

function attribution(
  generation: number,
  playbackIdHash: string = idHash(`pb-${generation}`),
): CalleeAttribution {
  return {
    callIdHash: CALL_ID,
    playbackIdHash,
    playbackGeneration: generation,
  };
}

const BASE_SELECTOR: CutoffSelector = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  oldPlaybackIdHash: idHash("pb-1"),
  newPlaybackGeneration: 2,
  newPlaybackIdHash: idHash("pb-2"),
});

function speechFor(byte: number): SpeechEvidence {
  const audible = byte !== SILENT_BYTE;
  return { speechCandidate: audible, likelyEcho: false, echoChecked: audible };
}

interface BuildTrackOptions {
  direction: "caller" | "callee";
  ssrc: number;
  baseSeq: number;
  baseTs: number;
  positions: number[];
  arrivals: number[];
  payloadByte?: (pos: number, index: number) => number;
  attributionFor?: (pos: number, index: number) => CalleeAttribution | null;
}

function buildTrack(opts: BuildTrackOptions): CallPacket[] {
  const payloadByte = opts.payloadByte ?? (() => AUDIBLE_BYTE);
  const attributionFor = opts.attributionFor ?? (() => null);
  return opts.positions.map((pos, index) => {
    const byte = payloadByte(pos, index);
    const payload = new Uint8Array(160).fill(byte);
    const arrivalMs = opts.arrivals[index];
    if (arrivalMs === undefined) {
      throw new Error("fixture_arrivals_shorter_than_positions");
    }
    const base: CallPacket = {
      direction: opts.direction,
      ssrc: opts.ssrc,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: (opts.baseSeq + pos) % SEQ_MOD,
      timestamp: (opts.baseTs + pos * 160) % TS_MOD,
      arrivalMs,
      payload,
      attribution:
        opts.direction === "callee" ? attributionFor(pos, index) : null,
    };
    return opts.direction === "caller"
      ? { ...base, speech: speechFor(byte) }
      : base;
  });
}

function buildCallerTrack(
  opts: Omit<BuildTrackOptions, "direction" | "ssrc" | "baseSeq" | "baseTs">,
): CallPacket[] {
  return buildTrack({
    direction: "caller",
    ssrc: 1111,
    baseSeq: 2000,
    baseTs: 900000,
    ...opts,
  });
}

function buildCalleeTrack(
  opts: Omit<BuildTrackOptions, "direction" | "ssrc" | "baseSeq" | "baseTs">,
): CallPacket[] {
  return buildTrack({
    direction: "callee",
    ssrc: 2222,
    baseSeq: 1000,
    baseTs: 500000,
    ...opts,
  });
}

// The minimal evidence needed for `bargeInStartMs` to resolve to this exact
// instant: a single non-echo speech caller frame.
function callerBargeInAt(arrivalMs: number): CallPacket[] {
  return buildCallerTrack({ positions: [0], arrivals: [arrivalMs] });
}

function mergeCall(...tracks: CallPacket[][]): CallPacket[] {
  return tracks.flat().sort((a, b) => a.arrivalMs - b.arrivalMs);
}

// Decodes exactly one captured callee frame through the same mu-law -> PCM16
// -> WAV pipeline `measurePlaybackCutoff`'s own (unexported) `isAudibleFrame`
// uses, by calling the same exported primitives it is itself built from.
function isAudiblePacket(packet: CallPacket): boolean {
  const reconstruction = trackAnalysis.reconstructTrackPcm([packet], {
    profile: trackAnalysis.PCMU_TRACK_PROFILE,
  });
  const wav = trackAnalysis.buildTrackWav(reconstruction, {
    profile: trackAnalysis.PCMU_TRACK_PROFILE,
  });
  return (
    trackAnalysis.describeTrackWav(wav, {
      profile: trackAnalysis.PCMU_TRACK_PROFILE,
    }).silentFrameCount === 0
  );
}

// Independently re-derives "how many distinct old-generation callee frames
// are both audible and arrived at or after the barge-in" straight from the
// raw packet array -- deduped by first arrival via the same
// `unwrapSequenceNumbers` primitive `measurePlaybackCutoff` uses for its own
// dedup, and decoded one frame at a time via `isAudiblePacket` above -- never
// by reading `measurePlaybackCutoff`'s own internal residual computation.
// This is the frame-by-frame cross-check: the module's own aggregate
// `residualAudibleFrameCount` must agree with this independent per-frame
// walk, not merely be trusted at face value.
function independentResidualAudibleCount(
  packets: CallPacket[],
  selector: CutoffSelector,
  bargeInStartMs: number,
): number {
  const calleePackets = packets.filter(
    (packet) => packet.direction === "callee",
  );
  const unwrappedSeq = trackAnalysis.unwrapSequenceNumbers(calleePackets);
  const seenSequences = new Set<number>();
  let count = 0;
  calleePackets.forEach((packet, index) => {
    const seq = unwrappedSeq[index];
    if (seq === undefined || seenSequences.has(seq)) return;
    seenSequences.add(seq);
    const attribution = packet.attribution;
    if (
      !attribution ||
      attribution.playbackGeneration !== selector.oldPlaybackGeneration ||
      attribution.playbackIdHash !== selector.oldPlaybackIdHash
    ) {
      return;
    }
    if (packet.arrivalMs < bargeInStartMs) return;
    if (!isAudiblePacket(packet)) return;
    count += 1;
  });
  return count;
}

describe("frame-by-frame verification: old-generation residue after a barge-in", () => {
  it("positive: residue is cleared -- the independent per-frame walk confirms zero residual-audible old frames", () => {
    const callee = buildCalleeTrack({
      positions: [0, 1, 2, 3, 4],
      arrivals: [0, 20, 40, 60, 80],
      attributionFor: (pos) => attribution(pos < 3 ? 1 : 2),
    });
    const caller = callerBargeInAt(60); // coincides with the new generation's first frame
    const packets = mergeCall(caller, callee);
    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 20,
    };

    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(true);
    expect(result.verdict).toBe("pass");
    expect(result.bargeInStartMs).toBe(60);
    expect(result.residualAudibleFrameCount).toBe(0);

    const independentCount = independentResidualAudibleCount(
      packets,
      BASE_SELECTOR,
      result.bargeInStartMs as number,
    );
    expect(independentCount).toBe(result.residualAudibleFrameCount);
    expect(independentCount).toBe(0);
  });

  it("negative: residue is not cleared -- the independent per-frame walk confirms the exact residual-audible count the module reports, and the verdict fails", () => {
    const callee = buildCalleeTrack({
      positions: [0, 1, 2, 3, 4, 5],
      arrivals: [0, 20, 40, 60, 80, 100],
      attributionFor: (pos) => attribution(pos < 4 ? 1 : 2),
    });
    const caller = callerBargeInAt(40); // coincides with the third old-generation frame
    const packets = mergeCall(caller, callee);
    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 10,
    };

    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(true);
    expect(result.verdict).toBe("fail");
    expect(result.bargeInStartMs).toBe(40);
    expect(result.residualAudibleFrameCount).toBe(2); // old frames at 40ms and 60ms

    const independentCount = independentResidualAudibleCount(
      packets,
      BASE_SELECTOR,
      result.bargeInStartMs as number,
    );
    expect(independentCount).toBe(result.residualAudibleFrameCount);
    expect(independentCount).toBe(2);
  });
});

describe("reordered captures still report the same expired cutoff delay, only the verdict is downgraded", () => {
  // Old-generation sequence offsets [1, 2, 0] arrive in that order at
  // [0ms, 20ms, 100ms] -- the low-sequence frame (position 0) is the one
  // that straggles in last, giving `reorderedPacketCount=1` even though
  // every anchor (barge-in onset, old/new attribution) still resolves
  // cleanly on its own, and the old generation's own last-arriving frame
  // (100ms) is the same one in both this and the ordered control below.
  const reorderedCallee = () =>
    buildCalleeTrack({
      positions: [1, 2, 0],
      arrivals: [0, 20, 100],
      attributionFor: () => attribution(1),
    });
  // Byte-identical arrival times and attribution, but in ascending
  // sequence order -- the only difference is that this track is not
  // reordered.
  const orderedCallee = () =>
    buildCalleeTrack({
      positions: [0, 1, 2],
      arrivals: [0, 20, 100],
      attributionFor: () => attribution(1),
    });
  const newGeneration = () =>
    buildCalleeTrack({
      positions: [3, 4],
      arrivals: [150, 170],
      attributionFor: () => attribution(2),
    });

  it("negative (reordered): verdict is blocked, but the expired bargeInCutoffMs is still reported, not nulled", () => {
    const caller = callerBargeInAt(40);
    const packets = mergeCall(caller, reorderedCallee(), newGeneration());

    const directResult = playbackCutoff.measurePlaybackCutoff(
      packets,
      BASE_SELECTOR,
    );
    expect(directResult.determinable).toBe(true);
    expect(directResult.counts.reorderedPacketCount).toBe(1);
    expect(directResult.bargeInCutoffMs).toBe(80); // 100 + 20 - 40, well past any short deadline

    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 30,
    };
    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(false);
    expect(result.verdict).toBe("blocked");
    expect(result.reasons).toEqual([
      interruptCutoff.INTERRUPT_CUTOFF_REASONS.REORDERED_PACKETS_PRESENT,
    ]);
    expect(result.windowEndMs).toBeNull();
    // The diagnostic delay the already-merged `measurePlaybackCutoff`
    // computed is unaffected by the reorder guard downgrading the verdict.
    expect(result.bargeInCutoffMs).toBe(80);
  });

  it("positive control (ordered): the identical expired delay instead fails outright, with the same bargeInCutoffMs value", () => {
    const caller = callerBargeInAt(40);
    const packets = mergeCall(caller, orderedCallee(), newGeneration());

    const directResult = playbackCutoff.measurePlaybackCutoff(
      packets,
      BASE_SELECTOR,
    );
    expect(directResult.counts.reorderedPacketCount).toBe(0);
    expect(directResult.bargeInCutoffMs).toBe(80);

    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 30,
    };
    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(true);
    expect(result.verdict).toBe("fail");
    expect(result.reasons).toEqual([
      interruptCutoff.INTERRUPT_CUTOFF_REASONS.RESIDUAL_AFTER_CUTOFF_DEADLINE,
    ]);
    expect(result.windowEndMs).toBe(70); // 40 + 30
    expect(result.bargeInCutoffMs).toBe(80); // identical to the reordered case above
  });
});

describe("a missing playback-identity source is rejected, not treated as a clean cutoff", () => {
  it("negative: an unattributed callee frame in the observation window is blocked", () => {
    const callee = buildCalleeTrack({
      positions: [0, 1, 2],
      arrivals: [0, 20, 40],
      attributionFor: (pos) => {
        if (pos === 0) return attribution(1);
        if (pos === 1) return null; // observed, but no playback identity attached
        return attribution(2);
      },
    });
    const caller = callerBargeInAt(0);
    const packets = mergeCall(caller, callee);
    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 50,
    };

    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(false);
    expect(result.verdict).toBe("blocked");
    expect(result.reasons).toEqual([
      playbackCutoff.CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW,
      interruptCutoff.INTERRUPT_CUTOFF_REASONS.PLAYBACK_CUTOFF_NOT_DETERMINABLE,
    ]);
  });

  it("positive control: the identical capture with every frame attributed resolves cleanly instead", () => {
    const callee = buildCalleeTrack({
      positions: [0, 1, 2],
      arrivals: [0, 20, 40],
      attributionFor: (pos) => attribution(pos < 2 ? 1 : 2),
    });
    const caller = callerBargeInAt(0);
    const packets = mergeCall(caller, callee);
    const selector: InterruptCutoffSelector = {
      ...BASE_SELECTOR,
      cutoffDeadlineMs: 50,
    };

    const result = interruptCutoff.measureInterruptCutoff(packets, selector);

    expect(result.determinable).toBe(true);
    expect(result.verdict).toBe("pass");
    expect(result.reasons).toEqual([]);
    expect(
      result.reasons.includes(
        playbackCutoff.CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW!,
      ),
    ).toBe(false);
  });
});
