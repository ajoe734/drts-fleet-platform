// After a production passenger-app-web build, run from the repo root:
// pnpm exec tsx --tsconfig apps/api/tsconfig.json tests/e2e/pax-review-shared-order/payment-return.browser.ts
// All Chromium hosts resolve to loopback. Exercise Next headers, links, the
// cookie BFF and the Stage adapter without any cloud, PSP or Maps connection.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:net";
import { createServer as httpsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect, type Browser } from "@playwright/test";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { authority } from "../../unit/pax-live-tracking-20261017/fixture";
import { stageBindingFixture } from "../../unit/pax-review-shared-order-demo-20261015/stage-binding-fixture";
import { fares, me } from "../../unit/pax-web-shell-20261009/api-wire-fixtures";

const ride = "https://ride.smarttransport.tw";
const run = "https://drts-dev-passenger-app-web-test-uc.a.run.app";
const methods = "/api/passenger-app/payment-methods";
const callback = run + methods + "/ecpay/callback";
const resultPath = methods + "/ecpay/order-result";
const payment = "/account/payment-methods";
const challenge = "https://cc-stage.ecpay.com.tw/ThreeD/Verify";
const trip = authority("assigned");

function trial(provider: "fake" | "ecpay") {
  let phone = "";
  const binding = stageBindingFixture({
    DRTS_ENV: "development",
    PAX_REVIEW_DEMO_ENABLED: "true",
    PSP_PROVIDER: "ecpay",
    PSP_RETURN_URL: callback,
    PSP_ORDER_RESULT_URL: run + resultPath,
    PSP_ORDER_RESULT_ORIGINS: [ride, run].join(","),
  });
  const card = {
    paymentMethodId: crypto.randomUUID(),
    last4: "2222",
    cardType: "VISA",
    expiryMonth: "12",
    expiryYear: "2099",
    isDefault: true,
  };
  const cards: (typeof card)[] = [];
  const api = createServer(async (req, res) => {
    const path = new URL(req.url!, run).pathname.replace(
      /^\/api\/passenger-app/,
      "",
    );
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(deepToSnakeCase({ data })));
    };
    if (path === "/review-demo/config")
      return send({ enabled: true, paymentProvider: provider });
    if (path === "/review-demo/otp") {
      phone = "+886" + JSON.parse(body).target.slice(1);
      return send({ success: true, challenge: "login", code: "123456" });
    }
    if (path === "/auth/otp/verify")
      return send({
        result: "logged_in",
        accessToken: "trial-session",
        refreshToken: "trial-refresh",
      });
    // Only the external callback can complete without the host-only cookie.
    if (
      path === "/payment-methods/ecpay/order-result" &&
      req.method === "POST"
    ) {
      cards.push(card);
      return send({ status: "completed" });
    }
    if (req.headers.authorization !== "Bearer trial-session")
      return send({}, 401);
    switch (path) {
      case "/me":
        return send({
          account: {
            ...me.account,
            verifiedPhone: phone,
            contactPhone: phone,
            termsVersion: "review-terms-v1",
            privacyVersion: "review-privacy-v1",
            feeAcknowledgementVersion: fares.currentVersion.version,
          },
        });
      case "/review-demo/trial/readiness":
        return send({ canBook: true });
      case "/fares":
        return send(fares);
      case "/booking-settings":
      case "/settings":
        return send({ minLeadTimeMinutes: 1, requireSmsVerification: true });
      case "/rides":
        return send({ rides: [] });
      case "/rides/active":
        return send({ rides: [trip] });
      case "/rides/" + trip.order.orderId:
        return send({ ride: trip });
      case "/payment-methods/binding-session": {
        if (req.method !== "POST") return send({}, 405);
        const session = await binding.controller.createBindingSession(
          null,
          req.headers.origin,
        );
        return send(session.data, 201);
      }
      case "/payment-methods": {
        if (req.method === "GET") return send({ methods: cards });
        if (provider === "fake") {
          cards.push(card);
          return send({ status: "completed", method: card }, 201);
        }
        const result = await binding.controller.bind(
          null,
          JSON.parse(body),
          undefined,
          req.headers.origin,
        );
        return send(result.data, 201);
      }
      default:
        return send({}, 404);
    }
  });
  return { api, cards, sent: binding.sent };
}

const sdk = `window.ECPay = {
  initialize(s,l,ready){ready()},
  addBindingCard(t,l,ready){document.querySelector("#ECPayPayment").innerHTML='<div class="ecpay-JsType"></div>';ready()},
  getBindCardPayToken(ready){ready({BindCardPayToken:"fixture_opaque_pay_token"})}
}`;
const maps = `class ElementStub {
  setMap(){} setPosition(){} setVisible(){} addListener(){} setCenter(){} setZoom(){} panTo(){}
  getProjection(){return null}
}
window.google={ maps:{
  Map:class extends ElementStub {constructor(el){super();el.dataset.googleMap="ready"}},
  Marker:ElementStub, OverlayView:ElementStub, LatLng:ElementStub
}};
window.__drtsPassengerMapsReady();`;

