// Standalone offline readiness probe. No listeners, controller invocation,
// metadata service or database. The only remote verifier input is test JWKS.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import controller from "../../../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts";
import auth from "../../../../../apps/api/src/common/auth/index.ts";
import google from "../../../../../apps/api/src/modules/auth/google-workload-identity.adapter.ts";
import recording from "../../../../../apps/api/src/modules/voice-booking/voice-media-recording.adapter.ts";
import identity from "../../../../../apps/api/src/modules/identity/identity.repository.ts";
import worker from "../../../../../apps/voice-media-worker/src/server/voice-api-client.ts";
import { apiEnvironment, checkApiAuth, workloadAudience } from "./runtime.mjs";

const apiRequire = createRequire(
  new URL("../../../../../apps/api/package.json", import.meta.url),
);
const { RequestMethod, Logger } = apiRequire("@nestjs/common");
const { Reflector } = apiRequire("@nestjs/core");
const { ExecutionContextHost } = apiRequire(
  "@nestjs/core/helpers/execution-context-host",
);
const jwt = apiRequire("jsonwebtoken");
const { VoiceBookingController } = controller;
const { GoogleWorkloadIdentityAdapter, GOOGLE_WORKLOAD_IDENTITY_HEADER } =
  google;
const run = { runId: randomUUID(), connectionString: "isolated" };
const principal = "worker@unit.invalid";
const audience = workloadAudience(run);
const session = randomUUID();
const confirmation = randomUUID();
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const kid = "offline";

function sign(overrides = {}) {
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      sub: "unit",
      email: principal,
      email_verified: true,
      aud: audience,
      ...overrides,
    },
    privateKey,
    { keyid: kid, algorithm: "RS256", expiresIn: 300 },
  );
}

// Stop at the worker's HTTP boundary. Use its actual method, headers and
// path, and check them against Nest metadata before exercising the guard.
async function requestFor(handlerName, token, send) {
  let request;
  const client = new worker.VoiceApiClient(
    {
      baseUrl: "https://unit.invalid",
      async fetchImpl(url, { method, headers }) {
        request = { method, headers, originalUrl: "/api" + url.pathname };
        throw Error("request_captured");
      },
    },
    { getToken: async () => token },
  );
  await assert.rejects(send(client), { code: "VOICE_API_UNREACHABLE" });
  assert.ok(request);
  const handler = VoiceBookingController.prototype[handlerName];
  const path = Reflect.getMetadata("path", handler)
    .replace(":sessionId", session)
    .replace(":confirmationId", confirmation);
  assert.ok(
    request.originalUrl ===
      "/api/" +
        Reflect.getMetadata("path", VoiceBookingController) +
        "/" +
        path,
    "worker and controller route must match",
  );
  assert.equal(
    request.method,
    RequestMethod[Reflect.getMetadata("method", handler)],
  );
  const context = new ExecutionContextHost(
    [request],
    VoiceBookingController,
    handler,
  );
  return { request, context };
}

