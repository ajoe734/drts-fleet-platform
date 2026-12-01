import { describe, it, expect, beforeAll, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import type {
  VoiceBookingRepository,
  VoiceLineBindingRecord,
  VoiceResourceScopeRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";

import type {
  AriChannel,
  AriChannelDtmfReceivedEvent,
  AriChannelHangupRequestEvent,
  AriStasisEndEvent,
  AriStasisStartEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type {
  AriClient,
  CreateExternalMediaChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import {
  ALLOWED_CARRIER_CODECS,
  ALLOWED_CARRIER_PTIME_MS,
  MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
  buildStartMediaBufferingCommand,
  buildStopMediaBufferingCommand,
  isMediaXoff,
  isMediaXon,
  parseMediaStartFrame,
  validateMediaStartAgainstCarrierContract,
} from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxCallAdmission,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import {
  PbxCallAuthorityVerifier,
} from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { VoiceCallAuthorityError } from "../../../apps/voice-media-worker/src/server/call-authority";
import type {
  AriEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import {
  AriEventStreamClient,
} from "../../../apps/voice-media-worker/src/pbx/ari-event-stream";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketFactory,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";

/**
 * UV-PBX-002: ARI / ExternalMedia authentication, call binding and
 * bidirectional media. All ARI/WS frames here are synthetic fixtures --
 * no PBX, API, or DB process is started. The chan_websocket wire format
 * (`MEDIA_START`/`MEDIA_XON`/`MEDIA_XOFF`) is the pinned Asterisk 22.6.0
 * plain-text protocol read directly from
 * https://github.com/asterisk/asterisk/blob/22.6.0/channels/chan_websocket.c
 * for this task; the ExternalMedia creation contract
 * (`connection_type: "server"` deriving `MEDIA_WEBSOCKET_CONNECTION_ID`) is
 * read from
 * https://github.com/asterisk/asterisk/blob/22.6.0/res/ari/resource_channels.c.
 */

const CARRIER_CODEC_PTIME_MATRIX: ReadonlyArray<{
  codec: "ulaw" | "alaw";
  ptimeMs: 10 | 20 | 30;
  dtmfMode: "rfc4733" | "info";
}> = [
  { codec: "ulaw", ptimeMs: 10, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 10, dtmfMode: "info" },
  { codec: "ulaw", ptimeMs: 20, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 20, dtmfMode: "info" },
  { codec: "ulaw", ptimeMs: 30, dtmfMode: "rfc4733" },
  { codec: "ulaw", ptimeMs: 30, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 10, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 10, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 20, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 20, dtmfMode: "info" },
  { codec: "alaw", ptimeMs: 30, dtmfMode: "rfc4733" },
  { codec: "alaw", ptimeMs: 30, dtmfMode: "info" },
];

function buildMediaStartText(params: {
  connectionId: string;
  channel: string;
  format: string;
  optimalFrameSize: number;
  ptimeMs: number;
}): string {
  return `MEDIA_START connection_id:${params.connectionId} channel:${params.channel} format:${params.format} optimal_frame_size:${params.optimalFrameSize} ptime:${params.ptimeMs}`;
}

describe("UV-PBX-002: chan_websocket plain-text frame contract", () => {
  it.each(CARRIER_CODEC_PTIME_MATRIX)(
    "accepts the pinned MEDIA_START greeting for codec=$codec ptime=$ptimeMs (dtmfMode=$dtmfMode is a PJSIP-layer concern and does not affect this parse)",
    ({ codec, ptimeMs }) => {
      const text = buildMediaStartText({
        connectionId: "11111111-1111-1111-1111-111111111111",
        channel: "WebSocket/11111111-1111-1111-1111-111111111111/1",
        format: codec,
        optimalFrameSize: codec === "ulaw" || codec === "alaw" ? ptimeMs * 8 : 160,
        ptimeMs,
      });

      const parsed = parseMediaStartFrame(text);
      expect(parsed).not.toBeNull();
      expect(parsed?.format).toBe(codec);
      expect(parsed?.ptimeMs).toBe(ptimeMs);
      expect(validateMediaStartAgainstCarrierContract(parsed!)).toEqual([]);
    },
  );

  it("round-trips every allowed codec/ptime pair through parse -> validate with zero errors", () => {
    for (const codec of ALLOWED_CARRIER_CODECS) {
      for (const ptimeMs of ALLOWED_CARRIER_PTIME_MS) {
        const parsed = parseMediaStartFrame(
          buildMediaStartText({
            connectionId: "c1",
            channel: "WebSocket/c1/1",
            format: codec,
            optimalFrameSize: ptimeMs * 8,
            ptimeMs,
          }),
        );
        expect(validateMediaStartAgainstCarrierContract(parsed!)).toEqual([]);
      }
    }
  });

  it("rejects an incompatible codec (e.g. opus) -- fail closed, mirrors UV-PBX-001's carrier.codecs rejection", () => {
    const parsed = parseMediaStartFrame(
      buildMediaStartText({
        connectionId: "c1",
        channel: "WebSocket/c1/1",
        format: "opus",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    );
    expect(parsed).not.toBeNull();
    const errors = validateMediaStartAgainstCarrierContract(parsed!);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/not an allowed carrier codec/);
  });

  it("rejects a disallowed ptime (e.g. 15ms) -- mirrors UV-PBX-001's carrier.ptimeMs rejection", () => {
    const parsed = parseMediaStartFrame(
      buildMediaStartText({
        connectionId: "c1",
        channel: "WebSocket/c1/1",
        format: "ulaw",
        optimalFrameSize: 120,
        ptimeMs: 15,
      }),
    );
    expect(parsed).not.toBeNull();
    const errors = validateMediaStartAgainstCarrierContract(parsed!);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/not an allowed carrier ptime/);
  });

  it("rejects a malformed greeting (missing ptime field) instead of guessing its meaning -- the third bad-config case; dtmfMode (rfc4733 vs info) is validated at the PJSIP/carrier config layer (UV-PBX-001), not in this plain-text frame", () => {
    const malformed =
      "MEDIA_START connection_id:c1 channel:WebSocket/c1/1 format:ulaw optimal_frame_size:160";
    expect(parseMediaStartFrame(malformed)).toBeNull();
  });

  it("recognizes bare MEDIA_XOFF/MEDIA_XON flow-control frames and nothing else as such", () => {
    expect(isMediaXoff("MEDIA_XOFF")).toBe(true);
    expect(isMediaXon("MEDIA_XON")).toBe(true);
    expect(isMediaXoff("MEDIA_XON")).toBe(false);
    expect(isMediaXon("MEDIA_START connection_id:c1 channel:x format:ulaw optimal_frame_size:160 ptime:20")).toBe(
      false,
    );
  });

  it("builds START_MEDIA_BUFFERING / STOP_MEDIA_BUFFERING <id> exactly per the pinned command vocabulary", () => {
    expect(buildStartMediaBufferingCommand()).toBe("START_MEDIA_BUFFERING");
    expect(buildStopMediaBufferingCommand("tts-42")).toBe(
      "STOP_MEDIA_BUFFERING tts-42",
    );
  });
});

function systemIdentity(
  principalId: string,
  scopes: string[] = ["voice:capability:issue"],
): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "system",
    actorId: principalId,
    principalId,
    realm: "system",
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes,
    requestId: null,
  };
}

/** Mirrors the real `voice.call_admission` table's own unique index on
 * `(provider_account_id, provider_call_id)` with `ON CONFLICT DO NOTHING
 * RETURNING *` + fallback-read semantics (see
 * `VoiceBookingRepository.insertCallAdmission`) -- an in-memory double of
 * that exact idempotency contract, not a mock that merely records calls. */
function fakeRepository(overrides: {
  bindings?: VoiceLineBindingRecord[];
  resourceScope?: VoiceResourceScopeRecord | null;
}): Pick<
  VoiceBookingRepository,
  | "findEnabledLineBindings"
  | "findActiveResourceScopeForBrand"
  | "insertCallAdmission"
> {
  const ledger = new Map<string, { admissionId: string }>();
  return {
    findEnabledLineBindings: vi.fn(async () => overrides.bindings ?? []),
    findActiveResourceScopeForBrand: vi.fn(
      async () => overrides.resourceScope ?? null,
    ),
    insertCallAdmission: vi.fn(async (record: any) => {
      const key = `${record.providerAccountId}:${record.providerCallId}`;
      const existing = ledger.get(key);
      if (existing) {
        return { ...record, admissionId: existing.admissionId, createdAt: "2026-01-01T00:00:00Z" };
      }
      const admissionId = record.admissionId ?? `admission-${ledger.size + 1}`;
      ledger.set(key, { admissionId });
      return { ...record, admissionId, createdAt: "2026-01-01T00:00:00Z" };
    }),
  };
}

const LINE_BINDING: VoiceLineBindingRecord = {
  lineBindingId: "lb-1",
  providerAccountId: "carrier-trunk",
  dnis: "0288001000",
  brandId: "brand-1",
  operatingProfileId: "profile-1",
  queueId: null,
  enabled: true,
  version: 1,
};

const RESOURCE_SCOPE: VoiceResourceScopeRecord = {
  scopeId: "scope-1",
  brandId: "brand-1",
  operatingUnitId: null,
  runtimeMapping: {},
  grantedBy: "ops",
  status: "active",
  version: 1,
};

describe("UV-PBX-002: VoicePbxAdmissionService (API-side admission + call-authority issuance)", () => {
  beforeAll(() => {
    process.env.JWT_SECRET = "uv-pbx-002-unit-test-secret-at-least-32-chars!";
  });

  it("admits a normal inbound call entry point: resolves line scope and mints an 'admit' token that verifies back to the same session", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    expect(result.sessionId).toBeTruthy();
    expect(result.callAuthorityToken).toBeTruthy();
    expect(result.epoch).toBe(1);
    expect(result.lineBindingId).toBe("lb-1");
    expect(result.brandId).toBe("brand-1");

    const claims = service.verifyCallAuthorityToken(
      result.callAuthorityToken,
      "admit",
    );
    expect(claims.sessionId).toBe(result.sessionId);
    expect(claims.principalId).toBe("ari-controller-1");
    expect(claims.epoch).toBe(1);
  });

  it("fails closed on an unbound DID (fake/unknown DID) -- never mints a token", async () => {
    const repository = fakeRepository({ bindings: [] });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0000000000",
        providerCallId: "chan-1",
      }),
    ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });
  });

  it("fails closed on a cross-tenant DID (binding resolves but no active resource scope for that brand)", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: null,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
      }),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
  });

  it("fails closed on an ambiguous DID (more than one active binding) rather than guessing", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING, { ...LINE_BINDING, lineBindingId: "lb-2" }],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1"), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
      }),
    ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });
  });

  it("rejects a non-system (unknown peer) actor outright, without ever calling line-scope resolution", async () => {
    const findEnabledLineBindings = vi.fn(async () => [LINE_BINDING]);
    const repository = {
      findEnabledLineBindings,
      findActiveResourceScopeForBrand: vi.fn(async () => RESOURCE_SCOPE),
    };
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    await expect(
      service.admitCall(
        { ...systemIdentity("someone"), actorType: "driver" } as unknown as BootstrapRequestIdentity,
        {
          providerAccountId: "carrier-trunk",
          dnis: "0288001000",
          providerCallId: "chan-1",
        },
      ),
    ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
    expect(findEnabledLineBindings).not.toHaveBeenCalled();
  });

  it("rejects a token presented for the wrong operation, even though it is genuine and unexpired (operation-scoping)", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );
    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    expect(() =>
      service.verifyCallAuthorityToken(result.callAuthorityToken, "finalize"),
    ).toThrow(ApiRequestError);
    try {
      service.verifyCallAuthorityToken(result.callAuthorityToken, "finalize");
      throw new Error("expected rejection");
    } catch (err) {
      expect((err as ApiRequestError).code).toBe(
        "VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH",
      );
    }
  });

  it("rejects a tampered token (bit-flipped signature) and a replayed-but-garbage string", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );
    const result = await service.admitCall(systemIdentity("ari-controller-1"), {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });

    const tampered = result.callAuthorityToken.slice(0, -2) + "zz";
    expect(() => service.verifyCallAuthorityToken(tampered, "admit")).toThrow(
      ApiRequestError,
    );
    expect(() =>
      service.verifyCallAuthorityToken("not-a-jwt-at-all", "admit"),
    ).toThrow(ApiRequestError);
  });

  it("resolves a retried admission of the exact same provider call to the SAME session id, even across two separate service instances", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const repo = repository as unknown as VoiceBookingRepository;
    const first = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repo),
      repo,
    );
    const second = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repo),
      repo,
    );

    const admission = {
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-same-call",
    };
    const firstResult = await first.admitCall(
      systemIdentity("ari-controller-1"),
      admission,
    );
    const secondResult = await second.admitCall(
      systemIdentity("ari-controller-1"),
      admission,
    );

    expect(secondResult.sessionId).toBe(firstResult.sessionId);
  });

  it("rejects a system workload that lacks the voice:capability:issue scope, without ever calling line-scope resolution", async () => {
    const repository = fakeRepository({
      bindings: [LINE_BINDING],
      resourceScope: RESOURCE_SCOPE,
    });
    const service = new VoicePbxAdmissionService(
      new VoiceLineScopeService(repository as unknown as VoiceBookingRepository),
      repository as unknown as VoiceBookingRepository,
    );

    await expect(
      service.admitCall(systemIdentity("ari-controller-1", []), {
        providerAccountId: "carrier-trunk",
        dnis: "0288001000",
        providerCallId: "chan-1",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
    expect(repository.findEnabledLineBindings).not.toHaveBeenCalled();
  });
});

/** Minimal fake ARI backend. Every call is recorded in order so tests can
 * assert the exact Stasis/bridge/ExternalMedia lifecycle sequence a
 * synthetic event stream should drive -- this is the only thing standing
 * in for a real Asterisk HTTP server here. */
class FakeAriClient implements AriClient {
  readonly calls: string[] = [];
  readonly hungUp: string[] = [];
  readonly bridgeMembership = new Map<string, Set<string>>();
  private nextExternalMediaChannelId = 1;
  failExternalMediaCreation = false;
  omitConnectionIdVar = false;
  /** Fired synchronously with the about-to-be-returned channel, before
   * `createExternalMediaChannel` itself resolves -- lets a test simulate
   * an ARI event arriving while this call is still in flight. */
  onBeforeExternalMediaResponds?: (channel: AriChannel) => void;

  async answerChannel(channelId: string): Promise<void> {
    this.calls.push(`answer:${channelId}`);
  }

  async hangupChannel(channelId: string): Promise<void> {
    this.calls.push(`hangup:${channelId}`);
    this.hungUp.push(channelId);
  }

  async createBridge(bridgeId: string): Promise<{ id: string }> {
    this.calls.push(`createBridge:${bridgeId}`);
    this.bridgeMembership.set(bridgeId, new Set());
    return { id: bridgeId };
  }

  /** Lets a test hold `addChannelToBridge` open for a specific channel id
   * until it resolves this gate -- simulates two concurrently-delivered
   * `StasisStart` events for the same leg racing ahead of the first
   * delivery's own outstanding ARI call. */
  addToBridgeGate?: { channelId: string; promise: Promise<void> };

  async addChannelToBridge(bridgeId: string, channelId: string): Promise<void> {
    this.calls.push(`addToBridge:${bridgeId}:${channelId}`);
    if (this.addToBridgeGate?.channelId === channelId) {
      await this.addToBridgeGate.promise;
    }
    this.bridgeMembership.get(bridgeId)?.add(channelId);
  }

  async removeChannelFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    this.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
    this.bridgeMembership.get(bridgeId)?.delete(channelId);
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    this.calls.push(`destroyBridge:${bridgeId}`);
    this.bridgeMembership.delete(bridgeId);
  }

  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
    if (this.failExternalMediaCreation) {
      throw new Error("ARI createExternalMedia failed (synthetic)");
    }
    const id = `em-${this.nextExternalMediaChannelId++}`;
    const connectionId = `conn-${id}`;
    const channel: AriChannel = {
      id,
      name: `WebSocket/${connectionId}/1`,
      channelvars: this.omitConnectionIdVar
        ? {}
        : { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connectionId },
    };
    this.onBeforeExternalMediaResponds?.(channel);
    await Promise.resolve();
    return channel;
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function inboundStasisStart(
  channelId: string,
  dnis: string,
  ani: string,
  endpoint = "carrier-trunk",
): AriStasisStartEvent {
  return {
    type: "StasisStart",
    application: "drts-voice",
    args: [dnis, ani],
    channel: { id: channelId, name: `PJSIP/${endpoint}-${channelId}` },
  };
}

function externalMediaStasisStart(
  emChannel: AriChannel,
  sessionId: string,
): AriStasisStartEvent {
  return {
    type: "StasisStart",
    application: "drts-voice",
    args: [sessionId],
    channel: emChannel,
  };
}

function fakeAdmissionPort(
  impl: (dnis: string) => Promise<PbxCallAdmission> | PbxCallAdmission,
): PbxAdmissionPort & { admitCall: ReturnType<typeof vi.fn> } {
  return {
    admitCall: vi.fn(async ({ dnis }: { dnis: string }) => impl(dnis)),
  };
}

const CONTROLLER_OPTIONS = {
  stasisAppName: "drts-voice",
  carrierEndpointName: "carrier-trunk",
  negotiatedFormat: "ulaw",
};

describe("UV-PBX-002: StasisCallController (ARI event / Stasis / bridge lifecycle)", () => {
  it("routes a normal inbound carrier entry point through to admission, answer, bridge, and ExternalMedia creation", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const admitted = vi.fn();
    controller.on("call.admitted", admitted);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));

    expect(admission.admitCall).toHaveBeenCalledWith({
      providerAccountId: "carrier-trunk",
      dnis: "0288001000",
      providerCallId: "chan-1",
    });
    expect(ari.calls).toEqual([
      "answer:chan-1",
      "createBridge:bridge-session-1",
      "addToBridge:bridge-session-1:chan-1",
      "createExternalMedia:session-1:ulaw",
    ]);
    expect(admitted).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("completes paired-channel correlation: the ExternalMedia leg's own StasisStart is bridged only after matching the sessionId correlator and channel id this controller itself created", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const attached = vi.fn();
    controller.on("call.media_attached", attached);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    await controller.handleEvent(externalMediaStasisStart(emChannel, "session-1"));

    expect(ari.calls).toContain("addToBridge:bridge-session-1:em-1");
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("forwards DTMF only for an already-admitted channel, correlated to its sessionId", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const dtmf = vi.fn();
    controller.on("call.dtmf", dtmf);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const event: AriChannelDtmfReceivedEvent = {
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      digit: "0",
    };
    await controller.handleEvent(event);

    expect(dtmf).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      digit: "0",
    });

    // DTMF for a channel never admitted is never forwarded.
    const unknown: AriChannelDtmfReceivedEvent = {
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: { id: "chan-unknown", name: "PJSIP/carrier-trunk-chan-unknown" },
      digit: "5",
    };
    dtmf.mockClear();
    await controller.handleEvent(unknown);
    expect(dtmf).not.toHaveBeenCalled();
  });

  it("tears down the bridge and both legs on hangup, in dependency order, and tolerates the already-gone ExternalMedia StasisEnd that follows", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const ended = vi.fn();
    controller.on("call.ended", ended);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    await controller.handleEvent(externalMediaStasisStart(emChannel, "session-1"));
    ari.calls.length = 0;

    const hangup: AriChannelHangupRequestEvent = {
      type: "ChannelHangupRequest",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    };
    await controller.handleEvent(hangup);

    expect(ari.calls).toEqual([
      "removeFromBridge:bridge-session-1:chan-1",
      "removeFromBridge:bridge-session-1:em-1",
      "destroyBridge:bridge-session-1",
      "hangup:em-1",
      "hangup:chan-1",
    ]);
    expect(ended).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      reason: "hangup_request",
    });

    // Out-of-order: the ExternalMedia leg's own StasisEnd arrives after this
    // controller already tore everything down -- must be a no-op, not a crash.
    ari.calls.length = 0;
    const emEnd: AriStasisEndEvent = {
      type: "StasisEnd",
      application: "drts-voice",
      channel: emChannel,
    };
    await expect(controller.handleEvent(emEnd)).resolves.toBeUndefined();
    expect(ari.calls).toEqual([]);
  });

  it("fails closed on an unknown peer: a channel name never matched to the configured carrier trunk is hung up without ever calling admission", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => {
      throw new Error("must never be called");
    });
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: ["0288001000", "0912345678"],
      channel: { id: "chan-x", name: "PJSIP/some-other-endpoint-chan-x" },
    });

    expect(admission.admitCall).not.toHaveBeenCalled();
    expect(ari.hungUp).toEqual(["chan-x"]);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "chan-x",
      reason: "unknown_peer",
    });
  });

  it("fails closed on a cross-tenant/fake DID: admission denial hangs up the channel and never creates a bridge or ExternalMedia leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => {
      throw new ApiRequestError(403, "VOICE_LINE_NOT_BOUND", "no binding");
    });
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(inboundStasisStart("chan-1", "0000000000", "0912345678"));

    expect(ari.hungUp).toEqual(["chan-1"]);
    expect(ari.calls.some((c) => c.startsWith("createBridge"))).toBe(false);
    expect(ari.calls.some((c) => c.startsWith("createExternalMedia"))).toBe(
      false,
    );
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "chan-1", reason: "admission_denied" }),
    );
  });

  it("fails closed on a duplicate/replayed StasisStart for the same channel id: admission is called exactly once", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const replayed = vi.fn();
    controller.on("call.replay_ignored", replayed);

    const event = inboundStasisStart("chan-1", "0288001000", "0912345678");
    await controller.handleEvent(event);
    await controller.handleEvent(event);

    expect(admission.admitCall).toHaveBeenCalledTimes(1);
    expect(replayed).toHaveBeenCalledWith({ channelId: "chan-1" });
  });

  it("fails closed on an unpaired ExternalMedia StasisStart (a leg this controller never created) without touching any other call's bridge", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    ari.calls.length = 0;

    const foreignEm: AriChannel = {
      id: "em-foreign",
      name: "WebSocket/conn-foreign/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-foreign" },
    };
    await controller.handleEvent(
      externalMediaStasisStart(foreignEm, "session-totally-unknown"),
    );

    expect(ari.hungUp).toEqual(["em-foreign"]);
    expect(ari.calls.some((c) => c.includes("bridge-session-1"))).toBe(false);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "em-foreign",
      reason: "unpaired_external_media",
    });
  });

  it("fails closed on a cross-tenant ExternalMedia correlator: the right channel id but the WRONG sessionId in args[0] is rejected, and the real pairing is left intact for the actual leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    // Same channel id Asterisk actually created for this call, but a
    // spoofed/foreign sessionId correlator.
    await controller.handleEvent(externalMediaStasisStart(emChannel, "session-OTHER-TENANT"));

    expect(ari.hungUp).toEqual(["em-1"]);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "em-1",
      reason: "stale_external_media_correlation",
    });
  });

  it("idempotently ignores a replayed ExternalMedia StasisStart after the pairing already succeeded, without hanging up the live leg", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const replayed = vi.fn();
    controller.on("call.replay_ignored", replayed);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    const event = externalMediaStasisStart(emChannel, "session-1");
    await controller.handleEvent(event);
    await controller.handleEvent(event);

    expect(ari.hungUp).toEqual([]);
    expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
  });

  it("treats a concurrently-delivered duplicate StasisStart for the same leg as idempotent while its own bridge-attach is still in flight, never issuing a second addChannelToBridge or a second call.media_attached", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const attached = vi.fn();
    const replayed = vi.fn();
    controller.on("call.media_attached", attached);
    controller.on("call.replay_ignored", replayed);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    const emChannel: AriChannel = {
      id: "em-1",
      name: "WebSocket/conn-em-1/1",
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-em-1" },
    };
    const event = externalMediaStasisStart(emChannel, "session-1");

    const gate = deferred<void>();
    ari.addToBridgeGate = { channelId: "em-1", promise: gate.promise };

    // Both delivered without awaiting the first -- the second reaches
    // `handleExternalMediaStasisStart` while the first's own
    // `addChannelToBridge` call for "em-1" is still outstanding.
    const first = controller.handleEvent(event);
    const duplicate = controller.handleEvent(event);
    gate.resolve();
    await Promise.all([first, duplicate]);

    const addCalls = ari.calls.filter((c) => c === "addToBridge:bridge-session-1:em-1");
    expect(addCalls).toHaveLength(1);
    expect(attached).toHaveBeenCalledTimes(1);
    expect(replayed).toHaveBeenCalledWith({ channelId: "em-1" });
  });

  it("fails closed and tears down cleanly when ARI's ExternalMedia response omits MEDIA_WEBSOCKET_CONNECTION_ID", async () => {
    const ari = new FakeAriClient();
    ari.omitConnectionIdVar = true;
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));

    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "chan-1", reason: "media_setup_failed" }),
    );
    expect(ari.hungUp).toEqual(["chan-1"]);
    expect(ari.bridgeMembership.has("bridge-session-1")).toBe(false);
  });

  it("validates negotiatedFormat against the carrier codec allowlist at construction time", () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "s",
      callAuthorityToken: "t",
    }));
    expect(
      () =>
        new StasisCallController(ari, admission, {
          ...CONTROLLER_OPTIONS,
          negotiatedFormat: "opus",
        }),
    ).toThrow(/not an allowed carrier codec/);
  });

  it("confirms a legitimately early ExternalMedia StasisStart (arriving before createExternalMediaChannel's own HTTP response) and attaches it exactly once", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const attached = vi.fn();
    controller.on("call.media_attached", attached);

    let early: Promise<void> | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      early = controller.handleEvent(externalMediaStasisStart(channel, "session-1"));
    };

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    await early;

    const addCalls = ari.calls.filter((c) => c.includes(":em-1"));
    expect(addCalls).toEqual(["addToBridge:bridge-session-1:em-1"]);
    expect(ari.hungUp).toEqual([]);
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("refutes an early ExternalMedia StasisStart whose channel id does NOT match the one ARI actually created, then still attaches the real one when it arrives", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const rejected = vi.fn();
    controller.on("call.rejected", rejected);

    let early: Promise<void> | undefined;
    let realChannel: AriChannel | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      realChannel = channel;
      early = controller.handleEvent(
        externalMediaStasisStart(
          { ...channel, id: "unreserved-fake-leg" },
          "session-1",
        ),
      );
    };

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    await early;

    expect(ari.hungUp).toEqual(["unreserved-fake-leg"]);
    expect(
      ari.calls.some((c) => c === "addToBridge:bridge-session-1:unreserved-fake-leg"),
    ).toBe(false);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "unreserved-fake-leg",
      reason: "stale_external_media_correlation",
    });

    // The real leg's own StasisStart, arriving afterwards exactly as a
    // normal (non-early) delivery, must still attach successfully.
    const mediaAttached = vi.fn();
    controller.on("call.media_attached", mediaAttached);
    await controller.handleEvent(externalMediaStasisStart(realChannel!, "session-1"));
    expect(
      ari.calls.some((c) => c === `addToBridge:bridge-session-1:${realChannel!.id}`),
    ).toBe(true);
    expect(mediaAttached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("confirms the legitimate early event and rejects an unrelated early event arriving in the SAME window, regardless of which was delivered first -- neither displaces the other", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const attached = vi.fn();
    const rejected = vi.fn();
    controller.on("call.media_attached", attached);
    controller.on("call.rejected", rejected);

    let early: Promise<void> | undefined;
    ari.onBeforeExternalMediaResponds = (channel) => {
      // The bogus/unrelated candidate is delivered FIRST, then the
      // legitimate one for the real channel -- order must not matter.
      const bogus = controller.handleEvent(
        externalMediaStasisStart(
          { ...channel, id: "unrelated-early-leg" },
          "session-1",
        ),
      );
      const legit = controller.handleEvent(
        externalMediaStasisStart(channel, "session-1"),
      );
      early = Promise.all([bogus, legit]).then(() => undefined);
    };

    await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
    await early;

    expect(ari.hungUp).toEqual(["unrelated-early-leg"]);
    expect(
      ari.calls.some((c) => c === "addToBridge:bridge-session-1:unrelated-early-leg"),
    ).toBe(false);
    expect(
      ari.calls.some((c) => c === "addToBridge:bridge-session-1:em-1"),
    ).toBe(true);
    expect(rejected).toHaveBeenCalledWith({
      channelId: "unrelated-early-leg",
      reason: "stale_external_media_correlation",
    });
    expect(attached).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
    });
  });

  it("fails closed when a hangup/StasisEnd races ahead of a still-pending admission: never answers, bridges, or allocates ExternalMedia for the already-ended call, and never reports call.admitted", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<PbxCallAdmission>();
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => gate.promise),
    };
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const admitted = vi.fn();
    const rejected = vi.fn();
    controller.on("call.admitted", admitted);
    controller.on("call.rejected", rejected);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve({ sessionId: "session-1", callAuthorityToken: "token-1" });
    await started;

    expect(
      ari.calls.some((c) =>
        c.startsWith("answer:") ||
        c.startsWith("createBridge:") ||
        c.startsWith("createExternalMedia:"),
      ),
    ).toBe(false);
    expect(admitted).not.toHaveBeenCalled();
    expect(rejected).toHaveBeenCalledWith({
      channelId: "chan-1",
      reason: "admission_superseded",
    });
  });

  describe("handleExternalMediaTextFrame (the chan_websocket WS transport, independent of ARI events)", () => {
    async function admittedControllerWithMediaConnection() {
      const ari = new FakeAriClient();
      const admission = fakeAdmissionPort(() => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
      }));
      const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
      await controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
      // The connection id this controller itself registered from ARI's own
      // createExternalMediaChannel response (em-1 -> conn-em-1, see
      // FakeAriClient.createExternalMediaChannel).
      return { controller, connectionId: "conn-em-1" };
    }

    it("accepts a MEDIA_START frame whose connection_id matches the registered ExternalMedia connection and returns the correlated sessionId", async () => {
      const { controller, connectionId } = await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        buildMediaStartText({
          connectionId,
          channel: `WebSocket/${connectionId}/1`,
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({ kind: "media_start", sessionId: "session-1" });
    });

    it("rejects a replayed MEDIA_START on the same connection", async () => {
      const { controller, connectionId } = await admittedControllerWithMediaConnection();
      const text = buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      });
      controller.handleExternalMediaTextFrame(connectionId, text);
      const replay = controller.handleExternalMediaTextFrame(connectionId, text);
      expect(replay).toEqual({ kind: "rejected", reason: "replayed_media_start" });
    });

    it("rejects a MEDIA_START whose embedded connection_id does not match the transport-provided one (cross-tenant/fake header guard)", async () => {
      const { controller, connectionId } = await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        buildMediaStartText({
          connectionId: "someone-elses-connection",
          channel: "WebSocket/someone-elses-connection/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({
        kind: "rejected",
        reason: "connection_id_mismatch",
      });
    });

    it("rejects a MEDIA_START on a connection id this controller never registered (unknown peer)", () => {
      const ari = new FakeAriClient();
      const admission = fakeAdmissionPort(() => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
      }));
      const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
      const result = controller.handleExternalMediaTextFrame(
        "never-registered",
        buildMediaStartText({
          connectionId: "never-registered",
          channel: "WebSocket/never-registered/1",
          format: "ulaw",
          optimalFrameSize: 160,
          ptimeMs: 20,
        }),
      );
      expect(result).toEqual({ kind: "rejected", reason: "unknown_connection_id" });
    });

    it("recognizes XOFF/XON flow-control frames on the registered connection and emits them as media events", async () => {
      const { controller, connectionId } = await admittedControllerWithMediaConnection();
      const xoff = vi.fn();
      const xon = vi.fn();
      controller.on("media.xoff", xoff);
      controller.on("media.xon", xon);

      expect(controller.handleExternalMediaTextFrame(connectionId, "MEDIA_XOFF")).toEqual({
        kind: "xoff",
      });
      expect(controller.handleExternalMediaTextFrame(connectionId, "MEDIA_XON")).toEqual({
        kind: "xon",
      });
      expect(xoff).toHaveBeenCalledWith({ connectionId });
      expect(xon).toHaveBeenCalledWith({ connectionId });
    });

    it("rejects an unrecognized text frame rather than guessing", async () => {
      const { controller, connectionId } = await admittedControllerWithMediaConnection();
      const result = controller.handleExternalMediaTextFrame(
        connectionId,
        "SOMETHING_ELSE",
      );
      expect(result).toEqual({
        kind: "rejected",
        reason: "unrecognized_text_frame",
      });
    });
  });
});