async function walk(
  browser: Browser,
  origin: string,
  provider: "fake" | "ecpay",
  fixture: ReturnType<typeof trial>,
) {
  const page = await browser.newPage({
    ignoreHTTPSErrors: true,
    locale: "zh-TW",
    viewport: { width: 390, height: 844 },
  });
  page.setDefaultTimeout(15000);
  let scripts = 0;
  const blocked: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy"))
      blocked.push(message.text());
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === ride || url.origin === run) return route.continue();
    const script = (body: string) =>
      route.fulfill({ contentType: "application/javascript", body });
    if (url.host === "code.jquery.com") return script("window.jQuery={}");
    if (url.host === "ecpg-stage.ecpay.com.tw") return script(sdk);
    if (url.host === "maps.googleapis.com" && url.pathname === "/maps/api/js") {
      scripts++;
      return script(maps);
    }
    if (url.href === challenge) {
      // Use the adapter's session URL, not the origin the test expects.
      return route.fulfill({
        contentType: "text/html",
        body: `<form method="post" action="${fixture.sent[0]?.[2]}"><input name="ResultData" value="{}"><button>Confirm</button></form>`,
      });
    }
    return route.abort();
  });
  const strip = page.getByLabel("線上試用");
  const link = (name: string) => strip.getByRole("link", { name, exact: true });
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const rendered = page.locator('[data-google-map="ready"]');
  try {
    await page.goto(origin + "/trial");
    await button("開始試用").click();
    if (provider === "ecpay") {
      await expect(page).toHaveURL(origin + payment);
      await button("新增信用卡").click();
      await button("綁定卡片").click();
      await page.getByRole("link", { name: "前往付款商安全驗證" }).click();
      await button("Confirm").click();
      await expect(page).toHaveURL(origin + payment + "?ecpay_3ds=completed");
      expect(fixture.sent).toEqual([
        ["GetTokenbyBindingCard", callback, origin + resultPath],
        ["CreateBindCard", callback, origin + resultPath],
      ]);
      await expect(
        page.getByText("2222", { exact: false }).first(),
      ).toBeVisible();
      await expect(strip).toBeVisible();
      await link("叫車").click();
    }
    await expect(page).toHaveURL(origin + "/");
    await expect(strip).toBeVisible();
    expect(fixture.cards).toHaveLength(1);
    const fee = button("我已閱讀並同意");
    await expect(
      fee.or(page.locator("[data-address-map-picker]").first()).first(),
    ).toBeVisible();
    if (await fee.isVisible()) await fee.click();
    await expect(rendered).toHaveCount(2);
    expect(scripts).toBe(1);
    expect(blocked).toEqual([]);

    // Re-enter the payment document, then reach a ride via the actual history link.
    const document = page.waitForResponse(
      (r) =>
        r.request().resourceType() === "document" &&
        r.url() === origin + payment,
    );
    if (provider === "fake") await page.goto(origin + payment);
    else await link("付款方式").click();
    const policy = (await document).headers()["content-security-policy"];
    expect(policy).toContain("ecpg-stage.ecpay.com.tw");
    expect(policy).not.toContain("maps.googleapis.com");
    await expect(
      page.getByText("2222", { exact: false }).first(),
    ).toBeVisible();
    await link("我的行程").click();
    await page.locator(`a[href="/rides/${trip.order.orderId}"]`).click();
    await expect(page.getByRole("region", { name: "行程地圖" })).toBeVisible();
    await expect(rendered).toHaveCount(1);
    await expect(strip).toBeVisible();
    expect(scripts).toBe(2);
    expect(blocked).toEqual([]);
    console.log({
      origin,
      provider,
      cards: fixture.cards.length,
      trial: await strip.isVisible(),
      scripts,
      bookingMaps: 2,
      rideMaps: 1,
      cspBlocks: blocked.length,
    });
  } finally {
    await page.close();
  }
}

async function listen(server: Server) {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing loopback port");
  return address.port;
}

async function main() {
  const dir = resolve("apps/passenger-app-web");
  const scratch = mkdtempSync(join(tmpdir(), "pax-payment-test-"));
  const key = join(scratch, "key.pem");
  const cert = join(scratch, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
      ],
      { stdio: "ignore" },
    );
    Object.assign(process.env, {
      NODE_ENV: "production",
      // Use the build's config as the Next standalone server does.
      __NEXT_PRIVATE_STANDALONE_CONFIG: JSON.stringify(
        JSON.parse(
          readFileSync(join(dir, ".next/required-server-files.json"), "utf8"),
        ).config,
      ),
      NEXT_TELEMETRY_DISABLED: "1",
      GOOGLE_MAPS_BROWSER_KEY: "local-only",
      MAP_PROVIDER_MODE: "external",
      MAP_PROVIDER_NAME: "google",
      MAP_PROVIDER_ALLOWED_ORIGINS: [ride, run].join(","),
    });
    const next = createRequire(join(dir, "package.json"))("next")({
      dev: false,
      dir,
    });
    await next.prepare();
    const web = httpsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      next.getRequestHandler(),
    );
    const port = await listen(web);
    try {
      const browser = await chromium.launch({
        args: [
          `--host-resolver-rules=MAP * 127.0.0.1:${port}`,
          "--no-proxy-server",
        ],
      });
      try {
        for (const [origin, provider] of [
          [ride, "ecpay"],
          [run, "ecpay"],
          [ride, "fake"],
        ] as const) {
          const fixture = trial(provider);
          process.env.DRTS_API_URL =
            "http://127.0.0.1:" + (await listen(fixture.api));
          try {
            await walk(browser, origin, provider, fixture);
          } finally {
            fixture.api.close();
            fixture.api.closeAllConnections();
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      web.close();
      web.closeAllConnections();
      await next.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
