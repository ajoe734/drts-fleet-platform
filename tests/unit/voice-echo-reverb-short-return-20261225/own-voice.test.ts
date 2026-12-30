import { describe, expect, it } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { RecentCarrierAudio } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";
import {
  FRAME,
  hearTurn,
  joined,
  otherVoice,
  packets,
  recording,
  returned,
  returns,
  rms,
  startCall,
  type Verdict,
} from "./signals";

// After a readback of more than 13 seconds there is no time left to compare
// single packets with all of it, and a return of a few packets fills no longer
// window. A room that echoes more than it lets through hides the paths that
// explain a window. Both were taken for the caller's answer.
const TIMEOUT = 120_000;
const questions = ["c02-booking-request", "b04-cancel"].map(recording);
const readback = joined(recording("b03-change"), recording("g01-intersection"));
// The questions as far as the call still remembers them, and the readback.
const said = [questions[1]!.subarray(-24_000), readback];
const hear = startCall(questions, readback);
// One packet more, and there is no reference at all.
const longest = joined(readback, recording("b01-instant-booking")).subarray(
  0,
  1_346 * 160,
);
const hearLongest = startCall(questions, longest);

const verdicts = (
  sounds: Iterable<{ pcm: Int16Array; delay: number; lead: number }>,
) => {
  const all: Verdict[] = [];
  for (const { pcm, ...when } of sounds) all.push(hear(pcm, when).verdict);
  return all;
};
const count = (all: readonly Verdict[], verdict: Verdict) =>
  all.filter((one) => one === verdict).length;

describe("what we said coming back", () => {
  // Before, 33 of these 60 passed for an answer.
  it(
    "is no answer when only 60 to 160 ms of it are heard",
    () => {
      const all = verdicts(
        returns(said, { count: 60, seed: 1, packets: [3, 7] }),
      );
      expect(count(all, "silent")).toBe(0);
      expect(count(all, "kept")).toBe(0);
    },
    TIMEOUT,
  );

  // Before, 27 of these 40 did. Some still do: see the README.
  it(
    "is rarely an answer when 60 to 100 ms of it are sent back",
    () => {
      const all = verdicts(
        returns(said, { count: 40, seed: 7, packets: [3, 4] }),
      );
      expect(count(all, "silent")).toBe(0);
      expect(count(all, "kept")).toBeLessThanOrEqual(2);
    },
    TIMEOUT,
  );

  // Before, 12 of these 60 did. Some still do.
  it(
    "is rarely an answer out of a room that echoes more than it lets through",
    () => {
      const all = verdicts(
        returns(said, { count: 60, seed: 1, packets: [9, 14], room: true }),
      );
      expect(count(all, "silent")).toBe(0);
      expect(count(all, "kept")).toBeLessThanOrEqual(1);
    },
    TIMEOUT,
  );

  const word = (start: number, samples: number) =>
    returned({
      source: readback,
      start,
      samples,
      delays: [0, 31],
      gains: [0.8, -0.5],
    });

  // Alone, neither piece is long enough to tell.
  it.each([
    [168, 14],
    [264, 14],
    [376, 16],
  ])(
    "is no answer when a word is split by a pause: from packet %i",
    (first, length) => {
      const { verdict, voiced } = hear(word(first * 160, length * 160));
      expect(voiced).toBeGreaterThan(3);
      expect(["kept", "silent"]).not.toContain(verdict);
    },
  );

  it("is no answer when it is the first that we still remember", () => {
    const back = returned({
      source: said[0]!,
      start: 40,
      samples: 800,
      delays: [0, 31],
      gains: [0.8, -0.5],
    });
    const { verdict, voiced } = hear(back);
    expect(voiced).toBeGreaterThan(3);
    expect(["kept", "silent"]).not.toContain(verdict);
  });

  it("does not count against the answer that follows it, nor for it", () => {
    const answer = otherVoice("c03-confirm", 0.72, 2_400);
    const alone = [hear(answer).verdict, hear(word(20_520, 960)).verdict];
    const again = [hear(answer).verdict, hear(word(20_520, 960)).verdict];
    expect(alone[0]).toBe("kept");
    expect(["kept", "silent"]).not.toContain(alone[1]);
    expect(again).toEqual(alone);
  });
});

