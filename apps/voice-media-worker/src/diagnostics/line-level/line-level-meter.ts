// Levels and echo of one carrier leg around each confirmation readback.
// Audio is held in memory while a readback plays and is never written out.
// What leaves this file is a report made of numbers only.
import { muLawToPcm16 } from "../../media/audio-codec";
import type { EchoEstimate, EchoInput } from "./estimate-echo";

const FRAME = 160; // 20 ms of mono G.711 μ-law at 8 kHz
const FRAME_MS = 20;
/** As in the route: an echo is expected back within this time, sound below
 * this level is silence, and speech starts at this level. */
const ECHO_RETURN_MS = 1_000;
const AUDIBLE_LEVEL = 64;
const SPEECH_LEVEL = 400;
/** Steady noise is silence to the route up to the smaller of these multiples
 * of the 95th and 5th percentile of what the leg returned while we played. */
const NOISE_OVER_LOUD = 1.25;
const NOISE_OVER_QUIET = 1.5;
/** How long the leg is watched after a readback. */
const AFTER_MS = 5_000;
/** The route refuses longer readbacks. */
const MAX_PLAYED_MS = 30_000;
/** Background is judged on the last minute without our own sound. */
const MAX_IDLE_PACKETS = 3_000;
/** Speech fades in and out over about 200 ms. That is not background. */
const SPEECH_MARGIN = 10;
/** A packet lost or withheld by the network leaves no gap in what the leg
 * delivers. Half a packet later than all that follow for a second is a gap. */
const GAP_MS = 10;
const GAP_LOOKAHEAD = 50;

type Percentiles<K extends string> = { readonly [P in K]: number };
export type LevelSummary = { readonly packets: number } & Percentiles<
  "p5" | "p25" | "p50" | "p75" | "p95" | "max"
>;

/** Levels are RMS per 20 ms packet on the 16-bit scale, as the route uses. */
export interface LineLevelReport {
  /** Counted from one since the worker started. Never a session or number. */
  readonly call: number;
  readonly readback: number;
  readonly playedMs: number;
  /** Given to the PBX but never played: its queue was full. All other values
   * are about the part that did play. */
  readonly notPlayedMs: number;
  readonly played: Percentiles<"p50" | "p95">;
  readonly during: LevelSummary | null;
  readonly afterFirstSecond: LevelSummary | null;
  readonly afterLater: LevelSummary | null;
  /** Packets in the first second after the readback that the route takes for
   * sound, whoever made it. Counted on the line, so it also holds where the
   * estimate below is too low, as in a room that reverberates. Null when the
   * leg was not watched for all of that second. */
  readonly heardPackets: number | null;
  readonly background:
    | ({ readonly packets: number } & Percentiles<"p10" | "p50" | "p90">)
    | null;
  /** Null when no echo could be recognised. See `atMostPct` then. */
  readonly echo: {
    /** Echo level as a percentage of the level played. Sound that a room
     * returns more than 8 ms after the first is not in it. */
    readonly pct: number;
    readonly delayMs: number;
    /** 1: the waveform came back. 0: only its loudness, a coarse estimate. */
    readonly waveform: 0 | 1;
    /** Packets of this echo which reach the leg after the readback and are
     * loud enough to be heard as an answer. The route asks again from 5. */
    readonly tailPackets: number;
  } | null;
  /** Everything the leg returned while we played, as a percentage of the
   * level played. No echo within the first second can be above this. */
  readonly atMostPct: number | null;
}
/** A readback the caller talked over has no complete measurement. */
export interface InterruptedReport {
  readonly call: number;
  readonly readback: number;
  readonly interrupted: 1;
}

export type EstimateEcho = (input: EchoInput) => Promise<EchoEstimate | null>;

interface Received {
  readonly at: number;
  readonly frame: Uint8Array;
}

interface Readback {
  readonly sent: Uint8Array[];
  sentBytes: number;
  readonly received: Received[];
  /** Playout end. Unset while it still plays. */
  endAt: number | undefined;
  /** Packets at its end which the PBX ignored. */
  notPlayed: number;
  readonly after: { readonly at: number; readonly level: number }[];
}

/** RMS around the mean, exactly as the route measures a packet. */
function levelOf(samples: ArrayLike<number>, from: number, to: number): number {
  let sum = 0;
  let power = 0;
  for (let i = from; i < to; i++) {
    const sample = samples[i] ?? 0;
    sum += sample;
    power += sample * sample;
  }
  const n = to - from;
  return Math.sqrt(Math.max(0, power - (sum * sum) / n) / n);
}

const levelsOf = (samples: Int16Array) =>
  Array.from({ length: Math.floor(samples.length / FRAME) }, (_, i) =>
    levelOf(samples, i * FRAME, (i + 1) * FRAME),
  );

