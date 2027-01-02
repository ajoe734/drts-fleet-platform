import { expect, type Page, type Request } from "@playwright/test";
import {
  completeStageThreeD,
  fillStageCard,
} from "../pax-psp-sandbox/ecpay-browser";
import { Redactor, STAGE_TEST_CARD } from "../pax-psp-sandbox/evidence";
import { decodePassengerPaymentMethod } from "../../../packages/passenger-client/src/payment/client";
import { readErrorCode, safeRequest } from "./safe-request";

type Provider = "fake" | "ecpay";
const observed = new WeakMap<Page, Provider>();
const methodsPath = "/api/passenger-app/payment-methods";
const stageOrigins = new Set([
  "https://ecpg-stage.ecpay.com.tw",
  "https://payment-stage.ecpay.com.tw",
  "https://cc-stage.ecpay.com.tw",
]);

/** Confirm the running API as well as the intended deploy profile. */
export async function reviewProvider(
  page: Page,
  origin: string,
): Promise<Provider> {
  const response = await safeRequest(page).get(
    origin + "/api/passenger-app/review-demo/config",
  );
  expect(response.status()).toBe(200);
  const { data } = await response.json();
  expect(data?.enabled).toBe(true);
  const provider: unknown = data?.payment_provider;
  if (provider !== "fake" && provider !== "ecpay")
    throw new Error("Missing active review payment provider");
  const expected = process.env.PAX_REVIEW_EXPECTED_PAYMENT_PROVIDER;
  if (expected) expect(provider).toBe(expected);
  if (observed.has(page)) expect(provider).toBe(observed.get(page));
  // Never navigate a private context carrying Cloud Run headers to a PSP.
  if (
    provider === "ecpay" &&
    process.env.PAX_REVIEW_PUBLIC_PASSENGER !== "true"
  )
    throw new Error("ECPay Stage requires the public passenger context");
  observed.set(page, provider);
  return provider;
}

export function paymentEvidence(page: Page) {
  const provider = observed.get(page);
  if (!provider) throw new Error("Review payment provider not checked");
  return {
    paymentProvider: provider,
    paymentEnvironment: provider === "ecpay" ? "Stage" : "simulation",
  };
}

// Match PaymentMethodsScreen.readOwnedMethods: the session must still own
// the list after the GET, including after a Stage round trip. Never print IDs.
async function ownedCards(page: Page, origin: string, owner?: string) {
  const deadline = Date.now() + 15_000;
  async function read(path: string) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Payment readback timeout");
    const response = await safeRequest(page).get(origin + path, {
      timeout,
      maxRedirects: 0,
    });
    if (response.status() !== 200)
      throw new Error("Payment readback unavailable");
    return (await response.json()).data;
  }
  async function account(): Promise<string> {
    const { account } = await read("/api/passenger-app/me");
    const id: unknown = account?.drts_passenger_id;
    if (account?.status !== "active" || typeof id !== "string" || !id.trim())
      throw new Error("Active payment owner unavailable");
    return id;
  }
  const id = await account();
  if (owner !== undefined && id !== owner)
    throw new Error("Payment account changed");
  const rows: unknown = (await read(methodsPath)).methods;
  if (!Array.isArray(rows)) throw new Error("Invalid payment list");
  const methods = rows.map(decodePassengerPaymentMethod);
  const ids = new Set(methods.map((card) => card.paymentMethodId));
  if (
    ids.size !== methods.length ||
    methods.filter((card) => card.isDefault).length > 1
  )
    throw new Error("Ambiguous payment list");
  if ((await account()) !== id) throw new Error("Payment account changed");
  return { owner: id, methods, ids };
}

async function verifyStage(page: Page, origin: string, redactor: Redactor) {
  const link = page.getByRole("link", {
    name: "前往付款商安全驗證",
    exact: true,
  });
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  if (!href || !stageOrigins.has(new URL(href).origin))
    throw new Error("Unexpected Stage challenge origin");
  const [result] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === origin + methodsPath + "/ecpay/order-result" &&
        r.request().method() === "POST",
      { timeout: 120000 },
    ),
    (async () => {
      await link.click();
      if (!stageOrigins.has(new URL(page.url()).origin))
        throw new Error("Unexpected Stage OTP origin");
      await completeStageThreeD(page, redactor);
    })(),
  ]);
  expect(result.status()).toBe(303);
  await expect(page).toHaveURL(
    origin + "/account/payment-methods?ecpay_3ds=completed",
  );
}

