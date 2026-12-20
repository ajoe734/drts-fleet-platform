import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Capture the real route loop, including gotoAndSettle and Playwright's
// matchers. Only test registration and the browser boundary are substitutes.
const cases = vi.hoisted(
  () => new Map<string, (args: { page: Page }) => Promise<void>>(),
);
vi.mock("@playwright/test", async (importOriginal) => {
  const { expect } = await importOriginal<typeof import("@playwright/test")>();
  return {
    expect,
    test: Object.assign(cases.set.bind(cases), {
      describe: (_name: string, register: () => void) => register(),
      setTimeout: vi.fn(),
      beforeEach: vi.fn(),
    }),
  };
});
import "../../tenant-localization/tenant-localization.spec";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function response(
  status: number,
  type: string,
  length?: string,
  bytes?: number,
  resource = "document",
) {
  const sizes = vi.fn(async () => ({ responseBodySize: bytes }));
  const read = vi.fn(() => {
    throw new Error("private-body");
  });
  return {
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({
      "content-type": type,
      "content-length": length,
      "set-cookie": "private-cookie",
      authorization: "Bearer private-token",
    }),
    url: () =>
      "https://user:private@example.com/private-id?email=private@example.com",
    request: () => ({ resourceType: () => resource, sizes }),
    body: read,
    json: read,
    text: read,
  };
}

function browser() {
  const events = new EventEmitter();
  const checks: string[] = [];
  class Locator {
    constructor(readonly selector: string) {}
    first() {
      return this;
    }
    async _expect(expression: string, options: { isNot: boolean }) {
      checks.push(this.selector + " " + expression);
      return { matches: !options.isNot };
    }
  }
  const goto = vi.fn(async (_route: string) => response(200, "text/html"));
  const page = Object.assign(events, {
    context: () => ({ addCookies: vi.fn() }),
    addInitScript: vi.fn(),
    goto,
    locator: (selector: string) => new Locator(selector),
  });
  const run = () =>
    cases.get("zh routes render in the canonical partner-booking app")!({
      page: page as unknown as Page,
    });
  return { events, goto, checks, run };
}

function diagnostic() {
  const calls = vi.mocked(console.error).mock.calls;
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls)).not.toMatch(
    /private|@|Bearer|cookie|email|https:|\?/i,
  );
  const [line] = calls[0]!;
  expect(line).toMatch(/^\[tenant-localization\] /);
  return JSON.parse(line.slice("[tenant-localization] ".length));
}

it("retains the failing partner route assertion and reports only safe response metadata", async () => {
  const { run, goto, events } = browser();
  const doc = response(
    500,
    "Text/HTML; charset=utf-8; private-param",
    undefined,
    145,
  );
  const empty = response(200, "application/json", "0", 0, "fetch");
  goto
    .mockImplementationOnce(async () => response(200, "text/html"))
    .mockImplementationOnce(async () => {
      events.emit("response", doc);
      events.emit("response", empty);
      events.emit(
        "pageerror",
        new SyntaxError("Unexpected end of JSON input private-data"),
      );
      return doc;
    });
  await expect(run()).rejects.toThrow("toBeTruthy");
  expect(goto).toHaveBeenCalledTimes(2);
  expect(goto).toHaveBeenLastCalledWith("/bank-demo-alpha-airport", {
    waitUntil: "domcontentloaded",
  });
  expect(diagnostic()).toEqual({
    phase: "settle",
    jsonUnexpectedEnd: true,
    document: {
      status: 500,
      mediaType: "text/html",
      contentLength: "unknown",
      responseBodySize: 145,
    },
    requests: [
      {
        status: 200,
        mediaType: "application/json",
        contentLength: 0,
        responseBodySize: 0,
      },
    ],
  });
  expect(doc.body).not.toHaveBeenCalled();
  expect(empty.body).not.toHaveBeenCalled();
  expect(events.eventNames()).toEqual([]);
});
