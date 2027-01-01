import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { EventEmitter } from "node:events";
import { chromium, type Browser, type Page } from "@playwright/test";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  bindReviewCard,
  paymentEvidence,
} from "../../e2e/pax-review-shared-order/payment-binding";
import {
  apiWireResponse,
  me,
} from "../pax-web-shell-20261009/api-wire-fixtures";

const methodsPath = "/api/passenger-app/payment-methods";
const paymentPath = "/account/payment-methods";
const testMethod = {
  paymentMethodId: "private-new-method",
  cardType: "VISA",
  last4: "2222",
  expiryMonth: "12",
  expiryYear: "2099",
  isDefault: true,
};

afterEach(() => vi.unstubAllEnvs());

// The default unit job has no installed Chromium. Exercise the real
// preflight there as well, substituting only the account/list HTTP boundary.
it.each([
  ["changed owner", "Payment account changed"],
  ["duplicate ID", "Ambiguous payment list"],
  ["inactive", "Active payment owner unavailable"],
  ["bad list", "Invalid payment list"],
])("rejects %s before entering the binding UI", async (mode, reason) => {
  vi.stubEnv("PAX_REVIEW_EXPECTED_PAYMENT_PROVIDER", "fake");
  let checks = 0;
  const get = async (url: string) => {
    let data: unknown;
    if (url.endsWith("/review-demo/config"))
      data = { enabled: true, payment_provider: "fake" };
    else if (url.endsWith("/me")) {
      checks++;
      data = {
        account: {
          status: mode === "inactive" ? "inactive" : "active",
          drts_passenger_id:
            mode === "changed owner" && checks === 2
              ? "private-other"
              : "private-first",
        },
      };
    } else {
      const { data: wire } = await apiWireResponse({
        methods: [testMethod, testMethod],
      }).json();
      data =
        mode === "bad list"
          ? { methods: "private" }
          : mode === "duplicate ID"
            ? wire
            : { methods: [] };
    }
    return { status: () => 200, json: async () => ({ data }) };
  };
  const goto = vi.fn();
  await expect(
    bindReviewCard(
      { request: { get }, goto } as unknown as Page,
      "http://127.0.0.1",
      "success",
    ),
  ).rejects.toThrow(reason);
  expect(goto).not.toHaveBeenCalled();
});

