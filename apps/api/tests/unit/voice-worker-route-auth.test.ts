import { generateKeyPairSync, randomUUID } from "node:crypto";

import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  AUTH_ALLOWED_REALMS_KEY,
  AUTH_OPEN_ROUTE_KEY,
  BootstrapAuthGuard,
  JwtAuthService,
  VoiceCapabilityService,
  VoiceCapabilityGuard,
  SigningKeyRing,
  resolveRouteAuthPolicy,
  type AuthenticatedRequestLike,
  type BootstrapRequestIdentity,
} from "../../src/common/auth";
import {
  GOOGLE_WORKLOAD_IDENTITY_HEADER,
  GoogleWorkloadIdentityAdapter,
} from "../../src/modules/auth/google-workload-identity.adapter";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { VoiceBookingController } from "../../src/modules/voice-booking/voice-booking.controller";
import type { VoiceBookingRepository } from "../../src/modules/voice-booking/voice-booking.repository";
import {
  createVoiceEvidenceAccess,
  VoiceEvidenceService,
} from "../../src/modules/voice-booking/voice-evidence.service";

const issueScope = "voice:capability:issue";
const account = "worker@unit.invalid";
const audience = "https://voice-api.unit.invalid";
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const kid = randomUUID();
const sessionId = randomUUID();
const confirmationId = randomUUID();
const binding = {
  voiceSessionId: sessionId,
  resourceScopeId: randomUUID(),
  routeProfileVersion: 1,
  leaseEpoch: 3,
};
const worker: BootstrapRequestIdentity = {
  actorId: "voice-media-worker",
  principalId: "voice-media-worker",
  authMode: "jwt_bearer",
  actorType: "system",
  realm: "system",
  tenantId: null,
  requestId: null,
  scopes: [issueScope],
  roles: [],
  roleFamilies: [],
};

function googleToken(overrides: jwt.JwtPayload = {}) {
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      sub: "worker-subject",
      email: account,
      email_verified: true,
      aud: audience,
      ...overrides,
    },
    privateKey,
    { algorithm: "RS256", keyid: kid, expiresIn: 300 },
  );
}

