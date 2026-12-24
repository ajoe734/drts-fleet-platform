/**
 * One passenger finishes ECPay 3DS and one cancels it; each then returns to the
 * App's payment screen, which reads that passenger's list again.
 *
 * REAL in both modes: the built passenger web server (BFF and return page),
 * Chromium, the payment and account controllers, PostgreSQL, the App's card
 * form, payment browser adapter and payment screen.
 * `ecpay-stage` uses ECPay's Stage API, card SDK and 3DS page. `rehearsal`
 * simulates those three and is never Stage evidence.
 * SIMULATED in both: React Native's elements, a Chromium page in place of
 * react-native-webview, and the phone handing the App link to the App.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../../apps/api/src/common/snake-case.interceptor";
import { PassengerAccountController } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.controller";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PaymentMethodController } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import * as fieldsBridge from "../../../apps/passenger-app/lib/payment/native-ecpay-fields-bridge";
import {
  completeStageThreeD,
  fillStageCard,
  pageShowsFullCardNumber,
} from "../pax-psp-sandbox/ecpay-browser";
import { EVIDENCE_DIR } from "../pax-psp-sandbox/evidence";
import { startProductOrderStageContext } from "../pax-psp-sandbox/product-order-harness";
import {
  CANCELLED_CASE,
  COMPLETED_CASE,
  RUN_FLAG,
  SimulatedEcpay,
  simulatedMerchant,
  ORDER_RESULT_PATH,
  assertCandidateCheckout,
  assertReturnPage,
  buildReceipt,
  cancelStageThreeD,
  connectPassenger,
  forwardOrderResult,
  isLoopbackHost,
  isStageHost,
  loadNativeModule,
  noteCallbackSecrets,
  openReturnPage,
  prepareRun,
  readCheckout,
  runReturnCase,
  writeReceipt,
  type BrowserVisit,
  type CapturedForm,
  type HostedFieldsComponent,
  type PreparedRun,
  type ReturnCaseRecord,
} from "./return-flow";

type StageContext = Awaited<ReturnType<typeof startProductOrderStageContext>>;
const JQUERY_HOST = "code.jquery.com";
const PHONE = { viewport: { width: 390, height: 844 }, locale: "zh-TW" };

/** The web BFF also needs GET /me, which the product-order context does not mount. */
async function startWebApi(ctx: StageContext) {
  const apiRequire = createRequire(path.resolve("apps/api/package.json"));
  const { NestFactory, Reflector } = apiRequire(
    "@nestjs/core",
  ) as typeof import("../../../apps/api/node_modules/@nestjs/core");
  const { Module } = apiRequire(
    "@nestjs/common",
  ) as typeof import("../../../apps/api/node_modules/@nestjs/common");
  const inject = (controller: object, ...types: unknown[]) =>
    Reflect.defineMetadata("design:paramtypes", types, controller);
  inject(
    PaymentMethodController,
    PaymentMethodService,
    PassengerAccountService,
  );
  inject(PassengerAccountController, PassengerAccountService);
  class PassengerWebApiModule {}
  Module({
    controllers: [PaymentMethodController, PassengerAccountController],
    providers: [
      { provide: PaymentMethodService, useValue: ctx.pg.methodService },
      { provide: PassengerAccountService, useValue: ctx.pg.accounts },
    ],
  })(PassengerWebApiModule);
  const app = await NestFactory.create(PassengerWebApiModule, {
    logger: false,
    abortOnError: false,
  });
  app.setGlobalPrefix("api");
  app.useGlobalGuards(
    new BootstrapAuthGuard(
      new Reflector(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx.pg.accounts,
    ),
  );
  app.useGlobalInterceptors(new SnakeCaseInterceptor());
  app.useGlobalFilters(new SnakeCaseExceptionFilter());
  await app.listen(0, "127.0.0.1");
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, close: () => app.close() };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** Starts the built web app and checks that it was built from the candidate. */
async function startPassengerWeb(apiOrigin: string, candidateSha: string) {
  const appDir = path.resolve("apps/passenger-app-web");
  const next = createRequire(path.join(appDir, "package.json")).resolve(
    "next/dist/bin/next",
  );
  const port = await freePort();
  // No PSP value is passed on: the web server never needs one.
  const web: ChildProcess = spawn(
    process.execPath,
    [next, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: appDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        DRTS_API_URL: apiOrigin,
        DRTS_API_AUTH_AUDIENCE: "",
      },
      stdio: "ignore",
    },
  );
  const origin = `http://127.0.0.1:${port}`;
  const close = () => web.kill();
  for (let tries = 0; tries < 120; tries += 1) {
    const page = await fetch(`${origin}/account/payment-methods`).catch(
      () => null,
    );
    if (page?.status === 200) {
      const builtFrom = page.headers.get("x-drts-candidate-sha");
      if (builtFrom === candidateSha) return { origin, close };
      close();
      throw new Error(`passenger_web_built_from:${builtFrom}`);
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  close();
  throw new Error("passenger_web_did_not_start");
}

class PhoneBrowser {
  readonly hosts = new Set<string>();
  readonly blockedHosts = new Set<string>();

  constructor(
    private readonly browser: Browser,
    private readonly run: PreparedRun,
    private readonly webOrigin: string,
  ) {}

  private async open(): Promise<BrowserContext> {
    const context = await this.browser.newContext(PHONE);
    // Playwright Test sets no limit by default. An endless wait would end in
    // the test timeout, which skips clean-up and the receipt.
    context.setDefaultTimeout(60_000);
    const { simulated } = this.run;
    await context.route(/^https?:/, async (route) => {
      const url = new URL(route.request().url());
      if (isLoopbackHost(url.hostname) && url.origin === this.webOrigin)
        return route.continue();
      if (!isStageHost(url.hostname) && url.hostname !== JQUERY_HOST) {
        this.blockedHosts.add(url.hostname);
        return route.abort("blockedbyclient");
      }
      this.hosts.add(url.hostname);
      if (!simulated) return route.continue();
      if (url.pathname.startsWith("/ThreeD/"))
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: simulated.threeDPage(),
        });
      return route.fulfill({
        contentType: "text/javascript; charset=utf-8",
        body: url.hostname === JQUERY_HOST ? "" : simulated.sdkScript(),
      });
    });
    return context;
  }

  private async screenshot(page: Page, name: string) {
    if (await pageShowsFullCardNumber(page)) return;
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `${name}.png`),
      mask: [page.locator("input"), page.locator("select")],
    });
  }

  /** The App's own card form, with a Chromium page standing in for its WebView. */
  async cardForm(name: string) {
    const context = await this.open();
    const page = await context.newPage();
    const React = await import("react");
    const { act } = await import("@testing-library/react");
    let onMessage: ((event: unknown) => void) | undefined;
    await page.exposeFunction("__toApp", (data: string) =>
      act(async () => onMessage?.({ nativeEvent: { data } })),
    );
    await page.addInitScript(() => {
      const target = window as unknown as Record<string, unknown>;
      target.ReactNativeWebView = {
        postMessage: (data: string) =>
          (target.__toApp as (data: string) => void)(data),
      };
    });
    // Init scripts run on navigation only, and setContent() does not navigate.
    await page.goto("about:blank");
    interface WebViewProps {
      ref?: React.Ref<unknown>;
      source: { html: string };
      onMessage(event: unknown): void;
      onError(): void;
    }
    function WebView(props: WebViewProps) {
      onMessage = props.onMessage;
      React.useImperativeHandle(props.ref, () => ({
        injectJavaScript: (script: string) => void page.evaluate(script),
      }));
      React.useEffect(() => {
        page.setContent(props.source.html).catch(() => props.onError());
      }, []);
      return null;
    }
    const { NativeEcpayHostedFields } = await loadNativeModule<{
      NativeEcpayHostedFields: HostedFieldsComponent;
    }>("apps/passenger-app/components/payment/native-ecpay-hosted-fields.tsx", {
      "react-native-webview": { WebView },
      "../../lib/payment/native-ecpay-fields-bridge": fieldsBridge,
    });
    return {
      hostedFields: NativeEcpayHostedFields,
      fillCard: async () => {
        await fillStageCard(page, this.run.redactor);
        await this.screenshot(page, `${name}-card-form`);
      },
      close: () => context.close(),
    };
  }

  /** ECPay's 3DS page, the form it submits, the return page and the App link. */
  async visit(
    name: string,
    url: string,
    bindCardIds: Set<string>,
  ): Promise<BrowserVisit> {
    const context = await this.open();
    try {
      const page = await context.newPage();
      const appLinks: string[] = [];
      const cdp = await context.newCDPSession(page);
      await cdp.send("Page.enable");
      cdp.on("Page.frameRequestedNavigation", (event) => {
        if (event.url.startsWith("drtspassenger:")) appLinks.push(event.url);
      });
      let form: CapturedForm | null = null;
      await context.route(
        (target) => target.pathname === ORDER_RESULT_PATH,
        async (route) => {
          const request = route.request();
          form = {
            method: request.method(),
            url: request.url(),
            contentType: (await request.headerValue("content-type")) ?? "",
            origin: await request.headerValue("origin"),
            body: request.postDataBuffer() ?? Buffer.alloc(0),
          };
          await route.fulfill({ contentType: "text/html", body: "captured" });
        },
      );
      const waitForForm = async (timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs;
        while (!form && Date.now() < deadline) await page.waitForTimeout(250);
        return form as CapturedForm | null;
      };

      await page.goto(url);
      await page.waitForLoadState("load");
      await this.screenshot(page, `${name}-3ds`);
      const completes = name === COMPLETED_CASE;
      if (completes) await completeStageThreeD(page, this.run.redactor);
      else await cancelStageThreeD(page);
      const captured = await waitForForm(completes ? 120_000 : 20_000);
      if (!captured) {
        // ECPay may bind the card without our seeing its BindCardID.
        if (completes) throw new Error("order_result_form_not_sent");
        return { session: { type: "cancel" } };
      }
      noteCallbackSecrets(captured, this.run, bindCardIds);
      const orderResult = await forwardOrderResult(captured, this.webOrigin);
      const reading = await openReturnPage(page, orderResult.returnUrl);
      await this.screenshot(page, `${name}-return-page`);
      assertReturnPage(reading, orderResult.ecpay3ds);
      await page.getByRole("link", { name: "返回 App 付款方式" }).click();
      for (let tries = 0; !appLinks.length && tries < 40; tries += 1)
        await page.waitForTimeout(250);
      if (appLinks[0] !== reading.appLink)
        throw new Error("app_link_not_opened");
      return { orderResult, session: { type: "success", url: appLinks[0]! } };
    } finally {
      await context.close();
    }
  }
}