test("full booking authorization through the production Nest guard", async (t) => {
  const env = apiEnvironment({
    run,
    principal,
    audience,
    fixture: { routeProfileVersion: 1 },
    report: { candidate_sha: "a".repeat(40) },
  });
  checkApiAuth(env, { codes: [] });
  const originalEnv = process.env;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });
  process.env = env;
  // Nest's own logs include the test address and paths. Never emit them.
  Logger.overrideLogger(false);
  let reads = 0;
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
    reads++;
    return Response.json({
      keys: [{ kid, ...publicKey.export({ format: "jwk" }) }],
    });
  };
  await import("./api-boundary.mjs");

  const repo = new identity.IdentityRepository();
  const adapter = new GoogleWorkloadIdentityAdapter(repo);
  const middleware = new auth.InternalKeyMiddleware(undefined, adapter);
  const guard = new auth.BootstrapAuthGuard(
    new Reflector(),
    new auth.JwtAuthService(repo),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    adapter,
  );
  const token = sign();
  const routes = [
    [
      "admitPbxCall",
      (c) =>
        c.admitPbxCall({ providerAccountId: "unit", providerCallId: "unit" }),
    ],
    ["queryPbxCarrierRecovery", (c) => c.listPbxCarrierRecovery({}, null)],
    [
      "verifyPbxCallAuthority",
      (c) => c.verifyPbxCallAuthority("unit", "admit"),
    ],
    ["issueCapability", (c) => c.issueCapability({})],
    ["getSession", (c) => c.getSession(session)],
    [
      "bindPbxCarrierRecovery",
      (c) => c.bindPbxCarrierRecovery(session, "unit", {}),
    ],
  ];
  const requests = [];
  async function activate({ request, context }) {
    let forwarded = false;
    await middleware.use(request, {}, () => {
      forwarded = true;
    });
    assert.ok(forwarded);
    return guard.canActivate(context);
  }

  async function checkGuard(entry) {
    try {
      assert.equal(await activate(entry), true);
    } catch (error) {
      if (!(error instanceof Error) || !error.getStatus) throw error;
      assert.fail("BootstrapAuthGuard " + error.getStatus() + " " + error.code);
    }
  }

  // Reuse one assertion, as the worker's metadata source does. Run before
  // direct controls so the adapter's JWKS cache starts empty.
  for (const [name, send] of routes) {
    const entry = await requestFor(name, token, send);
    requests.push(entry.request);
    await t.test(name, async (step) => {
      const { method, originalUrl } = entry.request;
      const policy = auth.resolveRouteAuthPolicy(method, originalUrl);
      const handler = entry.context.getHandler();
      step.diagnostic(
        JSON.stringify({
          realms: policy?.allowedRealms,
          scopes: policy?.requiredScopes,
          decorator: Reflect.getMetadata(auth.AUTH_ALLOWED_REALMS_KEY, handler),
          required: Reflect.getMetadata(auth.AUTH_REQUIRED_SCOPES_KEY, handler),
        }),
      );
      await checkGuard(entry);
      assert.ok(reads > 0, "the workload guard must verify the signing key");
      assert.equal(entry.request.identity.actorType, "system");
      assert.equal(entry.request.identity.principalId, "voice-media-worker");
      assert.deepEqual(entry.request.identity.scopes, [
        "voice:capability:issue",
      ]);
    });
  }
  t.diagnostic("Workload guard JWKS requests = " + reads);
  await t.test("admission denies a foreign workload audience", async () => {
    const [name, send] = routes[0];
    const entry = await requestFor(name, sign({ aud: "other" }), send);
    await assert.rejects(activate(entry), { code: "JWT_INVALID" });
    assert.ok(!entry.request.identity);
  });

  // Separate real in-memory ledgers isolate route admission from assertion
  // reuse. No replay setting is overridden on either path.
  const verify = (target, request, assertion) =>
    target.verifyServicePrincipal(
      { [GOOGLE_WORKLOAD_IDENTITY_HEADER]: assertion },
      { requestMethod: request.method, requestPath: request.originalUrl },
    );
  let verified;
  await t.test(
    "adapter accepts the worker principal, audience and each /api route independently",
    async () => {
      for (const request of requests) {
        assert.ok(request.headers.authorization === "Bearer " + token);
        verified = await verify(
          new GoogleWorkloadIdentityAdapter(new identity.IdentityRepository()),
          request,
          token,
        );
        assert.equal(verified.principalId, "voice-media-worker");
        assert.equal(verified.audience, audience);
        assert.deepEqual(verified.scopes, ["voice:capability:issue"]);
      }
      assert.ok(reads > 0);
    },
  );
  await t.test(
    "adapter rejects wrong principal, audience, verb, path and reuse",
    async () => {
      const control = new GoogleWorkloadIdentityAdapter(
        new identity.IdentityRepository(),
      );
      const admission = requests[0];
      for (const [request, assertion, code] of [
        [
          admission,
          sign({ email: "other@unit.invalid" }),
          "WORKLOAD_PRINCIPAL_NOT_REGISTERED",
        ],
        [admission, sign({ aud: "other" }), "WORKLOAD_AUDIENCE_MISMATCH"],
        [
          { ...admission, method: "DELETE" },
          token,
          "WORKLOAD_ROUTE_SCOPE_DENIED",
        ],
        [
          { ...admission, originalUrl: "/api/callcenter/other" },
          token,
          "WORKLOAD_ROUTE_SCOPE_DENIED",
        ],
      ])
        await assert.rejects(verify(control, request, assertion), { code });
      await verify(control, admission, token);
      await assert.rejects(verify(control, requests[1], token), {
        code: "WORKLOAD_ASSERTION_REPLAYED",
      });
    },
  );
  const capabilities = new auth.VoiceCapabilityService();
  const { token: capability } = capabilities.issue(
    { ...verified, actorType: "system" },
    {
      voiceSessionId: session,
      resourceScopeId: randomUUID(),
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute"],
    },
  );
  await t.test(
    "the dedicated verifier accepts the signed session capability",
    () => {
      assert.equal(capabilities.verify(capability).voiceSessionId, session);
      assert.throws(() => capabilities.verify(token), {
        code: "VOICE_CAPABILITY_REJECTED",
      });
    },
  );
  for (const [name, send] of [
    ["executeToolCall", (c) => c.executeToolCall(session, capability)],
    [
      "markConfirmationReadbackCompleted",
      (c) =>
        c.markConfirmationReadbackCompleted(session, capability, confirmation, {
          playbackSequence: 1,
          playbackGeneration: 1,
        }),
    ],
  ]) {
    await t.test(name, async () => {
      const entry = await requestFor(name, token, send);
      assert.ok(entry.request.headers.authorization === "Bearer " + capability);
      assert.equal(
        Reflect.getMetadata(
          auth.AUTH_OPEN_ROUTE_KEY,
          entry.context.getHandler(),
        ),
        true,
      );
      await checkGuard(entry);
      assert.equal(entry.request.identity, undefined);
      assert.ok(entry.request.headers.authorization === "Bearer " + capability);
    });
  }
});

