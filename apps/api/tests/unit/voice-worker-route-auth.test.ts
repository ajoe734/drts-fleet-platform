import { generateKeyPairSync, randomUUID } from "node:crypto";

import { RequestMethod } from "@nestjs/common";
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from "@nestjs/common/constants";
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
import { PassengerJwtService } from "../../src/common/auth/passenger-jwt.service";
import { AuthController } from "../../src/modules/auth/auth.controller";
import { CallcenterController } from "../../src/modules/callcenter/callcenter.controller";
import { IdentityController } from "../../src/modules/identity/identity.controller";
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
const expiryRoute = "identity/privileged-role-grants/process-expiries";
const workerRoutes = ["GET callcenter/voice/*", "POST callcenter/voice/*"];
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const kid = randomUUID();
const sessionId = randomUUID();
const otherSessionId = randomUUID();
const handoffId = randomUUID();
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
        routeScopes: workerRoutes,
      },
      {
        principalId: "wrong-route@unit.invalid",
        allowedTokenAudiences: [audience],
        scopes: [issueScope],
        routeScopes: ["POST callcenter/voice/capabilities"],
      },
      {
        principalId: "no-voice-scope@unit.invalid",
        allowedTokenAudiences: [audience],
        scopes: ["callcenter:read", "callcenter:write"],
        routeScopes: workerRoutes,
      },
      {
        principalId: "expiry@unit.invalid",
        allowedTokenAudiences: [audience],
        scopes: ["identity:write"],
        routeScopes: ["POST " + expiryRoute],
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

function fixture(sessions?: JwtAuthService) {
  const repo = new IdentityRepository();
  const adapter = new GoogleWorkloadIdentityAdapter(repo);
  const guard = new BootstrapAuthGuard(
    new Reflector(),
    sessions ?? new JwtAuthService(repo),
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
          .replace(":handoffId", handoffId)
          .replace(":workId", randomUUID()),
    }));
  },
);
type Route = (typeof routes)[number];
const workloads = routes.filter(
  ({ realms }) => realms.length === 1 && realms[0] === "system",
);
const dedicated = routes.filter(({ open }) => open);
const dual = workloads.filter(({ name }) => {
  const args: Record<string, { data?: string }> = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    controller,
    name,
  );
  return Object.values(args).some(
    ({ data }) => data === "x-drts-voice-capability",
  );
});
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

  it("never carries IAM authority into the dedicated verifier, even for a real IAM bearer", async () => {
    const auth = new JwtAuthService();
    const { guard } = fixture(auth);
    const token = await userToken(auth, "ops", ["callcenter:read"]);
    expect(dedicated).toHaveLength(11);
    for (const route of dedicated) {
      const { request, context } = requestFor(route, token);
      request.identity = worker;
      expect(await guard.canActivate(context), route.path).toBe(true);
      expect(request.identity).toBeUndefined();
      expect(request.headers.authorization).toBe("Bearer " + token);
    }
  });

  it("still rejects bootstrap headers before delegating a voice bearer", () => {
    const { guard } = fixture();
    const { request, context } = requestFor(dedicated[0]!, capabilityToken());
    request.headers["x-actor-type"] = "system";
    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({ code: "AUTH_BOOTSTRAP_HEADERS_FORBIDDEN" }),
    );
  });
});

