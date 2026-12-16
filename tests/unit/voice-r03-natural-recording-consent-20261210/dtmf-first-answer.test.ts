import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCarrierDtmfEvent } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

const sessionId = "opening-session";
const carrier = {
  sessionId,
  carrierChannelId: "inbound",
  carrierLegId: "carrier-leg",
  asteriskId: "pbx-1",
};
const audio = Buffer.alloc(160, 0x42);
const notice = {
  audioSha256: createHash("sha256").update(audio).digest("hex"),
  format: "ulaw",
  expectedDigit: "1",
  consentEvidenceRef: "r03",
  disclosureTextVersion: "v1",
};
const at = (ms: number) => new Date(Date.UTC(2026, 11, 10) + ms).toISOString();
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "r03-first-answer-"));
  await writeFile(join(directory, `${notice.audioSha256}.ulaw`), audio);
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

function tone(digit: string, endMs: number): PbxCarrierDtmfEvent {
  const id = createHash("sha256").update(`${digit}:${endMs}`).digest("hex");
  return {
    ...carrier,
    digit,
    durationMs: 80,
    occurredAt: at(endMs),
    sourceEventId: `asterisk-dtmf:${id}`,
  };
}

// Simulate PBX I/O and the API receipt only. The worker reads the approved
// audio, selects the carrier event and submits both commands without a grant.
function startOpening(
  beforeBoundary: PbxCarrierDtmfEvent[],
  boundary: Partial<
    Awaited<ReturnType<PbxGateway["awaitRecordingNoticeBoundary"]>>
  > = {},
) {
  const events = new EventEmitter();
  const emit = (input: PbxCarrierDtmfEvent) =>
    events.emit("call.carrier_dtmf", input);
  const fence = { connectionId: "socket", generation: 1 };
  const claims = {
    voiceSessionId: sessionId,
    resourceScopeId: "scope",
    routeProfileVersion: 2,
    leaseEpoch: 3,
  };
  const session = {
    ...claims,
    sessionVersion: 10,
    lastAppliedControlSequence: 4,
    inputEpoch: 0,
    pendingInput: false,
  };
  const frames: Uint8Array[] = [];
  let current = true;
  const gateway = Object.assign(events, {
    controller: {
      recordingNoticeContext: () => ({
        ...carrier,
        notice,
        capability: { token: "line-capability", claims },
      }),
    },
    capturePlaybackFence: () => fence,
    isRecordingNoticeCurrent: (id: string, captured: typeof fence) =>
      current && id === sessionId && captured === fence,
    flush: vi.fn(),
    sendAudio: (_id: string, frame: Uint8Array, sent: () => void) => {
      frames.push(frame);
      sent();
    },
    awaitRecordingNoticeBoundary: async () => {
      beforeBoundary.forEach(emit);
      return {
        ...carrier,
        connectionId: fence.connectionId,
        markerId: "opening",
        occurredAt: at(1000),
        ...boundary,
      };
    },
  });
  const submitted = once(events, "notice.submitted");
  const record = vi.fn<VoiceApiClient["recordPbxRecordingEvidence"]>(
    async (_id, _token, command) => {
      let gap = false;
      if (command.eventType === "recording_notice_delivered") {
        events.emit("notice.submitted");
        [gap] = await once(events, "release.receipt");
      }
      return {
        applied: !gap,
        deduped: false,
        gap,
        appliedThroughSequence: gap
          ? session.lastAppliedControlSequence
          : command.sequence,
        session,
      };
    },
  );
  const start = attachPbxRecordingConsent(
    gateway as unknown as PbxGateway,
    {
      getSession: async () => ({ session }),
      recordPbxRecordingEvidence: record,
      recordPbxRecordedDisclosure: vi.fn(),
    },
    directory,
  );
  events.emit("media.started", {
    sessionId,
    format: "ulaw",
    optimalFrameSize: 160,
  });
  const done = start(sessionId);
  if (!done) throw new Error("Missing PBX opening");
  const release = (gap = false) => events.emit("release.receipt", gap);
  onTestFinished(async () => {
    events.emit("media.closed", { sessionId });
    release();
    await done;
  });
  return {
    emit,
    events,
    record,
    release,
    done,
    submitted,
    frames,
    flush: gateway.flush,
    invalidate: () => {
      current = false;
    },
  };
}

async function opening(beforeBoundary: PbxCarrierDtmfEvent[] = []) {
  const call = startOpening(beforeBoundary);
  await Promise.race([call.submitted, call.done]);
  expect(Buffer.concat(call.frames)).toEqual(audio);
  expect(call.record).toHaveBeenCalledExactlyOnceWith(
    sessionId,
    "line-capability",
    expect.objectContaining({
      eventType: "recording_notice_delivered",
      sourceEventId: "asterisk-recording-notice:opening",
      sequence: 5,
      occurredAt: at(1000),
      payload: expect.objectContaining({
        outcome: "completed",
        audioSha256: notice.audioSha256,
      }),
    }),
    expect.any(AbortSignal),
  );
  return call;
}

type Opening = ReturnType<typeof startOpening>;

function expectAnswer(call: Opening, first: PbxCarrierDtmfEvent) {
  expect(call.record).toHaveBeenCalledTimes(2);
  expect(call.record).toHaveBeenNthCalledWith(
    2,
    sessionId,
    "line-capability",
    {
      eventType: "recording_consent_received",
      sourceEventId: first.sourceEventId,
      sequence: 6,
      mediaEpoch: 0,
      occurredAt: first.occurredAt,
      payload: {
        noticeSourceEventId: "asterisk-recording-notice:opening",
        digit: first.digit,
        durationMs: first.durationMs,
        asteriskId: first.asteriskId,
        timingSource: "provider",
        replay: false,
      },
    },
    expect.any(AbortSignal),
  );
  expect(call.events.listenerCount("call.carrier_dtmf")).toBe(0);
}

