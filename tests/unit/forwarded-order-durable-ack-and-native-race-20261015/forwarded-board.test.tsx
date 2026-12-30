// @vitest-environment jsdom
import { resolve } from "node:path";
import type { ComponentType } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLATFORM_CODE_REGISTRY,
  PLATFORM_CODE_FORWARDER_SANDBOX,
  type ForwardedOrderRecord,
  type ForwarderReconciliationIssue,
} from "@drts/contracts";
import { Badge, Card, CardBody, CardHeader } from "@drts/ui-web";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

const root = resolve(process.cwd(), "apps/ops-console-web");
const when = "2026-05-19T05:00:00Z";
const platformCode = PLATFORM_CODE_FORWARDER_SANDBOX;

function row(
  mirrorOrderId: string,
  status: ForwardedOrderRecord["status"],
): ForwardedOrderRecord {
  const externalOrderId = "EXT-" + mirrorOrderId;
  return {
    mirrorOrderId,
    externalOrderId,
    platformCode,
    status,
    orderDomain: "forwarded",
    dispatchSemantics: "forwarder_broadcast",
    candidateDriverIds: [],
    acceptedDriverId: null,
    lastNativeStatus: status === "completed_synced" ? "completed" : null,
    payload: {},
    authoritativeSnapshot: {},
    financeContext: {
      fareAuthority: "external_platform",
      settlementAuthority: "external_platform",
      driverPayoutAuthority: "external_platform",
      localLedgerMode: "shadow_only",
    },
    manualFallback: {
      required: false,
      reason: null,
      requestedAt: null,
      requestedBy: null,
      notes: null,
    },
    lastSyncError: null,
    reconciliationJob:
      status === "sync_failed"
        ? {
            reconciliationJobId: "SIM-job",
            mirrorOrderId,
            externalOrderId,
            platformCode,
            reason: "sync_failed",
            status: "queued",
            mismatchCount: 0,
            notes: null,
            createdAt: when,
            completedAt: null,
          }
        : null,
    createdAt: when,
    updatedAt: when,
  };
}

const done = row("one", "completed_synced"),
  pending = row("two", "accept_pending"),
  queued = row("three", "sync_failed");
const issues = [{ ...queued, reconciliationJob: queued.reconciliationJob! }];
const records = [done, pending, queued];

