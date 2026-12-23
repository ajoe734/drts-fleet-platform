import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Capture the real route loop, including gotoAndSettle and Playwright's
// matchers. Only test registration and the browser boundary are substitutes.
const cases = vi.hoisted(
  () =>
    new Map<
      string,
      (
        args: { page: Page },
        info: { project: { use: object } },
      ) => Promise<void>
    >(),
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

const mainFrame = {};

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
    frame: () => mainFrame,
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

function browser(onCheck?: (selector: string) => void) {
  const events = new EventEmitter();
  const checks: string[] = [];
  class Locator {
    constructor(readonly selector: string) {}
    first() {
      return this;
    }
    async _expect(expression: string, options: { isNot: boolean }) {
      onCheck?.(this.selector);
      checks.push(this.selector + " " + expression);
      return { matches: !options.isNot };
    }
  }
  const goto = vi.fn<() => Promise<ReturnType<typeof response> | null>>(
    async () => response(200, "text/html"),
  );
  const page = Object.assign(events, {
    mainFrame: () => mainFrame,
    context: () => ({ addCookies: vi.fn() }),
    addInitScript: vi.fn(),
    goto,
    locator: (selector: string) => new Locator(selector),
  });
  const run = (
    title = "zh routes render in the canonical partner-booking app",
  ) =>
    cases.get(title)!(
      {
        page: page as unknown as Page,
      },
      { project: { use: {} } },
    );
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
    jsonUnexpectedEndObserved: true,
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

it("reports short JSON transfers and preserves the exact navigation error", async () => {
  const { run, goto, events } = browser();
  const failure = new Error("private-url?token=private");
  const doc = response(200, "text/html", "32", 32);
  const short = response(
    200,
    "application/problem+json; charset=utf-8",
    "128",
    7,
    "xhr",
  );
  goto.mockImplementationOnce(async () => {
    events.emit("response", doc);
    events.emit("response", short);
    events.emit("pageerror", new SyntaxError("Unexpected end of JSON input"));
    throw failure;
  });
  await expect(run()).rejects.toBe(failure);
  expect(diagnostic()).toEqual({
    phase: "navigation",
    jsonUnexpectedEndObserved: true,
    document: {
      status: 200,
      mediaType: "text/html",
      contentLength: 32,
      responseBodySize: 32,
    },
    requests: [
      {
        status: 200,
        mediaType: "application/problem+json",
        contentLength: 128,
        responseBodySize: 7,
      },
    ],
  });
  expect(short.body).not.toHaveBeenCalled();
  expect(events.eventNames()).toEqual([]);
});

it.each(["throw", "null"])(
  "keeps missing response fields unknown on %s",
  async (kind) => {
    const { run, goto, events } = browser();
    if (kind === "throw") {
      const failure = new Error("private@example.com");
      goto.mockRejectedValueOnce(failure);
      await expect(run()).rejects.toBe(failure);
    } else {
      goto.mockResolvedValueOnce(null);
      await expect(run()).rejects.toThrow("toBeTruthy");
    }
    expect(diagnostic()).toEqual({
      phase: kind === "throw" ? "navigation" : "settle",
      jsonUnexpectedEndObserved: false,
      document: {
        status: "unknown",
        mediaType: "unknown",
        contentLength: "unknown",
        responseBodySize: "unknown",
      },
      requests: [],
    });
    expect(events.eventNames()).toEqual([]);
  },
);

it("keeps observing during DOM checks and excludes non-JSON contents and arbitrary headers", async () => {
  const failure = new Error("private DOM content");
  const doc = response(200, "text/plain; private=token", "invalid", -1);
  const other = response(
    502,
    "text/private@example.com",
    "123private",
    undefined,
    "fetch",
  );
  other.request().sizes.mockRejectedValue(new Error("private request"));
  const { run, goto, events } = browser((selector) => {
    if (selector === "html#__next_error__") {
      events.emit("response", other);
      throw failure;
    }
  });
  goto.mockResolvedValueOnce(doc);
  await expect(run("en booking list empty state is localized")).rejects.toThrow(
    "private DOM content",
  );
  expect(goto).toHaveBeenCalledWith("/bookings?emptyReason=no_data", {
    waitUntil: "domcontentloaded",
  });
  expect(diagnostic()).toEqual({
    phase: "settle",
    jsonUnexpectedEndObserved: false,
    document: {
      status: 200,
      mediaType: "text/plain",
      contentLength: "unknown",
      responseBodySize: "unknown",
    },
    requests: [
      {
        status: 502,
        mediaType: "other",
        contentLength: "unknown",
        responseBodySize: "unknown",
      },
    ],
  });
  expect(other.body).not.toHaveBeenCalled();
  expect(events.eventNames()).toEqual([]);
});

it("runs all nine partner routes with one listener per event and no success logs or size probes", async () => {
  const { run, goto, events, checks } = browser();
  const doc = response(200, "text/html");
  const fetch = response(200, "application/json", "29", 29, "fetch");
  goto.mockImplementation(async () => {
    expect(events.listenerCount("response")).toBe(1);
    expect(events.listenerCount("pageerror")).toBe(1);
    events.emit("response", doc);
    events.emit("response", fetch);
    return doc;
  });
  await run();
  expect(goto).toHaveBeenCalledTimes(9);
  expect(checks).toEqual(
    Array(9)
      .fill([
        "main to.be.visible",
        "html#__next_error__ to.have.count",
        "body to.have.text",
        "html to.have.attribute.value",
        "body to.have.text",
        "body to.have.text",
      ])
      .flat(),
  );
  expect(events.eventNames()).toEqual([]);
  expect(doc.request().sizes).not.toHaveBeenCalled();
  expect(fetch.request().sizes).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it("does not carry response or page errors across navigations or remove other listeners", async () => {
  const { run, goto, events } = browser();
  const external = vi.fn();
  events.on("response", external);
  goto
    .mockImplementationOnce(async () => {
      events.emit(
        "response",
        response(200, "application/json", "5", 5, "fetch"),
      );
      events.emit("pageerror", new SyntaxError("Unexpected end of JSON input"));
      return response(200, "text/html");
    })
    .mockResolvedValueOnce(response(503, "text/html"));
  await expect(run()).rejects.toThrow("toBeTruthy");
  expect(diagnostic()).toMatchObject({
    jsonUnexpectedEndObserved: false,
    requests: [],
  });
  expect(events.listeners("response")).toEqual([external]);
  expect(external).toHaveBeenCalledTimes(1);
});

it("limits pending size probes and never masks navigation errors with logging failures", async () => {
  const { run, goto, events } = browser();
  const doc = response(200, "application/json", "12");
  doc.request().sizes.mockReturnValue(new Promise(() => {}));
  const failure = new Error("private navigation");
  goto.mockImplementationOnce(async () => {
    events.emit("response", doc);
    throw failure;
  });
  vi.mocked(console.error).mockImplementationOnce(() => {
    throw new Error("private reporter");
  });
  await expect(run()).rejects.toBe(failure);
  expect(diagnostic().document).toMatchObject({
    contentLength: 12,
    responseBodySize: "unknown",
  });
  expect(events.eventNames()).toEqual([]);
});

it("bounds the failure report to recent fetch/XHR metadata and ignores static assets", async () => {
  const { run, goto, events } = browser();
  const asset = response(200, "text/javascript", "1000", 1000, "script");
  goto.mockImplementationOnce(async () => {
    for (let i = 0; i < 10; i++) {
      events.emit(
        "response",
        response(200, "application/private+json", String(i), i, "fetch"),
      );
    }
    events.emit("response", asset);
    return response(500, "text/html");
  });
  await expect(run()).rejects.toThrow("toBeTruthy");
  expect(diagnostic().requests).toEqual(
    Array.from({ length: 8 }, (_, i) => ({
      status: 200,
      mediaType: "application/*+json",
      contentLength: i + 2,
      responseBodySize: i + 2,
    })),
  );
  expect(asset.request().sizes).not.toHaveBeenCalled();
});
