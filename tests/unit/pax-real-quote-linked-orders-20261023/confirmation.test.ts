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
const {
  cleanupUnfinishedCancel,
  cancelRecoveredOrder,
  confirmSameOrderCancelled,
  traceSameOrderCancelTraffic,
} = await import("../../e2e/pax-real-quote-expiry.spec");
// Mirrors ACTION_TIMEOUT_MS in tests/e2e/pax-real-quote-expiry.spec.ts (not
// exported from there — see the existing literal 15000ms in the
// waitForResponse TimeoutError message faked below for the same reason).
const ACTION_TIMEOUT_MS = 15_000;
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

  await expect(cleanupUnfinishedCancel(pax, "order-a", info)).resolves.toBe(
    "cancel-passed",
  );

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
    .mockResolvedValueOnce({
      order: { orderId: "order-race", status: "reserved" },
    })
    .mockResolvedValueOnce({
      order: { orderId: "order-race", status: "cancelled" },
    });
  const post = vi.fn(async () => ({ status: () => 409 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(cleanupUnfinishedCancel(pax, "order-race", info)).resolves.toBe(
    "already-cancelled",
  );

  expect(post).toHaveBeenCalledOnce();
  expect(mockedAuthority).toHaveBeenCalledTimes(2);
});

it("surfaces a non-201 cancel response as a thrown failure instead of a silent pass", async () => {
  mockedAuthority
    .mockResolvedValueOnce({
      order: { orderId: "order-conflict", status: "reserved" },
    })
    .mockResolvedValueOnce({
      order: { orderId: "order-conflict", status: "reserved" },
    });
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

it("still attempts the real cancel once when the first authority readback itself fails", async () => {
  // A non-200 GET or an unparseable body throws out of authority(); that
  // failure must never be read as "already cancelled" and skip the POST.
  mockedAuthority.mockRejectedValueOnce(new Error("unit GET 503"));
  const post = vi.fn(async () => ({ status: () => 201 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-unreadable", info),
  ).resolves.toBe("cancel-passed");

  expect(mockedAuthority).toHaveBeenCalledWith(pax, "order-unreadable");
  expect(post).toHaveBeenCalledOnce();
  expect(info.attach).toHaveBeenCalledWith(
    "quote-expiry-own-created-order-cleanup",
    expect.anything(),
  );
});

it("still fails when a non-201 cancel's recheck readback cannot confirm this order is cancelled", async () => {
  // First read fails (so the real cancel is attempted); the post-cancel
  // recheck also fails to confirm this orderId cancelled. Neither failure
  // may be swallowed as a pass — this must surface as a genuine failure.
  mockedAuthority
    .mockRejectedValueOnce(new Error("unit GET 503"))
    .mockRejectedValueOnce(new Error("unit recheck GET 503"));
  const post = vi.fn(async () => ({ status: () => 500 }));
  const pax = { request: { post } } as unknown as Parameters<
    typeof cleanupUnfinishedCancel
  >[0];
  const info = fakeCleanupInfo();

  await expect(
    cleanupUnfinishedCancel(pax, "order-unreadable-twice", info),
  ).rejects.toThrow();
  expect(post).toHaveBeenCalledOnce();
  expect(mockedAuthority).toHaveBeenCalledTimes(2);
});

it("rejects an authority readback naming a different order as proof this order is cancelled", async () => {
  // A DB/proxy bug could return order B's already-cancelled row while this
  // journey asked about order A; that must fail, not pass as "A cancelled".
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "order-b", status: "cancelled" },
  });
  const pax = {} as unknown as Parameters<typeof confirmSameOrderCancelled>[0];

  await expect(confirmSameOrderCancelled(pax, "order-a")).rejects.toThrow();
  expect(mockedAuthority).toHaveBeenCalledWith(pax, "order-a");
});

it("accepts an authority readback that confirms this same order is cancelled", async () => {
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "order-a", status: "cancelled" },
  });
  const pax = {} as unknown as Parameters<typeof confirmSameOrderCancelled>[0];

  await expect(
    confirmSameOrderCancelled(pax, "order-a"),
  ).resolves.toBeUndefined();
});

type FakeClickEvent =
  | { channel: "request"; url: string }
  | { channel: "requestfailed"; url: string }
  | { channel: "response"; url: string; status: number };

