/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-2: offline unit coverage for
 * `./worker-profile.ts`. Every case below calls the real production
 * resolvers (`composeNativeVoiceRoute`, `resolveConfiguredNativeVoiceProvider`,
 * `resolveGeminiLiveVertexConfig`, `createRuntimeHostedNativeVoiceAccess`,
 * `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE`) through `./worker-profile.ts`'s
 * thin comparison layer with an explicit synthetic env -- never
 * `process.env`, never a real credential, never a network call or SIP
 * session.
 */
import { Socket } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  checkWorkerProfileConsistency,
  compareWorkerProfileToApprovedScope,
  resolveWorkerProfile,
  type ApprovedLiveWorkerScope,
} from "./worker-profile";

// This module and every function it calls is a pure, synchronous config
// resolver. Guard the whole file against any network activity creeping in,
// the same way ./preflight.test.mjs guards its own offline contract.
let fetchGuard: ReturnType<typeof vi.spyOn>;
let socketGuard: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  const fail = () => {
    throw new Error("unexpected network activity in worker-profile tests");
  };
  fetchGuard = vi.spyOn(globalThis, "fetch").mockImplementation(fail as never);
  socketGuard = vi
    .spyOn(Socket.prototype, "connect")
    .mockImplementation(fail as never);
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
  expect(socketGuard).not.toHaveBeenCalled();
});
afterAll(() => {
  fetchGuard.mockRestore();
  socketGuard.mockRestore();
});

const PRICED_REGION = "us-central1";
const GEMINI_MODEL = "gemini-live-2.5-flash-native-audio";
const OPENAI_MODEL = "gpt-realtime";
const OPENAI_PROTOCOL = "ga";
const GEMINI_PROTOCOL = "v1beta1";

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
    ...overrides,
  };
}

function geminiEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return baseEnv({
    VOICE_NATIVE_PROVIDER: "gemini_live",
    VOICE_NATIVE_GEMINI_PROJECT: "fixture-project",
    VOICE_NATIVE_GEMINI_LOCATION: PRICED_REGION,
    VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    ...overrides,
  });
}

function openAiEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return baseEnv({
    VOICE_NATIVE_PROVIDER: "openai_realtime",
    VOICE_NATIVE_REALTIME_API_KEY: "sk-fixture-not-a-real-key",
    ...overrides,
  });
}

const approvedGemini: ApprovedLiveWorkerScope = {
  provider: "gemini_live",
  model: GEMINI_MODEL,
  region: PRICED_REGION,
  protocol: GEMINI_PROTOCOL,
};

const approvedOpenAi: ApprovedLiveWorkerScope = {
  provider: "openai_realtime",
  model: OPENAI_MODEL,
  region: PRICED_REGION,
  protocol: OPENAI_PROTOCOL,
};

