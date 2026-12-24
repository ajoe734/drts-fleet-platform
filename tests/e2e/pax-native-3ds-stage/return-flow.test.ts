// @vitest-environment jsdom
/**
 * Offline checks of the ECPay 3DS return to the App's payment methods.
 *
 * REAL: the passenger web BFF route and return page, the payment controller
 * and service, EcpayPaymentProvider, the App's payment browser adapter and
 * payment screen, and every step in return-flow.ts.
 * SIMULATED: ECPay, the payment tables (in memory), sign-in, the system
 * browser and React Native's elements. The Playwright rehearsal in README.md
 * covers PostgreSQL, Chromium and the built web server.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from "node:http";
import { createRequire } from "node:module";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PassengerPaymentMethod } from "@drts/contracts";
import type { Dialog, Page } from "@playwright/test";
import { cleanup, render, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import { createElement, useEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { RequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import type { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { EcpayPaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { PaymentMethodController } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import type {
  PaymentMethodRepository,
  StoredPaymentMethod,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import * as bff from "../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route";
import { STAGE_TEST_CARD } from "../pax-psp-sandbox/evidence";
import {
  CANCELLED_CASE,
  CANDIDATE_SHA_ENV,
  COMPLETED_CASE,
  ORDER_RESULT_PATH,
  RUN_FLAG,
  UNREACHABLE_SERVER_NOTICE_URL,
  assertCandidateCheckout,
  assertReturnPage,
  assertStageEndpoints,
  buildReceipt,
  cancelStageThreeD,
  connectPassenger,
  createGuardedFetch,
  findReceiptLeak,
  forwardOrderResult,
  noteCallbackSecrets,
  prepareRun,
  runReturnCase,
  simulatedMerchant,
  writeReceipt,
  type BrowserVisit,
  type CapturedForm,
  type HostedFieldsComponent,
  type PreparedRun,
  type ReturnCaseRecord,
  type ReturnStatus,
} from "./return-flow";

// evidence.ts reads its directory once, when it is imported.
const evidenceDir = vi.hoisted(() => {
  const directory = `/tmp/pax-native-3ds-return-test-${process.pid}`;
  process.env.PAX_PSP_SANDBOX_EVIDENCE_DIR = directory;
  return directory;
});

const CANDIDATE = "a".repeat(40);
const REHEARSAL_ENV = {
  [RUN_FLAG]: "rehearsal",
  [CANDIDATE_SHA_ENV]: CANDIDATE,
  PSP_SANDBOX: "true",
  DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/scratch",
};

/** The payment tables. Only storage is replaced; the service above it is real. */
class MemoryPaymentMethods {
  claims: Array<{
    passengerId: string;
    idempotencyKey: string;
    methodId: string;
    outcome: string;
  }> = [];
  stored: StoredPaymentMethod[] = [];

  async list(passengerId: string): Promise<PassengerPaymentMethod[]> {
    return this.stored
      .filter((card) => card.drtsPassengerId === passengerId)
      .map(({ paymentMethodId, last4, cardType, expiryMonth, expiryYear }) => ({
        paymentMethodId,
        last4,
        cardType,
        expiryMonth,
        expiryYear,
        isDefault: true,
      }));
  }
  async claimBinding(passengerId: string, _psp: string, credential: string) {
    const claim = {
      passengerId,
      idempotencyKey: `pax:bind:${credential}`,
      methodId: randomUUID(),
      outcome: "pending",
    };
    this.claims.push(claim);
    return { ...claim, completed: null };
  }
  async bindingOutcome(_passengerId: string, key: string, outcome: string) {
    this.claims.find((claim) => claim.idempotencyKey === key)!.outcome =
      outcome;
  }
  async findBindingByMerchantMember(matches: (id: string) => boolean) {
    return (
      this.claims.find(
        (claim) => matches(claim.passengerId) && claim.outcome !== "failed",
      ) ?? null
    );
  }
  async findActionRequiredBinding(passengerId: string) {
    return this.findBindingByMerchantMember((id) => id === passengerId);
  }
  async completeBinding(
    passengerId: string,
    key: string,
    card: StoredPaymentMethod,
  ) {
    await this.bindingOutcome(passengerId, key, "completed");
    this.stored.push(card);
    return (await this.list(passengerId)).at(-1)!;
  }
  async remove(
    passengerId: string,
    id: string,
    beforeRemove: (card: StoredPaymentMethod) => Promise<void>,
  ) {
    const card = this.stored.find(
      (row) =>
        row.drtsPassengerId === passengerId && row.paymentMethodId === id,
    );
    if (!card) throw new ApiRequestError(404, "not_found", "Not found.");
    await beforeRemove(card);
    this.stored = this.stored.filter((row) => row !== card);
  }
}

