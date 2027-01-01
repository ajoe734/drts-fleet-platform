import {
  maskPassengerCookies,
  watchPassengerCookies,
} from "./passenger-cookie-mask";
import { safeRequest } from "./safe-request";
import { expect, type Page } from "@playwright/test";
import {
  PAX,
  camel,
  directOtpVerify,
  logoutFromAccount,
  reviewPhoneTarget,
} from "../pax-bureau-acceptance/otp-consent-journey";

/** Phones signed in before giving up; the public trial allows the same. */
const SIGN_IN_ATTEMPTS = 5;

/** Five apart keeps a retry off the phones the other specs draw from the same
 * run id (offsets 0, 50, 77, 88 and 89). */
const RETRY_STEP = 5;

/** The run id picks the first phone in 0900000000–0900000099. */
export function rehearsalPhones(
  offset: number,
  runId = process.env.GITHUB_RUN_ID ?? "1",
) {
  return Array.from({ length: SIGN_IN_ATTEMPTS }, (_, attempt) => {
    const suffix = (Number(runId) + offset + attempt * RETRY_STEP) % 100;
    return `09000000${String(suffix).padStart(2, "0")}`;
  });
}

async function accountCanBook(page: Page) {
  const response = await safeRequest(page).get(
    `${PAX}/api/passenger-app/review-demo/trial/readiness`,
  );
  expect(response.status(), "Rehearsal account readiness").toBe(200);
  const { canBook } = camel(await response.json()).data;
  expect(typeof canBook, "Rehearsal account readiness").toBe("boolean");
  return canBook as boolean;
}

/** True unless the account already holds a verified contact phone matching
 * this target, so a retried sign-in never re-sends/re-verifies an OTP. */
export function needsContactPhoneVerification(
  account:
    | { contactPhoneVerified?: boolean; contactPhone?: string | null }
    | null
    | undefined,
  canonicalTarget: string,
): boolean {
  return !(
    account?.contactPhoneVerified && account.contactPhone === canonicalTarget
  );
}

// passenger-otp.service.ts shares resendAfter across login and contact
// verification for the same phone. The login response contains no retry time.
const OTP_COOLDOWN_MS = 60_000;

async function requestContactPhoneOtp(
  page: Page,
  phone: string,
  loginCompletedAt?: number,
) {
  const deadline = Date.now() + 65_000;
  if (loginCompletedAt !== undefined) {
    // Count readiness and /me against the wait. Do not probe a known
    // cooldown with POSTs: even a 429 can outlive the request timeout.
    const remaining = loginCompletedAt + OTP_COOLDOWN_MS - Date.now();
    if (remaining > 0)
      await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  for (;;) {
    const requested = await safeRequest(page).post(
      `${PAX}/api/passenger-app/review-demo/otp`,
      {
        data: { target: phone, purpose: "verify_contact_phone" },
        headers: { "Content-Type": "application/json", Origin: PAX },
      },
    );
    if (requested.status() === 201) return requested;
    if (requested.status() !== 429 || Date.now() >= deadline) {
      expect(requested.status(), "Rehearsal contact-phone OTP").toBe(201);
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}

/**
 * Verifies the signed-in rehearsal passenger's contact phone through the real
 * verify_contact_phone OTP path (review-demo's /otp for the simulated SMS,
 * then the real /auth/otp/verify to consume it), so booking succeeds once
 * REQUIRE_SMS_VERIFICATION is on. Idempotent: a no-op once this phone is
 * already the account's verified contact phone.
 */
export async function verifyRehearsalContactPhone(
  page: Page,
  phone: string,
  loginCompletedAt?: number,
) {
  watchPassengerCookies(page, PAX);
  await maskPassengerCookies(page, PAX);
  const target = reviewPhoneTarget(phone);
  const me = await safeRequest(page).get(`${PAX}/api/passenger-app/me`);
  expect(me.status(), "Rehearsal contact-phone readiness").toBe(200);
  const { account } = camel(await me.json()).data;
  if (!needsContactPhoneVerification(account, target)) return;
  const requested = await requestContactPhoneOtp(page, phone, loginCompletedAt);
  const { challenge, code } = camel(await requested.json()).data;
  const verified = await directOtpVerify(page, {
    target,
    provider: "phone",
    code,
    challenge,
  });
  expect(verified.status(), "Rehearsal contact-phone verify").toBe(201);
}

/**
 * A rehearsal phone whose earlier charge ended in manual_recovery can never
 * book again, and nothing in the product clears it. Asks the read-only check
 * the public trial uses and moves to the next phone, so a run does not fail on
 * which phone its id happened to draw. Booking still enforces the same rule.
 * `signIn` must work from any page: a retry starts where sign-out left it.
 */
export async function signInBookablePassenger(
  page: Page,
  offset: number,
  signIn: (phone: string) => Promise<void>,
) {
  safeRequest(page);
  watchPassengerCookies(page, PAX);
  const phones = rehearsalPhones(offset);
  for (const phone of phones) {
    await signIn(phone);
    const loginCompletedAt = Date.now();
    await maskPassengerCookies(page, PAX);
    if (await accountCanBook(page)) {
      await verifyRehearsalContactPhone(page, phone, loginCompletedAt);
      return phone;
    }
    console.log(
      `[shared-order] rehearsal phone ${phone} cannot book; trying the next one`,
    );
    await logoutFromAccount(page);
  }
  throw new Error(`No rehearsal phone can book: ${phones.join(", ")}`);
}

export const signInOnReviewPage = (page: Page, offset: number) =>
  signInBookablePassenger(page, offset, async (phone) => {
    await page.goto(`${PAX}/review`);
    await page.getByLabel("演練手機", { exact: true }).fill(phone);
    await page.getByRole("checkbox").check();
    const requested = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          "/api/passenger-app/review-demo/otp" &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "取得模擬簡訊" }).click();
    expect((await requested).ok()).toBe(true);
    await page.getByRole("button", { name: "驗證並登入演練帳戶" }).click();
    await expect(page.getByTestId("review-passenger-id")).toBeVisible();
  });
