// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import {
  consumeAuthReturnPath,
  loginPath,
  readAuthReturnTarget,
  saveAuthReturnTarget,
} from "../../../apps/passenger-app-web/lib/auth/return-path";

const id = "98Dab7a1-352b-4c63-811c-6447cc4e2437";
afterEach(() => sessionStorage.clear());

it.each([
  ["rides", "/rides"],
  [`ride:${id}`, `/rides/${id}`],
  [`receipt:${id}`, `/rides/${id}/receipt`],
] as const)(
  "round trips %s through OTP and one OAuth callback",
  (target, path) => {
    const search = new URL(loginPath(target), "https://example.test")
      .searchParams;
    expect(consumeAuthReturnPath(search)).toBe(path);
    saveAuthReturnTarget(readAuthReturnTarget(search));
    expect(consumeAuthReturnPath()).toBe(path);
    expect(consumeAuthReturnPath()).toBe("/");
  },
);

it.each([
  "/rides",
  `/rides/${id}`,
  `/r/${id}`,
  "ride:shared-token",
  "ride:../account",
  "ride://example.test",
  `receipt:${id}/..`,
  `receipt:${id}?next=//example.test`,
  `ride:${id}#account`,
  `ride:${id}%2Freceipt`,
  `ride:${id}\n`,
  `rides:${id}`,
])("rejects %s in both query and callback storage", (returnTo) => {
  expect(consumeAuthReturnPath(new URLSearchParams({ returnTo }))).toBe("/");
  sessionStorage.setItem("pax.auth.return_to", returnTo);
  expect(consumeAuthReturnPath()).toBe("/");
  expect(sessionStorage.length).toBe(0);
});

it("discards an abandoned receipt when signing in from a fresh login", () => {
  saveAuthReturnTarget(`receipt:${id}`);
  expect(consumeAuthReturnPath(new URLSearchParams())).toBe("/");
  expect(consumeAuthReturnPath()).toBe("/");
});
