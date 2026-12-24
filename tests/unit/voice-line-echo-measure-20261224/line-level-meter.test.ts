import { describe, expect, it } from "vitest";
import { estimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/estimate-echo";
import {
  LineLevelMeter,
  type InterruptedReport,
  type LineLevelReport,
} from "../../../apps/voice-media-worker/src/diagnostics/line-level/line-level-meter";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { FRAME, otherSpeaker, returned, speech, type Line } from "./line";

const played = speech(["b01-instant-booking", "g04-mall"]).slice(0, 10 * 8_000);
const packets = (samples: Int16Array) =>
  Array.from({ length: samples.length / FRAME }, (_, i) =>
    pcm16ToMuLaw(samples.slice(i * FRAME, (i + 1) * FRAME)),
  );

/** One call: `idleMs` of line, a readback, and `tailMs` after it. The PBX gets
 * the readback in one burst and plays it at its own pace, as the real one. */
async function call(
  line: Line,
  options: {
    idleMs?: number;
    tailMs?: number;
    /** Arrival of packet `i`, moved by this much. */
    late?: (i: number) => number;
    lost?: (i: number) => boolean;
    answer?: { atMs: number; samples: Int16Array };
    until?: (meter: LineLevelMeter, now: number) => void;
  } = {},
) {
  const reports: (LineLevelReport | InterruptedReport)[] = [];
  const failures: unknown[] = [];
  const meter = new LineLevelMeter(
    7,
    async (input) => estimateEcho(input),
    (report) => reports.push(report),
    (error) => failures.push(error),
  );
  const { idleMs = 4_000, tailMs = 5_100 } = options;
  const quiet = new Int16Array(idleMs * 8);
  const back = returned(Int16Array.from([...quiet, ...played]), line, tailMs);
  if (options.answer)
    options.answer.samples.forEach((sample, i) => {
      const at = quiet.length + played.length + options.answer!.atMs * 8 + i;
      if (at < back.length) back[at]! += sample;
    });
  const start = 50_000;
  const begins = start + idleMs;
  const ends = begins + played.length / 8;
  const events = packets(back)
    .map((frame, i) => ({
      at: start + i * 20 + (options.late?.(i) ?? 0),
      run: (now: number) => meter.received(frame, now),
      lost: options.lost?.(i) ?? false,
    }))
    .filter(({ lost }) => !lost);
  events.push(
    {
      at: begins - 0.5,
      run: () => meter.opened(),
      lost: false,
    },
    {
      at: begins,
      run: (now) =>
        packets(played).forEach((frame) => meter.played(frame, now)),
      lost: false,
    },
    { at: ends, run: (now) => meter.completed(now), lost: false },
  );
  events.sort((a, b) => a.at - b.at);
  for (const { at, run } of events) run(at);
  options.until?.(meter, events.at(-1)!.at);
  await new Promise((resolve) => setImmediate(resolve));
  expect(failures).toEqual([]);
  return reports;
}
const only = (reports: (LineLevelReport | InterruptedReport)[]) => {
  expect(reports).toHaveLength(1);
  return reports[0] as LineLevelReport;
};

describe("line level meter", () => {
  it("reports the echo, its tail and the levels around one readback", async () => {
    const report = only(
      await call({ ratio: 0.03, delayMs: 400, noise: 20 }, {}),
    );
    expect(report).toMatchObject({ call: 7, readback: 1, playedMs: 10_000 });
    expect(report.echo!.pct).toBeCloseTo(3, 1);
    // A packet is timed by its arrival, which is when its last sample is in.
    expect(Math.abs(report.echo!.delayMs - 400)).toBeLessThanOrEqual(2);
    expect(report.echo!.waveform).toBe(1);
    // A packet that arrives just as the readback starts or ends is before it.
    expect(report.during!.packets).toBe(499);
    expect(report.afterFirstSecond!.packets).toBe(49);
    expect(report.afterLater!.packets).toBe(200);
    expect(report.background!.p50).toBeGreaterThan(18);
    expect(report.background!.p50).toBeLessThan(22);
    // The echo adds to the noise during the readback, and is gone later.
    expect(report.during!.p95).toBeGreaterThan(100);
    expect(report.afterLater!.max).toBeLessThan(30);
    expect(report.atMostPct).toBeGreaterThan(report.echo!.pct);
  });

  it("counts only echo packets a listener could hear after the readback", async () => {
    const tail = async (ratio: number, delayMs: number) =>
      only(await call({ ratio, delayMs })).echo!.tailPackets;
    expect(await tail(0.005, 400)).toBe(0);
    const [short, long] = [await tail(0.05, 100), await tail(0.05, 800)];
    expect(short).toBeGreaterThan(0);
    expect(short).toBeLessThanOrEqual(5);
    expect(long).toBeGreaterThan(short);
    expect(long).toBeLessThanOrEqual(40);
  });

  it("finds no echo on a clean line and still bounds it", async () => {
    const report = only(await call({ ratio: 0, delayMs: 0, noise: 20 }));
    expect(report.echo).toBeNull();
    expect(report.atMostPct).toBeGreaterThan(0.5);
    expect(report.atMostPct).toBeLessThan(1.5);
  });

  it("is not misled by bursts, stalls and lost packets", async () => {
    const report = only(
      await call(
        { ratio: 0.02, delayMs: 215 },
        {
          // The event loop stalls for 130 ms every second, plus jitter.
          late: (i) => (i % 50 < 7 ? (7 - (i % 50)) * 20 - 10 : (i * 7) % 5),
          lost: (i) => i % 97 === 5,
        },
      ),
    );
    expect(report.echo!.pct).toBeGreaterThan(1.8);
    expect(report.echo!.pct).toBeLessThan(2.2);
    expect(Math.abs(report.echo!.delayMs - 215)).toBeLessThanOrEqual(5);
  });

  it("leaves the caller's own speech out of the background and the echo", async () => {
    const caller = otherSpeaker(speech(["b03-confirm"])).slice(0, 8_000);
    const report = only(
      await call(
        { ratio: 0.02, delayMs: 200, noise: 40 },
        { answer: { atMs: 300, samples: caller } },
      ),
    );
    expect(report.afterFirstSecond!.max).toBeGreaterThan(400);
    expect(report.echo!.pct).toBeCloseTo(2, 1);
    expect(report.background!.p50).toBeGreaterThan(36);
    expect(report.background!.p50).toBeLessThan(44);
  });

  it("reports what is complete when the call ends or we speak again", async () => {
    const cut = only(
      await call(
        { ratio: 0.02, delayMs: 200 },
        { tailMs: 1_500, until: (meter) => meter.close() },
      ),
    );
    expect(cut.afterLater!.packets).toBe(25);
    const next = only(
      await call(
        { ratio: 0.02, delayMs: 200 },
        {
          tailMs: 1_500,
          until: (meter, now) => meter.played(new Uint8Array(FRAME), now),
        },
      ),
    );
    expect(next).toEqual(cut);
  });

  it("says that a readback was interrupted, without levels", async () => {
    const reports: object[] = [];
    const meter = new LineLevelMeter(
      1,
      async () => null,
      (report) => reports.push(report),
      () => undefined,
    );
    meter.opened();
    meter.played(pcm16ToMuLaw(played.slice(0, 1_600)), 100);
    meter.flushed(150);
    meter.interrupted();
    meter.close();
    expect(reports).toEqual([{ call: 1, readback: 1, interrupted: 1 }]);
  });

  it("keeps no audio of a notice, an endless playback or a finished readback", async () => {
    const held = (meter: LineLevelMeter) =>
      (meter as unknown as { readback: unknown }).readback;
    const make = () =>
      new LineLevelMeter(
        1,
        async () => null,
        () => undefined,
        () => undefined,
      );
    const line = new Uint8Array(FRAME).fill(0xff);

    const notice = make();
    notice.opened();
    notice.played(line, 100);
    notice.received(line, 110);
    expect(held(notice)).toBeDefined();
    notice.received(line, 1_200); // 1 s after its end, nobody claimed it.
    expect(held(notice)).toBeUndefined();

    const endless = make();
    endless.opened();
    for (let i = 0; i <= 30 * 50; i++) endless.played(line, 100);
    expect(held(endless)).toBeUndefined();

    let finished: LineLevelMeter | undefined;
    await call(
      { ratio: 0, delayMs: 0 },
      { until: (meter) => (finished = meter) },
    );
    expect(held(finished!)).toBeUndefined();
  });
});
