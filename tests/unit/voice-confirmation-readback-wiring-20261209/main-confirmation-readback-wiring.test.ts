import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  voiceToolExecutionResultSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceCapabilityTokenEnvelope,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import type { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import type { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import type { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import type { PbxPlaybackFence } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { encodeAsteriskWavFromPcm16 } from "../../../apps/voice-media-worker/src/server/provider-composition";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

const mediaWorkerServerConfigs: Array<Record<string, unknown>> = [];
const pbxGatewayHolder: { current: FakePbxGateway | undefined } = {
  current: undefined,
};
const voiceApiClientHolder: { current: VoiceApiClient | undefined } = {
  current: undefined,
};

vi.mock(
  "../../../apps/voice-media-worker/src/server/media-worker-server",
  () => ({
    MediaWorkerServer: class FakeMediaWorkerServer {
      constructor(config: Record<string, unknown>) {
        mediaWorkerServerConfigs.push(config);
      }
      async start(): Promise<number> {
        return 3002;
      }
      async drain(): Promise<{ drainedSessions: number; timedOut: boolean }> {
        return { drainedSessions: 0, timedOut: false };
      }
    },
  }),
);

vi.mock("../../../apps/voice-media-worker/src/pbx/pbx-gateway", () => ({
  createPbxGatewayFromEnv: () => pbxGatewayHolder.current,
}));

vi.mock(
  "../../../apps/voice-media-worker/src/server/voice-api-client-factory",
  () => ({
    createVoiceApiClient: () => voiceApiClientHolder.current,
  }),
);

vi.mock(
  "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker",
  () => ({
    attachPbxHandoffWorker: () => () => undefined,
  }),
);

interface FakePbxGateway extends EventEmitter {
  status: { ariConnected: boolean; pendingCarrierWork: boolean };
  sentFrames: Uint8Array[];
  boundaryAwaitCount: number;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  drain: ReturnType<typeof vi.fn>;
  sendAudio: (
    sessionId: string,
    chunk: Uint8Array,
    onTransmitted?: () => void,
    onDiscarded?: () => void,
  ) => void | "queued";
  flush: ReturnType<typeof vi.fn>;
  capturePlaybackFence: ReturnType<typeof vi.fn>;
  awaitPlaybackBoundary: ReturnType<typeof vi.fn>;
  isRecordingNoticeCurrent: ReturnType<typeof vi.fn>;
}

function createFakePbxGateway(options?: {
  noticeCurrent?: boolean;
  delayBoundary?: {
    promise: Promise<void>;
    onStarted?: () => void;
  };
}): FakePbxGateway {
  const emitter = new EventEmitter();
  const sentFrames: Uint8Array[] = [];
  const gateway = Object.assign(emitter, {
    status: { ariConnected: true, pendingCarrierWork: false },
    sentFrames,
    boundaryAwaitCount: 0,
    start: vi.fn(),
    stop: vi.fn(),
    drain: vi.fn(async () => false),
    sendAudio(
      _sessionId: string,
      chunk: Uint8Array,
      onTransmitted?: () => void,
    ) {
      sentFrames.push(chunk);
      onTransmitted?.();
      return undefined;
    },
    flush: vi.fn(),
    capturePlaybackFence: vi.fn(
      (): PbxPlaybackFence => ({ connectionId: "conn-1", generation: 1 }),
    ),
    awaitPlaybackBoundary: vi.fn(
      async (
        sessionId: string,
        fence: PbxPlaybackFence,
        signal?: AbortSignal,
      ) => {
        if (options?.delayBoundary) {
          options.delayBoundary.onStarted?.();
          await Promise.race([
            options.delayBoundary.promise,
            new Promise<void>((_resolve, reject) => {
              if (signal?.aborted) {
                reject(new Error("aborted"));
                return;
              }
              signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            }),
          ]);
        }
        gateway.boundaryAwaitCount += 1;
        return {
          connectionId: fence.connectionId,
          sessionId,
          markerId: `pb_${gateway.boundaryAwaitCount}`,
        };
      },
    ),
    isRecordingNoticeCurrent: vi.fn(() => options?.noticeCurrent ?? true),
  });
  return gateway;
}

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
    },
  };
}

function makeSpeechMuLawFrame(): Uint8Array {
  const frame = new Uint8Array(160);
  for (let i = 0; i < frame.length; i++) frame[i] = i % 34 < 17 ? 0x1e : 0x9e;
  return frame;
}

// R03 F02 fixture fix: the local VAD only records a fresh caller-utterance
// ref on the false->true edge of `inSpeech`
// (native-voice-route.ts `handleInboundAudio`). Two proposals back-to-back
// in the same test, each contributing only one speech frame, left
// `inSpeech` already `true` going into the second proposal's "caller says
// OK" frame -- it landed on the steady-state branch instead of a new onset,
// so no new ref was recorded for that confirmation. A silence frame (mu-law
// 0xff, matching `MULAW_SILENCE_BYTE` in native-confirmation-wiring.ts)
// between proposals drops `inSpeech` back to `false` first, so each
// proposal's confirmation frame is again a genuine new-speech onset.
function makeSilenceMuLawFrame(): Uint8Array {
  const frame = new Uint8Array(160);
  frame.fill(0xff);
  return frame;
}