function deferred<T>() {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function mount(focusOrderId = "one", initialOrders = records) {
  const api = {
    post: vi.fn(),
    get: async () => ({ items: [] }),
    listForwarderOrders: vi.fn(async () => initialOrders),
    listForwarderReconciliationIssues: async () => issues,
  };
  const load = createUiModuleLoader(root, {
    "@/lib/api-client": { getOpsClient: () => api },
    "@drts/contracts": { PLATFORM_CODE_REGISTRY },
    "@drts/ui-web": { Badge, Card, CardBody, CardHeader },
    "next/link": "a",
    "next/navigation": { useRouter: () => ({}) },
  });
  const { ForwardedOrderBoard } = load<{
    ForwardedOrderBoard: ComponentType<{
      initialOrders: ForwardedOrderRecord[];
      initialAdapterHealth: never[];
      initialReconciliationIssues: ForwarderReconciliationIssue[];
      focusOrderId: string;
    }>;
  }>(resolve(root, "app/dispatch/forwarded-order-board"));
  const rendered = render(
    <ForwardedOrderBoard
      initialOrders={initialOrders}
      initialAdapterHealth={[]}
      initialReconciliationIssues={issues}
      focusOrderId={focusOrderId}
    />,
  );
  const rerenderOrders = (
    nextOrders: ForwardedOrderRecord[],
    nextFocusOrderId = focusOrderId,
    nextIssues: ForwarderReconciliationIssue[] = issues,
  ) =>
    rendered.rerender(
      <ForwardedOrderBoard
        initialOrders={nextOrders}
        initialAdapterHealth={[]}
        initialReconciliationIssues={nextIssues}
        focusOrderId={nextFocusOrderId}
      />,
    );
  return Object.assign(api, {
    rerenderOrders,
    Board: ForwardedOrderBoard,
  });
}

function press(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

const action = "Force sync native status";
const syncSuccessMsg = "Mirror order synced to the latest native status.";
const jsonInvalidMsg = "Payload JSON must be a valid object.";

afterEach(cleanup);

describe("forwarded order outcomes and operator draft ownership", () => {
  it("keeps the completed mirror out of active totals and in the terminal filter", () => {
    mount();
    expect(
      screen.getByText("Active mirrors").nextElementSibling?.textContent,
    ).toBe("2");
    press(/^Terminal\s+1$/);
    expect(screen.getByRole("cell", { name: "EXT-one" })).toBeDefined();
    expect(
      screen.getByRole("cell", { name: "Completion Synced" }),
    ).toBeDefined();
    expect(screen.queryByRole("cell", { name: "EXT-two" })).toBeNull();
  });

  it("suggests the four accepted native outcomes for sync and reconciliation", () => {
    mount();
    press(action);
    const values = () =>
      Array.from(
        document.querySelectorAll<HTMLOptionElement>("datalist option"),
        (option) => option.value,
      );
    expect(values()).toEqual([
      "confirmed_by_platform",
      "completed",
      "lost_race",
      "cancelled_by_platform",
    ]);
    const list = screen.getByRole("combobox").getAttribute("list");
    press("three");
    press("Complete reconciliation");
    expect(screen.getByRole("combobox").getAttribute("list")).toBe(list);
    expect(list).toBe("forwarded-native-status-options");
  });

  it.each([
    action,
    "Engage manual fallback",
    "Mark sync failed",
    "Complete reconciliation",
  ])("isolates %s when switching to another mirror", (mode) => {
    const api = mount();
    if (mode === "Complete reconciliation") press("three");
    press(mode);
    expect(screen.getByRole("button", { name: "Submit" })).toBeDefined();
    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("does not carry a previous order's settlement through the issue list", () => {
    const api = mount();
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: '{"settlementReference":"SIM-A"}' },
    });
    press("three");
    expect(document.querySelector("form")).toBeNull();
    press("Complete reconciliation");
    expect(
      Array.from(
        document.querySelectorAll<HTMLTextAreaElement>("form textarea"),
        (field) => field.value,
      ),
    ).not.toContain('{"settlementReference":"SIM-A"}');
    expect(api.post).not.toHaveBeenCalled();
  });

  it("closes a stale draft on a refreshed revision of the same order", async () => {
    const api = mount();
    press(action);
    api.listForwarderOrders.mockResolvedValueOnce([
      { ...done, updatedAt: "2026-05-19T05:01:00Z" },
      pending,
      queued,
    ]);
    press("Refresh board");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Submit" })).toBeNull(),
    );
    expect(api.post).not.toHaveBeenCalled();
  });

  it("clears previous order error and notice banners when switching orders", async () => {
    const api = mount("one");
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: "{invalid-json" },
    });
    press("Submit");
    expect(screen.getByText(jsonInvalidMsg)).toBeDefined();

    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    expect(screen.queryByText(jsonInvalidMsg)).toBeNull();

    api.post.mockResolvedValueOnce({});
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    press("Submit");
    await waitFor(() => expect(screen.getByText(syncSuccessMsg)).toBeDefined());

    fireEvent.click(screen.getByRole("cell", { name: "EXT-one" }));
    expect(screen.queryByText(syncSuccessMsg)).toBeNull();
  });

  it("isolates an in-flight successful submit when switching to another order", async () => {
    const api = mount("one");
    const firstPost = deferred<Record<string, unknown>>();
    api.post.mockReturnValueOnce(firstPost.promise);
    api.listForwarderOrders.mockResolvedValueOnce([
      {
        ...done,
        updatedAt: "2026-05-19T05:02:00Z",
      },
      pending,
      queued,
    ]);

    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: '{"settlementReference":"SIM-only-for-from"}' },
    });
    press("Submit");

    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(screen.queryByText("SIM-only-for-from")).toBeNull();

    firstPost.resolve({});
    await waitFor(() =>
      expect(api.listForwarderOrders).toHaveBeenCalledTimes(1),
    );

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(
      "/api/forwarder/orders/one/sync-status",
      {
        body: {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: when,
          payload: { settlementReference: "SIM-only-for-from" },
        },
      },
    );
    expect(screen.queryByText(syncSuccessMsg)).toBeNull();
    expect(screen.getByText("EXT-two ·", { exact: false })).toBeDefined();

    api.post.mockResolvedValueOnce({});
    press(action);
    expect(document.querySelector("form textarea")!.value).toBe("");
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/two/sync-status",
      {
        body: {
          nativeStatus: "confirmed_by_platform",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: when,
        },
      },
    );
  });

  it("does not leak an in-flight submit error onto a newly selected order", async () => {
    const api = mount("one");
    const firstPost = deferred<Record<string, unknown>>();
    api.post.mockReturnValueOnce(firstPost.promise);

    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    press("Submit");

    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    expect(screen.getByText("EXT-two ·", { exact: false })).toBeDefined();

    firstPost.reject(new Error("409 conflict on order one"));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: action }).hasAttribute("disabled"),
      ).toBe(false),
    );

    expect(screen.queryByText("409 conflict on order one")).toBeNull();
    expect(screen.getByText("EXT-two ·", { exact: false })).toBeDefined();
  });

  it("allows valid same-order submit without switching", async () => {
    const api = mount("two");
    api.post.mockResolvedValueOnce({});
    api.listForwarderOrders.mockResolvedValueOnce([
      done,
      {
        ...pending,
        status: "confirmed_by_platform",
        lastNativeStatus: "confirmed_by_platform",
        updatedAt: "2026-05-19T05:03:00Z",
      },
      queued,
    ]);

    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: '{"providerSequence":1}' },
    });
    press("Submit");

    await waitFor(() => expect(screen.getByText(syncSuccessMsg)).toBeDefined());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(
      "/api/forwarder/orders/two/sync-status",
      {
        body: {
          nativeStatus: "confirmed_by_platform",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: when,
          payload: { providerSequence: 1 },
        },
      },
    );
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(screen.getByText("EXT-two ·", { exact: false })).toBeDefined();
  });

  it("adopts newer refreshed props and invalidates a Round 1 draft across lost_race and Round 2 re-broadcast", () => {
    const round1: ForwardedOrderRecord = {
      ...pending,
      offerEpoch: 1,
      updatedAt: "2026-05-19T05:00:00Z",
    };
    const api = mount("two", [done, round1, queued]);

    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: {
        value: '{"providerSequence":2,"settlementReference":"SIM-round-1"}',
      },
    });

    const lostRace: ForwardedOrderRecord = {
      ...round1,
      status: "lost_race",
      lastNativeStatus: "lost_race",
      updatedAt: "2026-05-19T05:01:00Z",
    };
    api.rerenderOrders([done, lostRace, queued]);

    expect(
      screen.getByText("Mirror status").nextElementSibling?.textContent,
    ).toBe("Lost race");
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();

    const round2: ForwardedOrderRecord = {
      ...round1,
      offerEpoch: 2,
      status: "accept_pending",
      lastNativeStatus: null,
      updatedAt: "2026-05-19T05:02:00Z",
    };
    api.rerenderOrders([done, round2, queued]);

    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(api.post).not.toHaveBeenCalled();

    press(action);
    expect(document.querySelector("form textarea")!.value).toBe("");
  });

  it("preserves an open draft when the selected order revision is unchanged and ignores stale prop rollbacks", async () => {
    const api = mount("two", [done, pending, queued]);

    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: '{"providerSequence":1}' },
    });

    api.rerenderOrders([
      { ...done, updatedAt: "2026-05-19T05:01:00Z" },
      { ...pending },
      queued,
    ]);

    expect(screen.getByRole("button", { name: "Submit" })).toBeDefined();
    expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe(
      "confirmed_by_platform",
    );
    expect(document.querySelector("form textarea")!.value).toBe(
      '{"providerSequence":1}',
    );

    const updatedTwo: ForwardedOrderRecord = {
      ...pending,
      status: "completed_synced",
      lastNativeStatus: "completed",
      updatedAt: "2026-05-19T05:03:00Z",
    };
    api.post.mockResolvedValueOnce({});
    api.listForwarderOrders.mockResolvedValueOnce([done, updatedTwo, queued]);
    press("Submit");
    await waitFor(() => expect(screen.getByText(syncSuccessMsg)).toBeDefined());

    // Simulate a stale server prop snapshot arriving after the local refresh
    api.rerenderOrders([done, pending, queued]);
    expect(
      screen.getByText("Mirror status").nextElementSibling?.textContent,
    ).toBe("Completion Synced");
  });

  it("keeps per-order submit protection active when switching orders and submitting another order across forms", async () => {
    const api = mount("one");
    const postOne = deferred<Record<string, unknown>>();
    const postThree = deferred<Record<string, unknown>>();
    api.post
      .mockReturnValueOnce(postOne.promise)
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(postThree.promise)
      .mockResolvedValueOnce({});

    // Start sync submit on order one (held in-flight)
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: '{"settlementReference":"SIM-A1"}' },
    });
    press("Submit");

    // Switch to order two and submit a valid update to completion
    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    expect(
      screen.getByRole("button", { name: action }).hasAttribute("disabled"),
    ).toBe(false);
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));

    // Switch back to order one while its first POST is still in-flight
    fireEvent.click(screen.getByRole("cell", { name: "EXT-one" }));
    for (const label of [
      action,
      "Engage manual fallback",
      "Mark sync failed",
    ]) {
      expect(
        screen.getByRole("button", { name: label }).hasAttribute("disabled"),
      ).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(2);

    postOne.resolve({});
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: action }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(api.post).toHaveBeenCalledTimes(2);

    // Also verify Complete reconciliation on order three stays locked while order two completes
    fireEvent.click(screen.getByRole("cell", { name: "EXT-three" }));
    press("Complete reconciliation");
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    press("Submit");

    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(4));

    fireEvent.click(screen.getByRole("cell", { name: "EXT-three" }));
    for (const label of [
      action,
      "Engage manual fallback",
      "Mark sync failed",
      "Complete reconciliation",
    ]) {
      expect(
        screen.getByRole("button", { name: label }).hasAttribute("disabled"),
      ).toBe(true);
    }

    postThree.resolve({});
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Complete reconciliation" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
  });

  it("clears foreground refreshing state when a background refresh overtakes an in-flight manual refresh", async () => {
    const api = mount("one");
    const postOne = deferred<Record<string, unknown>>();
    const manualOrders = deferred<ForwardedOrderRecord[]>();
    const updatedOne: ForwardedOrderRecord = {
      ...done,
      updatedAt: "2026-05-19T05:02:00Z",
    };

    api.post.mockReturnValueOnce(postOne.promise);
    api.listForwarderOrders
      .mockReturnValueOnce(manualOrders.promise)
      .mockResolvedValueOnce([updatedOne, pending, queued]);

    // Hold POST on order one
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    press("Submit");

    // Switch to order two and start a manual refresh (held GET)
    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    press("Refresh board");
    expect(
      screen
        .getByRole("button", { name: "Refreshing..." })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: action }).hasAttribute("disabled"),
    ).toBe(true);

    // Release order one POST -> triggers background refresh that finishes first
    postOne.resolve({});
    await waitFor(() =>
      expect(api.listForwarderOrders).toHaveBeenCalledTimes(2),
    );
    // Give background refresh promise a turn to settle before manual GET returns
    await Promise.resolve();
    await Promise.resolve();

    // Release stale manual GET response
    manualOrders.resolve(records);

    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Refresh board" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );

    for (const label of [
      action,
      "Engage manual fallback",
      "Mark sync failed",
    ]) {
      expect(
        screen.getByRole("button", { name: label }).hasAttribute("disabled"),
      ).toBe(false);
    }

    // Confirm order two can still submit normally after overlap
    api.post.mockResolvedValueOnce({});
    api.listForwarderOrders.mockResolvedValueOnce([
      updatedOne,
      pending,
      queued,
    ]);
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "confirmed_by_platform" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/two/sync-status",
      {
        body: {
          nativeStatus: "confirmed_by_platform",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: when,
        },
      },
    );

    fireEvent.click(screen.getByRole("cell", { name: "EXT-three" }));
    for (const label of [
      action,
      "Engage manual fallback",
      "Mark sync failed",
      "Complete reconciliation",
    ]) {
      expect(
        screen.getByRole("button", { name: label }).hasAttribute("disabled"),
      ).toBe(false);
    }
  });

  it("sends expectedOfferEpoch on all four dispatch forms and isolates a 409 superseded Round 1 submit", async () => {
    const received = row("recv", "received");
    const round1: ForwardedOrderRecord = {
      ...pending,
      offerEpoch: 1,
      updatedAt: "2026-05-19T05:00:00Z",
    };
    const round2: ForwardedOrderRecord = {
      ...pending,
      offerEpoch: 2,
      updatedAt: "2026-05-19T05:02:00Z",
    };
    const api = mount("two", [received, round1, queued]);
    api.post.mockResolvedValue({});

    // Sync on epoch 1
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/two/sync-status",
      {
        body: {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: "2026-05-19T05:00:00Z",
        },
      },
    );

    // Manual fallback on received (epoch 0)
    fireEvent.click(screen.getByRole("cell", { name: "EXT-recv" }));
    press("Engage manual fallback");
    fireEvent.change(document.querySelectorAll("form input")[0]!, {
      target: { value: "check provider" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/recv/manual-fallback",
      {
        body: expect.objectContaining({
          reason: "check provider",
          expectedOfferEpoch: 0,
          expectedUpdatedAt: when,
        }),
      },
    );

    // Sync failed on received (epoch 0)
    press("Mark sync failed");
    fireEvent.change(document.querySelectorAll("form input")[0]!, {
      target: { value: "SIM_ERR" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: { value: "SIM failure" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(3));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/recv/sync-failed",
      {
        body: expect.objectContaining({
          errorCode: "SIM_ERR",
          errorMessage: "SIM failure",
          expectedOfferEpoch: 0,
          expectedUpdatedAt: when,
        }),
      },
    );

    // Reconciliation on queued (epoch 1)
    press("three");
    press("Complete reconciliation");
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    press("Submit");
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(4));
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/three/reconciliation/complete",
      {
        body: expect.objectContaining({
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: when,
          expectedReconciliationJobId: "SIM-job",
        }),
      },
    );

    // Hold Round 1 submit, refresh to Round 2, reject with 409 FORWARDED_OFFER_SUPERSEDED
    const heldRound1 = deferred<Record<string, unknown>>();
    api.post.mockReturnValueOnce(heldRound1.promise);
    fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
    press(action);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "completed" },
    });
    fireEvent.change(document.querySelector("form textarea")!, {
      target: {
        value:
          '{"providerSequence":2,"settlementReference":"SIM-only-round-1"}',
      },
    });
    press("Submit");
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/two/sync-status",
      {
        body: {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: "2026-05-19T05:00:00Z",
          payload: {
            providerSequence: 2,
            settlementReference: "SIM-only-round-1",
          },
        },
      },
    );

    // Switch to another order while Round 2 props arrive
    fireEvent.click(screen.getByRole("cell", { name: "EXT-recv" }));
    api.rerenderOrders([received, round2, queued]);

    heldRound1.reject(new Error("FORWARDED_OFFER_SUPERSEDED"));
    await waitFor(() => {
      fireEvent.click(screen.getByRole("cell", { name: "EXT-two" }));
      expect(
        screen.getByRole("button", { name: action }).hasAttribute("disabled"),
      ).toBe(false);
    });
    expect(screen.queryByText("FORWARDED_OFFER_SUPERSEDED")).toBeNull();
    expect(
      screen.getByText("Mirror status").nextElementSibling?.textContent,
    ).toBe("Awaiting platform confirmation");
  });

  it("does not prefill prior-round manual fallback notes/reason and surfaces queued reconciliation after enabling fallback (Codex2 Round 5 #4)", async () => {
    const staleRound2: ForwardedOrderRecord = {
      ...row("r2", "accept_pending"),
      offerEpoch: 2,
      updatedAt: "2026-05-19T05:10:00Z",
      manualFallback: {
        required: false,
        reason: "SIM-old-reason",
        requestedAt: "2026-05-19T05:01:00Z",
        requestedBy: "old-ops",
        notes: "SIM-round-1",
      },
      reconciliationJob: {
        reconciliationJobId: "SIM-job-r1",
        mirrorOrderId: "r2",
        externalOrderId: "EXT-r2",
        platformCode,
        reason: "sync_failed",
        status: "completed",
        mismatchCount: 1,
        notes: "SIM-round-1",
        createdAt: "2026-05-19T05:01:00Z",
        completedAt: "2026-05-19T05:02:00Z",
      },
    };
    const r2Queued: ForwardedOrderRecord = {
      ...staleRound2,
      updatedAt: "2026-05-19T05:11:00Z",
      manualFallback: {
        required: true,
        reason: "SIM-round2",
        requestedAt: "2026-05-19T05:11:00Z",
        requestedBy: "ops-console",
        notes: null,
      },
      reconciliationJob: {
        reconciliationJobId: "SIM-job-r2",
        mirrorOrderId: "r2",
        externalOrderId: "EXT-r2",
        platformCode,
        reason: "manual_fallback",
        status: "queued",
        mismatchCount: 0,
        notes: "SIM-round2",
        createdAt: "2026-05-19T05:11:00Z",
        completedAt: null,
      },
    };
    const api = mount("r2", [staleRound2]);
    api.post.mockResolvedValueOnce({ data: r2Queued });
    api.listForwarderOrders.mockResolvedValueOnce([r2Queued]);

    fireEvent.click(
      screen.getByRole("button", { name: "Engage manual fallback" }),
    );
    const reasonInput = screen.getByLabelText(
      "Fallback reason",
    ) as HTMLInputElement;
    const notesInput = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    expect(reasonInput.value).toBe("");
    expect(notesInput.value).toBe("");

    fireEvent.change(reasonInput, { target: { value: "SIM-round2" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        "/api/forwarder/orders/r2/manual-fallback",
        {
          body: {
            reason: "SIM-round2",
            expectedOfferEpoch: 2,
            expectedUpdatedAt: "2026-05-19T05:10:00Z",
            requestedBy: "ops-console",
            notes: null,
          },
        },
      );
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Complete reconciliation" }),
      ).toBeTruthy();
    });
  });

  it("keeps the sync form open and retries with the same expectedUpdatedAt after a 500 error (Codex2 Round 5 #2)", async () => {
    const recv: ForwardedOrderRecord = {
      ...row("sc017", "received"),
      offerEpoch: 0,
      updatedAt: "2026-05-19T05:00:00Z",
    };
    const api = mount("sc017", [recv]);
    api.post
      .mockRejectedValueOnce(new Error("close failed once"))
      .mockResolvedValueOnce({
        data: { status: "cancelled_by_platform" },
      });

    fireEvent.click(
      screen.getByRole("button", { name: "Force sync native status" }),
    );
    fireEvent.change(screen.getByLabelText("Native status"), {
      target: { value: "cancelled_by_platform" },
    });
    fireEvent.change(screen.getByLabelText("Snapshot payload JSON"), {
      target: {
        value: JSON.stringify({
          providerSequence: 3,
          providerEventRef: "sc017-c3",
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => {
      expect(screen.getByText("close failed once")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledTimes(2);
    });
    expect(api.post.mock.calls[0]).toEqual(api.post.mock.calls[1]);
    expect(api.post.mock.calls[0]?.[1]).toEqual({
      body: {
        nativeStatus: "cancelled_by_platform",
        expectedOfferEpoch: 0,
        expectedUpdatedAt: "2026-05-19T05:00:00Z",
        payload: { providerSequence: 3, providerEventRef: "sc017-c3" },
      },
    });
  });

  it("does not display or prefill uncommitted failed nativeStatus on sync_failed orders while keeping same-form retry and explicit reconciliation working (Codex2 Round 11)", async () => {
    const poisonedFailed: ForwardedOrderRecord = {
      ...row("rb-order", "sync_failed"),
      offerEpoch: 1,
      updatedAt: "2026-05-19T05:05:00Z",
      lastNativeStatus: "completed",
      lastSyncError: {
        code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        message: "SIM rollback",
        retryable: true,
        failedAt: "2026-05-19T05:05:00Z",
        nativeStatus: "completed",
        payload: {
          recordedPlatformOutcome: "lost_race",
        },
      },
      manualFallback: {
        required: true,
        reason: "SIM rollback",
        requestedAt: "2026-05-19T05:05:00Z",
        requestedBy: null,
        notes: null,
      },
      reconciliationJob: {
        reconciliationJobId: "SIM-job-rb",
        mirrorOrderId: "rb-order",
        externalOrderId: "EXT-rb-order",
        platformCode,
        reason: "sync_failed",
        status: "queued",
        mismatchCount: 0,
        notes: "SIM rollback",
        createdAt: "2026-05-19T05:05:00Z",
        completedAt: null,
      },
    };
    const api = mount("rb-order", [poisonedFailed]);

    // Table and detail panel display effective committed nativeStatus ("Lost Race"), NOT failed attempt ("Completed")
    expect(
      screen.getAllByText("Native status").find((el) => el.tagName !== "TH")
        ?.nextElementSibling?.textContent,
    ).toBe("Lost Race");
    expect(screen.queryByRole("cell", { name: "Completed" })).toBeNull();
    expect(screen.getByRole("cell", { name: "Lost Race" })).toBeDefined();

    // Newly opening Complete reconciliation leaves Native status empty and blocks blank submit
    press("Complete reconciliation");
    const recNativeInput = screen.getByLabelText(
      "Native status",
    ) as HTMLInputElement;
    expect(recNativeInput.value).toBe("");
    press("Submit");
    expect(api.post).not.toHaveBeenCalled();

    // Newly opening Force sync native status also leaves Native status empty
    press("Force sync native status");
    const syncNativeInput = screen.getByLabelText(
      "Native status",
    ) as HTMLInputElement;
    expect(syncNativeInput.value).toBe("");
    press("Submit");
    expect(api.post).not.toHaveBeenCalled();

    // Same-form full retry after 502 keeps nativeStatus and full payload intact
    const fullPayload = {
      providerSequence: 4,
      acceptedDriverId: "drv-demo-004",
      settlementReference: "SIM-only-004",
    };
    api.post
      .mockRejectedValueOnce(new Error("SIM rollback 502"))
      .mockResolvedValueOnce({ data: { status: "completed_synced" } });
    fireEvent.change(syncNativeInput, { target: { value: "completed" } });
    fireEvent.change(screen.getByLabelText("Snapshot payload JSON"), {
      target: { value: JSON.stringify(fullPayload) },
    });
    press("Submit");
    await waitFor(() => {
      expect(screen.getByText("SIM rollback 502")).toBeDefined();
    });
    expect(
      (screen.getByLabelText("Native status") as HTMLInputElement).value,
    ).toBe("completed");
    expect(
      (screen.getByLabelText("Snapshot payload JSON") as HTMLTextAreaElement)
        .value,
    ).toBe(JSON.stringify(fullPayload));
    press("Submit");
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledTimes(2);
    });
    expect(api.post.mock.calls[0]).toEqual(api.post.mock.calls[1]);
    expect(api.post.mock.calls[0]?.[1]).toEqual({
      body: {
        nativeStatus: "completed",
        expectedOfferEpoch: 1,
        expectedUpdatedAt: "2026-05-19T05:05:00Z",
        payload: fullPayload,
      },
    });

    // Explicit manual reconciliation with chosen status & payload still submits cleanly
    api.post.mockResolvedValueOnce({ data: { status: "lost_race" } });
    press("Complete reconciliation");
    fireEvent.change(screen.getByLabelText("Native status"), {
      target: { value: "lost_race" },
    });
    fireEvent.change(screen.getByLabelText("Snapshot payload JSON"), {
      target: { value: JSON.stringify({ providerSequence: 5 }) },
    });
    press("Submit");
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledTimes(3);
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/api/forwarder/orders/rb-order/reconciliation/complete",
      {
        body: {
          nativeStatus: "lost_race",
          mismatchCount: 0,
          expectedOfferEpoch: 1,
          expectedUpdatedAt: "2026-05-19T05:05:00Z",
          expectedReconciliationJobId: "SIM-job-rb",
          notes: "SIM rollback",
          payload: { providerSequence: 5 },
        },
      },
    );
  });
});
