import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  register: vi.fn(),
  boundedStep: vi.fn(
    async (...args: [string, () => Promise<unknown>, { timeout: number }]) =>
      args[1](),
  ),
  linkedOrders: vi.fn(async () => []),
  setup: new Map<string, unknown>(),
  expiryReached: new Error("unit probe stops before the real expiry wait"),
}));

// Run the actual registered journey, with browser/network/setup ports replaced.
// This checks harness sequencing and failure recording, not browser/UI or TTL
// acceptance. No Playwright runner, browser, server or live account is used.
vi.mock("@playwright/test", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@playwright/test")>();
  return {
    test: Object.assign(harness.register, { step: harness.boundedStep }),
    expect: (value: unknown) => {
      if (value && typeof value === "object" && "uiPort" in value) {
        return {
          toBeVisible: async () =>
            actual.expect("visible" in value && value.visible).toBe(true),
          toBeEnabled: async () =>
            actual.expect("enabled" in value && value.enabled).toBe(true),
        };
      }
      return actual.expect(value);
    },
  };
});
vi.mock("../../e2e/pax-review-shared-order/additional-journey", () => ({
  sharedDev: true,
  PAX: "https://passenger.invalid",
  OPS: "https://ops.invalid",
  camel: (value: unknown) => value,
  bind: vi.fn(),
  authority: vi.fn(),
  opsRead: vi.fn(),
}));
vi.mock("../../e2e/pax-review-shared-order/rehearsal-passenger", () => ({
  signInOnReviewPage: vi.fn(),
}));
vi.mock("../../e2e/pax-review-shared-order/evidence", () => ({
  recordOrderEvidence: vi.fn(),
}));
vi.mock("../../e2e/pax-real-quote-linked-orders", () => ({
  createPlaywrightRideListFetcher: vi.fn(() => vi.fn()),
  readAuthoritativeLinkedOrders: harness.linkedOrders,
}));
vi.mock(
  "../../e2e/pax-review-shared-order/progress",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../e2e/pax-review-shared-order/progress")
      >();
    return {
      createJourneyProgress(file: string) {
        const progress = actual.createJourneyProgress(file);
        return {
          ...progress,
          step: (name: string, operation: () => Promise<unknown>) =>
            progress.step(name, async () => {
              if (harness.setup.has(name)) return harness.setup.get(name);
              if (name.startsWith("Real clocks reach expiry"))
                throw harness.expiryReached;
              return operation();
            }),
        };
      },
    };
  },
);

// The mocked registration captures the production test callback unchanged.
const { cleanupUnfinishedCancel, cancelRecoveredOrder } = await import(
  "../../e2e/pax-real-quote-expiry.spec"
);
const mockedAuthority = vi.mocked(
  (await import("../../e2e/pax-review-shared-order/additional-journey"))
    .authority,
);
const journey = harness.register.mock.calls[0]![1];
const original = "Original confirmation is prepared but never submitted";
const quoted = "Original quote has the unchanged real fifteen-minute expiry";
const bound = "Bind simulated external PSP through the original payment UI";
let directory: string;