type FakeCancelPaxOptions = {
  buttonCount?: number;
  // Models the button's count() across successive polls instead of a fixed
  // value, e.g. [0, 0, 1] for "still loading, then rendered". The last entry
  // sticks once exhausted. Takes precedence over `buttonCount` when set.
  buttonCountSequence?: number[];
  // Models the button mounting only once this many simulated milliseconds
  // have elapsed since this fake was constructed, instead of after a fixed
  // number of polls. Requires the caller to have already called
  // `vi.useFakeTimers({ toFake: ["Date"] })`: this option makes the fake's
  // `waitForTimeout` actually advance the faked `Date.now()` by the real ms
  // argument cancelRecoveredOrder/confirmCancelTarget pass it (instead of
  // resolving instantly), so the shared ACTION_TIMEOUT_MS deadline those
  // functions compute from `Date.now()` advances exactly as it would against
  // a real clock — without the test ever waiting in real wall-clock time.
  // Takes precedence over `buttonCountSequence`/`buttonCount` when set.
  buttonMountsAfterMs?: number;
  requestReachesBackend?: boolean;
  response?: { status: number } | { timeout: true };
  events?: FakeClickEvent[];
  // Models what the real /rides/[id] page exposes: its own URL and the
  // review-order-id testid rendered from that same route param. Both default
  // to this order's own page so existing cases need not set them.
  pageUrl?: string;
  shownOrderId?: string | null;
};

const TARGET_CANCEL_URL =
  "https://passenger.invalid/api/passenger-app/rides/target-order/cancel";
const TARGET_PAGE_URL = "https://passenger.invalid/rides/target-order";

function defaultClickEvents(options: FakeCancelPaxOptions): FakeClickEvent[] {
  const events: FakeClickEvent[] = [];
  if (options.requestReachesBackend ?? true)
    events.push({ channel: "request", url: TARGET_CANCEL_URL });
  const response = options.response ?? { status: 201 };
  if (!("timeout" in response))
    events.push({
      channel: "response",
      url: TARGET_CANCEL_URL,
      status: response.status,
    });
  return events;
}

type FakeRequest = { url: () => string; method: () => string };
type FakeResponse = {
  url: () => string;
  status: () => number;
  request: () => { method: () => string };
};

