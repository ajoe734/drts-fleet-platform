/**
 * Offline tests of the tenant_viewer login that the global UX run makes itself.
 * second-tenant-session.ts, session-bootstrap.ts and runner.ts are the real
 * ones, started as the workflow starts them. Stood in for: the API and the
 * tenant console, `gcloud`, the mailbox, and Playwright (`pnpm`). No browser and
 * no product server is started.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TENANT_SESSION_COOKIE_NAME } from "../../../../packages/tenant-auth/src/constants";
import {
  liveOrigin,
  type AskMailbox,
} from "../../../e2e/agency-portal-business/shared-dev-password-journey-live";
import {
  SECOND_TENANT_ID,
  SECOND_TENANT_MEMBER,
  SECOND_TENANT_SESSION_ENV,
  SECOND_TENANT_SPEC,
  runSecondTenantCommand,
} from "../../../e2e/shared-dev-second-tenant/second-tenant-session";
import {
  CONTROLLED_VIEWER,
  type ControlledViewerSession,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/guards";
import {
  hash,
  inventoryAt,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/inventory";
import {
  cases,
  type Deployment,
  type Inventory,
  type Plan,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/model";
import { openControlledViewer } from "../../../e2e/system-remediation/sr-live-global-ux-20261007/session-bootstrap";

// Each scenario starts several real processes.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const HARNESS =
  "tests/e2e/system-remediation/sr-live-global-ux-20261007" as const;
const HEAD = spawnSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).stdout.trim();
const OTHER_SHA = "b".repeat(40);
const PROJECT = "drts-dev-devcc-20260825";
const USER_ID = "tenant_user_11111111-2222-3333-4444-555555555555";
const MAILBOX = "journey.box@mail.drts.test";
const RECIPIENT = "journey.box+pwd-tenant@mail.drts.test";
const INVITATION = `ti_${"i".repeat(43)}`;
const INVOKER_TOKEN = "invoker-token-of-the-console";

const jwt = (claims: object) =>
  [{ alg: "HS256" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .concat("signature-part")
    .join(".");
const inHours = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600;
const VIEWER_TOKEN = jwt({ sub: USER_ID, exp: inHours(8) });

const identity = (changes: object = {}) => ({
  data: {
    active: true,
    identity: {
      actor_id: USER_ID,
      actor_type: "tenant_admin",
      realm: "tenant",
      tenant_id: SECOND_TENANT_ID,
      roles: ["tenant_viewer"],
      scopes: ["tenant:billing:read"],
      ...changes,
    },
  },
});

describe("values repeated from second-tenant-session.ts", () => {
  it("are the ones that command uses", () => {
    expect(CONTROLLED_VIEWER).toMatchObject({
      role: SECOND_TENANT_MEMBER.roleCode,
      tenantId: SECOND_TENANT_ID,
      origin: liveOrigin("tenant"),
      cookie: TENANT_SESSION_COOKIE_NAME,
      lentVariable: SECOND_TENANT_SESSION_ENV,
    });
  });
});

describe("live-global-ux-acceptance.yml", () => {
  const workflow = readFileSync(
    ".github/workflows/live-global-ux-acceptance.yml",
    "utf8",
  );
  const hosted = workflow.slice(workflow.indexOf("\n  hosted:\n"));
  const step = (name: string) => {
    const [found, ...others] = hosted
      .split(/\n(?= {6}- )/)
      .filter((text) => text.includes(`- name: ${name}\n`));
    expect(others).toEqual([]);
    return found!;
  };

  it("lends the login to this harness only and always checks that it is closed", () => {
    const lend = step(
      "Tenant console cases with a tenant_viewer login of this run",
    );
    expect(lend).toMatch(
      /exec node --import tsx tests\/e2e\/shared-dev-second-tenant\/second-tenant-session\.ts run -- \\\n\s+node --import tsx tests\/e2e\/system-remediation\/sr-live-global-ux-20261007\/session-bootstrap\.ts/,
    );
    const close = step("Make sure the tenant_viewer login is closed");
    expect(close).toContain("if: always() &&");
    expect(close).toContain("second-tenant-session.ts cleanup");
    for (const text of [lend, close])
      expect(text).toContain("EXPECTED_RUNTIME_SHA: ${{ inputs.runtime_sha }}");
    const order = [
      lend,
      close,
      step("Hosted same-release browser cases"),
      step("Strict automated plus manual evidence gate"),
    ].map((text) => hosted.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));

    // Google's tokens, minted just before, must outlive the last cleanup.
    const minutes = (text: string) =>
      Number(/timeout-minutes: (\d+)/.exec(text)![1]);
    expect(minutes(lend) + minutes(close)).toBeLessThan(60);
    const cases = Number(
      /SECOND_TENANT_TIME_LIMIT_SECONDS: "(\d+)"/.exec(lend)![1],
    );
    expect(minutes(lend) - cases / 60).toBeGreaterThanOrEqual(11);
  });

  it("shares the group of the other users of the mailbox alias and test tenant", () => {
    const group = /concurrency:\n\s+group: (\S+)\n\s+cancel-in-progress: false/;
    expect(group.exec(hosted)![1]).toBe("shared-dev-password-journey");
    expect(
      group.exec(
        readFileSync(
          ".github/workflows/shared-dev-password-journey.yml",
          "utf8",
        ),
      )![1],
    ).toBe("shared-dev-password-journey");
  });

  it("uploads neither private inputs nor anything outside the two evidence directories", () => {
    const paths = hosted
      .split(/\n(?= {6}- )/)
      .filter((text) => text.includes("actions/upload-artifact"))
      .flatMap((text) =>
        [...text.matchAll(/^\s+(\.\S+)$/gm)].map((match) => match[1]!),
      );
    expect(paths.length).toBeGreaterThan(4);
    for (const file of paths)
      expect(file).toMatch(
        /^\.artifacts\/(live-global-ux\/|shared-dev-second-tenant\/(receipt|cleanup)\.json$)/,
      );
  });

  it("accepts a missing sessions secret and never prints a malformed one", () => {
    const script = /node - <<'NODE'\n([\s\S]*?)\n\s+NODE/.exec(
      step("Materialize authorized role sessions without logging secrets"),
    )![1]!;
    const directory = mkdtempSync(path.join(tmpdir(), "gux-materialize-"));
    try {
      const materialize = (secret: string) => {
        const { status, stderr } = spawnSync(process.execPath, ["-"], {
          cwd: directory,
          input: script,
          encoding: "utf8",
          env: {
            SESSIONS: secret,
            GLOBAL_UX_SESSIONS: ".local/global-ux-private/sessions.json",
            GLOBAL_UX_ARTIFACT_ROOT: "artifacts",
          },
        });
        return { status, stderr };
      };
      const stored = () =>
        readFileSync(
          path.join(directory, ".local/global-ux-private/sessions.json"),
          "utf8",
        );
      expect(materialize("").status).toBe(0);
      expect(stored()).toBe("[]");
      expect(materialize('[{"app":"x"}]').status).toBe(0);
      expect(stored()).toBe('[{"app":"x"}]');
      const malformed = materialize('[{"value":"cookie-value"');
      expect(malformed.status).not.toBe(0);
      expect(malformed.stderr).not.toContain("cookie-value");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("openControlledViewer", () => {
  const inventory: Inventory = {
    runtimeSha: HEAD,
    surfaces: [
      {
        app: "tenant-console-web",
        service: "drts-dev-tenant-console-web",
        roles: ["tenant_viewer", "tenant_admin"],
        roleSource: "packages/contracts/src/iam-policy-catalog.ts",
      },
    ],
    screens: [],
    excluded: {},
  };
  const deploymentAt = (origin: string): Deployment => ({
    project: PROJECT,
    region: "us-central1",
    runtimeSha: HEAD,
    observedAt: "2026-12-26T00:00:00.000Z",
    services: [
      {
        app: "tenant-console-web",
        service: "drts-dev-tenant-console-web",
        origin,
        revisions: [],
      },
    ],
  });
  const open = async (
    options: {
      token?: string;
      origin?: string;
      body?: unknown;
      status?: number;
      sha?: string | null;
    } = {},
  ) => {
    const requests: { url: string; headers: Headers }[] = [];
    const sha = options.sha === undefined ? HEAD : options.sha;
    const session = openControlledViewer({
      token: options.token ?? VIEWER_TOKEN,
      invokerToken: INVOKER_TOKEN,
      approvalRef: "REVIEWED-PLAN",
      deployment: deploymentAt(options.origin ?? CONTROLLED_VIEWER.origin),
      inventory,
      fetch: async (url, init) => {
        requests.push({
          url: String(url),
          headers: new Headers(init?.headers),
        });
        return new Response(
          typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body ?? identity()),
          {
            status: options.status ?? 200,
            headers: sha === null ? {} : { "x-drts-candidate-sha": sha },
          },
        );
      },
    });
    const outcome = await session.then(
      (value) => ({ session: value, error: "" }),
      (error: Error) => ({ session: null, error: error.message }),
    );
    return { ...outcome, requests };
  };

  it("binds the session to tenant, role, subject, origin and expiry", async () => {
    const { session, requests } = await open();
    expect(session).toMatchObject({
      app: "tenant-console-web",
      role: "tenant_viewer",
      kind: "authorized-isolation",
      authorizationRef: "REVIEWED-PLAN",
      sandboxOnly: true,
      identity: {
        expectedSubject: USER_ID,
        expectedTenantId: SECOND_TENANT_ID,
      },
    });
    expect(session!.storageState.origins).toEqual([]);
    expect(session!.storageState.cookies).toEqual([
      expect.objectContaining({
        name: "drts_tenant_session",
        value: VIEWER_TOKEN,
        domain: "drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app",
        secure: true,
        httpOnly: true,
      }),
    ]);
    expect(session!.storageState.cookies[0]!.expires).toBeGreaterThan(
      Date.now() / 1000,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      `${CONTROLLED_VIEWER.origin}/api/auth/session`,
    );
    expect(requests[0]!.headers.get("cookie")).toBe(
      `drts_tenant_session=${VIEWER_TOKEN}`,
    );
    expect(requests[0]!.headers.get("x-serverless-authorization")).toBe(
      `Bearer ${INVOKER_TOKEN}`,
    );
  });

  it.each([
    ["another tenant", { body: identity({ tenant_id: "tenant-other" }) }],
    ["no tenant", { body: identity({ tenant_id: null }) }],
    ["another role", { body: identity({ roles: ["tenant_admin"] }) }],
    [
      "a second role",
      { body: identity({ roles: ["tenant_viewer", "tenant_admin"] }) },
    ],
    ["another realm", { body: identity({ realm: "agency" }) }],
    ["another subject", { body: identity({ actor_id: "tenant_user_other" }) }],
    [
      "an ended session",
      { body: { data: { ...identity().data, active: false } } },
    ],
    ["a refused session", { status: 401, body: { active: false } }],
    ["a redirect", { status: 307, body: identity() }],
    ["another release", { sha: OTHER_SHA }],
    ["no release", { sha: null }],
    ["a page instead of an answer", { body: "<html>" }],
  ])("refuses a readback with %s", async (_name, options) => {
    const { session, error, requests } = await open(options);
    expect(session).toBeNull();
    expect(error).not.toBe("");
    expect(error).not.toContain(VIEWER_TOKEN);
    expect(requests).toHaveLength(1);
  });

  it.each([
    [
      "an expired token",
      { token: jwt({ sub: USER_ID, exp: inHours(-1) }) },
      "expires before the cases can end",
    ],
    [
      "a token that ends during the cases",
      { token: jwt({ sub: USER_ID, exp: inHours(0.5) }) },
      "expires before the cases can end",
    ],
    [
      "a token without an expiry",
      { token: jwt({ sub: USER_ID }) },
      "expires before the cases can end",
    ],
    [
      "a token without a subject",
      { token: jwt({ exp: inHours(8) }) },
      "names no subject",
    ],
    ["another value", { token: "opaque" }, "not a session token"],
    [
      "a release whose console has another origin",
      { origin: "https://drts-dev-tenant-console-web-other.a.run.app" },
      "session cookie escaped origin",
    ],
  ])(
    "sends the login nowhere for %s",
    async (_name, options: Parameters<typeof open>[0], reason) => {
      const { session, error, requests } = await open(options);
      expect(session).toBeNull();
      expect(error).toContain(reason);
      expect(requests).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// The commands of the workflow
// ---------------------------------------------------------------------------

const VIEWER_SCREEN = "tenant-console-web:/users";
const CONTROLLED_CASES = 6; // one recipe, two languages, three widths
const root = mkdtempSync(path.join(tmpdir(), "gux-login-"));
const prepared = path.join(root, "prepared");
/** The prepared state cut down to one page: 27,000 files per run are slow. */
const onePage = path.join(root, "one-page");
const otherOrigin = path.join(root, "other-origin");
let inventory: Inventory;
let onePageCases: string[];

