// One call with one readback, driven through the meter packet by packet.
import { expect } from "vitest";
import { estimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/estimate-echo";
import {
  LineLevelMeter,
  type InterruptedReport,
  type LineLevelReport,
} from "../../../apps/voice-media-worker/src/diagnostics/line-level/line-level-meter";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { FRAME, returned, speech, type Line } from "./line";

export const played = speech(["b01-instant-booking", "g04-mall"]).slice(
  0,
  10 * 8_000,
);
const packets = (samples: Int16Array) =>
  Array.from({ length: samples.length / FRAME }, (_, i) =>
    pcm16ToMuLaw(samples.slice(i * FRAME, (i + 1) * FRAME)),
  );

/** `idleMs` of line, a readback, and `tailMs` after it. The PBX gets the
 * readback in one burst and plays it at its own pace, as the real one. */
export async function call(
  line: Line,
  options: {
    played?: Int16Array;
    /** The PBX plays this many packets of it and ignores the rest. */
    pbxHolds?: number;
    /** The marker comes back this much after the last sample. */
    markerMs?: number;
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
  const { idleMs = 4_000, tailMs = 5_100, markerMs = 0 } = options;
  const sent = options.played ?? played;
  const heard = sent.slice(0, (options.pbxHolds ?? Infinity) * FRAME);
  const quiet = new Int16Array(idleMs * 8);
  const back = returned(Int16Array.from([...quiet, ...heard]), line, tailMs);
  if (options.answer)
    options.answer.samples.forEach((sample, i) => {
      const at = quiet.length + heard.length + options.answer!.atMs * 8 + i;
      if (at < back.length) back[at]! += sample;
    });
  const start = 50_000;
  const begins = start + idleMs;
  const ends = begins + heard.length / 8 + markerMs;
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
      run: (now) => packets(sent).forEach((frame) => meter.played(frame, now)),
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

export const only = (reports: (LineLevelReport | InterruptedReport)[]) => {
  expect(reports).toHaveLength(1);
  return reports[0] as LineLevelReport;
};