async function expectNoticeOnly(call: Opening) {
  await call.done;
  expect(call.events.listenerCount("call.carrier_dtmf")).toBe(0);
  expect(call.record).toHaveBeenCalledTimes(1);
}

async function waitingForAnswer() {
  const call = await opening();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  call.release();
  await setImmediate();
  expect(vi.getTimerCount()).toBe(1);
  return call;
}

it("keeps the first refusal despite 16 later approvals while the notice receipt is pending", async () => {
  const call = await opening();
  const refusal = tone("2", 1200);
  call.emit(refusal);
  for (let i = 0; i < 16; i++) call.emit(tone("1", 1400 + i * 200));
  expect(call.record).toHaveBeenCalledTimes(1);
  call.release();
  await call.done;
  expectAnswer(call, refusal);
});

it.each(["1", "2"])(
  "keeps a provable first %s even if more tones precede the playback receipt",
  async (digit) => {
    const first = tone(digit, 1200);
    const call = await opening([
      tone("1", 900),
      first,
      ...Array.from({ length: 32 }, (_, i) =>
        tone(digit === "1" ? "2" : "1", 1400 + i * 100),
      ),
    ]);
    call.release();
    await call.done;
    expectAnswer(call, first);
  },
);

const earlyTones = Array.from({ length: 16 }, (_, i) =>
  tone("1", i * 50 + 100),
);

it("still accepts the first approval when exactly 16 early tones precede the playback receipt", async () => {
  const call = await opening(earlyTones);
  const approval = tone("1", 1200);
  call.emit(approval);
  for (let i = 0; i < 16; i++) call.emit(tone("2", 1400 + i * 200));
  call.release();
  await call.done;
  expectAnswer(call, approval);
});

it("does not accept a later approval if the first answer may have been lost before the PBX clock arrived", async () => {
  const call = await opening([...earlyTones, tone("2", 1200), tone("1", 1400)]);
  call.emit(tone("1", 1600));
  call.release();
  await expectNoticeOnly(call);
});

it("excludes early, overlapping, foreign and non-carrier input without consuming the first valid answer", async () => {
  const early = tone("1", 900);
  const call = await opening([early, tone("1", 1050), tone("1", 1080)]);
  call.events.emit("call.dtmf", tone("1", 1100));
  call.emit(early);
  call.emit({ ...tone("1", 1200), sessionId: "other-session" });
  call.emit({ ...tone("1", 1400), carrierChannelId: "other-channel" });
  call.emit({ ...tone("1", 1600), carrierLegId: "other-leg" });
  call.emit({ ...tone("1", 1800), asteriskId: "pbx-2" });
  const refusal = tone("2", 2000);
  call.emit(refusal);
  call.release();
  await call.done;
  expectAnswer(call, refusal);
});

it.each(["1", "2"])(
  "submits the first live %s once and ignores replay after the receipt",
  async (digit) => {
    const call = await waitingForAnswer();
    const first = tone(digit, 1200);
    call.emit(first);
    call.emit(first);
    call.emit(tone(digit === "1" ? "2" : "1", 1400));
    await call.done;
    call.events.emit("media.ready", { sessionId });
    call.emit(first);
    expectAnswer(call, first);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  { sessionId: "other-session" },
  { connectionId: "other-socket" },
  { carrierChannelId: "other-channel" },
  { carrierLegId: "other-leg" },
  { markerId: "" },
  { occurredAt: "unknown" },
])("discards an unproven playback boundary %o", async (boundary) => {
  const call = startOpening([tone("1", 1200)], boundary);
  await Promise.race([call.submitted, call.done]);
  expect(call.record).not.toHaveBeenCalled();
  expect(call.flush).toHaveBeenCalledExactlyOnceWith(sessionId);
  expect(call.events.listenerCount("call.carrier_dtmf")).toBe(0);
});

it.each(["stale playback", "receipt gap", "media.closed", "call.ended"])(
  "drops a pending approval on %s before the notice receipt",
  async (reason) => {
    const call = await opening();
    call.emit(tone("1", 1200));
    if (reason === "stale playback") call.invalidate();
    if (reason === "media.closed" || reason === "call.ended")
      call.events.emit(reason, { sessionId });
    call.release(reason === "receipt gap");
    await expectNoticeOnly(call);
  },
);

it.each(["media.closed", "call.ended", "timeout"])(
  "clears the live answer listener and timer on %s",
  async (reason) => {
    const call = await waitingForAnswer();
    if (reason === "timeout") vi.advanceTimersByTime(12_000);
    else call.events.emit(reason, { sessionId });
    await expectNoticeOnly(call);
    expect(vi.getTimerCount()).toBe(0);
    expect(call.emit(tone("1", 1200))).toBe(false);
  },
);

it.each(["media.closed", "stale playback"])(
  "checks for %s again between a live answer and submission",
  async (reason) => {
    const call = await waitingForAnswer();
    call.emit(tone("1", 1200));
    if (reason === "stale playback") call.invalidate();
    else call.events.emit(reason, { sessionId });
    await expectNoticeOnly(call);
    expect(vi.getTimerCount()).toBe(0);
  },
);