function makePcm24kSamples(sampleCount8k = 320): Uint8Array {
  const samples24k = sampleCount8k * 3;
  const buf = Buffer.alloc(samples24k * 2);
  for (let i = 0; i < samples24k; i += 1) {
    buf.writeInt16LE((i % 16) * 256, i * 2);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function makePcm8kSamples(sampleCount8k = 320): Uint8Array {
  const buf = Buffer.alloc(sampleCount8k * 2);
  for (let i = 0; i < sampleCount8k; i += 1) {
    buf.writeInt16LE((i % 16) * 256, i * 2);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

interface ProposalFixture {
  proposalId: string;
  proposalRef: string;
  effect: string;
  confirmationPurpose: string;
  authoritativeReadback: string;
  status: string;
}

function createRealConfirmationApiClient(
  customProposals?: readonly Omit<ProposalFixture, "status">[],
) {
  let sessionState = {
    voiceSessionId: SESSION_ID,
    callId: "call-wire-1",
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line-wire-1",
    providerAccountId: "acct-1",
    callerPhone: "0912345678",
    routeProfileVersion: 1,
    controlOwner: "ai" as const,
    dialogState: "collecting" as const,
    mediaState: "active" as const,
    conversationMode: "active" as const,
    leaseEpoch: 1,
    sessionVersion: 3,
    inputEpoch: 1,
    lastAppliedControlSequence: 0,
    pendingInput: false,
    confirmationState: "none",
    activeConfirmationId: null as string | null,
  };

  const proposalList: Array<
    ProposalFixture & {
      voiceSessionId: string;
      intentId: string;
      proposalVersion: number;
      readbackVersion: number;
      payload: Record<string, unknown>;
      payloadHash: string;
      expiresAt: string;
      createdAt: string;
    }
  > = (
    customProposals ?? [
      {
        proposalId: "prop-uuid-1",
        proposalRef: "prop_wire_1",
        effect: "create_owned_order",
        confirmationPurpose: "booking",
        authoritativeReadback:
          "確認從市政府一號搭車前往台北車站北平西路三號嗎？",
      },
    ]
  ).map((p) => {
    const payload = { proposalRef: p.proposalRef, effect: p.effect };
    return {
      ...p,
      status: "prepared",
      voiceSessionId: SESSION_ID,
      intentId: "intent-1",
      proposalVersion: 1,
      readbackVersion: 1,
      payload,
      payloadHash: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
      expiresAt: "2030-01-01T00:00:00.000Z",
      createdAt: "2026-12-09T09:00:00.000Z",
    };
  });

  interface StoredConfirmation {
    confirmationId: string;
    voiceSessionId: string;
    intentId: string;
    draftVersion: number;
    action: string;
    proposalId: string;
    confirmationPurpose: string;
    state: string;
    evidence: Record<string, unknown>;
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
        sql.includes("SET state = 'invalidated'")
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
          evidence: JSON.parse(String(params[10])) as Record<string, unknown>,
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
        found.armedAfterPlaybackSeq = seq;
        found.playbackGeneration = gen;
        if (sql.includes("'armedAtInputEpoch'")) {
          found.evidence.armedAtInputEpoch = sessionState.inputEpoch;
        }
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
      if (sql.includes("FROM voice.line_binding")) {
        return {
          rows: [
            {
              line_binding_id: String(params[0] ?? "line-wire-1"),
              dnis: "0255501999",
              brand_id: "brand-wire",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM admin.feature_flags")) {
        return sql.includes("ANY($1")
          ? { rows: [], rowCount: 0 }
          : { rows: [{ enabled: false }], rowCount: 1 };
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
    findResourceScopeById: async () => ({
      scopeId: SCOPE_ID,
      brandId: "brand-wire",
    }),
    findProposalByRef: async (ref: string) =>
      proposalList.find((p) => p.proposalRef === ref) ?? null,
    findIntentById: async () => ({
      intentId: "intent-1",
      currentDraftVersion: 1,
    }),
    updateProposalStatus: async (id: string, status: string) => {
      const target = proposalList.find((p) => p.proposalId === id);
      if (target) target.status = status;
    },
    findActiveSessionConfirmation: async (sid: string) =>
      [...confirmations]
        .reverse()
        .find(
          (c) =>
            c.voiceSessionId === sid &&
            (c.state === "readback_playing" ||
              c.state === "awaiting_answer" ||
              c.state === "accepted"),
        ) ?? null,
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
    scopes: [
      "session_execute",
      "address_resolve",
      "handoff_request",
      "order_read_bound",
    ],
  };

  const guard = {
    authenticate: vi.fn(async () => claims),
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

  const executedToolCalls: VoiceAgentToolCall[] = [];
  const markReadbackCalls: Array<{
    confirmationId: string;
    playbackSequence: number;
    playbackGeneration: number;
  }> = [];

  const client = {
    getSession: vi.fn(async () => ({ session: sessionState })),
    issueCapability: vi.fn(async () => makeCapabilityEnvelope("tok-1")),
    executeToolCall: vi.fn(
      async (
        sid: string,
        _token: string,
        request: {
          toolCall: VoiceAgentToolCall;
          trustedContext: TrustedExecutionContext;
        },
      ): Promise<VoiceToolExecutionResult> => {
        executedToolCalls.push(request.toolCall);
        if (request.toolCall.name === "present_confirmation") {
          const res = await confirmationService.presentProposalConfirmation({
            voiceSessionId: sid,
            proposalRef: request.toolCall.args.proposal_ref,
            trustedContext: request.trustedContext,
          });
          if (!res.ok) {
            return {
              tool: "present_confirmation",
              outcome: "rejected",
              error_code: res.errorCode,
              error_message: res.message,
              data: {},
              correlation_ref: request.trustedContext.providerCallId,
            };
          }
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: res.proposal.proposalRef,
              confirmation_id: res.confirmationId,
              readback_playback_id: res.readbackPlaybackId,
              authoritative_readback: res.proposal.authoritativeReadback,
              confirmation_state: "readback_playing",
            },
            correlation_ref: request.trustedContext.providerCallId,
          };
        }
        if (request.toolCall.name === "respond_to_confirmation") {
          const res = await confirmationService.respondToProposalConfirmation({
            voiceSessionId: sid,
            proposalRef: request.toolCall.args.proposal_ref,
            decision: request.toolCall.args.decision,
            trustedContext: request.trustedContext,
          });
          if (!res.ok) {
            return {
              tool: "respond_to_confirmation",
              outcome: "rejected",
              error_code: res.errorCode,
              error_message: res.message,
              data: {},
              correlation_ref: request.trustedContext.providerCallId,
            };
          }
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              status: res.status,
              confirmation_id: res.confirmationId,
              proposal_ref: res.proposal.proposalRef,
            },
            correlation_ref: request.trustedContext.providerCallId,
          };
        }
        return {
          tool: request.toolCall.name,
          outcome: "ok",
          data: { ok: true },
          correlation_ref: request.trustedContext.providerCallId,
        };
      },
    ),
    markConfirmationReadbackCompleted: vi.fn(
      async (
        sid: string,
        token: string,
        confirmationId: string,
        payload: { playbackSequence: number; playbackGeneration: number },
      ) => {
        markReadbackCalls.push({ confirmationId, ...payload });
        // VoiceApiClient.request unwraps the controller's success envelope.
        const { data } = await controller.markConfirmationReadbackCompleted(
          sid,
          confirmationId,
          { authorization: `Bearer ${token}` },
          payload,
        );
        return data;
      },
    ),
  } as unknown as VoiceApiClient;

  return {
    client,
    getSessionState: () => sessionState,
    getConfirmations: () => confirmations,
    executedToolCalls,
    markReadbackCalls,
  };
}

interface FakeRealtimeTransport {
  readonly transport: NativeVoiceTransportLike;
  readonly sentEvents: Array<Record<string, unknown>>;
  emitOpen: () => void;
  emitServerEvent: (event: Record<string, unknown>) => void;
}

function createFakeRealtimeTransport(): FakeRealtimeTransport {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const sentEvents: Array<Record<string, unknown>> = [];
  const transport: NativeVoiceTransportLike = {
    send(data) {
      if (typeof data === "string") {
        sentEvents.push(JSON.parse(data) as Record<string, unknown>);
      }
    },
    close: vi.fn(),
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  let seq = 0;
  return {
    transport,
    sentEvents,
    emitOpen() {
      for (const listener of listeners.get("open") ?? []) listener({});
    },
    emitServerEvent(event) {
      const wire = { event_id: `sevt_${++seq}`, ...event };
      for (const listener of listeners.get("message") ?? []) {
        listener({ data: JSON.stringify(wire) });
      }
    },
  };
}

// The provider acknowledges the explicit input sent by the worker. An
// automatic response from the continuous stream carries no such identifier.
function confirmationMetadata(transport: FakeRealtimeTransport) {
  const sent = [...transport.sentEvents]
    .reverse()
    .find(
      (event) =>
        event.type === "response.create" &&
        (event.response as { input?: unknown[] })?.input?.length === 1,
    );
  const response = sent?.response as
    | { metadata?: Record<string, string> }
    | undefined;
  if (!response?.metadata?.confirmation_request_id)
    throw new Error("Missing confirmation input");
  return response.metadata;
}

function createFakeGeminiTransport() {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const sentMessages: Array<Record<string, unknown>> = [];
  const transport: NativeVoiceTransportLike = {
    send(data) {
      if (typeof data === "string") {
        sentMessages.push(JSON.parse(data) as Record<string, unknown>);
      }
    },
    close: vi.fn(),
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  return {
    transport,
    sentMessages,
    emitOpen() {
      for (const listener of listeners.get("open") ?? []) listener({});
    },
    emitMessage(payload: Record<string, unknown>) {
      for (const listener of listeners.get("message") ?? []) {
        listener({ data: JSON.stringify(payload) });
      }
    },
  };
}

async function waitFor(fn: () => void, timeoutMs = 2_000): Promise<void> {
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

function findOpenAiToolOutput(
  transport: FakeRealtimeTransport,
  callId: string,
): VoiceToolExecutionResult | undefined {
  const evt = transport.sentEvents.find(
    (entry) =>
      entry.type === "conversation.item.create" &&
      (entry.item as { call_id?: string })?.call_id === callId,
  );
  if (!evt) return undefined;
  return JSON.parse(
    (evt.item as { output: string }).output,
  ) as VoiceToolExecutionResult;
}

describe("VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209: main() confirmation readback production wiring", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "NODE_ENV",
    "DRTS_ENV",
    "VOICE_NATIVE_ROUTE_ENABLED",
    "VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED",
    "VOICE_NATIVE_PROVIDER",
    "VOICE_NATIVE_REALTIME_API_KEY",
    "OPENAI_API_KEY",
    "VOICE_NATIVE_GEMINI_PROJECT",
    "VOICE_NATIVE_GEMINI_LOCATION",
    "VOICE_NATIVE_GEMINI_ACCESS_TOKEN",
    "VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN",
    "VOICE_CONFIRMATION_READBACK_MODE",
    "VOICE_CONFIRMATION_TTS_PROVIDER",
    "VOICE_CONFIRMATION_TTS_URL",
  ];

  beforeEach(() => {
    mediaWorkerServerConfigs.length = 0;
    pbxGatewayHolder.current = undefined;
    voiceApiClientHolder.current = undefined;
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  async function runMainIsolated(
    options: Parameters<
      (typeof import("../../../apps/voice-media-worker/src/server"))["main"]
    >[0] = {},
  ) {
    const priorSigterm = process.listeners("SIGTERM");
    const priorSigint = process.listeners("SIGINT");
    try {
      const { main } =
        await import("../../../apps/voice-media-worker/src/server");
      await main(options);
    } finally {
      for (const name of ["SIGTERM", "SIGINT"] as const) {
        const prior = name === "SIGTERM" ? priorSigterm : priorSigint;
        for (const listener of process.listeners(name)) {
          if (!prior.includes(listener)) process.removeListener(name, listener);
        }
      }
    }
  }

  function createAutoRespondingOpenAiTransportFactory(
    transports: FakeRealtimeTransport[],
  ): NativeVoiceTransportFactory {
    return () => {
      const fake = createFakeRealtimeTransport();
      const idx = transports.push(fake);
      queueMicrotask(() => {
        fake.emitOpen();
        fake.emitServerEvent({
          type: "session.created",
          session: { id: `sess_rt_${idx}` },
        });
      });
      const origSend = fake.transport.send.bind(fake.transport);
      fake.transport.send = (data) => {
        origSend(data);
        if (idx >= 2 && typeof data === "string") {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "input_audio_buffer.commit") {
            // The caller's answer, transcribed on a connection of its own.
            const item_id = `item_heard_${idx}`;
            queueMicrotask(() => {
              fake.emitServerEvent({
                type: "input_audio_buffer.committed",
                item_id,
              });
              fake.emitServerEvent({
                type: "conversation.item.input_audio_transcription.completed",
                item_id,
                content_index: 0,
                transcript: "對",
              });
            });
          }
          if (parsed.type === "response.create") {
            const respId = `resp_rb_${idx}`;
            // Use a distinct waveform so the echo detector can compare it with caller audio.
            const muLawAudio = Buffer.from(
              Uint8Array.from({ length: 320 }, (_, i) =>
                i % 20 < 10 ? 0x2a : 0xaa,
              ),
            ).toString("base64");
            queueMicrotask(() => {
              fake.emitServerEvent({
                type: "response.created",
                response: { id: respId, status: "in_progress" },
              });
              fake.emitServerEvent({
                type: "response.output_audio.delta",
                response_id: respId,
                item_id: `item_rb_${idx}`,
                output_index: 0,
                content_index: 0,
                delta: muLawAudio,
              });
              fake.emitServerEvent({
                type: "response.output_audio.done",
                response_id: respId,
                item_id: `item_rb_${idx}`,
                output_index: 0,
                content_index: 0,
              });
              fake.emitServerEvent({
                type: "response.done",
                response: { id: respId, status: "completed" },
              });
            });
          }
        }
      };
      return fake.transport;
    };
  }

  it("wires native duplex confirmation readback through main() without injecting renderer/player so present_confirmation arms and respond_to_confirmation(confirm) succeeds", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-native-readback";

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: true,
      voiceRuntimeNotCapableReason: undefined,
    });

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => {
      expect(transports.length).toBeGreaterThanOrEqual(1);
    });
    const callTransport = transports[0]!;

    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_call_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_call_1",
      item_id: "item_fc_1",
      call_id: "call_present_1",
      name: "present_confirmation",
      arguments: JSON.stringify({ proposal_ref: "prop_wire_1" }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_call_1", status: "completed" },
    });

    await waitFor(() => {
      expect(api.markReadbackCalls.length).toBe(1);
    });
    expect(pbx.sentFrames.length).toBeGreaterThan(0);
    expect(pbx.boundaryAwaitCount).toBe(1);
    expect(api.getConfirmations()[0]?.state).toBe("awaiting_answer");

    pbx.emit("audio.inbound", {
      sessionId: SESSION_ID,
      chunk: makeSpeechMuLawFrame(),
    });

    for (let frame = 0; frame < 15; ++frame) {
      pbx.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: makeSilenceMuLawFrame(),
      });
    }
    callTransport.emitServerEvent({
      type: "response.created",
      response: {
        id: "resp_call_2",
        status: "in_progress",
        metadata: confirmationMetadata(callTransport),
      },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_call_2",
      item_id: "item_fc_2",
      call_id: "call_confirm_1",
      name: "respond_to_confirmation",
      arguments: JSON.stringify({
        proposal_ref: "prop_wire_1",
        decision: "confirm",
      }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: {
        id: "resp_call_2",
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "respond_to_confirmation",
            id: "item_fc_2",
            call_id: "call_confirm_1",
            arguments: JSON.stringify({
              proposal_ref: "prop_wire_1",
              decision: "confirm",
            }),
          },
        ],
      },
    });

    await waitFor(() => {
      const parsed = findOpenAiToolOutput(callTransport, "call_confirm_1");
      expect(parsed?.outcome).toBe("ok");
      expect(parsed?.data.status).toBe("accepted");
    });
    expect(api.getConfirmations()[0]?.state).toBe("consumed");
  });

  it("wires production OpenAI TTS automatically in hosted mode through main() and arms all 6 transactional proposal purposes (booking, change, cancel, refund, case, callback)", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-hosted-openai-tts";

    const ttsRequests: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      ttsRequests.push({ url, body });
      return new Response(Buffer.from(makePcm24kSamples(320)), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    });

    const sixProposals = [
      {
        proposalId: "p-book",
        proposalRef: "prop_booking",
        effect: "create_booking",
        confirmationPurpose: "booking",
        authoritativeReadback: "確認建立即時叫車訂單嗎？",
      },
      {
        proposalId: "p-change",
        proposalRef: "prop_change",
        effect: "change_booking",
        confirmationPurpose: "booking_change",
        authoritativeReadback: "確認修改訂單上車時間嗎？",
      },
      {
        proposalId: "p-cancel",
        proposalRef: "prop_cancel",
        effect: "cancel_booking",
        confirmationPurpose: "booking_cancellation",
        authoritativeReadback: "確認取消這筆叫車訂單嗎？",
      },
      {
        proposalId: "p-refund",
        proposalRef: "prop_refund",
        effect: "execute_policy_refund",
        confirmationPurpose: "refund",
        authoritativeReadback: "確認申請退款新台幣一百五十元嗎？",
      },
      {
        proposalId: "p-case",
        proposalRef: "prop_case",
        effect: "create_customer_case",
        confirmationPurpose: "customer_case",
        authoritativeReadback: "確認建立遺失物協尋案件嗎？",
      },
      {
        proposalId: "p-callback",
        proposalRef: "prop_callback",
        effect: "schedule_callback",
        confirmationPurpose: "callback",
        authoritativeReadback: "確認安排專員稍後回撥您的手機嗎？",
      },
    ];

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient(sixProposals);
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: true,
      voiceRuntimeNotCapableReason: undefined,
    });

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    for (let i = 0; i < sixProposals.length; i += 1) {
      const prop = sixProposals[i]!;
      const presentCallId = `call_present_${i}`;
      const confirmCallId = `call_confirm_${i}`;

      callTransport.emitServerEvent({
        type: "response.created",
        response: { id: `resp_p_${i}`, status: "in_progress" },
      });
      callTransport.emitServerEvent({
        type: "response.function_call_arguments.done",
        response_id: `resp_p_${i}`,
        item_id: `item_p_${i}`,
        call_id: presentCallId,
        name: "present_confirmation",
        arguments: JSON.stringify({ proposal_ref: prop.proposalRef }),
      });
      callTransport.emitServerEvent({
        type: "response.done",
        response: { id: `resp_p_${i}`, status: "completed" },
      });

      await waitFor(() => {
        expect(api.markReadbackCalls.length).toBe(i + 1);
      });

      pbx.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: makeSpeechMuLawFrame(),
      });

      for (let frame = 0; frame < 15; ++frame) {
        pbx.emit("audio.inbound", {
          sessionId: SESSION_ID,
          chunk: makeSilenceMuLawFrame(),
        });
      }
      callTransport.emitServerEvent({
        type: "response.created",
        response: {
          id: `resp_c_${i}`,
          status: "in_progress",
          metadata: confirmationMetadata(callTransport),
        },
      });
      callTransport.emitServerEvent({
        type: "response.function_call_arguments.done",
        response_id: `resp_c_${i}`,
        item_id: `item_c_${i}`,
        call_id: confirmCallId,
        name: "respond_to_confirmation",
        arguments: JSON.stringify({
          proposal_ref: prop.proposalRef,
          decision: "confirm",
        }),
      });
      callTransport.emitServerEvent({
        type: "response.done",
        response: {
          id: `resp_c_${i}`,
          status: "completed",
          output: [
            {
              type: "function_call",
              name: "respond_to_confirmation",
              id: `item_c_${i}`,
              call_id: confirmCallId,
              arguments: JSON.stringify({
                proposal_ref: prop.proposalRef,
                decision: "confirm",
              }),
            },
          ],
        },
      });

      await waitFor(() => {
        const out = findOpenAiToolOutput(callTransport, confirmCallId);
        expect(out?.outcome).toBe("ok");
        expect(out?.data.status).toBe("accepted");
      });

      // End this proposal's "caller says OK" utterance before the next
      // proposal's readback arms -- see `makeSilenceMuLawFrame` above.
      pbx.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: makeSilenceMuLawFrame(),
      });
    }

    // Hosted TTS was invoked once per proposal with verbatim authoritative_readback,
    // and no secondary duplex synthesis transport was opened. The others each
    // transcribed one answer.
    expect(
      transports.filter(
        ({ sentEvents }) =>
          !sentEvents.some(({ type }) => type === "input_audio_buffer.commit"),
      ),
    ).toEqual([callTransport]);
    expect(transports).toHaveLength(1 + sixProposals.length);
    expect(ttsRequests).toHaveLength(sixProposals.length);
    for (let i = 0; i < sixProposals.length; i += 1) {
      expect(ttsRequests[i]!.url).toBe(
        "https://api.openai.com/v1/audio/speech",
      );
      expect(ttsRequests[i]!.body.input).toBe(
        sixProposals[i]!.authoritativeReadback,
      );
      expect(ttsRequests[i]!.body.response_format).toBe("pcm");
    }
    expect(pbx.boundaryAwaitCount).toBe(sixProposals.length);
  });

  it("wires production Google Cloud TTS automatically in hosted Gemini Live mode through main() so present_confirmation arms and confirm succeeds", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "gemini_live";
    process.env.VOICE_NATIVE_GEMINI_PROJECT = "drts-dev-devcc-20260825";
    process.env.VOICE_NATIVE_GEMINI_LOCATION = "us-central1";
    process.env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN = "ya29.test-gcp-token";

    const wavBytes = encodeAsteriskWavFromPcm16(makePcm8kSamples(320));
    const gcpRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      gcpRequests.push({
        url: String(input),
        headers,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          audioContent: Buffer.from(wavBytes).toString("base64"),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const geminiTransports: Array<
      ReturnType<typeof createFakeGeminiTransport>
    > = [];
    await runMainIsolated({
      nativeVoiceTransportFactory: () => {
        const pair = createFakeGeminiTransport();
        geminiTransports.push(pair);
        queueMicrotask(() => {
          pair.emitOpen();
          pair.emitMessage({ setupComplete: { sessionId: "gem-sess-1" } });
        });
        return pair.transport;
      },
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: true,
      voiceRuntimeNotCapableReason: undefined,
    });

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(geminiTransports.length).toBe(1));
    const primaryGemini = geminiTransports[0]!;

    primaryGemini.emitMessage({
      toolCall: {
        functionCalls: [
          {
            id: "gc-1",
            name: "present_confirmation",
            args: { proposal_ref: "prop_wire_1" },
          },
        ],
      },
    });

    await waitFor(() => {
      expect(api.markReadbackCalls.length).toBe(1);
    });
    expect(gcpRequests).toHaveLength(1);
    expect(gcpRequests[0]!.url).toBe(
      "https://texttospeech.googleapis.com/v1/text:synthesize",
    );
    expect(gcpRequests[0]!.headers["x-goog-user-project"]).toBe(
      "drts-dev-devcc-20260825",
    );
    expect(gcpRequests[0]!.headers.Authorization).toBe(
      "Bearer ya29.test-gcp-token",
    );
    expect(pbx.sentFrames.length).toBeGreaterThan(0);
    expect(pbx.boundaryAwaitCount).toBe(1);

    // Finish Gemini Live turn 1 cleanly before the caller's confirmation turn begins.
    primaryGemini.emitMessage({ serverContent: { turnComplete: true } });

    pbx.emit("audio.inbound", {
      sessionId: SESSION_ID,
      chunk: makeSpeechMuLawFrame(),
    });

    for (let frame = 0; frame < 15; ++frame) {
      pbx.emit("audio.inbound", {
        sessionId: SESSION_ID,
        chunk: makeSilenceMuLawFrame(),
      });
    }
    // Reply only on the fresh connection after the worker has sent its
    // single caller input and marked the end of that activity.
    await waitFor(() => {
      const sent = geminiTransports[1]?.sentMessages;
      if (
        !sent?.some(
          (msg) =>
            (msg.realtimeInput as { activityEnd?: unknown })?.activityEnd,
        )
      )
        throw new Error("Waiting for isolated Gemini input");
    });
    const gemini = geminiTransports[1]!;
    gemini.emitMessage({
      toolCall: {
        functionCalls: [
          {
            id: "gc-2",
            name: "respond_to_confirmation",
            args: { proposal_ref: "prop_wire_1", decision: "confirm" },
          },
        ],
      },
    });
    gemini.emitMessage({
      serverContent: { inputTranscription: { text: "好", finished: true } },
    });

    await waitFor(() => {
      const confirmResponseMsg = gemini.sentMessages.find((msg) => {
        const responses = (
          msg.toolResponse as
            | {
                functionResponses?: Array<{
                  id?: string;
                  response?: VoiceToolExecutionResult;
                }>;
              }
            | undefined
        )?.functionResponses;
        return responses?.some(
          (r) =>
            r.id === "gc-2" &&
            r.response?.outcome === "ok" &&
            r.response?.data.status === "accepted",
        );
      });
      expect(confirmResponseMsg).toBeDefined();
    });
    expect(api.getConfirmations()[0]?.state).toBe("consumed");
  });

  it("refuses to arm confirmation when PBX playback fence turns stale or barge-in interrupts readback through main()", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-bargein";

    const pbx = createFakePbxGateway({ noticeCurrent: false });
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_stale_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_stale_1",
      item_id: "item_stale_1",
      call_id: "call_present_stale",
      name: "present_confirmation",
      arguments: JSON.stringify({ proposal_ref: "prop_wire_1" }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_stale_1", status: "completed" },
    });

    await waitFor(() => {
      expect(
        callTransport.sentEvents.some(
          (e) =>
            e.type === "conversation.item.create" &&
            JSON.stringify(e).includes("confirmation_readback_interrupted"),
        ),
      ).toBe(true);
    });
    expect(api.markReadbackCalls).toHaveLength(0);
    expect(api.getConfirmations()[0]?.state).toBe("readback_playing");

    pbx.emit("audio.inbound", {
      sessionId: SESSION_ID,
      chunk: makeSpeechMuLawFrame(),
    });
    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_stale_2", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_stale_2",
      item_id: "item_stale_2",
      call_id: "call_confirm_stale",
      name: "respond_to_confirmation",
      arguments: JSON.stringify({
        proposal_ref: "prop_wire_1",
        decision: "confirm",
      }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_stale_2", status: "completed" },
    });

    await waitFor(() => {
      const out = findOpenAiToolOutput(callTransport, "call_confirm_stale");
      expect(out?.outcome).toBe("rejected");
      expect(out?.error_code).toBe("CONFIRMATION_NOT_ARMED");
    });
  });

  it("reports explicit not-ready and fails closed on transactional tools (recommending handoff without entering readback_playing) when no readback capability is configured", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-no-readback";
    process.env.VOICE_CONFIRMATION_READBACK_MODE = "disabled";

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    // Worker honestly reports NOT ready with explicit reason.
    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: false,
    });
    expect(
      String(mediaWorkerServerConfigs[0]?.voiceRuntimeNotCapableReason ?? ""),
    ).toMatch(/confirmation readback/i);

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    const transactionalCalls: Array<{
      callId: string;
      name: VoiceAgentToolCall["name"];
      args: Record<string, unknown>;
    }> = [
      {
        callId: "call_tx_book",
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_1",
          dropoff_location_ref: "loc_2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      {
        callId: "call_tx_change",
        name: "prepare_booking_change",
        args: {
          booking_ref: "bk_1",
          changes: { passenger_count: 2 },
        },
      },
      {
        callId: "call_tx_cancel",
        name: "prepare_booking_cancellation",
        args: { booking_ref: "bk_1" },
      },
      {
        callId: "call_tx_refund",
        name: "prepare_refund",
        args: { booking_ref: "bk_1", reason: "overcharge" },
      },
      {
        callId: "call_tx_case",
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          description: "遺落雨傘",
        },
      },
      {
        callId: "call_tx_callback",
        name: "prepare_callback",
        args: {
          contact_ref: "contact_1",
          callback_window: "today_afternoon",
          pending_goal: "協助確認叫車與退款進度",
        },
      },
      {
        callId: "call_tx_present",
        name: "present_confirmation",
        args: { proposal_ref: "prop_wire_1" },
      },
      {
        callId: "call_tx_respond",
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_wire_1", decision: "confirm" },
      },
    ];

    for (let i = 0; i < transactionalCalls.length; i += 1) {
      const tc = transactionalCalls[i]!;
      callTransport.emitServerEvent({
        type: "response.created",
        response: { id: `resp_tx_${i}`, status: "in_progress" },
      });
      callTransport.emitServerEvent({
        type: "response.function_call_arguments.done",
        response_id: `resp_tx_${i}`,
        item_id: `item_tx_${i}`,
        call_id: tc.callId,
        name: tc.name,
        arguments: JSON.stringify(tc.args),
      });
      callTransport.emitServerEvent({
        type: "response.done",
        response: { id: `resp_tx_${i}`, status: "completed" },
      });

      await waitFor(() => {
        const out = findOpenAiToolOutput(callTransport, tc.callId);
        expect(out).toBeDefined();
        expect(voiceToolExecutionResultSchema.safeParse(out).success).toBe(
          true,
        );
        expect(out?.outcome).toBe("unavailable");
        expect(out?.error_code).toBe("CAPABILITY_UNAVAILABLE");
        expect(out?.suggested_next_actions).toContain("request_handoff");
        expect(out?.data.reason).toBe("confirmation_readback_unavailable");
      });
    }

    // Zero transactional tools reached apps/api, and zero confirmations entered readback_playing.
    expect(api.executedToolCalls).toHaveLength(0);
    expect(api.getConfirmations()).toHaveLength(0);

    // Non-transactional read & handoff tools continue working so caller can honestly transfer to a human agent.
    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_handoff_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_handoff_1",
      item_id: "item_handoff_1",
      call_id: "call_handoff_1",
      name: "request_handoff",
      arguments: JSON.stringify({
        initiated_by: "assistant_judgment",
        reason_summary: "確認覆誦音訊不可用，轉接專員協助辦理",
        customer_goal: "協助辦理叫車交易確認",
      }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_handoff_1", status: "completed" },
    });

    await waitFor(() => {
      const out = findOpenAiToolOutput(callTransport, "call_handoff_1");
      expect(out?.outcome).toBe("ok");
    });
    expect(api.executedToolCalls.map((c) => c.name)).toEqual([
      "request_handoff",
    ]);
  });

  it("reports explicit not-ready when Gemini Live is configured without hosted TTS (since Gemini Live does not support programmatic duplex readback)", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "gemini_live";
    process.env.VOICE_NATIVE_GEMINI_PROJECT = "drts-dev-devcc-20260825";
    process.env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN = "ya29.test-gcp-token";

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    await runMainIsolated({
      nativeVoiceTransportFactory: () => createFakeGeminiTransport().transport,
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: false,
    });
    expect(
      String(mediaWorkerServerConfigs[0]?.voiceRuntimeNotCapableReason ?? ""),
    ).toMatch(/TTS|confirmation/i);
  });

  it("fails closed (not-ready + rejects transactional tools) without falling back to native_duplex when VOICE_CONFIRMATION_TTS_PROVIDER is explicitly misconfigured", async () => {
    process.env.DRTS_ENV = "production";
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-explicit-tts-misconfig";
    process.env.VOICE_CONFIRMATION_TTS_PROVIDER = "google_cloud";

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: false,
    });
    expect(
      String(mediaWorkerServerConfigs[0]?.voiceRuntimeNotCapableReason ?? ""),
    ).toMatch(/Google Cloud confirmation TTS/i);

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_misconfig_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_misconfig_1",
      item_id: "item_misconfig_1",
      call_id: "call_misconfig_present",
      name: "present_confirmation",
      arguments: JSON.stringify({ proposal_ref: "prop_wire_1" }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_misconfig_1", status: "completed" },
    });

    await waitFor(() => {
      const out = findOpenAiToolOutput(callTransport, "call_misconfig_present");
      expect(out).toBeDefined();
      expect(voiceToolExecutionResultSchema.safeParse(out).success).toBe(true);
      expect(out?.outcome).toBe("unavailable");
      expect(out?.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(out?.error_message).toMatch(/Google Cloud confirmation TTS/i);
      expect(out?.suggested_next_actions).toContain("request_handoff");
    });
    expect(api.executedToolCalls).toHaveLength(0);
    expect(api.getConfirmations()).toHaveLength(0);
  });

  it("fails closed (not-ready + rejects transactional tools) without falling back to native_duplex when VOICE_CONFIRMATION_TTS_URL is insecure http:// in production", async () => {
    process.env.DRTS_ENV = "production";
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-insecure-tts-url";
    process.env.VOICE_CONFIRMATION_TTS_URL =
      "http://insecure-tts.example.invalid/v1/audio/speech";

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: false,
    });
    expect(
      String(mediaWorkerServerConfigs[0]?.voiceRuntimeNotCapableReason ?? ""),
    ).toMatch(/VOICE_CONFIRMATION_TTS_URL/i);

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_badurl_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_badurl_1",
      item_id: "item_badurl_1",
      call_id: "call_badurl_prepare",
      name: "prepare_booking_cancellation",
      arguments: JSON.stringify({ booking_ref: "bk_1" }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_badurl_1", status: "completed" },
    });

    await waitFor(() => {
      const out = findOpenAiToolOutput(callTransport, "call_badurl_prepare");
      expect(out).toBeDefined();
      expect(out?.outcome).toBe("unavailable");
      expect(out?.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(out?.error_message).toMatch(/VOICE_CONFIRMATION_TTS_URL/i);
      expect(out?.suggested_next_actions).toContain("request_handoff");
    });
    expect(api.executedToolCalls).toHaveLength(0);
  });

  it("honors VOICE_CONFIRMATION_READBACK_MODE=native_duplex by bypassing WAV renderer / HTTP TTS and using isolated native duplex playback through main()", async () => {
    process.env.VOICE_NATIVE_ROUTE_ENABLED = "true";
    process.env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED = "true";
    process.env.VOICE_NATIVE_PROVIDER = "openai_realtime";
    process.env.OPENAI_API_KEY = "sk-test-native-duplex-mode";
    process.env.VOICE_CONFIRMATION_READBACK_MODE = "native_duplex";

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const wavRendererSpy = vi.fn(async () =>
      encodeAsteriskWavFromPcm16(makePcm8kSamples(160)),
    );

    const pbx = createFakePbxGateway();
    const api = createRealConfirmationApiClient();
    pbxGatewayHolder.current = pbx;
    voiceApiClientHolder.current = api.client;

    const transports: FakeRealtimeTransport[] = [];
    await runMainIsolated({
      nativeBookingWavRenderer: wavRendererSpy,
      nativeVoiceTransportFactory:
        createAutoRespondingOpenAiTransportFactory(transports),
    });

    expect(mediaWorkerServerConfigs[0]).toMatchObject({
      voiceRuntimeProductionCapable: true,
      voiceRuntimeNotCapableReason: undefined,
    });

    pbx.emit("media.started", { sessionId: SESSION_ID, format: "ulaw" });
    pbx.emit("media.ready", { sessionId: SESSION_ID });
    pbx.emit("call.media_attached", { sessionId: SESSION_ID });

    await waitFor(() => expect(transports.length).toBe(1));
    const callTransport = transports[0]!;

    callTransport.emitServerEvent({
      type: "response.created",
      response: { id: "resp_duplex_mode_1", status: "in_progress" },
    });
    callTransport.emitServerEvent({
      type: "response.function_call_arguments.done",
      response_id: "resp_duplex_mode_1",
      item_id: "item_duplex_mode_1",
      call_id: "call_duplex_mode_present",
      name: "present_confirmation",
      arguments: JSON.stringify({ proposal_ref: "prop_wire_1" }),
    });
    callTransport.emitServerEvent({
      type: "response.done",
      response: { id: "resp_duplex_mode_1", status: "completed" },
    });

    await waitFor(() => {
      expect(api.markReadbackCalls.length).toBe(1);
    });
    // Must have used the isolated native duplex session (2nd transport), NOT the WAV renderer or HTTP TTS.
    expect(transports.length).toBe(2);
    expect(wavRendererSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(pbx.sentFrames.length).toBeGreaterThan(0);
    expect(pbx.boundaryAwaitCount).toBe(1);
    expect(api.getConfirmations()[0]?.state).toBe("awaiting_answer");
  });
});