test("ECPay 3DS returns to the App's payment methods for the same passenger", async () => {
  // Checked first: a refused run has contacted nobody.
  const run = prepareRun(process.env);
  assertCandidateCheckout(readCheckout(run.candidateSha));
  mkdirSync(EVIDENCE_DIR, { recursive: true });

  const startedAt = new Date().toISOString();
  const cases: ReturnCaseRecord[] = [];
  const closers: Array<() => unknown> = [];
  let phone: PhoneBrowser | undefined;
  let chromiumVersion: string | null = null;
  let runError: string | null = null;
  try {
    const ctx = await startProductOrderStageContext({
      runtime: { provider: run.provider, cipher: run.cipher },
      // ECPay Stage rejects .invalid addresses.
      passengerEmail: "pax-native-3ds-completed@example.com",
    });
    closers.push(() => ctx.close());
    const webApi = await startWebApi(ctx);
    closers.push(() => webApi.close());
    const web = await startPassengerWeb(webApi.origin, run.candidateSha);
    closers.push(() => web.close());
    const browser = await chromium.launch();
    closers.push(() => browser.close());
    chromiumVersion = browser.version();
    phone = new PhoneBrowser(browser, run, web.origin);

    // Two passengers: two open bindings for one passenger could not be told apart.
    const canceller = await ctx.pg.authenticatedAccount(
      "email",
      "pax-native-3ds-cancelled@example.com",
    );
    for (const passenger of [
      { name: COMPLETED_CASE, id: ctx.passengerId, token: ctx.accessToken },
      {
        name: CANCELLED_CASE,
        id: canceller.owner,
        token: canceller.session.accessToken,
      },
    ]) {
      run.setStep(passenger.name);
      run.redactor.add(passenger.token);
      const form = await phone.cardForm(passenger.name);
      try {
        cases.push(
          await runReturnCase({
            name: passenger.name,
            passengerId: passenger.id,
            connection: connectPassenger(ctx.apiOrigin, passenger.token),
            hostedFields: form.hostedFields,
            fillCard: form.fillCard,
            visit: (url, ids) => phone!.visit(passenger.name, url, ids),
            provider: run.provider,
            redactor: run.redactor,
          }),
        );
      } finally {
        await form.close();
      }
    }
  } catch (error) {
    runError = run.redactor.text((error as Error).message);
  } finally {
    for (const close of closers.reverse())
      await Promise.resolve(close()).catch((error: Error) => {
        runError ??= run.redactor.text(error.message);
      });
    run.restoreFetch();
  }

  const receipt = buildReceipt(run, {
    startedAt,
    environment: {
      runner: process.env.GITHUB_RUN_ID ? "github-actions" : "local",
      runId: process.env.GITHUB_RUN_ID ?? null,
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      chromium: chromiumVersion,
      database: "scratch PostgreSQL on this machine",
      passengerWebBuiltFrom: run.candidateSha,
    },
    browserHosts: [...(phone?.hosts ?? [])].sort(),
    blockedBrowserHosts: [...(phone?.blockedHosts ?? [])].sort(),
    cases,
    runError,
  });
  writeReceipt(run.redactor, receipt);
  if (receipt.problems.length) throw new Error(receipt.problems.join("\n"));
});