beforeEach(() => {
  mkdirSync(".local/pax-shared-quote-expiry-confirmation-20261204", {
    recursive: true,
  });
  directory = mkdtempSync(
    ".local/pax-shared-quote-expiry-confirmation-20261204/unit-",
  );
  vi.stubEnv("PAX_REVIEW_PASSENGER_ID_TOKEN", "unit-credential-sentinel");
  vi.stubEnv("PAX_REVIEW_OPS_ID_TOKEN", "unit-credential-sentinel");
  vi.stubEnv("PAX_REVIEW_PUBLIC_PASSENGER", "false");
  harness.boundedStep.mockClear();
  harness.linkedOrders.mockReset().mockResolvedValue([]);
  mockedAuthority.mockReset();
  harness.setup.clear();
  harness.setup.set(
    "Prepare existing synthetic external supply through the original Ops page",
    undefined,
  );
  harness.setup.set(
    "Expiry Passenger logs in through actual OTP endpoints",
    undefined,
  );
  harness.setup.set(bound, "unit-owned-payment-sentinel");
  harness.setup.set(
    "Original form selects two points and a time beyond the real expiry",
    "2026-12-04T16:00",
  );
  harness.setup.set(quoted, { snapshotId: "unit-snapshot-sentinel" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function journal() {
  return JSON.parse(
    readFileSync(join(directory, "safe-confirmation-progress.json"), "utf8"),
  );
}

function fixture(options: { visible?: boolean; closeFailure?: boolean } = {}) {
  const choice = {
    uiPort: true,
    visible: true,
    enabled: true,
    isVisible: vi.fn(async () => options.visible ?? false),
    check: vi.fn(async () => {}),
  };
  const picker = { click: vi.fn(async () => {}) };
  const fees = { check: vi.fn(async () => {}) };
  const booking = { uiPort: true, enabled: true };
  const screenshot = vi.fn(async () => Buffer.from("unit screenshot"));
  const beforeCleanup: unknown[] = [];
  const contexts = Array.from({ length: 2 }, () => {
    const context = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      close: vi.fn(async () => {
        beforeCleanup.push(
          existsSync(join(directory, "safe-confirmation-progress.json"))
            ? journal()
            : undefined,
        );
        if (options.closeFailure) throw new Error("unit context close failure");
      }),
      newPage: vi.fn(),
    };
    context.newPage.mockResolvedValue({
      on: vi.fn(),
      context: () => context,
      locator: vi.fn(() => choice),
      getByRole: (_role: string, selector: { name: string | RegExp }) =>
        selector.name === "確認叫車" ? booking : picker,
      getByLabel: () => fees,
      screenshot,
      request: {},
    });
    return context;
  });
  const browser = {
    newContext: vi
      .fn()
      .mockResolvedValueOnce(contexts[0])
      .mockResolvedValueOnce(contexts[1]),
  };
  const info = {
    outputPath: (name: string) => join(directory, name),
    attach: vi.fn(async () => {}),
  };
  return {
    choice,
    picker,
    fees,
    booking,
    screenshot,
    contexts,
    beforeCleanup,
    info,
    run: () => journey({ browser }, info),
  };
}

it("preserves the timed-out payment action when both context closes fail, and records it before cleanup", async () => {
  const f = fixture({ closeFailure: true });
  const failure = new Error(
    "raw locator, unit-owned-payment-sentinel, unit-credential-sentinel",
  );
  failure.name = "TimeoutError";
  f.choice.check.mockRejectedValueOnce(failure);

  await expect(f.run()).rejects.toBe(failure);

  expect(f.beforeCleanup).toHaveLength(2);
  for (const saved of f.beforeCleanup) {
    expect(saved).toMatchObject({
      failure: {
        phase: "original",
        action: "select-owned-payment",
        cause: "timeout",
      },
    });
  }
  expect(journal().cleanup).toEqual(["close-failed", "close-failed"]);
  expect(f.fees.check).not.toHaveBeenCalled();
  expect(harness.linkedOrders).not.toHaveBeenCalled();
  const safe = JSON.stringify(journal());
  for (const secret of [
    "raw locator",
    "unit-owned-payment-sentinel",
    "unit-credential-sentinel",
  ])
    expect(safe).not.toContain(secret);
  for (const context of f.contexts) {
    expect(context.setDefaultTimeout).toHaveBeenCalledWith(15_000);
    expect(context.setDefaultNavigationTimeout).toHaveBeenCalledWith(30_000);
    expect(context.close).toHaveBeenCalledOnce();
  }
  expect(harness.boundedStep).toHaveBeenCalledWith(
    "Original confirmation preparation budget",
    expect.any(Function),
    { timeout: 120_000 },
  );
  expect(harness.boundedStep).toHaveBeenCalledWith(
    "select-owned-payment",
    expect.any(Function),
    { timeout: 30_000 },
  );
});

it("identifies a missing picker separately and does not try to select a card or confirm fees", async () => {
  const f = fixture();
  const failure = new Error("unit missing picker");
  failure.name = "TimeoutError";
  f.picker.click.mockRejectedValueOnce(failure);
  await expect(f.run()).rejects.toBe(failure);
  expect(journal().failure).toEqual({
    phase: "original",
    action: "open-payment-picker",
    cause: "timeout",
  });
  expect(f.choice.check).not.toHaveBeenCalled();
  expect(f.fees.check).not.toHaveBeenCalled();
});

it("reports a disabled owned payment choice as an assertion without replacing it or submitting", async () => {
  const f = fixture();
  f.choice.enabled = false;
  await expect(f.run()).rejects.toThrow();
  expect(journal().failure).toEqual({
    phase: "original",
    action: "payment-choice-enabled",
    cause: "assertion-failed",
  });
  expect(f.choice.check).not.toHaveBeenCalled();
  expect(f.fees.check).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps the existing confirmation sequence and zero-order checks before entering real expiry (picker visible=%s)",
  async (visible) => {
    const f = fixture({ visible });
    await expect(f.run()).rejects.toBe(harness.expiryReached);
    expect(f.picker.click).toHaveBeenCalledTimes(visible ? 0 : 1);
    expect(f.choice.check).toHaveBeenCalledOnce();
    expect(f.fees.check).toHaveBeenCalledOnce();
    expect(harness.linkedOrders).toHaveBeenCalledWith(
      expect.anything(),
      "unit-snapshot-sentinel",
    );
    expect(f.info.attach).toHaveBeenCalledWith(
      "quote-expiry-original-confirmation-pax",
      expect.anything(),
    );
    expect(journal().stages).toEqual(
      [
        "inspect-payment-choice",
        ...(visible ? [] : ["open-payment-picker"]),
        "payment-choice-visible",
        "payment-choice-enabled",
        "select-owned-payment",
        "confirm-fees",
        "booking-enabled",
        "zero-browser-posts",
        "zero-linked-orders",
        "confirmation-screenshot",
      ].map((action) => ({ phase: "original", action, state: "passed" })),
    );
    expect(journal().failure).toBeUndefined();
    const stages = JSON.parse(
      readFileSync(join(directory, "safe-progress.json"), "utf8"),
    ).stages;
    expect(stages).toContainEqual({ name: original, state: "passed" });
  },
);

it.each(["linked-orders", "screenshot"])(
  "records %s failures separately from UI selection",
  async (operation) => {
    const f = fixture();
    const failure = new Error("unit external port failure");
    if (operation === "linked-orders")
      harness.linkedOrders.mockRejectedValueOnce(failure);
    else f.screenshot.mockRejectedValueOnce(failure);
    await expect(f.run()).rejects.toBe(failure);
    expect(journal().failure).toEqual({
      phase: "original",
      action:
        operation === "linked-orders"
          ? "zero-linked-orders"
          : "confirmation-screenshot",
      cause: "operation-failed",
    });
  },
);

function fakeCleanupInfo() {
  return { attach: vi.fn(async () => {}) };
}

it("skips re-posting a cancel for an order the authoritative status already shows cancelled", async () => {
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "order-already-cancelled", status: "cancelled" },
  });
  const post = vi.fn();
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-already-cancelled", info),
  ).resolves.toBe("already-cancelled");

  expect(mockedAuthority).toHaveBeenCalledWith(pax, "order-already-cancelled");
  expect(post).not.toHaveBeenCalled();
  expect(info.attach).not.toHaveBeenCalled();
});

