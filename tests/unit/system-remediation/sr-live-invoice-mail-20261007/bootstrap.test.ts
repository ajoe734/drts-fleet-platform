/**
 * The real bootstrap, billing profile, cleanup and gate code against one
 * stateful stand-in API. Every address, token and password here is synthetic.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import {
  NON_ALLOWLISTED_RECIPIENT,
  SESSION_KEYS,
  captureBillingProfile,
  overrideBillingEmail,
  privateStatePath,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/invoice-fixture";
import { bootstrapInvoiceMail } from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/session-bootstrap";
import { teardownInvoiceMail } from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/session-teardown";
import { APPROVER_DISPLAY_NAME } from "../../../e2e/system-remediation/sr-live-mail-001/approval-profile";

vi.mock("@playwright/test", () => ({
  test: Object.assign(vi.fn(), {
    describe: vi.fn(),
    afterEach: vi.fn(),
    afterAll: vi.fn(),
  }),
  expect,
}));

import {
  SECOND_TENANT_ID,
  SECOND_TENANT_MEMBER,
  SECOND_TENANT_SESSION_ENV,
  SECOND_TENANT_SPEC,
  runSecondTenantCommand,
} from "../../../e2e/shared-dev-second-tenant/second-tenant-session";
import {
  evaluateDownloadResponse,
  newCrossTenantEvidence,
  readCrossTenantConfig,
  runCrossTenantCheck,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec";

const REPO = resolve(__dirname, "../../../..");
const FLOW = join(
  REPO,
  "tests/e2e/system-remediation/sr-live-invoice-mail-20261007",
);
const SHA = "a".repeat(40);
const ORIGIN = "https://drts-dev-api-r6ykdme3wa-uc.a.run.app";
const PORTAL = "https://portal.drts-unit.com";
const TENANT = "10000000-0000-0000-0000-000000000201";
const ADMIN = "10000000-0000-0000-0000-000000000901";
const OTHER_TENANT = "20000000-0000-0000-0000-000000000777";
const MAILBOX = "fake-box@drts-unit.com";
const APPROVE = "fake-box+approve@drts-unit.com";
const INVITE = "fake-box+invite@drts-unit.com";
const ORIGINAL_PROFILE = {
  invoiceTitle: "FAKE-TITLE-LTD",
  taxId: "FAKE-TAX-42",
  address: "FAKE-STREET 9",
  contactName: "FAKE-CONTACT",
  email: "fake-original@drts-unit.com",
};
/** None of these may appear in a log line, an error or an artifact. */
const PRIVATE = [
  MAILBOX,
  APPROVE,
  INVITE,
  "FAKE-TOKEN",
  "FAKE-STEP-UP",
  "FAKE-ASSERTION",
  "FAKE-FEDERATED",
  ...Object.values(ORIGINAL_PROFILE),
];

type Profile = Record<string, string | null>;
interface User {
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  roleCode: string;
  status: string;
  password?: string;
}
interface Session {
  sessionId: string;
  principalId: string;
  tenantId: string;
  roles: string[];
  status: string;
  issuedAt: number;
}
interface Fault {
  /** Matched against "METHOD path". */
  match: RegExp;
  /**
   * block: the request never arrives. drop: it is handled, the answer is lost.
   * storage: the memory changes, the database write fails (HTTP 500).
   */
  kind: "block" | "drop" | "storage";
  times: number;
}

const SCOPES: Record<string, string[]> = {
  tenant_admin: ["tenant:billing:read", "tenant:billing:write", "tenant:write"],
  tenant_ops_admin: ["tenant:write"],
  tenant_viewer: ["tenant:billing:read"],
};
const view = (user: User) => ({ ...user, password: undefined });
const reply = (data: unknown, status = 200) => ({ status, data });
const refuse = (status: number, code: string) => ({ status, code });

/** Wire format, status codes and side effects follow the deployed API. */
class FakeApi {
  readonly calls: { route: string; tenant: string | null; body: any }[] = [];
  readonly faults: Fault[] = [];
  readonly users: User[] = [];
  readonly sessions = new Map<string, Session>();
  readonly invoices: {
    invoiceId: string;
    tenantId: string;
    period: string;
    bytes: string;
  }[] = [];
  readonly deliveries = new Map<string, string>();
  readonly profile: { memory: Profile | null; stored: Profile | null } = {
    memory: null,
    stored: null,
  };
  /** Closed months in which a tenant has billable trips. */
  readonly trips: Record<string, string[]> = {
    [TENANT]: ["2026-11"],
  };
  deployedSha = SHA;
  /** How many of the next assertions another workflow has already used. */
  replays = 0;
  minutes = 0;
  private tokens = 0;

  addUser(user: Partial<User>): User {
    const created = {
      userId: `tenant_user_${randomUUID()}`,
      tenantId: TENANT,
      email: APPROVE,
      displayName: APPROVER_DISPLAY_NAME,
      roleCode: "tenant_ops_admin",
      status: "active",
      ...user,
    };
    this.users.push(created);
    return created;
  }

  addInvoice(tenantId: string, period: string, bytes = `%PDF-${period}`) {
    const invoice = {
      invoiceId: `invoice-${randomUUID()}`,
      tenantId,
      period,
      bytes,
    };
    this.invoices.push(invoice);
    return invoice;
  }

  issue(sub: string, tenantId: string, role: string, principalId = sub) {
    const claims = { sub, principalId, tenantId, roles: [role] };
    const token = `h.${Buffer.from(JSON.stringify({ ...claims, scopes: SCOPES[role] })).toString("base64url")}.FAKE-TOKEN-${++this.tokens}`;
    this.sessions.set(token, {
      sessionId: `session-${this.tokens}`,
      principalId,
      tenantId,
      roles: [role],
      status: "active",
      issuedAt: this.minutes,
    });
    return token;
  }

  /** What reading the invitation mail and accepting it does. */
  accept(userId: string, password: string) {
    const user = this.users.find((item) => item.userId === userId)!;
    if (user.status !== "invited") return false;
    Object.assign(user, { status: "active", password });
    return true;
  }

  activeSessions = () =>
    [...this.sessions.values()].filter(({ status }) => status === "active");

  private invoiceView(invoice: FakeApi["invoices"][number]) {
    const manifestHash = createHash("sha256")
      .update(invoice.bytes)
      .digest("hex");
    return {
      invoiceId: invoice.invoiceId,
      tenantId: invoice.tenantId,
      status: "issued",
      artifactUrl: `/downloads/tenant-invoice/${invoice.invoiceId}?manifest_hash=${manifestHash}&sig=FAKE-TOKEN-SIG`,
      artifactDownloadMetadata: { manifestHash },
      availableActions: [{ action: "download_artifact", enabled: true }],
    };
  }

  private profileView() {
    const profile = this.profile.memory;
    return {
      tenantId: TENANT,
      ...(profile ?? {
        invoiceTitle: `Tenant ${TENANT}`,
        email: `billing@${TENANT}.example.com`,
      }),
      updatedAt: profile ? "2026-12-01T00:00:00Z" : "2026-03-01T00:00:00Z",
    };
  }

