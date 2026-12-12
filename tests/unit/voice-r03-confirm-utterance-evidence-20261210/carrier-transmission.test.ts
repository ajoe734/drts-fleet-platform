import { describe, expect, it, vi } from "vitest";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { createNativeDuplexConfirmationReadbackAudioPlayer } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { transmitReadback } from "./bridge-fixture";

describe("confirmation echo reference transmission boundaries", () => {
  it.each(["immediate", "drain", "discard", "abort"] as const)(
    "observes only sent native duplex frames once on %s",
    async (scenario) => {
      const frames: Uint8Array[] = [];
      transmitReadback((f) => frames.push(f));
      const ctrl = new AbortController();
      const observed = vi.fn();
      const session: NativeAudioDuplexSession = {
        candidateId: "readback",
        supportsInputTranscript: false,
        connect: async () => {},
        reconnect: async () => {},
        isConnected: () => true,
        isTerminated: () => false,
        appendApplicationEvent: vi.fn(),
        sendAudioFrame: vi.fn(),
        clearInput: vi.fn(),
        commitInput: vi.fn(),
        cancelResponse: vi.fn(),
        terminate: vi.fn(),
        truncate: vi.fn(),
        onEvent: (fn) => {
          listener = fn;
          return () => {};
        },
        requestResponse: () => {
          frames.forEach((audio, sequence) =>
            listener({
              kind: "audio_output",
              audio,
              sequence,
              responseId: "r",
              itemId: "i",
              outputIndex: 0,
              contentIndex: 0,
            }),
          );
          listener({
            kind: "response_terminal",
            status: "completed",
            responseId: "r",
          });
        },
      };
      let listener: (event: NativeVoiceDuplexEvent) => void;
      let sent = 0;
      const player = createNativeDuplexConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, chunk, onTransmitted, onDiscarded) => {
            expect(observed).toHaveBeenCalledTimes(sent);
            expect(chunk).toEqual(frames[sent]);
            if (scenario === "immediate") {
              sent++;
              onTransmitted?.();
              return;
            }
            queueMicrotask(() => {
              if (scenario === "discard") onDiscarded?.();
              else if (scenario === "abort") ctrl.abort();
              else sent++;
              onTransmitted?.();
            });
            return "queued";
          },
        },
        () => session,
      );
      const success = await player(
        {
          sessionId: "s",
          confirmationId: "c",
          text: "請確認",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            correlation_ref: "p",
            data: { confirmation_id: "c" },
          },
        },
        ctrl.signal,
        observed,
      );
      const ok = scenario === "immediate" || scenario === "drain";
      expect(success).toBe(ok);
      expect(observed.mock.calls.map(([audio]) => audio)).toEqual(
        ok ? frames : [],
      );
    },
  );
});
