import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTHORIZED_DEV_GCP_PROJECT_ID,
  AUTHORIZED_ENTRY_ROLE,
  AUTHORIZED_TENANT_ACTOR_ID,
  AUTHORIZED_TEST_TENANT_ID,
  CONFLICTING_WORKFLOWS,
  EntryFreshAssertionSource,
  EntrySessionCancelledError,
  EntrySessionError,
  EntrySessionInputError,
  EntrySessionOverlapError,
  EntrySessionTimeoutError,
  checkConflictingWorkflowsIdle,
  createGoogleAssertionSource,
  mintEntryTenantAdminSession,
  preflightEntrySession,
  validateEntrySessionInputs,
  validateWifServiceAccount,
  verifyDeployedCandidateHealth,
  withEntryRoleSession,
  type EntrySessionEnv,
} from "../../../e2e/system-remediation/sr-live-entry-001/entry-session";

const VALID_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const API_ORIGIN = "https://drts-dev-api-r6ykdme3wa-uc.a.run.app";

function fakeJwt(payload: Record<string, unknown>, sig = "sig"): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${sig}`;
}

function baseEnv(overrides: Partial<EntrySessionEnv> = {}): EntrySessionEnv {
  return {
    DRTS_CANDIDATE_SHA: VALID_SHA,
    DRTS_LIVE_ENTRY_ALLOWED_TARGETS: API_ORIGIN,
    DRTS_LIVE_ENTRY_API_ORIGIN: API_ORIGIN,
    DEV_GCP_PROJECT_ID: AUTHORIZED_DEV_GCP_PROJECT_ID,
    DRTS_LIVE_ENTRY_TEST_TENANT_ID: AUTHORIZED_TEST_TENANT_ID,
    DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: AUTHORIZED_TENANT_ACTOR_ID,
    DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: AUTHORIZED_ENTRY_ROLE,
    ...overrides,
  };
}

function jsonRes(
  body: unknown,
  init: { status?: number; sha?: string | null } = {},
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (init.sha !== null) {
    headers["x-drts-candidate-sha"] = init.sha ?? VALID_SHA;
  }
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

function validIdentity() {
  return {
    realm: "tenant",
    actor_type: "tenant_admin",
    actor_id: AUTHORIZED_TENANT_ACTOR_ID,
    tenant_id: AUTHORIZED_TEST_TENANT_ID,
    roles: ["tenant_admin"],
  };
}

describe("validateEntrySessionInputs and WIF service account guard", () => {
  it("accepts the authorized pre-registered shared dev grant", () => {
    const config = validateEntrySessionInputs(baseEnv());
    expect(config).toEqual({
      apiOrigin: API_ORIGIN,
      candidateSha: VALID_SHA,
      tenantId: AUTHORIZED_TEST_TENANT_ID,
      actorId: AUTHORIZED_TENANT_ACTOR_ID,
      authorizedRole: "tenant_admin",
      gcpProjectId: AUTHORIZED_DEV_GCP_PROJECT_ID,
    });
  });

  it.each([
    ["missing SHA", { DRTS_CANDIDATE_SHA: undefined }],
    ["short SHA", { DRTS_CANDIDATE_SHA: "abc123" }],
    ["http origin", { DRTS_LIVE_ENTRY_API_ORIGIN: "http://example.com" }],
    [
      "origin outside allowlist",
      { DRTS_LIVE_ENTRY_API_ORIGIN: "https://attacker.example.com" },
    ],
    ["wrong project", { DEV_GCP_PROJECT_ID: "other-project" }],
    ["wrong tenant", { DRTS_LIVE_ENTRY_TEST_TENANT_ID: "other-tenant" }],
    ["wrong actor", { DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: "other-actor" }],
    ["non-tenant_admin role", { DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: "ops_user" }],
  ])("fails closed on %s", (_label, overrides) => {
    expect(() => validateEntrySessionInputs(baseEnv(overrides))).toThrow(
      EntrySessionInputError,
    );
  });

  it("forbids borrowing drts-dev-live-map-observer or drts-dev-live-map service accounts", () => {
    expect(() =>
      validateWifServiceAccount(
        "drts-dev-live-map-observer@drts-dev-devcc-20260825.iam.gserviceaccount.com",
      ),
    ).toThrow(/live-map observer/);
    expect(() =>
      validateWifServiceAccount(
        "drts-dev-live-map@drts-dev-devcc-20260825.iam.gserviceaccount.com",
      ),
    ).toThrow(/live-map observer/);
    expect(() =>
      validateWifServiceAccount(
        "deployer@other-project.iam.gserviceaccount.com",
      ),
    ).toThrow(/outside the authorized/);
    expect(
      validateWifServiceAccount(
        "drts-dev-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com",
      ),
    ).toBe("drts-dev-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com");
  });
});

describe("EntryFreshAssertionSource & createGoogleAssertionSource", () => {
  it("waits until Google returns a strictly increasing iat", async () => {
    const tokens = [
      fakeJwt({ iat: 1000, aud: API_ORIGIN }, "s1"),
      fakeJwt({ iat: 1000, aud: API_ORIGIN }, "s1-dup"),
      fakeJwt({ iat: 1001, aud: API_ORIGIN }, "s2"),
    ];
    let index = 0;
    const wait = vi.fn().mockResolvedValue(undefined);
    const source = new EntryFreshAssertionSource(
      async () => tokens[index++]!,
      API_ORIGIN,
      wait,
    );

    expect(await source.next()).toBe(tokens[0]);
    expect(await source.next()).toBe(tokens[2]);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("rejects wrong audience and malformed JWT without echoing raw token", async () => {
    const badAud = fakeJwt({ iat: 1000, aud: "https://wrong.example" });
    const badAudSource = new EntryFreshAssertionSource(
      async () => badAud,
      API_ORIGIN,
    );
    await expect(badAudSource.next()).rejects.toThrow(
      /Invalid assertion audience/,
    );

    const malformed = "not-a-jwt-secret-value";
    const malformedSource = new EntryFreshAssertionSource(
      async () => malformed,
      API_ORIGIN,
    );
    await expect(malformedSource.next()).rejects.toThrow(/contents withheld/);
  });

  it("mints via IAM Credentials generateIdToken and masks federated + ID tokens", async () => {
    const mask = vi.fn();
    const idToken = fakeJwt({ iat: 2000, aud: API_ORIGIN });
    const fakeFederated = "fake-federated-token-12345";
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonRes({ token: idToken }));

    const source = createGoogleAssertionSource(
      API_ORIGIN,
      "drts-dev-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com",
      fakeFederated,
      mask,
      fetchMock,
    );
    const minted = await source.next();
    expect(minted).toBe(idToken);
    expect(mask).toHaveBeenCalledWith(fakeFederated);
    expect(mask).toHaveBeenCalledWith(idToken);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain(":generateIdToken");
    expect(init?.redirect).toBe("error");
  });
});

describe("checkConflictingWorkflowsIdle (overlap guard)", () => {
  it("passes when deploy-dev, mail, invoice-mail, and document workflows are all idle", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonRes({ workflow_runs: [] }));
    const mask = vi.fn();

    await expect(
      checkConflictingWorkflowsIdle({
        repository: "ajoe734/drts-fleet-platform",
        ghToken: "fake-gh-token",
        fetchImpl: fetchMock,
        mask,
      }),
    ).resolves.toBeUndefined();

    expect(mask).toHaveBeenCalledWith("fake-gh-token");
    expect(fetchMock).toHaveBeenCalledTimes(CONFLICTING_WORKFLOWS.length * 5);
  });

  it.each([
    ["deploy-dev.yml", "in_progress"],
    ["live-mail-acceptance.yml", "queued"],
    ["live-invoice-mail-acceptance.yml", "waiting"],
    ["live-document-acceptance.yml", "pending"],
  ])(
    "refuses startup when %s has an active %s run",
    async (busyWorkflow, busyStatus) => {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (u) => {
        const url = String(u);
        if (
          url.includes(`/workflows/${busyWorkflow}/runs?status=${busyStatus}`)
        ) {
          return jsonRes({ workflow_runs: [{ id: 123 }] });
        }
        return jsonRes({ workflow_runs: [] });
      });

      await expect(
        checkConflictingWorkflowsIdle({
          repository: "ajoe734/drts-fleet-platform",
          ghToken: "fake-gh-token",
          fetchImpl: fetchMock,
        }),
      ).rejects.toThrow(EntrySessionOverlapError);
    },
  );

  it("fails closed when GitHub API returns 500 or malformed JSON", async () => {
    const errFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    await expect(
      checkConflictingWorkflowsIdle({
        repository: "ajoe734/drts-fleet-platform",
        ghToken: "fake-gh-token",
        fetchImpl: errFetch,
      }),
    ).rejects.toThrow(/HTTP 500/);

    const malformedFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonRes({ wrong: true }));
    await expect(
      checkConflictingWorkflowsIdle({
        repository: "ajoe734/drts-fleet-platform",
        ghToken: "fake-gh-token",
        fetchImpl: malformedFetch,
      }),
    ).rejects.toThrow(/Invalid workflow run listing/);
  });
});

describe("withEntryRoleSession lifecycle", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error(
        "entry-session tests must never reach globalThis.fetch directly.",
      );
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function mockLifecycleFetch(options: {
    replayFirst?: boolean;
    sessionMismatch?: boolean;
    logoutStatus?: number;
    logoutBody?: Record<string, unknown>;
    healthSha?: string | null;
    healthStatus?: number;
    tokenSha?: string | null;
    tokenStatus?: number;
    tokenErrorCode?: string;
    tokenAlwaysReplay?: boolean;
    sessionSha?: string | null;
    sessionActive?: boolean;
    sessionIdentityOverrides?: Record<string, unknown>;
    mintedToken?: string;
  }) {
    let tokenCalls = 0;
    const issuedToken =
      options.mintedToken ?? fakeJwt({ sub: "entry-session" }, "session-sig");
    return vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return jsonRes(
          { status: "ok" },
          {
            status: options.healthStatus ?? 200,
            sha:
              options.healthSha === undefined ? VALID_SHA : options.healthSha,
          },
        );
      }
      if (url.endsWith("/api/auth/token")) {
        tokenCalls += 1;
        if (
          options.tokenAlwaysReplay ||
          (options.replayFirst && tokenCalls === 1)
        ) {
          return jsonRes(
            { error: { code: "WORKLOAD_ASSERTION_REPLAYED" } },
            { status: 409 },
          );
        }
        if (options.tokenStatus !== undefined && options.tokenStatus >= 400) {
          return jsonRes(
            options.tokenErrorCode
              ? { error: { code: options.tokenErrorCode } }
              : { error: { code: "TOKEN_FAILED" } },
            { status: options.tokenStatus },
          );
        }
        return jsonRes(
          { token: issuedToken },
          {
            status: options.tokenStatus ?? 200,
            sha: options.tokenSha === undefined ? VALID_SHA : options.tokenSha,
          },
        );
      }
      if (url.endsWith("/api/auth/session")) {
        const baseIdentity = options.sessionMismatch
          ? { ...validIdentity(), realm: "ops" }
          : validIdentity();
        return jsonRes(
          {
            data: {
              active: options.sessionActive ?? true,
              identity: {
                ...baseIdentity,
                ...(options.sessionIdentityOverrides ?? {}),
              },
            },
          },
          {
            sha:
              options.sessionSha === undefined ? VALID_SHA : options.sessionSha,
          },
        );
      }
      if (url.endsWith("/api/auth/logout")) {
        return jsonRes(
          options.logoutBody ?? { data: { revoked: true, logged_out: true } },
          { status: options.logoutStatus ?? 200, sha: OTHER_SHA },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
  }

  it("mints, runs work, retries once on replay collision, and revokes on success", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({ replayFirst: true });
    const next = vi
      .fn()
      .mockResolvedValueOnce(fakeJwt({ iat: 10, aud: API_ORIGIN }, "a1"))
      .mockResolvedValueOnce(fakeJwt({ iat: 11, aud: API_ORIGIN }, "a2"));

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next }),
        checkOverlap: async () => undefined,
      },
      async (token) => `ok:${token.length > 10}`,
    );

    expect(outcome.value).toBe("ok:true");
    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.workError).toBeNull();
    expect(outcome.revocationError).toBeNull();
    expect(next).toHaveBeenCalledTimes(2);
    expect(
      fetcher.mock.calls.some(([u]) => String(u).endsWith("/api/auth/logout")),
    ).toBe(true);
  });

  it("always revokes when work throws a failure", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({});
    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async () => {
        throw new Error("simulated boundary error");
      },
    );

    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.workError).toBeInstanceOf(EntrySessionError);
  });

  it("aborts and revokes when work exceeds workTimeoutMs", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({});
    let aborted = false;

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async (_token, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        return "too-late";
      },
      { workTimeoutMs: 25 },
    );

    expect(aborted).toBe(true);
    expect(outcome.timedOut).toBe(true);
    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.value).toBeUndefined();
    expect(
      fetcher.mock.calls.some(([u]) => String(u).endsWith("/api/auth/logout")),
    ).toBe(true);
  });

  it("revokes the issued token when auth/session verification fails", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({ sessionMismatch: true });

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async () => "should-not-run",
    );

    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.value).toBeUndefined();
    expect(outcome.workError).toBeInstanceOf(EntrySessionError);
    expect(outcome.workError?.message).toContain("stage=session-validation");
  });

  it.each([
    ["HTTP 500", 500, { data: { revoked: true, logged_out: true } }],
    ["revoked=false", 200, { data: { revoked: false, logged_out: true } }],
    ["logged_out=false", 200, { data: { revoked: true, logged_out: false } }],
  ])(
    "reports revocationConfirmed=false when logout returns %s",
    async (_label, logoutStatus, logoutBody) => {
      const config = validateEntrySessionInputs(baseEnv());
      const fetcher = mockLifecycleFetch({ logoutStatus, logoutBody });

      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask: vi.fn(),
          assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
          checkOverlap: async () => undefined,
        },
        async () => "work-ok",
      );

      expect(outcome.value).toBe("work-ok");
      expect(outcome.sessionIssued).toBe(true);
      expect(outcome.revocationConfirmed).toBe(false);
      expect(outcome.revocationError).toBeInstanceOf(EntrySessionError);
    },
  );

  it("refuses before minting any assertion when overlap guard fails", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const assertions = vi.fn();
    const fetcher = mockLifecycleFetch({});

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions,
        checkOverlap: async () => {
          throw new EntrySessionOverlapError(
            'Conflicting workflow "live-mail-acceptance.yml" is active.',
          );
        },
      },
      async () => "should-not-run",
    );

    expect(outcome.sessionIssued).toBe(false);
    expect(outcome.workError).toBeInstanceOf(EntrySessionOverlapError);
    expect(assertions).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("omits fake tokens, emails, and passwords from error messages", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fakeToken = "eyFakeTokenSecretValue12345";
    const fakeEmail = ["fake", "secret"].join(".") + "@" + "example.invalid";
    const fakePassword = "SuperFakePassword!999";
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/health")) return jsonRes({ status: "ok" });
      throw new Error(
        `leak token=${fakeToken} email=${fakeEmail} password=${fakePassword}`,
      );
    });

    await expect(
      mintEntryTenantAdminSession(config, {
        fetch: fetcher,
        mask: vi.fn(),
        readGoogleIdToken: () => fakeToken,
      }),
    ).rejects.toThrow();

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeToken }),
        checkOverlap: async () => undefined,
      },
      async () => "never",
    );
    const errText = `${outcome.workError?.message ?? ""} ${outcome.revocationError?.message ?? ""}`;
    expect(errText).toContain("credential details omitted");
    expect(errText).not.toContain(fakeToken);
    expect(errText).not.toContain(fakeEmail);
    expect(errText).not.toContain(fakePassword);
  });

  it("preflightEntrySession enforces GITHUB_ACTIONS=true and verifies health SHA", async () => {
    const fetcher = mockLifecycleFetch({});
    await expect(
      preflightEntrySession(baseEnv({ GITHUB_ACTIONS: "false" }), {
        fetch: fetcher,
        checkOverlap: async () => undefined,
      }),
    ).rejects.toThrow(/stage=input-validation/);

    await expect(
      preflightEntrySession(baseEnv({ GITHUB_ACTIONS: "true" }), {
        fetch: fetcher,
        checkOverlap: async () => undefined,
      }),
    ).resolves.toBeUndefined();

    await expect(
      preflightEntrySession(baseEnv({ GITHUB_ACTIONS: "true" }), {
        fetch: mockLifecycleFetch({ healthSha: OTHER_SHA }),
        checkOverlap: async () => undefined,
      }),
    ).rejects.toThrow(/stage=candidate-preflight/);

    await expect(
      preflightEntrySession(baseEnv({ GITHUB_ACTIONS: "true" }), {
        fetch: mockLifecycleFetch({ healthSha: null }),
        checkOverlap: async () => undefined,
      }),
    ).rejects.toThrow(/stage=candidate-preflight/);
  });

  it("revokes and masks the minted token when auth/token returns 200 with mismatched or missing SHA header (F1)", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    for (const [label, tokenSha] of [
      ["mismatched SHA", OTHER_SHA],
      ["missing SHA", null],
    ] as const) {
      const mintedToken = fakeJwt(
        { sub: "f1-session" },
        `sig-${label.replace(/\s+/g, "-")}`,
      );
      const fetcher = mockLifecycleFetch({ tokenSha, mintedToken });
      const mask = vi.fn();
      const work = vi.fn(async () => "should-not-run");

      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask,
          assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
          checkOverlap: async () => undefined,
        },
        work,
      );

      expect(work, label).not.toHaveBeenCalled();
      expect(outcome.sessionIssued, label).toBe(true);
      expect(outcome.revocationConfirmed, label).toBe(true);
      expect(outcome.workError, label).toBeInstanceOf(EntrySessionError);
      expect(outcome.workError?.message, label).toContain(
        "stage=token-exchange",
      );
      expect(mask, label).toHaveBeenCalledWith(mintedToken);
      const logoutCall = fetcher.mock.calls.find(([u]) =>
        String(u).endsWith("/api/auth/logout"),
      );
      expect(logoutCall, label).toBeDefined();
      expect(
        new Headers(logoutCall?.[1]?.headers).get("authorization"),
        label,
      ).toBe(`Bearer ${mintedToken}`);
    }
  });

  it("reports revocationConfirmed=false when auth/token SHA mismatch is followed by logout failure (F1)", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({
      tokenSha: OTHER_SHA,
      logoutStatus: 500,
    });
    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async () => "should-not-run",
    );

    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(false);
    expect(outcome.workError?.message).toContain("stage=token-exchange");
    expect(outcome.revocationError).toBeInstanceOf(EntrySessionError);
  });

  it("verifyDeployedCandidateHealth and withEntryRoleSession enforce health SHA header (F3)", async () => {
    await expect(
      verifyDeployedCandidateHealth(
        API_ORIGIN,
        VALID_SHA,
        mockLifecycleFetch({}),
      ),
    ).resolves.toBeUndefined();
    await expect(
      verifyDeployedCandidateHealth(
        API_ORIGIN,
        VALID_SHA,
        mockLifecycleFetch({ healthSha: OTHER_SHA }),
      ),
    ).rejects.toThrow(/sha_match=false/);
    await expect(
      verifyDeployedCandidateHealth(
        API_ORIGIN,
        VALID_SHA,
        mockLifecycleFetch({ healthSha: null }),
      ),
    ).rejects.toThrow(/sha_match=false/);
    await expect(
      verifyDeployedCandidateHealth(
        API_ORIGIN,
        VALID_SHA,
        mockLifecycleFetch({ healthStatus: 500 }),
      ),
    ).rejects.toThrow(/status=500/);

    const config = validateEntrySessionInputs(baseEnv());
    for (const opts of [
      { healthSha: OTHER_SHA },
      { healthSha: null },
      { healthStatus: 500 },
    ]) {
      const assertions = vi.fn();
      const fetcher = mockLifecycleFetch(opts);
      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask: vi.fn(),
          assertions,
          checkOverlap: async () => undefined,
        },
        async () => "should-not-run",
      );
      expect(outcome.sessionIssued).toBe(false);
      expect(outcome.workError?.message).toContain("stage=candidate-preflight");
      expect(assertions).not.toHaveBeenCalled();
    }
  });

  it("rejects auth/session with mismatched or missing SHA header and revokes the minted session (F3)", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    for (const sessionSha of [OTHER_SHA, null]) {
      const fetcher = mockLifecycleFetch({ sessionSha });
      const work = vi.fn(async () => "should-not-run");
      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask: vi.fn(),
          assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
          checkOverlap: async () => undefined,
        },
        work,
      );
      expect(work).not.toHaveBeenCalled();
      expect(outcome.sessionIssued).toBe(true);
      expect(outcome.revocationConfirmed).toBe(true);
      expect(outcome.workError?.message).toContain("stage=session-request");
    }
  });

  it.each([
    ["active=false", { sessionActive: false }],
    ["wrong realm", { sessionIdentityOverrides: { realm: "ops" } }],
    [
      "wrong actor_type",
      { sessionIdentityOverrides: { actor_type: "ops_user" } },
    ],
    [
      "wrong actor_id",
      {
        sessionIdentityOverrides: {
          actor_id: "00000000-0000-0000-0000-000000000000",
        },
      },
    ],
    [
      "wrong tenant_id",
      {
        sessionIdentityOverrides: {
          tenant_id: "00000000-0000-0000-0000-000000000000",
        },
      },
    ],
    [
      "missing tenant_admin role",
      { sessionIdentityOverrides: { roles: ["tenant_viewer"] } },
    ],
    ["roles not array", { sessionIdentityOverrides: { roles: null } }],
  ])(
    "rejects auth/session identity violation (%s) and revokes issued token (F3)",
    async (_label, opts) => {
      const config = validateEntrySessionInputs(baseEnv());
      const fetcher = mockLifecycleFetch(opts);
      const work = vi.fn(async () => "should-not-run");

      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask: vi.fn(),
          assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
          checkOverlap: async () => undefined,
        },
        work,
      );

      expect(work).not.toHaveBeenCalled();
      expect(outcome.sessionIssued).toBe(true);
      expect(outcome.revocationConfirmed).toBe(true);
      expect(outcome.workError?.message).toContain("stage=session-validation");
      expect(
        fetcher.mock.calls.some(([u]) =>
          String(u).endsWith("/api/auth/logout"),
        ),
      ).toBe(true);
    },
  );

  it("retries only on WORKLOAD_ASSERTION_REPLAYED and stops after 3 attempts (F3)", async () => {
    const config = validateEntrySessionInputs(baseEnv());

    for (const opts of [
      { tokenStatus: 500 },
      { tokenStatus: 409, tokenErrorCode: "OTHER_CONFLICT" },
    ]) {
      const fetcher = mockLifecycleFetch(opts);
      const next = vi.fn(async () => fakeJwt({ iat: 1 }));
      const outcome = await withEntryRoleSession(
        config,
        {
          fetch: fetcher,
          mask: vi.fn(),
          assertions: () => ({ next }),
          checkOverlap: async () => undefined,
        },
        async () => "should-not-run",
      );
      expect(outcome.sessionIssued).toBe(false);
      expect(outcome.workError?.message).toContain("stage=token-exchange");
      expect(next).toHaveBeenCalledTimes(1);
      expect(
        fetcher.mock.calls.filter(([u]) =>
          String(u).endsWith("/api/auth/token"),
        ),
      ).toHaveLength(1);
    }

    const replayFetcher = mockLifecycleFetch({ tokenAlwaysReplay: true });
    const replayNext = vi.fn(async () => fakeJwt({ iat: 1 }));
    const replayOutcome = await withEntryRoleSession(
      config,
      {
        fetch: replayFetcher,
        mask: vi.fn(),
        assertions: () => ({ next: replayNext }),
        checkOverlap: async () => undefined,
      },
      async () => "should-not-run",
    );
    expect(replayOutcome.sessionIssued).toBe(false);
    expect(replayOutcome.workError).toBeInstanceOf(EntrySessionError);
    expect(replayNext).toHaveBeenCalledTimes(3);
  });

  it("cancels work and revokes session when abortSignal fires (F2)", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({});
    const controller = new AbortController();
    let aborted = false;

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async (_token, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        setTimeout(() => {
          controller.abort(new EntrySessionCancelledError("SIGTERM received"));
        }, 15);
        await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        return "too-late";
      },
      { abortSignal: controller.signal },
    );

    expect(aborted).toBe(true);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.workError).toBeInstanceOf(EntrySessionCancelledError);
    expect(
      fetcher.mock.calls.some(([u]) => String(u).endsWith("/api/auth/logout")),
    ).toBe(true);
  });

  it("classifies per-request TimeoutError during work as timedOut EntrySessionTimeoutError", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const fetcher = mockLifecycleFetch({});

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      async () => {
        throw new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
      },
    );

    expect(outcome.timedOut).toBe(true);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.workError).toBeInstanceOf(EntrySessionTimeoutError);
  });

  it("still registers and revokes the minted token when abortSignal fires during in-flight auth/token (G2)", async () => {
    const config = validateEntrySessionInputs(baseEnv());
    const controller = new AbortController();
    const mintedToken = fakeJwt({ sub: "g2-token-abort" }, "g2-sig");
    const baseFetcher = mockLifecycleFetch({ mintedToken });
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/auth/token")) {
        return new Promise<Response>((resolveResponse, rejectResponse) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            rejectResponse(signal.reason ?? new Error("aborted"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            rejectResponse(signal?.reason ?? new Error("aborted"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolveResponse(
              jsonRes({ token: mintedToken }, { status: 200, sha: VALID_SHA }),
            );
          }, 15);
          signal?.addEventListener("abort", onAbort, { once: true });
          queueMicrotask(() => {
            controller.abort(
              new EntrySessionCancelledError("SIGTERM during auth/token"),
            );
          });
        });
      }
      return baseFetcher(input, init);
    });
    const work = vi.fn(async () => "should-not-run");

    const outcome = await withEntryRoleSession(
      config,
      {
        fetch: fetcher,
        mask: vi.fn(),
        assertions: () => ({ next: async () => fakeJwt({ iat: 1 }) }),
        checkOverlap: async () => undefined,
      },
      work,
      { abortSignal: controller.signal },
    );

    expect(work).not.toHaveBeenCalled();
    expect(
      fetcher.mock.calls.some(([u]) => String(u).endsWith("/api/auth/session")),
    ).toBe(false);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.sessionIssued).toBe(true);
    expect(outcome.revocationConfirmed).toBe(true);
    expect(outcome.workError).toBeInstanceOf(EntrySessionCancelledError);
    const logoutCall = fetcher.mock.calls.find(([u]) =>
      String(u).endsWith("/api/auth/logout"),
    );
    expect(logoutCall).toBeDefined();
    expect(new Headers(logoutCall?.[1]?.headers).get("authorization")).toBe(
      `Bearer ${mintedToken}`,
    );
  });
});
