import { EventEmitter } from "node:events";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  attachNativeVoiceCallBridge,
  type NativeVoiceCallBridgeSource,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  callerFrames,
  pass,
  PROPOSAL,
  promptFrames,
  settle,
  SILENT_FRAME,
  until,
  Wire,
  type Api,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { answerTranscription } from "./transcription-wire";

export type Decision = "confirm" | "reject" | "correct" | "unclear";

/** Server events carry an id, as on the real connection. */
export class OpenAiWire extends Wire {
  private events = 0;
  override message(event: object) {
    super.message({ event_id: `server_${++this.events}`, ...event });
  }
}

/** The connection that transcribes the latest answer. If the session opened
 * none, what the test makes it hear reaches nobody. */
export const transcriptionWire = (wires: readonly OpenAiWire[]) =>
  wires.slice(1).at(-1) ?? new OpenAiWire();

/** Formal bridge, route, OpenAI session, executor and readback player. Only
 * the PBX leg, the provider sockets and the HTTP boundary are replaced. */
export function startOpenAiCall(
  api: Api,
  options: { sharedSocket?: boolean } = {},
) {
  const sessionId = "openai-consent-session";
  const wires: OpenAiWire[] = [];
  const session = new OpenAiRealtimeDuplexSession(
    () => {
      if (options.sharedSocket && wires[0]) return wires[0];
      const wire = new OpenAiWire();
      wires.push(wire);
      return wire;
    },
    "wss://fixture.invalid",
    "fixture-key",
  );
  class Source extends EventEmitter {
    sendAudio(_id: string, _chunk: Uint8Array, sent?: () => void) {
      sent?.();
    }
    flush() {}
  }
  const source = new Source();
  const inbound = (frames: readonly Uint8Array[]) => {
    for (const chunk of frames)
      source.emit("audio.inbound", { sessionId, chunk });
  };
  const bridge = attachNativeVoiceCallBridge(
    source as unknown as NativeVoiceCallBridgeSource,
    {
      decision: { enabled: true, reason: "" },
      createDuplexSession: () => session,
      executeToolCall: createNativeToolCallExecutor(api),
      playConfirmationReadback: createNativeConfirmationReadbackPlayer({
        voiceApiClient: api,
        playAudio: async (_input, signal, onTransmitted) => {
          if (signal.aborted) return false;
          const prompt = promptFrames();
          for (const frame of prompt) onTransmitted?.(frame);
          inbound(prompt.map(SILENT_FRAME));
          return true;
        },
      }),
    },
  );
  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });
  const main = wires[0]!;
  main.open();
  main.message({ type: "session.created", session: { id: "main" } });

  let responses = 0;
  let utterances = 0;
  /** One complete server response with at most one function call. */
  const respond = (
    metadata: object | undefined,
    tool?: { name: string; args: object },
    status = "completed",
  ) => {
    const id = `resp_${++responses}`;
    const call_id = `call_${responses}`;
    const item_id = `item_${responses}`;
    main.message({
      type: "response.created",
      response: { id, status: "in_progress", ...(metadata && { metadata }) },
    });
    const args = JSON.stringify(tool?.args);
    if (tool)
      main.message({
        type: "response.function_call_arguments.done",
        response_id: id,
        item_id,
        call_id,
        output_index: 0,
        name: tool.name,
        arguments: args,
      });
    main.message({
      type: "response.done",
      response: {
        id,
        status,
        ...(metadata && { metadata }),
        output: tool
          ? [
              {
                type: "function_call",
                id: item_id,
                call_id,
                name: tool.name,
                arguments: args,
              },
            ]
          : [],
      },
    });
    return call_id;
  };
  const texts = () =>
    main.sent
      .map((frame) => frame.item?.content?.[0]?.text)
      .filter((text): text is string => typeof text === "string");
  const requested = (key: "confirmation_request_id" | "prompt_ref") =>
    main.sent.filter(
      (frame) =>
        frame.type === "response.create" && frame.response?.metadata?.[key],
    );
  let judged = 0;

  const call = {
    session,
    wires,
    main,
    inbound,
    respond,
    texts,
    requested,
    /** Prompts the dialogue was told to act on, in order. */
    told: () =>
      texts().flatMap((text) => {
        const tag = /^\[(CONFIRMATION_[A-Z_]+)/.exec(text)?.[1];
        return tag ? [tag] : [];
      }),
    /** What a function call of the provider was answered with. */
    output: (callId: string): VoiceToolExecutionResult | undefined => {
      const sent = main.sent.filter(
        (frame) =>
          frame.item?.type === "function_call_output" &&
          frame.item.call_id === callId,
      );
      if (sent.length > 1) throw new Error("answered twice");
      return sent[0] && JSON.parse(sent[0].item.output);
    },
    silence(count = 16) {
      inbound(Array.from({ length: count }, SILENT_FRAME));
    },
    async present() {
      respond(undefined, {
        name: "present_confirmation",
        args: { proposal_ref: PROPOSAL },
      });
      await until(
        () =>
          texts().some((text) =>
            text.includes("confirmation_readback_completed"),
          ),
        "readback",
      );
      await settle();
    },
    /** The caller speaks and pauses. The server reports its own VAD too. */
    say(levels: readonly number[] = Array(14).fill(2_000)) {
      const item_id = `spoken_${++utterances}`;
      inbound(callerFrames(levels.slice(0, 3)));
      main.message({
        type: "input_audio_buffer.speech_started",
        item_id,
        audio_start_ms: 0,
      });
      inbound(callerFrames(levels.slice(3)));
      call.silence(15);
      main.message({
        type: "input_audio_buffer.speech_stopped",
        item_id,
        audio_end_ms: 0,
      });
      main.message({ type: "input_audio_buffer.committed", item_id });
      call.silence(1);
    },
    /** The request to judge the latest answer and its transcription. */
    async judgment() {
      await until(
        () => requested("confirmation_request_id").length > judged,
        "judgment",
      );
      const { response, event_id } = requested("confirmation_request_id")[
        judged++
      ]!;
      const wire = options.sharedSocket ? main : transcriptionWire(wires);
      return {
        wire,
        request: response,
        eventId: event_id as string,
        decide: (decision: Decision, proposal_ref = PROPOSAL) =>
          respond(response.metadata, {
            name: "respond_to_confirmation",
            args: { proposal_ref, decision },
          }),
        hear: (text: string) => answerTranscription(wire, text),
      };
    },
    /** The dialogue says the prompt it was last asked to say. */
    async repeatQuestion() {
      const request = requested("prompt_ref").at(-1);
      if (!request) throw new Error("not asked to repeat the question");
      const id = `resp_${++responses}`;
      const { metadata } = request.response;
      main.message({
        type: "response.created",
        response: { id, status: "in_progress", metadata },
      });
      main.message({
        type: "response.output_audio.delta",
        response_id: id,
        item_id: `item_${responses}`,
        output_index: 0,
        content_index: 0,
        delta: Buffer.alloc(8_000, 0xff).toString("base64"),
      });
      main.message({
        type: "response.output_audio.done",
        response_id: id,
        item_id: `item_${responses}`,
        output_index: 0,
        content_index: 0,
      });
      main.message({
        type: "response.done",
        response: { id, status: "completed", metadata, output: [] },
      });
      await pass(1_100);
    },
    hangUp: () => source.emit("call.ended", { sessionId }),
    close: () => bridge.close(),
  };
  return call;
}

export type OpenAiCall = ReturnType<typeof startOpenAiCall>;

/** One whole answer. `text` is what its transcription says, null if there is
 * none. */
export async function openAiAnswer(
  call: OpenAiCall,
  decision: Decision,
  text: string | null,
) {
  call.say();
  const judgment = await call.judgment();
  if (text === null) judgment.wire.close();
  else judgment.hear(text);
  const callId = judgment.decide(decision);
  await pass(3_000);
  return { ...judgment, callId };
}
