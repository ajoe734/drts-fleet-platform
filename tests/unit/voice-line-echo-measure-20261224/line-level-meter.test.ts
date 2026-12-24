import { describe, expect, it } from "vitest";
import { LineLevelMeter } from "../../../apps/voice-media-worker/src/diagnostics/line-level/line-level-meter";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { call, only, played } from "./call";
import { FRAME, otherSpeaker, speech } from "./line";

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

  // The queue of the PBX holds 1,000 packets and ignores all beyond that, so
  // the marker comes back early. The booking summary takes about 24 s.
  it.each([
    { seconds: 21, notPlayedMs: 1_000 },
    { seconds: 24, notPlayedMs: 4_000 },
  ])(
    "measures only what the PBX played of $seconds s",
    async ({ seconds, notPlayedMs }) => {
      const long = speech(["b01-instant-booking", "g04-mall", "b03-change"]);
      const readback = Int16Array.from(
        { length: seconds * 8_000 },
        (_, i) => long[i % long.length]!,
      );
      const line = { ratio: 0.05, delayMs: 400, noise: 6 };
      const cut = only(
        await call(line, {
          played: readback,
          pbxHolds: 1_000,
          tailMs: 5_100 + notPlayedMs,
        }),
      );
      expect(cut.echo!.pct).toBeGreaterThan(4.9);
      expect(cut.echo!.pct).toBeLessThan(5.1);
      expect(cut).toMatchObject({ playedMs: 20_000, notPlayedMs });
      expect(cut.during!.packets).toBe(999);
      // Exactly as if the rest had never been sent.
      const whole = only(
        await call(line, { played: readback.slice(0, 20 * 8_000) }),
      );
      expect(whole.notPlayedMs).toBe(0);
      expect(cut).toEqual({ ...whole, notPlayedMs });
      expect(cut.echo!.tailPackets).toBeGreaterThan(4);
      expect(cut.heardPackets).toBeGreaterThan(4);
      expect(cut.afterFirstSecond!.max).toBeGreaterThan(100);
    },
  );

  it("reports a readback of which nothing was played", async () => {
    const report = only(
      await call(
        { ratio: 0.05, delayMs: 400 },
        { pbxHolds: 0, tailMs: 15_100 },
      ),
    );
    expect(report).toMatchObject({
      playedMs: 0,
      notPlayedMs: 10_000,
      during: null,
      echo: null,
      atMostPct: null,
    });
  });

  it("does not take a marker a few milliseconds early for a cut", async () => {
    const report = only(
      await call({ ratio: 0.03, delayMs: 400 }, { markerMs: -9 }),
    );
    expect(report).toMatchObject({ playedMs: 10_000, notPlayedMs: 0 });
  });

  it("counts what the route would hear after the readback", async () => {
    const heard = async (...of: Parameters<typeof call>) =>
      only(await call(...of)).heardPackets;
    expect(await heard({ ratio: 0, delayMs: 0, noise: 20 })).toBe(0);
    // Steady noise is silence to the route, however loud.
    expect(await heard({ ratio: 0, delayMs: 0, noise: 100 })).toBe(0);
    const caller = otherSpeaker(speech(["b03-confirm"])).slice(0, 8_000);
    expect(
      await heard(
        { ratio: 0, delayMs: 0, noise: 20 },
        { answer: { atMs: 300, samples: caller } },
      ),
    ).toBeGreaterThan(20);
    // Unknown when the call ended within that second.
    expect(
      await heard(
        { ratio: 0.05, delayMs: 400 },
        { tailMs: 900, until: (meter) => meter.close() },
      ),
    ).toBeNull();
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
