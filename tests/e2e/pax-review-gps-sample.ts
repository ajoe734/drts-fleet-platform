import { expect } from "@playwright/test";

export const GPS_SAMPLE_POLL_OPTIONS = Object.freeze({
  timeout: 40_000,
  intervals: [1000] as const,
});

export type GpsSampleReadStage = "api" | "partner_ssr";

export type PersistedGpsSamplePrecision = {
  event_id: string;
  has_submillisecond_precision: boolean;
  received_at_database: string;
};

export type SkippedWholeMillisecondGpsSample = {
  stage: GpsSampleReadStage;
  eventId: string;
  receivedAtDatabase: string;
  seenCount: number;
};

export function acceptSubmillisecondPersistedGpsSample(
  stage: GpsSampleReadStage,
  event: PersistedGpsSamplePrecision,
  skippedSamples: SkippedWholeMillisecondGpsSample[],
): boolean {
  if (event.has_submillisecond_precision === true) {
    return true;
  }
  const existing = skippedSamples.find(
    (entry) => entry.stage === stage && entry.eventId === event.event_id,
  );
  if (existing) {
    existing.seenCount += 1;
  } else {
    skippedSamples.push({
      stage,
      eventId: event.event_id,
      receivedAtDatabase: event.received_at_database,
      seenCount: 1,
    });
  }
  return false;
}

export async function pollForSubmillisecondGpsSample<
  TObservation,
  TEvent extends PersistedGpsSamplePrecision,
>(options: {
  stage: GpsSampleReadStage;
  skippedSamples: SkippedWholeMillisecondGpsSample[];
  readObservation: () => Promise<TObservation | null>;
  assertPersistedObservation: (observation: TObservation) => Promise<TEvent>;
  assertMatchedSample: (
    observation: TObservation,
    event: TEvent,
  ) => Promise<void> | void;
  pollOptions?: { timeout: number; intervals: number[] };
}): Promise<TEvent> {
  const pollOptions = options.pollOptions ?? {
    timeout: GPS_SAMPLE_POLL_OPTIONS.timeout,
    intervals: [...GPS_SAMPLE_POLL_OPTIONS.intervals],
  };
  let acceptedEvent: TEvent | undefined;
  await expect
    .poll(async () => {
      const observation = await options.readObservation();
      if (!observation) return false;
      const persistedEvent =
        await options.assertPersistedObservation(observation);
      if (
        !acceptSubmillisecondPersistedGpsSample(
          options.stage,
          persistedEvent,
          options.skippedSamples,
        )
      ) {
        return false;
      }
      await options.assertMatchedSample(observation, persistedEvent);
      acceptedEvent = persistedEvent;
      return true;
    }, pollOptions)
    .toBe(true);
  if (!acceptedEvent) {
    throw new Error(
      `GPS sample poll completed without an accepted event for stage ${options.stage}.`,
    );
  }
  return acceptedEvent;
}
