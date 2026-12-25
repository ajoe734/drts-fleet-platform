/**
 * Offline tests. The API controllers, services, guard and step-up rules, the
 * tenant console's sign-in handlers and its proxy are the product's own code.
 * Stood in for: the database (each repository's memory mode), Nest's HTTP
 * routing, Google, `gcloud`, the mailbox and the admin console's sign-in.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { JwtAuthService } from "../../../apps/api/src/common/auth/jwt-auth.service";
import { StepUpProofService } from "../../../apps/api/src/common/auth/step-up-proof.service";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuthController } from "../../../apps/api/src/modules/auth/auth.controller";
import { BillingSettlementController } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { IdentityController } from "../../../apps/api/src/modules/identity/identity.controller";
import { IdentityRepository } from "../../../apps/api/src/modules/identity/identity.repository";
import { TenantsController } from "../../../apps/api/src/modules/platform-admin/tenants.controller";
import { TenantsService } from "../../../apps/api/src/modules/platform-admin/tenants.service";
import { ReportingFilingController } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.controller";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import { SecurityEventsService } from "../../../apps/api/src/modules/security-events/security-events.service";
import {
  TenantInvitationDeliveryService,
  type TenantInvitationDeliveryRequest,
} from "../../../apps/api/src/modules/tenant-partner/tenant-invitation-delivery.service";
import { TenantPartnerController } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { GET as consoleProxyGet } from "../../../apps/tenant-console-web/app/control-plane-proxy/[...path]/route";
import { getIamActorScopePreset } from "../../../packages/contracts/src/iam-policy-catalog";
import { createTenantAuthHandlers } from "../../../packages/tenant-auth/src/route-handlers";
import {
  MailboxHelperError,
  liveOrigin,
  type AskMailbox,
  type LiveService,
} from "../../e2e/agency-portal-business/shared-dev-password-journey-live";
import {
  SECOND_TENANT_ID,
  SECOND_TENANT_MEMBER,
  SECOND_TENANT_SESSION_ENV,
  SECOND_TENANT_SPEC,
  listenForInterrupt,
  runSecondTenantCommand,
  type SecondTenantReceipt,
  type SecondTenantReplacements,
} from "../../e2e/shared-dev-second-tenant/second-tenant-session";

const { Reflector } = createRequire(
  path.resolve(__dirname, "../../../apps/api/package.json"),
)("@nestjs/core") as { Reflector: new () => never };
const { RouteParamsFactory } = createRequire(
  path.resolve(__dirname, "../../../apps/api/package.json"),
)("@nestjs/core/router/route-params-factory") as {
  RouteParamsFactory: new () => {
    exchangeKeyForValue(type: number, data: unknown, http: unknown): unknown;
  };
};

// Several cases start a real process, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const OWN_TENANT = "10000000-0000-0000-0000-000000000201";
/** The billing service's own sample trips belong to this tenant. */
const INVOICE_OWNER = "tenant-demo-001";
const MAILBOX = "journey.box@mail.drts.test";
const RECIPIENT = "journey.box+pwd-tenant@mail.drts.test";
const API_ID_TOKEN = "invoker-id-token-for-the-api";
const ADMIN_ID_TOKEN = "invoker-id-token-for-the-admin-site";
const API = liveOrigin("api");
const TENANT = liveOrigin("tenant");
const ADMIN = liveOrigin("admin");
/** Part of every made-up error, and nothing the module could recognise. */
const ERROR_WORDS = "words of a caught error";
const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH"];

type Answer = Response | Promise<Response>;
type Tamper = (route: string, answer: () => Promise<Response>) => Answer;

/** Same address, another person or another role. */
interface MemberRow {
  userId: string;
  email: string;
  displayName: string;
  roleCode: string;
  status: string;
}

const worlds: World[] = [];

class World {
  /** `<service> <METHOD> <path>` for every request the module sent. */
  readonly routes: string[] = [];
  /** Everything that must never be printed or saved. */
  readonly secrets = new Set<string>([
    API_ID_TOKEN,
    ADMIN_ID_TOKEN,
    MAILBOX,
    RECIPIENT,
    encodeURIComponent(RECIPIENT),
    ERROR_WORDS,
  ]);
  readonly mails: { uid: number; request: TenantInvitationDeliveryRequest }[] =
    [];
  readonly printed: string[] = [];
  readonly directory = mkdtempSync(path.join(tmpdir(), "second-tenant-"));
  readonly allowed = new Set(["pwd-tenant"]);
  readonly audit = new AuditNotificationService();
  readonly tenants = new TenantsService(this.audit);
  readonly identity = new IdentityRepository();
  readonly partner: TenantPartnerService;
  readonly jwt: JwtAuthService;
  readonly billing = new BillingSettlementService(
    new AuditNotificationService(),
  );
  readonly reporting = new ReportingFilingService(
    new AuditNotificationService(),
  );
  tamper: Tamper = (_route, answer) => answer();
  mailbox: AskMailbox;
  deliver: "sent" | "failed" = "sent";
  deployed: Partial<Record<LiveService, string>> = {};
  private readonly guard: BootstrapAuthGuard;
  private readonly controllers: readonly object[];

