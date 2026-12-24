import { afterEach, describe, expect, it, vi } from "vitest";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import type { SmsPort } from "../../../apps/api/src/modules/passenger-app/otp/sms.port";
import { availableVoiceIdentityMethods } from "../../../apps/api/src/modules/voice-booking/voice-identity-otp-delivery";
import {
  buildProviderToolCatalog,
  type VoiceVerificationMethod,
} from "../../../packages/contracts/src/voice-agent-tools";
import { composeNativeVoiceDuplexSessionFactoryForProvider } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type { NativeVoiceTransportLike } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { MemoryPassengerStore } from "../pax-account-session-20261009/memory-store";
import { MemoryOtpStore } from "../pax-otp-20261009/memory-store";
import type { VoiceCapabilityTokenEnvelope } from "@drts/contracts";
import { attachNativeVoiceCallBridge } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type {
  AriChannel,
  AriStasisStartEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type {
  AriClient,
  CreateExternalMediaChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import type { PbxAdmissionPort } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { createPbxAdmissionPortFromEnv } from "../../../apps/voice-media-worker/src/pbx/pbx-admission-client";
import { GoogleMetadataIdentityTokenSource } from "../../../apps/voice-media-worker/src/server/workload-identity-token-source";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketFactory,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Only the WebSocket boundary is simulated (same minimal double as
// voice-agent-tool-schema-parity-20261215/providers.test.ts). Real setup,
// parser and catalog-generation code all run unmodified.
class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<
    string,
    Parameters<NativeVoiceTransportLike["addEventListener"]>[1]
  >();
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
      data: JSON.stringify({ event_id: "1", ...event }),
    });
  }
  close() {
    this.listeners.get("close")?.({});
  }
}

/** Exercises the real `PassengerOtpService.providers()` gate (same
 * instance shape `voice-customer-service/identity-otp-service.test.ts`
 * already uses) to produce the exact `availableVoiceIdentityMethods` value
 * apps/api's admission response is intended to carry -- never a
 * hand-written `[]`/`["sms_otp"]` literal standing in for it. */
function otpFixture(smsAvailable: boolean) {
  const store = new MemoryOtpStore();
  const accounts = new PassengerAccountService(
    new MemoryPassengerStore(),
    new PassengerJwtService(),
  );
  const sms = {
    availability: vi
      .fn<SmsPort["availability"]>()
      .mockReturnValue(smsAvailable ? "available" : "not_configured"),
    sendOtp: vi.fn<SmsPort["sendOtp"]>(),
  };
  return new PassengerOtpService(store, accounts, null, sms, {
    pepper: "unit-only-pepper-with-at-least-32-characters",
    fromEmail: "",
    ipHourlyLimit: 20,
    trustedProxyHops: 0,
  });
}

async function openAiCatalog(
  availableVerificationMethods: readonly VoiceVerificationMethod[] | undefined,
) {
  const wire = new Wire();
  const session = new OpenAiRealtimeDuplexSession(
    () => wire,
    "wss://fixture.invalid",
    "fixture",
    undefined,
    availableVerificationMethods === undefined
      ? {}
      : { availableVerificationMethods },
  );
  const ready = session.connect();
  wire.open();
  wire.message({ type: "session.created", session: { id: "session" } });
  await ready;
  try {
    const update = wire.sent.find(
      (frame) => frame.type === "session.update",
    ) as { session: { tools: { name: string; parameters: unknown }[] } };
    return update.session.tools;
  } finally {
    session.terminate();
  }
}

async function geminiCatalog(
  availableVerificationMethods: readonly VoiceVerificationMethod[] | undefined,
) {
  const wire = new Wire();
  const session = new GeminiLiveDuplexSession(() => wire, {
    url: "wss://fixture.invalid",
    headers: {},
    model: "models/test",
    voice: "Aoede",
    ...(availableVerificationMethods === undefined
      ? {}
      : { availableVerificationMethods }),
  });
  const ready = session.connect();
  wire.open();
  wire.message({ setupComplete: {} });
  await ready;
  try {
    const setup = wire.sent.find((frame) => "setup" in frame) as {
      setup: {
        tools: [
          {
            functionDeclarations: {
              name: string;
              parametersJsonSchema: unknown;
            }[];
          },
        ];
      };
    };
    return setup.setup.tools[0].functionDeclarations;
  } finally {
    session.terminate();
  }
}

