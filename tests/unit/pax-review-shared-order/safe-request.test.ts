import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import { maskSetCookies } from "../../e2e/pax-review-shared-order/passenger-cookie-mask";
import { signInBookablePassenger } from "../../e2e/pax-review-shared-order/rehearsal-passenger";
import {
  readErrorCode,
  safeRequest,
} from "../../e2e/pax-review-shared-order/safe-request";
import {
  PAX,
  reviewPhoneTarget,
} from "../../e2e/pax-bureau-acceptance/otp-consent-journey";

// Only the runner pipe is substituted here. The Playwright probe also
// exercises the real Ubuntu pipe and both of the deployed reporters.
const directives = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (load) => ({
  ...(await load<typeof import("node:fs")>()),
  openSync: () => 1,
  fstatSync: () => ({ isFIFO: () => true }),
  writeSync: (_: number, data: Buffer) => {
    directives.push(data.toString());
    return data.length;
  },
  closeSync: () => {},
}));

afterEach(() => {
  directives.length = 0;
  vi.unstubAllEnvs();
});

function actionsWorker() {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("RUNNER_OS", "Linux");
  vi.stubEnv("GITHUB_RUN_ID", "1");
  vi.stubEnv("TEST_WORKER_INDEX", "0");
}

it("counts both newlines and escaped bytes in the atomic write limit", () => {
  actionsWorker();
  const padding = "x".repeat(4096 - Buffer.byteLength("\n::add-mask::%25\n"));
  maskSetCookies([`pax_session=${padding}%`]);
  expect(directives[0] === `\n::add-mask::${padding}%25\n`).toBe(true);
  expect(() => maskSetCookies([`pax_session=${padding}x%`])).toThrow(
    "Passenger cookie mask registration failed",
  );
  expect(directives.length).toBe(1);
});

it("masks the current login before the first read, then browser and API rotations", async () => {
  actionsWorker();
  const session = randomUUID();
  const refresh = randomUUID();
  const browserRotation = randomUUID();
  const apiRotation = randomUUID();
  const masked = (value: string) =>
    directives.includes(`\n::add-mask::${value}\n`);
  let phone = "";
  let observe!: (response: unknown) => Promise<void>;
  const get = vi.fn(async (url: string) => {
    expect(masked(refresh) && masked(session)).toBe(true);
    const data = url.endsWith("/me")
      ? {
          account: {
            contact_phone_verified: true,
            contact_phone: reviewPhoneTarget(phone),
          },
        }
      : { can_book: true };
    return {
      status: () => 200,
      json: async () => ({ data }),
      headersArray: () => [
        { name: "Set-Cookie", value: `pax_refresh=${apiRotation}; HttpOnly` },
      ],
    };
  });
  const page = {
    request: { get },
    context: () => ({
      cookies: async () => [
        { name: "pax_session", value: session },
        { name: "pax_refresh", value: refresh },
        { name: "other", value: "ignored" },
      ],
    }),
    on: (_: string, handler: typeof observe) => {
      observe = handler;
    },
  } as unknown as Page;
  await signInBookablePassenger(page, 50, async (candidate) => {
    phone = candidate;
    await observe({
      url: () => PAX + "/api/passenger-app/auth/otp/verify",
      headerValues: async () => [`pax_refresh=${browserRotation}; Path=/`],
    });
    expect(masked(browserRotation)).toBe(true);
  });
  expect(get).toHaveBeenCalledTimes(2);
  expect(masked(apiRotation)).toBe(true);
  expect(masked("ignored")).toBe(false);
});

it("keeps subsequent direct POST failures free of headers, causes and private URLs", async () => {
  const value = randomUUID();
  const post = vi.fn(async () => {
    throw Object.assign(
      new Error(
        `apiRequestContext.post: read ECONNRESET\nCall log:\nAuthorization: Bearer ${value}`,
        { cause: new Error(value) },
      ),
      { headers: { cookie: value } },
    );
  });
  const page = { request: { post } } as unknown as Page;
  safeRequest(page);
  safeRequest(page);
  const error = await page.request
    .post(`${PAX}/${value}?token=${value}`)
    .catch((e: Error) => e);
  expect(error instanceof Error).toBe(true);
  expect(String(error) === "Error: POST: Request failed").toBe(true);
  expect(
    error instanceof Error &&
      error.cause === undefined &&
      !error.stack?.includes(value),
  ).toBe(true);
  expect(JSON.stringify(error).includes(value)).toBe(false);
  expect(readErrorCode(error) === "ECONNRESET").toBe(true);
  expect(post).toHaveBeenCalledTimes(1);
});

it("retains HTTP refusals and discards raw parse errors without replaying the call", async () => {
  const get = vi.fn(async () => ({
    status: () => 409,
    json: async () => {
      throw new SyntaxError(randomUUID());
    },
  }));
  const page = { request: { get } } as unknown as Page;
  const response = await safeRequest(page).get(PAX);
  expect(response.status()).toBe(409);
  const result = await response.json().catch((e: Error) => e.message);
  expect(result === "GET HTTP 409: invalid JSON").toBe(true);
  expect(get).toHaveBeenCalledTimes(1);
  expect(directives.length).toBe(0);
});
