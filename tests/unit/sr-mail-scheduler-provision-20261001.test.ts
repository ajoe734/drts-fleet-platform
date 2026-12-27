import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BootstrapAuthGuard,
  JwtAuthService,
  type AuthenticatedRequestLike,
} from "../../apps/api/src/common/auth";
import { matchesScope } from "../../apps/api/src/common/auth/internal-key-exception-registry";
import { GoogleWorkloadIdentityAdapter } from "../../apps/api/src/modules/auth/google-workload-identity.adapter";
import { IdentityRepository } from "../../apps/api/src/modules/identity/identity.repository";

const repoRoot = path.resolve(__dirname, "../..");
const registryDocPath = path.join(
  repoRoot,
  "docs/02-architecture/internal-key-exceptions.md",
);
const runbookPath = path.join(
  repoRoot,
  "docs/03-runbooks/dev-scheduled-tasks-20261001.md",
);
const scriptPath = path.join(
  repoRoot,
  "infra/gcp/dev/scheduler/provision-dev-scheduler.sh",
);
const confirmJobAttemptScriptPath = path.join(
  repoRoot,
  "infra/gcp/dev/scheduler/confirm-job-attempt.sh",
);
const fakeGcloudModulePath = path.join(
  repoRoot,
  "tests/unit/fixtures/sr-mail-scheduler-provision-20261001/fake-gcloud.mjs",
);

const API_ORIGIN = "https://drts-dev-api-r6ykdme3wa-uc.a.run.app";
const SCHEDULER_SA_EMAIL =
  "drts-dev-scheduler@drts-dev-devcc-20260825.iam.gserviceaccount.com";

const MAIL_OUTBOX_ROUTE_SCOPE =
  "POST internal/scheduled-tasks/mail-outbox/drain";
const APPROVAL_REMINDER_ROUTE_SCOPE =
  "POST internal/scheduled-tasks/approval-timeout-reminders/run";
const REGULATORY_EXPIRY_ROUTE_SCOPE =
  "POST internal/scheduled-tasks/regulatory-expiry/run";

/** The exact routeScopes/scopes entry C must declare -- asserted against the
 * delivered JSON below, not fed to the adapter directly. */
const ENTRY_C_ROUTE_SCOPES = [
  MAIL_OUTBOX_ROUTE_SCOPE,
  APPROVAL_REMINDER_ROUTE_SCOPE,
  REGULATORY_EXPIRY_ROUTE_SCOPE,
];
const ENTRY_C_SCOPES = [
  "notification-delivery:drain",
  "tenant-partner:approval-timeout-reminders:run",
  "regulatory:write",
];

type RegistryEntry = {
  serviceAccountEmail: string;
  principalId: string;
  allowedTokenAudiences: string[];
  routeScopes: string[];
  scopes?: string[];
  ciTenantActorGrants?: unknown[];
};

function isEntryC(entry: unknown): entry is RegistryEntry {
  return (
    !!entry &&
    typeof entry === "object" &&
    (entry as RegistryEntry).serviceAccountEmail === SCHEDULER_SA_EMAIL
  );
}

/** Parses every ```json fenced block in the doc, skipping blocks that don't
 * parse. Scoping to fenced code blocks (rather than scanning raw doc text)
 * is what lets this distinguish the real delivered JSON from prose that
 * merely mentions the same strings (e.g. the narrative paragraph above
 * §8.1). */
function parseJsonFences(doc: string): unknown[] {
  const fenceRe = /```json\n([\s\S]*?)```/g;
  const parsed: unknown[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(doc)) !== null) {
    const body = match[1];
    if (body === undefined) continue;
    try {
      parsed.push(JSON.parse(body));
    } catch {
      // Malformed JSON in a fence is a real authoring defect; the lookups
      // below will report it as "entry C not found" rather than silently
      // skipping a broken block.
    }
  }
  return parsed;
}

const registryDocText = readFileSync(registryDocPath, "utf8");
const jsonFences = parseJsonFences(registryDocText);

/** §8.1's standalone single-object entry C. */
const standaloneEntryC = jsonFences.find(
  (parsed): parsed is RegistryEntry =>
    !Array.isArray(parsed) && isEntryC(parsed),
);

