import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTHORIZED_DEV_GCP_PROJECT_ID,
  AUTHORIZED_ENTRY_ROLE,
  AUTHORIZED_TENANT_ACTOR_ID,
  AUTHORIZED_TEST_TENANT_ID,
  CONFLICTING_WORKFLOWS,
  EntryFreshAssertionSource,
  EntrySessionError,
  EntrySessionInputError,
  EntrySessionOverlapError,
  checkConflictingWorkflowsIdle,
  createGoogleAssertionSource,
  mintEntryTenantAdminSession,
  preflightEntrySession,
  validateEntrySessionInputs,
  validateWifServiceAccount,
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
  init: { status?: number; sha?: string } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "content-type": "application/json",
      "x-drts-candidate-sha": init.sha ?? VALID_SHA,
    },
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
    healthSha?: string;
  }) {
    let tokenCalls = 0;
    return vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return jsonRes(
          { status: "ok" },
          { sha: options.healthSha ?? VALID_SHA },
        );
      }
      if (url.endsWith("/api/auth/token")) {
        tokenCalls += 1;
        if (options.replayFirst && tokenCalls === 1) {
          return jsonRes(
            { error: { code: "WORKLOAD_ASSERTION_REPLAYED" } },
            { status: 409 },
          );
        }
        return jsonRes({
          token: fakeJwt({ sub: "entry-session" }, "session-sig"),
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return jsonRes({
          data: {
            active: true,
            identity: options.sessionMismatch
              ? { ...validIdentity(), realm: "ops" }
              : validIdentity(),
          },
        });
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
  });
});
