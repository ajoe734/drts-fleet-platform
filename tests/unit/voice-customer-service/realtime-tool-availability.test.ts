import { describe, expect, it, vi } from "vitest";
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