function methodEnum(parameters: unknown): unknown {
  return (
    parameters as {
      properties: { method: { enum: unknown } };
    }
  ).properties.method.enum;
}

const EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION = buildProviderToolCatalog()
  .map((tool) => tool.name)
  .filter((name) => name !== "begin_identity_verification")
  .sort();

describe("realtime tool catalog follows live identity-verification availability", () => {
  it.each([
    [
      "SMS 未配置：this deployment's SMS adapter reports not_configured",
      false,
    ],
    [
      "市話來電：this call has no currently reachable identity-verification channel (the same unavailable-channel signal an SMS-incapable line produces at this layer)",
      false,
    ],
  ])(
    "excludes begin_identity_verification from both the OpenAI and Gemini catalogs when %s",
    async (_label, smsAvailable) => {
      const otp = otpFixture(smsAvailable as boolean);
      const methods = availableVoiceIdentityMethods(otp);
      expect(methods).toEqual([]);

      const openAiTools = await openAiCatalog(methods);
      expect(openAiTools.map((tool) => tool.name).sort()).toEqual(
        EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
      );

      const geminiTools = await geminiCatalog(methods);
      expect(geminiTools.map((tool) => tool.name).sort()).toEqual(
        EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
      );
    },
  );

  it("advertises begin_identity_verification with exactly the live sms_otp enum when SMS is available", async () => {
    const otp = otpFixture(true);
    const methods = availableVoiceIdentityMethods(otp);
    expect(methods).toEqual(["sms_otp"]);

    const openAiTools = await openAiCatalog(methods);
    const openAiBegin = openAiTools.find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(openAiBegin.parameters)).toEqual(["sms_otp"]);

    const geminiTools = await geminiCatalog(methods);
    const geminiBegin = geminiTools.find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(geminiBegin.parametersJsonSchema)).toEqual(["sms_otp"]);
  });

  it("keeps today's static enum on both providers when availableVerificationMethods is omitted (every pre-existing caller)", async () => {
    const openAiBegin = (await openAiCatalog(undefined)).find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(openAiBegin.parameters)).toEqual(["sms_otp"]);

    const geminiBegin = (await geminiCatalog(undefined)).find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(geminiBegin.parametersJsonSchema)).toEqual(["sms_otp"]);
  });
});

/** Builds each provider's duplex-session factory through the real
 * composition entry point (`dialogue-provider-composition.ts`) instead of
 * constructing `OpenAiRealtimeDuplexSession`/`GeminiLiveDuplexSession`
 * directly -- proves the official assembly itself (not just the two
 * provider constructors in isolation) threads a per-call
 * `availableVerificationMethods` value into the tool catalog it builds. */
function buildFence() {
  return new VoiceMediaOutputFence({
    sessionId: "fixture-session",
    scopeId: "fixture-scope",
    maxBufferedAudioMs: 2000,
    sink: {
      clear: () => undefined,
      write: () => undefined,
    },
  });
}

async function composedOpenAiCatalog(
  availableVerificationMethods: readonly VoiceVerificationMethod[],
) {
  const wire = new Wire();
  const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
    "openai_realtime",
    {
      env: { OPENAI_API_KEY: "sk-fixture" } as NodeJS.ProcessEnv,
      transportFactory: () => wire,
    },
  );
  if (!factory) throw new Error("Expected an OpenAI Realtime factory");
  const session = factory(
    "fixture-session",
    buildFence(),
    availableVerificationMethods,
  );
  const ready = session.connect();
  wire.open();
  wire.message({ type: "session.created", session: { id: "session" } });
  await ready;
  try {
    const update = wire.sent.find(
      (frame) => frame.type === "session.update",
    ) as { session: { tools: { name: string; parameters: unknown }[] } };
    return update.session.tools;
  } finally {
    session.terminate();
  }
}