// Exercise the real handlers after Nest's global gate. Only session storage and
// work after authentication are fixtures. In particular, recording evidence
// uses the module's production access factory, which fails closed with null.
function capabilityFixture() {
  const session = { ...binding, callId: "current-call", controlOwner: "ai" };
  const readEvidence = vi.fn(async () => null);
  const repository = {
    findSessionById: async (id: string) =>
      id === sessionId
        ? session
        : id === otherSessionId
          ? { ...session, voiceSessionId: otherSessionId, callId: "other-call" }
          : null,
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
  return { api, guard, invoke, readEvidence };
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
    [sign({ voiceSessionId: otherSessionId }), "VOICE_SESSION_NOT_OWNER"],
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

it("checks a second, principal-bound capability on every dual-auth PBX handler", async () => {
  expect(dual).toHaveLength(20);
  const { api, guard } = capabilityFixture();
  const workload = googleToken();
  const otherWorker = capabilities.issue(
    { ...worker, principalId: "other-worker" },
    {
      ...binding,
      scopes: ["session_execute"],
    },
  ).token;
  const readOnly = capabilities.issue(worker, {
    ...binding,
    scopes: ["order_read_bound"],
  }).token;
  for (const route of dual) {
    const params = route.path.includes(":handoffId")
      ? [sessionId, handoffId]
      : [sessionId];
    const invoke = async (token: string) => {
      const { request, context } = requestFor(route, workload);
      request.headers["x-drts-voice-capability"] = "Bearer " + token;
      expect(await guard.canActivate(context)).toBe(true);
      expect(request.identity).toMatchObject(worker);
      return Reflect.apply(route.handler, api, [
        ...params,
        request.identity,
        request.headers["x-drts-voice-capability"],
        {},
      ]);
    };
    // Empty body: a valid pair reaches PBX input validation, with no mutations.
    await expect(invoke(capabilityToken()), route.path).rejects.toMatchObject({
      status: 400,
    });
    await expect(invoke(otherWorker), route.path).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    await expect(invoke(readOnly), route.path).rejects.toMatchObject({
      code: "VOICE_UNAUTHORIZED_SCOPE",
    });
    for (const [token, code] of invalidCapabilities(route)) {
      await expect(invoke(token), route.path).rejects.toMatchObject({ code });
    }
  }
});

const management = routes.filter(({ realms }) => realms.includes("ops"));
const admission = workloads.find(({ name }) => name === "admitPbxCall")!;

function handoffs(token: string) {
  return new ExecutionContextHost(
    [
      {
        headers: { authorization: "Bearer " + token },
        method: "GET",
        originalUrl: "/api/callcenter/handoffs",
      },
    ],
    CallcenterController,
    CallcenterController.prototype.listHandoffs,
  );
}

const userActors = {
  ops: "ops_user",
  platform: "platform_admin",
  tenant: "tenant_admin",
  partner: "partner_user",
  driver: "driver_user",
} as const;

async function userToken(
  auth: JwtAuthService,
  realm: keyof typeof userActors,
  scopes: string[],
) {
  const actorType = userActors[realm];
  const { token } = await auth.issueSessionToken({
    authMode: "jwt_bearer",
    realm,
    actorType,
    actorId: randomUUID(),
    tenantId: realm === "tenant" ? randomUUID() : null,
    roleFamilies: [realm],
    roles: [actorType],
    scopes,
  });
  expect(await auth.verifyAccessToken(token)).toMatchObject({ realm, scopes });
  return token;
}

describe("voice authorization boundaries", () => {
  it.each([
    [{ email: "unknown@unit.invalid" }, "WORKLOAD_PRINCIPAL_NOT_REGISTERED"],
    [{ aud: "wrong-audience" }, "WORKLOAD_AUDIENCE_MISMATCH"],
    [{ iss: "https://issuer.invalid" }, "WORKLOAD_ISSUER_MISMATCH"],
    [{ email_verified: false }, "WORKLOAD_ASSERTION_INVALID"],
    [{ email: "wrong-route@unit.invalid" }, "WORKLOAD_ROUTE_SCOPE_DENIED"],
  ] as const)("denies workload claims %j", async (claims, code) => {
    const { guard, adapter } = fixture();
    const token = googleToken(claims);
    const { request, context } = requestFor(admission, token);
    await expect(
      adapter.verifyServicePrincipal(
        { [GOOGLE_WORKLOAD_IDENTITY_HEADER]: token },
        { requestMethod: admission.method, requestPath: admission.originalUrl },
      ),
    ).rejects.toMatchObject({ code });
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      status: 401,
      code: "JWT_INVALID",
    });
    expect(request.identity).toBeUndefined();
  });

  it("checks the signature on every use, including retries", async () => {
    const { guard } = fixture();
    const token = googleToken();
    expect(await guard.canActivate(requestFor(admission, token).context)).toBe(
      true,
    );
    const forged = token.slice(0, -8) + "invalid0";
    await expect(
      guard.canActivate(requestFor(admission, forged).context),
    ).rejects.toMatchObject({ code: "JWT_INVALID" });
  });

  it("never substitutes callcenter scopes for voice issuance", async () => {
    const { guard } = fixture();
    const token = googleToken({ email: "no-voice-scope@unit.invalid" });
    for (const route of workloads) {
      await expect(
        guard.canActivate(requestFor(route, token).context),
        route.path,
      ).rejects.toMatchObject({ code: "AUTH_SCOPE_DENIED" });
    }
  });

  it("preserves one-time consumption on an unrelated system-only route", async () => {
    const { guard } = fixture();
    const token = googleToken({ email: "expiry@unit.invalid" });
    const activate = () =>
      guard.canActivate(
        new ExecutionContextHost(
          [
            {
              headers: { authorization: "Bearer " + token },
              method: "POST",
              originalUrl: "/api/" + expiryRoute,
            },
          ],
          IdentityController,
          IdentityController.prototype.processExpiredPrivilegedRoleGrants,
        ),
      );
    expect(await activate()).toBe(true);
    await expect(activate()).rejects.toMatchObject({ code: "JWT_INVALID" });
  });

  it.each(Object.keys(userActors) as (keyof typeof userActors)[])(
    "excludes %s even with matching scopes",
    async (realm) => {
      const auth = new JwtAuthService();
      const { guard } = fixture(auth);
      const token = await userToken(auth, realm, [
        issueScope,
        "callcenter:read",
        "callcenter:write",
      ]);
      for (const route of workloads) {
        await expect(
          guard.canActivate(requestFor(route, token).context),
          route.path,
        ).rejects.toMatchObject({ code: "AUTH_REALM_DENIED" });
      }
    },
  );

  it("excludes first-party passenger sessions and voice capabilities from worker authentication", async () => {
    const { guard } = fixture();
    const passengers = new PassengerJwtService();
    const passenger = passengers.sign(
      "drts_passenger_" + randomUUID(),
      randomUUID(),
    );
    expect(passengers.verify(passenger)?.realm).toBe("passenger");
    for (const token of [passenger, capabilityToken()]) {
      for (const route of workloads) {
        await expect(
          guard.canActivate(requestFor(route, token).context),
          route.path,
        ).rejects.toMatchObject({ code: "JWT_INVALID" });
      }
    }
  });

  it.each(["platform", "ops"] as const)(
    "keeps %s management reads and writes scoped",
    async (realm) => {
      const auth = new JwtAuthService();
      const { guard } = fixture(auth);
      const reader = await userToken(auth, realm, ["callcenter:read"]);
      const writer = await userToken(auth, realm, ["callcenter:write"]);
      expect(await guard.canActivate(handoffs(reader))).toBe(true);
      await expect(guard.canActivate(handoffs(writer))).rejects.toMatchObject({
        code: "AUTH_SCOPE_DENIED",
      });
      expect(management).toHaveLength(8);
      expect(management).toContainEqual(
        expect.objectContaining({
          name: "returnHandoffToAi",
          method: "POST",
          path: "sessions/:sessionId/handoffs/:handoffId/return-to-ai",
        }),
      );
      for (const route of management) {
        const [allowed, denied] =
          route.method === "GET" ? [reader, writer] : [writer, reader];
        expect(
          await guard.canActivate(requestFor(route, allowed).context),
          route.path,
        ).toBe(true);
        await expect(
          guard.canActivate(requestFor(route, denied).context),
          route.path,
        ).rejects.toMatchObject({ code: "AUTH_SCOPE_DENIED" });
      }
    },
  );

  it("never promotes a capability or Google assertion on ordinary callcenter or voice management routes", async () => {
    const { guard } = fixture();
    for (const token of [capabilityToken(), googleToken()]) {
      await expect(guard.canActivate(handoffs(token))).rejects.toMatchObject({
        code: "JWT_INVALID",
      });
      for (const route of management) {
        await expect(
          guard.canActivate(requestFor(route, token).context),
          route.path,
        ).rejects.toMatchObject({ code: "JWT_INVALID" });
      }
    }
  });

  it("still checks bearers on unmarked OpenRoutes, even at the same URL", async () => {
    const { guard } = fixture();
    for (const originalUrl of [
      "/api/auth/ops/login",
      dedicated[0]!.originalUrl,
    ]) {
      for (const token of ["invalid", capabilityToken()]) {
        const context = new ExecutionContextHost(
          [
            {
              headers: { authorization: "Bearer " + token },
              method: "GET",
              originalUrl,
            },
          ],
          AuthController,
          AuthController.prototype.getOidcLoginUrl,
        );
        await expect(guard.canActivate(context)).rejects.toMatchObject({
          status: 401,
          code: "JWT_INVALID",
        });
      }
    }
  });
});
