import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GPS_SAMPLE_POLL_OPTIONS,
  pollForSubmillisecondGpsSample,
  type PersistedGpsSamplePrecision,
  type SkippedWholeMillisecondGpsSample,
} from "../../e2e/pax-review-gps-sample";

type FakeObservation = {
  eventId: string;
  event: PersistedGpsSamplePrecision;
};

describe("pax-review GPS submillisecond sample polling", () => {
  it("API stage retries past a whole-millisecond sample and accepts the next submillisecond sample", async () => {
    const first: FakeObservation = {
      eventId: "dev-1:101",
      event: {
        event_id: "dev-1:101",
        has_submillisecond_precision: false,
        received_at_database: "2026-12-25 15:40:12.123+00",
      },
    };
    const second: FakeObservation = {
      eventId: "dev-1:102",
      event: {
        event_id: "dev-1:102",
        has_submillisecond_precision: true,
        received_at_database: "2026-12-25 15:40:15.456789+00",
      },
    };
    const sequence = [first, second];
    let readCalls = 0;
    const skippedSamples: SkippedWholeMillisecondGpsSample[] = [];
    const assertMatchedSample = vi.fn();

    const accepted = await pollForSubmillisecondGpsSample({
      stage: "api",
      skippedSamples,
      pollOptions: { timeout: 500, intervals: [10] },
      readObservation: async () => {
        const next = sequence[Math.min(readCalls, sequence.length - 1)]!;
        readCalls += 1;
        return next;
      },
      assertPersistedObservation: async (obs) => obs.event,
      assertMatchedSample,
    });

    expect(readCalls).toBe(2);
    expect(accepted).toEqual(second.event);
    expect(accepted.has_submillisecond_precision).toBe(true);
    expect(assertMatchedSample).toHaveBeenCalledTimes(1);
    expect(assertMatchedSample).toHaveBeenCalledWith(second, second.event);
    expect(skippedSamples).toEqual([
      {
        stage: "api",
        eventId: "dev-1:101",
        receivedAtDatabase: "2026-12-25 15:40:12.123+00",
        seenCount: 1,
      },
    ]);
  });

  it("Partner SSR stage deduplicates repeated whole-millisecond reads and accepts the next submillisecond sample", async () => {
    const wholeMs: FakeObservation = {
      eventId: "dev-1:201",
      event: {
        event_id: "dev-1:201",
        has_submillisecond_precision: false,
        received_at_database: "2026-12-25 15:41:00.500+00",
      },
    };
    const subMs: FakeObservation = {
      eventId: "dev-1:202",
      event: {
        event_id: "dev-1:202",
        has_submillisecond_precision: true,
        received_at_database: "2026-12-25 15:41:03.500123+00",
      },
    };
    const sequence = [wholeMs, wholeMs, subMs];
    let readCalls = 0;
    const skippedSamples: SkippedWholeMillisecondGpsSample[] = [];
    const assertMatchedSample = vi.fn();

    const accepted = await pollForSubmillisecondGpsSample({
      stage: "partner_ssr",
      skippedSamples,
      pollOptions: { timeout: 500, intervals: [10] },
      readObservation: async () => {
        const next = sequence[Math.min(readCalls, sequence.length - 1)]!;
        readCalls += 1;
        return next;
      },
      assertPersistedObservation: async (obs) => obs.event,
      assertMatchedSample,
    });

    expect(readCalls).toBe(3);
    expect(accepted).toEqual(subMs.event);
    expect(assertMatchedSample).toHaveBeenCalledTimes(1);
    expect(assertMatchedSample).toHaveBeenCalledWith(subMs, subMs.event);
    expect(skippedSamples).toEqual([
      {
        stage: "partner_ssr",
        eventId: "dev-1:201",
        receivedAtDatabase: "2026-12-25 15:41:00.500+00",
        seenCount: 2,
      },
    ]);
  });

  it("times out after waiting when every sample lacks submillisecond precision and records skipped sample metadata", async () => {
    const wholeMsOnly: FakeObservation = {
      eventId: "dev-1:301",
      event: {
        event_id: "dev-1:301",
        has_submillisecond_precision: false,
        received_at_database: "2026-12-25 15:42:00.000+00",
      },
    };
    let readCalls = 0;
    const skippedSamples: SkippedWholeMillisecondGpsSample[] = [];
    const assertMatchedSample = vi.fn();

    await expect(
      pollForSubmillisecondGpsSample({
        stage: "partner_ssr",
        skippedSamples,
        pollOptions: { timeout: 120, intervals: [20] },
        readObservation: async () => {
          readCalls += 1;
          return wholeMsOnly;
        },
        assertPersistedObservation: async (obs) => obs.event,
        assertMatchedSample,
      }),
    ).rejects.toThrow(/Timeout 120ms exceeded while waiting on the predicate/);

    expect(readCalls).toBeGreaterThanOrEqual(2);
    expect(assertMatchedSample).not.toHaveBeenCalled();
    expect(skippedSamples).toHaveLength(1);
    expect(skippedSamples[0]).toMatchObject({
      stage: "partner_ssr",
      eventId: "dev-1:301",
      receivedAtDatabase: "2026-12-25 15:42:00.000+00",
    });
    expect(skippedSamples[0]!.seenCount).toBeGreaterThanOrEqual(2);
  });

  it("keeps the 40s/1s poll limit and wires both API and Partner SSR polls through the single shared helper", async () => {
    expect(GPS_SAMPLE_POLL_OPTIONS).toEqual({
      timeout: 40_000,
      intervals: [1000],
    });

    const journeyPath = path.resolve(
      process.cwd(),
      "tests/e2e/pax-review-normal-partner-journey.ts",
    );
    const source = await readFile(journeyPath, "utf8");

    expect(source).not.toMatch(/expect\([^)]*has_submillisecond_precision\)/);
    expect(source).toContain('stage: "api"');
    expect(source).toContain('stage: "partner_ssr"');
    const pollCalls = source.match(/pollForSubmillisecondGpsSample\(/g) ?? [];
    expect(pollCalls).toHaveLength(2);
    expect(source).not.toMatch(
      /pollForSubmillisecondGpsSample\([\s\S]*?pollOptions:/,
    );
    expect(source).toContain("e.received_at::text AS received_at_database");
    expect(source).toContain("skippedWholeMillisecondSamples");
  });

  it("fails immediately without retrying when assertPersistedObservation throws on database mismatch", async () => {
    const first: FakeObservation = {
      eventId: "dev-1:401",
      event: {
        event_id: "dev-1:401",
        has_submillisecond_precision: true,
        received_at_database: "2026-12-25 15:43:00.123456+00",
      },
    };
    const second: FakeObservation = {
      eventId: "dev-1:402",
      event: {
        event_id: "dev-1:402",
        has_submillisecond_precision: true,
        received_at_database: "2026-12-25 15:43:03.123456+00",
      },
    };
    const sequence = [first, second];
    let readCalls = 0;
    let assertCalls = 0;
    const skippedSamples: SkippedWholeMillisecondGpsSample[] = [];
    const assertMatchedSample = vi.fn();

    await expect(
      pollForSubmillisecondGpsSample({
        stage: "api",
        skippedSamples,
        pollOptions: { timeout: 500, intervals: [10] },
        readObservation: async () => {
          const next = sequence[Math.min(readCalls, sequence.length - 1)]!;
          readCalls += 1;
          return next;
        },
        assertPersistedObservation: async () => {
          assertCalls += 1;
          throw new Error("DB task_id mismatch");
        },
        assertMatchedSample,
      }),
    ).rejects.toThrow("DB task_id mismatch");

    expect(readCalls).toBe(1);
    expect(assertCalls).toBe(1);
    expect(assertMatchedSample).not.toHaveBeenCalled();
    expect(skippedSamples).toEqual([]);
  });

  it("fails immediately without retrying when assertMatchedSample throws on coordinate or freshness mismatch", async () => {
    const sample: FakeObservation = {
      eventId: "dev-1:501",
      event: {
        event_id: "dev-1:501",
        has_submillisecond_precision: true,
        received_at_database: "2026-12-25 15:44:00.654321+00",
      },
    };
    let readCalls = 0;
    const skippedSamples: SkippedWholeMillisecondGpsSample[] = [];

    await expect(
      pollForSubmillisecondGpsSample({
        stage: "partner_ssr",
        skippedSamples,
        pollOptions: { timeout: 500, intervals: [10] },
        readObservation: async () => {
          readCalls += 1;
          return sample;
        },
        assertPersistedObservation: async (obs) => obs.event,
        assertMatchedSample: () => {
          throw new Error("GPS freshness exceeded 90000ms");
        },
      }),
    ).rejects.toThrow("GPS freshness exceeded 90000ms");

    expect(readCalls).toBe(1);
    expect(skippedSamples).toEqual([]);
  });
});