const round = (value: number, digits: number) => Number(value.toFixed(digits));

function percentiles(levels: readonly number[]) {
  const sorted = [...levels].sort((a, b) => a - b);
  return (share: number) =>
    round(sorted[Math.round(share * (sorted.length - 1))] ?? 0, 1);
}

function summary(levels: readonly number[]): LevelSummary | null {
  if (!levels.length) return null;
  const at = percentiles(levels);
  return {
    packets: levels.length,
    p5: at(0.05),
    p25: at(0.25),
    p50: at(0.5),
    p75: at(0.75),
    p95: at(0.95),
    max: at(1),
  };
}

function join(frames: readonly Uint8Array[], bytes: number): Uint8Array {
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const frame of frames) {
    all.set(frame, at);
    at += frame.length;
  }
  return all;
}

/** One signal from the packets of a leg. Packets arrive in bursts, so each is
 * placed by the earliest of those around it, and real gaps stay silent. */
function timeline(received: readonly Received[]): {
  readonly samples: Int16Array;
  readonly at: number;
} {
  const early = received.map(({ at }, i) => at - i * FRAME_MS);
  const settled = early.map((_, i) =>
    Math.min(...early.slice(i, i + GAP_LOOKAHEAD)),
  );
  const start = settled[0]!;
  let skipped = 0;
  const slots = settled.map((at, i) => {
    const late = at - start - skipped * FRAME_MS;
    if (late > GAP_MS) skipped += Math.round(late / FRAME_MS);
    return i + skipped;
  });
  const samples = new Int16Array((slots.at(-1)! + 1) * FRAME);
  received.forEach(({ frame }, i) =>
    samples.set(muLawToPcm16(frame), slots[i]! * FRAME),
  );
  return { samples, at: start };
}

export class LineLevelMeter {
  private readbacks = 0;
  /** Estimated end of everything handed to the leg, as the route keeps it. */
  private playoutEnd = -Infinity;
  private readback: Readback | undefined;
  private rest: Uint8Array = new Uint8Array(0);
  private idle: number[] = [];

  constructor(
    private readonly call: number,
    private readonly estimate: EstimateEcho,
    private readonly report: (
      report: LineLevelReport | InterruptedReport,
    ) => void,
    private readonly failed: (error: unknown) => void,
  ) {}

  /** This audio reached the PBX, which plays it after all before it. */
  played(chunk: Uint8Array, now: number): void {
    if (this.readback?.endAt !== undefined) this.finish();
    this.playoutEnd =
      Math.max(now, this.playoutEnd) + (chunk.length / FRAME) * FRAME_MS;
    const readback = this.readback;
    if (!readback) return;
    readback.sent.push(chunk.slice());
    readback.sentBytes += chunk.length;
    if ((readback.sentBytes / FRAME) * FRAME_MS > MAX_PLAYED_MS)
      this.readback = undefined;
  }

  /** The PBX threw away what it had not played yet. */
  flushed(now: number): void {
    this.playoutEnd = Math.min(this.playoutEnd, now);
    if (this.readback?.endAt === undefined) this.readback = undefined;
  }

  /** Controlled playback begins. Whether it is a readback shows at its end. */
  opened(): void {
    if (this.readback?.endAt !== undefined) this.finish();
    this.readback = {
      sent: [],
      sentBytes: 0,
      received: [],
      endAt: undefined,
      notPlayed: 0,
      after: [],
    };
  }

  /** The PBX reports the end of the readback. */
  completed(now: number): void {
    const readback = this.readback;
    if (!readback?.sentBytes || readback.endAt !== undefined) return;
    this.readbacks++;
    // The PBX plays no faster than real time. When it is done early, its queue
    // of 1,000 packets was full and it ignored what came after that.
    const early = Math.round((this.playoutEnd - now) / FRAME_MS);
    readback.notPlayed = Math.max(
      0,
      Math.min(early, readback.sentBytes / FRAME),
    );
    this.playoutEnd = early > 0 ? now : Math.max(this.playoutEnd, now);
    readback.endAt = this.playoutEnd;
  }

  interrupted(): void {
    this.readback = undefined;
    this.report({
      call: this.call,
      readback: ++this.readbacks,
      interrupted: 1,
    });
  }

  received(chunk: Uint8Array, now: number): void {
    const bytes = this.rest.length
      ? join([this.rest, chunk], this.rest.length + chunk.length)
      : chunk;
    let at = 0;
    for (; at + FRAME <= bytes.length; at += FRAME)
      this.packet(bytes.slice(at, at + FRAME), now);
    this.rest = bytes.slice(at);
  }