/** Answers for shared dev in the processes that the test starts. */
const PRELOAD = `
const state = JSON.parse(process.env.STAND_IN);
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const headers = { "x-drts-candidate-sha": state.sha };
  if (url.pathname === "/api/health")
    return Response.json({ candidateSha: state.sha }, { headers });
  if (url.href === state.console + "/api/auth/session")
    return Response.json(state.identity, { headers });
  throw new Error("unexpected request");
};
`;
const GCLOUD = `#!${process.execPath}
const [group, kind, , name] = process.argv.slice(2);
const sha = process.env.RUNTIME_SHA;
if (group === "auth") console.log("${INVOKER_TOKEN}");
else if (kind === "services")
  console.log(JSON.stringify({ status: {
    url: "https://" + name + (process.env.OTHER_ORIGIN ?? "-r6ykdme3wa") + "-uc.a.run.app",
    traffic: [{ revisionName: name + "-00042-abc", percent: 100 }],
  } }));
else
  console.log(JSON.stringify({ spec: { containers: [{
    image: "image@sha256:" + "1".repeat(64),
    env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }],
  }] } }));
`;
/** Stands in for Playwright: some rows, then exit, fail or wait. */
const PNPM = `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");
const out = process.env.GLOBAL_UX_OUTPUT;
const { rows, end, list } = JSON.parse(process.env.STAND_IN);
// The real Playwright reads the real spec, but only lists it: no browser.
if (list)
  fs.writeFileSync(out + "/listed", require("node:child_process").execFileSync(
    "node_modules/.bin/playwright", [...process.argv.slice(4), "--list", "--reporter=line"], { encoding: "utf8" }));
fs.writeFileSync(out + "/browser-env.json", JSON.stringify({ args: process.argv.slice(2), env: process.env }));
const { controlled } = JSON.parse(fs.readFileSync(out + "/case-selection.json"));
fs.mkdirSync(out + "/cases", { recursive: true });
for (const id of controlled.slice(0, rows))
  fs.writeFileSync(out + "/cases/" + crypto.createHash("sha256").update(id).digest("hex") + ".json", JSON.stringify({ id, status: "passed", route: "/users" }));
console.log("browser output with " + process.env.GLOBAL_UX_CONTROLLED_SESSION);
fs.writeFileSync(out + "/browser-started", "");
if (end === "wait") setInterval(() => {}, 1000);
else process.exit(end);
`;