const router = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: "synthetic-3ds-return",
};
const { AppRouterContext } = createRequire(
  path.resolve("apps/passenger-app-web/package.json"),
)(
  "next/dist/shared/lib/app-router-context.shared-runtime",
) as typeof import("next/dist/shared/lib/app-router-context.shared-runtime");

/** The card form is ECPay's page; here it only hands over a one-use credential. */
const SimulatedCardForm: HostedFieldsComponent = ({ client, onReady }) => {
  useEffect(() => {
    void client.getBindingSession().then(() =>
      onReady({
        status: "ready",
        port: {
          kind: "hosted",
          collectCredential: async () => ({
            providerToken: `SIMULATED_PAY_TOKEN_${randomUUID()}`,
          }),
          dispose: () => {},
        },
      }),
    );
  }, [client, onReady]);
  return null;
};

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe("ECPay 3DS return to the App's payment methods (offline)", () => {
  const servers: Server[] = [];
  let run: PreparedRun;
  let repository: MemoryPaymentMethods;
  let webOrigin: string;
  let apiOrigin: string;
  let PaymentMethodsPage: ComponentType;
  let api: { refuseRemoval: boolean };
  /** OrderResultURL requests exactly as the web server received them. */
  let received: Array<{ headers: IncomingMessage["headers"]; body: Buffer }>;
  let nativeFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  async function listen(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function startApi() {
    const accounts = {
      getMe: async (identity: RequestIdentity | null) => {
        if (!identity)
          throw new ApiRequestError(401, "unauthorized", "Sign in first.");
        return {
          account: {
            drtsPassengerId: identity.actorId,
            verifiedEmail: "passenger@example.com",
          },
        };
      },
    };
    const controller = new PaymentMethodController(
      new PaymentMethodService(
        repository as unknown as PaymentMethodRepository,
        { provider: run.provider, cipher: run.cipher },
      ),
      accounts as unknown as PassengerAccountService,
    );
    return listen(async (request, response) => {
      const url = new URL(request.url!, "http://api");
      const route = `${request.method} ${url.pathname.replace("/api/passenger-app", "")}`;
      const raw = await readBody(request);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
      // Test tokens name their passenger, so each request has one owner.
      const passengerId = /^Bearer token-of-(.+)$/.exec(
        request.headers.authorization ?? "",
      )?.[1];
      const identity = passengerId
        ? ({ actorId: passengerId } as RequestIdentity)
        : null;
      const answer = async () => {
        if (route === "GET /me")
          return { data: await accounts.getMe(identity) };
        if (route === "GET /payment-methods")
          return controller.list(
            identity,
            url.searchParams.get("binding_session") ?? undefined,
          );
        if (route === "POST /payment-methods")
          return controller.bind(identity, body);
        if (route === "POST /payment-methods/ecpay/order-result")
          return controller.verifyOrderResult(body);
        if (route.startsWith("DELETE /payment-methods/")) {
          if (api.refuseRemoval)
            throw new ApiRequestError(503, "payment_unavailable", "Down.");
          return controller.remove(identity, route.split("/").at(-1)!);
        }
        throw new ApiRequestError(404, "not_found", route);
      };
      const [status, payload] = await answer().then(
        (value) => [200, value] as const,
        (error: ApiRequestError) =>
          [error.getStatus(), error.getResponse()] as const,
      );
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(deepToSnakeCase(payload)));
    });
  }

  function startWeb() {
    return listen(async (request, response) => {
      const body = await readBody(request);
      const url = new URL(request.url!, `http://${request.headers.host}`);
      if (url.pathname === ORDER_RESULT_PATH)
        received.push({ headers: request.headers, body });
      const verb = request.method as "GET" | "POST";
      const reply = await bff[verb](
        new NextRequest(url, {
          method: verb,
          headers: request.headers as Record<string, string>,
          ...(verb === "POST" ? { body: new Uint8Array(body) } : {}),
        }),
        {
          params: Promise.resolve({
            path: url.pathname.replace("/api/passenger-app/", "").split("/"),
          }),
        },
      );
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
  }

  beforeEach(async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("GITHUB_ACTIONS", "false");
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    received = [];
    repository = new MemoryPaymentMethods();
    api = { refuseRemoval: false };
    router.push.mockReset();
    nativeFetch = vi.fn<typeof fetch>(globalThis.fetch);
    vi.stubGlobal("fetch", nativeFetch);
    run = prepareRun(REHEARSAL_ENV);
    apiOrigin = await startApi();
    webOrigin = await startWeb();
    vi.stubEnv("DRTS_API_URL", apiOrigin);
    // The page uses site-relative URLs, which a browser would resolve itself.
    const guarded = globalThis.fetch;
    vi.stubGlobal("fetch", ((input, init) =>
      typeof input === "string" && input.startsWith("/")
        ? guarded(`${webOrigin}${input}`, init)
        : guarded(input, init)) as typeof fetch);
    const page = path.resolve(
      "apps/passenger-app-web/app/account/payment-methods/page.tsx",
    );
    PaymentMethodsPage = (
      (await import(/* @vite-ignore */ page)) as { default: ComponentType }
    ).default;
  }, 60_000);

  afterEach(async () => {
    cleanup();
    // No test in this block may leave this machine.
    const contactedElsewhere = nativeFetch.mock.calls.filter(
      ([input]) => new URL(String(input)).hostname !== "127.0.0.1",
    );
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    rmSync(evidenceDir, { recursive: true, force: true });
    expect(contactedElsewhere).toEqual([]);
    expect(run.outbound).toEqual({ ecpay: 0, refusedHosts: [] });
  });

  /** The form ECPay's page submits, with escapes a re-encoder would change. */
  function orderResultForm(outcome: ReturnStatus): CapturedForm {
    const value = encodeURIComponent(run.simulated!.resultData(outcome));
    return {
      method: "POST",
      url: run.simulated!.pending!.orderResultUrl,
      contentType: "application/x-www-form-urlencoded",
      origin: "https://cc-stage.ecpay.com.tw",
      body: Buffer.from(
        `Note=a+b%20c&ResultData=${value.replaceAll("%2F", "%2f")}`,
      ),
    };
  }

  async function readReturnPage(returnUrl: string, status: ReturnStatus) {
    const { pathname, search } = new URL(returnUrl);
    window.history.replaceState({}, "", `${pathname}${search}`);
    const view = render(
      createElement(
        AppRouterContext.Provider,
        { value: router },
        createElement(PaymentMethodsPage),
      ),
    );
    const read = () => ({
      path: window.location.pathname,
      appLink:
        within(view.container)
          .queryByRole("link", { name: "返回 App 付款方式" })
          ?.getAttribute("href") ?? "",
      text: view.container.textContent ?? "",
    });
    await vi.waitFor(() => assertReturnPage(read(), status), 10_000);
    const { appLink } = read();
    view.unmount();
    return appLink;
  }

  /** Finishes 3DS, follows the redirect and the page, then taps or closes. */
  function finish3ds(
    outcome: ReturnStatus,
    options: { leave?: "tap" | "close"; beforeReturn?: () => unknown } = {},
  ) {
    return async (
      _url: string,
      bindCardIds: Set<string>,
    ): Promise<BrowserVisit> => {
      const form = orderResultForm(outcome);
      noteCallbackSecrets(form, run, bindCardIds);
      const orderResult = await forwardOrderResult(form, webOrigin);
      const appLink = await readReturnPage(orderResult.returnUrl, outcome);
      await options.beforeReturn?.();
      return {
        orderResult,
        session:
          options.leave === "close"
            ? { type: "cancel" }
            : { type: "success", url: appLink },
      };
    };
  }

  function returnCase(
    name: string,
    visit: Parameters<typeof runReturnCase>[0]["visit"],
    passengerId = `passenger-${randomUUID()}`,
  ): Promise<ReturnCaseRecord> {
    return runReturnCase({
      name,
      passengerId,
      connection: connectPassenger(apiOrigin, `token-of-${passengerId}`),
      hostedFields: SimulatedCardForm,
      visit,
      provider: run.provider,
      redactor: run.redactor,
    });
  }

  it("completed: the form reaches the BFF unchanged, and the same passenger's list shows the card", async () => {
    let form!: CapturedForm;
    let strangerSees: unknown;
    const record = await returnCase(COMPLETED_CASE, async (_url, ids) => {
      form = orderResultForm("completed");
      noteCallbackSecrets(form, run, ids);
      const orderResult = await forwardOrderResult(form, webOrigin);
      const url = await readReturnPage(orderResult.returnUrl, "completed");
      strangerSees = (
        await connectPassenger(
          apiOrigin,
          "token-of-stranger",
        ).client.getMethods()
      ).methods;
      return { orderResult, session: { type: "success", url } };
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.body.equals(form.body)).toBe(true);
    expect(received[0]!.headers).toMatchObject({
      accept: expect.stringContaining("text/html"),
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://cc-stage.ecpay.com.tw",
    });
    expect(received[0]!.headers.cookie).toBeUndefined();
    expect(record).toMatchObject({
      orderResultStatus: 303,
      ecpay3ds: "completed",
      returnedBy: "app_link",
      listReadsAfterReturn: [200],
      methodsBefore: 0,
      methodsAfter: 1,
      bound: true,
      boundCardLast4: STAGE_TEST_CARD.last4,
      appShowsSuccess: true,
      failure: null,
      cleanup: { attempted: true, removedByApi: 1, confirmed: true },
    });
    expect(strangerSees).toEqual([]);
    expect(repository.stored).toEqual([]);
    // A passenger without a web session is not sent to the web login.
    expect(router.push).not.toHaveBeenCalled();
    // Bind, void the small authorization, then remove the card.
    expect(run.simulated!.requests).toEqual([
      "GetTokenbyBindingCard",
      "CreateBindCard",
      "DoAction",
      "DeleteMemberBindCard",
    ]);
  });

  it.each(["failed", "unknown"] as const)(
    "%s: the App reads the list again and stays unconfirmed",
    async (outcome) => {
      const record = await returnCase(outcome, finish3ds(outcome));
      expect(record).toMatchObject({
        orderResultStatus: 303,
        ecpay3ds: outcome,
        returnedBy: "app_link",
        listReadsAfterReturn: [200],
        methodsAfter: 0,
        bound: false,
        appShowsSuccess: false,
        appMessage: expect.stringContaining("仍待確認"),
        failure: null,
        cleanup: { attempted: true, confirmed: true },
      });
    },
  );

  it("a completed answer without the card in the server list is not a success", async () => {
    const record = await returnCase(
      "removed-elsewhere",
      finish3ds("completed", {
        beforeReturn: () => {
          repository.stored = [];
        },
      }),
    );
    expect(record).toMatchObject({
      ecpay3ds: "completed",
      returnedBy: "app_link",
      methodsAfter: 0,
      bound: false,
      appShowsSuccess: false,
      failure: null,
      // ECPay still holds the card, so it is removed there directly.
      cleanup: { removedByApi: 0, removedDirectly: 1, confirmed: true },
    });
  });

  it("closing the browser by hand after 3DS still finds the card in the list", async () => {
    const record = await returnCase(
      "closed-by-hand",
      finish3ds("completed", { leave: "close" }),
    );
    expect(record).toMatchObject({
      returnedBy: "browser_closed",
      listReadsAfterReturn: [200],
      bound: true,
      appShowsSuccess: true,
      failure: null,
    });
  });

  it("cancelling before 3DS finishes binds nothing", async () => {
    const record = await returnCase(CANCELLED_CASE, async () => ({
      session: { type: "cancel" },
    }));
    expect(received).toEqual([]);
    expect(record).toMatchObject({
      orderResultStatus: null,
      ecpay3ds: null,
      returnedBy: "browser_closed",
      listReadsAfterReturn: [200],
      bound: false,
      appShowsSuccess: false,
      appMessage: expect.stringContaining("已取消驗證"),
      failure: null,
      cleanup: { attempted: true, removedByApi: 0, confirmed: true },
    });
  });

  it("a failure after the card was bound still removes it and is recorded without the 3DS URL", async () => {
    let threeDUrl = "";
    const record = await returnCase("interrupted", async (url, ids) => {
      threeDUrl = url;
      await finish3ds("completed")(url, ids);
      throw new Error(`browser crashed at ${url}`);
    });
    expect(threeDUrl).toContain("https://cc-stage.ecpay.com.tw/");
    expect(record.failure).toBe("browser crashed at [REDACTED]");
    expect(record.cleanup).toMatchObject({ removedByApi: 1, confirmed: true });
    expect(repository.stored).toEqual([]);
  });

  it("does not call clean-up confirmed when 3DS broke off before its form arrived", async () => {
    const record = await returnCase("no-form", async () => {
      throw new Error("order_result_form_not_sent");
    });
    expect(record).toMatchObject({
      bound: false,
      failure: "order_result_form_not_sent",
      cleanup: { attempted: true, unseenCardPossible: true, confirmed: false },
    });
  });

  it("removes the card at ECPay directly when the API cannot, and says so when neither works", async () => {
    api.refuseRemoval = true;
    const direct = await returnCase("api-down", finish3ds("completed"));
    expect(direct.cleanup).toMatchObject({
      removedByApi: 0,
      removedDirectly: 1,
      remainingInList: 1,
      confirmed: true,
    });
    expect(direct.cleanup.errors).toHaveLength(1);

    vi.spyOn(run.provider, "unbind").mockResolvedValue(false);
    const neither = await returnCase("both-down", finish3ds("completed"));
    expect(neither.cleanup).toMatchObject({
      attempted: true,
      removedDirectly: 0,
      confirmed: false,
    });
  });

  it("rejects a result the BFF does not redirect, and a form that is not ECPay's", async () => {
    const form: CapturedForm = {
      method: "POST",
      url: `https://ride.smarttransport.tw${ORDER_RESULT_PATH}`,
      contentType: "application/x-www-form-urlencoded",
      origin: null,
      body: Buffer.from("ResultData=not-json"),
    };
    await expect(forwardOrderResult(form, webOrigin)).rejects.toThrow(
      "order_result_not_redirected:400",
    );
    for (const change of [
      { method: "GET" },
      { url: "https://ride.smarttransport.tw/other" },
      { contentType: "application/json" },
      { body: Buffer.alloc(0) },
    ])
      await expect(
        forwardOrderResult({ ...form, ...change }, webOrigin),
      ).rejects.toThrow("order_result_form_unexpected");
    expect(received).toHaveLength(1);
  });

  it("the receipt names the candidate and environment, holds no secret, and never calls a rehearsal Stage evidence", async () => {
    let form!: CapturedForm;
    let threeDUrl = "";
    const cases = [
      await returnCase(COMPLETED_CASE, async (url, ids) => {
        threeDUrl = url;
        const visit = await finish3ds("completed")(url, ids);
        form = orderResultForm("completed");
        return visit;
      }),
      await returnCase(CANCELLED_CASE, async () => ({
        session: { type: "cancel" },
      })),
    ];
    const receipt = buildReceipt(run, {
      startedAt: new Date().toISOString(),
      environment: { runner: "local", node: process.version },
      browserHosts: [],
      blockedBrowserHosts: [],
      cases,
    });
    writeReceipt(run.redactor, receipt);
    const written = readFileSync(`${evidenceDir}/receipt.json`, "utf8");
    expect(JSON.parse(written)).toMatchObject({
      candidateSha: CANDIDATE,
      mode: "rehearsal",
      environment: { runner: "local", node: process.version },
      problems: [],
      ecpayStageReturnVerified: false,
      physicalDeviceVerified: false,
    });
    const { merchantId, hashKey, hashIv, keyRing } = run.merchant;
    for (const secret of [
      STAGE_TEST_CARD.number,
      merchantId,
      hashKey,
      hashIv,
      keyRing,
      threeDUrl,
      "SIMULATED_BIND_CARD_",
      "SIMULATED_MERCHANT_TOKEN_",
      "SIMULATED_PAY_TOKEN_",
      "token-of-",
      form.body.toString("utf8"),
    ])
      expect(written).not.toContain(secret);

    // The same results count only for a Stage run that really called ECPay.
    const observed = { ...receipt, cases };
    const stage = { ...run, mode: "ecpay-stage" as const };
    expect(buildReceipt(stage, observed).ecpayStageReturnVerified).toBe(false);
    const called = { ...stage, outbound: { ecpay: 4, refusedHosts: [] } };
    expect(buildReceipt(called, observed).ecpayStageReturnVerified).toBe(true);
    const unbound = [{ ...cases[0]!, bound: false }, cases[1]!];
    expect(buildReceipt(called, { ...observed, cases: unbound })).toMatchObject(
      {
        ecpayStageReturnVerified: false,
        problems: [`${COMPLETED_CASE}: card not confirmed in the App`],
      },
    );
  });

  it("withholds a receipt that would carry a secret", () => {
    run.redactor.add("STAGE-BIND-CARD-ID-1");
    for (const [value, kind] of [
      ["STAGE-BIND-CARD-ID-1", "registered_secret"],
      ["4311 9522 2222 2222", "full_card_number"],
      ["https://cc-stage.ecpay.com.tw/ThreeD/x", "ecpay_url_with_path"],
      ["eyJhbGciOiJIUzI1NiJ9.e30.sig", "bearer_token"],
    ] as const) {
      const receipt = buildReceipt(run, {
        startedAt: "",
        environment: { value },
        browserHosts: [],
        blockedBrowserHosts: [],
        cases: [],
      });
      expect(findReceiptLeak(receipt, run.redactor)).toBe(kind);
      expect(() => writeReceipt(run.redactor, receipt)).toThrow(
        `receipt_withheld:${kind}`,
      );
      const written = readFileSync(`${evidenceDir}/receipt.json`, "utf8");
      expect(JSON.parse(written)).toEqual({ error: "receipt_withheld", kind });
    }
  });
});

describe("nothing leaves this machine unless the Stage run is allowed", () => {
  const stageEnv = {
    ...REHEARSAL_ENV,
    [RUN_FLAG]: "ecpay-stage",
    PSP_MERCHANT_ID: "0000000",
    PSP_HASH_KEY: "0123456789abcdef",
    PSP_HASH_IV: "fedcba9876543210",
    PSP_TOKEN_ENCRYPTION_KEY_NAME: simulatedMerchant().keyRing,
  };
  let outsideFetch: ReturnType<typeof vi.fn<typeof fetch>>;
  let connect: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("GITHUB_ACTIONS", "false");
    outsideFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("offline test");
    });
    vi.stubGlobal("fetch", outsideFetch);
    connect = vi.spyOn(Socket.prototype, "connect");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["no run flag", { [RUN_FLAG]: undefined }, "run_flag_missing"],
    ["a vague run flag", { [RUN_FLAG]: "1" }, "run_flag_missing"],
    ["PSP_SANDBOX missing", { PSP_SANDBOX: undefined }, "non_sandbox"],
    ["PSP_SANDBOX=false", { PSP_SANDBOX: "false" }, "non_sandbox"],
    ["PSP_SANDBOX=TRUE", { PSP_SANDBOX: "TRUE" }, "non_sandbox"],
    ["a short SHA", { [CANDIDATE_SHA_ENV]: "6a830c3d" }, "candidate_sha"],
    ["no merchant key", { PSP_HASH_KEY: "" }, "missing_required_env"],
    [
      "a database elsewhere",
      { DATABASE_URL: "postgresql://postgres@10.0.0.5/shared" },
      "refusing_non_local_database",
    ],
  ])("%s stops the run with 0 outside calls", (_name, change, message) => {
    expect(() => prepareRun({ ...stageEnv, ...change })).toThrow(message);
    expect(globalThis.fetch).toBe(outsideFetch);
    expect(outsideFetch).toHaveBeenCalledTimes(0);
    expect(connect).toHaveBeenCalledTimes(0);
  });

  it("a production ECPay endpoint is refused with 0 outside calls", async () => {
    const guarded = createGuardedFetch(outsideFetch);
    const production = new EcpayPaymentProvider({
      ...simulatedMerchant(),
      sandbox: false,
      fetchFn: guarded.fetch,
    });
    expect(() => assertStageEndpoints(production)).toThrow(
      "refusing_non_stage_ecpay_endpoint",
    );
    // Even without that check, the request itself is refused.
    await expect(
      production.createBindingSession("p", { email: "p@example.com" }),
    ).rejects.toThrow("refusing_non_stage_host:ecpg.ecpay.com.tw");
    for (const url of [
      "http://ecpg-stage.ecpay.com.tw/",
      "https://ecpg-stage.ecpay.com.tw.example.com/",
      "https://ride.smarttransport.tw/",
    ])
      await expect(guarded.fetch(url)).rejects.toThrow("refusing_non_stage");
    expect(outsideFetch).toHaveBeenCalledTimes(0);
    expect(connect).toHaveBeenCalledTimes(0);
  });

  it("a complete Stage setup is accepted, still without calling anyone", () => {
    const run = prepareRun(stageEnv);
    try {
      expect(run).toMatchObject({ mode: "ecpay-stage", simulated: null });
      expect(run.provider.baseUrl).toBe("https://ecpg-stage.ecpay.com.tw");
      expect(outsideFetch).toHaveBeenCalledTimes(0);
      expect(connect).toHaveBeenCalledTimes(0);
    } finally {
      run.restoreFetch();
    }
  });

  it("prints secrets as log masks only inside a GitHub job", () => {
    const secrets = [
      stageEnv.PSP_MERCHANT_ID,
      stageEnv.PSP_HASH_KEY,
      stageEnv.PSP_HASH_IV,
    ];
    const printedBy = (env: Record<string, string>) => {
      vi.stubEnv("GITHUB_ACTIONS", "true");
      const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      prepareRun({ ...stageEnv, ...env }).restoreFetch();
      const printed = write.mock.calls.map(([chunk]) => String(chunk)).join("");
      write.mockRestore();
      return printed;
    };
    const elsewhere = printedBy({});
    const onGithub = printedBy({ GITHUB_RUN_ID: "1" });
    for (const secret of secrets) {
      expect(elsewhere).not.toContain(secret);
      expect(onGithub).toContain(`::add-mask::${secret}`);
    }
  });

  it("ECPay is told to send its server notice to an address that cannot resolve", () => {
    expect(new URL(UNREACHABLE_SERVER_NOTICE_URL).hostname).toMatch(
      /\.invalid$/,
    );
  });

  it("the receipt's SHA must be the clean checkout", () => {
    const checkout = { candidateSha: CANDIDATE, head: CANDIDATE, modified: "" };
    expect(() => assertCandidateCheckout(checkout)).not.toThrow();
    expect(() =>
      assertCandidateCheckout({ ...checkout, head: "b".repeat(40) }),
    ).toThrow("candidate_sha_mismatch");
    expect(() =>
      assertCandidateCheckout({ ...checkout, modified: " M a.ts" }),
    ).toThrow("candidate_checkout_modified");
  });
});