  private route(
    route: string,
    headers: Headers,
    body: any,
    failStorage: boolean,
  ): { status: number; data?: unknown; code?: string } {
    if (route === "GET /health") return reply({ status: "ok" });
    if (route === "POST /api/auth/token") {
      if (this.replays-- > 0) return refuse(409, "WORKLOAD_ASSERTION_REPLAYED");
      const tenantId = headers.get("x-tenant-id")!;
      const actorId = headers.get("x-actor-id")!;
      if (tenantId !== TENANT || actorId !== ADMIN)
        return refuse(401, "TENANT_SESSION_SUBJECT_INVALID");
      return {
        status: 201,
        data: { token: this.issue(actorId, tenantId, "tenant_admin") },
      };
    }
    if (route === "POST /api/auth/tenant/password-login") {
      if (headers.has("authorization")) return refuse(400, "ALREADY_SIGNED_IN");
      const user = this.users.find(
        (item) => item.email === body.email && item.tenantId === body.tenantId,
      );
      if (
        !user?.password ||
        user.status !== "active" ||
        user.password !== body.password
      )
        return refuse(401, "INVALID_CREDENTIALS");
      return reply(
        {
          accessToken: this.issue(
            user.userId,
            user.tenantId,
            user.roleCode,
            // The session inventory only knows this unrelated identifier.
            `principal_${createHash("sha256").update(user.userId).digest("hex").slice(0, 32)}`,
          ),
        },
        201,
      );
    }
    const download = /^GET \/api\/downloads\/tenant-invoice\/([^/]+)$/.exec(
      route,
    );
    if (download) {
      const invoice = this.invoices.find(
        (item) => item.invoiceId === download[1],
      );
      return invoice ? reply({ pdf: invoice.bytes }) : refuse(404, "NOT_FOUND");
    }

    const token = headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const session = this.sessions.get(token);
    if (session?.status !== "active") return refuse(401, "JWT_INVALID");
    const { tenantId } = session;
    const [role] = session.roles as [string];
    if (![null, tenantId].includes(headers.get("x-tenant-id")))
      return refuse(403, "TENANT_SCOPE_MISMATCH");
    if (route === "POST /api/auth/logout") {
      session.status = "revoked";
      return reply({ revoked: true, loggedOut: true }, 201);
    }
    if (route === "GET /api/auth/session") {
      const claims = JSON.parse(
        Buffer.from(token.split(".")[1]!, "base64url").toString(),
      );
      return reply({
        active: true,
        identity: {
          realm: "tenant",
          actorType: "tenant_admin",
          actorId: claims.sub,
          tenantId,
          roles: claims.roles,
          scopes: claims.scopes,
        },
      });
    }
    if (route === "GET /api/tenant/invoices")
      return reply({
        items: this.invoices
          .filter((item) => item.tenantId === tenantId)
          .map((item) => this.invoiceView(item)),
      });

    // Everything below is for tenant administrators.
    if (role !== "tenant_admin") return refuse(403, "FORBIDDEN");
    const stepUp = (action: string) =>
      headers.get("x-drts-step-up-reference") === `FAKE-STEP-UP-${action}`;
    if (route === "POST /api/identity/step-up-proofs")
      return this.minutes - session.issuedAt > 15
        ? refuse(403, "STEP_UP_SESSION_TOO_OLD")
        : reply(
            {
              required: true,
              actionId: body.actionId,
              stepUpReference: `FAKE-STEP-UP-${body.actionId}`,
            },
            201,
          );
    if (route === "POST /api/tenant/invoices/generate") {
      const period = String(body.periodStart).slice(0, 7);
      if (body.tenantId !== tenantId || !this.trips[tenantId]?.includes(period))
        return refuse(400, "VALIDATION_ERROR");
      const invoice =
        this.invoices.find(
          (item) => item.tenantId === tenantId && item.period === period,
        ) ?? this.addInvoice(tenantId, period);
      return reply(this.invoiceView(invoice), 201);
    }
    if (route === "GET /api/tenant/billing/profile")
      return reply(this.profileView());
    if (route === "POST /api/tenant/billing/profile") {
      if (!stepUp("tenant:billing:profile:update"))
        return refuse(403, "STEP_UP_REQUIRED");
      this.profile.memory = { ...body };
      if (failStorage) return refuse(500, "INTERNAL_ERROR");
      this.profile.stored = { ...body };
      return reply(this.profileView(), 201);
    }
    if (route === "GET /api/tenant/users")
      return reply({
        items: this.users
          .filter((user) => user.tenantId === tenantId)
          .map(view),
      });
    const invite = () => {
      const deliveryId = randomUUID();
      this.deliveries.set(deliveryId, tenantId);
      return deliveryId;
    };
    if (route === "POST /api/tenant/users") {
      if (!stepUp("tenant:users:create"))
        return refuse(403, "STEP_UP_REQUIRED");
      const user = this.addUser({ ...body, tenantId, status: "invited" });
      return reply({ ...user, invitation: { deliveryId: invite() } }, 201);
    }
    const change =
      /^POST \/api\/tenant\/users\/([^/]+)\/(role|invitation\/resend)$/.exec(
        route,
      );
    if (change) {
      const user = this.users.find(
        (item) => item.userId === change[1] && item.tenantId === tenantId,
      );
      if (!user) return refuse(404, "NOT_FOUND");
      if (change[2] !== "role")
        return user.status === "invited"
          ? reply({ userId: user.userId, deliveryId: invite() }, 201)
          : refuse(409, "INVITATION_NOT_PENDING");
      if (!stepUp("tenant:users:role:update"))
        return refuse(403, "STEP_UP_REQUIRED");
      Object.assign(user, body);
      for (const [issued, item] of this.sessions)
        if (
          JSON.parse(Buffer.from(issued.split(".")[1]!, "base64url").toString())
            .sub === user.userId
        )
          item.status = "revoked";
      return reply(view(user), 201);
    }
    const receipt = /^GET \/api\/tenant\/mail-deliveries\/([^/]+)$/.exec(route);
    if (receipt && this.deliveries.get(receipt[1]!) === tenantId)
      return reply({
        deliveryId: receipt[1],
        tenantId,
        status: "sent",
        attempts: [{ outcome: "sent" }],
      });
    if (route === "GET /api/tenant/sessions")
      return reply({
        items: [...this.sessions.values()]
          .filter((item) => item.tenantId === tenantId)
          .map(({ sessionId, principalId, status }) => ({
            sessionId,
            principalId,
            status,
          })),
      });
    const revoke = /^POST \/api\/tenant\/sessions\/([^/]+)\/revoke$/.exec(
      route,
    );
    for (const item of this.sessions.values())
      if (revoke && item.sessionId === revoke[1]) {
        item.status = "revoked";
        return reply({ revoked: true }, 201);
      }
    return refuse(404, "NOT_FOUND");
  }

  readonly fetch = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(String(input));
    const route = `${init.method ?? "GET"} ${url.pathname}`;
    const headers = new Headers(init.headers);
    expect([...headers.values()]).not.toContain("undefined");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const fault = this.faults.find(
      (item) => item.times > 0 && item.match.test(route),
    );
    if (fault) fault.times--;
    if (fault?.kind === "block") throw new TypeError("FAKE-TOKEN upstream");
    this.calls.push({ route, tenant: headers.get("x-tenant-id"), body });
    const result = this.route(route, headers, body, fault?.kind === "storage");
    if (fault?.kind === "drop") throw new TypeError("FAKE-TOKEN upstream");
    const identity = { "x-drts-candidate-sha": this.deployedSha };
    const pdf = (result.data as { pdf?: string } | undefined)?.pdf;
    if (pdf)
      return new Response(pdf, {
        headers: { ...identity, "content-type": "application/pdf" },
      });
    return Response.json(
      result.code
        ? { error: { code: result.code, message: `refused ${APPROVE}` } }
        : // auth/token is the one answer without a data envelope.
          route === "POST /api/auth/token"
          ? result.data
          : deepToSnakeCase({ data: result.data }),
      { status: result.status, headers: identity },
    );
  };
}

/**
 * The real second-tenant-session.ts against stand-ins for Google, the mailbox
 * and the three sites, so that the gate judges the receipts that command really
 * writes. Its own tests cover the command against the product's code.
 */
