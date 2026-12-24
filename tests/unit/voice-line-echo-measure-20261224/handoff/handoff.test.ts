// How many answers end with a human, for a line that returns part of what it
// plays, and what an echo canceller before the worker would change. The real
// route decides; the line, the provider and the API are synthetic.
//
// The 168 cases and the grid are those of #4413, so the row copy-0 must
// repeat its numbers. Not part of CI: run.sh starts it.
import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../../apps/voice-media-worker/src/media/audio-codec";
import {
  callerFrames,
  type Call,
  fakeApi,
  heard,
  judged,
  mixed,
  pass,
  scaled,
  settle,
  SILENT_FRAME,
  startCall,
  turnComplete,
  useVoiceTimers,
} from "../../voice-confirm-reject-misheard-20261223/harness";
import { random, rebuilt } from "../line";

const {
  HANDOFF_OUT,
  HANDOFF_PART = "0/1",
  HANDOFF_PIPES,
  HANDOFF_LINE = "copy",
} = process.env;
const [part, parts] = HANDOFF_PART.split("/").map(Number) as [number, number];

const SEEDS = ["r05-barge-in", "b01-instant-booking", "g04-mall"];
const GAINS = [0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.1];
const DELAYS = [5, 10, 20, 40]; // packets of 20 ms
/** The agent has been speaking for a while when it reads the summary back, so
 * a canceller has had this much speech to learn the line from. */
const WARM_UP = 500;

const load = (name: string) => {
  const bytes = readFileSync(
    `tests/fixtures/voice-audio-e2e/seeds/${name}.ulaw`,
  );
  return Array.from(
    { length: Math.floor(bytes.length / 160) },
    (_, i) => new Uint8Array(bytes.subarray(i * 160, (i + 1) * 160)),
  );
};
const rms = (frame: Uint8Array, centred = false) => {
  const pcm = muLawToPcm16(frame);
  const mean = centred ? pcm.reduce((a, b) => a + b, 0) / 160 : 0;
  return Math.sqrt(pcm.reduce((a, b) => a + (b - mean) ** 2, 0) / 160);
};
/** At most `max` packets, ending on speech so that its echo is still loud. */
const cut = (name: string, max: number) => {
  const all = load(name);
  let end = Math.min(all.length, max);
  while (end > 40 && rms(all[end - 1]!) < 1_500) end--;
  return all.slice(0, end);
};

/** Null when the line reaches the worker as it is. */
const pipes = HANDOFF_PIPES
  ? {
      requests: openSync(`${HANDOFF_PIPES}/requests`, "w"),
      responses: openSync(`${HANDOFF_PIPES}/responses`, "r"),
    }
  : null;
let fresh = true;
function cancelled(played: Uint8Array, received: Uint8Array): Uint8Array {
  if (!pipes) return received;
  const samples = (frame: Uint8Array) =>
    Buffer.from(muLawToPcm16(frame).buffer);
  writeSync(
    pipes.requests,
    Buffer.concat([
      Buffer.of(Number(fresh)),
      samples(played),
      samples(received),
    ]),
  );
  fresh = false;
  const clean = Buffer.alloc(320);
  for (let at = 0; at < 320; ) {
    const count = readSync(pipes.responses, clean, at, 320 - at, null);
    if (!count) throw new Error("the canceller stopped");
    at += count;
  }
  return pcm16ToMuLaw(new Int16Array(clean.buffer, clean.byteOffset, 160));
}

/** A packet of the echo: a fainter copy, or only its loudness as noise. */
function echoOf(frame: Uint8Array, gain: number, next: () => number) {
  if (HANDOFF_LINE === "copy") return scaled(frame, gain);
  const noise = rebuilt(Float64Array.from(muLawToPcm16(frame)), next);
  return pcm16ToMuLaw(Int16Array.from(noise, (v) => Math.round(v * gain)));
}

const cases = SEEDS.flatMap((seed, n) =>
  GAINS.flatMap((gain) =>
    DELAYS.flatMap((delay) =>
      (["300ms", "1s"] as const).map((after) => ({
        seed,
        n,
        gain,
        delay,
        after,
      })),
    ),
  ),
).filter((_, i) => i % parts === part);

