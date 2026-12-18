/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-2: offline unit coverage for
 * `./worker-profile.ts`. Every case below calls the real production
 * resolvers (`composeNativeVoiceRoute`, `resolveConfiguredNativeVoiceProvider`,
 * `resolveGeminiLiveVertexConfig`, `createRuntimeHostedNativeVoiceAccess`,
 * `composeNativeVoiceDuplexSessionFactory`, `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE`)
 * through `./worker-profile.ts`'s thin comparison layer with an explicit
 * synthetic env -- never `process.env`, never a real credential, never a
 * network call or SIP session.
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
  checkPreflightAndWorkerProfile,
  checkWorkerProfileConsistency,
  compareWorkerProfileToApprovedScope,
  resolveWorkerProfile,
  type ApprovedLiveWorkerScope,
  type PreflightProviderResult,
} from "./worker-profile";

// This module and every function it calls is a pure, synchronous config
// resolver (the one exception, checkPreflightAndWorkerProfile, only awaits a
// dynamic import -- never network or a socket). Guard the whole file against
// any network activity creeping in, the same way ./preflight.test.mjs guards
// its own offline contract.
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
    expect(profile.routeEnabled).toBe(true);
    expect(profile.routeDisabledReason).toBeUndefined();
    expect(profile.hostedTransportConfigured).toBe(true);
    expect(profile.provider).toBe("gemini_live");
    expect(profile.matchesModel?.(GEMINI_MODEL)).toBe(true);
    expect(profile.matchesModel?.("some-other-model")).toBe(false);
    expect(profile.matchesRegion?.(PRICED_REGION)).toBe(true);
    expect(profile.matchesRegion?.("asia-east1")).toBe(false);
    expect(profile.matchesProtocol).toBeUndefined(); // unconfirmable -- see module doc
  });

  it("resolves OpenAI Realtime's fixed model/protocol when explicitly selected", () => {
    const profile = resolveWorkerProfile(openAiEnv());
    expect(profile.routeEnabled).toBe(true);
    expect(profile.routeDisabledReason).toBeUndefined();
    expect(profile.hostedTransportConfigured).toBe(true);
    expect(profile.provider).toBe("openai_realtime");
    expect(profile.matchesModel?.(OPENAI_MODEL)).toBe(true);
    expect(profile.matchesModel?.("some-other-model")).toBe(false);
    expect(profile.matchesRegion).toBeUndefined(); // unconfirmable -- see module doc
    expect(profile.matchesProtocol?.(OPENAI_PROTOCOL)).toBe(true);
    expect(profile.matchesProtocol?.("v1beta1")).toBe(false);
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

  it("prefers OpenAI by the same default precedence as composeNativeVoiceDuplexSessionFactory when both providers' credentials are present and VOICE_NATIVE_PROVIDER is unset", () => {
    const env = baseEnv({
      VOICE_NATIVE_REALTIME_API_KEY: "sk-fixture-not-a-real-key",
      VOICE_NATIVE_GEMINI_PROJECT: "fixture-project",
      VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    });
    const profile = resolveWorkerProfile(env);
    expect(profile.provider).toBe("openai_realtime");
    expect(profile.hostedTransportConfigured).toBe(true);
  });

  it("resolves no provider at all when no credentials for either are configured (insufficient configuration)", () => {
    const profile = resolveWorkerProfile(baseEnv());
    expect(profile.provider).toBeUndefined();
    expect(profile.matchesModel).toBeUndefined();
    expect(profile.matchesRegion).toBeUndefined();
    expect(profile.matchesProtocol).toBeUndefined();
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

  it("reports hosted transport unconfigured when the resolved Gemini project is not a well-formed PROJECT_ID, even though route/provider still resolve", () => {
    const profile = resolveWorkerProfile(
      geminiEnv({ VOICE_NATIVE_GEMINI_PROJECT: "INVALID_PROJECT" }),
    );
    expect(profile.routeEnabled).toBe(true);
    // Provider credential resolution only checks presence, not format -- it
    // still resolves to gemini_live, same as every other independent gate
    // in this module.
    expect(profile.provider).toBe("gemini_live");
    expect(profile.hostedTransportConfigured).toBe(false);
  });

  it("reports hosted transport unconfigured when the resolved Gemini location is not a well-formed VERTEX_LOCATION", () => {
    const profile = resolveWorkerProfile(
      geminiEnv({ VOICE_NATIVE_GEMINI_LOCATION: "not a location" }),
    );
    expect(profile.provider).toBe("gemini_live");
    expect(profile.hostedTransportConfigured).toBe(false);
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

  it("never exposes any raw env value -- JSON.stringify of the resolved profile contains none of a synthetic secret planted in VOICE_NATIVE_GEMINI_MODEL_ID/LOCATION", () => {
    const secretModelId = "sk-proj-SECRET1234567890abcdef";
    // Must still satisfy the real VERTEX_LOCATION format
    // (apps/voice-media-worker/src/providers/native-voice/
    // hosted-native-websocket.ts) so this case exercises the leak check
    // on its own, independent of the malformed-target case covered above.
    const secretLocation = "us-secretcreds1";
    const profile = resolveWorkerProfile(
      geminiEnv({
        VOICE_NATIVE_GEMINI_MODEL_ID: secretModelId,
        VOICE_NATIVE_GEMINI_LOCATION: secretLocation,
      }),
    );
    // The comparator closures still see the real resolved value internally --
    // that is how drift detection works -- but nothing assigns it to a plain
    // property, so JSON.stringify (which silently drops function values)
    // structurally cannot serialize it.
    expect(profile.matchesModel?.(secretModelId)).toBe(true);
    expect(profile.matchesRegion?.(secretLocation)).toBe(true);
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain(secretModelId);
    expect(serialized).not.toContain(secretLocation);
    expect(serialized).not.toContain("SECRET");
    // The only string-valued property is the bounded provider enum --
    // model/region are only ever reachable through the matcher closures
    // above, which JSON.stringify silently drops.
    expect(JSON.parse(serialized)).toEqual({
      routeEnabled: true,
      hostedTransportConfigured: true,
      provider: "gemini_live",
    });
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
    expect(result.fields.model).toEqual({ status: "mismatch" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("model_mismatch");
    expect({ approvedGemini, driftedEnv }).toEqual(before);
    expect(JSON.stringify(result)).not.toContain("gemini-live-1.5-flash");
  });

  it("catches a region drift between the approved plan and the worker's actual env (VOICE_NATIVE_GEMINI_LOCATION override)", () => {
    const driftedEnv = geminiEnv({
      VOICE_NATIVE_GEMINI_LOCATION: "asia-east1",
    });
    const result = checkWorkerProfileConsistency(approvedGemini, driftedEnv);
    expect(result.fields.region).toEqual({ status: "mismatch" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("region_mismatch");
    expect(JSON.stringify(result)).not.toContain("asia-east1");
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

  it("catches a malformed Vertex target (invalid PROJECT_ID) as hosted-transport-not-configured even when provider/model/region all match the approved plan", () => {
    const envWithInvalidProject = geminiEnv({
      VOICE_NATIVE_GEMINI_PROJECT: "INVALID_PROJECT",
    });
    const result = checkWorkerProfileConsistency(
      approvedGemini,
      envWithInvalidProject,
    );
    expect(result.fields.provider).toEqual({ status: "match" });
    expect(result.fields.model).toEqual({ status: "match" });
    expect(result.fields.region).toEqual({ status: "match" });
    expect(result.hostedTransportConfigured).toBe(false);
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("hosted_transport_not_configured");
  });

  it("rejects when the approved plan names a provider the env has no credentials for at all (insufficient configuration)", () => {
    const result = checkWorkerProfileConsistency(approvedGemini, baseEnv());
    expect(result.fields.provider).toEqual({ status: "mismatch" });
    expect(result.fields.model).toEqual({ status: "unconfirmed" });
    expect(result.fields.region).toEqual({ status: "unconfirmed" });
    expect(result.fields.protocol).toEqual({ status: "unconfirmed" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("provider_mismatch");
  });

  it("rejects when the env actually resolves a different provider than the approved plan names", () => {
    const result = checkWorkerProfileConsistency(approvedOpenAi, geminiEnv());
    expect(result.fields.provider).toEqual({ status: "mismatch" });
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("provider_mismatch");
  });

  it("rejects an approved scope whose provider is outside the real enum (e.g. a bogus 'none' sentinel) instead of ever matching an unresolved provider", () => {
    const bogusApproved = {
      provider: "none",
      model: GEMINI_MODEL,
      region: PRICED_REGION,
      protocol: GEMINI_PROTOCOL,
      // Cast through unknown: this simulates an untyped JS caller, which is
      // exactly the caller this guard protects against.
    } as unknown as ApprovedLiveWorkerScope;
    const result = checkWorkerProfileConsistency(bogusApproved, baseEnv());
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("invalid_approved_scope");
    expect(result.fields.provider).toEqual({ status: "unconfirmed" });
  });

  it("rejects an approved scope with a missing/blank field instead of silently treating it as absent", () => {
    const blankApproved = {
      ...approvedGemini,
      model: "",
    };
    const result = checkWorkerProfileConsistency(blankApproved, geminiEnv());
    expect(result.consistent).toBe(false);
    expect(result.reason).toBe("invalid_approved_scope");
  });

  it("never mutates its inputs", () => {
    const resolved = resolveWorkerProfile(geminiEnv());
    const before = structuredClone({
      approvedGemini,
      routeEnabled: resolved.routeEnabled,
      provider: resolved.provider,
    });
    compareWorkerProfileToApprovedScope(approvedGemini, resolved);
    expect({
      approvedGemini,
      routeEnabled: resolved.routeEnabled,
      provider: resolved.provider,
    }).toEqual(before);
  });
});

// Minimal, valid ./preflight.mjs request/controller fixtures, built with the
// exact same evidence helpers preflight.test.mjs itself uses. Reused here --
// not reimplemented -- only to prove the integration contract: a plan that
// `preflightProvider` alone approves can still be rejected once compared
// against the worker's own resolved profile.
// Non-literal specifiers (see ./worker-profile.ts's own PREFLIGHT_MODULE_PATH
// doc comment) keep these dynamic imports type-opaque instead of tsc trying,
// and failing under `allowJs: false`, to resolve declaration types for a
// literal import() of a plain-JS module.
const FORMAT_MODULE_PATH = "../evidence/format.mjs";
const PREFLIGHT_MODULE_PATH = "./preflight.mjs";

describe("VOICE-E2E-LIVE-PROVIDER-001-DEV-2: checkPreflightAndWorkerProfile (reuses ./preflight.mjs's preflightProvider)", () => {
  async function buildGeminiFixture() {
    const { digestBytes, artifactRef, manifestSha256, LIVE, fixtureSha256 } =
      (await import(FORMAT_MODULE_PATH)) as {
        digestBytes: (bytes: string) => string;
        artifactRef: (sha256: string) => { sha256: string; uri: string };
        manifestSha256: (manifest: unknown) => string;
        LIVE: string;
        fixtureSha256: string;
      };
    const { pricingSha256 } = (await import(PREFLIGHT_MODULE_PATH)) as {
      pricingSha256: string;
    };
    const id = (label: string) => digestBytes("fixture:" + label);
    const ref = (label: string) => artifactRef(id(label));
    const now = "2026-01-01T12:00:00.000Z";
    const run = {
      cases: ["VA-R03"],
      projectIdHash: id("project"),
      runnerIdHash: id("runner"),
      runtimePrincipalHash: id("principal"),
      dataScope: "isolated_synthetic",
      validFrom: "2026-01-01T11:00:00.000Z",
      validUntil: "2026-01-01T13:00:00.000Z",
      scope: {
        candidateSha: "ab".repeat(20),
        candidateIdHash: id("candidate"),
        apiImageDigest: "sha256:" + id("api"),
        workerImageDigest: "sha256:" + id("worker"),
        pbxPackageDigest: "sha256:" + id("pbx"),
        pbxModuleManifest: ref("modules"),
        schemaVersion: "1",
        migrationSha256: id("migration"),
        fixtureSha256,
        dataSha256: id("data"),
        configSha256: id("config"),
        corpusSha256: id("corpus"),
        promptSha256: id("prompt"),
        toolSchemaSha256: id("tools"),
        environment: "isolated_hosted",
        runNamespaceHash: id("namespace"),
        evidenceClass: LIVE,
        provider: approvedGemini.provider,
        model: approvedGemini.model,
        region: approvedGemini.region,
        protocol: approvedGemini.protocol,
        profile: "fixture",
        audioProfile: {
          codec: "PCMU",
          sampleRateHz: 8000,
          channels: 1,
          packetizationMs: 20,
        },
        costCeilingUsdMicros: 1_000_000,
        pricingSha256,
      },
    };
    const receipt = {
      version: 1,
      taskId: "VOICE-E2E-LIVE-PROVIDER-001",
      decision: "approved",
      approverIdHash: id("approver"),
      run: structuredClone(run),
    };
    const controller = {
      now,
      receipt,
      executionAuthorization: artifactRef(manifestSha256(receipt)),
    };
    const request = { run, output: [] };
    return { request, controller };
  }

  it("preflightProvider alone approves a plan with no worker-side signal, but checkPreflightAndWorkerProfile still rejects the env drift preflight cannot see", async () => {
    const { request, controller } = await buildGeminiFixture();

    const preflight = (await import(PREFLIGHT_MODULE_PATH)) as {
      preflightProvider: (
        request: unknown,
        controller: unknown,
      ) => PreflightProviderResult;
    };
    const preflightAlone = preflight.preflightProvider(request, controller);
    expect(preflightAlone.ok).toBe(true);
    expect(preflightAlone.liveAuthorized).toBe(false);

    // Same approved plan, but the worker's own env has drifted (route
    // disabled) -- a drift ./preflight.mjs's request/receipt comparison has
    // no field for at all.
    const driftedEnv = geminiEnv({ VOICE_NATIVE_ROUTE_ENABLED: "false" });
    const combined = await checkPreflightAndWorkerProfile(
      request,
      controller,
      approvedGemini,
      driftedEnv,
    );
    expect(combined.preflight.ok).toBe(true);
    expect(combined.workerProfile.consistent).toBe(false);
    expect(combined.workerProfile.reason).toBe("route_disabled");
    expect(combined.ok).toBe(false);
    expect(combined.liveAuthorized).toBe(false);
  });

  it("is ok only when both preflightProvider and the worker profile check agree, and never when either alone rejects", async () => {
    const { request, controller } = await buildGeminiFixture();

    const consistentEnv = geminiEnv();
    const consistentCombined = await checkPreflightAndWorkerProfile(
      request,
      controller,
      approvedGemini,
      consistentEnv,
    );
    // protocol is still unconfirmed for Gemini (see module doc), so this
    // specific plan never reaches ok: true even when nothing has drifted --
    // the same refuse-by-default posture as a single checkWorkerProfileConsistency call.
    expect(consistentCombined.preflight.ok).toBe(true);
    expect(consistentCombined.workerProfile.consistent).toBe(false);
    expect(consistentCombined.ok).toBe(false);

    const invalidRequest = await checkPreflightAndWorkerProfile(
      { ...request, run: undefined },
      controller,
      approvedGemini,
      consistentEnv,
    );
    expect(invalidRequest.preflight.ok).toBe(false);
    expect(invalidRequest.ok).toBe(false);
  });
});