  constructor(options: { createTenant?: boolean } = {}) {
    worlds.push(this);
    const delivery = new TenantInvitationDeliveryService();
    delivery.send = async ({ rawToken, ...rest }) => {
      this.secrets.add(rawToken);
      if (this.deliver === "sent")
        this.mails.push({
          uid: 100 + this.mails.length,
          request: { rawToken, ...rest },
        });
      return {
        ...rest,
        deliveryId: `delivery-${this.mails.length}`,
        queryable: true,
        messageId: null,
        status: this.deliver,
        sentAt: null,
        providerMessageId: null,
        errorCode: null,
        retryable: false,
      };
    };
    const securityEvents = new SecurityEventsService();
    const stepUp = new StepUpProofService(securityEvents);
    this.partner = new TenantPartnerService(
      new AuditNotificationService(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      this.identity,
      this.identity,
      delivery,
    );
    this.jwt = new JwtAuthService(this.identity, this.partner);
    this.guard = new BootstrapAuthGuard(
      new Reflector(),
      this.jwt,
      undefined,
      undefined,
      undefined,
      securityEvents,
      stepUp,
    );
    this.addPlatformAdmin();
    this.controllers = [
      new AuthController(
        this.jwt,
        this.partner,
        {} as never,
        securityEvents,
        undefined,
        undefined,
        this.identity,
      ),
      new IdentityController(this.identity, securityEvents, stepUp),
      new TenantsController(this.tenants),
      new TenantPartnerController(
        this.partner,
        this.billing,
        {} as never,
        this.jwt,
        {} as never,
        this.identity,
      ),
      new BillingSettlementController(this.billing),
      new ReportingFilingController(this.reporting),
    ];
    if (options.createTenant !== false)
      this.setTenant(SECOND_TENANT_ID, "active", {
        code: SECOND_TENANT_SPEC.code,
        name: SECOND_TENANT_SPEC.name,
      });
    this.setTenant(OWN_TENANT, "active");
    this.mailbox = async (request) => this.answerMailbox(request);
  }

  // --- data ---------------------------------------------------------------

  /** A session of the platform realm is checked against these three rows. */
  private addPlatformAdmin() {
    const at = new Date(Date.now() - 10_000).toISOString();
    const row = { createdAt: at, updatedAt: at };
    this.identity["upsertFallbackPrincipal"]({
      ...row,
      principalId: "offline-admin",
      sourceRef: "offline:principal",
      issuer: "iap_workforce",
      subject: "offline-admin",
      principalType: "human",
      email: null,
      emailVerified: false,
      displayName: "Offline admin",
      status: "active",
    });
    this.identity["upsertFallbackMembership"]({
      ...row,
      membershipId: "offline-admin-membership",
      sourceRef: "offline:membership",
      principalId: "offline-admin",
      realm: "platform",
      scopeRef: "platform:root",
      tenantId: null,
      partnerId: null,
      status: "active",
      invitedByPrincipalId: null,
      invitationId: null,
    });
    this.identity["upsertFallbackRoleBinding"]({
      ...row,
      roleBindingId: "offline-admin-binding",
      sourceRef: "offline:binding",
      membershipId: "offline-admin-membership",
      roleCode: "platform_admin",
      grantedByPrincipalId: null,
      approvalId: null,
      validFrom: at,
      validTo: null,
    });
    this.adminVersion = Date.parse(at);
  }
  private adminVersion = 0;

  /** Seeds or removes a tenant row directly in the in-memory directory. */
  setTenant(
    id: string,
    status: "active" | "paused" | null,
    overrides: Partial<{ code: string; name: string }> = {},
  ) {
    const rows = (
      this.tenants as unknown as {
        tenants: Map<
          string,
          { id: string; code: string; name: string; status: string }
        >;
      }
    ).tenants;
    const [seed] = rows.values();
    if (status === null) rows.delete(id);
    else rows.set(id, { ...seed!, id, status, ...overrides } as never);
  }

  members(tenantId: string = SECOND_TENANT_ID) {
    return this.partner
      .listTenantUsers(tenantId)
      .filter((row) => row.email === RECIPIENT) as MemberRow[];
  }

  async addMember(tenantId: string, extra: Partial<MemberRow> = {}) {
    return (await this.partner.createTenantUser(tenantId, {
      email: RECIPIENT,
      displayName: SECOND_TENANT_MEMBER.displayName,
      roleCode: SECOND_TENANT_MEMBER.roleCode,
      ...extra,
    })) as MemberRow;
  }

  /** What a run that was killed leaves behind: a signed-in active member. */
  async addSignedInMember(tenantId: string, extra: Partial<MemberRow> = {}) {
    const password = `Earlier-run-password-${tenantId.slice(-3)}!`;
    this.secrets.add(password);
    const member = await this.addMember(tenantId, extra);
    await this.partner.acceptTenantInvitationWithPassword({
      invitationToken: this.mails.at(-1)!.request.rawToken,
      password,
    });
    const token = await this.signIn(tenantId, password);
    return { member, password, token };
  }

  async signIn(tenantId: string | undefined, password: string) {
    const answer = await this.api("POST", "/api/auth/tenant/password-login", {
      body: { email: RECIPIENT, password, tenantId },
    });
    const token = (await answer.json())?.data?.access_token as string;
    if (token) this.secrets.add(token);
    return token;
  }

  async sessionStatus(token: string) {
    return (await this.api("GET", "/api/auth/session", { token })).status;
  }

  // --- the API --------------------------------------------------------------

  api(
    method: string,
    pathname: string,
    options: { token?: string; tenantId?: string; body?: unknown } = {},
  ) {
    return this.dispatch(new URL(pathname, API), {
      method,
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.tenantId ? { "x-tenant-id": options.tenantId } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  /** Finds the handler from Nest's own metadata, then guard, handler, casing. */
  private async dispatch(url: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    for (const controller of this.controllers) {
      const type = controller.constructor as new () => object;
      for (const name of Object.getOwnPropertyNames(type.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(type.prototype, name)
          ?.value as ((...args: unknown[]) => unknown) | undefined;
        if (typeof handler !== "function") continue;
        const own = Reflect.getMetadata("path", handler) as string | undefined;
        if (
          own === undefined ||
          METHODS[Reflect.getMetadata("method", handler) as number] !== method
        )
          continue;
        const parts = ["api", Reflect.getMetadata("path", type), own]
          .flatMap((part) => String(part ?? "").split("/"))
          .filter(Boolean);
        const match = new RegExp(
          `^/${parts.map((part) => (part.startsWith(":") ? "([^/]+)" : part)).join("/")}$`,
        ).exec(url.pathname);
        if (!match) continue;
        const names = parts.filter((part) => part.startsWith(":"));
        const request = {
          method,
          url: url.pathname + url.search,
          headers: Object.fromEntries(new Headers(init.headers)),
          body: init.body ? JSON.parse(String(init.body)) : {},
          query: Object.fromEntries(url.searchParams),
          params: Object.fromEntries(
            names.map((part, index) => [part.slice(1), match[index + 1]]),
          ),
        };
        const context = {
          switchToHttp: () => ({ getRequest: () => request }),
          getHandler: () => handler,
          getClass: () => type,
        };
        let status =
          (Reflect.getMetadata("__httpCode__", handler) as
            | number
            | undefined) ?? (method === "POST" ? 201 : 200);
        let body: unknown;
        try {
          await this.guard.canActivate(context as never);
          const args: unknown[] = [];
          const metadata = (Reflect.getMetadata(
            "__routeArguments__",
            type,
            name,
          ) ?? {}) as Record<
            string,
            {
              index: number;
              data: unknown;
              factory?: (data: unknown, context: unknown) => unknown;
            }
          >;
          for (const [key, argument] of Object.entries(metadata))
            args[argument.index] = argument.factory
              ? argument.factory(argument.data, context)
              : new RouteParamsFactory().exchangeKeyForValue(
                  Number(key.split(":")[0]),
                  argument.data,
                  { req: request, res: {}, next: () => undefined },
                );
          body = await handler.apply(controller, args);
        } catch (error) {
          const refused = error as {
            getStatus?: () => number;
            getResponse?: () => unknown;
          };
          if (!refused.getStatus) throw error;
          status = refused.getStatus();
          body = refused.getResponse!();
        }
        return Response.json(deepToSnakeCase(body), { status });
      }
    }
    return Response.json({ error: { code: "NO_SUCH_ROUTE" } }, { status: 404 });
  }

  // --- the three sites ------------------------------------------------------

  private async adminSignIn() {
    const issued = await this.jwt.issueSessionToken({
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "offline-admin",
      principalId: "offline-admin",
      membershipId: "offline-admin-membership",
      tokenVersion: this.adminVersion,
      realm: "platform",
      tenantId: null,
      partnerId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: [...getIamActorScopePreset("platform_admin")],
      amr: ["totp"],
      acr: "aal2",
    } as never);
    this.secrets.add(issued.token);
    this.adminTokens.push(issued.token);
    return Response.json({ token: issued.token, sessionId: issued.sessionId });
  }
  readonly adminTokens: string[] = [];

  private consoleAnswer(url: URL, init: RequestInit): Promise<Response> {
    const request = new NextRequest(url, init as never);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "control-plane-proxy")
      return consoleProxyGet(request, {
        params: Promise.resolve({ path: parts.slice(1) }),
      });
    const handlers = createTenantAuthHandlers();
    const context = { params: Promise.resolve({ auth: parts.slice(2) }) };
    return init.method === "POST"
      ? handlers.POST(request, context)
      : handlers.GET(request, context);
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const service =
      url.origin === API ? "api" : url.origin === TENANT ? "tenant" : "admin";
    const route = `${service} ${init.method ?? "GET"} ${url.pathname.replace(/tenant_user_[0-9a-f-]+/, ":id")}`;
    this.routes.push(route);
    if (route.endsWith("/accept-with-password"))
      this.secrets.add(JSON.parse(String(init.body)).password);
    const answer = await this.tamper(route, async () => {
      const headers = new Headers(init.headers);
      const expected = `Bearer ${service === "admin" ? ADMIN_ID_TOKEN : API_ID_TOKEN}`;
      // Cloud Run answers for itself when the caller is not allowed in.
      if (
        service !== "tenant" &&
        headers.get("x-serverless-authorization") !== expected
      )
        return new Response("<html>Unauthorized</html>", { status: 401 });
      if (service === "admin") {
        expect(url.origin).toBe(ADMIN);
        return withSha(await this.adminSignIn());
      }
      return withSha(
        service === "tenant"
          ? await this.consoleAnswer(url, init)
          : await this.dispatch(url, init),
      );
    });
    const body = await answer
      .clone()
      .json()
      .catch(() => null);
    const reference = body?.data?.step_up_reference;
    if (typeof reference === "string") this.secrets.add(reference);
    for (const cookie of answer.headers.getSetCookie()) {
      const value = /^drts_tenant_session=([^;]+)/.exec(cookie)?.[1];
      if (value) {
        this.secrets.add(value);
        this.memberTokens.push(value);
      }
    }
    return answer;
  };
  readonly memberTokens: string[] = [];

  // --- the mailbox ----------------------------------------------------------

  private answerMailbox(request: Record<string, unknown>) {
    if (request.mode === "resolve") {
      const tags = Object.entries(request.aliases as Record<string, string>);
      expect(request.revision).toBe("drts-dev-api-00042-abc");
      const missing = tags.filter(([, tag]) => !this.allowed.has(tag));
      if (missing.length > 0)
        throw new MailboxHelperError(
          "aliases_not_allowed",
          missing.map(([, tag]) => tag),
        );
      return {
        mailbox: MAILBOX,
        recipients: Object.fromEntries(
          tags.map(([key, tag]) => [key, MAILBOX.replace("@", `+${tag}@`)]),
        ),
      };
    }
    if (request.mode === "baseline")
      return { baseline_uid: this.mails.at(-1)?.uid ?? 0 };
    const mail = this.mails.find(
      ({ uid, request: sent }) =>
        uid > (request.min_uid as number) &&
        sent.recipientEmail === request.recipient &&
        sent.expiresAt === request.expected_expires_at,
    );
    if (!mail)
      throw new MailboxHelperError("message_not_found_before_deadline");
    return {
      uid: mail.uid,
      recipients: [mail.request.recipientEmail],
      subject: request.subject,
      link: `${TENANT}/invite?token=${mail.request.rawToken}`,
      expires_at: mail.request.expiresAt,
    };
  }

  // --- running the command --------------------------------------------------

  readonly env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: "true",
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DEV_GCP_REGION: "us-central1",
    EXPECTED_RUNTIME_SHA: SHA,
    SECOND_TENANT_API_ID_TOKEN: API_ID_TOKEN,
    SECOND_TENANT_ADMIN_ID_TOKEN: ADMIN_ID_TOKEN,
  };

  async command(
    args: readonly string[],
    options: {
      interrupt?: AbortSignal;
      replace?: Partial<SecondTenantReplacements>;
    } = {},
  ) {
    return runSecondTenantCommand(args, this.env, {
      evidenceDir: this.directory,
      print: (line) => this.printed.push(line),
      ...(options.interrupt ? { interrupt: options.interrupt } : {}),
      replace: {
        fetch: this.fetch,
        describe: async (name) => {
          const service = (["api", "admin", "tenant"] as const).find((key) =>
            liveOrigin(key).startsWith(`https://${name}-`),
          )!;
          return serviceMetadata(service, this.deployed[service] ?? SHA);
        },
        askMailbox: (request, timeoutMs) => this.mailbox(request, timeoutMs),
        killGraceMs: 300,
        ...options.replace,
      },
    });
  }

  /** `run` with a child that writes down what it was given. */
  run(
    script = "",
    options: Parameters<World["command"]>[1] = {},
  ): Promise<number> {
    return this.command(["run", "--", ...this.child(script)], options);
  }

  child(script = "") {
    return [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(this.childFile)}, JSON.stringify(process.env)); ${script}`,
    ];
  }
  get childFile() {
    return path.join(this.directory, "child-env");
  }
  childEnv(): Record<string, string> | null {
    return existsSync(this.childFile)
      ? JSON.parse(readFileSync(this.childFile, "utf8"))
      : null;
  }

  receipt(name = "receipt.json"): SecondTenantReceipt {
    return JSON.parse(readFileSync(path.join(this.directory, name), "utf8"));
  }

  get writes() {
    return this.routes.filter(
      (route) =>
        route.includes(" POST ") &&
        (route.includes("/api/tenant/users") ||
          route.includes("/api/platform-admin/tenants")) &&
        !route.includes("auth/token"),
    );
  }
}

function withSha(response: Response, sha: string | null = SHA) {
  const copy = new Response(response.body, response);
  if (sha === null) copy.headers.delete("x-drts-candidate-sha");
  else copy.headers.set("x-drts-candidate-sha", sha);
  return copy;
}

function serviceMetadata(service: "api" | "admin" | "tenant", sha: string) {
  const origin = liveOrigin(service);
  const revision = `${origin.slice(8).replace(/-r6ykdme3wa-.*$/, "")}-00042-abc`;
  return {
    spec: {
      template: {
        spec: {
          containers: [{ env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }] }],
        },
      },
    },
    status: {
      url: origin,
      latestReadyRevisionName: revision,
      latestCreatedRevisionName: revision,
      traffic: [{ revisionName: revision, percent: 100 }],
    },
  };
}

const json = async (answer: () => Promise<Response>) => {
  const response = await answer();
  return { response, body: await response.json() };
};
const replaceBody = (response: Response, body: unknown) =>
  withSha(Response.json(body, { status: response.status }));

/** Nothing usable may be left of any session, admin or member. */
async function expectClosed(world: World) {
  for (const token of [...world.memberTokens, ...world.adminTokens])
    expect(await world.sessionStatus(token)).toBe(401);
  expect(world.members().map((row) => row.status)).toEqual(["suspended"]);
}

const LOOPBACK_API = "http://api.drts.test";

beforeEach(() => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("AUTH_MODE", "local");
  vi.stubEnv("JWT_SECRET", "offline-second-tenant-secret-of-32-characters");
  vi.stubEnv("JWT_ISSUER", "offline-issuer");
  vi.stubEnv("JWT_AUDIENCE", "offline-audience");
  vi.stubEnv(
    "PASSWORD_PEPPER_SECRETS_JSON",
    JSON.stringify({ v1: "offline-second-tenant-pepper-of-32-characters" }),
  );
  vi.stubEnv("PASSWORD_PEPPER_CURRENT_VERSION", "v1");
  vi.stubEnv("DRTS_API_URL", LOOPBACK_API);
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
  const realFetch = globalThis.fetch;
  // Only the console's own calls to the API arrive here.
  vi.stubGlobal("fetch", (async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== LOOPBACK_API) return realFetch(input, init);
    return worlds.at(-1)!["dispatch"](url, init ?? {});
  }) as typeof fetch);
});

afterEach(() => {
  try {
    // Holds for every case below, not only for those about secrets.
    for (const world of worlds) {
      const saved = ["receipt.json", "cleanup.json"]
        .map((name) => path.join(world.directory, name))
        .filter(existsSync)
        .map((file) => readFileSync(file, "utf8"));
      const output = [...world.printed, ...saved].join("\n");
      for (const secret of world.secrets) expect(output).not.toContain(secret);
      expect(output).not.toMatch(/[?&]token=(?!\[REDACTED)|\beyJ/);
      expect(output).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    }
  } finally {
    for (const world of worlds.splice(0))
      rmSync(world.directory, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

/** The requests of the existing report and invoice cases, by their own path. */
async function askForTheOtherTenantsDocuments(
  world: World,
  cookie: string,
  invoiceId: string,
  jobId: string,
) {
  const ask = async (pathname: string) => {
    const answer = await world.fetch(
      `${TENANT}/control-plane-proxy/tenant/${pathname}`,
      { headers: { cookie: `drts_tenant_session=${cookie}` } },
    );
    const body = await answer.json().catch(() => null);
    return [answer.status, body?.error?.code ?? null];
  };
  return {
    invoiceList: await ask("invoices"),
    invoiceDetail: await ask(`invoices/${invoiceId}`),
    report: await ask(`reports/${jobId}/artifact`),
  };
}

async function otherTenantsDocuments(world: World) {
  const invoice = await world.billing.generateTenantInvoice(INVOICE_OWNER, {
    tenantId: INVOICE_OWNER,
    periodStart: "2026-03-01T00:00:00Z",
    periodEnd: "2026-03-31T23:59:59Z",
  });
  world.reporting.registerDailyDispatchRecordProvider(() => []);
  const job = world.reporting.createReportJob({
    jobType: "daily_dispatch_record",
    format: "csv",
  } as never);
  await vi.waitFor(() =>
    expect(world.reporting.getReportJob(job.jobId).status).toBe("completed"),
  );
  return { invoiceId: invoice.invoiceId, jobId: job.jobId };
}

describe("a complete run", () => {
  it("gives the command a read-only session of the second tenant, then closes everything", async () => {
    const world = new World();
    expect(await world.run()).toBe(0);

    const env = world.childEnv()!;
    const cookie = env[SECOND_TENANT_SESSION_ENV]!;
    expect(cookie).toBe(world.memberTokens[0]);
    expect(Object.values(env)).not.toContain(API_ID_TOKEN);
    expect(Object.values(env)).not.toContain(ADMIN_ID_TOKEN);

    expect(world.members()).toMatchObject([
      { ...SECOND_TENANT_MEMBER, status: "suspended" },
    ]);
    await expectClosed(world);
    expect(world.mails).toHaveLength(1);

    // The tenant is read before anything is written.
    const tenantRead = "api GET /api/platform-admin/tenants";
    expect(world.routes.indexOf(tenantRead)).toBeGreaterThan(-1);
    expect(world.routes.indexOf(tenantRead)).toBeLessThan(
      world.routes.indexOf(world.writes[0]!),
    );
    expect(world.receipt()).toMatchObject({
      evidenceClass: "offline_test",
      formalAcceptance: "not_decided_here",
      expectedSha: SHA,
      tenantCode: SECOND_TENANT_SPEC.code,
      tenantId: SECOND_TENANT_ID,
      tenant: "reused",
      role: "tenant_viewer",
      outcome: "passed",
      failure: null,
      member: "created",
      readBack: { tenant: true, role: true, billingRead: true },
      commandExitCode: 0,
      cleanup: {
        session: "revoked",
        member: "suspended",
        adminSessions: "closed",
        confirmed: true,
      },
    });
  });

  it("creates the dedicated test tenant once with reserved contact email and zero tenant-creation emails, then reuses it", async () => {
    const world = new World({ createTenant: false });
    const countBefore = world.tenants.list().length;
    const recordAuditSpy = vi.spyOn(world.audit, "recordAuditLog");
    const mailCountAtTenantCreate: number[] = [];
    world.tamper = async (route, answer) => {
      const response = await answer();
      if (route === "api POST /api/platform-admin/tenants")
        mailCountAtTenantCreate.push(world.mails.length);
      return response;
    };

    expect(await world.run()).toBe(0);
    expect(mailCountAtTenantCreate).toEqual([0]);
    expect(world.mails).toHaveLength(1);
    const created = world.tenants.get(SECOND_TENANT_ID);
    expect(created).toMatchObject({
      id: SECOND_TENANT_ID,
      code: SECOND_TENANT_SPEC.code,
      name: SECOND_TENANT_SPEC.name,
      status: "active",
    });
    expect(created.bootstrapDefaults.billingBaseline.email).toBe(
      SECOND_TENANT_SPEC.contactEmail,
    );
    expect(created.bootstrapDefaults.billingBaseline.email).toMatch(
      /\.invalid$/,
    );
    expect(recordAuditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "create_platform_tenant",
        resourceId: SECOND_TENANT_ID,
      }),
    );
    expect(world.receipt()).toMatchObject({
      tenantCode: SECOND_TENANT_SPEC.code,
      tenantId: SECOND_TENANT_ID,
      tenant: "created",
      member: "created",
      outcome: "passed",
    });
    const tenantWritesAfterFirst = world.routes.filter(
      (route) => route === "api POST /api/platform-admin/tenants",
    );
    expect(tenantWritesAfterFirst).toHaveLength(1);
    expect(world.tenants.list()).toHaveLength(countBefore + 1);

    // Second run reuses the dedicated tenant without creating a second one.
    expect(await world.run()).toBe(0);
    expect(world.receipt()).toMatchObject({
      tenantCode: SECOND_TENANT_SPEC.code,
      tenantId: SECOND_TENANT_ID,
      tenant: "reused",
      member: "taken_over",
      outcome: "passed",
    });
    expect(
      world.routes.filter(
        (route) => route === "api POST /api/platform-admin/tenants",
      ),
    ).toHaveLength(1);
    expect(world.tenants.list()).toHaveLength(countBefore + 1);
    await expectClosed(world);
  });

  it("sends zero emails when tenant creation runs directly through product code", async () => {
    const world = new World({ createTenant: false });
    const recordAuditSpy = vi.spyOn(world.audit, "recordAuditLog");
    const tenant = await world.tenants.create({
      code: SECOND_TENANT_SPEC.code,
      name: SECOND_TENANT_SPEC.name,
      status: "active",
      enabledModules: ["enterprise_dispatch", "billing", "reporting"],
      bootstrapAdminEmail: SECOND_TENANT_SPEC.contactEmail,
    });
    expect(tenant.id).toBe(SECOND_TENANT_ID);
    expect(world.mails).toHaveLength(0);
    expect(recordAuditSpy).toHaveBeenCalledTimes(1);
    expect(recordAuditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleName: "platform-admin",
        actionName: "create_platform_tenant",
      }),
    );
  });

  it("does not touch the same mailbox's member in another tenant", async () => {
    const world = new World();
    const own = await world.addSignedInMember(OWN_TENANT, {
      displayName: "Password journey tenant member",
      roleCode: "tenant_admin",
    });
    const before = world.members(OWN_TENANT);

    expect(await world.run()).toBe(0);
    await expectClosed(world);
    expect(world.members(OWN_TENANT)).toEqual(before);
    expect(await world.sessionStatus(own.token)).toBe(200);
    // Two tenants, two passwords.
    expect(await world.signIn(OWN_TENANT, own.password)).toBeTruthy();
    expect(await world.signIn(SECOND_TENANT_ID, own.password)).toBeUndefined();
  });

  it("takes over its own member on the next run", async () => {
    const world = new World();
    expect(await world.run()).toBe(0);
    const [first] = world.members();
    expect(await world.run()).toBe(0);
    expect(world.members()).toMatchObject([
      { userId: first!.userId, status: "suspended" },
    ]);
    expect(world.receipt().member).toBe("taken_over");
    expect(world.mails).toHaveLength(2);
    expect(new Set(world.memberTokens).size).toBe(2);
    await expectClosed(world);
  });

  it("takes over an invitation nobody accepted", async () => {
    const world = new World();
    await world.addMember(SECOND_TENANT_ID);
    expect(await world.run()).toBe(0);
    expect(world.receipt().member).toBe("taken_over");
    await expectClosed(world);
  });

  it("takes over a member a killed run left signed in, and ends that session", async () => {
    const world = new World();
    const left = await world.addSignedInMember(SECOND_TENANT_ID);
    expect(await world.sessionStatus(left.token)).toBe(200);
    expect(await world.run()).toBe(0);
    expect(await world.sessionStatus(left.token)).toBe(401);
    expect(world.members()[0]!.userId).toBe(left.member.userId);
    await expectClosed(world);
  });
});

describe("nothing is changed when", () => {
  const cases: [string, (world: World) => unknown, string][] = [
    [
      "the same code exists with a different name",
      (world) =>
        world.setTenant(SECOND_TENANT_ID, "active", {
          code: SECOND_TENANT_SPEC.code,
          name: "Existing Customer Tenant",
        }),
      "tenant_name_mismatch",
    ],
    [
      "the tenant is paused",
      (world) =>
        world.setTenant(SECOND_TENANT_ID, "paused", {
          code: SECOND_TENANT_SPEC.code,
          name: SECOND_TENANT_SPEC.name,
        }),
      "tenant_not_active",
    ],
    [
      "the API answers with another tenant",
      (world) => {
        world.tamper = async (route, answer) => {
          if (route !== "api GET /api/platform-admin/tenants") return answer();
          const { response, body } = await json(answer);
          const item = body.data.items.find(
            (row: { code: string }) => row.code === SECOND_TENANT_SPEC.code,
          );
          item.id = OWN_TENANT;
          return replaceBody(response, body);
        };
      },
      "tenant_mismatch",
    ],
    [
      "two tenants match the dedicated code or ID",
      (world) => {
        world.tamper = async (route, answer) => {
          if (route !== "api GET /api/platform-admin/tenants") return answer();
          const { response, body } = await json(answer);
          const item = body.data.items.find(
            (row: { code: string }) => row.code === SECOND_TENANT_SPEC.code,
          );
          body.data.items.push({ ...item, name: "Duplicate" });
          return replaceBody(response, body);
        };
      },
      "tenant_mismatch",
    ],
    [
      "the address belongs to a member with another name",
      (world) => world.addMember(SECOND_TENANT_ID, { displayName: "A person" }),
      "member_not_ours",
    ],
    [
      "the address belongs to a member with another role",
      (world) =>
        world.addMember(SECOND_TENANT_ID, { roleCode: "tenant_finance_admin" }),
      "member_not_ours",
    ],
    [
      "two members have the address",
      async (world) => {
        await world.addMember(SECOND_TENANT_ID);
        world.tamper = async (route, answer) => {
          if (route !== "api GET /api/tenant/users") return answer();
          const { response, body } = await json(answer);
          const row = body.data.items.find(
            (item: { email: string }) => item.email === RECIPIENT,
          );
          body.data.items.push({ ...row, display_name: "A person" });
          return replaceBody(response, body);
        };
      },
      "member_not_ours",
    ],
    [
      "the member list cannot be read",
      (world) => {
        world.tamper = async (route, answer) =>
          route === "api GET /api/tenant/users"
            ? withSha(Response.json({ data: {} }))
            : answer();
      },
      "member_list_unreadable",
    ],
    [
      "the member list comes with an error status",
      (world) => {
        world.tamper = async (route, answer) =>
          route === "api GET /api/tenant/users"
            ? withSha(Response.json({ data: { items: [] } }, { status: 500 }))
            : answer();
      },
      "member_list_unreadable",
    ],
    [
      "the member's id could change the request path",
      async (world) => {
        await world.addMember(SECOND_TENANT_ID);
        world.tamper = async (route, answer) => {
          if (route !== "api GET /api/tenant/users") return answer();
          const { response, body } = await json(answer);
          for (const item of body.data.items) item.user_id = "../other";
          return replaceBody(response, body);
        };
      },
      "member_not_ours",
    ],
    [
      "the tenant cannot be read",
      (world) => {
        world.tamper = async (route, answer) =>
          route === "api GET /api/platform-admin/tenants"
            ? withSha(Response.json({}, { status: 503 }))
            : answer();
      },
      "tenant_unreadable",
    ],
    [
      "the tenant list is malformed",
      (world) => {
        world.tamper = async (route, answer) =>
          route === "api GET /api/platform-admin/tenants"
            ? withSha(Response.json({ data: {} }))
            : answer();
      },
      "tenant_unreadable",
    ],
    [
      "the second sign-in proof is refused",
      (world) => {
        world.tamper = async (route, answer) =>
          route === "api POST /api/identity/step-up-proofs"
            ? withSha(Response.json({}, { status: 403 }))
            : answer();
      },
      "step_up_failed",
    ],
    ...["resolve", "baseline"].map(
      (mode): [string, (world: World) => unknown, string] => [
        `the mailbox fails at ${mode}`,
        (world) => {
          const ask = world.mailbox;
          world.mailbox = async (request, timeoutMs) => {
            if (request.mode === mode)
              throw new MailboxHelperError("mailbox_helper_unavailable");
            return ask(request, timeoutMs);
          };
        },
        "mailbox_unavailable",
      ],
    ),
    [
      "the address is not on the mail allowlist",
      (world) => world.allowed.clear(),
      "recipient_not_allowed",
    ],
    [
      "the address is not one of the test mailbox",
      (world) => {
        const ask = world.mailbox;
        world.mailbox = async (request, timeoutMs) =>
          request.mode === "resolve"
            ? {
                mailbox: MAILBOX,
                recipients: { tenant: "someone@elsewhere.drts.test" },
              }
            : ask(request, timeoutMs);
      },
      "recipient_not_allowed",
    ],
    ...(["api", "admin", "tenant"] as const).map(
      (service): [string, (world: World) => unknown, string] => [
        `${service} runs another version`,
        (world) => {
          world.deployed[service] = OTHER_SHA;
        },
        "deployment_mismatch",
      ],
    ),
  ];
  it.each(cases)("%s", async (_name, arrange, code) => {
    const world = new World();
    await arrange(world);
    const members = world.members();
    const mails = world.mails.length;
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      outcome: "failed",
      failure: { code },
      member: "not_touched",
      cleanup: { session: "not_opened", member: "not_touched" },
    });
    expect(world.members()).toEqual(members);
    expect(world.mails).toHaveLength(mails);
    expect(world.writes).toEqual([]);
    expect(world.childEnv()).toBeNull();
    for (const token of world.adminTokens)
      expect(await world.sessionStatus(token)).toBe(401);
  });

  it("the deployment cannot be read", async () => {
    const world = new World();
    const describe = async () => {
      throw new Error(ERROR_WORDS);
    };
    expect(await world.run("", { replace: { describe } })).toBe(1);
    expect(world.receipt().failure?.code).toBe("deployment_unreadable");
    expect(world.routes).toEqual([]);
  });

  it("names the alias to add, and only the alias", async () => {
    const world = new World();
    world.allowed.clear();
    expect(await world.run()).toBe(1);
    expect(world.printed.join("\n")).toMatch(/allowlist.*: pwd-tenant\./);
  });

  it("stops with tenant_mismatch and invites no member when tenant creation returns another tenant ID", async () => {
    const world = new World({ createTenant: false });
    world.tamper = async (route, answer) => {
      if (route !== "api POST /api/platform-admin/tenants") return answer();
      const { response, body } = await json(answer);
      body.data.id = OWN_TENANT;
      return replaceBody(response, body);
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      outcome: "failed",
      failure: { step: "tenant", code: "tenant_mismatch", httpStatus: 201 },
      member: "not_touched",
      cleanup: {
        session: "not_opened",
        member: "not_touched",
        confirmed: true,
      },
    });
    expect(world.mails).toHaveLength(0);
    expect(
      world.routes.filter((route) => route.includes("/api/tenant/users")),
    ).toEqual([]);
  });

  it("stops with tenant_create_failed and invites no member when tenant creation is refused", async () => {
    const world = new World({ createTenant: false });
    world.tamper = async (route, answer) =>
      route === "api POST /api/platform-admin/tenants"
        ? withSha(
            Response.json(
              { error: { code: "TENANT_CODE_CONFLICT" } },
              { status: 409 },
            ),
          )
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      outcome: "failed",
      tenant: "not_touched",
      failure: {
        step: "tenant",
        code: "tenant_create_failed",
        httpStatus: 409,
      },
      member: "not_touched",
      cleanup: {
        session: "not_opened",
        member: "not_touched",
        confirmed: true,
      },
    });
    expect(world.mails).toHaveLength(0);
    expect(
      world.routes.filter((route) => route.includes("/api/tenant/users")),
    ).toEqual([]);
  });

  it.each([
    ["GITHUB_ACTIONS", undefined],
    ["DEV_GCP_PROJECT_ID", "another-project"],
    ["DEV_GCP_REGION", "asia-east1"],
    ["EXPECTED_RUNTIME_SHA", "a1b2c3d"],
    ["EXPECTED_RUNTIME_SHA", undefined],
    ["SECOND_TENANT_API_ID_TOKEN", undefined],
    ["SECOND_TENANT_ADMIN_ID_TOKEN", " "],
    ["SECOND_TENANT_TIME_LIMIT_SECONDS", "0"],
    ["SECOND_TENANT_TIME_LIMIT_SECONDS", "2401"],
    ["SECOND_TENANT_TIME_LIMIT_SECONDS", "ten"],
  ])("%s is %s", async (name, value) => {
    const world = new World();
    world.env[name] = value;
    expect(await world.run()).toBe(1);
    expect(world.routes).toEqual([]);
    expect(world.childEnv()).toBeNull();
    expect(world.printed.join("\n")).toContain(
      name.startsWith("DEV_GCP") ? "project and region" : name.slice(0, 6),
    );
  });

  it.each([[[]], [["run"]], [["run", "--"]], [["run", "node"]], [["issue"]]])(
    "the arguments are %j",
    async (args) => {
      const world = new World();
      expect(await world.command(args)).toBe(1);
      expect(world.routes).toEqual([]);
    },
  );
});

describe("the version of every response", () => {
  /** Every route a complete run uses, read from a run and not from a list. */
  async function routesOfARun(
    createTenant: boolean,
    prepare?: (world: World) => Promise<unknown>,
  ) {
    const world = new World({ createTenant });
    await prepare?.(world);
    expect(await world.run()).toBe(0);
    return [...new Set(world.routes)];
  }

  it.each([
    ["is missing", null],
    ["is another one", OTHER_SHA],
  ])(
    "stops the run when it %s",
    async (_name, sha) => {
      const fresh = await routesOfARun(false);
      const again = await routesOfARun(true, (world) =>
        world.addSignedInMember(SECOND_TENANT_ID),
      );
      expect(fresh).toContain("api POST /api/platform-admin/tenants");
      expect(fresh).toContain("tenant POST /api/auth/tenant/password-login");
      expect(again).toContain(
        "api POST /api/tenant/users/:id/invitation/resend",
      );
      const checked: string[] = [];
      for (const [routes, leftover] of [
        [fresh, false],
        [again.filter((route) => !fresh.includes(route)), true],
      ] as const)
        for (const route of routes) {
          const world = new World({ createTenant: leftover });
          if (leftover) await world.addSignedInMember(SECOND_TENANT_ID);
          const afterCommand =
            route === "api POST /api/auth/logout" ||
            route === "api GET /api/auth/session";
          world.tamper = async (asked, answer) =>
            asked === route &&
            // The admin sign-in reads this route too, before the command.
            (!afterCommand || world.childEnv() !== null)
              ? withSha(await answer(), sha)
              : answer();
          const code = await world.run();
          const { failure, cleanup } = world.receipt();
          expect([route, code, failure?.code]).toEqual([
            route,
            1,
            "deployment_mismatch",
          ]);
          // The command never starts on a deployment that is not the expected one.
          const cleaning =
            afterCommand || route === "api POST /api/tenant/users/:id/role";
          if (!cleaning)
            expect([route, world.childEnv()]).toEqual([route, null]);
          expect([route, cleanup.session]).not.toContain("still_open");
          // Its answer carries the token, which must not be lost with it.
          if (route === "tenant POST /api/auth/tenant/password-login")
            expect(cleanup.session).toBe("revoked");
          for (const token of world.memberTokens)
            expect(await world.sessionStatus(token)).toBe(401);
          // Whoever was made before the stop is closed all the same.
          if (world.writes.some((entry) => entry.includes("/api/tenant/users")))
            expect([route, world.members().map((row) => row.status)]).toEqual([
              route,
              ["suspended"],
            ]);
          checked.push(route);
        }
      expect(checked.length).toBeGreaterThanOrEqual(11);
    },
    60_000,
  );

  it("still signs out an admin session whose sign-in answered with another version", async () => {
    const world = new World();
    world.tamper = async (route, answer) =>
      route.startsWith("admin ")
        ? withSha(await answer(), OTHER_SHA)
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.adminTokens).toHaveLength(1);
    expect(await world.sessionStatus(world.adminTokens[0]!)).toBe(401);
    expect(world.writes).toEqual([]);
  });
});

describe("the session is not handed over when the readback shows", () => {
  const change: [string, (data: any) => void][] = [
    ["another tenant", (data) => (data.identity.tenant_id = OWN_TENANT)],
    ["another role", (data) => (data.identity.roles = ["tenant_admin"])],
    ["a second role", (data) => data.identity.roles.push("tenant_admin")],
    ["no role", (data) => (data.identity.roles = [])],
    [
      "no tenant:billing:read",
      (data) =>
        (data.identity.scopes = data.identity.scopes.filter(
          (scope: string) => scope !== "tenant:billing:read",
        )),
    ],
    ["another realm", (data) => (data.identity.realm = "platform")],
    ["an inactive session", (data) => (data.active = false)],
    ["no identity", (data) => delete data.identity],
  ];
  it.each(change)("%s", async (_name, edit) => {
    const world = new World();
    world.tamper = async (route, answer) => {
      if (route !== "tenant GET /api/auth/session") return answer();
      const { response, body } = await json(answer);
      edit(body.data);
      return replaceBody(response, body);
    };
    expect(await world.run()).toBe(1);
    expect(world.childEnv()).toBeNull();
    expect(world.receipt()).toMatchObject({
      failure: { step: "read_back", code: "session_mismatch" },
      cleanup: { session: "revoked", member: "suspended", confirmed: true },
    });
    await expectClosed(world);
  });
});

describe("the account is closed when", () => {
  const closed = {
    session: "revoked",
    member: "suspended",
    adminSessions: "closed",
    confirmed: true,
  };

  it("the command fails", async () => {
    const world = new World();
    expect(await world.run("process.exit(3)")).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "command", code: "command_failed" },
      commandExitCode: 3,
      cleanup: closed,
    });
    await expectClosed(world);
  });

  it("the command cannot be started", async () => {
    const world = new World();
    expect(await world.command(["run", "--", "/no/such/program"])).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "command", code: "command_not_started" },
      cleanup: closed,
    });
    await expectClosed(world);
  });

  it("the command takes too long, also when it ignores the request to stop", async () => {
    const world = new World();
    world.env.SECOND_TENANT_TIME_LIMIT_SECONDS = "1";
    expect(
      await world.run(
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)',
      ),
    ).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "command", code: "command_timeout" },
      cleanup: closed,
    });
    await expectClosed(world);
  });

  it("the run is interrupted while the command works", async () => {
    const world = new World();
    const interrupt = new AbortController();
    const running = world.run("setInterval(() => {}, 1000)", {
      interrupt: interrupt.signal,
    });
    await vi.waitFor(() => expect(world.childEnv()).not.toBeNull(), 10_000);
    interrupt.abort();
    expect(await running).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "command", code: "interrupted" },
      cleanup: closed,
    });
    await expectClosed(world);
  });

  it("the mail does not arrive", async () => {
    const world = new World();
    const ask = world.mailbox;
    world.mailbox = async (request, timeoutMs) => {
      if (request.mode === "observe")
        throw new MailboxHelperError("message_not_found_before_deadline");
      return ask(request, timeoutMs);
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "mail", code: "mail_timeout" },
      cleanup: { ...closed, session: "not_opened" },
    });
    expect(world.childEnv()).toBeNull();
    await expectClosed(world);
  });

  it("the run is interrupted while it waits for the mail", async () => {
    const world = new World();
    const interrupt = new AbortController();
    const ask = world.mailbox;
    world.mailbox = async (request, timeoutMs) => {
      if (request.mode !== "observe") return ask(request, timeoutMs);
      setTimeout(() => interrupt.abort(), 30);
      return new Promise(() => undefined);
    };
    expect(await world.run("", { interrupt: interrupt.signal })).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "mail", code: "interrupted" },
      cleanup: { ...closed, session: "not_opened" },
    });
    await expectClosed(world);
  });

  it.each([
    "api POST /api/tenant/users",
    "tenant POST /api/auth/tenant/invitation/accept-with-password",
    "tenant POST /api/auth/tenant/password-login",
    "tenant GET /api/auth/session",
  ])("the run is interrupted during %s", async (route) => {
    const world = new World();
    const interrupt = new AbortController();
    world.tamper = async (asked, answer) => {
      if (asked !== route) return answer();
      interrupt.abort();
      // The cleanup must wait for this answer, or it finds nothing to close.
      await new Promise((resolve) => setTimeout(resolve, 30));
      return answer();
    };
    expect(await world.run("", { interrupt: interrupt.signal })).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { code: "interrupted" },
      cleanup: { member: "suspended", confirmed: true },
    });
    expect(world.childEnv()).toBeNull();
    await expectClosed(world);
  });

  it("the invitation was not delivered", async () => {
    const world = new World();
    world.deliver = "failed";
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "member", code: "invitation_not_delivered" },
      cleanup: { ...closed, session: "not_opened" },
    });
    await expectClosed(world);
  });

  it("the invitation request got no answer", async () => {
    const world = new World();
    world.tamper = async (route, answer) => {
      const response = await answer();
      if (route === "api POST /api/tenant/users")
        throw new Error(`${ERROR_WORDS}: ${RECIPIENT}`);
      return response;
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "member", code: "request_failed" },
      cleanup: { ...closed, session: "not_opened" },
    });
    await expectClosed(world);
  });

  it("the invitation is refused, which leaves nothing to close", async () => {
    const world = new World();
    world.tamper = async (route, answer) =>
      route === "api POST /api/tenant/users"
        ? withSha(Response.json({ error: { code: "X" } }, { status: 409 }))
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "member", code: "invitation_refused", httpStatus: 409 },
      member: "not_touched",
      cleanup: { member: "not_touched", confirmed: true },
    });
    expect(world.members()).toEqual([]);
  });

  it.each([
    [
      "api POST /api/tenant/users/:id/role",
      "member",
      "invitation_refused",
      "not_opened",
    ],
    [
      "api POST /api/tenant/users/:id/invitation/resend",
      "member",
      "invitation_refused",
      "not_opened",
    ],
    [
      "tenant POST /api/auth/tenant/invitation/accept-with-password",
      "password",
      "password_refused",
      "not_opened",
    ],
    [
      "tenant POST /api/auth/tenant/password-login",
      "sign_in",
      "sign_in_refused",
      "not_opened",
    ],
  ])("%s is refused", async (route, step, code, session) => {
    const world = new World();
    await world.addSignedInMember(SECOND_TENANT_ID);
    let refused = false;
    world.tamper = async (asked, answer) => {
      if (asked !== route || refused) return answer();
      refused = true;
      return withSha(Response.json({ error: { code: "X" } }, { status: 403 }));
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step, code, httpStatus: 403 },
      member: "taken_over",
      cleanup: { ...closed, session },
    });
    expect(world.childEnv()).toBeNull();
    await expectClosed(world);
  });

  it.each<[string, (mail: any) => void, string]>([
    ["an old mail", (mail) => (mail.uid = 1), "mail_unexpected"],
    [
      "another recipient",
      (mail) => (mail.recipients = [MAILBOX]),
      "mail_unexpected",
    ],
    [
      "another subject",
      (mail) => (mail.subject = "Reset your DRTS password"),
      "mail_unexpected",
    ],
    [
      "another invitation's expiry",
      (mail) => (mail.expires_at = "2026-01-01T00:00:00.000Z"),
      "mail_unexpected",
    ],
    [
      "a link to another site",
      (mail) => (mail.link = mail.link.replace(TENANT, "https://evil.test")),
      "mail_unexpected",
    ],
  ])("the mailbox gives %s", async (_name, edit, code) => {
    const world = new World();
    await world.addMember(OWN_TENANT); // so that UID 1 is before the baseline
    const ask = world.mailbox;
    world.mailbox = async (request, timeoutMs) => {
      const answer = await ask(request, timeoutMs);
      if (request.mode === "observe") edit(answer);
      return answer;
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "mail", code },
      cleanup: { ...closed, session: "not_opened" },
    });
    expect(world.routes).not.toContain(
      "tenant POST /api/auth/tenant/invitation/accept-with-password",
    );
    await expectClosed(world);
  });

  it("the sign-in gives no session cookie", async () => {
    const world = new World();
    world.tamper = async (route, answer) => {
      const response = await answer();
      return route === "tenant POST /api/auth/tenant/password-login"
        ? withSha(Response.json({ authenticated: true }))
        : response;
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      failure: { step: "sign_in", code: "no_session_cookie" },
      cleanup: { session: "unknown", member: "suspended", confirmed: false },
    });
  });

  it("the command leaves a program behind, which is stopped too", async () => {
    const world = new World();
    const pidFile = path.join(world.directory, "pid");
    expect(
      await world.run(
        `const left = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(left.pid)); left.unref(); process.exit(0)`,
      ),
    ).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5_000);
  });
});

describe("the result is a failure when the cleanup is not confirmed:", () => {
  const isSuspend = (route: string, world: World) =>
    route === "api POST /api/tenant/users/:id/role" &&
    world.childEnv() !== null;

  it("the suspension is refused", async () => {
    const world = new World();
    world.tamper = async (route, answer) =>
      isSuspend(route, world)
        ? withSha(Response.json({ error: { code: "X" } }, { status: 500 }))
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.receipt()).toMatchObject({
      outcome: "failed",
      failure: { step: "cleanup", code: "cleanup_not_confirmed" },
      commandExitCode: 0,
      cleanup: {
        session: "revoked",
        member: "still_active",
        confirmed: false,
      },
    });
    expect(world.printed.join("\n")).toMatch(/cleanup command/i);
  });

  it("the suspension is answered but not stored", async () => {
    const world = new World();
    world.tamper = async (route, answer) =>
      isSuspend(route, world)
        ? withSha(Response.json({ data: { status: "suspended" } }))
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.receipt().cleanup.member).toBe("still_active");
  });

  it("the member is no longer the one this run made", async () => {
    const world = new World();
    world.tamper = async (route, answer) => {
      if (route !== "api GET /api/tenant/users" || !world.childEnv())
        return answer();
      const { response, body } = await json(answer);
      for (const item of body.data.items) item.role_code = "tenant_admin";
      return replaceBody(response, body);
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt().cleanup).toMatchObject({
      member: "unknown",
      confirmed: false,
    });
    expect(
      world.writes.filter((route) => route.endsWith("/role")),
    ).toHaveLength(0);
  });

  it.each<[string, () => Response]>([
    ["still answers", () => Response.json({ data: { active: true } })],
    [
      "cannot be asked, because Cloud Run refuses the caller",
      () => new Response("<html>Unauthorized</html>", { status: 401 }),
    ],
    [
      "gets a server error",
      () => Response.json({ error: { code: "X" } }, { status: 500 }),
    ],
  ])("the session %s", async (_name, answered) => {
    const world = new World();
    world.tamper = async (route, answer) =>
      route === "api GET /api/auth/session" &&
      world.members()[0]?.status === "suspended"
        ? withSha(answered())
        : answer();
    expect(await world.run()).toBe(1);
    const { cleanup } = world.receipt();
    expect(["still_open", "unknown"]).toContain(cleanup.session);
    expect(cleanup).toMatchObject({ member: "suspended", confirmed: false });
  });

  it("an admin session stays open", async () => {
    const world = new World();
    world.tamper = async (route, answer) =>
      route === "api POST /api/auth/logout" &&
      world.members()[0]?.status === "suspended"
        ? withSha(Response.json({}, { status: 503 }))
        : answer();
    expect(await world.run()).toBe(1);
    expect(world.receipt().cleanup).toMatchObject({
      session: "revoked",
      member: "suspended",
      adminSessions: "may_be_open",
      confirmed: false,
    });
  });

  it("nobody knows whether the member was created", async () => {
    const world = new World();
    world.tamper = async (route, answer) => {
      if (route === "api POST /api/tenant/users") throw new Error(ERROR_WORDS);
      return answer();
    };
    expect(await world.run()).toBe(1);
    expect(world.receipt().cleanup).toMatchObject({
      member: "unknown",
      confirmed: false,
    });
  });

  it("the receipt cannot be saved", async () => {
    const world = new World();
    rmSync(world.directory, { recursive: true });
    writeFileSync(world.directory, "a file, not a directory");
    expect(await world.command(["run", "--", process.execPath, "-e", ""])).toBe(
      1,
    );
    // Found out before anything is created.
    expect(world.writes).toEqual([]);
  });
});

it("a lost answer to the suspension is no failure once the list shows it", async () => {
  const world = new World();
  world.tamper = async (route, answer) => {
    const response = await answer();
    if (route === "api POST /api/tenant/users/:id/role")
      throw new Error(ERROR_WORDS);
    return response;
  };
  expect(await world.run()).toBe(0);
  await expectClosed(world);
});

it("a refused sign-out alone is no failure once the API rejects the session", async () => {
  const world = new World();
  let refused = 0;
  world.tamper = async (route, answer) => {
    if (route !== "api POST /api/auth/logout" || refused++ > 0) return answer();
    return withSha(Response.json({}, { status: 503 }));
  };
  expect(await world.run()).toBe(0);
  expect(refused).toBeGreaterThan(1);
  await expectClosed(world);
});

describe("the separate cleanup command", () => {
  it("closes what a killed run left behind", async () => {
    const world = new World();
    const left = await world.addSignedInMember(SECOND_TENANT_ID);
    expect(await world.command(["cleanup"])).toBe(0);
    expect(world.members()[0]!.status).toBe("suspended");
    expect(await world.sessionStatus(left.token)).toBe(401);
    expect(world.mails).toHaveLength(1);
    expect(world.receipt("cleanup.json")).toMatchObject({
      command: "cleanup",
      outcome: "passed",
      cleanup: {
        member: "suspended",
        adminSessions: "closed",
        confirmed: true,
      },
    });
    for (const token of world.adminTokens)
      expect(await world.sessionStatus(token)).toBe(401);
  });

  it("does nothing when the dedicated tenant does not exist yet", async () => {
    const world = new World({ createTenant: false });
    expect(await world.command(["cleanup"])).toBe(0);
    expect(world.receipt("cleanup.json")).toMatchObject({
      command: "cleanup",
      outcome: "passed",
      cleanup: { member: "not_found", confirmed: true },
    });
    expect(world.writes).toEqual([]);
  });

  it("refuses to touch a same-code tenant with a different name during cleanup", async () => {
    const world = new World({ createTenant: false });
    world.setTenant(SECOND_TENANT_ID, "active", {
      code: SECOND_TENANT_SPEC.code,
      name: "Existing Customer Tenant",
    });
    expect(await world.command(["cleanup"])).toBe(1);
    expect(world.receipt("cleanup.json")).toMatchObject({
      command: "cleanup",
      outcome: "failed",
      failure: { step: "cleanup", code: "cleanup_not_confirmed" },
      cleanup: { member: "unknown", confirmed: false },
    });
    expect(
      world.routes.filter((route) => route.includes("/api/tenant/users")),
    ).toEqual([]);
    expect(world.writes).toEqual([]);
  });

  it("has nothing to do when there is no member or it is already closed", async () => {
    const world = new World();
    expect(await world.command(["cleanup"])).toBe(0);
    expect(world.receipt("cleanup.json").cleanup.member).toBe("not_found");
    expect(await world.run()).toBe(0);
    const writes = world.writes.length;
    expect(await world.command(["cleanup"])).toBe(0);
    expect(world.writes).toHaveLength(writes);
  });

  it("confirms nothing when it cannot tell whose account to look for", async () => {
    const world = new World();
    await world.addSignedInMember(SECOND_TENANT_ID);
    world.allowed.clear();
    expect(await world.command(["cleanup"])).toBe(1);
    expect(world.receipt("cleanup.json")).toMatchObject({
      failure: { code: "recipient_not_allowed" },
      cleanup: { confirmed: false },
    });
  });

  it("does not change another person's record, and says so", async () => {
    const world = new World();
    await world.addMember(SECOND_TENANT_ID, { displayName: "A person" });
    const before = world.members();
    expect(await world.command(["cleanup"])).toBe(1);
    expect(world.members()).toEqual(before);
    expect(world.writes).toEqual([]);
    expect(world.receipt("cleanup.json").cleanup.member).toBe("unknown");
  });

  it("still closes the account when a response has another version, but fails", async () => {
    const world = new World();
    await world.addSignedInMember(SECOND_TENANT_ID);
    world.tamper = async (route, answer) =>
      route === "api GET /api/tenant/users"
        ? withSha(await answer(), OTHER_SHA)
        : answer();
    expect(await world.command(["cleanup"])).toBe(1);
    expect(world.members()[0]!.status).toBe("suspended");
    expect(world.receipt("cleanup.json").failure?.code).toBe(
      "deployment_mismatch",
    );
  });

  it("still closes the account when a service was deployed since, but fails", async () => {
    const world = new World();
    await world.addSignedInMember(SECOND_TENANT_ID);
    world.deployed.tenant = OTHER_SHA;
    expect(await world.command(["cleanup"])).toBe(1);
    expect(world.members()[0]!.status).toBe("suspended");
  });
});

describe("what is printed and saved", () => {
  it("hides the session, links and addresses in the command's own output", async () => {
    const world = new World();
    expect(
      await world.run(`
        const cookie = process.env.${SECOND_TENANT_SESSION_ENV};
        console.log("plain line");
        console.log("cookie: drts_tenant_session=" + cookie);
        console.error(JSON.stringify({ cookie, half: "x" + cookie + "y" }));
        console.log("${TENANT}/invite?token=ti_planted-token-0123456789");
        console.log("mail to ${RECIPIENT} and someone.else@example.com");
        process.stdout.write(cookie.slice(0, 40));
        setTimeout(() => process.stdout.write(cookie.slice(40) + " no newline"), 50);
      `),
    ).toBe(0);
    const output = world.printed.join("\n");
    expect(output).toContain("plain line");
    expect(output).toContain("no newline");
    expect(output).not.toContain("ti_planted-token");
    expect(output).not.toContain("someone.else");
    // The checks after every case look for the real values.
    expect(world.secrets.has(world.memberTokens[0]!)).toBe(true);
    expect(world.secrets.size).toBeGreaterThanOrEqual(10);
  });

  it.each<[string, (world: World) => void]>([
    [
      "the API",
      (world) => {
        world.tamper = async (route, answer) => {
          const response = await answer();
          if (route !== "tenant POST /api/auth/tenant/password-login")
            return response;
          return withSha(
            Response.json(
              { error: { code: [...world.secrets].join(" "), message: "x" } },
              { status: 500 },
            ),
          );
        };
      },
    ],
    [
      "the network",
      (world) => {
        world.tamper = async (route, answer) => {
          const response = await answer();
          if (route !== "tenant POST /api/auth/tenant/password-login")
            return response;
          throw new Error([...world.secrets].join(" "));
        };
      },
    ],
    [
      "the mailbox",
      (world) => {
        const ask = world.mailbox;
        world.mailbox = async (request, timeoutMs) => {
          if (request.mode === "observe")
            throw new Error([...world.secrets].join(" "));
          return ask(request, timeoutMs);
        };
      },
    ],
  ])("repeats nothing from an error of %s", async (_name, arrange) => {
    const world = new World();
    arrange(world);
    expect(await world.run()).toBe(1);
    expect(world.receipt().failure).not.toBeNull();
    expect(world.members()[0]!.status).toBe("suspended");
  });
});

describe("the product facts this relies on", () => {
  it("lets one address be a member of two tenants, once each", async () => {
    const world = new World();
    await world.addMember(OWN_TENANT);
    await world.addMember(SECOND_TENANT_ID);
    await expect(
      Promise.resolve().then(() => world.addMember(SECOND_TENANT_ID)),
    ).rejects.toMatchObject({ code: "TENANT_USER_EXISTS" });
    expect(world.members(OWN_TENANT)).toHaveLength(1);
    expect(world.members(SECOND_TENANT_ID)).toHaveLength(1);
  });

  it("answers tenant_viewer with the expected 404 and 403 for the other tenant's documents", async () => {
    const world = new World({ createTenant: false });
    const { invoiceId, jobId } = await otherTenantsDocuments(world);
    let server: Server | undefined;
    try {
      // The command is another process, so it reaches the console by loopback.
      server = createServer((request, response) => {
        void world
          .fetch(`${TENANT}${request.url}`, {
            headers: { cookie: request.headers.cookie ?? "" },
          })
          .then(async (answer) => {
            response.writeHead(answer.status);
            response.end(await answer.text());
          });
      }).listen(0, "127.0.0.1");
      await new Promise((ready) => server!.once("listening", ready));
      const { port } = server.address() as AddressInfo;
      const results = path.join(world.directory, "results");
      expect(
        await world.run(`
          const headers = { cookie: "drts_tenant_session=" + process.env.${SECOND_TENANT_SESSION_ENV} };
          (async () => {
            const rows = [];
            for (const name of ["invoices", "invoices/${invoiceId}", "reports/${jobId}/artifact"]) {
              const answer = await fetch("http://127.0.0.1:${port}/control-plane-proxy/tenant/" + name, { headers });
              const body = await answer.json();
              rows.push([answer.status, body.error?.code ?? null, body.data?.items?.length ?? null]);
            }
            require("node:fs").writeFileSync(${JSON.stringify(results)}, JSON.stringify(rows));
          })();
        `),
      ).toBe(0);
      expect(JSON.parse(readFileSync(results, "utf8"))).toEqual([
        [200, null, 0],
        [404, "NOT_FOUND", null],
        [403, "REPORT_JOB_TENANT_SCOPE_FORBIDDEN", null],
      ]);
    } finally {
      server?.closeAllConnections();
      server?.close();
    }
    // The owner still gets the invoice: it exists, the other tenant is refused.
    expect(
      (await world.billing.getTenantInvoiceFresh(INVOICE_OWNER, invoiceId))
        .invoiceId,
    ).toBe(invoiceId);
  });

  it("would refuse a session without the two read scopes earlier, for another reason", async () => {
    const world = new World();
    const { invoiceId, jobId } = await otherTenantsDocuments(world);
    const { token } = await world.addSignedInMember(SECOND_TENANT_ID);
    const ask = (cookie: string) =>
      askForTheOtherTenantsDocuments(world, cookie, invoiceId, jobId);
    expect(await ask(token)).toEqual({
      invoiceList: [200, null],
      invoiceDetail: [404, "NOT_FOUND"],
      report: [403, "REPORT_JOB_TENANT_SCOPE_FORBIDDEN"],
    });
    // Every tenant role in the catalogue has both scopes, and the API refuses a
    // session that differs from its role, so this one has to be made up.
    const payload = world.jwt.verify(token)!;
    vi.spyOn(world.jwt, "verifyAccessToken").mockResolvedValue({
      ...payload,
      scopes: payload.scopes.filter(
        (scope) => !["tenant:billing:read", "reports:read"].includes(scope),
      ),
    });
    expect(await ask(token)).toEqual({
      invoiceList: [403, "AUTH_SCOPE_DENIED"],
      invoiceDetail: [403, "AUTH_SCOPE_DENIED"],
      report: [403, "AUTH_SCOPE_DENIED"],
    });
  });
});

describe("the program", () => {
  it("turns the first stop signal into an interruption and survives the next", () => {
    for (const name of ["SIGINT", "SIGTERM"]) {
      const target = new EventEmitter();
      const { signal, stop } = listenForInterrupt(target);
      expect(signal.aborted).toBe(false);
      target.emit(name);
      expect(signal.aborted).toBe(true);
      // Without a listener the next signal would end the process at once.
      expect(target.listenerCount(name)).toBe(1);
      stop();
      expect(target.listenerCount(name)).toBe(0);
    }
  });

  /** The way the guide calls it. `PATH` decides which `gcloud` it finds. */
  function start(env: NodeJS.ProcessEnv, cwd: string) {
    const repo = path.resolve(__dirname, "../../..");
    const tsx = createRequire(path.join(repo, "package.json")).resolve("tsx");
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(tsx).href,
        path.join(
          repo,
          "tests/e2e/shared-dev-second-tenant/second-tenant-session.ts",
        ),
        ...["run", "--", process.execPath, "-e", "console.log('started')"],
      ],
      { cwd, env, stdio: ["ignore", "pipe", "inherit"] },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text) => (output += text));
    const ended = new Promise<{ code: number | null; output: string }>(
      (resolve) => child.on("close", (code) => resolve({ code, output })),
    );
    return { child, ended };
  }

  it("refuses to work outside the hosted workflow", async () => {
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    const { ended } = start(env, new World().directory);
    expect(await ended).toEqual({
      code: 1,
      output: "GITHUB_ACTIONS: only the hosted workflow may run this.\n",
    });
  });

  it("ends by itself, with a receipt, when it is told to stop", async () => {
    const world = new World();
    const asked = path.join(world.directory, "asked");
    const bin = path.join(world.directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gcloud"),
      `#!/bin/sh\necho x >> ${asked}\nexec sleep 5\n`,
      { mode: 0o755 },
    );
    const { child, ended } = start(
      { ...world.env, PATH: `${bin}:/usr/bin:/bin` },
      world.directory,
    );
    await vi.waitFor(() => expect(existsSync(asked)).toBe(true), 20_000);
    child.kill("SIGTERM");
    const { code, output } = await ended;
    expect(code).toBe(1);
    expect(output).toContain("Stopped at deployment: interrupted.");
    const saved = path.join(
      world.directory,
      ".artifacts/shared-dev-second-tenant/receipt.json",
    );
    expect(JSON.parse(readFileSync(saved, "utf8"))).toMatchObject({
      // No stand-in was given to it, so this is the one test with this class.
      evidenceClass: "shared_dev_run",
      outcome: "failed",
      failure: { step: "deployment", code: "interrupted" },
      cleanup: { session: "not_opened", member: "not_touched" },
    });
  });
});