/** Drive the same PM-02 as a passenger. No direct bind, retry, or callback injection. */
export async function bindReviewCard(
  page: Page,
  origin: string,
  scenario: "success" | "retry_once",
  trial = false,
  bindTimeoutMs = 30_000,
) {
  if (!Number.isSafeInteger(bindTimeoutMs) || bindTimeoutMs <= 0)
    throw new Error("Invalid binding deadline");
  const provider = await reviewProvider(page, origin);
  const before = await ownedCards(page, origin);
  if (!trial) await page.goto(origin + "/account/payment-methods");
  else {
    expect(provider).toBe("ecpay");
    expect(before.methods.length).toBe(0);
    await expect(page).toHaveURL(origin + "/account/payment-methods");
  }
  const add = page.getByRole("button", { name: "新增信用卡", exact: true });
  const fake = page.getByLabel("模擬 PSP 結果", { exact: true });
  const stage = page.getByLabel("綠界測試情境", { exact: true });
  const redactor = new Redactor();
  if (provider === "fake") {
    await fake.selectOption(scenario);
    await expect(stage).toHaveCount(0);
    await add.click();
    await expect(page.getByTestId("ecpay-hosted-fields-container")).toHaveCount(
      0,
    );
  } else {
    await expect(page.getByText(/綠界公開測試卡/)).toBeVisible();
    await expect(fake).toHaveCount(0);
    if (trial) await expect(stage).toHaveCount(0);
    else await stage.selectOption(scenario);
    const [session] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url() === origin + methodsPath + "/binding-session" &&
          r.request().method() === "POST",
      ),
      add.click(),
    ]);
    expect(session.status()).toBe(201);
    expect(await session.request().headerValue("origin")).toBe(origin);
    const data = await session.json().then(
      (body) => body?.data,
      () => null,
    );
    if (
      data?.provider !== "ecpay" ||
      data.sandbox !== true ||
      data.server_type !== "Stage"
    )
      throw new Error("Expected a verified Stage binding session");
    await expect(
      page.getByTestId("ecpay-hosted-fields-container"),
    ).toBeVisible();
    for (const value of [
      STAGE_TEST_CARD.number,
      STAGE_TEST_CARD.cvv,
      STAGE_TEST_CARD.otp,
    ])
      redactor.add(value);
    await fillStageCard(page, redactor);
  }
  const suffix =
    provider === "ecpay" && scenario === "retry_once"
      ? "?review_capture=retry_once"
      : "";
  // Observe the actual UI request before the single click. request.response()
  // pairs headers with that request even if a previous attempt replies late.
  let posts = 0;
  let sent!: (request: Request) => void;
  const dispatched = new Promise<Request>((resolve) => {
    sent = resolve;
  });
  const observe = (request: Request) => {
    if (request.method() !== "POST") return;
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname !== methodsPath) return;
    posts++;
    sent(request);
  };
  let phase = "dispatch";
  let http: number | undefined;
  let timedOut = false;
  async function submit(): Promise<
    { status: "completed"; id: string } | { status: "verified" }
  > {
    let timer: ReturnType<typeof setTimeout>;
    // One deadline covers the click, PM-02 account checks, dispatch, headers
    // and JSON body. No continuation can issue another POST after expiry.
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("Binding timeout"));
      }, bindTimeoutMs);
    });
    const within = <T>(operation: Promise<T>) =>
      Promise.race([operation, expired]);
    try {
      const [request] = await within(
        Promise.all([
          dispatched,
          page
            .getByRole("button", { name: "綁定卡片", exact: true })
            .click({ timeout: Math.min(bindTimeoutMs, 15_000) }),
        ]),
      );
      phase = "target";
      if (request.url() !== origin + methodsPath + suffix || posts !== 1)
        throw new Error("Unexpected binding request");
      phase = "response";
      const bound = await within(request.response());
      if (!bound) throw new Error("Binding transport failed");
      http = bound.status();
      phase = "http";
      if (!bound.ok()) throw new Error("Binding refused");
      phase = "body";
      const result = (await within(bound.json())).data;
      if (provider === "ecpay" && result?.status === "action_required") {
        // Only an acknowledged challenge may enter the existing 3DS flow.
        clearTimeout(timer!);
        phase = "challenge";
        if (posts !== 1) throw new Error("Duplicate binding request");
        await verifyStage(page, origin, redactor);
        return { status: "verified" };
      }
      phase = "unconfirmed";
      if (result?.status !== "completed") throw new Error("Binding incomplete");
      return {
        status: "completed",
        id: decodePassengerPaymentMethod(result.method).paymentMethodId,
      };
    } finally {
      clearTimeout(timer!);
    }
  }

  let readback = "unavailable";
  page.on("request", observe);
  try {
    // Dispatch alone does not prove receipt. A new row without a confirmed
    // response is diagnostic only. After failure we only make GET requests.
    const confirmation = await submit().catch((error: unknown) => {
      if (error instanceof Error && error.name === "TimeoutError")
        timedOut = true;
      return null;
    });
    if (confirmation) phase = "readback";
    const after = await ownedCards(page, origin, before.owner);
    const added = after.methods.filter(
      (card) => !before.ids.has(card.paymentMethodId),
    );
    const created =
      added.length === 1 && after.ids.size === before.ids.size + 1
        ? added[0]
        : undefined;
    readback = created
      ? "one-new"
      : !added.length && before.ids.size === after.ids.size
        ? "unchanged"
        : "ambiguous";
    if (
      !confirmation ||
      !created ||
      (confirmation.status === "completed" &&
        created.paymentMethodId !== confirmation.id) ||
      (provider === "ecpay" && created.last4 !== STAGE_TEST_CARD.last4)
    )
      throw new Error("Binding not verified");
    phase = "list-ui";
    await expect(
      page.getByRole("button", { name: "刪除", exact: true }),
    ).toHaveCount(after.methods.length, { timeout: 15_000 });
    if (posts !== 1) throw new Error("Duplicate binding request");
    console.log(`[PM-02] confirmed posts=1 http=${http} readback=${readback}`);
    return created.paymentMethodId;
  } catch (error) {
    if (readErrorCode(error) === "ETIMEDOUT") timedOut = true;
    // Never propagate a Playwright call log, response bytes or PSP identifiers.
    throw new Error(
      `[PM-02] failed phase=${phase} posts=${posts} http=${http ?? "none"} timeout=${timedOut} readback=${readback}`,
    );
  } finally {
    page.off("request", observe);
  }
}