test.describe("cancelling on the 3DS page, in headless Chromium", () => {
  test.skip(process.env[RUN_FLAG] !== "rehearsal", "rehearsal only");
  const ORDER_RESULT = "http://127.0.0.1:9/order-result";
  const simulated = new SimulatedEcpay(simulatedMerchant());
  simulated.pending = {
    memberId: "M1",
    tradeNo: "T1",
    orderResultUrl: ORDER_RESULT,
  };

  /** Serves `html` and records the OrderResultURL form the page posts. */
  async function withPage(
    html: string,
    body: (page: Page, posts: string[]) => Promise<void>,
  ) {
    const browser = await chromium.launch();
    try {
      const page = await (await browser.newContext()).newPage();
      const posts: string[] = [];
      await page.route("http://stage.test/**", (route) =>
        route.fulfill({ contentType: "text/html; charset=utf-8", body: html }),
      );
      await page.route(ORDER_RESULT, (route) => {
        posts.push(route.request().postData() ?? "");
        return route.fulfill({ contentType: "text/html", body: "captured" });
      });
      await page.goto("http://stage.test/ThreeD/Verify");
      await body(page, posts);
    } finally {
      await browser.close();
    }
  }

  test("accepts the confirm dialog and sends the cancel form", async () => {
    await withPage(simulated.threeDPage(), async (page, posts) => {
      await expect(cancelStageThreeD(page)).resolves.toEqual({
        dialogType: "confirm",
      });
      await expect.poll(() => posts.length).toBe(1);
    });
  });

  test("fails, and sends nothing, when there is no cancel link", async () => {
    await withPage("<a href='#'>取消</a>", async (page, posts) => {
      await expect(cancelStageThreeD(page, 1_500)).rejects.toThrow(
        "cancel_button_not_found",
      );
      expect(posts).toEqual([]);
    });
  });

  test("fails when the link opens no confirm dialog", async () => {
    await withPage(
      "<a href='#' onclick=\"document.title='x'\">取消(Cancel)</a>",
      async (page, posts) => {
        await expect(cancelStageThreeD(page, 1_500)).rejects.toThrow(
          "cancel_confirmation_not_accepted",
        );
        expect(posts).toEqual([]);
      },
    );
  });
});