// A case can last minutes of audio, which a canceller takes a while to process.
describe.skipIf(!HANDOFF_OUT)(
  "answers that end with a human",
  { timeout: 60_000 },
  () => {
    let call: Call;
    beforeEach(() => {
      fresh = true;
      useVoiceTimers();
    });
    afterEach(() => {
      call.close();
      vi.useRealTimers();
    });
    afterAll(() => {
      if (!pipes) return;
      closeSync(pipes.requests);
      closeSync(pipes.responses);
    });

    it.each(cases)(
      "$seed $gain $delay $after",
      async ({ seed, n, gain, delay, after }) => {
        const prompt = cut(seed, 150);
        const question = cut(SEEDS[(n + 1) % 3]!, 100);
        const next = random(1 + n);
        /** What the worker receives at packet `now` of `source`. */
        const line = (
          source: readonly Uint8Array[],
          now: number,
          caller?: Uint8Array,
        ) => {
          const from = source[now - delay];
          const echo = gain && from ? echoOf(from, gain, next) : SILENT_FRAME();
          return cancelled(
            source[now] ?? SILENT_FRAME(),
            caller ? mixed(caller, echo) : echo,
          );
        };
        if (pipes) {
          const speech = SEEDS.flatMap(load);
          const earlier = Array.from(
            { length: WARM_UP },
            (_, i) => speech[(i + 200 * n) % speech.length]!,
          );
          for (let i = 0; i < WARM_UP + delay; i++) line(earlier, i);
        }

        const { api, calls } = fakeApi();
        call = startCall(api, {
          prompt,
          line: (i) => line(prompt, i),
          beforeArm: () => pass(prompt.length * 20),
        });
        const played = await call.present().then(
          () => true,
          (error: Error) => {
            // Echo above the speech level counts as the caller interrupting.
            if (error.message !== "Timed out: readback") throw error;
            return false;
          },
        );
        let source: readonly Uint8Array[] = prompt;
        let now = prompt.length;
        const step = async (caller?: Uint8Array) => {
          call.inbound([line(source, now++, caller)]);
          await vi.advanceTimersByTimeAsync(20);
        };
        const accepted = () =>
          calls.filter(({ context }) => context.confirmationUtterance).length;
        const prompts: string[] = [];
        let round = 0;
        while (played && ++round <= 6) {
          const wait = after === "1s" ? delay + 50 : 15;
          for (let i = 0; i < wait; i++) await step();
          // The echo alone may already have caused a prompt.
          const before = call.spoken().length;
          for (const frame of callerFrames(Array(14).fill(2_000)))
            await step(frame);
          for (let i = 0; i < 25; i++) await step();
          await settle();
          // 20 s exceeds every limit in the route.
          for (let i = 0; i < 1_000; i++) {
            if (accepted() || call.spoken().length > before) break;
            const wire = call.wires.find(
              (w, k) => k > 0 && !w.closed && !w.sent.length,
            );
            if (wire) {
              wire.open();
              wire.message({ setupComplete: { sessionId: "isolated" } });
              await settle();
              wire.message(judged("confirm"));
              wire.message(heard("好", true));
              wire.message(turnComplete);
              await settle();
            }
            await step();
            await settle(1);
          }
          if (accepted()) break;
          const said =
            call.spoken().length > before
              ? String(call.spoken().at(-1))
              : "nothing within 20 s";
          prompts.push(said);
          if (
            said !== "CONFIRMATION_ANSWER_DISCARDED" &&
            said !== "CONFIRMATION_ANSWER_RETRY_LIMIT"
          )
            break;
          // The model repeats the question at 24 kHz; its echo returns too.
          const pcm = Int16Array.from(
            question
              .flatMap((frame) => [...muLawToPcm16(frame)])
              .flatMap((sample) => [sample, sample, sample]),
          );
          const from = call.played.length;
          call.main.message({
            serverContent: {
              modelTurn: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/pcm;rate=24000",
                      data: Buffer.from(pcm.buffer).toString("base64"),
                    },
                  },
                ],
              },
            },
          });
          call.main.message(turnComplete);
          await settle();
          const sent = Buffer.concat(call.played.slice(from));
          source = Array.from(
            { length: Math.floor(sent.length / 160) },
            (_, i) => new Uint8Array(sent.subarray(i * 160, (i + 1) * 160)),
          );
          now = 0;
          for (let i = 0; i < question.length; i++) await step();
        }
        expect(accepted()).toBeLessThanOrEqual(1);
        let outcome = prompts.at(-1);
        if (!played) outcome = "summary never completed";
        else if (accepted()) outcome = round === 1 ? "first" : "repeated";
        expect(outcome).toBeTruthy();
        appendFileSync(
          HANDOFF_OUT!,
          `${JSON.stringify({
            seed,
            gain,
            delayMs: delay * 20,
            after,
            // `tailPackets` of the meter: audible echo once the summary is over.
            tail: prompt
              .slice(-delay)
              .filter((frame) => rms(frame, true) * gain >= 64).length,
            outcome,
          })}\n`,
        );
      },
    );
  },
);
