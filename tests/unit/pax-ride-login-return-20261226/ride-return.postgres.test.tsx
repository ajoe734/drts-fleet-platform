// @vitest-environment jsdom
import { resolve } from "node:path";
import type { ReactElement } from "react";
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  cleanup,
  configure,
  getConfig,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
} from "@testing-library/react";
import { PassengerBookingController } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.controller";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import LoginPage from "../../../apps/passenger-app-web/app/login/page";
import CallbackPage from "../../../apps/passenger-app-web/app/auth/callback/[provider]/page";
import HistoryPage from "../../../apps/passenger-app-web/app/rides/page";
import RidePage from "../../../apps/passenger-app-web/app/rides/[id]/page";
import ReceiptPage from "../../../apps/passenger-app-web/app/rides/[id]/receipt/page";
import { maskReceiptNo } from "../../../apps/passenger-app-web/components/ride/translations";
import {
  createBrowserFetch,
  origin,
} from "../pax-web-auth-ui-20261009/fixture";
import { createRequire } from "node:module";
import type { INestApplication } from "../../../apps/api/node_modules/@nestjs/common";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../../apps/api/src/common/snake-case.interceptor";
import { PassengerAccountController } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.controller";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerOtpController } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.controller";
import {
  PassengerOtpService,
  OTP_OPTIONS,
} from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import { PassengerOAuthController } from "../../../apps/api/src/modules/passenger-app/oauth/passenger-oauth.controller";
import { PassengerOAuthService } from "../../../apps/api/src/modules/passenger-app/oauth/passenger-oauth.service";
import {
  accountSigningFixture,
  simulatedE04,
} from "../pax-qa-20261009/payment-postgres-harness";

import { RideDatabase } from "./ride-database";