async function composedGeminiCatalog(
  availableVerificationMethods: readonly VoiceVerificationMethod[],
) {
  const wire = new Wire();
  const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
    "gemini_live",
    {
      env: {
        VOICE_NATIVE_GEMINI_PROJECT: "fixture-project",
        VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "fixture-tok",
      } as NodeJS.ProcessEnv,
      transportFactory: () => wire,
    },
  );
  if (!factory) throw new Error("Expected a Gemini Live factory");
  const session = factory(
    "fixture-session",
    buildFence(),
    availableVerificationMethods,
  );
  const ready = session.connect();
  wire.open();
  wire.message({ setupComplete: {} });
  await ready;
  try {
    const setup = wire.sent.find((frame) => "setup" in frame) as {
      setup: {
        tools: [
          {
            functionDeclarations: {
              name: string;
              parametersJsonSchema: unknown;
            }[];
          },
        ];
      };
    };
    return setup.setup.tools[0].functionDeclarations;
  } finally {
    session.terminate();
  }
}

describe("the real native-voice composition threads live identity-verification availability", () => {
  it.each([
    ["SMS 未配置：this deployment's SMS adapter reports not_configured", false],
    [
      "市話來電：this call has no currently reachable identity-verification channel (the same unavailable-channel signal an SMS-incapable line produces at this layer)",
      false,
    ],
  ])(
    "excludes begin_identity_verification from both providers' assembled catalogs when %s",
    async (_label, smsAvailable) => {
      const otp = otpFixture(smsAvailable as boolean);
      const methods = availableVoiceIdentityMethods(otp);
      expect(methods).toEqual([]);

      const openAiTools = await composedOpenAiCatalog(methods);
      expect(openAiTools.map((tool) => tool.name).sort()).toEqual(
        EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
      );

      const geminiTools = await composedGeminiCatalog(methods);
      expect(geminiTools.map((tool) => tool.name).sort()).toEqual(
        EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
      );
    },
  );

  it("advertises begin_identity_verification with exactly the live sms_otp enum through both assembled providers when SMS is available", async () => {
    const otp = otpFixture(true);
    const methods = availableVoiceIdentityMethods(otp);
    expect(methods).toEqual(["sms_otp"]);

    const openAiBegin = (await composedOpenAiCatalog(methods)).find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(openAiBegin.parameters)).toEqual(["sms_otp"]);

    const geminiBegin = (await composedGeminiCatalog(methods)).find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(geminiBegin.parametersJsonSchema)).toEqual(["sms_otp"]);
  });
});

// ---------------------------------------------------------------------------
// VOICE-AUTH-CHANNEL-PARITY-20261220 (F2/C10-1): the real PBX answer path --
// `VoiceApiClient.admitPbxCall`'s own `availableVerificationMethods`
// (`pbx-admission-client.ts`'s projection) -> `StasisCallController`'s
// per-call admission state (`getAvailableVerificationMethods`) ->
// `native-voice-route.ts`'s `attachNativeVoiceCallBridge` call site -- must
// actually reach the model's real tool catalog, not just the composition
// factory in isolation (already covered above). Minimal fixture duplicated
// locally (not imported) since this task's write scope is this test file
// alone, the same convention `uv-native-002.test.ts`'s own PBX fixtures use.
// ---------------------------------------------------------------------------

class FixtureAriClient implements AriClient {
  private nextExternalMediaChannelId = 1;
  async answerChannel(): Promise<void> {}
  async hangupChannel(): Promise<void> {}
  async createBridge(bridgeId: string): Promise<{ id: string }> {
    return { id: bridgeId };
  }
  async addChannelToBridge(): Promise<void> {}
  async removeChannelFromBridge(): Promise<void> {}
  async destroyBridge(): Promise<void> {}
  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    void params;
    const id = `em-${this.nextExternalMediaChannelId++}`;
    const connectionId = `conn-${id}`;
    await Promise.resolve();
    return {
      id,
      name: `WebSocket/${connectionId}/1`,
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connectionId },
    };
  }
}

