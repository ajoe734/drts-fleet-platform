import { describe, expect, it } from "vitest";
import {
  makeSpeechMuLawFrame,
  readbackPcm,
} from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { answerTranscription } from "../voice-consent-guard-coverage-20261223/transcription-wire";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import type { NativeVoiceTransportLike } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  createRecordingConsentConfirmationSlot,
  type RecordingConsentNoticeWindow,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";

// R03 review (PR #4069 reopen): exercises `createRecordingConsentConfirmationSlot`
// against the REAL provider protocol implementations (not a hand-written
// fake duplex session) over a wire double, mirroring
// `confirmation-providers.test.ts`'s own `Wire`. Only the WebSocket-level
// transport is doubled; `OpenAiRealtimeDuplexSession`/`GeminiLiveDuplexSession`
// run unmodified, so a protocol-ordering defect (F2/F3) is observable the
// same way it would be against the real provider.
class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<
    string,
    Parameters<NativeVoiceTransportLike["addEventListener"]>[1]
  >();
  closed = false;
  private sequence = 0;
  addEventListener(
    type: string,
    listener: Parameters<NativeVoiceTransportLike["addEventListener"]>[1],
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data.toString()));
  }
  open() {
    this.listeners.get("open")?.({});
  }
  message(event: object) {
    this.listeners.get("message")?.({
      data: JSON.stringify({ event_id: `e${++this.sequence}`, ...event }),
    });
  }
  close() {
    this.closed = true;
    this.listeners.get("close")?.({});
  }
}

const sessionId = "r03-wire-double";
const noticeSourceEventId = "asterisk-recording-notice:wire-double";
const proposalRef = `recording_consent:${noticeSourceEventId}`;

const noticeAudio = pcm16ToMuLaw(readbackPcm(160));

function window(
  overrides: Partial<RecordingConsentNoticeWindow> = {},
): RecordingConsentNoticeWindow {
  return {
    sessionId,
    carrierLegId: "carrier-leg",
    noticeSourceEventId,
    noticeAudio,
    noticeFrameSize: 160,
    noticeSequence: 7,
    ...overrides,
  };
}

const silenceFrame = () => new Uint8Array(160).fill(0xff);

describe("R03 recording-consent slot over real provider wire doubles", () => {
  it("buffers caller speech that arrives before OpenAI's session.created and still records the notice's own sequence", async () => {
    // F2: `connect()` resolves at the transport socket's "open" -- strictly
    // BEFORE `isConnected()` turns true at "session.created". Caller speech
    // fed in that gap must never be silently dropped.
    const socket = new Wire();
    const transcription = new Wire();
    const unused = [socket, transcription];
    const session = new OpenAiRealtimeDuplexSession(
      () => unused.shift()!,
      "wss://fixture.invalid",
      "fixture",
    );
    const signal = new AbortController().signal;
    const slot = createRecordingConsentConfirmationSlot(
      () => session,
      window({ noticeSequence: 7 }),
      signal,
    );
    try {
      socket.open();
      expect(session.isConnected()).toBe(false);

      // A pause first. Without one the answer may have begun unheard.
      for (let i = 0; i < 15; i++) slot.feedAudio(silenceFrame());
      for (let i = 0; i < 4; i++) slot.feedAudio(makeSpeechMuLawFrame());
      for (let i = 0; i < 15; i++) slot.feedAudio(silenceFrame());
      expect(socket.sent.some((m) => m.type === "response.create")).toBe(
        false,
      );

      socket.message({ type: "session.created", session: { id: "s" } });
      expect(session.isConnected()).toBe(true);

      const request = socket.sent.find(
        (m) => m.type === "response.create",
      ) as {
        type: string;
        response: { metadata: { confirmation_request_id: string } };
      };
      expect(request).toBeDefined();
      answerTranscription(transcription, "好");
      const requestId = request.response.metadata.confirmation_request_id;

      socket.message({
        type: "response.created",
        response: {
          id: "r",
          status: "in_progress",
          metadata: { confirmation_request_id: requestId },
        },
      });
      const callArgs = JSON.stringify({
        proposal_ref: proposalRef,
        decision: "confirm",
      });
      socket.message({
        type: "response.function_call_arguments.done",
        response_id: "r",
        item_id: "item",
        call_id: "call",
        name: "respond_to_confirmation",
        arguments: callArgs,
      });
      socket.message({
        type: "response.done",
        response: {
          id: "r",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "item",
              call_id: "call",
              name: "respond_to_confirmation",
              arguments: callArgs,
            },
          ],
        },
      });

      const outcome = await slot.result;
      expect(outcome).toMatchObject({
        granted: true,
        utterance: {
          voiceSessionId: sessionId,
          callerLegId: "carrier-leg",
          inputItemId: "item",
          providerResponseId: "r",
          providerCallId: "call",
          startedAfterPlaybackSeq: 7,
          echoFiltered: true,
        },
      });
      expect(
        socket.sent.some((m) => m.type === "conversation.item.create"),
      ).toBe(true);
    } finally {
      session.terminate();
    }
  });

  it("delivers the tool result on Gemini's isolated evaluation socket before tearing it down, never after", async () => {
    // F3: `cancel.abort()` before `submitToolResult` previously closed the
    // isolated evaluation connection first, so the result fell through to
    // the primary session's (incompatible) call-id format and threw --
    // silently swallowed -- leaving nothing sent on the isolated socket at
    // all. The fix must deliver the `toolResponse` on that same socket
    // before it closes.
    const sockets: Wire[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const socket = new Wire();
        sockets.push(socket);
        return socket;
      },
      {
        url: "wss://fixture.invalid",
        headers: {},
        model: "models/test",
        voice: "Aoede",
      },
    );
    const signal = new AbortController().signal;
    const ready = session.connect();
    const primary = sockets[0]!;
    primary.open();
    primary.message({ setupComplete: { sessionId: "main" } });
    await ready;
    expect(session.isConnected()).toBe(true);

    const slot = createRecordingConsentConfirmationSlot(
      () => session,
      window({ noticeSequence: 9 }),
      signal,
    );
    try {
      for (let i = 0; i < 15; i++) slot.feedAudio(silenceFrame());
      for (let i = 0; i < 4; i++) slot.feedAudio(makeSpeechMuLawFrame());
      for (let i = 0; i < 15; i++) slot.feedAudio(silenceFrame());

      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated" } });
      await Promise.resolve();
      expect(isolated.sent.at(-1)).toEqual({
        realtimeInput: { activityEnd: {} },
      });

      isolated.message({
        serverContent: { inputTranscription: { text: "好", finished: true } },
      });
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "call",
              name: "respond_to_confirmation",
              args: { proposal_ref: proposalRef, decision: "confirm" },
            },
          ],
        },
      });

      const outcome = await slot.result;
      expect(
        isolated.sent.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            "toolResponse" in m,
        ),
      ).toBe(true);
      expect(isolated.closed).toBe(true);

      expect(outcome).toMatchObject({
        granted: true,
        utterance: { startedAfterPlaybackSeq: 9, echoFiltered: true },
      });
    } finally {
      session.terminate();
    }
  });
});
