import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { createRecordingConsentConfirmationSlot } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import {
  callerFrames,
  pass,
  promptFrames,
  SILENT_FRAME,
  until,
  useVoiceTimers,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { OpenAiWire, transcriptionWire, type Decision } from "./openai-call";
import { answerTranscription } from "./transcription-wire";

// From the notice to the evidence command: formal notice runner, slot and
// OpenAI session. The PBX leg, the provider sockets and the API are replaced.
const sessionId = "guarded-notice";
const carrier = {
  sessionId,
  carrierChannelId: "inbound",
  carrierLegId: "carrier-leg",
  asteriskId: "pbx-1",
};
const NOTICE_AT = Date.UTC(2026, 11, 24);
const audio = Buffer.concat(promptFrames(10));
const audioSha256 = createHash("sha256").update(audio).digest("hex");
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "consent-guard-"));
  await writeFile(join(directory, `${audioSha256}.ulaw`), audio);
});
afterAll(() => rm(directory, { recursive: true, force: true }));
let logged: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  useVoiceTimers();
  logged = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function openNotice() {
  const events = new EventEmitter();
  const fence = { connectionId: "socket", generation: 1 };
  const claims = {
    voiceSessionId: sessionId,
    resourceScopeId: "scope",
    routeProfileVersion: 2,
    leaseEpoch: 3,
  };
  const session = { ...claims, lastAppliedControlSequence: 4 };
  const gateway = Object.assign(events, {
    controller: {
      recordingNoticeContext: () => ({
        ...carrier,
        notice: {
          audioSha256,
          format: "ulaw",
          expectedDigit: "1",
          consentEvidenceRef: "guard",
          disclosureTextVersion: "v1",
        },
        capability: { token: "fixture", claims },
      }),
    },
    capturePlaybackFence: () => fence,
    isRecordingNoticeCurrent: () => true,
    flush: () => {},
    sendAudio: (_id: string, _frame: Uint8Array, sent: () => void) => sent(),
    awaitRecordingNoticeBoundary: async () => ({
      ...carrier,
      connectionId: fence.connectionId,
      markerId: "opening",
      occurredAt: new Date(NOTICE_AT).toISOString(),
    }),
  });
  const commands: Record<string, any>[] = [];
  const wires: OpenAiWire[] = [];
  const start = attachPbxRecordingConsent(
    gateway as unknown as PbxGateway,
    {
      getSession: async () => ({ session }) as never,
      recordPbxRecordingEvidence: async (_id, _token, command) => {
        commands.push(command);
        return {
          gap: false,
          appliedThroughSequence: command.sequence,
          session,
        } as never;
      },
      recordPbxRecordedDisclosure: vi.fn(),
    },
    directory,
    (window, signal) =>
      createRecordingConsentConfirmationSlot(
        () =>
          new OpenAiRealtimeDuplexSession(
            () => {
              const wire = new OpenAiWire();
              wires.push(wire);
              return wire;
            },
            "wss://fixture.invalid",
            "fixture-key",
          ),
        window,
        signal,
      ),
  );
  events.emit("media.started", {
    sessionId,
    format: "ulaw",
    optimalFrameSize: 160,
  });
  let ended = false;
  void start(sessionId)!.then(() => (ended = true));
  await until(() => wires.length > 0, "speech slot");
  wires[0]!.open();
  wires[0]!.message({ type: "session.created", session: { id: "s" } });
  const inbound = (frames: readonly Uint8Array[]) => {
    for (const chunk of frames)
      events.emit("audio.inbound", { sessionId, chunk });
  };
  return {
    commands,
    wires,
    ended: () => ended,
    consent: () =>
      commands
        .filter(({ eventType }) => eventType === "recording_consent_received")
        .map(({ payload }) => payload),
    async answer(decision: Decision, text: string | null) {
      inbound(Array.from({ length: 16 }, SILENT_FRAME));
      inbound(callerFrames(Array(14).fill(2_000)));
      inbound(Array.from({ length: 16 }, SILENT_FRAME));
      const request = wires[0]!.sent
        .filter(({ type }) => type === "response.create")
        .at(-1)!.response;
      const wire = transcriptionWire(wires);
      if (text === null) wire.close();
      else answerTranscription(wire, text);
      const call = {
        call_id: "c",
        name: "respond_to_confirmation",
        arguments: JSON.stringify({
          proposal_ref: "recording_consent:asterisk-recording-notice:opening",
          decision,
        }),
      };
      const created = { id: "r", metadata: request.metadata };
      wires[0]!.message({
        type: "response.created",
        response: { ...created, status: "in_progress" },
      });
      wires[0]!.message({
        type: "response.function_call_arguments.done",
        response_id: "r",
        item_id: "i",
        output_index: 0,
        ...call,
      });
      wires[0]!.message({
        type: "response.done",
        response: {
          ...created,
          status: "completed",
          output: [{ type: "function_call", id: "i", ...call }],
        },
      });
      await pass(200);
    },
    press(digit: string) {
      events.emit("call.carrier_dtmf", {
        ...carrier,
        digit,
        durationMs: 80,
        occurredAt: new Date(NOTICE_AT + 3_000).toISOString(),
        sourceEventId: "asterisk-dtmf:1",
      });
    },
  };
}

it.each(["不要錄音", "好，但是不要錄音", "為什麼要錄音", "嗯", null])(
  "leaves the call unrecorded when the model confirms, but %s was heard",
  async (text) => {
    const call = await openNotice();
    await call.answer("confirm", text);
    expect(call.ended()).toBe(false);
    // The same end as for a caller who never answers.
    await pass(12_000);
    expect(call.ended()).toBe(true);
    expect(call.consent()).toEqual([]);
    expect(call.wires.every(({ closed }) => closed)).toBe(true);
    if (text) {
      const seen = JSON.stringify([
        call.commands,
        call.wires.map(({ sent }) => sent),
        logged.flatMap((spy) => spy.mock.calls),
      ]);
      expect(seen).not.toContain(text);
    }
  },
);

it("still takes the keypad after a doubtful spoken answer", async () => {
  const call = await openNotice();
  await call.answer("confirm", "要");
  expect(call.consent()).toEqual([]);
  call.press("1");
  await until(call.ended, "keypad answer");
  expect(call.consent()).toEqual([expect.objectContaining({ digit: "1" })]);
});

it("records a spoken refusal as a refusal", async () => {
  const call = await openNotice();
  await call.answer("reject", "不要錄音");
  await until(call.ended, "refusal");
  expect(call.consent()).toMatchObject([
    { method: "speech_llm", granted: false },
  ]);
});

it("records an explicit spoken consent once", async () => {
  const call = await openNotice();
  await call.answer("confirm", "好，可以");
  await until(call.ended, "consent");
  expect(call.consent()).toMatchObject([
    { method: "speech_llm", granted: true, echoFiltered: true },
  ]);
  expect(JSON.stringify(call.commands)).not.toContain("好，可以");
});