// Models exactly the Page surface cancelRecoveredOrder,
// confirmCancelTarget, and traceSameOrderCancelTraffic use: `url()` and
// `getByTestId("review-order-id")` for the target-page check, a single
// locator for the one 取消行程 control, generic request/requestfailed/response
// event registration (what the trace listens on), and the dialog/response
// waits. `pageUrl`/`shownOrderId` default to this same order's own page, so
// existing cases that never set them still model a correctly-matched page.
// `waitForResponse` runs the real predicate it is given against each emitted
// "response" event instead of returning a canned value regardless of which
// order it names, so a concurrent different order's response can never be
// mistaken for this order's own. Any unmatched waiter left pending once a
// click's events are exhausted times out, modelling "this order's own
// response never arrives" deterministically. `emitLate` fires a channel
// event outside of any click, modelling traffic the real backend sends
// after this attempt's own wait budget already gave up — exactly what a
// trace kept alive past that point is meant to still observe.
function fakeCancelPax(options: FakeCancelPaxOptions = {}) {
  const listeners: Record<string, ((payload: unknown) => void)[]> = {};
  const responseWaiters: {
    predicate: (response: FakeResponse) => boolean;
    resolve: (response: FakeResponse) => void;
    reject: (error: Error) => void;
  }[] = [];
  const emit = (channel: string, payload: unknown) => {
    for (const listener of [...(listeners[channel] ?? [])]) listener(payload);
  };
  const makeRequest = (url: string): FakeRequest => ({
    url: () => url,
    method: () => "POST",
  });
  const makeResponse = (url: string, status: number): FakeResponse => ({
    url: () => url,
    status: () => status,
    request: () => ({ method: () => "POST" }),
  });
  const applyEvent = (event: FakeClickEvent) => {
    if (event.channel === "request") {
      emit("request", makeRequest(event.url));
    } else if (event.channel === "requestfailed") {
      emit("requestfailed", makeRequest(event.url));
    } else {
      const response = makeResponse(event.url, event.status);
      emit("response", response);
      for (const waiter of [...responseWaiters]) {
        if (waiter.predicate(response)) {
          responseWaiters.splice(responseWaiters.indexOf(waiter), 1);
          waiter.resolve(response);
        }
      }
    }
  };
  // Stable across the whole fake so a test can assert these specific mocks
  // were never invoked when a target mismatch must fail closed before any
  // click or dialog accept reaches them.
  const firstClick = vi.fn(async (clickOptions?: { timeout?: number }) => {
    void clickOptions;
    for (const event of options.events ?? defaultClickEvents(options))
      applyEvent(event);
    for (const waiter of [...responseWaiters]) {
      responseWaiters.splice(responseWaiters.indexOf(waiter), 1);
      const error = new Error(
        'page.waitForResponse: Timeout 15000ms exceeded while waiting for event "response"',
      );
      error.name = "TimeoutError";
      waiter.reject(error);
    }
  });
  const first = vi.fn(() => ({ click: firstClick }));
  const startedAtMs = Date.now();
  let buttonCountPoll = 0;
  const locator = {
    count: vi.fn(async () => {
      if (options.buttonMountsAfterMs !== undefined)
        return Date.now() - startedAtMs >= options.buttonMountsAfterMs ? 1 : 0;
      if (options.buttonCountSequence) {
        const sequence = options.buttonCountSequence;
        const value = sequence[Math.min(buttonCountPoll, sequence.length - 1)];
        buttonCountPoll++;
        return value;
      }
      return options.buttonCount ?? 1;
    }),
    first,
  };
  const dialogValue = {
    type: () => "confirm",
    message: () => "確定要取消這趟行程嗎？",
    accept: vi.fn(async () => {}),
  };
  const on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    (listeners[event] ??= []).push(listener as (payload: unknown) => void);
  });
  const off = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    listeners[event] = (listeners[event] ?? []).filter(
      (l) => l !== (listener as (payload: unknown) => void),
    );
  });
  const waitForEvent = vi.fn(
    async (event: string, eventOptions?: { timeout?: number }) => {
      void eventOptions;
      if (event !== "dialog")
        throw new Error(`unit fake: unexpected event ${event}`);
      return dialogValue;
    },
  );
  const waitForResponse = vi.fn(
    (
      predicate: (response: FakeResponse) => boolean,
      responseOptions?: { timeout?: number },
    ) => {
      void responseOptions;
      return new Promise<FakeResponse>((resolve, reject) => {
        responseWaiters.push({ predicate, resolve, reject });
      });
    },
  );
  const shownOrderId =
    "shownOrderId" in options ? options.shownOrderId : "target-order";
  // Resolves immediately in real wall-clock time either way — the test never
  // actually sleeps. When `buttonMountsAfterMs` is set (fake Date already
  // active), it also advances the faked `Date.now()` by the exact ms
  // confirmCancelTarget asked to wait, so the shared deadline it computes
  // from `Date.now()` moves exactly as it would in production. Otherwise it
  // stays a no-op: the fake never needs to simulate elapsed time, only the
  // number of times confirmCancelTarget re-polls count().
  const waitForTimeout = vi.fn(async (ms: number) => {
    if (options.buttonMountsAfterMs !== undefined)
      vi.setSystemTime(Date.now() + ms);
  });
  const raw = {
    url: () => options.pageUrl ?? TARGET_PAGE_URL,
    getByRole: vi.fn(() => locator),
    getByTestId: vi.fn(() => ({
      textContent: async () => shownOrderId,
    })),
    on,
    off,
    waitForEvent,
    waitForResponse,
    waitForTimeout,
  };
  return {
    raw,
    locator,
    firstClick,
    dialogValue,
    pax: raw as unknown as Parameters<typeof cancelRecoveredOrder>[0],
    emitLate: (event: FakeClickEvent) => applyEvent(event),
  };
}

function diagnosticFrom(info: { attach: ReturnType<typeof vi.fn> }) {
  const call = info.attach.mock.calls.find(
    ([name]) => name === "quote-expiry-recovered-cancel-attempt-diagnostic",
  );
  expect(call).toBeDefined();
  return JSON.parse(call![1].body);
}

