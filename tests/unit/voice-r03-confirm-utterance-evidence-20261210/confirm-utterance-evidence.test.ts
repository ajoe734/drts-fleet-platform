import {
  createR03Bridge,
  differentReadbackRenderings,
  followUpAudio,
  makeSpeechMuLawFrame,
  longReadback,
  longReflectionCases,
  mandarinReadback,
  cancellingEchoCases,
  threePathCases,
  threePathEcho,
  makeValidAsteriskWav,
  reflectReadback,
  transmitReadback,
} from "./bridge-fixture";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  voiceToolExecutionRequestSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceCapabilityTokenEnvelope,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import type { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import type { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import type { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  NativeVoiceCallRoute,
  attachNativeVoiceCallBridge,
  type NativePbxAudioPort,
  type NativeVoiceCallBridgeSource,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/** Worker playback-evidence regressions. External PBX/provider and the raw
 * repository boundary are doubled here; authoritative domain/repository/PG
 * acceptance runs in r03-confirm-utterance-evidence.integration.test.ts.
 * Production speech_llm is intentionally modelled with inputEpoch fixed at 0.
 */

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeCapabilityEnvelope(token: string): VoiceCapabilityTokenEnvelope {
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
      voiceSessionId: SESSION_ID,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute"],
    } as VoiceCapabilityTokenClaims,
  };
}

function createFakeDuplexSession() {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  const submittedResults: Array<{
    callId: string;
    result: VoiceToolExecutionResult;
  }> = [];
  const appendedEvents: Array<Record<string, unknown>> = [];

  const confirmations: string[] = [];
  const session: NativeAudioDuplexSession = {
    requestConfirmationDecision: ({ requestId }) => {
      confirmations.push(requestId);
    },
    candidateId: "cand-r03-f02-test",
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
      truncatedAt: "2026-12-10T09:00:00.000Z",
      reason: "caller_barge_in" as const,
    })),
    cancelResponse: vi.fn(),
    requestResponse: vi.fn(),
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
    emit(event: NativeVoiceDuplexEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

interface StoredProposal {
  operationRef: string;
  proposalId: string;
  proposalRef: string;
  voiceSessionId: string;
  intentId: string;
  effect: "create_owned_order";
  confirmationPurpose: string;
  proposalVersion: number;
  readbackVersion: number;
  authoritativeReadback: string;
  status: string;
  expiresAt: string;
  payloadHash: string;
}

interface StoredConfirmation {
  confirmationId: string;
  voiceSessionId: string;
  intentId: string;
  draftVersion: number;
  action: string;
  proposalId: string;
  confirmationPurpose: string;
  state: string;
  armedAfterPlaybackSeq: number | null;
  playbackGeneration: number;
  decision: string | null;
  sourceUtteranceRefs: string[];
  confirmedAt: string | null;
  expiresAt: string;
  /** Mirrors the real `voice.confirmation.evidence` jsonb column -- only
   * `markProposalReadbackCompleted`'s own SQL (simulated below) ever writes
   * the `armedAtInputEpoch` key into it, exactly like production. */
  evidence: Record<string, unknown>;
}

function createRealConfirmationStack() {
  let sessionState = {
    voiceSessionId: SESSION_ID,
    callId: "call-r03-f02-1",
    resourceScopeId: SCOPE_ID,
    providerAccountId: "acct-1",
    callerPhone: "0912345678",
    routeProfileVersion: 1,
    controlOwner: "ai" as const,
    dialogState: "collecting" as const,
    conversationMode: "active" as const,
    leaseEpoch: 1,
    sessionVersion: 3,
    inputEpoch: 0,
    lastAppliedControlSequence: 0,
    pendingInput: false,
    confirmationState: "none",
    activeConfirmationId: null as string | null,
  };

  function proposalPayloadHash(ref: string): string {
    return createHash("sha256").update(ref).digest("hex");
  }

  const proposals = new Map<string, StoredProposal>();
  function seedProposal(
    ref: string,
    overrides: Partial<StoredProposal> = {},
  ): void {
    proposals.set(ref, {
      proposalId: `prop-uuid-${ref}`,
      operationRef: `op_${ref}`,
      proposalRef: ref,
      voiceSessionId: SESSION_ID,
      intentId: "intent-1",
      effect: "create_owned_order",
      confirmationPurpose: "booking",
      proposalVersion: 1,
      readbackVersion: 1,
      authoritativeReadback: "確認從市政府一號搭車前往台北車站北平西路三號嗎？",
      status: "prepared",
      expiresAt: "2030-01-01T00:00:00.000Z",
      payloadHash: proposalPayloadHash(ref),
      ...overrides,
    });
  }
  seedProposal("prop_r03_1");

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
          armedAfterPlaybackSeq: null,
          playbackGeneration: Number(params[14]),
          decision: null,
          sourceUtteranceRefs: [],
          confirmedAt: null,
          expiresAt: String(params[11]),
          evidence: {},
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
        found.armedAfterPlaybackSeq = seq;
        found.playbackGeneration = gen;
        // Mirrors this task's own new SQL: COALESCE(evidence, '{}'::jsonb)
        // || jsonb_build_object('armedAtInputEpoch', (SELECT input_epoch
        // FROM voice.session WHERE voice_session_id = $2)).
        found.evidence = {
          ...found.evidence,
          armedAtInputEpoch: sessionState.inputEpoch,
        };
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
        } else if (sql.includes("confirmation_state = 'invalidated'")) {
          sessionState = {
            ...sessionState,
            confirmationState: "invalidated",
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
    // A repeated confirm runs the real receipt lookup against the same
    // transaction. This in-memory fixture has no durable command receipts.
    findOperationReceiptByExecutionRef:
      VoiceBookingRepository.prototype.findOperationReceiptByExecutionRef,
    isEnabled: () => true,
    withTransaction: async <T>(fn: (executor: typeof tx) => Promise<T>) =>
      fn(tx),
    findSessionById: async (sid: string) =>
      sid === sessionState.voiceSessionId ? sessionState : null,
    findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
    findIntentById: async () => ({
      intentId: "intent-1",
      currentDraftVersion: 1,
    }),
    updateProposalStatus: async (id: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposalId === id) p.status = status;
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

  return {
    confirmationService,
    getSessionState: () => sessionState,
    getProposal: (ref: string) => proposals.get(ref),
    addProposal: seedProposal,
    getConfirmations: () => confirmations,
    /** Directly injects an `awaiting_answer` confirmation row whose
     * `evidence` never went through `markProposalReadbackCompleted`'s own
     * `armedAtInputEpoch` write -- standing in for a pre-rollout/legacy row
     * (or any other malformed write) that reached this state under code
     * that predates this task's watermark. Bypasses the normal
     * present/markCompleted flow entirely, on purpose: the fail-closed gate
     * must reject this regardless of how such a row came to exist. */
    seedLegacyAwaitingAnswerConfirmation: (
      ref: string,
      evidence: Record<string, unknown>,
    ): string => {
      const proposal = proposals.get(ref);
      if (!proposal) throw new Error(`Unknown proposal ref ${ref}`);
      proposal.status = "awaiting_confirmation";
      const confirmationId = `conf-legacy-${ref}`;
      confirmations.push({
        confirmationId,
        voiceSessionId: SESSION_ID,
        intentId: proposal.intentId,
        draftVersion: 1,
        action: proposal.effect,
        proposalId: proposal.proposalId,
        confirmationPurpose: proposal.confirmationPurpose,
        state: "awaiting_answer",
        armedAfterPlaybackSeq: 1,
        playbackGeneration: 1,
        decision: null,
        sourceUtteranceRefs: [],
        confirmedAt: null,
        expiresAt: "2030-01-01T00:00:00.000Z",
        evidence,
      });
      sessionState = {
        ...sessionState,
        confirmationState: "awaiting_answer",
        activeConfirmationId: confirmationId,
      };
      return confirmationId;
    },
  };
}

function buildApiClient(
  stack: ReturnType<typeof createRealConfirmationStack>,
  capturedTrustedContexts: TrustedExecutionContext[],
): Pick<
  VoiceApiClient,
  | "getSession"
  | "issueCapability"
  | "executeToolCall"
  | "markConfirmationReadbackCompleted"
> {
  return {
    getSession: vi.fn(async () => ({
      session: stack.getSessionState(),
    })) as unknown as VoiceApiClient["getSession"],
    issueCapability: vi.fn(async () => makeCapabilityEnvelope("tok-session-1")),
    markConfirmationReadbackCompleted: vi.fn(
      async (_sid, _token, confirmationId, cmd) => {
        const ok =
          await stack.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: SESSION_ID,
            confirmationId,
            playbackSequence: cmd.playbackSequence,
            playbackGeneration: cmd.playbackGeneration,
          });
        return {
          armed: ok,
          confirmationId,
          playbackSequence: cmd.playbackSequence,
          playbackGeneration: cmd.playbackGeneration,
        };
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

describe("VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210: confirmation only trusts post-readback caller evidence", () => {
  it("rejects (without consuming the proposal) a confirm decision whose only recorded utterance predates this confirmation's own readback, accepts once the caller genuinely speaks after it, and still invalidates on a real mid-readback barge-in", async () => {
    const stack = createRealConfirmationStack();
    const duplex = createFakeDuplexSession();
    const sentFrames: Uint8Array[] = [];
    const pbx: NativePbxAudioPort = {
      sendAudio: (_sid, chunk, onTransmitted) => {
        sentFrames.push(chunk);
        onTransmitted?.();
      },
      flush: vi.fn(),
    };

    const capturedTrustedContexts: TrustedExecutionContext[] = [];
    const wavRenderer = vi.fn(async () => makeValidAsteriskWav(320));
    const pbxAudioPlayer = createPbxConfirmationReadbackAudioPlayer(
      {
        sendAudio: (sid, chunk, onTransmitted) =>
          pbx.sendAudio(sid, chunk, onTransmitted),
      },
      wavRenderer,
    );
    const apiClient = buildApiClient(stack, capturedTrustedContexts);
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

    // --- Step 1: caller says something ("好") well BEFORE any confirmation
    // is even proposed -- e.g. confirming an unrelated earlier question.
    route.handleInboundAudio(makeSpeechMuLawFrame());
    for (let frame = 0; frame < 15; frame++) {
      route.handleInboundAudio(new Uint8Array(160).fill(0xff));
    }

    // --- Step 2: present_confirmation is proposed and its readback plays to
    // completion. The pre-existing stale utterance ref must never reach this
    // confirmation's own evidence.
    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_1",
      itemId: "item_tool_1",
      callId: "call_present_1",
      proposal: {
        name: "present_confirmation",
        args: { proposal_ref: "prop_r03_1" },
      },
    });
    await waitFor(() => {
      expect(duplex.appendedEvents).toHaveLength(1);
    });
    expect(duplex.appendedEvents[0]).toMatchObject({
      event_type: "confirmation_readback_completed",
      public_projection: { completed: true },
    });
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

    // --- Step 3: respond_to_confirmation(confirm) fires with NO new speech
    // since the readback finished -- only that stale pre-readback utterance
    // ever happened. Must be rejected, and the proposal must stay usable.
    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_2",
      itemId: "item_tool_2",
      callId: "call_respond_stale",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      },
    });
    await waitFor(() => {
      expect(duplex.submittedResults).toHaveLength(2);
    });
    // Worker-side: the readback-start reset already emptied the evidence
    // list the stale pre-readback utterance would otherwise still be in.
    expect(capturedTrustedContexts[1]?.sourceUtteranceRefs).toEqual([]);
    expect(duplex.submittedResults[1]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "rejected",
      error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");
    expect(stack.getProposal("prop_r03_1")?.status).toBe(
      "awaiting_confirmation",
    );

    // API-side defense in depth: even if the worker's own hygiene somehow
    // failed and replayed that exact stale ref straight at the service, the
    // service's own `armedAtInputEpoch` gate independently rejects it too,
    // without consuming the proposal.
    const staleDirect =
      await stack.confirmationService.respondToProposalConfirmation({
        voiceSessionId: SESSION_ID,
        proposalRef: "prop_r03_1",
        decision: "confirm",
        trustedContext: {
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: stack.getSessionState().sessionVersion,
          providerConnectionGeneration: 1,
          providerResponseId: "resp_stale",
          providerCallId: "call_stale",
          executionRef: "exec_stale",
          sourceUtteranceRefs: ["utt_stale_pre_readback"],
          inputEpoch: stack.getSessionState().inputEpoch,
          lastProcessedInputSequence: 0,
        },
      });
    expect(staleDirect).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });
    expect(stack.getProposal("prop_r03_1")?.status).toBe(
      "awaiting_confirmation",
    );
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

    // --- Step 4: the caller genuinely speaks ("好，照這樣") after the
    // readback finished. Native speech_llm keeps the durable inputEpoch at 0.
    route.handleInboundAudio(makeSpeechMuLawFrame());
    duplex.emit({ kind: "input_speech_started", itemId: "item_caller_yes_1" });
    expect(stack.getSessionState().inputEpoch).toBe(0);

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
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      },
    });
    await waitFor(() => {
      expect(duplex.submittedResults).toHaveLength(3);
    });
    const finalRefs = capturedTrustedContexts[2]?.sourceUtteranceRefs ?? [];
    expect(finalRefs).toEqual([`utt_${SESSION_ID}_2`]);
    expect(duplex.submittedResults[2]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { status: "accepted" },
    });
    expect(stack.getSessionState().confirmationState).toBe("consumed");

    // --- Step 5: a NEW proposal (e.g. an address correction) is proposed and
    // the caller genuinely barges in mid-readback -- the old confirmation
    // mechanics (#3717) must still invalidate exactly as before.
    stack.addProposal("prop_r03_2", {
      authoritativeReadback: "確認改到新地址嗎？",
    });
    let resolvePlayAudio!: (ok: boolean) => void;
    let capturedAudioSignal: AbortSignal | undefined;
    const bargeInApiClient = buildApiClient(stack, capturedTrustedContexts);
    const bargeInExecuteToolCall =
      createNativeToolCallExecutor(bargeInApiClient);
    const bargeInReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: bargeInApiClient,
      playAudio: async (_input, signal, onTransmitted) => {
        transmitReadback(onTransmitted);
        capturedAudioSignal = signal;
        return await new Promise<boolean>((resolve) => {
          resolvePlayAudio = resolve;
        });
      },
    });
    const bargeInDuplex = createFakeDuplexSession();
    const bargeInRoute = new NativeVoiceCallRoute({
      sessionId: SESSION_ID,
      scopeId: SCOPE_ID,
      principalId: "native_voice_provider",
      pbx,
      outputSampleRateHz: 8_000,
      createDuplexSession: () => bargeInDuplex.session,
      executeToolCall: (toolCall, callId, signal, meta) =>
        bargeInExecuteToolCall(SESSION_ID, toolCall, callId, signal, meta),
      playConfirmationReadback: (result, signal, meta) =>
        bargeInReadback(SESSION_ID, result, signal, meta),
    });

    bargeInDuplex.emit({
      kind: "tool_proposal",
      responseId: "resp_4",
      itemId: "item_tool_4",
      callId: "call_present_2",
      proposal: {
        name: "present_confirmation",
        args: { proposal_ref: "prop_r03_2" },
      },
    });
    await waitFor(() => {
      expect(capturedAudioSignal).toBeDefined();
    });
    expect(stack.getSessionState().confirmationState).toBe("readback_playing");

    bargeInRoute.handleInboundAudio(makeSpeechMuLawFrame());
    expect(capturedAudioSignal?.aborted).toBe(true);
    resolvePlayAudio(true);

    await waitFor(() => {
      expect(bargeInDuplex.appendedEvents).toHaveLength(1);
    });
    expect(bargeInDuplex.appendedEvents[0]).toMatchObject({
      event_type: "confirmation_readback_interrupted",
      public_projection: { completed: false },
    });
    // Never armed: markConfirmationReadbackCompleted was never reached for
    // the interrupted playback, so the slot stays exactly where #3717 left
    // it -- never silently promoted to awaiting_answer/consumed.
    expect(stack.getSessionState().confirmationState).toBe("readback_playing");

    route.close();
    bargeInRoute.close();
  });

  it.each([
    "pre-readback onset, delayed transcript",
    "mid-readback onset, delayed transcript",
    "post-readback provider-only onset",
    "post-readback transcript without onset",
  ])(
    "never trusts provider evidence without local non-echo caller speech: %s",
    async (scenario) => {
      const stack = createRealConfirmationStack();
      const duplex = createFakeDuplexSession();
      const pbx: NativePbxAudioPort = { sendAudio: vi.fn(), flush: vi.fn() };

      let resolvePlayAudio!: (ok: boolean) => void;
      const capturedTrustedContexts: TrustedExecutionContext[] = [];
      const apiClient = buildApiClient(stack, capturedTrustedContexts);
      const executeToolCall = createNativeToolCallExecutor(apiClient);
      const playConfirmationReadback = createNativeConfirmationReadbackPlayer({
        voiceApiClient: apiClient,
        playAudio: async (_input, _signal, onTransmitted) => {
          transmitReadback(onTransmitted);
          return new Promise<boolean>((resolve) => {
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

      if (scenario === "pre-readback onset, delayed transcript") {
        duplex.emit({ kind: "input_speech_started", itemId: "item_echo_leak" });
      }

      duplex.emit({
        kind: "tool_proposal",
        responseId: "resp_1",
        itemId: "item_tool_1",
        callId: "call_present_echo",
        proposal: {
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        },
      });
      await waitFor(() => expect(resolvePlayAudio).toBeDefined());

      // A leaked acoustic echo of this route's OWN readback audio reaching the
      // provider while it is still playing -- the provider reports it as if
      // it were caller speech, with no echo signal attached at all.
      if (scenario === "mid-readback onset, delayed transcript") {
        duplex.emit({ kind: "input_speech_started", itemId: "item_echo_leak" });
      }

      resolvePlayAudio(true);
      await waitFor(() => expect(duplex.appendedEvents).toHaveLength(1));
      expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

      if (scenario === "post-readback provider-only onset") {
        duplex.emit({ kind: "input_speech_started", itemId: "item_echo_leak" });
      }
      // Provider transcription is asynchronous: the earlier input item may
      // finish transcribing only AFTER playback has completed. Arrival time
      // cannot establish caller onset time or exclude readback echo.
      duplex.emit({
        kind: "input_transcript",
        itemId: "item_echo_leak",
        transcript: "好",
      });

      duplex.emit({
        kind: "tool_proposal",
        responseId: "resp_2",
        itemId: "item_tool_2",
        callId: "call_respond_echo",
        proposal: {
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        },
      });
      await waitFor(() => expect(duplex.submittedResults).toHaveLength(2));

      // The echoed provider event must never have been recorded as evidence.
      expect(capturedTrustedContexts[1]?.sourceUtteranceRefs).toEqual([]);
      expect(duplex.submittedResults[1]?.result).toMatchObject({
        tool: "respond_to_confirmation",
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

      route.close();
    },
  );

  it("rejects a confirm decision against an awaiting_answer slot whose evidence.armedAtInputEpoch is missing or malformed (pre-rollout/legacy row), without consuming the proposal, even though sourceUtteranceRefs is non-empty and the session has no newer pending input", async () => {
    const legacyCases: Array<{
      label: string;
      evidence: Record<string, unknown>;
    }> = [
      { label: "key entirely absent", evidence: {} },
      { label: "negative epoch", evidence: { armedAtInputEpoch: -1 } },
      { label: "fractional epoch", evidence: { armedAtInputEpoch: 0.5 } },
      { label: "value is null", evidence: { armedAtInputEpoch: null } },
      { label: "numeric string zero", evidence: { armedAtInputEpoch: "0" } },
      { label: "numeric string one", evidence: { armedAtInputEpoch: "1" } },
      {
        label: "value is a non-numeric string",
        evidence: { armedAtInputEpoch: "not-a-number" },
      },
    ];

    for (const { evidence } of legacyCases) {
      const stack = createRealConfirmationStack();
      stack.seedLegacyAwaitingAnswerConfirmation("prop_r03_1", evidence);

      const result =
        await stack.confirmationService.respondToProposalConfirmation({
          voiceSessionId: SESSION_ID,
          proposalRef: "prop_r03_1",
          decision: "confirm",
          trustedContext: {
            voiceSessionId: SESSION_ID,
            resourceScopeId: SCOPE_ID,
            routeProfileVersion: 1,
            controlOwner: "ai",
            leaseEpoch: 1,
            sessionVersion: stack.getSessionState().sessionVersion,
            providerConnectionGeneration: 1,
            providerResponseId: "resp_legacy",
            providerCallId: "call_legacy",
            executionRef: "exec_legacy",
            // Non-empty and at/after the session's own current input epoch,
            // so this exercises the watermark gate specifically -- not the
            // earlier "empty refs" or "newer input pending" checks.
            sourceUtteranceRefs: ["item:item_caller_legacy"],
            inputEpoch: stack.getSessionState().inputEpoch,
            lastProcessedInputSequence: 0,
          },
        });

      expect(result).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
      expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");
    }
  });

  it("rejects a delayed old answer after an unrelated new onset, then accepts a fresh bound answer", async () => {
    const stack = createRealConfirmationStack();
    const contexts: TrustedExecutionContext[] = [];
    const bridge = createR03Bridge(
      SESSION_ID,
      buildApiClient(stack, contexts),
      undefined,
      true,
    );
    const confirm = {
      name: "respond_to_confirmation",
      args: { proposal_ref: "prop_r03_1", decision: "confirm" },
    } as const;
    try {
      bridge.speech();
      bridge.emit({ kind: "input_speech_started", itemId: "old" });
      bridge.silence();
      bridge.emit({ kind: "input_speech_stopped", itemId: "old" });
      await bridge.tool({
        name: "present_confirmation",
        args: { proposal_ref: "prop_r03_1" },
      });
      await bridge.played(1);
      bridge.speech();
      bridge.silence();
      bridge.emit({
        kind: "input_transcript",
        itemId: "old",
        transcript: "好",
      });
      bridge.emit({ kind: "response_started", responseId: "resp_2" });
      expect(await bridge.tool(confirm, null)).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
      });
      expect(contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
      expect(stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
      expect(bridge.requests).toHaveLength(1);
      expect(bridge.requests[0]?.signal.aborted).toBe(true);
      bridge.speech();
      bridge.silence();
      expect((await bridge.tool(confirm)).outcome).toBe("ok");
      const ctx = contexts.at(-1)!;
      expect(ctx.sourceUtteranceRefs).toEqual([`utt_${SESSION_ID}_3`]);
      expect(ctx.confirmationUtterance).toMatchObject({
        requestId: bridge.requests[1]!.requestId,
        providerResponseId: "resp_3",
        providerCallId: "r03_call_3",
      });
      expect(stack.getProposal("prop_r03_1")?.status).toBe("consumed");
    } finally {
      bridge.close();
    }
  });

  it.each([
    "second onset",
    "provider onset",
    "handoff",
    "disconnect",
    "reconnect",
    "unknown source",
    "lease",
    "capability await",
  ])(
    "invalidates a queued decision on %s without borrowing current speech",
    async (change) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const api = buildApiClient(stack, contexts);
      const bridge = createR03Bridge(SESSION_ID, api);
      const confirmation = {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      } as const;
      try {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(1);
        bridge.speech();
        bridge.silence();
        const request = bridge.requests[0]!;
        expect(request.audio).toEqual(makeSpeechMuLawFrame());
        const issue = api.issueCapability;
        if (change === "capability await") {
          api.issueCapability = async (...args) => {
            const token = await issue(...args);
            bridge.speech();
            bridge.silence();
            return token;
          };
        }
        // The mutation tail runs after this turn. Its original provider
        // response must not acquire evidence from a later onset.
        const queued = bridge.tool(confirmation, request.requestId);
        if (change === "second onset") {
          bridge.speech();
          bridge.silence();
          expect(bridge.requests[1]?.requestId).not.toBe(request.requestId);
        }
        if (change === "handoff") {
          const fence = bridge.bridge.get(SESSION_ID)!.fence;
          expect(
            fence.transfer(
              fence.issueAccess("native_voice_provider")!,
              "human",
              "agent",
            ),
          ).toBe(true);
        }
        if (change === "provider onset")
          bridge.emit({ kind: "input_speech_started", itemId: "unknown" });
        if (change === "disconnect")
          bridge.emit({ kind: "ended", reason: "closed_by_provider" });
        if (change === "reconnect")
          bridge.emit({ kind: "reconnected", attempt: 1 });
        if (change === "lease") stack.getSessionState().leaseEpoch++;
        if (change === "unknown source")
          bridge.emit({
            kind: "tool_proposal",
            callId: "unknown",
            itemId: "item",
            responseId: "late",
            proposal: confirmation,
          });
        expect(await queued).toMatchObject({ outcome: "rejected" });
        expect(contexts[1]?.confirmationUtterance).toBeUndefined();
        expect(contexts[1]?.sourceUtteranceRefs).toEqual([]);
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        expect(request.signal.aborted).toBe(true);
      } finally {
        bridge.close();
      }
    },
  );

  it("rejects an old request on replay, including after another screened caller segment", async () => {
    const stack = createRealConfirmationStack();
    const contexts: TrustedExecutionContext[] = [];
    const bridge = createR03Bridge(SESSION_ID, buildApiClient(stack, contexts));
    const confirm = {
      name: "respond_to_confirmation",
      args: { proposal_ref: "prop_r03_1", decision: "confirm" },
    } as const;
    try {
      for (const count of [1, 2]) {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(count);
        bridge.speech();
        bridge.silence();
      }
      expect(bridge.requests).toHaveLength(2);
      expect(bridge.requests[0]?.signal.aborted).toBe(true);
      expect(
        (await bridge.tool(confirm, bridge.requests[0]!.requestId)).outcome,
      ).toBe("rejected");
      expect(
        (await bridge.tool(confirm, bridge.requests[1]!.requestId)).outcome,
      ).toBe("rejected");
      expect(stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
      bridge.speech();
      bridge.silence();
      expect((await bridge.tool(confirm)).outcome).toBe("ok");
      expect(
        contexts.at(-1)?.confirmationUtterance?.startedAfterPlaybackSeq,
      ).toBe(2);
    } finally {
      bridge.close();
    }
  });

  it.each([
    "across playback",
    "across replay",
    "echo",
    "echo at onset",
    "uncertain",
    "uncertain at onset",
    "cancelled",
  ])(
    "never requests a decision for just the tail of one utterance (%s)",
    async (scenario) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const wire: Uint8Array[] = [];
      const quiet = new Uint8Array(160).fill(0xff);
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        async (_input, _signal, sent) => {
          transmitReadback((frame) => {
            wire.push(frame.slice());
            sent?.(frame);
          });
          if (scenario === "across playback") {
            bridge.speech();
            bridge.speech();
            bridge.inbound(quiet);
          }
          return true;
        },
      );
      const present = async (count: number) => {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(count);
        expect(bridge.events.at(-1)?.event_type).toBe(
          "confirmation_readback_completed",
        );
      };
      const confirm = {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      } as const;
      try {
        if (scenario === "across playback") bridge.speech();
        await present(1);
        if (scenario !== "across playback") {
          if (!scenario.endsWith("at onset")) bridge.speech();
          if (scenario === "across replay") await present(2);
          if (scenario === "cancelled")
            expect((await bridge.tool(confirm, null)).outcome).toBe("rejected");
          if (scenario.startsWith("echo")) bridge.inbound(wire[0]!);
          if (scenario.startsWith("uncertain"))
            bridge.inbound(new Uint8Array(160).fill(0x1e));
          // Even 280 ms of quiet cannot split a 300 ms turn. An echo
          // itself is activity, never the first 20 ms of silence.
          const pause =
            scenario === "echo" ? 0 : scenario === "uncertain" ? 1 : 14;
          for (let i = 0; i < pause; i++) bridge.inbound(quiet);
        }
        for (let i = 0; i < 5; i++) bridge.speech(329);
        bridge.silence();
        const answer = await bridge.tool(confirm);
        expect(bridge.requests).toHaveLength(0);
        expect(answer.outcome).toBe("rejected");
        expect(contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        expect(stack.getSessionState().confirmationState).toBe(
          "awaiting_answer",
        );

        bridge.speech(329);
        bridge.silence();
        expect(bridge.requests).toHaveLength(1);
        expect(bridge.requests[0]?.audio).toEqual(makeSpeechMuLawFrame(329));
        expect((await bridge.tool(confirm)).outcome).toBe("ok");
        expect((await bridge.tool(confirm)).outcome).toBe("rejected");
      } finally {
        bridge.close();
      }
    },
  );

  it("excludes an unfinished, mixed echo or indeterminate segment and uses only one completed caller input", async () => {
    const stack = createRealConfirmationStack();
    const bridge = createR03Bridge(SESSION_ID, buildApiClient(stack, []));
    const confirm = {
      name: "respond_to_confirmation",
      args: { proposal_ref: "prop_r03_1", decision: "confirm" },
    } as const;
    try {
      await bridge.tool({
        name: "present_confirmation",
        args: { proposal_ref: "prop_r03_1" },
      });
      await bridge.played(1);
      bridge.speech();
      expect((await bridge.tool(confirm, null)).outcome).toBe("rejected");
      bridge.silence();
      bridge.speech();
      transmitReadback(bridge.inbound);
      bridge.silence();
      bridge.speech();
      bridge.inbound(new Uint8Array(160).fill(0x1e));
      bridge.silence();
      expect(bridge.requests).toHaveLength(0);
      expect(stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
      bridge.speech();
      bridge.inbound(new Uint8Array(160).fill(0xff));
      bridge.speech();
      bridge.silence();
      expect(bridge.requests).toHaveLength(1);
      expect(bridge.requests[0]!.audio).toEqual(
        Uint8Array.from([
          ...makeSpeechMuLawFrame(),
          ...new Uint8Array(160).fill(0xff),
          ...makeSpeechMuLawFrame(),
        ]),
      );
      expect((await bridge.tool(confirm)).outcome).toBe("ok");
    } finally {
      bridge.close();
    }
  });

  it.each(["reconnected", "late-frame"])(
    "retires a prior playback reference on %s without consuming the proposal",
    async (scenario) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      let previous: ((audio: Uint8Array) => void) | undefined;
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        async (_input, _signal, sent) => {
          if (!previous) {
            previous = sent;
            transmitReadback(sent);
          }
          return true;
        },
      );
      const present = async (expected: number) => {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(expected);
      };
      try {
        await present(1);
        expect(previous).toBeTypeOf("function");
        bridge.speech();
        bridge.silence();
        if (scenario === "reconnected") {
          bridge.emit({ kind: "reconnected", attempt: 1 });
        } else {
          await present(2);
        }
        transmitReadback(previous);
        bridge.speech();
        bridge.silence();
        const response = await bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        expect(response.outcome).toBe("rejected");
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
      } finally {
        bridge.close();
      }
    },
  );

  it.each([
    "unchanged",
    "delayed",
    "attenuated",
    "reflected",
    "strong reflection",
    "long reflection",
  ])(
    "rejects %s carrier readback echo and then accepts a distinct caller through the bridge",
    async (variant) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const frames = variant === "long reflection" ? 10 : 1;
      const sent: Uint8Array[] = [];
      const player = createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_sid, chunk, onTransmitted) => {
            sent.push(chunk.slice());
            onTransmitted?.();
          },
        },
        async () => makeValidAsteriskWav(frames === 1 ? 320 : 1920),
      );
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        player,
      );
      const respond = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      try {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(1);
        expect(bridge.events[0]?.event_type).toBe(
          "confirmation_readback_completed",
        );
        expect(sent).toHaveLength(frames === 1 ? 2 : 12);
        // Take the reference from the real WAV -> carrier path. An offset of
        // 37 samples forces the echo to straddle two transmitted frames.
        const first = sent[0]!;
        const echoed =
          variant === "delayed"
            ? Uint8Array.from([...first, ...sent[1]!]).slice(37, 197)
            : variant === "attenuated"
              ? pcm16ToMuLaw(
                  muLawToPcm16(first).map((sample) => Math.round(sample / 2)),
                )
              : variant === "unchanged"
                ? first
                : reflectReadback(
                    sent,
                    variant === "reflected" ? 0.45 : 0.7,
                    frames * 160,
                  );
        if (variant !== "unchanged") expect(echoed).not.toEqual(first);
        if (variant === "delayed") bridge.silence();
        for (let i = 0; i < echoed.length; i += 160)
          bridge.inbound(echoed.subarray(i, i + 160));
        bridge.silence();
        expect(await respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(bridge.requests).toHaveLength(0);
        expect(contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        expect(stack.getSessionState().confirmationState).toBe(
          "awaiting_answer",
        );

        bridge.speech();
        bridge.silence();
        expect((await respond()).outcome).toBe("ok");
        expect(contexts.at(-1)?.confirmationUtterance?.echoFiltered).toBe(true);
        expect(stack.getSessionState().confirmationState).toBe("consumed");
        expect(bridge.requests).toHaveLength(1);
        expect(await respond()).toMatchObject({
          outcome: "rejected",
          error_code: "OPERATION_PENDING",
        });
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
      } finally {
        bridge.close();
      }
    },
  );

  it.each([
    "immediate",
    "drain",
    "discard",
    "unknown",
    "throw",
    "old playback",
  ] as const)(
    "tracks only transmitted post-readback speech across response completion (%s)",
    async (delivery) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const settle: Array<() => void> = [];
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        undefined,
        false,
        (_id, _chunk, sent, discarded) => {
          if (delivery === "immediate") return sent?.();
          if (delivery === "throw") throw new Error("unknown PBX settlement");
          if (delivery === "unknown") return;
          settle.push(() =>
            delivery === "discard" ? discarded?.() : sent?.(),
          );
          return "queued";
        },
      );
      const present = async (count: number) => {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(count);
      };
      const respond = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      try {
        await present(1);
        const audio = followUpAudio();
        bridge.followUp([
          audio.slice(0, 117),
          audio.slice(117, 712),
          audio.slice(712),
        ]);
        if (delivery !== "immediate") expect(bridge.sentFrames).toHaveLength(0);
        if (delivery === "old playback") await present(2);
        settle.forEach((finish) => finish());
        if (delivery === "discard") {
          // Discarded audio must not contaminate the current reference.
          bridge.inbound(audio.slice(0, 160));
        } else {
          if (
            delivery === "immediate" ||
            delivery === "drain" ||
            delivery === "old playback"
          ) {
            const wire = Buffer.concat(bridge.sentFrames);
            expect(wire).toEqual(Buffer.from(audio));
            for (let i = 0; i < wire.length; i += 160)
              bridge.inbound(wire.subarray(i, i + 160));
          } else {
            bridge.speech(329);
          }
          bridge.silence();
          expect((await respond()).outcome).toBe("rejected");
          expect(bridge.requests).toHaveLength(0);
          expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
          expect(contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
          expect(stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
          expect(stack.getSessionState().confirmationState).toBe(
            "awaiting_answer",
          );
          // A queued transmission that crossed a playback generation
          // cannot be assigned to either reference. Require a clean replay.
          if (delivery === "old playback") await present(3);
          if (delivery === "throw" || delivery === "unknown") await present(2);
          if (delivery === "immediate" || delivery === "drain") {
            // A 233 Hz fundamental closely matches the sent square wave.
            bridge.speech(233);
            bridge.silence();
            expect(bridge.requests).toHaveLength(0);
          }
          bridge.speech(329);
        }
        bridge.silence();
        expect((await respond()).outcome).toBe("ok");
        expect(bridge.requests).toHaveLength(1);
        expect(stack.getSessionState().confirmationState).toBe("consumed");
        expect((await respond()).outcome).toBe("rejected");
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
      } finally {
        bridge.close();
      }
    },
  );

  it.each([7, 10])(
    "screens a dense %i second prompt within the bounded echo scan",
    async (seconds) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const sent: Uint8Array[] = [];
      const player = createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, frame, transmitted) => {
            sent.push(frame.slice());
            transmitted?.();
          },
        },
        async () => makeValidAsteriskWav(seconds * 8000),
      );
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        player,
      );
      try {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(1);
        expect(sent).toHaveLength(seconds * 50);
        expect(bridge.events[0]?.event_type).toBe(
          "confirmation_readback_completed",
        );
        // A reflection of early audio is never independent, even on exhaustion.
        bridge.inbound(reflectReadback(sent, 0.7));
        bridge.silence();
        expect(bridge.requests).toHaveLength(0);
        for (let frame = 0; frame < 5; frame++) bridge.speech(329);
        bridge.silence();
        const result = await bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        if (seconds === 7) {
          expect(bridge.requests).toHaveLength(1);
          expect(bridge.requests[0]?.audio).toHaveLength(800);
          expect(result.outcome).toBe("ok");
        } else {
          expect(bridge.requests).toHaveLength(0);
          expect(result.outcome).toBe("rejected");
          expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
          expect(stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
        }
      } finally {
        bridge.close();
      }
    },
  );

  it.each(["discard", "reconnect", "handoff", "late on reconnect"])(
    "isolates pre-prompt audio on %s",
    async (scenario) => {
      const stack = createRealConfirmationStack();
      let settle: (() => void) | undefined;
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, []),
        undefined,
        false,
        (_id, _frame, sent, discarded) => {
          if (scenario === "discard") return discarded?.();
          if (scenario === "late on reconnect") {
            settle = sent;
            return "queued";
          }
          return sent?.();
        },
      );
      try {
        bridge.followUp([makeSpeechMuLawFrame()]);
        if (scenario === "handoff") {
          const fence = bridge.bridge.get(SESSION_ID)!.fence;
          expect(
            fence.transfer(
              fence.issueAccess("native_voice_provider")!,
              "human",
              "agent",
            ),
          ).toBe(true);
          expect(
            fence.transfer(
              fence.issueAccess("agent")!,
              "ai",
              "native_voice_provider",
            ),
          ).toBe(true);
        }
        if (scenario.includes("reconnect")) {
          bridge.emit({ kind: "reconnected", attempt: 1 });
          settle?.();
        }
        expect(bridge.sentFrames).toHaveLength(scenario === "discard" ? 0 : 1);
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(1);
        bridge.speech();
        bridge.silence();
        expect(bridge.requests).toHaveLength(1);
        expect(
          (
            await bridge.tool({
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_r03_1", decision: "confirm" },
            })
          ).outcome,
        ).toBe("ok");
      } finally {
        bridge.close();
      }
    },
  );

  it.each(["before presentation", "previous rendering", "previous follow-up"])(
    "excludes previously transmitted output (%s) without lending it to the new readback",
    async (source) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const { player, sent } = differentReadbackRenderings(
        source === "previous rendering",
      );
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        player,
      );
      const present = async (count: number) => {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(count);
        expect(sent).toHaveLength(10 * count);
      };
      const confirm = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      try {
        const replay = source !== "before presentation";
        if (replay) await present(1);
        if (source !== "previous rendering") {
          const output = followUpAudio();
          bridge.followUp([
            output.slice(0, 11),
            output.slice(11, 499),
            output.slice(499),
          ]);
        }
        const earlier =
          source === "previous rendering" ? sent.slice() : bridge.sentFrames;
        const returned = Buffer.concat(earlier);
        expect(returned).toHaveLength(1600);
        await present(replay ? 2 : 1);
        expect(returned).not.toEqual(Buffer.concat(sent.slice(-10)));
        for (const wire of [returned, Buffer.concat(sent.slice(-10))]) {
          for (let i = 0; i < wire.length; i += 160)
            bridge.inbound(wire.subarray(i, i + 160));
          bridge.silence();
          const outcome = await confirm();
          expect(bridge.requests).toHaveLength(0);
          expect(outcome.outcome).toBe("rejected");
          expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
          expect(contexts.at(-1)?.sourceUtteranceRefs).toEqual([]);
          expect(stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
        }
        bridge.speech(329);
        bridge.silence();
        expect((await confirm()).outcome).toBe("ok");
        expect(bridge.requests).toHaveLength(1);
        expect(
          contexts.at(-1)?.confirmationUtterance?.startedAfterPlaybackSeq,
        ).toBe(replay ? 2 : 1);
        expect((await confirm()).outcome).toBe("rejected");
      } finally {
        bridge.close();
      }
    },
  );

  it.each([false, true])(
    "does not trust a local speech onset if the player acknowledges completion without a transmitted reference (follow-up=%s)",
    async (followUp) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      let provideReference = false;
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        async (_input, _signal, onTransmitted) => {
          if (provideReference) transmitReadback(onTransmitted);
          return true;
        },
      );
      const present = async () => {
        const count = bridge.events.length;
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(count + 1);
      };
      const confirm = () => {
        bridge.speech(followUp ? 329 : 233);
        bridge.silence();
        return bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      };
      try {
        await present();
        if (followUp) bridge.followUp([followUpAudio()]);
        expect((await confirm()).outcome).toBe("rejected");
        expect(contexts.at(-1)?.confirmationUtterance).toBeUndefined();
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        provideReference = true;
        await present();
        expect((await confirm()).outcome).toBe("ok");
        expect(contexts.at(-1)?.confirmationUtterance?.echoFiltered).toBe(true);
      } finally {
        bridge.close();
      }
    },
  );

  it.each([undefined, null, -1, 0.5, "0", "invalid"])(
    "replays after invalid/legacy watermark %s and accepts fresh real caller speech at epoch zero",
    async (watermark) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
      );
      const present = async () => {
        const count = bridge.events.length;
        expect(
          (
            await bridge.tool({
              name: "present_confirmation",
              args: { proposal_ref: "prop_r03_1" },
            })
          ).outcome,
        ).toBe("ok");
        await bridge.played(count + 1);
      };
      const respond = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      try {
        await present();
        bridge.speech();
        bridge.silence();
        stack.getConfirmations().at(-1)!.evidence =
          watermark === undefined ? {} : { armedAtInputEpoch: watermark };
        expect(await respond()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        await present();
        expect((await respond()).outcome).toBe("rejected");
        bridge.speech();
        bridge.silence();
        expect((await respond()).outcome).toBe("ok");
        expect(contexts.at(-1)?.inputEpoch).toBe(0);
        expect(
          stack.getConfirmations().at(-1)?.evidence.armedAtInputEpoch,
        ).toBe(0);
      } finally {
        bridge.close();
      }
    },
  );

  it.each([
    "absent",
    "invalid",
    "wrong-call",
    "wrong-confirmation",
    "old-seq",
    "wrong-generation",
    "echo",
    "no-request",
    "other-response",
    "other-call",
    "multiple-refs",
    "unbound-ref",
    "future-epoch",
  ])(
    "rejects %s worker metadata and preserves the proposal for valid evidence",
    async (failure) => {
      const stack = createRealConfirmationStack();
      const api = buildApiClient(stack, []);
      const execute = api.executeToolCall;
      let mutate = false;
      api.executeToolCall = async (sid, token, req, signal) => {
        if (mutate) {
          const e = req.trustedContext.confirmationUtterance!;
          if (failure === "absent")
            delete req.trustedContext.confirmationUtterance;
          if (failure === "invalid") e.startedAfterPlaybackSeq = Number.NaN;
          if (failure === "wrong-call") e.callerLegId = "different-session";
          if (failure === "wrong-confirmation")
            e.confirmationId = "different-confirmation";
          if (failure === "old-seq") e.startedAfterPlaybackSeq -= 1;
          if (failure === "wrong-generation") e.playbackGeneration += 1;
          if (failure === "echo") e.echoFiltered = false;
          if (failure === "no-request") e.requestId = "";
          if (failure === "other-response")
            e.providerResponseId = "different-response";
          if (failure === "other-call") e.providerCallId = "different-call";
          if (failure === "multiple-refs")
            req.trustedContext.sourceUtteranceRefs.push("unrelated");
          if (failure === "unbound-ref")
            e.sourceUtteranceRef = "never-observed";
          if (failure === "future-epoch") req.trustedContext.inputEpoch += 1;
        }
        return execute(sid, token, req, signal);
      };
      const bridge = createR03Bridge(SESSION_ID, api);
      const respond = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
      try {
        await bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await bridge.played(1);
        bridge.speech();
        bridge.silence();
        mutate = true;
        expect((await respond()).outcome).toBe("rejected");
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        mutate = false;
        bridge.speech();
        bridge.silence();
        expect((await respond()).outcome).toBe("ok");
      } finally {
        bridge.close();
      }
    },
  );

  it("wires the same confirmation flow through the real attachNativeVoiceCallBridge production entry point (fake PBX source + fake duplex session), not just a direct NativeVoiceCallRoute construction", async () => {
    const stack = createRealConfirmationStack();
    const duplex = createFakeDuplexSession();
    const capturedTrustedContexts: TrustedExecutionContext[] = [];
    const wavRenderer = vi.fn(async () => makeValidAsteriskWav(320));
    const apiClient = buildApiClient(stack, capturedTrustedContexts);
    const executeToolCall = createNativeToolCallExecutor(apiClient);

    class FakeBridgeSource extends EventEmitter implements NativePbxAudioPort {
      sendAudio(
        _sessionId: string,
        _chunk: Uint8Array,
        onTransmitted?: () => void,
      ): void {
        onTransmitted?.();
      }
      flush(): void {}
    }
    const source = new FakeBridgeSource();
    const playConfirmationReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: apiClient,
      playAudio: createPbxConfirmationReadbackAudioPlayer(source, wavRenderer),
    });

    const bridge = attachNativeVoiceCallBridge(
      source as unknown as NativeVoiceCallBridgeSource,
      {
        decision: { enabled: true, reason: "" },
        createDuplexSession: () => duplex.session,
        executeToolCall: (sessionId, toolCall, callId, signal, meta) =>
          executeToolCall(sessionId, toolCall, callId, signal, meta),
        playConfirmationReadback: (sessionId, result, signal, meta) =>
          playConfirmationReadback(sessionId, result, signal, meta),
      },
    );

    source.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    source.emit("media.ready", { sessionId: SESSION_ID });
    source.emit("call.media_attached", { sessionId: SESSION_ID });
    expect(bridge.get(SESSION_ID)).toBeDefined();

    // Pre-readback stale utterance via the bridge's own audio.inbound path.
    source.emit("audio.inbound", {
      sessionId: SESSION_ID,
      chunk: makeSpeechMuLawFrame(),
    });

    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_1",
      itemId: "item_tool_1",
      callId: "call_present_bridge",
      proposal: {
        name: "present_confirmation",
        args: { proposal_ref: "prop_r03_1" },
      },
    });
    await waitFor(() => expect(duplex.appendedEvents).toHaveLength(1));
    expect(stack.getSessionState().confirmationState).toBe("awaiting_answer");

    duplex.emit({
      kind: "tool_proposal",
      responseId: "resp_2",
      itemId: "item_tool_2",
      callId: "call_respond_bridge_stale",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      },
    });
    await waitFor(() => expect(duplex.submittedResults).toHaveLength(2));
    expect(duplex.submittedResults[1]?.result).toMatchObject({
      tool: "respond_to_confirmation",
      outcome: "rejected",
      error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });

    for (let frame = 0; frame < 15; frame++) {
      source.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: new Uint8Array(160).fill(0xff),
      });
    }
    source.emit("audio.inbound", {
      sessionId: SESSION_ID,
      chunk: makeSpeechMuLawFrame(),
    });
    for (let frame = 0; frame < 15; frame++) {
      source.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: new Uint8Array(160).fill(0xff),
      });
    }
    duplex.emit({
      confirmationRequestId: duplex.confirmations[0]!,
      kind: "tool_proposal",
      responseId: "resp_3",
      itemId: "item_tool_3",
      callId: "call_respond_bridge_fresh",
      proposal: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_r03_1", decision: "confirm" },
      },
    });
    await waitFor(() => expect(duplex.submittedResults).toHaveLength(3));
    expect(duplex.submittedResults[2]?.result.outcome).toBe("ok");
    expect(stack.getSessionState().inputEpoch).toBe(0);
    bridge.close();
  });

  it.each([
    "onset",
    "provider onset",
    "ended",
    "replay",
    "request_handoff",
    "unrelated confirm",
    "fence transfer",
  ] as const)(
    "revokes in-flight confirmation before API delivery on %s without consuming, then accepts fresh answer",
    async (trigger) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const baseApi = buildApiClient(stack, contexts);
      const send = baseApi.executeToolCall;
      let intercepted = false;
      let httpSignalAborted = false;
      let decisionSignalAborted = false;
      let apiCallsForConfirm = 0;

      const client = new VoiceApiClient(
        {
          baseUrl: "https://fake.invalid",
          fetchImpl: async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              toolCall: VoiceAgentToolCall;
            } & Parameters<typeof send>[2];
            if (
              req.toolCall.name === "respond_to_confirmation" &&
              req.toolCall.args.proposal_ref === "prop_r03_1"
            ) {
              if (!intercepted) {
                intercepted = true;
                const signal = init?.signal as AbortSignal;
                if (trigger === "onset") {
                  bridge.speech(329);
                  bridge.silence();
                } else if (trigger === "provider onset") {
                  bridge.emit({
                    kind: "input_speech_started",
                    itemId: "prov_onset",
                  });
                } else if (trigger === "ended") {
                  bridge.emit({
                    kind: "ended",
                    reason: "closed_by_provider",
                  });
                } else if (trigger === "replay") {
                  bridge.emit({
                    kind: "tool_proposal",
                    callId: "replay_present",
                    itemId: "item_replay",
                    responseId: "resp_replay",
                    proposal: {
                      name: "present_confirmation",
                      args: { proposal_ref: "prop_r03_1" },
                    },
                  });
                } else if (trigger === "request_handoff") {
                  bridge.emit({
                    kind: "tool_proposal",
                    callId: "handoff_call",
                    itemId: "item_handoff",
                    responseId: "resp_handoff",
                    proposal: {
                      name: "request_handoff",
                      args: {
                        initiated_by: "customer_request",
                        reason_summary: "caller_requested_agent",
                        customer_goal: "speak_with_agent",
                      },
                    },
                  });
                } else if (trigger === "unrelated confirm") {
                  bridge.emit({
                    kind: "tool_proposal",
                    callId: "unrelated_confirm",
                    itemId: "item_unrelated",
                    responseId: "resp_unrelated",
                    proposal: {
                      name: "respond_to_confirmation",
                      args: { proposal_ref: "prop_other", decision: "confirm" },
                    },
                  });
                } else if (trigger === "fence transfer") {
                  const fence = bridge.bridge.get(SESSION_ID)!.fence;
                  fence.transfer(
                    fence.issueAccess("native_voice_provider")!,
                    "human",
                    "agent",
                  );
                }
                decisionSignalAborted = bridge.requests[0]!.signal.aborted;
                httpSignalAborted = signal.aborted;
                signal.throwIfAborted();
              }
              apiCallsForConfirm += 1;
            }
            const data = await send(
              SESSION_ID,
              "fixture",
              req,
              init?.signal as AbortSignal | undefined,
            );
            return Response.json({ data });
          },
        },
        { getToken: async () => "fixture" },
      );
      baseApi.executeToolCall = client.executeToolCall.bind(client);

      const bridge = createR03Bridge(SESSION_ID, baseApi);
      try {
        const args = { proposal_ref: "prop_r03_1" };
        await bridge.tool({ name: "present_confirmation", args });
        await bridge.played(1);
        bridge.speech();
        bridge.silence();

        const firstResult = await bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
        expect(decisionSignalAborted).toBe(true);
        expect(httpSignalAborted).toBe(true);
        expect(apiCallsForConfirm).toBe(0);
        expect(firstResult).toMatchObject({
          tool: "respond_to_confirmation",
          outcome: "pending",
          error_code: "OPERATION_PENDING",
          suggested_next_actions: ["get_operation_status"],
        });
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );

        if (trigger === "onset") {
          expect(bridge.requests).toHaveLength(2);
          const secondResult = await bridge.tool(
            {
              name: "respond_to_confirmation",
              args: { ...args, decision: "confirm" },
            },
            bridge.requests[1]!.requestId,
          );
          expect(secondResult.outcome).toBe("ok");
          expect(stack.getProposal("prop_r03_1")?.status).toBe("consumed");
        }
      } finally {
        bridge.close();
      }
    },
  );

  it("never calls fetchImpl when VoiceApiClient.executeToolCall receives an already-aborted signal", async () => {
    let fetchCalls = 0;
    const client = new VoiceApiClient(
      {
        baseUrl: "https://fake.invalid",
        fetchImpl: async () => {
          fetchCalls += 1;
          return Response.json({ data: {} });
        },
      },
      { getToken: async () => "fixture" },
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.executeToolCall(
        SESSION_ID,
        "token",
        {
          toolCall: {
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_r03_1", decision: "confirm" },
          },
          trustedContext: {
            voiceSessionId: SESSION_ID,
            resourceScopeId: SCOPE_ID,
            routeProfileVersion: 1,
            controlOwner: "ai",
            leaseEpoch: 1,
            sessionVersion: 1,
            providerConnectionGeneration: 1,
            providerResponseId: "resp_aborted",
            providerCallId: "call_aborted",
            executionRef: "exec_aborted",
            sourceUtteranceRefs: ["utt_1"],
            inputEpoch: 0,
            lastProcessedInputSequence: 0,
          },
        },
        controller.signal,
      ),
    ).rejects.toThrow(/aborted/i);
    expect(fetchCalls).toBe(0);
  });

  it("preserves already-accepted confirmation when HTTP aborts after API commit without rolling back", async () => {
    const stack = createRealConfirmationStack();
    const contexts: TrustedExecutionContext[] = [];
    const baseApi = buildApiClient(stack, contexts);
    const send = baseApi.executeToolCall;

    const client = new VoiceApiClient(
      {
        baseUrl: "https://fake.invalid",
        fetchImpl: async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as Parameters<
            typeof send
          >[2];
          const data = await send(
            SESSION_ID,
            "fixture",
            req,
            init?.signal as AbortSignal | undefined,
          );
          if (req.toolCall.name === "respond_to_confirmation") {
            // Simulate caller speech arriving after API durably accepted, before HTTP reply completes.
            bridge.speech(329);
            bridge.silence();
            (init?.signal as AbortSignal).throwIfAborted();
          }
          return Response.json({ data });
        },
      },
      { getToken: async () => "fixture" },
    );
    baseApi.executeToolCall = client.executeToolCall.bind(client);

    const bridge = createR03Bridge(SESSION_ID, baseApi);
    try {
      const args = { proposal_ref: "prop_r03_1" };
      await bridge.tool({ name: "present_confirmation", args });
      await bridge.played(1);
      bridge.speech();
      bridge.silence();

      const result = await bridge.tool({
        name: "respond_to_confirmation",
        args: { ...args, decision: "confirm" },
      });
      expect(result).toMatchObject({
        tool: "respond_to_confirmation",
        outcome: "pending",
        error_code: "OPERATION_PENDING",
        suggested_next_actions: ["get_operation_status"],
      });
      // Durable commit is preserved (not rolled back or treated as rejected).
      expect(stack.getProposal("prop_r03_1")?.status).toBe("consumed");
      expect(stack.getSessionState().confirmationState).toBe("consumed");
    } finally {
      bridge.close();
    }
  });

  it.each([
    [40, 0.85],
    [40, 1.0],
    [40, 0.7],
    [32, 0.85],
    [9, 0.7],
    [80, 0.85],
    [160, 0.85],
    [240, 0.85],
  ] as const)(
    "rejects Mandarin WAV two-path reflection at delay %i samples and gain %s, then accepts fresh speech(329)",
    async (delay, gain) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const transmitted: Uint8Array[] = [];
      const seedPcm = muLawToPcm16(
        readFileSync("tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw"),
      );
      const wav = makeValidAsteriskWav(4800);
      for (let i = 0; i < 4800; i += 1) {
        new DataView(wav.buffer).setInt16(44 + 2 * i, seedPcm[i]!, true);
      }
      const player = createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, frame, onTransmitted) => {
            transmitted.push(frame.slice());
            onTransmitted?.();
          },
        },
        async () => wav,
      );
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        player,
      );
      try {
        const args = { proposal_ref: "prop_r03_1" };
        await bridge.tool({ name: "present_confirmation", args });
        await bridge.played(1);
        const playedPcm = muLawToPcm16(Buffer.concat(transmitted));
        for (let j = 960; j < 1760; j += 160) {
          bridge.inbound(
            pcm16ToMuLaw(
              Int16Array.from({ length: 160 }, (_, i) =>
                Math.round(
                  0.55 * (playedPcm[j + i]! + gain * playedPcm[j + i - delay]!),
                ),
              ),
            ),
          );
        }
        bridge.silence();
        expect(bridge.requests).toHaveLength(0);
        const echoResult = await bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
        expect(echoResult).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );

        bridge.speech(329);
        bridge.silence();
        const freshResult = await bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
        expect(freshResult.outcome).toBe("ok");
        expect(bridge.requests).toHaveLength(1);
        expect(stack.getProposal("prop_r03_1")?.status).toBe("consumed");
      } finally {
        bridge.close();
      }
    },
  );

  it.each([
    [2945, 40, 1],
    [3360, 96, 0.85],
    [3200, 80, -1],
  ] as const)(
    "rejects single-packet Mandarin WAV two-path reflection at j=%i delay=%i gain=%s, then accepts fresh speech(329)",
    async (j, delay, gain) => {
      const stack = createRealConfirmationStack();
      const contexts: TrustedExecutionContext[] = [];
      const transmitted: Uint8Array[] = [];
      const seedPcm = muLawToPcm16(
        readFileSync("tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw"),
      );
      const wav = makeValidAsteriskWav(4800);
      for (let i = 0; i < 4800; i += 1) {
        new DataView(wav.buffer).setInt16(44 + 2 * i, seedPcm[i]!, true);
      }
      const player = createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, frame, onTransmitted) => {
            transmitted.push(frame.slice());
            onTransmitted?.();
          },
        },
        async () => wav,
      );
      const bridge = createR03Bridge(
        SESSION_ID,
        buildApiClient(stack, contexts),
        player,
      );
      try {
        const args = { proposal_ref: "prop_r03_1" };
        await bridge.tool({ name: "present_confirmation", args });
        await bridge.played(1);
        const playedPcm = muLawToPcm16(Buffer.concat(transmitted));
        bridge.inbound(
          pcm16ToMuLaw(
            Int16Array.from({ length: 160 }, (_, i) =>
              Math.round(
                0.55 * (playedPcm[j + i]! + gain * playedPcm[j + i - delay]!),
              ),
            ),
          ),
        );
        bridge.silence();
        expect(bridge.requests).toHaveLength(0);
        const echoResult = await bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
        expect(echoResult).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );

        bridge.speech(329);
        bridge.silence();
        const freshResult = await bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
        expect(freshResult.outcome).toBe("ok");
        expect(bridge.requests).toHaveLength(1);
        expect(stack.getProposal("prop_r03_1")?.status).toBe("consumed");
      } finally {
        bridge.close();
      }
    },
  );

  describe("VoiceConfirmationService transactional abort signal barrier", () => {
    function createSignalTestFixture(options?: {
      onLock?: () => Promise<void>;
      withReceipt?: boolean;
    }) {
      const stack = createRealConfirmationStack();
      const confirmationId = "conf_tx_sig_1";
      const proposal = stack.getProposal("prop_r03_1")!;
      proposal.status = "awaiting_confirmation";
      const confirmations = stack.getConfirmations();
      confirmations.push({
        confirmationId,
        voiceSessionId: SESSION_ID,
        intentId: proposal.intentId,
        draftVersion: 1,
        action: proposal.effect,
        proposalId: proposal.proposalId,
        confirmationPurpose: proposal.confirmationPurpose,
        state: "awaiting_answer",
        armedAfterPlaybackSeq: 1,
        playbackGeneration: 1,
        decision: null,
        sourceUtteranceRefs: [],
        confirmedAt: null,
        expiresAt: "2030-01-01T00:00:00.000Z",
        evidence: { armedAtInputEpoch: 0 },
      });

      let receiptCommitted = false;
      const baseRepo = (
        stack.confirmationService as unknown as {
          repository: VoiceBookingRepository;
        }
      ).repository;
      const origWithTx = baseRepo.withTransaction.bind(baseRepo);
      baseRepo.withTransaction = async <T>(
        fn: Parameters<VoiceBookingRepository["withTransaction"]>[0],
      ) =>
        origWithTx(async (tx) => {
          const wrappedTx = {
            query: async (sql: string, params?: unknown[]) => {
              if (sql.includes("FOR UPDATE") && options?.onLock) {
                await options.onLock();
              }
              if (
                sql.includes("FROM voice.confirmation") &&
                sql.includes("WHERE voice_session_id = $1 AND proposal_id = $2")
              ) {
                return {
                  rows: [{ confirmation_id: confirmationId }],
                  rowCount: 1,
                };
              }
              if (
                options?.withReceipt &&
                receiptCommitted &&
                sql.includes("FROM voice.intent")
              ) {
                return {
                  rows: [
                    {
                      intent_id: proposal.intentId,
                      task_ref: "task_tx_1",
                      operation_ref: proposal.operationRef,
                      action: proposal.effect,
                      effect: proposal.effect,
                      target_resource_type: "order",
                      target_resource_ref: "order_tx_1",
                      bound_order_id: "order_tx_1",
                      intent_status: "executed",
                      intent_updated_at: "2026-12-14T00:00:00.000Z",
                      command_id: "cmd_tx_1",
                      brand_id: "brand_1",
                      call_id: "call_tx_1",
                      receipt_status: "succeeded",
                      order_id: "order_tx_1",
                      result_version: 1,
                      error_code: null,
                      receipt_updated_at: "2026-12-14T00:00:00.000Z",
                    },
                  ],
                  rowCount: 1,
                };
              }
              return tx.query(sql, params);
            },
          };
          return fn(wrappedTx as never);
        }) as Promise<T>;

      const trustedContext: TrustedExecutionContext = {
        executionRef: "exec_tx_sig_1",
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 3,
        inputEpoch: 0,
        lastProcessedInputSequence: 0,
        sourceUtteranceRefs: ["utt_tx_1"],
        providerConnectionGeneration: 1,
        providerResponseId: "resp_tx_1",
        providerCallId: "call_tx_1",
        confirmationUtterance: {
          requestId: "33333333-3333-4333-8333-333333333333",
          providerResponseId: "resp_tx_1",
          providerItemId: "item_tx_1",
          providerCallId: "call_tx_1",
          sourceUtteranceRef: "utt_tx_1",
          callerLegId: SESSION_ID,
          confirmationId,
          startedAfterPlaybackSeq: 1,
          playbackGeneration: 1,
          echoFiltered: true,
        },
      };

      return {
        stack,
        confirmationId,
        trustedContext,
        markReceiptCommitted: () => {
          receiptCommitted = true;
        },
      };
    }

    it("rejects before transaction acceptance when signal is already aborted, leaving proposal awaiting_confirmation", async () => {
      const f = createSignalTestFixture();
      const abort = new AbortController();
      abort.abort();
      const onConfirmed = vi.fn();

      const res =
        await f.stack.confirmationService.respondToProposalConfirmation({
          voiceSessionId: SESSION_ID,
          proposalRef: "prop_r03_1",
          decision: "confirm",
          trustedContext: f.trustedContext,
          signal: abort.signal,
          onConfirmed,
        });

      expect(res).toMatchObject({
        ok: false,
        errorCode: "NEWER_INPUT_PENDING",
      });
      expect(onConfirmed).not.toHaveBeenCalled();
      expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
      expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
    });

    it("rejects without consuming when signal aborts while waiting for SELECT ... FOR UPDATE", async () => {
      const abort = new AbortController();
      const f = createSignalTestFixture({
        onLock: async () => {
          abort.abort();
        },
      });
      const onConfirmed = vi.fn();

      const res =
        await f.stack.confirmationService.respondToProposalConfirmation({
          voiceSessionId: SESSION_ID,
          proposalRef: "prop_r03_1",
          decision: "confirm",
          trustedContext: f.trustedContext,
          signal: abort.signal,
          onConfirmed,
        });

      expect(res).toMatchObject({
        ok: false,
        errorCode: "NEWER_INPUT_PENDING",
      });
      expect(onConfirmed).not.toHaveBeenCalled();
      expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
      expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
        "awaiting_confirmation",
      );
    });

    it("commits and recovers receipt when signal aborts after durable acceptance inside onConfirmed", async () => {
      const abort = new AbortController();
      const f = createSignalTestFixture({ withReceipt: true });

      const res =
        await f.stack.confirmationService.respondToProposalConfirmation({
          voiceSessionId: SESSION_ID,
          proposalRef: "prop_r03_1",
          decision: "confirm",
          trustedContext: f.trustedContext,
          signal: abort.signal,
          onConfirmed: async () => {
            f.markReceiptCommitted();
            abort.abort();
            return { ok: true, orderId: "order_tx_1" };
          },
        });

      expect(res).toMatchObject({
        ok: true,
        status: "accepted",
        confirmationId: f.confirmationId,
        executionResult: { ok: true, orderId: "order_tx_1" },
      });
      expect(f.stack.getConfirmations()[0]?.state).toBe("consumed");
      expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");

      const replayOnConfirmed = vi.fn();
      const replay =
        await f.stack.confirmationService.respondToProposalConfirmation({
          voiceSessionId: SESSION_ID,
          proposalRef: "prop_r03_1",
          decision: "confirm",
          trustedContext: f.trustedContext,
          signal: abort.signal,
          onConfirmed: replayOnConfirmed,
        });

      expect(replayOnConfirmed).not.toHaveBeenCalled();
      expect(replay).toMatchObject({
        ok: true,
        status: "accepted",
        idempotentReplay: true,
        recoveredReceipt: {
          resourceRef: "order_tx_1",
          state: "succeeded",
        },
      });
    });
  });

  describe("VoiceBookingController + VoiceDomainToolPorts HTTP lifecycle and transactional revocation", () => {
    function createHttpMocks() {
      const req = Object.assign(new EventEmitter(), {
        aborted: false,
        complete: true,
        destroyed: false,
      });
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        writableFinished: false,
        finished: false,
        destroyed: false,
        closed: false,
      });
      return { req, res };
    }

    function createControllerLifecycleFixture(options?: {
      player?: Parameters<typeof createR03Bridge>[2];
      onLock?: (sql: string) => Promise<void>;
      onRespondCommitted?: (controls: {
        req: ReturnType<typeof createHttpMocks>["req"];
        res: ReturnType<typeof createHttpMocks>["res"];
      }) => void;
      fetchHandler?: (ctx: {
        rawReq: unknown;
        signal: AbortSignal | undefined;
        req: ReturnType<typeof createHttpMocks>["req"];
        res: ReturnType<typeof createHttpMocks>["res"];
        deliver: () => ReturnType<VoiceBookingController["executeToolCall"]>;
      }) => Promise<Response>;
    }) {
      const stack = createRealConfirmationStack();
      const proposal = stack.getProposal("prop_r03_1")!;
      proposal.effect = "schedule_callback" as never;
      proposal.confirmationPurpose = "schedule_callback";
      (proposal as unknown as Record<string, unknown>).taskRef = "task_ctrl_1";
      (proposal as unknown as Record<string, unknown>).resourceRefs = [];
      (proposal as unknown as Record<string, unknown>).locationEvidenceRefs =
        [];
      (proposal as unknown as Record<string, unknown>).payload = {
        callbackWindow: "今天稍後",
        pendingGoal: "確認接送地址",
      };

      const baseRepo = (
        stack.confirmationService as unknown as {
          repository: VoiceBookingRepository;
        }
      ).repository;
      let committedCallbackId: string | null = null;
      let transaction: Promise<unknown> | undefined;
      const origWithTx = baseRepo.withTransaction.bind(baseRepo);
      const repoRecord = baseRepo as unknown as Record<string, unknown>;
      repoRecord.withTransaction = async <T>(
        fn: Parameters<VoiceBookingRepository["withTransaction"]>[0],
      ) =>
        origWithTx(async (tx) => {
          const wrappedTx = {
            query: async (sql: string, params?: unknown[]) => {
              // A write also has to acquire the row lock if no locking read
              // preceded it. Block the first attempt, as PostgreSQL would.
              if (
                sql.includes("FOR UPDATE") ||
                sql.includes("SET state = 'consumed'")
              ) {
                await options?.onLock?.(sql);
              }
              if (
                sql.includes("FROM voice.confirmation") &&
                sql.includes("WHERE voice_session_id = $1 AND proposal_id = $2")
              ) {
                const match = [...stack.getConfirmations()]
                  .reverse()
                  .find((c) => c.proposalId === params?.[1]);
                return {
                  rows: match
                    ? [{ confirmation_id: match.confirmationId }]
                    : [],
                  rowCount: match ? 1 : 0,
                };
              }
              if (committedCallbackId && sql.includes("FROM voice.intent")) {
                return {
                  rows: [
                    {
                      intent_id: proposal.intentId,
                      task_ref: "task_ctrl_1",
                      operation_ref: proposal.operationRef,
                      action: "schedule_callback",
                      effect: "schedule_callback",
                      target_resource_type: "callback",
                      target_resource_ref: committedCallbackId,
                      bound_order_id: null,
                      intent_status: "committed",
                      intent_updated_at: "2026-12-14T00:00:00.000Z",
                      command_id: null,
                      brand_id: "brand-ctrl-1",
                      call_id: "call-r03-f02-1",
                      receipt_status: "succeeded",
                      order_id: null,
                      result_version: 1,
                      error_code: null,
                      receipt_updated_at: "2026-12-14T00:00:00.000Z",
                    },
                  ],
                  rowCount: 1,
                };
              }
              return tx.query(sql, params);
            },
          };
          transaction = fn(wrappedTx as never);
          return transaction;
        }) as Promise<T>;
      repoRecord.findResourceScopeById = async (scopeId: string) =>
        scopeId === SCOPE_ID
          ? {
              scopeId: SCOPE_ID,
              brandId: "brand-ctrl-1",
              status: "active",
              runtimeMapping: {},
            }
          : null;
      repoRecord.bindIntentResource = async (input: {
        targetResourceRef?: string;
      }) => {
        if (input.targetResourceRef) {
          committedCallbackId = input.targetResourceRef;
        }
      };
      repoRecord.upsertCallResourceLink = async () => undefined;
      repoRecord.appendApplicationEvent = async () => undefined;

      const sessionRepository = {
        findAssertedCallerPhone: async () => "0912345678",
      } as unknown as VoiceSessionRepository;
      const callbacks = new VoiceCallbackService(sessionRepository);
      const callbackTasks = (
        callbacks as unknown as { tasks: Map<string, unknown> }
      ).tasks;

      const capabilityEnvelope = makeCapabilityEnvelope("tok-ctrl-1");
      const guard = {
        authenticate: async () => capabilityEnvelope.claims,
      } as unknown as VoiceCapabilityGuard;
      const authorization = {
        listAuthorizedOrderIds: async () => [],
      } as unknown as VoiceBookingAuthorizationService;
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        guard,
        {} as VoiceSessionService,
        baseRepo,
        authorization,
        {} as VoiceHandoffService,
        undefined,
        undefined,
        undefined,
        {} as VoiceContactService,
        sessionRepository,
        {} as VoiceBookingDraftService,
        stack.confirmationService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        callbacks,
      );

      const trackedControls: Array<ReturnType<typeof createHttpMocks>> = [];
      const httpClient = new VoiceApiClient(
        {
          baseUrl: "https://fake.invalid",
          fetchImpl: async (_url, init) => {
            const rawReq = JSON.parse(String(init?.body ?? "{}"));
            const { req, res } = createHttpMocks();
            trackedControls.push({ req, res });
            const signal = init?.signal as AbortSignal | undefined;
            const onAbort = () => {
              if (!res.writableEnded) {
                res.emit("close");
              }
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            const deliver = () =>
              controller.executeToolCall(
                SESSION_ID,
                { authorization: "Bearer tok-ctrl-1" },
                rawReq,
                "req-ctrl-1",
                req,
                res,
              );
            try {
              if (options?.fetchHandler) {
                return await options.fetchHandler({
                  rawReq,
                  signal,
                  req,
                  res,
                  deliver,
                });
              }
              const envelope = await deliver();
              options?.onRespondCommitted?.({ req, res });
              res.writableEnded = true;
              res.emit("close");
              return Response.json(envelope);
            } finally {
              signal?.removeEventListener("abort", onAbort);
            }
          },
        },
        { getToken: async () => "fixture" },
      );

      const api: Pick<
        VoiceApiClient,
        | "getSession"
        | "issueCapability"
        | "executeToolCall"
        | "markConfirmationReadbackCompleted"
      > = {
        getSession: async () => ({ session: stack.getSessionState() }) as never,
        issueCapability: async () => capabilityEnvelope,
        executeToolCall: httpClient.executeToolCall.bind(httpClient),
        markConfirmationReadbackCompleted: async (
          _sid,
          _token,
          confirmationId,
          meta,
        ) => ({
          confirmationId,
          ...meta,
          armed: await stack.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: SESSION_ID,
            confirmationId,
            ...meta,
          }),
        }),
      };

      const bridge = createR03Bridge(SESSION_ID, api, options?.player);
      return {
        stack,
        controller,
        bridge,
        trackedControls,
        transaction: () => transaction,
        callbackCount: () => callbackTasks.size,
        listenerTotal: () =>
          trackedControls.reduce(
            (sum, { req, res }) =>
              sum +
              req.listenerCount("aborted") +
              req.listenerCount("close") +
              res.listenerCount("close"),
            0,
          ),
      };
    }

    async function assertControllerRejectsReflection(
      player: NonNullable<Parameters<typeof createR03Bridge>[2]>,
      echoFrames: () => Uint8Array[],
    ) {
      const { bridge, stack, callbackCount } = createControllerLifecycleFixture(
        { player },
      );
      const args = { proposal_ref: "prop_r03_1" };
      const confirm = () =>
        bridge.tool({
          name: "respond_to_confirmation",
          args: { ...args, decision: "confirm" },
        });
      try {
        await bridge.tool({ name: "present_confirmation", args });
        await bridge.played(1);
        for (const frame of echoFrames()) bridge.inbound(frame);
        bridge.silence();
        expect(await confirm()).toMatchObject({
          outcome: "rejected",
          error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        });
        expect(bridge.requests).toHaveLength(0);
        expect(callbackCount()).toBe(0);
        expect(stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
        expect(stack.getProposal(args.proposal_ref)?.status).toBe(
          "awaiting_confirmation",
        );
        bridge.speech(329);
        bridge.silence();
        expect((await confirm()).outcome).toBe("ok");
        expect(bridge.requests).toHaveLength(1);
        expect(bridge.requests[0]?.audio).toEqual(makeSpeechMuLawFrame(329));
        expect(callbackCount()).toBe(1);
        expect(stack.getProposal(args.proposal_ref)?.status).toBe("consumed");
      } finally {
        bridge.close();
      }
    }

    it.each(threePathCases)(
      "rejects only three-path TTS via %s (%i samples in %i), then accepts one distinct caller",
      async (kind, samples, total) => {
        const { sent, player } = mandarinReadback(kind, samples, total);
        await assertControllerRejectsReflection(player, () => {
          expect(sent).toHaveLength(total / 160);
          return threePathEcho(sent, samples);
        });
      },
    );

    it.each(cancellingEchoCases)(
      "rejects cancelling three-path TTS via %s (%i samples in %i) at %i for %i packet(s) before fresh speech",
      async (kind, samples, total, start, packets) => {
        const { sent, player } = mandarinReadback(kind, samples, total);
        await assertControllerRejectsReflection(player, () => {
          expect(sent).toHaveLength(total / 160);
          return threePathEcho(sent, samples, {
            start,
            packets,
            first: 12,
            second: 48,
          });
        });
      },
    );

    it.each([
      ["wav", 1],
      ["native", 1],
      ["wav", 2],
      ["native", 2],
    ] as const)(
      "accepts a fresh short answer after %s plays the same 52000 samples %i time(s)",
      async (kind, times) => {
        const { sent, player } = mandarinReadback(kind, 52000, 52000);
        const { bridge, stack, callbackCount } =
          createControllerLifecycleFixture({ player });
        const args = { proposal_ref: "prop_r03_1" };
        try {
          for (let seq = 1; seq <= times; seq++) {
            await bridge.tool({ name: "present_confirmation", args });
            await bridge.played(seq);
            expect(bridge.events.at(-1)?.event_type).toBe(
              "confirmation_readback_completed",
            );
          }
          expect(sent).toHaveLength(325 * times);
          expect(bridge.requests).toHaveLength(0);
          bridge.speech(329);
          bridge.silence();
          const result = await bridge.tool({
            name: "respond_to_confirmation",
            args: { ...args, decision: "confirm" },
          });
          expect(result.outcome).toBe("ok");
          expect(bridge.requests).toHaveLength(1);
          expect(bridge.requests[0]?.audio).toEqual(makeSpeechMuLawFrame(329));
          expect(stack.getProposal(args.proposal_ref)?.status).toBe("consumed");
          expect(callbackCount()).toBe(1);
        } finally {
          bridge.close();
        }
      },
    );

    it.each(longReflectionCases)(
      "rejects only reflected audio after an 8s readback at j=%i delay=%i gain=%s samples=%i, then accepts one new caller",
      async (j, delay, gain, samples) => {
        const { sent, player, reflection } = longReadback(samples);
        await assertControllerRejectsReflection(player, () => {
          expect(sent).toHaveLength(400);
          return [reflection(j, delay, gain)];
        });
      },
    );

    it("ignores normal post-body req close (complete=true) and normal res close, commits once, and cleans up listeners", async () => {
      const f = createControllerLifecycleFixture({
        fetchHandler: async ({ req, res, deliver }) => {
          req.complete = true;
          req.emit("close");
          const envelope = await deliver();
          res.writableEnded = true;
          res.emit("close");
          return Response.json(envelope);
        },
      });
      try {
        await f.bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await f.bridge.played(1);
        f.bridge.speech(329);
        f.bridge.silence();

        const res = await f.bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        expect(res.outcome).toBe("ok");
        expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");
        expect(f.callbackCount()).toBe(1);
        expect(f.listenerTotal()).toBe(0);
      } finally {
        f.bridge.close();
      }
    });

    it("revokes in-flight confirmation when fetch delivers after new speech onset, leaving proposal awaiting_confirmation until fresh bound answer", async () => {
      let intercepted = false;
      let deliveryPromise:
        | ReturnType<VoiceBookingController["executeToolCall"]>
        | undefined;
      const f = createControllerLifecycleFixture({
        fetchHandler: async ({ rawReq, signal, deliver }) => {
          const parsed = voiceToolExecutionRequestSchema.parse(rawReq);
          if (
            parsed.toolCall.name === "respond_to_confirmation" &&
            !intercepted
          ) {
            intercepted = true;
            deliveryPromise = deliver();
            deliveryPromise.catch(() => undefined);
            f.bridge.speech(329);
            f.bridge.silence();
            signal?.throwIfAborted();
          }
          return Response.json(await deliver());
        },
      });
      try {
        await f.bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await f.bridge.played(1);
        f.bridge.speech();
        f.bridge.silence();

        const first = await f.bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        expect(first).toMatchObject({
          outcome: "pending",
          error_code: "OPERATION_PENDING",
        });
        await expect(deliveryPromise).rejects.toThrow("voice_aborted");
        await Promise.resolve();

        expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
        expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        expect(f.callbackCount()).toBe(0);
        expect(f.listenerTotal()).toBe(0);

        expect(f.bridge.requests).toHaveLength(2);
        const second = await f.bridge.tool(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_r03_1", decision: "confirm" },
          },
          f.bridge.requests[1]!.requestId,
        );
        expect(second.outcome).toBe("ok");
        expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");
        expect(f.callbackCount()).toBe(1);
        expect(f.listenerTotal()).toBe(0);
      } finally {
        f.bridge.close();
      }
    });

    it.each(
      ["onset", "provider_onset", "ended"].flatMap((trigger) => [
        [trigger, "session"],
        [trigger, "confirmation"],
      ]),
    )(
      "revokes in-flight confirmation waiting on SELECT ... FOR UPDATE when %s aborts HTTP lifecycle, with zero mutations and clean listeners (voice.%s)",
      async (trigger, target) => {
        let lockActive = false;
        let lockEntered!: () => void;
        const enteredLock = new Promise<void>((resolve) => {
          lockEntered = resolve;
        });
        let releaseLock!: () => void;
        const lockGate = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        let blockedSql = "";
        let httpSignal: AbortSignal | undefined;
        const f = createControllerLifecycleFixture({
          onLock: async (sql) => {
            if (lockActive && sql.includes(`voice.${target}`)) {
              blockedSql = sql;
              lockEntered();
              await lockGate;
            }
          },
          fetchHandler: async ({ rawReq, signal, deliver }) => {
            const parsed = voiceToolExecutionRequestSchema.parse(rawReq);
            if (parsed.toolCall.name === "respond_to_confirmation")
              httpSignal = signal;
            return Response.json(await deliver());
          },
        });

        try {
          await f.bridge.tool({
            name: "present_confirmation",
            args: { proposal_ref: "prop_r03_1" },
          });
          await f.bridge.played(1);
          f.bridge.speech();
          f.bridge.silence();

          lockActive = true;
          const pendingRespond = f.bridge.tool({
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_r03_1", decision: "confirm" },
          });
          await enteredLock;
          const transaction = f.transaction();
          expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
          expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
          expect(f.callbackCount()).toBe(0);

          if (trigger === "onset") {
            f.bridge.speech(329);
            f.bridge.silence();
          } else if (trigger === "provider_onset") {
            f.bridge.emit({
              kind: "input_speech_started",
              itemId: "prov_lock_1",
            });
          } else {
            f.bridge.emit({
              kind: "ended",
              reason: "closed_by_provider",
            });
          }

          const first = await pendingRespond;
          expect(first).toMatchObject({
            outcome: "pending",
            error_code: "OPERATION_PENDING",
          });

          expect(f.bridge.requests[0]?.signal.aborted).toBe(true);
          expect(httpSignal?.aborted).toBe(true);
          lockActive = false;
          releaseLock();
          // The gateway may have already returned voice_aborted. Await the
          // service transaction itself before inspecting the side effects.
          expect(await transaction).toMatchObject({
            ok: false,
            errorCode: "NEWER_INPUT_PENDING",
          });
          expect(blockedSql).toContain("FOR UPDATE");

          expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
          expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
          expect(f.callbackCount()).toBe(0);
          expect(f.listenerTotal()).toBe(0);

          if (trigger === "onset") {
            expect(f.bridge.requests).toHaveLength(2);
            const second = await f.bridge.tool(
              {
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_r03_1", decision: "confirm" },
              },
              f.bridge.requests[1]!.requestId,
            );
            expect(second.outcome).toBe("ok");
            expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");
            expect(f.callbackCount()).toBe(1);
          } else if (trigger === "provider_onset") {
            f.bridge.speech(329);
            f.bridge.silence();
            expect(f.bridge.requests).toHaveLength(2);
            const second = await f.bridge.tool(
              {
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_r03_1", decision: "confirm" },
              },
              f.bridge.requests[1]!.requestId,
            );
            expect(second.outcome).toBe("ok");
            expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");
            expect(f.callbackCount()).toBe(1);
          }
        } finally {
          releaseLock?.();
          f.bridge.close();
        }
      },
    );

    it("rejects pre-aborted or req-aborted/premature-req-close requests without consuming and cleans up listeners", async () => {
      let releaseLock: (() => void) | undefined;
      let lockEntered: (() => void) | undefined;
      let lockActive = false;
      const f = createControllerLifecycleFixture({
        onLock: async () => {
          if (lockActive) {
            lockEntered?.();
            await new Promise<void>((resolve) => {
              releaseLock = resolve;
            });
          }
        },
      });
      try {
        await f.bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await f.bridge.played(1);
        f.bridge.speech();
        f.bridge.silence();
        const trustedContext = {
          executionRef: "exec_req_abort_1",
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          controlOwner: "ai" as const,
          leaseEpoch: 1,
          sessionVersion: 3,
          inputEpoch: 0,
          lastProcessedInputSequence: 0,
          sourceUtteranceRefs: [f.bridge.requests[0]!.requestId],
          providerConnectionGeneration: 1,
          providerResponseId: "resp-1",
          providerCallId: "call-1",
          confirmationUtterance: {
            requestId: f.bridge.requests[0]!.requestId,
            providerResponseId: "resp-1",
            providerItemId: "item-1",
            providerCallId: "call-1",
            sourceUtteranceRef: f.bridge.requests[0]!.requestId,
            callerLegId: SESSION_ID,
            confirmationId: f.stack.getConfirmations()[0]!.confirmationId,
            startedAfterPlaybackSeq: 1,
            playbackGeneration: 1,
            echoFiltered: true,
          },
        };
        const reqBody = {
          toolCall: {
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_r03_1", decision: "confirm" },
          },
          trustedContext,
        };

        const preAbortedReq = Object.assign(new EventEmitter(), {
          aborted: true,
          complete: false,
          destroyed: true,
        });
        const preRes = Object.assign(new EventEmitter(), {
          writableEnded: false,
          writableFinished: false,
          finished: false,
        });
        await expect(
          f.controller.executeToolCall(
            SESSION_ID,
            { authorization: "Bearer tok-ctrl-1" },
            reqBody,
            "req-pre-abort",
            preAbortedReq,
            preRes,
          ),
        ).rejects.toThrow("voice_aborted");
        expect(preAbortedReq.listenerCount("aborted")).toBe(0);
        expect(preAbortedReq.listenerCount("close")).toBe(0);
        expect(preRes.listenerCount("close")).toBe(0);

        for (const kind of ["aborted", "premature_close"] as const) {
          const entered = new Promise<void>((resolve) => {
            lockEntered = resolve;
          });
          lockActive = true;
          const req = Object.assign(new EventEmitter(), {
            aborted: false,
            complete: true,
            destroyed: false,
          });
          const res = Object.assign(new EventEmitter(), {
            writableEnded: false,
            writableFinished: false,
            finished: false,
          });
          const callPromise = f.controller.executeToolCall(
            SESSION_ID,
            { authorization: "Bearer tok-ctrl-1" },
            reqBody,
            `req-${kind}`,
            req,
            res,
          );
          const caught = callPromise.catch((err) => err as Error);
          await entered;
          if (kind === "aborted") {
            req.aborted = true;
            req.emit("aborted");
          } else {
            req.complete = false;
            req.emit("close");
          }
          const err = await caught;
          if (!(err instanceof Error)) {
            throw new Error("Expected Error from aborted executeToolCall");
          }
          expect(err.message).toBe("voice_aborted");
          lockActive = false;
          releaseLock?.();
          await Promise.resolve();
          await Promise.resolve();
          expect(req.listenerCount("aborted")).toBe(0);
          expect(req.listenerCount("close")).toBe(0);
          expect(res.listenerCount("close")).toBe(0);
          expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
            "awaiting_confirmation",
          );
          expect(f.callbackCount()).toBe(0);
        }
      } finally {
        releaseLock?.();
        f.bridge.close();
      }
    });

    it("aborts via controller deadline timeout when lock exceeds turn timeout and preserves awaiting_confirmation", async () => {
      let releaseLock!: () => void;
      const lockGate = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockEntered!: () => void;
      const enteredLock = new Promise<void>((resolve) => {
        lockEntered = resolve;
      });
      let lockActive = false;

      const f = createControllerLifecycleFixture({
        onLock: async () => {
          if (lockActive) {
            lockEntered();
            await lockGate;
          }
        },
      });
      try {
        await f.bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await f.bridge.played(1);
        f.bridge.speech();
        f.bridge.silence();

        const req = Object.assign(new EventEmitter(), {
          aborted: false,
          complete: true,
        });
        const res = Object.assign(new EventEmitter(), {
          writableEnded: false,
        });
        const confId = f.stack.getConfirmations()[0]!.confirmationId;
        const reqId = f.bridge.requests[0]!.requestId;
        const ctx: TrustedExecutionContext = {
          executionRef: "exec_timeout_1",
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: 3,
          inputEpoch: 0,
          lastProcessedInputSequence: 0,
          sourceUtteranceRefs: ["utt-timeout-1"],
          providerConnectionGeneration: 1,
          providerResponseId: "resp-timeout-1",
          providerCallId: "call-timeout-1",
          confirmationUtterance: {
            requestId: reqId,
            providerResponseId: "resp-timeout-1",
            providerItemId: "item-timeout-1",
            providerCallId: "call-timeout-1",
            sourceUtteranceRef: "utt-timeout-1",
            callerLegId: SESSION_ID,
            confirmationId: confId,
            startedAfterPlaybackSeq: 1,
            playbackGeneration: 1,
            echoFiltered: true,
          },
        };

        vi.useFakeTimers();
        lockActive = true;
        const callPromise = f.controller.executeToolCall(
          SESSION_ID,
          { authorization: "Bearer tok-ctrl-1" },
          {
            toolCall: {
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_r03_1", decision: "confirm" },
            },
            trustedContext: ctx,
          },
          "req-timeout-1",
          req,
          res,
        );
        const caught = callPromise.catch((err) => err as Error);
        await enteredLock;
        await vi.advanceTimersByTimeAsync(9_500);
        const err = await caught;
        if (!(err instanceof Error)) {
          throw new Error("Expected Error from timed-out executeToolCall");
        }
        expect(err.message).toBe("voice_aborted");

        lockActive = false;
        releaseLock();
        await Promise.resolve();
        await Promise.resolve();

        expect(f.stack.getConfirmations()[0]?.state).toBe("awaiting_answer");
        expect(f.stack.getProposal("prop_r03_1")?.status).toBe(
          "awaiting_confirmation",
        );
        expect(f.callbackCount()).toBe(0);
        expect(req.listenerCount("aborted")).toBe(0);
        expect(req.listenerCount("close")).toBe(0);
        expect(res.listenerCount("close")).toBe(0);
      } finally {
        vi.useRealTimers();
        releaseLock?.();
        f.bridge.close();
      }
    });

    it("preserves durable receipt without rolling back when HTTP disconnects after API commit, and replays idempotently", async () => {
      let abortedOnce = false;
      const f = createControllerLifecycleFixture({
        fetchHandler: async ({ rawReq, signal, res, deliver }) => {
          const parsed = voiceToolExecutionRequestSchema.parse(rawReq);
          const envelope = await deliver();
          if (
            parsed.toolCall.name === "respond_to_confirmation" &&
            !abortedOnce
          ) {
            abortedOnce = true;
            f.bridge.speech(329);
            f.bridge.silence();
            res.emit("close");
            signal?.throwIfAborted();
          }
          res.writableEnded = true;
          res.emit("close");
          return Response.json(envelope);
        },
      });
      try {
        await f.bridge.tool({
          name: "present_confirmation",
          args: { proposal_ref: "prop_r03_1" },
        });
        await f.bridge.played(1);
        f.bridge.speech();
        f.bridge.silence();

        const res = await f.bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        expect(res).toMatchObject({
          outcome: "pending",
          error_code: "OPERATION_PENDING",
        });
        expect(f.stack.getProposal("prop_r03_1")?.status).toBe("consumed");
        expect(f.callbackCount()).toBe(1);
        expect(f.listenerTotal()).toBe(0);

        const replay = await f.bridge.tool({
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_r03_1", decision: "confirm" },
        });
        expect(replay).toMatchObject({
          outcome: "ok",
          data: { idempotent_replay: true },
        });
        expect(f.callbackCount()).toBe(1);
        expect(f.listenerTotal()).toBe(0);
      } finally {
        f.bridge.close();
      }
    });
  });
});