class FakeSecondTenant {
  readonly tokens = new Map<string, "open" | "closed">();
  member: Record<string, string> | null = null;
  signInStatus = 200;
  suspends = true;
  /** What the borrowed login was, while it was lent. */
  lent: string | undefined;
  private count = 0;
  private expiresAt = "";

  private open(name: string) {
    const token = `FAKE-TOKEN-${name}.${++this.count}.x`;
    this.tokens.set(token, "open");
    return token;
  }

  private answer(route: string, body: any, token: string | undefined) {
    const invitation = () => {
      this.expiresAt = `2027-01-01T00:00:0${++this.count % 10}.000Z`;
      return { expires_at: this.expiresAt, delivery_status: "delivered" };
    };
    if (route === "GET /api/platform-admin/tenants")
      return [
        200,
        {
          items: [
            { ...SECOND_TENANT_SPEC, id: SECOND_TENANT_ID, status: "active" },
          ],
        },
      ];
    if (route === "GET /api/tenant/users")
      return [200, { items: this.member ? [this.member] : [] }];
    if (route === "POST /api/identity/step-up-proofs")
      return [201, { step_up_reference: "FAKE-STEP-UP-SECOND" }];
    if (route === "POST /api/tenant/users") {
      this.member = {
        user_id: "second-member",
        email: body.email,
        display_name: body.displayName,
        role_code: body.roleCode,
        status: "invited",
      };
      return [201, { invitation: invitation() }];
    }
    if (route === "POST /api/tenant/users/second-member/role") {
      if (body.status !== "suspended" || this.suspends)
        this.member!.status = body.status;
      return [201, {}];
    }
    if (route.endsWith("/invitation/resend")) return [201, invitation()];
    if (route.endsWith("/accept-with-password")) {
      this.member!.status = "active";
      return [200, {}];
    }
    if (route === "POST /api/auth/logout") {
      if (token) this.tokens.set(token, "closed");
      return [201, { revoked: true }];
    }
    if (route === "GET /api/auth/session") {
      if (this.tokens.get(token ?? "") !== "open") return [401, null];
      const platform = token!.includes("ADMIN");
      return [
        200,
        {
          active: true,
          identity: platform
            ? {
                principal_id: "p",
                realm: "platform",
                actor_type: "platform_admin",
              }
            : {
                realm: "tenant",
                tenant_id: SECOND_TENANT_ID,
                roles: [SECOND_TENANT_MEMBER.roleCode],
                scopes: ["tenant:billing:read"],
              },
        },
      ];
    }
    throw new Error(`Unexpected request: ${route}`);
  }

  private readonly fetch: typeof fetch = async (input, init = {}) => {
    const { pathname } = new URL(String(input));
    const headers = new Headers({ "x-drts-candidate-sha": SHA });
    const route = `${init.method ?? "GET"} ${pathname}`;
    if (route === "POST /control-plane-proxy/auth/token")
      return Response.json({ token: this.open("ADMIN") }, { headers });
    if (route === "POST /api/auth/tenant/password-login") {
      if (this.signInStatus === 200)
        headers.append(
          "set-cookie",
          `drts_tenant_session=${this.open("MEMBER")}; Path=/; HttpOnly`,
        );
      return Response.json({}, { status: this.signInStatus, headers });
    }
    const sent = new Headers(init.headers);
    const token =
      /^Bearer (.+)$/.exec(sent.get("x-drts-authorization") ?? "")?.[1] ??
      /drts_tenant_session=([^;]+)/.exec(sent.get("cookie") ?? "")?.[1];
    const [status, data] = this.answer(
      route,
      init.body ? JSON.parse(String(init.body)) : {},
      token,
    ) as [number, unknown];
    return Response.json(data ? { data } : { error: { code: "JWT_INVALID" } }, {
      status,
      headers,
    });
  };

  /** The workflow's step: `run -- <program>` or `cleanup`. */
  command(args: string[], print: (line: string) => void) {
    return runSecondTenantCommand(
      args,
      {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        DEV_GCP_REGION: "us-central1",
        EXPECTED_RUNTIME_SHA: SHA,
        SECOND_TENANT_API_ID_TOKEN: "FAKE-TOKEN-API-INVOKER",
        SECOND_TENANT_ADMIN_ID_TOKEN: "FAKE-TOKEN-ADMIN-INVOKER",
      },
      {
        print,
        replace: {
          fetch: this.fetch,
          describe: async (name) => ({
            spec: {
              template: {
                spec: {
                  containers: [
                    { env: [{ name: "DRTS_CANDIDATE_SHA", value: SHA }] },
                  ],
                },
              },
            },
            status: {
              url: `https://${name}-r6ykdme3wa-uc.a.run.app`,
              latestReadyRevisionName: "r-1",
              latestCreatedRevisionName: "r-1",
              traffic: [{ revisionName: "r-1", percent: 100 }],
            },
          }),
          askMailbox: async (request) => {
            const address = MAILBOX.replace("@", "+pwd-tenant@");
            if (request.mode === "resolve")
              return { mailbox: MAILBOX, recipients: { tenant: address } };
            if (request.mode === "baseline") return { baseline_uid: 1 };
            return {
              uid: 2,
              recipients: [address],
              subject: request.subject,
              link: "https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app/invite?token=FAKE-TOKEN-INVITATION",
              expires_at: this.expiresAt,
            };
          },
        },
      },
    );
  }
}