// Bundle the real PM-02 page, provider and passenger client. Replace only
// Next routing and the external SDK. Chromium cannot resolve external hosts.
async function paymentPage() {
  const load = createRequire(import.meta.url);
  const { build } = createRequire(load.resolve("tsx"))("esbuild");
  const bundle = await build({
    stdin: {
      resolveDir: resolve("apps/passenger-app-web"),
      loader: "tsx",
      contents: `
      import {createRoot} from "react-dom/client";
      import {PassengerLocaleProvider} from "./lib/i18n";
      import {ReviewDemoProvider} from "./components/review-demo/review-context";
      import PaymentMethodsPage from "./app/account/payment-methods/page";
      window.ECPay = {
        initialize(server,loading,ready){ready()},
        addBindingCard(token,language,ready){
          document.querySelector("#ECPayPayment").innerHTML=
            '<div class="ecpay-JsType"><input id="CardNumber"><input id="expiry"><input id="cvv"></div>';
          ready();
        },
        getBindCardPayToken(ready){ready({BindCardPayToken:"private_stage_opaque_token"})}
      };
      createRoot(document.getElementById("app")).render(
        <PassengerLocaleProvider initialLocale="zh-TW">
          <ReviewDemoProvider><PaymentMethodsPage/></ReviewDemoProvider>
        </PassengerLocaleProvider>
      );
    `,
    },
    plugins: [
      {
        name: "next-shell",
        setup(ctx: any) {
          ctx.onResolve(
            { filter: /^next\/(link|navigation)$/ },
            ({ path }: { path: string }) => ({ path, namespace: "shell" }),
          );
          ctx.onLoad({ filter: /.*/, namespace: "shell" }, () => ({
            contents: `
        export const useRouter=()=>({push(){}}),usePathname=()=>location.pathname,
          useSearchParams=()=>new URLSearchParams(location.search);
        export default function Link(){return null}
      `,
          }));
        },
      },
    ],
    bundle: true,
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  return bundle.outputFiles[0].contents as Uint8Array;
}

// DRTS_ISOLATED_BROWSER=1 pnpm exec vitest run tests/unit/pax-review-shared-order-demo-20261015/payment-binding-response.test.ts
describe.runIf(process.env.DRTS_ISOLATED_BROWSER === "1")(
  "single PM-02 browser action on loopback",
  () => {
    let browser: Browser;
    let script: Uint8Array;
    beforeAll(async () => {
      script = await paymentPage();
      browser = await chromium.launch({
        args: [
          "--no-proxy-server",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      });
    }, 20000);
    afterAll(async () => {
      await browser?.close();
    });

    it.each([
      ["immediate", null],
      ["delayed", null],
      ["retry_once", null],
      ["stage-trial", null],
      ["stage-retry", null],
      ["stage-challenge", null],
      ["stage-refused", "phase=challenge posts=1 http=201 timeout=false"],
      ["stage-wrong-card", "phase=readback posts=1 http=201 timeout=false"],
      [
        "not sent",
        "phase=dispatch posts=0 http=none timeout=true readback=unchanged",
      ],
      [
        "held",
        "phase=response posts=1 http=none timeout=true readback=unchanged",
      ],
      [
        "held after commit",
        "phase=response posts=1 http=none timeout=true readback=one-new",
      ],
      [
        "stalled body",
        "phase=body posts=1 http=201 timeout=true readback=one-new",
      ],
      ["transport", "phase=response posts=1 http=none timeout=false"],
      ["rejected", "phase=http posts=1 http=409 timeout=false"],
      ["invalid", "phase=body posts=1 http=201 timeout=false"],
      ["pending", "phase=unconfirmed posts=1 http=201 timeout=false"],
      [
        "wrong method",
        "phase=readback posts=1 http=201 timeout=false readback=one-new",
      ],
      [
        "not stored",
        "phase=readback posts=1 http=201 timeout=false readback=unchanged",
      ],
      [
        "two new",
        "phase=readback posts=1 http=201 timeout=false readback=ambiguous",
      ],
      [
        "changed owner",
        "phase=readback posts=1 http=201 timeout=false readback=unavailable",
      ],
    ] as const)(
      "%s",
      async (mode, failure) => {
        const stage = mode.startsWith("stage");
        const provider = stage ? "ecpay" : "fake";
        const trial = mode === "stage-trial";
        const retry = mode === "stage-retry" || mode === "retry_once";
        vi.stubEnv("PAX_REVIEW_EXPECTED_PAYMENT_PROVIDER", provider);
        vi.stubEnv("PAX_REVIEW_PUBLIC_PASSENGER", "true");
        const posts: string[] = [];
        const challenge =
          mode === "stage-challenge" || mode === "stage-refused";
        const challengeUrl = "https://cc-stage.ecpay.com.tw/ThreeD/Verify";
        let challenges = 0;
        let credentialMatches = false;
        let sessions = 0,
          uiAccountReads = 0,
          listReads = 0;
        const previous = retry
          ? [
              {
                ...testMethod,
                paymentMethodId: "private-old",
                isDefault: false,
              },
            ]
          : [];
        const methods = [...previous];
        let releaseLate: (() => Promise<void>) | undefined;
        const server = createServer(async (req, res) => {
          // On a reused HTTP/1.1 connection Chromium can transparently replay
          // a POST when the server resets before headers. Isolate the failed
          // fetch on a fresh connection so the server sees that one attempt.
          if (mode === "transport") res.setHeader("Connection", "close");
          const url = new URL(req.url!, "http://localhost");
          const path = url.pathname;
          const send = async (data: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(await apiWireResponse(data).text());
          };
          if (path === paymentPath) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end('<main id="app"></main><script src="/ui.js"></script>');
            return;
          }
          if (path === "/ui.js") {
            res.writeHead(200, { "content-type": "text/javascript" });
            res.end(script);
            return;
          }
          if (path.endsWith("/review-demo/config"))
            return send({ enabled: true, paymentProvider: provider });
          if (path.endsWith("/me")) {
            // The real screen rechecks /me after the click, before sending.
            if (
              req.headers["sec-fetch-mode"] &&
              ++uiAccountReads > 2 &&
              mode === "not sent"
            )
              return send({}, 401);
            if (posts.length && mode === "changed owner")
              return send({
                account: {
                  ...me.account,
                  drtsPassengerId: "private-other-account",
                },
              });
            return send(me);
          }
          if (
            path === methodsPath + "/binding-session" &&
            req.method === "POST"
          ) {
            sessions++;
            return send(
              {
                provider,
                sandbox: true,
                serverType: "Stage",
                merchantToken: "private_synthetic_merchant",
                sdkScriptUrl:
                  "https://ecpg-stage.ecpay.com.tw/Scripts/sdk-1.0.0.js",
                approvedActionOrigins: ["https://cc-stage.ecpay.com.tw"],
              },
              201,
            );
          }
          if (
            path === methodsPath + "/ecpay/order-result" &&
            req.method === "POST"
          ) {
            challenges++;
            if (mode === "stage-refused") {
              res.writeHead(403);
              res.end();
              return;
            }
            methods.push(testMethod);
            res.writeHead(303, {
              location: paymentPath + "?ecpay_3ds=completed",
            });
            res.end();
            return;
          }
          if (path === methodsPath && req.method === "GET") {
            if (!req.headers["sec-fetch-mode"]) listReads++;
            return send({ methods });
          }
          if (path === methodsPath && req.method === "POST") {
            posts.push(path + url.search);
            let body = "";
            for await (const chunk of req) body += chunk;
            const command = JSON.parse(body);
            credentialMatches =
              Object.keys(command).join() === "providerToken" &&
              (stage
                ? command.providerToken === "private_stage_opaque_token"
                : command.providerToken.startsWith("synthetic_credential_") &&
                  command.providerToken.includes("review_retry_") === retry);
            if (challenge)
              return send(
                { status: "action_required", nextActionUrl: challengeUrl },
                201,
              );
            if (mode === "held") return;
            if (mode === "transport") {
              res.destroy();
              return;
            }
            if (mode === "rejected")
              return send({ message: "private-response" }, 409);
            if (mode === "invalid") {
              res.writeHead(201);
              res.end("private-response");
              return;
            }
            if (mode === "pending") return send({ status: "pending" }, 201);
            if (mode === "delayed")
              await new Promise((resolve) => setTimeout(resolve, 15500));
            if (mode !== "not stored")
              methods.push(
                mode === "stage-wrong-card"
                  ? { ...testMethod, last4: "0000" }
                  : testMethod,
              );
            if (mode === "two new")
              methods.push({
                ...testMethod,
                isDefault: false,
                paymentMethodId: "private-extra",
              });
            if (mode === "held after commit") {
              releaseLate = () =>
                send({ status: "completed", method: testMethod }, 201);
              return;
            }
            if (mode === "stalled body") {
              res.writeHead(201, { "content-type": "application/json" });
              res.write('{"data":');
              return;
            }
            return send(
              {
                status: "completed",
                method:
                  mode === "wrong method"
                    ? { ...testMethod, paymentMethodId: "private-other-method" }
                    : testMethod,
              },
              201,
            );
          }
          res.writeHead(404);
          res.end();
        });
        const context = await browser.newContext();
        try {
          await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
          );
          const origin =
            "http://127.0.0.1:" + (server.address() as AddressInfo).port;
          context.setDefaultTimeout(15000);
          const page = await context.newPage();
          if (challenge) {
            await page.route(challengeUrl, (route) =>
              route.fulfill({
                contentType: "text/html",
                body: `<form action="${origin + methodsPath}/ecpay/order-result" method="post">
              <input name="otp"><button>Confirm</button></form>`,
              }),
            );
          }
          if (trial) {
            await page.addInitScript(() =>
              localStorage.setItem("pax.trial.v1", "1"),
            );
            await page.goto(origin + paymentPath);
          }
          let replies = 0;
          page.on("response", (response) => {
            if (
              response.request().method() === "POST" &&
              new URL(response.url()).pathname === methodsPath
            )
              replies++;
          });
          const listeners = () =>
            (page as unknown as EventEmitter).listenerCount("request");
          const before = listeners();
          vi.stubEnv("PAX_REVIEW_PASSENGER_ORIGIN", origin);
          const result =
            mode === "delayed"
              ? (
                  await import("../../e2e/pax-review-shared-order/additional-journey")
                ).bind(page, "success")
              : bindReviewCard(
                  page,
                  origin,
                  retry ? "retry_once" : "success",
                  trial,
                  failure ? 1250 : undefined,
                );
          if (failure) {
            const message = await result.then(
              () => "unexpected success",
              (error) => error.message,
            );
            expect(message).toContain(failure);
            expect(message).not.toMatch(
              /private|credential|http:\/\/|cookie|token|pax-account|2222/i,
            );
          } else {
            expect(await result).toBe(testMethod.paymentMethodId);
            expect(paymentEvidence(page).paymentProvider).toBe(provider);
            expect(
              await page
                .getByRole("button", { name: "刪除", exact: true })
                .count(),
            ).toBe(previous.length + 1);
            expect(methods).toEqual([...previous, testMethod]);
          }
          expect(listeners()).toBe(before);
          expect(sessions).toBe(stage ? 1 : 0);
          expect(challenges).toBe(challenge ? 1 : 0);
          expect(posts).toEqual(
            mode === "not sent"
              ? []
              : [
                  methodsPath +
                    (stage && retry ? "?review_capture=retry_once" : ""),
                ],
          );
          if (posts.length) expect(credentialMatches).toBe(true);
          expect(replies).toBe(failure?.includes("http=none") ? 0 : 1);
          expect(listReads).toBe(mode === "changed owner" ? 1 : 2);
          if (mode === "held after commit") {
            // Let the original request finish only after the helper has failed
            // and detached. A late success must not start another operation.
            const late = page.waitForResponse(
              (r) =>
                r.url() === origin + methodsPath &&
                r.request().method() === "POST",
              { timeout: 3000 },
            );
            await releaseLate!();
            expect((await late).status()).toBe(201);
            await expect(result).rejects.toThrow(failure);
            expect(posts).toEqual([methodsPath]);
            expect(listReads).toBe(2);
            expect(listeners()).toBe(before);
          }
        } finally {
          await context.close();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
      40000,
    );
  },
);