it("still submits a real cancel for a different, not-yet-cancelled order", async () => {
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "order-still-pending", status: "reserved" },
  });
  const post = vi.fn(async () => ({ status: () => 201 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-still-pending", info),
  ).resolves.toBe("cancel-passed");

  expect(mockedAuthority).toHaveBeenCalledWith(pax, "order-still-pending");
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("order-still-pending"),
    expect.objectContaining({
      data: { reason: "quote_expiry_acceptance_own_order_cleanup" },
    }),
  );
  expect(info.attach).toHaveBeenCalledWith(
    "quote-expiry-own-created-order-cleanup",
    expect.anything(),
  );
});

it("does not read a different order's cancelled status as a reason to skip this order's cleanup", async () => {
  // A misattributed or stale authority readback for target order A must never
  // be trusted as "A is cancelled" just because *some* order looks cancelled,
  // and it must never cause a cancel to be sent for the order it names (B)
  // instead of the one actually owed a cleanup (A).
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "order-b", status: "cancelled" },
  });
  const post = vi.fn(async () => ({ status: () => 201 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-a", info),
  ).resolves.toBe("cancel-passed");

  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("order-a"),
    expect.anything(),
  );
});

it("treats a cancel conflict as success once a same-order confirmed-cancelled readback explains it", async () => {
  // The browser's own cancel can land between this helper's authority read
  // and its re-post, so the backend's 409 here reflects a real, same-order
  // cancellation that already happened, not a cleanup failure.
  mockedAuthority
    .mockResolvedValueOnce({ order: { orderId: "order-race", status: "reserved" } })
    .mockResolvedValueOnce({ order: { orderId: "order-race", status: "cancelled" } });
  const post = vi.fn(async () => ({ status: () => 409 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-race", info),
  ).resolves.toBe("already-cancelled");

  expect(post).toHaveBeenCalledOnce();
  expect(mockedAuthority).toHaveBeenCalledTimes(2);
});

it("surfaces a non-201 cancel response as a thrown failure instead of a silent pass", async () => {
  mockedAuthority
    .mockResolvedValueOnce({ order: { orderId: "order-conflict", status: "reserved" } })
    .mockResolvedValueOnce({ order: { orderId: "order-conflict", status: "reserved" } });
  const post = vi.fn(async () => ({ status: () => 409 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-conflict", info),
  ).rejects.toThrow();
  expect(post).toHaveBeenCalledOnce();
  expect(mockedAuthority).toHaveBeenCalledTimes(2);
});

type FakeCancelPaxOptions = {
  buttonCount?: number;
  requestReachesBackend?: boolean;
  response?: { status: number } | { timeout: true };
};

// Models exactly the Page surface cancelRecoveredOrder uses: a single
// locator for the one 取消行程 control, request/response event registration,
// and the dialog/response waits. The click only fires the registered
// "request" listeners when `requestReachesBackend` is true, so tests can
// distinguish "the backend never saw this order's cancel POST" from "it saw
// it but answered after the attempt's own wait budget".
function fakeCancelPax(options: FakeCancelPaxOptions = {}) {
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  const locator = {
    count: vi.fn(async () => options.buttonCount ?? 1),
    first: () => ({
      click: vi.fn(async () => {
        if (options.requestReachesBackend ?? true)
          for (const listener of listeners.request ?? [])
            listener({
              url: () =>
                "https://passenger.invalid/api/passenger-app/rides/target-order/cancel",
              method: () => "POST",
            });
      }),
    }),
  };
  const dialogValue = {
    type: () => "confirm",
    message: () => "確定要取消這趟行程嗎？",
    accept: vi.fn(async () => {}),
  };
  const on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    (listeners[event] ??= []).push(listener);
  });
  const off = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
  });
  const waitForEvent = vi.fn(async (event: string) => {
    if (event !== "dialog") throw new Error(`unit fake: unexpected event ${event}`);
    return dialogValue;
  });
  const waitForResponse = vi.fn(async () => {
    const response = options.response ?? { status: 201 };
    if ("timeout" in response) {
      const error = new Error(
        'page.waitForResponse: Timeout 15000ms exceeded while waiting for event "response"',
      );
      error.name = "TimeoutError";
      throw error;
    }
    return { status: () => response.status };
  });
  const raw = {
    getByRole: vi.fn(() => locator),
    on,
    off,
    waitForEvent,
    waitForResponse,
  };
  return { raw, locator, pax: raw as unknown as Parameters<typeof cancelRecoveredOrder>[0] };
}