const requireApi = createRequire(resolve("apps/api/package.json"));
requireApi("reflect-metadata");
const { Module } = requireApi(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");
const { NestFactory, Reflector } = requireApi(
  "@nestjs/core",
) as typeof import("../../../apps/api/node_modules/@nestjs/core");

const navigation = vi.hoisted(() => ({
  push: vi.fn(),
  provider: "google",
  query: new URLSearchParams(),
  external: vi.fn(),
}));
// pnpm can install different Next peer instances for root tests and the app.
// Mount the app's actual contexts instead of mocking only the root module.
const appRequire = createRequire(
  resolve("apps/passenger-app-web/package.json"),
);
const { AppRouterContext } = appRequire(
  "next/dist/shared/lib/app-router-context.shared-runtime",
) as typeof import("next/dist/shared/lib/app-router-context.shared-runtime");
const { PathParamsContext, SearchParamsContext } = appRequire(
  "next/dist/shared/lib/hooks-client-context.shared-runtime",
) as typeof import("next/dist/shared/lib/hooks-client-context.shared-runtime");
const router: AppRouterInstance = {
  bfcacheId: "auth-ui-unit-segment",
  push: navigation.push,
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
};
function render(ui: ReactElement) {
  return renderComponent(
    <AppRouterContext.Provider value={router}>
      <PathParamsContext.Provider value={{ provider: navigation.provider }}>
        <SearchParamsContext.Provider value={navigation.query}>
          {ui}
        </SearchParamsContext.Provider>
      </PathParamsContext.Provider>
    </AppRouterContext.Provider>,
  );
}
vi.mock("../../../apps/passenger-app-web/lib/auth/navigation", () => ({
  redirectToProvider: navigation.external,
}));

describe.skipIf(!process.env.PASSENGER_APP_TEST_DATABASE_URL)(
  "personal ride login via Next BFF and passenger HTTP API",
  () => {
    const h = new RideDatabase();
    let app: INestApplication | undefined;
    const originalTimeout = getConfig().asyncUtilTimeout;
    let api: Awaited<ReturnType<typeof mountApi>>;
    beforeAll(async () => {
      configure({ asyncUtilTimeout: 8000 });
      await h.open();
      api = await mountApi();
    }, 120000);
    afterAll(async () => {
      configure({ asyncUtilTimeout: originalTimeout });
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      try {
        await app?.close();
      } finally {
        await h.close();
      }
    }, 30000);
    afterEach(() => {
      cleanup();
      sessionStorage.clear();
      vi.clearAllMocks();
    });
    async function mountApi() {
      const jar = new Map<string, string>();
      const browserFetch = createBrowserFetch(jar);
      vi.stubEnv("DRTS_ENV", "test");
      vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
      vi.stubEnv(
        "NEXT_PUBLIC_TERMS_URL",
        "https://legal.example.invalid/terms",
      );
      vi.stubEnv(
        "NEXT_PUBLIC_PRIVACY_URL",
        "https://legal.example.invalid/privacy",
      );
      vi.stubEnv("NEXT_PUBLIC_TERMS_VERSION", "terms-2026");
      vi.stubEnv("NEXT_PUBLIC_PRIVACY_VERSION", "privacy-2026");
      accountSigningFixture();
      vi.stubEnv("DRTS_INTERNAL_KEY", "");

      const auth = h.authServices();
      vi.stubEnv(
        "OAUTH_REDIRECT_ALLOWLIST",
        ["google", "line", "facebook"]
          .map((p) => origin + "/auth/callback/" + p)
          .join(","),
      );
      const services = await h.receiptServices();
      const controllers = [
        [PassengerAccountController, [PassengerAccountService]],
        [
          PassengerBookingController,
          [PassengerBookingService, MultiTaxiService],
        ],
        [PassengerOtpController, [PassengerOtpService, Object]],
        [
          PassengerOAuthController,
          [PassengerOAuthService, PassengerOtpService],
        ],
      ] as const;
      for (const [controller, types] of controllers)
        Reflect.defineMetadata("design:paramtypes", types, controller);
      @Module({
        controllers: [
          PassengerAccountController,
          PassengerBookingController,
          PassengerOtpController,
          PassengerOAuthController,
        ],
        providers: [
          { provide: PassengerAccountService, useValue: h.accounts },
          { provide: PassengerBookingService, useValue: services.booking },
          { provide: MultiTaxiService, useValue: services.multi },
          { provide: PassengerOtpService, useValue: auth.otp },
          { provide: OTP_OPTIONS, useValue: auth.otpOptions },
          { provide: PassengerOAuthService, useValue: auth.oauth },
        ],
      })
      class RideAuthModule {}
      app = await NestFactory.create(RideAuthModule, {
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
          h.accounts,
        ),
      );
      app.useGlobalInterceptors(new SnakeCaseInterceptor());
      app.useGlobalFilters(new SnakeCaseExceptionFilter());
      await app.listen(0, "127.0.0.1");

      vi.stubEnv("DRTS_API_URL", await app.getUrl());
      const reads: [string, number][] = [];
      // The jsdom cookie jar runs the Next handlers. Loopback reaches Nest.
      // Only provider traffic and SMS/mail are handled by the QA providers.
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (!url.startsWith("/api/")) return auth.providerFetch(url, init);
        const response = await browserFetch(
          url,
          init as Parameters<typeof browserFetch>[1],
        );
        const path = new URL(url, origin).pathname;
        if (path.startsWith("/api/passenger-app/rides"))
          reads.push([path, response.status]);
        return response;
      });
      return { auth, jar, services, reads };
    }
    const labels = { google: "Google", line: "LINE", facebook: "Facebook" };
    async function click(name: string) {
      fireEvent.click(await screen.findByRole("button", { name }));
    }
    async function visit(path: string) {
      cleanup();
      history.replaceState({}, "", path);
      navigation.query = new URL(path, origin).searchParams;
      if (path === "/rides") return render(<HistoryPage />);
      const id = path.split("/")[2]!;
      const route = path.endsWith("/receipt") ? ReceiptPage : RidePage;
      return render(
        await route({
          params: Promise.resolve({ id }),
          searchParams: Promise.resolve({}),
        }),
      );
    }
    const destinations = ["history", "ride", "receipt"] as const;
    const providers = ["email", "phone", "google", "line", "facebook"] as const;
    it.each([
      ...providers.flatMap((provider) =>
        destinations.map((kind, index) => [provider, kind, index] as const),
      ),
      ["email", "other owner", 3] as const,
    ])(
      "%s returns after consent to %s",
      async (provider, kind, index) => {
        const { auth, services, jar, reads } = api;
        jar.clear();
        reads.length = 0;
        // A separate identity per case must pass through the actual consent form.
        const subject = {
          email: `pax-${index}@example.test`,
          phone: `+88691234567${index}`,
          google: `qa-google-${index}`,
          line: `qa-line-${index}`,
          facebook: `4242000${index}`,
        }[provider];
        const owner =
          kind === "other owner"
            ? await h.account()
            : (await h.accounts.findOrCreateByIdentity(provider, subject))
                .drtsPassengerId;
        const event = await h.receiptTrip(owner);
        const receipt = await services.certificates.writeCompletedTrip({
          ...event,
          e04Snapshot: structuredClone(simulatedE04),
        });
        const id = event.orderId;
        const path =
          kind === "history"
            ? "/rides"
            : "/rides/" + id + (kind === "receipt" ? "/receipt" : "");
        const endpoints =
          kind === "history"
            ? ["/api/passenger-app/rides", "/api/passenger-app/rides/active"]
            : ["/api/passenger-app/rides/" + id];
        await visit(path);
        await waitFor(() =>
          expect(reads.sort()).toEqual(endpoints.map((url) => [url, 401])),
        );
        await waitFor(() =>
          expect(
            screen.queryByText("正在載入行程") ??
              screen.queryByText("載入中..."),
          ).toBeNull(),
        );
        fireEvent.click(screen.getByRole("button", { name: "前往登入" }));
        const entry = navigation.push.mock.calls.at(-1)?.[0];
        expect(entry).toMatch(/^\/login\?/);
        cleanup();
        navigation.push.mockClear();
        navigation.query = new URL(entry, origin).searchParams;
        history.replaceState({}, "", entry);
        render(<LoginPage />);
        if (provider === "email" || provider === "phone") {
          await click(provider === "email" ? "Email 登入" : "手機號碼登入");
          fireEvent.change(
            screen.getByLabelText(
              provider === "email" ? "請輸入您的 Email" : "請輸入您的手機號碼",
            ),
            {
              target: {
                value: provider === "email" ? subject : `091234567${index}`,
              },
            },
          );
          await click("取得驗證碼");
          fireEvent.change(
            await screen.findByRole("textbox", { name: "6 位數驗證碼 1" }),
            { target: { value: auth.lastCode() } },
          );
          await click("驗證");
        } else {
          await click(labels[provider]);
          await waitFor(() =>
            expect(navigation.external).toHaveBeenCalledOnce(),
          );
          const binding = JSON.parse(jar.get("pax_oauth_txn")!);
          const { state, code } = await auth.registerGrant(
            { ...binding, authUrl: navigation.external.mock.calls[0]![0] },
            provider,
            { subject },
          );
          cleanup();
          navigation.provider = provider;
          navigation.query = new URLSearchParams({ state, code });
          history.replaceState(
            {},
            "",
            "/auth/callback/" + provider + "?" + navigation.query,
          );
          render(<CallbackPage />);
        }
        await waitFor(() =>
          expect(
            (screen.getByRole("checkbox") as HTMLInputElement).disabled,
          ).toBe(false),
        );
        expect(navigation.push).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("checkbox"));
        await click("繼續");
        await waitFor(() =>
          expect(navigation.push.mock.calls).toEqual([[path]]),
        );
        expect(sessionStorage.getItem("pax.auth.return_to")).toBeNull();
        reads.length = 0;
        await visit(navigation.push.mock.calls[0]![0]);
        await waitFor(() =>
          expect(reads.sort()).toEqual(
            endpoints.map((url) => [url, kind === "other owner" ? 404 : 200]),
          ),
        );
        if (kind === "other owner") {
          await screen.findByText("無法取得行程資料");
          expect(document.body.textContent).not.toContain(id);
          expect(screen.queryByRole("button", { name: "前往登入" })).toBeNull();
          return;
        }
        await waitFor(() =>
          expect(document.body.textContent).toContain("ON-" + id),
        );
        if (kind === "receipt") {
          expect(document.body.textContent).toContain(
            maskReceiptNo(receipt.receiptNo),
          );
          expect(
            document.querySelector(
              `a[href="/api/passenger-app/rides/${id}/receipt/artifacts/pdf"]`,
            ),
          ).toBeTruthy();
          expect(document.body.textContent).toContain(
            simulatedE04.fleetOperatorName,
          );
        } else {
          const href = `/rides/${id}${kind === "ride" ? "/receipt" : ""}`;
          expect(document.querySelector(`a[href="${href}"]`)).toBeTruthy();
        }
      },
      30000,
    );
  },
);