const files = {
  plan: path.join(root, "plan.json"),
  sessions: path.join(root, "sessions.json"),
  tokens: path.join(root, "tokens.json"),
  manual: path.join(root, "manual.json"),
  bin: path.join(root, "bin"),
  preload: path.join(root, "preload.mjs"),
};

const environment = (
  directory: string,
  standIn: {
    rows?: number;
    end?: number | "wait";
    list?: boolean;
    identity?: object;
  } = {},
): Record<string, string> => ({
  PATH: `${files.bin}:${process.env.PATH}`,
  HOME: process.env.HOME ?? "",
  NODE_OPTIONS: `--import=${files.preload}`,
  STAND_IN: JSON.stringify({
    sha: HEAD,
    console: CONTROLLED_VIEWER.origin,
    identity: standIn.identity ?? identity(),
    rows: standIn.rows ?? CONTROLLED_CASES,
    end: standIn.end ?? 0,
    list: standIn.list ?? false,
  }),
  GITHUB_ACTIONS: "true",
  GITHUB_RUN_ID: "1",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_OUTPUT: path.join(directory, "step-output"),
  GLOBAL_UX_HOSTED: "authorized-shared-dev",
  HARNESS_SHA: HEAD,
  RUNTIME_SHA: HEAD,
  PLAN_SHA256: hash(readFileSync(files.plan)),
  DEV_GCP_PROJECT_ID: PROJECT,
  DEV_GCP_REGION: "us-central1",
  GLOBAL_UX_INVOKER_SA: "invoker@example.invalid",
  GLOBAL_UX_PLAN: files.plan,
  GLOBAL_UX_MANUAL: files.manual,
  GLOBAL_UX_SESSIONS: files.sessions,
  GLOBAL_UX_TOKENS: files.tokens,
  GLOBAL_UX_ARTIFACT_ROOT: directory,
  GLOBAL_UX_OUTPUT: directory,
  GLOBAL_UX_LOGIN_RECEIPTS: path.join(directory, "login"),
  EXPECTED_RUNTIME_SHA: HEAD,
  SECOND_TENANT_API_ID_TOKEN: "invoker-token-of-the-api",
  SECOND_TENANT_ADMIN_ID_TOKEN: "invoker-token-of-the-admin-site",
});