describe("UV-PBX-002: PbxCallAuthorityVerifier (VoiceCallAuthorityVerifier production wiring)", () => {
  it("delegates a well-formed token to the injected verify function and returns its claims", async () => {
    const verify = vi.fn(async (token: string, operation: string) => ({
      principalId: "p1",
      sessionId: "s1",
      epoch: 1,
      scope: undefined,
    }));
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    const claims = await verifier.verifySessionAuthority("tok-1", "admit");
    expect(verify).toHaveBeenCalledWith("tok-1", "admit");
    expect(claims.sessionId).toBe("s1");
  });

  it("fails closed on a missing token without ever calling the injected verify function", async () => {
    const verify = vi.fn();
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(verifier.verifySessionAuthority("", "admit")).rejects.toThrow(
      VoiceCallAuthorityError,
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it("wraps a non-VoiceCallAuthorityError rejection from the verify function into VoiceCallAuthorityError", async () => {
    const verify = vi.fn(async () => {
      throw new Error("network boom");
    });
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(
      verifier.verifySessionAuthority("tok-1", "admit"),
    ).rejects.toThrow(VoiceCallAuthorityError);
  });

  it("propagates a VoiceCallAuthorityError from the verify function unchanged", async () => {
    const original = new VoiceCallAuthorityError(
      "VOICE_PBX_CALL_AUTHORITY_OPERATION_MISMATCH",
      "wrong operation",
    );
    const verify = vi.fn(async () => {
      throw original;
    });
    const verifier = new PbxCallAuthorityVerifier(verify as any);
    await expect(
      verifier.verifySessionAuthority("tok-1", "finalize"),
    ).rejects.toBe(original);
  });
});

/** Synthetic double for the real ARI-event/ExternalMedia WebSocket
 * transport (`PbxWebSocketLike`) -- the only network boundary
 * `AriEventStreamClient`/`ExternalMediaSocket`/`PbxGateway` have. Records
 * every outbound `send`/`close` and lets a test fire inbound events
 * exactly like the real socket would. */
class FakePbxWebSocket implements PbxWebSocketLike {
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;
  url = "";
  private readonly listeners: Record<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  > = {};

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.fire("close", { code, reason });
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: PbxWebSocketEvent) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }

  fire(
    type: "open" | "message" | "close" | "error",
    event: PbxWebSocketEvent = {},
  ): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

function fakePbxWebSocketFactory(created: FakePbxWebSocket[]): PbxWebSocketFactory {
  return (url: string) => {
    const socket = new FakePbxWebSocket();
    socket.url = url;
    created.push(socket);
    return socket;
  };
}

/** Flushes the microtask (and one macrotask) queue -- enough for the
 * promise chains `AriEventStreamClient`/`StasisCallController`/
 * `FakeAriClient` all build through several `await`s in a row to settle,
 * without depending on real timers or IO. */
function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("UV-PBX-002: AriEventStreamClient (the real ARI event WebSocket entry point)", () => {
  const config = {
    wsBaseUrl: "ws://pbx.local:8088",
    ariUsername: "ari-user",
    ariPassword: "ari-pass",
    appName: "drts-voice",
  };

  it("connects to the documented ARI events URL and forwards a recognized, well-formed event to the handler", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => {
        received.push(event);
      },
    );

    client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("/ari/events");
    expect(sockets[0]!.url).toContain("app=drts-voice");

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "drts-voice",
        args: ["0288001000"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.type).toBe("StasisStart");
  });

  it("reports malformed JSON via onError without forwarding anything or crashing", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => received.push(event),
      (error) => errors.push(error),
    );
    client.connect();

    expect(() =>
      sockets[0]!.fire("message", { data: "{not valid json" }),
    ).not.toThrow();

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it("silently ignores a well-formed ARI event of a type this worker does not model", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => received.push(event),
      (error) => errors.push(error),
    );
    client.connect();

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "ChannelVarset",
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it("does not forward a well-formed, modeled ARI event tagged for an unrelated Stasis application, even though this connection subscribes with subscribeAll=true", () => {
    const sockets: FakePbxWebSocket[] = [];
    const received: AriEvent[] = [];
    const errors: Error[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      (event) => received.push(event),
      (error) => errors.push(error),
    );
    client.connect();

    sockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "some-other-app",
        args: ["0288001000"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });

    expect(received).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it("closes the underlying socket on close()", () => {
    const sockets: FakePbxWebSocket[] = [];
    const client = new AriEventStreamClient(
      config,
      fakePbxWebSocketFactory(sockets),
      () => {},
    );
    client.connect();
    client.close();
    expect(sockets[0]!.closed).toBe(true);
  });
});

describe("UV-PBX-002: ExternalMediaSocket (the real chan_websocket media transport entry point)", () => {
  async function admittedControllerAndConnection() {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    await controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    return { controller, connectionId: "conn-em-1" };
  }

  it("forwards a valid MEDIA_START through the controller and fires onReady with the correlated sessionId", async () => {
    const { controller, connectionId } = await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const ready = vi.fn();
    new ExternalMediaSocket(connectionId, ws, controller, { onReady: ready });

    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });

    expect(ready).toHaveBeenCalledWith("session-1");
  });

  it("never forwards inbound binary audio before MEDIA_START is confirmed, and forwards it correctly afterward", async () => {
    const { controller, connectionId } = await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const inbound = vi.fn();
    new ExternalMediaSocket(connectionId, ws, controller, {
      onInboundAudio: inbound,
    });

    const chunk = new Uint8Array([1, 2, 3]);
    ws.fire("message", { data: chunk });
    expect(inbound).not.toHaveBeenCalled();

    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });
    ws.fire("message", { data: chunk });
    expect(inbound).toHaveBeenCalledWith("session-1", chunk);
  });

  it("queues outbound audio while MEDIA_XOFF is asserted and flushes it in order on MEDIA_XON (backpressure)", async () => {
    const { controller, connectionId } = await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const mediaSocket = new ExternalMediaSocket(connectionId, ws, controller);
    ws.fire("message", {
      data: buildMediaStartText({
        connectionId,
        channel: `WebSocket/${connectionId}/1`,
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });

    ws.fire("message", { data: "MEDIA_XOFF" });
    const first = new Uint8Array([1]);
    const second = new Uint8Array([2]);
    mediaSocket.sendAudio(first);
    mediaSocket.sendAudio(second);
    expect(ws.sent).toEqual([]);

    ws.fire("message", { data: "MEDIA_XON" });
    expect(ws.sent).toEqual([first, second]);
  });

  it("closes the socket, sending HANGUP first, when the controller rejects a text frame", async () => {
    const { controller } = await admittedControllerAndConnection();
    const ws = new FakePbxWebSocket();
    const closed = vi.fn();
    new ExternalMediaSocket("never-registered-connection", ws, controller, {
      onClosed: closed,
    });

    ws.fire("message", { data: "SOMETHING_ELSE" });

    expect(ws.sent).toEqual(["HANGUP"]);
    expect(ws.closed).toBe(true);
  });
});