beforeAll(() => {
  vi.stubEnv("DRTS_ENV", "staging");
  vi.stubEnv("JWT_SECRET", randomUUID());
  vi.stubEnv(
    "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS",
    JSON.stringify([
      {
        principalId: worker.principalId,
        serviceAccountEmail: account,
        allowedTokenAudiences: [audience],
        scopes: [issueScope],
        routeScopes: ["GET callcenter/voice/*", "POST callcenter/voice/*"],
      },
    ]),
  );
  // Only the remote key set is substituted. The adapter validates each signed
  // assertion against the registry and uses the real in-memory replay ledger.
  vi.stubGlobal("fetch", async (url: string) => {
    expect(url).toBe("https://www.googleapis.com/oauth2/v3/certs");
    return Response.json({
      keys: [{ kid, ...publicKey.export({ format: "jwk" }) }],
    });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function fixture() {
  const repo = new IdentityRepository();
  const adapter = new GoogleWorkloadIdentityAdapter(repo);
  const guard = new BootstrapAuthGuard(
    new Reflector(),
    new JwtAuthService(repo),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    adapter,
  );
  return { guard, adapter };
}

const controller = VoiceBookingController;
const prefix = Reflect.getMetadata(PATH_METADATA, controller);
const routes = Object.getOwnPropertyNames(controller.prototype).flatMap(
  (name) => {
    const handler = controller.prototype[name as keyof VoiceBookingController];
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)];
    if (!method) return [];
    const paths: string | string[] = Reflect.getMetadata(
      PATH_METADATA,
      handler,
    );
    const realms: string[] =
      Reflect.getMetadata(AUTH_ALLOWED_REALMS_KEY, handler) ?? [];
    const open = Reflect.getMetadata(AUTH_OPEN_ROUTE_KEY, handler) === true;
    return [paths].flat().map((path) => ({
      name,
      handler,
      method,
      realms,
      open,
      path,
      originalUrl:
        "/api/" +
        prefix +
        "/" +
        path
          .replace(":sessionId", sessionId)
          .replace(":confirmationId", confirmationId)
          .replace(":handoffId", randomUUID())
          .replace(":workId", randomUUID()),
    }));
  },
);
type Route = (typeof routes)[number];
const workloads = routes.filter(
  ({ realms }) => realms.length === 1 && realms[0] === "system",
);
const dedicated = routes.filter(({ open }) => open);
const capabilities = new VoiceCapabilityService();

function capabilityToken() {
  return capabilities.issue(worker, {
    ...binding,
    scopes: ["session_execute", "order_read_bound"],
  }).token;
}

function requestFor(route: Route, token: string) {
  const request: AuthenticatedRequestLike = {
    method: route.method,
    originalUrl: route.originalUrl,
    headers: { authorization: "Bearer " + token },
  };
  const context = new ExecutionContextHost(
    [request],
    controller,
    route.handler,
  );
  return { request, context };
}

describe("voice worker route authentication", () => {
  it("keeps the workload policy as narrow as the controller contract", () => {
    expect(workloads).toHaveLength(27);
    for (const route of workloads) {
      expect(
        resolveRouteAuthPolicy(route.method, route.originalUrl),
        route.path,
      ).toMatchObject({
        allowedRealms: ["system"],
        requiredScopes: [issueScope],
      });
    }
  });

  it("reuses one metadata assertion across every workload endpoint and retry", async () => {
    const { guard } = fixture();
    const token = googleToken();
    for (const route of [...workloads, ...workloads]) {
      const { request, context } = requestFor(route, token);
      expect(await guard.canActivate(context), route.path).toBe(true);
      expect(request.identity).toMatchObject(worker);
    }
  });

  it("retains the adapter's default one-time consumption", async () => {
    const { adapter } = fixture();
    const headers = { [GOOGLE_WORKLOAD_IDENTITY_HEADER]: googleToken() };
    const context = {
      requestPath: "/api/callcenter/voice/pbx/admissions",
      requestMethod: "POST",
    };
    await expect(
      adapter.verifyServicePrincipal(headers, context),
    ).resolves.toMatchObject({ scopes: [issueScope] });
    await expect(
      adapter.verifyServicePrincipal(headers, context),
    ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_REPLAYED" });
  });

  it("leaves the bearer to the voice verifier without granting IAM identity", async () => {
    const { guard } = fixture();
    const token = capabilityToken();
    expect(dedicated).toHaveLength(11);
    for (const route of dedicated) {
      const { request, context } = requestFor(route, token);
      expect(await guard.canActivate(context), route.path).toBe(true);
      expect(request.identity).toBeUndefined();
      expect(request.headers.authorization).toBe("Bearer " + token);
    }
  });
});

// Exercise the real handlers after Nest's global gate. Only session storage and
// work after authentication are fixtures. In particular, recording evidence
// uses the module's production access factory, which fails closed with null.
function capabilityFixture() {
  const session = { ...binding, callId: "current-call", controlOwner: "ai" };
  const readEvidence = vi.fn(async () => null);
  const repository = {
    findSessionById: async (id: string) => (id === sessionId ? session : null),
    findResourceScopeById: async () => ({ status: "active" }),
    findConfirmationById: async () => null,
    listSessionIntents: async () => [],
    findActiveSessionConfirmation: readEvidence,
  } as unknown as VoiceBookingRepository;
  const verifier = new VoiceCapabilityGuard(capabilities, repository);
  const evidence = new VoiceEvidenceService(
    {} as never,
    repository,
    createVoiceEvidenceAccess(verifier, repository),
  );
  const api: VoiceBookingController = Object.assign(
    Object.create(controller.prototype),
    {
      voiceCapabilityGuard: verifier,
      voiceCapabilityService: capabilities,
      voiceBookingRepository: repository,
      voiceEvidenceService: evidence,
      voiceBookingCommandService: {},
      voiceBookingAuthorizationService: {},
      voiceHandoffService: {},
      voiceConfirmationService: {
        markProposalReadbackCompleted: async () => true,
      },
      voiceSessionService: {
        resolveInput: async () => session,
        recordControlEvent: async () => ({ session }),
        persistDialogueSnapshot: async () => ({}),
        resolveDialogueSnapshotOutcome: async () => ({}),
        getDialogueSnapshotRestoration: async () => ({}),
      },
    },
  );
  const { guard } = fixture();
  async function invoke(route: Route, token: string) {
    const { request, context } = requestFor(route, token);
    expect(await guard.canActivate(context)).toBe(true);
    expect(request).not.toHaveProperty("identity");
    expect(request).not.toHaveProperty("bookingActor");
    expect(request).not.toHaveProperty("voiceCapability");
    const headers = request.headers;
    const bearer = String(headers.authorization);
    const turn = {
      expectedSessionVersion: 1,
      inputEpoch: 1,
      mediaEpoch: 1,
      turnId: "turn",
    };
    switch (route.name) {
      case "resolveInput":
        return api.resolveInput(sessionId, headers, {
          ...turn,
          resolution: "relevant",
        });
      case "recordControlEvent":
        return api.recordControlEvent(sessionId, headers, {
          source: "media",
          occurredAt: new Date().toISOString(),
          sequence: 1,
          mediaEpoch: 1,
          eventType: "speech_started",
        });
      case "markConfirmationReadbackCompleted":
        return api.markConfirmationReadbackCompleted(
          sessionId,
          confirmationId,
          headers,
          { playbackSequence: 1, playbackGeneration: 1 },
        );
      case "persistDialogueSnapshot":
        return api.persistDialogueSnapshot(sessionId, headers, {
          ...turn,
          content: {},
        });
      case "resolveDialogueSnapshotOutcome":
        return api.resolveDialogueSnapshotOutcome(sessionId, headers, turn);
      case "getDialogueSnapshot":
        return api.getDialogueSnapshot(sessionId, headers);
      case "readPbxBookingReceipt":
        return api.readPbxBookingReceipt(
          sessionId,
          route.path.includes(":confirmationId") ? confirmationId : undefined,
          bearer,
        );
      case "readPbxRecordingConfirmation":
        return api.readPbxRecordingConfirmation(bearer, {
          scope: {
            brandId: "brand",
            callId: session.callId,
            recordingId: "rec",
            legId: "leg",
          },
          snapshotHash: "a".repeat(64),
          readbackPlaybackId: "playback",
          mediaEpoch: 1,
        });
      // Stop at payload validation, after the controller's real capability check.
      case "createRecordingCheckpoint":
        return api.createRecordingCheckpoint(sessionId, headers, {});
      case "executeToolCall":
        return api.executeToolCall(sessionId, headers, {});
      default:
        throw new Error("Missing verifier case for " + route.name);
    }
  }
  return { invoke, readEvidence };
}

function invalidCapabilities(route: Route) {
  const claims = capabilities.verify(capabilityToken());
  const key = new SigningKeyRing().getActiveSigningKey();
  function sign(overrides: jwt.JwtPayload) {
    return jwt.sign({ ...claims, ...overrides }, key.signKey, {
      algorithm: key.algorithm,
      keyid: key.kid,
    });
  }
  return [
    [
      jwt.sign(claims, randomUUID(), { keyid: key.kid }),
      "VOICE_CAPABILITY_REJECTED",
    ],
    [sign({ exp: 1 }), "VOICE_PROOF_EXPIRED"],
    [sign({ aud: "other-api" }), "VOICE_CAPABILITY_REJECTED"],
    [sign({ voiceSessionId: randomUUID() }), "VOICE_SESSION_NOT_OWNER"],
    [
      sign({ leaseEpoch: binding.leaseEpoch - 1 }),
      route.name === "readPbxBookingReceipt"
        ? "VOICE_SCOPE_FORBIDDEN"
        : "VOICE_SESSION_NOT_OWNER",
    ],
  ] as const;
}

describe.each(dedicated)("$method $path dedicated verifier", (route) => {
  it("accepts the bound capability before payload validation or domain work", async () => {
    const { invoke, readEvidence } = capabilityFixture();
    const result = invoke(route, capabilityToken());
    if (route.name === "createRecordingCheckpoint") {
      await expect(result).rejects.toMatchObject({
        code: "VOICE_INVALID_RECORDING_CHECKPOINT",
      });
    } else if (route.name === "executeToolCall") {
      await expect(result).rejects.toMatchObject({ name: "ZodError" });
    } else {
      await expect(result).resolves.toHaveProperty("data");
      if (route.name === "readPbxRecordingConfirmation") {
        expect(readEvidence).toHaveBeenCalledWith(sessionId);
      }
    }
  });

  it("denies forged, expired, wrong-audience, foreign-session and superseded proofs", async () => {
    const { invoke, readEvidence } = capabilityFixture();
    for (const [token, code] of invalidCapabilities(route)) {
      const result = invoke(route, token);
      if (route.name === "readPbxRecordingConfirmation") {
        await expect(result).resolves.toMatchObject({
          data: { receipt: null },
        });
        expect(readEvidence).not.toHaveBeenCalled();
      } else {
        await expect(result).rejects.toMatchObject({ code });
      }
    }
  });
});