const json = <T>(directory: string, name: string): T =>
  JSON.parse(readFileSync(path.join(directory, name), "utf8")) as T;

/** One run of the harness in its own copy of the prepared state. */
class Run {
  readonly directory = mkdtempSync(path.join(root, "run-"));
  readonly printed: string[] = [];
  readonly secrets = new Set([MAILBOX, RECIPIENT, INVITATION, VIEWER_TOKEN]);
  readonly requests: string[] = [];
  /** The one member of the test tenant, as the API would list it. */
  member: Record<string, string> | null = null;
  signedIn = false;

  constructor() {
    cpSync(onePage, this.directory, { recursive: true });
  }

  private readonly api: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const route = `${init.method ?? "GET"} ${url.pathname.replace(USER_ID, ":id")}`;
    this.requests.push(route);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const answer = (data: unknown, status = 200, headers = {}) =>
      Response.json(
        { data },
        { status, headers: { "x-drts-candidate-sha": HEAD, ...headers } },
      );
    const bearer = new Headers(init.headers).get("x-drts-authorization");
    if (body.password) this.secrets.add(body.password);
    switch (route) {
      case "POST /control-plane-proxy/auth/token":
        return Response.json(
          { token: "admin-session-token", sessionId: "admin-session" },
          { headers: { "x-drts-candidate-sha": HEAD } },
        );
      case "GET /api/auth/session":
        if (bearer === "Bearer admin-session-token")
          return answer({
            active: true,
            identity: {
              realm: "platform",
              actor_type: "platform_admin",
              principal_id: "admin",
              session_id: "admin-session",
            },
          });
        return this.signedIn
          ? answer(identity().data)
          : Response.json(
              { error: { code: "JWT_INVALID" } },
              { status: 401, headers: { "x-drts-candidate-sha": HEAD } },
            );
      case "POST /api/auth/logout":
        if (bearer !== "Bearer admin-session-token") this.signedIn = false;
        return answer({ revoked: true });
      case "POST /api/identity/step-up-proofs":
        return answer({ step_up_reference: "step-up-reference-value" }, 201);
      case "GET /api/platform-admin/tenants":
        return answer({
          items: [
            {
              id: SECOND_TENANT_ID,
              code: SECOND_TENANT_SPEC.code,
              name: SECOND_TENANT_SPEC.name,
              status: "active",
            },
          ],
        });
      case "GET /api/tenant/users":
        return answer({ items: this.member ? [this.member] : [] });
      case "POST /api/tenant/users":
        this.member = {
          user_id: USER_ID,
          email: body.email,
          display_name: body.displayName,
          role_code: body.roleCode,
          status: "invited",
        };
        return answer(
          { invitation: { delivery_status: "delivered", expires_at: EXPIRY } },
          201,
        );
      case "POST /api/auth/tenant/invitation/accept-with-password":
        this.member!.status = "active";
        return answer({});
      case "POST /api/auth/tenant/password-login":
        this.signedIn = true;
        return answer({}, 200, {
          "set-cookie": `drts_tenant_session=${VIEWER_TOKEN}; Path=/; HttpOnly`,
        });
      case "POST /api/tenant/users/:id/role":
        this.member!.status = body.status;
        if (body.status === "suspended") this.signedIn = false;
        return answer({});
      default:
        throw new Error(`no stand-in for ${route}`);
    }
  };

  private readonly mailbox: AskMailbox = async (request) =>
    request.mode === "resolve"
      ? { mailbox: MAILBOX, recipients: { tenant: RECIPIENT } }
      : request.mode === "baseline"
        ? { baseline_uid: 1 }
        : {
            uid: 2,
            recipients: [RECIPIENT],
            subject: request.subject,
            link: `${CONTROLLED_VIEWER.origin}/invite?token=${INVITATION}`,
            expires_at: EXPIRY,
          };

  /** What the two login steps of the workflow start. */
  login(
    command: "run" | "cleanup",
    standIn: Parameters<typeof environment>[1] = {},
    interrupt?: AbortSignal,
  ) {
    return runSecondTenantCommand(
      command === "cleanup"
        ? ["cleanup"]
        : [
            "run",
            "--",
            process.execPath,
            "--import",
            "tsx",
            `${HARNESS}/session-bootstrap.ts`,
          ],
      environment(this.directory, standIn),
      {
        evidenceDir: path.join(this.directory, "login"),
        print: (line) => this.printed.push(line),
        ...(interrupt ? { interrupt } : {}),
        replace: {
          fetch: this.api,
          askMailbox: this.mailbox,
          describe: async (name) => ({
            spec: {
              template: {
                spec: {
                  containers: [
                    { env: [{ name: "DRTS_CANDIDATE_SHA", value: HEAD }] },
                  ],
                },
              },
            },
            status: {
              url: `https://${name}-r6ykdme3wa-uc.a.run.app`,
              latestReadyRevisionName: `${name}-00042-abc`,
              latestCreatedRevisionName: `${name}-00042-abc`,
              traffic: [{ revisionName: `${name}-00042-abc`, percent: 100 }],
            },
          }),
          killGraceMs: 500,
        },
      },
    );
  }

  /** The gate step. Returns why it refused, or null. */
  async gate(): Promise<string | null> {
    rmSync(path.join(this.directory, "failure-gate.json"), { force: true });
    const status = await runner("gate", this.directory);
    const refused = path.join(this.directory, "failure-gate.json");
    expect(status).toBe(existsSync(refused) ? 1 : 0);
    return existsSync(refused)
      ? json<{ reason: string }>(this.directory, "failure-gate.json").reason
      : null;
  }

  /** Lets the gate read past the receipts, which say that this is offline. */
  treatAsSharedDev() {
    for (const name of ["receipt.json", "cleanup.json"]) {
      const receipt = json<object>(this.directory, `login/${name}`);
      expect(receipt).toMatchObject({ evidenceClass: "offline_test" });
      writeFileSync(
        path.join(this.directory, "login", name),
        JSON.stringify({ ...receipt, evidenceClass: "shared_dev_run" }),
      );
    }
  }

  get receipt() {
    return json<Record<string, unknown>>(this.directory, "login/receipt.json");
  }
  get browserStarted() {
    return existsSync(path.join(this.directory, "browser-started"));
  }

  expectClosed(session: "revoked" | "not_opened" = "revoked") {
    expect(this.signedIn).toBe(false);
    expect(this.member?.status).toBe("suspended");
    expect(this.receipt.cleanup).toEqual({
      session,
      member: "suspended",
      adminSessions: "closed",
      confirmed: true,
    });
  }

  /** The evidence and the log, without what only the stand-ins wrote. */
  expectNoSecrets() {
    const texts = [this.printed.join("\n")];
    for (const entry of readdirSync(this.directory, { recursive: true })) {
      const name = String(entry);
      if (name.endsWith(".json") && name !== "browser-env.json")
        texts.push(readFileSync(path.join(this.directory, name), "utf8"));
    }
    for (const secret of this.secrets)
      for (const text of texts) expect(text.includes(secret)).toBe(false);
  }
}