// Until 120 ms are sent, all that we said is shorter than the window that is
// compared. A caller who makes a sound then must not hide from the next turn
// what we go on to say.
describe("what we say after the caller interrupts our first word", () => {
  // The synthesizer says a syllable the same way each time. At another speed
  // the start is unlike the rest, and is only found where it was sent.
  const source = joined(
    otherVoice("c02-booking-request", 0.8, 16_000),
    readback,
  );
  const sent = pcm16ToMuLaw(source);
  const sound = muLawToPcm16(
    pcm16ToMuLaw(otherVoice("c03-confirm", 0.72, FRAME)),
  );
  const start = (length: number, interrupted: boolean) => {
    const reference = new RecentCarrierAudio().beginReadback();
    let now = 1_000;
    const send = (some: readonly Uint8Array[]) => {
      for (const packet of some) {
        reference.recordSent(packet, now);
        now += 20;
      }
    };
    send(packets(sent).slice(0, length));
    if (interrupted)
      expect(reference.checkAnswerPacket(sound, true, now)).toBe(false);
    return {
      goOn: () => send(packets(sent).slice(length)),
      followUp: () => {
        expect(reference.recordFollowUp("repeat", sent, now)).toBe(true);
        now += sent.length / 8;
      },
      hear: (pcm: Int16Array) => hearTurn(reference, now, pcm),
    };
  };
  const clean = (first: number) =>
    returned({
      source,
      start: first * FRAME,
      samples: 5 * FRAME,
      delays: [0],
      gains: [1],
    });

  // Before, those that were interrupted passed for an answer.
  it.each([
    [1, false, 3],
    [1, true, 3],
    [2, true, 3],
    [3, true, 3],
    [3, true, 4],
  ])(
    "is no answer: %i packets sent, interrupted %s, back from packet %i",
    (length, interrupted, first) => {
      const call = start(length, interrupted);
      call.goOn();
      const { verdict, voiced } = call.hear(clean(first));
      expect(voiced).toBeGreaterThan(3);
      expect(["kept", "silent"]).not.toContain(verdict);
    },
  );

  it.each([
    [1, false],
    [1, true],
    [2, true],
  ])(
    "is no answer when we start over: %i packets sent, interrupted %s",
    (length, interrupted) => {
      const call = start(length, interrupted);
      call.followUp();
      const { verdict, voiced } = call.hear(clean(0));
      expect(voiced).toBeGreaterThan(3);
      expect(["kept", "silent"]).not.toContain(verdict);
    },
  );

  it("does not count against a real answer", () => {
    const call = start(1, true);
    call.goOn();
    const answer = otherVoice("c03-confirm", 0.72, 2_400);
    expect(call.hear(answer).verdict).toBe("kept");
  });
});

describe("somebody else's answer", () => {
  const names = [
    "b01-confirm",
    "b02-confirm",
    "b03-confirm",
    "b04-confirm",
    "c03-confirm",
    "c04-correction",
    "h05-withdraw-handoff",
    "l01-pickup",
    "r05-barge-in",
    "c02-confirm",
  ];
  it.each([4, 6, 8, 12, 20, 60])(
    "is kept when it is %i packets long",
    (length) => {
      const dropped = names.flatMap((name, n) =>
        [0.66, 0.72, 1.12].flatMap((speed, s) => {
          const nth = 3 * n + s;
          const { verdict } = hear(otherVoice(name, speed, length * 160), {
            delay: [20, 60, 100, 300, 1_000][nth % 5]!,
            lead: (nth % 4) * 40,
          });
          return verdict === "kept" ? [] : [`${name} at ${speed}: ${verdict}`];
        }),
      );
      expect(dropped).toEqual([]);
    },
    TIMEOUT,
  );

  // Its packets are alike if they follow each other. That does not count.
  it.each([4, 6])("is kept when it is one long sound: %i packets", (length) => {
    const answer = otherVoice("c03-confirm", 0.8, length * 160);
    expect(hear(answer).verdict).toBe("kept");
  });

  // A quiet caller, 60 ms after a readback of which the last 500 ms are still
  // on the line, 13 dB below the answer.
  it.each([
    ["b01-confirm", 0.55],
    ["b03-confirm", 0.55],
    ["b04-confirm", 0.66],
    ["c02-confirm", 0.55],
    ["c03-confirm", 0.55],
    ["c04-correction", 0.55],
    ["h05-withdraw-handoff", 0.55],
    ["l01-pickup", 0.66],
    ["r05-barge-in", 0.55],
  ])("is kept over the end of our readback: %s at %f", (name, speed) => {
    const answer = otherVoice(name, speed, 12 * 160);
    const rest = readback.subarray(readback.length - 4_000);
    const echo = 10 ** (-13 / 20) / rms(rest);
    const line = answer.map((sample, i) =>
      Math.round(900 * (sample / rms(answer) + echo * rest[i]!)),
    );
    expect(hear(line).verdict).toBe("kept");
  });

  // As much as a call can remember: 30 seconds, of which three are questions.
  // What the comparison may cost is all but used up then, and an answer that
  // could not be compared would be dropped. One is longer than we compare.
  it.each([
    ["c03-confirm", 0.72, 6],
    ["l01-pickup", 0.66, 64],
    ["h05-withdraw-handoff", 0.66, 90],
  ])(
    "is kept after the longest readback: %s at %f, %i packets",
    (name, speed, length) => {
      const answer = otherVoice(name, speed, length * 160);
      expect(answer.length).toBeGreaterThanOrEqual((length - 1) * 160);
      expect(hearLongest(answer).verdict).toBe("kept");
    },
    TIMEOUT,
  );
});