/** §8.2's full three-entry array, and entry C as it appears inside it. */
const threeEntryArray = jsonFences.find(
  (parsed): parsed is RegistryEntry[] =>
    Array.isArray(parsed) && parsed.some(isEntryC),
);
const entryCFromArray = threeEntryArray?.find(isEntryC);

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: entry C routeScopes format (matchesScope)", () => {
  it("matches all three scheduled-task routes as the guard would present them (leading /api, leading slash)", () => {
    expect(
      matchesScope(
        MAIL_OUTBOX_ROUTE_SCOPE,
        "POST",
        "/api/internal/scheduled-tasks/mail-outbox/drain",
      ),
    ).toBe(true);
    expect(
      matchesScope(
        APPROVAL_REMINDER_ROUTE_SCOPE,
        "POST",
        "/api/internal/scheduled-tasks/approval-timeout-reminders/run",
      ),
    ).toBe(true);
    expect(
      matchesScope(
        REGULATORY_EXPIRY_ROUTE_SCOPE,
        "POST",
        "/api/internal/scheduled-tasks/regulatory-expiry/run",
      ),
    ).toBe(true);
  });

  it("denies every other route, method mismatch, and prefix/suffix variant against either pattern", () => {
    const denied: Array<[string, string]> = [
      ["GET", "/api/internal/scheduled-tasks/mail-outbox/drain"],
      ["POST", "/api/auth/token"],
      ["GET", "/api/health"],
      ["POST", "/api/tenant/passengers"],
      ["POST", "/api/internal/scheduled-tasks/mail-outbox/drain/extra"],
      ["POST", "/api/internal/scheduled-tasks"],
      ["GET", "/api/internal/scheduled-tasks/approval-timeout-reminders/run"],
      ["GET", "/api/internal/scheduled-tasks/regulatory-expiry/run"],
    ];
    for (const [method, requestPath] of denied) {
      const anyMatch = ENTRY_C_ROUTE_SCOPES.some((pattern) =>
        matchesScope(pattern, method, requestPath),
      );
      expect(anyMatch, `expected ${method} ${requestPath} to be denied`).toBe(
        false,
      );
    }
  });
});

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: entry C enforced end to end through the real adapter", () => {
  let keyCounter = 0;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Registry fed to the adapter is the *delivered* §8.2 entry C, parsed from
  // the doc above -- not a hand-built literal. A wildcard, extra-route, or
  // malformed mutation of the delivered JSON therefore changes what these
  // tests actually exercise, so the denial tests below fail if it regresses.
  if (!entryCFromArray) {
    throw new Error(
      "§8.2 entry C not found/parsable in docs/02-architecture/internal-key-exceptions.md -- cannot drive adapter tests from delivered content",
    );
  }
  const deliveredEntryC = entryCFromArray;

  function setUp(entry: RegistryEntry = deliveredEntryC) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      kty: string;
      n: string;
      e: string;
    };
    const kid = `sr-mail-scheduler-test-key-${++keyCounter}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              keys: [{ kty: jwk.kty, kid, n: jwk.n, e: jwk.e }],
            }),
            { status: 200 },
          ),
      ),
    );
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.sign(
      {
        iss: "https://accounts.google.com",
        sub: "sr-mail-scheduler-subject",
        email: deliveredEntryC.serviceAccountEmail,
        email_verified: true,
        aud: deliveredEntryC.allowedTokenAudiences[0],
        iat: now,
        exp: now + 300,
      },
      privateKey,
      { algorithm: "RS256", keyid: kid },
    );
    process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
      entry,
    ]);
    const adapter = new GoogleWorkloadIdentityAdapter(new IdentityRepository());
    return { adapter, token };
  }

  it("resolves the mail-outbox drain route and grants exactly notification-delivery:drain", async () => {
    const { adapter, token } = setUp();
    const resolved = await adapter.verifyServicePrincipal(
      { "x-drts-google-id-token": token },
      {
        requestPath: "/api/internal/scheduled-tasks/mail-outbox/drain",
        requestMethod: "POST",
      },
    );
    expect(resolved.principalId).toBe("dev-scheduler");
    expect(resolved.scopes.sort()).toEqual([...ENTRY_C_SCOPES].sort());
  });

  it("resolves the approval-timeout reminder route with a fresh token (distinct from the drain call above)", async () => {
    const { adapter, token } = setUp();
    const resolved = await adapter.verifyServicePrincipal(
      { "x-drts-google-id-token": token },
      {
        requestPath:
          "/api/internal/scheduled-tasks/approval-timeout-reminders/run",
        requestMethod: "POST",
      },
    );
    expect(resolved.principalId).toBe("dev-scheduler");
  });

  it("resolves the regulatory-expiry reconciliation route and tolerates reused Cloud Scheduler OIDC tokens across multiple firings through BootstrapAuthGuard", async () => {
    const { adapter, token } = setUp();
    const resolved = await adapter.verifyServicePrincipal(
      { "x-drts-google-id-token": token },
      {
        requestPath: "/api/internal/scheduled-tasks/regulatory-expiry/run",
        requestMethod: "POST",
        enforceReplayProtection: false,
      },
    );
    expect(resolved.principalId).toBe("dev-scheduler");
    expect(resolved.scopes).toContain("regulatory:write");

    const guard = new BootstrapAuthGuard(
      { getAllAndOverride: () => undefined } as never,
      new JwtAuthService(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      adapter,
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const request: AuthenticatedRequestLike = {
        headers: { authorization: `Bearer ${token}` },
        method: "POST",
        originalUrl: "/api/internal/scheduled-tasks/regulatory-expiry/run",
      };
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => function handler() {},
        getClass: () => class GuardTarget {},
      } as unknown as Parameters<BootstrapAuthGuard["canActivate"]>[0];
      expect(await guard.canActivate(context)).toBe(true);
      expect(request.identity).toMatchObject({
        authMode: "jwt_bearer",
        actorType: "system",
        realm: "system",
        principalId: "dev-scheduler",
      });
      expect(request.identity?.scopes).toContain("regulatory:write");
    }
  });

  // DEV-FIX-B65A58A40C8EB615: the live registry predates the regulatory-expiry
  // route. The two halves of that entry (route, then scope) fail differently,
  // and only the first one writes a rejection code to the API log.
  it.each([
    {
      gap: "the route and its scope",
      routeScopes: [MAIL_OUTBOX_ROUTE_SCOPE, APPROVAL_REMINDER_ROUTE_SCOPE],
      scopes: ENTRY_C_SCOPES.filter((scope) => scope !== "regulatory:write"),
      rejection: { code: "JWT_INVALID", status: 401 },
      logged: "reason=WORKLOAD_ROUTE_SCOPE_DENIED",
    },
    {
      gap: "only the route",
      routeScopes: [MAIL_OUTBOX_ROUTE_SCOPE, APPROVAL_REMINDER_ROUTE_SCOPE],
      scopes: ENTRY_C_SCOPES,
      rejection: { code: "JWT_INVALID", status: 401 },
      logged: "reason=WORKLOAD_ROUTE_SCOPE_DENIED",
    },
    {
      gap: "only the scope",
      routeScopes: ENTRY_C_ROUTE_SCOPES,
      scopes: ENTRY_C_SCOPES.filter((scope) => scope !== "regulatory:write"),
      rejection: { code: "AUTH_SCOPE_DENIED", status: 403 },
      logged: null,
    },
  ])(
    "refuses the regulatory-expiry job when the registry entry lacks $gap",
    async ({ routeScopes, scopes, rejection, logged }) => {
      const { adapter, token } = setUp({
        ...deliveredEntryC,
        routeScopes,
        scopes,
      });
      const guard = new BootstrapAuthGuard(
        { getAllAndOverride: () => undefined } as never,
        new JwtAuthService(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        adapter,
      );
      const warn = vi.spyOn(
        (guard as unknown as { logger: { warn(message: string): void } })
          .logger,
        "warn",
      );
      const request: AuthenticatedRequestLike = {
        headers: { authorization: `Bearer ${token}` },
        method: "POST",
        originalUrl: "/api/internal/scheduled-tasks/regulatory-expiry/run",
      };
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => function handler() {},
        getClass: () => class GuardTarget {},
      } as unknown as Parameters<BootstrapAuthGuard["canActivate"]>[0];
      const error = await Promise.resolve(guard.canActivate(context)).then(
        () => null,
        (reason: { code: string; getStatus(): number }) => reason,
      );
      expect(error?.code).toBe(rejection.code);
      expect(error?.getStatus()).toBe(rejection.status);
      expect(warn.mock.calls.map(([message]) => message)).toEqual(
        logged ? [expect.stringContaining(logged)] : [],
      );
    },
  );

  it("rejects a request to any other route with WORKLOAD_ROUTE_SCOPE_DENIED", async () => {
    const { adapter, token } = setUp();
    await expect(
      adapter.verifyServicePrincipal(
        { "x-drts-google-id-token": token },
        { requestPath: "/api/auth/token", requestMethod: "POST" },
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_ROUTE_SCOPE_DENIED" });
  });

  it("rejects the in-scope path with the wrong HTTP method", async () => {
    const { adapter, token } = setUp();
    await expect(
      adapter.verifyServicePrincipal(
        { "x-drts-google-id-token": token },
        {
          requestPath: "/api/internal/scheduled-tasks/mail-outbox/drain",
          requestMethod: "GET",
        },
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_ROUTE_SCOPE_DENIED" });
  });

  it("rejects a generic tenant-facing route even though the token itself verifies cleanly", async () => {
    const { adapter, token } = setUp();
    await expect(
      adapter.verifyServicePrincipal(
        { "x-drts-google-id-token": token },
        { requestPath: "/api/tenant/passengers", requestMethod: "GET" },
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_ROUTE_SCOPE_DENIED" });
  });
});

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: registry doc's delivered JSON is parsed and locked by tests, not prose-matched", () => {
  it("both the §8.1 standalone entry and the §8.2 array copy of entry C are present, valid JSON, and agree exactly", () => {
    expect(
      standaloneEntryC,
      "§8.1 standalone entry C JSON block not found/parsable",
    ).toBeDefined();
    expect(
      entryCFromArray,
      "§8.2 three-entry JSON array (or entry C within it) not found/parsable",
    ).toBeDefined();
    expect(standaloneEntryC).toEqual(entryCFromArray);
  });

  it("entry C declares exactly the two documented routes and scopes, the verified audience, and nothing else -- no wildcard, no extra route, no ciTenantActorGrants", () => {
    const entry = standaloneEntryC as RegistryEntry;
    expect(entry.principalId).toBe("dev-scheduler");
    expect(entry.allowedTokenAudiences).toEqual([API_ORIGIN]);
    expect([...entry.routeScopes].sort()).toEqual(
      [...ENTRY_C_ROUTE_SCOPES].sort(),
    );
    expect(entry.routeScopes).toHaveLength(ENTRY_C_ROUTE_SCOPES.length);
    expect([...(entry.scopes ?? [])].sort()).toEqual(
      [...ENTRY_C_SCOPES].sort(),
    );
    // ciTenantActorGrants only gates the POST auth/token CI-impersonation
    // branch, which entry C's routeScopes never grants access to.
    expect(Object.keys(entry).sort()).toEqual(
      [
        "allowedTokenAudiences",
        "principalId",
        "routeScopes",
        "scopes",
        "serviceAccountEmail",
      ].sort(),
    );
  });

  it("the §8.2 array has exactly three entries: A, B, and C, each a distinct service account", () => {
    expect(threeEntryArray).toHaveLength(3);
    const emails = (threeEntryArray as RegistryEntry[])
      .map((entry) => entry.serviceAccountEmail)
      .sort();
    expect(emails).toEqual(
      [
        "drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com",
        "github-actions-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com",
        SCHEDULER_SA_EMAIL,
      ].sort(),
    );
  });
});

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: provisioning script is minimal-privilege and idempotent", () => {
  it("enables the Cloud Scheduler API, creates the scheduler service account, and wires OIDC token minting", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("cloudscheduler.googleapis.com");
    expect(script).toContain("iam service-accounts create");
    expect(script).toContain("--oidc-service-account-email");
    expect(script).toContain("--oidc-token-audience");
  });

  it("grants only the OIDC-token-minting role, not the broader token-creator role", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("roles/iam.serviceAccountOpenIdTokenCreator");
    expect(script).not.toContain("roles/iam.serviceAccountTokenCreator");
  });

  it("points operators at the bounded completion check, not just job-describe's top-level fields", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("confirm-job-attempt.sh");
    expect(script).not.toMatch(/status\.lastAttemptTime/);
    expect(script).not.toMatch(/status\.state/);
  });

  it("creates or updates exactly the two documented HTTP jobs", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("mail-outbox-drain");
    expect(script).toContain("approval-timeout-reminders-run");
    expect(script).toContain("internal/scheduled-tasks/mail-outbox/drain");
    expect(script).toContain(
      "internal/scheduled-tasks/approval-timeout-reminders/run",
    );
    expect(script).toContain("scheduler jobs create http");
    expect(script).toContain("scheduler jobs update http");
  });

  it("never grants a project-level IAM role", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).not.toContain("projects add-iam-policy-binding");
  });

  it("never reads or writes the WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS registry secret", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).not.toMatch(/secrets (create|versions)/);
  });

  it("checks for existing resources before creating them (idempotent)", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("iam service-accounts describe");
    expect(script).toContain("scheduler jobs describe");
  });
});

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: runbook sequences deploy, registry, then script", () => {
  it("orders the two prerequisite deploys before the registry update and the provisioning script", () => {
    const runbook = readFileSync(runbookPath, "utf8");
    const deployStep = runbook.indexOf("SR-MAIL-RETRY-SCHEDULE-20261001");
    const registryStep = runbook.indexOf(
      "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS` registry secret",
    );
    const scriptStep = runbook.indexOf("provision-dev-scheduler.sh");
    expect(deployStep).toBeGreaterThan(-1);
    expect(registryStep).toBeGreaterThan(-1);
    expect(scriptStep).toBeGreaterThan(-1);
    expect(deployStep).toBeLessThan(registryStep);
    expect(registryStep).toBeLessThan(scriptStep);
  });

  it("documents how to confirm a scheduled trigger actually fires, not just that the job exists", () => {
    const runbook = readFileSync(runbookPath, "utf8");
    expect(runbook).toContain("scheduler jobs run");
    expect(runbook).toContain("AUTH_GOOGLE_WORKLOAD_IDENTITY_USED");
    expect(runbook).toContain("principalId=dev-scheduler");
  });

  it("uses the real top-level Job fields and textPayload, not status.* or jsonPayload", () => {
    const runbook = readFileSync(runbookPath, "utf8");
    expect(runbook).toContain("lastAttemptTime,state,status.code");
    expect(runbook).not.toMatch(/status\.lastAttemptTime/);
    expect(runbook).toContain("textPayload");
    expect(runbook).not.toMatch(/jsonPayload\.message/);
  });

  it("documents that BootstrapAuthGuard falls through to JWT_INVALID but logs the adapter's rejection reason code first", () => {
    const runbook = readFileSync(runbookPath, "utf8");
    expect(runbook).toContain("JWT_INVALID");
    expect(runbook).toContain(
      "AUTH_GOOGLE_WORKLOAD_IDENTITY_ROUTE_SCOPE_DENIED",
    );
    expect(runbook).toContain("AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED");
    expect(runbook).toContain("WORKLOAD_ASSERTION_REPLAYED");
  });

  it("points at the bounded completion check for actual job-run confirmation", () => {
    const runbook = readFileSync(runbookPath, "utf8");
    expect(runbook).toContain("confirm-job-attempt.sh");
    expect(runbook).toContain("AttemptFinished");
  });
});

