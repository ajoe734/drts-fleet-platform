import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCapabilityTokenClaims,
  VoiceCapabilityTokenEnvelope,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import type { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import type { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import type { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
  createRuntimeConfirmationWavRenderer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { computeVoiceRuntimeReadiness } from "../../../apps/voice-media-worker/src/server";
import type { PbxPlaybackFence } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import {
  NativeVoiceCallRoute,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "99999999-9999-4999-8999-999999999999";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeCapabilityEnvelope(
  token: string,
  voiceSessionId: string = SESSION_ID,
  leaseEpoch = 1,
): VoiceCapabilityTokenEnvelope {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    token,
    tokenType: "Bearer",
    expiresIn: 300,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: nowSec + 300,
      iat: nowSec,
      servicePrincipalId: "voice-worker-principal",
      voiceSessionId,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch,
      scopes: ["session_execute"],
    },
  };
}

function makeValidAsteriskWav(sampleCount = 320): Uint8Array {
  const dataBytes = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8_000, true); // 8kHz
  view.setUint32(28, 16_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(44 + 2 * i, 6000 * Math.sin((2 * Math.PI * i) / 20), true);
  }
  return new Uint8Array(buf);
}

function makeSpeechMuLawFrame(amplitude = 14_000): Uint8Array {
  // Valid non-zero G.711 mu-law samples above VAD RMS threshold so local speech onset fires.
  const frame = new Uint8Array(160);
  const byte = amplitude > 8_000 ? 0x1e : 0x5f;
  for (let i = 0; i < frame.length; i++)
    frame[i] = i % 34 < 17 ? byte : byte ^ 0x80;
  return frame;
}

function createFakeDuplexSession() {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  const submittedResults: Array<{
    callId: string;
    result: VoiceToolExecutionResult;
  }> = [];
  const appendedEvents: Array<Record<string, unknown>> = [];
  const requestResponse = vi.fn();

  const confirmations: string[] = [];
  const session: NativeAudioDuplexSession = {
    requestConfirmationDecision: ({ requestId }) => {
      confirmations.push(requestId);
    },
    candidateId: "cand-f02-test",
    supportsInputTranscript: true,
    isConnected: () => true,
    isTerminated: () => false,
    connect: async () => undefined,
    reconnect: async () => undefined,
    sendAudioFrame: vi.fn(),
    commitInput: vi.fn(),
    clearInput: vi.fn(),
    truncate: vi.fn(async () => ({
      itemId: "item-1",
      audioEndMs: 0,
      truncatedAt: "2026-12-08T09:00:00.000Z",
      reason: "caller_barge_in" as const,
    })),
    cancelResponse: vi.fn(),
    requestResponse,
    submitToolResult(callId, result) {
      submittedResults.push({ callId, result });
    },
    appendApplicationEvent(event) {
      appendedEvents.push(event as unknown as Record<string, unknown>);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    terminate: vi.fn(),
  };

  return {
    session,
    confirmations,
    submittedResults,
    appendedEvents,
    requestResponse,
    emit(event: NativeVoiceDuplexEvent) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function createRealConfirmationStack() {
  let sessionState = {
    voiceSessionId: SESSION_ID,
    callId: "call-f02-1",
    resourceScopeId: SCOPE_ID,
    providerAccountId: "acct-1",
    callerPhone: "0912345678",
    routeProfileVersion: 1,
    controlOwner: "ai" as const,
    dialogState: "collecting" as const,
    conversationMode: "active" as const,
    leaseEpoch: 1,
    sessionVersion: 3,
    inputEpoch: 1,
    lastAppliedControlSequence: 0,
    pendingInput: false,
    confirmationState: "none",
    activeConfirmationId: null as string | null,
  };

  const proposalPayload = {
    pickup: "台北市信義區市府路1號",
    dropoff: "台北市中正區北平西路3號",
  };
  let proposal = {
    proposalId: "prop-uuid-1",
    proposalRef: "prop_f02_1",
    voiceSessionId: SESSION_ID,
    intentId: "intent-1",
    effect: "create_owned_order" as const,
    confirmationPurpose: "booking" as const,
    proposalVersion: 1,
    readbackVersion: 1,
    payload: proposalPayload,
    payloadHash: createHash("sha256")
      .update(JSON.stringify(proposalPayload))
      .digest("hex"),
    authoritativeReadback: "確認從市政府一號搭車前往台北車站北平西路三號嗎？",
    status: "prepared" as string,
    expiresAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2026-12-08T09:00:00.000Z",
  };

  interface StoredConfirmation {
    confirmationId: string;
    voiceSessionId: string;
    intentId: string;
    draftVersion: number;
    action: string;
    proposalId: string;
    confirmationPurpose: string;
    state: string;
    evidence: { armedAtInputEpoch?: number };
    armedAfterPlaybackSeq: number | null;
    playbackGeneration: number;
    decision: string | null;
    sourceUtteranceRefs: string[];
    confirmedAt: string | null;
    expiresAt: string;
  }

  const confirmations: StoredConfirmation[] = [];

  const tx = {
    async query(sql: string, params: unknown[] = []) {
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("state IN ('readback_playing', 'awaiting_answer')")
      ) {
        for (const c of confirmations) {
          if (
            c.voiceSessionId === params[0] &&
            (c.state === "readback_playing" || c.state === "awaiting_answer")
          ) {
            c.state = "invalidated";
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO voice.draft_revision")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO voice.confirmation")) {
        confirmations.push({
          confirmationId: String(params[0]),
          voiceSessionId: String(params[1]),
          intentId: String(params[2]),
          draftVersion: Number(params[3]),
          action: String(params[4]),
          proposalId: String(params[12]),
          confirmationPurpose: String(params[13]),
          state: "readback_playing",
          evidence: {},
          armedAfterPlaybackSeq: null,
          playbackGeneration: Number(params[14]),
          decision: null,
          sourceUtteranceRefs: [],
          confirmedAt: null,
          expiresAt: String(params[11]),
        });
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'awaiting_answer'")
      ) {
        const confId = String(params[0]);
        const sid = String(params[1]);
        const seq = Number(params[2]);
        const gen = Number(params[3]);
        const found = confirmations.find(
          (c) =>
            c.confirmationId === confId &&
            c.voiceSessionId === sid &&
            c.state === "readback_playing",
        );
        if (!found) return { rows: [], rowCount: 0 };
        found.state = "awaiting_answer";
        found.evidence.armedAtInputEpoch = sessionState.inputEpoch;
        found.armedAfterPlaybackSeq = seq;
        found.playbackGeneration = gen;
        return { rows: [{ confirmation_id: confId }], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'consumed'")
      ) {
        const confId = String(params[0]);
        const found = confirmations.find((c) => c.confirmationId === confId);
        if (found) {
          found.state = "consumed";
          found.decision = "confirm";
          found.sourceUtteranceRefs = JSON.parse(String(params[1])) as string[];
          found.confirmedAt = String(params[2]);
        }
        return { rows: [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes("UPDATE voice.session")) {
        if (sql.includes("confirmation_state = 'readback_playing'")) {
          sessionState = {
            ...sessionState,
            confirmationState: "readback_playing",
            activeConfirmationId: String(params[1]),
            sessionVersion: sessionState.sessionVersion + 1,
          };
        } else if (sql.includes("confirmation_state = 'awaiting_answer'")) {
          sessionState = {
            ...sessionState,
            confirmationState: "awaiting_answer",
            sessionVersion: sessionState.sessionVersion + 1,
          };
        } else if (sql.includes("confirmation_state = 'consumed'")) {
          sessionState = {
            ...sessionState,
            confirmationState: "consumed",
            activeConfirmationId: null,
            sessionVersion: sessionState.sessionVersion + 1,
          };
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const repo = {
    isEnabled: () => true,
    withTransaction: async <T>(fn: (executor: typeof tx) => Promise<T>) =>
      fn(tx),
    findSessionById: async (sid: string) =>
      sid === sessionState.voiceSessionId ? sessionState : null,
    findProposalByRef: async (ref: string) =>
      ref === proposal.proposalRef ? proposal : null,
    findIntentById: async () => ({
      intentId: "intent-1",
      currentDraftVersion: 1,
    }),
    updateProposalStatus: async (id: string, status: string) => {
      if (id === proposal.proposalId) {
        proposal = { ...proposal, status };
      }
    },
    findActiveSessionConfirmation: async (sid: string) => {
      const found = [...confirmations]
        .reverse()
        .find(
          (c) =>
            c.voiceSessionId === sid &&
            (c.state === "readback_playing" ||
              c.state === "awaiting_answer" ||
              c.state === "accepted"),
        );
      return found ?? null;
    },
  } as unknown as VoiceBookingRepository;

  const confirmationService = new VoiceConfirmationService(
    repo,
    {} as VoiceEvidenceService,
    {} as VoiceBookingDraftService,
  );

  const claims: VoiceCapabilityTokenClaims = {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "address_resolve"],
  };

  const guard = {
    authenticate: vi.fn(
      async (headers: Record<string, string | string[] | undefined>) => {
        if (headers.authorization === "Bearer tok-other-session") {
          return { ...claims, voiceSessionId: OTHER_SESSION_ID };
        }
        return claims;
      },
    ),
  } as unknown as VoiceCapabilityGuard;

  const controller = new VoiceBookingController(
    {} as VoiceBookingMetricsService,
    {} as VoiceUsageService,
    undefined,
    undefined,
    guard,
    undefined,
    repo,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    confirmationService,
  );

  return {
    controller,
    confirmationService,
    getSessionState: () => sessionState,
    recordCallerSpeech: () => {
      sessionState = {
        ...sessionState,
        inputEpoch: sessionState.inputEpoch + 1,
      };
    },
    getProposal: () => proposal,
    getConfirmations: () => confirmations,
  };
}

async function waitFor(fn: () => void, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      fn();
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw lastErr;
}

describe("F02: natural confirmation readback completion & sourceUtteranceRefs wiring", () => {
  it("keeps confirmation unarmed before readback completes, then arms via controller -> service and succeeds once caller utterance refs are recorded", async () => {
    const stack = createRealConfirmationStack();
    const duplex = createFakeDuplexSession();
    const sentFrames: Uint8Array[] = [];
    const pbx: NativePbxAudioPort = {
      sendAudio: (_sid, chunk) => {
        sentFrames.push(chunk);
      },
      flush: vi.fn(),
    };

    const capturedTrustedContexts: TrustedExecutionContext[] = [];
    const wavRenderer = vi.fn(async () => makeValidAsteriskWav(320));
    const pbxAudioPlayer = createPbxConfirmationReadbackAudioPlayer(
      {
        sendAudio: (sid, chunk) => pbx.sendAudio(sid, chunk),
      },
      wavRenderer,
    );

    const apiClient: Pick<
      VoiceApiClient,
      | "getSession"
      | "issueCapability"
      | "executeToolCall"
      | "markConfirmationReadbackCompleted"
    > = {
      getSession: vi.fn(async () => ({
        session: stack.getSessionState(),
      })) as unknown as VoiceApiClient["getSession"],
      issueCapability: vi.fn(async () =>
        makeCapabilityEnvelope("tok-session-1"),
      ),
      markConfirmationReadbackCompleted: vi.fn(
        async (sid, token, confId, cmd) => {
          const envelope =
            (await stack.controller.markConfirmationReadbackCompleted(
              sid,
              confId,
              { authorization: `Bearer ${token}` },
              cmd,
            )) as {
              data: {
                armed: boolean;
                confirmationId: string;
                playbackSequence: number;
                playbackGeneration: number;
              };
            };
          return envelope.data;
        },
      ),
      executeToolCall: vi.fn(
        async (_sid, _token, req): Promise<VoiceToolExecutionResult> => {
          capturedTrustedContexts.push(req.trustedContext);
          const call = req.toolCall as VoiceAgentToolCall;
          if (call.name === "present_confirmation") {
            const res =
              await stack.confirmationService.presentProposalConfirmation({
                voiceSessionId: SESSION_ID,
                proposalRef: call.args.proposal_ref,
                trustedContext: req.trustedContext,
              });
            if (!res.ok) {
              return {
                tool: "present_confirmation",
                outcome: "rejected",
                error_code: res.errorCode,
                error_message: res.message,
                data: {},
                correlation_ref: req.trustedContext.executionRef,
              };
            }
            return {
              tool: "present_confirmation",
              outcome: "ok",
              data: {
                proposal_ref: call.args.proposal_ref,
                confirmation_id: res.confirmationId,
                readback_playback_id: res.readbackPlaybackId,
                authoritative_readback: res.proposal.authoritativeReadback,
                confirmation_state: "readback_playing",
              },
              correlation_ref: req.trustedContext.executionRef,
            };
          }
          if (call.name === "respond_to_confirmation") {
            const res =
              await stack.confirmationService.respondToProposalConfirmation({
                voiceSessionId: SESSION_ID,
                proposalRef: call.args.proposal_ref,
                decision: call.args.decision,
                trustedContext: req.trustedContext,
                onConfirmed: async () => ({ committed: true }),
              });
            if (!res.ok) {
              return {
                tool: "respond_to_confirmation",
                outcome: "rejected",
                error_code: res.errorCode,
                error_message: res.message,
                data: {},
                correlation_ref: req.trustedContext.executionRef,
              };
            }
            return {
              tool: "respond_to_confirmation",
              outcome: "ok",
              data: { status: res.status, confirmation_id: res.confirmationId },
              correlation_ref: req.trustedContext.executionRef,
            };
          }
          throw new Error(`Unexpected tool ${call.name}`);
        },
      ),
    };

    const executeToolCall = createNativeToolCallExecutor(apiClient);
    const playConfirmationReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: apiClient,
      playAudio: pbxAudioPlayer,
    });

    const route = new NativeVoiceCallRoute({
      sessionId: SESSION_ID,
      scopeId: SCOPE_ID,
      principalId: "native_voice_provider",
      pbx,
      outputSampleRateHz: 8_000,
      createDuplexSession: () => duplex.session,
      executeToolCall: (toolCall, callId, signal, meta) =>
        executeToolCall(SESSION_ID, toolCall, callId, signal, meta),
      playConfirmationReadback: (result, signal, meta) =>
        playConfirmationReadback(SESSION_ID, result, signal, meta),
    });

    // 1. Before readback finishes, respondToProposalConfirmation fails closed with CONFIRMATION_NOT_ARMED.
    const directPreReadback =
      await stack.confirmationService.respondToProposalConfirmation({
        voiceSessionId: SESSION_ID,
        proposalRef: "prop_f02_1",
        decision: "confirm",
        trustedContext: {
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: 3,
          providerConnectionGeneration: 1,
          providerResponseId: "resp_0",
          providerCallId: "call_0",
          executionRef: "exec_0",
          sourceUtteranceRefs: ["utt_pre"],
          inputEpoch: 1,
          lastProcessedInputSequence: 0,
        },
      });
    expect(directPreReadback).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_NOT_ARMED",
    });

    // 2. Provider calls present_confirmation -> readback audio plays -> controller arms confirmation to awaiting_answer.
    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_1",
      itemId: "item_tool_1",
      callId: "call_present_1",
      proposal: {
        name: "present_confirmation",
        args: { proposal_ref: "prop_f02_1" },
      },
    });

    await waitFor(() => {
      expect(duplex.appendedEvents).toHaveLength(1);
    });

    expect(wavRenderer).toHaveBeenCalledTimes(1);
    expect(sentFrames.length).toBe(2); // 320 samples / 160 samples per 20ms frame
    expect(apiClient.markConfirmationReadbackCompleted).toHaveBeenCalledTimes(
      1,
    );
    expect(duplex.appendedEvents[0]).toMatchObject({
      event_type: "confirmation_readback_completed",
      public_projection: {
        proposal_ref: "prop_f02_1",
        completed: true,
      },
    });
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

    // 3. Respond BEFORE caller speaks (empty sourceUtteranceRefs) -> fails closed with CONFIRMATION_SOURCE_AMBIGUOUS.
    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_2",
      itemId: "item_tool_2",
      callId: "call_respond_empty",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_f02_1", decision: "confirm" },
      },
    });

    await waitFor(() => {
      expect(duplex.submittedResults).toHaveLength(2);
    });
    expect(capturedTrustedContexts[1]?.sourceUtteranceRefs).toEqual([]);
    expect(duplex.submittedResults[1]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "rejected",
      error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

    // 4. Caller speaks ("好，照這樣") -> handleInboundAudio records a local
    // non-echo utterance ref; provider events add no confirmation evidence.
    stack.recordCallerSpeech();
    route.handleInboundAudio(makeSpeechMuLawFrame());
    duplex.emit({
      kind: "input_speech_started",
      itemId: "item_caller_yes_1",
    });
    for (let frame = 0; frame < 15; frame++) {
      route.handleInboundAudio(new Uint8Array(160).fill(0xff));
    }
    duplex.emit({
      confirmationRequestId: duplex.confirmations[0]!,
      kind: "tool_proposal",
      responseId: "resp_3",
      itemId: "item_tool_3",
      callId: "call_respond_ok",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_f02_1", decision: "confirm" },
      },
    });

    await waitFor(() => {
      expect(duplex.submittedResults).toHaveLength(3);
    });
    const finalRefs = capturedTrustedContexts[2]?.sourceUtteranceRefs ?? [];
    expect(finalRefs).toHaveLength(1);
    expect(finalRefs[0]).toMatch(/^utt_11111111-/);
    expect(finalRefs).not.toContain("item:item_caller_yes_1");
    expect(duplex.submittedResults[2]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { status: "accepted" },
    });
    expect(stack.getSessionState().confirmationState).toBe("consumed");

    route.close();
  });

  it("keeps confirmation in readback_playing and never calls markConfirmationReadbackCompleted when barge-in interrupts playback", async () => {
    const stack = createRealConfirmationStack();
    const duplex = createFakeDuplexSession();
    const pbx: NativePbxAudioPort = {
      sendAudio: vi.fn(),
      flush: vi.fn(),
    };

    let resolvePlayAudio!: (ok: boolean) => void;
    let capturedAudioSignal!: AbortSignal;
    const markSpy = vi.fn();

    const apiClient: Pick<
      VoiceApiClient,
      | "getSession"
      | "issueCapability"
      | "executeToolCall"
      | "markConfirmationReadbackCompleted"
    > = {
      getSession: vi.fn(async () => ({
        session: stack.getSessionState(),
      })) as unknown as VoiceApiClient["getSession"],
      issueCapability: vi.fn(async () =>
        makeCapabilityEnvelope("tok-session-1"),
      ),
      markConfirmationReadbackCompleted: markSpy,
      executeToolCall: vi.fn(
        async (_sid, _token, req): Promise<VoiceToolExecutionResult> => {
          const call = req.toolCall as VoiceAgentToolCall;
          if (call.name === "present_confirmation") {
            const res =
              await stack.confirmationService.presentProposalConfirmation({
                voiceSessionId: SESSION_ID,
                proposalRef: call.args.proposal_ref,
                trustedContext: req.trustedContext,
              });
            if (!res.ok) {
              throw new Error(res.errorCode);
            }
            return {
              tool: "present_confirmation",
              outcome: "ok",
              data: {
                proposal_ref: call.args.proposal_ref,
                confirmation_id: res.confirmationId,
                readback_playback_id: res.readbackPlaybackId,
                authoritative_readback: res.proposal.authoritativeReadback,
                confirmation_state: "readback_playing",
              },
              correlation_ref: req.trustedContext.executionRef,
            };
          }
          if (call.name === "respond_to_confirmation") {
            const res =
              await stack.confirmationService.respondToProposalConfirmation({
                voiceSessionId: SESSION_ID,
                proposalRef: call.args.proposal_ref,
                decision: call.args.decision,
                trustedContext: req.trustedContext,
              });
            return {
              tool: "respond_to_confirmation",
              outcome: res.ok ? "ok" : "rejected",
              error_code: res.ok ? undefined : res.errorCode,
              error_message: res.ok ? undefined : res.message,
              data: {},
              correlation_ref: req.trustedContext.executionRef,
            };
          }
          throw new Error(`Unexpected tool ${call.name}`);
        },
      ),
    };

    const executeToolCall = createNativeToolCallExecutor(apiClient);
    const playConfirmationReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: apiClient,
      playAudio: async (_input, signal) => {
        capturedAudioSignal = signal;
        return await new Promise<boolean>((resolve) => {
          resolvePlayAudio = resolve;
        });
      },
    });

    const route = new NativeVoiceCallRoute({
      sessionId: SESSION_ID,
      scopeId: SCOPE_ID,
      principalId: "native_voice_provider",
      pbx,
      outputSampleRateHz: 8_000,
      createDuplexSession: () => duplex.session,
      executeToolCall: (toolCall, callId, signal, meta) =>
        executeToolCall(SESSION_ID, toolCall, callId, signal, meta),
      playConfirmationReadback: (result, signal, meta) =>
        playConfirmationReadback(SESSION_ID, result, signal, meta),
    });

    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_1",
      itemId: "item_tool_bargein_1",
      callId: "call_present_bargein",
      proposal: {
        name: "present_confirmation",
        args: { proposal_ref: "prop_f02_1" },
      },
    });

    await waitFor(() => {
      expect(capturedAudioSignal).toBeDefined();
    });

    // Caller interrupts during readback playback!
    route.handleInboundAudio(makeSpeechMuLawFrame());
    expect(capturedAudioSignal.aborted).toBe(true);
    resolvePlayAudio(true);

    await waitFor(() => {
      expect(duplex.appendedEvents).toHaveLength(1);
    });

    expect(markSpy).not.toHaveBeenCalled();
    expect(duplex.appendedEvents[0]).toMatchObject({
      event_type: "confirmation_readback_interrupted",
      public_projection: { completed: false },
    });
    expect(stack.getSessionState().confirmationState).toBe("readback_playing");

    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_2",
      itemId: "item_tool_bargein_2",
      callId: "call_respond_after_bargein",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_f02_1", decision: "confirm" },
      },
    });

    await waitFor(() => {
      expect(duplex.submittedResults).toHaveLength(2);
    });
    expect(duplex.submittedResults[1]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "rejected",
      error_code: "CONFIRMATION_NOT_ARMED",
    });

    route.close();
  });

  it("controller rejects cross-session token (403) and invalid playbackSequence/playbackGeneration (400)", async () => {
    const stack = createRealConfirmationStack();

    await expect(
      stack.controller.markConfirmationReadbackCompleted(
        SESSION_ID,
        "conf-1",
        { authorization: "Bearer tok-other-session" },
        { playbackSequence: 1, playbackGeneration: 1 },
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "VOICE_SESSION_NOT_OWNER",
    });

    await expect(
      stack.controller.markConfirmationReadbackCompleted(
        SESSION_ID,
        "conf-1",
        { authorization: "Bearer tok-session-1" },
        { playbackSequence: -1, playbackGeneration: 1 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "VOICE_CONFIRMATION_READBACK_INVALID",
    });

    await expect(
      stack.controller.markConfirmationReadbackCompleted(
        SESSION_ID,
        "conf-1",
        { authorization: "Bearer tok-session-1" },
        { playbackSequence: 1, playbackGeneration: 0 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "VOICE_CONFIRMATION_READBACK_INVALID",
    });
  });

  it("R02 F02 playback boundary: awaits PBX awaitPlaybackBoundary after sendAudio and refuses to arm when playback boundary fails or fence turns stale", async () => {
    const makeClosedWav = (): Uint8Array => {
      const dataSize = 320;
      const buf = Buffer.alloc(44 + dataSize);
      buf.write("RIFF", 0, "latin1");
      buf.writeUInt32LE(36 + dataSize, 4);
      buf.write("WAVEfmt ", 8, "latin1");
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(8_000, 24);
      buf.writeUInt32LE(16_000, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write("data", 36, "latin1");
      buf.writeUInt32LE(dataSize, 40);
      return new Uint8Array(buf);
    };

    const events: string[] = [];
    const fence: PbxPlaybackFence = {
      connectionId: "conn-1",
      generation: 1,
    };
    let resolveBoundary!: (boundary: {
      connectionId: string;
      sessionId: string;
      markerId: string;
    }) => void;

    const pbx = {
      capturePlaybackFence: vi.fn(() => {
        events.push("captureFence");
        return fence;
      }),
      sendAudio: vi.fn(
        (_sid: string, _frame: Uint8Array, onTx?: () => void) => {
          events.push("sendAudio");
          onTx?.();
          return undefined;
        },
      ),
      awaitPlaybackBoundary: vi.fn(
        () =>
          new Promise<{
            connectionId: string;
            sessionId: string;
            markerId: string;
          }>((resolve) => {
            events.push("awaitBoundary:start");
            resolveBoundary = resolve;
          }),
      ),
      isRecordingNoticeCurrent: vi.fn(() => {
        events.push("checkCurrent");
        return true;
      }),
    };

    const player = createPbxConfirmationReadbackAudioPlayer(pbx, async () =>
      makeClosedWav(),
    );

    const controller = new AbortController();
    let settled = false;
    const playPromise = player(
      {
        sessionId: SESSION_ID,
        confirmationId: "conf-1",
        text: "請確認預約",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: { confirmation_id: "conf-1" },
          correlation_ref: "corr-1",
        },
      },
      controller.signal,
    ).then((ok) => {
      settled = true;
      return ok;
    });

    await waitFor(() => {
      expect(events).toContain("awaitBoundary:start");
    });
    // Sending wire frames alone must NOT settle playback before PBX drains the buffer.
    expect(settled).toBe(false);

    resolveBoundary({
      connectionId: "conn-1",
      sessionId: SESSION_ID,
      markerId: "pb_1",
    });
    await expect(playPromise).resolves.toBe(true);
    expect(events).toEqual([
      "captureFence",
      "sendAudio",
      "awaitBoundary:start",
      "checkCurrent",
    ]);

    // When fence is invalidated (e.g. barge-in flush during playback), player returns false so confirmation is NOT armed.
    const stalePbx = {
      capturePlaybackFence: vi.fn(() => fence),
      sendAudio: vi.fn(() => undefined),
      awaitPlaybackBoundary: vi.fn(async () => ({
        connectionId: "conn-1",
        sessionId: SESSION_ID,
        markerId: "pb_stale",
      })),
      isRecordingNoticeCurrent: vi.fn(() => false),
    };
    const stalePlayer = createPbxConfirmationReadbackAudioPlayer(
      stalePbx,
      async () => makeClosedWav(),
    );
    await expect(
      stalePlayer(
        {
          sessionId: SESSION_ID,
          confirmationId: "conf-2",
          text: "請確認預約",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: { confirmation_id: "conf-2" },
            correlation_ref: "corr-2",
          },
        },
        new AbortController().signal,
      ),
    ).resolves.toBe(false);
  });

  it("R02 F02/F01 runtime WAV renderer & strict /ready: fails closed when non-capable, synthesizes when TTS-capable, and derives strict readiness from native route", async () => {
    const disabledRenderer = createRuntimeConfirmationWavRenderer(
      {
        createAdapters: () => ({
          asrAdapter: {
            providerName: "sandbox",
            isProductionCapable: false,
          } as never,
          ttsAdapter: {
            providerName: "sandbox",
            isProductionCapable: false,
            synthesize: vi.fn(),
          } as never,
        }),
      },
      false,
    );
    expect(disabledRenderer).toBeUndefined();

    const sampleWav = new Uint8Array([1, 2, 3, 4]);
    const synthesizeSpy = vi.fn(async () => ({
      playbackId: "pb-tts-1",
      generation: 1,
      audioChunks: [sampleWav],
    }));
    const enabledRenderer = createRuntimeConfirmationWavRenderer(
      {
        createAdapters: () => ({
          asrAdapter: {
            providerName: "twm",
            isProductionCapable: true,
          } as never,
          ttsAdapter: {
            providerName: "twm",
            isProductionCapable: true,
            synthesize: synthesizeSpy,
          } as never,
        }),
      },
      true,
    );
    expect(enabledRenderer).toBeDefined();
    const wav = await enabledRenderer!(
      { sessionId: SESSION_ID, text: "確認行程" },
      new AbortController().signal,
    );
    expect(wav).toEqual(sampleWav);
    expect(synthesizeSpy).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      text: "確認行程",
      languageCode: "zh-TW",
      generation: 1,
    });

    // F01 strict readiness: native route capable => ready even when legacy ASR/TTS is false
    expect(
      computeVoiceRuntimeReadiness({
        legacyCompositionCapable: false,
        legacyNotCapableReason: "twm_unconfigured",
        nativeRouteEnabled: true,
        hasNativeDuplexSessionFactory: true,
        hasPbxGateway: true,
        hasVoiceApiClient: true,
      }),
    ).toEqual({
      productionCapable: true,
      notCapableReason: undefined,
    });

    // Native route enabled but missing factory/gateway => not ready with explicit native reason
    expect(
      computeVoiceRuntimeReadiness({
        legacyCompositionCapable: false,
        legacyNotCapableReason: "twm_unconfigured",
        nativeRouteEnabled: true,
        hasNativeDuplexSessionFactory: false,
        hasPbxGateway: true,
        hasVoiceApiClient: true,
      }),
    ).toEqual({
      productionCapable: false,
      notCapableReason:
        "Native voice route is enabled, but required hosted native session factory, PBX gateway, or Voice API client is not configured.",
    });

    // Neither legacy nor native enabled => preserves legacy reason
    expect(
      computeVoiceRuntimeReadiness({
        legacyCompositionCapable: false,
        legacyNotCapableReason: "twm_unconfigured",
        nativeRouteEnabled: false,
        hasNativeDuplexSessionFactory: false,
        hasPbxGateway: false,
        hasVoiceApiClient: false,
      }),
    ).toEqual({
      productionCapable: false,
      notCapableReason: "twm_unconfigured",
    });
  });
});
