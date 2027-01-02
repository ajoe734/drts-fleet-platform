import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeAudioDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  createRecordingConsentConfirmationSlot,
  type RecordingConsentDecision,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  callerFrames,
  frameLevels,
  heard,
  judged,
  judgedAudio,
  pass,
  promptFrames,
  SILENT_FRAME,
  until,
  useVoiceTimers,
  type Wire,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { OpenAiWire, transcriptionWire, type Decision } from "./openai-call";
import { answerTranscription } from "./transcription-wire";

const NOTICE = "asterisk-recording-notice:guard";
const PROPOSAL_REF = `recording_consent:${NOTICE}`;

interface Judgment {
  /** The caller audio given to the model, as levels per packet. */
  levels(): number[];
  /** A transcript, or null if the provider never sends one. */
  hear(text: string | null): void;
  decide(decision: Decision): void;
  /** The model finishes without a decision. */
  finish(): void;
}

/** The production slot over each real provider session. Only the sockets are
 * replaced. */
const providers = {
  openai_realtime() {
    const wires: OpenAiWire[] = [];
    const session = new OpenAiRealtimeDuplexSession(
      () => {
        const wire = new OpenAiWire();
        wires.push(wire);
        return wire;
      },
      "wss://fixture.invalid",
      "fixture-key",
    );
    const requests = () =>
      wires[0]!.sent.filter(
        (frame) =>
          frame.type === "response.create" &&
          frame.response.metadata?.confirmation_request_id,
      );
    let judgedCount = 0;
    return {
      session: session as NativeAudioDuplexSession,
      wires: wires as Wire[],
      ready() {
        wires[0]!.open();
        wires[0]!.message({ type: "session.created", session: { id: "s" } });
      },
      requested: () => requests().length,
      async judgment(): Promise<Judgment> {
        await until(() => requests().length > judgedCount, "judgment");
        const { response } = requests()[judgedCount++]!;
        const wire = transcriptionWire(wires);
        const n = judgedCount;
        const respond = (call?: { id: string; [field: string]: string }) => {
          const { id: item_id, ...rest } = call ?? {};
          const created = { id: `r${n}`, metadata: response.metadata };
          wires[0]!.message({
            type: "response.created",
            response: { ...created, status: "in_progress" },
          });
          if (call)
            wires[0]!.message({
              type: "response.function_call_arguments.done",
              response_id: created.id,
              output_index: 0,
              item_id,
              ...rest,
            });
          wires[0]!.message({
            type: "response.done",
            response: {
              ...created,
              status: "completed",
              output: call ? [{ type: "function_call", ...call }] : [],
            },
          });
        };
        return {
          levels: () =>
            frameLevels(
              muLawToPcm16(
                Buffer.from(response.input[0].content[0].audio, "base64"),
              ),
            ),
          hear: (text) =>
            text === null ? wire.close() : answerTranscription(wire, text),
          decide: (decision) =>
            respond({
              id: `i${n}`,
              call_id: `c${n}`,
              name: "respond_to_confirmation",
              arguments: JSON.stringify({
                proposal_ref: PROPOSAL_REF,
                decision,
              }),
            }),
          finish: () => respond(),
        };
      },
    };
  },
  gemini_live() {
    const wires: OpenAiWire[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const wire = new OpenAiWire();
        wires.push(wire);
        return wire;
      },
      {
        url: "wss://fixture.invalid",
        headers: {},
        model: "models/test",
        voice: "Aoede",
      },
    );
    let judgedCount = 0;
    return {
      session: session as NativeAudioDuplexSession,
      wires: wires as Wire[],
      ready() {
        wires[0]!.open();
        wires[0]!.message({ setupComplete: { sessionId: "main" } });
      },
      requested: () => wires.length - 1,
      async judgment(): Promise<Judgment> {
        await until(() => wires.length - 1 > judgedCount, "judgment");
        const wire = wires[++judgedCount]!;
        wire.open();
        wire.message({ setupComplete: { sessionId: "isolated" } });
        await pass(0);
        return {
          levels: () => frameLevels(judgedAudio(wire)),
          hear: (text) => {
            if (text !== null) wire.message(heard(text, true));
          },
          decide: (decision) =>
            wire.message(judged(decision, PROPOSAL_REF, `c${judgedCount}`)),
          finish: () => wire.message({ serverContent: { turnComplete: true } }),
        };
      },
    };
  },
};