describe("UV-PBX-002: PbxGateway (admission, media correlation, audio relay and DTMF through the real composed entry points)", () => {
  it("drives a full call -- ARI admission, ExternalMedia pairing, bidirectional audio and DTMF -- through the actual composition, doubling only the ARI/WS transports and the admission port", async () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
    }));
    const ariSockets: FakePbxWebSocket[] = [];
    const mediaSockets: FakePbxWebSocket[] = [];
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari-user",
        ariPassword: "ari-pass",
      },
      ari,
      admission,
      fakePbxWebSocketFactory(mediaSockets),
      fakePbxWebSocketFactory(ariSockets),
    );

    const ready = vi.fn();
    const audioInbound = vi.fn();
    const dtmf = vi.fn();
    gateway.on("media.ready", ready);
    gateway.on("audio.inbound", audioInbound);
    gateway.controller.on("call.dtmf", dtmf);

    gateway.start();
    expect(ariSockets).toHaveLength(1);

    // The inbound call arrives entirely through the real ARI event-stream
    // entry point (a JSON text frame), not a direct call into the
    // controller.
    ariSockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "StasisStart",
        application: "drts-voice",
        args: ["0288001000", "0912345678"],
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
      }),
    });
    await flushAsync();
    await flushAsync();

    expect(mediaSockets).toHaveLength(1);
    expect(mediaSockets[0]!.url).toContain("/media/conn-em-1");

    mediaSockets[0]!.fire("message", {
      data: buildMediaStartText({
        connectionId: "conn-em-1",
        channel: "WebSocket/conn-em-1/1",
        format: "ulaw",
        optimalFrameSize: 160,
        ptimeMs: 20,
      }),
    });
    expect(ready).toHaveBeenCalledWith({ sessionId: "session-1" });

    const inboundChunk = new Uint8Array([9, 9, 9]);
    mediaSockets[0]!.fire("message", { data: inboundChunk });
    expect(audioInbound).toHaveBeenCalledWith({
      sessionId: "session-1",
      chunk: inboundChunk,
    });

    const outboundChunk = new Uint8Array([1, 2]);
    gateway.sendAudio("session-1", outboundChunk);
    expect(mediaSockets[0]!.sent).toContainEqual(outboundChunk);

    // DTMF, also entirely through the real ARI event-stream entry point.
    ariSockets[0]!.fire("message", {
      data: JSON.stringify({
        type: "ChannelDtmfReceived",
        application: "drts-voice",
        channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
        digit: "5",
      }),
    });
    expect(dtmf).toHaveBeenCalledWith({
      channelId: "chan-1",
      sessionId: "session-1",
      digit: "5",
    });

    gateway.stop();
    expect(ariSockets[0]!.closed).toBe(true);
    expect(mediaSockets[0]!.closed).toBe(true);
  });
});
