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
const { cleanupUnfinishedCancel } = await import(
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
  mockedAuthority.mockResolvedValueOnce({ order: { status: "cancelled" } });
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
  mockedAuthority.mockResolvedValueOnce({ order: { status: "reserved" } });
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

it("surfaces a non-201 cancel response as a thrown failure instead of a silent pass", async () => {
  mockedAuthority.mockResolvedValueOnce({ order: { status: "reserved" } });
  const post = vi.fn(async () => ({ status: () => 409 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-conflict", info),
  ).rejects.toThrow();
  expect(post).toHaveBeenCalledOnce();
});