describe.each(Object.keys(providers) as (keyof typeof providers)[])(
  "spoken recording consent over %s",
  (name) => {
    let provider: ReturnType<(typeof providers)[typeof name]>;
    let hangUp: AbortController;
    let slot: ReturnType<typeof createRecordingConsentConfirmationSlot>;
    let outcome: RecordingConsentDecision | "none" | undefined;
    beforeEach(() => {
      useVoiceTimers();
      provider = providers[name]();
      hangUp = new AbortController();
      outcome = undefined;
      slot = createRecordingConsentConfirmationSlot(
        () => provider.session,
        {
          sessionId: "recording-consent",
          carrierLegId: "carrier-leg",
          noticeSourceEventId: NOTICE,
          noticeAudio: Buffer.concat(promptFrames(10)),
          noticeFrameSize: 160,
          noticeSequence: 5,
        },
        hangUp.signal,
      );
      void slot.result.then((value) => (outcome = value ?? "none"));
      provider.ready();
    });
    afterEach(() => {
      hangUp.abort();
      vi.useRealTimers();
    });

    const feed = (levels: readonly number[]) => {
      for (const frame of callerFrames(levels)) slot.feedAudio(frame);
    };
    const silence = (count = 16) => {
      for (let i = 0; i < count; i++) slot.feedAudio(SILENT_FRAME());
    };
    const say = (levels: readonly number[] = Array(14).fill(2_000)) => {
      feed(levels);
      silence();
    };
    const answer = async (decision: Decision, text: string | null) => {
      say();
      const judgment = await provider.judgment();
      judgment.hear(text);
      judgment.decide(decision);
      await pass(6_500);
      return judgment;
    };
    const expectRefused = async () => {
      // Whatever follows, a consent can no longer be spoken here.
      expect(outcome).toBeUndefined();
      await answer("confirm", "好");
      expect(outcome).toBeUndefined();
      hangUp.abort();
      await pass(0);
      expect(outcome).toBe("none");
    };

    it.each(["好", "好，可以", "沒問題", "可以"])(
      "records %s as consent",
      async (text) => {
        silence();
        await answer("confirm", text);
        expect(outcome).toMatchObject({
          granted: true,
          utterance: { startedAfterPlaybackSeq: 5, echoFiltered: true },
        });
        expect(JSON.stringify(outcome)).not.toContain(text);
        expect(provider.wires.every(({ closed }) => closed)).toBe(true);
      },
    );

    it.each([
      // refusals
      "不要",
      "不同意",
      "我不同意錄音",
      "不可以",
      "不要錄音",
      "先不要",
      "拒絕",
      // consent to a cancellation only, never to the recording
      "確認取消",
      "好，幫我取消",
      // conditions and corrections
      "好，但是不要錄音",
      "可以，不過不要錄",
      "不對",
      // questions
      "可以不要嗎",
      "為什麼要錄音",
      "好嗎",
      // unclear
      "嗯",
      "喂",
      "什麼",
      "好，不要",
      "",
      null,
    ])(
      "never records consent if the model confirms, but %s was heard",
      async (text) => {
        silence();
        await answer("confirm", text);
        await expectRefused();
      },
    );

    it("records a spoken refusal, transcribed or not", async () => {
      silence();
      await answer("reject", null);
      expect(outcome).toMatchObject({ granted: false });
    });

    it.each(["reject", "correct", "unclear"] as const)(
      "never raises %s to consent because consent was transcribed",
      async (decision) => {
        silence();
        await answer(decision, "好");
        if (decision === "reject")
          expect(outcome).toMatchObject({ granted: false });
        else expect(outcome).toBeUndefined();
      },
    );

    it("still records the refusal that follows a misjudged one", async () => {
      silence();
      await answer("confirm", "不要");
      await answer("reject", "不要");
      expect(outcome).toMatchObject({ granted: false });
    });

    it("keeps listening after an unclear answer", async () => {
      silence();
      await answer("unclear", "什麼");
      expect(outcome).toBeUndefined();
      await answer("confirm", "好");
      expect(outcome).toMatchObject({ granted: true });
    });

    it("does not record consent after an answer that nothing judged", async () => {
      silence();
      say();
      (await provider.judgment()).finish();
      await pass(300);
      await expectRefused();
    });

    it("judges a quiet 不 together with the 同意 that follows it", async () => {
      silence();
      say([120, 180, 220, 200, 150, ...Array(14).fill(2_000)]);
      const levels = (await provider.judgment()).levels();
      expect(levels.slice(16, 22).every((level) => level > 100)).toBe(true);
      expect(levels.slice(0, 16).every((level) => level < 10)).toBe(true);
    });

    it("judges what was said quietly long before the answer as well", async () => {
      silence();
      feed(Array(8).fill(200));
      silence(150);
      say();
      const levels = (await provider.judgment()).levels();
      expect(levels.filter((level) => level > 100 && level < 400)).toHaveLength(
        8,
      );
      expect(levels.length).toBeGreaterThan(180);
    });

    it("does not record consent if the slot opened in the middle of a sentence", async () => {
      silence(5);
      await answer("confirm", "同意");
      hangUp.abort();
      await pass(0);
      expect(outcome).toBe("none");
    });

    it.each([
      ["at full level", Array(14).fill(2_000)],
      ["quietly", Array(6).fill(150)],
    ])(
      "does not record 好 if the caller goes on %s while it is judged",
      async (_how, levels) => {
        silence();
        say();
        const judgment = await provider.judgment();
        judgment.decide("confirm");
        await pass(100);
        expect(outcome).toBeUndefined();
        say(levels);
        judgment.hear("好");
        await pass(6_500);
        expect(outcome).toBeUndefined();
      },
    );

    it("is not disturbed by steady line noise while it is judged", async () => {
      feed(Array(30).fill(150));
      feed(Array(14).fill(2_000));
      feed(Array(16).fill(150));
      const judgment = await provider.judgment();
      judgment.decide("confirm");
      feed(Array(60).fill(150));
      judgment.hear("好");
      await pass(6_500);
      expect(outcome).toMatchObject({ granted: true });
    });

    it("does not record consent after an answer too long to judge", async () => {
      silence();
      say(Array(420).fill(2_000));
      expect(provider.requested()).toBe(0);
      await expectRefused();
      // Checking 8 s of speech for echo is slow on a busy machine.
    }, 30_000);

    it("gives up the transcript and every connection on hangup", async () => {
      silence();
      say();
      const judgment = await provider.judgment();
      judgment.decide("confirm");
      hangUp.abort();
      await pass(0);
      const connections = provider.wires.length;
      expect(provider.wires.every(({ closed }) => closed)).toBe(true);
      await pass(20_000);
      expect(outcome).toBe("none");
      expect(provider.wires).toHaveLength(connections);
    });
  },
);