function lateObservationDiagnosticFrom(info: {
  attach: ReturnType<typeof vi.fn>;
}) {
  const call = info.attach.mock.calls.find(
    ([name]) =>
      name === "quote-expiry-recovered-cancel-late-observation-diagnostic",
  );
  expect(call).toBeDefined();
  return JSON.parse(call![1].body);
}

it("captures dialog, same-order request and response timing on a normal cancel", async () => {
  const { raw, pax } = fakeCancelPax({
    buttonCount: 1,
    response: { status: 201 },
  });
  const info = fakeCleanupInfo();

  const response = await cancelRecoveredOrder(pax, "target-order", info);

  expect(response.status()).toBe(201);
  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetButtonCount).toBe(1);
  expect(diagnostic.targetMatch).toBe("matched");
  expect(diagnostic.dialogSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseStatus).toBe(201);
  expect(raw.off).toHaveBeenCalledWith("request", expect.any(Function));
});

it("refuses to click or confirm when more than one matching cancel button is present, instead of silently trusting .first()", async () => {
  const { pax, firstClick, dialogValue } = fakeCancelPax({
    buttonCount: 2,
    response: { status: 201 },
  });
  const info = fakeCleanupInfo();

  await expect(cancelRecoveredOrder(pax, "target-order", info)).rejects.toThrow(
    /ambiguous-buttons/,
  );

  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetButtonCount).toBe(2);
  expect(diagnostic.targetMatch).toBe("ambiguous-buttons");
  expect(diagnostic.dialogSeenAtMs).toBeNull();
  expect(firstClick).not.toHaveBeenCalled();
  expect(dialogValue.accept).not.toHaveBeenCalled();
});

it("refuses to click or confirm when the page is actually showing a different, already-existing order", async () => {
  // Reproduces the reopened finding: target is a newly-created order A, but
  // the browser is actually still on an existing order B's /rides/B page
  // (both its URL and its own review-order-id say B). Clicking the lone
  // 取消行程 button there would cancel B, not A; this must fail closed before
  // touching the button or the dialog, and must leave no same-order traffic
  // for A either.
  const { pax, firstClick, dialogValue } = fakeCancelPax({
    pageUrl: "https://passenger.invalid/rides/order-b",
    shownOrderId: "order-b",
  });
  const info = fakeCleanupInfo();

  await expect(cancelRecoveredOrder(pax, "target-order", info)).rejects.toThrow(
    /page-mismatch/,
  );

  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetMatch).toBe("page-mismatch");
  expect(diagnostic.dialogSeenAtMs).toBeNull();
  expect(diagnostic.sameOrderRequestSeenAtMs).toBeNull();
  expect(diagnostic.sameOrderResponseSeenAtMs).toBeNull();
  expect(firstClick).not.toHaveBeenCalled();
  expect(dialogValue.accept).not.toHaveBeenCalled();
});

it("refuses to click or confirm when the page URL matches but its own review-order-id does not", async () => {
  // A stale or partially-updated SPA view could show this order's URL while
  // still rendering a different order's testid value (or none at all); the
  // URL alone must never be trusted without the testid agreeing.
  for (const shownOrderId of ["order-b", null]) {
    const { pax, firstClick, dialogValue } = fakeCancelPax({
      shownOrderId,
    });
    const info = fakeCleanupInfo();

    await expect(
      cancelRecoveredOrder(pax, "target-order", info),
    ).rejects.toThrow(/page-mismatch/);

    expect(diagnosticFrom(info).targetMatch).toBe("page-mismatch");
    expect(firstClick).not.toHaveBeenCalled();
    expect(dialogValue.accept).not.toHaveBeenCalled();
  }
});

it("waits for the cancel button to render instead of refusing on a momentarily-empty count, then clicks and confirms exactly once", async () => {
  // Reproduces the reopened finding: right after booking, PassengerRidePage
  // can still be rendering its loading state while review-order-id (a
  // separate component) already shows the correct order. A single early
  // count() of 0 must not be read as ambiguous-buttons; it must keep
  // re-checking, within the same budget click() itself would otherwise
  // spend, until the button mounts.
  const { pax, firstClick, dialogValue, raw } = fakeCancelPax({
    buttonCountSequence: [0, 0, 1],
    response: { status: 201 },
  });
  const info = fakeCleanupInfo();

  const response = await cancelRecoveredOrder(pax, "target-order", info);

  expect(response.status()).toBe(201);
  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetMatch).toBe("matched");
  expect(diagnostic.targetButtonCount).toBe(1);
  expect(raw.waitForTimeout).toHaveBeenCalledTimes(2);
  expect(firstClick).toHaveBeenCalledOnce();
  expect(dialogValue.accept).toHaveBeenCalledOnce();
});