function fixtureInboundStasisStart(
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

function fixtureMediaStartText(connectionId: string, channel: string): string {
  return `MEDIA_START connection_id:${connectionId} channel:${channel} channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`;
}

class FixturePbxWebSocket implements PbxWebSocketLike {
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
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

function fixturePbxWebSocketFactory(
  created: FixturePbxWebSocket[],
): PbxWebSocketFactory {
  return (url: string) => {
    const socket = new FixturePbxWebSocket();
    socket.url = url;
    created.push(socket);
    return socket;
  };
}

const FIXTURE_LINE_CAPABILITY: VoiceCapabilityTokenEnvelope = {
  token: "fixture-line-capability-token",
  tokenType: "Bearer" as const,
  expiresIn: 120,
  claims: {
    iss: "fixture-issuer",
    aud: "voice-tool-gateway" as const,
    exp: 2100000000,
    iat: 1700000000,
    servicePrincipalId: "fixture-admitter",
    voiceSessionId: "call-sess-1",
    resourceScopeId: "22222222-2222-4222-8222-222222222222",
    routeProfileVersion: 1,
    leaseEpoch: 0,
    scopes: ["session_execute"],
  },
};

const FIXTURE_GATEWAY_CONFIG = {
  stasisAppName: "drts-voice",
  carrierEndpointName: "carrier-trunk",
  negotiatedFormat: "ulaw",
  ariHttpBaseUrl: "http://pbx.local:8088",
  ariWsBaseUrl: "ws://pbx.local:8088",
  ariUsername: "ari-user",
  ariPassword: "ari-pass",
};

/** The exact wire shape apps/api's `VoicePbxAdmissionService.admitCall`
 * sends (snake_case, nested `line_capability.claims`) for
 * `FIXTURE_LINE_CAPABILITY`. */
function fixtureLineCapabilityWire(): Record<string, unknown> {
  const { token, tokenType, expiresIn, claims } = FIXTURE_LINE_CAPABILITY;
  return {
    token,
    token_type: tokenType,
    expires_in: expiresIn,
    claims: {
      iss: claims.iss,
      aud: claims.aud,
      exp: claims.exp,
      iat: claims.iat,
      service_principal_id: claims.servicePrincipalId,
      voice_session_id: claims.voiceSessionId,
      resource_scope_id: claims.resourceScopeId,
      route_profile_version: claims.routeProfileVersion,
      lease_epoch: claims.leaseEpoch,
      scopes: claims.scopes,
    },
  };
}

/** Builds a `PbxAdmissionPort` through the real network half
 * (`createPbxAdmissionPortFromEnv` -> `VoiceApiClient.admitPbxCall`), with
 * only the HTTP boundary doubled -- the same convention
 * `voice-caller-number-admission-20261215/worker-compatibility.test.ts`
 * already uses. `"omit"` reproduces the exact round12 regression this task
 * fixes: an admission response whose `available_verification_methods`
 * field is entirely absent (an old apps/api build), never merely an
 * explicit empty array -- so this test exercises the real
 * `pbx-admission-client.ts` projection the prior round's
 * `fixtureAdmissionPort` double bypassed entirely. */
function realAdmissionPortOverHttp(
  availableVerificationMethods: readonly VoiceVerificationMethod[] | "omit",
): PbxAdmissionPort {
  vi.spyOn(
    GoogleMetadataIdentityTokenSource.prototype,
    "getToken",
  ).mockResolvedValue("fixture");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        data: {
          session_id: "call-sess-1",
          call_authority_token: "token-1",
          line_capability: fixtureLineCapabilityWire(),
          recording_eligible: false,
          ...(availableVerificationMethods === "omit"
            ? {}
            : { available_verification_methods: availableVerificationMethods }),
        },
      }),
    ),
  );
  const port = createPbxAdmissionPortFromEnv({
    VOICE_API_BASE_URL: "https://voice.invalid",
  });
  if (!port) throw new Error("Expected a PBX admission port");
  return port;
}

/** Admits one call through a real `PbxGateway`'s own real ARI/Stasis entry
 * point, with admission reporting `availableVerificationMethods` exactly as
 * apps/api's `VoicePbxAdmissionService.admitCall` does -- via the real
 * `pbx-admission-client.ts` HTTP projection, not a synthetic double. */
