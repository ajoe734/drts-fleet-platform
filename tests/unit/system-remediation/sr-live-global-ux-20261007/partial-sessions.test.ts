import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gate,
  resolveCasePreflight,
  validateSessions,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/guards";
import { hash } from "../../../e2e/system-remediation/sr-live-global-ux-20261007/inventory";
import {
  automatedChecks,
  cases,
  manualChecks,
  recipeKey,
  type Applicability,
  type CaseEvidence,
  type Deployment,
  type Inventory,
  type ManualEvidence,
  type Plan,
  type Recipe,
  type Session,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/model";
import {
  buildCaseSummary,
  buildReadiness,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/runner";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { execFileSync: realExecFileSync } =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process",
  );

type RegisteredTest = (fixtures: {
  browser: { newContext: ReturnType<typeof vi.fn> };
}) => Promise<void>;

const registeredTests = new Map<string, RegisteredTest>();

vi.mock("@playwright/test", async () => {
  const vitest = await import("vitest");
  return {
    expect: vitest.expect,
    test: (name: string, fn: RegisteredTest) => {
      registeredTests.set(name, fn);
    },
  };
});

afterEach(() => {
  registeredTests.clear();
  vi.mocked(execFileSync).mockImplementation(realExecFileSync);
  vi.unstubAllEnvs();
  vi.resetModules();
});

const sha = "a".repeat(40);
const tenantTarget = "https://drts-dev-tenant-console-web.us-central1.run.app";
const agencyTarget = "https://drts-dev-agency-portal-web.us-central1.run.app";
const partnerTarget =
  "https://drts-dev-partner-booking-web.us-central1.run.app";
const artifact = Buffer.from("synthetic-unit-artifact");

function makeSession(
  app: string,
  role: string,
  host: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    app,
    role,
    kind: "authorized-isolation",
    authorizationRef: "unit-fixture-ref",
    subjectAlias: `alias-${app}-${role}`,
    sandboxOnly: true,
    identity: {
      path: "/api/auth/session",
      subjectPath: "data.identity.actor_id",
      rolePath: "data.identity.roles",
      expectedSubject: `subject-${app}-${role}`,
    },
    storageState: {
      cookies: [
        {
          name: "session",
          value: "opaque-value",
          domain: host,
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
    ...overrides,
  };
}

function makePartnerSsrSession(): Session {
  return {
    app: "partner-booking-web",
    role: "referral_passenger",
    kind: "authorized-isolation",
    authorizationRef: "unit-partner-fixture",
    subjectAlias: "alias-partner",
    sandboxOnly: true,
    identity: {
      path: "/unit-entry/confirmed?partnerUserRef=unit-ref&bookingId=unit-booking",
      subjectPath: "subject",
      rolePath: "roles",
      expectedSubject: "unit-partner-subject",
      readerFamily: "partner_normal_ingress_ssr",
      classification: "partner_normal_ingress_ssr",
      partnerContext: {
        entrySlug: "unit-entry",
        partnerUserRef: "unit-ref",
        tenantId: "unit-tenant",
        partnerId: "unit-partner",
        programId: "unit-program",
      },
    },
    storageState: { cookies: [], origins: [] },
  };
}

function makeDeployment(
  runtimeSha: string,
  apps: Array<{ app: string; service: string; origin: string }>,
): Deployment {
  return {
    project: "drts-dev-devcc-20260825",
    region: "us-central1",
    runtimeSha,
    observedAt: "2026-12-23T00:00:00.000Z",
    services: [
      ...apps.map(({ app, service, origin }) => ({
        app,
        service,
        origin,
        revisions: [
          {
            name: `${service}-rev-1`,
            percent: 100,
            sha: runtimeSha,
            image: `image@sha256:${"1".repeat(64)}`,
          },
        ],
      })),
      {
        app: "api",
        service: "drts-dev-api",
        origin: "https://drts-dev-api.us-central1.run.app",
        revisions: [
          {
            name: "drts-dev-api-rev-1",
            percent: 100,
            sha: runtimeSha,
            image: `image@sha256:${"2".repeat(64)}`,
          },
        ],
      },
    ],
  };
}

function sampleRecipe(source: string): Recipe {
  return {
    route: "/users",
    finalPath: "/users",
    ready: "h1",
    expectedStatus: 200,
    stateProof: {
      selector: "h1",
      text: { "zh-TW": "使用者", "en-US": "Users" },
      source,
    },
    steps: { "zh-TW": [], "en-US": [] },
    formats: { "zh-TW": [], "en-US": [] },
    noFormatsReason: "unit fixture",
    mask: [],
  };
}

function multiAppInventory(runtimeSha = sha): Inventory {
  return {
    runtimeSha,
    surfaces: [
      {
        app: "tenant-console-web",
        service: "drts-dev-tenant-console-web",
        roles: ["tenant_viewer", "tenant_admin"],
        roleSource: "packages/contracts/src/iam-policy-catalog.ts",
      },
      {
        app: "partner-booking-web",
        service: "drts-dev-partner-booking-web",
        roles: ["referral_passenger"],
        roleSource:
          "apps/api/src/modules/tenant-partner/tenant-partner.service.ts",
      },
      {
        app: "agency-portal-web",
        service: "drts-dev-agency-portal-web",
        roles: ["agency_viewer", "agency_exporter"],
        roleSource: "packages/contracts/src/iam-policy-catalog.ts",
      },
    ],
    screens: [
      {
        id: "tenant-console-web:/users",
        app: "tenant-console-web",
        route: "/users",
        source: "apps/tenant-console-web/app/users/page.tsx",
        sourceBlob: "b".repeat(40),
        sourceCommit: runtimeSha,
        roles: ["tenant_viewer", "tenant_admin"],
        design: "unverified",
      },
      {
        id: "partner-booking-web:/[entrySlug]/confirmed",
        app: "partner-booking-web",
        route: "/[entrySlug]/confirmed",
        source: "apps/partner-booking-web/app/[entrySlug]/confirmed/page.tsx",
        sourceBlob: "c".repeat(40),
        sourceCommit: runtimeSha,
        roles: ["referral_passenger"],
        design: "unverified",
      },
      {
        id: "agency-portal-web:/login",
        app: "agency-portal-web",
        route: "/login",
        source: "apps/agency-portal-web/app/login/page.tsx",
        sourceBlob: "d".repeat(40),
        sourceCommit: runtimeSha,
        roles: ["agency_viewer", "agency_exporter"],
        design: "unverified",
      },
    ],
    excluded: {},
  };
}

function makeCompleteEvidence(
  inventory: Inventory,
  binding: { harnessSha: string; runId: string; planHash: string },
) {
  const rows: CaseEvidence[] = cases(inventory).map((c) => ({
    id: c.id,
    ...binding,
    runtimeSha: inventory.runtimeSha,
    source: c.screen.source,
    sourceBlob: c.screen.sourceBlob,
    route: c.screen.route,
    role: c.role,
    locale: c.locale,
    width: c.width,
    status: "passed",
    checks: [...automatedChecks],
    screenshot: "screenshots/test.png",
    screenshotHash: hash(artifact),
    consoleErrors: 0,
    sessionKind: "authorized-isolation",
  }));
  const manual: ManualEvidence[] = rows.map((row) => ({
    id: row.id,
    runtimeSha: inventory.runtimeSha,
    ...binding,
    checks: manualChecks.map((check) => ({
      check,
      status: "passed",
      tester: "authorized-tester",
      tool: "unit-only",
      procedure: "unit-only",
      artifact: "manual/report.txt",
      sha256: hash(artifact),
      sourceRef: row.source,
    })),
  }));
  return { rows, manual };
}

describe("validateSessions partial role session support", () => {
  const deployment = makeDeployment(sha, [
    {
      app: "tenant-console-web",
      service: "drts-dev-tenant-console-web",
      origin: tenantTarget,
    },
    {
      app: "partner-booking-web",
      service: "drts-dev-partner-booking-web",
      origin: partnerTarget,
    },
    {
      app: "agency-portal-web",
      service: "drts-dev-agency-portal-web",
      origin: agencyTarget,
    },
  ]);

  it("returns an empty array when all authorized role sessions are provided", () => {
    const inventory = multiAppInventory();
    const sessions = [
      makeSession(
        "tenant-console-web",
        "tenant_admin",
        new URL(tenantTarget).hostname,
      ),
      makeSession(
        "tenant-console-web",
        "tenant_viewer",
        new URL(tenantTarget).hostname,
      ),
      makePartnerSsrSession(),
      makeSession(
        "agency-portal-web",
        "agency_viewer",
        new URL(agencyTarget).hostname,
      ),
      makeSession(
        "agency-portal-web",
        "agency_exporter",
        new URL(agencyTarget).hostname,
      ),
    ];

    expect(validateSessions(sessions, deployment, inventory)).toEqual([]);
  });

  it("returns deterministically sorted missing roles across multiple apps including omitted partner-booking-web", () => {
    const inventory = multiAppInventory();
    const adminSession = makeSession(
      "tenant-console-web",
      "tenant_admin",
      new URL(tenantTarget).hostname,
    );

    const missing = validateSessions([adminSession], deployment, inventory);
    expect(missing).toEqual([
      { app: "agency-portal-web", role: "agency_exporter" },
      { app: "agency-portal-web", role: "agency_viewer" },
      { app: "partner-booking-web", role: "referral_passenger" },
      { app: "tenant-console-web", role: "tenant_viewer" },
    ]);
  });

  it("validates partner-booking-web against the SSR contract when provided and rejects generic partner sessions", () => {
    const inventory = multiAppInventory();
    const adminSession = makeSession(
      "tenant-console-web",
      "tenant_admin",
      new URL(tenantTarget).hostname,
    );
    const validPartner = makePartnerSsrSession();
    expect(
      validateSessions([adminSession, validPartner], deployment, inventory),
    ).toEqual([
      { app: "agency-portal-web", role: "agency_exporter" },
      { app: "agency-portal-web", role: "agency_viewer" },
      { app: "tenant-console-web", role: "tenant_viewer" },
    ]);

    const genericPartner = makeSession(
      "partner-booking-web",
      "referral_passenger",
      new URL(partnerTarget).hostname,
    );
    expect(() =>
      validateSessions([adminSession, genericPartner], deployment, inventory),
    ).toThrow("partner-normal-ingress-identity-readback-adapter-missing");
  });

  it("still rejects zero sessions, duplicate roles, unknown roles, demo kind, bad cookies, expired cookies, and origin escapes", () => {
    const inventory = multiAppInventory();
    const valid = makeSession(
      "tenant-console-web",
      "tenant_admin",
      new URL(tenantTarget).hostname,
    );

    // Zero sessions
    expect(() => validateSessions([], deployment, inventory)).toThrow(
      "at least one authorized session required",
    );

    // Duplicate role inside partial session list
    expect(() =>
      validateSessions([valid, valid], deployment, inventory),
    ).toThrow("duplicate sessions");

    // Unknown role
    const unknownRole = makeSession(
      "tenant-console-web",
      "platform_admin",
      new URL(tenantTarget).hostname,
    );
    expect(() =>
      validateSessions([unknownRole], deployment, inventory),
    ).toThrow("unknown role");

    // Demo identity kind
    const demoSession = structuredClone(valid);
    (demoSession as unknown as Record<string, unknown>).kind = "demo";
    expect(() =>
      validateSessions([demoSession], deployment, inventory),
    ).toThrow("demo is not human/IAP identity");

    // Cross-origin cookie domain
    const crossOriginCookie = structuredClone(valid);
    crossOriginCookie.storageState.cookies[0]!.domain = ".run.app";
    expect(() =>
      validateSessions([crossOriginCookie], deployment, inventory),
    ).toThrow("session cookie escaped origin");

    // Non-secure cookie
    const insecureCookie = structuredClone(valid);
    insecureCookie.storageState.cookies[0]!.secure = false;
    expect(() =>
      validateSessions([insecureCookie], deployment, inventory),
    ).toThrow("session cookie escaped origin");

    // Non-root cookie path
    const scopedPathCookie = structuredClone(valid);
    scopedPathCookie.storageState.cookies[0]!.path = "/api";
    expect(() =>
      validateSessions([scopedPathCookie], deployment, inventory),
    ).toThrow("session cookie escaped origin");

    // Expired baseline cookie
    const expiredCookie = structuredClone(valid);
    expiredCookie.storageState.cookies[0]!.expires = 1;
    expect(() =>
      validateSessions([expiredCookie], deployment, inventory),
    ).toThrow("expired baseline session");

    // Cross-origin localStorage
    const crossOriginStorage = structuredClone(valid);
    crossOriginStorage.storageState.origins = [
      { origin: agencyTarget, localStorage: [] },
    ];
    expect(() =>
      validateSessions([crossOriginStorage], deployment, inventory),
    ).toThrow("localStorage escaped origin");

    // Cross-origin variant cookie
    const crossOriginVariant = structuredClone(valid);
    crossOriginVariant.variants = {
      expired: {
        cookies: [
          {
            ...valid.storageState.cookies[0]!,
            domain: new URL(agencyTarget).hostname,
          },
        ],
        origins: [],
      },
    };
    expect(() =>
      validateSessions([crossOriginVariant], deployment, inventory),
    ).toThrow("variant cookie escaped origin");

    // Missing cookies on non-partner app
    const cookieLess = structuredClone(valid);
    cookieLess.storageState.cookies = [];
    expect(() => validateSessions([cookieLess], deployment, inventory)).toThrow(
      "provisioned application session required",
    );
  });
});

describe("buildReadiness missing sessions and affected case counts", () => {
  it("lists each missing app/role with affected applicable cases while preserving totalCases and missingRecipes", () => {
    const inventory = multiAppInventory();
    const tenantScreen = inventory.screens[0]!;
    const plan: Pick<Plan, "recipes"> = {
      recipes: {
        [recipeKey({
          screen: tenantScreen,
          role: "tenant_admin",
          state: "default",
        })]: sampleRecipe(tenantScreen.source),
      },
    };
    const applicability: Applicability[] = [
      {
        key: `${tenantScreen.id}|tenant_viewer|dialog`,
        runtimeSha: sha,
        sourceBlob: tenantScreen.sourceBlob,
        decisionRef: `${tenantScreen.source}: no dialog`,
        reason: "No dialog on page",
      },
    ];

    const readiness = buildReadiness(inventory, plan, applicability, [
      { app: "tenant-console-web", role: "tenant_viewer" },
      { app: "partner-booking-web", role: "referral_passenger" },
    ]);

    // 3 screens, total app-role pairs = 2 + 1 + 2 = 5 -> 5 * 8 * 2 * 3 = 240 cases.
    expect(readiness.status).toBe("prepared");
    expect(readiness.totalCases).toBe(240);
    expect(readiness.missingSessions).toEqual([
      {
        app: "partner-booking-web",
        role: "referral_passenger",
        affectedCases: 48,
      },
      {
        app: "tenant-console-web",
        role: "tenant_viewer",
        affectedCases: 42, // 48 minus 6 reviewed N/A dialog cases
      },
    ]);
    expect(readiness.missingSessionAffectedCases).toBe(90);
    expect(readiness.missingRecipes).toContain(
      `${tenantScreen.id}|tenant_viewer|default`,
    );
    expect(readiness.missingRecipes).toContain(
      "partner-booking-web:/[entrySlug]/confirmed|referral_passenger|default",
    );
    expect(readiness.missingRecipes).not.toContain(
      `${tenantScreen.id}|tenant_viewer|dialog`,
    );
    expect(readiness.manual).toBe("pending");
    expect(readiness.design).toBe("unverified");
  });

  it("reports empty missingSessions when all roles are provisioned", () => {
    const inventory = multiAppInventory();
    const readiness = buildReadiness(inventory, { recipes: {} }, [], []);
    expect(readiness.totalCases).toBe(240);
    expect(readiness.missingSessions).toEqual([]);
    expect(readiness.missingSessionAffectedCases).toBe(0);
  });
});

describe("resolveCasePreflight and global-ux.spec.ts preflight behavior", () => {
  it("classifies ready, session-missing, recipe-missing, and prefers recipe-missing when both are absent", () => {
    const inventory = multiAppInventory();
    const screen = inventory.screens[0]!;
    const adminSession = makeSession(
      "tenant-console-web",
      "tenant_admin",
      new URL(tenantTarget).hostname,
    );
    const recipe = sampleRecipe(screen.source);
    const plan: Pick<Plan, "recipes"> = {
      recipes: {
        [recipeKey({ screen, role: "tenant_admin", state: "default" })]: recipe,
        [recipeKey({ screen, role: "tenant_viewer", state: "default" })]:
          recipe,
      },
    };

    expect(
      resolveCasePreflight(
        { screen, role: "tenant_admin", state: "default" },
        plan,
        [adminSession],
      ),
    ).toEqual({ kind: "ready", recipe, session: adminSession });

    expect(
      resolveCasePreflight(
        { screen, role: "tenant_viewer", state: "default" },
        plan,
        [adminSession],
      ),
    ).toEqual({ kind: "blocked", reason: "session-missing" });

    expect(
      resolveCasePreflight(
        { screen, role: "tenant_admin", state: "empty" },
        plan,
        [adminSession],
      ),
    ).toEqual({ kind: "blocked", reason: "recipe-missing" });

    expect(
      resolveCasePreflight(
        { screen, role: "tenant_viewer", state: "empty" },
        plan,
        [adminSession],
      ),
    ).toEqual({ kind: "blocked", reason: "recipe-missing" });
  });

  it("records session-missing vs recipe-missing in global-ux.spec.ts before calling gcloud or opening a browser", async () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const root = mkdtempSync(path.join(os.tmpdir(), "gux-partial-spec-"));
    try {
      const screen = {
        id: "tenant-console-web:/users",
        app: "tenant-console-web",
        route: "/users",
        source: "apps/tenant-console-web/app/users/page.tsx",
        sourceBlob: "b".repeat(40),
        sourceCommit: head,
        roles: ["tenant_admin", "tenant_viewer"],
        design: "unverified" as const,
      };
      const inventory: Inventory = {
        runtimeSha: head,
        surfaces: [
          {
            app: "tenant-console-web",
            service: "drts-dev-tenant-console-web",
            roles: ["tenant_admin", "tenant_viewer"],
            roleSource: "packages/contracts/src/iam-policy-catalog.ts",
          },
        ],
        screens: [screen],
        excluded: {},
      };
      const deployment = makeDeployment(head, [
        {
          app: "tenant-console-web",
          service: "drts-dev-tenant-console-web",
          origin: tenantTarget,
        },
      ]);
      const plan: Plan = {
        runtimeSha: head,
        approvalRef: "unit-only",
        expiresAt: "2099-01-01T00:00:00Z",
        sandboxOnly: true,
        recipes: {
          [recipeKey({ screen, role: "tenant_viewer", state: "default" })]:
            sampleRecipe(screen.source),
        },
      };
      const planFile = path.join(root, "plan.json");
      const planContent = JSON.stringify(plan, null, 2);
      writeFileSync(planFile, planContent);
      const binding = {
        harnessSha: head,
        runId: "1/1",
        planHash: hash(planContent),
      };
      const sessionsFile = path.join(root, "sessions.json");
      writeFileSync(
        sessionsFile,
        JSON.stringify([
          makeSession(
            "tenant-console-web",
            "tenant_admin",
            new URL(tenantTarget).hostname,
          ),
        ]),
      );
      const tokensFile = path.join(root, "tokens.json");
      writeFileSync(tokensFile, "{}");
      writeFileSync(
        path.join(root, "inventory.json"),
        JSON.stringify(inventory),
      );
      writeFileSync(
        path.join(root, "deployment-before.json"),
        JSON.stringify(deployment),
      );
      writeFileSync(path.join(root, "binding.json"), JSON.stringify(binding));

      vi.stubEnv("GLOBAL_UX_OUTPUT", root);
      vi.stubEnv("GLOBAL_UX_PLAN", planFile);
      vi.stubEnv("GLOBAL_UX_SESSIONS", sessionsFile);
      vi.stubEnv("GLOBAL_UX_TOKENS", tokensFile);
      vi.stubEnv("GLOBAL_UX_INVOKER_SA", "invoker@example.invalid");

      vi.resetModules();
      await import("../../../e2e/system-remediation/sr-live-global-ux-20261007/global-ux.spec");

      const gcloudSpy = vi.mocked(execFileSync);
      gcloudSpy.mockClear();
      const newContext = vi.fn();

      // Case 1: recipe present, session missing -> session-missing
      const sessionMissingId =
        "tenant-console-web:/users|tenant_viewer|default|zh-TW|1440";
      await expect(
        registeredTests.get(sessionMissingId)!({ browser: { newContext } }),
      ).rejects.toThrow("session-missing");
      const sessionMissingRow = JSON.parse(
        readFileSync(
          path.join(root, "cases", `${hash(sessionMissingId)}.json`),
          "utf8",
        ),
      ) as CaseEvidence;
      expect(sessionMissingRow.status).toBe("blocked");
      expect(sessionMissingRow.reason).toBe("session-missing");
      expect(sessionMissingRow.sessionKind).toBeUndefined();
      expect(sessionMissingRow.checks).toEqual([]);

      // Case 2: recipe missing, session missing -> recipe-missing
      const bothMissingId =
        "tenant-console-web:/users|tenant_viewer|empty|zh-TW|1440";
      await expect(
        registeredTests.get(bothMissingId)!({ browser: { newContext } }),
      ).rejects.toThrow("recipe-missing");
      const bothMissingRow = JSON.parse(
        readFileSync(
          path.join(root, "cases", `${hash(bothMissingId)}.json`),
          "utf8",
        ),
      ) as CaseEvidence;
      expect(bothMissingRow.status).toBe("blocked");
      expect(bothMissingRow.reason).toBe("recipe-missing");
      expect(bothMissingRow.sessionKind).toBeUndefined();

      // Case 3: recipe missing, session present -> recipe-missing
      const recipeMissingId =
        "tenant-console-web:/users|tenant_admin|empty|zh-TW|1440";
      await expect(
        registeredTests.get(recipeMissingId)!({ browser: { newContext } }),
      ).rejects.toThrow("recipe-missing");
      const recipeMissingRow = JSON.parse(
        readFileSync(
          path.join(root, "cases", `${hash(recipeMissingId)}.json`),
          "utf8",
        ),
      ) as CaseEvidence;
      expect(recipeMissingRow.status).toBe("blocked");
      expect(recipeMissingRow.reason).toBe("recipe-missing");
      expect(recipeMissingRow.sessionKind).toBeUndefined();

      expect(newContext).not.toHaveBeenCalled();
      expect(gcloudSpy.mock.calls.filter(([cmd]) => cmd === "gcloud")).toEqual(
        [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("buildCaseSummary and unchanged fail-closed gate", () => {
  it("breaks down blocked counts by reason while keeping total denominator fixed and gate rejecting blocked/failed/skipped/missing manual", () => {
    const inventory: Inventory = {
      runtimeSha: sha,
      surfaces: [
        {
          app: "tenant-console-web",
          service: "drts-dev-tenant-console-web",
          roles: ["tenant_admin"],
          roleSource: "packages/contracts/src/iam-policy-catalog.ts",
        },
      ],
      screens: [
        {
          id: "tenant-console-web:/users",
          app: "tenant-console-web",
          route: "/users",
          source: "apps/tenant-console-web/app/users/page.tsx",
          sourceBlob: "b".repeat(40),
          sourceCommit: sha,
          roles: ["tenant_admin"],
          design: "unverified",
        },
      ],
      excluded: {},
    };
    const binding = {
      harnessSha: "c".repeat(40),
      runId: "123/1",
      planHash: "d".repeat(64),
    };
    const e = makeCompleteEvidence(inventory, binding);
    e.rows[0]!.status = "blocked";
    e.rows[0]!.reason = "session-missing";
    e.rows[1]!.status = "blocked";
    e.rows[1]!.reason = "session-missing";
    e.rows[2]!.status = "blocked";
    e.rows[2]!.reason = "recipe-missing";
    e.rows[3]!.status = "blocked";
    e.rows[3]!.reason = "translation-source-adapter-missing";
    e.rows[4]!.status = "failed";
    e.rows[4]!.reason = "state-keyboard-recipe";
    e.rows[5]!.status = "skipped";

    const summary = buildCaseSummary(inventory, e.rows);
    expect(summary).toEqual({
      expected: 48,
      received: 48,
      statuses: {
        passed: 42,
        failed: 1,
        blocked: 4,
        skipped: 1,
        not_applicable: 0,
      },
      blockedByReason: {
        "recipe-missing": 1,
        "session-missing": 2,
        "translation-source-adapter-missing": 1,
      },
      liveAcceptance: "pending-gate",
    });
    expect(
      Object.values(summary.blockedByReason).reduce((a, b) => a + b, 0),
    ).toBe(summary.statuses.blocked);

    // Gate must still reject session-missing, recipe-missing, failed, skipped, or missing manual evidence.
    expect(() =>
      gate(inventory, e.rows, e.manual, binding, () => artifact),
    ).toThrow("case not passed");

    for (const [status, reason] of [
      ["blocked", "session-missing"],
      ["blocked", "recipe-missing"],
      ["failed", "console-and-runtime-stability"],
      ["skipped", undefined],
    ] as const) {
      const copy = makeCompleteEvidence(inventory, binding);
      copy.rows[0]!.status = status;
      if (reason) copy.rows[0]!.reason = reason;
      expect(() =>
        gate(inventory, copy.rows, copy.manual, binding, () => artifact),
      ).toThrow();
    }

    const noManual = makeCompleteEvidence(inventory, binding);
    noManual.manual.pop();
    expect(() =>
      gate(inventory, noManual.rows, noManual.manual, binding, () => artifact),
    ).toThrow("manual coverage incomplete");
  });
});
