import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  logoutFromAccount,
  reviewPhoneTarget,
} from "../../e2e/pax-bureau-acceptance/otp-consent-journey";
import {
  rehearsalPhones,
  signInBookablePassenger,
} from "../../e2e/pax-review-shared-order/rehearsal-passenger";

vi.mock(
  "../../e2e/pax-bureau-acceptance/otp-consent-journey",
  async (load) => ({
    ...(await load<object>()),
    logoutFromAccount: vi.fn(async () => undefined),
  }),
);

/** Run 42008798116 failed deploy acceptance on 0900000004. */
const FAILED_RUN = "42008798116";
const DISPATCH_TIMEOUT_OFFSET = 88;
const SPEC_OFFSETS = [0, 50, 77, 88, 89];

/** `verified` answers the `/me` read-back `verifyRehearsalContactPhone` makes
 * right after a `canBook: true` answer, so the account already looks
 * contact-phone-verified and the step is a no-op (no OTP calls queued here). */
const pageReading = (
  ...answers: { status?: number; canBook?: unknown; verified?: string }[]
) => {
  const get = vi.fn(async () => {
    const { status = 200, canBook, verified } = answers.shift()!;
    return {
      status: () => status,
      json: async () => ({
        data:
          verified === undefined
            ? { can_book: canBook }
            : {
                account: {
                  contact_phone_verified: true,
                  contact_phone: verified,
                },
              },
      }),
    };
  });
  return { request: { get } } as never;
};
const signInStub = () =>
  vi.fn<(phone: string) => Promise<void>>(async () => undefined);

beforeEach(() => {
  vi.stubEnv("GITHUB_RUN_ID", FAILED_RUN);
  vi.mocked(logoutFromAccount).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

test("a bookable first phone is the same phone the run id always drew", async () => {
  const signIn = signInStub();

  const phone = await signInBookablePassenger(
    pageReading(
      { canBook: true },
      { verified: reviewPhoneTarget("0900000004") },
    ),
    DISPATCH_TIMEOUT_OFFSET,
    signIn,
  );

  expect(phone).toBe("0900000004");
  expect(signIn.mock.calls).toEqual([["0900000004"]]);
  expect(logoutFromAccount).not.toHaveBeenCalled();
});

test("a phone that cannot book is signed out before the next phone signs in", async () => {
  const order: string[] = [];
  vi.mocked(logoutFromAccount).mockImplementationOnce(async () => {
    order.push("sign out");
  });

  const phone = await signInBookablePassenger(
    pageReading(
      { canBook: false },
      { canBook: true },
      { verified: reviewPhoneTarget("0900000009") },
    ),
    DISPATCH_TIMEOUT_OFFSET,
    async (candidate) => {
      order.push(candidate);
    },
  );

  expect(phone).toBe("0900000009");
  expect(order).toEqual(["0900000004", "sign out", "0900000009"]);
});

test("the run fails by name when no phone can book", async () => {
  const signIn = signInStub();
  const answers = Array.from({ length: 5 }, () => ({ canBook: false }));

  await expect(
    signInBookablePassenger(
      pageReading(...answers),
      DISPATCH_TIMEOUT_OFFSET,
      signIn,
    ),
  ).rejects.toThrow(
    "No rehearsal phone can book: 0900000004, 0900000009, 0900000014, 0900000019, 0900000024",
  );
  expect(signIn).toHaveBeenCalledTimes(5);
});

test.each([
  ["an error status", { status: 500 }],
  ["an unreadable answer", { canBook: "unknown" }],
])("%s from the check fails the step, not a retry", async (_name, answer) => {
  const signIn = signInStub();

  await expect(
    signInBookablePassenger(
      pageReading(answer),
      DISPATCH_TIMEOUT_OFFSET,
      signIn,
    ),
  ).rejects.toThrow("toBe");
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(logoutFromAccount).not.toHaveBeenCalled();
});

test("a retry never lands on the first phone of another spec in the same run", () => {
  for (const runId of ["0", "37", FAILED_RUN]) {
    for (const offset of SPEC_OFFSETS) {
      const [, ...retries] = rehearsalPhones(offset, runId);
      const others = SPEC_OFFSETS.filter((other) => other !== offset).map(
        (other) => rehearsalPhones(other, runId)[0],
      );
      expect(retries.filter((phone) => others.includes(phone))).toEqual([]);
    }
  }
});