/** Synthetic log record consumed by the offline `gcloud` stand-in at
 * tests/unit/fixtures/sr-mail-scheduler-provision-20261001/fake-gcloud.mjs.
 * Mirrors just the fields confirm-job-attempt.sh's `gcloud logging read`
 * filters key off (job_id/location/timestamp for the Scheduler query,
 * requestMethod/requestUrl/timestamp for the Cloud Run query). `status` is a
 * scalar `google.rpc.Code` name string (e.g. "OK"/"NOT_FOUND"), matching the
 * real AttemptFinished log's `jsonPayload.status` field -- not the nested
 * `status.code` object that belongs to the unrelated `Job` REST resource. */
type FakeGcloudRecord =
  | {
      type: "scheduler";
      jobId: string;
      location?: string;
      timestamp: string;
      status?: string;
      /** The same AttemptFinished record's httpRequest.status -- present on
       * a real HTTP-target record alongside (or, per the R5 fix below,
       * instead of) the jsonPayload.status scalar. */
      httpStatus?: string;
    }
  | {
      type: "run";
      requestUrl: string;
      httpMethod?: string;
      timestamp: string;
      httpStatus: string;
    }
  | {
      /** One of the API's own log lines, stored as plain `textPayload`. */
      type: "app";
      service?: string;
      timestamp: string;
      textPayload: string;
      /** Hidden until the Nth lookup of these lines (late log entry). */
      visibleFromAppQuery?: number;
    };