it("refuses to click or confirm when the cancel button never renders within the shared wait budget", async () => {
  // The button is modelled as never mounting at all within ACTION_TIMEOUT_MS
  // (fake Date so this never actually sleeps in real wall-clock time). This
  // must be told apart from "ambiguous-buttons" (a stable, non-1 render) —
  // it is the budget itself running out, not a UI-state mismatch.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { pax, firstClick, dialogValue } = fakeCancelPax({
      buttonMountsAfterMs: ACTION_TIMEOUT_MS + 1,
    });
    const info = fakeCleanupInfo();

    await expect(
      cancelRecoveredOrder(pax, "target-order", info),
    ).rejects.toThrow(/budget-expired/);

    const diagnostic = diagnosticFrom(info);
    expect(diagnostic.targetMatch).toBe("budget-expired");
    expect(diagnostic.targetButtonCount).toBe(0);
    expect(firstClick).not.toHaveBeenCalled();
    expect(dialogValue.accept).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("still refuses to click or confirm when the button renders exactly as the shared wait budget runs out", async () => {
  // The button mounts at precisely ACTION_TIMEOUT_MS elapsed: a fresh
  // ACTION_TIMEOUT_MS budget for the click/dialog/response wait would have
  // been plenty, but this attempt's own shared budget is already spent by
  // the time the poll loop observes it. Must fail closed, not click.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { pax, firstClick, dialogValue } = fakeCancelPax({
      buttonMountsAfterMs: ACTION_TIMEOUT_MS,
      response: { status: 201 },
    });
    const info = fakeCleanupInfo();

    await expect(
      cancelRecoveredOrder(pax, "target-order", info),
    ).rejects.toThrow(/budget-expired/);

    const diagnostic = diagnosticFrom(info);
    expect(diagnostic.targetMatch).toBe("budget-expired");
    expect(diagnostic.targetButtonCount).toBe(1);
    expect(firstClick).not.toHaveBeenCalled();
    expect(dialogValue.accept).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("charges the click/dialog/response wait against whatever the button-render poll already spent, instead of a fresh ACTION_TIMEOUT_MS", async () => {
  // Reproduces the reopened P2: the button mounts with only a sliver of the
  // shared budget left. The click/dialog/response wait below must be capped
  // at that same sliver (an explicit Playwright `timeout` well under
  // ACTION_TIMEOUT_MS) — never left to fall back to the page's own default
  // timeout, which would silently grant a second full ACTION_TIMEOUT_MS on
  // top of what the poll already spent and let a cancel succeed long after
  // the attempt's real 15s budget should have run out.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const remainingBudgetMs = 1_000;
    const mountsAfterMs = ACTION_TIMEOUT_MS - remainingBudgetMs;
    const { pax, raw, firstClick, dialogValue } = fakeCancelPax({
      buttonMountsAfterMs: mountsAfterMs,
      response: { status: 201 },
    });
    const info = fakeCleanupInfo();

    const response = await cancelRecoveredOrder(pax, "target-order", info);

    expect(response.status()).toBe(201);
    const diagnostic = diagnosticFrom(info);
    expect(diagnostic.targetMatch).toBe("matched");
    expect(firstClick).toHaveBeenCalledOnce();
    expect(dialogValue.accept).toHaveBeenCalledOnce();
    for (const mock of [raw.waitForEvent, raw.waitForResponse]) {
      const [, calledOptions] = mock.mock.calls[0]!;
      expect((calledOptions as { timeout: number }).timeout).toBeGreaterThan(0);
      expect(
        (calledOptions as { timeout: number }).timeout,
      ).toBeLessThanOrEqual(remainingBudgetMs);
    }
    const [calledOptions] = firstClick.mock.calls[0] as [{ timeout: number }];
    expect(calledOptions.timeout).toBeGreaterThan(0);
    expect(calledOptions.timeout).toBeLessThanOrEqual(remainingBudgetMs);
  } finally {
    vi.useRealTimers();
  }
});

