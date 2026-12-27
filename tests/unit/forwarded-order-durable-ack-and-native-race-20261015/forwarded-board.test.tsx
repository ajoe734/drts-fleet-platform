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

function mount(focusOrderId = "one") {
  const api = {
    post: vi.fn(),
    get: async () => ({ items: [] }),
    listForwarderOrders: vi.fn(async () => records),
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
  render(
    <ForwardedOrderBoard
      initialOrders={records}
      initialAdapterHealth={[]}
      initialReconciliationIssues={issues}
      focusOrderId={focusOrderId}
    />,
  );
  return api;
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
          payload: { providerSequence: 1 },
        },
      },
    );
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(screen.getByText("EXT-two ·", { exact: false })).toBeDefined();
  });
});