function diagnosticFrom(info: { attach: ReturnType<typeof vi.fn> }) {
  const call = info.attach.mock.calls.find(
    ([name]) => name === "quote-expiry-recovered-cancel-attempt-diagnostic",
  );
  expect(call).toBeDefined();
  return JSON.parse(call![1].body);
}

it("captures dialog, same-order request and response timing on a normal cancel", async () => {
  const { raw, pax } = fakeCancelPax({ buttonCount: 1, response: { status: 201 } });
  const info = fakeCleanupInfo();

  const response = await cancelRecoveredOrder(pax, "target-order", info);

  expect(response.status()).toBe(201);
  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetButtonCount).toBe(1);
  expect(diagnostic.dialogSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseStatus).toBe(201);
  expect(raw.off).toHaveBeenCalledWith("request", expect.any(Function));
});

it("flags more than one matching cancel button instead of silently trusting .first()", async () => {
  const { pax } = fakeCancelPax({ buttonCount: 2, response: { status: 201 } });
  const info = fakeCleanupInfo();

  await cancelRecoveredOrder(pax, "target-order", info);

  expect(diagnosticFrom(info).targetButtonCount).toBe(2);
});

it("distinguishes a same-order request that reached the backend before a timeout from one that never did", async () => {
  const reached = fakeCancelPax({ requestReachesBackend: true, response: { timeout: true } });
  const reachedInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(reached.pax, "target-order", reachedInfo),
  ).rejects.toThrow(/Timeout/);
  const reachedDiagnostic = diagnosticFrom(reachedInfo);
  expect(reachedDiagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(reachedDiagnostic.sameOrderResponseSeenAtMs).toBeNull();

  const missed = fakeCancelPax({ requestReachesBackend: false, response: { timeout: true } });
  const missedInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(missed.pax, "target-order", missedInfo),
  ).rejects.toThrow(/Timeout/);
  const missedDiagnostic = diagnosticFrom(missedInfo);
  expect(missedDiagnostic.sameOrderRequestSeenAtMs).toBeNull();
  expect(missedDiagnostic.sameOrderResponseSeenAtMs).toBeNull();
});