it("refuses to click or confirm when the button that eventually renders turns out to belong to a different order's page", async () => {
  const { pax, firstClick, dialogValue } = fakeCancelPax({
    buttonCountSequence: [0, 1],
    pageUrl: "https://passenger.invalid/rides/order-b",
    shownOrderId: "order-b",
  });
  const info = fakeCleanupInfo();

  await expect(cancelRecoveredOrder(pax, "target-order", info)).rejects.toThrow(
    /page-mismatch/,
  );

  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetMatch).toBe("page-mismatch");
  expect(firstClick).not.toHaveBeenCalled();
  expect(dialogValue.accept).not.toHaveBeenCalled();
});

it("refuses to click or confirm when more than one matching button appears after the initial empty count", async () => {
  const { pax, firstClick, dialogValue } = fakeCancelPax({
    buttonCountSequence: [0, 2],
  });
  const info = fakeCleanupInfo();

  await expect(cancelRecoveredOrder(pax, "target-order", info)).rejects.toThrow(
    /ambiguous-buttons/,
  );

  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.targetMatch).toBe("ambiguous-buttons");
  expect(diagnostic.targetButtonCount).toBe(2);
  expect(firstClick).not.toHaveBeenCalled();
  expect(dialogValue.accept).not.toHaveBeenCalled();
});

it("distinguishes a same-order request the browser observed dispatching before a timeout from one it never observed at all", async () => {
  const reached = fakeCancelPax({
    requestReachesBackend: true,
    response: { timeout: true },
  });
  const reachedInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(reached.pax, "target-order", reachedInfo),
  ).rejects.toThrow(/Timeout/);
  const reachedDiagnostic = diagnosticFrom(reachedInfo);
  expect(reachedDiagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(reachedDiagnostic.sameOrderResponseSeenAtMs).toBeNull();

  const missed = fakeCancelPax({
    requestReachesBackend: false,
    response: { timeout: true },
  });
  const missedInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(missed.pax, "target-order", missedInfo),
  ).rejects.toThrow(/Timeout/);
  const missedDiagnostic = diagnosticFrom(missedInfo);
  expect(missedDiagnostic.sameOrderRequestSeenAtMs).toBeNull();
  expect(missedDiagnostic.sameOrderResponseSeenAtMs).toBeNull();
});

const OTHER_ORDER_CANCEL_URL =
  "https://passenger.invalid/api/passenger-app/rides/order-b/cancel";

it("resolves with this order's own response even while a concurrent different order's cancel also completes", async () => {
  // An already-created order B's cancel can complete around the same time as
  // this journey's own order A cancel. waitForResponse's predicate must keep
  // matching only A's own cancelPath; B's 201 must never be read as A's.
  const { pax } = fakeCancelPax({
    buttonCount: 1,
    events: [
      { channel: "request", url: OTHER_ORDER_CANCEL_URL },
      { channel: "response", url: OTHER_ORDER_CANCEL_URL, status: 201 },
      { channel: "request", url: TARGET_CANCEL_URL },
      { channel: "response", url: TARGET_CANCEL_URL, status: 201 },
    ],
  });
  const info = fakeCleanupInfo();

  const response = await cancelRecoveredOrder(pax, "target-order", info);

  expect(response.status()).toBe(201);
  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseSeenAtMs).not.toBeNull();
  expect(diagnostic.sameOrderResponseStatus).toBe(201);
});

it("never resolves from a concurrent different order's response when this order's own response never arrives", async () => {
  // Before the predicate filtering fix, this fake ignored which order a
  // response named and would have resolved cancelRecoveredOrder with B's
  // 201 while A's own cancel never actually completed.
  const { pax } = fakeCancelPax({
    buttonCount: 1,
    events: [
      { channel: "request", url: OTHER_ORDER_CANCEL_URL },
      { channel: "response", url: OTHER_ORDER_CANCEL_URL, status: 201 },
    ],
  });
  const info = fakeCleanupInfo();

  await expect(cancelRecoveredOrder(pax, "target-order", info)).rejects.toThrow(
    /Timeout/,
  );

  const diagnostic = diagnosticFrom(info);
  expect(diagnostic.sameOrderRequestSeenAtMs).toBeNull();
  expect(diagnostic.sameOrderResponseSeenAtMs).toBeNull();
});