async function buildAdmittedGatewayWithAvailability(
  availableVerificationMethods: readonly VoiceVerificationMethod[] | "omit",
  callerAni = "0912345678",
): Promise<{ gateway: PbxGateway; mediaSocket: FixturePbxWebSocket }> {
  const ari = new FixtureAriClient();
  const admission = realAdmissionPortOverHttp(availableVerificationMethods);
  const mediaSockets: FixturePbxWebSocket[] = [];
  const ariSockets: FixturePbxWebSocket[] = [];
  const gateway = new PbxGateway(
    FIXTURE_GATEWAY_CONFIG,
    ari,
    admission,
    fixturePbxWebSocketFactory(mediaSockets),
    fixturePbxWebSocketFactory(ariSockets),
  );
  await gateway.controller.handleEvent(
    fixtureInboundStasisStart("chan-1", "0288001000", callerAni),
  );
  return { gateway, mediaSocket: mediaSockets[0]! };
}

function fixtureFireMediaStart(mediaSocket: FixturePbxWebSocket): void {
  mediaSocket.fire("message", {
    data: fixtureMediaStartText("conn-em-1", "WebSocket/conn-em-1/1"),
  });
}

async function fixtureAttachExternalMediaLeg(gateway: PbxGateway): Promise<void> {
  await gateway.controller.handleEvent({
    type: "StasisStart",
    application: "drts-voice",
    args: ["call-sess-1"],
    channel: { id: "em-1", name: "WebSocket/conn-em-1/1" },
  });
}

async function awaitFrame(
  wire: Wire,
  predicate: (frame: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const frame = wire.sent.find(predicate);
    if (frame) return frame;
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for the expected frame");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Drives one call all the way from PBX admission through
 * `attachNativeVoiceCallBridge`'s real call site to the model's own
 * OpenAI Realtime tool catalog, using the real
 * `composeNativeVoiceDuplexSessionFactoryForProvider` composition (the
 * exact factory `server.ts` wires into `attachNativeVoiceCallBridge`). */
async function fullPathOpenAiCatalog(
  availableVerificationMethods: readonly VoiceVerificationMethod[] | "omit",
  callerAni?: string,
) {
  const { gateway, mediaSocket } = await buildAdmittedGatewayWithAvailability(
    availableVerificationMethods,
    callerAni,
  );
  const wire = new Wire();
  const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
    "openai_realtime",
    {
      env: { OPENAI_API_KEY: "sk-fixture" } as NodeJS.ProcessEnv,
      transportFactory: () => wire,
    },
  );
  if (!factory) throw new Error("Expected an OpenAI Realtime factory");
  const bridge = attachNativeVoiceCallBridge(gateway, {
    decision: { enabled: true, reason: "" },
    createDuplexSession: factory,
  });
  try {
    await fixtureAttachExternalMediaLeg(gateway);
    fixtureFireMediaStart(mediaSocket);
    expect(bridge.get("call-sess-1")).toBeDefined();
    wire.open();
    wire.message({ type: "session.created", session: { id: "session" } });
    const update = (await awaitFrame(wire, (frame) => frame.type === "session.update")) as {
      session: { tools: { name: string; parameters: unknown }[] };
    };
    return update.session.tools;
  } finally {
    bridge.close();
  }
}

describe("the real PBX admission path threads live identity-verification availability into attachNativeVoiceCallBridge's own duplex-session factory call", () => {
  it("excludes begin_identity_verification from the model's actual OpenAI tool catalog, via the full PBX admission -> StasisCallController -> native-voice-route path, when SMS is not configured at all", async () => {
    const otp = otpFixture(false);
    const methods = availableVoiceIdentityMethods(otp);
    expect(methods).toEqual([]);

    const tools = await fullPathOpenAiCatalog(methods, "0912345678");
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
    );
  });

  it("excludes begin_identity_verification when SMS is configured service-wide but this call's own admission projects no reachable channel (市話/callback-number leg)", async () => {
    // SMS *is* configured for this deployment -- `availableVoiceIdentityMethods`
    // alone would report `["sms_otp"]` -- but the per-call admission response
    // (the actual signal the model's catalog must follow) still reports `[]`,
    // e.g. because this leg's own caller number cannot receive SMS. A landline
    // ANI stands in for that per-call distinction; the admission response's
    // own `available_verification_methods: []` is what must drive the
    // catalog, never the service-wide default.
    const otp = otpFixture(true);
    expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);

    const tools = await fullPathOpenAiCatalog([], "0227001000");
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
    );
  });

  it("excludes begin_identity_verification when apps/api's admission response omits available_verification_methods entirely (round12 regression: old API build, never silently promoted to the static sms_otp default)", async () => {
    const tools = await fullPathOpenAiCatalog("omit", "0912345678");
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
    );
  });

  it("advertises begin_identity_verification with exactly the live sms_otp enum through the full PBX admission path when SMS is available", async () => {
    const otp = otpFixture(true);
    const methods = availableVoiceIdentityMethods(otp);
    expect(methods).toEqual(["sms_otp"]);

    const tools = await fullPathOpenAiCatalog(methods);
    const begin = tools.find(
      (tool) => tool.name === "begin_identity_verification",
    )!;
    expect(methodEnum(begin.parameters)).toEqual(["sms_otp"]);
  });
});