describe("the Playwright entry point", () => {
  const STAGE_CONFIG = "playwright.pax-native-3ds-stage.config.ts";

  /** Runs the real CLI and records every socket that any of its processes opens. */
  async function playwright(args: string[], env: Record<string, string> = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "pax-3ds-entry-"));
    const log = path.join(directory, "sockets.log");
    const recorder = path.join(directory, "record-sockets.cjs");
    writeFileSync(
      recorder,
      `const { appendFileSync } = require("node:fs");
       const { Socket } = require("node:net");
       const { connect } = Socket.prototype;
       appendFileSync(${JSON.stringify(log)}, "process\\n");
       Socket.prototype.connect = function (...args) {
         appendFileSync(${JSON.stringify(log)}, "connect\\n");
         return connect.apply(this, args);
       };`,
    );
    try {
      const { code, output } = await new Promise<{
        code: number;
        output: string;
      }>((done) =>
        execFile(
          process.execPath,
          [
            path.resolve("node_modules/@playwright/test/cli.js"),
            "test",
            ...args,
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              NODE_OPTIONS: `--require ${recorder}`,
              ...env,
            },
          },
          (error, stdout, stderr) =>
            done({
              code: error ? Number(error.code) : 0,
              output: `${stdout}${stderr}`,
            }),
        ),
      );
      const lines = readFileSync(log, "utf8").trim().split("\n");
      return {
        code,
        output,
        processes: lines.filter((line) => line === "process").length,
        connections: lines.filter((line) => line === "connect").length,
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("refuses to run without the flag, opening no connection, and the default config never selects it", async () => {
    const [refused, byDefault] = await Promise.all([
      playwright(["-c", STAGE_CONFIG]),
      playwright(["-c", "playwright.config.ts", "--list", "stage-return"]),
    ]);
    expect(refused.output).toContain("run_flag_missing");
    expect(refused.output).toContain("1 failed");
    expect(refused.code).toBe(1);
    expect(refused.connections).toBe(0);
    // The runner and its worker were both being recorded.
    expect(refused.processes).toBeGreaterThan(1);
    expect(byDefault.output).toContain("Total: 0 tests in 0 files");
  }, 180_000);
});

