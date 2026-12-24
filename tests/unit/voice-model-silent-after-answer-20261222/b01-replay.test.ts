import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

// GitHub run 51017955639, calls[0]. Counts below come from its receipt.
const REQUEST_FRAMES = 189;
const REPLY_PACKETS = 172;
const ROUTE_FRAMES = 237;
const FRAME_MS = 20;
const TURN_TIMEOUT_FRAMES = 60_000 / FRAME_MS;
// The route phrase has one comma. Its exact position is not in the receipt.
const PAUSE = { from: 120, to: 135 };

type Listener = (event: { data?: unknown }) => void;

/** Provider socket double. Everything above the JSON wire is production code. */
class ProviderWire implements NativeVoiceTransportLike {
  readonly sent: Record<string, any>[] = [];
  private readonly listeners = new Map<string, Listener>();
  addEventListener(
    type: string,
    listener: (event: NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener as Listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data.toString()));
  }
  close() {
    this.listeners.get("close")?.({});
  }
  open() {
    this.listeners.get("open")?.({});
    this.message({ setupComplete: {} });
  }
  message(event: object) {
    this.listeners.get("message")?.({ data: JSON.stringify(event) });
  }
}

function setup() {
  const wire = new ProviderWire();
  let forwarded = 0;
  const route = new NativeVoiceCallRoute({
    sessionId: "b01-replay",
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx: {
      sendAudio: (
        _session: string,
        chunk: Uint8Array,
        transmitted?: () => void,
      ) => {
        forwarded += chunk.length / 160;
        transmitted?.();
        return "sent";
      },
      flush: () => undefined,
    } as never,
    outputSampleRateHz: 8_000,
    createDuplexSession: () =>
      new GeminiLiveDuplexSession(() => wire, {
        url: "wss://fixture.invalid",
        headers: {},
        model: "models/test",
        voice: "Aoede",
      }),
  });
  wire.open();
  return { route, wire, forwarded: () => forwarded };
}

type Call = ReturnType<typeof setup>;
let call: Call;

const nudges = () =>
  call.wire.sent.filter(({ clientContent }) =>
    clientContent?.turns[0].parts[0].text.startsWith("[EMPTY_TURN]"),
  ).length;

const usage = (input: number, output: number) => ({
  promptTokenCount: input,
  candidatesTokenCount: output,
  totalTokenCount: input + output,
});

async function frame(speech: boolean) {
  call.route.handleInboundAudio(
    speech ? makeSpeechMuLawFrame() : new Uint8Array(160).fill(0xff),
  );
  await vi.advanceTimersByTimeAsync(FRAME_MS);
}

async function silence(frames: number) {
  for (let i = 0; i < frames; i++) await frame(false);
}

/** Turn 1: request clip, then 172 packets of speech and 856/86 tokens. */
async function requestAndReply() {
  for (let i = 0; i < REQUEST_FRAMES; i++) await frame(true);
  await silence(25);
  const pcm = Buffer.alloc(REPLY_PACKETS * 480 * 2);
  for (let i = 0; i < pcm.length; i += 2)
    pcm.writeInt16LE(Math.round(6_000 * Math.sin(i)), i);
  const packet = 480 * 2;
  for (let at = 0; at < pcm.length; at += packet)
    call.wire.message({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: pcm.subarray(at, at + packet).toString("base64"),
              },
            },
          ],
        },
      },
    });
  call.wire.message({
    serverContent: { turnComplete: true },
    usageMetadata: usage(856, 86),
  });
  await silence(REPLY_PACKETS);
  expect(call.forwarded()).toBe(REPLY_PACKETS);
}

const endings = {
  plain: () =>
    call.wire.message({
      serverContent: { turnComplete: true },
      usageMetadata: usage(1013, 0),
    }),
  interrupted: () =>
    call.wire.message({
      serverContent: { interrupted: true, turnComplete: true },
      usageMetadata: usage(1013, 0),
    }),
  "interrupted, then complete": () => {
    call.wire.message({ serverContent: { interrupted: true } });
    call.wire.message({
      serverContent: { turnComplete: true },
      usageMetadata: usage(1013, 0),
    });
  },
};
type Ending = keyof typeof endings;

/** Turn 2: route clip, with the provider's empty turn ending at one frame. */
async function answerRoute(endsAt: number | undefined, ending: Ending) {
  const last = Math.max(ROUTE_FRAMES, (endsAt ?? 0) + 1);
  for (let i = 0; i < last; i++) {
    if (i === endsAt) endings[ending]();
    await frame(i < ROUTE_FRAMES && (i < PAUSE.from || i >= PAUSE.to));
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  call = setup();
  await requestAndReply();
});

afterEach(() => {
  call.route.close();
  vi.useRealTimers();
});

describe("B01 replay: 189 frames, 172 packets, 237 frames, then silence", () => {
  const positions = {
    "in the first clause": 60,
    "at the comma": PAUSE.from + 5,
    "in the second clause": 180,
    "after the answer": ROUTE_FRAMES + 25,
  };
  it.each(
    Object.entries(positions).flatMap(([where, at]) =>
      (Object.keys(endings) as Ending[]).map(
        (how) => [how, where, at] as const,
      ),
    ),
  )("prompts once if the empty turn is %s, %s", async (how, _where, at) => {
    await answerRoute(at, how);
    expect(nudges()).toBe(0);
    await silence(TURN_TIMEOUT_FRAMES);
    expect(nudges()).toBe(1);
    expect(call.route.isConnected()).toBe(true);
  });

  // Separates this receipt from a provider that never closes its turn: the
  // harness would then have reported model_no_response, not model_no_audio.
  it("sends no prompt while the provider's turn is still open", async () => {
    await answerRoute(undefined, "plain");
    await silence(TURN_TIMEOUT_FRAMES);
    expect(nudges()).toBe(0);
  });

  it.each(Object.keys(endings) as Ending[])(
    "stops after two prompts when every answer gets an empty turn (%s)",
    async (how) => {
      for (const expected of [1, 2]) {
        await answerRoute(PAUSE.from + 5, how);
        await silence(250);
        expect(nudges()).toBe(expected);
        expect(call.route.isConnected()).toBe(true);
      }
      await answerRoute(PAUSE.from + 5, how);
      await silence(250);
      expect(call.route.isConnected()).toBe(false);
      await silence(TURN_TIMEOUT_FRAMES);
      expect(nudges()).toBe(2);
    },
  );
});