const EXPIRY = new Date(Date.now() + 86_400_000).toISOString();

/** What a step of the workflow starts. Returns the exit code. */
const runner = (
  command: "prepare" | "gate",
  directory: string,
  extra: Record<string, string> = {},
): Promise<number | null> =>
  new Promise((resolve, reject) => {
    spawn(
      process.execPath,
      ["--import", "tsx", `${HARNESS}/runner.ts`, command],
      { env: { ...environment(directory), ...extra }, stdio: "ignore" },
    )
      .on("error", reject)
      .on("exit", resolve);
  });

describe("the workflow's own commands with stand-ins outside", () => {
  beforeAll(async () => {
    inventory = inventoryAt(HEAD);
    const screen = inventory.screens.find((s) => s.id === VIEWER_SCREEN)!;
    const recipe: Plan["recipes"][string] = {
      route: "/users",
      finalPath: "/users",
      ready: "h1",
      expectedStatus: 200,
      stateProof: {
        selector: "h1",
        text: { "zh-TW": "使用者", "en-US": "Users" },
        source: screen.source,
      },
      steps: { "zh-TW": [], "en-US": [] },
      formats: { "zh-TW": [], "en-US": [] },
      noFormatsReason: "offline test",
      mask: [],
    };
    const plan: Plan = {
      runtimeSha: HEAD,
      approvalRef: "OFFLINE-TEST-PLAN",
      expiresAt: "2099-01-01T00:00:00Z",
      sandboxOnly: true,
      recipes: {
        [`${VIEWER_SCREEN}|tenant_viewer|default`]: recipe,
        [`${VIEWER_SCREEN}|tenant_admin|default`]: recipe,
      },
    };
    writeFileSync(files.plan, JSON.stringify(plan));
    writeFileSync(files.sessions, "[]");
    writeFileSync(files.manual, "[]");
    writeFileSync(files.preload, PRELOAD);
    mkdirSync(files.bin);
    mkdirSync(prepared);
    for (const [name, source] of [
      ["gcloud", GCLOUD],
      ["pnpm", PNPM],
    ] as const) {
      writeFileSync(path.join(files.bin, name), source);
      chmodSync(path.join(files.bin, name), 0o755);
    }
    mkdirSync(otherOrigin);
    // Together, because each reads the whole source inventory.
    const [status, refused] = await Promise.all([
      runner("prepare", prepared),
      runner("prepare", otherOrigin, { OTHER_ORIGIN: "-other" }),
    ]);
    const failure = path.join(prepared, "failure-prepare.json");
    expect(existsSync(failure) ? readFileSync(failure, "utf8") : "").toBe("");
    expect([status, refused]).toEqual([0, 1]);

    mkdirSync(path.join(onePage, "cases"), { recursive: true });
    for (const name of readdirSync(prepared).filter((f) => f.endsWith(".json")))
      cpSync(path.join(prepared, name), path.join(onePage, name));
    const small = {
      ...inventory,
      screens: inventory.screens.filter((s) => s.id === VIEWER_SCREEN),
    };
    writeFileSync(path.join(onePage, "inventory.json"), JSON.stringify(small));
    onePageCases = cases(small).map((c) => c.id);
    for (const id of onePageCases) {
      const file = path.join("cases", `${hash(id)}.json`);
      if (existsSync(path.join(prepared, file)))
        cpSync(path.join(prepared, file), path.join(onePage, file));
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("prepare needs no stored session and records every case that cannot run", () => {
    const all = cases(inventory);
    const rows = readdirSync(path.join(prepared, "cases"));
    expect(rows).toHaveLength(all.length - CONTROLLED_CASES);
    expect(readFileSync(path.join(prepared, "step-output"), "utf8")).toBe(
      `controlled_cases=${CONTROLLED_CASES}\nstored_cases=0\n`,
    );
    const { controlled, stored } = json<{
      controlled: string[];
      stored: string[];
    }>(prepared, "case-selection.json");
    expect(stored).toEqual([]);
    expect(controlled).toHaveLength(CONTROLLED_CASES);
    expect(
      controlled.every((id) =>
        id.startsWith(`${VIEWER_SCREEN}|tenant_viewer|default|`),
      ),
    ).toBe(true);
    const readiness = json<{
      totalCases: number;
      missingSessions: { app: string; role: string }[];
    }>(prepared, "readiness.json");
    expect(readiness.totalCases).toBe(all.length);
    const missing = readiness.missingSessions.map((s) => `${s.app}|${s.role}`);
    expect(missing).not.toContain("tenant-console-web|tenant_viewer");
    expect(missing).toContain("tenant-console-web|tenant_admin");
    // The same role on another origin is not covered by this login.
    expect(missing).toContain("enterprise-dispatch-web|tenant_viewer");
  });

  it("prepare stops before any invitation when the console has another origin", () => {
    expect(json(otherOrigin, "failure-prepare.json")).toMatchObject({
      reason: "controlled login belongs to another origin",
    });
    // Without outputs of this step the workflow starts no login.
    expect(existsSync(path.join(otherOrigin, "step-output"))).toBe(false);
  });

  it("runs the cases with the lent login, closes it and still needs the rest", async () => {
    const run = new Run();
    expect(await run.login("run", { list: true })).toBe(0);
    run.expectClosed();
    const { controlled } = json<{ controlled: string[] }>(
      run.directory,
      "case-selection.json",
    );
    const listed = readFileSync(path.join(run.directory, "listed"), "utf8")
      .split("\n")
      .filter((line) => line.includes("›"))
      .map((line) => line.split(" › ").at(-1)!.trim());
    expect(listed.sort()).toEqual([...controlled].sort());
    const { args, env } = json<{
      args: string[];
      env: Record<string, string>;
    }>(run.directory, "browser-env.json");
    expect(args).toEqual([
      "exec",
      "playwright",
      "test",
      "-c",
      "playwright.live-global-ux.config.ts",
    ]);
    expect(env.GLOBAL_UX_CASE_SET).toBe("controlled");
    expect(env[SECOND_TENANT_SESSION_ENV]).toBeUndefined();
    expect(env.SECOND_TENANT_API_ID_TOKEN).toBeUndefined();
    expect(env.SECOND_TENANT_ADMIN_ID_TOKEN).toBeUndefined();
    const session = JSON.parse(
      env.GLOBAL_UX_CONTROLLED_SESSION!,
    ) as ControlledViewerSession;
    expect(session.identity).toMatchObject({
      expectedSubject: USER_ID,
      expectedTenantId: SECOND_TENANT_ID,
    });
    expect(session.storageState.cookies[0]!.value).toBe(VIEWER_TOKEN);
    expect(session.authorizationRef).toBe("OFFLINE-TEST-PLAN");
    expect(json(run.directory, "controlled-session.json")).toMatchObject({
      status: "identity-verified",
      tenantId: SECOND_TENANT_ID,
      subject: USER_ID,
      runtimeSha: HEAD,
      cases: CONTROLLED_CASES,
    });

    expect(await run.login("cleanup")).toBe(0);
    // An offline receipt never passes for a shared-dev one.
    expect(await run.gate()).toBe("controlled login run receipt missing");
    const summary = json<{
      expected: number;
      received: number;
      statuses: Record<string, number>;
      blockedByReason: Record<string, number>;
    }>(run.directory, "case-summary.json");
    expect(summary.expected).toBe(onePageCases.length);
    expect(summary.received).toBe(summary.expected);
    expect(summary.statuses.passed).toBe(CONTROLLED_CASES);
    expect(summary.blockedByReason).toEqual({
      "recipe-missing": onePageCases.length - CONTROLLED_CASES - 6,
      "session-missing": 6, // tenant_admin has a recipe and no session
    });

    run.treatAsSharedDev();
    expect(await run.gate()).toBe("manual coverage incomplete");
    expect(existsSync(path.join(run.directory, "acceptance.json"))).toBe(false);
    run.expectNoSecrets();
  });

  it("closes the login after a failed case and keeps the unrun ones as blocked", async () => {
    const run = new Run();
    expect(await run.login("run", { rows: 2, end: 1 })).toBe(1);
    run.expectClosed();
    expect(run.receipt.failure).toMatchObject({ code: "command_failed" });
    expect(await run.login("cleanup")).toBe(0);
    run.treatAsSharedDev();
    expect(await run.gate()).toBe(
      "controlled login command reported a failure",
    );
    const summary = json<{
      expected: number;
      received: number;
      blockedByReason: Record<string, number>;
    }>(run.directory, "case-summary.json");
    expect(summary.received).toBe(summary.expected);
    expect(
      summary.blockedByReason["controlled-session-ended-before-case"],
    ).toBe(CONTROLLED_CASES - 2);
    run.expectNoSecrets();
  });

  it("closes the login when the run is cancelled during the cases", async () => {
    const run = new Run();
    const interrupt = new AbortController();
    const ended = run.login("run", { rows: 1, end: "wait" }, interrupt.signal);
    await vi.waitFor(() => expect(run.browserStarted).toBe(true), {
      timeout: 120_000,
      interval: 100,
    });
    expect(run.signedIn).toBe(true);
    interrupt.abort();
    expect(await ended).toBe(1);
    run.expectClosed();
    expect(run.receipt.failure).toMatchObject({ code: "interrupted" });
    run.expectNoSecrets();
  });

  it("the cleanup step closes what a killed run left open", async () => {
    const run = new Run();
    run.member = {
      user_id: USER_ID,
      email: RECIPIENT,
      display_name: SECOND_TENANT_MEMBER.displayName,
      role_code: SECOND_TENANT_MEMBER.roleCode,
      status: "active",
    };
    run.signedIn = true;
    expect(await run.login("cleanup")).toBe(0);
    expect(run.member.status).toBe("suspended");
    expect(run.signedIn).toBe(false);
    // The killed run left no finished receipt, so nothing of it is accepted.
    expect(await run.gate()).toBe("controlled login run receipt missing");
    const summary = json<{
      expected: number;
      received: number;
      blockedByReason: Record<string, number>;
    }>(run.directory, "case-summary.json");
    expect(summary.received).toBe(summary.expected);
    expect(summary.blockedByReason["session-missing"]).toBe(
      6 + CONTROLLED_CASES,
    );
  });

  it("starts no browser and closes the login when the console names another tenant", async () => {
    const run = new Run();
    expect(
      await run.login("run", {
        identity: identity({ tenant_id: "tenant-other" }),
      }),
    ).toBe(1);
    expect(run.browserStarted).toBe(false);
    run.expectClosed();
    expect(
      json<{ reason: string }>(run.directory, "failure-controlled-session.json")
        .reason,
    ).toBe("identity tenant mismatch");
    run.expectNoSecrets();
  });
});