describe("cancelStageThreeD, against a stand-in page", () => {
  type Handler = (dialog: Dialog) => Promise<void>;

  /** A Page whose cancel link is present or not, and which raises `dialogs` on click. */
  function fakePage(options: { link: boolean; dialogs: string[] }) {
    let handler: Handler | null = null;
    const accepted: string[] = [];
    const page = {
      on: (_event: string, h: Handler) => {
        handler = h;
      },
      off: () => {
        handler = null;
      },
      waitForTimeout: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      getByText: () => ({
        first: () => ({
          waitFor: async () => {
            if (!options.link) throw new Error("timeout");
          },
          click: async () => {
            for (const type of options.dialogs)
              await handler?.({
                type: () => type,
                accept: async () => {
                  accepted.push(type);
                },
              } as unknown as Dialog);
          },
        }),
      }),
    } as unknown as Page;
    return { page, accepted, isListening: () => handler !== null };
  }

  it("accepts the confirm dialog and reports it", async () => {
    const fake = fakePage({ link: true, dialogs: ["confirm"] });
    await expect(cancelStageThreeD(fake.page)).resolves.toEqual({
      dialogType: "confirm",
    });
    expect(fake.accepted).toEqual(["confirm"]);
    expect(fake.isListening()).toBe(false);
  });

  it("fails when the cancel link is not found", async () => {
    const fake = fakePage({ link: false, dialogs: [] });
    await expect(cancelStageThreeD(fake.page, 200)).rejects.toThrow(
      "cancel_button_not_found",
    );
    expect(fake.isListening()).toBe(false);
  });

  it("fails when no dialog appears", async () => {
    const fake = fakePage({ link: true, dialogs: [] });
    await expect(cancelStageThreeD(fake.page, 300)).rejects.toThrow(
      "cancel_confirmation_not_accepted",
    );
  });

  it("does not count an alert as the confirmation", async () => {
    const fake = fakePage({ link: true, dialogs: ["alert"] });
    await expect(cancelStageThreeD(fake.page, 300)).rejects.toThrow(
      "cancel_confirmation_not_accepted",
    );
  });
});