  private packet(frame: Uint8Array, now: number): void {
    const level = levelOf(muLawToPcm16(frame), 0, FRAME);
    const readback = this.readback;
    if (readback?.sentBytes) {
      if (readback.endAt === undefined || now < readback.endAt) {
        // A notice has no end reported here. Its audio must not stay.
        if (now > this.playoutEnd + ECHO_RETURN_MS) this.readback = undefined;
        else readback.received.push({ at: now, frame });
      } else if (now < readback.endAt + AFTER_MS)
        readback.after.push({ at: now, level });
      else this.finish();
    }
    if (now < this.playoutEnd + ECHO_RETURN_MS) return;
    this.idle.push(level);
    if (this.idle.length > 2 * MAX_IDLE_PACKETS)
      this.idle = this.idle.slice(-MAX_IDLE_PACKETS);
  }

  /** The leg is gone. Report what is complete and drop the rest. */
  close(): void {
    if (this.readback?.endAt !== undefined) this.finish();
    this.readback = undefined;
  }

  private finish(): void {
    const { sent, sentBytes, notPlayed, received, endAt, after } =
      this.readback!;
    this.readback = undefined;
    const played = muLawToPcm16(
      join(sent, sentBytes).subarray(0, sentBytes - notPlayed * FRAME),
    );
    const playedMs = (played.length / FRAME) * FRAME_MS;
    const playedAt = endAt! - playedMs;
    const during = received.filter(({ at }) => at >= playedAt && at < endAt!);
    const duringLevels = during.map(({ frame }) =>
      levelOf(muLawToPcm16(frame), 0, FRAME),
    );
    const sentLevels = levelsOf(played);
    const sentAt = percentiles(sentLevels);
    const split = endAt! + ECHO_RETURN_MS;
    const first = after.filter(({ at }) => at < split).map((p) => p.level);
    const later = after.filter(({ at }) => at >= split).map((p) => p.level);
    const line = percentiles(duringLevels);
    const steady = Math.min(
      NOISE_OVER_LOUD * line(0.95),
      NOISE_OVER_QUIET * line(0.05),
    );
    const energy = (levels: readonly number[]) =>
      levels.reduce((sum, level) => sum + level ** 2, 0);
    // Whatever its delay, the echo of all but the last second is in `during`.
    const settled = energy(sentLevels.slice(0, -ECHO_RETURN_MS / FRAME_MS));
    const report = {
      call: this.call,
      readback: this.readbacks,
      playedMs,
      notPlayedMs: notPlayed * FRAME_MS,
      played: { p50: sentAt(0.5), p95: sentAt(0.95) },
      during: summary(duringLevels),
      afterFirstSecond: summary(first),
      afterLater: summary(later),
      heardPackets: later.length
        ? first.filter((level) => level >= Math.max(AUDIBLE_LEVEL, steady))
            .length
        : null,
      background: this.background(),
      atMostPct:
        duringLevels.length && settled
          ? round(100 * Math.sqrt(energy(duringLevels) / settled), 2)
          : null,
    };
    if (!during.length) {
      this.report({ ...report, echo: null });
      return;
    }
    const returned = timeline(during);
    this.estimate({
      // The estimate takes this memory with it. The levels stay.
      played: played.slice(),
      playedAt,
      returned: returned.samples,
      returnedAt: returned.at,
    })
      .then((echo) =>
        this.report({
          ...report,
          echo: echo && {
            pct: round(100 * echo.ratio, 2),
            delayMs: Math.round(echo.delayMs),
            waveform: echo.waveform ? 1 : 0,
            tailPackets: tailPackets(played, echo),
          },
        }),
      )
      .catch(this.failed);
  }

  private background(): LineLevelReport["background"] {
    const levels = this.idle.slice(-MAX_IDLE_PACKETS);
    const quiet = levels.filter(
      (_, i) =>
        !levels
          .slice(Math.max(0, i - SPEECH_MARGIN), i + SPEECH_MARGIN + 1)
          .some((level) => level >= SPEECH_LEVEL),
    );
    if (!quiet.length) return null;
    const at = percentiles(quiet);
    return {
      packets: quiet.length,
      p10: at(0.1),
      p50: at(0.5),
      p90: at(0.9),
    };
  }
}

/** Packets of the echo that arrive once the readback is over, and are loud
 * enough for the route to hear them. */
function tailPackets(played: Int16Array, echo: EchoEstimate): number {
  const late = Math.max(0, Math.round(echo.delayMs * 8));
  let count = 0;
  for (let at = played.length - late; at < played.length; at += FRAME)
    if (levelOf(played, at, at + FRAME) * echo.ratio >= AUDIBLE_LEVEL) count++;
  return count;
}
