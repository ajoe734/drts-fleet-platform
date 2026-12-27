import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VoiceSessionService,
  type RecordControlEventCommand,
} from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  assertConfirmationCoverage,
  type RecordedConfirmationReceipt,
} from "../../../apps/voice-media-worker/src/recording/confirmation-coverage";
import type { RecordingManifest } from "../../../apps/voice-media-worker/src/recording/immutable-manifest";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { decodePbxPairedCapture } from "../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";
import {
  bindBookingReadbackToCapture,
  createPbxBookingReadbackEvidencePublisher,
} from "../../../apps/voice-media-worker/src/server/pbx-booking-readback-evidence";
import type { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import { createPbxBookingCompleter } from "../../../apps/voice-media-worker/src/server/pbx-booking-completion";
import type { CarrierReadback } from "../../../apps/voice-media-worker/src/server/pbx-booking-readback";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import {
  createNativeBookingEligibilityAuthority,
  createNativeBookingReadbackAuthority,
  createNativeBookingReceiptRenderer,
  createNativeBookingStatusAuthority,
} from "../../../apps/voice-media-worker/src/server/native-booking-output";
import {
  VoiceApiClient,
  type PbxBookingReceipt,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { createPbxBookingReadbackPlayer } from "../../../apps/voice-media-worker/src/server/pbx-booking-readback";
import {
  NativeVoiceCallRoute,
  type NativeDialogueInputStarter,
  type NativeVoiceReadbackOutput,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { createNativeDialogueInputStarter } from "../../../apps/voice-media-worker/src/server/native-dialogue-input";
import { VoiceCallTurnCoordinator } from "../../../apps/voice-media-worker/src/dialogue/call-turn-coordinator";
import {
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import type {
  NativeVoiceToolProposalEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  VoiceConfirmationController,
  type ControlledReadback,
  type ConfirmationMediaPorts,
} from "../../../apps/voice-media-worker/src/dialogue/confirmation/confirmation-controller";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function plan(id = "readback-1"): ControlledReadback {
  const script = "請核對上車地點與目的地。";
  return {
    confirmationId: `confirmation-${id}`,
    readbackPlaybackId: id,
    snapshotHash: "snapshot-hash",
    script,
    readbackScriptHash: createHash("sha256").update(script).digest("hex"),
    templateVersion: "zh-TW-booking-v1",
    expectedDigit: "1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

async function harness() {
  const ports = {
    play: vi.fn<ConfirmationMediaPorts["play"]>(async () => {}),
    clear: vi.fn(),
    invalidate: vi.fn(async () => {}),
  };
  const controller = new VoiceConfirmationController(ports);
  const first = plan();
  await controller.readback(first);
  const complete = (
    playbackId = first.readbackPlaybackId,
    eventId = "completed-1",
  ) =>
    controller.playbackCompleted({
      playbackId,
      eventId,
      source: "provider_playback",
      outcome: "completed",
    });
  expect(complete()).toBe(true);
  return { controller, ports, first, complete };
}

afterEach(() => vi.useRealTimers());

describe("UV-NATIVE-003 local confirmation submission fence", () => {
  it("admits one callback for concurrent requests and does not abort its result", async () => {
    const { controller, ports, first } = await harness();
    const response = deferred<{ receiptId: string }>();
    const submit = vi.fn(() => response.promise);
    const original = controller.requestConfirmation(
      first.readbackPlaybackId,
      false,
      submit,
    );
    expect(controller.canRequestEvidence(first.readbackPlaybackId, false)).toBe(
      false,
    );
    const duplicate = vi.fn(async () => ({ receiptId: "duplicate" }));
    await expect(
      controller.requestConfirmation(
        first.readbackPlaybackId,
        false,
        duplicate,
      ),
    ).rejects.toThrow("voice_confirmation_already_requested");
    expect(duplicate).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(ports.clear).not.toHaveBeenCalled();
    expect(ports.invalidate).not.toHaveBeenCalled();
    response.resolve({ receiptId: "verified-by-callback" });
    await expect(original).resolves.toEqual({
      receiptId: "verified-by-callback",
    });
  });

  it("does not re-enter the callback after success or a second completion marker", async () => {
    const { controller, first, complete } = await harness();
    const submit = vi.fn(async () => ({ receiptId: "receipt-1" }));
    await controller.requestConfirmation(
      first.readbackPlaybackId,
      false,
      submit,
    );
    complete(first.readbackPlaybackId, "completed-2");
    for (const replay of [false, true]) {
      await expect(
        controller.requestConfirmation(
          first.readbackPlaybackId,
          replay,
          submit,
        ),
      ).rejects.toThrow("voice_confirmation_already_requested");
    }
    expect(submit).toHaveBeenCalledTimes(1);
    expect(controller.canRequestEvidence(first.readbackPlaybackId, false)).toBe(
      false,
    );
  });

  it("claims the submission slot before invoking a synchronously re-entrant callback", async () => {
    const { controller, first } = await harness();
    const duplicate = vi.fn(async () => "duplicate");
    const submit = vi.fn(async () => {
      await expect(
        controller.requestConfirmation(
          first.readbackPlaybackId,
          false,
          duplicate,
        ),
      ).rejects.toThrow("voice_confirmation_already_requested");
      return "first";
    });
    await expect(
      controller.requestConfirmation(first.readbackPlaybackId, false, submit),
    ).resolves.toBe("first");
    expect(duplicate).not.toHaveBeenCalled();
  });

  it("invalidates an ambiguous result and never blindly retries that playback", async () => {
    const { controller, ports, first } = await harness();
    const submit = vi.fn(async () => {
      throw new Error("reply_lost_after_possible_commit");
    });
    await expect(
      controller.requestConfirmation(first.readbackPlaybackId, false, submit),
    ).rejects.toThrow("reply_lost_after_possible_commit");
    expect(ports.clear).toHaveBeenCalledWith(first.readbackPlaybackId);
    expect(ports.play.mock.calls[0]?.[1].aborted).toBe(true);
    await expect(
      controller.requestConfirmation(first.readbackPlaybackId, false, submit),
    ).rejects.toThrow("voice_confirmation_reask");
    await expect(controller.readback(first)).rejects.toThrow(
      "voice_readback_active",
    );
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each(["unknown_input", "disconnect"] as const)(
    "rejects late success after %s and allows a new generation",
    async (reason) => {
      const { controller, ports, first, complete } = await harness();
      const response = deferred<string>();
      const original = controller.requestConfirmation(
        first.readbackPlaybackId,
        false,
        () => response.promise,
      );
      const interrupted = expect(original).rejects.toThrow(
        "voice_confirmation_interrupted",
      );
      const clearing = controller.interrupt(reason);
      expect(ports.clear).toHaveBeenCalledWith(first.readbackPlaybackId);
      expect(ports.play.mock.calls[0]?.[1].aborted).toBe(true);
      await clearing;
      const second = plan("readback-2");
      await controller.readback(second);
      expect(complete(first.readbackPlaybackId, "stale-completion")).toBe(
        false,
      );
      expect(complete(second.readbackPlaybackId, "second-completion")).toBe(
        true,
      );
      response.resolve("stale-receipt");
      await interrupted;
      expect(ports.invalidate).toHaveBeenCalledTimes(1);
      await expect(
        controller.requestConfirmation(
          second.readbackPlaybackId,
          false,
          async () => "new-receipt",
        ),
      ).resolves.toBe("new-receipt");
    },
  );

  it("does not let a retired request's failure invalidate a newer submission", async () => {
    const { controller, ports, first, complete } = await harness();
    const response = deferred<string>();
    const original = controller.requestConfirmation(
      first.readbackPlaybackId,
      false,
      () => response.promise,
    );
    const failed = expect(original).rejects.toThrow("old-request-failed");
    await controller.interrupt("unknown_input");
    const second = plan("readback-2");
    await controller.readback(second);
    expect(complete(second.readbackPlaybackId, "second-completion")).toBe(true);
    const newResponse = deferred<string>();
    const current = controller.requestConfirmation(
      second.readbackPlaybackId,
      false,
      () => newResponse.promise,
    );
    response.reject(new Error("old-request-failed"));
    await failed;
    expect(ports.invalidate).toHaveBeenCalledTimes(1);
    newResponse.resolve("new-receipt");
    await expect(current).resolves.toBe("new-receipt");
  });

  it("does not let an old playback replay invalidate a newer in-flight submission", async () => {
    const { controller, ports, first, complete } = await harness();
    await controller.interrupt("unknown_input");
    const second = plan("readback-2");
    await controller.readback(second);
    expect(complete(second.readbackPlaybackId, "second-completion")).toBe(true);
    const response = deferred<string>();
    const current = controller.requestConfirmation(
      second.readbackPlaybackId,
      false,
      () => response.promise,
    );
    const stale = vi.fn(async () => "must-not-run");
    await expect(
      controller.requestConfirmation(first.readbackPlaybackId, false, stale),
    ).rejects.toThrow("voice_confirmation_reask");
    expect(stale).not.toHaveBeenCalled();
    expect(ports.invalidate).toHaveBeenCalledTimes(1);
    expect(ports.play.mock.calls[1]?.[1].aborted).toBe(false);
    response.resolve("new-receipt");
    await expect(current).resolves.toBe("new-receipt");
  });

  it("rejects expiry while the sole submission is awaiting its answer", async () => {
    vi.useFakeTimers();
    const { controller, first } = await harness();
    const response = deferred<string>();
    const original = controller.requestConfirmation(
      first.readbackPlaybackId,
      false,
      () => response.promise,
    );
    const expired = expect(original).rejects.toThrow(
      "voice_confirmation_interrupted",
    );
    vi.advanceTimersByTime(60_001);
    response.resolve("late-receipt");
    await expired;
    expect(controller.canRequestEvidence(first.readbackPlaybackId, false)).toBe(
      false,
    );
  });

  it("does not call submit without an eligible provider completion or on initial replay", async () => {
    for (const replay of [false, true]) {
      const controller = new VoiceConfirmationController({
        play: async () => {},
        clear: () => {},
        invalidate: async () => {},
      });
      const readback = plan();
      await controller.readback(readback);
      if (replay)
        controller.playbackCompleted({
          playbackId: readback.readbackPlaybackId,
          eventId: "mark",
          source: "provider_playback",
          outcome: "completed",
        });
      const submit = vi.fn(async () => "must-not-run");
      await expect(
        controller.requestConfirmation(
          readback.readbackPlaybackId,
          replay,
          submit,
        ),
      ).rejects.toThrow("voice_confirmation_reask");
      expect(submit).not.toHaveBeenCalled();
    }
  });
});

describe("UV-NATIVE-003 native booking status from the scoped API", () => {
  const sessionId = "a67809df-8c31-428d-9234-474f2ca7d966";
  const session = {
    voiceSessionId: sessionId,
    resourceScopeId: "current-scope",
    routeProfileVersion: 4,
    leaseEpoch: 2,
    sessionVersion: 8,
    controlOwner: "ai",
    dialogState: "dialogue",
    inputEpoch: 5,
    pendingInput: false,
  };
  const verifiedInput = {
    sessionId,
    sessionVersion: 8,
    inputEpoch: 5,
    mediaEpoch: 0,
  };
  const proposal: NativeVoiceToolProposalEvent = {
    kind: "tool_proposal",
    responseId: "response-9",
    itemId: "model-item",
    callId: "model-call",
    proposal: { name: "list_bookings", args: {} },
  };
  const success: PbxBookingReceipt = {
    commandId: "server-receipt",
    status: "succeeded",
    orderId: "bound-order",
    resultVersion: 3,
  };

  function statusFixture(
    overrides: {
      receipt?: PbxBookingReceipt | null;
      status?: string | null;
      initialSession?: Partial<typeof session>;
      finalSession?: Partial<typeof session>;
      verifiedInput?: Partial<typeof verifiedInput> | null;
      badWav?: boolean;
      capability?: Record<string, unknown>;
    } = {},
  ) {
    const calls: string[] = [];
    const initial = { ...session, ...overrides.initialSession };
    const canonicalIntent = vi.fn(async () => [
      {
        intentId: "current-server-intent",
        action: "create_owned_order",
        boundOrderId: "bound-order",
      },
    ]);
    const readReceipt = vi.fn(async () =>
      overrides.receipt === undefined ? success : overrides.receipt,
    );
    const controller = Object.assign(
      Object.create(VoiceBookingController.prototype),
      {
        voiceCapabilityService: {
          verify: vi.fn(() => ({
            ...session,
            scopes: ["session_execute", "order_read_bound"],
            ...overrides.capability,
          })),
        },
        voiceBookingRepository: {
          findSessionById: vi.fn(async () => session),
          listSessionIntents: canonicalIntent,
          findActiveCreateIntent: canonicalIntent,
        },
        voiceBookingCommandService: { query: readReceipt },
      },
    ) as VoiceBookingController;
    let sessionReads = 0;
    const client = new VoiceApiClient(
      {
        baseUrl: "https://fixture-api.invalid",
        fetchImpl: async (input, init) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          const sessionPath = `/callcenter/voice/sessions/${sessionId}`;
          calls.push(`${request.method} ${path}`);
          const auth = request.headers.get("authorization") ?? "";
          if (path === sessionPath) {
            expect(auth).toBe("Bearer workload");
            const current =
              ++sessionReads === 1
                ? initial
                : { ...initial, ...overrides.finalSession };
            return Response.json({ data: { session: current } });
          }
          if (path === "/callcenter/voice/capabilities") {
            expect(auth).toBe("Bearer workload");
            expect(await request.json()).toEqual({
              voiceSessionId: sessionId,
              resourceScopeId: session.resourceScopeId,
              routeProfileVersion: session.routeProfileVersion,
              leaseEpoch: session.leaseEpoch,
              scopes: ["session_execute", "order_read_bound"],
            });
            return Response.json({ data: { token: "current-capability" } });
          }
          expect(auth).toBe("Bearer current-capability");
          if (path === `${sessionPath}/tool-executions`) {
            expect(await request.json()).toMatchObject({
              toolCall: { name: "list_bookings", args: {} },
              trustedContext: { inputEpoch: initial.inputEpoch },
            });
            const status =
              overrides.status === undefined
                ? "已受理，正在找車"
                : overrides.status;
            return Response.json({
              data: {
                tool: "list_bookings",
                outcome: "ok",
                data: {
                  bookings: status
                    ? [
                        {
                          booking_ref: "bound-order",
                          dispatch_announcement: status,
                        },
                      ]
                    : [],
                },
                correlation_ref: "exec-1",
              },
            });
          }
          expect(path).toBe(`${sessionPath}/pbx-booking-receipt`);
          expect(request.method).toBe("GET");
          return Response.json(
            await controller.readPbxBookingReceipt(sessionId, undefined, auth),
          );
        },
      },
      { getToken: async () => "workload" },
    );
    const render = vi.fn(async () => {
      const wav = Buffer.alloc(44 + 162 * 2);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(overrides.badWav ? 16_000 : 8_000, 24);
      wav.writeUInt32LE(16_000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(wav.length - 44, 40);
      wav.writeInt16LE(7000, 44);
      return wav;
    });
    const signal = new AbortController().signal;
    const authority = createNativeBookingStatusAuthority(client, render);
    const input =
      overrides.verifiedInput === null
        ? undefined
        : { ...verifiedInput, ...overrides.verifiedInput };
    const output = (proposals = [proposal]) =>
      authority(
        {
          sessionId,
          responseId: proposal.responseId,
          proposals,
          ...(input ? { verifiedInput: input } : {}),
        },
        signal,
      );
    return {
      output,
      render,
      canonicalIntent,
      readReceipt,
      calls,
      signal,
      controller,
    };
  }

  it("uses the API-selected booking and emits only carrier frames synthesized from a matching durable receipt", async () => {
    const fixture = statusFixture();
    const frames = await fixture.output();
    expect(fixture.render).toHaveBeenCalledExactlyOnceWith(
      { sessionId, text: "已受理，正在找車" },
      fixture.signal,
    );
    expect(frames?.map((frame) => frame.length)).toEqual([160, 160]);
    expect(frames?.[0]?.[0]).not.toBe(255);
    expect(frames?.[1]?.every((byte) => byte === 255)).toBe(true);
    expect(
      fixture.calls.some((call) => call.includes("pbx-booking-commands")),
    ).toBe(false);
  });

  it.each([
    null,
    { ...success, status: "pending" as const, orderId: null },
    { ...success, orderId: "foreign-order" },
  ])(
    "omits acceptance when its own durable receipt does not prove the bound order (%s)",
    async (receipt) => {
      const fixture = statusFixture({ receipt });
      await expect(fixture.output()).resolves.toHaveLength(2);
      expect(fixture.render).toHaveBeenCalledExactlyOnceWith(
        { sessionId, text: "正在找車" },
        fixture.signal,
      );
    },
  );

  it("takes ETA from dispatch and drops unsupported status, unbound orders and model-shaped proposals", async () => {
    const eta = statusFixture({ status: "司機已接單，預計 7 分鐘到達" });
    await expect(eta.output()).resolves.toHaveLength(2);
    expect(eta.render).toHaveBeenCalledExactlyOnceWith(
      { sessionId, text: "司機已接單，預計 7 分鐘到達" },
      eta.signal,
    );
    expect(eta.readReceipt).not.toHaveBeenCalled();
    for (const status of [null, "已受理，費用 99 元，司機五分鐘到"]) {
      const invalid = statusFixture({ status });
      await expect(invalid.output()).resolves.toBeUndefined();
      expect(invalid.render).not.toHaveBeenCalled();
    }
    const invalid = statusFixture();
    await expect(
      invalid.output([{ ...proposal, responseId: "stale-response" }]),
    ).resolves.toBeUndefined();
    await expect(invalid.output([proposal, proposal])).resolves.toBeUndefined();
    expect(invalid.calls).toEqual([]);
  });

  it.each([
    { verifiedInput: null },
    { verifiedInput: { sessionId: "different-call" } },
    { initialSession: { inputEpoch: 6 } },
    { initialSession: { sessionVersion: 9 } },
    { initialSession: { pendingInput: true } },
  ])(
    "withholds status from a superseded or unverified native input (%j)",
    async (change) => {
      const fixture = statusFixture(change);
      await expect(fixture.output()).resolves.toBeUndefined();
      expect(fixture.calls.every((call) => call.startsWith("GET "))).toBe(true);
      expect(fixture.readReceipt).not.toHaveBeenCalled();
      expect(fixture.render).not.toHaveBeenCalled();
    },
  );

  it.each([
    { finalSession: { inputEpoch: 6 } },
    { finalSession: { controlOwner: "human" } },
    { finalSession: { leaseEpoch: 3 } },
    { finalSession: { pendingInput: true } },
    { badWav: true },
  ])(
    "drops rendered bytes after ownership changes or an invalid carrier codec (%j)",
    async (change) => {
      const fixture = statusFixture(change);
      await expect(fixture.output()).resolves.toBeUndefined();
      expect(fixture.render).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { voiceSessionId: "foreign-session" },
    { resourceScopeId: "foreign-scope" },
    { leaseEpoch: 1 },
    { scopes: ["session_execute"] },
  ])(
    "denies current-receipt selection before resolving the intent for a foreign capability (%j)",
    async (capability) => {
      const fixture = statusFixture({ capability });
      await expect(
        fixture.controller.readPbxBookingReceipt(
          sessionId,
          undefined,
          "Bearer foreign",
        ),
      ).rejects.toThrow();
      expect(fixture.canonicalIntent).not.toHaveBeenCalled();
      expect(fixture.readReceipt).not.toHaveBeenCalled();
    },
  );
});

describe("UV-NATIVE-003 binding the canonical readback to the carrier", () => {
  const binding = {
    sessionId: "native-call",
    resourceScopeId: "native-scope",
    routeProfileVersion: 7,
    leaseEpoch: 3,
    sessionVersion: 8,
    inputEpoch: 2,
    draftVersion: 6,
    mediaEpoch: 0,
    controlSequence: 7,
  };
  const preparedSession = {
    ...binding,
    voiceSessionId: binding.sessionId,
    dialogState: "dialogue",
    controlOwner: "ai",
    confirmationState: "readback_playing",
    pendingInput: false,
    lastAppliedControlSequence: binding.controlSequence,
  };

  function readback() {
    return {
      ...plan(),
      snapshotHash: "a".repeat(64),
      sessionVersion: binding.sessionVersion,
      mediaEpoch: binding.mediaEpoch,
      controlSequence: binding.controlSequence,
    };
  }

  function closedWav() {
    const wav = Buffer.alloc(364);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24);
    wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(320, 40);
    return wav;
  }

  it.each([
    "valid",
    "rejected-confirmation",
    "wrong-epoch",
    "older-input",
  ] as const)(
    "synthesizes only the durable readback from present_confirmation (%s)",
    async (scenario) => {
      const canonical = readback();
      const signal = new AbortController().signal;
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({
          session: {
            ...preparedSession,
            sessionVersion: 7,
            confirmationState: "none",
          },
        })
        .mockResolvedValueOnce({
          session: {
            ...preparedSession,
            inputEpoch: scenario === "wrong-epoch" ? 99 : binding.inputEpoch,
            sessionVersion: binding.sessionVersion,
          },
        });
      const issueCapability = vi
        .fn()
        .mockResolvedValue({ token: "scoped-cap" });
      const executeToolCall = vi.fn().mockResolvedValue(
        scenario === "rejected-confirmation"
          ? {
              tool: "present_confirmation",
              outcome: "rejected",
              error_code: "PROPOSAL_EXPIRED",
              data: {},
              correlation_ref: "exec-1",
            }
          : {
              tool: "present_confirmation",
              outcome: "ok",
              data: {
                confirmation_id: canonical.confirmationId,
                readback_playback_id: canonical.readbackPlaybackId,
                proposal_ref: "prop-1",
                authoritative_readback: canonical.script,
                expires_at: canonical.expiresAt,
              },
              correlation_ref: "exec-1",
            },
      );
      const renderWav = vi.fn(async () => closedWav());
      const authority = createNativeBookingReadbackAuthority(
        { getSession, issueCapability, executeToolCall },
        renderWav,
      );
      const result = await authority(
        {
          sessionId: binding.sessionId,
          responseId: "r-1",
          verifiedInput: {
            sessionId: binding.sessionId,
            inputEpoch: scenario === "older-input" ? 1 : binding.inputEpoch,
            mediaEpoch: binding.mediaEpoch,
            sessionVersion: 7,
          },
          proposals: [
            {
              kind: "tool_proposal",
              responseId: "r-1",
              itemId: "provider-item",
              callId: "provider-tool",
              proposal: {
                name: "present_confirmation",
                args: { proposal_ref: "prop-1" },
              },
            },
          ],
        },
        signal,
      );
      if (scenario === "older-input") {
        expect(result).toBeUndefined();
        expect(issueCapability).not.toHaveBeenCalled();
        expect(executeToolCall).not.toHaveBeenCalled();
        return;
      }
      expect(issueCapability).toHaveBeenCalledWith(
        expect.objectContaining({ scopes: ["session_execute"] }),
        signal,
      );
      expect(executeToolCall).toHaveBeenCalledWith(
        binding.sessionId,
        "scoped-cap",
        expect.objectContaining({
          toolCall: {
            name: "present_confirmation",
            args: { proposal_ref: "prop-1" },
          },
          trustedContext: expect.objectContaining({ inputEpoch: 2 }),
        }),
        signal,
      );
      if (scenario === "valid") {
        expect(result).toMatchObject({
          plan: {
            confirmationId: canonical.confirmationId,
            readbackPlaybackId: canonical.readbackPlaybackId,
            script: canonical.script,
          },
          frames: [new Uint8Array(160).fill(255)],
        });
        expect(renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: binding.sessionId, text: canonical.script },
          signal,
        );
      } else {
        expect(result).toBeUndefined();
        expect(renderWav).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["succeeded", "已受理您的叫車需求。"],
    ["pending", "叫車需求仍在確認中。"],
    ["rejected", "這次叫車未能成立。"],
  ] as const)(
    "renders only the durable %s receipt in the same live call",
    async (status, phrase) => {
      const receipt: PbxBookingReceipt = {
        commandId: "durable-command",
        status,
        orderId: status === "succeeded" ? "bound-order" : null,
        resultVersion: 2,
      };
      const session = {
        ...preparedSession,
        sessionVersion: binding.sessionVersion + 3,
        commitStatus: status,
      };
      const signal = new AbortController().signal;
      const render = vi.fn(async () => closedWav());
      const authority = createNativeBookingReceiptRenderer(
        {
          getSession: vi.fn().mockResolvedValue({ session }),
        },
        render,
      );
      await expect(authority(binding, receipt, signal)).resolves.toHaveLength(
        1,
      );
      expect(render).toHaveBeenCalledExactlyOnceWith(
        { sessionId: binding.sessionId, text: phrase },
        signal,
      );
    },
  );

  it.each([
    "stale-owner",
    "changed-epoch",
    "receipt-regressed",
    "malformed-order",
  ] as const)(
    "withholds acceptance audio after a stale session or receipt (%s)",
    async (scenario) => {
      const receipt: PbxBookingReceipt = {
        commandId: "durable-command",
        status: "succeeded",
        orderId: scenario === "malformed-order" ? null : "bound-order",
        resultVersion: 2,
      };
      const session = {
        ...preparedSession,
        sessionVersion: binding.sessionVersion + 3,
        commitStatus: "succeeded",
        controlOwner: scenario === "stale-owner" ? "human" : "ai",
      };
      const render = vi.fn(async () => closedWav());
      const authority = createNativeBookingReceiptRenderer(
        {
          getSession: vi
            .fn()
            .mockResolvedValueOnce({ session })
            .mockResolvedValueOnce({
              session: {
                ...session,
                inputEpoch:
                  scenario === "changed-epoch" ? 99 : binding.inputEpoch,
                commitStatus:
                  scenario === "receipt-regressed" ? "pending" : "succeeded",
              },
            }),
        },
        render,
      );
      await expect(
        authority(binding, receipt, new AbortController().signal),
      ).resolves.toBeUndefined();
    },
  );

  it.each([
    "valid",
    "early",
    "foreign",
    "wrong-digit",
    "new-version",
    "discarded",
    "no-disclosure",
    "receipt-rendered",
    "receipt-carrier-changed",
  ] as const)(
    "provides a carrier answer only after the exact readback drain and cancellation fences (%s)",
    async (scenario) => {
      const abort = new AbortController();
      const events = new EventEmitter();
      const carrier = {
        carrierChannelId: "carrier-channel",
        carrierLegId: "carrier-leg",
        captureId: "two-track",
        disclosureReady: scenario !== "no-disclosure",
      };
      const start = {
        ...carrier,
        asteriskId: "pbx-1",
        occurredAt: "2026-12-03T05:00:00.500Z",
      };
      const boundary = {
        ...carrier,
        sessionId: binding.sessionId,
        connectionId: "ws-1",
        markerId: "drain-1",
        asteriskId: start.asteriskId,
        occurredAt: "2026-12-03T05:00:01.000Z",
      };
      const answer = {
        ...carrier,
        sessionId: binding.sessionId,
        asteriskId: start.asteriskId,
        sourceEventId: "ari-digit-1",
        occurredAt:
          scenario === "early"
            ? "2026-12-03T05:00:01.040Z"
            : "2026-12-03T05:00:01.200Z",
        durationMs: 80,
        digit: scenario === "wrong-digit" ? "2" : "1",
        carrierChannelId:
          scenario === "foreign" ? "another-carrier" : carrier.carrierChannelId,
      };
      const gateway = Object.assign(events, {
        capturePlaybackFence: vi.fn(() => ({
          connectionId: "ws-1",
          generation: 10,
        })),
        awaitRecordingNoticeBoundary: vi.fn(async () => {
          events.emit("call.carrier_dtmf", answer);
          return boundary;
        }),
        isRecordingNoticeCurrent: vi.fn(() => true),
        flush: vi.fn(),
        controller: {
          bookingPlaybackContext: vi.fn(() => carrier),
          observeRecordingNoticeTime: vi.fn(async () => start),
        },
      });
      const getSession = vi
        .fn()
        .mockResolvedValueOnce({ session: preparedSession })
        .mockResolvedValue({
          session:
            scenario === "new-version"
              ? {
                  ...preparedSession,
                  sessionVersion: binding.sessionVersion + 1,
                }
              : preparedSession,
        });
      const receipt: PbxBookingReceipt = {
        commandId: "scoped-command",
        status: "succeeded",
        orderId: "bound-order",
        resultVersion: 2,
      };
      const accepted = vi.fn(async () => {
        if (scenario === "receipt-carrier-changed")
          gateway.isRecordingNoticeCurrent.mockReturnValue(false);
        return scenario.startsWith("receipt-") ? receipt : undefined;
      });
      const audio = new Uint8Array(160).fill(0x44);
      const renderReceipt = vi.fn(async () => [audio]);
      const play = createPbxBookingReadbackPlayer(
        gateway,
        { getSession },
        accepted,
        renderReceipt,
      );
      const output: NativeVoiceReadbackOutput = {
        plan: readback(),
        binding,
        frames: [new Uint8Array(160).fill(0xff)],
      };
      const transmit = vi.fn(async () => {
        if (scenario === "discarded") throw new Error("frame was discarded");
      });
      const result = play(output, transmit, abort.signal);
      if (scenario === "early" || scenario === "foreign") {
        const rejection = expect(result).rejects.toThrow("caller disconnected");
        await vi.waitFor(() =>
          expect(gateway.awaitRecordingNoticeBoundary).toHaveBeenCalled(),
        );
        abort.abort(new Error("caller disconnected"));
        await rejection;
      } else if (scenario === "discarded") {
        await expect(result).rejects.toThrow("frame was discarded");
        expect(gateway.awaitRecordingNoticeBoundary).not.toHaveBeenCalled();
        expect(gateway.flush).toHaveBeenCalledWith(binding.sessionId);
      } else {
        await result;
      }
      if (scenario === "valid" || scenario.startsWith("receipt-")) {
        expect(accepted).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            plan: output.plan,
            binding,
            captureId: carrier.captureId,
            start,
            completed: boundary,
            answer,
            audioSha256: createHash("sha256")
              .update(output.frames[0]!)
              .digest("hex"),
          }),
          abort.signal,
        );
      } else {
        expect(accepted).not.toHaveBeenCalled();
      }
      if (scenario === "receipt-rendered") {
        expect(renderReceipt).toHaveBeenCalledExactlyOnceWith(
          binding,
          receipt,
          expect.any(AbortSignal),
        );
        expect(transmit).toHaveBeenCalledWith(
          audio,
          expect.any(AbortSignal),
          "booking-receipt:scoped-command",
        );
      } else {
        expect(renderReceipt).not.toHaveBeenCalled();
      }
      expect(events.listenerCount("call.carrier_dtmf")).toBe(0);
    },
  );
});

describe("UV-NATIVE-003 opening the paired capture cursor", () => {
  const channelId = "carrier-a";
  const pending = () =>
    Response.json(
      { message: "Unable to read provided function" },
      { status: 500 },
    );

  function fixture() {
    const captureId = randomUUID();
    const bytes = new Uint8Array(160 * 4);
    const cursor = () =>
      Response.json({
        value: JSON.stringify({
          captureId,
          carrierChannelId: channelId,
          sampleZeroUtc: "2026-01-01T00:00:00.000Z",
          committedSamples: 160,
          rateHz: 8000,
          gapFree: true,
          prefixSha256: createHash("sha256").update(bytes).digest("hex"),
        }),
      });
    const controller = new AbortController();
    const { signal } = controller;
    const observe = vi.fn(pending);
    const spool = vi.fn(() => new Response(bytes));
    const set = vi.fn(() => new Response(null, { status: 204 }));
    const client = new AriHttpClient({
      baseUrl: "https://ari.invalid",
      ariUsername: "fixture",
      ariPassword: "fixture",
      fetchImpl: async (url, init) => {
        const request = new Request(url, init);
        const target = new URL(request.url);
        if (request.method === "POST") return set();
        if (target.pathname.startsWith("/ari/recordings/stored/"))
          return spool();
        expect(request.method).toBe("GET");
        expect(target.searchParams.get("variable")).toBe(
          "DRTS_PAIRED_RECORDING()",
        );
        return observe();
      },
    });
    const arm = (id = captureId) =>
      client.armPairedRecording(channelId, id, signal);
    const read = (channel = channelId, id = captureId) =>
      client.readPairedRecording(channel, id, signal);
    return { arm, read, cursor, observe, spool, set, controller };
  }

  it("waits for the first slot, then checks the PCM digest and second cursor exactly once", async () => {
    const f = fixture();
    await f.arm();
    f.observe
      .mockImplementationOnce(pending)
      .mockImplementationOnce(pending)
      .mockImplementationOnce(f.cursor)
      .mockImplementationOnce(f.cursor);
    await expect(f.read()).resolves.toMatchObject({
      carrierChannelId: channelId,
      endMs: 20,
    });
    expect(f.observe).toHaveBeenCalledTimes(4);
    expect(f.spool).toHaveBeenCalledTimes(1);
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    expect(f.observe).toHaveBeenCalledTimes(5);
  });

  it("bounds an uncommitted initial cursor and consumes the opportunity even on failure", async () => {
    const f = fixture();
    await f.arm();
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    const attempts = f.observe.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThanOrEqual(17);
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    expect(f.observe).toHaveBeenCalledTimes(attempts + 1);
    expect(f.spool).not.toHaveBeenCalled();
  });

  it.each([
    [500, '{"message":"Unable to read provided function!"}'],
    [500, '{"message":"Unable to read provided function","extra":true}'],
    [500, "Unable to read provided function"],
    [404, '{"message":"Unable to read provided function"}'],
    [503, '{"message":"Unable to read provided function"}'],
  ] as const)(
    "does not retry unrelated errors (%i %s)",
    async (status, body) => {
      const f = fixture();
      await f.arm();
      f.observe.mockImplementation(() => new Response(body, { status }));
      await expect(f.read()).rejects.toMatchObject({ status });
      expect(f.observe).toHaveBeenCalledTimes(1);
      expect(f.spool).not.toHaveBeenCalled();
    },
  );

  it("does not retry a malformed cursor, a failed spool, or a post-commit observation", async () => {
    for (const stage of ["malformed", "spool", "post-commit"]) {
      const f = fixture();
      await f.arm();
      f.observe.mockImplementationOnce(
        stage === "malformed" ? () => Response.json({ value: "{}" }) : f.cursor,
      );
      if (stage === "spool") f.spool.mockImplementation(pending);
      await expect(f.read()).rejects.toMatchObject({
        status: stage === "malformed" ? 409 : 500,
      });
      expect(f.observe).toHaveBeenCalledTimes(stage === "post-commit" ? 2 : 1);
      expect(f.spool).toHaveBeenCalledTimes(stage === "malformed" ? 0 : 1);
    }
  });

  it("isolates the successful arm by both carrier and capture and expires abandoned arms", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    await f.arm();
    await expect(f.read("carrier-b")).rejects.toMatchObject({ status: 500 });
    await expect(f.read(channelId, randomUUID())).rejects.toMatchObject({
      status: 500,
    });
    vi.advanceTimersByTime(1001);
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    expect(f.observe).toHaveBeenCalledTimes(4);
  });

  it("does not arm retries if the second POST failed", async () => {
    const f = fixture();
    f.set
      .mockImplementationOnce(() => new Response(null, { status: 204 }))
      .mockImplementation(pending);
    await expect(f.arm()).rejects.toMatchObject({ status: 500 });
    await expect(f.read()).rejects.toMatchObject({ status: 500 });
    expect(f.set).toHaveBeenCalledTimes(2);
    expect(f.observe).toHaveBeenCalledTimes(1);
  });

  it("stops on cancellation during the initial polling delay", async () => {
    const f = fixture();
    await f.arm();
    f.observe.mockImplementation(() => {
      setTimeout(() => f.controller.abort(), 1);
      return pending();
    });
    await expect(f.read()).rejects.toMatchObject({ name: "AbortError" });
    expect(f.observe).toHaveBeenCalledTimes(1);
    expect(f.spool).not.toHaveBeenCalled();
  });
});

describe("UV-NATIVE-003 durable paired recording evidence", () => {
  function fixtureAudio(scenario = "valid") {
    const origin = Date.now() - 5_000;
    const at = (offset: number) => new Date(origin + offset).toISOString();
    const captureId = randomUUID();
    const carrierChannelId = "fixture-carrier";
    const carrierLegId = randomUUID();
    const sessionId = randomUUID();
    const audio = Uint8Array.from({ length: 160 }, (_, index) => index % 128);
    const encodedHash = createHash("sha256").update(audio).digest("hex");
    const pcm = muLawToPcm16(audio);
    const evidenceReadback: CarrierReadback = {
      plan: {
        ...plan(),
        confirmationId: randomUUID(),
        readbackPlaybackId: randomUUID(),
        snapshotHash: "2".repeat(64),
      },
      binding: {
        sessionId,
        resourceScopeId: "scope",
        routeProfileVersion: 2,
        leaseEpoch: 9,
        sessionVersion: 10,
        inputEpoch: 3,
        draftVersion: 4,
        mediaEpoch: 1,
        controlSequence: 6,
      },
      captureId,
      audioSha256: encodedHash,
      frames: [audio],
      start: {
        carrierChannelId,
        carrierLegId,
        asteriskId: "pbx-1",
        occurredAt: at(100),
      },
      completed: {
        carrierChannelId,
        carrierLegId,
        asteriskId: "pbx-1",
        occurredAt: at(200),
        markerId: randomUUID(),
      },
      answer: {
        sessionId,
        carrierChannelId,
        carrierLegId,
        asteriskId: "pbx-1",
        occurredAt: at(300),
        sourceEventId: `asterisk-dtmf:${"3".repeat(64)}`,
        durationMs: 80,
        digit: "1",
      },
    };
    const endMs = scenario === "short" ? 280 : 400;
    const interleaved = Buffer.alloc(endMs * 8 * 4);
    const writePrompt = (offsetMs: number, channel: "in" | "out") => {
      pcm.forEach((sample, index) => {
        interleaved.writeInt16LE(
          sample,
          (offsetMs * 8 + index) * 4 + (channel === "out" ? 2 : 0),
        );
      });
    };
    writePrompt(
      scenario === "outside" ? 60 : 130,
      scenario === "wrong-direction" ? "in" : "out",
    );
    if (scenario === "duplicate") writePrompt(160, "out");
    const capture = decodePbxPairedCapture(interleaved, {
      captureId: scenario === "foreign" ? randomUUID() : captureId,
      carrierChannelId,
      sampleZeroUtc: at(0),
      committedSamples: endMs * 8,
      prefixSha256: createHash("sha256").update(interleaved).digest("hex"),
    })!;
    return { evidenceReadback, capture, origin };
  }

  it.each(["recorded", "missing-waveform", "rejected-by-api"] as const)(
    "publishes the separately approved notice only from the active paired recording (%s)",
    async (scenario) => {
      const { evidenceReadback, capture, origin } = fixtureAudio(
        scenario === "missing-waveform" ? "wrong-direction" : "valid",
      );
      const at = (offset: number) => new Date(origin + offset).toISOString();
      const { carrierChannelId, carrierLegId } = evidenceReadback.completed;
      const sessionId = evidenceReadback.binding.sessionId;
      const disclosure = evidenceReadback.frames[0]!;
      const initialNotice = new Uint8Array(160).fill(0x59);
      const opening = {
        audioSha256: createHash("sha256").update(initialNotice).digest("hex"),
        format: "ulaw",
        expectedDigit: "1",
        consentEvidenceRef: "policy-ref",
        disclosureTextVersion: "taiwan-v1",
        pairedDisclosure: {
          audioSha256: evidenceReadback.audioSha256,
          format: "ulaw" as const,
        },
      };
      const directory = await mkdtemp(join(tmpdir(), "drts-approved-notice-"));
      try {
        await writeFile(
          join(directory, `${opening.audioSha256}.ulaw`),
          initialNotice,
        );
        await writeFile(
          join(directory, `${opening.pairedDisclosure.audioSha256}.ulaw`),
          disclosure,
        );
        const events = new EventEmitter();
        const scope = {
          voiceSessionId: sessionId,
          resourceScopeId: "scope",
          routeProfileVersion: 1,
          leaseEpoch: 1,
        };
        const before = {
          ...scope,
          sessionVersion: 1,
          lastAppliedControlSequence: 0,
          inputEpoch: 0,
          pendingInput: false,
        };
        const opened = {
          carrierChannelId,
          carrierLegId,
          captureId: capture.captureId,
          disclosureReady: false,
        };
        const consent = {
          ...evidenceReadback.answer,
          occurredAt: at(-50),
          durationMs: 50,
        };
        const capturePlaybackFence = vi
          .fn()
          .mockReturnValueOnce({ connectionId: "ws-1", generation: 1 })
          .mockReturnValueOnce({ connectionId: "ws-1", generation: 2 });
        const sends: Uint8Array[] = [];
        const mark = vi.fn();
        const gateway = Object.assign(events, {
          controller: {
            recordingNoticeContext: () => ({
              notice: opening,
              carrierChannelId,
              carrierLegId,
              capability: { token: "current", claims: scope },
            }),
            bookingPlaybackContext: () => opened,
            readActivePairedRecording: vi.fn(async () => capture),
            observeRecordingNoticeTime: vi.fn(
              async () => evidenceReadback.start,
            ),
            markPairedRecordingDisclosed: mark,
          },
          capturePlaybackFence,
          isRecordingNoticeCurrent: () => true,
          flush: vi.fn(),
          sendAudio: (
            _sessionId: string,
            frame: Uint8Array,
            sent: () => void,
          ) => {
            sends.push(frame);
            sent();
          },
          awaitRecordingNoticeBoundary: vi
            .fn()
            .mockImplementationOnce(async () => {
              events.emit("call.carrier_dtmf", consent);
              return {
                ...evidenceReadback.completed,
                occurredAt: at(-200),
                connectionId: "ws-1",
                sessionId,
              };
            })
            .mockImplementationOnce(async () => ({
              ...evidenceReadback.completed,
              connectionId: "ws-1",
              sessionId,
            })),
        }) as unknown as PbxGateway;
        const recordPbxRecordedDisclosure = vi.fn(async () => {
          if (scenario === "rejected-by-api")
            throw new Error("asset is not approved");
        });
        const attach = attachPbxRecordingConsent(
          gateway,
          {
            getSession: async () => ({ session: before }),
            recordPbxRecordingEvidence: async (_id, _capability, command) => ({
              applied: true,
              deduped: false,
              gap: false,
              appliedThroughSequence: command.sequence,
              session: {
                ...before,
                sessionVersion: before.sessionVersion + command.sequence,
              },
            }),
            recordPbxRecordedDisclosure,
          },
          directory,
        );
        events.emit("media.started", {
          sessionId,
          format: "ulaw",
          optimalFrameSize: 160,
        });
        await attach(sessionId);
        expect(sends.map((frame) => Uint8Array.from(frame))).toEqual([
          initialNotice,
          disclosure,
        ]);
        if (scenario === "missing-waveform") {
          expect(recordPbxRecordedDisclosure).not.toHaveBeenCalled();
        } else {
          expect(recordPbxRecordedDisclosure).toHaveBeenCalledExactlyOnceWith(
            sessionId,
            "current",
            expect.objectContaining({
              captureId: capture.captureId,
              consentSourceEventId: consent.sourceEventId,
              startMs: 130,
              endMs: 150,
              controlSequence: 2,
              sessionVersion: 3,
              audioSha256: opening.pairedDisclosure.audioSha256,
              disclosureTextVersion: "taiwan-v1",
            }),
            expect.any(AbortSignal),
          );
        }
        if (scenario === "recorded") expect(mark).toHaveBeenCalledOnce();
        else expect(mark).not.toHaveBeenCalled();
        events.emit("call.ended", { sessionId });
      } finally {
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  it("requires the route's approved recording disclosure and the same completed opening consent", async () => {
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const openingHash = "a".repeat(64);
    const pairedHash = "b".repeat(64);
    const consentSourceEventId = `asterisk-dtmf:${"c".repeat(64)}`;
    const row = {
      brand_id: "brand",
      provider_account_id: "provider",
      line_binding_id: "line",
      call_id: "call",
      leg_id: "carrier",
      notice_at: at(-5_000),
      consent_at: at(-4_000),
      recording_policy: {
        enabled: true,
        expiresAt: null,
        effectiveFrom: at(-100_000),
        consentEvidenceRef: "policy-proof",
        disclosureTextVersion: "v2",
        scope: {
          brandIds: ["brand"],
          providerAccountIds: ["provider"],
          lineBindingIds: ["line"],
        },
        noticeAudio: {
          sha256: openingHash,
          format: "ulaw",
          expectedDigit: "1",
        },
        pairedDisclosureAudio: { sha256: pairedHash, format: "ulaw" },
      },
      notice: {
        audioSha256: openingHash,
        audioFormat: "ulaw",
        expectedDigit: "1",
        asteriskId: "pbx",
        outcome: "completed",
        completionSource: "provider_playback",
        playbackMarkerId: "notice-mark",
        consentEvidenceRef: "policy-proof",
        disclosureTextVersion: "v2",
      },
      consent: {
        durationMs: 80,
        asteriskId: "pbx",
        digit: "1",
        timingSource: "provider",
        replay: false,
      },
    };
    const query = vi.fn(async (_sql: string, parameters: string[]) => ({
      rows: parameters[6] === consentSourceEventId ? [row] : [],
    }));
    const admission = new VoicePbxAdmissionService(
      {} as never,
      {
        withTransaction: async (
          operation: (tx: { query: typeof query }) => Promise<unknown>,
        ) => operation({ query }),
        readRecordingContinuation: async () => [
          { kind: "admission" },
          { kind: "attachment" },
        ],
      } as never,
      {} as never,
    );
    const claims = {
      voiceSessionId: "session",
      resourceScopeId: "scope",
      routeProfileVersion: 4,
      leaseEpoch: 1,
    } as Parameters<
      VoicePbxAdmissionService["verifyPairedRecordingDisclosure"]
    >[0];
    const evidence = {
      mediaEpoch: 0,
      consentSourceEventId,
      audioSha256: pairedHash,
      disclosureTextVersion: "v2",
      captureStartedAt: at(-3_000),
      asteriskId: "pbx",
    };
    await expect(
      admission.verifyPairedRecordingDisclosure(claims, "carrier", evidence),
    ).resolves.toBe(true);
    for (const change of [
      { audioSha256: openingHash },
      { asteriskId: "foreign" },
      { captureStartedAt: at(-4_500) },
      { consentSourceEventId: `asterisk-dtmf:${"d".repeat(64)}` },
    ]) {
      await expect(
        admission.verifyPairedRecordingDisclosure(claims, "carrier", {
          ...evidence,
          ...change,
        }),
      ).resolves.toBe(false);
    }
  });

  it.each([
    "verified",
    "wrong-capture",
    "wrong-origin",
    "after-plan",
    "legacy-marker",
  ] as const)(
    "requires the disclosure anchor to belong to the same paired capture before preparing the native booking (%s)",
    async (scenario) => {
      const { evidenceReadback, capture } = fixtureAudio();
      const scope = {
        brandId: "brand",
        callId: "call",
        recordingId: "recording",
        legId: evidenceReadback.completed.carrierLegId,
      };
      const plan = evidenceReadback.plan;
      const binding = {
        scope,
        snapshotHash: plan.snapshotHash,
        readbackPlaybackId: plan.readbackPlaybackId,
        mediaEpoch: 1,
      };
      const session = {
        voiceSessionId: evidenceReadback.binding.sessionId,
        callId: scope.callId,
        sessionVersion: 6,
        inputEpoch: 1,
        lastResolvedInputEpoch: 1,
        pendingInput: false,
        providerAccountId: "provider",
        leaseEpoch: 1,
        lastAppliedControlSequence: 3,
      };
      const common = {
        voiceSessionId: session.voiceSessionId,
        legId: scope.legId,
        source: "voice_pbx_recording",
        inputEpoch: 1,
        mediaEpoch: 1,
        providerAccountId: "provider",
        leaseEpoch: 1,
      };
      const recordingWindow = {
        timingSource: "provider",
        timingPrecision: "exact",
      };
      const captureBinding = {
        captureId: capture.captureId,
        captureStartedAt: capture.utcStart,
      };
      const events = [
        {
          ...common,
          sequence: 1,
          eventId: "disclosure",
          sourceEventId:
            scenario === "legacy-marker"
              ? "fixture-legacy"
              : "asterisk-recording-disclosure:marker",
          eventType: "recording_disclosure_completed",
          payload: {
            ...captureBinding,
            outcome: "completed",
            completionSource: "provider_playback",
            captureId:
              scenario === "wrong-capture" ? randomUUID() : capture.captureId,
            captureStartedAt:
              scenario === "wrong-origin" ? capture.utcEnd : capture.utcStart,
            recordingWindow: { ...recordingWindow, startMs: 20, endMs: 50 },
          },
        },
        {
          ...common,
          sequence: 2,
          eventId: "played",
          sourceEventId: "asterisk-booking-readback:marker",
          eventType: "playback_completed",
          payload: {
            ...captureBinding,
            readbackPlaybackId: plan.readbackPlaybackId,
            readbackScriptHash: plan.readbackScriptHash,
            audioVersion: evidenceReadback.audioSha256,
            completionSource: "provider_playback",
            outcome: "completed",
            recordingWindow: { ...recordingWindow, startMs: 130, endMs: 150 },
          },
        },
        {
          ...common,
          sequence: 3,
          eventId: "answer",
          sourceEventId: "asterisk-dtmf:answer",
          eventType: "dtmf",
          payload: {
            captureId: capture.captureId,
            readbackPlaybackId: plan.readbackPlaybackId,
            snapshotHash: plan.snapshotHash,
            recordedThroughMs: 300,
            replay: false,
            digit: "1",
            expectedDigit: "1",
            timingSource: "provider",
          },
        },
      ];
      const repository = {
        findSessionById: async () => session,
        findActiveCreateIntent: async () => ({
          intentId: "intent",
          currentDraftVersion: 1,
          action: "create_owned_order",
        }),
        findActiveSessionConfirmation: async () => ({
          voiceSessionId: session.voiceSessionId,
          leaseEpoch: 1,
          mediaEpoch: 1,
          snapshotHash: plan.snapshotHash,
          readbackPlaybackId: plan.readbackPlaybackId,
          expiresAt: plan.expiresAt,
          state: "readback_playing",
          controlSequence: scenario === "after-plan" ? 0 : 1,
          evidence: {
            readbackScriptHash: plan.readbackScriptHash,
            controlSequence: scenario === "after-plan" ? 0 : 1,
          },
        }),
        findActiveConfirmation: async () => ({
          voiceSessionId: session.voiceSessionId,
          leaseEpoch: 1,
          mediaEpoch: 1,
          snapshotHash: plan.snapshotHash,
          readbackPlaybackId: plan.readbackPlaybackId,
          expiresAt: plan.expiresAt,
          state: "readback_playing",
          controlSequence: scenario === "after-plan" ? 0 : 1,
          evidence: {
            readbackScriptHash: plan.readbackScriptHash,
            controlSequence: scenario === "after-plan" ? 0 : 1,
          },
        }),
        listSessionEvents: async () => events,
      };
      const service = new VoiceEvidenceService(
        {} as never,
        repository as never,
        {
          resolve: async () => ({
            voiceSessionId: session.voiceSessionId,
            binding,
            policyVersion: "approved-v1",
          }),
        },
      );
      const result = await service.resolveRecordingConfirmation(
        "Bearer scoped-recording",
        binding,
      );
      if (scenario === "verified")
        expect(result).toMatchObject({
          disclosure: { startMs: 20, endMs: 50 },
          confirmation: { recordedThroughMs: 300, eventId: "answer" },
        });
      else expect(result).toBeNull();
    },
  );

  it.each([
    "normal",
    "lost-ack",
    "missing-receipt",
    "already-completed",
    "seal-failure",
    "pending-to-success",
    "pending-id-changed",
  ] as const)(
    "seals exact paired coverage, verifies confirmation and only returns a durable receipt (%s)",
    async (scenario) => {
      const { evidenceReadback, capture } = fixtureAudio();
      const completed: PbxBookingReceipt = {
        commandId: "one-command",
        orderId: "order",
        status: "succeeded",
        resultVersion: 2,
      };
      const trace: string[] = [];
      const scope = {
        brandId: "brand",
        callId: "call",
        recordingId: "approved-recording",
        legId: evidenceReadback.completed.carrierLegId,
      };
      const manifest = {
        objectKey: "immutable",
        objectVersion: "2",
        checksum: "a".repeat(64),
        byteLength: 12,
        durableAt: new Date().toISOString(),
      };
      const signal = new AbortController().signal;
      const sealConfirmedCheckpoint = vi.fn(async () => {
        trace.push("seal");
        if (scenario === "seal-failure")
          throw new Error("confirmation recording does not cover the answer");
        return manifest;
      });
      const readPbxBookingReceipt = vi
        .fn()
        .mockImplementationOnce(async () => {
          trace.push("read");
          return scenario === "already-completed" ? completed : null;
        })
        .mockImplementationOnce(async () => {
          trace.push("read");
          if (scenario.startsWith("pending-")) {
            return {
              ...completed,
              status: "pending",
              orderId: null,
              resultVersion: 1,
            };
          }
          return scenario === "missing-receipt" ? null : completed;
        })
        .mockImplementation(async () => {
          trace.push("read");
          return scenario === "pending-id-changed"
            ? { ...completed, commandId: "wrong-command" }
            : completed;
        });
      const ledger = { resolve: vi.fn(async () => null) };
      const api = {
        issueCapability: vi.fn().mockResolvedValue({ token: "bound" }),
        recordPbxBookingReadback: vi.fn(async () => {
          trace.push("evidence");
          return {} as never;
        }),
        createRecordingCheckpoint: vi.fn(async () => {
          trace.push("checkpoint");
          return "checkpoint";
        }),
        acceptPbxBookingConfirmation: vi.fn(async () => {
          trace.push("accept");
          return {
            confirmationId: evidenceReadback.plan.confirmationId,
            checkpointId: "checkpoint",
          };
        }),
        submitPbxBookingCommand: vi.fn(async () => {
          trace.push("submit");
          if (scenario === "lost-ack" || scenario === "missing-receipt")
            throw new Error("acknowledgement lost");
          return { ...completed, orderId: "unverified-response" };
        }),
        readPbxBookingReceipt,
      };
      const complete = createPbxBookingCompleter(
        {
          bookingRecordingScope: () => scope,
          readActivePairedRecording: async () => capture,
        },
        api,
        { sealConfirmedCheckpoint },
        ledger,
      );
      const result = complete(evidenceReadback, signal);
      if (
        scenario === "missing-receipt" ||
        scenario === "seal-failure" ||
        scenario === "pending-id-changed"
      )
        await expect(result).rejects.toThrow();
      else await expect(result).resolves.toEqual(completed);
      if (scenario === "already-completed") {
        expect(trace).toEqual(["read"]);
      } else if (scenario === "seal-failure") {
        expect(trace).toEqual(["read", "evidence", "seal"]);
      } else {
        expect(trace).toEqual([
          "read",
          "evidence",
          "seal",
          "checkpoint",
          "accept",
          "submit",
          "read",
          ...(scenario.startsWith("pending-") ? ["read"] : []),
        ]);
        expect(sealConfirmedCheckpoint).toHaveBeenCalledWith(
          evidenceReadback.binding.sessionId,
          ledger,
          "Bearer bound",
          {
            scope,
            readbackPlaybackId: evidenceReadback.plan.readbackPlaybackId,
            snapshotHash: evidenceReadback.plan.snapshotHash,
            mediaEpoch: 1,
          },
          300,
          signal,
        );
        expect(api.submitPbxBookingCommand).toHaveBeenCalledOnce();
      }
    },
  );

  it("requires both manifest tracks to reach the matched PBX answer", () => {
    const scope = {
      brandId: "brand",
      callId: "call",
      recordingId: "rec",
      legId: "leg",
    };
    const playback = {
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "rb-1",
      mediaEpoch: 1,
    };
    const timing = {
      timingSource: "provider",
      timingPrecision: "exact",
    } as const;
    const receipt: RecordedConfirmationReceipt = {
      scope,
      ...playback,
      disclosure: { ...timing, startMs: 10, endMs: 50 },
      corrections: [],
      readback: {
        ...timing,
        startMs: 130,
        endMs: 150,
        completedEventId: "marker-1",
        outcome: "completed",
        completionSource: "provider_playback",
        sequence: 7,
      },
      confirmation: {
        ...playback,
        method: "dtmf",
        eventId: "answer-1",
        sequence: 8,
        digit: "1",
        expectedDigit: "1",
        timingSource: "provider",
        timingPrecision: "event_order",
        recordedThroughMs: 300,
      },
    };
    const origin = Date.now();
    const manifest = (inboundEnd: number): RecordingManifest => ({
      schemaVersion: 1,
      scope,
      startMs: 0,
      endMs: 300,
      segments: (["inbound", "outbound"] as const).map((channel) => {
        const endMs = channel === "inbound" ? inboundEnd : 300;
        return {
          ...scope,
          channel,
          startMs: 0,
          endMs,
          utcStart: new Date(origin).toISOString(),
          utcEnd: new Date(origin + endMs).toISOString(),
          objectKey: channel,
          objectVersion: "v1",
          checksum: "f".repeat(64),
          byteLength: endMs * 16,
          durableAt: new Date(origin + 1_000).toISOString(),
        };
      }),
    });
    expect(() =>
      assertConfirmationCoverage(manifest(300), receipt, {
        scope,
        ...playback,
      }),
    ).not.toThrow();
    expect(() =>
      assertConfirmationCoverage(manifest(280), receipt, {
        scope,
        ...playback,
      }),
    ).toThrow();
  });

  it.each(["wrong-direction", "outside", "duplicate", "foreign", "short"])(
    "rejects a capture that does not contain one matching outbound waveform followed by the answer (%s)",
    (scenario) => {
      const { evidenceReadback, capture } = fixtureAudio(scenario);
      expect(
        bindBookingReadbackToCapture(evidenceReadback, capture),
      ).toBeUndefined();
    },
  );

  it.each([
    "applied",
    "foreign-leg",
    "changed-version",
    "conflict",
    "late-tone",
    "spoofed-replay",
  ] as const)(
    "publishes real waveform evidence to the scoped API and applies both events atomically (%s)",
    async (scenario) => {
      const { evidenceReadback, capture, origin } = fixtureAudio();
      const binding = evidenceReadback.binding;
      const canonical = bindBookingReadbackToCapture(
        evidenceReadback,
        capture,
      )!;
      expect(canonical).toMatchObject({
        readbackStartMs: 130,
        readbackEndMs: 150,
        recordedThroughMs: 300,
      });
      type StoredEvent = RecordControlEventCommand & { eventId: string };
      let durable: StoredEvent[] = [];
      let state = {
        ...binding,
        voiceSessionId: binding.sessionId,
        providerAccountId: "provider",
        providerCallId: capture.carrierChannelId,
        controlOwner: "ai",
        dialogState: "collecting",
        confirmationState: "readback_playing",
        pendingInput: false,
        lastResolvedInputEpoch: binding.inputEpoch,
        lastAppliedControlSequence: binding.controlSequence,
        sessionVersion:
          binding.sessionVersion + (scenario === "changed-version" ? 1 : 0),
      };
      const sessions = new VoiceSessionService({
        withTransaction: async (
          operation: (tx: object) => Promise<unknown>,
        ) => {
          const oldState = state;
          const oldEvents = durable.slice();
          try {
            return await operation({});
          } catch (error) {
            state = oldState;
            durable = oldEvents;
            throw error;
          }
        },
        findSessionById: async () => ({ ...state }),
        findAppliedMediaEpoch: async () => binding.mediaEpoch,
        findControlEventsAfter: async () => [],
        casUpdateSessionControl: async (
          _session: string,
          expected: number,
          patch: { lastAppliedControlSequence: number },
        ) => {
          if (expected !== state.sessionVersion) return null;
          state = { ...state, ...patch, sessionVersion: expected + 1 };
          return { ...state };
        },
        insertControlEvent: async (event: RecordControlEventCommand) => {
          if (event.eventType === "dtmf" && scenario === "conflict")
            throw new Error("stored confirmation conflict");
          const previous = durable.find(
            (record) => record.sequence === event.sequence,
          );
          if (previous) return { event: previous, deduped: true };
          const current = { ...event, eventId: randomUUID() };
          durable.push(current);
          return { event: current, deduped: false };
        },
      } as unknown as VoiceSessionRepository);
      const controller = Object.assign(
        Object.create(VoiceBookingController.prototype),
        {
          voiceCapabilityGuard: {
            authenticate: async () => ({
              ...binding,
              voiceSessionId: binding.sessionId,
              servicePrincipalId: "recorder",
              scopes: ["session_execute"],
            }),
          },
          voiceBookingRepository: {
            findSessionById: async () => state,
            findConfirmationById: async () => ({
              ...binding,
              ...evidenceReadback.plan,
              voiceSessionId: binding.sessionId,
              state: "readback_playing",
              evidence: {
                sessionVersion: binding.sessionVersion,
                readbackScriptHash: evidenceReadback.plan.readbackScriptHash,
                preparedAt: new Date(origin - 20).toISOString(),
              },
            }),
            resolvePbxRecordingLeg: async () =>
              scenario === "foreign-leg"
                ? randomUUID()
                : canonical.carrierLegId,
          },
          voiceSessionService: sessions,
        },
      ) as VoiceBookingController;
      const identity = {
        actorType: "system",
        principalId: "recorder",
        scopes: ["voice:capability:issue"],
      };
      const post = (body: unknown) =>
        controller.recordPbxBookingReadback(
          binding.sessionId,
          identity as never,
          "Bearer booking",
          body,
        );
      const api = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (url, init) => {
            const request = new Request(url, init);
            if (request.url.endsWith("/capabilities"))
              return Response.json({ data: { token: "booking" } });
            expect(request.url).toContain(
              `/sessions/${binding.sessionId}/pbx-booking-readback-evidence`,
            );
            expect(request.headers.get("authorization")).toBe(
              "Bearer workload",
            );
            expect(request.headers.get("x-drts-voice-capability")).toBe(
              "Bearer booking",
            );
            return Response.json(await post(await request.json()));
          },
        },
        { getToken: async () => "workload" },
      );
      const carrier = { readActivePairedRecording: vi.fn(async () => capture) };
      const publish = createPbxBookingReadbackEvidencePublisher(carrier, api);
      if (scenario === "late-tone") {
        await expect(
          post({
            ...canonical,
            answer: { ...canonical.answer, durationMs: 101 },
          }),
        ).rejects.toThrow();
        expect(durable).toEqual([]);
      } else if (scenario === "applied" || scenario === "spoofed-replay") {
        await publish(evidenceReadback, new AbortController().signal);
        expect(
          durable.map(({ eventType, sequence }) => [eventType, sequence]),
        ).toEqual([
          ["playback_completed", 7],
          ["dtmf", 8],
        ]);
        expect(durable[0]?.payload).toMatchObject({
          recordingWindow: {
            startMs: 130,
            endMs: 150,
            timingSource: "provider",
            timingPrecision: "exact",
          },
        });
        if (scenario === "spoofed-replay") {
          await expect(
            post({
              ...canonical,
              answer: {
                ...canonical.answer,
                sourceEventId: `asterisk-dtmf:${"9".repeat(64)}`,
              },
            }),
          ).rejects.toThrow();
        }
        await expect(post(canonical)).resolves.toMatchObject({
          data: { deduped: true, appliedThroughSequence: 8 },
        });
        expect(durable).toHaveLength(2);
      } else {
        await expect(
          publish(evidenceReadback, new AbortController().signal),
        ).rejects.toThrow();
        expect(durable).toEqual([]);
        expect(state.lastAppliedControlSequence).toBe(6);
      }
    },
  );
});

describe("UV-NATIVE-003 composed native status authority & intra-utterance pause reconciliation (R1/R2)", () => {
  const LOUD_FRAME = new Uint8Array(160).fill(0x00);
  const QUIET_FRAME = new Uint8Array(160).fill(0xff);

  class InMemoryDuplexTransport implements NativeVoiceTransportLike {
    private readonly listeners = new Map<
      "open" | "message" | "close" | "error",
      Array<(event: NativeVoiceTransportEvent) => void>
    >();
    send(): void {}
    close(): void {}
    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event: NativeVoiceTransportEvent) => void,
    ): void {
      const existing = this.listeners.get(type) ?? [];
      this.listeners.set(type, [...existing, listener]);
    }
    fire(
      type: "open" | "message" | "close" | "error",
      payload: NativeVoiceTransportEvent = {},
    ): void {
      for (const listener of this.listeners.get(type) ?? []) listener(payload);
    }
    serverEvent(event: unknown): void {
      this.fire("message", { data: JSON.stringify(event) });
    }
  }

  function makeCarrierWav(frameCount = 1): Uint8Array {
    const pcmBytes = frameCount * 160 * 2;
    const wav = Buffer.alloc(44 + pcmBytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + pcmBytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24);
    wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(pcmBytes, 40);
    for (let index = 0; index < frameCount; index += 1) {
      wav.writeInt16LE(7_000, 44 + index * 320);
    }
    return wav;
  }

  function buildComposedRouteFixture(
    options: {
      tool?: "list_bookings" | "prepare_booking";
      statusText?: string;
      receipt?: PbxBookingReceipt | null;
      sessionOverride?: Partial<{
        voiceSessionId: string;
        inputEpoch: number;
        sessionVersion: number;
        pendingInput: boolean;
      }>;
      renderDelay?: ReturnType<typeof deferred<Uint8Array>>;
      wavFrames?: number;
      holdXoff?: boolean;
      useRealCoordinator?: boolean;
      customBegin?: NativeDialogueInputStarter;
    } = {},
  ) {
    const tool = options.tool ?? "list_bookings";
    const defaultArgsForTool = (t: string) =>
      t === "prepare_booking"
        ? {
            pickup_location_ref: "loc-1",
            dropoff_location_ref: "loc-2",
            timing: { mode: "on_demand" as const },
            passenger_count: 1,
          }
        : t === "present_confirmation"
          ? { proposal_ref: "prop-1" }
          : {};
    const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const resourceScopeId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const binding = {
      voiceSessionId: sessionId,
      resourceScopeId,
      providerAccountId: "carrier-provider",
      routeProfileVersion: 4,
      leaseEpoch: 2,
      sessionVersion: 1,
    };
    let currentInputEpoch = 0;
    let pendingInput = false;
    let lastAppliedControlSequence = 0;

    const api = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: binding.voiceSessionId,
          resourceScopeId: binding.resourceScopeId,
          routeProfileVersion: binding.routeProfileVersion,
          leaseEpoch: binding.leaseEpoch,
          sessionVersion: binding.sessionVersion,
          controlOwner: "ai",
          dialogState: "dialogue",
          inputEpoch: currentInputEpoch,
          pendingInput,
          ...options.sessionOverride,
        },
      })),
      issueCapability: vi.fn(async () => ({
        token: "scoped-capability",
        tokenType: "Bearer",
        expiresIn: 120,
      })),
      getDialogueSnapshotRestoration: vi.fn(async () => ({
        session: {
          ...binding,
          inputEpoch: currentInputEpoch,
          pendingInput,
          lastAppliedControlSequence,
        },
        snapshot: null,
      })),
      recordControlEvent: vi.fn(
        async (_id: string, _token: string, command: { sequence: number }) => {
          binding.sessionVersion += 1;
          currentInputEpoch += 1;
          pendingInput = true;
          lastAppliedControlSequence = command.sequence;
          return {
            deduped: false,
            applied: true,
            gap: false,
            appliedThroughSequence: command.sequence,
            session: {
              voiceSessionId: binding.voiceSessionId,
              sessionVersion: binding.sessionVersion,
              inputEpoch: currentInputEpoch,
              pendingInput,
            },
          };
        },
      ),
      resolveInput: vi.fn(
        async (
          _id: string,
          _token: string,
          command: { expectedSessionVersion: number; inputEpoch: number },
        ) => {
          binding.sessionVersion = command.expectedSessionVersion + 1;
          pendingInput = false;
          return {
            session: {
              ...binding,
              inputEpoch: command.inputEpoch,
              pendingInput,
            },
          };
        },
      ),
      persistDialogueSnapshot: vi.fn(
        async (
          _id: string,
          _token: string,
          command: {
            expectedSessionVersion: number;
            inputEpoch: number;
            mediaEpoch: number;
            turnId: string;
            content: unknown;
          },
        ) => ({
          snapshot: {
            snapshotId: `snap-${command.turnId}`,
            voiceSessionId: binding.voiceSessionId,
            sessionVersion: command.expectedSessionVersion,
            inputEpoch: command.inputEpoch,
            mediaEpoch: command.mediaEpoch,
            turnId: command.turnId,
            content: command.content,
            createdAt: new Date().toISOString(),
            retentionExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
          deduped: false,
        }),
      ),
      executeToolCall: vi.fn(async () => ({
        tool,
        outcome: "ok",
        data:
          tool === "list_bookings"
            ? {
                bookings: [
                  {
                    booking_ref: "bound-order-1",
                    dispatch_announcement:
                      options.statusText ?? "司機已接單，預計 7 分鐘到達",
                  },
                ],
              }
            : { proposal_ref: "prop-1", authoritative_readback: "請確認" },
        correlation_ref: "exec-1",
      })),
      readPbxBookingReceipt: vi.fn(async () =>
        options.receipt === undefined
          ? {
              commandId: "receipt-cmd-1",
              status: "succeeded" as const,
              orderId: "bound-order-1",
              resultVersion: 2,
            }
          : options.receipt,
      ),
      resolveDialogueSnapshotOutcome: vi.fn(),
    };

    const render = vi.fn(
      async (
        _request: { sessionId: string; text: string },
        signal: AbortSignal,
      ) => {
        if (options.renderDelay) {
          return await new Promise<Uint8Array>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            const onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
            void options.renderDelay!.promise.then((wav) => {
              signal.removeEventListener("abort", onAbort);
              resolve(wav);
            }, reject);
          });
        }
        return makeCarrierWav(options.wavFrames ?? 1);
      },
    );

    const authority =
      tool === "list_bookings"
        ? createNativeBookingStatusAuthority(api as never, render)
        : createNativeBookingEligibilityAuthority(api as never, render);

    const coordinator = new VoiceCallTurnCoordinator(
      () =>
        ({
          mode: "live",
          profileVersion: "uv-native-003-test",
          propose: async () => ({
            intent: tool === "list_bookings" ? "status" : "book",
            text: "",
            slots: [],
            tools: [{ name: tool, args: defaultArgsForTool(tool) }],
            usage: { inputTokens: null, outputTokens: null },
            terminal: "tool_required" as const,
          }),
        }) as never,
      undefined,
      undefined,
      true,
      api as never,
    );
    const realStarter = createNativeDialogueInputStarter(
      { resolve: async () => binding },
      coordinator,
    );
    const beginSpy = vi.fn(
      async (sid: string, occurredAt: string, signal: AbortSignal) => {
        if (options.customBegin) {
          return options.customBegin(sid, occurredAt, signal);
        }
        return realStarter(sid, occurredAt, signal);
      },
    );

    const transport = new InMemoryDuplexTransport();
    const sent: Uint8Array[] = [];
    const discarded: Uint8Array[] = [];
    const queued: Array<{
      bytes: Uint8Array;
      onTransmitted?: () => void;
      onDiscarded?: () => void;
    }> = [];
    const flush = vi.fn(() => {
      for (const entry of queued.splice(0, queued.length)) {
        discarded.push(entry.bytes);
        entry.onDiscarded?.();
      }
    });
    const observedRequests: Array<Parameters<typeof authority>[0]> = [];

    const route = new NativeVoiceCallRoute({
      sessionId,
      scopeId: resourceScopeId,
      principalId: "native-principal",
      outputSampleRateHz: 8_000,
      pbx: {
        flush,
        sendAudio(_id, bytes, onTransmitted, onDiscarded) {
          if (options.holdXoff) {
            queued.push({
              bytes,
              ...(onTransmitted ? { onTransmitted } : {}),
              ...(onDiscarded ? { onDiscarded } : {}),
            });
            return "queued";
          }
          sent.push(bytes);
          onTransmitted?.();
          return undefined;
        },
      },
      beginDialogueInput: beginSpy,
      outputAuthority: async (request, signal) => {
        observedRequests.push(request);
        return authority(request, signal);
      },
      createDuplexSession: (fence) => {
        const duplex = new OpenAiRealtimeDuplexSession(
          () => transport,
          "wss://fixture.invalid",
          "fixture-token",
          DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
          { fence },
        );
        duplex.configureInputTranscription("fixture-transcriber");
        return duplex;
      },
    });

    const ready = async () => {
      transport.fire("open");
      await Promise.resolve();
      transport.serverEvent({
        type: "session.created",
        event_id: "evt-session-created",
        session: { type: "realtime", id: "provider-session-1" },
      });
    };

    const proposeAndComplete = (
      responseId: string,
      proposedTool = tool,
      callId = `call-${responseId}`,
    ) => {
      transport.serverEvent({
        type: "response.created",
        event_id: `evt-resp-start-${responseId}`,
        response: { id: responseId, status: "in_progress" },
      });
      transport.serverEvent({
        type: "response.function_call_arguments.done",
        event_id: `evt-tool-${responseId}`,
        response_id: responseId,
        item_id: `item-tool-${responseId}`,
        output_index: 0,
        call_id: callId,
        name: proposedTool,
        arguments: JSON.stringify(defaultArgsForTool(proposedTool)),
      });
      transport.serverEvent({
        type: "response.done",
        event_id: `evt-resp-done-${responseId}`,
        response: { id: responseId, status: "completed", output: [] },
      });
    };

    return {
      sessionId,
      binding,
      api,
      render,
      beginSpy,
      transport,
      sent,
      discarded,
      queued,
      flush,
      observedRequests,
      route,
      ready,
      proposeAndComplete,
    };
  }

  it("R1: delivers authoritative dispatch/ETA through real coordinator + route + status authority", async () => {
    const f = buildComposedRouteFixture({
      tool: "list_bookings",
      statusText: "司機已接單，預計 7 分鐘到達",
    });
    try {
      await f.ready();
      f.route.handleInboundAudio(LOUD_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-start-1",
        item_id: "status-item-1",
        audio_start_ms: 0,
      });
      f.route.handleInboundAudio(QUIET_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_stopped",
        event_id: "evt-stop-1",
        item_id: "status-item-1",
        audio_end_ms: 120,
      });
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-transcript-1",
        item_id: "status-item-1",
        content_index: 0,
        transcript: "請查詢目前叫車狀態",
      });
      f.proposeAndComplete("resp-status-1");

      await vi.waitFor(() => expect(f.sent).toHaveLength(1));
      expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
      expect(f.observedRequests).toHaveLength(1);
      expect(f.observedRequests[0]?.verifiedInput).toEqual({
        sessionId: f.sessionId,
        inputEpoch: 1,
        mediaEpoch: 0,
        sessionVersion: f.binding.sessionVersion,
      });
      expect(f.render).toHaveBeenCalledExactlyOnceWith(
        { sessionId: f.sessionId, text: "司機已接單，預計 7 分鐘到達" },
        expect.any(AbortSignal),
      );
      expect(f.api.readPbxBookingReceipt).not.toHaveBeenCalled();
    } finally {
      f.route.close();
    }
  });

  it.each([
    [
      "matching-receipt",
      {
        commandId: "c1",
        status: "succeeded" as const,
        orderId: "bound-order-1",
        resultVersion: 2,
      },
      "已受理，正在找車",
    ],
    ["absent-receipt", null, "正在找車"],
    [
      "pending-receipt",
      {
        commandId: "c1",
        status: "pending" as const,
        orderId: null,
        resultVersion: 1,
      },
      "正在找車",
    ],
    [
      "foreign-receipt",
      {
        commandId: "c1",
        status: "succeeded" as const,
        orderId: "other-order",
        resultVersion: 2,
      },
      "正在找車",
    ],
  ] as const)(
    "R1: composed status route enforces durable receipt before saying accepted (%s)",
    async (_scenario, receipt, expectedText) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        statusText: "已受理，正在找車",
        receipt,
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-r",
          item_id: "status-receipt-item",
          audio_start_ms: 0,
        });
        f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-stop-r",
          item_id: "status-receipt-item",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-tx-r",
          item_id: "status-receipt-item",
          content_index: 0,
          transcript: "請問叫車受理了嗎",
        });
        f.proposeAndComplete("resp-receipt");

        await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        expect(f.api.readPbxBookingReceipt).toHaveBeenCalledOnce();
        expect(f.render).toHaveBeenCalledExactlyOnceWith(
          { sessionId: f.sessionId, text: expectedText },
          expect.any(AbortSignal),
        );
      } finally {
        f.route.close();
      }
    },
  );

  it.each([
    [
      "foreign-session",
      { voiceSessionId: "cccccccc-cccc-cccc-cccc-cccccccccccc" },
    ],
    ["stale-epoch", { inputEpoch: 99 }],
    ["stale-version", { sessionVersion: 99 }],
    ["pending-input", { pendingInput: true }],
  ] as const)(
    "R1: composed status route withholds audio on %s session mismatch",
    async (_scenario, sessionOverride) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        sessionOverride,
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-s",
          item_id: "status-stale-item",
          audio_start_ms: 0,
        });
        f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-stop-s",
          item_id: "status-stale-item",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-tx-s",
          item_id: "status-stale-item",
          content_index: 0,
          transcript: "查狀態",
        });
        f.proposeAndComplete("resp-stale");

        await vi.waitFor(() => expect(f.observedRequests).toHaveLength(1));
        await vi.waitFor(() => expect(f.api.getSession).toHaveBeenCalledOnce());
        expect(f.render).not.toHaveBeenCalled();
        expect(f.sent).toHaveLength(0);
      } finally {
        f.route.close();
      }
    },
  );

  it.each(["during-render", "during-xoff-playback"] as const)(
    "R1: barge-in during a status read flushes PBX immediately and invalidates the turn (%s)",
    async (phase) => {
      const renderDelay =
        phase === "during-render" ? deferred<Uint8Array>() : undefined;
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        ...(renderDelay ? { renderDelay } : {}),
        ...(phase === "during-xoff-playback"
          ? { holdXoff: true, wavFrames: 2 }
          : {}),
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-b",
          item_id: "status-barge-item",
          audio_start_ms: 0,
        });
        f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-stop-b",
          item_id: "status-barge-item",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-tx-b",
          item_id: "status-barge-item",
          content_index: 0,
          transcript: "查詢訂單",
        });
        f.proposeAndComplete("resp-barge");

        if (phase === "during-render") {
          await vi.waitFor(() => expect(f.render).toHaveBeenCalledOnce());
        } else {
          await vi.waitFor(() => expect(f.queued).toHaveLength(1));
        }

        const flushesBefore = f.flush.mock.calls.length;
        f.route.handleInboundAudio(LOUD_FRAME);
        expect(f.flush.mock.calls.length).toBeGreaterThan(flushesBefore);
        await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(2));

        if (renderDelay) {
          renderDelay.resolve(makeCarrierWav(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(f.sent).toHaveLength(0);
        if (phase === "during-xoff-playback") {
          expect(f.discarded).toHaveLength(1);
        }
      } finally {
        renderDelay?.resolve(makeCarrierWav(1));
        f.route.close();
      }
    },
  );

  it.each([
    ["single-pause-after-start", "list_bookings"],
    ["multiple-pauses-after-start", "prepare_booking"],
    ["pause-before-start", "list_bookings"],
  ] as const)(
    "R2: retains the active provider input item across intra-utterance quiet gaps (%s, %s)",
    async (pattern, tool) => {
      const f = buildComposedRouteFixture({ tool });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        if (pattern === "pause-before-start") {
          f.route.handleInboundAudio(QUIET_FRAME);
          f.route.handleInboundAudio(LOUD_FRAME);
        }
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-p",
          item_id: "pause-item-1",
          audio_start_ms: 0,
        });
        await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(1));

        const gapCount =
          pattern === "multiple-pauses-after-start"
            ? 5
            : pattern === "single-pause-after-start"
              ? 1
              : 0;
        for (let gap = 0; gap < gapCount; gap += 1) {
          f.route.handleInboundAudio(QUIET_FRAME);
          f.route.handleInboundAudio(LOUD_FRAME);
        }

        f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-stop-p",
          item_id: "pause-item-1",
          audio_end_ms: 240,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-tx-p",
          item_id: "pause-item-1",
          content_index: 0,
          transcript:
            tool === "list_bookings"
              ? "請問…目前司機到了嗎"
              : "我要從…台北車站…去板橋",
        });
        f.proposeAndComplete("resp-pause");

        await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        expect(f.beginSpy).toHaveBeenCalledTimes(1);
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(f.observedRequests[0]?.verifiedInput).toMatchObject({
          sessionId: f.sessionId,
          inputEpoch: 1,
        });
      } finally {
        f.route.close();
      }
    },
  );

  it.each(["after-stop", "overlapping-stop-race"] as const)(
    "R2: transitions cleanly to a genuine second provider item and rejects late first-item transcript (%s)",
    async (mode) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        statusText: "司機已接單，預計 5 分鐘到達",
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-1",
          item_id: "item-1",
          audio_start_ms: 0,
        });
        await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(1));
        f.route.handleInboundAudio(QUIET_FRAME);

        if (mode === "after-stop") {
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: "evt-stop-1",
            item_id: "item-1",
            audio_end_ms: 100,
          });
          f.route.handleInboundAudio(LOUD_FRAME);
        } else {
          // Caller resumes loudly before network delivers speech_stopped(item-1)
          f.route.handleInboundAudio(LOUD_FRAME);
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: "evt-stop-1",
            item_id: "item-1",
            audio_end_ms: 100,
          });
        }

        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-start-2",
          item_id: "item-2",
          audio_start_ms: 420,
        });
        await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(2));

        // Delayed transcript for item-1 must be ignored and never relabeled as item-2.
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-late-1",
          item_id: "item-1",
          content_index: 0,
          transcript: "舊的查詢",
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(f.api.persistDialogueSnapshot).not.toHaveBeenCalled();

        f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-stop-2",
          item_id: "item-2",
          audio_end_ms: 600,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-tx-2",
          item_id: "item-2",
          content_index: 0,
          transcript: "改查最新狀態",
        });
        f.proposeAndComplete("resp-item-2");

        await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(f.observedRequests[0]?.verifiedInput).toMatchObject({
          sessionId: f.sessionId,
          inputEpoch: 2,
        });
      } finally {
        f.route.close();
      }
    },
  );

  it("R2: rejects premature, duplicate, and echo-driven provider transcripts", async () => {
    const f = buildComposedRouteFixture({
      tool: "prepare_booking",
    });
    try {
      await f.ready();
      f.route.handleInboundAudio(LOUD_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-start-dup",
        item_id: "item-dup",
        audio_start_ms: 0,
      });
      await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(1));

      // Short intra-utterance pause followed by quiet before stop.
      f.route.handleInboundAudio(QUIET_FRAME);
      f.route.handleInboundAudio(LOUD_FRAME);
      f.route.handleInboundAudio(QUIET_FRAME);

      // Premature transcript before input_speech_stopped must be ignored.
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-early-dup",
        item_id: "item-dup",
        content_index: 0,
        transcript: "太早到的逐字稿",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.api.persistDialogueSnapshot).not.toHaveBeenCalled();

      f.transport.serverEvent({
        type: "input_audio_buffer.speech_stopped",
        event_id: "evt-stop-dup",
        item_id: "item-dup",
        audio_end_ms: 200,
      });
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-final-dup-1",
        item_id: "item-dup",
        content_index: 0,
        transcript: "請檢查叫車資格",
      });
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-final-dup-2",
        item_id: "item-dup",
        content_index: 0,
        transcript: "重複送出的逐字稿",
      });
      await vi.waitFor(() =>
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce(),
      );

      // Unsolicited / echo provider item without new local non-echo speech must not open a turn.
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-echo-start",
        item_id: "item-echo",
        audio_start_ms: 500,
      });
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_stopped",
        event_id: "evt-echo-stop",
        item_id: "item-echo",
        audio_end_ms: 600,
      });
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-echo-tx",
        item_id: "item-echo",
        content_index: 0,
        transcript: "回音觸發的假輸入",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.beginSpy).toHaveBeenCalledTimes(1);
      expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
    } finally {
      f.route.close();
    }
  });

  it("R2: barge-in while a protected status output is awaiting its snapshot cancels the output and durably opens a new input turn", async () => {
    const pendingSnapshot = deferred<{
      sessionId: string;
      inputEpoch: number;
      mediaEpoch: number;
      sessionVersion: number;
    }>();
    const submit = vi.fn(async () => pendingSnapshot.promise);
    const customBegin = vi.fn<NativeDialogueInputStarter>(async () => submit);
    const f = buildComposedRouteFixture({
      tool: "list_bookings",
      customBegin,
    });
    try {
      await f.ready();
      f.route.handleInboundAudio(LOUD_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-start-await",
        item_id: "item-await",
        audio_start_ms: 0,
      });
      f.route.handleInboundAudio(QUIET_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_stopped",
        event_id: "evt-stop-await",
        item_id: "item-await",
        audio_end_ms: 100,
      });
      f.proposeAndComplete("resp-await");
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-tx-await",
        item_id: "item-await",
        content_index: 0,
        transcript: "查詢狀態",
      });
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(f.observedRequests).toHaveLength(0);

      // Caller barges in before snapshot resolves.
      const flushesBefore = f.flush.mock.calls.length;
      f.route.handleInboundAudio(LOUD_FRAME);
      expect(f.flush.mock.calls.length).toBeGreaterThan(flushesBefore);
      await vi.waitFor(() => expect(customBegin).toHaveBeenCalledTimes(2));

      // Resolving the superseded snapshot must never reach the authority.
      pendingSnapshot.resolve({
        sessionId: f.sessionId,
        inputEpoch: 1,
        mediaEpoch: 0,
        sessionVersion: 2,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.observedRequests).toHaveLength(0);
      expect(f.sent).toHaveLength(0);
    } finally {
      pendingSnapshot.resolve({
        sessionId: f.sessionId,
        inputEpoch: 1,
        mediaEpoch: 0,
        sessionVersion: 2,
      });
      f.route.close();
    }
  });

  it.each([false, true])(
    "R3: real coordinator retains genuine second utterance across delayed provider events; startDelayedPastQuiet=%s",
    async (delayed) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        statusText: "司機已接單，預計 7 分鐘到達",
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-r3-start-1",
          item_id: "r3-first",
          audio_start_ms: 0,
        });
        await vi.waitFor(() =>
          expect(f.api.recordControlEvent).toHaveBeenCalledOnce(),
        );
        // 400ms quiet exceeds configured 300ms server_vad silence_duration_ms.
        for (let n = 0; n < 20; n += 1) f.route.handleInboundAudio(QUIET_FRAME);
        for (let n = 0; n < 5; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
        if (delayed) f.route.handleInboundAudio(QUIET_FRAME);

        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-r3-stop-1",
          item_id: "r3-first",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-r3-start-2",
          item_id: "r3-second",
          audio_start_ms: 500,
        });
        if (!delayed) f.route.handleInboundAudio(QUIET_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-r3-stop-2",
          item_id: "r3-second",
          audio_end_ms: 600,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-r3-tx-2",
          item_id: "r3-second",
          content_index: 0,
          transcript: "更正目的地為板橋車站",
        });
        f.proposeAndComplete("resp-r3-second");

        await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        expect(f.beginSpy).toHaveBeenCalledTimes(2);
        expect(f.api.recordControlEvent).toHaveBeenCalledTimes(2);
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(f.observedRequests[0]?.verifiedInput).toMatchObject({
          sessionId: f.sessionId,
          inputEpoch: 2,
          mediaEpoch: 0,
        });
      } finally {
        f.route.close();
      }
    },
  );

  it.each([false, true])(
    "R3: rejects late first-item transcript and response after newer local utterance finishes; newerLocalUtterance=%s",
    async (superseded) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        statusText: "司機已接單，預計 7 分鐘到達",
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-r3-old-start-1",
          item_id: "r3-old-first",
          audio_start_ms: 0,
        });
        await vi.waitFor(() =>
          expect(f.api.recordControlEvent).toHaveBeenCalledOnce(),
        );
        for (let n = 0; n < 20; n += 1) f.route.handleInboundAudio(QUIET_FRAME);
        if (superseded) {
          for (let n = 0; n < 5; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
          f.route.handleInboundAudio(QUIET_FRAME);
        }

        // Delayed stop/transcript/response for the first item arrive before any second start.
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-r3-old-stop-1",
          item_id: "r3-old-first",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-r3-old-tx-1",
          item_id: "r3-old-first",
          content_index: 0,
          transcript: "查詢狀態 r3-old-first",
        });
        f.proposeAndComplete("resp-r3-old-first");

        if (superseded) {
          await vi.waitFor(() =>
            expect(f.api.recordControlEvent).toHaveBeenCalledTimes(2),
          );
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(f.beginSpy).toHaveBeenCalledTimes(2);
          expect(f.api.persistDialogueSnapshot).not.toHaveBeenCalled();
          expect(f.sent).toHaveLength(0);

          // Subsequent delayed events for the second utterance must still succeed on epoch 2.
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_started",
            event_id: "evt-r3-old-start-2",
            item_id: "r3-old-second",
            audio_start_ms: 500,
          });
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: "evt-r3-old-stop-2",
            item_id: "r3-old-second",
            audio_end_ms: 600,
          });
          f.transport.serverEvent({
            type: "conversation.item.input_audio_transcription.completed",
            event_id: "evt-r3-old-tx-2",
            item_id: "r3-old-second",
            content_index: 0,
            transcript: "查詢最新狀態",
          });
          f.proposeAndComplete("resp-r3-old-second");

          await vi.waitFor(() => expect(f.sent).toHaveLength(1));
          expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
          expect(f.observedRequests[0]?.verifiedInput).toMatchObject({
            sessionId: f.sessionId,
            inputEpoch: 2,
          });
        } else {
          await vi.waitFor(() => expect(f.sent).toHaveLength(1));
          expect(f.beginSpy).toHaveBeenCalledTimes(1);
          expect(f.api.recordControlEvent).toHaveBeenCalledTimes(1);
          expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        }
      } finally {
        f.route.close();
      }
    },
  );

  it.each([false, true])(
    "R3: reconciles multiple delayed utterances A -> B -> C without mis-binding superseded items; firstStartDelayed=%s",
    async (firstStartDelayed) => {
      const f = buildComposedRouteFixture({
        tool: "list_bookings",
        statusText: "司機已接單，預計 3 分鐘到達",
      });
      try {
        await f.ready();
        // Utterance A
        f.route.handleInboundAudio(LOUD_FRAME);
        if (!firstStartDelayed) {
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_started",
            event_id: "evt-multi-start-a",
            item_id: "multi-a",
            audio_start_ms: 0,
          });
        }
        await vi.waitFor(() =>
          expect(f.api.recordControlEvent).toHaveBeenCalledTimes(1),
        );

        // 400ms quiet -> Utterance B
        for (let n = 0; n < 20; n += 1) f.route.handleInboundAudio(QUIET_FRAME);
        for (let n = 0; n < 5; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
        await vi.waitFor(() =>
          expect(f.api.recordControlEvent).toHaveBeenCalledTimes(2),
        );

        // 400ms quiet -> Utterance C (with an intra-utterance 20ms pause inside C)
        for (let n = 0; n < 20; n += 1) f.route.handleInboundAudio(QUIET_FRAME);
        for (let n = 0; n < 3; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
        f.route.handleInboundAudio(QUIET_FRAME);
        for (let n = 0; n < 2; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
        f.route.handleInboundAudio(QUIET_FRAME);
        await vi.waitFor(() =>
          expect(f.api.recordControlEvent).toHaveBeenCalledTimes(3),
        );

        // Now deliver all delayed provider events in FIFO stream order.
        if (firstStartDelayed) {
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_started",
            event_id: "evt-multi-start-a",
            item_id: "multi-a",
            audio_start_ms: 0,
          });
        }
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-multi-stop-a",
          item_id: "multi-a",
          audio_end_ms: 100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-multi-tx-a",
          item_id: "multi-a",
          content_index: 0,
          transcript: "舊查詢 A",
        });
        f.proposeAndComplete("resp-multi-a");

        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-multi-start-b",
          item_id: "multi-b",
          audio_start_ms: 500,
        });
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-multi-stop-b",
          item_id: "multi-b",
          audio_end_ms: 600,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-multi-tx-b",
          item_id: "multi-b",
          content_index: 0,
          transcript: "被覆蓋的查詢 B",
        });
        f.proposeAndComplete("resp-multi-b");

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(f.api.persistDialogueSnapshot).not.toHaveBeenCalled();
        expect(f.sent).toHaveLength(0);

        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "evt-multi-start-c",
          item_id: "multi-c",
          audio_start_ms: 1_000,
        });
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "evt-multi-stop-c",
          item_id: "multi-c",
          audio_end_ms: 1_100,
        });
        f.transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "evt-multi-tx-c",
          item_id: "multi-c",
          content_index: 0,
          transcript: "最終查詢 C",
        });
        f.proposeAndComplete("resp-multi-c");

        await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        expect(f.beginSpy).toHaveBeenCalledTimes(3);
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(f.api.persistDialogueSnapshot.mock.calls[0]?.[2]).toMatchObject({
          inputEpoch: 3,
        });
        expect(f.observedRequests).toHaveLength(1);
        expect(f.observedRequests[0]?.verifiedInput).toMatchObject({
          sessionId: f.sessionId,
          inputEpoch: 3,
        });
      } finally {
        f.route.close();
      }
    },
  );

  it("R3: durably invalidates prior readback/confirmation/status reuse immediately on newer local speech before delayed provider events arrive", async () => {
    const f = buildComposedRouteFixture({
      tool: "list_bookings",
      statusText: "司機已接單，預計 6 分鐘到達",
    });
    const readbackRender = vi.fn(async () => makeCarrierWav(1));
    const readbackAuthority = createNativeBookingReadbackAuthority(
      f.api as never,
      readbackRender,
    );
    const receiptRenderer = createNativeBookingReceiptRenderer(
      f.api as never,
      readbackRender,
    );
    try {
      await f.ready();
      // Turn 1 completes and resolves inputEpoch 1 cleanly.
      f.route.handleInboundAudio(LOUD_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-inv-start-1",
        item_id: "inv-item-1",
        audio_start_ms: 0,
      });
      f.route.handleInboundAudio(QUIET_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_stopped",
        event_id: "evt-inv-stop-1",
        item_id: "inv-item-1",
        audio_end_ms: 100,
      });
      f.transport.serverEvent({
        type: "conversation.item.input_audio_transcription.completed",
        event_id: "evt-inv-tx-1",
        item_id: "inv-item-1",
        content_index: 0,
        transcript: "查詢訂單狀態",
      });
      f.proposeAndComplete("resp-inv-1");
      await vi.waitFor(() => expect(f.sent).toHaveLength(1));
      const epoch1Input = f.observedRequests[0]!.verifiedInput!;
      expect(epoch1Input.inputEpoch).toBe(1);

      // Turn 2 starts, then 400ms silence passes, then Turn 3 starts locally while Turn 2's stop is still delayed.
      f.route.handleInboundAudio(LOUD_FRAME);
      f.transport.serverEvent({
        type: "input_audio_buffer.speech_started",
        event_id: "evt-inv-start-2",
        item_id: "inv-item-2",
        audio_start_ms: 200,
      });
      await vi.waitFor(() =>
        expect(f.api.recordControlEvent).toHaveBeenCalledTimes(2),
      );
      for (let n = 0; n < 20; n += 1) f.route.handleInboundAudio(QUIET_FRAME);
      for (let n = 0; n < 5; n += 1) f.route.handleInboundAudio(LOUD_FRAME);
      f.route.handleInboundAudio(QUIET_FRAME);

      // Durable speech.started for Turn 3 must fire BEFORE delayed stop(inv-item-2) arrives.
      await vi.waitFor(() =>
        expect(f.api.recordControlEvent).toHaveBeenCalledTimes(3),
      );
      const { session } = await f.api.getSession();
      expect(session.inputEpoch).toBe(3);
      expect(session.pendingInput).toBe(true);

      // Attempting to reuse epoch 1's readback or receipt authority must fail closed immediately.
      const staleReadback = await readbackAuthority(
        {
          sessionId: f.sessionId,
          responseId: "resp-stale-readback",
          proposals: [
            {
              kind: "tool_proposal",
              responseId: "resp-stale-readback",
              itemId: "tool-rb",
              callId: "call-rb",
              proposal: {
                name: "present_confirmation",
                args: { proposal_ref: "prop-1" },
              },
            },
          ],
          verifiedInput: epoch1Input,
        },
        new AbortController().signal,
      );
      expect(staleReadback).toBeUndefined();

      const staleReceipt = await receiptRenderer(
        {
          sessionId: f.sessionId,
          resourceScopeId: f.binding.resourceScopeId,
          routeProfileVersion: f.binding.routeProfileVersion,
          leaseEpoch: f.binding.leaseEpoch,
          sessionVersion: epoch1Input.sessionVersion - 1,
          inputEpoch: epoch1Input.inputEpoch,
          draftVersion: 1,
          mediaEpoch: 0,
          controlSequence: 1,
        },
        {
          commandId: "cmd-1",
          orderId: "bound-order-1",
          status: "succeeded",
          resultVersion: 2,
        },
        new AbortController().signal,
      );
      expect(staleReceipt).toBeUndefined();
      expect(readbackRender).not.toHaveBeenCalled();
    } finally {
      f.route.close();
    }
  });

  it.each([
    ["below-vad-window", 14, 1],
    ["at-vad-window", 15, 2],
  ] as const)(
    "R3: respects provider 300ms silence_duration_ms boundary (%s: %d quiet frames)",
    async (mode, quietFrames, expectedBegins) => {
      const f = buildComposedRouteFixture({
        tool: "prepare_booking",
      });
      try {
        await f.ready();
        f.route.handleInboundAudio(LOUD_FRAME);
        f.transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: `evt-win-start-1-${mode}`,
          item_id: `win-item-1-${mode}`,
          audio_start_ms: 0,
        });
        await vi.waitFor(() => expect(f.beginSpy).toHaveBeenCalledTimes(1));
        for (let n = 0; n < quietFrames; n += 1) {
          f.route.handleInboundAudio(QUIET_FRAME);
        }
        f.route.handleInboundAudio(LOUD_FRAME);
        f.route.handleInboundAudio(QUIET_FRAME);

        if (mode === "below-vad-window") {
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: `evt-win-stop-1-${mode}`,
            item_id: `win-item-1-${mode}`,
            audio_end_ms: 320,
          });
          f.transport.serverEvent({
            type: "conversation.item.input_audio_transcription.completed",
            event_id: `evt-win-tx-1-${mode}`,
            item_id: `win-item-1-${mode}`,
            content_index: 0,
            transcript: "同一個句子中間稍微停頓",
          });
          f.proposeAndComplete(`resp-win-${mode}`);
          await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        } else {
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: `evt-win-stop-1-${mode}`,
            item_id: `win-item-1-${mode}`,
            audio_end_ms: 100,
          });
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_started",
            event_id: `evt-win-start-2-${mode}`,
            item_id: `win-item-2-${mode}`,
            audio_start_ms: 340,
          });
          f.transport.serverEvent({
            type: "input_audio_buffer.speech_stopped",
            event_id: `evt-win-stop-2-${mode}`,
            item_id: `win-item-2-${mode}`,
            audio_end_ms: 400,
          });
          f.transport.serverEvent({
            type: "conversation.item.input_audio_transcription.completed",
            event_id: `evt-win-tx-2-${mode}`,
            item_id: `win-item-2-${mode}`,
            content_index: 0,
            transcript: "這是第二句新輸入",
          });
          f.proposeAndComplete(`resp-win-${mode}`);
          await vi.waitFor(() => expect(f.sent).toHaveLength(1));
        }
        expect(f.beginSpy).toHaveBeenCalledTimes(expectedBegins);
        expect(f.api.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(f.observedRequests[0]?.verifiedInput?.inputEpoch).toBe(
          expectedBegins,
        );
      } finally {
        f.route.close();
      }
    },
  );
});