it("distinguishes a same-order request the browser observed failing from one that simply never produced any event", async () => {
  // `requestfailed` only proves the browser itself observed a client-side
  // failure (aborted, network error, etc.) for this exact request — it does
  // not prove the backend explicitly rejected it, nor that the backend never
  // received it. It is still a different, more specific, directly-observed
  // outcome than a hung request with no event at all; folding both into "no
  // response" loses that real diagnostic signal.
  const failed = fakeCancelPax({
    events: [
      { channel: "request", url: TARGET_CANCEL_URL },
      { channel: "requestfailed", url: TARGET_CANCEL_URL },
    ],
  });
  const failedInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(failed.pax, "target-order", failedInfo),
  ).rejects.toThrow(/Timeout/);
  const failedDiagnostic = diagnosticFrom(failedInfo);
  expect(failedDiagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(failedDiagnostic.sameOrderRequestFailedAtMs).not.toBeNull();
  expect(failedDiagnostic.sameOrderResponseSeenAtMs).toBeNull();

  const hung = fakeCancelPax({
    events: [{ channel: "request", url: TARGET_CANCEL_URL }],
  });
  const hungInfo = fakeCleanupInfo();
  await expect(
    cancelRecoveredOrder(hung.pax, "target-order", hungInfo),
  ).rejects.toThrow(/Timeout/);
  const hungDiagnostic = diagnosticFrom(hungInfo);
  expect(hungDiagnostic.sameOrderRequestSeenAtMs).not.toBeNull();
  expect(hungDiagnostic.sameOrderRequestFailedAtMs).toBeNull();
  expect(hungDiagnostic.sameOrderResponseSeenAtMs).toBeNull();
});

it("observes a same-order response that only arrives after cancelRecoveredOrder's own attempt already gave up, during the cleanup call that follows", async () => {
  // Mirrors deploy-dev job 156705684417: safe-progress.json recorded a 201
  // for this same order's cancel while this attempt's own 15s waitForResponse
  // had already thrown a TimeoutError, and report.json's cleanup separately
  // saw a 409 re-POST conflict — evidence the two could not, by themselves,
  // order against each other. A trace created before the attempt and kept
  // alive into the cleanup call that follows is the only way to see that
  // late answer directly; it must never be inferred from the TimeoutError
  // alone, and observing it must never make cleanup re-POST a cancel the
  // backend has already accepted.
  const { raw: attemptRaw, emitLate } = fakeCancelPax({
    events: [{ channel: "request", url: TARGET_CANCEL_URL }],
  });
  const post = vi.fn(async () => {
    throw new Error(
      "must not re-POST once authority confirms this order is already cancelled",
    );
  });
  const pax = { ...attemptRaw, request: { post } } as unknown as Parameters<
    typeof cancelRecoveredOrder
  >[0] &
    Parameters<typeof cleanupUnfinishedCancel>[0];
  const info = fakeCleanupInfo();
  const trace = traceSameOrderCancelTraffic(pax, "target-order");

  await expect(
    cancelRecoveredOrder(pax, "target-order", info, trace),
  ).rejects.toThrow(/Timeout/);
  expect(diagnosticFrom(info).sameOrderResponseSeenAtMs).toBeNull();

  // The real backend answers 201 a moment later, after the attempt already
  // gave up — modelled here as traffic the page still observes outside of
  // any click, exactly as a late server response would arrive independently
  // of this attempt's own wait.
  emitLate({ channel: "response", url: TARGET_CANCEL_URL, status: 201 });
  mockedAuthority.mockResolvedValueOnce({
    order: { orderId: "target-order", status: "cancelled" },
  });

  await expect(
    cleanupUnfinishedCancel(pax, "target-order", info, trace),
  ).resolves.toBe("already-cancelled");
  expect(post).not.toHaveBeenCalled();
  const lateDiagnostic = lateObservationDiagnosticFrom(info);
  expect(lateDiagnostic.sameOrderResponseSeenAtMs).not.toBeNull();
  expect(lateDiagnostic.sameOrderResponseStatus).toBe(201);
});