// ---------------------------------------------------------------------------
// VOICE-AUTH-CHANNEL-PARITY-20261220 (C10-1): the recording-consent and
// confirmation-readback slots (`native-voice-route.ts`'s
// `createRecordingConsentConfirmationSlot`, `native-confirmation-
// wiring.ts`'s `createNativeDuplexConfirmationReadbackAudioPlayer`) call
// the same real `composeNativeVoiceDuplexSessionFactoryForProvider`
// factory with only 2 args -- never threading `availableVerificationMethods`
// at all. The fix lives in the composition itself (treating an unresolved
// 3rd argument the same as an explicit `[]`), so this proves it from the
// factory's own call shape, without needing either confirmation slot's own
// orchestration code.
// ---------------------------------------------------------------------------

describe("the real composition factory excludes begin_identity_verification for 2-arg confirmation-slot call sites", () => {
  it("OpenAI: a factory call omitting availableVerificationMethods entirely (the exact shape createRecordingConsentConfirmationSlot/createNativeDuplexConfirmationReadbackAudioPlayer use) never advertises sms_otp", async () => {
    const wire = new Wire();
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      {
        env: { OPENAI_API_KEY: "sk-fixture" } as NodeJS.ProcessEnv,
        transportFactory: () => wire,
      },
    );
    if (!factory) throw new Error("Expected an OpenAI Realtime factory");
    const session = factory("fixture-session", buildFence());
    const ready = session.connect();
    wire.open();
    wire.message({ type: "session.created", session: { id: "session" } });
    await ready;
    try {
      const update = wire.sent.find(
        (frame) => frame.type === "session.update",
      ) as { session: { tools: { name: string }[] } };
      expect(update.session.tools.map((tool) => tool.name).sort()).toEqual(
        EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION,
      );
    } finally {
      session.terminate();
    }
  });

  it("Gemini: a factory call omitting availableVerificationMethods entirely (the exact shape createRecordingConsentConfirmationSlot/createNativeDuplexConfirmationReadbackAudioPlayer use) never advertises sms_otp", async () => {
    const wire = new Wire();
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "gemini_live",
      {
        env: {
          VOICE_NATIVE_GEMINI_PROJECT: "fixture-project",
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "fixture-tok",
        } as NodeJS.ProcessEnv,
        transportFactory: () => wire,
      },
    );
    if (!factory) throw new Error("Expected a Gemini Live factory");
    const session = factory("fixture-session", buildFence());
    const ready = session.connect();
    wire.open();
    wire.message({ setupComplete: {} });
    await ready;
    try {
      const setup = wire.sent.find((frame) => "setup" in frame) as {
        setup: { tools: [{ functionDeclarations: { name: string }[] }] };
      };
      expect(
        setup.setup.tools[0].functionDeclarations
          .map((tool) => tool.name)
          .sort(),
      ).toEqual(EVERY_TOOL_NAME_EXCEPT_BEGIN_IDENTITY_VERIFICATION);
    } finally {
      session.terminate();
    }
  });
});