describe("live invoice mail preparation and cleanup", () => {
  const start = process.cwd();
  let folder: string;
  let api: FakeApi;
  let env: Record<string, string | undefined>;
  let masked: string[];
  const output: string[] = [];
  const artifacts = () =>
    join(folder, "ws/.artifacts/live-invoice-mail-acceptance");
  const secondTenantArtifacts = () =>
    join(folder, "ws/.artifacts/shared-dev-second-tenant");
  const evidence = (name: string) =>
    JSON.parse(
      readFileSync(join(artifacts(), `evidence-${name}.json`), "utf8"),
    );

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "invoice-mail-"));
    mkdirSync(join(folder, "ws"));
    mkdirSync(join(folder, "temp"));
    process.chdir(join(folder, "ws"));
    api = new FakeApi();
    masked = [];
    output.length = 0;
    env = {
      GITHUB_ACTIONS: "true",
      GITHUB_RUN_ID: "4242",
      GITHUB_ENV: join(folder, "env"),
      RUNNER_TEMP: join(folder, "temp"),
      CANDIDATE_SHA: SHA,
      DRTS_CANDIDATE_SHA: SHA,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: "true",
      DRTS_LIVE_MAIL_API_ORIGIN: ORIGIN,
      DRTS_LIVE_MAIL_ALLOWED_TARGETS: ORIGIN,
      DRTS_LIVE_MAIL_TEST_TENANT_ID: TENANT,
      DRTS_LIVE_MAIL_TENANT_ACTOR_ID: ADMIN,
      DEV_TENANT_CONSOLE_ORIGIN: PORTAL,
      DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST: `${INVITE},${APPROVE}`,
    };
    vi.stubGlobal("fetch", api.fetch);
    for (const name of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, name).mockImplementation(
        (...values) => void output.push(values.join(" ")),
      );
  });

  afterEach(() => {
    // Whatever a case did, nothing private was printed or kept as evidence.
    const kept = [artifacts(), secondTenantArtifacts()]
      .filter(existsSync)
      .flatMap((from) =>
        readdirSync(from).map((name) => readFileSync(join(from, name), "utf8")),
      );
    const invited = api.calls.filter(({ route }) =>
      api.users.some(
        (user) => user.email === INVITE && route.includes(user.userId),
      ),
    );
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.chdir(start);
    rmSync(folder, { recursive: true, force: true });
    for (const text of [...output, ...kept])
      for (const value of PRIVATE) expect(text).not.toContain(value);
    // The +invite account belongs to SR-LIVE-MAIL-001 and is never changed.
    expect(invited).toEqual([]);
    expect(
      api.calls.filter(({ body }) => JSON.stringify(body)?.includes(INVITE)),
    ).toEqual([]);
  });

  let assertionsLeft = Infinity;
  const assertions = () => ({
    next: async () => {
      if (assertionsLeft-- <= 0) throw new Error("FAKE-FEDERATED expired");
      return `FAKE-ASSERTION-${assertionsLeft}`;
    },
  });
  afterEach(() => void (assertionsLeft = Infinity));
  const wait = async () => {};
  const mailbox = {
    accepts: true,
    async observe(_config: unknown, _delivery: string, probe: any) {
      if (!mailbox.accepts) throw new Error(`no mail for ${APPROVE}`);
      return {
        acceptance: api.accept(probe.user_id, probe.acceptance_password)
          ? "accepted"
          : "denied",
      };
    },
  };
  afterEach(() => void (mailbox.accepts = true));

  const bootstrap = (changes: Record<string, string | undefined> = {}) =>
    bootstrapInvoiceMail(
      Object.assign(env, changes),
      {
        mask: (value) => void masked.push(value),
        appendEnvironment: (_path, line) => {
          const [name, value] = line.trim().split(/=(.*)/s);
          env[name!] = value;
        },
        readMailbox: () => `${MAILBOX}\n`,
        assertions,
        observeMailbox: mailbox.observe,
        wait,
        now: new Date("2026-12-25T00:00:00Z"),
      },
      false,
    );
  const primary = () => ({
    apiOrigin: ORIGIN,
    candidateSha: SHA,
    tenantId: TENANT,
    token: env[SESSION_KEYS.primary]!,
  });
  /** Not a plain hash: a guessed address could be tested against that. */
  const approveHmac = () =>
    createHmac("sha256", primary().token).update(APPROVE).digest("hex");
  /** The two profile changes the browser run makes. */
  const changeProfile = async (steps = 2) => {
    const path = privateStatePath(env, "billing-profile");
    const saved = await captureBillingProfile(primary(), path, APPROVE);
    for (const email of [NON_ALLOWLISTED_RECIPIENT, APPROVE].slice(0, steps))
      await overrideBillingEmail(primary(), path, email);
    return saved;
  };
  const teardown = () =>
    teardownInvoiceMail(env, {
      mask: (value) => void masked.push(value),
      assertions,
      wait,
    });
  const approver = () => api.users.find((user) => user.email === APPROVE);
  const expectRestored = (profile: Profile = ORIGINAL_PROFILE) => {
    expect(api.profile.stored).toEqual(profile);
    expect(api.profile.memory).toEqual(profile);
    expect(approver()).toMatchObject({ roleCode: "tenant_ops_admin" });
    expect(api.activeSessions()).toEqual([]);
    expect(evidence("teardown")).toMatchObject({
      success: true,
      failures: [],
      deployed_sha: api.deployedSha,
      billing_profile: { status: "restored" },
      approve_account: { status: "restored", role: "tenant_ops_admin" },
    });
  };
  const storeProfile = () => {
    api.profile.memory = { ...ORIGINAL_PROFILE };
    api.profile.stored = { ...ORIGINAL_PROFILE };
  };

  describe("prepares everything itself", () => {
    it("selects the invoice, makes +approve a real viewer and restores it all", async () => {
      storeProfile();
      const account = api.addUser({});
      api.addUser({ email: INVITE, displayName: "invitee", status: "invited" });
      const invite = { ...api.users[1] };
      const existing = api.addInvoice(TENANT, "2026-08");
      api.addInvoice(TENANT, "2026-09");
      await bootstrap();

      const report = evidence("bootstrap");
      expect(report).toMatchObject({
        runId: "4242",
        candidateSha: SHA,
        completed: true,
        failure: null,
        recipient_hmac: approveHmac(),
        primary_invoice: {
          tenant_id: TENANT,
          invoice_id: existing.invoiceId,
          source: "existing",
        },
        viewer: { user_id: account.userId, role: "tenant_viewer" },
      });
      expect(report.primary_invoice.tenant_invoice_ids).toHaveLength(2);
      expect(report.issued_sessions).toEqual([
        expect.objectContaining({
          exportKey: SESSION_KEYS.primary,
          observed_roles: ["tenant_admin"],
          observed_actor_id: ADMIN,
          observed_tenant_id: TENANT,
        }),
        {
          exportKey: SESSION_KEYS.readOnly,
          observed_roles: ["tenant_viewer"],
          observed_scopes: ["tenant:billing:read"],
          observed_actor_id: account.userId,
          observed_tenant_id: TENANT,
        },
      ]);
      expect(env).toMatchObject({
        DRTS_LIVE_INVOICE_MAIL_AUTHORIZED_RECIPIENT: APPROVE,
        DRTS_LIVE_INVOICE_MAIL_INVOICE_ID: existing.invoiceId,
      });
      // No other tenant is involved, and nothing about one is asked for.
      expect(
        new Set(api.calls.map(({ tenant }) => tenant).filter(Boolean)),
      ).toEqual(new Set([TENANT]));
      expect(JSON.stringify([report, Object.keys(env)])).not.toMatch(
        /second.?tenant|missing_inputs/i,
      );
      expect(account).toMatchObject({
        roleCode: "tenant_viewer",
        status: "active",
      });
      // Tokens, the one-time password and the address are masked before use.
      expect(masked).toEqual(
        expect.arrayContaining([
          MAILBOX,
          APPROVE,
          account.password,
          ...Object.values(SESSION_KEYS).map((key) => env[key]),
        ]),
      );

      expect(await changeProfile()).toEqual({ storedBefore: true });
      expect(api.profile.stored).toEqual({
        ...ORIGINAL_PROFILE,
        email: APPROVE,
      });
      await teardown();
      expectRestored();
      expect(evidence("teardown")).toMatchObject({
        billing_profile: { storedBefore: true },
        approve_account: { activeSessions: 0 },
      });
      expect(account.status).toBe("active");
      expect(api.users[1]).toEqual(invite);
    });

    it("creates the account under the shared display name when it is absent", async () => {
      await bootstrap();
      expect(approver()).toMatchObject({
        displayName: APPROVER_DISPLAY_NAME,
        roleCode: "tenant_viewer",
      });
      await teardown();
      expect(approver()).toMatchObject({ roleCode: "tenant_ops_admin" });
      expect(api.activeSessions()).toEqual([]);
    });

    it("writes the default values back when there was no stored profile", async () => {
      await bootstrap();
      expect(await changeProfile()).toEqual({ storedBefore: false });
      await teardown();
      // There is no delete API: the row stays, with what the API showed before.
      expectRestored({
        invoiceTitle: `Tenant ${TENANT}`,
        email: `billing@${TENANT}.example.com`,
      });
      expect(evidence("teardown").billing_profile).toEqual({
        status: "restored",
        storedBefore: false,
      });
    });
  });

  describe("stops before changing anything", () => {
    const writes = () =>
      api.calls
        .map(({ route }) => route)
        .filter(
          (route) =>
            route.startsWith("POST") &&
            !/auth\/token|step-up-proofs|auth\/logout/.test(route),
        );
    const fails = async (
      stage: string,
      code: string,
      changes: Parameters<typeof bootstrap>[0] = {},
    ) => {
      await expect(bootstrap(changes)).rejects.toMatchObject({ stage, code });
      expect(output).toEqual([]);
    };

    it.each([
      [{ DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: undefined }],
      [
        {
          DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: "false",
          DRTS_LIVE_MAIL_TEST_AUTHORIZED: "true",
        },
      ],
      [{ DRTS_LIVE_MAIL_API_ORIGIN: "https://elsewhere.drts-unit.com" }],
      [{ DRTS_LIVE_MAIL_TEST_TENANT_ID: OTHER_TENANT }],
      [{ DEV_TENANT_CONSOLE_ORIGIN: undefined }],
      [{ DEV_TENANT_CONSOLE_ORIGIN: "http://portal.drts-unit.com" }],
      [{ DEV_TENANT_CONSOLE_ORIGIN: `${PORTAL}/invoices` }],
      [{ GITHUB_ACTIONS: undefined }],
    ])(
      "without this card's own authorization and target: %j",
      async (change) => {
        await fails("input-validation", "stage_failed", change);
        await teardown();
        expect(api.calls).toEqual([]);
        expect(evidence("teardown")).toMatchObject({
          success: true,
          billing_profile: { status: "not_changed" },
          approve_account: { status: "not_changed" },
        });
      },
    );

    it("when another version is deployed", async () => {
      api.deployedSha = "b".repeat(40);
      await fails("candidate-preflight", "stage_failed");
      expect(api.calls.map(({ route }) => route)).toEqual(["GET /health"]);
    });

    it.each([
      ["GITHUB_ENV", "stage_failed"],
      ["RUNNER_TEMP", "private_state_folder_missing"],
    ])("when the runner has no %s", async (name, code) => {
      await fails("runner-environment", code, { [name]: undefined });
      expect(api.calls.map(({ route }) => route)).toEqual(["GET /health"]);
    });

    it.each([[INVITE], [`${MAILBOX},other.org`], [""], [undefined]])(
      "when +approve is not in the deployed allowlist: %s",
      async (allowlist) => {
        await fails("recipient", "recipient_not_allowlisted", {
          DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST: allowlist,
        });
        expect(writes()).toEqual([]);
      },
    );

    it.each([[APPROVE.toUpperCase()], [` other.org , drts-unit.com `]])(
      "but accepts the entry %s",
      async (allowlist) => {
        await bootstrap({
          DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST: allowlist,
        });
        expect(evidence("bootstrap").completed).toBe(true);
      },
    );

    it("when no identity can be asserted; one is enough for all of it", async () => {
      assertionsLeft = 0;
      await fails("primary-session/assertion-mint", "stage_failed");
      assertionsLeft = 1;
      await bootstrap();
      expect(evidence("bootstrap").completed).toBe(true);
    });

    it("when three assertions in a row were already used, but not after two", async () => {
      api.replays = 3;
      await fails("primary-session/token-exchange", "stage_failed");
      expect(api.replays).toBe(0);
      api.replays = 2;
      await bootstrap();
      expect(evidence("bootstrap").completed).toBe(true);
    });

    it("when the primary tenant has no eligible trips", async () => {
      api.trips[TENANT] = [];
      const account = api.addUser({});
      await fails("primary-invoice", "primary_invoice_no_eligible_trips");
      expect(new Set(writes())).toEqual(
        new Set(["POST /api/tenant/invoices/generate"]),
      );
      expect(account.roleCode).toBe("tenant_ops_admin");
      expect(evidence("bootstrap")).toMatchObject({
        completed: false,
        failure: {
          stage: "primary-invoice",
          code: "primary_invoice_no_eligible_trips",
        },
      });
      await teardown();
      expect(api.activeSessions()).toEqual([]);
    });

    it.each([
      ["account_not_owned", { displayName: "Real Person" }],
      ["account_unexpected_state", { roleCode: "tenant_admin" }],
      ["account_unexpected_state", { roleCode: "tenant_viewer" }],
      ["account_unexpected_state", { status: "suspended" }],
    ])(
      "when +approve is not this test's account: %s %j",
      async (code, user) => {
        const account = api.addUser(user);
        const before = { ...account };
        await fails("read-only-account", `approve_${code}`);
        await teardown();
        expect(account).toEqual(before);
        expect(evidence("teardown").approve_account.status).toBe("not_changed");
      },
    );

    it("when two accounts use the +approve address", async () => {
      api.addUser({});
      api.addUser({ email: APPROVE.toUpperCase() });
      await fails("read-only-account", "approve_account_ambiguous");
    });
  });

  describe("always cleans up", () => {
    it("after a browser run killed between the two profile changes, 40 minutes later", async () => {
      storeProfile();
      api.addUser({});
      await bootstrap();
      await changeProfile(1);
      expect(api.profile.stored!.email).toBe(NON_ALLOWLISTED_RECIPIENT);
      api.minutes = 40;
      await teardown();
      expectRestored();
    });

    it("after another version was deployed, and records that version", async () => {
      storeProfile();
      await bootstrap();
      await changeProfile();
      api.deployedSha = "b".repeat(40);
      await teardown();
      expectRestored();
      expect(evidence("teardown").deployed_sha).toBe("b".repeat(40));
    });

    it("after the invitation mail never arrived", async () => {
      storeProfile();
      const account = api.addUser({});
      mailbox.accepts = false;
      await expect(bootstrap()).rejects.toMatchObject({
        stage: "read-only-account",
        code: "viewer_invitation_not_accepted",
      });
      await teardown();
      expect(account).toMatchObject({
        roleCode: "tenant_ops_admin",
        status: "invited",
      });
      expect(evidence("teardown").approve_account.activeSessions).toBeNull();
      expect(api.activeSessions()).toEqual([]);
    });

    it("twice, without undoing the first cleanup", async () => {
      storeProfile();
      await bootstrap();
      await changeProfile();
      await teardown();
      for (const key of Object.values(SESSION_KEYS)) delete env[key];
      await teardown();
      expectRestored();
    });

    const PROFILE = /^POST \/api\/tenant\/billing\/profile$/;
    const ROLE = /^POST \/api\/tenant\/users\/[^/]+\/role$/;
    const lasting = 99;

    it.each([
      ["profile write", PROFILE, "block", "api_unreachable"],
      ["profile answer", PROFILE, "drop", "api_unreachable"],
      // The API then shows the original from memory although it stored nothing.
      ["database write", PROFILE, "storage", "billing_profile_update_failed"],
    ] as const)(
      "and fails the run when the %s keeps failing",
      async (_, match, kind, code) => {
        storeProfile();
        api.addUser({});
        await bootstrap();
        await changeProfile();
        api.faults.push({ match, kind, times: lasting });
        await expect(teardown()).rejects.toThrow(
          `Invoice mail cleanup failed; restore:billing_profile=${code}`,
        );
        expect(evidence("teardown")).toMatchObject({
          success: false,
          failures: [{ step: "restore:billing_profile", code }],
          billing_profile: { status: "failed" },
          approve_account: { status: "restored" },
        });
        if (kind !== "drop") expect(api.profile.stored!.email).toBe(APPROVE);
        expect(api.activeSessions()).toEqual([]);
      },
    );

    it("and fails the run when the account role cannot be restored", async () => {
      storeProfile();
      const account = api.addUser({});
      await bootstrap();
      await changeProfile();
      api.faults.push({ match: ROLE, kind: "block", times: lasting });
      await expect(teardown()).rejects.toThrow(
        "restore:approve_account=api_unreachable",
      );
      expect(account.roleCode).toBe("tenant_viewer");
      expect(api.profile.stored).toEqual(ORIGINAL_PROFILE);
      expect(evidence("teardown")).toMatchObject({
        success: false,
        approve_account: { status: "failed" },
      });
    });

    it.each([
      ["missing", (): void => void api.users.splice(0)],
      [
        "replaced",
        () => {
          api.users.splice(0);
          api.addUser({});
        },
      ],
    ])(
      "and fails the run when the account it found was %s",
      async (code, change) => {
        api.addUser({});
        await bootstrap();
        change();
        await expect(teardown()).rejects.toThrow(
          `restore:approve_account=approve_account_${code}`,
        );
      },
    );

    it("and fails the run when the original account state is gone", async () => {
      storeProfile();
      await bootstrap();
      await changeProfile();
      rmSync(privateStatePath(env, "approve-account"));
      await expect(teardown()).rejects.toThrow(
        "restore:approve_account=approve_original_unreadable",
      );
      expect(api.profile.stored).toEqual(ORIGINAL_PROFILE);
    });

    it("and fails the run when no cleanup session can be opened", async () => {
      storeProfile();
      await bootstrap();
      await changeProfile();
      api.faults.push({ match: /auth\/token$/, kind: "block", times: lasting });
      await expect(teardown()).rejects.toThrow(
        "restore=cleanup_session_unavailable",
      );
      expect(api.activeSessions()).toEqual([]);
      // The next run must not take the leftover address for the original.
      api.faults.length = 0;
      Object.assign(approver()!, { roleCode: "tenant_ops_admin" });
      rmSync(join(folder, "temp"), { recursive: true });
      mkdirSync(join(folder, "temp"));
      await bootstrap();
      await expect(changeProfile()).rejects.toMatchObject({
        code: "billing_profile_left_by_interrupted_run",
      });
    });

    it("and fails the run when a session is not revoked", async () => {
      await bootstrap();
      api.faults.push({ match: /auth\/logout$/, kind: "block", times: 1 });
      await expect(teardown()).rejects.toThrow(
        `logout:${SESSION_KEYS.readOnly}=session_not_revoked`,
      );
      expect(evidence("teardown").sessions).toContainEqual({
        key: SESSION_KEYS.readOnly,
        status: "failed",
      });
    });

    it("restores after any single request of the run was lost", async () => {
      const run = async (fault: Fault | null) => {
        api = new FakeApi();
        vi.stubGlobal("fetch", api.fetch);
        storeProfile();
        api.addUser({});
        for (const key of Object.values(SESSION_KEYS)) delete env[key];
        rmSync(join(folder, "temp"), { recursive: true });
        mkdirSync(join(folder, "temp"));
        if (fault) api.faults.push(fault);
        const failed = await bootstrap()
          .then(() => changeProfile())
          .then(
            () => false,
            () => true,
          );
        return { failed, requests: api.calls.map(({ route }) => route) };
      };
      const { requests } = await run(null);
      let position = 0;
      const exact = (index: number): RegExp =>
        ({ test: () => position++ === index }) as unknown as RegExp;
      expect(requests.length).toBeGreaterThan(20);
      let failures = 0;
      for (const kind of ["drop", "block"] as const)
        for (let index = 0; index < requests.length; index++) {
          position = 0;
          const { failed } = await run({ match: exact(index), kind, times: 1 });
          failures += Number(failed);
          await teardown();
          const where = `${kind} ${requests[index]} (${index})`;
          expect(api.profile.stored, where).toEqual(ORIGINAL_PROFILE);
          expect(approver(), where).toMatchObject({
            roleCode: "tenant_ops_admin",
          });
          // A token whose answer was lost before it reached us cannot be
          // revoked by name; the viewer's is covered by the inventory.
          const lostLogin =
            kind === "drop" && requests[index] === "POST /api/auth/token";
          expect(api.activeSessions(), where).toHaveLength(lostLogin ? 1 : 0);
        }
      expect(failures).toBeGreaterThan(40);
    }, 60_000);
  });

  /** What the browser run records, with the real download proof code. */
  const browserEvidence = async (report: any, storedBefore: boolean) => {
    const { invoice_id: invoiceId, manifest_hash: manifestHash } =
      report.primary_invoice;
    const primaryIds = report.primary_invoice.tenant_invoice_ids;
    const invoice = api.invoices.find((item) => item.invoiceId === invoiceId)!;
    const query = new URLSearchParams({
      manifest_hash: manifestHash,
      signed_at: "2026-12-25T10:00:00.000Z",
      expires_at: "2026-12-25T10:15:00.000Z",
      key_id: "k1",
      sig_v: "1",
      sig: "FAKE-TOKEN-SIG",
    });
    const downloadProof = await evaluateDownloadResponse(
      {
        headers: () => ({
          "content-type": "application/pdf",
          "x-drts-candidate-sha": SHA,
        }),
        body: async () => Buffer.from(invoice.bytes),
        url: () => `${PORTAL}/downloads/tenant-invoice/${invoiceId}?${query}`,
        status: () => 200,
      },
      SHA,
      manifestHash,
      invoiceId,
      TENANT,
    );
    const [refused, first, again] = [randomUUID(), randomUUID(), randomUUID()];
    const path = `/api/tenant/invoices/${invoiceId}/mail`;
    const post = (scenario: string, status: number, delivery_id?: string) => ({
      method: "POST",
      path,
      scenario,
      status,
      ...(delivery_id ? { delivery_id } : {}),
    });
    const get = (where: string, status: number, more = {}) => ({
      method: "GET",
      path: where,
      status,
      ...more,
    });
    const sent = (scenario: string, deliveryId: string, key: string) => ({
      scenario,
      deliveryId,
      idempotencyKey: key,
      status: "sent",
      attemptsCount: 1,
      acceptedAt: "2026-12-25T10:01:00Z",
      attemptOutcome: "sent",
      errorCode: null,
    });
    const received = (deliveryId: string) => ({
      matched_content: true,
      candidate_sha: SHA,
      delivery_id: deliveryId,
      rfc_message_id: `<${deliveryId}@notification.drts.invalid>`,
      body_sha256: "c".repeat(64),
    });
    return {
      status: "passed",
      candidateSha: SHA,
      headSha: SHA,
      exitCode: 0,
      unimplementedLiveSurfaces: [],
      errors: [],
      tenantId: TENANT,
      invoiceId,
      invoiceData: { tenantId: TENANT, invoiceId, manifestHash },
      recipientHmac: approveHmac(),
      billingProfile: {
        captured: true,
        stored_before: storedBefore,
        overrides: ["non_allowlisted", "approve"],
      },
      trackedResources: [{ type: "delivery", id: first }],
      mailboxEvidence: received(first),
      resendMailboxEvidence: received(again),
      downloadProof,
      durableHistoryCount: 3,
      durableDeliveries: [
        {
          scenario: "non_allowlisted",
          deliveryId: refused,
          invoiceId,
          tenantId: TENANT,
          status: "failed",
          errorCode: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
          outcome: "failed",
          acceptedAt: null,
          retryable: false,
          nextAttemptAt: null,
        },
        {
          scenario: "idempotent_retry",
          deliveryId: first,
          idempotencyKey: "k-1",
          initialAttemptsCount: 1,
          afterRetryAttemptsCount: 1,
        },
        sent("first_send", first, "k-1"),
        sent("intentional_resend", again, "k-2"),
      ],
      httpCalls: [
        get(`/api/tenant/invoices/${invoiceId}`, 200),
        post("wrong_tenant", 403),
        {
          ...post("wrong_invoice", 404),
          path: "/api/tenant/invoices/invoice-10000000-0000-0000-0000-000000000999/mail",
        },
        post("read_only", 403),
        post("non_allowlisted", 201, refused),
        get("tenant/billing/profile", 200),
        post("normal_send", 201, first),
        post("idempotent_retry", 201, first),
        post("intentional_resend", 201, again),
        get(path, 200, { scenario: "durable_get" }),
        get("artifactUrl", 200),
        get("bad_sig_api", 403),
        get("read_only_portal", 200, {
          send_disabled: true,
          selected_identity: invoiceId,
          mutation_count: 0,
          tenant_invoice_ids: primaryIds,
          download_ids: [invoiceId],
          foreign_download_count: 0,
          download_proof: downloadProof,
        }),
      ],
    };
  };
  /** The other tenant's page, as its real product page answers without invoices. */
  const crossTenantEvidence = async (lent: string) => {
    const path = (url: string) => new URL(url).pathname;
    const answers: Record<string, [number, object]> = {
      "/api/auth/session": [
        200,
        {
          data: {
            active: true,
            identity: {
              realm: "tenant",
              tenant_id: SECOND_TENANT_ID,
              roles: [SECOND_TENANT_MEMBER.roleCode],
              scopes: ["tenant:billing:read"],
            },
          },
        },
      ],
      "/control-plane-proxy/tenant/invoices": [200, { data: { items: [] } }],
    };
    const headers = () => ({ "x-drts-candidate-sha": SHA });
    const config = readCrossTenantConfig({
      ...env,
      [SECOND_TENANT_SESSION_ENV]: lent,
    });
    const found = newCrossTenantEvidence(env);
    await runCrossTenantCheck(
      {
        request: {
          get: async (url: string) => {
            const [status, body] = answers[path(url)] ?? [
              404,
              { error: { code: "NOT_FOUND" } },
            ];
            return { status: () => status, headers, json: async () => body };
          },
        },
        goto: async () => ({ status: () => 200, headers }),
        content: async () => "<html></html>",
        getByText: () => ({ count: async () => 0 }),
        locator: () => ({
          innerText: async () => "tenant_invoice_not_provisioned",
          count: async () => 0,
          evaluateAll: async () => ["/bookings"],
        }),
        on: () => {},
        off: () => {},
      } as any,
      config,
      found,
    );
    writeFileSync(
      join(artifacts(), "evidence-cross-tenant.json"),
      JSON.stringify({ ...found, status: "passed", exitCode: 0 }),
    );
  };

  /** The two steps around the browser: the lent login, then the cleanup. */
  const secondTenantSteps = async (second: FakeSecondTenant) => {
    const given = join(folder, "lent");
    const print = (line: string) => void output.push(line);
    const codes = [
      await second.command(
        [
          "run",
          "--",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(given)}, process.env.${SECOND_TENANT_SESSION_ENV}); console.log("login " + process.env.${SECOND_TENANT_SESSION_ENV})`,
        ],
        print,
      ),
    ];
    if (existsSync(given)) {
      second.lent = readFileSync(given, "utf8");
      await crossTenantEvidence(second.lent);
    }
    codes.push(await second.command(["cleanup"], print));
    return codes;
  };
  /** A receipt made here says so itself; only a live run may say otherwise. */
  const asLiveRun = () => {
    for (const name of ["receipt.json", "cleanup.json"]) {
      const file = join(secondTenantArtifacts(), name);
      const receipt = JSON.parse(readFileSync(file, "utf8"));
      expect(receipt.evidenceClass).toBe("offline_test");
      writeFileSync(
        file,
        JSON.stringify({ ...receipt, evidenceClass: "shared_dev_run" }),
      );
    }
  };

  const gate = (changes: Record<string, string> = {}) => {
    writeFileSync(
      join(artifacts(), "evidence-provider.json"),
      JSON.stringify({ candidate_sha: SHA, alias_revision_fresh: true }),
    );
    const outcomes = Object.fromEntries(
      "DEPLOYMENT_GUARD ENTRY_GUARD SESSION_GUARD INSTALL SOURCE_CHECKS PREFLIGHT RESOURCES SESSIONS RUNNER TEARDOWN CROSS_TENANT CROSS_TENANT_CLEANUP"
        .split(" ")
        .map((name) => [`${name}_OUTCOME`, "success"]),
    );
    const result = spawnSync("python3", [join(FLOW, "gate-evidence.py")], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        ...env,
        ...outcomes,
        // The workflow records its checkout, which is the candidate.
        WORKFLOW_SHA: SHA,
        ...changes,
      } as any,
    });
    output.push(result.stdout, result.stderr);
    return {
      code: result.status,
      stdout: result.stdout,
      ...JSON.parse(readFileSync(join(artifacts(), "run-status.json"), "utf8")),
    };
  };

  describe("feeds the acceptance gate", () => {
    const primaryRun = async () => {
      storeProfile();
      for (const month of ["2026-07", "2026-08", "2026-09"])
        api.addInvoice(TENANT, month);
      await bootstrap();
      const { storedBefore } = await changeProfile();
      await teardown();
      const mail = await browserEvidence(evidence("bootstrap"), storedBefore);
      writeFileSync(
        join(artifacts(), "evidence-mail.json"),
        JSON.stringify(mail),
      );
    };
    const secondTenantChecks = [
      "cross_tenant_run_completed",
      "second_tenant_session",
      "second_tenant_invoices",
      "second_tenant_portal",
      "second_tenant_closed",
    ];

    it("which accepts the real evidence of both tenants, first run and later ones", async () => {
      await primaryRun();
      const second = new FakeSecondTenant();
      for (const member of ["created", "taken_over"]) {
        expect(await secondTenantSteps(second)).toEqual([0, 0]);
        expect(second.lent).toMatch(/^FAKE-TOKEN-MEMBER\./);
        expect(new Set(second.tokens.values())).toEqual(new Set(["closed"]));
        expect(second.member?.status).toBe("suspended");
        // Written by stand-ins, and therefore never enough.
        expect(gate()).toMatchObject({
          code: 1,
          status: "failed",
          failed_checks: ["second_tenant_session", "second_tenant_closed"],
        });
        asLiveRun();
        expect(
          JSON.parse(
            readFileSync(join(secondTenantArtifacts(), "receipt.json"), "utf8"),
          ),
        ).toMatchObject({ member, tenant: "reused", outcome: "passed" });
        expect(gate()).toMatchObject({
          code: 0,
          status: "passed",
          failed_checks: [],
        });
      }
    });

    it("which keeps the primary tenant's results when the second login is refused", async () => {
      await primaryRun();
      const second = new FakeSecondTenant();
      second.signInStatus = 401;
      expect(await secondTenantSteps(second)).toEqual([1, 0]);
      expect(second.lent).toBeUndefined();
      expect(second.member?.status).toBe("suspended");
      asLiveRun();
      expect(gate({ CROSS_TENANT_OUTCOME: "failure" })).toMatchObject({
        code: 1,
        status: "failed",
        failed_checks: ["workflow_steps", ...secondTenantChecks],
      });
    });

    it("which fails when the second tenant's account was not closed", async () => {
      await primaryRun();
      const second = new FakeSecondTenant();
      second.suspends = false;
      expect(await secondTenantSteps(second)).toEqual([1, 1]);
      asLiveRun();
      // Even if both steps had been reported as successful.
      expect(gate()).toMatchObject({
        code: 1,
        failed_checks: ["second_tenant_session", "second_tenant_closed"],
      });
    });

    it("which fails without any receipt", async () => {
      await primaryRun();
      await crossTenantEvidence("FAKE-TOKEN-MEMBER.0.x");
      expect(gate()).toMatchObject({
        code: 1,
        failed_checks: ["second_tenant_session", "second_tenant_closed"],
      });
    });
  });

  describe("as separate workflow steps", () => {
    let server: Server;
    let steps: Record<string, string | undefined>;
    let observerStarted: () => void;

    beforeEach(async () => {
      server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        if (request.url === "/observer") {
          observerStarted();
          const { user_id, acceptance_password } = JSON.parse(body);
          const accepted = api.accept(user_id, acceptance_password);
          return void response.end(accepted ? "accepted" : "denied");
        }
        const answer = await api
          .fetch(`${ORIGIN}${request.url}`, {
            method: request.method!,
            headers: request.headers as Record<string, string>,
            ...(body ? { body } : {}),
          })
          .catch(() => null);
        if (!answer) return void request.socket.destroy();
        response.writeHead(answer.status, Object.fromEntries(answer.headers));
        response.end(Buffer.from(await answer.arrayBuffer()));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      observerStarted = () => {};
      const bin = join(folder, "bin");
      mkdirSync(bin);
      const command = (name: string, text: string) => {
        writeFileSync(join(bin, name), text);
        chmodSync(join(bin, name), 0o755);
      };
      command(
        "gcloud",
        `#!/bin/bash\ncase "$*" in *--secret=drts-dev-smtp-username*) echo "${MAILBOX}";; *) exit 1;; esac\n`,
      );
      command(
        "python3",
        `#!${process.execPath}
let text = "";
process.stdin.on("data", (chunk) => (text += chunk)).on("end", async () => {
  const request = JSON.parse(text);
  const answer = await fetch("${ORIGIN}/observer", { method: "POST", body: text });
  if (process.env.FAKE_MAIL_NEVER_ARRIVES) await new Promise((done) => setTimeout(done, 60_000));
  console.log(JSON.stringify({ candidate_sha: request.candidate_sha, delivery_id: request.delivery_id,
    matched_content: true, uid: "1", body_sha256: "c", acceptance: await answer.text() }));
});
`,
      );
      writeFileSync(
        join(folder, "preload.mjs"),
        `const real = globalThis.fetch;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
let iat = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith("https://iamcredentials.googleapis.com/"))
    return Response.json({ token: "h." + encode({ aud: JSON.parse(init.body).audience, iat: ++iat }) + ".FAKE-ASSERTION" });
  if (!url.startsWith("${ORIGIN}/")) throw new Error("Unexpected request");
  return real("http://127.0.0.1:${(server.address() as AddressInfo).port}" + url.slice(${ORIGIN.length}), init);
};
`,
      );
      writeFileSync(env.GITHUB_ENV!, "");
      steps = {
        ...env,
        HOME: process.env.HOME,
        PATH: `${bin}:${process.env.PATH}`,
        NODE_OPTIONS: `--import ${join(folder, "preload.mjs")}`,
        DRTS_LIVE_INVOICE_MAIL_WIF_SERVICE_ACCOUNT:
          "ci@drts-dev-devcc-20260825.iam.gserviceaccount.com",
        DRTS_LIVE_INVOICE_MAIL_WIF_FEDERATED_TOKEN: "FAKE-FEDERATED",
      };
    });
    afterEach(() => new Promise((done) => void server.close(done)));

    /** One step: its own process, with what earlier steps exported. */
    const step = async (
      script: string,
      args: string[] = [],
      kill?: Promise<void>,
    ) => {
      for (const line of readFileSync(env.GITHUB_ENV!, "utf8").split("\n")) {
        const [name, value] = line.split(/=(.*)/s);
        if (name) steps[name] = value;
      }
      const child = spawn(
        join(REPO, "apps/api/node_modules/.bin/tsx"),
        ["--tsconfig", join(FLOW, "tsconfig.live.json"), script, ...args],
        { env: steps as any, detached: true },
      );
      let log = "";
      child.stdout.on("data", (chunk) => (log += chunk));
      child.stderr.on("data", (chunk) => (log += chunk));
      void kill?.then(() => process.kill(-child.pid!, "SIGKILL"));
      const code = await new Promise<number | null>((done) =>
        child.on("close", done),
      );
      // Actions swallows these lines and hides the values everywhere else.
      const lines = log.split("\n");
      output.push(...lines.filter((line) => !line.startsWith("::add-mask::")));
      return { code, log: lines.filter((line) => !line.startsWith("::")) };
    };
    const main = (name: string) => join(FLOW, `${name}.ts`);
    /** The browser run up to its first profile change, then it hangs. */
    const hangingRun = (ready: () => void) => {
      const script = join(folder, "run.ts");
      writeFileSync(
        script,
        `import * as fixture from ${JSON.stringify(join(FLOW, "invoice-fixture.ts"))};
const env = process.env;
const api = { apiOrigin: env.DRTS_LIVE_MAIL_API_ORIGIN!, candidateSha: env.DRTS_CANDIDATE_SHA!,
  tenantId: env.DRTS_LIVE_MAIL_TEST_TENANT_ID!, token: env.${SESSION_KEYS.primary}! };
const path = fixture.privateStatePath(env, "billing-profile");
void fixture.captureBillingProfile(api, path, env.DRTS_LIVE_INVOICE_MAIL_AUTHORIZED_RECIPIENT!)
  .then(() => fixture.overrideBillingEmail(api, path, fixture.NON_ALLOWLISTED_RECIPIENT));
setInterval(() => {}, 1_000);
`,
      );
      const changed = async () => {
        while (api.profile.stored?.email !== NON_ALLOWLISTED_RECIPIENT)
          await new Promise((done) => setTimeout(done, 20));
        ready();
      };
      return step(script, [], changed());
    };

    it("restores everything after the browser step was killed", async () => {
      storeProfile();
      api.addUser({});
      expect(await step(main("session-bootstrap"), ["--preflight"])).toEqual({
        code: 0,
        log: [
          "Invoice mail bootstrap: authorization and deployed SHA verified.",
          "",
        ],
      });
      expect(await step(main("session-bootstrap"))).toEqual({
        code: 0,
        log: [
          "Invoice mail bootstrap: sessions, invoice and read-only account are ready.",
          "",
        ],
      });
      let killed = false;
      expect((await hangingRun(() => (killed = true))).code).toBeNull();
      expect(killed).toBe(true);
      const kept = join(folder, "temp/live-invoice-mail-private");
      expect(readdirSync(kept).sort()).toEqual([
        "approve-account.json",
        "billing-profile.json",
      ]);
      for (const name of readdirSync(kept))
        expect(statSync(join(kept, name)).mode & 0o777).toBe(0o600);
      expect(await step(main("session-teardown"))).toEqual({
        code: 0,
        log: ["Invoice mail cleanup: everything restored and revoked.", ""],
      });
      expectRestored();
    }, 60_000);

    it("restores the account after the preparation step was killed", async () => {
      const account = api.addUser({});
      steps.FAKE_MAIL_NEVER_ARRIVES = "1";
      const waiting = new Promise<void>((done) => (observerStarted = done));
      const { code } = await step(main("session-bootstrap"), [], waiting);
      expect(code).toBeNull();
      expect(account.roleCode).toBe("tenant_viewer");
      expect(evidence("bootstrap")).toMatchObject({
        completed: false,
        issued_sessions: [{ exportKey: SESSION_KEYS.primary }],
        primary_invoice: { source: "generated" },
        viewer: null,
      });
      expect((await step(main("session-teardown"))).code).toBe(0);
      expect(account.roleCode).toBe("tenant_ops_admin");
      expect(api.activeSessions()).toEqual([]);
    }, 60_000);

    it("exits with an error and one fixed line when a step fails", async () => {
      api.trips[TENANT] = [];
      expect(await step(main("session-bootstrap"))).toEqual({
        code: 1,
        log: [
          "Invoice mail bootstrap failed; stage=primary-invoice; code=primary_invoice_no_eligible_trips; details omitted.",
          "",
        ],
      });
      api.faults.push({ match: /auth\/logout$/, kind: "block", times: 1 });
      expect(await step(main("session-teardown"))).toEqual({
        code: 1,
        log: [
          `Invoice mail cleanup failed; logout:${SESSION_KEYS.primary}=session_not_revoked`,
          "",
        ],
      });
    }, 60_000);
  });
});
