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