describe("VOICE-E2E-LIVE-PROVIDER-001-DEV-2: resolveWorkerProfile", () => {
  it("resolves Gemini Live's actual project/model/location when explicitly selected", () => {
    const profile = resolveWorkerProfile(geminiEnv());
    expect(profile).toEqual({
      routeEnabled: true,
      routeDisabledReason: undefined,
      hostedTransportConfigured: true,
      provider: "gemini_live",
      model: GEMINI_MODEL,
      region: PRICED_REGION,
      protocol: undefined, // unconfirmable -- see module doc
    });
  });

  it("resolves OpenAI Realtime's fixed model/protocol when explicitly selected", () => {
    const profile = resolveWorkerProfile(openAiEnv());
    expect(profile).toEqual({
      routeEnabled: true,
      routeDisabledReason: undefined,
      hostedTransportConfigured: true,
      provider: "openai_realtime",
      model: OPENAI_MODEL,
      region: undefined, // unconfirmable -- see module doc
      protocol: OPENAI_PROTOCOL,
    });
  });

  it("falls back to the same default provider order as the worker when VOICE_NATIVE_PROVIDER is unset (OpenAI key present)", () => {
    const env = baseEnv({
      VOICE_NATIVE_REALTIME_API_KEY: "sk-fixture-not-a-real-key",
    });
    expect(resolveWorkerProfile(env).provider).toBe("openai_realtime");
  });

  it("falls back to Gemini when no VOICE_NATIVE_PROVIDER is set and only Gemini credentials are present", () => {
    const env = baseEnv({
      VOICE_NATIVE_GEMINI_PROJECT: "fixture-project",
      VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    });
    expect(resolveWorkerProfile(env).provider).toBe("gemini_live");
  });

  it("resolves no provider at all when no credentials for either are configured (insufficient configuration)", () => {
    const profile = resolveWorkerProfile(baseEnv());
    expect(profile.provider).toBeUndefined();
    expect(profile.model).toBeUndefined();
    expect(profile.region).toBeUndefined();
    expect(profile.protocol).toBeUndefined();
  });

  it("reports the native route disabled when VOICE_NATIVE_ROUTE_ENABLED is not 'true', even with full provider credentials", () => {
    const profile = resolveWorkerProfile(
      geminiEnv({ VOICE_NATIVE_ROUTE_ENABLED: "false" }),
    );
    expect(profile.routeEnabled).toBe(false);
    expect(profile.routeDisabledReason).toMatch(/VOICE_NATIVE_ROUTE_ENABLED/);
    // The provider itself still resolves -- route gating and provider
    // credential resolution are two independent checks in production.
    expect(profile.provider).toBe("gemini_live");
  });

  it("reports hosted transport unconfigured when only VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED is missing", () => {
    const profile = resolveWorkerProfile(
      openAiEnv({ VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false" }),
    );
    expect(profile.routeEnabled).toBe(true);
    expect(profile.hostedTransportConfigured).toBe(false);
    expect(profile.provider).toBe("openai_realtime");
  });

  it("fails the strict-environment route gate when no verified credentials exist, even with VOICE_NATIVE_ROUTE_ENABLED=true", () => {
    const profile = resolveWorkerProfile(baseEnv({ DRTS_ENV: "production" }));
    expect(profile.routeEnabled).toBe(false);
    expect(profile.routeDisabledReason).toMatch(/Strict environment/);
  });

  it("never reads process.env -- only the env object explicitly passed in", () => {
    const original = process.env.VOICE_NATIVE_PROVIDER;
    process.env.VOICE_NATIVE_PROVIDER = "gemini_live";
    try {
      const profile = resolveWorkerProfile(openAiEnv());
      expect(profile.provider).toBe("openai_realtime");
    } finally {
      if (original === undefined) delete process.env.VOICE_NATIVE_PROVIDER;
      else process.env.VOICE_NATIVE_PROVIDER = original;
    }
  });
});

describe("VOICE-E2E-LIVE-PROVIDER-001-DEV-2: compareWorkerProfileToApprovedScope / checkWorkerProfileConsistency", () => {
  it("is never consistent for a fully matching Gemini profile -- protocol has no resolver and stays unconfirmed, refusing to pass", () => {
    const result = checkWorkerProfileConsistency(approvedGemini, geminiEnv());
    expect(result.liveAuthorized).toBe(false);
    expect(result.fields.provider).toEqual({ status: "match" });
    expect(result.fields.model).toEqual({ status: "match" });
    expect(result.fields.region).toEqual({ status: "match" });
    expect(result.fields.protocol).toEqual({ status: "unconfirmed" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("protocol_unconfirmed");
  });

  it("is never consistent for a fully matching OpenAI profile -- region has no resolver and stays unconfirmed, refusing to pass", () => {
    const result = checkWorkerProfileConsistency(approvedOpenAi, openAiEnv());
    expect(result.fields.provider).toEqual({ status: "match" });
    expect(result.fields.model).toEqual({ status: "match" });
    expect(result.fields.protocol).toEqual({ status: "match" });
    expect(result.fields.region).toEqual({ status: "unconfirmed" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("region_unconfirmed");
  });

  it("catches a model drift between the approved plan and the worker's actual env (VOICE_NATIVE_GEMINI_MODEL_ID override)", () => {
    const driftedEnv = geminiEnv({
      VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-1.5-flash",
    });
    const before = structuredClone({ approvedGemini, driftedEnv });
    const result = checkWorkerProfileConsistency(approvedGemini, driftedEnv);
    expect(result.fields.model).toEqual({
      status: "mismatch",
      approved: GEMINI_MODEL,
      resolved: "gemini-live-1.5-flash",
    });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("model_mismatch");
    expect({ approvedGemini, driftedEnv }).toEqual(before);
  });

  it("catches a region drift between the approved plan and the worker's actual env (VOICE_NATIVE_GEMINI_LOCATION override)", () => {
    const driftedEnv = geminiEnv({
      VOICE_NATIVE_GEMINI_LOCATION: "asia-east1",
    });
    const result = checkWorkerProfileConsistency(approvedGemini, driftedEnv);
    expect(result.fields.region).toEqual({
      status: "mismatch",
      approved: PRICED_REGION,
      resolved: "asia-east1",
    });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("region_mismatch");
  });

  it("catches the exact drift the precheck plan alone cannot see: provider/model resolve as approved, but the native route is disabled", () => {
    const envWithRouteDisabled = geminiEnv({
      VOICE_NATIVE_ROUTE_ENABLED: "false",
    });
    const result = checkWorkerProfileConsistency(
      approvedGemini,
      envWithRouteDisabled,
    );
    // The scope fields the precheck plan actually inspects (provider/model/
    // region) all match the approved plan -- ./preflight.mjs has no signal
    // that would ever reject this run. Only comparing against the worker's
    // own route resolution surfaces the drift.
    expect(result.fields.provider).toEqual({ status: "match" });
    expect(result.fields.model).toEqual({ status: "match" });
    expect(result.fields.region).toEqual({ status: "match" });
    expect(result.routeEnabled).toBe(false);
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("route_disabled");
  });

  it("catches the native route enabled but hosted transport disabled -- a second, independent gate preflight never inspects", () => {
    const envWithHostedTransportDisabled = openAiEnv({
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false",
    });
    const result = checkWorkerProfileConsistency(
      approvedOpenAi,
      envWithHostedTransportDisabled,
    );
    expect(result.fields.provider).toEqual({ status: "match" });
    expect(result.fields.model).toEqual({ status: "match" });
    expect(result.fields.protocol).toEqual({ status: "match" });
    expect(result.routeEnabled).toBe(true);
    expect(result.hostedTransportConfigured).toBe(false);
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("hosted_transport_not_configured");
  });

  it("rejects when the approved plan names a provider the env has no credentials for at all (insufficient configuration)", () => {
    const result = checkWorkerProfileConsistency(approvedGemini, baseEnv());
    expect(result.fields.provider).toEqual({
      status: "mismatch",
      approved: "gemini_live",
      resolved: "none",
    });
    expect(result.fields.model).toEqual({ status: "unconfirmed" });
    expect(result.fields.region).toEqual({ status: "unconfirmed" });
    expect(result.fields.protocol).toEqual({ status: "unconfirmed" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("provider_mismatch");
  });

  it("rejects when the env actually resolves a different provider than the approved plan names", () => {
    const result = checkWorkerProfileConsistency(approvedOpenAi, geminiEnv());
    expect(result.fields.provider).toEqual({
      status: "mismatch",
      approved: "openai_realtime",
      resolved: "gemini_live",
    });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("provider_mismatch");
  });

  it("never mutates its inputs", () => {
    const resolved = resolveWorkerProfile(geminiEnv());
    const before = structuredClone({ approvedGemini, resolved });
    compareWorkerProfileToApprovedScope(approvedGemini, resolved);
    expect({ approvedGemini, resolved }).toEqual(before);
  });
});
