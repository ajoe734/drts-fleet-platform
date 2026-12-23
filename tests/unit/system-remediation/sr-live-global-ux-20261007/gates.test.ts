import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  automatedChecks,
  cases,
  manualChecks,
  recipeKey,
  type CaseEvidence,
  type Deployment,
  type Inventory,
  type ManualEvidence,
  type Plan,
  type Session,
  type Applicability,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/model";
import {
  assertNonSecretBytes,
  expectedFormat,
  gate,
  isolatedHeaders,
  localRoute,
  origin,
  safeRelativePath,
  validateDeployment,
  validateInputManual,
  validatePlan,
  validateSessions,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/guards";
import {
  hash,
  inventoryAt,
  translationKeysForCase,
  translationSourceAt,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/inventory";
import {
  materializeGitInput,
  packageInput,
  scaffoldPlan,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/runner";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
const { execFileSync: realExecFileSync } =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process",
  );
afterEach(() => vi.mocked(execFileSync).mockImplementation(realExecFileSync));

// Only alter the external git source response; inventoryAt, page discovery,
// source/blob binding, and exact service comparison execute unchanged.
function alterSource(head: string, path: string, alter: (s: string) => string) {
  vi.mocked(execFileSync).mockImplementation(((
    command: string,
    args: string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ) => {
    if (
      command === "git" &&
      args[0] === "show" &&
      args[1] === `${head}:${path}`
    ) {
      let existing = "";
      try {
        existing = realExecFileSync(command, args, options);
      } catch {
        existing = "";
      }
      return alter(existing);
    }
    return realExecFileSync(command, args, options);
  }) as typeof execFileSync);
}

const sha = "a".repeat(40);
const inventory: Inventory = {
  runtimeSha: sha,
  surfaces: [
    {
      app: "tenant-console-web",
      service: "drts-dev-tenant-console-web",
      roles: ["tenant_admin"],
      roleSource: "policy.ts",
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
const artifact = Buffer.from("sandbox artifact");
function evidence() {
  const rows: CaseEvidence[] = cases(inventory).map((c) => ({
    id: c.id,
    ...binding,
    runtimeSha: sha,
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
    runtimeSha: sha,
    ...binding,
    checks: manualChecks.map((check) => ({
      check,
      status: "passed",
      tester: "authorized-tester",
      tool: "NVDA/Firefox or contrast analyser, version recorded in artifact",
      procedure: "case steps and observations",
      artifact: "manual/report.txt",
      sha256: hash(artifact),
      sourceRef: row.source,
    })),
  }));
  return { rows, manual };
}
const runGate = (e: ReturnType<typeof evidence>) =>
  gate(inventory, e.rows, e.manual, binding, () => artifact);

describe("strict evidence parser and fixed denominator", () => {
  it("retains reviewed N/A cases in the denominator and rejects unreviewed page exclusions", () => {
    const e = evidence();
    const rule: Applicability = {
      key: `${inventory.screens[0]!.id}|tenant_admin|dialog`,
      runtimeSha: sha,
      sourceBlob: inventory.screens[0]!.sourceBlob,
      decisionRef: `${inventory.screens[0]!.source}: reviewed absence of dialogs`,
      reason: "Source has no dialog interactions",
    };
    const ids = new Set(
      cases(inventory)
        .filter((c) => recipeKey(c) === rule.key)
        .map((c) => c.id),
    );
    for (const row of e.rows)
      if (ids.has(row.id)) {
        row.status = "not_applicable";
        row.reason = rule.decisionRef;
        row.checks = [];
      }
    e.manual = e.manual.filter((row) => !ids.has(row.id));
    expect(
      gate(inventory, e.rows, e.manual, binding, () => artifact, [rule]),
    ).toMatchObject({ cases: 48, applicableCases: 42, notApplicable: 6 });
    expect(() =>
      gate(inventory, e.rows, e.manual, binding, () => artifact),
    ).toThrow();
    expect(() =>
      gate(inventory, e.rows, e.manual, binding, () => artifact, [
        { ...rule, key: rule.key.replace("dialog", "default") },
      ]),
    ).toThrow("page exclusion");
  });
  it("accepts complete, bound evidence; unit fixture is not live acceptance", () =>
    expect(runGate(evidence()).cases).toBe(48));
  it.each(["failed", "blocked", "skipped", "not_applicable"] as const)(
    "rejects %s instead of shrinking denominator",
    (status) => {
      const e = evidence();
      e.rows[0]!.status = status;
      expect(() => runGate(e)).toThrow();
    },
  );
  it.each(["missing", "duplicate", "extra"])("rejects %s rows", (change) => {
    const e = evidence();
    if (change === "missing") e.rows.pop();
    else if (change === "duplicate") e.rows[1] = { ...e.rows[0]! };
    else e.rows.push({ ...e.rows[0]!, id: "unrequested" });
    expect(() => runGate(e)).toThrow();
  });
  it.each([
    "runtimeSha",
    "harnessSha",
    "planHash",
    "runId",
    "sourceBlob",
    "source",
    "role",
    "locale",
    "width",
  ])("rejects mismatched %s", (field) => {
    const e = evidence();
    (e.rows[0] as unknown as Record<string, unknown>)[field] = "wrong";
    expect(() => runGate(e)).toThrow();
  });
  it("rejects missing/duplicated measurements and console errors", () => {
    for (const mutation of [
      (r: CaseEvidence) => r.checks.pop(),
      (r: CaseEvidence) => r.checks.push("locale"),
      (r: CaseEvidence) => r.consoleErrors++,
    ]) {
      const e = evidence();
      mutation(e.rows[0]!);
      expect(() => runGate(e)).toThrow();
    }
  });
  it("requires actual screenshot bytes", () => {
    const e = evidence();
    e.rows[0]!.screenshotHash = "f".repeat(64);
    expect(() => runGate(e)).toThrow("screenshot");
  });
  it("requires every manual check with matching release, source and artifact digest", () => {
    for (const mutate of [
      (e: ReturnType<typeof evidence>) => e.manual.pop(),
      (e: ReturnType<typeof evidence>) => e.manual[0]!.checks.pop(),
      (e: ReturnType<typeof evidence>) =>
        (e.manual[0]!.runtimeSha = "f".repeat(40)),
      (e: ReturnType<typeof evidence>) =>
        (e.manual[0]!.checks[0]!.status = "blocked"),
      (e: ReturnType<typeof evidence>) =>
        (e.manual[0]!.checks[0]!.sha256 = "f".repeat(64)),
      (e: ReturnType<typeof evidence>) =>
        (e.manual[0]!.checks[0]!.sourceRef = "raw design ZIP"),
    ]) {
      const e = evidence();
      mutate(e);
      expect(() => runGate(e)).toThrow();
    }
  });
  it("preserves all locales, widths, states and roles independently of supplied recipes", () => {
    expect(new Set(cases(inventory).map((c) => c.id)).size).toBe(48);
    expect(new Set(cases(inventory).map(recipeKey)).size).toBe(8);
  });
});

describe("origin token and role boundaries", () => {
  const target = "https://tenant-project.us-central1.run.app";
  it("injects invoker token only for exact origin and strips inherited credentials on redirects", () => {
    const headers = {
      Authorization: "Bearer app-secret",
      cookie: "app-session=secret",
      "X-Goog-Iap-Jwt-Assertion": "iap-secret",
      "X-Serverless-Authorization": "stale",
      "X-Drts-Google-Id-Token": "internal-token",
    };
    expect(
      isolatedHeaders(`${target}/users`, target, "invoker", headers),
    ).toEqual({
      cookie: "app-session=secret",
      "X-Serverless-Authorization": "Bearer invoker",
    });
    for (const url of [
      "https://third-party.example/image",
      `${target}.evil.example/`,
      "https://another-project.run.app/",
    ])
      expect(isolatedHeaders(url, target, "invoker", headers)).toEqual({});
  });
  it.each([
    "http://localhost:3000",
    "https://127.0.0.1",
    "https://example.com",
    "https://host.run.app/path",
    "https://user:pass@host.run.app",
  ])("rejects origin %s", (value) => expect(() => origin(value)).toThrow());
  it.each([
    "//evil.example",
    "/\\evil.example",
    "/users/[id]",
    "/x?token=secret",
    "/x\n",
  ])("rejects unsafe route %s", (value) =>
    expect(() => localRoute(value)).toThrow(),
  );
  const deployment: Deployment = {
    project: "current-project",
    region: "us-central1",
    runtimeSha: sha,
    observedAt: new Date().toISOString(),
    services: [
      {
        app: "tenant-console-web",
        service: "drts-dev-tenant-console-web",
        origin: target,
        revisions: [
          { name: "rev-1", percent: 100, sha, image: "image@sha256:abc" },
        ],
      },
      {
        app: "api",
        service: "drts-dev-api",
        origin: "https://api-project.run.app",
        revisions: [
          { name: "api-1", percent: 100, sha, image: "api@sha256:abc" },
        ],
      },
    ],
  };
  const session: Session = {
    app: "tenant-console-web",
    role: "tenant_admin",
    kind: "authorized-isolation",
    authorizationRef: "reviewed-isolated-fixture",
    subjectAlias: "sandbox-admin",
    sandboxOnly: true,
    identity: {
      path: "/api/session",
      subjectPath: "subject",
      rolePath: "roles",
      expectedSubject: "fixture-subject",
    },
    storageState: {
      cookies: [
        {
          name: "session",
          value: "not-real",
          domain: new URL(target).hostname,
          path: "/",
          expires: -1,
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  };
  it("requires one current target and all live revisions with the same SHA", () => {
    validateDeployment(deployment, inventory, "current-project", "us-central1");
    const copy = structuredClone(deployment);
    copy.services[0]!.revisions.push({
      name: "old",
      percent: 1,
      sha: "e".repeat(40),
      image: "old",
    });
    expect(() =>
      validateDeployment(copy, inventory, "current-project", "us-central1"),
    ).toThrow();
    expect(() =>
      validateDeployment(
        deployment,
        inventory,
        "nodal-alloy-503700-s3",
        "us-central1",
      ),
    ).toThrow();
  });
  it("requires real authorized role catalog with origin-scoped cookies", () => {
    expect(validateSessions([session], deployment, inventory)).toEqual([]);
    expect(() => validateSessions([], deployment, inventory)).toThrow(
      "at least one authorized session required",
    );
    const crossOrigin = structuredClone(session);
    crossOrigin.storageState.cookies[0]!.domain = ".run.app";
    expect(() =>
      validateSessions([crossOrigin], deployment, inventory),
    ).toThrow("session cookie escaped origin");
    const demo = structuredClone(session);
    (demo as unknown as Record<string, unknown>).kind = "demo";
    expect(() => validateSessions([demo], deployment, inventory)).toThrow(
      "demo is not human/IAP identity",
    );
    const expired = structuredClone(session);
    expired.storageState.cookies[0]!.expires = 1;
    expect(() => validateSessions([expired], deployment, inventory)).toThrow(
      "expired baseline session",
    );
  });
});

describe("locale intent and source mapping", () => {
  let authoringInventory: Inventory;
  beforeAll(() => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    // The two authoring cases share one real immutable source inventory. No role/session evidence is synthesized.
    authoringInventory = inventoryAt(head);
  });
  it("uses explicit timezone across UTC midnight and preserves currency/branding Latin text", () => {
    expect(
      expectedFormat("date", "2026-10-06T18:00:00Z", "en-US", {
        timeZone: "Asia/Taipei",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    ).toBe("10/07/2026");
    expect(
      expectedFormat("money", 1234, "zh-TW", {
        style: "currency",
        currency: "TWD",
        maximumFractionDigits: 0,
      }),
    ).toContain("1,234");
    expect(() =>
      expectedFormat("date", "2026-10-07T00:00:00", "en-US", {
        timeZone: "Asia/Taipei",
      }),
    ).toThrow();
    expect(() =>
      expectedFormat("date", "2026-10-07T00:00:00Z", "en-US", {}),
    ).toThrow();
    expect(() =>
      expectedFormat("money", Number.NaN, "en-US", {
        style: "currency",
        currency: "TWD",
      }),
    ).toThrow();
  });
  it("missing recipes remain blocked, and recipes cannot substitute an unrelated page", () => {
    const plan: Plan = {
      runtimeSha: sha,
      sandboxOnly: true,
      approvalRef: "operator-reviewed",
      expiresAt: "2099-01-01T00:00:00Z",
      recipes: {},
    };
    validatePlan(plan, inventory);
    plan.recipes[recipeKey(cases(inventory)[0]!)] = {
      route: "/login",
      finalPath: "/login",
      ready: "h1",
      expectedStatus: 200,
      stateProof: {
        selector: "h1",
        source: inventory.screens[0]!.source,
        text: { "zh-TW": "登入", "en-US": "Login" },
      },
      steps: { "zh-TW": [], "en-US": [] },
      formats: { "zh-TW": [], "en-US": [] },
      noFormatsReason: "No dates or money on login",
      mask: [],
    };
    expect(() => validatePlan(plan, inventory)).toThrow("different source");
  });
  it("discovers every active page from the real commit, including client referral screens", () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const manifest = inventoryAt(head);
    expect(manifest.surfaces).toContainEqual({
      app: "passenger-app-web",
      service: "drts-dev-passenger-app-web",
      roles: ["first_party_passenger"],
      roleSource: "packages/contracts/src/passenger-app.ts",
    });
    expect(manifest.surfaces).toContainEqual({
      app: "agency-portal-web",
      service: "drts-dev-agency-portal-web",
      roles: ["agency_viewer", "agency_exporter"],
      roleSource: "packages/contracts/src/iam-policy-catalog.ts",
    });
    for (const app of ["tenant-console-web", "enterprise-dispatch-web"]) {
      const surface = manifest.surfaces.find((s) => s.app === app)!;
      expect(surface.roles).not.toContain("agency_viewer");
      expect(surface.roles).not.toContain("agency_exporter");
    }
    expect(manifest.excluded).not.toHaveProperty("passenger-app-web");
    expect(manifest.excluded).not.toHaveProperty("agency-portal-web");
    expect(manifest.excluded).toHaveProperty("passenger-web");
    expect(manifest.excluded).not.toHaveProperty("partner-booking-web");
    expect(manifest.surfaces).toContainEqual({
      app: "partner-booking-web",
      service: "drts-dev-partner-booking-web",
      roles: ["referral_passenger"],
      roleSource:
        "apps/api/src/modules/tenant-partner/tenant-partner.service.ts",
    });
    const plan = scaffoldPlan(manifest);
    expect(Object.keys(plan.recipes)).toHaveLength(34);
    expect(() => validatePlan(plan, manifest)).toThrow("missing/expired");
    validatePlan(
      {
        ...plan,
        approvalRef: "test-only-authorization",
        expiresAt: "2099-01-01T00:00:00Z",
      },
      manifest,
    );
    const files = execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", head, "apps"],
      { encoding: "utf8" },
    ).split("\n");
    const pages = files.filter(
      (file) =>
        manifest.surfaces.some((s) => file.startsWith(`apps/${s.app}/app/`)) &&
        file.endsWith("/page.tsx"),
    );
    expect(
      [
        ...new Set(
          manifest.screens
            .filter((s) => s.source.endsWith("/page.tsx"))
            .map((s) => s.source),
        ),
      ].sort(),
    ).toEqual(pages.sort());
    expect(
      manifest.screens.filter((s) => s.id.includes("?screen=")).length,
    ).toBe(14);
    const passengerPages = pages.filter((file) =>
      file.startsWith("apps/passenger-app-web/app/"),
    );
    const passengerScreens = manifest.screens.filter(
      (screen) => screen.app === "passenger-app-web",
    );
    expect(passengerPages.length).toBeGreaterThan(0);
    expect(passengerScreens.map((s) => s.source).sort()).toEqual(
      passengerPages.sort(),
    );
    expect(
      passengerScreens.every((s) => s.roles.join() === "first_party_passenger"),
    ).toBe(true);
    expect(
      cases(manifest).filter((c) => c.screen.app === "passenger-app-web"),
    ).toHaveLength(passengerPages.length * 8 * 2 * 3);
    const partnerPages = pages.filter((file) =>
      file.startsWith("apps/partner-booking-web/app/"),
    );
    const partnerScreens = manifest.screens.filter(
      (screen) => screen.app === "partner-booking-web",
    );
    expect(partnerPages.length).toBeGreaterThan(0);
    expect(partnerScreens.map((screen) => screen.source).sort()).toEqual(
      partnerPages.sort(),
    );
    expect(
      partnerScreens.every(
        (screen) => screen.roles.join() === "referral_passenger",
      ),
    ).toBe(true);
    expect(
      cases(manifest).filter(
        (item) => item.screen.app === "partner-booking-web",
      ),
    ).toHaveLength(partnerPages.length * 8 * 2 * 3);
    const partnerTranslations = translationSourceAt(
      head,
      "partner-booking-web",
    );
    expect(partnerTranslations.kind).toBe("dictionary");
    expect(partnerTranslations.locales).toEqual(["zh-TW", "en-US"]);
    expect(
      translationKeysForCase(partnerTranslations, "zh-TW").length,
    ).toBeGreaterThan(0);
    expect(
      translationKeysForCase(partnerTranslations, "en-US").length,
    ).toBeGreaterThan(0);
    const agencyPages = pages.filter((file) =>
      file.startsWith("apps/agency-portal-web/app/"),
    );
    const agencyScreens = manifest.screens.filter(
      (screen) => screen.app === "agency-portal-web",
    );
    expect(agencyPages.length).toBeGreaterThan(0);
    expect(agencyScreens.map((s) => s.source).sort()).toEqual(
      agencyPages.sort(),
    );
    expect(
      agencyScreens.every(
        (s) => s.roles.join() === "agency_viewer,agency_exporter",
      ),
    ).toBe(true);
    expect(
      cases(manifest).filter((c) => c.screen.app === "agency-portal-web"),
    ).toHaveLength(agencyPages.length * 2 * 8 * 2 * 3);
    expect(
      manifest.screens.every(
        (s) =>
          s.sourceCommit === head &&
          /^[a-f0-9]{40}$/.test(s.sourceBlob) &&
          s.design === "unverified",
      ),
    ).toBe(true);
    // Full git page/blob discovery can exceed the default 5s on a busy VM.
    // Keep all pages and checks; bound only this complete inventory probe.
  }, 30_000);
  it("retains the historical Partner exclusion when the requested deployment source does not activate it", () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const active = inventoryAt(head);
    alterSource(head, ".github/workflows/deploy-dev.yml", (source) =>
      source.replace(
        /^.*assert_exact_active_service partner-booking-web .*$/m,
        "",
      ),
    );
    const paused = inventoryAt(head);
    expect(paused.surfaces).toEqual(
      active.surfaces.filter(
        (surface) => surface.app !== "partner-booking-web",
      ),
    );
    expect(paused.screens).toEqual(
      active.screens.filter((screen) => screen.app !== "partner-booking-web"),
    );
    expect(paused.excluded["partner-booking-web"]).toBe(
      ".github/workflows/deploy-dev.yml: paused-partner-booking-cleanup",
    );
    expect(paused.surfaces.flatMap((surface) => surface.roles)).toHaveLength(
      21,
    );
  }, 30_000);
  it.each([
    ['actorType: "referral_passenger"', 'actorType: "tenant_admin"'],
    ['realm: "partner"', 'realm: "tenant"'],
    ['roles: ["referral_passenger"]', 'roles: ["partner_user"]'],
  ])(
    "rejects drift in the requested normal Partner ingress identity %s",
    (before, after) => {
      const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      alterSource(
        head,
        "apps/api/src/modules/tenant-partner/tenant-partner.service.ts",
        (source) => {
          const start = source.indexOf("  async issuePartnerIngressHandoff(");
          const end = source.indexOf(
            "  async issueReferralEmbedHandoffArtifact(",
            start,
          );
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeGreaterThan(start);
          const method = source.slice(start, end);
          expect(method).toContain(before);
          return (
            source.slice(0, start) +
            method.replace(before, after) +
            source.slice(end)
          );
        },
      );
      expect(() => inventoryAt(head)).toThrow(
        "partner ingress identity source changed",
      );
    },
  );
  it("authors real Agency login and missing-invitation recipes without claiming runtime or authentication", () => {
    const manifest = authoringInventory;
    const plan = scaffoldPlan(manifest);
    const agencyKeys = Object.keys(plan.recipes).filter((key) =>
      key.startsWith("agency-portal-web:"),
    );
    expect(agencyKeys.sort()).toEqual(
      ["agency_exporter", "agency_viewer"]
        .flatMap((role) => [
          `agency-portal-web:/login|${role}|default`,
          `agency-portal-web:/login|${role}|error`,
          `agency-portal-web:/invite|${role}|error`,
        ])
        .sort(),
    );
    for (const role of ["agency_viewer", "agency_exporter"]) {
      const login = plan.recipes[`agency-portal-web:/login|${role}|default`]!;
      expect(login).toMatchObject({
        route: "/login",
        finalPath: "/login",
        ready: "main h1",
        expectedStatus: 200,
        stateProof: {
          selector: "main h1",
          source: "apps/agency-portal-web/app/login/page.tsx",
          text: {
            "zh-TW": "主管機關唯讀查詢",
            "en-US": "Regulatory Agency Read-Only Portal",
          },
        },
      });
      const error = plan.recipes[`agency-portal-web:/login|${role}|error`]!;
      expect(error).toMatchObject({
        route: "/login?error=AUTH_STATE_MISMATCH",
        finalPath: "/login",
        stateProof: {
          selector: 'main [role="alert"]',
          text: {
            "zh-TW": "登入狀態不符，請重新登入。",
            "en-US": "Authentication state mismatch. Please sign in again.",
          },
        },
      });
      const invite = plan.recipes[`agency-portal-web:/invite|${role}|error`]!;
      expect(invite).toMatchObject({
        route: "/invite",
        finalPath: "/invite",
        stateProof: {
          selector: 'main [role="alert"]',
          source: "apps/agency-portal-web/app/invite/page.tsx",
          text: {
            "zh-TW": "邀請連結無效。請向平台管理者確認。",
            "en-US":
              "Invalid invitation link. Please contact the platform administrator.",
          },
        },
      });
      for (const recipe of [login, error, invite]) {
        for (const locale of ["zh-TW", "en-US"] as const) {
          expect(recipe.steps[locale].some((step) => step.kind === "tab")).toBe(
            true,
          );
          expect(
            recipe.steps[locale].some(
              (step) => step.kind === "press" || step.kind === "type",
            ),
          ).toBe(false);
          expect(recipe.formats[locale]).toEqual([]);
        }
        expect(recipe.noFormatsReason).toBeTruthy();
        expect(recipe.mask).toEqual([]);
      }
    }
    expect(Object.keys(plan.recipes)).toHaveLength(34);
    // Each screen-role pair needs eight UI states, two locales and three widths.
    const expectedRecipes = manifest.screens.reduce(
      (count, screen) => count + screen.roles.length * 8,
      0,
    );
    expect(expectedRecipes).toBeGreaterThanOrEqual(4472);
    const inventoryCases = cases(manifest);
    expect(inventoryCases).toHaveLength(expectedRecipes * 2 * 3);
    const required = new Set(inventoryCases.map(recipeKey));
    expect(required.size).toBe(expectedRecipes);
    expect([...required].filter((key) => !plan.recipes[key])).toHaveLength(
      expectedRecipes - Object.keys(plan.recipes).length,
    );
    expect(plan.approvalRef).toBe("");
    expect(plan.expiresAt).toBe("1970-01-01T00:00:00Z");
    expect(() => validatePlan(plan, manifest)).toThrow("missing/expired");
    validatePlan(
      {
        ...plan,
        approvalRef: "unit-only-not-live-approval",
        expiresAt: "2099-01-01T00:00:00Z",
      },
      manifest,
    );
  });
  it("leaves Agency recipes pending when their actual source selector is absent", () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const manifest = authoringInventory;
    alterSource(head, "apps/agency-portal-web/app/login/page.tsx", (source) =>
      source.replace("<h1 ", "<h2 ").replace("</h1>", "</h2>"),
    );
    const plan = scaffoldPlan(manifest);
    expect(
      Object.keys(plan.recipes).filter((key) =>
        key.startsWith("agency-portal-web:/login|"),
      ),
    ).toEqual([]);
    expect(
      Object.keys(plan.recipes).filter((key) =>
        key.startsWith("agency-portal-web:/invite|"),
      ),
    ).toHaveLength(2);
    expect(
      Object.keys(plan.recipes).filter((key) =>
        key.startsWith("enterprise-dispatch-web:"),
      ),
    ).toHaveLength(28);
  });

  it("authors default recipes for all six static Enterprise gate pages while preserving auth-required and unapproved draft guards", () => {
    const manifest = authoringInventory;
    const plan = scaffoldPlan(manifest);
    const roles = [
      "tenant_admin",
      "tenant_ops_admin",
      "tenant_finance_admin",
      "tenant_viewer",
    ] as const;
    const newGates = [
      {
        kind: "suspended",
        route: "/suspended",
        text: {
          "zh-TW": "目前沒有使用權限",
          "en-US": "Access is not available right now",
        },
      },
      {
        kind: "approval-pending",
        route: "/approval-pending",
        text: {
          "zh-TW": "申請已送出，等待審批",
          "en-US": "Request submitted, waiting for approval",
        },
      },
      {
        kind: "approval-rejected",
        route: "/approval-rejected",
        text: {
          "zh-TW": "審批未通過",
          "en-US": "Approval rejected",
        },
      },
      {
        kind: "quota-blocked",
        route: "/quota-blocked",
        text: {
          "zh-TW": "額度或政策限制",
          "en-US": "Quota or policy restriction",
        },
      },
      {
        kind: "no-supply",
        route: "/no-supply",
        text: {
          "zh-TW": "目前無法派車",
          "en-US": "No dispatch available right now",
        },
      },
      {
        kind: "degraded",
        route: "/degraded",
        text: {
          "zh-TW": "服務暫時降級",
          "en-US": "Service is temporarily degraded",
        },
      },
    ] as const;
    const allRoutes = ["/auth-required", ...newGates.map((g) => g.route)];
    const enterpriseKeys = Object.keys(plan.recipes).filter((key) =>
      key.startsWith("enterprise-dispatch-web:"),
    );
    expect(enterpriseKeys.sort()).toEqual(
      allRoutes
        .flatMap((route) =>
          roles.map(
            (role) => `enterprise-dispatch-web:${route}|${role}|default`,
          ),
        )
        .sort(),
    );
    for (const role of roles) {
      expect(
        plan.recipes[`enterprise-dispatch-web:/auth-required|${role}|default`],
      ).toEqual({
        route: "/auth-required",
        finalPath: "/auth-required",
        ready: "h1",
        expectedStatus: 200,
        stateProof: {
          selector: "h1",
          text: {
            "zh-TW": "需要重新登入",
            "en-US": "Sign-in required again",
          },
          source: "apps/enterprise-dispatch-web/app/auth-required/page.tsx",
        },
        steps: { "zh-TW": [], "en-US": [] },
        formats: { "zh-TW": [], "en-US": [] },
        noFormatsReason:
          "EnterpriseGatePage auth-required has instructions/actions, no date or money amount; verify against frozen source during review.",
        mask: [],
      });
    }
    for (const spec of newGates) {
      for (const role of roles) {
        const recipe =
          plan.recipes[
            `enterprise-dispatch-web:${spec.route}|${role}|default`
          ]!;
        expect(recipe).toMatchObject({
          route: spec.route,
          finalPath: spec.route,
          ready: "h1",
          expectedStatus: 200,
          stateProof: {
            selector: "h1",
            text: spec.text,
            source: `apps/enterprise-dispatch-web/app/${spec.kind}/page.tsx`,
          },
          steps: { "zh-TW": [], "en-US": [] },
          formats: { "zh-TW": [], "en-US": [] },
          mask: [],
        });
        expect(recipe.noFormatsReason).toMatch(/card body/i);
        expect(recipe.noFormatsReason).toMatch(/EnterpriseShell/);
        expect(recipe.noFormatsReason).toMatch(/timeZone/i);
        expect(recipe.noFormatsReason).toMatch(/unverified/i);
        expect(recipe.noFormatsReason).not.toMatch(
          /whole page has no time|entire page has no time/i,
        );
      }
    }
    expect(Object.keys(plan.recipes)).toHaveLength(34);
    expect(
      JSON.parse(
        readFileSync(
          "tests/e2e/system-remediation/sr-live-global-ux-20261007/applicability.json",
          "utf8",
        ),
      ),
    ).toEqual([]);
    expect(plan.approvalRef).toBe("");
    expect(plan.expiresAt).toBe("1970-01-01T00:00:00Z");
    expect(plan.sandboxOnly).toBe(true);
    expect(() => validatePlan(plan, manifest)).toThrow("missing/expired");
    validatePlan(
      {
        ...plan,
        approvalRef: "unit-only-not-live-approval",
        expiresAt: "2099-01-01T00:00:00Z",
      },
      manifest,
    );
  });

  it("skips only the mismatched Enterprise gate screen on runtime SHA drift and preserves auth-required source checks", () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const manifest = authoringInventory;
    const driftCases = [
      {
        skippedRoute: "/suspended",
        file: "apps/enterprise-dispatch-web/app/suspended/page.tsx",
        alter: (source: string) =>
          source.replace('kind="suspended"', 'kind="degraded"'),
      },
      {
        skippedRoute: "/quota-blocked",
        file: "apps/enterprise-dispatch-web/lib/enterprise-route-config.ts",
        alter: (source: string) =>
          source.replace(
            't("gate.quotaBlocked.title"',
            't("gate.degraded.title"',
          ),
      },
      {
        skippedRoute: "/no-supply",
        file: "apps/enterprise-dispatch-web/lib/translations.ts",
        alter: (source: string) =>
          source.replace(
            '"gate.noSupply.title": "目前無法派車"',
            '"gate.noSupply.title": "暫停派車"',
          ),
      },
      {
        skippedRoute: "/degraded",
        file: "apps/enterprise-dispatch-web/lib/translations.ts",
        alter: (source: string) =>
          source.replace(
            '"gate.degraded.title": "Service is temporarily degraded"',
            '"gate.degraded.title": "Service degraded"',
          ),
      },
    ] as const;

    for (const drift of driftCases) {
      alterSource(head, drift.file, drift.alter);
      const plan = scaffoldPlan(manifest);
      const keys = Object.keys(plan.recipes);
      expect(
        keys.filter((key) =>
          key.startsWith(`enterprise-dispatch-web:${drift.skippedRoute}|`),
        ),
      ).toEqual([]);
      expect(
        keys.filter((key) => key.startsWith("enterprise-dispatch-web:")),
      ).toHaveLength(24);
      expect(
        keys.filter((key) => key.startsWith("agency-portal-web:")),
      ).toHaveLength(6);
      expect(keys).toHaveLength(30);
    }

    alterSource(
      head,
      "apps/enterprise-dispatch-web/lib/translations.ts",
      (source) =>
        source.replace(
          '"gate.authRequired.title": "需要重新登入"',
          '"gate.authRequired.title": "請登入"',
        ),
    );
    expect(() => scaffoldPlan(manifest)).toThrow(
      "example source strings changed",
    );
  });

  it("binds tenant role discovery to the requested catalog SHA and rejects Fleet/Agency roles", () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const policy = "packages/contracts/src/iam-policy-catalog.ts";
    const manifest = inventoryAt(head);
    const expected = [
      "tenant_admin",
      "tenant_ops_admin",
      "tenant_finance_admin",
      "tenant_viewer",
    ];
    for (const app of ["tenant-console-web", "enterprise-dispatch-web"]) {
      const roles = manifest.surfaces.find(
        (surface) => surface.app === app,
      )!.roles;
      expect(roles).toEqual(expected);
      expect(roles).not.toContain("fleet_partner_admin");
      expect(roles).not.toContain("agency_viewer");
      expect(
        manifest.surfaces.find((surface) => surface.app === app)!.roleSource,
      ).toBe(policy);
      expect(
        manifest.screens
          .filter((screen) => screen.app === app)
          .every(
            (screen) =>
              screen.sourceCommit === head &&
              /^[a-f0-9]{40}$/.test(screen.sourceBlob),
          ),
      ).toBe(true);
    }
    alterSource(head, policy, (source) =>
      source.replace('roleCode: "tenant_viewer"', 'roleCode: "tenant_auditor"'),
    );
    const altered = inventoryAt(head);
    for (const app of ["tenant-console-web", "enterprise-dispatch-web"])
      expect(altered.surfaces.find((s) => s.app === app)!.roles).toEqual(
        expected.map((role) =>
          role === "tenant_viewer" ? "tenant_auditor" : role,
        ),
      );
  }, 30_000);
  it("fails closed when the historical tenant declaration is malformed or crosses realms", () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const policy = "packages/contracts/src/iam-policy-catalog.ts";
    for (const alter of [
      (source: string) =>
        source.replace(
          "IAM_TENANT_ROLE_POLICY_DEFINITIONS",
          "IAM_LOST_TENANT_ROLES",
        ),
      (source: string) =>
        source.replace('roleCode: "tenant_viewer"', 'roleCode: "tenant_admin"'),
      (source: string) =>
        source.replace(
          'roleCode: "tenant_viewer",\n      roleFamily: "tenant"',
          'roleCode: "tenant_viewer",\n      roleFamily: "partner"',
        ),
      (source: string) =>
        source.replace('roleCode: "tenant_viewer"', "roleCode: unknownRole"),
      (source: string) =>
        source.replace(
          'roleCode: "tenant_viewer",',
          'roleCode: "tenant_viewer",,',
        ),
    ]) {
      alterSource(head, policy, alter);
      expect(() => inventoryAt(head)).toThrow("tenant role source changed");
    }
  });
  it.each(["passenger-app-web", "tenant-console-web", "agency-portal-web"])(
    "rejects missing active surface %s without shrinking the page denominator",
    (app) => {
      const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      alterSource(head, ".github/workflows/deploy-dev.yml", (source) =>
        source.replace(
          new RegExp(`^.*assert_exact_active_service ${app} .*$`, "m"),
          "",
        ),
      );
      expect(() => inventoryAt(head)).toThrow(
        "deployment active surface inventory changed",
      );
    },
  );
  it.each([
    "rogue-web",
    "passenger-web",
    "partner-booking-web",
    "passenger-app-web",
    "agency-portal-web",
  ])("rejects extra or duplicated active surface %s", (app) => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    alterSource(
      head,
      ".github/workflows/deploy-dev.yml",
      (source) =>
        `${source}\nassert_exact_active_service ${app} "$target" "drts-dev-${app}"\n`,
    );
    expect(() => inventoryAt(head)).toThrow(
      "deployment active surface inventory changed",
    );
  });
  it.each(["PASSENGER_REALM", "FIRST_PARTY_PASSENGER_ACTOR_TYPE"])(
    "rejects drift in formal passenger identity %s",
    (symbol) => {
      const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      alterSource(head, "packages/contracts/src/passenger-app.ts", (source) =>
        source.replace(
          new RegExp(`export const ${symbol} = "[^"]+";`),
          `export const ${symbol} = "legacy_passenger_role";`,
        ),
      );
      expect(() => inventoryAt(head)).toThrow(
        "passenger identity source changed",
      );
    },
  );
  it("adapts inline-zh agency translation source honestly, blocks en-US per case, and prefers a real dictionary when present", () => {
    const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const currentAgencySource = translationSourceAt(head, "agency-portal-web");
    expect(currentAgencySource).toEqual({
      app: "agency-portal-web",
      kind: "dictionary",
      source: "apps/agency-portal-web/lib/translations.ts",
      locales: ["zh-TW", "en-US"],
      keys: expect.arrayContaining(["app.title", "login.title", "shell.title"]),
    });
    expect(
      translationKeysForCase(currentAgencySource, "zh-TW").length,
    ).toBeGreaterThan(0);
    expect(translationKeysForCase(currentAgencySource, "en-US")).toEqual(
      translationKeysForCase(currentAgencySource, "zh-TW"),
    );

    vi.mocked(execFileSync).mockImplementation(((
      command: string,
      args: string[],
      options: ExecFileSyncOptionsWithStringEncoding,
    ) => {
      if (command === "git" && args[0] === "show") {
        if (args[1] === `${head}:apps/agency-portal-web/lib/translations.ts`) {
          throw new Error("missing historical agency translations.ts");
        }
        if (args[1] === `${head}:apps/agency-portal-web/app/layout.tsx`) {
          return '<html lang="zh-Hant"><body>{children}</body></html>\n';
        }
        if (args[1] === `${head}:apps/agency-portal-web/app/login/page.tsx`) {
          return "<main><h1>主管機關唯讀查詢入口</h1></main>\n";
        }
      }
      return realExecFileSync(command, args, options);
    }) as typeof execFileSync);
    const agencySource = translationSourceAt(head, "agency-portal-web");
    expect(agencySource).toEqual({
      app: "agency-portal-web",
      kind: "inline-locale",
      source: "apps/agency-portal-web/app/layout.tsx",
      locales: ["zh-TW"],
      keys: [],
      unsupportedLocaleReason: "agency-en-us-translation-source-missing",
    });
    expect(translationKeysForCase(agencySource, "zh-TW")).toEqual([]);
    expect(() => translationKeysForCase(agencySource, "en-US")).toThrow(
      "agency-en-us-translation-source-missing",
    );

    // Unsupported en-US locale records per-case blocked evidence rather than N/A or vacuous PASS.
    const e = evidence();
    const enRow = e.rows.find((row) => row.locale === "en-US")!;
    enRow.status = "blocked";
    enRow.reason = "agency-en-us-translation-source-missing";
    enRow.checks = [];
    expect(() => runGate(e)).toThrow(`case not passed: ${enRow.id}`);

    // Empty fake dictionary is rejected instead of vacuously passing.
    alterSource(
      head,
      "apps/agency-portal-web/lib/translations.ts",
      () => "export const translations = { en: {}, zh: {} } as const;\n",
    );
    const emptyDict = translationSourceAt(head, "agency-portal-web");
    expect(emptyDict).toEqual({
      app: "agency-portal-web",
      kind: "unsupported",
      source: "apps/agency-portal-web/lib/translations.ts",
      locales: [],
      keys: [],
      reason: "translation-dictionary-empty",
    });
    expect(() => translationKeysForCase(emptyDict, "zh-TW")).toThrow(
      "translation-dictionary-empty",
    );
    expect(() => translationKeysForCase(emptyDict, "en-US")).toThrow(
      "translation-dictionary-empty",
    );

    // Real bilingual dictionary is preferred once provided.
    alterSource(
      head,
      "apps/agency-portal-web/lib/translations.ts",
      () =>
        'const en = { "agency.login.title": "Agency Portal" };\nconst zh = { "agency.login.title": "主管機關唯讀查詢" };\nexport const translations = { en, zh } as const;\n',
    );
    const realDict = translationSourceAt(head, "agency-portal-web");
    expect(realDict).toEqual({
      app: "agency-portal-web",
      kind: "dictionary",
      source: "apps/agency-portal-web/lib/translations.ts",
      locales: ["zh-TW", "en-US"],
      keys: ["agency.login.title"],
    });
    expect(translationKeysForCase(realDict, "zh-TW")).toEqual([
      "agency.login.title",
    ]);
    expect(translationKeysForCase(realDict, "en-US")).toEqual([
      "agency.login.title",
    ]);

    // Unadapted surface without translations.ts does not throw at map construction time,
    // and fails closed per case with translation-source-adapter-missing.
    const unadapted = translationSourceAt(head, "unadapted-web");
    expect(unadapted.kind).toBe("unsupported");
    expect(() => translationKeysForCase(unadapted, "zh-TW")).toThrow(
      "translation-source-adapter-missing",
    );
  });
  it("workflow never starts a local product server and keeps browser/manual gates distinct", () => {
    const workflow = readFileSync(
      ".github/workflows/live-global-ux-acceptance.yml",
      "utf8",
    );
    expect(workflow).not.toMatch(
      /pnpm dev|docker compose|next start|playwright.*--ui/,
    );
    expect(workflow).toContain("runner.ts package-input");
    expect(workflow).toContain("name: global-ux-input");
    expect(workflow).toContain("runner.ts prepare");
    expect(workflow).toContain("runner.ts gate");
    expect(workflow).toContain("pull_request:");
    expect(
      readFileSync("playwright.live-global-ux.config.ts", "utf8"),
    ).not.toMatch(/webServer\s*:/);
  });
});

describe("nonsecret global-ux-input producer and consumer contract", () => {
  function samplePlan(): Plan {
    return {
      runtimeSha: sha,
      approvalRef: "REVIEWED-PLAN-20261025",
      expiresAt: "2099-01-01T00:00:00Z",
      sandboxOnly: true,
      recipes: {
        [`${inventory.screens[0]!.id}|tenant_admin|default`]: {
          route: "/users",
          finalPath: "/users",
          ready: "h1",
          expectedStatus: 200,
          stateProof: {
            selector: "h1",
            source: inventory.screens[0]!.source,
            text: { "zh-TW": "使用者管理", "en-US": "User Management" },
          },
          steps: { "zh-TW": [], "en-US": [] },
          formats: { "zh-TW": [], "en-US": [] },
          noFormatsReason: "No date or money columns in default header probe",
          mask: [],
        },
      },
    };
  }

  function withTempDirs(
    fn: (dirs: { root: string; sourceDir: string; bundleDir: string }) => void,
  ) {
    const root = mkdtempSync(path.join(os.tmpdir(), "gux-input-"));
    const sourceDir = path.join(root, "source");
    const bundleDir = path.join(root, "bundle");
    mkdirSync(sourceDir, { recursive: true });
    try {
      fn({ root, sourceDir, bundleDir });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("packages approved plan.json, manual.json and artifacts with exact byte-hash preservation and full consumer compatibility", () => {
    withTempDirs(({ sourceDir, bundleDir }) => {
      const plan = samplePlan();
      // Deliberate custom formatting to verify byte-for-byte preservation rather than re-serialization.
      const planBytes = Buffer.from(
        `{\n  "runtimeSha": "${plan.runtimeSha}",\n  "approvalRef": "${plan.approvalRef}",\n  "expiresAt": "${plan.expiresAt}",\n  "sandboxOnly": true,\n  "recipes": ${JSON.stringify(plan.recipes, null, 4)}\n}\n\n`,
        "utf8",
      );
      const planSha256 = hash(planBytes);
      const e = evidence();
      for (const row of e.rows) row.planHash = planSha256;
      for (const m of e.manual) m.planHash = planSha256;
      const manualBytes = Buffer.from(
        JSON.stringify(e.manual, null, 2) + "\n",
        "utf8",
      );
      const manualSha256 = hash(manualBytes);
      writeFileSync(path.join(sourceDir, "plan.json"), planBytes);
      writeFileSync(path.join(sourceDir, "manual.json"), manualBytes);
      mkdirSync(path.join(sourceDir, "artifacts", "manual"), {
        recursive: true,
      });
      writeFileSync(
        path.join(sourceDir, "artifacts", "manual", "report.txt"),
        artifact,
      );

      const receipt = packageInput({
        sourceDir,
        bundleDir,
        harnessSha: binding.harnessSha,
        runtimeSha: sha,
        expectedPlanSha256: planSha256,
        inventory,
        applicability: [],
        runId: "40250000001",
      });

      expect(receipt).toEqual({
        status: "packaged-input-only",
        artifactName: "global-ux-input",
        bundleRunId: "40250000001",
        harnessSha: binding.harnessSha,
        runtimeSha: sha,
        planSha256,
        planBytes: planBytes.length,
        manualSha256,
        manualBytes: manualBytes.length,
        artifacts: [
          {
            path: "manual/report.txt",
            bytes: artifact.length,
            sha256: hash(artifact),
          },
        ],
        totalCases: 48,
        applicableCases: 48,
        configuredRecipes: 1,
        missingRecipeCount: 7,
        manualEvidenceRows: 48,
        completeManualCases: 48,
        missingManualCases: 0,
        liveAcceptance: "not-run",
      });

      expect(
        Buffer.compare(
          readFileSync(path.join(bundleDir, "plan.json")),
          planBytes,
        ),
      ).toBe(0);
      expect(
        Buffer.compare(
          readFileSync(path.join(bundleDir, "manual.json")),
          manualBytes,
        ),
      ).toBe(0);
      expect(
        Buffer.compare(
          readFileSync(
            path.join(bundleDir, "artifacts", "manual", "report.txt"),
          ),
          artifact,
        ),
      ).toBe(0);

      // Consumer contract directly reads the packaged bundle without modification.
      const consumedPlan = JSON.parse(
        readFileSync(path.join(bundleDir, "plan.json"), "utf8"),
      ) as Plan;
      validatePlan(consumedPlan, inventory);
      const consumedManual = JSON.parse(
        readFileSync(path.join(bundleDir, "manual.json"), "utf8"),
      ) as ManualEvidence[];
      const gateResult = gate(
        inventory,
        e.rows,
        consumedManual,
        { ...binding, planHash: planSha256 },
        (file) => {
          if (file === "screenshots/test.png") return artifact;
          return readFileSync(path.join(bundleDir, "artifacts", file));
        },
      );
      expect(gateResult.status).toBe("passed");
    });
  });

  it("allows partial real input without synthesizing missing recipes or manual evidence, and consumer gate still fails closed", () => {
    withTempDirs(({ sourceDir, bundleDir }) => {
      const planBytes = Buffer.from(JSON.stringify(samplePlan(), null, 2));
      const planSha256 = hash(planBytes);
      const manualBytes = Buffer.from("[]\n");
      writeFileSync(path.join(sourceDir, "plan.json"), planBytes);
      writeFileSync(path.join(sourceDir, "manual.json"), manualBytes);

      const receipt = packageInput({
        sourceDir,
        bundleDir,
        harnessSha: binding.harnessSha,
        runtimeSha: sha,
        expectedPlanSha256: planSha256,
        inventory,
        applicability: [],
      });
      expect(receipt.configuredRecipes).toBe(1);
      expect(receipt.missingRecipeCount).toBe(7);
      expect(receipt.manualEvidenceRows).toBe(0);
      expect(receipt.completeManualCases).toBe(0);
      expect(receipt.missingManualCases).toBe(48);
      expect(receipt.liveAcceptance).toBe("not-run");
      expect(readFileSync(path.join(bundleDir, "manual.json"), "utf8")).toBe(
        "[]\n",
      );

      const e = evidence();
      for (const row of e.rows) row.planHash = planSha256;
      const consumedManual = JSON.parse(
        readFileSync(path.join(bundleDir, "manual.json"), "utf8"),
      ) as ManualEvidence[];
      expect(() =>
        gate(
          inventory,
          e.rows,
          consumedManual,
          { ...binding, planHash: planSha256 },
          () => artifact,
        ),
      ).toThrow("manual coverage incomplete");
    });
  });

  it("rejects unapproved draft plans, digest/SHA mismatches, corrupt or unreferenced artifacts", () => {
    withTempDirs(({ sourceDir, bundleDir }) => {
      const draft: Plan = {
        ...samplePlan(),
        approvalRef: "",
        expiresAt: "1970-01-01T00:00:00Z",
      };
      const draftBytes = Buffer.from(JSON.stringify(draft));
      writeFileSync(path.join(sourceDir, "plan.json"), draftBytes);
      writeFileSync(path.join(sourceDir, "manual.json"), "[]");
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: hash(draftBytes),
          inventory,
          applicability: [],
        }),
      ).toThrow("reviewed sandbox plan missing/expired");

      const validBytes = Buffer.from(JSON.stringify(samplePlan()));
      const validHash = hash(validBytes);
      writeFileSync(path.join(sourceDir, "plan.json"), validBytes);
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: "0".repeat(64),
          inventory,
          applicability: [],
        }),
      ).toThrow("fixture plan digest mismatch");

      // Unreferenced artifact in artifacts/ directory is rejected.
      mkdirSync(path.join(sourceDir, "artifacts", "manual"), {
        recursive: true,
      });
      writeFileSync(
        path.join(sourceDir, "artifacts", "manual", "stray.txt"),
        "stray",
      );
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: validHash,
          inventory,
          applicability: [],
        }),
      ).toThrow("unreferenced input artifact");

      // Referenced manual artifact with mismatched sha256 is rejected.
      const e = evidence();
      const singleManual: ManualEvidence = {
        ...e.manual[0]!,
        planHash: validHash,
      };
      writeFileSync(
        path.join(sourceDir, "manual.json"),
        JSON.stringify([singleManual]),
      );
      rmSync(path.join(sourceDir, "artifacts", "manual", "stray.txt"));
      writeFileSync(
        path.join(sourceDir, "artifacts", "manual", "report.txt"),
        "tampered bytes",
      );
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: validHash,
          inventory,
          applicability: [],
        }),
      ).toThrow("manual artifact missing/corrupt");
    });
  });

  it("rejects path traversal, symlinks, unexpected layout files, and private credential material", () => {
    for (const badPath of [
      "../secret.txt",
      "/etc/passwd",
      "manual/../../secret.txt",
      ".env",
      "manual/.hidden",
      "sessions.json",
      "tokens.json",
      "manual/id_rsa",
      "manual/cert.pem",
      "manual\\report.txt",
    ]) {
      expect(() => safeRelativePath(badPath)).toThrow();
    }

    for (const secretPayload of [
      '{"storageState":{"cookies":[]}}',
      '{"X-Serverless-Authorization":"Bearer token"}',
      "Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0",
      "ya29.a0AfH6SMBx-fake-google-oauth-token",
      "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkq",
      '{"GLOBAL_UX_SESSIONS":"secret"}',
      '{"cookies":[{"name":"synthetic_fixture","value":"synthetic_not_a_credential"}]}',
      '{"sessions":[{"id":"synthetic"}]}',
      '{"tokens":["synthetic"]}',
      '{"authorization":"Basic synthetic"}',
      '{"proxy-authorization":"Basic synthetic"}',
    ]) {
      expect(() =>
        assertNonSecretBytes(Buffer.from(secretPayload), "plan.json"),
      ).toThrow("private credential material rejected");
      expect(() =>
        assertNonSecretBytes(Buffer.from(secretPayload), "artifact"),
      ).toThrow("private credential material rejected in artifact");
    }

    withTempDirs(({ root, sourceDir, bundleDir }) => {
      const planBytes = Buffer.from(JSON.stringify(samplePlan()));
      const planSha256 = hash(planBytes);
      writeFileSync(path.join(sourceDir, "plan.json"), planBytes);
      writeFileSync(path.join(sourceDir, "manual.json"), "[]");

      // Overlapping source and bundle directories rejected.
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir: sourceDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: planSha256,
          inventory,
          applicability: [],
        }),
      ).toThrow("distinct");

      // Unexpected top-level file (e.g. sessions.json) rejected.
      writeFileSync(path.join(sourceDir, "sessions.json"), "[]");
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: planSha256,
          inventory,
          applicability: [],
        }),
      ).toThrow("unexpected input bundle entry");
      rmSync(path.join(sourceDir, "sessions.json"));

      // Referenced manual/report.json artifact containing JSON sensitive keys (e.g. cookies)
      // is rejected by both validateInputManual and packageInput, while safe JSON artifacts pass.
      const cookieJarBytes = Buffer.from(
        '{"cookies":[{"name":"synthetic_fixture","value":"synthetic_not_a_credential"}]}',
        "utf8",
      );
      const cookieJarSha256 = hash(cookieJarBytes);
      const e = evidence();
      const cookieJarManual: ManualEvidence = {
        ...e.manual[0]!,
        planHash: planSha256,
        checks: e.manual[0]!.checks.map((check) => ({
          ...check,
          artifact: "manual/report.json",
          sha256: cookieJarSha256,
        })),
      };
      expect(() =>
        validateInputManual(
          [cookieJarManual],
          inventory,
          { harnessSha: binding.harnessSha, planHash: planSha256 },
          () => cookieJarBytes,
        ),
      ).toThrow("private credential material rejected in artifact");

      mkdirSync(path.join(sourceDir, "artifacts", "manual"), {
        recursive: true,
      });
      writeFileSync(
        path.join(sourceDir, "artifacts", "manual", "report.json"),
        cookieJarBytes,
      );
      writeFileSync(
        path.join(sourceDir, "manual.json"),
        JSON.stringify([cookieJarManual]),
      );
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: planSha256,
          inventory,
          applicability: [],
        }),
      ).toThrow("private credential material rejected in artifact");

      const safeReportBytes = Buffer.from(
        '{"summary":"NVDA and contrast observations","measuredRatio":7.1}\n',
        "utf8",
      );
      const safeReportSha256 = hash(safeReportBytes);
      const safeManual: ManualEvidence = {
        ...e.manual[0]!,
        planHash: planSha256,
        checks: e.manual[0]!.checks.map((check) => ({
          ...check,
          artifact: "manual/report.json",
          sha256: safeReportSha256,
        })),
      };
      expect(
        validateInputManual(
          [safeManual],
          inventory,
          { harnessSha: binding.harnessSha, planHash: planSha256 },
          () => safeReportBytes,
        ),
      ).toEqual(new Set(["manual/report.json"]));
      writeFileSync(
        path.join(sourceDir, "artifacts", "manual", "report.json"),
        safeReportBytes,
      );
      writeFileSync(
        path.join(sourceDir, "manual.json"),
        JSON.stringify([safeManual]),
      );
      const safeReceipt = packageInput({
        sourceDir,
        bundleDir,
        harnessSha: binding.harnessSha,
        runtimeSha: sha,
        expectedPlanSha256: planSha256,
        inventory,
        applicability: [],
      });
      expect(safeReceipt.artifacts).toEqual([
        {
          path: "manual/report.json",
          bytes: safeReportBytes.length,
          sha256: safeReportSha256,
        },
      ]);
      rmSync(path.join(sourceDir, "artifacts", "manual", "report.json"));
      writeFileSync(path.join(sourceDir, "manual.json"), "[]");

      // Symlink inside artifacts/ rejected.
      const outside = path.join(root, "outside.txt");
      writeFileSync(outside, "outside");
      symlinkSync(
        outside,
        path.join(sourceDir, "artifacts", "manual", "report.txt"),
      );
      expect(() =>
        packageInput({
          sourceDir,
          bundleDir,
          harnessSha: binding.harnessSha,
          runtimeSha: sha,
          expectedPlanSha256: planSha256,
          inventory,
          applicability: [],
        }),
      ).toThrow("symlinks");
    });

    const e = evidence();
    expect(() =>
      validateInputManual(
        [{ ...e.manual[0]!, runtimeSha: "f".repeat(40) }],
        inventory,
        { harnessSha: binding.harnessSha, planHash: binding.planHash },
        () => artifact,
      ),
    ).toThrow("manual release/run/plan mismatch");
  });

  it("materializes nonsecret input from a same-repository git commit and rejects git symlinks", () => {
    withTempDirs(({ root, bundleDir }) => {
      const stagingDir = path.join(root, "staging");
      const planBytes = Buffer.from(JSON.stringify(samplePlan()));
      const planSha256 = hash(planBytes);
      const manualBytes = Buffer.from("[]\n");
      const planBlob = "1".repeat(40);
      const manualBlob = "2".repeat(40);
      const inputRef = "3".repeat(40);

      vi.mocked(execFileSync).mockImplementation(((
        command: string,
        args: string[],
        options?: ExecFileSyncOptionsWithStringEncoding,
      ) => {
        if (command === "git" && args[0] === "ls-tree") {
          return (
            `100644 blob ${planBlob}\tplan.json\0` +
            `100644 blob ${manualBlob}\tmanual.json\0`
          );
        }
        if (command === "git" && args[0] === "cat-file" && args[1] === "blob") {
          if (args[2] === planBlob) return planBytes;
          if (args[2] === manualBlob) return manualBytes;
        }
        return realExecFileSync(
          command,
          args,
          options as ExecFileSyncOptionsWithStringEncoding,
        );
      }) as typeof execFileSync);

      materializeGitInput(
        inputRef,
        "tests/e2e/system-remediation/sr-live-global-ux-20261007/input",
        stagingDir,
      );
      const receipt = packageInput({
        sourceDir: stagingDir,
        bundleDir,
        harnessSha: binding.harnessSha,
        runtimeSha: sha,
        expectedPlanSha256: planSha256,
        inventory,
        applicability: [],
      });
      expect(receipt.planSha256).toBe(planSha256);

      // Git symlink entry (mode 120000) is rejected.
      vi.mocked(execFileSync).mockImplementation(((
        command: string,
        args: string[],
      ) => {
        if (command === "git" && args[0] === "ls-tree") {
          return `120000 blob ${planBlob}\tplan.json\0`;
        }
        throw new Error("unexpected git call");
      }) as typeof execFileSync);
      expect(() =>
        materializeGitInput(
          inputRef,
          "tests/e2e/system-remediation/sr-live-global-ux-20261007/input",
          stagingDir,
        ),
      ).toThrow("symlinks or submodules");
    });
  });
});