test("the API reaches its own worker for a recording, and nothing else there", async (t) => {
  const originalEnv = process.env;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });
  const base = apiEnvironment({
    run,
    principal,
    audience,
    fixture: { routeProfileVersion: 1 },
    report: { candidate_sha: "a".repeat(40) },
    mediaKey: "unit",
  });
  process.env = base;
  const passed = [];
  globalThis.fetch = async (url, { method, redirect }) => {
    passed.push([String(url), method, redirect]);
    return new Response(null, { status: 503 });
  };
  await import("./api-boundary.mjs?recording");
  // The production adapters choose the address, the path and the method.
  const scope = {
    brandId: "unit",
    callId: "unit",
    recordingId: "unit",
    legId: "unit",
  };
  const adapter = recording.createVoiceMediaRecordingAdapter(
    {
      resolveRecordingContinuationScope: async () => scope,
      readRecordingContinuation: async () => [
        { kind: "closure", eventKey: "closure", scope },
      ],
    },
    {
      resolve: async () => ({ sessionId: session, callAuthorityToken: "unit" }),
    },
  );
  await assert.rejects(
    adapter.finalizeRecording({ voiceSessionId: session, scope }),
    { message: "voice_recording_worker_unavailable:503" },
  );
  await assert.rejects(
    recording.createVoiceMediaEvidenceReader().readTrusted(
      "unit",
      {},
      {
        objectKey: "unit",
        objectVersion: "unit",
        checksum: "0".repeat(64),
        byteLength: 1,
        durableAt: new Date().toISOString(),
      },
    ),
    { message: "voice_recording_checkpoint_unreadable" },
  );
  const worker = base.VOICE_MEDIA_WORKER_BASE_URL;
  assert.deepEqual(passed.splice(0), [
    [worker + "/recording/finalize", "POST", "error"],
    [worker + "/recording/checkpoints/read", "POST", "error"],
  ]);
  for (const url of [
    worker + "/drain",
    worker + "/sessions",
    worker + "/recording/finalize/other",
    "http://127.0.0.1:1/recording/finalize",
    "https://unit.invalid/recording/finalize",
  ])
    await assert.rejects(fetch(url, {}), { message: "unexpected_api_egress" });
  assert.deepEqual(passed, []);
});