/** Runs the real infra/gcp/dev/scheduler/confirm-job-attempt.sh against a
 * synthetic `gcloud` on PATH, entirely offline: no network call, no live
 * Scheduler job, no live Cloud Run request. The fake only answers with
 * whatever `records` this test supplies, filtered the same way the real
 * `gcloud logging read` filters embedded in the script would filter them
 * (job_id/route match, timestamp at-or-after invocation) -- so a record
 * that predates the script's own invocation or names a different job is
 * excluded exactly as it would be against live Cloud Logging. */
function runConfirmJobAttempt(
  records: FakeGcloudRecord[],
  options: {
    jobName?: string;
    routeSubstring?: string;
    timeoutSeconds?: number;
    failAppLogQuery?: boolean;
  } = {},
): { exitCode: number | null; output: string; calls: string[][] } {
  const jobName = options.jobName ?? "drts-dev-mail-outbox-drain";
  const routeSubstring =
    options.routeSubstring ?? "internal/scheduled-tasks/mail-outbox/drain";
  const timeoutSeconds = options.timeoutSeconds ?? 0;

  const dir = mkdtempSync(path.join(tmpdir(), "confirm-job-attempt-"));
  const fixturePath = path.join(dir, "fixture.json");
  writeFileSync(
    fixturePath,
    JSON.stringify({
      records,
      failAppLogQuery: options.failAppLogQuery ?? false,
    }),
  );
  const callLogPath = path.join(dir, "calls.jsonl");
  const readCalls = (): string[][] =>
    readFileSync(callLogPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  // bash wrapper named exactly `gcloud`, resolved via a PATH entry that is
  // prepended ahead of any real `gcloud` -- the script under test is never
  // told it is talking to anything but `gcloud`.
  const gcloudWrapperPath = path.join(dir, "gcloud");
  writeFileSync(
    gcloudWrapperPath,
    `#!/usr/bin/env bash\nexec node "${fakeGcloudModulePath}" "$@"\n`,
  );
  chmodSync(gcloudWrapperPath, 0o755);

  try {
    const stdout = execFileSync(
      "bash",
      [
        confirmJobAttemptScriptPath,
        jobName,
        routeSubstring,
        String(timeoutSeconds),
      ],
      {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          FAKE_GCLOUD_FIXTURE: fixturePath,
          FAKE_GCLOUD_CALL_LOG: callLogPath,
          DENIAL_LOOKUP_WAIT_SECONDS: "0",
        },
        encoding: "utf8",
      },
    );
    return { exitCode: 0, output: stdout, calls: readCalls() };
  } catch (error: unknown) {
    const execError = error as {
      status?: number | null;
      stdout?: string;
      stderr?: string;
    };
    return {
      exitCode: execError.status ?? null,
      output: `${execError.stdout ?? ""}${execError.stderr ?? ""}`,
      calls: readCalls(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: confirm-job-attempt.sh's completion check is bounded, not just lastAttemptTime/state", () => {
  it("rejects when there is no completion evidence at all (pending/in-flight)", () => {
    const result = runConfirmJobAttempt([]);
    expect(result.exitCode).toBe(2);
  });

  it("rejects a completion record that predates this invocation (stale evidence)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2020-01-01T00:00:00Z",
        status: "OK",
      },
    ]);
    expect(result.exitCode).toBe(2);
  });

  it("rejects a fresh completion record for a different job (wrong-job evidence)", () => {
    const result = runConfirmJobAttempt(
      [
        {
          type: "scheduler",
          jobId: "drts-dev-approval-timeout-reminders-run",
          timestamp: "2099-01-01T00:00:00Z",
          status: "OK",
        },
      ],
      { jobName: "drts-dev-mail-outbox-drain" },
    );
    expect(result.exitCode).toBe(2);
  });

  it("rejects a fresh, matching-job record from a different region (wrong-location evidence)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        location: "europe-west1",
        timestamp: "2099-01-01T00:00:00Z",
        status: "OK",
      },
    ]);
    expect(result.exitCode).toBe(2);
  });

  it("accepts a matching, fresh Scheduler AttemptFinished record with scalar status=OK", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "OK",
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("CONFIRMED COMPLETED (success");
  });

  it("reports a matching, fresh Scheduler AttemptFinished record with a recognized scalar failure status, not claiming success", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "NOT_FOUND",
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("FAILED");
    expect(result.output).toContain("status=NOT_FOUND");
  });

  it("reports a recognized PERMISSION_DENIED status as failure, not success", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "PERMISSION_DENIED",
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("status=PERMISSION_DENIED");
  });

  it("reports a recognized UNAUTHENTICATED status as failure, not success", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "UNAUTHENTICATED",
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("status=UNAUTHENTICATED");
  });

  it("treats a matching record with an empty/absent status field as unconfirmed, not success (regression: previously printed success because the old jsonPayload.status.code selector is always empty for a scalar status field)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
      },
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("CONFIRMED COMPLETED (success");
  });

  it("treats a matching record with an unrecognized status string as unconfirmed rather than guessing success or failure", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "SOME_FUTURE_UNDOCUMENTED_VALUE",
      },
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("CONFIRMED COMPLETED (success");
  });

  it("accepts a matching Scheduler AttemptFinished record with an omitted scalar status but a 2xx httpRequest.status (regression: R4's scalar-only check always reported UNCONFIRMED for this successful HTTP-target response shape)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        httpStatus: "200",
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("CONFIRMED COMPLETED (success");
    expect(result.output).toContain("httpRequest.status=200");
  });

  it("does not treat a non-2xx httpRequest.status on the Scheduler record as decisive on its own -- stays unconfirmed, not a new failure signal", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        httpStatus: "500",
      },
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("CONFIRMED COMPLETED");
  });

  it("prefers a recognized scalar failure status over a conflicting 2xx httpRequest.status on the same record (fail-closed on conflicting evidence)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "NOT_FOUND",
        httpStatus: "200",
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("FAILED");
    expect(result.output).toContain("status=NOT_FOUND");
    expect(result.output).not.toContain("CONFIRMED COMPLETED (success");
  });

  it("does not confirm completion from a matching Cloud Run 2xx record alone -- it is diagnostic only, never decisive (regression: an unrelated CORS preflight to the same route could previously certify success)", () => {
    const result = runConfirmJobAttempt([
      {
        type: "run",
        requestUrl: "/api/internal/scheduled-tasks/mail-outbox/drain",
        timestamp: "2099-01-01T00:00:00Z",
        httpStatus: "200",
      },
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("CONFIRMED COMPLETED");
    expect(result.output).toContain("DIAGNOSTIC");
    expect(result.output).toContain("Cloud Run");
  });

  it("excludes a non-POST Cloud Run record (e.g. a CORS OPTIONS preflight) even from the diagnostic path", () => {
    const result = runConfirmJobAttempt([
      {
        type: "run",
        requestUrl: "/api/internal/scheduled-tasks/mail-outbox/drain",
        httpMethod: "OPTIONS",
        timestamp: "2099-01-01T00:00:00Z",
        httpStatus: "204",
      },
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("DIAGNOSTIC");
  });

  it("prefers the decisive Scheduler record over a diagnostic Cloud Run record when both are present", () => {
    const result = runConfirmJobAttempt([
      {
        type: "scheduler",
        jobId: "drts-dev-mail-outbox-drain",
        timestamp: "2099-01-01T00:00:00Z",
        status: "OK",
      },
      {
        type: "run",
        requestUrl: "/api/internal/scheduled-tasks/mail-outbox/drain",
        timestamp: "2099-01-01T00:00:00Z",
        httpStatus: "503",
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("CONFIRMED COMPLETED (success");
  });
});

describe("DEV-FIX-B65A58A40C8EB615: a confirmed failure also shows why the API refused the caller", () => {
  const JOB = "drts-dev-regulatory-expiry-run";
  const ROUTE = "internal/scheduled-tasks/regulatory-expiry/run";
  const FINISHED_AT = "2099-01-01T00:00:09.906576928Z";
  const IN_WINDOW = "2099-01-01T00:00:00.905532Z";

  /** Copied from a live line (2026-12-24T10:45:00Z), colour codes included. */
  const denialLine = (reason: string, url = `/api/${ROUTE}`): string =>
    `\u001b[33m[Nest] 1  - \u001b[39m12/24/2026, 10:45:00 AM \u001b[33m   WARN\u001b[39m \u001b[38;5;3m[BootstrapAuthGuard] \u001b[39m\u001b[33m[AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED] reason=${reason} route=POST ${url}\u001b[39m`;

  const finished = (status: string, httpStatus: string): FakeGcloudRecord => ({
    type: "scheduler",
    jobId: JOB,
    timestamp: FINISHED_AT,
    status,
    httpStatus,
  });
  const denied = (
    timestamp: string,
    textPayload: string,
    extra: { service?: string; visibleFromAppQuery?: number } = {},
  ): FakeGcloudRecord => ({ type: "app", timestamp, textPayload, ...extra });

  const run = (
    records: FakeGcloudRecord[],
    options: { failAppLogQuery?: boolean } = {},
  ) =>
    runConfirmJobAttempt(records, {
      jobName: JOB,
      routeSubstring: ROUTE,
      ...options,
    });
  const appLogCalls = (calls: string[][]) =>
    calls.filter((call) => call.some((arg) => arg.includes("textPayload=~")));

  it("prints the rejection code for this route, labelled as supporting information, and still exits 1", () => {
    const result = run([
      finished("UNAUTHENTICATED", "401"),
      denied(IN_WINDOW, denialLine("WORKLOAD_ROUTE_SCOPE_DENIED")),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("status=UNAUTHENTICATED");
    expect(result.output).toContain("AUXILIARY");
    expect(result.output).toContain(
      `${IN_WINDOW} reason=WORKLOAD_ROUTE_SCOPE_DENIED route=POST /api/${ROUTE}`,
    );
  });

  it("leaves out codes from another route, another service, before the trigger, or after the attempt finished", () => {
    const result = run([
      finished("UNAUTHENTICATED", "401"),
      denied(IN_WINDOW, denialLine("WORKLOAD_AUDIENCE_MISMATCH")),
      denied(
        IN_WINDOW,
        denialLine(
          "OTHER_ROUTE",
          "/api/internal/scheduled-tasks/mail-outbox/drain",
        ),
      ),
      denied(IN_WINDOW, denialLine("OTHER_SERVICE"), {
        service: "drts-dev-other",
      }),
      denied("2020-01-01T00:00:00Z", denialLine("BEFORE_TRIGGER")),
      denied("2099-01-01T00:00:10Z", denialLine("AFTER_FINISH")),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("reason=WORKLOAD_AUDIENCE_MISMATCH");
    expect(result.output).not.toMatch(
      /OTHER_ROUTE|OTHER_SERVICE|BEFORE_TRIGGER|AFTER_FINISH/,
    );
  });

  it("never prints an account, a token, or a query string from the log lines it reads", () => {
    const result = run([
      finished("UNAUTHENTICATED", "401"),
      denied(
        IN_WINDOW,
        `[AUTH_GOOGLE_WORKLOAD_IDENTITY_ROUTE_SCOPE_DENIED] principalId=dev-scheduler email=${SCHEDULER_SA_EMAIL} route=POST /api/${ROUTE}`,
      ),
      denied(
        IN_WINDOW,
        `${denialLine("WORKLOAD_ROUTE_SCOPE_DENIED", `/api/${ROUTE}?access_token=ya29.secret-value`)} email=${SCHEDULER_SA_EMAIL}`,
      ),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("reason=WORKLOAD_ROUTE_SCOPE_DENIED");
    expect(result.output).not.toMatch(/@|ya29|access_token/);
    expect(result.output).not.toContain("\u001b");
  });

  it("finds a log entry that only becomes readable on a later lookup", () => {
    const result = run([
      finished("UNAUTHENTICATED", "401"),
      denied(IN_WINDOW, denialLine("WORKLOAD_ROUTE_SCOPE_DENIED"), {
        visibleFromAppQuery: 2,
      }),
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("reason=WORKLOAD_ROUTE_SCOPE_DENIED");
    expect(appLogCalls(result.calls)).toHaveLength(2);
  });

  it("keeps exit 1 and says no code was found when the log has none", () => {
    const result = run([finished("PERMISSION_DENIED", "403")]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("status=PERMISSION_DENIED");
    expect(result.output).toContain("AUXILIARY");
    expect(result.output).toContain("no rejection code found");
    expect(result.output).not.toContain("could not read");
    expect(appLogCalls(result.calls)).toHaveLength(3);
  });

  it("keeps exit 1 and says the lookup failed, without gcloud's own error text, when the log cannot be read", () => {
    const result = run(
      [
        finished("UNAUTHENTICATED", "401"),
        denied(IN_WINDOW, denialLine("WORKLOAD_ROUTE_SCOPE_DENIED")),
      ],
      { failAppLogQuery: true },
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("status=UNAUTHENTICATED");
    expect(result.output).toContain("could not read the API log");
    expect(result.output).not.toContain("no rejection code found");
    expect(result.output).not.toContain("@");
  });

  it("does not let a rejection code change a success or an unconfirmed result", () => {
    const denial = denied(IN_WINDOW, denialLine("WORKLOAD_ROUTE_SCOPE_DENIED"));
    const success = run([finished("OK", "201"), denial]);
    expect(success.exitCode).toBe(0);
    expect(success.output).not.toContain("AUXILIARY");
    expect(appLogCalls(success.calls)).toEqual([]);

    const unconfirmed = run([denial]);
    expect(unconfirmed.exitCode).toBe(2);
    expect(unconfirmed.output).toContain("UNCONFIRMED");
    expect(appLogCalls(unconfirmed.calls)).toEqual([]);
  });
});

describe("SR-MAIL-SCHEDULER-PROVISION-20261001: documented diagnostic query finds both success and denial log lines", () => {
  const combinedLogQueryPattern = (() => {
    const runbook = readFileSync(runbookPath, "utf8");
    const match = runbook.match(
      /textPayload=~"(AUTH_GOOGLE_WORKLOAD_IDENTITY_[^"]+)"/,
    );
    const captured = match?.[1];
    if (!captured) {
      throw new Error(
        "combined AUTH_GOOGLE_WORKLOAD_IDENTITY textPayload query not found in docs/03-runbooks/dev-scheduled-tasks-20261001.md",
      );
    }
    return captured;
  })();

  it("matches both the real adapter's success and route-scope-denial log templates for the scheduler principal/route", () => {
    const regex = new RegExp(combinedLogQueryPattern);
    const successLine =
      "[AUTH_GOOGLE_WORKLOAD_IDENTITY_USED] principalId=dev-scheduler email=drts-dev-scheduler@drts-dev-devcc-20260825.iam.gserviceaccount.com route=POST /api/internal/scheduled-tasks/mail-outbox/drain";
    const denialLine =
      "[AUTH_GOOGLE_WORKLOAD_IDENTITY_ROUTE_SCOPE_DENIED] principalId=dev-scheduler email=drts-dev-scheduler@drts-dev-devcc-20260825.iam.gserviceaccount.com route=POST /api/internal/scheduled-tasks/mail-outbox/drain";
    expect(regex.test(successLine)).toBe(true);
    expect(regex.test(denialLine)).toBe(true);
  });

  it("does not match a log line for a different principal or route", () => {
    const regex = new RegExp(combinedLogQueryPattern);
    const otherPrincipalLine =
      "[AUTH_GOOGLE_WORKLOAD_IDENTITY_USED] principalId=dev-web-runtime email=drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com route=POST /api/tenant/passengers";
    expect(regex.test(otherPrincipalLine)).toBe(false);
  });
});

describe("DEV-FIX-B65A58A40C8EB615: runbook step 2 adds to the live registry instead of replacing it", () => {
  const runbook = readFileSync(runbookPath, "utf8");
  const updateBlock = runbook.match(
    /```bash\n(\(\nset -euo pipefail\n[\s\S]*?\n\))\n```/,
  )?.[1];
  if (!updateBlock) {
    throw new Error("registry update block not found in the runbook's step 2");
  }

  const ONBOARDING_ROUTE_SCOPE =
    "POST internal/scheduled-tasks/driver-onboarding-notifications/drain";
  /** What the log shows about the live value: older than the
   * regulatory-expiry route, but extended for driver onboarding. */
  const liveScheduler = {
    serviceAccountEmail: SCHEDULER_SA_EMAIL,
    principalId: "dev-scheduler",
    displayName: "kept as is",
    allowedTokenAudiences: [API_ORIGIN],
    routeScopes: [
      MAIL_OUTBOX_ROUTE_SCOPE,
      APPROVAL_REMINDER_ROUTE_SCOPE,
      ONBOARDING_ROUTE_SCOPE,
    ],
    scopes: [
      "notification-delivery:drain",
      "tenant-partner:approval-timeout-reminders:run",
      "driver:onboarding:notify",
    ],
  };
  const otherEntries = [
    {
      serviceAccountEmail: "web@example.com",
      principalId: "dev-web-runtime",
      allowedTokenAudiences: [API_ORIGIN],
      routeScopes: ["* *"],
    },
    {
      serviceAccountEmail: "later@example.com",
      principalId: "added-after-the-documented-json",
      allowedTokenAudiences: [API_ORIGIN],
      routeScopes: ["GET auth/session"],
      driverProvisioningGrant: { driverId: "drv-example" },
    },
  ];
  const updatedScheduler = {
    ...liveScheduler,
    routeScopes: [...liveScheduler.routeScopes, REGULATORY_EXPIRY_ROUTE_SCOPE],
    scopes: [...liveScheduler.scopes, "regulatory:write"],
  };

  function runUpdate(
    registry: unknown,
    options: { answer?: string; versions?: string[] } = {},
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), "registry-update-"));
    const work = path.join(dir, "work");
    mkdirSync(work);
    const fixturePath = path.join(dir, "fixture.json");
    const addedPath = path.join(dir, "added.json");
    writeFileSync(
      fixturePath,
      JSON.stringify({
        secret: { registry, versions: options.versions ?? ["7"], addedPath },
      }),
    );
    const wrapper = path.join(dir, "gcloud");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env bash\nexec node "${fakeGcloudModulePath}" "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const result = spawnSync("bash", ["-c", updateBlock as string], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        TMPDIR: work,
        FAKE_GCLOUD_FIXTURE: fixturePath,
        FAKE_GCLOUD_CALL_LOG: path.join(dir, "calls.jsonl"),
      },
      input: `${options.answer ?? "yes"}\n`,
      encoding: "utf8",
    });
    const outcome = {
      exitCode: result.status,
      output: `${result.stdout}${result.stderr}`,
      added: existsSync(addedPath)
        ? (JSON.parse(readFileSync(addedPath, "utf8")) as unknown)
        : null,
      leftovers: readdirSync(work),
    };
    rmSync(dir, { recursive: true, force: true });
    return outcome;
  }

  it("adds the missing route and scope and keeps every other live entry, route, scope and field", () => {
    const result = runUpdate([otherEntries[0], liveScheduler, otherEntries[1]]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.added).toEqual([
      otherEntries[0],
      updatedScheduler,
      otherEntries[1],
    ]);
    expect(result.output).toContain(REGULATORY_EXPIRY_ROUTE_SCOPE);
    expect(result.output).toContain('"everything_else_unchanged": true');
    expect(result.output).toContain("The version before this change was 7.");
    expect(result.output).not.toContain("@");
    expect(result.leftovers).toEqual([]);
  });

  it("adds only the scope when the route is already there", () => {
    const result = runUpdate([
      { ...updatedScheduler, scopes: liveScheduler.scopes },
    ]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.added).toEqual([updatedScheduler]);
    expect(result.output).toContain('"added_routes": []');
  });

  it.each([
    ["nothing is missing", [updatedScheduler], {}, 0],
    ["the operator does not type yes", [liveScheduler], { answer: "n" }, 1],
    [
      "someone else added a version meanwhile",
      [liveScheduler],
      { versions: ["7", "8"] },
      1,
    ],
    ["there is no scheduler entry", otherEntries, {}, 5],
    [
      "there are two scheduler entries",
      [liveScheduler, updatedScheduler],
      {},
      5,
    ],
    ["the live value is not a list", { entries: [liveScheduler] }, {}, 5],
  ])(
    "writes no new version when %s",
    (_case, registry, options, expectedExit) => {
      const result = runUpdate(registry, options);
      expect(result.added).toBeNull();
      expect(result.exitCode, result.output).toBe(expectedExit);
      expect(result.output).not.toContain("@");
      expect(result.leftovers).toEqual([]);
    },
  );

  it("gives a completion check for each of the three jobs and a read-only denial query for regulatory expiry", () => {
    for (const [job, route] of [
      ["drts-dev-mail-outbox-drain", MAIL_OUTBOX_ROUTE_SCOPE],
      [
        "drts-dev-approval-timeout-reminders-run",
        APPROVAL_REMINDER_ROUTE_SCOPE,
      ],
      ["drts-dev-regulatory-expiry-run", REGULATORY_EXPIRY_ROUTE_SCOPE],
    ] as const) {
      expect(runbook).toContain(
        `confirm-job-attempt.sh \\\n  ${job} ${route.replace("POST ", "")}\n`,
      );
    }
    const denialQueries = [
      ...runbook.matchAll(/textPayload=~"([^"]*FALLBACK_DENIED[^"]*)"/g),
    ].map((match) => new RegExp(match[1] as string));
    const liveLine =
      "\u001b[33m[AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED] reason=WORKLOAD_ROUTE_SCOPE_DENIED route=POST /api/internal/scheduled-tasks/regulatory-expiry/run\u001b[39m";
    expect(denialQueries.filter((query) => query.test(liveLine))).toHaveLength(
      1,
    );
  });
});

describe("SR-LIVE-OPS-001-DEV-6: every entry point sends operators to the runbook's add-only registry update", () => {
  const RUNBOOK = "docs/03-runbooks/dev-scheduled-tasks-20261001.md";
  const flatten = (text: string) => text.replace(/\s+/g, " ");

  /** Runs the real provisioning script with a `gcloud` that only records its
   * arguments. Every job already exists, as on shared dev. */
  function runProvision(onboarding: "true" | "false") {
    const dir = mkdtempSync(path.join(tmpdir(), "provision-scheduler-"));
    const callLog = path.join(dir, "calls.log");
    const wrapper = path.join(dir, "gcloud");
    writeFileSync(
      wrapper,
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CALL_LOG"\necho 1234567890\n',
    );
    chmodSync(wrapper, 0o755);
    const result = spawnSync("bash", [scriptPath], {
      env: {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        CALL_LOG: callLog,
        DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED: onboarding,
      },
      encoding: "utf8",
    });
    const calls = readFileSync(callLog, "utf8").trim().split("\n");
    rmSync(dir, { recursive: true, force: true });
    return { exitCode: result.status, output: result.stdout, calls };
  }

  function expectAddOnlyInstruction(text: string) {
    expect(text).toContain(`section 2 of ${RUNBOOK}`);
    expect(text).toContain("starts from the live value");
    expect(text).toContain("adds only what is missing");
    expect(text).toMatch(/never replace the whole secret/i);
    expect(text).not.toContain("internal-key-exceptions.md §8.2");
    expect(text).not.toMatch(/with the \S+-entry JSON/);
  }

  it.each(["false", "true"] as const)(
    "the script's closing steps point at runbook section 2, not at a JSON to paste (driver onboarding: %s)",
    (onboarding) => {
      const { exitCode, output, calls } = runProvision(onboarding);
      expect(exitCode).toBe(0);
      const registryStep = output.match(
        /=== Next steps[^\n]*\n(1\.[\s\S]*?)\n2\. /,
      )?.[1];
      expectAddOnlyInstruction(flatten(registryStep ?? ""));
      expect(calls.filter((call) => /\bsecrets\b/.test(call))).toEqual([]);
      expect(
        calls.filter((call) => call.includes("add-iam-policy-binding")),
      ).toEqual([
        expect.stringContaining(
          "--role=roles/iam.serviceAccountOpenIdTokenCreator",
        ),
      ]);
    },
  );

  it("the script's header comment gives the same instruction", () => {
    const header = readFileSync(scriptPath, "utf8")
      .split("\nset -euo pipefail\n")[0]
      ?.replace(/^# ?/gm, "");
    expectAddOnlyInstruction(flatten(header ?? ""));
  });

  it("every whole-registry JSON in the registry document is marked as new-project or test reference only", () => {
    const sections = registryDocText
      .split(/^(?=#{2,4} \d)/m)
      .filter((section) => parseJsonFences(section).some(Array.isArray));
    expect(
      sections.map((section) => section.match(/^#+ ([\d.]+)/)?.[1]),
    ).toEqual(["7.9.1", "8.2", "10.3"]);
    for (const section of sections) {
      const beforeJson = flatten(section.split("```json")[0] ?? "");
      expect(beforeJson).toContain("**Do not paste this JSON over the live");
      expect(beforeJson).toContain(RUNBOOK);
      expect(flatten(section)).not.toMatch(
        /complete value for ops to paste|i\.e\. the full registry|=<the JSON above/,
      );
    }
  });
});
