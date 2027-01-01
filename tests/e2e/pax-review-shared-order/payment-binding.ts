import { expect, type Page } from "@playwright/test";
import {
  completeStageThreeD,
  fillStageCard,
} from "../pax-psp-sandbox/ecpay-browser";
import { Redactor, STAGE_TEST_CARD } from "../pax-psp-sandbox/evidence";
import { safeRequest } from "./safe-request";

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

async function cards(page: Page, origin: string) {
  const response = await safeRequest(page).get(origin + methodsPath);
  expect(response.status()).toBe(200);
  const rows: { payment_method_id: string; last4: string }[] = (
    await response.json()
  ).data.methods;
  expect(Array.isArray(rows)).toBe(true);
  for (const card of rows) expect(card.payment_method_id).toBeTruthy();
  return rows;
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
) {
  const provider = await reviewProvider(page, origin);
  const before = await cards(page, origin);
  if (!trial) await page.goto(origin + "/account/payment-methods");
  else {
    expect(provider).toBe("ecpay");
    expect(before).toHaveLength(0);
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
    const { data } = await session.json();
    expect(data.provider).toBe("ecpay");
    expect(data.sandbox).toBe(true);
    expect(data.server_type).toBe("Stage");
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
  const [bound] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === origin + methodsPath + suffix &&
        r.request().method() === "POST",
    ),
    page.getByRole("button", { name: "綁定卡片", exact: true }).click(),
  ]);
  expect(bound.ok()).toBe(true);
  const result = (await bound.json()).data;
  if (provider === "ecpay" && result.status === "action_required") {
    await verifyStage(page, origin, redactor);
  } else {
    expect(result.status).toBe("completed");
    expect(result.method.payment_method_id).toBeTruthy();
  }
  const after = await cards(page, origin);
  expect(after).toHaveLength(before.length + 1);
  const created = after.filter(
    (card) =>
      !before.some((old) => card.payment_method_id === old.payment_method_id),
  );
  expect(created).toHaveLength(1);
  if (provider === "ecpay")
    expect(created[0]!.last4).toBe(STAGE_TEST_CARD.last4);
  if (result.status === "completed")
    expect(created[0]!.payment_method_id).toBe(result.method.payment_method_id);
  return created[0]!.payment_method_id;
}
